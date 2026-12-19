import { execFileSync } from 'node:child_process';
import { homedir, hostname as osHostname } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createEvidenceGitHub } from './review-evidence-cli.mjs';
import { collectReviewPacket } from './review-evidence.mjs';
import { attentionPaths, ledgerFileName, readAttentionLedger, loadJobLog, requireBlocked, buildAttentionDraft, writeNewOrSame, adminNextSteps,
  prepareAttentionConfirmation, nodeFiles, jobLogSummary, interpretationSummary, verifyAdminReport, localPathView, localOnlyNotice, maxCommentBytes,
  maxJudgementBytes } from './review-attention.mjs';
import { normalizeNewlines, reportHash, sha256 } from './review-gate-core.mjs';
import { localIdentifiers, maskDeep, privacySummary } from './review-privacy.mjs';

export const attentionUsage = '사용법: npm run review:attention -- owner/repo PR번호 [--check-draft <관리자가 작성한 초안 파일> | --confirm <관리자가 게시한 보고서 댓글 URL 또는 ID>]';

// 게시·승인·병합·토큰·ref 옵션은 없다. 이 명령은 GitHub에 쓰지 않는다. --check-draft는 로컬 파일을 읽어 검사만 한다.
export function parseAttentionArgs(argv) {
  const [repository, rawNumber, ...rest] = argv;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? '') || !/^[1-9][0-9]*$/.test(rawNumber ?? '') || !Number.isSafeInteger(Number(rawNumber))) return null;
  if (rest.length === 0) return { repository, number: Number(rawNumber), confirm: null };
  if (rest.length === 2 && rest[0] === '--confirm' && rest[1] && !rest[1].startsWith('--')) return { repository, number: Number(rawNumber), confirm: rest[1] };
  if (rest.length === 2 && rest[0] === '--check-draft' && rest[1] && !rest[1].startsWith('--')) return { repository, number: Number(rawNumber), confirm: null, checkDraft: rest[1] };
  return null;
}

// 판단 영역 규칙 위반 종류(고정 문구만 출력한다).
const judgementProblemText = {
  'too-long': '12,000바이트 초과', character: '허용 밖 문자(탭·제어·방향 제어·폭 없는 문자·전각·유사 문자 등)', marker: 'marker 중복·변형·예약 이름',
  html: 'HTML·인용문(<, >)', entity: 'HTML 엔티티', table: '표(|)', math: '수식($)', 'code-block': '코드 블록(``` 또는 ~~~)', address: '허용 밖 주소',
  'indented-code': '4칸 이상 들여쓰기', 'thematic-break': '구분선', setext: 'setext 제목(=== 또는 ---)', heading: '제목(#)',
  link: '대괄호(링크·참조 정의·이미지·각주)', 'inline-code': '짝이 맞지 않는 인라인 코드',
};

