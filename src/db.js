const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS urls (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  code            TEXT    NOT NULL UNIQUE,
  url             TEXT    NOT NULL,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER,
  clicks          INTEGER NOT NULL DEFAULT 0,
  last_clicked_at INTEGER
);

CREATE TABLE IF NOT EXISTS daily_clicks (
  code  TEXT    NOT NULL,
  day   TEXT    NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (code, day)
);
`;

function createDb(file) {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  }
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);

  const insert = db.prepare(
    'INSERT INTO urls (code, url, created_at, expires_at) VALUES (?, ?, ?, ?)'
  );
  const findByCode = db.prepare('SELECT * FROM urls WHERE code = ?');
  const addClicks = db.prepare(
    'UPDATE urls SET clicks = clicks + ?, last_clicked_at = ? WHERE code = ?'
  );
  const upsertDaily = db.prepare(
    `INSERT INTO daily_clicks (code, day, count) VALUES (?, ?, ?)
     ON CONFLICT (code, day) DO UPDATE SET count = count + excluded.count`
  );
  const dailyClicks = db.prepare(
    'SELECT day, count FROM daily_clicks WHERE code = ? AND day >= ? ORDER BY day'
  );

  const applyBatch = db.transaction((entries) => {
    const now = Date.now();
    for (const { code, day, count } of entries) {
      addClicks.run(count, now, code);
      upsertDaily.run(code, day, count);
    }
  });

  return {
    // Returns false when the code is already taken (UNIQUE constraint).
    insertUrl(code, url, createdAt, expiresAt) {
      try {
        insert.run(code, url, createdAt, expiresAt);
        return true;
      } catch (err) {
        if (String(err.code).startsWith('SQLITE_CONSTRAINT')) return false;
        throw err;
      }
    },
    findByCode: (code) => findByCode.get(code),
    applyClickBatch: (entries) => applyBatch(entries),
    getDailyClicks: (code, sinceDay) => dailyClicks.all(code, sinceDay),
    ping: () => db.prepare('SELECT 1').get(),
    close: () => db.close(),
  };
}

module.exports = { createDb };
