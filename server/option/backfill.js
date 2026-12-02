// 옵션 월물 수집 — 확정 만기일 표 + 등가 ±100칸 2.5 격자
//
// 수집 순서 (사용자 확정 로직)
//   1) 만기일은 **계산하지 않고 표에서 가져옵니다** (expiry.js).
//      표에 없는 월물은 추정하지 않고 건너뜁니다.
//   2) 그 만기일 날짜에 **KOSPI200 지수 종가가 있는지** 확인합니다.
//      등가(ATM)를 정하려면 그 날 지수가 반드시 필요합니다.
//      없으면 그 월물은 `needs_review` 로 표시하고 **건너뜁니다**(사용자가 직접 확인).
//   3) 등가 = round(지수 / 2.5) * 2.5.
//      등가에서 위로 2.5씩 100칸, 아래로 2.5씩 100칸을 훑습니다.
//      연속 미상장(12칸 = 30포인트)이면 그쪽은 끝.
//   4) 콜/풋은 행사가가 쌍이고 종목코드 1번째 자리(2↔3)만 다릅니다.
//      그래서 탐색은 콜로만 하고, 찾은 행사가의 풋을 이어서 받습니다.
//      마지막에 **콜/풋 짝 검사**로 누락을 한 번 더 확인합니다.
//   5) 상장된 종목은 만기일부터 과거로 50봉(없으면 그 이하)을 받습니다.

import { addDays, DAY_MS, nowMs, sleep, ymdKst, ymdToUtc, ymLabel } from "./util.js";
import { fetchBoard, fetchIndexDaily, fetchSeries, nearest } from "./series.js";
import { expiryOf, isUnknownMonth, monthsUpTo, TABLE_FIRST } from "./expiry.js";
import { optionCode, unpairedStrikes } from "./optcode.js";

const STEP = 2.5; // 등가·행사가 격자 단위 (실제 간격 2.5/5/10 은 모두 2.5의 배수)
const WING_SLOTS = Number(process.env.BACKFILL_WING_SLOTS || 100); // 등가에서 위/아래 각 몇 칸
const EMPTY_RUN = Number(process.env.BACKFILL_EMPTY_RUN || 12); // 연속 미상장 허용 (2.5×12 = 30포인트)
const ROWS_PER_SERIES = Number(process.env.BACKFILL_ROWS ?? 50); // 종목당 일봉 수
const MONTH_PAUSE_MS = Number(process.env.BACKFILL_MONTH_PAUSE_MS || 2000);
const MAX_CONSEC_ERRORS = 6;
const DEFAULT_YEARS = Number(process.env.BACKFILL_YEARS || 5);
const INDEX_CODE = process.env.INDEX_CODE || "101"; // KOSPI200
const BIG_GAP = Number(process.env.BACKFILL_BIG_GAP || 15); // 이보다 큰 행사가 구멍은 경고
// 만기일에서 이만큼(달력일)보다 더 과거는 저장하지 않습니다. 50거래일 ≈ 75일이라 120일이면 충분합니다.
const BOUND_DAYS = Number(process.env.BACKFILL_BOUND_DAYS ?? 120);
// needs_review 는 여기 넣지 않습니다 — 지수가 나중에 들어오면 다음 실행에서 자동으로 복구되도록
// 매 실행 한 번씩은 다시 확인합니다(지수 조회 1회뿐이라 비용이 없습니다).
const SKIP_STATUSES = ["done", "nodata", "partial"];

class Stop extends Error {}
class Halt extends Error {}

const r2 = (v) => Math.round(v * 100) / 100;

