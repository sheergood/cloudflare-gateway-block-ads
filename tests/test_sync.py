"""End-to-end tests for block_ads.py against the mock Cloudflare API.

Run: python3 -I tests/test_sync.py   (no network, no secrets, ~1-2 min)
"""
import datetime
import os
import random
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "block_ads.py")
sys.path.insert(0, HERE)
import mock_cf  # noqa: E402
from mock_cf import STATE  # noqa: E402

PORT = mock_cf.start()
WORK = tempfile.mkdtemp(prefix="block-ads-test-")
BASE_ENV = {
    "PATH": os.environ.get("PATH", ""), "API_TOKEN": "t", "ACCOUNT_ID": "acct",
    "CF_API_BASE": f"http://127.0.0.1:{PORT}/client/v4", "OISD_URL": f"http://127.0.0.1:{PORT}/source",
    "HC_PING_URL": f"http://127.0.0.1:{PORT}/hc", "VERIFY_DELAY": "0",
    "API_MIN_INTERVAL": "0", "RATE_LIMIT_WAIT": "1", "FULL_CHECK": "false",
    "GITHUB_STEP_SUMMARY": f"{WORK}/summary.md", "GITHUB_OUTPUT": f"{WORK}/output.txt",
}
L, R = STATE["lists"], STATE["rules"]
LIMIT = int(re.search(r'"MAX_LISTS", "(\d+)"', open(SCRIPT).read()).group(1))   # the script's list cap
random.seed(7)
passed = 0


def run(name, source, expect_ok=True, **env):
    STATE["source"] = "# comment line\n" + "\n".join(source) + "\n"
    STATE["calls"].clear()
    STATE["call_times"].clear()
    STATE["hc"].clear()
    for f in ("summary.md", "output.txt"):
        open(f"{WORK}/{f}", "w").close()
    p = subprocess.run([sys.executable, "-I", SCRIPT], cwd=WORK, capture_output=True, text=True,
                       env={**BASE_ENV, **{k: str(v) for k, v in env.items()}}, timeout=600)
    out = open(f"{WORK}/summary.md").read()
    writes = [c for c in STATE["calls"] if not c.startswith("GET")]
    print(f"\n=== {name}: exit {p.returncode}, {len(STATE['calls'])} API calls ({len(writes)} writes)")
    print(out.strip())
    if (p.returncode == 0) != expect_ok:
        print(p.stdout[-3000:], p.stderr[-3000:])
        raise SystemExit(f"FAILED: {name}: expected {'success' if expect_ok else 'failure'}")
    return out, writes


def log_rows():
    try:
        return [l for l in open(f"{WORK}/sync_log.md") if l.startswith("| 2")]
    except FileNotFoundError:
        return []


def own_lists():
    return [l for l in L.values() if re.fullmatch(r"Block ads - \d+", l["name"])]


def check(expected, label=""):
    global passed
    own = own_lists()
    items = [v for l in own for v in l["items"]]
    assert sorted(items) == sorted(expected), f"{label} content mismatch: {len(items)} vs {len(expected)}"
    assert len(items) == len(set(items)), "duplicates across lists"
    assert all(0 < len(l["items"]) <= 1000 for l in own), "list size out of range"
    pol = [r for r in R.values() if r["name"] == "Block ads"]
    assert len(pol) == 1, "expected exactly one Block ads policy"
    refs = set(re.findall(r"\$([0-9a-f-]{36})", pol[0]["traffic"]))
    allow = allow_list()
    assert refs == {l["id"] for l in own} | ({allow["id"]} if allow else set()), "policy refs mismatch"
    assert pol[0]["traffic"].startswith(f"not(any(dns.domains[*] in ${allow['id']})) and (") if allow \
        else "not(" not in pol[0]["traffic"], "exception list not excluded as expected"
    passed += 1
    print(f"   ✔ {len(items):,} domains in {len(own)} lists, policy references all {len(refs)}")


def allow_list():
    found = [l for l in L.values() if l["name"] == "Block ads - Allow"]
    assert len(found) <= 1, "more than one exception list"
    return found[0] if found else None


def ok(cond, msg):
    global passed
    assert cond, msg
    passed += 1
    print(f"   ✔ {msg}")


