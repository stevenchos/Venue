const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DATA_DIR = path.join(__dirname, '../data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'venue.db'));

// ─── Schema ──────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS tokens (
    id INTEGER PRIMARY KEY,
    user_id TEXT NOT NULL,
    access_token TEXT NOT NULL,
    created_at INTEGER DEFAULT (unixepoch()),
    expires_at INTEGER DEFAULT (unixepoch() + 5184000)
  );

  CREATE TABLE IF NOT EXISTS contacts (
    username TEXT PRIMARY KEY,
    display_name TEXT,
    city TEXT DEFAULT '',
    neighborhood TEXT DEFAULT '',
    type TEXT DEFAULT 'unknown',
    tags TEXT DEFAULT '[]',
    notes TEXT DEFAULT '',
    score INTEGER DEFAULT 0,
    comments_score INTEGER DEFAULT 0,
    likes_score INTEGER DEFAULT 0,
    story_views_score INTEGER DEFAULT 0,
    last_seen TEXT,
    followed_at INTEGER,
    source TEXT DEFAULT 'api',
    is_follower INTEGER DEFAULT 1,
    unfollowed_at INTEGER,
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS follower_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    usernames TEXT NOT NULL,
    taken_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    username TEXT,
    message TEXT,
    score INTEGER DEFAULT 0,
    read INTEGER DEFAULT 0,
    created_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS timeline (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL,
    event_type TEXT NOT NULL,
    description TEXT,
    post_id TEXT,
    occurred_at INTEGER DEFAULT (unixepoch())
  );
`);

// ─── Token ───────────────────────────────────────────────────────────────────
function saveToken(userId, accessToken) {
  db.prepare(`
    INSERT OR REPLACE INTO tokens (id, user_id, access_token, expires_at)
    VALUES (1, ?, ?, unixepoch() + 5184000)
  `).run(userId, accessToken);
}

function getToken() {
  return db.prepare('SELECT * FROM tokens WHERE id = 1').get();
}

// ─── Contacts / Engagers ─────────────────────────────────────────────────────
function upsertEngager(username, data) {
  const existing = db.prepare('SELECT * FROM contacts WHERE username = ?').get(username);

  if (existing) {
    db.prepare(`
      UPDATE contacts SET
        comments_score = comments_score + ?,
        likes_score = likes_score + ?,
        score = comments_score + likes_score + story_views_score + ?,
        last_seen = COALESCE(?, last_seen),
        updated_at = unixepoch()
      WHERE username = ?
    `).run(
      data.comments || 0,
      data.likes || 0,
      data.comments || 0,
      data.lastSeen || null,
      username
    );
  } else {
    db.prepare(`
      INSERT INTO contacts (username, comments_score, likes_score, score, last_seen, source)
      VALUES (?, ?, ?, ?, ?, 'api')
    `).run(
      username,
      data.comments || 0,
      data.likes || 0,
      (data.comments || 0) + (data.likes || 0),
      data.lastSeen || null
    );
  }
}

function upsertFollower(username, data) {
  const existing = db.prepare('SELECT * FROM contacts WHERE username = ?').get(username);
  if (!existing) {
    db.prepare(`
      INSERT INTO contacts (username, followed_at, source, is_follower)
      VALUES (?, ?, ?, 1)
    `).run(username, data.followedAt || Math.floor(Date.now() / 1000), data.source || 'import');
  }
}

function updateContact(username, updates) {
  const allowed = ['city', 'neighborhood', 'type', 'notes', 'display_name', 'tags'];
  const sets = [];
  const vals = [];

  for (const [k, v] of Object.entries(updates)) {
    if (allowed.includes(k)) {
      sets.push(`${k} = ?`);
      vals.push(typeof v === 'object' ? JSON.stringify(v) : v);
    }
  }

  if (sets.length === 0) return;
  sets.push('updated_at = unixepoch()');
  vals.push(username);

  db.prepare(`UPDATE contacts SET ${sets.join(', ')} WHERE username = ?`).run(...vals);
}

function saveNote(username, note) {
  db.prepare('UPDATE contacts SET notes = ?, updated_at = unixepoch() WHERE username = ?').run(note, username);
}

function getContacts({ city, type } = {}) {
  let query = 'SELECT * FROM contacts WHERE is_follower = 1';
  const params = [];

  if (city && city !== 'all') {
    query += ' AND city LIKE ?';
    params.push(`%${city}%`);
  }
  if (type && type !== 'all') {
    query += ' AND type = ?';
    params.push(type);
  }

  query += ' ORDER BY score DESC';
  const rows = db.prepare(query).all(...params);

  return rows.map(r => ({
    ...r,
    tags: tryParse(r.tags, []),
    health: healthLabel(r),
  }));
}

// ─── Unfollow detection ───────────────────────────────────────────────────────
function detectUnfollows(currentUsernames) {
  const currentSet = new Set(currentUsernames);

  // Save snapshot
  db.prepare('INSERT INTO follower_snapshots (usernames) VALUES (?)').run(
    JSON.stringify(currentUsernames)
  );

  // Get last snapshot
  const prev = db.prepare(
    'SELECT usernames FROM follower_snapshots ORDER BY taken_at DESC LIMIT 1 OFFSET 1'
  ).get();

  if (!prev) return { unfollows: [], newFollowers: [], message: 'First snapshot saved' };

  const prevSet = new Set(JSON.parse(prev.usernames));

  const unfollows = [...prevSet].filter(u => !currentSet.has(u));
  const newFollowers = [...currentSet].filter(u => !prevSet.has(u));

  // Mark unfollowers in DB and create alerts
  for (const username of unfollows) {
    db.prepare('UPDATE contacts SET is_follower = 0, unfollowed_at = unixepoch() WHERE username = ?').run(username);
    const contact = db.prepare('SELECT score FROM contacts WHERE username = ?').get(username);
    const score = contact?.score || 0;

    db.prepare(`
      INSERT INTO alerts (type, username, message, score)
      VALUES ('unfollow', ?, ?, ?)
    `).run(username, `@${username} unfollowed you`, score);
  }

  // Mark new followers and alert
  for (const username of newFollowers) {
    upsertFollower(username, { source: 'snapshot' });
    db.prepare(`
      INSERT INTO alerts (type, username, message)
      VALUES ('new_follower', ?, ?)
    `).run(username, `@${username} started following you`);
  }

  return { unfollows, newFollowers };
}

// ─── Alerts ──────────────────────────────────────────────────────────────────
function getAlerts() {
  return db.prepare(
    'SELECT * FROM alerts ORDER BY created_at DESC LIMIT 50'
  ).all();
}

// ─── Stats ───────────────────────────────────────────────────────────────────
function getStats() {
  const totalFollowers = db.prepare('SELECT COUNT(*) as n FROM contacts WHERE is_follower = 1').get().n;
  const unfollowsThisWeek = db.prepare(
    "SELECT COUNT(*) as n FROM contacts WHERE is_follower = 0 AND unfollowed_at > unixepoch() - 604800"
  ).get().n;
  const newThisWeek = db.prepare(
    "SELECT COUNT(*) as n FROM contacts WHERE followed_at > unixepoch() - 604800"
  ).get().n;
  const dormant = db.prepare(
    "SELECT COUNT(*) as n FROM contacts WHERE is_follower = 1 AND (last_seen IS NULL OR last_seen < datetime('now', '-90 days'))"
  ).get().n;
  const citiesCount = db.prepare(
    "SELECT COUNT(DISTINCT city) as n FROM contacts WHERE city != '' AND is_follower = 1"
  ).get().n;

  return { totalFollowers, unfollowsThisWeek, newThisWeek, dormant, citiesCount };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
function healthLabel(contact) {
  if (!contact.last_seen) return 'unknown';
  const daysSince = (Date.now() / 1000 - new Date(contact.last_seen).getTime() / 1000) / 86400;
  if (daysSince < 30) return 'active';
  if (daysSince < 90) return 'cooling';
  return 'dormant';
}

function tryParse(str, fallback) {
  try { return JSON.parse(str); } catch { return fallback; }
}

module.exports = {
  saveToken, getToken,
  upsertEngager, upsertFollower,
  updateContact, saveNote,
  getContacts, detectUnfollows,
  getAlerts, getStats
};
