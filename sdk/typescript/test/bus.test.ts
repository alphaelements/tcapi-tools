/**
 * The virtual buses: SPI, I2C and UART answers, the sequence and burst
 * vocabulary, the data blocks and the host-side burst receiver. Mirrors the unit
 * tests of `sdk/rust/src/bus.rs` and the shift block tests of `stream.rs`.
 */
import { describe, expect, it } from "vitest";
import {
  BurstReceiver,
  burstCommand,
  decodeBurstBlock,
  decodeBurstPayload,
  i2cCfgCommand,
  i2cCommand,
  parseBurstDone,
  parseBurstStat,
  parseI2cScan,
  parseSeqDone,
  parseSeqStatus,
  parseUartConfig,
  parseUartRx,
  parseXferResult,
  seqCommand,
  spiCfgCommand,
  spiXferCommand,
  uartCfgCommand,
  type BurstBlock,
  type BurstDone,
  type SeqOp,
} from "../src/bus.js";
import { Connection } from "../src/connection.js";
import { ErrorCode, SdkError } from "../src/errors.js";
import {
  base64Decode,
  decodeShiftBlock,
  decodeTsPayload,
  parseXferDiag,
  StreamMonitor,
} from "../src/stream.js";
import type { EventBlock } from "../src/types.js";
import type { ShiftBlock } from "../src/instance.js";
import { FakePort } from "./helpers/fake-port.js";

function parseError(fn: () => unknown): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SdkError);
    expect((err as SdkError).code, String(err)).toBe(ErrorCode.Parse);
    return;
  }
  throw new Error("expected a parse error");
}

function invalid(fn: () => unknown): void {
  try {
    fn();
  } catch (err) {
    expect((err as SdkError).code, String(err)).toBe(ErrorCode.InvalidArgument);
    return;
  }
  throw new Error("expected an invalid argument error");
}

describe("transaction answers", () => {
  it("have the I2C and the SPI form", () => {
    const i2c = parseXferResult("wrote=1 len=3 data=aabbcc");
    expect([i2c.wrote, i2c.len, Array.from(i2c.data), i2c.unstuck]).toEqual([1, 3, [0xaa, 0xbb, 0xcc], false]);
    const spi = parseXferResult("len=1 data=a5");
    expect([spi.wrote, Array.from(spi.data)]).toEqual([null, [0xa5]]);
    expect(parseXferResult("len=0").data).toHaveLength(0);
    expect(parseXferResult("wrote=1 len=0 unstuck=1").unstuck).toBe(true);
    for (const bad of ["len=2 data=aa", "len=1 data=aabb", "len=1 data=zz", "len=1 data=a", "wrote=1", "len=0 unstuck=2", "len=0 extra=1"]) {
      parseError(() => parseXferResult(bad));
    }
  });

  it("i2c scan lists addresses and checks the count", () => {
    expect(parseI2cScan("count=0").addrs).toEqual([]);
    expect(parseI2cScan("count=2 addrs=08,77").addrs).toEqual([8, 0x77]);
    parseError(() => parseI2cScan("count=1 addrs=08,77"));
    parseError(() => parseI2cScan("count=1 addrs=8"));
  });

  it("uart answers", () => {
    const cfg = parseUartConfig("baud=115199 error_ppm=-8 format=8n1 tx=1 rx=0");
    expect([cfg.baud, cfg.errorPpm, cfg.tx, cfg.rx]).toEqual([115199, -8, true, false]);
    const rx = parseUartRx("fn=u0 len=2 data=4142 lost=0 framing=1 err=FRAMING");
    expect([Array.from(rx.data), rx.framingError, rx.framing]).toEqual([[0x41, 0x42], true, 1]);
    expect(parseUartRx("fn=u0 len=0 lost=3 framing=0").data).toHaveLength(0);
    parseError(() => parseUartRx("fn=u0 len=3 data=4142 lost=0 framing=0"));
    parseError(() => parseUartRx("fn=u0 len=0 lost=0 framing=0 err=OTHER"));
  });
});

