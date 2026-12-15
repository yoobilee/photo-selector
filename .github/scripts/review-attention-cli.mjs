import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createEvidenceGitHub } from './review-evidence-cli.mjs';
import { collectReviewPacket } from './review-evidence.mjs';
import { attentionPaths, ledgerFileName, readAttentionLedger, loadJobLog, requireBlocked, buildAttentionDraft, writeNewOrSame, adminNextSteps,
  prepareAttentionConfirmation, nodeFiles, jobLogSummary, interpretationSummary } from './review-attention.mjs';
import { sha256 } from './review-gate-core.mjs';
import { prepareDispositions, registerExternalReview, archiveMaterials } from './review-dispositions.mjs';

export const attentionUsage = '사용법: npm run review:attention -- owner/repo PR번호 [--external <외부 리뷰 기록.json>]... [--confirm <관리자가 게시한 보고서 댓글 URL 또는 ID>] [--archive <보관 폴더>]';

// 게시·승인·병합·토큰·ref 옵션은 없다. 이 명령은 GitHub에 쓰지 않는다.
// --external은 초안 단계에서만 받는다(확인 단계에서 근거를 바꾸면 게시한 보고서와 근거 목록이 달라진다).
export function parseAttentionArgs(argv) {
  const [repository, rawNumber, ...rest] = argv;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? '') || !/^[1-9][0-9]*$/.test(rawNumber ?? '') || !Number.isSafeInteger(Number(rawNumber))) return null;
  const options = { repository, number: Number(rawNumber), confirm: null, external: [], archive: null };
  for (let index = 0; index < rest.length; index += 2) {
    const [flag, value] = [rest[index], rest[index + 1]];
    if (!value || value.startsWith('--')) return null;
    if (flag === '--confirm' && options.confirm === null) options.confirm = value;
    else if (flag === '--external' && options.external.length < 20) options.external.push(value);
    else if (flag === '--archive' && options.archive === null) options.archive = value;
    else return null;
  }
  return options.confirm !== null && options.external.length ? null : options;
}

