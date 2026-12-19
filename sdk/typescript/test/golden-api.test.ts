/**
 * Replays the golden transcripts (`protocol/golden/*.txt`) through the typed
 * `Connection` methods (mirrors `sdk/rust/src/golden_api.rs`).
 *
 * For every `>` request the test finds the typed method that expresses it
 * (`dispatch`), calls it against a fake device that answers with the
 * transcript's recorded response, and checks that
 *
 * - the method put the same command on the wire (modulo spelling: case, number
 *   base, the order of `key=value` words), and
 * - the typed result agrees with the response (`OK` resolves, `ERR NAME` rejects
 *   with the matching typed error).
 *
 * A request the SDK refuses locally (`InvalidArgument`, nothing sent) is
 * accepted only where the transcript records an `ERR` answer.
 *
 * Nothing is skipped silently. A request that no typed method is found for fails
 * the test, with two exceptions that are decided by the transcript and not by the
 * harness: `subscribe` is owned by the SDK (it switches the stream on and off by
 * itself and refuses the raw command), and a request the device answered `ERR
 * UNKNOWN_CMD` is not a command at all. A request the typed API cannot spell by
 * design (a key without a field, two exclusive keys, a number outside the field's
 * width) is accepted only where the device refused it too, and is counted by
 * reason.
 *
 * The pushed events of the transcripts (`< ! ...` lines) are decoded to typed
 * events, and the codec vectors of `xfer-events.txt` are checked byte by byte.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BurstReceiver,
  burstLossName,
  type BurstDone,
  type BurstLoss,
  type BusTarget,
  type CsPolarity,
  type SeqOp,
  type SeqUntil,
  type SpiBitOrder,
} from "../src/bus.js";
import { Connection } from "../src/connection.js";
import { ErrorCode, SdkError } from "../src/errors.js";
import {
  bytesToHex,
  mapStageLines,
  type ActiveLevel,
  type ClkMode,
  type ClockIdle,
  type LatchMode,
  type PwmLevel,
  type SampleEdge,
  type ServoSpeed,
  type ServoTarget,
  type ShiftBitOrder,
} from "../src/instance.js";
import * as protocol from "../src/protocol.js";
import { base64Decode, decodeTsPayload } from "../src/stream.js";
import type { EdgeMode, PatternStep } from "../src/types.js";
import { FakePort } from "./helpers/fake-port.js";
import { GOLDEN_DIR } from "./helpers/golden.js";

const GOLDEN_FILES = [
  "version-info",
  "map",
  "io",
  "pattern",
  "timestamp",
  "sync",
  "reset",
  "errors",
  "boundary",
  "events",
  "safety",
  "stream",
  "map-v3",
  "pfn-clk",
  "pfn-pwm",
  "pfn-servo",
  "pfn-shift",
  "pfn-sim",
  "spi",
  "i2c",
  "uart",
  "seq",
  "burst",
  "bus-sim",
  "xfer-events",
] as const;

function goldenText(name: string): string {
  return readFileSync(join(GOLDEN_DIR, `${name}.txt`), "utf8");
}

interface Exchange {
  at: string;
  request: string;
  response: string[];
}

/**
 * Pair every `>` request with the response that follows it. Events ahead of the
 * response (the `! TS` of a `subscribe off`) are passed over; directives are not
 * part of a response and end the search, and a request without a response
 * (silence cases) is dropped.
 */
function exchanges(): Exchange[] {
  const out: Exchange[] = [];
  for (const name of GOLDEN_FILES) {
    const lines = goldenText(name).split("\n");
    let i = 0;
    while (i < lines.length) {
      const request = lines[i].startsWith("> ") ? lines[i].slice(2) : undefined;
      if (request === undefined) {
        i++;
        continue;
      }
      const at = `${name}.txt:${i + 1}`;
      i++;
      while (i < lines.length && lines[i].startsWith("< ! ")) i++;
      const response: string[] = [];
      if (i < lines.length && (lines[i].startsWith("< OK") || lines[i].startsWith("< ERR "))) {
        response.push(lines[i].slice(2));
        i++;
        while (i < lines.length && lines[i].startsWith("<   ")) {
          response.push(lines[i].slice(2));
          i++;
        }
      }
      if (response.length > 0) out.push({ at, request, response });
    }
  }
  return out;
}

// ---------------------------------------------------------------- numbers

/** Digits only: decimal, or `0x` hex. No sign, no fraction. */
function uint(token: string): bigint | undefined {
  if (/^0[xX][0-9a-fA-F]+$/.test(token) || /^\d+$/.test(token)) return BigInt(token);
  return undefined;
}

function num(token: string): number | undefined {
  const n = uint(token);
  return n !== undefined && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : undefined;
}

function num32(token: string): number | undefined {
  const n = num(token);
  return n !== undefined && n <= 0xffffffff ? n : undefined;
}

/** `[-]digits[.digits]`: what the typed decimal fields write back. */
function decimal(token: string): number | undefined {
  return /^-?\d+(\.\d+)?$/.test(token) ? Number(token) : undefined;
}

// ---------------------------------------------------------------- spelling

/**
 * Spelling-independent form of one word: numbers in decimal (a `0x` number wider
 * than 64 bits keeps its hex digits without leading zeros), decimals in the
 * shortest form.
 */
function canonPiece(piece: string): string {
  const n = uint(piece);
  if (n !== undefined && n <= 0xffffffffffffffffn) return n.toString();
  const hex = /^0x([0-9a-f]+)$/.exec(piece)?.[1];
  if (hex !== undefined) return `0x${hex.replace(/^0+/, "")}`;
  if (/^-?\d+\.\d+$/.test(piece)) return String(Number(piece));
  return piece;
}

/**
 * Spelling-independent form of a command line: lower case, numbers normalised,
 * the `key=value` words in a fixed order (except in sequences, where the order
 * of the words is the order of the operations), and the ignored repeat of
 * `pattern run once` dropped.
 */
function canon(line: string): string {
  const lower = line.toLowerCase();
  let words = lower
    .split(/\s+/)
    .filter((w) => w !== "")
    .map((word) =>
      word
        .split(/([=:,])/)
        .map((part) => (/^[=:,]$/.test(part) ? part : canonPiece(part)))
        .join(""),
    );
  if (words[0] === "pattern" && words[1] === "run" && words[2] === "once") words = words.slice(0, 3);
  const ordered = !(lower.startsWith("bus seq run") || lower.startsWith("bus seq add"));
  if (ordered) {
    const keyed = words.filter((w) => w.includes("=")).sort();
    let k = 0;
    words = words.map((w) => (w.includes("=") ? keyed[k++] : w));
  }
  return words.join(" ");
}

