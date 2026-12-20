import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { redactForPosting, redactionRules, privacyFindings, privacyFindingsDeep, secretFindings, localIdentifiers, assertNoPrivacy,
  privacyError, privacySummary, privacyKinds, maskForDisplay, maskDeep, detectionViews, maxDecodeRounds, withheldText, withheldPersonalText } from './review-privacy.mjs';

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
  // 76f35d6 재검토 후속: 쉼표는 이름을 바꾼 Windows 폴더 이름에 쓸 수 있어(`John, Smith`) 이름의 끝으로 보지 않는다. 뒤 낱말까지 가린다.
  ['기본 이름 PC 계정', String.raw`run as DESKTOP-ABC1234\tester, now`, 'run as <domain-account>', 'ambiguous-account'],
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
  // 76f35d6 재검토 후속(기대값 변경 이유): 이름 글자를 열거하지 않고 폴더 이름 전체를 읽는다.
  // - 짝 없는 괄호: 괄호도 이름의 일부로 읽어 `john(2` 전체가 한 낱말 계정이 된다(조각 없음, 표시만 `~`).
  // - 쉼표·작은따옴표·백틱은 Windows 폴더 이름에 쓸 수 있어 이름의 끝으로 확정하지 않는다. 같은 줄 뒤 낱말까지 가린다(보수적 비식별화).
  //   다음 경로의 드라이브는 여는 따옴표·백틱이 붙어도 앞 계정에 붙이지 않는다.
  ['짝 없는 괄호 계정', String.raw`see C:\Users\john(2`, 'see ~', ['john', '(2']],
  ['한 낱말 계정 뒤 문장', String.raw`home C:\Users\tester and more`, 'home ~<account-withheld>', ['tester']],
  ['한 낱말 계정 뒤 문장 부호', String.raw`home C:\Users\tester, then`, 'home ~<account-withheld>', ['tester']],
  ['따옴표·백틱으로 닫힌 경로', String.raw`'C:\Users\John Smith' and ` + '`C:\\Users\\tester` ok', "'~<account-withheld> `~<account-withheld>", ['John', 'Smith', 'tester']],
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

// ---- PR #50 재검토(76f35d6) Medium: 계정 폴더 이름 전체 비식별화 -----------------------------------------------------------------
// 이름 글자를 열거하던 규칙은 열거에서 빠진 글자(연속 작은따옴표, + , ; = [ ] 등)에서 이름을 잘라 일부를 남겼고 최종 검사도 통과했다.
// 모든 계정·경로는 가상 자료다.
const accountFolderCases = [
  ['연속 작은따옴표', String.raw`see C:\Users\O''Brien\repo\a.ts:3`, String.raw`see ~\repo\a.ts:3`, String.raw`C:\Users\O''Brien`],
  ['연속 작은따옴표(슬래시)', "see C:/Users/O''Brien/repo/a.ts", 'see ~/repo/a.ts', "C:/Users/O''Brien"],
  ['+', String.raw`see C:\Users\ab+Smith\repo`, String.raw`see ~\repo`, String.raw`C:\Users\ab+Smith`],
  [',', String.raw`see C:\Users\ab,Smith\repo`, String.raw`see ~\repo`, String.raw`C:\Users\ab,Smith`],
  [';', String.raw`see C:\Users\ab;Smith\repo`, String.raw`see ~\repo`, String.raw`C:\Users\ab;Smith`],
  ['=', String.raw`see C:\Users\ab=Smith\repo`, String.raw`see ~\repo`, String.raw`C:\Users\ab=Smith`],
  ['[ ]', String.raw`see C:\Users\ab[Smith]\repo`, String.raw`see ~\repo`, String.raw`C:\Users\ab[Smith]`],
  ['공백과 특수문자', String.raw`see C:\Users\Mary-Jo O''Neil+Ext\repo`, String.raw`see ~\repo`, String.raw`C:\Users\Mary-Jo O''Neil+Ext`],
  ['유니코드', 'see C:\\Users\\Zoë Åsa 김민수\\repo', 'see ~\\repo', 'C:\\Users\\Zoë Åsa 김민수'],
  ['구분자 없는 끝', String.raw`home C:\Users\ab+Smith`, 'home ~', String.raw`C:\Users\ab+Smith`],
  ['UNC', String.raw`see \\nas\share\Users\O''Brien\a.ts`, String.raw`see ~\a.ts`, String.raw`\\nas\share\Users\O''Brien`],
  ['WSL 마운트', "see /mnt/c/Users/ab;Smith/a.ts", 'see ~/a.ts', 'C:\\Users\\ab;Smith'],
  ['WSL UNC', String.raw`see \\wsl$\Ubuntu\mnt\c\Users\ab=Smith\a.ts`, String.raw`see ~\a.ts`, String.raw`C:\Users\ab=Smith`],
  ['도메인 계정', String.raw`as DESKTOP-ABC1234\O''Brien+x\repo`, String.raw`as <domain-account>\repo`, String.raw`C:\Users\O''Brien+x`],
  ['리뷰가 인용한 ~ 형식', "see ~''Brien/repo/a.ts", 'see ~/repo/a.ts', "/home/''Brien"],
  ['POSIX 홈', 'see /home/ab+Smith/repo', 'see ~/repo', '/home/ab+Smith'],
  // Linux 홈 폴더 이름에는 Windows에서 금지된 글자도 쓸 수 있다. 그 글자에서 이름을 끊지 않는다(끝의 닫는 따옴표만 남김).
  ['POSIX 홈 Windows 금지 글자', 'see /home/ab*Smith|x?y/repo and "/home/Smithers" ok', 'see ~/repo and "~" ok', '/home/ab*Smith|x?y'],
  ['~ 형식 Windows 금지 글자', 'see ~ab"Smith>x/repo', 'see ~/repo', '/home/ab"Smith>x'],
  ['JSON 유니코드 이스케이프 이름 글자', String.raw`see C:\u005cUsers\u005cO\u0027\u0027Brien\u005crepo`, String.raw`see ~\u005crepo`, String.raw`C:\Users\O''Brien`],
  ['URL 인코딩 이름 글자', 'see C%3A%5CUsers%5Cab%2BSmith%5Crepo', 'see ~%5Crepo', String.raw`C:\Users\ab+Smith`],
  ['HTML 엔티티 이름 글자', 'see C&#58;&#92;Users&#92;O&#39;&#39;Brien&#92;repo', 'see ~&#92;repo', String.raw`C:\Users\O''Brien`],
];