def write_file(name, text):
    with open(f"{WORK}/{name}", "w") as f:
        f.write(text)


# 63,000 synthetic domains; some share parents so allowlist/subdomain rules are exercised
base = sorted({f"ad{i:05d}.track{i % 400}.example" for i in range(62500)} | {f"track{i}.example" for i in range(400)}
              | {f"cdn{i}.ads.example" for i in range(100)} | {"ads.google.com", "telemetry.microsoft.com"})  # subdomains of critical domains are fine
# Other lists in the account: 5 used by a Whitelist policy
for i in range(5):
    lid = f"00000000-0000-0000-0000-00000000000{i}"
    L[lid] = {"id": lid, "name": f"My list {i}", "type": "DOMAIN", "items": [f"x{i}.com"], "created_at": "2020-01-01"}
# A user's own list whose name merely contains "Block ads": must never be touched
L["99999999-0000-0000-0000-000000000000"] = {"id": "99999999-0000-0000-0000-000000000000", "name": "Block ads exceptions",
                                             "type": "DOMAIN", "items": ["keep-me.example"], "created_at": "2019-01-01"}
R["wl"] = {"id": "wl", "name": "Whitelist", "action": "allow", "filters": ["dns"],
           "traffic": " or ".join(f"any(dns.domains[*] in ${lid})" for lid in list(L))}

out, w = run("fresh account", base)
check(base)
ok(L["99999999-0000-0000-0000-000000000000"]["items"] == ["keep-me.example"], "user's 'Block ads exceptions' list left alone")
ok(len(own_lists()) == 64, "only 'Block ads - NNN' lists counted as managed")
ok(STATE["hc"] == ["/start", "/"], "healthcheck pinged start + success")

out, w = run("nothing changed", base)
check(base)
ok(not w and "No changes" in out, "no-change run makes no writes")

STATE["page_size"] = 25   # 70 lists over 3 pages, rules too
src_p = base + ["paged-new.example"]
out, w = run("API returns results in pages of 25", src_p)
check(src_p)
ok(not [c for c in w if c.startswith("POST /lists")], "all lists found across pages: nothing recreated")
STATE["ignore_page"] = True   # total_pages says 3 but ?page= is ignored
out, w = run("API ignores ?page= (same page every time)", src_p + ["x-paged.example"], expect_ok=False)
ok("listing is incomplete" in out and not w and len(own_lists()) == 64, "incomplete listing stops the run before any write")
STATE["page_size"], STATE["ignore_page"] = None, False

STATE["rate_limit_next"] = 3
out, w = run("rate limited (429 x3, Retry-After: 1)", src_p)
check(src_p)
ok(STATE["rate_limit_next"] == 0, "all three 429s were hit and waited out, then the run finished")
src_q = src_p + ["paced.example"]
out, w = run("requests paced at 50 ms", src_q, API_MIN_INTERVAL="0.05")
gaps = [b - a for a, b in zip(STATE["call_times"], STATE["call_times"][1:])]
ok(gaps and min(gaps) >= 0.045, f"minimum gap between API requests {min(gaps) * 1000:.0f} ms")
check(src_q)
base = src_q

src = sorted(set(random.sample(base, len(base) - 40)) | {f"new{i}.ads.example" for i in range(55)})
out, w = run("OISD update +55 / -40", src)
check(src)
ok(f"commit_msg=Update domains list: +55 / -40 ({len(src):,})" in open(f"{WORK}/output.txt").read(), "commit message has the counts")
ok("Verified in Cloudflare" in out, "post-sync verification ran")

write_file("allowlist.txt", "# allow\nnew1.ads.example\nhttps://track5.example/path\nsub.track7.example\nnot a domain!!\n")
exp = [d for d in src if d != "new1.ads.example" and not (d == "track5.example" or d.endswith(".track5.example"))]
out, w = run("allowlist (URL cleaned, subdomains, parent warning, invalid line)", src)
check(exp)
ok(allow_list() and allow_list()["items"] == ["sub.track7.example"] and "excepted via 'Block ads - Allow'" in out,
   "allowlisted subdomain of a blocked domain goes into the exception list, which the policy excludes")
