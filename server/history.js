// 옵션 월물표 이력: LS 과거 일봉(t8427)을 SQLite에 저장하고, 화면에는 저장본을 내려줍니다.
//
//  - "오늘 등가(ATM) ± N개 행사가"를 기준으로, 그 행사가들의 최근 HISTORY_DAYS 거래일 종가를 모읍니다.
//  - 장 마감 후 하루 한 번(및 서버 시작 시) 자동 갱신합니다. 이미 받은 날짜는 다시 받지 않습니다.
//  - LS 호출은 초당 1건 제한(t8427) 때문에 서버 안에서 한 줄로 세워서 호출합니다.

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const HISTORY_DAYS = Number(process.env.HISTORY_DAYS || 50); // D-0 ~ D-50
const STRIKES_EACH_SIDE = Number(process.env.STRIKES_EACH_SIDE || 10); // 등가 위/아래 행사가 개수
const MAX_MONTHS = Number(process.env.MAX_MONTHS || 3); // 수집할 월물 수(가까운 월물부터)
const MIN_INTERVAL_MS = Number(process.env.LS_HISTORY_INTERVAL_MS || 1200); // LS 호출 간격
const MAX_PAGES = 8; // 종목 하나당 연속조회 최대 횟수
const MARKET_PATH = "/futureoption/market-data";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KST_MS = 9 * 3600 * 1000;

// ───────── 시간 유틸 (한국시간 기준) ─────────
const ymdKst = (ms) => {
  const d = new Date(ms + KST_MS);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
};

// 가장 최근 장 마감(평일 15:45) 시각. 공휴일은 모르므로 평일이면 장이 열렸다고 가정합니다.
function lastCloseMs(now = Date.now()) {
  let k = new Date(now + KST_MS);
  for (let i = 0; i < 8; i++) {
    const dow = k.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      const c = Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate(), 15, 45) - KST_MS;
      if (c <= now) return c;
    }
    k = new Date(k.getTime() - 24 * 3600 * 1000);
  }
  return now;
}

