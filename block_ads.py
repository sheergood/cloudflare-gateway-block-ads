#!/usr/bin/env python3
"""
Sync the OISD small blocklist to Cloudflare Zero Trust Gateway.

- Diff-based: only lists whose contents change are patched (usually 1-5 API calls).
- Self-healing: if Cloudflare drifts from the repo (lists deleted/edited in the
  dashboard), the next run detects it and repairs it.
- Verifies Cloudflare after every sync (list ids, item count, policy references).
- allowlist.txt: domains (and their subdomains) never uploaded. Wins over everything.
  An allowlisted subdomain of a blocked domain (sub.tracker.com while tracker.com
  is blocked) goes into the "Block ads - Allow" list, which the policy excludes.
- denylist.txt: your own domains, blocked on top of OISD.
- DRY_RUN=true: plan and report every change, write nothing.
- Warns 14 days before the Cloudflare API token or the GitHub token (passed in
  by the Worker as GH_TOKEN_EXPIRES) expires; within 7 days it also fails the
  healthchecks.io check so you get an alert.
- Safety tripwire: refuses to sync if the download would block a critical
  domain (google.com, cloudflare.com, github.com, ...): a sign the source is
  broken or tampered with.
- Only lists named exactly "Block ads - NNN" and "Block ads - Allow" are managed; anything else is left alone.
- Every domain is compared regularly, spread over the runs: each run compares
  one of CHECK_PARTS (6) parts of the lists, in rotation, so no single run reads
  them all. With runs every 6 hours, every list is compared every 36 hours.
- sync_log.md: one row per run (failed runs too) with what changed, what was
  compared and anything repaired. The workflow commits it.
- Reads every page of API results; paces requests under Cloudflare's 600/min
  limit and waits out a rate-limit block instead of failing.
- Auto-repack when lists get fragmented, capacity warnings, job summary,
  optional healthchecks.io ping (HC_PING_URL).
- When the account runs out of list slots: first delete DOMAIN lists that no
  Gateway policy uses (oldest first, only as many as needed); if it still
  doesn't fit, upload as many domains as fit (stable selection) and warn.

Env: API_TOKEN, ACCOUNT_ID (required); FORCE, DRY_RUN, FULL_CHECK, CHECK_PARTS, HC_PING_URL,
GH_TOKEN_EXPIRES, GITHUB_STEP_SUMMARY, GITHUB_OUTPUT (optional).
Standard library only.
"""
import datetime
import hashlib
from http.client import HTTPException
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.request
from collections import defaultdict

PREFIX = "Block ads"            # lists named "Block ads - NNN", policy named exactly "Block ads"
MAX_LIST_SIZE = 1000            # entries per list (Standard plan)
# Gateway lists per account. Cloudflare documents 100, but this account has held 147 at once,
# so the real ceiling is higher and unknown: stay under what has been seen to work.
MAX_LISTS = int(os.environ.get("MAX_LISTS", "140"))
WARN_LISTS = int(MAX_LISTS * 0.9)  # warn at 90%
REPACK_SLACK = 1                # repack when we use more than (needed + slack) lists
MIN_DOMAINS = 10000             # refuse to sync a suspiciously small download
TOKEN_WARN_DAYS = 14            # warn this many days before a token expires
TOKEN_ALERT_DAYS = 7            # ...and fail the healthcheck from here on
VERIFY_DELAY = float(os.environ.get("VERIFY_DELAY", "5"))  # seconds between verification retries
API_MIN_INTERVAL = float(os.environ.get("API_MIN_INTERVAL", "0.12"))  # <= ~500 requests/min (limit is 600)
RATE_LIMIT_WAIT = float(os.environ.get("RATE_LIMIT_WAIT", "121"))   # Cloudflare blocks for 120 s after a 429
MAX_PAGES = 50
SOURCE_URL = os.environ.get("OISD_URL", "https://small.oisd.nl/domainswild2")
LIST_FILE = "oisd_small_domainswild2.txt"
ALLOW_FILE = "allowlist.txt"
ALLOW_LIST = f"{PREFIX} - Allow"  # allowlisted subdomains of blocked domains; the policy excludes them
# Never-block tripwire. If the source list contains one of these, or a parent of
# one (Gateway blocks subdomains), the run stops instead of breaking every device.
CRITICAL_DOMAINS = {
    "google.com", "googleapis.com", "gstatic.com", "googleusercontent.com", "youtube.com", "android.com",
    "cloudflare.com", "cloudflare-dns.com", "one.one.one.one", "github.com", "githubusercontent.com",
    "microsoft.com", "windowsupdate.com", "live.com", "apple.com", "icloud.com", "amazon.com",
    "whatsapp.com", "whatsapp.net", "wikipedia.org", "healthchecks.io", "hc-ping.com",
}
DENY_FILE = "denylist.txt"

