# SDK decode speed of `! TS` event blocks (HOST-004 AC4)

Measured 2026-12-20, branch `p4/sdk-verify` (base `c1dc71a`, `origin/main`).
The numbers are for this machine and are a record, not a limit or a gate: no
test fails when a run is slower.

## What is measured

Each iteration decodes the base64 text of one `! TS` line to the typed event
block, the path a push line takes in the SDK:

| Language | Call |
|---|---|
| Rust | `tcapi_sdk::stream::decode_ts_payload` |
| Python | `tcapi.stream.decode_ts_payload` |
| TypeScript | `stream.decodeTsPayload` |
| C# | `StreamCodec.DecodeTsLine` |

Two workloads, the same in all four languages (about 2 s each, after a warm-up
pass; the result of every call is kept alive so it is not optimised away):

* `golden`: the 13 `line: ! TS ...` vectors of `protocol/golden/xfer-events.txt`
  in turn (25 events per pass, 1 to 10 per block, one block with none). This
  mix is dominated by the per-block cost (base64 and the block head).
* `dense`: one synthetic maximum size block, 383 bytes (limit 384), 187 events
  of one-bit changes with dt = 1 (`10 0000 BB00 00 00 00 00` then 187 pairs
  `01 01` / `01 00`). This is the workload for events/s; each language checks
  that the block decodes to 187 events before the timing starts.

Counting the base64 text only, MB/s is `chars decoded / s`.

## Results (events/s, the mean of two runs of the same binary)

| Language | golden events/s | dense events/s | dense blocks/s | dense MB/s of base64 |
|---|---:|---:|---:|---:|
| Rust (release) | 16.2 M | 81.6 M | 436 k | 223 |
| C# (.NET 8, Release) | 8.1 M | 41.5 M | 222 k | 114 |
| TypeScript (Node 24, `tsc` output) | 1.45 M | 7.0 M | 37.3 k | 19 |
| Python (3.12, CPython) | 0.315 M | 1.39 M | 7.45 k | 3.8 |

Raw lines of the two runs (golden / dense), events per second:

```
rust        16261967 / 82176464     16201940 / 80961830
csharp       8056410 / 41455723      8152463 / 41583574
typescript   1454407 /  7018218      1440317 /  6927777
python        314109 /  1398476       316590 /  1388823
```

The two runs of each language differ by less than 2 %.

## Environment

* Linux 6.12.76-linuxkit x86_64 (Docker dev container on a Mac host), Intel
  Core i7-10700K 3.8 GHz, 12 logical CPUs, 27 GB; only this work was running
  (no other build or test at the same time).
* rustc 1.99.1, `cargo test --release`; .NET SDK 8.0.132; Node v24.22.1;
  Python 3.12.3.

## How to run

```sh
# Rust (a debug build says nothing about speed)
cargo test --release -p tcapi-sdk --test decode_bench -- --ignored --nocapture
# Python
sdk/python/.venv/bin/python sdk/python/scripts/decode_bench.py
# TypeScript
(cd sdk/typescript && npm run build && node scripts/decode-bench.mjs)
# C# (outside the source tree, as for scripts/sim-e2e)
dotnet build -c Release -p:UseArtifactsOutput=true -p:ArtifactsPath=$PWD/target/decode-bench-cs \
  sdk/csharp/scripts/Tcapi.Sdk.DecodeBench
target/decode-bench-cs/bin/Tcapi.Sdk.DecodeBench/release/Tcapi.Sdk.DecodeBench
```

Each prints `BENCH <language> <workload>: ...` lines. The sources are
`sdk/rust/tests/decode_bench.rs` (`#[ignore]`, so `cargo test --workspace` does
not run it), `sdk/python/scripts/decode_bench.py`,
`sdk/typescript/scripts/decode-bench.mjs` and
`sdk/csharp/scripts/Tcapi.Sdk.DecodeBench` (not in `Tcapi.Sdk.sln`).

## Not measured

Reading from a serial port, the line splitting of the transport, delivery to a
subscriber (channel, event loop, callback) and the loss monitor
(`StreamMonitor`) are not in these numbers: this is the cost of the codec only.
No comparison with the device's event rate was made.
