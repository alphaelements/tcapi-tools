// ============================================================
// mock-device.ts — browser-only virtual Tcapi-DIO for E2E tests
//
// Installed from main.tsx when the page is opened with `?mock`
// (dev server only). Replaces the Tauri IPC layer via the official
// @tauri-apps/api mocks, so the production store/components run
// unchanged: invoke() hits the virtual device below and listen()
// receives the same `tcapi://*` events the Rust backend emits.
//
// The device itself is MockDeviceCore (mock-device-core.ts), a model of the
// dio main wire that is replayed against the golden transcripts. This file
// is the thin counterpart of the Rust backend: every Tauri command is turned
// into the wire line(s) the SDK would send, the response is parsed back, and
// the traffic is logged as `tcapi://log` like the SDK's traffic hook does.
//
// The virtual device mirrors the rig wiring: the k-th output pin is looped
// back to the k-th input pin, so toggling an output flips the matching input,
// generates waveform edges and, when armed, timestamp events.
//
// Test hooks live on window.__TCAPI_MOCK__ (files written via
// write_text_file, forced ts overflow, raw device state).
// ============================================================

import { mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import {
  GOLDEN_UID,
  MockDeviceCore,
  TICK_HZ,
  UnsupportedCommand,
  type MapFault,
  type UsbState,
} from "./mock-device-core";
import { FEATURES_ALL } from "./features";
import type { WireFnEdit } from "./fn-edit";
import { editDraftItems } from "./mock-draft";
import { PIN_MAP_DEFAULT, mapStageLines, stageLines, type WirePinMap } from "./pinmap";
import { decodeTsLine } from "./ts-block";
import { VALID_DIO_MASK } from "./pins";
import { heartbeatIntervalMs, type SafetyConfig } from "./safety";

/// Largest `ts get` the protocol answers in one response.
const TS_GET_MAX = 63;
/// The columns of a `caps fn` row the frontend holds as fields; every other
/// `key=value` is a limit of the kind.
const CAPS_FN_COLUMNS = new Set(["kind", "ver", "signals", "pins", "safety", "time", "tick_ns", "share_group"]);
/// `time_kind` of a `ts get` row / `timeKind` of an event block, by wire code.
const TIME_KIND_NAMES = ["local", "global", "holdover"] as const;
/// Longest `pattern add` line the device accepts.
const MAX_LINE_BYTES = 256;
/// How often virtual time follows the wall clock.
const CLOCK_TICK_MS = 5;
/// `devnum` sentinel for "unassigned" (wire `devnum=255`).
const DEVNUM_UNASSIGNED = 255;

/// Map the rig boots with (saved in the virtual flash): GP0-GP11 are
/// outputs, every other pin an input with pull-down and edge events.
const RIG_MAP: WirePinMap = {
  ...PIN_MAP_DEFAULT,
  direction: 0x00000fff,
  pull_down: (VALID_DIO_MASK & ~0x00000fff) >>> 0,
  edge: (VALID_DIO_MASK & ~0x00000fff) >>> 0,
};

/// Map the canned `sample.toml` of the file dialog evaluates to: GP0-GP7 are
/// outputs.
const SAMPLE_MAP: WirePinMap = {
  ...PIN_MAP_DEFAULT,
  direction: 0x000000ff,
  pull_down: (VALID_DIO_MASK & ~0x000000ff) >>> 0,
  edge: (VALID_DIO_MASK & ~0x000000ff) >>> 0,
};

/// The draft the canned `sample.toml` of the map file dialog stands for: GP0-GP7
/// outputs, a PWM on GP20 and a servo on GP21 (an empty item separates the
/// sections, as in a map file).
const SAMPLE_FILE_DRAFT: readonly string[] = [
  "version=3",
  "[pins]",
  ...Array.from({ length: 8 }, (_, gp) => `GP${gp}=dir=out,def=false,invert=false`),
  "",
  "[fn.pwm0]",
  "kind=pwm",
  "pin=GP20",
  "",
  "[fn.servo0]",
  "kind=servo",
  "pin=GP21",
];

/// Steps the canned `sample.toml` pattern evaluates to (200 ns ticks).
const SAMPLE_PATTERN = [
  { out_bits: 0x1, hold_ticks: 500 },
  { out_bits: 0x3, hold_ticks: 1000 },
  { out_bits: 0x7, hold_ticks: 500 },
  { out_bits: 0xf, hold_ticks: 1500 },
];

/// Device number of the healthy mock unit.
const GOOD_DEVICE_NUMBER = 42;
/// Device number of the second healthy mock unit (multi-device scenarios:
/// the app connects to one unit at a time, so "two devices" is modelled as
/// two devices to choose from, not two simultaneous connections).
const SECOND_DEVICE_NUMBER = 43;

const DEVICES = [
  {
    uid: "MOCKA1B2C3D4E5F6",
    device_number: GOOD_DEVICE_NUMBER,
    port: "/dev/mock0",
    version: "0.1.3",
  },
  {
    uid: "MOCKOLDFW0000001",
    device_number: null,
    port: "/dev/mock1",
    version: "0.1.0",
  },
  {
    uid: "MOCKB2C3D4E5F6A1",
    device_number: SECOND_DEVICE_NUMBER,
    port: "/dev/mock2",
    version: "0.1.3",
  },
];

/// `caps feat=` of the units that are not fully featured, by port. The
/// second healthy unit runs firmware from before the safety features (sync
/// and reset only), so the GUI must hide every safety control for it.
const LEGACY_FEATURES: Record<string, number> = { "/dev/mock2": 0x03 };

/// What the canned `safety.toml` of the file dialog evaluates to.
const SAMPLE_SAFETY: SafetyConfig = {
  watchdog_ms: 1000,
  usbsafe: true,
  groups: [0x00000003, 0x0000000c],
};

const ERROR_TEXT: Record<string, string> = {
  BAD_CMD: "unknown command",
  UNKNOWN_CMD: "unknown command",
  BAD_PARAM: "invalid parameter",
  BAD_MAP: "map validation failed",
  BUSY: "device is busy",
  FLASH: "flash write/read failed",
  TOO_LONG: "payload too long",
  LINE_TOO_LONG: "payload too long",
  NOT_ARMED: "timestamp not armed",
  SYNC_STATE: "invalid sync state transition",
  NO_RESOURCE: "required resource not configured",
  NOT_RUNNING: "pattern not running",
  FAILSAFE: "failsafe latch is set",
  OWNED_BY_FN: "the pin is owned by a function instance",
  OUT_OF_RANGE: "value outside the supported range",
};

/// The message the backend gives a device error (the SDK's `SdkError`
/// display, then the continuation lines of a counted error one per line, as
/// the Rust `err()` does): the name and a text, the reason word of a
/// `BAD_MAP`, `fn=<id>` of a `BUSY`, and for `ERR EXCLUSIVE group=<i>
/// mask=0x...` the group and mask.
function deviceErrorText(lines: string[]): string {
  const [code, ...data] = lines[0].slice(4).trim().split(/\s+/);
  const continuation = lines.slice(1).map((l) => "  " + l.trim());
  let head: string;
  if (code === "EXCLUSIVE") {
    const kv = fields("EXCLUSIVE " + data.join(" "));
    head = `device error: EXCLUSIVE (exclusive group ${kv.group} would be violated, mask ${kv.mask})`;
  } else if (code === "NAK") {
    head = `device error: NAK (no acknowledge at ${fields("NAK " + data.join(" ")).at})`;
  } else if (code === "OWNED_BY_FN") {
    head = `device error: OWNED_BY_FN (the pin is owned by ${fields("OWNED " + data.join(" ")).owner})`;
  } else {
    head = `device error: ${code} (${ERROR_TEXT[code] ?? code})`;
    const word = data.find((t) => !t.includes("="));
    if (code === "BAD_MAP" && word) head += `: ${word}`;
    const fn = data.find((t) => t.startsWith("fn="));
    if (code === "BUSY" && fn) head += ` ${fn}`;
  }
  return [head, ...continuation].join("\n");
}

export interface MockHandle {
  /// Force the next ts_get to report a device-side ring overflow.
  forceOverflow: boolean;
  /// Files captured by write_text_file (path → contents).
  files: Record<string, string>;
  /// Drive the output word directly (loopback feeds the inputs), as if
  /// an external source toggled the wires — for tests that need edges
  /// while the Output tab is not on screen. Wire word: bit = GP.
  pulse: (values: number) => void;
  /// An external master starts (period in ticks) or stops (`null`) sending
  /// sync pulses on GP28: a slave that is `sync arm`-ed hears them and locks.
  /// A test's stand-in for a master elsewhere on the bus (the mock does not
  /// model the bus itself).
  syncTrain: (periodTick: number | null) => void;
  /// Make the next `map check` / `map commit` that can answer it fail once
  /// with the simulator's injected error (ERR NO_RESOURCE / BAD_MAP / BUSY
  /// with their continuation lines).
  injectMapFault: (fault: MapFault) => void;
  /// Make the next `map_apply_file` fail with this message (a `version = 2`
  /// file, a syntax error: the SDK's `file:line: message` shape), once.
  mapFileError: string | null;
  /// The items of the map file the next `map_apply_file` applies instead of the canned sample
  /// (`version=3`, `[pins]`, `[fn.<id>]`, ... one per entry), once.
  mapFileDraft: readonly string[] | null;
  /// What the parallel inputs of the shift register instance `id` hold, as `0x<hex>`: the mock
  /// has no part on its wires.
  driveShiftInput: (id: string, value: string) => void;
  /// Hang an I2C register device on the bus (none by default: every address NAKs), with `regs`
  /// stored from register 0. The mock has no part on its wires.
  i2cTarget: (addr: number, regs?: number[]) => void;
  /// A peer sends `data` (and `bad` frames with a low stop bit) to the RX pin of the UART instance
  /// `id`; kept only while the instance's receive is on.
  uartPeer: (id: string, data: number[], bad?: number) => void;
  /// Stop virtual time following the wall clock (`true`) so a test moves it
  /// itself with `advanceMs`; `false` lets it follow the wall clock again from
  /// where it stands. The servo and the stream timers run on virtual time, so
  /// a test of a 4 ms holdover is not at the mercy of a slow machine.
  freezeClock: (frozen: boolean) => void;
  /// Move frozen virtual time forward by `ms` milliseconds.
  advanceMs: (ms: number) => void;
  /// Make the frontend receive a `tcapi://stream-loss` (the SDK's `StreamLoss`
  /// as JSON, e.g. `{ kind: "seq_gap", stream: "inputs", expected: 1, got: 3,
  /// missing: 2 }`): the mock device has no link that loses blocks.
  emitStreamLoss: (loss: Record<string, unknown>) => void;
  /// Commands the mock device received, in order (wire lines, handshake and
  /// heartbeat pings excluded), for tests of what a UI action sends.
  sent: string[];
  /// Make the next `safety_load_toml` fail with this message (the SDK's
  /// `file:line: message` shape), once.
  safetyTomlError: string | null;
  /// The host heartbeat dies with this message, as when a ping fails: the
  /// backend reports `tcapi://heartbeat-failed` and the watchdog, left unfed,
  /// trips on the virtual clock.
  failHeartbeat: (message: string) => void;
  /// The USB state the device sees (`usbsafe` trips when it leaves configured).
  usb: (state: UsbState) => void;
  /// Raw device state, for assertions (wire words: bit = GP).
  state: {
    connected: boolean;
    subscribed: boolean;
    outputs: number;
    inputs: number;
    tsArmed: boolean;
    deviceNumber: number;
    /// Watchdog timeout the heartbeat is feeding (0 = no heartbeat).
    heartbeatMs: number;
  };
}

declare global {
  interface Window {
    __TCAPI_MOCK__?: MockHandle;
  }
}

function hex(v: number): string {
  return "0x" + (v >>> 0).toString(16);
}

/// `OK k=v k=v` → fields. Values stay text.
function fields(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const tok of header.split(/\s+/).slice(1)) {
    const eq = tok.indexOf("=");
    if (eq > 0) out[tok.slice(0, eq)] = tok.slice(eq + 1);
  }
  return out;
}