out, w = run("exception list already in place", src)
ok(not w and "No changes" in out, "no-change run with an exception list makes no writes")
write_file("allowlist.txt", open(f"{WORK}/allowlist.txt").read() + "cdn.track9.example\n")
out, w = run("only an exception added (blocklist unchanged)", src, FULL_CHECK="")
ok(sorted(allow_list()["items"]) == ["cdn.track9.example", "sub.track7.example"]
   and [x for x in w if not x.startswith("PATCH /lists/" + allow_list()["id"])] == []
   and "compared part" in out, "a new exception patches only the exception list (no full read, no policy change)")
check(exp)
write_file("allowlist.txt", open(f"{WORK}/allowlist.txt").read().replace("cdn.track9.example\n", "").replace("sub.track7.example\n", ""))
out, w = run("last exception removed", src, FULL_CHECK="")
ok(allow_list() is None and any(x.startswith("PUT /rules/") for x in w), "no exceptions left: policy updated, exception list deleted")
check(exp)
write_file("allowlist.txt", open(f"{WORK}/allowlist.txt").read() + "sub.track7.example\n")
out, w = run("exception back", src)
ok(allow_list() and allow_list()["items"] == ["sub.track7.example"], "exception list recreated and referenced")
ok("skipped 1 invalid line" in out, "invalid allowlist line skipped with a warning")

write_file("denylist.txt", "my-tracker.example.net\n*.telemetry.example.org\nad00007.track7.example\nnew1.ads.example\n")
exp2 = sorted(set(exp) | {"my-tracker.example.net", "telemetry.example.org"})
out, w = run("denylist (new, wildcard, already-in-OISD, allowlisted)", src)
check(exp2)
ok("1 denylist entries are also allowlisted" in out, "allowlist wins over denylist, with a warning")

victim = own_lists()[3]
del L[victim["id"]]
out, w = run("drift: list deleted in dashboard", src)
check(exp2)
ok("drifted" in out, "drift detected and repaired")

