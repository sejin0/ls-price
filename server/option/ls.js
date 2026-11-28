// LS REST 호출기: 호출 간격을 유지(초당 1건 제한 TR 대비)하고, 일시 오류는 재시도합니다.
import { sleep } from "./util.js";

export function createLs({ getToken, lsBase }) {
  const MIN_INTERVAL_MS = Number(process.env.LS_HISTORY_INTERVAL_MS || 1100);
  const RETRY_BASE_MS = Number(process.env.LS_RETRY_BASE_MS || 5000); // 5s, 15s, 45s
  const MAX_RETRY = 3;

  let chain = Promise.resolve();
  let lastAt = 0;
  const limited = (fn) => {
    const run = chain.then(async () => {
      const wait = lastAt + MIN_INTERVAL_MS - Date.now();
      if (wait > 0) await sleep(wait);
      try {
        return await fn();
      } finally {
        lastAt = Date.now();
      }
    });
    chain = run.catch(() => {});
    return run;
  };

  const retryable = (msg) => Object.assign(new Error(msg), { retryable: true });

  async function once(path, trCd, body, { cont, contKey }) {
    return limited(async () => {
      const token = await getToken();
      let r;
      try {
        r = await fetch(`${lsBase}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json; charset=utf-8",
            authorization: `Bearer ${token}`,
            tr_cd: trCd,
            tr_cont: cont,
            tr_cont_key: contKey,
          },
          body: JSON.stringify(body),
        });
      } catch (e) {
        throw retryable(`${trCd} 네트워크 오류: ${e instanceof Error ? e.message : e}`);
      }
      const text = await r.text();
      if (r.status === 401) {
        await getToken({ force: true }).catch(() => {});
        throw retryable(`${trCd} HTTP 401 (토큰 재발급 후 재시도)`);
      }
      if (r.status === 429 || r.status >= 500) throw retryable(`${trCd} HTTP ${r.status}`);
      if (!r.ok) throw new Error(`${trCd} HTTP ${r.status}: ${text.slice(0, 200)}`);
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`${trCd} 응답을 해석할 수 없습니다: ${text.slice(0, 200)}`);
      }
      return { json, trCont: r.headers.get("tr_cont"), trContKey: r.headers.get("tr_cont_key") ?? "" };
    });
  }

  async function post(path, trCd, body, { cont = "N", contKey = "" } = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await once(path, trCd, body, { cont, contKey });
      } catch (e) {
        if (!e.retryable || attempt >= MAX_RETRY) throw e;
        await sleep(RETRY_BASE_MS * 3 ** attempt); // 큐를 점유하지 않고 쉬었다가 재시도
      }
    }
  }

  return { post };
}
