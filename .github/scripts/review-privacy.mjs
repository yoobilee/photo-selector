// 리뷰 게시 자료의 개인정보 보호(Issue #49). React·DOM·Node 실행 환경에 의존하지 않는 순수 함수다.
//
// - redactForPosting: 게시용 비식별화. 결과는 입력 글과 아래 규칙(redactionRules)만으로 정해진다. 실행 기기의 홈·계정·호스트 이름을
//   쓰지 않으므로 어느 기기에서 다시 계산해도 같은 결과가 나온다(관리자 보고서 확인 단계가 원문에서 같은 사본을 다시 만든다).
//   경로는 계정 이름까지를 `~`로 바꾸고 그 뒤의 위치(폴더·파일·줄 번호)는 남긴다. 이메일·계정 식별자는 자리 표시로 바꾼다.
//   글 전체를 디코딩하지 않는다. 알려진 인코딩 표기(JSON 이스케이프·URL 인코딩·전각·HTML 엔티티)의 구분자를 직접 찾는다.
// - 계정 이름은 글자를 열거하지 않고 다음 경로 구분자(또는 이름에 쓸 수 없는 글자)까지 폴더 이름 전체를 읽는다(accountExtent).
//   끝을 확정할 수 없으면(공백 뒤 낱말이 이어지고 구분자가 없음) 이름 일부만 가리지 않고 같은 줄에 이어지는 낱말까지
//   `~<account-withheld>`로 가린다(ambiguous-account). 문장 일부가 사라질 수 있지만 계정 이름 조각이 남지 않는다.
// - 인증값·비밀값은 바꾸지 않는다. 발견되면 외부 전송을 막는다(privacyFindings → 차단). 원문에 인증값이 있다는 것 자체가 사람이 볼 사고다.
// - privacyFindings: 게시 직전 최종 검사. 비식별화 규칙과 같은 형식 + 인증값 형식 + (선택) 이 기기의 홈 경로·계정·호스트 이름을 찾는다.
//   원문 그대로의 글과, 알려진 인코딩(JSON \u 이스케이프·HTML 엔티티·URL 인코딩·유니코드 호환 문자)을 한 겹씩 최대 maxDecodeRounds번 푼
//   탐지용 사본을 함께 본다. 탐지용 사본은 검사에만 쓰고 게시용 글을 바꾸지 않는다. 상한까지 풀어도 계속 바뀌는 글은 확인할 수 없어 차단한다.
//   결과는 종류별 개수만 돌려주며, 발견한 값 자체는 어디에도 돌려주거나 출력하지 않는다.
// - 알려진 형식만 찾는다. 형식 밖의 개인정보(Users 밖 프로필 폴더, 다른 기기의 임의 DOMAIN\user, 구분자 없는 ~계정, 문장 속 이름 등)는
//   형식만으로 탐지하지 못한다. 이 기기의 홈·계정·호스트 이름은 localIdentifiers로 따로 찾아 차단한다.

export const redactionRules = 'photo-selector-redaction:v2';

// 경로 구분자 표기: `\\`(JSON 이스케이프), `\/`, JSON 유니코드 이스케이프 `\u005c`·`\u002f`, `\`, `/`, URL 인코딩 `%5C`·`%2F`,
// 이중 URL 인코딩 `%255C`·`%252F`, 전각 `＼`·`／`, HTML 엔티티 `&#92;`·`&#x5c;`·`&bsol;`·`&#47;`·`&#x2f;`·`&sol;`.
// 구분자 한 개(토큰)는 모호하지 않게 읽는다: 같은 글을 토큰 여러 개로 나누는 방법이 하나뿐이다(a5ff2e8 재리뷰 지적).
// 이전에는 `\\`(JSON 이스케이프 역슬래시)·`\/`를 한 토큰으로도, `\` 두 개·`\`+`/`로도 읽을 수 있어 `${sep}+`가 실패할 때 나누는 방법을
// 모두 시도했다(역슬래시 n개에 지수 시간). 이제 `\`·`/`는 한 글자씩만 토큰이고, `\\`·`\/`는 `${sep}+`(또는 sepRun)가 두 토큰으로 읽는다.
// `\` 뒤의 `u005c`·`u002f`는 함께 읽는다(그 뒤에 이어질 토큰은 `u`로 시작하지 않으므로 다른 분할이 없다). 나머지 표기는 첫 글자부터 서로 다르다.
const sep = String.raw`(?:\\(?:u005[Cc]|u002[Ff])?|\/|%25(?:5[Cc]|2[Ff])|%5[Cc]|%2[Ff]|\uFF3C|\uFF0F|&#(?:92|47);|&#[xX](?:5[Cc]|2[Ff]);|&(?:bsol|sol);)`;
const colon = String.raw`(?::|%253[Aa]|%3[Aa]|\\u003[Aa]|\uFF1A|&#58;|&#[xX]3[Aa];|&colon;)`;