describe("canon", () => {
  it("ignores spelling but not values", () => {
    expect(canon("PING 0xFFFFFFFF")).toBe(canon("ping 4294967295"));
    expect(canon("pattern add 0x1:5 0x2:0xa")).toBe(canon("pattern add 1:5 2:10"));
    expect(canon("pattern run once 3")).toBe(canon("pattern run once"));
    expect(canon("write 0x1 0x1")).not.toBe(canon("write 0x1 0x3"));
    expect(canon("pattern run loop 3")).not.toBe(canon("pattern run loop 4"));
  });

  it("orders keys, numbers and decimals but not sequence operations", () => {
    expect(canon("spi cfg s0 hz=0x7a120 mode=1")).toBe(canon("spi cfg s0 mode=1 hz=500000"));
    expect(canon("pwm set led0 duty_pct=50.0 freq_hz=1000")).toBe(
      canon("pwm set led0 freq_hz=1000 duty_pct=50"),
    );
    expect(canon("shift set leds0 value=0x00AB")).toBe(canon("shift set leds0 value=0xab"));
    expect(canon("clk start clk0,clk1 phase_deg=0,90")).toBe(
      canon("clk start clk0,clk1 phase_deg=0,90.0"),
    );
    expect(canon("bus seq run i0 wait ms=1 set pin=1 level=1")).not.toBe(
      canon("bus seq run i0 set pin=1 level=1 wait ms=1"),
    );
    expect(canon("spi cfg s0 hz=1")).not.toBe(canon("spi cfg s0 hz=2"));
  });
});

// --------------------------------------------------------------- dispatch

/** Why a request was not turned into a call. */
type Skip = { unrepresentable: string } | "unsupported";

class SkipError extends Error {
  constructor(readonly skip: Skip) {
    super(typeof skip === "string" ? skip : skip.unrepresentable);
  }
}

function unrepresentable(why: string): never {
  throw new SkipError({ unrepresentable: why });
}

const NOT_UNSIGNED = "a value that is not an unsigned number of the width the field has";
const NOT_DECIMAL = "a value that is not a decimal number";
const NOT_A_CHOICE = "a value that is none of the typed choices";

/**
 * The `key=value` arguments of one command: every token must be one, a key at
 * most once, and each is taken by the typed field that has it.
 */
class Kv {
  private readonly pairs: Array<[string, string]> = [];

  constructor(tokens: readonly string[]) {
    for (const token of tokens) {
      const idx = token.indexOf("=");
      if (idx < 0) unrepresentable("an argument that is not key=value");
      const key = token.slice(0, idx);
      if (this.pairs.some(([k]) => k === key)) unrepresentable("a key given twice");
      this.pairs.push([key, token.slice(idx + 1)]);
    }
  }

  take(key: string): string | undefined {
    const at = this.pairs.findIndex(([k]) => k === key);
    if (at < 0) return undefined;
    return this.pairs.splice(at, 1)[0][1];
  }

  uint(key: string, max: number): number | undefined {
    const v = this.take(key);
    if (v === undefined) return undefined;
    const n = uint(v);
    if (n === undefined || n > BigInt(max)) unrepresentable(NOT_UNSIGNED);
    return Number(n);
  }

  decimal(key: string): number | undefined {
    const v = this.take(key);
    if (v === undefined) return undefined;
    const d = decimal(v);
    if (d === undefined) unrepresentable(NOT_DECIMAL);
    return d;
  }

  choice<T>(key: string, choices: ReadonlyArray<readonly [string, T]>): T | undefined {
    const v = this.take(key);
    if (v === undefined) return undefined;
    const found = choices.find(([name]) => name === v);
    if (found === undefined) unrepresentable(NOT_A_CHOICE);
    return found[1];
  }

  /** `true` / `false` only (the typed field writes nothing else). */
  boolean(key: string): boolean | undefined {
    return this.choice(key, [
      ["true", true],
      ["false", false],
    ]);
  }

  /** `key=1` as a flag; absent is `false`. */
  flag(key: string): boolean {
    const v = this.take(key);
    if (v === undefined) return false;
    if (v === "1") return true;
    return unrepresentable("a flag with a value other than 1");
  }

  hex(key: string): Uint8Array | undefined {
    const v = this.take(key);
    return v === undefined ? undefined : hexBytes(v);
  }

  /** Nothing may be left: a key no typed field has is unrepresentable. */
  finish(): void {
    if (this.pairs.length > 0) unrepresentable("a key the typed method has no field for");
  }
}

