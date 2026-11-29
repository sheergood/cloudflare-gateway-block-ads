#!/usr/bin/env bash
# Commit the synced domains list and push it to main.
# If main moved during the run (for example an allowlist edit was pushed),
# rebase onto it and retry, instead of failing a run whose Cloudflare sync worked.
set -euo pipefail

FILE="oisd_small_domainswild2.txt"
MSG="${COMMIT_MSG:-Update domains list}"
BRANCH="${BRANCH:-main}"

git add "$FILE"
if git diff --cached --quiet; then
    echo "Domains list unchanged in repo"
    exit 0
fi

git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git commit -q -m "$MSG"

for attempt in 1 2 3 4 5; do
    if git push -q origin "HEAD:$BRANCH"; then
        echo "Pushed: $MSG"
        exit 0
    fi
    echo "Push rejected ($BRANCH moved), rebasing and retrying ($attempt/5)"
    sleep "$((attempt * ${RETRY_DELAY:-3}))"
    git fetch -q --depth=50 origin "$BRANCH"
    if ! git rebase -q "origin/$BRANCH"; then
        git rebase --abort || true
        echo "::error::Could not rebase the list commit onto $BRANCH (someone else changed $FILE)"
        exit 1
    fi
done

echo "::error::Push still rejected after 5 attempts"
exit 1
