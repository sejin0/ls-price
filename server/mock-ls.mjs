// 로컬 테스트용 LS 흉내 서버. 키 없이 수집 로직을 시험할 때 사용합니다.
//   node server/mock-ls.mjs                       (포트 4010)
//   LS_BASE=http://localhost:4010 LS_APPKEY=x LS_APPSECRET=y npm run server
//
// 실제 시장에 가깝게 만들기 위한 것들
//  · 만기일은 **확정 표(option/expiry.js)** 를 그대로 씁니다 — 수집기와 같은 정답을 봅니다.
//  · 행사가 격자는 option/rule.js 규칙(지수 수준에 따라 2.5/5/10)을 씁니다.
//    → 수집기가 간격을 모른 채 2.5 로 전부 훑어도 누락이 없는지 시험됩니다.
//  · 월물 상장 기간은 만기 100일 전부터.
//
// 환경변수
//   MOCK_HOLIDAY=1           전광판 거래량 0 (휴장일)
//   MOCK_NODATA_BEFORE=202001  그 이전 월물은 데이터 없음
//   MOCK_HOLIDAY_DATES=...   지수 일봉에서 뺄 날짜 (만기일 지수 없음 → needs_review 시험)
//   MOCK_BLANK_QUIRK=1       날짜를 비우면 최신이 아닌 오래된 구간을 돌려줌
//   MOCK_SHIFT_END=1         만기 지난 월물 데이터가 만기일 6거래일 전에서 끊김
//   MOCK_T2301_PAST=1        만기 지난 월물에도 전광판을 응답(전광판 대조 시험). 기본은 빈 응답
//   MOCK_T2301_JANDATE=1     전광판에 jandatecnt(옵션잔존일)를 채움
//   MOCK_WIDE=1              상장 범위를 넓혀(0.2~2.5배) 100칸 상한 경고 시험
import http from "node:http";
import { chainAround } from "./option/rule.js";
import { expiryOf as tableExpiry } from "./option/expiry.js";

const PAGE = 20;
const NODATA_BEFORE = process.env.MOCK_NODATA_BEFORE || "202001";
const DAY = 86400000;

const fmt = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
const toMs = (d) => Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8));
const HOLIDAYS = new Set((process.env.MOCK_HOLIDAY_DATES ?? "").split(",").filter(Boolean));
const isWeekday = (d) => ![0, 6].includes(new Date(toMs(d)).getUTCDay()) && !HOLIDAYS.has(d);
const TODAY = fmt(Date.now());

// 최근 8년 평일(최신순) — 표의 만기일이 모두 여기에 들어옵니다
const allDates = [];
for (let ms = toMs(TODAY); allDates.length < 8 * 262; ms -= DAY) if (isWeekday(fmt(ms))) allDates.push(fmt(ms));

const idxClose = (d) => Math.round((380 + 35 * Math.sin(toMs(d) / DAY / 70)) * 100) / 100;

/** 만기일: 확정 표. 표에 없으면 null (목서버도 추정하지 않습니다) */
const expiryOf = (ym) => tableExpiry(ym);

const price = (cp, k, d, exp) => {
  const spot = idxClose(d);
  const intr = cp === "C" ? Math.max(spot - k, 0) : Math.max(k - spot, 0);
  // 만기일: 외가격은 0.01 로 수렴 (수집기가 만기일을 데이터로 확정하는 근거)
  if (exp && d === exp && !process.env.MOCK_NO_CONVERGE) return Math.max(Math.round(intr * 100) / 100, 0.01);
  return Math.round((intr + 1.5 + Math.abs(spot - k) * 0.03) * 100) / 100;
};

// 월물 정보: 상장 기간 / 상장 행사가(실제 격자 규칙)
const infoCache = new Map();
function monthInfo(ym) {
  if (infoCache.has(ym)) return infoCache.get(ym);
  let out = null;
  if (ym >= NODATA_BEFORE) {
    const exp = expiryOf(ym);
    const listed = fmt(toMs(exp) - 100 * DAY);
    if (listed <= TODAY) {
      const last = exp < TODAY ? exp : TODAY;
      const center = idxClose(last);
      // MOCK_WIDE=1 이면 실제보다 훨씬 넓게 상장 (수집기 100칸 상한 경고 시험)
      const strikes = process.env.MOCK_WIDE
        ? chainAround(center, { lowerMul: 0.2, upperMul: 2.5 })
        : chainAround(center);
      let dates = allDates.filter((d) => d >= listed && d <= last);
      if (process.env.MOCK_SHIFT_END && exp < TODAY) dates = dates.slice(6);
      out = { ym, exp, listed, last, strikes, center, dates };
    }
  }
  infoCache.set(ym, out);
  return out;
}

