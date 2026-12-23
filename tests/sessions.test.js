'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { PASSWORD, db, start, stop, reset, api, assertError, createUser } = require('./helpers');

before(start);
after(stop);
beforeEach(reset);

const refresh = (refreshToken) => api('POST', '/auth/refresh', { body: { client: 'mobile', refreshToken } });
const logout = (refreshToken) => api('POST', '/auth/logout', { body: { refreshToken } });
const secondDevice = async ({ email }) => (await api('POST', '/auth/login', { body: { email, password: PASSWORD, client: 'mobile' } })).body;
const me = (token) => api('GET', '/auth/me', { token });
const ageUse = (seconds) => db.query('UPDATE refresh_tokens SET used_at = DATE_SUB(used_at, INTERVAL ? SECOND)', [seconds]);

test('refresh tokens rotate, with a short grace for the old one', async () => {
  const user = await createUser();
  const first = await refresh(user.refreshToken);
  assert.equal(first.status, 200);
  assert.equal(first.body.user.id, user.id);
  assert.notEqual(first.body.refreshToken, user.refreshToken);
  assert.equal((await me(first.body.accessToken)).status, 200);

  await ageUse(20);
  const retry = await refresh(user.refreshToken);
  assert.equal(retry.status, 200);
  assert.equal((await refresh(first.body.refreshToken)).status, 200);
  assert.equal((await refresh(retry.body.refreshToken)).status, 200);
});

test('an old token that comes back late ends its family, but not other devices', async () => {
  const user = await createUser();
  const device = await secondDevice(user);
  const next = (await refresh(user.refreshToken)).body;
  await ageUse(40);
  assertError(await refresh(user.refreshToken), 401, 'SESSION_EXPIRED');
  assertError(await refresh(next.refreshToken), 401, 'SESSION_EXPIRED');
  assertError(await me(next.accessToken), 401, 'UNAUTHENTICATED');
  assert.equal((await me(device.accessToken)).status, 200);
  assert.equal((await refresh(device.refreshToken)).status, 200);
});

test('the grace does not start again with every use', async () => {
  const user = await createUser();
  await refresh(user.refreshToken);
  await ageUse(20);
  await refresh(user.refreshToken);
  await ageUse(20);
  assertError(await refresh(user.refreshToken), 401, 'SESSION_EXPIRED');
});

test('parallel refreshes all succeed', async () => {
  const user = await createUser();
  const answers = await Promise.all(Array.from({ length: 8 }, () => refresh(user.refreshToken)));
  assert.deepEqual(answers.map((answer) => answer.status), Array(8).fill(200));
  assert.equal(new Set(answers.map((answer) => answer.body.refreshToken)).size, 8);
});

test('missing, unknown and expired refresh tokens', async () => {
  const user = await createUser();
  assertError(await refresh(undefined), 401, 'SESSION_EXPIRED');
  assertError(await refresh('unknown'), 401, 'SESSION_EXPIRED');
  assertError(await api('POST', '/auth/refresh'), 401, 'SESSION_EXPIRED');
  await db.query('UPDATE refresh_tokens SET expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 SECOND)');
  assertError(await refresh(user.refreshToken), 401, 'SESSION_EXPIRED');
});

test('sign-out works at once and only for that device', async () => {
  const user = await createUser();
  const other = await secondDevice(user);
  assert.deepEqual((await logout(user.refreshToken)).body, { ok: true });
  assertError(await me(user.token), 401, 'UNAUTHENTICATED');
  assertError(await refresh(user.refreshToken), 401, 'SESSION_EXPIRED');
  assert.equal((await me(other.accessToken)).status, 200);
  assert.equal((await api('POST', '/auth/logout')).status, 200);
});

test('sign-out during refreshes always wins', async () => {
  for (let i = 0; i < 40; i += 1) {
    const user = await createUser();
    const [out, ...refreshed] = await Promise.all([logout(user.refreshToken), refresh(user.refreshToken), refresh(user.refreshToken), refresh(user.refreshToken)]);
    assert.equal(out.status, 200, `round ${i}: ${out.text}`);
    for (const answer of refreshed) {
      assert.ok([200, 401].includes(answer.status), answer.text);
      if (answer.status === 200) assertError(await me(answer.body.accessToken), 401, 'UNAUTHENTICATED');
    }
  }
});

test('a disabled account is out at once', async () => {
  const admin = await createUser({ role: 'admin' });
  const user = await createUser();
  const set = (status) => api('PATCH', `/admin/users/${user.id}`, { token: admin.token, body: { status } });
  assert.equal((await set('disabled')).status, 200);
  assertError(await me(user.token), 401, 'UNAUTHENTICATED');
  assertError(await refresh(user.refreshToken), 401, 'SESSION_EXPIRED');
  assert.equal((await set('active')).status, 200);
  assertError(await me(user.token), 401, 'UNAUTHENTICATED'); // has to sign in again
});

test('access tokens: missing, broken and of another kind', async () => {
  const { email } = await createUser({ verified: false });
  assertError(await me(), 401, 'UNAUTHENTICATED');
  assertError(await me('a.b.c'), 401, 'UNAUTHENTICATED');
  const answer = await api('POST', '/auth/login', { body: { email, password: PASSWORD } });
  assertError(await me(answer.body.error.details.verificationToken), 401, 'UNAUTHENTICATED');
});

test('web keeps the refresh token in a protected cookie, mobile gets it in the answer', async () => {
  const { email } = await createUser();
  const login = (client) => api('POST', '/auth/login', { body: { email, password: PASSWORD, client } });
  const web = await login(undefined);
  assert.equal(web.body.refreshToken, undefined);
  for (const part of [/^sf_refresh=[\w-]+;/, /; HttpOnly/, /; SameSite=Strict/, /; Path=\/api\/v1\/auth(;|$)/, /; Max-Age=2592000(;|$)/]) assert.match(web.cookie, part);
  const mobile = await login('mobile');
  assert.equal(mobile.cookie, null);
  assert.equal(typeof mobile.body.refreshToken, 'string');

  const cookie = `other=1; ${web.cookie.split(';')[0]}`;
  const refreshed = await api('POST', '/auth/refresh', { body: { client: 'web' }, cookie });
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.body.refreshToken, undefined);
  assert.match(refreshed.cookie, /^sf_refresh=/);

  // A script in the page must not get at the cookie's token by calling itself "mobile".
  assertError(await api('POST', '/auth/refresh', { body: { client: 'mobile' }, cookie }), 401, 'SESSION_EXPIRED');

  const out = await api('POST', '/auth/logout', { cookie: refreshed.cookie.split(';')[0] });
  assert.match(out.cookie, /^sf_refresh=;.*Expires=Thu, 01 Jan 1970/);
  assertError(await me(refreshed.body.accessToken), 401, 'UNAUTHENTICATED');
});

test('the cookie is Secure in production', () => {
  const script = `
    const server = require('./src/app').createApp().listen(0, '127.0.0.1', async () => {
      const answer = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/auth/logout', { method: 'POST' });
      console.log(answer.headers.get('set-cookie'));
      process.exit(0);
    });`;
  const settings = { NODE_ENV: 'production', APP_URL: 'https://example.test', SMTP_HOST: 'smtp.invalid', SMTP_USER: 'x', SMTP_PASSWORD: 'x', MAIL_FROM: 'x@example.test' };
  const child = spawnSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env: { ...process.env, ...settings }, encoding: 'utf8', timeout: 20000 });
  assert.match(child.stdout, /HttpOnly; Secure; SameSite=Strict/, child.stderr);
});
