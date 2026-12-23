'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { db, geo, outbox, start, stop, reset, api, assertError, createUser, listingBody, lastMail } = require('./helpers');

before(start);
after(stop);

let admin;
beforeEach(async () => {
  await reset();
  admin = await createUser({ role: 'admin', email: 'admin@example.test', name: 'Admin' });
});

const call = (method, path, body) => api(method, `/admin${path}`, { token: admin.token, body });

async function ownedListing(changes) {
  const owner = await createUser();
  const { listing } = (await api('PUT', '/listing', { token: owner.token, body: listingBody(changes) })).body;
  return { owner, listing };
}

test('every administrator address refuses everybody else', async () => {
  const { owner, listing } = await ownedListing();
  const requests = [
    ['GET', '/surveyors'], ['POST', '/surveyors', listingBody()], ['PUT', `/surveyors/${listing.id}`, listingBody()], ['DELETE', `/surveyors/${listing.id}`], ['PATCH', `/surveyors/${listing.id}/availability`, { isAvailable: false }],
    ['POST', `/surveyors/${listing.id}/decision`, { status: 'approved', version: 1 }], ['GET', '/users'], ['PATCH', `/users/${admin.id}`, { status: 'disabled' }], ['GET', '/unknown'],
  ];
  for (const [method, path, body] of requests) {
    assertError(await api(method, `/admin${path}`, { body }), 401, 'UNAUTHENTICATED');
    assertError(await api(method, `/admin${path}`, { body, token: owner.token }), 403, 'FORBIDDEN');
  }
  const rows = await db.query('SELECT status, version FROM surveyors');
  assert.deepEqual(rows.map((row) => [row.status, row.version]), [['pending', 1]]);
  await db.query("UPDATE users SET role = 'user' WHERE id = ?", [admin.id]);
  assertError(await call('GET', '/users'), 403, 'FORBIDDEN'); // a lost role counts at once
});

test('add, change and delete a listing', async () => {
  const created = await call('POST', '/surveyors', listingBody());
  assert.equal(created.status, 201);
  const { id, status, ownerEmail, version } = created.body.surveyor;
  assert.deepEqual([status, ownerEmail, version], ['approved', null, 1]);
  assert.equal((await call('POST', '/surveyors', listingBody())).status, 201); // no owner, so no limit of one
  const changed = (await call('PUT', `/surveyors/${id}`, listingBody({ name: 'Other Name', postcode: 'E2 0AA' }))).body.surveyor;
  assert.deepEqual([changed.name, changed.status, changed.version], ['Other Name', 'approved', 2]);
  assertError(await call('PUT', `/surveyors/${id}`, listingBody({ phone: 'x' })), 400, 'VALIDATION_ERROR');
  assert.deepEqual((await call('DELETE', `/surveyors/${id}`)).body, { ok: true });
  assertError(await call('DELETE', `/surveyors/${id}`), 404, 'NOT_FOUND');
  assertError(await call('PUT', `/surveyors/${id}`, listingBody()), 404, 'NOT_FOUND');
  for (const bad of ['abc', '1%20OR%201=1', '-1', '9'.repeat(30)]) assertError(await call('DELETE', `/surveyors/${bad}`), 404, 'NOT_FOUND');
});

test('changing somebody\'s waiting listing does not approve it', async () => {
  const { listing } = await ownedListing();
  assert.equal((await call('PUT', `/surveyors/${listing.id}`, listingBody({ name: 'Fixed Name' }))).body.surveyor.status, 'pending');
});

test('an administrator switches a listing off and on without touching the rest', async () => {
  const { listing } = await ownedListing();
  const off = await call('PATCH', `/surveyors/${listing.id}/availability`, { isAvailable: false });
  assert.deepEqual([off.status, off.body.surveyor], [200, { ...listing, isAvailable: false, updatedAt: off.body.surveyor.updatedAt }]);
  assert.equal((await call('PATCH', `/surveyors/${listing.id}/availability`, { isAvailable: true })).body.surveyor.isAvailable, true);
  assertError(await call('PATCH', `/surveyors/${listing.id}/availability`, { isAvailable: 'no' }), 400, 'VALIDATION_ERROR');
  assertError(await call('PATCH', '/surveyors/999999999/availability', { isAvailable: true }), 404, 'NOT_FOUND');
});

test('decisions need the version the administrator has read', async () => {
  const { owner, listing } = await ownedListing();
  const decide = (body) => call('POST', `/surveyors/${listing.id}/decision`, body);
  await api('PUT', '/listing', { token: owner.token, body: listingBody({ name: 'Somebody Else' }) });
  assertError(await decide({ status: 'approved', version: listing.version }), 409, 'LISTING_CHANGED');
  assertError(await decide({ status: 'approved' }), 400, 'VALIDATION_ERROR');
  assertError(await decide({ status: 'pending', version: 2 }), 400, 'VALIDATION_ERROR');
  for (const reason of [undefined, '  no  ', 'x'.repeat(501)]) assertError(await decide({ status: 'rejected', version: 2, reason }), 400, 'VALIDATION_ERROR');
  assert.equal(outbox.length, 0);

  const both = await Promise.all([decide({ status: 'approved', version: 2 }), decide({ status: 'approved', version: 2 })]);
  assert.deepEqual(both.map((answer) => answer.status).sort(), [200, 409]);
  assert.equal(outbox.length, 1);
  assert.match(lastMail(owner.email).subject, /live/);

  const rejected = (await decide({ status: 'rejected', version: 3, reason: 'The phone number is wrong' })).body.surveyor;
  assert.deepEqual([rejected.status, rejected.rejectionReason], ['rejected', 'The phone number is wrong']);
  assert.match(lastMail(owner.email).text, /The phone number is wrong/);
  assert.equal((await decide({ status: 'approved', version: 4 })).body.surveyor.rejectionReason, null);
  assertError(await call('POST', '/surveyors/999999999/decision', { status: 'approved', version: 1 }), 404, 'NOT_FOUND');
});