function num(fieldsOf: Record<string, string>, key: string): number {
  const v = Number(fieldsOf[key]);
  if (!Number.isFinite(v)) throw `mock device: missing or bad field ${key}`;
  return v >>> 0;
}

function parseSafety(f: Record<string, string>) {
  return {
    wdog_ms: num(f, "wdog_ms"),
    remaining_ms: num(f, "remaining_ms"),
    failsafe: f.failsafe === "1",
    cause: f.cause,
    usbsafe: f.usbsafe === "1",
    excl: num(f, "excl"),
  };
}

/// `map get` → the digital I/O map and the number of function instances.
function parseMapView(header: string): { pins: WirePinMap; fn_count: number } {
  const f = fields(header);
  return {
    pins: {
      flags: num(f, "flags"),
      direction: num(f, "dir"),
      pull_up: num(f, "pu"),
      pull_down: num(f, "pd"),
      out_default: num(f, "def"),
      out_polarity: num(f, "opol"),
      in_polarity: num(f, "ipol"),
      edge: num(f, "edge"),
    },
    fn_count: num(f, "fn_count"),
  };
}

/// The rows of a counted answer (`OK count=N` and N lines) as `key=value`
/// field records.
function rows(lines: string[]): Record<string, string>[] {
  return lines.slice(1).map((l) => fields("OK " + l.trim()));
}

