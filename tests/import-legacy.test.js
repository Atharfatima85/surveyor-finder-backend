'use strict';

const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PASSWORD, data, start, stop, reset, api, assertError, createUser, listingBody } = require('./helpers');
const db = require('../src/db/pool');

const { before, after, beforeEach } = nodeTest;
const test = data.usesMongo ? nodeTest.test.skip : nodeTest.test; // on MongoDB the old records stay where they are

let folder;
before(async () => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'surveyor-import-'));
  await start();
});
after(async () => {
  await stop();
  fs.rmSync(folder, { recursive: true, force: true });
});
beforeEach(reset);

const EMAIL = 'old-admin@example.test';
const OLD_PASSWORD = 'old-login';
const id = (number) => String(number).padStart(24, 'a');
const record = (number, changes) => ({
  _id: id(number), name: `Made Up ${number}`, phone: '7700 900123', address: '1 Example Street, London E1 6BG', latitude: 51.5, longitude: -0.1,
  areas: ['Bow'], availableDays: ['Tuesday', 'Monday'], timeSlots: ['Morning'], isAvailable: true, createdAt: '2024-03-05T10:20:30.000Z', __v: 0, ...changes,
});

function run(records, env = {}) {
  const file = path.join(folder, 'surveyors.json');
  fs.writeFileSync(file, JSON.stringify(records));
  return spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'import-legacy.js'), file], {
    env: { ...process.env, LEGACY_ADMIN_EMAIL: '', LEGACY_ADMIN_PASSWORD: '', ...env }, encoding: 'utf8', timeout: 20000,
  });
}
const withLogin = { LEGACY_ADMIN_EMAIL: ` ${EMAIL.toUpperCase()} `, LEGACY_ADMIN_PASSWORD: OLD_PASSWORD };
const login = (password) => api('POST', '/auth/login', { body: { email: EMAIL, password } });
const rows = () => db.query('SELECT * FROM surveyors ORDER BY legacy_id');

test('imports records and the old login, which can sign in as administrator', async () => {
  const result = run([record(1), record(2, { postcode: 'e20aa', isAvailable: false })], withLogin);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /2 surveyors added, 0 were already there/);
  assert.ok(!result.stdout.includes(OLD_PASSWORD));

  const [first, second] = await rows();
  assert.deepEqual(
    [first.legacy_id, first.phone, first.postcode, Number(first.latitude), first.status, first.user_id, first.created_at.toISOString()],
    [id(1), '07700900123', 'E1 6BG', 51.5, 'approved', null, '2024-03-05T10:20:30.000Z']
  );
  assert.deepEqual([second.postcode, second.is_available], ['E2 0AA', 0]);

  const session = await login(OLD_PASSWORD);
  assert.equal(session.status, 200, session.text);
  assert.equal(session.body.user.role, 'admin');
  const { surveyors } = (await api('GET', '/admin/surveyors', { token: session.body.accessToken })).body;
  assert.deepEqual(surveyors[0].availableDays, ['Monday', 'Tuesday']);
  const found = (await api('GET', '/search?q=E1', { token: session.body.accessToken })).body.results;
  assert.deepEqual(found.map((item) => item.name), ['Made Up 1']);
});

test('a second run adds only new records and keeps later changes', async () => {
  run([record(1)]);
  await db.query("UPDATE surveyors SET name = 'Changed Here'");
  const result = run([record(1), record(2), record(2)]);
  assert.match(result.stdout, /1 surveyors added, 2 were already there/, result.stderr);
  assert.deepEqual((await rows()).map((row) => row.name), ['Changed Here', 'Made Up 2']);
});

test('one bad record stops the whole import', async () => {
  for (const changes of [{ phone: 'x' }, { _id: 'short' }, { latitude: undefined }, { address: 'No postcode here' }, { availableDays: [] }]) {
    const result = run([record(1), record(2, changes)], withLogin);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Nothing was imported[^]*Made Up 2/);
  }
  // Passes the checks but is refused by the database.
  assert.equal(run([record(1), record(2, { latitude: 5000 })], withLogin).status, 1);
  assert.equal((await rows()).length, 0);
  assert.equal((await db.query('SELECT id FROM users')).length, 0);
});

test('a confirmed account keeps its password and becomes administrator', async () => {
  await createUser({ email: EMAIL, name: 'Existing' });
  for (let i = 0; i < 2; i += 1) assert.equal(run([], withLogin).status, 0);
  assertError(await login(OLD_PASSWORD), 401, 'INVALID_CREDENTIALS');
  const { user } = (await login(PASSWORD)).body;
  assert.deepEqual([user.name, user.role], ['Existing', 'admin']);
});

test('a sign-up nobody confirmed does not keep the old login out', async () => {
  await api('POST', '/auth/signup', { body: { name: 'Stranger', email: EMAIL, password: PASSWORD } });
  assert.equal(run([], withLogin).status, 0);
  assertError(await login(PASSWORD), 401, 'INVALID_CREDENTIALS');
  const answer = await login(OLD_PASSWORD);
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.body.user.role, 'admin');
});

test('listings made here have no old id and do not collide', async () => {
  const users = [await createUser(), await createUser()];
  for (const user of users) assert.equal((await api('PUT', '/listing', { token: user.token, body: listingBody() })).status, 201);
  assert.deepEqual((await rows()).map((row) => row.legacy_id), [null, null]);
});
