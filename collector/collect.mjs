// MyAnalytics collector: gathers numbers from every source, encrypts them with DASH_PASSWORD
// and writes data/data.json (published on the "data" branch, read by the Android app).
// Runs hourly in GitHub Actions. No npm packages needed (Node 22).
//
// Secrets (GitHub → Settings → Secrets → Actions). Every source is optional: a missing key
// just leaves that section out.
//   DASH_PASSWORD     password the app asks for (required)
//   GOOGLE_SA_JSON    service account key JSON (GA4 sites + Play Console reports)
//   YOUTUBE_API_KEY   YouTube Data API v3 key (public channel numbers)
//   ITCH_API_KEY      itch.io API key
//   POLAR_TOKEN       Polar organization access token
// Plain settings live in collector/config.json.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, "collector/config.json"), "utf8"));
const OUT = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : path.join(ROOT, "data/data.json");
const PREV = process.argv.includes("--prev") ? process.argv[process.argv.indexOf("--prev") + 1] : OUT;
const DEMO = process.argv.includes("--demo");
const env = k => (process.env[k] || "").trim();
const PASSWORD = env("DASH_PASSWORD") || (DEMO ? "demo" : "");
if (!PASSWORD) { console.error("DASH_PASSWORD secret is missing"); process.exit(1); }

const errors = [];
const today = new Date().toISOString().slice(0, 10);
const daysAgo = n => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
async function soft(name, fn) { try { return await fn(); } catch (e) { errors.push(`${name}: ${String(e.message || e).slice(0, 300)}`); console.warn("!", name, e.message); return null; } }

async function http(url, opts = {}) {
  const r = await fetch(url, opts);
  const text = await r.text();
  let j; try { j = text ? JSON.parse(text) : {}; } catch { j = { raw: text }; }
  if (!r.ok) throw new Error(`${r.status} ${(j.error?.message || j.detail || j.errors?.[0] || text).toString().slice(0, 200)}`);
  return j;
}

/* ---------------- encryption (same format the app decrypts) ---------------- */
// gzip(JSON) → AES-256-GCM, key = PBKDF2-SHA256(password, salt, 200000)
function encrypt(obj) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(PASSWORD, salt, 200000, 32, "sha256");
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(zlib.gzipSync(Buffer.from(JSON.stringify(obj)))), c.final(), c.getAuthTag()]);
  return { v: 1, updated: obj.updated, salt: salt.toString("base64"), iv: iv.toString("base64"), ct: ct.toString("base64") };
}
function decrypt(f) {
  const salt = Buffer.from(f.salt, "base64"), iv = Buffer.from(f.iv, "base64"), all = Buffer.from(f.ct, "base64");
  const key = crypto.pbkdf2Sync(PASSWORD, salt, 200000, 32, "sha256");
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(all.subarray(all.length - 16));
  return JSON.parse(zlib.gunzipSync(Buffer.concat([d.update(all.subarray(0, all.length - 16)), d.final()])).toString());
}

