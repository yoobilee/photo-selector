# 로컬 독립 리뷰 결과 자동 게시

Claude Code 구현 → 같은 Claude 세션의 native Codex 플러그인 검토 → Claude 수정 → 변경된 HEAD 재검토 흐름을 유지한다. 아래 wrapper로 기존 리뷰와 자동 게시를 연결한다. wrapper와 별도로 같은 base/head의 `/codex:review`를 실행하지 않는다. Stop 리뷰 게이트와 GitHub Automatic reviews도 켜지 않는다.

```text
npm run review:publish -- yoobilee/photo-selector <PR번호> --plugin-root <설치된 Codex 플러그인 루트> --session <현재 Claude 세션 ID>
```

`CODEX_COMPANION_SESSION_ID` 또는 `CLAUDE_SESSION_ID`가 있으면 `--session`을 생략할 수 있다. 현재 Claude 세션이 실행한다. Codex 구현 PR에는 사용하지 않는다(Claude 독립 검토 필요). plugin cache, `.codex/config.toml`, hooks는 변경하지 않는다.

기존 수집기의 계약대로 PR은 open·Ready 상태여야 한다. PR 번호가 없거나 Draft이면 먼저 검토 대상을 준비하고 실행한다. 이 자동화 도입 PR 자체는 Draft를 유지하며 wrapper로 검토하지 않는다.

## 실행과 출력

1. 원격 PR·정책·파일·댓글·검사를 전체 조회해 대상과 fingerprint를 고정하고 로컬 HEAD를 확인한다.
2. 기존 `codex-companion.mjs review --wait --base <고정 base SHA> --scope branch --json`을 1회 실행한다. 모델·추론 강도는 기존 설정을 따른다. 이어 `result --json`으로 같은 세션·thread·완료 job을 수집한다. 별도 독립 리뷰를 중복 실행하지 않는다.
3. 원문·지적·현재 HEAD의 CI check·미실행/확인 불가 항목을 모은다. native plugin은 명령별 검사 결과의 구조화된 증명을 제공하지 않는다. 원문에 있는 검사 주장은 관리자와 CI가 따로 확인한다. 관찰한 지적 없음 선언과 검사 문장의 전체 문법만 허용하며, 뒤에 알 수 없는 산문이 있으면 unknown으로 둔다. 결과(v3)는 아래 정보를 서로 다른 필드로 기록한다(자세한 규칙은 "코드 지적과 리뷰어 로컬 검사 구분").
   - `findings`: 코드 지적(critical/high/medium/low)과 판단 불가(unknown)
   - `status`·`reviewComplete`: 리뷰 완료 여부
   - `reviewerChecks`: 리뷰어가 원문에 보고한 로컬 검사의 통과(`passed`)·실패(`failed`)·미실행(`not-run`)·건너뜀(`skipped`)과 리뷰어가 밝힌 환경 원인 주장
   - `checks`: GitHub API가 반환한 현재 HEAD의 원격 CI 상태

   unknown이나 미해결 critical/high/medium이면 원문과 `review-needs-attention`을, 코드 지적은 없지만 리뷰어가 로컬 검사 실패를 보고했으면 `review-checks-need-attention`을 출력하고 게시하지 않는다. 지적 배지는 집계하되 나머지 문맥의 완전성을 증명할 수 없어 unknown도 함께 남긴다. 출력의 `codeFindings`는 판정에 쓰는 값(모든 기록과 현재 재해석의 항목별 최댓값)이다. 기록별 값은 `interpretation`에 따로 있고, `interpretation.current.unknownReasons`는 현재 parser가 unknown마다 원문의 어느 문장에서 해석이 멈췄는지 알려 준다. 최신 형식·현재 parser로 만든 원본 완료 기록만 자동 게시 대상이며, 구형·복구 기록은 `legacy-record`로 관리자 검토에 넘긴다(아래 "4차 재검증 지적 반영").
   원문이 게시 가능해도 새 게시 요청 전에 같은 job의 plugin 로그를 대조한다. 로그를 확보·대조하지 못했거나, 리뷰 완료 증거가 없거나, exit 0이 아닌 명령·완료 기록 없는 명령·실행 여부를 구분할 수 없는 줄이 있으면 `review-job-log-needs-attention`으로 게시하지 않는다(아래 "unknown 원인 진단과 job 실행 기록 대조").
4. 기존 `review-evidence.yml`의 고정된 기본 브랜치에 등록 요청만 전달한다. 요청 전에 결과 전체의 개인정보·인증값 형식을 로컬에서 검사하고, 걸리면 보내지 않는다(아래 "리뷰 원문의 개인정보 노출 차단"). 개인 GitHub 인증으로 PR 댓글을 쓰지 않는다. workflow는 PR 코드·모델·설치·테스트를 실행하지 않고 기본 브랜치 코드와 최소 `GITHUB_TOKEN` 권한으로 미인증 자료를 게시한다.
5. workflow가 댓글 ID·본문을 확인한 뒤 `review-evidence-v2-<댓글 ID>-<본문 SHA-256>` 이름의 artifact를 만든다. 내용은 댓글 링크·ID·해시뿐이다. API가 artifact를 원본 run에 연결한 metadata가 게시 경로의 영수증이다. ZIP을 게이트에서 실행/추출하지 않는다.
6. 성공한 실행과 댓글을 다시 검증해 stdout JSON에 댓글 링크·해시·관리자가 직접 작성할 `/review-gate`를 출력한다. 보고서를 수동 게시할 필요가 없다. 확인 내용만 다시 조회하려면:

```text
npm run review:prepare -- yoobilee/photo-selector <PR번호> --confirmation
```

관리자는 원문·실행 이력·독립성·검사 한계를 확인하고 생성된 `/review-gate`를 직접 게시한다. High의 `/merge-approve`도 별도로 직접 게시한다. AI는 두 댓글을 대신 쓰지 않는다. fingerprint, evidence digest, proof v2, strict 보호와 필수 CI는 유지한다.

## 신뢰 경계

- `미인증 로컬 독립 리뷰 자료` 표시는 게시 후에도 유지한다. bot·완료 플래그·output hash·영수증은 Codex가 독립 검토했다는 인증이 아니다. 로컬 JSON·plugin job·ledger는 같은 기기의 사용자/Agent가 위조할 수 있다. 실제 실행·독립성은 사람이 확인한다.
- 게이트는 관리자 확인이 링크한 봇 보고서의 정확한 bot ID·앱 ID·유형, 재구성한 본문·해시, PR 번호·repo·base/head·fingerprint·정책 SHA, 승인된 게시 workflow/코드, 최초 실행 성공, run 소속 영수증을 확인한다. 출처 정보도 digest에 포함한다. 영수증만으로 자동 승인하지 않는다.
- `actions: read`는 게이트의 run/artifact 조회에 추가했다. 게시기는 기존 read 권한과 `issues: write`만 사용한다. 추가 쓰기·병합 권한·AI 인증은 없다. Actions token 댓글은 후속 workflow를 자동 실행시키지 않을 수 있으며 관리자 `/review-gate`가 기존 게이트를 실행한다.
- 관리자 인증 공유는 미해결이다. 현재 gh 로그인으로 dispatch를 요청하지만 같은 인증으로 AI가 임의 승인 댓글을 쓰는 것을 기술적으로 막지 못한다. 봇 게시와 사람 승인의 구분은 완전한 사람 증명이 아니다. 강한 보장이 필요하면 관리자 자격증명을 AI 환경에서 제거하고 비관리자 실행 계정/전용 게시 App과 사람 전용 승인 환경을 별도 구성·검증해야 한다. 이번 PR은 App 설치·권한을 변경하지 않는다.

## 코드 지적과 리뷰어 로컬 검사 구분

### 문제

PR #28의 Codex native 리뷰는 코드 지적이 0건이었지만 리뷰어 읽기 전용 환경에서 `privacyGuard`가 임시 폴더 권한 제한으로 실패했다고 보고했다. parser v2는 지적 없음 선언(한국어 포함)과 검사 실패 문장을 한 덩어리로 다뤄 `unknown: 1`로 차단했다. 차단 자체는 의도한 안전 동작이었지만, 관리자는 "코드 지적이 있는지"와 "리뷰어 환경에서 검사가 실패했는지"를 구분해 볼 수 없었다.

같은 리뷰의 plugin job 로그에는 원문에 없는 `git diff --check` exit 1도 남아 있었다. 리뷰 원문이 실행한 모든 명령과 실패를 나열한다는 보장은 없다.

### 해결 (parser v3, 결과 v3)

