/**
 * Function instances of the unified pin map (docs/20-pin-map.md,
 * docs/30-usb-protocol.md sections 15 and 16): the capabilities a device
 * announces per kind (`caps fn`), the map draft sequence (`map stage` /
 * `map check` / `map commit` / `map usage`), and the commands of the
 * instances that have no bus: clock output, PWM, servo and shift registers.
 * Mirrors `sdk/rust/src/instance.rs`.
 *
 * The command builders and response parsers are pure functions; the
 * `Connection` methods only send what they build. An optional key of a
 * request is an optional property (`undefined` leaves it out); an optional
 * key of an answer is `null` when the device did not send it.
 */

import { SdkError } from "./errors.js";
import { Fields, U16_MAX, U32_MAX, decimalText, requireCount } from "./fields.js";
import { STAGE_ROW_DATA_BYTES, VALID_DIO_MASK, stageLines, type TimeKind } from "./types.js";

/** Most bytes of one draft item (`map stage` splits drafts at items). */
const STAGE_ITEM_MAX_BYTES = STAGE_ROW_DATA_BYTES;

// ------------------------------------------------------------ shared pieces

/** Most characters of a function instance id the device accepts (`[fn.<id>]` map keys). */
const FN_ID_MAX_CHARS = 12;

/**
 * Refuse an instance id that cannot be one word of a command line: empty, too
 * long, or with a character that separates or assigns (`,` `=` white space).
 * Whether the device knows the id is the device's answer (`ERR BAD_PARAM
 * fn=<id>`), not checked here.
 */
export function checkFnId(id: string): string {
  if (id.length === 0 || [...id].length > FN_ID_MAX_CHARS) {
    throw SdkError.invalidArgument(`function id \`${id}\` must be 1 to ${FN_ID_MAX_CHARS} characters`);
  }
  if (!/^[A-Za-z0-9_]+$/.test(id)) {
    throw SdkError.invalidArgument(`function id \`${id}\` may only have letters, digits and \`_\``);
  }
  return id;
}

/** `<id>[,<id>...]` for the commands that start or stop several instances. */
export function fnIdList(ids: readonly string[]): string {
  if (ids.length === 0) throw SdkError.invalidArgument("at least one function id is required");
  return ids.map(checkFnId).join(",");
}

/** `0x<HEX>` of the big-endian bytes of a value (shift registers). */
export function hexWord(what: string, bytes: Uint8Array): string {
  if (bytes.length === 0) throw SdkError.invalidArgument(`${what} needs at least one byte`);
  return `0x${bytesToHex(bytes).toUpperCase()}`;
}

/** Lower-case hex of `bytes`. */
export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The big-endian bytes of a `0x<hex>` word of any length (an odd number of
 * digits is padded with a leading zero).
 */
