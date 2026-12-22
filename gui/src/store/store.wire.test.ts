// The store on the dio main wire: capabilities in Hz, timestamp rows in ticks
// with a time kind, the event-block and stream-loss subscriptions, the sync
// status and the map v3 apply, against a scripted backend.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { FEATURES_ALL } from "../lib/features";

type Handler = (args?: Record<string, unknown>) => unknown;
const calls: { cmd: string; args?: Record<string, unknown> }[] = [];
let commands: Record<string, Handler> = {};
const listeners = new Map<string, (payload: unknown) => void>();

vi.mock("../lib/tauri", () => ({
  tauriAvailable: true,
  invoke: async (cmd: string, args?: Record<string, unknown>) => {
    calls.push({ cmd, args });
    const h = commands[cmd];
    if (!h) throw `unexpected command ${cmd}`;
    return h(args);
  },
  listen: async (event: string, handler: (payload: unknown) => void) => {
    listeners.set(event, handler);
    return () => {};
  },
}));

vi.stubGlobal("requestAnimationFrame", () => 0);

const { TcapiStore } = await import("./store");

const PINS = {
  flags: 0, direction: 0xfff, pull_up: 0, pull_down: 0x0c7ff000,
  out_default: 0, out_polarity: 0, in_polarity: 0, edge: 0x0c7ff000,
};

function caps(features = FEATURES_ALL) {
  return {
    dio: 25, out: 12, in: 13, tick_hz: 150_000_000, pattern_tick_hz: 5_000_000,
    pattern_max: 256, ring: 16384, sync_period_min: 1000, sync_period_max: 1_500_000_000,
    features, evbuf: 16384, warp_max: 1_500_000_000,
  };
}

const SYNC_LOCKED = {
  state: "locked", generation: 2, freq_ppm: 1.2, residual_tick: -3, holdover_ms: 0,
  period_tick: 150_000, seen_tick: 150_001, start: { state: "started" },
};

function healthy(overrides: Record<string, Handler> = {}) {
  commands = {
    disconnect: () => null,
    connect: () => ({ uid: "u", device_number: 1, port: "/dev/x", version: "0.1.3" }),
    get_version: () => ({ major: 0, minor: 1, patch: 3, protocol_version: 2 }),
    get_caps: () => caps(),
    map_get: () => ({ pins: PINS, fn_count: 3 }),
    subscribe: () => null,
    read_state: () => ({ inputs: 0, outputs: 0 }),
    get_safety: () => ({
      wdog_ms: 0, remaining_ms: 0, failsafe: false, cause: "none", usbsafe: false, excl: 0,
    }),
    excl_get: () => [],
    ...overrides,
  };
}

async function connect() {
  TcapiStore.get().devices = [{ uid: "u", num: 1, port: "/dev/x", fw: "0.1.3" }];
  await TcapiStore.connect("u");
  expect(TcapiStore.get().connStatus).toBe("connected");
  TcapiStore.startLoop();
  return TcapiStore;
}

beforeEach(async () => {
  calls.length = 0;
  healthy();
  await TcapiStore.disconnect();
});

describe("capabilities", () => {
  it("are kept in Hz: tickHz and patternTickHz, with no nanosecond tick", async () => {
    const S = (await connect()).get();
    expect(S.capabilities?.tickHz).toBe(150_000_000);
    expect(S.capabilities?.patternTickHz).toBe(5_000_000);
    expect(S.capabilities?.syncPeriodMin).toBe(1000);
    expect(S.capabilities?.syncPeriodMax).toBe(1_500_000_000);
    expect(Object.keys(S.capabilities ?? {})).not.toContain("tickNs");
    expect(Object.keys(S.capabilities ?? {})).not.toContain("tsResNs");
  });

  it("do not fail without the old nanosecond fields, and give the pattern tick in ns from Hz", async () => {
    await connect();
    expect(TcapiStore.patternTickHz()).toBe(5_000_000);
    expect(TcapiStore.holdNs(5)).toBe(1000);
  });

  it("read the pin map and the function instance count of a v3 map view", async () => {
    const S = (await connect()).get();
    expect(S.map.direction).toBe(0xfff);
    expect(S.fnCount).toBe(3);
  });
});

