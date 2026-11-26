import { createRoot } from "react-dom/client";
import App from "./StockTable";

console.log("main.tsx 로드됨");
createRoot(document.getElementById("root")!).render(<App />);