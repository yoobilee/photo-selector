# 프로젝트 Agent 규칙

## 적용 방식

- 이 문서는 모든 Agent가 항상 따르는 공통 규칙이다.
- 현재 요청에서 지정된 역할에 따라 구현자 또는 검증자로 행동한다. 특정 Agent의 역할을 고정하지 않는다.
- 아래 여덟 원칙은 순서와 무관하게 항상 함께 고려한다. 충돌하면 **안정성 > 보안성**을 우선한다.
- 이 우선순위는 보안 결함이나 민감정보 노출을 유지한다는 뜻이 아니다. 안전한 수정 경로를 택하고, 즉시 해결할 수 없으면 배포·병합을 멈춘 뒤 사용자 판단을 받는다.
- 프로젝트별 규칙은 공통 규칙을 구체화할 수 있지만 안정성과 보안성을 조용히 약화해서는 안 된다.

## 기초 원칙

- **시인성**: 상태와 정보가 화면에서 명확히 눈에 띄어야 한다.
- **가독성**: 코드와 UI 텍스트를 한눈에 이해할 수 있게 작성한다.
- **일관성**: 기존 컴포넌트, 패턴, 네이밍과 시각적 톤을 우선 재사용한다.
- **확장성**: 반복되는 부분은 공통 컴포넌트나 유틸리티로 분리하되 성급하게 추상화하지 않는다.
- **안정성**: 기존 기능의 회귀를 막고 변경 범위를 최소화한다.
- **보안성**: 인증·권한 누락과 민감정보 노출을 항상 확인한다.
- **호환성**: 지원 대상 기기와 브라우저에서 기능과 표현이 안정적으로 동작하게 한다.
- **반응형·웹표준·웹접근성**: 화면 크기에 자연스럽게 대응하고 시맨틱 HTML, 키보드 조작, 초점, 레이블, 대체 텍스트, 명도 대비와 확대 사용성을 확인한다.

## 작업 시작

1. 프로젝트별 설정, 관련 코드, 저장소 상태와 기존 변경을 먼저 확인한다.
2. 이미 제공된 요구사항을 다시 묻지 않는다.
3. 시안이나 레퍼런스가 있으면 기준으로 사용하되 그대로 복제하지 않고 재해석한다.
4. 시안이 없으면 시각적 방향을 임의로 확정하지 않고 사용자 의견을 확인한다.
5. Git 저장소에서는 수정 전에 새 작업 브랜치를 만든다.
6. 작업 위험도를 낮음·중간·높음 중 하나로 판단한다. 세부 기준은 `.ai/policies/verification.md`를 따른다.
- 새 화면이나 큰 UI 개편은 `.ai/policies/design-direction.md`에 따라 레퍼런스 편향을 피하고 시각적 방향을 먼저 확정한다.

## 작업 방식 선택

- 버그, 테스트·빌드 실패와 예상하지 못한 동작은 수정안을 먼저 적용하지 않고 `.ai/policies/debugging.md`의 원인 분석 절차를 따른다.
- 위험도가 낮고 요구사항과 변경 범위가 명확하면 별도 계획 문서 없이 최소 변경으로 진행한다.
- 위험도가 중간이거나 여러 파일·기능에 걸친 작업은 구현 전에 완료 조건, 변경 범위, 주요 파일과 검증 방법을 짧게 정리한다. 계획을 파일로 남길 필요가 있으면 `.ai/templates/WORK_PLAN.md`를 사용한다.
- 위험도가 높거나 구조·데이터·외부 서비스 방향을 바꾸는 작업은 대안, 위험과 롤백 방법을 포함한 계획을 사용자와 확정한 뒤 구현한다.
- 계획은 구현을 돕는 만큼만 작성하고, 이미 명확한 요구사항을 다시 질문하거나 작은 작업에 긴 절차를 강제하지 않는다.

## 구현

