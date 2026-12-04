#!/usr/bin/env bash
# Commit the synced domains list and push it to main.
# If main moved during the run (for example an allowlist edit was pushed),
# rebase onto it and retry, instead of failing a run whose Cloudflare sync worked.
# A GitHub outage (5xx, hang) is retried with a time limit per attempt, so it
# can't hold the job until the workflow timeout cancels it.
set -euo pipefail

FILE="oisd_small_domainswild2.txt"
MSG="${COMMIT_MSG:-Update domains list}"
BRANCH="${BRANCH:-main}"
GIT_TIMEOUT="${GIT_TIMEOUT:-90}"   # seconds per push/fetch attempt
# Abort a transfer that stalls (under 1 KB/s for 30 s) instead of waiting on it
export GIT_HTTP_LOW_SPEED_LIMIT=1000 GIT_HTTP_LOW_SPEED_TIME=30

git add "$FILE"
if git diff --cached --quiet; then
    echo "Domains list unchanged in repo"
    exit 0
fi

git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git commit -q -m "$MSG"

for attempt in 1 2 3 4 5; do
    if out=$(timeout "$GIT_TIMEOUT" git push -q origin "HEAD:$BRANCH" 2>&1); then
        echo "Pushed: $MSG"
        exit 0
    fi
    echo "$out"
    sleep "$((attempt * ${RETRY_DELAY:-3}))"
    if ! grep -qE "rejected|fetch first|non-fast-forward" <<<"$out"; then
        echo "Push failed (GitHub unreachable or erroring), retrying ($attempt/5)"
        continue
    fi
    echo "Push rejected ($BRANCH moved), rebasing and retrying ($attempt/5)"
    if ! timeout "$GIT_TIMEOUT" git fetch -q --depth=50 origin "$BRANCH"; then
        echo "Fetch failed, retrying"
        continue
    fi
    if ! git rebase -q "origin/$BRANCH"; then
        git rebase --abort || true
        echo "::error::Could not rebase the list commit onto $BRANCH (someone else changed $FILE)"
        exit 1
    fi
done

echo "::error::Push still failing after 5 attempts. Cloudflare is synced; the next run commits the list."
exit 1