// ---- 계정 이름 경계(PR #50 재검토 지적 이후) ----------------------------------------------------------------------------
// 계정 이름에 들어갈 수 있는 글자를 열거하지 않는다(열거에서 빠진 글자에서 이름이 잘려 일부가 남았다). 앞부분(`C:\Users\` 등)은
// 정규식으로 찾고, 그 뒤의 계정 폴더 이름 전체를 아래 스캐너로 읽는다.
// - 이름은 다음 경로 구분자(인코딩 표기 포함)까지 이어진다. 공백·줄바꿈 또는 Windows 폴더 이름에 쓸 수 없는 글자(제어 문자, : * ? " < > |,
//   인코딩된 콜론)에서도 끝난다. POSIX 홈 이름에도 `:`는 쓸 수 없다(passwd 구분자).
// - JSON 유니코드 이스케이프(`\u0027` 등, 구분자 `\u005c`·`\u002f` 제외)는 이름의 한 글자로 읽는다. `%XX`·HTML 엔티티도 이름 일부로 읽는다.
// - Windows 이름에는 공백이 들어갈 수 있으므로, 같은 줄에서 공백 뒤 낱말이 이어지면 계속 읽는다(다른 경로의 드라이브·file URI·URL·
//   도메인 계정 머리·`~`에서 멈춤). 이어 읽은 낱말 뒤에 경로 구분자나 이름에 쓸 수 없는 글자가 오면 거기까지가 계정이다. 그렇지 않으면
//   이름의 끝을 알 수 없으므로 이어 읽은 낱말 전체를 `~<account-withheld>`로 가린다(ambiguous-account). 문장 일부가 사라질 수 있다.
// - POSIX 홈(`/home/<이름>`, `~<이름>/`)은 공백 없는 한 덩어리이고, Windows에서 금지된 * ? " < > |도 이름으로 읽는다(`:`와 제어 문자에서 끝).
// - 구분자가 바로 뒤따르지 않는 끝에서만, 끝의 닫는 문장 부호(` ' " ) ] } > . , ; : ! ? * _ |)를 이름 밖으로 남긴다(따옴표·코드 표기·문장 끝 보존).
//   글자·숫자는 남기지 않으므로 이름이 이 부호로 끝나도 이름의 글자 조각은 남지 않는다.
const sepAt = new RegExp(sep, 'y');
const colonAt = new RegExp(colon, 'y');
const escapedNameChar = /\\u(?!005[Cc]|002[Ff])[0-9A-Fa-f]{4}/y;
const impossibleInName = /[\x00-\x1F\x7F:*?"<>|]/;
// POSIX 홈(`/home/<이름>`, `~<이름>/`) 폴더 이름에는 `/`와 NUL 말고 다 쓸 수 있다(`:`는 passwd 구분자라 홈 경로에 없음).
const impossibleInPosixName = /[\x00-\x1F\x7F:]/;
const inlineSpace = /[^\S\r\n\u2028\u2029]/;
const trailingCloser = /[`'")\]}>.,;:!?*_|]/;
// 기본 이름 PC·Azure AD·Microsoft 계정의 도메인 머리.
const domainName = String.raw`(?:(?:DESKTOP|LAPTOP|WIN|PC)(?:-|\\u002[Dd]|%(?:25)?2[Dd])[A-Za-z0-9]{3,15}|AzureAD|MicrosoftAccount)`;
// 공백 뒤에서 계정 이름을 이어 읽지 않는 낱말: 다른 경로의 드라이브(`C:`)·file URI·URL·도메인 계정 머리·`~`(뒤 경로의 머리를 앞 계정에
// 붙여 가리면 뒤 계정 이름이 남는다). 앞에 여는 따옴표·코드 표기·괄호·강조 표시가 붙어도 같다(`` `C:\Users\…` ``).
const continuationStop = new RegExp(String.raw`[\x60'"(\[{*_]*(?:[A-Za-z]${colon}|file${colon}|[A-Za-z][A-Za-z0-9+.\-]*:\/\/|${domainName}(?![A-Za-z0-9])|~)`, 'iy');
const matchLength = (pattern, text, at) => {
  pattern.lastIndex = at;
  const found = pattern.exec(text);
  return found ? found[0].length : 0;
};
const isBoundary = (text, at, impossible) => at >= text.length || matchLength(sepAt, text, at) > 0 || matchLength(colonAt, text, at) > 0
  || /\s/.test(text[at]) || impossible.test(text[at]);
// 공백 없는 한 덩어리의 끝.
function nameRunEnd(text, at, impossible = impossibleInName) {
  let index = at;
  while (index < text.length) {
    const escaped = matchLength(escapedNameChar, text, index);
    if (escaped) { index += escaped; continue; }
    if (isBoundary(text, index, impossible)) break;
    index++;
  }
  return index;
}
// 계정 폴더 이름의 범위. spaces: 공백 뒤 낱말을 이어 읽을지(Windows·macOS). posix: POSIX 홈 이름 규칙(공백 없음, Windows 금지 글자도 이름).
// requireSeparator: 바로 뒤에 경로 구분자가 있어야 계정으로 본다(`~계정/…`). 계정이 없으면 null.
function accountExtent(text, at, { spaces = true, posix = false, requireSeparator = false, requireLetter = false } = {}) {
  const impossible = posix ? impossibleInPosixName : impossibleInName;
  let end = nameRunEnd(text, at, impossible);
  if (end === at) return null;
  let words = 1;
  while (spaces) {
    let gap = end;
    while (gap < text.length && inlineSpace.test(text[gap])) gap++;
    if (gap === end || gap >= text.length || matchLength(continuationStop, text, gap)) break;
    const next = nameRunEnd(text, gap, impossible);
    if (next === gap) break;
    end = next;
    words++;
  }
  const atSeparator = matchLength(sepAt, text, end) > 0;
  if (requireSeparator && (!atSeparator || words > 1)) return null;
  // 이름에 쓸 수 없는 글자(공백·줄바꿈 제외)에서 끝났으면 이름의 끝이 확정된다. 줄바꿈은 줄 안의 경계를 알려 주지 않는다.
  const closed = !atSeparator && end < text.length && !/\s/.test(text[end])
    && (impossible.test(text[end]) || matchLength(colonAt, text, end) > 0);
  let cut = end;
  if (!atSeparator) while (cut > at && trailingCloser.test(text[cut - 1])) cut--;
  if (cut === at) return null;
  const name = text.slice(at, cut);
  if (requireLetter && (/^\d/.test(name) || !/\p{L}/u.test(name))) return null;
  return { end: cut, ambiguous: words > 1 && !atSeparator && !closed };
}

const usersRoot = '(?:Users|Documents and Settings)';
// file URI(file:///C:/…, file://localhost/…)와 Windows 긴 경로 접두(\\?\, \\.\, JSON 이스케이프 포함).
// 앞부분 표기도 구분자·콜론과 같은 인코딩(JSON \u·URL·이중 URL·전각·HTML 엔티티)을 받는다(76f35d6 재검토 후속 조합 검사).
// UNC 시작은 같은 구분자 두 개다(`\\`, `//`, `%5C%5C`, `\u005c\u005c` …).
const twoSeparators = String.raw`(?:\\\\\\\\|\\\\|\/\/|(?:\\u005[Cc]){2}|(?:\\u002[Ff]){2}|(?:%(?:25)?5[Cc]){2}|(?:%(?:25)?2[Ff]){2}|\uFF3C{2}|\uFF0F{2}`
  + String.raw`|(?:&#92;|&#[xX]5[Cc];|&bsol;){2}|(?:&#47;|&#[xX]2[Ff];|&sol;){2})`;
// `//`(구분자 2개), JSON 이스케이프 `\/\/`(4개). 3·4개는 `file:///`처럼 호스트가 빈 경우도 받는다(반복 횟수가 고정이라 역추적이 늘지 않음).
const fileScheme = String.raw`file${colon}(?:${sep}{2,4}[A-Za-z0-9.\-]*)?`;
const fileUri = String.raw`(?:${fileScheme}${sep}*)`;
// 끝 구분자는 JSON 이스케이프(`\\`)면 토큰 2개라 1~2개를 받는다.
const longPrefix = String.raw`(?:${twoSeparators}(?:[?.]|%(?:25)?3[Ff]|%(?:25)?2[Ee]|\\u003[Ff]|\\u002[Ee]|\uFF1F|&#63;|&#46;)${sep}{1,2})`;
// POSIX 경로 시작: 단어·경로 문자 뒤(src/home/… 같은 상대 경로)가 아니어야 한다. JSON 이스케이프 줄바꿈(\n·\t·\r) 뒤는 허용한다.
// 구분자 표기(전각·HTML 엔티티 포함) 바로 뒤도 아니어야 한다. 구분자가 길게 이어진 글에서 위치마다 다시 시작하면 제곱 시간이 된다.
const start = String.raw`(?:(?<![A-Za-z0-9_.~\-\\\/%])(?<!${sep})|(?<=\\[ntr]))`;
// 드라이브 문자는 다른 글자 바로 뒤가 아니어야 한다(file:///Users/…의 `e:` 오인 방지). JSON 이스케이프 줄바꿈 뒤와, 인코딩된 구분자·콜론
// (`%5C`, `%2F`, `%3A`, `\u005c` …, 끝 글자가 영문자) 바로 뒤는 허용한다.
const afterEncodedSeparator = String.raw`(?<=%(?:25)?(?:5[Cc]|2[Ff]|3[Aa])|\\u00(?:5[Cc]|2[Ff]|3[Aa]))`;
const driveStart = String.raw`(?:(?<![A-Za-z])|(?<=\\[ntr])|${afterEncodedSeparator})[A-Za-z]${colon}`;
const pathEnd = String.raw`(?=${sep}|[\s"'\x60)\]>,;:.]|$)`;
// UNC 호스트·공유·배포판 이름 한 칸.
const segment = String.raw`[^\s"'\x60\/\\%&\uFF3C\uFF0F]+`;
const uncStart = twoSeparators;
const wslHost = String.raw`wsl(?:\$|%(?:25)?24|\\u0024|&#36;|&dollar;|(?:\.|%(?:25)?2[Ee]|\\u002[Ee]|&#46;|&period;)localhost)`;
const domainPrefix = String.raw`${start}${domainName}(?:\\\\|\\u005[Cc]|\\|%(?:25)?5[Cc]|\uFF3C|&#92;|&#[xX]5[Cc];|&bsol;)`;

const rule = (kind, source, replacement, flags = 'gi') => ({ kind, pattern: new RegExp(source, flags), replacement });
// 앞부분 정규식 + 계정 폴더 스캐너 규칙. 끝이 확정되는 계정은 clear, 확정할 수 없는 계정은 ambiguous로 바꾸고 ambiguous-account로 센다.
const accountRule = (kind, prefix, { clear = '~', ambiguous = '~<account-withheld>', ...options } = {}) =>
  ({ kind, pattern: new RegExp(prefix, 'gi'), account: { clear, ambiguous, options } });
const windowsHome = (kind, prefix) => [accountRule(kind, prefix)];
const personalRules = [
  // WSL UNC: \\wsl$\<배포판>\home\<계정>, \\wsl.localhost\…, //wsl.localhost/…, 그 아래 /root·/mnt/<드라이브>/Users/<계정>.
  // Linux 계정 이름에는 공백이 없으므로 home 아래는 공백 없는 한 덩어리다(그 안의 문장 부호·유니코드는 모두 이름으로 읽음).
  accountRule('wsl-path', String.raw`${start}${uncStart}${wslHost}${sep}+${segment}${sep}+home${sep}+`, { spaces: false, posix: true }),
  ...windowsHome('wsl-path', String.raw`${start}${uncStart}${wslHost}${sep}+${segment}${sep}+mnt${sep}+[a-z]${sep}+${usersRoot}${sep}+`),
  rule('wsl-path', String.raw`${start}${uncStart}${wslHost}${sep}+${segment}${sep}+root${pathEnd}`, '~'),
  // Windows 드라이브 사용자 경로: C:\Users\<계정>, C:/Users/<계정>, 혼합·대소문자, JSON 이스케이프, file URI, \\?\ 접두, 인코딩 표기.
  ...windowsHome('user-path', String.raw`(?:${fileUri}|${longPrefix})?${driveStart}${sep}+${usersRoot}${sep}+`),
  // 일반 UNC 공유 아래 사용자 폴더: \\<호스트>\<공유>\Users\<계정>(공유 3단계까지). 호스트·공유 이름도 함께 가린다. URL(https://)은 제외한다.
  ...windowsHome('unc-path', String.raw`(?<![A-Za-z0-9_.~\-\\\/%:])(?<!${sep})${uncStart}(?!${wslHost})${segment}(?:${sep}+${segment}){0,3}?${sep}+${usersRoot}${sep}+`),
  // WSL 마운트 /mnt/c/Users/<계정>.
  // file URI 뒤에는 구분자 반복을 한 번만 둔다(`${sep}*${sep}+`처럼 이어 두면 나누는 위치마다 다시 시도해 제곱 시간).
  ...windowsHome('wsl-path', String.raw`${start}(?:${fileScheme})?${sep}+mnt${sep}+[a-z]${sep}+${usersRoot}${sep}+`),
  // Git Bash·Cygwin 드라이브 /c/Users/<계정>, /cygdrive/c/Users/<계정>, macOS 다른 볼륨 /Volumes/<볼륨>/Users/<계정>.
  ...windowsHome('user-path', String.raw`${start}(?:${sep}+cygdrive)?${sep}+[a-z]${sep}+${usersRoot}${sep}+`),
  // 볼륨 이름 칸은 `/`·`\` 밖의 구분자 표기(`%5C`·전각·엔티티)도 받아 앞뒤 `${sep}+`와 겹친다. 앞뒤 구분자 열은 한 번에 끝까지 읽고
  // 돌려주지 않는다(전방 탐색 캡처 + 역참조). 겹치는 반복을 나누는 방법마다 다시 시도하던 제곱 시간을 막는다(a5ff2e8 재리뷰 후속 점검).
  // 구분자 표기만으로 된 볼륨 이름(`/Volumes/＼/Users/…`)은 구분자 열에 함께 읽히므로, 볼륨 이름이 없어도(구분자 열 바로 뒤 Users) 계정을 가린다.
  ...windowsHome('user-path', String.raw`${start}${sep}+Volumes(?=((?:${sep})+))\1(?:[^\n\r"'\x60\/\\]{1,64}?(?=((?:${sep})+))\2)?${usersRoot}${sep}+`),
  // 드라이브 없는 /Users/<계정>(macOS·Windows 루트 기준 경로). 공백 있는 Windows 이름일 수 있어 같은 규칙을 쓴다.
  ...windowsHome('user-path', String.raw`${start}(?:${fileScheme})?${sep}+Users${sep}+`),
  // POSIX 홈: /home/<계정>, /var/home/<계정>, /export/home/<계정>, /usr/home/<계정>, /root. file URI 포함. 계정 이름은 공백 없는 한 덩어리다.
  accountRule('user-path', String.raw`${start}(?:${fileScheme})?${sep}+(?:(?:var|export|usr)${sep}+)?home${sep}+`, { spaces: false, posix: true }),
  rule('user-path', String.raw`${start}(?:${fileScheme})?${sep}+root${pathEnd}`, '~'),
  // 셸의 다른 사용자 홈 표기: ~<계정>/… (뒤에 경로 구분자가 올 때만. 구분자 없는 `~이름`은 근사값 표기와 구분할 수 없음).
  // 이름은 숫자로 시작하지 않고 글자를 하나 이상 포함해야 한다(`~200ms/frame` 같은 근사값 표기 제외).
  accountRule('user-path', String.raw`(?<![A-Za-z0-9_.~\-\\\/%])~(?=[^\d\s~<])`, { spaces: false, posix: true, requireSeparator: true, requireLetter: true }),
  // 기본 이름 PC·Azure AD·Microsoft 계정의 DOMAIN\user. 임의의 도메인 이름은 형식만으로 구분할 수 없다(남은 한계).
  accountRule('domain-account', domainPrefix, { clear: '<domain-account>', ambiguous: '<domain-account>' }),
  // 이메일. SSH Git 주소(git@github.com:owner/repo, ssh://git@host/…)의 서비스 계정 `git`은 개인 이메일이 아니므로 남긴다.
  // 그 밖의 `이름@호스트`는 이메일로 본다(`git@회사.com: 문장`처럼 콜론 뒤가 공백이면 이메일).
  rule('email', String.raw`(?:(?<![A-Za-z0-9._%+\-])|(?<=\\[ntr]))(?!git(?:@|%40)[A-Za-z0-9.\-]+\.[A-Za-z]{2,}(?::(?![\s\/])|\/))`
    + String.raw`[A-Za-z0-9._%+\-]+(?:@|%40)[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9\-])`, '<email>'),
  // 계정 식별자: user_id·account_id·org_id 등의 값(숫자를 포함한 4자 이상), OpenAI 형식 user-/org-/acct-/proj- 식별자.
  // 키와 값 사이의 공백·따옴표는 한 가지로만 읽는다(`\s*["']?\s*`는 따옴표가 없으면 공백을 두 `\s*`로 나누는 방법마다 다시 시도해 제곱 시간).
  rule('account-id', String.raw`\b((?:creator_)?(?:user|account|org|organization)_?id)(\s*(?:["']\s*)?[:=]\s*["']?)(?=[A-Za-z_\-]*\d)[A-Za-z0-9_\-]{4,}`,
    (_match, key, middle) => `${key}${middle}<account-id>`),
  rule('account-id', String.raw`\b(?:user|org|acct|proj)-[A-Za-z0-9]{20,}\b`, '<account-id>'),
];

// 인증값·비밀값. 비식별화하지 않고 차단한다. 개인 키는 머리(BEGIN)·끝(END) 줄과 PuTTY 키 파일 머리를 찾는다.
const privateKeyMark = String.raw`-----(?:BEGIN|END) (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-\d+:`;
const privateKeyMarks = new RegExp(privateKeyMark, 'g');
// 같은 종류의 BEGIN~END 블록(여러 줄, CRLF·LF, JSON 이스케이프 줄바꿈 포함)을 찾는다. 한 블록은 최대 32,768자다.
// 정규식 역추적 대신 표시 목록을 한 번 훑는다(BEGIN이 많아도 글 길이에 비례). blocks는 [시작, 끝) 범위, dangling은 블록 밖에 남은
// 표시(begin·end)의 순서다. PuTTY 키 파일 머리는 끝 표시가 없어 항상 dangling이다.
const keyMarkParts = /-----(BEGIN|END) ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----|PuTTY-User-Key-File-\d+:/g;
const maxKeyBlockChars = 32_768;
function scanPrivateKeys(text) {
  const marks = [...String(text).matchAll(keyMarkParts)].map(match => ({ at: match.index, end: match.index + match[0].length,
    kind: match[1] === 'END' ? 'end' : 'begin', label: match[2] ?? null }));
  const blocks = [];
  const dangling = [];
  for (let index = 0; index < marks.length; index++) {
    const mark = marks[index];
    let close = -1;
    if (mark.kind === 'begin' && mark.label) {
      for (let next = index + 1; next < marks.length && marks[next].at - mark.end <= maxKeyBlockChars; next++) {
        if (marks[next].kind === 'end' && marks[next].label === mark.label) { close = next; break; }
      }
    }
    if (close < 0) { dangling.push(mark.kind); continue; }
    blocks.push([mark.at, marks[close].end]);
    index = close;
  }
  return { blocks, dangling };
}
const replaceKeyBlocks = (text, blocks, replacement) => {
  let value = '';
  let from = 0;
  for (const [at, end] of blocks) { value += text.slice(from, at) + replacement; from = end; }
  return value + text.slice(from);
};
// Basic 인증값(cdb3250 리뷰 High). 헤더 이름·값의 표현(따옴표·JSON 이스케이프 따옴표 `\"`·이스케이프 줄바꿈 `\n`·대소문자·공백·줄바꿈,
// 배열 쌍 `["Authorization","Basic …"]`)이 달라도 같은 인증값으로 찾는다. 헤더 이름 없이 값만 있어도(객체 키·값이 나뉜 경우, 다른 기록에 나뉜 경우)
// base64 모양이고 낱말이 아닌 토큰(4의 배수 길이, 숫자·`+`·`/`·`=` 또는 소문자 뒤 대문자 포함)이면 찾는다. 인증값을 디코딩하지 않는다.
// 구분 기호 반복은 서로 겹치지 않는다(공백 / 역슬래시+n·r·t / 역슬래시 0~3개+따옴표는 첫 두 글자에서 갈린다).
const anyCase = word => word.replace(/[a-z]/g, letter => `[${letter}${letter.toUpperCase()}]`);
const quoteMark = String.raw`\\{0,3}["']`;
const basicGap = String.raw`(?:\s|\\[nrt])+`;
const basicHeader = String.raw`\b${anyCase('authorization')}(?:${quoteMark}\s*[:=,]|\s*[:=])(?:\s|\\[nrt]|${quoteMark})*${anyCase('basic')}${basicGap}[A-Za-z0-9+/]{8,}={0,2}`;
const basicValue = String.raw`\b${anyCase('basic')}${basicGap}(?=[A-Za-z0-9+/]*(?:[0-9+/]|[a-z][A-Z]|=))(?:[A-Za-z0-9+/]{4}){2,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?(?![A-Za-z0-9+/=])`;
// 명시적인 인증 헤더 문맥(헤더 이름 `Authorization`·`Proxy-Authorization` 뒤 scheme): 값이 짧아도 찾는다(e1bba14 리뷰 High: `a:b`의 Basic 값 4자,
// 20자 미만 Bearer 값을 놓쳤다). 헤더 이름 없이 값만으로 추정하는 위 규칙과 일반 글 Bearer 규칙(20자 이상)의 최소 길이는 그대로 둔다.
// 값의 길이·대소문자·숫자 구성으로 제외하지 않는다(낱말처럼 보이는 값도 인증값일 수 있음). 값 글자 집합 밖의 자리 표시(`<token>`·`$TOKEN`·
// `${TOKEN}`·`{token}`·`[REDACTED]`·`***`)는 값으로 읽히지 않는다. 값 글자로 쓴 자리 표시는 명백한 것만 뺀다: `token`(대소문자 무관),
// `YOUR_TOKEN`처럼 대문자·밑줄로 `TOKEN`에 이르는 이름, `xxx`처럼 x만 3자 이상, 마침표만. 그 밖의 설명 낱말(`auth`·`access_token` 등)은 보수적으로 막는다.
// Basic은 base64 길이(4의 배수, 패딩 포함)가 맞는 값만 본다(`base64(user:pass)` 같은 설명은 길이가 맞지 않음).
const authHeaderName = String.raw`\b${anyCase('authorization')}(?:${quoteMark}\s*[:=,]|\s*[:=])(?:\s|\\[nrt]|${quoteMark})*`;
const placeholderValue = end => String.raw`(?!(?:${anyCase('token')}|(?:[A-Z][A-Z0-9]*_)*TOKEN|[xX]{3,}|\.+)(?![${end}]))`;
const basicShort = String.raw`${authHeaderName}${anyCase('basic')}${basicGap}${placeholderValue('A-Za-z0-9+/=')}(?:(?:[A-Za-z0-9+/]{4})+(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?|[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)(?![A-Za-z0-9+/=])`;
const bearerShort = String.raw`${authHeaderName}${anyCase('bearer')}${basicGap}${placeholderValue('A-Za-z0-9._~+/=-')}[A-Za-z0-9._~+/-]+=*`;
const secretRules = [
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g],
  ['api-key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}/g],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ['aws-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['private-key', privateKeyMarks],
  ['bearer-token', new RegExp(String.raw`${bearerShort}|\b${anyCase('bearer')}\s+[A-Za-z0-9._~+/-]{20,}=*`, 'g')],
  ['basic-auth', new RegExp(`${basicHeader}|${basicShort}|${basicValue}`, 'g')],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  // 경계는 URL 문법으로 정한다(621c4b7 리뷰 High: 작은따옴표를 끝으로 보아 `'`가 든 비밀번호를 놓쳤다). 작은따옴표·`!$&()*+,;=` 등은 userinfo에 쓸 수
  // 있는 글자라 끝으로 보지 않는다. 공백·`/`(authority 끝), URL에 그대로 쓸 수 없는 `"`·backtick에서 끝난다. 사용자 이름은 첫 `:`까지(그 안의 `@`
  // 포함), 비밀번호는 authority 안의 마지막 `@`까지 읽는다(브라우저 URL 해석과 같은 쪽, 비밀번호 안의 `@` 뒤가 남지 않게).
  // URL scheme은 32자까지만 본다(긴 `a.a.a…` 글에서 위치마다 끝까지 읽는 제곱 시간 방지). JSON 이스케이프 슬래시(`:\/\/`, 이중 이스케이프 포함)도
  // 받는다(cdb3250 재리뷰 후속 점검: 이스케이프 슬래시 뒤 사용자 이름·비밀번호와 이메일 모양이 아닌 호스트는 이메일 규칙에도 걸리지 않아 그대로 남았다).
  ['url-credential', /\b[a-z][a-z0-9+.-]{0,31}:(?:\\{0,3}\/){2}[^\s\/:"`\\]+:[^\s\/"`]*@/gi],
];

const countMatches = (text, pattern) => {
  pattern.lastIndex = 0;
  return [...text.matchAll(pattern)].length;
};
const addCount = (counts, kind, amount) => { if (amount) counts[kind] = (counts[kind] ?? 0) + amount; };
const mergeMax = (counts, found) => { for (const [kind, amount] of Object.entries(found)) counts[kind] = Math.max(counts[kind] ?? 0, amount); };

// 앞부분이 맞은 곳마다 계정 폴더 이름 전체의 범위를 읽어 바꾼다. 계정이 없는 앞부분(`C:\Users\` 끝 등)은 그대로 둔다.
function replaceAccounts(text, { kind, pattern, account }, counts) {
  let value = '';
  let from = 0;
  pattern.lastIndex = 0;
  for (let found = pattern.exec(text); found; found = pattern.exec(text)) {
    const extent = accountExtent(text, found.index + found[0].length, account.options);
    if (!extent) continue;
    value += text.slice(from, found.index) + (extent.ambiguous ? account.ambiguous : account.clear);
    addCount(counts, extent.ambiguous ? 'ambiguous-account' : kind, 1);
    from = extent.end;
    pattern.lastIndex = extent.end;
  }
  return value + text.slice(from);
}

// 게시용 비식별화. 같은 입력은 항상 같은 결과이며, 결과를 다시 넣어도 바뀌지 않는다(멱등).
export function redactForPosting(text) {
  let value = String(text);
  const counts = {};
  for (const item of personalRules) {
    if (item.account) { value = replaceAccounts(value, item, counts); continue; }
    const { kind, pattern, replacement } = item;
    value = value.replace(pattern, (...args) => {
      addCount(counts, kind, 1);
      return typeof replacement === 'function' ? replacement(...args) : replacement;
    });
  }
  return { text: value, counts, rules: redactionRules };
}

// 탐지용 사본. 알려진 인코딩을 한 번에 한 겹씩 푼다(JSON·JS 짧은 이스케이프 `\n`·`\r`·`\t`·`\"`·`\'`·`\/`·`\\`, JSON \uXXXX, HTML 숫자·일부 이름 엔티티,
// URL %XX, 유니코드 NFKC 정규화). 짧은 이스케이프를 여기서 풀어 모든 규칙이 실제 공백·따옴표·슬래시와 같은 글을 본다(621c4b7 리뷰 High: 규칙마다
// 이스케이프 표현을 따로 받다가 Bearer의 `\t`·`\n`을 놓쳤다). 원문에서 가릴 수 없고 사본에서만 찾은 인증값은 진단 출력에서 글 전체를 생략한다.
// 최대 maxDecodeRounds번까지만 풀고, 그래도 계속 바뀌면 exceeded로 알린다(검사 쪽에서 `encoding-depth`로 차단). 게시용 글에는 쓰지 않는다.
export const maxDecodeRounds = 3;
const namedEntities = new Map(Object.entries({ bsol: '\\', sol: '/', colon: ':', commat: '@', period: '.', lowbar: '_', amp: '&', lt: '<', gt: '>',
  quot: '"', apos: "'", tilde: '~', lpar: '(', rpar: ')', num: '#', percnt: '%', verbar: '|', hyphen: '-', dash: '-', nbsp: ' ' }));
const fromCode = (value, fallback) => Number.isInteger(value) && value >= 0 && value <= 0x10FFFF ? String.fromCodePoint(value) : fallback;
const shortEscapes = { n: '\n', r: '\r', t: '\t' };
function decodeOnce(text) {
  return text
    .replace(/\\(["'\/\\nrt])/g, (_match, letter) => shortEscapes[letter] ?? letter)
    .replace(/\\u([0-9A-Fa-f]{4})/g, (_match, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d{1,7});/g, (match, digits) => fromCode(Number(digits), match))
    .replace(/&#[xX]([0-9A-Fa-f]{1,6});/g, (match, hex) => fromCode(parseInt(hex, 16), match))
    .replace(/&([A-Za-z]+);/g, (match, name) => namedEntities.get(name.toLowerCase()) ?? match)
    .replace(/%([0-9A-Fa-f]{2})/g, (_match, hex) => String.fromCharCode(parseInt(hex, 16)))
    .normalize('NFKC');
}
export function detectionViews(text) {
  const views = [String(text)];
  for (let round = 0; round < maxDecodeRounds; round++) {
    const next = decodeOnce(views.at(-1));
    if (next === views.at(-1)) return { views, exceeded: false };
    views.push(next);
  }
  return { views, exceeded: decodeOnce(views.at(-1)) !== views.at(-1) };
}

// 이 기기의 홈 경로·계정·호스트 이름. 검사(차단)에만 쓰고 비식별화 결과에는 쓰지 않는다.
// 계정·호스트 이름은 4자 이상이고 흔한 이름이 아닐 때만 낱말 단위로 찾는다(흔한 낱말 오탐 방지).
// 공백·문장 부호로 나뉜 계정(`John Smith`, `O''Brien`, `ab+Smith`)은 조각마다도 찾는다(이름 조각만 남아도 차단). 로그인 이름에 흔한
// 하이픈·마침표·밑줄로는 나누지 않는다(`code-reviewer`의 `reviewer` 같은 흔한 낱말 오탐 방지).
const genericNames = new Set(['user', 'users', 'admin', 'administrator', 'test', 'guest', 'owner', 'runner', 'ubuntu', 'root', 'default', 'public',
  'home', 'developer', 'codex', 'node', 'vscode', 'local', 'localhost', 'desktop', 'laptop', 'computer', 'docker', 'build', 'github', 'runneradmin']);
const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// 낱말 시작: 영숫자 뒤가 아니거나, URL 인코딩된 구분자(%5C 등) 바로 뒤다.
const wordStart = String.raw`(?:(?<![A-Za-z0-9])|(?<=%[0-9A-Fa-f]{2}))`;
const usableName = name => name.length >= 4 && !genericNames.has(name.toLowerCase());
export function localIdentifiers({ homeDir = null, hostname = null } = {}) {
  const items = [];
  if (typeof homeDir === 'string' && homeDir.length >= 3) {
    const slash = homeDir.replace(/\\/g, '/');
    for (const form of new Set([homeDir, slash, homeDir.replace(/\\/g, '\\\\'), encodeURIComponent(homeDir), encodeURIComponent(slash)])) {
      items.push(['local-home', new RegExp(escapeRegex(form), 'gi')]);
    }
    const name = homeDir.split(/[\\/]+/).filter(Boolean).at(-1) ?? '';
    for (const part of new Set([name, ...name.split(/[^\p{L}\p{N}._-]+/u)].filter(usableName))) {
      items.push(['local-account', new RegExp(`${wordStart}${escapeRegex(part)}(?![A-Za-z0-9])`, 'gi')]);
    }
  }
  if (typeof hostname === 'string' && usableName(hostname)) {
    items.push(['local-host', new RegExp(`${wordStart}${escapeRegex(hostname)}(?![A-Za-z0-9])`, 'gi')]);
  }
  return items;
}

// 개인 키 개수: 완성된 블록은 1개로, 블록 밖에 남은 머리·끝 줄은 각각 1개로 센다.
const privateKeyCount = value => {
  const { blocks, dangling } = scanPrivateKeys(value);
  return blocks.length + dangling.length;
};
const rawSecretCounts = value => {
  const counts = {};
  for (const [kind, pattern] of secretRules) addCount(counts, kind, kind === 'private-key' ? privateKeyCount(value) : countMatches(value, pattern));
  return counts;
};

// 인증값만 찾는다(원문과 탐지용 사본). 비식별화 규칙이 인증값 일부를 다른 자리 표시로 바꿀 수 있으므로(예: URL 인증 정보 안의 `@`),
// 게시 자료는 비식별화 전 원문에도 이 검사를 한다.
export function secretFindings(text) {
  const { views, exceeded } = detectionViews(text);
  const counts = {};
  for (const view of views) mergeMax(counts, rawSecretCounts(view));
  if (exceeded) counts['encoding-depth'] = 1;
  return counts;
}

// 최종 검사. 종류별 개수만 돌려준다(빈 객체면 통과). 찾은 값은 돌려주지 않는다.
export function privacyFindings(text, { local = [] } = {}) {
  const { views, exceeded } = detectionViews(text);
  const counts = {};
  for (const view of views) {
    const found = rawSecretCounts(view);
    // 개인정보 형식은 비식별화와 같은 순서로 세어 같은 글을 두 규칙이 겹쳐 세지 않게 한다(비식별화가 바꿀 개수 = 검출 개수).
    for (const [kind, amount] of Object.entries(redactForPosting(view).counts)) addCount(found, kind, amount);
    for (const [kind, pattern] of local) addCount(found, kind, countMatches(view, pattern));
    mergeMax(counts, found);
  }
  if (exceeded) counts['encoding-depth'] = 1;
  return counts;
}

// 객체 전체(키·값)와 직렬화된 JSON을 함께 검사한다. dispatch 요청처럼 실제로 보내는 바이트와 그 안의 각 문자열을 모두 본다.
// 같은 종류는 더 큰 개수를 쓴다(직렬화 이스케이프로 형식이 달라져도 놓치지 않게).
const collectStrings = (value, list = []) => {
  if (typeof value === 'string') list.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, list);
  else if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) { list.push(key); collectStrings(child, list); }
  return list;
};
export function privacyFindingsDeep(value, options = {}) {
  const counts = {};
  mergeMax(counts, privacyFindings(collectStrings(value).join('\n'), options));
  mergeMax(counts, privacyFindings(typeof value === 'string' ? value : JSON.stringify(value) ?? '', options));
  return counts;
}

export const privacyKinds = counts => Object.keys(counts).sort();
export const privacySummary = counts => privacyKinds(counts).map(kind => `${kind} ${counts[kind]}`).join(', ');

// 검사에 실패하거나 검사 자체가 예외를 내면 차단한다(fail-closed). 오류에는 종류별 개수만 담는다.
export function privacyError(counts, code = 'review-privacy-blocked') {
  return Object.assign(new Error('개인정보·인증값 검출'), { code, privacy: { ...counts } });
}
export function assertNoPrivacy(value, options = {}, code = 'review-privacy-blocked') {
  let counts;
  try { counts = typeof value === 'string' ? privacyFindings(value, options) : privacyFindingsDeep(value, options); } catch { counts = { 'check-error': 1 }; }
  if (privacyKinds(counts).length) throw privacyError(counts, code);
}

// ---- 로컬 화면 출력(진단) -----------------------------------------------------------------------------------------------
// 인증값을 먼저 가린 뒤 게시용 비식별화를 한다(진단 출력에도 발견한 값을 그대로 쓰지 않음).
// 개인 키는 BEGIN부터 같은 종류의 END까지 블록 전체를 `<secret:private-key>`로 바꾼다. END 없는 BEGIN, BEGIN 없는 END처럼 범위를 확정할 수
// 없는 조각이 남거나, 가린 뒤에도 인증값 형식(인코딩된 형식 포함)이 남으면 그 글 전체를 표시하지 않는다.
export const withheldText = kinds => `[출력 생략: 인증값 형식(${kinds.join(', ')})이 있어 이 글 전체를 표시하지 않음]`;
export const withheldPersonalText = kinds => `[출력 생략: 개인정보 형식(${kinds.join(', ')})이 있어 이 글 전체를 표시하지 않음]`;
const danglingKeyMarks = text => scanPrivateKeys(text).dangling;
// local: 이 기기의 홈·계정·호스트 이름 규칙(localIdentifiers). 최종 검사와 같은 문맥으로 다시 검사할 때만 쓰고 출력에는 넣지 않는다.
export function maskForDisplay(text, { local = [] } = {}) {
  const original = String(text);
  const keys = scanPrivateKeys(original);
  if (keys.dangling.length) return withheldText(['private-key']);
  let value = replaceKeyBlocks(original, keys.blocks, '<secret:private-key>');
  for (const [kind, pattern] of secretRules) value = value.replace(pattern, `<secret:${kind}>`);
  const left = privacyKinds(secretFindings(value));
  if (left.length) return withheldText(left);
  // 비식별화 뒤 최종 검사와 같은 검사(탐지용 사본 포함)를 한 번 더 한다. 인코딩된 이메일·경로처럼 사본에서만 보여 원문에서 위치를 특정할 수 없는
  // 개인정보가 남으면 글 전체를 생략한다(e1bba14 리뷰 Medium: 최종 검사는 막았지만 진단 출력은 그대로 보였다).
  const shown = redactForPosting(value).text;
  const personal = privacyKinds(privacyFindings(shown, { local }));
  return personal.length ? withheldPersonalText(personal) : shown;
}

// 원문(문맥)에서 찾은 인증값의 값 부분 조각(8자). 요약·축약(예: parser 발췌 197자)·분리·키/값 나눔으로 형식이 깨져 단독으로는 찾을 수 없는
// 인증값 일부가 출력에 남는지 확인하는 데만 쓴다(cdb3250 재리뷰 후속 점검). 값은 돌려주거나 출력하지 않는다. 8자 미만 조각은 찾지 않는다(한계).
const fragmentLength = 8;
const headerPart = /^(?:[\s\S]*?\b[Bb][Ee][Aa][Rr][Ee][Rr]|[\s\S]*?\b[Bb][Aa][Ss][Ii][Cc])(?:\s|\\[nrt])+/;
const secretValue = (kind, match) => kind === 'url-credential' ? match.slice(match.indexOf(':', match.lastIndexOf('/') + 1) + 1, -1)
  : kind === 'bearer-token' || kind === 'basic-auth' ? match.replace(headerPart, '') : match;
// 조각 → 그 조각이 나온 인증값 종류. 생략 표시에는 원래 종류를 쓴다.
function secretFragmentSet(texts) {
  const fragments = new Map();
  const addAs = kind => value => { for (let at = 0; at + fragmentLength <= value.length; at++) fragments.set(value.slice(at, at + fragmentLength), kind); };
  for (const text of texts) {
    for (const view of detectionViews(text).views) {
      for (const [kind, pattern] of secretRules) {
        if (kind === 'private-key') {
          for (const [at, end] of scanPrivateKeys(view).blocks) for (const [run] of view.slice(at, end).matchAll(/[A-Za-z0-9+/=]{16,}/g)) addAs(kind)(run);
          continue;
        }
        pattern.lastIndex = 0;
        for (const [match] of view.matchAll(pattern)) addAs(kind)(secretValue(kind, match));
      }
    }
  }
  return fragments;
}
const fragmentKind = (text, fragments) => {
  if (!fragments.size) return null;
  for (let at = 0; at + fragmentLength <= text.length; at++) {
    const kind = fragments.get(text.slice(at, at + fragmentLength));
    if (kind) return kind;
  }
  return null;
};
// 키 본문처럼 보이는 글(대문자·소문자·숫자 또는 +/가 섞인 40자 이상 base64 연속). 출력 자료 어딘가에 개인 키 표시가 있을 때만 쓴다.
const keyMaterial = text => [...String(text).matchAll(/[A-Za-z0-9+/]{40,}/g)].some(([run]) => /[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9+/]/.test(run));
// 객체 전체를 화면 출력용으로 가린다. 값과 키를 모두 가린다(가린 키가 겹치면 번호를 붙여 값을 잃지 않음).
// - 개인 키가 배열 원소 여러 개에 걸치면(줄 단위 발췌·명령 목록) BEGIN 원소부터 END 원소까지, END가 없으면 배열 끝까지 원소 전체를 가린다.
//   앞선 BEGIN 없이 END가 나오면 그 앞 원소도 모두 가린다(본문이 앞 원소에 있을 수 있음).
// - 출력 자료(또는 context로 넘긴 원문)에 개인 키 표시가 하나라도 있으면 키 본문처럼 보이는 글도 가린다.
// - 가린 뒤에도 원문·출력 자료 전체(문자열 목록, JSON 직렬화)에서 찾은 인증값의 조각(8자 이상)이 남은 글은 전체를 표시하지 않는다.
//   축약된 발췌, 키와 값이 나뉜 객체, 여러 원소로 나뉜 글처럼 단독으로는 형식이 깨진 인증값도 원래 위치의 문맥으로 찾는다.
export function maskDeep(value, { context = [], local = [] } = {}) {
  const sources = [...collectStrings(value), ...context.map(String)];
  const keyContext = sources.some(text => Boolean(secretFindings(text)['private-key']));
  // 구분 없이 이은 글은 쓰지 않는다(이웃한 키·값이 개인 키·토큰 연속에 붙어 일반 글까지 조각이 됨). 원소에 나뉜 인증값은 원래 글을 context로 넘겨 찾는다.
  let serialized = '';
  try { serialized = JSON.stringify(value) ?? ''; } catch { serialized = ''; }
  const fragments = secretFragmentSet([...sources, sources.join('\n'), serialized]);
  const display = text => {
    const masked = maskForDisplay(text, { local });
    const kind = fragmentKind(masked, fragments);
    return kind ? withheldText([kind]) : masked;
  };
  const maskKey = (target, key) => {
    const base = display(key);
    let name = base;
    for (let index = 2; Object.hasOwn(target, name); index++) name = `${base}#${index}`;
    return name;
  };
  const withholdAll = item => {
    if (typeof item === 'string') return withheldText(['private-key']);
    if (Array.isArray(item)) return item.map(withholdAll);
    if (item && typeof item === 'object') {
      const masked = {};
      for (const [key, child] of Object.entries(item)) masked[maskKey(masked, key)] = withholdAll(child);
      return masked;
    }
    return item;
  };
  const walk = item => {
    if (typeof item === 'string') {
      const masked = display(item);
      return keyContext && keyMaterial(masked) ? withheldText(['private-key']) : masked;
    }
    if (Array.isArray(item)) {
      const hidden = item.map(() => false);
      let open = false;
      item.forEach((element, index) => {
        const marks = collectStrings(element).flatMap(danglingKeyMarks);
        if (open || marks.length) hidden[index] = true;
        for (const mark of marks) {
          if (mark === 'begin') open = true;
          else if (open) open = false;
          else hidden.fill(true, 0, index);
        }
      });
      return item.map((element, index) => hidden[index] ? withholdAll(element) : walk(element));
    }
    if (item && typeof item === 'object') {
      const masked = {};
      for (const [key, child] of Object.entries(item)) masked[maskKey(masked, key)] = walk(child);
      return masked;
    }
    return item;
  };
  return walk(value);
}