describe("subscriptions", () => {
  it("listens to the event blocks and the stream loss, and not to the old input event", async () => {
    await connect();
    expect(listeners.has("tcapi://input-events")).toBe(true);
    expect(listeners.has("tcapi://stream-loss")).toBe(true);
    expect(listeners.has("tcapi://input")).toBe(false);
  });

  it("puts the events of a block on the pins at their device time", async () => {
    const store = await connect();
    const S = store.get();
    // GP12 is the first input of the rig map (channel 12).
    listeners.get("tcapi://input-events")?.({
      seq: 0, lost: 0, stall: false, end: false, timeKind: "local",
      events: [
        { ticks: 150_000, inputs: 0x1000 },
        { ticks: 300_000, inputs: 0x0000 },
      ],
    });
    expect(S.inputs).toBe(0);
    expect(S.pinMeta[12].edges).toBe(2);
    expect(S.pinMeta[12].value).toBe(0);
  });

  it("only moves the pins the map watches (a pin without edge capture is not in the block)", async () => {
    healthy({
      map_get: () => ({ pins: { ...PINS, edge: 0x00001000 | 0x00002000 }, fn_count: 0 }),
    });
    const store = await connect();
    const S = store.get();
    S.pinMeta[14].value = 1; // an input outside the edge mask keeps its level
    listeners.get("tcapi://input-events")?.({
      seq: 0, lost: 0, stall: false, end: false, timeKind: "local",
      events: [{ ticks: 150, inputs: 0x1000 }],
    });
    expect(S.pinMeta[12].value).toBe(1);
    expect(S.pinMeta[14].value).toBe(1);
  });

  it("names the time base of the events and re-anchors the time axis when it switches", async () => {
    const store = await connect();
    expect(store.get().streamKind).toBeNull();
    listeners.get("tcapi://input-events")?.({
      seq: 0, lost: 0, stall: false, end: false, timeKind: "local",
      events: [{ ticks: 150_000, inputs: 0x1000 }],
    });
    expect(store.get().streamKind).toBe("local");
    expect(store.get()._tsOffset).not.toBeNull();
    // The servo locks: the time axis restarts on the master's time base.
    listeners.get("tcapi://input-events")?.({
      seq: 1, lost: 0, stall: false, end: false, timeKind: "global", events: [],
    });
    expect(store.get().streamKind).toBe("global");
    expect(store.get()._tsOffset).toBeNull();
  });

  it("tells the user about a stream loss", async () => {
    const store = await connect();
    expect(store.get().streamLoss.notices).toEqual([]);
    listeners.get("tcapi://stream-loss")?.({
      kind: "seq_gap", stream: "inputs", expected: 1, got: 3, missing: 2,
    });
    const loss = store.get().streamLoss;
    expect(loss.notices).toHaveLength(1);
    expect(loss.notices[0]).toMatch(/2 blocks/);
    expect(store.get().log.slice(-1)[0]).toMatchObject({ direction: "error" });
  });

  it("counts the events a block says the device lost, and its stall", async () => {
    const store = await connect();
    listeners.get("tcapi://input-events")?.({
      seq: 1, lost: 7, stall: true, end: false, timeKind: "global", events: [],
    });
    const loss = store.get().streamLoss;
    expect(loss.events).toBe(7);
    expect(loss.notices.join(" ")).toMatch(/stall/i);
    store.clearStreamLoss();
    expect(store.get().streamLoss).toEqual({ events: 0, notices: [] });
  });
});

describe("timestamp capture", () => {
  it("asks ts_get only and keeps ticks and the time kind of every row", async () => {
    healthy({
      ts_get: () => ({
        overflow: false,
        events: [
          { inputs: 0x1000, ticks: 150_000, time_kind: "local", timestamp_ns: 1_000_000 },
          { inputs: 0, ticks: 9_000_000, time_kind: "global", timestamp_ns: 60_000_000 },
          { inputs: 0x1000, ticks: 9_000_150, time_kind: "holdover", timestamp_ns: 60_001_000 },
        ],
      }),
    });
    const store = await connect();
    await store.captureTs();
    expect(calls.map((c) => c.cmd)).toContain("ts_get");
    expect(calls.map((c) => c.cmd)).not.toContain("ts_get_reconciled");
    const res = store.get().ts.result;
    expect(res?.rows.map((r) => r.timeKind)).toEqual(["local", "global", "holdover"]);
    expect(res?.rows[1]).toMatchObject({ ticks: 9_000_000, computedNs: 60_000_000 });
    expect(res?.rows[0]).not.toHaveProperty("rawCount");
    expect(res?.span).toBe(59_001_000);
  });

  it("stops the event stream before arming (the stream owns the engine) and restores it on disarm", async () => {
    healthy({ ts_arm: () => null, ts_disarm: () => null });
    const store = await connect();
    calls.length = 0;
    await store.armTs(0x1000, "rising");
    expect(calls.map((c) => c.cmd)).toEqual(["subscribe", "ts_arm"]);
    expect(calls[0].args).toEqual({ enable: false });
    expect(store.get().ts.armed).toBe(true);
    calls.length = 0;
    await store.disarmTs();
    expect(calls.map((c) => c.cmd)).toEqual(["ts_disarm", "subscribe"]);
    expect(calls[1].args).toEqual({ enable: true });
  });

  it("keeps the Live choice made while armed and applies it at disarm", async () => {
    healthy({ ts_arm: () => null, ts_disarm: () => null });
    const store = await connect();
    await store.armTs(0x1000, "rising");
    calls.length = 0;
    await store.setSubscribe(false);
    expect(calls).toEqual([]);
    await store.disarmTs();
    expect(calls.map((c) => c.cmd)).toEqual(["ts_disarm"]);
    expect(store.get().subscribed).toBe(false);
    // And the other way: Live turned on while armed starts at disarm.
    await store.armTs(0x1000, "rising");
    await store.setSubscribe(true);
    calls.length = 0;
    await store.disarmTs();
    expect(calls.map((c) => c.cmd)).toEqual(["ts_disarm", "subscribe"]);
    expect(calls[1].args).toEqual({ enable: true });
  });

  it("does not turn the stream on at disarm when the user had it off", async () => {
    healthy({ ts_arm: () => null, ts_disarm: () => null });
    const store = await connect();
    await store.setSubscribe(false);
    calls.length = 0;
    await store.armTs(0x1000, "rising");
    await store.disarmTs();
    expect(calls.map((c) => c.cmd)).toEqual(["ts_arm", "ts_disarm"]);
  });
});

