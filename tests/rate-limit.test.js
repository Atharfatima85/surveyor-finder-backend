'use strict';

process.env.TEST_RATE_LIMITS = '1';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { PASSWORD, start, stop, api, assertError, createUser } = require('./helpers');

before(start);
after(stop);

test('ten wrong passwords lock the address for a while, whatever its spelling', async () => {
  const { email } = await createUser();
  const other = await createUser();
  const login = (password, address = email) => api('POST', '/auth/login', { body: { email: address, password } });
  assert.equal((await login(PASSWORD)).status, 200); // successful sign-ins do not count
  for (let i = 0; i < 10; i += 1) assert.equal((await login('Wrong-pass1', i % 2 ? email : email.toUpperCase())).status, 401);
  assertError(await login(PASSWORD), 429, 'RATE_LIMITED');
  assert.equal((await login(PASSWORD, other.email)).status, 200);
});

test('searches are limited per person', async () => {
  const [one, two] = [await createUser(), await createUser()];
  const search = (user) => api('GET', '/search?q=E1', { token: user.token });
  for (let i = 0; i < 20; i += 1) assert.equal((await search(one)).status, 200);
  assertError(await search(one), 429, 'RATE_LIMITED');
  assert.equal((await search(two)).status, 200);
});

test('sign-ups are limited per network address', async () => {
  const statuses = [];
  for (let i = 0; i < 11; i += 1) statuses.push((await api('POST', '/auth/signup', { body: {} })).status);
  assert.deepEqual(statuses, [...Array(10).fill(400), 429]);
});
