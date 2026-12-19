import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, relative, sep as pathSep } from 'node:path';
import { canonical, same, validatePluginResult, localReportsForTarget, verifyEvidenceCi, pluginResultVersion } from './review-evidence-source.mjs';
import { decide, isReportBody, normalizeNewlines, parseConfirmation, reportHash, sha256 } from './review-gate-core.mjs';
import { permissionReader } from './review-gate.mjs';
import { analyzeReviewText, explainReviewText, parserVersion, unknownReasonText } from './review-result-parser.mjs';
import { redactForPosting, redactionRules, privacyFindings, privacyFindingsDeep, secretFindings, privacyKinds, privacyError, maskForDisplay, withheldText } from './review-privacy.mjs';

// 자동 게시가 차단된 독립 리뷰(unknown·리뷰어 로컬 검사 실패)를 관리자가 판단할 수 있게 자료를 준비한다.
// 기존 완료 ledger와 plugin job 기록은 읽기만 한다. 모델 호출·게시 요청·댓글 작성·승인을 하지 않는다.
// 관리자가 직접 게시한 보고서 댓글을 검증해 기존 게이트 형식의 `/review-gate` 문구만 만든다. 게시는 관리자가 직접 한다.

// v2(Issue #49): 부록은 게시용 비식별화 사본, 관리자 판단은 한 영역, `--confirm`은 근거 영역을 다시 만들어 정확히 대조한다.
// v1 초안(원문 그대로 포함)은 보존하되 확인에 쓰지 않는다.
export const draftMarker = 'photo-selector-admin-review-draft:v2';
export const legacyDraftMarkers = ['photo-selector-admin-review-draft:v1'];
export const maxJobLogBytes = 2_000_000;
const maxListedCommands = 80;
const blockingLevels = ['critical', 'high', 'medium'];

