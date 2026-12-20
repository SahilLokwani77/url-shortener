const NOT_FOUND = '__not_found__';

// Cache-aside lookup: Redis first, SQLite on a miss, then repopulate Redis.
function createResolver({ db, redis, config }) {
  const keyFor = (code) => `url:${code}`;

  async function resolve(code) {
    const key = keyFor(code);
    let cacheFailed = false;

    try {
      const cached = await redis.get(key);
      if (cached === NOT_FOUND) return { found: false, source: 'HIT' };
      if (cached) return { found: true, source: 'HIT', ...JSON.parse(cached) };
    } catch (err) {
      cacheFailed = true;
      console.error(`[cache] read failed, using database: ${err.message}`);
    }

    const source = cacheFailed ? 'BYPASS' : 'MISS';
    const row = db.findByCode(code);

    if (!row) {
      // Negative caching: remember unknown codes briefly so repeated bad
      // requests do not hammer the database.
      await safely(() =>
        redis.set(key, NOT_FOUND, 'EX', config.negativeCacheTtlSeconds)
      );
      return { found: false, source };
    }

    const entry = { url: row.url, expiresAt: row.expires_at };
    let ttl = config.cacheTtlSeconds;
    if (entry.expiresAt) {
      // Never keep a link in cache past the moment it expires.
      ttl = Math.min(ttl, Math.ceil((entry.expiresAt - Date.now()) / 1000));
    }
    if (ttl > 0) {
      await safely(() => redis.set(key, JSON.stringify(entry), 'EX', ttl));
    }
    return { found: true, source, ...entry };
  }

  // Called after creating a link so an earlier "not found" entry cannot
  // make a brand-new link look missing.
  async function invalidate(code) {
    await safely(() => redis.del(keyFor(code)));
  }

  return { resolve, invalidate };
}

async function safely(fn) {
  try {
    await fn();
  } catch (err) {
    console.error(`[cache] write failed: ${err.message}`);
  }
}

module.exports = { createResolver };
