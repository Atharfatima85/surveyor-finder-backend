'use strict';

// Must be loaded before anything from src/: the configuration is read only once.
process.env.NODE_ENV = 'test';
process.env.DB_NAME ||= 'surveyor_finder_test';
// TEST_MONGODB_URI runs the same tests on MongoDB. MONGODB_URI itself is never used: it may be the live database.
process.env.MONGODB_URI = process.env.TEST_MONGODB_URI || '';
const databaseName = process.env.MONGODB_URI ? new URL(process.env.MONGODB_URI).pathname : process.env.DB_NAME;
if (!databaseName.includes('_test')) throw new Error('Tests only run against a database with "_test" in its name.');

const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const store = require('../src/store');
const data = require('./data');
const { createApp } = require('../src/app');
const sessions = require('../src/services/sessions');
const geoService = require('../src/services/geo');
const { outbox } = require('../src/services/mailer');

const PASSWORD = 'Passw0rd-one';

// What the fake location services answer. A test may replace any of these.
const geo = {};
function resetGeo() {
  Object.assign(geo, {
    postcodes: { 'E1 6BG': [51.5168, -0.0743], 'E2 0AA': [51.527, -0.0555], 'M1 1AE': [53.4774, -2.2309], 'SW1A 1AA': [51.501, -0.1416] },
    outcodes: { E1: [51.517, -0.06] },
    address: () => [],
    osrm: null, // (origins) => ({ distances, durations }); null answers 500
    down: false,
    calls: [],
  });
  geoService.clearCache();
}

const realFetch = global.fetch;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
let base;

global.fetch = async (input, options) => {
  const url = new URL(String(input));
  if (base && url.origin === base) return realFetch(input, options);
  geo.calls.push(url);
  if (geo.down) throw new TypeError('fetch failed');
  if (url.hostname === 'api.postcodes.io') {
    const [, kind, code] = decodeURIComponent(url.pathname).split('/');
    const point = geo[kind][code];
    if (!point) return json(404, { status: 404, error: 'not found' });
    return json(200, { status: 200, result: { [kind === 'postcodes' ? 'postcode' : 'outcode']: code, latitude: point[0], longitude: point[1] } });
  }
  if (url.hostname === 'nominatim.openstreetmap.org') return json(200, geo.address(url.searchParams.get('q')));
  if (url.pathname.startsWith('/table/')) {
    if (!geo.osrm) return json(500, {});
    const origins = decodeURIComponent(url.pathname).split('/').pop().split(';').slice(0, -1).map((pair) => pair.split(',').map(Number));
    return json(200, { code: 'Ok', ...geo.osrm(origins) });
  }
  throw new Error(`Unexpected request to ${url.hostname}`);
};

let server;

async function start() {
  await store.prepare({ log: () => {} });
  await new Promise((resolve, reject) => {
    server = createApp().listen(0, '127.0.0.1', (error) => (error ? reject(error) : resolve()));
  });
  base = `http://127.0.0.1:${server.address().port}`;
  await reset();
}

async function stop() {
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
  }
  await store.close();
}

async function reset() {
  await data.clear();
  outbox.length = 0;
  resetGeo();
}

/** Sends a request and returns { status, body, text, cookie }. `raw` is sent as it is. */
async function api(method, path, { token, cookie, body, raw, headers: extra } = {}) {
  const headers = { ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined || raw !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await response.text();
  return { status: response.status, cookie: response.headers.get('set-cookie'), text, body: text ? JSON.parse(text) : null };
}

function assertError(answer, status, code) {
  assert.equal(answer.status, status, answer.text);
  assert.equal(answer.body.error.code, code);
  assert.equal(typeof answer.body.error.message, 'string');
}

const errorPaths = (answer) => [...new Set(answer.body.error.details.map((item) => item.path))].sort();

let counter = 0;

/** Creates a person directly in the database (cheap password hash) with a signed-in session. */
async function createUser({ name = 'Test Person', email = `person${counter += 1}@example.test`, role = 'user', status = 'active', verified = true } = {}) {
  const id = await data.addUser({ name, email, passwordHash: await bcrypt.hash(PASSWORD, 4), role, status, verified });
  const session = await sessions.createSession(id);
  return { id, email, token: session.accessToken, refreshToken: session.refreshToken };
}

const listingBody = (changes = {}) => ({
  name: 'Sam Surveyor',
  phone: '07700 900123',
  address: '85 Commercial Street, London',
  postcode: 'E1 6BG',
  areas: ['Whitechapel'],
  availableDays: ['Monday', 'Tuesday'],
  timeSlots: ['Morning'],
  isAvailable: true,
  ...changes,
});

const lastMail = (to) => outbox.findLast((mail) => mail.to === to);
const wrongCode = (code) => (code === '000000' ? '111111' : '000000');

async function waitFor(check) {
  for (let i = 0; i < 150; i += 1) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  throw new Error('Timed out while waiting.');
}

module.exports = { PASSWORD, store, data, geo, outbox, start, stop, reset, api, assertError, errorPaths, createUser, listingBody, lastMail, wrongCode, waitFor };
