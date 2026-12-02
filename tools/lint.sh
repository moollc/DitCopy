#!/bin/sh
# Lint DitCopy in one command: tools/lint.sh [--ui] [--rust]
#   1. every JavaScript file: syntax (node --check)
#   2. ESLint (tools/eslint): likely bugs, plus the leak rules L1 to L4 (children, descriptors, timers, collections that only grow)
#   3. the portability and release rules, which are tests (server/portability.test.js, server/package-guards.test.js)
#   --ui    also runs the page audit in a real browser (tools/ui-audit-run.js): names, size, contrast, clipping, overlap, clickable, fits the window
#   --rust  also runs cargo fmt --check and clippy with warnings as errors
# Exit status 1 if anything is reported. Nothing in the project is changed or deleted. Modeled on the Proxymity lint.
set -u
BASE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$BASE" || exit 1
status=0

echo "== JavaScript syntax"
for f in $(find ditcopy.js server scripts ui mcp tools -name '*.js' -not -path '*/node_modules/*' 2>/dev/null); do
  node --check "$f" || status=1
done
echo "   checked"

echo "== ESLint (bugs and leaks)"
if [ ! -d tools/node_modules/eslint ]; then npm install --prefix tools --silent --no-audit --no-fund || status=1; fi
if [ -x tools/node_modules/.bin/eslint ]; then
  tools/node_modules/.bin/eslint -c tools/eslint/eslint.config.mjs server scripts ditcopy.js ui mcp tools/ui-audit-run.js || status=1
else
  echo "ESLint is NOT installed: bugs are not being checked"; status=1
fi

echo "== Portability and release rules, and all tests"
node --test "server/*.test.js" "ui/*.test.js" 2>&1 | grep -E "^ℹ (tests|pass|fail)|^not ok|✖" || true
node --test "server/*.test.js" "ui/*.test.js" >/dev/null 2>&1 || status=1

if [ "${1:-}" = "--ui" ] || [ "${2:-}" = "--ui" ]; then
  echo "== Page audit in a real browser"
  node tools/ui-audit-run.js || status=1
fi
if [ "${1:-}" = "--rust" ] || [ "${2:-}" = "--rust" ]; then
  echo "== Rust (fmt, clippy)"
  (cd engine && PATH="$HOME/.cargo/bin:$PATH" cargo fmt --check && PATH="$HOME/.cargo/bin:$PATH" cargo clippy --all-targets -- -D warnings) || status=1
fi
[ "$status" = "0" ] && echo "lint: clean" || echo "lint: problems reported above"
exit $status
