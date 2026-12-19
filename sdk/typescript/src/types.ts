/**
 * v2 data types and the channel / pin convention (docs/sdk-api-design.md
 * section 2). Mirrors the Rust reference implementation
 * (`sdk/rust/src/types.rs`); the JSON wire format uses snake_case keys
 * (see json.ts).
 *
 * Every bit mask on the wire is a **physical GP bit position**. Logical
 * channels `ch0..=ch24` are a host-side display concept only; use
 * `chToGp`, `gpToCh`, `pinLabel` and `VALID_DIO_MASK` instead of
 * re-deriving bit positions.
 */

import type { BurstBlock, BurstDone, SeqDone, UartRx } from "./bus.js";
import { SdkError } from "./errors.js";
import type { ShiftBlock, ShiftChange } from "./instance.js";

/** The only protocol version this SDK speaks (`version` reports `proto=2`). */
export const PROTO_VERSION = 2;

/** Bit mask of the DIO pins: GP0-GP22, GP26, GP27 (R-P2). */
export const VALID_DIO_MASK = 0x0c7fffff;

/** Number of DIO channels (`ch0..=ch24`). */
export const DIO_CHANNELS = 25;

/**
 * Most bytes of draft text one `map stage` row carries (`data=`). With the
 * `map stage row=<i> of=<n> data=` prefix a row stays far below the 256 byte
 * line limit.
 */
export const STAGE_ROW_DATA_BYTES = 200;

/** Pattern tick: one `holdTicks` unit in nanoseconds. */
export const PATTERN_TICK_NS = 200;

/** First GP pin that is shifted past the unusable GP23-GP25 (ch23 -> GP26). */
const FIRST_RELOCATED_GP = 26;
/** First channel that is relocated (ch23). */
const FIRST_RELOCATED_CH = 23;
/** Highest DIO GP pin (ch24 -> GP27). */
const LAST_DIO_GP = 27;

const U32_MAX = 0xffffffff;

function isU32(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= U32_MAX;
}

/** Physical GP pin of logical channel `ch` (ch0-22 -> GP0-22, ch23 -> GP26, ch24 -> GP27). */
export function chToGp(ch: number): number {
  if (!Number.isInteger(ch) || ch < 0 || ch >= DIO_CHANNELS) {
    throw SdkError.invalidArgument(
      `channel ch${ch} is out of range (ch0-ch${DIO_CHANNELS - 1})`,
    );
  }
  return ch < FIRST_RELOCATED_CH ? ch : ch - FIRST_RELOCATED_CH + FIRST_RELOCATED_GP;
}

/** Logical channel of physical GP pin `gp`; throws for non-DIO pins (GP23-GP25, GP28+). */
export function gpToCh(gp: number): number {
  if (Number.isInteger(gp) && gp >= 0 && gp < FIRST_RELOCATED_CH) return gp;
  if (Number.isInteger(gp) && gp >= FIRST_RELOCATED_GP && gp <= LAST_DIO_GP) {
    return gp - FIRST_RELOCATED_GP + FIRST_RELOCATED_CH;
  }
  throw SdkError.invalidArgument(`GP${gp} is not a DIO pin`);
}

/** Display label for physical GP pin `gp`, e.g. `GP26 (ch23)`. */
export function pinLabel(gp: number): string {
  return `GP${gp} (ch${gpToCh(gp)})`;
}

/** Reject a mask that is not a u32 or has bits outside `VALID_DIO_MASK` (R-PIN2). */
export function checkDioMask(name: string, mask: number): void {
  if (!isU32(mask)) {
    throw SdkError.invalidArgument(`${name} ${mask} is not an unsigned 32-bit integer`);
  }
  if (((mask & ~VALID_DIO_MASK) >>> 0) !== 0) {
    throw SdkError.invalidArgument(
      `${name} 0x${hex8(mask)} has bits outside the DIO pins (0x${hex8(VALID_DIO_MASK)})`,
    );
  }
}

