#!/usr/bin/env bash
# Compile the AX helper into bin/ax-helper. Run automatically via npm postinstall;
# also runnable manually.
#
# If swiftc is missing or the build fails, the recorder degrades gracefully —
# it logs a warning and skips AX enrichment on click events.

set -e
cd "$(dirname "$0")/.."

if ! command -v swiftc >/dev/null 2>&1; then
  echo "[build-ax-helper] swiftc not found — skipping. Install Xcode Command Line Tools to enable AX enrichment."
  exit 0
fi

mkdir -p bin
swiftc -O scripts/ax-helper.swift -o bin/ax-helper
echo "[build-ax-helper] built bin/ax-helper"