// 변동이 커지면 바깥 행사가가 나중에 신규 상장되는 상황.
// 중심에서 먼 행사가는 늦게 상장되지만 **데이터는 반드시 있다** (상장일이 뒤로 밀릴 뿐).
//  · 거리 40 까지는 상장 기간 전체
//  · 그 밖은 거리에 비례해 늦게 시작하되, 전체 기간의 최대 60%까지만 밀립니다.
//    (100% 밀리면 "데이터 0" 이 되어 미상장과 구분이 안 되고, 검증 자체가 무의미해집니다)
const datesFor = (info, k) => {
  const over = Math.max(0, Math.abs(k - info.center) - 40);
  const maxLag = Math.floor(info.dates.length * 0.6);
  const lag = Math.min(maxLag, Math.round(over * 0.8));
  return lag ? info.dates.slice(0, Math.max(2, info.dates.length - lag)) : info.dates;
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

      // ── 지수 일봉 (t8429) ──
      if (tr === "t8429") {
        const b = j.t8429InBlock;
        const cts = String(b.cts_date).trim();
        const start = cts ? allDates.findIndex((d) => d < cts) : 0;
        const from = start < 0 ? 0 : start;
        const slice = allDates.slice(from, from + 500);
        const next = allDates[from + 500] ? slice[slice.length - 1] : "";
        return send({
          rsp_cd: "00000",
          rsp_msg: "정상",
          t8429OutBlock: { shcode: b.shcode, cts_date: next },
          t8429OutBlock1: slice.map((d) => ({ date: d, open: idxClose(d), high: idxClose(d), low: idxClose(d), close: idxClose(d), jdiff_vol: 1, value: 1 })),
        });
      }

      // ── 옵션 전광판 (t2301) ──
      if (tr === "t2301") {
        const ym = j.t2301InBlock.yyyymm;
        const info = monthInfo(ym);
        const past = info && info.exp < TODAY;
        if (!info || (past && !process.env.MOCK_T2301_PAST)) {
          return send({ rsp_cd: "00000", rsp_msg: "정상", t2301OutBlock: {}, t2301OutBlock1: [], t2301OutBlock2: [] });
        }
        const hol = Boolean(process.env.MOCK_HOLIDAY);
        const atm = info.strikes.reduce((b, k) => (Math.abs(k - info.center) < Math.abs(b - info.center) ? k : b), info.strikes[0]);
        const jandate = process.env.MOCK_T2301_JANDATE
          ? Math.max(0, Math.round((toMs(info.exp) - toMs(TODAY)) / DAY))
          : 0;
        const row = (cp, k) => ({
          actprice: k,
          optcode: `${cp === "C" ? "2" : "3"}${ym.slice(2)}${String(Math.round(k * 10)).padStart(5, "0")}`,
          price: hol ? 0 : price(cp, k, TODAY, info.exp),
          open: 1,
          high: 2,
          low: 0.5,
          sign: "2",
          change: 0.5,
          volume: hol ? 0 : 100,
          mgjv: 500,
          atmgubun: k === atm ? "1" : k > info.center ? "3" : "2",
          iv: 0.18,
          jisuconv: info.center,
        });
        return send({
          rsp_cd: "00000",
          rsp_msg: "정상",
          t2301OutBlock: { gmprice: idxClose(TODAY), jandatecnt: jandate, gmvolume: 1000, gmshcode: "A0166000" },
          t2301OutBlock1: info.strikes.map((k) => row("C", k)),
          t2301OutBlock2: info.strikes.map((k) => row("P", k)),
        });
      }

      // ── 과거 일봉 (t8427) ──
      if (tr === "t8427") {
        const b = j.t8427InBlock;
        const ym = b.yyyy + b.mm;
        const info = monthInfo(ym);
        if (!info || !info.strikes.includes(Number(b.actprice))) {
          return send({ rsp_cd: "00000", rsp_msg: "조회된 데이터가 없습니다.", t8427OutBlock: {}, t8427OutBlock1: [] });
        }
        const cp = b.cp_gbn === "2" ? "C" : "P";
        const dates = datesFor(info, Number(b.actprice));
        const cur = String(b.date).trim();
        stats[cur ? "t8427_dated" : "t8427_blank"] = (stats[cur ? "t8427_dated" : "t8427_blank"] ?? 0) + 1;
        // 날짜 지정 시: 그 날짜(포함)부터 과거로. 비우면 최신부터(MOCK_BLANK_QUIRK=1 이면 오래된 구간부터)
        const quirkStart = process.env.MOCK_BLANK_QUIRK ? Math.min(40, Math.max(0, dates.length - 1)) : 0;
        const start = cur ? Math.max(0, dates.findIndex((d) => d <= cur)) : quirkStart;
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

      // ── 지수옵션 마스터 (t8433) ──
      if (tr === "t8433") {
        const out = [];
        const base = Number(TODAY.slice(0, 6));
        for (let i = 0; i < 8; i++) {
          const ym = String(base + i);
          const info = monthInfo(ym);
          if (!info) continue;
          for (const k of info.strikes) {
            for (const cp of ["C", "P"]) out.push({ hname: `${cp} ${ym} ${k.toFixed(1)}`, shcode: `${cp === "C" ? 2 : 3}${ym.slice(2)}${String(Math.round(k * 10)).padStart(5, "0")}`, expcode: "KR4X", recprice: 1 });
          }
        }
        return send({ rsp_cd: "00000", rsp_msg: "정상", t8433OutBlock: out });
      }

      send({ rsp_cd: "99999", rsp_msg: "unknown tr " + tr });
    });
  })
  .listen(Number(process.env.PORT || 4010), () => console.log(`mock LS on :${process.env.PORT || 4010}, today =`, TODAY));
