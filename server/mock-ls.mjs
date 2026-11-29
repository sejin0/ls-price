// 로컬 테스트용 LS 흉내 서버. 키 없이 수집 로직을 시험할 때 사용합니다.
//   node server/mock-ls.mjs                       (포트 4010)
//   LS_BASE=http://localhost:4010 LS_APPKEY=x LS_APPSECRET=y npm run server
// 실제 LS 와 다른 점: 가격은 가짜 수식, 상장 행사가는 5 단위만, 월물 상장 기간은 만기 100일 전부터.
// 환경변수: MOCK_HOLIDAY=1 (전광판 거래량 0), MOCK_NODATA_BEFORE=202203 (그 이전 월물은 데이터 없음),
//          MOCK_HOLIDAY_DATES=20260611 (휴장일 → 그 달 만기는 직전 거래일), MOCK_BLANK_QUIRK=1 (날짜를 비우면 최신이 아닌 오래된 구간을 돌려줌),
//          MOCK_SHIFT_END=1 (만기 지난 월물 데이터가 만기일 6거래일 전에서 끊김),
//          MOCK_NO_CONVERGE=1 (만기일에 외가격이 0.01로 수렴하지 않음 → 만기일 검증 경고 시험)
import http from "node:http";

const PAGE = 20;
const NODATA_BEFORE = process.env.MOCK_NODATA_BEFORE || "202203";
const DAY = 86400000;

const fmt = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
const toMs = (d) => Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8));
const HOLIDAYS = new Set((process.env.MOCK_HOLIDAY_DATES ?? "20260611").split(",").filter(Boolean));
const isWeekday = (d) => ![0, 6].includes(new Date(toMs(d)).getUTCDay()) && !HOLIDAYS.has(d);
const TODAY = fmt(Date.now());

// 최근 8년 평일(최신순)
const allDates = [];
for (let ms = toMs(TODAY); allDates.length < 8 * 262; ms -= DAY) if (isWeekday(fmt(ms))) allDates.push(fmt(ms));

const idxClose = (d) => Math.round((380 + 35 * Math.sin(toMs(d) / DAY / 70)) * 100) / 100;
// 둘째 목요일, 휴장이면 직전 거래일
const expiryOf = (ym) => {
  let ms = Date.UTC(+ym.slice(0, 4), +ym.slice(4) - 1, 1);
  let n = 0;
  while (true) {
    if (new Date(ms).getUTCDay() === 4 && ++n === 2) break;
    ms += DAY;
  }
  while (!isWeekday(fmt(ms))) ms -= DAY;
  return fmt(ms);
};
const price = (cp, k, d, exp) => {
  const spot = idxClose(d);
  const intr = cp === "C" ? Math.max(spot - k, 0) : Math.max(k - spot, 0);
  if (exp && d === exp && !process.env.MOCK_NO_CONVERGE) return Math.max(Math.round(intr * 100) / 100, 0.01); // 만기일: 외가격은 0.01 로 수렴
  return Math.round((intr + 1.5 + Math.abs(spot - k) * 0.03) * 100) / 100;
};

// 월물 정보: 상장 기간 / 상장 행사가
function monthInfo(ym) {
  if (ym < NODATA_BEFORE) return null;
  const exp = expiryOf(ym);
  const listed = fmt(toMs(exp) - 100 * DAY);
  if (listed > TODAY) return null; // 아직 상장 전
  const last = exp < TODAY ? exp : TODAY;
  const center = Math.round(idxClose(last) / 5) * 5;
  const strikes = [];
  for (let k = center - 30; k <= center + 30; k += 5) strikes.push(k);
  let dates = allDates.filter((d) => d >= listed && d <= last);
  if (process.env.MOCK_SHIFT_END && exp < TODAY) dates = dates.slice(6);
  return { exp, listed, last, strikes, center, dates };
}
// 변동이 커지면 바깥 행사가가 나중에 신규 상장되는 상황: 중심에서 15 넘게 먼 행사가는 거리에 비례해 늦게 상장
const datesFor = (info, k) => {
  const lag = Math.max(0, Math.round((Math.abs(k - info.center) - 15) * 2));
  return lag ? info.dates.slice(0, Math.max(0, info.dates.length - lag)) : info.dates;
};

