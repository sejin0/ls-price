// 지난 N년(기본 5년)의 모든 옵션 월물을 한 번에 모으는 작업.
//
//  1) KOSPI200 지수 일봉(t8429)을 받아 둡니다.
//  2) 월물을 최신 → 과거 순으로, 월물마다
//     "만기 시점 지수에 가장 가까운 행사가"에서 위/아래로 한 칸(2.5)씩 t8427 을 호출하며 퍼져 나갑니다.
//     빈 응답(상장되지 않은 행사가)이 EMPTY_RUN 번 연속이면 그 방향은 끝.
//  3) 종목마다 결과를 series_state 에 기록하므로, 중간에 멈추거나 서버가 재시작돼도 이어서 진행합니다.

import { addMonths, KST_MS, nowMs, sleep, ymdKst, ymLabel } from "./util.js";
import { fetchIndexDaily, fetchSeries, nearest, pickAround } from "./series.js";

const STEP = 2.5;
const EMPTY_RUN = Number(process.env.BACKFILL_EMPTY_RUN || 6); // 연속 빈 응답 허용 횟수
const MAX_STEPS = Number(process.env.BACKFILL_MAX_STEPS || 120); // 한 방향 최대 탐색 칸 수
const MONTH_PAUSE_MS = Number(process.env.BACKFILL_MONTH_PAUSE_MS || 5000);
const MAX_CONSEC_ERRORS = 5;
const DEFAULT_YEARS = Number(process.env.BACKFILL_YEARS || 5);
const INDEX_CODE = process.env.INDEX_CODE || "101"; // KOSPI200
const DONE_STATUSES = ["done", "nodata", "partial"];

class Stop extends Error {}
class Halt extends Error {}

