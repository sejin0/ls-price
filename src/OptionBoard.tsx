import { useEffect, useMemo, useRef, useState } from "react";
import OptionSim, { type SimTarget } from "./OptionSim";

/**
 * 옵션 월물표
 *
 * - 월물을 고르면 그 월물의 "최근 저장일"을 보여줍니다.
 *   · 만기 지난 월물 → 만기일(D-0) 종가
 *   · 상장 중인 월물 → 오늘(마지막 수집일) 종가, 등가는 당일 지수 기준으로 표 한가운데
 * - 헤더의 < > 는 이전/다음 월물로 이동합니다.
 * - 과거 날짜(D-1 ~ D-50)는 날짜 선택으로 그대로 볼 수 있습니다.
 * - 좌측 표에서 콜/풋 가격을 클릭하면 우측 시뮬레이터로 넘어갑니다.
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
  atmDate?: string | null;
  atmIndex?: number | null;
  expiry?: string;
  daysLeft?: number;
  expired?: boolean;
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
  expiry: string;
  daysLeft: number;
  expired: boolean;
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
const monthLabel = (ym: string) => `${ym.slice(0, 4)}년 ${Number(ym.slice(4))}월`;

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as { error?: string }).error ?? `요청 실패 (${r.status})`);
  return j as T;
}

const th: React.CSSProperties = {
  padding: "7px 8px",
  fontWeight: 600,
  fontSize: 11,
  color: "#6b7280",
  borderBottom: "1px solid #e5e7eb",
  textAlign: "right",
  position: "sticky",
  top: 0,
  background: "#fff",
  zIndex: 2,
};
const td: React.CSSProperties = { padding: "5px 8px", borderBottom: "1px solid #f3f4f6", textAlign: "right", fontVariantNumeric: "tabular-nums", fontSize: 12.5 };
const navBtn = (disabled: boolean): React.CSSProperties => ({
  width: 32,
  height: 30,
  borderRadius: 8,
  border: "1px solid #d1d5db",
  background: "#fff",
  fontSize: 14,
  lineHeight: 1,
  cursor: disabled ? "default" : "pointer",
  opacity: disabled ? 0.3 : 1,
});

/** 가격 칸: 클릭하면 그 종목이 시뮬레이터로 전달됩니다. */
function PriceCells({
  cell,
  side,
  selected,
  onPick,
}: {
  cell: Cell | null;
  side: "c" | "p";
  selected: "c" | "p" | null;
  onPick: () => void;
}) {
  const traded = cell !== null && (cell.volume ?? 0) > 0;
  const color = cell?.chg ? (cell.chg > 0 ? COLOR.up : COLOR.down) : COLOR.flat;
  const dim: React.CSSProperties = traded ? {} : { opacity: 0.45 };
  const pickable = cell !== null && (cell.close ?? 0) > 0;
  const pick: React.CSSProperties = pickable ? { cursor: "pointer" } : {};
  const close = (
    <td
      onClick={pickable ? onPick : undefined}
      title={pickable ? "클릭하면 이 종목으로 시뮬레이션합니다" : undefined}
      style={{
        ...td,
        ...dim,
        ...pick,
        fontWeight: 700,
        color,
        background: selected === side ? "#dbeafe" : selected ? "#eff6ff" : undefined,
        textDecoration: selected === side ? "underline" : undefined,
      }}
    >
      {num(cell?.close)}
    </td>
  );
  const chg = (
    <td style={{ ...td, ...dim, color, fontSize: 11.5 }}>
      {cell?.chg === null || cell?.chg === undefined ? "-" : `${cell.chg > 0 ? "▲" : cell.chg < 0 ? "▼" : ""}${num(Math.abs(cell.chg))}`}
    </td>
  );
  const vol = <td style={{ ...td, ...dim, color: "#6b7280" }}>{int(cell?.volume)}</td>;
  const oi = <td style={{ ...td, ...dim, color: "#9ca3af", fontSize: 11.5 }}>{int(cell?.openyak)}</td>;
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
  const [range, setRange] = useState(20); // 등가 ±N개 (0 = 그날 상장 전체)
  const [error, setError] = useState("");
  const [pick, setPick] = useState<SimTarget | null>(null);
  const atmRowRef = useRef<HTMLTableRowElement | null>(null);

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
  const canOlder = !live && index < dates.length - 1; // < : 이전 거래일
  const canNewer = !live && index > 0; //               > : 다음 거래일

  // 월물 이동: months 는 최신순(내림차순)이므로 '<' 는 다음 인덱스(전월), '>' 는 이전 인덱스(다음월)
  const monthPos = months.findIndex((m) => m.ym === ym);
  const prevMonth = monthPos >= 0 ? months[monthPos + 1] : undefined; // 전월
  const nextMonth = monthPos > 0 ? months[monthPos - 1] : undefined; // 다음월
  const moveMonth = (target?: MonthInfo) => {
    if (!target) return;
    setYm(target.ym);
    setIndex(0);
    setBoard(null);
    setPick(null);
  };

  const atm = board?.atm;
  // 등가 ±range 만 남깁니다(range 0 = 그날 상장 전체)
  const rows = useMemo(() => {
    const all = board?.rows ?? [];
    if (range === 0 || atm === undefined || all.length === 0) return all;
    let ai = 0;
    all.forEach((r, i) => {
      if (Math.abs(r.strike - atm) < Math.abs(all[ai].strike - atm)) ai = i;
    });
    return all.slice(Math.max(0, ai - range), ai + range + 1);
  }, [board?.rows, range, atm]);

  // 등가 행이 항상 보이도록 스크롤 위치를 맞춥니다.
  useEffect(() => {
    if (atmRowRef.current) atmRowRef.current.scrollIntoView({ block: "center" });
  }, [board?.ym, board?.date, range, atm]);

  const cur = months.find((m) => m.ym === ym);
  const daysLeft = board?.daysLeft ?? cur?.daysLeft ?? 0;
  const expired = board?.expired ?? cur?.expired ?? false;
  const liveIndex = board?.atmIndex ?? null;
  const dateLabel = live ? "실시간 (오늘 장중)" : board?.date ? `${fmtDate(board.date)}  ·  D-${index}` : "저장된 날짜 없음";

  const onPick = (row: BoardRow, side: "c" | "p") => {
    const cell = side === "c" ? row.c : row.p;
    if (!cell || !(cell.close ?? 0)) return;
    setPick({
      ym,
      cp: side === "c" ? "C" : "P",
      strike: row.strike,
      price: cell.close,
      index: liveIndex,
      asof: live ? null : (board?.date ?? null),
      daysLeft,
      expired: live ? false : expired,
      label: `${expired ? `만기 ${board?.expiry ? fmtDate(board.expiry).slice(0, 10) : ""}` : `D-${daysLeft}`}${board?.atmDate ? ` · 기준 ${board.atmDate.slice(4, 6)}/${board.atmDate.slice(6, 8)}` : ""}`,
    });
  };

  return (
    <div style={{ padding: "16px 20px 28px", display: "flex", gap: 16, alignItems: "flex-start" }}>
      {/* ───── 좌: 월물표 ───── */}
      <div style={{ flex: 1, minWidth: 0 }}>
        {/* 월물 선택 + 좌우 이동 */}
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 8 }}>
          <button style={navBtn(!prevMonth)} disabled={!prevMonth} onClick={() => moveMonth(prevMonth)} title={prevMonth ? `${monthLabel(prevMonth.ym)}로` : "이전 월물 없음"}>
            &lt;
          </button>
          <div style={{ minWidth: 190, textAlign: "center" }}>
            <div style={{ fontWeight: 700, fontSize: 15 }}>{ym ? monthLabel(ym) : "-"}</div>
            <div style={{ fontSize: 11, color: expired ? "#6b7280" : "#b45309" }}>
              {ym && (expired ? `만기 ${board?.expiry ? fmtDate(board.expiry).slice(0, 10) : cur?.expiry ?? ""} · 만기 종가` : `만기까지 D-${daysLeft}`)}
            </div>
          </div>
          <button style={navBtn(!nextMonth)} disabled={!nextMonth} onClick={() => moveMonth(nextMonth)} title={nextMonth ? `${monthLabel(nextMonth.ym)}로` : "다음 월물 없음"}>
            &gt;
          </button>
          <select
            value={ym}
            onChange={(e) => {
              moveMonth(months.find((m) => m.ym === e.target.value));
            }}
            style={{ padding: "6px 10px", borderRadius: 8, border: "1px solid #d1d5db", fontWeight: 600, fontSize: 13 }}
          >
            {months.map((m) => (
              <option key={m.ym} value={m.ym}>
                {monthLabel(m.ym)}
                {m.expired ? "" : ` (D-${m.daysLeft})`}
              </option>
            ))}
          </select>
        </div>

        {/* 날짜 이동(과거 가격 확인용) */}
        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", marginBottom: 8 }}>
          <span style={{ fontSize: 11, color: "#9ca3af" }}>거래일</span>
          <button style={{ ...navBtn(!canOlder), width: 26, height: 26 }} disabled={!canOlder} onClick={() => setIndex((i) => i + 1)} aria-label="이전 거래일">
            &lt;
          </button>
          <div style={{ minWidth: 200, textAlign: "center", fontWeight: 600, fontSize: 13 }}>{dateLabel}</div>
          <button style={{ ...navBtn(!canNewer), width: 26, height: 26 }} disabled={!canNewer} onClick={() => setIndex((i) => i - 1)} aria-label="다음 거래일">
            &gt;
          </button>
          {!live && dates.length > 0 && (
            <select value={index} onChange={(e) => setIndex(Number(e.target.value))} style={{ padding: "4px 6px", borderRadius: 8, border: "1px solid #d1d5db", fontSize: 12 }}>
              {dates.map((d, i) => (
                <option key={d} value={i}>
                  D-{i}  {fmtDate(d)}
                </option>
              ))}
            </select>
          )}
          {index !== 0 && !live && (
            <button onClick={() => setIndex(0)} style={{ padding: "4px 8px", borderRadius: 7, border: "1px solid #d1d5db", background: "#fff", fontSize: 11, cursor: "pointer" }}>
              D-0
            </button>
          )}
          <label style={{ marginLeft: "auto", fontSize: 12, color: "#374151", cursor: "pointer" }}>
            <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} /> 실시간
          </label>
        </div>

        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", fontSize: 11.5, color: "#6b7280", marginBottom: 6 }}>
          <span>
            등가 <b style={{ color: "#111827" }}>{atm !== undefined ? num(atm) : "-"}</b>
            {board?.atmIndex ? ` (지수 ${num(board.atmIndex)})` : ""}
            {board?.fut ? ` · 근월물 선물 ${num(board.fut)}` : ""}
          </span>
          {board?.strikeCount !== undefined && (
            <span>
              상장 행사가 <b style={{ color: "#111827" }}>{board.strikeCount}개</b>
              {(board.newCount ?? 0) > 0 && <b style={{ color: "#7c3aed" }}> · 신규 {board.newCount}</b>}
            </span>
          )}
          <label style={{ marginLeft: "auto" }}>
            표시 범위{" "}
            <select value={range} onChange={(e) => setRange(Number(e.target.value))} style={{ padding: "2px 6px", borderRadius: 6, border: "1px solid #d1d5db", fontSize: 11 }}>
              <option value={0}>전체</option>
              <option value={10}>등가 ±10</option>
              <option value={20}>등가 ±20</option>
              <option value={40}>등가 ±40</option>
            </select>
          </label>
        </div>

        <div style={{ border: "1px solid #e5e7eb", borderRadius: 10, overflow: "auto", maxHeight: "calc(100vh - 230px)", background: "#fff" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th colSpan={4} style={{ ...th, textAlign: "center", color: COLOR.up }}>콜 (CALL)</th>
                <th style={{ ...th, textAlign: "center", zIndex: 3 }}>행사가</th>
                <th colSpan={4} style={{ ...th, textAlign: "center", color: COLOR.down }}>풋 (PUT)</th>
              </tr>
              <tr>
                {["미결", "거래량", "전일비", "종가"].map((h) => (
                  <th key={"c" + h} style={{ ...th, top: 28, fontSize: 10.5 }}>
                    {h}
                  </th>
                ))}
                <th style={{ ...th, top: 28 }} />
                {["종가", "전일비", "거래량", "미결"].map((h) => (
                  <th key={"p" + h} style={{ ...th, top: 28, fontSize: 10.5 }}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const isAtm = atm !== undefined && r.strike === atm;
                const bg = isAtm ? "#fef9c3" : "transparent";
                return (
                  <tr key={r.strike} ref={isAtm ? atmRowRef : undefined} style={{ background: bg }}>
                    <PriceCells cell={r.c} side="c" selected={pick && pick.strike === r.strike && pick.cp === "C" ? "c" : null} onPick={() => onPick(r, "c")} />
                    <td style={{ ...td, textAlign: "center", fontWeight: 700, background: isAtm ? "#fde68a" : "#f9fafb" }}>
                      {num(r.strike)}
                      {isAtm && <div style={{ fontSize: 9, color: "#92400e" }}>ATM</div>}
                      {(r.newC || r.newP) && (
                        <div style={{ fontSize: 9, color: "#7c3aed", fontWeight: 600 }} title="이날 처음 상장된 종목">
                          신규
                        </div>
                      )}
                    </td>
                    <PriceCells cell={r.p} side="p" selected={pick && pick.strike === r.strike && pick.cp === "P" ? "p" : null} onPick={() => onPick(r, "p")} />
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
        </div>

        <div style={{ marginTop: 6, fontSize: 11, color: "#9ca3af" }}>
          종가 기준. 가격(굵은 숫자)을 클릭하면 우측 시뮬레이터에서 그 종목을 계산합니다. 흐린 칸은 그날 거래가 없던 행사가입니다.
        </div>
        {error && <div style={{ marginTop: 6, fontSize: 12, color: "#dc2626" }}>{error}</div>}
      </div>

      {/* ───── 우: 시뮬레이터 ───── */}
      <div style={{ width: 380, flexShrink: 0, position: "sticky", top: 12, maxHeight: "calc(100vh - 24px)", overflowY: "auto" }}>
        {/* key: 종목이 바뀌면 시뮬레이터 입력값을 새로 초기화 */}
        <OptionSim key={pick ? `${pick.ym}|${pick.cp}|${pick.strike}|${pick.asof ?? ""}` : "none"} target={pick} onClear={() => setPick(null)} />
      </div>
    </div>
  );
}
