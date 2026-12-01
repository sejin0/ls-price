// 옵션가 시뮬레이터 엔진
//
//  "며칠 후 지수가 얼마면 이 옵션은 얼마가 되나" 를 최근 3개월 실측 일봉으로 계산합니다.
//
//  방법(내재변동성 표면 + 풋-콜 패리티)
//   1) 최근 3개월 일봉의 모든 종목·날짜에서 (로그머니니스 x = ln(행사가/지수), 잔존 달력일 D, 가격) 을 모읍니다.
//   2) IV 는 **외가격(OTM) 쪽에서만** 역산합니다.
//        · 외가격 옵션은 내재가치가 0 이라 IV 가 안정적으로 나옵니다.
//        · 내가격 옵션은 내재가치가 지배해 IV 가 폭주하므로 쓰지 않습니다(패리티로 대체).
//        · 콜(외가격, x>0)과 풋(외가격, x<0)이 격자의 양쪽을 채우고, 같은 x 의 IV 를 공유합니다.
//        · 0.01 하한에 걸린 표본(깊은 외가격·만기 임박)은 시간가치가 없어 제외합니다.
//   3) 예측 시점 (x1, D1) 의 IV 를 격자에서 이웃 평활로 읽고, 현재가로 앵커(모형 오차 상쇄)한 뒤
//      다시 블랙-숄즈로 가격을 냅니다. 내가격이면 외가격 가격을 구해 패리티로 변환합니다.
//      → 지수 민감도(델타)·시간 감소(세타)·볼록성이 모두 자동으로 반영됩니다.
//   4) 만기 도달은 내재가치, 최소 호가 0.01 하한을 적용합니다.

import { addDays, DAY_MS, nowMs, secondThursday, ymdKst, ymdToUtc } from "./util.js";

const WINDOW_MONTHS = Number(process.env.SIM_WINDOW_MONTHS || 3);
const CACHE_MS = 10 * 60 * 1000;
const RATE = Number(process.env.SIM_RATE || 0.03);
const FLOOR = 0.01; // 호가 최소단위
const X_BUCKET = 0.02; // 로그머니니스 격자 폭
const D_BUCKET = 2; // 잔존일 격자 폭(달력일)
const X_LIMIT = 0.9;
const D_LIMIT = 140;
const D_MIN = 1; // 만기 당일 표본은 제외 (0.01 수렴으로 IV 왜곡)
const IV_MIN = 0.03;
const IV_MAX = 3;
const ANCHOR_MIN = 0.25; // 앵커 보정 배율 제한
const ANCHOR_MAX = 4;

const round2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const r4 = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : null);

/**
 * 월물 만기 정보. 둘째 목요일이고, 휴장이면 직전 거래일(지수 일봉의 거래일 목록으로 판단).
 *  - date: 만기일(YYYYMMDD), daysLeft: 오늘부터 만기일까지 달력일, expired: 만기가 지났는지
 */
export function expiryInfo(store, ym, todayYmd) {
  const nominal = secondThursday(ym);
  let date = nominal;
  const cov = store.indexOnOrBefore(nominal);
  if (cov) {
    const gap = (ymdToUtc(nominal) - ymdToUtc(cov.date)) / DAY_MS;
    if (gap >= 0 && gap <= 7) date = cov.date;
  }
  const left = Math.round((ymdToUtc(date) - ymdToUtc(todayYmd)) / DAY_MS);
  return { nominal, date, daysLeft: Math.max(0, left), expired: left < 0 };
}

// ───────── 블랙-숄즈 ─────────
const ncdf = (x) => {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp((-x * x) / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
};

const bs = (cp, S, K, T, vol) => {
  const intr = Math.max(0, cp === "C" ? S - K : K - S);
  if (!(T > 0) || !(vol > 0)) return intr;
  const vt = vol * Math.sqrt(T);
  const d1 = (Math.log(S / K) + (RATE + (vol * vol) / 2) * T) / vt;
  const d2 = d1 - vt;
  const disc = Math.exp(-RATE * T);
  return cp === "C" ? S * ncdf(d1) - K * disc * ncdf(d2) : K * disc * ncdf(-d2) - S * ncdf(-d1);
};

/**
 * 무차익 하한(유러피언 옵션). 할인된 내재가치라, 금리가 있으면 K−S 보다 조금 낮습니다.
 *   콜 ≥ max(0, S − K·e^(−rT)),  풋 ≥ max(0, K·e^(−rT) − S)
 * 깊은 내가격에서 K−S 를 강제하면 실제 호가(할인 반영)보다 위로 밀려 오차가 커집니다.
 */
const noArb = (cp, S, K, T) => {
  const disc = K * Math.exp(-RATE * Math.max(0, T));
  return Math.max(0, cp === "C" ? S - disc : disc - S);
};

function impliedVol(cp, price, S, K, T) {
  if (!(price > 0) || !(T > 0) || !(S > 0) || !(K > 0)) return null;
  if (price <= noArb(cp, S, K, T) + 1e-9) return null; // 하한 이하 → 시간가치 0, IV 정의 불가
  let lo = 0.001;
  let hi = 5;
  if (bs(cp, S, K, T, hi) < price) return null;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (bs(cp, S, K, T, mid) > price) hi = mid;
    else lo = mid;
  }
  const v = (lo + hi) / 2;
  return v > 0.0005 && v < 6 ? v : null;
}

