/**
 * The virtual bus peripherals (docs/30-usb-protocol.md section 13): SPI, I2C
 * and UART instances, the one-shot transaction `bus xfer`, the on-board
 * sequence `bus seq` and the bulk transfer `bus burst`, with the events they
 * push (`! SEQ_DONE`, `! UART_RX`, `! UART_TX_DONE`, `! BD`, `! BURST_DONE`).
 * Mirrors `sdk/rust/src/bus.rs`.
 *
 * Like `instance.ts`, the command builders and response parsers are pure
 * functions and the `Connection` methods only send what they build. Data is
 * passed as bytes: the SDK writes and reads the hex the wire uses.
 */

import { parseNakAt, parseStuckLines, SdkError, type NakAt, type StuckLines } from "./errors.js";
import { Fields, U16_MAX, U32_MAX } from "./fields.js";
import { bytesToHex, checkFnId, parseFnOnlyEvent } from "./instance.js";
import { base64Decode } from "./stream.js";
import { timeKindFromCode, type TimeKind } from "./types.js";

function checkUint(what: string, value: number, max: number): number {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw SdkError.invalidArgument(`${what} ${value} is not an unsigned integer up to ${max}`);
  }
  return value;
}

/** ` <key>=<hex>` for a payload; nothing for an empty one (the device reads an absent key as no data). */
function hexArg(key: string, bytes: Uint8Array | undefined): string {
  return bytes === undefined || bytes.length === 0 ? "" : ` ${key}=${bytesToHex(bytes)}`;
}

/**
 * The destination of a transfer: the 7-bit address of an I2C target
 * (`{ addr }`), the chip select of an SPI target (`{ cs }`), or none (an SPI
 * transfer without a CS).
 */
export type BusTarget = "none" | { addr: number } | { cs: number };

function targetArg(target: BusTarget): string {
  if (target === "none") return "";
  if ("addr" in target) {
    return ` addr=0x${checkUint("addr", target.addr, U16_MAX).toString(16).padStart(2, "0")}`;
  }
  return ` cs=${checkUint("cs", target.cs, 0xff)}`;
}

function unstickArg(unstick: boolean | undefined): string {
  return unstick === true ? " unstick=1" : "";
}

/** The answer of a transaction: `i2c read|write|write_read`, `spi xfer` and `bus xfer` (the form follows the kind of the instance). */
export interface XferResult {
  /** Bytes written (I2C); `null` for SPI, which does not report it. */
  wrote: number | null;
  /** Bytes read. */
  len: number;
  /** The bytes read; empty when `len` is 0. */
  data: Uint8Array;
  /** An I2C bus held low by a target was freed with clocks first (`unstuck=1`, after `unstick=1`). */
  unstuck: boolean;
}

/** Parse the answer of a transaction. */
export function parseXferResult(data: string): XferResult {
  const f = new Fields("transfer", data, ["len"], ["wrote", "data", "unstuck"]);
  const len = f.dec("len", U32_MAX);
  const bytes = f.opt("data") === undefined ? new Uint8Array(0) : f.hexBytes("data");
  if (bytes.length !== len) {
    throw SdkError.parse(`transfer announced len=${len} but carried ${bytes.length} bytes: ${data}`);
  }
  const unstuck = f.opt("unstuck");
  if (unstuck !== undefined && unstuck !== "1") throw f.invalid("unstuck");
  const wrote = f.opt("wrote");
  return {
    wrote: wrote === undefined ? null : f.decOf("wrote", wrote, U32_MAX),
    len,
    data: bytes,
    unstuck: unstuck === "1",
  };
}

/** `bus xfer <id> [addr=<a>|cs=<n>] [tx=<hex>] [rx=<n>] [unstick=1]`. */
export function busXferCommand(
  id: string,
  target: BusTarget,
  tx: Uint8Array | undefined,
  rx: number | undefined,
  unstick: boolean,
): string {
  let cmd = `bus xfer ${checkFnId(id)}${targetArg(target)}${hexArg("tx", tx)}`;
  if (rx !== undefined) cmd += ` rx=${checkUint("rx", rx, U32_MAX)}`;
  return cmd + unstickArg(unstick);
}

// ------------------------------------------------------------------ SPI

/** Limits of the SPI controller (`spi caps`). */
export interface SpiCaps {
  freqHzMin: number;
  freqHzMax: number;
  modeMax: number;
  bitsMin: number;
  bitsMax: number;
  csMax: number;
  csDelayMaxNs: number;
  xferMax: number;
  sampleMax: number;
}

/** Parse the `spi caps` answer. */
export function parseSpiCaps(data: string): SpiCaps {
  const f = new Fields("spi caps", data, [
    "freq_hz_min",
    "freq_hz_max",
    "mode_max",
    "bits_min",
    "bits_max",
    "cs_max",
    "cs_delay_max_ns",
    "xfer_max",
    "sample_max",
  ]);
  return {
    freqHzMin: f.dec("freq_hz_min", U32_MAX),
    freqHzMax: f.dec("freq_hz_max", U32_MAX),
    modeMax: f.dec("mode_max", 0xff),
    bitsMin: f.dec("bits_min", 0xff),
    bitsMax: f.dec("bits_max", 0xff),
    csMax: f.dec("cs_max", 0xff),
    csDelayMaxNs: f.dec("cs_delay_max_ns", U32_MAX),
    xferMax: f.dec("xfer_max", U32_MAX),
    sampleMax: f.dec("sample_max", 0xff),
  };
}

