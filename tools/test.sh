#!/usr/bin/env bash
# Everything CI runs, locally. No dependencies beyond Node.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== unit tests =="
node --test tests/*.test.mjs

echo
echo "== lint the extension =="
node tools/lint-extension.mjs

echo
echo "== verify the committed fixture bundle =="
node tools/verify-bundle.mjs fixtures/sample-bundle

echo
echo "== prove the verifier catches tampering =="
node tools/selftest.mjs

echo
echo "== run the content script against real pages =="
node tools/page-test.mjs

echo
echo "== run the side panel and options page for real =="
node tools/ui-test.mjs

echo
echo "== confirm the fixture is reproducible =="
node tools/make-fixture.mjs >/dev/null
if ! git diff --quiet -- fixtures/sample-bundle; then
  echo "FAIL: regenerating the fixture changed it. The on-disk format moved."
  git diff --stat -- fixtures/sample-bundle
  exit 1
fi
echo "fixture regenerates byte-identical"