function candidateMonths() {
  if (process.env.OPTION_MONTHS) return process.env.OPTION_MONTHS.split(",").map((s) => s.trim()).filter(Boolean);
  const k = new Date(Date.now() + KST_MS);
  const out = [];
  for (let i = 0; i < 8; i++) {
    const d = new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth() + i, 1));
    out.push(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

export function registerHistory(app, { getToken, lsBase, enabled }) {
  // ───────── DB ─────────
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new Database(path.join(DATA_DIR, "option-history.db"));
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily (
      ym TEXT NOT NULL, cp TEXT NOT NULL, strike REAL NOT NULL, date TEXT NOT NULL,
      open REAL, high REAL, low REAL, close REAL, volume REAL, openyak REAL,
      PRIMARY KEY (ym, cp, strike, date)
    );
    CREATE INDEX IF NOT EXISTS idx_daily_ym_date ON daily (ym, date);
    CREATE TABLE IF NOT EXISTS series_state (
      ym TEXT NOT NULL, cp TEXT NOT NULL, strike REAL NOT NULL,
      synced_at INTEGER, rows INTEGER, error TEXT,
      PRIMARY KEY (ym, cp, strike)
    );
    CREATE TABLE IF NOT EXISTS boards (
      ym TEXT PRIMARY KEY, atm REAL, strikes TEXT, fut REAL, asof TEXT, updated_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  `);

  const q = {
    upsert: db.prepare(`
      INSERT INTO daily (ym, cp, strike, date, open, high, low, close, volume, openyak)
      VALUES (@ym, @cp, @strike, @date, @open, @high, @low, @close, @volume, @openyak)
      ON CONFLICT (ym, cp, strike, date) DO UPDATE SET
        open=excluded.open, high=excluded.high, low=excluded.low, close=excluded.close,
        volume=excluded.volume, openyak=excluded.openyak`),
    maxDate: db.prepare(`SELECT MAX(date) AS d FROM daily WHERE ym=? AND cp=? AND strike=?`),
    getState: db.prepare(`SELECT * FROM series_state WHERE ym=? AND cp=? AND strike=?`),
    setState: db.prepare(`
      INSERT INTO series_state (ym, cp, strike, synced_at, rows, error) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (ym, cp, strike) DO UPDATE SET synced_at=excluded.synced_at, rows=excluded.rows, error=excluded.error`),
    saveBoard: db.prepare(`
      INSERT INTO boards (ym, atm, strikes, fut, asof, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (ym) DO UPDATE SET atm=excluded.atm, strikes=excluded.strikes, fut=excluded.fut,
        asof=excluded.asof, updated_at=excluded.updated_at`),
    getBoard: db.prepare(`SELECT * FROM boards WHERE ym=?`),
    allBoards: db.prepare(`SELECT ym, atm, asof, updated_at FROM boards ORDER BY ym`),
    getMeta: db.prepare(`SELECT value FROM meta WHERE key=?`),
    setMeta: db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value=excluded.value`),
    dates: db.prepare(`SELECT DISTINCT date FROM daily WHERE ym=? AND strike BETWEEN ? AND ? ORDER BY date DESC LIMIT ?`),
    cells: db.prepare(`SELECT cp, strike, date, close, volume, openyak FROM daily WHERE ym=? AND date IN (?, ?) AND strike BETWEEN ? AND ?`),
  };
  const upsertMany = db.transaction((rows) => rows.forEach((r) => q.upsert.run(r)));

  // ───────── LS 호출 (한 줄로 세워서 간격 유지) ─────────
  let chain = Promise.resolve();
  let lastAt = 0;
  const limited = (fn) => {
    const run = chain.then(async () => {
      const wait = lastAt + MIN_INTERVAL_MS - Date.now();
      if (wait > 0) await sleep(wait);
      try {
        return await fn();
      } finally {
        lastAt = Date.now();
      }
    });
    chain = run.catch(() => {});
    return run;
  };

  const lsPost = (trCd, body, { cont = "N", contKey = "" } = {}) =>
    limited(async () => {
      const token = await getToken();
      const r = await fetch(`${lsBase}${MARKET_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          authorization: `Bearer ${token}`,
          tr_cd: trCd,
          tr_cont: cont,
          tr_cont_key: contKey,
        },
        body: JSON.stringify(body),
      });
      const text = await r.text();
      if (!r.ok) throw new Error(`${trCd} HTTP ${r.status}: ${text.slice(0, 200)}`);
      let json = {};
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`${trCd} 응답을 해석할 수 없습니다: ${text.slice(0, 200)}`);
      }
      return { json, trCont: r.headers.get("tr_cont"), trContKey: r.headers.get("tr_cont_key") ?? "" };
    });

  // ───────── 오늘 월물표(t2301) → 등가/행사가 범위 ─────────
  async function fetchBoard(ym) {
    const { json } = await lsPost("t2301", { t2301InBlock: { yyyymm: ym, gubun: "G" } });
    const calls = json.t2301OutBlock1;
    const puts = json.t2301OutBlock2 ?? [];
    if (!Array.isArray(calls) || calls.length === 0) return null;

    const strikes = [...new Set(calls.map((c) => Number(c.actprice)))].filter(Number.isFinite).sort((a, b) => a - b);
    if (strikes.length === 0) return null;

    // 1순위: LS가 표시한 ATM(atmgubun=1)  2순위: 콜/풋 가격 차이가 가장 작은 행사가
    const isAtm = (r) => String(r.atmgubun ?? "").trim() === "1";
    let atm = Number((calls.find(isAtm) ?? puts.find(isAtm))?.actprice);
    if (!Number.isFinite(atm)) {
      const putBy = new Map(puts.map((p) => [Number(p.actprice), Number(p.price)]));
      let best = Infinity;
      for (const c of calls) {
        const cp = Number(c.price);
        const pp = putBy.get(Number(c.actprice));
        if (!(cp > 0) || !(pp > 0)) continue;
        const gap = Math.abs(cp - pp);
        if (gap < best) {
          best = gap;
          atm = Number(c.actprice);
        }
      }
    }
    if (!Number.isFinite(atm)) throw new Error(`${ym} 등가 행사가를 판단할 수 없습니다`);

    let i = strikes.indexOf(atm);
    if (i < 0) i = strikes.reduce((b, s, k) => (Math.abs(s - atm) < Math.abs(strikes[b] - atm) ? k : b), 0);
    const picked = strikes.slice(Math.max(0, i - STRIKES_EACH_SIDE), i + STRIKES_EACH_SIDE + 1);
    const fut = Number(json.t2301OutBlock?.gmprice);
    return { ym, atm: strikes[i], strikes: picked, fut: Number.isFinite(fut) ? fut : null, calls, puts };
  }

  // ───────── 과거 일봉(t8427) 수집: 종목(월물·콜/풋·행사가) 하나 ─────────
  const t8427Body = (ym, cp, strike, cursor) => ({
    t8427InBlock: {
      fo_gbn: "O",
      yyyy: ym.slice(0, 4),
      mm: ym.slice(4, 6),
      cp_gbn: cp === "C" ? "2" : "3",
      actprice: strike,
      focode: "",
      dt_gbn: "D",
      min_term: "",
      date: cursor.date,
      time: cursor.time,
    },
  });

  async function syncSeries(ym, cp, strike, cutoff, closeMs) {
    const st = q.getState.get(ym, cp, strike);
    if (st && !st.error && st.synced_at >= closeMs + 5 * 60 * 1000) return "skip";

    const storedMax = q.maxDate.get(ym, cp, strike)?.d ?? null; // 있으면 그 날짜까지만 이어 받음
    let cursor = { date: " ", time: " " };
    let cont = "N";
    let contKey = "";
    const seen = new Set();
    let total = 0;

    for (let page = 0; page < MAX_PAGES; page++) {
      const { json, trCont, trContKey } = await lsPost("t8427", t8427Body(ym, cp, strike, cursor), { cont, contKey });
      const raw = json.t8427OutBlock1;
      if (!Array.isArray(raw) || raw.length === 0) {
        if (page === 0 && json.rsp_msg && !/정상|성공/.test(String(json.rsp_msg))) throw new Error(String(json.rsp_msg));
        break;
      }
      const rows = raw
        .map((r) => ({
          ym,
          cp,
          strike,
          date: String(r.date ?? "").trim(),
          open: Number(r.open),
          high: Number(r.high),
          low: Number(r.low),
          close: Number(r.close),
          volume: Number(r.volume),
          openyak: Number(r.openyak),
        }))
        .filter((r) => /^\d{8}$/.test(r.date))
        .map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === "number" && !Number.isFinite(v) ? null : v])));
      upsertMany(rows);
      total += rows.length;

      const oldest = rows.map((r) => r.date).sort()[0];
      if (!oldest || oldest <= cutoff) break; // 필요한 기간까지 받음
      if (storedMax && oldest <= storedMax) break; // 이미 저장된 구간에 도달
      if (trCont === "N") break;
      const ob = json.t8427OutBlock ?? {};
      const nd = String(ob.date ?? "").trim();
      const nt = String(ob.time ?? "").trim();
      const key = `${nd}|${nt}`;
      if (!nd || seen.has(key)) break;
      seen.add(key);
      cursor = { date: nd, time: nt || " " };
      cont = "Y";
      contKey = trContKey;
    }
    q.setState.run(ym, cp, strike, Date.now(), total, null);
    return total;
  }

  // ───────── 전체 동기화 ─────────
  const status = { running: false, startedAt: 0, finishedAt: 0, total: 0, done: 0, current: "", months: [], errors: [], aborted: false };
  const publicStatus = () => ({ ...status, errors: status.errors.slice(-8) });

  async function syncAll() {
    if (status.running) return false;
    Object.assign(status, { running: true, startedAt: Date.now(), finishedAt: 0, total: 0, done: 0, current: "월물표 조회", months: [], errors: [], aborted: false });
    try {
      const boards = [];
      for (const ym of candidateMonths()) {
        if (boards.length >= MAX_MONTHS) break;
        try {
          const b = await fetchBoard(ym);
          if (!b) continue; // 만기 지났거나 미상장 월물
          q.saveBoard.run(b.ym, b.atm, JSON.stringify(b.strikes), b.fut, ymdKst(Date.now()), Date.now());
          boards.push(b);
        } catch (e) {
          status.errors.push(`월물표 ${ym}: ${e instanceof Error ? e.message : e}`);
        }
      }
      status.months = boards.map((b) => b.ym);
      status.total = boards.reduce((n, b) => n + b.strikes.length * 2, 0);

      const closeMs = lastCloseMs();
      const cutoff = ymdKst(Date.now() - 80 * 24 * 3600 * 1000); // 50거래일 + 여유
      let consecutiveErrors = 0;
      outer: for (const b of boards) {
        for (const strike of b.strikes) {
          for (const cp of ["C", "P"]) {
            status.current = `${b.ym} ${cp === "C" ? "콜" : "풋"} ${strike}`;
            try {
              await syncSeries(b.ym, cp, strike, cutoff, closeMs);
              consecutiveErrors = 0;
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e);
              q.setState.run(b.ym, cp, strike, Date.now(), 0, msg);
              status.errors.push(`${status.current}: ${msg}`);
              if (++consecutiveErrors >= 5) {
                status.aborted = true;
                break outer; // 같은 오류가 반복되면 LS 호출을 더 낭비하지 않고 중단
              }
            }
            status.done += 1;
          }
        }
      }
      q.setMeta.run("last_sync_at", String(Date.now()));
    } catch (e) {
      status.errors.push(e instanceof Error ? e.message : String(e));
    } finally {
      status.running = false;
      status.finishedAt = Date.now();
      status.current = "";
      console.log(`[option-sync] 완료 ${status.done}/${status.total}, 오류 ${status.errors.length}${status.aborted ? " (중단됨)" : ""}`);
    }
    return true;
  }

  // ───────── API ─────────
  const cellOf = (map, cp, strike, date, prevDate) => {
    const c = map.get(`${cp}|${strike}|${date}`);
    if (!c) return null;
    const p = prevDate ? map.get(`${cp}|${strike}|${prevDate}`) : undefined;
    const chg = p && p.close > 0 && c.close != null ? Math.round((c.close - p.close) * 100) / 100 : null;
    return { close: c.close, volume: c.volume, openyak: c.openyak, chg };
  };

  app.get("/api/option/months", (_req, res) => {
    res.json({ months: q.allBoards.all(), sync: publicStatus(), enabled });
  });

  app.get("/api/option/board", (req, res) => {
    const ym = String(req.query.ym ?? "");
    const b = q.getBoard.get(ym);
    if (!b) return res.status(404).json({ error: `${ym} 월물표가 아직 없습니다.`, sync: publicStatus() });

    const strikes = JSON.parse(b.strikes);
    const lo = strikes[0];
    const hi = strikes[strikes.length - 1];
    const dates = q.dates.all(ym, lo, hi, HISTORY_DAYS + 1).map((r) => r.date);

    let index = 0;
    if (req.query.date) index = Math.max(0, dates.indexOf(String(req.query.date)));
    else if (req.query.d !== undefined) index = Math.min(Math.max(0, Number(req.query.d) || 0), Math.max(0, dates.length - 1));
    const date = dates[index] ?? null;
    const prevDate = dates[index + 1] ?? null;

    const map = new Map();
    if (date) for (const r of q.cells.all(ym, date, prevDate ?? date, lo, hi)) map.set(`${r.cp}|${r.strike}|${r.date}`, r);

    res.json({
      ym,
      asof: b.asof,
      atm: b.atm,
      fut: b.fut,
      dates,
      index,
      date,
      rows: strikes.map((s) => ({ strike: s, c: date ? cellOf(map, "C", s, date, prevDate) : null, p: date ? cellOf(map, "P", s, date, prevDate) : null })),
      sync: publicStatus(),
    });
  });

  // 오늘(장중) 실시간에 가까운 값: 월물표(t2301)를 그대로 같은 모양으로 내려줌
  app.get("/api/option/live", async (req, res) => {
    const ym = String(req.query.ym ?? "");
    const b = q.getBoard.get(ym);
    if (!b) return res.status(404).json({ error: `${ym} 월물표가 아직 없습니다.` });
    try {
      const { json } = await lsPost("t2301", { t2301InBlock: { yyyymm: ym, gubun: "G" } });
      const mk = (r) => {
        if (!r) return null;
        const sign = String(r.sign);
        const abs = Math.abs(Number(r.change));
        return { close: Number(r.price), volume: Number(r.volume), openyak: Number(r.mgjv), chg: sign === "4" || sign === "5" ? -abs : abs };
      };
      const callBy = new Map((json.t2301OutBlock1 ?? []).map((r) => [Number(r.actprice), r]));
      const putBy = new Map((json.t2301OutBlock2 ?? []).map((r) => [Number(r.actprice), r]));
      const strikes = JSON.parse(b.strikes);
      res.json({ ym, atm: b.atm, fut: Number(json.t2301OutBlock?.gmprice) || null, rows: strikes.map((s) => ({ strike: s, c: mk(callBy.get(s)), p: mk(putBy.get(s)) })), at: Date.now() });
    } catch (e) {
      res.status(502).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.get("/api/option/sync-status", (_req, res) => res.json(publicStatus()));

  app.post("/api/option/sync", (_req, res) => {
    if (!enabled) return res.status(500).json({ error: "LS_APPKEY / LS_APPSECRET 가 설정되지 않았습니다." });
    if (status.running) return res.status(409).json({ error: "이미 수집 중입니다.", sync: publicStatus() });
    syncAll();
    res.status(202).json({ started: true });
  });

  // t8427 첫 페이지 원본 응답 확인용 (만기 지난 월물이 실제로 조회되는지, 한 번에 몇 건 오는지 점검)
  app.get("/api/option/probe", async (req, res) => {
    if (!enabled) return res.status(500).json({ error: "LS_APPKEY / LS_APPSECRET 가 설정되지 않았습니다." });
    const ym = String(req.query.ym ?? "");
    const cp = req.query.cp === "P" ? "P" : "C";
    const strike = Number(req.query.strike ?? q.getBoard.get(ym)?.atm);
    if (!/^\d{6}$/.test(ym) || !Number.isFinite(strike)) return res.status(400).json({ error: "ym=YYYYMM&cp=C|P&strike=숫자 가 필요합니다." });
    try {
      const request = t8427Body(ym, cp, strike, { date: " ", time: " " });
      const { json, trCont } = await lsPost("t8427", request);
      const rows = Array.isArray(json.t8427OutBlock1) ? json.t8427OutBlock1 : [];
      res.json({ request, trCont, rowCount: rows.length, firstRows: rows.slice(0, 3), lastRow: rows[rows.length - 1] ?? null, outBlock: json.t8427OutBlock ?? null, rsp_cd: json.rsp_cd, rsp_msg: json.rsp_msg });
    } catch (e) {
      res.status(502).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // ───────── 자동 갱신: 서버 시작 직후 + 10분마다 확인, 장 마감 후 아직 안 받았으면 수집 ─────────
  const tick = () => {
    if (!enabled || status.running) return;
    const lastSync = Number(q.getMeta.get("last_sync_at")?.value ?? 0);
    const due = lastCloseMs() + 5 * 60 * 1000;
    if (Date.now() >= due && lastSync < due) syncAll();
  };
  if (enabled) {
    setTimeout(tick, 5000);
    setInterval(tick, 10 * 60 * 1000);
  } else {
    console.warn("[warn] LS_APPKEY/LS_APPSECRET 미설정: 옵션 이력 자동 수집이 꺼져 있습니다.");
  }
}