export const nodeFiles = {
  exists: existsSync,
  read: path => readFileSync(path, 'utf8'),
  writeNew: (path, content) => writeFileSync(path, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' }),
};

const stop = (code, message) => { throw Object.assign(new Error(message), { code }); };

// wrapper와 같은 대상 식별자. 설명·정책이 바뀌어도 같은 base/head의 ledger를 찾는다. 대상 전체 일치는 따로 확인한다.
export const ledgerKey = target => sha256(canonical({ repository: target.repository, number: target.number, head: target.head, base: target.base }));
export const ledgerFileName = target => `photo-selector-review-${ledgerKey(target)}.json`;

export function attentionPaths(originalPath) {
  return {
    original: originalPath,
    recovered: `${originalPath}.recovered.v3.json`,
    legacyRecovered: `${originalPath}.recovered.json`,
    lock: `${originalPath}.lock`,
    jobLog: `${originalPath}.job-log.json`,
    draft: hash => `${originalPath}.attention-${hash.slice(0, 12)}.md`,
    confirmation: hash => `${originalPath}.review-gate-${hash.slice(0, 12)}.md`,
  };
}

// 내용 hash가 파일명에 들어가므로 같은 내용은 재사용하고 기존 파일을 덮어쓰지 않는다.
export function writeNewOrSame(files, path, content) {
  if (files.exists(path)) {
    if (files.read(path) !== content) stop('review-attention-file-conflict', '같은 이름의 다른 자료 파일이 있음');
    return 'reused';
  }
  files.writeNew(path, content);
  return 'created';
}

// 저장된 결과와 현재 parser 재해석, 복구 기록이면 원본 ledger·v2 복구 기록의 결과까지 함께 비교한다(PR #42 독립 검토·재검증 지적).
// - stored: 판정에 쓰는 기록(복구 기록이 있으면 v3 복구 기록)의 저장 결과. 리뷰 당시 parser의 해석이다.
// - previous: 복구 기록일 때 그 이전 기록들의 저장 결과. 원본 ledger(record 'original')와 v2 복구 기록(record 'legacyRecovered')이다.
//   v2 결과는 검사 기록이 없다(reviewerChecks null).
// - current: 같은 원문을 현재 parser로 다시 해석한 결과(참고, 저장 결과를 바꾸지 않는다).
// 판정·관리자 초안·CLI 출력·확인 문구는 모두 이 해석의 effectiveFindings(항목별 최댓값)와 failedChecks(모든 검사 실패, 출처 표시)를 쓴다.
// 그래서 재해석·복구로 unknown·지적·검사 실패가 줄어드는 경로가 없다. 이전 기록보다 줄었으면 `recovery-reduced`로 따로 알린다.
const findingLevels = ['critical', 'high', 'medium', 'low', 'unknown'];
const count = (findings, level) => Number.isSafeInteger(findings?.[level]) ? findings[level] : 0;
const recordedChecks = value => Array.isArray(value) ? value : null;
export const interpretationRecords = ['original', 'legacyRecovered', 'stored', 'current'];
export function interpretStoredResult(result, storedParserVersion = null, previous = []) {
  const parsed = analyzeReviewText(result?.report);
  const unknownReasons = explainReviewText(result?.report);
  // v2 결과는 검사 기록이 없다(reviewerChecks null). 이전 기록(previousView)과 같은 표기다.
  const stored = { record: 'stored', parserVersion: storedParserVersion, resultVersion: result?.v, findings: result?.findings,
    reviewerChecks: recordedChecks(result?.reviewerChecks) };
  const current = { record: 'current', parserVersion, findings: parsed.findings, reviewerChecks: parsed.reviewerChecks, unknownReasons };
  const views = [...previous, stored, current];
  // 같은 검사 실패는 한 번만 쓰고, 어느 기록·해석에서 나왔는지(sources)를 남긴다.
  const failedChecks = [];
  for (const view of views) {
    for (const item of (recordedChecks(view.reviewerChecks) ?? []).filter(check => check?.status === 'failed')) {
      const known = failedChecks.find(other => same({ ...other, sources: undefined }, item));
      if (known) { if (!known.sources.includes(view.record)) known.sources.push(view.record); } else failedChecks.push({ ...item, sources: [view.record] });
    }
  }
  // 복구 기록이 이전 기록(원본·v2 복구)보다 지적을 줄였거나 이전 기록의 검사 기록(실패·미실행 포함)을 빼거나 바꿨는지.
  const recoveryReduced = previous.some(view => findingLevels.some(level => count(view.findings, level) > count(stored.findings, level))
    || (recordedChecks(view.reviewerChecks) ?? []).some(item => !(recordedChecks(stored.reviewerChecks) ?? []).some(other => same(other, item))));
  // 기록된 unknown(현재 재해석 제외). 어느 기록이 몇 건인지 함께 둔다.
  const recordedUnknown = [...previous, stored].map(view => ({ record: view.record, unknown: count(view.findings, 'unknown') }));
  const recordedUnknownMax = Math.max(...recordedUnknown.map(item => item.unknown));
  return {
    consistent: same(stored.findings, current.findings) && same(stored.reviewerChecks, current.reviewerChecks),
    stored, previous, original: previous.find(view => view.record === 'original') ?? null, current, recoveryReduced, failedChecks,
    effectiveFindings: Object.fromEntries(findingLevels.map(level => [level, Math.max(...views.map(view => count(view.findings, level)))])),
    recordedUnknown, recordedUnknownMax,
    // 기록된 unknown(원본·v2 복구 포함) 최댓값 중 현재 parser가 사유를 재현하지 못한 수. 사유가 없어도 기록된 unknown을 지우지 않는다.
    unexplainedStoredUnknown: Math.max(0, recordedUnknownMax - unknownReasons.length),
  };
}

const checkStatuses = ['passed', 'failed', 'not-run', 'skipped'];
const validStoredCheck = item => item && typeof item === 'object' && !Array.isArray(item)
  && same(Object.keys(item).sort(), ['cause', 'count', 'name', 'status']) && typeof item.name === 'string' && item.name.length > 0 && item.name.length <= 500
  && checkStatuses.includes(item.status) && (item.count === null || (Number.isSafeInteger(item.count) && item.count >= 0))
  && (item.cause === null || (same(Object.keys(item.cause ?? {}).sort(), ['kind', 'text']) && item.cause.kind === 'environment-claimed' && typeof item.cause.text === 'string'));
const validFindings = findings => Boolean(findings) && typeof findings === 'object' && !Array.isArray(findings)
  && same(Object.keys(findings).sort(), [...findingLevels].sort()) && Object.values(findings).every(n => Number.isSafeInteger(n) && n >= 0);
const validChecks = checks => Array.isArray(checks) && checks.length <= 200 && checks.every(validStoredCheck);

// 출력용 해석 요약. 이전 기록(원본·v2 복구)·저장 결과·현재 재해석을 다른 필드로 둔다.
const previousSummary = view => ({ record: view.record, parserVersion: view.parserVersion, resultVersion: view.resultVersion,
  findings: view.findings, reviewerChecksRecorded: Array.isArray(view.reviewerChecks) });
export const interpretationSummary = interpretation => ({
  consistent: interpretation.consistent,
  original: interpretation.original && previousSummary(interpretation.original),
  previous: interpretation.previous.map(previousSummary),
  stored: { parserVersion: interpretation.stored.parserVersion, findings: interpretation.stored.findings },
  current: { parserVersion: interpretation.current.parserVersion, findings: interpretation.current.findings, unknownReasons: interpretation.current.unknownReasons,
    reviewerChecksMatch: same(interpretation.stored.reviewerChecks, interpretation.current.reviewerChecks) },
  recoveryReduced: interpretation.recoveryReduced, effectiveFindings: interpretation.effectiveFindings, failedChecks: interpretation.failedChecks,
  recordedUnknown: interpretation.recordedUnknown, unexplainedStoredUnknown: interpretation.unexplainedStoredUnknown,
});

const manualRecovery = message => stop('review-recovery-manual', message);
const parseJson = (text, onError) => { try { return JSON.parse(text); } catch { return onError(); } };
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const hasOnly = (value, allowed, required = []) => isObject(value) && Object.keys(value).every(key => allowed.includes(key)) && required.every(key => Object.hasOwn(value, key));
const digestPattern = /^[a-f0-9]{64}$/;

// 게시 이력 상태(PR #42 재검증 지적). 원본 ledger·v2 복구 기록·v3 복구 기록 모두 이 기준 하나로 판정한다.
// - none: 게시 요청·게시 기록 필드가 모두 없음
// - requested: publicationRequested: true만 있음(요청 직전에 기록, 응답·영수증 미확인)
// - confirmed: publicationRequested: true와 형식이 맞는 게시 영수증(publication: commentUrl·evidenceHash)
// - unclear: 그 밖의 모든 경우(false·null·빈 객체·영수증만 있음·영수증 형식 오류·알 수 없는 필드). 요청했는지 알 수 없으므로 요청한 것으로 본다.
// 이전 wrapper(v2 복구 포함)는 publicationRequested를 true로만, publication을 {commentUrl, evidenceHash}로만 썼다.
export const publicationStates = ['none', 'requested', 'confirmed', 'unclear'];
const ledgerFields = {
  // 원래 ledger: 완료 기록(parser 버전은 PR #42부터) + 게시 기록
  original: ['state', 'target', 'session', 'result', 'parserVersion', 'publicationRequested', 'publication'],
  // v3 복구 기록: 완료 기록 + 복구 연결 + 게시 기록
  recovered: ['state', 'target', 'session', 'result', 'recovery', 'publicationRequested', 'publication'],
  // v2 복구 기록(이전 wrapper): 완료 기록 + 복구 연결 + 게시 기록
  legacyRecovered: ['state', 'target', 'session', 'result', 'recovery', 'publicationRequested', 'publication'],
  // 리뷰 실행 중·원문 수집 직후 기록(게시 기록 없음)
  running: ['state', 'target', 'session', 'startedAt'],
  captured: ['state', 'target', 'session', 'startedAt', 'output', 'stored'],
};
export function publicationState(record, kind = 'original') {
  if (!isObject(record) || !hasOnly(record, ledgerFields[kind] ?? ledgerFields.original)) return 'unclear';
  const requested = Object.hasOwn(record, 'publicationRequested');
  const published = Object.hasOwn(record, 'publication');
  if (!requested && !published) return 'none';
  if (record.publicationRequested !== true) return 'unclear';
  if (!published) return 'requested';
  return hasOnly(record.publication, ['commentUrl', 'evidenceHash'], ['commentUrl', 'evidenceHash'])
    && typeof record.publication.commentUrl === 'string' && record.publication.commentUrl.length > 0
    && digestPattern.test(record.publication.evidenceHash ?? '') ? 'confirmed' : 'unclear';
}

// 기록된 결과의 독립 리뷰 계약 검증(PR #42 4차 재검증 Medium). 원본 ledger·v2 복구 기록·v3 복구 기록 모두 이 함수 하나로 확인한다.
// 수집 결과 검증(validatePluginResult)을 그대로 쓰고, 형식 버전 차이(v2: 버전 번호·reviewerChecks 없음)와 parser 차이(저장 집계·검사 기록이
// 현재 재해석과 다를 수 있음)만 맞춰 넘긴다. 그래서 역할(independent)·리뷰어(codex)·구현자·대상·완료 상태·출처(job·세션·시각·원문 hash)·
// 원격 검사·미실행 항목·원문 크기 검증을 생략하지 않는다. 저장 집계·검사 기록은 형식만 확인하고 값은 바꾸지 않는다(판정은 interpretStoredResult의
// 항목별 최댓값). 모순된 기록을 새 값으로 보정하지 않으며, 어긋나면 예외를 던지고 호출한 쪽은 아무것도 쓰지 않고 중단한다.
const resultFields = {
  2: ['v', 'target', 'role', 'reviewer', 'status', 'reviewComplete', 'findings', 'report', 'source', 'checks', 'notRun'],
  [pluginResultVersion]: ['v', 'target', 'role', 'reviewer', 'status', 'reviewComplete', 'findings', 'report', 'source', 'checks', 'notRun', 'reviewerChecks'],
};
export function validateRecordResult(result, target, implementedBy, session) {
  if (!isObject(result) || !Object.hasOwn(resultFields, result.v) || !hasOnly(result, resultFields[result.v], resultFields[result.v])) throw new Error('저장 결과 형식 오류');
  if (typeof result.report !== 'string' || !validFindings(result.findings) || (result.v === pluginResultVersion && !validChecks(result.reviewerChecks))) {
    throw new Error('저장 결과 원문·지적 집계·검사 기록 형식 오류');
  }
  if (result.source?.sessionId !== session) throw new Error('저장 결과 출처 세션이 ledger 세션과 다름');
  const current = analyzeReviewText(result.report);
  const findings = Object.fromEntries(findingLevels.map(level => [level, Math.max(result.findings[level], current.findings[level])]));
  validatePluginResult({ ...result, v: pluginResultVersion, findings, reviewerChecks: current.reviewerChecks }, target, implementedBy);
  return result;
}
const previousView = (record, result, parserVersion) => ({ record, parserVersion, resultVersion: result.v, findings: result.findings,
  reviewerChecks: result.v === pluginResultVersion ? result.reviewerChecks : null });

// 완료 기록 하나의 공통 검증: 완료 상태·같은 대상·세션·parser/복구 정보 형식·독립 리뷰 계약(validateRecordResult). 게시 이력은 publicationState로 판정한다.
const recordLabels = { original: '원본 ledger', legacyRecovered: 'v2 복구 기록', recovered: 'v3 복구 기록' };
const recoveryFields = { legacyRecovered: ['originalLedgerHash', 'parserVersion'], recovered: ['originalLedgerHash', 'legacyRecoveredHash', 'parserVersion'] };
function readCompletedRecord(kind, text, { target, implementedBy, session, fail }) {
  const label = recordLabels[kind];
  const ledger = parseJson(text, () => fail(`${label}: 형식 오류`));
  if (!isObject(ledger) || ledger.state !== 'completed' || !same(ledger.target, target) || typeof ledger.session !== 'string'
      || (session !== null && ledger.session !== session)) fail(`${label}: 완료 기록이 아니거나 현재 PR 대상·세션과 다름`);
  if (kind === 'original' ? ledger.parserVersion !== undefined && !Number.isSafeInteger(ledger.parserVersion)
    : !hasOnly(ledger.recovery, recoveryFields[kind], recoveryFields[kind]) || !Number.isSafeInteger(ledger.recovery.parserVersion)) fail(`${label}: parser·복구 정보 형식 오류`);
  try { validateRecordResult(ledger.result, target, implementedBy, ledger.session); } catch (error) {
    if (error.code === 'review-report-too-large') throw error;
    fail(`${label}: 결과가 독립 리뷰 계약(역할·리뷰어·대상·완료 상태·출처·형식)과 다름`);
  }
  return { kind, ledger, text, hash: sha256(text), result: ledger.result,
    parserVersion: kind === 'original' ? ledger.parserVersion ?? null : ledger.recovery.parserVersion, publication: publicationState(ledger, kind) };
}

// 완료 ledger를 읽는 공통 기준. wrapper 일반 실행·게시 직전 확인·영수증 재조회·관리자 초안·`--confirm`이 모두 이 함수로 같은 기록·판정·게시 이력을 얻는다.
// 어떤 파일도 쓰지 않는다.
// - 원본 ledger와, 있으면 v2 복구 기록(.recovered.json)·v3 복구 기록(.recovered.v3.json)을 모두 같은 계약으로 검증하고 서로의 연결(hash·원문·출처)을 확인한다.
//   복구 기록이 있으면 어떤 불일치든 `review-recovery-manual`이다. 유효한 독립 리뷰로 쓰지 않으며 초안·확인 문구도 만들지 않는다.
// - 판정 기록은 가장 최근 기록(v3 복구 > v2 복구 > 원본)이고, 그 이전 기록은 게시 이력이 없어야 한다(복구는 게시 요청 전 기록에서만 만들었다).
// - 판정은 모든 기록과 현재 재해석의 최댓값·검사 실패 합집합이다(interpretStoredResult).
// - 자동 게시 대상(autoPublish)은 최신 형식(v3)·현재 parser로 만든 원본 완료 기록 하나뿐일 때다. 구형 v2 결과·이전 parser 기록·복구 기록은
//   관리자 검토 전용이다(PR #42 4차 재검증 복구 정책). 이미 게시 요청한 결과의 영수증 재조회는 기록 종류와 관계없이 새 요청 없이 한다.
export function loadStoredLedger({ paths, target, implementedBy, files, session = null, ignoreLock = false, rejectRequested = false }) {
  if (!ignoreLock && files.exists(paths.lock)) stop('review-attention-busy', '리뷰 wrapper 실행 중 lock 존재');
  const hasLegacy = files.exists(paths.legacyRecovered);
  const hasRecovered = files.exists(paths.recovered);
  const fail = hasLegacy || hasRecovered ? manualRecovery : message => stop('review-attention-ledger-invalid', message);
  if (!files.exists(paths.original)) {
    if (hasLegacy || hasRecovered) manualRecovery('복구 기록의 원본 ledger 없음');
    stop('review-attention-no-ledger', '완료 ledger 없음');
  }
  const context = { target, implementedBy, session, fail };
  const original = readCompletedRecord('original', files.read(paths.original), context);
  const records = [original];
  const linked = { ...context, session: original.ledger.session };
  const legacy = hasLegacy ? readCompletedRecord('legacyRecovered', files.read(paths.legacyRecovered), linked) : null;
  if (legacy) {
    if (legacy.result.v !== 2 || legacy.parserVersion !== 2 || legacy.ledger.recovery.originalLedgerHash !== original.hash) fail('v2 복구 기록과 원본 ledger의 연결·형식 불일치');
    records.push(legacy);
  }
  if (hasRecovered) {
    const recovered = readCompletedRecord('recovered', files.read(paths.recovered), linked);
    if (recovered.result.v !== pluginResultVersion || recovered.ledger.recovery.originalLedgerHash !== original.hash
        || recovered.ledger.recovery.legacyRecoveredHash !== (legacy?.hash ?? null)) fail('v3 복구 기록과 원본 ledger·v2 복구 기록의 연결 불일치');
    records.push(recovered);
  }
  if (records.some(record => record.result.report !== original.result.report || !same(record.result.source, original.result.source))) {
    fail('복구 기록과 원본 ledger의 원문·출처(job·세션·시각·원문 hash) 불일치');
  }
  const decision = records.at(-1);
  if (records.slice(0, -1).some(record => record.publication !== 'none')) manualRecovery('원본 ledger·v2 복구 기록의 게시 이력이 있거나 불명확');
  if (rejectRequested && decision.publication !== 'none') stop('review-attention-publication-requested', '이미 게시 요청했거나 게시 요청 여부가 불명확한 결과');
  const previous = records.slice(0, -1).map(record => previousView(record.kind, record.result, record.parserVersion));
  const interpretation = interpretStoredResult(decision.result, decision.parserVersion, previous);
  const legacyReasons = [...(records.length > 1 ? ['recovery-record'] : []), ...(original.result.v !== pluginResultVersion ? ['result-v2'] : []),
    ...(original.parserVersion !== parserVersion ? ['parser-outdated'] : [])];
  return { path: paths[decision.kind], ledgerHash: decision.hash, ledger: decision.ledger, session: decision.ledger.session, result: decision.result,
    interpretation, recovered: decision.kind !== 'original', recordKind: decision.kind, storedParserVersion: decision.parserVersion,
    originalParserVersion: original.parserVersion, publication: decision.publication, publicationRequested: decision.publication !== 'none',
    autoPublish: legacyReasons.length === 0, legacyReasons };
}

// 관리자 자료(초안·`--confirm`)용. 공통 기준으로 읽고, 게시 이력이 있거나 불명확한 결과는 다루지 않는다. 차단 여부는 job 로그와 함께 requireBlocked로 판단한다.
export const readAttentionLedger = ({ paths, target, implementedBy, files, ignoreLock = false }) =>
  loadStoredLedger({ paths, target, implementedBy, files, ignoreLock, rejectRequested: true });

// job 실행 기록 기준 자동 게시 차단 사유(Issue #41). 원문이 지적 없음·검사 통과로 해석돼도
// 로그를 확인할 수 없거나 exit 0이 아닌 명령, 완료 기록 없는 명령, 실행 여부를 구분할 수 없는 줄이 있으면 게시하지 않는다.
// 로그의 명령은 96자에서 잘리고 출력이 없어 실패 원인을 판단할 수 없다. 원인 미상 실패를 통과로 처리하지 않는다.
// 명령 개수만으로는 판단하지 않는다(PR #42 독립 검토 지적). 0바이트·시작 이벤트만 남은·중간에 잘린 로그도 명령 목록은 비어 있다.
// 리뷰 시작부터 원문 기록·최종 출력까지 완료 증거(completion)가 모두 있어야 "명령 없이 정상 종료"로 본다.
export const jobLogCompleted = jobLog => Boolean(jobLog?.completion?.reviewStarted && jobLog.completion.reviewOutput && jobLog.completion.finalOutput);
export function jobLogBlockers(jobLog) {
  if (jobLog?.status !== 'captured') return ['job-log-unverified'];
  const blockers = [];
  if (jobLog.commands.some(item => item.status !== 'completed' || item.exitCode !== 0)) blockers.push('job-command-failed');
  if (jobLog.unfinished.length || jobLog.ambiguous.length) blockers.push('job-log-incomplete');
  if (!jobLogCompleted(jobLog)) blockers.push('job-log-not-completed');
  return blockers;
}
// 원문 기준 차단 사유. 원본·복구 기록·저장·현재 해석 중 하나라도 지적·unknown·검사 실패가 있으면 차단한다.
// 해석이 하나뿐(일치, 복구 아님)이면 기존 판정(localPublicationBlockers)과 같다.
// 저장 결과와 현재 재해석이 다르면 `parser-mismatch`, 복구 기록이 이전 기록의 판정을 줄였으면 `recovery-reduced`를 더한다.
export function reportBlockers(result, interpretation = interpretStoredResult(result)) {
  const blockers = [];
  if (['critical', 'high', 'medium', 'unknown'].some(level => interpretation.effectiveFindings[level] !== 0)) blockers.push('findings');
  if (interpretation.failedChecks.length) blockers.push('reviewer-check-failed');
  if (!interpretation.consistent) blockers.push('parser-mismatch');
  if (interpretation.recoveryReduced) blockers.push('recovery-reduced');
  if (privacyKinds(reportPrivacy(result)).length) blockers.push('privacy');
  return blockers;
}
// 결과 전체(원문·검사 기록·출처)의 개인정보·인증값 형식 검사(Issue #49). 이 기기 정보를 쓰지 않아 어느 기기에서도 같은 판정이다.
// parser 판정(지적·unknown·검사 실패)과 별개이며 그것을 줄이지 않는다. 검사 자체가 실패하면 차단한다.
export function reportPrivacy(result) {
  try { return privacyFindingsDeep(result); } catch { return { 'check-error': 1 }; }
}
// 기록 기준 차단 사유. 공통 로더가 자동 게시 대상으로 판정하지 않은 기록(구형 v2 결과·이전 parser 기록·복구 기록)은 `legacy-record`다.
// 값이 없으면(true가 아니면) 구형으로 본다(fail-closed).
export const recordBlockers = ledger => ledger?.autoPublish === true ? [] : ['legacy-record'];
export const attentionBlockers = (ledger, jobLog) => [...reportBlockers(ledger.result, ledger.interpretation), ...recordBlockers(ledger), ...jobLogBlockers(jobLog)];

// 게시 단계 결정(PR #42 재검증 지적). 새 게시 요청(dispatch)은 이 함수가 'dispatch'를 돌려줄 때만 한다. 다른 곳에 dispatch 허용 기준을 두지 않는다.
// 입력은 공통 로더(loadStoredLedger)의 기록(게시 이력·자동 게시 대상 여부·판정)과, 필요할 때만 읽는 원격 봇 보고서 수·job 로그다(읽는 순서도 이 함수가 정한다).
// - unclear(요청 여부 불명확·기록 손상): 중단. 자동 재요청·영수증 기록을 하지 않고 사람이 확인한다.
// - requested·confirmed(이미 요청): 새 요청 없이 영수증만 재조회한다. 판정 차단 사유(해석 불일치·복구 축소·지적·검사 실패)가 있으면 그것도 하지 않고 중단한다.
// - none: 판정 차단 또는 구형 기록(legacy-record) → 관리자 초안. 같은 대상의 원격 봇 보고서가 이미 있으면 영수증 재조회. job 로그 차단 → 관리자 초안.
//   모두 통과해야 dispatch한다. 그래서 dispatch는 최신 형식·현재 parser로 만든 원본 완료 기록에서만 일어난다.
export async function decidePublication({ ledger, remoteReports, jobLog }) {
  const { publication, result, interpretation } = ledger ?? {};
  if (!publicationStates.includes(publication) || publication === 'unclear') return { action: 'stop', code: 'review-publication-uncertain' };
  const report = reportBlockers(result, interpretation);
  if (publication !== 'none') return report.length ? { action: 'stop', code: 'review-parser-mismatch', blockers: report } : { action: 'receipt' };
  const record = recordBlockers(ledger);
  if (report.length || record.length) {
    const log = await jobLog();
    return { action: 'blocked', blockers: [...report, ...record, ...jobLogBlockers(log)], jobLog: log };
  }
  if (await remoteReports() > 0) return { action: 'receipt' };
  const log = await jobLog();
  const blockers = jobLogBlockers(log);
  return blockers.length ? { action: 'blocked', blockers, jobLog: log } : { action: 'dispatch', jobLog: log };
}
export function requireBlocked(ledger, jobLog) {
  const blockers = attentionBlockers(ledger, jobLog);
  if (!blockers.length) stop('review-attention-not-blocked', '자동 게시 대상 결과');
  return blockers;
}
export const blockedState = blockers => blockers.includes('findings') ? 'review-needs-attention'
  : blockers.includes('privacy') ? 'review-privacy-needs-attention'
  : blockers.includes('reviewer-check-failed') ? 'review-checks-need-attention'
    : blockers.includes('recovery-reduced') ? 'review-recovery-needs-attention'
      : blockers.includes('parser-mismatch') ? 'review-parser-needs-attention'
        : blockers.includes('legacy-record') ? 'review-legacy-needs-attention' : 'review-job-log-needs-attention';

// plugin job 로그(Codex 명령 실행 기록). codex-companion 1.0.6은 이벤트 줄을 빈 줄 없이 쓰고,
// 리뷰어가 쓴 글(Assistant message·Review output·Reasoning summary·Final output 등)은 빈 줄 + 제목 줄로 시작하는 블록으로 쓴다.
// 블록 본문은 끝 표시가 없어 그 뒤 줄이 실제 이벤트인지 리뷰어 글인지 구분할 수 없다.
// 그래서 첫 블록(첫 빈 줄) 이후의 명령 형식 줄은 실행 기록으로 세지 않고 확인 불가(ambiguous)로만 센다.
const timestamp = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z`;
const completedLine = new RegExp(`^\\[(${timestamp})\\] Command ([A-Za-z]+): (.+) \\(exit (-?\\d+|\\?)\\)$`);
const startedLine = new RegExp(`^\\[(${timestamp})\\] Running command: (.+)$`);
const blockTitleLine = new RegExp(`^\\[${timestamp}\\] (?:Final output|Assistant message|Review output|Reasoning summary|Subagent .+ (?:message|reasoning summary))$`);
const eventLine = new RegExp(`^\\[${timestamp}\\] `);
const event = text => new RegExp(`^\\[${timestamp}\\] ${text}$`);
const jobStartLine = event(String.raw`Starting Codex Review\.`);
const reviewerStartedLine = event('Reviewer started: .+');
const reviewCapturedLine = event(String.raw`Review output captured\.`);
const reviewOutputTitle = event('Review output');
const finalOutputTitle = event('Final output');
const reviewerFinishedLine = event(String.raw`Reviewer finished\.`);

// 리뷰 완료 증거(codex-companion 1.0.6 코드와 실제 로그 확인).
// - 쓰는 방식: appendLogLine은 "[시각] 메시지" 한 줄, appendLogBlock은 빈 줄 + "[시각] 제목" + 본문을 쓴다. 블록 본문에는 끝 표시가 없다.
// - 순서: "Starting Codex Review." → (thread 준비) → "Reviewer started: …" → 명령 이벤트·진행 블록(Assistant message·Reasoning summary·Subagent …)
//   → "Review output captured." + 원문 블록(Review output, 본문 = 리뷰 원문) → "Reviewer finished." → … → job 완료 기록 뒤 마지막 Final output 블록.
// 진행 블록 본문은 리뷰어가 쓴 글이며 plugin이 따로 보관하지 않아(Assistant message) 본문이 어디서 끝나는지 알 수 없다.
// 그래서 판별은 내용을 아는 부분만으로 한다.
// plugin은 한 리뷰 job에서 아래 완료 표시를 각각 한 번만 쓴다(enteredReviewMode·exitedReviewMode는 리뷰 1회에 한 번, Final output은 job 완료 때 한 번).
// 보존된 실제 job 로그 8건도 모두 각 1회다. 그래서 다음 줄이 로그 어디에든(블록 안 포함) 두 번 이상 있으면 완료 기록이 충돌하거나
// 다른 job 로그가 섞였을 수 있어 완료 증거로 인정하지 않는다(PR #42 재검증: 다른 원문의 완료 블록 뒤에 일치하는 블록, Final output 두 번).
// - reviewStarted: 첫 블록 전(신뢰 구간)의 첫 줄 "Starting Codex Review."와 신뢰 구간의 "Reviewer started: …", 두 줄 모두 로그 전체에서 한 번.
// - reviewOutput: [Review output captured. / 빈 줄 / Review output 제목 / 저장된 원문과 정확히 같은 본문 / Reviewer finished.]의 고정 순서가 있고,
//   "Review output captured."·"Review output" 제목·"Reviewer finished."가 로그 전체에서 각각 한 번. 진행 블록이 앞에 있어도 된다.
// - finalOutput: "Final output" 제목이 로그 전체에서 한 번이고, 원문 블록 뒤의 마지막 블록이며 본문에 원문이 있음.
// 한계: 진행 블록 안에 이 순서 전체를 위조하고 실제 원문 블록이 없는 로그는 구분할 수 없다. 완료된 native 리뷰는 원문 블록을 항상 쓰므로
// 실제 기록에서는 생기지 않지만, 로컬 로그는 미인증 자료이며 관리자 확인이 계속 필요하다. 반대로 리뷰어 글에 완료 표시와 같은 줄이 있으면
// 실제 로그도 완료 증거 없음(fail-closed)으로 본다. 진행 블록 뒤의 명령 줄은 parseJobCommands가 확인 불가로 센다.
function jobCompletion(lines, report) {
  const expected = typeof report === 'string' ? normalizeNewlines(report).trimEnd() : '';
  const once = pattern => lines.filter(line => pattern.test(line)).length === 1;
  const firstBlock = lines.findIndex(line => !line.trim() || blockTitleLine.test(line));
  const trusted = lines.slice(0, firstBlock < 0 ? lines.length : firstBlock);
  const reviewStarted = jobStartLine.test(trusted[0] ?? '') && trusted.some(line => reviewerStartedLine.test(line))
    && once(jobStartLine) && once(reviewerStartedLine);
  const body = expected ? expected.split('\n') : null;
  const ends = [];
  if (body) {
    for (let i = 0; i + body.length + 4 <= lines.length; i++) {
      if (!reviewCapturedLine.test(lines[i]) || lines[i + 1] !== '' || !reviewOutputTitle.test(lines[i + 2])) continue;
      if (body.every((line, offset) => lines[i + 3 + offset] === line) && reviewerFinishedLine.test(lines[i + 3 + body.length])) ends.push(i + 3 + body.length);
    }
  }
  const reviewOutput = ends.length === 1 && once(reviewCapturedLine) && once(reviewOutputTitle) && once(reviewerFinishedLine);
  let lastBlock = -1;
  for (let i = 1; i < lines.length; i++) if (lines[i - 1] === '' && blockTitleLine.test(lines[i])) lastBlock = i;
  const finalOutput = reviewOutput && once(finalOutputTitle) && lastBlock > ends[0] && finalOutputTitle.test(lines[lastBlock])
    && lines.slice(lastBlock + 1).join('\n').includes(expected);
  return { reviewStarted, reviewOutput, finalOutput };
}

export function parseJobCommands(log, report = null) {
  const commands = []; const unfinished = []; const ambiguous = [];
  let trusted = true;
  const lines = normalizeNewlines(log).split('\n');
  for (const line of lines) {
    if (!line.trim() || blockTitleLine.test(line)) { trusted = false; continue; }
    if (!trusted) {
      const looks = completedLine.exec(line) ?? startedLine.exec(line);
      if (looks) ambiguous.push(completedLine.test(line) ? looks[3] : looks[2]);
      continue;
    }
    const done = completedLine.exec(line);
    if (done) {
      const index = unfinished.indexOf(done[3]);
      if (index >= 0) unfinished.splice(index, 1);
      commands.push({ at: done[1], status: done[2], command: done[3], exitCode: done[4] === '?' ? null : Number(done[4]), truncated: done[3].endsWith('...') });
      continue;
    }
    const started = startedLine.exec(line);
    if (started) unfinished.push(started[2]);
  }
  // 명령별로 나누기 전에 원본 로그 전체의 인증값 종류를 남긴다(값은 남기지 않음). 개인 키 표시가 리뷰어 글 블록에만 있어도 문맥으로 쓴다.
  return { commands, unfinished, ambiguous, completion: jobCompletion(lines, report), logSecretKinds: privacyKinds(secretFindings(log)) };
}

// 명령 기록을 요약·축약하기 전에 job 로그 전체 기준으로 인증값 문맥을 본다(cdb3250 리뷰 Medium).
// - 개인 키 표시가 로그 어디에든(명령·완료 기록 없는 명령·리뷰어 글) 있으면 키 본문이 표시 없는 다른 명령에 따로 있을 수 있다.
//   표시만 가리고 본문을 남기지 않도록, 키의 범위를 안전하게 정할 수 없는 것으로 본다.
// - 명령 하나씩으로는 찾지 못하고 기록을 이어야 찾는 인증값은 여러 기록에 나뉜 것이다.
// 결과(종류 목록)가 비어 있지 않으면 진단 출력은 명령 글을 모두 생략하고, 게시용 초안은 최종 검사에서 차단한다.
export function jobLogSecretContext(jobLog) {
  if (jobLog?.status !== 'captured') return [];
  const records = [...jobLog.commands.map(item => item.command), ...jobLog.unfinished, ...jobLog.ambiguous];
  const joined = {};
  for (const text of [records.join('\n'), records.join('')]) for (const [kind, amount] of Object.entries(secretFindings(text))) joined[kind] = Math.max(joined[kind] ?? 0, amount);
  const separate = {};
  for (const record of records) for (const [kind, amount] of Object.entries(secretFindings(record))) separate[kind] = (separate[kind] ?? 0) + amount;
  const kinds = new Set();
  if ((jobLog.logSecretKinds ?? []).includes('private-key') || joined['private-key'] || separate['private-key']) kinds.add('private-key');
  for (const [kind, amount] of Object.entries(joined)) if (amount > (separate[kind] ?? 0)) kinds.add(kind);
  return [...kinds].sort();
}

const jobMatches = (job, source) => job && job.id === source.jobId && job.threadId === source.threadId && job.turnId === source.turnId
  && job.completedAt === source.completedAt && job.outputHash === source.outputHash;

// 저장한 job 로그 사본을 ledger의 job·원문 hash와 대조한다. 없거나 다르면 확인 불가로 표시한다.
export function loadJobLog({ paths, result, files }) {
  if (!files.exists(paths.jobLog)) return { status: 'missing', reason: 'job 로그 사본이 없습니다. plugin job은 Claude 세션 종료 시 정리되므로 wrapper가 차단 직후 같은 세션에서만 저장할 수 있습니다.' };
  let snapshot;
  try { snapshot = JSON.parse(files.read(paths.jobLog)); } catch { snapshot = null; }
  if (snapshot?.v !== 1 || !jobMatches(snapshot, result.source) || typeof snapshot.log !== 'string' || sha256(snapshot.log) !== snapshot.logSha256) {
    return { status: 'invalid', reason: 'job 로그 사본이 ledger의 job·원문과 일치하지 않거나 손상됐습니다.' };
  }
  return { status: 'captured', logSha256: snapshot.logSha256, capturedAt: snapshot.capturedAt, ...parseJobCommands(snapshot.log, result.report) };
}

// 차단 직후 기존 job 기록만 조회해 로그 사본을 남긴다. `result <job>`은 저장된 결과 조회이며 리뷰를 실행하지 않는다.
export function captureJobLog({ plugin, result, paths, files, now }) {
  if (files.exists(paths.jobLog)) return loadJobLog({ paths, result, files });
  const unavailable = reason => ({ status: 'unavailable', reason });
  const source = result.source;
  let stored;
  try { stored = plugin(['result', source.jobId, '--json']); } catch { return unavailable('plugin job 기록을 조회하지 못했습니다. 세션 종료로 정리됐을 수 있습니다.'); }
  const job = stored?.storedJob;
  if (!job || job.id !== source.jobId || job.threadId !== source.threadId || job.turnId !== source.turnId || job.completedAt !== source.completedAt
      || job.sessionId !== source.sessionId || typeof job.result?.codex?.stdout !== 'string' || normalizeNewlines(job.result.codex.stdout) !== result.report) {
    return unavailable('plugin job 기록이 ledger의 job·세션·원문과 일치하지 않습니다.');
  }
  if (typeof job.logFile !== 'string' || !job.logFile) return unavailable('plugin job 기록에 로그 파일 경로가 없습니다.');
  let log;
  try { log = files.read(job.logFile); } catch { return unavailable('plugin job 로그 파일을 읽지 못했습니다.'); }
  if (Buffer.byteLength(log) > maxJobLogBytes) return unavailable('plugin job 로그가 크기 상한을 넘었습니다.');
  const snapshot = { v: 1, id: source.jobId, threadId: source.threadId, turnId: source.turnId, completedAt: source.completedAt,
    outputHash: source.outputHash, capturedAt: now(), logSha256: sha256(log), log };
  files.writeNew(paths.jobLog, JSON.stringify(snapshot));
  return { status: 'captured', logSha256: snapshot.logSha256, capturedAt: snapshot.capturedAt, ...parseJobCommands(log, result.report) };
}

// 초안 marker. 같은 대상·ledger·원문·job에서 만든 초안만 `/review-gate` 준비에 쓴다.
export const draftKey = ({ target, ledgerHash, result }) => sha256(canonical({ v: 2, target, ledgerHash, outputHash: result.source.outputHash, jobId: result.source.jobId, rules: redactionRules }));

// 표준 검사는 명령 전체가 그 검사의 직접 실행일 때만 인식한다(PR #37 리뷰 지적: 부분 문자열 일치는 검색 명령도 실행으로 셌다).
// 셸 감싸기(powershell/pwsh/bash/sh/cmd -Command|-c|/c '...')는 한 겹만 벗긴다. 잘린 명령, 파이프·연결(|, ;, &&, ||, >, <),
// 그 밖의 형태는 분류하지 않는다. 분류하지 않은 명령도 4절 전체 명령 표에는 남는다.
const standardChecks = [
  ['Lint', 'npm run lint', /^npm(?:\.cmd)? run lint(?: --(?: \S+)*)?$/],
  ['Type Check', 'npm run typecheck', /^npm(?:\.cmd)? run typecheck(?: --(?: \S+)*)?$/],
  ['단위 테스트', 'npm run test', /^npm(?:\.cmd)? (?:run )?test(?: --(?: \S+)*)?$/],
  ['Build', 'npm run build', /^npm(?:\.cmd)? run build(?: --(?: \S+)*)?$/],
  ['E2E', 'npm run test:e2e', /^npm(?:\.cmd)? run test:e2e(?: --(?: \S+)*)?$/],
  ['리뷰 게이트 테스트', 'npm run test:gate', /^npm(?:\.cmd)? run test:gate(?: --(?: \S+)*)?$/],
  ['전체 검증', 'npm run verify', /^npm(?:\.cmd)? run verify(?: --(?: \S+)*)?$/],
];
const shellWrapper = /^(?:"[^"]*[\\/](?:powershell|pwsh|bash|sh|cmd)(?:\.exe)?"|(?:\S*[\\/])?(?:powershell|pwsh|bash|sh|cmd)(?:\.exe)?)(?: -NoProfile)? (?:-Command|-c|\/c) (?:'([^']*)'|"([^"]*)")$/i;
export function directInvocation(command) {
  if (typeof command !== 'string' || command.endsWith('...')) return null;
  const wrapped = shellWrapper.exec(command);
  const inner = (wrapped ? wrapped[1] ?? wrapped[2] : command).trim();
  if (!inner || /[|;&<>`$()]/.test(inner)) return null;
  return inner;
}
export const classifyCheck = command => {
  const inner = directInvocation(command);
  return inner === null ? null : standardChecks.find(([, , pattern]) => pattern.test(inner))?.[0] ?? null;
};
const checkStatus = { passed: '통과', failed: '실패', 'not-run': '미실행', skipped: '건너뜀' };
const blockerText = {
  findings: '`findings`: 코드 지적(critical/high/medium) 또는 판단 불가(unknown)가 0건이 아님',
  'reviewer-check-failed': '`reviewer-check-failed`: 리뷰어가 원문에서 로컬 검사 실패를 보고함',
  'job-log-unverified': '`job-log-unverified`: plugin job 실행 기록을 확보·대조하지 못함(4절)',
  'job-command-failed': '`job-command-failed`: job 기록에 exit 0이 아니거나 종료 코드가 없는 명령이 있음. 명령이 잘리고 출력이 없어 원인을 판단할 수 없음(4절)',
  'job-log-incomplete': '`job-log-incomplete`: job 기록에 완료 기록 없는 명령 또는 실행 여부를 구분할 수 없는 명령 형식 줄이 있음(4절)',
  'job-log-not-completed': '`job-log-not-completed`: job 기록에 리뷰 시작·원문 기록·최종 출력의 완료 증거가 모두 있지 않음. 빈 로그·잘린 로그·다른 job 로그일 수 있으며 명령 0건을 미실행이나 정상 종료로 보지 않음(4절)',
  'parser-mismatch': '`parser-mismatch`: 리뷰 당시 저장된 해석(지적 집계·리뷰어 검사)과 현재 parser 재해석이 다름. 저장 결과를 유지하고 재해석으로 바꾸거나 게시하지 않음(2·3절)',
  'recovery-reduced': '`recovery-reduced`: 복구 기록이 원본 ledger보다 지적·unknown을 줄였거나 원본의 검사 기록을 빼거나 바꿈. 원본 판정을 유지하고 게시하지 않음(2·3절)',
  'legacy-record': '`legacy-record`: 최신 형식(v3)·현재 parser로 만든 원본 완료 기록이 아님(구형 v2 결과·이전 parser 기록·복구 기록). 새로 자동 게시하지 않고 관리자 검토 전용으로 다룸(검토 대상의 기록 구분)',
  privacy: '`privacy`: 리뷰 결과에 사용자 경로·이메일·계정 식별자·인증값 형식이 있음. 원문을 그대로 게시하는 봇 보고서로 보내지 않음(부록은 게시용 비식별화 사본)',
};
// 구형 기록 사유(공통 로더의 legacyReasons).
const legacyReasonText = (reason, ledger) => ({
  'recovery-record': '복구 기록 있음(복구 기록은 원본 ledger를 대체하지 않음)',
  'result-v2': '원본 결과 형식 v2',
  'parser-outdated': `원본 ${ledger.originalParserVersion ? `parser v${ledger.originalParserVersion}` : 'parser 버전 기록 없음'}(현재 v${parserVersion})`,
})[reason] ?? reason;
const completionText = completion => [['리뷰 시작(Starting Codex Review·Reviewer started)', completion?.reviewStarted],
  ['리뷰 원문 기록(Review output captured + 원문 일치)', completion?.reviewOutput], ['최종 출력(마지막 Final output 블록, 원문 포함)', completion?.finalOutput]]
  .map(([name, ok]) => `${name} ${ok ? '있음' : '없음'}`).join(', ');
