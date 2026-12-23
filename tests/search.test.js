'use strict';

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { db, geo, start, stop, reset, api, assertError, createUser, listingBody } = require('./helpers');

before(start);
after(stop);

let admin;
beforeEach(async () => {
  await reset();
  admin = await createUser({ role: 'admin' });
});

const add = async (changes) => {
  const answer = await api('POST', '/admin/surveyors', { token: admin.token, body: listingBody(changes) });
  assert.equal(answer.status, 201, answer.text);
  return answer.body.surveyor;
};
const search = (query) => api('GET', `/search?${new URLSearchParams(query)}`, { token: admin.token });
const names = (answer) => answer.body.results.map((item) => item.name);

test('results hold no address, full postcode, coordinates or e-mail', async () => {
  const owner = await createUser({ email: 'owner@example.test' });
  await api('PUT', '/listing', { token: owner.token, body: listingBody({ address: '12 Secret Lane' }) });
  await db.query("UPDATE surveyors SET status = 'approved'");
  geo.osrm = () => ({ distances: [[1609.344 * 2.04]], durations: [[610]] });
  const answer = await search({ q: 'e2 0aa' });
  assert.equal(answer.status, 200);
  const [{ id, ...result }] = answer.body.results;
  assert.match(id, /^\d+$/);
  assert.deepEqual(result, {
    name: 'Sam Surveyor', phone: '07700900123', postcodeArea: 'E1', areas: ['Whitechapel'], availableDays: ['Monday', 'Tuesday'], timeSlots: ['Morning'],
    distanceMiles: 2, durationMinutes: 10,
  });
  assert.deepEqual([answer.body.place, answer.body.distanceType], ['E2 0AA', 'road']);
  assert.doesNotMatch(answer.text, /Secret|6BG|51\.5|0\.07|@/);
});

test('road distances decide the order', async () => {
  await add({ name: 'Near by air', postcode: 'E1 6BG' });
  await add({ name: 'Near by road', postcode: 'SW1A 1AA' });
  geo.osrm = (origins) => ({ distances: origins.map(([, latitude]) => [latitude === 51.501 ? 3000 : 9000]), durations: origins.map(() => [300]) });
  assert.deepEqual(names(await search({ q: 'E1' })), ['Near by road', 'Near by air']);
});

test('straight-line distances when the routing service fails or knows only some routes', async () => {
  await add({ name: 'Manchester', postcode: 'M1 1AE' });
  await add({ name: 'Bethnal Green', postcode: 'E2 0AA' });
  await add({ name: 'Spitalfields', postcode: 'E1 6BG' });
  const check = async () => {
    const answer = await search({ q: 'E1 6BG' });
    assert.equal(answer.body.distanceType, 'straight');
    assert.deepEqual(names(answer), ['Spitalfields', 'Bethnal Green', 'Manchester']);
    const [zero, near, far] = answer.body.results;
    assert.equal(zero.distanceMiles, 0);
    assert.ok(Math.abs(near.distanceMiles - 1.1) < 0.11, String(near.distanceMiles));
    assert.ok(Math.abs(far.distanceMiles - 163) < 2, String(far.distanceMiles));
    assert.ok(answer.body.results.every((item) => item.durationMinutes === null));
  };
  await check();
  geo.osrm = () => ({ distances: [[1], [2], [null]], durations: [[1], [2], [null]] });
  await check();
});

test('day and time filters', async () => {
  await add({ name: 'Early', availableDays: ['Monday'], timeSlots: ['Morning'] });
  await add({ name: 'Late', availableDays: ['Monday', 'Sunday'], timeSlots: ['Evening'] });
  const found = async (filters) => names(await search({ q: 'E1', ...filters })).sort();
  assert.deepEqual(await found({}), ['Early', 'Late']);
  assert.deepEqual(await found({ day: 'Sunday' }), ['Late']);
  assert.deepEqual(await found({ slot: 'Morning' }), ['Early']);
  assert.deepEqual(await found({ day: 'Monday', slot: 'Evening' }), ['Late']);
  assert.deepEqual(await found({ day: 'Friday' }), []);
  for (const filters of [{ day: 'Mon' }, { slot: 'Night' }]) assertError(await search({ q: 'E1', ...filters }), 400, 'VALIDATION_ERROR');
});

test('pending, rejected, switched-off and disabled people stay hidden', async () => {
  const owner = await createUser();
  await api('PUT', '/listing', { token: owner.token, body: listingBody() });
  const count = async () => (await search({ q: 'E1' })).body.results.length;
  const setAvailable = (isAvailable) => api('PATCH', '/listing/availability', { token: owner.token, body: { isAvailable } });
  const setAccount = (status) => api('PATCH', `/admin/users/${owner.id}`, { token: admin.token, body: { status } });
  for (const [status, expected] of [['pending', 0], ['rejected', 0], ['approved', 1]]) {
    await db.query('UPDATE surveyors SET status = ?', [status]);
    assert.equal(await count(), expected, status);
  }
  await setAvailable(false);
  assert.equal(await count(), 0);
  await setAvailable(true);
  await setAccount('disabled');
  assert.equal(await count(), 0);
  await setAccount('active');
  assert.equal(await count(), 1);
});

test('at most 25, the nearest ones, also with the largest listings', async () => {
  const first = await add({ name: 'Template', areas: Array.from({ length: 20 }, (_, i) => `${i}`.padEnd(60, '家')), address: '家'.repeat(255) });
  for (let batch = 0; batch < 6; batch += 1) {
    await db.query(
      `INSERT INTO surveyors (name, phone, address, postcode, latitude, longitude, areas, available_days, time_slots, status)
       SELECT 'Copy', phone, address, postcode, latitude + ${2 ** batch * 0.01}, longitude, areas, available_days, time_slots, status FROM surveyors`
    );
  }
  const answer = await search({ q: 'E1 6BG' });
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.body.results.length, 25);
  assert.equal(answer.body.results[0].id, first.id);
  const miles = answer.body.results.map((item) => item.distanceMiles);
  assert.deepEqual(miles, [...miles].sort((a, b) => a - b));
  assert.ok(miles.at(-1) < 17, String(miles.at(-1))); // 24 steps of 0.01 degrees
  const list = await api('GET', '/admin/surveyors?page=4', { token: admin.token });
  assert.equal(list.status, 200, list.text);
  assert.deepEqual([list.body.total, list.body.pages, list.body.surveyors.length], [64, 4, 4]);
});

test('places: postcode, half postcode, address, unknown and outage', async () => {
  geo.address = (q) => (q.startsWith('Brick Lane') ? [{ lat: '51.52', lon: '-0.07' }] : []);
  for (const [q, place] of [[' e16bg ', 'E1 6BG'], ['e1', 'E1'], ['Brick Lane', 'Brick Lane'], ['Brick Lane, E1 9ZZ', 'Brick Lane, E1 9ZZ']]) {
    assert.equal((await search({ q })).body.place, place);
  }
  const calls = geo.calls.length;
  await search({ q: 'brick  lane' });
  assert.equal(geo.calls.length, calls); // remembered
  for (const q of ['Atlantis', 'E1 9ZZ']) assertError(await search({ q }), 404, 'PLACE_NOT_FOUND');
  for (const query of [{ q: ' x ' }, {}]) assertError(await search(query), 400, 'VALIDATION_ERROR');
  geo.down = true;
  assertError(await search({ q: 'Somewhere new' }), 503, 'LOCATION_SERVICE_DOWN');
});
