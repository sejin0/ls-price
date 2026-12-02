// LS TR 호출 + 응답 파싱 (저장은 store 가 담당)
import { expiryOf } from "./expiry.js";

const MARKET = "/futureoption/market-data";
const INDEX_CHART = "/indtp/chart";
const MAX_PAGES = 25; // 종목 하나당 연속조회 상한 (한 번에 20건 → 500건)

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

// ───────── t8427: 과거 일봉 (월물·콜/풋·행사가 하나) ─────────
export const t8427Body = (ym, cp, strike, cursor = { date: " ", time: " " }) => ({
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

/**
 * 월물의 만기일(YYYYMMDD). **확정 표(expiry.js)** 에서 가져옵니다.
 * 표에 없는 월물은 null (추정하지 않습니다).
 */
export function expiryDateFor(store, ym, todayYmd) {
  const date = expiryOf(ym);
  if (!date) return null;
  if (date >= todayYmd) return null; // 아직 만기 전 → '가장 최근'부터 조회
  return store.indexOn(date)?.date ?? date;
}

/**
 * 한 종목의 일봉을 startDate(없으면 가장 최근)부터 과거 방향으로 이어받아 저장합니다.
 *  - stopAt : 이미 저장된 가장 최근 날짜에 도달하는 페이지에서 멈춤 (매일 보충용)
 *  - maxRows: 이 행 수 **만큼만** 남깁니다. 넘게 받아도 저장 후 오래된 행을 잘라냅니다.
 *             만기일 기준 50거래일만 필요하므로 6/12월물처럼 상장이 긴 종목도 50행을 넘지 않습니다.
 *  - minDate: 이 날짜 밑으로는 절대 내려가지 않습니다 (하한선). stopAt 이 null 이어도 안전합니다.
 * 반환: { rows: 저장한 행 수, msg: 첫 응답이 비었을 때 LS 메시지, newest: 첫 페이지에서 가장 최근 날짜 }
 */
export async function fetchSeries(ls, store, { ym, cp, strike, stopAt = null, startDate = null, maxRows = 0, minDate = null }) {
  let cursor = { date: startDate ?? " ", time: " " };
  let newest = null;
  let cont = "N";
  let contKey = "";
  const seen = new Set();
  let total = 0;
  let msg = "";
  let code = "";

  for (let page = 0; page < MAX_PAGES; page++) {
    const { json, trCont, trContKey } = await ls.post(MARKET, "t8427", t8427Body(ym, cp, strike, cursor), { cont, contKey });
    const raw = json.t8427OutBlock1;
    if (!Array.isArray(raw) || raw.length === 0) {
      // 빈 응답의 "이유"를 구분해야 합니다.
      //  rsp_cd 00000 = 정상 조회, 행이 없음 → 그 행사가는 상장되지 않음(확정 가능)
      //  그 밖의 코드 = 오류/일시 장애 → 상장 여부를 알 수 없음(확정하면 안 됨)
      if (page === 0) {
        msg = String(json.rsp_msg ?? "");
        code = String(json.rsp_cd ?? "");
      }
      break;
    }
    const rows = raw
      .map((r) => ({
        ym,
        cp,
        strike,
        date: String(r.date ?? "").trim(),
        open: num(r.open),
        high: num(r.high),
        low: num(r.low),
        close: num(r.close),
        volume: num(r.volume),
        openyak: num(r.openyak),
      }))
      .filter((r) => /^\d{8}$/.test(r.date))
      // 하한선 밑의 행은 저장하지 않습니다 (하한선이 없으면 6/12월물에서 몇 년치가 들어옵니다)
      .filter((r) => !minDate || r.date >= minDate);
    if (rows.length === 0) break;
    store.upsertMany(rows);
    total += rows.length;

    const sorted = rows.map((r) => r.date).sort();
    if (page === 0) newest = sorted[sorted.length - 1];
    const oldest = sorted[0];
    if (maxRows && total >= maxRows) break;
    if (minDate && oldest <= minDate) break; // 하한선 도달
    if (stopAt && oldest <= stopAt) break;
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
  // 페이지 단위로 받으면 maxRows 를 넘길 수 있습니다(20행×3페이지=60행). 저장 후 잘라냅니다.
  if (maxRows > 0) store.trimSeries(ym, cp, strike, maxRows);
  // code: 첫 응답의 rsp_cd. "00000" 이면 "정상 조회 + 행 없음"(= 미상장 확정),
  // 그 밖이면 오류라 상장 여부를 확정할 수 없습니다.
  return { rows: total, msg, newest, code: code || null };
}

// ───────── t2301: 옵션 전광판 (한 월물의 모든 행사가를 한 번에) ─────────
export async function fetchBoard(ls, ym) {
  const { json } = await ls.post(MARKET, "t2301", { t2301InBlock: { yyyymm: ym, gubun: "G" } });
  const calls = json.t2301OutBlock1;
  const puts = json.t2301OutBlock2 ?? [];
  if (!Array.isArray(calls) || calls.length === 0) return null;

  const strikes = [...new Set(calls.map((c) => Number(c.actprice)))].filter(Number.isFinite).sort((a, b) => a - b);
  if (strikes.length === 0) return null;

  // 1순위: LS 의 ATM 표시(atmgubun=1)  2순위: 콜/풋 가격 차이가 가장 작은 행사가
  const isAtm = (r) => String(r.atmgubun ?? "").trim() === "1";
  let atm = Number((calls.find(isAtm) ?? puts.find(isAtm))?.actprice);
  if (!Number.isFinite(atm)) {
    const putBy = new Map(puts.map((p) => [Number(p.actprice), Number(p.price)]));
    let best = Infinity;
    for (const c of calls) {
      const cpPrice = Number(c.price);
      const ppPrice = putBy.get(Number(c.actprice));
      if (!(cpPrice > 0) || !(ppPrice > 0)) continue;
      const gap = Math.abs(cpPrice - ppPrice);
      if (gap < best) {
        best = gap;
        atm = Number(c.actprice);
      }
    }
  }
  if (!Number.isFinite(atm)) throw new Error(`${ym} 등가 행사가를 판단할 수 없습니다`);
  const atmStrike = nearest(strikes, atm);
  return { ym, atm: atmStrike, strikes, fut: num(json.t2301OutBlock?.gmprice), calls, puts };
}

export const nearest = (sorted, v) => sorted.reduce((b, s) => (Math.abs(s - v) < Math.abs(b - v) ? s : b), sorted[0]);

// t2301 한 행 → daily 행 (장 마감 후 값이 그날 종가)
export function boardToDailyRows(b, date) {
  const mk = (cp) => (r) => ({
    ym: b.ym,
    cp,
    strike: Number(r.actprice),
    date,
    open: num(r.open),
    high: num(r.high),
    low: num(r.low),
    close: Number(r.price) > 0 ? Number(r.price) : null,
    volume: num(r.volume) ?? 0,
    openyak: num(r.mgjv),
  });
  return [...b.calls.map(mk("C")), ...b.puts.map(mk("P"))].filter((r) => Number.isFinite(r.strike));
}

// ───────── t8429: 업종(지수) 일봉 ─────────
export async function fetchIndexDaily(ls, store, { code, needFrom }) {
  let cts = " ";
  const seen = new Set();
  let total = 0;
  for (let page = 0; page < 12; page++) {
    const { json } = await ls.post(INDEX_CHART, "t8429", {
      t8429InBlock: { shcode: code, gubun: "2", qrycnt: 500, sdate: " ", edate: "99999999", cts_date: cts, comp_yn: "N" },
    });
    const raw = json.t8429OutBlock1;
    if (!Array.isArray(raw) || raw.length === 0) break;
    const rows = raw.map((r) => ({ date: String(r.date ?? "").trim(), close: num(r.close) })).filter((r) => /^\d{8}$/.test(r.date) && r.close !== null);
    store.upsertIndexMany(rows);
    total += rows.length;
    const oldest = rows.map((r) => r.date).sort()[0];
    if (!oldest || oldest <= needFrom) break;
    const next = String(json.t8429OutBlock?.cts_date ?? "").trim();
    if (!next || seen.has(next)) break;
    seen.add(next);
    cts = next;
  }
  return total;
}
