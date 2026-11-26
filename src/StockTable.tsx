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

// ───────── 코스닥150 선물 가격 알림 (목표가 도달 → 텔레그램) ─────────
const ALERT_KEY = "ls-alert-kosdaq150";

interface AlertState {
  target: number;
  dir: "up" | "down"; // up: 현재가 >= 목표가, down: 현재가 <= 목표가 (설정 시점의 현재가 기준)
  status: "armed" | "sending" | "sent" | "error";
  at?: number; // 발송 시각
  msg?: string; // 오류 메시지
}

async function sendTelegram(text: string): Promise<void> {
  const r = await fetch("/api/telegram", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    throw new Error(j.error ?? `텔레그램 전송 실패 (${r.status})`);
  }
}

// 새로고침해도 알림이 유지되도록 localStorage에 저장 (발송 완료 건은 재발송 방지를 위해 그대로 유지)
function loadAlert(): AlertState | null {
  try {
    const s = localStorage.getItem(ALERT_KEY);
    if (!s) return null;
    const a = JSON.parse(s) as AlertState;
    return a.status === "sent" ? a : { ...a, status: "armed", msg: undefined };
  } catch {
    return null;
  }
}

function PriceAlert({ target, quote }: { target?: Target; quote?: Quote }) {
  const [input, setInput] = useState("");
  const [alert, setAlert] = useState<AlertState | null>(loadAlert);
  const [note, setNote] = useState("");

  useEffect(() => {
    try {
      if (alert) localStorage.setItem(ALERT_KEY, JSON.stringify(alert));
      else localStorage.removeItem(ALERT_KEY);
    } catch {
      /* 저장 불가 환경은 무시 */
    }
  }, [alert]);

  // 시세가 들어올 때마다 목표가 도달 여부 확인 → 도달하면 한 번만 전송
  useEffect(() => {
    if (!alert || alert.status !== "armed" || !target || !quote) return;
    if (!(quote.price > 0)) return;
    const hit = alert.dir === "up" ? quote.price >= alert.target : quote.price <= alert.target;
    if (!hit) return;

    setAlert({ ...alert, status: "sending" }); // 즉시 상태 변경 → 중복 전송 방지
    const d = target.digits;
    const text = [
      `🔔 ${target.label} 목표가 도달`,
      `목표가: ${fmt(alert.target, d)} ${alert.dir === "up" ? "이상" : "이하"}`,
      `현재가: ${fmt(quote.price, d)} (${MARK[dirOf(quote.sign)]} ${fmt(Math.abs(quote.change), d)}, ${quote.drate.toFixed(2)}%)`,
      `종목: ${quote.name ?? ""} ${target.code}`.trim(),
      `시각: ${new Date().toLocaleString("ko-KR", { hour12: false })}`,
    ].join("\n");

    sendTelegram(text)
      .then(() => setAlert((a) => (a ? { ...a, status: "sent", at: Date.now(), msg: undefined } : a)))
      .catch((e: unknown) =>
        setAlert((a) => (a ? { ...a, status: "error", msg: e instanceof Error ? e.message : String(e) } : a)),
      );
  }, [quote, alert, target]);

  const arm = () => {
    const v = Number(input.replace(/,/g, ""));
    if (!Number.isFinite(v) || v <= 0) {
      setNote("목표가를 숫자로 입력하세요.");
      return;
    }
    if (!quote) {
      setNote("현재가를 수신한 뒤에 설정할 수 있습니다.");
      return;
    }
    if (v === quote.price) {
      setNote("현재가와 같은 값입니다. 다른 가격을 입력하세요.");
      return;
    }
    setAlert({ target: v, dir: v > quote.price ? "up" : "down", status: "armed" });
    setInput("");
    setNote("");
  };

  const test = async () => {
    setNote("테스트 전송 중…");
    try {
      await sendTelegram("✅ LS 시세 알림 테스트 메시지입니다.");
      setNote("테스트 메시지를 보냈습니다. 텔레그램을 확인하세요.");
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  };

  const d = target?.digits ?? 2;
  let statusLine = "설정된 알림이 없습니다.";
  let statusColor = "#6b7280";
  if (alert) {
    const cond = `${fmt(alert.target, d)} ${alert.dir === "up" ? "이상" : "이하"}`;
    if (alert.status === "armed") {
      statusLine = `감시 중: ${cond} 도달 시 텔레그램 전송${quote ? ` (현재 ${fmt(quote.price, d)})` : ""}`;
      statusColor = "#1c6ee0";
    } else if (alert.status === "sending") {
      statusLine = `${cond} 도달! 텔레그램 전송 중…`;
    } else if (alert.status === "sent") {
      statusLine = `✅ 발송 완료 (${cond}, ${new Date(alert.at ?? 0).toLocaleTimeString("ko-KR", { hour12: false })})`;
      statusColor = "#16a34a";
    } else {
      statusLine = `❌ 전송 실패: ${alert.msg ?? "알 수 없는 오류"} — 해제 후 다시 설정하세요.`;
      statusColor = "#dc2626";
    }
  }

  const btn: React.CSSProperties = { padding: "8px 14px", borderRadius: 8, border: "1px solid #d1d5db", background: "#fff", cursor: "pointer" };

  return (
    <div style={{ marginTop: 28, padding: 16, border: "1px solid #e5e7eb", borderRadius: 12 }}>
      <div style={{ fontWeight: 600, marginBottom: 10 }}>{target?.label ?? "코스닥150 선물"} 가격 알림</div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && arm()}
          inputMode="decimal"
          placeholder={quote ? `목표가 (현재 ${fmt(quote.price, d)})` : "목표가"}
          style={{ padding: "8px 12px", borderRadius: 8, border: "1px solid #d1d5db", minWidth: 200 }}
        />
        <button style={{ ...btn, background: "#111827", color: "#fff", border: "none" }} onClick={arm}>
          알림 설정
        </button>
        {alert && (
          <button style={btn} onClick={() => setAlert(null)}>
            알림 해제
          </button>
        )}
        <button style={btn} onClick={test}>
          테스트 전송
        </button>
      </div>
      <div style={{ marginTop: 10, fontSize: 13, color: statusColor }}>{statusLine}</div>
      {note && <div style={{ marginTop: 4, fontSize: 12, color: "#6b7280" }}>{note}</div>}
      <div style={{ marginTop: 8, fontSize: 12, color: "#9ca3af" }}>
        설정 시점의 현재가보다 높게 입력하면 "이상", 낮게 입력하면 "이하"로 감시하며 한 번만 전송합니다. 이 페이지가 열려 있는 동안만 동작합니다.
      </div>
    </div>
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
      <PriceAlert target={targets.find((t) => t.id === "KOSDAQ150")} quote={quotes["KOSDAQ150"]} />
    </div>
  );
}
