import { createRoot } from "react-dom/client";
import Root from "./Root";

console.log("main.tsx 로드됨");
createRoot(document.getElementById("root")!).render(<Root />);
