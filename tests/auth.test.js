'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const { PASSWORD, db, outbox, start, stop, reset, api, assertError, errorPaths, createUser, listingBody, lastMail, wrongCode, waitFor } = require('./helpers');
const { cleanUp } = require('../src/services/cleanup');

before(start);
after(stop);
beforeEach(reset);

const EMAIL = 'ann@example.test';
const post = (path, body, options) => api('POST', `/auth${path}`, { body, ...options });
const signup = (changes) => post('/signup', { name: 'Ann Smith', email: EMAIL, password: PASSWORD, ...changes });
const login = (password = PASSWORD, email = EMAIL) => post('/login', { email, password, client: 'mobile' });
const ageCodes = (minutes) => db.query('UPDATE email_codes SET created_at = DATE_SUB(created_at, INTERVAL ? MINUTE), expires_at = DATE_SUB(expires_at, INTERVAL ? MINUTE)', [minutes, minutes]);

test('sign-up, verification and sign-in', async () => {
  const created = await signup({ email: '  Ann@Example.TEST ', role: 'admin' });
  assert.equal(created.status, 201);
  assert.deepEqual({ ...created.body, verificationToken: typeof created.body.verificationToken }, { verificationToken: 'string', email: EMAIL, emailSent: true });
  const { code } = lastMail(EMAIL);
  assert.match(code, /^\d{6}$/);

  const early = await login();
  assertError(early, 403, 'EMAIL_NOT_VERIFIED');
  assert.equal(early.body.error.details.email, EMAIL);
  assert.equal(outbox.length, 1); // signing in sends no code by itself

  const session = await post('/verify-email', { verificationToken: early.body.error.details.verificationToken, code, client: 'mobile' });
  assert.equal(session.status, 200);
  assert.equal(typeof session.body.user.id, 'string');
  assert.deepEqual({ ...session.body.user, id: 0 }, { id: 0, name: 'Ann Smith', email: EMAIL, role: 'user' });
  assert.equal((await api('GET', '/auth/me', { token: session.body.accessToken })).body.user.email, EMAIL);

  assertError(await post('/verify-email', { verificationToken: created.body.verificationToken, code }), 400, 'INVALID_CODE');
  assertError(await post('/verify-email/resend', { verificationToken: created.body.verificationToken }), 409, 'ALREADY_VERIFIED');
  assert.equal((await login()).status, 200);
  assertError(await signup({ password: 'Another-pass1' }), 409, 'EMAIL_TAKEN');
  assertError(await login('Another-pass1'), 401, 'INVALID_CREDENTIALS');
});

test('sign-up validation', async () => {
  const empty = await post('/signup');
  assertError(empty, 400, 'VALIDATION_ERROR');
  assert.deepEqual(errorPaths(empty), ['email', 'name', 'password']);
  for (const [field, value] of [
    ['name', ' a '], ['name', 'a'.repeat(101)], ['email', 'nope'], ['email', `${'a'.repeat(190)}@example.test`],
    ['password', 'Short1'], ['password', 'onlyletters'], ['password', '1234567890'], ['password', `a1${'é'.repeat(36)}`], ['password', 12345678],
  ]) {
    const answer = await signup({ [field]: value });
    assertError(answer, 400, 'VALIDATION_ERROR');
    assert.deepEqual(errorPaths(answer), [field]);
  }
  assert.equal(outbox.length, 0);
});

