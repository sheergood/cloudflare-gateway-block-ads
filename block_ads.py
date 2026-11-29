#!/usr/bin/env python3
"""
Sync the OISD small blocklist to Cloudflare Zero Trust Gateway.

- Diff-based: only lists whose contents change are patched (usually 1-5 API calls).
- Self-healing: if Cloudflare drifts from the repo (lists deleted/edited in the
  dashboard), the next run detects it and repairs it.
- allowlist.txt: domains listed there (and their subdomains) are never uploaded.
- Auto-repack when lists get fragmented, capacity warnings, job summary,
  optional healthchecks.io ping (HC_PING_URL).
- When the account runs out of list slots: first delete DOMAIN lists that no
  Gateway policy uses (oldest first, only as many as needed); if it still
  doesn't fit, upload as many domains as fit (stable selection) and warn.

Env: API_TOKEN, ACCOUNT_ID (required); FORCE, HC_PING_URL, GITHUB_STEP_SUMMARY (optional).
Standard library only.
"""
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from collections import defaultdict

PREFIX = "Block ads"            # lists named "Block ads - NNN", policy named exactly "Block ads"
MAX_LIST_SIZE = 1000            # entries per list (Standard plan)
MAX_LISTS = 250                 # Gateway lists per account (account held 147 at once, so >100 works)
WARN_LISTS = 225                # warn at 90% of MAX_LISTS
REPACK_SLACK = 1                # repack when we use more than (needed + slack) lists
MIN_DOMAINS = 10000             # refuse to sync a suspiciously small download
SOURCE_URL = os.environ.get("OISD_URL", "https://small.oisd.nl/domainswild2")
LIST_FILE = "oisd_small_domainswild2.txt"
ALLOW_FILE = "allowlist.txt"

API_TOKEN = os.environ.get("API_TOKEN", "")
ACCOUNT_ID = os.environ.get("ACCOUNT_ID", "")
FORCE = os.environ.get("FORCE", "false").lower() == "true"
HC_URL = os.environ.get("HC_PING_URL", "").strip().rstrip("/")
API_BASE = os.environ.get("CF_API_BASE", "https://api.cloudflare.com/client/v4")
SUMMARY_FILE = os.environ.get("GITHUB_STEP_SUMMARY")
LIST_REF = re.compile(r"\$([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})")

summary = []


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
        f.writelines(f"- {line}\n" for line in summary)


def healthcheck(suffix="", body=""):
    if not HC_URL:
        return
    try:
        data = body.encode()[:10000] if body else None
        urllib.request.urlopen(urllib.request.Request(HC_URL + suffix, data=data), timeout=10)
    except Exception as e:  # never fail the sync because of the watchdog
        log(f"healthcheck ping failed: {e}")


# ------------------------------------------------------------------- http ---
def http(method, url, payload=None, headers=None, retries=6):
    data = json.dumps(payload).encode() if payload is not None else None
    last = None
    for attempt in range(retries):
        req = urllib.request.Request(url, data=data, method=method, headers=headers or {})
        try:
            with urllib.request.urlopen(req, timeout=90) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            body = e.read().decode(errors="replace")[:800]
            if e.code != 429 and e.code < 500:
                raise RuntimeError(f"{method} {url.split('/gateway')[-1]} -> HTTP {e.code}: {body}")
            last = f"HTTP {e.code}"
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            last = str(e)
        wait = min(2 ** attempt * 2, 60)
        log(f"{method} {url.split('/gateway')[-1]} -> {last}, retry in {wait}s")
        time.sleep(wait)
    raise RuntimeError(f"{method} {url.split('/gateway')[-1]} failed after {retries} attempts ({last})")


def cf(method, path, payload=None):
    raw = http(method, f"{API_BASE}/accounts/{ACCOUNT_ID}/gateway{path}", payload,
               {"Authorization": f"Bearer {API_TOKEN}", "Content-Type": "application/json"})
    resp = json.loads(raw or b"{}")
    if resp.get("success") is False:
        raise RuntimeError(f"{method} {path}: {resp.get('errors')}")
    return resp


def flatten(x):
    for i in x or []:
        if isinstance(i, list):
            yield from flatten(i)
        else:
            yield i


