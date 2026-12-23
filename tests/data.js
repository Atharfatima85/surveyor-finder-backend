'use strict';

// What the tests read and change directly in the database, for both databases.
const { getConfig } = require('../src/config/env');
const store = require('../src/store');

const COLLECTIONS = ['surveyors', 'email_codes', 'refresh_tokens', 'rate_limits', 'users'];

function mysql() {
  const { query } = require('../src/db/pool');
  const value = async (sql, params) => Object.values((await query(sql, params))[0])[0];
  return {
    async clear() {
      for (const table of COLLECTIONS) await query(`DELETE FROM ${table}`);
    },
    count: async (table) => Number(await value(`SELECT COUNT(*) FROM ${table}`)),
    async addUser({ name, email, passwordHash, role, status, verified }) {
      const result = await query(
        `INSERT INTO users (name, email, password_hash, role, status, email_verified_at) VALUES (?, ?, ?, ?, ?, ${verified ? 'UTC_TIMESTAMP()' : 'NULL'})`,
        [name, email, passwordHash, role, status]
      );
      return String(result.insertId);
    },
    ageCodes: (minutes) => query('UPDATE email_codes SET created_at = DATE_SUB(created_at, INTERVAL ? MINUTE), expires_at = DATE_SUB(expires_at, INTERVAL ? MINUTE)', [minutes, minutes]),
    wrongTries: () => value('SELECT attempts FROM email_codes'),
    codeSecondsLeft: () => value('SELECT TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), expires_at) FROM email_codes'),
    passwordHash: () => value('SELECT password_hash FROM users'),
    async activateEverybody() {
      await query("UPDATE users SET status = 'active'");
      await query('UPDATE refresh_tokens SET revoked_at = NULL');
    },
    activeUsers: async () => Number(await value("SELECT COUNT(*) FROM users WHERE status = 'active'")),
    ageUsers: (emails, days) => query(`UPDATE users SET updated_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY) WHERE email IN (${emails.map(() => '?').join()})`, [days, ...emails]),
    emails: async () => (await query('SELECT email FROM users ORDER BY email')).map((row) => row.email),
    ageTokenUse: (seconds) => query('UPDATE refresh_tokens SET used_at = DATE_SUB(used_at, INTERVAL ? SECOND)', [seconds]),
    expireTokens: () => query('UPDATE refresh_tokens SET expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 SECOND)'),
    setListings: (status, reason = null) => query('UPDATE surveyors SET status = ?, rejection_reason = ?', [status, reason]),
    listings: async () => (await query('SELECT status, version, latitude FROM surveyors')).map((row) => ({ ...row, latitude: Number(row.latitude) })),
    /** Doubles the listings; the copies lie further north. */
    copyListings: (degrees) => query(
      `INSERT INTO surveyors (name, phone, address, postcode, latitude, longitude, areas, available_days, time_slots, status)
       SELECT 'Copy', phone, address, postcode, latitude + ${degrees}, longitude, areas, available_days, time_slots, status FROM surveyors`
    ),
    hits: async () => (await query('SELECT hits FROM rate_limits ORDER BY hits')).map((row) => Number(row.hits)),
    expireLimits: () => query('UPDATE rate_limits SET resets_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 SECOND)'),
  };
}

function mongo() {
  const collection = (name) => store.database().collection(name);
  const now = () => new Date();
  const earlier = (field, milliseconds) => ({ $cond: [{ $eq: [`$${field}`, null] }, null, { $subtract: [`$${field}`, milliseconds] }] });
  return {
    async clear() {
      for (const name of COLLECTIONS) await collection(name).deleteMany({});
    },
    count: (name) => collection(name).countDocuments(),
    async addUser({ name, email, passwordHash, role, status, verified }) {
      const result = await collection('users').insertOne(
        { name, email, password_hash: passwordHash, role, status, email_verified_at: verified ? now() : null, last_login_at: null, created_at: now(), updated_at: now() }
      );
      return String(result.insertedId);
    },
    ageCodes: (minutes) => collection('email_codes').updateMany({}, [{ $set: { created_at: earlier('created_at', minutes * 60000), expires_at: earlier('expires_at', minutes * 60000) } }]),
    wrongTries: async () => (await collection('email_codes').findOne()).attempts,
    codeSecondsLeft: async () => Math.floor(((await collection('email_codes').findOne()).expires_at - Date.now()) / 1000),
    passwordHash: async () => (await collection('users').findOne()).password_hash,
    async activateEverybody() {
      await collection('users').updateMany({}, { $set: { status: 'active' } });
      await collection('refresh_tokens').updateMany({}, { $set: { revoked_at: null } });
    },
    activeUsers: () => collection('users').countDocuments({ status: 'active' }),
    ageUsers: (emails, days) => collection('users').updateMany({ email: { $in: emails } }, { $set: { updated_at: new Date(Date.now() - days * 86400000) } }),
    emails: async () => (await collection('users').find().sort({ email: 1 }).toArray()).map((user) => user.email),
    ageTokenUse: (seconds) => collection('refresh_tokens').updateMany({}, [{ $set: { used_at: earlier('used_at', seconds * 1000) } }]),
    expireTokens: () => collection('refresh_tokens').updateMany({}, { $set: { expires_at: new Date(Date.now() - 1000) } }),
    setListings: (status, reason = null) => collection('surveyors').updateMany({}, { $set: { status, rejectionReason: reason } }),
    listings: () => collection('surveyors').find().toArray(),
    async copyListings(degrees) {
      const docs = await collection('surveyors').find().toArray();
      await collection('surveyors').insertMany(docs.map(({ _id, ...doc }) => ({ ...doc, name: 'Copy', latitude: doc.latitude + degrees })));
    },
    hits: async () => (await collection('rate_limits').find().sort({ hits: 1 }).toArray()).map((row) => row.hits),
    expireLimits: () => collection('rate_limits').updateMany({}, { $set: { resets_at: new Date(Date.now() - 1000) } }),
  };
}

const usesMongo = Boolean(getConfig().mongoUri);

module.exports = { ...(usesMongo ? mongo() : mysql()), usesMongo };