test('PR #50 재검토 Medium: 계정 폴더 이름은 다음 구분자까지 전체를 가리고, 이 기기 홈을 줘도 최종 검사가 조각을 찾는다', async t => {
  for (const [name, input, expected, home] of accountFolderCases) {
    await t.test(name, () => {
      const result = redactForPosting(input);
      assert.equal(result.text, expected);
      for (const fragment of ['Brien', 'Smith', 'Neil', 'Mary', 'Zoë', 'Åsa', '김민수']) assert.ok(!result.text.includes(fragment), `${name}: ${fragment}`);
      assert.equal(redactForPosting(result.text).text, result.text, '멱등');
      const local = localIdentifiers({ homeDir: home, hostname: null });
      assert.deepEqual(privacyFindings(result.text, { local }), {}, '비식별화 뒤 최종 검사 통과');
      assert.ok(privacyKinds(privacyFindings(input)).length > 0, '원문은 차단 대상');
    });
  }
  await t.test('이전 규칙이 남기던 조각은 이 기기 홈 검사가 찾는다(보조 차단)', () => {
    // 이름을 바꾼 폴더·작은따옴표 이름은 문장 부호에서 나눈 조각도 찾는다. 하이픈·마침표·밑줄로는 나누지 않는다(흔한 낱말 오탐 방지).
    const local = localIdentifiers({ homeDir: String.raw`C:\Users\O''Brien+Smithers`, hostname: null });
    assert.deepEqual(privacyFindings("left ~''Brien and ~+Smithers", { local }), { 'local-account': 2 });
    const hyphen = localIdentifiers({ homeDir: '/home/code-reviewer', hostname: null });
    assert.deepEqual(privacyFindings('the reviewer said', { local: hyphen }), {});
    assert.deepEqual(privacyFindings('ran as code-reviewer', { local: hyphen }), { 'local-account': 1 });
  });
});

test('PR #50 재검토: 계정이 아닌 경로·주소·근사값 표기는 가리지 않는다(과도한 비식별화 방지)', () => {
  const kept = [
    '.github/scripts/review-privacy.mjs:27-30 and src/home/x.ts and docs/Users/guide.md',
    'git@github.com:owner/repo.git and ssh://git@github.com/owner/repo.git',
    'https://github.com/owner/repo/blob/main/src/a.ts#L3',
    '~/.codex/config.toml and ~\\AppData is the home itself',
    'about ~200ms/frame and ~1.5x/2x faster',
    String.raw`C:\Program Files\nodejs\node.exe and D:\repo\src\a.ts`,
    String.raw`C:\Users\ alone and C:\Users\ ends`,
  ];
  for (const text of kept) {
    assert.equal(redactForPosting(text).text, text, text);
    assert.deepEqual(privacyFindings(text), {}, text);
  }
});

