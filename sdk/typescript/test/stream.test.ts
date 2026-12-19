/**
 * `! TS` block decoding and the host-side loss monitor (docs/30-usb-protocol.md
 * sections 14.2 and 14.5; mirrors `sdk/rust/src/stream.rs` and
 * `sdk/python/tests/test_stream.py`). The positive vectors are the codec vectors
 * of `protocol/golden/xfer-events.txt` and the blocks of `stream.txt`; the
 * negative ones are hand-built malformed blocks.
 */
import { describe, expect, it } from "vitest";
import { ErrorCode, SdkError } from "../src/errors.js";
import {
  MAX_BLOCK_BYTES,
  StreamMonitor,
  base64Decode,
  decodeBlock,
  decodeTsPayload,
} from "../src/stream.js";
import type { EventBlock } from "../src/types.js";
import { loadGolden } from "./helpers/golden.js";

function refused(fn: () => unknown): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SdkError);
    expect((err as SdkError).code).toBe(ErrorCode.Parse);
    return;
  }
  throw new Error("expected a parse error");
}

function block(text: string): EventBlock {
  const decoded = decodeTsPayload(text);
  if (decoded.kind !== "events") throw new Error(`not an input event block: ${decoded.kind}`);
  return decoded.block;
}

const mk = (seq: number, end = false): EventBlock => ({
  seq,
  stall: false,
  end,
  lost: 0,
  kind: "local",
  events: [],
});

const bytes = (...b: number[]): Uint8Array => Uint8Array.from(b);
const cat = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(parts.flatMap((p) => [...p]));

describe("base64", () => {
  it("decodes the RFC 4648 vectors", () => {
    const text = (s: string): string => new TextDecoder().decode(base64Decode(s));
    expect(text("")).toBe("");
    expect(text("Zg==")).toBe("f");
    expect(text("Zm8=")).toBe("fo");
    expect(text("Zm9v")).toBe("foo");
    expect(text("Zm9vYmFy")).toBe("foobar");
    expect([...base64Decode("+/8=")]).toEqual([0xfb, 0xff]);
  });

  it.each([
    "Zg=", // length
    "Zg", // missing padding
    "Zg=A", // padding in the middle of a group
    "Z===", // too much padding
    "Zh==", // non-zero trailing bits
    "Zm9=", // non-zero trailing bits
    "Zm9v ", // whitespace
    "Zm9*", // not in the alphabet
    "Zg==Zg==", // padding before the end
    "-_8=", // URL-safe alphabet
  ])("refuses %j", (bad) => {
    refused(() => base64Decode(bad));
  });
});