function hexBytes(text: string): Uint8Array {
  if (text === "") unrepresentable("an empty payload (the typed API omits the key)");
  if (text.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(text)) {
    unrepresentable("a payload that is not whole hex bytes");
  }
  return Uint8Array.from(text.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
}

/** The ids of a `<id>[,<id>...]` argument. */
function ids(token: string): string[] {
  return token.split(",");
}

function need<T>(value: T | undefined, why: string): T {
  if (value === undefined) unrepresentable(why);
  return value;
}

function busTarget(kv: Kv): BusTarget {
  const addr = kv.uint("addr", 0xffff);
  const cs = kv.uint("cs", 0xff);
  if (addr !== undefined && cs !== undefined) unrepresentable("addr= and cs= together");
  if (addr !== undefined) return { addr };
  if (cs !== undefined) return { cs };
  return "none";
}

function level(token: string | undefined): boolean {
  if (token === "0") return false;
  if (token === "1") return true;
  return unrepresentable("a level that is not 0 or 1");
}

/** One `xfer` / `wait` / ... operation of a sequence from its `key=value` tokens. */
function seqOp(name: string, tokens: readonly string[]): SeqOp {
  const kv = new Kv(tokens);
  let op: SeqOp;
  switch (name) {
    case "xfer": {
      const target = busTarget(kv);
      op = {
        op: "xfer",
        target,
        tx: kv.hex("tx"),
        rx: kv.uint("rx", 0xffffffff),
        keep: kv.flag("keep"),
        unstick: kv.flag("unstick"),
      };
      break;
    }
    case "wait": {
      const us = kv.uint("us", 0xffffffff);
      const ms = kv.uint("ms", 0xffffffff);
      if (us !== undefined && ms === undefined) op = { op: "wait", delay: { us } };
      else if (us === undefined && ms !== undefined) op = { op: "wait", delay: { ms } };
      else return unrepresentable("wait without exactly one of us= and ms=");
      break;
    }
    case "set": {
      const pin = kv.uint("pin", 0xff);
      const lvl = level(kv.take("level"));
      op = { op: "set", pin: need(pin, "an operation without its required key"), level: lvl };
      break;
    }
    case "waitpin": {
      const pin = kv.uint("pin", 0xff);
      const lvl = level(kv.take("level"));
      const timeoutMs = kv.uint("timeout_ms", 0xffffffff);
      op = {
        op: "waitpin",
        pin: need(pin, "an operation without its required key"),
        level: lvl,
        timeoutMs: need(timeoutMs, "an operation without its required key"),
      };
      break;
    }
    case "repeat":
      op = { op: "repeat", n: need(kv.uint("n", 0xffffffff), "an operation without its required key") };
      break;
    case "loop": {
      const cond = kv.take("until");
      let until: SeqUntil;
      if (cond === "ack") {
        until = "ack";
      } else if (cond !== undefined) {
        const parts = cond.startsWith("data") ? cond.slice(4).split(":") : [""];
        const [i, m, v] = parts.map(num32);
        if (parts.length !== 3 || i === undefined || m === undefined || v === undefined) {
          return unrepresentable("an until= condition that is not typed");
        }
        until = { index: i, mask: m, value: v };
      } else {
        return unrepresentable("an operation without its required key");
      }
      const max = kv.uint("max", 0xffffffff);
      const timeoutMs = kv.uint("timeout_ms", 0xffffffff);
      op = {
        op: "loop",
        max: need(max, "an operation without its required key"),
        timeoutMs: need(timeoutMs, "an operation without its required key"),
        until,
      };
      break;
    }
    case "end":
      op = { op: "end" };
      break;
    default:
      return unrepresentable("an operation name the typed enum has no variant for");
  }
  kv.finish();
  return op;
}

function seqOps(tokens: readonly string[]): SeqOp[] {
  const ops: SeqOp[] = [];
  let i = 0;
  while (i < tokens.length) {
    const name = tokens[i];
    if (name.includes("=")) unrepresentable("an argument before any operation name");
    let j = i + 1;
    while (j < tokens.length && tokens[j].includes("=")) j++;
    // A word that is not an operation name still starts an operation and
    // `seqOp` refuses it.
    ops.push(seqOp(name, tokens.slice(i + 1, j)));
    i = j;
  }
  return ops;
}

function steps(args: readonly string[]): PatternStep[] | undefined {
  const out: PatternStep[] = [];
  for (const a of args) {
    const [outBits, hold, extra] = a.split(":");
    const o = outBits === undefined ? undefined : num32(outBits);
    const h = hold === undefined ? undefined : num32(hold);
    if (o === undefined || h === undefined || extra !== undefined) return undefined;
    out.push({ outBits: o, holdTicks: h });
  }
  return out;
}

type Run = () => Promise<unknown>;
type Call = [method: string, run: Run];

const LEVELS: ReadonlyArray<readonly [string, ActiveLevel]> = [
  ["active_low", "active_low"],
  ["active_high", "active_high"],
];

/** The first words of the commands that have typed methods. */
const VERBS = new Set([
  "version", "caps", "info", "ping", "devnum", "read", "write", "state", "map", "pattern", "ts",
  "xfer", "sync", "help", "wdog", "safety", "failsafe", "outputs", "excl", "usbsafe", "rstinfo",
  "pads", "reset", "bootsel",
]);

function pwm(conn: Connection, words: string[]): Call {
  const [, sub, id, ...rest] = words;
  if (sub === "set" && id !== undefined) {
    const kv = new Kv(rest);
    const freqHz = kv.uint("freq_hz", 0xffffffff);
    const duty = kv.decimal("duty_pct");
    const pulse = kv.decimal("pulse_us");
    if (duty !== undefined && pulse !== undefined) unrepresentable("duty_pct= and pulse_us= together");
    const lvl: PwmLevel | undefined =
      duty !== undefined ? { dutyPct: duty } : pulse !== undefined ? { pulseUs: pulse } : undefined;
    kv.finish();
    return ["pwmSet", () => conn.pwmSet(id, { freqHz, level: lvl })];
  }
  if (sub === "start" && id !== undefined && rest.length === 0) return ["pwmStart", () => conn.pwmStart(ids(id))];
  if (sub === "stop" && id !== undefined && rest.length === 0) return ["pwmStop", () => conn.pwmStop(ids(id))];
  if (sub === "state" && id !== undefined && rest.length === 0) return ["pwmState", () => conn.pwmState(id)];
  return unrepresentable("a wrong number of arguments");
}

function servo(conn: Connection, words: string[]): Call {
  const target = (kv: Kv): ServoTarget | undefined => {
    const p = kv.decimal("pulse_us");
    const a = kv.decimal("angle_deg");
    if (p !== undefined && a !== undefined) unrepresentable("pulse_us= and angle_deg= together");
    if (p !== undefined) return { pulseUs: p };
    if (a !== undefined) return { angleDeg: a };
    return undefined;
  };
  const [, sub, id, ...rest] = words;
  if (sub === "set" && id !== undefined) {
    const kv = new Kv(rest);
    const t = target(kv);
    kv.finish();
    const tt = need(t, "a servo target is required");
    return ["servoSet", () => conn.servoSet(id, tt)];
  }
  if (sub === "move" && id !== undefined) {
    const kv = new Kv(rest);
    const t = target(kv);
    const us = kv.decimal("speed_us_per_s");
    const deg = kv.decimal("speed_deg_per_s");
    if (us !== undefined && deg !== undefined) unrepresentable("two speed units together");
    const speed: ServoSpeed | undefined =
      us !== undefined ? { usPerS: us } : deg !== undefined ? { degPerS: deg } : undefined;
    kv.finish();
    if (t === undefined || speed === undefined) unrepresentable("a servo move needs a target and a speed");
    return ["servoMove", () => conn.servoMove(id, t, speed)];
  }
  if (sub === "release" && id !== undefined && rest.length === 0) return ["servoRelease", () => conn.servoRelease(id)];
  if (sub === "start" && id !== undefined && rest.length === 0) return ["servoStart", () => conn.servoStart(ids(id))];
  if (sub === "stop" && id !== undefined && rest.length === 0) return ["servoStop", () => conn.servoStop(ids(id))];
  if (sub === "state" && id !== undefined && rest.length === 0) return ["servoState", () => conn.servoState(id)];
  return unrepresentable("a wrong number of arguments");
}

function clk(conn: Connection, words: string[]): Call {
  const [, sub, id, ...rest] = words;
  if (sub === "set" && id !== undefined) {
    const kv = new Kv(rest);
    const set = {
      freqHz: kv.decimal("freq_hz"),
      dutyPct: kv.decimal("duty_pct"),
      mode: kv.choice<ClkMode>("mode", [
        ["nearest", "nearest"],
        ["fractional", "fractional"],
      ]),
    };
    kv.finish();
    return ["clkSet", () => conn.clkSet(id, set)];
  }
  if (sub === "start" && id !== undefined) {
    const kv = new Kv(rest);
    const pulses = kv.uint("pulses", 0xffffffff);
    const text = kv.take("phase_deg");
    const phaseDeg =
      text === undefined ? [] : text.split(",").map((p) => decimal(p) ?? unrepresentable(NOT_DECIMAL));
    kv.finish();
    return ["clkStart", () => conn.clkStart(ids(id), { pulses, phaseDeg })];
  }
  if (sub === "stop" && id !== undefined && rest.length === 0) return ["clkStop", () => conn.clkStop(ids(id))];
  if (sub === "state" && id !== undefined && rest.length === 0) return ["clkState", () => conn.clkState(id)];
  return unrepresentable("a wrong number of arguments");
}

function shift(conn: Connection, words: string[]): Call {
  const [, sub, id, ...rest] = words;
  if (sub === "cfg" && id !== undefined) {
    const kv = new Kv(rest);
    const cfg = {
      bits: kv.uint("bits", 0xffff),
      bitOrder: kv.choice<ShiftBitOrder>("bit_order", [
        ["msb_first", "msb_first"],
        ["lsb_first", "lsb_first"],
      ]),
      clkIdle: kv.choice<ClockIdle>("clk_idle", [
        ["low", "low"],
        ["high", "high"],
      ]),
      sampleEdge: kv.choice<SampleEdge>("sample_edge", [
        ["rising", "rising"],
        ["falling", "falling"],
      ]),
      clkFreqHz: kv.uint("clk_freq_hz", 0xffffffff),
      preload: kv.boolean("preload"),
      latchPolarity: kv.choice("latch_polarity", LEVELS),
      latchWidthCycles: kv.uint("latch_width_cycles", 0xffffffff),
      latchToClockCycles: kv.uint("latch_to_clock_cycles", 0xffffffff),
      latchMode: kv.choice<LatchMode>("latch_mode", [
        ["pulse_after", "pulse_after"],
        ["level_transparent", "level_transparent"],
        ["none", "none"],
      ]),
      oePolarity: kv.choice("oe_polarity", LEVELS),
      clearPolarity: kv.choice("clear_polarity", LEVELS),
    };
    kv.finish();
    return ["shiftCfg", () => conn.shiftCfg(id, cfg)];
  }
  if (sub === "get" && id !== undefined && rest.length === 0) return ["shiftGet", () => conn.shiftGet(id)];
  if (sub === "set" && id !== undefined) {
    const kv = new Kv(rest);
    const bits = kv.uint("bits", 0xffff);
    const value = need(kv.take("value"), "a value is required");
    kv.finish();
    const digits = /^0x(.*)$/.exec(value)?.[1];
    if (digits === undefined) unrepresentable("a value that is not 0x<hex>");
    const bytes = hexBytes(digits.length % 2 === 1 ? `0${digits}` : digits);
    return ["shiftSet", () => conn.shiftSet(id, bits, bytes)];
  }
  if (sub === "update" && id !== undefined) {
    const kv = new Kv(rest);
    const bit = kv.uint("bit", 0xffff);
    const value = kv.take("value");
    kv.finish();
    if (bit === undefined || value === undefined) unrepresentable("a bit and a value are required");
    const lvl = level(value);
    return ["shiftUpdate", () => conn.shiftUpdate(id, bit, lvl)];
  }
  if (sub === "start" && id !== undefined) {
    const kv = new Kv(rest);
    const start = {
      periodUs: kv.uint("period_us", 0xffffffff),
      notifyOnChange: kv.boolean("notify_on_change"),
      stableReads: kv.uint("stable_reads", 0xffff),
    };
    kv.finish();
    return ["shiftStart", () => conn.shiftStart(id, start)];
  }
  if (sub === "stop" && id !== undefined && rest.length === 0) return ["shiftStop", () => conn.shiftStop(id)];
  if (sub === "read" && id !== undefined) {
    const kv = new Kv(rest);
    const max = kv.uint("max", 0xffff);
    kv.finish();
    return ["shiftRead", () => conn.shiftRead(id, max)];
  }
  return unrepresentable("a wrong number of arguments");
}

function bus(conn: Connection, words: string[]): Call {
  const [a, b, c, ...more] = words;
  if (a === "spi" && b === "caps" && c === undefined) return ["spiCaps", () => conn.spiCaps()];
  if (a === "spi" && b === "cfg" && c !== undefined) {
    const kv = new Kv(more);
    const cfg = {
      mode: kv.uint("mode", 0xff),
      hz: kv.uint("hz", 0xffffffff),
      bits: kv.uint("bits", 0xff),
      order: kv.choice<SpiBitOrder>("order", [
        ["msb", "msb"],
        ["lsb", "lsb"],
      ]),
      csPol: kv.choice<CsPolarity>("cs_pol", [
        ["low", "low"],
        ["high", "high"],
      ]),
      csSetupNs: kv.uint("cs_setup_ns", 0xffffffff),
      csHoldNs: kv.uint("cs_hold_ns", 0xffffffff),
      sample: kv.uint("sample", 0xff),
    };
    kv.finish();
    return ["spiCfg", () => conn.spiCfg(c, cfg)];
  }
  if (a === "spi" && b === "xfer" && c !== undefined) {
    const kv = new Kv(more);
    const cs = kv.uint("cs", 0xff);
    const tx = kv.hex("tx");
    const rx = kv.uint("rx", 0xffffffff);
    kv.finish();
    return ["spiXfer", () => conn.spiXfer(c, cs, tx, rx)];
  }
  if (a === "i2c" && b === "caps" && c === undefined) return ["i2cCaps", () => conn.i2cCaps()];
  if (a === "i2c" && b === "cfg" && c !== undefined) {
    const kv = new Kv(more);
    const cfg = {
      hz: kv.uint("hz", 0xffffffff),
      pullup: kv.choice<boolean>("pullup", [
        ["on", true],
        ["off", false],
      ]),
      stretchMs: kv.uint("stretch_ms", 0xffffffff),
    };
    kv.finish();
    return ["i2cCfg", () => conn.i2cCfg(c, cfg)];
  }
  if (a === "i2c" && (b === "read" || b === "write" || b === "write_read") && c !== undefined) {
    const kv = new Kv(more);
    const addr = kv.uint("addr", 0xffff);
    const tx = kv.hex("tx");
    const rx = kv.uint("rx", 0xffffffff);
    const unstick = kv.flag("unstick");
    kv.finish();
    const ad = need(addr, "an address is required");
    if (b === "read" && rx !== undefined && tx === undefined) {
      return ["i2cRead", () => conn.i2cRead(c, ad, rx, unstick)];
    }
    if (b === "write" && rx === undefined && tx !== undefined) {
      return ["i2cWrite", () => conn.i2cWrite(c, ad, tx, unstick)];
    }
    if (b === "write_read" && rx !== undefined) {
      return ["i2cWriteRead", () => conn.i2cWriteRead(c, ad, tx ?? new Uint8Array(0), rx, unstick)];
    }
    return unrepresentable("a payload the verb has no field for");
  }
  if (a === "i2c" && b === "scan" && c !== undefined) {
    const kv = new Kv(more);
    const unstick = kv.flag("unstick");
    kv.finish();
    return ["i2cScan", () => conn.i2cScan(c, unstick)];
  }
  if (a === "uart" && b === "caps" && c === undefined) return ["uartCaps", () => conn.uartCaps()];
  if (a === "uart" && b === "cfg" && c !== undefined) {
    const kv = new Kv(more);
    const cfg = { baud: kv.uint("baud", 0xffffffff), format: kv.take("format") };
    kv.finish();
    return ["uartCfg", () => conn.uartCfg(c, cfg)];
  }
  if (a === "uart" && b === "send" && c !== undefined) {
    const kv = new Kv(more);
    const tx = kv.hex("tx") ?? new Uint8Array(0);
    kv.finish();
    return ["uartSend", () => conn.uartSend(c, tx)];
  }
  if (a === "uart" && b === "rx" && c !== undefined && (more[0] === "on" || more[0] === "off") && more.length === 1) {
    return ["uartRx", () => conn.uartRx(c, more[0] === "on")];
  }
  if (a === "bus" && b === "xfer" && c !== undefined) {
    const kv = new Kv(more);
    const target = busTarget(kv);
    const tx = kv.hex("tx");
    const rx = kv.uint("rx", 0xffffffff);
    const unstick = kv.flag("unstick");
    kv.finish();
    return ["busXfer", () => conn.busXfer(c, target, tx, rx, unstick)];
  }
  if (a === "bus" && b === "seq") {
    const [, , sub, id, ...ops] = words;
    if (sub === "caps" && id === undefined) return ["busSeqCaps", () => conn.busSeqCaps()];
    if (sub === "begin" && id !== undefined && ops.length === 0) return ["busSeqBegin", () => conn.busSeqBegin(id)];
    if (sub === "add" && id !== undefined) {
      const list = seqOps(ops);
      return ["busSeqAdd", () => conn.busSeqAdd(id, list)];
    }
    if (sub === "run" && id !== undefined && ops.length === 0) return ["busSeqRunStaged", () => conn.busSeqRunStaged(id)];
    if (sub === "run" && id !== undefined) {
      const list = seqOps(ops);
      return ["busSeqRun", () => conn.busSeqRun(id, list)];
    }
    if (sub === "abort" && id !== undefined && ops.length === 0) return ["busSeqAbort", () => conn.busSeqAbort(id)];
    if (sub === "result" && id !== undefined) {
      const kv = new Kv(ops);
      const offset = kv.uint("offset", 0xffffffff);
      const len = kv.uint("len", 0xffffffff);
      kv.finish();
      return ["busSeqResult", () => conn.busSeqResult(id, offset, len)];
    }
  }
  if (a === "bus" && b === "burst") {
    const [, , sub, id, ...rest] = words;
    if (sub === "caps" && id === undefined) return ["busBurstCaps", () => conn.busBurstCaps()];
    if (sub === "rx" && id !== undefined) {
      const kv = new Kv(rest);
      const target = busTarget(kv);
      const len = kv.uint("len", 0xffffffff);
      const tx = kv.hex("tx");
      const unstick = kv.flag("unstick");
      kv.finish();
      const n = need(len, "a length is required");
      return ["busBurstRx", () => conn.busBurstRx(id, target, n, tx, unstick)];
    }
    if (sub === "tx" && id !== undefined) {
      const kv = new Kv(rest);
      const target = busTarget(kv);
      const len = kv.uint("len", 0xffffffff);
      const unstick = kv.flag("unstick");
      kv.finish();
      const n = need(len, "a length is required");
      return ["busBurstTx", () => conn.busBurstTx(id, target, n, unstick)];
    }
    if (sub === "data" && id !== undefined && rest.length === 1) {
      const data = hexBytes(rest[0]);
      return ["busBurstData", () => conn.busBurstData(id, data)];
    }
    if (sub === "abort" && id !== undefined && rest.length === 0) return ["busBurstAbort", () => conn.busBurstAbort(id)];
    if (sub === "stat" && id !== undefined && rest.length === 0) return ["busBurstStat", () => conn.busBurstStat(id)];
  }
  return unrepresentable("a wrong number of arguments or an unknown subcommand");
}

/** Call the typed method for `request`. The name of the method is returned with the call. */
function dispatch(conn: Connection, request: string): Call {
  const words = request
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== "");
  // The stage rows carry draft text, which keeps its case.
  const original = request.split(/\s+/).filter((w) => w !== "");
  const [a, b, c, d, e] = words;
  const rest = words.length;
  const u32 = (token: string): number => num32(token) ?? unrepresentable(NOT_UNSIGNED);
  const u16 = (token: string): number => {
    const n = num(token);
    return n !== undefined && n <= 0xffff ? n : unrepresentable(NOT_UNSIGNED);
  };
  if (a === "version" && rest === 1) return ["version", () => conn.version()];
  if (a === "caps" && rest === 1) return ["caps", () => conn.caps()];
  if (a === "caps" && b === "fn" && rest === 2) return ["capsFnPage", () => conn.capsFnPage()];
  if (a === "caps" && b === "fn" && rest === 3) {
    const from = u32(c);
    return ["capsFnPage", () => conn.capsFnPage(from)];
  }
  if (a === "info" && rest === 1) return ["info", () => conn.info()];
  if (a === "ping" && rest === 2) {
    const n = u32(b);
    return ["ping", () => conn.ping(n)];
  }
  if (a === "devnum" && rest === 2) {
    const n = num(b);
    if (n === undefined || n > 0xff) unrepresentable(NOT_UNSIGNED);
    return ["setDeviceNumber", () => conn.setDeviceNumber(n)];
  }
  if (a === "read" && rest === 1) return ["read", () => conn.read()];
  if (a === "state" && rest === 1) return ["state", () => conn.state()];
  if (a === "write" && rest === 3) {
    const v = u32(b);
    const m = u32(c);
    return ["write", () => conn.write(v, m)];
  }
  if (a === "map" && b === "get" && rest === 2) return ["mapGet", () => conn.mapGet()];
  if (a === "map" && b === "save" && rest === 2) return ["mapSave", () => conn.mapSave()];
  if (a === "map" && b === "default" && rest === 2) return ["mapDefault", () => conn.mapDefault()];
  if (a === "map" && b === "usage" && rest === 2) return ["mapUsage", () => conn.mapUsage()];
  if (a === "map" && b === "fn" && rest === 2) return ["mapFnPage", () => conn.mapFnPage()];
  if (a === "map" && b === "fn" && rest === 3) {
    const from = u32(c);
    return ["mapFnPage", () => conn.mapFnPage(from)];
  }
  if (a === "map" && b === "check" && rest === 2) return ["mapCheck", () => conn.mapCheck()];
  if (a === "map" && b === "commit" && rest === 2) return ["mapCommit", () => conn.mapCommit(false)];
  if (a === "map" && b === "commit" && c === "force" && rest === 3) {
    return ["mapCommit", () => conn.mapCommit(true)];
  }
  if (a === "map" && b === "stage" && c?.startsWith("count=") && rest === 3) {
    const n = u32(c.slice("count=".length));
    return ["mapStageBegin", () => conn.mapStageBegin(n)];
  }
  if (a === "map" && b === "stage" && c?.startsWith("row=") && d?.startsWith("of=") && e !== undefined && rest === 5) {
    const i = u32(c.slice("row=".length));
    const n = u32(d.slice("of=".length));
    const data = original[4]?.startsWith("data=") ? original[4].slice("data=".length) : undefined;
    const text = need(data, "a row without data=");
    return ["mapStageRow", () => conn.mapStageRow(i, n, text)];
  }
  if (a === "pattern" && b === "add" && rest > 2) {
    const parsed = steps(words.slice(2));
    if (parsed === undefined) unrepresentable("a pattern step that is not <bits>:<ticks>");
    return ["patternAdd", () => conn.patternAdd(parsed)];
  }
  if (a === "pattern" && b === "run" && c === "once") return ["patternRunOnce", () => conn.patternRun("once")];
  if (a === "pattern" && b === "run" && c === "loop" && rest === 4) {
    const n = u16(d);
    return ["patternRunLoop", () => conn.patternRun("loop", n)];
  }
  if (a === "pattern" && b === "stop" && rest === 2) return ["patternStop", () => conn.patternStop()];
  if (a === "pattern" && b === "reset" && rest === 2) return ["patternReset", () => conn.patternReset()];
  if (a === "pattern" && b === "status" && rest === 2) return ["patternStatus", () => conn.patternStatus()];
  if (a === "ts" && b === "arm" && rest === 4) {
    const mode = ["rising", "falling", "both"].includes(d) ? (d as EdgeMode) : unrepresentable(NOT_A_CHOICE);
    const mask = u32(c);
    return ["tsArm", () => conn.tsArm(mask, mode)];
  }
  if (a === "ts" && b === "get" && rest === 3) {
    const n = u16(c);
    return ["tsGet", () => conn.tsGet(n)];
  }
  if (a === "ts" && b === "status" && rest === 2) return ["tsStatus", () => conn.tsStatus()];
  if (a === "ts" && b === "disarm" && rest === 2) return ["tsDisarm", () => conn.tsDisarm()];
  if (a === "xfer" && b === "diag" && rest === 2) return ["xferDiag", () => conn.xferDiag()];
  if (a === "sync" && b === "arm" && rest === 2) return ["syncArm", () => conn.syncArm()];
  if (a === "sync" && b === "master" && rest === 2) return ["syncMaster", () => conn.syncMaster()];
  if (a === "sync" && b === "master" && rest === 3) {
    const p = u32(c);
    return ["syncMaster", () => conn.syncMaster(p)];
  }
  if (a === "sync" && b === "start" && rest === 2) return ["syncStart", () => conn.syncStart()];
  if (a === "sync" && b === "stop" && rest === 2) return ["syncStop", () => conn.syncStop()];
  if (a === "sync" && b === "disarm" && rest === 2) return ["syncDisarm", () => conn.syncDisarm()];
  if (a === "sync" && b === "status" && rest === 2) return ["syncStatus", () => conn.syncStatus()];
  if (a === "sync" && b === "period" && rest === 2) return ["syncPeriod", () => conn.syncPeriod()];
  if (a === "sync" && b === "period" && rest === 3) {
    const p = u32(c);
    return ["syncSetPeriod", () => conn.syncSetPeriod(p)];
  }
  if (a === "sync" && b === "start_at" && rest === 3) {
    const t = uint(c) ?? unrepresentable(NOT_UNSIGNED);
    return ["syncStartAt", () => conn.syncStartAt(t)];
  }
  if (a === "sync" && b === "start_at" && c !== undefined && d === "loop" && rest === 5) {
    const t = uint(c) ?? unrepresentable(NOT_UNSIGNED);
    const n = u16(e);
    return ["syncStartAt", () => conn.syncStartAt(t, "loop", n)];
  }
  if (a === "help" && rest === 1) return ["help", () => conn.help()];
  if (a === "wdog" && rest === 2) {
    const ms = u32(b);
    return ["wdog", () => conn.wdog(ms)];
  }
  if (a === "safety" && rest === 1) return ["safety", () => conn.safety()];
  if (a === "failsafe" && b === "clear" && rest === 2) return ["failsafeClear", () => conn.failsafeClear()];
  if (a === "outputs" && b === "reset" && rest === 2) return ["outputsReset", () => conn.outputsReset()];
  if (a === "excl" && b === "set") {
    const masks = words.slice(2).map(u32);
    return ["exclSet", () => conn.exclSet(masks)];
  }
  if (a === "excl" && b === "clear" && rest === 2) return ["exclClear", () => conn.exclClear()];
  if (a === "excl" && b === "get" && rest === 2) return ["exclGet", () => conn.exclGet()];
  if (a === "usbsafe" && (b === "on" || b === "off") && rest === 2) {
    return ["usbsafe", () => conn.usbsafe(b === "on")];
  }
  if (a === "rstinfo" && rest === 1) return ["rstinfo", () => conn.rstinfo()];
  if (a === "pads" && rest === 1) return ["pads", () => conn.pads()];
  if (a === "reset" && rest === 1) return ["reset", () => conn.reset()];
  if (a === "bootsel" && rest === 1) return ["bootsel", () => conn.bootsel()];
  if (a === "pwm") return pwm(conn, words);
  if (a === "servo") return servo(conn, words);
  if (a === "clk") return clk(conn, words);
  if (a === "shift") return shift(conn, words);
  if (a === "spi" || a === "i2c" || a === "uart" || a === "bus") return bus(conn, words);
  if (VERBS.has(a)) unrepresentable("a wrong number of arguments for a command with a method");
  throw new SkipError("unsupported");
}

