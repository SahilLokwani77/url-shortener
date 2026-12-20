const int = (value, fallback) => {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
};

function loadConfig(env = process.env) {
  const port = int(env.PORT, 3000);
  const windowMs = int(env.RATE_WINDOW_MS, 60000);

  return {
    port,
    baseUrl: (env.BASE_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
    redisUrl: env.REDIS_URL || 'redis://localhost:6379',
    dbPath: env.DB_PATH || './data/urls.db',
    // Set TRUST_PROXY=true when running behind a reverse proxy / load balancer
    // so rate limiting sees the real client IP instead of the proxy's IP.
    trustProxy: env.TRUST_PROXY === 'true' ? 1 : false,
    cacheTtlSeconds: int(env.CACHE_TTL_SECONDS, 3600),
    negativeCacheTtlSeconds: int(env.NEGATIVE_CACHE_TTL_SECONDS, 60),
    clickFlushIntervalMs: int(env.CLICK_FLUSH_INTERVAL_MS, 5000),
    rateLimit: {
      shorten: { limit: int(env.RATE_LIMIT_SHORTEN, 10), windowMs },
      redirect: { limit: int(env.RATE_LIMIT_REDIRECT, 120), windowMs },
      api: { limit: int(env.RATE_LIMIT_API, 60), windowMs },
    },
  };
}

module.exports = { loadConfig };
