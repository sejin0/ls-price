// 특정 날짜의 **현월물 · 근월물 · 차근월물**을 그 날짜 기준으로 수집합니다.
//
// 5년 일괄 수집(backfill)과는 별개로 도는 "그날 배치"입니다.
// 매일 저녁 이걸 돌리면 12월·1월·2월물의 당일 가격이 갱신됩니다.
//
//   1) 만기일은 표(expiry.js)에서 확정합니다. 표에 없는 월물은 수집하지 않습니다.
//   2) 그 날짜의 KOSPI200 지수 → 등가(ATM) = round(지수 / 2.5) * 2.5
//   3) 행사가 목록
//      - 전광판(t2301)이 응답하면 그 목록을 그대로 씁니다 (상장 중인 월물은 1회 호출로 끝)
//      - 응답이 없으면 등가에서 2.5씩 위/아래로 훑습니다 (연속 미상장 12칸이면 그쪽 끝)
//   4) 콜/풋은 행사가가 쌍이고 종목코드는 1번째 자리만 2↔3 → 콜을 찾으면 풋도 받습니다
//   5) 각 종목은 **그 날짜부터 과거로** 최대 50봉. 월물표의 D-0 ~ D-50 이동분이 여기서 나옵니다.
//   6) 이미 그 날짜 행이 있으면 건너뜁니다 → 다시 눌러도 중복 호출이 없습니다.

import { addDays, nowMs } from "./util.js";
import { expiryOf, frontMonths } from "./expiry.js";
import { fetchBoard, fetchIndexDaily, fetchSeries, nearest } from "./series.js";

const STEP = 2.5; // 등가·행사가 격자 단위.
const WING_SLOTS = Number(process.env.BACKFILL_WING_SLOTS || 100); // 등가 ±몇 칸
const EMPTY_RUN = Number(process.env.BACKFILL_EMPTY_RUN || 12); // 연속 미상장 허용
const ROWS = Number(process.env.BACKFILL_ROWS ?? 50); // 종목당 일봉 수 (만기일 기준 50거래일)
const INDEX_CODE = process.env.INDEX_CODE || "101"; // KOSPI200
const MONTHS = Number(process.env.SNAPSHOT_MONTHS || 3); // 현월물 포함 몇 개월

class Stop extends Error {}

const r2 = (v) => Math.round(v * 100) / 100;

