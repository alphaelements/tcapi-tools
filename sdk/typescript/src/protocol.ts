/**
 * Command builders and typed response parsers for the v2 CDC text protocol.
 * Pure functions (no I/O) — every parser is unit-testable without a device.
 * Mirrors `sdk/rust/src/protocol.rs`.
 *
 * Parsers are strict (R-P6): a response must carry exactly the documented
 * keys, no more and no fewer, and numbers must be in range. Anything else is
 * an `SdkError` with code `Parse`, never a silently defaulted value.
 */

import { SdkError } from "./errors.js";
import { decodeTsPayload } from "./stream.js";
import {
  MAX_EXCLUSIVE_GROUPS,
  PROTO_VERSION,
  WDOG_MAX_MS,
  WDOG_MIN_MS,
  checkDioMask,
  failsafeCauseFromName,
  hex8,
  patternStepToText,
  resetCauseFromName,
  startDropReasonFromName,
  syncServoFromName,
  timeKindFromCode,
  validatePinMap,
  type Capabilities,
  type EdgeMode,
  type IoState,
  type MapView,
  type Pads,
  type PatternMode,
  type PatternState,
  type PatternStatus,
  type PatternStep,
  type PinMap,
  type PushEvent,
  type ResetInfo,
  type SafetyConfig,
  type SafetyState,
  type SyncStart,
  type SyncStatus,
  type TimestampEvent,
  type TsStatus,
  type VersionInfo,
} from "./types.js";

/** Longest request line the device accepts, excluding the CR/LF terminator (R-T1). */
export const MAX_LINE_BYTES = 256;

/** Most events one `ts get` response carries (a response is limited by the device line buffer). */
export const MAX_TS_GET_EVENTS = 63;

/** The map version `map get` reports and `map stage` speaks. */
export const MAP_VERSION = 3;

const U8_MAX = 0xff;
const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;
const U64_MAX = 0xffffffffffffffffn;

/** A single response line, classified. */
export type Response =
  | { kind: "ok"; data: string }
  | { kind: "err"; code: string }
  | { kind: "push"; payload: string };

/** Classify one response line. Trailing CR/LF is tolerated. */
export function parseResponse(line: string): Response {
  const trimmed = line.replace(/[\r\n]+$/, "");
  if (trimmed === "OK") return { kind: "ok", data: "" };
  if (trimmed.startsWith("OK ")) return { kind: "ok", data: trimmed.slice(3) };
  if (trimmed.startsWith("ERR ")) return { kind: "err", code: trimmed.slice(4) };
  if (trimmed.startsWith("! ")) return { kind: "push", payload: trimmed.slice(2) };
  throw SdkError.parse(`unexpected response line: ${trimmed}`);
}

/** Extract the data of an `ok` response, mapping `err` names to typed errors. */
export function okData(response: Response): string {
  switch (response.kind) {
    case "ok":
      return response.data;
    case "err":
      throw SdkError.fromErrorCode(response.code);
    case "push":
      throw SdkError.parse(
        `unexpected push event in response position: ! ${response.payload}`,
      );
  }
}

/**
 * Extract `count=N` from the header of a counted multi-line response
 * (`ts get`, `help`). Returns `null` when the response carries no `count=`
 * (a single-line response); an invalid value is a parse error.
 */
export function parseCountField(okDataStr: string): number | null {
  const part = okDataStr.split(/\s+/).find((p) => p.startsWith("count="));
  if (part === undefined) return null;
  const value = part.slice("count=".length);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw SdkError.parse(`invalid count= value: ${okDataStr}`);
  }
  return Number(value);
}

// --- key=value field parsing ---

/**
 * The `key=value` fields of one response, checked against the exact key set
 * the protocol documents for it.
 */
class Fields {
  private readonly pairs = new Map<string, string>();

