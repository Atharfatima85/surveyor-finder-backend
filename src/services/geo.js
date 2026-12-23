'use strict';

const { getConfig } = require('../config/env');
const { AppError } = require('../middleware/errors');

const USER_AGENT = 'NearestSurveyor/1.0';
const FULL_POSTCODE = /\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/i;
const OUTCODE = /^[A-Z]{1,2}\d[A-Z\d]?$/i;
const METERS_PER_MILE = 1609.344;
const CACHE_LIMIT = 1000;
const cache = new Map();

const unavailable = () => new AppError(503, 'LOCATION_SERVICE_DOWN', 'The location service is not answering. Please try again in a moment.');

/** Returns parsed JSON, or null for 404. Any other failure throws. */
async function getJson(url) {
  let response;
  try {
    response = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(6000) });
    if (response.status === 404) return null;
    if (response.ok) return await response.json();
  } catch (error) {
    console.error(`[geo] ${new URL(url).hostname}: ${error.message}`);
    throw unavailable();
  }
  console.error(`[geo] ${new URL(url).hostname} answered ${response.status}`);
  throw unavailable();
}

function normalisePostcode(text) {
  const match = String(text).trim().match(FULL_POSTCODE);
  return match ? `${match[1]} ${match[2]}`.toUpperCase() : null;
}

/** First half of a postcode ("E1 6BG" -> "E1"): enough to know the area, not the address. */
const outcodeOf = (postcode) => (normalisePostcode(postcode) || '').split(' ')[0];

async function lookup(kind, code) {
  const data = await getJson(`https://api.postcodes.io/${kind}/${encodeURIComponent(code)}`);
  const result = data && data.result;
  if (!result || result.latitude == null || result.longitude == null) return null;
  return { latitude: result.latitude, longitude: result.longitude, label: result.postcode || result.outcode };
}

async function lookupAddress(text) {
  const params = new URLSearchParams({ q: text, format: 'json', limit: '1', countrycodes: 'gb' });
  const data = await getJson(`https://nominatim.openstreetmap.org/search?${params}`);
  const latitude = Number(data?.[0]?.lat);
  const longitude = Number(data?.[0]?.lon);
  return data?.[0] && Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude, label: text } : null;
}

async function cached(key, load) {
  if (cache.has(key)) return cache.get(key);
  const value = await load();
  if (value) {
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
    cache.set(key, value);
  }
  return value;
}

const locatePostcode = (postcode) => cached(`pc:${postcode}`, () => lookup('postcodes', postcode));

/** Finds a UK postcode, half postcode, or free-text address. Returns null when nothing matches. */
async function locate(text) {
  const query = text.trim().replace(/\s+/g, ' ');
  const postcode = normalisePostcode(query);
  if (postcode) {
    const found = await locatePostcode(postcode);
    if (found) return found;
    if (query.replace(/\s/g, '').toUpperCase() === postcode.replace(' ', '')) return null;
  } else if (OUTCODE.test(query)) {
    const code = query.toUpperCase();
    const found = await cached(`out:${code}`, () => lookup('outcodes', code));
    if (found) return found;
  }
  return cached(`q:${query.toLowerCase()}`, () => lookupAddress(query));
}

/**
 * Road distance and driving time from each surveyor to the destination, in one request.
 * Returns null when the routing service fails; single entries are null when no road connects the two.
 */
async function drivingRoutes(origins, destination) {
  const points = [...origins, destination].map((point) => `${point.longitude},${point.latitude}`).join(';');
  const sources = origins.map((_, index) => index).join(';');
  try {
    const data = await getJson(`${getConfig().osrmUrl}/table/v1/driving/${points}?sources=${sources}&destinations=${origins.length}&annotations=duration,distance`);
    if (data?.code !== 'Ok' || !data.distances || !data.durations) return null;
    return origins.map((_, index) => {
      const meters = data.distances[index]?.[0];
      const seconds = data.durations[index]?.[0];
      return meters == null || seconds == null ? null : { miles: meters / METERS_PER_MILE, minutes: Math.max(1, Math.round(seconds / 60)) };
    });
  } catch {
    return null; // already logged by getJson
  }
}

module.exports = { normalisePostcode, outcodeOf, locatePostcode, locate, drivingRoutes, clearCache: () => cache.clear() };
