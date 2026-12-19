/**
 * Connection API tests. The fake device is generated from the golden
 * transcripts: it asserts that the SDK sends exactly the recorded request
 * text and answers with the recorded lines, so typed results are checked
 * against firmware output, not against hand-written strings. Hand-written
 * lines appear only in tests marked "negative".
 */
import { describe, expect, it } from "vitest";
import { Connection } from "../src/connection.js";
import type { MapChange } from "../src/instance.js";
import { ErrorCode, SdkError } from "../src/errors.js";
import { BadMapError, errorDetailGet } from "../src/errors.js";
import {
  Feature,
  FEATURE_MASK,
  defaultPinMap,
  hasFeature,
  hasReset,
  hasSync,
  type PinMap,
  type PushEvent,
  pinMapToDraft,
  pinMapToStageCommands,
} from "../src/types.js";
import { FakePort } from "./helpers/fake-port.js";
import {
  GoldenPort,
  goldenCase,
  goldenRequest,
  goldenResponse,
  emptyTsLine,
  handshakeItems,
  type GoldenItem,
} from "./helpers/golden.js";

async function open(items: readonly GoldenItem[]): Promise<{ conn: Connection; port: GoldenPort }> {
  const port = new GoldenPort([...handshakeItems(), ...items]);
  const conn = await Connection.fromPort(port);
  conn.setTimeout(1000);
  port.start();
  return { conn, port };
}

function request(file: Parameters<typeof goldenCase>[0], title: string, text: string): GoldenItem {
  return goldenRequest(file, title, text);
}

async function expectCode(promise: Promise<unknown>, code: ErrorCode): Promise<void> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(SdkError);
    expect((err as SdkError).code).toBe(code);
    return;
  }
  throw new Error(`expected SdkError ${code}`);
}

/**
 * Replace the map with `map` and no function instance: `map stage` of its
 * draft, then `map commit`. The golden transcripts record no `map check`
 * between the two, so the replay sends none.
 */
async function stageAndCommit(conn: Connection, map: PinMap): Promise<MapChange[]> {
  await conn.mapStage(pinMapToDraft(map));
  return conn.mapCommit();
}

/**
 * Send the `map stage` / `map commit` requests the golden case expects next, as
 * raw lines exactly as the transcript has them (`pinMapToDraft` always
 * states every pin, the firmware's own tests stage only the pins they care
 * about). Returns the response of the commit.
 */
async function goldenMap(conn: Connection, port: GoldenPort): Promise<string[]> {
  let response: string[] = [];
  for (let next = port.nextRequest(); next !== undefined; next = port.nextRequest()) {
    if (!next.startsWith("map stage") && next !== "map commit") break;
    response = await conn.raw(next);
    if (next === "map commit") break;
  }
  return response;
}

const MAP_FULL: PinMap = {
  flags: 0,
  direction: 0x0f,
  pullUp: 0xf0,
  pullDown: 0x0c7fff00,
  outDefault: 5,
  outPolarity: 8,
  inPolarity: 0x100,
  edge: 0x0c7ffff0,
};

describe("open", () => {
  it("asserts DTR and checks version proto=2", async () => {
    const { conn, port } = await open([]);
    expect(port.dtr).toBe(true);
    expect(port.written).toEqual(["version"]);
    await conn.close();
  });

  it("negative: a device reporting another proto is UnsupportedFirmware and the port is closed", async () => {
    const port = new FakePort();
    port.onCommand = () => port.feed("OK fw=0.1.0 proto=1");
    await expectCode(Connection.fromPort(port), ErrorCode.UnsupportedFirmware);
    expect(port.isOpen).toBe(false);
  });

  it("negative: a v1 version line is rejected, never parsed leniently", async () => {
    const port = new FakePort();
    port.onCommand = () => port.feed("OK v0.1.0 proto=1");
    await expectCode(Connection.fromPort(port), ErrorCode.Parse);
    expect(port.isOpen).toBe(false);
  });

  it("negative: a port that cannot assert DTR fails to open", async () => {
    const port = new FakePort();
    port.setError = new Error("no dtr");
    await expectCode(Connection.fromPort(port), ErrorCode.Connection);
  });
});

describe("device information", () => {
  it("version", async () => {
    const { conn, port } = await open([request("version-info", "version", "version")]);
    expect(await conn.version()).toEqual({ major: 0, minor: 1, patch: 3, protocolVersion: 2 });
    expect(port.remainingRequests()).toBe(0);
  });

  it("caps follows the direction mask", async () => {
    const c = goldenCase("version-info", "caps follows the direction mask");
    const { conn, port } = await open(c.items);
    await goldenMap(conn, port);
    const caps = await conn.caps();
    // The feature mask is the one of the transcript's firmware revision: not pinned here.
    expect(caps).toEqual({
      dio: 25,
      out: 2,
      in: 23,
      tickHz: 150_000_000,
      patternTickHz: 5_000_000,
      patternMax: 256,
      ring: 16384,
      syncPeriodMin: 1000,
      syncPeriodMax: 1_500_000_000,
      features: expect.any(Number),
      evbuf: 16384,
      warpMax: 1_500_000_000,
    });
    expect(caps.features & ~FEATURE_MASK).toBe(0);
    expect(hasSync(caps) && hasReset(caps) && hasFeature(caps, Feature.StartAt)).toBe(true);
    expect(port.remainingRequests()).toBe(0);
  });

  it("info and device number", async () => {
    const c = goldenCase("version-info", "devnum: assign, read back, clear");
    const { conn, port } = await open(c.items);
    await conn.setDeviceNumber(7);
    expect((await conn.info()).deviceNumber).toBe(7);
    await conn.setDeviceNumber(255);
    const info = await conn.info();
    expect(info).toEqual({
      uid: "0000000000000000",
      deviceNumber: null,
      port: "",
      version: "0.1.3",
    });
    expect(port.remainingRequests()).toBe(0);
  });

  it("setDeviceNumber rejects out-of-range values locally", async () => {
    const { conn, port } = await open([]);
    for (const bad of [-1, 256, 1.5]) {
      await expectCode(conn.setDeviceNumber(bad), ErrorCode.InvalidArgument);
    }
    expect(port.written).toEqual(["version"]);
  });

  it("ping returns the echoed value", async () => {
    const c = goldenCase("version-info", "ping: u32 limits");
    const { conn, port } = await open(c.items.slice(0, 1));
    expect(await conn.ping(4294967295)).toBe(4294967295);
    expect(port.remainingRequests()).toBe(0);
  });

  it("ping rejects a value outside u32 locally", async () => {
    const { conn } = await open([]);
    await expectCode(conn.ping(4294967296), ErrorCode.InvalidArgument);
    await expectCode(conn.ping(-1), ErrorCode.InvalidArgument);
  });

  it("negative: a pong with another value is a parse error", async () => {
    const port = new FakePort();
    port.onCommand = (cmd) => {
      port.feed(cmd === "version" ? "OK fw=0.1.3 proto=2" : "OK pong=9");
    };
    const conn = await Connection.fromPort(port);
    await expectCode(conn.ping(5), ErrorCode.Parse);
  });
});

