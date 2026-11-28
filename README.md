# ls-price

LS증권 OpenAPI 시세 화면 (React + Vite + Express). Railway 배포용.

## 화면 (탭)
- **시세**: 코스피200/코스닥150 선물, 삼성전자 실시간 + 코스닥150 선물 가격 알림(텔레그램)
- **옵션 월물표**: 월물을 고르고 `<` `>` 로 거래일을 이동하며 행사가별 종가 조회 (등가 강조, D-0 ~ D-50)
- **수집 현황**: 5년 일괄 수집 시작/중지, 연·월별 완료 표시, 매일 자동 수집 기록

## 옵션 데이터 수집 (SQLite)
### 1) 5년 일괄 수집 (한 번만)
`수집 현황` 탭의 **수집 시작** 버튼(또는 `POST /api/option/backfill/start`)으로 시작합니다.
1. `t8429` 로 KOSPI200 지수(업종코드 101) 일봉을 받아 둡니다.
2. 월물을 **최신 → 과거** 순으로, 월물마다 "만기(≈12일) 시점 지수에 가장 가까운 행사가"에서 위/아래로 2.5씩 이동하며 `t8427`(과거 일봉)을 호출합니다. 상장되지 않은 행사가(빈 응답)가 6번 연속이면 그 방향은 끝.
3. 호출마다 1.1초 쉬고(TPS 1 제한), 429/5xx/네트워크 오류는 5·15·45초 간격으로 3번 재시도합니다. 같은 오류가 5번 연속이면 중단.
4. 종목 단위로 진행을 DB에 기록하므로 **중지/재시작/재배포 후에도 이어서** 진행합니다(수집 중이던 상태면 서버가 시작 5초 뒤 자동 재개).

### 2) 매일 자동 수집
평일 18:00(KST, `DAILY_AT`)에 `t2301`(옵션 전광판)을 월물당 1회 호출해 그날 전 행사가 종가를 저장합니다. 전 종목 거래량이 0이면 휴장일로 보고 저장하지 않습니다.
서버가 꺼져 있어 놓친 날이 있으면 상장 중인 월물에 한해 `t8427` 로 부족한 구간만 보충합니다.

## 환경변수
| 이름 | 기본값 | 설명 |
|---|---|---|
| `LS_APPKEY`, `LS_APPSECRET` | - | LS 앱키/시크릿 (필수) |
| `BASIC_AUTH_USER`, `BASIC_AUTH_PASS` | - | 설정하면 화면/API 전체에 비밀번호 |
| `DATA_DIR` | `./data` | SQLite 위치. **Railway: Volume 을 `/data` 에 붙이고 `DATA_DIR=/data`** |
| `BACKFILL_YEARS` | 5 | 일괄 수집 기간(년) |
| `DAILY_AT` | 18:00 | 매일 수집 시각(KST) |
| `LS_HISTORY_INTERVAL_MS` | 1100 | LS 호출 간격(ms). TPS 1 제한이라 1000 미만 금지 |
| `INDEX_CODE` | 101 | 행사가 탐색 기준 지수 업종코드(KOSPI200) |
| `BACKFILL_EMPTY_RUN` | 6 | 연속 빈 응답 몇 번에서 탐색 종료할지 |
| `STRIKES_EACH_SIDE` | 10 | 월물표 화면에 보여줄 등가 위/아래 행사가 수 |
| `HISTORY_DAYS` | 50 | 월물표 화면에서 이동 가능한 과거 거래일 수 |
| `OPTION_MONTHS` | 자동 | 매일 수집 대상 월물 직접 지정 (예: `202612,202701`) |

> Volume 없이 배포하면 재배포 때마다 DB 가 사라집니다.

## 점검용 API
- `GET /api/option/probe-index` : 지수 일봉 응답 확인 (수집 시작 전에 한 번)
- `GET /api/option/probe?ym=202611&cp=C&strike=410` : `t8427` 첫 페이지 원본
- `GET /api/option/backfill/status`, `GET /api/option/daily/status`

## 개발 / 키 없이 테스트
```bash
npm install
npm run server      # :3001  (.env 의 LS 키 사용)
npm run dev         # Vite (/api, /ls → :3001)
npm run mock        # LS 흉내 서버 :4010
# 목 서버로 서버 실행:
LS_BASE=http://localhost:4010 LS_APPKEY=x LS_APPSECRET=y BACKFILL_YEARS=1 LS_HISTORY_INTERVAL_MS=15 npm run server
```