  /**
   * Split `data` into `key=value` tokens. Every key in `keys` must be present
   * exactly once and no other key may appear (order is free).
   */
  constructor(
    private readonly ctx: string,
    private readonly data: string,
    keys: readonly string[],
  ) {
    for (const token of data.split(/\s+/).filter((t) => t.length > 0)) {
      const idx = token.indexOf("=");
      if (idx < 0) throw this.error(`token without '=' (${token})`);
      const key = token.slice(0, idx);
      if (!keys.includes(key)) throw this.error(`unexpected key ${key}=`);
      if (this.pairs.has(key)) throw this.error(`duplicate key ${key}=`);
      this.pairs.set(key, token.slice(idx + 1));
    }
    const missing = keys.find((k) => !this.pairs.has(k));
    if (missing !== undefined) throw this.error(`missing ${missing}= field`);
  }

  private error(msg: string): SdkError {
    return SdkError.parse(`${msg} in ${this.ctx}: ${this.data}`);
  }

  invalid(key: string): SdkError {
    return SdkError.parse(`invalid ${key}= value in ${this.ctx}: ${this.data}`);
  }

  raw(key: string): string {
    const value = this.pairs.get(key);
    if (value === undefined) throw this.invalid(key);
    return value;
  }

  /** Plain decimal integer in `0..=max`. */
  dec(key: string, max: number = Number.MAX_SAFE_INTEGER): number {
    const raw = this.raw(key);
    if (!/^\d+$/.test(raw)) throw this.invalid(key);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value > max) throw this.invalid(key);
    return value;
  }

  /** Plain decimal integer in `0..=u64::MAX`, exact. */
  u64(key: string): bigint {
    const raw = this.raw(key);
    if (!/^\d+$/.test(raw)) throw this.invalid(key);
    const value = BigInt(raw);
    if (value > U64_MAX) throw this.invalid(key);
    return value;
  }

  /** Mask or bit value: `0x` hex (canonical) or decimal, as a u32. */
  mask(key: string): number {
    const raw = this.raw(key);
    const ok = /^0[xX][0-9a-fA-F]+$/.test(raw) || /^\d+$/.test(raw);
    const value = ok ? Number(raw) : Number.NaN;
    if (!Number.isInteger(value) || value > U32_MAX) throw this.invalid(key);
    return value;
  }

  /** `0` or `1`. */
  flag(key: string): boolean {
    switch (this.raw(key)) {
      case "0":
        return false;
      case "1":
        return true;
      default:
        throw this.invalid(key);
    }
  }
}

// --- version ---

/**
 * Parse `fw=0.1.3 proto=2`. The protocol number is returned as reported;
 * callers decide whether it is supported (`PROTO_VERSION`).
 */
export function parseVersion(data: string): VersionInfo {
  const f = new Fields("version", data, ["fw", "proto"]);
  const fw = f.raw("fw");
  const nums = fw.split(".");
  if (nums.length !== 3 || !nums.every((n) => /^\d+$/.test(n) && Number(n) <= U8_MAX)) {
    throw SdkError.parse(`invalid fw= value in version: ${data}`);
  }
  const [major, minor, patch] = nums.map(Number);
  return { major, minor, patch, protocolVersion: f.dec("proto", U8_MAX) };
}

/**
 * Fail with UnsupportedFirmware unless the device speaks the one protocol this
 * SDK is built for (`proto=2`).
 */
export function assertSupportedProtocol(version: VersionInfo): void {
  if (version.protocolVersion !== PROTO_VERSION) {
    throw SdkError.unsupportedFirmware(
      `unsupported protocol proto=${version.protocolVersion} (this SDK speaks proto=${PROTO_VERSION})`,
    );
  }
}

// --- caps ---

/**
 * Parse `dio=25 out=0 in=25 tick_hz=150000000 pattern_tick_hz=5000000
 * pattern=256 ring=16384 sync_period_min=1000 sync_period_max=1500000000
 * feat=0x000001ff evbuf=16384 warp_max=1500000000`.
 */
