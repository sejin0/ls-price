import { useState } from "react";
import StockTable from "./StockTable";
import OptionBoard from "./OptionBoard";
import CollectStatus from "./CollectStatus";

type Tab = "quotes" | "board" | "collect";
const TABS: { id: Tab; label: string }[] = [
  { id: "quotes", label: "시세" },
  { id: "board", label: "옵션 월물표" },
  { id: "collect", label: "수집 현황" },
];

export default function Root() {
  const [tab, setTab] = useState<Tab>("quotes");
  return (
    <div>
      <div style={{ display: "flex", gap: 4, padding: "12px 24px 0", borderBottom: "1px solid #e5e7eb" }}>
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            style={{
              padding: "8px 16px",
              border: "none",
              borderBottom: "2px solid " + (tab === t.id ? "#111827" : "transparent"),
              background: "transparent",
              fontWeight: tab === t.id ? 700 : 500,
              color: tab === t.id ? "#111827" : "#6b7280",
              cursor: "pointer",
            }}
          >
            {t.label}
          </button>
        ))}
      </div>
      {/* 시세 탭은 숨기기만 해서 WebSocket/가격 알림이 탭을 옮겨도 유지되게 함 */}
      <div style={{ display: tab === "quotes" ? "block" : "none" }}>
        <StockTable />
      </div>
      {tab === "board" && <OptionBoard />}
      {tab === "collect" && <CollectStatus />}
    </div>
  );
}
