// Delta Exchange | Platform Evaluator — server
// Zero dependencies. Node 20+ (uses global fetch).
// Research: Tavily (web search + page extraction) -> Groq (writes the one-pager as JSON).
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------- config ----------
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const TAVILY_API_KEY = process.env.TAVILY_API_KEY || '';
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const DAILY_LIMIT = Number(process.env.DAILY_LIMIT) || 20;      // reports per day, everyone together
const PER_IP_DAILY = Number(process.env.PER_IP_DAILY) || 5;     // reports per day, per visitor
const REUSE_DAYS = Number(process.env.REUSE_DAYS) || 7;          // reuse a fresh report instead of re-researching
const TAVILY_BASE = process.env.TAVILY_BASE || 'https://api.tavily.com';
const GROQ_BASE = process.env.GROQ_BASE || 'https://api.groq.com/openai/v1';

fs.mkdirSync(DATA_DIR, { recursive: true });
const REPORTS_FILE = path.join(DATA_DIR, 'reports.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const USAGE_FILE = path.join(DATA_DIR, 'usage.json');

// ---------- storage (JSON files, atomic writes) ----------
function readJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJSON(file, value) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}
let reports = readJSON(REPORTS_FILE, null);
if (!reports) {
  const seed = readJSON(path.join(__dirname, 'seed.json'), []);
  reports = {};
  for (const r of seed) reports[idFor(r.url || r.platform)] = r;
  writeJSON(REPORTS_FILE, reports);
}
let settings = readJSON(SETTINGS_FILE, { public: true });
let usage = readJSON(USAGE_FILE, { day: '', total: 0, ips: {} });

function idFor(u) {
  const h = String(u || 'x').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
  return (h.replace(/[^a-z0-9.-]/g, '-') || 'platform').slice(0, 120);
}
function todayIST() { return new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10); }
function rollUsage() { const d = todayIST(); if (usage.day !== d) usage = { day: d, total: 0, ips: {} }; }

// ---------- job queue (one at a time, to stay inside Groq's free per-minute limits) ----------
const jobs = new Map();   // id -> {id,url,status,step,createdAt,reportId,error,ip}
const order = [];          // queued job ids
let running = null;

function queuePosition(id) { const i = order.indexOf(id); return i < 0 ? 0 : i + (running ? 1 : 0); }
function publicJob(j) {
  return { id: j.id, url: j.url, status: j.status, step: j.step, reportId: j.reportId || null, error: j.error || null,
           position: j.status === 'queued' ? queuePosition(j.id) : 0, createdAt: j.createdAt };
}
async function pump() {
  if (running || !order.length) return;
  const id = order.shift(); const job = jobs.get(id); if (!job) return pump();
  running = job; job.status = 'researching';
  try {
    const report = await research(job.url, s => { job.step = s; });
    const rid = idFor(job.url);
    reports[rid] = report; writeJSON(REPORTS_FILE, reports);
    job.status = 'done'; job.reportId = rid; job.step = 'Done';
  } catch (e) {
    job.status = 'failed'; job.error = String(e && e.message || e).slice(0, 300);
    console.error('[job failed]', job.url, e);
  } finally {
    running = null;
    setTimeout(() => { for (const [k, j] of jobs) if (Date.now() - j.createdAt > 6 * 3600e3) jobs.delete(k); }, 0);
    pump();
  }
}