/** Zero-padded 8-digit lower-case hex of a u32 (the R-T3 mask form, without `0x`). */
export function hex8(value: number): string {
  return (value >>> 0).toString(16).padStart(8, "0");
}

export interface DeviceInfo {
  uid: string;
  deviceNumber: number | null;
  port: string;
  version: string | null;
}

export interface VersionInfo {
  major: number;
  minor: number;
  patch: number;
  /** Always 2 for a device this SDK accepts. */
  protocolVersion: number;
}

/**
 * `caps` response (`OK dio=25 out=0 in=25 tick_hz=150000000
 * pattern_tick_hz=5000000 pattern=256 ring=16384 sync_period_min=1000
 * sync_period_max=1500000000 feat=0x000001ff evbuf=16384 warp_max=1500000000`).
 * Wire keys: `tick_hz`, `pattern_tick_hz`, `pattern`, `sync_period_min`,
 * `sync_period_max`, `feat`, `evbuf`, `warp_max`.
 */
export interface Capabilities {
  /** Number of DIO pins (25). */
  dio: number;
  /** Pins currently configured as outputs. */
  out: number;
  /** Pins currently configured as inputs. */
  in: number;
  /**
   * Frequency of the device time base in Hz: the unit of every time value
   * (`ts get` `t=`, `sync` ticks, `! TS` times). 150 MHz on the RP2350.
   */
  tickHz: number;
  /** Frequency of the pattern step clock in Hz (`holdTicks` unit). */
  patternTickHz: number;
  /** Maximum number of pattern steps. */
  patternMax: number;
  /** Timestamp ring capacity in events. */
  ring: number;
  /** Shortest sync period the device accepts, in ticks. */
  syncPeriodMin: number;
  /** Longest sync period the device accepts, in ticks. */
  syncPeriodMax: number;
  /** Feature bit mask (`FEAT_*`). */
  features: number;
  /** Capacity of the device event buffer behind `subscribe on`, in events. */
  evbuf: number;
  /** Largest correction the sync servo applies to the local clock, in ticks. */
  warpMax: number;
}

/** `caps.features` bit 0: multi-device clock sync (`sync` commands). */
export const FEAT_SYNC = 0x01;

/** `caps.features` bit 1: reset commands (`pattern reset` / `reset` / `bootsel`). */
export const FEAT_RESET = 0x02;

/** `caps.features` bit 2: `wdog`, `safety`, `failsafe clear`, `! FAILSAFE`. */
export const FEAT_WDOG = 0x04;

/** `caps.features` bit 3: `excl` (exclusive output groups). */
export const FEAT_EXCL = 0x08;

/** `caps.features` bit 4: `outputs reset`. */
export const FEAT_OUTRESET = 0x10;

/** `caps.features` bit 5: `rstinfo`. */
export const FEAT_RSTINFO = 0x20;

/** `caps.features` bit 6: `usbsafe`. */
export const FEAT_USBSAFE = 0x40;

/** `caps.features` bit 7: `pads`. */
export const FEAT_PADS = 0x80;

/** `caps.features` bit 8: `sync start_at`. */
export const FEAT_START_AT = 0x100;

/**
 * One feature bit of `caps feat=` (protocol-reference.md section 4, `caps`).
 * A host sends a command only when its bit is set; an older firmware answers
 * `UNKNOWN_CMD`. The values are the JSON spellings of the Rust SDK.
 */
export enum Feature {
  /** Bit 0: multi-device clock sync. */
  Sync = "sync",
  /** Bit 1: reset commands. */
  Reset = "reset",
  /** Bit 2: watchdog, `safety`, failsafe latch. */
  Wdog = "wdog",
  /** Bit 3: exclusive output groups. */
  Excl = "excl",
  /** Bit 4: `outputs reset`. */
  OutReset = "out_reset",
  /** Bit 5: `rstinfo`. */
  RstInfo = "rst_info",
  /** Bit 6: `usbsafe`. */
  UsbSafe = "usb_safe",
  /** Bit 7: `pads`. */
  Pads = "pads",
  /** Bit 8: `sync start_at`. */
  StartAt = "start_at",
}

