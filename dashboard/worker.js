// dns-dashboard: a private NextDNS-style analytics page for this account's Cloudflare Gateway DNS.
//
// Routes (every one needs a valid Cloudflare Access login, see verifyAccess):
//   /             the page (index.html)
//   /app.js       its script;  /d3.js  the d3 library (downloaded and checked by deploy.sh)
//   /boot.js      applies the saved theme before the page paints
//   /geo.js       the world map's dots and where each country sits (made by make-geo.mjs)
//   /flags.woff2  a font of country flags, for systems that have none (downloaded and checked by deploy.sh)
//   /api/data     ?days=1|7|14|30: every number on the page, from one GraphQL Analytics query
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
import GEO from "./geo.js.txt";
import FLAGS from "./flags.woff2";

const GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";
const ICONS = "https://icons.duckduckgo.com/ip3/";
const RANGES = [1, 7, 14, 30];      // days; the logs are kept for 31 days
const COMPARE_MAX = 14;             // longest range that still has a whole earlier period to compare with
const RECENT_MIN = 60;              // minutes shown in the "last hour" strip, in 5-minute steps
const DATA_TTL = 5 * 60 * 1000;     // reuse an answer for 5 minutes (the Cache API does nothing on workers.dev)
const CERTS_TTL = 60 * 60 * 1000;   // Access signing keys, refetched hourly or when a new key id appears
const ICON_TTL = 7 * 24 * 3600;     // seconds a browser keeps an icon
const ICON_MAX = 64 * 1024;         // bytes; bigger answers are refused
const MEMO_MAX = 400;               // icons kept in memory
const ROUTES_MAX = 40;              // most country-to-country routes sent to the map
const NAMES_MAX = 10000;            // most distinct names read in one go; past it, per-site numbers are a lower bound

const memo = { data: new Map(), icons: new Map(), certs: null };

const SECURITY = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};
const PAGE_CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function reply(body, status, type, extra = {}) {
  return new Response(body, { status, headers: { "Content-Type": type, ...SECURITY, ...extra } });
}
const text = (body, status = 200) => reply(body, status, "text/plain; charset=utf-8", { "Cache-Control": "no-store" });
const json = (obj, status = 200, cache = "no-store") => reply(JSON.stringify(obj), status, "application/json; charset=utf-8", { "Cache-Control": cache });

// Runs in <head>: sets the saved theme before the first paint (the CSP allows no inline script).
const BOOT = `try{var d=document.documentElement,t=localStorage.getItem("dns-theme"),a=localStorage.getItem("dns-aurora");if(t==="light"||t==="dark")d.dataset.theme=t;if(/^(aurora|sunset|ocean|forest)$/.test(a||""))d.dataset.aurora=a}catch(e){}`;