victim = own_lists()[5]
swapped = victim["items"][0]
victim["items"][0] = "swapped-in-dashboard.example"    # same count, different content
out, w = run("content swapped in dashboard, normal run", src)
ok("No changes" in out and "swapped-in-dashboard.example" in victim["items"], "quick check misses a same-count swap (expected)")
n = int(re.search(r"\d+$", victim["name"]).group()) % 6
out, w = run("part check: a part without the edited list", src, FULL_CHECK="", CHECK_PART=(n + 1) % 6)
block_reads = lambda: [c for c in STATE["calls"] if c.endswith("/items") and not (allow_list() and allow_list()["id"] in c)]
reads = block_reads()
ok("compared part" in out and "all match" in out and not w and "swapped-in-dashboard.example" in victim["items"]
   and 0 < len(reads) <= len(own_lists()) // 6 + 1, f"part check read only {len(reads)} of {len(own_lists())} lists, no writes")
row = log_rows()[0]
ok("✅ no changes" in row and f"part {(n + 1) % 6 + 1}/6: " in row and "all match" in row and "| local |" in row,
   "sync log: clean part check recorded")
out, w = run("part check: the part with the edited list", src, FULL_CHECK="", CHECK_PART=n)
ok("edited outside this sync" in out and "1 unwanted domain." in out, "part check finds the dashboard edit and repairs it")
row = log_rows()[0]
ok("removed 1 unwanted: swapped-in-dashboard.example" in row and f"re-added 1 missing: {swapped}" in row
   and "found 1 unwanted domain, so compared all" in row and "✅ synced, verified" in row,
   "sync log: the repair is recorded with the domain names")
check(exp2)
parts = []
for part in range(6):
    run(f"part check {part + 1}/6", src, FULL_CHECK="", CHECK_PART=part)
    parts += block_reads()
ok(len(parts) == len(set(parts)) == len(own_lists()), "the 6 parts together compare every list exactly once")
victim = own_lists()[7]
victim["items"][0] = "swapped-again.example"
out, w = run("full check on request", src, FULL_CHECK="true")
ok("Full check" in out, "FULL_CHECK=true compares every domain at once")
check(exp2)

src_dry = src + ["dry-run-only.example"]
before = {k: list(v["items"]) for k, v in L.items()}
rows_before = len(log_rows())
list_before = open(f"{WORK}/oisd_small_domainswild2.txt").read()
out, w = run("dry run with a pending change", src_dry, DRY_RUN="true")
ok(len(log_rows()) == rows_before, "sync log: dry runs add no row")
ok(not w, "dry run made zero writes")
ok(open(f"{WORK}/oisd_small_domainswild2.txt").read() == list_before, "dry run leaves the repo's domains list alone")
ok({k: v["items"] for k, v in L.items()} == before, "Cloudflare unchanged after dry run")
ok("would be" in out and "Dry run" in out and not STATE["hc"], "dry run reports the plan and skips healthchecks")

STATE["lossy"] = True
src3 = src + ["lost-entry.example", "second.example"]
out, w = run("verification catches silent data loss", src3, expect_ok=False)
ok("Verification after sync failed" in out and STATE["hc"][-1] == "/fail", "failed verification fails the run and the healthcheck")
STATE["lossy"] = False
exp3 = sorted(set(exp2) | {"lost-entry.example", "second.example"})
out, w = run("next run repairs it", src3)
check(exp3)

src4 = [d for i, d in enumerate(src3) if i % 20 != 0]
exp4 = [d for d in exp3 if d in set(src4) or d in {"my-tracker.example.net", "telemetry.example.org"}]
out, w = run("big spread-out removal -> repack", src4)
check(exp4)
ok("repack" in out, "fragmented lists repacked")

out, w = run("truncated download refused", src4[:500], expect_ok=False)
ok("❌ failed: Download looks broken" in log_rows()[0], "sync log: failed runs are recorded too")
rows_before = len(log_rows())
run("sync log keeps only the newest rows", src4, LOG_ROWS="5")
ok(rows_before > 5 and len(log_rows()) == 5 and "✅" in log_rows()[0], "sync log trimmed to the newest LOG_ROWS rows")
check(exp4)

out, w = run("tripwire: source blocks googleapis.com", src4 + ["googleapis.com"], expect_ok=False)
ok("would block critical domain(s): googleapis.com" in out and not w, "critical domain stops the run before any write")
out, w = run("tripwire: parent of a critical domain", src4 + ["one.one.one"], expect_ok=False)
ok("one.one.one" in out and not w, "a parent of a critical domain also trips it")
out, w = run("tripwire: bare TLD", src4 + ["com"], expect_ok=False)
ok("critical domain(s): com" in out and not w, "a bare TLD that covers a critical domain trips it")
write_file("denylist.txt", open(f"{WORK}/denylist.txt").read() + "github.com\n")
out, w = run("tripwire: critical domain in denylist", src4, expect_ok=False)
ok("denylist.txt would block critical domain(s): github.com" in out and not w, "denylist can't block a critical domain")
write_file("denylist.txt", open(f"{WORK}/denylist.txt").read().replace("github.com\n", ""))
out, w = run("invalid source entries skipped", src4 + ["bad domain.example", "-lead.example", "*.wild.example", "192.168.1.10"])
ok("Source: skipped 4 invalid entries" in out, "invalid source entries (an IP address too) skipped with a warning, upload succeeds")
check(exp4)

STATE["truncate_next"] = 1
out, w = run("API response cut off mid-body", src4)
ok(STATE["truncate_next"] == 0 and "No changes" in out, "a truncated response (IncompleteRead) is retried, not fatal")

pol = lambda: next(r for r in R.values() if r["name"] == "Block ads")
pol()["enabled"] = False
out, w = run("policy disabled in the dashboard", src4)
ok("policy is disabled in Cloudflare" in out and pol()["enabled"] is False and "policy is disabled" in log_rows()[0],
   "a disabled policy is warned about (and logged), and left as the user set it")
pol()["enabled"] = True
pol()["action"] = "allow"
out, w = run("policy action changed in the dashboard", src4)
ok(pol()["action"] == "block" and "Verified" in out, "a policy no longer set to block is repaired and verified")
check(exp4)

victim = own_lists()[2]
victim["items"][0] = "Mixed.Case-Edit.example"
out, w = run("mixed-case entry added in the dashboard", src4, FULL_CHECK="true")
ok(all(v != "Mixed.Case-Edit.example" for l in own_lists() for v in l["items"]), "a mixed-case dashboard entry is removed")
check(exp4)

for lid in [l["id"] for l in own_lists()]:
    del L[lid]
for rid in [k for k, r in R.items() if r["name"] == "Block ads"]:
    del R[rid]
out, w = run("first upload into an empty account (repo list already there)", src4)
row = log_rows()[0]
ok("Nothing in Cloudflare yet" in out and "none (first upload)" in row and "re-added" not in row,
   "a first upload isn't logged as tens of thousands of repairs")
check(exp4)

p = subprocess.run([sys.executable, "-I", "-c", "import sys; sys.path.insert(0, sys.argv[1]); import block_ads as b; "
                    "b.set_output('k', 'line one\\nline two'); print(b.days_until('2099-01-01')[0] > 0, b.days_until('soon')[0])",
                    os.path.join(HERE, "..")], cwd=WORK, capture_output=True, text=True,
                   env={**BASE_ENV, "GITHUB_OUTPUT": f"{WORK}/out2.txt"})
ok(open(f"{WORK}/out2.txt").read() == "k=line one line two\n" and p.stdout.strip().splitlines()[-1] == "True None",
   "outputs stay on one line; a date-only token expiry is read")

soon = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
STATE["token_expires"] = soon
gh_soon = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=11)).strftime("%Y-%m-%d %H:%M:%S UTC")
out, w = run("tokens about to expire", src4, GH_TOKEN_EXPIRES=gh_soon)
ok("Cloudflare API token expires in 4 days" in out or "Cloudflare API token expires in 5 days" in out, "Cloudflare token expiry warned")
ok("GitHub token in the block-ads-cron Worker expires in" in out, "GitHub token expiry warned")
ok(STATE["hc"][-1] == "/fail", "token within 7 days fails the healthcheck so you get an alert")
STATE["token_expires"] = None
out, w = run("started by the Worker because OISD changed", src4, GITHUB_EVENT_NAME="workflow_dispatch",
             TRIGGER_REASON="OISD changed", GH_TOKEN_EXPIRES="2030-01-01 00:00:00 UTC")