/** Every defined feature, in bit order (bit 0 first). */
export const FEATURE_ALL: readonly Feature[] = [
  Feature.Sync,
  Feature.Reset,
  Feature.Wdog,
  Feature.Excl,
  Feature.OutReset,
  Feature.RstInfo,
  Feature.UsbSafe,
  Feature.Pads,
  Feature.StartAt,
];

/** The mask of all defined feature bits (bits 0-8). */
export const FEATURE_MASK = 0x1ff;

const FEATURE_BITS: Readonly<Record<Feature, number>> = {
  [Feature.Sync]: FEAT_SYNC,
  [Feature.Reset]: FEAT_RESET,
  [Feature.Wdog]: FEAT_WDOG,
  [Feature.Excl]: FEAT_EXCL,
  [Feature.OutReset]: FEAT_OUTRESET,
  [Feature.RstInfo]: FEAT_RSTINFO,
  [Feature.UsbSafe]: FEAT_USBSAFE,
  [Feature.Pads]: FEAT_PADS,
  [Feature.StartAt]: FEAT_START_AT,
};

/** The `caps.features` bit of a feature. */
export function featureBit(feature: Feature): number {
  return FEATURE_BITS[feature];
}

/** True if the feature bit is set in `caps.features`. */
export function hasFeature(caps: Capabilities, feature: Feature): boolean {
  return (caps.features & featureBit(feature)) !== 0;
}

/** The defined features whose bit is set, in bit order. */
export function featureList(caps: Capabilities): Feature[] {
  return FEATURE_ALL.filter((f) => hasFeature(caps, f));
}

/** True if bit 0 of `features` (sync capability) is set. */
export function hasSync(caps: Capabilities): boolean {
  return hasFeature(caps, Feature.Sync);
}

/** True if the device supports `pattern reset` / `reset` / `bootsel`. */
export function hasReset(caps: Capabilities): boolean {
  return hasFeature(caps, Feature.Reset);
}

// --- safety functions (docs/sdk-api-design.md "Safety types") ---

/** Smallest enabled watchdog timeout in milliseconds (`wdog <ms>`). */
export const WDOG_MIN_MS = 100;

/** Largest watchdog timeout in milliseconds. */
export const WDOG_MAX_MS = 10_000;

/** Most exclusive groups the device holds (`excl set`). */
export const MAX_EXCLUSIVE_GROUPS = 16;

/** Why the failsafe latch is set (`safety cause=`); `none` when it is clear. */
export type FailsafeCause = "none" | "wdog" | "usb";

const FAILSAFE_CAUSES: readonly FailsafeCause[] = ["none", "wdog", "usb"];

/** Parse the wire spelling of a failsafe cause (exact, lower case). */
export function failsafeCauseFromName(name: string): FailsafeCause | undefined {
  return FAILSAFE_CAUSES.find((c) => c === name);
}

/** Cause of the last restart (`rstinfo cause=`). */
export type ResetCause = "por" | "wdt" | "soft" | "bor" | "other";

const RESET_CAUSES: readonly ResetCause[] = ["por", "wdt", "soft", "bor", "other"];

/** Parse the wire spelling of a reset cause (exact, lower case). */
export function resetCauseFromName(name: string): ResetCause | undefined {
  return RESET_CAUSES.find((c) => c === name);
}

/** `safety` response: the volatile safety state of the device. */
export interface SafetyState {
  /** Configured watchdog timeout in milliseconds, 0 = disabled. */
  wdogMs: number;
  /** Time left (rounded up) before this command restarted the timer; 0 when disabled or latched. */
  remainingMs: number;
  /** The failsafe latch. */
  failsafe: boolean;
  /** The cause of the latch (the first cause is kept); `none` exactly when `failsafe` is false. */
  cause: FailsafeCause;
  /** The `usbsafe` setting. */
  usbsafe: boolean;
  /** Number of exclusive groups, 0-16. */
  excl: number;
}

