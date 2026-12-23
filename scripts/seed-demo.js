'use strict';

// Fills an EMPTY development database with sample surveyors. Never runs in production and never deletes anything.
const db = require('../src/db/pool');
const { getConfig } = require('../src/config/env');
const demo = require('./demo-surveyors');

async function main() {
  if (getConfig().production) throw new Error('Demo data is for development only.');
  const [{ total }] = await db.query('SELECT COUNT(*) AS total FROM surveyors');
  if (Number(total)) throw new Error('There are surveyors in this database already; nothing was changed.');
  await db.transaction(async (run) => {
    for (const item of demo) {
      await run(
        `INSERT INTO surveyors (name, phone, address, postcode, latitude, longitude, areas, available_days, time_slots, is_available, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'approved')`,
        [item.name, item.phone.replace(/\s/g, ''), item.address, item.postcode, item.latitude, item.longitude,
          JSON.stringify(item.areas), JSON.stringify(item.availableDays), JSON.stringify(item.timeSlots)]
      );
    }
  });
  console.log(`${demo.length} sample surveyors added.`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => db.close());