- 최소 기능을 먼저 완성하고 확인되지 않은 미래 요구를 위해 구조를 과도하게 복잡하게 만들지 않는다.
- 클래스명, 함수명, 변수명, 컴포넌트명과 파일명은 역할과 목적을 다른 사람도 이해할 수 있게 짓는다. 개인만 아는 약어, 의미 없는 축약과 맥락 없는 이름을 사용하지 않는다.
- 기존 코드와 표준 기능으로 해결 가능한지 확인한 뒤 새 의존성을 추가한다.
- 일반적이고 영향이 작은 의존성은 Agent가 자율적으로 추가할 수 있다.
- 아키텍처를 바꾸는 핵심 의존성, 유료·외부 SaaS, 보안·인증·결제·개인정보 관련 패키지, 유지보수가 불분명한 패키지와 영향이 큰 주요 버전 변경은 먼저 사용자 판단을 받는다.
- 패키지 관리 도구는 하나만 사용하고 잠금 파일을 의존성 변경과 함께 커밋한다. 잠금 파일을 삭제하거나 다른 도구의 잠금 파일과 혼용하지 않는다.
- 일반적인 설치, 파일 작업, Lint, Test와 Build는 중간 승인 없이 진행한다.
- 프로젝트 방향 변경, 파괴적 작업과 중요한 외부 서비스 변경은 실행 전에 사용자 판단을 받는다.
- API 키와 민감 설정은 `.env`에 두고 `.env`를 Git에 포함하지 않는다.

## 검증과 완료

- 관련 Test, Lint와 Build를 로컬에서 가능한 범위까지 실행한다.
- 버그 수정에는 가능한 경우 회귀 테스트를 추가한다.
- 인증·권한·결제·개인정보·DB·핵심 로직은 정상·실패·권한 경계를 검증한다.
- 사용자 화면은 지원 대상 화면 크기와 주요 브라우저에서 확인한다. 자동 접근성 검사만으로 완료 처리하지 않는다.
- 실패하거나 실행하지 못한 검사를 숨기지 않는다.
- 필수 리뷰의 미실행, 스킵, 조회 실패와 판단 불가는 통과가 아니다. 실제 검증 결과와 대상 커밋을 확인한다.
- 간헐적이거나 영향이 작은 문제는 안전성·보안성에 영향이 없을 때만 근거를 남겨 백로그로 이관한다.
- 필수 CI 실패, 회귀, 보안·데이터 손상 위험은 백로그 처리만으로 병합하지 않는다.
- 완료 보고에는 변경 파일, 주요 결정, 실제 검증 결과와 남은 위험을 포함한다.

## Git·PR

- 브랜치명은 `feature/설명`, `fix/설명`, 필요 시 `refactor/설명`, `chore/설명` 형식을 사용한다.
- 기본 브랜치에 직접 push하지 않는다.
- 커밋·PR 제목과 최종 병합 커밋 제목은 `feat: 한국어 설명`처럼 허용 접두사와 간결한 한국어 설명을 사용한다. 일반 커밋과 squash 병합 커밋은 제목 한 줄만 쓰고 본문을 쓰지 않는다. 상세 내용과 Issue 종료 키워드는 PR 본문에 기록한다. 허용 접두사, Windows 명령과 병합 후 검증은 `.ai/policies/git-messages.md`를 따른다.
- 구현 완료 후 로컬 검증을 수행하고 commit, push, PR 생성을 진행한다.
- 자동 병합은 기본값으로 사용하지 않는다.
- 높은 위험의 변경은 구현에 참여하지 않은 다른 AI Agent의 독립 검증을 거친다. 같은 AI의 자체 검토는 독립 검증이 아니다.
- PR에는 단일 metadata 영역에 구현 Agent와 위험도를 기록한다. 구현 Agent가 불명확하면 고위험 독립 검증 완료로 처리하지 않는다.
- 기본 GitHub Actions 게이트는 AI를 호출하지 않고 최신 변경의 리뷰 근거와 사람 확인을 검증한다. 기본값에서 API 과금, 자동 병합과 로컬 중복 자동 리뷰를 사용하지 않는다.
- 구독 리뷰 실행을 프로젝트에 연결할 때만 인증·호출 조건을 확정한다. 필요한 리뷰 실행 외의 AI 사용량 소모, 중복 호출, 무한 재시도와 추가 과금으로의 전환을 금지한다.
- AI 인증은 GitHub Environment Secrets에 두고 해당 리뷰 실행 단계에만 전달한다. 로그·댓글·artifact·캐시와 인계 문서에 인증값을 남기지 않는다. 기본 게이트에는 AI 인증 토큰이 필요 없다.
- AI 리뷰에서 문제가 발견되면 구현 Agent가 수정하고 CI를 다시 통과해야 한다.
- 여러 Agent가 협업하는 프로젝트는 `.ai/policies/multi-agent-collaboration.md`를 적용한다. 역할, 전달 경로와 사용자 판단 경계를 먼저 확정한다.
- 자동 논의·수정·재검증이 이어지는 대규모 협업은 `.ai/templates/MULTI_AGENT_WORKFLOW.md`를 복사해 프로젝트별 실행 구조와 안전장치를 설계한 뒤 도입한다.
- `.github/workflows/` 등 CI/CD 변경은 높은 위험으로 취급하며 자동 수정·자동 병합하지 않는다.
- 자동화 조건은 fail-closed로 처리한다. 값 누락, 예상하지 못한 상태와 명령 실패는 사람 확인 상태로 둔다.
- 리뷰 자동화를 도입하거나 변경할 때만 `.ai/policies/review-automation.md`를 적용한다. 자동화를 사용하지 않아도 필요한 독립 AI 검증은 수행한다.

