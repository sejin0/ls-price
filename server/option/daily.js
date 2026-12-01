// 매일 장 마감 후(기본 18:00 KST) 그날 종가를 모으는 작업.
//
//  - t2301(옵션 전광판)은 한 번 호출로 한 월물의 모든 행사가가 오므로, 월물당 1회 호출이면 끝납니다.
//  - **그날의 KOSPI200 지수 일봉(t8429)도 함께 적재합니다.** 지수를 backfill 에만 맡기면
//    "옵션 가격은 있는데 그날 지수가 없는" 날이 생겨 시뮬레이터·등가 계산이 어긋납니다.
//  - 서버가 꺼져 있어 놓친 날이 있으면, 상장 중인 월물에 한해 t8427 로 부족한 구간만 보충합니다.
//    (시작일·종료일을 명시적으로 넘겨 "날짜를 비우면 최신" 동작에 의존하지 않습니다)
//  - 전 종목 거래량이 0 이면 휴장일로 보고 저장하지 않습니다.

import { addDays, addMonths, isWeekday, lastExpectedSession, minutesKst, nextRunAt, nowMs, sessionInfo, ymdKst } from "./util.js";
import { boardToDailyRows, fetchBoard, fetchIndexDaily, fetchSeries } from "./series.js";

const MONTHS_AHEAD = Number(process.env.DAILY_MONTHS_AHEAD || 8);
const INDEX_CODE = process.env.INDEX_CODE || "101";
const RETRY_GAP_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 12;