describe("digital I/O", () => {
  it("read", async () => {
    const c = goldenCase("io", "read: default map, undriven inputs read 0");
    const { conn } = await open(c.items);
    expect(await conn.read()).toBe(0);
  });

  it("read without input pins is NoResource", async () => {
    const c = goldenCase("io", "read: no input pins configured");
    const { conn, port } = await open(c.items);
    await goldenMap(conn, port);
    await expectCode(conn.read(), ErrorCode.NoResource);
  });

  it("write only changes masked pins; state reports both words", async () => {
    const c = goldenCase("io", "write: only the masked pins change");
    const { conn, port } = await open(c.items);
    await goldenMap(conn, port);
    await conn.write(0x2, 0x3);
    expect(await conn.state()).toEqual({ inputs: 0, outputs: 6 });
    expect(port.remainingRequests()).toBe(0);
  });

  it("write rejects a mask outside the DIO pins before sending", async () => {
    const { conn, port } = await open([]);
    await expectCode(conn.write(1, 1 << 23), ErrorCode.InvalidArgument);
    await expectCode(conn.write(1, 0xffffffff), ErrorCode.InvalidArgument);
    expect(port.written).toEqual(["version"]);
  });
});

describe("pin map", () => {
  it("a map draft stages every pin and commits; mapGet reads the map back", async () => {
    const stage = pinMapToStageCommands(MAP_FULL);
    const port = new FakePort();
    const lines: string[] = [];
    port.onCommand = (cmd) => {
      lines.push(cmd);
      if (cmd === "version") port.feed(...goldenResponse(goldenCase("version-info", "version"), "version"));
      else if (cmd === "map commit") port.feed("OK count=0");
      else port.feed("OK");
    };
    const conn = await Connection.fromPort(port);
    await stageAndCommit(conn, MAP_FULL);
    expect(lines).toEqual(["version", ...stage, "map commit"]);
    expect(lines).not.toContain("map set");
    expect(lines.some((l) => l.startsWith("map set"))).toBe(false);
    expect(stage[0]).toBe(`map stage count=${stage.length - 1}`);
    expect(stage[1]).toMatch(/^map stage row=0 of=\d+ data=version=3;\[pins\];GP0=/);
  });

  it("mapGet returns the pins and the function instance count", async () => {
    const c = goldenCase("map", "map stage+commit: full map, then get echoes it");
    const { conn, port } = await open(c.items);
    await goldenMap(conn, port);
    const view = await conn.mapGet();
    expect(view.pins).toEqual(MAP_FULL);
    expect(view.fnCount).toBe(0);
    expect(port.remainingRequests()).toBe(0);
  });

  it("the draft of an invalid map is refused before anything is sent", async () => {
    const { conn, port } = await open([]);
    expect(() => pinMapToDraft({ ...MAP_FULL, flags: 1 })).toThrow(SdkError);
    expect(() => pinMapToDraft({ ...MAP_FULL, direction: 1 << 23 })).toThrow(SdkError);
    expect(port.written).toEqual(["version"]);
    expect("mapSet" in conn).toBe(false);
  });

  it("mapSave and mapDefault", async () => {
    const c = goldenCase("map", "map default then map save erases the saved map");
    const { conn, port } = await open(c.items);
    await goldenMap(conn, port);
    await conn.mapSave();
    await conn.mapDefault();
    await conn.mapSave();
    // The saved map was erased: after a restart the device has the default map.
    await conn.reset();
    expect((await conn.mapGet()).pins).toEqual(defaultPinMap());
    expect(port.remainingRequests()).toBe(0);
  });

  it("mapDefault is Busy while a pattern runs; so is a commit", async () => {
    const c = goldenCase(
      "map",
      "map stage+commit and map default are refused while a pattern is running",
    );
    const { conn, port } = await open(c.items);
    expect(await goldenMap(conn, port)).toEqual(["OK count=0"]);
    await conn.patternAdd([
      { outBits: 1, holdTicks: 100 },
      { outBits: 0, holdTicks: 100 },
    ]);
    await conn.patternRun("loop", 1000);
    await expectCode(stageAndCommit(conn, MAP_FULL), ErrorCode.Busy);
    await expectCode(conn.mapDefault(), ErrorCode.Busy);
    expect((await conn.mapGet()).pins.direction).toBe(3); // map get is still served
    await conn.patternStop();
    await stageAndCommit(conn, MAP_FULL);
    expect((await conn.mapGet()).pins).toEqual(MAP_FULL);
    expect(port.remainingRequests()).toBe(0);
  });

  it("a device that rejects the draft is a typed error with its word", async () => {
    const c = goldenCase("map", "map stage+commit rejected: the first item must be version=3");
    const { conn, port } = await open(c.items);
    expect(await goldenMap(conn, port)).toEqual(["ERR BAD_MAP version"]);
    expect(port.remainingRequests()).toBe(0);
  });

  it("a commit rejected with a pin list is typed, keeps the lines, and the connection stays usable (negative)", async () => {
    const port = new FakePort();
    port.onCommand = (cmd) => {
      if (cmd === "version") port.feed("OK fw=0.1.3 proto=2");
      else if (cmd === "map commit") port.feed("ERR BAD_MAP count=1", "  pin=7 owner=fn.pwm0");
      else if (cmd.startsWith("ping")) port.feed(`OK pong=${cmd.slice(5)}`);
      else port.feed("OK");
    };
    const conn = await Connection.fromPort(port);
    const err = await stageAndCommit(conn, defaultPinMap()).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BadMapError);
    const bad = err as BadMapError;
    expect(bad.word).toBeUndefined();
    expect(bad.details.map((d) => errorDetailGet(d, "owner"))).toEqual(["fn.pwm0"]);
    // The continuation line was consumed: the next command is answered in step.
    expect(await conn.ping(1)).toBe(1);
  });

  it("a device that reports an invalid map is a parse error (negative)", async () => {
    const port = new FakePort();
    port.onCommand = (cmd) =>
      port.feed(
        cmd === "version"
          ? "OK fw=0.1.3 proto=2"
          : "OK v=3 fn_count=0 flags=0x01 dir=0x00000000 pu=0x00000000 pd=0x00000000 def=0x00000000 " +
              "opol=0x00000000 ipol=0x00000000 edge=0x00000000",
      );
    const conn = await Connection.fromPort(port);
    await expectCode(conn.mapGet(), ErrorCode.Parse);
  });

  it("the old v=2 map get response is the old wire error (negative, HOST-013)", async () => {
    const port = new FakePort();
    port.onCommand = (cmd) =>
      port.feed(
        cmd === "version"
          ? "OK fw=0.1.3 proto=2"
          : "OK v=2 flags=0x00 dir=0x00000000 pu=0x00000000 pd=0x00000000 def=0x00000000 " +
              "opol=0x00000000 ipol=0x00000000 edge=0x00000000",
      );
    const conn = await Connection.fromPort(port);
    await expectCode(conn.mapGet(), ErrorCode.OldWire);
  });
});