/* ---------------- Google service account ---------------- */
let SA = null;
try { const raw = env("GOOGLE_SA_JSON"); if (raw) SA = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString()); } catch (e) { errors.push("GOOGLE_SA_JSON is not valid JSON"); }
const tokenCache = {};
async function saToken(scope) {
  if (tokenCache[scope]) return tokenCache[scope];
  const now = Math.floor(Date.now() / 1000);
  const b64 = o => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = b64({ alg: "RS256", typ: "JWT" }) + "." + b64({ iss: SA.client_email, scope, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 });
  const sig = crypto.createSign("RSA-SHA256").update(unsigned).sign(SA.private_key, "base64url");
  const j = await http("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: unsigned + "." + sig }) });
  return (tokenCache[scope] = j.access_token);
}

/* ---------------- GA4 sites ---------------- */
async function ga(prop, body, realtime) {
  const t = await saToken("https://www.googleapis.com/auth/analytics.readonly");
  return http(`https://analyticsdata.googleapis.com/v1beta/properties/${prop}:${realtime ? "runRealtimeReport" : "runReport"}`, { method: "POST", headers: { authorization: "Bearer " + t, "content-type": "application/json" }, body: JSON.stringify(body) });
}
const rows = r => (r.rows || []).map(x => [...(x.dimensionValues || []).map(v => v.value), ...(x.metricValues || []).map(v => Number(v.value))]);
async function site(s) {
  const last7 = [{ startDate: "7daysAgo", endDate: "today" }];
  const [daily, now, pages, countries, sources, events, devices] = await Promise.all([
    ga(s.property, { dateRanges: [{ startDate: "59daysAgo", endDate: "today" }], dimensions: [{ name: "date" }], metrics: [{ name: "activeUsers" }, { name: "sessions" }, { name: "screenPageViews" }, { name: "newUsers" }], orderBys: [{ dimension: { dimensionName: "date" } }] }),
    ga(s.property, { metrics: [{ name: "activeUsers" }] }, true).catch(() => ({})),
    ga(s.property, { dateRanges: last7, dimensions: [{ name: "pageTitle" }], metrics: [{ name: "screenPageViews" }], limit: 15, orderBys: [{ metric: { metricName: "screenPageViews" }, desc: true }] }),
    ga(s.property, { dateRanges: last7, dimensions: [{ name: "country" }], metrics: [{ name: "activeUsers" }], limit: 12, orderBys: [{ metric: { metricName: "activeUsers" }, desc: true }] }),
    ga(s.property, { dateRanges: last7, dimensions: [{ name: "sessionSource" }], metrics: [{ name: "sessions" }], limit: 10, orderBys: [{ metric: { metricName: "sessions" }, desc: true }] }),
    ga(s.property, { dateRanges: [{ startDate: "29daysAgo", endDate: "today" }], dimensions: [{ name: "eventName" }], metrics: [{ name: "eventCount" }], limit: 30 }),
    ga(s.property, { dateRanges: last7, dimensions: [{ name: "deviceCategory" }], metrics: [{ name: "activeUsers" }] })
  ]);
  const fixDate = d => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
  const byDay = new Map(rows(daily).map(([d, u, se, v, n]) => [fixDate(d), { d: fixDate(d), users: u, sessions: se, views: v, newUsers: n }]));
  const days = []; for (let i = 59; i >= 0; i--) { const d = daysAgo(i); days.push(byDay.get(d) || { d, users: 0, sessions: 0, views: 0, newUsers: 0 }); }
  const keep = new Set(["page_view", "session_start", "first_visit", "user_engagement", "scroll"]);
  return {
    id: s.id, name: s.name, host: s.host, color: s.color,
    now: rows(now)[0]?.[0] || 0, days,
    pages: rows(pages).map(([t, v]) => ({ t: t.replace(/\s*[·|–-]\s*(Flickhoney|BingeHoney|LevelHoney|UncutHoney|TuneHoney|Nickar).*$/i, "") || t, v })),
    countries: rows(countries).map(([t, v]) => ({ t, v })),
    sources: rows(sources).map(([t, v]) => ({ t, v })),
    devices: rows(devices).map(([t, v]) => ({ t, v })),
    events: rows(events).filter(([n]) => !keep.has(n)).map(([t, v]) => ({ t, v })).sort((a, b) => b.v - a.v)
  };
}

/* ---------------- YouTube (public numbers, API key) ---------------- */
async function youtube(handle, prev) {
  const key = env("YOUTUBE_API_KEY");
  const ch = await http(`https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&forHandle=${encodeURIComponent(handle)}&key=${key}`);
  const c = ch.items?.[0]; if (!c) throw new Error("channel not found");
  const up = c.contentDetails.relatedPlaylists.uploads;
  const pl = await http(`https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&maxResults=25&playlistId=${up}&key=${key}`);
  const ids = (pl.items || []).map(i => i.contentDetails.videoId).join(",");
  const vids = ids ? await http(`https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics,contentDetails&id=${ids}&key=${key}`) : { items: [] };
  const st = c.statistics;
  const snap = { d: today, subs: +st.subscriberCount || 0, views: +st.viewCount || 0, videos: +st.videoCount || 0 };
  return {
    handle, title: c.snippet.title, thumb: c.snippet.thumbnails?.default?.url || "", url: `https://www.youtube.com/${handle}`,
    subs: snap.subs, views: snap.views, videos: snap.videos, hidden: !!st.hiddenSubscriberCount,
    history: mergeHistory(prev?.history, snap, 120),
    latest: (vids.items || []).map(v => ({ id: v.id, title: v.snippet.title, published: v.snippet.publishedAt, thumb: v.snippet.thumbnails?.medium?.url || v.snippet.thumbnails?.default?.url || "", views: +v.statistics.viewCount || 0, likes: +v.statistics.likeCount || 0, comments: +v.statistics.commentCount || 0, duration: v.contentDetails.duration }))
  };
}
// one snapshot per day (latest wins), newest last
function mergeHistory(old = [], snap, keep) {
  const h = (old || []).filter(x => x.d !== snap.d); h.push(snap); h.sort((a, b) => a.d < b.d ? -1 : 1); return h.slice(-keep);
}

/* ---------------- itch.io ---------------- */
async function itch(prev) {
  const j = await http(`https://itch.io/api/1/${env("ITCH_API_KEY")}/my-games`);
  const prevBy = new Map((prev?.games || []).map(g => [g.id, g]));
  return {
    games: (j.games || []).map(g => {
      const money = (g.earnings || []).map(e => ({ cur: e.currency, amount: e.amount / 100, text: e.amount_formatted }));
      const snap = { d: today, views: g.views_count || 0, downloads: g.downloads_count || 0, purchases: g.purchases_count || 0, earned: money.reduce((s, e) => s + e.amount, 0) };
      return { id: g.id, title: g.title, url: g.url, cover: g.cover_url || "", published: !!g.published, price: g.min_price ? g.min_price / 100 : 0, ...snap, earnings: money, history: mergeHistory(prevBy.get(g.id)?.history, snap, 120) };
    })
  };
}

/* ---------------- Polar (Pro sales) ---------------- */
async function polar() {
  const h = { authorization: "Bearer " + env("POLAR_TOKEN"), accept: "application/json" };
  const tz = "Europe/Athens";
  const m = await http(`https://api.polar.sh/v1/metrics/?start_date=${daysAgo(59)}&end_date=${today}&interval=day&timezone=${encodeURIComponent(tz)}`, { headers: h });
  const pick = (p, k) => typeof p[k] === "number" ? p[k] : 0;
  const days = (m.periods || []).map(p => ({ d: String(p.timestamp).slice(0, 10), revenue: pick(p, "revenue") / 100, orders: pick(p, "orders"), newSubs: pick(p, "new_subscriptions"), activeSubs: pick(p, "active_subscriptions"), oneTime: pick(p, "one_time_products") }));
  const orders = await http("https://api.polar.sh/v1/orders/?limit=25&sorting=-created_at", { headers: h }).catch(e => { errors.push("polar orders: " + e.message); return { items: [] }; });
  const subs = await http("https://api.polar.sh/v1/subscriptions/?active=true&limit=100", { headers: h }).catch(() => ({ items: [], pagination: {} }));
  const site = name => (CFG.sites.find(s => name && name.toLowerCase().startsWith(s.name.toLowerCase())) || {}).id || "other";
  return {
    days, activeSubs: subs.pagination?.total_count ?? (subs.items || []).length,
    recent: (orders.items || []).map(o => ({ at: o.created_at, product: o.product?.name || o.description || "", site: site(o.product?.name), amount: (o.net_amount ?? o.amount ?? o.total_amount ?? 0) / 100, cur: (o.currency || "eur").toUpperCase(), status: o.status || "", country: o.billing_address?.country || o.customer?.billing_address?.country || "" }))
  };
}

/* ---------------- Google Play (bulk reports in Cloud Storage) ---------------- */
async function gcsList(bucket, prefix) {
  const t = await saToken("https://www.googleapis.com/auth/devstorage.read_only");
  const out = []; let page = "";
  do {
    const j = await http(`https://storage.googleapis.com/storage/v1/b/${bucket}/o?prefix=${encodeURIComponent(prefix)}&fields=items(name,updated),nextPageToken${page ? "&pageToken=" + page : ""}`, { headers: { authorization: "Bearer " + t } });
    out.push(...(j.items || [])); page = j.nextPageToken || "";
  } while (page);
  return out;
}
async function gcsCsv(bucket, name) {
  const t = await saToken("https://www.googleapis.com/auth/devstorage.read_only");
  const r = await fetch(`https://storage.googleapis.com/storage/v1/b/${bucket}/o/${encodeURIComponent(name)}?alt=media`, { headers: { authorization: "Bearer " + t } });
  if (!r.ok) throw new Error(r.status + " " + name);
  const buf = Buffer.from(await r.arrayBuffer());
  const text = buf[0] === 0xff && buf[1] === 0xfe ? buf.subarray(2).toString("utf16le") : buf.toString("utf8").replace(/^﻿/, "");
  const lines = text.trim().split(/\r?\n/), head = lines.shift().split(",").map(s => s.trim());
  return lines.map(l => { const c = l.split(","); return Object.fromEntries(head.map((h, i) => [h, c[i]])); });
}
async function play() {
  const bucket = CFG.play?.bucket; if (!bucket) throw new Error("set play.bucket in collector/config.json");
  const files = await gcsList(bucket, "stats/");
  const months = [0, 1].map(i => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - i); return d.toISOString().slice(0, 7).replace("-", ""); });
  const pkgs = [...new Set(files.map(f => (f.name.match(/stats\/installs\/installs_(.+?)_\d{6}_overview\.csv$/) || [])[1]).filter(Boolean))];
  const apps = [];
  for (const pkg of pkgs) {
    const get = async (kind) => { const all = []; for (const m of months.slice().reverse()) { const n = `stats/${kind}/${kind}_${pkg}_${m}_overview.csv`; if (files.some(f => f.name === n)) all.push(...await gcsCsv(bucket, n).catch(() => [])); } return all; };
    const inst = await get("installs"), rat = await get("ratings"), cr = await get("crashes");
    const num = (r, ...keys) => { for (const k of keys) { const hit = Object.keys(r).find(x => x.toLowerCase() === k.toLowerCase()); if (hit && r[hit] !== undefined && r[hit] !== "") return Number(r[hit]); } return 0; };
    const days = inst.map(r => ({ d: r.Date, installs: num(r, "Daily Device Installs", "Daily User Installs"), uninstalls: num(r, "Daily Device Uninstalls", "Daily User Uninstalls"), active: num(r, "Active Device Installs", "Total User Installs") })).filter(x => x.d).slice(-60);
    const lastRating = rat.filter(r => r.Date).slice(-1)[0];
    apps.push({ pkg, name: CFG.play.names?.[pkg] || pkg, days, rating: lastRating ? num(lastRating, "Total Average Rating") : null, ratingToday: lastRating ? num(lastRating, "Daily Average Rating") : null, crashes: cr.filter(r => r.Date).slice(-30).map(r => ({ d: r.Date, crashes: num(r, "Daily Crashes"), anrs: num(r, "Daily ANRs") })) });
  }
  return { apps };
}

