// dns-dashboard: a private NextDNS-style analytics page for this account's Cloudflare Gateway DNS.
//
// Routes (every one needs a valid Cloudflare Access login, see verifyAccess):
//   /             the page (index.html)
//   /app.js       its script;  /d3.js  the d3 library (downloaded and checked by deploy.sh)
//   /api/data     ?days=1|7|14: every number on the page, from one GraphQL Analytics query
//   /icon/<site>  a site's favicon, fetched from DuckDuckGo's icon service by this Worker
//
// Settings (Worker variables, set by dashboard/deploy.sh):
//   ACCOUNT_ID     the Cloudflare account to read
//   ACCESS_TEAM    the Access team domain, e.g. myteam.cloudflareaccess.com
//   ACCESS_AUD     the Access application's audience (AUD) tag
//   CF_API_TOKEN   secret: an API token with Account → Account Analytics → Read
// Without ACCESS_TEAM and ACCESS_AUD the Worker serves nothing but a setup notice: the page
// shows which sites your devices visit, so it must never be public.
//
// Deployed by .github/workflows/dashboard.yml when a file in dashboard/ changes on main.

import PAGE from "./index.html";
import APP from "./app.js.txt";
import D3 from "./d3.js.txt";

const GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";
const ICONS = "https://icons.duckduckgo.com/ip3/";
const RANGES = [1, 7, 14];          // days; the logs are kept for 31 days, and each range is compared with the one before it
const DATA_TTL = 5 * 60 * 1000;     // reuse an answer for 5 minutes (the Cache API does nothing on workers.dev)
const CERTS_TTL = 60 * 60 * 1000;   // Access signing keys, refetched hourly or when a new key id appears
const ICON_TTL = 7 * 24 * 3600;     // seconds a browser keeps an icon
const ICON_MAX = 64 * 1024;         // bytes; bigger answers are refused
const MEMO_MAX = 400;               // icons kept in memory

const memo = { data: new Map(), icons: new Map(), certs: null };

const SECURITY = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function reply(body, status, type, extra = {}) {
  return new Response(body, { status, headers: { "Content-Type": type, ...SECURITY, ...extra } });
}
const text = (body, status = 200) => reply(body, status, "text/plain; charset=utf-8", { "Cache-Control": "no-store" });
const json = (obj, status = 200, cache = "no-store") => reply(JSON.stringify(obj), status, "application/json; charset=utf-8", { "Cache-Control": cache });

export default {
  async fetch(request, env) {
    if (request.method !== "GET" && request.method !== "HEAD") return text("Method not allowed", 405);
    const url = new URL(request.url);

    const denied = await verifyAccess(request, env);
    if (denied) return denied;

    if (url.pathname === "/") return reply(PAGE, 200, "text/html; charset=utf-8", { "Cache-Control": "no-store", "Content-Security-Policy": PAGE_CSP });
    if (url.pathname === "/app.js") return reply(APP, 200, "text/javascript; charset=utf-8", { "Cache-Control": "no-cache" });
    if (url.pathname === "/d3.js") return reply(D3, 200, "text/javascript; charset=utf-8", { "Cache-Control": "private, max-age=86400" });
    if (url.pathname === "/api/data") return apiData(url, env);
    if (url.pathname.startsWith("/icon/")) return icon(url.pathname.slice(6));
    return text("Not found", 404);
  },
};

// ---------------------------------------------------------------- Cloudflare Access

function b64url(s) {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function accessKeys(team, kid) {
  const now = Date.now();
  if (!memo.certs || memo.certs.team !== team || now - memo.certs.at > CERTS_TTL || (kid && !memo.certs.keys.some((k) => k.kid === kid))) {
    const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
    if (!res.ok) throw new Error(`Access certs: HTTP ${res.status}`);
    const body = await res.json();
    memo.certs = { team, at: now, keys: Array.isArray(body.keys) ? body.keys : [] };
  }
  return memo.certs.keys;
}

// Returns null when the request carries a valid Access token for this application, else a response.
// Access checks the login before a request reaches the Worker; this check makes sure nothing that
// skips Access (such as a preview URL) gets in.
async function verifyAccess(request, env) {
  const team = String(env.ACCESS_TEAM || "").replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const aud = String(env.ACCESS_AUD || "").trim();
  if (!team || !aud) {
    return text("This dashboard isn't set up yet: turn on Cloudflare Access for it and set ACCESS_TEAM and ACCESS_AUD (see the README, \"DNS dashboard\").", 503);
  }
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return text("Sign in through Cloudflare Access to see this page.", 403);
  try {
    const [h, p, s] = token.split(".");
    if (!h || !p || !s) throw new Error("malformed token");
    const header = JSON.parse(new TextDecoder().decode(b64url(h)));
    const claims = JSON.parse(new TextDecoder().decode(b64url(p)));
    if (header.alg !== "RS256") throw new Error("unexpected algorithm");
    const jwk = (await accessKeys(team, header.kid)).find((k) => k.kid === header.kid);
    if (!jwk) throw new Error("unknown signing key");
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64url(s), new TextEncoder().encode(`${h}.${p}`));
    if (!ok) throw new Error("bad signature");
    const now = Date.now() / 1000;
    const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!auds.includes(aud)) throw new Error("wrong audience");
    if (claims.iss !== `https://${team}`) throw new Error("wrong issuer");
    if (typeof claims.exp !== "number" || claims.exp < now - 30) throw new Error("expired");
    if (typeof claims.nbf === "number" && claims.nbf > now + 30) throw new Error("not valid yet");
    return null;
  } catch (e) {
    return text(`Access denied: ${e.message}.`, 403);
  }
}

