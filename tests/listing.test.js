'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { db, geo, start, stop, reset, api, assertError, errorPaths, createUser, listingBody } = require('./helpers');

before(start);
after(stop);

let user;
beforeEach(async () => {
  await reset();
  user = await createUser();
});

const put = (changes) => api('PUT', '/listing', { token: user.token, body: listingBody(changes) });
const get = async () => (await api('GET', '/listing', { token: user.token })).body.listing;
const setAvailable = (isAvailable) => api('PATCH', '/listing/availability', { token: user.token, body: { isAvailable } });
const setStatus = (status, reason = null) => db.query('UPDATE surveyors SET status = ?, rejection_reason = ?', [status, reason]);

test('create, read, switch off and delete', async () => {
  assert.equal(await get(), null);
  assertError(await setAvailable(false), 404, 'NO_LISTING');
  assertError(await api('DELETE', '/listing', { token: user.token }), 404, 'NO_LISTING');

  const created = await put({ phone: '+44 (0)7700 900-123', postcode: ' e16bg ', timeSlots: ['Evening', 'Morning', 'Evening'], areas: ['Bow', 'Hackney', 'bow', 'Zoë 🏠'] });
  assert.equal(created.status, 201);
  const { id, updatedAt, ...rest } = created.body.listing;
  assert.match(id, /^\d+$/);
  assert.ok(Math.abs(Date.now() - new Date(updatedAt)) < 10000, updatedAt);
  assert.deepEqual(rest, {
    name: 'Sam Surveyor', phone: '07700900123', address: '85 Commercial Street, London', postcode: 'E1 6BG', areas: ['bow', 'Hackney', 'Zoë 🏠'],
    availableDays: ['Monday', 'Tuesday'], timeSlots: ['Morning', 'Evening'], isAvailable: true,
    status: 'pending', rejectionReason: null, version: 1, ownerEmail: user.email,
  });

  const off = (await setAvailable(false)).body.listing;
  assert.deepEqual([off.isAvailable, off.status], [false, 'pending']);
  assertError(await setAvailable('no'), 400, 'VALIDATION_ERROR');
  assert.deepEqual((await api('DELETE', '/listing', { token: user.token })).body, { ok: true });
  assert.equal(await get(), null);
});

test('every field is validated', async () => {
  const empty = await api('PUT', '/listing', { token: user.token, body: {} });
  assertError(empty, 400, 'VALIDATION_ERROR');
  assert.deepEqual(errorPaths(empty), ['address', 'availableDays', 'name', 'phone', 'postcode', 'timeSlots']);

  const invalid = [
    ['name', 'x'], ['name', 'x'.repeat(101)], ['name', null],
    ['phone', '12345'], ['phone', '+1 202 555 0100'], ['phone', '07700 900 12a'], ['phone', '0770090012345'], ['phone', '0000000000'], ['phone', '770090012'], ['phone', '8700900123'], ['phone', 7700900123],
    ['address', '12 A'], ['address', 'x'.repeat(256)],
    ['postcode', 'E1'], ['postcode', 'nonsense'], ['postcode', 'E1 6BG X'], ['postcode', ''],
    ['areas', 'Bow'], ['areas', Array.from({ length: 21 }, (_, i) => `Area ${i}`)], ['areas', [' '], 'areas.0'], ['areas', ['Bow', 'x'.repeat(61)], 'areas.1'],
    ['availableDays', []], ['availableDays', ['Funday'], 'availableDays.0'], ['availableDays', ['monday'], 'availableDays.0'],
    ['timeSlots', []], ['timeSlots', ['Night'], 'timeSlots.0'],
    ['isAvailable', 'yes'], ['isAvailable', 1],
  ];
  for (const [field, value, path = field] of invalid) {
    const answer = await put({ [field]: value });
    assertError(answer, 400, 'VALIDATION_ERROR');
    assert.deepEqual(errorPaths(answer), [path], `${field}: ${answer.text}`);
  }
  assert.equal(await get(), null);
});