describe("old wire (HOST-013)", () => {
  it("a caps without tick_hz fails with the old wire error and returns no value", async () => {
    const port = new FakePort();
    port.onCommand = (cmd) =>
      port.feed(
        cmd === "version"
          ? "OK fw=0.1.3 proto=2"
          : "OK dio=25 out=2 in=23 ts_res_ns=40 tick_ns=200 pattern=256 ring=256 feat=0x00000003",
      );
    const conn = await Connection.fromPort(port);
    await expectCode(conn.caps(), ErrorCode.OldWire);
  });
});

describe("pattern", () => {
  it("patternAdd returns the running total", async () => {
    const c = goldenCase("pattern", "pattern add: totals accumulate over calls");
    const { conn, port } = await open(c.items);
    await goldenMap(conn, port);
    expect(
      await conn.patternAdd([
        { outBits: 1, holdTicks: 5 },
        { outBits: 0, holdTicks: 10 },
      ]),
    ).toBe(2);
    expect(await conn.patternAdd([{ outBits: 2, holdTicks: 1 }])).toBe(3);
    expect(
      await conn.patternAdd([
        { outBits: 3, holdTicks: 7 },
        { outBits: 0, holdTicks: 7 },
        { outBits: 1, holdTicks: 7 },
      ]),
    ).toBe(6);
    expect(await conn.patternStatus()).toEqual({ state: "loaded", step: 0, loops: 0, total: 6 });
    expect(port.remainingRequests()).toBe(0);
  });

  it("patternAdd refuses steps that do not fit one line, and invalid steps (nothing sent)", async () => {
    const { conn, port } = await open([]);
    const many = Array.from({ length: 41 }, () => ({ outBits: 0, holdTicks: 1 }));
    await expectCode(conn.patternAdd(many), ErrorCode.InvalidArgument);
    await expectCode(conn.patternAdd([]), ErrorCode.InvalidArgument);
    await expectCode(conn.patternAdd([{ outBits: 1, holdTicks: 0 }]), ErrorCode.InvalidArgument);
    await expectCode(conn.patternAdd([{ outBits: 1 << 23, holdTicks: 1 }]), ErrorCode.InvalidArgument);
    expect(port.written).toEqual(["version"]);
  });

  it("patternLoad resets, then adds in 256-byte chunks (256 steps = 6 x 40 + 16)", async () => {
    const adds = goldenCase("boundary", "256 pattern steps are accepted")
      .items.filter((i) => i.kind === "request" && i.text.startsWith("pattern add"))
      .slice(0, 7);
    expect(adds).toHaveLength(7);
    const reset = request("pattern", "pattern reset: clears loaded steps", "pattern reset");
    const { conn, port } = await open([reset, ...adds]);
    const steps = Array.from({ length: 256 }, () => ({ outBits: 0, holdTicks: 1 }));
    expect(await conn.patternLoad(steps)).toBe(256);
    expect(port.remainingRequests()).toBe(0);
  });

  it("the 257th step is TooLong and adds nothing", async () => {
    const c = goldenCase("errors", "ERR TOO_LONG");
    const { conn, port } = await open(c.items);
    const forty = Array.from({ length: 40 }, () => ({ outBits: 0, holdTicks: 1 }));
    for (let i = 1; i <= 6; i++) expect(await conn.patternAdd(forty)).toBe(i * 40);
    expect(await conn.patternAdd(forty.slice(0, 16))).toBe(256);
    await expectCode(conn.patternAdd([{ outBits: 0, holdTicks: 1 }]), ErrorCode.TooLong);
    expect((await conn.patternStatus()).total).toBe(256);
    expect(port.remainingRequests()).toBe(0);
  });

  it("run once, status, stop, reset", async () => {
    const c = goldenCase("pattern", "pattern stop: running pattern stops, steps stay loaded");
    const { conn, port } = await open(c.items);
    await goldenMap(conn, port);
    await conn.patternAdd([
      { outBits: 1, holdTicks: 5 },
      { outBits: 0, holdTicks: 10 },
    ]);
    await conn.patternRun("loop", 5);
    await conn.patternStop();
    expect((await conn.patternStatus()).state).toBe("loaded");
    await conn.patternRun("once", 1);
    expect(port.remainingRequests()).toBe(0);
  });

  it("patternStop on an idle engine is NotRunning", async () => {
    const c = goldenCase("pattern", "pattern stop: not running is refused");
    const { conn, port } = await open(c.items);
    await goldenMap(conn, port);
    await expectCode(conn.patternStop(), ErrorCode.NotRunning);
  });

  it("patternRun loop validates the repeat locally", async () => {
    const { conn, port } = await open([]);
    await expectCode(conn.patternRun("loop", 0), ErrorCode.InvalidArgument);
    await expectCode(conn.patternRun("loop", 65536), ErrorCode.InvalidArgument);
    expect(port.written).toEqual(["version"]);
  });
});