// ---------------------------------------------------------------- data

async function apiData(url, env) {
  const days = Number(url.searchParams.get("days") || 7);
  if (!RANGES.includes(days)) return json({ error: `days must be one of ${RANGES.join(", ")}` }, 400);
  if (!env.CF_API_TOKEN || !env.ACCOUNT_ID) {
    return json({ error: "The Worker has no CF_API_TOKEN or ACCOUNT_ID yet (see the README, \"DNS dashboard\")." }, 503);
  }
  const hit = memo.data.get(days);
  if (hit && Date.now() - hit.at < DATA_TTL) return json(hit.body, 200, "private, max-age=60");
  try {
    const body = await loadData(env, days);
    memo.data.set(days, { at: Date.now(), body });
    return json(body, 200, "private, max-age=60");
  } catch (e) {
    return json({ error: e.message }, 502);
  }
}

const twoPart = /\.(co|com|net|org|gov|ac|edu|gen|firm|ind|nic|res)\.[a-z]{2}$/;
function rootDomain(name) {
  const n = String(name).toLowerCase().replace(/\.$/, "");
  return n.split(".").slice(twoPart.test(n) ? -3 : -2).join(".");
}

// Domains each company owns. Anything else counts as Others.
const OWNERS = {
  Google: ["google.com", "google.co.in", "googleapis.com", "gstatic.com", "youtube.com", "ytimg.com", "googlevideo.com", "doubleclick.net", "googlesyndication.com", "googleadservices.com", "google-analytics.com", "googletagmanager.com", "googleusercontent.com", "android.com", "gvt1.com", "gvt2.com", "gvt3.com", "app-measurement.com", "firebaseio.com", "crashlytics.com", "ggpht.com", "1e100.net", "withgoogle.com", "googlezip.net", "gmail.com", "youtube-nocookie.com", "firebase.com", "goo.gl", "blogger.com", "admob.com"],
  Apple: ["apple.com", "icloud.com", "mzstatic.com", "apple-dns.net", "aaplimg.com", "cdn-apple.com", "itunes.com", "apple-cloudkit.com", "icloud-content.com"],
  Meta: ["facebook.com", "facebook.net", "fbcdn.net", "fb.com", "instagram.com", "cdninstagram.com", "whatsapp.net", "whatsapp.com", "messenger.com", "threads.net", "fbsbx.com", "meta.com", "oculus.com"],
  Amazon: ["amazon.com", "amazon.in", "amazonaws.com", "media-amazon.com", "ssl-images-amazon.com", "amazonvideo.com", "primevideo.com", "aiv-cdn.net", "aiv-delivery.net", "a2z.com", "cloudfront.net", "amazon-adsystem.com", "amazontrust.com", "alexa.com", "audible.com"],
  Microsoft: ["microsoft.com", "msn.com", "live.com", "live.net", "windows.com", "windows.net", "windowsupdate.com", "office.com", "office.net", "office365.com", "bing.com", "msftconnecttest.com", "msftncsi.com", "skype.com", "azure.com", "azureedge.net", "azurefd.net", "outlook.com", "sharepoint.com", "xboxlive.com", "linkedin.com", "licdn.com", "msedge.net", "microsoftonline.com", "onedrive.com", "trafficmanager.net", "msauth.net", "msftauth.net", "visualstudio.com", "github.com", "githubusercontent.com", "clarity.ms", "s-microsoft.com", "akadns.net"],
};
const OWNER_OF = new Map(Object.entries(OWNERS).flatMap(([company, roots]) => roots.map((r) => [r, company])));

