'use strict';

const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const { store, data, start, stop, reset, api, createUser } = require('./helpers');

const { before, after, beforeEach } = nodeTest;
const test = data.usesMongo ? nodeTest.test : nodeTest.test.skip;

before(start);
after(stop);
beforeEach(reset);

test('the records of the first version are completed once and work like all others', async () => {
  const createdAt = new Date('2024-03-05T10:20:30Z');
  const old = (name, changes) => ({
    name, phone: '7700 900123', address: '1 Example Street, London E1 6BG', latitude: 51.5168, longitude: -0.0743, postcode: '',
    areas: ['Bow'], availableDays: ['Monday'], timeSlots: ['Morning'], isAvailable: true, createdAt, __v: 0, ...changes,
  });
  await store.database().collection('surveyors').insertMany([old('Ann'), old('Bob', { phone: '+44 7700 900 123', postcode: 'e20aa' })]);
  const log = [];
  await store.prepare({ log: (line) => log.push(line), statusOnly: true });
  assert.match(log.join(), /2 listings/);
  assert.equal((await store.database().collection('surveyors').findOne({ name: 'Ann' })).status, undefined);
  await store.prepare({ log: () => {} });

  const { token } = await createUser({ role: 'admin' });
  const list = async () => (await api('GET', '/admin/surveyors', { token })).body.surveyors;
  const [ann, bob] = await list();
  assert.deepEqual([ann.phone, ann.postcode, ann.status, ann.version, ann.ownerEmail], ['7700 900123', '', 'approved', 1, null]);
  assert.deepEqual([bob.phone, bob.postcode], ['+44 7700 900 123', 'e20aa']);
  const { results } = (await api('GET', '/search?q=E1', { token })).body;
  assert.deepEqual(results.map((item) => item.postcodeArea).sort(), ['', 'E2']); // never the whole postcode
  assert.deepEqual(results.map((item) => item.phone), ['07700900123', '07700900123']);

  await api('PATCH', `/admin/surveyors/${ann.id}/availability`, { token, body: { isAvailable: false } });
  await store.prepare({ log: () => {} });
  assert.equal((await list())[0].isAvailable, false);
});

test('old records without days and times are shown and found with the defaults of the first version', async () => {
  await store.database().collection('surveyors').insertOne({
    name: 'Cat', phone: '07700900123', address: '1 Example Street, London E1 6BG', latitude: 51.5168, longitude: -0.0743, postcode: 'E1 6BG',
    isAvailable: true, createdAt: new Date(), __v: 0,
  });
  await store.prepare({ log: () => {} });
  const { token } = await createUser({ role: 'admin' });
  const [cat] = (await api('GET', '/admin/surveyors', { token })).body.surveyors;
  assert.deepEqual([cat.areas, cat.availableDays, cat.timeSlots], [[], ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], ['Morning', 'Evening']]);

  const found = async (filter) => (await api('GET', `/search?q=E1${filter}`, { token })).body.results.length;
  assert.deepEqual(await Promise.all(['', '&day=Friday', '&day=Sunday', '&slot=Evening', '&slot=Afternoon', '&day=Monday&slot=Morning'].map(found)), [1, 1, 0, 1, 0, 1]);
  assert.equal('availableDays' in (await store.database().collection('surveyors').findOne({ name: 'Cat' })), false); // the record stays as it was
});