export function parseCaps(data: string): Capabilities {
  const f = new Fields("caps", data, [
    "dio",
    "out",
    "in",
    "tick_hz",
    "pattern_tick_hz",
    "pattern",
    "ring",
    "sync_period_min",
    "sync_period_max",
    "feat",
    "evbuf",
    "warp_max",
  ]);
  return {
    dio: f.dec("dio", U8_MAX),
    out: f.dec("out", U8_MAX),
    in: f.dec("in", U8_MAX),
    tickHz: f.dec("tick_hz", U32_MAX),
    patternTickHz: f.dec("pattern_tick_hz", U32_MAX),
    patternMax: f.dec("pattern", U16_MAX),
    ring: f.dec("ring", U32_MAX),
    syncPeriodMin: f.dec("sync_period_min", U32_MAX),
    syncPeriodMax: f.dec("sync_period_max", U32_MAX),
    features: f.mask("feat"),
    evbuf: f.dec("evbuf", U32_MAX),
    warpMax: f.dec("warp_max", U32_MAX),
  };
}

// --- info / ping ---

/** Parse `uid=0123456789ABCDEF devnum=42`. devnum 255 (unassigned) maps to `null`. */
export function parseInfo(data: string): { uid: string; deviceNumber: number | null } {
  const f = new Fields("info", data, ["uid", "devnum"]);
  const uid = f.raw("uid");
  if (!/^[0-9a-fA-F]{16}$/.test(uid)) {
    throw SdkError.parse(`invalid uid= value in info: ${data}`);
  }
  const devnum = f.dec("devnum", U8_MAX);
  return { uid, deviceNumber: devnum === 255 ? null : devnum };
}

/** Parse the `ping` response `pong=<u32>`. */
export function parsePong(data: string): number {
  return new Fields("ping", data, ["pong"]).dec("pong", U32_MAX);
}

// --- map ---

/**
 * Parse the `map get` response `v=3 fn_count=0 flags=0x00 dir=... edge=...` and
 * validate it (R-M1): a device reporting an invalid or non-v3 map is an error,
 * not a value.
 */
export function parseMap(data: string): MapView {
  const f = new Fields("map", data, [
    "v",
    "fn_count",
    "flags",
    "dir",
    "pu",
    "pd",
    "def",
    "opol",
    "ipol",
    "edge",
  ]);
  const version = f.dec("v", U8_MAX);
  if (version !== MAP_VERSION) {
    throw SdkError.parse(`unsupported map version v=${version} in map: ${data}`);
  }
  const flags = f.mask("flags");
  if (flags > U8_MAX) throw SdkError.parse(`invalid flags= value in map: ${data}`);
  const pins: PinMap = {
    flags,
    direction: f.mask("dir"),
    pullUp: f.mask("pu"),
    pullDown: f.mask("pd"),
    outDefault: f.mask("def"),
    outPolarity: f.mask("opol"),
    inPolarity: f.mask("ipol"),
    edge: f.mask("edge"),
  };
  try {
    validatePinMap(pins);
  } catch (err) {
    throw SdkError.parse(
      `device reported an invalid map (${err instanceof Error ? err.message : err}): ${data}`,
    );
  }
  return { pins, fnCount: f.dec("fn_count", U16_MAX) };
}

// --- read / write / state ---

/** Parse the `read` response `in=0x00000005`. */
export function parseRead(data: string): number {
  return new Fields("read", data, ["in"]).mask("in");
}

/** Parse the `state` response `in=0x00000000 out=0x00000005`. */
export function parseState(data: string): IoState {
  const f = new Fields("state", data, ["in", "out"]);
  return { inputs: f.mask("in"), outputs: f.mask("out") };
}

/**
 * Build the `write <values> <mask>` command. The mask must stay within the DIO
 * pins (R-PIN2); value bits outside the mask are ignored by the device (golden
 * io.txt), so `values` only has to be a u32.
 */
export function writeCommand(values: number, mask: number): string {
  if (!Number.isInteger(values) || values < 0 || values > U32_MAX) {
    throw SdkError.invalidArgument(`write values ${values} is not an unsigned 32-bit integer`);
  }
  checkDioMask("write mask", mask);
  return `write 0x${values.toString(16)} 0x${mask.toString(16)}`;
}