const QUERY = `query($a: String!, $s: Time!, $e: Time!, $ps: Time!) { viewer { accounts(filter: { accountTag: $a }) {
  now: gatewayResolverQueriesAdaptiveGroups(limit: 20, filter: { datetime_geq: $s, datetime_leq: $e }) { count dimensions { resolverDecision } }
  before: gatewayResolverQueriesAdaptiveGroups(limit: 20, filter: { datetime_geq: $ps, datetime_lt: $s }) { count dimensions { resolverDecision } }
  hourly: gatewayResolverQueriesAdaptiveGroups(limit: 10000, filter: { datetime_geq: $s, datetime_leq: $e }, orderBy: [datetimeHour_ASC]) { count dimensions { datetimeHour resolverDecision } }
  allowed: gatewayResolverQueriesAdaptiveGroups(limit: 25, filter: { datetime_geq: $s, datetime_leq: $e, resolverDecision_in: [5, 10] }, orderBy: [count_DESC]) { count dimensions { queryName } }
  blocked: gatewayResolverQueriesAdaptiveGroups(limit: 25, filter: { datetime_geq: $s, datetime_leq: $e, resolverDecision: 9 }, orderBy: [count_DESC]) { count dimensions { queryName } }
  names: gatewayResolverQueriesAdaptiveGroups(limit: 10000, filter: { datetime_geq: $s, datetime_leq: $e }, orderBy: [count_DESC]) { count dimensions { queryName resolverDecision } }
  rules: gatewayResolverQueriesAdaptiveGroups(limit: 50, filter: { datetime_geq: $s, datetime_leq: $e, resolverDecision_in: [9, 10] }, orderBy: [count_DESC]) { count dimensions { policyName resolverDecision } }
  locations: gatewayResolverQueriesAdaptiveGroups(limit: 200, filter: { datetime_geq: $s, datetime_leq: $e }) { count dimensions { locationName dohSubdomain dotSubdomain resolverDecision } }
  countries: gatewayResolverQueriesAdaptiveGroups(limit: 25, filter: { datetime_geq: $s, datetime_leq: $e }, orderBy: [count_DESC]) { count dimensions { srcIpCountry } }
} } }`;

const pct = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);
const sum = (rows) => rows.reduce((n, r) => n + r.count, 0);