/** The order SPI words are shifted (`order=`). */
export type SpiBitOrder = "msb" | "lsb";
/** The level of an active chip select (`cs_pol=`). */
export type CsPolarity = "low" | "high";

/**
 * The keys of `spi cfg <id> [key=value]...`. `spi cfg` replaces the whole
 * configuration: a key left out takes its default (mode 0, 1 MHz, 8 bit words,
 * MSB first, CS active low, no extra CS time, sample 1).
 */
export interface SpiCfg {
  /** SPI mode 0 to 3. */
  mode?: number;
  /** SCK in Hz (1 kHz to 18.75 MHz; the device rounds down to `150 MHz / (4 n)`). */
  hz?: number;
  /** Word length 1 to 32. */
  bits?: number;
  order?: SpiBitOrder;
  csPol?: CsPolarity;
  /** Minimum time from CS to the first SCK edge, in nanoseconds. */
  csSetupNs?: number;
  /** Minimum time from the last SCK edge to CS release, in nanoseconds. */
  csHoldNs?: number;
  /** Receive sample position in PIO cycles, 0 or 1. */
  sample?: number;
}

/** The values `spi cfg` keeps. */
export interface SpiConfig {
  /** The SCK frequency the divider really gives. */
  hz: number;
  halfPeriodNs: number;
  csSetupNs: number;
  csHoldNs: number;
}

export function spiCfgCommand(id: string, cfg: SpiCfg): string {
  let cmd = `spi cfg ${checkFnId(id)}`;
  if (cfg.mode !== undefined) cmd += ` mode=${checkUint("mode", cfg.mode, 0xff)}`;
  if (cfg.hz !== undefined) cmd += ` hz=${checkUint("hz", cfg.hz, U32_MAX)}`;
  if (cfg.bits !== undefined) cmd += ` bits=${checkUint("bits", cfg.bits, 0xff)}`;
  if (cfg.order !== undefined) {
    if (cfg.order !== "msb" && cfg.order !== "lsb") {
      throw SdkError.invalidArgument(`spi order \`${String(cfg.order)}\` is not msb or lsb`);
    }
    cmd += ` order=${cfg.order}`;
  }
  if (cfg.csPol !== undefined) {
    if (cfg.csPol !== "low" && cfg.csPol !== "high") {
      throw SdkError.invalidArgument(`spi cs_pol \`${String(cfg.csPol)}\` is not low or high`);
    }
    cmd += ` cs_pol=${cfg.csPol}`;
  }
  if (cfg.csSetupNs !== undefined) cmd += ` cs_setup_ns=${checkUint("cs_setup_ns", cfg.csSetupNs, U32_MAX)}`;
  if (cfg.csHoldNs !== undefined) cmd += ` cs_hold_ns=${checkUint("cs_hold_ns", cfg.csHoldNs, U32_MAX)}`;
  if (cfg.sample !== undefined) cmd += ` sample=${checkUint("sample", cfg.sample, 0xff)}`;
  return cmd;
}

/** Parse the `spi cfg` answer. */
export function parseSpiConfig(data: string): SpiConfig {
  const f = new Fields("spi cfg", data, ["hz", "half_period_ns", "cs_setup_ns", "cs_hold_ns"]);
  return {
    hz: f.dec("hz", U32_MAX),
    halfPeriodNs: f.dec("half_period_ns", U32_MAX),
    csSetupNs: f.dec("cs_setup_ns", U32_MAX),
    csHoldNs: f.dec("cs_hold_ns", U32_MAX),
  };
}

export function spiXferCommand(
  id: string,
  cs: number | undefined,
  tx: Uint8Array | undefined,
  rx: number | undefined,
): string {
  let cmd = `spi xfer ${checkFnId(id)}`;
  if (cs !== undefined) cmd += ` cs=${checkUint("cs", cs, 0xff)}`;
  cmd += hexArg("tx", tx);
  if (rx !== undefined) cmd += ` rx=${checkUint("rx", rx, U32_MAX)}`;
  return cmd;
}

// ------------------------------------------------------------------ I2C

/** Limits of the I2C controller (`i2c caps`). */
export interface I2cCaps {
  freqHzMin: number;
  freqHzMax: number;
  addrMin: number;
  addrMax: number;
  writeMax: number;
  readMax: number;
  stretchMsMin: number;
  stretchMsMax: number;
  stretchMsDefault: number;
  /** Clock pulses `unstick=1` sends at most. */
  unstickClocks: number;
  /** The internal pull-ups can be switched (`pullup=1`). */
  pullup: boolean;
}

/** Parse the `i2c caps` answer. */
export function parseI2cCaps(data: string): I2cCaps {
  const f = new Fields("i2c caps", data, [
    "freq_hz_min",
    "freq_hz_max",
    "addr_min",
    "addr_max",
    "write_max",
    "read_max",
    "stretch_ms_min",
    "stretch_ms_max",
    "stretch_ms_default",
    "unstick_clocks",
    "pullup",
  ]);
  return {
    freqHzMin: f.dec("freq_hz_min", U32_MAX),
    freqHzMax: f.dec("freq_hz_max", U32_MAX),
    addrMin: f.dec("addr_min", 0xff),
    addrMax: f.dec("addr_max", 0xff),
    writeMax: f.dec("write_max", U32_MAX),
    readMax: f.dec("read_max", U32_MAX),
    stretchMsMin: f.dec("stretch_ms_min", U32_MAX),
    stretchMsMax: f.dec("stretch_ms_max", U32_MAX),
    stretchMsDefault: f.dec("stretch_ms_default", U32_MAX),
    unstickClocks: f.dec("unstick_clocks", U32_MAX),
    pullup: f.flag("pullup"),
  };
}