describe("command builders", () => {
  it("spi, i2c and uart configuration", () => {
    expect(spiCfgCommand("s0", { mode: 1, hz: 500000, order: "lsb", csPol: "high", sample: 0 })).toBe(
      "spi cfg s0 mode=1 hz=500000 order=lsb cs_pol=high sample=0",
    );
    expect(spiCfgCommand("s0", {})).toBe("spi cfg s0");
    invalid(() => spiCfgCommand("s0", { order: "mid" as never }));
    expect(i2cCfgCommand("i0", { hz: 100000, pullup: false, stretchMs: 25 })).toBe(
      "i2c cfg i0 hz=100000 pullup=off stretch_ms=25",
    );
    expect(uartCfgCommand("u0", { baud: 9600, format: "8n1" })).toBe("uart cfg u0 baud=9600 format=8n1");
    invalid(() => uartCfgCommand("u0", { format: "8 n 1" }));
    invalid(() => uartCfgCommand("u0", { format: "" }));
  });

  it("transfers write their payload as hex and the address in the device's form", () => {
    expect(spiXferCommand("s0", 1, Uint8Array.of(0xde, 0xad), 4)).toBe("spi xfer s0 cs=1 tx=dead rx=4");
    expect(spiXferCommand("s0", undefined, undefined, undefined)).toBe("spi xfer s0");
    expect(i2cCommand("write_read", "i0", 0x50, Uint8Array.of(7), 1, true)).toBe(
      "i2c write_read i0 addr=0x50 tx=07 rx=1 unstick=1",
    );
    expect(i2cCommand("read", "i0", 8, undefined, 2, false)).toBe("i2c read i0 addr=0x08 rx=2");
    expect(burstCommand("rx", "s0", { cs: 0 }, 100, Uint8Array.of(1), false)).toBe(
      "bus burst rx s0 cs=0 len=100 tx=01",
    );
    invalid(() => spiXferCommand("s0", 300, undefined, undefined));
    invalid(() => i2cCommand("read", "i0", -1, undefined, 1, false));
  });

  it("sequence operations are written in wire order", () => {
    const ops: SeqOp[] = [
      { op: "xfer", target: { addr: 0x50 }, tx: Uint8Array.of(1), rx: 2, keep: true },
      { op: "wait", delay: { ms: 5 } },
      { op: "repeat", n: 3 },
      { op: "set", pin: 4, level: true },
      { op: "end" },
      { op: "waitpin", pin: 5, level: false, timeoutMs: 10 },
      { op: "loop", max: 4, timeoutMs: 100, until: { index: 0, mask: 0xff, value: 0x10 } },
      { op: "end" },
    ];
    expect(seqCommand("run", "i0", ops)).toBe(
      "bus seq run i0 xfer addr=0x50 tx=01 rx=2 keep=1 wait ms=5 repeat n=3 set pin=4 level=1 end waitpin pin=5 level=0 timeout_ms=10 loop max=4 timeout_ms=100 until=data0:0xff:0x10 end",
    );
    expect(seqCommand("run", "i0", [])).toBe("bus seq run i0");
    expect(seqCommand("add", "i0", [{ op: "loop", max: 1, timeoutMs: 1, until: "ack" }])).toBe(
      "bus seq add i0 loop max=1 timeout_ms=1 until=ack",
    );
  });
});