describe("sync status", () => {
  it("reads every item of sync status", async () => {
    healthy({ sync_status: () => SYNC_LOCKED });
    const store = await connect();
    await store.refreshSync();
    const sync = store.get().sync;
    expect(sync.error).toBeNull();
    expect(sync.status).toEqual({
      state: "locked", generation: 2, freqPpm: 1.2, residualTick: -3, holdoverMs: 0,
      periodTick: 150_000, seenTick: 150_001, start: "started", startReason: null,
    });
  });

  it("keeps the reason of a dropped start and has none otherwise", async () => {
    healthy({
      sync_status: () => ({ ...SYNC_LOCKED, start: { state: "dropped", reason: "not_locked" } }),
    });
    const store = await connect();
    await store.refreshSync();
    expect(store.get().sync.status).toMatchObject({ start: "dropped", startReason: "not_locked" });
    commands.sync_status = () => ({ ...SYNC_LOCKED, start: { state: "idle" } });
    await store.refreshSync();
    expect(store.get().sync.status).toMatchObject({ start: "idle", startReason: null });
  });

  it("shows each servo state as itself", async () => {
    const store = await connect();
    for (const state of ["unsynced", "acquiring", "locked", "holdover"]) {
      commands.sync_status = () => ({ ...SYNC_LOCKED, state });
      await store.refreshSync();
      expect(store.get().sync.status?.state).toBe(state);
    }
  });

  it("sends the sync commands and refreshes the status after each", async () => {
    healthy({
      sync_status: () => SYNC_LOCKED,
      sync_arm: () => null,
      sync_master: () => null,
      sync_start: () => null,
      sync_stop: () => null,
      sync_disarm: () => null,
      sync_period: () => 15_000,
    });
    const store = await connect();
    calls.length = 0;
    await store.syncArm();
    await store.syncMaster(15_000);
    await store.syncStart();
    await store.syncStop();
    await store.syncDisarm();
    await store.syncSetPeriod(15_000);
    const sent = calls.map((c) => c.cmd).filter((c) => c !== "sync_status");
    expect(sent).toEqual([
      "sync_arm", "sync_master", "sync_start", "sync_stop", "sync_disarm", "sync_period",
    ]);
    expect(calls.find((c) => c.cmd === "sync_master")?.args).toEqual({ periodTick: 15_000 });
    expect(calls.filter((c) => c.cmd === "sync_status")).toHaveLength(6);
  });

  it("shows a failed sync command and still reads the status", async () => {
    healthy({
      sync_status: () => SYNC_LOCKED,
      sync_start: () => {
        throw "device error: SYNC_STATE (invalid sync state transition)";
      },
    });
    const store = await connect();
    await store.syncStart();
    expect(store.get().sync.error).toContain("SYNC_STATE");
    expect(store.get().sync.status?.state).toBe("locked");
  });
});