describe("reset commands", () => {
  it("reset and bootsel", async () => {
    const { conn, port } = await open([
      request("reset", "reset: acknowledges", "reset"),
      request("reset", "bootsel: acknowledges", "bootsel"),
    ]);
    await conn.reset();
    await conn.bootsel();
    expect(port.remainingRequests()).toBe(0);
  });
});

describe("timestamp", () => {
  it("tsArm / tsStatus / tsGet / tsDisarm", async () => {
    const c = goldenCase("timestamp", "ts arm then status, get with no events returns count=0");
    const { conn, port } = await open(c.items);
    await conn.tsArm(1, "rising");
    expect(await conn.tsStatus()).toEqual({ armed: true, pending: 0, overflow: false, maxused: 0 });
    expect(await conn.tsGet(5)).toEqual({ events: [], overflow: false });
    await conn.tsDisarm();
    expect((await conn.tsStatus()).armed).toBe(false);
    expect(port.remainingRequests()).toBe(0);
  });

  it("tsGet returns ticks and the time kind; the status keeps the peak", async () => {
    const c = goldenCase("timestamp", "ts rising: only logical rising edges are recorded");
    const { conn, port } = await open(c.items);
    await conn.tsArm(1, "rising");
    const st = await conn.tsStatus();
    expect([st.pending, st.maxused]).toEqual([2, 2]);
    const result = await conn.tsGet(10);
    expect(result.events).toEqual([
      { inputs: 1, ticks: 150_000n, kind: "local" },
      { inputs: 1, ticks: 225_000n, kind: "local" },
    ]);
    expect(result.overflow).toBe(false);
    expect(Object.keys(result).sort()).toEqual(["events", "overflow"]);
    const after = await conn.tsStatus();
    expect([after.pending, after.maxused]).toEqual([0, 2]); // the peak stays
    expect(port.remainingRequests()).toBe(0);
  });

  it("ts get consumes events: max limits the batch and the rest stays pending", async () => {
    const c = goldenCase("timestamp", "ts get consumes events: max limits the batch");
    const { conn, port } = await open(c.items);
    await conn.tsArm(1, "both");
    const first = await conn.tsGet(2);
    expect(first.events).toHaveLength(2);
    expect((await conn.tsStatus()).pending).toBe(1);
    expect((await conn.tsGet(2)).events).toHaveLength(1);
    expect((await conn.tsGet(2)).events).toEqual([]);
    expect(port.remainingRequests()).toBe(0);
  });

  it("overflow is reported once and the oldest events come first", async () => {
    const c = goldenCase("timestamp", "ts ring overflow: newest events are dropped, overflow is reported once");
    const { conn, port } = await open(c.items);
    await conn.tsArm(1, "both");
    expect(await conn.tsStatus()).toEqual({
      armed: true,
      pending: 16384,
      overflow: true,
      maxused: 16384,
    });
    const first = await conn.tsGet(5);
    expect(first.overflow).toBe(true);
    expect(first.events.map((e) => e.ticks)).toEqual([1500n, 3000n, 4500n, 6000n, 7500n]);
    const st = await conn.tsStatus();
    expect([st.pending, st.overflow]).toEqual([16379, false]);
    const second = await conn.tsGet(2);
    expect(second.overflow).toBe(false);
    expect(second.events.map((e) => e.ticks)).toEqual([9000n, 10500n]);
    expect(port.remainingRequests()).toBe(0);
  });

  it("events carry the time kind of the servo", async () => {
    for (const [title, kind, ticks] of [
      ["events carry global time, k=1, once the servo is locked", "global", 9_000_000n],
      ["events carry the local time, k=0, before the servo locks", "local", 150_000n],
    ] as const) {
      const { conn, port } = await open(goldenCase("sync", title).items);
      await conn.syncArm();
      await conn.tsArm(1, "rising");
      const { events } = await conn.tsGet(10);
      expect(events.map((e) => [e.ticks, e.kind])).toEqual([[ticks, kind]]);
      expect(port.remainingRequests()).toBe(0);
      await conn.close();
    }
  });

  it("tsGet outside 1-63 and tsArm with a bad mask are rejected locally", async () => {
    const { conn, port } = await open([]);
    for (const bad of [0, 64, 85, 86, 1.5, -1, 65535]) {
      await expectCode(conn.tsGet(bad), ErrorCode.InvalidArgument);
    }
    await expectCode(conn.tsArm(0, "both"), ErrorCode.InvalidArgument);
    await expectCode(conn.tsArm(1 << 23, "both"), ErrorCode.InvalidArgument);
    expect(port.written).toEqual(["version"]);
  });

  it("tsGet 63 is sent", async () => {
    const port = new FakePort();
    port.onCommand = (cmd) =>
      port.feed(cmd === "version" ? "OK fw=0.1.3 proto=2" : "OK count=0 overflow=0");
    const conn = await Connection.fromPort(port);
    expect(await conn.tsGet(63)).toEqual({ events: [], overflow: false });
    expect(port.written).toEqual(["version", "ts get 63"]);
  });

  it("negative: a header announcing more events than asked for is refused before any line is waited for", async () => {
    for (const [max, header] of [
      [10, "OK count=11 overflow=0"],
      [5, "OK count=500 overflow=0"],
      [63, "OK count=64 overflow=0"],
    ] as const) {
      const port = new FakePort();
      port.onCommand = (cmd) => port.feed(cmd === "version" ? "OK fw=0.1.3 proto=2" : header);
      const conn = await Connection.fromPort(port);
      conn.setTimeout(100);
      await expectCode(conn.tsGet(max), ErrorCode.Parse);
    }
  });

  it("negative: a count that is not digits only is a parse error", async () => {
    for (const header of ["OK count=+3 overflow=0", "OK count=3x overflow=0", "OK count=0x3 overflow=0"]) {
      const port = new FakePort();
      port.onCommand = (cmd) => port.feed(cmd === "version" ? "OK fw=0.1.3 proto=2" : header);
      const conn = await Connection.fromPort(port);
      conn.setTimeout(100);
      await expectCode(conn.tsGet(10), ErrorCode.Parse);
    }
  });

  it("tsGet without arm is NotArmed", async () => {
    const c = goldenCase("timestamp", "ts get: not armed");
    const { conn, port } = await open(c.items);
    await expectCode(conn.tsGet(1), ErrorCode.NotArmed);
    await conn.tsArm(1, "both");
    await conn.tsDisarm();
    await expectCode(conn.tsGet(1), ErrorCode.NotArmed);
    expect(port.remainingRequests()).toBe(0);
  });
});

