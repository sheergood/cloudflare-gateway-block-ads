#!/usr/bin/env bash
# Upload worker/block-ads-cron.js as the code of the block-ads-cron Worker, then read it back.
# Only the code changes: the .../content endpoint leaves the Worker's bindings (STATE, GH_TOKEN,
# HC_PING_URL...), its cron schedule and its settings as they are.
# Needs a Cloudflare API token with Account → Workers Scripts → Edit.
# Usage: CF_TOKEN=xxx ACCOUNT_ID=yyy worker/deploy.sh
set -euo pipefail

: "${CF_TOKEN:?CF_TOKEN is not set}"
: "${ACCOUNT_ID:?ACCOUNT_ID is not set}"
NAME="${WORKER_NAME:-block-ads-cron}"
FILE="$(cd "$(dirname "$0")" && pwd)/block-ads-cron.js"
API="${CF_API_BASE:-https://api.cloudflare.com/client/v4}/accounts/${ACCOUNT_ID}/workers/scripts/${NAME}"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

code=$(curl -sS --retry 3 --retry-all-errors -o "$TMP/put.json" -w '%{http_code}' -X PUT "$API/content" \
    -H "Authorization: Bearer ${CF_TOKEN}" \
    -F 'metadata={"main_module":"worker.js"};type=application/json' \
    -F "worker.js=@${FILE};type=application/javascript+module;filename=worker.js") || code=000
if [ "$code" != 200 ] || [ "$(jq -r '.success' "$TMP/put.json" 2>/dev/null)" != true ]; then
    echo "::error::Worker upload failed (HTTP $code): $(jq -c '.errors' "$TMP/put.json" 2>/dev/null || head -c 500 "$TMP/put.json")"
    if [ "$code" = 403 ] || [ "$code" = 401 ]; then
        echo "::error::The token needs Account → Workers Scripts → Edit: add it to API_TOKEN, or save a token that has it as the WORKER_DEPLOY_TOKEN secret."
    fi
    exit 1
fi

# The live code must now be this file (the API returns it inside a multipart envelope)
curl -sS --retry 3 --retry-all-errors -f -o "$TMP/live" "$API/content/v2" -H "Authorization: Bearer ${CF_TOKEN}"
if ! python3 -I -c 'import sys; sys.exit(open(sys.argv[2], "rb").read() not in open(sys.argv[1], "rb").read())' "$TMP/live" "$FILE"; then
    echo "::error::Uploaded, but the code Cloudflare returns is not this file"
    exit 1
fi
echo "Deployed $NAME: $(sha256sum "$FILE" | cut -c1-16) (code only; bindings and schedule unchanged)"