test('the usual ways to write a phone number', async () => {
  for (const [written, stored] of [
    ['0044 7700 900123', '07700900123'], ['+447700900123', '07700900123'], ['7700 900123', '07700900123'],
    ['020 7946 0000', '02079460000'], ['01204 52100', '0120452100'], ['(0161) 496.0000', '01614960000'],
  ]) {
    assert.equal((await put({ phone: written })).body.listing?.phone, stored, written);
  }
});

test('the longest allowed values fit, and broken characters are not a server error', async () => {
  const long = { name: 'é'.repeat(100), address: '🏠'.repeat(127), areas: Array.from({ length: 20 }, (_, i) => `${i}`.padEnd(60, 'ß')) };
  const saved = await put(long);
  assert.equal(saved.status, 201, saved.text);
  assert.equal(saved.body.listing.address, long.address);
  assert.deepEqual(saved.body.listing.areas, long.areas);
  const broken = await put({ areas: ['Bow \ud800'] });
  assert.ok(broken.status < 500, broken.text);
});

test('the postcode has to exist, and an outage is not the person\'s mistake', async () => {
  const unknown = await put({ postcode: 'E1 9ZZ' });
  assertError(unknown, 400, 'VALIDATION_ERROR');
  assert.deepEqual(errorPaths(unknown), ['postcode']);
  geo.down = true;
  assertError(await put(), 503, 'LOCATION_SERVICE_DOWN');
  assert.equal(await get(), null);
});

test('only a new name, phone, address or postcode needs approval again', async () => {
  await put();
  for (const changes of [{ areas: ['Bow'] }, { availableDays: ['Friday'] }, { timeSlots: ['Evening'] }, { isAvailable: false }, { phone: '+447700900123' }, { postcode: 'e1 6bg' }]) {
    await setStatus('approved');
    const answer = await put(changes);
    assert.deepEqual([answer.status, answer.body.listing.status], [200, 'approved'], JSON.stringify(changes));
  }
  for (const changes of [{ name: 'sam surveyor' }, { phone: '07700 900124' }, { address: '1 Other Street' }, { postcode: 'E2 0AA' }]) {
    await put();
    await setStatus('approved');
    assert.equal((await put(changes)).body.listing.status, 'pending', JSON.stringify(changes));
  }
  assert.equal(Number((await db.query('SELECT latitude FROM surveyors'))[0].latitude), 51.527);
});

test('a rejected listing goes back to the queue when it is saved', async () => {
  await put();
  await setStatus('rejected', 'Wrong number');
  await setAvailable(false);
  assert.deepEqual([(await get()).status, (await get()).rejectionReason], ['rejected', 'Wrong number']);
  const { listing } = (await put()).body;
  assert.deepEqual([listing.status, listing.rejectionReason], ['pending', null]);
});

test('one listing per person, also when saved several times at once', async () => {
  const answers = await Promise.all([put(), put(), put()]);
  assert.ok(answers.every((answer) => [200, 201, 409].includes(answer.status)), answers.map((answer) => answer.text).join());
  assert.equal(answers.filter((answer) => answer.status === 201).length, 1);
  assert.equal((await db.query('SELECT id FROM surveyors')).length, 1);
  const other = await createUser();
  assert.equal((await api('GET', '/listing', { token: other.token })).body.listing, null);
  assertError(await api('DELETE', '/listing', { token: other.token }), 404, 'NO_LISTING');
  assert.notEqual(await get(), null);
});

test('signing in is required', async () => {
  for (const [method, path] of [['GET', '/listing'], ['PUT', '/listing'], ['PATCH', '/listing/availability'], ['DELETE', '/listing'], ['GET', '/search?q=E1']]) {
    assertError(await api(method, path), 401, 'UNAUTHENTICATED');
  }
});