/** Every typed command method the golden transcripts must exercise. */
const COMMAND_METHODS = [
  "version", "caps", "capsFnPage", "info", "ping", "setDeviceNumber", "read", "write", "state",
  "mapGet", "mapSave", "mapDefault", "mapUsage", "mapFnPage", "mapStageBegin", "mapStageRow", "mapCheck",
  "mapCommit", "patternAdd", "patternRunOnce", "patternRunLoop", "patternStop", "patternReset",
  "patternStatus", "tsArm", "tsGet", "tsStatus", "tsDisarm", "xferDiag", "syncArm", "syncMaster",
  "syncStart", "syncStop", "syncDisarm", "syncStatus", "syncPeriod", "syncSetPeriod", "syncStartAt",
  "help", "reset", "bootsel", "wdog", "safety", "failsafeClear", "outputsReset", "exclSet",
  "exclClear", "exclGet", "usbsafe", "rstinfo", "pads", "pwmSet", "pwmStart", "pwmStop",
  "pwmState", "servoSet", "servoMove", "servoRelease", "servoStart", "servoStop", "servoState",
  "clkSet", "clkStart", "clkStop", "clkState", "shiftCfg", "shiftGet", "shiftSet", "shiftUpdate",
  "shiftStart", "shiftStop", "shiftRead", "spiCaps", "spiCfg", "spiXfer", "i2cCaps", "i2cCfg",
  "i2cRead", "i2cWrite", "i2cWriteRead", "i2cScan", "uartCaps", "uartCfg", "uartSend", "uartRx",
  "busXfer", "busSeqCaps", "busSeqBegin", "busSeqAdd", "busSeqRun", "busSeqRunStaged",
  "busSeqAbort", "busSeqResult", "busBurstCaps", "busBurstRx", "busBurstTx", "busBurstData",
  "busBurstAbort", "busBurstStat",
] as const;