/** `rstinfo` response: the cause and time of the last restart. */
export interface ResetInfo {
  cause: ResetCause;
  /** Milliseconds since the restart (exact up to 2^53-1, like every counter of this SDK). */
  uptimeMs: number;
  /** A value that differs at every restart: a changed value means the safety settings must be re-applied. */
  boot: number;
}

/** `pads` response: the recorded outputs and the level read back from the pads, both logical masks. */
export interface Pads {
  out: number;
  pad: number;
}

/**
 * The declared settings of a `safety.toml`: what the device must look like
 * after `applySafety`. `defaultSafetyConfig()` is the content of a file with
 * only `version = 2`.
 */
export interface SafetyConfig {
  /** `watchdog.timeout_ms`: 0 = disabled, otherwise 100-10000. */
  watchdogMs: number;
  /** `usb.safe`: `usbsafe on` when true. */
  usbsafe: boolean;
  /** One pin mask per `[[exclusive]]`, in file order (at most 16, each a subset of `VALID_DIO_MASK` with at least 2 bits). */
  groups: number[];
}

/** Everything off: no watchdog, `usbsafe off`, no groups. */
export function defaultSafetyConfig(): SafetyConfig {
  return { watchdogMs: 0, usbsafe: false, groups: [] };
}

/** `state` response: input and output levels as physical GP bit masks. */
export interface IoState {
  inputs: number;
  outputs: number;
}

/**
 * The digital I/O part of the pin map: the 8 `key=value` fields of `map get`
 * (`v=3 fn_count=<n> flags=... edge=...`). All masks are physical GP bits.
 * Pins owned by a function instance appear in none of the masks.
 */
export interface PinMap {
  /** Reserved, must be 0 in v2. */
  flags: number;
  /** `dir`: 1 = output. */
  direction: number;
  /** `pu`: pull-up (inputs only, exclusive with `pullDown`). */
  pullUp: number;
  /** `pd`: pull-down (inputs only). */
  pullDown: number;
  /** `def`: initial output level (outputs only). */
  outDefault: number;
  /** `opol`: output polarity inversion (outputs only). */
  outPolarity: number;
  /** `ipol`: input polarity inversion (inputs only). */
  inPolarity: number;
  /** `edge`: inputs watched for input events (`subscribe on`, `ts arm`). */
  edge: number;
}

/**
 * `map get` response: the digital I/O map and the number of function
 * instances (`OK v=3 fn_count=<n> flags=0x00 dir=... edge=...`).
 */
export interface MapView {
  /** The digital I/O part. Valid (R-M1) or the response is refused. */
  pins: PinMap;
  /** Number of function instances in the active map. */
  fnCount: number;
}

/**
 * The device's default map: every pin an input with pull-down and edge
 * events enabled (R-M4).
 */
export function defaultPinMap(): PinMap {
  return {
    flags: 0,
    direction: 0,
    pullUp: 0,
    pullDown: VALID_DIO_MASK,
    outDefault: 0,
    outPolarity: 0,
    inPolarity: 0,
    edge: VALID_DIO_MASK,
  };
}