export function createSnapshot({ ls, store }) {
  const job = {
    running: false,
    stop: false,
    date: null,
    current: "",
    phase: "",
    startedAt: 0,
    finishedAt: 0,
    errors: [],
    notes: [],
    months: [],
    calls: 0,
  };

  const note = (m) => {
    if (m && !job.notes.includes(m) && job.notes.length < 40) job.notes.push(m);
  };

  function status() {
    return {
      running: job.running,
      date: job.date,
      current: job.current,
      phase: job.phase,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      calls: job.calls,
      errors: job.errors.slice(-8),
      notes: job.notes,
      months: job.months,
    };
  }

  /** 그 날짜를 덮도록 지수 일봉을 채웁니다. 등가를 정하려면 그날 지수가 반드시 필요합니다. */
  async function ensureIndex(date) {
    const needFrom = addDays(date, -20);
    const range = store.indexRange();
    if (range.n > 0 && range.min <= needFrom && range.max >= date) return;
    job.phase = "지수 일봉";
    job.current = `${INDEX_CODE} 지수 일봉`;
    await fetchIndexDaily(ls, store, { code: INDEX_CODE, needFrom: addDays(date, -10) });
    note(`지수 일봉 보충 (${store.indexRange().min} ~ ${store.indexRange().max})`);
  }

  /** 한 종목: 그 날짜부터 과거로 받습니다. 이미 있으면 건너뜁니다. */
  async function fetchOne(ym, cp, strike, date) {
    if (store.cellOn(ym, cp, strike, date)) return { skipped: true, rows: 0 };
    if (job.stop) throw new Stop();
    job.current = `${ym} · ${cp === "C" ? "콜" : "풋"} ${strike}`;
    job.calls++;
    // stopAt: 이미 저장된 최신일. 있으면 1페이지만 받고 멈춰서 매일 갱신이 가볍습니다.
    const r = await fetchSeries(ls, store, {
      ym,
      cp,
      strike,
      startDate: date,
      maxRows: ROWS,
      stopAt: store.maxDate(ym, cp, strike),
    });
    return { skipped: false, rows: r.rows, code: r.code, newest: r.newest };
  }

  /** 한 월물 수집. 찾은 행사가와 저장 결과를 돌려줍니다. */
  async function collectMonth(ym, date) {
    const idx = store.indexOnOrBefore(date);
    if (!idx) throw new Error(`${ym}: ${date} 이전의 ${INDEX_CODE} 지수가 없습니다 (등가를 정할 수 없음)`);

    const atm = r2(Math.round(idx.close / STEP) * STEP);
    const lo = r2(Math.max(STEP, atm - WING_SLOTS * STEP));
    const hi = r2(atm + WING_SLOTS * STEP);

    // ── 행사가 목록: 전광판 우선, 없으면 2.5 격자 탐색 ──
    let board = null;
    try {
      job.phase = `${ym} 전광판`;
      job.calls++;
      board = await fetchBoard(ls, ym);
    } catch {
      board = null;
    }

    const found = new Set();
    if (board && board.strikes.length >= 3) {
      for (const k of board.strikes) if (k >= lo && k <= hi) found.add(k);
      note(`${ym}: 전광판 행사가 ${found.size}개 사용`);
    } else {
      // 격자 탐색은 콜로만 (콜/풋은 쌍). 연속 미상장 EMPTY_RUN 칸이면 그쪽은 끝.
      note(`${ym}: 전광판 응답 없음 → 등가 ${atm} 기준 2.5 격자 탐색`);
      job.phase = `${ym} 격자 탐색`;
      const walk = async (dir) => {
        let s = r2(atm + dir * STEP);
        let miss = 0;
        for (let i = 0; i < WING_SLOTS; i++, s = r2(s + dir * STEP)) {
          if (s <= 0) break;
          const r = await fetchOne(ym, "C", s, date);
          if (r.skipped || (r.rows ?? 0) > 0) {
            found.add(s);
            miss = 0;
          } else if (++miss >= EMPTY_RUN) break;
        }
      };
      await walk(1);
      await walk(-1);
    }

    // 등가 자체도 후보에 넣습니다 (격자 탐색에서 ATM 이 미상장이어도 확인차)
    if (atm >= lo && atm <= hi) found.add(atm);

    // ── 콜/풋 수집 ──
    job.phase = `${ym} 일봉`;
    const strikes = [...found].sort((a, b) => a - b);
    for (const s of strikes) {
      if (job.stop) throw new Stop();
      for (const cp of ["C", "P"]) {
        try {
          await fetchOne(ym, cp, s, date);
        } catch (e) {
          if (e instanceof Stop) throw e;
          job.errors.push(`${ym} ${cp}${s}: ${e instanceof Error ? e.message : e}`);
        }
      }
    }

    // ── 저장된 결과로 월물표 갱신 ──
    const rows = store.rowsOn(ym, date);
    const listed = [...new Set(rows.map((r) => r.strike))].sort((a, b) => a - b);
    if (listed.length === 0) {
      note(`${ym}: ${date} 에 저장된 행사가가 없습니다 (상장 전이거나 휴장일)`);
      return { ym, expiry: expiryOf(ym), atm, strikes: 0, rows: 0 };
    }
    const atmStrike = nearest(listed, idx.close);
    store.saveBoard(ym, atmStrike, listed, board?.fut ?? null, date);

    const last = store.maxDateOfMonth(ym);
    if (last && last < date) note(`${ym}: 요청일 ${date} 데이터 없음 → 실제 최근 ${last} (휴장일일 수 있음)`);

    return {
      ym,
      expiry: expiryOf(ym),
      atm: atmStrike,
      index: idx.close,
      indexDate: idx.date,
      strikes: listed.length,
      rows: store.rowCount(ym),
    };
  }

  /** 수집 실행. date = YYYYMMDD */
  async function run(date) {
    const d = String(date ?? "").trim();
    if (!/^\d{8}$/.test(d)) return { ok: false, reason: "날짜는 YYYYMMDD 형식이어야 합니다 (예: 20261202)." };
    if (job.running) return { ok: false, reason: "이미 실행 중입니다." };

    const list = frontMonths(d, MONTHS);
    if (list.length === 0) {
      return { ok: false, reason: `${d} 기준 현월물을 만기일 표에서 찾지 못했습니다. (표에 그 이후 월물이 없음)` };
    }

    Object.assign(job, {
      running: true,
      stop: false,
      date: d,
      current: "",
      phase: "",
      startedAt: nowMs(),
      finishedAt: 0,
      errors: [],
      notes: [],
      months: [],
      calls: 0,
    });

    void (async () => {
      try {
        await ensureIndex(d);
        for (const ym of list) {
          if (job.stop) throw new Stop();
          job.months.push(await collectMonth(ym, d));
        }
        note(`완료 · ${list.join(", ")} · 호출 ${job.calls}회`);
      } catch (e) {
        if (e instanceof Stop) note("사용자가 중단했습니다.");
        else job.errors.push(e instanceof Error ? e.message : String(e));
      } finally {
        job.running = false;
        job.current = "";
        job.phase = "";
        job.finishedAt = nowMs();
      }
    })();

    return { ok: true, date: d, months: list, run: true };
  }

  const stop = () => {
    if (!job.running) return false;
    job.stop = true;
    return true;
  };

  return { run, stop, status, isRunning: () => job.running, monthsFor: (d) => frontMonths(d, MONTHS) };
}
