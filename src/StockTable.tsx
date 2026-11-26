import { useEffect, useRef, useState } from "react";

/**
 * LS증권 OpenAPI 실시간 시세 테이블 (한 줄에 한 종목)
 *
 * - 코스피200 선물 / 코스닥150 선물: 종목마스터(t8467)로 근월물 코드를 자동 조회
 * - 스냅샷: t1102(주식) / t2111(선물), 실시간: S3_·K3_(주식) / FC9(선물)
 * - 선물은 실시간이 일정 시간 안 오면 t8434(멀티현재가)로 3초마다 보충 조회
 * - WebSocket 1개로 모든 종목 구독
 */

const REST_BASE = "/ls"; // Vite proxy → https://openapi.ls-sec.co.kr:8080
const WS_URL = "wss://openapi.ls-sec.co.kr:9443/websocket"; // 모의투자: 29443
const TOKEN_URL = "/api/ls-token";
const STALE_MS = 5000; // 이 시간 동안 실시간이 없으면 선물은 REST로 보충
const POLL_MS = 3000;

// ▼ 보고 싶은 항목을 여기서 추가/삭제 (표시 순서 = 배열 순서)
type WatchItem =
  | { kind: "future"; product: "KOSPI200" | "KOSDAQ150" }
  | { kind: "stock"; code: string; market: "KOSPI" | "KOSDAQ"; label?: string };

const WATCH: WatchItem[] = [
  { kind: "future", product: "KOSPI200" },
  { kind: "future", product: "KOSDAQ150" },
  { kind: "stock", code: "005930", market: "KOSPI", label: "삼성전자" },
];

interface Target {
  id: string;
  label: string;
  code: string; // 실시간 구독/조회용 단축코드
  trCd: string; // S3_ / K3_ / FC9
  kind: "stock" | "future";
  digits: number; // 소수점 자리수
}

interface Quote {
  price: number;
  sign: string; // 1 상한, 2 상승, 3 보합, 4 하한, 5 하락
  change: number;
  drate: number;
  volume: number;
  updatedAt: number;
  name?: string;
}

type Status = "connecting" | "live" | "closed" | "error";
type Dir = "up" | "down" | "flat";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

const dirOf = (sign: string): Dir => (sign === "1" || sign === "2" ? "up" : sign === "4" || sign === "5" ? "down" : "flat");
const COLOR: Record<Dir, string> = { up: "#e5322d", down: "#1c6ee0", flat: "#6b7280" }; // 상승 빨강 / 하락 파랑
const MARK: Record<Dir, string> = { up: "▲", down: "▼", flat: "-" };
const fmt = (v: number, digits: number) =>
  v.toLocaleString("ko-KR", { minimumFractionDigits: digits, maximumFractionDigits: digits });

async function getToken(): Promise<string> {
  const r = await fetch(TOKEN_URL);
  if (!r.ok) throw new Error(`토큰 발급 실패 (${r.status})`);
  return (await r.json()).access_token as string;
}

async function call(token: string, path: string, trCd: string, body: object): Promise<Json> {
  const r = await fetch(`${REST_BASE}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      authorization: `Bearer ${token}`,
      tr_cd: trCd,
      tr_cont: "N",
      tr_cont_key: "",
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${trCd} 조회 실패 (${r.status})`);
  return r.json();
}

const placeholder = (w: WatchItem): Target =>
  w.kind === "stock"
    ? { id: w.code, label: w.label ?? w.code, code: w.code, trCd: w.market === "KOSPI" ? "S3_" : "K3_", kind: "stock", digits: 0 }
    : {
        id: w.product,
        label: w.product === "KOSPI200" ? "코스피200 선물" : "코스닥150 선물",
        code: "",
        trCd: "FC9",
        kind: "future",
        digits: 2,
      };

// 종목마스터(t8467)의 첫 번째 종목을 근월물로 사용
async function resolveTarget(token: string, w: WatchItem): Promise<Target> {
  const base = placeholder(w);
  if (w.kind === "stock") return base;
  const j = await call(token, "/futureoption/market-data", "t8467", {
    t8467InBlock: { gubun: w.product === "KOSDAQ150" ? "Q" : "K" }, // Q: 코스닥150선물 / 그 외: 코스피200선물
  });
  const list = j.t8467OutBlock as Json[] | undefined;
  if (!Array.isArray(list) || list.length === 0) throw new Error(`${base.label} 종목을 찾지 못했습니다`);
  return { ...base, code: String(list[0].shcode).trim() };
}

