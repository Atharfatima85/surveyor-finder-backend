'use strict';

/**
 * Applies the files in ./migrations (NNN_name.sql) in order and records each one with a checksum.
 * An applied file must never be edited: add a new migration instead.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./pool');

const DIR = path.join(__dirname, 'migrations');
const LOCK = 'surveyor_finder_migrations';

function readMigrations() {
  return fs.readdirSync(DIR).filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name)).sort().map((version) => {
    const sql = fs.readFileSync(path.join(DIR, version), 'utf8').replace(/\r\n/g, '\n');
    return { version, sql, checksum: crypto.createHash('sha256').update(sql).digest('hex') };
  });
}

async function runMigrations({ log = console.log, statusOnly = false } = {}) {
  const connection = await db.createMigrationConnection();
  try {
    const [[lock]] = await connection.query('SELECT GET_LOCK(?, 30) AS ok', [LOCK]);
    if (Number(lock.ok) !== 1) throw new Error('Another migration is running.');
    await connection.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(191) PRIMARY KEY,
      checksum CHAR(64) NOT NULL,
      applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    const [rows] = await connection.query('SELECT version, checksum FROM schema_migrations');
    const applied = new Map(rows.map((row) => [row.version, row.checksum]));

    for (const { version, sql, checksum } of readMigrations()) {
      if (applied.has(version)) {
        if (applied.get(version) !== checksum) throw new Error(`Migration ${version} was changed after it was applied. Add a new migration instead.`);
        if (statusOnly) log(`applied  ${version}`);
        continue;
      }
      if (statusOnly) {
        log(`pending  ${version}`);
        continue;
      }
      await connection.query(sql);
      await connection.query('INSERT INTO schema_migrations (version, checksum) VALUES (?, ?)', [version, checksum]);
      log(`[migrate] applied ${version}`);
    }
  } finally {
    await connection.end(); // also releases the lock
  }
}

module.exports = { runMigrations };

if (require.main === module) {
  runMigrations({ statusOnly: process.argv.includes('--status') }).catch((error) => {
    console.error(`[migrate] ${error.message}`);
    process.exitCode = 1;
  });
}