export function parseHexWord(what: string, text: string): Uint8Array {
  const m = /^0[xX]([0-9a-fA-F]+)$/.exec(text);
  if (m === null) throw SdkError.parse(`invalid ${what}: ${text}`);
  const digits = m[1].length % 2 === 0 ? m[1] : `0${m[1]}`;
  return Uint8Array.from(digits.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
}

/**
 * Whether a function instance is running and the value it runs with (`pwm
 * state`, `servo state`, `clk state`: `running=<0|1> actual=<n>`).
 */
export interface RunState {
  running: boolean;
  /** The value in effect: Hz for `clk`, duty in percent for `pwm`, pulse width in microseconds for `servo`. */
  actual: number;
}

export function parseRunState(ctx: string, data: string): RunState {
  const f = new Fields(ctx, data, ["running", "actual"]);
  return { running: f.flag("running"), actual: f.number("actual") };
}

// ---------------------------------------------------------------- caps fn

/** The ten kinds of function instance this SDK knows, in the order of `caps fn`. */
export const KNOWN_FN_KINDS = [
  "spi",
  "i2c",
  "pwm",
  "servo",
  "clk",
  "clk_count",
  "shift_in",
  "shift_in_per",
  "shift_out",
  "uart",
] as const;

export type KnownFnKind = (typeof KNOWN_FN_KINDS)[number];

/**
 * The kind of a function instance (`kind=` of the map and of `caps fn`). A
 * device may announce a kind this SDK does not know; it is kept as
 * `{ unknown: <wire name> }` instead of being refused, so a host can list and
 * place what it cannot drive.
 */
export type FnKind = KnownFnKind | { unknown: string };

/** The kind with the wire name `name` (`{ unknown }` for any other). */
export function fnKindFromName(name: string): FnKind {
  return (KNOWN_FN_KINDS as readonly string[]).includes(name)
    ? (name as KnownFnKind)
    : { unknown: name };
}

/** The wire name of a kind. */
export function fnKindName(kind: FnKind): string {
  return typeof kind === "string" ? kind : kind.unknown;
}

/** `true` for a kind this SDK has a name for. */
export function fnKindIsKnown(kind: FnKind): boolean {
  return typeof kind === "string";
}

/** What a kind does in the safe state (`safety=` of `caps fn`). */
export type FnSafety = "not_applicable" | "stop_low" | "stop_high" | { other: string };

function fnSafetyFromName(name: string): FnSafety {
  switch (name) {
    case "n/a":
      return "not_applicable";
    case "stop_low":
    case "stop_high":
      return name;
    default:
      return { other: name };
  }
}

/** How the kind relates events to the time axis (`time=` of `caps fn`). */
export type FnTime = "none" | "pio" | { other: string };

function fnTimeFromName(name: string): FnTime {
  return name === "none" || name === "pio" ? name : { other: name };
}

/**
 * One row of `caps fn`: what the device can do for one kind. The keys every
 * row has are typed; the ranges and sizes that belong to one kind
 * (`freq_hz_min`, `cs_max`, `bits_max`, `pulses_max`, ...) are kept as
 * `[key, value]` pairs in wire order in `limits`, because each kind has its own
 * and a newer device adds more. Read one with `fnCapsLimit` / `fnCapsLimitNumber`.
 */
export interface FnCaps {
  kind: FnKind;
  /** The version of the kind's parameters (`ver=`). */
  version: number;
  /** Signal names of the kind (`sck`, `mosi`, ...), in the order of the map. */
  signals: string[];
  /** Pins the kind can use (`pins=`). */
  pins: number;
  safety: FnSafety;
  time: FnTime;
  /** The tick of a PIO timer in nanoseconds (`tick_ns=`), when `time=pio`. */
  tickNs: number | null;
  /** Instances of this kind that share one hardware block (`share_group=`). */
  shareGroup: string | null;
  /** The kind-specific ranges and sizes, `[key, value]` in wire order. */
  limits: Array<[string, string]>;
}

/** The text of the kind-specific `key`, if the row has it. */
export function fnCapsLimit(caps: FnCaps, key: string): string | undefined {
  return caps.limits.find(([k]) => k === key)?.[1];
}

/**
 * The kind-specific `key` as a number (`freq_hz_min=0.5`); `undefined` when the
 * row does not have it or it is not a decimal number.
 */
export function fnCapsLimitNumber(caps: FnCaps, key: string): number | undefined {
  const text = fnCapsLimit(caps, key);
  return text !== undefined && /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : undefined;
}

/** One page of `caps fn`. */
export interface FnCapsPage {
  rows: FnCaps[];
  /** The index to give `caps fn <from>` for the next page; `null` on the last page. */
  next: number | null;
}

/** Parse one `caps fn` row. Unknown keys are kept as limits (never refused). */
export function parseFnCapsRow(line: string): FnCaps {
  const text = line.trim();
  const err = (msg: string): SdkError => SdkError.parse(`${msg} in caps fn row: ${text}`);
  const seen = new Set<string>();
  const row: Partial<FnCaps> = {};
  const limits: Array<[string, string]> = [];
  for (const token of text.split(/\s+/).filter((t) => t.length > 0)) {
    const idx = token.indexOf("=");
    if (idx < 0) throw err("token without '='");
    const key = token.slice(0, idx);
    const value = token.slice(idx + 1);
    if (seen.has(key)) throw err("duplicate key");
    seen.add(key);
    const f = new Fields("caps fn row", token, [], [key]);
    switch (key) {
      case "kind":
        row.kind = fnKindFromName(value);
        break;
      case "ver":
        row.version = f.decOf(key, value, U32_MAX);
        break;
      case "signals":
        row.signals = value.split(",");
        break;
      case "pins": {
        const ok = /^0[xX][0-9a-fA-F]+$/.test(value) || /^\d+$/.test(value);
        const n = ok ? Number(value) : Number.NaN;
        if (!Number.isInteger(n) || n > U32_MAX) throw f.invalid(key);
        row.pins = n;
        break;
      }
      case "safety":
        row.safety = fnSafetyFromName(value);
        break;
      case "time":
        row.time = fnTimeFromName(value);
        break;
      case "tick_ns":
        row.tickNs = f.decOf(key, value, U32_MAX);
        break;
      case "share_group":
        row.shareGroup = value;
        break;
      default:
        limits.push([key, value]);
    }
  }
  if (row.kind === undefined) throw err("missing kind=");
  if (row.version === undefined) throw err("missing ver=");
  if (row.signals === undefined) throw err("missing signals=");
  if (row.pins === undefined) throw err("missing pins=");
  if (row.safety === undefined) throw err("missing safety=");
  if (row.time === undefined) throw err("missing time=");
  return {
    kind: row.kind,
    version: row.version,
    signals: row.signals,
    pins: row.pins,
    safety: row.safety,
    time: row.time,
    tickNs: row.tickNs ?? null,
    shareGroup: row.shareGroup ?? null,
    limits,
  };
}

/** Parse a whole `caps fn` page: the header data (`count=<n> [next=<index>]`) and its continuation lines. */
export function parseFnCapsPage(header: string, lines: readonly string[]): FnCapsPage {
  const f = new Fields("caps fn", header, ["count"], ["next"]);
  const count = f.dec("count");
  const nextText = f.opt("next");
  const next = nextText === undefined ? null : f.decOf("next", nextText, U32_MAX);
  if (count !== lines.length) {
    throw SdkError.parse(
      `caps fn header announced ${count} rows but ${lines.length} lines were read`,
    );
  }
  return { rows: lines.map(parseFnCapsRow), next };
}

// ----------------------------------------------------------------- map fn

/** One signal of a function instance and the pin it is wired to (`tx=GP9` in a `map fn` row). */
export interface FnSignalPin {
  /** The signal name of the kind (`tx`, `rx`, `out`, ...). */
  signal: string;
  /** The GP number of the pin. */
  pin: number;
}

/** One row of `map fn`: one function instance of the map the device runs. */
export interface FnInstance {
  /** The instance id (`fn=`), the name the map gave it. */
  id: string;
  kind: FnKind;
  /** The signals with their pins, in the order of the map. */
  signals: FnSignalPin[];
  /** Whether the instance is running (`running=1`). */
  running: boolean;
  /** The stored `autostart` setting; absent when the row does not carry the key. */
  autostart?: boolean;
  /** The stored `period_ns` setting (0 is "unset"); absent when the row does not carry the key. */
  periodNs?: number;
  /** The stored `buf` setting in kilobytes (0 is "unset"); absent when the row does not carry the key. */
  buf?: number;
}

/** The pin of the signal `signal` of `instance`, if it has the signal. */
export function fnInstancePin(instance: FnInstance, signal: string): number | undefined {
  return instance.signals.find((s) => s.signal === signal)?.pin;
}

/** One page of `map fn`. */
export interface FnInstancePage {
  rows: FnInstance[];
  /** The index to give `map fn <from>` for the next page; `null` on the last page. */
  next: number | null;
}

const GP_PIN = /^GP(0|[1-9][0-9]*)$/;

/**
 * Parse one `map fn` row:
 * `fn=<id> kind=<kind> <signal>=GP<n>... running=<0|1> [autostart=<0|1>] [period_ns=<n>] [buf=<kb>]`.
 * The row has this shape or it is a protocol violation: `fn=` and `kind=`
 * first, a pin for every signal in between, then `running=` and the settings
 * the kind has or holds (each at most once). A key that is not on the row
 * leaves its property absent.
 */
export function parseFnInstanceRow(line: string): FnInstance {
  const text = line.trim();
  const err = (msg: string): SdkError => SdkError.parse(`${msg} in map fn row: ${text}`);
  const pairs = text
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .map((token): [string, string] => {
      const idx = token.indexOf("=");
      if (idx < 0) throw err("token without '='");
      return [token.slice(0, idx), token.slice(idx + 1)];
    });
  const [first, second, ...rest] = pairs;
  if (first === undefined || first[0] !== "fn" || first[1] === "") throw err("missing fn= first");
  if (second === undefined || second[0] !== "kind" || second[1] === "") {
    throw err("missing kind= second");
  }
  const signals: FnSignalPin[] = [];
  let running: boolean | undefined;
  const settings: { autostart?: boolean; periodNs?: number; buf?: number } = {};
  for (const [key, value] of rest) {
    if (running !== undefined) {
      // After `running=` only the settings follow, each once.
      if (key === "autostart" && settings.autostart === undefined) {
        if (value !== "0" && value !== "1") throw err("autostart= is not 0 or 1");
        settings.autostart = value === "1";
      } else if (key === "period_ns" && settings.periodNs === undefined) {
        settings.periodNs = settingNumber(value, "period_ns", err);
      } else if (key === "buf" && settings.buf === undefined) {
        settings.buf = settingNumber(value, "buf", err);
      } else {
        throw err("token after running= is not a setting, or is repeated");
      }
      continue;
    }
    if (key === "running") {
      if (value !== "0" && value !== "1") throw err("running= is not 0 or 1");
      running = value === "1";
      continue;
    }
    const match = GP_PIN.exec(value);
    const pin = match === null ? Number.NaN : Number(match[1]);
    if (!(pin < 32) || (VALID_DIO_MASK & (1 << pin)) === 0) {
      throw err("signal value is not a pin GP<n>");
    }
    signals.push({ signal: key, pin });
  }
  if (running === undefined) throw err("missing running=");
  return { id: first[1], kind: fnKindFromName(second[1]), signals, running, ...settings };
}

/** An unsigned decimal u32 of a `map fn` setting: digits only. */
function settingNumber(value: string, key: string, err: (msg: string) => SdkError): number {
  if (!/^\d+$/.test(value)) throw err(`${key}= is not a number`);
  const n = Number(value);
  if (n > U32_MAX) throw err(`${key}= is out of range`);
  return n;
}

/** Parse a whole `map fn` page: the header data (`count=<n> [next=<index>]`) and its continuation lines. */
export function parseFnInstancePage(header: string, lines: readonly string[]): FnInstancePage {
  const f = new Fields("map fn", header, ["count"], ["next"]);
  const count = f.dec("count");
  const nextText = f.opt("next");
  const next = nextText === undefined ? null : f.decOf("next", nextText, U32_MAX);
  if (count !== lines.length) {
    throw SdkError.parse(`map fn header announced ${count} rows but ${lines.length} lines were read`);
  }
  return { rows: lines.map(parseFnInstanceRow), next };
}

// -------------------------------------------------------------- map usage

/** One row of `map usage`: what is left of one kind next to the current map. */
export interface KindUsage {
  kind: FnKind;
  /** Instances of the kind the allocator would still accept. */
  left: number;
  /** Kilobytes of function buffer in use. */
  bufUsed: number;
  /** Kilobytes of function buffer in total. */
  bufTotal: number;
}

/** Parse a `map usage` answer: the header data and its rows. */
export function parseMapUsage(header: string, lines: readonly string[]): KindUsage[] {
  const count = requireCount(header);
  if (count !== lines.length) {
    throw SdkError.parse(`map usage header announced ${count} rows but ${lines.length} lines were read`);
  }
  return lines.map((line) => {
    const f = new Fields("map usage row", line.trim(), ["kind", "left", "buf_used", "buf_total"]);
    return {
      kind: fnKindFromName(f.raw("kind")),
      left: f.dec("left", U32_MAX),
      bufUsed: f.dec("buf_used", U32_MAX),
      bufTotal: f.dec("buf_total", U32_MAX),
    };
  });
}

// ------------------------------------------------------------ map drafts

/** What `map commit` did to one function instance (`state=` of a row). */
export type FnChange = "added" | "changed" | "unchanged" | "removed";

const FN_CHANGES: readonly FnChange[] = ["added", "changed", "unchanged", "removed"];

/** One row of a successful `map commit`. */
export interface MapChange {
  /** The instance id. */
  function: string;
  change: FnChange;
}

/** Parse a `map commit` answer: the header data and its `fn=<id> state=<..>` rows. */
export function parseMapCommit(header: string, lines: readonly string[]): MapChange[] {
  const count = requireCount(header);
  if (count !== lines.length) {
    throw SdkError.parse(`map commit header announced ${count} rows but ${lines.length} lines were read`);
  }
  return lines.map((line) => {
    const f = new Fields("map commit row", line.trim(), ["fn", "state"]);
    const change = FN_CHANGES.find((c) => c === f.raw("state"));
    if (change === undefined) throw f.invalid("state");
    return { function: f.raw("fn"), change };
  });
}

/**
 * The `map stage` command lines for a draft: the count line, then the rows.
 * The draft is the text of a map file in the form the device reads
 * (docs/20-pin-map.md section 8.2): items separated by `;` or by line breaks,
 * for example `version=3;[pins];GP0=dir=out;;[fn.pwm0];kind=pwm;pin=GP7`. An
 * empty item (a blank line of the file) is kept: it separates sections. Items
 * are packed into rows of at most 200 bytes and never split across rows.
 * Trailing empty items are dropped.
 */
export function mapStageLines(draft: string): string[] {
  const items = draft.split(/[;\n]/).map((item) => item.trim());
  while (items.length > 0 && items[items.length - 1] === "") items.pop();
  if (items.length === 0) throw SdkError.invalidArgument("a map draft needs at least one item");
  const bad = items.find(
    (item) =>
      Buffer.byteLength(item, "utf8") > STAGE_ITEM_MAX_BYTES ||
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f-\u009f]/.test(item),
  );
  if (bad !== undefined) {
    throw SdkError.invalidArgument(
      `map draft item is longer than ${STAGE_ITEM_MAX_BYTES} bytes or has a control character: ${bad}`,
    );
  }
  return stageLines(items);
}

