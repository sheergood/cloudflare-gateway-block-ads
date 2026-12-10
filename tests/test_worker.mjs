// Tests for worker/block-ads-cron.js with fetch, KV and the clock mocked.
// Run: node tests/test_worker.mjs   (no network, no secrets, no npm packages)
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The Worker is an ES module in a folder without package.json: import a .mjs copy
const src = join(dirname(fileURLToPath(import.meta.url)), "..", "worker", "block-ads-cron.js");
const copy = join(mkdtempSync(join(tmpdir(), "worker-test-")), "worker.mjs");
copyFileSync(src, copy);
const worker = (await import(copy)).default;

// --- mocks -------------------------------------------------------------------
const oisd = { body: "a.example\n", etag: '"v1"', honors304: true, down: false };
const gh = { dispatch: 204, enable: 204, disabled: false, probe: 200, dispatchFailsOnce: 0 };
let calls, dispatched, pings, oisdHeaders;
let clock = Date.parse("2026-12-08T03:23:00Z");
Date.now = () => clock;
globalThis.setTimeout = (fn) => { fn(); return 0; };   // the 30 s retry wait, without waiting
console.log = () => {};

globalThis.fetch = async (url, init = {}) => {
  calls.push(`${init.method || "GET"} ${url}`);
  if (url.startsWith("https://hc-ping")) { pings.push(`${url} ${init.body}`); return new Response("OK"); }
  if (url.includes("oisd")) {
    oisdHeaders = init.headers;
    if (oisd.down) throw new Error("network down");
    if (oisd.honors304 && init.headers["If-None-Match"] === oisd.etag) return new Response(null, { status: 304 });
    return new Response(oisd.body, { headers: { etag: oisd.etag } });
  }
  if (url.endsWith("/enable")) {
    if (gh.enable === 204) gh.disabled = false;
    return new Response(null, { status: gh.enable });
  }
  if (url.endsWith("/dispatches")) {
    if (gh.disabled) return new Response('{"message":"Workflow does not have \'workflow_dispatch\' trigger"}', { status: 422 });
    if (gh.dispatchFailsOnce > 0) { gh.dispatchFailsOnce--; return new Response("bad gateway", { status: 502 }); }
    if (gh.dispatch === 204) dispatched.push(JSON.parse(init.body).inputs);
    return new Response(gh.dispatch === 204 ? null : "error", { status: gh.dispatch });
  }
  return new Response("{}", { status: gh.probe, headers: { "github-authentication-token-expiration": "2027-11-28 18:30:00 UTC" } });
};
const kv = {};
const env = { GH_TOKEN: "t", STATE: { get: async (k) => (kv[k] ? JSON.parse(kv[k]) : null), put: async (k, v) => { kv[k] = v; } } };

// One cron run, then an hour passes. Returns { reason (or ""), error (or "") }.
async function hour() {
  calls = []; dispatched = []; pings = [];
  let error = "";
  try {
    await worker.scheduled({}, env, { waitUntil: () => assert.fail("run must be awaited, not handed to waitUntil") });
  } catch (e) { error = e.message; }
  clock += 3600e3;
  return { reason: dispatched[0]?.reason || "", error };
}

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.info(`  ✔ ${name}`); }
console.info = (...a) => process.stdout.write(a.join(" ") + "\n");

// --- tests -------------------------------------------------------------------
await test("first run syncs (nothing stored yet) and passes the token expiry", async () => {
  const r = await hour();
  assert.equal(r.reason, "OISD changed");
  assert.equal(dispatched[0].gh_token_expires, "2027-11-28 18:30:00 UTC");
  assert.equal(oisdHeaders["Cache-Control"], "no-cache");
});
await test("unchanged list (304) doesn't sync", async () => {
  assert.equal((await hour()).reason, "");
  assert.equal(oisdHeaders["If-None-Match"], '"v1"');
});
await test("a new OISD version syncs", async () => {
  oisd.body += "b.example\n"; oisd.etag = '"v2"';
  assert.equal((await hour()).reason, "OISD changed");
});
await test("server ignores If-None-Match, same content: SHA-256 says unchanged", async () => {
  oisd.honors304 = false; oisd.etag = '"v2b"';
  assert.equal((await hour()).reason, "");
  oisd.honors304 = true;
});
await test("6-hour heartbeat when OISD is quiet", async () => {
  const reasons = [];
  for (let i = 0; i < 6; i++) reasons.push((await hour()).reason);
  assert.deepEqual(reasons.filter(Boolean), ["6-hour heartbeat"]);
});
await test("OISD unreachable and heartbeat not due: no sync, no failure", async () => {
  oisd.down = true;
  const r = await hour();
  assert.equal(r.reason, ""); assert.equal(r.error, "");
  oisd.down = false;
});
await test("workflow disabled (422): re-enabled, then dispatched", async () => {
  oisd.body += "c.example\n"; oisd.etag = '"v3"'; gh.disabled = true;
  assert.equal((await hour()).reason, "OISD changed");
  assert.ok(calls.some((c) => c.startsWith("PUT ") && c.endsWith("/enable")));
});
await test("422 and re-enabling refused: run fails, healthchecks /fail pinged, retried next hour", async () => {
  env.HC_PING_URL = "https://hc-ping.example/uuid/";
  oisd.body += "d.example\n"; oisd.etag = '"v4"'; gh.disabled = true; gh.enable = 403;
  const r = await hour();
  assert.match(r.error, /Dispatch failed: 422/);
  assert.equal(pings.length, 1); assert.ok(pings[0].startsWith("https://hc-ping.example/uuid/fail "));
  gh.enable = 204;
  assert.equal((await hour()).reason, "OISD changed", "nothing was recorded, so the next hour syncs");
});
await test("GitHub 502 once: retried after the wait, same run", async () => {
  oisd.body += "e.example\n"; oisd.etag = '"v5"'; gh.dispatchFailsOnce = 1;
  const r = await hour();
  assert.equal(r.reason, "OISD changed"); assert.equal(r.error, "");
});
await test("bad token (401): fails without retrying", async () => {
  oisd.body += "f.example\n"; oisd.etag = '"v6"'; gh.probe = 401;
  const r = await hour();
  assert.match(r.error, /Token check failed: 401/);
  assert.equal(calls.filter((c) => c.endsWith("/dispatches")).length, 0);
  gh.probe = 200; delete env.HC_PING_URL;
  assert.equal((await hour()).reason, "OISD changed");
});
await test("GH_REPO points the Worker at another repository", async () => {
  env.GH_REPO = "someone/their-fork";
  oisd.body += "g.example\n"; oisd.etag = '"v7"';
  await hour();
  assert.ok(calls.some((c) => c === "POST https://api.github.com/repos/someone/their-fork/actions/workflows/block_ads_update.yml/dispatches"));
  delete env.GH_REPO;
});
await test("fetch handler answers 404", async () => {
  assert.equal((await worker.fetch(new Request("https://x.example/"))).status, 404);
});

console.info(`\nALL ${passed} WORKER CHECKS PASSED`);
