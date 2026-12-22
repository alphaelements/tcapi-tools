/**
 * Function instances: the `caps fn` / `map usage` / `map stage` family, the
 * commands of the instances without a bus (pwm, servo, clk, shift), their
 * answers and events, and the typed `fn=` data of `BAD_PARAM` / `BUSY`.
 * Mirrors the unit tests of `sdk/rust/src/instance.rs` and `error.rs`.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Connection } from "../src/connection.js";
import {
  BadParamError,
  BusyError,
  ErrorCode,
  NoResourceError,
  SdkError,
} from "../src/errors.js";
import { decimalText } from "../src/fields.js";
import {
  KNOWN_FN_KINDS,
  checkFnId,
  clkSetCommand,
  clkStartCommand,
  fnCapsLimit,
  fnCapsLimitNumber,
  fnIdList,
  fnKindIsKnown,
  fnInstancePin,
  fnKindName,
  hexWord,
  mapStageLines,
  parseClkSet,
  parseFnCapsPage,
  parseFnCapsRow,
  parseFnInstancePage,
  parseFnInstanceRow,
  parseHexWord,
  parseMapCommit,
  parseMapUsage,
  parsePwmSet,
  parseServoSet,
  parseShiftChange,
  parseShiftConfig,
  parseShiftRead,
  parseShiftValue,
  pwmSetCommand,
  servoMoveCommand,
  servoSetCommand,
  shiftCfgCommand,
  shiftSetCommand,
  shiftStartCommand,
} from "../src/instance.js";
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

describe("function ids", () => {
  it("are checked before anything is sent", () => {
    expect(checkFnId("led0")).toBe("led0");
    for (const bad of ["", "a b", "a,b", "a=b", "a;b", "thirteen_char"]) invalid(() => checkFnId(bad));
    expect(fnIdList(["a", "b"])).toBe("a,b");
    invalid(() => fnIdList([]));
    invalid(() => fnIdList(["a", ""]));
  });

  it("hex words round trip with odd digit counts", () => {
    expect(hexWord("v", Uint8Array.of(0x0a, 0xbc))).toBe("0x0ABC");
    expect(parseHexWord("v", "0xABC")).toEqual(Uint8Array.of(0x0a, 0xbc));
    expect(parseHexWord("v", "0x1")).toEqual(Uint8Array.of(1));
    for (const bad of ["ABC", "0x", "0xZZ", "0x-1"]) parseError(() => parseHexWord("v", bad));
    invalid(() => hexWord("v", new Uint8Array(0)));
  });

  it("decimals never use an exponent", () => {
    expect(decimalText("x", 50)).toBe("50");
    expect(decimalText("x", 0.5)).toBe("0.5");
    expect(decimalText("x", 1e-7)).toBe("0.0000001");
    expect(decimalText("x", 1.5e-7)).toBe("0.00000015");
    expect(decimalText("x", 1e21)).toBe("1000000000000000000000");
    expect(decimalText("x", -2.5e21)).toBe("-2500000000000000000000");
    invalid(() => decimalText("x", Number.NaN));
    invalid(() => decimalText("x", Number.POSITIVE_INFINITY));
  });
});

describe("caps fn", () => {
  const SPI =
    "kind=spi ver=1 signals=sck,mosi,miso,cs0 pins=0x0f safety=stop_low time=none freq_hz_min=1000 cs_max=3";

  it("a row has the typed keys and keeps the kind-specific limits in wire order", () => {
    const row = parseFnCapsRow(`  ${SPI}`);
    expect(row.kind).toBe("spi");
    expect(row.version).toBe(1);
    expect(row.signals).toEqual(["sck", "mosi", "miso", "cs0"]);
    expect(row.pins).toBe(0x0f);
    expect(row.safety).toBe("stop_low");
    expect(row.time).toBe("none");
    expect(row.tickNs).toBeNull();
    expect(row.shareGroup).toBeNull();
    expect(row.limits).toEqual([
      ["freq_hz_min", "1000"],
      ["cs_max", "3"],
    ]);
    expect(fnCapsLimit(row, "cs_max")).toBe("3");
    expect(fnCapsLimitNumber(row, "freq_hz_min")).toBe(1000);
    expect(fnCapsLimit(row, "nope")).toBeUndefined();
  });

  it("the ten kinds are known, any other is kept with its name", () => {
    expect(KNOWN_FN_KINDS).toHaveLength(10);
    const row = parseFnCapsRow(
      "kind=x_unknown ver=2 signals=a pins=1 safety=weird time=pio tick_ns=20 share_group=g0 foo=bar",
    );
    expect(row.kind).toEqual({ unknown: "x_unknown" });
    expect(fnKindIsKnown(row.kind)).toBe(false);
    expect(fnKindName(row.kind)).toBe("x_unknown");
    expect(row.safety).toEqual({ other: "weird" });
    expect(row.time).toBe("pio");
    expect([row.tickNs, row.shareGroup]).toEqual([20, "g0"]);
    for (const kind of KNOWN_FN_KINDS) {
      expect(fnKindIsKnown(parseFnCapsRow(SPI.replace("kind=spi", `kind=${kind}`)).kind)).toBe(true);
    }
    expect(parseFnCapsRow(SPI.replace("safety=stop_low", "safety=n/a")).safety).toBe("not_applicable");
  });

  it("a row without a mandatory key, with a duplicate or a bad token is refused", () => {
    for (const bad of [
      "ver=1 signals=a pins=1 safety=stop_low time=none",
      "kind=spi signals=a pins=1 safety=stop_low time=none",
      "kind=spi ver=1 pins=1 safety=stop_low time=none",
      "kind=spi ver=1 signals=a safety=stop_low time=none",
      "kind=spi ver=1 signals=a pins=1 time=none",
      "kind=spi ver=1 signals=a pins=1 safety=stop_low",
      `${SPI} cs_max=4`,
      `${SPI} kind=i2c`,
      `${SPI} stray`,
      "kind=spi ver=x signals=a pins=1 safety=stop_low time=none",
    ]) {
      parseError(() => parseFnCapsRow(bad));
    }
  });

  it("a page announces its rows and the next index", () => {
    const page = parseFnCapsPage("count=1 next=1", [SPI]);
    expect(page.rows).toHaveLength(1);
    expect(page.next).toBe(1);
    expect(parseFnCapsPage("count=0", []).next).toBeNull();
    parseError(() => parseFnCapsPage("count=2", [SPI]));
    parseError(() => parseFnCapsPage("count=1 next=x", [SPI]));
  });
});

describe("map fn", () => {
  it("a row gives id, kind, signal pins in map order and running", () => {
    const row = parseFnInstanceRow("  fn=u0 kind=uart tx=GP9 rx=GP10 running=0");
    expect(row).toEqual({
      id: "u0",
      kind: "uart",
      signals: [
        { signal: "tx", pin: 9 },
        { signal: "rx", pin: 10 },
      ],
      running: false,
    });
    const servo = parseFnInstanceRow("  fn=servo0 kind=servo out=GP8 running=1");
    expect(servo.running).toBe(true);
    expect(fnInstancePin(servo, "out")).toBe(8);
    expect(fnInstancePin(servo, "tx")).toBeUndefined();
  });

  it("the stored settings are read, and a key that is not on the row stays absent", () => {
    const none = parseFnInstanceRow("  fn=u0 kind=uart tx=GP9 rx=GP10 running=0");
    expect(Object.keys(none).sort()).toEqual(["id", "kind", "running", "signals"]);
    const pwm = parseFnInstanceRow("  fn=pwm0 kind=pwm out=GP7 running=1 autostart=1 period_ns=1000");
    expect([pwm.autostart, pwm.periodNs, pwm.buf]).toEqual([true, 1000, undefined]);
    const spi = parseFnInstanceRow("  fn=spi0 kind=spi sck=GP2 mosi=GP3 running=0 autostart=0 buf=4");
    expect([spi.autostart, spi.periodNs, spi.buf]).toEqual([false, undefined, 4]);
    const uart = parseFnInstanceRow("  fn=u1 kind=uart tx=GP12 rx=GP13 running=0 buf=0");
    expect([uart.autostart, uart.periodNs, uart.buf]).toEqual([undefined, undefined, 0]);
    const all = parseFnInstanceRow(
      "  fn=sh0 kind=shift_in_per clk=GP2 running=0 autostart=1 period_ns=4294967295 buf=16",
    );
    expect([all.autostart, all.periodNs, all.buf]).toEqual([true, 4294967295, 16]);
  });

  it("a repeated signal is kept once per pin (a spi with several chip selects)", () => {
    const row = parseFnInstanceRow("  fn=s0 kind=spi sck=GP2 mosi=GP3 cs=GP5 cs=GP6 running=0");
    expect(row.signals.filter((s) => s.signal === "cs").map((s) => s.pin)).toEqual([5, 6]);
    expect(fnInstancePin(row, "cs")).toBe(5);
  });

  it("a kind this SDK does not know is kept", () => {
    const row = parseFnInstanceRow("fn=x0 kind=x_unknown out=GP1 sense=GP2 running=0");
    expect(row.kind).toEqual({ unknown: "x_unknown" });
    expect(row.signals).toHaveLength(2);
  });

  it("a malformed row is refused", () => {
    for (const bad of [
      "",
      "fn=u0 kind=uart tx=GP9",
      "fn=u0 kind=uart tx=GP9 running=2",
      "fn=u0 kind=uart tx=GP9 running=",
      "fn=u0 kind=uart tx=9 running=0",
      "fn=u0 kind=uart tx=GP09 running=0",
      "fn=u0 kind=uart tx=GP32 running=0",
      "fn=u0 kind=uart tx=GP9 running=0 running=1",
      "kind=uart fn=u0 tx=GP9 running=0",
      "fn=u0 tx=GP9 running=0",
      "fn=u0 kind=uart tx=GP9 bare running=0",
      "fn=u0 kind=uart tx=GP9 running=0 extra=GP1",
      "fn=u0 kind=uart tx=GP9 running=0 autostart=2",
      "fn=u0 kind=uart tx=GP9 running=0 autostart=",
      "fn=u0 kind=uart tx=GP9 running=0 period_ns=-1",
      "fn=u0 kind=uart tx=GP9 running=0 period_ns=1x",
      "fn=u0 kind=uart tx=GP9 running=0 period_ns=4294967296",
      "fn=u0 kind=uart tx=GP9 running=0 buf=1 buf=2",
      "fn=u0 kind=uart tx=GP9 running=0 buf=1 tx=GP2",
      "fn= kind=uart tx=GP9 running=0",
    ]) {
      parseError(() => parseFnInstanceRow(bad));
    }
  });

  it("a page announces its rows and the next index", () => {
    const row = "  fn=servo0 kind=servo out=GP8 running=1";
    const page = parseFnInstancePage("count=1 next=3", [row]);
    expect([page.rows.length, page.next]).toEqual([1, 3]);
    expect(parseFnInstancePage("count=1", [row]).next).toBeNull();
    expect(parseFnInstancePage("count=0", []).rows).toEqual([]);
    for (const [header, lines] of [
      ["count=2", [row]],
      ["count=0", [row]],
      ["count=1 next=x", [row]],
      ["next=3", [row]],
    ] as const) {
      parseError(() => parseFnInstancePage(header, lines));
    }
  });
});

describe("map usage and commit", () => {
  it("rows of `map usage`", () => {
    const rows = parseMapUsage("count=2", [
      "  kind=spi left=1 buf_used=0 buf_total=16",
      "  kind=x_new left=0 buf_used=2 buf_total=16",
    ]);
    expect(rows[0]).toEqual({ kind: "spi", left: 1, bufUsed: 0, bufTotal: 16 });
    expect(rows[1].kind).toEqual({ unknown: "x_new" });
    parseError(() => parseMapUsage("count=1", []));
    parseError(() => parseMapUsage("count=1", ["kind=spi left=1 buf_used=0"]));
  });

  it("rows of `map commit` name each change", () => {
    const rows = parseMapCommit("count=4", [
      "  fn=a state=added",
      "  fn=b state=changed",
      "  fn=c state=unchanged",
      "  fn=d state=removed",
    ]);
    expect(rows.map((r) => r.change)).toEqual(["added", "changed", "unchanged", "removed"]);
    parseError(() => parseMapCommit("count=1", ["fn=a state=gone"]));
  });

  it("a draft is packed into rows of at most 200 bytes and never split", () => {
    const lines = mapStageLines("version=3;[pins];GP0=dir=out;;[fn.p];kind=pwm;pin=GP7;;;");
    expect(lines).toEqual([
      "map stage count=1",
      "map stage row=0 of=1 data=version=3;[pins];GP0=dir=out;;[fn.p];kind=pwm;pin=GP7",
    ]);
    const many = Array.from({ length: 40 }, (_, i) => `GP${i}=dir=out,def=false,invert=false`).join("\n");
    const rows = mapStageLines(many);
    expect(rows.length).toBeGreaterThan(2);
    expect(rows[0]).toBe(`map stage count=${rows.length - 1}`);
    for (const row of rows.slice(1)) expect(row.length).toBeLessThanOrEqual(256);
    invalid(() => mapStageLines(""));
    invalid(() => mapStageLines(";;"));
    invalid(() => mapStageLines("a".repeat(201)));
    invalid(() => mapStageLines("a\u0001b"));
  });
});

describe("pwm, servo and clk", () => {
  it("pwm set writes only the keys given and wants at least one", () => {
    expect(pwmSetCommand("led0", { freqHz: 1000, level: { dutyPct: 50 } })).toBe(
      "pwm set led0 freq_hz=1000 duty_pct=50",
    );
    expect(pwmSetCommand("led0", { level: { pulseUs: 1.5 } })).toBe("pwm set led0 pulse_us=1.5");
    invalid(() => pwmSetCommand("led0", {}));
    invalid(() => pwmSetCommand("led0", { freqHz: -1 }));
    invalid(() => pwmSetCommand("led0", { freqHz: 1.5 }));
    invalid(() => pwmSetCommand("bad id", { freqHz: 1 }));
  });

  it("the answers of set commands are strict", () => {
    const r = parsePwmSet(
      "requested=50 actual=49.9 error=-0.1 steps=1000 step_ns=1000 freq_hz=1000.5",
    );
    expect([r.requested, r.actual, r.error, r.steps, r.stepNs, r.freqHz]).toEqual([
      50, 49.9, -0.1, 1000, 1000, 1000.5,
    ]);
    parseError(() => parsePwmSet("requested=50 actual=49.9"));
    parseError(() => parsePwmSet("requested=1e3 actual=1 error=0 steps=1 step_ns=1 freq_hz=1"));
    expect(parseServoSet("requested=90 actual=90 error=0").pulseUs).toBeNull();
    expect(parseServoSet("requested=90 actual=90 error=0 pulse_us=1500").pulseUs).toBe(1500);
    expect(parseClkSet("requested=1000 actual=1000 error_ppm=-3.5 jitter_cycles=0").errorPpm).toBe(-3.5);
  });

  it("servo and clk commands carry the exclusive keys they were given", () => {
    expect(servoSetCommand("s0", { angleDeg: 90 })).toBe("servo set s0 angle_deg=90");
    expect(servoMoveCommand("s0", { pulseUs: 1500 }, { usPerS: 100 })).toBe(
      "servo move s0 pulse_us=1500 speed_us_per_s=100",
    );
    expect(servoMoveCommand("s0", { angleDeg: 10 }, { degPerS: 5.5 })).toBe(
      "servo move s0 angle_deg=10 speed_deg_per_s=5.5",
    );
    expect(clkSetCommand("c0", { freqHz: 1000.5, mode: "fractional" })).toBe(
      "clk set c0 freq_hz=1000.5 mode=fractional",
    );
    invalid(() => clkSetCommand("c0", {}));
    invalid(() => clkSetCommand("c0", { mode: "bogus" as never }));
    expect(clkStartCommand(["c0", "c1"], { pulses: 5, phaseDeg: [0, 90] })).toBe(
      "clk start c0,c1 pulses=5 phase_deg=0,90",
    );
    expect(clkStartCommand(["c0"], {})).toBe("clk start c0");
  });
});

describe("shift registers", () => {
  it("shift cfg writes the keys given and reads the full answer", () => {
    expect(shiftCfgCommand("k0", { bits: 16, bitOrder: "lsb_first", preload: true, latchMode: "none" })).toBe(
      "shift cfg k0 bits=16 bit_order=lsb_first preload=true latch_mode=none",
    );
    expect(shiftCfgCommand("k0", {})).toBe("shift cfg k0");
    invalid(() => shiftCfgCommand("k0", { clkIdle: "mid" as never }));
    const cfg = parseShiftConfig(
      "bits=16 bit_order=msb_first clk_idle=low sample_edge=rising clk_freq_hz=1000000 actual_hz=1000000 preload=false latch_polarity=active_low latch_width_cycles=4 latch_to_clock_cycles=2",
    );
    expect(cfg.bits).toBe(16);
    expect([cfg.latchMode, cfg.oePolarity, cfg.clearPolarity]).toEqual([null, null, null]);
    const out = parseShiftConfig(
      "bits=8 bit_order=msb_first clk_idle=low sample_edge=rising clk_freq_hz=1 actual_hz=1 preload=true latch_polarity=active_high latch_width_cycles=4 latch_to_clock_cycles=2 latch_mode=pulse_after oe_polarity=active_low clear_polarity=active_high",
    );
    expect([out.latchMode, out.oePolarity, out.clearPolarity]).toEqual([
      "pulse_after",
      "active_low",
      "active_high",
    ]);
  });

  it("shift set matches the cross-language table (sdk/conformance/shift-set.json)", () => {
    const table = JSON.parse(
      readFileSync(new URL("../../conformance/shift-set.json", import.meta.url), "utf8"),
    ) as { cases: { name: string; bits: number | null; value: string; command: string }[] };
    expect(table.cases.length).toBeGreaterThan(0);
    for (const c of table.cases) {
      const value = Uint8Array.from(c.value.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
      expect(shiftSetCommand("sh0", c.bits ?? undefined, value), c.name).toBe(c.command);
    }
  });

  it("values, starts, reads and change events", () => {
    expect(shiftSetCommand("k0", 12, Uint8Array.of(0x0a, 0xbc))).toBe("shift set k0 bits=12 value=0xABC");
    expect(shiftStartCommand("k0", { periodUs: 1000, notifyOnChange: false, stableReads: 3 })).toBe(
      "shift start k0 period_us=1000 notify_on_change=false stable_reads=3",
    );
    const v = parseShiftValue("bits=12 value=0xabc source=shadow");
    expect([v.bits, v.shadow, Array.from(v.value)]).toEqual([12, true, [0x0a, 0xbc]]);
    parseError(() => parseShiftValue("bits=12 value=0xabc source=pins"));
    const read = parseShiftRead("count=1 overflow=2 fault=hw", ["  bits=8 value=0x5a t=100 k=7"]);
    expect([read.overflow, read.faultHw, read.samples[0].ticks, read.samples[0].period]).toEqual([2, true, 100n, 7n]);
    parseError(() => parseShiftRead("count=2 overflow=0", ["bits=8 value=0x5a t=1 k=1"]));
    const change = parseShiftChange("fn=k0 value=0x0a changed=0xff t=12345678901234567890");
    expect([change.function, change.ticks]).toEqual(["k0", 12345678901234567890n]);
  });
});

describe("typed fn= data of BAD_PARAM and BUSY", () => {
  it("BAD_PARAM keeps the instance it names", () => {
    const named = SdkError.fromErrorCode("BAD_PARAM fn=pwm9");
    expect(named).toBeInstanceOf(BadParamError);
    expect((named as BadParamError).function).toBe("pwm9");
    expect(named.message).toBe("device error: BAD_PARAM (invalid parameter) fn=pwm9");
    expect((SdkError.fromErrorCode("BAD_PARAM") as BadParamError).function).toBeUndefined();
    expect(SdkError.fromErrorCode("BAD_PARAM").code).toBe(ErrorCode.BadParam);
  });

  it("BUSY keeps the instance and the free room", () => {
    const busy = SdkError.fromErrorCode("BUSY fn=pwm0 free=12") as BusyError;
    expect(busy).toBeInstanceOf(BusyError);
    expect([busy.function, busy.free]).toEqual(["pwm0", 12]);
    expect(busy.message).toBe("device error: BUSY (device is busy) fn=pwm0 free=12");
    const plain = SdkError.fromErrorCode("BUSY") as BusyError;
    expect([plain.function, plain.free, plain.code]).toEqual([undefined, undefined, ErrorCode.Busy]);
    expect(SdkError.fromErrorCode("BUSY free=x").code).toBe(ErrorCode.Parse);
  });

  it("NO_RESOURCE still takes its continuation lines", () => {
    const err = SdkError.fromErrorLines("NO_RESOURCE count=1", ["  fn=a resource=pio need=1 have=0 reason=x"]);
    expect(err).toBeInstanceOf(NoResourceError);
    expect((err as NoResourceError).details).toHaveLength(1);
  });
});

describe("Connection: caps fn paging and the map draft sequence", () => {
  async function rig(answer: (cmd: string) => string[]): Promise<{ conn: Connection; port: FakePort }> {
    const port = new FakePort();
    port.onCommand = (cmd) => port.feed(...(cmd === "version" ? ["OK fw=0.1.3 proto=2"] : answer(cmd)));
    const conn = await Connection.fromPort(port);
    conn.setTimeout(500);
    return { conn, port };
  }

  const row = (kind: string): string =>
    `  kind=${kind} ver=1 signals=a pins=1 safety=stop_low time=none`;

  it("capsFn follows next= to the last page and keeps an unknown kind", async () => {
    const { conn, port } = await rig((cmd) => {
      if (cmd === "caps fn") return ["OK count=2 next=2", row("spi"), row("i2c")];
      if (cmd === "caps fn 2") return ["OK count=1", row("x_unknown")];
      return ["ERR UNKNOWN_CMD"];
    });
    const rows = await conn.capsFn();
    expect(rows.map((r) => r.kind)).toEqual(["spi", "i2c", { unknown: "x_unknown" }]);
    expect(port.written.slice(1)).toEqual(["caps fn", "caps fn 2"]);
    await conn.close();
  });

  it("a page that does not move forward is a parse error, not a loop", async () => {
    const { conn } = await rig(() => ["OK count=1 next=0", row("spi")]);
    await expect(conn.capsFnPage()).rejects.toMatchObject({ code: ErrorCode.Parse });
    const second = await rig(() => ["OK count=1 next=3", row("spi")]);
    await expect(second.conn.capsFnPage(3)).rejects.toMatchObject({ code: ErrorCode.Parse });
    await conn.close();
    await second.conn.close();
  });

  it("a device that pages without end is refused after a bound", async () => {
    let from = 0;
    const { conn } = await rig(() => ["OK count=1 next=" + ++from, row("spi")]);
    await expect(conn.capsFn()).rejects.toMatchObject({ code: ErrorCode.Parse });
    await conn.close();
  });

  it("mapFn follows next= and types every row", async () => {
    const fnRow = (id: string): string => `  fn=${id} kind=pwm out=GP7 running=0`;
    const { conn, port } = await rig((cmd) => {
      if (cmd === "map fn") return ["OK count=1 next=1", fnRow("a")];
      if (cmd === "map fn 1") return ["OK count=1 next=2", fnRow("b")];
      if (cmd === "map fn 2") return ["OK count=1", fnRow("c")];
      return ["ERR UNKNOWN_CMD"];
    });
    const rows = await conn.mapFn();
    expect(rows.map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(rows[0].signals).toEqual([{ signal: "out", pin: 7 }]);
    expect(port.written.slice(1)).toEqual(["map fn", "map fn 1", "map fn 2"]);
    await conn.close();
  });

  it("mapFn of a map without instances is an empty list", async () => {
    const { conn } = await rig(() => ["OK count=0"]);
    expect(await conn.mapFn()).toEqual([]);
    await conn.close();
  });

  it("mapFnPage past the last instance is a bad param", async () => {
    const { conn } = await rig(() => ["ERR BAD_PARAM"]);
    await expect(conn.mapFnPage(3)).rejects.toBeInstanceOf(BadParamError);
    await expect(conn.mapFnPage(-1)).rejects.toMatchObject({ code: ErrorCode.InvalidArgument });
    await conn.close();
  });

  it("map fn pages that do not move forward are a parse error, not a loop", async () => {
    const fnRow = "  fn=a kind=pwm out=GP7 running=0";
    const first = await rig(() => ["OK count=1 next=0", fnRow]);
    await expect(first.conn.mapFnPage()).rejects.toMatchObject({ code: ErrorCode.Parse });
    const second = await rig(() => ["OK count=1 next=3", fnRow]);
    await expect(second.conn.mapFnPage(3)).rejects.toMatchObject({ code: ErrorCode.Parse });
    let from = 0;
    const endless = await rig(() => ["OK count=1 next=" + ++from, fnRow]);
    await expect(endless.conn.mapFn()).rejects.toMatchObject({ code: ErrorCode.Parse });
    for (const r of [first, second, endless]) await r.conn.close();
  });

  it("mapStage sends the count line and the rows, mapCheck and mapCommit read their answers", async () => {
    const { conn, port } = await rig((cmd) => {
      if (cmd === "map check") return ["OK count=0"];
      if (cmd === "map commit force") return ["OK count=1", "  fn=p state=added"];
      return ["OK"];
    });
    await conn.mapStage("version=3;[pins];;[fn.p];kind=pwm;pin=GP7");
    await conn.mapCheck();
    expect(await conn.mapCommit(true)).toEqual([{ function: "p", change: "added" }]);
    expect(port.written.slice(1)).toEqual([
      "map stage count=1",
      "map stage row=0 of=1 data=version=3;[pins];;[fn.p];kind=pwm;pin=GP7",
      "map check",
      "map commit force",
    ]);
    await conn.close();
  });

  it("mapCheck refuses with the typed error and its lines; a staged draft with issues cannot be OK", async () => {
    const { conn } = await rig((cmd) =>
      cmd === "map check"
        ? ["ERR NO_RESOURCE count=1", "  fn=p resource=pio need=1 have=0 reason=none_free"]
        : ["OK"],
    );
    const err = await conn.mapCheck().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoResourceError);
    expect((err as NoResourceError).details[0].fields[0]).toEqual(["fn", "p"]);
    await conn.close();
    const odd = await rig(() => ["OK count=2", "  a=1", "  b=2"]);
    await expect(odd.conn.mapCheck()).rejects.toMatchObject({ code: ErrorCode.Parse });
    await odd.conn.close();
  });

  it("a Busy refusal of map commit names the running instance", async () => {
    const { conn } = await rig(() => ["ERR BUSY fn=pwm0"]);
    const err = (await conn.mapCommit(false).catch((e: unknown) => e)) as BusyError;
    expect(err).toBeInstanceOf(BusyError);
    expect(err.function).toBe("pwm0");
    await conn.close();
  });
});
