// 행사가 누락 E2E 검증 (목서버 사용 — LS 호출 없음, 그래도 수십 초 걸립니다)
//
//   node scripts/verify-strikes.mjs                  전체 시나리오 (느림)
//   node scripts/verify-strikes.mjs baseline         특정 시나리오만
//   VERIFY_YEARS=5 node scripts/verify-strikes.mjs   5년치(60개월)로 확대
//
// 이미 수집된 DB만 빠르게 감사하려면 (네트워크·목서버 불필요, 즉시 끝남):
//   node scripts/audit-strikes.mjs <DB경로>
//
// "정답"은 option/rule.js 의 chainAround(= 그 지수 수준의 실제 상장 격자)이고,
// 수집 결과(DB)와 1:1 대조해 missing(누락) / extra(초과)를 셉니다.
// 수집기는 규칙을 모른 채 2.5 로 전부 훑으므로, 간격이 2.5든 5든 10이든 누락이 없어야 합니다.

import { spawn } from "node:child_process";
import fs from "node:fs";
import { openStore } from "../server/option/db.js";
import { createBackfill } from "../server/option/backfill.js";
import { createLs } from "../server/option/ls.js";
import { compare, chainAround } from "../server/option/rule.js";
import { TABLE_MONTHS } from "../server/option/expiry.js";

const PORT = 4011;
const ROOT = new URL("..", import.meta.url).pathname;
const STEP = 2.5;
const WING_SLOTS = Number(process.env.BACKFILL_WING_SLOTS || 100);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function mock(env) {
  const p = spawn("node", ["server/mock-ls.mjs"], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), ...env }, stdio: "ignore" });
  await wait(1500);
  return p;
}

/** 한 시나리오: 목서버 띄우고 → 수집 → 정답과 대조 */
async function runCase(name, env = {}, opts = {}) {
  const dir = `${ROOT}.verify/data-${name}`;
  fs.rmSync(dir, { recursive: true, force: true });

  process.env.LS_HISTORY_INTERVAL_MS = "0";
  process.env.BACKFILL_MONTH_PAUSE_MS = "0";

  const srv = await mock(env);
  let result;
  try {
    const store = openStore(dir);
    const ls = createLs({ getToken: async () => "mock-token", lsBase: `http://localhost:${PORT}` });
    const bf = createBackfill({ ls, store });

    const r = bf.start({ years: Number(process.env.VERIFY_YEARS || 1) });
    if (!r.ok) throw new Error(`start 실패: ${r.reason}`);
    while (bf.isRunning()) await wait(60);

    const s = bf.status();
    let months = 0;
    let perfect = 0;
    let missing = 0;
    let extra = 0;
    let review = 0;
    let cut = 0; // 100칸 창 밖이라 애초에 조회 대상이 아닌 행사가
    const bad = [];

    for (const ym of TABLE_MONTHS) {
      const m = s.months.find((x) => x.ym === ym);
      if (m?.status === "needs_review") {
        review++;
        continue;
      }
      if (!m || (m.status !== "done" && m.status !== "partial")) continue;
      months++;

      const exp = store.getBoard(ym)?.asof;
      const idx = exp ? store.indexOn(exp) : null;
      if (!idx) continue;

      // 정답 격자: **목서버가 실제로 상장한 범위**와 같은 배수를 써야 합니다.
      // (여기를 기본값으로 두면 MOCK_WIDE 처럼 범위를 바꾼 케이스에서 전부 "초과"로 오탐됩니다)
      const all = opts.wide ? chainAround(idx.close, { lowerMul: 0.2, upperMul: 2.5 }) : chainAround(idx.close);

      // 수집기는 등가 ±100칸만 조회하므로, 그 창 안만 "반드시 있어야 하는 것"입니다.
      const atm = Math.round(idx.close / STEP) * STEP;
      const lo = atm - WING_SLOTS * STEP;
      const hi = atm + WING_SLOTS * STEP;
      const expected = all.filter((k) => k >= lo && k <= hi);
      cut += all.length - expected.length;

      const c = compare(expected, store.strikesOf(ym));
      missing += c.missing.length;
      extra += c.extra.length;
      if (c.missing.length === 0 && c.extra.length === 0) perfect++;
      else bad.push({ ym, missing: c.missing, extra: c.extra });
    }

    result = { name, total: s.total, months, perfect, missing, extra, review, cut, warnings: s.warnings, bad };
  } finally {
    srv.kill("SIGKILL");
    await wait(300);
  }

  const tag = result.missing === 0 && result.extra === 0 ? "PASS" : "FAIL";
  console.log(
    `[${tag}] ${result.name.padEnd(12)} 월물 ${result.months}/${result.total} | 완전일치 ${result.perfect} | 누락 ${result.missing} | 초과 ${result.extra} | 확인필요 ${result.review} | 창밖 ${result.cut}`,
  );
  for (const b of result.bad.slice(0, 3)) {
    console.log(`        ${b.ym}: 누락 ${b.missing.length} [${b.missing.slice(0, 8).join(", ")}] 초과 ${b.extra.length} [${b.extra.slice(0, 8).join(", ")}]`);
  }
  if (result.warnings?.length) console.log(`        경고: ${result.warnings.slice(0, 3).join(" / ")}`);
  return result;
}

const only = process.argv[2];
// wide: 목서버가 훨씬 넓게 상장 → 100칸 상한에 걸리는지 확인 (기대값도 같은 범위로 계산)
const cases = [
  ["baseline", {}, {}], // 정상 상장
  ["wide", { MOCK_WIDE: "1" }, { wide: true }], // 상장 범위 확대 → 상한 경고
  ["review", { MOCK_HOLIDAY_DATES: "20261112,20251002" }, {}], // 만기일 지수 없음 → needs_review
  ["shortdata", { MOCK_SHIFT_END: "1" }, {}], // 만기 직전 6거래일 데이터 없음
];

const all = [];
for (const [name, env, opts] of cases) {
  if (only && only !== name) continue;
  all.push(await runCase(name, env, opts));
}
const failed = all.filter((r) => r.missing > 0 || r.extra > 0);
console.log(failed.length === 0 ? "\n전 시나리오 통과 (누락 0 / 초과 0)" : `\n실패 ${failed.length}건`);
process.exit(failed.length === 0 ? 0 : 1);
