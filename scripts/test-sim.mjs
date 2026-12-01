// 시뮬레이터 엔진 검증: 블랙-숄즈로 "진짜 가격" 을 만든 합성 시장에서
// sim.predict 가 실제 변화를 얼마나 잘 맞히는지 확인합니다.
//   node scripts/test-sim.mjs
import { createSim, expiryInfo } from "../server/option/sim.js";
import { secondThursday } from "../server/option/util.js";

const DAY = 86400000;
const toMs = (d) => Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8));
const fmt = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");

const ncdf = (x) => {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
};
const bs = (cp, S, K, T, vol, r = 0.03) => {
  if (T <= 0) return Math.max(0, cp === "C" ? S - K : K - S);
  const vt = vol * Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + (vol * vol) / 2) * T) / vt;
  const d2 = d1 - vt;
  const disc = Math.exp(-r * T);
  return cp === "C" ? S * ncdf(d1) - K * disc * ncdf(d2) : K * disc * ncdf(-d2) - S * ncdf(-d1);
};

// ── 합성 시장: 6개월, 지수는 완만한 추세 + 사인파, 변동성 18% ──
const N = 130; // 거래일
const dates = [];
for (let ms = toMs("20260601"), i = 0; dates.length < N; ms += DAY) {
  const w = new Date(ms).getUTCDay();
  if (w !== 0 && w !== 6) dates.push(fmt(ms));
}
const index = new Map(dates.map((d, i) => [d, Math.round((420 + i * 0.45 + 12 * Math.sin(i / 9)) * 100) / 100]));
const VOL = 0.18;

// 월물: 각 날짜가 속한 월 ~ 다음 2개월
const ymOf = (d) => d.slice(0, 6);
const addM = (ym, n) => {
  const t = +ym.slice(0, 4) * 12 + (+ym.slice(4) - 1) + n;
  return `${Math.floor(t / 12)}${String((t % 12) + 1).padStart(2, "0")}`;
};
const months = [...new Set(dates.map((d) => ymOf(d)))];
const allYm = [...new Set(months.flatMap((m) => [m, addM(m, 1), addM(m, 2)]))].sort();

const daily = []; // {ym, cp, strike, date, close}
const strikesByYm = new Map();
for (const d of dates) {
  const S = index.get(d);
  for (const ym of allYm) {
    const exp = secondThursday(ym);
    const T = (toMs(exp) - toMs(d)) / DAY / 365;
    if (T <= 0) continue;
    const atm = Math.round(S / 2.5) * 2.5;
    const ks = strikesByYm.get(ym) ?? new Set();
    for (let k = atm - 40; k <= atm + 40; k += 2.5) {
      if (k <= 0) continue;
      ks.add(Math.round(k * 100) / 100);
      for (const cp of ["C", "P"]) {
        const p = bs(cp, S, k, T, VOL);
        daily.push({ ym, cp, strike: Math.round(k * 100) / 100, date: d, close: Math.max(0.01, Math.round(p * 100) / 100) });
      }
    }
    strikesByYm.set(ym, ks);
  }
}

// ── 가짜 store ──
const idxRows = [...index].map(([date, close]) => ({ date, close })).sort((a, b) => (a.date < b.date ? -1 : 1));
const store = {
  maxDailyDate: () => dates[dates.length - 1],
  indexBetween: (a, b) => idxRows.filter((r) => r.date >= a && r.date <= b),
  indexOnOrBefore: (d) => idxRows.filter((r) => r.date <= d).pop() ?? null,
  indexLatest: () => idxRows[idxRows.length - 1],
  rowsForWindow: (a, b) => daily.filter((r) => r.date >= a && r.date <= b),
  strikesOf: (ym) => [...(strikesByYm.get(ym) ?? [])].sort((x, y) => x - y),
  getMeta: () => "2.5",
  lastDateOfMonth: (ym) => daily.filter((r) => r.ym === ym).map((r) => r.date).sort().pop() ?? null,
  cellOn: (ym, cp, strike, date) => {
    const r = daily.find((x) => x.ym === ym && x.cp === cp && x.strike === strike && x.date === date);
    return r ? { close: r.close, volume: 10 } : null;
  },
};

const sim = createSim({ store });
console.log("표본:", sim.info());

// ── 검증: 어떤 날짜 D 의 종목을 D 로 잡고, h일 뒤 지수가 실제로 그 값일 때의 "진짜 가격" 과 비교 ──
const base = dates[dates.length - 30];
const ym = addM(ymOf(base), 1); // 아직 만기 전인 월물
const S0 = index.get(base);
let errSum = 0, errN = 0, worst = 0;
const lines = [];
for (const cp of ["C", "P"]) {
  for (const off of [-8, -4, 0, 4, 8, 12, 20]) {
    const strike = Math.round((Math.round(S0 / 2.5) * 2.5 + off * 2.5) * 100) / 100;
    const p0 = store.cellOn(ym, cp, strike, base)?.close;
    if (!p0) continue;
    for (const h of [3, 5, 10]) {
      const d2 = dates[dates.indexOf(base) + h];
      if (!d2) continue;
      const S1 = index.get(d2);
      const T0 = (toMs(secondThursday(ym)) - toMs(base)) / DAY / 365;
      const T1 = (toMs(secondThursday(ym)) - toMs(d2)) / DAY / 365;
      const truth = Math.max(0.01, Math.round(bs(cp, S1, strike, T1, VOL) * 100) / 100);
      const r = sim.predict({ ym, cp, strike, price: p0, index: S0, target: S1, days: h, asof: base });
      if (!r.ok) {
        console.log("FAIL", cp, strike, h, r.error);
        continue;
      }
      const err = r.result.price - truth;
      const rel = Math.abs(err) / Math.max(truth, 0.05);
      errSum += rel;
      errN++;
      worst = Math.max(worst, rel);
      lines.push(
        `${cp} K=${String(strike).padEnd(7)} +${String(h).padStart(2)}일  지수 ${String(S0).padEnd(7)}→${String(S1).padEnd(7)}` +
          `  현재 ${String(p0).padEnd(6)}  예측 ${String(r.result.price).padEnd(6)}  실제 ${String(truth).padEnd(6)}` +
          `  오차 ${(err >= 0 ? "+" : "") + err.toFixed(2)} (${(rel * 100).toFixed(1)}%)  [${r.model.method} iv=${r.model.iv}% delta=${r.model.delta}]`,
      );
    }
  }
}
console.log(lines.join("\n"));
console.log(`\n평균 상대오차 ${((errSum / errN) * 100).toFixed(2)}% (표본 ${errN}), 최악 ${(worst * 100).toFixed(1)}%`);

// 만기 도달 규칙 확인
const expCheck = expiryInfo(store, ym, base);
const rExp = sim.predict({ ym, cp: "C", strike: 460, price: 5, index: 450, target: 480, days: 999, asof: base });
console.log(`만기(${expCheck.date}) 도달: 예측 ${rExp.result?.price} (내재가치 480-460=20, atExpiry=${rExp.result?.atExpiry})`);

// 만기 지난 월물 거부
const oldYm = months[0];
console.log("만기 지난 월물:", sim.predict({ ym: oldYm, cp: "C", strike: 450, price: 1, index: 450, target: 460, days: 3 })?.error ?? "거부 안 됨(문제!)");
