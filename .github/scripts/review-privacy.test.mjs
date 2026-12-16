import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { redactForPosting, redactionRules, privacyFindings, privacyFindingsDeep, secretFindings, localIdentifiers, assertNoPrivacy,
  privacyError, privacySummary, maskForDisplay, maskDeep } from './review-privacy.mjs';

// 모든 사례는 가상 계정 `tester`·`John Smith`, 가상 호스트를 쓴다. 실제 계정·경로를 fixture에 넣지 않는다.
// [이름, 입력, 기대 결과, 종류]
const personalCases = [
  ['Windows 역슬래시', String.raw`see C:\Users\tester\repo\src\a.ts:12`, String.raw`see ~\repo\src\a.ts:12`, 'user-path'],
  ['Windows 슬래시', 'see C:/Users/tester/repo/a.ts', 'see ~/repo/a.ts', 'user-path'],
  ['Windows 혼합 구분자', String.raw`see C:/Users\tester/repo`, 'see ~/repo', 'user-path'],
  ['Windows 대문자·다른 드라이브', String.raw`see D:\USERS\tester\a.ts`, String.raw`see ~\a.ts`, 'user-path'],
  ['Windows 공백 있는 계정', String.raw`see C:\Users\John Smith\repo\a.ts`, String.raw`see ~\repo\a.ts`, 'user-path'],
  ['Documents and Settings', String.raw`see C:\Documents and Settings\tester\a.ts`, String.raw`see ~\a.ts`, 'user-path'],
  ['JSON 이스케이프', String.raw`{"path":"C:\\Users\\tester\\a.ts"}`, String.raw`{"path":"~\\a.ts"}`, 'user-path'],
  ['JSON 이스케이프 줄바꿈 뒤', String.raw`"line\nC:\\Users\\tester\\a.ts\n/home/tester/b"`, String.raw`"line\n~\\a.ts\n~/b"`, 'user-path'],
  ['긴 경로 접두', String.raw`see \\?\C:\Users\tester\a.ts`, String.raw`see ~\a.ts`, 'user-path'],
  ['file URI Windows', 'open file:///C:/Users/tester/a.ts', 'open ~/a.ts', 'user-path'],
  ['URL 인코딩 Windows', 'C%3A%5CUsers%5Ctester%5Ca.ts', '~%5Ca.ts', 'user-path'],
  ['POSIX 홈', 'see /home/tester/repo/a.ts', 'see ~/repo/a.ts', 'user-path'],
  ['macOS 홈', 'see /Users/tester/repo/a.ts', 'see ~/repo/a.ts', 'user-path'],
  ['file URI macOS', 'open file:///Users/tester/a.ts', 'open ~/a.ts', 'user-path'],
  ['URL 인코딩 POSIX', 'path=%2Fhome%2Ftester%2Fa.ts', 'path=~%2Fa.ts', 'user-path'],
  ['콜론 뒤 POSIX', 'at:/home/tester/a.ts', 'at:~/a.ts', 'user-path'],
  ['괄호 안 POSIX', '(/home/tester/a.ts)', '(~/a.ts)', 'user-path'],
  ['/var/home', 'see /var/home/tester/a.ts', 'see ~/a.ts', 'user-path'],
  ['/root', 'see /root/repo/a.ts', 'see ~/repo/a.ts', 'user-path'],
  ['WSL 마운트', 'see /mnt/c/Users/tester/repo/a.ts', 'see ~/repo/a.ts', 'wsl-path'],
  ['WSL UNC $', String.raw`see \\wsl$\Ubuntu\home\tester\a.ts`, String.raw`see ~\a.ts`, 'wsl-path'],
  ['WSL UNC localhost', String.raw`see \\wsl.localhost\Ubuntu\home\tester\a.ts`, String.raw`see ~\a.ts`, 'wsl-path'],
  ['WSL UNC 슬래시', 'see //wsl.localhost/Ubuntu/home/tester/a.ts', 'see ~/a.ts', 'wsl-path'],
  ['WSL UNC 안의 Windows 마운트', String.raw`see \\wsl$\Ubuntu\mnt\c\Users\tester\a.ts`, String.raw`see ~\a.ts`, 'wsl-path'],
  ['기본 이름 PC 계정', String.raw`run as DESKTOP-ABC1234\tester now`, 'run as <domain-account> now', 'domain-account'],
  ['Azure AD 계정', String.raw`AzureAD\JohnSmith signed in`, '<domain-account> signed in', 'domain-account'],
  ['이메일', 'contact tester@example.com today', 'contact <email> today', 'email'],
  ['GitHub noreply 이메일', 'by 1234+tester@users.noreply.github.com', 'by <email>', 'email'],
  ['계정 식별자 값', 'user_id: 12345678', 'user_id: <account-id>', 'account-id'],
  ['OpenAI 형식 계정 식별자', `org-${'A1b2'.repeat(6)}`, '<account-id>', 'account-id'],
];
// 개인정보가 아닌 글은 바꾸지 않는다(지적 심각도·상대 경로·줄 번호·검사 결과·명령).
const unchanged = [
  'Findings:\n- [P1] Export drops original bytes — src/photos/exportPhotos.ts:42',
  'src/home/a.ts and ./Users/x and docs/root/y and lib/mnt/c/Users/z',
  'Lint passed; 3 unit tests failed due to sandbox permission restrictions.',
  '`npm run test:gate` failed (exit 1). userId: string and user_id: abc',
  'package@1.2.3 and @types/node and node@24.15.0',
  'C:\\Program Files\\nodejs\\node.exe and D:\\repo\\src\\a.ts',
  '~\\repo\\a.ts and ~/repo/a.ts and <email> and <account-id> and <domain-account>',
];

