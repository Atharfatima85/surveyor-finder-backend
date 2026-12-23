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
  await store.database().collection('surveyors').insertMany([old('Ann'), old('Bob', { phone: 'ask office', postcode: 'e20aa' })]);
  const log = [];
  await store.prepare({ log: (line) => log.push(line), statusOnly: true });
  assert.match(log.join(), /2 listings/);
  assert.equal((await store.database().collection('surveyors').findOne({ name: 'Ann' })).status, undefined);
  await store.prepare({ log: (line) => log.push(line) });
  assert.match(log.join(), /check the phone number and postcode of Bob/);

  const { token } = await createUser({ role: 'admin' });
  const list = async () => (await api('GET', '/admin/surveyors', { token })).body.surveyors;
  const [ann, bob] = await list();
  assert.deepEqual([ann.phone, ann.postcode, ann.status, ann.version, ann.ownerEmail], ['07700900123', 'E1 6BG', 'approved', 1, null]);
  assert.deepEqual([bob.phone, bob.postcode], ['ask office', 'E2 0AA']);
  assert.equal((await api('GET', '/search?q=E1', { token })).body.results.length, 2);

  await api('PATCH', `/admin/surveyors/${ann.id}/availability`, { token, body: { isAvailable: false } });
  await store.prepare({ log: () => {} });
  assert.equal((await list())[0].isAvailable, false);
});
