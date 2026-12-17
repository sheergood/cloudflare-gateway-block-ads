// Tests for dashboard/worker.js with Cloudflare, Access and DuckDuckGo mocked. Run: node tests/test_dashboard.mjs
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const PAGE = read("dashboard/index.html");
const APP = read("dashboard/app.js");
const GEO = read("dashboard/geo.js");

// The Worker imports its page and scripts as text modules; Node can't, so inline them.
let src = read("dashboard/worker.js");
for (const [line, value] of [
  ['import PAGE from "./index.html";', PAGE],
  ['import APP from "./app.js.txt";', APP],
  ['import D3 from "./d3.js.txt";', "/* d3 */"],
  ['import GEO from "./geo.js.txt";', GEO],
]) {
  if (!src.includes(line)) throw new Error("worker.js no longer has: " + line);
  src = src.replace(line, () => `const ${line.split(" ")[1]} = ${JSON.stringify(value)};`);
}
// The flag font is a binary module (an ArrayBuffer in the Worker); four bytes stand in for it here.
const FONT_LINE = 'import FLAGS from "./flags.woff2";';
if (!src.includes(FONT_LINE)) throw new Error("worker.js no longer has: " + FONT_LINE);
src = src.replace(FONT_LINE, "const FLAGS = new Uint8Array([119, 79, 70, 50]).buffer;");
const tmp = mkdtempSync(join(tmpdir(), "dash-"));
writeFileSync(join(tmp, "worker.mjs"), src);
const worker = (await import(pathToFileURL(join(tmp, "worker.mjs")))).default;
rmSync(tmp, { recursive: true, force: true });

let failures = 0, passed = 0;
function check(name, cond, detail = "") {
  if (cond) { passed++; console.log("ok   " + name); }
  else { failures++; console.log("FAIL " + name + (detail ? "  -- " + detail : "")); }
}

// ------------------------------------------------------------------ Access tokens