/** The keys of `i2c cfg <id> [key=value]...`; like SPI the command replaces the whole configuration. */
export interface I2cCfg {
  /** SCL in Hz (10 kHz to 1 MHz; the device rounds down). */
  hz?: number;
  /** Internal pull-ups on both pins (`pullup=on|off`). */
  pullup?: boolean;
  /** Longest clock stretch of one step in milliseconds (1 to 100). */
  stretchMs?: number;
}

/** The values `i2c cfg` keeps. */
export interface I2cConfig {
  /** The SCL frequency the divider really gives. */
  hz: number;
  sclLowNs: number;
  sclHighNs: number;
  setupNs: number;
  holdNs: number;
  pullup: boolean;
  stretchMs: number;
}

export function i2cCfgCommand(id: string, cfg: I2cCfg): string {
  let cmd = `i2c cfg ${checkFnId(id)}`;
  if (cfg.hz !== undefined) cmd += ` hz=${checkUint("hz", cfg.hz, U32_MAX)}`;
  if (cfg.pullup !== undefined) cmd += cfg.pullup ? " pullup=on" : " pullup=off";
  if (cfg.stretchMs !== undefined) cmd += ` stretch_ms=${checkUint("stretch_ms", cfg.stretchMs, U32_MAX)}`;
  return cmd;
}

/** Parse the `i2c cfg` answer. */
export function parseI2cConfig(data: string): I2cConfig {
  const f = new Fields("i2c cfg", data, [
    "hz",
    "scl_low_ns",
    "scl_high_ns",
    "setup_ns",
    "hold_ns",
    "pullup",
    "stretch_ms",
  ]);
  const pullup = f.raw("pullup");
  if (pullup !== "on" && pullup !== "off") throw f.invalid("pullup");
  return {
    hz: f.dec("hz", U32_MAX),
    sclLowNs: f.dec("scl_low_ns", U32_MAX),
    sclHighNs: f.dec("scl_high_ns", U32_MAX),
    setupNs: f.dec("setup_ns", U32_MAX),
    holdNs: f.dec("hold_ns", U32_MAX),
    pullup: pullup === "on",
    stretchMs: f.dec("stretch_ms", U32_MAX),
  };
}

export function i2cCommand(
  verb: "read" | "write" | "write_read",
  id: string,
  addr: number,
  tx: Uint8Array | undefined,
  rx: number | undefined,
  unstick: boolean,
): string {
  let cmd = `i2c ${verb} ${checkFnId(id)}${targetArg({ addr })}`;
  cmd += hexArg("tx", tx);
  if (rx !== undefined) cmd += ` rx=${checkUint("rx", rx, U32_MAX)}`;
  return cmd + unstickArg(unstick);
}

/** The answer of `i2c scan`: the addresses that acknowledged. */
export interface I2cScan {
  /** 7-bit addresses, ascending. */
  addrs: number[];
}

/** Parse the `i2c scan` answer: `count=<n> [addrs=<hex>,<hex>...]`. */
export function parseI2cScan(data: string): I2cScan {
  const f = new Fields("i2c scan", data, ["count"], ["addrs"]);
  const count = f.dec("count");
  const list = f.opt("addrs");
  const addrs =
    list === undefined
      ? []
      : list.split(",").map((a) => {
          if (!/^[0-9a-fA-F]{2}$/.test(a)) throw f.invalid("addrs");
          return Number.parseInt(a, 16);
        });
  if (addrs.length !== count) {
    throw SdkError.parse(`i2c scan announced count=${count} but listed ${addrs.length} addresses: ${data}`);
  }
  return { addrs };
}

// ----------------------------------------------------------------- UART

/** Limits of the UART controller (`uart caps`). */
export interface UartCaps {
  baudMin: number;
  baudMax: number;
  baudDefault: number;
  /** The one frame format (`8n1`). */
  format: string;
  /** Most bytes one `uart send` queues. */
  sendMax: number;
  /** Most bytes one `! UART_RX` line carries. */
  rxEventMax: number;
  /** Bytes the receive ring keeps between two polls. */
  rxRing: number;
}

/** Parse the `uart caps` answer. */
export function parseUartCaps(data: string): UartCaps {
  const f = new Fields("uart caps", data, [
    "baud_min",
    "baud_max",
    "baud_default",
    "format",
    "send_max",
    "rx_event_max",
    "rx_ring",
  ]);
  return {
    baudMin: f.dec("baud_min", U32_MAX),
    baudMax: f.dec("baud_max", U32_MAX),
    baudDefault: f.dec("baud_default", U32_MAX),
    format: f.raw("format"),
    sendMax: f.dec("send_max", U32_MAX),
    rxEventMax: f.dec("rx_event_max", U32_MAX),
    rxRing: f.dec("rx_ring", U32_MAX),
  };
}

/** The keys of `uart cfg <id> [baud=<n>] [format=<f>]`; like SPI the command replaces the whole configuration (115200, 8N1 for a key left out). */
export interface UartCfg {
  /** Baud rate, 300 to 1,000,000. */
  baud?: number;
  /**
   * The frame format. Only `8n1` is supported; another well-formed format is
   * answered `ERR OUT_OF_RANGE`, a malformed one `ERR BAD_PARAM`.
   */
  format?: string;
}

