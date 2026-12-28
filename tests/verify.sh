#!/usr/bin/env bash
# Run with Node 22.18+ and Pi's installed dependencies, without changing the live agent directory.
set -euo pipefail
cd "$(dirname "$0")/.."
install_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/install"
version="${1:-$(<"$install_dir/current-version")}"
modules="${PI_NODE_MODULES:-$install_dir/releases/$version/node_modules}"
test -d "$modules/@earendil-works/pi-coding-agent" || { echo "Missing Pi dependencies in $modules" >&2; exit 1; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cp -R extensions agents themes tests/*.mjs "$work/"
ln -s "$(cd "$modules" && pwd)" "$work/node_modules"
printf '%s\n' '{"type":"module"}' > "$work/package.json"
export PI_CODING_AGENT_DIR="$work"
cd "$work"
if command -v "${TSC_BIN:-tsc}" >/dev/null; then
  "${TSC_BIN:-tsc}" --noEmit --strict --target es2023 --module esnext --moduleResolution bundler \
    --allowImportingTsExtensions --skipLibCheck --types node extensions/*.ts extensions/*/*.ts
else
  echo 'Skipping type check. Set TSC_BIN or install tsc to enable it.' >&2
fi
node --test regression.mjs research.mjs permission-gate.mjs native-*.mjs