test('codes are throttled: one a minute, five an hour', async () => {
  const { verificationToken } = (await signup()).body;
  const first = lastMail(EMAIL).code;
  const resend = () => post('/verify-email/resend', { verificationToken });
  assertError(await resend(), 429, 'CODE_JUST_SENT');

  await ageCodes(2);
  const parallel = await Promise.all([resend(), resend(), resend()]);
  assert.deepEqual(parallel.map((answer) => answer.status).sort(), [200, 429, 429]);
  assert.equal(outbox.length, 2);
  if (first !== lastMail(EMAIL).code) assertError(await post('/verify-email', { verificationToken, code: first }), 400, 'INVALID_CODE');

  for (let i = 0; i < 3; i += 1) {
    await ageCodes(2);
    assert.equal((await resend()).status, 200);
  }
  await ageCodes(2);
  assertError(await resend(), 429, 'TOO_MANY_CODES');
  assert.equal((await signup()).body.emailSent, false);
  assertError(await resend(), 400, 'VERIFICATION_EXPIRED'); // the second sign-up replaced the first
  assertError(await post('/verify-email/resend', { verificationToken: 'nonsense' }), 400, 'VERIFICATION_EXPIRED');
  await ageCodes(60);
  assert.equal((await signup()).body.emailSent, true);
});

test('five wrong tries are remembered and kill the code', async () => {
  const { verificationToken } = (await signup()).body;
  const { code } = lastMail(EMAIL);
  for (let i = 1; i <= 5; i += 1) {
    assertError(await post('/verify-email', { verificationToken, code: wrongCode(code) }), 400, 'INVALID_CODE');
    assert.equal((await db.query('SELECT attempts FROM email_codes'))[0].attempts, i);
  }
  assertError(await post('/verify-email', { verificationToken, code }), 400, 'INVALID_CODE');
});

test('parallel guesses all count, and the fifth try may still be right', async () => {
  const { verificationToken } = (await signup()).body;
  const { code } = lastMail(EMAIL);
  await Promise.all([1, 2, 3, 4].map(() => post('/verify-email', { verificationToken, code: wrongCode(code) })));
  assert.equal((await db.query('SELECT attempts FROM email_codes'))[0].attempts, 4);
  assert.equal((await post('/verify-email', { verificationToken, code })).status, 200);
});

test('a code expires after 15 minutes', async () => {
  const { verificationToken } = (await signup()).body;
  const { code } = lastMail(EMAIL);
  const [row] = await db.query('SELECT TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), expires_at) AS seconds FROM email_codes');
  assert.ok(row.seconds > 880 && row.seconds <= 900, String(row.seconds));
  await ageCodes(16);
  assertError(await post('/verify-email', { verificationToken, code }), 400, 'INVALID_CODE');
});

test('somebody else signing up with my address first gains nothing', async () => {
  const stranger = (await signup({ name: 'Stranger', password: 'Stranger-pass1' })).body;
  const mine = (await signup()).body;
  const { code } = lastMail(EMAIL);
  assertError(await post('/verify-email', { verificationToken: stranger.verificationToken, code }), 400, 'VERIFICATION_EXPIRED');
  assertError(await post('/verify-email/resend', { verificationToken: stranger.verificationToken }), 400, 'VERIFICATION_EXPIRED');
  const session = await post('/verify-email', { verificationToken: mine.verificationToken, code });
  assert.equal(session.status, 200);
  assert.equal(session.body.user.name, 'Ann Smith');
  assertError(await login('Stranger-pass1'), 401, 'INVALID_CREDENTIALS');
  assert.equal((await login()).status, 200);
});

test('parallel sign-ups with one address: a token only confirms the password it came with', async () => {
  for (let round = 0; round < 3; round += 1) {
    await reset();
    const passwords = ['Parallel-pass1', 'Parallel-pass2', 'Parallel-pass3', 'Parallel-pass4'];
    const answers = await Promise.all(passwords.map((password) => signup({ password })));
    assert.deepEqual(answers.map((answer) => answer.status), [201, 201, 201, 201], answers.map((answer) => answer.text).join());
    assert.equal(outbox.length, 1);
    const [{ password_hash: hash }] = await db.query('SELECT password_hash FROM users');
    const { code } = lastMail(EMAIL);
    for (const [index, answer] of answers.entries()) {
      const expected = (await bcrypt.compare(passwords[index], hash)) ? 200 : 400;
      assert.equal((await post('/verify-email', { verificationToken: answer.body.verificationToken, code })).status, expected);
    }
  }
});