// ----------------------------------------------------------------- pwm

/** The level of a PWM output: a duty cycle or a pulse width (`duty_pct=` and `pulse_us=` are exclusive). */
export type PwmLevel =
  /** Duty in percent, up to 6 decimals. */
  | { dutyPct: number }
  /** High time in microseconds, up to 3 decimals. */
  | { pulseUs: number };

/** The keys of `pwm set <id> [freq_hz=<n>] [duty_pct=<d>|pulse_us=<d>]`; the device wants at least one. */
export interface PwmSet {
  /** Frequency in whole Hz (9 to 25,000,000). */
  freqHz?: number;
  level?: PwmLevel;
}

/** The answer of `pwm set`: what was asked for and what the divider gives. */
export interface PwmSetResult {
  /** The level asked for, in the unit of the key that was given. */
  requested: number;
  /** The level the counter really makes, in the same unit. */
  actual: number;
  /** `actual - requested`. */
  error: number;
  /** Steps of one period. */
  steps: number;
  /** Length of one step in nanoseconds. */
  stepNs: number;
  /** The frequency the divider really makes, in Hz. */
  freqHz: number;
}

function checkUint(what: string, value: number, max: number): number {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw SdkError.invalidArgument(`${what} ${value} is not an unsigned integer up to ${max}`);
  }
  return value;
}

