// MCP server for Claude: lets a custom connector search apartments and make client pages.
// Sign-in is OAuth with the same team login as the site. Tokens are signed, so nothing extra is stored.
const crypto = require("crypto");
const express = require("express");

const CALLBACKS = new Set(["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"]);
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const HOUR = 36e5, DAY = 864e5;

module.exports = function mountMcp(app, { secret, checkLogin, baseUrl, getData, createList, findLists, updateList, brand }) {
  // --- signed tokens; the key is tied to the login, so changing the site password signs every connector out ---
  const KEY = crypto.createHash("sha256").update(`mcp-oauth-v1\0${secret}`).digest();
  const mac = (d) => crypto.createHmac("sha256", KEY).update(d).digest();
  const seal = (typ, o, ms) => {
    const d = Buffer.from(JSON.stringify({ ...o, typ, exp: Date.now() + ms, n: crypto.randomBytes(9).toString("base64url") })).toString("base64url");
    return `${d}.${mac(d).toString("base64url")}`;
  };
  const open = (typ, tok) => {
    const [d, s, extra] = String(tok || "").split(".");
    if (!d || !s || extra !== undefined) return null;
    const a = Buffer.from(s, "base64url"), b = mac(d);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try { const o = JSON.parse(Buffer.from(d, "base64url").toString()); return o.typ === typ && o.exp > Date.now() ? o : null; } catch { return null; }
  };
  const h = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const form = express.urlencoded({ extended: false, limit: "10kb" });
  const noStore = (res) => res.set("Cache-Control", "no-store");

  // --- OAuth discovery ---
  const resource = (req, res) => noStore(res).json({ resource: `${baseUrl(req)}/mcp`, authorization_servers: [baseUrl(req)], bearer_methods_supported: ["header"], scopes_supported: ["lists"] });
  app.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], resource);
  app.get(["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp"], (req, res) => {
    const b = baseUrl(req);
    noStore(res).json({ issuer: b, authorization_endpoint: `${b}/oauth/authorize`, token_endpoint: `${b}/oauth/token`, registration_endpoint: `${b}/oauth/register`,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["lists"] });
  });
  app.post("/oauth/register", (req, res) => {
    const uris = Array.isArray(req.body?.redirect_uris) ? req.body.redirect_uris : [];
    if (!uris.length || !uris.every((u) => CALLBACKS.has(u))) return res.status(400).json({ error: "invalid_redirect_uri", error_description: "Only Claude can connect here." });
    noStore(res).status(201).json({ client_id: seal("client", { r: uris }, 3650 * DAY), client_id_issued_at: Math.floor(Date.now() / 1000), redirect_uris: uris,
      token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], client_name: String(req.body.client_name || "Claude").slice(0, 80) });
  });

  // --- Sign-in page ---
  const PARAMS = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"];
  function badRequest(p, req) {
    const c = open("client", p.client_id);
    if (!c || !CALLBACKS.has(p.redirect_uri) || !c.r.includes(p.redirect_uri)) return "This sign-in link isn't valid. Start again from Claude.";
    if (p.response_type !== "code" || p.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge || "")) return "This sign-in request isn't supported. Start again from Claude.";
    if (p.resource && String(p.resource).replace(/\/$/, "") !== `${baseUrl(req)}/mcp`) return "This sign-in is for a different site.";
    return "";
  }
  const page = (res, status, body) => noStore(res).status(status).set({ "X-Frame-Options": "DENY", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'", "Referrer-Policy": "no-referrer" })
    .type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect Claude</title>
<style>body{font-family:system-ui,sans-serif;background:#0b0d12;color:#fff;display:grid;place-items:center;min-height:100vh;margin:0}main{width:min(360px,88vw)}h1{font-size:22px;margin:0 0 8px}p{color:#c8c8c8;line-height:1.45}label{display:block;margin:14px 0 5px}input{width:100%;box-sizing:border-box;padding:12px;border-radius:8px;border:1px solid #444;background:#161922;color:#fff;font-size:16px}button{margin-top:18px;width:100%;padding:13px;border:0;border-radius:8px;background:#c9a227;color:#120e02;font-weight:700;font-size:16px}.e{color:#ff9d8f}</style><main>${body}</main></html>`);
  const loginForm = (p, err) => `<h1>Connect Claude to ${h(brand)}</h1><p>Claude will be able to search your apartments, including commission, and create, read and turn off client list pages.</p>${err ? `<p class="e" role="alert">${h(err)}</p>` : ""}
<form method="post" action="/oauth/authorize">${PARAMS.filter((k) => p[k]).map((k) => `<input type="hidden" name="${k}" value="${h(p[k])}">`).join("")}
<label for="u">Team username</label><input id="u" name="username" autocomplete="username" required><label for="p">Team password</label><input id="p" name="password" type="password" autocomplete="current-password" required><button>Sign in and connect</button></form>`;
  const pick = (o) => Object.fromEntries(PARAMS.map((k) => [k, typeof o?.[k] === "string" ? o[k] : ""]));
  let fails = []; // failed sign-ins across everyone, so changing address doesn't help a guesser
  app.get("/oauth/authorize", (req, res) => {
    const p = pick(req.query), bad = badRequest(p, req);
    return bad ? page(res, 400, `<h1>Can't connect</h1><p>${h(bad)}</p>`) : page(res, 200, loginForm(p));
  });
  app.post("/oauth/authorize", form, (req, res) => {
    const p = pick(req.body), bad = badRequest(p, req);
    if (bad) return page(res, 400, `<h1>Can't connect</h1><p>${h(bad)}</p>`);
    fails = fails.filter((t) => Date.now() - t < HOUR / 4);
    if (fails.length >= 10) return page(res, 429, loginForm(p, "Too many wrong tries. Wait 15 minutes and try again."));
    if (!checkLogin(req.body.username || "", req.body.password || "")) { fails.push(Date.now()); return page(res, 401, loginForm(p, "That username or password isn't right.")); }
    const u = new URL(p.redirect_uri);
    u.searchParams.set("code", seal("code", { c: p.client_id, r: p.redirect_uri, k: p.code_challenge }, 5 * 60e3));
    if (p.state) u.searchParams.set("state", p.state);
    noStore(res).redirect(302, u.toString());
  });

  // --- Tokens ---
  const used = new Map(); // codes already exchanged
  const grant = (res, cid) => noStore(res).json({ access_token: seal("access", {}, 8 * HOUR), token_type: "Bearer", expires_in: 8 * 3600, refresh_token: seal("refresh", { c: cid }, 180 * DAY), scope: "lists" });
  app.post("/oauth/token", form, (req, res) => {
    const b = req.body || {}, no = (e) => noStore(res).status(400).json({ error: e });
    if (b.grant_type === "refresh_token") {
      const r = open("refresh", b.refresh_token);
      return r && (!b.client_id || b.client_id === r.c) ? grant(res, r.c) : no("invalid_grant");
    }
    if (b.grant_type !== "authorization_code") return no("unsupported_grant_type");
    const c = open("code", b.code);
    for (const [n, e] of used) if (e < Date.now()) used.delete(n);
    const proof = crypto.createHash("sha256").update(String(b.code_verifier || "")).digest("base64url");
    if (!c || used.has(c.n) || b.client_id !== c.c || b.redirect_uri !== c.r || proof !== c.k) return no("invalid_grant");
    used.set(c.n, c.exp);
    grant(res, c.c);
  });

  // --- Tools ---
  const S = { type: "string" }, I = (min, max, description) => ({ type: "integer", minimum: min, maximum: max, description });
  const TOOLS = [
    { name: "list_areas", description: "Areas in the Houston apartment database: every submarket with its cities, zip codes and number of properties. Use it to turn a client's area words into values for search_apartments.",
      inputSchema: { type: "object", properties: {} }, annotations: { title: "List areas", readOnlyHint: true, openWorldHint: false } },
    { name: "search_apartments", description: "Search the live apartment database by bedrooms, rent and area. Rents are 'starting from' prices, not confirmed availability. Results include internal commission, notes and warnings: never pass those to a client. Warnings: suspicious_price (likely a wrong price), possible_income_limit (notes mention AMI or income limits), possible_age_limit (may be for seniors), no_commission (locator pay not on file). Results with a warning are left out unless include_flagged is true.",
      inputSchema: { type: "object", required: ["bedrooms"], properties: { bedrooms: I(0, 4, "0 = studio"), max_rent: { type: "number", exclusiveMinimum: 0 }, min_rent: { type: "number", minimum: 0 },
        areas: { type: "array", items: S, maxItems: 40, description: "Submarkets, cities or zip codes exactly as list_areas gives them. Leave out for all of Houston." },
        name: { ...S, description: "Part of a property name" }, building: { ...S, description: "Words that must appear in the type, building type or unit styles, such as High Rise, Rental Home, Townhome, Loft" },
        include_flagged: { type: "boolean" }, limit: I(1, 100, "Default 25") } }, annotations: { title: "Search apartments", readOnlyHint: true, openWorldHint: false } },
    { name: "create_client_list", description: "Create a public client page with the chosen apartments and return its link. It does not text or email anyone. Commission and notes never show on the page. The page expires after 30 days.",
      inputSchema: { type: "object", required: ["client", "property_ids"], properties: { client: { ...S, description: "Client's name, shown on the page" }, property_ids: { type: "array", items: S, minItems: 1, maxItems: 40, description: "ids from search_apartments, in display order. Or [\"POPULAR_AREAS\"] or [\"POPULAR_AREAS\", \"MAX_RENT=1100\"] to do the same as create_area_list" },
        bedrooms: I(0, 4, "Which price to highlight"), message: { ...S, description: "Short note the client sees on the page" }, phone: S, email: S, pipedrive_deal_id: { type: "integer" }, log: { ...S, description: "Internal note, never shown to the client" } } },
      annotations: { title: "Create a client list", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
    { name: "create_area_list", description: "Create a client page grouped by popular areas (Inner Loop, Katy, The Woodlands, Cypress, Spring, Sugar Land area, Pearland, Humble and Kingwood, Clear Lake). Use it when a client's area, bedrooms or budget isn't known: give whatever is known and it picks a few places in each area. It leaves out flagged places. It does not text or email anyone.",
      inputSchema: { type: "object", required: ["client"], properties: { client: { ...S, description: "Client's name, shown on the page" }, bedrooms: I(0, 4, "Leave out if not known"), max_rent: { type: "number", exclusiveMinimum: 0, description: "Leave out if not known" },
        per_area: I(1, 4, "Places per area. Default 4"), message: { ...S, description: "Short note the client sees on the page" }, phone: S, email: S, pipedrive_deal_id: { type: "integer" }, log: { ...S, description: "Internal note, never shown to the client" } } },
      annotations: { title: "Create a popular-areas list", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
    { name: "find_client_lists", description: "Find client lists already made, newest first, with whether each was texted or emailed. Check this before sending a client a list.",
      inputSchema: { type: "object", properties: { phone: S, client: S, pipedrive_deal_id: { type: "integer" }, link_name: S, limit: I(1, 50, "Default 10") } }, annotations: { title: "Find client lists", readOnlyHint: true, openWorldHint: false } },
    { name: "update_client_list", description: "Record that a list was texted or emailed, add an internal log line, or turn its page off or back on.",
      inputSchema: { type: "object", required: ["link_name"], properties: { link_name: S, texted_at: S, emailed_at: S, log: S, active: { type: "boolean", description: "false takes the page down" } } },
      annotations: { title: "Update a client list", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  ];
  const POPULAR = [
    ["Inner Loop", ["Inner Loop West & Greenway", "Montrose & Museum District", "Heights", "Downtown & Midtown", "Timbergrove", "Inner Loop East"]],
    ["Katy", ["Katy & Far West"]], ["The Woodlands", ["Woodlands"]], ["Cypress", ["Cypress/Steeplechase"]], ["Spring", ["Spring & Westfield", "Champions"]],
    ["Sugar Land, Missouri City & Richmond", ["Sugar Land", "Missouri City", "Richmond & Rosenberg"]], ["Pearland", ["Pearland & Alvin"]],
    ["Humble & Kingwood", ["Kingwood/Humble/Porter & Lake Houston"]], ["Clear Lake & League City", ["League City & Clear Lake & Dickinson"]],
  ];
  // A few places from one area. Known budget: closest under it. Unknown budget: a spread from lower to middle prices.
  function pickArea(pool, b, max, n) {
    const size = b ?? 1, photo = (p) => (p.ph.length ? 0 : 1);
    const fits = pool.filter((p) => p.p[size] != null && (!max || p.p[size] <= max));
    if (!max) {
      const s = fits.filter((p) => p.ph.length).length >= n ? fits.filter((p) => p.ph.length) : fits;
      s.sort((x, y) => x.p[size] - y.p[size]);
      return [...new Set(Array.from({ length: Math.min(n, s.length) }, (_, i) => s[Math.floor((s.length * 0.7 * i) / n)]))];
    }
    const near = (k) => (x, y) => photo(x) - photo(y) || y.p[k] - x.p[k];
    // Bedrooms unknown: up to half also have a 2-bedroom in budget, so the client sees both sizes
    const twos = b == null ? fits.filter((p) => p.p[2] != null && p.p[2] <= max).sort(near(2)).slice(0, Math.ceil(n / 2)) : [];
    return [...twos, ...fits.filter((p) => !twos.includes(p)).sort(near(size))].slice(0, n);
  }
  const low = (v) => String(v || "").trim().toLowerCase();
  function warnings(p) {
    const w = [], smaller = (i) => Math.max(0, ...p.p.slice(1, i).filter((x) => x != null));
    if ([2, 3, 4].some((i) => p.p[i] != null && p.p[i] < smaller(i) * 0.9)) w.push("suspicious_price");
    if (/\bAMI\b|income[- ](restricted|limit|qualif)|tax credit|LIHTC/i.test(`${p.nt} ${p.spc}`)) w.push("possible_income_limit");
    if (/senior|active adult|\b(55|62)\s?\+|55 and (older|over|better)/i.test(`${p.n} ${p.nt} ${p.url}`.replace(/seniorlifestyles/i, "senior lifestyles"))) w.push("possible_age_limit");
    if (!p.sp) w.push("no_commission");
    return w;
  }
  const RUN = {
    async list_areas() {
      const m = new Map();
      for (const p of (await getData()).properties) {
        const a = m.get(p.sm) || { submarket: p.sm, properties: 0, cities: new Set(), zips: new Set() };
        a.properties++; if (p.c) a.cities.add(p.c); if (p.z) a.zips.add(p.z); m.set(p.sm, a);
      }
      return { areas: [...m.values()].map((a) => ({ ...a, cities: [...a.cities].sort(), zips: [...a.zips].sort() })).sort((a, b) => b.properties - a.properties) };
    },
    async search_apartments(a) {
      const { properties, updatedAt } = await getData(), b = a.bedrooms, areas = (a.areas || []).map(low);
      const all = properties.filter((p) => p.p[b] != null && (!a.max_rent || p.p[b] <= a.max_rent) && (!a.min_rent || p.p[b] >= a.min_rent)
        && (!areas.length || [p.sm, p.c, p.z].some((v) => areas.includes(low(v)))) && (!a.name || low(p.n).includes(low(a.name)))
        && (!a.building || low(a.building).split(/[\s-]+/).every((w) => low([p.type, p.bt, ...(p.us || [])].join(" ")).includes(w))));
      const rows = all.map((p) => ({ p, w: warnings(p) })), ok = a.include_flagged ? rows : rows.filter((r) => !r.w.length);
      ok.sort((x, y) => !!y.p.ph.length - !!x.p.ph.length || y.p.p[b] - x.p.p[b]);
      return { total: ok.length, left_out_with_warnings: rows.length - ok.length, data_as_of: updatedAt, results: ok.slice(0, a.limit || 25).map(({ p, w }) => ({ id: p.id, name: p.n, rent_from: p.p[b],
        all_rents: { studio: p.p[0], br1: p.p[1], br2: p.p[2], br3: p.p[3], br4: p.p[4] }, submarket: p.sm, city: p.c, zip: p.z, address: p.a, type: p.type, building_type: p.bt, unit_styles: p.us, amenities: p.am,
        special: p.spc, photos: p.ph.length, year_built: p.yb, warnings: w, internal: { send_percent: p.sp, escort_percent: p.es, bonus: p.bo, notes: p.nt, website: p.url } })) };
    },
    async create_client_list(a, req) {
      if (a.property_ids[0] === "POPULAR_AREAS") { // same as create_area_list, for clients that still hold the older tool list
        const { property_ids, ...rest } = a, m = property_ids.slice(1).join(" ").match(/^MAX_RENT=(\d{3,5})$/);
        if (property_ids.length > 1 && !m) throw new Error('Use ["POPULAR_AREAS"] or ["POPULAR_AREAS", "MAX_RENT=1100"].');
        return RUN.create_area_list({ ...rest, ...(m ? { max_rent: +m[1] } : {}) }, req);
      }
      const known = new Set((await getData()).properties.map((p) => p.id)), missing = a.property_ids.filter((id) => !known.has(id));
      if (missing.length) throw new Error(`Not in the apartment database: ${missing.join(", ")}`);
      const r = createList(req, { ids: a.property_ids, client: a.client, clientEmail: a.email, clientPhone: a.phone, note: a.message, br: a.bedrooms ?? -1 }, { deal: a.pipedrive_deal_id, log: a.log, random: true });
      if (r.status !== 200) throw new Error(r.body.error);
      if (!r.body.short) throw new Error("The page couldn't be saved. Check that the Railway volume is attached.");
      return { url: r.body.url, link_name: r.body.short, apartments: r.body.count, expires_in_days: r.body.expiresDays };
    },
    async create_area_list(a, req) {
      const all = (await getData()).properties.filter((p) => !warnings(p).length), ids = [], groups = [], areas = [];
      for (const [title, subs] of POPULAR) {
        const got = pickArea(all.filter((p) => subs.includes(p.sm)), a.bedrooms, a.max_rent, a.per_area || 4);
        if (!got.length) continue;
        ids.push(...got.map((p) => p.id)); groups.push([title, got.length]);
        areas.push({ area: title, places: got.map((p) => ({ name: p.n, studio: p.p[0], br1: p.p[1], br2: p.p[2], br3: p.p[3], br4: p.p[4] })) });
      }
      if (ids.length < 3) throw new Error("Fewer than 3 places fit in the popular areas. Try a higher max_rent or leave out bedrooms.");
      const r = createList(req, { ids, client: a.client, clientEmail: a.email, clientPhone: a.phone, note: a.message, br: a.bedrooms ?? -1 }, { deal: a.pipedrive_deal_id, log: a.log, random: true, groups });
      if (r.status !== 200) throw new Error(r.body.error);
      if (!r.body.short) throw new Error("The page couldn't be saved. Check that the Railway volume is attached.");
      return { url: r.body.url, link_name: r.body.short, apartments: r.body.count, expires_in_days: r.body.expiresDays, areas };
    },
    async find_client_lists(a, req) { return { lists: findLists(req, a).slice(0, a.limit || 10) }; },
    async update_client_list(a, req) { const r = updateList(req, a); if (!r) throw new Error("No client list has that link name."); return r; },
  };
  function check(schema, a) { // enough of JSON Schema for the tools above
    if (!a || typeof a !== "object" || Array.isArray(a)) return "arguments must be an object";
    for (const k of schema.required || []) if (a[k] == null || a[k] === "") return `${k} is required`;
    for (const [k, v] of Object.entries(a)) {
      const s = Object.hasOwn(schema.properties, k) ? schema.properties[k] : null;
      if (!s) return `unknown argument: ${k}`;
      if (s.type === "array") { if (!Array.isArray(v) || v.length < (s.minItems || 0) || v.length > s.maxItems || !v.every((x) => typeof x === "string")) return `${k} must be a list of ${s.minItems || 0} to ${s.maxItems} strings`; }
      else if (s.type === "integer" ? !Number.isInteger(v) : s.type === "number" ? !Number.isFinite(v) : typeof v !== s.type) return `${k} must be a ${s.type}`;
      if (v < s.minimum || v > s.maximum || v <= s.exclusiveMinimum) return `${k} is out of range`;
      if (typeof v === "string" && v.length > 2000) return `${k} is too long`;
    }
    return "";
  }

  // --- MCP over HTTP (stateless) ---
  app.all("/mcp", async (req, res) => {
    noStore(res);
    const origin = req.headers.origin;
    if (origin && !["https://claude.ai", "https://claude.com", baseUrl(req)].includes(origin)) return res.status(403).json({ error: "Origin not allowed" });
    const [scheme, tok] = String(req.headers.authorization || "").split(" ");
    if (!/^bearer$/i.test(scheme) || !open("access", tok)) {
      return res.set("WWW-Authenticate", `Bearer resource_metadata="${baseUrl(req)}/.well-known/oauth-protected-resource/mcp"${tok ? ', error="invalid_token"' : ""}`).status(401).json({ error: "Sign in required" });
    }
    if (req.method !== "POST") return res.set("Allow", "POST").status(405).end();
    const m = req.body, err = (code, message, status = 200) => res.status(status).json({ jsonrpc: "2.0", id: m?.id ?? null, error: { code, message } });
    if (!m || Array.isArray(m) || m.jsonrpc !== "2.0") return err(-32600, "Invalid request", 400);
    if (m.id === undefined || typeof m.method !== "string") return res.status(202).end(); // notifications and responses
    const ok = (result) => res.json({ jsonrpc: "2.0", id: m.id, result });
    if (m.method === "initialize") return ok({ protocolVersion: VERSIONS.includes(m.params?.protocolVersion) ? m.params.protocolVersion : VERSIONS[1], capabilities: { tools: {} }, serverInfo: { name: "high-risers-apartments", title: `${brand} Apartments`, version: "1.0.0" },
      instructions: "Houston apartments only. To make a client list: list_areas, search_apartments, create_client_list. When the area, bedrooms or budget is unknown: create_area_list. Commission, notes and warnings are internal; never tell a client. This server sends no texts or emails." });
    if (m.method === "ping") return ok({});
    if (m.method === "tools/list") return ok({ tools: TOOLS });
    if (m.method !== "tools/call") return err(-32601, "Method not found");
    const tool = TOOLS.find((t) => t.name === m.params?.name), args = m.params?.arguments ?? {};
    if (!tool) return err(-32602, "Unknown tool");
    const bad = check(tool.inputSchema, args);
    if (bad) return ok({ isError: true, content: [{ type: "text", text: bad }] });
    try {
      const out = await RUN[tool.name](args, req);
      ok({ content: [{ type: "text", text: JSON.stringify(out) }] });
    } catch (e) {
      console.error(`MCP ${tool.name}:`, e.message);
      ok({ isError: true, content: [{ type: "text", text: /^Airtable/.test(e.message) ? "The apartment database couldn't be read. Try again in a minute." : e.message }] });
    }
  });
};
