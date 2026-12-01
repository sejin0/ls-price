// 옵션 월물 수집 (누락 0 원칙)
//
// 수집 원칙
//  1) 만기일을 "계산"이 아니라 "확정"합니다.
//     명목일은 둘째 목요일이지만 휴장이면 당겨지므로 지수 일봉에서 실제 거래일로 보정하고,
//     수집이 끝나면 "외가격이 0.01 로 수렴하는 날"을 찾아 데이터로 다시 확정합니다.
//  2) 행사가 목록은 **추정하지 않습니다**. 두 가지 경로로 "전부"를 확보합니다.
//      (a) t2301(옵션전광판)이 그 월물의 모든 행사가를 한 번에 줍니다. 응답이 오면 그게 정답입니다.
//      (b) 응답이 없으면(만기 지난 월물 등) 등가에서 위/아래로 **최소 격자 2.5** 를 빠짐없이 훑습니다.
//          실제 행사가 간격 2.5/5/10 은 모두 2.5 의 배수이므로 2.5 로 걷는 한 건너뛸 수 없습니다.
//          (간격을 추정해 그 간격으로만 걷던 예전 방식은, 간격이 틀리면 조용히 절반이 사라졌습니다)
//  3) 시도한 행사가는 전부 strike_probe 에 기록합니다(hit=1 상장 / 0 미상장).
//     재시작하면 이미 시도한 것은 건너뛰되 "미상장" 기록까지 그대로 쓰이므로 정확히 이어집니다.
//  4) 상장된 종목은 만기일부터 과거로 50봉(상장이 늦었으면 그만큼만)을 받습니다.

import { addMonths, DAY_MS, nowMs, secondThursday, sleep, ymdKst, ymdToUtc, ymLabel } from "./util.js";
import { fetchBoard, fetchIndexDaily, fetchSeries, nearest } from "./series.js";

const MIN_STEP = 2.5; // 절대 최소 격자. 실제 간격(2.5/5/10)을 모두 나눕니다.
const EMPTY_RUN = Number(process.env.BACKFILL_EMPTY_RUN || 12); // 연속 미상장 허용 (2.5×12 = 30포인트)
const MAX_STEPS = Number(process.env.BACKFILL_MAX_STEPS || 300); // 한 방향 최대 탐색 칸
const MONTH_PAUSE_MS = Number(process.env.BACKFILL_MONTH_PAUSE_MS || 2000);
const MAX_CONSEC_ERRORS = 6;
const DEFAULT_YEARS = Number(process.env.BACKFILL_YEARS || 5);
const ROWS_PER_SERIES = Number(process.env.BACKFILL_ROWS ?? 50); // 종목당 일봉 수 (20건 단위로 받으므로 조금 넘을 수 있음)
const INDEX_CODE = process.env.INDEX_CODE || "101"; // KOSPI200
const EXPIRY_MIN_RATIO = Number(process.env.EXPIRY_CHECK_MIN_RATIO ?? 0.8); // 외가격 0.01 비율 하한
const EXPIRY_MIN_SAMPLE = 8;
const LOWER_MUL = Number(process.env.BACKFILL_LOWER_MUL || 0.35); // 등가 대비 아래쪽 탐색 한계
const UPPER_MUL = Number(process.env.BACKFILL_UPPER_MUL || 1.8); // 등가 대비 위쪽 탐색 한계
const BIG_GAP = Number(process.env.BACKFILL_BIG_GAP || 15); // 이보다 큰 행사가 구멍은 보고 대상
const DONE_STATUSES = ["done", "nodata", "partial"];

class Stop extends Error {}
class Halt extends Error {}