export function pwmSetCommand(id: string, set: PwmSet): string {
  let cmd = `pwm set ${checkFnId(id)}`;
  // A `pwm set` with no key is not a command the device accepts
  // (`ERR BAD_PARAM`); refuse it before sending (SPEC-P4-INST-011 AC1).
  if (set.freqHz === undefined && set.level === undefined) {
    throw SdkError.invalidArgument("pwm set needs at least one of freq_hz, duty_pct and pulse_us");
  }
  if (set.freqHz !== undefined) cmd += ` freq_hz=${checkUint("freq_hz", set.freqHz, U32_MAX)}`;
  if (set.level !== undefined) {
    cmd +=
      "dutyPct" in set.level
        ? ` duty_pct=${decimalText("duty_pct", set.level.dutyPct)}`
        : ` pulse_us=${decimalText("pulse_us", set.level.pulseUs)}`;
  }
  return cmd;
}

/** Parse the `pwm set` answer. */
export function parsePwmSet(data: string): PwmSetResult {
  const f = new Fields("pwm set", data, [
    "requested",
    "actual",
    "error",
    "steps",
    "step_ns",
    "freq_hz",
  ]);
  return {
    requested: f.number("requested"),
    actual: f.number("actual"),
    error: f.number("error"),
    steps: f.dec("steps", U32_MAX),
    stepNs: f.dec("step_ns", U32_MAX),
    freqHz: f.number("freq_hz"),
  };
}

