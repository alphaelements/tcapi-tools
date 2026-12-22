// Conformance of the mock device model against the dio golden transcripts.
//
// Every golden case whose requests and directives the model implements is
// replayed on a fresh MockDeviceCore (the harness resets the device before
// every case, as the golden README requires) and the lines it emits are
// compared byte for byte with the transcript. Cases that need something the
// model deliberately lacks (flash faults, binary framing, the pattern
// timeout) are listed with their reason; the test also pins how many cases
// are replayed so the filter cannot silently swallow the corpus.

import { describe, expect, it } from "vitest";
import { parseGolden, type GoldenCase } from "./golden";
import { MockDeviceCore, type MapFault, type ResetCause, type UsbState } from "./mock-device-core";
import type { PartSetup, ShiftExpectation } from "./mock-shift";

const files = import.meta.glob<string>("../../../protocol/golden/*.txt", {
  query: "?raw",
  import: "default",
  eager: true,
});

/// Directives the replay can drive.
const SUPPORTED_DIRECTIVES = new Set([
  "in",
  "advance",
  "expect_pins",
  "sync_edge",
  "sync_train",
  "dtr",
  "usb",
  "reboot",
  "fault",
  "shift_part",
  "expect_shift",
]);
const UNSUPPORTED_REASON: Record<string, string> = {
  send_hex: "binary framing",
  clock_ppm: "clock offset of the device (servo estimate)",
  sync_pulse: "pulse width model of the sync servo",
  stream_loss: "capture loss injection",
  host_read: "host that stops reading",
  build: "alternative device builds",
};

/// Requests of the function-instance commands and of a map with function
/// instances: the model has no allocator and no engines of these kinds. The
/// shift registers, the instance list (`map fn`) and the SPI, I2C and UART
/// buses (against the default wires: a looped-back SPI target, no I2C target,
/// no UART peer) are modelled.
const UNSUPPORTED_REQUESTS: readonly (readonly [RegExp, string])[] = [
  [/^(bus|seq|burst|xfer diag) /i, "on-board sequences, bursts and the unified bus transfer"],
  [/^(pwm|servo|clk) /i, "pwm/servo/clk arithmetic of the firmware (pfn-pwm, pfn-servo, pfn-clk)"],
  [/\[target\./, "wirings (targets)"],
  [/period_ns=/, "the map's period_ns (pwm slice period)"],
  [/kind=x_unknown/, "a function kind the firmware does not know"],
];

/// Why a case cannot be replayed on the model, or null if it can.
function exclusionReason(c: GoldenCase): string | null {
  // A periodic capture that keeps its samples rides the event stream as shift blocks (docs/30
  // 14.12) while `subscribe on` runs; the model does not make the blocks.
  const requests = c.items.flatMap((i) => (i.kind === "request" ? [i.line] : []));
  if (requests.some((r) => /^subscribe on/i.test(r)) && requests.some((r) => /^shift start/i.test(r))) {
    return "shift blocks of the event stream";
  }
  // The allocator of the firmware (PIO program space, engines) decides these refusals; only the
  // ones the harness injects (`~ fault map_*`) are modelled.
  const injects = c.items.some((i) => i.kind === "directive" && i.name === "fault");
  const allocates = c.items.some((i) => i.kind === "request" && i.expect.some((l) => /resource=/.test(l)));
  if (allocates && !injects) return "resource allocation of the firmware";
  for (const item of c.items) {
    if (item.kind === "vector") return "codec vector, not a replay transcript";
    // The flash write failure is the one injected fault the model lacks.
    if (item.kind === "directive" && item.name === "fault" && !/^map_/.test(item.args)) {
      return "fault injection (flash)";
    }
    if (item.kind === "directive" && !SUPPORTED_DIRECTIVES.has(item.name)) {
      if (/^expect_|_target$|_fault$|_peer$|_rx$|_drop$|_part$/.test(item.name)) {
        return "function instance directive";
      }
      return UNSUPPORTED_REASON[item.name] ?? `directive ${item.name}`;
    }
    if (item.kind === "request" && item.expect.some((l) => l.includes("code=PIN_GROUP"))) {
      return "slice and channel sharing rules of the pin groups";
    }
    if (item.kind === "request") {
      for (const [pattern, reason] of UNSUPPORTED_REQUESTS) {
        if (pattern.test(item.line)) return reason;
      }
      // `sync start_at` that the golden accepts needs the PIO-latched start;
      // the refusal of a device that is not locked is modelled.
      if (/^sync start_at/i.test(item.line) && item.expect[0] !== "ERR SYNC_STATE") {
        return "sync start_at scheduling (PIO-latched start)";
      }
    }
  }
  return null;
}

function parseAdvance(args: string): number {
  const m = /^(us|ns)=(\d+)$/.exec(args);
  if (!m) throw new Error(`bad advance directive: ${args}`);
  return Number(m[2]) * (m[1] === "us" ? 1000 : 1);
}

function parseMapFault(args: string): MapFault {
  if (args === "map_no_resource" || args === "map_bad_map" || args === "map_busy") return args;
  throw new Error(`unsupported fault: ${args}`);
}

function parseUsbState(args: string): UsbState {
  if (args === "suspend" || args === "reset" || args === "configured" || args === "unenumerated") {
    return args;
  }
  throw new Error(`bad usb directive: ${args}`);
}

function parseResetCause(args: string): ResetCause {
  const m = /^cause=(por|wdt|soft|bor|other)$/.exec(args);
  if (!m) throw new Error(`bad reboot directive: ${args}`);
  return m[1] as ResetCause;
}

/// `key=value` words of a directive.
function keyValues(args: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const word of args.split(/\s+/).filter(Boolean)) {
    const eq = word.indexOf("=");
    if (eq <= 0) {
      if (word === "remove") out.set("remove", "1");
      else throw new Error(`directive word is not key=value: ${word}`);
    } else out.set(word.slice(0, eq), word.slice(eq + 1));
  }
  return out;
}

