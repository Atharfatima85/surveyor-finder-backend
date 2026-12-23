'use strict';

const path = require('path');
const dotenv = require('dotenv');

let cached;

function int(name, fallback, max = Number.MAX_SAFE_INTEGER) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} must be a whole number between 1 and ${max}.`);
  return value;
}

const bool = (name) => String(process.env[name] || '').toLowerCase() === 'true';

/** Reads and validates the configuration once. Error messages name the variable, never its value. */
function getConfig() {
  if (cached) return cached;
  dotenv.config({ path: path.join(__dirname, '..', '..', '.env'), quiet: true });
  const env = process.env.NODE_ENV || 'development';
  const production = env === 'production';
  const vercel = Boolean(process.env.VERCEL); // set by Vercel itself

  const mongoUri = process.env.MONGODB_URI || null; // set: MongoDB, otherwise MySQL

  const required = ['JWT_SECRET', ...(mongoUri ? [] : ['DB_NAME', 'DB_USER'])];
  if (production && !mongoUri) required.push('DB_PASSWORD');
  if (production) required.push('APP_URL', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD', 'MAIL_FROM');
  if (production && vercel) required.push('PROXY_SECRET', 'CRON_SECRET');
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`Missing environment variables: ${missing.join(', ')}.`);
  if (process.env.JWT_SECRET.length < 32) throw new Error('JWT_SECRET must be at least 32 characters.');
  if (production && !process.env.APP_URL.startsWith('https://')) throw new Error('APP_URL must start with https:// in production.');

  for (const name of ['PROXY_SECRET', 'CRON_SECRET']) {
    if (process.env[name] && process.env[name].length < 16) throw new Error(`${name} must be at least 16 characters.`);
  }
  // There the database is always reached over the internet. (A mongodb+srv address is always encrypted.)
  if (production && vercel && !mongoUri && !bool('DB_SSL')) throw new Error('DB_SSL must be true on Vercel.');

  cached = Object.freeze({
    env,
    production,
    vercel,
    port: int('PORT', 3003, 65535),
    // Behind nginx only the proxy may reach the app, otherwise X-Forwarded-For could be faked.
    host: process.env.HOST || (production ? '127.0.0.1' : '0.0.0.0'),
    appUrl: (process.env.APP_URL || 'http://localhost:5173').replace(/\/+$/, ''),
    runMigrations: bool('RUN_MIGRATIONS_ON_START'),
    mongoUri,
    db: {
      host: process.env.DB_HOST || '127.0.0.1',
      port: int('DB_PORT', 3306, 65535),
      database: process.env.DB_NAME,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD || '',
      // DB_SSL_CA: the provider's own certificate, for example with Aiven. Some dashboards store line breaks as \n.
      ssl: bool('DB_SSL')
        ? { minVersion: 'TLSv1.2', rejectUnauthorized: true, ...(process.env.DB_SSL_CA ? { ca: process.env.DB_SSL_CA.replace(/\\n/g, '\n') } : { verifyIdentity: true }) }
        : undefined,
    },
    proxySecret: process.env.PROXY_SECRET || null,
    cronSecret: process.env.CRON_SECRET || null,
    auth: { jwtSecret: process.env.JWT_SECRET, accessMinutes: 15, refreshDays: 30 },
    mail: {
      from: process.env.MAIL_FROM || 'Nearest Surveyor <no-reply@localhost>',
      smtp: process.env.SMTP_HOST
        ? {
            host: process.env.SMTP_HOST,
            port: int('SMTP_PORT', 587, 65535),
            secure: bool('SMTP_SECURE'),
            auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD || '' } : undefined,
          }
        : null,
    },
    osrmUrl: (process.env.OSRM_URL || 'https://router.project-osrm.org').replace(/\/+$/, ''),
  });
  return cached;
}

module.exports = { getConfig };