// CLI에는 원시 오류·API 응답 대신 고정 안내만 출력한다.
export function attentionFailureMessage(error) {
  const messages = {
    'review-attention-busy': '리뷰 wrapper가 실행 중입니다(lock 존재). 실행이 끝난 뒤 다시 시도하세요. lock을 지우지 마세요.',
    'review-attention-no-ledger': '이 PR의 현재 base/head에 대한 완료 ledger가 없습니다. 이 checkout에서 실행한 리뷰가 아니면 수동 리뷰 보고 절차를 사용하세요. 새 리뷰를 실행하지 않습니다.',
    'review-attention-ledger-invalid': '완료 ledger가 현재 PR 대상(base/head/fingerprint/정책)과 다르거나 형식·독립 리뷰 계약(역할 independent·리뷰어 codex·출처)이 맞지 않습니다. ledger를 수정하지 않았으며 이 기록을 유효한 독립 리뷰로 쓰거나 현재 대상에 연결하지 않습니다.',
    'review-attention-publication-requested': '이 결과는 이미 봇 게시를 요청했거나 게시 요청 기록이 불명확·손상됐습니다. 관리자 초안 대신 실제 Actions·봇 댓글·영수증과 ledger를 확인하세요.',
    'review-attention-not-blocked': '자동 게시가 차단되지 않은 결과입니다. 기존 npm run review:publish 흐름을 사용하세요.',
    'review-recovery-manual': '복구 기록을 사람이 먼저 확인해야 합니다. 원본 ledger·v2 복구 기록·v3 복구 기록의 연결(대상·세션·job·원문·hash·형식)이 맞지 않거나, 독립 리뷰 계약(역할·리뷰어·출처)과 다르거나, 원본·v2 복구 기록에 게시 요청 기록이 있거나 불명확합니다. 유효한 독립 리뷰로 쓰지 않으며 관리자 초안·확인 문구를 만들지 않습니다. 기존 파일은 수정하지 않았습니다.',
    'review-attention-comment-invalid': '지정한 댓글이 이 PR의 관리자 검토 초안이 아니거나 marker·대상 SHA·리뷰 원문이 현재 ledger와 맞지 않습니다. 초안을 다시 만들고 원문·marker를 유지해 게시하세요.',
    'review-attention-not-admin': '지정한 댓글은 관리자(admin/maintain) 사용자가 직접 게시한 것이 아닙니다. 봇·다른 사용자의 댓글로 확인 문구를 만들지 않습니다.',
    'review-attention-bot-report': '같은 대상의 봇 보고서가 이미 있습니다. 관리자 초안과 섞지 말고 기존 봇 보고서·영수증을 확인하세요.',
    'review-attention-blocking-findings': '미해결 critical/high/medium 지적 또는 변경 요청 리뷰가 있어 통과 확인 문구를 만들지 않습니다. 수정 후 새 HEAD를 리뷰하세요.',
    'review-attention-ci': '현재 HEAD의 필수 CI가 성공하지 않았거나 workflow 출처를 확인할 수 없어 확인 문구를 만들지 않습니다.',
    'review-attention-gate-mismatch': '준비한 확인 내용이 기존 게이트 조건을 만족하지 않아 출력하지 않습니다. 관리자가 직접 확인하세요.',
    'review-attention-draft-too-large': '명령 목록을 생략해도 초안이 GitHub 댓글 상한에 맞지 않습니다. 원본 ledger는 그대로이며 수동 리뷰 보고 절차를 사용하세요.',
    'review-attention-file-conflict': '같은 이름의 다른 자료 파일이 있어 덮어쓰지 않았습니다. 파일을 확인하세요.',
    'review-evidence-busy': '리뷰 근거 등록부를 다른 실행이 쓰는 중입니다(lock 존재). 실행이 끝난 뒤 다시 시도하세요.',
    'review-evidence-external-invalid': '외부 리뷰 기록의 형식이 맞지 않거나, 원문 파일을 읽을 수 없거나, 구현자와 같은 리뷰어입니다. 기록·원문을 확인하세요. 등록하지 않았습니다.',
    'review-evidence-target-mismatch': '외부 리뷰 기록의 저장소·PR이 다르거나 기록한 base/head 커밋을 이 checkout에서 확인할 수 없습니다. 등록하지 않았습니다.',
    'review-evidence-sensitive': '외부 리뷰 기록·원문에 비밀값(토큰·키·계정 ID) 또는 게시하면 안 되는 값(이메일·사용자 홈 경로)이 있습니다. 해당 값을 제거한 사본을 만들어 다시 등록하세요. 등록하지 않았습니다.',
    'review-evidence-registry-broken': '리뷰 근거 등록부와 등록한 외부 리뷰 사본·native ledger가 맞지 않습니다(삭제·변경·등록 중단). 근거가 빠졌을 수 있어 자료를 만들지 않습니다. 파일을 확인하세요.',
    'review-evidence-record-invalid': '이 PR의 다른 리뷰 ledger(이전 HEAD·base 포함)를 공통 기준으로 검증하지 못했습니다. 지적이 빠질 수 있어 자료를 만들지 않습니다. ledger를 수정하지 않았습니다.',
    'review-evidence-record-incomplete': '이 PR에 원문을 아직 판정하지 않은 리뷰 ledger(captured)가 있습니다. 지적이 빠질 수 있어 자료를 만들지 않습니다. 해당 대상의 리뷰 wrapper 실행을 먼저 끝내세요.',
    'review-evidence-report-mismatch': '게시한 보고서의 근거 목록·관리자 결정 hash가 지금 다시 계산한 값과 다릅니다(보고서 게시 뒤 결정 파일·근거 변경 또는 이전 형식 초안). 초안을 다시 만들어 게시하세요.',
    'review-evidence-archive': '보관 폴더가 없습니다. 관리자가 만든 기존 폴더를 지정하세요.',
    'review-decisions-invalid': '관리자 결정 파일이 처분 규칙에 맞지 않습니다(violations 참고). 처분을 적용하지 않았습니다.',
    'review-decisions-stale': '관리자 결정 파일의 대상·근거 목록이 현재와 다릅니다. 옆에 만든 새 템플릿(templatePath)을 바탕으로 결정을 다시 작성하세요. 기존 파일은 그대로입니다.',
    'review-dispositions-unresolved': '미해결 critical/high/medium 지적(이전 HEAD·외부 리뷰 포함)이 있어 확인 문구를 만들지 않습니다. 관리자 결정 파일과 10절을 확인하세요.',
  };
  return Object.hasOwn(messages, error?.code) ? messages[error.code]
    : '관리자 검토 자료 준비 중단. 대상·ledger·댓글·CI를 확인하세요. 게시·승인·모델 호출·자동 재시도는 하지 않습니다. 원시 오류는 출력하지 않습니다.';
}

