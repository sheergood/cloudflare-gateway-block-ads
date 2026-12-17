#!/usr/bin/env bash
# Deploy the DNS dashboard (dashboard/) as the dns-dashboard Worker.
#
# Needs a Cloudflare API token with Account → Workers Scripts → Edit (CF_TOKEN) and ACCOUNT_ID.
# Optional:
#   ACCESS_TEAM, ACCESS_AUD  Cloudflare Access team domain and application AUD tag. When not given,
#                            the values the Worker already has are kept.
#   ANALYTICS_TOKEN          a token with Account → Account Analytics → Read, saved as the Worker's
#                            CF_API_TOKEN secret. When not given, the secret it has is kept.
#   WORKERS_DEV              true or false: serve on workers.dev. When not given, it stays as it is
#                            (on for a new Worker). Custom domains are kept as they are.
# Usage: CF_TOKEN=xxx ACCOUNT_ID=yyy dashboard/deploy.sh
set -euo pipefail

: "${CF_TOKEN:?CF_TOKEN is not set}"
: "${ACCOUNT_ID:?ACCOUNT_ID is not set}"
NAME="${WORKER_NAME:-dns-dashboard}"
DIR="$(cd "$(dirname "$0")" && pwd)"
BASE="${CF_API_BASE:-https://api.cloudflare.com/client/v4}"
API="$BASE/accounts/${ACCOUNT_ID}/workers/scripts/${NAME}"
REGISTRY="${NPM_REGISTRY:-https://registry.npmjs.org}"
D3_VERSION=7.9.0
D3_SHA384=CjloA8y00+1SDAUkjs099PVfnY2KmDC2BZnws9kh8D/lX1s46w6EPhpXdqMfjK6i
FLAGS_VERSION=0.1.10
FLAGS_SHA384=khwRTemzZWkDYZ9+Z+cL4KGye7omQSt25J1/RiIDQl66s74qnxoR5tJ2//QPJTDH
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

cf() {  # cf METHOD URL OUT [curl args...]: prints the HTTP status
    local method=$1 url=$2 out=$3 code; shift 3
    code=$(curl -sS --retry 3 --retry-all-errors -o "$out" -w '%{http_code}' -X "$method" "$url" -H "Authorization: Bearer ${CF_TOKEN}" "$@") || code=000
    echo "$code"
}
fail() {  # fail STEP STATUS FILE
    echo "::error::$1 failed (HTTP $2): $(jq -c '.errors' "$3" 2>/dev/null || head -c 500 "$3" 2>/dev/null)"
    if [ "$2" = 403 ] || [ "$2" = 401 ]; then
        echo "::error::The token needs Account → Workers Scripts → Edit (the WORKER_DEPLOY_TOKEN secret, or API_TOKEN)."
    fi
    exit 1
}
ok() { case "$1" in 2??) [ "$(jq -r '.success' "$2" 2>/dev/null)" = true ];; *) false;; esac; }

# d3, served by the Worker itself so the page loads nothing from other sites. Checked against a
# pinned hash, so a changed package can't slip in.
curl -sS --retry 3 --retry-all-errors -f -o "$TMP/d3.tgz" "$REGISTRY/d3/-/d3-${D3_VERSION}.tgz"
tar -xzf "$TMP/d3.tgz" -C "$TMP" package/dist/d3.min.js
got=$(openssl dgst -sha384 -binary "$TMP/package/dist/d3.min.js" | openssl base64 -A)
if [ "$got" != "$D3_SHA384" ]; then
    echo "::error::d3 ${D3_VERSION} from the npm registry doesn't match its pinned hash (got sha384-$got)"
    exit 1
fi

# The flag font, for systems with no flag emoji of their own (Windows). Same treatment as d3.
curl -sS --retry 3 --retry-all-errors -f -o "$TMP/flags.tgz" "$REGISTRY/country-flag-emoji-polyfill/-/country-flag-emoji-polyfill-${FLAGS_VERSION}.tgz"
tar -xzf "$TMP/flags.tgz" -C "$TMP" package/dist/TwemojiCountryFlags.woff2
got=$(openssl dgst -sha384 -binary "$TMP/package/dist/TwemojiCountryFlags.woff2" | openssl base64 -A)
if [ "$got" != "$FLAGS_SHA384" ]; then
    echo "::error::country-flag-emoji-polyfill ${FLAGS_VERSION} from the npm registry doesn't match its pinned hash (got sha384-$got)"
    exit 1
fi

# Keep the Access settings the Worker already has unless new ones are given
code=$(cf GET "$API/settings" "$TMP/settings.json")
current() { [ "$code" = 200 ] && jq -r --arg n "$1" '[.result.bindings[]? | select(.type == "plain_text" and .name == $n) | .text][0] // empty' "$TMP/settings.json" || true; }
ACCESS_TEAM="${ACCESS_TEAM:-$(current ACCESS_TEAM)}"
ACCESS_AUD="${ACCESS_AUD:-$(current ACCESS_AUD)}"