async function loadData(env, days, now = Date.now()) {
  const end = new Date(now);
  const start = new Date(now - days * 864e5);
  const prevStart = new Date(now - 2 * days * 864e5);
  const res = await fetch(GRAPHQL, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: QUERY, variables: { a: env.ACCOUNT_ID, s: start.toISOString(), e: end.toISOString(), ps: prevStart.toISOString() } }),
  });
  let body;
  try { body = await res.json(); } catch { throw new Error(`Cloudflare GraphQL: HTTP ${res.status}`); }
  if (body.errors && body.errors.length) throw new Error(`Cloudflare GraphQL: ${body.errors.map((e) => e.message).join("; ")}`);
  if (!res.ok) throw new Error(`Cloudflare GraphQL: HTTP ${res.status}`);
  const g = body.data && body.data.viewer && body.data.viewer.accounts && body.data.viewer.accounts[0];
  if (!g) throw new Error("Cloudflare GraphQL: no data for this account (check ACCOUNT_ID and the token's access)");

  const decided = (rows, code) => sum(rows.filter((r) => r.dimensions.resolverDecision === code));
  const total = sum(g.now), blocked = decided(g.now, 9);
  const prevTotal = sum(g.before), prevBlocked = decided(g.before, 9);
  const summary = {
    queries: total, blocked, allowed: total - blocked, allowed_by_rule: decided(g.now, 10),
    blocked_pct: pct(blocked, total),
    prev_queries: prevTotal, prev_blocked: prevBlocked,
    prev_blocked_pct: prevTotal ? pct(prevBlocked, prevTotal) : null,
    queries_change_pct: prevTotal ? pct(total - prevTotal, prevTotal) : null,
  };

  // Hourly for a day; 3-hour or 6-hour steps for longer ranges, so lines stay readable
  const step = days <= 1 ? 1 : days <= 7 ? 3 : 6;
  const bucket = (ms) => Math.floor(ms / 36e5 / step) * step;
  const slots = new Map();
  for (let h = bucket(start.getTime()); h <= bucket(now); h += step) slots.set(h, { time: new Date(h * 36e5).toISOString(), allowed: 0, blocked: 0 });
  for (const r of g.hourly) {
    const slot = slots.get(bucket(Date.parse(r.dimensions.datetimeHour)));
    if (slot) slot[r.dimensions.resolverDecision === 9 ? "blocked" : "allowed"] += r.count;
  }
  const timeline = [...slots.values()].map((s) => ({ ...s, blocked_pct: s.allowed + s.blocked ? pct(s.blocked, s.allowed + s.blocked) : null }));

  const roots = new Map();
  const companies = { Google: 0, Apple: 0, Meta: 0, Amazon: 0, Microsoft: 0, Others: 0 };
  for (const r of g.names) {
    const root = rootDomain(r.dimensions.queryName);
    const row = roots.get(root) || { root, queries: 0, blocked: 0 };
    row.queries += r.count;
    if (r.dimensions.resolverDecision === 9) row.blocked += r.count;
    roots.set(root, row);
    companies[OWNER_OF.get(root) || "Others"] += r.count;
  }
  const namesTotal = sum(g.names);

  const devices = new Map();
  const protocols = { "DNS-over-HTTPS": 0, "DNS-over-TLS": 0, "Plain DNS": 0 };
  for (const r of g.locations) {
    const d = r.dimensions;
    const proto = d.dohSubdomain ? "DNS-over-HTTPS" : d.dotSubdomain ? "DNS-over-TLS" : "Plain DNS";
    protocols[proto] += r.count;
    const name = d.locationName || "(no location)";
    const row = devices.get(name) || { device: name, protocols: [], queries: 0, blocked: 0 };
    if (!row.protocols.includes(proto)) row.protocols.push(proto);
    row.queries += r.count;
    if (d.resolverDecision === 9) row.blocked += r.count;
    devices.set(name, row);
  }
  const protoTotal = Object.values(protocols).reduce((a, b) => a + b, 0);
  const countryTotal = sum(g.countries);

  return {
    generated_at: end.toISOString(),
    days,
    step_hours: step,
    summary,
    encrypted_pct: protoTotal ? pct(protoTotal - protocols["Plain DNS"], protoTotal) : null,
    timeline,
    top_allowed: g.allowed.map((r) => ({ domain: r.dimensions.queryName, queries: r.count })),
    top_blocked: g.blocked.map((r) => ({ domain: r.dimensions.queryName, queries: r.count })),
    root_domains: [...roots.values()].sort((a, b) => b.queries - a.queries).slice(0, 25),
    gafam: Object.entries(companies).map(([company, queries]) => ({ company, queries, share_pct: pct(queries, namesTotal) })),
    reasons: g.rules.map((r) => ({ rule: r.dimensions.policyName || "(unnamed rule)", action: r.dimensions.resolverDecision === 9 ? "Blocked" : "Allowed", queries: r.count })),
    devices: [...devices.values()].sort((a, b) => b.queries - a.queries)
      .map((d) => ({ device: d.device, protocol: d.protocols.join(", "), queries: d.queries, blocked: d.blocked, blocked_pct: pct(d.blocked, d.queries) })),
    protocols: Object.entries(protocols).map(([protocol, queries]) => ({ protocol, encrypted: protocol !== "Plain DNS", queries, share_pct: pct(queries, protoTotal) })),
    countries: g.countries.map((r) => ({ country: r.dimensions.srcIpCountry || "??", queries: r.count, share_pct: pct(r.count, countryTotal) })),
  };
}

// ---------------------------------------------------------------- favicons

const SITE = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const IMAGE = /^image\/(png|x-icon|vnd\.microsoft\.icon|gif|jpeg|webp)$/;

// Icons go through this Worker, so DuckDuckGo sees the site names but never your address.
// SVG is refused: opened directly, it could run script on this page's address.
async function icon(raw) {
  let site;
  try { site = decodeURIComponent(raw).toLowerCase(); } catch { site = ""; }
  if (!SITE.test(site)) return text("Not a site name", 400);
  const none = () => reply(null, 404, "text/plain", { "Cache-Control": "private, max-age=86400" });
  const known = memo.icons.get(site);
  if (known === null) return none();
  if (known) return reply(known.body, 200, known.type, { "Cache-Control": `private, max-age=${ICON_TTL}`, "Content-Security-Policy": "default-src 'none'; sandbox" });

  let found = null;
  try {
    const res = await fetch(ICONS + site + ".ico", { cf: { cacheTtl: ICON_TTL, cacheEverything: true }, redirect: "follow" });
    if (res.status >= 500) return reply(null, 502, "text/plain", { "Cache-Control": "no-store" });  // not remembered: try again later
    const type = (res.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    if (res.ok && IMAGE.test(type)) {
      const body = await res.arrayBuffer();
      if (body.byteLength > 0 && body.byteLength <= ICON_MAX) found = { body, type };
    }
  } catch {
    return reply(null, 502, "text/plain", { "Cache-Control": "no-store" });
  }
  if (memo.icons.size >= MEMO_MAX) memo.icons.delete(memo.icons.keys().next().value);
  memo.icons.set(site, found);
  return found ? icon(raw) : none();
}