## 문서 생명주기

- 루트 `README.md`는 프로젝트 초안이 잡혀 실제로 설명할 내용이 생겼을 때 만든다.
- 중요한 문제 해결은 README에 문제, 원인, 시도, 해결과 남은 한계를 정직하게 기록한다.
- `CHANGELOG.md`는 작업 또는 버전에서 코드 포함 무엇이 수정됐는지 기록할 시점에 만든다.
- `PATCH_NOTES.md`는 GitHub Release에서 외부인이 볼 기능·UI의 추가, 변경과 삭제 내용을 기록할 시점에 만든다.
- `LICENSE`는 사용자가 저작권·이용 조건을 결정했을 때만 추가한다.
- `CONTRIBUTING.md`는 외부 기여를 받을 때만 추가한다.
- Agent 전환 시에만 `.ai/templates/HANDOFF.md`를 복사해 루트 `HANDOFF.md`를 만들고 작업 완료 후 제거한다.

## 프로젝트 규칙 라우팅

- 새 프로젝트 설정: `.ai/checklists/project-init.md`
- 새 화면·UI 개편의 디자인 방향: `.ai/policies/design-direction.md`
- 여러 Agent 협업: `.ai/policies/multi-agent-collaboration.md`
- 대규모 멀티 Agent 실행 설계: `.ai/templates/MULTI_AGENT_WORKFLOW.md`
- 버그·실패 원인 분석: `.ai/policies/debugging.md`
- 위험도·테스트·독립 검증·CI 기준: `.ai/policies/verification.md`
- 리뷰 자동화 도입·변경: `.ai/policies/review-automation.md`
- 커밋·PR·병합 메시지와 병합 후 로컬 정리: `.ai/policies/git-messages.md`
- 비용 없는 리뷰 게이트 설정·사용: `.ai/checklists/review-gate-setup.md`
- 중간·높은 위험 작업 계획: `.ai/templates/WORK_PLAN.md`
- Agent 전환: `.ai/templates/HANDOFF.md`
- PR 작성: `.github/pull_request_template.md`

---

## 프로젝트별 컨벤션