// ---------- research ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function postJSON(url, body, headers, tries = 3) {
  for (let a = 1; ; a++) {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
    if (res.status === 429 && a < tries) {
      const wait = Math.min(65, Number(res.headers.get('retry-after')) || 20 * a);
      await sleep(wait * 1000); continue;
    }
    const text = await res.text();
    if (!res.ok) { const err = new Error(`${new URL(url).host} ${res.status}: ${text.slice(0, 200)}`); err.status = res.status; throw err; }
    return JSON.parse(text);
  }
}
async function tavilySearch(query, max = 5) {
  try {
    const r = await postJSON(TAVILY_BASE + '/search', { query, search_depth: 'basic', max_results: max, include_answer: false, topic: 'general' }, { Authorization: 'Bearer ' + TAVILY_API_KEY });
    return (r.results || []).map(x => ({ title: String(x.title || '').slice(0, 120), url: String(x.url || ''), text: String(x.content || '').replace(/\s+/g, ' ').slice(0, 260) }));
  } catch (e) {
    if (e.status === 432 || e.status === 433) throw new Error('The free monthly search allowance is used up. New reports resume on the 1st of next month.');
    console.error('[tavily search]', query, e.message); return [];
  }
}
// Returns {url: raw markdown} for each page that could be read (1 credit per 5 pages).
async function tavilyExtract(urls) {
  urls = [...new Set(urls)].slice(0, 20); if (!urls.length) return {};
  try {
    const r = await postJSON(TAVILY_BASE + '/extract', { urls, extract_depth: 'basic', format: 'markdown' }, { Authorization: 'Bearer ' + TAVILY_API_KEY });
    const out = {}; for (const x of r.results || []) out[x.url] = String(x.raw_content || ''); return out;
  } catch (e) {
    if (e.status === 432 || e.status === 433) throw new Error('The free monthly search allowance is used up. New reports resume on the 1st of next month.');
    console.error('[tavily extract]', urls, e.message); return {};
  }
}
const squash = (t, n) => String(t || '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\s+/g, ' ').slice(0, n);

// Find the platform's own social profile links in its homepage markdown.
function socialLinks(md) {
  const links = String(md).match(/https?:\/\/[^\s)"'<>\]]+/g) || [];
  const pick = re => links.find(l => re.test(l) && !/share|intent|sharer|\/s\/|joinchat\?|\/(watch|shorts|p|reel)\b/i.test(l));
  return {
    telegram: pick(/^https?:\/\/(t\.me|telegram\.me)\/[A-Za-z0-9_+]{3,}/i),
    instagram: pick(/^https?:\/\/(www\.)?instagram\.com\/[A-Za-z0-9_.]{2,}/i),
    youtube: pick(/^https?:\/\/(www\.)?youtube\.com\/(@|c\/|channel\/|user\/)[^/?#]+/i),
    twitter: pick(/^https?:\/\/(www\.)?(twitter|x)\.com\/[A-Za-z0-9_]{2,}/i),
    linkedin: pick(/^https?:\/\/(www\.)?linkedin\.com\/company\/[^/?#]+/i),
  };
}
// Pull a follower / subscriber / member count out of a profile page's text, if it shows one.
function countFrom(text, kind) {
  const t = String(text || '').replace(/,(?=\d{3})/g, '');
  const n = '([\\d.]+\\s?[KMkm]?)';
  const re = { telegram: n + '\\s*(subscribers|members)', instagram: n + '\\s*(followers)', youtube: n + '\\s*(subscribers)' }[kind];
  if (!re) return null;
  const m = t.match(new RegExp(re, 'i'));
  return m ? m[1].replace(/\s/g, '') + ' ' + m[2].toLowerCase() : null;
}

const RUBRIC = `Scoring guide, calibrated on earlier reports (keep new scores consistent with these):
- Delta Exchange India itself (full algo stack: API, no-code bots, builder, marketplace): 8/10, viable, high.
- Tradzy (India crypto algo console, grid/DCA bots, backtests, already supports Delta live via API keys): 6/10, viable, medium.
- AlgoPulse (free no-code crypto algo platform, Delta India is its first listed exchange): 6/10, viable, medium.
- ChartX (browser trading workstation, preset backtests, CFD-style instruments, not crypto perps): 5/10, viable, medium.
- Tredye (data/education site, no execution layer, but crypto F&O audience close to Delta's): 5/10, viable, medium.
- CoinDCX (direct competitor exchange with its own API desk): 4/10, not viable, low.
- TradeLabAI.in (Indian equities only, no crypto): 3/10, not viable, low.
viable = a realistic Delta Exchange India collaboration exists (routing order flow, API integration, audience or data partnership).`;

const SCHEMA = `{"platform":"Name","score":0-10 number,"viable":true|false,"priority":"high|medium|low",
"tech":{"supports_algo":"yes|partial|no","summary":["4-6 short bullets: what the product does, workflow, pricing"],"delta_fit":["2-5 bullets: fit with Delta Exchange India"],"features_tested":["bullets: what was reviewed (public pages) and what was not tested"]},
"web":{"google_rating":number or "Not found" or null,"reviews_count":number or null,"sentiment":["1-3 bullets"],"notes":["2-4 bullets: sources, caveats, same-name companies"]},
"social":{"telegram_members":"'<number> (<handle or t.me link>, <D Mon>)' or null","instagram_followers":"same format or null","youtube_subs":"same format or null","dau_mau":["bullets; 'Not published' if none"]}}`;

async function research(url, step) {
  if (!TAVILY_API_KEY || !GROQ_API_KEY) throw new Error('Server is missing TAVILY_API_KEY or GROQ_API_KEY.');
  const host = idFor(url);
  const brand = host.split('.')[0];
  step('Reading the website');
  const origin = new URL(url).origin;
  const site = await tavilyExtract([url, origin + '/pricing', origin + '/about']);
  const links = socialLinks(Object.values(site).join('\n'));
  const pages = Object.entries(site).map(([u, t]) => `### ${u}\n${squash(t, u === url ? 3000 : 1000)}`).join('\n\n');

  step('Reading their social profiles');
  const profileUrls = [links.telegram, links.instagram, links.youtube && links.youtube.replace(/\/?$/, '/about')].filter(Boolean);
  const prof = await tavilyExtract(profileUrls);
  const found = {};
  for (const k of ['telegram', 'instagram', 'youtube']) {
    const l = links[k]; if (!l) continue;
    const txt = prof[l] || prof[l.replace(/\/?$/, '/about')] || Object.entries(prof).find(([u]) => u.startsWith(l))?.[1] || '';
    found[k] = { link: l, count: countFrom(txt, k), text: squash(txt, 400) };
  }

  step('Searching features and pricing');
  const product = await tavilySearch(`${brand} ${host} algo trading features pricing`);
  step('Searching reviews');
  const reviews = await tavilySearch(`"${brand}" ${host} reviews trustpilot google rating`);
  const reddit = await tavilySearch(`${brand} ${host} reddit review`, 3);
  step('Searching social channels');
  const socialSearch = [];
  if (!found.telegram?.count) socialSearch.push(...await tavilySearch(`${brand} telegram t.me ${host} members`, 3));
  if (!found.instagram?.count) socialSearch.push(...await tavilySearch(`${brand} instagram followers ${host}`, 3));
  if (!found.youtube?.count) socialSearch.push(...await tavilySearch(`${brand} youtube channel subscribers ${host}`, 3));
  const fmt = (label, arr) => `## ${label}\n` + (arr.length ? arr.map(x => `- ${x.title} | ${x.url}\n  ${x.text}`).join('\n') : '- (no results)');
  const socialBlock = ['telegram', 'instagram', 'youtube'].map(k => {
    const f = found[k];
    if (!f) return `- ${k}: no link found on the platform's own website`;
    return `- ${k}: linked from the website: ${f.link}` + (f.count ? ` | count read from the profile page: ${f.count}` : ' | count not readable from the profile page') + (f.text ? `\n  profile text: ${f.text}` : '');
  }).join('\n') + (links.twitter ? `\n- x/twitter: ${links.twitter}` : '') + (links.linkedin ? `\n- linkedin: ${links.linkedin}` : '');
  const date = todayIST();
  const dMon = new Date(date + 'T12:00:00Z').toLocaleString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

  const prompt = `You are screening a platform as a possible algo-trading collaboration partner for Delta Exchange India (a crypto futures and options exchange with INR settlement, APIs, a TradingView webhook bot, Algo Builder and Algo Marketplace).
Platform URL: ${url}
Today: ${date} (write social dates as "${dMon}").

Use ONLY the research notes below. Never invent numbers. If something is not in the notes, use null and say "not found" in notes.
Social numbers: prefer a count read from a profile page linked from the platform's own website; write it as "<count> (<@handle or t.me/handle>, ${dMon})". A count that only appears in a search snippet for a profile NOT linked from the website must end with ", unconfirmed same business". A profile linked from the website but with no readable count: write "Profile found (<handle>), count not visible". No profile at all: null.
Search snippets may describe other companies with similar names: ignore those, and mention it in notes. No signup or login was done: say so in features_tested, and list the public pages that were reviewed.

${RUBRIC}

Reply with ONLY one JSON object in exactly this shape:
${SCHEMA}

# RESEARCH NOTES
## Website pages read
${pages || '(the website could not be read)'}

## Social profiles
${socialBlock}

${fmt('Product search', product)}

${fmt('Review search', reviews)}

${fmt('Reddit search', reddit)}

${fmt('Social search (only for channels without a readable count)', socialSearch)}`;

  step('Writing the one-pager');
  const body = { model: GROQ_MODEL, temperature: 0.2, max_completion_tokens: 2000, response_format: { type: 'json_object' },
    messages: [{ role: 'system', content: 'You write factual, concise due-diligence one-pagers as strict JSON. Bullets are short plain sentences.' }, { role: 'user', content: prompt }] };
  if (/gpt-oss/.test(GROQ_MODEL)) body.reasoning_effort = 'low';
  let out;
  try { out = await postJSON(GROQ_BASE + '/chat/completions', body, { Authorization: 'Bearer ' + GROQ_API_KEY }); }
  catch (e) {
    if (e.status === 400 && body.reasoning_effort) { delete body.reasoning_effort; out = await postJSON(GROQ_BASE + '/chat/completions', body, { Authorization: 'Bearer ' + GROQ_API_KEY }); }
    else throw e;
  }
  const raw = out && out.choices && out.choices[0] && out.choices[0].message && out.choices[0].message.content || '';
  let j;
  try { j = JSON.parse(raw); } catch { const m = raw.match(/\{[\s\S]*\}/); if (!m) throw new Error('The AI reply was not valid JSON.'); j = JSON.parse(m[0]); }
  return normalize(j, url, date);
}

// ---------- validation ----------
const arr = v => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map(x => String(x).slice(0, 400)).filter(Boolean).slice(0, 10);
const strOrNull = v => v == null || v === '' ? null : String(v).slice(0, 200);
function normalize(j, url, date) {
  const t = j.tech || {}, w = j.web || {}, s = j.social || {};
  const score = Math.max(0, Math.min(10, Math.round(Number(j.score) * 2) / 2 || 0));
  const algo = ['yes', 'partial', 'no'].includes(String(t.supports_algo).toLowerCase()) ? String(t.supports_algo).toLowerCase() : 'no';
  const gr = w.google_rating;
  return {
    platform: String(j.platform || idFor(url)).slice(0, 80), url: String(url).slice(0, 300), date,
    evaluatedAt: new Date().toISOString(), score, viable: j.viable === true || j.viable === 'true',
    priority: ['high', 'medium', 'low'].includes(String(j.priority).toLowerCase()) ? String(j.priority).toLowerCase() : 'low',
    tech: { supports_algo: algo, summary: arr(t.summary), delta_fit: arr(t.delta_fit), features_tested: arr(t.features_tested) },
    web: { google_rating: typeof gr === 'number' ? Math.max(0, Math.min(5, gr)) : strOrNull(gr), reviews_count: Number.isFinite(Number(w.reviews_count)) && w.reviews_count !== null && w.reviews_count !== '' ? Number(w.reviews_count) : null,
           sentiment: arr(w.sentiment), notes: arr(w.notes) },
    social: { telegram_members: strOrNull(s.telegram_members), instagram_followers: strOrNull(s.instagram_followers), youtube_subs: strOrNull(s.youtube_subs), dau_mau: arr(s.dau_mau) },
    source: 'auto'
  };
}

// ---------- http ----------
// Page files live in ./public, or at the top level if they were uploaded there (only these two are served from the top level).
const HAS_PUBLIC = fs.existsSync(path.join(__dirname, 'public', 'index.html'));
const STATIC = HAS_PUBLIC ? path.join(__dirname, 'public') : __dirname;
const ROOT_ALLOW = new Set(['index.html', 'logo.png']);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function send(res, code, obj, extra) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(JSON.stringify(obj));
}
function readBody(req, limit = 2_000_000) {
  return new Promise((ok, no) => { let n = 0; const c = [];
    req.on('data', d => { n += d.length; if (n > limit) { no(new Error('too large')); req.destroy(); } else c.push(d); });
    req.on('end', () => { try { ok(c.length ? JSON.parse(Buffer.concat(c).toString('utf8')) : {}); } catch { no(new Error('bad json')); } });
    req.on('error', no); });
}
function clientIp(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); }
function isAdmin(req) {
  if (!ADMIN_TOKEN) return false;
  const t = String(req.headers['x-admin-token'] || '');
  const a = Buffer.from(t), b = Buffer.from(ADMIN_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function validUrl(u) {
  try { const x = new URL(/^https?:\/\//i.test(u) ? u : 'https://' + u);
    if (!/^https?:$/.test(x.protocol) || !x.hostname.includes('.') || /^(localhost|127\.|10\.|192\.168\.|169\.254\.)/.test(x.hostname)) return null;
    return x.origin + (x.pathname === '/' ? '/' : x.pathname); } catch { return null; }
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  try {
    if (p === '/api/health') return send(res, 200, { ok: true });

    if (p === '/api/me' && req.method === 'GET') return send(res, 200, { admin: isAdmin(req), public: settings.public !== false });

    if (p === '/api/reports' && req.method === 'GET') {
      if (settings.public === false && !isAdmin(req)) return send(res, 200, { private: true, reports: [] });
      return send(res, 200, { private: false, reports: Object.entries(reports).map(([id, r]) => ({ ...r, _id: id })) });
    }

    if (p === '/api/generate' && req.method === 'POST') {
      if (settings.public === false && !isAdmin(req)) return send(res, 403, { error: 'This evaluator is private right now.' });
      const body = await readBody(req, 10_000);
      const url = validUrl(String(body.url || '').trim());
      if (!url) return send(res, 400, { error: 'That does not look like a public website URL.' });
      const rid = idFor(url);
      const existing = reports[rid];
      if (existing && !body.force && Date.now() - Date.parse(existing.evaluatedAt || existing.date) < REUSE_DAYS * 86400e3)
        return send(res, 200, { reused: true, reportId: rid });
      for (const j of jobs.values()) if (idFor(j.url) === rid && (j.status === 'queued' || j.status === 'researching')) return send(res, 200, { job: publicJob(j) });
      rollUsage();
      const ip = clientIp(req), admin = isAdmin(req);
      if (!admin && usage.total >= DAILY_LIMIT) return send(res, 429, { error: `Today's limit of ${DAILY_LIMIT} new reports is reached. Try again tomorrow (resets at midnight IST).` });
      if (!admin && (usage.ips[ip] || 0) >= PER_IP_DAILY) return send(res, 429, { error: `You've generated ${PER_IP_DAILY} reports today. Try again tomorrow.` });
      usage.total++; usage.ips[ip] = (usage.ips[ip] || 0) + 1; writeJSON(USAGE_FILE, usage);
      const job = { id: crypto.randomUUID(), url, status: 'queued', step: 'Waiting in line', createdAt: Date.now() };
      jobs.set(job.id, job); order.push(job.id); pump();
      return send(res, 202, { job: publicJob(job) });
    }

    const jm = p.match(/^\/api\/jobs\/([0-9a-f-]{36})$/);
    if (jm && req.method === 'GET') { const j = jobs.get(jm[1]); return j ? send(res, 200, { job: publicJob(j) }) : send(res, 404, { error: 'Job not found (the server may have restarted). Please generate again.' }); }

    // ----- admin only -----
    const dm = p.match(/^\/api\/reports\/([a-z0-9.-]{1,120})$/);
    if (dm && req.method === 'DELETE') {
      if (!isAdmin(req)) return send(res, 401, { error: 'Admin password required.' });
      delete reports[dm[1]]; writeJSON(REPORTS_FILE, reports); return send(res, 200, { ok: true });
    }
    if (p === '/api/import' && req.method === 'POST') {
      if (!isAdmin(req)) return send(res, 401, { error: 'Admin password required.' });
      const body = await readBody(req);
      const items = Array.isArray(body) ? body : Array.isArray(body.reports) ? body.reports : [body];
      let n = 0;
      for (const it of items) { if (!it || !it.platform) continue; const id = idFor(it.url || it.platform); reports[id] = { ...it, evaluatedAt: it.evaluatedAt || new Date((it.date || todayIST()) + 'T12:00:00+05:30').toISOString() }; delete reports[id]._id; n++; }
      writeJSON(REPORTS_FILE, reports); return send(res, 200, { imported: n });
    }
    if (p === '/api/remove-samples' && req.method === 'POST') {
      if (!isAdmin(req)) return send(res, 401, { error: 'Admin password required.' });
      let n = 0; for (const [id, r] of Object.entries(reports)) if (r.sample) { delete reports[id]; n++; }
      writeJSON(REPORTS_FILE, reports); return send(res, 200, { removed: n });
    }
    if (p === '/api/settings' && req.method === 'POST') {
      if (!isAdmin(req)) return send(res, 401, { error: 'Admin password required.' });
      const body = await readBody(req, 1000); settings = { public: body.public !== false }; writeJSON(SETTINGS_FILE, settings);
      return send(res, 200, settings);
    }

    // ----- static -----
    if (req.method === 'GET') {
      const file = path.normalize(path.join(STATIC, p === '/' ? 'index.html' : p));
      if (!file.startsWith(STATIC)) return send(res, 404, { error: 'not found' });
      if (!HAS_PUBLIC && !ROOT_ALLOW.has(path.relative(STATIC, file))) return send(res, 404, { error: 'not found' });
      fs.readFile(file, (err, buf) => {
        if (err) return send(res, 404, { error: 'not found' });
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
        res.end(buf);
      });
      return;
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('[request]', p, e);
    send(res, 500, { error: 'Server error.' });
  }
});
server.listen(PORT, () => console.log(`Delta evaluator on :${PORT} (data in ${DATA_DIR}, model ${GROQ_MODEL})`));