// ------------------------------------------------------------------- rig

interface Rig {
  conn: Connection;
  port: FakePort;
  script: string[][];
}

async function newRig(): Promise<Rig> {
  const port = new FakePort();
  const script: string[][] = [];
  port.onCommand = (cmd) => {
    const reply = script.shift();
    if (reply !== undefined) port.feed(...reply);
    else if (cmd === "version") port.feed("OK fw=0.1.3 proto=2");
    else port.feed("ERR UNKNOWN_CMD");
  };
  const conn = await Connection.fromPort(port);
  conn.setTimeout(500);
  port.written.length = 0;
  return { conn, port, script };
}

describe("golden exchanges through the typed Connection methods", () => {
  it("every typed method agrees with every golden exchange", async () => {
    const all = exchanges();
    expect(all.length, "golden set looks truncated").toBeGreaterThan(2000);

    const rig = await newRig();
    const exercised = new Set<string>();
    let localRejections = 0;
    const skipped = new Map<string, number>();
    const unsupported: string[] = [];
    const acceptedButUnrepresentable: string[] = [];
    const problems: string[] = [];
    const count = (why: string): void => {
      skipped.set(why, (skipped.get(why) ?? 0) + 1);
    };

    for (const ex of all) {
      const ctx = `${ex.at} \`${ex.request}\``;
      const header = ex.response[0];
      // The SDK owns the device subscription; no typed method sends it.
      if (ex.request.trim().split(/\s+/)[0].toLowerCase() === "subscribe") {
        count("subscribe is owned by the SDK");
        continue;
      }
      // A name the device does not know is not a command.
      if (header === "ERR UNKNOWN_CMD") {
        count("the device answered ERR UNKNOWN_CMD");
        continue;
      }
      let call: Call;
      try {
        call = dispatch(rig.conn, ex.request);
      } catch (err) {
        if (!(err instanceof SkipError)) throw err;
        if (err.skip === "unsupported") {
          unsupported.push(ctx);
        } else if (header.startsWith("ERR ")) {
          count(err.skip.unrepresentable);
        } else {
          acceptedButUnrepresentable.push(`${ctx}: ${err.skip.unrepresentable}`);
        }
        continue;
      }
      const [method, run] = call;
      exercised.add(method);
      const sentBefore = rig.port.written.length;
      rig.script.length = 0;
      rig.script.push(ex.response);
      const outcome = await run().then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err }),
      );
      rig.script.length = 0;
      const sent = rig.port.written.slice(sentBefore);

      const errName = header.startsWith("ERR ") ? header.slice(4) : undefined;
      if (!outcome.ok) {
        const err = outcome.err;
        if (err instanceof SdkError && err.code === ErrorCode.InvalidArgument && errName !== undefined) {
          // Refused on the host before sending; the device would have answered
          // ERR as well (R-PIN2, R-M1 and friends).
          if (sent.length !== 0) problems.push(`${ctx}: refused locally but sent ${JSON.stringify(sent)}`);
          localRejections++;
          continue;
        }
        if (err instanceof SdkError && err.code === ErrorCode.InvalidArgument && method === "write") {
          // The device ignores `write` value bits outside the mask, including
          // non-DIO bits; the SDK is stricter (R-PIN2).
          if (sent.length !== 0) problems.push(`${ctx}: refused locally but sent ${JSON.stringify(sent)}`);
          continue;
        }
        if (errName === undefined) {
          problems.push(`${ctx}: device answered \`${header}\`, method failed: ${String(err)}`);
          continue;
        }
        const want = SdkError.fromErrorCode(errName);
        if (!(err instanceof SdkError) || err.message !== want.message || err.code !== want.code) {
          problems.push(`${ctx}: expected ${want.message}, got ${String(err)}`);
          continue;
        }
      } else if (errName !== undefined) {
        problems.push(`${ctx}: device answered ERR ${errName}, method succeeded`);
        continue;
      }

      if (method === "patternAdd") {
        const wire = sent.flatMap((l) => l.replace(/^pattern add /, "").split(" ")).map(canon);
        const golden = canon(ex.request).replace(/^pattern add /, "").split(" ");
        if (outcome.ok) {
          if (JSON.stringify(wire) !== JSON.stringify(golden)) problems.push(`${ctx}: sent ${JSON.stringify(sent)}`);
        } else if (JSON.stringify(golden.slice(0, wire.length)) !== JSON.stringify(wire)) {
          problems.push(`${ctx}: sent ${JSON.stringify(sent)}`);
        }
      } else if (sent.length !== 1 || canon(sent[0]) !== canon(ex.request)) {
        problems.push(`${ctx}: sent ${JSON.stringify(sent)}`);
      }
    }

    expect(problems, problems.join("\n")).toEqual([]);
    expect(unsupported, `${unsupported.length} golden requests have no typed method:\n${unsupported.join("\n")}`).toEqual([]);
    expect(
      acceptedButUnrepresentable,
      `${acceptedButUnrepresentable.length} requests the device accepted cannot be spelled by the typed API:\n${acceptedButUnrepresentable.join("\n")}`,
    ).toEqual([]);
    for (const method of COMMAND_METHODS) {
      expect(exercised, `no golden exchange exercised \`${method}\``).toContain(method);
    }
    expect(localRejections, "expected some golden ERR cases to be refused locally").toBeGreaterThan(0);
    // The typed API must carry the bulk of the transcripts; what it cannot spell
    // is a minority of refused requests.
    const skippedTotal = [...skipped.values()].reduce((x, y) => x + y, 0);
    expect(skippedTotal, JSON.stringify([...skipped])).toBeLessThan(all.length / 4);
    await rig.conn.close();
  });
});