- 프로젝트명: Photo Selector
- 프로젝트 목표: 여러 장의 사진에서 실패한 사진(흔들림·초점 불량·눈 감김)과 중복·유사 사진을 구분하고 좋은 사진을 추천한다. 최종 선택은 사용자가 한다.
- 기술 스택: React + Vite + TypeScript, Tailwind CSS
- 기술 선택 이유: 서버 없이 정적 배포가 가능하고 브라우저 내 분석(Web Worker·WASM·WebGPU)에 제약이 적다. 향후 PWA와 Capacitor로 같은 웹 코드를 모바일 앱에 재사용한다.
- 배포 환경: Vercel 정적 배포 (MVP는 서버 함수 미사용)
- 데이터 저장: MVP는 서버·DB 미사용, 브라우저 로컬 저장만 사용. 기기 간 취향 동기화가 필요해질 때 사용자 동의를 전제로 Supabase를 검토한다.
- 외부 서비스 연동: 없음. 분석 모델과 런타임 파일도 자체 도메인에서 제공하고 외부 CDN·분석 도구를 기본 사용하지 않는다.
- 지원 기기·브라우저: 최신 데스크톱 Chrome·Edge·Safari·Firefox, Android Chrome, iOS Safari. 최소 버전과 HEIC 처리 범위는 실기기 확인 후 확정한다.
- 패키지 관리 도구: npm
- 잠금 파일: `package-lock.json`
- Node 버전: `^22.22.2 || ^24.15.0 || >=26.0.0` (`package.json`의 `engines`, 잠금 파일 의존성 중 가장 엄격한 jsdom 기준). `.npmrc`의 `engine-strict`로 범위 밖 Node에서는 설치가 실패한다.
- 테스트 도구: Vitest + Testing Library(단위·컴포넌트), Playwright + axe-core(E2E·자동 접근성 보조 검사)
- E2E 대상: desktop-chromium, mobile-chromium(Pixel 7), mobile-webkit(iPhone 15). WebKit 결과는 실제 iOS Safari 확인을 대체하지 않는다.
- 커버리지 정책: 초기 미사용
- 백로그 위치: GitHub Issues 또는 필요 시 `.ai/BACKLOG.md`
- 레퍼런스 출처: 없음
- 명명 방식: 컴포넌트·타입은 PascalCase, 함수·변수는 camelCase, 컴포넌트 파일은 컴포넌트명과 같은 PascalCase, 그 밖의 모듈은 camelCase 파일명을 사용한다.

### 제품 원칙

- 원본 사진은 바이트 단위로 보존한다. 재압축·재인코딩·자동 수정·자동 삭제를 하지 않는다.
- 원본과 분석용 이미지(썸네일)를 데이터 구조에서 분리하고, 내보내기는 원본 바이트만 사용한다.
- 사진을 외부 서버로 전송하지 않는다.
- 추천은 보조 정보이며 사용자가 최종 선택한다.
- 분석 로직은 React·DOM에 의존하지 않는 모듈로 분리해 Web Worker와 향후 모바일 앱에서 재사용할 수 있게 한다.
- 대량 사진 처리 시 메모리 사용량과 화면 반응성을 관리한다.
- 사용자 선택 이력 기반 취향 학습을 후속 단계에서 추가할 수 있도록 선택 기록 구조의 확장성을 고려한다.

### 디자인 방향

- 디자인 시스템 사용 여부·선택 이유: 미정. 첫 실제 화면 작업 전에 `.ai/policies/design-direction.md`에 따라 확정한다.
- 브랜드 고유 요소와 유지할 자산: 미정. 첫 화면 작업 전 사용자 확인 필요.
- 화면 밀도·정보 계층·시각적 분위기: 미정. 사진이 주인공인 화면이므로 첫 화면 작업 전 사용자 확인 필요.
- 참고 범위와 피할 표현: 미정. 첫 화면 작업 전 사용자 확인 필요.
- 현재 화면은 개발 환경 확인용 최소 화면이다.

### 명령

- 설치: `npm ci` (최초 E2E 실행 전 `npx playwright install chromium webkit`)
- 개발 실행: `npm run dev`
- Lint: `npm run lint`
- Type Check: `npm run typecheck`
- Test: `npm run test` (단위), `npm run test:e2e` (E2E, 빌드 결과물 대상)
- Build: `npm run build`
- 리뷰 게이트 테스트: `npm run test:gate`
- 차단된 독립 리뷰의 관리자 검토 자료: `npm run review:attention -- owner/repo PR번호 [--check-draft <관리자가 작성한 초안 파일> | --confirm <관리자 보고서 댓글 URL>]` (GitHub에 쓰지 않음. `--check-draft`는 게시 전 읽기 전용 검사이며 확인 문구를 만들지 않음)
- 전체 검증: `npm run verify` (Lint → Type Check → Test → Build → E2E → 리뷰 게이트 테스트)
- CI: `.github/workflows/ci.yml`의 `verify` 작업이 모든 PR과 `main` push에서 Node 24.15.0으로 `npm ci` → Playwright 브라우저·시스템 의존성 설치 → `npm run verify`를 실행한다. 읽기 전용 토큰만 사용하고 시크릿을 쓰지 않는다.