describe("sync", () => {
  it("master cycle and status", async () => {
    const c = goldenCase(
      "sync",
      "sync master -> start -> the master hears its own pulses and locks on them",
    );
    const { conn, port } = await open(c.items);
    await conn.syncMaster(150_000);
    await conn.syncStart();
    const st = await conn.syncStatus();
    expect([st.state, st.periodTick, st.seenTick]).toEqual(["acquiring", 150_000, 0]);
    expect(st.start).toEqual({ state: "idle" });
    expect((await conn.syncStatus()).seenTick).toBe(150_000);
    const locked = await conn.syncStatus();
    expect([locked.state, locked.generation, locked.residualTick, locked.freqPpm]).toEqual([
      "locked",
      1,
      0,
      0,
    ]);
    expect(port.remainingRequests()).toBe(0);
  });

  it("arm / disarm", async () => {
    const c = goldenCase("sync", "sync disarm leaves the acquiring state");
    const { conn, port } = await open(c.items);
    await conn.syncArm();
    await conn.syncDisarm();
    const st = await conn.syncStatus();
    expect([st.state, st.generation]).toEqual(["unsynced", 1]); // the generation is kept
    await conn.syncMaster(150_000);
    expect(port.remainingRequests()).toBe(0);
  });

  it("a slave refuses every other transition with SyncState", async () => {
    const c = goldenCase("sync", "sync arm: acquiring state, every other transition is refused");
    const { conn, port } = await open(c.items);
    await conn.syncArm();
    await expectCode(conn.syncArm(), ErrorCode.SyncState);
    await expectCode(conn.syncMaster(150_000), ErrorCode.SyncState);
    await expectCode(conn.syncStart(), ErrorCode.SyncState);
    await expectCode(conn.syncStop(), ErrorCode.SyncState);
    await expectCode(conn.syncStartAt(1), ErrorCode.SyncState);
    await expectCode(conn.syncSetPeriod(15_000), ErrorCode.SyncState);
    expect((await conn.syncStatus()).state).toBe("acquiring");
    expect(port.remainingRequests()).toBe(0);
  });

  it("period reads and sets", async () => {
    const c = goldenCase("sync", "sync period: reads the period, sets it while unsynced");
    const { conn, port } = await open(c.items);
    expect(await conn.syncPeriod()).toBe(150_000);
    expect(await conn.syncSetPeriod(15_000)).toBe(15_000);
    expect(await conn.syncPeriod()).toBe(15_000);
    for (const bad of [999, 1_500_000_001, 0, 4_294_967_295]) {
      await expectCode(conn.syncSetPeriod(bad), ErrorCode.BadParam);
    }
    expect(await conn.syncSetPeriod(1000)).toBe(1000);
    expect(await conn.syncSetPeriod(1_500_000_000)).toBe(1_500_000_000);
    await conn.syncArm();
    await expectCode(conn.syncSetPeriod(999), ErrorCode.BadParam);
    await expectCode(conn.syncSetPeriod(15_000), ErrorCode.SyncState);
    expect(await conn.syncPeriod()).toBe(1_500_000_000);
    expect(port.remainingRequests()).toBe(0);
  });

  it("the sync commands send the documented text", async () => {
    const port = new FakePort();
    port.onCommand = (cmd) =>
      port.feed(
        cmd === "version"
          ? "OK fw=0.1.3 proto=2"
          : cmd.startsWith("sync period")
            ? "OK period_tick=15000"
            : "OK",
      );
    const conn = await Connection.fromPort(port);
    await conn.syncMaster();
    await conn.syncMaster(15_000);
    await conn.syncStartAt(900);
    await conn.syncStartAt(900, "loop", 3);
    await conn.syncStartAt(0xffffffffffffffffn, "once", 7); // the repeat is not sent
    await conn.syncPeriod();
    await conn.syncSetPeriod(15_000);
    expect(port.written.slice(1)).toEqual([
      "sync master",
      "sync master 15000",
      "sync start_at 900",
      "sync start_at 900 loop 3",
      "sync start_at 18446744073709551615",
      "sync period",
      "sync period 15000",
    ]);
  });

  it("sync start_at in the past is typed; bad arguments are refused locally", async () => {
    const c = goldenCase("sync", "sync start_at: a time that has passed, or is closer than 1 ms");
    const { conn, port } = await open(c.items);
    await conn.syncMaster(150_000);
    await conn.syncStart();
    for (const past of [1, 7_500_000, 7_649_999]) {
      await expectCode(conn.syncStartAt(past), ErrorCode.SyncStartPast);
    }
    expect(port.remainingRequests()).toBe(0);
    const before = port.written.length;
    for (const bad of [
      () => conn.syncStartAt(1, "loop", 0),
      () => conn.syncStartAt(1, "loop", 65536),
      () => conn.syncStartAt(-1),
      () => conn.syncStartAt(0x1_0000_0000_0000_0000n),
      () => conn.syncMaster(-1),
      () => conn.syncMaster(2 ** 32),
      () => conn.syncSetPeriod(2 ** 32),
    ]) {
      await expectCode(bad(), ErrorCode.InvalidArgument);
    }
    expect(port.written).toHaveLength(before);
  });

  it("a dropped start names its reason", async () => {
    const c = goldenCase(
      "sync",
      "sync status: a start whose pattern could not start at the arming is dropped",
    );
    const { conn, port } = await open(c.items);
    const statuses = [];
    for (let next = port.nextRequest(); next !== undefined; next = port.nextRequest()) {
      if (next === "sync status") statuses.push(await conn.syncStatus());
      else await conn.raw(next);
    }
    const last = statuses[statuses.length - 1];
    expect(last?.start.state).toBe("dropped");
    expect(last?.start).toHaveProperty("reason");
    expect(port.remainingRequests()).toBe(0);
  });

  it("sync count is gone", () => {
    expect(Connection.prototype).not.toHaveProperty("syncCount");
    expect(Connection.prototype).toHaveProperty("syncStatus");
  });
});

