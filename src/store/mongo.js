'use strict';

const { MongoClient, ObjectId } = require('mongodb');
const { getConfig } = require('../config/env');

/**
 * The same functions as mysql.js, for MongoDB (a replica set, because of the transactions).
 * The collection "surveyors" is the one of the first version and keeps its field names, so nothing had to be moved.
 * A lock is a write to the document: when two transactions touch it, one of them starts again.
 */

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const EARTH_RADIUS_MILES = 3958.8;
const DUPLICATE = 11000;

let client;

function database() {
  if (!client) {
    const { mongoUri, vercel } = getConfig();
    // On Vercel many small instances share the database, and an idle one must not hold connections.
    client = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 10000, ...(vercel ? { maxPoolSize: 5, maxIdleTimeMS: 5000 } : {}) });
    if (vercel) require('@vercel/functions').attachDatabasePool(client);
  }
  return client.db();
}

const isId = (value) => /^[0-9a-f]{24}$/.test(value);
/** Anything that is not an id becomes a new one, which no document has. */
const oid = (value) => new ObjectId(isId(String(value)) ? String(value) : undefined);
const ago = (milliseconds) => new Date(Date.now() - milliseconds);
const containing = (text) => ({ $regex: text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' });
const radians = (degrees) => (degrees * Math.PI) / 180;

const toUser = (doc) => doc && { ...doc, id: String(doc._id) };

// Some records of the first version have no days or times. That version read them as these, without storing them.
const DEFAULT_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const DEFAULT_SLOTS = ['Morning', 'Evening'];
/** Matches the value; null also matches records without the field, for a value that they have by default. */
const has = (value, defaults) => (defaults.includes(value) ? { $in: [value, null] } : value);

const toListing = (doc) => doc && {
  id: String(doc._id),
  user_id: doc.userId ? String(doc.userId) : null,
  name: doc.name,
  phone: doc.phone,
  address: doc.address,
  postcode: doc.postcode,
  latitude: doc.latitude,
  longitude: doc.longitude,
  areas: doc.areas ?? [],
  available_days: doc.availableDays ?? DEFAULT_DAYS,
  time_slots: doc.timeSlots ?? DEFAULT_SLOTS,
  is_available: doc.isAvailable,
  status: doc.status,
  rejection_reason: doc.rejectionReason ?? null,
  version: doc.version,
  created_at: doc.createdAt,
  updated_at: doc.updatedAt,
};

const listingFields = (data, place) => ({
  name: data.name, phone: data.phone, address: data.address, postcode: data.postcode, latitude: place.latitude, longitude: place.longitude,
  areas: data.areas, availableDays: data.availableDays, timeSlots: data.timeSlots, isAvailable: data.isAvailable,
});

const listingKey = (by, value) => ({ [by === 'owner' ? 'userId' : '_id']: oid(value) });

function straightMiles(from, to) {
  const half = Math.sin(radians(to.latitude - from.latitude) / 2) ** 2
    + Math.cos(radians(from.latitude)) * Math.cos(radians(to.latitude)) * Math.sin(radians(to.longitude - from.longitude) / 2) ** 2;
  return EARTH_RADIUS_MILES * 2 * Math.asin(Math.sqrt(Math.min(1, half)));
}

/** The functions for one session (a transaction), or without one. */
function make(session) {
  const users = () => database().collection('users');
  const codes = () => database().collection('email_codes');
  const tokens = () => database().collection('refresh_tokens');
  const listings = () => database().collection('surveyors');
  const limits = () => database().collection('rate_limits');

  const lock = (collection, filter) => collection.findOneAndUpdate(filter, { $inc: { lock: 1 } }, { session, returnDocument: 'after' });
  const setUser = (id, fields) => users().updateOne({ _id: oid(id) }, { $set: { ...fields, updated_at: new Date() } }, { session });
  /** Keeps the first moment, like COALESCE in SQL. */
  const setUserOnce = (id, field, fields) =>
    users().updateOne({ _id: oid(id) }, [{ $set: { [field]: { $ifNull: [`$${field}`, '$$NOW'] }, updated_at: '$$NOW', ...fields } }], { session });

  async function withOwners(docs) {
    const ids = docs.map((doc) => doc.userId).filter(Boolean);
    const owners = ids.length ? await users().find({ _id: { $in: ids } }, { session, projection: { email: 1 } }).toArray() : [];
    const emails = new Map(owners.map((owner) => [String(owner._id), owner.email]));
    return docs.map((doc) => ({ ...toListing(doc), owner_email: emails.get(String(doc.userId)) ?? null }));
  }

  return {
    // People
    userByEmail: async (email) => toUser(await users().findOne({ email }, { session })),
    userById: async (id) => toUser(await users().findOne({ _id: oid(id) }, { session })),
    lockUser: async (id) => toUser(await lock(users(), { _id: oid(id) })),
    lockUserByEmail: async (email) => toUser(await lock(users(), { email })),
    async lockUsers(ids) {
      const found = [];
      for (const id of [...new Set(ids.map(String))].sort()) found.push(toUser(await lock(users(), { _id: oid(id) })));
      return found.filter(Boolean);
    },
    async lockActiveAdmins() {
      return (await users().updateMany({ role: 'admin', status: 'active' }, { $inc: { lock: 1 } }, { session })).matchedCount;
    },
    /** The person of a session that has not ended. */
    async sessionUser(userId, familyId) {
      const [user, token] = await Promise.all([
        users().findOne({ _id: oid(userId), status: 'active', email_verified_at: { $ne: null } }),
        tokens().findOne({ family_id: familyId, user_id: oid(userId), revoked_at: null }, { projection: { _id: 1 } }),
      ]);
      return token ? toUser(user) : undefined;
    },
    /** An address that was never confirmed belongs to nobody yet, so signing up again starts over. */
    async signUp({ name, email, passwordHash }) {
      for (;;) {
        try {
          const now = new Date();
          return toUser(await users().findOneAndUpdate(
            { email, email_verified_at: null },
            {
              $set: { name, password_hash: passwordHash, updated_at: now },
              $setOnInsert: { role: 'user', status: 'active', last_login_at: null, created_at: now },
            },
            { upsert: true, returnDocument: 'after', session }
          ));
        } catch (error) {
          if (error.code !== DUPLICATE) throw error;
          // The address is confirmed, or a parallel sign-up was faster: then this one replaces it.
          const user = await users().findOne({ email }, { session });
          if (user?.email_verified_at) return toUser(user);
        }
      }
    },
    confirmUser: (id) => setUserOnce(id, 'email_verified_at', { last_login_at: '$$NOW' }),
    /** False when the password was replaced or the account disabled since the password was compared. */
    async recordLogin(id, passwordHash) {
      const now = new Date();
      const result = await users().updateOne({ _id: oid(id), password_hash: passwordHash, status: 'active' }, { $set: { last_login_at: now, updated_at: now } }, { session });
      return result.matchedCount > 0;
    },
    setPassword: (id, passwordHash) => setUser(id, { password_hash: passwordHash }),
    setPasswordAndConfirm: (id, passwordHash) => setUserOnce(id, 'email_verified_at', { password_hash: { $literal: passwordHash } }),
    setUserName: (id, name) => setUser(id, { name }),
    setUserStatus: (id, status) => setUser(id, { status }),
    setUserRole: (id, role) => setUser(id, { role }),
    /** Sessions, codes and the listing go with it. */
    async deleteUser(id) {
      await users().deleteOne({ _id: oid(id) }, { session });
      await tokens().deleteMany({ user_id: oid(id) }, { session });
      await codes().deleteMany({ user_id: oid(id) }, { session });
      await listings().deleteMany({ userId: oid(id) }, { session });
    },
    async listUsers({ q, skip, limit }) {
      const filter = { $or: [{ name: containing(q) }, { email: containing(q) }] };
      const [total, rows] = await Promise.all([users().countDocuments(filter), users().find(filter).sort({ _id: -1 }).skip(skip).limit(limit).toArray()]);
      return { total, rows: rows.map(toUser) };
    },

    // Codes sent by e-mail
    /** How many codes were made in the last hour, and the age of the newest in seconds. */
    async recentCodes(userId, purpose) {
      const recent = await codes().find({ user_id: oid(userId), purpose, created_at: { $gt: ago(60 * MINUTE) } }, { session }).sort({ created_at: -1 }).toArray();
      return { total: recent.length, newestSeconds: recent.length ? Math.floor((Date.now() - recent[0].created_at) / 1000) : 0 };
    },
    /** Saves a new code and makes older ones useless. */
    async addCode(userId, purpose, codeHash, ttlMinutes) {
      const now = new Date();
      await codes().updateMany({ user_id: oid(userId), purpose, used_at: null }, { $set: { used_at: now } }, { session });
      await codes().insertOne(
        { user_id: oid(userId), purpose, code_hash: codeHash, attempts: 0, expires_at: new Date(now.getTime() + ttlMinutes * MINUTE), used_at: null, created_at: now },
        { session }
      );
    },
    async lockOpenCode(userId, purpose, maxAttempts) {
      const code = await codes().findOneAndUpdate(
        { user_id: oid(userId), purpose, used_at: null, attempts: { $lt: maxAttempts }, expires_at: { $gt: new Date() } },
        { $inc: { lock: 1 } },
        { session, sort: { created_at: -1 } }
      );
      return code && { id: code._id, code_hash: code.code_hash };
    },
    useCode: (id) => codes().updateOne({ _id: id }, { $set: { used_at: new Date() } }, { session }),
    countWrongCode: (id) => codes().updateOne({ _id: id }, { $inc: { attempts: 1 } }, { session }),

    // Sessions: one document per refresh token, the tokens of one sign-in share a family
    addToken: (userId, familyId, tokenHash, days) => {
      const now = new Date();
      return tokens().insertOne(
        { user_id: oid(userId), family_id: familyId, token_hash: tokenHash, expires_at: new Date(now.getTime() + days * DAY), used_at: null, revoked_at: null, created_at: now },
        { session }
      );
    },
    /** The token with the status of its owner; both stay locked. */
    async lockToken(tokenHash) {
      const token = await lock(tokens(), { token_hash: tokenHash });
      const user = token && await lock(users(), { _id: token.user_id });
      return user ? {
        id: token._id,
        user_id: String(token.user_id),
        family_id: token.family_id,
        revoked_at: token.revoked_at,
        used_at: token.used_at,
        expired: token.expires_at < new Date(),
        used_seconds: token.used_at ? Math.floor((Date.now() - token.used_at) / 1000) : 0,
        status: user.status,
      } : undefined;
    },
    markTokenUsed: (id) => tokens().updateOne({ _id: id, used_at: null }, { $set: { used_at: new Date() } }, { session }),
    revokeFamily: (familyId) => tokens().updateMany({ family_id: familyId, revoked_at: null }, { $set: { revoked_at: new Date() } }, { session }),
    revokeUserTokens: (userId) => tokens().updateMany({ user_id: oid(userId), revoked_at: null }, { $set: { revoked_at: new Date() } }, { session }),

    // Listings
    /** Returns the new id, or null when this person has a listing already. */
    async addListing(data, place, { userId, status }) {
      const now = new Date();
      try {
        const result = await listings().insertOne(
          { ...listingFields(data, place), ...(userId ? { userId: oid(userId) } : {}), status, rejectionReason: null, version: 1, createdAt: now, updatedAt: now },
          { session }
        );
        return String(result.insertedId);
      } catch (error) {
        if (error.code === DUPLICATE) return null;
        throw error;
      }
    },
    lockListing: async (id) => toListing(await lock(listings(), { _id: oid(id) })),
    updateListing: (id, data, place, { status, rejectionReason }) =>
      listings().updateOne({ _id: oid(id) }, { $set: { ...listingFields(data, place), status, rejectionReason, updatedAt: new Date() }, $inc: { version: 1 } }, { session }),
    /** by: 'id' or 'owner'. */
    async findListing(by, value) {
      const doc = await listings().findOne(listingKey(by, value), { session });
      return doc ? (await withOwners([doc]))[0] : undefined;
    },
    setListingAvailable: (by, value, isAvailable) => listings().updateOne(listingKey(by, value), { $set: { isAvailable, updatedAt: new Date() } }, { session }),
    deleteListing: async (by, value) => (await listings().deleteOne(listingKey(by, value), { session })).deletedCount > 0,
    /** False when the listing is not at this version any more. */
    async decideListing(id, version, status, rejectionReason) {
      const result = await listings().updateOne({ _id: oid(id), version }, { $set: { status, rejectionReason, updatedAt: new Date() }, $inc: { version: 1 } }, { session });
      return result.matchedCount > 0;
    },
    /** Waiting listings first, then by name. */
    async listListings({ q, status, skip, limit }) {
      const filter = { $or: [{ name: containing(q) }, { postcode: containing(q) }, { phone: containing(q) }], ...(status ? { status } : {}) };
      const [total, pending, docs] = await Promise.all([
        listings().countDocuments(filter),
        listings().countDocuments({ status: 'pending' }),
        listings().aggregate([
          { $match: filter },
          { $addFields: { waiting: { $eq: ['$status', 'pending'] } } },
          { $sort: { waiting: -1, name: 1, _id: 1 } },
          { $skip: skip },
          { $limit: limit },
        ], { collation: { locale: 'en', strength: 2 } }).toArray(),
      ]);
      return { total, pending, rows: await withOwners(docs) };
    },
    /** Published listings, the nearest in a straight line first, with straight_miles. Reads all that match, which is fine for thousands. */
    async nearestListings(place, { day, slot, limit }) {
      const docs = await listings().find({ status: 'approved', isAvailable: true, ...(day ? { availableDays: has(day, DEFAULT_DAYS) } : {}), ...(slot ? { timeSlots: has(slot, DEFAULT_SLOTS) } : {}) }).toArray();
      const ownerIds = docs.map((doc) => doc.userId).filter(Boolean);
      const active = ownerIds.length ? await users().find({ _id: { $in: ownerIds }, status: 'active' }, { projection: { _id: 1 } }).toArray() : [];
      const activeIds = new Set(active.map((user) => String(user._id)));
      return docs
        .filter((doc) => !doc.userId || activeIds.has(String(doc.userId)))
        .map((doc) => ({ ...toListing(doc), straight_miles: straightMiles(place, doc) }))
        .sort((a, b) => a.straight_miles - b.straight_miles || a.id.localeCompare(b.id))
        .slice(0, limit);
    },

    // Rate limits
    /** Counts one more hit and returns { hits, seconds } (seconds until the counter starts again). */
    async countHit(id, windowSeconds) {
      const running = { $gt: ['$resets_at', '$$NOW'] };
      const change = [{
        $set: {
          hits: { $cond: [running, { $add: ['$hits', 1] }, 1] },
          resets_at: { $cond: [running, '$resets_at', { $add: ['$$NOW', windowSeconds * 1000] }] },
        },
      }];
      const count = () => limits().findOneAndUpdate({ _id: id }, change, { upsert: true, returnDocument: 'after' });
      // Two first hits at the same moment: one of them has to try again.
      const row = await count().catch((error) => (error.code === DUPLICATE ? count() : Promise.reject(error)));
      return { hits: row.hits, seconds: Math.max(0, Math.ceil((row.resets_at - Date.now()) / 1000)) };
    },
    takeBackHit: (id) => limits().updateOne({ _id: id, hits: { $gt: 0 } }, { $inc: { hits: -1 } }),
    forgetHits: (id) => limits().deleteOne({ _id: id }),

    /** Removes expired sessions, codes and rate limits, and sign-ups whose e-mail address was never confirmed. */
    async cleanUp() {
      await tokens().deleteMany({ expires_at: { $lt: new Date() } });
      await codes().deleteMany({ created_at: { $lt: ago(DAY) } });
      await limits().deleteMany({ resets_at: { $lt: new Date() } });
      await users().deleteMany({ email_verified_at: null, updated_at: { $lt: ago(7 * DAY) } });
    },
    ping: () => database().command({ ping: 1 }),
  };
}

/** Runs fn(store) in a transaction. It runs again after a conflict, so fn may only touch the database through that store. */
async function transaction(fn) {
  database();
  return client.withSession((session) =>
    session.withTransaction(() => fn(make(session)), { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }));
}

/** Creates the indexes and adds the new fields to the records of the first version. Can run again at any time. */
async function prepare({ log = console.log, statusOnly = false } = {}) {
  const db = database();
  const old = await db.collection('surveyors').find({ status: { $exists: false } }).toArray();
  log(`[mongo] ${old.length} listings of the first version to complete`);
  if (statusOnly) return;

  await db.collection('users').createIndex({ email: 1 }, { unique: true });
  await db.collection('refresh_tokens').createIndexes([{ key: { token_hash: 1 }, unique: true }, { key: { family_id: 1 } }, { key: { user_id: 1 } }, { key: { expires_at: 1 } }]);
  await db.collection('email_codes').createIndexes([{ key: { user_id: 1, purpose: 1, created_at: -1 } }, { key: { created_at: 1 } }]);
  await db.collection('rate_limits').createIndex({ resets_at: 1 });
  await db.collection('surveyors').createIndexes([
    { key: { userId: 1 }, unique: true, partialFilterExpression: { userId: { $exists: true } } }, // one listing per person
    { key: { status: 1, isAvailable: 1 } },
  ]);

  // Only adds fields: what is in the records already stays exactly as it was written.
  for (const doc of old) {
    await db.collection('surveyors').updateOne({ _id: doc._id, status: { $exists: false } }, {
      $set: { status: 'approved', rejectionReason: null, version: 1, updatedAt: doc.createdAt || new Date() },
    });
  }
  log('[mongo] ready');
}

module.exports = {
  ...make(undefined),
  isId,
  database,
  transaction,
  prepare,
  async close() {
    const current = client;
    client = undefined;
    if (current) await current.close();
  },
};
