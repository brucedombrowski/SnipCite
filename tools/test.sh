#!/usr/bin/env bash
# The development test campaign, exactly as docs/verification-matrix.json defines it.
#
# Runs the same steps a tester would and writes machine-readable results that load into
# test-procedure.html. Needs Node 22 or later, and Chrome for the browser steps.
set -euo pipefail
cd "$(dirname "$0")/.."

node tools/run-suite.mjs --environment development --out dist/test-results.json "$@"
