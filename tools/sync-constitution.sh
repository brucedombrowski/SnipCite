#!/usr/bin/env bash
# Refresh the vendored NARA transcripts and the transcription made from them.
#
# These come from the requirements repository, which is where the transcription work lives. They
# are vendored rather than referenced so the test suite stays self-contained and offline.
#
# Usage: tools/sync-constitution.sh [path-to-requirements]
set -euo pipefail

REQ="${1:-$HOME/requirements}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

if [[ ! -f "$REQ/catalog/federal/us-constitution/constitution.json" ]]; then
  echo "error: no us-constitution catalog under $REQ" >&2
  echo "usage: $0 [path-to-requirements]" >&2
  exit 1
fi

cp "$REQ/sources/federal/us-constitution-html/"{articles,bill-of-rights,amendments-11-27}.html \
   "$ROOT/fixtures/pages/nara/"
cp "$REQ/catalog/federal/us-constitution/constitution.json" \
   "$ROOT/fixtures/reference/us-constitution.json"

echo "synced three transcripts and the catalog"
git -C "$REQ" log -1 --format='source commit: %h %ad %s' --date=short || true

echo
echo "now run: node --test tests/constitution.test.mjs && node tools/page-test.mjs"
echo "a failure means NARA changed a transcript — look at it rather than re-baselining"