describe("sequence and burst answers", () => {
  it("bus seq result is a building count or a full outcome", () => {
    expect(parseSeqStatus("state=building ops=3")).toEqual({ building: { ops: 3 } });
    const status = parseSeqStatus(
      "state=error step=2 ops=4 bytes=1 err=NAK at=data1 t0=100 t1=200 k=1 offset=0 len=1 data=aa",
    );
    if (!("result" in status)) throw new Error("not a result");
    expect(status.result.state).toBe("error");
    expect(status.result.fault).toEqual({ kind: "nak", at: { kind: "data", index: 1 } });
    expect([status.result.t0, status.result.t1, status.result.kind]).toEqual([100n, 200n, "global"]);
    const running = parseSeqStatus("state=running step=0 ops=1 bytes=0 t0=5 k=0 offset=0 len=0");
    if (!("result" in running)) throw new Error("not a result");
    expect(running.result.t1).toBeNull();
    const stuck = parseSeqStatus(
      "state=aborted step=0 ops=1 bytes=0 err=BUS_STUCK lines=sda_scl cause=safe t0=5 t1=6 k=2 offset=0 len=0",
    );
    if (!("result" in stuck)) throw new Error("not a result");
    expect([stuck.result.fault, stuck.result.cause]).toEqual([{ kind: "bus_stuck", lines: "sda_scl" }, "safe"]);
    parseError(() => parseSeqStatus("state=done step=0 ops=1 bytes=0 t0=5 k=3 offset=0 len=0"));
    parseError(() => parseSeqStatus("state=done step=0 ops=1 bytes=0 t0=5 k=0 offset=0 len=1"));
  });

  it("end notices cannot say running", () => {
    expect(parseSeqDone("fn=i0 state=aborted").state).toBe("aborted");
    parseError(() => parseSeqDone("fn=i0 state=running"));
    expect(parseBurstDone("fn=s0 state=done dir=rx bytes=10 lost=0 blocks=1 stalls=0").dir).toBe("rx");
    parseError(() => parseBurstDone("fn=s0 state=done dir=up bytes=10 lost=0 blocks=1 stalls=0"));
  });

  it("burst stat carries a fault and a cause", () => {
    const stat = parseBurstStat(
      "state=error dir=tx len=10 bytes=4 lost=0 blocks=0 stalls=1 buffered=2 err=TIMEOUT",
    );
    expect([stat.state, stat.fault]).toEqual(["error", { kind: "timeout" }]);
    expect(parseBurstStat("state=error dir=rx len=1 bytes=0 lost=0 blocks=0 stalls=0 buffered=0 err=WEIRD").fault)
      .toEqual({ kind: "other", name: "WEIRD" });
  });
});

