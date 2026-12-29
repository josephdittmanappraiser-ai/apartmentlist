// Houston Apartment Finder — self-hosted server (Railway / any Node 18+ host)
// Serves the page and one API route that reads properties + photos live from Airtable.
const express = require("express");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");

const {
  AIRTABLE_TOKEN,                     // Airtable personal access token (data.records:read on this base)
  AIRTABLE_BASE_ID = "appbBEzby4dMTvMMl",
  AIRTABLE_TABLE_ID = "tbl3Bn3jnoZrXiOMu",
  AIRTABLE_LISTS_TABLE_ID = "tblR9SMSuIE75a1rK", // "Client Lists": pages made automatically from Pipedrive; "" turns them off
  SITE_USER = "team",
  SITE_PASSWORD,                      // required: the login for the site
  CACHE_MINUTES = "15",
  VIDEO_FIELD = "",                   // optional: field ID (fld...) that holds video tour links; otherwise they are found automatically
  SHARE_SECRET,                       // optional: signs share links (defaults to SITE_PASSWORD)
  SHARE_DAYS = "30",                  // how long a share link works
  DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || "", // where short links are saved (a Railway volume)
  PUBLIC_URL,                         // optional: e.g. https://finder.yourdomain.com
  AGENT_NAME = "Joseph Dittman", AGENT_PHONE = "832-720-7978", AGENT_EMAIL = "", BRAND_NAME = "High Risers",
  REBATE = "$500",                    // shown as "up to $500 rebate"; set to "" to hide
  NOTIFY_EMAIL = "apartment@txhighrisers.com", // where tour requests are emailed
  RESEND_API_KEY,                     // email sending (resend.com); without it tour requests can't be emailed
  EMAIL_FROM = "High Risers Tours <tours@txhighrisers.com>", // sender for tour-request emails (must be on a Resend-verified domain)
  PORT = 3000,
} = process.env;

if (!AIRTABLE_TOKEN) { console.error("Missing AIRTABLE_TOKEN"); process.exit(1); }
if (!SITE_PASSWORD) { console.error("Missing SITE_PASSWORD (the site shows commission, so it must be protected)"); process.exit(1); }

// Airtable field IDs in the Properties table
const F = {
  name: "fldxFOqBCepYsEGZ8", send: "fldYvsVjfpAFa7JRU", escort: "fldqp7acreuD5MrBt", bonus: "fldIsYFZmL3yFivwt",
  submarket: "fldJLuDIiHWtHEWo1", address: "fldYNW6bQcxitHOxD", city: "fldXDw5Z5XpndmvSM", zip: "fldMbELr7jq381zN6",
  mgmt: "fldPvzQumgORwNuRc", cls: "fldJNiPbOItE7vlFd", built: "fld1irdI0gR3eepyh", reno: "fldLVWnkPweEjq2Hg",
  occ: "fldazHEFcLBbB8aqK", units: "fld8wMwlvAMe67wif", beds: "fldUwWjL1Te9Ugcj5",
  studio: "fldVNxRPq1fRPAjax", br1: "fldl63UzW95QBmiJP", br2: "flde6AaxrP6mIIwrT", br3: "fldno3hIZDrelVRoM", br4: "fldZGg3CzjMKbKMmZ",
  status: "fldDpDOkTA5nRVZLF", sources: "fld7yUkKJiPBsPIRV", special: "fldo77xReQSwCOGNH", site: "fldeiZW6IZqFgW7A9",
  notes: "fldriI8EJNrS8nX4D", type: "fldCEQUbgTjLVqIiS", building: "fldorxWy5NuO2KYkf", styles: "fldVv0yMr6DIFzKiM", amenities: "fldJPvDMel5GnzEqf", photos: "fldh4c0qhPVS5LyX7",
};

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);
app.use(express.json({ limit: "20kb" }));

