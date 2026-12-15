import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, unlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { localFixture, pr28Report, pr40FinalReport, pr40FinalJobLog, cleanJobLog } from './review-local-fixture.mjs';
import { runPluginPublication } from './review-plugin-cli.mjs';
import { runAttentionCli, attentionFailureMessage } from './review-attention-cli.mjs';
import { ledgerFileName, nodeFiles } from './review-attention.mjs';
import { runEvidenceCli } from './review-evidence-cli.mjs';
import { analyzeReviewText, parserVersion } from './review-result-parser.mjs';
import { parseConfirmation, reportHash, sha256 } from './review-gate-core.mjs';
import { evaluateDecisions, sensitiveKinds, registryFileName, assertNoRegisteredExternalReviews, externalFormat } from './review-dispositions.mjs';

// Issue #41 PR-A: 여러 독립 리뷰 근거와 관리자 지적 처분. 원본 ledger는 읽기만 하고, 처분은 관리자 결정 파일(JSON)에만 있으며 기본값은 미해결이다.
// PR #46의 실제 흐름(native 3회 + 사용자가 요청한 CLI 독립 리뷰 3회, 이전 HEAD의 High·Medium, 위험 수용 Medium)을 식별 정보 없이 재현한다.

const home = 'C:\\Users\\tester';
const repoRoot = `${home}\\work\\repo`;
// 경로 비식별화 fixture. 저장소 루트는 그 OS의 git이 돌려주는 형식(Windows git은 `C:/...`)일 때만 절대 경로로 인식되므로
// 실행 OS 형식(native)과 다른 OS 형식(foreign)을 함께 둔다. 기본 setup은 기존과 같이 Windows 형식 home·저장소 루트를 쓴다.
const windowsPaths = { home, repoRoot, top: 'C:/Users/tester/work/repo', sep: '\\' };
const posixPaths = { home: '/home/tester', repoRoot: '/home/tester/work/repo', top: '/home/tester/work/repo', sep: '/' };
const nativePaths = process.platform === 'win32' ? windowsPaths : posixPaths;
const foreignPaths = process.platform === 'win32' ? posixPaths : windowsPaths;
const admin = { id: 1, login: 'owner', type: 'User' };
const zero = { critical: 0, high: 0, medium: 0, low: 0 };
const writes = calls => calls.filter(args => args[0] !== 'api' || args.includes('-X') || args.includes('--method')
  || (args[1] !== 'graphql' && args.includes('-f')) || args.some(value => /^query=\s*mutation/.test(String(value))));

// PR #46 재현용 HEAD(식별 정보 없음). h1·h2는 이전 HEAD, 현재 HEAD는 fixture의 target.head다.
const h1 = '1'.repeat(40);
const h2 = '2'.repeat(40);

async function setup(t, { report = pr40FinalReport, log = pr40FinalJobLog(report), paths = windowsPaths } = {}) {
  // 실행 위치(홈·저장소 루트)는 실행마다 바꿀 수 있다(저장소 이동·루트 확인 실패 재현). top이 null이면 git이 루트를 돌려주지 못한다.
  const env = { paths };
  const f = localFixture();
  const { target } = await f.result();
  const directory = mkdtempSync(join(tmpdir(), 'review-dispositions-test-'));
  const inputs = mkdtempSync(join(tmpdir(), 'review-dispositions-input-'));
  t.after(() => { rmSync(directory, { recursive: true, force: true }); rmSync(inputs, { recursive: true, force: true }); });
  const ledgerPath = join(directory, ledgerFileName(target));
  const logPath = join(inputs, 'job-1.log');
  if (log !== null) writeFileSync(logPath, log);
  const output = { review: 'Review', threadId: 'thread-1', target: { mode: 'branch', baseRef: target.base }, codex: { status: 0, stdout: report } };
  const job = { id: 'job-1', kind: 'review', status: 'completed', sessionId: 'session-1', threadId: 'thread-1', turnId: 'turn-1',
    createdAt: '2026-11-09T00:00:01Z', completedAt: '2026-11-09T00:01:00Z', result: output, logFile: logPath };
  const calls = { reviews: 0 };
  const plugin = args => {
    if (args[0] === 'review') { calls.reviews++; return output; }
    return { job: { status: 'completed' }, storedJob: job };
  };
  // 후속 Issue 조회(읽기 전용). 47은 열린 Issue, 48은 닫힌 Issue, 49는 PR이다.
  const issues = { 47: { number: 47, state: 'open' }, 48: { number: 48, state: 'closed' }, 49: { number: 49, state: 'open', pull_request: {} } };
  const ghCalls = [];
  const gh = args => {
    ghCalls.push(args);
    const issue = args[0] === 'api' && /^repos\/owner\/repo\/issues\/(\d+)$/.exec(args[1] ?? '');
    if (issue) { if (!issues[issue[1]]) throw Object.assign(new Error('Not Found'), { stderr: '(HTTP 404)' }); return JSON.stringify(issues[issue[1]]); }
    return f.gh(args);
  };
  const commits = new Set([target.head, target.base, h1, h2]);
  const git = args => {
    if (args[1] === '--git-path') return join(directory, args[2]);
    if (args[0] === 'cat-file') { if (!commits.has(args.at(-1))) throw new Error('missing'); return 'commit\n'; }
    if (args[1] === '--show-toplevel') { if (env.paths.top === null) throw new Error('not a git repository'); return env.paths.top; }
    return args.at(-1) === 'HEAD' ? target.head : target.base;
  };
  const outputs = []; const cliOut = []; const cliErr = [];
  const publish = () => runPluginPublication({ options: { repository: 'owner/repo', number: 1, session: 'session-1' }, gh, git, plugin,
    now: () => '2026-11-09T00:00:00Z', maxPolls: 1, sleep: async () => {}, out: text => outputs.push(JSON.parse(text)), homeDir: env.paths.home, files: { ...nodeFiles, exists: path => path === env.paths.top || nodeFiles.exists(path) } });
  const attention = (...extra) => runAttentionCli({ argv: ['owner/repo', '1', ...extra], gh, git, homeDir: env.paths.home,
    files: { ...nodeFiles, exists: path => path === env.paths.top || nodeFiles.exists(path) },
    out: text => cliOut.push(JSON.parse(text)), err: text => cliErr.push(text) });
  let nextId = 400;
  const post = (body, user = admin) => {
    const id = nextId++;
    f.comments.push({ id, user, created_at: '2026-11-10T00:05:00Z', updated_at: '2026-11-10T00:05:00Z', body,
      html_url: `https://github.com/owner/repo/pull/1#issuecomment-${id}` });
    return `https://github.com/owner/repo/pull/1#issuecomment-${id}`;
  };
  const snapshot = () => Object.fromEntries(readdirSync(directory).sort().map(name => [name, readFileSync(join(directory, name), 'utf8')]));
  const s = { f, target, directory, inputs, ledgerPath, calls, ghCalls, gh, git, publish, attention, outputs, cliOut, cliErr, post, snapshot, commits };
  // 이전 HEAD의 native 완료 ledger(현재 HEAD ledger와 같은 세션·job 형식, 대상·원문만 다름).
  s.priorNative = ({ head, base = target.base, report: priorReport, fingerprint = sha256(`fp-${head}`), parser = parserVersion, number = 1, repository = 'owner/repo' }) => {
    const current = JSON.parse(readFileSync(ledgerPath, 'utf8')).result;
    const priorTarget = { ...target, repository, number, head, base, fingerprint };
    const parsed = analyzeReviewText(priorReport);
    const result = { ...structuredClone(current), target: priorTarget, report: priorReport, findings: parsed.findings, reviewerChecks: parsed.reviewerChecks,
      source: { ...current.source, outputHash: reportHash(priorReport) } };
    const ledger = { state: 'completed', target: priorTarget, session: 'session-1', result, ...(parser === null ? {} : { parserVersion: parser }) };
    const path = join(directory, ledgerFileName(priorTarget));
    writeFileSync(path, JSON.stringify(ledger));
    return path;
  };
  // 사용자가 요청한 외부 리뷰(예: Codex CLI) 기록과 원문 파일. 등록 전 원래 파일은 저장소 밖 입력 폴더에 있다.
  s.externalRecord = (name, { head = target.head, base = target.base, findings = [], raw = `Review of ${head.slice(0, 7)}\n`, ...extra } = {}) => {
    writeFileSync(join(inputs, `${name}.md`), raw);
    const record = { format: externalFormat, repository: 'owner/repo', number: 1, base, head, fingerprint: null, policySha: null, kind: 'codex-cli', reviewer: 'codex',
      independence: '사용자가 요청한 새 Codex CLI 세션(구현 세션과 분리)', scope: `git diff ${base.slice(0, 7)}...${head.slice(0, 7)}`,
      completedAt: extra.completedAt ?? '2026-12-01T00:00:00Z', rawFile: `${name}.md`, findings, ...extra };
    const path = join(inputs, `${name}.json`);
    writeFileSync(path, JSON.stringify(record, null, 2));
    return path;
  };
  s.decisionsPath = () => join(directory, readdirSync(directory).find(name => /^photo-selector-review-decisions-[a-f0-9]{64}\.json$/.test(name)));
  s.readDecisions = () => JSON.parse(readFileSync(s.decisionsPath(), 'utf8'));
  // 관리자가 결정 파일을 직접 고치는 단계(테스트에서는 관리자 역할). 도구는 이 파일을 쓰지 않는다.
  s.decide = (edit, note = '') => {
    const decisions = s.readDecisions();
    decisions.note = note;
    for (const entry of decisions.decisions) Object.assign(entry, edit(entry) ?? {});
    writeFileSync(s.decisionsPath(), `${JSON.stringify(decisions, null, 2)}\n`);
  };
  s.draft = async (...extra) => { assert.equal(await s.attention(...extra), 0, s.cliErr.at(-1)); return readFileSync(s.cliOut.at(-1).draftPath, 'utf8'); };
  // 마지막 실패 안내(규칙 위반 상세 JSON은 그 뒤에 따로 출력된다).
  s.failure = code => assert.equal(s.cliErr.filter(text => !text.startsWith('{')).at(-1), attentionFailureMessage({ code }), s.cliErr.at(-1));
  s.usePaths = next => { env.paths = next; };
  return s;
}

