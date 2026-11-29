import { useEffect, useState } from "react";

/**
 * 수집 현황
 *  - 5년 일괄 수집: 시작/중지, 연·월별 완료 표시, 진행 상황
 *  - 매일 자동 수집: 다음 실행 예정, 최근 실행 결과
 */

type MonthStatus = "pending" | "running" | "done" | "nodata" | "partial" | "warn"; // warn: 완료지만 만기일 검증 경고
interface MonthRow {
  ym: string;
  status: MonthStatus;
  strikes: number;
  series_done: number;
  rows: number;
  started_at: number | null;
  finished_at: number | null;
  note: string | null;
}
interface Backfill {
  state: "idle" | "running" | "paused" | "done";
  enabled: boolean;
  years: number;
  current: string;
  total: number;
  completed: number;
  partial: number;
  etaMs: number | null;
  index: { code: string; count: number; from: string | null; to: string | null };
  errors: string[];
  notes: string[];
  warnings: string[];
  months: MonthRow[];
}
interface Run {
  date: string;
  status: "ok" | "holiday" | "catchup";
  rows: number;
  months: string | null;
  note: string | null;
}
interface Daily {
  enabled: boolean;
  at: string;
  running: boolean;
  kind: string;
  current: string;
  lastError: string;
  nextRunAt: number | null;
  missed: string[];
  runs: Run[];
  canRunNow: boolean;
}

const card: React.CSSProperties = { border: "1px solid #e5e7eb", borderRadius: 12, padding: 18, marginBottom: 18, background: "#fff" };
const h2: React.CSSProperties = { margin: "0 0 12px", fontSize: 16 };
const btn = (primary: boolean, disabled: boolean): React.CSSProperties => ({
  padding: "7px 14px",
  borderRadius: 8,
  border: "1px solid " + (primary ? "#111827" : "#d1d5db"),
  background: primary ? "#111827" : "#fff",
  color: primary ? "#fff" : "#111827",
  cursor: disabled ? "default" : "pointer",
  opacity: disabled ? 0.4 : 1,
});

const STATE_LABEL: Record<Backfill["state"], string> = { idle: "대기", running: "수집 중", paused: "일시정지", done: "완료" };
const RUN_LABEL: Record<Run["status"], string> = { ok: "수집 완료", holiday: "휴장일", catchup: "누락 보충" };
const CHIP: Record<MonthStatus, { bg: string; fg: string; mark: string; label: string }> = {
  done: { bg: "#dcfce7", fg: "#166534", mark: "✓", label: "완료" },
  running: { bg: "#dbeafe", fg: "#1d4ed8", mark: "…", label: "수집 중" },
  partial: { bg: "#fef3c7", fg: "#92400e", mark: "!", label: "일부 오류" },
  warn: { bg: "#ffedd5", fg: "#9a3412", mark: "⚠", label: "확인 필요" },
  nodata: { bg: "#f3f4f6", fg: "#9ca3af", mark: "–", label: "데이터 없음" },
  pending: { bg: "#fff", fg: "#9ca3af", mark: "", label: "대기" },
};

const fmtYmd = (s: string) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
const fmtMs = (ms: number) => new Date(ms).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false });
const fmtEta = (ms: number) => {
  const m = Math.round(ms / 60000);
  return m >= 60 ? `약 ${Math.floor(m / 60)}시간 ${m % 60}분` : `약 ${Math.max(1, m)}분`;
};
const monthText = (ym: string) => `${ym.slice(0, 4)}년 ${Number(ym.slice(4))}월`;

async function api<T>(url: string, method = "GET"): Promise<T> {
  const r = await fetch(url, { method });
  const j = await r.json().catch(() => ({}));
  if (!r.ok && r.status !== 409 && r.status !== 202) throw new Error((j as { error?: string }).error ?? `요청 실패 (${r.status})`);
  return j as T;
}