- 원문을 처음부터 끝까지 문장 단위로 해석한다. 첫 문장은 관찰한 지적 없음 선언(영어 3종과 Issue #41에서 추가한 "No actionable defects/regressions were identified …" 문형, PR #28 한국어 1종)이어야 한다. 이어지는 문장은 "검사 목록 + 통과/실패/미실행/건너뜀" 문형만 받는다. 검사 이름은 정해진 어휘(Lint, TypeScript, Build, E2E, 단위·선명도 테스트 등), 숫자, 코드 식별자(`privacyGuard`, `` `npm run test:gate` `` 등)로 제한한다. 해석하지 못한 문장이 하나라도 있으면 unknown이다.
- 실패 원인은 리뷰어가 샌드박스·환경 권한 제한을 명시한 좁은 문형만 `cause: { kind: 'environment-claimed', text }`로 기록한다. 이 값은 리뷰어의 주장이며 확인된 사실이 아니다. 원인을 밝히지 않은 실패는 코드 결함일 수 있으므로 unknown을 하나 더한다. 다른 원인(assertion error 등)이나 추정 표현은 문법 밖이라 unknown이다.
- 실패는 어떤 경우에도 통과로 바꾸지 않는다. 원격 CI 성공은 `checks`에 따로 남기며, 리뷰어 로컬 검사가 성공했다는 근거로 쓰지 않는다.
- 리뷰어가 로컬 검사 실패를 보고하면 코드 지적이 0건이어도 자동 게시하지 않는다(`review-checks-need-attention`, 종료 코드 2). 출력에는 `codeFindings`, `reviewerCheckFailures`, 전체 `reviewerChecks`, 원격 `remoteChecks`, 원문 전체가 함께 나온다(화면 출력은 경로·이메일·인증값 형식을 가린 값이며 원문은 ledger에 그대로 있다. Issue #49). 관리자는 함께 생성되는 관리자 검토 초안(아래 "자동 게시 차단 시 관리자 검토 자료")으로 원문과 plugin job 기록을 확인한 뒤 판단한다.
- 통과·건너뜀·미실행만 보고한 원문은 지금처럼 게시할 수 있다. 미실행 항목은 게시된 JSON의 `reviewerChecks`에 그대로 남는다.
- 서버는 같은 parser로 원문을 다시 해석한다. 제출한 `reviewerChecks`가 해석 결과와 하나라도 다르면(실패 삭제·통과 변조·원인 변경·항목 추가) 거부하고, 지적 수를 원문보다 줄인 제출도 계속 거부한다.
- 봇 보고서에 리뷰어 로컬 검사 실패가 있으면 `review:prepare --confirmation`과 게이트가 그 보고서를 관리자 확인 근거로 쓰지 않는다. 수동 dispatch로 기록된 경우도 같다.
- parser v2가 지적 없음으로만 보던 영어 문장 "The full unit run encountered a sandbox EPERM in privacyGuard; ..."는 v3에서 `privacyGuard` 실패로 기록되고 자동 게시하지 않는다. 의도한 강화다.

### 게시 코드 버전 확인

서버 workflow는 기본 브랜치의 parser와 검증 코드를 실행한다. wrapper는 dispatch 직전에 로컬 게시·판정 모듈(`publicationModules`)의 Git blob SHA를 기본 브랜치와 비교한다. 다르면 `review-publication-code-mismatch`로 중단하고 `publicationRequested`를 기록하지 않는다. 서버가 다른 parser로 거부할 요청을 보내 영수증 없는 "요청됨" 상태에 빠지는 것을 막는다. parser·검증 코드를 바꾸는 PR(이 변경 포함)은 자기 리뷰를 자동 게시할 수 없으며 수동 리뷰 보고 절차를 사용한다.

### 한계

- 문법은 관찰한 문형만 받는다. 새 표현은 unknown이 되어 수동 절차로 넘어간다. 문법 확장은 실제 원문과 회귀 테스트를 근거로 별도 high-risk PR에서 한다.
- 원문에 없는 실패(PR #28의 `git diff --check`)는 parser가 알 수 없다. native plugin이 명령별 결과를 구조화해 제공하지 않으므로 관리자가 job 기록을 확인해야 한다.
- 결과 v3 도입으로 v2 형식 결과는 새로 게시할 수 없다. 실제 게시된 v2 봇 보고서는 없다(PR #23·#28 모두 미게시).

## 자동 게시 차단 시 관리자 검토 자료

### 문제

PR #34에서 native Codex 리뷰는 완료됐고 ledger도 `completed`였지만, 원문의 테스트 실패 문장이 문법 밖이라 `review-needs-attention`으로 자동 게시가 차단됐다(의도한 fail-closed 동작). 관리자는 ledger·plugin job 로그·원격 CI를 직접 대조해 보고서를 쓰고, 댓글 해시를 계산해 `/review-gate`를 손으로 만들어야 했다. 자동 게시 도입(Issue #22) 이전의 수동 복사 부담이 차단 사례마다 되살아난 셈이다. 게다가 plugin job과 로그는 Claude 세션 종료 시 플러그인이 지우므로(`session-lifecycle-hook`의 SessionEnd 정리) 나중에는 job 실행 기록을 확인할 수 없었다.

### 해결

차단 정책은 바꾸지 않는다. 자동 게시가 막힌 결과만 관리자가 판단하기 쉬운 자료로 바꾼다.

1. wrapper가 unknown·차단 지적(`findings`), 리뷰어 로컬 검사 실패(`reviewer-check-failed`)나 job 실행 기록 차단(`job-log-unverified`·`job-command-failed`·`job-log-incomplete`, Issue #41)으로 게시를 멈추면, 같은 실행에서 출력 JSON의 `adminDraft`에 관리자 검토 초안 경로를 알려 준다. 종료 코드는 기존과 같이 2다.
   - 완료 ledger(복구 v3가 있으면 그 파일)는 **읽기만** 한다. 현재 PR 대상(base/head/fingerprint/정책 SHA)과 완전히 같고 게시 요청 기록이 없을 때만 초안을 만든다.
   - plugin의 `result <job ID> --json`으로 같은 job의 저장 기록만 조회한다. 리뷰를 실행하지 않는다. job ID·thread·turn·세션·완료 시각·원문이 ledger와 모두 같을 때만 로그를 `<ledger>.job-log.json`에 한 번 복사한다(덮어쓰지 않음). 다음 실행은 사본을 재사용하므로 job을 다시 조회하지 않는다. 일치하지 않거나 이미 정리됐으면 "확인 불가"로 표시한다.
   - 초안은 `<ledger>.attention-<내용 hash 12자리>.md`에 쓴다. 같은 내용이면 같은 파일을 재사용하고 기존 파일을 덮어쓰지 않는다. 초안 생성이 실패해도 차단 결과는 그대로이며 `adminDraft.state: failed`로 알린다.
2. 초안은 게이트가 읽는 관리자 보고서 형식(`# 독립 리뷰 보고서`, base/head SHA 포함)을 따르고 출처별로 절을 나눈다.
   - 검토 대상: 저장소·PR·구현자·위험도·base/head·fingerprint·정책 SHA·job/thread/turn·원문 SHA-256·ledger SHA-256
   - 1 자동 게시 차단 사유, 2 코드 지적 집계(unknown 포함), 3 리뷰어가 원문에 보고한 로컬 검사(주장, 환경 원인은 "확인 안 됨"), 4 job 로그의 명령·exit 코드, 5 표준 검사(Lint·Type Check·단위·Build·E2E·게이트·verify)별 job 실행 기록과 "기록 없음/확인 불가", 6 리뷰 완료 시점 ledger의 원격 CI 기록, 7 불확실성, 8 관리자 판단(판단 영역 marker 사이), 부록 원문의 게시용 비식별화 사본(Issue #49)
   - plugin은 이벤트 줄을 빈 줄 없이 쓰고, 리뷰어가 쓴 글(`Assistant message`·`Review output`·`Reasoning summary`·`Final output` 등)은 빈 줄과 제목 줄로 시작하는 블록으로 쓴다. 블록에는 끝 표시가 없어 이후 줄이 실제 이벤트인지 리뷰어 글인지 구분할 수 없다. 그래서 첫 블록 이후의 명령 형식 줄은 실행 기록으로 세지 않고 "확인 불가"로만 표시한다(PR #37 리뷰 지적). 명령·리뷰어 글·원문은 게시용으로 같은 형식 규칙에 따라 비식별화한다(Issue #49 이전에는 명령의 이 기기 홈 경로만 바꾸고 원문은 그대로 실었다).
   - 표준 검사 표(5절)는 명령 전체가 그 검사의 직접 실행일 때만 센다(`npm run lint`, `npm run test -- …`, 셸 감싸기 한 겹 허용). 검색 명령(`Select-String … 'npm run lint'`), 파이프·연결·리디렉션, 잘린 명령은 세지 않고 4절 전체 명령 표에만 남긴다(PR #37 리뷰 지적).
   - 표 칸의 `|`는 `\|`로 바꿔 결과 칸이 밀리지 않게 한다. 리뷰어 글·job 로그·기록 값은 모두 코드 표기(인라인 코드·물결 코드 블록) 안에 넣어 HTML·Markdown으로 해석되지 않게 한다(PR #50 후속).
   - 크기: GitHub 댓글 상한 65,536을 UTF-8 바이트로 보수 적용한다(한글·이모지도 바이트로 세므로 글자 수·UTF-16 어느 기준으로도 넘지 않는다). 초안은 관리자 판단 영역 상한 12,000바이트를 뺀 53,536바이트까지만 만든다. 명령 목록은 종류별로 80건까지 보여 주고, 넘으면 명령 목록을 생략한다. 원문 사본·지적·대상·marker는 자르지 않으며, 그래도 넘으면 초안을 만들지 않고 실패로 알린다.
   - 초안에는 `/review-gate`·`/merge-approve` 명령 줄이 없고, 통과 판단을 미리 채우지 않는다.
3. 세션이 끝난 뒤에도 같은 checkout에서 초안을 다시 만들 수 있다. 세션 ID·plugin 호출이 필요 없고, job 로그 사본이 없으면 "확인 불가"로 남긴다.

```text
npm run review:attention -- yoobilee/photo-selector <PR번호>
```

### 관리자 판단 이후

1. 관리자가 초안을 열어 기록을 확인하고(원문은 로컬 ledger에 있다) "8. 관리자 판단"의 marker 사이만 작성한다.
2. 게시 전에 작성한 초안 전체를 검사한다. `--confirm`과 같은 기준(근거 영역 재생성·대조, 판단 영역 규칙, 전체 크기, 개인정보·인증값)이며 GitHub에 쓰지 않고 파일 내용도 출력하지 않는다.

```text
npm run review:attention -- yoobilee/photo-selector <PR번호> --check-draft "<초안 경로>"
```

3. 검사를 통과한 파일을 **본인 계정으로 직접 게시**한다. 게시 후에는 댓글을 수정하지 않는다(수정하면 새 댓글로 다시 게시)(예: `gh pr comment <PR번호> --repo yoobilee/photo-selector --body-file "<초안 경로>"`). Agent는 이 명령을 대신 실행하지 않는다.
4. 게시한 댓글로 확인 문구를 준비한다. 이 명령은 GitHub에 쓰지 않는다.

```text
npm run review:attention -- yoobilee/photo-selector <PR번호> --confirm <게시한 보고서 댓글 URL 또는 ID>
```

5. 출력된 `confirmationPath` 파일(`/review-gate` 형식)을 확인하고 관리자가 직접 게시한다. High는 `/merge-approve`도 관리자가 직접 작성한다.

화면 출력의 파일 경로(`draftPath`·`confirmationPath`·`nextSteps`)는 실행 위치(저장소 루트) 기준 상대 경로다. ledger가 실행 위치 밖에 있어 절대 경로가 필요하면 그대로 쓰되 `localOnly` 항목으로 "이 기기에서만 쓰고 공유하지 말 것"을 표시한다. 그 밖의 진단 자료(검사 이름·unknown 발췌·명령·원문)는 경로·이메일·계정·인증값을 가린 값이다.

`--confirm`은 다음을 모두 만족할 때만 문구를 만든다. 하나라도 어긋나면 고정 안내만 출력하고 파일을 쓰지 않는다.

- 이 PR의 댓글이고, 작성자가 admin/maintain 권한의 사용자(`User`)다. 봇·쓰기 권한 사용자의 댓글은 거부한다.
- 게시 후 수정되지 않은 댓글이다(`created_at`과 `updated_at`이 같음).
- 현재 ledger·job 로그 사본·PR 설명으로 게시용 초안을 다시 만들어, 관리자 판단 영역 밖(marker·대상 SHA·지적·검사·job 기록·원문 사본과 그 hash)이 정확히 같다(줄 끝 공백만 무시). 로컬에 저장된 초안 파일은 믿지 않는다. 다른 대상·이전 head·다른 결과·이전 형식(v1)의 초안은 거부한다. 자세한 규칙은 아래 "리뷰 원문의 개인정보 노출 차단".
- 관리자 판단 영역이 규칙에 맞고, 판단 영역을 포함한 게시본 전체가 65,536바이트 이하이며 개인정보·인증값 형식이 없다.
- 같은 대상의 봇 보고서가 없고, 변경 요청 리뷰와 critical/high/medium 지적이 없다. unknown은 줄이지 않고 그대로 넣는다.
- 현재 HEAD의 필수 CI가 성공했고 workflow 출처가 맞다(`verifyEvidenceCi`).
- 만든 확인 내용이 기존 게이트 판정 함수(`decide`)에서 통과 조건을 만족한다.

확인 내용의 `evidenceHash`는 실제로 게시된 댓글 본문(줄바꿈 LF 정규화)에서 계산하므로 관리자가 판단 절을 작성해도 맞는다. 게이트가 실제로 읽는 확인(가장 최근 관리자 `/review-gate`)이 준비한 내용과 같을 때만 `already-confirmed`와 댓글 ID를 알려 주고 다시 게시하지 말라고 안내한다. 과거에 같은 내용이 있었어도 더 최근 관리자 확인이 덮었으면 다시 게시가 필요하다고 안내한다(PR #37 리뷰 지적).

### 유지한 경계와 한계

- 게이트·fingerprint·evidence hash·proof v2·브랜치 보호·봇 게시 경로는 바꾸지 않았다. 게이트는 지금처럼 관리자가 쓴 보고서와 `/review-gate`만 읽는다. 이 도구의 출력은 관리자 확인이 아니다.
- 관리자와 Agent가 같은 GitHub 인증을 공유하는 문제는 그대로다. 도구는 쓰기 API를 호출하지 않지만, 같은 인증으로 Agent가 직접 댓글을 쓰는 것을 기술적으로 막지는 못한다.
- job 로그는 차단 직후 같은 Claude 세션에서만 복사할 수 있다. 이미 정리된 기록(예: PR #34)은 "확인 불가"로 남는다. 로그의 명령 문자열은 96자에서 잘리고, 실패한 테스트 파일·원인은 로그만으로 특정되지 않는다. Windows에서는 명령이 `powershell.exe -Command '…'`로 감싸져 실제 명령이 잘리므로 표준 검사 표가 "기록 없음"으로 보일 수 있다(PR #37 실제 로그에서 확인). 관리자는 전체 명령 표를 함께 본다.
- ledger·job 로그·초안은 로컬 미인증 자료다. 관리자가 원문과 실행 기록을 직접 확인해야 한다.
- CI workflow 자체를 바꾸는 PR은 `verifyEvidenceCi`가 출처를 확정하지 못해 `--confirm`이 거부한다. 이때는 초안을 참고해 기존 수동 절차로 `/review-gate`를 작성한다.
- 초안 marker는 현재 판정 기록에서 계산한다. 판정 기록이 바뀌면 marker가 달라지므로 초안을 다시 만들어 게시한다. `--recover`로 복구 기록을 새로 만드는 경로는 4차에서 없앴다.

## 리뷰 원문의 개인정보 노출 차단 (Issue #49, 49-A)

### 문제

리뷰 원문에는 리뷰어가 본 파일의 절대 경로가 들어갈 수 있다(실제 로컬 ledger 21개 중 5개에 사용자 홈 경로). 기존 관리자 초안은 `--confirm`이 "원문 전체 포함"을 검사했기 때문에 원문을 그대로 부록에 실었다. 관리자가 초안을 그대로 게시하면 공개 저장소에 계정 이름이 남고, 경로를 가리면 `--confirm`이 거부해 비식별화와 확인이 충돌했다. 봇 게시 경로도 원문을 그대로 GitHub Actions로 보냈다. 실제 원격 게시 기록(PR #30~#48)에서는 노출이 확인되지 않았다.

### 해결

1. **비식별화 규칙**(`.github/scripts/review-privacy.mjs`, 처음 `photo-selector-redaction:v1`, PR #50 후속에서 v2): 입력 글과 고정 규칙에만 의존한다. 실행 기기·OS·홈 경로와 무관하게 같은 결과다.
   - 경로: Windows(`X:\Users\<계정>`, `Documents and Settings`, 슬래시·혼합 구분자·대소문자·공백 있는 계정·JSON 이스케이프·`\\?\` 접두·file URI·URL 인코딩), POSIX(`/home/<계정>`, `/Users/<계정>`, `/var/home/<계정>`, `/root`), WSL(`/mnt/<드라이브>/Users/<계정>`, `\\wsl$\…`·`\\wsl.localhost\…`·`//wsl.localhost/…`)는 계정 이름까지를 `~`로 바꾼다. 그 뒤의 상대 경로·줄 번호는 남긴다.
   - 계정: `DESKTOP-…\<계정>`·`AzureAD\<계정>` 형식은 `<domain-account>`, 이메일은 `<email>`, `user_id: <숫자 포함 값>`·`org-…` 같은 계정 식별자는 `<account-id>`로 바꾼다.
   - 인증값(GitHub·OpenAI·Google·npm·Slack·AWS 토큰, 개인 키, Bearer·Basic 인증, JWT, URL 안 비밀번호)은 바꾸지 않고 **차단**한다.
   - 지적 심각도·위치·검사 결과·실패 상태는 바꾸지 않는다. 판정은 항상 비식별화 전 원문으로 한다.
2. **관리자 초안(v2)**: 원문을 싣지 않는다. 부록은 게시용 비식별화 사본이며 원문 SHA-256, 게시용 사본 SHA-256, 규칙 버전, 종류별 치환 개수를 함께 쓴다. 리뷰어 환경 원인 주장·unknown 발췌·검사 이름·job 로그 명령 등 근거 영역 전체에 같은 규칙을 적용한다. 원문과 원문 hash는 로컬 ledger에만 그대로 있다.
   - 6절 원격 CI는 초안 생성 시점의 현재 상태가 아니라 리뷰 완료 시점에 ledger에 남은 값이다. 그래서 초안은 ledger·job 로그 사본·PR 설명만으로 정해지고, 언제·어느 기기에서 만들어도 같다.
   - 마지막에 게시본 전체를 검사한다. 인증값은 비식별화 전 글에서도 찾고, 게시본은 형식 규칙과 이 기기의 홈 경로·계정 이름·호스트 이름까지 찾는다. 걸리면 초안 파일을 만들지 않고 `adminDraft.state: privacy-blocked`(또는 `review:attention` 실패)로 종류별 개수만 알린다. 발견한 값은 출력하지 않는다.
3. **`--confirm`의 무결성 확인**: 저장된 초안 파일을 믿지 않는다. 시점별로 고정된 값과 다시 확인하는 값을 나눈다.

   | 값 | 고정 시점 | `--confirm`에서 |
   |---|---|---|
   | 원문·원문 hash·저장 판정·검사 기록·ledger의 원격 CI 기록 | 리뷰 완료(ledger) | 공통 로더가 ledger hash·원문 hash·계약을 검증하고 초안을 다시 만드는 데 쓴다 |
   | job 로그 사본 | 사본 저장 | 로그 hash와 ledger의 job·원문을 대조하고 초안을 다시 만드는 데 쓴다 |
   | PR 대상(base/head/fingerprint/정책)·PR 설명의 위험도·구현자 | 확인 시점 | 현재 값으로 다시 조회한다 |
   | 현재 HEAD 필수 CI·게시자 권한·댓글 수정 여부·봇 보고서 유무 | 확인 시점 | 현재 상태로 다시 확인한다 |

   - 다시 만든 초안과 게시된 댓글을 관리자 판단 영역(`<!-- photo-selector-admin-judgement:start -->`~`<!-- photo-selector-admin-judgement:end -->`) 밖에서 정확히 비교한다. 원문 hash만 같고 지적·검사·job 기록·원문 사본·근거 줄이 달라지면 거부한다.
   - 판단 영역 규칙: marker는 각각 정확히 한 번(같은 이름의 변형 포함), 각자 한 줄, 시작이 먼저다. 영역 내용은 아래 "후속 보강"의 허용 목록을 따른다.
   - 게시 후 수정한 댓글은 거부한다. 확인 뒤의 수정은 지금처럼 게이트의 근거 digest가 막는다.
   - `evidenceHash`는 게시된 본문에서 계산하고, proof v2·게이트 판정 함수는 바꾸지 않았다.
4. **봇 게시 경로의 로컬 차단**: 형식 검사는 판정 단계에서 `privacy` 차단 사유로 추가되어(`review-privacy-needs-attention`, 종료 코드 2) 관리자 초안으로 넘어간다. parser의 지적·unknown·검사 실패 판정은 그대로 두고 따로 더한다. 판정을 통과한 결과도 dispatch 직전에 이 기기의 홈·계정·호스트 이름까지 다시 검사하고, 실제 요청 JSON(직렬화 바이트와 모든 문자열)은 `review-evidence-cli`가 임시 요청 파일·게시 기록(`publicationRequested`)·`gh workflow run` 전에 한 번 더 검사한다. 걸리면 GitHub로 0회 보내고 ledger는 그대로 둔다. `review:publish`와 `review:prepare --dispatch`가 모두 이 경로만 쓴다. 비식별화한 사본을 원문인 것처럼 보내지 않는다.

### 호환성

- 이전 형식(v1) 초안 파일은 지우거나 바꾸지 않는다. `--confirm`은 v1 초안을 `review-attention-draft-outdated`로 거부하고, 새 초안은 다른 파일 이름으로 만든다.
- 결과 형식(v3)·parser 버전(v4)·서버 게시 모듈(`publicationModules`)·게이트·workflow는 바꾸지 않았다. 개인정보가 없는 정상 결과의 요청 형식과 게시 흐름은 같다.
- 로컬 ledger 21개 재생(읽기 전용): `privacy` 차단 추가 5개(PR #30·#37·#48, 모두 이미 다른 사유로 차단), 다른 차단 사유·판정·자동 게시 여부 변화 0개, 파일 변경 0개.
- 롤백: 이 변경을 revert하면 이전 초안 형식과 판정으로 돌아간다. 새로 생기는 로컬 파일은 v2 초안뿐이다.

### 후속 보강 (PR #50 Native 리뷰 지적과 교차 검토)

PR #50의 Native Codex 리뷰(head `ff7b6e0`)가 High 1건·Medium 2건을 지적했고, 모두 실제 결함으로 재현됐다. 같은 유형의 교차 검토 항목도 함께 고쳤다.

1. **진단 출력의 개인 키(High)**: 기존 화면 가림은 `-----BEGIN … PRIVATE KEY-----` 머리 줄만 바꿔 키 본문과 END 줄이 화면에 남았다(초안·dispatch는 머리 검출로 이미 차단). 이제 BEGIN부터 같은 종류의 END까지 블록 전체를 `<secret:private-key>`로 바꾼다(여러 줄·여러 블록·CRLF·LF·JSON 이스케이프·문자열 안). END 없는 BEGIN, BEGIN 없는 END, 종류가 다른 END, PuTTY 키 파일처럼 범위를 확정할 수 없거나, 가린 뒤에도 인증값 형식(인코딩된 형식 포함)이 남으면 그 진단 문자열 전체를 표시하지 않는다. 객체는 값과 키를 모두 가리고, 배열 원소에 걸친 키는 BEGIN 원소부터 END 원소까지(END가 없으면 끝까지, 앞선 BEGIN 없는 END는 그 앞 원소까지) 가린다. 원문에 키 표시가 있으면 발췌에 남은 키 본문처럼 보이는 글(40자 이상 base64 연속)도 가린다. 인증값은 계속 비식별화하지 않고 외부 전송을 차단한다. 원본 ledger·job 로그는 로컬에 그대로 둔다.
2. **Windows 계정 이름 일부 노출(Medium)**: 공백 있는 계정 뒤에 경로 구분자가 없거나, 4낱말 이상, 작은따옴표·괄호가 든 이름에서 이름 일부(`~ Smith`, `~'brien`, `~(2)`)가 남고 최종 검사도 통과했다. 이제 계정 이름은 다음처럼만 끝을 확정한다. 한 칸씩 띄운 여러 낱말 바로 뒤에 경로 구분자나 경로를 닫는 따옴표·백틱이 오면 그 앞까지 전부, 낱말 하나 뒤에 같은 줄의 다음 낱말·짝 없는 괄호가 오지 않으면 그 낱말까지 계정이다. 작은따옴표는 글자 사이, 괄호는 짝이 맞을 때만 이름에 포함한다. 끝을 확정할 수 없으면 이름 일부만 가리지 않고 같은 줄에 이어지는 낱말까지 `~<account-withheld>`(도메인 계정은 `<domain-account>`)로 가린다(`ambiguous-account`). 게시용 사본의 문장 일부가 사라질 수 있지만 이름 조각은 남지 않는다. Windows 드라이브·UNC·WSL UNC 안의 Windows 마운트·WSL 마운트·Git Bash(`/c/Users`)·Cygwin·macOS 볼륨(`/Volumes/<볼륨>/Users`)·드라이브 없는 `/Users`에 같은 규칙을 쓴다. Linux 홈(`/home`)은 계정 이름에 공백이 없어 낱말 하나다. (`76f35d6`의 방식이다. 이름 글자를 열거해 같은 유형의 누락이 남았고, 아래 "재검토 후속"에서 폴더 이름 전체를 읽는 방식으로 바꿨다.)
3. **관리자 판단 영역 Markdown(Medium)**: 코드 블록 시작·끝 줄 수의 홀짝만 보던 검사를 없애고 허용 목록으로 바꿨다. 여러 줄 코드 블록은 지원하지 않는다.
   - 허용: 일반 문장, 간단한 목록(`-`, `*`, `+`, `1.`, `1)`, 들여쓰기 0~3칸)과 할 일 상자(`[ ]`, `[x]`), 같은 줄 안의 굵게·기울임·취소선(`~~`)·짝이 맞는 인라인 코드, `https://github.com/` 주소(첨부·assets 제외).
   - 거부: 코드 블록(백틱·물결 3개 이상), 4칸 이상 들여쓰기, 제목(목록 안 포함), setext 제목, 구분선, 인용문, 표(`|`), HTML·자동 링크(`<`, `>`), HTML 엔티티, 대괄호(링크·참조 링크·링크 정의·이미지·각주), 수식(`$`), 다른 주소(외부·추적 이미지 포함), 예약된 marker 이름(대소문자·구분자 변형 포함).
   - 문자 허용 목록: 출력 가능한 ASCII, 한글 음절·호환 자모(채움 문자 제외), CJK 한자, 자주 쓰는 문장 부호·화살표·원 숫자·확인 기호. 탭·제어·방향 제어·폭 없는 문자·결합 문자·전각·키릴 문자 같은 유사 문자는 거부한다.
   - 위반하면 `--check-draft`·`--confirm` 모두 거부하고 위반 종류만 고정 문구로 알린다.
4. **추가 탐지(교차 검토)**: 게시용 비식별화는 원문 전체를 디코딩하지 않고 구분자의 알려진 표기를 직접 찾는다(JSON `\u005c`·`\u002f`, 이중 URL 인코딩 `%255C`, 전각 `＼`·`／`·`：`, HTML 엔티티 `&#92;`·`&#x5c;`·`&bsol;`). 일반 UNC 공유 아래 `Users\<계정>`(호스트·공유 이름까지), `~<계정>/…`, `/export/home`·`/usr/home`도 가린다. 검사는 원문과, 알려진 인코딩(JSON `\u`·HTML 엔티티·URL 인코딩·유니코드 NFKC)을 한 겹씩 최대 3번 푼 탐지용 사본을 함께 본다. 탐지용 사본은 게시용 글을 바꾸지 않는다. 3번 풀어도 계속 바뀌면 확인할 수 없어 `encoding-depth`로 차단한다. 규칙에 없는 인코딩으로 남은 개인정보는 탐지용 사본이 찾아 초안 생성을 차단한다.
5. **과도한 비식별화**: SSH Git 주소의 서비스 계정(`git@github.com:owner/repo`, `ssh://git@host/…`)은 이메일로 바꾸지 않는다. 콜론 뒤가 공백이거나(`git@회사.com: …`) 다른 사용자 이름이면 지금처럼 이메일로 본다.
6. **크기**: 위 "크기" 항목처럼 UTF-8 바이트로 검사하고, 판단 영역을 포함한 게시본 전체도 `--check-draft`·`--confirm`에서 65,536바이트 이하인지 확인한다(`review-attention-comment-too-large`). 원문·지적을 잘라서 맞추지 않는다.
7. **화면 출력의 경로**: 로컬 실행에 필요한 파일 경로는 상대 경로로 쓰고, 절대 경로가 필요할 때만 `localOnly` 공유 금지 표시를 붙인다. 오류 처리 경로는 원시 오류 메시지를 출력하지 않고 고정 문구·검출 종류·위반 종류만 쓴다.

이 보강으로 의도적으로 바뀐 기존 동작: 끝을 확정할 수 없는 도메인 계정 뒤 낱말까지 가림, 끝 줄 없는 개인 키 머리가 든 진단 글 전체 생략, 초안 근거 영역 기록 값의 코드 표기, 초안 크기 기준(글자 → 바이트), 비식별화 규칙 v2. 로컬 ledger 22개(PR #50 ledger 포함) 재생에서 차단 사유·판정·자동 게시 여부·지적·검사 실패는 모두 같았고 파일 변경은 0개였다.

### 재검토 후속 (PR #50 Native 리뷰, head `76f35d6`)

`76f35d6` 리뷰가 Medium 1건을 지적했다. 연속 작은따옴표(`O''Brien`)나 `+ , ; = [ ]`가 든 계정 폴더 이름이 일부만 가려지고(`~''Brien`, `~+Smith`), 이 기기 홈을 줘도 최종 검사가 통과했다. 원인은 계정 이름에 쓸 수 있는 글자를 열거한 정규식이었다. 열거에서 빠진 글자에서 이름이 끝난 것으로 보아 나머지가 남았다. 특수문자를 열거에 더하는 대신 방식을 바꿨다.

1. **계정 폴더 이름 전체 읽기**(`accountExtent`): 앞부분(`C:\Users\`, UNC·WSL·`/Users`·`/home`·`DESKTOP-…\`·`~`)은 정규식으로 찾고, 계정 이름은 스캐너가 다음 경로 구분자(인코딩 표기 포함)까지 전부 읽는다. 공백·줄바꿈과 Windows 폴더 이름에 쓸 수 없는 글자(제어 문자, `: * ? " < > |`, 인코딩된 콜론)에서도 끝난다. 그 밖의 글자(문장 부호·유니코드·`%XX`·HTML 엔티티·JSON `\u0027` 같은 이스케이프)는 모두 이름으로 읽는다.
   - 공백 뒤 낱말: Windows·macOS 형식은 같은 줄의 다음 낱말을 이어 읽는다(다른 경로의 드라이브·file URI·URL·도메인 계정 머리·`~`에서 멈춤, 앞에 여는 따옴표·백틱이 붙어도 같음). 이어 읽은 낱말 뒤에 경로 구분자나 이름에 쓸 수 없는 글자가 오면 거기까지가 계정(`~`)이다. 아니면 끝을 알 수 없어 이어 읽은 낱말 전체를 `~<account-withheld>`로 가린다. 쉼표·작은따옴표·백틱은 이름에 쓸 수 있어 끝으로 확정하지 않는다.
   - 구분자가 바로 뒤따르지 않는 끝에서만 끝의 닫는 문장 부호(`` ` ' ) ] } . , ; ! _ ``)를 이름 밖으로 남긴다. 글자·숫자는 남기지 않으므로 이름이 이 부호로 끝나도 글자 조각은 남지 않는다.
   - Linux 홈(`/home`·WSL `home`)과 `~계정/…`은 공백 없는 한 덩어리를 읽고, Windows에서 금지된 `* ? " < > |`도 이름으로 읽는다(Linux 사용자 이름에는 공백이 없고, 홈 경로에는 passwd 구분자 `:`가 없다). `~계정/…`은 바로 뒤에 구분자가 있고, 숫자로 시작하지 않으며 글자를 포함할 때만 계정으로 본다(`~200ms/frame` 제외).
2. **앞부분 인코딩**: UNC 시작(`%5C%5C`, `\u005c\u005c`, 전각·엔티티), `wsl$`(`%24`, `\u0024`), `\\?\`, file URI, 이중 URL 인코딩 도메인 구분자를 구분자와 같은 인코딩으로 받는다. 인코딩된 구분자(`%5C`, `\u005c`) 바로 뒤의 드라이브 문자도 찾는다.
3. **이 기기 계정 조각 검사**: 계정 이름을 공백뿐 아니라 문장 부호에서도 나눠 조각마다 찾는다(`O''Brien` → `Brien`). 로그인 이름에 흔한 하이픈·마침표·밑줄로는 나누지 않는다(`code-reviewer`의 `reviewer` 오탐 방지).
4. **검증**: 고정 시드 조합 2,856건(경로 형식 11 × 끝 표현 11 × 인코딩 8 × 이름 3, 이름에 문장 부호·공백·유니코드)에서 이름 조각 0, 최종 검사 차단 0, 멱등. 같은 조합을 `76f35d6`에서 돌리면 2,048건이 실패하고 그중 292건은 이름 조각이 남은 채 최종 검사를 통과했다. 20만 자 입력에서 비식별화와 검사는 각각 100ms 미만이었다. 다만 이 측정은 경로 구분자만 길게 이어진 입력을 다루지 않았고, 그런 입력의 지수 시간 역추적은 `a5ff2e8` 리뷰에서 지적됐다(아래).

이 수정으로 바뀐 기존 기대값(4건): 쉼표 뒤 낱말이 이어지는 계정(`tester, then`, `DESKTOP-…\tester, now`)과 작은따옴표·백틱으로 닫힌 경로는 뒤 낱말까지 `~<account-withheld>`·`<domain-account>`로 가린다. 짝 없는 괄호 이름(`john(2`)은 한 낱말 계정 `~`가 된다. 로컬 ledger 23개(`76f35d6` 리뷰 ledger 포함) 재생에서 판정 변화 0, 파일 변경 0이다. `76f35d6` 리뷰 ledger의 이전 초안에 남던 리뷰어 인용 예시 이름 조각은 사라졌다.

### 정규식 역추적 방지 (PR #50 Native 리뷰, head `a5ff2e8`)

`a5ff2e8` 리뷰가 Medium 1건을 지적했다. `Users`가 없는 `C:` 뒤에 역슬래시가 길게 이어지면 `${sep}+`가 지수 시간으로 역추적했다. 역슬래시 40개에서 처리가 5초를 넘었고, 비식별화·최종 검사·진단 출력은 모두 동기식이라 예외 처리로도 중단할 수 없다. 49-A 최초 구현(`ff7b6e0`)부터 있던 결함이다.

1. **원인**: 구분자 토큰 하나(`sep`)가 같은 글을 여러 방법으로 읽었다. JSON 이스케이프 역슬래시 `\\`와 `\/`는 한 토큰으로도, `\` 두 개나 `\`+`/`로도 읽을 수 있었다. 그래서 반복(`${sep}+`) 뒤 필수 부분이 없어 실패하면 나누는 방법을 모두 다시 시도했다.
2. **수정(토큰 모호성 제거)**: `\`와 `/`는 한 글자씩만 한 토큰으로 읽는다. `\\`·`\/`는 반복이 두 토큰으로 읽는다. `\` 뒤의 `u005c`·`u002f`는 함께 읽는다. 다음 토큰은 `u`로 시작하지 않으므로 다른 분할이 생기지 않는다. 나머지 표기(URL 인코딩·전각·HTML 엔티티)는 첫 글자부터 서로 다르다.
   - 반복 횟수가 고정된 곳은 그대로 받도록 고쳤다. file URI는 `//`와 JSON `\/\/`을 위해 구분자 2~4개를 받는다. 긴 경로 접두 끝 구분자는 1~2개를 받는다.
   - 절차적 스캐너로 바꾸는 방법도 비교했다. 기존 지원 형식과 결과가 달라질 위험이 크고 변경 범위가 넓어 채택하지 않았다. 계정 폴더 이름은 이미 스캐너(`accountExtent`)가 읽는다.
3. **같은 유형 점검에서 함께 고친 것(재현 근거 확보)**:
   - **`file:` 뒤 구분자 반복**: `(?:file:${sep}*)?${sep}+mnt…`처럼 두 반복이 이어져, 나누는 위치마다 다시 시도해 제곱 시간이 걸렸다. `file:` 뒤 6만 4천 개에서 5초를 넘었다. 반복을 하나만 남겼다.
   - **긴 구분자 열에서 다시 시작**: 위치마다 다시 시작해 제곱 시간이 걸렸다. 경로 시작 조건에 "구분자 표기(전각·엔티티 포함) 바로 뒤가 아님"을 더했다. 토큰 수정만 적용하고 이 조건을 빼면 전각·엔티티 구분자만 이어진 글이 4,000개에서 약 0.25초, 16,000개에서 5초를 넘었다. 수정 전 코드에서는 탐지 사본의 호환 문자 정규화로 역슬래시 열이 되어 위 지수 시간 결함과 겹쳐 64개에서 넘었다.
   - **`user_id` 뒤 공백**: `\s*["']?\s*`는 따옴표가 없으면 공백을 두 `\s*`로 나누는 방법마다 다시 시도해 제곱 시간이 걸렸다. 공백 6만 4천 개에서 5초를 넘었다. 공백·따옴표를 한 가지로만 읽게 바꿨다.
   - **macOS 볼륨 이름 칸**: `/Volumes/<볼륨>/Users/<계정>`의 볼륨 이름 칸(`[^…\/\\]{1,64}?`)이 `/`·`\` 밖의 구분자 표기(`%5C`·전각·엔티티)를 받아 앞뒤 `${sep}+`와 겹쳤다. 수정 전 코드에서는 `／Volumes` 뒤 전각 구분자 64개에서 5초를 넘었고, 구분자 토큰·시작 조건을 고친 뒤에도 공백 뒤 `／Volumes`와 전각 구분자 1,000개에서 약 0.26초, 8,000개에서 5초를 넘었다(제곱 시간). 볼륨 이름 칸은 그대로 두고 앞뒤 구분자 열을 한 번에 끝까지 읽고 돌려주지 않게 했다(전방 탐색 캡처 + 역참조). 구분자 표기만으로 된 볼륨 이름(`/Volumes/＼/Users/…`)도 이전처럼 가리려고, 구분자 열 바로 뒤가 `Users`면 볼륨 이름 없이도 가린다. 그래서 `/Volumes/Users/<계정>`도 새로 가린다(가리는 쪽으로만 넓어짐).
   - **문제없음 확인**: 이메일·git 주소·URL 인증 정보·Bearer·개인 키 머리, 인코딩 탐지 사본(디코딩은 최대 `maxDecodeRounds`회), 계정 스캐너·`~` 규칙, 진단 출력(`maskDeep`) 배열·중첩, 관리자 판단 영역 검사(12,000바이트 상한 먼저 확인)는 선형이거나 크기가 제한된다.
4. **검증**:
   - 측정 스크립트의 36개 입력 형태(드라이브·UNC·WSL·file URI·긴 경로 접두·도메인 계정 × 역슬래시·슬래시·JSON·URL·이중 URL·유니코드 이스케이프·전각·엔티티·혼합 구분자, 경로가 완성되지 않는 입력과 정상 문장 포함)를 길이 8~64,000 단위로 늘리며 별도 프로세스에서 쟀다. 수정 후 64,000 단위에서 모든 형태가 250ms 이하이고, 4배 길이에 시간도 약 4배 이하로 늘었다. 수정 전에는 이 중 19개 형태가 제한 시간(5초)을 넘었다.
   - 기존 비식별화 결과: `a5ff2e8` 코드와 새 코드에 같은 입력 6,883개를 넣어 비식별화·최종 검사·진단 출력을 비교했다. 입력은 고정 시드 조합 6회분, 테스트 파일의 문자열, 로컬 ledger·job 로그 원문이다. 차이는 위 `/Volumes/Users` 확장을 확인하는 테스트 문자열 1개뿐이다.
   - 회귀 테스트(`review-privacy.test.mjs`): 별도 프로세스(강제 종료 60초)에서 16,000자와 64,000자 두 크기를 잰다.
     - 기준 1: 64,000자 처리가 1,500ms 이하여야 한다. 수정 후 로컬 최댓값 약 60ms의 약 25배 여유다.
     - 기준 2: 큰 입력이 작은 입력의 8배 + 250ms 이하여야 한다. 선형이면 약 4배, 제곱이면 약 16배이므로 8배로 선형만 통과시킨다. 250ms는 작은 값의 타이머·GC 잡음 흡수용이다.
     - 경로가 완성되지 않는 입력은 바꾸지 않아야 한다.
     - `a5ff2e8` 코드에서는 첫 입력(역슬래시 반복)에서 강제 종료되어 실패한다.
   - 로컬 ledger 24개(`a5ff2e8` 리뷰 ledger 포함) 재생: 판정 변화 0, 초안 변화 0, 파일 변경 0.

### 인증값 탐지·진단 출력 보완 (PR #50 Native 리뷰, head `cdb3250`)

`cdb3250` 리뷰(사용량 한도로 중단된 1차 시도 뒤 관리자 승인으로 미완료 ledger를 보존 폴더로 옮기고 다시 실행)가 High 1건·Medium 1건을 지적했다. 둘 다 49-A 최초 구현부터 있던 결함이다.

1. **High: Basic 인증값 표현 차이**
   - 재현: 헤더 이름 바로 뒤에 따옴표가 오는 JSON(`{"Authorization":"Basic …"}`)에서 규칙이 맞지 않았다. 최종 검사·진단 마스킹·전송 전 검사·`--check-draft`를 모두 통과했다. 이스케이프 JSON, 작은따옴표 객체, 배열 쌍, 이스케이프 줄바꿈(`\n`), 헤더 이름 없는 값, 객체 키/값 분리도 같았다(가짜 값 18개 표현 중 9개는 검사를 모두 통과, 원소 분리 1개는 검사는 막았지만 진단 출력에 값이 남음).
   - 원인: 규칙이 `Authorization` 바로 뒤의 `:`·`=`만 받았다. 표현 방식(따옴표·이스케이프·키/값 분리)마다 헤더 이름과 값 사이의 글자가 달라진다.
   - 수정: 헤더 이름 뒤 따옴표(JSON 이스케이프 따옴표 포함)·`:`·`=`·`,`와, 이름과 값 사이의 공백·줄바꿈·이스케이프 줄바꿈·따옴표를 받는다. 헤더 이름이 없어도 `Basic` 뒤 값이 base64 모양(4의 배수 길이, 숫자·`+`·`/`·`=` 또는 소문자 뒤 대문자 포함)이면 찾는다. 일반 문장(`Basic auth is used` 등)은 찾지 않는다. 인증값은 디코딩하지 않는다. 구분 기호 반복은 서로 겹치지 않게 써 역추적을 만들지 않는다.
2. **같은 유형 점검에서 함께 고친 것**:
   - **이스케이프 슬래시 URL 인증 정보**: JSON 이스케이프 슬래시(`:\/\/`) 뒤에 사용자 이름·비밀번호가 오고 호스트가 이메일 모양이 아니면(예: localhost와 포트) 어떤 규칙에도 걸리지 않아, 게시용 비식별화·진단 출력·전송 전 검사를 모두 통과했다. `:\/\/`(이중 이스케이프 포함)를 받는다.
   - **축약된 발췌의 인증값 일부**: parser 발췌(197자)가 인증값 중간을 자르면 남은 앞부분은 형식이 깨져 단독으로 찾을 수 없다. 진단 출력에 GitHub 토큰 앞 16자까지 남았다. 이제 `maskDeep`이 원문(context)·출력 자료 전체(문자열 목록·JSON 직렬화)에서 찾은 인증값의 값 조각(8자)을 기억하고, 가린 뒤에도 조각이 남은 글은 전체를 생략한다. 원소에 나뉜 인증값도 나뉘기 전 글을 context로 넘기면 찾는다.
   - Basic 외 기존 형식(GitHub·API·Google·npm·Slack·AWS 토큰, Bearer, JWT, URL 인증 정보, 개인 키)은 JSON·이스케이프 JSON·이중 이스케이프에서 이미 찾았다(36개 조합 확인).
3. **Medium: 여러 명령 기록에 나뉜 개인 키**
   - 재현(즉석 생성 일회용 키): 시작 표시·본문·끝 표시가 서로 다른 명령 기록에 있으면 명령별 마스킹이 표시만 가리고 본문은 그대로 출력했다. 4가지 형태 모두에서 wrapper 출력·`review:attention` 출력에 본문이 남았다. 표시가 리뷰어 글 블록에만 있고 본문이 실패 명령에 있으면 관리자 초안도 본문을 실은 채 만들어졌다(같은 유형 추가 확인).
   - 원인: 민감 정보 판단을 명령별로, 요약(실패 명령 20건 추출) 뒤에 했다. 키의 범위를 알려 주는 표시가 다른 기록에 있으면 본문만으로는 키를 알 수 없다.
   - 수정: 명령별로 나누기 전 원본 job 로그 전체의 인증값 종류를 남기고(값은 남기지 않음), 요약·축약 전에 전체 기록(명령·완료 기록 없는 명령·확인 불가 줄)으로 판단한다(`jobLogSecretContext`). 개인 키 표시가 어디든 있거나, 기록을 이어야만 찾는 인증값이 있으면 진단 출력은 명령 글을 모두 생략하고(`commandsWithheld`, 개수·상태는 유지), 관리자 초안은 최종 검사에서 차단한다. 표시만 지우고 본문을 남기는 처리는 하지 않는다.
4. **검증**:
   - 새 테스트: `cdb3250` 코드에서 review-privacy 3건, review-attention 2건 실패, 수정 후 통과. 기존 테스트 기대값은 바꾸지 않았다.
   - `cdb3250` 코드와 새 코드에 같은 입력 7,015개(고정 시드 조합·테스트 문자열·로컬 ledger·job 로그 원문)를 넣었다. 비식별화·최종 검사·진단 출력 차이는 0이다. 실제 job 로그 20개에서 명령 생략은 0건이다.
   - 로컬 ledger 25개 재생: 판정·초안 변화 0, 파일 변경 0.
   - 성능: 새 규칙 입력 7개를 포함한 43개 형태가 64,000 단위에서 모두 280ms 이하이고 선형이다. 성능 회귀 테스트에 5개를 더했다(38개).

### 미완료 명령의 인증값 노출 방지 (PR #50 Native 리뷰, head `386f7c2`)

- 재현: 관리자 초안 4절은 완료 기록 없는 명령·확인 불가 줄을 160자로 축약해 실었다. 긴 명령의 축약 경계가 URL 인증 정보 중간에 오면 형식이 깨져 최종 검사·`--check-draft`가 남은 비밀번호 앞부분을 찾지 못했다(가짜 값으로 `cdb3250`·`386f7c2` 모두 재현).
- 수정: 이 두 항목은 원문 대신 **개수만** 쓴다. 세부 내용은 관리자가 로컬 job 로그 사본(`<ledger>.job-log.json`)에서 직접 확인한다. 탐지 규칙·조각 비교는 늘리지 않았다.
- 유지: 원본 ledger·job 로그 사본은 바꾸지 않는다. 초안을 다시 만들어 대조하는 `--check-draft`·`--confirm`과 근거 hash 등 기존 증거 검증 계약은 그대로다. 완료 기록 명령 표는 축약하지 않아 최종 검사가 전체 글을 본다.
- 검증: 새 재현 테스트는 `386f7c2` 코드에서 실패하고 수정 후 통과한다. 기존 기대값 1건(미완료 명령 원문 표시)을 개수 표시로 바꿨다.

### 한계

- 인증값 형식 규칙은 위에 적은 형식만 찾는다. 조각 검사는 원문·출력 자료에서 이미 찾은 인증값의 8자 이상 조각만 찾으므로, 8자 미만 조각이나 원래 형식을 어디서도 찾을 수 없는 인증값은 막지 못한다. 헤더 이름 없는 `Basic` 값 규칙은 `Basic` 뒤에 숫자가 섞인 8자 영문 낱말처럼 base64 모양인 일반 낱말도 인증값으로 보고 막는다(더 막는 쪽).
- 형식 규칙은 위에 적은 형태만 찾는다. 알 수 없는 형식의 개인정보(`Users` 밖 프로필 폴더(예: `D:\Profiles\<계정>`), 다른 기기의 임의 `DOMAIN\user`, 경로 구분자가 뒤따르지 않는 `~계정`, 사진 파일 이름의 사람 이름, 자유 서술 속 이름 등)를 모두 찾는다고 보장하지 않는다. 이런 형식은 이 기기의 홈 경로·계정(공백·문장 부호로 나뉜 조각마다)·호스트 이름과 같을 때만 차단된다. 이 검사는 보조 수단이며, 4자 미만이거나 흔한 이름(`user`, `admin`, `runner` 등)은 낱말 검사에서 뺀다. 관리자는 게시 전 초안을 직접 확인한다.
- 끝을 확정할 수 없는 계정 이름은 이어지는 낱말까지 가려 게시용 사본의 문장 일부가 사라질 수 있다. 원문은 로컬 ledger에 있다.
- 성능 회귀 테스트는 알려진 38개 입력 형태의 증가 추세를 확인한다. 모든 입력에서 선형임을 증명하지는 않는다.
- 서버 측 보호는 아직 없다. 로컬 wrapper를 거치지 않은 요청(수동 `gh workflow run` 등)은 서버가 원문을 그대로 게시한다. 서버 검사와 게이트 연동은 후속(49-B)이다.
- 현재 main 게이트(`decide`)는 보고서 제목·대상 SHA·본문 hash·관리자 확인만 보며, 게시된 보고서가 ledger에서 다시 만든 보고서와 같은지·판단 영역 규칙을 지켰는지 검증하지 않는다. 근거 영역 대조·판단 영역 규칙·개인정보 검사는 로컬 `--check-draft`·`--confirm`에만 있으므로, 이 도구를 거치지 않고 작성한 `/review-gate`는 막지 못한다. 서버 측 재검증은 49-B 범위다.
- 관리자가 직접 게시하는 과정 자체는 기술적으로 통제할 수 없다. 관리자와 Agent가 같은 GitHub 인증을 공유하는 문제도 그대로다.

## unknown 원인 진단과 job 실행 기록 대조 (Issue #41)

### 문제

PR #28·#30·#34·#37·#40에서 Codex native 리뷰는 완료됐고 코드 지적(critical/high/medium)도 없었지만 `unknown: 1`로 자동 게시가 반복 차단됐다. 관리자는 매번 원문을 직접 읽어 왜 unknown인지 찾아야 했다. PR #40 최종 job에는 exit 1인 명령 2건이 있었는데, 원문은 "… passed"라고만 적었다. 원문 문법만 넓히면 이런 리뷰가 원인을 모르는 채 자동 게시될 수 있었다.

### 원인 (로컬 ledger 원문을 현재 parser로 재현)

| 리뷰 | 원문 첫머리 | 차단 지점 | job 기록 |
|---|---|---|---|
| PR #30 재리뷰 `7c15203` | No actionable defects were identified in the changes. | 선언이 문법 밖. 선언을 받아도 "parser" 검사 어휘와 "full gate validation was limited by …"(검증 제한)에서 멈춤 | 사본 없음 |
| PR #34 `20a0887` | No actionable regressions found; … | 쌍반점으로 이어진 선언. 고쳐도 "one suite failed because the read-only environment …"(원인 문형 밖 실패)에서 멈춤 | 정리됨(확인 불가) |
| PR #37 최종 `1118f8f` | No actionable regressions were identified in the changes against the specified base. | 선언과 "the full verification suite"(검사 어휘 밖)만 문법 밖 | 명령 12건 모두 exit 0 |
| PR #40 첫 리뷰 `d011b44` | No actionable regressions were identified. | 선언 뒤 산문("Documentation content remains …"). "git diff --check reported only extra blank lines"(실패 보고)도 있음 | exit 1 명령 2건 |
| PR #40 최종 `b352c1f` | No actionable regressions were identified in the documentation reorganization or configuration changes. | 검토 범위를 좁히는 수식어가 붙은 선언. 고쳐도 백틱 없는 `git diff --check`, "checks of 74 local documentation links", "runtime tests"에서 멈춤 | exit 1 명령 2건(`git grep -n -F 'RE...`, `node --input-type=...`) |

다섯 건 모두 첫 문장(지적 없음 선언)에서 해석이 멈춰 뒤의 검사 문장은 하나도 기록되지 않았다. 차단 자체는 의도한 fail-closed 동작이었다. 다만 관리자에게는 "unknown 1"만 보여 어느 문장이 문법 밖인지 알 수 없었다.

PR #40 최종 job의 exit 1 명령 2건은 원인을 확인할 수 없었다. plugin 1.0.6은 native 리뷰를 `ephemeral: true` thread에서 실행해 Codex 세션 rollout을 남기지 않는다. job 로그에는 `shorten(item.command, 96)`으로 잘린 명령과 exit 코드만 쓰고 stdout/stderr는 쓰지 않는다. `git grep`의 exit 1은 "일치 없음"일 수 있지만, 명령이 잘려 뒤에 다른 명령이 연결됐는지 알 수 없어 확정할 수 없다.

### 비교한 개선안

| 안 | 내용 | 안전성 | 판단 |
|---|---|---|---|
| A. 진단·기록 대조 강화 | unknown 사유를 문장 위치와 함께 출력. 새 게시 요청 전 job 로그의 실패·미완료·확인 불가 명령을 차단 사유로 추가 | 게시 범위를 넓히지 않고 오히려 좁힌다. 서버 판정 변경 없음 | 채택 |
| B. 관찰한 안전 문형만 추가 | 실제 관찰한 "… were identified …" 선언과 검사 어휘 `verification`만 parser에 추가. 서버도 같은 parser를 쓴다 | 통과·미실행 주장만 새로 해석한다. 실패·검증 제한·범위 축소·산문은 계속 unknown. A와 함께 써야 원문과 job 기록이 상충할 때 막을 수 있다 | A와 함께 채택 |
| C. 구조화된 결과 | plugin의 `outputSchema`(review-output.schema.json)는 adversarial-review 전용이다. native `review/start`에는 구조화 결과·명령 출력 보존 옵션이 없다 | 리뷰어 종류·프롬프트가 바뀌어 프로젝트 검토 계약(native `/codex:review`) 변경이 필요하다. plugin 수정·자체 app-server 클라이언트는 범위 밖이다 | 보류(공식 지원 시 재검토) |

명령 전체·출력 보존은 공식 경로가 없다. plugin cache 수정, Codex 내부 DB·로그 조회, 별도 app-server 클라이언트 구현은 하지 않았다. 리뷰 원문만으로 "환경 문제"나 "검색 결과 없음"을 확정하지 않는다.

### 해결

1. parser에 `explainReviewText`를 추가했다. unknown마다 사유(`declaration-unrecognized`, `sentence-unrecognized`, `unexplained-check-failure`, `incomplete-review-phrase`, `malformed-badge`)와 해석이 멈춘 위치의 원문 발췌를 돌려준다. 사유 수는 항상 같은 parser가 계산한 `findings.unknown`과 같다. wrapper 출력(`interpretation.current.unknownReasons`), `review:attention` 출력과 관리자 초안 2절에 표시한다. 이전 parser로 저장한 결과와는 개수가 다를 수 있어 따로 표시한다(아래 "독립 검토 지적 반영" 3). 게시 결과 형식(v3)과 서버 검증은 바꾸지 않았다.
2. 관찰한 선언 `No actionable (defects|regressions) were identified[ in the changes[ against the specified base]].`와 검사 어휘 `verification`을 추가했다. 그 결과 PR #37 최종 원문은 `All 127 targeted tests`(통과), `the full verification suite`(미실행)로 해석된다. 미실행은 미실행으로 남는다. 범위를 좁힌 선언("in the documentation … changes"), "regressions identified"(동사 없음), 쌍반점 선언은 받지 않는다.
3. wrapper가 새 게시를 요청하기 전에 같은 job의 저장 기록(`result <job> --json`)만 조회해 로그 사본을 남기고 대조한다. 리뷰는 다시 실행하지 않는다. 아래 중 하나라도 있으면 `review-job-log-needs-attention`(종료 코드 2)으로 게시하지 않고 관리자 초안을 만든다.
   - `job-log-unverified`: 로그를 조회·저장하지 못했거나 사본이 ledger의 job·원문과 맞지 않음
   - `job-command-failed`: exit 0이 아니거나 종료 코드가 없거나(`exit ?`) 완료가 아닌 상태(declined 등)의 명령
   - `job-log-incomplete`: 완료 기록 없이 시작만 기록된 명령, 또는 리뷰어 글 블록 이후의 명령 형식 줄
   - `job-log-not-completed`: 리뷰 완료 증거가 하나라도 없음(아래 "독립 검토 지적 반영" 1)
4. 원문이 이미 차단된 경우에도 job 기록 차단 사유를 함께 표시한다(PR #40은 `findings`와 `job-command-failed`). 이미 게시됐거나 게시 요청한 결과는 기존 영수증 확인 경로를 그대로 쓰며 job 로그를 다시 조회하지 않는다.

로컬 ledger에 적용한 결과는 아래 "독립 검토 지적 반영"의 표에 있다. PR #37 최종 원문은 새 리뷰라면 게시 대상이지만, 저장된 ledger는 이전 parser 해석이라 `parser-mismatch`로 차단된다. job 사본이 없는 과거 기록은 `job-log-unverified`로도 차단된다.

### 독립 검토 지적 반영 (PR #42, 검토 HEAD `1fb9dcc`)

별도 Codex CLI 독립 검토가 Medium 2건, Low 1건을 지적했다. 세 건 모두 수정 전 코드에서 재현한 뒤 고쳤다.

1. **Medium: 빈 로그·불완전한 로그 허용.**
   - 원인: `jobLogBlockers`는 실패·미완료·확인 불가 명령만 셌다. 그래서 0바이트 로그나 시작 이벤트만 남은 로그는 명령 목록이 비어 차단 사유가 `[]`였고, wrapper가 게시를 요청했다(재현: dispatch 1).
   - 수정: 명령 개수와 별개로 리뷰 완료 증거를 요구한다. codex-companion 1.0.6 코드와 실제 로그 6건에서 확인한 증거는 세 가지다.
     - 첫 줄 `Starting Codex Review.`와 `Reviewer started: …`
     - 첫 블록 직전 마지막 이벤트 `Review output captured.`와, 그 직후 저장된 원문과 같은 본문의 `Review output` 블록
     - 마지막 블록인 `Final output`(원문 포함)
   - 하나라도 없으면 `job-log-not-completed`로 차단한다. 해당하는 경우는 0바이트 로그, 시작만 남은 로그, 리뷰 원문 전·최종 출력 전에 잘린 로그, 다른 job 원문의 로그, 최종 출력 뒤 다른 블록이다.
   - 증거가 모두 있고 명령이 0건이면 명령 없이 정상 종료한 job으로 보고 기존 게시 경로를 쓴다. 원문의 미실행은 미실행으로 남는다.
   - 실제 로그 6건은 모두 완료 증거를 갖춰 새로 차단되지 않는다.
2. **Medium: 기존 v3 ledger 호환성.**
   - 원인: 이 PR의 parser 문법 추가로 같은 원문의 해석이 달라졌다. 이전 parser가 저장한 v3 결과(실제 PR #37 최종 ledger `ad0bf470…`: unknown 1, 검사 기록 없음)는 새 parser로 검증하면 "원문과 다른 리뷰어 검사 기록"으로 실패했다. 그 결과 wrapper와 `review:attention` 모두 관리자 초안을 만들 수 없었다. 또 `--recover`가 이 결과를 unknown 0으로 재해석해 게시를 요청했다(재현: dispatch 1).
   - 수정:
     - parser 버전을 4로 올렸다. 새 완료 ledger에는 `parserVersion`을 기록한다.
     - 저장된 결과는 다시 해석해 바꾸지 않는다. 현재 해석과 다르면 `parser-mismatch`로 차단하고 관리자 초안을 만든다. 판정과 확인 문구에는 두 해석 중 큰 지적 수를 쓴다.
     - 원본 ledger, 이전 코드가 만든 `.recovered.v3.json`, 게시 요청 기록, job 로그 사본은 읽기만 한다.
     - 해석이 다른 v3 원본에 `--recover`를 쓰면 `review-recovery-manual`로 중단한다. 복구 파일은 만들지 않는다.
     - 이미 게시 요청한 결과의 해석이 다르면 `review-parser-mismatch`로 중단하고 재요청하지 않는다.
     - v2 결과의 `--recover`(이전 형식 복구)와, 해석이 같은 v3 ledger의 처리는 그대로다.
3. **Low: unknown 진단 불일치.**
   - 원인: 출력과 초안이 저장된 `findings.unknown`(리뷰 당시 parser)과 현재 parser의 `unknownReasons`를 한 덩어리로 보여 줬다. 그래서 개수가 다를 수 있었다(위 ledger: 저장 1, 현재 사유 0).
   - 수정: wrapper와 `review:attention` 출력의 `interpretation`이 `stored`(리뷰 당시 parser 버전·집계)와 `current`(현재 parser 버전·집계·사유)를 구분한다. 관리자 초안 2·3절은 두 해석을 별도 행·표로 보여 준다.
   - 현재 사유로 설명되지 않는 저장 unknown은 `unexplainedStoredUnknown`으로 표시하고 지우거나 통과로 처리하지 않는다.

로컬 ledger 11건(v3 9건, v2 2건)에 새 코드를 읽기 전용으로 적용한 결과다. ledger 파일은 바뀌지 않았다.

| 리뷰 | 해석 일치 | 차단 사유 |
|---|---|---|
| PR #30 `72bec49`·`7c15203`, PR #34 `20a0887` | 일치 | `findings`, `job-log-unverified`(job 사본 없음) |
| PR #37 `e64171b`·`a72091d`, PR #40 `d011b44`·`b352c1f`, PR #42 `1fb9dcc` | 일치 | `findings`, `job-command-failed` |
| PR #37 최종 `1118f8f` | 불일치(저장 unknown 1, 현재 0) | `findings`, `parser-mismatch` |
| PR #23 `3351890`, PR #28 `d3be5f4` | v2 결과 | 복구 경로만 해당 |

### 재검증 지적 반영 (PR #42, 검토 HEAD `3cbf421`)

별도 Codex CLI 재검증이 Medium 2건을 지적했다. 재현 조건만 막지 않고, 같은 유형이 다른 경로에서도 생기는지 구조를 다시 검토했다.

1. **Medium: 기존 복구 파일이 원본 ledger의 판정을 가림.**
   - 재현(`3cbf421`): 원본 v3 ledger unknown 1, 기존 `.recovered.v3.json` unknown 0, 원본 hash 일치, 게시 요청 전. 일반 실행과 `--recover`가 각각 dispatch 1회를 했다.
   - 원인: 복구 기록이 있으면 wrapper는 그 기록만 읽었고, 관리자 자료 경로는 원본 hash만 확인했다. 원본의 판정과 다른 연결 정보는 보지 않았다.
   - 같은 유형을 점검한 경로: wrapper 일반 실행, `--recover`(복구 기록이 이미 있을 때), 차단 시 관리자 초안, `review:attention` 초안, `--confirm`, 이미 게시 요청한 기록의 영수증 재조회, v2 복구 파일(`.recovered.json`) 연결, job 로그 사본 대조.
   - 수정: 완료 기록을 읽는 공통 함수 `loadStoredLedger`를 두고 위 경로가 모두 이 함수를 쓴다. job 로그 사본은 기존처럼 결과의 출처·원문 hash로 대조한다.
     - 복구 기록이 있으면 원본 ledger도 반드시 읽는다. 다음 중 하나라도 어긋나면 `review-recovery-manual`로 중단하고 파일을 쓰지 않는다.
       - 원본이 completed가 아니거나, 대상·세션이 다르거나, 게시 요청 기록이 있음
       - 원본이 복구 가능한 결과(v2·v3)가 아니거나, 지적 집계·검사 기록 형식이 깨짐
       - 원본 hash, 원문, 출처(session·job·thread·turn·시작·완료 시각·원문 hash) 불일치
       - v2 복구 파일 hash가 맞지 않거나, 기록 없이 새로 나타남
     - 판정은 원본·복구본(저장 결과)·현재 parser 재해석 세 가지를 비교한다. 차단 판정과 `--confirm` 문구에는 항목별 최댓값(`effectiveFindings`)과 모든 검사 실패(`failedChecks`)를 쓴다.
     - 복구본이 원본보다 지적·unknown을 줄였거나 원본의 검사 기록을 빼거나 바꿨으면 `recovery-reduced`로 게시하지 않는다.
     - 이미 게시 요청한 기록도 해석이 서로 다르거나 복구가 판정을 줄였으면 `review-parser-mismatch`로 중단한다. 영수증 재조회와 재요청을 하지 않는다. 판정이 같은 기록은 기존처럼 영수증만 재조회한다.
   - **정책 변경**: v2 원본의 `--recover`도 같은 기준을 따른다. 재해석이 원본의 unknown을 줄이면(예: PR #23·#28 형태, v2 unknown 1 → v3 unknown 0) 자동 게시하지 않고 관리자 초안으로 넘긴다. 줄이지 않는 v2 복구는 기존처럼 한 번만 게시를 요청한다. 로컬의 v2 ledger 2건은 이미 병합된 PR이라 실제 영향은 없다.
   - 서버(봇 게시 workflow)는 원본 ledger를 볼 수 없다. 이 비교는 로컬 wrapper가 요청 전에 하는 차단 조건이다.
2. **Medium: 정상 진행 메시지가 있는 완료 로그를 잘못 차단함.**
   - 재현(`3cbf421`): 명령 0건이고, 원문 블록 앞에 Assistant message 또는 Reasoning summary 블록이 있으며, 시작·원문·최종 출력 증거가 모두 있는 로그. `reviewOutput=false`로 차단됐다.
   - 원인: 원문 블록이 첫 블록이어야 한다고 가정했다.
   - plugin 1.0.6 재확인:
     - `appendLogBlock`은 빈 줄과 제목 줄 뒤에 본문을 쓰며 끝 표시가 없다.
     - 진행 블록(Assistant message, Reasoning summary, Subagent …)은 리뷰 중 언제든 쓰일 수 있다.
     - Assistant message 본문은 plugin이 따로 보관하지 않아 어디서 끝나는지 알 수 없다.
     - 원문 블록은 `Review output captured.` 직후에 쓰이고, 본문은 원문 그대로이며, 바로 뒤에 `Reviewer finished.`가 온다(실제 로그 7건 모두 확인).
   - 수정: 원문 증거를 위치 대신 고정 순서로 찾는다. 순서는 `Review output captured.` / 빈 줄 / `Review output` / 원문과 정확히 같은 본문 / `Reviewer finished.`이며, 로그 전체에서 정확히 한 번 나타나야 한다.
     - 진행 블록이 앞에 있어도 인정한다.
     - 블록 안에 같은 순서를 위조해 두 번 이상 나타나면 실제 기록을 특정할 수 없어 인정하지 않는다.
     - 원문 일부, 덧붙은 줄, `Reviewer finished.` 없음도 인정하지 않는다.
     - `Final output`은 원문 블록 뒤의 마지막 블록이어야 한다.
     - `Starting Codex Review.`와 `Reviewer started: …`는 계속 첫 블록 전(신뢰 구간)에서만 센다. 블록 안의 같은 문장은 세지 않는다.
   - 유지한 fail-closed(로그 형식의 한계):
     - 진행 블록 뒤의 명령 형식 줄은 실제 실행인지 리뷰어 글인지 구분할 수 없어 계속 `job-log-incomplete`다. 블록 안의 가짜 "Command completed … (exit 0)"도 마찬가지다.
     - 진행 블록 안에 원문 블록 순서 전체를 위조하고 실제 원문 블록이 없는 로그는 구분할 수 없다. 완료된 native 리뷰는 원문 블록을 항상 쓰므로 실제 기록에서는 생기지 않지만, 로컬 로그는 미인증 자료라 관리자 확인이 필요하다.

로컬 ledger 12건, 보존된 job 로그 7건에 새 코드를 읽기 전용으로 적용했다. 7건 모두 완료 증거를 갖췄고 판정은 위 표와 같다. 이번 HEAD 리뷰 `3cbf421`은 `findings`, `job-command-failed`다. 파일 30개는 바뀌지 않았다.

### 3차 재검증 지적 반영 (PR #42, 검토 HEAD `94a8c5f`)

별도 Codex CLI 재검증이 Medium 2건, Low 2건과 로그 완료 증거의 추가 경계 조건을 지적했다. 개별 조건을 더하기 전에 게시 이력과 실제 게시 요청의 전체 상태 전이를 다시 정리했다.

**수정 전 구조의 문제**

| 불변 조건 | `94a8c5f`에서 검증하던 곳 | 빠진 부분 |
|---|---|---|
| 어느 기록이든 게시 이력이 있거나 불명확하면 새 요청 금지 | 공통 로더는 필드 존재(`!== undefined`), dispatch 분기는 참·거짓(`publicationRequested`만), `--recover` 생성은 참·거짓 | `publicationRequested: false`·`null`, 영수증만 있음, 알 수 없는 필드가 경로마다 다르게 판정됨. v2 복구 기록은 재사용 시 hash만 확인 |
| 원본과 모든 복구 기록의 연결·출처가 유효 | 생성 시 `assertUnrequestedLegacyRecovery`, 재사용 시 `loadStoredLedger`(v2는 hash만) | 기준이 둘. hash가 맞으면 v2 기록의 게시 이력·형식을 보지 않음 |
| 복구·재해석으로 지적·unknown·검사 실패가 사라지지 않음 | 원본·저장·현재 세 해석 | v2 복구 기록의 판정은 비교 대상이 아님 |
| 판정·초안·출력·확인 문구가 같은 유효 판정 | 판정·초안·확인 문구는 유효 판정 | wrapper 출력 `codeFindings`·`reviewerCheckFailures`는 판정 기록 값만 씀 |
| 새 요청을 허용하는 기준은 하나 | 없음 | 판정 차단, 원격 보고서, 파일 재읽기, job 로그 확인이 wrapper 본문에 흩어져 있음 |

**수정 후 공통 판정 구조**

- `publicationState(record, kind)`: 원본 ledger·v2 복구 기록·v3 복구 기록·수집 직후 기록의 게시 이력을 한 기준으로 `none`·`requested`·`confirmed`·`unclear` 중 하나로 판정한다.
  - `requested`: `publicationRequested: true`만 있음. `confirmed`: 여기에 형식이 맞는 영수증(`commentUrl`, `evidenceHash`)이 있음.
  - `false`·`null`·문자열 값, 빈 영수증, 영수증만 있음, 기록 종류에 없는 필드는 모두 `unclear`이며 요청한 것으로 본다. 이전 wrapper(v2 복구 포함)는 `true`와 이 영수증 형식만 썼다.
- `verifyRecoveryOriginal`·`verifyLegacyRecovery`: v3 복구를 처음 만들 때(`--recover`)와 이미 만든 복구 기록을 다시 읽을 때 같은 함수로 원본 ledger와 v2 복구 기록을 검증한다. (4차에서 `--recover` 생성 경로를 없애고 모든 기록 검증을 `readCompletedRecord`·`validateRecordResult`로 합쳤다.)
  - 원본·v2 기록 모두 게시 이력 `none`, 완료 상태, 같은 대상·세션, 허용 필드, 결과 형식(v2·v3 필드 목록, 출처 필드 목록, 출처 세션), 지적 집계 형식, 같은 원문·출처가 필요하다. v2 기록은 parser v2와 원본 hash 연결도 확인한다.
  - v3 복구 기록은 복구 필드 형식, 원본 hash, v2 기록 hash(없으면 `null`)로 둘을 연결한다.
- 판정은 원본·v2 복구·v3 복구(저장)·현재 재해석 네 가지를 비교한다. 항목별 최댓값(`effectiveFindings`)과 모든 검사 실패(`failedChecks`, 출처 `sources` 포함)를 판정·관리자 초안·wrapper 출력·`review:attention` 출력·확인 문구가 함께 쓴다. v3 복구가 원본이나 v2 복구 기록보다 줄었으면 `recovery-reduced`다.
- `decidePublication`: 새 dispatch를 허용하는 유일한 판단이다. 필요한 자료만 이 순서로 읽는다.
  1. `unclear` → 중단(`review-publication-uncertain`). 영수증 기록·재요청을 하지 않는다.
  2. `requested`·`confirmed` → 판정 차단이 없으면 영수증만 재조회하고, 있으면 중단(`review-parser-mismatch`). job 로그와 원격 보고서는 읽지 않는다.
  3. `none` + 판정 차단 → job 로그를 읽고 관리자 초안.
  4. `none` + 같은 대상의 원격 봇 보고서 있음 → 영수증 재조회.
  5. `none` + job 로그 차단 → 관리자 초안. 모두 통과해야 dispatch.
- 게시 직전 확인: `beforeDispatch` 안에서 같은 공통 로더로 다시 읽어 처음 판정한 기록과 hash가 같고 게시 이력이 `none`일 때만 `publicationRequested: true`를 쓴다.
- 요청 실패·응답 유실: 기록이 `none`이면 재실행할 수 있는 준비 실패, 그 밖이면 결과 불명확으로 재요청하지 않는다.
- 영수증 재조회: 기록을 같은 로더로 다시 읽는다. `confirmed`이고 영수증이 같으면 다시 쓰지 않고, 다르면 충돌로 중단한다. `unclear`이면 기록하지 않는다.
- 수집 직후(captured) 기록에 게시 필드가 있으면 완료 기록으로 덮어써 지우지 않고 중단한다.

**지적별 수정 전후**

1. Medium(v3 복구 기록 재사용 시 v2 검증 누락): `94a8c5f`에서는 v2 복구 기록에 게시 요청·게시 기록·`false`·알 수 없는 필드·다른 세션·깨진 지적 집계가 있어도 v3 복구 기록에 그 파일 hash가 맞게 기록돼 있으면 일반 실행과 `--recover`가 각각 dispatch했다. 이제 모든 경로에서 `review-recovery-manual`로 중단하고 파일을 쓰지 않는다.
2. Medium(게시 이력 판정 불일치): `94a8c5f`에서는 판정 기록의 `publicationRequested: false`·`null`·영수증만 있음·알 수 없는 필드에서 일반 실행이 dispatch했다(v3 복구 기록은 `--recover`도). 원본이 `false`·`null`이면 `--recover`가 v3 복구 파일을 쓴 뒤에야 중단했다. 이제 `unclear`로 중단하며 dispatch와 기록 쓰기가 0회다.
3. Low(unknown 표시): 원본 1·복구 0·현재 0에서 초안에 "저장된 unknown 0건 중 1건"으로 나오던 문장을 "기록된 unknown은 원본 ledger 1건, 복구 기록 0건입니다. 가장 큰 1건 중 1건은 …"으로 바꿨다.
4. Low(검사 실패 출력): 원본에만 있는 검사 실패가 wrapper 출력 `reviewerCheckFailures`에 빠지던 문제를 고쳤다. 초안 3·7절과 두 CLI 출력이 같은 `failedChecks` 집합을 출처와 함께 쓴다.

**로그 완료 증거의 추가 경계**

plugin 1.0.6은 한 리뷰 job에서 `Starting Codex Review.`, `Reviewer started: …`, `Review output captured.`, `Review output` 제목, `Reviewer finished.`, `Final output` 제목을 각각 한 번만 쓴다. 보존된 실제 job 로그 8건도 모두 각 1회다. 그래서 이 줄이 로그 어디에든(리뷰어 글 블록 안 포함) 두 번 이상 있으면 완료 증거로 인정하지 않는다.

- 다른 원문의 완료 블록이 일치하는 블록 앞이나 뒤에 있음, `Final output` 두 번, 같은 완료 블록 중복, `Reviewer finished.` 두 번, 다른 job 로그가 이어 붙음 → `job-log-not-completed`
- 정상 진행 메시지(Reasoning summary, Assistant message)가 있는 로그는 그대로 인정한다.
- 신뢰 범위는 넓히지 않았다. 리뷰어 글에 완료 표시와 같은 줄을 인용하면 실제 로그도 차단된다(fail-closed). 진행 블록 안에만 위조한 완료 순서는 여전히 구분할 수 없다.

**상태 조합 검증표**: 원본 상태 8가지(v2·v3 복구 없음), 원본 3 × v2 복구 기록 6(v3 없음), 원본 5 × v3 복구 기록 8, v2 복구 기록 8 × v3 복구 기록 3을 합쳐 90개 기록 조합을 만들었다. 각 조합을 지적 없음·unknown 판정, 일반·`--recover`·관리자 초안+`--confirm`, 원격 보고서 유무로 실행해 720개 경우를 비교한다. 모델 호출, dispatch, ledger 쓰기, 초안, 확인 문구, 영수증 재조회를 기대 동작표와 대조한다.

- `94a8c5f`: 273건이 기대와 달랐다. 차단 대상에서 dispatch가 일어난 경우 43건, 기대와 다른 ledger 쓰기 113건이다.
- 수정 후: 720건 모두 기대와 같다. dispatch는 모든 기록이 유효하고 게시 이력이 없으며 지적 없음·원격 보고서 없음인 7건에서만 1회씩 일어났다. 모델 호출은 0회다.
- ledger 쓰기(4차 정정): 처음 이 절에 "원본·v2 복구 기록 쓰기도 0회"라고 적었으나 정확하지 않았다. 정상 요청(`publicationRequested`)과 영수증 기록은 판정 기록에 썼다. 원본 ledger만 있는 대상에서는 원본 ledger가 판정 기록이라 원본에 썼고, `--recover`·v3 복구 기록이 있는 대상에서는 v3 복구 기록에 썼다. 쓰지 않은 것은 판정 기록이 아닌 보존 대상, 즉 v3 복구 기록이 있을 때의 원본 ledger와 v2 복구 기록이다. 4차에서는 복구 기록이 있는 대상의 쓰기를 모두 없앴다(아래 "4차 재검증 지적 반영").

### 4차 재검증 지적 반영 (PR #42, 검토 HEAD `1d924c9`)

4차 재검증은 직전 지적 5건이 해결됐다고 확인했지만, 복구 과정에서 독립성 정보가 새 값으로 바뀌는 Medium 1건을 지적했다. 이번에는 복구·게시 예외 조건을 더 늘리지 않았다. 대신 복구 정책을 보수적으로 단순화했다. 목적은 정상적인 신규 리뷰의 자동 게시를 안전하고 단순하게 유지하는 것이며, 과거 기록을 모두 자동 게시할 수 있게 만드는 것이 아니다.

**Medium: 복구 과정에서 독립성 정보가 대체됨**

`1d924c9`의 복구 기록 검증(`validRecordResult`)은 대상·완료 상태·출처 종류·원문 hash·필드 목록·출처 세션·집계 형식만 확인했다. 수집 결과 검증(`validatePluginResult`)과 비교하면 다음 의미 검증이 빠져 있었다.

- 역할 `independent`, 리뷰어 `codex`, 구현자 `claude`
- 출처 ID 형식, 시작·완료 시각 순서
- 원격 검사(`checks`)·미실행 항목(`notRun`) 형식, 원문 크기 상한

`--recover`는 저장된 job에서 `collectPluginResult`로 결과를 다시 만들었는데, 이 함수는 역할·리뷰어를 `independent`/`codex`로 고정해 쓴다. 그래서 모순된 원본이 정상 값으로 보정됐다.

| 재현 조건 (대상·세션·job·원문·hash 일치) | `1d924c9` 일반 실행 | `1d924c9` `--recover` | 수정 후 (일반 실행 / `--recover` / 초안·`--confirm`) |
|---|---|---|---|
| v3 원본 `role: self` | `ledger-invalid` | 복구본(`independent/codex`) 생성, dispatch 1 | `ledger-invalid` / 안내만 / 거부 |
| v3 원본 `reviewer: claude` | `ledger-invalid` | 복구본(`independent/codex`) 생성, dispatch 1 | `ledger-invalid` / 안내만 / 거부 |
| v2 복구 기록만 `role: self`, v3 복구 전 | `recovery-manual` | 복구본 생성, dispatch 1 | `recovery-manual` / 안내만 / 거부 |
| 원본 `role: self` + 기존 v3 복구 기록 | dispatch 1 | dispatch 1 | `recovery-manual` / 안내만 / 거부 |
| v2 `role: self` + 기존 v3 복구 기록 | dispatch 1 | dispatch 1 | `recovery-manual` / 안내만 / 거부 |

마지막 두 경우는 `1d924c9`에서 관리자 초안을 만들고 `/review-gate` 통과 확인 문구까지 준비했다. 수정 후에는 모든 경우에서 복구본 생성, dispatch, 초안, 확인 문구가 0회다.

수정: `validateRecordResult`가 원본 ledger·v2 복구 기록·v3 복구 기록을 모두 같은 방식으로 검증한다. 이 함수는 `validatePluginResult`를 그대로 호출하고, 형식 버전 차이와 parser 차이만 맞춰서 넘긴다.

- 형식 버전 차이: v2는 버전 번호가 다르고 `reviewerChecks`가 없다.
- parser 차이: 저장 집계·검사 기록이 현재 재해석과 다를 수 있다.
- 저장 집계·검사 기록은 형식만 확인하고 값을 바꾸지 않는다. 판정은 기존처럼 모든 기록과 현재 재해석의 최댓값이다.

**단순화한 복구 정책**

- 자동 게시 대상은 최신 형식(v3)·현재 parser로 만든 원본 완료 기록 하나뿐이다(공통 로더의 `autoPublish`). 정상 신규 리뷰와 수집 직후 기록을 완료한 경우가 여기에 해당하며, 기존 자동 게시 경로를 그대로 쓴다.
- 구형 v2 결과, 이전 parser 기록(`parserVersion` 없음·다름), 복구 기록(`.recovered.json`·`.recovered.v3.json`)이 있는 대상은 새 자동 게시에서 제외한다. 차단 사유 `legacy-record`(상태 `review-legacy-needs-attention`)로 관리자 초안에 넘긴다.
- `--recover`는 GitHub 조회·lock·파일 읽기와 쓰기·plugin 호출 없이 `review-recovery-retired` 안내만 출력한다. 관리자 검토 자료는 `npm run review:attention`으로 만든다.
- 이미 게시 요청한 결과(`requested`·`confirmed`)는 기록 종류와 관계없이 새 요청 없이 영수증만 재조회한다. 영수증은 판정 기록인 원본 ledger에만 쓴다. 복구 기록은 보존 대상이라 영수증을 확인만 하고 쓰지 않는다.
- 유효한 구형 기록은 관리자 초안과 `--confirm`에 그대로 쓴다. 원문, 기록별 판정, 검사 실패와 출처, 구형 사유("기록 구분")를 보존한다. 판정 기록이 v2 결과면 검사 기록이 없다고 밝히고 현재 재해석 표를 함께 보여 준다.
- 독립성이 모순되거나 출처 검증에 실패한 기록은 관리자 검토 전용이라는 이유로 유효한 리뷰로 취급하지 않는다. 일반 실행·초안·`--confirm` 모두 `ledger-invalid`나 `recovery-manual`로 중단한다. `--confirm`은 확인 문구 직전에 역할·리뷰어를 한 번 더 대조한다.
- 미해결 critical/high/medium이 남은 기록은 구형이어도 통과 확인 문구를 만들지 않는다(`review-attention-blocking-findings`).

**제거한 실행 경로와 코드**

- `--recover`의 복구본 생성 경로를 없앴다(원본 검증, v2 hash 연결, 저장 job 재조회, `collectPluginResult` 재생성, `.recovered.v3.json` 쓰기). 이에 따라 `verifyRecoveryOriginal`, `verifyLegacyRecovery`, `recoverableOriginal`, `validateStoredResult`를 정리했다.
- 복구 기록에서 dispatch하던 경로와 복구 기록에 요청·영수증 기록을 쓰던 경로도 없앴다.
- 유지한 코드: 기존 기록을 읽고 검증하는 공통 로더(`loadStoredLedger`), 기록별 판정 비교(`recovery-reduced`·`parser-mismatch`), 관리자 초안·`--confirm`, 영수증 재조회.
- 3차까지 v2 복구 기록만 있는 대상(v3 복구 전)은 무조건 `recovery-manual`이었다. 이제는 v2 복구 기록을 판정 기록으로 읽는다. 게시 이력이 불명확하면 `publication-uncertain`, 요청 기록이 있으면 `parser-mismatch`, 게시 이력이 없으면 관리자 초안이다. 모두 새 요청·기록 변경은 없다.

**기존 기록에 미치는 영향(로컬 ledger 14건, 읽기 전용 확인)**

- 현재 parser(v4)로 만든 PR #42 ledger 3건(`3cbf421`·`94a8c5f`·`1d924c9`)은 자동 게시 대상 형식이지만 지금처럼 `findings`·`job-command-failed`로 차단된다.
- 이전 parser v3 ledger 9건은 기존 차단 사유에 `legacy-record`가 더해진다.
- v2 원본 2건(PR #23·#28)은 3차까지 `ledger-invalid`로 관리자 자료를 만들 수 없었다. 이제 유효한 구형 기록으로 읽혀 관리자 초안을 만들 수 있다. 원본 unknown 1을 유지하고, PR #28은 현재 해석의 `privacyGuard` 실패를 출처와 함께 보여 준다.
- 새로 자동 게시 대상이 되는 기록은 없다. 검증에 쓴 파일 36개(ledger·초안·job 로그 사본)는 바뀌지 않았다.

**신뢰 범위: 서버 측 중복 댓글 방지와 로컬 요청 횟수 보장**

- 서버 측 중복 댓글 방지(기본 브랜치의 `review-evidence.yml`): 같은 PR의 게시 실행은 `concurrency` 그룹으로 한 번에 하나씩 처리된다(`cancel-in-progress: false`). 각 실행은 같은 저장소·PR·base/head의 유효한 봇 보고서를 먼저 찾는다. 결과가 같으면 기존 댓글을 재사용하고, 다르거나 2건 이상이면 실패한다. 그래서 어느 checkout에서 몇 번 요청이 와도 같은 대상의 봇 보고서는 1건을 넘지 않는다. 서버는 로컬 ledger를 볼 수 없다. 모델 호출 횟수나 dispatch 요청 횟수도 제한하지 않는다.
- 로컬 요청 횟수 보장(wrapper): 하나의 checkout에서 정상 실행하면 같은 대상의 모델 호출과 dispatch 요청이 각각 최대 1회다. lock 파일, 완료 ledger 재사용, 게시 이력(`publicationState`), `decidePublication`, 게시 직전 재확인이 이를 보장한다. 응답을 잃은 요청은 다시 보내지 않는다.
- 이번 PR에서 해결하지 않는 한계:
  - 서로 다른 checkout·worktree는 ledger와 lock이 따로 있다. 동시에 실행하면 모델 호출과 dispatch 요청이 중복될 수 있다(댓글 중복은 서버가 막는다).
  - 사용자가 로컬 기록을 임의로 삭제·위조하는 경우.
  - 미인증 로컬 job 로그의 구조적 한계.
  - 관리자와 Agent의 GitHub 인증 공유.

**상태 조합 검증표(4차)**

3차의 90개 기록 조합(720개 경우)을 모두 유지하고 24개 조합을 더했다.

- 원본 단독: 집계 형식 오류, `role: self`, `reviewer: claude`
- 이전 parser 원본 × 게시 이력 3가지
- v2 복구 기록의 `role: self`
- v3 복구 기록·원본의 역할·리뷰어 위반

모두 114개 조합, 912개 경우다. 기대 동작표는 4차 정책으로 다시 썼다.

- `1d924c9`를 새 기대표와 비교하면 410건이 달랐다.
  - 차단 대상인데 dispatch가 일어난 경우 17건
  - 기대 밖 ledger 쓰기 29건
  - `--recover`가 쓰기나 dispatch를 한 경우 31건
  - 역할·리뷰어 위반을 받아들인 경우 29건(통과 확인 문구 6건 포함)
  - 나머지는 같은 결과를 다른 코드로 알리는 차이다. 예를 들어 `--recover`가 3차에는 `recovery-manual`, 4차에는 `recovery-retired`다.
- 수정 후 912건 모두 기대와 같다. dispatch는 "최신 원본 기록 하나·게시 이력 없음·지적 없음·원격 보고서 없음·일반 실행" 1건에서만 1회 일어났다. 모델 호출은 0회다.
- 복구 기록이 있는 대상과 `--recover`·관리자 초안 실행에서 ledger 쓰기는 0회다. 정상 요청·영수증 기록은 원본 ledger만 있을 때 그 원본(판정 기록)에만 쓴다.

### 유지한 경계와 한계

- 실패·미실행·검증 제한·원인 미상 명령 오류를 통과로 바꾸지 않는다. `git grep` exit 1처럼 무해할 수 있는 실패도 원인을 확인할 수 없으므로 자동으로 허용하지 않는다. 관리자가 초안 4절에서 판단한다.
- job 로그 대조는 로컬 wrapper의 추가 차단 조건이다. 서버는 로컬 로그를 볼 수 없어 지금처럼 원문만 다시 해석한다. 로컬 기록은 계속 미인증 자료이며 관리자 확인, `/review-gate`, High의 `/merge-approve`, 영수증·fingerprint·proof v2 검증은 바뀌지 않았다.
- job 로그가 없으면 자동 게시하지 않는다. plugin은 Claude 세션이 끝나면 job과 로그를 지우므로 wrapper는 리뷰를 실행한 같은 세션에서 실행해야 한다.
- 리뷰어 글 블록(Reasoning summary 등)이 명령 실행 중간에 쓰이면 그 뒤 실제 명령도 확인 불가로 분류돼 차단된다. 블록 본문의 끝을 알 수 없는 로그 형식의 한계이며, 관찰한 로그 7건에서는 블록이 모든 명령 뒤에 있었다. 명령이 없거나 모든 명령이 블록 앞에 있으면 진행 블록이 있어도 완료로 판별한다(위 "재검증 지적 반영" 2).
- 이 PR은 parser(`publicationModules`)를 바꾸므로 자기 리뷰를 자동 게시할 수 없다(`review-publication-code-mismatch`). 실제 봇 게시 canary(Issue #22)는 병합 뒤 정상 Claude 구현 PR에서 확인한다.
- 롤백: 이 변경을 revert하면 이전 parser·wrapper로 돌아간다. 새로 생기는 로컬 파일은 `<ledger>.job-log.json`뿐이며 기존 ledger·초안은 수정하지 않는다. 새 완료 ledger에 추가한 `parserVersion` 필드는 이전 wrapper가 읽지 않는 필드다.

## 실패·중복·복구

### 문장 수집 실패 뒤 기존 완료 결과 복구

PR #23에서 실제 완료 문장이 기존 허용 문법 밖이라 `unknown: 1`로 분류됐다. 수집기와 서버는 이제 같은 parser로 관찰한 전체 문장을 검사한다. 검사 생략·Build/E2E 미실행은 원문 그대로 보존하며, 임의 후속 산문·원인 불명 실패·한도·미완료·지적 혼재는 `unknown` 또는 차단 지적으로, 원인을 밝힌 실패는 `reviewerChecks`의 실패로 남긴다. 서버는 원문보다 지적 수를 줄인 제출과 원문과 다른 검사 기록도 거부한다.

**4차 복구 정책(현재)**: 자동 게시를 위해 새 복구 기록을 만들던 `--recover`는 중단했다. 지금 `--recover`를 주면 GitHub 조회·lock·파일 읽기와 쓰기·plugin 호출 없이 `review-recovery-retired` 안내만 출력한다. 구형 v2 결과, 이전 parser 기록, 기존 복구 기록(`.recovered.json`·`.recovered.v3.json`)은 새로 자동 게시하지 않는다. `npm run review:attention -- owner/repo PR번호`(또는 `--recover` 없는 같은 wrapper 명령)로 관리자 검토 초안을 만든다. 기록끼리 맞지 않거나 독립 리뷰 계약(역할·리뷰어·출처)이 다르면 초안도 만들지 않는다. 이미 게시 요청한 결과는 `--recover` 없이 같은 명령으로 새 요청 없이 영수증만 확인한다. 자세한 내용은 위 "4차 재검증 지적 반영"에 있다. 아래는 3차까지의 `--recover` 동작 기록이다.

(3차까지) 동일 대상의 **아직 게시 요청하지 않은 completed ledger**가 있을 때만 다음 복구 명령을 사용했다.

```text
npm run review:publish -- yoobilee/photo-selector <PR번호> --plugin-root <설치된 Codex 플러그인 루트> --session <원래 Claude 세션 ID> --recover
```

`--recover`는 native `result --json`만 조회하며 새 리뷰를 호출하지 않았다. 원래 ledger·원문·job은 수정하지 않고 `<원래 ledger>.recovered.v3.json`에 원본 ledger hash와 parser 버전을 포함한 파생 결과 및 게시 상태를 저장한다. parser v2가 만든 `<원래 ledger>.recovered.json`은 읽기만 하고 수정·삭제하지 않는다. 그 파일이 정확히 v2 복구 형식이고, 게시 요청·게시 기록이 없으며, 같은 원본 ledger hash·세션·대상·원문·출처에서 파생됐을 때만 모델 재호출 없이 v3로 다시 해석하고 그 파일의 hash를 `legacyRecoveredHash`로 남긴다. 게시 요청 기록이 있거나 알 수 없는 필드·부분 기록처럼 요청 여부가 불명확하면 `review-recovery-manual`로 중단하고 사람이 실제 댓글·Actions·영수증을 확인한다. v2 복구 파일만 있는 대상에서 `--recover` 없이 실행해도 원래 ledger로 되돌아가지 않고 같은 이유로 중단한다. 원래 ledger의 결과는 이전 형식(v2)이어도 되며 대상·완료 상태·출처 종류·원문 hash만 확인한다. 파생 결과는 항상 현재 형식(v3)으로 다시 만든다. 복구 결과가 원본의 지적·unknown·검사 기록을 줄이면 `recovery-reduced`로 게시하지 않고 관리자 초안으로 넘긴다. 이미 만든 복구 기록을 다시 쓸 때도 원본·v2 복구 기록과의 연결, 두 기록의 게시 이력·형식, 판정을 생성 시와 같은 함수로 매번 다시 확인한다(위 "재검증 지적 반영" 1, "3차 재검증 지적 반영"). 원래 결과가 이미 v3이면 저장 당시 해석이 현재 parser와 같을 때만 복구한다. 다르면 `review-recovery-manual`로 중단하고 복구 파일을 만들지 않는다. 이때는 `--recover` 없이 실행해 `parser-mismatch` 관리자 초안을 쓴다(재해석으로 저장된 unknown·검사 기록을 줄이지 않는다). 같은 옵션으로 다시 실행하면 그 상태를 재사용한다. job·세션·원문·완료 시각·base/head·정책/fingerprint가 다르거나 이미 게시 요청했다면 중단한다. unknown이 남으면 게시하지 않는다. 원래 ledger가 없거나 running/captured인 경우 이 옵션으로 새 모델 실행을 시작하지 않는다. captured의 기존 조회 복구는 기본 wrapper 경로를 사용한다.

PR #23처럼 이미 병합됐거나 base가 바뀐 결과는 복구 게시 대상으로 삼지 않는다. parser 수정은 옛 결과를 새 base에 재연결하는 허가가 아니다.

봇 게시기는 결과 JSON hash 외에도 같은 저장소·PR·base/head의 기존 봇 보고서를 대조한다. 다른 parser 집계나 job으로 바뀌었어도 같은 대상의 두 번째 댓글은 쓰지 않는다. 기존 댓글이 손상됐거나 영수증이 누락됐으면 사람이 조사해야 하며 자동 재게시하지 않는다.

게시 전과 `/review-gate` 내용 준비 시 현재 필수 CI의 성공·앱·check suite·pull_request run·저장소·head·workflow blob을 자동 검증한다. CI workflow 자체가 바뀐 경우에는 자동 게시를 중단하고 별도 수동 검증이 필요하다. 이 검사는 리뷰어가 로컬에서 검사를 실행했다는 증명이 아니며 관리자 직접 확인과 High의 `/merge-approve`는 그대로다.

wrapper는 요청 자료 준비를 마치고 실제 dispatch하기 직전에 서버와 같은 `verifyEvidenceCi`를 실행한다. CI가 진행 중·실패·불명확하거나 workflow 출처가 맞지 않으면 `publicationRequested`를 기록하지 않는다. completed 결과·원문·기존 검사 상태는 보존하며, CI 성공 뒤 같은 명령을 재실행하면 모델 호출 없이 게시를 이어간다. 복구 기록이 있는 대상은 자동 게시하지 않으므로 이 경로를 타지 않는다(4차 복구 정책). 요청 자료 준비 실패도 같은 방식으로 재처리할 수 있다. 실제 요청 직전에 기록한 뒤 응답을 잃은 경우는 자동 재요청하지 않는다. 확인과 dispatch 사이의 변경 가능성 때문에 서버의 대상·CI 재검증도 유지한다.

같은 대상에 다른 job/결과 또는 중복 보고서가 있으면 일반 시간 초과 대신 게시 결과 충돌로 중단한다. 게시·wrapper·확인 준비는 같은 보고서 선별 함수를 사용한다. 대상·형식·원문이 손상됐거나 구형 v1이라 출처를 확인할 수 없는 봇 보고서는 자동으로 무시하지 않는다. 기존 댓글·영수증을 보존하고 사람이 조사해야 하며, 이를 지우거나 다른 결과를 재게시해 우회하지 않는다.

이 변경의 도입 PR은 Codex 구현이므로 Claude Code 독립 리뷰 및 기존 수동 관리자 보고서 경로로 검증한다. main 도입 이후 다음 정상 Claude 구현 PR에서 실제 Actions 댓글·영수증·중복 방지를 확인하기 전에는 Issue #22의 실환경 검증을 완료 처리하지 않는다. 단일 Environment 승인과 자동 병합은 이번 단계에 포함하지 않는다.

- `.git/photo-selector-review-<대상 식별자>.json`과 `.lock`은 로컬 실행 기록이며 보안 증거가 아니다. 동일 repo·PR·base/head에서는 완료 결과를 재사용한다. 본문·정책·세션이 바뀌면 자동 재검토하지 않고 중단한다. running ledger/lock은 프로세스 상태와 기존 plugin job을 사람이 확인하기 전 지우지 않는다.
- native 호출이 JSON 결과를 반환하면 즉시 `captured`로 원문을 먼저 저장하고 job ID·기록도 검증 전에 저장한다. job 조회 실패는 다음 실행에서 조회만 재시도하고 리뷰를 다시 호출하지 않는다. 원문 16,000바이트 상한 초과는 이유를 알리고 원문·job을 보존한다. 대상을 임의로 재연결하거나 원문을 잘라 완료 결과로 만들지 않는다. JSON 응답 자체를 받기 전 실패한 running 기록은 plugin 원본 job을 사람이 조사해야 한다.
- 같은 결과가 게시됐으면 정확한 원문·성공한 게시 실행·영수증을 검증해 재사용한다. 유사 봇 문구·다른 PR 결과는 사용하지 않는다. 중복 댓글이면 차단한다.
- HTTP 실패·시간 초과는 POST 자동 재시도를 하지 않는다. 댓글만 있고 artifact 기록/실행이 실패하면 미완료 자료로 남고 통과하지 않는다. Actions와 실제 댓글을 사람이 조사한다. wrapper를 재실행해도 기존 완료 ledger가 있으면 추가 AI 호출을 하지 않는다.
- 영수증은 90일 보존한다. 삭제·만료, 게시 코드 승인 버전 변경, 원문 수정, 최신 대상 변경은 차단한다. 복구에는 관리자 조사와 현재 대상의 재등록 결정이 필요하다.
- 마지막 조회와 쓰기 사이 경합을 원자적으로 제거하지 못한다. 이후 HEAD 등이 달라지면 이전 자료로 현재 게이트를 통과하지 못한다.
- 병합 후 감사는 병합 직전 PR·base SHA의 정책/게시 승인 코드를 snapshot으로 고정해, 병합 자체가 정책을 바꾸는 경우와 근거 변조를 구분한다. 댓글·작성자 권한·영수증은 병합 후에도 실제 API로 다시 확인하며 삭제·변조는 차단한다.

## 도입과 롤백

workflow는 기본 브랜치의 승인된 버전만 실행한다. 이 변경 PR에서는 실환경 활성화가 불가능하며 이전 workflow의 차단을 우회하지 않는다. main 반영 뒤 Claude 구현의 별도 PR에서 1회 실운영 검증이 필요하다. 이 PR 자체는 Codex 구현이므로 Claude 독립 검토와 사람 확인을 거쳐 기존 수동 보고서 경로로 도입한다.

문제가 있으면 wrapper를 중단하고 변경을 revert해 수동 보고서로 돌아간다. 기존 승인 댓글·보고서는 수정/삭제하지 않는다.

참고: [OpenAI App Server](https://learn.chatgpt.com/docs/app-server), [GitHub artifact API](https://docs.github.com/en/rest/actions/artifacts), [GITHUB_TOKEN](https://docs.github.com/en/actions/tutorials/authenticate-with-github_token). 로컬 plugin 1.0.6 출력과 대조했으며 형식 변경은 추측해 수용하지 않는다.


## 부록: Codex 플러그인 리뷰 요청과 게이트 변경 이력

README에서 옮긴 내용입니다. 정책의 기준은 [AGENTS.md](../AGENTS.md)와 `.ai/`이며, 아래는 운영 설명과 과거 이력입니다.

### Claude Code에서 Codex 리뷰 요청

Claude Code로 구현한 변경은 [Codex plugin for Claude Code](https://github.com/openai/codex-plugin-cc)로 독립 리뷰를 요청할 수 있습니다. 플러그인은 개발자 컴퓨터에 선택적으로 설치합니다.

- 이 저장소의 `.codex/config.toml`이 Codex 모델(`gpt-6.1-sol`)과 추론 강도(`high`)를 지정합니다. Codex가 이 프로젝트를 신뢰된 프로젝트로 인식할 때만 적용됩니다.
- 역할은 **Claude 구현 → 구현에 참여하지 않은 Codex 검토 → Claude 수정 → 필요한 재검토**로 나눕니다.
- 이 검토는 구현 세션 안에서 진행합니다. 구현과 로컬 검사가 끝나면 Claude가 플러그인 리뷰어(`/codex:review --base main`과 같은 리뷰어)를 실행하고, 수정한 뒤 바뀐 head만 다시 검토합니다.
- 자동 리뷰(Stop 리뷰 게이트, 저장소 전체 Automatic reviews)는 위 검토와 중복되므로 끕니다.
- 위 검토와 별개인 Codex CLI 독립 리뷰(새 세션, 별도 보고서)는 사용자가 직접 요청할 때만 실행합니다.
- PR 전체를 검토할 때는 최신 기준 브랜치와 작업 브랜치의 전체 차이를 대상으로 합니다. 결과에는 base/head 커밋, 검토 범위, 지적사항과 실행하지 못한 검사를 남깁니다.
- 실행 중·취소·스킵·한도 초과는 검토 완료가 아닙니다. 구독 한도에 도달하면 멈추고 유료 API나 추가 결제로 전환하지 않습니다.
- 로컬 로그인 정보와 인증 파일을 저장소에 복사하거나 커밋하지 않습니다.

이 플러그인은 기존 CI, 필요한 독립 검증, PR 결과 기록과 사람 확인을 대체하지 않습니다.

기존에는 로컬 리뷰 결과를 관리자가 보고서 파일에서 복사해야 했습니다. 이제 위 자동 게시 wrapper가 같은 native 플러그인 검토 1회와 Actions 봇 게시를 연결합니다. 로컬 결과는 계속 **미인증 자료**이며, 승인된 게시 실행·댓글 해시·영수증을 확인한 뒤 관리자가 `/review-gate`와 `/merge-approve`를 직접 작성합니다. 관리자 인증 공유와 로컬 실행 인증의 한계는 해결됐다고 취급하지 않습니다.

### 게이트 변경 이력

PR #23(문장 수집 실패), #28(리뷰어 로컬 검사 실패), #34(관리자 검토 자료)는 위 해당 절(`문장 수집 실패 뒤 기존 완료 결과 복구`, `코드 지적과 리뷰어 로컬 검사 구분`, `자동 게시 차단 시 관리자 검토 자료`)에 기록되어 있습니다. 아래는 다른 곳에 기록이 없던 이력입니다.

PR #25 독립 리뷰에서는 필수 CI가 끝나기 전에 게시 요청 이력이 기록돼 재처리가 막히는 문제를 발견했습니다. 회귀 테스트로 재현한 뒤, 요청 자료 준비와 서버와 동일한 CI 출처 검증을 마친 실제 dispatch 직전에만 요청 이력을 기록하도록 수정했습니다. 요청 전 실패는 완료 결과를 보존해 모델 재호출 없이 이어가고, 실제 요청 후 응답 불명확은 재요청하지 않습니다. 다른 게시 결과와의 충돌은 즉시 구분하며, 손상된 봇 보고서는 게시와 확인 경로에서 함께 차단합니다. 확인과 요청 사이 경합은 서버 재검증으로 방어하며 실제 게시 canary는 여전히 후속 검증이 필요합니다.

PR #10에서는 GitHub가 검사 링크를 `/runs/<check ID>`로 반환해 `/actions/runs/<workflow run ID>`만 허용하던 출처 검증이 정상 검사를 차단했습니다. 실제 API 응답으로 재현한 뒤 두 형식을 각각 해당 ID와 정확히 비교하도록 수정했습니다. 링크가 맞아도 앱·PR HEAD·fingerprint·근거 digest와 실제 workflow 실행 ID·저장소·재실행 횟수·승인된 YAML 검증은 모두 통과해야 합니다. 이 검증은 같은 GitHub Actions 앱의 악의적인 workflow나 유출된 관리자 인증까지 완전히 방어한다는 뜻은 아닙니다.