const baseUrl = (req) => (PUBLIC_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");

// --- Public client share pages (no login; never include commission or notes) ---
const SECRET = SHARE_SECRET || SITE_PASSWORD;
const b64u = (buf) => Buffer.from(buf).toString("base64url");
const sign = (data) => b64u(crypto.createHmac("sha256", SECRET).update(data).digest().subarray(0, 18));
function makeToken(obj) { const data = b64u(JSON.stringify(obj)); return `${data}.${sign(data)}`; }
function readToken(tok) {
  const [data, sig] = String(tok || "").split(".");
  if (!data || !sig || !safeEq(sig, sign(data))) return null;
  try { const o = JSON.parse(Buffer.from(data, "base64url").toString()); return o.e && Date.now() > o.e ? { expired: true } : o; }
  catch { return null; }
}
const clientView = (p) => ({
  id: p.id, n: p.n, sm: p.sm, c: p.c, z: p.z, a: p.a, yb: p.yb, rn: p.rn, br: p.br, p: p.p,
  spc: specialExpired(p.spc) ? "" : p.spc, type: p.type, ph: p.ph, vid: p.vid,
});
// --- Short links: /tierra-johnson -> a signed share token, saved on the Railway volume ---
const LINKS_FILE = DATA_DIR ? path.join(DATA_DIR, "links.json") : "";
let links = {};
if (LINKS_FILE) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); links = JSON.parse(fs.readFileSync(LINKS_FILE, "utf8")); }
  catch (e) { if (e.code !== "ENOENT") console.error("Could not read short links:", e.message); }
  console.log(`Short links on: ${Object.keys(links).length} saved in ${LINKS_FILE}`);
} else console.log("Short links off: attach a Railway volume to turn them on");
function saveLinks() { const tmp = LINKS_FILE + ".tmp"; fs.writeFileSync(tmp, JSON.stringify(links)); fs.renameSync(tmp, LINKS_FILE); }
const RESERVED = new Set(["api", "s", "healthz", "share", "index", "login", "admin", "static", "public", "favicon", "robots", "assets", "mcp", "oauth"]);
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/;
const slugify = (v) => String(v || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
// --- Automatic lists: rows in the Airtable "Client Lists" table -> client pages, no login or token needed ---
const L = {
  slug: "fldMDG3uMFOf1KWVF", client: "fldS5JjCqJ0aGRcHY", email: "fldl6QsX4yZqvN7ms", phone: "fldcZzf0C6LztejHq",
  ids: "fld6NilmUR8NMMef5", br: "fldquZ138tzCT7VIJ", note: "fldaEJd5cAz2oMk89", expires: "fldw7OHAqD0cneX79", status: "fld39oLwBMyCghFBr",
};
let auto = { at: 0, map: new Map(), pending: null };
function toList(rec) {
  const f = rec.fields || {};
  const slug = String(f[L.slug] || "").trim().toLowerCase();
  const i = [...new Set(String(f[L.ids] || "").match(/\brec[A-Za-z0-9]{14}\b/g) || [])].slice(0, 40);
  const status = f[L.status] && typeof f[L.status] === "object" ? f[L.status].name : f[L.status];
  if (!SLUG_RE.test(slug) || RESERVED.has(slug) || !i.length || status === "Off") return null;
  const end = f[L.expires] ? Date.parse(`${f[L.expires]}T23:59:59-06:00`) : 0;
  const b = f[L.br];
  return [slug, {
    i, c: String(f[L.client] || "").trim().slice(0, 80), ce: String(f[L.email] || "").trim().slice(0, 120),
    cp: String(f[L.phone] || "").trim().slice(0, 30), m: String(f[L.note] || "").slice(0, 600),
    b: Number.isInteger(b) && b >= 0 && b <= 4 ? b : -1, t: Date.parse(rec.createdTime) || 0, e: end || 0,
  }];
}
async function autoList(slug) {
  if (!AIRTABLE_LISTS_TABLE_ID || !SLUG_RE.test(slug) || RESERVED.has(slug)) return null;
  // Known links are re-read every minute; unknown names at most every 10 seconds, so guessing can't flood Airtable
  if (Date.now() - auto.at > (auto.map.has(slug) ? 60e3 : 10e3)) {
    auto.pending ||= fetchAllRecords(AIRTABLE_LISTS_TABLE_ID)
      .then((recs) => { auto.map = new Map(recs.map(toList).filter(Boolean)); })
      .catch((e) => console.error("Could not read Client Lists:", e.message)) // keep serving the last copy
      .finally(() => { auto.at = Date.now(); auto.pending = null; });
    await auto.pending;
  }
  const t = auto.map.get(slug);
  return t ? (t.e && Date.now() > t.e ? { expired: true } : t) : null;
}
// A token or a short-link name -> { t: token contents, tok, slug }
async function resolve(id) {
  id = String(id || "");
  if (id.includes(".")) return { t: readToken(id), tok: id, slug: "" };
  const slug = id.toLowerCase();
  if (Object.hasOwn(links, slug)) return links[slug].off ? { t: null } : { t: readToken(links[slug].tok), tok: links[slug].tok, slug };
  return { t: await autoList(slug), slug };
}

// Specials whose own dates have all passed ("move in by 11/30") are left off client pages
const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
function specialExpired(text, now = Date.now()) {
  const ends = [];
  const push = (m, d, y) => {
    if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return;
    if (y) { ends.push(Date.UTC(y < 100 ? 2000 + y : y, m - 1, d + 1, 6)); return; }
    const yr = new Date(now).getUTCFullYear(); // no year given: use the nearest one
    ends.push([yr - 1, yr, yr + 1].map((v) => Date.UTC(v, m - 1, d + 1, 6)).sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0]);
  };
  const s = String(text || "");
  for (const m of s.matchAll(/(?<![\d\/$.])(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d{2}))?(?![\d\/])/g)) push(+m[1], +m[2], +(m[3] || 0));
  for (const m of s.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(20\d{2}))?/gi)) push(MONTHS.indexOf(m[1].toLowerCase()) + 1, +m[2], +(m[3] || 0));
  return ends.length > 0 && ends.every((e) => e < now);
}