/** Check every R-M1 rule; the error names the offending field. */
export function validatePinMap(map: PinMap): void {
  const invalid = (msg: string): SdkError => SdkError.invalidArgument(msg);

  if (!Number.isInteger(map.flags) || map.flags < 0 || map.flags > 0xff) {
    throw invalid(`flags ${map.flags} is not a u8`);
  }
  if (map.flags !== 0) {
    throw invalid(`flags 0x${map.flags.toString(16).padStart(2, "0")}: all bits are reserved and must be 0`);
  }
  const masks: Array<[string, number]> = [
    ["direction", map.direction],
    ["pullUp", map.pullUp],
    ["pullDown", map.pullDown],
    ["outDefault", map.outDefault],
    ["outPolarity", map.outPolarity],
    ["inPolarity", map.inPolarity],
    ["edge", map.edge],
  ];
  for (const [name, value] of masks) {
    if (!isU32(value)) throw invalid(`${name} ${value} is not an unsigned 32-bit integer`);
  }

  const outputs = map.direction;
  const inputs = (VALID_DIO_MASK & ~map.direction) >>> 0;
  if (((map.direction & ~VALID_DIO_MASK) >>> 0) !== 0) {
    throw invalid(`direction 0x${hex8(map.direction)} has bits outside the DIO pins`);
  }
  const subset = (name: string, value: number, allowed: number, what: string): void => {
    if (((value & ~allowed) >>> 0) !== 0) {
      throw invalid(`${name} 0x${hex8(value)} has bits that are not ${what}`);
    }
  };
  subset("pullUp", map.pullUp, inputs, "DIO input pins");
  subset("pullDown", map.pullDown, inputs, "DIO input pins");
  const both = (map.pullUp & map.pullDown) >>> 0;
  if (both !== 0) {
    throw invalid(`pullUp & pullDown 0x${hex8(both)}: a pin cannot have both pulls`);
  }
  subset("outDefault", map.outDefault, outputs, "output pins");
  subset("outPolarity", map.outPolarity, outputs, "output pins");
  subset("inPolarity", map.inPolarity, inputs, "DIO input pins");
  subset("edge", map.edge, inputs, "DIO input pins");
}

/**
 * The `map stage` command lines that load `map` as a draft
 * (docs/20-pin-map.md section 8.2): `map stage count=<n>` followed by
 * `map stage row=<i> of=<n> data=<items>` lines, each row at most
 * `STAGE_ROW_DATA_BYTES` bytes of data (the same row breaks as the firmware's
 * own transcripts). Every DIO pin is stated, so the draft equals this map and
 * has no function instances. Refuses to encode an invalid map.
 */
export function pinMapToStageCommands(map: PinMap): string[] {
  return stageLines(pinMapDraftItems(map));
}

/**
 * The draft that states `map`, as the text `Connection.mapStage` takes
 * (`version=3;[pins];GP0=...;...`, items separated by `;`). Every DIO pin is
 * stated and no function instance, so staging, checking and committing it
 * replaces the whole map with this one; a function instance the device runs
 * is then removed (or refused with `ERR BUSY`). Refuses to encode an invalid
 * map.
 */
export function pinMapToDraft(map: PinMap): string {
  return pinMapDraftItems(map).join(";");
}

function pinMapDraftItems(map: PinMap): string[] {
  validatePinMap(map);
  const bool = (mask: number, bit: number): string => ((mask & bit) !== 0 ? "true" : "false");
  const items = ["version=3", "[pins]"];
  for (let gp = 0; gp < 32; gp++) {
    const bit = (1 << gp) >>> 0;
    if (((VALID_DIO_MASK & bit) >>> 0) === 0) continue;
    if ((map.direction & bit) !== 0) {
      items.push(
        `GP${gp}=dir=out,def=${bool(map.outDefault, bit)},invert=${bool(map.outPolarity, bit)}`,
      );
    } else {
      const pull = (map.pullUp & bit) !== 0 ? "up" : (map.pullDown & bit) !== 0 ? "down" : "none";
      items.push(
        `GP${gp}=dir=in,pull=${pull},invert=${bool(map.inPolarity, bit)},edge=${bool(map.edge, bit)}`,
      );
    }
  }
  return items;
}

/**
 * The `map stage` lines (`count=` line, then the rows) for the draft items.
 * Greedy rows: an item never straddles a row and a row's data stays within
 * `STAGE_ROW_DATA_BYTES`, which is also what the firmware's own transcripts do.
 * An item longer than a row still gets a row of its own; the caller refuses
 * such items first.
 */
