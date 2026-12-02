// DB 조회 — 네트워크를 전혀 쓰지 않고 SQLite 만 읽습니다 (즉시 끝남).
//
// "그 날짜 데이터가 제대로 들어있나"를 눈으로 확인하는 도구입니다.
//
//   node scripts/query-db.mjs 20261201              그 날짜, 데이터가 있는 전 월물
//   node scripts/query-db.mjs 20261201 202612       그 날짜의 12월물만
//   node scripts/query-db.mjs 202612                그 월물의 날짜별 현황 (구멍 찾기)
//   node scripts/query-db.mjs 202612 --dates        위와 같음 (명시)
//
// 옵션
//   --db <경로>      DB 파일 또는 폴더 (기본: DATA_DIR 또는 ./data)
//   --json           기계용 JSON
//   --csv            종목 행을 CSV 로 (엑셀에 붙여넣기용)
//   --limit N        종목 출력을 N개로 제한 (기본: 전부)
//   --all            --limit 무시하고 전부
//
// 검사 항목
//   ① 그 날짜의 KOSPI200 지수 종가가 있는가 (등가 계산의 전제)
//   ② 행사가가 콜/풋 짝으로 들어왔는가
//   ③ 종가가 비었거나 0 인 칸이 있는가
//   ④ 월물표(boards)에 기록된 상장 행사가와 그 날짜 행사가가 일치하는가
//   ⑤ 월물별 날짜 구멍 (거래일인데 데이터가 없는 날)

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => {
  const i = argv.indexOf(n);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d;
};
const positional = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--")));

const asJson = flag("--json");
const asCsv = flag("--csv");
const showAll = flag("--all");
const limit = showAll ? 0 : Number(opt("--limit", 0)) || 0;
const wantDates = positional.filter((a) => /^\d{8}$/.test(a));
const wantYms = positional.filter((a) => /^\d{6}$/.test(a));

