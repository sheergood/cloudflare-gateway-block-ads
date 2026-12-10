#!/usr/bin/env bash
# Remove the "Block ads" policy and every "Block ads" list (and "Block ads - Allow") from Cloudflare Gateway.
# Usage:  API_TOKEN=xxx ACCOUNT_ID=yyy ./block_ads_delete.sh          (dry run)
#         API_TOKEN=xxx ACCOUNT_ID=yyy ./block_ads_delete.sh --yes    (delete)
set -euo pipefail

PREFIX="Block ads"
MAX_RETRIES=5
: "${API_TOKEN:?API_TOKEN is not set}"
: "${ACCOUNT_ID:?ACCOUNT_ID is not set}"
command -v jq >/dev/null || { echo "jq is required"; exit 1; }

API="${CF_API_BASE:-https://api.cloudflare.com/client/v4}/accounts/${ACCOUNT_ID}/gateway"
cf() { curl -sSfL --retry "$MAX_RETRIES" --retry-all-errors -X "$1" "$API$2" \
          -H "Authorization: Bearer ${API_TOKEN}" -H "Content-Type: application/json"; }

# Every page of a listing, as one JSON array
get_all() {
    local page=1 all='[]' resp total
    while :; do
        resp=$(cf GET "$1?page=$page")
        # via stdin, not --argjson: one command-line argument is limited to 128 KiB on Linux
        all=$(printf '%s\n%s\n' "$all" "$resp" | jq -cs '.[0] + ([.[1].result // []] | flatten)')
        total=$(jq -r '.result_info.total_pages // 1' <<<"$resp")
        [ "$page" -ge "$total" ] && break
        page=$((page + 1))
        [ "$page" -le 50 ] || { echo "More than 50 pages of $1, stopping"; exit 1; }
    done
    echo "$all"
}

lists=$(get_all /lists)
rules=$(get_all /rules)
policy_ids=$(jq -r --arg P "$PREFIX" '.[] | select((.name // "") == $P) | .id' <<<"$rules" | sort -u)
# Only the sync's own lists, named exactly "Block ads - NNN" or "Block ads - Allow"; never e.g. "Block ads exceptions"
list_ids=$(jq -r --arg P "$PREFIX" '.[] | select((.name // "") | test("^" + $P + " - ([0-9]+|Allow)$")) | .id' <<<"$lists" | sort -u)

echo "Policies named '$PREFIX': $(grep -c . <<<"$policy_ids" || true)"
echo "Lists named '$PREFIX - NNN' or '$PREFIX - Allow': $(grep -c . <<<"$list_ids" || true)"

if [[ "${1:-}" != "--yes" ]]; then
    echo "Dry run. Re-run with --yes to delete."
    exit 0
fi

# Policy first: Cloudflare refuses to delete lists a policy still uses
for id in $policy_ids; do
    echo "Deleting policy $id"
    cf DELETE "/rules/$id" >/dev/null
done

for id in $list_ids; do
    echo "Deleting list $id"
    cf DELETE "/lists/$id" >/dev/null
    sleep 0.2
done

rm -f oisd_small_domainswild2.txt
echo "Done."