/* ---------------- demo data (for testing the app without keys) ---------------- */
function demo() {
  const rnd = (a, b) => Math.round(a + Math.random() * (b - a));
  const days = (base) => Array.from({ length: 60 }, (_, i) => { const u = Math.max(0, Math.round(base * (0.6 + i / 80) + rnd(-base / 4, base / 4))); return { d: daysAgo(59 - i), users: u, sessions: Math.round(u * 1.3), views: Math.round(u * 3.1), newUsers: Math.round(u * 0.7) }; });
  return {
    sites: CFG.sites.map((s, i) => ({ id: s.id, name: s.name, host: s.host, color: s.color, now: rnd(0, 9), days: days([40, 22, 18, 30, 12, 8][i] || 10), pages: ["Jurassic Park", "The Matrix", "Home", "Dune: Part Two", "Inception"].map((t, k) => ({ t, v: rnd(5, 90) / (k + 1) | 0 })), countries: [["Greece", 40], ["United States", 22], ["Germany", 9]].map(([t, v]) => ({ t, v })), sources: [["google", 50], ["(direct)", 30], ["bing", 6]].map(([t, v]) => ({ t, v })), devices: [["mobile", 60], ["desktop", 35]].map(([t, v]) => ({ t, v })), events: [["spin", 40], ["pro_open", 9], ["newsletter_signup", 2], ["login", 3]].map(([t, v]) => ({ t, v })) })),
    youtube: [{ handle: "@nickar82", title: "Nickar", thumb: "", url: "https://www.youtube.com/@nickar82", subs: 312, views: 48210, videos: 41, history: Array.from({ length: 30 }, (_, i) => ({ d: daysAgo(29 - i), subs: 290 + i, views: 46000 + i * 70 })), latest: [{ id: "x", title: "Super World Road Challenge '89 - Official Trailer", published: new Date().toISOString(), thumb: "", views: 812, likes: 64, comments: 12 }] }],
    itch: { games: [{ id: 1, title: "Super World Road Challenge '89", url: "https://nickar82.itch.io/swrc89", views: 1830, downloads: 214, purchases: 9, earned: 44.91, earnings: [{ cur: "EUR", amount: 44.91, text: "€44.91" }], history: Array.from({ length: 20 }, (_, i) => ({ d: daysAgo(19 - i), views: 1500 + i * 17, downloads: 180 + i * 2, purchases: Math.floor(i / 3), earned: Math.floor(i / 3) * 4.99 })) }] },
    polar: { activeSubs: 3, days: Array.from({ length: 60 }, (_, i) => ({ d: daysAgo(59 - i), revenue: i > 50 ? rnd(0, 1) * 1.99 : 0, orders: i > 50 ? rnd(0, 1) : 0, activeSubs: i > 50 ? 3 : 0 })), recent: [{ at: new Date().toISOString(), product: "Flickhoney Pro - Monthly", site: "flick", amount: 1.65, cur: "EUR", status: "paid", country: "DE" }] },
    play: { apps: [{ pkg: "com.aimmap.myapp", name: "AimMap", days: Array.from({ length: 30 }, (_, i) => ({ d: daysAgo(29 - i), installs: rnd(0, 4), uninstalls: rnd(0, 1), active: 20 + i })), rating: 4.6, crashes: [] }] }
  };
}

