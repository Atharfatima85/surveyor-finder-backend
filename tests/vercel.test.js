'use strict';

// How the app behaves on Vercel: several instances, frozen after the answer, requests passed on by the website.
process.env.VERCEL = '1';
process.env.TEST_RATE_LIMITS = '1';
process.env.PROXY_SECRET = 'proxy-secret-for-tests';
process.env.CRON_SECRET = 'cron-secret-for-tests';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { PASSWORD, db, start, stop, reset, api, assertError, createUser, lastMail, waitFor } = require('./helpers');

// Stands in for Vercel: collects what the function asks to wait for.
let waiting = [];
globalThis[Symbol.for('@vercel/request-context')] = { get: () => ({ waitUntil: (promise) => waiting.push(promise) }) };

before(start);
after(stop);
beforeEach(async () => {
  await reset();
  waiting = [];
});

const from = (ip, secret = process.env.PROXY_SECRET) => ({ 'X-Client-IP': ip, 'X-Proxy-Secret': secret });
const signup = (headers) => api('POST', '/auth/signup', { body: {}, headers });

test('limits count per visitor and are kept in the database', async () => {
  for (let i = 0; i < 10; i += 1) assert.equal((await signup(from('203.0.113.1'))).status, 400);
  assertError(await signup(from('203.0.113.1')), 429, 'RATE_LIMITED');
  assert.equal((await signup(from('203.0.113.2'))).status, 400);
  const rows = await db.query('SELECT hits FROM rate_limits ORDER BY hits');
  assert.deepEqual(rows.map((row) => Number(row.hits)), [1, 11]);
  await db.query('UPDATE rate_limits SET resets_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 SECOND)');
  assert.equal((await signup(from('203.0.113.1'))).status, 400);
});

test('an address without the right secret is not believed', async () => {
  assertError(await signup(from('203.0.113.1', 'something else')), 403, 'WRONG_PROXY_SECRET');
  for (let i = 0; i < 10; i += 1) await signup({ 'X-Client-IP': `203.0.113.${i}` });
  assertError(await signup({ 'X-Client-IP': '203.0.113.99' }), 429, 'RATE_LIMITED');
});

test('successful sign-ins are not counted for the e-mail address', async () => {
  const { email } = await createUser();
  for (let i = 0; i < 12; i += 1) {
    assert.equal((await api('POST', '/auth/login', { body: { email, password: PASSWORD } })).status, 200);
    await waitFor(() => waiting.length === i + 1);
    await Promise.all(waiting);
  }
});

test('the function stays alive until the reset mail is sent', async () => {
  const { email } = await createUser();
  assert.equal((await api('POST', '/auth/forgot-password', { body: { email } })).status, 200);
  assert.equal(waiting.length, 1);
  await Promise.all(waiting);
  assert.match(lastMail(email).code, /^\d{6}$/);
});

test('the daily clean-up needs its secret', async () => {
  await db.query("INSERT INTO rate_limits (id, hits, resets_at) VALUES ('old', 1, '2020-01-01')");
  assertError(await api('GET', '/cron/cleanup'), 401, 'UNAUTHORIZED');
  assertError(await api('GET', '/cron/cleanup', { token: 'wrong' }), 401, 'UNAUTHORIZED');
  assert.equal((await api('GET', '/cron/cleanup', { token: process.env.CRON_SECRET })).status, 200);
  assert.deepEqual(await db.query('SELECT id FROM rate_limits'), []);
});