jq -n --arg account "$ACCOUNT_ID" --arg team "$ACCESS_TEAM" --arg aud "$ACCESS_AUD" '{
    main_module: "worker.js",
    compatibility_date: "2026-11-01",
    bindings: ([{type: "plain_text", name: "ACCOUNT_ID", text: $account}]
        + (if $team != "" then [{type: "plain_text", name: "ACCESS_TEAM", text: $team}] else [] end)
        + (if $aud != "" then [{type: "plain_text", name: "ACCESS_AUD", text: $aud}] else [] end)),
    keep_bindings: ["secret_text"],
    observability: {enabled: true}
}' > "$TMP/metadata.json"

code=$(cf PUT "$API" "$TMP/put.json" \
    -F "metadata=<$TMP/metadata.json;type=application/json" \
    -F "worker.js=@$DIR/worker.js;type=application/javascript+module;filename=worker.js" \
    -F "index.html=@$DIR/index.html;type=text/plain;filename=index.html" \
    -F "app.js.txt=@$DIR/app.js;type=text/plain;filename=app.js.txt" \
    -F "geo.js.txt=@$DIR/geo.js;type=text/plain;filename=geo.js.txt" \
    -F "flags.woff2=@$TMP/package/dist/TwemojiCountryFlags.woff2;type=application/octet-stream;filename=flags.woff2" \
    -F "d3.js.txt=@$TMP/package/dist/d3.min.js;type=text/plain;filename=d3.js.txt")
ok "$code" "$TMP/put.json" || fail "Worker upload" "$code" "$TMP/put.json"

if [ -n "${ANALYTICS_TOKEN:-}" ]; then
    # The token goes to curl on stdin, never into a file or onto a command line
    code=$(jq -n --arg t "$ANALYTICS_TOKEN" '{name: "CF_API_TOKEN", text: $t, type: "secret_text"}' \
        | cf PUT "$API/secrets" "$TMP/secret-put.json" -H "Content-Type: application/json" --data-binary @-)
    ok "$code" "$TMP/secret-put.json" || fail "Saving the CF_API_TOKEN secret" "$code" "$TMP/secret-put.json"
    echo "Saved the analytics token as the Worker's CF_API_TOKEN secret"
fi

# workers.dev: WORKERS_DEV=true/false turns it on or off; unset keeps it as it is (on for a new
# Worker). Preview URLs are always off, so every way in goes through Access.
was=$(cf GET "$API/subdomain" "$TMP/sub-now.json")
if [ -n "${WORKERS_DEV:-}" ]; then
    want=$([ "$WORKERS_DEV" = true ] && echo true || echo false)
elif [ "$was" = 200 ] && [ "$(jq -r '.result.enabled' "$TMP/sub-now.json" 2>/dev/null)" = false ]; then
    want=false
else
    want=true
fi
code=$(cf POST "$API/subdomain" "$TMP/sub.json" -H "Content-Type: application/json" --data "{\"enabled\": $want, \"previews_enabled\": false}")
ok "$code" "$TMP/sub.json" || fail "Setting the workers.dev address" "$code" "$TMP/sub.json"

# How many ways in: its custom domains (added once in the dashboard or the API; uploads leave them
# alone), and workers.dev when that's on. Only counts are printed, never hostnames: the Actions
# logs of a public repository are public.
cf GET "$BASE/accounts/${ACCOUNT_ID}/workers/domains?service=${NAME}" "$TMP/domains.json" >/dev/null
domains=$(jq -r '[.result[]?] | length' "$TMP/domains.json" 2>/dev/null || echo 0)
echo "Deployed $NAME: $(cat "$DIR/worker.js" "$DIR/index.html" "$DIR/app.js" "$DIR/geo.js" | sha256sum | cut -c1-16) (custom domains: $domains, workers.dev: $([ "$want" = true ] && echo on || echo off))"
[ "$domains" != 0 ] || [ "$want" = true ] || echo "::warning::$NAME has no address: add a custom domain, or set WORKERS_DEV=true (README, \"DNS dashboard\")."

code=$(cf GET "$API/secrets" "$TMP/secrets.json")
has_token=$(jq -r '[.result[]? | select(.name == "CF_API_TOKEN")] | length' "$TMP/secrets.json" 2>/dev/null || echo 0)
if [ -z "$ACCESS_TEAM" ] || [ -z "$ACCESS_AUD" ]; then
    echo "::warning::The dashboard shows only a setup notice until Cloudflare Access is on and ACCESS_TEAM and ACCESS_AUD are set (README, \"DNS dashboard\")."
fi
if [ "$has_token" = 0 ]; then
    echo "::warning::The dashboard has no CF_API_TOKEN secret yet: add the DASHBOARD_ANALYTICS_TOKEN secret and run the Dashboard workflow (README, \"DNS dashboard\")."
fi