/** The values `uart cfg` keeps. */
export interface UartConfig {
  /** The baud rate the divider really gives. */
  baud: number;
  /** Difference to the requested rate in parts per million; negative is slow. */
  errorPpm: number;
  format: string;
  /** The instance has a TX pin. */
  tx: boolean;
  /** The instance has an RX pin. */
  rx: boolean;
}

export function uartCfgCommand(id: string, cfg: UartCfg): string {
  let cmd = `uart cfg ${checkFnId(id)}`;
  if (cfg.baud !== undefined) cmd += ` baud=${checkUint("baud", cfg.baud, U32_MAX)}`;
  if (cfg.format !== undefined) {
    if (cfg.format.length === 0 || /[\s=]/.test(cfg.format)) {
      throw SdkError.invalidArgument(`uart format \`${cfg.format}\` is not one word`);
    }
    cmd += ` format=${cfg.format}`;
  }
  return cmd;
}

/** Parse the `uart cfg` answer. */
export function parseUartConfig(data: string): UartConfig {
  const f = new Fields("uart cfg", data, ["baud", "error_ppm", "format", "tx", "rx"]);
  return {
    baud: f.dec("baud", U32_MAX),
    errorPpm: f.signed("error_ppm", -0x80000000, 0x7fffffff),
    format: f.raw("format"),
    tx: f.flag("tx"),
    rx: f.flag("rx"),
  };
}

/** `uart send <id> tx=<hex>`. */
export function uartSendCommand(id: string, tx: Uint8Array): string {
  return `uart send ${checkFnId(id)}${hexArg("tx", tx)}`;
}

/** Parse the `uart send` answer: the number of bytes queued. */
export function parseUartQueued(data: string): number {
  return new Fields("uart send", data, ["queued"]).dec("queued", U32_MAX);
}

/** `! UART_RX fn=<id> len=<n> [data=<hex>] lost=<n> framing=<n> [err=FRAMING]`: bytes the receiver took, with the losses since the last notice. */
export interface UartRx {
  function: string;
  /** The bytes received (at most 32 a line); empty when only an error is reported. */
  data: Uint8Array;
  /** Bytes the receive ring overwrote before they were taken. */
  lost: number;
  /** Frames with a low stop bit since the last notice. */
  framing: number;
  /** The line carries `err=FRAMING`. */
  framingError: boolean;
}

/** Parse the fields of a `! UART_RX` event (after the name). */
export function parseUartRx(rest: string): UartRx {
  const f = new Fields("UART_RX event", rest, ["fn", "len", "lost", "framing"], ["data", "err"]);
  const len = f.dec("len");
  const data = f.opt("data") === undefined ? new Uint8Array(0) : f.hexBytes("data");
  if (data.length !== len) {
    throw SdkError.parse(`UART_RX announced len=${len} but carried ${data.length} bytes: ${rest}`);
  }
  const err = f.opt("err");
  if (err !== undefined && err !== "FRAMING") throw f.invalid("err");
  return {
    function: f.raw("fn"),
    data,
    lost: f.dec("lost", U32_MAX),
    framing: f.dec("framing", U32_MAX),
    framingError: err === "FRAMING",
  };
}

/** Parse the fields of a `! UART_TX_DONE` event (after the name). */
export function parseUartTxDone(rest: string): string {
  return parseFnOnlyEvent("UART_TX_DONE event", rest);
}

// ------------------------------------------------- shared job vocabulary

/** How an on-board sequence or burst stands (`state=`). */
export type JobState = "running" | "done" | "error" | "aborted";

const JOB_STATES: readonly JobState[] = ["running", "done", "error", "aborted"];

function jobStateFromName(name: string): JobState | undefined {
  return JOB_STATES.find((s) => s === name);
}

/** The states an end notice can carry: not `running`. */
function jobEndStateFromName(name: string): JobState | undefined {
  const state = jobStateFromName(name);
  return state === "running" ? undefined : state;
}

/** Why a job was aborted (`cause=`): the host asked (`host`) or the safe state stopped it (`safe`: failsafe, watchdog, USB loss, `outputs reset`). */
export type AbortCause = "host" | "safe";

function parseAbortCause(f: Fields): AbortCause | null {
  const cause = f.opt("cause");
  if (cause === undefined) return null;
  if (cause === "host" || cause === "safe") return cause;
  throw f.invalid("cause");
}

/** What ended a sequence or burst in error (`err=` with its qualifier). */
export type BusFault =
  | { kind: "nak"; at: NakAt }
  | { kind: "timeout" }
  | { kind: "bus_stuck"; lines: StuckLines }
  | { kind: "arb_lost" }
  /** Any other error name (kept so a newer device is not refused). */
  | { kind: "other"; name: string };

function parseBusFault(f: Fields): BusFault | null {
  const err = f.opt("err");
  if (err === undefined) return null;
  switch (err) {
    case "NAK": {
      const at = parseNakAt(f.opt("at") ?? "");
      if (at === undefined) throw f.invalid("at");
      return { kind: "nak", at };
    }
    case "BUS_STUCK": {
      const lines = parseStuckLines(f.opt("lines"));
      if (lines === undefined) throw f.invalid("lines");
      return { kind: "bus_stuck", lines };
    }
    case "TIMEOUT":
      return { kind: "timeout" };
    case "ARB_LOST":
      return { kind: "arb_lost" };
    default:
      return { kind: "other", name: err };
  }
}

// ------------------------------------------------------------- sequences

/** A delay of a sequence (`wait us=<n>` / `wait ms=<n>`). */
export type SeqDelay = { us: number } | { ms: number };

