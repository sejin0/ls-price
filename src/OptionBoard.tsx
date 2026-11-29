import { useEffect, useState } from "react";

/**
 * 옵션 월물표 (오늘 등가 기준, 과거 D-0 ~ D-50 날짜 이동)
 *
 * - 행사가 범위는 항상 "오늘의 등가 ± N개"로 고정, 날짜만 < > 로 바꿔 그날 종가를 봅니다.
 * - 데이터는 서버가 SQLite에 저장해 둔 LS 과거 일봉(/api/option/board).
 * - "실시간" 을 켜면 오늘 장중 값(t2301)을 3초마다 갱신해서 보여줍니다.
 */

interface Cell {
  close: number | null;
  volume: number | null;
  openyak: number | null;
  chg: number | null; // 직전 거래일 대비
}
interface BoardRow {
  strike: number;
  c: Cell | null;
  p: Cell | null;
  newC?: boolean; // 이날 신규 상장
  newP?: boolean;
}
interface Board {
  ym: string;
  asof?: string;
  atm: number;
  fut: number | null;
  dates?: string[];
  index?: number;
  date?: string | null;
  strikeCount?: number;
  newCount?: number;
  rows: BoardRow[];
  at?: number;
}
interface MonthInfo {
  ym: string;
  atm: number;
  asof: string;
}

const COLOR = { up: "#e5322d", down: "#1c6ee0", flat: "#6b7280" };
const num = (v: number | null | undefined, d = 2) =>
  v === null || v === undefined || !Number.isFinite(v) ? "-" : v.toLocaleString("ko-KR", { minimumFractionDigits: d, maximumFractionDigits: d });
