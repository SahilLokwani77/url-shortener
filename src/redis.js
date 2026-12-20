const Redis = require('ioredis');

// Increment the counter and set its expiry in ONE atomic step. Doing INCR and
// EXPIRE as two separate commands could leave a key without a TTL if the
// process died in between, locking a client out forever.
const RATE_LIMIT_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
return { current, ttl }
`;

function createRedis(url) {
  const client = new Redis(url, {
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    commandTimeout: 1000,
  });

  // Log connection problems at most once every 10 seconds instead of spamming.
  let lastLog = 0;
  client.on('error', (err) => {
    if (Date.now() - lastLog > 10000) {
      lastLog = Date.now();
      console.error(`[redis] ${err.message}`);
    }
  });

  client.defineCommand('rateLimitHit', { numberOfKeys: 1, lua: RATE_LIMIT_LUA });
  return client;
}

module.exports = { createRedis };
