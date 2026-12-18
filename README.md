# bp-test-plugin

화면 조작까지 포함한 통합 QA를 요청 한 번으로 실행하고 리포트를 만드는 Claude Code 플러그인입니다.
웹 관리자 화면(브라우저 DOM)과, 원격 데스크톱 안에서만 열리는 레거시 화면(창 캡처 + OCR)을 같은 테스트 케이스로 검수하고 두 결과를 비교합니다.

## 왜 빠른가

보통의 AI QA는 테스트 케이스마다 모델이 화면을 보고 다음 행동을 정합니다. 이 플러그인은 모델을 예외 처리에만 씁니다.

| 단계 | 방식 | 모델 호출 |
| --- | --- | --- |
| TC 생성 | 기획서(PRD)의 표를 파서가 읽어 메뉴별 TC JSON으로 변환 | 없음 |
| 웹 실행 | Playwright로 DOM을 직접 조작, 메뉴 단위 병렬, 로그인 세션 재사용 | 없음 |
| 레거시 실행 | 창만 캡처해 내장 OCR로 글자 위치를 찾고, 찾은 위치는 메뉴별로 저장해 재사용 | 없음 |
| 판정 | 행 수, 열 이름, 문구, 합계를 기계로 비교하고 두 화면의 결과를 대조 | 없음 |
| 데이터 대조 | 같은 조건의 DB 조회 결과와 화면의 행 수·첫 행 값을 비교 (DB 조회는 DB 도구를 가진 에이전트가 수행) | 조회 실행만 |
| 예외 | 기계가 판정하지 못한 행만 스크린샷을 보고 판정 | 해당 행만 |

## 구성

```
cli/bpqa.mjs            명령줄 진입점
cli/lib/                PRD 파서, TC 생성, 웹 실행기, 레거시 실행기, 판정, 리포트
native/bpvi/main.swift  창 캡처, OCR, 입력 (macOS)
skills/qa               "통합 QA 돌려줘", "1218 메뉴만 검수"
skills/tc               "기획서 기준으로 TC 갱신", "이 목업으로 TC 보강"
skills/setup            설치와 환경 점검
docs/CONTRACT.md        TC, 결과, 설정 파일 형식
```

사내 주소, 계정, 기획서 내용, TC, 스크린샷, 리포트는 이 저장소에 두지 않습니다. 모두 작업 폴더(`BPQA_HOME`)에 둡니다.

## 설치

```sh
/plugin marketplace add donghyunlim/bp-test-plugin
/plugin install bp-test-plugin@bp-test-plugin
```

그 다음 Claude Code에서 "bp QA 세팅해줘"라고 요청하거나 직접 실행합니다.

```sh
npm install && npx playwright install chromium
sh native/build.sh                      # macOS, 레거시 화면을 검수할 때만
node cli/bpqa.mjs init ~/bp-qa          # 작업 폴더와 config.json 틀 생성
export BPQA_HOME=~/bp-qa
node cli/portal-login.mjs               # 브라우저가 열리면 한 번 로그인
node cli/bpqa.mjs tc build              # PRD -> TC
node cli/bpqa.mjs doctor
```

## 사용

Claude Code에서 자연어로 요청합니다.

- "통합 QA 전체 돌려줘"
- "매출관리 메뉴만 검수해줘"
- "1218, 1233 스모크만 포털로 돌려줘"

직접 실행할 수도 있습니다.

```sh
bpqa run                                   # 전체
bpqa run --menu 1218 매출관리              # 메뉴 번호, 이름, 상위 메뉴 이름
bpqa run --tier smoke --target portal      # 스모크만, 웹만
bpqa review                                # 기계가 판정하지 못한 행
bpqa verdict 1218-D03 portal fail --reason "…"
bpqa report                                # runs/<실행 ID>/report.html
```

## 쓰기 테스트

기본값은 조회만 실행합니다. 웹 실행기는 조회용이 아닌 요청을 네트워크 단계에서 막습니다.
쓰기 TC는 `config.json`의 `write.mode`가 `write`이고, 해당 메뉴가 `write.allowMenus`에 있고, 검토된 단계와 정리(cleanup) 단계가 있는 경우에만 실행됩니다.
주문, 매출, 결제, 정산, 승인, 발송처럼 되돌리기 어려운 흐름은 공유 환경에서 쓰기 대상으로 넣지 않습니다.

## 요구 사항

- Node.js 20 이상
- 레거시 화면 검수: macOS 14 이상, 화면 기록 권한, 입력을 위한 손쉬운 사용 권한 또는 Hammerspoon

## 라이선스

MIT