const int = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? "-" : v.toLocaleString("ko-KR"));
const fmtDate = (s: string) => {
  const d = new Date(Number(s.slice(0, 4)), Number(s.slice(4, 6)) - 1, Number(s.slice(6, 8)));
  const wd = d.toLocaleDateString("ko-KR", { weekday: "short" });
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} (${wd})`;
};

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as { error?: string }).error ?? `요청 실패 (${r.status})`);
  return j as T;
}

const th: React.CSSProperties = { padding: "8px 10px", fontWeight: 600, fontSize: 12, color: "#6b7280", borderBottom: "1px solid #e5e7eb", textAlign: "right" };
const td: React.CSSProperties = { padding: "7px 10px", borderBottom: "1px solid #f3f4f6", textAlign: "right", fontVariantNumeric: "tabular-nums", fontSize: 13 };
const navBtn = (disabled: boolean): React.CSSProperties => ({
  width: 36,
  height: 34,
  borderRadius: 8,
  border: "1px solid #d1d5db",
  background: "#fff",
  fontSize: 16,
  cursor: disabled ? "default" : "pointer",
  opacity: disabled ? 0.35 : 1,
});

function PriceCells({ cell, side }: { cell: Cell | null; side: "c" | "p" }) {
  const traded = cell !== null && (cell.volume ?? 0) > 0;
  const color = cell?.chg ? (cell.chg > 0 ? COLOR.up : COLOR.down) : COLOR.flat;
  const dim: React.CSSProperties = traded ? {} : { opacity: 0.45 };
  const close = (
    <td style={{ ...td, ...dim, fontWeight: 700, color }}>{num(cell?.close)}</td>
  );
  const chg = (
    <td style={{ ...td, ...dim, color, fontSize: 12 }}>
      {cell?.chg === null || cell?.chg === undefined ? "-" : `${cell.chg > 0 ? "▲" : cell.chg < 0 ? "▼" : ""}${num(Math.abs(cell.chg))}`}
    </td>
  );
  const vol = <td style={{ ...td, ...dim, color: "#6b7280" }}>{int(cell?.volume)}</td>;
  const oi = <td style={{ ...td, ...dim, color: "#9ca3af", fontSize: 12 }}>{int(cell?.openyak)}</td>;
  // 콜: 미결 거래량 전일비 종가 | 행사가 | 풋: 종가 전일비 거래량 미결
  return side === "c" ? (
    <>
      {oi}
      {vol}
      {chg}
      {close}
    </>
  ) : (
    <>
      {close}
      {chg}
      {vol}
      {oi}
    </>
  );
}

export default function OptionBoard() {
  const [months, setMonths] = useState<MonthInfo[]>([]);
  const [ym, setYm] = useState("");
  const [index, setIndex] = useState(0); // 0 = D-0(그 월물의 가장 최근 저장일)
  const [board, setBoard] = useState<Board | null>(null);
  const [live, setLive] = useState(false);
  const [range, setRange] = useState(0); // 0 = 그날 상장된 행사가 전체, N = 등가 위/아래 N개
  const [error, setError] = useState("");

  // 월물 목록 (수집이 끝났거나 매일 수집된 월물)
  useEffect(() => {
    let stop = false;
    (async () => {
      try {
        const j = await getJson<{ months: MonthInfo[] }>("/api/option/months");
        if (stop) return;
        setMonths(j.months);
        setYm((cur) => cur || j.months[0]?.ym || "");
      } catch (e) {
        if (!stop) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      stop = true;
    };
  }, []);

  // 저장본 불러오기
  useEffect(() => {
    if (!ym || live) return undefined;
    let stop = false;
    (async () => {
      try {
        const j = await getJson<Board>(`/api/option/board?ym=${ym}&d=${index}`);
        if (stop) return;
        setBoard(j);
        setError("");
      } catch (e) {
        if (!stop) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      stop = true;
    };
  }, [ym, index, live]);

  // 실시간(오늘 장중)
  useEffect(() => {
    if (!ym || !live) return undefined;
    let stop = false;
    const tick = async () => {
      try {
        const j = await getJson<Board>(`/api/option/live?ym=${ym}`);
        if (!stop) {
          setBoard(j);
          setError("");
        }
      } catch (e) {
        if (!stop) setError(e instanceof Error ? e.message : String(e));
      }
    };
    void tick();
    const id = setInterval(tick, 3000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [ym, live]);

  const dates = board?.dates ?? [];
  const canOlder = !live && index < dates.length - 1; // <  : 이전 거래일
  const canNewer = !live && index > 0; //                >  : 다음 거래일
  const atm = board?.atm;
  const allRows = board?.rows ?? [];
  const rows = (() => {
    if (range === 0 || atm === undefined || allRows.length === 0) return allRows;
    let ai = 0;
    allRows.forEach((r, i) => {
      if (Math.abs(r.strike - atm) < Math.abs(allRows[ai].strike - atm)) ai = i;
    });
    return allRows.slice(Math.max(0, ai - range), ai + range + 1);
  })();
  const dateLabel = live ? "실시간 (오늘 장중)" : board?.date ? `${fmtDate(board.date)}  ·  D-${index}` : "저장된 날짜 없음";

  return (
    <div style={{ padding: 24, maxWidth: 980 }}>
      {/* 월물 선택 */}
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 14 }}>
        <select
          value={ym}
          onChange={(e) => {
            setYm(e.target.value);
            setIndex(0);
            setBoard(null);
          }}
          style={{ padding: "7px 10px", borderRadius: 8, border: "1px solid #d1d5db", fontWeight: 600 }}
        >
          {months.map((m) => (
            <option key={m.ym} value={m.ym}>
              {m.ym.slice(0, 4)}년 {Number(m.ym.slice(4))}월물
            </option>
          ))}
        </select>
        <span style={{ fontSize: 12, color: "#9ca3af" }}>수집이 끝난 월물이 최신순으로 표시됩니다. 진행 상황은 “수집 현황” 탭에서 확인하세요.</span>
      </div>

      {/* 날짜 이동 */}
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
        <button style={navBtn(!canOlder)} disabled={!canOlder} onClick={() => setIndex((i) => i + 1)} aria-label="이전 거래일">
          &lt;
        </button>
        <div style={{ minWidth: 230, textAlign: "center", fontWeight: 600 }}>{dateLabel}</div>
        <button style={navBtn(!canNewer)} disabled={!canNewer} onClick={() => setIndex((i) => i - 1)} aria-label="다음 거래일">
          &gt;
        </button>
        {!live && dates.length > 0 && (
          <select value={index} onChange={(e) => setIndex(Number(e.target.value))} style={{ padding: "6px 8px", borderRadius: 8, border: "1px solid #d1d5db" }}>
            {dates.map((d, i) => (
              <option key={d} value={i}>
                D-{i}  {fmtDate(d)}
              </option>
            ))}
          </select>
        )}
        <label style={{ marginLeft: "auto", fontSize: 13, color: "#374151", cursor: "pointer" }}>
          <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} /> 실시간
        </label>
      </div>

      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", fontSize: 12, color: "#6b7280", marginBottom: 8 }}>
        <span>
          등가 <b style={{ color: "#111827" }}>{atm !== undefined ? num(atm) : "-"}</b>
          {board?.fut ? ` · 근월물 선물 ${num(board.fut)}` : ""}
          {board?.asof ? ` · 등가 기준일 ${fmtDate(board.asof)}` : ""}
        </span>
        {board?.strikeCount !== undefined && (
          <span>
            이날 상장 행사가 <b style={{ color: "#111827" }}>{board.strikeCount}개</b>
            {(board.newCount ?? 0) > 0 && <b style={{ color: "#7c3aed" }}> · 신규 상장 {board.newCount}종목</b>}
          </span>
        )}
        <label style={{ marginLeft: "auto" }}>
          표시 범위{" "}
          <select value={range} onChange={(e) => setRange(Number(e.target.value))} style={{ padding: "3px 6px", borderRadius: 6, border: "1px solid #d1d5db" }}>
            <option value={0}>그날 상장 전체</option>
            <option value={10}>등가 ±10개</option>
            <option value={20}>등가 ±20개</option>
            <option value={40}>등가 ±40개</option>
          </select>
        </label>
      </div>

      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <thead>
          <tr>
            <th colSpan={4} style={{ ...th, textAlign: "center", color: COLOR.up }}>콜 (CALL)</th>
            <th style={{ ...th, textAlign: "center" }}>행사가</th>
            <th colSpan={4} style={{ ...th, textAlign: "center", color: COLOR.down }}>풋 (PUT)</th>
          </tr>
          <tr>
            {["미결", "거래량", "전일비", "종가"].map((h) => (
              <th key={"c" + h} style={th}>{h}</th>
            ))}
            <th style={th} />
            {["종가", "전일비", "거래량", "미결"].map((h) => (
              <th key={"p" + h} style={th}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const isAtm = atm !== undefined && r.strike === atm;
            const bg = isAtm ? "#fef9c3" : "transparent";
            return (
              <tr key={r.strike} style={{ background: bg }}>
                <PriceCells cell={r.c} side="c" />
                <td style={{ ...td, textAlign: "center", fontWeight: 700, background: isAtm ? "#fde68a" : "#f9fafb" }}>
                  {num(r.strike)}
                  {isAtm && <div style={{ fontSize: 10, color: "#92400e" }}>ATM</div>}
                  {(r.newC || r.newP) && (
                    <div style={{ fontSize: 10, color: "#7c3aed", fontWeight: 600 }} title="이날 처음 상장된 종목">
                      신규 {r.newC ? "콜" : ""}
                      {r.newC && r.newP ? "·" : ""}
                      {r.newP ? "풋" : ""}
                    </div>
                  )}
                </td>
                <PriceCells cell={r.p} side="p" />
              </tr>
            );
          })}
          {!board && (
            <tr>
              <td colSpan={9} style={{ ...td, textAlign: "center", color: "#9ca3af", padding: 24 }}>
                {months.length === 0 ? "표시할 월물이 아직 없습니다. “수집 현황” 탭에서 5년 수집을 시작하거나, 첫 매일 수집(18:00)이 끝나면 나타납니다." : "불러오는 중…"}
              </td>
            </tr>
          )}
        </tbody>
      </table>

      <div style={{ marginTop: 8, fontSize: 12, color: "#9ca3af" }}>
        종가 기준이며, 행 목록은 선택한 날짜에 상장돼 있던 모든 행사가이고, 그날 처음 상장된 종목은 “신규”로 표시됩니다. 흐리게 보이는 칸은 그날 거래가 없었던 행사가입니다. 전일비는 바로 이전 거래일 종가 대비입니다.
      </div>
      {error && <div style={{ marginTop: 8, fontSize: 12, color: "#dc2626" }}>{error}</div>}
    </div>
  );
}