// CLI에는 원시 오류·API 응답 대신 고정 안내만 출력한다.
export function attentionFailureMessage(error) {
  const messages = {
    'review-attention-busy': '리뷰 wrapper가 실행 중입니다(lock 존재). 실행이 끝난 뒤 다시 시도하세요. lock을 지우지 마세요.',
    'review-attention-no-ledger': '이 PR의 현재 base/head에 대한 완료 ledger가 없습니다. 이 checkout에서 실행한 리뷰가 아니면 수동 리뷰 보고 절차를 사용하세요. 새 리뷰를 실행하지 않습니다.',
    'review-attention-ledger-invalid': '완료 ledger가 현재 PR 대상(base/head/fingerprint/정책)과 다르거나 형식·독립 리뷰 계약(역할 independent·리뷰어 codex·출처)이 맞지 않습니다. ledger를 수정하지 않았으며 이 기록을 유효한 독립 리뷰로 쓰거나 현재 대상에 연결하지 않습니다.',
    'review-attention-publication-requested': '이 결과는 이미 봇 게시를 요청했거나 게시 요청 기록이 불명확·손상됐습니다. 관리자 초안 대신 실제 Actions·봇 댓글·영수증과 ledger를 확인하세요.',
    'review-attention-not-blocked': '자동 게시가 차단되지 않은 결과입니다. 기존 npm run review:publish 흐름을 사용하세요.',
    'review-recovery-manual': '복구 기록을 사람이 먼저 확인해야 합니다. 원본 ledger·v2 복구 기록·v3 복구 기록의 연결(대상·세션·job·원문·hash·형식)이 맞지 않거나, 독립 리뷰 계약(역할·리뷰어·출처)과 다르거나, 원본·v2 복구 기록에 게시 요청 기록이 있거나 불명확합니다. 유효한 독립 리뷰로 쓰지 않으며 관리자 초안·확인 문구를 만들지 않습니다. 기존 파일은 수정하지 않았습니다.',
    'review-attention-comment-invalid': '지정한 댓글이 이 PR의 관리자 검토 초안이 아니거나, 관리자 판단 영역 밖의 근거(marker·대상 SHA·지적·검사·job 기록·원문 사본)가 현재 ledger·job 로그로 다시 만든 초안과 다릅니다. 저장된 초안 파일은 근거로 쓰지 않습니다. 초안을 다시 만들고 판단 영역만 작성해 게시하세요.',
    'review-attention-comment-edited': '지정한 댓글은 게시 후 수정됐습니다. 수정된 댓글로 확인 문구를 만들지 않습니다. 판단 영역을 고친 초안을 새 댓글로 게시하세요.',
    'review-attention-draft-outdated': '이전 형식(v1) 초안입니다. 리뷰 원문을 그대로 포함할 수 있어 확인에 쓰지 않습니다. 기존 파일은 그대로 두고 npm run review:attention으로 새 형식 초안을 만들어 게시하세요.',
    'review-attention-judgement-invalid': '관리자 판단 영역이 규칙에 맞지 않습니다. marker는 각각 한 번, 시작이 먼저, 각자 한 줄이어야 하고, 영역에는 일반 문장, 간단한 목록과 할 일 상자, 같은 줄 안의 굵게·기울임·취소선·인라인 코드, https://github.com/ 주소만 쓸 수 있습니다.',
    'review-attention-comment-too-large': '관리자 판단 영역을 포함한 보고서 전체가 GitHub 댓글 상한(65,536바이트, UTF-8 기준)을 넘습니다. 판단 영역을 줄이세요(영역 상한 12,000바이트). 원문·지적은 잘라서 맞추지 않습니다.',
    'review-attention-draft-unreadable': '검사할 초안 파일을 읽지 못했습니다. 경로를 확인하세요. 파일 내용은 출력하지 않습니다.',
    'review-attention-privacy': '게시 자료에서 개인정보·인증값 형식이 발견되어 게시 가능한 자료로 만들거나 확인하지 않았습니다. 원본 ledger는 그대로입니다. 발견한 값은 출력하지 않습니다. 인증값이면 원문을 게시하지 말고 사람이 먼저 확인하세요.',
    'review-attention-not-admin': '지정한 댓글은 관리자(admin/maintain) 사용자가 직접 게시한 것이 아닙니다. 봇·다른 사용자의 댓글로 확인 문구를 만들지 않습니다.',
    'review-attention-bot-report': '같은 대상의 봇 보고서가 이미 있습니다. 관리자 초안과 섞지 말고 기존 봇 보고서·영수증을 확인하세요.',
    'review-attention-blocking-findings': '미해결 critical/high/medium 지적 또는 변경 요청 리뷰가 있어 통과 확인 문구를 만들지 않습니다. 수정 후 새 HEAD를 리뷰하세요.',
    'review-attention-ci': '현재 HEAD의 필수 CI가 성공하지 않았거나 workflow 출처를 확인할 수 없어 확인 문구를 만들지 않습니다.',
    'review-attention-gate-mismatch': '준비한 확인 내용이 기존 게이트 조건을 만족하지 않아 출력하지 않습니다. 관리자가 직접 확인하세요.',
    'review-attention-draft-too-large': '명령 목록을 생략해도 초안이 GitHub 댓글 상한(65,536바이트)에서 관리자 판단 영역(12,000바이트)을 뺀 크기에 맞지 않습니다. 원문·지적은 잘라서 맞추지 않습니다. 원본 ledger는 그대로이며 수동 리뷰 보고 절차를 사용하세요.',
    'review-attention-file-conflict': '같은 이름의 다른 자료 파일이 있어 덮어쓰지 않았습니다. 파일을 확인하세요.',
  };
  if (error?.privacy && Object.hasOwn(messages, error.code)) return `${messages[error.code]} (검출 종류: ${privacySummary(error.privacy)})`;
  if (error?.code === 'review-attention-judgement-invalid' && Object.hasOwn(judgementProblemText, error.judgement)) {
    return `${messages[error.code]} (위반: ${judgementProblemText[error.judgement]})`;
  }
  return Object.hasOwn(messages, error?.code) ? messages[error.code]
    : '관리자 검토 자료 준비 중단. 대상·ledger·댓글·CI를 확인하세요. 게시·승인·모델 호출·자동 재시도는 하지 않습니다. 원시 오류는 출력하지 않습니다.';
}