const stats = {};
http
  .createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const send = (obj, headers = {}) => {
        res.writeHead(200, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/oauth2/token") return send({ access_token: "mock-token", expire_in: 3600, scope: "oob" });
      if (req.url === "/stats") return send(stats);
      const tr = req.headers["tr_cd"];
      const j = body ? JSON.parse(body) : {};
      stats[tr] = (stats[tr] ?? 0) + 1;

      if (tr === "t8429") {
        const b = j.t8429InBlock;
        const cts = String(b.cts_date).trim();
        const start = cts ? allDates.findIndex((d) => d < cts) : 0;
        const slice = allDates.slice(start, start + 500);
        const next = allDates[start + 500] ? slice[slice.length - 1] : "";
        return send({
          rsp_cd: "00000",
          rsp_msg: "정상",
          t8429OutBlock: { shcode: b.shcode, cts_date: next },
          t8429OutBlock1: slice.map((d) => ({ date: d, open: idxClose(d), high: idxClose(d), low: idxClose(d), close: idxClose(d), jdiff_vol: 1, value: 1 })),
        });
      }

      if (tr === "t2301") {
        const ym = j.t2301InBlock.yyyymm;
        const info = monthInfo(ym);
        if (!info || info.exp < TODAY) return send({ rsp_cd: "00000", rsp_msg: "정상", t2301OutBlock: {}, t2301OutBlock1: [], t2301OutBlock2: [] });
        const atm = Math.round(idxClose(TODAY) / 5) * 5;
        const hol = Boolean(process.env.MOCK_HOLIDAY);
        const row = (cp, k) => ({ actprice: k, price: hol ? 0 : price(cp, k, TODAY), open: 1, high: 2, low: 0.5, sign: "2", change: 0.5, volume: hol ? 0 : 100, mgjv: 500, atmgubun: k === atm ? "1" : "2" });
        return send({ rsp_cd: "00000", rsp_msg: "정상", t2301OutBlock: { gmprice: idxClose(TODAY) }, t2301OutBlock1: info.strikes.map((k) => row("C", k)), t2301OutBlock2: info.strikes.map((k) => row("P", k)) });
      }

      if (tr === "t8427") {
        const b = j.t8427InBlock;
        const ym = b.yyyy + b.mm;
        const info = monthInfo(ym);
        if (!info || !info.strikes.includes(Number(b.actprice))) return send({ rsp_cd: "00000", rsp_msg: "조회된 데이터가 없습니다.", t8427OutBlock: {}, t8427OutBlock1: [] });
        const cp = b.cp_gbn === "2" ? "C" : "P";
        const dates = datesFor(info, Number(b.actprice));
        const cur = String(b.date).trim();
        stats[cur ? "t8427_dated" : "t8427_blank"] = (stats[cur ? "t8427_dated" : "t8427_blank"] ?? 0) + 1;
        // 날짜 지정 시: 그 날짜(포함)부터 과거로. 비우면 최신부터(MOCK_BLANK_QUIRK=1 이면 40행 오래된 구간부터)
        const quirkStart = process.env.MOCK_BLANK_QUIRK ? Math.min(40, Math.max(0, dates.length - 1)) : 0;
        const start = cur ? Math.max(0, dates.findIndex((d) => d <= cur)) : quirkStart; // 커서 날짜부터 포함(중복 1행): 실제 LS 동작을 모를 때의 보수적 가정
        const slice = dates.slice(start, start + PAGE);
        const more = start + PAGE < dates.length;
        const rows = slice.map((d) => {
          const p = String(price(cp, b.actprice, d, info.exp));
          return { date: d, time: "", open: p, high: p, low: p, close: p, sign: "3", change: "0.00", diff: "0.01", volume: 10, openyak: 1000, value: "1" };
        });
        return send(
          { rsp_cd: "00000", rsp_msg: "정상적으로 조회가 완료되었습니다.", t8427OutBlock: { focode: "X", date: more ? slice[slice.length - 1] : "", time: "" }, t8427OutBlock1: rows },
          { tr_cont: more ? "Y" : "N", tr_cont_key: "k" },
        );
      }
      if (tr === "t8433") {
        const out = [];
        for (const ym of ["202612", "202701", "202702"]) {
          const info = monthInfo(ym);
          if (info) for (const k of info.strikes) for (const cp of ["C", "P"]) out.push({ hname: `${cp} ${ym} ${k.toFixed(1)}`, shcode: `${cp === "C" ? 2 : 3}01W${String(k).replace(".", "")}`, expcode: "KR4X", recprice: 1 });
        }
        return send({ rsp_cd: "00000", rsp_msg: "정상", t8433OutBlock: out });
      }
      send({ rsp_cd: "99999", rsp_msg: "unknown tr " + tr });
    });
  })
  .listen(4010, () => console.log("mock LS on :4010, today =", TODAY));
