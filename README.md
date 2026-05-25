# Venue — Instagram CRM
### Your Instagram network, organized by who matters and where they are.

---

## Setup (20 minutes total)

### Step 1 — Install Node.js
Download from https://nodejs.org (LTS version). Verify:
```bash
node --version   # should print v18 or higher
```

### Step 2 — Install dependencies
```bash
cd venue
npm install
```

### Step 3 — Convert your Instagram to Creator/Business
1. Open Instagram → Profile → Edit profile → Switch to Professional account
2. Choose "Creator" (free, fully reversible)

### Step 4 — Create your Meta Developer App (15 min)
1. Go to https://developers.facebook.com
2. Click "My Apps" → "Create App"
3. Choose type: **Business**
4. Name it anything (e.g. "Venue CRM")
5. On the dashboard, click **"Add Product"** → find **Instagram Graph API** → click Set Up
6. In the left sidebar: **Instagram → API setup with Instagram login**
7. Copy your **App ID** and **App Secret** (shown on the Basic Settings page)
8. Under "Valid OAuth Redirect URIs" add: `http://localhost:3000/auth/callback`
9. Save changes

### Step 5 — Configure environment
```bash
cp .env.example .env
```
Open `.env` and fill in:
```
INSTAGRAM_APP_ID=your_app_id_here
INSTAGRAM_APP_SECRET=your_app_secret_here
```

### Step 6 — Run Venue
```bash
npm start
```
You'll see:
```
✦ Venue is running at http://localhost:3000
```

### Step 7 — Connect Instagram
1. Open http://localhost:3000
2. Click "Connect Instagram"
3. Log in and authorize the app
4. You'll be redirected back to Venue — you're connected!

### Step 8 — Sync your engagement data
Click "Sync now" in the sidebar. Venue will:
- Pull your recent posts and who liked/commented
- Build your initial engagement scores
- Log story views (within 24hr window)

---

## Import your followers list (for unfollow tracking)

The Instagram API doesn't expose your followers list directly.
Use Instagram's own data export to seed it:

1. Instagram → Settings → Your activity → Download your information
2. Select "Followers and following" → JSON format → Request download
3. You'll get an email in 24–48 hours with a download link
4. Unzip → find `followers_1.json`
5. In Venue: go to **Import data** → drop the file

Once imported, Venue tracks every delta — unfollows, new followers — automatically.

---

## What Venue can see (via official API)
| Data | Available |
|---|---|
| Your posts + like/comment counts | ✅ |
| Who commented on each post (usernames) | ✅ |
| Story reach (aggregate count) | ✅ |
| Your follower count | ✅ |
| Your following list | ❌ (not in API) |
| Individual story viewers | ❌ (not in API) |
| Follower locations | ❌ (you assign manually) |
| DM history | ❌ (not in API) |

---

## Token refresh
Instagram access tokens expire after 60 days.
Go to Settings → Refresh access token to renew.
(Venue will remind you before it expires.)

---

## File structure
```
venue/
├── server/
│   ├── index.js     # Express API server
│   └── db.js        # SQLite database layer
├── public/
│   └── index.html   # Full frontend app
├── data/
│   └── venue.db     # Your local database (auto-created)
├── .env             # Your credentials (never share this)
├── .env.example     # Template
└── package.json
```

---

## Privacy
- Everything runs locally on your machine
- Your data never leaves your computer
- The `.env` file contains your token — keep it private
- The `data/venue.db` file is your database — back it up occasionally
