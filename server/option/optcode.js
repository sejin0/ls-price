// KOSPI200 월물옵션 단축코드(8자리) 규칙
//
//   [1]     상품구분   1=선물 2=콜옵션 3=풋옵션 4=스프레드
//   [2-3]   기초자산   01 = KOSPI200 (고정)
//   [4]     연도       30년 주기 문자열 "6789012345ABCDEFGHJKLMNPQRSTVW" (I,O,U,X,Y,Z 제외)
//                       1996=6, 2021=R, 2022=S, 2023=T, 2024=V, 2025=W, 2026=6
//   [5]     월         1~9 는 그 숫자, 10=A, 11=B, 12=C
//   [6-8]   행사가      정수부 3자리. 정수부가 5의 배수가 아니면 실제 값은 +0.5
//
//   예) 2025-10 풋 340    → 3 01 W A 340 = "301WA340"
//       2026-12 콜 520    → 2 01 6 C 520 = "2016C520"
//       2024-03 콜 342.5  → 2 01 V 3 342 = "201V3342"
//
// 핵심: 콜과 풋은 **행사가가 같고 1번째 자리(2↔3)만 다릅니다**. 그래서 한쪽이
// 상장되어 있으면 다른 쪽도 반드시 상장되어 있어야 하고, 이 성질은 수집 누락을
// 잡아내는 검증 도구가 됩니다.

const YEAR_CODES = "6789012345ABCDEFGHJKLMNPQRSTVW"; // 1996 = index 0, I/O/U/X/Y/Z 제외
const MONTH_CODES = { 10: "A", 11: "B", 12: "C" };
const CODE_MONTHS = { A: 10, B: 11, C: 12 };
const PRODUCT = { "1": "F", "2": "C", "3": "P", "4": "S" };

const r2 = (v) => Math.round(v * 100) / 100;

/** 연도 → 코드 문자 (30년 주기) */
export function yearCode(yyyy) {
  const i = (((yyyy - 1996) % 30) + 30) % 30;
  return YEAR_CODES[i];
}

/** 코드 문자 → 연도 (기준 연도에 가장 가까운 30년 주기 해) */
export function yearFromCode(ch, near = 2021) {
  const i = YEAR_CODES.indexOf(String(ch ?? "").toUpperCase());
  if (i < 0) return null;
  let best = null;
  for (let k = -2; k <= 2; k++) {
    const y = 1996 + i + 30 * k;
    if (y < 1990 || y > 2060) continue;
    if (best === null || Math.abs(y - near) < Math.abs(best - near)) best = y;
  }
  return best;
}

export function monthCode(mm) {
  return mm <= 9 ? String(mm) : MONTH_CODES[mm];
}

/** 행사가 → 3자리. 정수부가 5의 배수가 아니면 .5 가 함축됩니다 (342.5 → "342") */
export function strikeToDigits(k) {
  return String(Math.floor(k + 1e-9)).padStart(3, "0");
}

/** 3자리 → 행사가 (5의 배수면 정수, 아니면 +0.5) */
export function digitsToStrike(d) {
  const n = Number(d);
  return n % 5 === 0 ? n : r2(n + 0.5);
}

/** 종목코드 생성. cp: "C" | "P" */
export function optionCode(cp, ym, strike) {
  const head = cp === "C" ? "2" : "3";
  return `${head}01${yearCode(Number(ym.slice(0, 4)))}${monthCode(Number(ym.slice(4)))}${strikeToDigits(strike)}`;
}

/** 종목코드 파싱 → { cp, ym, strike } (형식이 틀리면 null) */
export function parseOptionCode(code) {
  const s = String(code ?? "").trim().toUpperCase();
  if (s.length !== 8) return null;
  // 문자 범위로 검사하면 안 됩니다 — 연도코드에 V/W 가 있어 [A-V] 같은 범위에서 걸립니다.
  // 실제 허용 문자는 각 표로 직접 확인합니다.
  if (!/^[1-4]$/.test(s[0])) return null;
  if (s.slice(1, 3) !== "01") return null;
  if (YEAR_CODES.indexOf(s[3]) < 0) return null;
  if (!/[1-9ABC]/.test(s[4])) return null;
  if (!/^\d{3}$/.test(s.slice(5))) return null;

  const cp = PRODUCT[s[0]];
  const yyyy = yearFromCode(s[3]);
  const mm = /[1-9]/.test(s[4]) ? Number(s[4]) : CODE_MONTHS[s[4]];
  if (!yyyy || !mm) return null;
  return { cp, ym: `${yyyy}${String(mm).padStart(2, "0")}`, strike: digitsToStrike(s.slice(5)) };
}

/** 콜↔퓨 짝 코드 (1번째 자리만 교체) */
export function pairCode(code, to) {
  const head = to === "C" ? "2" : "3";
  return head + String(code).slice(1);
}

export const productOf = (code) => PRODUCT[String(code)[0]] ?? null;

/**
 * 행사가 배열에 대해 콜/풋 짝이 모두 있는지 검사.
 * listed: Set<string> 코드 집합. 반환: 짝이 없는 행사가 목록
 */
export function unpairedStrikes(ym, strikes, listedCodes) {
  const out = [];
  for (const k of strikes) {
    const c = optionCode("C", ym, k);
    const p = optionCode("P", ym, k);
    const hasC = listedCodes.has(c);
    const hasP = listedCodes.has(p);
    if (hasC !== hasP) out.push({ strike: k, call: hasC, put: hasP, codes: [c, p] });
  }
  return out;
}
