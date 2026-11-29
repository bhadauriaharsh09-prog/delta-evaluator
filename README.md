# Delta Exchange | Platform Evaluator

Paste a platform URL, click **Generate One-Pager**, and a researched one-pager appears in about 1–3 minutes. Every report is saved to a shared leaderboard that anyone with the link can view and download (PDF / HTML).

- **Hosting:** Railway (Free plan)
- **Web search and page reading:** Tavily (free: 1,000 credits a month)
- **AI that writes the report:** Groq (free plan, model `openai/gpt-oss-120b`)
- **No dependencies:** plain Node 20. The 7 existing reports are pre-loaded from `seed.json`.

---

## Deploy in 8 steps (about 15 minutes)

### 1. Get a free Tavily key
1. Go to **https://app.tavily.com** and sign up. No card is needed.
2. Copy your API key (it starts with `tvly-`).

### 2. Get a free Groq key
1. Go to **https://console.groq.com** and sign up. No card is needed.
2. Open **API Keys**, choose **Create API Key**, and copy it (it starts with `gsk_`).

### 3. Put the code on GitHub
1. Sign in at **https://github.com** and create a **New repository**, for example `delta-evaluator`. It can be **Private**.
2. On the empty repo page, click **uploading an existing file**.
3. Drag in **everything inside** the unzipped `delta-evaluator` folder: `server.js`, `package.json`, `seed.json`, `README.md`, `.gitignore` and the `public` folder.
4. Click **Commit changes**.

### 4. Create the Railway project
1. Go to **https://railway.com** and **Login with GitHub**.
2. Click **New Project**, choose **Deploy from GitHub repo**, and pick `delta-evaluator`. Allow Railway access to the repo if it asks.
3. Railway detects Node and runs `npm start` by itself.

### 5. Add a volume, so reports survive restarts
1. In the project, right-click the service (or use **+ Create**) and choose **Volume**.
2. Attach it to the `delta-evaluator` service with mount path **`/data`**.

### 6. Add the variables
Open the service, go to **Variables**, and add:

| Name | Value |
|---|---|
| `TAVILY_API_KEY` | your `tvly-...` key |
| `GROQ_API_KEY` | your `gsk_...` key |
| `ADMIN_TOKEN` | a password only you know (used to delete, import and switch public view) |
| `DATA_DIR` | `/data` |

Optional:

| Name | Default | Meaning |
|---|---|---|
| `DAILY_LIMIT` | `20` | new reports per day, for everyone together |
| `PER_IP_DAILY` | `5` | new reports per day, per visitor |
| `REUSE_DAYS` | `7` | a URL evaluated in the last N days shows the saved report instead of re-researching |
| `GROQ_MODEL` | `openai/gpt-oss-120b` | Groq model id |

Railway redeploys automatically after you save.

### 7. Get the public link
1. Go to **Settings**, then **Networking**, then **Generate Domain**.
2. You get an address like `https://delta-evaluator-production.up.railway.app`. That's the link to share.

### 8. Test it
1. Open the link. The 7 reports should be on the leaderboard.
2. Click **Admin** (bottom right) and sign in with your `ADMIN_TOKEN`.
3. Paste a platform URL and click **Generate One-Pager**. Watch the progress bar, and the report opens by itself when it's ready.

---

## How it works

1. **Generate** adds the URL to a queue. Reports run one at a time to stay inside Groq's free per-minute limit.
2. **Website:** Tavily reads the homepage, `/pricing` and `/about`.
3. **Social profiles:** the server finds the platform's own Telegram, Instagram and YouTube links on its website and reads those profile pages for member, follower and subscriber counts.
4. **Search:** Tavily searches for features and pricing, reviews (Google, Trustpilot), Reddit, and any social channel whose count wasn't readable.
5. **Writing:** Groq writes the one-pager as JSON, following the scoring guide calibrated on the 7 existing reports. The server checks and cleans the JSON, then saves it.

Each report uses about **6–8 Tavily credits**, so the free 1,000 credits cover roughly **125–165 reports a month**.

## Limits and honest caveats

- **Railway Free plan:** the app sleeps after a few idle minutes, and the first visit after that takes a few seconds. It includes $1 of usage a month. If that runs out, the site stops until next month, but the data on the volume is kept.
- **Quality:** reports come from a free open model reading search results, not from manual research. Expect more "not found" entries than the original reports. Instagram usually hides follower counts from logged-out readers. There is no signup or login testing. The "Tested via temp-email signup" section lists the public pages that were reviewed.
- **Quota exhausted:** if Tavily's monthly credits run out, Generate shows a message, while the leaderboard and downloads keep working.
- **Server restart during a report:** that one report is lost and needs to be generated again. Saved reports are safe on the volume.

## Run locally (optional)

```bash
TAVILY_API_KEY=tvly-... GROQ_API_KEY=gsk_... ADMIN_TOKEN=choose-one npm start
# then open http://localhost:3000
```
