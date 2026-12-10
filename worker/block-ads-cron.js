// block-ads-cron: Cloudflare Worker that triggers the "Block ads update" GitHub workflow.
//
// Runs every hour (cron "23 * * * *"). It starts a sync only when it's worth it:
//   - the OISD list changed since the last sync it started, or
//   - about 6 hours passed since the last one (heartbeat: keeps healthchecks.io and the
//     rotating comparison going even when OISD is quiet).
// So the blocklist reaches Cloudflare within about an hour of an OISD update, without
// running GitHub Actions every hour.
//
// The list is fetched with If-None-Match / If-Modified-Since, so an unchanged list costs a
// 304; when the server sends the whole list anyway, its SHA-256 decides whether it changed.
// Nothing is recorded until GitHub accepts the dispatch, so a failure is retried next hour.
//
// If GitHub refuses because the workflow was disabled, the Worker re-enables it and retries.
// (That can't undo Actions being disabled for the whole repository; only you can.)
//
// Bindings: GH_TOKEN (secret: fine-grained token, Actions read and write on the repo),
//           STATE (KV namespace: the last OISD version seen and when the last sync started),
//           GH_REPO (optional text: owner/repo, for a fork with another name),
//           HC_PING_URL (optional secret: healthchecks.io ping URL; a failed trigger pings /fail).
// Deployed by the workflow when this file changes on main (worker/deploy.sh: code only, the
// bindings and cron trigger are set once in Cloudflare). This file is the source of truth.

const DEFAULT_REPO = "sheergood/cloudflare-gateway-block-ads";
const WORKFLOW = "block_ads_update.yml";
const SOURCE = "https://small.oisd.nl/domainswild2";
const HEARTBEAT_MS = 5.5 * 3600 * 1000; // hourly cron: a sync at least every 6 hours

export default {
  async scheduled(event, env, ctx) {
    await run(env); // awaited: a failure marks the cron run as failed, and the 30 s retry isn't cut short
  },
  async fetch() {
    return new Response("Not found", { status: 404 });
  },
};

async function run(env) {
  const state = (await env.STATE.get("state", "json")) || {};
  const now = Date.now();

  let source = { changed: false };
  try {
    source = await checkSource(state);
  } catch (e) {
    console.log(`OISD check failed (${e.message}); syncing only if the heartbeat is due`);
  }
  const quietFor = state.lastSync ? now - state.lastSync : Infinity;
  const reason = source.changed ? "OISD changed" : quietFor >= HEARTBEAT_MS ? "6-hour heartbeat" : "";

  if (!reason) {
    console.log(`OISD unchanged (${source.how || "not checked"}); last sync ${Math.round(quietFor / 60000)} min ago`);
    if (source.seen && (source.seen.etag !== state.etag || source.seen.lastModified !== state.lastModified)) {
      await env.STATE.put("state", JSON.stringify({ ...state, ...source.seen })); // same content, new validators
    }
    return;
  }
  try {
    await dispatch(env, reason); // throws on failure: nothing recorded, so the next hour retries
  } catch (err) {
    if (env.HC_PING_URL) {
      await fetch(env.HC_PING_URL.replace(/\/$/, "") + "/fail", { method: "POST", body: `block-ads-cron: ${err.message}` })
        .catch(() => {});
    }
    throw err;
  }
  await env.STATE.put("state", JSON.stringify({ ...state, ...(source.seen || {}), lastSync: now, lastReason: reason }));
}

async function checkSource(state) {
  // no-cache: OISD allows caching for an hour; revalidate so a new version is seen at once
  const headers = { "User-Agent": "block-ads-cron", "Cache-Control": "no-cache" };
  if (state.etag) headers["If-None-Match"] = state.etag;
  if (state.lastModified) headers["If-Modified-Since"] = state.lastModified;
  const r = await fetch(SOURCE, { headers });
  if (r.status === 304) return { changed: false, how: "304 Not Modified" };
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const hash = hex(await crypto.subtle.digest("SHA-256", await r.arrayBuffer()));
  const seen = { hash, etag: r.headers.get("etag") || "", lastModified: r.headers.get("last-modified") || "" };
  return { changed: hash !== state.hash, how: "same SHA-256", seen };
}

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

const gh = (env, path, init = {}) =>
  fetch(`https://api.github.com/repos/${env.GH_REPO || DEFAULT_REPO}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "block-ads-cron",
    },
  });

async function dispatch(env, reason) {
  try {
    await dispatchOnce(env, reason);
  } catch (err) {
    if (!err.retryable) throw err; // bad token etc.: retrying won't help
    console.log(`${err.message}; retrying in 30 s`);
    await new Promise((r) => setTimeout(r, 30_000));
    await dispatchOnce(env, reason);
  }
}

async function dispatchOnce(env, reason) {
  let probe;
  try {
    probe = await gh(env, "");
  } catch (e) {
    throw Object.assign(new Error(`GitHub unreachable: ${e.message}`), { retryable: true });
  }
  if (!probe.ok) {
    throw Object.assign(new Error(`Token check failed: ${probe.status} ${await probe.text()}`),
      { retryable: probe.status >= 500 || probe.status === 429 });
  }
  const expires = probe.headers.get("github-authentication-token-expiration") || "";
  const inputs = { reason, ...(expires ? { gh_token_expires: expires } : {}) };

  const post = () => gh(env, `/actions/workflows/${WORKFLOW}/dispatches`, {
    method: "POST",
    body: JSON.stringify({ ref: "main", inputs }),
  });
  let res;
  try {
    res = await post();
    if (res.status === 422) {
      // The workflow was disabled (by hand, or by GitHub): enable it and try once more
      const body = await res.text();
      const enable = await gh(env, `/actions/workflows/${WORKFLOW}/enable`, { method: "PUT" });
      console.log(`Dispatch refused (422 ${body.slice(0, 120)}); re-enabling the workflow: ${enable.status}`);
      res = enable.status === 204 ? await post() : new Response(body, { status: 422 });
    }
  } catch (e) {
    throw Object.assign(new Error(`Dispatch unreachable: ${e.message}`), { retryable: true });
  }
  if (res.status !== 204) {
    throw Object.assign(new Error(`Dispatch failed: ${res.status} ${await res.text()}`),
      { retryable: res.status >= 500 || res.status === 429 });
  }
  console.log(`Sync started: ${reason} (GitHub token expires: ${expires || "never"})`);
}