// --- pattern ---

/**
 * Build the `pattern add` command lines for `steps`. Steps are packed
 * greedily so every line stays within `MAX_LINE_BYTES`; each line is applied
 * atomically by the device (R-PT3). Every step is validated first, so nothing
 * is produced for a bad pattern.
 */
export function patternAddCommands(steps: readonly PatternStep[]): string[] {
  if (steps.length === 0) {
    throw SdkError.invalidArgument("pattern must have at least one step");
  }
  const prefix = "pattern add";
  const texts = steps.map(patternStepToText);
  const lines: string[] = [];
  let line = prefix;
  for (const text of texts) {
    // +1 for the separating space.
    if (line.length + 1 + text.length > MAX_LINE_BYTES) {
      lines.push(line);
      line = prefix;
    }
    line += ` ${text}`;
  }
  lines.push(line);
  return lines;
}

/** Parse the `pattern add` response `total=<n>`: steps now in the buffer. */
export function parsePatternTotal(data: string): number {
  return new Fields("pattern add", data, ["total"]).dec("total", U16_MAX);
}

/**
 * Build the `pattern run` command string. `once` plays one pass (the repeat is
 * ignored); `loop` requires a repeat of 1-65535.
 */
export function patternRunCommand(mode: PatternMode, repeat: number): string {
  if (mode === "once") return "pattern run once";
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > U16_MAX) {
    throw SdkError.invalidArgument(`loop repeat ${repeat} is outside 1-${U16_MAX}`);
  }
  return `pattern run loop ${repeat}`;
}

const PATTERN_STATES: readonly PatternState[] = ["idle", "loaded", "running", "done"];

/** Parse `state=running step=5 loops=3 total=40`. */
export function parsePatternStatus(data: string): PatternStatus {
  const f = new Fields("pattern status", data, ["state", "step", "loops", "total"]);
  const state = PATTERN_STATES.find((s) => s === f.raw("state"));
  if (state === undefined) throw SdkError.parse(`unknown pattern state: ${f.raw("state")}`);
  return {
    state,
    step: f.dec("step", U16_MAX),
    loops: f.dec("loops", U16_MAX),
    total: f.dec("total", U16_MAX),
  };
}

// --- timestamp ---

/** Build the `ts arm` command: a non-zero mask within the DIO pins (R-PIN2). */
export function tsArmCommand(mask: number, mode: EdgeMode): string {
  checkDioMask("ts arm mask", mask);
  if (mask === 0) throw SdkError.invalidArgument("ts arm mask must not be 0");
  return `ts arm 0x${mask.toString(16)} ${mode}`;
}

/** Build the `ts get <max>` command; `max` is 1-63 (R-TS3). */
export function tsGetCommand(maxEvents: number): string {
  if (!Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > MAX_TS_GET_EVENTS) {
    throw SdkError.invalidArgument(`ts get max ${maxEvents} is outside 1-${MAX_TS_GET_EVENTS}`);
  }
  return `ts get ${maxEvents}`;
}

/** Parse the `ts status` response `armed=1 pending=2 overflow=0 maxused=2`. */
export function parseTsStatus(data: string): TsStatus {
  const f = new Fields("ts status", data, ["armed", "pending", "overflow", "maxused"]);
  return {
    armed: f.flag("armed"),
    pending: f.dec("pending", U32_MAX),
    overflow: f.flag("overflow"),
    maxused: f.dec("maxused", U32_MAX),
  };
}

/**
 * Parse the header of a `ts get` response, `count=3 overflow=0`, into the
 * number of event lines that follow and the ring-overflow flag. A count above
 * `MAX_TS_GET_EVENTS` cannot be a legal response and is a parse error (the
 * caller also checks it against the `max` it asked for).
 */
export function parseTsGetHeader(data: string): { count: number; overflow: boolean } {
  const f = new Fields("ts get", data, ["count", "overflow"]);
  const count = f.dec("count", U32_MAX);
  if (count > MAX_TS_GET_EVENTS) throw f.invalid("count");
  return { count, overflow: f.flag("overflow") };
}

