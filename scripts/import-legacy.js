'use strict';

/**
 * Brings the surveyors and the login of the first version (MongoDB) into this database.
 *
 *   node scripts/import-legacy.js surveyors.json
 *
 * surveyors.json is the answer of the old GET /api/surveyors. Records that were imported before are left alone,
 * so it can run again with a newer file just before the switch. Set LEGACY_ADMIN_EMAIL and LEGACY_ADMIN_PASSWORD
 * to also create the old login as an administrator; an account with a confirmed address keeps its own password.
 */

const fs = require('fs');
const db = require('../src/db/pool');
const geo = require('../src/services/geo');
const { SurveyorSchema } = require('../src/services/surveyors');
const { hashPassword } = require('../src/services/passwords');

function convert(record) {
  const result = SurveyorSchema.safeParse({ ...record, postcode: geo.normalisePostcode(record.postcode || '') || geo.normalisePostcode(record.address) || '' });
  const problems = result.success ? [] : result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
  if (!/^[0-9a-f]{24}$/.test(record._id)) problems.push('_id is missing');
  if (!Number.isFinite(record.latitude) || !Number.isFinite(record.longitude)) problems.push('coordinates are missing');
  return { record, data: result.data, problems };
}

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('Usage: node scripts/import-legacy.js surveyors.json');
  const converted = JSON.parse(fs.readFileSync(file, 'utf8')).map(convert);
  const bad = converted.filter(({ problems }) => problems.length);
  if (bad.length) {
    throw new Error(`Nothing was imported. Correct these records first:\n${bad.map(({ record, problems }) => `  ${record.name}: ${problems.join('; ')}`).join('\n')}`);
  }

  const { LEGACY_ADMIN_EMAIL: email, LEGACY_ADMIN_PASSWORD: password } = process.env;
  const passwordHash = email && password ? await hashPassword(password) : null;

  const summary = await db.transaction(async (run) => {
    let added = 0;
    for (const { record, data } of converted) {
      const [known] = await run('SELECT id FROM surveyors WHERE legacy_id = ?', [record._id]);
      if (known) continue;
      await run(
        `INSERT INTO surveyors (legacy_id, name, phone, address, postcode, latitude, longitude, areas, available_days, time_slots, is_available, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?)`,
        [record._id, data.name, data.phone, data.address, data.postcode, record.latitude, record.longitude, JSON.stringify(data.areas),
          JSON.stringify(data.availableDays), JSON.stringify(data.timeSlots), data.isAvailable ? 1 : 0, new Date(record.createdAt || Date.now())]
      );
      added += 1;
    }
    if (passwordHash) {
      await run(
        `INSERT INTO users (name, email, password_hash, role, email_verified_at) VALUES ('Administrator', ?, ?, 'admin', UTC_TIMESTAMP())
         ON DUPLICATE KEY UPDATE role = 'admin',
           password_hash = IF(email_verified_at IS NULL, VALUES(password_hash), password_hash),
           email_verified_at = COALESCE(email_verified_at, VALUES(email_verified_at))`,
        [email.trim().toLowerCase(), passwordHash]
      );
    }
    return added;
  });
  console.log(`${summary} surveyors added, ${converted.length - summary} were already there.${passwordHash ? ' Administrator account ready.' : ''}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => db.close());