export function createBackfill({ ls, store }) {
  const job = {
    running: false,
    stop: false,
    current: "",
    phase: "",
    startedAt: 0,
    finishedAt: 0,
    errors: [],
    notes: [],
    warnings: [],
    progress: null,
  };

  const savedState = () => store.getMeta("backfill_state");
  const years = () => Number(store.getMeta("backfill_years") ?? DEFAULT_YEARS);
  const warn = (msg) => {
    if (!job.warnings.includes(msg) && job.warnings.length < 60) job.warnings.push(msg);
  };
  const note = (msg) => {
    if (msg && !job.notes.includes(msg) && job.notes.length < 8) job.notes.push(msg);
  };

  // ───────────────────────── 월물 목록 ─────────────────────────
  /**
   * 만기일 표에서 "이미 만기가 지난" 월물만, 최신순 기준 years 년치.
   * 오늘(2026-12-02)이면 202612 는 표에 없고 202611 만기가 11/12 라 최신은 202611.
   */
  function monthList(y) {
    return monthsUpTo(ymdKst(nowMs()), y);
  }

  // ───────────────────────── 만기일 확정 ─────────────────────────
  /**
   * 표의 만기일 + 그 날짜의 지수 종가.
   * 지수가 없으면 등가를 정할 수 없으므로 수집하지 않고 needs_review 로 남깁니다.
   */
  function expiryCheck(ym) {
    const date = expiryOf(ym);
    if (!date) {
      return { ok: false, date: null, reason: isUnknownMonth(ym) ? "만기일 표에 없는 월물" : "만기일 없음" };
    }
    const idx = store.indexOn(date); // 그 날짜 "정확히" — 직전일로 대체하지 않습니다
    if (!idx) {
      return { ok: false, date, reason: `만기일 ${date} 의 ${INDEX_CODE} 지수 종가 없음` };
    }
    return { ok: true, date, close: idx.close, atm: r2(Math.round(idx.close / STEP) * STEP) };
  }

  // ───────────────────────── 지수 ─────────────────────────
  /** 지수 일봉을 수집 범위 시작까지 채웁니다. 지수가 없으면 등가를 못 정합니다. */
  async function refreshIndex(y) {
    const list = monthList(y);
    const today = ymdKst(nowMs());
    // 실제 수집 대상의 첫 월물 기준. (표 전체를 기준으로 잡으면 1년치만 받아도 5년치 지수를 받습니다)
    const first = list[0] ?? TABLE_FIRST;
    const needFrom = addDays(`${first.slice(0, 4)}-${first.slice(4)}-01`.replace(/-/g, ""), -10);
    const range = store.indexRange();

    // 이미 충분하면 다시 받지 않습니다 (min 이 범위를 덮고, max 가 최근이면)
    if (range.n > 0 && range.min <= needFrom && range.max >= ymdKst(nowMs() - 4 * DAY_MS)) {
      return { fetched: 0, range };
    }
    job.phase = "지수 일봉";
    job.current = `${INDEX_CODE} 지수 일봉`;
    const n = await fetchIndexDaily(ls, store, { code: INDEX_CODE, needFrom });
    const after = store.indexRange();
    if (after.n === 0) throw new Halt(`지수(${INDEX_CODE}) 일봉이 조회되지 않습니다. INDEX_CODE 를 확인하세요.`);
    note(`지수 ${after.n}행 (${after.min} ~ ${after.max})`);
    if (after.max < today) note(`지수 최신일 ${after.max} — 오늘(${today}) 자료는 아직 없습니다(장중/휴장).`);
    return { fetched: n, range: after };
  }

  /** 만기일 지수가 없는 월물 = 사용자가 확인해야 할 목록 */
  function needsReview() {
    return monthList(years())
      .filter((ym) => !expiryCheck(ym).ok)
      .map((ym) => ({ ym, ...expiryCheck(ym) }));
  }

  /** 행사가 사이 큰 구멍 (내부 누락 감지) */
  const holesIn = (strikes) => {
    const out = [];
    for (let i = 1; i < strikes.length; i++) {
      const g = r2(strikes[i] - strikes[i - 1]);
      if (g > BIG_GAP) out.push({ from: strikes[i - 1], to: strikes[i], gap: g });
    }
    return out;
  };

  // ───────────────────────── 한 월물 수집 ─────────────────────────
  async function backfillMonth(ym) {
    const label = ymLabel(ym);
    const exp = expiryCheck(ym);

    // ① 만기일/지수가 확정되지 않으면 건너뛰고 로그만 (사용자가 확인)
    if (!exp.ok) {
      store.setMonth(ym, { status: "needs_review", finished_at: nowMs(), note: exp.reason });
      warn(`${label}: ${exp.reason} — 건너뜀(확인 필요)`);
      console.log(`[backfill] ${label} needs_review · ${exp.reason}`);
      return;
    }

    const atm = exp.atm;
    store.setMonth(ym, { status: "running", started_at: nowMs(), finished_at: null, note: null });
    job.phase = label;
    job.current = `${label} · 만기 ${exp.date} · 등가 ${atm}`;

    let consecErr = 0;
    let requests = 0;

    const bump = () => {
      if (job.stop) throw new Stop();
      requests++;
    };

    /** 한 종목 조회. 이미 시도 기록이 있으면 그대로 재사용 (중단 후 이어받기). */
    const probe = async (cp, strike) => {
      if (job.stop) throw new Stop();
      const prev = store.getProbe(ym, cp, strike);
      if (prev) return prev;

      job.current = `${label} · ${cp === "C" ? "콜" : "풋"} ${strike}`;
      bump();
      try {
        const r = await fetchSeries(ls, store, {
          ym,
          cp,
          strike,
          startDate: exp.date,
          maxRows: ROWS_PER_SERIES,
          // 만기일 - 120일 밑으로는 저장하지 않습니다 (50거래일 ≈ 75일).
          // 3/6/9/12월물은 상장이 1년 앞이라 하한선이 없으면 몇 년치가 들어옵니다.
          minDate: addDays(exp.date, -BOUND_DAYS),
        });
        if (r.rows > 0) {
          store.setProbe(ym, cp, strike, 1, r.rows);
          store.setSeriesState(ym, cp, strike, r.rows, null);
          consecErr = 0;
          return { hit: 1, rows: r.rows };
        }
        // 행이 없을 때 "미상장"으로 확정할 수 있는 것은 rsp_cd 가 정상(00000)일 때뿐입니다.
        // 그 밖의 코드는 일시 장애이므로 기록하지 않고 다음 실행에서 다시 시도합니다.
        if (r.code !== "00000") {
          const why = `rsp_cd=${r.code ?? "없음"} ${r.msg}`.trim();
          store.setSeriesState(ym, cp, strike, 0, why);
          job.errors.push(`${job.current}: 응답 확인 불가(${why})`);
          if (++consecErr >= MAX_CONSEC_ERRORS) throw new Halt(`${label}: 확인 불가 ${MAX_CONSEC_ERRORS}회 연속 중단 (${why})`);
          return null;
        }
        store.setProbe(ym, cp, strike, 0, 0);
        store.setSeriesState(ym, cp, strike, 0, null);
        consecErr = 0;
        return { hit: 0, rows: 0 };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        store.setSeriesState(ym, cp, strike, 0, msg);
        job.errors.push(`${job.current}: ${msg}`);
        if (++consecErr >= MAX_CONSEC_ERRORS) throw new Halt(`${label}: 오류 ${MAX_CONSEC_ERRORS}회 연속 중단 (${msg})`);
        return null;
      }
    };

    // ② 등가에서 2.5씩 위/아래 100칸 탐색 (콜 기준 — 콜/풋은 쌍)
    job.phase = `${label} 격자 탐색`;
    const capped = { up: false, down: false };
    const walk = async (dir) => {
      let s = r2(atm + dir * STEP);
      let miss = 0;
      for (let i = 0; i < WING_SLOTS; i++, s = r2(s + dir * STEP)) {
        if (s <= 0) break;
        const r = await probe("C", s);
        if (r === null) continue; // 오류는 "미상장"으로 세지 않음
        if (r.hit) {
          miss = 0;
          if (i === WING_SLOTS - 1) capped[dir > 0 ? "up" : "down"] = true; // 상한에 걸려 잘렸을 수 있음
        } else if (++miss >= EMPTY_RUN) break;
      }
    };
    await probe("C", atm);
    await walk(1);
    await walk(-1);

    // ③ 찾은 행사가의 풋을 이어서 받기 (콜/풋은 반드시 쌍)
    const listedC = store.probesOf(ym).filter((p) => p.cp === "C" && p.hit === 1).map((p) => p.strike).sort((a, b) => a - b);
    job.phase = `${label} 풋 수집`;
    for (const s of listedC) await probe("P", s);

    // ④ 전광판(t2301)이 응답하면 대조용으로만 사용 (현재 상장 월물에만 응답)
    let boardStrikes = null;
    try {
      const b = await fetchBoard(ls, ym);
      if (b && b.strikes.length >= 3) boardStrikes = b.strikes;
    } catch {
      boardStrikes = null;
    }

    // ── 집계 ──
    const probes = store.probesOf(ym);
    const strikesAll = [...new Set(probes.filter((p) => p.hit === 1).map((p) => p.strike))].sort((a, b) => a - b);
    // 오류 메시지 형식은 `${label} · 콜 830: ...` 이므로 label 이 앞에 옵니다.
    const failed = job.errors.filter((e) => e.startsWith(`${label} ·`)).length;

    // 콜/풋 짝 검사 — 한쪽만 있으면 누락입니다
    const listedCodes = new Set(probes.filter((p) => p.hit === 1).map((p) => optionCode(p.cp, ym, p.strike)));
    const unpaired = unpairedStrikes(ym, strikesAll, listedCodes);
    if (unpaired.length > 0) {
      warn(`${label}: 콜/풋 짝 불일치 ${unpaired.length}건 (예: ${unpaired[0].strike} → 콜 ${unpaired[0].call ? "O" : "X"} / 풋 ${unpaired[0].put ? "O" : "X"})`);
    }

    // 전광판 대조 — 격자가 전광판보다 적게 찾았으면 누락
    if (boardStrikes) {
      const saved = new Set(strikesAll);
      const miss = boardStrikes.filter((s) => !saved.has(s));
      if (miss.length > 0) warn(`${label}: 전광판 ${boardStrikes.length}개 중 ${miss.length}개 누락 (${miss.slice(0, 6).join(", ")})`);
    }

    // 상한(100칸)에 걸렸으면 범위가 잘렸을 수 있음
    if (capped.up || capped.down) {
      warn(`${label}: ${capped.up ? "위" : ""}${capped.down ? "아래" : ""} ${WING_SLOTS}칸 상한에 걸림 — 실제 상장이 더 넓을 수 있습니다`);
    }

    const holes = holesIn(strikesAll);
    if (holes.length > 0) warn(`${label}: 행사가 ${holes.length}곳에 ${BIG_GAP} 초과 구멍 (예: ${holes[0].from} → ${holes[0].to})`);

    // ── 저장 ──
    const status = failed > 0 ? "partial" : strikesAll.length > 0 ? "done" : "nodata";
    const notes = [];
    notes.push(`행사가 ${strikesAll.length}개 (${strikesAll[0]?.toFixed(1) ?? "-"} ~ ${strikesAll[strikesAll.length - 1]?.toFixed(1) ?? "-"})`);
    notes.push(`등가 ${atm} · 지수 ${exp.close}`);
    notes.push(`만기 ${exp.date} (표 확정)`);
    if (status === "nodata") notes.push("등가 근처에서 상장 행사가를 찾지 못했습니다");
    if (status === "partial") notes.push(`오류 ${failed}건 — 다시 시작하면 해당 종목만 재시도`);
    if (unpaired.length > 0) notes.push(`콜/풋 짝 불일치 ${unpaired.length}건`);
    if (holes.length > 0) notes.push(`구멍 ${holes.length}곳`);

    store.setMonth(ym, {
      status,
      finished_at: nowMs(),
      note: notes.join(" · "),
      strikes: strikesAll.length,
      series_done: probes.filter((p) => p.hit === 1).length,
      rows: store.rowCount(ym),
    });
    if (strikesAll.length > 0) store.saveBoard(ym, nearest(strikesAll, atm), strikesAll, null, exp.date);

    job.progress = { ym, strikes: strikesAll.length, rows: store.rowCount(ym), requests, expiry: exp.date, atm, unpaired: unpaired.length, holes: holes.length };
    console.log(
      `[backfill] ${label} ${status} · 만기 ${exp.date} · 등가 ${atm} · 행사가 ${strikesAll.length}개 · 요청 ${requests}회` +
        (unpaired.length ? ` · 짝불일치 ${unpaired.length}` : "") +
        (holes.length ? ` · 구멍 ${holes.length}` : ""),
    );
  }

  // ───────────────────────── 실행 ─────────────────────────
  async function run() {
    job.running = true;
    job.stop = false;
    job.errors = [];
    job.notes = [];
    job.warnings = [];
    job.startedAt = nowMs();
    job.finishedAt = 0;
    job.progress = null;
    store.setMeta("backfill_state", "running");
    try {
      const y = years();
      await refreshIndex(y);

      const list = monthList(y);
      if (list.length === 0) throw new Halt("수집할 월물이 없습니다 (만기일 표 확인)");
      store.ensureMonths(list);
      store.dropMonthsExcept(list); // 표 범위 밖(12월·내년) 월물은 목록에서 제거

      const todo = store
        .getMonths()
        .filter((m) => list.includes(m.ym) && !SKIP_STATUSES.includes(m.status))
        .sort((a, b) => b.ym.localeCompare(a.ym)); // 최신(202611) → 과거

      note(`대상 ${list.length}개 월물 (${list[0]} ~ ${list[list.length - 1]}), 남은 ${todo.length}개`);

      for (const m of todo) {
        if (job.stop) throw new Stop();
        await backfillMonth(m.ym);
        await sleep(MONTH_PAUSE_MS);
      }
      store.setMeta("backfill_state", "done");
      console.log(`[backfill] 완료 (${list.length}개 월물)`);
    } catch (e) {
      store.setMeta("backfill_state", "paused");
      if (!(e instanceof Stop)) {
        job.errors.push(e instanceof Error ? e.message : String(e));
        console.error("[backfill] 중단:", e instanceof Error ? e.message : e);
      }
    } finally {
      job.running = false;
      job.current = "";
      job.phase = "";
      job.finishedAt = nowMs();
    }
  }

  // ───────────────────────── 초기화 ─────────────────────────
  /** 옵션 데이터를 지웁니다(지수 일봉은 남깁니다). months 를 주면 그 월물만. */
  function reset({ months } = {}) {
    if (job.running) return { ok: false, reason: "수집 중에는 초기화할 수 없습니다. 먼저 중단하세요." };
    const list = months && months.length > 0 ? months : store.getMonths().map((m) => m.ym);
    const rows = store.wipeMonths(list);
    store.setMeta("backfill_state", "idle");
    store.setMeta("backfill_step", "");
    console.log(`[backfill] 초기화: ${list.length}개 월물 (${list[0] ?? "-"} ~ ${list[list.length - 1] ?? "-"}), ${rows}행 삭제`);
    return { ok: true, months: list.length, rows, list };
  }

  function start({ years: y, reset: doReset } = {}) {
    if (job.running) return { ok: false, reason: "이미 수집 중입니다." };
    const n = Number(y ?? years());
    if (!(n >= 1 && n <= 10)) return { ok: false, reason: "years 는 1~10 사이여야 합니다." };
    store.setMeta("backfill_years", n);
    let cleared = null;
    if (doReset) {
      const r = reset({ months: null });
      if (!r.ok) return r;
      cleared = { months: r.months, rows: r.rows };
    }
    const list = monthList(n);
    store.ensureMonths(list);
    store.resetRetryable();
    run().catch((e) => console.error("[backfill] 예기치 못한 오류:", e instanceof Error ? e.message : e));
    return { ok: true, months: list.length, range: [list[0], list[list.length - 1]], cleared };
  }

  const stop = () => {
    if (!job.running) return false;
    job.stop = true;
    return true;
  };

  const resumeIfNeeded = () => {
    if (savedState() === "running" && !job.running) {
      console.log("[backfill] 이전 수집이 중단된 채 종료되어 이어서 진행합니다.");
      start({});
    }
  };

  // ───────────────────────── 감사 ─────────────────────────
  /** 한 월물 감사: 시도 / 상장 / 저장 / 짝 을 대조해 누락을 드러냅니다. */
  function audit(ym) {
    const probes = store.probesOf(ym);
    const listedC = probes.filter((p) => p.cp === "C" && p.hit === 1).map((p) => p.strike).sort((a, b) => a - b);
    const listedP = probes.filter((p) => p.cp === "P" && p.hit === 1).map((p) => p.strike).sort((a, b) => a - b);
    const listedAll = [...new Set([...listedC, ...listedP])].sort((a, b) => a - b);
    const saved = new Set(store.strikesOf(ym));
    const missing = listedAll.filter((k) => !saved.has(k));
    const listedCodes = new Set(probes.filter((p) => p.hit === 1).map((p) => optionCode(p.cp, ym, p.strike)));
    const exp = expiryCheck(ym);
    const m = store.getMonths().find((x) => x.ym === ym);
    return {
      ym,
      status: m?.status ?? null,
      expiry: exp.date,
      index: exp.ok ? exp.close : null,
      atm: exp.ok ? exp.atm : null,
      tried: probes.length,
      listed: { call: listedC.length, put: listedP.length, union: listedAll.length },
      unpaired: unpairedStrikes(ym, listedAll, listedCodes),
      savedStrikes: saved.size,
      missing,
      holes: holesIn(listedAll),
      note: m?.note ?? null,
    };
  }

  /** 전 월물 감사 요약 */
  function auditAll() {
    const rows = monthList(years()).map((ym) => audit(ym));
    return {
      months: rows,
      totals: {
        months: rows.length,
        done: rows.filter((r) => r.status === "done").length,
        needsReview: rows.filter((r) => r.status === "needs_review").length,
        strikes: rows.reduce((a, r) => a + r.listed.union, 0),
        missing: rows.reduce((a, r) => a + r.missing.length, 0),
        unpaired: rows.reduce((a, r) => a + r.unpaired.length, 0),
        holes: rows.reduce((a, r) => a + r.holes.length, 0),
      },
    };
  }

  function status() {
    const list = monthList(years());
    const rows = store.getMonths().filter((m) => list.includes(m.ym));
    // 수집 중인 월물의 strikes/rows 는 **월물이 끝나는 순간에만** backfill_months 에 기록됩니다.
    // 그래서 진행 중에는 화면에 항상 0개로 보였습니다. 실제 진행량을 보여주려고 DB 에서 바로 셉니다.
    // (daily 는 종목을 받을 때마다 즉시 저장되므로 이 값이 곧 "지금까지 모은 양"입니다)
    const months = rows.map((m) =>
      m.status === "running" ? { ...m, strikes: store.strikeCount(m.ym), rows: store.rowCount(m.ym) } : m,
    );
    const completed = months.filter((m) => SKIP_STATUSES.includes(m.status) && m.status !== "needs_review");
    const durations = completed.filter((m) => m.started_at && m.finished_at).map((m) => m.finished_at - m.started_at);
    const avg = durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : null;
    const remaining = months.filter((m) => !SKIP_STATUSES.includes(m.status)).length;
    const range = store.indexRange();
    const state = job.running ? "running" : (savedState() ?? "idle");
    return {
      state: state === "running" && !job.running ? "paused" : state,
      years: years(),
      current: job.current,
      phase: job.phase,
      progress: job.progress,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      total: months.length,
      completed: completed.length,
      partial: months.filter((m) => m.status === "partial").length,
      needsReview: months.filter((m) => m.status === "needs_review").length,
      etaMs: job.running && avg !== null ? Math.round(avg * remaining) : null,
      index: { code: INDEX_CODE, count: range.n, from: range.min, to: range.max },
      errors: job.errors.slice(-8),
      notes: job.notes,
      warnings: job.warnings.slice(-8),
      months,
    };
  }

  return {
    start,
    stop,
    status,
    resumeIfNeeded,
    isRunning: () => job.running,
    reset,
    audit,
    auditAll,
    needsReview,
    monthList,
    expiryCheck,
    refreshIndex,
  };
}
