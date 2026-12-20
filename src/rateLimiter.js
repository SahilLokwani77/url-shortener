// Fixed-window rate limiter backed by Redis, so the limit is shared across
// every app instance (an in-memory counter would reset per server).
function createRateLimiter(redis, { name, limit, windowMs }) {
  return async function rateLimit(req, res, next) {
    const key = `rl:${name}:${req.ip}`;
    try {
      const [count, ttl] = await redis.rateLimitHit(key, windowMs);
      const resetSeconds = Math.ceil((ttl > 0 ? ttl : windowMs) / 1000);

      res.set({
        'X-RateLimit-Limit': String(limit),
        'X-RateLimit-Remaining': String(Math.max(0, limit - count)),
        'X-RateLimit-Reset': String(resetSeconds),
      });

      if (count > limit) {
        res.set('Retry-After', String(resetSeconds));
        return res.status(429).json({
          error: `Too many requests. Try again in ${resetSeconds} seconds.`,
        });
      }
    } catch (err) {
      // Fail open: if Redis is down we would rather keep serving links than
      // turn a cache outage into a full outage.
      console.error(`[rate-limit] skipped, Redis unavailable: ${err.message}`);
    }
    next();
  };
}

module.exports = { createRateLimiter };
