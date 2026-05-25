require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const path = require('path');
const fs = require('fs');
const db = require('./db');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '../public')));

const {
  INSTAGRAM_APP_ID,
  INSTAGRAM_APP_SECRET,
  PORT = 3000
} = process.env;

const REDIRECT_URI = `http://localhost:${PORT}/auth/callback`;
const IG_API = 'https://graph.instagram.com/v21.0';

// ─── Auth: kick off Instagram OAuth ───────────────────────────────────────────
app.get('/auth/login', (req, res) => {
  const scopes = [
    'instagram_basic',
    'instagram_manage_insights',
    'pages_read_engagement',
    'pages_show_list',
    'business_management'
  ].join(',');

  const url = `https://api.instagram.com/oauth/authorize` +
    `?client_id=${INSTAGRAM_APP_ID}` +
    `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
    `&scope=${scopes}` +
    `&response_type=code`;

  res.redirect(url);
});

// ─── Auth: callback — exchange code for token ──────────────────────────────────
app.get('/auth/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).send('No code returned from Instagram.');

  try {
    // Step 1: short-lived token
    const tokenRes = await fetch('https://api.instagram.com/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: INSTAGRAM_APP_ID,
        client_secret: INSTAGRAM_APP_SECRET,
        grant_type: 'authorization_code',
        redirect_uri: REDIRECT_URI,
        code
      })
    });
    const tokenData = await tokenRes.json();
    if (tokenData.error) throw new Error(tokenData.error_message);

    const shortToken = tokenData.access_token;
    const userId = tokenData.user_id;

    // Step 2: exchange for long-lived token (60-day)
    const longRes = await fetch(
      `https://graph.instagram.com/access_token` +
      `?grant_type=ig_exchange_token` +
      `&client_secret=${INSTAGRAM_APP_SECRET}` +
      `&access_token=${shortToken}`
    );
    const longData = await longRes.json();
    if (longData.error) throw new Error(longData.error?.message);

    const longToken = longData.access_token;

    // Persist token to .env and DB
    db.saveToken(userId, longToken);
    updateEnvFile(userId, longToken);

    res.redirect('/?auth=success');
  } catch (err) {
    console.error('Auth error:', err.message);
    res.redirect('/?auth=error&msg=' + encodeURIComponent(err.message));
  }
});

// ─── Auth status ────────────────────────────────────────────────────────────
app.get('/api/auth/status', (req, res) => {
  const token = db.getToken();
  if (!token) return res.json({ connected: false });

  res.json({
    connected: true,
    userId: token.user_id,
    tokenExpiry: token.expires_at
  });
});

