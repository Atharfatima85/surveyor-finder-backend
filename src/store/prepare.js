'use strict';

// npm run migrate            prepares the database: tables (MySQL) or indexes and old records (MongoDB)
// npm run migrate:status     only shows what would be done
const store = require('./index');

store.prepare({ statusOnly: process.argv.includes('--status') }).catch((error) => {
  console.error(`[prepare] ${error.message}`);
  process.exitCode = 1;
}).finally(() => store.close());