test('sign-in errors', async () => {
  await createUser({ email: EMAIL });
  await createUser({ email: 'off@example.test', status: 'disabled' });
  const wrong = await login('Wrong-pass1');
  assertError(wrong, 401, 'INVALID_CREDENTIALS');
  assert.deepEqual((await login(PASSWORD, 'nobody@example.test')).body, wrong.body);
  assertError(await login(PASSWORD, 'off@example.test'), 403, 'ACCOUNT_DISABLED');
  assertError(await login('Wrong-pass1', 'off@example.test'), 401, 'INVALID_CREDENTIALS');
  assertError(await login(''), 400, 'VALIDATION_ERROR');
  assertError(await post('/login', { email: EMAIL, password: PASSWORD, client: 'toaster' }), 400, 'VALIDATION_ERROR');
});

test('a sign-in with the old password that overlaps a password change gets no session', async (t) => {
  const user = await createUser({ email: EMAIL });
  const newHash = await bcrypt.hash('Brand-new-pass1', 4);
  const { compare } = bcrypt;
  t.mock.method(bcrypt, 'compare', async (...args) => {
    const matches = await compare(...args);
    await db.query('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, user.id]);
    return matches;
  });
  assertError(await login(), 401, 'INVALID_CREDENTIALS');
});

test('reset password', async () => {
  const user = await createUser({ email: EMAIL });
  await createUser({ email: 'off@example.test', status: 'disabled' });
  for (const email of [EMAIL, 'nobody@example.test', 'off@example.test']) {
    const answer = await post('/forgot-password', { email });
    assert.deepEqual([answer.status, answer.body], [200, { ok: true }]);
  }
  const { code } = await waitFor(() => lastMail(EMAIL));
  assert.equal((await post('/forgot-password', { email: EMAIL })).status, 200); // throttled, but nobody can tell

  const change = (body) => post('/reset-password', { email: EMAIL, code, password: 'Brand-new-pass1', ...body });
  assertError(await change({ code: wrongCode(code) }), 400, 'INVALID_CODE');
  assert.equal((await db.query('SELECT attempts FROM email_codes'))[0].attempts, 1);
  assertError(await change({ email: 'nobody@example.test' }), 400, 'INVALID_CODE');
  assertError(await change({ password: 'short' }), 400, 'VALIDATION_ERROR');
  assert.deepEqual((await change()).body, { ok: true });
  assertError(await change(), 400, 'INVALID_CODE');
  assert.equal(outbox.length, 1);

  assertError(await api('GET', '/auth/me', { token: user.token }), 401, 'UNAUTHENTICATED');
  assertError(await post('/refresh', { client: 'mobile', refreshToken: user.refreshToken }), 401, 'SESSION_EXPIRED');
  assertError(await login(), 401, 'INVALID_CREDENTIALS');
  assert.equal((await login('Brand-new-pass1')).status, 200);
});

test('a reset confirms the address and ends a stranger\'s sign-up', async () => {
  const { verificationToken } = (await signup({ password: 'Stranger-pass1' })).body;
  const verifyCode = lastMail(EMAIL).code;
  await post('/forgot-password', { email: EMAIL });
  const { code } = await waitFor(() => outbox.find((mail) => mail.subject.startsWith('Reset')));
  assert.equal((await post('/reset-password', { email: EMAIL, code, password: PASSWORD })).status, 200);
  assertError(await post('/verify-email', { verificationToken, code: verifyCode }), 400, 'VERIFICATION_EXPIRED');
  assert.equal((await login()).status, 200);
});

for (const role of ['user', 'admin']) {
  test(`change password signs out every other device (${role})`, async () => {
    const user = await createUser({ email: EMAIL, role });
    const other = (await login()).body;
    const change = (body) => post('/change-password', { currentPassword: PASSWORD, newPassword: 'Brand-new-pass1', client: 'mobile', ...body }, { token: user.token });
    const wrong = await change({ currentPassword: 'Wrong-pass1' });
    assertError(wrong, 400, 'WRONG_PASSWORD');
    assert.deepEqual(errorPaths(wrong), ['currentPassword']);
    assertError(await change({ newPassword: 'short' }), 400, 'VALIDATION_ERROR');
    const changed = await change();
    assert.equal(changed.status, 200);
    assert.equal(changed.body.ok, true);
    assert.equal((await api('GET', '/auth/me', { token: changed.body.accessToken })).status, 200);
    assert.equal((await post('/refresh', { client: 'mobile', refreshToken: changed.body.refreshToken })).status, 200);
    for (const token of [user.token, other.accessToken]) assertError(await api('GET', '/auth/me', { token }), 401, 'UNAUTHENTICATED');
    assertError(await post('/refresh', { client: 'mobile', refreshToken: other.refreshToken }), 401, 'SESSION_EXPIRED');
    assertError(await login(), 401, 'INVALID_CREDENTIALS');
    assert.equal((await login('Brand-new-pass1')).body.user.role, role);
  });
}

test('change name', async () => {
  const { token } = await createUser();
  assert.equal((await api('PATCH', '/auth/me', { token, body: { name: '  New Name ', role: 'admin' } })).body.user.name, 'New Name');
  const { user } = (await api('GET', '/auth/me', { token })).body;
  assert.deepEqual([user.name, user.role], ['New Name', 'user']);
  assertError(await api('PATCH', '/auth/me', { token, body: { name: 'x' } }), 400, 'VALIDATION_ERROR');
});

test('delete account removes everything that belongs to it', async () => {
  const user = await createUser({ email: EMAIL });
  await api('PUT', '/listing', { token: user.token, body: listingBody() });
  await post('/forgot-password', { email: EMAIL });
  await waitFor(() => lastMail(EMAIL));
  assertError(await post('/delete-account', { password: 'Wrong-pass1' }, { token: user.token }), 400, 'WRONG_PASSWORD');
  assert.deepEqual((await post('/delete-account', { password: PASSWORD }, { token: user.token })).body, { ok: true });
  for (const table of ['users', 'surveyors', 'refresh_tokens', 'email_codes']) {
    assert.equal(Number((await db.query(`SELECT COUNT(*) AS total FROM ${table}`))[0].total), 0, table);
  }
  assertError(await api('GET', '/auth/me', { token: user.token }), 401, 'UNAUTHENTICATED');
});

test('the last active administrator cannot delete the account', async () => {
  const one = await createUser({ role: 'admin' });
  await createUser({ role: 'admin', status: 'disabled' });
  const remove = (user) => post('/delete-account', { password: PASSWORD }, { token: user.token });
  assertError(await remove(one), 409, 'LAST_ADMIN');
  const two = await createUser({ role: 'admin' });
  const answers = await Promise.all([remove(one), remove(two)]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 409]);
});