describe("map v3", () => {
  it("replaces the whole map with the edited pin map (map_replace) and shows what the commit did", async () => {
    healthy({
      map_replace: () => [{ function: "pwm0", change: "removed" }],
      read_state: () => ({ inputs: 0, outputs: 0 }),
    });
    const store = await connect();
    await store.applyMap();
    const set = calls.find((c) => c.cmd === "map_replace");
    expect(set?.args).toMatchObject({ force: false });
    expect(store.get().mapApplied).toBe(true);
    expect(store.get().mapResult.changes).toEqual([{ function: "pwm0", change: "removed" }]);
    expect(store.get().mapResult.error).toBeNull();
  });

  it("keeps every continuation line of a refusal, in order, and leaves the map unapplied", async () => {
    const refusal =
      "device error: BAD_MAP (map validation failed)\n  pin=7 owner=fn.pwm0\n  pin=8 owner=fn.pwm1";
    healthy({
      map_replace: () => {
        throw refusal;
      },
    });
    const store = await connect();
    store.get().mapApplied = false;
    await store.applyMap();
    expect(store.get().mapApplied).toBe(false);
    const lines = (store.get().mapResult.error ?? "").split("\n");
    expect(lines).toEqual([
      "device error: BAD_MAP (map validation failed)",
      "  pin=7 owner=fn.pwm0",
      "  pin=8 owner=fn.pwm1",
    ]);
  });

  it("forces a commit only when asked", async () => {
    healthy({ map_replace: () => [] });
    const store = await connect();
    await store.applyMap(true);
    expect(calls.find((c) => c.cmd === "map_replace")?.args).toMatchObject({ force: true });
  });

  it("applies a map file with instances through map_apply_file", async () => {
    healthy({
      map_apply_file: () => [
        { function: "pwm0", change: "added" },
        { function: "clk0", change: "unchanged" },
      ],
      map_get: () => ({ pins: PINS, fn_count: 2 }),
      map_usage: () => [],
      caps_fn: () => [],
    });
    const store = await connect();
    await store.applyMapFile("/mock/sample.toml", false);
    expect(calls.find((c) => c.cmd === "map_apply_file")?.args).toEqual({
      path: "/mock/sample.toml", force: false,
    });
    expect(store.get().mapResult.changes.map((c) => c.function)).toEqual(["pwm0", "clk0"]);
    expect(store.get().fnCount).toBe(2);
  });

  it("refuses a version 2 file with the SDK's message and sends nothing else", async () => {
    healthy({
      map_apply_file: () => {
        throw "/mock/old.toml:4: unsupported version: expected 3, got 2";
      },
    });
    const store = await connect();
    await store.applyMapFile("/mock/old.toml", false);
    expect(store.get().mapResult.error).toContain("expected 3, got 2");
    expect(calls.some((c) => c.cmd === "map_replace")).toBe(false);
  });
});

