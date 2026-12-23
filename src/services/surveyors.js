'use strict';

const { z } = require('zod');
const db = require('../db/pool');
const geo = require('./geo');
const { AppError } = require('../middleware/errors');

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const SLOTS = ['Morning', 'Afternoon', 'Evening'];
const MAX_RESULTS = 25;

/** Accepts the usual ways to write a UK number and stores it as 0XXXXXXXXXX. */
const ukPhone = z.string().trim().max(30)
  .transform((value) => value.replace(/[\s().-]/g, '').replace(/^(\+44|0044)0?/, '0').replace(/^7\d{9}$/, '0$&'))
  .pipe(z.string().regex(/^0[1-9]\d{8,9}$/, 'Enter a UK phone number, for example 07700 900123.'));

const ukPostcode = z.string().trim().max(10).transform((value, ctx) => {
  const postcode = geo.normalisePostcode(value);
  if (postcode && postcode.replace(' ', '') === value.replace(/\s/g, '').toUpperCase()) return postcode;
  ctx.addIssue({ code: 'custom', message: 'Enter a full UK postcode, for example E1 6BG.' });
  return z.NEVER;
});

/** Unique values from a fixed list, kept in the list's order. */
const pick = (allowed, message) => z.array(z.enum(allowed)).min(1, message).max(20)
  .transform((values) => allowed.filter((item) => values.includes(item)));

const SurveyorSchema = z.object({
  name: z.string().trim().min(2, 'Enter the full name.').max(100),
  phone: ukPhone,
  address: z.string().trim().min(5, 'Enter the street address.').max(255),
  postcode: ukPostcode,
  areas: z.array(z.string().trim().min(1).max(60).transform((area) => area.toWellFormed())).max(20, 'Add at most 20 areas.').default([])
    .transform((areas) => [...new Map(areas.map((area) => [area.toLowerCase(), area])).values()]),
  availableDays: pick(DAYS, 'Choose at least one day.'),
  timeSlots: pick(SLOTS, 'Choose at least one time of day.'),
  isAvailable: z.boolean().default(true),
});

const SearchSchema = z.object({
  q: z.string().trim().min(2, 'Enter a postcode or address.').max(200),
  day: z.enum(DAYS).optional(),
  slot: z.enum(SLOTS).optional(),
});

// MySQL returns JSON columns parsed, MariaDB returns text.
const list = (value) => (typeof value === 'string' ? JSON.parse(value) : value);

/** Everything about a listing: for its owner and for administrators only. */
const toFull = (row) => ({
  id: String(row.id),
  name: row.name,
  phone: row.phone,
  address: row.address,
  postcode: row.postcode,
  areas: list(row.areas),
  availableDays: list(row.available_days),
  timeSlots: list(row.time_slots),
  isAvailable: Boolean(row.is_available),
  status: row.status,
  rejectionReason: row.rejection_reason,
  version: row.version,
  ownerEmail: row.owner_email ?? null,
  updatedAt: row.updated_at,
});

/** What other people see: no address, no full postcode, no coordinates. */
const toPublic = (row) => ({
  id: String(row.id),
  name: row.name,
  phone: row.phone,
  postcodeArea: geo.outcodeOf(row.postcode),
  areas: list(row.areas),
  availableDays: list(row.available_days),
  timeSlots: list(row.time_slots),
});

async function coordinatesFor(postcode) {
  const place = await geo.locatePostcode(postcode);
  if (!place) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Please check the highlighted fields.', [{ path: 'postcode', message: 'This postcode does not exist.' }]);
  }
  return place;
}

const values = (data, place) => [
  data.name, data.phone, data.address, data.postcode, place.latitude, place.longitude,
  JSON.stringify(data.areas), JSON.stringify(data.availableDays), JSON.stringify(data.timeSlots), data.isAvailable ? 1 : 0,
];

