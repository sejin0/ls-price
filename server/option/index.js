import path from "node:path";
import { createBackfill } from "./backfill.js";
import { createDaily } from "./daily.js";
import { openStore } from "./db.js";
import { createLs } from "./ls.js";
import { expiryDateFor, fetchBoard, t8427Body } from "./series.js";
import { nowMs, secondThursday, ymdKst } from "./util.js";

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const HISTORY_DAYS = Number(process.env.HISTORY_DAYS || 50); // 월물표 화면에서 D-0 ~ D-N

export function registerOptionHistory(app, { getToken, lsBase, enabled }) {
  const store = openStore(DATA_DIR);
  const ls = createLs({ getToken, lsBase });
  const backfill = createBackfill({ ls, store });
  const daily = createDaily({ ls, store, enabled });

  const needKeys = (res) => {
    if (enabled) return false;
    res.status(500).json({ error: "LS_APPKEY / LS_APPSECRET 가 설정되지 않았습니다." });
    return true;
  };
  const errMsg = (e) => (e instanceof Error ? e.message : String(e));

  // ───────── 수집 현황 ─────────
  app.get("/api/option/backfill/status", (_req, res) => res.json({ ...backfill.status(), enabled }));

  app.post("/api/option/backfill/start", (req, res) => {
    if (needKeys(res)) return;
    const r = backfill.start({ years: req.query.years ? Number(req.query.years) : undefined });
    res.status(r.ok ? 202 : 409).json(r);
  });

  app.post("/api/option/backfill/stop", (_req, res) => res.json({ stopping: backfill.stop() }));

  app.get("/api/option/daily/status", (_req, res) => res.json(daily.status()));

  app.post("/api/option/daily/run", async (_req, res) => {
    const r = await daily.runNow();
    res.status(r.ok ? 202 : 409).json(r);
  });

  // ───────── 월물표 화면 ─────────
  app.get("/api/option/months", (_req, res) => res.json({ months: store.allBoards(), enabled }));

  const cellOf = (map, cp, strike, date, prevDate) => {
    const c = map.get(`${cp}|${strike}|${date}`);
    if (!c) return null;
    const p = prevDate ? map.get(`${cp}|${strike}|${prevDate}`) : undefined;
    const chg = p && p.close > 0 && c.close != null ? Math.round((c.close - p.close) * 100) / 100 : null;
    return { close: c.close, volume: c.volume, openyak: c.openyak, chg };
  };

  // 선택한 날짜에 "상장돼 있던 모든 행사가"의 월물표.
  // 종목의 첫 데이터 날짜 = 상장일 이므로, 그날 처음 나타난 행사가는 신규 상장으로 표시합니다.
  app.get("/api/option/board", (req, res) => {
    const ym = String(req.query.ym ?? "");
    const b = store.getBoard(ym);
    if (!b) return res.status(404).json({ error: `${ym} 월물표가 아직 없습니다. (수집 현황 탭에서 진행 상태를 확인하세요)` });

    const dates = store.datesOfMonth(ym, HISTORY_DAYS + 1);
    let index = 0;
    if (req.query.date) index = Math.max(0, dates.indexOf(String(req.query.date)));
    else if (req.query.d !== undefined) index = Math.min(Math.max(0, Number(req.query.d) || 0), Math.max(0, dates.length - 1));
    const date = dates[index] ?? null;
    const prevDate = dates[index + 1] ?? null;

    const map = new Map();
    const strikeSet = new Set();
    if (date) {
      for (const r of store.rowsOnDates(ym, date, prevDate ?? date)) {
        map.set(`${r.cp}|${r.strike}|${r.date}`, r);
        if (r.date === date) strikeSet.add(r.strike);
      }
    }
    const first = new Map(store.firstDates(ym).map((r) => [`${r.cp}|${r.strike}`, r.first]));
    const monthFirst = [...first.values()].sort()[0] ?? null;
    const isNew = (cp, s) => Boolean(date) && date !== monthFirst && first.get(`${cp}|${s}`) === date;

    const strikes = [...strikeSet].sort((x, y) => x - y);
    const rows = strikes.map((s) => ({
      strike: s,
      c: cellOf(map, "C", s, date, prevDate),
      p: cellOf(map, "P", s, date, prevDate),
      newC: isNew("C", s),
      newP: isNew("P", s),
    }));
    res.json({
      ym,
      asof: b.asof,
      atm: b.atm, // 가장 최근 등가(상장 중인 월물은 오늘, 만기 지난 월물은 만기 즈음)
      fut: b.fut,
      dates,
      index,
      date,
      strikeCount: strikes.length,
      newCount: rows.reduce((n, r) => n + (r.newC ? 1 : 0) + (r.newP ? 1 : 0), 0),
      rows,
    });
  });

  // 오늘 장중 값: t2301 의 전 행사가를 같은 모양으로
  app.get("/api/option/live", async (req, res) => {
    if (needKeys(res)) return;
    const ym = String(req.query.ym ?? "");
    const b = store.getBoard(ym);
    if (!b) return res.status(404).json({ error: `${ym} 월물표가 아직 없습니다.` });
    try {
      const { json } = await ls.post("/futureoption/market-data", "t2301", { t2301InBlock: { yyyymm: ym, gubun: "G" } });
      const mk = (r) => {
        if (!r) return null;
        const abs = Math.abs(Number(r.change));
        const neg = String(r.sign) === "4" || String(r.sign) === "5";
        return { close: Number(r.price), volume: Number(r.volume), openyak: Number(r.mgjv), chg: neg ? -abs : abs };
      };
      const callBy = new Map((json.t2301OutBlock1 ?? []).map((r) => [Number(r.actprice), r]));
      const putBy = new Map((json.t2301OutBlock2 ?? []).map((r) => [Number(r.actprice), r]));
      const strikes = [...new Set([...callBy.keys(), ...putBy.keys()])].filter(Number.isFinite).sort((x, y) => x - y);
      res.json({
        ym,
        atm: b.atm,
        fut: Number(json.t2301OutBlock?.gmprice) || null,
        strikeCount: strikes.length,
        newCount: 0,
        rows: strikes.map((s) => ({ strike: s, c: mk(callBy.get(s)), p: mk(putBy.get(s)), newC: false, newP: false })),
        at: nowMs(),
      });
    } catch (e) {
      res.status(502).json({ error: errMsg(e) });
    }
  });

  // ───────── 점검용 ─────────
  // t8427 첫 페이지 원본 (만기 지난 월물 조회/건수/정렬 확인)
  app.get("/api/option/probe", async (req, res) => {
    if (needKeys(res)) return;
    const ym = String(req.query.ym ?? "");
    const cp = req.query.cp === "P" ? "P" : "C";
    const strike = Number(req.query.strike ?? store.getBoard(ym)?.atm);
    if (!/^\d{6}$/.test(ym) || !Number.isFinite(strike)) return res.status(400).json({ error: "ym=YYYYMM&cp=C|P&strike=숫자 가 필요합니다." });
    try {
      // date=YYYYMMDD 를 주면 그 날짜부터 과거 방향으로 조회 (예: 만기일). 생략하면 날짜를 비워서 조회
      const date = /^\d{8}$/.test(String(req.query.date ?? "")) ? String(req.query.date) : " ";
      const request = t8427Body(ym, cp, strike, { date, time: " " });
      const { json, trCont } = await ls.post("/futureoption/market-data", "t8427", request);
      const rows = Array.isArray(json.t8427OutBlock1) ? json.t8427OutBlock1 : [];
      const expiryGuess = { nominal: secondThursday(ym), expiry: expiryDateFor(store, ym, ymdKst(nowMs())) };
      res.json({ expiryGuess, request, trCont, rowCount: rows.length, firstRows: rows.slice(0, 3), lastRow: rows[rows.length - 1] ?? null, outBlock: json.t8427OutBlock ?? null, rsp_cd: json.rsp_cd, rsp_msg: json.rsp_msg });
    } catch (e) {
      res.status(502).json({ error: errMsg(e) });
    }
  });

  // 현재 상장 중인 한 월물의 행사가 구성(개수/범위/간격)과 등가 확인 — 수집 전에 간격 가정을 점검
  app.get("/api/option/probe-board", async (req, res) => {
    if (needKeys(res)) return;
    const ym = String(req.query.ym ?? "");
    if (!/^\d{6}$/.test(ym)) return res.status(400).json({ error: "ym=YYYYMM 이 필요합니다." });
    try {
      const b = await fetchBoard(ls, ym);
      if (!b) return res.json({ ym, listed: false });
      const gaps = {};
      b.strikes.slice(1).forEach((v, i) => {
        const g = Math.round((v - b.strikes[i]) * 100) / 100;
        gaps[g] = (gaps[g] ?? 0) + 1;
      });
      res.json({ ym, listed: true, count: b.strikes.length, min: b.strikes[0], max: b.strikes[b.strikes.length - 1], atm: b.atm, fut: b.fut, gaps, sampleCall: b.calls[0], samplePut: b.puts[0] });
    } catch (e) {
      res.status(502).json({ error: errMsg(e) });
    }
  });

  // 현재 상장된 전 옵션 종목(마스터, 한 번에 전부) — 종목코드/종목명 형식 확인용
  app.get("/api/option/probe-master", async (_req, res) => {
    if (needKeys(res)) return;
    try {
      const { json } = await ls.post("/futureoption/market-data", "t8433", { t8433InBlock: { dummy: "" } });
      const rows = Array.isArray(json.t8433OutBlock) ? json.t8433OutBlock : [];
      res.json({ count: rows.length, first: rows.slice(0, 3), last: rows[rows.length - 1] ?? null, rsp_cd: json.rsp_cd, rsp_msg: json.rsp_msg });
    } catch (e) {
      res.status(502).json({ error: errMsg(e) });
    }
  });

  // KOSPI200 지수 일봉이 제대로 들어오는지 확인 (수집 시작 전에 한 번 보세요)
  app.get("/api/option/probe-index", async (req, res) => {
    if (needKeys(res)) return;
    const code = String(req.query.code ?? process.env.INDEX_CODE ?? "101");
    try {
      const { json } = await ls.post("/indtp/chart", "t8429", {
        t8429InBlock: { shcode: code, gubun: "2", qrycnt: 5, sdate: " ", edate: "99999999", cts_date: " ", comp_yn: "N" },
      });
      res.json({ code, outBlock: json.t8429OutBlock ?? null, rows: json.t8429OutBlock1 ?? [], rsp_cd: json.rsp_cd, rsp_msg: json.rsp_msg });
    } catch (e) {
      res.status(502).json({ error: errMsg(e) });
    }
  });

  // ───────── 스케줄러: 1분마다 확인 ─────────
  if (enabled) {
    const safeTick = () => daily.tick().catch((e) => console.error("[daily] tick 오류:", errMsg(e)));
    setTimeout(() => {
      try {
        backfill.resumeIfNeeded();
      } catch (e) {
        console.error("[backfill] 자동 재개 실패:", errMsg(e));
      }
      void safeTick();
    }, 5000);
    setInterval(safeTick, 60 * 1000);
    // 메모리 추이 로그(OOM 의심 시 Railway 로그에서 확인): 10분마다
    setInterval(() => console.log(`[mem] rss=${Math.round(process.memoryUsage().rss / 1048576)}MB heap=${Math.round(process.memoryUsage().heapUsed / 1048576)}MB`), 10 * 60 * 1000).unref();
  } else {
    console.warn("[warn] LS_APPKEY/LS_APPSECRET 미설정: 옵션 이력 수집이 꺼져 있습니다.");
  }
}