// ─── Profile ────────────────────────────────────────────────────────────────
app.get('/api/profile', async (req, res) => {
  const token = db.getToken();
  if (!token) return res.status(401).json({ error: 'Not authenticated' });

  try {
    const r = await igFetch(`/${token.user_id}?fields=id,username,name,biography,followers_count,follows_count,media_count,profile_picture_url`, token.access_token);
    res.json(r);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Media + engagement ──────────────────────────────────────────────────────
app.get('/api/media', async (req, res) => {
  const token = db.getToken();
  if (!token) return res.status(401).json({ error: 'Not authenticated' });

  try {
    // Fetch recent media with engagement
    const mediaRes = await igFetch(
      `/${token.user_id}/media?fields=id,caption,media_type,timestamp,like_count,comments_count&limit=50`,
      token.access_token
    );

    // For each post, fetch who liked/commented and store engagers
    const posts = mediaRes.data || [];
    const engagerMap = {};

    for (const post of posts.slice(0, 20)) {
      // Fetch commenters
      try {
        const commentsRes = await igFetch(
          `/${post.id}/comments?fields=id,username,timestamp&limit=50`,
          token.access_token
        );
        for (const c of (commentsRes.data || [])) {
          if (!engagerMap[c.username]) engagerMap[c.username] = { username: c.username, comments: 0, likes: 0, storyViews: 0, lastSeen: c.timestamp };
          engagerMap[c.username].comments += 3; // weighted
          if (c.timestamp > engagerMap[c.username].lastSeen) engagerMap[c.username].lastSeen = c.timestamp;
        }
      } catch (_) {}
    }

    // Save engagers to DB
    for (const [username, data] of Object.entries(engagerMap)) {
      db.upsertEngager(username, data);
    }

    res.json({ posts, engagerCount: Object.keys(engagerMap).length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Story views (poll within 24hr window) ──────────────────────────────────
app.get('/api/stories/sync', async (req, res) => {
  const token = db.getToken();
  if (!token) return res.status(401).json({ error: 'Not authenticated' });

  try {
    const storiesRes = await igFetch(
      `/${token.user_id}/stories?fields=id,timestamp`,
      token.access_token
    );
    const stories = storiesRes.data || [];
    let totalViews = 0;

    for (const story of stories) {
      try {
        const insightsRes = await igFetch(
          `/${story.id}/insights?metric=reach`,
          token.access_token
        );
        // Note: Instagram doesn't expose individual viewer usernames via API
        // We get reach count only
        const reach = insightsRes.data?.[0]?.values?.[0]?.value || 0;
        totalViews += reach;
      } catch (_) {}
    }

    res.json({ storiesFound: stories.length, totalReach: totalViews });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Contacts (from DB) ──────────────────────────────────────────────────────
app.get('/api/contacts', (req, res) => {
  const { city, type } = req.query;
  const contacts = db.getContacts({ city, type });
  res.json(contacts);
});

app.put('/api/contacts/:username', (req, res) => {
  const { username } = req.params;
  const updates = req.body; // { city, type, notes, tags }
  db.updateContact(username, updates);
  res.json({ ok: true });
});

app.post('/api/contacts/:username/note', (req, res) => {
  const { username } = req.params;
  const { note } = req.body;
  db.saveNote(username, note);
  res.json({ ok: true });
});

// ─── Import Instagram data export (followers JSON) ──────────────────────────
app.post('/api/import/followers', express.json({ limit: '50mb' }), (req, res) => {
  const { followers } = req.body;
  if (!Array.isArray(followers)) return res.status(400).json({ error: 'Expected { followers: [...] }' });

  let imported = 0;
  for (const f of followers) {
    // Instagram export format: { string_list_data: [{ value: "username", timestamp: 123 }] }
    const username = f.string_list_data?.[0]?.value || f.username;
    const timestamp = f.string_list_data?.[0]?.timestamp || Date.now() / 1000;
    if (username) {
      db.upsertFollower(username, { followedAt: timestamp, source: 'import' });
      imported++;
    }
  }

  res.json({ imported });
});

// ─── Follower snapshot + unfollow detection ──────────────────────────────────
app.post('/api/followers/snapshot', express.json({ limit: '10mb' }), (req, res) => {
  const { usernames } = req.body;
  if (!Array.isArray(usernames)) return res.status(400).json({ error: 'Expected { usernames: [...] }' });

  const result = db.detectUnfollows(usernames);
  res.json(result);
});

// ─── Alerts ─────────────────────────────────────────────────────────────────
app.get('/api/alerts', (req, res) => {
  const alerts = db.getAlerts();
  res.json(alerts);
});

// ─── Token refresh ───────────────────────────────────────────────────────────
app.post('/api/auth/refresh', async (req, res) => {
  const token = db.getToken();
  if (!token) return res.status(401).json({ error: 'Not authenticated' });

  try {
    const r = await fetch(
      `https://graph.instagram.com/refresh_access_token` +
      `?grant_type=ig_refresh_token` +
      `&access_token=${token.access_token}`
    );
    const data = await r.json();
    if (data.error) throw new Error(data.error.message);

    db.saveToken(token.user_id, data.access_token);
    res.json({ ok: true, expiresIn: data.expires_in });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Analytics ───────────────────────────────────────────────────────────────
app.get('/api/analytics', async (req, res) => {
  const token = db.getToken();
  if (!token) return res.status(401).json({ error: 'Not authenticated' });

  try {
    const profileRes = await igFetch(
      `/${token.user_id}?fields=followers_count,media_count`,
      token.access_token
    );

    const insightsRes = await igFetch(
      `/${token.user_id}/insights?metric=impressions,reach,profile_views&period=day&since=${daysAgo(30)}&until=${now()}`,
      token.access_token
    ).catch(() => ({ data: [] }));

    const stats = db.getStats();
    res.json({
      followersCount: profileRes.followers_count,
      mediaCount: profileRes.media_count,
      insights: insightsRes.data || [],
      ...stats
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Helpers ─────────────────────────────────────────────────────────────────
async function igFetch(path, token) {
  const url = path.startsWith('http') ? path : `${IG_API}${path}`;
  const separator = url.includes('?') ? '&' : '?';
  const res = await fetch(`${url}${separator}access_token=${token}`);
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
  return data;
}

function daysAgo(n) { return Math.floor((Date.now() / 1000) - (n * 86400)); }
function now() { return Math.floor(Date.now() / 1000); }

function updateEnvFile(userId, token) {
  const envPath = path.join(__dirname, '../.env');
  let content = '';
  if (fs.existsSync(envPath)) content = fs.readFileSync(envPath, 'utf8');
  else content = fs.readFileSync(path.join(__dirname, '../.env.example'), 'utf8');

  content = setEnvVar(content, 'INSTAGRAM_ACCESS_TOKEN', token);
  content = setEnvVar(content, 'INSTAGRAM_USER_ID', userId);
  fs.writeFileSync(envPath, content);
}

function setEnvVar(content, key, value) {
  const line = `${key}=${value}`;
  const regex = new RegExp(`^${key}=.*$`, 'm');
  return regex.test(content) ? content.replace(regex, line) : content + `\n${line}`;
}

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n✦ Venue is running at http://localhost:${PORT}\n`);
  console.log(`  Connect Instagram → http://localhost:${PORT}/auth/login`);
  console.log(`  Dashboard       → http://localhost:${PORT}\n`);
});
