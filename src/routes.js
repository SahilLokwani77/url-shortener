const express = require('express');
const { generateCode } = require('./codegen');
const { validateUrl, validateAlias } = require('./validate');
const { createRateLimiter } = require('./rateLimiter');
const { createResolver } = require('./resolver');
const { recordClick, dayKey } = require('./clicks');

const DAY_MS = 86400000;
const STATS_DAYS = 7;

function lastNDays(rows, n) {
  const counts = new Map(rows.map((r) => [r.day, r.count]));
  const days = [];
  for (let i = n - 1; i >= 0; i--) {
    const day = dayKey(new Date(Date.now() - i * DAY_MS));
    days.push({ day, clicks: counts.get(day) || 0 });
  }
  return days;
}

function createRoutes({ db, redis, config }) {
  const router = express.Router();
  const selfHost = new URL(config.baseUrl).host;
  const resolver = createResolver({ db, redis, config });

  const limiter = (name) => createRateLimiter(redis, { name, ...config.rateLimit[name] });
  const shortenLimiter = limiter('shorten');
  const redirectLimiter = limiter('redirect');
  const apiLimiter = limiter('api');

  router.get('/health', async (req, res) => {
    let redisStatus = 'up';
    try {
      await redis.ping();
    } catch {
      redisStatus = 'down';
    }
    try {
      db.ping();
    } catch {
      return res.status(503).json({ status: 'error', db: 'down', redis: redisStatus });
    }
    // The service still works without Redis (slower, no rate limits), so Redis
    // being down is reported but does not fail the health check.
    res.json({ status: 'ok', db: 'up', redis: redisStatus });
  });

  router.post('/api/shorten', shortenLimiter, async (req, res, next) => {
    try {
      const { url, alias, expiresInDays } = req.body || {};

      const checked = validateUrl(url, { selfHost });
      if (checked.error) return res.status(400).json({ error: checked.error });

      let expiresAt = null;
      if (expiresInDays !== undefined && expiresInDays !== null) {
        const days = Number(expiresInDays);
        if (!Number.isInteger(days) || days < 1 || days > 365) {
          return res.status(400).json({ error: 'expiresInDays must be a whole number from 1 to 365.' });
        }
        expiresAt = Date.now() + days * DAY_MS;
      }

      const createdAt = Date.now();
      let code = null;

      if (alias) {
        const checkedAlias = validateAlias(alias);
        if (checkedAlias.error) return res.status(400).json({ error: checkedAlias.error });
        if (!db.insertUrl(alias, checked.url, createdAt, expiresAt)) {
          return res.status(409).json({ error: 'That alias is already taken. Choose another one.' });
        }
        code = alias;
      } else {
        // The UNIQUE constraint is the source of truth: on the rare collision
        // we simply try a new random code.
        for (let attempt = 0; attempt < 5 && !code; attempt++) {
          const candidate = generateCode();
          if (db.insertUrl(candidate, checked.url, createdAt, expiresAt)) code = candidate;
        }
        if (!code) return res.status(503).json({ error: 'Could not generate a unique code. Try again.' });
      }

      await resolver.invalidate(code);

      res.status(201).json({
        code,
        shortUrl: `${config.baseUrl}/${code}`,
        url: checked.url,
        expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/api/stats/:code', apiLimiter, (req, res) => {
    const row = db.findByCode(req.params.code);
    if (!row) return res.status(404).json({ error: 'Short link not found.' });

    const since = dayKey(new Date(Date.now() - (STATS_DAYS - 1) * DAY_MS));
    res.json({
      code: row.code,
      url: row.url,
      createdAt: new Date(row.created_at).toISOString(),
      expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
      totalClicks: row.clicks,
      lastClickedAt: row.last_clicked_at ? new Date(row.last_clicked_at).toISOString() : null,
      last7Days: lastNDays(db.getDailyClicks(row.code, since), STATS_DAYS),
      // Clicks are buffered in Redis and written in batches, so numbers can
      // trail real traffic by up to the flush interval.
      updatedWithinSeconds: Math.ceil(config.clickFlushIntervalMs / 1000),
    });
  });

  router.get('/:code([A-Za-z0-9_-]{3,32})', redirectLimiter, async (req, res, next) => {
    try {
      const { code } = req.params;
      const result = await resolver.resolve(code);
      res.set('X-Cache', result.source);

      if (!result.found) return res.status(404).json({ error: 'Short link not found.' });
      if (result.expiresAt && result.expiresAt <= Date.now()) {
        return res.status(410).json({ error: 'This link has expired.' });
      }

      // Fire and forget: counting a click must never slow down or break a redirect.
      recordClick(redis, code).catch((err) =>
        console.error(`[clicks] not recorded: ${err.message}`)
      );

      // 302, not 301: browsers cache 301s forever and would skip our server,
      // so later clicks would never be counted.
      res.redirect(302, result.url);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = { createRoutes };