// ------------------------------------------------------------ map drafts

describe("map stage lines", () => {
  /**
   * The `map stage` lines `mapStageLines` writes for a golden draft carry the
   * same items as the transcript's rows, in rows of at most 256 bytes with their
   * prefix, and are exactly the transcript's lines where the transcript packed
   * its rows the way the SDK does (a draft of one row, or rows filled to the 200
   * byte limit).
   */
  it("reproduce the golden drafts", () => {
    let drafts = 0;
    let identical = 0;
    for (const name of GOLDEN_FILES) {
      const requests = goldenText(name)
        .split("\n")
        .filter((l) => l.startsWith("> "))
        .map((l) => l.slice(2));
      let i = 0;
      while (i < requests.length) {
        const count = /^map stage count=(\d+)$/.exec(requests[i])?.[1];
        if (count === undefined) {
          i++;
          continue;
        }
        const n = Number(count);
        const rows = requests.slice(i + 1, Math.min(i + 1 + n, requests.length));
        i += 1 + rows.length;
        const complete =
          rows.length === n && rows.every((r, k) => r.startsWith(`map stage row=${k} of=${n} data=`));
        if (!complete) continue;
        const draft = rows.map((r) => r.slice(r.indexOf(" data=") + " data=".length));
        const lines = mapStageLines(draft.join(";"));
        const items = (list: string[]): string =>
          list
            .slice(1)
            .map((r) => r.slice(r.indexOf(" data=") + " data=".length))
            .join(";");
        const golden = [`map stage count=${n}`, ...rows];
        expect(items(lines), `${name}.txt: draft ${JSON.stringify(draft)}`).toBe(items(golden));
        expect(lines.every((l) => l.length <= 256), `${name}.txt: ${JSON.stringify(lines)}`).toBe(true);
        expect(lines[0]).toBe(`map stage count=${lines.length - 1}`);
        if (n === 1 || JSON.stringify(lines) === JSON.stringify(golden)) {
          expect(lines, `${name}.txt: draft ${JSON.stringify(draft)}`).toEqual(golden);
          identical++;
        }
        drafts++;
      }
    }
    expect(drafts, `only ${drafts} complete drafts found`).toBeGreaterThan(300);
    expect(identical, `only ${identical} drafts are reproduced exactly`).toBeGreaterThan(300);
  });
});