describe("decodeBlock", () => {
  it("an empty block", () => {
    expect(block("EAAAAAAAAAAA")).toEqual({
      seq: 0,
      stall: false,
      end: false,
      lost: 0,
      kind: "local",
      events: [],
    });
  });

  it("one event gets its time and pins", () => {
    // xfer-events.txt one_event_rise: time0=1000, dt=500, pin 0 rises.
    const b = block("EAEAAQAA6AcAAPQDAQ==");
    expect(b.seq).toBe(1);
    expect(b.events).toEqual([{ ticks: 1500n, inputs: 1 }]);
  });

  it("a snapshot, the time kind and a counted loss", () => {
    // multi_pin_same_time: time_kind0=1, snapshot 0x3.
    const snap = block("EAMAAQAAAAEACoAD");
    expect(snap.kind).toBe("global");
    expect(snap.events).toEqual([{ ticks: 10n, inputs: 3 }]);
    // loss_then_event: lost=5.
    const lossy = block("EAQAAQAFwMQHAQABAQ==");
    expect([lossy.lost, lossy.stall, lossy.end]).toEqual([5, false, false]);
    expect(lossy.events[0].ticks).toBe(123_457n);
  });

  it("the stall and END flags", () => {
    expect(block("EQEAAQAA7gUAAe4FAA==").stall).toBe(true);
    const end = block("EgAAAAAAAAAA");
    expect([end.end, end.stall, end.events]).toEqual([true, false, []]);
  });

  it("a block of another version is not read", () => {
    expect(decodeBlock(bytes(0x30, 0, 0, 0, 0, 0, 0, 0, 0))).toBeNull();
    expect(decodeTsPayload("MAAAAAA=")).toEqual({ kind: "other", version: 3 });
  });

  it("truncated and oversized blocks are refused", () => {
    const full = base64Decode("EAEAAQAA6AcAAPQDAQ==");
    for (let cut = 0; cut < full.length; cut++) refused(() => decodeBlock(full.slice(0, cut)));
    refused(() => decodeBlock(cat(full, bytes(0))));
    refused(() => decodeBlock(new Uint8Array(MAX_BLOCK_BYTES + 1).fill(0x10)));
    // The longest legal header-only block is not refused.
    expect(decodeBlock(bytes(0x10, 0, 0, 0, 0, 0, 0, 0, 0))).not.toBeNull();
  });

  const reserved: Array<[string, Uint8Array]> = [
    ["flags bit 2", bytes(0x14, 0, 0, 0, 0, 0, 0, 0, 0)],
    ["time_kind0 = 3", bytes(0x10, 0, 0, 0, 0, 0, 0, 3, 0)],
    ...[0x40, 0x7f, 0x81, 0xff].map(
      (change): [string, Uint8Array] => [
        `change byte 0x${change.toString(16)}`,
        bytes(0x10, 0, 0, 1, 0, 0, 0, 0, 0, 0, change),
      ],
    ),
  ];
  it.each(reserved)("reserved codes are refused: %s", (_name, data) => {
    refused(() => decodeBlock(data));
  });

  it("a count the block cannot hold is refused", () => {
    refused(() => decodeBlock(bytes(0x10, 0, 0, 0xff, 0xff, 0, 0, 0, 0)));
  });

  it("LEB128 limits are enforced", () => {
    const head = bytes(0x10, 0, 0, 0, 0, 0);
    // time0 of 11 continuation bytes, and 10 bytes that overflow u64.
    refused(() => decodeBlock(cat(head, new Uint8Array(10).fill(0x80), bytes(0, 0, 0))));
    refused(() => decodeBlock(cat(head, new Uint8Array(9).fill(0xff), bytes(0x02, 0, 0))));
    // The largest legal time0 (2^64 - 1) is accepted, exactly.
    const ok = decodeBlock(cat(head, new Uint8Array(9).fill(0xff), bytes(0x01, 0, 0)));
    expect(ok).not.toBeNull();
    // dt beyond u32.
    refused(() =>
      decodeBlock(cat(bytes(0x10, 0, 0, 1, 0, 0, 0, 0, 0), bytes(0xff, 0xff, 0xff, 0xff, 0x1f, 0x01))),
    );
    // A time that overflows 64 bits.
    refused(() =>
      decodeBlock(
        cat(bytes(0x10, 0, 0, 1, 0, 0), new Uint8Array(9).fill(0xff), bytes(0x01, 0, 0, 1, 1)),
      ),
    );
    // A lost count that does not fit the 53 bits a number holds exactly.
    refused(() => decodeBlock(bytes(0x10, 0, 0, 0, 0, ...new Array(8).fill(0xff), 0x01, 0, 0, 0)));
  });

  it("the time of the last event may reach u64 max and not beyond", () => {
    const leb = (n: bigint): Uint8Array => {
      const out: number[] = [];
      let v = n;
      for (;;) {
        const low = Number(v & 0x7fn);
        v >>= 7n;
        out.push(low | (v !== 0n ? 0x80 : 0));
        if (v === 0n) return Uint8Array.from(out);
      }
    };
    const u64 = 0xffffffffffffffffn;
    const oneEvent = (time0: bigint, dt: bigint): Uint8Array =>
      cat(bytes(0x10, 0, 0, 1, 0, 0), leb(time0), bytes(0, 0), leb(dt), bytes(1));
    expect(decodeBlock(oneEvent(u64 - 5n, 5n))?.events[0].ticks).toBe(u64);
    refused(() => decodeBlock(oneEvent(u64 - 5n, 6n)));
  });

  it("63 events in a row, the size of a `ts get` page", () => {
    const data = [0x10, 7, 0, 63, 0, 0, 0, 0, 0];
    for (let i = 0; i < 63; i++) data.push(1, i % 2 === 0 ? 1 : 0);
    const b = decodeBlock(Uint8Array.from(data));
    expect(b?.events).toHaveLength(63);
    expect([b?.events[0].inputs, b?.events[1].inputs]).toEqual([1, 0]);
    expect(b?.events[62].ticks).toBe(63n);
  });

  it("every codec vector of the golden file decodes as documented", () => {
    const vectors = loadGolden("xfer-events").flatMap((c) => c.items.filter((i) => i.kind === "vector"));
    expect(vectors.length).toBeGreaterThanOrEqual(8);
    for (const v of vectors) {
      if (v.kind !== "vector") continue;
      const text = v.wire.slice("! TS ".length);
      const decoded = block(text);
      // The bytes the vector documents are the bytes the line carries.
      expect(Buffer.from(base64Decode(text)).toString("hex"), `line ${v.line}`).toBe(v.bytes);
      expect(decoded.seq, `line ${v.line}`).toBeGreaterThanOrEqual(0);
    }
  });

  it("every block of the stream transcript decodes", () => {
    let n = 0;
    for (const c of loadGolden("stream")) {
      for (const item of c.items) {
        const wire =
          item.kind === "event" ? [item.wire] : item.kind === "request" ? item.preEvents : [];
        for (const w of wire) {
          if (!w.startsWith("! TS ")) continue;
          expect(decodeTsPayload(w.slice(5)), `stream.txt:${item.line}`).not.toBeNull();
          n++;
        }
      }
    }
    expect(n).toBeGreaterThan(20);
  });
});

