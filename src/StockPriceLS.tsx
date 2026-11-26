import { useEffect, useRef, useState } from "react";

/**
 * LS증권 OpenAPI (REST + WebSocket) 현재가/등락 컴포넌트 (TypeScript)
 *
 * 1) REST  POST /stock/market-data  (tr_cd: t1102)  → 첫 화면용 스냅샷
 * 2) WS    wss://openapi.ls-sec.co.kr:9443/websocket (S3_ 코스피 / K3_ 코스닥 체결) → 실시간
 */

const REST_BASE = "/ls"; // Vite proxy → https://openapi.ls-sec.co.kr:8080
const WS_URL = "wss://openapi.ls-sec.co.kr:9443/websocket"; // 모의투자: 29443
const TOKEN_URL = "/api/ls-token";

type Market = "KOSPI" | "KOSDAQ";
const REAL_TR: Record<Market, string> = { KOSPI: "S3_", KOSDAQ: "K3_" };

interface Tick {
  price: string | number;
  sign: string | number; // 1 상한, 2 상승, 3 보합, 4 하한, 5 하락
  change: string | number;
  drate: string | number;
  time?: string;
}

type Status = "connecting" | "live" | "closed" | "error";
type Dir = "up" | "down" | "flat";

const dirOf = (sign: string | number): Dir => {
  const s = String(sign);
  return s === "1" || s === "2" ? "up" : s === "4" || s === "5" ? "down" : "flat";
};
const COLOR: Record<Dir, string> = { up: "#e5322d", down: "#1c6ee0", flat: "#6b7280" }; // 상승 빨강 / 하락 파랑
const MARK: Record<Dir, string> = { up: "▲", down: "▼", flat: "-" };
const fmt = (v: string | number) => Number(v).toLocaleString("ko-KR");

async function defaultGetToken(): Promise<string> {
  const r = await fetch(TOKEN_URL);
  if (!r.ok) throw new Error(`토큰 발급 실패 (${r.status})`);
  const j = (await r.json()) as { access_token: string };
  return j.access_token;
}

async function fetchSnapshot(token: string, code: string): Promise<Tick & { name: string }> {
  const r = await fetch(`${REST_BASE}/stock/market-data`, {
    method: "POST",
    headers: {
      "content-type": "application/json; charset=utf-8",
      authorization: `Bearer ${token}`,
      tr_cd: "t1102",
      tr_cont: "N",
      tr_cont_key: "",
    },
    body: JSON.stringify({ t1102InBlock: { shcode: code, exchgubun: "K" } }),
  });
  if (!r.ok) throw new Error(`t1102 조회 실패 (${r.status})`);
  const o = (await r.json()).t1102OutBlock;
  if (!o) throw new Error("t1102 응답에 데이터가 없습니다");
  // t1102 등락율 필드명은 diff, 실시간은 drate → 통일
  return { price: o.price, sign: o.sign, change: o.change, drate: o.diff, name: o.hname };
}

interface UseLsPriceArgs {
  code: string;
  market: Market;
  getToken: () => Promise<string>;
}

