// 수집 결과 감사 — LS 를 한 번도 호출하지 않고 DB만 읽습니다 (즉시 끝남)
//
//   node scripts/audit-strikes.mjs                      운영 DB (DATA_DIR 또는 ./data)
//   node scripts/audit-strikes.mjs ./data               DB 경로 지정
//   node scripts/audit-strikes.mjs ./data 202611        한 월물만
//   node scripts/audit-strikes.mjs ./data 202611 --list  그 월물 행사가 전체 출력
//   node scripts/audit-strikes.mjs ./data --json        기계용 JSON
//
// 핵심 검사 (사용자 요구: "행사가별로 누락되는 행사가가 없어야 한다")
//   ① 미탐색 구멍 : 최소~최대 행사가 사이 2.5 격자에서 "상장도 미상장확인도 안 된" 자리
//                   → 이게 0 이어야 누락이 없다고 말할 수 있습니다.
//   ② 의심 미상장 : 상장 간격 격자 위에 있는데 미상장으로 확정된 자리 (간격 오해 가능성)
//   ③ 콜/풋 짝    : 한쪽만 상장된 행사가
//   ④ 행 수 부족  : 종목별 50봉에 크게 못 미침
//   ⑤ 만기 초과   : 만기일 이후 데이터 잔존
//   ⑥ 표 정합     : 만기일/그날 지수 존재
// 정보(문제 아님): 100칸 상한 도달, 실제 간격 분포

import { openStore } from "../server/option/db.js";
import { expiryOf } from "../server/option/expiry.js";
import { optionCode } from "../server/option/optcode.js";

const STEP = 2.5; // 수집기가 걷는 최소 격자
const WING_SLOTS = Number(process.env.BACKFILL_WING_SLOTS || 100);
const ROWS_WANT = Number(process.env.BACKFILL_ROWS ?? 50);
const ROWS_MIN = Math.min(ROWS_WANT, 10); // 이보다 적으면 확인 대상

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const listAll = argv.includes("--list");
const onlyYm = argv.find((a) => /^\d{6}$/.test(a)) ?? null;
const dbPath = argv.find((a) => !a.startsWith("--") && !/^\d{6}$/.test(a)) ?? process.env.DATA_DIR ?? "./data";

const r2 = (v) => Math.round(v * 100) / 100;
const fmtS = (v) => (Number.isInteger(v) ? String(v) : String(r2(v)));

const store = openStore(dbPath);
const months = store.getMonths().filter((m) => !onlyYm || m.ym === onlyYm);

if (months.length === 0) {
  console.error(`[감사] ${dbPath} 에 수집된 월물이 없습니다. (경로를 확인하세요)`);
  process.exit(1);
}

/** ① 2.5 격자에서 "상장도 안 됐고 미상장 확인도 안 된" 자리 */
function unexplored(ym, strikes, probes) {
  if (strikes.length === 0) return [];
  const listed = new Set(strikes.map(r2));
  const miss = new Set(probes.filter((p) => p.hit === 0).map((p) => r2(p.strike)));
  const lo = strikes[0];
  const hi = strikes[strikes.length - 1];
  const out = [];
  for (let k = r2(lo + STEP); k < hi - 1e-9; k = r2(k + STEP)) {
    if (!listed.has(k) && !miss.has(k)) out.push(k);
  }
  return out;
}

/** ② 상장 간격 격자 위인데 미상장으로 확정된 자리 */
function suspiciousMisses(ym, strikes, probes) {
  if (strikes.length < 3) return [];
  let minGap = Infinity;
  for (let i = 1; i < strikes.length; i++) minGap = Math.min(minGap, r2(strikes[i] - strikes[i - 1]));
  if (!(minGap > 0) || !Number.isFinite(minGap)) return [];
  const lo = strikes[0];
  const listed = new Set(strikes.map(r2));
  return probes
    .filter((p) => p.hit === 0)
    .map((p) => r2(p.strike))
    .filter((s) => s > lo && s < strikes[strikes.length - 1])
    .filter((s) => Math.abs((s - lo) / minGap - Math.round((s - lo) / minGap)) < 1e-9)
    .filter((s) => !listed.has(s))
    .sort((a, b) => a - b);
}

/** ③ 콜/풋 짝 */
function unpaired(ym, strikes, stats) {
  const codes = new Set(stats.map((s) => optionCode(s.cp, ym, s.strike)));
  const out = [];
  for (const k of strikes) {
    const hasC = codes.has(optionCode("C", ym, k));
    const hasP = codes.has(optionCode("P", ym, k));
    if (hasC !== hasP) out.push({ strike: k, call: hasC, put: hasP });
  }
  return out;
}

/** 간격 분포 */
function gapHist(strikes) {
  const h = new Map();
  for (let i = 1; i < strikes.length; i++) {
    const g = r2(strikes[i] - strikes[i - 1]);
    h.set(g, (h.get(g) ?? 0) + 1);
  }
  return [...h.entries()].sort((a, b) => b[1] - a[1]).map(([gap, count]) => `${fmtS(gap)}p×${count}`);
}

const totals = { months: 0, strikes: 0, series: 0, rows: 0, problems: 0, notes: 0 };
const results = [];

