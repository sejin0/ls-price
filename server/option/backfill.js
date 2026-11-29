// 지난 N년(기본 5년)의 모든 옵션 월물을 한 번에 모으는 작업.
//
//  1) KOSPI200 지수 일봉(t8429)을 받아 둡니다.
//  2) 월물을 최신 → 과거 순으로, 월물마다
//     "만기 시점 지수에 가장 가까운 행사가"에서 위/아래로 한 칸(2.5)씩 t8427 을 호출하며 퍼져 나갑니다.
//     빈 응답(상장되지 않은 행사가)이 EMPTY_RUN 번 연속이면 그 방향은 끝.
//  3) 종목마다 결과를 series_state 에 기록하므로, 중간에 멈추거나 서버가 재시작돼도 이어서 진행합니다.

import { addMonths, DAY_MS, KST_MS, nowMs, sleep, ymdKst, ymdToUtc, ymLabel } from "./util.js";
import { expiryDateFor, fetchBoard, fetchIndexDaily, fetchSeries, nearest } from "./series.js";

const DEFAULT_STEP = 2.5; // 실제 간격은 시작 시 t2301 에서 감지합니다
const EMPTY_RUN = Number(process.env.BACKFILL_EMPTY_RUN || 6); // 연속 빈 응답 허용 횟수
const MAX_STEPS = Number(process.env.BACKFILL_MAX_STEPS || 120); // 한 방향 최대 탐색 칸 수
const MONTH_PAUSE_MS = Number(process.env.BACKFILL_MONTH_PAUSE_MS || 5000);
const MAX_CONSEC_ERRORS = 5;
const DEFAULT_YEARS = Number(process.env.BACKFILL_YEARS || 5);
const ROWS_PER_SERIES = Number(process.env.BACKFILL_ROWS ?? 60); // 종목당 받을 일봉 수(만기일 기준 약 50거래일 + 여유, 20건씩 3페이지). 0 = 상장일까지 전부
const INDEX_CODE = process.env.INDEX_CODE || "101"; // KOSPI200
const EXPIRY_MIN_RATIO = Number(process.env.EXPIRY_CHECK_MIN_RATIO ?? 0.9); // 만기일 외가격 종목 중 0.01 비율이 이 값 미만이면 경고
const EXPIRY_MIN_SAMPLE = 6;
const DONE_STATUSES = ["done", "nodata", "partial"];

class Stop extends Error {}
class Halt extends Error {}