// 고정 시드 조합 검사: 지원하는 경로 형식 × 이름 × 끝 표현 × 인코딩에서 계정 이름의 글자 조각이 하나도 남지 않아야 한다.
// 이름에는 Windows 폴더 이름에 쓸 수 있는 문장 부호·공백·유니코드를 섞고(쓸 수 없는 : * ? " < > | 와 구분자는 제외),
// 글자 조각은 주변 글과 겹치지 않도록 `Qx`로 시작한다.
const seededRandom = seed => () => {
  seed = (seed + 0x6D2B79F5) | 0;
  let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
};
const fuzzPunctuation = ["'", "''", '+', ',', ';', '=', '[', ']', '(', ')', '&', '!', '#', '$', '%', '@', '^', '{', '}', '~', '-', '.', '_', '`'];
const fuzzLetters = ['ab', 'Rk', 'zé', 'Øm', '김', 'Жд', 'nn'];
function fuzzName(random, { spaces }) {
  const pick = list => list[Math.floor(random() * list.length)];
  const words = spaces ? 1 + Math.floor(random() * 4) : 1;
  const parts = [];
  for (let index = 0; index < words; index++) {
    let word = random() < 0.3 ? pick(fuzzPunctuation.filter(item => item !== '~')) : '';
    word += `Qx${pick(fuzzLetters)}${pick(fuzzLetters)}`;
    for (let more = Math.floor(random() * 3); more > 0; more--) word += `${pick(fuzzPunctuation)}Qx${pick(fuzzLetters)}`;
    if (random() < 0.3) word += pick(fuzzPunctuation.filter(item => item !== '.'));
    parts.push(word);
  }
  return parts.join(random() < 0.8 ? ' ' : '  ');
}
// [형식, 앞부분(구분자 `\`·`/`는 인코딩 전 표기), 공백 이름 허용, 이 기기 홈으로 볼 경로]
const fuzzFormats = [
  ['드라이브 역슬래시', 'C:\\Users\\', true, name => `C:\\Users\\${name}`],
  ['드라이브 슬래시', 'C:/Users/', true, name => `C:\\Users\\${name}`],
  ['긴 경로 접두', '\\\\?\\C:\\Users\\', true, name => `C:\\Users\\${name}`],
  ['file URI', 'file:///C:/Users/', true, name => `C:\\Users\\${name}`],
  ['UNC 공유', '\\\\nas\\share\\Users\\', true, name => `C:\\Users\\${name}`],
  ['WSL UNC 마운트', '\\\\wsl$\\Ubuntu\\mnt\\c\\Users\\', true, name => `C:\\Users\\${name}`],
  ['WSL 마운트', '/mnt/c/Users/', true, name => `C:\\Users\\${name}`],
  ['Git Bash', '/c/Users/', true, name => `C:\\Users\\${name}`],
  ['macOS', '/Users/', true, name => `/Users/${name}`],
  ['도메인 계정', 'DESKTOP-ABC1234\\', true, name => `C:\\Users\\${name}`],
  ['POSIX 홈', '/home/', false, name => `/home/${name}`],
];
// 끝 표현: [이름, 경로 앞 글, 경로 뒤 글]. 경로 뒤 글에는 이름 조각과 겹치는 글자가 없다.
const fuzzEndings = [
  ['하위 경로', 'see ', '\\repo\\a.ts:12 next'], ['끝', 'see ', ''], ['문장 끝', 'see ', '. Next one'], ['쉼표 뒤 문장', 'see ', ', then more'],
  ['코드 표기', 'see `', '` ok'], ['작은따옴표', "see '", "' ok"], ['큰따옴표', 'see "', '" ok'], ['굵게', 'see **', '** ok'],
  ['링크', 'see [x](', ') ok'], ['줄바꿈', 'see ', '\nnext line'], ['다른 경로', 'see ', ' C:\\Program Files\\x'],
];
// 인코딩: 경로 전체(앞부분+이름+하위 경로)에 적용한다. 원문 리뷰는 이런 표기로 경로를 인용할 수 있다.
const fuzzEncodings = [
  ['원문', text => text],
  ['JSON 이스케이프', text => JSON.stringify(text).slice(1, -1)],
  ['JSON 유니코드 구분자', text => text.replace(/\\/g, '\\u005c').replace(/\//g, '\\u002f')],
  ['JSON 유니코드 전체', text => text.replace(/[^A-Za-z0-9]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)],
  ['URL 인코딩', text => encodeURIComponent(text)],
  ['이중 URL 인코딩', text => encodeURIComponent(encodeURIComponent(text))],
  ['HTML 엔티티 구분자', text => text.replace(/\\/g, '&#92;').replace(/\//g, '&#47;').replace(/:/g, '&#58;')],
  ['전각 구분자', text => text.replace(/\\/g, '\uFF3C').replace(/\//g, '\uFF0F').replace(/:/g, '\uFF1A')],
];
const fuzzFragments = name => [...name.matchAll(/Qx[\p{L}\p{N}]*/gu)].map(([fragment]) => fragment);

// 실패 기준은 보수적이다: 조각이 남거나, 최종 검사가 차단하거나(지원 형식은 차단 없이 비식별화돼야 함), 멱등이 아니거나, 원문을 못 찾으면 실패다.
test('PR #50 재검토: 고정 시드 조합(형식 11×끝 11×인코딩 8×이름 3, 2,856건)에서 계정 이름 조각이 남지 않고 최종 검사도 통과한다', () => {
  const random = seededRandom(20261217);
  const failures = [];
  let cases = 0;
  for (const [formatName, prefix, spaces, homeOf] of fuzzFormats) {
    for (const [endingName, before, after] of fuzzEndings) {
      for (const [encodingName, encode] of fuzzEncodings) {
        if (formatName === 'POSIX 홈' && /\\/.test(after)) continue;
        for (let repeat = 0; repeat < 3; repeat++) {
          const name = fuzzName(random, { spaces });
          // 하위 경로의 구분자는 형식에 맞춘다(슬래시 형식은 `/repo/a.ts`).
          const tail = /^(?:file|\/|C:\/)/.test(prefix) ? after.replace(/\\/g, '/') : after;
          const path = `${prefix}${name}${tail.startsWith('\\') || tail.startsWith('/') ? tail.split(' ')[0] : ''}`;
          const rest = tail.startsWith('\\') || tail.startsWith('/') ? tail.slice(tail.split(' ')[0].length) : tail;
          const input = `${before}${encode(path)}${rest}`;
          cases++;
          const output = redactForPosting(input).text;
          const left = fuzzFragments(name).filter(fragment => output.includes(fragment));
          const local = localIdentifiers({ homeDir: homeOf(name), hostname: null });
          const blocked = privacyKinds(privacyFindings(output, { local }));
          const problems = [];
          if (left.length) problems.push(`조각 ${left.length}개`);
          if (blocked.length) problems.push(`최종 검사 ${blocked.join(',')}`);
          if (redactForPosting(output).text !== output) problems.push('멱등 아님');
          if (!privacyKinds(privacyFindings(input)).length) problems.push('원문 미검출');
          if (problems.length) failures.push(`${formatName}/${endingName}/${encodingName}: ${problems.join(', ')} :: ${JSON.stringify(input).slice(0, 160)}`);
        }
      }
    }
  }
  assert.equal(cases, 2_856, '조합 수');
  assert.deepEqual(failures.slice(0, 20), [], `실패 ${failures.length}건`);
});

// ---- PR #50 재리뷰(a5ff2e8) Medium: 정규식 역추적 방지 ----------------------------------------------------------------------
// 구분자 토큰이 겹쳐(`\\`를 한 토큰으로도 `\` 두 개로도 읽음) `${sep}+`가 실패할 때 나누는 방법을 모두 시도했다(역슬래시 40개에 5초 초과).
// 같은 점검에서 `file:` 뒤 구분자 반복(`${sep}*${sep}+`)과 `user_id` 뒤 공백(`\s*["']?\s*`)의 제곱 시간도 확인해 함께 고쳤다.
// 측정은 별도 프로세스에서 하고 제한 시간에 강제 종료한다(역추적이 다시 생겨도 테스트 자체는 멈추지 않는다).
// 기준 선정 근거:
// - 입력은 약 16,000자와 4배인 약 64,000자 두 크기로 잰다. 수정 후 로컬(Windows)에서 64,000자 처리는 경로별 최대 약 60ms였다.
// - 절대 기준 1,500ms: 로컬 최댓값의 약 25배 여유(CI 러너가 느리거나 다른 테스트 파일과 동시에 돌아도 넘지 않을 값). 수정 전에는 지수 시간
//   입력이 끝나지 않았고(제한 시간 초과), 제곱 시간 입력은 64,000자에서 5초를 넘었다.
// - 증가 추세 기준 `큰 입력 ≤ 작은 입력 × 8 + 250ms`: 선형이면 약 4배, 제곱이면 약 16배다. 8배는 선형의 잡음·GC를 흡수하고 제곱은 잡는다.
//   250ms는 작은 값(수 ms)에서 타이머 해상도·GC 한 번으로 비율이 크게 흔들리는 것을 흡수한다.
// - 프로세스 전체 제한 60초: 로컬 전체 측정 약 5초의 12배.
const perfInputs = [
  // [이름, 앞부분, 반복 단위, 뒷부분] — 대부분 경로가 완성되지 않는 입력(앞부분은 맞지만 Users·계정이 없음)이다.
  ['드라이브+역슬래시(재리뷰 재현)', 'C:', '\\', 'x'], ['드라이브+슬래시', 'C:', '/', 'x'], ['드라이브+JSON 슬래시', 'C:', '\\/', 'x'],
  ['드라이브+URL', 'C%3A', '%5C', 'x'], ['드라이브+이중 URL', 'C%253A', '%255C', 'x'], ['드라이브+JSON 유니코드', 'C\\u003a', '\\u005c', 'x'],
  ['드라이브+전각', 'C：', '＼', 'x'], ['드라이브+HTML 엔티티', 'C&#58;', '&#92;', 'x'], ['드라이브+혼합 구분자', 'C:', '\\/%5C＼&#92;\\u005c', 'x'],
  ['긴 경로 접두', '\\\\?', '\\', 'x'], ['file URI', 'file:', '/', 'x'], ['file URI JSON', 'file:', '\\/', 'x'],
  ['UNC 호스트', '\\\\nas', '\\', 'x'], ['UNC 여러 칸', '\\\\nas', '\\a', 'x'], ['WSL UNC', '\\\\wsl$\\Ubuntu', '\\', 'x'], ['WSL 마운트', '/mnt/c', '/', 'x'],
  ['POSIX 홈', '/home', '/', ''], ['macOS 볼륨', '/Volumes/disk', '/', 'x'], ['도메인 계정', 'DESKTOP-ABC1234', '\\', ''],
  ['macOS 볼륨+전각', '／Volumes', '＼', 'x'], ['macOS 볼륨 이름 뒤 URL 구분자', '/Volumes/a', '%5C', 'x'],
  ['전각 구분자만', '', '＼', ''], ['엔티티 구분자만', '', '&#92;', ''], ['역슬래시만', '', '\\', ''],
  ['계정 뒤 낱말', 'C:\\Users\\', 'a ', ''], ['~ 반복', '', '~a', ''], ['user_id 뒤 공백', 'user_id', ' ', 'x'],
  ['이메일 도메인', 'a@b', '.c1', ''], ['git 주소 앞부분', 'git@', 'aa.', ''], ['URL 인증 정보', 'a://b:', ':', ''],
  ['인코딩 탐지 사본', '', '%25', ''], ['HTML 엔티티 사본', '', '&amp;', ''],
  // cdb3250 재리뷰 후속(Basic 인증값·이스케이프 슬래시 URL 인증 정보 규칙): 헤더 뒤 공백·따옴표·이스케이프 줄바꿈 반복, 끝나지 않는 값.
  ['Basic 헤더 뒤 공백', 'Authorization:', ' ', 'x'], ['Basic 헤더 이스케이프 따옴표', 'Authorization', '\\"', ':'], ['Basic 이스케이프 줄바꿈', 'Authorization:', '\\n ', 'Basic'],
  ['Basic 값 반복', '', 'Basic aB3 ', ''], ['URL 이스케이프 슬래시', 'a:', '\\/', 'x'],
  // 621c4b7 리뷰 High(짧은 이스케이프 사본·URL 문법 경계): 끝나지 않는 userinfo의 따옴표·`@` 반복, 이스케이프 반복.
  ['URL userinfo 따옴표', 'a://u:', "'", 'x'], ['URL userinfo @', 'a://u:', '@', '/'], ['짧은 이스케이프', '', '\\n\\t', 'x'],
  // e1bba14 리뷰 High(명시 인증 헤더의 짧은 값): 값 앞보기가 낱말·대문자 연속에서 끝까지 읽는 경우, base64 길이가 맞지 않는 값.
  ['명시 Bearer 낱말 값', 'Authorization: Bearer ', 'a', ' '], ['명시 Bearer 대문자 연속', 'Authorization: Bearer x', 'A', ''], ['명시 Basic 길이 불일치', 'Authorization: Basic ', 'A', 'A='],
  // 정상 입력: 완성된 경로·이메일이 섞인 문장.
  ['정상 경로 문장', '', 'see C:\\Users\\tester\\a.ts:3 and /home/dev/x and \\\\nas\\s\\Users\\bob\\y, mail a@example.com. ', ''],
];

test('PR #50 재리뷰 Medium: 구분자 반복·불완전한 경로에서 비식별화·최종 검사·진단 출력이 입력 길이에 비례해 끝난다(별도 프로세스, 강제 종료)', () => {
  const script = String.raw`
    const { redactForPosting, privacyFindings, maskForDisplay } = await import(${JSON.stringify(new URL('./review-privacy.mjs', import.meta.url).href)});
    const time = run => { const start = performance.now(); run(); return performance.now() - start; };
    for (const [name, prefix, unit, suffix] of JSON.parse(process.argv[1])) {
      const sizes = [16_000, 64_000].map(chars => prefix + unit.repeat(Math.ceil(chars / unit.length)) + suffix);
      const row = sizes.map(text => [time(() => redactForPosting(text)), time(() => privacyFindings(text)), time(() => maskForDisplay(text))]);
      // 경로가 완성되지 않는 입력(Users·계정 없음)은 바꾸지 않아야 한다.
      const unchanged = sizes.every(text => redactForPosting(text).text === text);
      process.stdout.write(JSON.stringify({ name, row, unchanged }) + '\n');
    }`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(perfInputs)], {
    encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 1 << 20 });
  const rows = result.stdout.split('\n').filter(Boolean).map(line => JSON.parse(line));
  const stuck = perfInputs[rows.length]?.[0];
  assert.equal(result.status, 0, `측정 프로세스가 끝나지 않았거나 실패: ${stuck ?? '알 수 없음'} (signal ${result.signal})`);
  assert.equal(rows.length, perfInputs.length);
  const paths = ['비식별화', '최종 검사', '진단 출력'];
  const problems = [];
  // 앞 24개(드라이브~역슬래시만)는 경로가 완성되지 않는 입력이다.
  const incomplete = new Set(perfInputs.slice(0, 24).map(([name]) => name));
  for (const { name, row: [small, big], unchanged } of rows) {
    if (incomplete.has(name) && !unchanged) problems.push(`${name}: 경로가 아닌 구분자 반복을 바꿈`);
    paths.forEach((path, index) => {
      if (big[index] > 1_500) problems.push(`${name}/${path}: 64,000자 ${Math.round(big[index])}ms > 1,500ms`);
      if (big[index] > small[index] * 8 + 250) problems.push(`${name}/${path}: 증가 ${Math.round(small[index])}ms → ${Math.round(big[index])}ms`);
    });
  }
  assert.deepEqual(problems, []);
});

test('PR #50 재리뷰 Medium: 구분자 토큰을 하나로 읽도록 바꿔도 JSON 이스케이프·긴 경로 접두·file URI·UNC의 비식별화 결과는 같다', () => {
  const kept = [
    [String.raw`see file:\/\/localhost\/C:\/Users\/tester\/a.ts`, String.raw`see ~\/a.ts`],
    [String.raw`see file:\/\/\/C:\/Users\/tester\/a.ts`, String.raw`see ~\/a.ts`],
    [String.raw`see \\\\?\\C:\\Users\\tester\\a.ts`, String.raw`see ~\\a.ts`],
    [String.raw`see \\\\wsl$\\Ubuntu\\home\\tester\\a`, String.raw`see ~\\a`],
    [String.raw`see \/home\/tester\/a and \/Users\/John Smith\/a`, String.raw`see ~\/a and ~\/a`],
    [String.raw`{"p":"\\\\nas\\share\\Users\\tester\\a"}`, String.raw`{"p":"~\\a"}`],
    ['see file:///mnt/c/Users/tester/a and file:/mnt/c/Users/tester/b', 'see ~/a and ~/b'],
    [String.raw`see DESKTOP-ABC1234\\tester\\x`, String.raw`see <domain-account>\\x`],
    [`user_id = "ab12cd" and user_id  :  "x1yz" and account_id': 'zz99'`, `user_id = "<account-id>" and user_id  :  "<account-id>" and account_id': '<account-id>'`],
    ['/Volumes/My Disk/Users/John Smith/a and ／Volumes／Data／Users／tester／b', '~/a and ~／b'],
    ['/Volumes/a＼b/Users/tester/x and /Volumes/D&amp;E/Users/tester/y', '~/x and ~/y'],
    // 구분자 표기만으로 된 볼륨 이름은 구분자 열에 함께 읽혀 볼륨 이름 없이도 가린다(이전 결과 유지). 볼륨 이름 없는 /Volumes/Users/<계정>도 가린다(가리는 쪽으로만 넓어짐).
    ['/Volumes/＼/Users/tester/x and /Volumes/Users/tester/y', '~/x and ~/y'],
  ];
  for (const [input, expected] of kept) {
    assert.equal(redactForPosting(input).text, expected, input);
    assert.deepEqual(privacyFindings(expected), {}, expected);
  }
  // 구분자만 길게 이어진 글을 바꾸지 않는지는 위 별도 프로세스 측정에서 확인한다(수정 전 코드에서는 이 입력이 끝나지 않아 여기서 실행하면 테스트가 멈춘다).
});

// ---- PR #50 재리뷰(cdb3250) High: 표현 방식이 달라도 Basic 인증값을 찾는다 ---------------------------------------------------------
// 가짜 인증값은 실행 중에 조립한다(실제 인증 정보 아님). 테스트는 값을 디코딩하거나 출력하지 않고, 결과에 원래 base64가 남는지만 본다.
const fakeBasic = Buffer.from([['fake', 'user'].join('-'), ['not', 'a', 'pass'].join('-')].join(':')).toString('base64');
const authHeader = ['Author', 'ization'].join('');
const basicTextCases = [
  ['HTTP 헤더', `${authHeader}: Basic ${fakeBasic}`],
  ['대소문자·공백', `authorization :   basic ${fakeBasic}`],
  ['curl -H', `curl -H "${authHeader}: Basic ${fakeBasic}" https://example.test`],
  ['Proxy 헤더', `Proxy-${authHeader}: Basic ${fakeBasic}`],
  ['JSON(리뷰 지적)', `{"${authHeader}":"Basic ${fakeBasic}"}`],
  ['JSON 공백', `{ "${authHeader}" : "Basic ${fakeBasic}" }`],
  ['작은따옴표 객체', `{'${authHeader}': 'Basic ${fakeBasic}'}`],
  ['이스케이프 JSON', JSON.stringify(JSON.stringify({ [authHeader]: `Basic ${fakeBasic}` }))],
  ['이중 이스케이프 JSON', JSON.stringify(JSON.stringify(JSON.stringify({ [authHeader]: `Basic ${fakeBasic}` })))],
  ['배열 쌍', JSON.stringify([[authHeader, `Basic ${fakeBasic}`]])],
  ['여러 줄', `${authHeader}:\n    Basic ${fakeBasic}`],
  ['이스케이프 줄바꿈', `${authHeader}:\\n  Basic ${fakeBasic}`],
  ['YAML', `headers:\n  ${authHeader}: "Basic ${fakeBasic}"`],
  ['URL 인코딩', `${authHeader}%3A%20Basic%20${fakeBasic}`],
  ['헤더 이름 없는 값', `token was Basic ${fakeBasic} here`],
  ['코드 표기', `\`${authHeader}: Basic ${fakeBasic}\``],
];

test('PR #50 재리뷰 High: Basic 인증값은 헤더·JSON·이스케이프·따옴표·대소문자·줄바꿈 표현이 달라도 최종 검사·진단 마스킹·전송 전 검사에서 막힌다', () => {
  for (const [name, text] of basicTextCases) {
    assert.ok(secretFindings(text)['basic-auth'] >= 1, `${name}: 최종 검사`);
    assert.ok(privacyFindings(text)['basic-auth'] >= 1, `${name}: 게시 검사`);
    assert.ok(!maskForDisplay(text).includes(fakeBasic), `${name}: 화면 출력`);
    assert.ok(!JSON.stringify(maskDeep({ report: text, nested: [{ text }] })).includes(fakeBasic), `${name}: 진단 출력`);
    assert.throws(() => assertNoPrivacy({ result: { report: text } }), error => error.privacy['basic-auth'] >= 1, `${name}: 전송 전 검사`);
  }
  // 객체 키와 값에 나뉜 경우, 중첩 객체·배열, 여러 원소에 나뉜 경우.
  const objects = [
    ['키/값', { headers: { [authHeader]: `Basic ${fakeBasic}` } }],
    ['중첩 배열 쌍', { request: { headers: [[authHeader, `Basic ${fakeBasic}`]] } }],
    ['원소 분리', { lines: [`${authHeader}:`, `Basic ${fakeBasic}`] }],
  ];
  for (const [name, value] of objects) {
    assert.ok(privacyFindingsDeep(value)['basic-auth'] >= 1, `${name}: 검사`);
    assert.ok(!JSON.stringify(maskDeep(value)).includes(fakeBasic), `${name}: 진단 출력`);
    assert.throws(() => assertNoPrivacy(value), error => error.privacy['basic-auth'] >= 1, `${name}: 전송 전 검사`);
  }
  // 오류에는 종류별 개수만 담고 값을 담지 않는다. 디코딩한 사용자 이름도 어디에도 나타나지 않는다.
  try { assertNoPrivacy({ report: basicTextCases[4][1] }); } catch (error) { assert.ok(!JSON.stringify({ message: error.message, privacy: error.privacy }).includes(fakeBasic)); }
  assert.ok(!maskForDisplay(basicTextCases[4][1]).includes('fake-user'));
});

test('PR #50 재리뷰 High: 헤더 이름 없는 Basic 값 규칙은 base64 모양 토큰만 찾고 일반 문장은 그대로 둔다', () => {
  for (const text of ['Basic auth is used', 'basic usage', 'Basic HTTP authentication', 'Basic configuration options', 'Basic and Bearer schemes',
    'the Basic scheme', 'Basic Latin block', 'BASIC programs', 'Basic test passes', 'Basic usage: npm run test', 'Basic JavaScript', 'Basic McDonalds']) {
    assert.deepEqual(secretFindings(text), {}, text);
    assert.equal(maskForDisplay(text), text, text);
  }
});

test('PR #50 재리뷰 후속: Basic 외 기존 인증값 형식도 JSON·이스케이프 JSON·이스케이프 슬래시 표현에서 막힌다', () => {
  const j = (...parts) => parts.join('');
  const body = n => Array.from({ length: n }, (_, i) => 'Qw3rTy7uIoP9aSdF2gHjK5lZxC8vBnM1'[(i * 5 + 1) % 32]).join('');
  const pass = ['n0t', 'Real', 'Pw9'].join('');
  const values = [
    ['github-token', j('gh', 'p_', body(36))], ['api-key', j('sk', '-', body(32))], ['google-api-key', j('AI', 'za', body(35))], ['npm-token', j('np', 'm_', body(36))],
    ['slack-token', j('xo', 'xb-', body(24))], ['aws-key', j('AK', 'IA', 'ABCDEFGHIJKLMNOP')], ['bearer-token', j('Bea', 'rer ', body(32))],
    ['jwt', j('ey', 'J', body(20), '.', 'ey', 'J', body(20), '.', body(20))], ['url-credential', j('https://', 'fakeuser:', pass, '@localhost:8080/x')],
  ];
  for (const [kind, value] of values) {
    for (const text of [value, JSON.stringify({ token: value }), JSON.stringify(JSON.stringify({ token: value })), JSON.stringify(JSON.stringify(JSON.stringify({ token: value })))]) {
      assert.ok(secretFindings(text)[kind] >= 1, `${kind}: ${text.length}`);
      assert.ok(!JSON.stringify(maskDeep({ a: { b: [text] } })).includes(kind === 'url-credential' ? pass : value.split(' ').at(-1)), `${kind}: 진단 출력`);
    }
  }
  // 재현: JSON 이스케이프 슬래시(`:\/\/`)의 URL 인증 정보는 이메일 모양이 아닌 호스트(localhost:8080)에서 어떤 규칙에도 걸리지 않았다.
  // 소스에 인증값 형식 문자열이 생기지 않게 조각을 이어 만든다.
  const escaped = ['{"u":"https:\\/\\/fakeuser:', pass, '@localhost:8080\\/x"}'].join('');
  assert.ok(secretFindings(escaped)['url-credential'] >= 1);
  assert.ok(!maskForDisplay(escaped).includes(pass));
  assert.throws(() => assertNoPrivacy({ r: escaped }), error => error.privacy['url-credential'] >= 1);
});

test('PR #50 재리뷰 후속: 축약·분리로 형식이 깨진 인증값 조각은 원래 문맥(원문·전체 자료)으로 찾아 진단 출력에 남기지 않는다', () => {
  const token = ['gh', 'p_', 'Qw3rTy7uIoP9aSdF2gHjK5lZxC8vBnM1Ab4c'].join('');
  // parser 발췌(197자)처럼 인증값 중간에서 잘린 글: 단독으로는 형식이 깨져 찾을 수 없다.
  const report = `${'x'.repeat(180)} ${token} more words here.`;
  const clipped = `${report.slice(0, 197)}...`;
  assert.deepEqual(secretFindings(clipped), {});
  const printed = JSON.stringify(maskDeep({ excerpt: clipped }, { context: [report] }));
  assert.ok(!printed.includes(token.slice(0, 12)) && !printed.includes(clipped.slice(-12, -3)), printed);
  assert.ok(printed.includes('[출력 생략: 인증값 형식(github-token)'));
  // 여러 원소에 나뉜 경우: 나뉘기 전 글을 context로 넘기면 두 조각 모두 생략한다. context 없이 원소만 있으면 형식으로 찾을 수 없다(한계, 문서 기록).
  const split = JSON.stringify(maskDeep({ lines: [`token ${token.slice(0, 20)}`, `${token.slice(20)} end`] }, { context: [`token ${token} end`] }));
  assert.ok(!split.includes(token.slice(20)) && !split.includes(token.slice(4, 20)), split);
  // 문맥에 인증값이 없으면 일반 글은 그대로 보인다(8자 조각이 우연히 같은 글만 생략될 수 있음: 한계).
  assert.equal(maskDeep({ text: 'plain words only' }, { context: ['nothing secret here'] }).text, 'plain words only');
});

// ---- PR #50 621c4b7 리뷰 High 2건: 이스케이프 공백·URL 인증 정보 경계 ---------------------------------------------------------
// 합성 값(실행 중 조립). 결과에 값의 앞 8자가 남는지만 본다.
const r5Token = ['Qw3rTy7uIoP9aSdF', '2gHjK5lZxC8vBnM1'].join('');
const r5Pass = ['Fa', 'ke', 'Pw', '9x'].join('');
const r5Bearer = ['Bea', 'rer'].join('');
const r5Url = (user, pass, host = 'internalhost') => ['https://', user, ':', pass, '@', host, '/repo'].join('');
const r5Leaks = (text, secret) => text.includes(secret.slice(0, 8));
const r5Blocked = (text, kind, secret) => {
  assert.ok(secretFindings(text)[kind] >= 1, `최종 검사: ${kind}`);
  assert.throws(() => assertNoPrivacy({ report: text }), error => error.privacy[kind] >= 1, `전송 전 검사: ${kind}`);
  assert.ok(!r5Leaks(maskForDisplay(text), secret), `화면 출력: ${kind}`);
  assert.ok(!r5Leaks(JSON.stringify(maskDeep({ a: [{ text }] })), secret), `진단 출력: ${kind}`);
};

test('PR #50 621c4b7 리뷰 High: 이스케이프 공백(`\\t`·`\\n`·`\\r\\n`·이중 이스케이프) 뒤 Bearer 값은 탐지용 사본에서 실제 공백과 같게 찾는다', () => {
  const bs = '\\';
  for (const gap of [`${bs}t`, `${bs}n`, `${bs}r${bs}n`, `${bs}${bs}n`, `${bs}n${bs}t`, ` ${bs}t `, '\t', '\n']) {
    r5Blocked(`header ${r5Bearer}${gap}${r5Token} end`, 'bearer-token', r5Token);
    r5Blocked(JSON.stringify({ Authorization: `${r5Bearer}${gap}${r5Token}` }), 'bearer-token', r5Token);
  }
  // 같은 원인의 인접 변형: 이스케이프 따옴표·슬래시도 같은 사본에서 풀린다.
  r5Blocked(`{\\"u\\":\\"${r5Url('alice', r5Pass).replace(/\//g, '\\/')}\\"}`, 'url-credential', r5Pass);
});

test('PR #50 621c4b7 리뷰 High: URL 인증 정보는 URL 문법 경계로 찾는다(작은따옴표·`@`가 든 사용자 이름·비밀번호, 점 없는 호스트)', () => {
  const cases = [
    ['비밀번호 작은따옴표', r5Url('alice', `pa'${r5Pass}`)], ['사용자 작은따옴표', r5Url("o'neil", r5Pass)],
    ['비밀번호 안 @', r5Url('alice', `p@${r5Pass}`)], ['사용자 안 @', r5Url('al@ice', r5Pass)],
    ['이스케이프 작은따옴표', `'${r5Url('alice', `pa\\'${r5Pass}`)}'`], ['sub-delims', r5Url('alice', `!$&()*+,;=${r5Pass}`)],
    ['점 있는 호스트', r5Url('alice', `pa'${r5Pass}`, 'internal.example.test')], ['포트', r5Url('alice', `pa'${r5Pass}`, 'internalhost:8443')],
  ];
  for (const [name, url] of cases) for (const text of [url, `see "${url}" here`, JSON.stringify({ url })]) {
    assert.ok(secretFindings(text)['url-credential'] >= 1, name);
    assert.throws(() => assertNoPrivacy({ report: text }), error => error.privacy['url-credential'] >= 1, name);
    assert.ok(!r5Leaks(maskForDisplay(text), r5Pass), `${name}: 화면 출력`);
  }
  // 비밀번호 안의 `@` 뒤가 화면 출력에 남지 않는다(마지막 `@`까지 가림).
  assert.ok(!maskForDisplay(r5Url('alice', `p@${r5Pass}`)).includes(r5Pass));
  // 인증 정보가 없는 URL은 찾지 않는다.
  for (const text of ['https://internalhost:8080/path', 'ssh://git@github.com:22/org/repo', 'https://user@internalhost/repo', "it's https://example.test/a'b",
    'git@github.com:org/repo.git', 'printf "a\\nb\\tc"', 'C:\\\\Users\\\\Public\\\\new', 'https://example.test/?q=a:b@c']) {
    assert.equal(secretFindings(text)['url-credential'], undefined, text);
  }
});

// ---- PR #50 e1bba14 리뷰 High(명시 인증 헤더의 짧은 값)·Medium(탐지용 사본에서만 보이는 개인정보의 진단 출력) ------------------------------
// 합성 값(실행 중 조립). 값을 디코딩하거나 출력하지 않고, 결과에 값이 남는지만 본다.
const r6Auth = ['Author', 'ization'].join('');
const r6Basic = Buffer.from(['a', 'b'].join(':')).toString('base64');
const r6Basic2 = Buffer.from(['ab', 'cd'].join(':')).toString('base64');
const r6Bearer = ['Zq', '7', 'Xw', '2k'].join('');

test('PR #50 e1bba14 리뷰 High: 명시적인 Authorization 헤더의 Basic·Bearer 값은 짧아도 모든 경로에서 막고, 헤더 없는 일반 글의 최소 길이와 자리 표시 예외는 유지한다', () => {
  const cases = [
    ['basic-auth', `${r6Auth}: Basic ${r6Basic}`, r6Basic], ['basic-auth', `${r6Auth}: Basic ${r6Basic2}`, r6Basic2],
    ['basic-auth', `Proxy-${r6Auth}: basic ${r6Basic}`, r6Basic], ['bearer-token', `${r6Auth}: Bearer ${r6Bearer}`, r6Bearer],
    ['bearer-token', `curl -H "${r6Auth}: Bearer ${r6Bearer}" https://example.test`, r6Bearer],
  ];
  for (const [kind, header, secret] of cases) {
    for (const text of [header, JSON.stringify({ headers: { [r6Auth]: header.split(': ').at(-1).replace(/"[^"]*$/, '') } }), JSON.stringify(JSON.stringify({ h: header }))]) {
      assert.ok(secretFindings(text)[kind] >= 1, `${kind} 최종 검사: ${text.length}`);
      assert.throws(() => assertNoPrivacy({ report: text }), error => error.privacy[kind] >= 1, `${kind} 전송 전 검사`);
      assert.ok(!maskForDisplay(text).includes(secret), `${kind} 화면 출력`);
      assert.ok(!JSON.stringify(maskDeep({ a: [text] })).includes(secret), `${kind} 진단 출력`);
    }
  }
  // 헤더 이름이 없는 일반 글: 기존 최소 길이(Basic 값 8자, Bearer 20자)를 그대로 둔다.
  for (const text of [`Basic ${r6Basic} here`, `Bearer ${r6Bearer} here`]) assert.deepEqual(secretFindings(text), {}, text);
  // 명백한 자리 표시만 값으로 보지 않는다(값 글자 집합 밖의 표기, `token`, `…_TOKEN`, `xxx`, 마침표만). 값이 없는 헤더도 찾지 않는다.
  for (const value of ['Bearer <token>', 'Bearer $TOKEN', 'Bearer ${TOKEN}', 'Bearer TOKEN', 'Bearer token', 'Bearer Token', 'Bearer YOUR_TOKEN', 'Bearer ACCESS_TOKEN',
    'Bearer xxx', 'Bearer ...', 'Bearer ***', 'Bearer [REDACTED]', 'Bearer {token}', 'Basic <base64>', 'Basic base64(user:pass)', 'Basic xxxx', 'Bearer', 'Basic', '<secret:bearer-token>']) {
    assert.deepEqual(secretFindings(`${r6Auth}: ${value}`), {}, value);
  }
  assert.deepEqual(secretFindings(`the ${r6Auth}: Bearer token header and ${r6Auth} header uses Basic or Bearer`), {});
});

test('PR #50 e1bba14 리뷰 Medium: 탐지용 사본에서만 보이는 이메일·사용자 경로는 진단 출력에서 글 전체를 생략하고, 원문에서 찾은 것은 기존처럼 가린다', () => {
  const j = (...parts) => parts.join('');
  const cases = [
    ['email', j('contact alice', '%40', 'example', '%2E', 'com now'), 'alice'], ['email', j('contact alice', '&#64;', 'example.com now'), 'alice'],
    ['email', j('contact alice', '\\u0040', 'example.com now'), 'alice'], ['user-path', j('C:\\', '%55', 'sers\\qxalice\\repo'), 'qxalice'],
  ];
  for (const [kind, text, secret] of cases) {
    assert.ok(privacyFindings(text)[kind] >= 1, `${kind} 최종 검사`);
    assert.equal(maskForDisplay(text), withheldPersonalText([kind]), `${kind} 화면 출력`);
    const printed = JSON.stringify(maskDeep({ excerpt: text, list: [{ text }] }));
    assert.ok(!printed.includes(secret), `${kind} 진단 출력`);
  }
  // 원문에서 위치를 특정할 수 있으면 글 전체를 생략하지 않고 기존처럼 가린다.
  const plain = 'contact alice@example.com now';
  assert.ok(!maskForDisplay(plain).includes('alice@') && !maskForDisplay(plain).startsWith('[출력 생략'));
  // 개인정보가 없는 글은 그대로 보인다.
  for (const text of ['see %20 and &amp; in docs', 'Contact: support at example dot com', '~/repo/file.mjs']) assert.equal(maskForDisplay(text), text);
});

test('PR #50 e1bba14 후속: 명시적인 Authorization 문맥은 소문자·첫 글자 대문자·1자·낱말 모양 값도 막고, 자리 표시 예외는 명백한 형식에만 둔다', () => {
  const j = (...parts) => parts.join('');
  const values = [['Basic', 'abcd'], ['Basic', 'Wxyz'], ['Basic', j('qw', 'ertyui')], ['Basic', Buffer.from(j('a', ':')).toString('base64')], ['Basic', 'auth'],
    ['Bearer', j('qw', 'erty')], ['Bearer', j('Qw', 'erty')], ['Bearer', 'q'], ['Bearer', j('ab', '-cd')], ['Bearer', 'access_token'], ['Bearer', 'tokens'], ['Bearer', 'TOKEN2'], ['Bearer', 'xx']];
  for (const [scheme, value] of values) {
    for (const text of [`${r6Auth}: ${scheme} ${value}`, `Proxy-${r6Auth}: ${scheme} ${value}`, JSON.stringify({ [r6Auth]: `${scheme} ${value}` }),
      JSON.stringify(JSON.stringify({ h: `${r6Auth}: ${scheme} ${value}` }))]) {
      const kind = scheme === 'Basic' ? 'basic-auth' : 'bearer-token';
      assert.ok(secretFindings(text)[kind] >= 1, `${scheme} ${value.length}자: ${text.length}`);
      assert.throws(() => assertNoPrivacy({ report: text }), error => error.privacy[kind] >= 1);
      assert.ok(!maskForDisplay(text).includes(` ${value}`), `${scheme} ${value.length}자 화면 출력`);
    }
  }
  // 헤더 이름 없는 일반 글의 기존 최소 길이·추정 정책은 그대로다.
  for (const text of ['Basic abcd here', 'Bearer qwerty here', 'Basic auth is used', 'the Bearer token']) assert.deepEqual(secretFindings(text), {}, text);
});

test('PR #50 e1bba14 후속: 진단 출력 재검사도 최종 검사와 같은 기기 정보 규칙(계정·호스트 이름)을 쓰고, 기기 정보는 출력하지 않는다', () => {
  const local = localIdentifiers({ homeDir: 'C:\\Users\\qxacct7', hostname: 'qxhost-77' });
  for (const text of ['The reviewer qxacct7 saw this.', 'Ran on qxhost-77 today.']) {
    assert.ok(privacyKinds(privacyFindings(text, { local })).length, '최종 검사');
    const shown = maskForDisplay(text, { local });
    assert.ok(shown.startsWith('[출력 생략: 개인정보 형식(local-') && !shown.includes('qxacct7') && !shown.includes('qxhost-77'), shown);
    assert.ok(!JSON.stringify(maskDeep({ a: [text] }, { local })).match(/qxacct7|qxhost-77/));
    // 기기 정보를 넘기지 않으면 이전과 같다(호출 쪽에서 넘김).
    assert.equal(maskForDisplay(text), text);
  }
  assert.equal(maskForDisplay('nothing local here', { local }), 'nothing local here');
});
