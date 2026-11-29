import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LS_BASE = process.env.LS_BASE || "https://openapi.ls-sec.co.kr:8080";
const { LS_APPKEY, LS_APPSECRET, BASIC_AUTH_USER, BASIC_AUTH_PASS } = process.env;
const PORT = process.env.PORT || 3001;

// 처리되지 않은 오류로 서버 전체가 내려가지 않게 로그만 남깁니다(수집 작업은 자체적으로 오류를 기록/재시도).
process.on("unhandledRejection", (e) => console.error("[unhandledRejection]", e));
process.on("uncaughtException", (e) => console.error("[uncaughtException]", e));
// 재배포(SIGTERM) 때는 정상 종료(코드 0)로 끝내서 Railway 가 크래시로 표시하지 않게 합니다. 수집 중이던 작업은 다음 시작 때 이어서 진행.
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => process.exit(0));

const app = express();

// 헬스체크용(인증 없음). Railway Settings > Healthcheck Path 를 /healthz 로 두면 Basic 인증과 무관하게 통과합니다.
app.get("/healthz", (_req, res) => res.type("text").send("ok"));

// 1) 접근 보호 (선택): BASIC_AUTH_USER / BASIC_AUTH_PASS 를 설정하면 화면과 토큰 발급에 비밀번호가 걸립니다.
//    /ls/* 는 브라우저가 Bearer 토큰을 직접 실어 보내므로 Basic 인증 대상에서 제외합니다
//    (토큰이 없으면 어차피 LS에서 거부되고, 토큰은 위 인증을 통과해야만 받을 수 있습니다).
if (BASIC_AUTH_USER && BASIC_AUTH_PASS) {
  const expected = "Basic " + Buffer.from(`${BASIC_AUTH_USER}:${BASIC_AUTH_PASS}`).toString("base64");
  app.use((req, res, next) => {
    if (req.path.startsWith("/ls/")) return next();
    if (req.headers.authorization === expected) return next();
    res.set("WWW-Authenticate", 'Basic realm="LS Quotes"').status(401).send("Authentication required");
  });
} else {
  console.warn("[warn] BASIC_AUTH_USER/PASS 미설정: 주소를 아는 누구나 접속해 토큰을 받을 수 있습니다.");
}

// 2) 토큰 발급 (만료 전까지 캐시해서 재사용) — 브라우저용 라우트와 서버 내부(이력 수집)에서 같이 씁니다.
let cached = { token: null, exp: 0 };
async function getToken({ force = false } = {}) {
  if (force || !cached.token || Date.now() > cached.exp - 60_000) {
    const r = await fetch(`${LS_BASE}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        appkey: LS_APPKEY ?? "",
        appsecretkey: LS_APPSECRET ?? "",
        scope: "oob",
      }),
    });
    const j = await r.json();
    if (!j.access_token) {
      const err = new Error("토큰 발급 실패");
      err.detail = j;
      throw err;
    }
    cached = { token: j.access_token, exp: Date.now() + Number(j.expire_in ?? 3600) * 1000 };
  }
  return cached.token;
}
app.get("/api/ls-token", async (_req, res) => {
  try {
    res.json({ access_token: await getToken() });
  } catch (e) {
    if (e.detail) return res.status(502).json({ error: e.message, detail: e.detail });
    res.status(500).json({ error: String(e) });
  }
});

// 3) LS REST 프록시: 브라우저 /ls/xxx → LS 서버 /xxx
app.use("/ls", express.json(), async (req, res) => {
  try {
    const headers = { "content-type": "application/json; charset=utf-8" };
    for (const h of ["authorization", "tr_cd", "tr_cont", "tr_cont_key"]) {
      if (req.headers[h] !== undefined) headers[h] = req.headers[h];
    }
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const r = await fetch(`${LS_BASE}${req.url}`, {
      method: req.method,
      headers,
      body: hasBody ? JSON.stringify(req.body) : undefined,
    });
    res.status(r.status).type("application/json").send(await r.text());
  } catch (e) {
    res.status(502).json({ error: String(e) });
  }
});

// 4) 텔레그램 알림 전송 (봇 토큰은 서버에만 보관, 브라우저에는 노출되지 않음)
app.post("/api/telegram", express.json(), async (req, res) => {
  const { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } = process.env;
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    return res.status(500).json({ error: "서버에 TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID 가 설정되지 않았습니다." });
  }
  const text = String(req.body?.text ?? "").slice(0, 1000);
  if (!text) return res.status(400).json({ error: "text 가 비어 있습니다." });
  try {
    const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text }),
    });
    const j = await r.json();
    if (!j.ok) return res.status(502).json({ error: `텔레그램 오류: ${j.description ?? r.status}` });
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: String(e) });
  }
});

// 5) 옵션 월물표 이력 (SQLite 저장 + 과거 일봉 수집)
// 실패(SQLite 모듈/저장소 문제 등)해도 나머지 화면은 계속 동작하도록 격리합니다.
try {
  const { registerOptionHistory } = await import("./server/option/index.js");
  registerOptionHistory(app, { getToken, lsBase: LS_BASE, enabled: Boolean(LS_APPKEY && LS_APPSECRET) });
} catch (e) {
  console.error("[option] 옵션 이력 기능을 시작하지 못했습니다 (나머지 기능은 정상 동작):", e);
  const reason = e instanceof Error ? e.message : String(e);
  app.use("/api/option", (_req, res) => res.status(503).json({ error: `옵션 이력 기능을 시작하지 못했습니다: ${reason}` }));
}

// 6) Vite 빌드 결과물(정적 파일)
app.use(express.static(path.join(__dirname, "dist")));

app.listen(PORT, "0.0.0.0", () => console.log(`server on :${PORT}`));