def cf_get_all(path):
    resp = cf("GET", path)
    info = resp.get("result_info") or {}
    if int(info.get("total_pages") or 1) > 1:
        warn(f"GET {path} returned only page 1 of {info.get('total_pages')}")
    return list(flatten(resp.get("result")))


# ---------------------------------------------------------------- domains ---
def read_domains(path):
    try:
        with open(path) as f:
            return [l.strip().lower() for l in f if l.strip() and not l.lstrip().startswith("#")]
    except FileNotFoundError:
        return []


def suffixes(domain, include_self=True):
    p = domain.split(".")
    start = 0 if include_self else 1
    return [".".join(p[i:]) for i in range(start, len(p) - 1)]  # never the bare TLD


def build_desired():
    raw = http("GET", SOURCE_URL).decode(errors="replace")
    source = sorted({l.strip().lower() for l in raw.splitlines()
                     if l.strip() and not l.lstrip().startswith(("#", "!"))})
    if len(source) < MIN_DOMAINS:
        raise RuntimeError(f"Download looks broken: only {len(source)} domains (< {MIN_DOMAINS})")

    allow = set(read_domains(ALLOW_FILE))
    desired = [d for d in source if not any(s in allow for s in suffixes(d))]
    dropped = len(source) - len(desired)
    if allow:
        note(f"Allowlist: {len(allow)} entries removed {dropped} domains from the blocklist")
        dset = set(desired)
        for a in sorted(allow):
            parent = next((s for s in suffixes(a, include_self=False) if s in dset), None)
            if parent:
                warn(f"allowlist entry '{a}' stays blocked because its parent '{parent}' is on the "
                     f"blocklist (Gateway blocks subdomains). Allowlist '{parent}' or use the dashboard Whitelist policy.")
    return desired


# ----------------------------------------------------------------- policy ---
def policy_list_ids(policy):
    return set(LIST_REF.findall(json.dumps(policy))) if policy else set()