/**
 * The condition of a `loop` (`until=`): the last transfer of the body was
 * acknowledged (`"ack"`), or `(byte[index] & mask) == (value & mask)` for it.
 */
export type SeqUntil = "ack" | { index: number; mask: number; value: number };

/**
 * One operation of a sequence, in the order of the wire. The nesting of
 * `repeat` and `loop` is given by `end` markers, as on the wire (the device
 * checks that they balance).
 */
export type SeqOp =
  /** `xfer [addr=<a>|cs=<n>] [tx=<hex>] [rx=<n>] [keep=1] [unstick=1]`; `keep` keeps the bus (no STOP / CS release) for the next transfer. */
  | { op: "xfer"; target?: BusTarget; tx?: Uint8Array; rx?: number; keep?: boolean; unstick?: boolean }
  /** `wait us=<n>` / `wait ms=<n>`. */
  | { op: "wait"; delay: SeqDelay }
  /** `set pin=<gp> level=<0|1>`: drive an output pin. */
  | { op: "set"; pin: number; level: boolean }
  /** `waitpin pin=<gp> level=<0|1> timeout_ms=<n>`. */
  | { op: "waitpin"; pin: number; level: boolean; timeoutMs: number }
  /** `repeat n=<count>` ... `end`. */
  | { op: "repeat"; n: number }
  /** `loop max=<n> timeout_ms=<n> until=<cond>` ... `end`. */
  | { op: "loop"; max: number; timeoutMs: number; until: SeqUntil }
  /** `end`: closes the innermost `repeat` or `loop`. */
  | { op: "end" };

function seqOpText(op: SeqOp): string {
  switch (op.op) {
    case "xfer": {
      let text = `xfer${targetArg(op.target ?? "none")}${hexArg("tx", op.tx)}`;
      if (op.rx !== undefined) text += ` rx=${checkUint("rx", op.rx, U32_MAX)}`;
      if (op.keep === true) text += " keep=1";
      return text + unstickArg(op.unstick);
    }
    case "wait":
      return "us" in op.delay
        ? `wait us=${checkUint("us", op.delay.us, U32_MAX)}`
        : `wait ms=${checkUint("ms", op.delay.ms, U32_MAX)}`;
    case "set":
      return `set pin=${checkUint("pin", op.pin, 0xff)} level=${op.level ? 1 : 0}`;
    case "waitpin":
      return `waitpin pin=${checkUint("pin", op.pin, 0xff)} level=${op.level ? 1 : 0} timeout_ms=${checkUint("timeout_ms", op.timeoutMs, U32_MAX)}`;
    case "repeat":
      return `repeat n=${checkUint("n", op.n, U32_MAX)}`;
    case "loop": {
      const until =
        op.until === "ack"
          ? "ack"
          : `data${checkUint("index", op.until.index, U32_MAX)}:0x${checkUint("mask", op.until.mask, U32_MAX).toString(16)}:0x${checkUint("value", op.until.value, U32_MAX).toString(16)}`;
      return `loop max=${checkUint("max", op.max, U32_MAX)} timeout_ms=${checkUint("timeout_ms", op.timeoutMs, U32_MAX)} until=${until}`;
    }
    case "end":
      return "end";
  }
}

/** The operations as one line of text (`xfer ... wait ...`). */
export function seqOpsText(ops: readonly SeqOp[]): string {
  return ops.map(seqOpText).join(" ");
}

export function seqCommand(sub: string, id: string, ops: readonly SeqOp[]): string {
  const cmd = `bus seq ${sub} ${checkFnId(id)}`;
  return ops.length === 0 ? cmd : `${cmd} ${seqOpsText(ops)}`;
}

/** The answer of `bus seq run`: what the check found. */
export interface SeqStarted {
  /** Operations of the sequence (`repeat`, `loop` and `end` count). */
  ops: number;
  /** Estimated run time in microseconds. */
  estUs: bigint;
  /** Bytes the sequence moves, repeats counted. */
  data: number;
}

/** Parse the `bus seq run` answer. */
export function parseSeqStarted(data: string): SeqStarted {
  const f = new Fields("bus seq run", data, ["ops", "est_us", "data"]);
  return { ops: f.dec("ops", U32_MAX), estUs: f.u64("est_us"), data: f.dec("data", U32_MAX) };
}

/** Parse the `bus seq abort` answer: the step the sequence was stopped at. */
export function parseSeqAborted(data: string): number {
  return new Fields("bus seq abort", data, ["step"]).dec("step", U32_MAX);
}

/** The outcome of a sequence that runs or ran. */
export interface SeqResult {
  state: JobState;
  /** Index of the operation the sequence is at or stopped at; the number of operations after a normal end. */
  step: number;
  ops: number;
  /** Bytes read so far. */
  bytes: number;
  /** What stopped the sequence in error. */
  fault: BusFault | null;
  /** Why it was aborted. */
  cause: AbortCause | null;
  /** Start time in device ticks, on the time base `kind`. */
  t0: bigint;
  /** End time; `null` while the sequence runs. */
  t1: bigint | null;
  kind: TimeKind;
  /** Offset of `data` in the bytes read. */
  offset: number;
  /** Bytes of this answer (`len=`). */
  len: number;
  data: Uint8Array;
}

/**
 * The answer of `bus seq result`: the sequence that is being collected
 * (`bus seq begin` / `add`: `{ building, ops }`), or the one that ran last.
 */
export type SeqStatus = { building: { ops: number } } | { result: SeqResult };