export default {
  async fetch(request, env) {
    if (request.method !== "GET" && request.method !== "HEAD") return text("Method not allowed", 405);
    const url = new URL(request.url);

    const denied = await verifyAccess(request, env);
    if (denied) return denied;

    if (url.pathname === "/") return reply(PAGE, 200, "text/html; charset=utf-8", { "Cache-Control": "no-store", "Content-Security-Policy": PAGE_CSP });
    if (url.pathname === "/app.js") return reply(APP, 200, "text/javascript; charset=utf-8", { "Cache-Control": "no-cache" });
    if (url.pathname === "/boot.js") return reply(BOOT, 200, "text/javascript; charset=utf-8", { "Cache-Control": "no-cache" });
    if (url.pathname === "/geo.js") return reply(GEO, 200, "text/javascript; charset=utf-8", { "Cache-Control": "no-cache" });
    if (url.pathname === "/flags.woff2") return reply(FLAGS, 200, "font/woff2", { "Cache-Control": "private, max-age=604800" });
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

// What each well-known site is for. A site that isn't listed counts as Other.
const CATEGORIES = {
  "Social": "facebook.com fbcdn.net fb.com fbsbx.com instagram.com cdninstagram.com threads.net twitter.com x.com twimg.com t.co linkedin.com licdn.com reddit.com redd.it redditmedia.com redditstatic.com snapchat.com sc-cdn.net snap.com pinterest.com pinimg.com tiktok.com tiktokcdn.com tiktokv.com quora.com tumblr.com sharechat.com",
  "Messaging": "whatsapp.net whatsapp.com messenger.com telegram.org t.me signal.org discord.com discordapp.com discord.gg discord.media slack.com slack-edge.com zoom.us skype.com truecaller.com",
  "Video & music": "youtube.com ytimg.com googlevideo.com youtu.be youtube-nocookie.com netflix.com nflxvideo.net nflximg.net nflxso.net nflxext.com primevideo.com amazonvideo.com aiv-cdn.net aiv-delivery.net hotstar.com jiocinema.com spotify.com scdn.co spotifycdn.com twitch.tv ttvnw.net jiosaavn.com saavncdn.com gaana.com sonyliv.com zee5.com disneyplus.com vimeo.com soundcloud.com plex.tv plex.direct airtel.tv",
  "Shopping & food": "amazon.in amazon.com media-amazon.com ssl-images-amazon.com flipkart.com flixcart.com myntra.com ajio.com meesho.com ebay.com aliexpress.com swiggy.com zomato.com bigbasket.com blinkit.com zeptonow.com nykaa.com ikea.com flipkart.net grofers.com",
  "Search & AI": "google.com google.co.in bing.com duckduckgo.com openai.com chatgpt.com oaistatic.com anthropic.com claude.ai perplexity.ai brave.com yahoo.com yimg.com",
  "Mail & work": "gmail.com outlook.com office.com office365.com office.net live.com microsoftonline.com sharepoint.com onedrive.com notion.so dropbox.com dropboxapi.com atlassian.com atlassian.net zoho.com zoho.in proton.me icloud.com icloud-content.com apple-cloudkit.com msauth.net msftauth.net me.com bitwarden.com bitwarden.net",
  "Developer & cloud": "github.com githubusercontent.com githubassets.com gitlab.com npmjs.org npmjs.com cloudflare.com cloudflare-dns.com cloudflareinsights.com workers.dev amazonaws.com cloudfront.net azure.com azureedge.net azurefd.net akamai.net akamaiedge.net akamaihd.net akadns.net edgekey.net edgesuite.net fastly.net jsdelivr.net googleapis.com gstatic.com googleusercontent.com ggpht.com firebaseio.com docker.com docker.io pypi.org stackoverflow.com trafficmanager.net 1e100.net aliyuncs.com myqcloud.com a2z.com scene7.com",
  "Ads & tracking": "doubleclick.net googlesyndication.com googleadservices.com google-analytics.com googletagmanager.com googletagservices.com app-measurement.com crashlytics.com amazon-adsystem.com adnxs.com criteo.com criteo.net taboola.com outbrain.com scorecardresearch.com appsflyer.com appsflyersdk.com adjust.com branch.io mixpanel.com segment.io segment.com hotjar.com clarity.ms moatads.com rubiconproject.com pubmatic.com openx.net facebook.net applovin.com inmobi.com chartboost.com vungle.com unity3d.com mopub.com demdex.net omtrdc.net newrelic.com nr-data.net sentry.io bugsnag.com onesignal.com clevertap-prod.com moengage.com heytapmobile.com heytapdl.com admob.com adsrvr.org amplitude.com braze.com singular.net smaato.net app-analytics-services.com contentsquare.net kargo.com oath.com",
  "System & updates": "apple.com mzstatic.com apple-dns.net aaplimg.com cdn-apple.com android.com gvt1.com gvt2.com gvt3.com windowsupdate.com msftconnecttest.com msftncsi.com windows.com windows.net microsoft.com msedge.net s-microsoft.com ntp.org samsung.com samsungcloud.com mi.com xiaomi.com miui.com oppomobile.com coloros.com realme.com oneplus.com ubuntu.com mozilla.org mozilla.com firefox.com digicert.com lencr.org pki.goog amazontrust.com allawnos.com mediatek.com samsung-sm-ds.com vivaldi.com",
  "Finance": "paytm.com phonepe.com razorpay.com hdfcbank.com icicibank.com sbi.co.in onlinesbi.sbi axisbank.com kotak.com zerodha.com kite.trade groww.in upstox.com nseindia.com bseindia.com paypal.com fyers.in tradingview.com moneycontrol.com npci.org.in cred.club stripe.com",
  "News & reading": "wikipedia.org wikimedia.org medium.com nytimes.com timesofindia.com indiatimes.com ndtv.com bbc.com bbc.co.uk theguardian.com thehindu.com hindustantimes.com ycombinator.com substack.com weather.com",
  "Gaming": "steampowered.com steamcommunity.com steamstatic.com epicgames.com playstation.com playstation.net xboxlive.com xbox.com riotgames.com roblox.com rbxcdn.com supercell.com ea.com",
};
const CATEGORY_OF = new Map(Object.entries(CATEGORIES).flatMap(([category, roots]) => roots.split(" ").map((r) => [r, category])));

// Gateway names the apps a query matched, e.g. ["Google Drive","Google"]. Count it once, for the
// most specific one: a name that another name in the list starts with (Google) is the general one.
function appOf(raw) {
  let list;
  try { list = JSON.parse(raw || "[]"); } catch { list = []; }
  if (!Array.isArray(list)) return "";
  list = list.map(String).filter(Boolean);
  const specific = list.filter((n) => !list.some((o) => o !== n && o.startsWith(n + " ")));
  return specific[0] || list[0] || "";
}

const GROUPS = "gatewayResolverQueriesAdaptiveGroups";
const WINDOW = "datetime_geq: $s, datetime_leq: $e";
// One request for everything. The earlier period is left out when the logs don't reach that far back.
const query = (compare) => `query($a: String!, $s: Time!, $e: Time!, $ps: Time!, $r: Time!) { viewer { accounts(filter: { accountTag: $a }) {
  now: ${GROUPS}(limit: 20, filter: { ${WINDOW} }) { count dimensions { resolverDecision } }
  ${compare ? `before: ${GROUPS}(limit: 20, filter: { datetime_geq: $ps, datetime_lt: $s }) { count dimensions { resolverDecision } }` : ""}
  hourly: ${GROUPS}(limit: 10000, filter: { ${WINDOW} }, orderBy: [datetimeHour_ASC]) { count dimensions { datetimeHour resolverDecision } }
  allowed: ${GROUPS}(limit: 25, filter: { ${WINDOW}, resolverDecision_in: [5, 10] }, orderBy: [count_DESC]) { count dimensions { queryName } }
  blocked: ${GROUPS}(limit: 25, filter: { ${WINDOW}, resolverDecision: 9 }, orderBy: [count_DESC]) { count dimensions { queryName } }
  names: ${GROUPS}(limit: ${NAMES_MAX}, filter: { ${WINDOW} }, orderBy: [count_DESC]) { count dimensions { queryName resolverDecision } }
  rules: ${GROUPS}(limit: 50, filter: { ${WINDOW}, resolverDecision_in: [9, 10] }, orderBy: [count_DESC]) { count dimensions { policyName resolverDecision } }
  locations: ${GROUPS}(limit: 200, filter: { ${WINDOW} }) { count dimensions { locationName dohSubdomain dotSubdomain resolverDecision } }
  countries: ${GROUPS}(limit: 25, filter: { ${WINDOW} }, orderBy: [count_DESC]) { count dimensions { srcIpCountry } }
  apps: ${GROUPS}(limit: 500, filter: { ${WINDOW} }, orderBy: [count_DESC]) { count dimensions { matchedApplicationName resolverDecision } }
  hosts: ${GROUPS}(limit: 2000, filter: { ${WINDOW} }, orderBy: [count_DESC]) { count dimensions { srcIpCountry resolvedIpCountries resolverDecision } }
  recent: ${GROUPS}(limit: 200, filter: { datetime_geq: $r, datetime_leq: $e }, orderBy: [datetimeFiveMinutes_ASC]) { count dimensions { datetimeFiveMinutes resolverDecision } }
  recentBlocked: ${GROUPS}(limit: 8, filter: { datetime_geq: $r, datetime_leq: $e, resolverDecision: 9 }, orderBy: [count_DESC]) { count dimensions { queryName } }
} } }`;

const pct = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);
const sum = (rows) => rows.reduce((n, r) => n + r.count, 0);

async function loadData(env, days, now = Date.now()) {
  const end = new Date(now);
  const start = new Date(now - days * 864e5);
  const compare = days <= COMPARE_MAX;
  const prevStart = new Date(now - 2 * days * 864e5);
  const recentStart = new Date(Math.floor((now - RECENT_MIN * 6e4) / 3e5) * 3e5);
  const res = await fetch(GRAPHQL, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: query(compare), variables: { a: env.ACCOUNT_ID, s: start.toISOString(), e: end.toISOString(), ps: prevStart.toISOString(), r: recentStart.toISOString() } }),
  });
  let body;
  try { body = await res.json(); } catch { throw new Error(`Cloudflare GraphQL: HTTP ${res.status}`); }
  if (body.errors && body.errors.length) throw new Error(`Cloudflare GraphQL: ${body.errors.map((e) => e.message).join("; ")}`);
  if (!res.ok) throw new Error(`Cloudflare GraphQL: HTTP ${res.status}`);
  const g = body.data && body.data.viewer && body.data.viewer.accounts && body.data.viewer.accounts[0];
  if (!g) throw new Error("Cloudflare GraphQL: no data for this account (check ACCOUNT_ID and the token's access)");

  const decided = (rows, code) => sum(rows.filter((r) => r.dimensions.resolverDecision === code));
  const total = sum(g.now), blocked = decided(g.now, 9);
  const before = g.before || [];
  const prevTotal = sum(before), prevBlocked = decided(before, 9);
  const summary = {
    queries: total, blocked, allowed: total - blocked, allowed_by_rule: decided(g.now, 10),
    blocked_pct: pct(blocked, total),
    prev_queries: prevTotal, prev_blocked: prevBlocked,
    prev_blocked_pct: prevTotal ? pct(prevBlocked, prevTotal) : null,
    queries_change_pct: prevTotal ? pct(total - prevTotal, prevTotal) : null,
  };

  // Hourly for a day; 3-hour or 6-hour steps for longer ranges, so lines stay readable
  const step = days <= 1 ? 1 : days <= 7 ? 3 : days <= 14 ? 6 : 12;
  const bucket = (ms) => Math.floor(ms / 36e5 / step) * step;
  const slots = new Map();
  for (let h = bucket(start.getTime()); h <= bucket(now); h += step) slots.set(h, { time: new Date(h * 36e5).toISOString(), allowed: 0, blocked: 0 });
  for (const r of g.hourly) {
    const slot = slots.get(bucket(Date.parse(r.dimensions.datetimeHour)));
    if (slot) slot[r.dimensions.resolverDecision === 9 ? "blocked" : "allowed"] += r.count;
  }
  // Every hour as [hours since 1970, allowed, blocked]; the page turns these into its
  // time-of-day views in the reader's own time zone.
  const hours = new Map();
  for (let h = Math.floor(start.getTime() / 36e5); h <= Math.floor(now / 36e5); h++) hours.set(h, [h, 0, 0]);
  for (const r of g.hourly) {
    const hour = hours.get(Math.floor(Date.parse(r.dimensions.datetimeHour) / 36e5));
    if (hour) hour[r.dimensions.resolverDecision === 9 ? 2 : 1] += r.count;
  }
  const timeline = [...slots.values()].map((s) => ({ ...s, blocked_pct: s.allowed + s.blocked ? pct(s.blocked, s.allowed + s.blocked) : null }));

  const roots = new Map();
  const companies = { Google: 0, Apple: 0, Meta: 0, Amazon: 0, Microsoft: 0, Others: 0 };
  const cats = new Map([...Object.keys(CATEGORIES), "Other"].map((c) => [c, { category: c, queries: 0, blocked: 0, sites: new Map() }]));
  for (const r of g.names) {
    const root = rootDomain(r.dimensions.queryName);
    const row = roots.get(root) || { root, queries: 0, blocked: 0 };
    row.queries += r.count;
    if (r.dimensions.resolverDecision === 9) row.blocked += r.count;
    roots.set(root, row);
    companies[OWNER_OF.get(root) || "Others"] += r.count;
    const cat = cats.get(CATEGORY_OF.get(root) || "Other");
    cat.queries += r.count;
    if (r.dimensions.resolverDecision === 9) cat.blocked += r.count;
    cat.sites.set(root, (cat.sites.get(root) || 0) + r.count);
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

  const apps = new Map();
  for (const r of g.apps || []) {
    const name = appOf(r.dimensions.matchedApplicationName);
    if (!name) continue;
    const row = apps.get(name) || { app: name, queries: 0, blocked: 0 };
    row.queries += r.count;
    if (r.dimensions.resolverDecision === 9) row.blocked += r.count;
    apps.set(name, row);
  }
  const appTotal = sum(g.apps || []);

  // Where the sites are hosted: the country of the first address in each answer. Queries with
  // no address in the answer (blocked ones, mostly) are left out. The same rows give the map
  // its routes, from the country a query came from to the country it was pointed at, and the
  // queries from each country that a rule blocked.
  const hosts = new Map(), routes = new Map(), stopped = new Map();
  for (const r of g.hosts || []) {
    const from = r.dimensions.srcIpCountry || "", cc = (r.dimensions.resolvedIpCountries || [])[0];
    if (cc) hosts.set(cc, (hosts.get(cc) || 0) + r.count);
    if (!from) continue;
    if (r.dimensions.resolverDecision === 9) stopped.set(from, (stopped.get(from) || 0) + r.count);
    else if (cc) routes.set(from + ">" + cc, (routes.get(from + ">" + cc) || 0) + r.count);
  }
  const hostTotal = [...hosts.values()].reduce((a, b) => a + b, 0);
  const routeTotal = [...routes.values()].reduce((a, b) => a + b, 0);

  const five = new Map();
  for (let t = recentStart.getTime(); t <= now; t += 3e5) five.set(t, { time: new Date(t).toISOString(), allowed: 0, blocked: 0 });
  for (const r of g.recent || []) {
    const slot = five.get(Date.parse(r.dimensions.datetimeFiveMinutes));
    if (slot) slot[r.dimensions.resolverDecision === 9 ? "blocked" : "allowed"] += r.count;
  }

  return {
    generated_at: end.toISOString(),
    days,
    step_hours: step,
    compared: compare,
    summary,
    unique: { names: new Set(g.names.map((r) => r.dimensions.queryName)).size, sites: roots.size, at_least: g.names.length >= NAMES_MAX },
    hourly: [...hours.values()],
    recent: {
      minutes: RECENT_MIN,
      buckets: [...five.values()],
      blocked: (g.recentBlocked || []).map((r) => ({ domain: r.dimensions.queryName, queries: r.count })),
    },
    categories: [...cats.values()].filter((c) => c.queries > 0).sort((a, b) => (a.category === "Other") - (b.category === "Other") || b.queries - a.queries)
      .map((c) => ({ category: c.category, queries: c.queries, blocked: c.blocked, share_pct: pct(c.queries, namesTotal),
        sites: [...c.sites].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([root]) => root) })),
    apps: [...apps.values()].sort((a, b) => b.queries - a.queries).slice(0, 15).map((a) => ({ ...a, share_pct: pct(a.queries, appTotal) })),
    hosted_in: [...hosts].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([country, queries]) => ({ country, queries, share_pct: pct(queries, hostTotal) })),
    routes: [...routes].sort((a, b) => b[1] - a[1]).slice(0, ROUTES_MAX).map(([key, queries]) => ({ from: key.split(">")[0], to: key.split(">")[1], queries, share_pct: pct(queries, routeTotal) })),
    stopped: [...stopped].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([country, queries]) => ({ country, queries })),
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