/**
 * Parse one `ts get` event line: `in=0x00000001 t=150000 k=1` (surrounding
 * whitespace, including the two leading spaces of a continuation line, is
 * ignored).
 */
export function parseTsEventLine(line: string): TimestampEvent {
  const f = new Fields("ts event", line.trim(), ["in", "t", "k"]);
  const kind = timeKindFromCode(f.dec("k", U8_MAX));
  if (kind === undefined) throw f.invalid("k");
  return { inputs: f.mask("in"), ticks: f.u64("t"), kind };
}

// --- sync ---

function checkU32(what: string, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > U32_MAX) {
    throw SdkError.invalidArgument(`${what} ${value} is not a u32`);
  }
}

/**
 * Build `sync master [<periodTick>]`. The range is the device's (`caps`
 * `syncPeriodMin`..`syncPeriodMax`); the SDK leaves the check to the device,
 * which answers `ERR BAD_PARAM`.
 */
export function syncMasterCommand(periodTick?: number): string {
  if (periodTick === undefined) return "sync master";
  checkU32("sync master period", periodTick);
  return `sync master ${periodTick}`;
}

/** Build `sync period [<ticks>]`: a read without an argument, a set with one. */
export function syncPeriodCommand(periodTick?: number): string {
  if (periodTick === undefined) return "sync period";
  checkU32("sync period", periodTick);
  return `sync period ${periodTick}`;
}

/** Parse the `sync period` response `period_tick=150000`. */
export function parseSyncPeriod(data: string): number {
  return new Fields("sync period", data, ["period_tick"]).dec("period_tick", U32_MAX);
}

/**
 * Build `sync start_at <time> [loop <repeat>]`: start the loaded pattern when
 * the global time reaches `time` (ticks, a u64). `once` is sent without a
 * repeat count (the device ignores one); `loop` needs 1-65535.
 */
export function syncStartAtCommand(time: number | bigint, mode: PatternMode, repeat = 0): string {
  const wide = typeof time === "bigint" ? time : Number.isSafeInteger(time) ? BigInt(time) : -1n;
  if (wide < 0n || wide > U64_MAX) {
    throw SdkError.invalidArgument(`sync start_at time ${time} is not a u64`);
  }
  if (mode === "once") return `sync start_at ${wide}`;
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > U16_MAX) {
    throw SdkError.invalidArgument(`sync start_at loop needs a repeat of 1-${U16_MAX}`);
  }
  return `sync start_at ${wide} loop ${repeat}`;
}

/**
 * Parse the `sync status` response `state=locked gen=1 freq_ppm=+0.0000
 * residual_tick=+0 holdover_ms=0 period_tick=150000 seen_tick=150000
 * start=idle`; a dropped start adds `start_reason=<reason>`.
 */
export function parseSyncStatus(data: string): SyncStatus {
  const hasReason = data.split(/\s+/).some((t) => t.startsWith("start_reason="));
  const keys = [
    "state",
    "gen",
    "freq_ppm",
    "residual_tick",
    "holdover_ms",
    "period_tick",
    "seen_tick",
    "start",
  ];
  const f = new Fields("sync status", data, hasReason ? [...keys, "start_reason"] : keys);
  const state = syncServoFromName(f.raw("state"));
  if (state === undefined) throw f.invalid("state");
  const startName = f.raw("start");
  let start: SyncStart;
  if (startName === "dropped") {
    if (!hasReason) throw f.invalid("start");
    const reason = startDropReasonFromName(f.raw("start_reason"));
    if (reason === undefined) throw f.invalid("start_reason");
    start = { state: "dropped", reason };
  } else if (
    !hasReason &&
    (startName === "idle" ||
      startName === "scheduled" ||
      startName === "armed" ||
      startName === "started")
  ) {
    start = { state: startName };
  } else {
    // An unknown name, or a reason on a start that did not drop.
    throw f.invalid("start");
  }
  const ppm = f.raw("freq_ppm");
  const residual = f.raw("residual_tick");
  if (!/^[+-]?\d+\.\d+$/.test(ppm)) throw f.invalid("freq_ppm");
  const residualValue = Number(residual);
  if (!/^[+-]?\d+$/.test(residual) || residualValue < -(2 ** 31) || residualValue >= 2 ** 31) {
    throw f.invalid("residual_tick");
  }
  return {
    state,
    generation: f.dec("gen", U8_MAX),
    freqPpm: Number(ppm),
    residualTick: residualValue,
    holdoverMs: f.dec("holdover_ms", U32_MAX),
    periodTick: f.dec("period_tick", U32_MAX),
    seenTick: f.dec("seen_tick", U32_MAX),
    start,
  };
}