// --------------------------------------------------------------- servo

/** Where a servo goes: a pulse width in microseconds or an angle in degrees (exclusive keys). */
export type ServoTarget = { pulseUs: number } | { angleDeg: number };

/** How fast a servo moves (`servo move`); the unit follows the target. */
export type ServoSpeed = { usPerS: number } | { degPerS: number };

/** The answer of `servo set`. */
export interface ServoSetResult {
  requested: number;
  actual: number;
  error: number;
  /** The pulse width in microseconds; the device adds it to the answer of an angle request. */
  pulseUs: number | null;
}

function servoTargetArgs(target: ServoTarget): string {
  return "pulseUs" in target
    ? `pulse_us=${decimalText("pulse_us", target.pulseUs)}`
    : `angle_deg=${decimalText("angle_deg", target.angleDeg)}`;
}

export function servoSetCommand(id: string, target: ServoTarget): string {
  return `servo set ${checkFnId(id)} ${servoTargetArgs(target)}`;
}

export function servoMoveCommand(id: string, target: ServoTarget, speed: ServoSpeed): string {
  const s =
    "usPerS" in speed
      ? `speed_us_per_s=${decimalText("speed_us_per_s", speed.usPerS)}`
      : `speed_deg_per_s=${decimalText("speed_deg_per_s", speed.degPerS)}`;
  return `servo move ${checkFnId(id)} ${servoTargetArgs(target)} ${s}`;
}

/** Parse the `servo set` answer. */
export function parseServoSet(data: string): ServoSetResult {
  const f = new Fields("servo set", data, ["requested", "actual", "error"], ["pulse_us"]);
  const pulse = f.opt("pulse_us");
  return {
    requested: f.number("requested"),
    actual: f.number("actual"),
    error: f.number("error"),
    pulseUs: pulse === undefined ? null : f.numberOf("pulse_us", pulse),
  };
}

// ----------------------------------------------------------- clock output

/** How `clk set` makes the frequency (`mode=`): an integer divisor (`nearest`) or a fractional one (closer in the mean, with jitter). */
export type ClkMode = "nearest" | "fractional";

/** The keys of `clk set <id> [freq_hz=<f>] [duty_pct=<d>] [mode=..]`; the device wants at least one. */
export interface ClkSet {
  /** Frequency in Hz, up to 3 decimals (0.5 to clk_sys / 5). */
  freqHz?: number;
  /** Duty in percent, up to 6 decimals. */
  dutyPct?: number;
  mode?: ClkMode;
}

/** The answer of `clk set`. */
export interface ClkSetResult {
  /** The frequency asked for, in Hz. */
  requested: number;
  /** The frequency the program makes, in Hz. */
  actual: number;
  /** Difference in parts per million. */
  errorPpm: number;
  /** Peak-to-peak jitter in clk_sys cycles. */
  jitterCycles: number;
}

/** The arguments of `clk start <ids> [pulses=<n>] [phase_deg=<d>[,<d>...]]`. */
export interface ClkStart {
  /** The number of pulses of a `clk_count` instance. */
  pulses?: number;
  /** One phase in degrees (0 to 360) for each instance, or none. */
  phaseDeg?: readonly number[];
}

export function clkSetCommand(id: string, set: ClkSet): string {
  let cmd = `clk set ${checkFnId(id)}`;
  // A `clk set` with no key is `ERR BAD_PARAM` on the device; refuse it before
  // sending (SPEC-P4-INST-011 AC1).
  if (set.freqHz === undefined && set.dutyPct === undefined && set.mode === undefined) {
    throw SdkError.invalidArgument("clk set needs at least one of freq_hz, duty_pct and mode");
  }
  if (set.freqHz !== undefined) cmd += ` freq_hz=${decimalText("freq_hz", set.freqHz)}`;
  if (set.dutyPct !== undefined) cmd += ` duty_pct=${decimalText("duty_pct", set.dutyPct)}`;
  if (set.mode !== undefined) {
    if (set.mode !== "nearest" && set.mode !== "fractional") {
      throw SdkError.invalidArgument(`clk mode \`${String(set.mode)}\` is not nearest or fractional`);
    }
    cmd += ` mode=${set.mode}`;
  }
  return cmd;
}

