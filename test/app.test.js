const request = require('supertest');
const { createApp } = require('../src/app');
const { createDb } = require('../src/db');
const { createRedis } = require('../src/redis');
const { loadConfig } = require('../src/config');
const { flushClicks, PENDING_KEY } = require('../src/clicks');

// These tests use a real Redis (database 15) so caching, Lua rate limiting and
// click buffering are tested against the real thing, not a mock.
const REDIS_URL = process.env.TEST_REDIS_URL || 'redis://localhost:6379/15';
const BASE_ENV = {
  BASE_URL: 'http://short.test',
  REDIS_URL,
  DB_PATH: ':memory:',
  RATE_LIMIT_SHORTEN: '1000',
  RATE_LIMIT_REDIRECT: '1000',
  RATE_LIMIT_API: '1000',
};

let redis;
let db;
let app;

function setup(envOverrides = {}, redisClient = redis) {
  const config = loadConfig({ ...BASE_ENV, ...envOverrides });
  db = createDb(':memory:');
  app = createApp({ db, redis: redisClient, config });
}

async function waitForPendingClicks(expected) {
  for (let i = 0; i < 50; i++) {
    const values = await redis.hvals(PENDING_KEY);
    if (values.reduce((sum, v) => sum + Number(v), 0) >= expected) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('buffered clicks never arrived in Redis');
}

beforeAll(async () => {
  redis = createRedis(REDIS_URL);
  await redis.ping();
});
beforeEach(async () => {
  await redis.flushdb();
  setup();
});
afterEach(() => db.close());
afterAll(async () => {
  await redis.quit();
});

describe('POST /api/shorten', () => {
  test('creates a short link', async () => {
    const res = await request(app).post('/api/shorten').send({ url: 'https://example.com/page' });
    expect(res.status).toBe(201);
    expect(res.body.code).toMatch(/^[A-Za-z0-9]{7}$/);
    expect(res.body.shortUrl).toBe(`http://short.test/${res.body.code}`);
    expect(res.body.expiresAt).toBeNull();
  });

  test('rejects invalid and unsafe URLs', async () => {
    for (const url of ['nope', 'javascript:alert(1)', 'http://short.test/abc']) {
      const res = await request(app).post('/api/shorten').send({ url });
      expect(res.status).toBe(400);
      expect(res.body.error).toBeDefined();
    }
  });

  test('rejects malformed JSON', async () => {
    const res = await request(app)
      .post('/api/shorten')
      .set('Content-Type', 'application/json')
      .send('{ not json');
    expect(res.status).toBe(400);
  });

  test('supports a custom alias and blocks duplicates', async () => {
    const first = await request(app).post('/api/shorten').send({ url: 'https://example.com', alias: 'my-link' });
    expect(first.status).toBe(201);
    expect(first.body.code).toBe('my-link');

    const second = await request(app).post('/api/shorten').send({ url: 'https://other.com', alias: 'my-link' });
    expect(second.status).toBe(409);
  });

  test('rejects reserved and malformed aliases', async () => {
    for (const alias of ['api', 'a', 'bad alias!']) {
      const res = await request(app).post('/api/shorten').send({ url: 'https://example.com', alias });
      expect(res.status).toBe(400);
    }
  });

  test('validates expiresInDays', async () => {
    const bad = await request(app).post('/api/shorten').send({ url: 'https://example.com', expiresInDays: 0 });
    expect(bad.status).toBe(400);
    const good = await request(app).post('/api/shorten').send({ url: 'https://example.com', expiresInDays: 7 });
    expect(good.status).toBe(201);
    expect(good.body.expiresAt).not.toBeNull();
  });
});

describe('GET /:code (redirect + cache)', () => {
  test('redirects with 302, missing from cache first then served from cache', async () => {
    const { body } = await request(app).post('/api/shorten').send({ url: 'https://example.com/target' });

    const first = await request(app).get(`/${body.code}`);
    expect(first.status).toBe(302);
    expect(first.headers.location).toBe('https://example.com/target');
    expect(first.headers['x-cache']).toBe('MISS');

    const second = await request(app).get(`/${body.code}`);
    expect(second.status).toBe(302);
    expect(second.headers['x-cache']).toBe('HIT');
  });

  test('returns 404 for unknown codes and negative-caches them', async () => {
    const first = await request(app).get('/doesnotexist');
    expect(first.status).toBe(404);
    expect(first.headers['x-cache']).toBe('MISS');

    const second = await request(app).get('/doesnotexist');
    expect(second.status).toBe(404);
    expect(second.headers['x-cache']).toBe('HIT');
  });

  test('a link created after a 404 is reachable (negative cache is cleared)', async () => {
    await request(app).get('/fresh-alias');
    await request(app).post('/api/shorten').send({ url: 'https://example.com', alias: 'fresh-alias' });
    const res = await request(app).get('/fresh-alias');
    expect(res.status).toBe(302);
  });

  test('returns 410 for expired links', async () => {
    db.insertUrl('oldlink', 'https://example.com', Date.now() - 2000, Date.now() - 1000);
    const res = await request(app).get('/oldlink');
    expect(res.status).toBe(410);
  });
});

describe('click analytics', () => {
  test('buffers clicks in Redis and flushes totals to the database', async () => {
    const { body } = await request(app).post('/api/shorten').send({ url: 'https://example.com' });
    for (let i = 0; i < 3; i++) await request(app).get(`/${body.code}`);
    await waitForPendingClicks(3);

    // Not in the database yet: only buffered in Redis.
    let stats = await request(app).get(`/api/stats/${body.code}`);
    expect(stats.body.totalClicks).toBe(0);

    await flushClicks(redis, db);

    stats = await request(app).get(`/api/stats/${body.code}`);
    expect(stats.status).toBe(200);
    expect(stats.body.totalClicks).toBe(3);
    expect(stats.body.last7Days).toHaveLength(7);
    expect(stats.body.last7Days[6].clicks).toBe(3);
    expect(stats.body.lastClickedAt).not.toBeNull();
  });

  test('a second flush adds to the totals instead of replacing them', async () => {
    const { body } = await request(app).post('/api/shorten').send({ url: 'https://example.com' });
    await request(app).get(`/${body.code}`);
    await waitForPendingClicks(1);
    await flushClicks(redis, db);
    await request(app).get(`/${body.code}`);
    await request(app).get(`/${body.code}`);
    await waitForPendingClicks(2);
    await flushClicks(redis, db);

    const stats = await request(app).get(`/api/stats/${body.code}`);
    expect(stats.body.totalClicks).toBe(3);
  });

  test('flush with nothing pending is a no-op', async () => {
    expect(await flushClicks(redis, db)).toBe(0);
  });

  test('stats for an unknown code return 404', async () => {
    const res = await request(app).get('/api/stats/nothing-here');
    expect(res.status).toBe(404);
  });
});

describe('rate limiting', () => {
  test('blocks requests over the limit with 429 and Retry-After', async () => {
    setup({ RATE_LIMIT_SHORTEN: '3' });
    let last;
    for (let i = 0; i < 3; i++) {
      last = await request(app).post('/api/shorten').send({ url: 'https://example.com' });
      expect(last.status).toBe(201);
    }
    expect(last.headers['x-ratelimit-remaining']).toBe('0');

    const blocked = await request(app).post('/api/shorten').send({ url: 'https://example.com' });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });

  test('limits are tracked per endpoint group', async () => {
    setup({ RATE_LIMIT_SHORTEN: '1' });
    await request(app).post('/api/shorten').send({ url: 'https://example.com' });
    const blocked = await request(app).post('/api/shorten').send({ url: 'https://example.com' });
    expect(blocked.status).toBe(429);
    const health = await request(app).get('/health');
    expect(health.status).toBe(200);
  });
});

describe('when Redis is unavailable', () => {
  const brokenRedis = new Proxy({}, { get: () => () => Promise.reject(new Error('redis down')) });

  // The app logs every failed Redis call on purpose; keep the test output readable.
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  test('links still redirect from the database and rate limiting fails open', async () => {
    setup({}, brokenRedis);
    const created = await request(app).post('/api/shorten').send({ url: 'https://example.com/ok' });
    expect(created.status).toBe(201);

    const res = await request(app).get(`/${created.body.code}`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('https://example.com/ok');
    expect(res.headers['x-cache']).toBe('BYPASS');
  });

  test('health reports Redis as down but the service stays healthy', async () => {
    setup({}, brokenRedis);
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', db: 'up', redis: 'down' });
  });
});