for (const m of months) {
  const ym = m.ym;
  const exp = expiryOf(ym);
  const idx = exp ? store.indexOn(exp) : null;
  const strikes = store.strikesOf(ym).map(r2);
  const probes = store.probesOf(ym);
  const stats = store.seriesStats(ym);
  const issues = [];
  const notes = [];

  if (!exp) issues.push("만기일 표에 없는 월물");
  if (exp && !idx) issues.push(`만기일 ${exp} 의 지수 종가가 DB에 없음`);

  if (strikes.length === 0) {
    issues.push("상장 행사가 0개");
  } else {
    const atm = idx ? r2(Math.round(idx.close / STEP) * STEP) : null;

    // ①
    const gapKeys = unexplored(ym, strikes, probes);
    if (probes.length === 0) {
      notes.push("탐색 기록(strike_probe) 없음 — 이전 버전으로 수집된 데이터입니다. 미탐색 검사를 건너뜁니다.");
    } else if (gapKeys.length > 0) {
      issues.push(`미탐색 구멍 ${gapKeys.length}곳 (예: ${gapKeys.slice(0, 6).map(fmtS).join(", ")})`);
    }

    // ②
    const sus = suspiciousMisses(ym, strikes, probes);
    if (sus.length > 0) {
      issues.push(`의심 미상장 ${sus.length}곳 (예: ${sus.slice(0, 6).map(fmtS).join(", ")})`);
    }

    // ③
    const up = unpaired(ym, strikes, stats);
    if (up.length > 0) {
      issues.push(`콜/풋 짝 불일치 ${up.length}건 (예: ${fmtS(up[0].strike)} 콜${up[0].call ? "O" : "X"}/풋${up[0].put ? "O" : "X"})`);
    }

    // ④
    const short = stats.filter((s) => s.n < ROWS_MIN);
    if (short.length > 0) {
      issues.push(`행 부족 종목 ${short.length}개 (예: ${short[0].cp}${fmtS(short[0].strike)} ${short[0].n}행)`);
    }

    // ⑤
    if (exp) {
      const last = store.maxDateOfMonth(ym);
      if (last && last > exp) issues.push(`만기일(${exp}) 이후 데이터 잔존 (${last})`);
    }

    // 정보
    if (atm !== null) {
      const hiEdge = r2(atm + WING_SLOTS * STEP);
      const loEdge = r2(atm - WING_SLOTS * STEP);
      if (strikes[strikes.length - 1] >= hiEdge - 1e-9) notes.push(`위 ${WING_SLOTS}칸 상한 도달 (${fmtS(strikes[strikes.length - 1])}) — 실제 상장이 더 넓을 수 있음`);
      if (strikes[0] <= loEdge + 1e-9) notes.push(`아래 ${WING_SLOTS}칸 상한 도달 (${fmtS(strikes[0])}) — 실제 상장이 더 넓을 수 있음`);
    }
    notes.push(`간격 ${gapHist(strikes).join(", ")}`);

    totals.months++;
    totals.strikes += strikes.length;
    totals.series += stats.length;
    totals.rows += m.rows ?? 0;
  }

  totals.problems += issues.length;
  totals.notes += notes.length;

  results.push({
    ym,
    status: m.status,
    expiry: exp,
    index: idx?.close ?? null,
    atm: strikes.length && idx ? r2(Math.round(idx.close / STEP) * STEP) : null,
    strikes: strikes.length,
    range: strikes.length ? [strikes[0], strikes[strikes.length - 1]] : [],
    series: stats.length,
    rows: m.rows ?? 0,
    tried: probes.length,
    issues,
    notes: listAll && onlyYm ? undefined : notes,
    list: listAll ? strikes : undefined,
  });
}

// ───────── 출력 ─────────
if (asJson) {
  console.log(JSON.stringify({ dbPath, totals, months: results }, null, 2));
  process.exit(totals.problems === 0 ? 0 : 1);
}

console.log(`[감사] DB: ${dbPath}`);
console.log(`[감사] 월물 ${months.length}개 (${months[0].ym} ~ ${months[months.length - 1].ym}) — 네트워크 호출 없음\n`);
console.log("월물    만기      지수     등가   행사가  범위            종목   행수    상태");
console.log("─".repeat(94));

for (const r of results) {
  console.log(
    `${r.ym}  ${r.expiry ?? "-"}  ${String(r.index !== null ? r2(r.index) : "-").padStart(6)}  ` +
      `${String(r.atm !== null ? fmtS(r.atm) : "-").padStart(5)}  ${String(r.strikes).padStart(5)}  ` +
      `${(r.range.length ? `${fmtS(r.range[0])} ~ ${fmtS(r.range[1])}` : "-").padEnd(14)}  ${String(r.series).padStart(4)}  ${String(r.rows).padStart(6)}  ${r.status ?? "-"}`,
  );
  for (const s of r.issues) console.log(`         ✗ ${s}`);
  for (const s of r.notes ?? []) console.log(`         · ${s}`);
  if (r.list) console.log(`         = ${r.list.map(fmtS).join(" ")}`);
}

console.log("\n" + "─".repeat(94));
console.log(`[요약] 월물 ${totals.months} | 상장 행사가 ${totals.strikes} | 종목 ${totals.series} | 행 ${totals.rows} | 문제 ${totals.problems}`);
if (totals.problems === 0) console.log("[판정] OK — 미탐색 구멍·짝 불일치·행 부족·만기 초과 없음");
else console.log("[판정] ✗ 항목을 확인하세요. 상세: node scripts/audit-strikes.mjs <DB> <YYYYMM> --list");
process.exit(totals.problems === 0 ? 0 : 1);