export function stageLines(items: readonly string[]): string[] {
  const rows: string[] = [];
  for (const item of items) {
    const last = rows.length - 1;
    if (last >= 0 && rows[last].length + 1 + item.length <= STAGE_ROW_DATA_BYTES) {
      rows[last] += `;${item}`;
    } else {
      rows.push(item);
    }
  }
  return [
    `map stage count=${rows.length}`,
    ...rows.map((data, i) => `map stage row=${i} of=${rows.length} data=${data}`),
  ];
}

/** One pattern step: output levels held for `holdTicks` pattern ticks. */
export interface PatternStep {
  /** Logical output value (physical GP bits, subset of the direction mask). */
  outBits: number;
  /** Hold time in pattern ticks of `PATTERN_TICK_NS` ns; at least 1. */
  holdTicks: number;
}

/** Check host-side limits: DIO bits only, non-zero u32 hold. */
export function validatePatternStep(step: PatternStep): void {
  checkDioMask("outBits", step.outBits);
  if (!isU32(step.holdTicks)) {
    throw SdkError.invalidArgument(`holdTicks ${step.holdTicks} is not an unsigned 32-bit integer`);
  }
  if (step.holdTicks === 0) {
    throw SdkError.invalidArgument("holdTicks must be at least 1");
  }
}

/** Text form for `pattern add`: `<outBits>:<holdTicks>`, e.g. `0x1:5`. */
export function patternStepToText(step: PatternStep): string {
  validatePatternStep(step);
  return `0x${step.outBits.toString(16)}:${step.holdTicks}`;
}

/**
 * Hold time in nanoseconds (the tick part only; the fixed ~133 ns PIO
 * overhead of each step is not included, R-PT5).
 */
export function patternStepHoldNs(step: PatternStep): number {
  return step.holdTicks * PATTERN_TICK_NS;
}

/**
 * Convert a hold time in nanoseconds to pattern ticks. Only exact multiples
 * of `PATTERN_TICK_NS` are accepted (never rounded); the result must be
 * between 1 and 2^32-1 ticks.
 */
export function holdTicksFromNs(ns: number): number {
  if (!Number.isSafeInteger(ns) || ns < 0) {
    throw SdkError.invalidArgument(`${ns} ns is not a non-negative integer`);
  }
  if (ns % PATTERN_TICK_NS !== 0) {
    throw SdkError.invalidArgument(
      `${ns} ns is not a multiple of the ${PATTERN_TICK_NS} ns pattern tick`,
    );
  }
  const ticks = ns / PATTERN_TICK_NS;
  if (ticks === 0) throw SdkError.invalidArgument("hold time must be at least one tick");
  if (ticks > U32_MAX) throw SdkError.invalidArgument(`${ns} ns exceeds the u32 tick range`);
  return ticks;
}

export type PatternMode = "once" | "loop";

/** `loaded` = pattern data present but not started. */
export type PatternState = "idle" | "loaded" | "running" | "done";

/** `pattern status` response. */
export interface PatternStatus {
  state: PatternState;
  /** Step being output while running, else 0. */
  step: number;
  /** Completed passes. */
  loops: number;
  /** Steps in the pattern buffer. */
  total: number;
}

export type EdgeMode = "rising" | "falling" | "both";

/** `ts status` response. */
export interface TsStatus {
  armed: boolean;
  /** Events waiting in the device ring. */
  pending: number;
  /** The ring overflowed since the last `ts get`. */
  overflow: boolean;
  /** Peak number of events held in the device event buffer. */
  maxused: number;
}

/**
 * Which time base a timestamp is on (`k=` of `ts get`, `time_kind` of a
 * `! TS` block): the device's own tick counter (`local`, `k=0`), the time base
 * of the sync master with the servo locked (`global`, `k=1`) or in holdover
 * (`holdover`, `k=2`).
 */
export type TimeKind = "local" | "global" | "holdover";

const TIME_KINDS: readonly TimeKind[] = ["local", "global", "holdover"];

/** The time base of a wire code (0-2), or `undefined` for a reserved code. */
export function timeKindFromCode(code: number): TimeKind | undefined {
  return TIME_KINDS[code];
}

