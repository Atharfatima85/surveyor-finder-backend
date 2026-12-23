'use strict';

const mysql = require('mysql2/promise');
const { getConfig } = require('../config/env');

let pool;

function connectionOptions() {
  const settings = getConfig().db;
  // MySQL 8 accounts sign in with a key the server sends. Without TLS that is only safe when nobody is in between.
  const local = ['127.0.0.1', 'localhost', '::1'].includes(settings.host);
  return { ...settings, charset: 'utf8mb4', timezone: 'Z', allowPublicKeyRetrieval: local };
}

function getPool() {
  if (!pool) {
    const { vercel } = getConfig();
    // On Vercel many small instances share the database, and an idle one must not hold connections.
    const size = vercel ? { connectionLimit: 3, maxIdle: 1, idleTimeout: 5000 } : { connectionLimit: 10 };
    pool = mysql.createPool({ ...connectionOptions(), ...size, queueLimit: 100, connectTimeout: 10000 });
    if (vercel) require('@vercel/functions').attachDatabasePool(pool.pool);
    // DATETIME columns hold UTC, so every connection is pinned to UTC.
    pool.pool.on('connection', (connection) => connection.query("SET time_zone = '+00:00'"));
  }
  return pool;
}

async function query(sql, params = []) {
  const [rows] = await getPool().execute(sql, params);
  return rows;
}

const RETRYABLE = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);

/** Runs fn(run) in a transaction. A deadlock victim is retried, so fn may only touch the database through run(). */
async function transaction(fn) {
  for (let attempt = 1; ; attempt += 1) {
    const connection = await getPool().getConnection();
    try {
      await connection.beginTransaction();
      const result = await fn(async (sql, params = []) => (await connection.execute(sql, params))[0]);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback().catch(() => {});
      if (!RETRYABLE.has(error.code) || attempt >= 3) throw error;
    } finally {
      connection.release();
    }
  }
}

/** Separate connection that allows multi-statement SQL (migrations only). */
async function createMigrationConnection() {
  const connection = await mysql.createConnection({ ...connectionOptions(), multipleStatements: true });
  await connection.query("SET time_zone = '+00:00'");
  return connection;
}

async function close() {
  const current = pool;
  pool = undefined;
  if (current) await current.end();
}

module.exports = { query, transaction, createMigrationConnection, close };