ok("| Worker (OISD changed) |" in log_rows()[0], "sync log shows why the Worker started the run")

# Account full of unused lists: delete only what's needed, never one a policy uses
for n in range(200):
    lid = f"10000000-0000-0000-0000-{n:012d}"
    L[lid] = {"id": lid, "name": f"Junk_{n}", "type": "DOMAIN", "items": [f"y{n}.com"], "created_at": f"2026-01-{n % 28 + 1:02d}"}
others_before = len(L) - len(own_lists())
out, w = run("account full of unused lists", src4 + ["zz-extra.example"])
check(sorted(set(exp4) | {"zz-extra.example"}))
ok(all(f"00000000-0000-0000-0000-00000000000{i}" in L for i in range(5)) and "99999999-0000-0000-0000-000000000000" in L,
   "lists used by the Whitelist policy kept")
ok(len(L) == LIMIT, f"deleted exactly {others_before - (len(L) - len(own_lists()))} unused lists to fit {LIMIT}")

# Full of lists that policies use -> trim, stable across runs
for lid in [k for k, l in L.items() if l["name"].startswith("Junk_")]:
    del L[lid]
for n in range(1, LIMIT - 30):
    lid = f"30000000-0000-0000-0000-{n:012d}"
    L[lid] = {"id": lid, "name": f"Used {n}", "type": "DOMAIN", "items": [f"u{n}.com"], "created_at": "2026-02-01"}
    R[f"u{n}"] = {"id": f"u{n}", "name": f"Used {n}", "action": "allow", "filters": ["dns"], "traffic": f"any(dns.domains[*] in ${lid})"}
free = LIMIT - (len(L) - len(own_lists()))
out, w = run("full of lists in use -> trim", src4)
items = sorted(v for l in own_lists() for v in l["items"])
ok(len(items) == free * 1000, f"uploaded {len(items):,} domains into the {free} free slots")
out, w = run("trimmed state stays stable", src4)
ok(not w and sorted(v for l in own_lists() for v in l["items"]) == items, "same domains kept, no writes")