// ------------------------------------------------------------------ events

describe("pushed events", () => {
  /**
   * Every pushed event of every transcript decodes to a typed event (none is
   * `unknown`), and between them they cover all twelve kinds the device pushes,
   * both `! TS` block versions included.
   */
  it("every golden event decodes to a typed event", () => {
    const kinds = new Set<string>();
    const tsVersions = new Set<string>();
    const named: Record<string, string> = {
      pattern_done: "PATTERN_DONE",
      pattern_timeout: "PATTERN_TIMEOUT",
      failsafe: "FAILSAFE",
      seq_done: "SEQ_DONE",
      shift_change: "SHIFT_CHANGE",
      uart_rx: "UART_RX",
      uart_tx_done: "UART_TX_DONE",
      burst_data: "BD",
      burst_done: "BURST_DONE",
      clk_done: "CLK_DONE",
      servo_done: "SERVO_DONE",
    };
    for (const name of GOLDEN_FILES) {
      goldenText(name)
        .split("\n")
        .forEach((line, n) => {
          if (!line.startsWith("< ! ")) return;
          const ctx = `${name}.txt:${n + 1}: ${line}`;
          const event = protocol.parsePushEvent(line.slice("< ! ".length));
          if (event.type === "events") {
            tsVersions.add("input events");
            kinds.add("TS");
          } else if (event.type === "shift_samples") {
            tsVersions.add("shift samples");
            kinds.add("TS");
          } else if (event.type in named) {
            kinds.add(named[event.type]);
          } else {
            throw new Error(`${ctx}: not a typed event: ${event.type}`);
          }
        });
    }
    expect([...kinds].sort()).toEqual([
      "BD",
      "BURST_DONE",
      "CLK_DONE",
      "FAILSAFE",
      "PATTERN_DONE",
      "PATTERN_TIMEOUT",
      "SEQ_DONE",
      "SERVO_DONE",
      "SHIFT_CHANGE",
      "TS",
      "UART_RX",
      "UART_TX_DONE",
    ]);
    expect(tsVersions.size, JSON.stringify([...tsVersions])).toBe(2);
  });

  /** The number after `key` in a `# decoded:` line: decimal, or `0x` hex. */
  function decodedField(line: string, key: string): bigint {
    const value = line
      .split(/\s+/)
      .find((t) => t.startsWith(key))
      ?.slice(key.length);
    if (value === undefined || !/^(0x[0-9a-fA-F]+|\d+)$/.test(value)) throw new Error(`${line}: no ${key}`);
    return BigInt(value);
  }

  /** The codec vectors of `xfer-events.txt`: every `line:` decodes to the bytes of `bytes:` and to the event list of its `# decoded:` lines. */
  it("xfer-events vectors decode to their decoded lists", () => {
    let cases = 0;
    let decoded: string[] = [];
    let bytes: string | undefined;
    for (const line of goldenText("xfer-events").split("\n")) {
      if (line.startsWith("# decoded: ")) {
        decoded.push(line.slice("# decoded: ".length));
      } else if (line.startsWith("bytes: ")) {
        bytes = line.slice("bytes: ".length);
      } else if (line.startsWith("line: ! TS ")) {
        const text = line.slice("line: ! TS ".length);
        expect(bytes, "bytes: before line:").toBeDefined();
        expect(bytesToHex(base64Decode(text))).toBe(bytes);
        const block = decodeTsPayload(text);
        if (block.kind !== "events") throw new Error(`not an input event block: ${text}`);
        const b = block.block;
        const head = decoded[0];
        expect(BigInt(b.seq), text).toBe(decodedField(head, "seq="));
        expect(BigInt(b.lost), text).toBe(decodedField(head, "lost="));
        expect(BigInt(["local", "global", "holdover"].indexOf(b.kind)), text).toBe(decodedField(head, "time_kind0="));
        const flags = decodedField(head, "flags=");
        expect(b.stall, text).toBe((flags & 1n) !== 0n);
        expect(b.end, text).toBe((flags & 2n) !== 0n);
        const events = decoded.slice(1);
        expect(b.events.length, text).toBe(events.length);
        let ticks = decodedField(head, "time0=");
        b.events.forEach((got, k) => {
          ticks += decodedField(events[k], "dt=");
          expect([got.ticks, BigInt(got.inputs)], text).toEqual([ticks, decodedField(events[k], "pins=")]);
        });
        decoded = [];
        bytes = undefined;
        cases++;
      }
    }
    expect(cases, `only ${cases} codec vectors found`).toBeGreaterThanOrEqual(12);
  });
});

