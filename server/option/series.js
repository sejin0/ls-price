// LS TR 호출 + 응답 파싱 (저장은 store 가 담당)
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
 * 한 종목의 일봉을 최신 → 과거 순으로 이어받아 저장합니다.
 * stopAt 이 있으면 그 날짜(이미 저장된 가장 최근 날짜)에 도달하는 페이지에서 멈춥니다.
 * 반환: { rows: 저장한 행 수, msg: 첫 응답이 비었을 때 LS 메시지 }
 */
export async function fetchSeries(ls, store, { ym, cp, strike, stopAt = null }) {
  let cursor = { date: " ", time: " " };
  let cont = "N";
  let contKey = "";
  const seen = new Set();
  let total = 0;
  let msg = "";

  for (let page = 0; page < MAX_PAGES; page++) {
    const { json, trCont, trContKey } = await ls.post(MARKET, "t8427", t8427Body(ym, cp, strike, cursor), { cont, contKey });
    const raw = json.t8427OutBlock1;
    if (!Array.isArray(raw) || raw.length === 0) {
      if (page === 0) msg = String(json.rsp_msg ?? "");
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
      .filter((r) => /^\d{8}$/.test(r.date));
    if (rows.length === 0) break;
    store.upsertMany(rows);
    total += rows.length;

    const oldest = rows.map((r) => r.date).sort()[0];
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
  return { rows: total, msg };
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

// 등가 위/아래 n개 행사가만 골라 화면용 범위로
export function pickAround(sorted, atm, n) {
  const i = sorted.indexOf(nearest(sorted, atm));
  return sorted.slice(Math.max(0, i - n), i + n + 1);
}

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