const TEAM = "team.cloudflareaccess.com", AUD = "aud-123";
const ALG = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const good = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
const other = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", good.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
const b64 = (bytes) => Buffer.from(bytes).toString("base64url");
async function token(claims = {}, { key = good.privateKey, kid = "k1", alg = "RS256" } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64(JSON.stringify({ alg, kid, typ: "JWT" }));
  const p = b64(JSON.stringify({ aud: [AUD], iss: `https://${TEAM}`, exp: now + 600, iat: now, email: "me@example.com", ...claims }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64(sig)}`;
}

// ------------------------------------------------------------------ mocked services

const hourNow = Math.floor(Date.now() / 36e5) * 36e5;
const hr = (back) => new Date(hourNow - back * 36e5).toISOString().replace(".000Z", "Z");
const fiveNow = Math.floor(Date.now() / 3e5) * 3e5;
const five = (back) => new Date(fiveNow - back * 3e5).toISOString().replace(".000Z", "Z");
const row = (count, dimensions) => ({ count, dimensions });
const GQL = {
  now: [row(1000, { resolverDecision: 5 }), row(200, { resolverDecision: 9 }), row(50, { resolverDecision: 10 })],
  before: [row(2000, { resolverDecision: 5 }), row(100, { resolverDecision: 9 }), row(400, { resolverDecision: 10 })],
  hourly: [row(300, { datetimeHour: hr(1), resolverDecision: 5 }), row(100, { datetimeHour: hr(1), resolverDecision: 9 }), row(50, { datetimeHour: hr(30), resolverDecision: 10 }),
           row(7, { datetimeHour: hr(24 * 40), resolverDecision: 5 })],
  allowed: [row(400, { queryName: "ssl.gstatic.com" }), row(300, { queryName: "graph.facebook.com" })],
  blocked: [row(150, { queryName: "ads.example.net" }), row(50, { queryName: "googleads.g.doubleclick.net" })],
  names: [row(400, { queryName: "ssl.gstatic.com", resolverDecision: 5 }), row(300, { queryName: "graph.facebook.com", resolverDecision: 5 }),
          row(150, { queryName: "ads.example.net", resolverDecision: 9 }), row(50, { queryName: "googleads.g.doubleclick.net", resolverDecision: 9 }),
          row(250, { queryName: "www.amazon.co.in", resolverDecision: 5 }), row(100, { queryName: "x.unknown.org", resolverDecision: 10 })],
  rules: [row(200, { policyName: "Block ads", resolverDecision: 9 }), row(50, { policyName: "Whitelist", resolverDecision: 10 })],
  locations: [row(900, { locationName: "Smartphone", dohSubdomain: "", dotSubdomain: "abc", resolverDecision: 5 }), row(150, { locationName: "Smartphone", dohSubdomain: "", dotSubdomain: "abc", resolverDecision: 9 }),
              row(150, { locationName: "Workstation", dohSubdomain: "def", dotSubdomain: "", resolverDecision: 5 }), row(50, { locationName: "Workstation", dohSubdomain: "", dotSubdomain: "", resolverDecision: 9 })],
  countries: [row(1250, { srcIpCountry: "IN" })],
  apps: [row(600, { matchedApplicationName: "", resolverDecision: 5 }), row(300, { matchedApplicationName: '["Facebook"]', resolverDecision: 5 }),
         row(100, { matchedApplicationName: '["Facebook"]', resolverDecision: 9 }), row(150, { matchedApplicationName: '["Google Drive","Google"]', resolverDecision: 5 }),
         row(60, { matchedApplicationName: '["Gmail","Google"]', resolverDecision: 5 }), row(40, { matchedApplicationName: '["Facebook","Facebook Messenger"]', resolverDecision: 5 }),
         row(5, { matchedApplicationName: "not json", resolverDecision: 5 })],
  hosts: [row(500, { srcIpCountry: "IN", resolvedIpCountries: ["IN"], resolverDecision: 5 }), row(300, { srcIpCountry: "IN", resolvedIpCountries: ["US", "US", "IE"], resolverDecision: 5 }),
    row(200, { srcIpCountry: "IN", resolvedIpCountries: ["US"], resolverDecision: 10 }), row(250, { srcIpCountry: "IN", resolvedIpCountries: [], resolverDecision: 5 }),
    row(150, { srcIpCountry: "IN", resolvedIpCountries: [], resolverDecision: 9 }), row(20, { srcIpCountry: "GB", resolvedIpCountries: ["GB"], resolverDecision: 9 }),
    row(100, { srcIpCountry: "", resolvedIpCountries: ["DE"], resolverDecision: 5 })],
  recent: [row(30, { datetimeFiveMinutes: five(1), resolverDecision: 5 }), row(10, { datetimeFiveMinutes: five(1), resolverDecision: 9 }), row(20, { datetimeFiveMinutes: five(4), resolverDecision: 10 }),
           row(99, { datetimeFiveMinutes: five(40), resolverDecision: 5 })],
  recentBlocked: [row(10, { queryName: "ads.example.net" })],
};
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
let calls = [], gqlAnswer = () => ({ data: { viewer: { accounts: [GQL] } }, errors: null }), iconAnswer = () => new Response(PNG, { headers: { "Content-Type": "image/png" } });
let certFetches = 0;
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  calls.push({ url, init });
  if (url === `https://${TEAM}/cdn-cgi/access/certs`) { certFetches++; return Response.json({ keys: [jwk] }); }
  if (url === "https://api.cloudflare.com/client/v4/graphql") { const a = gqlAnswer(init); return a instanceof Response ? a : Response.json(a); }
  if (url.startsWith("https://icons.duckduckgo.com/ip3/")) return iconAnswer(url);
  throw new Error("unexpected fetch " + url);
};

const ENV = { ACCESS_TEAM: TEAM, ACCESS_AUD: AUD, ACCOUNT_ID: "acc-1", CF_API_TOKEN: "analytics-token" };
async function get(path, { env = ENV, jwt, method = "GET" } = {}) {
  const headers = {};
  if (jwt !== null) headers["Cf-Access-Jwt-Assertion"] = jwt ?? (await token());
  return worker.fetch(new Request("https://dns-dashboard.example.workers.dev" + path, { method, headers }), env);
}

// ------------------------------------------------------------------ Access

for (const [name, env] of [["no Access settings", { ...ENV, ACCESS_TEAM: "", ACCESS_AUD: "" }], ["no AUD", { ...ENV, ACCESS_AUD: undefined }]]) {
  const r = await get("/api/data", { env });
  check(`${name}: nothing is served (503)`, r.status === 503, String(r.status));
}
check("no Access token: 403", (await get("/", { jwt: null })).status === 403);
check("garbage token: 403", (await get("/", { jwt: "abc.def" })).status === 403);
check("token signed by another key: 403", (await get("/", { jwt: await token({}, { key: other.privateKey }) })).status === 403);
check("token for another application: 403", (await get("/", { jwt: await token({ aud: ["someone-else"] }) })).status === 403);
check("token from another team: 403", (await get("/", { jwt: await token({ iss: "https://evil.cloudflareaccess.com" }) })).status === 403);
check("expired token: 403", (await get("/", { jwt: await token({ exp: Math.floor(Date.now() / 1000) - 3600 }) })).status === 403);
check("unknown key id: 403", (await get("/", { jwt: await token({}, { kid: "nope" }) })).status === 403);
check("alg none / HS256 refused: 403", (await get("/", { jwt: await token({}, { alg: "HS256" }) })).status === 403);
const tampered = (await token()).split(".");
tampered[1] = b64(JSON.stringify({ aud: [AUD], iss: `https://${TEAM}`, exp: 9e9, email: "attacker@example.com" }));
check("tampered claims: 403", (await get("/", { jwt: tampered.join(".") })).status === 403);
check("aud given as a string works", (await get("/", { jwt: await token({ aud: AUD }) })).status === 200);
check("team given with https:// works", (await get("/", { env: { ...ENV, ACCESS_TEAM: "https://" + TEAM + "/" } })).status === 200);
const certsBefore = certFetches;
await get("/"); await get("/");
check("Access keys are fetched once, not per request", certFetches === certsBefore, `${certFetches - certsBefore} more`);
check("POST refused (405)", (await get("/", { method: "POST" })).status === 405);

// ------------------------------------------------------------------ page

const page = await get("/");
const html = await page.text();
check("page served", page.status === 200 && html.includes("<title>DNS analytics</title>"));
check("page has a strict CSP", /script-src 'self';/.test(page.headers.get("Content-Security-Policy") || "") && /frame-ancestors 'none'/.test(page.headers.get("Content-Security-Policy")));
check("page loads only its own scripts", html.includes('<script src="/d3.js"></script>') && html.includes('<script src="/app.js"></script>') && !/<script(?![^>]*src="\/)/.test(html));
check("page isn't cached by the browser", page.headers.get("Cache-Control") === "no-store");
const app = await get("/app.js");
check("app.js served as JavaScript", app.status === 200 && (app.headers.get("Content-Type") || "").startsWith("text/javascript") && (await app.text()) === APP);
check("d3.js served", (await get("/d3.js")).status === 200);
const geo = await get("/geo.js");
check("geo.js served as JavaScript, before the page's own script", geo.status === 200 && (geo.headers.get("Content-Type") || "").startsWith("text/javascript") && (await geo.text()) === GEO
  && html.indexOf('<script src="/geo.js"></script>') > 0 && html.indexOf('<script src="/geo.js"></script>') < html.indexOf('<script src="/app.js"></script>'));
const font = await get("/flags.woff2");
check("flag font served as a font, cached privately", font.status === 200 && font.headers.get("Content-Type") === "font/woff2" && (font.headers.get("Cache-Control") || "").startsWith("private")
  && Buffer.from(await font.arrayBuffer()).toString() === "wOF2");
check("flag font needs Access too", (await get("/flags.woff2", { jwt: null })).status === 403);
check("page may load fonts only from itself, and names the flag font", /font-src 'self';/.test(page.headers.get("Content-Security-Policy")) && html.includes('url("/flags.woff2")') && html.includes(":root.flags"));
check("geo.js needs Access too", (await get("/geo.js", { jwt: null })).status === 403);
const win = {};
new Function("window", GEO)(win);
const land = Buffer.from(win.GEO.land, "base64");
let dots = 0;
for (const byte of land) for (let b = byte; b; b >>= 1) dots += b & 1;
const spots = Object.entries(win.GEO.at);
check("geo.js: one bit per dot of the grid, and about a third of them land", land.length === Math.ceil(win.GEO.cols * win.GEO.rows / 8) && dots > 2500 && dots < 4500 && GEO.includes(dots + " land dots"), dots + " dots in " + land.length + " bytes");
check("geo.js: every country sits inside the map", spots.length > 200 && spots.every(([cc, at]) => /^[A-Z]{2}$/.test(cc) && at.length === 2 && at.every((v) => Number.isInteger(v) && v >= 0 && v <= 1000)));
check("geo.js: countries are where they should be", win.GEO.at.IN[0] > win.GEO.at.US[0] && win.GEO.at.AU[1] > win.GEO.at.IN[1] && win.GEO.at.IS[1] < win.GEO.at.IN[1] && win.GEO.at.JP[0] > win.GEO.at.IN[0] && win.GEO.ratio > 2 && win.GEO.ratio < 2.6, JSON.stringify([win.GEO.at.IN, win.GEO.at.US]));
check("page has one map, behind the headline number, and a still tab icon", html.includes('<canvas class="backdrop" id="world-hero"') && (html.match(/<canvas/g) || []).length === 1 && /<link rel="icon" href="data:image\/svg\+xml,/.test(html));
check("page has a sign-out link to the Access logout address", /<a class="icon-btn out" id="signout" href="\/cdn-cgi\/access\/logout"/.test(html) && APP.includes('$("signout")'));
const boot = await get("/boot.js");
const bootText = await boot.text();
check("boot.js served: sets the saved theme before the page paints", boot.status === 200 && (boot.headers.get("Content-Type") || "").startsWith("text/javascript") && bootText.includes("dns-theme") && html.includes('<script src="/boot.js"></script>'));
let bootParses = true;
try { new Function(bootText); } catch (e) { bootParses = String(e); }
check("boot.js parses", bootParses === true, String(bootParses));
const themed = {};
new Function("document", "localStorage", bootText)({ documentElement: { dataset: themed } }, { getItem: (k) => ({ "dns-theme": "dark", "dns-aurora": "<script>" })[k] });
check("boot.js takes only known values", themed.theme === "dark" && themed.aurora === undefined, JSON.stringify(themed));
check("boot.js needs Access too", (await get("/boot.js", { jwt: null })).status === 403);
check("unknown path: 404", (await get("/admin")).status === 404);
let parses = true;
try { new Function(APP); } catch (e) { parses = String(e); }
check("app.js parses", parses === true, String(parses));
const ids = [...APP.matchAll(/\$\("([a-z0-9-]+)"\)/g)].map((m) => m[1]);
const missing = [...new Set(ids)].filter((id) => !html.includes(`id="${id}"`));
check("every element app.js uses is in the page", missing.length === 0, missing.join(", "));

// ------------------------------------------------------------------ data

calls = [];
let r = await get("/api/data?days=7");
let d = await r.json();
check("data: 200", r.status === 200, JSON.stringify(d).slice(0, 200));
const gq = calls.find((c) => c.url.endsWith("/graphql"));
check("one GraphQL request per load", calls.filter((c) => c.url.endsWith("/graphql")).length === 1);
check("GraphQL uses the analytics token", gq && gq.init.headers.Authorization === "Bearer analytics-token");
const vars = gq && JSON.parse(gq.init.body).variables;
check("GraphQL reads this account", vars && vars.a === "acc-1");
check("window is 7 days, compared with the 7 before", vars && Math.round((Date.parse(vars.e) - Date.parse(vars.s)) / 864e5) === 7 && Math.round((Date.parse(vars.s) - Date.parse(vars.ps)) / 864e5) === 7);
check("summary totals", d.summary && d.summary.queries === 1250 && d.summary.blocked === 200 && d.summary.allowed === 1050 && d.summary.allowed_by_rule === 50, JSON.stringify(d.summary));
check("blocked share and change", d.summary.blocked_pct === 16 && d.summary.prev_blocked_pct === 4 && d.summary.queries_change_pct === -50, JSON.stringify(d.summary));
check("timeline in 3-hour steps for 7 days", d.step_hours === 3 && d.timeline.length >= 56 && d.timeline.length <= 58, `${d.step_hours} ${d.timeline.length}`);
check("timeline counts land in their periods", d.timeline.reduce((n, t) => n + t.allowed + t.blocked, 0) === 450, "rows outside the window must be dropped");
const busy = d.timeline.find((t) => t.blocked === 100);
check("timeline block rate per period", busy && busy.blocked_pct === 25, JSON.stringify(busy));
check("empty periods have no block rate", d.timeline.some((t) => t.allowed + t.blocked === 0 && t.blocked_pct === null));
check("top lists", d.top_allowed[0].domain === "ssl.gstatic.com" && d.top_blocked[0].queries === 150);
const roots = Object.fromEntries(d.root_domains.map((x) => [x.root, x]));
check("root domains group subdomains", roots["gstatic.com"] && roots["doubleclick.net"].blocked === 50 && roots["amazon.co.in"] && roots["unknown.org"], Object.keys(roots).join(" "));
const gafam = Object.fromEntries(d.gafam.map((x) => [x.company, x.queries]));
check("GAFAM by owner", gafam.Google === 450 && gafam.Meta === 300 && gafam.Others === 500 && gafam.Amazon === 0, JSON.stringify(gafam));
check("amazon.co.in is not Amazon's list (fixed list)", gafam.Amazon === 0);
check("rules", d.reasons.length === 2 && d.reasons[0].action === "Blocked" && d.reasons[1].action === "Allowed");
const ws = d.devices.find((x) => x.device === "Workstation");
check("devices with protocols and block rate", ws && ws.protocol === "DNS-over-HTTPS, Plain DNS" && ws.blocked_pct === 25 && d.devices[0].device === "Smartphone", JSON.stringify(d.devices));
check("encryption share", d.encrypted_pct === 96 && d.protocols.find((p) => p.protocol === "Plain DNS").queries === 50, String(d.encrypted_pct));
check("countries", d.countries[0].country === "IN" && d.countries[0].share_pct === 100);
check("7 days has an earlier period to compare with", d.compared === true && /before:/.test(JSON.parse(gq.init.body).query));
check("every hour of the range, for the time-of-day views", d.hourly.length >= 168 && d.hourly.length <= 170 && d.hourly.every((h) => h.length === 3) && d.hourly.reduce((n, h) => n + h[1] + h[2], 0) === 450
  && d.hourly.find((h) => h[2] === 100)[1] === 300, `${d.hourly.length}`);
check("unique names and sites", d.unique.names === 6 && d.unique.sites === 6 && d.unique.at_least === false, JSON.stringify(d.unique));
check("last hour in 5-minute steps", d.recent.minutes === 60 && d.recent.buckets.length >= 12 && d.recent.buckets.length <= 14
  && d.recent.buckets.reduce((n, b) => n + b.allowed, 0) === 50 && d.recent.buckets.reduce((n, b) => n + b.blocked, 0) === 10, JSON.stringify(d.recent.buckets.length));
check("names blocked in the last hour", d.recent.blocked.length === 1 && d.recent.blocked[0].domain === "ads.example.net");
const cats = Object.fromEntries(d.categories.map((x) => [x.category, x]));
check("categories from the built-in list", cats["Developer & cloud"].queries === 400 && cats["Social"].queries === 300 && cats["Ads & tracking"].queries === 50 && cats["Ads & tracking"].blocked === 50
  && cats["Other"].queries === 500 && cats["Other"].blocked === 150, JSON.stringify(d.categories));
check("categories: biggest first, Other last, empty ones left out", d.categories[0].category === "Developer & cloud" && d.categories.at(-1).category === "Other" && !cats["Gaming"]);
check("categories name their top sites", cats["Other"].sites.join() === "amazon.co.in,example.net,unknown.org" && cats["Social"].share_pct === 24, JSON.stringify(cats["Other"]));
const apps = Object.fromEntries(d.apps.map((x) => [x.app, x]));
check("apps: counted once, under the most specific name", apps["Facebook"].queries === 400 && apps["Facebook"].blocked === 100 && apps["Google Drive"].queries === 150 && apps["Gmail"].queries === 60
  && apps["Facebook Messenger"].queries === 40 && !apps["Google"] && d.apps.length === 4, JSON.stringify(d.apps));
check("apps: share of all queries, biggest first", d.apps[0].app === "Facebook" && apps["Facebook"].share_pct === 31.9, JSON.stringify(d.apps[0]));
check("where sites are hosted: first address, unanswered left out", d.hosted_in.length === 4 && d.hosted_in[0].country === "IN" && d.hosted_in[0].share_pct === 44.6 && d.hosted_in[1].country === "US" && d.hosted_in[1].queries === 500, JSON.stringify(d.hosted_in));
check("map routes: from the sender's country to the first address's, answered queries only", d.routes.length === 2 && d.routes[0].from === "IN" && d.routes[0].to === "IN" && d.routes[0].queries === 500 && d.routes[0].share_pct === 50
  && d.routes[1].to === "US" && d.routes[1].queries === 500, JSON.stringify(d.routes));
check("map: blocked queries are counted where they started, with or without an address", d.stopped.length === 2 && d.stopped[0].country === "IN" && d.stopped[0].queries === 150 && d.stopped[1].country === "GB" && d.stopped[1].queries === 20, JSON.stringify(d.stopped));
check("map routes are asked for with both countries and the decision", /hosts:[^\n]*srcIpCountry resolvedIpCountries resolverDecision/.test(JSON.parse(gq.init.body).query));
check("data response is private", (r.headers.get("Cache-Control") || "").startsWith("private"));

calls = [];
await get("/api/data?days=7");
check("a second load within 5 minutes reuses the answer", calls.filter((c) => c.url.endsWith("/graphql")).length === 0);
r = await get("/api/data?days=1");
d = await r.json();
check("24 hours: hourly steps", d.step_hours === 1 && d.timeline.length >= 24 && d.timeline.length <= 26, `${d.timeline.length}`);
r = await get("/api/data?days=14");
check("14 days: 6-hour steps", (await r.json()).step_hours === 6);
calls = [];
r = await get("/api/data?days=30");
d = await r.json();
const q30 = JSON.parse(calls.find((c) => c.url.endsWith("/graphql")).init.body);
check("30 days: 12-hour steps, every hour listed", r.status === 200 && d.step_hours === 12 && d.hourly.length >= 720 && d.hourly.length <= 722, `${d.step_hours} ${d.hourly && d.hourly.length}`);
check("30 days: nothing earlier is asked for (logs last 31 days)", d.compared === false && !/before:/.test(q30.query) && Math.round((Date.parse(q30.variables.e) - Date.parse(q30.variables.s)) / 864e5) === 30);
for (const bad of ["3", "31", "60", "abc", "7;drop", "-7"]) check(`days=${bad} refused (400)`, (await get("/api/data?days=" + encodeURIComponent(bad))).status === 400);
check("no days means 7", (await (await get("/api/data")).json()).days === 7);

const fresh = async (env, answer) => {
  // A fresh copy of the Worker has an empty cache
  const t = mkdtempSync(join(tmpdir(), "dash-"));
  writeFileSync(join(t, "w.mjs"), src);
  const w = (await import(pathToFileURL(join(t, "w.mjs")))).default;
  rmSync(t, { recursive: true, force: true });
  const keep = gqlAnswer;
  gqlAnswer = answer || keep;
  try {
    const res = await w.fetch(new Request("https://x.workers.dev/api/data?days=7", { headers: { "Cf-Access-Jwt-Assertion": await token() } }), env);
    return { status: res.status, body: await res.json() };
  } finally { gqlAnswer = keep; }
};
let f = await fresh({ ...ENV, CF_API_TOKEN: undefined });
check("no analytics token: 503 with a hint", f.status === 503 && /CF_API_TOKEN/.test(f.body.error));
f = await fresh(ENV, () => ({ data: null, errors: [{ message: "not authorized for that account" }] }));
check("GraphQL error: 502 with Cloudflare's words", f.status === 502 && /not authorized for that account/.test(f.body.error), JSON.stringify(f.body));
f = await fresh(ENV, () => new Response("bad gateway", { status: 502 }));
check("GraphQL HTTP failure: 502", f.status === 502 && /HTTP 502/.test(f.body.error), JSON.stringify(f.body));
f = await fresh(ENV, () => ({ data: { viewer: { accounts: [] } } }));
check("no such account: 502", f.status === 502 && /ACCOUNT_ID/.test(f.body.error));

// ------------------------------------------------------------------ icons

calls = [];
r = await get("/icon/facebook.com");
check("icon fetched from DuckDuckGo", r.status === 200 && calls.some((c) => c.url === "https://icons.duckduckgo.com/ip3/facebook.com.ico"));
check("icon is an image, cached a week, sandboxed", r.headers.get("Content-Type") === "image/png" && /max-age=604800/.test(r.headers.get("Cache-Control")) && /sandbox/.test(r.headers.get("Content-Security-Policy") || ""));
check("icon bytes passed through", Buffer.from(await r.arrayBuffer()).equals(Buffer.from(PNG)));
calls = [];
await get("/icon/facebook.com");
check("icon kept in memory", calls.filter((c) => c.url.includes("duckduckgo")).length === 0);
check("upper case is the same site", (await get("/icon/FACEBOOK.COM")).status === 200 && calls.filter((c) => c.url.includes("duckduckgo")).length === 0);
for (const bad of ["a", "localhost", "foo/bar.com", "%2e%2e%2fetc", "a..b.com", "-x.com", "x.com:8080", "169.254.169.254", "x.c", "x" + ".a".repeat(130) + ".com"]) {
  check(`icon name ${JSON.stringify(bad).slice(0, 30)} refused`, (await get("/icon/" + bad)).status === 400);
}
iconAnswer = () => new Response("<svg onload=alert(1)></svg>", { headers: { "Content-Type": "image/svg+xml" } });
check("SVG icon refused", (await get("/icon/svg.example")).status === 404);
iconAnswer = () => new Response("<html>", { headers: { "Content-Type": "text/html" } });
check("non-image answer refused", (await get("/icon/html.example")).status === 404);
iconAnswer = () => new Response(new Uint8Array(70000), { headers: { "Content-Type": "image/png" } });
check("oversized icon refused", (await get("/icon/big.example")).status === 404);
iconAnswer = () => new Response("", { status: 404 });
r = await get("/icon/none.example");
check("site without an icon: 404, remembered a day", r.status === 404 && /max-age=86400/.test(r.headers.get("Cache-Control")));
let n = 0;
iconAnswer = () => { n++; return new Response("", { status: 503 }); };
check("DuckDuckGo down: 502", (await get("/icon/down.example")).status === 502);
iconAnswer = () => { n++; return new Response(PNG, { headers: { "Content-Type": "image/png" } }); };
check("…and not remembered: tried again next time", (await get("/icon/down.example")).status === 200 && n === 2);
iconAnswer = () => { throw new Error("network"); };
check("network error: 502", (await get("/icon/neterr.example")).status === 502);
check("icons need Access too", (await get("/icon/facebook.com", { jwt: null })).status === 403);

console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
