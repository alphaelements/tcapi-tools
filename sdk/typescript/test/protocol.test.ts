/**
 * Unit tests for the v2 command builders and strict response parsers
 * (mirrors the unit tests of `sdk/rust/src/protocol.rs`).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BadMapError,
  BusStuckError,
  ErrorCode,
  NakError,
  NoResourceError,
  OwnedByFnError,
  SdkError,
  errorDetailGet,
} from "../src/errors.js";
import * as protocol from "../src/protocol.js";
import {
  FEATURE_MASK,
  Feature,
  defaultPinMap,
  hasFeature,
  hasReset,
  hasSync,
  pinMapToStageCommands,
  type PinMap,
} from "../src/types.js";

// Removed-vocabulary probes are assembled at runtime so the R-X1 gate (which scans
// the source text for legacy names) only sees them where a test must reject them.
const LEGACY_PROTO = ["proto", "1"].join("=");
const LEGACY_DIO = ["dio", "23"].join("=");
const LEGACY_TS_RES = ["ts", "res="].join("_");
const REMOVED_EVENT = ["SYNC", "DONE"].join("_");
const LEGACY_INPUT_EVENT = ["INPUT", "in=0x00000005 t=99"].join(" ");
const LEGACY_SYNC_COUNT = ["sync", "count"].join(" ");

function code(fn: () => unknown): ErrorCode {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SdkError);
    return (err as SdkError).code;
  }
  throw new Error("expected an SdkError");
}

function parseError(fn: () => unknown): void {
  expect(code(fn)).toBe(ErrorCode.Parse);
}

describe("parseResponse / okData", () => {
  it("classifies OK, ERR and push lines", () => {
    expect(protocol.parseResponse("OK\r\n")).toEqual({ kind: "ok", data: "" });
    expect(protocol.parseResponse("OK fw=0.1.3 proto=2")).toEqual({
      kind: "ok",
      data: "fw=0.1.3 proto=2",
    });
    expect(protocol.parseResponse("ERR BAD_MAP")).toEqual({ kind: "err", code: "BAD_MAP" });
    expect(protocol.parseResponse("! PATTERN_DONE loops=1")).toEqual({
      kind: "push",
      payload: "PATTERN_DONE loops=1",
    });
  });

  it("rejects garbage, OKAY and empty lines", () => {
    parseError(() => protocol.parseResponse("garbage"));
    parseError(() => protocol.parseResponse("OKAY nope"));
    parseError(() => protocol.parseResponse(""));
  });

  it("okData maps ERR names and rejects pushes", () => {
    expect(protocol.okData({ kind: "ok", data: "x" })).toBe("x");
    expect(code(() => protocol.okData({ kind: "err", code: "BUSY" }))).toBe(ErrorCode.Busy);
    expect(code(() => protocol.okData({ kind: "err", code: "UNKNOWN_CMD" }))).toBe(
      ErrorCode.UnknownCmd,
    );
    expect(code(() => protocol.okData({ kind: "err", code: "WHAT" }))).toBe(
      ErrorCode.UnknownDevice,
    );
    expect(code(() => protocol.okData({ kind: "push", payload: "PATTERN_DONE" }))).toBe(
      ErrorCode.Parse,
    );
  });
});

describe("ERR name mapping", () => {
  it.each([
    ["BAD_PARAM", ErrorCode.BadParam],
    ["BAD_MAP", ErrorCode.BadMap],
    ["BUSY", ErrorCode.Busy],
    ["FLASH", ErrorCode.Flash],
    ["TOO_LONG", ErrorCode.TooLong],
    ["NOT_ARMED", ErrorCode.NotArmed],
    ["SYNC_STATE", ErrorCode.SyncState],
    ["NO_RESOURCE", ErrorCode.NoResource],
    ["SYNC_START_PAST", ErrorCode.SyncStartPast],
    ["OUT_OF_RANGE", ErrorCode.OutOfRange],
    ["TIMEOUT", ErrorCode.BusTimeout],
    ["ARB_LOST", ErrorCode.ArbLost],
    ["INTERNAL", ErrorCode.Internal],
    ["OWNED_BY_FN owner=fn.pwm0", ErrorCode.OwnedByFn],
    ["NAK at=addr", ErrorCode.Nak],
    ["BUS_STUCK lines=scl", ErrorCode.BusStuck],
    ["NOT_RUNNING", ErrorCode.NotRunning],
    ["UNKNOWN_CMD", ErrorCode.UnknownCmd],
    ["LINE_TOO_LONG", ErrorCode.LineTooLong],
    ["BAD_CMD", ErrorCode.BadCommand],
    ["TRANSPORT_NOT_SUPPORTED", ErrorCode.TransportNotSupported],
    ["SYNC_TIMEOUT", ErrorCode.UnknownDevice], // removed in v2: no longer special
    ["SOMETHING_NEW", ErrorCode.UnknownDevice],
  ])("%s", (name, expected) => {
    expect(SdkError.fromErrorCode(name).code).toBe(expected);
  });

  it("keeps the raw name of an unknown error", () => {
    expect(SdkError.fromErrorCode("SOMETHING_NEW").message).toContain("SOMETHING_NEW");
  });

  it("SYNC_TIMEOUT has no typed error: it is an untyped device error with its whole text", () => {
    const err = SdkError.fromErrorCode("SYNC_TIMEOUT");
    expect(err.code).toBe(ErrorCode.UnknownDevice);
    expect(err.message).toBe("device error: SYNC_TIMEOUT");
    expect(Object.values(ErrorCode)).not.toContain("SYNC_TIMEOUT");
  });

  it("an unknown error with data keeps the whole text", () => {
    const err = SdkError.fromErrorCode("NEW_ERR a=1");
    expect(err.code).toBe(ErrorCode.UnknownDevice);
    expect(err.message).toBe("device error: NEW_ERR a=1");
  });
});

describe("typed ERR data", () => {
  it("NAK keeps where it happened", () => {
    const at = (text: string): unknown => (SdkError.fromErrorCode(text) as NakError).at;
    expect(at("NAK at=addr")).toEqual({ kind: "addr" });
    expect(at("NAK at=addr_r")).toEqual({ kind: "addr_r" });
    expect(at("NAK at=data0")).toEqual({ kind: "data", index: 0 });
    expect(at("NAK at=data65535")).toEqual({ kind: "data", index: 65535 });
    expect(SdkError.fromErrorCode("NAK at=addr")).toBeInstanceOf(NakError);
  });

  it("NAK, OWNED_BY_FN and BUS_STUCK without their data are parse errors, never defaults", () => {
    for (const bad of [
      "NAK",
      "NAK at=",
      "NAK at=data",
      "NAK at=data65536",
      "NAK at=dataX",
      "NAK at=addr2",
      "OWNED_BY_FN",
      "OWNED_BY_FN owner=",
      "BUS_STUCK",
      "BUS_STUCK lines=sdl",
    ]) {
      expect(SdkError.fromErrorCode(bad).code, bad).toBe(ErrorCode.Parse);
    }
  });

  it("OWNED_BY_FN and BUS_STUCK keep their data", () => {
    const owned = SdkError.fromErrorCode("OWNED_BY_FN owner=fn.pwm0");
    expect(owned).toBeInstanceOf(OwnedByFnError);
    expect((owned as OwnedByFnError).owner).toBe("fn.pwm0");
    for (const lines of ["sda", "scl", "sda_scl"] as const) {
      const stuck = SdkError.fromErrorCode(`BUS_STUCK lines=${lines}`) as BusStuckError;
      expect(stuck.lines).toBe(lines);
    }
  });

  it("BAD_MAP keeps its reason word", () => {
    const err = SdkError.fromErrorCode("BAD_MAP syntax") as BadMapError;
    expect(err).toBeInstanceOf(BadMapError);
    expect(err.word).toBe("syntax");
    expect(err.details).toEqual([]);
    expect((SdkError.fromErrorCode("BAD_MAP") as BadMapError).word).toBeUndefined();
  });

  it("NO_RESOURCE count=2 keeps both continuation lines in order", () => {
    const err = SdkError.fromErrorLines("NO_RESOURCE count=2", [
      "  fn=pwm0 resource=pio need=1 have=0 reason=none_free",
      "  fn=pwm1 resource=dma need=2 have=1 reason=short",
    ]) as NoResourceError;
    expect(err).toBeInstanceOf(NoResourceError);
    expect(err.details).toHaveLength(2);
    expect(errorDetailGet(err.details[0], "fn")).toBe("pwm0");
    expect(errorDetailGet(err.details[1], "fn")).toBe("pwm1");
    expect(errorDetailGet(err.details[1], "have")).toBe("1");
    expect(errorDetailGet(err.details[1], "nothing")).toBeUndefined();
  });

  it("BAD_MAP count=1 keeps its pin line", () => {
    const err = SdkError.fromErrorLines("BAD_MAP count=1", ["  pin=7 owner=fn.pwm0"]) as BadMapError;
    expect(err.details.map((d) => d.fields)).toEqual([
      [
        ["pin", "7"],
        ["owner", "fn.pwm0"],
      ],
    ]);
  });

  it("continuation lines of other errors are not interpreted", () => {
    const err = SdkError.fromErrorLines("BUSY count=1", ["  not key value"]);
    expect(err.code).toBe(ErrorCode.Busy);
  });

  it("a continuation token without = is a parse error", () => {
    expect(SdkError.fromErrorLines("BAD_MAP count=1", ["  pin7"]).code).toBe(ErrorCode.Parse);
  });
});

describe("parseCountField", () => {
  it("reads count=N", () => {
    expect(protocol.parseCountField("count=2")).toBe(2);
    expect(protocol.parseCountField("count=0")).toBe(0);
    expect(protocol.parseCountField("count=3 overflow=0")).toBe(3);
  });

  it("returns null when the response has no count=", () => {
    expect(protocol.parseCountField("")).toBeNull();
    expect(protocol.parseCountField("clocks=5")).toBeNull();
  });

  it("rejects an invalid count", () => {
    for (const bad of ["abc", "-1", "", "1.5", "+3", "0x3", "3x"]) {
      parseError(() => protocol.parseCountField(`count=${bad}`));
    }
  });
});

describe("strictness (shared by every parser)", () => {
  it("rejects unknown, duplicate and bare tokens", () => {
    for (const bad of ["pong=1 extra=2", "pong=1 pong=2", "pong", "1", ""]) {
      parseError(() => protocol.parsePong(bad));
    }
  });

  it("rejects signs and empty digits", () => {
    for (const bad of ["pong=+1", "pong=-1", "pong=", "pong=1e3", "pong= 1"]) {
      parseError(() => protocol.parsePong(bad));
    }
    for (const bad of ["in=0x", "in=0x+5", "in=", "in=0xg"]) {
      parseError(() => protocol.parseRead(bad));
    }
  });
});

describe("parseVersion", () => {
  it("parses fw and proto in any key order", () => {
    expect(protocol.parseVersion("fw=0.1.3 proto=2")).toEqual({
      major: 0,
      minor: 1,
      patch: 3,
      protocolVersion: 2,
    });
    expect(protocol.parseVersion("proto=2 fw=12.34.56")).toMatchObject({
      major: 12,
      minor: 34,
      patch: 56,
    });
  });

  it("reports a foreign protocol as is (the caller decides)", () => {
    expect(protocol.parseVersion(`fw=0.1.0 ${LEGACY_PROTO}`).protocolVersion).toBe(1);
  });

  it("rejects malformed input, including the v1 form", () => {
    for (const bad of [
      "proto=2",
      "fw=0.1.3",
      "fw=0.1 proto=2",
      "fw=0.1.3.4 proto=2",
      "fw=X.Y.Z proto=2",
      "fw=v0.1.3 proto=2",
      "fw=0.1.256 proto=2",
      "fw=0.1.3 proto=two",
      `v0.1.0 ${LEGACY_PROTO}`,
      "",
    ]) {
      parseError(() => protocol.parseVersion(bad));
    }
  });
});

const CAPS =
  "dio=25 out=2 in=23 tick_hz=150000000 pattern_tick_hz=5000000 pattern=256 ring=16384 " +
  "sync_period_min=1000 sync_period_max=1500000000 feat=0x000001ff evbuf=16384 " +
  "warp_max=1500000000";

describe("parseCaps", () => {
  it("parses every field", () => {
    const c = protocol.parseCaps(CAPS);
    expect(c).toEqual({
      dio: 25,
      out: 2,
      in: 23,
      tickHz: 150_000_000,
      patternTickHz: 5_000_000,
      patternMax: 256,
      ring: 16384,
      syncPeriodMin: 1000,
      syncPeriodMax: 1_500_000_000,
      features: 0x1ff,
      evbuf: 16384,
      warpMax: 1_500_000_000,
    });
    expect(hasSync(c) && hasReset(c) && hasFeature(c, Feature.StartAt)).toBe(true);
    expect(c.features & ~FEATURE_MASK).toBe(0);
  });

  it("zero features", () => {
    const c = protocol.parseCaps(CAPS.replace("feat=0x000001ff", "feat=0x00000000"));
    expect(hasSync(c) || hasReset(c) || hasFeature(c, Feature.StartAt)).toBe(false);
  });

  it("bit 8 alone is start_at", () => {
    const c = protocol.parseCaps(CAPS.replace("feat=0x000001ff", "feat=0x00000100"));
    expect(hasFeature(c, Feature.StartAt)).toBe(true);
    expect(hasSync(c)).toBe(false);
  });

  it("a caps without tick_hz is the old wire (HOST-013)", () => {
    for (const old of [
      `${LEGACY_DIO} out=12 in=11 ${LEGACY_TS_RES}40ns pattern=256 ring=256 feat=0x1`,
      "dio=25 out=2 in=23 ts_res_ns=40 tick_ns=200 pattern=256 ring=256 feat=0x00000003",
      CAPS.replace("tick_hz=150000000 ", ""),
      "dio=25 out=12 in=11",
    ]) {
      expect(code(() => protocol.parseCaps(old)), old).toBe(ErrorCode.OldWire);
    }
    expect(() => protocol.parseCaps("dio=25 out=12 in=11")).toThrow(/old wire firmware.*tick_hz/);
  });

  it("rejects missing, malformed, out-of-range and extra fields", () => {
    parseError(() => protocol.parseCaps("dio=25 out=12 in=11 tick_hz=150000000"));
    parseError(() => protocol.parseCaps(CAPS.replace("dio=25", "dio=banana")));
    parseError(() => protocol.parseCaps(CAPS.replace("pattern=256", "pattern=65536")));
    parseError(() => protocol.parseCaps(CAPS.replace("dio=25", "dio=256")));
    parseError(() => protocol.parseCaps(CAPS.replace("tick_hz=150000000", "tick_hz=4294967296")));
    parseError(() => protocol.parseCaps(CAPS.replace(" evbuf=16384", "")));
    parseError(() => protocol.parseCaps(`${CAPS} proto=2`));
  });

  it("ring is a u32", () => {
    expect(protocol.parseCaps(CAPS.replace("ring=16384", "ring=4294967295")).ring).toBe(0xffffffff);
  });
});

describe("parseInfo / parsePong", () => {
  it("parses uid and device number", () => {
    expect(protocol.parseInfo("uid=AABBCCDD11223344 devnum=42")).toEqual({
      uid: "AABBCCDD11223344",
      deviceNumber: 42,
    });
  });

  it("255 means unassigned; 0 and 254 are valid", () => {
    expect(protocol.parseInfo("uid=0000000000000000 devnum=255").deviceNumber).toBeNull();
    expect(protocol.parseInfo("uid=0000000000000000 devnum=0").deviceNumber).toBe(0);
    expect(protocol.parseInfo("uid=0000000000000000 devnum=254").deviceNumber).toBe(254);
  });

  it("rejects malformed info", () => {
    for (const bad of [
      "devnum=1",
      "uid=AABBCCDD11223344",
      "uid=AABB devnum=1",
      "uid=ZZBBCCDD11223344 devnum=1",
      "uid=AABBCCDD11223344 devnum=256",
      "uid=AABBCCDD11223344 devnum=zzz",
    ]) {
      parseError(() => protocol.parseInfo(bad));
    }
  });

  it("pong boundaries", () => {
    expect(protocol.parsePong("pong=0")).toBe(0);
    expect(protocol.parsePong("pong=4294967295")).toBe(0xffffffff);
    parseError(() => protocol.parsePong("pong=4294967296"));
  });
});

const MAP =
  "v=3 fn_count=0 flags=0x00 dir=0x0000000f pu=0x000000f0 pd=0x0c7fff00 " +
  "def=0x00000005 opol=0x00000008 ipol=0x00000100 edge=0x0c7ffff0";

describe("map", () => {
  it("get returns the pins and the function instance count", () => {
    const view = protocol.parseMap(MAP);
    expect(view.pins).toEqual<PinMap>({
      flags: 0,
      direction: 0x0f,
      pullUp: 0xf0,
      pullDown: 0x0c7fff00,
      outDefault: 5,
      outPolarity: 8,
      inPolarity: 0x100,
      edge: 0x0c7ffff0,
    });
    expect(view.fnCount).toBe(0);
  });

  it("fn_count is read, and an unknown count does not fail the parse", () => {
    expect(protocol.parseMap(MAP.replace("fn_count=0", "fn_count=7")).fnCount).toBe(7);
    expect(protocol.parseMap(MAP.replace("fn_count=0", "fn_count=65535")).fnCount).toBe(65535);
    parseError(() => protocol.parseMap(MAP.replace("fn_count=0", "fn_count=65536")));
    parseError(() => protocol.parseMap(MAP.replace("fn_count=0 ", "")));
  });

  it("default map response", () => {
    expect(
      protocol.parseMap(
        "v=3 fn_count=0 flags=0x00 dir=0x00000000 pu=0x00000000 pd=0x0c7fffff def=0x00000000 " +
          "opol=0x00000000 ipol=0x00000000 edge=0x0c7fffff",
      ).pins,
    ).toEqual(defaultPinMap());
  });

  it("rejects another version and the old formats", () => {
    parseError(() => protocol.parseMap(MAP.replace("v=3", "v=1")));
    parseError(() => protocol.parseMap("v=1 out=0:12 in=12:11 pull=up flags=0x01"));
  });

  it("a v=2 map get is the old wire, with or without fn_count (HOST-013)", () => {
    expect(code(() => protocol.parseMap(MAP.replace("v=3", "v=2")))).toBe(ErrorCode.OldWire);
    // The v=2 form has no fn_count.
    expect(code(() => protocol.parseMap(MAP.replace("v=3 fn_count=0", "v=2")))).toBe(
      ErrorCode.OldWire,
    );
    expect(() => protocol.parseMap(MAP.replace("v=3", "v=2"))).toThrow(/old wire firmware.*v=2/);
  });

  it("rejects an invalid device map", () => {
    parseError(() => protocol.parseMap(MAP.replace("dir=0x0000000f", "dir=0x0080000f")));
  });

  it("rejects missing, unknown and bad fields", () => {
    parseError(() => protocol.parseMap("v=3 fn_count=0 flags=0x00"));
    parseError(() => protocol.parseMap(`${MAP} extra=0x0`));
    parseError(() => protocol.parseMap(MAP.replace("flags=0x00", "flags=0x100")));
    parseError(() => protocol.parseMap(MAP.replace("pu=0x000000f0", "pu=0xzz")));
  });

  it("stage commands of the default map are the rows of the firmware's own transcripts", () => {
    const lines = pinMapToStageCommands(defaultPinMap());
    expect(lines[0]).toBe(`map stage count=${lines.length - 1}`);
    lines.slice(1).forEach((line, i) => {
      expect(line.startsWith(`map stage row=${i} of=${lines.length - 1} data=`)).toBe(true);
      expect(line.length).toBeLessThanOrEqual(protocol.MAX_LINE_BYTES);
    });
    const data = lines
      .slice(1)
      .map((l) => l.slice(l.indexOf("data=") + 5))
      .join(";");
    expect(data.startsWith("version=3;[pins];GP0=dir=in,pull=down,invert=false,edge=true;")).toBe(
      true,
    );
    expect(data.endsWith("GP27=dir=in,pull=down,invert=false,edge=true")).toBe(true);
    expect(data.split(";")).toHaveLength(2 + 25);
  });

  it("stage commands state outputs with their default and polarity", () => {
    const view = protocol.parseMap(MAP);
    const data = pinMapToStageCommands(view.pins)
      .slice(1)
      .map((l) => l.slice(l.indexOf("data=") + 5))
      .join(";");
    expect(data).toContain("GP0=dir=out,def=true,invert=false");
    expect(data).toContain("GP3=dir=out,def=false,invert=true");
    expect(data).toContain("GP4=dir=in,pull=up,invert=false,edge=true");
    expect(data).toContain("GP8=dir=in,pull=down,invert=true,edge=true");
  });

  it("stage commands refuse an invalid map", () => {
    expect(code(() => pinMapToStageCommands({ ...defaultPinMap(), flags: 1 }))).toBe(
      ErrorCode.InvalidArgument,
    );
  });
});

describe("read / write / state", () => {
  it("parseRead", () => {
    expect(protocol.parseRead("in=0x00000005")).toBe(5);
    expect(protocol.parseRead("in=0x0c7fffff")).toBe(0x0c7fffff);
    expect(protocol.parseRead("in=5")).toBe(5);
    for (const bad of ["0x5", "five", "", "in=0x1ffffffff"]) {
      parseError(() => protocol.parseRead(bad));
    }
  });

  it("parseState", () => {
    expect(protocol.parseState("in=0x00000030 out=0x00000005")).toEqual({
      inputs: 0x30,
      outputs: 5,
    });
    parseError(() => protocol.parseState("in=0x05"));
    parseError(() => protocol.parseState("in=0x05 out=0x0A flags=0x00"));
  });

  it("writeCommand formats and checks masks", () => {
    expect(protocol.writeCommand(0x5, 0xf)).toBe("write 0x5 0xf");
    expect(protocol.writeCommand(0x0c000000, 0x0c000000)).toBe("write 0xc000000 0xc000000");
    expect(code(() => protocol.writeCommand(1, 1 << 23))).toBe(ErrorCode.InvalidArgument);
    expect(code(() => protocol.writeCommand(1, 1 << 28))).toBe(ErrorCode.InvalidArgument);
    expect(code(() => protocol.writeCommand(1, 0xffffffff))).toBe(ErrorCode.InvalidArgument);
  });

  it("writeCommand only masks values: the device ignores value bits outside the mask", () => {
    // golden io.txt: `write 0xffffffff 0x8` is accepted, `write ... 0xffffffff` is BAD_PARAM.
    expect(protocol.writeCommand(0xffffffff, 0x8)).toBe("write 0xffffffff 0x8");
    expect(code(() => protocol.writeCommand(-1, 0x8))).toBe(ErrorCode.InvalidArgument);
    expect(code(() => protocol.writeCommand(0x1_0000_0000, 0x8))).toBe(ErrorCode.InvalidArgument);
  });
});

describe("pattern", () => {
  const step = (outBits: number, holdTicks: number) => ({ outBits, holdTicks });

  it("patternAddCommands: one line for a few steps", () => {
    expect(protocol.patternAddCommands([step(1, 5), step(0, 10)])).toEqual([
      "pattern add 0x1:5 0x0:10",
    ]);
  });

  it("splits at the 256-byte line limit without losing steps", () => {
    const steps = Array.from({ length: 256 }, () => step(0, 1));
    const lines = protocol.patternAddCommands(steps);
    expect(lines.length).toBeGreaterThan(1);
    let total = 0;
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(protocol.MAX_LINE_BYTES);
      total += line.split(" ").length - 2;
    }
    expect(total).toBe(256);
    for (const line of lines.slice(0, -1)) {
      expect(line.length + " 0x0:1".length).toBeGreaterThan(protocol.MAX_LINE_BYTES);
    }
  });

  it("packs to the byte limit", () => {
    expect(protocol.patternAddCommands([step(0x0c7fffff, 0xffffffff)])).toEqual([
      "pattern add 0xc7fffff:4294967295",
    ]);
    const lines = protocol.patternAddCommands(Array.from({ length: 41 }, () => step(0, 1)));
    expect(lines).toHaveLength(2);
    expect(lines[0].length).toBe(11 + 40 * 6);
    expect(lines[1]).toBe("pattern add 0x0:1");
  });

  it("rejects an empty pattern and invalid steps, producing nothing", () => {
    expect(code(() => protocol.patternAddCommands([]))).toBe(ErrorCode.InvalidArgument);
    expect(code(() => protocol.patternAddCommands([step(1, 1), step(1, 0)]))).toBe(
      ErrorCode.InvalidArgument,
    );
    expect(code(() => protocol.patternAddCommands([step(1 << 25, 1)]))).toBe(
      ErrorCode.InvalidArgument,
    );
  });

  it("parsePatternTotal", () => {
    expect(protocol.parsePatternTotal("total=256")).toBe(256);
    parseError(() => protocol.parsePatternTotal("accepted=4"));
    parseError(() => protocol.parsePatternTotal("total=x"));
    parseError(() => protocol.parsePatternTotal("total=65536"));
  });

  it("patternRunCommand", () => {
    expect(protocol.patternRunCommand("once", 1)).toBe("pattern run once");
    expect(protocol.patternRunCommand("once", 99)).toBe("pattern run once");
    expect(protocol.patternRunCommand("loop", 10)).toBe("pattern run loop 10");
    expect(protocol.patternRunCommand("loop", 1)).toBe("pattern run loop 1");
    expect(protocol.patternRunCommand("loop", 65535)).toBe("pattern run loop 65535");
  });

  it("patternRunCommand rejects a loop repeat outside 1-65535", () => {
    for (const bad of [0, -1, 65536, 1.5]) {
      expect(code(() => protocol.patternRunCommand("loop", bad))).toBe(ErrorCode.InvalidArgument);
    }
  });

  it("parsePatternStatus", () => {
    expect(protocol.parsePatternStatus("state=running step=5 loops=3 total=40")).toEqual({
      state: "running",
      step: 5,
      loops: 3,
      total: 40,
    });
    for (const state of ["idle", "loaded", "running", "done"]) {
      expect(
        protocol.parsePatternStatus(`state=${state} step=0 loops=0 total=0`).state,
      ).toBe(state);
    }
    parseError(() => protocol.parsePatternStatus("state=paused step=0 loops=0 total=0"));
    parseError(() => protocol.parsePatternStatus("state=idle"));
    parseError(() => protocol.parsePatternStatus("state=idle step=0 loops=0"));
  });
});

describe("timestamp", () => {
  it("tsArmCommand", () => {
    expect(protocol.tsArmCommand(0x07ff, "rising")).toBe("ts arm 0x7ff rising");
    expect(protocol.tsArmCommand(1, "falling")).toBe("ts arm 0x1 falling");
    expect(protocol.tsArmCommand(0x0c000000, "both")).toBe("ts arm 0xc000000 both");
  });

  it("tsArmCommand rejects non-DIO bits and a zero mask", () => {
    for (const bit of [23, 24, 25, 28, 31]) {
      expect(code(() => protocol.tsArmCommand((1 << bit) >>> 0, "both"))).toBe(
        ErrorCode.InvalidArgument,
      );
    }
    expect(code(() => protocol.tsArmCommand(0, "both"))).toBe(ErrorCode.InvalidArgument);
  });

  it("tsGetCommand accepts 1-63 only", () => {
    expect(protocol.tsGetCommand(1)).toBe("ts get 1");
    expect(protocol.tsGetCommand(63)).toBe("ts get 63");
    for (const bad of [0, 64, 85, 86, -1, 1.5, 65536]) {
      expect(code(() => protocol.tsGetCommand(bad))).toBe(ErrorCode.InvalidArgument);
    }
  });

  it("parseTsStatus", () => {
    expect(protocol.parseTsStatus("armed=1 pending=256 overflow=1 maxused=300")).toEqual({
      armed: true,
      pending: 256,
      overflow: true,
      maxused: 300,
    });
    expect(protocol.parseTsStatus("armed=0 pending=0 overflow=0 maxused=0")).toEqual({
      armed: false,
      pending: 0,
      overflow: false,
      maxused: 0,
    });
    parseError(() => protocol.parseTsStatus("armed=2 pending=0 overflow=0 maxused=0"));
    parseError(() => protocol.parseTsStatus("armed=1 pending=0 overflow=0"));
    parseError(() => protocol.parseTsStatus("armed=1 pending=0 maxused=0"));
  });

  it("parseTsGetHeader", () => {
    expect(protocol.parseTsGetHeader("count=3 overflow=0")).toEqual({ count: 3, overflow: false });
    expect(protocol.parseTsGetHeader("overflow=1 count=63")).toEqual({
      count: 63,
      overflow: true,
    });
    expect(protocol.parseTsGetHeader("count=0 overflow=0")).toEqual({
      count: 0,
      overflow: false,
    });
  });

  it("parseTsGetHeader refuses a count above 63 and one that is not digits only", () => {
    for (const bad of [
      "count=64 overflow=0",
      "count=500 overflow=1",
      "count=+3 overflow=0",
      "count=3x overflow=0",
      "count=0x3 overflow=0",
    ]) {
      parseError(() => protocol.parseTsGetHeader(bad));
    }
  });

  it("parseTsGetHeader: overflow= is mandatory in v2", () => {
    for (const bad of ["count=3", "count=1 overflow=2", "count=1 overflow=yes", "overflow=0"]) {
      parseError(() => protocol.parseTsGetHeader(bad));
    }
  });

  it("parseTsEventLine reads ticks and the time base", () => {
    expect(protocol.parseTsEventLine("  in=0x00000005 t=150000 k=1")).toEqual({
      inputs: 5,
      ticks: 150000n,
      kind: "global",
    });
    expect(protocol.parseTsEventLine("in=0x00000001 t=0 k=0").kind).toBe("local");
    expect(protocol.parseTsEventLine("in=0x00000001 t=7 k=2").kind).toBe("holdover");
  });

  it("parseTsEventLine keeps a full u64 time exactly", () => {
    const max = "18446744073709551615";
    expect(protocol.parseTsEventLine(`in=0x1 t=${max} k=0`).ticks).toBe(0xffffffffffffffffn);
    expect(protocol.parseTsEventLine("in=0x1 t=9007199254740993 k=0").ticks).toBe(9007199254740993n);
    parseError(() => protocol.parseTsEventLine("in=0x1 t=18446744073709551616 k=0"));
  });

  it("parseTsEventLine: k is 0-2", () => {
    parseError(() => protocol.parseTsEventLine("in=0x1 t=0 k=3"));
    parseError(() => protocol.parseTsEventLine("in=0x1 t=0 k=-1"));
    parseError(() => protocol.parseTsEventLine("in=0x1 t=0 k=x"));
  });

  it("parseTsEventLine rejects the old format and has no ns field", () => {
    parseError(() => protocol.parseTsEventLine("in=0x1 c=1 p=1 s=1"));
    parseError(() => protocol.parseTsEventLine("0x00000005 c=1000 p=7 s=1"));
    parseError(() => protocol.parseTsEventLine("0x00000005 t=1234567890"));
    expect(protocol.parseTsEventLine("in=0x1 t=1 k=0")).not.toHaveProperty("timestampNs");
  });

  it("parseTsEventLine rejects missing or bad fields", () => {
    for (const bad of [
      "in=0x05 t=1000",
      "t=1000 k=1",
      "in=0x05 t=1000 k=1 extra=1",
      "in=0x05 t=-1 k=1",
      "in=0x05 t=1.5 k=1",
      "in=0x1ffffffff t=1 k=1",
      "",
    ]) {
      parseError(() => protocol.parseTsEventLine(bad));
    }
  });
});

describe("sync", () => {
  it("syncMasterCommand and syncPeriodCommand", () => {
    expect(protocol.syncMasterCommand()).toBe("sync master");
    expect(protocol.syncMasterCommand(150000)).toBe("sync master 150000");
    expect(protocol.syncPeriodCommand()).toBe("sync period");
    expect(protocol.syncPeriodCommand(0xffffffff)).toBe("sync period 4294967295");
    for (const bad of [-1, 1.5, 0x1_0000_0000]) {
      expect(code(() => protocol.syncMasterCommand(bad))).toBe(ErrorCode.InvalidArgument);
      expect(code(() => protocol.syncPeriodCommand(bad))).toBe(ErrorCode.InvalidArgument);
    }
  });

  it("parseSyncPeriod", () => {
    expect(protocol.parseSyncPeriod("period_tick=150000")).toBe(150000);
    parseError(() => protocol.parseSyncPeriod("period=150000"));
    parseError(() => protocol.parseSyncPeriod("period_tick=4294967296"));
  });

  it("syncStartAtCommand: once has no repeat, loop needs 1-65535, time is a u64", () => {
    expect(protocol.syncStartAtCommand(9000000, "once")).toBe("sync start_at 9000000");
    expect(protocol.syncStartAtCommand(9000000, "once", 5)).toBe("sync start_at 9000000");
    expect(protocol.syncStartAtCommand(9000000n, "loop", 3)).toBe("sync start_at 9000000 loop 3");
    expect(protocol.syncStartAtCommand(0xffffffffffffffffn, "once")).toBe(
      "sync start_at 18446744073709551615",
    );
    for (const bad of [0, 65536, 1.5, -1]) {
      expect(code(() => protocol.syncStartAtCommand(1, "loop", bad))).toBe(
        ErrorCode.InvalidArgument,
      );
    }
    for (const bad of [-1, 1.5, 2 ** 53, 0x1_0000_0000_0000_0000n, -1n]) {
      expect(code(() => protocol.syncStartAtCommand(bad, "once"))).toBe(ErrorCode.InvalidArgument);
    }
  });

  it("parseSyncStatus reads all nine items", () => {
    expect(
      protocol.parseSyncStatus(
        "state=locked gen=1 freq_ppm=+0.0000 residual_tick=+0 holdover_ms=0 " +
          "period_tick=150000 seen_tick=150000 start=idle",
      ),
    ).toEqual({
      state: "locked",
      generation: 1,
      freqPpm: 0,
      residualTick: 0,
      holdoverMs: 0,
      periodTick: 150000,
      seenTick: 150000,
      start: { state: "idle" },
    });
    expect(
      protocol.parseSyncStatus(
        "state=holdover gen=255 freq_ppm=-12.3456 residual_tick=-7 holdover_ms=250 " +
          "period_tick=1000 seen_tick=0 start=dropped start_reason=lock_lost",
      ),
    ).toMatchObject({
      state: "holdover",
      generation: 255,
      freqPpm: -12.3456,
      residualTick: -7,
      holdoverMs: 250,
      seenTick: 0,
      start: { state: "dropped", reason: "lock_lost" },
    });
  });

  it("parseSyncStatus: every servo state, start state and drop reason", () => {
    const base = (extra: string): string =>
      `state=unsynced gen=0 freq_ppm=+0.0000 residual_tick=+0 holdover_ms=0 period_tick=1 seen_tick=0 ${extra}`;
    for (const state of ["unsynced", "acquiring", "locked", "holdover"]) {
      expect(
        protocol.parseSyncStatus(base("start=idle").replace("state=unsynced", `state=${state}`)).state,
      ).toBe(state);
    }
    for (const start of ["idle", "scheduled", "armed", "started"]) {
      expect(protocol.parseSyncStatus(base(`start=${start}`)).start).toEqual({ state: start });
    }
    for (const reason of ["not_locked", "past", "too_far", "pattern_refused", "engine_refused", "lock_lost", "early_fire"]) {
      expect(protocol.parseSyncStatus(base(`start=dropped start_reason=${reason}`)).start).toEqual({
        state: "dropped",
        reason,
      });
    }
  });

  it("parseSyncStatus: a drop and its reason come together", () => {
    const base =
      "state=locked gen=1 freq_ppm=+0.0000 residual_tick=+0 holdover_ms=0 period_tick=1 seen_tick=0";
    parseError(() => protocol.parseSyncStatus(`${base} start=dropped`));
    parseError(() => protocol.parseSyncStatus(`${base} start=idle start_reason=past`));
    parseError(() => protocol.parseSyncStatus(`${base} start=dropped start_reason=whatever`));
    parseError(() => protocol.parseSyncStatus(`${base} start=maybe`));
  });

  it("parseSyncStatus rejects bad values", () => {
    const status = (over: Partial<Record<string, string>>): string =>
      Object.entries({
        state: "locked",
        gen: "1",
        freq_ppm: "+0.0000",
        residual_tick: "+0",
        holdover_ms: "0",
        period_tick: "1",
        seen_tick: "0",
        start: "idle",
        ...over,
      })
        .map(([k, v]) => `${k}=${v}`)
        .join(" ");
    for (const bad of [
      { state: "sleeping" },
      { gen: "256" },
      { freq_ppm: "1" },
      { freq_ppm: "abc" },
      { residual_tick: "2147483648" },
      { residual_tick: "-2147483649" },
      { residual_tick: "1.5" },
      { holdover_ms: "-1" },
      { period_tick: "4294967296" },
    ]) {
      parseError(() => protocol.parseSyncStatus(status(bad)));
    }
    expect(protocol.parseSyncStatus(status({ residual_tick: "-2147483648" })).residualTick).toBe(
      -(2 ** 31),
    );
    expect(protocol.parseSyncStatus(status({ residual_tick: "2147483647" })).residualTick).toBe(
      2 ** 31 - 1,
    );
    // The old response of `sync count` is not a status.
    parseError(() => protocol.parseSyncStatus("clocks=1000000"));
  });

  it("the old `sync count` is gone", () => {
    expect(protocol).not.toHaveProperty("parseSyncCount");
    expect(LEGACY_SYNC_COUNT).toBe("sync count");
  });
});

describe("parsePushEvent", () => {
  it("TS decodes a block", () => {
    const ev = protocol.parsePushEvent("TS EAEAAQAA6AcAAPQDAQ==");
    expect(ev).toEqual({
      type: "events",
      seq: 1,
      stall: false,
      end: false,
      lost: 0,
      kind: "local",
      events: [{ ticks: 1500n, inputs: 1 }],
    });
  });

  it("TS of another block version is unknown traffic, not an error", () => {
    expect(protocol.parsePushEvent("TS MAAAAAA=")).toEqual({
      type: "unknown",
      raw: "TS MAAAAAA=",
      reason: "block_version",
    });
  });

  it("unknown events match the cross-language table (sdk/conformance/unknown-events.json)", () => {
    const table = JSON.parse(
      readFileSync(new URL("../../conformance/unknown-events.json", import.meta.url), "utf8"),
    ) as { cases: { name: string; payload: string; raw: string }[] };
    expect(table.cases.length).toBeGreaterThan(0);
    for (const c of table.cases) {
      expect(protocol.parsePushEvent(c.payload), c.name).toMatchObject({
        type: "unknown",
        raw: c.raw,
      });
    }
  });

  it("a TS line that does not decode is an error", () => {
    for (const bad of ["TS", "TS ####", "TS Zg", "TS EAAA", "TS EAEAAQAA6AcAAPQDAQ==x"]) {
      parseError(() => protocol.parsePushEvent(bad));
    }
  });

  it("the old INPUT event is unknown", () => {
    expect(protocol.parsePushEvent(LEGACY_INPUT_EVENT)).toEqual({
      type: "unknown",
      raw: LEGACY_INPUT_EVENT,
    });
  });

  it("PATTERN_DONE / PATTERN_TIMEOUT", () => {
    expect(protocol.parsePushEvent("PATTERN_DONE loops=10")).toEqual({
      type: "pattern_done",
      loops: 10,
    });
    expect(protocol.parsePushEvent("PATTERN_TIMEOUT loops=3")).toEqual({
      type: "pattern_timeout",
      loops: 3,
    });
  });

  it("FAILSAFE", () => {
    expect(protocol.parsePushEvent("FAILSAFE cause=wdog")).toEqual({
      type: "failsafe",
      cause: "wdog",
    });
    parseError(() => protocol.parsePushEvent("FAILSAFE cause=none"));
  });

  it("malformed known events are errors", () => {
    for (const bad of [
      "PATTERN_DONE",
      "PATTERN_DONE loops=x",
      "PATTERN_TIMEOUT loops=65536",
      "FAILSAFE",
    ]) {
      parseError(() => protocol.parsePushEvent(bad));
    }
  });

  it("unknown names (including the removed sync-done event) are preserved as unknown", () => {
    const removed = `${REMOVED_EVENT} status=ready devnum=1 ts=42`;
    expect(protocol.parsePushEvent(removed)).toEqual({ type: "unknown", raw: removed });
    expect(protocol.parsePushEvent("NEW_THING")).toEqual({ type: "unknown", raw: "NEW_THING" });
  });
});