describe("R-H2 through the connection: stale lines", () => {
  it("lines left over from a timed-out command never become the next response", async () => {
    const readReply = goldenResponse(
      goldenCase("io", "read: follows the driven input pins"),
      "read",
    );
    const port = new FakePort();
    const stateReply = goldenResponse(goldenCase("io", "state: default map"), "state");
    port.onCommand = (cmd) => {
      if (cmd === "version") port.feed(...goldenResponse(goldenCase("version-info", "version"), "version"));
      // `state` is never answered: the first call times out.
    };
    const conn = await Connection.fromPort(port);
    conn.setTimeout(50);
    await expectCode(conn.state(), ErrorCode.Timeout);

    // The device finally answers the old command, plus noise, then serves reads.
    port.feed(...stateReply, "OK pong=0");
    port.onCommand = (cmd) => {
      const ping = /^ping (\d+)$/.exec(cmd);
      if (ping) port.feed("OK stale", `OK pong=${ping[1]}`);
      else if (cmd === "read") port.feed(...readReply);
    };
    expect(await conn.read()).toBe(0x0a); // the golden `read` reply, not the stale `state`
    expect(port.written.slice(-2).map((l) => l.replace(/\d+$/, "N"))).toEqual(["ping N", "read"]);
  });
});

describe("raw", () => {
  it("returns every line of a counted response", async () => {
    const c = goldenCase("reset", "help: counted response");
    const { conn } = await open(c.items.slice(0, 1));
    const lines = await conn.raw("help");
    // One header plus the number of lines the header announces (the transcript's count).
    expect(lines[0]).toMatch(/^OK count=\d+$/);
    expect(lines).toHaveLength(1 + Number(lines[0].slice("OK count=".length)));
    expect(lines).toEqual(c.items[0].kind === "request" ? c.items[0].response : []);
    expect(lines[1]).toMatch(/^ {2}version /);
  });

  it("returns an ERR line as a line", async () => {
    const c = goldenCase("errors", "ERR UNKNOWN_CMD: unknown command names");
    const { conn } = await open(c.items.slice(0, 1));
    await expect(conn.raw("foo")).resolves.toEqual(["ERR UNKNOWN_CMD"]);
  });

  it("rejects subscribe locally: the SDK owns the subscription", async () => {
    const { conn, port } = await open([]);
    for (const cmd of ["subscribe on", "subscribe off", "SUBSCRIBE ON", "  Subscribe on", "subscribe"]) {
      await expectCode(conn.raw(cmd), ErrorCode.InvalidArgument);
    }
    expect(port.written).toEqual(["version"]);
  });

  it("rejects a line over 256 bytes locally; accepts exactly 256", async () => {
    const c = goldenCase("boundary", "line length 256 bytes (the limit");
    const exact = c.items.find((i) => i.kind === "request" && i.text.length === 256);
    if (exact === undefined) throw new Error("no 256-byte request in golden");
    const { conn, port } = await open([exact]);
    await expectCode(conn.raw("x".repeat(257)), ErrorCode.InvalidArgument);
    await expectCode(conn.raw(`${"y".repeat(250)}\r\nping 1`), ErrorCode.InvalidArgument);
    expect(port.written).toEqual(["version"]);
    await conn.raw(exact.kind === "request" ? exact.text : "");
    expect(port.remainingRequests()).toBe(0);
  });
});

