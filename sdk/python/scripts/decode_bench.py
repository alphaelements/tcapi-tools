#!/usr/bin/env python3
"""Decode throughput of the `! TS` event block decoder (HOST-004 AC4).

Run: sdk/python/.venv/bin/python sdk/python/scripts/decode_bench.py

Same two workloads as the Rust, TypeScript and C# benches: each iteration
decodes the base64 text of one `! TS` line (`tcapi.stream.decode_ts_payload`).
  golden: the `line:` vectors of protocol/golden/xfer-events.txt, in turn
  dense:  one maximum size block (one-bit changes, dt 1, 187 events)
"""

import base64
import struct
import sys
import time
from pathlib import Path

from tcapi import EventBlock
from tcapi.stream import decode_ts_payload

RUN_FOR = 2.0
DENSE_EVENTS = 187
GOLDEN = Path(__file__).resolve().parents[3] / "protocol" / "golden" / "xfer-events.txt"


def golden_lines() -> list[str]:
    prefix = "line: ! TS "
    return [
        line[len(prefix) :]
        for line in GOLDEN.read_text().splitlines()
        if line.startswith(prefix)
    ]


def dense_line() -> str:
    data = (
        bytearray([0x10, 0, 0]) + struct.pack("<H", DENSE_EVENTS) + bytes([0, 0, 0, 0])
    )
    for i in range(DENSE_EVENTS):
        data += bytes([1, 1 if i % 2 == 0 else 0])
    return base64.b64encode(bytes(data)).decode()


def events_of(line: str) -> int:
    block = decode_ts_payload(line)
    assert isinstance(block, EventBlock), block
    return len(block.events)


def bench(name: str, lines: list[str]) -> None:
    per_pass = sum(events_of(line) for line in lines)
    bytes_per_pass = sum(len(line) for line in lines)
    for line in lines:
        decode_ts_payload(line)  # warm up
    passes = 0
    start = time.perf_counter()
    while time.perf_counter() - start < RUN_FOR:
        for line in lines:
            decode_ts_payload(line)
        passes += 1
    secs = time.perf_counter() - start
    print(
        f"BENCH python {name}: {passes * per_pass / secs:.0f} events/s, "
        f"{passes * len(lines) / secs:.0f} blocks/s, "
        f"{passes * bytes_per_pass / secs / 1e6:.1f} MB/s of base64 "
        f"({len(lines)} blocks, {per_pass} events per pass, {passes} passes in {secs:.2f} s)"
    )


def main() -> int:
    golden = golden_lines()
    assert len(golden) >= 10, f"golden vectors found: {len(golden)}"
    bench("golden", golden)
    dense = dense_line()
    assert events_of(dense) == DENSE_EVENTS
    bench("dense", [dense])
    return 0


if __name__ == "__main__":
    sys.exit(main())
