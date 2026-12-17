import { useCallback, useEffect, useMemo, useRef, useState } from "react";

type Cell = { close: number | null; volume: number | null; openyak: number | null; chg: number | null };
type Row = { strike: number; c: Cell | null; p: Cell | null };
type Board = {
  ym: string; atm: number; atmIndex: number | null; fut: number | null;
  expiry?: string; daysLeft?: number; expired?: boolean; strikeCount: number;
  rows: Row[]; at?: number;
};
type Month = { ym: string; expiry: string; daysLeft: number; expired: boolean };
type Interval = 5 | 10 | 30;

const n = (v: number | null | undefined, digits = 2) =>
  v == null || !Number.isFinite(v) ? "-" : v.toLocaleString("ko-KR", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const i = (v: number | null | undefined) =>
  v == null || !Number.isFinite(v) ? "-" : v.toLocaleString("ko-KR");
const monthName = (ym: string) => `${ym.slice(0, 4)}년 ${Number(ym.slice(4, 6))}월`;

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((data as { error?: string }).error || `조회 실패 (${response.status})`);
  return data as T;
}

const th: React.CSSProperties = { position: "sticky", top: 0, zIndex: 1, background: "#f8fafc", padding: "9px 8px", borderBottom: "1px solid #dbe2ea", color: "#475569", fontSize: 12, whiteSpace: "nowrap", textAlign: "right" };
const td: React.CSSProperties = { padding: "8px", borderBottom: "1px solid #eef2f7", fontSize: 12.5, textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" };

export default function OptionLiveBoard() {
  const [months, setMonths] = useState<Month[]>([]);
  const [ym, setYm] = useState("");
  const [board, setBoard] = useState<Board | null>(null);
  const [interval, setIntervalSec] = useState<Interval>(5);
  const [automatic, setAutomatic] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [range, setRange] = useState(0);
  const inFlight = useRef(false);

  useEffect(() => {
    let active = true;
    getJson<{ months: Month[]; today: string }>("/api/option/months")
      .then((result) => {
        if (!active) return;
        setMonths(result.months);
        setYm((current) => current || result.months.find((m) => !m.expired)?.ym || result.months[0]?.ym || "");
      })
      .catch((e: unknown) => { if (active) setError(e instanceof Error ? e.message : String(e)); });
    return () => { active = false; };
  }, []);

  const refresh = useCallback(async () => {
    if (!ym || inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    try {
      const result = await getJson<Board>(`/api/option/live?ym=${encodeURIComponent(ym)}`);
      setBoard(result);
      setLastUpdated(Date.now());
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, [ym]);

  useEffect(() => {
    if (!automatic || !ym) return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const run = async () => {
      if (cancelled) return;
      await refresh();
      if (!cancelled) timer = setTimeout(run, interval * 1000);
    };
    void run();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [automatic, interval, refresh, ym]);

  const rows = useMemo(() => {
    if (!board?.rows) return [];
    if (range === 0 || !board.atm) return board.rows;
    const sorted = board.rows;
    const atmIndex = sorted.reduce((best, row, idx) => Math.abs(row.strike - board.atm) < Math.abs(sorted[best].strike - board.atm) ? idx : best, 0);
    return sorted.slice(Math.max(0, atmIndex - range), atmIndex + range + 1);
  }, [board, range]);

  const currentMonth = months.find((m) => m.ym === ym);
  const lastText = lastUpdated ? new Date(lastUpdated).toLocaleTimeString("ko-KR", { hour12: false }) : "아직 조회 전";

  return (
    <section style={{ padding: "18px 20px 28px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 14 }}>
        <div style={{ minWidth: 180 }}>
          <div style={{ fontSize: 18, fontWeight: 800, color: "#111827" }}>KOSPI200 옵션 실시간 전광판</div>
          <div style={{ color: "#64748b", fontSize: 11.5, marginTop: 3 }}>LS증권 t2301 · 전광판 주기 조회</div>
        </div>
        <select value={ym} onChange={(e) => { setYm(e.target.value); setAutomatic(false); setBoard(null); setLastUpdated(null); setError(""); }} style={{ padding: "8px 10px", border: "1px solid #cbd5e1", borderRadius: 8, fontWeight: 700 }}>
          {months.map((m) => <option key={m.ym} value={m.ym}>{monthName(m.ym)}{m.expired ? " (만기)" : ` (D-${m.daysLeft})`}</option>)}
        </select>
        <button onClick={() => void refresh()} disabled={!ym || loading} style={{ padding: "8px 14px", border: "1px solid #1d4ed8", borderRadius: 8, background: loading ? "#93c5fd" : "#1d4ed8", color: "white", fontWeight: 700, cursor: loading ? "wait" : "pointer" }}>
          {loading ? "조회 중…" : "지금 조회"}
        </button>
        <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, color: "#334155" }}>
          갱신 주기
          <select value={interval} onChange={(e) => setIntervalSec(Number(e.target.value) as Interval)} style={{ padding: "7px 8px", border: "1px solid #cbd5e1", borderRadius: 7 }}>
            <option value={5}>5초</option><option value={10}>10초</option><option value={30}>30초</option>
          </select>
        </label>
        <button onClick={() => setAutomatic((v) => !v)} style={{ padding: "8px 13px", border: `1px solid ${automatic ? "#b91c1c" : "#059669"}`, borderRadius: 8, background: automatic ? "#fff1f2" : "#ecfdf5", color: automatic ? "#b91c1c" : "#047857", fontWeight: 700, cursor: "pointer" }}>
          {automatic ? "자동 갱신 중지" : "자동 갱신 시작"}
        </button>
        <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, color: "#475569" }}>
          표시 범위
          <select value={range} onChange={(e) => setRange(Number(e.target.value))} style={{ padding: "6px", border: "1px solid #cbd5e1", borderRadius: 7 }}>
            <option value={0}>전체 행사가</option><option value={10}>등가 ±10</option><option value={20}>등가 ±20</option><option value={40}>등가 ±40</option>
          </select>
        </label>
      </div>

      <div style={{ display: "flex", gap: 16, flexWrap: "wrap", alignItems: "center", padding: "11px 14px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 10, marginBottom: 12, fontSize: 12.5 }}>
        <span>상태 <b style={{ color: automatic ? "#059669" : "#64748b" }}>{automatic ? `자동 갱신 (${interval}초)` : "수동 조회"}</b></span>
        <span>마지막 조회 <b>{lastText}</b></span>
        <span>등가 <b style={{ color: "#111827" }}>{n(board?.atm)}</b></span>
        <span>KOSPI200 기준지수 <b>{n(board?.atmIndex)}</b></span>
        <span>근월물 선물 <b>{n(board?.fut)}</b></span>
        <span>상장 행사가 <b>{i(board?.strikeCount)}개</b></span>
        {currentMonth && <span>만기 <b>{currentMonth.expiry || "-"}</b></span>}
      </div>
      {error && <div role="alert" style={{ marginBottom: 12, padding: "10px 12px", color: "#b91c1c", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 8, fontSize: 12.5 }}>{error}</div>}
      {!board && !error && <div style={{ padding: 40, textAlign: "center", color: "#94a3b8", border: "1px dashed #cbd5e1", borderRadius: 10 }}>월물을 선택하고 ‘지금 조회’를 누르세요.</div>}

      {board && <div style={{ overflow: "auto", maxHeight: "calc(100vh - 270px)", border: "1px solid #e2e8f0", borderRadius: 10, background: "white" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr>
              <th colSpan={4} style={{ ...th, textAlign: "center", color: "#dc2626", background: "#fff7f7" }}>콜 (CALL)</th>
              <th rowSpan={2} style={{ ...th, textAlign: "center", background: "#f1f5f9" }}>행사가</th>
              <th colSpan={4} style={{ ...th, textAlign: "center", color: "#2563eb", background: "#f5f8ff" }}>풋 (PUT)</th>
            </tr>
            <tr>{["미결", "거래량", "전일비", "현재가"].map((x) => <th key={`c${x}`} style={th}>{x}</th>)}{["현재가", "전일비", "거래량", "미결"].map((x) => <th key={`p${x}`} style={th}>{x}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const atm = row.strike === board.atm;
              const cell = (v: Cell | null, field: "close" | "chg" | "volume" | "openyak", side: "C" | "P") => {
                const value = v?.[field];
                const color = field === "chg" && value != null ? (value > 0 ? "#dc2626" : value < 0 ? "#2563eb" : "#64748b") : side === "C" ? "#b91c1c" : "#1d4ed8";
                return <td style={{ ...td, color: v ? color : "#cbd5e1", fontWeight: field === "close" ? 700 : 400 }}>{field === "chg" && value != null ? `${value > 0 ? "▲" : value < 0 ? "▼" : ""}${n(Math.abs(value))}` : field === "volume" || field === "openyak" ? i(value) : n(value)}</td>;
              };
              return <tr key={row.strike} style={{ background: atm ? "#fef9c3" : "white" }}>
                {cell(row.c, "openyak", "C")}{cell(row.c, "volume", "C")}{cell(row.c, "chg", "C")}{cell(row.c, "close", "C")}
                <td style={{ ...td, textAlign: "center", fontWeight: 800, color: atm ? "#92400e" : "#334155", background: atm ? "#fef08a" : "#f8fafc" }}>{n(row.strike)}</td>
                {cell(row.p, "close", "P")}{cell(row.p, "chg", "P")}{cell(row.p, "volume", "P")}{cell(row.p, "openyak", "P")}
              </tr>;
            })}
          </tbody>
        </table>
      </div>}
      <div style={{ marginTop: 9, fontSize: 11, color: "#94a3b8", lineHeight: 1.6 }}>
        ※ 이 화면은 WebSocket 푸시가 아니라 LS증권 옵션전광판(t2301)을 선택한 주기로 다시 조회합니다. 자동 갱신은 화면을 열어 둔 동안 동작하며, API 응답 지연 또는 호출 제한 시 다음 주기에 다시 조회합니다.
      </div>
    </section>
  );
}
