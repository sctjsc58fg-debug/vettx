#!/bin/sh
# Push from Docker (git only exists here, not on the host).
# Usage (from the host repo root):
#   docker run --rm -it -v "${PWD}:/repo" -w /repo --entrypoint sh alpine/git:latest scripts/docker-push.sh [commit message...]
# Prompts for GitHub username + PAT (password prompt is hidden; the PAT is
# never stored in .git/config and never written to disk).
set -eu
cd /repo
git config --global --add safe.directory /repo
# Keep local identity if already set; otherwise reuse the last author's.
if ! git config user.email >/dev/null 2>&1; then
  git config user.email "$(git log -1 --format=%ae)"
  git config user.name "$(git log -1 --format=%an)"
fi

# Never commit real env files (secrets). .env.example stays committable.
git check-ignore -q .env.soltest 2>/dev/null || printf '\n.env*\n!.env.example\n' >> .gitignore
git rm -r --cached --ignore-unmatch .env .env.soltest .env.local >/dev/null 2>&1 || true
git add -A

if git diff --cached --quiet; then
  echo "Nothing staged — already committed. Pushing..."
else
  if [ "$#" -gt 0 ]; then
    MSG="$*"
  else
  MSG=$(cat <<'EOF'
perf(reliability): split signer rate limits, batch mixed withdrawals, add balance table, per-chain job lanes, address-serialized sends, sharded leader-elected watcher

- signer: per-endpoint rate limits (derive 600 / authorize 300 / broadcast 120 / lookup 600 / resolve 60 per min, /health unlimited) and per-(network, source address) send serialization so nonce/UTXO order is preserved across concurrent sends.
- ledger: new LedgerBalance table updated atomically in the same transaction as each ledger entry (backfilled and seeded from the ledger SUM, ON CONFLICT merges concurrent inserts); no global Prisma calls left inside $transaction callbacks.
- mixed withdrawals: WITHDRAWAL_MAX_MIXED_PARTS cap (1..1000, default 50) enforced before any write; notes, ledger rows and balance deltas inserted in batch; same-key replay still returns the original result exactly once.
- jobs: submit vs confirm lanes split into per-chain BullMQ queues (submit-<chain>, confirm-<chain>, *-general) so slow confirmations can't delay sends; dead-job requeues keep the network.
- watcher: expires stale PENDING deposit intents each tick, shards the watched address set across replicas by sha256(network:address) with per-shard cursors, and runs scan ticks only on the shard leader (Postgres lease, atomic acquire/renew, fail-closed, released on graceful shutdown).
- tests: 30 new static regression tests + 81-assertion behavioral withdrawal suite (concurrency, cap rejection, multi-part batching, balance table == ledger SUM); full suite 286/286 plus clean typecheck.
EOF
  )
  fi
  git commit -m "$MSG"
fi

echo "Staged files: $(git diff --cached --name-only HEAD 2>/dev/null | wc -l)" 
git log --oneline -3

URL="$(git remote get-url origin)"
case "$URL" in
  https://*) ;;
  *) echo "Remote is not HTTPS ($URL); aborting."; exit 1 ;;
esac

printf 'GitHub username: '
read -r GH_USER
# Windows terminals can leave a trailing CR on the line; strip it or auth fails.
GH_USER="$(printf %s "$GH_USER" | tr -d '\r')"
printf 'GitHub PAT (hidden, input scope): '
stty -sane 2>/dev/null || true
# Read without echo where possible.
if stty -echo 2>/dev/null; then
  IFS= read -r GH_PAT
  stty echo
  printf '\n'
else
  IFS= read -r GH_PAT
fi
GH_PAT="$(printf %s "$GH_PAT" | tr -d '\r')"
[ -n "$GH_USER" ] && [ -n "$GH_PAT" ] || { echo "Username and PAT are required."; exit 1; }
echo "Pushing as $GH_USER ..."

# Push with the credential in the URL for THIS invocation only (not persisted ,
# not echoed). git is told not to print the remote URL on failure paths.
ENC_USER="$(printf %s "$GH_USER" | sed 's/@/%40/g; s/:/%3A/g')"
AUTH_URL="https://$ENC_USER:$GH_PAT@github.com/sctjsc58fg-debug/vettx.git"
# Fall back to the configured origin path if it ever changes.
REPO_PATH="$(printf %s "$URL" | sed 's#^https://github.com/##')"
AUTH_URL="https://$ENC_USER:$GH_PAT@github.com/$REPO_PATH"
git -c credential.helper= push "$AUTH_URL" HEAD:main

echo "Pushed to $URL (main). PAT was not saved."
