require('dotenv').config({ quiet: true });
const { loadConfig } = require('./config');
const { createDb } = require('./db');
const { createRedis } = require('./redis');
const { createApp } = require('./app');
const { flushClicks } = require('./clicks');

const config = loadConfig();
const db = createDb(config.dbPath);
const redis = createRedis(config.redisUrl);
const app = createApp({ db, redis, config });

const server = app.listen(config.port, () => {
  console.log(`URL shortener listening on ${config.baseUrl} (port ${config.port})`);
});

async function flush() {
  try {
    await flushClicks(redis, db);
  } catch (err) {
    console.error(`[clicks] flush failed: ${err.message}`);
  }
}
const timer = setInterval(flush, config.clickFlushIntervalMs);

// On shutdown, write any buffered clicks to the database before exiting.
async function shutdown(signal) {
  console.log(`${signal} received, shutting down`);
  clearInterval(timer);
  server.close();
  await flush();
  redis.disconnect();
  db.close();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