// --- Tour requests from client pages -> email to the team ---
const hits = new Map(); // simple per-IP limit: 8 requests / hour
function limited(ip) {
  const now = Date.now(), list = (hits.get(ip) || []).filter((t) => now - t < 36e5);
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > 8;
}
const h = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const BRS = ["Studio", "1 BR", "2 BR", "3 BR", "4 BR"];
async function sendEmail({ to, subject, html, text, replyTo, bcc }) {
  if (!RESEND_API_KEY) throw Object.assign(new Error("Email isn't set up (RESEND_API_KEY missing)"), { code: "no_email" });
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: EMAIL_FROM, to: [to], subject, html, text, ...(replyTo ? { reply_to: replyTo } : {}), ...(bcc ? { bcc: [bcc] } : {}) }),
  });
  if (!r.ok) throw new Error(`Email failed ${r.status}: ${await r.text()}`);
}
app.post("/api/share/:token/tour", async (req, res) => {
  const { t, slug } = await resolve(req.params.token);
  if (!t) return res.status(404).json({ error: "This link isn't valid." });
  if (t.expired) return res.status(410).json({ error: "This link has expired." });
  const b = req.body || {};
  if (b.website) return res.json({ ok: true }); // honeypot: bots fill hidden fields
  if (limited(req.ip)) return res.status(429).json({ error: "Too many requests. Please text us instead." });
  const pid = String(b.propertyId || "");
  if (!(t.i || []).includes(pid)) return res.status(400).json({ error: "That property isn't on this list." });
  const form = {
    name: String(b.name || "").trim().slice(0, 80), phone: String(b.phone || "").trim().slice(0, 30),
    email: String(b.email || "").trim().slice(0, 120), when: String(b.when || "").trim().slice(0, 120),
    message: String(b.message || "").trim().slice(0, 1000),
  };
  if (!form.phone && !form.email && !t.cp && !t.ce) return res.status(400).json({ error: "Add a phone number or email so we can reach you." });
  try {
    const { properties } = await getData();
    const p = properties.find((x) => x.id === pid);
    if (!p) return res.status(404).json({ error: "That property is no longer listed." });
    const others = (t.i || []).map((id) => properties.find((x) => x.id === id)).filter(Boolean).map((x) => x.n);
    const base = (PUBLIC_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
    const link = slug ? `${base}/${slug}` : `${base}/s/${req.params.token}`;
    const prices = p.p.map((v, i) => (v == null ? null : `${BRS[i]} $${v.toLocaleString()}`)).filter(Boolean).join(" · ");
    const client = t.c || form.name || "Unknown client";
    const rows = [
      ["Client (from link)", t.c], ["Name they entered", form.name !== t.c ? form.name : ""],
      ["Phone", form.phone || t.cp], ["Email", form.email || t.ce],
      ...(form.phone && t.cp && form.phone !== t.cp ? [["Phone on file", t.cp]] : []),
      ...(form.email && t.ce && form.email.toLowerCase() !== t.ce.toLowerCase() ? [["Email on file", t.ce]] : []),
      ["Wants to tour", p.n], ["Preferred time", form.when], ["Message", form.message],
      ["Address", [p.a || p.c, p.z].filter(Boolean).join(", ")], ["Area", p.sm], ["Prices", prices], ["Special", p.spc],
      ["Commission", [p.sp != null ? `Send ${p.sp}%` : "", p.es != null && p.es !== p.sp ? `Escort ${p.es}%` : "", p.bo ? `Bonus ${p.bo}` : ""].filter(Boolean).join(" · ")],
      ["Management", p.mg], ["Website", p.url], ["Video tours", (p.vid || []).map((v) => v.url).join("\n")],
      ["Link sent", t.t ? new Date(t.t).toLocaleString("en-US", { timeZone: "America/Chicago" }) : ""],
      ["All properties on their link", others.join(", ")], ["Their link", link],
    ].filter(([, v]) => v);
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#111"><h2 style="margin:0 0 6px">Tour request: ${h(client)} → ${h(p.n)}</h2>
      <p style="margin:0 0 12px;color:#555">Sent from a High Risers share link. Reply to this email to reach the client${form.email || t.ce ? "" : " (no email given — call or text)"}.</p>
      <table cellpadding="6" style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="color:#666;vertical-align:top;white-space:nowrap">${h(k)}</td><td style="font-weight:600">${k === "Their link" || k === "Website" ? `<a href="${h(v)}">${h(v)}</a>` : h(v).replace(/\n/g, "<br>")}</td></tr>`).join("")}</table></div>`;
    const text = rows.map(([k, v]) => `${k}: ${v}`).join("\n");
    await sendEmail({ to: NOTIFY_EMAIL, subject: `Tour request: ${client} → ${p.n}`, html, text, replyTo: form.email || t.ce || undefined });
    console.log(`Tour request emailed: ${client} -> ${p.n}`);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(e.code === "no_email" ? 503 : 502).json({ error: "We couldn't send your request online. Please text us instead.", fallback: true });
  }
});

app.get("/s/:token", (req, res) => res.set("Cache-Control", "no-cache").sendFile(path.join(__dirname, "public", "share.html")));
app.get("/api/share/:token", async (req, res) => {
  const { t } = await resolve(req.params.token);
  if (!t) return res.status(404).json({ error: "This link isn't valid." });
  if (t.expired) return res.status(410).json({ error: "This link has expired. Ask your agent for a new one." });
  try {
    const { properties } = await getData();
    const byId = new Map(properties.map((p) => [p.id, p]));
    const area = new Map(); let at = 0;
    for (const [title, n] of t.g || []) for (const id of (t.i || []).slice(at, (at += n))) area.set(id, title);
    res.set("Cache-Control", "no-store").json({
      client: t.c || "", note: t.m || "", br: Number.isInteger(t.b) ? t.b : -1,
      tourForm: !!RESEND_API_KEY, hasContact: !!(t.cp || t.ce),
      agent: { name: AGENT_NAME, phone: AGENT_PHONE, email: AGENT_EMAIL, brand: BRAND_NAME, rebate: REBATE },
      properties: (t.i || []).map((id) => byId.get(id)).filter(Boolean).map((p) => (area.has(p.id) ? { ...clientView(p), g: area.get(p.id) } : clientView(p))),
    });
  } catch (e) { console.error(e); res.status(502).json({ error: "Couldn't load these apartments right now. Try again in a minute." }); }
});

// --- Basic-auth login for the whole site ---
const safeEq = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const checkLogin = (u, p) => { const a = safeEq(u, SITE_USER), b = safeEq(p, SITE_PASSWORD); return a && b; };
require("./mcp")(app, { secret: `${SECRET}\0${SITE_PASSWORD}`, checkLogin, baseUrl, getData, createList, findLists, updateList, brand: BRAND_NAME });
app.get("/:slug", async (req, res, next) => {
  const s = req.params.slug.toLowerCase();
  if (!Object.hasOwn(links, s) && !(await autoList(s))) return next();
  res.set("Cache-Control", "no-cache").sendFile(path.join(__dirname, "public", "share.html"));
});
app.use((req, res, next) => {
  if (req.path === "/healthz" || req.path.startsWith("/s/") || req.path.startsWith("/api/share/") || req.path === "/share.html") return next();
  const [scheme, encoded] = (req.headers.authorization || "").split(" ");
  if (scheme === "Basic" && encoded) {
    const raw = Buffer.from(encoded, "base64").toString();
    const i = raw.indexOf(":");
    if (i > -1 && safeEq(raw.slice(0, i), SITE_USER) && safeEq(raw.slice(i + 1), SITE_PASSWORD)) return next();
  }
  res.set("WWW-Authenticate", 'Basic realm="Houston Apartment Finder"').status(401).send("Login required");
});

// --- Airtable fetch with a short cache (photo links expire after a few hours) ---
let cache = { at: 0, data: null, pending: null };
const num = (v) => (v === undefined || v === null || v === "" ? null : Number(v));
const sel = (v) => (v && typeof v === "object" ? v.name : v) || "";

async function fetchAllRecords(table = AIRTABLE_TABLE_ID) {
  const out = [];
  let offset;
  do {
    const url = new URL(`https://api.airtable.com/v0/${AIRTABLE_BASE_ID}/${table}`);
    url.searchParams.set("pageSize", "100");
    url.searchParams.set("returnFieldsByFieldId", "true");
    // all fields are read so video tour links are found wherever they are kept
    if (offset) url.searchParams.set("offset", offset);
    const r = await fetch(url, { headers: { Authorization: `Bearer ${AIRTABLE_TOKEN}` } });
    if (r.status === 429) { await new Promise((s) => setTimeout(s, 30000)); continue; } // Airtable rate limit
    if (!r.ok) throw new Error(`Airtable ${r.status}: ${await r.text()}`);
    const j = await r.json();
    out.push(...j.records);
    offset = j.offset;
    if (offset) await new Promise((s) => setTimeout(s, 220)); // stay under 5 requests/second
  } while (offset);
  return out;
}

// Video tour links: any URL on a known video/3D-tour host, or a video file attachment
const VIDEO_HOSTS = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|matterport\.com|loom\.com|wistia\.(com|net)|tiktok\.com|realync\.com|peek\.us|engrain\.com|sightmap\.com|tourbuilder\.|zillow\.com\/view-3d)$/i;
const URL_RE = /https?:\/\/[^\s<>"')\]]+/g;
function videoKind(u) {
  try {
    const x = new URL(u), host = x.hostname.replace(/^www\./, "");
    if (/matterport|sightmap|engrain|peek\.us|view-3d/i.test(host + x.pathname)) return "3D tour";
    if (VIDEO_HOSTS.test(host) || /\.(mp4|mov|m4v|webm)(\?|$)/i.test(x.pathname)) return "Video tour";
  } catch {}
  return "";
}
function findVideos(f) {
  const out = [], seen = new Set();
  const add = (url, label) => { if (url && !seen.has(url) && out.length < 6) { seen.add(url); out.push({ url, label }); } };
  for (const [id, v] of Object.entries(f)) {
    const forced = VIDEO_FIELD && id === VIDEO_FIELD;
    if (id === F.notes && !forced) continue; // internal notes stay private
    const vals = Array.isArray(v) ? v : [v];
    for (const item of vals) {
      if (item && typeof item === "object" && item.url) { // attachment
        if (/^video\//.test(item.type || "") || /\.(mp4|mov|m4v|webm)$/i.test(item.filename || "")) add(item.url, "Video tour");
      } else if (typeof item === "string") {
        for (const u of item.match(URL_RE) || []) { const k = videoKind(u); if (k || forced) add(u.replace(/[.,;]+$/, ""), k || "Video tour"); }
      }
    }
  }
  return out;
}

function toProperty(rec) {
  const f = rec.fields || {};
  const photos = (f[F.photos] || []).map((a) => ({
    thumb: a.thumbnails?.large?.url || a.url,
    full: a.thumbnails?.full?.url || a.url,
  }));
  return {
    id: rec.id,
    n: (f[F.name] || "").trim(),
    sm: sel(f[F.submarket]) || "Other",
    c: sel(f[F.city]),
    z: f[F.zip] != null ? String(f[F.zip]) : "",
    a: f[F.address] || "",
    cl: sel(f[F.cls]),
    yb: num(f[F.built]), rn: num(f[F.reno]), oc: num(f[F.occ]), u: num(f[F.units]),
    mg: sel(f[F.mgmt]),
    sp: num(f[F.send]), es: num(f[F.escort]), bo: f[F.bonus] || "",
    br: sel(f[F.beds]),
    p: [num(f[F.studio]), num(f[F.br1]), num(f[F.br2]), num(f[F.br3]), num(f[F.br4])],
    st: sel(f[F.status]) || "Complete",
    src: sel(f[F.sources]),
    spc: f[F.special] || "",
    nt: f[F.notes] || "",
    url: (f[F.site] || "").trim(),
    type: sel(f[F.type]), bt: sel(f[F.building]), us: (f[F.styles] || []).map(sel), am: (f[F.amenities] || []).map(sel),
    ph: photos,
    vid: findVideos(f),
  };
}

async function getData(force) {
  const fresh = Date.now() - cache.at < Number(CACHE_MINUTES) * 60e3;
  if (cache.data && fresh && !force) return cache.data;
  if (!cache.pending) {
    cache.pending = fetchAllRecords()
      .then((recs) => {
        const properties = recs.map(toProperty).filter((p) => p.n);
        cache = { at: Date.now(), data: { updatedAt: new Date().toISOString(), properties }, pending: null };
        return cache.data;
      })
      .catch((e) => { cache.pending = null; throw e; });
  }
  return cache.pending;
}

// Make a client list. Used by the team page and by the Claude connector (mcp.js).
function createList(req, input, extra = {}) {
  const { ids, client = "", clientEmail = "", clientPhone = "", note = "", br = -1, slug = "" } = input || {};
  const fail = (status, error) => ({ status, body: { error } });
  if (!Array.isArray(ids) || !ids.length) return fail(400, "Pick at least one property.");
  if (String(client).trim().length < 2) return fail(400, "Enter the client's name so tour requests are tied to them.");
  const clean = [...new Set(ids.filter((x) => typeof x === "string" && /^rec[A-Za-z0-9]{14}$/.test(x)))].slice(0, 40);
  if (!clean.length) return fail(400, "None of the selected properties could be shared. Refresh the page and pick them again.");
  const days = Math.max(1, Number(SHARE_DAYS) || 30), name = String(client).trim().slice(0, 80);
  const tok = makeToken({ i: clean, c: name, ce: String(clientEmail).trim().slice(0, 120),
    cp: String(clientPhone).trim().slice(0, 30), t: Date.now(), m: String(note).slice(0, 600),
    b: Number.isInteger(br) && br >= 0 && br <= 4 ? br : -1, e: Date.now() + days * 864e5,
    ...(extra.groups ? { g: extra.groups } : {}) }); // g: [[area title, number of places], ...] in the order of i
  const base = baseUrl(req);
  let url = `${base}/s/${tok}`, short = "";
  if (LINKS_FILE) {
    const wanted = slugify(slug), root = slugify(name) || "list";
    if (extra.random) {
      do short = `${root.slice(0, 32).replace(/-+$/, "")}-${crypto.randomBytes(4).toString("hex").slice(0, 7)}`; while (links[short]);
    } else if (String(slug).trim()) {
      if (!SLUG_RE.test(wanted) || RESERVED.has(wanted)) return fail(400, "Link name: use 3 to 40 letters, numbers or dashes.");
      if (links[wanted]) return fail(409, `"${wanted}" is already used for another list. Try another link name.`);
      short = wanted;
    } else {
      short = SLUG_RE.test(root) && !RESERVED.has(root) && !links[root] ? root : "";
      for (let n = 2; !short; n++) { const c = `${root.slice(0, 34)}-${n}`; if (!links[c]) short = c; }
    }
    links[short] = { tok, c: name, at: Date.now(), ...(extra.deal ? { deal: extra.deal } : {}), ...(extra.log ? { log: String(extra.log).slice(0, 2000) } : {}) };
    try { saveLinks(); url = `${base}/${short}`; }
    catch (e) { console.error("Could not save short link:", e.message); delete links[short]; short = ""; }
  }
  return { status: 200, body: { url, short, longUrl: `${base}/s/${tok}`, count: clean.length, expiresDays: days,
    emailReady: !!RESEND_API_KEY,
    agent: { name: AGENT_NAME, phone: AGENT_PHONE, email: AGENT_EMAIL, brand: BRAND_NAME, rebate: REBATE } } };
}
const digits = (v) => String(v || "").replace(/\D/g, "").slice(-10);
function listInfo(req, slug) {
  const r = links[slug], t = readToken(r.tok) || {};
  return { link_name: slug, url: `${baseUrl(req)}/${slug}`, client: r.c, phone: t.cp || "", email: t.ce || "", created_at: new Date(r.at).toISOString(), apartments: (t.i || []).length,
    pipedrive_deal_id: r.deal || null, texted_at: r.texted || "", emailed_at: r.emailed || "", log: r.log || "", active: !r.off && !!t.i };
}
function findLists(req, q) {
  const ph = digits(q.phone), name = String(q.client || "").trim().toLowerCase();
  if (q.phone && ph.length < 10) return [];
  return Object.keys(links).map((s) => listInfo(req, s)).filter((l) => (!ph || digits(l.phone) === ph) && (!name || String(l.client).toLowerCase().includes(name))
    && (!q.pipedrive_deal_id || l.pipedrive_deal_id === q.pipedrive_deal_id) && (!q.link_name || l.link_name === String(q.link_name).toLowerCase()))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}
function updateList(req, u) {
  const s = String(u.link_name).toLowerCase();
  if (!Object.hasOwn(links, s)) return null;
  const old = links[s], r = { ...old };
  if (u.texted_at !== undefined) r.texted = u.texted_at.slice(0, 60);
  if (u.emailed_at !== undefined) r.emailed = u.emailed_at.slice(0, 60);
  if (u.log) r.log = `${r.log ? `${r.log}\n` : ""}${u.log}`.slice(-4000);
  if (u.active !== undefined) r.off = !u.active;
  links[s] = r;
  try { saveLinks(); } catch (e) { links[s] = old; throw new Error("The change couldn't be saved."); }
  return listInfo(req, s);
}
app.post("/api/shares", (req, res) => { const r = createList(req, req.body); res.status(r.status).json(r.body); });

// Email a share link straight to the client (team only — behind the login)
app.post("/api/shares/email", async (req, res) => {
  const { to = "", subject = "", text = "", url = "" } = req.body || {};
  const addr = String(to).trim();
  if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(addr) || addr.length > 120) return res.status(400).json({ error: "That client email doesn't look right." });
  if (!String(text).trim()) return res.status(400).json({ error: "The message is empty." });
  const body = String(text).slice(0, 6000), link = String(url).slice(0, 2000);
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#111;max-width:600px">
    <div style="background:#0b0d12;color:#fff;padding:16px 18px;border-radius:10px 10px 0 0"><div style="font-weight:900;letter-spacing:.12em">HIGH RISERS</div>
    <div style="font-size:20px;font-weight:800;margin-top:4px">${h(AGENT_NAME)} <span style="color:#c9a227">with ${h(BRAND_NAME)}</span></div></div>
    <div style="border:1px solid #e7e3da;border-top:0;padding:18px;border-radius:0 0 10px 10px">
    ${h(body).replace(/\n/g, "<br>")}
    ${link ? `<p style="margin:20px 0 0"><a href="${h(link)}" style="background:#c9a227;color:#120e02;padding:12px 18px;border-radius:10px;font-weight:800;text-decoration:none;display:inline-block">See my apartments${REBATE ? ` · up to ${h(REBATE)} back` : ""}</a></p>` : ""}
    </div></div>`;
  try {
    await sendEmail({ to: addr, subject: String(subject).slice(0, 200) || "Your hand-picked Houston apartments", html, text: body,
      replyTo: AGENT_EMAIL || NOTIFY_EMAIL, bcc: NOTIFY_EMAIL });
    console.log(`List emailed to ${addr}`);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(e.code === "no_email" ? 503 : 502).json({ error: e.code === "no_email" ? "Email sending isn't set up yet (RESEND_API_KEY)." : "The email service refused it." });
  }
});

app.get("/api/config", (req, res) => res.json({ shortLinks: !!LINKS_FILE }));
app.get("/api/shares/check", (req, res) => {
  const s = slugify(req.query.slug);
  res.json({ slug: s, ok: SLUG_RE.test(s) && !RESERVED.has(s) && !links[s], taken: !!links[s] });
});

app.get("/api/properties", async (req, res) => {
  try {
    const data = await getData(req.query.refresh === "1");
    res.set("Cache-Control", "no-store").json(data);
  } catch (e) {
    console.error(e);
    if (cache.data) return res.json({ ...cache.data, stale: true }); // serve last good copy
    res.status(502).json({ error: "Could not load data from Airtable" });
  }
});

app.get("/healthz", (_, res) => res.send("ok"));
app.use(express.static(path.join(__dirname, "public"), { setHeaders: (res) => res.set("Cache-Control", "no-cache") })); // always serve the latest page after a deploy

app.listen(PORT, () => console.log(`Finder running on port ${PORT}`));