export function createBackfill({ ls, store, strikesEachSide }) {
  const job = {
    running: false,
    stop: false,
    current: "",
    startedAt: 0,
    finishedAt: 0,
    errors: [],
    notes: [],
  };

  const savedState = () => store.getMeta("backfill_state"); // running | paused | done | null
  const years = () => Number(store.getMeta("backfill_years") ?? DEFAULT_YEARS);

  function candidateMonths(y) {
    const t = nowMs();
    const k = new Date(t + KST_MS);
    let first = `${k.getUTCFullYear() - y}${String(k.getUTCMonth() + 1).padStart(2, "0")}`;
    if (k.getUTCDate() > 12) first = addMonths(first, 1); // 그 달 만기(2째 목요일)가 기간 시작 전이라 제외
    const last = addMonths(ymdKst(t).slice(0, 6), 3); // 아직 상장 전인 월물은 빈 응답으로 금방 'nodata' 처리
    const out = [];
    for (let ym = first; ym <= last; ym = addMonths(ym, 1)) out.push(ym);
    return out;
  }

  const noteMiss = (msg) => {
    if (msg && !job.notes.includes(msg) && job.notes.length < 5) job.notes.push(msg);
  };

  async function ensureIndex(y) {
    const t = nowMs();
    const k = new Date(t + KST_MS);
    const needFrom = `${k.getUTCFullYear() - y - 1}${String(k.getUTCMonth() + 1).padStart(2, "0")}01`;
    const range = store.indexRange();
    if (range.n > 0 && range.min <= needFrom) return;
    job.current = "KOSPI200 지수 일봉 수집";
    const n = await fetchIndexDaily(ls, store, { code: INDEX_CODE, needFrom });
    if (n === 0 && store.indexRange().n === 0) throw new Halt(`지수(${INDEX_CODE}) 일봉이 조회되지 않습니다. INDEX_CODE 를 확인하세요.`);
  }

  // 월물 만기(둘째 목요일 ≈ 12일) 즈음의 지수에 가장 가까운 2.5 단위 행사가
  function startStrike(ym) {
    const target = `${ym}12`;
    const row = store.indexOnOrBefore(target) ?? store.indexAfter(target);
    return row ? Math.round(row.close / STEP) * STEP : null;
  }

  async function backfillMonth(ym) {
    const label = ymLabel(ym);
    const c0 = store.seriesCounts(ym);
    store.setMonth(ym, { status: "running", started_at: nowMs(), finished_at: null, note: null, series_done: c0.done, strikes: store.strikeCount(ym), rows: store.rowCount(ym) });

    const center = startStrike(ym);
    if (center === null) throw new Halt(`${label}: 지수 데이터가 없어 시작 행사가를 정할 수 없습니다`);

    let consecErr = 0;
    const probe = async (cp, strike) => {
      if (job.stop) throw new Stop();
      job.current = `${label} · ${cp === "C" ? "콜" : "풋"} ${strike}`;
      const state = store.seriesState(ym, cp, strike);
      if (state && !state.error) return state.rows; // 이미 처리됨(이어받기)
      try {
        const r = await fetchSeries(ls, store, { ym, cp, strike });
        store.setSeriesState(ym, cp, strike, r.rows, null);
        if (r.rows === 0) noteMiss(r.msg);
        consecErr = 0;
        const c = store.seriesCounts(ym);
        store.setMonth(ym, { series_done: c.done, strikes: store.strikeCount(ym), rows: store.rowCount(ym) });
        return r.rows;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        store.setSeriesState(ym, cp, strike, 0, msg);
        job.errors.push(`${job.current}: ${msg}`);
        if (++consecErr >= MAX_CONSEC_ERRORS) throw new Halt(`${label}: 오류가 ${MAX_CONSEC_ERRORS}번 연속 발생해 중단합니다 (${msg})`);
        return null; // 알 수 없음: 빈 응답으로도, 적중으로도 세지 않음
      }
    };

    for (const cp of ["C", "P"]) {
      for (const dir of [1, -1]) {
        let s = dir > 0 ? center : center - STEP;
        let miss = 0;
        for (let step = 0; step < MAX_STEPS && miss < EMPTY_RUN && s > 0; step++, s += dir * STEP) {
          const rows = await probe(cp, s);
          if (rows === null) continue;
          miss = rows > 0 ? 0 : miss + 1;
        }
      }
    }

    const counts = store.seriesCounts(ym);
    const hits = store.strikeCount(ym);
    const status = counts.errors > 0 ? "partial" : hits > 0 ? "done" : "nodata";
    const note =
      status === "nodata"
        ? `지수 ${center} 근처에서 상장된 행사가를 찾지 못했습니다`
        : status === "partial"
          ? `오류 ${counts.errors}건 — 다시 시작하면 해당 종목만 재시도`
          : null;
    store.setMonth(ym, { status, finished_at: nowMs(), note, series_done: counts.done, strikes: hits, rows: store.rowCount(ym) });

    // 월물표 화면에서 열어볼 수 있게 등가/행사가 범위 저장 (현재 상장 월물은 매일 수집이 최신으로 덮어씀)
    if (hits > 0) {
      const strikes = store.strikesOf(ym);
      const atm = nearest(strikes, center);
      store.saveBoard(ym, atm, pickAround(strikes, atm, strikesEachSide), null, store.maxDateOfMonth(ym));
    }
    console.log(`[backfill] ${label} ${status} (행사가 ${hits}개, ${store.rowCount(ym)}행)`);
  }

  async function run() {
    job.running = true;
    job.stop = false;
    job.errors = [];
    job.notes = [];
    job.startedAt = nowMs();
    job.finishedAt = 0;
    store.setMeta("backfill_state", "running");
    try {
      await ensureIndex(years());
      const todo = store
        .getMonths()
        .filter((m) => !DONE_STATUSES.includes(m.status))
        .sort((a, b) => b.ym.localeCompare(a.ym)); // 최신 월물부터
      for (const m of todo) {
        if (job.stop) throw new Stop();
        await backfillMonth(m.ym);
        await sleep(MONTH_PAUSE_MS);
      }
      store.setMeta("backfill_state", "done");
    } catch (e) {
      store.setMeta("backfill_state", "paused");
      if (!(e instanceof Stop)) {
        job.errors.push(e instanceof Error ? e.message : String(e));
        console.error("[backfill] 중단:", e instanceof Error ? e.message : e);
      }
    } finally {
      job.running = false;
      job.current = "";
      job.finishedAt = nowMs();
    }
  }

  function start({ years: y } = {}) {
    if (job.running) return { ok: false, reason: "이미 수집 중입니다." };
    const n = Number(y ?? years());
    if (!(n >= 1 && n <= 10)) return { ok: false, reason: "years 는 1~10 사이여야 합니다." };
    store.setMeta("backfill_years", n);
    store.ensureMonths(candidateMonths(n));
    store.resetRetryable(); // 부분 완료/중단된 월물은 다시 대상으로 (이미 받은 종목은 건너뜀)
    void run();
    return { ok: true };
  }

  const stop = () => {
    if (!job.running) return false;
    job.stop = true;
    return true;
  };

  // 서버가 수집 도중 재시작됐다면 자동으로 이어서 진행
  const resumeIfNeeded = () => {
    if (savedState() === "running" && !job.running) {
      console.log("[backfill] 이전 수집이 중단된 채 종료되어 이어서 진행합니다.");
      start({});
    }
  };

  function status() {
    const months = store.getMonths();
    const completed = months.filter((m) => DONE_STATUSES.includes(m.status));
    const durations = completed.filter((m) => m.started_at && m.finished_at).map((m) => m.finished_at - m.started_at);
    const avg = durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : null;
    const remaining = months.length - completed.length;
    const range = store.indexRange();
    const state = job.running ? "running" : (savedState() ?? "idle");
    return {
      state: state === "running" && !job.running ? "paused" : state,
      years: years(),
      current: job.current,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      total: months.length,
      completed: completed.length,
      partial: months.filter((m) => m.status === "partial").length,
      etaMs: job.running && avg !== null ? Math.round(avg * remaining) : null,
      index: { code: INDEX_CODE, count: range.n, from: range.min, to: range.max },
      errors: job.errors.slice(-8),
      notes: job.notes,
      months,
    };
  }

  return { start, stop, status, resumeIfNeeded, isRunning: () => job.running };
}