test('형식별 개인정보 경로·계정·이메일을 결정적으로 비식별화하고 위치 의미를 남긴다', async t => {
  for (const [name, input, expected, kind] of personalCases) {
    await t.test(name, () => {
      const result = redactForPosting(input);
      assert.equal(result.text, expected);
      assert.equal(result.rules, redactionRules);
      assert.ok(result.counts[kind] >= 1);
      assert.equal(redactForPosting(result.text).text, result.text, '멱등');
      assert.deepEqual(privacyFindings(result.text), {}, '비식별화 뒤 최종 검사 통과');
      assert.ok(Object.keys(privacyFindings(input)).includes(kind), '비식별화 전 최종 검사는 같은 종류를 찾음');
    });
  }
  for (const text of unchanged) assert.deepEqual(redactForPosting(text), { text, counts: {}, rules: redactionRules }, text);
});

test('지적 심각도·위치·줄 번호는 경로 비식별화 뒤에도 그대로다', () => {
  const report = String.raw`Findings:
- [P1] Missing bound — C:\Users\tester\work\repo\src\a.ts:3
- [P2] Leak — /mnt/c/Users/John Smith/work/repo/src/b.ts:7
- [P3] Typo — \\wsl.localhost\Ubuntu\home\tester\work\repo\src\c.ts:9`;
  assert.equal(redactForPosting(report).text, String.raw`Findings:
- [P1] Missing bound — ~\work\repo\src\a.ts:3
- [P2] Leak — ~/work/repo/src/b.ts:7
- [P3] Typo — ~\work\repo\src\c.ts:9`);
});

test('비식별화 결과는 실행 기기·OS·홈 경로와 무관하다', () => {
  const inputs = [...personalCases.map(([, input]) => input), ...unchanged];
  const here = inputs.map(input => redactForPosting(input));
  // 다른 OS(linux)·다른 홈·다른 호스트 이름으로 띄운 별도 프로세스에서 같은 결과가 나와야 한다.
  const script = `Object.defineProperty(process, 'platform', { value: 'linux' });
    const { redactForPosting } = await import(${JSON.stringify(new URL('./review-privacy.mjs', import.meta.url).href)});
    process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).map(input => redactForPosting(input))));`;
  const other = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(inputs)], {
    encoding: 'utf8', env: { ...process.env, HOME: '/home/someone-else', USERPROFILE: 'D:\\Profiles\\someone-else', HOSTNAME: 'other-host', COMPUTERNAME: 'OTHER-HOST' } }));
  assert.deepEqual(other, here);
  assert.ok(!/process|homedir|hostname|platform/.test(redactForPosting.toString()));
});

test('인증값은 비식별화하지 않고 검출해 차단하며, 오류·표시에 값을 남기지 않는다', async t => {
  // 가짜 인증값은 실행 중에 조립한다. 소스에 인증값 형식 문자열을 그대로 두지 않아 공개 저장소의 비밀 스캔·리뷰 인용에 걸리지 않게 한다.
  const join = (...parts) => parts.join('');
  const secrets = {
    'github-token': `ghp_${'a1B2'.repeat(9)}`, 'api-key': `sk-proj-${'x9Y8'.repeat(6)}`, 'google-api-key': `AIza${'b'.repeat(35)}`,
    'npm-token': `npm_${'c'.repeat(36)}`, 'slack-token': join('xo', 'xb-', '1234567890-abcdef'), 'aws-key': join('AK', 'IA', 'ABCDEFGHIJKLMNOP'),
    'private-key': join('-----BEGIN OPENSSH ', 'PRIVATE', ' KEY-----'), 'bearer-token': `Bearer ${'d'.repeat(30)}`,
    'basic-auth': join('Authorization: ', 'Basic ', 'dGVzdGVy', 'OnZhbHVl'), jwt: `eyJ${'e'.repeat(12)}.eyJ${'f'.repeat(12)}.${'g'.repeat(12)}`,
    'url-credential': join('https://tester', ':', 'value', '@example.com/repo.git'),
  };
  for (const [kind, value] of Object.entries(secrets)) {
    await t.test(kind, () => {
      const text = `before ${value} after`;
      assert.ok(secretFindings(text)[kind] >= 1);
      assert.ok(privacyFindings(text)[kind] >= 1);
      assert.ok(!maskForDisplay(text).includes(value));
      assert.match(maskForDisplay(text), new RegExp(`<secret:${kind}>`));
      let error;
      try { assertNoPrivacy(text); } catch (caught) { error = caught; }
      assert.equal(error?.code, 'review-privacy-blocked');
      const shown = `${error.message} ${JSON.stringify(error)} ${privacySummary(error.privacy)}`;
      assert.ok(!shown.includes(value) && !shown.includes(value.slice(4, 16)), '오류에는 종류별 개수만');
    });
  }
});