export function clkStartCommand(ids: readonly string[], start: ClkStart): string {
  let cmd = `clk start ${fnIdList(ids)}`;
  if (start.pulses !== undefined) cmd += ` pulses=${checkUint("pulses", start.pulses, U32_MAX)}`;
  if (start.phaseDeg !== undefined && start.phaseDeg.length > 0) {
    cmd += ` phase_deg=${start.phaseDeg.map((p) => decimalText("phase_deg", p)).join(",")}`;
  }
  return cmd;
}

/** Parse the `clk set` answer. */
export function parseClkSet(data: string): ClkSetResult {
  const f = new Fields("clk set", data, ["requested", "actual", "error_ppm", "jitter_cycles"]);
  return {
    requested: f.number("requested"),
    actual: f.number("actual"),
    errorPpm: f.number("error_ppm"),
    jitterCycles: f.dec("jitter_cycles", U32_MAX),
  };
}

// ------------------------------------------------------- shift registers

/** Which end of the value the first bit on the wire is (`bit_order=`). */
export type ShiftBitOrder = "msb_first" | "lsb_first";
/** The level the clock rests at (`clk_idle=`). */
export type ClockIdle = "low" | "high";
/** The clock edge at which the part shifts (`sample_edge=`). */
export type SampleEdge = "rising" | "falling";
/** The side a control line is active on (`latch_polarity=`, `oe_polarity=`, `clear_polarity=`). */
export type ActiveLevel = "active_low" | "active_high";
/** How an output register takes the shifted bits (`latch_mode=`). */
export type LatchMode = "pulse_after" | "level_transparent" | "none";

const SHIFT_BIT_ORDERS: readonly ShiftBitOrder[] = ["msb_first", "lsb_first"];
const CLOCK_IDLES: readonly ClockIdle[] = ["low", "high"];
const SAMPLE_EDGES: readonly SampleEdge[] = ["rising", "falling"];
const ACTIVE_LEVELS: readonly ActiveLevel[] = ["active_low", "active_high"];
const LATCH_MODES: readonly LatchMode[] = ["pulse_after", "level_transparent", "none"];

function choice<T extends string>(what: string, value: string, choices: readonly T[]): T {
  const found = choices.find((c) => c === value);
  if (found === undefined) {
    throw SdkError.invalidArgument(`${what} \`${value}\` is none of ${choices.join(", ")}`);
  }
  return found;
}

/**
 * The keys of `shift cfg <id> [<key>=<value>...]`. A key left out is not
 * changed; no key at all asks for the current configuration.
 */
export interface ShiftCfg {
  /** Width of the register or chain, 1 to 512. */
  bits?: number;
  bitOrder?: ShiftBitOrder;
  clkIdle?: ClockIdle;
  sampleEdge?: SampleEdge;
  /** Requested clock in Hz, 100 to 10,000,000. */
  clkFreqHz?: number;
  /** The first bit is on the wire before the first clock edge. */
  preload?: boolean;
  latchPolarity?: ActiveLevel;
  /** Width of the latch pulse in clk_sys cycles. */
  latchWidthCycles?: number;
  /** Cycles from the latch to the first clock (input) or from the last clock to the latch (output). */
  latchToClockCycles?: number;
  /** Output registers only. */
  latchMode?: LatchMode;
  /** Output registers only. */
  oePolarity?: ActiveLevel;
  /** Output registers only. */
  clearPolarity?: ActiveLevel;
}

/** The configuration a `shift cfg` answers: the values in effect. */
export interface ShiftConfig {
  bits: number;
  bitOrder: ShiftBitOrder;
  clkIdle: ClockIdle;
  sampleEdge: SampleEdge;
  /** The clock that was asked for. */
  clkFreqHz: number;
  /** The clock the divider really makes. */
  actualHz: number;
  preload: boolean;
  latchPolarity: ActiveLevel;
  /** The latch width the program really keeps, in clk_sys cycles. */
  latchWidthCycles: number;
  latchToClockCycles: number;
  /** Output registers only. */
  latchMode: LatchMode | null;
  /** Output registers only. */
  oePolarity: ActiveLevel | null;
  /** Output registers only. */
  clearPolarity: ActiveLevel | null;
}