const toQuote = (o: Json, rateKey: "diff" | "drate"): Omit<Quote, "name"> => ({
  price: Number(o.price),
  sign: String(o.sign),
  change: Number(o.change),
  drate: Number(o[rateKey]),
  volume: Number(o.volume),
  updatedAt: Date.now(),
});

function useQuotes(watch: WatchItem[]) {
  const [targets, setTargets] = useState<Target[]>(() => watch.map(placeholder));
  const [quotes, setQuotes] = useState<Record<string, Quote>>({});
  const [status, setStatus] = useState<Status>("connecting");
  const [error, setError] = useState("");

  useEffect(() => {
    let disposed = false;
    let ws: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    let attempts = 0;
    const last: Record<string, number> = {};

    const apply = (id: string, q: Partial<Quote>) => {
      last[id] = Date.now();
      setQuotes((p) => ({ ...p, [id]: { ...p[id], ...q } as Quote }));
    };

    const scheduleRetry = () => {
      attempts += 1;
      retry = setTimeout(start, Math.min(1000 * 2 ** attempts, 15000));
    };

    const start = async () => {
      try {
        const token = await getToken();
        if (disposed) return;

        // 1) 종목 확정 (선물 근월물 코드 조회, TPS 제한 때문에 순차 호출)
        const resolved: Target[] = [];
        for (const w of watch) resolved.push(await resolveTarget(token, w));
        if (disposed) return;
        setTargets(resolved);

        // 2) 스냅샷
        const snaps = await Promise.allSettled(
          resolved.map(async (t) => {
            const o =
              t.kind === "stock"
                ? (await call(token, "/stock/market-data", "t1102", { t1102InBlock: { shcode: t.code, exchgubun: "K" } })).t1102OutBlock
                : (await call(token, "/futureoption/market-data", "t2111", { t2111InBlock: { focode: t.code } })).t2111OutBlock;
            if (o && !disposed) apply(t.id, { ...toQuote(o, "diff"), name: o.hname });
          }),
        );
        const failed = snaps.find((s) => s.status === "rejected") as PromiseRejectedResult | undefined;
        if (failed && !disposed) setError(String(failed.reason?.message ?? failed.reason));

        // 3) 실시간 구독
        const byCode = new Map(resolved.map((t) => [t.code, t.id]));
        ws = new WebSocket(WS_URL);
        ws.onopen = () => {
          attempts = 0;
          resolved.forEach((t) =>
            ws?.send(JSON.stringify({ header: { token, tr_type: "3" }, body: { tr_cd: t.trCd, tr_key: t.code } })),
          );
        };
        ws.onmessage = (e: MessageEvent<string>) => {
          let m: Json;
          try {
            m = JSON.parse(e.data);
          } catch {
            return;
          }
          const b = m?.body;
          if (!b || b.price === undefined) return; // 구독 응답 등은 무시
          const id = [m.header?.tr_key, b.shcode, b.futcode]
            .map((c) => (c ? byCode.get(String(c).trim()) : undefined))
            .find(Boolean);
          if (!id) return;
          setStatus("live");
          setError("");
          apply(id, toQuote(b, "drate"));
        };
        ws.onclose = () => {
          clearInterval(poll);
          if (disposed) return;
          setStatus("closed");
          scheduleRetry();
        };
        ws.onerror = () => ws?.close();

        // 4) 선물 보충 조회: 실시간이 안 오는 종목만 t8434로 한 번에 조회
        poll = setInterval(async () => {
          const stale = resolved.filter((t) => t.kind === "future" && Date.now() - (last[t.id] ?? 0) > STALE_MS);
          if (stale.length === 0) return;
          try {
            const j = await call(token, "/futureoption/market-data", "t8434", {
              t8434InBlock: { qrycnt: stale.length, focode: stale.map((t) => t.code).join("") },
            });
            ((j.t8434OutBlock1 ?? []) as Json[]).forEach((r) => {
              const id = byCode.get(String(r.focode).trim());
              if (id && !disposed) apply(id, toQuote(r, "diff"));
            });
          } catch {
            /* 다음 주기에 재시도 */
          }
        }, POLL_MS);
      } catch (e) {
        if (disposed) return;
        setStatus("error");
        setError(e instanceof Error ? e.message : String(e));
        scheduleRetry();
      }
    };

    start();
    return () => {
      disposed = true;
      clearTimeout(retry);
      clearInterval(poll);
      ws?.close();
    };
  }, [watch]);

  return { targets, quotes, status, error };
}

