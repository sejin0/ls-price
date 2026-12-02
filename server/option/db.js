import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

const MONTH_COLS = ["status", "strikes", "series_done", "rows", "started_at", "finished_at", "note"];

export function openStore(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, "option-history.db"));
  db.pragma("journal_mode = WAL");
  db.exec(`
    -- 옵션 일봉 (월물·콜풋·행사가·날짜 단위)
    CREATE TABLE IF NOT EXISTS daily (
      ym TEXT NOT NULL, cp TEXT NOT NULL, strike REAL NOT NULL, date TEXT NOT NULL,
      open REAL, high REAL, low REAL, close REAL, volume REAL, openyak REAL,
      PRIMARY KEY (ym, cp, strike, date)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_ym_date ON daily (ym, date);

    -- 행사가 탐색 결과 (hit=1 상장됨 / 0 미상장). "어느 행사가를 시도했고 어디까지 갔는지"를
    -- 전부 남겨서 누락 감사와 중단 후 이어받기를 가능하게 합니다. 수집의 단일 진실 원천입니다.
    CREATE TABLE IF NOT EXISTS strike_probe (
      ym TEXT NOT NULL, cp TEXT NOT NULL, strike REAL NOT NULL,
      hit INTEGER NOT NULL, rows INTEGER NOT NULL DEFAULT 0, probed_at INTEGER,
      PRIMARY KEY (ym, cp, strike)
    );
    CREATE INDEX IF NOT EXISTS idx_probe_ym ON strike_probe (ym, cp, strike);

    -- 종목(월물·콜풋·행사가)별 수집 결과. rows=0 이고 error 없음 → 상장되지 않은 행사가(탐색 중 빈 응답)
    CREATE TABLE IF NOT EXISTS series_state (
      ym TEXT NOT NULL, cp TEXT NOT NULL, strike REAL NOT NULL,
      synced_at INTEGER, rows INTEGER, error TEXT,
      PRIMARY KEY (ym, cp, strike)
    );

    -- 월물표 화면용: 월물별 등가/표시 행사가 범위
    CREATE TABLE IF NOT EXISTS boards (
      ym TEXT PRIMARY KEY, atm REAL, strikes TEXT, fut REAL, asof TEXT, updated_at INTEGER
    );

    -- 5년 일괄 수집: 월물별 진행 상태 (pending | running | done | nodata | partial)
    CREATE TABLE IF NOT EXISTS backfill_months (
      ym TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'pending',
      strikes INTEGER NOT NULL DEFAULT 0, series_done INTEGER NOT NULL DEFAULT 0, rows INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER, finished_at INTEGER, note TEXT
    );

    -- KOSPI200 지수 일별 종가 (과거 월물 행사가 탐색의 시작점)
    CREATE TABLE IF NOT EXISTS index_daily (date TEXT PRIMARY KEY, close REAL);

    -- 매일 수집 기록 (status: ok | holiday | catchup)
    CREATE TABLE IF NOT EXISTS daily_runs (
      date TEXT PRIMARY KEY, status TEXT, months TEXT, rows INTEGER, ran_at INTEGER, note TEXT
    );

    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  `);

  const st = {
    upsert: db.prepare(`
      INSERT INTO daily (ym, cp, strike, date, open, high, low, close, volume, openyak)
      VALUES (@ym, @cp, @strike, @date, @open, @high, @low, @close, @volume, @openyak)
      ON CONFLICT (ym, cp, strike, date) DO UPDATE SET
        open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close,
        volume=excluded.volume, openyak=excluded.openyak`),
    maxDate: db.prepare(`SELECT MAX(date) AS d FROM daily WHERE ym=? AND cp=? AND strike=?`),
    maxDailyDate: db.prepare(`SELECT MAX(date) AS d FROM daily`),
    rowCount: db.prepare(`SELECT COUNT(*) AS n FROM daily WHERE ym=?`),
    strikeCount: db.prepare(`SELECT COUNT(DISTINCT strike) AS n FROM daily WHERE ym=?`),
    strikesOf: db.prepare(`SELECT DISTINCT strike FROM daily WHERE ym=? ORDER BY strike`),
    maxDateOfMonth: db.prepare(`SELECT MAX(date) AS d FROM daily WHERE ym=?`),

    seriesState: db.prepare(`SELECT * FROM series_state WHERE ym=? AND cp=? AND strike=?`),
    setSeriesState: db.prepare(`
      INSERT INTO series_state (ym, cp, strike, synced_at, rows, error) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (ym, cp, strike) DO UPDATE SET synced_at=excluded.synced_at, rows=excluded.rows, error=excluded.error`),
    seriesCounts: db.prepare(`
      SELECT SUM(CASE WHEN error IS NULL THEN 1 ELSE 0 END) AS done,
             SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END) AS errors,
             SUM(CASE WHEN error IS NULL AND rows > 0 THEN 1 ELSE 0 END) AS hits
      FROM series_state WHERE ym=?`),

    saveBoard: db.prepare(`
      INSERT INTO boards (ym, atm, strikes, fut, asof, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (ym) DO UPDATE SET atm=excluded.atm, strikes=excluded.strikes, fut=excluded.fut,
        asof=excluded.asof, updated_at=excluded.updated_at`),
    getBoard: db.prepare(`SELECT * FROM boards WHERE ym=?`),
    allBoards: db.prepare(`SELECT ym, atm, asof, updated_at FROM boards ORDER BY ym DESC`),

    ensureMonth: db.prepare(`INSERT OR IGNORE INTO backfill_months (ym) VALUES (?)`),
    getMonths: db.prepare(`SELECT * FROM backfill_months ORDER BY ym`),
    resetRetryable: db.prepare(`UPDATE backfill_months SET status='pending' WHERE status IN ('partial', 'running')`),

    // 행사가 탐색 기록
    setProbe: db.prepare(`
      INSERT INTO strike_probe (ym, cp, strike, hit, rows, probed_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (ym, cp, strike) DO UPDATE SET
        hit=excluded.hit, rows=excluded.rows, probed_at=excluded.probed_at`),
    getProbe: db.prepare(`SELECT hit, rows FROM strike_probe WHERE ym=? AND cp=? AND strike=?`),
    probesOf: db.prepare(`SELECT cp, strike, hit, rows FROM strike_probe WHERE ym=? ORDER BY strike, cp`),
    probeStats: db.prepare(`
      SELECT cp, SUM(hit) AS hits, COUNT(*) AS tried,
             SUM(CASE WHEN hit=1 THEN 1 ELSE 0 END) AS listed
      FROM strike_probe WHERE ym=? GROUP BY cp`),
    clearProbes: db.prepare(`DELETE FROM strike_probe WHERE ym=?`),

    // 만기일 이후 행 정리 / 월물 데이터 완전 삭제(재수집용)
    deleteCellsAfter: db.prepare(`DELETE FROM daily WHERE ym=? AND date > ?`),
    // 종목(월물·콜풋·행사가)별로 최근 N행만 남기고 오래된 행을 지웁니다.
    // 6/12월물은 상장이 1년 앞이라 그대로 두면 수백 행이 쌓입니다. 필요한 것은 만기일 기준 50일치뿐입니다.
    trimSeries: db.prepare(`
      DELETE FROM daily WHERE ym=? AND cp=? AND strike=? AND rowid NOT IN (
        SELECT rowid FROM daily WHERE ym=? AND cp=? AND strike=? ORDER BY date DESC LIMIT ?
      )`),
    // 월물 전체를 한 번에 정리 (하루 1회 도는 스냅샷용)
    trimMonth: db.prepare(`
      DELETE FROM daily WHERE rowid IN (
        SELECT rowid FROM (
          SELECT rowid, ROW_NUMBER() OVER (PARTITION BY cp, strike ORDER BY date DESC) AS rn
          FROM daily WHERE ym = ?
        ) WHERE rn > ?
      )`),
    wipeDaily: db.prepare(`DELETE FROM daily WHERE ym=?`),
    wipeSeries: db.prepare(`DELETE FROM series_state WHERE ym=?`),
    wipeBoard: db.prepare(`DELETE FROM boards WHERE ym=?`),
    dropMonth: db.prepare(`DELETE FROM backfill_months WHERE ym=?`),
    dropMonthRange: db.prepare(`DELETE FROM backfill_months WHERE ym NOT IN (SELECT value FROM json_each(?))`),

    upsertIndex: db.prepare(`INSERT INTO index_daily (date, close) VALUES (@date, @close) ON CONFLICT (date) DO UPDATE SET close=excluded.close`),
    indexRange: db.prepare(`SELECT MIN(date) AS min, MAX(date) AS max, COUNT(*) AS n FROM index_daily`),
    indexOn: db.prepare(`SELECT date, close FROM index_daily WHERE date=?`),
    indexOnOrBefore: db.prepare(`SELECT date, close FROM index_daily WHERE date<=? ORDER BY date DESC LIMIT 1`),
    indexAfter: db.prepare(`SELECT date, close FROM index_daily WHERE date>? ORDER BY date ASC LIMIT 1`),

    getRun: db.prepare(`SELECT * FROM daily_runs WHERE date=?`),
    setRun: db.prepare(`
      INSERT INTO daily_runs (date, status, months, rows, ran_at, note) VALUES (@date, @status, @months, @rows, @ran_at, @note)
      ON CONFLICT (date) DO UPDATE SET status=excluded.status, months=excluded.months, rows=excluded.rows,
        ran_at=excluded.ran_at, note=excluded.note`),
    recentRuns: db.prepare(`SELECT * FROM daily_runs ORDER BY date DESC LIMIT ?`),
    maxRunDate: db.prepare(`SELECT MAX(date) AS d FROM daily_runs`),

    getMeta: db.prepare(`SELECT value FROM meta WHERE key=?`),
    setMeta: db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value=excluded.value`),

    // 월물표 화면: 한 월물의 거래일 목록 / 특정 날짜(+직전일)의 모든 행 / 종목별 최초 날짜(=상장일)
    datesOfMonth: db.prepare(`SELECT DISTINCT date FROM daily WHERE ym=? ORDER BY date DESC LIMIT ?`),
    rowsOnDates: db.prepare(`SELECT cp, strike, date, close, volume, openyak FROM daily WHERE ym=? AND date IN (?, ?)`),
    rowsOn: db.prepare(`SELECT cp, strike, close FROM daily WHERE ym=? AND date=?`),
    firstDates: db.prepare(`SELECT cp, strike, MIN(date) AS first FROM daily WHERE ym=? GROUP BY cp, strike`),
    seriesStats: db.prepare(`
      SELECT cp, strike, COUNT(*) AS n, MIN(date) AS first, MAX(date) AS last
      FROM daily WHERE ym=? GROUP BY cp, strike`),
    lastDateOfMonth: db.prepare(`SELECT MAX(date) AS d FROM daily WHERE ym=?`),
    cellOn: db.prepare(`SELECT close, volume FROM daily WHERE ym=? AND cp=? AND strike=? AND date=?`),

    // 시뮬레이터: 최근 N개월 표본
    rowsForWindow: db.prepare(`
      SELECT ym, cp, strike, date, close FROM daily
      WHERE date >= ? AND date <= ? AND close IS NOT NULL`),
    indexBetween: db.prepare(`SELECT date, close FROM index_daily WHERE date >= ? AND date <= ? ORDER BY date`),
    indexLatest: db.prepare(`SELECT date, close FROM index_daily ORDER BY date DESC LIMIT 1`),
  };

  const upsertMany = db.transaction((rows) => rows.forEach((r) => st.upsert.run(r)));
  const upsertIndexMany = db.transaction((rows) => rows.forEach((r) => st.upsertIndex.run(r)));

  return {
    db,
    // daily
    upsertMany,
    maxDate: (ym, cp, strike) => st.maxDate.get(ym, cp, strike)?.d ?? null,
    maxDailyDate: () => st.maxDailyDate.get()?.d ?? null,
    rowCount: (ym) => st.rowCount.get(ym).n,
    strikeCount: (ym) => st.strikeCount.get(ym).n,
    strikesOf: (ym) => st.strikesOf.all(ym).map((r) => r.strike),
    maxDateOfMonth: (ym) => st.maxDateOfMonth.get(ym)?.d ?? null,
    datesOfMonth: (ym, limit) => st.datesOfMonth.all(ym, limit).map((r) => r.date),
    rowsOnDates: (ym, d1, d2) => st.rowsOnDates.all(ym, d1, d2),
    firstDates: (ym) => st.firstDates.all(ym),
    /** 종목별 저장 현황: { cp, strike, n(행 수), first, last } — 감사용 */
    seriesStats: (ym) => st.seriesStats.all(ym),
    rowsOn: (ym, date) => st.rowsOn.all(ym, date),
    lastDateOfMonth: (ym) => st.lastDateOfMonth.get(ym)?.d ?? null,
    cellOn: (ym, cp, strike, date) => st.cellOn.get(ym, cp, strike, date) ?? null,
    // 시뮬레이터 표본
    rowsForWindow: (fromDate, toDate) => st.rowsForWindow.all(fromDate, toDate),
    indexBetween: (fromDate, toDate) => st.indexBetween.all(fromDate, toDate),
    indexLatest: () => st.indexLatest.get() ?? null,
    // series
    seriesState: (ym, cp, strike) => st.seriesState.get(ym, cp, strike),
    setSeriesState: (ym, cp, strike, rows, error) => st.setSeriesState.run(ym, cp, strike, Date.now(), rows, error),
    seriesCounts: (ym) => {
      const r = st.seriesCounts.get(ym);
      return { done: r.done ?? 0, errors: r.errors ?? 0, hits: r.hits ?? 0 };
    },
    // boards
    saveBoard: (ym, atm, strikes, fut, asof) => st.saveBoard.run(ym, atm, JSON.stringify(strikes), fut, asof, Date.now()),
    getBoard: (ym) => st.getBoard.get(ym),
    allBoards: () => st.allBoards.all(),
    // backfill
    ensureMonths: (list) => db.transaction(() => list.forEach((ym) => st.ensureMonth.run(ym)))(),
    getMonths: () => st.getMonths.all(),
    resetRetryable: () => st.resetRetryable.run(),
    // 행사가 탐색 기록
    setProbe: (ym, cp, strike, hit, rows) => st.setProbe.run(ym, cp, strike, hit, rows, Date.now()),
    getProbe: (ym, cp, strike) => st.getProbe.get(ym, cp, strike) ?? null,
    probesOf: (ym) => st.probesOf.all(ym),
    probeStats: (ym) => st.probeStats.all(ym),
    clearProbes: (ym) => st.clearProbes.run(ym),
    deleteCellsAfter: (ym, date) => st.deleteCellsAfter.run(ym, date),
    /** 종목별 최근 keep 행만 남깁니다. 지운 행 수를 돌려줍니다. */
    trimSeries: (ym, cp, strike, keep) => st.trimSeries.run(ym, cp, strike, ym, cp, strike, keep).changes,
    /** 월물 전체 종목을 최근 keep 행으로 정리합니다. */
    trimMonth: (ym, keep) => st.trimMonth.run(ym, keep).changes,
    /** 월물 데이터를 완전히 지웁니다 (재수집용). 지운 행 수를 돌려줍니다. */
    wipeMonths: (list) => {
      let rows = 0;
      db.transaction(() => {
        for (const ym of list) {
          rows += db.prepare(`SELECT COUNT(*) AS n FROM daily WHERE ym=?`).get(ym).n;
          st.wipeDaily.run(ym);
          st.wipeSeries.run(ym);
          st.wipeBoard.run(ym);
          st.clearProbes.run(ym);
          st.dropMonth.run(ym);
        }
      })();
      return rows;
    },
    setMonth: (ym, patch) => {
      const keys = Object.keys(patch).filter((k) => MONTH_COLS.includes(k));
      if (keys.length === 0) return;
      db.prepare(`UPDATE backfill_months SET ${keys.map((k) => `${k}=@${k}`).join(", ")} WHERE ym=@ym`).run({ ...patch, ym });
    },
    /** 주어진 목록에 없는 월물 행을 backfill_months 에서 제거합니다 (범위 밖 월물 정리). */
    dropMonthsExcept: (list) => st.dropMonthRange.run(JSON.stringify(list ?? [])),
    // index
    upsertIndexMany,
    indexRange: () => st.indexRange.get(),
    /** 그 날짜 "정확히"의 지수 종가. 없으면 null (만기일 확정 검사에 씁니다 — 직전일로 대체하지 않음) */
    indexOn: (d) => st.indexOn.get(d) ?? null,
    indexOnOrBefore: (d) => st.indexOnOrBefore.get(d) ?? null,
    indexAfter: (d) => st.indexAfter.get(d) ?? null,
    // daily runs
    getRun: (date) => st.getRun.get(date) ?? null,
    setRun: (r) => st.setRun.run({ months: null, rows: 0, note: null, ...r, ran_at: Date.now() }),
    recentRuns: (n) => st.recentRuns.all(n),
    maxRunDate: () => st.maxRunDate.get()?.d ?? null,
    // meta
    getMeta: (k) => st.getMeta.get(k)?.value ?? null,
    setMeta: (k, v) => st.setMeta.run(k, String(v)),
  };
}