// --- safety functions ---

/**
 * `wdog <ms>`: `0` disables the watchdog, `100..=10000` enables it. Any other
 * value is refused before sending (the device would answer `BAD_PARAM`).
 */
export function wdogCommand(ms: number): string {
  if (!Number.isInteger(ms) || (ms !== 0 && (ms < WDOG_MIN_MS || ms > WDOG_MAX_MS))) {
    throw SdkError.invalidArgument(
      `watchdog timeout ${ms} ms must be 0 or between ${WDOG_MIN_MS} and ${WDOG_MAX_MS}`,
    );
  }
  return `wdog ${ms}`;
}

/** `usbsafe on|off`. */
export function usbsafeCommand(on: boolean): string {
  return `usbsafe ${on ? "on" : "off"}`;
}

/**
 * `excl set <mask>...`: 1 to 16 groups, each a subset of the DIO pins with at
 * least 2 bits. That every pin is an *output* depends on the active map and is
 * checked by the device.
 */
export function exclSetCommand(masks: readonly number[]): string {
  if (masks.length === 0 || masks.length > MAX_EXCLUSIVE_GROUPS) {
    throw SdkError.invalidArgument(
      `excl set takes 1 to ${MAX_EXCLUSIVE_GROUPS} groups, got ${masks.length}`,
    );
  }
  masks.forEach((mask, i) => {
    checkDioMask(`exclusive group ${i} mask`, mask);
    if (popcount(mask) < 2) {
      throw SdkError.invalidArgument(
        `exclusive group ${i} mask 0x${hex8(mask)} needs at least 2 pins`,
      );
    }
  });
  return `excl set ${masks.map((m) => `0x${m.toString(16)}`).join(" ")}`;
}

function popcount(value: number): number {
  let n = 0;
  for (let v = value >>> 0; v !== 0; v >>>= 1) n += v & 1;
  return n;
}

/**
 * The commands that make the device equal to `config`, in the DD-16 order
 * (config-files.md section 7): `excl set <masks>` (or `excl clear` when there
 * are no groups), `usbsafe on|off`, `wdog <ms>`.
 *
 * `excl set` replaces all groups atomically, so `excl clear` is sent only when
 * there are no groups and never before an `excl set`. The watchdog goes last so
 * it cannot trip while the rest is being sent. A value the device would refuse
 * is `InvalidArgument` and nothing is produced.
 */
export function safetyConfigCommands(config: SafetyConfig): string[] {
  const excl = config.groups.length === 0 ? "excl clear" : exclSetCommand(config.groups);
  return [excl, usbsafeCommand(config.usbsafe), wdogCommand(config.watchdogMs)];
}

/**
 * Parse the `safety` response
 * `wdog_ms=0 remaining_ms=0 failsafe=0 cause=none usbsafe=0 excl=0`. The latch
 * and its cause must agree: `failsafe=1` has a cause other than `none`,
 * `failsafe=0` has cause `none`.
 */