/** 그 지수에서 이 옵션이 외가격인가 (= IV 를 안정적으로 역산할 수 있는 쪽인가) */
const isOtm = (cp, S, K) => (cp === "C" ? K >= S : K <= S);

/**
 * 주어진 가격을 "외가격 쪽 가격" 으로 바꿉니다.
 * 이미 외가격이면 그대로, 내가격이면 풋-콜 패리티로 반대편(외가격) 가격을 구합니다.
 *  - 콜(C) → 패리티로 풋 가격, 풋(P) → 패리티로 콜 가격
 * 반환: { price, cp } — cp 는 변환된 쪽(외가격 쪽)
 */
const toOtm = (cp, S, K, T, p) => {
  if (isOtm(cp, S, K)) return { price: p, cp };
  const disc = K * Math.exp(-RATE * T);
  return cp === "C" ? { price: p - S + disc, cp: "P" } : { price: p + S - disc, cp: "C" };
};

const stepOf = (strikes) => {
  if (!strikes || strikes.length < 2) return null;
  let min = Infinity;
  for (let i = 1; i < strikes.length; i++) {
    const d = Math.round((strikes[i] - strikes[i - 1]) * 1000) / 1000;
    if (d > 0 && d < min) min = d;
  }
  return Number.isFinite(min) ? min : null;
};

const expiryCache = new Map();
function expiryOf(store, ym) {
  if (!expiryCache.has(ym)) expiryCache.set(ym, expiryInfo(store, ym, ymdKst(nowMs())).date);
  return expiryCache.get(ym);
}

/** 최근 N개월 실측 → IV 격자. 키 `${round(x/X_BUCKET)}|${round(D/D_BUCKET)}`, 값 = 평균 IV */
function buildSurface(store) {
  const to = store.maxDailyDate();
  if (!to) return null;
  const from = addDays(to, -Math.round(WINDOW_MONTHS * 30.44));
  const idxRows = store.indexBetween(from, to);
  if (idxRows.length < 5) return null;
  const indexByDate = new Map(idxRows.map((r) => [r.date, r.close]));
  const rows = store.rowsForWindow(from, to);
  if (rows.length === 0) return null;

  const grid = new Map();
  let used = 0;
  let skipped = 0;
  for (const r of rows) {
    const S = indexByDate.get(r.date);
    if (!(S > 0) || !(r.close > 0)) continue;
    const D = Math.round((ymdToUtc(expiryOf(store, r.ym)) - ymdToUtc(r.date)) / DAY_MS);
    if (D < D_MIN || D > D_LIMIT) continue;
    const x = Math.log(r.strike / S);
    if (!Number.isFinite(x) || Math.abs(x) > X_LIMIT) continue;
    if (!isOtm(r.cp, S, r.strike)) {
      skipped++;
      continue; // 내가격은 IV 가 불안정 → 외가격 쪽만 사용
    }
    const iv = impliedVol(r.cp, r.close, S, r.strike, D / 365);
    if (!iv || iv < IV_MIN || iv > IV_MAX) {
      skipped++;
      continue;
    }
    const key = `${Math.round(x / X_BUCKET)}|${Math.round(D / D_BUCKET)}`;
    const b = grid.get(key) ?? { sum: 0, n: 0 };
    b.sum += iv;
    b.n += 1;
    grid.set(key, b);
    used++;
  }
  if (grid.size === 0) return null;

  const ivGrid = new Map();
  let atmSum = 0;
  let atmN = 0;
  for (const [k, v] of grid) {
    ivGrid.set(k, v.sum / v.n);
    if (Math.abs(Number(k.split("|")[0])) <= 2) {
      atmSum += v.sum;
      atmN += v.n;
    }
  }
  return { from, to, grid: ivGrid, used, skipped, atmIV: atmN > 0 ? atmSum / atmN : 0.2, latestIndex: store.indexLatest() };
}

/**
 * 격자 IV 조회. 격자는 이산 버킷이므로, 반올림해서 한 칸을 고르면 조회점이 조금만 움직여도
 * 버킷이 튀어 델타/세타 부호가 뒤집힙니다(비연속). 그래서 **정확한 좌표 주변을 거리 가중**으로 평활합니다.
 * 가까운 칸이 없으면 반경을 넓혀 재시도하고, 그래도 없으면 null.
 */