export function createBackfill({ ls, store }) {
  let step = Number(store.getMeta("backfill_step") ?? DEFAULT_STEP);
  const job = {
    running: false,
    stop: false,
    current: "",
    startedAt: 0,
    finishedAt: 0,
    errors: [],
    notes: [],
    warnings: [],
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

  const warn = (msg) => {
    if (!job.warnings.includes(msg)) job.warnings.push(msg);
  };

  /**
   * 만기일 검증: 만기일에는 외가격(꽝) 옵션이 호가 최소단위 0.01 로 수렴하므로,
   * 이 월물의 마지막 저장일에서 외가격 종목(콜: 지수보다 높은 행사가, 풋: 낮은 행사가, 등가 근처 제외)의 0.01 비율을 봅니다.
   * 낮다면 받은 데이터가 만기일이 아니거나(t8427 날짜 해석/만기일 계산 문제) 만기 이전 구간입니다.
   */
  function verifyExpiry(ym) {
    const d = store.maxDateOfMonth(ym);
    const idx = d ? store.indexOnOrBefore(d) : null;
    if (!d || !idx) return null;
    const margin = 2 * step;
    let n = 0;
    let zero = 0;
    for (const r of store.rowsOn(ym, d)) {
      const otm = r.cp === "C" ? r.strike > idx.close + margin : r.strike < idx.close - margin;
      if (!otm) continue;
      n++;
      if (r.close !== null && r.close <= 0.0101) zero++;
    }
    return { date: d, n, zero, ratio: n ? zero / n : null };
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

  // 지금 상장 중인 월물표에서 행사가 최소 간격(예: 2.5)을 읽어 탐색 격자로 사용
  async function detectStep() {
    job.current = "행사가 간격 확인";
    const cur = ymdKst(nowMs()).slice(0, 6);
    for (let i = 0; i < 6; i++) {
      const b = await fetchBoard(ls, addMonths(cur, i));
      if (!b || b.strikes.length < 3) continue;
      const gaps = b.strikes.slice(1).map((v, k) => Math.round((v - b.strikes[k]) * 100) / 100).filter((g) => g > 0);
      const unit = Math.min(...gaps);
      if (Number.isFinite(unit) && unit >= 0.5) {
        step = unit;
        store.setMeta("backfill_step", unit);
        console.log(`[backfill] 행사가 간격 ${unit} 감지 (${b.ym}월물, ${b.strikes.length}개 행사가)`);
        return;
      }
    }
    job.notes.push(`행사가 간격을 확인하지 못해 ${step} 로 진행합니다`);
  }

  // 만기일(만기 전 월물은 오늘) 지수에 가장 가까운 격자 행사가
  function startStrike(ym) {
    const target = expiryDateFor(store, ym, ymdKst(nowMs())) ?? ymdKst(nowMs());
    const row = store.indexOnOrBefore(target) ?? store.indexAfter(target);
    return row ? Math.round(row.close / step) * step : null;
  }

  // 만기일로 요청했는데 응답의 최신 날짜가 크게 다르면 한 번만 경고(만기일 계산 또는 t8427 날짜 해석 점검용)
  let warned = false;
  function checkNewest(label, anchor, newest) {
    const gap = Math.abs(ymdToUtc(newest) - ymdToUtc(anchor)) / DAY_MS;
    if (gap > 4 && !warned) {
      warned = true;
      warn(`경고: ${label} 기준일 ${anchor} 로 요청했지만 응답의 최신 날짜는 ${newest} 입니다 (t8427 날짜 해석 확인 필요)`);
    }
  }

  async function backfillMonth(ym) {
    const label = ymLabel(ym);
    const c0 = store.seriesCounts(ym);
    store.setMonth(ym, { status: "running", started_at: nowMs(), finished_at: null, note: null, series_done: c0.done, strikes: store.strikeCount(ym), rows: store.rowCount(ym) });

    const center = startStrike(ym);
    if (center === null) throw new Halt(`${label}: 지수 데이터가 없어 시작 행사가를 정할 수 없습니다`);

    // 요청 시작 날짜: 만기 지난 월물은 만기일, 상장 중인 월물은 마지막 거래일 (날짜를 비우는 방식에 의존하지 않음)
    const today = ymdKst(nowMs());
    const anchor = expiryDateFor(store, ym, today) ?? store.indexOnOrBefore(today)?.date ?? null;
    let consecErr = 0;
    const probe = async (cp, strike) => {
      if (job.stop) throw new Stop();
      job.current = `${label} · ${cp === "C" ? "콜" : "풋"} ${strike}`;
      const state = store.seriesState(ym, cp, strike);
      if (state && !state.error) return state.rows; // 이미 처리됨(이어받기)
      try {
        const r = await fetchSeries(ls, store, { ym, cp, strike, startDate: anchor, maxRows: ROWS_PER_SERIES });
        store.setSeriesState(ym, cp, strike, r.rows, null);
        if (r.rows === 0) noteMiss(r.msg);
        else if (anchor && r.newest) checkNewest(label, anchor, r.newest);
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
        let s = dir > 0 ? center : center - step;
        let miss = 0;
        for (let n = 0; n < MAX_STEPS && miss < EMPTY_RUN && s > 0; n++, s += dir * step) {
          const rows = await probe(cp, s);
          if (rows === null) continue;
          miss = rows > 0 ? 0 : miss + 1;
        }
      }
    }

    const counts = store.seriesCounts(ym);
    const hits = store.strikeCount(ym);
    const status = counts.errors > 0 ? "partial" : hits > 0 ? "done" : "nodata";
    let note =
      status === "nodata"
        ? `지수 ${center} 근처에서 상장된 행사가를 찾지 못했습니다`
        : status === "partial"
          ? `오류 ${counts.errors}건 — 다시 시작하면 해당 종목만 재시도`
          : null;
    if (anchor && expiryDateFor(store, ym, today) && hits > 0) {
      const v = verifyExpiry(ym);
      if (v && v.n >= EXPIRY_MIN_SAMPLE) {
        const pct = Math.round((v.ratio ?? 0) * 100);
        if ((v.ratio ?? 0) >= EXPIRY_MIN_RATIO) {
          note = `${note ? note + " · " : ""}만기일 검증 ${v.date}: 외가격 ${v.n}종목 중 ${v.zero}개가 0.01 (${pct}%)`;
        } else {
          note = `경고: 만기일 검증 ${v.date}: 외가격 ${v.n}종목 중 0.01은 ${pct}% — 만기일 데이터가 아닐 수 있습니다${note ? " · " + note : ""}`;
          warn(`${label}: 외가격 종목의 0.01 비율이 ${pct}% (${v.zero}/${v.n}, 기준일 ${v.date}). 만기일 계산 또는 t8427 날짜 해석을 확인하세요`);
        }
      }
    }
    store.setMonth(ym, { status, finished_at: nowMs(), note, series_done: counts.done, strikes: hits, rows: store.rowCount(ym) });

    // 월물표 화면에서 열어볼 수 있게 등가/행사가 범위 저장 (현재 상장 월물은 매일 수집이 최신으로 덮어씀)
    if (hits > 0) {
      const strikes = store.strikesOf(ym);
      const atm = nearest(strikes, center);
      store.saveBoard(ym, atm, strikes, null, store.maxDateOfMonth(ym));
    }
    console.log(`[backfill] ${label} ${status} (행사가 ${hits}개, ${store.rowCount(ym)}행)`);
  }

  async function run() {
    job.running = true;
    job.stop = false;
    job.errors = [];
    job.notes = [];
    job.warnings = [];
    job.startedAt = nowMs();
    job.finishedAt = 0;
    store.setMeta("backfill_state", "running");
    try {
      await ensureIndex(years());
      if (!store.getMeta("backfill_step")) await detectStep();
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
    run().catch((e) => console.error("[backfill] 예기치 못한 오류:", e instanceof Error ? e.message : e));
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
      warnings: job.warnings.slice(-6),
      months,
    };
  }

  return { start, stop, status, resumeIfNeeded, isRunning: () => job.running };
}