export function shiftCfgCommand(id: string, cfg: ShiftCfg): string {
  let cmd = `shift cfg ${checkFnId(id)}`;
  const push = (key: string, value: string | number): void => {
    cmd += ` ${key}=${value}`;
  };
  if (cfg.bits !== undefined) push("bits", checkUint("bits", cfg.bits, U16_MAX));
  if (cfg.bitOrder !== undefined) push("bit_order", choice("bit_order", cfg.bitOrder, SHIFT_BIT_ORDERS));
  if (cfg.clkIdle !== undefined) push("clk_idle", choice("clk_idle", cfg.clkIdle, CLOCK_IDLES));
  if (cfg.sampleEdge !== undefined) push("sample_edge", choice("sample_edge", cfg.sampleEdge, SAMPLE_EDGES));
  if (cfg.clkFreqHz !== undefined) push("clk_freq_hz", checkUint("clk_freq_hz", cfg.clkFreqHz, U32_MAX));
  if (cfg.preload !== undefined) push("preload", String(cfg.preload));
  if (cfg.latchPolarity !== undefined) {
    push("latch_polarity", choice("latch_polarity", cfg.latchPolarity, ACTIVE_LEVELS));
  }
  if (cfg.latchWidthCycles !== undefined) {
    push("latch_width_cycles", checkUint("latch_width_cycles", cfg.latchWidthCycles, U32_MAX));
  }
  if (cfg.latchToClockCycles !== undefined) {
    push("latch_to_clock_cycles", checkUint("latch_to_clock_cycles", cfg.latchToClockCycles, U32_MAX));
  }
  if (cfg.latchMode !== undefined) push("latch_mode", choice("latch_mode", cfg.latchMode, LATCH_MODES));
  if (cfg.oePolarity !== undefined) push("oe_polarity", choice("oe_polarity", cfg.oePolarity, ACTIVE_LEVELS));
  if (cfg.clearPolarity !== undefined) {
    push("clear_polarity", choice("clear_polarity", cfg.clearPolarity, ACTIVE_LEVELS));
  }
  return cmd;
}

/** Parse the `shift cfg` answer. */
export function parseShiftConfig(data: string): ShiftConfig {
  const f = new Fields(
    "shift cfg",
    data,
    [
      "bits",
      "bit_order",
      "clk_idle",
      "sample_edge",
      "clk_freq_hz",
      "actual_hz",
      "preload",
      "latch_polarity",
      "latch_width_cycles",
      "latch_to_clock_cycles",
    ],
    ["latch_mode", "oe_polarity", "clear_polarity"],
  );
  const named = <T extends string>(key: string, raw: string, choices: readonly T[]): T => {
    const found = choices.find((c) => c === raw);
    if (found === undefined) throw f.invalid(key);
    return found;
  };
  const optional = <T extends string>(key: string, choices: readonly T[]): T | null => {
    const raw = f.opt(key);
    return raw === undefined ? null : named(key, raw, choices);
  };
  return {
    bits: f.dec("bits", U16_MAX),
    bitOrder: named("bit_order", f.raw("bit_order"), SHIFT_BIT_ORDERS),
    clkIdle: named("clk_idle", f.raw("clk_idle"), CLOCK_IDLES),
    sampleEdge: named("sample_edge", f.raw("sample_edge"), SAMPLE_EDGES),
    clkFreqHz: f.dec("clk_freq_hz", U32_MAX),
    actualHz: f.dec("actual_hz", U32_MAX),
    preload: f.boolean("preload"),
    latchPolarity: named("latch_polarity", f.raw("latch_polarity"), ACTIVE_LEVELS),
    latchWidthCycles: f.dec("latch_width_cycles", U32_MAX),
    latchToClockCycles: f.dec("latch_to_clock_cycles", U32_MAX),
    latchMode: optional("latch_mode", LATCH_MODES),
    oePolarity: optional("oe_polarity", ACTIVE_LEVELS),
    clearPolarity: optional("clear_polarity", ACTIVE_LEVELS),
  };
}

/** The value of a shift register: `shift get`. */
export interface ShiftValue {
  /** Width of the value in bits. */
  bits: number;
  /** The value, big endian, as many bytes as the digits the device sent need (a leading zero pads an odd count). */
  value: Uint8Array;
  /** An output register's answer comes from the shadow the host last set (`source=shadow`), not from the pins. */
  shadow: boolean;
}

/** Parse the `shift get` answer. */
export function parseShiftValue(data: string): ShiftValue {
  const f = new Fields("shift get", data, ["bits", "value"], ["source"]);
  const source = f.opt("source");
  if (source !== undefined && source !== "shadow") throw f.invalid("source");
  return {
    bits: f.dec("bits", U16_MAX),
    value: parseHexWord("shift get value", f.raw("value")),
    shadow: source === "shadow",
  };
}

/** The keys of `shift start <id> [period_us=<n>] [notify_on_change=<bool>] [stable_reads=<n>]`. */
export interface ShiftStart {
  /** Period of a periodic capture in microseconds (100 to 20,000,000). */
  periodUs?: number;
  /** Report a change as `! SHIFT_CHANGE` instead of keeping every sample. */
  notifyOnChange?: boolean;
  /** Equal reads in a row before a change is reported (1 to 255). */
  stableReads?: number;
}

export function shiftStartCommand(id: string, start: ShiftStart): string {
  let cmd = `shift start ${checkFnId(id)}`;
  if (start.periodUs !== undefined) cmd += ` period_us=${checkUint("period_us", start.periodUs, U32_MAX)}`;
  if (start.notifyOnChange !== undefined) cmd += ` notify_on_change=${String(start.notifyOnChange)}`;
  if (start.stableReads !== undefined) cmd += ` stable_reads=${checkUint("stable_reads", start.stableReads, U16_MAX)}`;
  return cmd;
}