function dirOf(value: string): "in" | "out" {
  if (value === "in" || value === "out") return value;
  throw new Error(`bad shift part kind: ${value}`);
}

function edgeOf(value: string): "rising" | "falling" {
  if (value === "rising" || value === "falling") return value;
  throw new Error(`bad edge: ${value}`);
}

function parseShiftPart(args: string): PartSetup {
  const kv = keyValues(args);
  const get = (key: string) => kv.get(key);
  const first = get("first_visible");
  const oe = get("oe");
  return {
    clk: Number(get("clk")),
    kind: get("kind") === undefined ? undefined : dirOf(get("kind") as string),
    bits: get("bits") === undefined ? undefined : Number(get("bits")),
    value: get("value"),
    firstVisible: first === undefined ? undefined : first === "1",
    edge: get("edge") === undefined ? undefined : edgeOf(get("edge") as string),
    oeActiveLow: oe === undefined ? undefined : oe === "low",
    remove: kv.has("remove"),
  };
}

function parseExpectShift(args: string): ShiftExpectation {
  const kv = keyValues(args);
  const num = (key: string) => (kv.has(key) ? Number(kv.get(key)) : undefined);
  const level = (key: string) => (kv.has(key) ? kv.get(key) === "high" : undefined);
  const flag = (key: string) => (kv.has(key) ? kv.get(key) === "1" : undefined);
  const out = kv.get("out");
  return {
    clk: Number(kv.get("clk")),
    clocks: num("clocks"),
    transfers: num("transfers"),
    latchEvents: num("latch_events"),
    latchWidthCycles: num("latch_width_cycles"),
    latchToClockCycles: num("latch_to_clock_cycles"),
    freqHz: num("freq_hz"),
    idleHigh: level("idle"),
    latchActiveLow: kv.has("latch") ? kv.get("latch") === "low" : undefined,
    out: out === undefined ? undefined : out.replace(/^0x/i, ""),
    enabled: flag("enabled"),
    clearHigh: level("clear"),
    running: flag("running"),
  };
}

/// Replay one case; returns the first mismatch or null.
function replay(c: GoldenCase): string | null {
  const dev = new MockDeviceCore();
  for (const item of c.items) {
    let actual: string[];
    if (item.kind === "vector") continue;
    if (item.kind === "request") {
      actual = [...dev.execute(item.line), ...dev.takeEvents()];
    } else if (item.name === "in") {
      dev.driveInputs(Number(item.args));
      actual = dev.takeEvents();
    } else if (item.name === "advance") {
      dev.advance(parseAdvance(item.args));
      actual = dev.takeEvents();
    } else if (item.name === "sync_edge") {
      dev.syncEdge();
      actual = dev.takeEvents();
    } else if (item.name === "sync_train") {
      if (item.args === "stop") dev.stopSyncTrain();
      else dev.syncTrain(Number(/^period=(\d+)$/.exec(item.args)?.[1]));
      actual = dev.takeEvents();
    } else if (item.name === "fault") {
      dev.armMapFault(parseMapFault(item.args));
      actual = dev.takeEvents();
    } else if (item.name === "dtr") {
      dev.setDtr(item.args === "1");
      actual = dev.takeEvents();
    } else if (item.name === "usb") {
      dev.setUsbState(parseUsbState(item.args));
      actual = dev.takeEvents();
    } else if (item.name === "reboot") {
      dev.reboot(parseResetCause(item.args));
      actual = dev.takeEvents();
    } else if (item.name === "shift_part") {
      dev.setupShiftPart(parseShiftPart(item.args));
      actual = dev.takeEvents();
    } else if (item.name === "expect_shift") {
      const problems = dev.checkShift(parseExpectShift(item.args));
      if (problems.length > 0) return problems.join("\n");
      actual = dev.takeEvents();
    } else {
      // expect_pins out=0x...
      const want = Number(/^out=(0x[0-9a-fA-F]+)$/.exec(item.args)?.[1]);
      const got = dev.physicalOutputs;
      if (got !== want) {
        return `expect_pins: physical outputs 0x${got.toString(16)} != 0x${want.toString(16)}`;
      }
      actual = dev.takeEvents();
    }
    if (JSON.stringify(actual) !== JSON.stringify(item.expect)) {
      const what = item.kind === "request" ? `> ${item.line}` : `~ ${item.name} ${item.args}`;
      return `${what}\n  expected: ${JSON.stringify(item.expect)}\n  actual:   ${JSON.stringify(actual)}`;
    }
  }
  return null;
}

