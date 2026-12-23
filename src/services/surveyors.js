'use strict';

const { z } = require('zod');
const store = require('../store');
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

/** Everything about a listing: for its owner and for administrators only. */
const toFull = (row) => ({
  id: String(row.id),
  name: row.name,
  phone: row.phone,
  address: row.address,
  postcode: row.postcode,
  areas: row.areas,
  availableDays: row.available_days,
  timeSlots: row.time_slots,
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
  phone: ukPhone.safeParse(row.phone).data ?? row.phone, // records of the first version may lack the 0 needed to call
  postcodeArea: geo.outcodeOf(row.postcode),
  areas: row.areas,
  availableDays: row.available_days,
  timeSlots: row.time_slots,
});

async function coordinatesFor(postcode) {
  const place = await geo.locatePostcode(postcode);
  if (!place) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Please check the highlighted fields.', [{ path: 'postcode', message: 'This postcode does not exist.' }]);
  }
  return place;
}

async function create(data, { userId = null, status }) {
  const id = await store.addListing(data, await coordinatesFor(data.postcode), { userId, status });
  if (!id) throw new AppError(409, 'LISTING_EXISTS', 'You already have a listing.');
  return id;
}

/**
 * Updates a listing. When its owner changes who or where they are, an administrator has to approve it again;
 * changes to days, times, areas and availability go live at once.
 */
async function update(id, data, { byOwner }) {
  const place = await coordinatesFor(data.postcode);
  await store.transaction(async (tx) => {
    const row = await tx.lockListing(id);
    if (!row) throw new AppError(404, 'NOT_FOUND', 'This listing no longer exists.');
    const identityChanged = ['name', 'phone', 'address', 'postcode'].some((field) => row[field] !== data[field]);
    const review = byOwner && (identityChanged || row.status === 'rejected');
    await tx.updateListing(id, data, place, { status: review ? 'pending' : row.status, rejectionReason: review ? null : row.rejection_reason });
  });
}

/** by: 'id' or 'owner'. */
async function findFull(by, value) {
  const row = await store.findListing(by, value);
  return row ? toFull(row) : null;
}

async function search({ q, day, slot }) {
  const place = await geo.locate(q);
  if (!place) throw new AppError(404, 'PLACE_NOT_FOUND', 'We could not find that place. Check the spelling or try a UK postcode.');

  // The nearest in a straight line first; only those get a (slower) road distance.
  const rows = await store.nearestListings(place, { day, slot, limit: MAX_RESULTS });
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