/** The wire code (0-2) of a time base. */
export function timeKindCode(kind: TimeKind): number {
  return TIME_KINDS.indexOf(kind);
}

/** One captured edge of `ts get`: `in=<inputs> t=<ticks> k=<kind>`. */
export interface TimestampEvent {
  /** Logical input values within the armed mask (polarity applied). */
  inputs: number;
  /**
   * 64-bit time in device ticks (`Capabilities.tickHz` per second); a
   * `bigint` because the wire carries a full u64.
   */
  ticks: bigint;
  /** The time base `ticks` is on. */
  kind: TimeKind;
}

export interface TimestampResult {
  events: TimestampEvent[];
  /** The FW reported a ring overflow since the last `ts get` (events were dropped). */
  overflow: boolean;
}

/** State of the sync servo (`sync status state=`). */
export type SyncServo = "unsynced" | "acquiring" | "locked" | "holdover";

const SYNC_SERVOS: readonly SyncServo[] = ["unsynced", "acquiring", "locked", "holdover"];

/** Parse the wire spelling of a servo state (exact, lower case). */
export function syncServoFromName(name: string): SyncServo | undefined {
  return SYNC_SERVOS.find((s) => s === name);
}

/**
 * Why a `sync start_at` was dropped (`start_reason=`): the servo was not
 * locked before loading (`not_locked`), the pulse to start on passed before
 * loading (`past`), the pulse count was out of range (`too_far`), the pattern
 * could not start at the loading pass (`pattern_refused`), the pattern engine
 * refused (`engine_refused`), the lock was lost after loading (`lock_lost`),
 * or it started clearly earlier than the target and was stopped
 * (`early_fire`).
 */
export type StartDropReason =
  | "not_locked"
  | "past"
  | "too_far"
  | "pattern_refused"
  | "engine_refused"
  | "lock_lost"
  | "early_fire";

const START_DROP_REASONS: readonly StartDropReason[] = [
  "not_locked",
  "past",
  "too_far",
  "pattern_refused",
  "engine_refused",
  "lock_lost",
  "early_fire",
];

/** Parse the wire spelling of a drop reason (exact, lower case). */
export function startDropReasonFromName(name: string): StartDropReason | undefined {
  return START_DROP_REASONS.find((r) => r === name);
}

/**
 * What became of the last `sync start_at` (`sync status start=`): nothing
 * pending (`idle`), accepted and not yet loaded (`scheduled`), loaded and
 * counting pulses (`armed`), the pattern started (`started`), or dropped, in
 * which case `reason` says why (`start_reason=`).
 */
export type SyncStart =
  | { state: "idle" | "scheduled" | "armed" | "started" }
  | { state: "dropped"; reason: StartDropReason };

/** `sync status` response. */
export interface SyncStatus {
  state: SyncServo;
  /** Servo generation (wraps at 256). */
  generation: number;
  /** Estimated frequency difference to the master, in ppm. */
  freqPpm: number;
  /** Latest residual in ticks (positive: ahead). */
  residualTick: number;
  /** Time spent in holdover, in ms (0 outside holdover). */
  holdoverMs: number;
  /** The pulse period this device expects, in ticks. */
  periodTick: number;
  /**
   * The interval between the last two valid pulses, in ticks (0 until two
   * were seen). Differs from `periodTick` when the periods were not matched.
   */
  seenTick: number;
  /** What became of the last `sync start_at`. */
  start: SyncStart;
}

// --- push events ---

/**
 * One input change of a `! TS` block: the logical level of every captured pin
 * after the edge, and the time of the edge.
 */
export interface InputEvent {
  /** Time in device ticks, on the block's `kind` base (a `bigint`: the wire carries a full u64). */
  ticks: bigint;
  /** Logical input word after the change (polarity applied). */
  inputs: number;
}

