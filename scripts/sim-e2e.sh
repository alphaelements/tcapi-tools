#!/usr/bin/env bash
# Run the SDKs against the firmware simulator `tcapi-dio-sim` (HOST-017).
#
# Usage: scripts/sim-e2e.sh [rust|python|typescript|csharp ...]   (default: all four)
#
# The simulator comes from TCAPI_DIO_SIM (path to the binary) or is built from a
# sibling tcapi-dio checkout (`cd ../tcapi-dio/sim && cargo build --target <host triple>`;
# `--target` is required). Without either this script FAILS and says how to build
# it; only TCAPI_SKIP_SIM=1 skips, loudly, with a non-zero count of what was skipped
# printed at the end.
#
# One simulator per language (the device keeps its map between commands): the
# script starts it, reads the pty path from its first line of output, hands the
# path to the language's check (`TCAPI_SIM_PORT`) and, when done, kills only the
# simulator it started, by its process id. A pty has no DTR line, which every SDK
# asserts when it opens a port by path; scripts/sim-e2e/dtr_shim.c is preloaded
# into the python, node and dotnet processes to accept that one request. The Rust
# test opens the pty itself and needs no shim.
#
# Prerequisites in the container: the overlay is up (`scripts/linux-overlay.sh up`
# of the parent repo) and the per-language setup of scripts/container-test.sh has
# been done (python .venv, typescript node_modules, `dotnet restore`).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
root="$PWD"

langs=("$@")
[ "${#langs[@]}" -gt 0 ] || langs=(rust python typescript csharp)

work="$root/target/sim-e2e"
mkdir -p "$work"
sim_pid=""
cleanup() {
  if [ -n "$sim_pid" ]; then
    kill "$sim_pid" 2>/dev/null || true
    wait "$sim_pid" 2>/dev/null || true
    sim_pid=""
  fi
}
trap cleanup EXIT

sim_binary() {
  if [ -n "${TCAPI_DIO_SIM:-}" ]; then
    [ -f "$TCAPI_DIO_SIM" ] || { echo "TCAPI_DIO_SIM $TCAPI_DIO_SIM is not a file" >&2; exit 1; }
    echo "$TCAPI_DIO_SIM"
    return
  fi
  local sim_dir="$root/../tcapi-dio/sim"
  if [ ! -f "$sim_dir/Cargo.toml" ]; then
    if [ "${TCAPI_SKIP_SIM:-}" = "1" ]; then
      echo "SKIPPED: TCAPI_SKIP_SIM=1, no tcapi-dio-sim" >&2
      return 1
    fi
    echo "no tcapi-dio-sim: set TCAPI_DIO_SIM=<binary>, or check out tcapi-dio next to this" >&2
    echo "repository and build it with 'cd ../tcapi-dio/sim && cargo build --target <host triple>'" >&2
    echo "(or set TCAPI_SKIP_SIM=1 to skip these checks)" >&2
    exit 1
  fi
  local host
  host="$(rustc -vV | sed -n 's/^host: //p')"
  cargo build --quiet --manifest-path "$sim_dir/Cargo.toml" --target "$host" \
    --target-dir "$work/tcapi-dio-sim" >&2
  echo "$work/tcapi-dio-sim/$host/debug/tcapi-dio-sim"
}

# The shim is compiled beside the target and renamed: a concurrent run never sees
# a half-written library.
build_shim() {
  local tmp="$work/dtr_shim-$$.so"
  cc -shared -fPIC -O2 -o "$tmp" "$root/scripts/sim-e2e/dtr_shim.c" -ldl
  mv "$tmp" "$work/dtr_shim.so"
}

# Start the simulator (stdout to a file: its first line is the pty path).
start_sim() {
  local out="$work/sim-$$.out"
  : >"$out"
  "$sim" --wall-clock --loopback 0:4 >"$out" &
  sim_pid=$!
  for _ in $(seq 1 100); do
    port="$(head -n 1 "$out")"
    [ -n "$port" ] && break
    sleep 0.1
  done
  [ -n "$port" ] || { echo "the simulator did not print its pty path" >&2; exit 1; }
  rm -f "$out"
}

sim="$(sim_binary)" || exit 0
build_shim
status=0
for lang in "${langs[@]}"; do
  echo "== $lang"
  case "$lang" in
    rust)
      # The tests start their own simulators and take the binary from TCAPI_DIO_SIM. They
      # are #[ignore]d so that a plain `cargo test --workspace` does not need tcapi-dio;
      # asked for here they fail, not skip, when the simulator is missing.
      TCAPI_DIO_SIM="$sim" cargo test -p tcapi-sdk --test sim_e2e -- --ignored || status=1
      continue
      ;;
  esac
  start_sim
  case "$lang" in
    python)
      LD_PRELOAD="$work/dtr_shim.so" TCAPI_SIM_PORT="$port" \
        "$root/sdk/python/.venv/bin/python" "$root/scripts/sim-e2e/python_e2e.py" || status=1
      ;;
    typescript)
      (cd sdk/typescript && npm run --silent build)
      LD_PRELOAD="$work/dtr_shim.so" TCAPI_SIM_PORT="$port" \
        node "$root/scripts/sim-e2e/typescript_e2e.mjs" || status=1
      ;;
    csharp)
      # Built into target/, never into the project directory (bin/ and obj/ there
      # would be shared with the Mac host); `dotnet run` does not follow the
      # artifacts path, so the built program is started directly.
      dotnet build --nologo -v quiet -p:UseArtifactsOutput=true -p:ArtifactsPath="$work/csharp" \
        "$root/scripts/sim-e2e/csharp/Tcapi.Sdk.SimE2e" || { status=1; cleanup; continue; }
      LD_PRELOAD="$work/dtr_shim.so" TCAPI_SIM_PORT="$port" \
        "$work/csharp/bin/Tcapi.Sdk.SimE2e/debug/Tcapi.Sdk.SimE2e" || status=1
      ;;
    *) echo "unknown language: $lang" >&2; exit 2 ;;
  esac
  cleanup
done
exit "$status"
