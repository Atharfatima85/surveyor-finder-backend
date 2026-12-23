'use strict';

const { getConfig } = require('./src/config/env');

let config;
try {
  config = getConfig();
} catch (error) {
  console.error(`[server] ${error.message}`);
  process.exit(1);
}

const { createApp } = require('./src/app');
const db = require('./src/db/pool');
const { startCleanup } = require('./src/services/cleanup');

async function main() {
  if (config.runMigrations) await require('./src/db/migrate').runMigrations();
  const server = createApp().listen(config.port, config.host, (error) => {
    if (error) {
      console.error(`[server] ${error.message}`);
      process.exit(1);
    }
    console.log(`[server] running on port ${config.port} (${config.env})`);
  });
  startCleanup();

  const shutdown = () => {
    server.close(async () => {
      await db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((error) => {
  console.error(`[server] could not start: ${error.message}`);
  process.exit(1);
});
