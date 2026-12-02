// KOSPI200 옵션 행사가 격자 규칙
//
// 실제 KRX 규칙: 행사가 **간격**은 그 월물의 기초자산(KOSPI200) 수준이 결정합니다.
//   지수 200 미만 → 2.5p
//   지수 200~500  → 5p
//   지수 500 이상 → 10p
// 간격은 한 월물 안에서 균일합니다(행사가마다 달라지지 않음).
//
// 이 파일은 "실제 시장이 어떤 행사가를 상장하는가"의 정답을 만드는 데 씁니다.
//   · server/mock-ls.mjs      → 가짜 시장을 이 규칙으로 생성
//   · scripts/verify-strikes.mjs → 수집 결과가 이 규칙과 일치하는지(누락 0) 대조
//
// 수집기(backfill.js)는 이 파일에 의존하지 않습니다 — 간격을 모른 채 2.5 로 전부
// 훑기 때문에, 간격이 2.5든 5든 10이든 누락이 없습니다.

const r2 = (v) => Math.round(v * 100) / 100;

/** 그 지수 수준에서 쓰이는 행사가 간격 */
export function intervalAt(level) {
  const v = Math.abs(level);
  if (v < 200) return 2.5;
  if (v < 500) return 5;
  return 10;
}

/** k 가 그 월물의 간격에 정확히 맞는 행사가인가 */
export function isValidStrike(k, level) {
  const g = intervalAt(level);
  const n = k / g;
  return Math.abs(n - Math.round(n)) < 1e-9;
}

/**
 * 중심(지수) 주변으로 상장되는 행사가 체인.
 * 간격은 중심 수준으로 결정되고, 범위는 lowerMul ~ upperMul 배.
 */
export function chainAround(center, { lowerMul = 0.45, upperMul = 1.6 } = {}) {
  const g = intervalAt(center);
  const lo = Math.max(g, Math.floor((center * lowerMul) / g) * g);
  const hi = Math.ceil((center * upperMul) / g) * g;
  const out = [];
  for (let k = lo; k <= hi + 1e-9; k = r2(k + g)) out.push(r2(k));
  return out;
}

/** 행사가 배열의 간격 분포 (누락 진단용) */
export function gapHistogram(strikes) {
  const sorted = [...strikes].sort((a, b) => a - b);
  const hist = new Map();
  for (let i = 1; i < sorted.length; i++) {
    const g = Math.round((sorted[i] - sorted[i - 1]) * 1000) / 1000;
    hist.set(g, (hist.get(g) ?? 0) + 1);
  }
  return [...hist.entries()].sort((a, b) => a[0] - b[0]).map(([gap, count]) => ({ gap, count }));
}

/**
 * 두 행사가 집합을 비교합니다.
 *  - missing: 실제로 상장됐는데 수집되지 않은 것 (0 이어야 함)
 *  - extra  : 수집됐는데 실제 상장 목록에 없는 것 (있으면 격자 해석 오류)
 */
export function compare(expected, actual) {
  const e = new Set(expected.map(r2));
  const a = new Set(actual.map(r2));
  const missing = [...e].filter((k) => !a.has(k)).sort((x, y) => x - y);
  const extra = [...a].filter((k) => !e.has(k)).sort((x, y) => x - y);
  return { expected: e.size, actual: a.size, missing, extra };
}
