// 시뮬레이터 튜닝/검증: 합성 시장(블랙-숄즈, IV 18% 고정)에서
// 여러 (행사가, 경과일) 조합의 예측 오차를 재고 앵커 방식을 비교합니다.
//   node scripts/tune-sim.mjs
import { createSim } from "../server/option/sim.js";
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

const dates = [];
for (let ms = toMs("20260601"); dates.length < 130; ms += DAY) {
  const w = new Date(ms).getUTCDay();
  if (w !== 0 && w !== 6) dates.push(fmt(ms));
}
const index = new Map(dates.map((d, i) => [d, Math.round((420 + i * 0.45 + 12 * Math.sin(i / 9)) * 100) / 100]));
const VOL = 0.18;
const ymOf = (d) => d.slice(0, 6);
const addM = (ym, n) => {
  const t = +ym.slice(0, 4) * 12 + (+ym.slice(4) - 1) + n;
  return `${Math.floor(t / 12)}${String((t % 12) + 1).padStart(2, "0")}`;
};
const allYm = [...new Set([...new Set(dates.map(ymOf))].flatMap((m) => [m, addM(m, 1), addM(m, 2)]))].sort();

const daily = [];
const strikesByYm = new Map();
for (const d of dates) {
  const S = index.get(d);
  for (const ym of allYm) {
    const T = (toMs(secondThursday(ym)) - toMs(d)) / DAY / 365;
    if (T <= 0) continue;
    const atm = Math.round(S / 2.5) * 2.5;
    const ks = strikesByYm.get(ym) ?? new Set();
    for (let k = atm - 40; k <= atm + 40; k += 2.5) {
      if (k <= 0) continue;
      const K = Math.round(k * 100) / 100;
      ks.add(K);
      for (const cp of ["C", "P"]) daily.push({ ym, cp, strike: K, date: d, close: Math.max(0.01, Math.round(bs(cp, S, K, T, VOL) * 100) / 100) });
    }
    strikesByYm.set(ym, ks);
  }
}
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
const bases = [dates[95], dates[100], dates[105]];
const results = [];
for (const base of bases) {
  const S0 = index.get(base);
  for (const monthsAhead of [0, 1, 2]) {
    const ym = addM(ymOf(base), monthsAhead);
    const exp = secondThursday(ym);
    const T0 = (toMs(exp) - toMs(base)) / DAY / 365;
    if (T0 <= 0) continue;
    for (const cp of ["C", "P"]) {
      for (let off = -16; off <= 16; off += 4) {
        const strike = Math.round((Math.round(S0 / 2.5) * 2.5 + off * 2.5) * 100) / 100;
        const p0 = store.cellOn(ym, cp, strike, base)?.close;
        if (!p0) continue;
        for (const mv of [-0.03, -0.01, 0, 0.01, 0.03]) {
          for (const h of [1, 3, 5]) {
            const i2 = dates.indexOf(base) + h;
            if (i2 >= dates.length) continue;
            const S1 = Math.round(S0 * (1 + mv) * 100) / 100;
            const T1 = (toMs(exp) - toMs(dates[i2])) / DAY / 365;
            const truth = Math.max(0.01, Math.round(bs(cp, S1, strike, T1, VOL) * 100) / 100);
            const r = sim.predict({ ym, cp, strike, price: p0, index: S0, target: S1, days: h, asof: base });
            if (!r.ok) continue;
            results.push({ truth, pred: r.result.price, p0, err: r.result.price - truth, cp, h, mv, off, T0 });
          }
        }
      }
    }
  }
}

const abs = results.map((r) => Math.abs(r.err));
const rel = results.map((r) => Math.abs(r.err) / Math.max(r.truth, 0.1));
const big = results.filter((r) => Math.abs(r.err) > 0.5);
const pct = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length * 0.9)];
console.log(`표본 ${results.length}`);
console.log(`절대오차  평균 ${(abs.reduce((a, b) => a + b, 0) / abs.length).toFixed(3)}  중앙 ${pct(abs).toFixed(3)}  0.5 초과 ${big.length}건 (${((big.length / results.length) * 100).toFixed(1)}%)`);
console.log(`상대오차  평균 ${((rel.reduce((a, b) => a + b, 0) / rel.length) * 100).toFixed(1)}%`);
const byBucket = {};
for (const r of results) {
  const key = r.p0 < 1 ? "<1" : r.p0 < 5 ? "1~5" : r.p0 < 20 ? "5~20" : "20+";
  (byBucket[key] ??= []).push(Math.abs(r.err));
}
for (const [k, v] of Object.entries(byBucket)) console.log(`  현재가 ${k.padEnd(5)} n=${String(v.length).padStart(4)} 평균절대오차 ${(v.reduce((a, b) => a + b, 0) / v.length).toFixed(3)}`);
console.log("\n가장 큰 오차 10건:");
for (const r of [...results].sort((a, b) => Math.abs(b.err) - Math.abs(a.err)).slice(0, 10)) {
  console.log(`  ${r.cp} p0=${r.p0} 예측=${r.pred} 실제=${r.truth} 오차=${r.err.toFixed(2)} h=${r.h} mv=${r.mv} off=${r.off} T0=${r.T0.toFixed(3)}`);
}