describe("the documented decoded form of the golden vectors", () => {
  /**
   * `# decoded:` comment lines of xfer-events.txt are comments to the loader, so
   * they are read from the file text here: the vectors are the oracle of every
   * language (the same events are restored in Rust, Python, TypeScript and C#).
   */
  it("restores the documented events, pins and times", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { GOLDEN_DIR } = await import("./helpers/golden.js");
    const lines = readFileSync(join(GOLDEN_DIR, "xfer-events.txt"), "utf8").split("\n");
    let cases = 0;
    let decoded: string[] = [];
    for (const line of lines) {
      if (line.startsWith("# decoded: ")) decoded.push(line.slice("# decoded: ".length));
      else if (line.startsWith("line: ")) {
        const b = block(line.slice("line: ! TS ".length));
        const head = Object.fromEntries(decoded[0].split(" ").map((kv) => kv.split("=")));
        const flags = Number(head.flags);
        expect(b.seq).toBe(Number(head.seq));
        expect(b.lost).toBe(Number(head.lost));
        expect([b.stall, b.end]).toEqual([(flags & 1) !== 0, (flags & 2) !== 0]);
        expect(["local", "global", "holdover"].indexOf(b.kind)).toBe(Number(head.time_kind0));
        let t = BigInt(head.time0);
        const want = decoded.slice(1).map((ev) => {
          const toks = ev.split(" ");
          t += BigInt(toks[1].replace("dt=", ""));
          return { ticks: t, inputs: parseInt(toks[2].replace("pins=", ""), 16) };
        });
        expect(b.events, line).toEqual(want);
        cases++;
        decoded = [];
      }
    }
    expect(cases).toBeGreaterThanOrEqual(8);
  });
});