# commit_list.sh: push race with a concurrent push to main
def git(cwd, *args, check=True):
    return subprocess.run(["git", "-c", "init.defaultBranch=main", *args], cwd=cwd, capture_output=True, text=True, check=check)


def race(conflict):
    root = tempfile.mkdtemp(prefix="block-ads-git-")
    git(root, "init", "-q", "--bare", "origin.git")
    git(root, "clone", "-q", "origin.git", "seed")
    seed = f"{root}/seed"
    git(seed, "config", "user.email", "t@t"); git(seed, "config", "user.name", "t")
    for f, text in (("oisd_small_domainswild2.txt", "a.example\n"), ("allowlist.txt", "# allow\n")):
        open(f"{seed}/{f}", "w").write(text)
    git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "init"); git(seed, "push", "-q", "origin", "HEAD:main")
    git(root, "clone", "-q", "--depth=1", f"file://{root}/origin.git", "runner")   # like actions/checkout
    runner = f"{root}/runner"
    open(f"{runner}/oisd_small_domainswild2.txt", "w").write("a.example\nb.example\n")   # the sync's change
    other = "oisd_small_domainswild2.txt" if conflict else "allowlist.txt"
    open(f"{seed}/{other}", "w").write("zzz.example\n")                                   # someone pushes meanwhile
    git(seed, "commit", "-q", "-am", "concurrent edit"); git(seed, "push", "-q", "origin", "HEAD:main")
    p = subprocess.run(["bash", os.path.join(HERE, "..", "commit_list.sh")], cwd=runner, capture_output=True, text=True,
                       env={"PATH": os.environ.get("PATH", ""), "HOME": root, "COMMIT_MSG": "Update domains list: +1 / -0 (2)", "RETRY_DELAY": "0"})
    log = git(root, "--git-dir=origin.git", "log", "--format=%s", "main").stdout.split("\n")
    return p, log, git(root, "--git-dir=origin.git", "show", "main:oisd_small_domainswild2.txt").stdout


p, log, _ = race(conflict=False)
ok(p.returncode == 0 and log[:2] == ["Update domains list: +1 / -0 (2)", "concurrent edit"],
   "push race: list commit rebased on top of a concurrent push and pushed")
p, log, listed = race(conflict=True)
ok(p.returncode == 0 and log[:2] == ["Update domains list: +1 / -0 (2)", "concurrent edit"] and listed == "a.example\nb.example\n"
   and "Kept this run's" in p.stdout, "push race on the list itself: this run's list (what Cloudflare holds) wins")

# commit_list.sh: the sync log
HEADER = "# Sync log\n\n| Time (UTC) | Run |\n|---|---|\n"


def log_repo():
    root = tempfile.mkdtemp(prefix="block-ads-git-")
    git(root, "init", "-q", "--bare", "origin.git")
    git(root, "clone", "-q", "origin.git", "seed")
    seed = f"{root}/seed"
    git(seed, "config", "user.email", "t@t"); git(seed, "config", "user.name", "t")
    for f, text in (("oisd_small_domainswild2.txt", "a.example\n"), (".gitattributes", open(os.path.join(HERE, "..", ".gitattributes")).read()),
                    ("sync_log.md", HEADER + "| 2026-01-01 00:23 | old |\n")):
        open(f"{seed}/{f}", "w").write(text)
    git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "init"); git(seed, "push", "-q", "origin", "HEAD:main")
    git(root, "clone", "-q", "--depth=1", f"file://{root}/origin.git", "runner")
    return root, seed, f"{root}/runner"


def commit_list(runner, root, **env):
    return subprocess.run(["bash", os.path.join(HERE, "..", "commit_list.sh")], cwd=runner, capture_output=True, text=True,
                          env={"PATH": os.environ.get("PATH", ""), "HOME": root, "RETRY_DELAY": "0", **env})


def show(root, what):
    return git(root, "--git-dir=origin.git", *what).stdout


