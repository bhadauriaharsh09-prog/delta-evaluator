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
// Extra admins: ADMIN_TOKENS = comma-separated passwords (each admin gets their own; remove one to revoke it).
const ADMIN_LIST = [ADMIN_TOKEN, ...String(process.env.ADMIN_TOKENS || '').split(',')].map(x => x.trim()).filter(Boolean);
const DAILY_LIMIT = Number(process.env.DAILY_LIMIT) || 20;      // reports per day, everyone together
const PER_IP_DAILY = Number(process.env.PER_IP_DAILY) || 5;     // reports per day, per visitor
const REUSE_DAYS = Number(process.env.REUSE_DAYS) || 7;          // reuse a fresh report instead of re-researching
const TAVILY_BASE = process.env.TAVILY_BASE || 'https://api.tavily.com';
const GROQ_BASE = process.env.GROQ_BASE || 'https://api.groq.com/openai/v1';
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || '';   // optional: exact YouTube counts via the free YouTube Data API

fs.mkdirSync(DATA_DIR, { recursive: true });
const REPORTS_FILE = path.join(DATA_DIR, 'reports.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const USAGE_FILE = path.join(DATA_DIR, 'usage.json');
const ARCHIVE_FILE = path.join(DATA_DIR, 'archive.json');   // reports that were deleted, kept for their social numbers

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
let archive = readJSON(ARCHIVE_FILE, {});
const SEED = {}; for (const r of readJSON(path.join(__dirname, 'seed.json'), [])) SEED[idFor(r.url || r.platform)] = r;

// ---------- numbers checked by Claude ----------
// Claude re-checks social numbers with its own web search and writes them to verified.json in the GitHub repo.
// The server reads that file every 5 minutes and shows those numbers on top of the Tavily ones (no redeploy needed).
const VERIFIED_URL = process.env.VERIFIED_URL || 'https://raw.githubusercontent.com/bhadauriaharsh09-prog/delta-evaluator/main/verified.json';
let VERIFIED = readJSON(path.join(__dirname, 'verified.json'), {});
async function loadVerified() {
  try {
    const r = await fetch(VERIFIED_URL + '?t=' + Date.now(), { signal: AbortSignal.timeout(15000) });
    if (r.ok) {
      const j = await r.json();
      if (j && typeof j === 'object' && !Array.isArray(j)) {
        const changed = JSON.stringify(j) !== JSON.stringify(VERIFIED);
        VERIFIED = j;
        // New or corrected accounts from Claude: refresh counts soon instead of waiting for the next 2-hourly run.
        if (changed && typeof refreshYouTube === 'function') setTimeout(() => { if (Date.now() - ytLastRun > 3 * 60e3) refreshYouTube(); }, 20e3);
      }
    }
  } catch {}
}
loadVerified(); setInterval(loadVerified, 5 * 60e3);
const SOCIAL_FIELDS = ['telegram_members', 'instagram_followers', 'youtube_subs'];
function withVerified(r, id) {
  const v = VERIFIED[id];
  if (!v || !r) return r;
  const newer = !r.evaluatedAt || !v.checkedAt || new Date(v.checkedAt) >= new Date(r.evaluatedAt);
  const social = { ...(r.social || {}) };
  let used = false;
  const NET = { telegram_members: 'telegram', instagram_followers: 'instagram', youtube_subs: 'youtube' };
  const bare = h => String(h || '').toLowerCase().replace(/^@|^(https?:\/\/)?(www\.)?(t\.me|instagram\.com|youtube\.com)\//g, '');
  for (const f of SOCIAL_FIELDS) {
    if (v[f] == null || v[f] === '') continue;
    // Claude's verified account wins when the report names a different (lookalike) account.
    const want = v.links && v.links[NET[f]];
    const own = (f === 'youtube_subs' && r.ytCheckedAt) || (f === 'telegram_members' && r.tgCheckedAt);
    if (want && !own && !String(social[f] || '').toLowerCase().includes(bare(want))) { social[f] = String(v[f]).slice(0, 200); used = true; continue; }
    // Claude proved there is no official account (links.<net> = null): a report's lookalike account and number never show.
    if (!want && !own && v.links && Object.prototype.hasOwnProperty.call(v.links, NET[f])) { social[f] = String(v[f]).slice(0, 200); used = true; continue; }
    if (own) continue;                                           // the app's own fresh reading (YouTube API / Telegram page) wins
    if (newer || !/\d/.test(String(social[f] || '').split('(')[0])) { social[f] = String(v[f]).slice(0, 200); used = true; }
  }
  return used ? { ...r, social, verifiedBy: 'Claude', verifiedAt: v.checkedAt || null } : r;
}
// A brand-new report whose accounts Claude has not checked yet: hide its unconfirmed Instagram number.
function markUnchecked(r, id) {
  if (!r) return r;
  const links = (VERIFIED[id] && VERIFIED[id].links) || null;
  const hide = [];
  // Sure of the account (website links it, or its own bio names the exact domain), or Claude has decided: show the number.
  if (!r.igSure && !links) hide.push('instagram_followers');
  if (!r.tgSure && !(links && Object.prototype.hasOwnProperty.call(links, 'telegram'))) hide.push('telegram_members');
  if (!hide.length) return r;
  const social = { ...(r.social || {}) };
  for (const f of hide) {                                        // YouTube comes from the official API for a known handle, so it shows at once
    const s = String(social[f] || '');
    if (/^\s*[\d.,]+\s?[KMB]?\b/.test(s)) { const h = s.match(/\((@[^,)]+|t\.me\/[^,)]+)/); social[f] = 'Awaiting Claude check' + (h ? ` (${h[1]})` : ''); }
  }
  return { ...r, social };
}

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
async function tavilySearch(query, max = 5, extra = {}) {
  try {
    const r = await postJSON(TAVILY_BASE + '/search', { query, search_depth: 'basic', max_results: max, include_answer: false, topic: 'general', ...extra }, { Authorization: 'Bearer ' + TAVILY_API_KEY });
    return (r.results || []).map(x => ({ title: String(x.title || '').slice(0, 160), url: String(x.url || ''), text: String(x.content || '').replace(/\s+/g, ' ').slice(0, 400) }));
  } catch (e) {
    if (e.status === 432 || e.status === 433) throw new Error('The free monthly search allowance is used up. New reports resume on the 1st of next month.');
    console.error('[tavily search]', query, e.message); return [];
  }
}
// Returns {url: raw markdown} for each page that could be read (basic: 1 credit per 5 pages, advanced: 2).
async function tavilyExtract(urls, depth = 'basic') {
  urls = [...new Set(urls)].slice(0, 20); if (!urls.length) return {};
  try {
    const r = await postJSON(TAVILY_BASE + '/extract', { urls, extract_depth: depth, format: 'markdown' }, { Authorization: 'Bearer ' + TAVILY_API_KEY });
    const out = {}; for (const x of r.results || []) out[x.url] = String(x.raw_content || ''); return out;
  } catch (e) {
    if (e.status === 432 || e.status === 433) throw new Error('The free monthly search allowance is used up. New reports resume on the 1st of next month.');
    console.error('[tavily extract]', urls, e.message); return {};
  }
}
const squash = (t, n) => String(t || '').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\s+/g, ' ').slice(0, n);