function useLsPrice({ code, market, getToken }: UseLsPriceArgs) {
  const [tick, setTick] = useState<Tick | null>(null);
  const [name, setName] = useState("");
  const [status, setStatus] = useState<Status>("connecting");
  const [error, setError] = useState("");

  useEffect(() => {
    let disposed = false;
    let ws: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let snapshotDone = false;
    const trCd = REAL_TR[market];

    const scheduleRetry = () => {
      attempts += 1;
      retry = setTimeout(start, Math.min(1000 * 2 ** attempts, 15000));
    };

    const start = async () => {
      try {
        const token = await getToken();
        if (disposed) return;

        // 1) 스냅샷 (최초 1회)
        if (!snapshotDone) {
          snapshotDone = true;
          try {
            const snap = await fetchSnapshot(token, code);
            if (!disposed) {
              setName(snap.name);
              setTick(snap);
            }
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e)); // 실시간은 계속 시도
          }
        }

        // 2) 실시간 구독
        ws = new WebSocket(WS_URL);
        ws.onopen = () => {
          attempts = 0;
          ws?.send(
            JSON.stringify({
              header: { token, tr_type: "3" }, // 3: 실시간 시세 등록
              body: { tr_cd: trCd, tr_key: code },
            }),
          );
        };
        ws.onmessage = (e: MessageEvent<string>) => {
          let m: { body?: Record<string, string> | null };
          try {
            m = JSON.parse(e.data);
          } catch {
            return;
          }
          const b = m.body;
          if (b && b.price !== undefined) {
            setStatus("live");
            setError("");
            setTick({ price: b.price, sign: b.sign, change: b.change, drate: b.drate, time: b.chetime });
          }
        };
        ws.onclose = () => {
          if (disposed) return;
          setStatus("closed");
          scheduleRetry(); // 재연결 시 토큰도 다시 발급
        };
        ws.onerror = () => ws?.close();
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
      ws?.close();
    };
  }, [code, market, getToken]);

  return { tick, name, status, error };
}

interface PriceCardProps {
  code: string;
  market?: Market;
  getToken?: () => Promise<string>;
}

export function PriceCard({ code, market = "KOSPI", getToken = defaultGetToken }: PriceCardProps) {
  const { tick, name, status, error } = useLsPrice({ code, market, getToken });

  const prev = useRef<string | number | null>(null);
  const [flash, setFlash] = useState(false);
  const price = tick?.price;
  useEffect(() => {
    if (price === undefined) return undefined;
    const changed = prev.current !== null && prev.current !== price;
    prev.current = price;
    if (!changed) return undefined;
    setFlash(true);
    const t = setTimeout(() => setFlash(false), 250);
    return () => clearTimeout(t);
  }, [price]);

  const dir: Dir = tick ? dirOf(tick.sign) : "flat";
  const color = COLOR[dir];
  const statusText: Record<Status, string> = {
    connecting: "연결 중…",
    live: "● 실시간",
    closed: "● 재연결 중",
    error: "● 오류",
  };
  const statusColor = status === "live" ? "#16a34a" : status === "connecting" ? "#9ca3af" : "#dc2626";

  return (
    <div
      style={{
        padding: "16px 20px",
        minWidth: 240,
        borderRadius: 12,
        border: "1px solid #e5e7eb",
        background: flash ? `${color}14` : "transparent",
        transition: "background .25s",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, color: "#6b7280" }}>
        <span>
          {name || "종목"} {code}
        </span>
        <span style={{ color: statusColor }}>{statusText[status]}</span>
      </div>

      {tick ? (
        <>
          <div style={{ fontSize: 32, fontWeight: 700, color, marginTop: 6, fontVariantNumeric: "tabular-nums" }}>
            {fmt(tick.price)}
          </div>
          <div style={{ color, fontVariantNumeric: "tabular-nums" }}>
            {MARK[dir]} {fmt(Math.abs(Number(tick.change)))} ({Number(tick.drate).toFixed(2)}%)
          </div>
          {tick.time && (
            <div style={{ fontSize: 12, color: "#9ca3af", marginTop: 6 }}>
              체결 {tick.time.replace(/(\d{2})(\d{2})(\d{2})/, "$1:$2:$3")}
            </div>
          )}
        </>
      ) : (
        <div style={{ marginTop: 12, color: "#9ca3af" }}>데이터 수신 대기 중…</div>
      )}

      {error && <div style={{ marginTop: 8, fontSize: 12, color: "#dc2626" }}>{error}</div>}
    </div>
  );
}

export default function App() {
  return (
    <div style={{ padding: 24, display: "flex", gap: 12, flexWrap: "wrap" }}>
      <PriceCard code="005930" market="KOSPI" />
      {/* <PriceCard code="247540" market="KOSDAQ" /> */}
    </div>
  );
}