/** One decoded `! TS <base64>` block (docs/30-usb-protocol.md section 14.2). */
export interface EventBlock {
  /**
   * Block number, counting from 0 at every `subscribe on` and wrapping at
   * 65536. The host detects lost blocks from gaps.
   */
  seq: number;
  /** The device lost events of an unknown number (PIO FIFO stall) before this block. */
  stall: boolean;
  /** The last block of the subscription (sent ahead of the `OK` of `subscribe off`). */
  end: boolean;
  /**
   * Events the device counted and dropped between the previous accepted event
   * and the first of this block (exact up to 2^53-1; a larger count is refused
   * as a corrupt block).
   */
  lost: number;
  /** The time base of every time in the block. */
  kind: TimeKind;
  /** The events, oldest first. */
  events: InputEvent[];
}

/**
 * The block numbering a stream loss belongs to: the input event blocks
 * (`! TS` version 1) and the shift register sample blocks (`! TS` version 2)
 * each count their `seq` from 0, so a gap means a different thing in each.
 */
export type BlockStream = "inputs" | "shift";

/**
 * A loss the host found itself while receiving the stream, delivered in order
 * ahead of the block that revealed it. Losses the device counted travel in the
 * block (`EventBlock.lost`, `EventBlock.stall`).
 *
 * - `seq_gap`: blocks are missing; `missing` blocks were expected between the
 *   last block and the one with `seq == got`.
 * - `corrupt`: a `! TS` line could not be decoded (bad base64, a length that
 *   does not match its `count`, reserved codes). Its events are lost.
 * - `overflow`: this subscriber did not take events fast enough and the SDK's
 *   queue was full (`pushes` pushes dropped, `events` input events among them).
 *   The TypeScript SDK hands every push to the listeners synchronously and has
 *   no queue, so it never reports this; the member exists so the JSON form is
 *   the same in every SDK.
 */
export type StreamLoss =
  | { kind: "seq_gap"; stream: BlockStream; expected: number; got: number; missing: number }
  | { kind: "corrupt"; stream: BlockStream | null; reason: string }
  | { kind: "overflow"; pushes: number; events: number };

/**
 * Asynchronous push event from the device (`! ...` lines). The device sends
 * exactly these; an unrecognised line is logged and discarded by the transport
 * and never reaches a subscriber. The JSON form is the Rust SDK's
 * (`{"type":"events", ...block}`, `{"type":"loss","kind":"seq_gap",...}`).
 *
 * `failsafe` (a device with `FEAT_WDOG`) can be missed: `safety` is the source
 * of truth. Its `cause` is never `none`.
 */
export type PushEvent =
  | ({ type: "events" } & EventBlock)
  | ({ type: "loss" } & StreamLoss)
  | { type: "pattern_done"; loops: number }
  | { type: "pattern_timeout"; loops: number }
  | { type: "failsafe"; cause: "wdog" | "usb" }
  /** `! TS <base64>` with a shift block (block version 2): periodic samples of a `shift_in_per` instance while `subscribe on` is in effect. */
  | ({ type: "shift_samples" } & ShiftBlock)
  /** `! SHIFT_CHANGE`: a periodic shift register input changed. */
  | ({ type: "shift_change" } & ShiftChange)
  /** `! CLK_DONE fn=<id>`: a counted clock output sent its last pulse. */
  | { type: "clk_done"; function: string }
  /** `! SERVO_DONE fn=<id>`: a speed-limited servo move reached its target. */
  | { type: "servo_done"; function: string }
  /** `! SEQ_DONE`: an on-board bus sequence ended. */
  | ({ type: "seq_done" } & SeqDone)
  /** `! UART_RX`: bytes (or a framing error) received by a UART instance. */
  | ({ type: "uart_rx" } & UartRx)
  /** `! UART_TX_DONE fn=<id>`: the last stop bit of a `uartSend` is out. */
  | { type: "uart_tx_done"; function: string }
  /** `! BD <base64>`: one data block of a receive burst (judge it with a `BurstReceiver`). */
  | ({ type: "burst_data" } & BurstBlock)
  /** `! BURST_DONE`: a burst ended. */
  | ({ type: "burst_done" } & BurstDone);