/** Parse the `bus seq result` answer. */
export function parseSeqStatus(data: string): SeqStatus {
  if (data.split(/\s+/)[0] === "state=building") {
    const f = new Fields("bus seq result", data, ["state", "ops"]);
    return { building: { ops: f.dec("ops", U32_MAX) } };
  }
  const f = new Fields(
    "bus seq result",
    data,
    ["state", "step", "ops", "bytes", "t0", "k", "offset", "len"],
    ["err", "at", "lines", "cause", "t1", "data"],
  );
  const len = f.dec("len", U32_MAX);
  const bytes = f.opt("data") === undefined ? new Uint8Array(0) : f.hexBytes("data");
  if (bytes.length !== len) {
    throw SdkError.parse(`bus seq result announced len=${len} but carried ${bytes.length} bytes: ${data}`);
  }
  const state = jobStateFromName(f.raw("state"));
  if (state === undefined) throw f.invalid("state");
  const kind = timeKindFromCode(f.dec("k", 0xff));
  if (kind === undefined) throw f.invalid("k");
  const t1 = f.opt("t1");
  return {
    result: {
      state,
      step: f.dec("step", U32_MAX),
      ops: f.dec("ops", U32_MAX),
      bytes: f.dec("bytes", U32_MAX),
      fault: parseBusFault(f),
      cause: parseAbortCause(f),
      t0: f.u64("t0"),
      t1: t1 === undefined ? null : f.u64Of("t1", t1),
      kind,
      offset: f.dec("offset", U32_MAX),
      len,
      data: bytes,
    },
  };
}

/** Limits of the on-board sequence (`bus seq caps`). */
export interface SeqCaps {
  opsMax: number;
  dataMax: number;
  estUsMax: bigint;
  /** Deepest nesting of `repeat` and `loop`. */
  depthMax: number;
  waitSlackUs: number;
  xferBaseUs: number;
  xferByteUs: number;
  /** Most bytes one `bus seq result` carries. */
  resultChunk: number;
}

/** Parse the `bus seq caps` answer. */
export function parseSeqCaps(data: string): SeqCaps {
  const f = new Fields("bus seq caps", data, [
    "ops_max",
    "data_max",
    "est_us_max",
    "depth_max",
    "wait_slack_us",
    "xfer_base_us",
    "xfer_byte_us",
    "result_chunk",
  ]);
  return {
    opsMax: f.dec("ops_max", U32_MAX),
    dataMax: f.dec("data_max", U32_MAX),
    estUsMax: f.u64("est_us_max"),
    depthMax: f.dec("depth_max", U32_MAX),
    waitSlackUs: f.dec("wait_slack_us", U32_MAX),
    xferBaseUs: f.dec("xfer_base_us", U32_MAX),
    xferByteUs: f.dec("xfer_byte_us", U32_MAX),
    resultChunk: f.dec("result_chunk", U32_MAX),
  };
}

/** `! SEQ_DONE fn=<id> state=<done|error|aborted>`: a sequence ended; read the outcome with `bus seq result`. */
export interface SeqDone {
  function: string;
  /** `done`, `error` or `aborted`. */
  state: JobState;
}

/** Parse the fields of a `! SEQ_DONE` event (after the name). */
export function parseSeqDone(rest: string): SeqDone {
  const f = new Fields("SEQ_DONE event", rest, ["fn", "state"]);
  const state = jobEndStateFromName(f.raw("state"));
  if (state === undefined) throw f.invalid("state");
  return { function: f.raw("fn"), state };
}

// ---------------------------------------------------------------- bursts

/** The direction of a burst (`dir=`). */
export type BurstDir = "rx" | "tx";

function parseBurstDir(f: Fields): BurstDir {
  const dir = f.raw("dir");
  if (dir === "rx" || dir === "tx") return dir;
  throw f.invalid("dir");
}

/** Limits of bulk transfers (`bus burst caps`). */
export interface BurstCaps {
  /** Bytes of the on-board burst buffer. */
  buf: number;
  /** Most bytes one burst moves. */
  lenMax: number;
  /** Most bytes of `tx=` a receive burst sends first. */
  prefixMax: number;
  /** Most data bytes of one `! BD` block. */
  blockData: number;
  linesPerPoll: number;
  /** Time without progress after which a burst ends in error. */
  stallTimeoutUs: number;
}

/** Parse the `bus burst caps` answer. */
export function parseBurstCaps(data: string): BurstCaps {
  const f = new Fields("bus burst caps", data, [
    "buf",
    "len_max",
    "prefix_max",
    "block_data",
    "lines_per_poll",
    "stall_timeout_us",
  ]);
  return {
    buf: f.dec("buf", U32_MAX),
    lenMax: f.dec("len_max", U32_MAX),
    prefixMax: f.dec("prefix_max", U32_MAX),
    blockData: f.dec("block_data", U32_MAX),
    linesPerPoll: f.dec("lines_per_poll", U32_MAX),
    stallTimeoutUs: f.dec("stall_timeout_us", U32_MAX),
  };
}

/** The answer of `bus burst rx`: the burst is open. */
export interface BurstRxStarted {
  len: number;
  /** Bytes of the on-board buffer. */
  buf: number;
}

/** Parse the `bus burst rx` answer. */
export function parseBurstRxStarted(data: string): BurstRxStarted {
  const f = new Fields("bus burst rx", data, ["len", "buf"]);
  return { len: f.dec("len", U32_MAX), buf: f.dec("buf", U32_MAX) };
}