API_TOKEN = os.environ.get("API_TOKEN", "")
ACCOUNT_ID = os.environ.get("ACCOUNT_ID", "")
FORCE = os.environ.get("FORCE", "false").lower() == "true"
# The full comparison of every domain is spread over the runs: each run compares one
# part of the lists. The part rotates with each RUN_HOURS time slot (00-06, 06-12, ...
# UTC), so every part gets its turn: with 6 parts and runs every 6 hours, every list
# is compared every 36 hours. FULL_CHECK=true compares everything now;
# FULL_CHECK=false skips the comparison (counts are still checked).
CHECK_PARTS = max(1, int(os.environ.get("CHECK_PARTS", "6")))
RUN_HOURS = 6
_full = os.environ.get("FULL_CHECK", "").lower()
FULL_CHECK = _full == "true"
PART_CHECK = _full != "false"
_part = os.environ.get("CHECK_PART", "").strip()
CHECK_PART = (int(_part) if _part else int(time.time() // (RUN_HOURS * 3600))) % CHECK_PARTS
LOG_FILE = "sync_log.md"
LOG_ROWS = int(os.environ.get("LOG_ROWS", "500"))  # newest rows kept: about 4 months at 4 runs a day
DRY_RUN = os.environ.get("DRY_RUN", "false").lower() == "true"
GH_TOKEN_EXPIRES = os.environ.get("GH_TOKEN_EXPIRES", "").strip()
TRIGGER_REASON = " ".join(os.environ.get("TRIGGER_REASON", "").split())[:60]  # from the Worker: why it started the run
HC_URL = os.environ.get("HC_PING_URL", "").strip().rstrip("/")
API_BASE = os.environ.get("CF_API_BASE", "https://api.cloudflare.com/client/v4")
SUMMARY_FILE = os.environ.get("GITHUB_STEP_SUMMARY")
OUTPUT_FILE = os.environ.get("GITHUB_OUTPUT")
LIST_REF = re.compile(r"\$([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})")
MANAGED_RE = re.compile(rf"^{re.escape(PREFIX)} - \d+$")
DOMAIN_RE = re.compile(r"^(?=.{1,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)+(?=[a-z0-9-]*[a-z])[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$")

summary = []
alerts = []                     # reasons to fail the healthcheck even though the sync worked
rec = {}                        # this run's row in sync_log.md


# ----------------------------------------------------------------- output ---
def log(msg):
    print(msg, flush=True)


def note(msg):
    log(msg)
    summary.append(msg)


def warn(msg):
    print(f"::warning::{msg}", flush=True)
    summary.append(f"⚠️ {msg}")


def write_summary(status):
    if not SUMMARY_FILE:
        return
    with open(SUMMARY_FILE, "a") as f:
        f.write(f"## Block ads sync: {status}\n\n")
        if DRY_RUN:
            f.write("**Dry run: nothing in Cloudflare was changed.**\n\n")
        f.writelines(f"- {line}\n" for line in summary)


def short(items, n=5):
    items = sorted(items)
    return ", ".join(items[:n]) + (f" and {len(items) - n} more" if len(items) > n else "")


def write_log(result):
    """Add this run's row to sync_log.md (newest first). Never fails the run."""
    if DRY_RUN:
        return
    try:
        cell = lambda x: str(x if x not in (None, "") else "–").replace("|", "\\|").replace("\n", " ")
        run_id = os.environ.get("GITHUB_RUN_ID")
        run = (f"[{run_id}]({os.environ.get('GITHUB_SERVER_URL', 'https://github.com')}/"
               f"{os.environ.get('GITHUB_REPOSITORY', '')}/actions/runs/{run_id})") if run_id else "local"
        event = os.environ.get("GITHUB_EVENT_NAME", "")
        trigger = {"schedule": "GitHub schedule", "push": "push to main"}.get(
            event, ("Worker" if GH_TOKEN_EXPIRES or TRIGGER_REASON else "manual") if event == "workflow_dispatch" else "local")
        trigger += f" ({TRIGGER_REASON})" if TRIGGER_REASON else ""
        trigger += "".join(f", {f}" for f, on in (("force", FORCE), ("full check", FULL_CHECK)) if on)
        notes = rec.get("repairs", []) + [l.removeprefix("⚠️ ") for l in summary if l.startswith("⚠️")]
        row = "| " + " | ".join(cell(x) for x in (
            datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M"), run, trigger, result,
            rec.get("domains"), rec.get("vs_repo"), rec.get("cloudflare"), rec.get("comparison"),
            "; ".join(notes)[:600])) + " |"
        try:
            with open(LOG_FILE) as f:
                rows = [l.rstrip("\n") for l in f if l.startswith("| 2")]
        except FileNotFoundError:
            rows = []
        with open(LOG_FILE, "w") as f:
            f.write("# Sync log\n\nOne row per sync run, newest first (the last "
                    f"{LOG_ROWS}). Written by `block_ads.py`. The domain-by-domain history of the "
                    f"blocklist is the git history of `{LIST_FILE}`.\n\n"
                    "| Time (UTC) | Run | Trigger | Result | Domains | vs last sync | Cloudflare changes "
                    "| Comparison | Repairs and notes |\n|---|---|---|---|---|---|---|---|---|\n")
            f.write("\n".join([row] + rows[:LOG_ROWS - 1]) + "\n")
        set_output("log_msg", f"Sync log: {result.lstrip('✅❌ ')}"[:120])
    except Exception as e:
        log(f"Could not write {LOG_FILE}: {e}")


def set_output(key, value):
    if OUTPUT_FILE:  # one line per value: a newline (e.g. in an API error) breaks the file's format
        with open(OUTPUT_FILE, "a") as f:
            f.write(f"{key}={' '.join(str(value).split())}\n")


def healthcheck(suffix="", body=""):
    if not HC_URL or DRY_RUN:
        return
    try:
        data = body.encode()[:10000] if body else None
        urllib.request.urlopen(urllib.request.Request(HC_URL + suffix, data=data), timeout=10)
    except Exception as e:  # never fail the sync because of the watchdog
        log(f"healthcheck ping failed: {e}")


# ------------------------------------------------------------------- http ---
_last_request = 0.0


def pace():
    """Space out API requests so a big sync never trips Cloudflare's rate limit."""
    global _last_request
    gap = API_MIN_INTERVAL - (time.monotonic() - _last_request)
    if gap > 0:
        time.sleep(gap)
    _last_request = time.monotonic()


def http(method, url, payload=None, headers=None, retries=6):
    data = json.dumps(payload).encode() if payload is not None else None
    short = url.replace(API_BASE, "").replace(f"/accounts/{ACCOUNT_ID}", "") if ACCOUNT_ID else url
    is_api = url.startswith(API_BASE)
    last = None
    for attempt in range(retries):
        req = urllib.request.Request(url, data=data, method=method,
                                     headers={"User-Agent": "cloudflare-gateway-block-ads", **(headers or {})})
        if is_api:
            pace()
        retry_after = None
        try:
            with urllib.request.urlopen(req, timeout=90) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            body = e.read().decode(errors="replace")[:800]
            if e.code != 429 and e.code < 500:
                raise RuntimeError(f"{method} {short} -> HTTP {e.code}: {body}")
            last = f"HTTP {e.code}"
            if e.code == 429:
                try:
                    retry_after = float(e.headers.get("Retry-After"))
                except (TypeError, ValueError):
                    retry_after = RATE_LIMIT_WAIT
        except (OSError, HTTPException) as e:  # network, TLS, timeouts, truncated responses
            last = f"{type(e).__name__}: {e}"
        wait = retry_after if retry_after is not None else min(2 ** attempt * 2, 60)
        log(f"{method} {short} -> {last}, retry in {wait}s")
        time.sleep(wait)
    raise RuntimeError(f"{method} {short} failed after {retries} attempts ({last})")


def cf_root(method, path, payload=None):
    raw = http(method, f"{API_BASE}{path}", payload,
               {"Authorization": f"Bearer {API_TOKEN}", "Content-Type": "application/json"})
    resp = json.loads(raw or b"{}")
    if resp.get("success") is False:
        raise RuntimeError(f"{method} {path}: {resp.get('errors')}")
    return resp


def cf(method, path, payload=None):
    return cf_root(method, f"/accounts/{ACCOUNT_ID}/gateway{path}", payload)


dry_ids = 0


def write(method, path, payload=None):
    """Every change to Cloudflare goes through here, so DRY_RUN can't miss one."""
    global dry_ids
    if DRY_RUN:
        log(f"[dry run] would {method} {path}")
        if method == "POST" and path == "/lists":
            dry_ids += 1
            return {"result": {"id": f"dry-run-{dry_ids}"}}
        return {"result": {}}
    return cf(method, path, payload)


def flatten(x):
    for i in x or []:
        if isinstance(i, list):
            yield from flatten(i)
        else:
            yield i


def cf_get_all(path):
    """GET every page. Stops when a page adds nothing new, so an API that ignores
    `page` can't cause a loop or duplicates."""
    out, seen, page = [], set(), 1
    while True:
        sep = "&" if "?" in path else "?"
        resp = cf("GET", path if page == 1 else f"{path}{sep}page={page}")
        added = 0
        for item in flatten(resp.get("result")):
            key = item.get("id") if isinstance(item, dict) and item.get("id") else json.dumps(item, sort_keys=True)
            if key not in seen:
                seen.add(key)
                out.append(item)
                added += 1
        info = resp.get("result_info") or {}
        total = int(info.get("total_pages") or 1)
        if page >= total:
            return out
        if added == 0:  # a page beyond the first repeated earlier results: we can't see everything
            raise RuntimeError(f"GET {path}: page {page} of {total} repeated earlier results, so the listing is "
                               "incomplete. Stopping before any change rather than acting on partial data.")
        if page >= MAX_PAGES:
            raise RuntimeError(f"GET {path}: more than {MAX_PAGES} pages")
        page += 1


# ----------------------------------------------------------------- tokens ---
def days_until(text):
    m = re.search(r"(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}:\d{2}))?", text or "")
    if not m:
        if text:
            log(f"Could not read an expiry date from {text!r}")
        return None, None
    when = datetime.datetime.strptime(f"{m.group(1)} {m.group(2) or '00:00:00'}",
                                      "%Y-%m-%d %H:%M:%S").replace(tzinfo=datetime.timezone.utc)
    days = (when - datetime.datetime.now(datetime.timezone.utc)).total_seconds() / 86400
    return math.floor(days), m.group(1)  # floor: 12 hours past expiry is -1 (expired), not 0


def check_expiry(name, text, how):
    days, date = days_until(text)
    if days is None:
        return
    if days < 0:
        warn(f"{name} expired on {date}. {how}")
        alerts.append(f"{name} expired")
    elif days < TOKEN_WARN_DAYS:
        warn(f"{name} expires in {days} days ({date}). {how}")
        if days <= TOKEN_ALERT_DAYS:
            alerts.append(f"{name} expires in {days} days")
    else:
        log(f"{name} valid until {date} ({days} days)")


def check_tokens():
    cf_how = "Renew it at dash.cloudflare.com/profile/api-tokens and update the API_TOKEN repo secret."
    for path in (f"/accounts/{ACCOUNT_ID}/tokens/verify", "/user/tokens/verify"):
        try:
            result = cf_root("GET", path).get("result") or {}
        except RuntimeError:
            continue
        if result.get("expires_on"):
            check_expiry("Cloudflare API token", result["expires_on"], cf_how)
        else:
            log("Cloudflare API token has no expiry date")
        break
    else:
        log("Could not read the Cloudflare API token's expiry (not fatal)")
    if GH_TOKEN_EXPIRES:
        check_expiry("GitHub token in the block-ads-cron Worker", GH_TOKEN_EXPIRES,
                     "Create a new fine-grained token and update the Worker's GH_TOKEN secret.")


# ---------------------------------------------------------------- domains ---
def read_lines(path):
    try:
        with open(path) as f:
            return [l.strip().lower() for l in f if l.strip() and not l.lstrip().startswith("#")]
    except FileNotFoundError:
        return []


def read_user_file(path):
    """allowlist/denylist: tolerate URLs, '*.' and trailing dots; skip anything that isn't a domain."""
    good, bad = [], []
    for raw in read_lines(path):
        d = raw.split()[0]
        d = re.sub(r"^[a-z]+://", "", d).split("/")[0].split(":")[0]
        d = d.removeprefix("*.").removeprefix(".").rstrip(".")
        if DOMAIN_RE.match(d):
            good.append(d)
        else:
            bad.append(raw)
    if bad:
        warn(f"{path}: skipped {len(bad)} invalid line(s): {', '.join(bad[:5])}")
    return good


def is_managed(lst):
    return bool(MANAGED_RE.match((lst.get("name") or "").strip()))


def suffixes(domain, include_self=True):
    p = domain.split(".")
    start = 0 if include_self else 1
    return [".".join(p[i:]) for i in range(start, len(p) - 1)]  # never the bare TLD


def build_desired():
    # no-cache: OISD allows caching for an hour; a run the Worker started because the list
    # changed must not get the previous version from a cache along the way
    raw = http("GET", SOURCE_URL, headers={"Cache-Control": "no-cache", "Pragma": "no-cache"}).decode(errors="replace")
    source = {l.strip().lower() for l in raw.splitlines()
              if l.strip() and not l.lstrip().startswith(("#", "!"))}
    # The critical domains, every parent, and the bare TLD ("com" would block all of .com)
    critical = {s for c in CRITICAL_DOMAINS for s in suffixes(c) + [c.rsplit(".", 1)[-1]]}
    tripped = sorted(critical & source)
    if tripped:
        raise RuntimeError(f"Source list would block critical domain(s): {', '.join(tripped)}. "
                           "It looks broken or tampered with, so nothing was synced. Check the source; "
                           "if this is intended, remove the domain from CRITICAL_DOMAINS in block_ads.py.")
    invalid = sorted(d for d in source if not DOMAIN_RE.match(d))
    if invalid:  # one bad entry would otherwise make Cloudflare reject the upload on every run
        warn(f"Source: skipped {len(invalid)} invalid entr{'y' if len(invalid) == 1 else 'ies'}: {', '.join(invalid[:5])}")
        source -= set(invalid)
    if len(source) < MIN_DOMAINS:
        raise RuntimeError(f"Download looks broken: only {len(source)} domains (< {MIN_DOMAINS})")

    allow = set(read_user_file(ALLOW_FILE))
    deny = set(read_user_file(DENY_FILE))
    tripped = sorted(critical & deny)
    if tripped:
        raise RuntimeError(f"{DENY_FILE} would block critical domain(s): {', '.join(tripped)}. "
                           "Nothing was synced. Remove the entry (or the domain from CRITICAL_DOMAINS).")
    is_allowed = lambda d: any(s in allow for s in suffixes(d))
    merged = source | deny
    desired = sorted(d for d in merged if not is_allowed(d))

    if deny:
        new = len(deny - source)
        overridden = sorted(d for d in deny if is_allowed(d))
        note(f"Denylist: {len(deny)} entries, {new} not already in OISD")
        if overridden:
            warn(f"{len(overridden)} denylist entries are also allowlisted, so they stay allowed: {', '.join(overridden[:5])}")
    # Gateway blocks subdomains of a blocked domain, so removing sub.tracker.com from the
    # blocklist isn't enough while tracker.com is on it: those go into the exception list
    exceptions = []
    if allow:
        note(f"Allowlist: {len(allow)} entries removed {len(merged) - len(desired)} domains from the blocklist")
        dset = set(desired)
        for a in sorted(allow):
            parent = next((s for s in suffixes(a, include_self=False) if s in dset), None)
            if parent:
                exceptions.append(a)
                log(f"Allowlist: '{a}' is under blocked '{parent}': excepted via '{ALLOW_LIST}'")
        if exceptions:
            note(f"Allowlist: {len(exceptions)} subdomain(s) of blocked domains excepted via '{ALLOW_LIST}': "
                 f"{short(exceptions)}")
        if len(exceptions) > MAX_LIST_SIZE:
            raise RuntimeError(f"{len(exceptions)} allowlist exceptions don't fit in one list ({MAX_LIST_SIZE})")
    return desired, exceptions


# ----------------------------------------------------------------- policy ---
def policy_list_ids(policy):
    return set(LIST_REF.findall(json.dumps(policy))) if policy else set()


def policy_traffic(list_ids, allow_id=None):
    block = " or ".join(f"any(dns.domains[*] in ${lid})" for lid in list_ids)
    return f"not(any(dns.domains[*] in ${allow_id})) and ({block})" if allow_id else block


def upsert_policy(policy, list_ids, allow_id=None):
    traffic = policy_traffic(list_ids, allow_id)
    if policy is None:
        log("Creating policy...")
        write("POST", "/rules", {
            "name": PREFIX, "description": "Managed by GitHub Actions (cloudflare-gateway-block-ads)",
            "action": "block", "enabled": True, "filters": ["dns"], "traffic": traffic,
            "rule_settings": {"block_page_enabled": False},
        })
        return
    log(f"Updating policy {policy['id']}...")
    body = {
        "name": PREFIX, "action": "block", "filters": ["dns"], "traffic": traffic,
        "enabled": policy.get("enabled", True), "description": policy.get("description", ""),
    }
    for keep in ("precedence", "schedule", "identity", "device_posture"):
        if policy.get(keep) not in (None, "", {}):
            body[keep] = policy[keep]
    try:  # keep any settings changed in the dashboard (block page etc.)
        write("PUT", f"/rules/{policy['id']}", {**body, "rule_settings": policy.get("rule_settings") or {}})
    except RuntimeError as e:
        if "HTTP 400" not in str(e):
            raise
        log(f"PUT with existing rule_settings rejected, retrying with defaults: {e}")
        write("PUT", f"/rules/{policy['id']}", {**body, "rule_settings": {"block_page_enabled": False}})


# --------------------------------------------------------------- capacity ---
def name_pattern(name):
    return re.sub(r"\d+", "N", name or "?")


def free_unused_lists(others, rules, want):
    """Delete up to `want` DOMAIN lists that no Gateway policy references. Returns deleted ids."""
    referenced = policy_list_ids({"rules": rules})
    unused = sorted((l for l in others if l["id"] not in referenced and l.get("type") == "DOMAIN"),
                    key=lambda l: l.get("created_at") or "")
    deleted, pats = [], defaultdict(int)
    for l in unused[:want]:
        try:
            write("DELETE", f"/lists/{l['id']}")
        except RuntimeError as e:
            log(f"Could not delete unused list {l['id']}: {e}")
            continue
        deleted.append(l["id"])
        pats[name_pattern(l.get("name"))] += 1
    if deleted:
        verb = "would delete" if DRY_RUN else "deleted"
        warn(f"Account was full: {verb} {len(deleted)} unused lists (" +
             ", ".join(f"{n}× {p}" for p, n in sorted(pats.items(), key=lambda x: -x[1])) + ")")
    return set(deleted)


def trim_to_fit(domains, max_domains):
    """Keep a stable, evenly spread subset so the same domains are kept run to run."""
    keep = set(sorted(domains, key=lambda d: hashlib.sha1(d.encode()).hexdigest())[:max_domains])
    return [d for d in domains if d in keep]


# ----------------------------------------------------------------- verify ---
def verify(final_ids, expected_count, allow_id=None, exceptions=0):
    problems = []
    for attempt in range(4):
        lists = cf_get_all("/lists")
        managed = [l for l in lists if is_managed(l)]
        ids = {l["id"] for l in managed}
        count = sum(int(l.get("count") or 0) for l in managed)
        policy = next((r for r in cf_get_all("/rules") if r.get("name") == PREFIX), None)
        problems = []
        if ids != set(final_ids):
            problems.append(f"expected {len(final_ids)} lists, found {len(ids)}")
        if count != expected_count:
            problems.append(f"expected {expected_count:,} domains, found {count:,}")
        if policy is None:
            problems.append("policy missing")
        elif policy_list_ids(policy) != set(final_ids) | ({allow_id} if allow_id else set()):
            problems.append("policy does not reference exactly the synced lists")
        elif policy.get("action") != "block":
            problems.append(f"policy action is {policy.get('action')!r}, not 'block'")
        if allow_id:
            al = next((l for l in lists if l["id"] == allow_id), None)
            if al is None or int(al.get("count") or 0) != exceptions:
                problems.append(f"'{ALLOW_LIST}' should hold {exceptions} domains")
        if not problems:
            note(f"Verified in Cloudflare: {count:,} domains in {len(ids)} lists, policy references all of them")
            return
        time.sleep(VERIFY_DELAY * (attempt + 1))
    raise RuntimeError("Verification after sync failed: " + "; ".join(problems) + ". The next run will repair it.")


# ------------------------------------------------------------------- main ---
def list_number(name):
    m = re.search(r"(\d+)\s*$", name or "")
    return int(m.group(1)) if m else 0


RAW = {}   # (list id, lowercased value) -> the value exactly as Cloudflare holds it


def read_list(l):
    vals = set()
    for i in cf_get_all(f"/lists/{l['id']}/items?limit={MAX_LIST_SIZE}"):
        if isinstance(i, dict) and i.get("value"):
            vals.add(i["value"].lower())
            RAW[(l["id"], i["value"].lower())] = i["value"]
    if l.get("count") is not None and len(vals) != int(l["count"]):
        raise RuntimeError(f"List {l['name']} reports {l['count']} items but API returned {len(vals)}")
    return vals


def part_check(managed, tset):
    """Compare this run's part of the lists (by list number) with the wanted domains.
    Returns (contents read, problems found)."""
    part = [l for l in managed if list_number(l.get("name")) % CHECK_PARTS == CHECK_PART]
    contents, seen, unwanted, dupes = {}, set(), 0, 0
    for l in part:
        vals = read_list(l)
        contents[l["id"]] = vals
        unwanted += len(vals - tset)
        dupes += len(vals & seen)
        seen |= vals
    plural = lambda n, word: f"{n} {word}{'' if n == 1 else 's'}"
    problems = [p for p in (unwanted and plural(unwanted, "unwanted domain"),
                            dupes and plural(dupes, "duplicated domain")) if p]
    return part, contents, problems


def sync_allow_list(existing, exceptions):
    """Create or patch the exception list. Returns (its id or None, what changed)."""
    if not exceptions:
        return None, ""
    want = set(exceptions)
    if existing is None:
        log(f"Creating {ALLOW_LIST} ({len(want)} domains)")
        r = write("POST", "/lists", {"name": ALLOW_LIST, "type": "DOMAIN", "items": [{"value": v} for v in sorted(want)]})
        return r["result"]["id"], f"{ALLOW_LIST} created ({len(want)})"
    have = read_list(existing)
    add, rm = sorted(want - have), sorted(have - want)
    if not add and not rm:
        return existing["id"], ""
    log(f"Patching {ALLOW_LIST}: +{len(add)} -{len(rm)}")
    write("PATCH", f"/lists/{existing['id']}", {"append": [{"value": v} for v in add],
                                                "remove": [RAW.get((existing["id"], v), v) for v in rm]})
    return existing["id"], f"{ALLOW_LIST} +{len(add)} / −{len(rm)}"


def delete_stale_allow_lists(allow_lists, allow_id):
    """Exception lists the policy no longer uses (none left, or a duplicate)."""
    for l in allow_lists:
        if l["id"] != allow_id:
            log(f"Deleting {ALLOW_LIST} list {l['id']} (no longer used)")
            write("DELETE", f"/lists/{l['id']}")


def main():
    if not API_TOKEN or not ACCOUNT_ID:
        raise RuntimeError("API_TOKEN or ACCOUNT_ID secret is not set")
    healthcheck("/start")
    check_tokens()

    old = read_lines(LIST_FILE)
    desired, exceptions = build_desired()
    dset = set(desired)
    if old and not FORCE and len(desired) < 0.5 * len(old):
        raise RuntimeError(f"List shrank from {len(old)} to {len(desired)} domains; refusing (run with force to override)")
    file_changed = sorted(set(old)) != desired
    if not DRY_RUN:
        with open(LIST_FILE, "w") as f:
            f.write("\n".join(desired) + "\n")
    added_vs_repo, removed_vs_repo = len(dset - set(old)), len(set(old) - dset)
    set_output("commit_msg", f"Update domains list: +{added_vs_repo} / -{removed_vs_repo} ({len(desired):,})")

    lists = cf_get_all("/lists")
    managed = sorted((l for l in lists if is_managed(l)), key=lambda l: l.get("name") or "")
    allow_lists = [l for l in lists if (l.get("name") or "").strip() == ALLOW_LIST]
    allow_ids_all = {l["id"] for l in allow_lists}
    others = [l for l in lists if not is_managed(l) and l["id"] not in allow_ids_all]
    rules = cf_get_all("/rules")
    policies = [r for r in rules if r.get("name") == PREFIX]
    policy = policies[0] if policies else None
    if policy is not None and policy.get("enabled") is False:
        warn(f"The '{PREFIX}' policy is disabled in Cloudflare, so nothing is being blocked. "
             "Enable it in Zero Trust → Gateway → Firewall policies → DNS (the sync leaves it as you set it).")
    if len(policies) > 1:
        warn(f"{len(policies)} policies are named '{PREFIX}'; only {policy['id']} is managed. "
             "Delete the extra one(s) in the dashboard, or lists they reference can't be cleaned up.")

    needed = -(-len(desired) // MAX_LIST_SIZE)
    reserved = 1 if exceptions else 0   # a slot for the exception list
    capacity = MAX_LISTS - len(others) - reserved
    if needed > capacity:
        gone = free_unused_lists(others, rules, needed - capacity)
        others = [l for l in others if l["id"] not in gone]
        capacity = MAX_LISTS - len(others) - reserved
    target = desired
    if needed > capacity:
        if capacity < 1:
            raise RuntimeError(f"No list slots left for Block ads ({len(others)} other lists are in use by policies)")
        target = trim_to_fit(desired, capacity * MAX_LIST_SIZE)
        warn(f"Not enough list slots: uploading {len(target):,} of {len(desired):,} domains "
             f"({len(desired) - len(target):,} skipped). Raise MAX_LISTS or free lists used by other policies.")
        needed = capacity
    tset = set(target)
    rec["domains"] = f"{len(target):,}" + (f" of {len(desired):,}" if len(target) != len(desired) else "")
    rec["vs_repo"] = f"+{added_vs_repo} / −{removed_vs_repo}"

    allow_id, allow_change = sync_allow_list(allow_lists[0] if allow_lists else None, exceptions)
    allow_refs = {allow_id} if allow_id else set()
    n_others = len(others) + len(allow_refs)

    managed_ids = {l["id"] for l in managed}
    managed_count = sum(int(l.get("count") or 0) for l in managed)
    refs = policy_list_ids(policy)
    allow_ok = (refs & (allow_ids_all | allow_refs)) == allow_refs   # policy excludes exactly the exception list
    in_sync = (policy is not None and managed_count == len(target)
               and refs - allow_ids_all - allow_refs == managed_ids and len(managed) <= needed + REPACK_SLACK
               and policy.get("action") == "block")
    prefetched = {}
    if not file_changed and not FORCE and in_sync and not FULL_CHECK:
        rec["cloudflare"] = allow_change or "none"
        if not allow_ok:   # only the exceptions changed: point the policy at the exception list (or drop it)
            upsert_policy(policy, [l["id"] for l in managed], allow_id)
            refs, allow_ok = managed_ids | allow_refs, True
            rec["cloudflare"] = "; ".join(x for x in (allow_change, "policy updated (allowlist exceptions)") if x)
            note(f"Policy updated for the allowlist exceptions ({len(exceptions)})")
        delete_stale_allow_lists(allow_lists, allow_id)
        quiet_status = "no changes" if rec["cloudflare"] == "none" else "allowlist exceptions updated"
        if not PART_CHECK:
            rec["comparison"] = "counts only"
            note(f"No changes: {len(target):,} domains in {len(managed)} lists, Cloudflare in sync")
            return finish(len(managed), n_others, quiet_status)
        part, prefetched, problems = part_check(managed, tset)
        what = f"compared part {CHECK_PART + 1} of {CHECK_PARTS} ({len(part)} lists)"
        if not problems:
            rec["comparison"] = f"part {CHECK_PART + 1}/{CHECK_PARTS}: {len(part)} lists, all match"
            note(f"No changes: {len(target):,} domains in {len(managed)} lists, Cloudflare in sync; "
                 f"{what}, all match")
            return finish(len(managed), n_others, quiet_status)
        rec["comparison"] = (f"part {CHECK_PART + 1}/{CHECK_PARTS}: {len(part)} lists, found "
                             f"{', '.join(problems)}, so compared all {len(managed)}")
        note(f"Cloudflare was edited outside this sync: {what} and found {', '.join(problems)}. "
             "Comparing every list and repairing")
    elif not managed:
        rec["comparison"] = "none (first upload)"
        note("Nothing in Cloudflare yet: uploading every domain")
    elif not file_changed and not in_sync:
        rec["comparison"] = f"all {len(managed)} lists (counts didn't match: drift)"
        note("Cloudflare drifted from the repo list, repairing")
    elif FULL_CHECK and not file_changed and not FORCE:
        rec["comparison"] = f"all {len(managed)} lists (full check)"
        note("Full check: comparing every domain in Cloudflare")
    else:
        rec["comparison"] = f"all {len(managed)} lists (" + ("force" if FORCE else "OISD changes to place") + ")"

    # Current contents of every managed list (a list change needs them all to place domains)
    current = {l["id"]: prefetched[l["id"]] if l["id"] in prefetched else read_list(l) for l in managed}
    # What Cloudflare held that the repo didn't expect: edits made outside this sync
    held = set().union(*current.values())
    old_set = set(old)
    missing = (tset - held) - (tset - old_set)
    unwanted = (held - tset) - (old_set - tset)
    dupes = sum(len(v) for v in current.values()) - len(held)
    rec["repairs"] = [] if not managed else [t for t in (
        missing and f"re-added {len(missing)} missing: {short(missing)}",
        unwanted and f"removed {len(unwanted)} unwanted: {short(unwanted)}",
        dupes and f"removed {dupes} duplicates") if t]
    order = [l["id"] for l in managed]
    names = {l["id"]: l["name"] for l in managed}

    append, remove = defaultdict(list), defaultdict(list)
    seen = set()
    for lid in order:
        for v in sorted(current[lid]):
            if v not in tset or v in seen:
                remove[lid].append(v)
            else:
                seen.add(v)
    to_add = [d for d in target if d not in seen]
    size = {lid: len(current[lid]) - len(remove[lid]) for lid in order}

    # Fill free space: lists already being patched first, then the rest
    i = 0
    for lid in [x for x in order if remove[x]] + [x for x in order if not remove[x]]:
        space = MAX_LIST_SIZE - size[lid]
        if space > 0 and i < len(to_add):
            append[lid] = to_add[i:i + space]
            size[lid] += len(append[lid])
            i += len(append[lid])
    new_chunks = [to_add[j:j + MAX_LIST_SIZE] for j in range(i, len(to_add), MAX_LIST_SIZE)]
    mode = "incremental"

    used = sum(1 for lid in order if size[lid] > 0) + len(new_chunks)
    if used > needed + REPACK_SLACK or used > capacity:
        mode = "repack"
        log(f"Lists fragmented ({used} used, {needed} needed): repacking")
        chunks = [target[j:j + MAX_LIST_SIZE] for j in range(0, len(target), MAX_LIST_SIZE)]
        append, remove = defaultdict(list), defaultdict(list)
        for idx, lid in enumerate(order):
            want = set(chunks[idx]) if idx < len(chunks) else set()
            append[lid] = sorted(want - current[lid])
            remove[lid] = sorted(current[lid] - want)
            size[lid] = len(want)
        new_chunks = chunks[len(order):]

    keep = [lid for lid in order if size[lid] > 0]
    drop = [lid for lid in order if size[lid] == 0]
    if len(keep) + len(new_chunks) > capacity:
        raise RuntimeError(f"Plan needs {len(keep) + len(new_chunks)} lists, only {capacity} available")

    patched = 0
    for lid in keep:
        if append[lid] or remove[lid]:
            log(f"Patching {names[lid]}: +{len(append[lid])} -{len(remove[lid])}")
            write("PATCH", f"/lists/{lid}", {"append": [{"value": v} for v in append[lid]], "remove": [RAW.get((lid, v), v) for v in remove[lid]]})
            patched += 1

    new_ids = []
    next_no = max([list_number(names[x]) for x in order] + [0])
    for chunk in new_chunks:
        next_no += 1
        name = f"{PREFIX} - {next_no:03d}"
        log(f"Creating {name} ({len(chunk)} domains)")
        r = write("POST", "/lists", {"name": name, "type": "DOMAIN", "items": [{"value": v} for v in chunk]})
        new_ids.append(r["result"]["id"])

    final_ids = keep + new_ids
    if not final_ids:
        raise RuntimeError("No lists to reference in the policy")
    if (policy is None or refs - allow_ids_all - allow_refs != set(final_ids) or not allow_ok
            or policy.get("action") != "block" or FORCE):
        upsert_policy(policy, final_ids, allow_id)
        policy_note = ("policy would be " if DRY_RUN else "policy ") + ("created" if policy is None else "updated")
    else:
        policy_note = "policy unchanged"

    for lid in drop:
        log(f"Deleting empty list {names[lid]}")
        write("DELETE", f"/lists/{lid}")
    delete_stale_allow_lists(allow_lists, allow_id)

    total_add = sum(len(v) for v in append.values()) + sum(len(c) for c in new_chunks)
    total_rm = sum(len(v) for v in remove.values())
    would = "would be " if DRY_RUN else ""
    rec["cloudflare"] = (f"{mode}: {patched} lists patched, {len(new_ids)} created, {len(drop)} deleted; "
                         f"+{total_add:,} / −{total_rm:,} entries" + ("" if policy_note == "policy unchanged" else f"; {policy_note}")
                         + (f"; {allow_change}" if allow_change else "")
                         ) if patched or new_ids or drop or policy_note != "policy unchanged" or allow_change else "none"
    note(f"Domains: {len(target):,} uploaded of {len(desired):,} (+{added_vs_repo} / −{removed_vs_repo} vs last sync)")
    note(f"Cloudflare ({mode}): {patched} lists {would}patched, {len(new_ids)} {would}created, {len(drop)} {would}deleted, "
         f"{total_add} entries {would}added, {total_rm} {would}removed, {policy_note}")
    if not DRY_RUN:
        verify(final_ids, len(target), allow_id, len(exceptions))
    return finish(len(final_ids), n_others, "dry run" if DRY_RUN else "synced")


def finish(own, others, status):
    total = own + others
    free_slots = MAX_LISTS - total
    note(f"Lists: {own} Block ads + {others} other = {total}/{MAX_LISTS} "
         f"({free_slots} free ≈ {free_slots * MAX_LIST_SIZE:,} more domains)")
    if total >= WARN_LISTS:
        warn(f"Using {total} of {MAX_LISTS} Gateway lists, close to the limit")
    write_summary(("🧪 " if DRY_RUN else "✅ ") + status)
    write_log("✅ " + status + (", verified" if status == "synced" else ""))
    if alerts:
        healthcheck("/fail", "Sync OK but needs attention: " + "; ".join(alerts) + "\n\n" + "\n".join(summary))
    else:
        healthcheck("", "\n".join(summary))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"::error::{e}", flush=True)
        summary.append(f"❌ {e}")
        write_summary("❌ failed")
        write_log(f"❌ failed: {e}"[:300])
        healthcheck("/fail", "\n".join(summary))
        sys.exit(1)
