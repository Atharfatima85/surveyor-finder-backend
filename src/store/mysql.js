'use strict';

const db = require('../db/pool');

const PUBLISHED = "s.status = 'approved' AND s.is_available = 1 AND (s.user_id IS NULL OR u.status = 'active')";
const LISTINGS = 'FROM surveyors s LEFT JOIN users u ON u.id = s.user_id';
const like = (text) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;
const keyColumn = (by) => (by === 'owner' ? 'user_id' : 'id');

// MySQL returns JSON columns parsed, MariaDB returns text.
const list = (value) => (typeof value === 'string' ? JSON.parse(value) : value);
const toListing = (row) => ({ ...row, areas: list(row.areas), available_days: list(row.available_days), time_slots: list(row.time_slots) });

const listingValues = (data, place) => [
  data.name, data.phone, data.address, data.postcode, place.latitude, place.longitude,
  JSON.stringify(data.areas), JSON.stringify(data.availableDays), JSON.stringify(data.timeSlots), data.isAvailable ? 1 : 0,
];

/** The functions for one connection: the pool, or a transaction. "lock..." only makes sense in a transaction. */
const make = (run) => ({
  // People
  async userByEmail(email) {
    return (await run('SELECT * FROM users WHERE email = ?', [email]))[0];
  },
  async userById(id) {
    return (await run('SELECT * FROM users WHERE id = ?', [id]))[0];
  },
  async lockUser(id) {
    return (await run('SELECT * FROM users WHERE id = ? FOR UPDATE', [id]))[0];
  },
  async lockUserByEmail(email) {
    return (await run('SELECT * FROM users WHERE email = ? FOR UPDATE', [email]))[0];
  },
  /** Locks in a fixed order, so two of these at the same time cannot block each other. */
  lockUsers: (ids) => run(`SELECT * FROM users WHERE id IN (${ids.map(() => '?').join()}) ORDER BY id FOR UPDATE`, ids),
  async lockActiveAdmins() {
    return (await run("SELECT id FROM users WHERE role = 'admin' AND status = 'active' FOR UPDATE")).length;
  },
  /** The person of a session that has not ended. */
  async sessionUser(userId, familyId) {
    return (await run(
      `SELECT u.* FROM users u
       WHERE u.id = ? AND u.status = 'active' AND u.email_verified_at IS NOT NULL
         AND EXISTS (SELECT 1 FROM refresh_tokens t WHERE t.family_id = ? AND t.user_id = u.id AND t.revoked_at IS NULL)`,
      [userId, familyId]
    ))[0];
  },
  /** An address that was never confirmed belongs to nobody yet, so signing up again starts over. */
  async signUp({ name, email, passwordHash }) {
    await run(
      `INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE
         name = IF(email_verified_at IS NULL, VALUES(name), name),
         password_hash = IF(email_verified_at IS NULL, VALUES(password_hash), password_hash)`,
      [name, email, passwordHash]
    );
    return (await run('SELECT * FROM users WHERE email = ?', [email]))[0];
  },
  confirmUser: (id) => run('UPDATE users SET email_verified_at = COALESCE(email_verified_at, UTC_TIMESTAMP()), last_login_at = UTC_TIMESTAMP() WHERE id = ?', [id]),
  /** False when the password was replaced or the account disabled since the password was compared. */
  async recordLogin(id, passwordHash) {
    const result = await run("UPDATE users SET last_login_at = UTC_TIMESTAMP() WHERE id = ? AND password_hash = ? AND status = 'active'", [id, passwordHash]);
    return result.affectedRows > 0;
  },
  setPassword: (id, passwordHash) => run('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, id]),
  setPasswordAndConfirm: (id, passwordHash) =>
    run('UPDATE users SET password_hash = ?, email_verified_at = COALESCE(email_verified_at, UTC_TIMESTAMP()) WHERE id = ?', [passwordHash, id]),
  setUserName: (id, name) => run('UPDATE users SET name = ? WHERE id = ?', [name, id]),
  setUserStatus: (id, status) => run('UPDATE users SET status = ? WHERE id = ?', [status, id]),
  setUserRole: (id, role) => run('UPDATE users SET role = ? WHERE id = ?', [role, id]),
  /** Sessions, codes and the listing go with it (foreign keys). */
  deleteUser: (id) => run('DELETE FROM users WHERE id = ?', [id]),
  async listUsers({ q, skip, limit }) {
    const where = 'FROM users WHERE (name LIKE ? OR email LIKE ?)';
    const params = [like(q), like(q)];
    const [{ total }] = await run(`SELECT COUNT(*) AS total ${where}`, params);
    const rows = await run(`SELECT id, name, email, role, status, email_verified_at, created_at ${where} ORDER BY id DESC LIMIT ${limit} OFFSET ${skip}`, params);
    return { total: Number(total), rows };
  },

  // Codes sent by e-mail
  /** How many codes were made in the last hour, and the age of the newest in seconds. */
  async recentCodes(userId, purpose) {
    const [row] = await run(
      `SELECT COUNT(*) AS total, MIN(TIMESTAMPDIFF(SECOND, created_at, UTC_TIMESTAMP())) AS newest
       FROM email_codes WHERE user_id = ? AND purpose = ? AND created_at > DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 HOUR)`,
      [userId, purpose]
    );
    return { total: Number(row.total), newestSeconds: Number(row.newest) };
  },
  /** Saves a new code and makes older ones useless. */
  async addCode(userId, purpose, codeHash, ttlMinutes) {
    await run('UPDATE email_codes SET used_at = UTC_TIMESTAMP() WHERE user_id = ? AND purpose = ? AND used_at IS NULL', [userId, purpose]);
    await run(
      'INSERT INTO email_codes (user_id, purpose, code_hash, expires_at) VALUES (?, ?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? MINUTE))',
      [userId, purpose, codeHash, ttlMinutes]
    );
  },
  async lockOpenCode(userId, purpose, maxAttempts) {
    return (await run(
      `SELECT id, code_hash FROM email_codes
       WHERE user_id = ? AND purpose = ? AND used_at IS NULL AND attempts < ? AND expires_at > UTC_TIMESTAMP()
       ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [userId, purpose, maxAttempts]
    ))[0];
  },
  useCode: (id) => run('UPDATE email_codes SET used_at = UTC_TIMESTAMP() WHERE id = ?', [id]),
  countWrongCode: (id) => run('UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?', [id]),

  // Sessions: one row per refresh token, the tokens of one sign-in share a family
  addToken: (userId, familyId, tokenHash, days) =>
    run('INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at) VALUES (?, ?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? DAY))', [userId, familyId, tokenHash, days]),
  /** The token with the status of its owner; both stay locked. */
  async lockToken(tokenHash) {
    const [row] = await run(
      `SELECT t.id, t.user_id, t.family_id, t.revoked_at, t.used_at,
              t.expires_at < UTC_TIMESTAMP() AS expired,
              TIMESTAMPDIFF(SECOND, t.used_at, UTC_TIMESTAMP()) AS used_seconds, u.status
       FROM refresh_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ? FOR UPDATE`,
      [tokenHash]
    );
    return row && { ...row, expired: Boolean(Number(row.expired)), used_seconds: Number(row.used_seconds) };
  },
  markTokenUsed: (id) => run('UPDATE refresh_tokens SET used_at = COALESCE(used_at, UTC_TIMESTAMP()) WHERE id = ?', [id]),
  revokeFamily: (familyId) => run('UPDATE refresh_tokens SET revoked_at = UTC_TIMESTAMP() WHERE family_id = ? AND revoked_at IS NULL', [familyId]),
  revokeUserTokens: (userId) => run('UPDATE refresh_tokens SET revoked_at = UTC_TIMESTAMP() WHERE user_id = ? AND revoked_at IS NULL', [userId]),

  // Listings
  /** Returns the new id, or null when this person has a listing already. */
  async addListing(data, place, { userId, status }) {
    try {
      const result = await run(
        `INSERT INTO surveyors (name, phone, address, postcode, latitude, longitude, areas, available_days, time_slots, is_available, user_id, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [...listingValues(data, place), userId, status]
      );
      return String(result.insertId);
    } catch (error) {
      if (error.code === 'ER_DUP_ENTRY') return null;
      throw error;
    }
  },
  async lockListing(id) {
    return (await run('SELECT * FROM surveyors WHERE id = ? FOR UPDATE', [id])).map(toListing)[0];
  },
  updateListing: (id, data, place, { status, rejectionReason }) =>
    run(
      `UPDATE surveyors SET name = ?, phone = ?, address = ?, postcode = ?, latitude = ?, longitude = ?, areas = ?, available_days = ?, time_slots = ?,
              is_available = ?, status = ?, rejection_reason = ?, version = version + 1 WHERE id = ?`,
      [...listingValues(data, place), status, rejectionReason, id]
    ),
  /** by: 'id' or 'owner'. */
  async findListing(by, value) {
    return (await run(`SELECT s.*, u.email AS owner_email ${LISTINGS} WHERE s.${keyColumn(by)} = ?`, [value])).map(toListing)[0];
  },
  setListingAvailable: (by, value, isAvailable) => run(`UPDATE surveyors SET is_available = ? WHERE ${keyColumn(by)} = ?`, [isAvailable ? 1 : 0, value]),
  async deleteListing(by, value) {
    return (await run(`DELETE FROM surveyors WHERE ${keyColumn(by)} = ?`, [value])).affectedRows > 0;
  },
  /** False when the listing is not at this version any more. */
  async decideListing(id, version, status, rejectionReason) {
    const result = await run('UPDATE surveyors SET status = ?, rejection_reason = ?, version = version + 1 WHERE id = ? AND version = ?', [status, rejectionReason, id, version]);
    return result.affectedRows > 0;
  },
  /** Waiting listings first, then by name. */
  async listListings({ q, status, skip, limit }) {
    const params = [like(q), like(q), like(q)];
    let where = `${LISTINGS} WHERE (s.name LIKE ? OR s.postcode LIKE ? OR s.phone LIKE ?)`;
    if (status) {
      where += ' AND s.status = ?';
      params.push(status);
    }
    const [{ total }] = await run(`SELECT COUNT(*) AS total ${where}`, params);
    const [{ pending }] = await run("SELECT COUNT(*) AS pending FROM surveyors WHERE status = 'pending'");
    const rows = await run(`SELECT s.*, u.email AS owner_email ${where} ORDER BY s.status = 'pending' DESC, s.name, s.id LIMIT ${limit} OFFSET ${skip}`, params);
    return { total: Number(total), pending: Number(pending), rows: rows.map(toListing) };
  },
  /** Published listings, the nearest in a straight line first, with straight_miles. */
  async nearestListings({ latitude, longitude }, { day, slot, limit }) {
    const filters = [];
    let where = PUBLISHED;
    if (day) {
      where += ' AND JSON_CONTAINS(s.available_days, ?)';
      filters.push(JSON.stringify(day));
    }
    if (slot) {
      where += ' AND JSON_CONTAINS(s.time_slots, ?)';
      filters.push(JSON.stringify(slot));
    }
    const rows = await run(
      `SELECT s.*, 3958.8 * 2 * ASIN(SQRT(LEAST(1,
          POW(SIN(RADIANS(s.latitude - ?) / 2), 2) + COS(RADIANS(?)) * COS(RADIANS(s.latitude)) * POW(SIN(RADIANS(s.longitude - ?) / 2), 2)
        ))) AS straight_miles
       ${LISTINGS} WHERE ${where} ORDER BY straight_miles, s.id LIMIT ${limit}`,
      [latitude, latitude, longitude, ...filters]
    );
    return rows.map(toListing);
  },

  // Rate limits
  /** Counts one more hit and returns { hits, seconds } (seconds until the counter starts again). */
  async countHit(id, windowSeconds) {
    await run(
      `INSERT INTO rate_limits (id, hits, resets_at) VALUES (?, 1, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND))
       ON DUPLICATE KEY UPDATE
         hits = IF(resets_at <= UTC_TIMESTAMP(), 1, hits + 1),
         resets_at = IF(resets_at <= UTC_TIMESTAMP(), VALUES(resets_at), resets_at)`,
      [id, windowSeconds]
    );
    const [row] = await run('SELECT hits, TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), resets_at) AS seconds FROM rate_limits WHERE id = ?', [id]);
    return { hits: Number(row?.hits ?? 1), seconds: Number(row?.seconds ?? windowSeconds) };
  },
  takeBackHit: (id) => run('UPDATE rate_limits SET hits = hits - 1 WHERE id = ? AND hits > 0', [id]),
  forgetHits: (id) => run('DELETE FROM rate_limits WHERE id = ?', [id]),

  /** Removes expired sessions, codes and rate limits, and sign-ups whose e-mail address was never confirmed. */
  async cleanUp() {
    await run('DELETE FROM refresh_tokens WHERE expires_at < UTC_TIMESTAMP()');
    await run('DELETE FROM email_codes WHERE created_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY)');
    await run('DELETE FROM rate_limits WHERE resets_at < UTC_TIMESTAMP()');
    await run('DELETE FROM users WHERE email_verified_at IS NULL AND updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 7 DAY)');
  },
  ping: () => run('SELECT 1'),
});

module.exports = {
  ...make(db.query),
  isId: (value) => /^\d{1,18}$/.test(value),
  /** Runs fn(store) in a transaction. It may run again after a conflict, so fn may only touch the database through that store. */
  transaction: (fn) => db.transaction((run) => fn(make(run))),
  prepare: (options) => require('../db/migrate').runMigrations(options),
  close: db.close,
};
