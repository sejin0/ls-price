// 시간/날짜 유틸 (모두 한국시간 KST 기준, 서머타임 없음)
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const KST_MS = 9 * 3600 * 1000;
export const DAY_MS = 24 * 3600 * 1000;
// 테스트에서 시각을 고정하려면 FAKE_NOW_MS 를 설정 (운영에서는 사용 안 함)
export const nowMs = () => (process.env.FAKE_NOW_MS ? Number(process.env.FAKE_NOW_MS) : Date.now());

const pad = (n) => String(n).padStart(2, "0");
export const ymdKst = (ms) => {
  const d = new Date(ms + KST_MS);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
};
export const minutesKst = (ms) => {
  const d = new Date(ms + KST_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
export const ymdToUtc = (ymd) => Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8));
export const addDays = (ymd, n) => {
  const d = new Date(ymdToUtc(ymd) + n * DAY_MS);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
};
export const isWeekday = (ymd) => {
  const w = new Date(ymdToUtc(ymd)).getUTCDay();
  return w !== 0 && w !== 6;
};
export const addMonths = (ym, n) => {
  const t = Number(ym.slice(0, 4)) * 12 + (Number(ym.slice(4)) - 1) + n;
  return `${Math.floor(t / 12)}${pad((t % 12) + 1)}`;
};
export const ymLabel = (ym) => `${ym.slice(0, 4)}년 ${Number(ym.slice(4))}월`;

// 지금 시각이 속한 "장 세션 날짜". 15:50~익일 08:00 사이에만 t2301 값이 '그날 종가'로 유효합니다.
export function sessionInfo(ms) {
  const minutes = minutesKst(ms);
  const allowed = minutes >= 15 * 60 + 50 || minutes < 8 * 60;
  const date = minutes < 8 * 60 ? ymdKst(ms - DAY_MS) : ymdKst(ms);
  return { date, minutes, allowed };
}

// 정규 수집 시각(dailyMin)이 이미 지난 가장 최근 평일
export function lastExpectedSession(ms, dailyMin) {
  let d = minutesKst(ms) >= dailyMin ? ymdKst(ms) : addDays(ymdKst(ms), -1);
  while (!isWeekday(d)) d = addDays(d, -1);
  return d;
}

// 다음 정규 수집 예정 시각(epoch ms)
export function nextRunAt(ms, dailyMin) {
  let d = ymdKst(ms);
  for (let i = 0; i < 9; i++) {
    if (isWeekday(d)) {
      const t = ymdToUtc(d) - KST_MS + dailyMin * 60000;
      if (t > ms) return t;
    }
    d = addDays(d, 1);
  }
  return null;
}

// 그 달의 둘째 목요일(YYYYMMDD) — 코스피200 옵션 최종거래일의 기준일
export function secondThursday(ym) {
  const y = Number(ym.slice(0, 4));
  const m = Number(ym.slice(4)) - 1;
  let n = 0;
  for (let d = 1; d <= 14; d++) {
    const dt = new Date(Date.UTC(y, m, d));
    if (dt.getUTCDay() === 4 && ++n === 2) return `${y}${pad(m + 1)}${pad(d)}`;
  }
  return `${y}${pad(m + 1)}14`;
}
