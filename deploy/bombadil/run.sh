#!/usr/bin/env bash
# Run Bombadil against the Langfuse UI (stack must be up on ORIGIN; see deploy/e2e/stack.sh).
# Env: ORIGIN (default http://127.0.0.1:3000), OUT (default $RWX_ARTIFACTS or bombadil-output),
#      TIME_LIMIT (default 2m), BOMBADIL_ARGS (default "--headless --no-sandbox").
set -uo pipefail
cd "$(dirname "$0")"
origin="${ORIGIN:-http://127.0.0.1:3000}"
out="${OUT:-${RWX_ARTIFACTS:-$PWD/bombadil-output}}"
read -r -a extra <<<"${BOMBADIL_ARGS:---headless --no-sandbox}"
mkdir -p "$out"
[ -d node_modules ] || npm install --no-audit --no-fund
exec bombadil browser test "${extra[@]}" --output-path="$out/ui" --output-path-overwrite \
  --time-limit="${TIME_LIMIT:-2m}" "$origin/auth/sign-in" specification.ts