describe("StreamMonitor", () => {
  it("a continuous run wraps", () => {
    const m = new StreamMonitor();
    expect(m.observe(mk(0))).toBeNull();
    expect(m.observe(mk(1))).toBeNull();
    m.expected = 65535;
    expect(m.observe(mk(65535))).toBeNull();
    expect(m.observe(mk(0))).toBeNull();
  });

  it("gaps are reported with the number of missing blocks", () => {
    const m = new StreamMonitor();
    expect(m.observe(mk(0))).toBeNull();
    expect(m.observe(mk(3))).toEqual({ kind: "seq_gap", stream: "inputs", expected: 1, got: 3, missing: 2 });
    // Counting resumes after the block that revealed the gap.
    expect(m.observe(mk(4))).toBeNull();
    // A gap across the wrap: expected 65530, got 2 -> 8 missing.
    m.expected = 65530;
    expect(m.observe(mk(2))).toEqual({ kind: "seq_gap", stream: "inputs", expected: 65530, got: 2, missing: 8 });
    expect(m.expected).toBe(3);
  });

  it("a duplicate or backward seq is not a loss and does not move the count", () => {
    const m = new StreamMonitor();
    for (let seq = 0; seq <= 4; seq++) expect(m.observe(mk(seq))).toBeNull();
    // A repeat of the last block, and an older one.
    expect(m.observe(mk(4))).toBeNull();
    expect(m.expected).toBe(5);
    expect(m.observe(mk(2))).toBeNull();
    expect(m.expected).toBe(5);
    // The stream goes on where it was.
    expect(m.observe(mk(5))).toBeNull();
    // A duplicate across the wrap.
    m.expected = 1;
    expect(m.observe(mk(65535))).toBeNull();
    expect(m.expected).toBe(1);
  });

  it("a jump of half the number space or more is a gap, not a duplicate", () => {
    const m = new StreamMonitor();
    m.expected = 100;
    expect(m.observe(mk(32868))).toEqual({ kind: "seq_gap", stream: "inputs", expected: 100, got: 32868, missing: 32768 });
    // 32767 behind is still a duplicate.
    m.expected = 40000;
    expect(m.observe(mk(40000 - 32767))).toBeNull();
    expect(m.expected).toBe(40000);
    // 32768 behind reads as 32768 ahead: a gap.
    expect(m.observe(mk(40000 - 32768))).toMatchObject({ kind: "seq_gap", missing: 32768 });
  });

  it("seq 0 is expected after a restart and after END", () => {
    const m = new StreamMonitor();
    // First block of a subscription is not 0: blocks were lost.
    expect(m.observe(mk(2))?.kind).toBe("seq_gap");
    expect(m.observe(mk(3, true))).toBeNull();
    expect(m.observe(mk(0))).toBeNull();
    m.restart();
    expect(m.observe(mk(0))).toBeNull();
  });

  it("after resync the next block is taken whatever its number", () => {
    const m = new StreamMonitor();
    m.resync();
    expect(m.expected).toBeNull();
    expect(m.observe(mk(40))).toBeNull();
    expect(m.expected).toBe(41);
  });

  it("a corrupt block it can number keeps the count in step", () => {
    const m = new StreamMonitor();
    // seq 0 readable (head + seq), the rest cut.
    expect(m.observeCorrupt("EAAAAA==", "x").kind).toBe("corrupt");
    expect(m.expected).toBe(1);
    // Unreadable: the next block is accepted whatever its number.
    m.observeCorrupt("!!!", "x");
    expect(m.expected).toBeNull();
    expect(m.observe(mk(9))).toBeNull();
  });

  it("a corrupt END block leaves the next block expected at seq 0", () => {
    const m = new StreamMonitor();
    // head 0x12 = version 1 + END, seq 7, then cut.
    expect(m.observeCorrupt("EgcAAA==", "x")).toEqual({ kind: "corrupt", stream: "inputs", reason: "x" });
    expect(m.expected).toBe(0);
    // A corrupt block without END still counts on from its seq.
    m.observeCorrupt("EAcAAA==", "x");
    expect(m.expected).toBe(8);
  });

  it("dropping any block of a golden subscription reports the gap", () => {
    let best: string[] = [];
    for (const c of loadGolden("stream")) {
      const blocks = c.items.flatMap((i) => (i.kind === "event" && i.wire.startsWith("! TS ") ? [i.wire] : []));
      if (blocks.length > best.length) best = blocks;
    }
    expect(best.length).toBeGreaterThanOrEqual(2);
    const decoded = best.map((w) => block(w.slice("! TS ".length)));
    for (let drop = 0; drop < decoded.length; drop++) {
      const m = new StreamMonitor();
      const reports = decoded.flatMap((b, i) => {
        if (i === drop) return [];
        const loss = m.observe(b);
        return loss === null ? [] : [loss];
      });
      if (drop + 1 === decoded.length) {
        // Dropping the last block cannot be seen from the others.
        expect(reports).toEqual([]);
      } else {
        expect(reports).toEqual([
          { kind: "seq_gap", stream: "inputs", expected: decoded[drop].seq, got: decoded[drop + 1].seq, missing: 1 },
        ]);
      }
    }
  });
});