// ------------------------------------------------------------------- burst

/** Byte `index` of what a `~ spi_target reply=pattern:<n>` target sends (protocol/golden/README.md, "Directives"). */
function burstPattern(index: number): number {
  return ((index * 31) ^ (index >> 8)) & 0xff;
}

describe("burst receiver", () => {
  /**
   * Replay the `! BD` and `! BURST_DONE` lines of every case of `burst.txt`
   * through a `BurstReceiver` and compare its verdict with each `~ expect_burst`:
   * the host reference judges a burst as the firmware's reference receiver does
   * (SPEC-P3-BURST AC2), loss words included.
   */
  it("reaches the golden verdicts", () => {
    let receiver = new BurstReceiver();
    let data: number[] = [];
    let done: BurstDone | undefined;
    let ok = 0;
    const losses = new Set<string>();
    goldenText("burst")
      .split("\n")
      .forEach((line, n) => {
        const ctx = `burst.txt:${n + 1}`;
        if (line.startsWith("# --- ")) {
          receiver = new BurstReceiver();
          data = [];
          done = undefined;
        } else if (line.startsWith("< ! BD ")) {
          let event: ReturnType<typeof protocol.parsePushEvent>;
          try {
            event = protocol.parsePushEvent(`BD ${line.slice("< ! BD ".length)}`);
          } catch {
            receiver.malformed();
            return;
          }
          if (event.type !== "burst_data") throw new Error(`${ctx}: not a data block: ${event.type}`);
          // A block after a loss is refused: it adds no data.
          const accepted = receiver.accept(event);
          if (accepted.ok) data.push(...accepted.value);
        } else if (line.startsWith("< ! BURST_DONE")) {
          const event = protocol.parsePushEvent(line.slice("< ! ".length));
          if (event.type !== "burst_done") throw new Error(`${ctx}: not a burst notice`);
          done = event;
        } else if (line.startsWith("~ expect_burst ")) {
          const args = line.slice("~ expect_burst ".length).split(/\s+/);
          const verdict: { ok: true; value: number } | { ok: false; loss: BurstLoss } =
            done !== undefined
              ? receiver.finish(done)
              : {
                  ok: false,
                  loss: receiver.loss() ?? { kind: "incomplete", expected: 0, got: receiver.bytes },
                };
          if (args[0] === "ok" && verdict.ok) {
            for (const arg of args.slice(1)) {
              const [key, value] = arg.split("=");
              if (key === "bytes") {
                expect(Number(value), ctx).toBe(verdict.value);
                expect(data.length, ctx).toBe(verdict.value);
              } else if (key === "data" && value === "pattern") {
                expect(data, `${ctx}: data differs from the pattern`).toEqual(
                  Array.from({ length: data.length }, (_, i) => burstPattern(i)),
                );
              } else if (key === "data") {
                expect(bytesToHex(Uint8Array.from(data)), ctx).toBe(value);
              } else {
                throw new Error(`${ctx}: unknown expect_burst argument ${arg}`);
              }
            }
            ok++;
          } else if (!verdict.ok && args[0] === `loss=${burstLossName(verdict.loss)}`) {
            losses.add(burstLossName(verdict.loss));
          } else {
            throw new Error(`${ctx}: expect_burst ${args[0]}, the receiver says ${JSON.stringify(verdict)}`);
          }
          receiver = new BurstReceiver();
          data = [];
          done = undefined;
        }
      });
    expect(ok, "the receive bursts that arrive whole").toBe(3);
    expect([...losses].sort()).toEqual(["incomplete", "not_done", "seq_gap"]);
  });
});

describe("pattern steps", () => {
  it("parse in both bases", () => {
    expect(steps(["0x1:5", "2:0xa"])).toEqual([
      { outBits: 1, holdTicks: 5 },
      { outBits: 2, holdTicks: 10 },
    ]);
    expect(steps(["1"])).toBeUndefined();
  });
});