const th: React.CSSProperties = { padding: "10px 12px", fontWeight: 600, fontSize: 13, color: "#6b7280", borderBottom: "1px solid #e5e7eb" };
const td: React.CSSProperties = { padding: "12px", borderBottom: "1px solid #f3f4f6", textAlign: "right", fontVariantNumeric: "tabular-nums" };

function QuoteRow({ t, q }: { t: Target; q?: Quote }) {
  const prev = useRef<number | null>(null);
  const [flash, setFlash] = useState(false);
  const price = q?.price;
  useEffect(() => {
    if (price === undefined) return undefined;
    const changed = prev.current !== null && prev.current !== price;
    prev.current = price;
    if (!changed) return undefined;
    setFlash(true);
    const id = setTimeout(() => setFlash(false), 250);
    return () => clearTimeout(id);
  }, [price]);

  const dir = q ? dirOf(q.sign) : "flat";
  const color = COLOR[dir];

  return (
    <tr style={{ background: flash ? `${color}14` : "transparent", transition: "background .25s" }}>
      <td style={{ ...td, textAlign: "left" }}>
        <div style={{ fontWeight: 600 }}>{t.label}</div>
        <div style={{ fontSize: 12, color: "#9ca3af" }}>
          {q?.name ? `${q.name} · ` : ""}
          {t.code}
        </div>
      </td>
      {q ? (
        <>
          <td style={{ ...td, color, fontWeight: 700, fontSize: 18 }}>{fmt(q.price, t.digits)}</td>
          <td style={{ ...td, color }}>
            {MARK[dir]} {fmt(Math.abs(q.change), t.digits)}
          </td>
          <td style={{ ...td, color }}>{q.drate.toFixed(2)}%</td>
          <td style={td}>{fmt(q.volume, 0)}</td>
          <td style={{ ...td, color: "#9ca3af", fontSize: 12 }}>
            {new Date(q.updatedAt).toLocaleTimeString("ko-KR", { hour12: false })}
          </td>
        </>
      ) : (
        <td colSpan={5} style={{ ...td, textAlign: "center", color: "#9ca3af" }}>
          수신 대기 중…
        </td>
      )}
    </tr>
  );
}

export default function StockTable() {
  const { targets, quotes, status, error } = useQuotes(WATCH);
  const statusText: Record<Status, string> = {
    connecting: "연결 중…",
    live: "● 실시간 수신 중",
    closed: "● 재연결 중",
    error: "● 오류",
  };
  const statusColor = status === "live" ? "#16a34a" : status === "connecting" ? "#9ca3af" : "#dc2626";

  return (
    <div style={{ padding: 24, maxWidth: 820 }}>
      <div style={{ fontSize: 13, marginBottom: 8, color: statusColor }}>{statusText[status]}</div>
      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <thead>
          <tr>
            <th style={{ ...th, textAlign: "left" }}>종목</th>
            <th style={{ ...th, textAlign: "right" }}>현재가</th>
            <th style={{ ...th, textAlign: "right" }}>전일대비</th>
            <th style={{ ...th, textAlign: "right" }}>등락률</th>
            <th style={{ ...th, textAlign: "right" }}>거래량</th>
            <th style={{ ...th, textAlign: "right" }}>수신시각</th>
          </tr>
        </thead>
        <tbody>
          {targets.map((t) => (
            <QuoteRow key={t.id} t={t} q={quotes[t.id]} />
          ))}
        </tbody>
      </table>
      {error && <div style={{ marginTop: 10, fontSize: 12, color: "#dc2626" }}>{error}</div>}
    </div>
  );
}
