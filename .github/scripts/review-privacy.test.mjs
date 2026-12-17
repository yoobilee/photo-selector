import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { redactForPosting, redactionRules, privacyFindings, privacyFindingsDeep, secretFindings, localIdentifiers, assertNoPrivacy,
  privacyError, privacySummary, privacyKinds, maskForDisplay, maskDeep, detectionViews, maxDecodeRounds, withheldText } from './review-privacy.mjs';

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
  // 계정 이름 뒤에 같은 줄 낱말이 이어지면 이름의 끝을 확정할 수 없다(Windows 이름은 공백을 포함할 수 있음). PR #50 리뷰 이후 이어지는 낱말까지 가린다.
  ['기본 이름 PC 계정(끝 불명확)', String.raw`run as DESKTOP-ABC1234\tester now`, 'run as <domain-account>', 'ambiguous-account'],
  ['Azure AD 계정(끝 불명확)', String.raw`AzureAD\JohnSmith signed in`, '<domain-account>', 'ambiguous-account'],
  ['기본 이름 PC 계정', String.raw`run as DESKTOP-ABC1234\tester, now`, 'run as <domain-account>, now', 'domain-account'],
  ['Azure AD 계정', String.raw`AzureAD\JohnSmith: signed in`, '<domain-account>: signed in', 'domain-account'],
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
      // 끝 줄 없는 개인 키 머리는 범위를 확정할 수 없어 글 전체를 표시하지 않는다(PR #50 리뷰 High). 나머지는 값 자리만 가린다.
      assert.match(maskForDisplay(text), kind === 'private-key' ? /^\[출력 생략: 인증값 형식\(private-key\)/ : new RegExp(`<secret:${kind}>`));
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

// ---- PR #50 Native 리뷰 지적과 교차 검토 보강(Issue #49 후속) -------------------------------------------------------------
// 가짜 개인 키는 실행 중에 조립한다(소스에 키 형식 문자열을 그대로 두지 않음). 본문은 의미 없는 base64 글자다.
const keyJoin = (...parts) => parts.join('');
const keyHead = label => keyJoin('-----', 'BEGIN ', label, 'PRIVATE', ' KEY-----');
const keyTail = label => keyJoin('-----', 'END ', label, 'PRIVATE', ' KEY-----');
const keyBodyLines = ['MIIEowIBAAKCAQEAq7RzW1x9Kp3Lm0Nn5Qv8Ys2Tt4Uu6Ww8Xx0Zz2Aa4Bb6Cc8Dd0',
  'Ee2Ff4Gg6Hh8Ii0Jj2Kk4Ll6Mm8Nn0Oo2Pp4Qq6Rr8Ss0Tt2Uu4Vv6Ww8Xx0Yy2Zz4', 'Aa1Bb3Cc5Dd7Ee9Ff1Gg3Hh5Ii7Jj9Kk1Ll3Mm5Nn7Oo9Pp1Qq3Rr5Ss7=='];
const keyBlock = (label = 'RSA ', newline = '\n') => [keyHead(label), ...keyBodyLines, keyTail(label)].join(newline);
// 화면 출력에 키 본문·머리·끝 줄의 어느 조각도 남지 않아야 한다.
const assertNoKey = (text, label) => {
  for (const piece of [...keyBodyLines.map(line => line.slice(0, 24)), 'PRIVATE KEY', '-----END', '-----BEGIN']) assert.ok(!text.includes(piece), `${label}: ${piece}`);
};

test('PR #50 High: 개인 키는 블록 전체를 화면 출력에서 가리고, 범위를 확정할 수 없으면 글 전체를 표시하지 않는다', async t => {
  await t.test('블록 전체(LF·CRLF·JSON 이스케이프·여러 블록·종류별 머리)', () => {
    const cases = [
      [`before ${keyBlock()} after`, 'LF'],
      [`before ${keyBlock('RSA ', '\r\n')} after`, 'CRLF'],
      [`before ${keyBlock('RSA ', '\\n')} after`, 'JSON 이스케이프 줄바꿈'],
      [JSON.stringify({ note: `before ${keyBlock()} after` }), 'JSON 문자열 안'],
      [`before ${keyBlock('OPENSSH ')} middle ${keyBlock('EC ')} after`, '여러 블록'],
      [`before ${keyBlock('ENCRYPTED ')} after`, '암호화된 키'],
      [`before ${[keyHead('PGP '), '', ...keyBodyLines, keyTail('PGP ')].join('\n').replace(/KEY-----/g, 'KEY BLOCK-----')} after`, 'PGP 블록'],
    ];
    for (const [text, label] of cases) {
      const shown = maskForDisplay(text);
      assertNoKey(shown, label);
      assert.match(shown, /<secret:private-key>/, label);
      assert.ok(shown.startsWith('before') || shown.startsWith('{"note":"before'), label);
      assert.ok(shown.includes('after'), label);
      assert.ok(secretFindings(text)['private-key'] >= 1, label);
    }
    // 블록은 1개로 센다(머리·끝 줄을 따로 세지 않음). 두 블록은 2개다.
    assert.equal(secretFindings(keyBlock())['private-key'], 1);
    assert.equal(secretFindings(`${keyBlock()}\n${keyBlock('EC ')}`)['private-key'], 2);
  });
  await t.test('END 없는 BEGIN·BEGIN 없는 END·종류가 다른 END·인코딩된 머리는 글 전체를 표시하지 않음', () => {
    const cases = [
      [`before ${keyHead('RSA ')}\n${keyBodyLines.join('\n')}`, '끝 없음'],
      [`${keyBodyLines.join('\n')}\n${keyTail('RSA ')} after`, '머리 없음'],
      [`${keyHead('RSA ')}\n${keyBodyLines.join('\n')}\n${keyTail('EC ')}`, '종류 불일치'],
      [`${keyBlock()}\n${keyHead('RSA ')}\n${keyBodyLines[0]}`, '완성 블록 뒤 끝 없는 블록'],
      [encodeURIComponent(keyBlock()), 'URL 인코딩'],
      [keyBlock().replace(/-/g, '\\u002d'), 'JSON 유니코드 이스케이프'],
      [keyBlock().replace(/-/g, '&#45;'), 'HTML 엔티티'],
      [keyJoin('PuTTY-User-Key-File-3: ssh-ed25519\nPrivate-Lines: 1\n', keyBodyLines[0]), 'PuTTY 키 파일'],
    ];
    for (const [text, label] of cases) {
      const shown = maskForDisplay(text);
      assert.equal(shown, withheldText(['private-key']), label);
      assertNoKey(shown, label);
      assert.ok(secretFindings(text)['private-key'] >= 1, label);
      assert.throws(() => assertNoPrivacy(text), error => error.code === 'review-privacy-blocked' && !JSON.stringify(error).includes(keyBodyLines[0].slice(0, 20)), label);
    }
  });
  await t.test('객체 키·중첩 객체·배열에 걸친 블록·원문 맥락', () => {
    const output = maskDeep({
      report: `see ${keyBlock()} done`,
      [`key ${keyHead('RSA ')}`]: 1,
      nested: { deeper: [{ excerpt: keyHead('RSA ') }, { excerpt: keyBodyLines[0] }, { excerpt: keyBodyLines[1] }, { excerpt: keyTail('RSA ') }, { excerpt: 'kept line' }] },
      unterminated: ['first', keyHead('EC '), keyBodyLines[0], 'later line'],
      tailOnly: ['body before', keyBodyLines[2], keyTail('EC '), 'after tail'],
      hashes: ['a'.repeat(64), 'ff7b6e02a998ce8a90da4078fb0b7f9d85a52d38'],
    });
    const printed = JSON.stringify(output);
    assertNoKey(printed, 'maskDeep');
    assert.equal(output.report, 'see <secret:private-key> done');
    assert.equal(output.nested.deeper[4].excerpt, 'kept line');
    assert.deepEqual(output.unterminated.slice(0, 1), ['first']);
    assert.ok(output.unterminated.slice(1).every(item => item === withheldText(['private-key'])), '끝 없는 블록 뒤 원소는 모두 가림');
    assert.ok(output.tailOnly.slice(0, 3).every(item => item === withheldText(['private-key'])), '머리 없는 끝 앞 원소도 가림');
    assert.equal(output.tailOnly[3], 'after tail');
    assert.deepEqual(output.hashes, ['a'.repeat(64), 'ff7b6e02a998ce8a90da4078fb0b7f9d85a52d38'], 'hex hash는 키 본문으로 보지 않음');
    assert.ok(Object.keys(output).some(key => key.startsWith('[출력 생략')), '키에 든 머리도 가림');
    // 원문 맥락: 출력 자료에는 키 표시가 없어도 원문(context)에 있으면 발췌에 남은 키 본문을 가린다.
    const excerptOnly = maskDeep({ unknown: [{ excerpt: keyBodyLines[1] }, { excerpt: 'ordinary sentence' }] }, { context: [`report ${keyBlock()}`] });
    assert.equal(excerptOnly.unknown[0].excerpt, withheldText(['private-key']));
    assert.equal(excerptOnly.unknown[1].excerpt, 'ordinary sentence');
    // 맥락에 키가 없으면 긴 영숫자 글도 그대로 둔다(일반 출력 보존).
    assert.equal(maskDeep({ v: keyBodyLines[1] }).v, keyBodyLines[1]);
  });
  await t.test('Bearer·Basic·URL 인증 정보 등 기존 인증값 가림 유지와 인코딩된 인증값', () => {
    const bearer = `Bearer ${'d'.repeat(30)}`;
    const basic = keyJoin('Authorization: ', 'Basic ', 'dGVzdGVy', 'OnZhbHVl');
    const urlCredential = keyJoin('https://tester', ':', 'value', '@example.com/repo.git');
    const shownSecrets = maskForDisplay(`${bearer} ; ${basic} ; ${urlCredential}`);
    for (const kind of ['bearer-token', 'basic-auth', 'url-credential']) assert.ok(shownSecrets.includes(`<secret:${kind}>`), kind);
    for (const value of [bearer.slice(7), 'dGVzdGVy', ':value@']) assert.ok(!shownSecrets.includes(value), value);
    const token = `ghp_${'a1B2'.repeat(9)}`;
    for (const encoded of [encodeURIComponent(`token=${token}`).replace(/_/g, '%5F'), token.replace(/_/g, '\\u005f'), token.replace(/_/g, '&#95;')]) {
      assert.equal(maskForDisplay(encoded), withheldText(['github-token']), encoded.slice(0, 12));
      assert.ok(secretFindings(encoded)['github-token'] >= 1);
    }
  });
});

// [이름, 입력, 기대 결과, 남으면 안 되는 이름 조각]
const accountCases = [
  ['공백 계정, 뒤에 구분자 없음', String.raw`home is C:\Users\John Smith`, 'home is ~<account-withheld>', ['John', 'Smith']],
  ['공백 계정, 문장 끝 마침표', String.raw`home is C:\Users\John Smith.`, 'home is ~<account-withheld>.', ['John', 'Smith']],
  ['공백 계정, 경로 중간', String.raw`see C:\Users\John Smith\repo\a.ts:3`, String.raw`see ~\repo\a.ts:3`, ['John', 'Smith']],
  ['네 낱말 계정, 경로 중간', String.raw`see C:\Users\Anna Maria de Souza\repo\a.ts:3`, String.raw`see ~\repo\a.ts:3`, ['Anna', 'Maria', 'Souza']],
  ['네 낱말 계정, 끝', String.raw`see C:\Users\Anna Maria de Souza`, 'see ~<account-withheld>', ['Anna', 'Maria', 'Souza']],
  ['작은따옴표 계정', String.raw`see C:\Users\O'Brien\a.ts and C:\Users\o'brien.`, String.raw`see ~\a.ts and ~.`, ['Brien', 'brien']],
  ['괄호 계정', String.raw`see C:\Users\john(2)\a.ts`, String.raw`see ~\a.ts`, ['john', '(2)']],
  ['공백과 괄호 계정', String.raw`see C:\Users\john (2)\a.ts`, String.raw`see ~\a.ts`, ['john', '(2)']],
  ['짝 없는 괄호 계정', String.raw`see C:\Users\john(2`, 'see ~<account-withheld>', ['john', '(2']],
  ['한 낱말 계정 뒤 문장', String.raw`home C:\Users\tester and more`, 'home ~<account-withheld>', ['tester']],
  ['한 낱말 계정 뒤 문장 부호', String.raw`home C:\Users\tester, then`, 'home ~, then', ['tester']],
  ['따옴표·백틱으로 닫힌 경로', String.raw`'C:\Users\John Smith' and ` + '`C:\\Users\\tester` ok', "'~' and `~` ok", ['John', 'Smith', 'tester']],
  ['한 줄의 두 계정', String.raw`C:\Users\tester and C:\Users\other user`, '~<account-withheld> ~<account-withheld>', ['tester', 'other']],
  ['도메인 계정 두 개', String.raw`DESKTOP-ABC123\tester and DESKTOP-ABC123\John Smith rest`, '<domain-account> <domain-account>', ['tester', 'John', 'Smith']],
  ['WSL 마운트 공백 계정', 'see /mnt/c/Users/John Smith/a.ts and /mnt/c/Users/John Smith', 'see ~/a.ts and ~<account-withheld>', ['John', 'Smith']],
  ['WSL UNC 안 Windows 공백 계정', String.raw`see \\wsl$\Ubuntu\mnt\c\Users\John Smith`, 'see ~<account-withheld>', ['John', 'Smith']],
  ['UNC 공유 Users', String.raw`see \\fileserver\homes\Users\John Smith\a.ts and \\fs\share\Users\tester`, String.raw`see ~\a.ts and ~`, ['fileserver', 'John', 'Smith', 'tester']],
  ['Git Bash·Cygwin·macOS 볼륨', '/c/Users/John Smith/a /cygdrive/d/Users/tester/b /Volumes/Data Disk/Users/tester/c', '~/a ~/b ~/c', ['John', 'Smith', 'tester', 'Data Disk']],
  ['JSON 이스케이프 공백 계정', String.raw`{"p":"C:\\Users\\John Smith\\a.ts","q":"C:\\Users\\John Smith"}`, String.raw`{"p":"~\\a.ts","q":"~"}`, ['John', 'Smith']],
  ['URL 인코딩 공백 계정', 'file:///C:/Users/John%20Smith/a.ts and C%3A%5CUsers%5CJohn%20Smith', '~/a.ts and ~', ['John', 'Smith']],
];

test('PR #50 Medium: Windows·WSL·UNC 계정 이름은 전부 가리거나, 끝을 확정할 수 없으면 이어지는 낱말까지 가린다', async t => {
  for (const [name, input, expected, fragments] of accountCases) {
    await t.test(name, () => {
      const result = redactForPosting(input);
      assert.equal(result.text, expected);
      for (const fragment of fragments) assert.ok(!result.text.includes(fragment), `${name}: ${fragment}`);
      assert.equal(redactForPosting(result.text).text, result.text, '멱등');
      assert.deepEqual(privacyFindings(result.text), {}, '비식별화 뒤 최종 검사 통과');
      assert.ok(privacyKinds(privacyFindings(input)).length > 0, '원문은 차단 대상');
    });
  }
  // 이 기기 계정이 여러 낱말이면 낱말 조각만 남아도 이 기기 정보 검사가 찾는다(형식 규칙과 별도의 보조 차단).
  const local = localIdentifiers({ homeDir: 'C:\\Users\\John Smith', hostname: null });
  assert.deepEqual(privacyFindings('only Smith remained', { local }), { 'local-account': 1 });
});

test('교차 검토: 인코딩·다른 경로 형식은 탐지용 사본으로 찾고, 게시용 글은 원문을 디코딩하지 않는다', async t => {
  const formats = [
    ['JSON 유니코드 이스케이프', String.raw`C:\u005cUsers\u005ctester\u005ca.ts`, String.raw`~\u005ca.ts`, 'user-path'],
    ['직렬화된 JSON 유니코드 이스케이프', JSON.stringify(String.raw`C:\u005cUsers\u005ctester\u005ca.ts`), JSON.stringify(String.raw`~\u005ca.ts`), 'user-path'],
    ['이중 URL 인코딩', 'C%253A%255CUsers%255Ctester%255Ca.ts and %252Fhome%252Ftester%252Fb', '~%255Ca.ts and ~%252Fb', 'user-path'],
    ['전각 역슬래시·콜론', 'C：＼Users＼tester＼a.ts', '~＼a.ts', 'user-path'],
    ['HTML 엔티티', 'C&#58;&#92;Users&#92;tester&#92;a.ts and C:&#x5C;Users&bsol;tester&#x5c;b', '~&#92;a.ts and ~&#x5c;b', 'user-path'],
    ['UNC 공유 Users', String.raw`\\nas\home\Users\tester\a.ts`, String.raw`~\a.ts`, 'unc-path'],
    ['~계정 형식', '~tester/a.ts and ~tester\\b.ts', '~/a.ts and ~\\b.ts', 'user-path'],
    ['다른 기기의 계정·경로', String.raw`C:\Users\build-agent-07\a.ts /home/ci-worker/b`, String.raw`~\a.ts ~/b`, 'user-path'],
  ];
  for (const [name, input, expected, kind] of formats) {
    await t.test(name, () => {
      const result = redactForPosting(input);
      assert.equal(result.text, expected);
      assert.ok(result.counts[kind] >= 1);
      assert.deepEqual(privacyFindings(result.text), {});
      assert.ok(privacyFindings(input)[kind] >= 1);
    });
  }
  await t.test('비식별화 규칙에 없는 인코딩은 탐지용 사본으로 찾아 차단하고 게시용 글은 바꾸지 않음', () => {
    for (const input of ['C%25253A%25255CUsers%25255Ctester%25255Ca.ts', 'C:&#092;Users&#092;tester&#092;a.ts', 'C:﹨Users﹨tester﹨a.ts', 'ｔｅｓｔｅｒ＠ｅｘａｍｐｌｅ．ｃｏｍ']) {
      assert.equal(redactForPosting(input).text, input, '게시용 글은 디코딩하지 않음');
      assert.ok(privacyKinds(privacyFindings(input)).length > 0, input);
    }
    // 처리 한도: 한 겹씩 최대 maxDecodeRounds번 풀고, 그래도 바뀌면 확인할 수 없어 차단한다.
    assert.equal(maxDecodeRounds, 3);
    const deep = `%${'25'.repeat(6)}2F`;
    assert.equal(detectionViews(deep).views.length, maxDecodeRounds + 1);
    assert.equal(detectionViews(deep).exceeded, true);
    assert.deepEqual(privacyFindings(deep), { 'encoding-depth': 1 });
    assert.deepEqual(detectionViews('plain review text').views, ['plain review text']);
  });
  await t.test('형식만으로 확정할 수 없는 경로는 이 기기 정보 검사로만 차단(남은 한계)', () => {
    for (const input of [String.raw`D:\Profiles\tester\a.ts`, '~tester alone', String.raw`CORP\tester`]) {
      assert.equal(redactForPosting(input).text, input);
      assert.deepEqual(privacyFindings(input), {});
    }
    const local = localIdentifiers({ homeDir: 'D:\\Profiles\\tester', hostname: null });
    assert.ok(privacyFindings(String.raw`D:\Profiles\tester\a.ts`, { local })['local-home'] >= 1);
    assert.ok(privacyFindings(String.raw`CORP\tester`, { local })['local-account'] >= 1);
  });
  await t.test('SSH Git 주소는 이메일로 바꾸지 않고, 실제 이메일 탐지는 줄이지 않음', () => {
    for (const text of ['git@github.com:owner/repo.git', 'ssh://git@github.com/owner/repo.git', 'git clone git@gitlab.example.org:group/app.git']) {
      assert.deepEqual(redactForPosting(text), { text, counts: {}, rules: redactionRules });
    }
    for (const [input, expected] of [['mail tester@example.com', 'mail <email>'], ['git@company.com: please reply', '<email>: please reply'],
      ['deploy@host.example.com:/srv/app', '<email>:/srv/app'], ['push to git@github.com now', 'push to <email> now'], ['git%40github.com', '<email>']]) {
      assert.equal(redactForPosting(input).text, expected, input);
    }
  });
});

test('교차 검토: 긴 악성 입력에서도 비식별화·검사·표시 가림은 글 길이에 비례하는 시간 안에 끝난다', () => {
  const inputs = ['C:\\Users\\' + 'ab '.repeat(20_000), 'C:\\Users\\a' + '('.repeat(30_000), 'C:\\Users\\' + 'a.'.repeat(30_000) + ' x', `C:\\Users\\${"a'".repeat(30_000)}`,
    '\\\\' + 'a\\'.repeat(30_000), `${keyHead('RSA ')} `.repeat(3_000), '/Volumes/' + 'x'.repeat(60_000), 'x@'.repeat(30_000), 'a.'.repeat(30_000) + '://'];
  const started = Date.now();
  for (const text of inputs) { redactForPosting(text); privacyFindings(text); maskForDisplay(text); }
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started}ms`);
});