test('unreadable requests', async () => {
  assertError(await api('POST', '/auth/login', { raw: '{"email":' }), 400, 'INVALID_JSON');
  assertError(await api('POST', '/auth/login', { raw: '[]' }), 400, 'VALIDATION_ERROR');
  assertError(await api('POST', '/auth/login', { raw: JSON.stringify({ email: 'a'.repeat(60000) }) }), 413, 'TOO_LARGE');
  assertError(await api('GET', '/nothing-here'), 404, 'NOT_FOUND');
  assert.deepEqual((await api('GET', '/health')).body, { status: 'ok' });
});

test('clean-up removes only what has expired', async () => {
  await createUser({ email: 'old@example.test', verified: false });
  await createUser({ email: 'fresh@example.test', verified: false });
  const kept = await createUser({ email: EMAIL });
  await db.query("UPDATE users SET updated_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 8 DAY) WHERE email IN ('old@example.test', ?)", [EMAIL]);
  await db.query("INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at) VALUES (?, 'x', 'x', DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY))", [kept.id]);
  await cleanUp();
  assert.deepEqual((await db.query('SELECT email FROM users ORDER BY email')).map((user) => user.email), [EMAIL, 'fresh@example.test']);
  assert.equal((await db.query('SELECT id FROM refresh_tokens WHERE user_id = ?', [kept.id])).length, 1);
});
