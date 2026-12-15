import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { canonical, same } from './review-evidence-source.mjs';
import { normalizeNewlines, sha256 } from './review-gate-core.mjs';
import { attentionPaths, ledgerKey, loadStoredLedger, writeNewOrSame } from './review-attention.mjs';

// 한 PR의 여러 독립 리뷰 근거(이 checkout의 native ledger + 관리자가 등록한 외부 리뷰)와 관리자의 지적 처분을 관리한다(Issue #41 PR-A).
// - 원본 리뷰 기록(native ledger·외부 리뷰 사본)은 읽기만 한다. 이 모듈이 쓰는 파일은 등록부·외부 리뷰 사본·결정 템플릿·보관 사본뿐이다.
// - 처분은 관리자가 결정 파일(JSON)에 직접 쓴다. 이 모듈은 처분을 채우거나 수용하지 않으며, 기본값은 미해결(open)이다.
// - 결정 파일이 있다는 사실은 관리자가 직접 작성했다는 인증이 아니다. 관리자는 생성된 보고서를 본인 계정으로 게시해 판단을 확인한다.
// - 등록하지 않은 리뷰(다른 기기·세션에서 실행하고 등록하지 않은 리뷰)의 존재나 부재는 증명하지 않는다.
// - 게이트(review-gate-core.mjs의 decide)는 확인 문구의 findings만 검증한다. 여기서 더하는 accepted·reviews·decisionsHash 등은 서버에서 검증하지 않는다.

export const externalFormat = 'photo-selector-external-review:v1';
export const externalCopyFormat = 'photo-selector-external-review-copy:v1';
export const registryFormat = 'photo-selector-review-evidence-registry:v1';
// v2: 근거 목록 hash에서 보고서 표시용 글(경로를 가린 native 지적 제목·위치)을 뺐다(PR #48 리뷰). v1 hash의 결정 파일은 근거 변경과 같게 무효다.
export const evidenceFormat = 'photo-selector-review-evidence-list:v2';
export const decisionsFormat = 'photo-selector-review-decisions:v1';
export const dispositionsMarker = 'photo-selector-review-dispositions:v1';

export const severities = ['critical', 'high', 'medium', 'low'];
export const dispositions = ['open', 'fixed', 'false-positive', 'accepted-risk', 'duplicate'];
const blockingSeverities = ['critical', 'high', 'medium'];
const maxInputBytes = 200_000;
const sha40 = /^[a-f0-9]{40}$/;
const sha64 = /^[a-f0-9]{64}$/;
const zero = () => ({ critical: 0, high: 0, medium: 0, low: 0 });
const rank = severity => severities.indexOf(severity);
const higher = (a, b) => rank(a) <= rank(b) ? a : b;

const stop = (code, message, extra = {}) => { throw Object.assign(new Error(message), { code, ...extra }); };
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => isObject(value) && same(Object.keys(value).sort(), [...keys].sort());
const parseJson = text => { try { return JSON.parse(text); } catch { return undefined; } };
const text = (value, max, min = 1) => typeof value === 'string' && value.length >= min && value.length <= max;
const isoTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