describe("function instances", () => {
  it("reads the kinds and what is left of each", async () => {
    healthy({
      caps_fn: () => [{ kind: "pwm", version: 1, signals: ["out"], pins: 0x7fffff, limits: [] }],
      map_usage: () => [{ kind: "pwm", left: 8, buf_used: 0, buf_total: 192 }],
    });
    const store = await connect();
    await store.refreshFunctions();
    expect(store.get().functions.kinds.map((k) => k.kind)).toEqual(["pwm"]);
    expect(store.get().functions.usage).toEqual([{ kind: "pwm", left: 8, bufUsed: 0, bufTotal: 192 }]);
  });

  it("sets, starts, reads and stops an instance through the backend", async () => {
    healthy({
      pwm_set: () => ({ requested: 25, actual: 25, error: 0, steps: 10000, step_ns: 6, freq_hz: 1000 }),
      fn_start: () => null,
      fn_stop: () => null,
      fn_state: () => ({ running: true, actual: 25 }),
    });
    const store = await connect();
    await store.fnSet("pwm", "pwm0", { freqHz: 1000, dutyPct: 25 });
    expect(calls.find((c) => c.cmd === "pwm_set")?.args).toEqual({
      id: "pwm0", freqHz: 1000, dutyPct: 25, pulseUs: null,
    });
    await store.fnStart("pwm", "pwm0");
    expect(calls.find((c) => c.cmd === "fn_start")?.args).toEqual({ kind: "pwm", ids: ["pwm0"] });
    expect(store.get().functions.states["pwm0"]).toEqual({ running: true, actual: 25 });
    await store.fnStop("pwm", "pwm0");
    expect(calls.find((c) => c.cmd === "fn_stop")?.args).toEqual({ kind: "pwm", ids: ["pwm0"] });
  });

  it("lists the instances of the map as the table rows, kinds with controls and without", async () => {
    healthy({
      map_fn: () => [
        { id: "pwm0", kind: "pwm", signals: [{ signal: "out", pin: 7 }], running: false },
        {
          id: "uart0", kind: "uart", running: false,
          signals: [{ signal: "tx", pin: 9 }, { signal: "rx", pin: 10 }],
        },
        { id: "keyp", kind: "shift_in_per", signals: [{ signal: "clk", pin: 14 }], running: true },
        { id: "f0", kind: { unknown: "x_future" }, signals: [], running: false },
      ],
      caps_fn: () => [],
      map_usage: () => [],
    });
    const store = await connect();
    await store.refreshFunctions();
    expect(store.get().functions.instances).toEqual([
      { id: "pwm0", kind: "pwm", signals: "out=GP7", signalPins: [{ signal: "out", pin: 7 }], running: false, control: "pwm" },
      {
        id: "uart0", kind: "uart", signals: "tx=GP9 rx=GP10", running: false, control: null,
        signalPins: [{ signal: "tx", pin: 9 }, { signal: "rx", pin: 10 }],
      },
      {
        id: "keyp", kind: "shift_in_per", signals: "clk=GP14", running: true, control: "shift",
        signalPins: [{ signal: "clk", pin: 14 }],
      },
      { id: "f0", kind: "x_future", signals: "", signalPins: [], running: false, control: null },
    ]);
    expect(store.get().functions.error).toBeNull();
  });

  it("reloads the list on its own, without caps fn or map usage", async () => {
    healthy({ map_fn: () => [] });
    const store = await connect();
    calls.length = 0;
    await store.refreshInstances();
    expect(calls.map((c) => c.cmd)).toEqual(["map_fn"]);
  });

  it("still lists the instances when caps fn or map usage fails", async () => {
    healthy({
      map_fn: () => [{ id: "pwm0", kind: "pwm", signals: [], running: false }],
      caps_fn: () => {
        throw "device error: BUSY (device is busy)";
      },
    });
    const store = await connect();
    await store.refreshFunctions();
    expect(store.get().functions.instances.map((f) => f.id)).toEqual(["pwm0"]);
    expect(store.get().functions.error).toContain("BUSY");
  });

  it("shows a refused map fn as the function error and keeps the old list out of date rather than empty", async () => {
    healthy({
      map_fn: () => [{ id: "pwm0", kind: "pwm", signals: [], running: false }],
      caps_fn: () => [],
      map_usage: () => [],
    });
    const store = await connect();
    await store.refreshFunctions();
    commands.map_fn = () => {
      throw "device error: BUSY (device is busy)";
    };
    await store.refreshInstances();
    expect(store.get().functions.error).toContain("BUSY");
    expect(store.get().functions.instances.map((f) => f.id)).toEqual(["pwm0"]);
  });

  it("refreshes the list after a start, so the RUNNING column follows", async () => {
    let running = false;
    healthy({
      fn_start: () => {
        running = true;
        return null;
      },
      fn_state: () => ({ running, actual: 25 }),
      map_fn: () => [{ id: "pwm0", kind: "pwm", signals: [], running }],
    });
    const store = await connect();
    await store.fnStart("pwm", "pwm0");
    expect(store.get().functions.instances[0].running).toBe(true);
  });

  it("sets a shift output with a normalized value and reads its state as a line of text", async () => {
    healthy({
      shift_set: () => null,
      shift_state: () => ({ running: true, bits: 16, value: "0xABCD", shadow: true }),
      map_fn: () => [{ id: "leds0", kind: "shift_out", signals: [], running: true }],
    });
    const store = await connect();
    await store.fnSet("shift", "leds0", { shiftBits: 16, shiftValue: "abcd" });
    expect(calls.find((c) => c.cmd === "shift_set")?.args).toEqual({
      id: "leds0", bits: 16, value: "0xabcd",
    });
    expect(store.get().functions.lastSet).toBe("leds0: value=0xabcd bits=16");
    expect(store.get().functions.instances[0].running).toBe(true);
    await store.fnState("shift", "leds0");
    expect(calls.find((c) => c.cmd === "shift_state")?.args).toEqual({ id: "leds0" });
    expect(store.get().functions.states["leds0"]).toEqual({
      running: true,
      actual: null,
      text: "leds0: running · 0xABCD (16 bit, shadow)",
    });
  });

  it("refuses a shift set without a value, or with one that is not hex, before it reaches the device", async () => {
    healthy({ shift_set: () => null });
    const store = await connect();
    for (const bad of ["", "0xZZ"]) {
      await store.fnSet("shift", "leds0", { shiftValue: bad });
      expect(store.get().functions.error, bad).toContain("shift set needs a value");
    }
    expect(calls.some((c) => c.cmd === "shift_set")).toBe(false);
  });

  it("starts and stops a shift register through the same backend commands as the other kinds", async () => {
    healthy({
      fn_start: () => null,
      fn_stop: () => null,
      shift_state: () => ({ running: false, bits: 8, value: "0xA5", shadow: false }),
      map_fn: () => [],
    });
    const store = await connect();
    await store.fnStart("shift", "keys0");
    expect(calls.find((c) => c.cmd === "fn_start")?.args).toEqual({ kind: "shift", ids: ["keys0"] });
    await store.fnStop("shift", "keys0");
    expect(calls.find((c) => c.cmd === "fn_stop")?.args).toEqual({ kind: "shift", ids: ["keys0"] });
    expect(store.get().functions.states["keys0"].text).toBe("keys0: stopped · 0xA5 (8 bit)");
  });

  it("shows an ERR with its code, its data and its continuation lines", async () => {
    healthy({
      fn_start: () => {
        throw "device error: BUSY (device is busy) fn=pwm0\n  detail=x";
      },
    });
    const store = await connect();
    await store.fnStart("pwm", "pwm0");
    const error = store.get().functions.error ?? "";
    expect(error).toContain("BUSY");
    expect(error).toContain("fn=pwm0");
    expect(error).toContain("\n  detail=x");
  });
});

const CAPS_FN = [
  { kind: "spi", version: 1, signals: ["sck", "mosi", "miso", "cs"], pins: 0x0c7fffff, limits: [["cs_max", "4"], ["burst_buf", "8192"]] },
  { kind: "pwm", version: 1, signals: ["out"], pins: 0x007fffff, limits: [] },
  { kind: "servo", version: 1, signals: ["out"], pins: 0x007fffff, limits: [["period_ns_default", "20000000"]] },
];
const USAGE = [
  { kind: "spi", left: 1, buf_used: 0, buf_total: 192 },
  { kind: "pwm", left: 8, buf_used: 0, buf_total: 192 },
  { kind: "servo", left: 8, buf_used: 0, buf_total: 192 },
];