const cliFinding = (id, severity, title) => ({ id, severity, title, location: 'src/lib/example.ts:10', evidence: `${title} (원문 발췌 요약)` });

// ---------------------------------------------------------------------------------------------------------------------

test('PR #46 재현: 이전 HEAD High·Medium과 외부 CLI 리뷰가 처분 없이 사라지지 않고, 관리자 결정 후에만 위험 수용 Medium을 기록한 확인 문구를 만듦', async t => {
  const s = await setup(t);
  assert.equal(await s.publish(), 2); // 현재 HEAD native: unknown 1(자동 게시 차단)
  const ledgerText = readFileSync(s.ledgerPath, 'utf8');
  // native 이전 HEAD 2회(h1 unknown, h2 지적 없음) + CLI 3회(h1: H1 M1 L1, h2: M1 이월 L2, 현재: M1 이월)
  const priorPaths = [s.priorNative({ head: h1, report: pr40FinalReport }), s.priorNative({ head: h2, report: 'No actionable defects were found. Lint passed. Build and E2E were not run.' })];
  const priorTexts = priorPaths.map(path => readFileSync(path, 'utf8'));
  const cli1 = s.externalRecord('cli-h1', { head: h1, completedAt: '2026-12-10T00:00:00Z', findings: [cliFinding('F1', 'high', '고해상도 원본 디코딩 예산 초과'),
    cliFinding('F2', 'medium', '동시 디코딩 상한 미적용 경로'), cliFinding('F3', 'low', '주석 오타')] });
  const cli2 = s.externalRecord('cli-h2', { head: h2, completedAt: '2026-12-11T00:00:00Z', findings: [cliFinding('F1', 'medium', '동시 디코딩 상한 미적용 경로(이월)'),
    cliFinding('F2', 'low', '로그 문구'), cliFinding('F3', 'low', '테스트 이름')] });
  const cli3 = s.externalRecord('cli-h3', { completedAt: '2026-12-12T00:00:00Z', findings: [cliFinding('F1', 'medium', '동시 디코딩 상한 미적용 경로(이월)')] });
  const draft = await s.draft('--external', cli1, '--external', cli2, '--external', cli3);
  const out = s.cliOut.at(-1);
  assert.deepEqual(out.registered.map(item => item.state), ['registered', 'registered', 'registered']);
  assert.equal(out.evidence.reviews, 6); assert.equal(out.evidence.decisionsState, 'template-created');
  assert.deepEqual(out.evidence.counts.found, { critical: 0, high: 1, medium: 3, low: 3 });
  assert.deepEqual(out.evidence.counts.open, { critical: 0, high: 1, medium: 3, low: 3 });
  assert.equal(out.evidence.confirmable.ok, false);
  assert.match(draft, /## 9\. 리뷰 근거 목록/); assert.match(draft, /## 10\. 지적 처분/);
  assert.match(draft, /\| 발견\(모든 리뷰 기록의 원래 지적 수, 중복 포함\) \| 0 \| 1 \| 3 \| 3 \|/);
  assert.match(draft, /아니오\(이전 HEAD·base\)/);
  // 템플릿은 모든 지적을 미해결로 둔다(AI가 처분을 채우지 않음).
  assert.ok(s.readDecisions().decisions.every(entry => entry.disposition === 'open' && entry.reason === '' && entry.followUpIssue === null));
  // 처분 없이 게시한 초안으로는 확인 문구를 만들지 않는다(이전 HEAD High·외부 Medium 미해결).
  assert.equal(await s.attention('--confirm', s.post(draft)), 1); s.failure('review-dispositions-unresolved');

  // 관리자 결정: h1 High는 현재 HEAD 검증으로 수정됨, Medium 3건은 같은 지적으로 통합 후 후속 Issue와 함께 위험 수용, Low는 오탐·미해결.
  const ids = s.readDecisions().decisions.map(entry => entry.finding);
  const mediumCanonical = ids.find(id => id.startsWith('codex-cli-') && id.includes(s.target.head.slice(0, 7)) && id.endsWith(':F1'));
  s.decide(entry => {
    if (entry.severity === 'high') return { disposition: 'fixed', verification: '현재 HEAD에서 42MP 2장 동시 분석 10/10 통과(별도 실기기 기록)', verifiedHead: s.target.head };
    if (entry.severity === 'medium' && entry.finding === mediumCanonical) return { disposition: 'accepted-risk', reason: '실제 영향은 저사양 기기의 대기 시간 증가에 한정', verification: 'iPhone 13 10/10, 원격 CI 성공', followUpIssue: 47 };
    if (entry.severity === 'medium') return { disposition: 'duplicate', duplicateOf: mediumCanonical, reason: '같은 코드 경로의 이월 지적(원문 F1 대조)' };
    if (entry.finding.endsWith(':F3') && entry.finding.includes(h1.slice(0, 7))) return { disposition: 'false-positive', reason: '해당 주석은 이번 변경에 없음' };
    return null;
  }, 'PR #46 재현: Medium 1건 위험 수용(#47)');
  const decided = await s.draft();
  const summary = s.cliOut.at(-1).evidence;
  assert.equal(summary.decisionsState, 'existing');
  assert.deepEqual(summary.counts.open, { critical: 0, high: 0, medium: 0, low: 2 });
  assert.deepEqual(summary.counts.acceptedRisk, { critical: 0, high: 0, medium: 1, low: 0 });
  assert.deepEqual(summary.counts.fixed, { critical: 0, high: 1, medium: 0, low: 0 });
  assert.deepEqual(summary.counts.distinct, { critical: 0, high: 1, medium: 1, low: 3 });
  assert.match(decided, /\| 위험 수용 \| [^\n]* \| #47 \|/); assert.match(decided, /결정 파일 메모: PR #46 재현/);
  const url = s.post(decided);
  assert.equal(await s.attention('--confirm', url), 0, s.cliErr.at(-1));
  const prepared = s.cliOut.at(-1);
  // 게이트가 검증하는 findings는 미해결 수(Medium 0)이고, 발견·수용 Medium은 따로 남는다(수용 Medium을 발견 수에서 지우지 않음).
  assert.deepEqual(prepared.confirmation.findings, { critical: 0, high: 0, medium: 0, low: 2, unknown: 1 });
  assert.deepEqual(prepared.confirmation.found, { critical: 0, high: 1, medium: 3, low: 3 });
  assert.deepEqual(prepared.confirmation.accepted, { critical: 0, high: 0, medium: 1, low: 0 });
  assert.equal(prepared.confirmation.reviews.length, 6);
  assert.deepEqual(prepared.confirmation.reviews.filter(review => review.current).map(review => review.kind).sort(), ['codex-cli', 'codex-native']);
  assert.equal(prepared.confirmation.decisionsHash, sha256(readFileSync(s.decisionsPath(), 'utf8').replace(/\r\n?/g, '\n')));
  // 기존 게이트는 추가 필드를 무시하고 findings만 검증한다. 관리자가 게시하면 통과한다.
  assert.deepEqual(parseConfirmation(prepared.text), prepared.confirmation);
  s.post(readFileSync(prepared.confirmationPath, 'utf8'));
  assert.equal((await s.f.collect()).packet.gate.state, 'success');
  // 원본 ledger·이전 HEAD ledger는 바뀌지 않았고, GitHub 쓰기·모델 재호출이 없다.
  assert.equal(readFileSync(s.ledgerPath, 'utf8'), ledgerText);
  assert.deepEqual(priorPaths.map(path => readFileSync(path, 'utf8')), priorTexts);
  assert.deepEqual(writes(s.ghCalls), []); assert.equal(s.calls.reviews, 1); assert.equal(s.f.dispatches.length, 0);
});

test('외부 CLI Medium을 등록하고 처분하지 않으면 확인 문구를 만들지 않음', async t => {
  const s = await setup(t);
  await s.publish();
  const draft = await s.draft('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'medium', '누락된 검증')] }));
  assert.match(draft, /\| 미해결 \| 0 \| 0 \| 1 \| 0 \|/);
  assert.equal(await s.attention('--confirm', s.post(draft)), 1); s.failure('review-dispositions-unresolved');
});

test('등록 뒤 --external을 생략해도 외부 리뷰가 근거 목록에 남고, 같은 내용 재등록은 바꾸는 것이 없음', async t => {
  const s = await setup(t);
  await s.publish();
  const record = s.externalRecord('cli', { findings: [cliFinding('F1', 'low', '문구')] });
  await s.draft('--external', record);
  const first = s.cliOut.at(-1);
  const before = s.snapshot();
  await s.draft();
  assert.equal(s.cliOut.at(-1).evidence.reviews, 2); assert.equal(s.cliOut.at(-1).evidence.evidenceListHash, first.evidence.evidenceListHash);
  assert.equal(s.cliOut.at(-1).draftPath, first.draftPath); assert.deepEqual(s.snapshot(), before);
  await s.draft('--external', record);
  assert.equal(s.cliOut.at(-1).registered[0].state, 'already-registered'); assert.deepEqual(s.snapshot(), before);
  // 원래 기록·원문 파일은 수정하지 않는다.
  assert.equal(JSON.parse(readFileSync(record, 'utf8')).format, externalFormat);
});

test('등록한 외부 리뷰 사본·등록부·이전 native ledger가 삭제·변경되면 자료를 만들지 않음', async t => {
  const variants = {
    'copy deleted': s => unlinkSync(join(s.directory, readdirSync(s.directory).find(name => name.startsWith('photo-selector-review-external-')))),
    'copy changed': s => {
      const path = join(s.directory, readdirSync(s.directory).find(name => name.startsWith('photo-selector-review-external-')));
      writeFileSync(path, readFileSync(path, 'utf8').replace('"severity":"medium"', '"severity":"low"'));
    },
    'registry deleted': s => unlinkSync(join(s.directory, registryFileName({ repository: 'owner/repo', number: 1 }))),
    'registry changed': s => {
      const path = join(s.directory, registryFileName({ repository: 'owner/repo', number: 1 }));
      const registry = JSON.parse(readFileSync(path, 'utf8')); registry.entries = registry.entries.filter(entry => entry.type !== 'external');
      writeFileSync(path, JSON.stringify(registry));
    },
    'prior native deleted': (s, prior) => unlinkSync(prior),
  };
  for (const [name, mutate] of Object.entries(variants)) {
    await t.test(name, async t => {
      const s = await setup(t);
      await s.publish();
      const prior = s.priorNative({ head: h1, report: 'No findings. [P2] Missing bound.' });
      await s.draft('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'medium', '누락된 검증')] }));
      mutate(s, prior);
      const before = s.snapshot();
      assert.equal(await s.attention(), 1);
      s.failure('review-evidence-registry-broken');
      assert.deepEqual(s.snapshot(), before);
    });
  }
  // 원문 파일 변경은 등록 시점 사본으로 대조한다. 바뀐 원문을 다시 등록하면 다른 근거로 추가된다(기존 근거는 그대로 남음).
  await t.test('raw changed after registration', async t => {
    const s = await setup(t);
    await s.publish();
    const record = s.externalRecord('cli', { findings: [cliFinding('F1', 'medium', '누락된 검증')] });
    await s.draft('--external', record);
    writeFileSync(join(s.inputs, 'cli.md'), 'changed raw text\n');
    // 바뀐 원문은 새 근거로 추가 등록되고, 기존 결정 파일은 근거 목록과 맞지 않아 새 템플릿을 옆에 만든다(기존 파일은 그대로).
    const decisionsBefore = readFileSync(s.decisionsPath(), 'utf8');
    assert.equal(await s.attention('--external', record), 1); s.failure('review-decisions-stale');
    const { templatePath } = JSON.parse(s.cliErr.at(-1));
    assert.equal(JSON.parse(readFileSync(templatePath, 'utf8')).decisions.filter(entry => entry.severity === 'medium').length, 2);
    assert.equal(readFileSync(s.decisionsPath(), 'utf8'), decisionsBefore);
  });
});

test('이전 HEAD native High·Medium은 현재 HEAD가 깨끗해도 처분 전에는 미해결이며, 수정됨은 현재 HEAD 검증 근거가 있어야 함', async t => {
  const s = await setup(t);
  await s.publish();
  s.priorNative({ head: h1, report: 'Findings:\n- [P1] Export drops original bytes — src/lib/export.ts:10\n- [P2] Missing bound — src/lib/queue.ts:5' });
  const draft = await s.draft();
  assert.deepEqual(s.cliOut.at(-1).evidence.counts.open, { critical: 0, high: 1, medium: 1, low: 0 });
  assert.match(draft, /Export drops original bytes — src\/lib\/export\.ts:10/);
  assert.equal(await s.attention('--confirm', s.post(draft)), 1); s.failure('review-dispositions-unresolved');
  // 수정됨: 검증 근거 없음·다른 HEAD 검증은 거부
  s.decide(() => ({ disposition: 'fixed', verification: '', verifiedHead: s.target.head }));
  assert.equal(await s.attention(), 1); s.failure('review-decisions-invalid');
  assert.match(s.cliErr.at(-1), /fixed-needs-current-head-verification/);
  s.decide(() => ({ disposition: 'fixed', verification: '회귀 테스트 추가', verifiedHead: h1 }));
  assert.equal(await s.attention(), 1); assert.match(s.cliErr.at(-1), /fixed-needs-current-head-verification/);
  // 처분 항목을 지우면(언급 없음) 해결로 보지 않는다.
  const decisions = s.readDecisions(); decisions.decisions = decisions.decisions.slice(1);
  writeFileSync(s.decisionsPath(), JSON.stringify(decisions));
  assert.equal(await s.attention(), 1); assert.match(s.cliErr.at(-1), /missing-decision/);
  // 관리자가 결정 파일을 지우면 다시 실행할 때 미해결 템플릿이 새로 만들어진다. 올바른 처분을 쓴다.
  rmSync(s.decisionsPath()); await s.draft();
  assert.equal(s.cliOut.at(-1).evidence.decisionsState, 'template-created');
  s.decide(() => ({ disposition: 'fixed', verification: '현재 HEAD 회귀 테스트·원격 CI 통과', verifiedHead: s.target.head }));
  const fixed = await s.draft();
  assert.equal(await s.attention('--confirm', s.post(fixed)), 0, s.cliErr.at(-1));
  assert.deepEqual(s.cliOut.at(-1).confirmation.fixed, { critical: 0, high: 1, medium: 1, low: 0 });
  assert.deepEqual(s.cliOut.at(-1).confirmation.findings, { critical: 0, high: 0, medium: 0, low: 0, unknown: 1 });
});

test('현재 HEAD에서 제기된 지적은 수정됨으로 처분할 수 없고, 현재 HEAD native 차단 지적은 처분과 관계없이 거부', async t => {
  await t.test('current-head external fixed', async t => {
    const s = await setup(t);
    await s.publish();
    await s.draft('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'medium', '누락된 검증')] }));
    s.decide(() => ({ disposition: 'fixed', verification: '수정함', verifiedHead: s.target.head }));
    assert.equal(await s.attention(), 1); assert.match(s.cliErr.at(-1), /fixed-but-raised-at-current-head/);
  });
  await t.test('current-head native medium', async t => {
    const s = await setup(t, { report: 'No findings. [P2] Missing bound.' });
    await s.publish();
    await s.draft();
    s.decide(() => ({ disposition: 'false-positive', reason: '관리자 판단' }));
    const draft = await s.draft();
    assert.match(draft, /현재 HEAD native 리뷰의 critical\/high\/medium 지적/);
    assert.equal(await s.attention('--confirm', s.post(draft)), 1); s.failure('review-attention-blocking-findings');
  });
});

test('Critical·High 위험 수용과 통합으로 심각도를 낮추는 시도는 거부, Medium 수용은 사유·검증·열린 후속 Issue가 모두 필요', async t => {
  const cases = [
    ['critical accept', [cliFinding('F1', 'critical', 'A')], () => ({ disposition: 'accepted-risk', reason: 'r', verification: 'v', followUpIssue: 47 }), /accept-forbidden-severity/],
    ['high accept', [cliFinding('F1', 'high', 'A')], () => ({ disposition: 'accepted-risk', reason: 'r', verification: 'v', followUpIssue: 47 }), /accept-forbidden-severity/],
    ['high merged into accepted low', [cliFinding('F1', 'high', 'A'), cliFinding('F2', 'low', 'B')],
      entry => entry.severity === 'high' ? { disposition: 'duplicate', duplicateOf: entry.finding.replace(':F1', ':F2'), reason: '같은 지적' } : { disposition: 'accepted-risk', reason: 'r', verification: 'v' }, /accept-forbidden-severity/],
    ['medium merged into accepted low without issue', [cliFinding('F1', 'medium', 'A'), cliFinding('F2', 'low', 'B')],
      entry => entry.severity === 'medium' ? { disposition: 'duplicate', duplicateOf: entry.finding.replace(':F1', ':F2'), reason: '같은 지적' } : { disposition: 'accepted-risk', reason: 'r', verification: 'v' }, /accepted-medium-needs-follow-up/],
    ['duplicate without reason', [cliFinding('F1', 'medium', 'A'), cliFinding('F2', 'medium', 'B')],
      entry => entry.finding.endsWith(':F1') ? { disposition: 'duplicate', duplicateOf: entry.finding.replace(':F1', ':F2') } : { disposition: 'false-positive', reason: 'r' }, /duplicate-needs-reason/],
    ['medium accept without verification', [cliFinding('F1', 'medium', 'A')], () => ({ disposition: 'accepted-risk', reason: 'r', verification: '', followUpIssue: 47 }), /accepted-needs-reason-and-verification/],
    ['medium accept without issue', [cliFinding('F1', 'medium', 'A')], () => ({ disposition: 'accepted-risk', reason: 'r', verification: 'v' }), /accepted-medium-needs-follow-up/],
    ['medium accept closed issue', [cliFinding('F1', 'medium', 'A')], () => ({ disposition: 'accepted-risk', reason: 'r', verification: 'v', followUpIssue: 48 }), /follow-up-issue-not-open:#48/],
    ['medium accept PR as issue', [cliFinding('F1', 'medium', 'A')], () => ({ disposition: 'accepted-risk', reason: 'r', verification: 'v', followUpIssue: 49 }), /follow-up-issue-not-open:#49/],
    ['medium accept missing issue', [cliFinding('F1', 'medium', 'A')], () => ({ disposition: 'accepted-risk', reason: 'r', verification: 'v', followUpIssue: 999 }), /follow-up-issue-not-open:#999/],
    ['false positive without reason', [cliFinding('F1', 'medium', 'A')], () => ({ disposition: 'false-positive', reason: ' ' }), /false-positive-needs-reason/],
    ['severity edited down', [cliFinding('F1', 'high', 'A')], () => ({ severity: 'low', disposition: 'accepted-risk', reason: 'r', verification: 'v' }), /severity-mismatch/],
    ['unknown disposition', [cliFinding('F1', 'medium', 'A')], () => ({ disposition: 'resolved' }), /"rule": "disposition"/],
  ];
  for (const [name, findings, edit, pattern] of cases) {
    await t.test(name, async t => {
      const s = await setup(t);
      await s.publish();
      await s.draft('--external', s.externalRecord('cli', { findings }));
      const decisionsBefore = readFileSync(s.decisionsPath(), 'utf8');
      s.decide(edit);
      const edited = readFileSync(s.decisionsPath(), 'utf8');
      assert.notEqual(edited, decisionsBefore);
      const before = s.snapshot();
      assert.equal(await s.attention(), 1);
      s.failure('review-decisions-invalid'); assert.match(s.cliErr.at(-1), pattern);
      // 도구는 결정 파일을 고치거나 다른 자료를 만들지 않는다.
      assert.deepEqual(s.snapshot(), before);
    });
  }
  await t.test('medium accept with open issue passes and keeps found count', async t => {
    const s = await setup(t);
    await s.publish();
    await s.draft('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'medium', 'A')] }));
    s.decide(() => ({ disposition: 'accepted-risk', reason: '영향 제한', verification: '원격 CI 성공', followUpIssue: 47 }));
    const draft = await s.draft();
    assert.equal(await s.attention('--confirm', s.post(draft)), 0, s.cliErr.at(-1));
    assert.deepEqual(s.cliOut.at(-1).confirmation.found, { ...zero, medium: 1 });
    assert.deepEqual(s.cliOut.at(-1).confirmation.accepted, { ...zero, medium: 1 });
    assert.equal(s.cliOut.at(-1).confirmation.findings.medium, 0);
  });
});

test('다른 PR·다른 base의 리뷰를 섞지 않고, 현재 HEAD와 이전 HEAD·base 리뷰를 구분', async t => {
  const s = await setup(t);
  await s.publish();
  // 다른 PR의 native ledger는 근거 목록에 넣지 않는다.
  s.priorNative({ head: h1, number: 2, report: 'No findings. [P0] Other PR.' });
  // 다른 PR의 외부 리뷰는 등록하지 않는다.
  assert.equal(await s.attention('--external', s.externalRecord('other-pr', { number: 2 })), 1); s.failure('review-evidence-target-mismatch');
  // 이 checkout에 없는 커밋을 대상으로 한 기록도 등록하지 않는다.
  assert.equal(await s.attention('--external', s.externalRecord('unknown-commit', { head: 'f'.repeat(40) })), 1); s.failure('review-evidence-target-mismatch');
  // 같은 HEAD의 다른 base 리뷰는 현재 대상이 아닌 근거로 남긴다.
  s.commits.add('a'.repeat(40));
  await s.draft('--external', s.externalRecord('other-base', { base: 'a'.repeat(40), findings: [cliFinding('F1', 'low', 'A')] }));
  const draft = readFileSync(s.cliOut.at(-1).draftPath, 'utf8');
  assert.equal(s.cliOut.at(-1).evidence.reviews, 2);
  assert.doesNotMatch(draft, /Other PR/);
  assert.match(draft, /\| `aaaaaaa` \| `9a16be0` \| 아니오\(이전 HEAD·base\) \|/);
  assert.match(draft, /\| `bbbbbbb` \| `9a16be0` \| 예 \|/);
});

test('보고서 게시 뒤 결정 파일·근거 목록이 바뀌면 그 보고서로 확인 문구를 만들지 않음', async t => {
  await t.test('decisions changed after posting', async t => {
    const s = await setup(t);
    await s.publish();
    await s.draft('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'low', 'A')] }));
    const url = s.post(await s.draft());
    s.decide(() => ({ disposition: 'false-positive', reason: '게시 뒤 변경' }));
    assert.equal(await s.attention('--confirm', url), 1); s.failure('review-evidence-report-mismatch');
  });
  await t.test('evidence added after posting', async t => {
    const s = await setup(t);
    await s.publish();
    const url = s.post(await s.draft());
    // 확인 단계에서 --external은 받지 않는다. 초안 단계에서 새 근거를 등록하면 이전 보고서는 재사용할 수 없다.
    assert.equal(await s.attention('--confirm', url, '--external', s.externalRecord('late')), 1);
    await s.draft('--external', s.externalRecord('late', { findings: [] }));
    assert.equal(await s.attention('--confirm', url), 1); s.failure('review-evidence-report-mismatch');
  });
  await t.test('evidence changed after decisions', async t => {
    const s = await setup(t);
    await s.publish();
    await s.draft('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'low', 'A')] }));
    const decisionsBefore = readFileSync(s.decisionsPath(), 'utf8');
    assert.equal(await s.attention('--external', s.externalRecord('cli2', { findings: [cliFinding('F1', 'medium', 'B')] })), 1);
    s.failure('review-decisions-stale');
    assert.match(s.cliErr.at(-1), /templatePath/);
    assert.equal(readFileSync(s.decisionsPath(), 'utf8'), decisionsBefore);
  });
  await t.test('old-format draft without evidence marker', async t => {
    const s = await setup(t);
    await s.publish();
    const draft = await s.draft();
    const old = draft.replace(/<!-- photo-selector-review-dispositions:v1 [^>]+ -->\n/, '');
    assert.equal(await s.attention('--confirm', s.post(old)), 1); s.failure('review-evidence-report-mismatch');
  });
});

test('native unknown·검사 실패·미실행 기록을 바꾸지 않고 표시하며, 구형 이전 ledger도 근거로 읽음', async t => {
  const s = await setup(t);
  await s.publish();
  assert.ok(analyzeReviewText(pr28Report).reviewerChecks.some(item => item.status === 'failed'));
  s.priorNative({ head: h1, report: pr28Report, parser: null });
  const draft = await s.draft();
  const review = s.cliOut.at(-1);
  assert.equal(review.evidence.reviews, 2);
  assert.match(draft, /\| `1111111` \| 아니오\(이전 HEAD·base\) \|[^\n]*\| [0-9]+ \| 실패 [^\n]+\|/);
  assert.match(draft, /native unknown·검사 실패·미실행은 각 리뷰 기록의 원래 판정입니다/);
  // 확인 문구의 unknown은 현재 HEAD native 기록의 원래 값이다.
  assert.equal(await s.attention('--confirm', s.post(draft)), 0, s.cliErr.at(-1));
  assert.equal(s.cliOut.at(-1).confirmation.findings.unknown, 1);
});

test('수집 직후(원문 미판정) ledger나 다른 실행의 등록부 lock이 있으면 자료를 만들지 않음', async t => {
  await t.test('captured ledger', async t => {
    const s = await setup(t);
    await s.publish();
    const prior = { ...s.target, head: h1 };
    writeFileSync(join(s.directory, ledgerFileName(prior)), JSON.stringify({ state: 'captured', target: prior, session: 'session-1', startedAt: '2026-11-09T00:00:00Z', output: {} }));
    assert.equal(await s.attention(), 1); s.failure('review-evidence-record-incomplete');
  });
  await t.test('registry lock', async t => {
    const s = await setup(t);
    await s.publish();
    writeFileSync(join(s.directory, `${registryFileName({ repository: 'owner/repo', number: 1 })}.lock`), '');
    assert.equal(await s.attention('--external', s.externalRecord('cli')), 1); s.failure('review-evidence-busy');
  });
  await t.test('repeated and concurrent drafts', async t => {
    const s = await setup(t);
    await s.publish();
    s.priorNative({ head: h1, report: 'No findings. [P3] Typo.' });
    const results = await Promise.all([s.attention(), s.attention(), s.attention()]);
    assert.deepEqual(results, [0, 0, 0]);
    assert.equal(new Set(s.cliOut.map(out => out.draftPath)).size, 1);
    assert.equal(new Set(s.cliOut.map(out => out.evidence.evidenceListHash)).size, 1);
    assert.equal(readdirSync(s.directory).filter(name => name.endsWith('.tmp') || name.endsWith('.lock')).length, 0);
  });
});

test('비밀값·개인정보를 받거나 게시 자료에 남기지 않음', async t => {
  const cases = {
    'token in raw': { raw: `log ghp_${'A'.repeat(36)}\n` },
    'api key in raw': { raw: `key sk-${'a'.repeat(30)}\n` },
    'account id in raw': { raw: '{"account_id": "x"}\n' },
    'email in record': { findings: [{ ...cliFinding('F1', 'low', 'A'), evidence: 'reported by someone@example.com' }] },
    'home path in record': { findings: [{ ...cliFinding('F1', 'low', 'A'), location: `${home}\\work\\repo\\src\\a.ts:1` }] },
    'users path in record': { scope: 'C:/Users/somebody/repo diff' },
  };
  for (const [name, extra] of Object.entries(cases)) {
    await t.test(name, async t => {
      const s = await setup(t);
      await s.publish();
      const before = s.snapshot();
      assert.equal(await s.attention('--external', s.externalRecord('cli', extra)), 1);
      s.failure('review-evidence-sensitive');
      assert.ok(!s.cliErr.join('\n').includes('A'.repeat(36)) && !s.cliErr.join('\n').includes('someone@example.com'));
      assert.deepEqual(s.snapshot(), before);
    });
  }
  // 9·10절(부록 제외)에 옮기는 native 지적 위치: 저장소 루트 → 상대 경로, 사용자 홈 → `~`. 원문 구분자는 유지한다.
  const tableSection = async (s, paths) => {
    const { repoRoot: root, home: user, sep } = paths;
    const slash = value => value.replaceAll('\\', '/');
    s.priorNative({ head: h1, report: ['Findings:',
      `- [P3] Typo — ${root}${sep}src${sep}a.ts:1-2`,
      `- [P3] Other — ${user}${sep}elsewhere${sep}b.ts:3`,
      `- [P3] Slash — ${slash(root)}/src/c.ts:4`].join('\n') });
    const draft = await s.draft();
    const section = draft.slice(draft.indexOf('## 9.'), draft.indexOf('## 부록.'));
    assert.ok(section.length > 0 && !section.includes(user) && !section.includes(slash(user)));
    return section;
  };
  const escaped = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await t.test('native location paths are relative in the dispositions table', async t => {
    // 실행 OS의 git이 돌려주는 저장소 루트: 원문 구분자(Windows는 역슬래시)와 `/` 표기 모두 저장소 상대 경로가 된다.
    const s = await setup(t, { paths: nativePaths });
    await s.publish();
    const section = await tableSection(s, nativePaths);
    const { sep } = nativePaths;
    assert.match(section, new RegExp(`Typo — ${escaped(`src${sep}a.ts:1-2`)} `));
    assert.match(section, new RegExp(`Other — ${escaped(`~${sep}elsewhere${sep}b.ts:3`)} `));
    assert.match(section, /Slash — src\/c\.ts:4 /);
    assert.ok(!section.includes(nativePaths.repoRoot) && !section.includes(nativePaths.top));
  });
  await t.test('other-OS repository root is not trusted as absolute, but the home path is still hidden', async t => {
    // 다른 OS 형식 저장소 루트(Linux의 `C:` 경로는 절대 경로가 아니고, Windows의 `/home/...`은 현재 드라이브 경로로 해석된다)는
    // 원문 위치와 같은 경로로 확인할 수 없으므로 저장소 상대 경로로 바꾸지 않는다.
    // 그래도 사용자 홈은 문자열 대조로 `~`가 되어 게시 자료에 남지 않는다(Linux CI 첫 실패에서 확인한 동작).
    const s = await setup(t, { paths: foreignPaths });
    await s.publish();
    const section = await tableSection(s, foreignPaths);
    const { sep } = foreignPaths;
    assert.match(section, new RegExp(`Typo — ${escaped(['~', 'work', 'repo', 'src', 'a.ts:1-2'].join(sep))} `));
    assert.match(section, new RegExp(`Other — ${escaped(`~${sep}elsewhere${sep}b.ts:3`)} `));
    assert.match(section, /Slash — ~\/work\/repo\/src\/c\.ts:4 /);
  });
  assert.deepEqual(sensitiveKinds('plain text'), []);
  assert.deepEqual(sensitiveKinds('/home/someone/x'), ['user-path']);
});

test('등록한 외부 리뷰가 있으면 봇 경로 확인 문구를 출력하지 않음(기존 자동 게시·영수증 기록은 그대로)', async t => {
  const report = 'No actionable defects were found. Lint passed. Build and E2E were not run.';
  const s = await setup(t, { report, log: cleanJobLog(report) });
  await assert.rejects(s.publish(), /완료를 확인하지 못함/);
  assert.equal(s.f.dispatches.length, 1);
  const published = await s.f.publish(JSON.parse(readFileSync(s.ledgerPath, 'utf8')).result); s.f.finish(published);
  // 외부 리뷰 등록은 관리자 초안 경로에서만 한다. 여기서는 다른 실행이 등록한 상태를 만든다.
  const { registerExternalReview } = await import('./review-dispositions.mjs');
  registerExternalReview({ recordPath: s.externalRecord('cli', { findings: [cliFinding('F1', 'medium', 'A')] }), target: s.target, implementedBy: 'claude',
    gitDir: s.directory, files: nodeFiles, git: s.git, homeDir: home });
  await assert.rejects(s.publish(), error => error.code === 'review-evidence-dispositions-required');
  assert.ok(!s.outputs.some(item => item.state === 'published-awaiting-human'));
  // 영수증 기록은 그대로 남는다(게시 사실은 바꾸지 않음).
  assert.match(JSON.parse(readFileSync(s.ledgerPath, 'utf8')).publication.commentUrl, /issuecomment-/);
  assert.throws(() => assertNoRegisteredExternalReviews({ gitDir: s.directory, pr: { repository: 'owner/repo', number: 1 }, files: nodeFiles }),
    error => error.code === 'review-evidence-dispositions-required');
  assert.doesNotThrow(() => assertNoRegisteredExternalReviews({ gitDir: s.directory, pr: { repository: 'owner/repo', number: 2 }, files: nodeFiles }));
  // review:evidence --confirmation도 같은 확인을 거친다(주입한 확인 함수가 실패하면 출력 없음).
  const out = []; const err = [];
  const status = await runEvidenceCli({ argv: ['owner/repo', '1', '--confirmation'], gh: s.gh, out: text => out.push(text), err: text => err.push(text),
    beforeConfirmation: async pr => assertNoRegisteredExternalReviews({ gitDir: s.directory, pr, files: nodeFiles }) });
  assert.equal(status, 1); assert.deepEqual(out, []);
});

test('보관 폴더에 근거·결정·초안 사본과 체크섬을 남기고 원본은 바꾸지 않음', async t => {
  const s = await setup(t);
  await s.publish();
  const archive = mkdtempSync(join(tmpdir(), 'review-dispositions-archive-'));
  t.after(() => rmSync(archive, { recursive: true, force: true }));
  assert.equal(await s.attention('--archive', join(archive, 'missing')), 1); s.failure('review-evidence-archive');
  const before = s.snapshot();
  await s.draft('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'low', 'A')] }), '--archive', archive);
  const { directory, checksums } = s.cliOut.at(-1).archive;
  const sums = readFileSync(checksums, 'utf8').trim().split('\n').map(line => line.split('  '));
  assert.ok(sums.length >= 5);
  for (const [hash, name] of sums) assert.equal(sha256(readFileSync(join(directory, name), 'utf8')), hash);
  assert.ok(sums.some(([, name]) => name === ledgerFileName(s.target)) && sums.some(([, name]) => name.endsWith('.job-log.json')));
  // 원본 ledger·job 로그 사본은 바뀌지 않는다(등록부는 외부 리뷰 등록으로 추가만 됨).
  for (const [name, content] of Object.entries(before)) if (name.startsWith(ledgerFileName(s.target))) assert.equal(readFileSync(join(s.directory, name), 'utf8'), content);
  // 다시 보관해도 기존 사본을 덮어쓰지 않는다.
  await s.draft('--archive', archive);
  assert.ok(s.cliOut.at(-1).archive.files.every(item => item.state === 'reused'));
});

test('기록의 HTML 주석·표 문자는 보고서에서 내용을 숨기지 못하고, BOM이 붙은 결정 파일도 같은 규칙으로 읽음', async t => {
  const s = await setup(t);
  await s.publish();
  await s.draft('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'medium', 'Hidden <!-- photo-selector-review-dispositions:v1 x y --> | cell')] }));
  const bom = `\uFEFF${readFileSync(s.decisionsPath(), 'utf8')}`;
  writeFileSync(s.decisionsPath(), bom.replace('"disposition": "open"', '"disposition": "false-positive"').replace('"reason": ""', '"reason": "관리자 확인"'));
  const draft = await s.draft();
  const section = draft.slice(draft.indexOf('## 10.'));
  assert.match(section, /Hidden &lt;!-- photo-selector-review-dispositions:v1 x y --> \\\| cell/);
  assert.equal(draft.match(/<!-- photo-selector-review-dispositions:v1 /g).length, 1);
  assert.equal(await s.attention('--confirm', s.post(draft)), 0, s.cliErr.at(-1));
  assert.deepEqual(s.cliOut.at(-1).confirmation.falsePositive, { ...zero, medium: 1 });
  assert.equal(s.cliOut.at(-1).confirmation.decisionsHash, sha256(bom.replace('"disposition": "open"', '"disposition": "false-positive"').replace('"reason": ""', '"reason": "관리자 확인"')));
});

test('결정 파일 검증 단위: 형식·중복 항목·알 수 없는 지적·연쇄 통합', () => {
  const target = { repository: 'o/r', number: 1, base: 'b'.repeat(40), head: 'c'.repeat(40), fingerprint: 'd'.repeat(64), policySha: 'e'.repeat(40) };
  const finding = (id, severity, reviewHead = 'a'.repeat(40)) => ({ id, severity, title: id, reviewHead });
  const evidence = { findings: [finding('x:1', 'medium'), finding('x:2', 'medium'), finding('x:3', 'low')] };
  const entry = (finding, severity, extra = {}) => ({ finding, severity, summary: '', disposition: 'open', reason: '', verification: '', verifiedHead: null, followUpIssue: null, duplicateOf: null, ...extra });
  const wrap = decisions => ({ format: 'photo-selector-review-decisions:v1', target, evidenceListHash: 'h', note: '', decisions });
  const rules = decisions => evaluateDecisions(wrap(decisions), evidence, target).violations.map(item => item.rule);
  assert.deepEqual(rules([entry('x:1', 'medium'), entry('x:2', 'medium'), entry('x:3', 'low')]), []);
  assert.ok(rules([entry('x:1', 'medium'), entry('x:1', 'medium'), entry('x:2', 'medium'), entry('x:3', 'low')]).includes('duplicate-entry'));
  assert.ok(rules([entry('x:1', 'medium'), entry('x:2', 'medium'), entry('x:3', 'low'), entry('y:1', 'low')]).includes('unknown-finding'));
  assert.ok(rules([entry('x:1', 'medium', { disposition: 'duplicate', duplicateOf: 'x:2', reason: 'r' }), entry('x:2', 'medium', { disposition: 'duplicate', duplicateOf: 'x:3', reason: 'r' }), entry('x:3', 'low')]).includes('duplicate-chain'));
  assert.ok(rules([entry('x:1', 'medium', { disposition: 'duplicate', duplicateOf: 'x:1', reason: 'r' }), entry('x:2', 'medium'), entry('x:3', 'low')]).includes('duplicate-target'));
  assert.ok(rules([entry('x:1', 'medium', { followUpIssue: 1 }), entry('x:2', 'medium'), entry('x:3', 'low')]).includes('follow-up-only-for-accepted'));
  assert.deepEqual(evaluateDecisions({ ...wrap([]), extra: 1 }, evidence, target).violations, [{ finding: null, rule: 'format' }]);
  // 통합 지적의 심각도는 가장 높은 지적을 따른다.
  const merged = evaluateDecisions(wrap([entry('x:1', 'medium', { disposition: 'duplicate', duplicateOf: 'x:3', reason: 'r' }), entry('x:2', 'medium'), entry('x:3', 'low')]), evidence, target);
  assert.deepEqual(merged.counts.open, { critical: 0, high: 0, medium: 2, low: 0 });
  assert.deepEqual(merged.counts.found, { critical: 0, high: 0, medium: 2, low: 1 });
});

test('새 실패 코드 안내는 고정 문구이며 원시 오류를 출력하지 않음', () => {
  for (const code of ['review-evidence-busy', 'review-evidence-external-invalid', 'review-evidence-target-mismatch', 'review-evidence-sensitive', 'review-evidence-registry-broken',
    'review-evidence-record-invalid', 'review-evidence-record-incomplete', 'review-evidence-report-mismatch', 'review-evidence-archive', 'review-decisions-invalid',
    'review-decisions-stale', 'review-dispositions-unresolved', 'review-evidence-archive-busy', 'review-evidence-archive-integrity']) {
    const text = attentionFailureMessage({ code, message: 'private detail' });
    assert.doesNotMatch(text, /private detail/); assert.doesNotMatch(text, /관리자 검토 자료 준비 중단/);
  }
});

// ---- PR #48 native 리뷰 Medium 3건 회귀 ----------------------------------------------------------------------------------

const escapeRe = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const folder = directory => Object.fromEntries(readdirSync(directory).sort().map(name => [name, readFileSync(join(directory, name), 'utf8')]));

test('자동 초안(wrapper)이 만든 결정 파일을 review:attention이 그대로 쓰고, 경로 표시 차이로 근거 목록 hash가 바뀌지 않음', async t => {
  await t.test('wrapper and attention share one evidence hash and display', async t => {
    const { repoRoot: root, sep } = nativePaths;
    const s = await setup(t, { paths: nativePaths, report: `No findings. [P2] Missing bound — ${root}${sep}src${sep}a.ts:3` });
    await s.publish();
    const wrapper = s.outputs.at(-1).adminDraft;
    assert.equal(wrapper.state, 'ready');
    const decisions = readFileSync(s.decisionsPath(), 'utf8');
    const draft = await s.draft();
    assert.equal(s.cliOut.at(-1).evidence.evidenceListHash, wrapper.evidence.evidenceListHash);
    assert.equal(readFileSync(s.decisionsPath(), 'utf8'), decisions);
    assert.ok(!readdirSync(s.directory).some(name => name.includes('.template-')));
    for (const text of [draft, readFileSync(wrapper.draftPath, 'utf8')]) {
      const section = text.slice(text.indexOf('## 9.'), text.indexOf('## 부록.'));
      assert.match(section, new RegExp(`Missing bound — ${escapeRe(`src${sep}a.ts:3`)} `));
      assert.ok(!section.includes(root) && !section.includes(nativePaths.home));
    }
  });
  await t.test('display context changes keep the hash, evidence changes invalidate decisions', async t => {
    const s = await setup(t, { paths: nativePaths });
    await s.publish();
    const { repoRoot: root, home: user, sep } = nativePaths;
    const report = title => `Findings:\n- [P2] ${title} — ${root}${sep}src${sep}a.ts:1\n- [P3] Note — ${user}${sep}notes.md:2`;
    s.priorNative({ head: h1, report: report('Old bound') });
    await s.draft();
    const hash = s.cliOut.at(-1).evidence.evidenceListHash;
    const decisions = readFileSync(s.decisionsPath(), 'utf8');
    // 같은 근거를 다른 실행 환경에서 읽는다: 저장소 루트 확인 실패, 다른 OS 형식 경로, 저장소를 다른 위치로 옮긴 경우.
    const moved = { ...nativePaths, repoRoot: `${nativePaths.repoRoot}-moved`, top: `${nativePaths.top}-moved` };
    for (const paths of [{ ...nativePaths, top: null }, foreignPaths, moved, nativePaths]) {
      s.usePaths(paths);
      await s.draft();
      assert.equal(s.cliOut.at(-1).evidence.evidenceListHash, hash, JSON.stringify(paths));
    }
    assert.equal(readFileSync(s.decisionsPath(), 'utf8'), decisions);
    assert.ok(!readdirSync(s.directory).some(name => name.includes('.template-')));
    // 실제 근거가 바뀌면(지적 수·심각도가 같고 제목만 달라도) 결정 파일은 무효다. 결정 파일은 고치지 않는다.
    s.priorNative({ head: h1, report: report('Other bound') });
    assert.equal(await s.attention(), 1); s.failure('review-decisions-stale');
    assert.equal(readFileSync(s.decisionsPath(), 'utf8'), decisions);
  });
});

test('Low 위험 수용은 후속 Issue 없이 가능하고, 지정한 후속 Issue는 확인하며, 통합 뒤 Medium은 Medium 조건을 따름', async t => {
  await t.test('low accept without follow-up issue', async t => {
    const s = await setup(t);
    await s.publish();
    await s.draft('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'low', 'A')] }));
    s.decide(() => ({ disposition: 'accepted-risk', reason: '영향 작음', verification: '원격 CI 성공' }));
    const draft = await s.draft();
    assert.ok(!s.ghCalls.some(args => /^repos\/owner\/repo\/issues\/[^/]+$/.test(String(args[1] ?? ''))));
    assert.equal(await s.attention('--confirm', s.post(draft)), 0, s.cliErr.at(-1));
    assert.deepEqual(s.cliOut.at(-1).confirmation.accepted, { ...zero, low: 1 });
  });
  const low = (extra = {}) => () => ({ disposition: 'accepted-risk', reason: 'r', verification: 'v', ...extra });
  const mergeInto = (severity, extra = {}) => entry => entry.finding.endsWith(':F1')
    ? { disposition: 'duplicate', duplicateOf: entry.finding.replace(':F1', ':F2'), reason: '같은 지적' } : low(extra)();
  const cases = [
    ['low accept with open issue', [cliFinding('F1', 'low', 'A')], low({ followUpIssue: 47 }), null, [47]],
    ['low merged into accepted low without issue', [cliFinding('F1', 'low', 'A'), cliFinding('F2', 'low', 'B')], mergeInto('low'), null, []],
    ['low accept closed issue', [cliFinding('F1', 'low', 'A')], low({ followUpIssue: 48 }), /follow-up-issue-not-open:#48/, [48]],
    ['low accept PR as issue', [cliFinding('F1', 'low', 'A')], low({ followUpIssue: 49 }), /follow-up-issue-not-open:#49/, [49]],
    ['low accept missing issue', [cliFinding('F1', 'low', 'A')], low({ followUpIssue: 999 }), /follow-up-issue-not-open:#999/, [999]],
    ['low accept zero issue', [cliFinding('F1', 'low', 'A')], low({ followUpIssue: 0 }), /follow-up-format/, []],
    ['low accept string issue', [cliFinding('F1', 'low', 'A')], low({ followUpIssue: '47' }), /follow-up-format/, []],
    ['medium merged into accepted low without issue', [cliFinding('F1', 'medium', 'A'), cliFinding('F2', 'low', 'B')], mergeInto('low'), /accepted-medium-needs-follow-up/, []],
    ['medium merged into accepted low with closed issue', [cliFinding('F1', 'medium', 'A'), cliFinding('F2', 'low', 'B')], mergeInto('low', { followUpIssue: 48 }), /follow-up-issue-not-open:#48/, [48]],
  ];
  for (const [name, findings, edit, pattern, lookups] of cases) {
    await t.test(name, async t => {
      const s = await setup(t);
      await s.publish();
      await s.draft('--external', s.externalRecord('cli', { findings }));
      s.decide(edit);
      const before = s.ghCalls.length;
      if (pattern === null) await s.draft();
      else { assert.equal(await s.attention(), 1); s.failure('review-decisions-invalid'); assert.match(s.cliErr.at(-1), pattern); }
      // Issue 조회에는 형식이 맞는 번호만 넘긴다(null·0·문자열은 조회하지 않음).
      const looked = s.ghCalls.slice(before).map(args => /\/issues\/([^/]+)$/.exec(String(args[1] ?? ''))?.[1]).filter(Boolean);
      assert.deepEqual(looked, lookups.map(String));
    });
  }
});

test('같은 보관 폴더에 근거·결정이 바뀔 때마다 버전별 사본을 더하고, 기존 사본·체크섬은 바꾸지 않음', async t => {
  const s = await setup(t);
  await s.publish();
  const archive = mkdtempSync(join(tmpdir(), 'review-dispositions-archive-'));
  t.after(() => rmSync(archive, { recursive: true, force: true }));
  const run = async (...extra) => { await s.draft(...extra, '--archive', archive); return s.cliOut.at(-1); };
  const first = await run('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'low', 'A')] }));
  const { directory } = first.archive;
  const sums = () => readFileSync(join(directory, 'SHA256SUMS.txt'), 'utf8').trim().split('\n').map(line => line.split('  '));
  const kept = folder(directory);
  const keptSums = sums();
  const unchanged = () => {
    for (const [name, content] of Object.entries(kept)) if (name !== 'SHA256SUMS.txt') assert.equal(readFileSync(join(directory, name), 'utf8'), content, name);
    const current = sums();
    for (const entry of keptSums) assert.ok(current.some(([hash, name]) => hash === entry[0] && name === entry[1]), entry[1]);
    for (const [hash, name] of current) assert.equal(sha256(readFileSync(join(directory, name), 'utf8')), hash, name);
  };
  // 같은 근거 반복 보관: 모두 재사용하고 폴더는 그대로다.
  const again = await run();
  assert.ok(again.archive.files.every(item => item.state === 'reused'));
  assert.deepEqual(folder(directory), kept);
  // 외부 리뷰를 더 등록하면 근거 목록이 바뀌어 기존 결정 파일은 무효(관리자가 새 템플릿으로 교체), 그 뒤 같은 폴더에 다시 보관한다.
  assert.equal(await s.attention('--external', s.externalRecord('cli2', { findings: [cliFinding('F2', 'low', 'B')], completedAt: '2026-12-02T00:00:00Z' })), 1);
  s.failure('review-decisions-stale');
  const { templatePath } = JSON.parse(s.cliErr.at(-1));
  writeFileSync(s.decisionsPath(), readFileSync(templatePath, 'utf8'));
  const second = await run();
  unchanged();
  // 관리자 결정이 바뀐 뒤에도 같은 폴더에 다시 보관한다.
  s.decide(() => ({ disposition: 'false-positive', reason: '관리자 확인' }));
  const third = await run();
  unchanged();
  // 각 보관 묶음은 근거 목록·결정 파일 hash와 snapshot 내용 hash로 식별하고, 묶음의 파일 목록과 hash가 실제 사본과 같다.
  const snapshots = readdirSync(directory).filter(name => /^snapshot-[a-f0-9]{12}-[a-f0-9]{12}-[a-f0-9]{16}\.json$/.test(name));
  assert.equal(snapshots.length, 3);
  for (const out of [first, second, third]) {
    const name = basename(out.archive.snapshot);
    assert.ok(name.startsWith(`snapshot-${out.evidence.evidenceListHash.slice(0, 12)}-${out.evidence.decisionsHash.slice(0, 12)}-`), name);
    const content = readFileSync(join(directory, name), 'utf8');
    assert.ok(name.endsWith(`-${sha256(content).slice(0, 16)}.json`), name);
    const manifest = JSON.parse(content);
    assert.equal(manifest.evidenceListHash, out.evidence.evidenceListHash);
    assert.equal(manifest.decisionsHash, out.evidence.decisionsHash);
    for (const item of manifest.files) assert.equal(sha256(readFileSync(join(directory, item.name), 'utf8')), item.sha256, item.name);
    assert.ok(manifest.files.some(item => /^evidence-registry-[a-f0-9]{12}\.json$/.test(item.name)));
  }
  assert.equal(readdirSync(directory).filter(name => /^evidence-registry-[a-f0-9]{12}\.json$/.test(name)).length, 2);
  // 보관 사본이 바뀌었으면 체크섬을 다시 쓰지 않고 중단한다.
  const listCopy = readdirSync(directory).find(name => name.startsWith('evidence-list-'));
  writeFileSync(join(directory, listCopy), '{}\n');
  const tampered = folder(directory);
  s.decide(() => ({ disposition: 'false-positive', reason: '관리자 재확인' }));
  assert.equal(await s.attention('--archive', archive), 1); s.failure('review-evidence-archive-integrity');
  assert.deepEqual(folder(directory), tampered);
});

test('보관 중 다른 실행·부분 저장 실패가 있으면 기존 사본과 체크섬을 바꾸지 않음', async t => {
  const s = await setup(t);
  await s.publish();
  const archive = mkdtempSync(join(tmpdir(), 'review-dispositions-archive-'));
  t.after(() => rmSync(archive, { recursive: true, force: true }));
  await s.draft('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'low', 'A')] }), '--archive', archive);
  const { directory } = s.cliOut.at(-1).archive;
  const kept = folder(directory);
  s.decide(() => ({ disposition: 'false-positive', reason: '관리자 확인' }));
  // 다른 실행이 보관 중(lock 존재)
  writeFileSync(join(directory, 'SHA256SUMS.txt.lock'), '');
  assert.equal(await s.attention('--archive', archive), 1); s.failure('review-evidence-archive-busy');
  rmSync(join(directory, 'SHA256SUMS.txt.lock'));
  assert.deepEqual(folder(directory), kept);
  // 두 번째 새 사본을 쓰다 실패(일부만 기록)
  let writes = 0;
  const failing = { ...nodeFiles, exists: path => path === windowsPaths.top || nodeFiles.exists(path),
    writeNew: (path, content) => {
      if (path.startsWith(directory) && !path.endsWith('.lock') && ++writes === 2) { nodeFiles.writeNew(path, content.slice(0, 5)); throw new Error('disk full'); }
      return nodeFiles.writeNew(path, content);
    } };
  const err = [];
  const status = await runAttentionCli({ argv: ['owner/repo', '1', '--archive', archive], gh: s.gh, git: s.git, homeDir: windowsPaths.home, files: failing,
    out: () => {}, err: text => err.push(text) });
  assert.equal(status, 1);
  assert.deepEqual(folder(directory), kept);
  // 실패 뒤 다시 실행하면 정상 보관된다.
  await s.draft('--archive', archive);
  for (const [name, content] of Object.entries(kept)) if (name !== 'SHA256SUMS.txt') assert.equal(readFileSync(join(directory, name), 'utf8'), content);
});

// ---- PR #48 head bd7d3b4 native 리뷰 Medium(보관 snapshot 이름 충돌)과 관리자 전체 흐름 ----------------------------------

const snapshotNames = directory => readdirSync(directory).filter(name => /^snapshot-.+\.json$/.test(name)).sort();
// 보관 폴더의 모든 snapshot이 실제 사본과 맞고, 체크섬 파일이 폴더의 모든 사본과 맞는지 확인한다.
const assertArchiveConsistent = directory => {
  const sums = readFileSync(join(directory, 'SHA256SUMS.txt'), 'utf8').trim().split('\n').map(line => line.split('  '));
  const listed = new Set(sums.map(([, name]) => name));
  for (const name of readdirSync(directory)) if (name !== 'SHA256SUMS.txt') assert.ok(listed.has(name), `체크섬에 없음: ${name}`);
  for (const [hash, name] of sums) assert.equal(sha256(readFileSync(join(directory, name), 'utf8')), hash, name);
  for (const name of snapshotNames(directory)) {
    const manifest = JSON.parse(readFileSync(join(directory, name), 'utf8'));
    for (const item of manifest.files) assert.equal(sha256(readFileSync(join(directory, item.name), 'utf8')), item.sha256, `${name}: ${item.name}`);
  }
};
const assertKept = (directory, kept) => {
  for (const [name, content] of Object.entries(kept)) if (name !== 'SHA256SUMS.txt') assert.equal(readFileSync(join(directory, name), 'utf8'), content, name);
};

test('초안 보관 뒤 같은 폴더에 --confirm --archive를 해도 snapshot이 충돌하지 않음', async t => {
  const s = await setup(t);
  await s.publish();
  const archive = mkdtempSync(join(tmpdir(), 'review-dispositions-archive-'));
  t.after(() => rmSync(archive, { recursive: true, force: true }));
  const draft = await s.draft('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'low', 'A')] }), '--archive', archive);
  const { directory } = s.cliOut.at(-1).archive;
  const kept = folder(directory);
  assert.equal(await s.attention('--confirm', s.post(draft), '--archive', archive), 0, s.cliErr.at(-1));
  assertKept(directory, kept);
  assert.equal(snapshotNames(directory).length, 2);
  assertArchiveConsistent(directory);
});

test('같은 근거·결정에서 보관 자료가 더해지거나 바뀌면 다른 snapshot, 순서만 다르면 같은 snapshot', async t => {
  const { archiveMaterials } = await import('./review-dispositions.mjs');
  const archive = mkdtempSync(join(tmpdir(), 'review-dispositions-archive-'));
  const inputs = mkdtempSync(join(tmpdir(), 'review-dispositions-input-'));
  t.after(() => { rmSync(archive, { recursive: true, force: true }); rmSync(inputs, { recursive: true, force: true }); });
  const target = { repository: 'owner/repo', number: 1, base: 'b'.repeat(40), head: 'c'.repeat(40) };
  const evidence = { reviews: [], paths: { gitDir: inputs, registry: join(inputs, 'no-registry.json') }, listHash: 'a'.repeat(64), list: { format: 'test' } };
  const file = (name, content) => { writeFileSync(join(inputs, name), content); return { path: join(inputs, name) }; };
  const draftA = file('draft-a.md', 'A\n'); const jobLog = file('job-log.json', '{}\n'); const draftB = file('draft-b.md', 'B\n');
  const run = extra => archiveMaterials({ archiveDir: archive, target, evidence, decisions: { path: null, hash: null }, extra, files: nodeFiles });
  const first = run([draftA]);
  const kept = folder(first.directory);
  const added = run([draftA, jobLog]); // 같은 단계에서 자료가 더해짐(예: job 로그 사본)
  const reordered = run([jobLog, draftA]); // 순서만 다름
  const changed = run([draftB, jobLog]); // 같은 단계에서 자료가 바뀜(내용이 바뀐 초안은 이름도 다름)
  assert.equal(reordered.snapshot, added.snapshot);
  assert.ok(reordered.files.every(item => item.state === 'reused'));
  assert.equal(new Set([first.snapshot, added.snapshot, changed.snapshot]).size, 3);
  assert.equal(snapshotNames(first.directory).length, 3);
  const listed = result => JSON.parse(readFileSync(result.snapshot, 'utf8')).files.map(item => item.name);
  assert.deepEqual(listed(added), ['draft-a.md', 'evidence-list-aaaaaaaaaaaa.json', 'job-log.json']);
  assert.deepEqual(listed(changed), ['draft-b.md', 'evidence-list-aaaaaaaaaaaa.json', 'job-log.json']);
  assertKept(first.directory, kept);
  assertArchiveConsistent(first.directory);
});

test('결정 파일의 줄바꿈만 바뀌어도(같은 결정 hash) 보관 사본이 충돌하지 않음', async t => {
  const s = await setup(t);
  await s.publish();
  const archive = mkdtempSync(join(tmpdir(), 'review-dispositions-archive-'));
  t.after(() => rmSync(archive, { recursive: true, force: true }));
  await s.draft('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'low', 'A')] }));
  s.decide(() => ({ disposition: 'false-positive', reason: '관리자 확인' }));
  const lf = readFileSync(s.decisionsPath(), 'utf8');
  await s.draft('--archive', archive);
  const first = s.cliOut.at(-1);
  const kept = folder(first.archive.directory);
  // 관리자가 다른 편집기로 저장해 줄바꿈만 CRLF가 됨. 결정 hash(보고서 marker)는 줄바꿈을 정규화하므로 같다.
  writeFileSync(s.decisionsPath(), lf.replace(/\n/g, '\r\n'));
  await s.draft('--archive', archive);
  const second = s.cliOut.at(-1);
  assert.equal(second.evidence.decisionsHash, first.evidence.decisionsHash);
  assertKept(first.archive.directory, kept);
  const copies = readdirSync(first.archive.directory).filter(name => name.startsWith('decisions-')).map(name => readFileSync(join(first.archive.directory, name), 'utf8'));
  assert.deepEqual(copies.sort(), [lf, lf.replace(/\n/g, '\r\n')].sort());
  assertArchiveConsistent(first.archive.directory);
});

test('이전 형식 보관 폴더(고정 이름 등록부 사본·근거/결정 hash 이름 snapshot)에 이어서 보관해도 기존 사본을 바꾸지 않음', async t => {
  const s = await setup(t);
  await s.publish();
  const archive = mkdtempSync(join(tmpdir(), 'review-dispositions-archive-'));
  t.after(() => rmSync(archive, { recursive: true, force: true }));
  await s.draft('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'low', 'A')] }));
  const { evidenceListHash, decisionsHash } = s.cliOut.at(-1).evidence;
  const directory = join(archive, `pr1-${s.target.head.slice(0, 12)}`);
  mkdirSync(directory);
  const old = {
    [registryFileName({ repository: 'owner/repo', number: 1 })]: '{"format":"old registry copy"}\n',
    [`snapshot-${evidenceListHash.slice(0, 12)}-${decisionsHash.slice(0, 12)}.json`]: '{"format":"photo-selector-review-archive-snapshot:v1","files":[]}\n',
  };
  for (const [name, content] of Object.entries(old)) writeFileSync(join(directory, name), content);
  writeFileSync(join(directory, 'SHA256SUMS.txt'), `${Object.entries(old).map(([name, content]) => `${sha256(content)}  ${name}`).sort().join('\n')}\n`);
  await s.draft('--archive', archive);
  assertKept(directory, old);
  assertArchiveConsistent(directory);
});

test('관리자 전체 흐름(실제 CLI 진입점): 차단·자동 초안 → 외부 리뷰 등록 → 결정 → 보고서 게시 → 같은 폴더에 초안·확인 문구 보관과 반복 실행', async t => {
  const s = await setup(t);
  const archive = mkdtempSync(join(tmpdir(), 'review-dispositions-archive-'));
  t.after(() => rmSync(archive, { recursive: true, force: true }));
  // 1. native 리뷰가 job 명령 실패로 차단되고 wrapper가 자동 초안을 만든다. 이전 HEAD native Medium을 더한 뒤 wrapper를 다시 실행해도 리뷰를 새로 부르지 않는다.
  await s.publish();
  s.priorNative({ head: h1, report: 'Findings:\n- [P2] Missing bound — src/a.ts:3' });
  await s.publish();
  assert.equal(s.calls.reviews, 1);
  const wrapper = s.outputs.at(-1).adminDraft;
  assert.equal(wrapper.state, 'ready'); assert.equal(wrapper.evidence.decisionsState, 'template-created');
  const originals = Object.fromEntries(readdirSync(s.directory).filter(name => /^photo-selector-review-[a-f0-9]{64}\.json(\.job-log\.json)?$/.test(name))
    .map(name => [name, readFileSync(join(s.directory, name), 'utf8')]));
  assert.equal(Object.keys(originals).length, 3);
  // 2. review:attention은 자동 초안과 같은 근거로 같은 결정 파일을 쓴다.
  await s.draft('--archive', archive);
  assert.equal(s.cliOut.at(-1).evidence.evidenceListHash, wrapper.evidence.evidenceListHash);
  const { directory } = s.cliOut.at(-1).archive;
  const stage2 = folder(directory);
  // 3. 외부 리뷰 등록: 근거가 바뀌어 기존 결정 파일은 그대로 두고 새 템플릿을 만든 뒤 멈춘다.
  const wrapperDecisions = readFileSync(s.decisionsPath(), 'utf8');
  assert.equal(await s.attention('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'medium', 'A'), cliFinding('F2', 'low', 'B')] })), 1);
  s.failure('review-decisions-stale');
  assert.equal(readFileSync(s.decisionsPath(), 'utf8'), wrapperDecisions);
  // 4. 관리자가 새 템플릿을 결정 파일로 쓴다(테스트 fixture의 관리자 역할).
  writeFileSync(s.decisionsPath(), readFileSync(JSON.parse(s.cliErr.at(-1)).templatePath, 'utf8'));
  // 5. 미해결 Medium이 있으면 보고서는 만들지만 확인 문구는 거부한다(보관도 하지 않음).
  const openDraft = await s.draft('--archive', archive);
  assert.deepEqual(s.cliOut.at(-1).evidence.counts.open, { ...zero, medium: 2, low: 1 });
  const beforeConfirm = folder(directory);
  assert.equal(await s.attention('--confirm', s.post(openDraft), '--archive', archive), 1); s.failure('review-dispositions-unresolved');
  assert.deepEqual(folder(directory), beforeConfirm);
  // 6. 관리자 결정(fixture): 이전 HEAD Medium 수정됨, 외부 Medium 위험 수용(열린 후속 Issue), 외부 Low 위험 수용(후속 Issue 생략).
  s.decide(entry => entry.finding.startsWith('codex-native-') ? { disposition: 'fixed', verification: '현재 HEAD 테스트 통과', verifiedHead: s.target.head }
    : entry.severity === 'medium' ? { disposition: 'accepted-risk', reason: '영향 제한', verification: '원격 CI 성공', followUpIssue: 47 }
      : { disposition: 'accepted-risk', reason: '영향 작음', verification: '원격 CI 성공' });
  const decided = readFileSync(s.decisionsPath(), 'utf8');
  // 7. 결정이 반영된 보고서를 만들고 보관한다.
  const draft = await s.draft('--archive', archive);
  const draftOut = s.cliOut.at(-1);
  assert.equal(draftOut.evidence.confirmable.ok, true, JSON.stringify(draftOut.evidence.confirmable));
  // 8. 관리자 보고서 게시(fixture 댓글, 실제 GitHub 아님) 9·10. --confirm과 --archive를 같은 폴더로 함께 실행한다.
  const url = s.post(draft);
  const beforeFinal = folder(directory);
  assert.equal(await s.attention('--confirm', url, '--archive', archive), 0, s.cliErr.at(-1));
  const confirmOut = s.cliOut.at(-1);
  assert.equal(confirmOut.archive.directory, directory);
  assert.equal(confirmOut.confirmation.findings.medium, 0);
  assert.deepEqual(confirmOut.confirmation.found, { ...zero, medium: 2, low: 1 });
  assert.deepEqual(confirmOut.confirmation.accepted, { ...zero, medium: 1, low: 1 });
  assert.deepEqual(confirmOut.confirmation.fixed, { ...zero, medium: 1 });
  const manifest = path => JSON.parse(readFileSync(path, 'utf8'));
  assert.notEqual(confirmOut.archive.snapshot, draftOut.archive.snapshot);
  assert.ok(manifest(draftOut.archive.snapshot).files.some(item => item.name === basename(draftOut.draftPath)));
  assert.ok(manifest(confirmOut.archive.snapshot).files.some(item => item.name === basename(confirmOut.confirmationPath)));
  for (const out of [draftOut, confirmOut]) {
    assert.equal(manifest(out.archive.snapshot).evidenceListHash, out.evidence.evidenceListHash);
    assert.equal(manifest(out.archive.snapshot).decisionsHash, out.evidence.decisionsHash);
  }
  // 11. 같은 작업을 반복해도 모두 재사용하고 폴더는 그대로다.
  const finalFolder = folder(directory);
  await s.draft('--archive', archive);
  assert.ok(s.cliOut.at(-1).archive.files.every(item => item.state === 'reused'));
  assert.equal(await s.attention('--confirm', url, '--archive', archive), 0, s.cliErr.at(-1));
  assert.ok(s.cliOut.at(-1).archive.files.every(item => item.state === 'reused'));
  assert.deepEqual(folder(directory), finalFolder);
  // 12. 이전 단계의 사본·snapshot·체크섬과 원본 기록은 그대로이고, 도구는 결정 파일을 고치지 않았으며 GitHub에 쓰지 않았다.
  for (const kept of [stage2, beforeConfirm, beforeFinal]) assertKept(directory, kept);
  assert.equal(snapshotNames(directory).length, 4);
  assertArchiveConsistent(directory);
  for (const [name, content] of Object.entries(originals)) assert.equal(readFileSync(join(s.directory, name), 'utf8'), content, name);
  assert.equal(readFileSync(s.decisionsPath(), 'utf8'), decided);
  assert.deepEqual(writes(s.ghCalls), []); assert.equal(s.f.dispatches.length, 0);
});

test('근거 목록 hash가 같고 보고서 표시만 다르면 초안 사본과 snapshot을 더하고, 다른 HEAD는 다른 폴더에 보관', async t => {
  const { repoRoot: root, sep } = nativePaths;
  const s = await setup(t, { paths: nativePaths });
  await s.publish();
  const archive = mkdtempSync(join(tmpdir(), 'review-dispositions-archive-'));
  t.after(() => rmSync(archive, { recursive: true, force: true }));
  s.priorNative({ head: h1, report: `Findings:\n- [P3] Typo — ${root}${sep}src${sep}a.ts:1` });
  const first = await s.draft('--archive', archive);
  const out = s.cliOut.at(-1);
  const kept = folder(out.archive.directory);
  // 저장소 루트를 확인하지 못한 실행: 근거 목록 hash는 같고 초안의 위치 표시만 다르다(홈은 계속 `~`).
  s.usePaths({ ...nativePaths, top: null });
  const second = await s.draft('--archive', archive);
  assert.equal(s.cliOut.at(-1).evidence.evidenceListHash, out.evidence.evidenceListHash);
  assert.notEqual(second, first);
  assertKept(out.archive.directory, kept);
  assert.equal(snapshotNames(out.archive.directory).length, 2);
  assertArchiveConsistent(out.archive.directory);
  // 다른 HEAD의 보관은 다른 폴더다(같은 PR).
  const { archiveMaterials } = await import('./review-dispositions.mjs');
  const evidence = { reviews: [], paths: { gitDir: s.directory, registry: join(s.directory, 'no-registry.json') }, listHash: 'f'.repeat(64), list: { format: 'test' } };
  const other = archiveMaterials({ archiveDir: archive, target: { ...s.target, head: h2 }, evidence, decisions: { path: null, hash: null }, files: nodeFiles });
  assert.notEqual(other.directory, out.archive.directory);
  assertKept(out.archive.directory, kept);
});

test('보관 중 프로세스가 중단돼 정리하지 못한 뒤 다시 실행해도 기존 사본·체크섬과 맞게 이어서 보관', async t => {
  const s = await setup(t);
  await s.publish();
  const archive = mkdtempSync(join(tmpdir(), 'review-dispositions-archive-'));
  t.after(() => rmSync(archive, { recursive: true, force: true }));
  await s.draft('--external', s.externalRecord('cli', { findings: [cliFinding('F1', 'low', 'A')] }), '--archive', archive);
  const { directory } = s.cliOut.at(-1).archive;
  const kept = folder(directory);
  s.decide(() => ({ disposition: 'false-positive', reason: '관리자 확인' }));
  // 체크섬 파일을 쓰기 직전에 중단: 정리 코드(lock·이번 실행 사본 삭제)가 돌지 않은 상태를 만든다. 쓰다 만 임시 파일도 하나 남긴다.
  const crashed = { ...nodeFiles, exists: path => path === windowsPaths.top || nodeFiles.exists(path),
    remove: path => { if (!path.startsWith(directory)) nodeFiles.remove(path); },
    replace: path => { if (path === join(directory, 'SHA256SUMS.txt')) throw new Error('killed'); throw new Error('unexpected replace'); } };
  const err = [];
  assert.equal(await runAttentionCli({ argv: ['owner/repo', '1', '--archive', archive], gh: s.gh, git: s.git, homeDir: windowsPaths.home, files: crashed,
    out: () => {}, err: text => err.push(text) }), 1);
  writeFileSync(join(directory, 'decisions-000000000000.json.0000.tmp'), '{"partial');
  assert.equal(readFileSync(join(directory, 'SHA256SUMS.txt'), 'utf8'), kept['SHA256SUMS.txt']);
  // 남은 lock 때문에 다음 실행은 멈춘다. 관리자가 실행 중인 작업이 없음을 확인하고 lock을 지운 뒤 다시 실행한다.
  assert.equal(await s.attention('--archive', archive), 1); s.failure('review-evidence-archive-busy');
  rmSync(join(directory, 'SHA256SUMS.txt.lock'));
  await s.draft('--archive', archive);
  assertKept(directory, kept);
  const sums = readFileSync(join(directory, 'SHA256SUMS.txt'), 'utf8');
  assert.ok(!sums.includes('.tmp') && !sums.includes('.lock'));
  for (const [hash, name] of sums.trim().split('\n').map(line => line.split('  '))) assert.equal(sha256(readFileSync(join(directory, name), 'utf8')), hash, name);
  assert.equal(snapshotNames(directory).length, 2);
});