/** The answer of `bus burst tx`: the burst is open. */
export interface BurstTxStarted {
  len: number;
  /** Free bytes of the on-board buffer. */
  free: number;
}

/** Parse the `bus burst tx` answer. */
export function parseBurstTxStarted(data: string): BurstTxStarted {
  const f = new Fields("bus burst tx", data, ["len", "free"]);
  return { len: f.dec("len", U32_MAX), free: f.dec("free", U32_MAX) };
}

/** The answer of `bus burst stat`. */
export interface BurstStat {
  state: JobState;
  dir: BurstDir;
  len: number;
  /** Bytes moved on the bus. */
  bytes: number;
  /** Bytes the device could not deliver. */
  lost: number;
  blocks: number;
  /** Times the clock was stopped. */
  stalls: number;
  buffered: number;
  fault: BusFault | null;
  cause: AbortCause | null;
}

/** Parse the `bus burst stat` answer. */
export function parseBurstStat(data: string): BurstStat {
  const f = new Fields(
    "bus burst stat",
    data,
    ["state", "dir", "len", "bytes", "lost", "blocks", "stalls", "buffered"],
    ["err", "at", "lines", "cause"],
  );
  const state = jobStateFromName(f.raw("state"));
  if (state === undefined) throw f.invalid("state");
  return {
    state,
    dir: parseBurstDir(f),
    len: f.dec("len", U32_MAX),
    bytes: f.dec("bytes", U32_MAX),
    lost: f.dec("lost", U32_MAX),
    blocks: f.dec("blocks", U32_MAX),
    stalls: f.dec("stalls", U32_MAX),
    buffered: f.dec("buffered", U32_MAX),
    fault: parseBusFault(f),
    cause: parseAbortCause(f),
  };
}

/** Parse the answer of `bus burst data` (`free=<n>`). */
export function parseBurstFree(data: string): number {
  return new Fields("bus burst data", data, ["free"]).dec("free", U32_MAX);
}

/** Parse the answer of `bus burst abort` (`bytes=<n>`). */
export function parseBurstBytes(data: string): number {
  return new Fields("bus burst abort", data, ["bytes"]).dec("bytes", U32_MAX);
}

export function burstCommand(
  sub: "rx" | "tx",
  id: string,
  target: BusTarget,
  len: number,
  tx: Uint8Array | undefined,
  unstick: boolean,
): string {
  let cmd = `bus burst ${sub} ${checkFnId(id)}${targetArg(target)}`;
  cmd += ` len=${checkUint("len", len, U32_MAX)}`;
  cmd += hexArg("tx", tx);
  return cmd + unstickArg(unstick);
}

/**
 * `! BURST_DONE fn=<id> state=<done|error|aborted> dir=<rx|tx> bytes=<n>
 * lost=<n> blocks=<n> stalls=<n>`: a burst ended. The notice of a receive burst
 * comes after its last block.
 */
export interface BurstDone {
  function: string;
  state: JobState;
  dir: BurstDir;
  /** Bytes moved on the bus. */
  bytes: number;
  /** Bytes the device could not deliver; 0 for `done`. */
  lost: number;
  blocks: number;
  stalls: number;
}

/** Parse the fields of a `! BURST_DONE` event (after the name). */
export function parseBurstDone(rest: string): BurstDone {
  const f = new Fields("BURST_DONE event", rest, [
    "fn",
    "state",
    "dir",
    "bytes",
    "lost",
    "blocks",
    "stalls",
  ]);
  const state = jobEndStateFromName(f.raw("state"));
  if (state === undefined) throw f.invalid("state");
  return {
    function: f.raw("fn"),
    state,
    dir: parseBurstDir(f),
    bytes: f.dec("bytes", U32_MAX),
    lost: f.dec("lost", U32_MAX),
    blocks: f.dec("blocks", U32_MAX),
    stalls: f.dec("stalls", U32_MAX),
  };
}

/** Version of the burst data block this decoder reads. */
const BD_VERSION = 1;
/** `flags` bit 0: the clock was stopped after the previous block. */
const BD_FLAG_STALL = 0x01;
/** `flags` bit 1: the last block of the burst. */
const BD_FLAG_END = 0x02;
/** Most data bytes of one block. */
const BD_DATA_MAX = 377;

/**
 * One `! BD <base64>` data block of a receive burst (docs/30-usb-protocol.md
 * section 13.6a). Decoding a block checks only the block itself; it does not
 * judge the stream. The host does that with a `BurstReceiver`: a `seq` that
 * does not follow, an `offset` that does not continue the previous block, a
 * block after `end`, or a `! BURST_DONE` that disagrees is a loss.
 */
export interface BurstBlock {
  /** Block number, from 0 for each burst. */
  seq: number;
  /** Position of the first data byte in the burst. */
  offset: number;
  /** The clock was stopped after the previous block. */
  stall: boolean;
  /** The last block of the burst. */
  end: boolean;
  /** 1 to 377 bytes. */
  data: Uint8Array;
}

function bdCorrupt(msg: string): SdkError {
  return SdkError.parse(`corrupt ! BD block: ${msg}`);
}