describe("editing function instances", () => {
  /// A device that runs `rows` and answers `map_apply_instances` with `apply`.
  function device(rows: unknown[], apply: Handler = () => []) {
    healthy({
      map_fn: () => rows,
      caps_fn: () => CAPS_FN,
      map_usage: () => USAGE,
      map_apply_instances: apply,
    });
  }
  const pwm0 = { id: "pwm0", kind: "pwm", signals: [{ signal: "out", pin: 7 }], running: false };
  const spi0 = {
    id: "s0", kind: "spi", running: false,
    signals: [{ signal: "sck", pin: 2 }, { signal: "mosi", pin: 3 }, { signal: "cs", pin: 5 }, { signal: "cs", pin: 6 }],
  };

  it("loads the draft from the instances the device runs, a signal with several pins as one list", async () => {
    device([pwm0, spi0]);
    const store = await connect();
    await store.refreshFunctions();
    expect(store.get().functions.draft).toEqual([
      { id: "pwm0", kind: "pwm", pinText: { out: "GP7" } },
      { id: "s0", kind: "spi", pinText: { sck: "GP2", mosi: "GP3", cs: "GP5, GP6" } },
    ]);
    expect(store.get().functions.draftDirty).toBe(false);
  });

  it("adds, edits and removes an instance of the draft, and keeps the edits through a read of the device", async () => {
    device([pwm0]);
    const store = await connect();
    await store.refreshFunctions();
    store.fnDraftAdd("servo");
    store.fnDraftSetPins(1, "out", "GP9");
    store.fnDraftEdit(1, { autostart: true, periodText: "20000000" });
    expect(store.get().functions.draft[1]).toEqual({
      id: "servo0", kind: "servo", pinText: { out: "GP9" }, autostart: true, periodText: "20000000",
    });
    expect(store.get().functions.draftDirty).toBe(true);
    // A key set to undefined leaves the instance.
    store.fnDraftEdit(1, { autostart: undefined });
    expect("autostart" in store.get().functions.draft[1]).toBe(false);
    await store.refreshInstances();
    expect(store.get().functions.draft).toHaveLength(2);
    store.fnDraftRemove(0);
    expect(store.get().functions.draft.map((d) => d.id)).toEqual(["servo0"]);
  });

  it("applies the pin map and the instances in one map_apply_instances, wire form", async () => {
    device([], () => [{ function: "s0", change: "added" }, { function: "pwm0", change: "added" }]);
    const store = await connect();
    await store.refreshFunctions();
    store.fnDraftAdd("spi");
    store.fnDraftSetPins(0, "sck", "GP2");
    store.fnDraftSetPins(0, "cs", "GP5, 6");
    store.fnDraftAdd("pwm");
    store.fnDraftSetPins(1, "out", "GP20");
    await store.applyInstances(false);
    const sent = calls.find((c) => c.cmd === "map_apply_instances")?.args as {
      map: Record<string, number>; functions: unknown[]; force: boolean;
    };
    expect(sent.force).toBe(false);
    expect(sent.functions).toEqual([
      {
        id: "spi0", kind: "spi",
        signals: [{ signal: "sck", pins: [2] }, { signal: "cs", pins: [5, 6] }],
        autostart: null, period_ns: null, buf_kb: null,
      },
      { id: "pwm0", kind: "pwm", signals: [{ signal: "pin", pins: [20] }], autostart: null, period_ns: null, buf_kb: null },
    ]);
    // GP5 and GP20 are not the digital map's now: back to the device default (input, pull-down, edge).
    const taken = (1 << 2) | (1 << 5) | (1 << 6) | (1 << 20);
    expect(sent.map.direction & taken).toBe(0);
    expect(sent.map.pull_down & taken).toBe(taken);
    expect(sent.map.edge & taken).toBe(taken);
    // GP0 is still the output the pin map says.
    expect(sent.map.direction & 1).toBe(1);
    expect(store.get().mapResult).toEqual({
      changes: [{ function: "s0", change: "added" }, { function: "pwm0", change: "added" }],
      error: null,
    });
    expect(store.get().functions.draftDirty).toBe(false);
  });

  it("sends force only when asked, and reads the map, the state and the instances again after the commit", async () => {
    device([], () => []);
    const store = await connect();
    await store.refreshFunctions();
    store.fnDraftAdd("pwm");
    store.fnDraftSetPins(0, "out", "GP20");
    calls.length = 0;
    await store.applyInstances(true);
    expect(calls.find((c) => c.cmd === "map_apply_instances")?.args).toMatchObject({ force: true });
    expect(calls.map((c) => c.cmd)).toEqual(["map_apply_instances", "map_get", "read_state", "map_fn", "caps_fn", "map_usage"]);
  });

  it("starts the draft from the settings map fn reads back, and sends them back as they are", async () => {
    const rows = [
      { id: "servo0", kind: "servo", signals: [{ signal: "out", pin: 8 }], running: true, autostart: true, period_ns: 15_000_000 },
      { id: "spi0", kind: "spi", signals: [{ signal: "sck", pin: 2 }], running: false, autostart: false, buf: 4 },
      { id: "pwm1", kind: "pwm", signals: [{ signal: "out", pin: 9 }], running: false, autostart: false, period_ns: 0 },
      { id: "pwm0", kind: "pwm", signals: [{ signal: "out", pin: 7 }], running: false },
    ];
    device(rows, () => rows.map((r) => ({ function: r.id, change: "unchanged" })));
    const store = await connect();
    await store.refreshFunctions();
    expect(store.get().functions.draft).toEqual([
      { id: "servo0", kind: "servo", pinText: { out: "GP8" }, autostart: true, periodText: "15000000" },
      { id: "spi0", kind: "spi", pinText: { sck: "GP2" }, autostart: false, bufText: "4" },
      { id: "pwm1", kind: "pwm", pinText: { out: "GP9" }, autostart: false, periodText: "" },
      { id: "pwm0", kind: "pwm", pinText: { out: "GP7" } },
    ]);
    expect(store.fnIssues()).toEqual([]);
    calls.length = 0;
    await store.applyInstances(false);
    const sent = calls.find((c) => c.cmd === "map_apply_instances")?.args as { functions: { id: string }[] };
    expect(sent.functions).toMatchObject([
      { id: "servo0", autostart: true, period_ns: 15_000_000, buf_kb: null },
      { id: "spi0", autostart: false, period_ns: null, buf_kb: 4 },
      { id: "pwm1", autostart: false, period_ns: null, buf_kb: null },
      { id: "pwm0", autostart: null, period_ns: null, buf_kb: null },
    ]);
    expect(store.get().mapResult.error).toBeNull();
  });

  it("refuses a draft with issues before anything is sent, one line each", async () => {
    device([]);
    const store = await connect();
    await store.refreshFunctions();
    store.fnDraftAdd("pwm");
    store.fnDraftAdd("pwm");
    store.fnDraftSetPins(0, "out", "GP20");
    store.fnDraftSetPins(1, "out", "GP20");
    expect(store.fnIssues().map((i) => i.message)).toEqual(["GP20 is already used by pwm0.out."]);
    calls.length = 0;
    await store.applyInstances(false);
    expect(calls).toEqual([]);
    expect(store.get().mapResult.error).toBe(
      "Fix the function instance settings before applying:\n  pwm1: GP20 is already used by pwm0.out.",
    );
  });

  it("shows the check's diagnostics one per line, in order, and keeps the edits", async () => {
    device([], () => {
      throw "device error: BAD_MAP (map validation failed)\n  pin=20 owner=fn.pwm0\n  pin=21 owner=fn.pwm1";
    });
    const store = await connect();
    await store.refreshFunctions();
    store.fnDraftAdd("pwm");
    store.fnDraftSetPins(0, "out", "GP20");
    await store.applyInstances(false);
    const error = store.get().mapResult.error ?? "";
    expect(error.split("\n")).toEqual([
      "device error: BAD_MAP (map validation failed)",
      "  pin=20 owner=fn.pwm0",
      "  pin=21 owner=fn.pwm1",
    ]);
    expect(store.get().functions.draftDirty).toBe(true);
    expect(store.get().functions.draft).toHaveLength(1);
  });

  describe("before the device's instances are known", () => {
    const refusal = "map fn has not been read: the instances on the device are unknown, so nothing is applied.";

    it("keeps the editor closed, shows the failure of map fn and applies nothing when map fn fails", async () => {
      device([pwm0]);
      healthy({
        map_fn: () => { throw "device error: BUSY"; },
        caps_fn: () => CAPS_FN,
        map_usage: () => USAGE,
        map_apply_instances: () => [],
      });
      const store = await connect();
      await store.refreshFunctions();
      const F = store.get().functions;
      expect(F.instancesLoaded).toBe(false);
      // The later success of caps fn and map usage does not wipe the failure of map fn.
      expect(F.error).toContain("BUSY");
      store.fnDraftAdd("pwm");
      expect(F.draft).toEqual([]);
      calls.length = 0;
      await store.applyInstances(false);
      expect(calls.map((c) => c.cmd)).toEqual([]);
      expect(store.get().mapResult.error).toBe(refusal);
    });

    it("reads as unknown on a new connection, and as known once map fn answers", async () => {
      device([pwm0]);
      const store = await connect();
      expect(store.get().functions.instancesLoaded).toBe(false);
      await store.refreshFunctions();
      expect(store.get().functions.instancesLoaded).toBe(true);
      await store.disconnect();
      expect(store.get().functions.instancesLoaded).toBe(false);
    });

    it("refuses to apply after a later read of map fn failed, and takes the edits back once it succeeds", async () => {
      device([pwm0]);
      const store = await connect();
      await store.refreshFunctions();
      store.fnDraftAdd("pwm");
      store.fnDraftSetPins(1, "out", "GP20");
      healthy({ map_fn: () => { throw "device error: BUSY"; }, caps_fn: () => CAPS_FN, map_usage: () => USAGE, map_apply_instances: () => [] });
      await store.refreshInstances();
      expect(store.get().functions.instancesLoaded).toBe(false);
      calls.length = 0;
      await store.applyInstances(false);
      expect(calls.map((c) => c.cmd)).toEqual([]);
      device([pwm0]);
      await store.refreshInstances();
      expect(store.get().functions.instancesLoaded).toBe(true);
      expect(store.get().functions.draft).toHaveLength(2);
    });

    it("checks the capacity only against instances it knows (applied is null before map fn is read)", async () => {
      device([pwm0]);
      const store = await connect();
      await store.refreshFunctions();
      // Fill pwm up to the room map usage reports, then lose the read of map fn.
      for (let i = 0; i < 9; i++) {
        store.fnDraftAdd("pwm");
        store.fnDraftSetPins(store.get().functions.draft.length - 1, "out", `GP${12 + i}`);
      }
      expect(store.fnIssues().some((i) => i.field === "kind")).toBe(true);
      healthy({ map_fn: () => { throw "device error: BUSY"; }, caps_fn: () => CAPS_FN, map_usage: () => USAGE });
      await store.refreshInstances();
      expect(store.fnIssues().some((i) => i.field === "kind")).toBe(false);
    });
  });

  it("drops the edits when the map is replaced from elsewhere, and discards them on request", async () => {
    device([pwm0], () => []);
    const store = await connect();
    await store.refreshFunctions();
    store.fnDraftSetPins(0, "out", "GP1");
    expect(store.get().functions.draftDirty).toBe(true);
    await store.fnDraftReload();
    expect(store.get().functions.draftDirty).toBe(false);
    expect(store.get().functions.draft).toEqual([{ id: "pwm0", kind: "pwm", pinText: { out: "GP7" } }]);
    store.fnDraftAdd("pwm");
    healthy({ map_replace: () => [], map_fn: () => [], caps_fn: () => CAPS_FN, map_usage: () => USAGE });
    await store.applyMap(false);
    expect(store.get().functions.draftDirty).toBe(false);
  });
});

