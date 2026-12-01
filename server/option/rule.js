// KOSPI200 옵션 행사가 격자 규칙.
//
// 이 파일은 "실제 시장이 어떤 행사가를 상장하는가"를 한 곳에 모아 둡니다.
//  · server/mock-ls.mjs   → 가짜 시장을 이 규칙으로 생성
//  · scripts/verify-strikes.mjs → 수집 결과가 이 규칙과 일치하는지(누락 0) 검증
//
// 실제 거래소 규칙(행사가 수준에 따라 간격이 달라지고, 행사가는 그 간격의 배수)을
// 흉내 냅니다. 수집기는 이 규칙에 의존하지 않습니다 — 2.5 격자를 전부 훑기 때문에
// 규칙을 몰라도 누락이 없습니다. 이 파일은 "검증용 정답"을 만들기 위한 것입니다.

/** 그 행사가 수준에서 허용되는 행사가 간격 */
export function intervalAt(k) {
  const v = Math.abs(k);
  if (v < 300) return 2.5;
  if (v < 500) return 5;
  if (v < 1000) return 2.5; // 500~1000 구간은 2.5 (830 근처에서 2.5 간격이 관측됨)
  if (v < 2000) return 5;
  return 10;
}

const r2 = (v) => Math.round(v * 100) / 100;

/** k 가 그 수준의 간격에 정확히 맞는 행사가인가 */
export function isValidStrike(k) {
  const g = intervalAt(k);
  const n = k / g;
  return Math.abs(n - Math.round(n)) < 1e-9;
}

/**
 * 중심(지수) 주변으로 상장되는 행사가 체인.
 * 간격이 단계별로 달라지는 실제 시장 형태를 만듭니다.
 *  - lowerMul / upperMul: 지수의 몇 배까지 내려가고 올라가는지 (기본 0.45 ~ 1.6)
 */
export function chainAround(center, { lowerMul = 0.45, upperMul = 1.6 } = {}) {
  const step = 2.5; // 최소 격자
  const lo = Math.max(step, Math.floor((center * lowerMul) / step) * step);
  const hi = Math.ceil((center * upperMul) / step) * step;
  const out = [];
  for (let k = lo; k <= hi + 1e-9; k = r2(k + step)) {
    if (isValidStrike(k)) out.push(r2(k));
  }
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