def upsert_policy(policy, list_ids):
    traffic = " or ".join(f"any(dns.domains[*] in ${lid})" for lid in list_ids)
    if policy is None:
        log("Creating policy...")
        cf("POST", "/rules", {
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
        cf("PUT", f"/rules/{policy['id']}", {**body, "rule_settings": policy.get("rule_settings") or {}})
    except RuntimeError as e:
        if "HTTP 400" not in str(e):
            raise
        log(f"PUT with existing rule_settings rejected, retrying with defaults: {e}")
        cf("PUT", f"/rules/{policy['id']}", {**body, "rule_settings": {"block_page_enabled": False}})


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
            cf("DELETE", f"/lists/{l['id']}")
        except RuntimeError as e:
            log(f"Could not delete unused list {l['id']}: {e}")
            continue
        deleted.append(l["id"])
        pats[name_pattern(l.get("name"))] += 1
    if deleted:
        warn(f"Account was full: deleted {len(deleted)} unused lists (" +
             ", ".join(f"{n}× {p}" for p, n in sorted(pats.items(), key=lambda x: -x[1])) + ")")
    return set(deleted)


def trim_to_fit(domains, max_domains):
    """Keep a stable, evenly spread subset so the same domains are kept run to run."""
    keep = set(sorted(domains, key=lambda d: hashlib.sha1(d.encode()).hexdigest())[:max_domains])
    return [d for d in domains if d in keep]


# ------------------------------------------------------------------- main ---
def list_number(name):
    m = re.search(r"(\d+)\s*$", name or "")
    return int(m.group(1)) if m else 0


def main():
    if not API_TOKEN or not ACCOUNT_ID:
        raise RuntimeError("API_TOKEN or ACCOUNT_ID secret is not set")
    healthcheck("/start")

    old = read_domains(LIST_FILE)
    desired = build_desired()
    dset = set(desired)
    if old and not FORCE and len(desired) < 0.5 * len(old):
        raise RuntimeError(f"List shrank from {len(old)} to {len(desired)} domains; refusing (run with force to override)")
    file_changed = sorted(set(old)) != desired
    with open(LIST_FILE, "w") as f:
        f.write("\n".join(desired) + "\n")
    added_vs_repo, removed_vs_repo = len(dset - set(old)), len(set(old) - dset)

    lists = cf_get_all("/lists")
    managed = sorted((l for l in lists if PREFIX in (l.get("name") or "")), key=lambda l: l.get("name") or "")
    others = [l for l in lists if PREFIX not in (l.get("name") or "")]
    rules = cf_get_all("/rules")
    policy = next((r for r in rules if r.get("name") == PREFIX), None)

    needed = -(-len(desired) // MAX_LIST_SIZE)
    capacity = MAX_LISTS - len(others)
    if needed > capacity:
        gone = free_unused_lists(others, rules, needed - capacity)
        others = [l for l in others if l["id"] not in gone]
        capacity = MAX_LISTS - len(others)
    target = desired
    if needed > capacity:
        if capacity < 1:
            raise RuntimeError(f"No list slots left for Block ads ({len(others)} other lists are in use by policies)")
        target = trim_to_fit(desired, capacity * MAX_LIST_SIZE)
        warn(f"Not enough list slots: uploading {len(target):,} of {len(desired):,} domains "
             f"({len(desired) - len(target):,} skipped). Raise MAX_LISTS or free lists used by other policies.")
        needed = capacity
    tset = set(target)

    managed_ids = {l["id"] for l in managed}
    managed_count = sum(int(l.get("count") or 0) for l in managed)
    in_sync = (policy is not None and managed_count == len(target)
               and policy_list_ids(policy) == managed_ids and len(managed) <= needed + REPACK_SLACK)
    if not file_changed and not FORCE and in_sync:
        note(f"No changes: {len(target):,} domains in {len(managed)} lists, Cloudflare in sync")
        return finish(len(managed), len(others), needed, "no changes")

    if not file_changed and not in_sync:
        note("Cloudflare drifted from the repo list, repairing")

    # Current contents of every managed list
    current = {}
    for l in managed:
        vals = {(i.get("value") or "").lower() for i in cf_get_all(f"/lists/{l['id']}/items?limit={MAX_LIST_SIZE}")
                if isinstance(i, dict) and i.get("value")}
        if l.get("count") is not None and len(vals) != int(l["count"]):
            raise RuntimeError(f"List {l['name']} reports {l['count']} items but API returned {len(vals)}")
        current[l["id"]] = vals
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
            cf("PATCH", f"/lists/{lid}", {"append": [{"value": v} for v in append[lid]], "remove": remove[lid]})
            patched += 1

    new_ids = []
    next_no = max([list_number(names[x]) for x in order] + [0])
    for chunk in new_chunks:
        next_no += 1
        name = f"{PREFIX} - {next_no:03d}"
        log(f"Creating {name} ({len(chunk)} domains)")
        r = cf("POST", "/lists", {"name": name, "type": "DOMAIN", "items": [{"value": v} for v in chunk]})
        new_ids.append(r["result"]["id"])

    final_ids = keep + new_ids
    if not final_ids:
        raise RuntimeError("No lists to reference in the policy")
    if policy is None or policy_list_ids(policy) != set(final_ids) or FORCE:
        upsert_policy(policy, final_ids)
        policy_note = "policy updated" if policy else "policy created"
    else:
        policy_note = "policy unchanged"

    for lid in drop:
        log(f"Deleting empty list {names[lid]}")
        cf("DELETE", f"/lists/{lid}")

    total_add = sum(len(v) for v in append.values()) + sum(len(c) for c in new_chunks)
    total_rm = sum(len(v) for v in remove.values())
    note(f"Domains: {len(target):,} uploaded of {len(desired):,} (+{added_vs_repo} / −{removed_vs_repo} vs last sync)")
    note(f"Cloudflare ({mode}): {patched} lists patched, {len(new_ids)} created, {len(drop)} deleted, "
         f"{total_add} entries added, {total_rm} removed, {policy_note}")
    return finish(len(final_ids), len(others), needed, "synced")


def finish(own, others, needed, status):
    total = own + others
    free_slots = MAX_LISTS - total
    note(f"Lists: {own} Block ads + {others} other = {total}/{MAX_LISTS} "
         f"({free_slots} free ≈ {free_slots * MAX_LIST_SIZE:,} more domains)")
    if total >= WARN_LISTS:
        warn(f"Using {total} of {MAX_LISTS} Gateway lists, close to the limit")
    write_summary(f"✅ {status}")
    healthcheck("", "\n".join(summary))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"::error::{e}", flush=True)
        summary.append(f"❌ {e}")
        write_summary("❌ failed")
        healthcheck("/fail", "\n".join(summary))
        sys.exit(1)