describe("events of the function instances", () => {
  it("reach the Buses tab's log: the bytes a uart received and the end of its send", async () => {
    const { BusStore } = await import("./bus-store");
    BusStore.reset();
    await connect();
    const handler = listeners.get("tcapi://function-event");
    expect(handler).toBeDefined();
    handler?.({ type: "uart_rx", function: "u0", data: [0x48, 0x69], lost: 0, framing: 0, framing_error: false });
    handler?.({ type: "uart_tx_done", function: "u0" });
    handler?.({ type: "clk_done", function: "c0" });
    expect(BusStore.get().log.map((e) => `${e.dir} ${e.instance} ${e.text}`)).toEqual([
      "rx u0 48 69  Hi",
      "info u0 uart send: the last stop bit is out",
    ]);
  });

  it("are forgotten with the connection", async () => {
    const { BusStore } = await import("./bus-store");
    await connect();
    BusStore.onFunctionEvent({ type: "uart_tx_done", function: "u0" });
    expect(BusStore.get().log).toHaveLength(1);
    await TcapiStore.disconnect();
    expect(BusStore.get().log).toHaveLength(0);
  });
});

describe("a device of the old wire (HOST-013)", () => {
  const OLD_WIRE =
    "old wire firmware: `caps` has no tick_hz= (the old wire reports ts_res_ns / tick_ns): " +
    "dio=25 out=2 in=23 ts_res_ns=40; update the device firmware to the dio main wire";

  it("fails the connection with the explicit error and shows no value", async () => {
    healthy({
      connect: () => {
        throw OLD_WIRE;
      },
    });
    TcapiStore.get().devices = [{ uid: "u", num: 1, port: "/dev/x", fw: "0.1.3" }];
    await TcapiStore.connect("u");
    const s = TcapiStore.get();
    expect(s.connStatus).toBe("error");
    expect(s.log.some((l) => l.direction === "error" && l.text.includes("old wire firmware"))).toBe(
      true,
    );
    // Nothing of the device is kept: the connection is released again.
    expect(calls.map((c) => c.cmd)).toContain("disconnect");
    expect(calls.map((c) => c.cmd)).not.toContain("get_caps");
  });

  it("fails when the map get of the device answers v=2", async () => {
    healthy({
      map_get: () => {
        throw "old wire firmware: `map get` answers v=2 (this SDK speaks v=3); update the device firmware to the dio main wire";
      },
    });
    TcapiStore.get().devices = [{ uid: "u", num: 1, port: "/dev/x", fw: "0.1.3" }];
    await TcapiStore.connect("u");
    expect(TcapiStore.get().connStatus).toBe("error");
    expect(TcapiStore.get().log.slice(-1)[0]?.text).toContain("old wire firmware");
  });
});