root, seed, runner = log_repo()
open(f"{runner}/oisd_small_domainswild2.txt", "w").write("a.example\nb.example\n")     # written before the sync failed
open(f"{runner}/sync_log.md", "w").write(HEADER + "| 2026-01-02 00:23 | failed |\n| 2026-01-01 00:23 | old |\n")
p = commit_list(runner, root, SYNC_OK="false", COMMIT_MSG="Update domains list: +1 / -0 (2)", LOG_MSG="Sync log: failed: boom")
ok(p.returncode == 0 and show(root, ("log", "-1", "--format=%s", "main")).strip() == "Sync log: failed: boom"
   and show(root, ("show", "main:oisd_small_domainswild2.txt")) == "a.example\n" and "failed" in show(root, ("show", "main:sync_log.md")),
   "failed sync: only the log is committed, never the unsynced domains list")

root, seed, runner = log_repo()
open(f"{runner}/oisd_small_domainswild2.txt", "w").write("a.example\nb.example\n")
open(f"{runner}/sync_log.md", "w").write(HEADER + "| 2026-01-02 06:23 | mine |\n| 2026-01-01 00:23 | old |\n")
open(f"{seed}/sync_log.md", "w").write(HEADER + "| 2026-01-02 00:23 | theirs |\n| 2026-01-01 00:23 | old |\n")   # another run's row
git(seed, "commit", "-q", "-am", "Sync log: no changes"); git(seed, "push", "-q", "origin", "HEAD:main")
p = commit_list(runner, root, SYNC_OK="true", COMMIT_MSG="Update domains list: +1 / -0 (2)", LOG_MSG="Sync log: synced")
merged = show(root, ("show", "main:sync_log.md"))
ok(p.returncode == 0 and "| mine |" in merged and "| theirs |" in merged and merged.count("| old |") == 1
   and show(root, ("log", "-1", "--format=%s", "main")).strip() == "Update domains list: +1 / -0 (2)",
   "two runs' log rows both kept when their pushes race (union merge), list committed with its message")

# commit_list.sh: GitHub unreachable -> retried as a network error (no rebase), fails cleanly
root = tempfile.mkdtemp(prefix="block-ads-git-")
git(root, "init", "-q", "runner")
runner = f"{root}/runner"
open(f"{runner}/oisd_small_domainswild2.txt", "w").write("a.example\n")
git(runner, "remote", "add", "origin", f"file://{root}/missing.git")
p = subprocess.run(["bash", os.path.join(HERE, "..", "commit_list.sh")], cwd=runner, capture_output=True, text=True,
                   env={"PATH": os.environ.get("PATH", ""), "HOME": root, "RETRY_DELAY": "0", "GIT_TIMEOUT": "10"})
ok(p.returncode == 1 and p.stdout.count("Push failed (GitHub unreachable") == 5 and "rebasing" not in p.stdout
   and "Push still failing after 5 attempts" in p.stdout, "unreachable GitHub: 5 bounded retries, no rebase, clean failure")

# block_ads_delete.sh: exact names only, dry run first
dl_env = {"PATH": os.environ.get("PATH", ""), "API_TOKEN": "t", "ACCOUNT_ID": "acct", "CF_API_BASE": BASE_ENV["CF_API_BASE"]}
STATE["page_size"] = 10   # make the delete script page through the listings
before = set(L)
p = subprocess.run(["bash", os.path.join(HERE, "..", "block_ads_delete.sh")], cwd=WORK, capture_output=True, text=True, env=dl_env)
ok(p.returncode == 0 and set(L) == before and "Dry run" in p.stdout, "delete script dry run deletes nothing")
p = subprocess.run(["bash", os.path.join(HERE, "..", "block_ads_delete.sh"), "--yes"], cwd=WORK, capture_output=True, text=True, env=dl_env)
ok(p.returncode == 0 and not own_lists() and not allow_list() and not [r for r in R.values() if r["name"] == "Block ads"],
   "delete script removed every 'Block ads - NNN' list, the exception list and the policy")
ok("99999999-0000-0000-0000-000000000000" in L and "wl" in R, "delete script kept 'Block ads exceptions' and other policies")
ok(len(L) > 10, f"delete script read all {len(L)} remaining lists across pages of 10")
STATE["page_size"] = None

print(f"\nALL {passed} CHECKS PASSED")