async function create(data, { userId = null, status }) {
  const place = await coordinatesFor(data.postcode);
  try {
    const result = await db.query(
      `INSERT INTO surveyors (name, phone, address, postcode, latitude, longitude, areas, available_days, time_slots, is_available, user_id, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [...values(data, place), userId, status]
    );
    return String(result.insertId);
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') throw new AppError(409, 'LISTING_EXISTS', 'You already have a listing.');
    throw error;
  }
}

/**
 * Updates a listing. When its owner changes who or where they are, an administrator has to approve it again;
 * changes to days, times, areas and availability go live at once.
 */
async function update(id, data, { byOwner }) {
  const place = await coordinatesFor(data.postcode);
  await db.transaction(async (run) => {
    const [row] = await run('SELECT * FROM surveyors WHERE id = ? FOR UPDATE', [id]);
    if (!row) throw new AppError(404, 'NOT_FOUND', 'This listing no longer exists.');
    const identityChanged = ['name', 'phone', 'address', 'postcode'].some((field) => row[field] !== data[field]);
    const review = byOwner && (identityChanged || row.status === 'rejected');
    await run(
      `UPDATE surveyors SET name = ?, phone = ?, address = ?, postcode = ?, latitude = ?, longitude = ?, areas = ?, available_days = ?, time_slots = ?,
              is_available = ?, status = ?, rejection_reason = ?, version = version + 1 WHERE id = ?`,
      [...values(data, place), review ? 'pending' : row.status, review ? null : row.rejection_reason, id]
    );
  });
}

async function findFull(where, value) {
  const [row] = await db.query(
    `SELECT s.*, u.email AS owner_email FROM surveyors s LEFT JOIN users u ON u.id = s.user_id WHERE ${where === 'owner' ? 's.user_id' : 's.id'} = ?`,
    [value]
  );
  return row ? toFull(row) : null;
}

async function search({ q, day, slot }) {
  const place = await geo.locate(q);
  if (!place) throw new AppError(404, 'PLACE_NOT_FOUND', 'We could not find that place. Check the spelling or try a UK postcode.');

  const conditions = ["s.status = 'approved'", 's.is_available = 1', "(s.user_id IS NULL OR u.status = 'active')"];
  const filters = [];
  if (day) {
    conditions.push('JSON_CONTAINS(s.available_days, ?)');
    filters.push(JSON.stringify(day));
  }
  if (slot) {
    conditions.push('JSON_CONTAINS(s.time_slots, ?)');
    filters.push(JSON.stringify(slot));
  }
  // The nearest in a straight line first; only those get a (slower) road distance.
  const rows = await db.query(
    `SELECT s.*, 3958.8 * 2 * ASIN(SQRT(LEAST(1,
        POW(SIN(RADIANS(s.latitude - ?) / 2), 2) + COS(RADIANS(?)) * COS(RADIANS(s.latitude)) * POW(SIN(RADIANS(s.longitude - ?) / 2), 2)
      ))) AS straight_miles
     FROM surveyors s LEFT JOIN users u ON u.id = s.user_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY straight_miles, s.id LIMIT ${MAX_RESULTS}`,
    [place.latitude, place.latitude, place.longitude, ...filters]
  );
  if (!rows.length) return { place: place.label, distanceType: 'road', results: [] };

  const routes = await geo.drivingRoutes(rows, place);
  // Mixing road and straight-line distances would make the order wrong, so it is one or the other.
  const byRoad = Boolean(routes) && routes.every(Boolean);
  const round = (miles) => Math.round(miles * 10) / 10;
  const results = rows.map((row, index) => ({
    ...toPublic(row),
    distanceMiles: round(byRoad ? routes[index].miles : Number(row.straight_miles)),
    durationMinutes: byRoad ? routes[index].minutes : null,
  }));
  if (byRoad) results.sort((a, b) => a.distanceMiles - b.distanceMiles || a.durationMinutes - b.durationMinutes);
  return { place: place.label, distanceType: byRoad ? 'road' : 'straight', results };
}

module.exports = { SurveyorSchema, SearchSchema, create, update, findFull, search, toFull };