describe("burst data blocks and the receiver", () => {
  // seq 0, offset 0, two bytes (0, 1), not the last block.
  const FIRST = "EAAAAAAAAAAB";

  it("a block carries its numbers, flags and data", () => {
    const block = decodeBurstPayload(FIRST);
    expect([block.seq, block.offset, block.stall, block.end]).toEqual([0, 0, false, false]);
    expect(block.data).toHaveLength(2);
    for (const cut of [0, 1, 6, 7]) parseError(() => decodeBurstBlock(Uint8Array.of(0x10, 0, 0, 0, 0, 0, 0).slice(0, cut)));
    parseError(() => decodeBurstBlock(Uint8Array.of(0x20, 0, 0, 0, 0, 0, 0, 1)));
    parseError(() => decodeBurstBlock(Uint8Array.of(0x14, 0, 0, 0, 0, 0, 0, 1)));
    parseError(() => decodeBurstBlock(new Uint8Array(7 + 378).fill(0).map((_, i) => (i === 0 ? 0x10 : 0))));
  });

  const blockAt = (seq: number, offset: number, len: number, end = false): BurstBlock => ({
    seq,
    offset,
    stall: false,
    end,
    data: new Uint8Array(len),
  });
  const done = (over: Partial<BurstDone> = {}): BurstDone => ({
    function: "s0",
    state: "done",
    dir: "rx",
    bytes: 5,
    lost: 0,
    blocks: 2,
    stalls: 0,
    ...over,
  });

  it("a whole burst is judged against its notice", () => {
    const rx = new BurstReceiver();
    expect(rx.accept(blockAt(0, 0, 3))).toMatchObject({ ok: true });
    expect(rx.accept(blockAt(1, 3, 2, true))).toMatchObject({ ok: true });
    expect(rx.bytes).toBe(5);
    expect(rx.finish(done())).toEqual({ ok: true, value: 5 });
  });

  it("a gap, a block after the end and a missing last block are losses that stay", () => {
    const gap = new BurstReceiver();
    gap.accept(blockAt(0, 0, 3));
    expect(gap.accept(blockAt(2, 3, 2))).toEqual({ ok: false, loss: { kind: "seq_gap", expected: 1, got: 2 } });
    expect(gap.accept(blockAt(1, 3, 2))).toEqual({ ok: false, loss: { kind: "seq_gap", expected: 1, got: 2 } });
    expect(gap.loss()).toEqual({ kind: "seq_gap", expected: 1, got: 2 });

    const offset = new BurstReceiver();
    offset.accept(blockAt(0, 0, 3));
    expect(offset.accept(blockAt(1, 4, 1))).toEqual({ ok: false, loss: { kind: "offset_gap", expected: 3, got: 4 } });

    const after = new BurstReceiver();
    after.accept(blockAt(0, 0, 1, true));
    expect(after.accept(blockAt(1, 1, 1))).toEqual({ ok: false, loss: { kind: "after_end" } });

    const open = new BurstReceiver();
    open.accept(blockAt(0, 0, 5));
    expect(open.finish(done({ blocks: 1 }))).toEqual({ ok: false, loss: { kind: "incomplete", expected: 5, got: 5 } });
  });

  it("the notice can disagree: not done, lost bytes, other counts", () => {
    const rx = new BurstReceiver();
    rx.accept(blockAt(0, 0, 5, true));
    expect(rx.finish(done({ state: "aborted", blocks: 1 }))).toEqual({ ok: false, loss: { kind: "not_done", state: "aborted" } });
    expect(rx.finish(done({ blocks: 1, lost: 2 }))).toEqual({ ok: false, loss: { kind: "lost", bytes: 2 } });
    expect(rx.finish(done({ blocks: 1, bytes: 6 }))).toEqual({ ok: false, loss: { kind: "incomplete", expected: 6, got: 5 } });
    expect(new BurstReceiver().malformed()).toEqual({ kind: "malformed" });
    const bad = new BurstReceiver();
    bad.malformed();
    expect(bad.accept(blockAt(0, 0, 1))).toEqual({ ok: false, loss: { kind: "malformed" } });
  });
});

