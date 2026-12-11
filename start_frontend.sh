#!/usr/bin/env bash
set -eo pipefail
cd -- "$(dirname -- "$0")"

if [[ ! -x node_modules/.bin/esbuild ]]; then
  npm ci
fi

npm run build
printf 'React dashboard at http://127.0.0.1:%s\nPress Ctrl+C to stop.\n' "${PORT:-8080}"
exec node src/server.js