const r2 = (v) => Math.round(v * 100) / 100;
const fmt = (v, d = 2) =>
  v === null || v === undefined || !Number.isFinite(v) ? "-" : Number(v).toLocaleString("ko-KR", { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtK = (v) => (v === null || v === undefined || !Number.isFinite(v) ? "-" : Number(v).toLocaleString("ko-KR"));
const pad = (s, n) => String(s).padStart(n);
const padE = (s, n) => String(s).padEnd(n);
// --csv / --json 은 표준출력을 데이터로만 채워야 하므로(파이프로 넘길 수 있게),
// 사람용 안내는 stderr 로 보냅니다.
const info = asCsv || asJson ? console.error : console.log;

// ── DB 열기 (읽기 전용) ──
const raw = opt("--db", process.env.DATA_DIR || "./data");
const dbFile = raw.endsWith(".db") ? raw : path.join(raw, "option-history.db");
if (!fs.existsSync(dbFile)) {
  console.error(`[조회] DB 파일이 없습니다: ${dbFile}`);
  console.error("       --db <경로> 로 지정하거나, 먼저 수집을 실행하세요.");
  process.exit(1);
}
const db = new Database(dbFile, { readonly: true });
const q = (sql, ...p) => db.prepare(sql).all(...p);
const q1 = (sql, ...p) => db.prepare(sql).get(...p);

// ── 원시 조회 ──
const rowsOn = (ym, date) =>
  q(`SELECT cp, strike, open, high, low, close, volume, openyak
     FROM daily WHERE ym=? AND date=? ORDER BY strike, cp`, ym, date);
const ymsOnDate = (date) => q(`SELECT DISTINCT ym FROM daily WHERE date=? ORDER BY ym`, date).map((r) => r.ym);
const allYms = () => q(`SELECT DISTINCT ym FROM daily ORDER BY ym`).map((r) => r.ym);
const indexOn = (date) => q1(`SELECT date, close FROM index_daily WHERE date=?`, date);
const boardOf = (ym) => q1(`SELECT * FROM boards WHERE ym=?`, ym);
const datesOf = (ym) => q(`SELECT DISTINCT date FROM daily WHERE ym=? ORDER BY date DESC`, ym).map((r) => r.date);
const prevDateOf = (ym, date) =>
  q1(`SELECT MAX(date) AS d FROM daily WHERE ym=? AND date < ?`, ym, date)?.d ?? null;
/** 그 구간의 거래일 (지수 일봉 = 거래일 달력) */
const tradingDays = (from, to) =>
  q(`SELECT date FROM index_daily WHERE date>=? AND date<=? ORDER BY date`, from, to).map((r) => r.date);

const STEP = 2.5;
const atmOf = (close) => (Number.isFinite(close) ? r2(Math.round(close / STEP) * STEP) : null);

// ── 한 날짜 + 한 월물 출력 ──
function dumpDateMonth(ym, date) {
  const rows = rowsOn(ym, date);
  const idx = indexOn(date);
  const board = boardOf(ym);
  const prev = prevDateOf(ym, date);
  const prevRows = prev ? rowsOn(ym, prev) : [];
  const prevMap = new Map(prevRows.map((r) => [`${r.cp}|${r.strike}`, r.close]));

  const strikes = [...new Set(rows.map((r) => r.strike))].sort((a, b) => a - b);
  const callBy = new Map(rows.filter((r) => r.cp === "C").map((r) => [r.strike, r]));
  const putBy = new Map(rows.filter((r) => r.cp === "P").map((r) => [r.strike, r]));

  // 검사
  const issues = [];
  const notes = [];
  const unpaired = strikes.filter((k) => !callBy.has(k) || !putBy.has(k));
  const emptyClose = rows.filter((r) => r.close === null || !(r.close > 0));
  const boardStrikes = board?.strikes ? JSON.parse(board.strikes) : null;

  if (rows.length === 0) issues.push(`${ym} ${date} 에 저장된 행이 0개입니다`);
  if (!idx) issues.push(`${date} 의 KOSPI200 지수가 DB에 없음 (등가 계산 불가)`);
  if (unpaired.length > 0) issues.push(`콜/풋 짝 불일치 ${unpaired.length}건 (예: ${unpaired.slice(0, 5).join(", ")})`);
  if (emptyClose.length > 0) issues.push(`종가가 없거나 0 인 칸 ${emptyClose.length}개`);
  if (boardStrikes) {
    const got = new Set(strikes);
    const missing = boardStrikes.filter((k) => !got.has(k));
    if (missing.length > 0) issues.push(`월물표(${boardStrikes.length}개) 대비 그날 행사가 ${missing.length}개 누락 (예: ${missing.slice(0, 5).join(", ")})`);
    const extra = strikes.filter((k) => !boardStrikes.includes(k));
    if (extra.length > 0) issues.push(`월물표에 없는 행사가 ${extra.length}개 (예: ${extra.slice(0, 5).join(", ")})`);
  } else {
    notes.push("월물표(boards) 기록 없음 — 누락 대조를 건너뜁니다");
  }

  // 간격 분포
  const gaps = new Map();
  for (let i = 1; i < strikes.length; i++) {
    const g = r2(strikes[i] - strikes[i - 1]);
    gaps.set(g, (gaps.get(g) ?? 0) + 1);
  }
  const gapStr = [...gaps.entries()].sort((a, b) => b[1] - a[1]).map(([g, n]) => `${g}p×${n}`).join(", ") || "-";

  const atm = idx ? atmOf(idx.close) : null;
  const atmNearest = strikes.length ? strikes.reduce((b, s) => (Math.abs(s - (idx?.close ?? 0)) < Math.abs(b - (idx?.close ?? 0)) ? s : b), strikes[0]) : null;

  if (asJson) return { ym, date, index: idx ?? null, atm, strikes: strikes.length, rows: rows.length, prevDate: prev, issues, notes, gapStr, data: rows };

  info(`\n■ ${ym} · ${date}${prev ? `  (직전 저장일 ${prev})` : ""}`);
  info(
    `   지수 ${idx ? fmt(idx.close) : "-"}  |  등가 ${atm !== null ? fmt(atm, 1) : "-"}` +
      `${atmNearest !== null && atmNearest !== atm ? ` (실제 최근접 ${fmt(atmNearest, 1)})` : ""}` +
      `  |  행사가 ${strikes.length}개  |  행 ${rows.length}개` +
      `${strikes.length ? `  |  범위 ${fmt(strikes[0], 1)} ~ ${fmt(strikes[strikes.length - 1], 1)}` : ""}`,
  );
  info(`   간격 ${gapStr}`);
  if (board) info(`   월물표: 등가 ${fmt(board.atm, 1)}, 행사가 ${boardStrikes?.length ?? "?"}개, 기준일 ${board.asof}`);

  if (asCsv) {
    console.log("ym,date,strike,cp,close,volume,openyak,prevClose,chg");
    for (const r of rows) {
      const p = prevMap.get(`${r.cp}|${r.strike}`) ?? null;
      const chg = p !== null && r.close !== null ? r2(r.close - p) : null;
      console.log([ym, date, r.strike, r.cp, r.close ?? "", r.volume ?? "", r.openyak ?? "", p ?? "", chg ?? ""].join(","));
    }
    return { ym, date, strikes: strikes.length, rows: rows.length, issues };
  }

  const cap = limit > 0 && strikes.length > limit ? limit : strikes.length;
  const head =
    `${padE("행사가", 8)}${pad("콜 종가", 10)}${pad("전일비", 9)}${pad("거래량", 9)}${pad("미결", 8)}` +
    `  |${pad("풋 종가", 10)}${pad("전일비", 9)}${pad("거래량", 9)}${pad("미결", 8)}`;
  console.log(`\n   ${head}`);
  console.log("   " + "─".repeat(head.length));

  for (let i = 0; i < cap; i++) {
    const k = strikes[i];
    const c = callBy.get(k);
    const p = putBy.get(k);
    const cell = (side) => {
      const r = side === "c" ? c : p;
      if (!r) return `${pad("-", 10)}${pad("-", 9)}${pad("-", 9)}${pad("-", 8)}`;
      const pv = prevMap.get(`${r.cp}|${k}`);
      const chg = pv !== null && pv !== undefined && r.close !== null ? r2(r.close - pv) : null;
      const sign = chg === null ? "" : chg > 0 ? "▲" : chg < 0 ? "▼" : "";
      const mark = r.close === null || !(r.close > 0) ? "!" : "";
      return `${pad(fmt(r.close) + mark, 10)}${pad(sign + (chg === null ? "-" : fmt(Math.abs(chg))), 9)}${pad(fmtK(r.volume), 9)}${pad(fmtK(r.openyak), 8)}`;
    };
    const isAtm = k === atmNearest;
    console.log(`   ${padE(fmt(k, 1) + (isAtm ? " ★" : ""), 8)}${cell("c")}  |${cell("p")}`);
  }
  if (cap < strikes.length) console.log(`   … 나머지 ${strikes.length - cap}개 생략 (--all 로 전부)`);

  for (const s of issues) console.log(`   ✗ ${s}`);
  for (const s of notes) console.log(`   · ${s}`);
  if (issues.length === 0) console.log(`   ✓ 정상 — 콜/풋 짝·종가·월물표 대조 모두 통과`);

  return { ym, date, index: idx ?? null, atm, strikes: strikes.length, rows: rows.length, prevDate: prev, issues, notes, gapStr };
}

// ── 한 월물의 날짜별 현황 ──
function dumpMonth(ym) {
  const dates = datesOf(ym);
  if (dates.length === 0) {
    console.log(`\n■ ${ym}: 저장된 데이터가 없습니다.`);
    return { ym, dates: 0, issues: [`${ym} 데이터 없음`] };
  }
  const newest = dates[0];
  const oldest = dates[dates.length - 1];
  const per = q(
    `SELECT date, COUNT(*) n, COUNT(DISTINCT strike) ks,
            SUM(CASE WHEN cp='C' THEN 1 ELSE 0 END) c, SUM(CASE WHEN cp='P' THEN 1 ELSE 0 END) p
     FROM daily WHERE ym=? GROUP BY date ORDER BY date DESC`, ym);

  // 거래일인데 없는 날 (지수 일봉 = 거래일 달력)
  const cal = tradingDays(oldest, newest);
  const have = new Set(dates);
  const missing = cal.filter((d) => !have.has(d));

  // ── 행사가는 시간이 지나면 늘기만 합니다(신규 상장). 그래서 절대값이 아니라
  //    "직전 최대치보다 줄었는가"(dip)를 봐야 합니다. 오래된 날짜가 적은 것은 정상.
  const asc = [...per].reverse(); // 오래된 → 최신
  let runMax = 0;
  const dips = [];
  for (const r of asc) {
    if (r.ks < runMax) dips.push({ date: r.date, ks: r.ks, prevMax: runMax });
    runMax = Math.max(runMax, r.ks);
  }

  // ── 종목별 행 수는 그 종목이 상장돼 있던 구간(첫 등장~마지막 등장) 안의 날짜 수와 비교합니다.
  //    새로 상장한 월물은 날짜 자체가 적으므로 "9행"이 정상입니다.
  const stats = q(`SELECT cp, strike, COUNT(*) n, MIN(date) f, MAX(date) l FROM daily WHERE ym=? GROUP BY cp, strike`, ym);
  const spanOf = (f, l) => dates.filter((d) => d >= f && d <= l).length;
  const sparse = stats.filter((s) => s.n < spanOf(s.f, s.l));
  const maxStrikes = Math.max(0, ...per.map((r) => r.ks));
  const oneSide = per.filter((r) => r.c !== r.p);

  const board = boardOf(ym);
  const issues = [];
  if (missing.length > 0) issues.push(`거래일 구멍 ${missing.length}일 (${missing.slice(0, 8).join(", ")})`);
  if (dips.length > 0) issues.push(`행사가가 줄어든 날 ${dips.length}일 (예: ${dips[0].date} ${dips[0].ks}개 < ${dips[0].prevMax}개)`);
  if (sparse.length > 0) issues.push(`상장 구간 대비 행이 빠진 종목 ${sparse.length}개 (예: ${sparse[0].cp}${sparse[0].strike} ${sparse[0].n}/${spanOf(sparse[0].f, sparse[0].l)}행)`);
  if (oneSide.length > 0) issues.push(`콜/풋 개수가 다른 날 ${oneSide.length}일 (예: ${oneSide[0].date} 콜${oneSide[0].c}/풋${oneSide[0].p})`);

  if (asJson) return { ym, dates: dates.length, oldest, newest, missing, dips, sparse: sparse.length, issues, per, board };

  console.log(`\n■ ${ym}  ${oldest} ~ ${newest}  (${dates.length}일)`);
  console.log(`   월물표: 등가 ${fmt(board?.atm, 1)}, 행사가 ${board?.strikes ? JSON.parse(board.strikes).length : "?"}개, 기준일 ${board?.asof ?? "-"}`);
  console.log(`   종목 ${stats.length}개, 총 ${per.reduce((a, r) => a + r.n, 0)}행, 하루 최대 행사가 ${maxStrikes}개\n`);
  console.log(`   ${padE("날짜", 12)}${pad("행", 7)}${pad("행사가", 8)}${pad("콜", 6)}${pad("풋", 6)}  비고`);
  console.log("   " + "─".repeat(52));
  const dipSet = new Set(dips.map((d) => d.date));
  const show = limit > 0 ? limit : 60;
  for (const r of per.slice(0, show)) {
    const note = r.c !== r.p ? "콜/풋 불일치" : dipSet.has(r.date) ? "행사가 감소" : "";
    console.log(`   ${padE(r.date, 12)}${pad(r.n, 7)}${pad(r.ks, 8)}${pad(r.c, 6)}${pad(r.p, 6)}  ${note}`);
  }
  if (per.length > show) console.log(`   … ${per.length - show}일 생략 (--limit N)`);

  if (missing.length > 0) {
    console.log(`\n   ✗ 거래일인데 없는 날 ${missing.length}일:`);
    console.log(`     ${missing.join(", ")}`);
  }
  for (const s of issues.filter((x) => !x.startsWith("거래일 구멍"))) console.log(`   ✗ ${s}`);
  if (issues.length === 0) console.log(`\n   ✓ 정상 — 거래일 구멍 없음 · 행사가 단조 증가 · 콜/풋 짝 · 종목별 행 누락 없음`);
  return { ym, dates: dates.length, oldest, newest, missing, dips, sparse: sparse.length, issues, per, board };
}

// ── 실행 ──
info(`[조회] DB: ${dbFile}`);

let exit = 0;
try {
  if (wantDates.length > 0) {
    // 날짜 모드
    const out = [];
    const emptyDates = [];
    for (const date of wantDates) {
      const yms = wantYms.length > 0 ? wantYms : ymsOnDate(date);
      if (yms.length === 0) {
        emptyDates.push(date);
        if (!asJson) {
          info(`\n■ ${date}: 이 날짜에 저장된 데이터가 전혀 없습니다.`);
          const r = q1(`SELECT MIN(date) a, MAX(date) b FROM daily`);
          info(`   DB 전체 날짜 범위: ${r?.a ?? "-"} ~ ${r?.b ?? "-"}`);
        }
        continue;
      }
      for (const ym of yms) out.push(dumpDateMonth(ym, date));
    }
    if (asJson) console.log(JSON.stringify(out, null, 2));
    else if (!asCsv) {
      const bad = out.filter((o) => (o.issues ?? []).length > 0);
      console.log(`\n[요약] ${wantDates.join(",")} — 월물 ${out.length}개 조회, 문제 ${bad.length}개` +
        (emptyDates.length ? `, 데이터 없음 ${emptyDates.length}일` : ""));
      if (bad.length === 0 && emptyDates.length === 0) {
        console.log("[판정] OK — 요청한 날짜 데이터가 정상으로 들어 있습니다");
      } else {
        if (emptyDates.length) console.log(`[판정] FAIL — 저장된 행이 없는 날짜: ${emptyDates.join(", ")}`);
        else console.log("[판정] FAIL — 위 ✗ 항목을 확인하세요");
        exit = 1;
      }
    }
    if (out.some((o) => (o.issues ?? []).length > 0)) exit = 1;
    if (emptyDates.length > 0) exit = 1;
  } else if (wantYms.length > 0) {
    // 월물 모드
    const out = wantYms.map((ym) => dumpMonth(ym));
    if (asJson) console.log(JSON.stringify(out, null, 2));
    if (!asJson) {
      const bad = out.filter((o) => (o.issues ?? []).length > 0);
      console.log(`\n[요약] 월물 ${out.length}개 — 문제 ${bad.length}개`);
      if (bad.length === 0) console.log("[판정] OK");
      else exit = 1;
    }
    if (out.some((o) => (o.issues ?? []).length > 0)) exit = 1;
  } else {
    // 인자 없음: 전체 현황
    const yms = allYms();
    const range = q1(`SELECT MIN(date) a, MAX(date) b FROM daily`);
    const idxr = q1(`SELECT MIN(date) a, MAX(date) b, COUNT(*) n FROM index_daily`);
    console.log(`\n■ DB 전체`);
    console.log(`   옵션 데이터: ${range?.a ?? "-"} ~ ${range?.b ?? "-"}  (월물 ${yms.length}개: ${yms.join(", ") || "-"})`);
    console.log(`   지수 일봉  : ${idxr?.a ?? "-"} ~ ${idxr?.b ?? "-"}  (${idxr?.n ?? 0}일)`);
    for (const ym of yms) dumpMonth(ym);
    console.log(`\n사용법: node scripts/query-db.mjs <YYYYMMDD> [YYYYMM]`);
  }
} catch (e) {
  console.error(`[조회] 실패: ${e instanceof Error ? e.message : e}`);
  exit = 1;
} finally {
  db.close();
}

process.exit(exit);