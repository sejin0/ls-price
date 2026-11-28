import path from "node:path";
import { createBackfill } from "./backfill.js";
import { createDaily } from "./daily.js";
import { openStore } from "./db.js";
import { createLs } from "./ls.js";
import { t8427Body } from "./series.js";
import { nowMs } from "./util.js";

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const HISTORY_DAYS = Number(process.env.HISTORY_DAYS || 50); // 월물표 화면에서 D-0 ~ D-N
const STRIKES_EACH_SIDE = Number(process.env.STRIKES_EACH_SIDE || 10);

export function registerOptionHistory(app, { getToken, lsBase, enabled }) {
  const store = openStore(DATA_DIR);
  const ls = createLs({ getToken, lsBase });
  const backfill = createBackfill({ ls, store, strikesEachSide: STRIKES_EACH_SIDE });
  const daily = createDaily({ ls, store, strikesEachSide: STRIKES_EACH_SIDE, enabled });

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

  app.get("/api/option/board", (req, res) => {
    const ym = String(req.query.ym ?? "");
    const b = store.getBoard(ym);
    if (!b) return res.status(404).json({ error: `${ym} 월물표가 아직 없습니다. (수집 현황 탭에서 진행 상태를 확인하세요)` });

    const strikes = JSON.parse(b.strikes);
    const lo = strikes[0];
    const hi = strikes[strikes.length - 1];
    const dates = store.dates(ym, lo, hi, HISTORY_DAYS + 1);

    let index = 0;
    if (req.query.date) index = Math.max(0, dates.indexOf(String(req.query.date)));
    else if (req.query.d !== undefined) index = Math.min(Math.max(0, Number(req.query.d) || 0), Math.max(0, dates.length - 1));
    const date = dates[index] ?? null;
    const prevDate = dates[index + 1] ?? null;

    const map = new Map();
    if (date) for (const r of store.cells(ym, date, prevDate ?? date, lo, hi)) map.set(`${r.cp}|${r.strike}|${r.date}`, r);

    res.json({
      ym,
      asof: b.asof,
      atm: b.atm,
      fut: b.fut,
      dates,
      index,
      date,
      rows: strikes.map((s) => ({ strike: s, c: date ? cellOf(map, "C", s, date, prevDate) : null, p: date ? cellOf(map, "P", s, date, prevDate) : null })),
    });
  });

  // 오늘 장중 값: t2301 을 같은 모양으로 내려줌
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
      const strikes = JSON.parse(b.strikes);
      res.json({ ym, atm: b.atm, fut: Number(json.t2301OutBlock?.gmprice) || null, rows: strikes.map((s) => ({ strike: s, c: mk(callBy.get(s)), p: mk(putBy.get(s)) })), at: nowMs() });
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
      const request = t8427Body(ym, cp, strike);
      const { json, trCont } = await ls.post("/futureoption/market-data", "t8427", request);
      const rows = Array.isArray(json.t8427OutBlock1) ? json.t8427OutBlock1 : [];
      res.json({ request, trCont, rowCount: rows.length, firstRows: rows.slice(0, 3), lastRow: rows[rows.length - 1] ?? null, outBlock: json.t8427OutBlock ?? null, rsp_cd: json.rsp_cd, rsp_msg: json.rsp_msg });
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
    setTimeout(() => {
      backfill.resumeIfNeeded();
      void daily.tick();
    }, 5000);
    setInterval(() => void daily.tick(), 60 * 1000);
  } else {
    console.warn("[warn] LS_APPKEY/LS_APPSECRET 미설정: 옵션 이력 수집이 꺼져 있습니다.");
  }
}