const r2 = (v) => Math.round(v * 100) / 100;
const daysBetween = (a, b) => Math.round((ymdToUtc(a) - ymdToUtc(b)) / DAY_MS);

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
    if (!job.warnings.includes(msg) && job.warnings.length < 40) job.warnings.push(msg);
  };
  const note = (msg) => {
    if (msg && !job.notes.includes(msg) && job.notes.length < 8) job.notes.push(msg);
  };

  // ───────────────────────── 월물 목록 ─────────────────────────
  /**
   * "만기가 이미 지난 가장 최근 월물"부터 과거 N년치.
   * 오늘(2026-12-01)이면 202612 만기는 12-10(미도래) → 최신은 202611.
   * 12월·내년 물은 나중에 따로 배치로 수집합니다.
   */
  function monthList(y) {
    const today = ymdKst(nowMs());
    let latest = today.slice(0, 6);
    for (let i = 0; i < 6; i++) {
      if (secondThursday(latest) < today) break;
      latest = addMonths(latest, -1);
    }
    const first = addMonths(latest, -(y * 12 - 1));
    const out = [];
    for (let ym = first; ym <= latest; ym = addMonths(ym, 1)) out.push(ym);
    return out;
  }

  // ───────────────────────── 만기일 확정 ─────────────────────────
  /**
   * 명목일(둘째 목요일) → 지수 거래일로 보정. 아직 미래면 pending(상장 중).
   * 실제 확정은 수집 후 detectExpiryFromData() 가 "외가격 0.01 수렴"으로 다시 잡습니다.
   */
  function resolveExpiry(ym) {
    const today = ymdKst(nowMs());
    const nominal = secondThursday(ym);
    if (nominal > today) return { nominal, date: nominal, pending: true, shifted: 0 };
    const before = store.indexOnOrBefore(nominal);
    if (!before) return { nominal, date: nominal, pending: false, shifted: 0 };
    const gap = daysBetween(nominal, before.date);
    if (gap >= 0 && gap <= 7) return { nominal, date: before.date, pending: false, shifted: gap };
    return { nominal, date: nominal, pending: false, shifted: 0 };
  }

  // ───────────────────────── 지수 ─────────────────────────
  /**
   * 지수 일봉을 항상 최신까지 채웁니다.
   * 예전 코드는 "가장 오래된 날짜"만 확인해서, 한 번 받아두면 최신이 영원히 낡은 채로 남았습니다.
   */
  async function refreshIndex(y) {
    const t = nowMs();
    const k = new Date(t + 9 * 3600 * 1000);
    const needFrom = `${k.getUTCFullYear() - y - 1}${String(k.getUTCMonth() + 1).padStart(2, "0")}01`;
    const range = store.indexRange();
    const today = ymdKst(t);
    const fresh = range.n > 0 && range.min <= needFrom && range.max >= ymdKst(t - 4 * DAY_MS);
    if (fresh) return { fetched: 0, range };
    job.phase = "지수 일봉";
    job.current = "KOSPI200 지수 일봉";
    const n = await fetchIndexDaily(ls, store, { code: INDEX_CODE, needFrom });
    const after = store.indexRange();
    if (after.n === 0) throw new Halt(`지수(${INDEX_CODE}) 일봉이 조회되지 않습니다. INDEX_CODE 를 확인하세요.`);
    if (after.max < today) note(`지수 최신일 ${after.max} — 오늘(${today}) 자료는 아직 없습니다(장중/휴장).`);
    return { fetched: n, range: after };
  }

  // ───────────────────────── 만기일 검증 ─────────────────────────
  /**
   * 만기일에는 외가격 옵션이 호가 최소단위 0.01 로 수렴합니다.
   * 저장된 날짜들 중 그 비율이 가장 높은 날이 "실제 만기일"입니다.
   */
  function otmRatio(ym, date) {
    const idx = store.indexOnOrBefore(date);
    if (!idx) return null;
    const rows = store.rowsOn(ym, date);
    if (rows.length === 0) return null;
    const margin = 2 * MIN_STEP;
    let n = 0;
    let zero = 0;
    for (const r of rows) {
      const otm = r.cp === "C" ? r.strike > idx.close + margin : r.strike < idx.close - margin;
      if (!otm) continue;
      n++;
      if (r.close !== null && r.close <= 0.0101) zero++;
    }
    return { date, index: idx.close, n, zero, ratio: n ? zero / n : null };
  }

  /** 후보 날짜들 중 외가격 0.01 비율이 가장 높은 날 (= 실제 만기일) */
  function detectExpiryFromData(ym, candidates) {
    let best = null;
    for (const d of candidates) {
      const v = otmRatio(ym, d);
      if (!v || v.n < EXPIRY_MIN_SAMPLE) continue;
      if (!best || (v.ratio ?? 0) > (best.ratio ?? 0)) best = v;
    }
    return best;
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
    const today = ymdKst(nowMs());
    const exp = resolveExpiry(ym);
    const anchor = exp.pending ? today : exp.date;

    const idxRow = store.indexOnOrBefore(anchor);
    if (!idxRow) throw new Halt(`${label}: 기준일 ${anchor} 지수가 없습니다`);

    const center = r2(Math.round(idxRow.close / MIN_STEP) * MIN_STEP);
    const lo = Math.max(MIN_STEP, r2(Math.floor((idxRow.close * LOWER_MUL) / MIN_STEP) * MIN_STEP));
    const hi = r2(Math.ceil((idxRow.close * UPPER_MUL) / MIN_STEP) * MIN_STEP);

    store.setMonth(ym, { status: "running", started_at: nowMs(), finished_at: null, note: null });
    job.phase = label;
    job.current = `${label} · 만기 ${exp.date}${exp.pending ? "(미도래)" : ""} · 등가 ${center}`;

    let consecErr = 0;
    let requests = 0;
    let source = "grid"; // grid | board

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
        const r = await fetchSeries(ls, store, { ym, cp, strike, startDate: anchor, maxRows: ROWS_PER_SERIES });
        if (r.rows > 0) {
          store.setProbe(ym, cp, strike, 1, r.rows);
          store.setSeriesState(ym, cp, strike, r.rows, null);
          consecErr = 0;
          return { hit: 1, rows: r.rows };
        }
        // 행이 없을 때 "미상장"으로 확정할 수 있는 것은 rsp_cd 가 정상(00000)일 때뿐입니다.
        // 그 밖의 코드는 일시 장애이므로 기록하지 않고 다음 실행에서 다시 시도합니다.
        // (여기서 0 으로 확정해 버리면 그 행사가가 영구히 사라집니다 = 조용한 누락)
        if (r.code !== "00000") {
          const why = `rsp_cd=${r.code ?? "없음"} ${r.msg}`.trim();
          store.setSeriesState(ym, cp, strike, 0, why);
          job.errors.push(`${job.current}: 응답 확인 불가(${why})`);
          if (++consecErr >= MAX_CONSEC_ERRORS) throw new Halt(`${label}: 확인 불가 ${MAX_CONSEC_ERRORS}회 연속으로 중단 (${why})`);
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
        // 실패는 "미상장"으로 확정하지 않습니다 — 기록을 남기지 않아 다음 실행에서 다시 시도합니다.
        if (++consecErr >= MAX_CONSEC_ERRORS) throw new Halt(`${label}: 오류 ${MAX_CONSEC_ERRORS}회 연속으로 중단 (${msg})`);
        return null;
      }
    };

    // (a) 전광판: 한 번에 그 월물의 모든 행사가
    job.phase = `${label} 행사가 목록`;
    let boardStrikes = null;
    try {
      bump();
      const b = await fetchBoard(ls, ym);
      if (b && b.strikes.length >= 3) boardStrikes = b.strikes;
    } catch {
      boardStrikes = null; // 만기 지난 월물은 전광판이 비어 있을 수 있습니다 → 격자 탐색으로
    }

    if (boardStrikes) {
      source = "board";
      job.phase = `${label} 일봉 수집`;
      for (const s of boardStrikes) {
        for (const cp of ["C", "P"]) await probe(cp, s);
      }
    } else {
      // (b) 2.5 격자 전수 탐색
      job.phase = `${label} 격자 탐색`;
      const walk = async (cp, dir) => {
        let s = dir > 0 ? center : r2(center - MIN_STEP);
        let miss = 0;
        for (let n = 0; n < MAX_STEPS; n++, s = r2(s + dir * MIN_STEP)) {
          if (s < lo || s > hi) break;
          const r = await probe(cp, s);
          if (r === null) continue; // 오류는 미상장으로 세지 않음
          if (r.hit) miss = 0;
          else if (++miss >= EMPTY_RUN) break;
        }
      };
      for (const cp of ["C", "P"]) {
        for (const dir of [1, -1]) await walk(cp, dir);
      }
    }

    // ── 집계 ──
    const probes = store.probesOf(ym);
    const listed = probes.filter((p) => p.hit === 1);
    const strikesAll = [...new Set(listed.map((p) => p.strike))].sort((a, b) => a - b);
    const failed = job.errors.filter((e) => e.startsWith(label) || e.includes(`· ${label}`)).length;

    // 전광판이 준 목록과 실제 저장된 행사가가 어긋나면 경고 (전광판 경로 검증)
    if (boardStrikes) {
      const saved = new Set(strikesAll);
      const miss = boardStrikes.filter((s) => !saved.has(s));
      if (miss.length > 0) warn(`${label}: 전광판 ${boardStrikes.length}개 중 ${miss.length}개 미수집 (${miss.slice(0, 6).join(", ")}${miss.length > 6 ? " …" : ""})`);
    }

    // ── 만기일 데이터 기반 확정 ──
    let expiryFinal = exp.date;
    let verification = null;
    if (!exp.pending && strikesAll.length > 0) {
      const dates = store.datesOfMonth(ym, 12);
      const best = detectExpiryFromData(ym, dates);
      if (best) {
        verification = best;
        expiryFinal = best.date;
        if (best.date !== exp.date) {
          warn(`${label}: 만기일 보정 ${exp.date} → ${best.date} (외가격 0.01 ${Math.round((best.ratio ?? 0) * 100)}%)`);
        }
        if ((best.ratio ?? 0) < EXPIRY_MIN_RATIO) {
          warn(`${label}: 만기일 ${best.date} 외가격 0.01 비율 ${Math.round((best.ratio ?? 0) * 100)}% (${best.zero}/${best.n}) — 만기일이 아닐 수 있습니다`);
        }
        // 만기일 이후 데이터는 남기지 않습니다.
        const after = dates.filter((d) => d > expiryFinal);
        for (const d of after) store.deleteCellsAfter(ym, expiryFinal);
      }
    }

    const status = failed > 0 ? "partial" : strikesAll.length > 0 ? "done" : "nodata";
    const notes = [];
    if (status === "nodata") notes.push(`등가 ${center} 근처에서 상장 행사가를 찾지 못했습니다`);
    if (status === "partial") notes.push(`오류 ${failed}건 — 다시 시작하면 해당 종목만 재시도`);
    notes.push(`행사가 ${strikesAll.length}개 (${strikesAll[0]?.toFixed(1) ?? "-"} ~ ${strikesAll[strikesAll.length - 1]?.toFixed(1) ?? "-"})`);
    notes.push(source === "board" ? "전광판 목록 기준" : "2.5 격자 전수 탐색");
    if (verification) notes.push(`만기 ${expiryFinal} 외가격 0.01 ${Math.round((verification.ratio ?? 0) * 100)}% (${verification.zero}/${verification.n})`);
    if (exp.pending) notes.push("미도래 월물 — 오늘 등가 기준");

    const holes = holesIn(strikesAll);
    if (holes.length > 0) warn(`${label}: 행사가 ${holes.length}곳에 ${BIG_GAP} 초과 구멍 (예: ${holes[0].from} → ${holes[0].to})`);

    store.setMonth(ym, {
      status,
      finished_at: nowMs(),
      note: notes.join(" · "),
      strikes: strikesAll.length,
      series_done: listed.length,
      rows: store.rowCount(ym),
    });

    if (strikesAll.length > 0) store.saveBoard(ym, nearest(strikesAll, center), strikesAll, null, expiryFinal);

    job.progress = { ym, source, strikes: strikesAll.length, rows: store.rowCount(ym), requests, expiry: expiryFinal, holes: holes.length };
    console.log(`[backfill] ${label} ${status} · 행사가 ${strikesAll.length}개 · 만기 ${expiryFinal} · 요청 ${requests}회 (${source})`);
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
      await refreshIndex(years());

      const list = monthList(years());
      store.ensureMonths(list);
      store.dropMonthsExcept(list); // 예전에 만들어진 범위 밖 월물(12월·내년)은 목록에서 제거

      const todo = store
        .getMonths()
        .filter((m) => list.includes(m.ym) && !DONE_STATUSES.includes(m.status))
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
    store.setMeta("backfill_step", ""); // 예전 방식의 격자 고정값 제거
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
  /** 한 월물 감사: 시도 / 상장 / 저장 을 대조해 누락을 드러냅니다. */
  function audit(ym) {
    const probes = store.probesOf(ym);
    const listedC = probes.filter((p) => p.cp === "C" && p.hit === 1).map((p) => p.strike).sort((a, b) => a - b);
    const listedP = probes.filter((p) => p.cp === "P" && p.hit === 1).map((p) => p.strike).sort((a, b) => a - b);
    const listedAll = [...new Set([...listedC, ...listedP])].sort((a, b) => a - b);
    const saved = new Set(store.strikesOf(ym));
    const missing = listedAll.filter((k) => !saved.has(k));
    const b = store.getBoard(ym);
    return {
      ym,
      expiry: b?.asof ?? null,
      tried: probes.length,
      listed: { call: listedC.length, put: listedP.length, union: listedAll.length },
      savedStrikes: saved.size,
      missing,
      holes: holesIn(listedAll),
      note: store.getMonths().find((m) => m.ym === ym)?.note ?? null,
    };
  }

  /** 전 월물 감사 요약 */
  function auditAll() {
    const rows = monthList(years()).map((ym) => audit(ym));
    return {
      months: rows,
      totals: {
        months: rows.length,
        strikes: rows.reduce((a, r) => a + r.listed.union, 0),
        missing: rows.reduce((a, r) => a + r.missing.length, 0),
        holes: rows.reduce((a, r) => a + r.holes.length, 0),
      },
    };
  }

  function status() {
    const list = monthList(years());
    const months = store.getMonths().filter((m) => list.includes(m.ym));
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
      phase: job.phase,
      progress: job.progress,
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

  return {
    start,
    stop,
    status,
    resumeIfNeeded,
    isRunning: () => job.running,
    reset,
    audit,
    auditAll,
    monthList,
    resolveExpiry,
    refreshIndex,
  };
}
