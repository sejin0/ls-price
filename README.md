# ls-price

LS증권 OpenAPI 시세 화면 (React + Vite + Express). Railway 배포용.

## 화면
- **시세**: 코스피200/코스닥150 선물, 삼성전자 실시간 + 코스닥150 선물 가격 알림(텔레그램)
- **옵션 월물표**: 오늘 등가(ATM) ± N개 행사가를 기준으로, `<` `>` 로 과거 거래일(D-0 ~ D-50)의 종가를 이동하며 조회

## 옵션 월물표 동작 방식
1. 서버가 `t2301`(옵션전광판)로 **오늘 등가**와 행사가 범위(± `STRIKES_EACH_SIDE`)를 정합니다.
2. 그 행사가들의 과거 일봉을 `t8427`(과거데이터시간대별조회)로 받아 **SQLite** 에 저장합니다. (`t8427` 은 초당 1건 제한이라 서버가 간격을 두고 호출)
3. 화면은 저장본만 읽습니다(`/api/option/board`). 날짜가 바뀌어도 행사가 범위는 항상 **오늘 등가 기준**으로 고정됩니다.
4. 장 마감(15:45) 5분 뒤부터 자동으로 새 날짜를 추가하고, 등가가 이동하면 새로 들어온 행사가의 과거치를 채웁니다. 이미 받은 구간은 다시 받지 않습니다.

## 환경변수
| 이름 | 기본값 | 설명 |
|---|---|---|
| `LS_APPKEY`, `LS_APPSECRET` | - | LS 앱키/시크릿 (필수) |
| `BASIC_AUTH_USER`, `BASIC_AUTH_PASS` | - | 설정하면 화면/API 전체에 비밀번호 |
| `DATA_DIR` | `./data` | SQLite 파일 위치. **Railway 에서는 Volume 을 `/data` 에 붙이고 `DATA_DIR=/data`** |
| `STRIKES_EACH_SIDE` | 10 | 등가 위/아래 행사가 개수 |
| `HISTORY_DAYS` | 50 | 화면에서 보여줄 과거 거래일 수 |
| `MAX_MONTHS` | 3 | 수집할 월물 수(가까운 월물부터) |
| `OPTION_MONTHS` | 자동 | 예: `202612,202701` 로 월물 직접 지정 |
| `LS_HISTORY_INTERVAL_MS` | 1200 | 수집 시 LS 호출 간격(ms) |

> Volume 없이 배포하면 재배포 때마다 DB 가 사라져 50일치를 다시 받아야 합니다.

## 점검용 API
- `GET /api/option/probe?ym=202611&cp=C&strike=380` : `t8427` 첫 페이지 원본 응답(건수/정렬/만기 지난 월물 조회 여부 확인)
- `GET /api/option/sync-status`, `POST /api/option/sync` : 수집 상태 / 수동 수집

## 개발
```bash
npm install
npm run server      # .env 를 읽어 서버 실행 (:3001)
npm run dev         # Vite (/api, /ls 는 :3001 로 프록시)
npm run mock        # LS 흉내 서버(:4010). LS_BASE=http://localhost:4010 으로 서버를 띄우면 키 없이 테스트 가능
```