// 게시되거나 저장되면 안 되는 값. 비밀값은 어디에도 받지 않고, 게시 대상 텍스트에는 이메일·사용자 홈 경로도 받지 않는다.
const secretPatterns = [
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ['api-key', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['aws-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['bearer-token', /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/i],
  ['account-id', /\b(?:creator_)?(?:user|account)_id\b\s*["':=]/i],
];
const postedPatterns = [
  ['email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
  ['user-path', /(?:\b[A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+[^\\/\s"'`]+|(?:^|[\s"'`(])\/(?:Users|home)\/[^/\s"'`]+)/i],
];
export function sensitiveKinds(value, { posted = true, homeDir = null } = {}) {
  const found = [];
  for (const [kind, pattern] of [...secretPatterns, ...(posted ? postedPatterns : [])]) if (pattern.test(value)) found.push(kind);
  if (posted && homeDir && [homeDir, homeDir.replace(/\\/g, '/')].some(variant => value.includes(variant))) found.push('home-path');
  return [...new Set(found)];
}

// 게시 자료에 옮기는 리뷰어 글의 경로: 저장소 루트는 상대 경로로, 사용자 홈은 `~`로 바꾼다. 원문 자체는 바꾸지 않는다(hash 대조).
const forms = path => [...new Set([path, path.replace(/\\/g, '/'), path.replace(/\\/g, '\\\\')])].sort((a, b) => b.length - a.length);
const redactor = (homeDir, repoRoot = null) => {
  const rules = [...(repoRoot ? forms(repoRoot).flatMap(v => [[`${v}/`, ''], [`${v}\\`, ''], [v, '.']]) : []), ...(homeDir ? forms(homeDir).map(v => [v, '~']) : [])];
  return value => rules.reduce((result, [from, to]) => result.split(from).join(to), value);
};

// 보고서에 옮기는 경로에서 저장소 위치를 지우기 위한 저장소 루트. wrapper 초안과 review:attention이 같은 함수를 쓴다.
// 이 OS에서 절대 경로이고 실제로 있는 경우만 쓰고, 확인할 수 없으면 쓰지 않는다(홈 경로 가림은 그대로). 표시만 바뀌고 근거 hash에는 영향이 없다.
export function resolveRepoRoot(git, files) {
  try {
    const top = String(git(['rev-parse', '--show-toplevel'])).trim();
    return isAbsolute(top) && files.exists(top) ? resolve(top) : null;
  } catch { return null; }
}

// ---- 경로 ----------------------------------------------------------------------------------------------------------

export const prKey = ({ repository, number }) => sha256(canonical({ repository, number }));
export const registryFileName = pr => `photo-selector-review-evidence-${prKey(pr)}.json`;
const externalName = /^photo-selector-review-external-([a-f0-9]{64})\.json$/;
const nativeName = /^photo-selector-review-([a-f0-9]{64})\.json$/;

export function evidencePaths(gitDir, pr) {
  const registry = join(gitDir, registryFileName(pr));
  return {
    gitDir, registry, lock: `${registry}.lock`,
    external: hash => join(gitDir, `photo-selector-review-external-${hash}.json`),
    decisions: target => join(gitDir, `photo-selector-review-decisions-${ledgerKey(target)}.json`),
    template: (target, listHash) => join(gitDir, `photo-selector-review-decisions-${ledgerKey(target)}.template-${listHash.slice(0, 12)}.json`),
  };
}

// ---- 등록부 --------------------------------------------------------------------------------------------------------
// 같은 PR에서 한 번 본 근거를 추가만 하는 목록이다. 이후 실행에서 --external을 생략해도 등록한 외부 리뷰가 빠지지 않고,
// 사본·ledger가 사라지거나 바뀌면 중단한다. 등록부와 사본을 모두 지우는 경우는 로컬에서 알 수 없다(게시한 보고서의 근거 hash로만 드러남).

const registryEntryValid = entry => (exactKeys(entry, ['type', 'recordSha256']) && entry.type === 'external' && sha64.test(entry.recordSha256))
  || (exactKeys(entry, ['type', 'ledgerKey', 'head', 'base']) && entry.type === 'native' && sha64.test(entry.ledgerKey) && sha40.test(entry.head) && sha40.test(entry.base));
const entryId = entry => entry.type === 'external' ? `external:${entry.recordSha256}` : `native:${entry.ledgerKey}`;

export function readRegistry({ paths, pr, files }) {
  if (!files.exists(paths.registry)) return { exists: false, entries: [] };
  const registry = parseJson(files.read(paths.registry));
  if (!exactKeys(registry, ['format', 'repository', 'number', 'entries']) || registry.format !== registryFormat
      || registry.repository !== pr.repository || registry.number !== pr.number || !Array.isArray(registry.entries)
      || !registry.entries.every(registryEntryValid) || new Set(registry.entries.map(entryId)).size !== registry.entries.length) {
    stop('review-evidence-registry-broken', '근거 등록부 형식·대상 오류');
  }
  return { exists: true, entries: registry.entries };
}

// 등록부 쓰기는 lock 파일로 한 번에 하나만 한다. 다른 실행이 쓰는 중이면 기다리지 않고 중단한다.
function appendRegistry({ paths, pr, files, additions }) {
  if (!additions.length) return;
  try { files.writeNew(paths.lock, ''); } catch { stop('review-evidence-busy', '근거 등록부를 다른 실행이 쓰는 중'); }
  try {
    const current = readRegistry({ paths, pr, files });
    const known = new Set(current.entries.map(entryId));
    const entries = [...current.entries, ...additions.filter(entry => !known.has(entryId(entry)))];
    if (entries.length === current.entries.length) return;
    files.replace(paths.registry, `${JSON.stringify({ format: registryFormat, repository: pr.repository, number: pr.number, entries }, null, 2)}\n`);
  } finally { files.remove(paths.lock); }
}

// ---- 외부 리뷰 등록 ----------------------------------------------------------------------------------------------------

const externalKeys = ['format', 'repository', 'number', 'base', 'head', 'fingerprint', 'policySha', 'kind', 'reviewer', 'independence', 'scope', 'completedAt', 'rawFile', 'findings'];
const findingKeys = ['id', 'severity', 'title', 'location', 'evidence'];
const reviewers = ['codex', 'claude', 'human'];

// 외부 리뷰 기록 형식. 지적 목록은 기록 작성자의 정리이며 원문 자체의 구조화 결과가 아니다(구조화 계약은 PR-D). 원문 hash로 대조한다.
export function validateExternalRecord(record, { implementedBy }) {
  const problems = [];
  if (!exactKeys(record, externalKeys) || record.format !== externalFormat) return ['format'];
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(record.repository) || !Number.isSafeInteger(record.number) || record.number < 1) problems.push('pull-request');
  if (!sha40.test(record.base) || !sha40.test(record.head)) problems.push('base-head');
  if (!(record.fingerprint === null || sha64.test(record.fingerprint)) || !(record.policySha === null || sha40.test(record.policySha))) problems.push('fingerprint-policy');
  if (typeof record.kind !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(record.kind) || record.kind.startsWith('codex-native')) problems.push('kind');
  if (!reviewers.includes(record.reviewer)) problems.push('reviewer');
  // 구현자와 같은 리뷰어의 검토는 독립 검증이 아니다.
  if (record.reviewer === implementedBy) problems.push('not-independent');
  if (!text(record.independence, 300) || !text(record.scope, 1000)) problems.push('independence-scope');
  if (!isoTime(record.completedAt)) problems.push('completed-at');
  if (!text(record.rawFile, 500)) problems.push('raw-file');
  if (!Array.isArray(record.findings) || record.findings.length > 200) problems.push('findings');
  else {
    const ids = new Set();
    for (const finding of record.findings) {
      if (!exactKeys(finding, findingKeys) || typeof finding.id !== 'string' || !/^[A-Za-z0-9._-]{1,32}$/.test(finding.id) || ids.has(finding.id)
          || !severities.includes(finding.severity) || !text(finding.title, 300) || !text(finding.location, 300, 0) || !text(finding.evidence, 2000)) {
        problems.push('finding'); break;
      }
      ids.add(finding.id);
    }
  }
  return problems;
}

const postedRecordText = record => [record.independence, record.scope, ...record.findings.flatMap(f => [f.id, f.title, f.location, f.evidence])].join('\n');

// 외부 리뷰(예: 사용자가 요청한 Codex CLI 독립 리뷰)를 등록한다. 원문 파일은 그대로 읽어 hash를 계산하고, 기록·원문을 하나의 사본으로
// .git에 내용 주소 이름으로 남긴 뒤 등록부에 추가한다. 같은 내용의 재등록은 아무것도 바꾸지 않는다. 원래 파일은 수정하지 않는다.
export function registerExternalReview({ recordPath, target, implementedBy, gitDir, files, git, homeDir = null }) {
  const pr = { repository: target.repository, number: target.number };
  const recordText = files.read(recordPath);
  if (Buffer.byteLength(recordText) > maxInputBytes) stop('review-evidence-external-invalid', '외부 리뷰 기록 크기 초과', { problems: ['size'] });
  const record = parseJson(recordText);
  const problems = validateExternalRecord(record, { implementedBy });
  if (problems.length) stop('review-evidence-external-invalid', '외부 리뷰 기록 형식 오류', { problems });
  if (record.repository !== pr.repository || record.number !== pr.number) stop('review-evidence-target-mismatch', '다른 저장소·PR의 리뷰 기록');
  // 기록한 검토 대상 커밋이 이 저장소에 있어야 한다. 실제로 그 커밋을 검토했다는 증명은 아니다.
  for (const sha of [record.base, record.head]) {
    let kind = null;
    try { kind = String(git(['cat-file', '-t', sha])).trim(); } catch { kind = null; }
    if (kind !== 'commit') stop('review-evidence-target-mismatch', '검토 대상 커밋을 이 checkout에서 확인할 수 없음');
  }
  const rawPath = isAbsolute(record.rawFile) ? record.rawFile : resolve(dirname(recordPath), record.rawFile);
  let raw;
  try { raw = normalizeNewlines(files.read(rawPath)); } catch { stop('review-evidence-external-invalid', '외부 리뷰 원문 파일을 읽지 못함', { problems: ['raw-file'] }); }
  if (!raw.trim() || Buffer.byteLength(raw) > maxInputBytes) stop('review-evidence-external-invalid', '외부 리뷰 원문이 비었거나 크기 초과', { problems: ['raw-size'] });
  // 원문은 로컬에만 보관하므로 비밀값만 거부한다. 보고서에 게시되는 기록 항목은 이메일·사용자 홈 경로도 거부한다.
  const rawSensitive = sensitiveKinds(raw, { posted: false });
  const postedSensitive = sensitiveKinds(postedRecordText(record), { posted: true, homeDir });
  if (rawSensitive.length || postedSensitive.length) stop('review-evidence-sensitive', '외부 리뷰 기록·원문에 비밀값 또는 게시하면 안 되는 값이 있음', { problems: [...rawSensitive.map(k => `raw:${k}`), ...postedSensitive.map(k => `record:${k}`)] });
  const { rawFile, ...fields } = record;
  const copy = { format: externalCopyFormat, record: fields, rawFileName: basename(rawFile), raw, rawSha256: sha256(raw) };
  const copyText = `${canonical(copy)}\n`;
  const recordSha256 = sha256(copyText);
  const paths = evidencePaths(gitDir, pr);
  const written = writeNewOrSame(files, paths.external(recordSha256), copyText);
  const before = readRegistry({ paths, pr, files }).entries.some(entry => entry.type === 'external' && entry.recordSha256 === recordSha256);
  appendRegistry({ paths, pr, files, additions: [{ type: 'external', recordSha256 }] });
  return { state: before && written === 'reused' ? 'already-registered' : 'registered', reviewId: externalReviewId(fields, recordSha256), recordSha256,
    rawSha256: copy.rawSha256, findings: fields.findings.length, head: fields.head, base: fields.base };
}

function readExternalCopy(text, hash) {
  if (sha256(text) !== hash) stop('review-evidence-registry-broken', '외부 리뷰 사본 내용이 이름의 hash와 다름');
  const copy = parseJson(text);
  if (!exactKeys(copy, ['format', 'record', 'rawFileName', 'raw', 'rawSha256']) || copy.format !== externalCopyFormat || typeof copy.raw !== 'string'
      || copy.rawSha256 !== sha256(copy.raw) || !exactKeys(copy.record, externalKeys.filter(key => key !== 'rawFile'))) {
    stop('review-evidence-registry-broken', '외부 리뷰 사본 형식 오류');
  }
  return copy;
}

const externalReviewId = (record, recordSha256) => `${record.kind}-${record.head.slice(0, 7)}-${recordSha256.slice(0, 8)}`;

// ---- 근거 수집 -----------------------------------------------------------------------------------------------------

// 이 PR의 native ledger·외부 리뷰 사본을 모두 찾는다. 다른 PR의 기록은 건너뛰고, 읽을 수 없는 기록·수집 직후(captured) 기록은 중단한다.
export function scanPullRequestRecords({ gitDir, pr, files }) {
  const native = []; const running = []; const externals = [];
  for (const name of [...files.list(gitDir)].sort()) {
    const path = join(gitDir, name);
    const nativeMatch = nativeName.exec(name);
    if (nativeMatch) {
      const ledger = parseJson(files.read(path));
      if (!isObject(ledger) || !isObject(ledger.target)) stop('review-evidence-record-invalid', `리뷰 ledger 형식 오류: ${name.slice(22, 30)}`);
      if (ledger.target.repository !== pr.repository || ledger.target.number !== pr.number) continue;
      if (!sha40.test(ledger.target.head ?? '') || !sha40.test(ledger.target.base ?? '') || ledgerKey(ledger.target) !== nativeMatch[1]) {
        stop('review-evidence-record-invalid', `리뷰 ledger 이름과 대상 불일치: ${name.slice(22, 30)}`);
      }
      if (ledger.state === 'completed') native.push({ key: nativeMatch[1], path, ledger });
      else if (ledger.state === 'running') running.push({ key: nativeMatch[1], head: ledger.target.head, base: ledger.target.base });
      // 수집 직후(captured) 기록에는 아직 판정하지 않은 리뷰 원문이 있다. 지적을 놓치지 않도록 처분 자료를 만들지 않는다.
      else stop('review-evidence-record-incomplete', `완료되지 않은 리뷰 ledger(원문 미판정): ${ledger.target.head.slice(0, 7)}`);
      continue;
    }
    const externalMatch = externalName.exec(name);
    if (externalMatch) {
      const copy = readExternalCopy(files.read(path), externalMatch[1]);
      if (copy.record.repository !== pr.repository || copy.record.number !== pr.number) continue;
      externals.push({ hash: externalMatch[1], copy });
    }
  }
  return { native, running, externals };
}

const levelOfBadge = { 0: 'critical', 1: 'high', 2: 'medium', 3: 'low' };
// native 원문의 지적 배지([P0]~[P3])마다 지적 하나를 만든다. 개수는 parser의 배지 집계와 같다.
// 저장된 집계(이전 parser 포함)가 배지보다 많으면 위치를 특정하지 못한 지적을 더해 집계를 줄이지 않는다.
function nativeFindings(report, effective, reviewId, redact) {
  const findings = [];
  for (const line of normalizeNewlines(report).split('\n')) {
    for (const match of line.matchAll(/\[P([0-3])\]/g)) {
      const rest = line.slice(match.index + match[0].length).trim();
      const [title, ...location] = rest.split(' — ');
      findings.push({ severity: levelOfBadge[match[1]], title: redact(title || '(제목 없음)').slice(0, 300), location: redact(location.join(' — ')).slice(0, 300) });
    }
  }
  const counted = zero();
  for (const finding of findings) counted[finding.severity] += 1;
  for (const level of severities) {
    for (let index = counted[level]; index < (effective[level] ?? 0); index += 1) {
      findings.push({ severity: level, title: '저장된 지적 집계에만 있는 지적(원문에서 위치를 특정하지 못함)', location: '' });
    }
  }
  return findings.map((finding, index) => ({ id: `${reviewId}:P${index + 1}`, localId: `P${index + 1}`, ...finding,
    evidence: 'native 리뷰 원문(원문 SHA-256으로 대조)' }));
}

function nativeReview(record, { target, implementedBy, redact }) {
  const { ledger, result, interpretation } = record;
  const recorded = ledger.target;
  const key = ledgerKey(recorded);
  const id = `codex-native-${recorded.head.slice(0, 7)}-${key.slice(0, 8)}`;
  const checks = Array.isArray(result.reviewerChecks) ? result.reviewerChecks : interpretation.current.reviewerChecks;
  return {
    id, kind: 'codex-native', reviewer: result.reviewer, independent: result.reviewer !== implementedBy,
    independence: `구현자(${implementedBy})와 다른 AI. 구현 세션에서 호출한 Codex native 플러그인 리뷰`,
    repository: recorded.repository, number: recorded.number, base: recorded.base, head: recorded.head,
    fingerprint: recorded.fingerprint, policySha: recorded.policySha,
    current: recorded.head === target.head && recorded.base === target.base,
    scope: `branch diff ${recorded.base.slice(0, 12)}...${recorded.head.slice(0, 12)} (native review --scope branch)`,
    completedAt: result.source.completedAt, rawSha256: result.source.outputHash, recordSha256: null,
    source: { ledgerKey: key, jobId: result.source.jobId, parserVersion: record.storedParserVersion ?? null, legacy: record.legacyReasons ?? [] },
    unknown: interpretation.effectiveFindings.unknown,
    failedChecks: interpretation.failedChecks.map(item => item.name),
    notRunChecks: checks.filter(item => ['not-run', 'skipped'].includes(item.status)).map(item => `${item.name}(${item.status})`),
    findings: nativeFindings(result.report, interpretation.effectiveFindings, id, redact),
  };
}

function externalReview({ hash, copy }, { target, implementedBy }) {
  const record = copy.record;
  const id = externalReviewId(record, hash);
  return {
    id, kind: record.kind, reviewer: record.reviewer, independent: record.reviewer !== implementedBy, independence: record.independence,
    repository: record.repository, number: record.number, base: record.base, head: record.head,
    fingerprint: record.fingerprint, policySha: record.policySha,
    current: record.head === target.head && record.base === target.base,
    scope: record.scope, completedAt: record.completedAt, rawSha256: copy.rawSha256, recordSha256: hash,
    source: { rawFileName: copy.rawFileName }, unknown: null, failedChecks: null, notRunChecks: null,
    findings: record.findings.map(finding => ({ id: `${id}:${finding.id}`, localId: finding.id, severity: finding.severity,
      title: finding.title, location: finding.location, evidence: finding.evidence })),
  };
}

// 이 PR의 모든 리뷰 근거를 모은다. 현재 base/head의 native ledger는 호출한 쪽이 공통 로더로 이미 검증한 기록(currentLedger)을 쓴다.
// 이전 HEAD·이전 base의 ledger도 같은 공통 로더로 각자의 기록 대상에 대해 검증하며, fingerprint가 현재와 달라도 빼지 않는다.
// 등록부와 실제 파일이 어긋나면 중단한다. 새로 본 native ledger는 등록부에 추가한다(다음 실행에서 사라지면 알 수 있게).
export function collectEvidence({ gitDir, target, implementedBy, currentLedger, files, homeDir = null, repoRoot = null }) {
  const pr = { repository: target.repository, number: target.number };
  const paths = evidencePaths(gitDir, pr);
  const redact = redactor(homeDir, repoRoot);
  const registry = readRegistry({ paths, pr, files });
  const scan = scanPullRequestRecords({ gitDir, pr, files });
  const currentKey = ledgerKey(target);
  const nativeKeys = new Set([...scan.native, ...scan.running].map(item => item.key));
  for (const entry of registry.entries) {
    if (entry.type === 'external' && !scan.externals.some(item => item.hash === entry.recordSha256)) stop('review-evidence-registry-broken', '등록한 외부 리뷰 사본이 없거나 바뀜');
    if (entry.type === 'native' && !nativeKeys.has(entry.ledgerKey)) stop('review-evidence-registry-broken', '이전에 확인한 native ledger가 없어짐');
  }
  for (const item of scan.externals) {
    if (!registry.entries.some(entry => entry.type === 'external' && entry.recordSha256 === item.hash)) stop('review-evidence-registry-broken', '등록부에 없는 외부 리뷰 사본(등록 중단 또는 등록부 변경)');
  }
  const reviews = [];
  for (const item of scan.native) {
    let record;
    if (item.key === currentKey) {
      if (!currentLedger) stop('review-evidence-record-invalid', '현재 대상 ledger가 검증되지 않음');
      record = currentLedger;
    } else {
      try {
        record = loadStoredLedger({ paths: attentionPaths(item.path), target: item.ledger.target, implementedBy, files });
      } catch (error) {
        stop(error.code === 'review-attention-busy' ? 'review-evidence-busy' : 'review-evidence-record-invalid',
          `이전 리뷰 ledger를 검증하지 못함: ${item.ledger.target.head.slice(0, 7)}`);
      }
    }
    reviews.push(nativeReview(record, { target, implementedBy, redact }));
  }
  for (const item of scan.externals) {
    // 사본도 등록 때와 같은 형식 검증을 다시 한다(사본 손상·수동 작성 방지).
    const problems = validateExternalRecord({ ...item.copy.record, rawFile: item.copy.rawFileName }, { implementedBy });
    if (problems.length) stop('review-evidence-registry-broken', '외부 리뷰 사본의 기록 형식 오류');
    const review = externalReview(item, { target, implementedBy });
    if (!review.independent) stop('review-evidence-external-invalid', '구현자와 같은 리뷰어의 외부 리뷰', { problems: ['not-independent'] });
    reviews.push(review);
  }
  reviews.sort((a, b) => a.completedAt.localeCompare(b.completedAt) || a.id.localeCompare(b.id));
  // 근거 목록(hash 입력)에는 근거의 식별·무결성 정보만 넣는다. native 지적의 제목·위치는 홈·저장소 루트 확인 결과에 따라 표시가 달라지는
  // 보고서용 글이라 넣지 않는다. 지적 내용은 native는 원문 SHA-256(rawSha256), 외부 리뷰는 등록 사본 SHA-256(recordSha256)이 고정하므로
  // 원문·기록이 바뀌면 hash도 바뀐다. 같은 근거를 다른 위치·환경에서 읽어도 결정 파일이 무효가 되지 않는다.
  const list = {
    format: evidenceFormat,
    target: { repository: target.repository, number: target.number, base: target.base, head: target.head, fingerprint: target.fingerprint, policySha: target.policySha },
    implementedBy, reviews: reviews.map(review => ({ ...review, findings: review.findings.map(({ id, localId, severity }) => ({ id, localId, severity })) })),
    incomplete: scan.running.map(item => ({ ledgerKey: item.key, head: item.head, base: item.base })).sort((a, b) => a.ledgerKey.localeCompare(b.ledgerKey)),
  };
  const listHash = sha256(canonical(list));
  appendRegistry({ paths, pr, files, additions: scan.native.filter(item => item.key !== currentKey || currentLedger)
    .map(item => ({ type: 'native', ledgerKey: item.key, head: item.ledger.target.head, base: item.ledger.target.base })) });
  const findings = reviews.flatMap(review => review.findings.map(finding => ({ ...finding, reviewId: review.id, reviewHead: review.head,
    reviewBase: review.base, reviewCurrent: review.current, reviewKind: review.kind })));
  return { paths, list, listHash, reviews, findings };
}

// 등록한 외부 리뷰가 있는 PR인지. 봇 게시 경로의 확인 문구 준비는 외부 리뷰의 지적 처분을 반영하지 못하므로 이 경우 중단한다.
export function registeredExternalReviews({ gitDir, pr, files }) {
  const paths = evidencePaths(gitDir, pr);
  const registered = readRegistry({ paths, pr, files }).entries.filter(entry => entry.type === 'external').length;
  const copies = files.list(gitDir).filter(name => externalName.test(name)).filter(name => {
    const copy = parseJson(files.read(join(gitDir, name)));
    return !isObject(copy?.record) || (copy.record.repository === pr.repository && copy.record.number === pr.number);
  }).length;
  return Math.max(registered, copies);
}
export function assertNoRegisteredExternalReviews(input) {
  if (registeredExternalReviews(input) > 0) stop('review-evidence-dispositions-required', '등록한 외부 리뷰가 있어 봇 보고서 확인 문구를 만들지 않음');
}

// ---- 관리자 결정 -----------------------------------------------------------------------------------------------------

const decisionKeys = ['format', 'target', 'evidenceListHash', 'note', 'decisions'];
const decisionEntryKeys = ['finding', 'severity', 'summary', 'disposition', 'reason', 'verification', 'verifiedHead', 'followUpIssue', 'duplicateOf'];
const targetOf = target => ({ repository: target.repository, number: target.number, base: target.base, head: target.head, fingerprint: target.fingerprint, policySha: target.policySha });

// 모든 지적을 미해결(open)로 둔 템플릿. 관리자가 처분을 직접 채운다.
export function decisionsTemplate(evidence, target) {
  return `${JSON.stringify({
    format: decisionsFormat, target: targetOf(target), evidenceListHash: evidence.listHash, note: '',
    decisions: evidence.findings.map(finding => ({ finding: finding.id, severity: finding.severity, summary: finding.title, disposition: 'open',
      reason: '', verification: '', verifiedHead: null, followUpIssue: null, duplicateOf: null })),
  }, null, 2)}\n`;
}

// 결정 파일 검증. 위반이 하나라도 있으면 처분을 적용하지 않는다(부분 적용 없음).
export function evaluateDecisions(decisions, evidence, target, { homeDir = null } = {}) {
  const violations = [];
  const add = (finding, rule) => violations.push({ finding, rule });
  if (!exactKeys(decisions, decisionKeys) || decisions.format !== decisionsFormat || typeof decisions.note !== 'string' || !Array.isArray(decisions.decisions)) {
    return { violations: [{ finding: null, rule: 'format' }] };
  }
  if (decisions.note.length > 4000) add(null, 'note-too-long');
  if (sensitiveKinds(decisions.note, { homeDir }).length) add(null, 'note-sensitive');
  const byId = new Map(evidence.findings.map(finding => [finding.id, finding]));
  const entries = new Map();
  for (const entry of decisions.decisions) {
    if (!exactKeys(entry, decisionEntryKeys) || typeof entry.finding !== 'string') { add(null, 'entry-format'); continue; }
    if (entries.has(entry.finding)) { add(entry.finding, 'duplicate-entry'); continue; }
    if (!byId.has(entry.finding)) { add(entry.finding, 'unknown-finding'); continue; }
    entries.set(entry.finding, entry);
  }
  // 이전 HEAD의 지적을 포함해 근거 목록의 모든 지적에 처분 항목이 있어야 한다. 빠진 지적을 해결로 보지 않는다.
  for (const id of byId.keys()) if (!entries.has(id)) add(id, 'missing-decision');
  const filled = value => typeof value === 'string' && value.trim().length > 0;
  for (const [id, entry] of entries) {
    const finding = byId.get(id);
    if (entry.severity !== finding.severity) add(id, 'severity-mismatch');
    if (!dispositions.includes(entry.disposition)) { add(id, 'disposition'); continue; }
    if (typeof entry.summary !== 'string' || entry.summary.length > 300 || ![entry.reason, entry.verification].every(value => typeof value === 'string' && value.length <= 1000)) { add(id, 'text-format'); continue; }
    if (sensitiveKinds([entry.summary, entry.reason, entry.verification].join('\n'), { homeDir }).length) add(id, 'sensitive-text');
    if (!(entry.verifiedHead === null || sha40.test(entry.verifiedHead))) add(id, 'verified-head-format');
    if (!(entry.followUpIssue === null || (Number.isSafeInteger(entry.followUpIssue) && entry.followUpIssue > 0))) add(id, 'follow-up-format');
    if (!(entry.duplicateOf === null || typeof entry.duplicateOf === 'string')) add(id, 'duplicate-format');
    const { disposition } = entry;
    if (disposition !== 'duplicate' && entry.duplicateOf !== null) add(id, 'duplicate-only-field');
    if (!['accepted-risk'].includes(disposition) && entry.followUpIssue !== null) add(id, 'follow-up-only-for-accepted');
    if (disposition !== 'fixed' && entry.verifiedHead !== null) add(id, 'verified-head-only-for-fixed');
    if (disposition === 'fixed' && (!filled(entry.verification) || entry.verifiedHead !== target.head)) add(id, 'fixed-needs-current-head-verification');
    if (disposition === 'false-positive' && !filled(entry.reason)) add(id, 'false-positive-needs-reason');
    if (disposition === 'accepted-risk' && (!filled(entry.reason) || !filled(entry.verification))) add(id, 'accepted-needs-reason-and-verification');
    if (disposition === 'duplicate') {
      if (!filled(entry.reason)) add(id, 'duplicate-needs-reason');
      const canonicalEntry = entries.get(entry.duplicateOf);
      if (entry.duplicateOf === id || !canonicalEntry) add(id, 'duplicate-target');
      else if (canonicalEntry.disposition === 'duplicate') add(id, 'duplicate-chain');
    }
  }
  if (violations.length) return { violations };
  // 통합 지적: 처분은 대표 지적의 처분, 심각도는 통합한 지적 중 가장 높은 것. 통합으로 심각도를 낮추지 않는다.
  const groups = [];
  for (const [id, entry] of entries) {
    if (entry.disposition === 'duplicate') continue;
    const members = [id, ...[...entries.values()].filter(other => other.disposition === 'duplicate' && other.duplicateOf === id).map(other => other.finding)];
    const severity = members.map(member => byId.get(member).severity).reduce(higher);
    groups.push({ id, members, severity, disposition: entry.disposition, entry });
  }
  for (const group of groups) {
    // Critical·High는 위험 수용할 수 없다. Medium 수용에는 사유·검증 근거·후속 Issue가 모두 있어야 한다.
    if (group.disposition === 'accepted-risk' && ['critical', 'high'].includes(group.severity)) add(group.id, 'accept-forbidden-severity');
    if (group.disposition === 'accepted-risk' && group.severity === 'medium' && group.entry.followUpIssue === null) add(group.id, 'accepted-medium-needs-follow-up');
    // 현재 HEAD에서 제기된 지적은 같은 HEAD에서 수정됐다고 볼 수 없다(수정하면 HEAD가 바뀐다).
    if (group.disposition === 'fixed' && group.members.some(member => byId.get(member).reviewHead === target.head)) add(group.id, 'fixed-but-raised-at-current-head');
  }
  if (violations.length) return { violations };
  const counts = { found: zero(), distinct: zero(), open: zero(), fixed: zero(), falsePositive: zero(), acceptedRisk: zero() };
  for (const finding of evidence.findings) counts.found[finding.severity] += 1;
  const bucket = { open: 'open', fixed: 'fixed', 'false-positive': 'falsePositive', 'accepted-risk': 'acceptedRisk' };
  for (const group of groups) { counts.distinct[group.severity] += 1; counts[bucket[group.disposition]][group.severity] += 1; }
  return { violations: [], groups, counts };
}

// 처분 없음(모두 open)일 때의 집계. 결정 파일이 필요 없거나 템플릿 그대로일 때와 같다.
function openEvaluation(evidence) {
  const counts = { found: zero(), distinct: zero(), open: zero(), fixed: zero(), falsePositive: zero(), acceptedRisk: zero() };
  for (const finding of evidence.findings) { counts.found[finding.severity] += 1; counts.distinct[finding.severity] += 1; counts.open[finding.severity] += 1; }
  return { violations: [], counts, groups: evidence.findings.map(finding => ({ id: finding.id, members: [finding.id], severity: finding.severity, disposition: 'open', entry: null })) };
}

// 결정 파일을 읽는다. 지적이 없으면 필요 없다. 없으면 템플릿을 만든다(관리자가 채움). 근거·대상이 바뀌었으면 새 템플릿을 옆에 만들고 중단한다.
// 위험 수용의 후속 Issue는 저장소에 열린 Issue로 있는지 읽기 전용으로 확인한다.
export async function loadDecisions({ evidence, target, files, checkIssue, homeDir = null }) {
  if (!evidence.findings.length) return { state: 'not-required', path: null, hash: null, decisions: null, evaluation: openEvaluation(evidence) };
  const path = evidence.paths.decisions(target);
  const template = decisionsTemplate(evidence, target);
  let state = 'existing';
  if (!files.exists(path)) { writeNewOrSame(files, path, template); state = 'template-created'; }
  const content = normalizeNewlines(files.read(path));
  // 메모장 등이 붙이는 BOM은 해석에서만 무시한다(hash는 파일 내용 그대로).
  const decisions = parseJson(content.replace(/^\uFEFF/, ''));
  if (decisions === undefined) stop('review-decisions-invalid', '결정 파일 JSON 오류', { path, violations: [{ finding: null, rule: 'json' }] });
  if (!isObject(decisions) || !same(decisions.target, targetOf(target)) || decisions.evidenceListHash !== evidence.listHash) {
    const templatePath = evidence.paths.template(target, evidence.listHash);
    writeNewOrSame(files, templatePath, template);
    stop('review-decisions-stale', '결정 파일의 대상·근거 목록이 현재와 다름', { path, templatePath });
  }
  const evaluation = evaluateDecisions(decisions, evidence, target, { homeDir });
  if (evaluation.violations.length) stop('review-decisions-invalid', '결정 파일 처분 규칙 위반', { path, violations: evaluation.violations });
  // 후속 Issue는 지정한 경우에만 조회한다. 통합 뒤 심각도가 Medium인 수용은 evaluateDecisions가 지정을 요구하고(Low와 통합해도 같음), Low는 생략할 수 있다.
  // 형식 검사를 통과한 양의 정수만 조회한다. 조회 실패·닫힌 Issue·PR은 기존처럼 중단한다.
  const followUps = [...new Set(evaluation.groups.filter(group => group.disposition === 'accepted-risk' && group.entry.followUpIssue !== null).map(group => group.entry.followUpIssue))];
  for (const issue of followUps) {
    if (!Number.isSafeInteger(issue) || issue < 1) stop('review-decisions-invalid', '후속 Issue 번호 형식 오류', { path, violations: [{ finding: null, rule: 'follow-up-format' }] });
    let open = false;
    try { open = await checkIssue(issue); } catch { open = false; }
    if (open !== true) stop('review-decisions-invalid', '위험 수용의 후속 Issue를 확인하지 못함', { path, violations: [{ finding: null, rule: `follow-up-issue-not-open:#${issue}` }] });
  }
  return { state, path, hash: sha256(content), decisions, evaluation };
}

// ---- 보고서와 확인 문구 ------------------------------------------------------------------------------------------------

// 기록·결정 파일에서 온 글은 표 칸을 나누거나 HTML 주석·태그로 내용을 숨기지 못하게 바꾼다.
const cell = value => String(value ?? '').replace(/\|/g, '\\|').replace(/</g, '&lt;').replace(/\r?\n/g, ' ');
const code = value => {
  const plain = String(value).replace(/\r?\n/g, ' ');
  const ticks = '`'.repeat(Math.max(0, ...[...plain.matchAll(/`+/g)].map(m => m[0].length)) + 1);
  return ticks.length > 1 ? `${ticks} ${plain} ${ticks}` : `\`${plain}\``;
};
const cellCode = value => code(String(value).replace(/\|/g, '\\|'));
const short = sha => sha ? sha.slice(0, 7) : '-';
const countRow = (label, counts) => `| ${label} | ${counts.critical} | ${counts.high} | ${counts.medium} | ${counts.low} |`;
const dispositionText = { open: '미해결', fixed: '수정됨', 'false-positive': '오탐', 'accepted-risk': '위험 수용', duplicate: '중복 통합' };
const blockingOpen = counts => blockingSeverities.reduce((sum, level) => sum + counts.open[level], 0);

// 확인 문구 준비 가능 여부. 기존 native 차단 정책(현재 HEAD native의 critical/high/medium)은 처분과 관계없이 그대로 거부한다.
export function confirmability({ decisions, nativeFindings }) {
  const reasons = [];
  if (blockingSeverities.some(level => (nativeFindings?.[level] ?? 0) !== 0)) reasons.push('현재 HEAD native 리뷰의 critical/high/medium 지적(기존 정책: 처분과 관계없이 수정·재리뷰)');
  const open = blockingOpen(decisions.evaluation.counts);
  if (open) reasons.push(`미해결 critical/high/medium 지적 ${open}건(통합 기준)`);
  return { ok: reasons.length === 0, reasons };
}

export function renderDispositions({ evidence, decisions, nativeFindings }) {
  const { counts, groups } = decisions.evaluation;
  const groupOf = new Map(groups.flatMap(group => group.members.map(member => [member, group])));
  const status = confirmability({ decisions, nativeFindings });
  const marker = `<!-- ${dispositionsMarker} ${evidence.listHash} ${decisions.hash ?? 'none'} -->`;
  const decisionsLine = decisions.state === 'not-required' ? '필요 없음(근거 목록에 지적 0건)'
    : `\`${decisions.hash}\``;
  const lines = ['## 9. 리뷰 근거 목록', '', marker, '',
    `- 근거 목록 SHA-256: \`${evidence.listHash}\``, `- 관리자 결정 파일 SHA-256: ${decisionsLine}`,
    '- 이 checkout에 기록된 native 리뷰 ledger와 `--external`로 등록한 외부 리뷰만 포함합니다. 등록하지 않은 리뷰(다른 기기·세션 등)의 존재나 부재는 증명하지 않습니다.',
    '- 리뷰 기록·원문은 로컬 미인증 자료입니다. 외부 리뷰의 지적 목록은 기록 작성자가 원문에서 옮긴 것이며, 원문 SHA-256으로 보관본과 대조합니다.',
    '', '| 리뷰 | 종류 | 리뷰어 | 독립 | Base | Head | 현재 대상 | 원문 SHA-256 | 지적 C/H/M/L | unknown | 검사 실패·미실행 |', '|---|---|---|---|---|---|---|---|---|---|---|'];
  for (const review of evidence.reviews) {
    const own = zero();
    for (const finding of review.findings) own[finding.severity] += 1;
    const checks = review.failedChecks === null ? '기록 없음(외부 리뷰)'
      : [...review.failedChecks.map(name => `실패 ${name}`), ...review.notRunChecks].join(', ') || '-';
    lines.push(`| ${cellCode(review.id)} | ${cell(review.kind)} | ${cell(review.reviewer)} | ${review.independent ? '예' : '아니오'} | \`${short(review.base)}\` | \`${short(review.head)}\` | ${review.current ? '예' : '아니오(이전 HEAD·base)'} | \`${review.rawSha256.slice(0, 16)}…\` | ${own.critical}/${own.high}/${own.medium}/${own.low} | ${review.unknown ?? '-'} | ${cell(checks)} |`);
  }
  if (!evidence.reviews.length) lines.push('| (없음) | | | | | | | | | | |');
  for (const item of evidence.list.incomplete) lines.push('', `- 완료되지 않은 native 리뷰 실행 기록(원문 없음): head \`${short(item.head)}\`, base \`${short(item.base)}\``);
  lines.push('', '- native unknown·검사 실패·미실행은 각 리뷰 기록의 원래 판정입니다. 처분으로 바꾸지 않습니다.');
  for (const review of evidence.reviews) {
    lines.push(`- ${code(review.id)}: 범위 ${cell(review.scope)}; 독립성 ${cell(review.independence)}; fingerprint ${review.fingerprint ? `\`${review.fingerprint.slice(0, 16)}…\`${review.fingerprint === evidence.list.target.fingerprint ? '' : '(현재와 다름)'}` : '기록 없음'}; 원문 SHA-256 \`${review.rawSha256}\`${review.recordSha256 ? `; 등록 사본 SHA-256 \`${review.recordSha256}\`` : ''}`);
  }
  lines.push('', '## 10. 지적 처분', '',
    '| 집계 | Critical | High | Medium | Low |', '|---|---|---|---|---|',
    countRow('발견(모든 리뷰 기록의 원래 지적 수, 중복 포함)', counts.found),
    countRow('고유 지적(중복 통합 후, 통합 지적 중 최고 심각도)', counts.distinct),
    countRow('미해결', counts.open), countRow('수정됨(현재 HEAD 검증 근거)', counts.fixed),
    countRow('오탐', counts.falsePositive), countRow('위험 수용', counts.acceptedRisk), '');
  if (evidence.findings.length) {
    lines.push('| 지적 | 리뷰 HEAD | 원래 심각도 | 통합 심각도 | 내용 | 처분 | 근거 | 후속 Issue |', '|---|---|---|---|---|---|---|---|');
    for (const finding of evidence.findings) {
      const group = groupOf.get(finding.id);
      const entry = decisions.decisions?.decisions.find(item => item.finding === finding.id) ?? null;
      const disposition = entry?.disposition === 'duplicate' ? `중복 통합 → ${code(entry.duplicateOf)}(${dispositionText[group.disposition]})` : dispositionText[group.disposition];
      const basis = entry ? [entry.reason && `사유: ${entry.reason}`, entry.verification && `검증: ${entry.verification}`, entry.verifiedHead && `검증 HEAD \`${short(entry.verifiedHead)}\``].filter(Boolean).join(' / ') : '';
      const followUp = group.entry?.followUpIssue ? `#${group.entry.followUpIssue}` : '-';
      lines.push(`| ${cellCode(finding.id)} | \`${short(finding.reviewHead)}\`${finding.reviewCurrent ? '' : '(이전)'} | ${finding.severity} | ${group.severity} | ${cell(finding.title)}${finding.location ? ` — ${cell(finding.location)}` : ''} | ${disposition} | ${cell(basis) || '-'} | ${followUp} |`);
    }
  } else lines.push('- 근거 목록에 지적이 없습니다.');
  lines.push('', status.ok ? '- 확인 문구 준비 조건: 미해결 critical/high/medium 0건.'
    : `- 확인 문구 준비 불가: ${status.reasons.join('; ')}.`,
  ...(decisions.decisions ? [`- 결정 파일 메모: ${decisions.decisions.note.trim() ? cell(decisions.decisions.note) : '(없음)'}`] : []),
  '- 처분은 관리자 결정 파일의 내용이며 이 도구가 정하거나 수용하지 않았습니다. 결정 파일이 있다는 사실은 관리자가 직접 작성했다는 인증이 아닙니다. 관리자는 이 보고서를 본인 계정으로 직접 게시해 처분을 확인합니다.',
  '- 기존 게이트는 `/review-gate`의 `findings`(미해결 집계)만 검증합니다. 함께 기록하는 `found`·`accepted` 등 처분 필드·`reviews`·`decisionsHash`는 서버에서 검증하지 않습니다(로컬 도구 확인).', '');
  return { marker, text: lines.join('\n'), status };
}

// `/review-gate`에 더하는 처분 정보. findings는 기존 게이트가 검증하는 값이며 미해결 지적(통합 기준)과 native unknown(원래 값)이다.
export function dispositionFields({ evidence, decisions, nativeFindings }) {
  const { counts } = decisions.evaluation;
  return {
    findings: { critical: counts.open.critical, high: counts.open.high, medium: counts.open.medium, low: counts.open.low, unknown: nativeFindings.unknown },
    found: counts.found, accepted: counts.acceptedRisk, fixed: counts.fixed, falsePositive: counts.falsePositive,
    reviews: evidence.reviews.map(review => ({ id: review.id, kind: review.kind, reviewer: review.reviewer, base: review.base, head: review.head,
      current: review.current, rawSha256: review.rawSha256, findings: review.findings.length })),
    evidenceListHash: evidence.listHash, decisionsHash: decisions.hash,
  };
}

// 리뷰 근거·결정·관리자 자료를 한 번에 준비한다. wrapper 차단 시 초안과 review:attention이 같은 함수를 쓴다.
export async function prepareDispositions({ gitDir, target, implementedBy, currentLedger, files, homeDir = null, repoRoot = null, checkIssue }) {
  const evidence = collectEvidence({ gitDir, target, implementedBy, currentLedger, files, homeDir, repoRoot });
  const decisions = await loadDecisions({ evidence, target, files, checkIssue, homeDir });
  const nativeFindings = currentLedger.interpretation.effectiveFindings;
  const rendered = renderDispositions({ evidence, decisions, nativeFindings });
  return { evidence, decisions, rendered, fields: dispositionFields({ evidence, decisions, nativeFindings }),
    summary: { reviews: evidence.reviews.length, evidenceListHash: evidence.listHash, decisionsState: decisions.state, decisionsPath: decisions.path,
      decisionsHash: decisions.hash, counts: decisions.evaluation.counts, confirmable: rendered.status } };
}

// ---- 보관 --------------------------------------------------------------------------------------------------------------

// 관리자 자료를 보관 폴더에 복사하고 체크섬 파일을 만든다. 원본은 읽기만 하고, 보관 폴더의 기존 파일은 덮어쓰지 않는다.
// - 내용이 바뀔 수 있는 자료(등록부·결정 파일·근거 목록·초안·확인 문구)는 내용 hash가 든 이름의 버전별 사본으로 더한다. 같은 내용은 재사용한다.
//   native ledger·job 로그·외부 리뷰 사본은 완료 뒤 바뀌지 않는 기록이라 원래 이름을 쓰며, 같은 이름에 다른 내용이면 중단한다.
// - 보관 묶음마다 snapshot 파일에 그 묶음의 근거 목록·결정 파일 hash와 파일별 이름·SHA-256(이름순)을 남긴다. 이름은
//   snapshot-<근거 hash 12>-<결정 hash 12|none>-<snapshot 내용 SHA-256 16>.json이다. 같은 근거·결정이라도 보관 자료(초안·확인 문구·job 로그 등)가
//   다르면 다른 snapshot이 되고(PR #48 리뷰 지적: 초안과 확인 문구 단계 충돌), 같은 묶음은 순서와 관계없이 같은 이름으로 재사용한다.
// - 한 폴더에는 한 번에 한 실행만 쓴다(lock). 기존 체크섬과 다른 사본이 있으면 아무것도 쓰지 않고 중단한다.
// - 새 파일은 임시 파일에 다 쓴 뒤 이름을 바꿔 만든다. 중간에 실패하면 이번 실행이 만든 파일만 되돌리고(기존 사본은 건드리지 않음) 체크섬 파일은 다시 쓰지 않는다.
const archiveSnapshotFormat = 'photo-selector-review-archive-snapshot:v1';
const sumsName = 'SHA256SUMS.txt';
const short12 = hash => hash.slice(0, 12);

function readArchiveSums(files, directory) {
  const path = join(directory, sumsName);
  if (!files.exists(path)) return [];
  const entries = normalizeNewlines(files.read(path)).split('\n').filter(Boolean).map(line => /^([a-f0-9]{64}) {2}([^/\\]+)$/.exec(line));
  if (entries.some(match => !match)) stop('review-evidence-archive-integrity', '보관 폴더 체크섬 파일 형식 오류');
  for (const [, hash, name] of entries) {
    const file = join(directory, name);
    if (!files.exists(file) || sha256(files.read(file)) !== hash) stop('review-evidence-archive-integrity', `보관 사본이 체크섬과 다름: ${name}`);
  }
  return entries.map(([, hash, name]) => ({ name, hash }));
}

function archiveWrite(files, path, content) {
  if (files.exists(path)) {
    if (files.read(path) !== content) stop('review-attention-file-conflict', '같은 이름의 다른 보관 사본이 있음');
    return 'reused';
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    files.writeNew(temporary, content);
    files.rename(temporary, path);
  } finally { files.remove(temporary); }
  return 'created';
}

export function archiveMaterials({ archiveDir, target, evidence, decisions, extra = [], files }) {
  if (!files.exists(archiveDir)) stop('review-evidence-archive', '보관 폴더가 없음');
  const directory = join(archiveDir, `pr${target.number}-${target.head.slice(0, 12)}`);
  if (!files.exists(directory)) files.mkdir(directory);
  const sources = [];
  const add = (path, name = basename(path)) => { if (path && files.exists(path)) sources.push({ name, content: files.read(path) }); };
  for (const review of evidence.reviews) {
    if (review.kind === 'codex-native') {
      const base = join(evidence.paths.gitDir, `photo-selector-review-${review.source.ledgerKey}.json`);
      for (const suffix of ['', '.job-log.json', '.recovered.json', '.recovered.v3.json']) add(`${base}${suffix}`);
    } else add(evidence.paths.external(review.recordSha256));
  }
  if (files.exists(evidence.paths.registry)) {
    const registry = files.read(evidence.paths.registry);
    sources.push({ name: `evidence-registry-${short12(sha256(registry))}.json`, content: registry });
  }
  // 결정 hash는 줄바꿈을 정규화한 값이라, 사본 이름은 보관하는 원래 내용의 hash로 짓는다(줄바꿈만 다른 결정 파일이 같은 이름으로 충돌하지 않게).
  if (decisions.path) {
    const content = files.read(decisions.path);
    sources.push({ name: `decisions-${short12(sha256(content))}.json`, content });
  }
  sources.push({ name: `evidence-list-${short12(evidence.listHash)}.json`, content: `${JSON.stringify(evidence.list, null, 2)}\n` });
  for (const item of extra) add(item.path, item.name);
  const lock = join(directory, `${sumsName}.lock`);
  try { files.writeNew(lock, ''); } catch { stop('review-evidence-archive-busy', '보관 폴더를 다른 실행이 쓰는 중'); }
  const created = [];
  const write = (name, content) => {
    const state = archiveWrite(files, join(directory, name), content);
    if (state === 'created') created.push(join(directory, name));
    return { name, state };
  };
  try {
    readArchiveSums(files, directory);
    const results = sources.map(item => write(item.name, item.content));
    const snapshot = {
      format: archiveSnapshotFormat,
      target: { repository: target.repository, number: target.number, base: target.base, head: target.head },
      evidenceListHash: evidence.listHash, decisionsHash: decisions.hash ?? null,
      files: sources.map(item => ({ name: item.name, sha256: sha256(item.content) })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    };
    const snapshotContent = `${JSON.stringify(snapshot, null, 2)}\n`;
    const snapshotName = `snapshot-${short12(evidence.listHash)}-${decisions.hash ? short12(decisions.hash) : 'none'}-${sha256(snapshotContent).slice(0, 16)}.json`;
    results.push(write(snapshotName, snapshotContent));
    const sums = files.list(directory).filter(name => name !== sumsName && !name.endsWith('.lock') && !name.endsWith('.tmp')).sort()
      .map(name => `${sha256(files.read(join(directory, name)))}  ${name}`).join('\n');
    files.replace(join(directory, sumsName), `${sums}\n`);
    return { directory, files: results, snapshot: join(directory, snapshotName), checksums: join(directory, sumsName) };
  } catch (error) {
    for (const path of created) files.remove(path);
    throw error;
  } finally { files.remove(lock); }
}