export function shiftSetCommand(id: string, bits: number | undefined, value: Uint8Array): string {
  let cmd = `shift set ${checkFnId(id)}`;
  let digits = hexWord("shift set value", value).slice(2);
  if (bits !== undefined) {
    cmd += ` bits=${checkUint("bits", bits, U16_MAX)}`;
    // The device takes at most ceil(bits / 4) digits, and the bytes of a width that is not a
    // multiple of 8 carry leading zero digits: drop them. A digit that is not zero stays, so a
    // value wider than `bits` is refused by the device, not cut here.
    const want = Math.max(Math.ceil(bits / 4), 1);
    const extra = Math.max(digits.length - want, 0);
    const zeros = /^0*/.exec(digits.slice(0, extra))?.[0].length ?? 0;
    digits = digits.slice(zeros);
  }
  return `${cmd} value=0x${digits}`;
}

/** One sample of a periodic capture (`shift read` and the shift blocks of the event stream). */
export interface ShiftSample {
  /** Width of the sample in bits. */
  bits: number;
  /** The sample, big endian. */
  value: Uint8Array;
  /** Time of the capture in device ticks. */
  ticks: bigint;
  /** The number of the period the sample was taken in; a gap is a lost period. */
  period: bigint;
}

/** The answer of `shift read`. */
export interface ShiftRead {
  samples: ShiftSample[];
  /** Periods lost since the last read (ring full, capture still busy). */
  overflow: number;
  /** The hardware stopped the capture (`fault=hw`). */
  faultHw: boolean;
}

/** Parse a `shift read` answer: the header data and its sample rows. */
export function parseShiftRead(header: string, lines: readonly string[]): ShiftRead {
  const f = new Fields("shift read", header, ["count", "overflow"], ["fault"]);
  const fault = f.opt("fault");
  if (fault !== undefined && fault !== "hw") throw f.invalid("fault");
  const count = f.dec("count");
  if (count !== lines.length) {
    throw SdkError.parse(`shift read header announced ${count} samples but ${lines.length} lines were read`);
  }
  const samples = lines.map((line) => {
    const r = new Fields("shift read row", line.trim(), ["bits", "value", "t", "k"]);
    return {
      bits: r.dec("bits", U16_MAX),
      value: parseHexWord("shift read value", r.raw("value")),
      ticks: r.u64("t"),
      period: r.u64("k"),
    };
  });
  return { samples, overflow: f.dec("overflow", U32_MAX), faultHw: fault === "hw" };
}

// ------------------------------------------------------------- events

/** `! SHIFT_CHANGE fn=<id> value=0x<hex> changed=0x<hex> t=<ticks>`: a periodic input changed and the change held for `stable_reads` reads. */
export interface ShiftChange {
  function: string;
  /** The new value, big endian. */
  value: Uint8Array;
  /** The bits that differ from the previous stable value (all set for the first one), big endian. */
  changed: Uint8Array;
  /** Time of the change in device ticks. */
  ticks: bigint;
}

/** Parse the fields of a `! SHIFT_CHANGE` event (after the name). */
export function parseShiftChange(rest: string): ShiftChange {
  const f = new Fields("SHIFT_CHANGE event", rest, ["fn", "value", "changed", "t"]);
  return {
    function: f.raw("fn"),
    value: parseHexWord("SHIFT_CHANGE value", f.raw("value")),
    changed: parseHexWord("SHIFT_CHANGE changed", f.raw("changed")),
    ticks: f.u64("t"),
  };
}

/** Parse the fields of an event that only names its instance (`! CLK_DONE fn=<id>`, `! SERVO_DONE fn=<id>`, `! UART_TX_DONE fn=<id>`). */
export function parseFnOnlyEvent(ctx: string, rest: string): string {
  return new Fields(ctx, rest, ["fn"]).raw("fn");
}

/** One sample of a shift block of the event stream. */
export interface ShiftBlockSample {
  /** The number of the period the sample was taken in. */
  period: bigint;
  /** Time in device ticks on the block's time base. */
  ticks: bigint;
  /** The sample, big endian, `ceil(bits / 8)` bytes. */
  value: Uint8Array;
}

/**
 * One decoded shift block: `! TS <base64>` with block version 2
 * (docs/30-usb-protocol.md section 14.12), the periodic samples of one
 * `shift_in_per` instance while `subscribe on` is in effect.
 */
export interface ShiftBlock {
  /** Block number of the shift blocks (all instances share one count, starting at 0 with every subscription). */
  seq: number;
  /** The instance the samples belong to. */
  function: string;
  /** Width of every sample. */
  bits: number;
  /** Periods lost before the first sample of the block (ring full, capture still busy). */
  lost: number;
  /** The time base of the times; `null` for a block without samples. */
  kind: TimeKind | null;
  samples: ShiftBlockSample[];
}
