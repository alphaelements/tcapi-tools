#!/usr/bin/env bash
# Run every test suite of this repo inside the Linux dev container.
#
# Prerequisite (the parent repo is shared with the Mac host): run
#   <tcapi parent>/scripts/linux-overlay.sh up && ... status
# first and confirm every path is `mounted`. Never run npm ci / cargo / pip /
# dotnet restore against a Mac-owned artifact directory (see ~/pro/CLAUDE.md).
# The overlay keeps these container-local: target/, gui/node_modules,
# sdk/typescript/node_modules, sdk/python/.venv, sdk/csharp **/bin|obj.
# Worktrees (tcapi-tools-wt2, -wt3) are container-only: their artifacts stay
# inside the worktree and need no overlay.
#
# One-time setup per checkout (only after the overlay is mounted):
#   (cd gui && npm ci --ignore-scripts)
#   (cd sdk/typescript && npm ci --ignore-scripts)
#   (cd sdk/python && python3 -m venv .venv && .venv/bin/pip install -e '.[dev]')
#   (cd sdk/csharp && dotnet restore)
#
# Usage: scripts/container-test.sh [rust|python|typescript|csharp|gui|sim ...]   (default: all but sim)
# `sim` runs the four SDKs against the firmware simulator (scripts/sim-e2e.sh, HOST-017); it needs
# tcapi-dio next to this repository (or TCAPI_DIO_SIM=<binary>) and is not in the default set.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

suites=("$@")
[ "${#suites[@]}" -gt 0 ] || suites=(rust python typescript csharp gui)

for s in "${suites[@]}"; do
  echo "== $s"
  case "$s" in
    rust) cargo test --workspace ;;
    python) (cd sdk/python && .venv/bin/python -m pytest -q) ;;
    typescript) (cd sdk/typescript && npx vitest run) ;;
    csharp) (cd sdk/csharp && dotnet test --no-restore) ;;
    gui) (cd gui && npx vitest run) ;;
    sim) scripts/sim-e2e.sh ;;
    *) echo "unknown suite: $s" >&2; exit 2 ;;
  esac
done
