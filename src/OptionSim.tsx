import { useEffect, useState } from "react";

/**
 * 옵션가 시뮬레이터 (우측 패널)
 *
 *  표에서 콜/풋 가격을 클릭하면 그 종목이 선택되고,
 *  "며칠 후 지수가 얼마면 얼마가 되나" 를 서버가 최근 3개월 실측 계수로 계산해 줍니다.
 *  (계산 방식은 server/option/sim.js 참고)
 */

export interface SimTarget {
  ym: string;
  cp: "C" | "P";
  strike: number;
  price: number | null;
  index: number | null;
  asof: string | null;
  daysLeft: number;
  expired: boolean;
  label: string;
}

interface SimResult {
  ok?: boolean;
  error?: string;
  asof?: string | null;
  index?: { value: number; date: string | null; source: string };
  base?: { price: number; date: string | null };
  moneyness?: { step: number; strikes: number; label: string };
  daysUsed?: number;
  result?: { index: number; price: number; chg: number; chgPct: number | null; atExpiry: boolean; indexAt: number };
  atExpiryPrice?: number;
  model?: {
    method: string;
    delta?: number | null;
    theta?: number | null;
    iv?: number | null;
    surfaceIV?: number | null;
    anchor?: number;
    atmIV?: number | null;
    samples?: number;
  };
  window?: { from: string; to: string; used: number; buckets: number } | null;
  grid?: {
    moves: number[];
    days: number[];
    rows: { days: number; atExpiry: boolean; cells: { move: number; index: number; price: number; chg: number }[] }[];
  };
}

const won = (v: number | null | undefined, d = 2) =>
  v === null || v === undefined || !Number.isFinite(v)
    ? "-"
    : v.toLocaleString("ko-KR", { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? "-" : `${v > 0 ? "+" : ""}${v.toFixed(1)}%`);
const color = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) || v === 0 ? "#6b7280" : v > 0 ? "#e5322d" : "#1c6ee0");

const card: React.CSSProperties = { border: "1px solid #e5e7eb", borderRadius: 12, padding: 14, background: "#fff", marginBottom: 12 };
const label: React.CSSProperties = { fontSize: 12, color: "#6b7280", marginBottom: 4, display: "block" };
const input: React.CSSProperties = { width: "100%", padding: "7px 9px", borderRadius: 8, border: "1px solid #d1d5db", fontSize: 14, fontVariantNumeric: "tabular-nums", boxSizing: "border-box" };

