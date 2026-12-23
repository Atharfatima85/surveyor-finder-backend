'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { data } = require('./helpers');
const db = require('../src/db/pool');
const { runMigrations } = require('../src/db/migrate');

after(() => db.close());

const ALL_TABLES = ['email_codes', 'rate_limits', 'refresh_tokens', 'schema_migrations', 'surveyors', 'users'];
const tables = async () => (await db.query('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE()')).map((row) => row.name).sort();

test('migrations build an empty database, run only once and notice edited files', { skip: data.usesMongo && 'MySQL only' }, async () => {
  for (const table of ['surveyors', 'email_codes', 'refresh_tokens', 'users', 'rate_limits', 'schema_migrations']) await db.query(`DROP TABLE IF EXISTS ${table}`);
  const log = [];
  const run = (options) => runMigrations({ log: (line) => log.push(line), ...options });
  await run({ statusOnly: true });
  assert.deepEqual(log.slice(0, 2), ['pending  001_init.sql', 'pending  002_legacy_id.sql']);
  assert.deepEqual(await tables(), ['schema_migrations']);
  const count = log.length;

  log.length = 0;
  await Promise.all([run(), run()]); // two processes starting together
  assert.equal(log.length, count);
  await db.query("INSERT INTO users (name, email, password_hash) VALUES ('A', 'a@example.test', 'x')");
  await run();
  assert.equal(log.length, count);
  assert.equal((await db.query('SELECT id FROM users')).length, 1);
  assert.deepEqual(await tables(), ALL_TABLES);

  const [{ checksum }] = await db.query("SELECT checksum FROM schema_migrations WHERE version = '001_init.sql'");
  await db.query("UPDATE schema_migrations SET checksum = 'x' WHERE version = '001_init.sql'");
  await assert.rejects(run(), /was changed after it was applied/);
  await db.query("UPDATE schema_migrations SET checksum = ? WHERE version = '001_init.sql'", [checksum]);
});

test('the tests refuse any other database', () => {
  const child = spawnSync(process.execPath, ['-e', "require('./tests/helpers')"], { cwd: path.join(__dirname, '..'), env: { ...process.env, TEST_MONGODB_URI: '', DB_NAME: 'surveyor_finder_other' }, encoding: 'utf8' });
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /_test/);
});