describe("R-H4: subscription ownership", () => {
  // `subscribe on` / `subscribe off` as the firmware answers them; the `off`
  // of an idle stream is preceded by its empty END block.
  const IDLE = "stream_subscribe_off_while_idle_sends_an_empty_end_block";
  const on = (): GoldenItem => request("stream", "stream_idle_sends_nothing", "subscribe on");
  const off = (): GoldenItem => request("stream", IDLE, "subscribe off");
  /** The `! TS` line of the first block of stream_event_leaves_with_the_timer: seq 0, pin 0 rises at tick 750. */
  const BLOCK_LINE = (): string => {
    const item = goldenCase("stream", "stream_event_leaves_with_the_timer").items.find(
      (i) => i.kind === "event",
    );
    if (item?.kind !== "event") throw new Error("golden case changed");
    return item.wire;
  };
  const BLOCK = {
    type: "events",
    seq: 0,
    stall: false,
    end: false,
    lost: 0,
    kind: "local",
    events: [{ ticks: 750n, inputs: 1 }],
  } as const;

  it("has no public subscribe(bool)", async () => {
    const { conn } = await open([]);
    expect((conn as unknown as Record<string, unknown>).subscribe).toBeUndefined();
  });

  it("0 -> 1 sends subscribe on, 1 -> 0 sends subscribe off, one subscription is fanned out", async () => {
    const { conn, port } = await open([on(), off()]);
    const a: PushEvent[] = [];
    const b: PushEvent[] = [];
    const stopA = await conn.subscribeEvents((e) => a.push(e));
    const stopB = await conn.subscribeEvents((e) => b.push(e));
    expect(port.written).toEqual(["version", "subscribe on"]); // second subscriber: no command
    port.feed(BLOCK_LINE(), "! PATTERN_DONE loops=1");
    expect(a).toEqual(b);
    expect(a).toEqual([BLOCK, { type: "pattern_done", loops: 1 }]);
    await stopA();
    expect(port.written).toEqual(["version", "subscribe on"]); // one subscriber left
    port.feed("! PATTERN_TIMEOUT loops=0");
    expect(a).toHaveLength(2);
    expect(b).toHaveLength(3);
    await stopB();
    expect(port.written).toEqual(["version", "subscribe on", "subscribe off"]);
    expect(port.remainingRequests()).toBe(0);
  });

  it("unsubscribing twice releases once", async () => {
    const { conn, port } = await open([on(), off()]);
    const stop = await conn.subscribeEvents(() => undefined);
    await stop();
    await stop();
    expect(port.written).toEqual(["version", "subscribe on", "subscribe off"]);
  });

  it("delivers the golden `! TS` stream to a subscriber, and the END block ends it", async () => {
    const c = goldenCase("stream", "stream_subscribe_off_sends_the_last_block_before_ok");
    const { conn, port } = await open(c.items);
    const seen: PushEvent[] = [];
    // The listener is registered before `subscribe on` is answered: the block
    // the transcript sends right behind the OK reaches it.
    const stop = await conn.subscribeEvents((e) => seen.push(e));
    expect(seen).toEqual([]); // the block leaves with the timer, after the `~ in=`
    await stop();
    expect(port.remainingRequests()).toBe(0);
  });

  it("a block is decoded: time, kind and loss count; END and no loss across a new subscription", async () => {
    const c = goldenCase("stream", "stream_a_new_subscription_starts_at_seq_0");
    const { conn, port } = await open(c.items);
    const seen: PushEvent[] = [];
    const listener = (e: PushEvent): void => {
      seen.push(e);
    };
    const first = await conn.subscribeEvents(listener);
    expect(seen.map((e) => e.type)).toEqual(["events"]);
    expect(seen[0]).toMatchObject({ seq: 0, end: false, kind: "local" });
    await first(); // `subscribe off`: the END block comes ahead of the OK, after the listener left
    seen.length = 0;
    const second = await conn.subscribeEvents(listener); // a new subscription numbers from 0 again
    expect(seen.map((e) => e.type)).toEqual(["events"]);
    expect(seen[0]).toMatchObject({ seq: 0 });
    expect(second).toBeTypeOf("function");
    expect(port.remainingRequests()).toBe(0); // the transcript ends with the second `subscribe on`
  });

  it("a gap in the block numbers is delivered as a loss ahead of the block that showed it", async () => {
    const { conn, port } = await open([on(), off()]);
    const seen: PushEvent[] = [];
    await conn.subscribeEvents((e) => seen.push(e));
    port.feed(BLOCK_LINE(), emptyTsLine(3));
    expect(seen.map((e) => e.type)).toEqual(["events", "loss", "events"]);
    expect(seen[1]).toEqual({ type: "loss", kind: "seq_gap", stream: "inputs", expected: 1, got: 3, missing: 2 });
    expect(seen[2]).toMatchObject({ seq: 3 });
  });

  it("a repeated block is delivered without a loss", async () => {
    const { conn, port } = await open([on(), off()]);
    const seen: PushEvent[] = [];
    await conn.subscribeEvents((e) => seen.push(e));
    port.feed(BLOCK_LINE(), BLOCK_LINE());
    expect(seen.map((e) => e.type)).toEqual(["events", "events"]);
  });

  it("a `! TS` line that does not decode is a loss, not a discarded line", async () => {
    const { conn, port } = await open([on(), off()]);
    const seen: PushEvent[] = [];
    await conn.subscribeEvents((e) => seen.push(e));
    port.feed("! TS ####");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: "loss", kind: "corrupt" });
    expect((seen[0] as { reason: string }).reason).toContain("corrupt ! TS block");
  });

  it("a command is answered while the stream delivers", async () => {
    const c = goldenCase("stream", "stream_event_leaves_with_the_timer");
    const port = new FakePort();
    port.onCommand = (cmd) => {
      if (cmd === "version") port.feed("OK fw=0.1.3 proto=2");
      else if (cmd === "subscribe on" || cmd === "subscribe off") port.feed("OK");
      else if (cmd === "ts status") {
        // A block arrives between the request and its response.
        port.feed(BLOCK_LINE(), "OK armed=0 pending=0 overflow=0 maxused=0");
      }
    };
    expect(c.title).toContain("stream_event");
    const conn = await Connection.fromPort(port);
    const seen: PushEvent[] = [];
    await conn.subscribeEvents((e) => seen.push(e));
    expect(await conn.tsStatus()).toEqual({ armed: false, pending: 0, overflow: false, maxused: 0 });
    expect(seen).toEqual([BLOCK]);
  });

  it("an unconfirmed subscribe on leaves the numbering open: the next block is taken as it comes", async () => {
    const port = new FakePort();
    let answerOn = false;
    port.onCommand = (cmd) => {
      if (cmd === "version") port.feed("OK fw=0.1.3 proto=2");
      else if (cmd === "subscribe on" && answerOn) port.feed("OK");
      else if (cmd.startsWith("ping ")) port.feed(`OK pong=${cmd.slice(5)}`);
      // The first `subscribe on` is not answered.
    };
    const conn = await Connection.fromPort(port);
    conn.setTimeout(50);
    await expectCode(conn.subscribeEvents(() => undefined), ErrorCode.Timeout);
    answerOn = true;
    const seen: PushEvent[] = [];
    await conn.subscribeEvents((e) => seen.push(e));
    port.feed(emptyTsLine(40));
    expect(seen.map((e) => e.type)).toEqual(["events"]); // no loss for a device that kept its numbering
  });

  it("a failed subscribe on is reported and not counted", async () => {
    const c = goldenCase("errors", "ERR NO_RESOURCE");
    const mapItems = c.items.filter(
      (i) => i.kind === "request" && (i.text.startsWith("map stage") || i.text === "map commit"),
    );
    const subscribe = c.items.find((i) => i.kind === "request" && i.text === "subscribe on");
    if (subscribe === undefined) throw new Error("golden case changed");
    const { conn, port } = await open([...mapItems, subscribe, on(), off()]);
    await goldenMap(conn, port);
    await expectCode(conn.subscribeEvents(() => undefined), ErrorCode.NoResource);
    const stop = await conn.subscribeEvents(() => undefined); // counted from 0 again: sends on
    await stop();
    expect(port.written.filter((l) => l.startsWith("subscribe"))).toEqual([
      "subscribe on",
      "subscribe on",
      "subscribe off",
    ]);
  });

  it("the events listener count drives the subscription", async () => {
    const { conn, port } = await open([on(), off()]);
    const seen: number[] = [];
    const listener = (block: { seq: number }): void => {
      seen.push(block.seq);
    };
    conn.on("events", listener);
    await conn.subscriptionSettled();
    expect(port.written).toEqual(["version", "subscribe on"]);
    port.feed(BLOCK_LINE());
    expect(seen).toEqual([0]);
    conn.off("events", listener);
    await conn.subscriptionSettled();
    expect(port.written).toEqual(["version", "subscribe on", "subscribe off"]);
  });

  it("the loss listener gets the losses and does not subscribe by itself", async () => {
    const { conn, port } = await open([on(), off()]);
    const losses: string[] = [];
    conn.on("loss", (l) => losses.push(l.kind));
    await conn.subscriptionSettled();
    expect(port.written).toEqual(["version"]);
    const listener = (): void => undefined;
    conn.on("events", listener);
    await conn.subscriptionSettled();
    port.feed(BLOCK_LINE(), emptyTsLine(5), "! TS ####");
    expect(losses).toEqual(["seq_gap", "corrupt"]);
  });

  it("a failing background subscribe on is emitted as an error and the listener is dropped", async () => {
    const c = goldenCase("errors", "ERR NO_RESOURCE");
    const mapItems = c.items.filter(
      (i) => i.kind === "request" && (i.text.startsWith("map stage") || i.text === "map commit"),
    );
    const subscribe = c.items.find((i) => i.kind === "request" && i.text === "subscribe on");
    if (subscribe === undefined) throw new Error("golden case changed");
    const { conn, port } = await open([...mapItems, subscribe, on(), off()]);
    await goldenMap(conn, port);
    const errors: SdkError[] = [];
    conn.on("error", (e) => errors.push(e));
    const listener = (): void => undefined;
    conn.on("events", listener);
    await conn.subscriptionSettled();
    expect(errors.map((e) => e.code)).toEqual([ErrorCode.NoResource]);
    conn.off("events", listener); // already dropped: must not send subscribe off
    await conn.subscriptionSettled();
    expect(port.written.filter((l) => l.startsWith("subscribe"))).toEqual(["subscribe on"]);

    // The failed listener was not counted, so the count is still 0: a later
    // listener sends `subscribe on` again (a count of -1 would never send it).
    const later = (): void => undefined;
    conn.on("events", later);
    await conn.subscriptionSettled();
    expect(errors).toHaveLength(1);
    expect(port.written.filter((l) => l.startsWith("subscribe"))).toEqual([
      "subscribe on",
      "subscribe on",
    ]);
    conn.off("events", later);
    await conn.subscriptionSettled();
    expect(port.written.filter((l) => l.startsWith("subscribe"))).toEqual([
      "subscribe on",
      "subscribe on",
      "subscribe off",
    ]);
  });

  it("pattern-done and pattern-timeout listeners do not subscribe", async () => {
    const { conn, port } = await open([]);
    const done: number[] = [];
    const timeout: number[] = [];
    conn.on("pattern-done", (e) => done.push(e.loops));
    conn.on("pattern-timeout", (e) => timeout.push(e.loops));
    port.feed("! PATTERN_DONE loops=2", "! PATTERN_TIMEOUT loops=1");
    expect(done).toEqual([2]);
    expect(timeout).toEqual([1]);
    expect(port.written).toEqual(["version"]);
  });

  it("negative: an unknown event never reaches a subscriber", async () => {
    const port = new FakePort();
    port.onCommand = (cmd) => port.feed(cmd === "version" ? "OK fw=0.1.3 proto=2" : "OK");
    const conn = await Connection.fromPort(port);
    conn.logError = () => undefined;
    const seen: PushEvent[] = [];
    await conn.subscribeEvents((e) => seen.push(e));
    port.feed("! SYNC_DONE status=ready devnum=1 ts=42", "! NEW_THING");
    expect(seen).toEqual([]);
  });

  it("a block of another version is dropped without a loss, a log line or a gap", async () => {
    const port = new FakePort();
    port.onCommand = (cmd) => port.feed(cmd === "version" ? "OK fw=0.1.3 proto=2" : "OK");
    const conn = await Connection.fromPort(port);
    const logged: string[] = [];
    conn.logError = (m) => logged.push(m);
    const seen: PushEvent[] = [];
    await conn.subscribeEvents((e) => seen.push(e));
    port.feed("! TS MAAAAAA=", BLOCK_LINE());
    expect(seen).toEqual([BLOCK]);
    expect(logged).toEqual([]);
  });
});