/** Decode the bytes of one data block. Strict: the version, the reserved flag bits and the data length are checked. */
export function decodeBurstBlock(bytes: Uint8Array): BurstBlock {
  if (bytes.length === 0) throw bdCorrupt("empty block");
  const head = bytes[0];
  if (head >> 4 !== BD_VERSION) throw bdCorrupt(`version ${head >> 4}`);
  const flags = head & 0x0f;
  if ((flags & ~(BD_FLAG_STALL | BD_FLAG_END)) !== 0) {
    throw bdCorrupt(`reserved flag bits 0x${flags.toString(16)}`);
  }
  if (bytes.length < 7) throw bdCorrupt("block ends inside the header");
  const data = bytes.slice(7);
  if (data.length === 0 || data.length > BD_DATA_MAX) {
    throw bdCorrupt(`${data.length} data bytes, expected 1 to ${BD_DATA_MAX}`);
  }
  return {
    seq: bytes[1] | (bytes[2] << 8),
    offset: (bytes[3] | (bytes[4] << 8) | (bytes[5] << 16) | (bytes[6] << 24)) >>> 0,
    stall: (flags & BD_FLAG_STALL) !== 0,
    end: (flags & BD_FLAG_END) !== 0,
    data,
  };
}

/** Decode the text after `BD ` of a `! BD` push line (the base64). */
export function decodeBurstPayload(base64: string): BurstBlock {
  return decodeBurstBlock(base64Decode(base64.trim()));
}

/**
 * What a `BurstReceiver` found wrong with a receive burst: each one is a loss
 * the host has to report (SPEC-P3-BURST-003 AC2). `kind` is the word
 * `~ expect_burst loss=` uses in the golden transcripts.
 */
export type BurstLoss =
  /** A `! BD` line that did not decode: the block is lost. */
  | { kind: "malformed" }
  /** The block number does not follow the one before: blocks are missing or repeated. */
  | { kind: "seq_gap"; expected: number; got: number }
  /** The block does not start where the one before ended. */
  | { kind: "offset_gap"; expected: number; got: number }
  /** A block after the one that said it was the last. */
  | { kind: "after_end" }
  /** The `! BURST_DONE` tells more than arrived, or the last block (or the notice itself) never came. */
  | { kind: "incomplete"; expected: number; got: number }
  /** The device itself could not deliver `bytes` bytes. */
  | { kind: "lost"; bytes: number }
  /** The burst did not end `done`. */
  | { kind: "not_done"; state: JobState };

/** The word of the golden transcripts for a loss. */
export function burstLossName(loss: BurstLoss): BurstLoss["kind"] {
  return loss.kind;
}

/** The outcome of a `BurstReceiver` step: the value, or the loss. */
export type BurstOutcome<T> = { ok: true; value: T } | { ok: false; loss: BurstLoss };

/**
 * The host side of one receive burst (docs/30-usb-protocol.md section 13.6a,
 * SPEC-P3-BURST AC2). It takes the `! BD` blocks in the order they arrive and
 * the `! BURST_DONE` notice after them, and says whether the burst arrived
 * whole. A loss stays: after it no later block is accepted as data. The SDK
 * does not feed it by itself; the code that starts a `busBurstRx` makes a new
 * receiver and passes it every `burst_data` push event and the `burst_done`
 * that follows (one burst runs at a time on a device).
 */
export class BurstReceiver {
  private nextSeq = 0;
  private nextOffset = 0;
  private blocks = 0;
  private ended = false;
  private failed: BurstLoss | null = null;

  /** Bytes accepted so far. */
  get bytes(): number {
    return this.nextOffset;
  }

  /**
   * The first loss found so far, if any. It does not include a missing last
   * block or notice: only `finish` can tell.
   */
  loss(): BurstLoss | null {
    return this.failed;
  }

  private fail<T>(loss: BurstLoss): BurstOutcome<T> {
    this.failed = loss;
    return { ok: false, loss };
  }

  /**
   * A `! BD` line arrived but did not decode (the transport reports it as a
   * `corrupt` loss): the burst has a hole. The first loss stays the one reported.
   */
  malformed(): BurstLoss {
    this.failed ??= { kind: "malformed" };
    return this.failed;
  }

  /** Take the next block and return its data, or the loss this block shows (or the one found before: after a loss no block is data). */
  accept(block: BurstBlock): BurstOutcome<Uint8Array> {
    if (this.failed !== null) return { ok: false, loss: this.failed };
    if (this.ended) return this.fail({ kind: "after_end" });
    if (block.seq !== this.nextSeq) {
      return this.fail({ kind: "seq_gap", expected: this.nextSeq, got: block.seq });
    }
    if (block.offset !== this.nextOffset) {
      return this.fail({ kind: "offset_gap", expected: this.nextOffset, got: block.offset });
    }
    const next = this.nextOffset + block.data.length;
    if (next > U32_MAX) return this.fail({ kind: "malformed" });
    this.nextOffset = next;
    this.nextSeq = (this.nextSeq + 1) & 0xffff;
    this.blocks = Math.min(this.blocks + 1, U32_MAX);
    this.ended = block.end;
    return { ok: true, value: block.data };
  }

  /**
   * Judge the whole burst against its `! BURST_DONE`: every byte and every
   * block the device says it sent arrived, the last one said so, the device
   * lost nothing and the burst ended `done`. The value is the number of bytes.
   */
  finish(done: BurstDone): BurstOutcome<number> {
    if (this.failed !== null) return { ok: false, loss: this.failed };
    if (done.state !== "done") return { ok: false, loss: { kind: "not_done", state: done.state } };
    if (done.lost !== 0) return { ok: false, loss: { kind: "lost", bytes: done.lost } };
    if (done.bytes !== this.nextOffset || done.blocks !== this.blocks || !this.ended) {
      return { ok: false, loss: { kind: "incomplete", expected: done.bytes, got: this.nextOffset } };
    }
    return { ok: true, value: this.nextOffset };
  }
}