const parserLabel = version => version ? `parser v${version}` : 'parser 버전 기록 없음(이 기록을 남기기 이전 wrapper)';
// 해석 출처 이름. 판정 기록(stored)은 복구 기록인지에 따라 이름이 다르다.
const recordName = (record, recovered) => ({ original: '원본 ledger', legacyRecovered: 'v2 복구 기록', stored: recovered ? '복구 기록' : '리뷰 당시 ledger',
  current: '현재 parser 재해석' })[record] ?? record;
const sourcesText = (sources, recovered) => sources.map(record => recordName(record, recovered)).join('·');

const cell = text => String(text).replace(/\|/g, '\\|').replace(/\n/g, ' ');
const code = text => {
  const value = String(text).replace(/\r?\n/g, ' ');
  const ticks = '`'.repeat(Math.max(0, ...[...value.matchAll(/`+/g)].map(m => m[0].length)) + 1);
  return ticks.length > 1 ? `${ticks} ${value} ${ticks}` : `\`${value}\``;
};
// GFM 표에서는 코드 표기 안의 `|`도 칸을 나눈다. `\|`로 바꾸면 코드 안에서 `|`로 표시된다(PR #37 리뷰 지적).
const cellCode = text => code(String(text).replace(/\|/g, '\\|'));
// 리뷰어 글에서 나온 줄은 길이 제한 없이 들어올 수 있어 표시 길이를 줄인다.
const clip = (text, limit = 160) => text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
const fence = text => '~'.repeat(Math.max(3, ...[...text.matchAll(/~+/g)].map(m => m[0].length + 1)));
const exitText = item => `${item.exitCode === null ? 'exit ?' : `exit ${item.exitCode}`}${item.status === 'completed' ? '' : ` (${item.status})`}`;

// 로컬 화면 출력용 명령 문자열: 이 기기의 홈 경로를 `~`로 바꾸고, 형식 규칙으로 경로·이메일·인증값을 가린다(Issue #49).
// 게시용 초안은 이 함수가 아니라 기기와 무관한 redactForPosting만 쓴다.
const redactor = homeDir => {
  const variants = homeDir ? [...new Set([homeDir, homeDir.replace(/\\/g, '/'), homeDir.replace(/\\/g, '\\\\')])].sort((a, b) => b.length - a.length) : [];
  return text => maskForDisplay(variants.reduce((value, variant) => value.split(variant).join('~'), text));
};

// wrapper 출력용 job 기록 요약. 전체 명령 표는 관리자 초안 4절에 있다.
export function jobLogSummary(jobLog, homeDir = null) {
  if (jobLog?.status !== 'captured') return { status: jobLog?.status ?? 'unavailable', reason: jobLog?.reason ?? null };
  const redact = redactor(homeDir);
  // 민감 정보 문맥은 실패 명령 추출(20건)·명령별 마스킹 전에 전체 기록으로 판단한다.
  const withheld = jobLogSecretContext(jobLog);
  const show = withheld.length ? () => withheldText(withheld) : redact;
  const failed = jobLog.commands.filter(item => item.status !== 'completed' || item.exitCode !== 0);
  return { status: 'captured', reason: null, commands: jobLog.commands.length,
    ...(withheld.length ? { commandsWithheld: withheld } : {}),
    failedCommands: failed.slice(0, 20).map(item => ({ command: show(item.command), status: item.status, exitCode: item.exitCode, truncated: item.truncated })),
    failedCommandCount: failed.length, unfinished: jobLog.unfinished.length, ambiguous: jobLog.ambiguous.length,
    completed: jobLogCompleted(jobLog), completion: { ...jobLog.completion } };
}

// unknown 사유 한 줄 표시. 발췌는 리뷰 원문의 일부다.
export const unknownReasonLine = reason => `${unknownReasonText[reason.kind] ?? reason.kind}${reason.excerpt ? `: ${code(clip(reason.excerpt, 200))}` : ''}${reason.checks ? `: ${reason.checks.map(code).join(', ')}` : ''}`;

function uncertainties({ result, jobLog, interpretation, recovered, legacy }) {
  const items = [];
  if (legacy.length) items.push('구형·복구 기록이라 현재 형식·parser의 자동 게시 판정을 거치지 않았습니다. 기록에 남은 판정·검사 실패와 원문을 직접 확인하세요. 기록 사이의 연결과 독립 리뷰 계약(역할·리뷰어·출처)은 검증했지만 로컬 미인증 자료입니다.');
  // 원본·v2 복구·저장 결과·현재 재해석의 검사 실패를 모두 보여 준다. 같은 항목은 한 번만 쓰고 출처를 붙인다.
  const failures = interpretation.failedChecks;
  const unknown = interpretation.effectiveFindings.unknown;
  if (unknown) items.push(`unknown ${unknown}건: 원문 일부가 자동 해석 문법 밖이거나, 원인 미상 검사 실패·사용량 한도·형식 이상 표현이 있습니다. 결함 없음이나 검사 성공을 뜻하지 않습니다.`);
  if (!interpretation.consistent) items.push(`리뷰 당시 저장된 해석(${parserLabel(interpretation.stored.parserVersion)})과 현재 parser v${interpretation.current.parserVersion} 재해석이 다릅니다. 어느 해석도 실행 증명이 아니며, 재해석 결과로 저장된 unknown·검사 기록을 대체하지 않았습니다.`);
  if (interpretation.recoveryReduced) items.push('복구 기록이 이전 기록(원본 ledger·v2 복구 기록)보다 지적·unknown을 줄였거나 이전 기록의 검사 기록을 빼거나 바꿨습니다. 복구 결과로 이전 판정을 대체하지 않았습니다.');
  for (const item of failures) {
    const from = `(출처: ${sourcesText(item.sources, recovered)})`;
    items.push(item.cause
      ? `${code(item.name)} 실패${from}의 환경 원인(${code(item.cause.text)})은 리뷰어의 주장이며 확인되지 않았습니다.`
      : `${code(item.name)} 실패${from}는 원인이 밝혀지지 않아 코드 결함 가능성을 배제할 수 없습니다.`);
  }
  if (jobLog.status !== 'captured') items.push(`job 실행 기록 확인 불가: ${jobLog.reason}`);
  else {
    if (!jobLogCompleted(jobLog)) items.push('job 로그에 리뷰 완료 증거가 모두 있지 않아 기록 유실·잘림 또는 다른 job 로그일 가능성을 배제할 수 없습니다. 명령 기록이 없거나 적어도 미실행·정상 종료로 보지 않습니다.');
    if (jobLog.commands.some(item => item.truncated)) items.push('job 로그의 명령 문자열은 96자에서 잘립니다(`...`로 끝나는 항목). Windows에서는 셸 경로가 앞에 붙어 실제 명령이 잘려 5절 표에 "기록 없음"으로 보일 수 있으니 4절 전체 명령 표를 함께 확인하세요.');
    if (jobLog.unfinished.length) items.push(`완료 기록 없이 시작만 기록된 명령 ${jobLog.unfinished.length}건이 있습니다.`);
    const failed = jobLog.commands.filter(item => item.exitCode !== 0);
    if (failed.length) items.push(`job 기록에서 exit 0이 아닌 명령 ${failed.length}건이 있습니다. 실패한 테스트 파일·원인은 이 기록만으로 특정되지 않습니다.`);
    if (jobLog.ambiguous.length) items.push(`리뷰어 글 블록 시작 이후 명령 형식의 줄 ${jobLog.ambiguous.length}건은 실제 실행인지 리뷰어가 쓴 글인지 구분할 수 없어 실행 기록으로 세지 않았습니다.`);
  }
  const notPassed = ledgerChecks(result).filter(item => item.status !== 'passed');
  if (notPassed.length) items.push(`리뷰 완료 시점(ledger 기록)의 원격 CI가 성공 상태가 아니었습니다: ${notPassed.map(item => code(`${item.name}=${item.status}`)).join(', ')}. 현재 HEAD의 필수 CI는 \`--confirm\`에서 다시 확인합니다.`);
  items.push('native plugin은 명령별 검사 결과를 구조화해 제공하지 않으며, 리뷰 원문이 실행한 모든 명령을 나열한다는 보장이 없습니다.');
  items.push('로컬 ledger·job 로그는 같은 기기의 사용자·Agent가 바꿀 수 있는 미인증 자료입니다. 실제 실행과 독립성은 관리자가 확인합니다.');
  items.push('원격 CI 결과는 별도 환경의 검증이며 리뷰어 로컬 검사 실패를 통과로 바꾸는 근거가 아닙니다.');
  return items;
}

// 원격 CI 표는 리뷰 완료 시점에 wrapper가 ledger 결과에 남긴 값만 쓴다(초안·확인 시점마다 달라지는 현재 상태를 근거 영역에 넣지 않음).
const ledgerChecks = result => Array.isArray(result.checks) ? result.checks : [];

// 관리자 검토 초안. 게이트가 읽는 관리자 보고서 형식(제목·대상 SHA)을 따른다.
// 크기(Issue #49 후속): GitHub 댓글 본문 상한 65,536자를 UTF-8 바이트로 보수적으로 적용한다(한글·이모지도 바이트로 세므로 글자 수·UTF-16
// 단위 어느 쪽으로 세어도 넘지 않음). 초안은 관리자 판단 영역 상한(maxJudgementBytes)을 뺀 크기까지만 만든다. 넘으면 명령 목록을 생략하고
// 원문 사본·지적은 자르지 않는다. 그래도 넘으면 만들지 않는다(PR #37 리뷰 지적).
// 근거 영역에 들어가는 리뷰어 글·job 로그·기록 값은 모두 코드 표기(인라인 코드·물결 코드 블록) 안에 둔다. 리뷰어 글이 HTML·Markdown으로
// 해석되어 근거 영역을 숨기거나 다른 뜻으로 보이게 하지 않는다.
// 게시용 초안(Issue #49): 원문을 그대로 싣지 않는다. 부록은 redactForPosting 사본이고, 나머지 근거 영역의 리뷰어·job 로그 글도 같은 규칙으로
// 비식별화한다. 결과는 ledger·job 로그 사본·PR 정보만으로 정해지며 실행 기기·시각에 따라 달라지지 않는다(`--confirm`이 다시 만들어 대조).
// 관리자가 바꿀 수 있는 곳은 관리자 판단 영역(judgementStart~judgementEnd) 하나다. 마지막에 전체 개인정보·인증값 검사를 하고, 걸리면 만들지 않는다.
export const maxCommentBytes = 65_536;
export const maxJudgementBytes = 12_000;
export const maxDraftBytes = maxCommentBytes - maxJudgementBytes;
const utf8Bytes = text => Buffer.byteLength(text, 'utf8');
export const judgementStart = '<!-- photo-selector-admin-judgement:start -->';
export const judgementEnd = '<!-- photo-selector-admin-judgement:end -->';
const judgementTag = 'photo-selector-admin-judgement';
export function buildAttentionDraft(input, listLimit = maxListedCommands) {
  const { target, risk, implementedBy, result, blockers, ledger, jobLog, local = [] } = input;
  const interpretation = input.interpretation ?? ledger.interpretation ?? interpretStoredResult(result, ledger.storedParserVersion ?? null);
  const key = draftKey({ target, ledgerHash: ledger.ledgerHash, result });
  const f = result.findings;
  const current = interpretation.current;
  const previous = interpretation.previous ?? [];
  const recovered = Boolean(ledger.recovered);
  const legacy = ledger.legacyReasons ?? [];
  // 판정 기록이 v2 결과면 검사 기록이 없다(null). 현재 재해석 표를 함께 보여 준다.
  const storedChecks = Array.isArray(result.reviewerChecks) ? result.reviewerChecks : null;
  const effective = interpretation.effectiveFindings;
  const state = blockedState(blockers);
  const reasons = current.unknownReasons;
  const blocking = blockingLevels.reduce((sum, level) => sum + effective[level], 0);
  const findingsRow = (label, value) => `| ${label} | ${value.critical} | ${value.high} | ${value.medium} | ${value.low} | ${value.unknown} |`;
  const lines = [
    '# 독립 리뷰 보고서', '', `<!-- ${draftMarker} ${key} -->`, '',
    '> **관리자 검토 초안(자동 생성)**: Codex 독립 리뷰의 자동 게시가 차단되어 기존 완료 ledger와 job 기록으로 만든 자료입니다. 관리자가 원문과 기록을 확인하고 "8. 관리자 판단"의 표시된 영역만 직접 작성한 뒤 본인 계정으로 게시합니다. 리뷰어 글·job 로그의 경로·이메일·계정 식별자는 게시용으로 비식별화했으며 원문은 로컬 ledger에만 있습니다. 이 초안은 관리자 확인·`/review-gate`·병합 승인이 아닙니다.',
    '', '## 검토 대상', '',
    `- 저장소: \`${target.repository}\``, `- PR: #${target.number}`,
    `- 구현자: ${implementedBy === 'claude' ? 'Claude Code' : implementedBy} (\`implemented-by: ${implementedBy}\`)`,
    '- 독립 리뷰어: Codex (native 플러그인)', `- 위험도: ${risk}`,
    `- Base SHA: \`${target.base}\``, `- Head SHA: \`${target.head}\``,
    `- Fingerprint: \`${target.fingerprint}\``, `- 정책 SHA: \`${target.policySha}\``,
    `- Codex job: ${code(result.source.jobId)} (thread ${code(result.source.threadId)}, turn ${code(result.source.turnId)})`,
    `- 리뷰 시작·완료: ${code(result.source.startedAt)} → ${code(result.source.completedAt)}`,
    `- 리뷰 원문 SHA-256: ${code(result.source.outputHash)} (ledger 기록값과 재계산 일치)`,
    `- 로컬 ledger: ${code(basename(ledger.path))} (SHA-256 ${code(ledger.ledgerHash)}, 상태 completed, 게시 요청 기록 없음${ledger.recovered ? `, 복구 기록(복구 시 ${parserLabel(ledger.storedParserVersion)})` : ''})`,
    ...(legacy.length ? [`- 기록 구분: 구형 기록, 관리자 검토 전용(${legacy.map(reason => legacyReasonText(reason, ledger)).join(', ')})`] : []),
    '', '## 1. 자동 게시 차단 사유', '', `- 상태: \`${state}\``, '- 차단 항목:',
    ...blockers.map(item => `  - ${blockerText[item] ?? code(item)}`),
    '- wrapper는 fail-closed 정책에 따라 게시를 요청하지 않았습니다. 새 리뷰·자동 재시도·결과 수정·실패 기록 삭제를 하지 않았습니다.',
    '', '## 2. 코드 지적 (리뷰 원문 집계)', '',
    '| 해석 | Critical | High | Medium | Low | Unknown |', '|---|---|---|---|---|---|',
    ...previous.map(view => findingsRow(`${recordName(view.record)} 저장 결과 (결과 v${view.resultVersion}, ${parserLabel(view.parserVersion)})`, view.findings)),
    findingsRow(`${recovered ? '복구 기록' : '리뷰 당시'} 저장 결과 (${result.v === 2 ? '결과 v2, ' : ''}${parserLabel(interpretation.stored.parserVersion)})`, f),
    findingsRow(`현재 parser v${current.parserVersion} 재해석 (참고, 저장 결과를 바꾸지 않음)`, current.findings),
    findingsRow('판정에 쓰는 값 (각 항목의 최댓값)', effective), '',
    interpretation.consistent ? '- 저장 결과와 현재 parser 재해석(지적 집계·리뷰어 검사)이 같습니다.'
      : '- 저장 결과와 현재 parser 재해석이 다릅니다(`parser-mismatch`). 저장 결과를 유지하고 자동 게시하지 않습니다.',
    ...(interpretation.recoveryReduced ? ['- 복구 기록이 이전 기록(원본 ledger·v2 복구 기록)의 판정을 줄였습니다(`recovery-reduced`). 이전 판정을 유지하고 자동 게시하지 않습니다.'] : []),
    '- 판정·wrapper 출력·확인 문구에는 위 해석 중 각 항목의 최댓값을 씁니다.',
    blocking ? `- 차단 지적 ${blocking}건이 있습니다. 이 리뷰로 통과 확인을 만들 수 없으며 수정 후 새 HEAD를 다시 리뷰해야 합니다.`
      : '- critical/high/medium 지적은 없습니다. unknown은 결함 없음이나 검사 성공을 뜻하지 않습니다.',
  ];
  if (reasons.length) lines.push(`- unknown 사유(현재 parser v${current.parserVersion} 재해석 진단, 발췌는 리뷰 원문 일부):`, ...reasons.map(reason => `  - ${unknownReasonLine(reason)}`));
  if (interpretation.unexplainedStoredUnknown) {
    // 판정 기록(stored)의 값만 쓰면 원본에만 있는 unknown이 "0건 중 1건"처럼 보인다(PR #42 재검증 지적). 기록별 값과 최댓값을 함께 쓴다.
    const recorded = interpretation.recordedUnknown;
    lines.push(recorded.length === 1
      ? `- 리뷰 당시 저장된 unknown ${interpretation.recordedUnknownMax}건 중 ${interpretation.unexplainedStoredUnknown}건은 현재 parser로 사유를 재현할 수 없습니다. 리뷰 당시 판정이므로 유지하며 결함 없음·검사 통과로 보지 않습니다. 부록의 원문을 직접 확인하세요.`
      : `- 기록된 unknown은 ${recorded.map(item => `${recordName(item.record, recovered)} ${item.unknown}건`).join(', ')}입니다. 가장 큰 ${interpretation.recordedUnknownMax}건 중 ${interpretation.unexplainedStoredUnknown}건은 현재 parser로 사유를 재현할 수 없습니다. 이전 기록의 판정이므로 유지하며 결함 없음·검사 통과로 보지 않습니다. 부록의 원문을 직접 확인하세요.`);
  }
  const checkTable = checks => ['| 검사 | 결과 | 개수 | 원인 주장 |', '|---|---|---|---|',
    ...checks.map(item => `| ${cellCode(item.name)} | ${checkStatus[item.status] ?? cellCode(item.status)} | ${item.count ?? '-'} | ${item.cause ? `${cellCode(item.cause.text)} (확인 안 됨)` : '-'} |`)];
  lines.push('', '## 3. 리뷰어가 원문에 보고한 로컬 검사 (주장, 실행 증명 아님)', '');
  if (storedChecks === null) lines.push(`- 판정 기록의 결과(v${result.v})에는 리뷰어 검사 기록이 없습니다.`);
  else if (storedChecks.length) lines.push(...checkTable(storedChecks));
  else lines.push('- 자동 해석된 검사 문장이 없습니다. 부록의 원문을 직접 확인하세요.');
  if (!same(storedChecks, current.reviewerChecks)) {
    lines.push('', `- ${storedChecks === null ? '판정 기록에는 검사 기록이 없습니다' : '위 표는 리뷰 당시 저장된 기록입니다'}. 현재 parser v${current.parserVersion}로 다시 해석한 검사는 아래와 같으며 참고용입니다(저장 기록을 바꾸지 않음).`, '');
    if (current.reviewerChecks.length) lines.push(...checkTable(current.reviewerChecks));
    else lines.push('- 현재 parser로 해석된 검사 문장이 없습니다.');
  }
  for (const view of previous) {
    const name = recordName(view.record);
    if (!Array.isArray(view.reviewerChecks)) lines.push('', `- ${name} 결과(v${view.resultVersion})에는 리뷰어 검사 기록이 없습니다.`);
    else if (!same(view.reviewerChecks, storedChecks)) {
      lines.push('', `- ${name}에 저장된 검사 기록은 아래와 같으며 복구 기록과 다릅니다(이전 기록을 유지).`, '');
      if (view.reviewerChecks.length) lines.push(...checkTable(view.reviewerChecks));
      else lines.push(`- ${name}에는 해석된 검사 문장이 없습니다.`);
    }
  }
  // wrapper 출력의 reviewerCheckFailures와 같은 집합이다.
  if (interpretation.failedChecks.length) {
    lines.push('', `- 판정에 쓰는 검사 실패(모든 기록·해석의 합집합): ${interpretation.failedChecks.map(item => `${code(item.name)}(${sourcesText(item.sources, recovered)})`).join(', ')}`);
  }
  if (effective.unknown) lines.push('', '- 원문 일부가 자동 해석 문법 밖이므로 이 표에 없는 검사 주장이 원문에 있을 수 있습니다.');
  lines.push('', '## 4. 리뷰어 job 실행 기록 (plugin 로컬 로그)', '');
  if (jobLog.status === 'captured') {
    lines.push(`- 로그 사본 SHA-256: ${code(jobLog.logSha256)} (저장 ${code(jobLog.capturedAt)})`,
      `- 리뷰 완료 증거: ${completionText(jobLog.completion)}`, '');
    if (jobLog.commands.length) {
      lines.push('| 시각 | 명령 | 결과 |', '|---|---|---|');
      for (const item of jobLog.commands.slice(0, listLimit)) lines.push(`| ${item.at} | ${cellCode(item.command)} | ${exitText(item)} |`);
      if (jobLog.commands.length > listLimit) lines.push('', `- 완료 기록 명령 ${jobLog.commands.length - listLimit}건은 생략했습니다. 로그 사본에서 확인하세요.`);
    } else lines.push('- 완료 기록이 있는 명령이 없습니다.');
    for (const item of jobLog.unfinished.slice(0, listLimit)) lines.push(`- 완료 기록 없음: ${code(clip(item))}`);
    if (jobLog.unfinished.length > listLimit) lines.push(`- 완료 기록 없는 명령 ${jobLog.unfinished.length - listLimit}건은 생략했습니다.`);
    for (const item of jobLog.ambiguous.slice(0, listLimit)) lines.push(`- 확인 불가(리뷰어 글 블록 이후, 실행 기록으로 세지 않음): ${code(clip(item))}`);
    if (jobLog.ambiguous.length > listLimit) lines.push(`- 확인 불가 줄 ${jobLog.ambiguous.length - listLimit}건은 생략했습니다.`);
  } else lines.push(`- 확인 불가: ${jobLog.reason}`);
  lines.push('', '## 5. 표준 검사별 실행 기록 (미실행·확인 불가 포함)', '', '| 검사 | 명령 | job 실행 기록 |', '|---|---|---|');
  for (const [name, command] of standardChecks) {
    const runs = jobLog.status === 'captured' ? jobLog.commands.filter(item => classifyCheck(item.command) === name) : [];
    const unclear = jobLog.status === 'captured' ? jobLog.ambiguous.filter(item => classifyCheck(item) === name).length : 0;
    const recorded = jobLog.status !== 'captured' ? '확인 불가'
      : [runs.length ? `${runs.length}회: ${runs.map(exitText).join(', ')}` : unclear ? '' : '기록 없음',
        unclear ? `확인 불가 ${unclear}건(리뷰어 글 블록 이후)` : ''].filter(Boolean).join('; ');
    lines.push(`| ${name} | \`${command}\` | ${recorded} |`);
  }
  const reportedNotRun = (storedChecks ?? current.reviewerChecks).filter(item => ['not-run', 'skipped'].includes(item.status));
  lines.push('', '- 명령 전체가 해당 검사의 직접 실행일 때만 셉니다. 잘린 명령·파이프·연결 명령·검색 명령은 세지 않으므로 4절 전체 명령 표를 함께 확인하세요.', '- "기록 없음"은 리뷰어가 실행하지 않았거나 직접 실행 기록을 확인할 수 없다는 뜻입니다. 통과로 보지 않습니다.');
  if (reportedNotRun.length) lines.push(`- 리뷰어가 원문에서 미실행·건너뜀으로 보고: ${reportedNotRun.map(item => `${code(item.name)}(${checkStatus[item.status]})`).join(', ')}`);
  const checks = ledgerChecks(result);
  lines.push('', '## 6. 원격 CI (리뷰 완료 시점 ledger 기록)', '',
    '- 리뷰를 마친 뒤 wrapper가 ledger에 남긴 값입니다. 초안 생성·게시 시점의 상태가 아니며, 현재 HEAD의 필수 CI는 `--confirm`이 다시 확인합니다.', '',
    '| 검사 | 상태 |', '|---|---|', ...(checks.length ? checks.map(item => `| ${cellCode(item.name)} | ${cellCode(item.status)} |`) : ['| (기록 없음) | - |']));
  lines.push('', '## 7. 불확실성', '', ...uncertainties({ result, jobLog, interpretation, recovered, legacy }).map(item => `- ${item}`));
  lines.push('', '## 8. 관리자 판단 (관리자 작성)', '',
    `> 관리자는 아래 두 marker 사이만 작성합니다. marker 밖의 자동 생성 근거를 바꾸거나 marker를 지우거나 복제하면 \`/review-gate\` 준비 도구가 거부합니다. ${judgementRuleText} 게시 전에 \`--check-draft\`로 검사하고, 게시한 뒤 댓글을 수정하면 다시 게시해야 합니다.`, '',
    judgementStart,
    blocking ? '- [ ] 차단 지적을 수정하고 새 HEAD를 다시 리뷰할 계획' : '- [ ] critical/high/medium 지적 0건과 리뷰 완료 기록을 인정하는가',
    '- [ ] unknown·리뷰어 로컬 검사 실패의 원인 판단: (작성)',
    '- [ ] 원격 CI·별도 검증을 보완 근거로 인정하는가: (작성)',
    '- [ ] 미실행 검사와 남은 위험의 후속 처리: (작성)',
    '- 판단 메모: (작성)',
    judgementEnd);
  // 실제 marker 줄은 초안 marker(머리 쪽 첫 번째)와 방금 넣은 판단 영역 두 줄뿐이다. 나머지 근거 글이 예약된 marker 이름을 인용하면 바꾼다.
  const reservedLines = new Set([lines.indexOf(`<!-- ${draftMarker} ${key} -->`), lines.lastIndexOf(judgementStart), lines.length - 1]);
  const posted = redactForPosting(result.report);
  const copy = neutralizeMarkers(posted.text);
  const markerNames = countReservedNames(posted.text);
  const redaction = markerNames ? { ...posted.counts, 'marker-name': markerNames } : posted.counts;
  const replaced = Object.keys(redaction).sort().map(kind => `${kind} ${redaction[kind]}건`).join(', ') || '없음';
  lines.push('', '## 부록. Codex 리뷰 원문 (게시용 비식별화 사본)', '',
    `- 원문 SHA-256: \`${result.source.outputHash}\` (원문은 로컬 ledger에만 보존하며 게시하지 않습니다)`,
    `- 게시용 사본 SHA-256: \`${sha256(copy)}\``,
    `- 비식별화 규칙: \`${redactionRules}\` (치환: ${replaced})`,
    '- 경로는 계정 이름까지를 `~`로, 이메일·계정 식별자는 자리 표시로 바꿨습니다. 초안 marker 이름 인용은 `photo-selector-admin-[…]`로 표시합니다(`marker-name`). 지적 집계·검사 판정은 비식별화 전 원문으로 했습니다.', '');
  const raw = lines.map((line, index) => reservedLines.has(index) ? line : neutralizeMarkers(line)).join('\n');
  const marker = fence(copy);
  const body = [redactForPosting(raw).text, `${marker}text`, copy, marker, ''].join('\n');
  if (utf8Bytes(body) > maxDraftBytes) {
    if (listLimit > 0) return buildAttentionDraft(input, 0);
    stop('review-attention-draft-too-large', '초안 크기 상한 초과');
  }
  // 최종 검사: 인증값은 비식별화 전 글에서도 찾는다(비식별화가 일부를 다른 자리 표시로 바꿔 숨길 수 있음). 게시본 전체는 형식 규칙과
  // 이 기기의 홈·계정·호스트 이름까지 찾는다. 걸리면 게시 가능한 자료로 만들지 않는다. 오류에는 종류별 개수만 담는다.
  const found = { ...secretFindings(`${raw}\n${result.report}`) };
  // job 로그 전체의 인증값 문맥(여러 명령에 나뉜 개인 키·인증값, 리뷰어 글의 개인 키 표시). 초안에 실린 명령만 보면 표시 없는 키 본문을 놓친다.
  for (const kind of jobLogSecretContext(jobLog)) found[kind] = Math.max(found[kind] ?? 0, 1);
  for (const [kind, amount] of Object.entries(privacyFindings(body, { local }))) found[kind] = Math.max(found[kind] ?? 0, amount);
  if (privacyKinds(found).length) throw privacyError(found, 'review-attention-privacy');
  return { key, body, sha256: sha256(body), state, redaction };
}
// 예약된 marker 이름(초안·관리자 판단 영역). 리뷰어 글·job 로그가 이 이름을 인용해도 marker로 해석되지 않게 결정적으로 바꾼다.
// 이 PR처럼 marker를 다루는 변경의 리뷰가 관리자 확인을 항상 실패하게 만드는 것을 막는다.
const reservedNames = /photo-selector-admin-(judgement|review-draft)/gi;
const neutralizeMarkers = text => text.replace(reservedNames, 'photo-selector-admin-[$1]');
const countReservedNames = text => [...text.matchAll(reservedNames)].length;

// 관리자 판단 영역 분리. marker는 각각 정확히 한 번(같은 이름 변형 포함), 각자 한 줄, 시작이 끝보다 먼저여야 한다.
// outside는 영역 내용을 뺀 나머지(marker 두 줄 포함)다. marker가 없으면 null, 구조가 어긋나면 'invalid'.
function judgementParts(body) {
  const tags = body.split(judgementTag).length - 1;
  if (tags === 0) return null;
  const startAt = body.indexOf(`\n${judgementStart}\n`);
  const endAt = body.indexOf(`\n${judgementEnd}\n`);
  const afterStart = startAt + 1 + judgementStart.length;
  if (tags !== 2 || startAt < 0 || endAt < 0 || endAt < afterStart) return 'invalid';
  return { outside: body.slice(0, afterStart + 1) + body.slice(endAt + 1), region: endAt > afterStart ? body.slice(afterStart + 1, endAt) : '' };
}
// 판단 영역 내용 규칙(허용 목록, Issue #49 후속). 바이트 일치만으로는 GitHub 화면에서 영역 밖 근거가 숨거나 다른 뜻으로 보이는 것을 막지
// 못하므로 영역에 쓸 수 있는 표기를 좁게 정한다. 허용: 일반 문장, 간단한 목록(-, *, +, 1. 1), 들여쓰기 0~3칸)과 할 일 상자([ ], [x]),
// 같은 줄 안의 굵게·기울임·취소선(~~)·인라인 코드(`한 쌍`), https://github.com/ 주소(첨부·assets 제외).
// 거부: 여러 줄 코드 블록(물결·백틱 3개 이상, 4칸 이상 들여쓰기)·제목·setext 제목·구분선·인용문·표·HTML·HTML 엔티티·대괄호(링크·참조 링크와
// 정의·이미지·각주)·수식($)·다른 주소, 허용 목록 밖 문자(제어·방향 제어·폭 없는 문자·전각·유사 문자·탭), 예약된 marker 이름.
// 문자 허용 목록: 출력 가능한 ASCII, 한글 음절·호환 자모(채움 문자 제외), CJK 한자, 자주 쓰는 문장 부호·화살표·원 숫자·확인 기호.
export const judgementRuleText = '이 영역에는 일반 문장, 간단한 목록(-, *, +, 1.)과 할 일 상자([ ], [x]), 같은 줄 안의 굵게·기울임·취소선·인라인 코드, https://github.com/ 주소만 쓸 수 있습니다. 제목·인용문(>)·표(|)·구분선·코드 블록·4칸 이상 들여쓰기·HTML·HTML 엔티티·대괄호 링크·이미지·각주·수식($)·다른 주소와 허용 밖 문자(탭·제어·방향 제어·폭 없는 문자·전각·유사 문자)는 거부하며, 영역은 12,000바이트까지이고 개인정보·인증값 검사를 합니다.';
const judgementCharacters = /^[\n\x20-\x7E\u00B7\u00D7\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2026\u203B\u2190-\u2193\u2460-\u2473\u26A0\u2705\u2714\u2716\u274C\u3001\u3002\u300C-\u300F\u3131-\u3163\u3165-\u318E\u4E00-\u9FFF\uAC00-\uD7A3\uFE0F]*$/;
const listMarker = /^(?:[-*+]|\d{1,9}[.)])( +|$)/;
const thematicBreak = /^ {0,3}([-*_])(?: *\1){2,} *$/;
const setextUnderline = /^ {0,3}(?:=+|-+) *$/;
const allowedAddress = /^https:\/\/github\.com\/(?!user-attachments(?:\/|$))(?![^\s/]+\/[^\s/]+\/assets(?:\/|$))\S*$/;
export function judgementProblem(region) {
  if (utf8Bytes(region) > maxJudgementBytes) return 'too-long';
  if (!judgementCharacters.test(region) || /(?<![\u26A0\u2705\u2714\u2716\u274C])\uFE0F/.test(region)) return 'character';
  if (region.toLowerCase().replace(/[^a-z0-9]/g, '').includes('photoselectoradmin')) return 'marker';
  if (/[<>]/.test(region)) return 'html';
  if (/&(?:#[0-9]+|#[xX][0-9A-Fa-f]+|[A-Za-z][A-Za-z0-9]*);/.test(region)) return 'entity';
  if (region.includes('|')) return 'table';
  if (region.includes('$')) return 'math';
  if (/`{3,}|~{3,}/.test(region)) return 'code-block';
  for (const [address] of region.matchAll(/(?:\b[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/|\bwww\.)\S*/g)) if (!allowedAddress.test(address)) return 'address';
  for (const line of region.split('\n')) {
    if (!line.trim()) continue;
    if (/^ {4,}/.test(line)) return 'indented-code';
    if (thematicBreak.test(line)) return 'thematic-break';
    if (setextUnderline.test(line)) return 'setext';
    // 같은 줄의 목록 표시(중첩 포함)를 벗긴 내용에도 블록 문법이 없어야 한다(목록 안의 제목·구분선·코드 블록).
    let content = line.replace(/^ {0,3}/, '');
    for (let marker = listMarker.exec(content); marker && content; marker = listMarker.exec(content)) {
      if (marker[1].length > 4) return 'indented-code';
      content = content.slice(marker[0].length);
    }
    if (thematicBreak.test(content) || setextUnderline.test(content)) return 'thematic-break';
    content = content.replace(/^\[[ xX]\](?= |$)/, '');
    if (/^#{1,6}(?: |$)/.test(content)) return 'heading';
    if (/[[\]]/.test(content)) return 'link';
    if (content.replace(/`[^`]+`/g, '').includes('`')) return 'inline-code';
  }
  return null;
}
const trimEnd = text => text.replace(/\s+$/, '');

// 화면에 보여 줄 로컬 파일 경로. 실행 위치(저장소 루트) 아래면 상대 경로로 써서 홈 경로·계정 이름을 출력하지 않는다.
// 아래가 아니면 명령 실행에 절대 경로가 필요하므로 그대로 쓰되, 이 기기 전용이라 공유하면 안 된다는 표시(localOnly)를 붙인다.
export const localOnlyNotice = '이 출력의 파일 경로·명령에는 이 기기의 절대 경로(사용자 홈·계정 이름 포함)가 있습니다. 이 기기에서 실행할 때만 쓰고 이슈·PR·채팅 등에 공유하지 마세요.';
export function localPathView(path, cwd) {
  const rel = relative(cwd, path);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return { path: rel.split(pathSep).join('/'), shareable: true };
  return { path, shareable: false };
}

// 관리자가 실행할 다음 단계. Agent는 이 명령을 대신 실행하지 않는다. 경로는 저장소 루트 기준이다.
export function adminNextSteps({ target, draftPath }) {
  const pr = `${target.number} --repo ${target.repository}`;
  return [
    `1. 초안을 열어 기록을 확인하고 "8. 관리자 판단"의 marker 사이만 작성합니다(원문은 로컬 ledger에 있으며 초안 부록은 게시용 비식별화 사본입니다): ${draftPath}`,
    `2. 게시 전에 작성한 초안 전체를 검사합니다(GitHub에 쓰지 않음): npm run review:attention -- ${target.repository} ${target.number} --check-draft "${draftPath}"`,
    `3. 관리자가 직접 게시합니다: gh pr comment ${pr} --body-file "${draftPath}"`,
    `4. 게시한 댓글 URL로 확인 문구를 준비합니다(게시 후 댓글을 수정하지 마세요): npm run review:attention -- ${target.repository} ${target.number} --confirm <댓글 URL>`,
    '5. 출력된 /review-gate 파일을 확인한 뒤 관리자가 직접 게시합니다. High는 /merge-approve도 관리자가 직접 작성합니다.',
  ];
}

// 관리자 보고서 본문(게시 전 초안 파일 또는 게시된 댓글)을 현재 대상·ledger·job 로그로 다시 만든 초안과 대조한다.
// 게시 전 검사(--check-draft)와 확인(--confirm)이 같은 기준을 쓴다. 통과하면 판단 영역 크기만 돌려준다(내용은 돌려주지 않음).
export function verifyAdminReport({ body, target, description, ledger, jobLog, blockers, local = [] }) {
  if (!isReportBody(body)) stop('review-attention-comment-invalid', '보고서 형식 아님');
  if (legacyDraftMarkers.some(marker => body.includes(`<!-- ${marker} `))) stop('review-attention-draft-outdated', '이전 형식 초안');
  if (utf8Bytes(body) > maxCommentBytes) stop('review-attention-comment-too-large', '보고서 크기 상한 초과');
  const expected = buildAttentionDraft({ target, risk: description.risk, implementedBy: description.meta['implemented-by'], result: ledger.result,
    blockers, ledger, jobLog, local });
  const want = judgementParts(expected.body);
  if (!want || want === 'invalid') stop('review-attention-gate-mismatch', '초안 판단 영역 생성 오류');
  const posted = judgementParts(body);
  if (posted === null) stop('review-attention-comment-invalid', '판단 영역 marker 없음');
  if (posted === 'invalid') throw Object.assign(new Error('판단 영역 marker 중복·순서·줄 오류'), { code: 'review-attention-judgement-invalid', judgement: 'marker' });
  if (trimEnd(posted.outside) !== trimEnd(want.outside) || !body.includes(`<!-- ${draftMarker} ${expected.key} -->`)) {
    stop('review-attention-comment-invalid', '근거 영역이 다시 만든 초안과 다름');
  }
  const problem = judgementProblem(posted.region);
  if (problem) throw Object.assign(new Error('판단 영역 표기 규칙 위반'), { code: 'review-attention-judgement-invalid', judgement: problem });
  // 관리자 판단 영역을 포함한 게시본 전체의 개인정보·인증값 검사. 종류별 개수만 알린다.
  const found = privacyFindings(body, { local });
  if (privacyKinds(found).length) throw privacyError(found, 'review-attention-privacy');
  return { bytes: utf8Bytes(body), judgementBytes: utf8Bytes(posted.region) };
}

// 관리자가 게시한 보고서 댓글이 현재 대상·결과에서 나온 초안과 같은지 확인한 뒤 `/review-gate` 문구만 만든다.
// 무엇을 어느 시점 값으로 대조하는가(Issue #49):
// - 리뷰 완료 시점에 고정: ledger(원문·원문 SHA-256·저장 판정·원격 CI 기록). 공통 로더가 ledger hash·원문 hash·계약을 검증했다.
// - job 로그 사본 저장 시점에 고정: job 로그 사본(로그 SHA-256·저장 시각). loadJobLog가 ledger의 job·원문과 대조했다.
// - 확인 시점에 다시 확인: PR 대상(base/head/fingerprint/정책), PR 설명의 위험도·구현자, 현재 HEAD 필수 CI, 게시자 권한, 댓글 수정 여부, 봇 보고서 유무.
// 저장된 초안 파일은 믿지 않는다. 위 값으로 게시용 초안을 다시 만들어 관리자 판단 영역 밖을 정확히 대조한다(원문 hash만 맞는 변경은 거부).
export async function prepareAttentionConfirmation({ github, packet, state, ledger, jobLog, blockers, commentRef, local = [] }) {
  const { target } = packet;
  const { description } = state.evaluation;
  const prefix = `https://github.com/${target.repository}/pull/${target.number}#issuecomment-`;
  const raw = String(commentRef ?? '');
  const id = /^[1-9][0-9]*$/.test(raw) ? raw : raw.startsWith(prefix) && /^[1-9][0-9]*$/.test(raw.slice(prefix.length)) ? raw.slice(prefix.length) : null;
  if (!id) stop('review-attention-comment-invalid', '이 PR의 댓글 링크 또는 ID가 아님');
  const comment = state.comments.find(item => String(item.id) === id);
  if (!comment) stop('review-attention-comment-invalid', '댓글 없음');
  const { canConfirm } = permissionReader({ github, repo: state.repo });
  if (comment.user?.type !== 'User' || !await canConfirm(comment.user)) stop('review-attention-not-admin', '관리자가 직접 게시한 댓글이 아님');
  // 게시 후 수정한 댓글은 쓰지 않는다. 확인 뒤 수정은 게이트 근거 digest가 막고, 확인 전 수정은 여기서 막는다.
  if (typeof comment.created_at !== 'string' || comment.created_at !== comment.updated_at) stop('review-attention-comment-edited', '게시 후 수정된 댓글');
  const body = normalizeNewlines(comment.body);
  verifyAdminReport({ body, target, description, ledger, jobLog, blockers, local });
  if (localReportsForTarget(state.comments, target).length) stop('review-attention-bot-report', '같은 대상의 봇 보고서가 이미 있음');
  // 저장 결과와 현재 재해석 중 큰 지적 수를 쓴다. 해석이 같으면 저장 결과와 같다. 재해석으로 unknown·지적을 줄이지 않는다.
  const findings = (ledger.interpretation ?? interpretStoredResult(ledger.result, ledger.storedParserVersion ?? null)).effectiveFindings;
  if (state.evaluation.blocked || blockingLevels.some(level => findings[level] !== 0)) stop('review-attention-blocking-findings', '미해결 차단 지적');
  // 독립 리뷰 계약은 공통 로더가 모든 기록에서 확인했다. 확인 문구 직전에도 역할·리뷰어를 다시 대조한다(모순 기록을 통과로 만들지 않음).
  if (ledger.result.role !== 'independent' || ledger.result.reviewer !== 'codex' || ledger.result.reviewer !== description.reviewer) stop('review-attention-gate-mismatch', 'reviewer 불일치');
  try { await verifyEvidenceCi({ github, repo: state.repo, pr: state.current, config: state.config, checkRuns: state.checkRuns }); } catch { stop('review-attention-ci', '필수 CI 미통과·출처 불명확'); }
  const evidenceHash = reportHash(body);
  const confirmation = { fingerprint: target.fingerprint, decision: 'pass', reviewer: description.reviewer, reviewComplete: true,
    evidence: `${prefix}${id}`, evidenceHash, findings };
  // 기존 게이트 판정 함수로 같은 형식이 통과 조건을 만족하는지 미리 확인한다. 실제 판정은 관리자 게시 후 게이트가 한다.
  if (decide(description, confirmation, { body, hash: evidenceHash }).state !== 'success') stop('review-attention-gate-mismatch', '게이트 형식 불일치');
  // 게이트는 가장 최근 관리자 `/review-gate`만 확인으로 읽는다. 게이트가 실제로 고른 댓글과 같을 때만 완료로 안내한다.
  // 과거에 같은 내용이 있었어도 더 최근 확인이 덮었으면 다시 게시가 필요하다.
  const effectiveId = state.evaluation.evidence?.record?.confirmation?.id ?? null;
  const effective = effectiveId === null ? null : state.comments.find(item => item.id === effectiveId);
  const existingConfirmationId = effective && same(parseConfirmation(effective.body), confirmation) ? effective.id : null;
  return { state: existingConfirmationId ? 'already-confirmed' : 'awaiting-admin-post', target, commentId: comment.id, commentUrl: confirmation.evidence,
    evidenceHash, confirmation, existingConfirmationId, text: `/review-gate\n\`\`\`json\n${JSON.stringify(confirmation, null, 2)}\n\`\`\``,
    unknown: findings.unknown, published: false, approved: false };
}