/* ---------------- run ---------------- */
let prev = {};
if (fs.existsSync(PREV)) prev = await soft("previous data", async () => decrypt(JSON.parse(fs.readFileSync(PREV, "utf8")))) || {};
const data = DEMO ? demo() : {};
if (!DEMO) {
  if (SA) data.sites = (await Promise.all(CFG.sites.map(s => soft("GA4 " + s.name, () => site(s))))).filter(Boolean);
  else errors.push("GOOGLE_SA_JSON not set: site analytics skipped");
  if (env("YOUTUBE_API_KEY")) data.youtube = (await Promise.all(CFG.youtube.map(h => soft("YouTube " + h, () => youtube(h, (prev.youtube || []).find(y => y.handle === h)))))).filter(Boolean);
  else errors.push("YOUTUBE_API_KEY not set: YouTube skipped");
  if (env("ITCH_API_KEY")) data.itch = await soft("itch.io", () => itch(prev.itch));
  else errors.push("ITCH_API_KEY not set: itch.io skipped");
  if (env("POLAR_TOKEN")) data.polar = await soft("Polar", polar);
  else errors.push("POLAR_TOKEN not set: Polar skipped");
  if (SA && CFG.play?.bucket) data.play = await soft("Google Play", play);
  else errors.push("Google Play: needs GOOGLE_SA_JSON and play.bucket in config.json");
  // keep the last good copy of any section that failed this hour
  for (const k of ["sites", "youtube", "itch", "polar", "play"]) if ((data[k] == null || (Array.isArray(data[k]) && !data[k].length)) && prev[k]) { data[k] = prev[k]; data.stale = [...(data.stale || []), k]; }
}
data.updated = new Date().toISOString();
data.errors = errors;
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(encrypt(data)));
console.log(`Wrote ${OUT}: ${(data.sites || []).length} sites, ${(data.youtube || []).length} channels, itch ${data.itch ? "yes" : "no"}, polar ${data.polar ? "yes" : "no"}, play ${data.play ? (data.play.apps || []).length + " apps" : "no"}; ${errors.length} notes`);
errors.forEach(e => console.log("  -", e));