export default function CollectStatus() {
  const [bf, setBf] = useState<Backfill | null>(null);
  const [daily, setDaily] = useState<Daily | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [tick, setTick] = useState(0);
  const busy = bf?.state === "running" || daily?.running;

  useEffect(() => {
    let stop = false;
    (async () => {
      try {
        const [b, d] = await Promise.all([api<Backfill>("/api/option/backfill/status"), api<Daily>("/api/option/daily/status")]);
        if (stop) return;
        setBf(b);
        setDaily(d);
        setError("");
      } catch (e) {
        if (!stop) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    const id = setTimeout(() => setTick((n) => n + 1), busy ? 3000 : 10000);
    return () => {
      stop = true;
      clearTimeout(id);
    };
  }, [tick, busy]);

  const act = async (url: string) => {
    try {
      const r = await api<{ ok?: boolean; reason?: string; error?: string }>(url, "POST");
      setMsg(r.reason ?? r.error ?? "");
      setTick((n) => n + 1);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    }
  };

  if (!bf || !daily) return <div style={{ padding: 24, color: "#6b7280" }}>{error || "불러오는 중…"}</div>;

  const byYear = new Map<string, MonthRow[]>();
  for (const m of bf.months) {
    const y = m.ym.slice(0, 4);
    byYear.set(y, [...(byYear.get(y) ?? []), m]);
  }
  const years = [...byYear.keys()].sort().reverse();
  const pct = bf.total ? Math.round((bf.completed / bf.total) * 100) : 0;
  const recent = bf.months
    .filter((m) => m.finished_at && (m.status === "done" || m.status === "partial"))
    .sort((a, b) => (b.finished_at ?? 0) - (a.finished_at ?? 0))
    .slice(0, 3);
  const running = bf.months.find((m) => m.status === "running");

  return (
    <div style={{ padding: 24, maxWidth: 980 }}>
      {/* ───── 5년 일괄 수집 ───── */}
      <div style={card}>
        <h2 style={h2}>
          지난 {bf.years}년 옵션 월물 일괄 수집{" "}
          <span style={{ fontSize: 12, fontWeight: 600, padding: "2px 8px", borderRadius: 999, background: bf.state === "running" ? "#dbeafe" : bf.state === "done" ? "#dcfce7" : "#f3f4f6", color: "#374151" }}>{STATE_LABEL[bf.state]}</span>
        </h2>

        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 12 }}>
          <button style={btn(true, bf.state === "running" || !bf.enabled)} disabled={bf.state === "running" || !bf.enabled} onClick={() => void act("/api/option/backfill/start")}>
            {bf.total === 0 ? `${bf.years}년 수집 시작` : bf.state === "done" && bf.partial === 0 ? "다시 확인" : "이어서 수집"}
          </button>
          <button style={btn(false, bf.state !== "running")} disabled={bf.state !== "running"} onClick={() => void act("/api/option/backfill/stop")}>
            중지
          </button>
          <span style={{ fontSize: 13, color: "#6b7280" }}>
            호출 사이에 쉬면서 천천히 모읍니다. 서버가 재시작돼도 이어서 진행합니다.
            {!bf.enabled && " (LS_APPKEY/LS_APPSECRET 미설정)"}
          </span>
        </div>

        <div style={{ height: 10, borderRadius: 999, background: "#f3f4f6", overflow: "hidden" }}>
          <div style={{ width: `${pct}%`, height: "100%", background: "#16a34a", transition: "width .4s" }} />
        </div>
        <div style={{ fontSize: 13, color: "#374151", margin: "6px 0 14px" }}>
          {bf.completed} / {bf.total}개월 완료 ({pct}%)
          {bf.etaMs !== null && ` · 남은 시간 ${fmtEta(bf.etaMs)}`}
          {bf.partial > 0 && ` · 일부 오류 ${bf.partial}개월(‘이어서 수집’으로 재시도)`}
        </div>

        {bf.state === "running" && (
          <div style={{ fontSize: 13, color: "#1d4ed8", marginBottom: 10 }}>
            지금: {bf.current || "준비 중"}
            {running && ` · 지금까지 행사가 ${running.strikes}개`}
          </div>
        )}

        {recent.length > 0 && (
          <div style={{ fontSize: 13, color: "#166534", marginBottom: 12 }}>
            {recent.map((m) => (
              <div key={m.ym}>
                ✓ {monthText(m.ym)} {m.status === "done" ? "완료" : "일부 완료"} — 행사가 {m.strikes}개 · {m.rows.toLocaleString("ko-KR")}행
              </div>
            ))}
          </div>
        )}

        {/* 연/월 완료 표시 */}
        {years.map((y) => (
          <div key={y} style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
            <div style={{ width: 58, fontWeight: 700, fontSize: 13 }}>{y}년</div>
            {Array.from({ length: 12 }, (_, i) => {
              const ym = `${y}${String(i + 1).padStart(2, "0")}`;
              const m = byYear.get(y)?.find((x) => x.ym === ym);
              if (!m) return <div key={ym} style={{ width: 62, height: 30 }} />;
              const view: MonthStatus = m.status === "done" && m.note?.startsWith("경고") ? "warn" : m.status;
              const c = CHIP[view];
              const tip = `${monthText(ym)} ${c.label}${m.strikes ? ` · 행사가 ${m.strikes}개 · ${m.rows.toLocaleString("ko-KR")}행` : ""}${m.note ? ` · ${m.note}` : ""}`;
              return (
                <div
                  key={ym}
                  title={tip}
                  style={{ width: 62, height: 30, borderRadius: 8, background: c.bg, color: c.fg, border: m.status === "pending" ? "1px dashed #d1d5db" : "1px solid transparent", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, fontWeight: 600 }}
                >
                  {i + 1}월 {c.mark}
                </div>
              );
            })}
          </div>
        ))}
        <div style={{ fontSize: 11, color: "#9ca3af", marginTop: 8 }}>✓ 완료 · … 수집 중 · ! 일부 오류 · ⚠ 만기일 검증 경고 · – 데이터 없음(LS에 없거나 상장 전) · 점선 대기. 칸에 마우스를 올리면 상세가 보입니다.</div>

        <div style={{ fontSize: 12, color: "#6b7280", marginTop: 10 }}>
          KOSPI200 지수(업종코드 {bf.index.code}): {bf.index.count.toLocaleString("ko-KR")}일
          {bf.index.from && bf.index.to ? ` (${fmtYmd(bf.index.from)} ~ ${fmtYmd(bf.index.to)})` : " — 수집 시작 시 함께 받습니다"}
        </div>
        {bf.warnings.length > 0 && (
          <div style={{ fontSize: 12, color: "#9a3412", background: "#fff7ed", border: "1px solid #fed7aa", borderRadius: 8, padding: "8px 10px", marginTop: 8 }}>
            {bf.warnings.map((w, i) => (
              <div key={i}>⚠ {w}</div>
            ))}
          </div>
        )}
        {bf.notes.length > 0 && <div style={{ fontSize: 12, color: "#9ca3af", marginTop: 4 }}>LS 빈 응답 메시지: {bf.notes.join(" / ")}</div>}
        {bf.errors.length > 0 && (
          <div style={{ fontSize: 12, color: "#dc2626", marginTop: 6 }}>
            {bf.errors.map((e, i) => (
              <div key={i}>{e}</div>
            ))}
          </div>
        )}
      </div>

      {/* ───── 매일 자동 수집 ───── */}
      <div style={card}>
        <h2 style={h2}>
          매일 자동 수집 <span style={{ fontSize: 13, fontWeight: 500, color: "#6b7280" }}>(평일 {daily.at}, 장 마감 후 그날 종가)</span>
        </h2>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 10 }}>
          <span style={{ fontSize: 13 }}>
            {daily.running ? `실행 중 (${daily.kind === "catchup" ? "누락 보충" : "오늘 수집"}${daily.current ? ` · ${daily.current}` : ""})` : daily.nextRunAt ? `다음 실행: ${fmtMs(daily.nextRunAt)}` : "예정 없음"}
          </span>
          <button style={btn(false, !daily.canRunNow)} disabled={!daily.canRunNow} onClick={() => void act("/api/option/daily/run")} title="장 마감 후(15:50) ~ 다음날 08:00 사이에만 실행할 수 있습니다">
            지금 실행
          </button>
        </div>
        {daily.missed.length > 0 && <div style={{ fontSize: 12, color: "#92400e", marginBottom: 8 }}>누락일 {daily.missed.map(fmtYmd).join(", ")} — 자동으로 보충합니다.</div>}
        {daily.lastError && <div style={{ fontSize: 12, color: "#dc2626", marginBottom: 8 }}>최근 오류: {daily.lastError}</div>}
        {daily.runs.length === 0 ? (
          <div style={{ fontSize: 13, color: "#9ca3af" }}>아직 실행 기록이 없습니다.</div>
        ) : (
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <tbody>
              {daily.runs.map((r) => (
                <tr key={r.date} style={{ borderTop: "1px solid #f3f4f6" }}>
                  <td style={{ padding: "6px 8px" }}>{fmtYmd(r.date)}</td>
                  <td style={{ padding: "6px 8px", color: r.status === "ok" ? "#166534" : "#6b7280" }}>{RUN_LABEL[r.status]}</td>
                  <td style={{ padding: "6px 8px", textAlign: "right", color: "#6b7280" }}>{r.rows ? `${r.rows.toLocaleString("ko-KR")}행` : "-"}</td>
                  <td style={{ padding: "6px 8px", color: "#9ca3af", fontSize: 12 }}>{r.months ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {(msg || error) && <div style={{ fontSize: 13, color: "#dc2626" }}>{msg || error}</div>}
    </div>
  );
}