function ivLookup(s, x, D) {
  if (!s) return null;
  const fx = Math.max(-X_LIMIT, Math.min(X_LIMIT, x)) / X_BUCKET; // 연속 좌표(버킷 단위)
  const fd = Math.max(D_MIN, Math.min(D_LIMIT, D)) / D_BUCKET;
  const bx = Math.floor(fx);
  const bd = Math.floor(fd);
  const ox = fx - bx;
  const od = fd - bd;
  for (const radius of [1, 2, 4, 8]) {
    const h = radius * 0.9 + 0.35; // 가우시안 폭(버킷 단위)
    let ws = 0;
    let sv = 0;
    for (let dx = -radius; dx <= radius + 1; dx++) {
      for (let dd = -radius; dd <= radius + 1; dd++) {
        const v = s.grid.get(`${bx + dx}|${bd + dd}`);
        if (v === undefined) continue;
        const ddx = bx + dx + 0.5 - fx; // 버킷 중심과 조회점의 거리
        const ddd = bd + dd + 0.5 - fd;
        const wx = Math.exp(-0.5 * ((ddx / h) * (ddx / h)));
        const wd = Math.exp(-0.5 * ((ddd / h) * (ddd / h)));
        const w = wx * wd;
        ws += w;
        sv += w * v;
      }
    }
    if (ws > 1e-9 && sv > 0) return sv / ws;
  }
  return null;
}

