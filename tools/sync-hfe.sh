#!/usr/bin/env bash
# Refresh the vendored Human-Factors-Engineering design tokens.
#
# Why vendored: Manifest V3's content security policy forbids loading remote
# stylesheets, so the <link> to raw.githubusercontent.com that
# Human-Factors-Engineering/CLAUDE.md prescribes cannot work inside an
# extension page. The tokens are copied in instead, and refreshed with this.
#
# Usage: tools/sync-hfe.sh [path-to-Human-Factors-Engineering]
set -euo pipefail

HFE="${1:-$HOME/Human-Factors-Engineering}"
DEST="$(cd "$(dirname "$0")/.." && pwd)/src/vendor/hfe"

if [[ ! -d "$HFE/design-tokens" ]]; then
  echo "error: no design-tokens/ under $HFE" >&2
  echo "usage: $0 [path-to-Human-Factors-Engineering]" >&2
  exit 1
fi

cp "$HFE/design-tokens/colors.css" "$HFE/design-tokens/typography.css" "$DEST/"
echo "synced colors.css + typography.css -> src/vendor/hfe/"
git -C "$HFE" log -1 --format='source commit: %h %ad %s' --date=short || true
