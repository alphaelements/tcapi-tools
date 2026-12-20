//! Decode throughput of the `! TS` event block decoder (HOST-004 AC4).
//!
//! Not part of the normal test run (`#[ignore]`): a debug build says nothing
//! about speed. Run it with
//!
//! ```text
//! cargo test --release -p tcapi-sdk --test decode_bench -- --ignored --nocapture
//! ```
//!
//! and record the lines it prints in `docs/sdk-decode-bench.md`. The Python,
//! TypeScript and C# SDKs have the same bench with the same two workloads
//! (`sdk/python/scripts/decode_bench.py`, `sdk/typescript/scripts/decode-bench.mjs`,
//! `sdk/csharp/scripts/Tcapi.Sdk.DecodeBench`).
//!
//! Each iteration decodes the base64 text of one `! TS` line, the path a push
//! line takes in the SDK (`decode_ts_payload`). Two workloads:
//! * `golden`: the `line:` vectors of `protocol/golden/xfer-events.txt`, in turn;
//! * `dense`: one maximum size block (one-bit changes, dt 1, 187 events).

use std::fs;
use std::hint::black_box;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use tcapi_sdk::stream::{decode_ts_payload, TsBlock};

const RUN_FOR: Duration = Duration::from_secs(2);
const DENSE_EVENTS: usize = 187;

fn golden_lines() -> Vec<String> {
    let path =
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/golden/xfer-events.txt");
    let text = fs::read_to_string(path).expect("xfer-events.txt");
    text.lines()
        .filter_map(|l| l.strip_prefix("line: ! TS "))
        .map(str::to_owned)
        .collect()
}

fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |n, (i, b)| n | u32::from(*b) << (16 - 8 * i));
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(char::from(ALPHABET[(n >> (18 - 6 * i) & 63) as usize]));
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// head, seq 0, count, lost 0, time0 0, time_kind0 0, pins0 0, then
/// `(dt 1, change)` pairs of pin 0 rising and falling.
fn dense_line() -> String {
    let mut bytes = vec![0x10, 0, 0];
    bytes.extend_from_slice(&u16::try_from(DENSE_EVENTS).unwrap().to_le_bytes());
    bytes.extend_from_slice(&[0, 0, 0, 0]);
    for i in 0..DENSE_EVENTS {
        bytes.extend_from_slice(&[1, u8::from(i % 2 == 0)]);
    }
    base64_encode(&bytes)
}

fn events_of(line: &str) -> usize {
    match decode_ts_payload(line).expect("decodes") {
        TsBlock::Events(block) => block.events.len(),
        other => panic!("not an event block: {other:?}"),
    }
}

fn bench(name: &str, lines: &[String]) {
    let per_pass: usize = lines.iter().map(|l| events_of(l)).sum();
    let bytes_per_pass: usize = lines.iter().map(String::len).sum();
    for line in lines {
        black_box(decode_ts_payload(black_box(line)).unwrap()); // warm up
    }
    let mut passes = 0u64;
    let start = Instant::now();
    while start.elapsed() < RUN_FOR {
        for line in lines {
            black_box(decode_ts_payload(black_box(line)).unwrap());
        }
        passes += 1;
    }
    let secs = start.elapsed().as_secs_f64();
    let p = passes as f64;
    println!(
        "BENCH rust {name}: {:.0} events/s, {:.0} blocks/s, {:.1} MB/s of base64 ({} blocks, {} events per pass, {passes} passes in {secs:.2} s)",
        p * per_pass as f64 / secs,
        p * lines.len() as f64 / secs,
        p * bytes_per_pass as f64 / secs / 1e6,
        lines.len(),
        per_pass,
    );
}

#[test]
#[ignore = "benchmark: run with --release --ignored --nocapture"]
fn decode_throughput() {
    let golden = golden_lines();
    assert!(golden.len() >= 10, "golden vectors found: {}", golden.len());
    bench("golden", &golden);
    let dense = dense_line();
    assert_eq!(events_of(&dense), DENSE_EVENTS);
    bench("dense", &[dense]);
}