describe("shift blocks (! TS version 2)", () => {
  /** pfn-shift.txt `shift_samples_ride_the_event_stream`: four 16 bit samples of `keyp`, a period of 150000 ticks. */
  const SHIFT_BLOCK = "IAAABGtleXAQAAQAAPCTCQCrzQHwkwmrzQHwkwmrzQHwkwmrzQ==";

  const shift = (...bytes: number[]): ShiftBlock => decodeShiftBlock(Uint8Array.from(bytes));

  it("carries the instance and every sample", () => {
    const decoded = decodeTsPayload(SHIFT_BLOCK);
    if (decoded.kind !== "shift") throw new Error("not a shift block");
    const b = decoded.block;
    expect([b.seq, b.function, b.bits, b.lost, b.kind]).toEqual([0, "keyp", 16, 0, "local"]);
    expect(b.samples.map((s) => [s.period, s.ticks])).toEqual([
      [0n, 150000n],
      [1n, 300000n],
      [2n, 450000n],
      [3n, 600000n],
    ]);
  });

  it("without samples it has no time kind and tells the lost periods", () => {
    const b = shift(0x20, 5, 0, 1, 0x61, 8, 0, 0, 8);
    expect([b.seq, b.lost, b.kind, b.samples]).toEqual([5, 8, null, []]);
  });

  it("a wide sample takes ceil(bits / 8) bytes", () => {
    const b = shift(0x20, 0, 0, 1, 0x61, 12, 0, 1, 0, 1, 1, 7, 0x0a, 0xbc);
    expect(Array.from(b.samples[0].value)).toEqual([0x0a, 0xbc]);
    expect([b.samples[0].ticks, b.samples[0].period]).toEqual([1n, 7n]);
  });

  it("truncated blocks are refused at every cut", () => {
    const full = base64Decode(SHIFT_BLOCK);
    for (let cut = 0; cut < full.length; cut++) parseError(() => decodeShiftBlock(full.slice(0, cut)));
    parseError(() => decodeShiftBlock(Uint8Array.from([...full, 0])));
  });

  it("out of range fields are refused", () => {
    const ok = (idLen: number, bits: number, count: number): number[] => [
      0x20, 0, 0, idLen, ...new Array<number>(idLen).fill(0x61), bits & 0xff, bits >> 8, count, 0,
    ];
    expect(shift(...ok(1, 8, 0)).bits).toBe(8);
    expect(shift(...ok(12, 512, 0)).bits).toBe(512);
    for (const bad of [ok(0, 8, 0), ok(13, 8, 0), ok(1, 0, 0), ok(1, 513, 0), ok(1, 8, 33)]) {
      parseError(() => shift(...bad));
    }
    const flagged = ok(1, 8, 0);
    flagged[0] = 0x21;
    parseError(() => shift(...flagged));
    const text = ok(1, 8, 0);
    text[4] = 0x80;
    parseError(() => shift(...text));
    parseError(() => shift(0x20, 0, 0, 1, 0x61, 8, 0, 1, 0, 3, 0, 0, 0xff));
    parseError(() => shift(0x10, 0, 0, 1, 0x61, 8, 0, 0, 0));
  });

  const shiftBlock = (seq: number): ShiftBlock => ({ seq, function: "keyp", bits: 8, lost: 0, kind: null, samples: [] });
  const input = (seq: number, end: boolean): EventBlock => ({ seq, stall: false, end, lost: 0, kind: "local", events: [] });

  it("a number gap is a loss apart from the input numbering", () => {
    const m = new StreamMonitor();
    expect(m.observeShift(shiftBlock(0))).toBeNull();
    expect(m.observe(input(0, false))).toBeNull();
    expect(m.observeShift(shiftBlock(3))).toEqual({ kind: "seq_gap", stream: "shift", expected: 1, got: 3, missing: 2 });
    expect(m.observeShift(shiftBlock(3))).toBeNull();
    expect(m.observeShift(shiftBlock(4))).toBeNull();
    // The END block of the input events starts both numberings again.
    expect(m.observe(input(1, true))).toBeNull();
    expect(m.observeShift(shiftBlock(0))).toBeNull();
    expect(m.observe(input(0, false))).toBeNull();
  });

  it("a damaged block keeps its own numbering in step and names it", () => {
    const m = new StreamMonitor();
    expect(m.observeCorrupt("IAAABGtleXA=", "cut")).toMatchObject({ kind: "corrupt", stream: "shift" });
    expect(m.observeShift({ ...shiftBlock(1) })).toBeNull();
    expect(m.observeCorrupt("EAAAAAAAAAAB", "cut")).toMatchObject({ kind: "corrupt", stream: "inputs" });
    // A head that cannot be read: neither numbering is known.
    expect(m.observeCorrupt("!!!", "bad")).toEqual({ kind: "corrupt", stream: null, reason: "bad" });
    expect(m.observeShift(shiftBlock(9))).toBeNull();
    expect(m.observe(input(9, false))).toBeNull();
  });
});

describe("xfer diag", () => {
  it("answer", () => {
    const d = parseXferDiag("maxcycle_us=0 maxused=2 lost=0 stalls=0 blocks=1");
    expect([d.maxused, d.blocks]).toEqual([2, 1n]);
    parseError(() => parseXferDiag("maxcycle_us=0 maxused=2 lost=0 stalls=0"));
  });
});