const corpus = Object.entries(files).map(([path, text]) => {
  const name = path.split("/").pop() as string;
  return { name, cases: parseGolden(name, text) };
});

const EXPECTED_FILES = [
  "boundary.txt",
  "burst.txt",
  "bus-sim.txt",
  "errors.txt",
  "events.txt",
  "i2c.txt",
  "io.txt",
  "map-v3.txt",
  "map.txt",
  "pattern.txt",
  "pfn-clk.txt",
  "pfn-pwm.txt",
  "pfn-servo.txt",
  "pfn-shift.txt",
  "pfn-sim.txt",
  "reset.txt",
  "safety.txt",
  "seq.txt",
  "spi.txt",
  "stream.txt",
  "sync.txt",
  "timestamp.txt",
  "uart.txt",
  "version-info.txt",
  "xfer-events.txt",
];

describe("golden corpus is available", () => {
  it("loads every transcript file", () => {
    expect(corpus.map((f) => f.name).sort()).toEqual(EXPECTED_FILES);
  });
});

for (const file of corpus) {
  const eligible = file.cases.filter((c) => exclusionReason(c) === null);
  // A corpus file might in principle be entirely made of cases the model
  // lacks (function instance commands, codec vectors); skip describing it
  // rather than emit an empty suite.
  if (eligible.length === 0) continue;

  describe(`mock device replays ${file.name}`, () => {
    for (const c of eligible) {
      it(`${c.title || "case"} (line ${c.line})`, () => {
        expect(replay(c)).toBeNull();
      });
    }
  });
}

describe("replay coverage", () => {
  const counts = new Map(
    corpus.map((f) => [
      f.name,
      {
        total: f.cases.length,
        replayed: f.cases.filter((c) => exclusionReason(c) === null).length,
      },
    ]),
  );

  // Floors, not exact counts: a new golden case must not break the test, but
  // a filter that starts dropping cases must. The arithmetic of pwm, servo
  // and clk and the on-board sequences and bursts (bus, seq, burst) are not
  // replayed: the model has no engines for them. The shift registers
  // (pfn-shift) and the buses (spi, i2c, uart) are modelled, and `map fn`
  // lists every kind of a map (map-v3).
  const FLOORS: Record<string, number> = {
    "version-info.txt": 16,
    "map.txt": 28,
    "map-v3.txt": 24,
    "pfn-sim.txt": 6,
    // 23 of 28: the five cases that keep samples while subscribed need the shift blocks.
    "pfn-shift.txt": 23,
    "io.txt": 22,
    "pattern.txt": 44,
    "timestamp.txt": 33,
    "sync.txt": 34,
    "stream.txt": 18,
    "reset.txt": 11,
    "errors.txt": 20,
    "events.txt": 8,
    // Without send_hex (binary framing) and flash faults.
    "boundary.txt": 14,
    // 58 of 59: the one case that needs send_hex is excluded.
    "safety.txt": 58,
    // The cases that need no peer, target or fault on the wires of the bus (those use ~ spi_target,
    // ~ i2c_target, ~ uart_rx and the like) and no allocator refusal.
    "spi.txt": 16,
    "i2c.txt": 4,
    "uart.txt": 4,
  };
  for (const [name, floor] of Object.entries(FLOORS)) {
    it(`replays at least ${floor} cases of ${name}`, () => {
      expect(counts.get(name)?.replayed ?? 0).toBeGreaterThanOrEqual(floor);
    });
  }

  it("replays at least 355 cases overall", () => {
    const replayed = [...counts.values()].reduce((sum, c) => sum + c.replayed, 0);
    expect(replayed).toBeGreaterThanOrEqual(355);
  });

  it("every excluded case has a stated reason", () => {
    for (const f of corpus) {
      for (const c of f.cases) {
        const reason = exclusionReason(c);
        if (reason !== null) expect(reason.length).toBeGreaterThan(0);
      }
    }
  });
});