### Git·배포 설정

- 기본 브랜치: `main`
- 브랜치 접두사: `feature`, `fix`, `refactor`, `chore`
- 버전 배포 사용 여부: 미정. 첫 공개 배포 전에 확정한다.
- 버전 기준 파일: `package.json`의 `version` (버전 배포를 사용할 경우)
- 태그 형식: `vX.Y.Z`
- 배포 절차 재정의: 없음
- 병합 후 로컬 정리: `.ai/policies/git-messages.md`의 "병합 후 로컬 정리"를 따른다. 미커밋 파일이 있거나 사용 중인 worktree, 병합된 PR head에 없는 커밋이 있는 브랜치는 정리하지 않고 보고한다.
- 임시 산출물: 리뷰 원문, 로그, 병합 준비 자료는 세션 임시 폴더에 둔다. 저장소 루트나 저장소 밖 형제 폴더(`photo-selector-*`)에 남기지 않는다. 계속 보관할 근거는 PR 본문이나 게이트 보고서 댓글에 남긴다.

### 리뷰 자동화 설정

- 사용 여부: 기본 게이트 제공, AI 실행 연동은 프로젝트별 선택
- 추가 API 과금: 사용 안 함
- 게이트 가변 설정: `.ai/review-config.json` (위험 경로·중간 위험 정책·사람 구현 시 기본 reviewer). 검사 이름 `independent-review`와 GitHub Actions 앱 출처 검증은 고정 계약이다.
- 리뷰 도구·신뢰할 작성자 식별 정보: Claude 구현 PR의 기본 Codex 검토는 구현 세션 안에서 진행한다. Claude가 구현과 로컬 검증을 마친 뒤 개발자 로컬 Claude Code의 Codex 플러그인 리뷰어(`/codex:review --base main`, 또는 같은 리뷰어를 부르는 `codex-companion.mjs review --wait --base main`)를 실행한다. 지적을 수정한 뒤에는 바뀐 head만 다시 검토한다. 이 결과가 게이트 보고서의 기본 근거다. 같은 base/head는 다시 검토하지 않으며, 실행 중·스킵·한도 초과는 검토 완료가 아니다. 모델·추론 강도는 `.codex/config.toml`(기본 `gpt-6.2-sol`, `medium`)을 따르며 ChatGPT 구독 인증만 사용한다. 고위험 변경의 독립 리뷰는 `high`를 사용한다. 추론 강도는 위험도에 따라 자동 전환되지 않으므로 리뷰 실행 전에 `.codex/config.toml`의 `model_reasoning_effort`를 `high`로 수동 설정하고, 리뷰 종료 후 `medium`으로 복원한다. 결과는 사람이 확인한다.
- 별도 Codex CLI 독립 리뷰: 새 Codex 세션, `codex exec`·`codex review`, `.ai/prompts/independent-pr-review.md`를 쓰는 추가 독립 리뷰와 그 보고서 파일은 사용자가 직접 요청할 때만 만든다. 구현 Agent가 스스로 추가 리뷰 세션을 열거나 리뷰를 중복 실행하지 않는다. Codex가 구현에도 참여해 위 검토가 독립 검증이 될 수 없으면 추가 리뷰를 임의로 실행하지 말고 사용자에게 알린다.
- 로컬 자동 리뷰: Codex 플러그인 Stop 리뷰 게이트와 Codex GitHub Automatic reviews 모두 사용 안 함. 켜면 위 검토와 중복된다.
- 게이트 완료 기준: 최신 fingerprint·보고서 근거·관리자 확인, critical/high/medium 미해결 0건
- Shadow 판정(관찰용): `.ai/review-config.json`의 `shadow` 설정으로 위험도별 자동 판정 후보를 Actions Summary에만 기록한다. 기존 `independent-review` 결론·병합에 영향이 없고 별도 check를 게시하지 않는다. 신뢰할 Codex GitHub 리뷰 작성자는 `chatgpt-codex-connector[bot]`(사용자 ID 199175422, 앱 ID 1144995)이다. 구현 Agent와 관리자가 같은 GitHub 인증을 공유하므로 관리자 댓글만으로 사람의 판단을 증명할 수 없다는 위험은 해결되지 않았다.
- 병합 도구: `.github/scripts/merge-pr.mjs`(squash만, 로컬에서 명시적으로 실행). 병합 전 `--dry-run`으로 판정을 확인한다. High는 `/review-gate` 확인과 별개로 관리자가 직접 작성한 `/merge-approve <head SHA> <fingerprint>`가 필요하다. Agent는 이 승인 댓글과 `/review-gate` 확인 댓글을 대신 작성하지 않는다. 기존 게이트 성공은 check의 proof v2 근거 digest가 지금 근거와 같을 때만 신뢰하고, 판정 코드가 기본 브랜치와 다르면 병합하지 않는다. 위험도 기준 자동 병합과 Codex 리뷰 자동 요청은 제공하지 않으며 후속 Phase에서 사용자 승인을 받은 별도 높은 위험 PR로만 도입한다.
- AI 요청 방식: 프로젝트에서 확정, 게이트에서 자동 호출하지 않음
- 로컬 리뷰 자동 게시: Claude 구현 PR에서는 `npm run review:publish -- owner/repo PR번호 --plugin-root <설치된 플러그인 루트> --session <현재 Claude 세션 ID>`로 기존 native reviewer 1회와 게시를 연결한다. 같은 base/head에 별도 `/codex:review`를 중복 실행하지 않는다. `docs/local-review-publishing.md`의 미인증 표시·게시 영수증·관리자 직접 확인을 유지한다. Codex 구현 PR은 이 경로를 독립 검증으로 쓰지 않는다. 관리자 보고서 수동 복사는 앞으로 기본 흐름에서 필요 없지만 `/review-gate`와 `/merge-approve`는 계속 관리자가 직접 작성한다. unknown·리뷰어 로컬 검사 실패로 자동 게시가 차단되면 wrapper가 기존 완료 ledger·job 기록으로 만든 관리자 검토 초안과 `npm run review:attention`(초안 재생성·`--check-draft` 게시 전 검사·`--confirm` 확인 문구 준비)을 사용한다. 초안과 `/review-gate`의 게시는 관리자가 직접 하며 Agent는 대신 게시하지 않는다. main 도입 전 실환경 게시를 활성화하지 않는다.
- AI 자동 재시도: 기본 0회, 실패·한도 초과는 사람 확인
- 동일 리뷰 식별: 저장소·PR·base/head SHA·위험도·구현 Agent·설정 fingerprint
- 인증 토큰: 기본 게이트 미사용, 리뷰 실행 연동 시에만 Environment Secrets 사용
- 병합 전 필수 알림·승인 단계: 없음
- 이중 기록 대상·기준 시스템·정합성 확인 방식: 해당 없음

AI 실행 연동을 도입할 때만 인증과 호출 설정을 확정한다. 특정 도구의 관찰된 동작을 다른 도구의 공통 사양으로 간주하지 않는다.

### 멀티 Agent 협업 설정

- 사용 여부: 미사용
- 역할 분담과 대체 순서: 해당 없음
- 이슈 전달·논의 경로와 기준 기록: 해당 없음
- 자동 진행 범위와 사용자 판단 필요 조건: 해당 없음
- 결과 보고·인계 형식: `HANDOFF.md`와 PR

협업을 도입할 때만 위 설정을 확정한다. 특정 AI, 채널 또는 자동화 도구를 기본값으로 고정하지 않는다.

### 추가 규칙

- 없음

### 문제에서 추가된 규칙

- 없음
