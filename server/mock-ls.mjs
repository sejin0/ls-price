// 로컬 테스트용 LS 흉내 서버: LS_BASE=http://localhost:4010 로 서버를 띄우면 실제 LS 대신 이 서버를 호출합니다.
// (응답 모양은 가이드 JSON 기준이며, 실제 LS의 한 번 응답 건수/정렬은 다를 수 있습니다.)
import http from "node:http";

const PAGE = 25;
const ACTIVE = ["202612", "202701", "202702"];
const STRIKES = Array.from({ length: 61 }, (_, i) => 300 + i * 2.5); // 300 ~ 450
const ATM = 380;

// 최근 거래일(평일) 70일치, 최신순
const dates = [];
for (let d = new Date(); dates.length < 70; d = new Date(d.getTime() - 86400000)) {
  const dow = d.getUTCDay();
  if (dow === 0 || dow === 6) continue;
  dates.push(d.toISOString().slice(0, 10).replace(/-/g, ""));
}

const price = (cp, k, dayIdx) => {
  const spot = ATM + 0.5 + Math.sin(dayIdx / 4) * 6; // 날짜별 지수 흔들림
  const intrinsic = cp === "C" ? Math.max(spot - k, 0) : Math.max(k - spot, 0);
  return Math.round((intrinsic + 3 + Math.abs(spot - k) * 0.02) * 100) / 100;
};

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
      const tr = req.headers["tr_cd"];
      const j = body ? JSON.parse(body) : {};
      console.log("[mock]", tr, JSON.stringify(j).slice(0, 160), "cont=", req.headers["tr_cont"]);

      if (tr === "t2301") {
        const ym = j.t2301InBlock.yyyymm;
        if (!ACTIVE.includes(ym)) return send({ rsp_cd: "00000", rsp_msg: "조회 완료", t2301OutBlock: {}, t2301OutBlock1: [], t2301OutBlock2: [] });
        const row = (cp, k) => ({ actprice: k, optcode: `${cp === "C" ? 2 : 3}01W${k}`, price: price(cp, k, 0), sign: "2", change: 0.5, volume: 100, mgjv: 500, atmgubun: k === ATM ? "1" : k < ATM ? (cp === "C" ? "2" : "3") : cp === "C" ? "3" : "2" });
        return send({ rsp_cd: "00000", rsp_msg: "정상", t2301OutBlock: { gmprice: 380.5 }, t2301OutBlock1: STRIKES.map((k) => row("C", k)), t2301OutBlock2: STRIKES.map((k) => row("P", k)) });
      }

      if (tr === "t8427") {
        const b = j.t8427InBlock;
        const ym = b.yyyy + b.mm;
        if (!ACTIVE.includes(ym)) return send({ rsp_cd: "00000", rsp_msg: "데이터 없음", t8427OutBlock: {}, t8427OutBlock1: [] });
        const cp = b.cp_gbn === "2" ? "C" : "P";
        const start = String(b.date).trim() ? Math.max(0, dates.indexOf(String(b.date).trim())) : 0;
        const slice = dates.slice(start, start + PAGE);
        const next = dates[start + PAGE] ?? "";
        // 일부 행사가는 오래전엔 거래가 없었던 것처럼(상장 전) 25일 이전 데이터를 없앰
        const rows = slice
          .map((date, i) => ({ date, time: "", open: 1, high: 2, low: 0.5, close: price(cp, b.actprice, start + i), sign: "3", change: 0, diff: 0, volume: b.actprice > 420 && start + i > 25 ? 0 : 50 + i, openyak: 1000, value: 1 }))
          .filter((r) => !(b.actprice > 420 && dates.indexOf(r.date) > 25));
        return send({ rsp_cd: "00000", rsp_msg: "정상", t8427OutBlock: { focode: "", date: next, time: "" }, t8427OutBlock1: rows }, { tr_cont: next ? "Y" : "N", tr_cont_key: "k" });
      }
      send({ rsp_cd: "99999", rsp_msg: "unknown tr" });
    });
  })
  .listen(4010, () => console.log("mock LS on :4010"));