export async function runAttentionCli({ argv, gh, git, files = nodeFiles, out = console.log, err = console.error, homeDir = homedir() }) {
  const options = parseAttentionArgs(argv);
  if (!options) { err(attentionUsage); return 1; }
  try {
    const github = createEvidenceGitHub(gh, options.repository);
    const { packet, state } = await collectReviewPacket({ github, repository: options.repository, number: options.number });
    const { target } = packet;
    const { description } = state.evaluation;
    if (description.meta['implemented-by'] !== 'claude') throw Object.assign(new Error('Claude 구현 PR만'), { code: 'review-attention-ledger-invalid' });
    const paths = attentionPaths(resolve(git(['rev-parse', '--git-path', ledgerFileName(target)]).trim()));
    const ledger = readAttentionLedger({ paths, target, implementedBy: description.meta['implemented-by'], files });
    // 원문 해석과 저장한 job 로그 사본 기준으로 자동 게시가 차단된 결과만 다룬다. 확인 문구 준비도 같다.
    const jobLog = loadJobLog({ paths, result: ledger.result, files });
    const blockers = requireBlocked(ledger, jobLog);
    const implementedBy = description.meta['implemented-by'];
    const gitDir = dirname(paths.original);
    const repoRoot = optionalRepoRoot(git, files);
    // 외부 리뷰 등록(초안 단계만). 원래 기록·원문 파일은 읽기만 하고 .git에 내용 주소 사본과 등록부 항목을 남긴다.
    const registered = options.external.map(recordPath => registerExternalReview({ recordPath: resolve(recordPath), target, implementedBy, gitDir, files, git, homeDir }));
    // 이 PR의 모든 리뷰 근거(이전 HEAD·base native ledger, 등록한 외부 리뷰)와 관리자 결정 파일. --external을 생략해도 등록한 근거가 포함된다.
    const dispositions = await prepareDispositions({ gitDir, target, implementedBy, currentLedger: ledger, files, homeDir, repoRoot, checkIssue: issueChecker(github, target) });
    if (options.confirm === null) {
      const draft = buildAttentionDraft({ target, risk: description.risk, implementedBy, result: ledger.result,
        blockers, ledger, jobLog, remoteChecks: packet.checks, homeDir, dispositions: dispositions.rendered });
      const draftPath = paths.draft(draft.sha256);
      writeNewOrSame(files, draftPath, draft.body);
      const archive = options.archive ? archiveMaterials({ archiveDir: resolve(options.archive), target, evidence: dispositions.evidence, decisions: dispositions.decisions,
        extra: [{ path: draftPath }], files }) : null;
      // codeFindings·reviewerCheckFailures는 wrapper 출력·초안·확인 문구와 같은 유효 판정이다. 기록별 값은 interpretation에 따로 둔다.
      out(JSON.stringify({ state: 'admin-draft-ready', draftPath, draftSha256: draft.sha256, draftKey: draft.key, blockedState: draft.state,
        blockers, codeFindings: ledger.interpretation.effectiveFindings, reviewerCheckFailures: ledger.interpretation.failedChecks,
        interpretation: interpretationSummary(ledger.interpretation), jobLog: jobLogSummary(jobLog, homeDir),
        registered, evidence: dispositions.summary, archive,
        nextSteps: adminNextSteps({ target, draftPath, decisionsPath: dispositions.decisions.path }), published: false, approved: false }, null, 2));
      return 0;
    }
    const prepared = await prepareAttentionConfirmation({ github, packet, state, ledger, commentRef: options.confirm, dispositions });
    const content = `${prepared.text}\n`;
    const confirmationPath = paths.confirmation(sha256(content));
    writeNewOrSame(files, confirmationPath, content);
    const archive = options.archive ? archiveMaterials({ archiveDir: resolve(options.archive), target, evidence: dispositions.evidence, decisions: dispositions.decisions,
      extra: [{ path: confirmationPath }], files }) : null;
    out(JSON.stringify({ ...prepared, confirmationPath, evidence: dispositions.summary, archive,
      nextSteps: prepared.existingConfirmationId
        ? [`같은 내용의 관리자 확인 댓글(${prepared.existingConfirmationId})이 이미 있습니다. 다시 게시하지 마세요.`]
        : [`관리자가 내용을 확인한 뒤 직접 게시합니다: gh pr comment ${target.number} --repo ${target.repository} --body-file "${confirmationPath}"`,
          'High 위험도는 /merge-approve <head SHA> <fingerprint>도 관리자가 직접 작성합니다.'] }, null, 2));
    return 0;
  } catch (error) {
    err(attentionFailureMessage(error));
    // 결정 파일·외부 기록의 규칙 위반 목록과 새 템플릿 위치는 관리자가 고칠 수 있게 함께 출력한다(원시 오류·API 응답은 출력하지 않음).
    const details = Object.fromEntries(['violations', 'problems', 'path', 'templatePath'].filter(key => error?.[key] !== undefined).map(key => [key, error[key]]));
    if (Object.keys(details).length && typeof error.code === 'string' && /^review-(decisions|evidence)-/.test(error.code)) err(JSON.stringify({ code: error.code, ...details }, null, 2));
    return 1;
  }
}

// 위험 수용의 후속 Issue가 이 저장소에 열린 Issue(PR 아님)로 있는지 읽기 전용으로 확인한다.
export const issueChecker = (github, target) => async number => {
  const issue = github.api(`repos/${target.repository}/issues/${number}`);
  return issue?.number === number && issue.state === 'open' && !issue.pull_request;
};

// 보고서에 옮기는 경로에서 저장소 위치를 지우기 위한 저장소 루트. 확인할 수 없으면 쓰지 않는다(홈 경로 가림은 그대로).
function optionalRepoRoot(git, files) {
  try {
    const top = String(git(['rev-parse', '--show-toplevel'])).trim();
    return isAbsolute(top) && files.exists(top) ? resolve(top) : null;
  } catch { return null; }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const command = name => args => execFileSync(name, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  process.exitCode = await runAttentionCli({ argv: process.argv.slice(2), gh: command('gh'), git: command('git') });
}