interface WireStep {
  out_bits: number;
  hold_ticks: number;
}

/// `pattern add` lines for `steps`, packed up to the line limit.
function patternAddLines(steps: WireStep[]): string[] {
  if (steps.length === 0) throw "invalid argument: pattern must have at least one step";
  const prefix = "pattern add";
  const lines: string[] = [];
  let line = prefix;
  for (const s of steps) {
    const text = `${hex(s.out_bits)}:${s.hold_ticks}`;
    if (line.length + 1 + text.length > MAX_LINE_BYTES) {
      lines.push(line);
      line = prefix;
    }
    line += " " + text;
  }
  lines.push(line);
  return lines;
}

/// ` <key>=<hex>` of the bytes of a request (the backend sends them as numbers), nothing for none.
function hexArg(key: string, bytes: unknown): string {
  const list = (bytes as number[] | undefined) ?? [];
  return list.length === 0 ? "" : ` ${key}=${list.map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/// The SDK's `XferResult` of the answer of a transfer.
function xferResult(f: Record<string, string>) {
  const data = f.data === undefined ? [] : (f.data.match(/../g) ?? []).map((b) => parseInt(b, 16));
  return {
    wrote: f.wrote === undefined ? null : Number(f.wrote),
    len: num(f, "len"),
    data,
    unstuck: f.unstuck === "1",
  };
}

export function installMockDevice(): void {
  let connected = false;
  /// Port of the currently (or most recently) connected unit, to tell a
  /// reconnect of the same unit from switching to a different one.
  let connectedPort: string | null = null;
  /// Whether the UI forwarder is attached (the backend only forwards push
  /// events to the webview while it is).
  let forwarding = false;
  let core = new MockDeviceCore({
    uid: GOLDEN_UID,
    flashMap: RIG_MAP,
    devnum: GOOD_DEVICE_NUMBER,
    loopback: true,
  });
  let clockOriginMs = performance.now();
  /// Virtual time stands still on the wall clock (`freezeClock`).
  let clockFrozen = false;

  const handle: MockHandle = {
    forceOverflow: false,
    files: {},
    pulse: (values: number) => {
      run(`write ${hex(values)} ${hex(core.currentMap.direction)}`);
    },
    syncTrain: (periodTick: number | null) => {
      requireConnected();
      tick();
      if (periodTick === null) core.stopSyncTrain();
      else core.syncTrain(periodTick);
      flushEvents();
      syncHandle();
    },
    injectMapFault: (fault: MapFault) => {
      requireConnected();
      core.armMapFault(fault);
    },
    mapFileError: null,
    mapFileDraft: null,
    i2cTarget: (addr: number, regs: number[] = []) => {
      requireConnected();
      core.addI2cTarget(addr, regs);
    },
    uartPeer: (id: string, data: number[], bad = 0) => {
      requireConnected();
      tick();
      core.uartReceive(id, data, bad);
      // The push follows the next poll of the device.
      core.advance(1_000);
      flushEvents();
      syncHandle();
    },
    driveShiftInput: (id: string, value: string) => {
      requireConnected();
      tick();
      core.driveShiftInput(id, value);
      flushEvents();
      syncHandle();
    },
    freezeClock: (frozen: boolean) => {
      requireConnected();
      if (frozen) tick();
      clockFrozen = frozen;
      // Back on the wall clock from the current virtual time.
      if (!frozen) clockOriginMs = performance.now() - core.nowNs / 1e6;
    },
    advanceMs: (ms: number) => {
      requireConnected();
      core.advance(ms * 1e6);
      flushEvents();
      syncHandle();
    },
    emitStreamLoss: (loss: Record<string, unknown>) => {
      void emit("tcapi://stream-loss", loss);
    },
    sent: [],
    state: {
      connected,
      subscribed: false,
      outputs: 0,
      inputs: 0,
      tsArmed: false,
      deviceNumber: core.deviceNumber,
      heartbeatMs: 0,
    },
    safetyTomlError: null,
    failHeartbeat: (message: string) => {
      requireConnected();
      stopHeartbeat();
      void emit("tcapi://heartbeat-failed", { message });
    },
    usb: (state: UsbState) => {
      requireConnected();
      tick();
      core.setUsbState(state);
      flushEvents();
      syncHandle();
    },
  };
  window.__TCAPI_MOCK__ = handle;

  function syncHandle() {
    handle.state = {
      connected,
      subscribed: core.isSubscribed,
      outputs: core.outputs,
      inputs: core.inputs,
      tsArmed: core.isTsArmed,
      deviceNumber: core.deviceNumber,
      heartbeatMs,
    };
  }

  // --- watchdog heartbeat ---
  // The backend keeps an enabled watchdog fed with `ping` every timeout/4
  // (at most 1 s). The mock does the same on the wall clock; the pings are
  // not echoed to the command log (they would bury every other line).
  let heartbeatMs = 0;
  let heartbeatTimer: number | null = null;

  function stopHeartbeat() {
    if (heartbeatTimer !== null) window.clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    heartbeatMs = 0;
  }

  /// Follow the watchdog the device ended up with: restart the heartbeat for
  /// `ms`, or stop it for `0`.
  function followWatchdog(ms: number) {
    stopHeartbeat();
    if (ms === 0) return;
    heartbeatMs = ms;
    heartbeatTimer = window.setInterval(() => {
      if (!connected) return;
      tick();
      core.execute("ping 0");
    }, heartbeatIntervalMs(ms));
  }

  function log(direction: "sent" | "received" | "event", line: string) {
    void emit("tcapi://log", { direction, line });
  }

  /// One pushed `! ...` line: logged, and (while the UI is forwarding) turned
  /// into the `tcapi://*` event the backend forwarder emits. A `! TS` block is
  /// decoded here the way the Rust SDK does; one that does not decode is a
  /// loss the host found itself.
  function deliverPush(line: string) {
    log("event", line);
    if (!forwarding) return;
    const uartRx = /^! UART_RX fn=(\w+) len=(\d+)(?: data=([0-9a-f]+))? lost=(\d+) framing=(\d+)( err=FRAMING)?$/.exec(line);
    const uartDone = /^! UART_TX_DONE fn=(\w+)$/.exec(line);
    const done = /^! PATTERN_DONE loops=(\d+)$/.exec(line);
    const failsafe = /^! FAILSAFE cause=(wdog|usb)$/.exec(line);
    if (line.startsWith("! TS ")) {
      try {
        const block = decodeTsLine(line);
        void emit("tcapi://input-events", {
          seq: block.seq,
          lost: Number(block.lost),
          stall: block.stall,
          end: block.end,
          timeKind: TIME_KIND_NAMES[block.kind],
          events: block.events.map((e) => ({ ticks: Number(e.ticks), inputs: e.inputs })),
        });
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        void emit("tcapi://stream-loss", { kind: "corrupt", stream: null, reason });
      }
    } else if (uartRx) {
      // The SDK's own tagged JSON of the event (`PushEvent::UartRx`, `type` = "uart_rx").
      const bytes = (uartRx[3] ?? "").match(/../g) ?? [];
      void emit("tcapi://function-event", {
        type: "uart_rx",
        function: uartRx[1],
        data: bytes.map((b) => parseInt(b, 16)),
        lost: Number(uartRx[4]),
        framing: Number(uartRx[5]),
        framing_error: uartRx[6] !== undefined,
      });
    } else if (uartDone) {
      void emit("tcapi://function-event", { type: "uart_tx_done", function: uartDone[1] });
    } else if (done) {
      void emit("tcapi://pattern-done", { loops: Number(done[1]) });
    } else if (failsafe) {
      void emit("tcapi://failsafe", { cause: failsafe[1] });
    } else {
      void emit("tcapi://unknown-event", { raw: line });
    }
  }

  /// Turn the device's queued `! ...` lines into log lines and events.
  function flushEvents() {
    for (const line of core.takeEvents()) deliverPush(line);
  }

  /// Let virtual time catch up with the wall clock.
  function tick() {
    if (clockFrozen) {
      flushEvents();
      syncHandle();
      return;
    }
    const target = Math.round((performance.now() - clockOriginMs) * 1e6);
    if (target > core.nowNs) core.advanceTo(target);
    flushEvents();
    syncHandle();
  }

  function requireConnected() {
    if (!connected) throw "Not connected";
  }

  /// Send one line, log the traffic and return the response lines.
  /// Device errors throw the message the Rust backend would return.
  function run(line: string): string[] {
    requireConnected();
    tick();
    log("sent", line);
    handle.sent.push(line);
    const lines = respond(line);
    const header = lines[0] ?? "";
    if (header.startsWith("ERR ")) {
      throw deviceErrorText(lines);
    }
    return lines;
  }

  /// Execute one line: the response lines come back, the push lines the
  /// device sent ahead of it (the END block of `subscribe off`) go to the log
  /// and the event forwarder in wire order, then the rest.
  function respond(line: string): string[] {
    const wire = core.execute(line);
    const pushed = wire.filter((l) => l.startsWith("! "));
    const lines = wire.filter((l) => !l.startsWith("! "));
    for (const l of pushed) deliverPush(l);
    for (const l of lines) log("received", l);
    flushEvents();
    syncHandle();
    return lines;
  }

  /// `run` that returns the fields of the header line.
  function runFields(line: string): Record<string, string> {
    return fields(run(line)[0]);
  }

  function loadPattern(steps: WireStep[]): number {
    patternAddLines(steps); // reject an empty pattern before touching the device
    run("pattern reset");
    let total = 0;
    for (const line of patternAddLines(steps)) {
      total = num(runFields(line), "total");
    }
    return total;
  }

  function tsGet(maxEvents: number) {
    const rows: {
      inputs: number;
      ticks: number;
      time_kind: (typeof TIME_KIND_NAMES)[number];
      timestamp_ns: number;
    }[] = [];
    let overflow = false;
    let remaining = maxEvents;
    if (handle.forceOverflow) core.markTsOverflow();
    while (remaining > 0) {
      const chunk = Math.min(remaining, TS_GET_MAX);
      const lines = run(`ts get ${chunk}`);
      const head = fields(lines[0]);
      overflow = overflow || head.overflow === "1";
      for (const l of lines.slice(1)) {
        const f = fields("OK " + l.trim());
        const ticks = Number(f.t);
        rows.push({
          inputs: num(f, "in"),
          ticks,
          time_kind: TIME_KIND_NAMES[num(f, "k")],
          timestamp_ns: Math.floor((ticks * 1e9) / TICK_HZ),
        });
      }
      remaining -= chunk;
      if (lines.length - 1 < chunk) break;
    }
    return { events: rows, overflow };
  }

  /// `key=value` arguments for the keys given (null / undefined are left out).
  function keyArgs(values: Record<string, unknown>): string {
    return Object.entries(values)
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([k, v]) => ` ${k}=${String(v)}`)
      .join("");
  }

  /// The command word of an instance kind (`clk_count` is driven by `clk`, the
  /// shift register kinds by `shift`).
  function instanceVerb(kind: unknown): string {
    if (kind === "clk_count") return "clk";
    return String(kind).startsWith("shift") ? "shift" : String(kind);
  }

  /// Apply a pin map the way the SDK does: `map stage` (the count line, the
  /// rows), `map check`, `map commit [force]`. A refusal throws with its
  /// continuation lines, and a refused check is never committed.
  function applyPinMap(map: WirePinMap, force: boolean) {
    return applyDraft(mapStageLines(map), force);
  }

  function applyDraft(stage: string[], force: boolean) {
    for (const line of stage) run(line);
    run("map check");
    return rows(run(force ? "map commit force" : "map commit")).map((f) => ({
      function: f.fn,
      change: f.state,
    }));
  }

  /// `caps fn`, following `next=` until a page has none.
  function capsFn() {
    const kinds: unknown[] = [];
    let from: string | null = null;
    for (let page = 0; page < 8; page++) {
      const lines = run(from === null ? "caps fn" : `caps fn ${from}`);
      for (const f of rows(lines)) {
        kinds.push({
          kind: f.kind,
          version: Number(f.ver),
          signals: (f.signals ?? "").split(","),
          pins: Number(f.pins),
          // What is not a named column is a limit of the kind.
          limits: Object.entries(f).filter(([k]) => !CAPS_FN_COLUMNS.has(k)),
        });
      }
      const next = fields(lines[0]).next;
      if (next === undefined) return kinds;
      from = next;
    }
    throw "mock device: caps fn did not end";
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function command(cmd: string, args: any): unknown {
    switch (cmd) {
      // --- dialogs (plugin:dialog) ---
      case "plugin:dialog|open":
        return "/mock/sample.toml";
      case "plugin:dialog|save":
        return "/mock/" + (args?.options?.defaultPath ?? "export.txt");

      // --- discovery / connection ---
      case "discover":
        return DEVICES;
      case "connect": {
        if (args.port === "/dev/mock1") {
          throw `connect ${args.port}: unsupported firmware (old ts format c= p= s=, no tick_hz)`;
        }
        const dev = DEVICES.find((d) => d.port === args.port) ?? DEVICES[0];
        // Power-cycle semantics: a fresh device boots from its own flash
        // (saved map, device number); reconnecting the same unit keeps the
        // RAM-level identity (uid/devnum) it already has, flash included.
        const sameUnit = connectedPort === args.port;
        core = new MockDeviceCore({
          uid: sameUnit ? core.uid : dev.uid,
          flashMap: sameUnit ? core.savedMap ?? RIG_MAP : RIG_MAP,
          devnum: sameUnit ? core.deviceNumber : (dev.device_number ?? DEVNUM_UNASSIGNED),
          loopback: true,
          features: LEGACY_FEATURES[dev.port] ?? FEATURES_ALL,
        });
        connectedPort = args.port;
        stopHeartbeat();
        clockOriginMs = performance.now();
        clockFrozen = false;
        connected = true;
        forwarding = false;
        syncHandle();
        return {
          ...dev,
          device_number: core.deviceNumber === DEVNUM_UNASSIGNED ? null : core.deviceNumber,
        };
      }
      case "disconnect":
        connected = false;
        forwarding = false;
        stopHeartbeat();
        syncHandle();
        return null;
      case "get_version": {
        const f = runFields("version");
        const [major, minor, patch] = (f.fw ?? "").split(".").map(Number);
        return { major, minor, patch, protocol_version: num(f, "proto") };
      }
      case "get_caps": {
        const f = runFields("caps");
        return {
          dio: num(f, "dio"),
          out: num(f, "out"),
          in: num(f, "in"),
          tick_hz: num(f, "tick_hz"),
          pattern_tick_hz: num(f, "pattern_tick_hz"),
          pattern_max: num(f, "pattern"),
          ring: num(f, "ring"),
          sync_period_min: num(f, "sync_period_min"),
          sync_period_max: num(f, "sync_period_max"),
          features: num(f, "feat"),
          evbuf: num(f, "evbuf"),
          warp_max: num(f, "warp_max"),
        };
      }
      case "get_info": {
        const f = runFields("info");
        const n = num(f, "devnum");
        const dev = DEVICES.find((d) => d.port === connectedPort) ?? DEVICES[0];
        return { ...dev, uid: f.uid, device_number: n === DEVNUM_UNASSIGNED ? null : n };
      }
      case "set_device_number":
        run(`devnum ${args.n}`);
        return null;

      // --- io ---
      case "read_inputs":
        return num(runFields("read"), "in");
      case "read_state": {
        const f = runFields("state");
        return { inputs: num(f, "in"), outputs: num(f, "out") };
      }
      case "write_outputs":
        run(`write ${hex(args.values)} ${hex(args.mask)}`);
        return null;
      case "subscribe":
        run(`subscribe ${args.enable ? "on" : "off"}`);
        forwarding = Boolean(args.enable);
        return null;

      // --- pin map ---
      case "map_get":
        return parseMapView(run("map get")[0]);
      case "map_replace":
        return applyPinMap(args.map as WirePinMap, Boolean(args.force));
      case "map_apply_instances":
        // The editor's pins and instances as the SDK's document draft: stage / check / commit.
        return applyDraft(
          stageLines(editDraftItems(args.map as WirePinMap, args.functions as WireFnEdit[])),
          Boolean(args.force),
        );
      case "map_save":
        run("map save");
        return null;
      case "map_default":
        run("map default");
        return null;
      case "map_load_toml":
        // Evaluating a file does not touch the device (the real backend
        // parses it through the SDK config parser); the dialog always
        // yields /mock/sample.toml.
        return { ...SAMPLE_MAP };
      case "map_apply_file": {
        // The file is the canned sample (pins only): applied like the SDK
        // does, stage / check / commit. A test can make the read fail.
        const error = handle.mapFileError;
        if (error !== null) {
          handle.mapFileError = null;
          throw error;
        }
        const draft = handle.mapFileDraft ?? SAMPLE_FILE_DRAFT;
        handle.mapFileDraft = null;
        return applyDraft(stageLines(draft), Boolean(args.force));
      }
      case "map_usage": {
        const lines = run("map usage");
        return rows(lines).map((f) => ({
          kind: f.kind,
          left: num(f, "left"),
          buf_used: num(f, "buf_used"),
          buf_total: num(f, "buf_total"),
        }));
      }
      case "map_fn":
        // `fn=<id> kind=<kind> <signal>=GP<n>... running=<0|1> [autostart=<0|1>] [period_ns=<n>] [buf=<kb>]`: what is
        // neither the id, the kind, the state nor a setting is a signal; a setting the row lacks is left off the wire row.
        return rows(run("map fn")).map((f) => ({
          id: f.fn,
          kind: f.kind,
          signals: Object.entries(f)
            .filter(([key]) => !["fn", "kind", "running", "autostart", "period_ns", "buf"].includes(key))
            .map(([signal, pin]) => ({ signal, pin: Number(pin.replace(/^GP/i, "")) })),
          running: f.running === "1",
          ...(f.autostart === undefined ? {} : { autostart: f.autostart === "1" }),
          ...(f.period_ns === undefined ? {} : { period_ns: Number(f.period_ns) }),
          ...(f.buf === undefined ? {} : { buf: Number(f.buf) }),
        }));
      case "caps_fn":
        return capsFn();

      // --- function instances ---
      case "pwm_set": {
        const f = runFields(
          "pwm set " + args.id + keyArgs({ freq_hz: args.freqHz, duty_pct: args.dutyPct, pulse_us: args.pulseUs }),
        );
        return {
          requested: num(f, "requested"), actual: num(f, "actual"), error: Number(f.error),
          steps: num(f, "steps"), step_ns: num(f, "step_ns"), freq_hz: Number(f.freq_hz),
        };
      }
      case "servo_set": {
        const f = runFields(
          "servo set " + args.id + keyArgs({ pulse_us: args.pulseUs, angle_deg: args.angleDeg }),
        );
        return {
          requested: Number(f.requested), actual: Number(f.actual), error: Number(f.error),
          pulse_us: f.pulse_us === undefined ? null : Number(f.pulse_us),
        };
      }
      case "clk_set": {
        const f = runFields(
          "clk set " + args.id + keyArgs({ freq_hz: args.freqHz, duty_pct: args.dutyPct, mode: args.mode }),
        );
        return {
          requested: Number(f.requested), actual: Number(f.actual),
          error_ppm: Number(f.error_ppm), jitter_cycles: num(f, "jitter_cycles"),
        };
      }
      case "fn_start":
      case "fn_stop": {
        const verb = cmd === "fn_start" ? "start" : "stop";
        const ids = args.ids as string[];
        // A shift register has no group start: one command per instance, like the backend.
        const lines =
          instanceVerb(args.kind) === "shift"
            ? ids.map((id) => `shift ${verb} ${id}`)
            : [`${instanceVerb(args.kind)} ${verb} ${ids.join(",")}`];
        for (const line of lines) run(line);
        return null;
      }
      case "fn_state": {
        if (instanceVerb(args.kind) === "shift") {
          throw "a shift register has no single value to read: use shift_state";
        }
        const f = runFields(`${instanceVerb(args.kind)} state ${args.id}`);
        return { running: f.running === "1", actual: Number(f.actual) };
      }
      case "shift_set":
        run(`shift set ${args.id}${keyArgs({ bits: args.bits })} value=${args.value}`);
        return null;
      case "shift_state": {
        // `map fn` for whether it runs, then `shift get` unless a periodic capture owns the machine.
        const row = rows(run("map fn")).find((f) => f.fn === args.id);
        if (row === undefined) throw `no function instance ${args.id} in the map`;
        const running = row.running === "1";
        if (row.kind === "shift_in_per" && running) {
          return { running, bits: null, value: null, shadow: false };
        }
        if (!["shift_in", "shift_in_per", "shift_out"].includes(row.kind)) {
          throw `${args.id} is a ${row.kind} instance, not a shift register`;
        }
        const f = runFields(`shift get ${args.id}`);
        return { running, bits: num(f, "bits"), value: f.value, shadow: f.source === "shadow" };
      }

      // --- buses of the function instances ---
      case "spi_caps": {
        const f = runFields("spi caps");
        return {
          freq_hz_min: num(f, "freq_hz_min"), freq_hz_max: num(f, "freq_hz_max"), mode_max: num(f, "mode_max"),
          bits_min: num(f, "bits_min"), bits_max: num(f, "bits_max"), cs_max: num(f, "cs_max"),
          cs_delay_max_ns: num(f, "cs_delay_max_ns"), xfer_max: num(f, "xfer_max"), sample_max: num(f, "sample_max"),
        };
      }
      case "spi_cfg": {
        const c = args.cfg as Record<string, unknown>;
        const f = runFields(
          `spi cfg ${args.id}` +
            keyArgs({ mode: c.mode, hz: c.hz, bits: c.bits, order: c.order, cs_pol: c.cs_pol, cs_setup_ns: c.cs_setup_ns, cs_hold_ns: c.cs_hold_ns, sample: c.sample }),
        );
        return { hz: num(f, "hz"), half_period_ns: num(f, "half_period_ns"), cs_setup_ns: num(f, "cs_setup_ns"), cs_hold_ns: num(f, "cs_hold_ns") };
      }
      case "spi_xfer":
        return xferResult(
          runFields(`spi xfer ${args.id}${keyArgs({ cs: args.cs })}${hexArg("tx", args.tx)}${keyArgs({ rx: args.rx })}`),
        );
      case "i2c_caps": {
        const f = runFields("i2c caps");
        return {
          freq_hz_min: num(f, "freq_hz_min"), freq_hz_max: num(f, "freq_hz_max"), addr_min: num(f, "addr_min"),
          addr_max: num(f, "addr_max"), write_max: num(f, "write_max"), read_max: num(f, "read_max"),
          stretch_ms_min: num(f, "stretch_ms_min"), stretch_ms_max: num(f, "stretch_ms_max"),
          stretch_ms_default: num(f, "stretch_ms_default"), unstick_clocks: num(f, "unstick_clocks"),
          pullup: f.pullup === "1",
        };
      }
      case "i2c_cfg": {
        const c = args.cfg as Record<string, unknown>;
        const pullup = c.pullup === null || c.pullup === undefined ? undefined : c.pullup ? "on" : "off";
        const f = runFields(`i2c cfg ${args.id}` + keyArgs({ hz: c.hz, pullup, stretch_ms: c.stretch_ms }));
        return {
          hz: num(f, "hz"), scl_low_ns: num(f, "scl_low_ns"), scl_high_ns: num(f, "scl_high_ns"),
          setup_ns: num(f, "setup_ns"), hold_ns: num(f, "hold_ns"), pullup: f.pullup === "on", stretch_ms: num(f, "stretch_ms"),
        };
      }
      case "i2c_xfer": {
        const addr = `0x${Number(args.addr).toString(16).padStart(2, "0")}`;
        const unstick = args.unstick ? " unstick=1" : "";
        const tx = args.op === "read" ? "" : hexArg("tx", args.tx);
        const rx = args.op === "write" ? "" : keyArgs({ rx: args.rx });
        return xferResult(runFields(`i2c ${args.op} ${args.id} addr=${addr}${tx}${rx}${unstick}`));
      }
      case "i2c_scan": {
        const lines = run(`i2c scan ${args.id}${args.unstick ? " unstick=1" : ""}`);
        const list = fields(lines[0]).addrs;
        return { addrs: list === undefined ? [] : list.split(",").map((a) => parseInt(a, 16)) };
      }
      case "uart_caps": {
        const f = runFields("uart caps");
        return {
          baud_min: num(f, "baud_min"), baud_max: num(f, "baud_max"), baud_default: num(f, "baud_default"),
          format: f.format, send_max: num(f, "send_max"), rx_event_max: num(f, "rx_event_max"), rx_ring: num(f, "rx_ring"),
        };
      }
      case "uart_cfg": {
        const c = args.cfg as Record<string, unknown>;
        const f = runFields(`uart cfg ${args.id}` + keyArgs({ baud: c.baud, format: c.format }));
        return { baud: num(f, "baud"), error_ppm: Number(f.error_ppm), format: f.format, tx: f.tx === "1", rx: f.rx === "1" };
      }
      case "uart_send":
        return num(runFields(`uart send ${args.id}${hexArg("tx", args.tx)}`), "queued");
      case "uart_rx":
        run(`uart rx ${args.id} ${args.on ? "on" : "off"}`);
        return null;

      // --- pattern ---
      case "pattern_load":
        return loadPattern(args.steps);
      case "pattern_load_toml": {
        // Like the real backend, parsing the file also uploads the steps.
        const accepted = loadPattern(SAMPLE_PATTERN);
        return { steps: SAMPLE_PATTERN.map((s) => ({ ...s })), accepted };
      }
      case "pattern_run":
        run(args.mode === "loop" ? `pattern run loop ${args.repeat}` : "pattern run once");
        return null;
      case "pattern_stop":
        run("pattern stop");
        return null;
      case "pattern_reset":
        run("pattern reset");
        return null;
      case "system_reset":
        run("reset");
        connected = false;
        forwarding = false;
        stopHeartbeat();
        syncHandle();
        return null;
      case "bootsel_reset":
        run("bootsel");
        connected = false;
        forwarding = false;
        stopHeartbeat();
        syncHandle();
        return null;
      case "pattern_status": {
        const f = runFields("pattern status");
        return {
          state: f.state,
          step: num(f, "step"),
          loops: num(f, "loops"),
          total: num(f, "total"),
        };
      }

      // --- timestamps ---
      case "ts_arm":
        run(`ts arm ${hex(args.mask)} ${args.mode}`);
        return null;
      case "ts_disarm":
        run("ts disarm");
        return null;
      case "ts_get":
        return tsGet(args.maxEvents);

      // --- safety ---
      case "wdog":
        run(`wdog ${args.ms}`);
        followWatchdog(args.ms);
        return null;
      case "get_safety":
        return parseSafety(runFields("safety"));
      case "failsafe_clear":
        run("failsafe clear");
        return null;
      case "outputs_reset":
        run("outputs reset");
        return null;
      case "excl_set":
        run(`excl set ${(args.masks as number[]).map(hex).join(" ")}`);
        return null;
      case "excl_clear":
        run("excl clear");
        return null;
      case "excl_get":
        return run("excl get")
          .slice(1)
          .map((l) => num(fields("OK " + l.trim()), "mask"));
      case "usbsafe":
        run(`usbsafe ${args.on ? "on" : "off"}`);
        return null;
      case "safety_load_toml": {
        // Evaluating a file does not touch the device; the dialog always
        // yields /mock/sample.toml. A test can make the evaluation fail.
        const error = handle.safetyTomlError;
        if (error !== null) {
          handle.safetyTomlError = null;
          throw error;
        }
        return { ...SAMPLE_SAFETY, groups: [...SAMPLE_SAFETY.groups] };
      }
      case "apply_safety": {
        const config = args.config as SafetyConfig;
        // The commands the SDK sends, in its order (excl, usbsafe, wdog).
        run(
          config.groups.length === 0
            ? "excl clear"
            : `excl set ${config.groups.map(hex).join(" ")}`,
        );
        run(`usbsafe ${config.usbsafe ? "on" : "off"}`);
        run(`wdog ${config.watchdog_ms}`);
        followWatchdog(config.watchdog_ms);
        return parseSafety(runFields("safety"));
      }

      // --- sync ---
      case "sync_arm":
        run("sync arm");
        return null;
      case "sync_master":
        run(args.periodTick == null ? "sync master" : `sync master ${args.periodTick}`);
        return null;
      case "sync_start":
        run("sync start");
        return null;
      case "sync_stop":
        run("sync stop");
        return null;
      case "sync_disarm":
        run("sync disarm");
        return null;
      case "sync_period": {
        const f = runFields(args.periodTick == null ? "sync period" : `sync period ${args.periodTick}`);
        return num(f, "period_tick");
      }
      case "sync_status": {
        const f = runFields("sync status");
        return {
          state: f.state,
          generation: num(f, "gen"),
          freq_ppm: Number(f.freq_ppm),
          residual_tick: Number(f.residual_tick),
          holdover_ms: num(f, "holdover_ms"),
          period_tick: num(f, "period_tick"),
          seen_tick: num(f, "seen_tick"),
          start:
            f.start_reason === undefined
              ? { state: f.start }
              : { state: f.start, reason: f.start_reason },
        };
      }

      // --- misc ---
      case "raw_command": {
        requireConnected();
        tick();
        const text: string = args.text;
        log("sent", text);
        handle.sent.push(text);
        return respond(text).join("\n");
      }
      case "write_text_file":
        handle.files[args.path] = args.contents;
        return null;

      default:
        throw `mock device: unknown command ${cmd}`;
    }
  }

  window.setInterval(() => {
    if (connected) tick();
  }, CLOCK_TICK_MS);

  mockIPC(
    (cmd, args) => {
      try {
        return command(cmd, args);
      } catch (e) {
        if (e instanceof UnsupportedCommand) return Promise.reject(e.message);
        return Promise.reject(e);
      }
    },
    { shouldMockEvents: true },
  );
}