export function createDaily({ ls, store, enabled }) {
  const [hh, mm] = (process.env.DAILY_AT || "18:00").split(":").map(Number);
  const dailyMin = (hh || 18) * 60 + (mm || 0);

  const st = { running: false, kind: "", lastError: "", attemptDate: "", attempts: 0, lastTryAt: 0, current: "", catchAttempts: 0, indexRows: 0 };

  const candidateMonths = () => {
    if (process.env.OPTION_MONTHS) return process.env.OPTION_MONTHS.split(",").map((s) => s.trim()).filter(Boolean);
    const cur = ymdKst(nowMs()).slice(0, 6);
    return Array.from({ length: MONTHS_AHEAD }, (_, i) => addMonths(cur, i));
  };

  /** 지수 일봉을 최근 구간만 채웁니다 (이미 있는 날짜는 덮어쓰기만). */
  async function refreshIndex() {
    st.current = "KOSPI200 지수 일봉";
    const needFrom = addDays(ymdKst(nowMs()), -20); // 최근 20일만 확인
    const n = await fetchIndexDaily(ls, store, { code: INDEX_CODE, needFrom });
    st.indexRows = n;
    return n;
  }

  async function activeBoards() {
    const boards = [];
    for (const ym of candidateMonths()) {
      st.current = `${ym} 월물표 조회`;
      const b = await fetchBoard(ls, ym);
      if (b) boards.push(b);
    }
    return boards;
  }

  // 오늘(세션 날짜) 종가 스냅샷
  async function runSnapshot(date) {
    // 지수를 먼저 채워 둡니다 — 옵션 가격과 같은 날짜의 지수가 없으면 등가·IV 계산이 어긋납니다.
    try {
      await refreshIndex();
    } catch (e) {
      console.error("[daily] 지수 적재 실패(옵션 수집은 계속):", e instanceof Error ? e.message : e);
    }
    const boards = await activeBoards();
    if (boards.length === 0) throw new Error("상장 중인 월물표를 조회하지 못했습니다");
    const totalVolume = boards.reduce((s, b) => s + [...b.calls, ...b.puts].reduce((a, r) => a + (Number(r.volume) || 0), 0), 0);
    if (totalVolume === 0) {
      store.setRun({ date, status: "holiday", months: boards.map((b) => b.ym).join(","), rows: 0, note: "전 종목 거래량 0 — 휴장일로 판단" });
      return { status: "holiday", rows: 0 };
    }
    let rows = 0;
    for (const b of boards) {
      const list = boardToDailyRows(b, date);
      store.upsertMany(list);
      rows += list.length;
      store.saveBoard(b.ym, b.atm, b.strikes, b.fut, date);
    }
    store.setRun({ date, status: "ok", months: boards.map((b) => b.ym).join(","), rows, note: st.indexRows > 0 ? `지수 ${st.indexRows}행 갱신` : null });
    return { status: "ok", rows };
  }

  // 놓친 날 보충: 상장 중인 월물의 알려진 행사가마다 저장된 마지막 날짜 이후만 이어받기
  async function catchUp(dates) {
    try {
      await refreshIndex();
    } catch (e) {
      console.error("[daily] 지수 적재 실패(보충은 계속):", e instanceof Error ? e.message : e);
    }
    const boards = await activeBoards();
    const lastMissed = [...dates].sort().pop();
    let consecErr = 0;
    let rows = 0;
    for (const b of boards) {
      const strikes = [...new Set([...b.strikes, ...store.strikesOf(b.ym)])].sort((a, c) => a - c);
      for (const strike of strikes) {
        for (const cp of ["C", "P"]) {
          const stopAt = store.maxDate(b.ym, cp, strike);
          st.current = `보충 ${b.ym} ${cp === "C" ? "콜" : "풋"} ${strike}`;
          try {
            // 시작일(놓친 마지막 날)과 멈출 날짜(이미 저장된 최신일)를 명시적으로 넘깁니다.
            // 날짜를 비우면 LS 가 최신부터 주는데, 그 동작에 의존하면 조용히 과거 구간이 비게 됩니다.
            const r = await fetchSeries(ls, store, { ym: b.ym, cp, strike, startDate: lastMissed, stopAt });
            rows += r.rows;
            consecErr = 0;
          } catch (e) {
            if (++consecErr >= 5) throw new Error(`보충 중 오류가 반복되어 중단합니다 (${e instanceof Error ? e.message : e})`);
          }
        }
      }
      store.saveBoard(b.ym, b.atm, b.strikes, b.fut, store.maxDateOfMonth(b.ym) ?? ymdKst(nowMs()));
    }
    for (const d of dates) store.setRun({ date: d, status: "catchup", months: boards.map((b) => b.ym).join(","), rows, note: "서버 중단 구간 보충" });
    return rows;
  }

  // 마지막으로 수집된 날 이후 ~ 가장 최근 정규 수집 예정일 사이에 비어 있는 평일
  function missedDates(t) {
    const lastCovered = [store.maxRunDate(), store.maxDailyDate()].filter(Boolean).sort().pop();
    if (!lastCovered) return [];
    const lastExp = lastExpectedSession(t, dailyMin);
    const sess = sessionInfo(t);
    const out = [];
    for (let d = addDays(lastCovered, 1); d <= lastExp; d = addDays(d, 1)) {
      if (!isWeekday(d) || store.getRun(d)) continue;
      if (d === sess.date && sess.allowed) continue; // 지금 시각에 정규 수집으로 처리 가능
      out.push(d);
    }
    return out;
  }

  async function guarded(kind, fn) {
    st.running = true;
    st.kind = kind;
    try {
      const r = await fn();
      st.lastError = "";
      return r;
    } catch (e) {
      st.lastError = e instanceof Error ? e.message : String(e);
      console.error(`[daily:${kind}] 실패:`, st.lastError);
      return null;
    } finally {
      st.running = false;
      st.kind = "";
      st.current = "";
    }
  }

  async function tick() {
    if (!enabled || st.running) return;
    const t = nowMs();

    const missed = missedDates(t);
    if (missed.length > 0) {
      if (st.catchAttempts >= 6 || t - st.lastTryAt < RETRY_GAP_MS) return; // 계속 실패하면 재시작 전까지 멈춤
      st.lastTryAt = t;
      st.catchAttempts++;
      console.log(`[daily] 누락일 보충: ${missed.join(", ")}`);
      const r = await guarded("catchup", () => catchUp(missed));
      if (r !== null) {
        st.catchAttempts = 0;
        st.lastTryAt = 0; // 보충이 끝났으니 오늘 정규 수집은 바로 진행
      }
      return;
    }

    const sess = sessionInfo(t);
    const due = sess.minutes >= dailyMin || sess.minutes < 8 * 60;
    if (!sess.allowed || !due || !isWeekday(sess.date) || store.getRun(sess.date)) return;
    if (st.attemptDate !== sess.date) Object.assign(st, { attemptDate: sess.date, attempts: 0 });
    if (st.attempts >= MAX_ATTEMPTS || t - st.lastTryAt < RETRY_GAP_MS) return;
    st.attempts++;
    st.lastTryAt = t;
    const r = await guarded("snapshot", () => runSnapshot(sess.date));
    if (r) console.log(`[daily] ${sess.date} ${r.status} ${r.rows}행`);
  }

  // 수동 실행 (장 마감 후 ~ 익일 08:00 사이에만: 그 외 시간의 전광판 값을 '오늘 종가'로 저장하면 안 되므로)
  async function runNow() {
    if (!enabled) return { ok: false, reason: "LS_APPKEY / LS_APPSECRET 가 설정되지 않았습니다." };
    if (st.running) return { ok: false, reason: "이미 실행 중입니다." };
    const sess = sessionInfo(nowMs());
    if (!sess.allowed) return { ok: false, reason: "장 마감 후(15:50) ~ 다음날 08:00 사이에만 실행할 수 있습니다." };
    if (!isWeekday(sess.date)) return { ok: false, reason: "주말입니다." };
    void guarded("snapshot", () => runSnapshot(sess.date));
    return { ok: true, date: sess.date };
  }

  function status() {
    const t = nowMs();
    return {
      enabled,
      at: `${String(Math.floor(dailyMin / 60)).padStart(2, "0")}:${String(dailyMin % 60).padStart(2, "0")}`,
      running: st.running,
      kind: st.kind,
      current: st.current,
      lastError: st.lastError,
      nextRunAt: nextRunAt(t, dailyMin),
      missed: missedDates(t),
      runs: store.recentRuns(14),
      canRunNow: enabled && !st.running && sessionInfo(t).allowed && isWeekday(sessionInfo(t).date),
      nowMinutes: minutesKst(t),
    };
  }

  return { tick, runNow, status, isRunning: () => st.running };
}
