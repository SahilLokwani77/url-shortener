const PENDING_KEY = 'clicks:pending';

const dayKey = (date = new Date()) => date.toISOString().slice(0, 10);

// Hot path: one cheap Redis increment per click. No database write happens
// while the visitor waits for their redirect.
function recordClick(redis, code) {
  return redis.hincrby(PENDING_KEY, `${code}|${dayKey()}`, 1);
}

// Background job: move buffered counts from Redis into SQLite in one batch.
// RENAME is atomic, so clicks that arrive during the flush go to a fresh
// hash and are picked up by the next run. Nothing is counted twice or lost.
async function flushClicks(redis, db) {
  const staging = `clicks:flushing:${process.pid}:${Date.now()}`;
  try {
    await redis.rename(PENDING_KEY, staging);
  } catch (err) {
    if (/no such key/i.test(err.message)) return 0;
    throw err;
  }

  const raw = await redis.hgetall(staging);
  const entries = Object.entries(raw).map(([field, count]) => {
    const split = field.lastIndexOf('|');
    return { code: field.slice(0, split), day: field.slice(split + 1), count: Number(count) };
  });

  try {
    db.applyClickBatch(entries);
  } catch (err) {
    // Database write failed: put the counts back so the next flush retries.
    const pipeline = redis.pipeline();
    for (const e of entries) pipeline.hincrby(PENDING_KEY, `${e.code}|${e.day}`, e.count);
    pipeline.del(staging);
    await pipeline.exec();
    throw err;
  }

  await redis.del(staging);
  return entries.length;
}

module.exports = { recordClick, flushClicks, dayKey, PENDING_KEY };
