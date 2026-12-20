# URL Shortener

[![CI](https://github.com/SahilLokwani77/url-shortener/actions/workflows/ci.yml/badge.svg)](https://github.com/SahilLokwani77/url-shortener/actions/workflows/ci.yml)

A URL shortening service built with Node.js, Express, Redis and SQLite. It turns long links into short ones, redirects fast using a Redis cache, limits abuse with a Redis-backed rate limiter, and counts clicks without slowing down redirects.

The focus of this project is the backend: caching, rate limiting, buffered analytics and what happens when parts of the system fail.

## Features

- Create short links with a random 7-character code or a custom alias
- Optional expiry (1 to 365 days); expired links return `410 Gone`
- Fast redirects through a Redis cache (cache-aside), with `X-Cache: HIT | MISS | BYPASS` on every redirect
- Redis-backed rate limiting per client IP with `X-RateLimit-*` and `Retry-After` headers
- Click analytics: total clicks, last click time and clicks per day for the last 7 days
- Input validation: only `http`/`https` links, length limit, no embedded credentials, no links back to the service itself
- Small web page to try it out (served at `/`)
- Keeps working if Redis goes down (see below)
- Docker Compose setup and GitHub Actions CI with a real Redis service

## Architecture

```mermaid
flowchart LR
    C[Client] -->|GET /code| A[Express app]
    A -->|1. rate limit check| R[(Redis)]
    A -->|2. cache lookup| R
    A -->|3. on cache miss| D[(SQLite)]
    A -->|4. count click| R
    A -->|302 redirect| C
    J[Flush job every 5s] -->|batch of buffered clicks| D
    R -.->|pending click counts| J
```

**Redirect flow (`GET /:code`)**

1. Rate limiter increments a per-IP counter in Redis (one atomic Lua script).
2. The link is looked up in Redis. On a miss it is read from SQLite and stored in Redis with a TTL.
3. The click is recorded with a single `HINCRBY` in Redis. The visitor does not wait for a database write.
4. The server answers `302` with the original URL.

A background job moves the buffered click counts from Redis into SQLite in one transaction every few seconds.

## Design decisions

| Decision | Why |
|---|---|
| Cache-aside with a TTL | Redirects are read-heavy. Most requests are answered from memory without touching the database. |
| Negative caching (60s) | Requests for codes that do not exist are cached briefly, so bad or malicious lookups do not hit the database repeatedly. The entry is cleared when that code is created. |
| Cache TTL capped at expiry time | A link can never be served from cache after it has expired. |
| Buffered, batched click counting | Writing to the database on every click makes the redirect path slower and creates write contention. Redis counters plus a periodic batch write keep redirects fast. |
| `RENAME` before flushing | Renaming the pending hash is atomic, so clicks that arrive during a flush go into a fresh hash. Nothing is counted twice or lost. If the database write fails, the counts are put back. |
| Rate limit via one Lua script | `INCR` and `PEXPIRE` run atomically. Two separate commands could leave a counter without an expiry. Because the state is in Redis, the limit is shared across multiple app instances. |
| `302`, not `301` | Browsers cache `301` redirects permanently and would skip the server, so later clicks would never be counted. |
| Random codes, not sequential IDs | 62^7 (about 3.5 trillion) combinations. People cannot enumerate all links by counting. The `UNIQUE` constraint handles collisions with a retry. |
| Fail open when Redis is down | Redirects fall back to SQLite and rate limiting is skipped, so a cache outage does not become a full outage. `/health` reports Redis as `down` while the service stays available. |

## Getting started

### With Docker (easiest)

```bash
git clone https://github.com/SahilLokwani77/url-shortener.git
cd url-shortener
docker compose up --build
```

Open http://localhost:3000

### Without Docker

You need Node.js 18+ and a running Redis (`redis://localhost:6379`).

```bash
git clone https://github.com/SahilLokwani77/url-shortener.git
cd url-shortener
npm install
cp .env.example .env     # on Windows: copy .env.example .env
npm start
```

For development with auto-restart use `npm run dev`.

### Run the tests

The tests use a real Redis (database 15, flushed before each test), so start Redis first.

```bash
npm test
```

Use `TEST_REDIS_URL` to point the tests at a different Redis.

## API

### `POST /api/shorten`

```json
{ "url": "https://example.com/some/long/path", "alias": "my-link", "expiresInDays": 7 }
```

`alias` and `expiresInDays` are optional.

**201 Created**
```json
{
  "code": "my-link",
  "shortUrl": "http://localhost:3000/my-link",
  "url": "https://example.com/some/long/path",
  "expiresAt": "2026-12-27T10:00:00.000Z"
}
```

| Status | Meaning |
|---|---|
| 400 | Invalid URL, alias or expiry |
| 409 | Alias already taken |
| 429 | Rate limit exceeded (see `Retry-After`) |

### `GET /:code`

Redirects (`302`) to the original URL.

| Status | Meaning |
|---|---|
| 302 | Redirect. `X-Cache` shows `HIT`, `MISS` or `BYPASS` (Redis unavailable) |
| 404 | Unknown code |
| 410 | Link has expired |
| 429 | Rate limit exceeded |

### `GET /api/stats/:code`

```json
{
  "code": "my-link",
  "url": "https://example.com/some/long/path",
  "createdAt": "2026-12-20T10:00:00.000Z",
  "expiresAt": null,
  "totalClicks": 42,
  "lastClickedAt": "2026-12-20T11:30:12.000Z",
  "last7Days": [
    { "day": "2026-12-14", "clicks": 0 },
    { "day": "2026-12-20", "clicks": 42 }
  ],
  "updatedWithinSeconds": 5
}
```

Click counts can trail real traffic by up to `updatedWithinSeconds` because clicks are written in batches. Days are in UTC.

### `GET /health`

```json
{ "status": "ok", "db": "up", "redis": "up" }
```

Returns `503` only if the database is down.

## Configuration

All settings are environment variables. See [`.env.example`](.env.example).

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Port to listen on |
| `BASE_URL` | `http://localhost:PORT` | Public address used to build short links |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection |
| `DB_PATH` | `./data/urls.db` | SQLite file |
| `TRUST_PROXY` | `false` | Set `true` behind a reverse proxy so the real client IP is used for rate limiting |
| `CACHE_TTL_SECONDS` | `3600` | How long a link stays in the cache |
| `NEGATIVE_CACHE_TTL_SECONDS` | `60` | How long "not found" is cached |
| `CLICK_FLUSH_INTERVAL_MS` | `5000` | How often buffered clicks are written to SQLite |
| `RATE_WINDOW_MS` | `60000` | Rate limit window |
| `RATE_LIMIT_SHORTEN` | `10` | Link creations per IP per window |
| `RATE_LIMIT_REDIRECT` | `120` | Redirects per IP per window |
| `RATE_LIMIT_API` | `60` | Stats requests per IP per window |

## Project structure

```
src/
  server.js       start-up, click flush job, graceful shutdown
  app.js          Express app (JSON parsing, static page, error handling)
  routes.js       shorten, stats, redirect and health endpoints
  resolver.js     cache-aside lookup with negative caching
  clicks.js       buffered click counting and batch flush
  rateLimiter.js  Redis rate limiting middleware
  redis.js        Redis client and atomic Lua script
  db.js           SQLite schema and queries
  validate.js     URL and alias validation
  codegen.js      random short code generation
  config.js       environment configuration
public/index.html small demo page
test/             Jest + Supertest tests against a real Redis
```

## Known limitations and next steps

- **Fixed-window rate limiting** allows a short burst at a window boundary. A sliding window or token bucket would be smoother.
- **SQLite** is a single-file database, so it suits one app instance. For several instances, switch to PostgreSQL and keep Redis as the shared cache and counter.
- **No user accounts**, so links cannot be edited or deleted. Adding authentication and link ownership is the natural next step.
- Analytics only count clicks per day. Referrer, country and device breakdowns could be added to the buffered events.
- Cache hit-rate metrics (Prometheus) would help tune TTLs.

## License

MIT