test('listing overview: waiting first, status, search and pages', async () => {
  for (const name of ['Bea', 'Abe']) await call('POST', '/surveyors', listingBody({ name }));
  const { owner } = await ownedListing({ name: 'Zed', phone: '07700 900555' });
  const all = (await call('GET', '/surveyors')).body;
  assert.deepEqual(all.surveyors.map((item) => item.name), ['Zed', 'Abe', 'Bea']);
  assert.deepEqual([all.total, all.page, all.pages, all.pending], [3, 1, 1, 1]);
  assert.deepEqual([all.surveyors[0].ownerEmail, all.surveyors[0].address], [owner.email, listingBody().address]);
  const approved = (await call('GET', '/surveyors?status=approved')).body;
  assert.deepEqual([approved.total, approved.pending], [2, 1]);
  assert.equal((await call('GET', '/surveyors?q=900555')).body.total, 1);
  assert.equal((await call('GET', '/surveyors?q=e1%206')).body.total, 3);
  assert.equal((await call('GET', '/surveyors?page=9')).body.surveyors.length, 0);
  for (const query of ['page=0', 'page=x', 'page=1.5', 'status=other', 'q=a&q=b', `q=${'x'.repeat(101)}`]) assertError(await call('GET', `/surveyors?${query}`), 400, 'VALIDATION_ERROR');
});

test('%, _ and \\ in a search are ordinary characters', async () => {
  for (const name of ['100% Surveys', 'Under_score', 'Back\\slash', 'Plain name']) await call('POST', '/surveyors', listingBody({ name }));
  await createUser({ name: 'Per%cent' });
  const find = async (list, q) => (await call('GET', `/${list}?q=${encodeURIComponent(q)}`)).body[list].map((item) => item.name);
  for (const [q, expected] of [['%', ['100% Surveys']], ['_', ['Under_score']], ['\\', ['Back\\slash']], ["' OR 1=1 --", []]]) {
    assert.deepEqual(await find('surveyors', q), expected, q);
  }
  assert.deepEqual(await find('users', '%'), ['Per%cent']);
});

test('people: list, pages and disabling', async () => {
  for (let i = 0; i < 21; i += 1) await createUser({ name: `Person ${i}`, verified: i !== 20 });
  const first = (await call('GET', '/users')).body;
  assert.deepEqual([first.total, first.page, first.pages, first.users.length], [22, 1, 2, 20]);
  const [{ id, createdAt, email, ...newest }] = first.users;
  assert.deepEqual(newest, { name: 'Person 20', role: 'user', status: 'active', verified: false });
  assert.match(email, /@example\.test$/);
  assert.ok(Math.abs(Date.now() - new Date(createdAt)) < 30000, createdAt);
  assert.equal((await call('GET', '/users?page=2')).body.users.at(-1).name, 'Admin');
  assert.equal((await call('GET', '/users?q=ADMIN@')).body.total, 1);

  assert.equal((await call('PATCH', `/users/${id}`, { status: 'disabled' })).status, 200);
  assert.equal((await call('GET', '/users')).body.users[0].status, 'disabled');
  assertError(await call('PATCH', `/users/${id}`, { status: 'gone' }), 400, 'VALIDATION_ERROR');
  assertError(await call('PATCH', '/users/999999999', { status: 'active' }), 404, 'NOT_FOUND');
  assertError(await call('PATCH', `/users/${admin.id}`, { status: 'disabled' }), 409, 'OWN_ACCOUNT');
  assertError(await call('PATCH', `/users/0${admin.id}`, { status: 'disabled' }), 404, 'NOT_FOUND');
});

test('two administrators who disable each other: one stays', async () => {
  const other = await createUser({ role: 'admin' });
  for (let i = 0; i < 10; i += 1) {
    await db.query("UPDATE users SET status = 'active'");
    await db.query('UPDATE refresh_tokens SET revoked_at = NULL');
    await Promise.all([
      call('PATCH', `/users/${other.id}`, { status: 'disabled' }),
      api('PATCH', `/admin/users/${admin.id}`, { token: other.token, body: { status: 'disabled' } }),
    ]);
    assert.equal((await db.query("SELECT id FROM users WHERE status = 'active'")).length, 1);
  }
});

test('an outage of the location service changes nothing', async () => {
  geo.down = true;
  assertError(await call('POST', '/surveyors', listingBody()), 503, 'LOCATION_SERVICE_DOWN');
  assert.equal((await db.query('SELECT id FROM surveyors')).length, 0);
});
