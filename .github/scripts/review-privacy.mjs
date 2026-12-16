// 리뷰 게시 자료의 개인정보 보호(Issue #49). React·DOM·Node 실행 환경에 의존하지 않는 순수 함수다.
//
// - redactForPosting: 게시용 비식별화. 결과는 입력 글과 아래 규칙(redactionRules)만으로 정해진다. 실행 기기의 홈·계정·호스트 이름을
//   쓰지 않으므로 어느 기기에서 다시 계산해도 같은 결과가 나온다(관리자 보고서 확인 단계가 원문에서 같은 사본을 다시 만든다).
//   경로는 계정 이름까지를 `~`로 바꾸고 그 뒤의 위치(폴더·파일·줄 번호)는 남긴다. 이메일·계정 식별자는 자리 표시로 바꾼다.
// - 인증값·비밀값은 바꾸지 않는다. 발견되면 외부 전송을 막는다(privacyFindings → 차단). 원문에 인증값이 있다는 것 자체가 사람이 볼 사고다.
// - privacyFindings: 게시 직전 최종 검사. 비식별화 규칙과 같은 형식 + 인증값 형식 + (선택) 이 기기의 홈 경로·계정·호스트 이름을 찾는다.
//   결과는 종류별 개수만 돌려주며, 발견한 값 자체는 어디에도 돌려주거나 출력하지 않는다.
// - 알려진 형식만 찾는다. 형식 밖의 개인정보(다른 기기의 임의 DOMAIN\user, 문장 속 이름, 홈 밖 폴더 이름의 의미 등)는 탐지하지 못한다.

export const redactionRules = 'photo-selector-redaction:v1';

// 경로 구분자: JSON 이스케이프 `\\`, JSON 이스케이프 `\/`, `\`, `/`, URL 인코딩 `%5C`·`%2F`.
const sep = String.raw`(?:\\\\|\\\/|\\|\/|%5[Cc]|%2[Ff])`;
const colon = String.raw`(?::|%3[Aa])`;
// 계정 이름 글자. Windows 계정 이름에 쓸 수 없는 문자(" / \ [ ] : ; | = , + * ? < >)와 공백·따옴표·괄호에서 멈춘다.
// URL 인코딩된 글자(%20 등)는 계정 일부로 보되 구분자(%5C·%2F)에서는 멈춘다.
const accountChar = String.raw`(?:%(?!5[Cc]|2[Ff])[0-9A-Fa-f]{2}|[^\s%"'\x60\/\\\[\]:;|=,+*?<>(){}])`;
const word = `${accountChar}+`;
// Windows 계정 이름은 공백을 포함할 수 있다(예: "John Smith"). 뒤에 구분자가 올 때만 두세 낱말까지 계정으로 본다.
const windowsAccount = `(?:${word}(?: ${word}){1,2}(?=${sep})|${word})`;
const usersRoot = '(?:Users|Documents and Settings)';
// file URI(file:///C:/…, file://localhost/…)와 Windows 긴 경로 접두(\\?\, \\.\, JSON 이스케이프 포함).
const fileUri = String.raw`(?:file:(?:\/\/[^\/\s]*)?\/*)`;
const longPrefix = String.raw`(?:(?:\\\\\\\\|\\\\)[?.](?:\\\\|\\))`;
// POSIX 경로 시작: 단어·경로 문자 뒤(src/home/… 같은 상대 경로)가 아니어야 한다. JSON 이스케이프 줄바꿈(\n·\t·\r) 뒤는 허용한다.
const start = String.raw`(?:(?<![A-Za-z0-9_.~\-\\\/%])|(?<=\\[ntr]))`;
const pathEnd = String.raw`(?=${sep}|[\s"'\x60)\]>,;:.]|$)`;

