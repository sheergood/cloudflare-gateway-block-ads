# Cloudflare Gateway Block Ads
A GitHub Actions script to automatically create and update Cloudflare Zero Trust Gateway ad blocking lists and policy.

The script works by periodically downloading the [OISD](https://oisd.nl/) small blocklist, splitting it into smaller chunks, uploading it to Cloudflare as multiple Domains lists, and then creating a policy that blocks all traffic to the domains in the lists.

A Cloudflare Worker ([`worker/block-ads-cron.js`](worker/block-ads-cron.js)) checks OISD every hour and starts a run when the list changed, so updates reach Cloudflare within about an hour; when OISD is quiet it still starts one every 6 hours. (The workflow has no GitHub `schedule:` because GitHub disables scheduled workflows on forks.) Each run only patches the lists whose contents actually changed, usually a handful of API calls. If the Cloudflare side drifts (for example a list is deleted in the dashboard), the next run repairs it automatically.

Each run writes a summary (domains added/removed, lists patched, free list slots) to its page in the Actions tab.

## Setup

### Cloudflare
First, you should ensure you have a Cloudflare account with a Zero Trust subscription. The free plan is sufficient for this script. You can sign up at [https://dash.cloudflare.com/sign-up/teams](https://dash.cloudflare.com/sign-up/teams).

You will then need to create a Cloudflare API token with the `Account.Zero Trust` permission. You can do this at [https://dash.cloudflare.com/profile/api-tokens](https://dash.cloudflare.com/profile/api-tokens).

You will also need to find your Cloudflare account ID. You can find this by going to the "Account Home" page in the Cloudflare dashboard and copying the account ID from the URL. It should be a 32 character string of letters and numbers.

Please take note of the API token and account ID for use in the next step.

### GitHub
Next you should make a fork of this project on GitHub. You can do this by clicking the "Fork" button in the top right of the page.

Next you must input the Cloudflare API token into your GitHub fork as a secret. You can do this by going to the "Settings" tab of your fork, then under the "Secrets and variables" dropdown in the sidebar, click "Actions". Click the "New repository secret" button and add a secret with the name `API_TOKEN` and the value of your Cloudflare API key. Create another secret with the name `ACCOUNT_ID` and the value of your Cloudflare account ID. 

Finally, you should ensure the GitHub actions are enabled for your fork. You can do this by going to the "Settings" tab of your fork, then under the "Actions" dropdown in the sidebar, click "General". Ensure the all actions and reusable workflows are permitted, and that workflow has read and write permissions.

### Trigger (Cloudflare Worker)
GitHub's own schedule is unreliable on forks, so runs are started by a small Cloudflare Worker, [`worker/block-ads-cron.js`](worker/block-ads-cron.js). It checks OISD every hour and starts a run when the list changed, and at least every 6 hours.
1. Create a fine-grained GitHub token at github.com/settings/personal-access-tokens: access to this repository only, permission **Actions: Read and write**.
2. In Cloudflare: **Workers & Pages → Create → Worker**, name it `block-ads-cron`, and replace its code with `worker/block-ads-cron.js`.
3. **Storage & Databases → KV → Create** a namespace (for example `block-ads-cron-state`). In the Worker's **Settings → Bindings**, add it as a KV binding named `STATE`.
4. In the Worker's **Settings → Variables and Secrets**, add:
   - `GH_TOKEN` (secret): the token from step 1
   - `GH_REPO` (text, optional): `your-name/your-fork`, if it isn't `sheergood/cloudflare-gateway-block-ads`
   - `HC_PING_URL` (secret, optional): your healthchecks.io ping URL, so a failed trigger alerts you at once
5. In **Settings → Trigger events**, add a cron trigger: `23 * * * *`.

After that, a push to main that changes `worker/block-ads-cron.js` deploys it (once the tests pass). Only the code is uploaded; the bindings, secrets and cron trigger stay as they are. This needs a Cloudflare token with **Account → Workers Scripts → Edit**: add that permission to `API_TOKEN`, or save a separate token that has it as the `WORKER_DEPLOY_TOKEN` secret. Without it the deploy job fails with a message saying so, and the sync still runs. To deploy by hand: `CF_TOKEN=... ACCOUNT_ID=... worker/deploy.sh`.

## Usage

### Force a resync
Actions → **Block ads update** → **Run workflow**, tick **force**.

### Unblock a domain
Add it to `allowlist.txt` and commit. Its subdomains are unblocked too. The push starts a run that removes it from Cloudflare, usually within a minute: a push that only changes `allowlist.txt` or `denylist.txt` skips the tests, since no code changed.

Gateway blocks every subdomain of a blocked domain, so allowlisting `sub.tracker.com` while `tracker.com` is on the blocklist needs more than removing it from the lists. The run puts such entries in a list named `Block ads - Allow`, and the "Block ads" policy skips anything in it (`not(any(dns.domains[*] in $Allow)) and (...)`). `tracker.com` itself stays blocked. The list is created when the first such entry appears and deleted when the last one goes. It only exempts the entry from "Block ads"; other policies (Cloudflare Security, for example) still apply.

### Block extra domains
Add them to `denylist.txt` and commit. They're blocked on top of the OISD list, subdomains included. If a domain is in both files, `allowlist.txt` wins.

### Preview changes without applying them
Actions → **Block ads update** → **Run workflow**, tick **Dry run**. The run summary lists every change it would make. Nothing in Cloudflare or the repo is changed.

### Safety checks on every run
- The tests (`tests/test_sync.py` against a mock Cloudflare API, and `tests/test_worker.mjs` for the cron Worker) run on every pull request and every push to main. If they fail on a push, that sync doesn't run. Worker-triggered runs skip them, since their code already passed, and so do pushes that only change `allowlist.txt` or `denylist.txt`.
- If the "Block ads" policy is disabled in Cloudflare, every run warns (it's left as you set it). If its action is changed from block, the run changes it back.
- After syncing, the script reads Cloudflare back and checks the list count, domain count and policy. A mismatch fails the run, and the next run repairs it.
- The run stops before touching Cloudflare if the downloaded list would block a critical domain (google.com, cloudflare.com, github.com and others listed in `CRITICAL_DOMAINS` in `block_ads.py`). That usually means the source is broken or has been tampered with.
- Only lists named exactly `Block ads - 001`, `Block ads - 002` and so on (and `Block ads - Allow`) are managed. Your other lists are never changed, even if their names contain "Block ads".
- If you push while a run is in progress, the run rebases its list commit onto yours and retries the push.
- Every page of API results is read. If the API returns an incomplete listing, the run stops before changing anything.
- Requests are paced under Cloudflare's 600 per minute limit. If a rate limit is hit anyway, the run waits as long as Cloudflare asks and then continues.
- Every domain in Cloudflare is compared, not just the counts, so an edit made in the dashboard is repaired. The work is spread out: each run compares one of 6 parts of the lists, in rotation, so every list is compared every 36 hours. To compare everything at once, run the workflow with **full check** ticked.
- `sync_log.md` keeps one row per run (the last 500, failed runs included): what changed, what was compared, and any repairs with the domain names. After a failed sync only the log is committed, never the domains list.
- Commits are labelled with what changed, for example `Update domains list: +118 / -2 (63,828)`.

### Token expiry warnings
Each run checks when the Cloudflare `API_TOKEN` expires. The `block-ads-cron` Worker also passes in its GitHub token's expiry date. A warning appears 14 days before either one expires. From 7 days out, the healthchecks.io check is marked failed, so you get an alert.

### Get alerted if syncing stops (recommended)
GitHub does not notify you when scheduled runs silently stop. To catch that:
1. Create a free check at [healthchecks.io](https://healthchecks.io) with period **6 hours** and grace **2 hours** (room for the Worker's retry an hour later), and add your email or Telegram as an integration.
2. Add its ping URL as a repository secret named `HC_PING_URL`.

Every successful run pings it, failures ping `/fail`, and if no ping arrives in time you get an alert. If the secret isn't set, the ping is skipped.

### When the account runs out of list slots
The script allows up to 140 Gateway lists (`MAX_LISTS` in `block_ads.py`) and warns at 126. Cloudflare documents a limit of 100 lists per account, but this account has held 147 at once, so the real limit is higher and unknown; 140 stays under what has been seen to work. If the blocklist needs more slots than are free, it:
1. Deletes **DOMAIN lists that no Gateway policy uses** (for example leftovers from other tools), oldest first, and only as many as it needs. Lists that any policy uses are never touched.
2. If it still doesn't fit, it uploads as many domains as fit. The same subset is kept on every run, and the run summary shows a warning.

### Remove everything
Run `block_ads_delete.sh` locally with `API_TOKEN` and `ACCOUNT_ID` set: first as a dry run, then with `--yes`. If you set up the DNS dashboard, delete the `dns-dashboard` Worker and its Access application in the Cloudflare dashboard too.

## DNS dashboard
A private NextDNS-style page for your Gateway DNS traffic, served by its own Worker (`dashboard/`) on a domain of yours (e.g. `https://dns.example.com`) or at `https://dns-dashboard.<your-subdomain>.workers.dev`. It shows:
- totals, the blocked share and the change from the previous period;
- the last 60 minutes in 5-minute steps, with the names blocked most recently;
- queries and block rate over time, and the busiest hours of the day and week in your own time zone;
- top resolved and blocked domains and top sites, with site icons;
- what the lookups were for: categories (social, video, ads and tracking, and so on, from a built-in list of well-known sites), the apps Cloudflare recognised, and the share going to Google, Apple, Meta, Amazon and Microsoft;
- the rules that acted, devices (Gateway DNS locations), encryption, source countries and the countries your sites are hosted in;
- a moving world map behind the headline number: a line from the country each query came from to the country of the first address in its answer, with blocked queries held at a ring around the country they started in. Point at a country for its numbers.

It covers the last 24 hours, 7, 14 or 30 days. Cloudflare keeps these logs for 31 days, so ranges up to 14 days are compared with the period before them and 30 days is not.

The page follows your system's light or dark setting; the buttons in its top bar switch the theme and the background colours, and your choice is remembered in that browser. The last button signs you out of Cloudflare Access (press it twice: the first press turns it red).

**How it works.**
- One Cloudflare GraphQL Analytics request loads every number on the page. The answer is reused for 5 minutes, well inside Cloudflare's limit of 300 GraphQL requests per 5 minutes.
- Nothing is stored: the numbers always come from Cloudflare's own logs.
- Country flags use the system's own emoji. Where there are none, as on Windows, the page uses the Twemoji flag font (© Twitter and contributors, CC BY 4.0), downloaded from npm at deploy time, checked against a pinned hash and served by the Worker.
- Site icons come from DuckDuckGo's icon service through the Worker, so DuckDuckGo sees site names but not your address. A site without an icon shows its first letter.
- The map is drawn from `dashboard/geo.js`, a 6 KB file of land dots and country positions made from Natural Earth data by `dashboard/make-geo.mjs`. It is country-level: the logs name countries, not cities, and an address's country is where it is registered, so sites on worldwide networks often show as the United States.
- The icon in the browser tab is drawn by the page: its orange arc is the share of queries blocked.
- d3 is downloaded from npm at deploy time, checked against a pinned hash and served by the Worker, so the page loads nothing from other sites.
- It runs on the Workers free plan.

**It stays private.**
- The page shows which sites your devices look up, so the Worker serves nothing until Cloudflare Access protects it.
- It also checks the Access login token on every request.
- Preview URLs are turned off, so there's no way around Access.

### Setup
1. **Analytics token.** Create a token (My Profile → API Tokens → Create Token → Custom token) with **Account → Account Analytics → Read** for your account. Save it as the repository secret `DASHBOARD_ANALYTICS_TOKEN`. The deploy saves it as the Worker's `CF_API_TOKEN` secret.
2. **First deploy.** Run **Actions → Dashboard → Run workflow**. Merging a change to `dashboard/` also deploys. This creates the `dns-dashboard` Worker, using the same `WORKER_DEPLOY_TOKEN` as the cron Worker. Until step 4 it shows only a setup notice.
3. **Pick an address and protect it with Access.** Do either a or b.
   - **a. Your own domain (recommended).**
     1. In **Zero Trust → Access → Applications**, add a **Self-hosted** application for the hostname, e.g. `dns.example.com`. Give it a policy that allows only your email.
     2. Then attach the hostname in **Workers & Pages → dns-dashboard → Settings → Domains & Routes → Add → Custom domain**. Cloudflare creates the DNS record and certificate.
     3. Set the repository variable `DASHBOARD_WORKERS_DEV` to `false` so the workers.dev address is turned off.
   - **b. workers.dev.** In **Workers & Pages → dns-dashboard → Settings → Domains & Routes**, select **Enable Cloudflare Access** for `workers.dev`. Then select **Manage Cloudflare Access** and make sure the policy allows only your email.

   Either way, copy the Access application's **Application Audience (AUD) Tag**.
4. **Tell the Worker.** Add two repository secrets (Settings → Secrets and variables → Actions → **Secrets**). They're secrets so the public Actions logs don't show them:
   - `DASHBOARD_ACCESS_TEAM`: your team domain, e.g. `myteam.cloudflareaccess.com` (Zero Trust → Settings).
   - `DASHBOARD_ACCESS_AUD`: the AUD tag from step 3.

   Then run the Dashboard workflow again. Open the address and sign in with the one-time PIN Access emails you.

Deploys keep the custom domain, the Access settings and the token secret as they are. They change them only when the matching secret or variable is set. The deploy log prints how many addresses the dashboard has, never the hostnames.

The tests (`tests/test_dashboard.mjs`) mock Cloudflare, Access and DuckDuckGo. They run on every pull request and push that changes the dashboard.