describe("Connection: pushed events of the instances", () => {
  async function rig(): Promise<{ conn: Connection; port: FakePort }> {
    const port = new FakePort();
    port.onCommand = (cmd) => port.feed(cmd === "version" ? "OK fw=0.1.3 proto=2" : "OK");
    const conn = await Connection.fromPort(port);
    conn.setTimeout(500);
    return { conn, port };
  }

  it("every kind reaches the subscriber and its named listener", async () => {
    const { conn, port } = await rig();
    const seen: string[] = [];
    const unsubscribe = await conn.subscribeEvents((e) => seen.push(e.type));
    const named: string[] = [];
    for (const name of ["clk-done", "servo-done", "seq-done", "uart-rx", "uart-tx-done", "burst-data", "burst-done", "shift-change", "shift-samples"] as const) {
      conn.on(name, () => named.push(name));
    }
    port.feed(
      "! CLK_DONE fn=c0",
      "! SERVO_DONE fn=s0",
      "! SEQ_DONE fn=i0 state=done",
      "! UART_RX fn=u0 len=1 data=41 lost=0 framing=0",
      "! UART_TX_DONE fn=u0",
      `! BD ${"EAAAAAAAAAAB"}`,
      "! BURST_DONE fn=s0 state=done dir=rx bytes=2 lost=0 blocks=1 stalls=0",
      "! SHIFT_CHANGE fn=k0 value=0x01 changed=0x01 t=5",
      "! TS IAAABGtleXAQAAQAAPCTCQCrzQHwkwmrzQHwkwmrzQHwkwmrzQ==",
    );
    expect(seen).toEqual([
      "clk_done",
      "servo_done",
      "seq_done",
      "uart_rx",
      "uart_tx_done",
      "burst_data",
      "burst_done",
      "shift_change",
      "shift_samples",
    ]);
    expect(named).toEqual([
      "clk-done",
      "servo-done",
      "seq-done",
      "uart-rx",
      "uart-tx-done",
      "burst-data",
      "burst-done",
      "shift-change",
      "shift-samples",
    ]);
    await unsubscribe();
    await conn.close();
  });

  it("a malformed event that must not pass unseen is a corrupt loss, not a log line", async () => {
    const { conn, port } = await rig();
    const logged: string[] = [];
    conn.logError = (m) => logged.push(m);
    const losses: unknown[] = [];
    conn.on("loss", (l) => losses.push(l));
    port.feed("! SEQ_DONE fn=i0", "! BD !!!", "! BURST_DONE nonsense", "! SHIFT_CHANGE fn=k0", "! UART_RX len=x");
    expect(logged).toEqual([]);
    expect(losses).toHaveLength(5);
    for (const loss of losses) expect(loss).toMatchObject({ kind: "corrupt", stream: null });
    // A malformed event outside the list is only logged.
    port.feed("! CLK_DONE");
    expect(logged).toHaveLength(1);
    expect(losses).toHaveLength(5);
    await conn.close();
  });

  it("a shift block gap is reported on the shift numbering ahead of the block", async () => {
    const { conn, port } = await rig();
    const seen: unknown[] = [];
    const unsubscribe = await conn.subscribeEvents((e) => seen.push(e));
    // seq 0 first, then a block of seq 2 (empty shift block of `a`).
    const empty = (seq: number): string => {
      const b = Uint8Array.from([0x20, seq, 0, 1, 0x61, 8, 0, 0, 0]);
      return `! TS ${Buffer.from(b).toString("base64")}`;
    };
    port.feed(empty(0), empty(2));
    expect(seen.map((e) => (e as { type: string }).type)).toEqual(["shift_samples", "loss", "shift_samples"]);
    expect(seen[1]).toMatchObject({ kind: "seq_gap", stream: "shift", expected: 1, got: 2, missing: 1 });
    await unsubscribe();
    await conn.close();
  });
});