test('이 기기의 홈·계정·호스트 이름은 검사(차단)에만 쓰고 흔한·짧은 이름은 낱말 검사에서 뺀다', () => {
  const local = localIdentifiers({ homeDir: 'D:\\Profiles\\tester', hostname: 'DEVBOX-7Q2' });
  const found = privacyFindings('D:\\Profiles\\tester\\x and D:/Profiles/tester and D%3A%5CProfiles%5Ctester and tester alone, testers, DEVBOX-7Q2', { local });
  assert.deepEqual(found, { 'local-home': 3, 'local-account': 4, 'local-host': 1 });
  // 비식별화 결과에는 영향이 없다(기기와 무관).
  assert.equal(redactForPosting('D:\\Profiles\\tester\\x').text, 'D:\\Profiles\\tester\\x');
  for (const homeDir of ['/home/user', 'C:\\Users\\Admin', '/root', 'C:\\Users\\bob', '/home/runner']) {
    assert.deepEqual(localIdentifiers({ homeDir }).map(([kind]) => kind), ['local-home', 'local-home', 'local-home', 'local-home', 'local-home'].slice(0, localIdentifiers({ homeDir }).length));
    assert.ok(!localIdentifiers({ homeDir }).some(([kind]) => kind === 'local-account'), homeDir);
  }
  assert.deepEqual(localIdentifiers({ homeDir: null, hostname: 'localhost' }), []);
});

test('객체 전체 검사는 키·값·직렬화된 JSON을 모두 보고, 검사 중 예외는 차단으로 처리한다', () => {
  const request = { v: 1, target: { repository: 'owner/repo' }, result: { report: 'clean', notes: ['see /home/tester/x'], ['C:\\Users\\tester']: 1 } };
  assert.deepEqual(privacyFindingsDeep(request), { 'user-path': 2 });
  assert.deepEqual(privacyFindingsDeep({ v: 1, report: 'No actionable defects were found.' }), {});
  const hostile = { get report() { throw new Error('C:\\Users\\tester\\boom'); } };
  let error;
  try { assertNoPrivacy(hostile); } catch (caught) { error = caught; }
  assert.equal(error?.code, 'review-privacy-blocked'); assert.deepEqual(error.privacy, { 'check-error': 1 });
  assert.ok(!JSON.stringify(error).includes('tester'));
  assert.deepEqual(maskDeep({ a: ['C:\\Users\\tester\\x', 3], b: { c: 'tester@example.com' } }), { a: ['~\\x', 3], b: { c: '<email>' } });
  assert.equal(privacyError({ email: 2, 'user-path': 1 }).message.includes('2'), false);
});

test('모듈은 Node 실행 환경(os·process·fs)에 의존하지 않는다', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(fileURLToPath(new URL('./review-privacy.mjs', import.meta.url)), 'utf8');
  assert.ok(!/^import /m.test(source));
  assert.ok(!/\bprocess\.|\brequire\(/.test(source));
});

test('리뷰 결과를 GitHub로 보내는 로컬 경로는 review-evidence-cli의 dispatch 하나이며, 요청 파일을 쓰기 전에 검사한다', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  const directory = fileURLToPath(new URL('.', import.meta.url));
  const sources = readdirSync(directory).filter(name => name.endsWith('.mjs') && !/\.test\.mjs$|fixture/.test(name))
    .map(name => [name, readFileSync(`${directory}/${name}`, 'utf8')]);
  // gh 인자로 workflow dispatch·PR 댓글·이슈 댓글 API를 직접 부르는 곳.
  const senders = sources.filter(([, text]) => /\[\s*'workflow',\s*'run'|\[\s*'pr',\s*'comment'|\/issues\/[^'`]*\/comments['`][^)]*'-X'|'--method',\s*'(?:POST|PATCH)'/.test(text)).map(([name]) => name);
  assert.deepEqual(senders, ['review-evidence-cli.mjs']);
  const cli = sources.find(([name]) => name === 'review-evidence-cli.mjs')[1];
  const guard = cli.indexOf('assertNoPrivacy(requestText');
  assert.ok(guard > 0 && guard < cli.indexOf('writeFileSync(path, requestText') && guard < cli.indexOf("'workflow', 'run'") && guard < cli.indexOf('beforeDispatch('));
});