export async function runAttentionCli({ argv, gh, git, files = nodeFiles, out = console.log, err = console.error, homeDir = homedir(), hostname = osHostname(),
  cwd = process.cwd() }) {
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
    // 이 기기의 홈·계정·호스트 이름은 최종 검사(차단)에만 쓴다. 게시용 비식별화 결과는 기기와 무관하다.
    const local = localIdentifiers({ homeDir, hostname });
    // 화면 출력은 두 가지로 나눈다(Issue #49 후속).
    // - 진단 자료(공유될 수 있음): 리뷰어 글에서 나온 값(검사 이름·unknown 발췌·명령)의 경로·이메일·계정·인증값을 가린다. 원문에 개인 키
    //   표시가 있으면 발췌에 남은 키 본문처럼 보이는 글도 가린다.
    // - 로컬 실행 안내(파일 경로·명령): 저장소 루트 아래면 상대 경로로 쓴다. 절대 경로가 필요하면 localOnly 공유 금지 표시를 붙인다.
    const diagnostics = value => maskDeep(value, { context: [ledger.result.report], local });
    const show = path => localPathView(resolve(cwd, path), cwd);
    const marked = (value, views) => views.every(view => view.shareable) ? value : { ...value, localOnly: localOnlyNotice };
    if (options.checkDraft) {
      // 게시 전 검사: 관리자가 작성한 초안 파일 전체를 --confirm과 같은 기준으로 검사한다. GitHub에 쓰지 않고 파일 내용도 출력하지 않는다.
      const draftView = show(options.checkDraft);
      let text;
      try { text = files.read(resolve(cwd, options.checkDraft)); } catch { throw Object.assign(new Error('초안 파일 읽기 실패'), { code: 'review-attention-draft-unreadable' }); }
      const body = normalizeNewlines(text);
      const checked = verifyAdminReport({ body, target, description, ledger, jobLog, blockers, local });
      const pr = `${target.number} --repo ${target.repository}`;
      out(JSON.stringify(marked({ state: 'draft-postable', draftPath: draftView.path, reportHash: reportHash(body), bytes: checked.bytes, maxBytes: maxCommentBytes,
        judgementBytes: checked.judgementBytes, maxJudgementBytes,
        nextSteps: [`관리자가 직접 게시합니다(이 파일을 그대로): gh pr comment ${pr} --body-file "${draftView.path}"`,
          `게시한 댓글 URL로 확인 문구를 준비합니다(게시 후 댓글을 수정하지 마세요): npm run review:attention -- ${target.repository} ${target.number} --confirm <댓글 URL>`],
        published: false, approved: false }, [draftView]), null, 2));
      return 0;
    }
    if (options.confirm === null) {
      const draft = buildAttentionDraft({ target, risk: description.risk, implementedBy: description.meta['implemented-by'], result: ledger.result,
        blockers, ledger, jobLog, local });
      const draftPath = paths.draft(draft.sha256);
      writeNewOrSame(files, draftPath, draft.body);
      const draftView = show(draftPath);
      // codeFindings·reviewerCheckFailures는 wrapper 출력·초안·확인 문구와 같은 유효 판정이다. 기록별 값은 interpretation에 따로 둔다.
      out(JSON.stringify(marked({ state: 'admin-draft-ready', draftPath: draftView.path, ...diagnostics({ draftSha256: draft.sha256, draftKey: draft.key,
        blockedState: draft.state, blockers, codeFindings: ledger.interpretation.effectiveFindings, reviewerCheckFailures: ledger.interpretation.failedChecks,
        interpretation: interpretationSummary(ledger.interpretation), jobLog: jobLogSummary(jobLog, homeDir), redaction: draft.redaction }),
        nextSteps: adminNextSteps({ target, draftPath: draftView.path }), published: false, approved: false }, [draftView]), null, 2));
      return 0;
    }
    const prepared = await prepareAttentionConfirmation({ github, packet, state, ledger, jobLog, blockers, commentRef: options.confirm, local });
    const content = `${prepared.text}\n`;
    const confirmationView = show(paths.confirmation(sha256(content)));
    writeNewOrSame(files, paths.confirmation(sha256(content)), content);
    out(JSON.stringify(marked({ ...prepared, confirmationPath: confirmationView.path,
      nextSteps: prepared.existingConfirmationId
        ? [`같은 내용의 관리자 확인 댓글(${prepared.existingConfirmationId})이 이미 있습니다. 다시 게시하지 마세요.`]
        : [`관리자가 내용을 확인한 뒤 직접 게시합니다: gh pr comment ${target.number} --repo ${target.repository} --body-file "${confirmationView.path}"`,
          'High 위험도는 /merge-approve <head SHA> <fingerprint>도 관리자가 직접 작성합니다.'] }, [confirmationView]), null, 2));
    return 0;
  } catch (error) {
    err(attentionFailureMessage(error));
    return 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const command = name => args => execFileSync(name, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  process.exitCode = await runAttentionCli({ argv: process.argv.slice(2), gh: command('gh'), git: command('git') });
}