// ---------- direct page reading (free, no credits) ----------
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
async function getPage(url, headers = {}, ms = 15000) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Accept: 'text/html,application/json;q=0.9,*/*;q=0.8', ...headers }, redirect: 'follow', signal: AbortSignal.timeout(ms) });
    if (!r.ok) return '';
    return (await r.text()).slice(0, 4_000_000);
  } catch { return ''; }
}
const decode = s => String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&#x27;/g, "'").replace(/&nbsp;| /g, ' ').replace(/\\u0026/g, '&').replace(/\\\//g, '/');
const htmlText = h => decode(String(h || '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<noscript[\s\S]*?<\/noscript>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
function metaOf(html) {
  const get = re => { const m = String(html).match(re); return m ? decode(m[1]).trim() : ''; };
  return {
    title: get(/<title[^>]*>([^<]{1,300})<\/title>/i),
    desc: get(/<meta[^>]+(?:name|property)=["'](?:og:)?description["'][^>]*content=["']([^"']{1,600})/i) || get(/<meta[^>]+content=["']([^"']{1,600})["'][^>]*(?:name|property)=["'](?:og:)?description/i),
  };
}
function harvestLinks(...texts) {
  const out = new Set();
  for (const t of texts) for (const l of decode(t).match(/https?:\/\/[^\s)"'<>\]\\]+/g) || []) out.add(l.replace(/[.,;:]+$/, ''));
  return [...out];
}

// ---------- social profile finders ----------
const PROFILE = {
  telegram: /^https?:\/\/(?:www\.)?(?:t\.me|telegram\.me)\/(?!s\/|share|addstickers|proxy|iv\b|joinchat\b)(\+[\w-]{8,}|[A-Za-z0-9_]{4,})\/?$/i,
  instagram: /^https?:\/\/(?:www\.)?instagram\.com\/(?!p\/|reels?\b|explore\b|stories\b|accounts\b|direct\b|tv\/|about\b|legal\b|developer\b)([A-Za-z0-9_.]{2,30})\/?$/i,
  youtube: /^https?:\/\/(?:www\.|m\.)?youtube\.com\/(@[A-Za-z0-9_.-]{2,}|channel\/UC[\w-]{20,}|c\/[\w.-]+|user\/[\w.-]+)\/?$/i,
};
function asProfile(link, kind) {
  let clean = String(link).split(/[?#]/)[0].replace(/\/+$/, '');
  if (kind === 'youtube') clean = clean.replace(/\/(videos|featured|about|shorts|streams|playlists|community|posts)$/i, '');
  if (kind === 'telegram') clean = clean.replace(/\/\/(www\.)?(t\.me|telegram\.me)\/s\//i, '//t.me/');
  const m = clean.match(PROFILE[kind]); return m ? { url: clean, handle: m[1] } : null;
}
function pickProfile(links, kind) { for (const l of links) { const p = asProfile(l, kind); if (p) return p; } return null; }
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// The exact domain (e.g. "algopulse.in") as a whole word: "@algopulseindia" does NOT count as naming algopulse.in.
const hostIn = (text, host) => { const h = String(host || '').toLowerCase().replace(/^www\./, ''); if (!h) return false; return new RegExp('(^|[^a-z0-9.-])(www\\.)?' + h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![a-z0-9-]|\\.[a-z0-9])', 'i').test(String(text || '')); };
const display = (kind, p) => kind === 'telegram' ? 't.me/' + p.handle : kind === 'instagram' ? '@' + p.handle : (p.handle.startsWith('@') ? p.handle : (p.name || p.handle));

// Compact numbers the way the original reports wrote them: 26,121 / 185K / 2.7K / 1.2M
function compact(n) {
  n = Number(n); if (!Number.isFinite(n)) return null;
  if (n < 10000) return n.toLocaleString('en-US');
  if (n < 1e6) return (Math.round(n / 100) / 10).toString().replace(/\.0$/, '') + 'K';
  return (Math.round(n / 1e5) / 10).toString().replace(/\.0$/, '') + 'M';
}
function numFromText(t) { // "26 121" "1,234" "2.7K" "1.2 million" "220 thousand"
  const m = String(t).replace(/ /g, ' ').match(/(\d[\d\s,.]*)\s*(K|M|B|thousand|million|billion|lakh|crore)?\b/i);
  if (!m) return null;
  let v = Number(m[1].replace(/[\s,]/g, '')); if (!Number.isFinite(v)) return null;
  const mult = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6, b: 1e9, billion: 1e9, lakh: 1e5, crore: 1e7 }[String(m[2] || '').toLowerCase()] || 1;
  return Math.round(v * mult);
}

async function telegramCount(p) {
  const html = await getPage('https://t.me/' + p.handle);
  const extra = html.match(/class="tgme_page_extra"[^>]*>\s*([^<]+)</i);
  const hasCount = extra && /\d/.test(extra[1]) && /(subscriber|member)/i.test(extra[1]);
  // A personal account or bot ("Send Message" / "You can contact @x") is not a channel or group: it has no members at all.
  if (!hasCount && (/>\s*(Send Message|Start Bot)\s*</i.test(html) || /You can contact @/i.test(html))) return { notChannel: true };
  if (extra) {
    const t = decode(extra[1]).trim(); const kind = /member/i.test(t) ? 'members' : 'subscribers';
    const n = numFromText(t.split(',')[0]); if (n != null) return { count: n.toLocaleString('en-US') + ' ' + kind, name: metaOf(html).title.replace(/^Telegram:\s*(Contact|Join Group Chat)\s*/i, '') };
  }
  if (!/class="tgme_page_extra"/i.test(html)) return null;   // only trust a number on a real channel/group page
  const t = htmlText(html).match(/(\d[\d\s,]*)\s+(subscribers|members)/i);
  return t ? { count: numFromText(t[1]).toLocaleString('en-US') + ' ' + t[2].toLowerCase() } : null;
}
async function youtubeCount(p) {
  if (YOUTUBE_API_KEY) {
    const q = p.handle.startsWith('@') ? 'forHandle=' + encodeURIComponent(p.handle) : p.handle.startsWith('channel/') ? 'id=' + p.handle.slice(8) : p.handle.startsWith('user/') ? 'forUsername=' + p.handle.slice(5) : '';
    if (q) {
      const j = await getPage(`https://www.googleapis.com/youtube/v3/channels?part=statistics,snippet&${q}&key=${YOUTUBE_API_KEY}`);
      try { const it = JSON.parse(j).items[0]; if (it && !it.statistics.hiddenSubscriberCount) return { count: compact(it.statistics.subscriberCount) + ' subscribers', name: it.snippet.title }; } catch {}
    }
  }
  const html = await getPage(p.url, { Cookie: 'CONSENT=YES+cb.20240101-00-p0.en+FX+000; SOCS=CAI' });
  const pats = [
    /"subscriberCountText":\{"accessibility":\{"accessibilityData":\{"label":"([^"]+?)"/,
    /"subscriberCountText":\{"simpleText":"([^"]+?)"/,
    /"content":"([\d.,]+\s?[KMB]?\+?\s+subscribers?)"/i,
    /"label":"([\d.,]+\s?(?:thousand|million|K|M|B)?\s+subscribers?)"/i,
  ];
  const name = metaOf(html).title.replace(/\s*-\s*YouTube$/, '');
  const hit = t => { const n = t == null ? null : numFromText(decode(t)); return n != null ? { count: compact(n) + ' subscribers', name } : null; };
  // 1) Older layout: the channel's own subscriber field.
  for (const re of pats.slice(0, 2)) { const m = html.match(re); const r = m && hit(m[1]); if (r) return r; }
  // 2) New layout: the count right after the channel's own @handle in the header (never a "Related channels" card).
  const own = html.match(/"pageHeaderViewModel"[\s\S]{0,6000}?"content":"([\d.,]+\s?[KMB]?\+?\s+subscribers?)"/i);
  if (own) { const r = hit(own[1]); if (r) return r; }
  if (p.handle.startsWith('@')) {
    const i = html.toLowerCase().indexOf('"content":"' + p.handle.toLowerCase() + '"');
    if (i >= 0) { const m = html.slice(i, i + 800).match(/"content":"([\d.,]+\s?[KMB]?\+?\s+subscribers?)"/i); const r = m && hit(m[1]); if (r) return r; }
  }
  // 3) Generic patterns only when the page shows a single distinct count (otherwise it may be a related channel).
  for (const re of pats.slice(2)) { const all = [...new Set([...html.matchAll(new RegExp(re.source, 'gi'))].map(m => m[1]))]; if (all.length === 1) { const r = hit(all[0]); if (r) return r; } }
  return null;
}
async function instagramCount(p) {
  const html = await getPage(`https://www.instagram.com/${p.handle}/`);
  const d = metaOf(html).desc; const f = d.match(/([\d.,]+\s?[KMB]?)\+?\)?\s+Followers/i);
  if (f) return { count: compact(numFromText(f[1])) + ' followers' };
  const j = await getPage(`https://i.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(p.handle)}`, { 'x-ig-app-id': '936619743392459', Accept: 'application/json' });
  try { const c = JSON.parse(j).data.user.edge_followed_by.count; if (Number.isFinite(c)) return { count: compact(c) + ' followers' }; } catch {}
  const r = await tavilySearch(`instagram.com/${p.handle} followers`, 5, { include_domains: ['instagram.com'] });
  for (const x of r) if (x.url.toLowerCase().includes(p.handle.toLowerCase())) { const m = (x.title + ' ' + x.text).match(/([\d.,]+\s?[KMB]?)\+?\)?\s+Followers/i); if (m) return { count: compact(numFromText(m[1])) + ' followers' }; }
  // Read the profile through Tavily's page reader (its servers are not blocked the way ours can be).
  const ex = await tavilyExtract([`https://www.instagram.com/${p.handle}/`]);
  for (const t of Object.values(ex)) { const m = String(t).match(/([\d][\d.,]*\s?[KMB]?)\+?\)?\s+Followers/i); if (m) { const n = numFromText(m[1]); if (n) return { count: compact(n) + ' followers' }; } }
  // Search the whole web the way a person would, with several phrasings, including the search engine's own answer.
  const h = p.handle.toLowerCase();
  const asks = [[`(@${p.handle}) instagram how many followers`, 'basic'], [`${p.handle} instagram followers count`, 'advanced'], [`@${p.handle} instagram profile followers following posts`, 'advanced']];
  for (const [q, depth] of asks) {
    const w = await tavilyAsk(q, depth);
    for (const t of [w.answer, ...w.results.map(x => x.url + ' ' + x.title + ' ' + x.text)]) {
      if (!t || !t.toLowerCase().includes(h)) continue;
      const m = t.match(/([\d][\d.,]*\s?(?:K|M|thousand|million|lakh)?)\+?\)?\s+followers/i);
      if (m) { const n = numFromText(m[1]); if (n) return { count: compact(n) + ' followers' }; }
    }
  }
  return null;
}
async function tavilyAsk(query, depth = 'basic') {
  try {
    const r = await postJSON(TAVILY_BASE + '/search', { query, search_depth: depth, max_results: 8, include_answer: 'basic', topic: 'general' }, { Authorization: 'Bearer ' + TAVILY_API_KEY });
    return { answer: String(r.answer || ''), results: (r.results || []).map(x => ({ url: String(x.url || ''), title: String(x.title || ''), text: String(x.content || '').replace(/\s+/g, ' ').slice(0, 600) })) };
  } catch (e) {
    if (e.status === 432 || e.status === 433) throw new Error('The free monthly search allowance is used up. New reports resume on the 1st of next month.');
    return { answer: '', results: [] };
  }
}
const COUNTERS = { telegram: telegramCount, youtube: youtubeCount, instagram: instagramCount };

// ---------- profile discovery: several searches, then verification ----------
const DOMAINS = { telegram: 't.me', instagram: 'instagram.com', youtube: 'youtube.com' };
const COUNT_WORD = { telegram: '(?:subscribers|members)', instagram: 'followers', youtube: 'subscribers' };

// Run several searches for one platform and collect candidate profiles, scored by how well they match the brand.
async function discoverCandidates(kind, brand, host) {
  const domain = DOMAINS[kind], b = norm(brand), h = norm(host);
  const queries = [
    [`${brand} ${host}`, { include_domains: [domain] }],
    [`${brand} official ${kind}`, { include_domains: [domain] }],
    [`${brand} ${host} ${kind} channel`, {}],                       // open web: blogs, directories, review sites linking the profile
  ];
  const cands = new Map();
  const add = (p, ctx, viaWeb) => {
    if (!p) return;
    const key = p.url.toLowerCase();
    const score = (norm(p.handle).includes(b) ? 3 : 0) + (norm(ctx).includes(b) ? 1 : 0) + (norm(ctx).includes(h) ? 2 : 0) + (viaWeb ? 0 : 1);
    if (score < 2) return;
    const prev = cands.get(key); if (!prev || prev.score < score) cands.set(key, { ...p, score, snippet: ctx.slice(0, 400) });
  };
  for (const [q, extra] of queries) {
    const res = await tavilySearch(q, 8, extra);
    for (const x of res) {
      const ctx = x.title + ' ' + x.text;
      add(asProfile(x.url, kind), ctx, !extra.include_domains);
      for (const l of harvestLinks(x.text)) add(asProfile(l, kind), ctx, true);
      if (kind === 'youtube' && /youtube\.com\/watch/.test(x.url) && norm(ctx).includes(b)) {
        const page = await getPage(x.url); const m = page.match(/"canonicalBaseUrl":"\/(@[^"]+)"/);
        if (m) add({ url: 'https://www.youtube.com/' + m[1], handle: m[1] }, ctx, false);
      }
    }
    const best = [...cands.values()].sort((x, y) => y.score - x.score)[0];
    if (best && best.score >= 5) break;                              // strong match found, save credits
  }
  return [...cands.values()].sort((x, y) => y.score - x.score).slice(0, 3);
}

// Read a profile's own bio/description, to check it points back to the platform.
async function profileBio(kind, p) {
  const url = kind === 'telegram' ? 'https://t.me/' + p.handle : kind === 'instagram' ? `https://www.instagram.com/${p.handle}/` : p.url + '/about';
  const html = await getPage(url, kind === 'youtube' ? { Cookie: 'CONSENT=YES+cb.20240101-00-p0.en+FX+000; SOCS=CAI' } : {});
  const tg = html.match(/class="tgme_page_description"[^>]*>([\s\S]*?)<\/div>/i);
  return decode((tg ? tg[1].replace(/<[^>]+>/g, ' ') : '') + ' ' + metaOf(html).title + ' ' + metaOf(html).desc + ' ' + harvestLinks(html).filter(l => l.toLowerCase().includes(host_of(l))).join(' '));
}
const host_of = l => { try { return new URL(l).hostname.replace(/^www\./, ''); } catch { return ''; } };

// Last resort for a number: search snippets about that exact profile.
async function countFromSearch(kind, p) {
  const label = kind === 'telegram' ? 't.me/' + p.handle : kind === 'instagram' ? 'instagram.com/' + p.handle : 'youtube.com/' + p.handle;
  const res = await tavilySearch(`"${label}" ${kind === 'instagram' ? 'followers' : kind === 'youtube' ? 'subscribers' : 'members subscribers'}`, 6);
  const re = new RegExp('([\\d][\\d.,\\s]*\\s?(?:K|M|thousand|million|lakh)?)\\+?\\)?\\s+' + COUNT_WORD[kind], 'i');
  for (const x of res) {
    const ctx = x.url + ' ' + x.title + ' ' + x.text;
    if (!ctx.toLowerCase().includes(p.handle.replace(/^@/, '').toLowerCase())) continue;
    const m = (x.title + ' ' + x.text).match(re);
    if (m) { const n = numFromText(m[1]); if (n) return { count: (kind === 'telegram' ? n.toLocaleString('en-US') : compact(n)) + ' ' + (kind === 'telegram' ? (/member/i.test(m[0]) ? 'members' : 'subscribers') : COUNT_WORD[kind].replace(/[()?:|]/g, '').split('subscribers')[0] || 'subscribers'), fromSearch: x.url }; }
  }
  if (kind !== 'instagram') {           // ask the web directly, like a person would
    const w = await tavilyAsk(`(${label}) ${kind} how many ${kind === 'telegram' ? 'members' : 'subscribers'}`);
    const h = p.handle.replace(/^@/, '').toLowerCase();
    for (const t of [w.answer, ...w.results.map(x => x.url + ' ' + x.title + ' ' + x.text)]) {
      if (!t || !t.toLowerCase().includes(h)) continue;
      const m = t.match(re);
      if (m) { const n = numFromText(m[1]); if (n) return { count: (kind === 'telegram' ? n.toLocaleString('en-US') + (/member/i.test(m[0]) ? ' members' : ' subscribers') : compact(n) + ' subscribers'), fromSearch: 'web answer' }; }
    }
  }
  return null;
}

async function findSocials(siteLinks, brand, host, dMon) {
  const out = {};
  await Promise.all(['telegram', 'instagram', 'youtube'].map(async kind => {
    const linkedP = pickProfile(siteLinks, kind);
    const tried = [];
    const candidates = linkedP ? [{ ...linkedP, linked: true }] : (await discoverCandidates(kind, brand, host)).map(c => ({ ...c, linked: false }));
    let best = null;
    for (const p of candidates) {
      let c = null; try { c = await COUNTERS[kind](p); } catch (e) { console.error('[social]', kind, e.message); }
      if (c && c.notChannel) { tried.push(p.url); continue; }      // personal account / bot: never a community count
      // Telegram pages always show a real channel's count, so a number that is not on the page is never trusted.
      if (!c && kind !== 'telegram') { try { c = await countFromSearch(kind, p); } catch {} }
      let verified = p.linked, sure = p.linked;
      if (!verified) { const bio = await profileBio(kind, p); sure = hostIn(bio, host); verified = sure || hostIn(p.snippet || '', host); }
      tried.push(p.url);
      const r = { p, c, verified, sure };
      if (!best || (r.c && !best.c) || (r.verified && !best.verified && !!r.c === !!best.c)) best = r;
      if (r.c && r.verified) break;
    }
    if (!best) { out[kind] = { value: 'No channel found (checked website, 3 web searches)', note: `${kind}: nothing linked from the website or found across searches` }; return; }
    const { p, c, verified, sure } = best;
    const disp = display(kind, { ...p, name: c && c.name });
    const how = p.linked ? 'linked from website' : verified ? 'found via search, profile mentions the website' : 'found via search';
    const tail = verified ? '' : ', unconfirmed same business';
    out[kind] = c
      ? { sure: !!(sure && !c.fromSearch), value: `${c.count} (${disp}, ${dMon}${tail})`, note: `${kind}: ${p.url} (${how}), read ${c.count}${c.fromSearch ? ' from a search snippet' : ''}` }
      : { value: `Profile found (${disp}${tail}), count not visible`, note: `${kind}: ${p.url} (${how}), count could not be read; also tried ${tried.length} candidate(s)` };
  }));
  return out;
}

const RUBRIC = `Scoring guide, calibrated on earlier reports (keep new scores consistent with these):
- Delta Exchange India itself (full algo stack: API, no-code bots, builder, marketplace): 8/10, viable, high.
- Tradzy (India crypto algo console, grid/DCA bots, backtests, already supports Delta live via API keys): 6/10, viable, medium.
- AlgoPulse (free no-code crypto algo platform, Delta India is its first listed exchange): 6/10, viable, medium.
- ChartX (browser trading workstation, preset backtests, CFD-style instruments, not crypto perps): 5/10, viable, medium.
- Tredye (data/education site, no execution layer, but crypto F&O audience close to Delta's): 5/10, viable, medium.
- CoinDCX (direct competitor exchange with its own API desk): 4/10, not viable, low.
- TradeLabAI.in (Indian equities only, no crypto): 3/10, not viable, low.
viable = a realistic Delta Exchange India collaboration exists (routing order flow, API integration, audience or data partnership).
supports_algo: "yes" if the product builds, backtests or runs automated/algorithmic strategies or bots (for any market); "partial" if only some of that (e.g. backtests or signals without automated execution); "no" only if it has no algo or automation features at all.`;

const SCHEMA = `{"platform":"Name","score":0-10 number,"viable":true|false,"priority":"high|medium|low",
"tech":{"supports_algo":"yes|partial|no","summary":["4-6 short bullets: what the product does, workflow, pricing"],"delta_fit":["2-5 bullets: fit with Delta Exchange India"],"features_tested":["bullets: what was reviewed (public pages) and what was not tested"]},
"web":{"google_rating":number or "Not found" or null,"reviews_count":number or null,"sentiment":["1-3 bullets"],"notes":["2-4 bullets: sources, caveats, same-name companies"]},
"social":{"dau_mau":["bullets; 'Not published' if none"]}}`;

async function research(url, step) {
  if (!TAVILY_API_KEY || !GROQ_API_KEY) throw new Error('Server is missing TAVILY_API_KEY or GROQ_API_KEY.');
  const host = idFor(url);
  const brand = host.split('.')[0];
  const origin = new URL(url).origin;
  const date = todayIST();
  const dMon = new Date(date + 'T12:00:00Z').toLocaleString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

  step('Reading the website');
  const rawHtml = await getPage(url);
  const meta = metaOf(rawHtml);
  let site = await tavilyExtract([url, origin + '/pricing', origin + '/about', origin + '/contact', origin + '/community']);
  const homeLen = () => squash(site[url] || Object.values(site)[0] || '', 99999).length;
  if (homeLen() < 400) {                         // JavaScript-heavy site: try the deeper reader
    const adv = await tavilyExtract([url], 'advanced');
    if (Object.values(adv).join('').length > homeLen()) site = { ...site, ...adv };
  }
  const directText = htmlText(rawHtml);
  const pages = [
    (meta.title || meta.desc) ? `### Page title and description\n${meta.title}\n${meta.desc}` : '',
    ...Object.entries(site).map(([u, t]) => `### ${u}\n${squash(t, u === url ? 3000 : 700)}`),
    !Object.keys(site).length && directText ? `### ${url} (raw)\n${directText.slice(0, 2500)}` : '',
  ].filter(Boolean).join('\n\n');
  const readable = squash(pages, 99999).length;

  step('Reading their social profiles');
  const siteLinks = harvestLinks(rawHtml, ...Object.values(site));
  const socials = await findSocials(siteLinks, brand, host, dMon);

  step('Searching features and pricing');
  const product = await tavilySearch(`${brand} ${host} algo trading features pricing`);
  if (readable < 150 && !product.some(x => norm(x.url + x.title + x.text).includes(norm(brand)))) {
    throw new Error("Couldn't read this website: it shows almost no text to automated readers and nothing about it was found in search. Nothing was saved. Try its pricing or docs page URL instead.");
  }
  step('Searching reviews');
  const reviews = await tavilySearch(`"${brand}" ${host} reviews trustpilot google rating`);
  const reddit = await tavilySearch(`${brand} ${host} reddit review`, 3);
  step('Searching social channels');
  const fmt = (label, a) => `## ${label}\n` + (a.length ? a.map(x => `- ${x.title} | ${x.url}\n  ${x.text.slice(0, 260)}`).join('\n') : '- (no results)');
  const socialBlock = ['telegram', 'instagram', 'youtube'].map(k => '- ' + socials[k].note).join('\n');

  const prompt = `You are screening a platform as a possible algo-trading collaboration partner for Delta Exchange India (a crypto futures and options exchange with INR settlement, APIs, a TradingView webhook bot, Algo Builder and Algo Marketplace).
Platform URL: ${url}
Today: ${date}.

Use ONLY the research notes below. Never invent numbers. If something is not in the notes, use null and say "not found" in notes.
Telegram, Instagram and YouTube numbers are already measured by the system (see "Social profiles"); do not output them. Mention LinkedIn or X follower counts in notes if they appear.
Search snippets may describe other companies with similar names: ignore those, and mention it in notes. No signup or login was done: say so in features_tested, and list the public pages that were reviewed.

${RUBRIC}

Reply with ONLY one JSON object in exactly this shape:
${SCHEMA}

# RESEARCH NOTES
## Website pages read
${pages || '(the website could not be read)'}

## Social profiles (measured)
${socialBlock}

${fmt('Product search', product)}

${fmt('Review search', reviews)}

${fmt('Reddit search', reddit)}`;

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
  // If a channel has no number this time, reuse the number from an earlier report of the same platform (current, deleted or original).
  const earlier = [VERIFIED[host], reports[host], archive[host], SEED[host]].filter(Boolean).map(r => r.social ? r : { social: r });
  const hasNum = v => /\d/.test(String(v || '').split('(')[0]);
  for (const [k, field] of [['telegram', 'telegram_members'], ['instagram', 'instagram_followers'], ['youtube', 'youtube_subs']]) {
    if (hasNum(socials[k].value)) continue;
    const prev = earlier.map(r => r.social && r.social[field]).find(hasNum);
    if (prev) socials[k].value = String(prev) + (/earlier report/.test(prev) ? '' : ' (from earlier report)');
  }
  j.social = { ...(j.social || {}), telegram_members: socials.telegram.value, instagram_followers: socials.instagram.value, youtube_subs: socials.youtube.value };
  j.igSure = !!socials.instagram.sure;
  j.tgSure = !!socials.telegram.sure;    // same rule for Telegram: unconfirmed channel numbers stay hidden until Claude checks   // true only if the website links the account or its own bio names the website, and the count was read from the profile
  const r = normalize(j, url, date);
  // Consistency: a product whose own summary describes algo/automation can't be "no".
  const sum = r.tech.summary.join(' ');
  if (r.tech.supports_algo === 'no' && /(algo(rithmic)? trading|automat|trading bot|grid bot|dca bot|backtest|strategy builder|no-code builder|copy trad)/i.test(sum) && !/(not an? (trading|algo)|no execution|only reads data|never places)/i.test(sum)) r.tech.supports_algo = 'partial';
  return r;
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
    igSure: j.igSure === true,
    tgSure: j.tgSure === true,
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
  const a = Buffer.from(String(req.headers['x-admin-token'] || ''));
  if (!a.length) return false;
  return ADMIN_LIST.some(tok => { const b = Buffer.from(tok); return a.length === b.length && crypto.timingSafeEqual(a, b); });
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
      return send(res, 200, { private: false, reports: Object.entries(reports).map(([id, r]) => ({ ...markUnchecked(withVerified(r, id), id), _id: id })) });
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
      if (reports[dm[1]]) { archive[dm[1]] = reports[dm[1]]; writeJSON(ARCHIVE_FILE, archive); }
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
// ---------- daily YouTube refresh (every 2 hours, 10 AM–8 PM IST) ----------
// Re-reads the exact subscriber count for every listed platform's official YouTube channel,
// using the handle Claude verified (verified.json "links.youtube") or the one named in the report.
function ytHandleFor(id, r) {
  const v = VERIFIED[id] || {};
  if (v.links && Object.prototype.hasOwnProperty.call(v.links, 'youtube')) return v.links.youtube || null;
  // Claude's verdict wins over the app's own string; never use a channel marked as not found, not confirmed or unconfirmed.
  const s = String(v.youtube_subs != null && v.youtube_subs !== '' ? v.youtube_subs : (r.social && r.social.youtube_subs) || '');
  if (!s || /^\s*(No |Not )/i.test(s) || /unconfirmed/i.test(s)) return null;
  const m = s.match(/(@[A-Za-z0-9_.-]{2,}|channel\/UC[\w-]{20,})/);
  return m ? m[1].replace(/[.]+$/, '') : null;
}
function tgHandleFor(id, r) {
  const v = VERIFIED[id] || {};
  if (v.links && Object.prototype.hasOwnProperty.call(v.links, 'telegram')) return v.links.telegram ? String(v.links.telegram).replace(/^(https?:\/\/)?(t\.me|telegram\.me)\//i, '') : null;
  const s = String(v.telegram_members != null && v.telegram_members !== '' ? v.telegram_members : (r.social && r.social.telegram_members) || '');
  if (!s || /^\s*(No |Not )/i.test(s) || /unconfirmed/i.test(s)) return null;
  const m = s.match(/t\.me\/(\+?[A-Za-z0-9_-]{4,})/);
  return m ? m[1] : null;
}
const dayMonIST = () => { const d = new Date(Date.now() + 5.5 * 3600e3); return d.getUTCDate() + ' ' + d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }); };
let ytLastRun = 0, ytRunning = false;
async function refreshYouTube() {
  if (ytRunning) return;
  ytRunning = true; ytLastRun = Date.now();
  let n = 0;
  try {
    for (const [id, r] of Object.entries(reports)) {
      const h = YOUTUBE_API_KEY ? ytHandleFor(id, r) : null;
      if (h) {
        const res = await youtubeCount({ handle: h, url: 'https://www.youtube.com/' + h }).catch(() => null);
        if (res && res.count) {
          r.social = r.social || {};
          r.social.youtube_subs = `${res.count} (${h.startsWith('@') ? h : 'youtube.com/' + h}, auto-checked ${dayMonIST()})`;
          r.ytCheckedAt = new Date().toISOString(); n++;
        }
        await new Promise(ok => setTimeout(ok, 300));
      }
      const t = tgHandleFor(id, r);
      if (t) {
        const res = await telegramCount({ handle: t }).catch(() => null);
        if (res && res.count) {
          r.social = r.social || {};
          r.social.telegram_members = `${res.count} (t.me/${t}, auto-checked ${dayMonIST()})`;
          r.tgCheckedAt = new Date().toISOString(); n++;
        }
        await new Promise(ok => setTimeout(ok, 300));
      }
    }
    if (n) writeJSON(REPORTS_FILE, reports);
    console.log(`Social refresh (YouTube + Telegram): updated ${n} count(s)`);
  } catch (e) { console.log('YouTube refresh failed:', e.message); }
  finally { ytRunning = false; }
}
function ytTick() {
  const hour = new Date(Date.now() + 5.5 * 3600e3).getUTCHours();
  if (hour >= 10 && hour <= 20 && Date.now() - ytLastRun >= 2 * 3600e3 - 5 * 60e3) refreshYouTube();
}
setTimeout(refreshYouTube, 60e3); setInterval(ytTick, 10 * 60e3);   // once shortly after each start, then every 2 hours 10 AM–8 PM IST

server.listen(PORT, () => console.log(`Delta evaluator on :${PORT} (data in ${DATA_DIR}, model ${GROQ_MODEL})`));