export function createSim({ store }) {
  let cache = { at: 0, key: "", surface: null };

  function surface() {
    const key = store.maxDailyDate() ?? "";
    if (cache.surface && cache.key === key && nowMs() - cache.at < CACHE_MS) return cache.surface;
    expiryCache.clear();
    const s = buildSurface(store);
    cache = { at: nowMs(), key, surface: s };
    return s;
  }

  function info() {
    const s = surface();
    if (!s) return { ready: false, reason: "최근 3개월 옵션 일봉이 부족합니다 (수집이 더 진행되면 계산됩니다)" };
    return {
      ready: true,
      from: s.from,
      to: s.to,
      used: s.used,
      skipped: s.skipped,
      buckets: s.grid.size,
      atmIV: Math.round(s.atmIV * 1000) / 1000,
      windowMonths: WINDOW_MONTHS,
    };
  }

  function predict({ ym, cp, strike, price, index, target, days, asof }) {
    const s = surface();
    const step = stepOf(store.strikesOf(ym)) ?? Number(store.getMeta("backfill_step") ?? 2.5);

    // 기준일: 화면에 보이는 날짜(없으면 그 월물의 마지막 저장일)
    const baseDate = asof && /^\d{8}$/.test(asof) ? asof : store.lastDateOfMonth(ym);
    const row = baseDate ? store.cellOn(ym, cp, strike, baseDate) : null;
    const p0 = price > 0 ? price : (row?.close ?? null);
    const idxRow = baseDate ? store.indexOnOrBefore(baseDate) : null;
    const i0 = index > 0 ? index : (idxRow?.close ?? s?.latestIndex?.close ?? null);

    // 잔존일수는 기준일부터 셉니다(과거 날짜를 볼 때도 그날 기준).
    const exp = expiryInfo(store, ym, baseDate ?? ymdKst(nowMs()));
    const err = (msg) => ({ ok: false, error: msg, ym, cp, strike, expiry: exp });

    if (!(p0 > 0)) return err("선택한 종목의 종가가 없습니다 (거래가 없었던 날입니다).");
    if (!(i0 > 0)) return err("기준일 지수(KOSPI200)가 없습니다.");
    if (exp.expired) return err("만기 지난 월물은 확정된 값이라 시뮬레이션하지 않습니다.");
    if (exp.daysLeft <= 0) return err("만기일(당일) 종가는 이미 확정된 값입니다.");

    const daysLeft = exp.daysLeft;
    const x0 = Math.log(strike / i0);

    // ── 현재가 앵커: 외가격 쪽 가격으로 바꿔 IV 를 역산 (내가격이면 패리티 변환) ──
    const T0 = daysLeft / 365;
    const otm0 = toOtm(cp, i0, strike, T0, p0);
    const ivNow = otm0.price > 0 ? impliedVol(otm0.cp, otm0.price, i0, strike, T0) : null;
    const ivSurf0 = ivLookup(s, x0, daysLeft);
    let anchor = ivNow && ivSurf0 ? ivNow / ivSurf0 : 1;
    anchor = Math.max(ANCHOR_MIN, Math.min(ANCHOR_MAX, anchor));

    const ivAt = (S, D) => {
      const v = ivLookup(s, Math.log(strike / S), D);
      const iv = v !== null ? v * anchor : (ivNow ?? s?.atmIV ?? 0.2);
      return Math.max(IV_MIN, Math.min(IV_MAX, iv));
    };

    /** (지수 S, 경과 달력일 h) 에서의 가격 — 외가격 쪽으로 계산하고 필요하면 패리티 변환 */
    const priceAt = (S, h) => {
      if (h >= daysLeft) {
        const Sexp = h > 0 ? i0 + ((S - i0) * daysLeft) / h : S; // 만기 시점 지수(선형 보간)
        return { price: Math.max(FLOOR, Math.max(0, cp === "C" ? Sexp - strike : strike - Sexp)), atExpiry: true, indexAt: Sexp };
      }
      const D = daysLeft - h;
      const T = D / 365;
      const iv = ivAt(S, D);
      const callP = bs("C", S, strike, T, iv);
      const putP = bs("P", S, strike, T, iv);
      // 외가격 쪽 값을 그대로 쓰고, 내가격이면 패리티로 변환 (수치적으로 안정)
      const p = cp === "C"
        ? (strike >= S ? callP : putP + S - strike * Math.exp(-RATE * T))
        : (strike <= S ? putP : callP - S + strike * Math.exp(-RATE * T));
      return { price: Math.max(p, noArb(cp, S, strike, T), FLOOR), atExpiry: false, indexAt: S };
    };

    const tgt = target > 0 ? target : i0;
    const wantDays = Number.isFinite(days) ? Math.max(0, Math.min(days, daysLeft)) : 0;
    const main = priceAt(tgt, wantDays);
    const atExp = priceAt(tgt, daysLeft);

    // 표시용 민감도 (지수 1포인트 / 달력일 1일).
    // 시장 표면이 국소적으로 흔들려도 이론 범위를 벗어나지 않게 자릅니다(무차익 경계):
    //   콜 0 ≤ 델타 ≤ 1,  풋 −1 ≤ 델타 ≤ 0,  세타 ≤ 0
    const rawDelta = (priceAt(i0 + 0.5, 0).price - priceAt(i0 - 0.5, 0).price);
    const delta = round2(cp === "C" ? Math.max(0, Math.min(1, rawDelta)) : Math.max(-1, Math.min(0, rawDelta)));
    const theta = round2(Math.min(0, priceAt(i0, 1).price - p0));

    // 시나리오 격자: 지수 ±% × 경과일
    const moves = [-0.05, -0.03, -0.02, -0.01, 0, 0.01, 0.02, 0.03, 0.05];
    const dayCols = [...new Set([1, 3, 5, 10].filter((d) => d < daysLeft).concat(daysLeft))].sort((a, b) => a - b);
    const grid = dayCols.map((d) => ({
      days: d,
      atExpiry: d >= daysLeft,
      cells: moves.map((mv) => {
        const ixv = Math.round(i0 * (1 + mv) * 100) / 100;
        const r = priceAt(ixv, d);
        return { move: mv, index: ixv, price: round2(r.price), chg: round2(r.price - p0), atExpiry: r.atExpiry };
      }),
    }));

    const legs = (cp === "C" ? strike - i0 : i0 - strike) / step; // +면 외가격
    return {
      ok: true,
      ym,
      cp,
      strike,
      asof: baseDate,
      expiry: exp,
      index: { value: round2(i0), date: idxRow?.date ?? null, source: index > 0 ? "화면" : "종가" },
      base: { price: round2(p0), date: baseDate },
      moneyness: { step, strikes: round2(legs), label: legs >= 0 ? `등가 ${Math.round(legs)}칸 외가격` : `등가 ${Math.round(-legs)}칸 내가격` },
      daysUsed: wantDays,
      result: {
        index: round2(tgt),
        price: round2(main.price),
        chg: round2(main.price - p0),
        chgPct: p0 > 0 ? Math.round(((main.price - p0) / p0) * 1000) / 10 : null,
        atExpiry: main.atExpiry,
        indexAt: round2(main.indexAt),
      },
      atExpiryPrice: round2(atExp.price),
      model: {
        method: "실측 IV 표면",
        delta,
        theta,
        iv: ivNow ? round2(ivNow * 100) : null,
        surfaceIV: round2(ivAt(i0, daysLeft) * 100),
        anchor: Math.round(anchor * 100) / 100,
        atmIV: s ? round2(s.atmIV * 100) : null,
        samples: s?.used ?? 0,
      },
      window: s ? { from: s.from, to: s.to, used: s.used, buckets: s.grid.size } : null,
      grid: { moves: moves.map((mv) => Math.round(i0 * (1 + mv) * 100) / 100), days: dayCols, rows: grid },
    };
  }

  return { predict, info, invalidate: () => (cache = { at: 0, key: "", surface: null }) };
}