export default function OptionSim({ target, onClear }: { target: SimTarget | null; onClear: () => void }) {
  // 종목이 바뀌면 부모가 key 를 바꿔 이 컴포넌트를 새로 만듭니다(아래 초기값 참고).
  const [indexInput, setIndexInput] = useState(() => (target?.index ? String(Math.round(target.index * 100) / 100) : ""));
  const [daysInput, setDaysInput] = useState(() => String(Math.min(3, Math.max(0, target?.daysLeft ?? 0))));
  const [res, setRes] = useState<SimResult | null>(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);

  // 서버 계산 (지수·일수가 바뀔 때마다)
  useEffect(() => {
    if (!target || target.expired) return;
    const t = Number(indexInput);
    if (!(t > 0)) return;
    const d = Math.max(0, Math.min(Number(daysInput) || 0, target.daysLeft));
    let stop = false;
    const id = setTimeout(async () => {
      if (stop) return;
      setLoading(true);
      try {
        const q = new URLSearchParams({
          ym: target.ym,
          cp: target.cp,
          strike: String(target.strike),
          target: String(t),
          days: String(d),
        });
        if (target.price !== null) q.set("price", String(target.price));
        if (target.index !== null) q.set("index", String(target.index));
        if (target.asof) q.set("asof", target.asof);
        const r = await fetch(`/api/option/sim?${q.toString()}`);
        const j = (await r.json()) as SimResult;
        if (stop) return;
        if (!r.ok || j.ok === false) {
          setRes(null);
          setErr(j.error ?? `계산 실패 (${r.status})`);
        } else {
          setRes(j);
          setErr("");
        }
      } catch (e) {
        if (!stop) setErr(e instanceof Error ? e.message : String(e));
      } finally {
        if (!stop) setLoading(false);
      }
    }, 250);
    return () => {
      stop = true;
      clearTimeout(id);
    };
  }, [target, indexInput, daysInput]);

  if (!target) {
    return (
      <div style={{ ...card, color: "#6b7280", fontSize: 13, lineHeight: 1.7 }}>
        <div style={{ fontWeight: 700, color: "#111827", fontSize: 14, marginBottom: 6 }}>시뮬레이터</div>
        표에서 <b>콜</b> 또는 <b>풋</b> 가격을 클릭하면 그 종목을 골라
        <br />
        “며칠 후 지수가 얼마면 얼마가 되나” 를 계산합니다.
        <div style={{ marginTop: 8, color: "#9ca3af", fontSize: 12 }}>
          만기 지난 월물은 이미 확정된 값이라 계산하지 않습니다. 최근월 · 차월 · 차차월에서 사용하세요.
        </div>
      </div>
    );
  }

  const cpName = target.cp === "C" ? "콜" : "풋";
  const cpColor = target.cp === "C" ? "#e5322d" : "#1c6ee0";

  return (
    <div>
      {/* 선택 종목 */}
      <div style={card}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 6 }}>
          <div style={{ fontWeight: 700, fontSize: 15, color: cpColor }}>
            {target.ym.slice(0, 4)}년 {Number(target.ym.slice(4))}월 {cpName} {won(target.strike, 1)}
          </div>
          <button onClick={onClear} style={{ marginLeft: "auto", border: "none", background: "transparent", color: "#9ca3af", cursor: "pointer", fontSize: 16 }} aria-label="선택 해제">
            ×
          </button>
        </div>
        <div style={{ marginTop: 8, display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, fontSize: 12, color: "#6b7280" }}>
          <div>
            현재가 <b style={{ color: "#111827", fontSize: 14 }}>{won(target.price)}</b>
          </div>
          <div>
            현재 지수 <b style={{ color: "#111827", fontSize: 14 }}>{won(target.index)}</b>
          </div>
          <div>
            만기 <b style={{ color: "#111827" }}>{target.expired ? "지남" : `D-${target.daysLeft}`}</b>
          </div>
          <div>{target.label}</div>
        </div>
      </div>

      {target.expired ? (
        <div style={{ ...card, fontSize: 13, color: "#92400e", background: "#fffbeb", borderColor: "#fde68a" }}>
          만기가 지난 월물입니다. 이 값들은 이미 확정된 종가라 시뮬레이션하지 않습니다.
          <br />
          최근월 · 차월 · 차차월에서 선택해 주세요.
        </div>
      ) : (
        <>
          {/* 입력 */}
          <div style={card}>
            <div style={{ display: "flex", gap: 10 }}>
              <div style={{ flex: 1 }}>
                <span style={label}>예상 KOSPI200 지수</span>
                <input type="number" step="0.01" style={input} value={indexInput} onChange={(e) => setIndexInput(e.target.value)} />
              </div>
              <div style={{ width: 110 }}>
                <span style={label}>경과 (달력일)</span>
                <input type="number" step="1" min="0" max={target.daysLeft} style={input} value={daysInput} onChange={(e) => setDaysInput(e.target.value)} />
              </div>
            </div>
            <div style={{ display: "flex", gap: 6, marginTop: 10, flexWrap: "wrap" }}>
              {[-3, -2, -1, 1, 2, 3, 5].map((s) => (
                <button
                  key={s}
                  onClick={() => {
                    const base = Number(indexInput) > 0 ? Number(indexInput) : target.index ?? 0;
                    setIndexInput(String(Math.round(base * (1 + s / 100) * 100) / 100));
                  }}
                  style={{ padding: "4px 8px", borderRadius: 7, border: "1px solid #e5e7eb", background: "#f9fafb", fontSize: 12, cursor: "pointer", color: s > 0 ? "#e5322d" : "#1c6ee0" }}
                >
                  {s > 0 ? "+" : ""}
                  {s}%
                </button>
              ))}
              <button
                onClick={() => setIndexInput(String(Math.round((target.index ?? 0) * 100) / 100))}
                style={{ marginLeft: "auto", padding: "4px 8px", borderRadius: 7, border: "1px solid #e5e7eb", background: "#fff", fontSize: 12, cursor: "pointer" }}
              >
                현재 지수
              </button>
            </div>
          </div>

          {/* 결과 */}
          {err && <div style={{ ...card, color: "#dc2626", fontSize: 13 }}>{err}</div>}
          {res?.result && (
            <div style={card}>
              <div style={{ fontSize: 12, color: "#6b7280", marginBottom: 6 }}>
                {res.daysUsed === 0 ? "지금" : `${res.daysUsed}일 후`} · 지수 {won(res.result.index)}
                {res.result.atExpiry ? " (만기)" : ""}
              </div>
              <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                <div style={{ fontSize: 30, fontWeight: 800, color: color(res.result.chg), fontVariantNumeric: "tabular-nums" }}>{won(res.result.price)}</div>
                <div style={{ fontSize: 13, color: color(res.result.chg), fontWeight: 600 }}>
                  {res.result.chg > 0 ? "▲" : res.result.chg < 0 ? "▼" : ""}
                  {won(Math.abs(res.result.chg))} ({pct(res.result.chgPct)})
                </div>
              </div>
              {loading && <span style={{ fontSize: 11, color: "#9ca3af" }}>계산 중…</span>}

              <div style={{ marginTop: 10, fontSize: 12, color: "#6b7280", borderTop: "1px solid #f3f4f6", paddingTop: 9, lineHeight: 1.8 }}>
                <div>
                  {res.moneyness?.label}
                  {res.model?.delta !== undefined && res.model.delta !== null && (
                    <>
                      {" · "}지수 1p당 <b style={{ color: "#111827" }}>{won(res.model.delta)}</b>
                    </>
                  )}
                  {res.model?.theta !== undefined && res.model.theta !== null && res.model.theta !== 0 && (
                    <>
                      {" · "}하루 <b style={{ color: "#111827" }}>{won(res.model.theta)}</b>
                    </>
                  )}
                </div>
                <div>
                  최근 3개월 실측 <b style={{ color: "#111827" }}>{(res.model?.samples ?? 0).toLocaleString("ko-KR")}</b>건으로 만든 변동성 표면
                  {res.model?.iv !== null && res.model?.iv !== undefined ? ` · 이 종목 변동성 ${res.model.iv}%` : ""}
                </div>
                {res.atExpiryPrice !== undefined && res.daysUsed !== target.daysLeft && (
                  <div>
                    만기(D-{target.daysLeft})에 그 지수라면 <b style={{ color: "#111827" }}>{won(res.atExpiryPrice)}</b>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* 시나리오 격자 */}
          {res?.grid && (
            <div style={{ ...card, padding: 10, overflowX: "auto" }}>
              <div style={{ fontSize: 12, color: "#6b7280", marginBottom: 6 }}>지수 × 경과일 시나리오 (현재가 {won(res.base?.price)})</div>
              <table style={{ borderCollapse: "collapse", fontSize: 11, fontVariantNumeric: "tabular-nums", width: "100%" }}>
                <thead>
                  <tr>
                    <th style={{ padding: "4px 6px", color: "#9ca3af", fontWeight: 600, textAlign: "left", borderBottom: "1px solid #e5e7eb" }}>지수</th>
                    {res.grid.rows.map((r) => (
                      <th key={r.days} style={{ padding: "4px 6px", color: "#6b7280", fontWeight: 600, textAlign: "right", borderBottom: "1px solid #e5e7eb", whiteSpace: "nowrap" }}>
                        {r.atExpiry ? "만기" : `+${r.days}일`}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {res.grid.moves.map((mv, mi) => (
                    <tr key={mv}>
                      <td style={{ padding: "3px 6px", color: mv === 0 ? "#111827" : "#9ca3af", fontWeight: mv === 0 ? 700 : 400, whiteSpace: "nowrap" }}>
                        {won(res.grid!.moves[mi], 1)}
                        <span style={{ color: "#9ca3af", fontSize: 10 }}> {mv > 0 ? "+" : ""}{Math.round(mv * 100)}%</span>
                      </td>
                      {res.grid!.rows.map((r) => {
                        const cell = r.cells[mi];
                        return (
                          <td key={r.days} style={{ padding: "3px 6px", textAlign: "right", color: color(cell.chg), borderBottom: "1px solid #f9fafb", whiteSpace: "nowrap" }}>
                            {won(cell.price)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div style={{ fontSize: 11, color: "#9ca3af", lineHeight: 1.6 }}>
            최근 3개월 일봉에서 “등가에서 같은 칸 · 만기까지 비슷한 날” 종목들의 변동성 표면을 만들어 계산합니다.
            지수 변화·시간 감소·볼록성이 함께 반영되고, 현재가에 맞춰 보정합니다.
            {res?.window && ` (표본 ${res.window.from}~${res.window.to}, ${res.window.used.toLocaleString("ko-KR")}건)`}
          </div>
        </>
      )}
    </div>
  );
}