export function parseSafety(data: string): SafetyState {
  const f = new Fields("safety", data, [
    "wdog_ms",
    "remaining_ms",
    "failsafe",
    "cause",
    "usbsafe",
    "excl",
  ]);
  const cause = failsafeCauseFromName(f.raw("cause"));
  if (cause === undefined) throw f.invalid("cause");
  const failsafe = f.flag("failsafe");
  if (failsafe === (cause === "none")) {
    throw SdkError.parse(`failsafe latch and cause disagree in safety: ${data}`);
  }
  const excl = f.dec("excl", MAX_EXCLUSIVE_GROUPS);
  return {
    wdogMs: f.dec("wdog_ms", U32_MAX),
    remainingMs: f.dec("remaining_ms", U32_MAX),
    failsafe,
    cause,
    usbsafe: f.flag("usbsafe"),
    excl,
  };
}

/** Parse the `rstinfo` response `cause=por uptime_ms=0 boot=0x00000001`. */
export function parseRstinfo(data: string): ResetInfo {
  const f = new Fields("rstinfo", data, ["cause", "uptime_ms", "boot"]);
  const cause = resetCauseFromName(f.raw("cause"));
  if (cause === undefined) throw f.invalid("cause");
  return { cause, uptimeMs: f.dec("uptime_ms"), boot: f.mask("boot") };
}

/** Parse the `pads` response `out=0x00000005 pad=0x00000005`. */
export function parsePads(data: string): Pads {
  const f = new Fields("pads", data, ["out", "pad"]);
  return { out: f.mask("out"), pad: f.mask("pad") };
}

/**
 * Parse the counted `excl get` response: the header `count=<n>` and `n` lines
 * `  mask=0x%08x`, in the order the groups were set.
 */
export function parseExclGet(header: string, lines: readonly string[]): number[] {
  const count = new Fields("excl get", header, ["count"]).dec("count");
  if (count > MAX_EXCLUSIVE_GROUPS) {
    throw SdkError.parse(
      `excl get announced ${count} groups, the device holds at most ${MAX_EXCLUSIVE_GROUPS}`,
    );
  }
  if (count !== lines.length) {
    throw SdkError.parse(
      `excl get header announced ${count} groups but ${lines.length} lines were read`,
    );
  }
  return lines.map((line) => new Fields("excl get line", line.trim(), ["mask"]).mask("mask"));
}

// --- push events ---

/**
 * A push line this SDK does not read: a name it does not know, or a `! TS`
 * block of another version (`reason: "block_version"`, function-instance
 * samples: valid traffic, not an error).
 */
export interface UnknownPushEvent {
  type: "unknown";
  raw: string;
  reason?: "block_version";
}

/**
 * Parse the payload of a push line (after `! `). A recognized event with
 * malformed fields is an error. Unknown event names are returned as
 * `{ type: "unknown" }` so the caller decides how to surface them (the
 * transport logs and discards them).
 */
export function parsePushEvent(payload: string): PushEvent | UnknownPushEvent {
  const trimmed = payload.trim();
  const spaceIdx = trimmed.indexOf(" ");
  const kind = spaceIdx < 0 ? trimmed : trimmed.slice(0, spaceIdx);
  const rest = spaceIdx < 0 ? "" : trimmed.slice(spaceIdx + 1);

  switch (kind) {
    case "TS": {
      // Only version 1 (input event) blocks are decoded here; blocks of
      // another version belong to function instances and are not read yet.
      const block = decodeTsPayload(rest);
      if (block === null) return { type: "unknown", raw: trimmed, reason: "block_version" };
      return { type: "events", ...block };
    }
    case "PATTERN_DONE":
      return {
        type: "pattern_done",
        loops: new Fields("PATTERN_DONE event", rest, ["loops"]).dec("loops", U16_MAX),
      };
    case "PATTERN_TIMEOUT":
      return {
        type: "pattern_timeout",
        loops: new Fields("PATTERN_TIMEOUT event", rest, ["loops"]).dec("loops", U16_MAX),
      };
    case "FAILSAFE": {
      const f = new Fields("FAILSAFE event", rest, ["cause"]);
      // A trip always has a cause; `none` is only the idle `safety` value.
      const cause = failsafeCauseFromName(f.raw("cause"));
      if (cause === undefined || cause === "none") throw f.invalid("cause");
      return { type: "failsafe", cause };
    }
    default:
      return { type: "unknown", raw: trimmed };
  }
}
