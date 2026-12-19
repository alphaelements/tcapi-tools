/** Wire-format JSON (snake_case) for the v2 types, matching docs/sdk-api-design.md section 6. */
import { describe, expect, it } from "vitest";
import { fromWire, toWire, toWireJson } from "../src/json.js";
import {
  defaultPinMap,
  type Capabilities,
  type MapView,
  type PinMap,
  type PushEvent,
  type SyncStatus,
  type TimestampResult,
} from "../src/types.js";

describe("wire JSON", () => {
  it("TimestampResult has ticks and a time kind and nothing derived", () => {
    const result: TimestampResult = {
      events: [{ inputs: 1, ticks: 150000n, kind: "global" }],
      overflow: false,
    };
    expect(toWire(result)).toEqual({
      events: [{ inputs: 1, ticks: 150000n, kind: "global" }],
      overflow: false,
    });
    expect(JSON.parse(toWireJson(result))).toEqual({
      events: [{ inputs: 1, ticks: 150000, kind: "global" }],
      overflow: false,
    });
  });

  it("a u64 time beyond 2^53 is written as the exact JSON number, never rounded", () => {
    const result: TimestampResult = {
      events: [{ inputs: 1, ticks: 0xffffffffffffffffn, kind: "local" }],
      overflow: false,
    };
    expect(toWireJson(result)).toBe(
      '{"events":[{"inputs":1,"ticks":18446744073709551615,"kind":"local"}],"overflow":false}',
    );
  });

  it("push events have the Rust SDK's JSON form", () => {
    const events: PushEvent[] = [
      {
        type: "events",
        seq: 3,
        stall: false,
        end: true,
        lost: 5,
        kind: "holdover",
        events: [{ ticks: 9n, inputs: 0x0c000000 }],
      },
      { type: "loss", kind: "seq_gap", stream: "inputs", expected: 5, got: 9, missing: 4 },
      { type: "loss", kind: "corrupt", stream: null, reason: "x" },
      { type: "loss", kind: "overflow", pushes: 2, events: 7 },
      { type: "pattern_done", loops: 1 },
      { type: "failsafe", cause: "usb" },
    ];
    expect(JSON.parse(toWireJson(events))).toEqual([
      {
        type: "events",
        seq: 3,
        stall: false,
        end: true,
        lost: 5,
        kind: "holdover",
        events: [{ ticks: 9, inputs: 0x0c000000 }],
      },
      { type: "loss", kind: "seq_gap", stream: "inputs", expected: 5, got: 9, missing: 4 },
      { type: "loss", kind: "corrupt", stream: null, reason: "x" },
      { type: "loss", kind: "overflow", pushes: 2, events: 7 },
      { type: "pattern_done", loops: 1 },
      { type: "failsafe", cause: "usb" },
    ]);
  });

  it("SyncStatus keys", () => {
    const status: SyncStatus = {
      state: "locked",
      generation: 1,
      freqPpm: 0.5,
      residualTick: -3,
      holdoverMs: 0,
      periodTick: 150000,
      seenTick: 150000,
      start: { state: "dropped", reason: "past" },
    };
    expect(JSON.parse(toWireJson(status))).toEqual({
      state: "locked",
      generation: 1,
      freq_ppm: 0.5,
      residual_tick: -3,
      holdover_ms: 0,
      period_tick: 150000,
      seen_tick: 150000,
      start: { state: "dropped", reason: "past" },
    });
  });

  it("PinMap keys", () => {
    const map: PinMap = {
      flags: 0,
      direction: 15,
      pullUp: 240,
      pullDown: 209714944,
      outDefault: 5,
      outPolarity: 8,
      inPolarity: 256,
      edge: 209715184,
    };
    expect(JSON.parse(toWireJson(map))).toEqual({
      flags: 0,
      direction: 15,
      pull_up: 240,
      pull_down: 209714944,
      out_default: 5,
      out_polarity: 8,
      in_polarity: 256,
      edge: 209715184,
    });
  });

  it("Capabilities keys, including the plain `in`", () => {
    const caps: Capabilities = {
      dio: 25,
      out: 12,
      in: 13,
      tickHz: 150_000_000,
      patternTickHz: 5_000_000,
      patternMax: 256,
      ring: 16384,
      syncPeriodMin: 1000,
      syncPeriodMax: 1_500_000_000,
      features: 0x1ff,
      evbuf: 16384,
      warpMax: 1_500_000_000,
    };
    const wire = toWire(caps);
    expect(wire).toEqual({
      dio: 25,
      out: 12,
      in: 13,
      tick_hz: 150_000_000,
      pattern_tick_hz: 5_000_000,
      pattern_max: 256,
      ring: 16384,
      sync_period_min: 1000,
      sync_period_max: 1_500_000_000,
      features: 0x1ff,
      evbuf: 16384,
      warp_max: 1_500_000_000,
    });
    expect(fromWire(wire)).toEqual(caps);
  });

  it("MapView keys", () => {
    const view: MapView = { pins: defaultPinMap(), fnCount: 2 };
    expect(JSON.parse(toWireJson(view))).toMatchObject({ fn_count: 2, pins: { pull_down: 0x0c7fffff } });
  });
});

describe("byte payloads and instance types", () => {
  it("bytes are written as an array of numbers, like the other SDKs", () => {
    const event: PushEvent = {
      type: "shift_change",
      function: "k0",
      value: Uint8Array.of(0x0a, 0xbc),
      changed: Uint8Array.of(0xff),
      ticks: 12345678901234567890n,
    };
    expect(JSON.parse(toWireJson(event))).toEqual({
      type: "shift_change",
      function: "k0",
      value: [10, 188],
      changed: [255],
      ticks: 12345678901234567890,
    });
    expect(toWireJson({ usPerS: 1, notifyOnChange: true })).toBe('{"us_per_s":1,"notify_on_change":true}');
  });
});