const rule = (kind, source, replacement, flags = 'gi') => ({ kind, pattern: new RegExp(source, flags), replacement });
const personalRules = [
  // WSL UNC: \\wsl$\<배포판>\home\<계정>, \\wsl.localhost\…, //wsl.localhost/…, 그 아래 /root·/mnt/<드라이브>/Users/<계정>.
  rule('wsl-path', String.raw`${start}(?:\\\\\\\\|\\\\|\/\/)wsl(?:\$|%24|\.localhost)${sep}+[^\s"'\x60\/\\%]+${sep}+`
    + String.raw`(?:home${sep}+${word}|root${pathEnd}|mnt${sep}+[a-z]${sep}+${usersRoot}${sep}+${windowsAccount})`, '~'),
  // Windows 드라이브 사용자 경로: C:\Users\<계정>, C:/Users/<계정>, 혼합·대소문자, JSON 이스케이프, file URI, \\?\ 접두, URL 인코딩.
  // 드라이브 문자는 다른 글자 바로 뒤가 아니어야 한다(file:///Users/…의 `e:` 오인 방지). JSON 이스케이프 줄바꿈 뒤는 허용한다.
  rule('user-path', String.raw`(?:${fileUri}|${longPrefix})?(?:(?<![A-Za-z])|(?<=\\[ntr]))[A-Za-z]${colon}${sep}+${usersRoot}${sep}+${windowsAccount}`, '~'),
  // WSL 마운트: /mnt/c/Users/<계정>.
  rule('wsl-path', String.raw`${start}(?:${fileUri})?${sep}+mnt${sep}+[a-z]${sep}+${usersRoot}${sep}+${windowsAccount}`, '~'),
  // POSIX 홈: /home/<계정>, /Users/<계정>(macOS·드라이브 없는 Windows), /var/home/<계정>, /root. file URI 포함.
  rule('user-path', String.raw`${start}(?:file:(?:\/\/[^\/\s]*)?)?${sep}+(?:home|Users|var${sep}+home)${sep}+${word}`, '~'),
  rule('user-path', String.raw`${start}(?:file:(?:\/\/[^\/\s]*)?)?${sep}+root${pathEnd}`, '~'),
  // 기본 이름 PC·Azure AD·Microsoft 계정의 DOMAIN\user. 임의의 도메인 이름은 형식만으로 구분할 수 없다(남은 한계).
  rule('domain-account', String.raw`${start}(?:(?:DESKTOP|LAPTOP|WIN|PC)-[A-Za-z0-9]{3,15}|AzureAD|MicrosoftAccount)(?:\\\\|\\|%5[Cc])${word}`, '<domain-account>'),
  rule('email', String.raw`(?:(?<![A-Za-z0-9._%+\-])|(?<=\\[ntr]))[A-Za-z0-9._%+\-]+(?:@|%40)[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9\-])`, '<email>'),
  // 계정 식별자: user_id·account_id·org_id 등의 값(숫자를 포함한 4자 이상), OpenAI 형식 user-/org-/acct-/proj- 식별자.
  rule('account-id', String.raw`\b((?:creator_)?(?:user|account|org|organization)_?id)(\s*["']?\s*[:=]\s*["']?)(?=[A-Za-z_\-]*\d)[A-Za-z0-9_\-]{4,}`,
    (_match, key, middle) => `${key}${middle}<account-id>`),
  rule('account-id', String.raw`\b(?:user|org|acct|proj)-[A-Za-z0-9]{20,}\b`, '<account-id>'),
];
// 인증값·비밀값. 비식별화하지 않고 차단한다.
const secretRules = [
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g],
  ['api-key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}/g],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ['aws-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  ['bearer-token', /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi],
  ['basic-auth', /\bAuthorization\s*[:=]\s*["']?Basic\s+[A-Za-z0-9+/]{8,}={0,2}/gi],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  ['url-credential', /\b[a-z][a-z0-9+.-]*:\/\/[^\s\/:@"'`]+:[^\s\/@"'`]+@/gi],
];

const countMatches = (text, pattern) => {
  pattern.lastIndex = 0;
  return [...text.matchAll(pattern)].length;
};
const addCount = (counts, kind, amount) => { if (amount) counts[kind] = (counts[kind] ?? 0) + amount; };

// 게시용 비식별화. 같은 입력은 항상 같은 결과이며, 결과를 다시 넣어도 바뀌지 않는다(멱등).
export function redactForPosting(text) {
  let value = String(text);
  const counts = {};
  for (const { kind, pattern, replacement } of personalRules) {
    value = value.replace(pattern, (...args) => {
      addCount(counts, kind, 1);
      return typeof replacement === 'function' ? replacement(...args) : replacement;
    });
  }
  return { text: value, counts, rules: redactionRules };
}

// 이 기기의 홈 경로·계정·호스트 이름. 검사(차단)에만 쓰고 비식별화 결과에는 쓰지 않는다.
// 계정·호스트 이름은 4자 이상이고 흔한 이름이 아닐 때만 낱말 단위로 찾는다(흔한 낱말 오탐 방지).
const genericNames = new Set(['user', 'users', 'admin', 'administrator', 'test', 'guest', 'owner', 'runner', 'ubuntu', 'root', 'default', 'public',
  'home', 'developer', 'codex', 'node', 'vscode', 'local', 'localhost', 'desktop', 'laptop', 'computer', 'docker', 'build', 'github', 'runneradmin']);
const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// 낱말 시작: 영숫자 뒤가 아니거나, URL 인코딩된 구분자(%5C 등) 바로 뒤다.
const wordStart = String.raw`(?:(?<![A-Za-z0-9])|(?<=%[0-9A-Fa-f]{2}))`;
export function localIdentifiers({ homeDir = null, hostname = null } = {}) {
  const items = [];
  if (typeof homeDir === 'string' && homeDir.length >= 3) {
    const slash = homeDir.replace(/\\/g, '/');
    for (const form of new Set([homeDir, slash, homeDir.replace(/\\/g, '\\\\'), encodeURIComponent(homeDir), encodeURIComponent(slash)])) {
      items.push(['local-home', new RegExp(escapeRegex(form), 'gi')]);
    }
    const account = homeDir.split(/[\\/]+/).filter(Boolean).at(-1) ?? '';
    if (account.length >= 4 && !genericNames.has(account.toLowerCase())) {
      items.push(['local-account', new RegExp(`${wordStart}${escapeRegex(account)}(?![A-Za-z0-9])`, 'gi')]);
    }
  }
  if (typeof hostname === 'string' && hostname.length >= 4 && !genericNames.has(hostname.toLowerCase())) {
    items.push(['local-host', new RegExp(`${wordStart}${escapeRegex(hostname)}(?![A-Za-z0-9])`, 'gi')]);
  }
  return items;
}

// 인증값만 찾는다. 비식별화 규칙이 인증값 일부를 다른 자리 표시로 바꿀 수 있으므로(예: URL 인증 정보 안의 `@`), 게시 자료는
// 비식별화 전 원문에도 이 검사를 한다.
export function secretFindings(text) {
  const value = String(text);
  const counts = {};
  for (const [kind, pattern] of secretRules) addCount(counts, kind, countMatches(value, pattern));
  return counts;
}

// 최종 검사. 종류별 개수만 돌려준다(빈 객체면 통과). 찾은 값은 돌려주지 않는다.
export function privacyFindings(text, { local = [] } = {}) {
  const value = String(text);
  const counts = {};
  for (const [kind, pattern] of secretRules) addCount(counts, kind, countMatches(value, pattern));
  // 개인정보 형식은 비식별화와 같은 순서로 세어 같은 글을 두 규칙이 겹쳐 세지 않게 한다(비식별화가 바꿀 개수 = 검출 개수).
  for (const [kind, amount] of Object.entries(redactForPosting(value).counts)) addCount(counts, kind, amount);
  for (const [kind, pattern] of local) addCount(counts, kind, countMatches(value, pattern));
  return counts;
}

// 객체 전체(키·값)와 직렬화된 JSON을 함께 검사한다. dispatch 요청처럼 실제로 보내는 바이트와 그 안의 각 문자열을 모두 본다.
// 같은 종류는 더 큰 개수를 쓴다(직렬화 이스케이프로 형식이 달라져도 놓치지 않게).
export function privacyFindingsDeep(value, options = {}) {
  const counts = {};
  const merge = found => { for (const [kind, amount] of Object.entries(found)) counts[kind] = Math.max(counts[kind] ?? 0, amount); };
  const strings = [];
  const walk = item => {
    if (typeof item === 'string') strings.push(item);
    else if (Array.isArray(item)) item.forEach(walk);
    else if (item && typeof item === 'object') for (const [key, child] of Object.entries(item)) { strings.push(key); walk(child); }
  };
  walk(value);
  merge(privacyFindings(strings.join('\n'), options));
  merge(privacyFindings(typeof value === 'string' ? value : JSON.stringify(value) ?? '', options));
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

// 로컬 화면 출력용. 인증값을 먼저 `<secret:종류>`로 가린 뒤 게시용 비식별화를 한다(진단 출력에도 발견한 값을 그대로 쓰지 않음).
export function maskForDisplay(text) {
  let value = String(text);
  for (const [kind, pattern] of secretRules) value = value.replace(pattern, `<secret:${kind}>`);
  return redactForPosting(value).text;
}
export function maskDeep(value) {
  if (typeof value === 'string') return maskForDisplay(value);
  if (Array.isArray(value)) return value.map(maskDeep);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, maskDeep(child)]));
  return value;
}
