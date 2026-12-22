// ============================================================
// mock-device-core.ts — virtual Tcapi-DIO speaking the dio main wire
//
// The model behind the browser-only mock device (mock-device.ts). It is a
// text-line device: `execute("map get")` returns the wire lines a firmware
// would answer, so everything the GUI sees from the mock has the exact wire
// format of the dio main protocol: times are ticks of the 150 MHz time base
// (`caps tick_hz`), `ts get` rows are `in= t= k=`, `subscribe on` pushes
// `! TS <base64>` event blocks, a map is staged, checked and committed (the
// single-line replacement of the v2 wire is gone). Behaviour is pinned to the golden transcripts
// (`protocol/golden/*.txt`, replayed by mock-device-golden.test.ts), which
// are the single source of truth.
//
// Time is virtual: the owner moves it with `advanceTo` / `advance`. Pattern
// steps, `! PATTERN_DONE`, input timestamps and the event stream follow that
// clock, so tests are deterministic and the app drives it from the wall clock.
//
// `sync *` models one device's own state machine and the servo against an
// ideal clock (protocol/golden/sync.txt): a master hears its own pulses, a
// slave hears the pulse train an external master sends (`syncTrain`). The
// servo runs from the pulse count and the silence since the last pulse; clock
// offsets (`clock_ppm`), pulse widths and the PIO-latched `sync start_at` are
// not modelled.
//
// The safety functions (docs/30-usb-protocol.md section 12 of the firmware,
// protocol/golden/safety.txt) are modelled too: the watchdog and the failsafe
// latch, exclusive output groups, `outputs reset`, `usbsafe` with a USB link
// model (`setUsbState` / `setDtr`), `rstinfo` and restarts (`reboot`), `pads`.
//
// Not modelled (the golden cases that need them are excluded from the replay
// and the app reports them as unsupported): flash write faults, the pattern
// wall-clock timeout and binary framing.
// ============================================================

import {
  FEAT_EXCL,
  FEAT_OUTRESET,
  FEAT_PADS,
  FEAT_RSTINFO,
  FEAT_USBSAFE,
  FEAT_WDOG,
  FEATURES_ALL,
} from "./features";
import { BusFault, BusWorld } from "./mock-bus";
import { PIN_MAP_DEFAULT, type WirePinMap } from "./pinmap";
import { VALID_DIO_MASK } from "./pins";
import {
  isShiftKind,
  SHIFT_KINDS,
  ShiftFault,
  ShiftUnsupported,
  ShiftWorld,
  type FnView,
  type PartSetup,
  type ShiftExpectation,
} from "./mock-shift";
import { encodeTsLine, type TimeKindCode, type TsEvent } from "./ts-block";

export const FW_VERSION = "0.1.3";
export const PROTO_VERSION = 2;
/// UID of the golden simulator; the app overrides it per mock device.
export const GOLDEN_UID = "0000000000000000";
/// Feature bit each safety command needs; a device without the bit does not
/// know the command (`ERR UNKNOWN_CMD`), like firmware from before the bit.
const COMMAND_FEATURE: Readonly<Record<string, number>> = {
  wdog: FEAT_WDOG,
  safety: FEAT_WDOG,
  failsafe: FEAT_WDOG,
  outputs: FEAT_OUTRESET,
  excl: FEAT_EXCL,
  usbsafe: FEAT_USBSAFE,
  rstinfo: FEAT_RSTINFO,
  pads: FEAT_PADS,
};
const DIO = 25;
/// Frequency of the device time base (`caps tick_hz`): every time on the wire
/// is a count of these ticks.
export const TICK_HZ = 150_000_000;
/// Frequency of the pattern step clock (`caps pattern_tick_hz`): the unit of
/// a step's hold.
export const PATTERN_TICK_HZ = 5_000_000;
/// Nanoseconds of one pattern tick (200 ns at 5 MHz).
const PATTERN_TICK_NS = 1_000_000_000 / PATTERN_TICK_HZ;
/// Fixed PIO overhead paid by every pattern step (R-PT5).
const STEP_OVERHEAD_NS = 133;
const PATTERN_MAX = 256;
/// Timestamp ring capacity (`caps ring`).
const TS_RING = 16384;
/// Largest `ts get` the protocol answers in one response.
const TS_GET_MAX = 63;
/// Capacity of the device event buffer behind `subscribe on` (`caps evbuf`).
const EVBUF = 16384;
const SYNC_PERIOD_MIN = 1000;
const SYNC_PERIOD_MAX = 1_500_000_000;
const SYNC_PERIOD_DEFAULT = 150_000;
const WARP_MAX = 1_500_000_000;
const MAX_LINE_BYTES = 256;
const DEVNUM_UNASSIGNED = 255;
/// A block of the event stream leaves at once when this many events wait.
const STREAM_EVENTS_TRIGGER = 128;
/// ... or this long after the last block left.
const STREAM_FLUSH_NS = 2_000_000;
/// Pulses a sync servo must hear on its grid before it locks (the first one,
/// the marker, is the origin).
const SYNC_LOCK_PULSES = 33;
/// Periods without a pulse after which a locked servo holds over.
const SYNC_HOLDOVER_PERIODS = 4;
/// How long a held estimate stays valid after the last pulse (222 ms).
const SYNC_GUARANTEE_TICKS = (222 * TICK_HZ) / 1000;
/// Ticks in one millisecond.
const TICKS_PER_MS = TICK_HZ / 1000;

/// The ticks of the device time base at virtual time `ns` (150 MHz: 3 ticks
/// per 20 ns; whole ticks only).
export function ticksAt(ns: number): number {
  return Math.floor((ns * 3) / 20);
}

export const HELP_LINES: readonly string[] = [
  "  version                                  Get firmware version",
  "  caps                                     Get device capabilities",
  "  caps fn [<from>]                         Get what each function kind can do (paged, next=)",
  "  info                                     Get device UID and number",
  "  devnum <n>                               Set device number (0-254, 255=clear)",
  "  ping <u32>                               Echo a number",
  "  map get|save|default|stage|check|commit|usage  Pin map operations",
  "  map fn [<from>]                          List the function instances (paged, next=)",
  "  read                                     Read all inputs",
  "  write <val> <mask>                       Set outputs",
  "  state                                    Get inputs and outputs",
  "  pattern add|run|stop|reset|status        Output pattern operations",
  "  ts arm|disarm|get|status                 Timestamp operations",
  "  subscribe on|off                         Input change events",
  "  xfer diag                                Get the stream diagnostic counters",
  "  sync arm|master|start|stop|disarm        Multi-device time sync",
  "  sync status|period|start_at <time> ...   Sync state and period; start the pattern at a global time",
  "  wdog <ms>                                Set the watchdog timeout (0=off, 100-10000)",
  "  safety                                   Get the safety state",
  "  failsafe clear                           Release the failsafe latch",
  "  outputs reset                            Return all outputs to their defaults",
  "  excl set|clear|get                       Exclusive output groups",
  "  usbsafe on|off                           Failsafe when the USB link is lost",
  "  rstinfo                                  Get the reset cause and uptime",
  "  pads                                     Read the output pad levels",
  "  bus xfer|seq|burst <id> ...              Bus transaction, on-board sequence, burst transfer",
  "  spi caps|cfg|xfer                        SPI bus limits, settings, transfer",
  "  i2c caps|cfg|read|write|write_read|scan  I2C bus limits, settings, transfers, scan",
  "  uart caps|cfg|send|rx                    UART limits, settings, send, receive",
  "  pwm set|start|stop|state <id>            PWM output",
  "  servo set|move|release|start|stop|state <id>  Servo output",
  "  clk set|start|stop|state <id>            Clock output",
  "  shift cfg|get|set|update|start|stop|read <id>  Shift register input and output",
  "  reset                                    Reboot the device",
  "  bootsel                                  Reboot into the USB bootloader",
  "  help                                     Show this help",
];

/// Smallest / largest enabled watchdog timeout in milliseconds.
const WDOG_MIN_MS = 100;
const WDOG_MAX_MS = 10_000;
/// Most exclusive groups the device holds.
const MAX_EXCLUSIVE_GROUPS = 16;
const NS_PER_MS = 1_000_000;

/// Why the failsafe latch is set (`safety cause=`).
export type FailsafeCause = "none" | "wdog" | "usb";
/// Cause of the last restart (`rstinfo cause=`).
export type ResetCause = "por" | "wdt" | "soft" | "bor" | "other";
/// USB device state seen by the firmware (golden `~ usb`).
export type UsbState = "configured" | "suspend" | "reset" | "unenumerated";

/// A request the model deliberately does not implement.
export class UnsupportedCommand extends Error {}

/// Device error answered as `ERR <name>`.
class DeviceError extends Error {
  /// `data` is the `key=value` tail of the errors that carry some
  /// (`ERR EXCLUSIVE group=<i> mask=0x%08x`); `lines` are the continuation
  /// lines of a counted error (`ERR BAD_MAP count=<n>`), each already in its
  /// wire form (two spaces and the payload).
  constructor(
    readonly code: string,
    readonly data: string = "",
    readonly lines: readonly string[] = [],
  ) {
    super(code);
  }
}

/// The first exclusive group of `groups` with two or more pins ON in `state`
/// (a logical output word), as the error the device answers; null when the
/// state is allowed.
function exclusiveViolation(state: number, groups: readonly number[]): DeviceError | null {
  const index = groups.findIndex((g) => popcount(state & g) >= 2);
  if (index < 0) return null;
  return new DeviceError("EXCLUSIVE", `group=${index} mask=${hex8(groups[index])}`);
}

type EdgeMode = "rising" | "falling" | "both";
type PatternState = "idle" | "loaded" | "running" | "done";
/// Role of the device in `sync *` (protocol/golden/sync.txt):
///   none --arm--> slave (hears an external master's pulses)
///   none --master [period]--> master-ready --start--> master-sending
///   master-ready | master-sending --stop--> master-stopped
///   disarm: any role -> none, always OK
type SyncRole = "none" | "slave" | "master-ready" | "master-sending" | "master-stopped";
/// State of the sync servo (`sync status state=`).
export type SyncServoState = "unsynced" | "acquiring" | "locked" | "holdover";

/// A train of sync pulses on GP28: pulse n rises at `startTick + n * period`
/// (the first one, the marker, is the origin of the global time). `stopTick`
/// ends it: only pulses that rise before it are sent.
interface PulseTrain {
  startTick: number;
  period: number;
  stopTick: number | null;
}

/// What the servo made of the pulses it heard, at one instant.
interface ServoView {
  state: SyncServoState;
  seenTick: number;
  holdoverMs: number;
  /// Origin of the global time (the marker's tick) while locked or holding.
  origin: number;
}

interface Step {
  out: number;
  hold: number;
}
interface TsEntry {
  inputs: number;
  /// Time on the device's own tick counter.
  ticks: number;
}

/// Where a map draft comes from: the rows of `map stage`.
interface Draft {
  count: number;
  rows: (string | undefined)[];
}

/// The errors the simulator can be told to answer once (`~ fault map_*`).
export type MapFault = "map_no_resource" | "map_bad_map" | "map_busy";

/// The kinds of function instance the model carries in a map and answers
/// `set` / `start` / `stop` / `state` for (the shift registers have their own
/// commands: mock-shift.ts).
const INSTANCE_KINDS: readonly string[] = ["pwm", "servo", "clk", "clk_count", ...SHIFT_KINDS];
/// The kinds a map may hold and `map fn` lists without the model driving them:
/// the bus kinds need the allocator of the firmware (engines, DMA channels,
/// buffer) and have no commands here. Any other kind is refused as not modelled.
const LISTED_KINDS: readonly string[] = ["spi", "i2c", "uart"];

/// One block of the event stream that has not left yet.
interface StreamState {
  seq: number;
  /// Reference instant of the next block and the pins at that instant.
  refTicks: number;
  refPins: number;
  refKind: TimeKindCode;
  pending: TsEvent[];
  /// Virtual time (ns) of the last block that left (or of the subscribe).
  lastSendNs: number;
  /// The next block carries the STALL flag (a capture restarted).
  stall: boolean;
  /// Lines of blocks closed between two polls; they leave at the next poll.
  held: string[];
}

export interface MockDeviceOptions {
  uid?: string;
  /// Map stored in flash at power-up (applied at boot and after `reset`).
  flashMap?: WirePinMap | null;
  /// `caps feat=` word (default: every defined bit). Safety commands whose
  /// bit is missing answer `ERR UNKNOWN_CMD`.
  features?: number;
  /// Initial `devnum` (255 = unassigned).
  devnum?: number;
  /// Wire output pin k to input pin k (rig loopback) instead of leaving
  /// inputs to be driven externally with `driveInputs`.
  loopback?: boolean;
}

function hex8(v: number): string {
  return "0x" + (v >>> 0).toString(16).padStart(8, "0");
}
function hex2(v: number): string {
  return "0x" + (v & 0xff).toString(16).padStart(2, "0");
}

function parseU32(tok: string | undefined): number | null {
  if (tok === undefined || !/^(0[xX][0-9a-fA-F]+|[0-9]+)$/.test(tok)) return null;
  const v = Number(tok);
  return Number.isSafeInteger(v) && v <= 0xffffffff ? v : null;
}

/// Parse a number or fail with BAD_PARAM.
function u32(tok: string | undefined): number {
  const v = parseU32(tok);
  if (v === null) throw new DeviceError("BAD_PARAM");
  return v;
}

function noArgs(args: string[]): void {
  if (args.length > 0) throw new DeviceError("BAD_PARAM");
}

function bitsOf(mask: number): number[] {
  const bits: number[] = [];
  for (let b = 0; b < 32; b++) if ((mask >>> b) & 1) bits.push(b);
  return bits;
}

function popcount(mask: number): number {
  return bitsOf(mask).length;
}

/// One pin of a map draft: `GP<n>=dir=in,pull=up,invert=true,edge=false`.
interface DraftPin {
  dir: "in" | "out";
  pull: "up" | "down" | "none" | null;
  def: boolean | null;
  invert: boolean | null;
  edge: boolean | null;
}

function badMap(word: string): DeviceError {
  return new DeviceError("BAD_MAP", word);
}

function draftBool(value: string): boolean {
  const v = value.toLowerCase();
  if (v === "true" || v === "1") return true;
  if (v === "false" || v === "0") return false;
  throw badMap("value");
}

function parseDraftPin(attrs: string): DraftPin {
  const pin: DraftPin = { dir: "in", pull: null, def: null, invert: null, edge: null };
  let dirGiven = false;
  for (const attr of attrs.split(",")) {
    const eq = attr.indexOf("=");
    if (eq <= 0) throw badMap("syntax");
    const key = attr.slice(0, eq).toLowerCase();
    const value = attr.slice(eq + 1);
    switch (key) {
      case "dir":
        if (value !== "in" && value !== "out") throw badMap("value");
        pin.dir = value;
        dirGiven = true;
        break;
      case "pull":
        if (value !== "up" && value !== "down" && value !== "none") throw badMap("value");
        pin.pull = value;
        break;
      case "def":
      case "default":
        pin.def = draftBool(value);
        break;
      case "invert":
        pin.invert = draftBool(value);
        break;
      case "edge":
        pin.edge = draftBool(value);
        break;
      default:
        throw badMap("key");
    }
  }
  if (!dirGiven) throw badMap("syntax");
  // R-M1: an output carries no pull and no edge capture; an input no default.
  if (pin.dir === "out" && (pin.pull !== null || pin.edge !== null)) throw badMap("pins");
  if (pin.dir === "in" && pin.def !== null) throw badMap("pins");
  return pin;
}

/// A function instance of a map: what the draft says of it.
interface FnInstance {
  id: string;
  kind: string;
  /// The items of its section, the text two drafts are compared by.
  spec: string;
  /// The DIO pins it takes (every `GP<n>` value of its items).
  pins: number;
  /// Started: by `autostart=true` in the map, or by its `start` command.
  running: boolean;
  /// The value in effect (`<kind> state actual=`): Hz, duty % or pulse µs.
  actual?: number;
}

/// The `map fn` row of an instance: `fn=<id> kind=<kind> <signal>=GP<n>...
/// running=<0|1>`. The signals are the pin items of its section, in the order
/// the map wrote them, a signal of several pins once per pin; `pin=` of a one-signal kind is
/// that kind's `out`.
function fnRow(fn: FnInstance): string {
  const signals = fn.spec.split(";").flatMap((item) => {
    const m = /^(\w+)=(GP\d+(?:,GP\d+)*)$/i.exec(item);
    if (m === null) return [];
    const signal = m[1] === "pin" ? "out" : m[1];
    // One token per pin, as the firmware prints a signal with several pins (`cs=GP5 cs=GP6`).
    return m[2].split(",").map((tok) => `${signal}=GP${Number(tok.slice(2))}`);
  });
  return [`fn=${fn.id}`, `kind=${fn.kind}`, ...signals, `running=${fn.running ? 1 : 0}`, ...settingTokens(fn)].join(" ");
}

/// The settings of the map each kind has (docs/30 11.4a, the table of `caps fn`): `autostart`,
/// `period_ns` and `buf`. A kind the table lacks has none.
const FN_SETTINGS: Record<string, { autostart: boolean; periodNs: boolean; buf: boolean }> = {
  pwm: { autostart: true, periodNs: true, buf: false },
  servo: { autostart: true, periodNs: true, buf: false },
  clk: { autostart: true, periodNs: true, buf: false },
  clk_count: { autostart: true, periodNs: true, buf: false },
  spi: { autostart: true, periodNs: false, buf: true },
  i2c: { autostart: true, periodNs: false, buf: true },
  shift_out: { autostart: true, periodNs: false, buf: true },
  shift_in_per: { autostart: true, periodNs: true, buf: true },
  shift_in: { autostart: false, periodNs: false, buf: true },
  uart: { autostart: false, periodNs: false, buf: true },
};

/// The `period_ns` the items of a section store, 0 when it names none.
function periodNsOf(spec: string): number {
  const item = spec.split(";").find((i) => /^period_ns=\d+$/.test(i));
  return item === undefined ? 0 : Number(item.slice("period_ns=".length));
}

/// The settings `map fn` reads back after `running=`, in the order `autostart`, `period_ns`, `buf`:
/// each when the kind has it or the stored value is not the default. The values are the stored
/// ones (unset is 0, not a device default), so a row pasted back into `map stage` is the same
/// instance.
function settingTokens(fn: FnInstance): string[] {
  const has = FN_SETTINGS[fn.kind] ?? { autostart: false, periodNs: false, buf: false };
  const autostart = autostartOf(fn.spec);
  const periodNs = periodNsOf(fn.spec);
  const buf = bufKbOf(fn.spec);
  const tokens: string[] = [];
  if (has.autostart || autostart) tokens.push(`autostart=${autostart ? 1 : 0}`);
  if (has.periodNs || periodNs !== 0) tokens.push(`period_ns=${periodNs}`);
  if (has.buf || buf !== 0) tokens.push(`buf=${buf}`);
  return tokens;
}

/// Whether two sections state the same instance: the stored settings compare by value (an absent
/// key, `0` and `false` are the same), `pin` is the `out` of a one-signal kind, and the written
/// form of a flag (`true` or `1`) does not matter.
function sameSpec(a: string, b: string): boolean {
  const canon = (spec: string): string => {
    const items = spec.split(";").filter((item) => !/^(autostart|period_ns|buf)=/.test(item));
    const own = items.map((item) => (item.startsWith("pin=") ? `out=${item.slice("pin=".length)}` : item));
    const settings = [autostartOf(spec) ? "autostart=1" : "", periodNsOf(spec) ? `period_ns=${periodNsOf(spec)}` : "", bufKbOf(spec) ? `buf=${bufKbOf(spec)}` : ""];
    return [...own, ...settings.filter((s) => s !== "")].join(";");
  };
  return canon(a) === canon(b);
}

/// The most function instances the device holds.
const MAX_FN_INSTANCES = 8;

/// The buffer in KB the items of a section ask for (`buf=4`), 0 when it names none.
function bufKbOf(spec: string): number {
  const item = spec.split(";").find((i) => /^buf=\d+$/.test(i));
  return item === undefined ? 0 : Number(item.slice("buf=".length));
}

/// Whether the items of a section make the instance start with the map (`autostart=true`, or `1`
/// as `map fn` writes it).
function autostartOf(spec: string): boolean {
  return spec.split(";").some((item) => item === "autostart=true" || item === "autostart=1");
}

/// An instance as the shift register model needs it: the pin of each signal and the sampling
/// period of its map.
function fnView(fn: FnInstance): FnView {
  const signals = new Map<string, number>();
  let periodNs = 0;
  for (const item of fn.spec.split(";")) {
    const pin = /^(\w+)=GP(\d+)$/i.exec(item);
    if (pin) signals.set(pin[1], Number(pin[2]));
    const period = /^period_ns=(\d+)$/.exec(item);
    if (period) periodNs = Number(period[1]);
  }
  return { id: fn.id, kind: fn.kind, signals, periodNs };
}

/// The one error line of a pin two owners claim: `pin=7 owner=fn.pwm0`.
function ownerLine(gp: number, owner: string): string {
  return `  pin=${gp} owner=fn.${owner}`;
}

/// Read the text of a v3 map draft (`docs/20-pin-map.md`): the `[pins]`
/// section into a map (an unlisted pin is an input with pull-down, no
/// inversion and the edge capture on) and the `[fn.<id>]` sections into
/// function instances. The first item must be `version=3`. A pin taken twice
/// (by two instances, or by an instance and `[pins]`) is one `ERR BAD_MAP
/// count=<n>` listing every such pin, lowest first, with its first owner.
function parseDraft(text: string): { map: WirePinMap; fns: FnInstance[] } {
  const items = text.split(";").map((item) => item.trim());
  if (items[0] !== "version=3") throw badMap("version");
  let section: "pins" | "fn" | "target" | null = null;
  let pinsSeen = false;
  const fns: FnInstance[] = [];
  const specs: string[][] = [];
  const pins = new Map<number, DraftPin>();
  for (const item of items.slice(1)) {
    if (item === "") continue;
    if (item.startsWith("[")) {
      if (!item.endsWith("]")) throw badMap("syntax");
      const name = item.slice(1, -1);
      if (name === "pins") {
        if (pinsSeen) throw badMap("section");
        pinsSeen = true;
        section = "pins";
      } else if (/^fn\.[A-Za-z0-9_]+$/.test(name)) {
        const id = name.slice("fn.".length);
        if (fns.some((f) => f.id === id)) throw badMap("duplicate");
        fns.push({ id, kind: "", spec: "", pins: 0, running: false });
        specs.push([]);
        section = "fn";
      } else if (/^target\.[A-Za-z0-9_]+$/.test(name)) {
        section = "target";
      } else {
        throw badMap("section");
      }
      continue;
    }
    if (section === null) throw badMap("syntax");
    if (section === "fn") {
      const fn = fns[fns.length - 1];
      specs[specs.length - 1].push(item);
      const eq = item.indexOf("=");
      if (eq <= 0) throw badMap("syntax");
      const key = item.slice(0, eq);
      const value = item.slice(eq + 1);
      if (key === "kind") fn.kind = value;
      else if (key === "autostart") fn.running = value === "true" || value === "1";
      else if (/^GP\d+(,GP\d+)*$/i.test(value)) {
        for (const tok of value.split(",")) {
          const gp = Number(tok.slice(2));
          if (gp > 31 || ((VALID_DIO_MASK >>> gp) & 1) === 0) throw badMap("pin");
          fn.pins = (fn.pins | (1 << gp)) >>> 0;
        }
      }
      continue;
    }
    if (section !== "pins") continue;
    const m = /^GP(\d+)=(.*)$/i.exec(item);
    if (!m) throw badMap("syntax");
    const gp = Number(m[1]);
    if (gp > 31 || ((VALID_DIO_MASK >>> gp) & 1) === 0) throw badMap("pin");
    if (pins.has(gp)) throw badMap("pin");
    pins.set(gp, parseDraftPin(m[2]));
  }
  fns.forEach((fn, i) => {
    if (fn.kind === "") throw badMap("kind");
    fn.spec = specs[i].join(";");
  });
  // Pins claimed twice: the first owner is named, every pin is listed.
  const owner = new Map<number, string>();
  const conflicts: string[] = [];
  const claim = (gp: number, id: string) => {
    const first = owner.get(gp);
    if (first === undefined) owner.set(gp, id);
    else if (!conflicts.some((c) => c.startsWith(`  pin=${gp} `))) conflicts.push(ownerLine(gp, first));
  };
  for (const fn of fns) for (const gp of bitsOf(fn.pins)) claim(gp, fn.id);
  for (const gp of pins.keys()) {
    const first = owner.get(gp);
    if (first !== undefined && !conflicts.some((c) => c.startsWith(`  pin=${gp} `))) {
      conflicts.push(ownerLine(gp, first));
    }
  }
  if (conflicts.length > 0) {
    conflicts.sort((a, b) => Number(/pin=(\d+)/.exec(a)?.[1]) - Number(/pin=(\d+)/.exec(b)?.[1]));
    throw new DeviceError("BAD_MAP", `count=${conflicts.length}`, conflicts);
  }
  const map: WirePinMap = { ...PIN_MAP_DEFAULT };
  for (const fn of fns) {
    // A pin an instance owns is in no mask of the digital I/O part.
    map.pull_down = (map.pull_down & ~fn.pins) >>> 0;
    map.edge = (map.edge & ~fn.pins) >>> 0;
  }
  for (const [gp, pin] of pins) {
    const bit = (1 << gp) >>> 0;
    const clear = (mask: number) => (mask & ~bit) >>> 0;
    map.pull_down = clear(map.pull_down);
    map.edge = clear(map.edge);
    if (pin.dir === "out") {
      map.direction = (map.direction | bit) >>> 0;
      if (pin.def === true) map.out_default = (map.out_default | bit) >>> 0;
      if (pin.invert === true) map.out_polarity = (map.out_polarity | bit) >>> 0;
    } else {
      if (pin.pull === "up") map.pull_up = (map.pull_up | bit) >>> 0;
      else if (pin.pull !== "none") map.pull_down = (map.pull_down | bit) >>> 0;
      if (pin.invert === true) map.in_polarity = (map.in_polarity | bit) >>> 0;
      if (pin.edge !== false) map.edge = (map.edge | bit) >>> 0;
    }
  }
  return { map, fns };
}

function mapText(m: WirePinMap, fnCount: number): string {
  return (
    `v=3 fn_count=${fnCount} flags=${hex2(m.flags)} dir=${hex8(m.direction)} pu=${hex8(m.pull_up)} ` +
    `pd=${hex8(m.pull_down)} def=${hex8(m.out_default)} opol=${hex8(m.out_polarity)} ` +
    `ipol=${hex8(m.in_polarity)} edge=${hex8(m.edge)}`
  );
}

/// `caps fn` rows (protocol/golden/map-v3.txt): one per function kind the
/// device knows. Served in pages of `FN_CAPS_PAGE` rows (the golden's page
/// size at the 1024-byte payload limit).
const FN_CAPS: readonly string[] = [
  "  kind=spi ver=1 signals=sck,mosi,miso,cs pins=0x0c7fffff cs_max=4 freq_hz_min=1000 freq_hz_max=18750000 safety=n/a time=none burst_buf=8192",
  "  kind=i2c ver=1 signals=sda,scl pins=0x0c7fffff freq_hz_min=10000 freq_hz_max=1000000 addr_min=8 addr_max=119 xfer_max=128 safety=n/a time=none burst_buf=8192",
  "  kind=pwm ver=1 signals=out pins=0x007fffff share_group=pwm_slice freq_hz_min=9 freq_hz_max=25000000 duty_steps_min=10000 safety=stop_low time=pio tick_ns=6",
  "  kind=servo ver=1 signals=out pins=0x007fffff share_group=pwm_slice period_ns_default=20000000 pulse_us_min=500 pulse_us_max=2500 step_ns=500 safety=stop_low time=none",
  "  kind=clk ver=1 signals=out pins=0x0c7fffff freq_hz_min=0.5 freq_hz_max=30000000 safety=stop_low time=none",
  "  kind=clk_count ver=1 signals=out pins=0x0c7fffff freq_hz_min=0.5 freq_hz_max=30000000 pulses_max=4294967295 safety=stop_low time=none",
  "  kind=shift_in ver=1 signals=clk,data,load pins=0x0c7fffff bits_max=512 freq_hz_min=100 freq_hz_max=10000000 safety=n/a time=none",
  "  kind=shift_in_per ver=1 signals=clk,data,load pins=0x0c7fffff bits_max=512 freq_hz_min=100 freq_hz_max=10000000 period_us_min=100 period_us_max=20000000 safety=n/a time=pio tick_ns=6",
  "  kind=shift_out ver=1 signals=clk,data,latch,oe,clear pins=0x0c7fffff bits_max=512 freq_hz_min=100 freq_hz_max=10000000 safety=stop_low time=none",
  "  kind=uart ver=1 signals=tx,rx pins=0x0c7fffff baud_min=300 baud_max=1000000 format=8n1 safety=stop_high time=none",
];
/// Rows of the first `caps fn` page (the next page starts at this kind).
const FN_CAPS_PAGE = 6;

/// `map usage` rows of a map without function instances.
const MAP_USAGE_EMPTY: readonly string[] = [
  "  kind=spi left=3 buf_used=0 buf_total=192",
  "  kind=i2c left=1 buf_used=0 buf_total=192",
  "  kind=pwm left=8 buf_used=0 buf_total=192",
  "  kind=servo left=8 buf_used=0 buf_total=192",
  "  kind=clk left=3 buf_used=0 buf_total=192",
  "  kind=clk_count left=3 buf_used=0 buf_total=192",
  "  kind=shift_in left=2 buf_used=0 buf_total=192",
  "  kind=shift_in_per left=1 buf_used=0 buf_total=192",
  "  kind=shift_out left=2 buf_used=0 buf_total=192",
  "  kind=uart left=1 buf_used=0 buf_total=192",
];

function parseStep(tok: string): Step {
  const parts = tok.split(":");
  if (parts.length !== 2) throw new DeviceError("BAD_PARAM");
  const out = u32(parts[0]);
  const hold = u32(parts[1]);
  if (hold === 0) throw new DeviceError("BAD_PARAM");
  return { out, hold };
}

export class MockDeviceCore {
  /// Virtual time in nanoseconds.
  nowNs = 0;

  private readonly uidValue: string;
  private readonly loopback: boolean;
  private readonly features: number;
  private flashMap: WirePinMap | null;
  private devnum: number;

  private map: WirePinMap = { ...PIN_MAP_DEFAULT };
  /// Logical output latch (`state out=`).
  private latch = 0;
  /// Physical level of the input pins (raw, DIO bits only).
  private phys = 0;
  /// The event stream of `subscribe on`, null while not subscribed.
  private stream: StreamState | null = null;
  /// Blocks the stream sent since boot (`xfer diag blocks=`).
  private blocksSent = 0;
  /// Most events the stream's buffer held at one time (`xfer diag maxused=`).
  private streamMaxUsed = 0;
  private readonly pending: string[] = [];

  private steps: Step[] = [];
  private patState: PatternState = "idle";
  private patStep = 0;
  private patLoops = 0;
  private patMode: "once" | "loop" = "once";
  private patRepeat = 1;
  private patStepEndNs = 0;

  private tsArmed = false;
  private tsMask = 0;
  private tsMode: EdgeMode = "rising";
  private tsRing: TsEntry[] = [];
  private tsOverflow = false;
  private tsMaxUsed = 0;

  /// Function instances of the active map. Only their identity, pins and
  /// run state are modelled (no allocator, no engines): see `INSTANCE_KINDS`.
  private fns: FnInstance[] = [];
  /// The instances of the map saved in flash (`map save`): restored at boot.
  private flashFns: FnInstance[] = [];
  /// The shift register instances and the parts on their wires.
  private readonly shift = new ShiftWorld({
    nowNs: () => this.nowNs,
    ticksAt,
  });
  /// An error the next `map check` / `map commit` answers once
  /// (`armMapFault`), as the simulator's `~ fault map_*` does.
  private mapFault: MapFault | null = null;
  /// The map draft staged with `map stage`, null before the first.
  private draft: Draft | null = null;
  /// The SPI, I2C and UART instances (mock-bus.ts).
  private readonly bus = new BusWorld();

  private syncRole: SyncRole = "none";
  /// Generation of the servo: counts the starts of an estimate.
  private syncGen = 0;
  /// The pulse period the servo expects (`sync period`, `sync master`).
  private syncPeriod = SYNC_PERIOD_DEFAULT;
  /// Tick at which a slave was armed: pulses before it are not heard.
  private syncArmTick = 0;
  /// The master's own pulses (after `sync start`).
  private ownTrain: PulseTrain | null = null;
  /// An external master's pulses on the bus (`syncTrain`).
  private busTrain: PulseTrain | null = null;

  // --- safety (all volatile: a restart clears them) ---
  private wdogMs = 0;
  /// Virtual time of the last request answered `OK` (restarts the watchdog).
  private lastOkNs = 0;
  private failsafe = false;
  private failsafeCause: FailsafeCause = "none";
  private usbsafe = false;
  private groups: number[] = [];

  // --- link and restart bookkeeping ---
  private dtr = true;
  private usbState: UsbState = "configured";
  private resetCause: ResetCause = "por";
  private bootCount = 1;
  private bootNs = 0;

  constructor(opts: MockDeviceOptions = {}) {
    this.uidValue = opts.uid ?? GOLDEN_UID;
    this.loopback = opts.loopback ?? false;
    this.features = opts.features ?? FEATURES_ALL;
    this.flashMap = opts.flashMap ? { ...opts.flashMap } : null;
    this.devnum = opts.devnum ?? DEVNUM_UNASSIGNED;
    this.boot();
  }

  // ---------------------------------------------------------------- state

  /// Current RAM pin map.
  get currentMap(): WirePinMap {
    return { ...this.map };
  }
  /// Logical output latch.
  get outputs(): number {
    return this.latch;
  }
  /// Logical input word (polarity applied, input pins only).
  get inputs(): number {
    return this.logicalInputs();
  }
  /// Physical level of the output pins (latch XOR opol).
  get physicalOutputs(): number {
    return (this.latch ^ this.map.out_polarity) & this.map.direction & VALID_DIO_MASK;
  }
  /// Map stored in flash, if any.
  get savedMap(): WirePinMap | null {
    return this.flashMap ? { ...this.flashMap } : null;
  }
  /// Device UID (`info uid=`), fixed for the life of this instance.
  get uid(): string {
    return this.uidValue;
  }
  get isSubscribed(): boolean {
    return this.stream !== null;
  }
  get isTsArmed(): boolean {
    return this.tsArmed;
  }
  get deviceNumber(): number {
    return this.devnum;
  }
  get patternState(): PatternState {
    return this.patState;
  }

  /// Make the next `ts get` report a ring overflow (test hook).
  markTsOverflow(): void {
    this.tsOverflow = true;
  }

  /// The pins function instances own: no digital I/O command moves them.
  private ownedMask(): number {
    return this.fns.reduce((mask, fn) => (mask | fn.pins) >>> 0, 0);
  }

  private inputMask(): number {
    return (VALID_DIO_MASK & ~this.map.direction & ~this.ownedMask()) >>> 0;
  }

  /// Make the next `map check` / `map commit` that can answer `fault` answer
  /// it once, and change nothing (the simulator's error injection).
  armMapFault(fault: MapFault): void {
    this.mapFault = fault;
  }

  /// Function instances in the active map (`map get fn_count=`).
  get fnCount(): number {
    return this.fns.length;
  }

  /// Hangs a shift register part on the wires of a clock pin, or changes it (the harness of
  /// the golden `~ shift_part`).
  setupShiftPart(setup: PartSetup): void {
    this.shift.setupPart(setup);
  }

  /// What does not match `expect` on the wires and the part of a clock pin (the golden
  /// `~ expect_shift`); empty when it all does.
  checkShift(expect: ShiftExpectation): string[] {
    return this.shift.check(expect);
  }

  /// Hangs a register device on the I2C bus (the harness of a bench: none by default, so every
  /// address NAKs), with `regs` stored from register 0.
  addI2cTarget(addr: number, regs: readonly number[] = []): void {
    this.bus.addI2cTarget(addr, regs);
  }

  removeI2cTarget(addr: number): void {
    this.bus.removeI2cTarget(addr);
  }

  /// The register `reg` of the I2C target at `addr`, to check what a write stored.
  i2cRegister(addr: number, reg: number): number | undefined {
    return this.bus.i2cRegister(addr, reg);
  }

  /// A peer sends `data` (and `bad` frames with a low stop bit) to the RX pin of the UART
  /// instance `id`; it is kept only while `uart rx <id> on`.
  uartReceive(id: string, data: readonly number[], bad = 0): void {
    this.bus.uartReceive(id, data, bad);
  }

  /// The bytes the UART instance `id` has sent.
  uartSent(id: string): number[] {
    return this.bus.uartSent(id);
  }

  /// Sets what the parallel inputs of the shift register instance `id` hold, as `0x<hex>`
  /// (the instance has no real part on its wires in the app).
  driveShiftInput(id: string, value: string): void {
    const fn = this.fns.find((f) => f.id === id);
    if (fn === undefined) throw new RangeError(`no function instance ${id}`);
    this.shift.driveInput(id, fnView(fn), value);
  }

  private logicalInputs(): number {
    return ((this.phys ^ this.map.in_polarity) & this.inputMask()) >>> 0;
  }

  /// Power-up / `reset`: RAM state back to the saved map, flash state kept.
  private boot(): void {
    this.stream = null;
    this.syncRole = "none";
    this.syncGen = 0;
    this.syncPeriod = SYNC_PERIOD_DEFAULT;
    this.ownTrain = null;
    this.draft = null;
    this.mapFault = null;
    this.wdogMs = 0;
    this.failsafe = false;
    this.failsafeCause = "none";
    this.usbsafe = false;
    this.groups = [];
    this.lastOkNs = this.nowNs;
    // The drivers are gone; the parts on the wires stay.
    this.shift.powerCycle();
    this.bus.powerCycle();
    // A saved map restores the instances, not what they were doing: only `autostart=true` starts.
    this.applyMap(
      this.flashMap ?? PIN_MAP_DEFAULT,
      this.flashFns.map((fn) => ({ ...fn, running: autostartOf(fn.spec) })),
    );
  }

  /// Restart the device with `cause` (the `reset` command, or a restart from
  /// outside): RAM state is lost, flash state (saved map, device number) is
  /// kept, the clock keeps running, the USB link comes back at once.
  reboot(cause: ResetCause): void {
    this.bootCount += 1;
    this.resetCause = cause;
    this.bootNs = this.nowNs;
    this.dtr = true;
    this.usbState = "configured";
    this.pending.length = 0;
    this.boot();
  }

  /// The DTR line of the CDC port (the host opens / closes the port).
  /// Falling DTR switches `subscribe` off; outputs and the watchdog timer are
  /// not affected.
  setDtr(asserted: boolean): void {
    // R-E3: the waiting data is dropped, with no END block and no loss.
    if (this.dtr && !asserted) this.stream = null;
    this.dtr = asserted;
  }

  /// The USB device state the firmware sees. Leaving Configured with
  /// `usbsafe on` (after the first enumeration) trips the failsafe.
  setUsbState(state: UsbState): void {
    const wasConfigured = this.usbState === "configured";
    this.usbState = state;
    if (wasConfigured && state !== "configured" && this.usbsafe) this.trip("usb");
  }

  /// Whether pushed lines can reach the host: DTR asserted and Configured.
  private get linkUp(): boolean {
    return this.dtr && this.usbState === "configured";
  }

  /// Queue a pushed `! ...` line for the host (dropped while the link is down).
  private push(line: string): void {
    if (this.linkUp) this.pending.push(line);
  }

  /// Failsafe trip: outputs to `def`, pattern stopped, latch set, event pushed
  /// once. The first cause is kept while latched.
  private trip(cause: "wdog" | "usb"): void {
    if (this.failsafe) return;
    this.safeState();
    this.failsafe = true;
    this.failsafeCause = cause;
    this.push(`! FAILSAFE cause=${cause}`);
  }

  /// `safe_state()`: a running pattern stops (like `pattern stop`, steps stay
  /// loaded, no event) and every output goes to its `def`. Exclusive groups
  /// are not checked: `def` was validated when it was defined.
  private safeState(): void {
    if (this.patState === "running") {
      this.patState = "loaded";
      this.patStep = 0;
      this.patLoops = 0;
    }
    this.setLatch(this.map.out_default);
    // The shift registers: captures stop, the output enables go to their disabled levels.
    this.shift.safeState();
    this.syncShiftRunning();
    // The buses fall silent: each has to be configured again.
    this.bus.safeState();
  }

  /// A single sync pulse on GP28 that nobody counts on: a slave hears it only
  /// as one pulse, which gives no interval, so the servo is unchanged.
  syncEdge(): void {}

  /// An external master starts sending sync pulses with `period` ticks
  /// between them, the first (the marker) now. A slave armed with `sync arm`
  /// hears them from the next pulse on; the model does not link two devices,
  /// the scenario decides when a master elsewhere on the bus sends.
  syncTrain(period: number): void {
    this.busTrain = { startTick: ticksAt(this.nowNs), period, stopTick: null };
  }

  /// The external master stops: pulses that would rise from now on are not
  /// sent.
  stopSyncTrain(): void {
    if (this.busTrain && this.busTrain.stopTick === null) {
      this.busTrain = { ...this.busTrain, stopTick: ticksAt(this.nowNs) };
    }
  }

  // ----------------------------------------------------------- time, pins

  /// Move virtual time to `targetNs`, running pattern steps that end on the
  /// way. Events raised are queued for `takeEvents`.
  advanceTo(targetNs: number): void {
    if (targetNs < this.nowNs) throw new RangeError("virtual time cannot go backwards");
    for (;;) {
      const patternAt = this.patState === "running" ? this.patStepEndNs : Infinity;
      const wdogAt = this.watchdogDeadlineNs();
      const next = Math.min(patternAt, wdogAt);
      if (next > targetNs) break;
      this.nowNs = Math.max(this.nowNs, next);
      // The watchdog trips at the first poll where now - last_ok >= timeout
      // (the boundary is inclusive), before a pattern step due at the same
      // instant is looked at.
      if (wdogAt <= patternAt) this.trip("wdog");
      else this.finishPatternStep();
    }
    this.nowNs = targetNs;
    this.pollStream();
    this.pollShift();
    for (const line of this.bus.poll(this.nowNs)) this.push(line);
  }

  /// Virtual time at which the watchdog trips, `Infinity` when it cannot
  /// (disabled or already latched).
  private watchdogDeadlineNs(): number {
    if (this.wdogMs === 0 || this.failsafe) return Infinity;
    return this.lastOkNs + this.wdogMs * NS_PER_MS;
  }

  advance(deltaNs: number): void {
    this.advanceTo(this.nowNs + deltaNs);
  }

  /// Lines pushed by the device since the last call (`! ...`).
  takeEvents(): string[] {
    return this.pending.splice(0);
  }

  /// Drive the physical level of the input pins (bits of non-input pins are
  /// ignored when read). Raises the timestamp events for the edges.
  driveInputs(word: number): void {
    const before = this.logicalInputs();
    this.phys = (word & VALID_DIO_MASK) >>> 0;
    this.onInputsChanged(before);
  }

  // ---------------------------------------------------------- sync servo

  /// The pulses the servo hears, and the instant they are heard from.
  private servoSource(): { train: PulseTrain | null; hearFrom: number } {
    if (this.syncRole === "slave") return { train: this.busTrain, hearFrom: this.syncArmTick };
    if (this.syncRole === "master-sending" || this.syncRole === "master-stopped") {
      return { train: this.ownTrain, hearFrom: this.ownTrain?.startTick ?? 0 };
    }
    return { train: null, hearFrom: 0 };
  }

  /// What the servo made of the pulses it heard, at the current time. The
  /// clock is ideal: the pulse train is exactly on its grid in ticks.
  private servoView(): ServoView {
    const none: ServoView = { state: "unsynced", seenTick: 0, holdoverMs: 0, origin: 0 };
    if (this.syncRole === "none" || this.syncRole === "master-ready") return none;
    const acquiring: ServoView = { ...none, state: "acquiring" };
    const { train, hearFrom } = this.servoSource();
    if (!train) return acquiring;
    const now = ticksAt(this.nowNs);
    const p = train.period;
    const first = hearFrom <= train.startTick ? 0 : Math.ceil((hearFrom - train.startTick) / p);
    // The latest pulse that has risen, is not cut by the stop and is complete
    // (a normal pulse is 20 ticks wide, the marker 40).
    let last = Math.floor((now - train.startTick) / p);
    if (train.stopTick !== null) {
      last = Math.min(last, Math.ceil((train.stopTick - train.startTick) / p) - 1);
    }
    const width = (n: number) => (n === 0 ? 40 : 20);
    if (last >= 0 && train.startTick + last * p + width(last) > now) last -= 1;
    const count = Math.max(0, last - first + 1);
    if (count === 0) return acquiring;
    const seenTick = count >= 2 ? p : 0;
    const lockedAtLast = p === this.syncPeriod && count >= SYNC_LOCK_PULSES;
    const lastRise = train.startTick + last * p;
    const sending =
      train.stopTick === null || train.startTick + (last + 1) * p < train.stopTick;
    const base = { seenTick, holdoverMs: 0, origin: train.startTick };
    if (sending || !lockedAtLast) {
      return { ...base, state: lockedAtLast ? "locked" : "acquiring" };
    }
    const silence = now - lastRise;
    if (silence < SYNC_HOLDOVER_PERIODS * p) return { ...base, state: "locked" };
    if (silence < SYNC_GUARANTEE_TICKS) {
      return { ...base, state: "holdover", holdoverMs: Math.floor(silence / TICKS_PER_MS) };
    }
    return none;
  }

  /// Time base of an event captured now: its kind and the origin the global
  /// time counts from (0 for the device's own counter).
  private timeBase(): { kind: TimeKindCode; origin: number } {
    const view = this.servoView();
    if (view.state === "locked") return { kind: 1, origin: view.origin };
    if (view.state === "holdover") return { kind: 2, origin: view.origin };
    return { kind: 0, origin: 0 };
  }

  // -------------------------------------------------------- event capture

  private onInputsChanged(before: number): void {
    const after = this.logicalInputs();
    const changed = (before ^ after) >>> 0;
    if (changed === 0) return;
    const ticks = ticksAt(this.nowNs);
    if (this.tsArmed) {
      for (const bit of bitsOf(changed & this.tsMask)) {
        const rising = ((after >>> bit) & 1) === 1;
        const wanted =
          this.tsMode === "both" || (this.tsMode === "rising" ? rising : !rising);
        if (!wanted) continue;
        // A full ring drops the newest event and reports it once.
        if (this.tsRing.length >= TS_RING) {
          this.tsOverflow = true;
          continue;
        }
        this.tsRing.push({ inputs: (after & this.tsMask) >>> 0, ticks });
        this.tsMaxUsed = Math.max(this.tsMaxUsed, this.tsRing.length);
      }
    }
    if (this.stream && (changed & this.map.edge) !== 0) {
      this.captureStreamEvent(after & this.map.edge, ticks);
    }
    this.pollStream();
  }

  // --------------------------------------------------------- event stream

  /// The input word of the pins the stream watches (the map's edge mask).
  private streamPins(): number {
    return (this.logicalInputs() & this.map.edge) >>> 0;
  }

  /// Start a stream: the first block's reference is this instant.
  private startStream(): void {
    const { kind } = this.timeBase();
    this.stream = {
      seq: 0,
      refTicks: ticksAt(this.nowNs),
      refPins: this.streamPins(),
      refKind: kind,
      pending: [],
      lastSendNs: this.nowNs,
      stall: false,
      held: [],
    };
  }

  /// One input event for the stream, `inputs` the pins it watches.
  private captureStreamEvent(inputs: number, localTicks: number): void {
    const stream = this.stream;
    if (!stream) return;
    const { kind, origin } = this.timeBase();
    const ticks = kind === 0 ? localTicks : Math.max(0, localTicks - origin);
    if (kind !== stream.refKind) {
      // The time base switched: what waits leaves in the old base, the next
      // block starts from a reference at this event's time.
      if (stream.pending.length > 0) this.sendStreamBlock(false);
      const pins = stream.refPins;
      stream.refTicks = ticks;
      stream.refKind = kind;
      stream.refPins = pins;
    }
    stream.pending.push({ ticks: BigInt(ticks), inputs });
    this.streamMaxUsed = Math.max(this.streamMaxUsed, stream.pending.length);
    if (stream.pending.length >= STREAM_EVENTS_TRIGGER) this.sendStreamBlock(false);
  }

  /// Send the block of the waiting events (an END block for `subscribe off`,
  /// possibly empty). The last event becomes the next reference.
  private sendStreamBlock(end: boolean, deferred = false): void {
    const stream = this.stream;
    if (!stream) return;
    const events = stream.pending.splice(0);
    const line = encodeTsLine({
      seq: stream.seq,
      stall: stream.stall,
      end,
      lost: 0n,
      kind: stream.refKind,
      time0: BigInt(stream.refTicks),
      pins0: stream.refPins,
      events,
    });
    if (deferred) stream.held.push(line);
    else this.push(line);
    stream.seq = (stream.seq + 1) & 0xffff;
    stream.stall = false;
    stream.lastSendNs = this.nowNs;
    this.blocksSent += 1;
    const lastEvent = events[events.length - 1];
    if (lastEvent) {
      stream.refTicks = Number(lastEvent.ticks);
      stream.refPins = lastEvent.inputs;
    }
  }

  /// The poll of the superloop: a block whose 2 ms timer ran out leaves.
  private pollStream(): void {
    const stream = this.stream;
    if (!stream) return;
    for (const line of stream.held.splice(0)) this.push(line);
    if (stream.pending.length === 0) return;
    if (this.nowNs - stream.lastSendNs >= STREAM_FLUSH_NS) this.sendStreamBlock(false);
  }

  /// Rig loopback: the k-th output pin drives the k-th input pin; inputs
  /// without a partner idle at their pull level.
  private refreshLoopback(): void {
    if (!this.loopback) return;
    const outs = bitsOf(this.map.direction);
    const ins = bitsOf(this.inputMask());
    const physOut = this.physicalOutputs;
    let word = 0;
    ins.forEach((pin, k) => {
      const level =
        k < outs.length ? (physOut >>> outs[k]) & 1 : (this.map.pull_up >>> pin) & 1;
      word |= level << pin;
    });
    this.driveInputs(word >>> 0);
  }

  private setLatch(value: number): void {
    this.latch = (value & this.map.direction) >>> 0;
    this.refreshLoopback();
  }

  private applyMap(map: WirePinMap, fns: FnInstance[] = []): void {
    // R-M5: replacing the RAM map returns the pattern engine to idle (steps
    // erased) and disarms the timestamp recorder. A role change alone is not
    // an input edge: only the loopback wiring (if any) re-drives the inputs.
    // A stream under a running capture closes the block it has open; the line
    // leaves at the next poll.
    if (this.stream && this.stream.pending.length > 0) this.sendStreamBlock(false, true);
    this.map = { ...map };
    // The driver of an instance that is gone or changed is given back; one that is unchanged keeps
    // what it holds.
    const unchanged = new Set(
      fns.filter((fn) => this.fns.some((old) => old.id === fn.id && sameSpec(old.spec, fn.spec))).map((fn) => fn.id),
    );
    this.shift.retain(unchanged);
    this.bus.retain(unchanged);
    this.fns = fns;
    this.syncShiftRunning();
    this.latch = (map.out_default & map.direction) >>> 0;
    this.steps = [];
    this.patState = "idle";
    this.patStep = 0;
    this.patLoops = 0;
    this.tsArmed = false;
    this.tsRing = [];
    this.tsOverflow = false;
    this.tsMaxUsed = 0;
    this.refreshLoopback();
    if (this.stream) {
      // The capture is armed again for the new pins: what the old one held is
      // gone without a count, so the next block says STALL and starts from a
      // new reference.
      this.stream.stall = true;
      this.stream.refTicks = ticksAt(this.nowNs);
      this.stream.refPins = this.streamPins();
      this.stream.refKind = this.timeBase().kind;
    }
  }

  // -------------------------------------------------------------- pattern

  private stepDurationNs(step: Step): number {
    return step.hold * PATTERN_TICK_NS + STEP_OVERHEAD_NS;
  }

  private finishPatternStep(): void {
    const next = this.patStep + 1;
    if (next < this.steps.length) {
      this.patStep = next;
      this.patStepEndNs += this.stepDurationNs(this.steps[next]);
      this.setLatch(this.steps[next].out);
      return;
    }
    this.patLoops += 1;
    if (this.patMode === "loop" && this.patLoops < this.patRepeat) {
      this.patStep = 0;
      this.patStepEndNs += this.stepDurationNs(this.steps[0]);
      this.setLatch(this.steps[0].out);
      return;
    }
    this.patState = "done";
    this.patStep = 0;
    this.push(`! PATTERN_DONE loops=${this.patLoops}`);
  }

  // -------------------------------------------------------------- execute

  /// Answer one request line with the wire lines of the response (header and
  /// continuation lines). Asynchronous events are queued: see `takeEvents`.
  execute(line: string): string[] {
    if (new TextEncoder().encode(line).length > MAX_LINE_BYTES) {
      return ["ERR LINE_TOO_LONG"];
    }
    try {
      const lines = this.dispatch(line.trim().split(/\s+/).filter(Boolean));
      // Every request answered OK restarts the watchdog timer, at the instant
      // of the response; ERR responses and malformed lines never do.
      if ((lines[0] ?? "").startsWith("OK")) this.lastOkNs = this.nowNs;
      return lines;
    } catch (e) {
      if (e instanceof DeviceError) {
        return [e.data ? `ERR ${e.code} ${e.data}` : `ERR ${e.code}`, ...e.lines];
      }
      throw e;
    }
  }

  private dispatch(tok: string[]): string[] {
    const cmd = (tok[0] ?? "").toLowerCase();
    const args = tok.slice(1);
    const needs = COMMAND_FEATURE[cmd];
    if (needs !== undefined && (this.features & needs) === 0) {
      throw new DeviceError("UNKNOWN_CMD");
    }
    switch (cmd) {
      case "version":
        noArgs(args);
        return [`OK fw=${FW_VERSION} proto=${PROTO_VERSION}`];
      case "caps":
        return this.capsCommand(args);
      case "info":
        noArgs(args);
        return [`OK uid=${this.uidValue} devnum=${this.devnum}`];
      case "devnum":
        return this.setDevnum(args);
      case "ping":
        if (args.length !== 1) throw new DeviceError("BAD_PARAM");
        return [`OK pong=${u32(args[0])}`];
      case "map":
        return this.mapCommand(args);
      case "read":
        noArgs(args);
        if (this.inputMask() === 0) throw new DeviceError("NO_RESOURCE");
        return [`OK in=${hex8(this.logicalInputs())}`];
      case "write":
        return this.write(args);
      case "state":
        noArgs(args);
        return [`OK in=${hex8(this.logicalInputs())} out=${hex8(this.latch)}`];
      case "pattern":
        return this.patternCommand(args);
      case "ts":
        return this.tsCommand(args);
      case "subscribe":
        return this.subscribe(args);
      case "reset":
        noArgs(args);
        this.reboot("soft");
        return ["OK"];
      case "bootsel":
        noArgs(args);
        this.safeState();
        return ["OK"];
      case "wdog":
        return this.wdog(args);
      case "safety":
        noArgs(args);
        return [this.safetyLine()];
      case "failsafe":
        return this.failsafeCommand(args);
      case "outputs":
        return this.outputsCommand(args);
      case "excl":
        return this.exclCommand(args);
      case "usbsafe":
        return this.usbsafeCommand(args);
      case "rstinfo":
        noArgs(args);
        return [
          `OK cause=${this.resetCause} uptime_ms=${Math.floor((this.nowNs - this.bootNs) / NS_PER_MS)} ` +
            `boot=${hex8(this.bootCount)}`,
        ];
      case "pads":
        noArgs(args);
        // The pads follow the outputs in the model: the logical read-back of
        // the output pins equals the output state.
        return [`OK out=${hex8(this.latch)} pad=${hex8(this.latch & this.map.direction)}`];
      case "help":
        noArgs(args);
        return [`OK count=${HELP_LINES.length}`, ...HELP_LINES];
      case "sync":
        return this.syncCommand(args);
      case "xfer":
        return this.xferCommand(args);
      case "pwm":
      case "servo":
      case "clk":
        return this.instanceCommand(cmd, args);
      case "shift":
        return this.shiftCommand(args);
      case "spi":
      case "i2c":
      case "uart":
        return this.busCommand(cmd, args);
      default:
        throw new DeviceError("UNKNOWN_CMD");
    }
  }

  private capsCommand(args: string[]): string[] {
    if (args.length === 0) return [this.caps()];
    if ((args[0] ?? "").toLowerCase() !== "fn") throw new DeviceError("BAD_PARAM");
    if (args.length > 2) throw new DeviceError("BAD_PARAM");
    // `caps fn [<from>]`: the rows that fit one response, from kind `from`;
    // `next=` names where the following page starts. A start that is not an
    // announced page is refused.
    const from = args.length === 2 ? u32(args[1]) : 0;
    if (from !== 0 && from !== FN_CAPS_PAGE) throw new DeviceError("BAD_PARAM");
    const rows = from === 0 ? FN_CAPS.slice(0, FN_CAPS_PAGE) : FN_CAPS.slice(FN_CAPS_PAGE);
    const next = from === 0 && FN_CAPS.length > FN_CAPS_PAGE ? ` next=${FN_CAPS_PAGE}` : "";
    return [`OK count=${rows.length}${next}`, ...rows];
  }

  /// `map fn [<from>]`: one row per function instance, in the order of the
  /// map, from instance `from`. A start has to name an instance, so any start
  /// is refused when the map has none. The device caps a page at the payload
  /// size; its 8 instances always fit one page, so `next=` never appears.
  private mapFn(args: string[]): string[] {
    if (args.length > 1) throw new DeviceError("BAD_PARAM");
    const from = args.length === 1 ? u32(args[0]) : 0;
    if (args.length === 1 && from >= this.fns.length) throw new DeviceError("BAD_PARAM");
    const rows = this.fns.slice(from).map((fn) => `  ${fnRow(fn)}`);
    return [`OK count=${rows.length}`, ...rows];
  }

  private caps(): string {
    const out = popcount(this.map.direction);
    return (
      `OK dio=${DIO} out=${out} in=${DIO - out} tick_hz=${TICK_HZ} pattern_tick_hz=${PATTERN_TICK_HZ} ` +
      `pattern=${PATTERN_MAX} ring=${TS_RING} sync_period_min=${SYNC_PERIOD_MIN} ` +
      `sync_period_max=${SYNC_PERIOD_MAX} feat=${hex8(this.features)} evbuf=${EVBUF} ` +
      `warp_max=${WARP_MAX}`
    );
  }

  /// `xfer diag`: the counters of the event stream.
  private xferCommand(args: string[]): string[] {
    if ((args[0] ?? "").toLowerCase() !== "diag") throw new DeviceError("UNKNOWN_CMD");
    noArgs(args.slice(1));
    return [
      `OK maxcycle_us=0 maxused=${this.streamMaxUsed} lost=0 stalls=0 blocks=${this.blocksSent}`,
    ];
  }

  private setDevnum(args: string[]): string[] {
    if (args.length !== 1) throw new DeviceError("BAD_PARAM");
    const n = u32(args[0]);
    if (n > DEVNUM_UNASSIGNED) throw new DeviceError("BAD_PARAM");
    this.devnum = n;
    return ["OK"];
  }

  // --------------------------------------------------------------- safety

  private wdog(args: string[]): string[] {
    if (args.length !== 1) throw new DeviceError("BAD_PARAM");
    const ms = u32(args[0]);
    if (ms !== 0 && (ms < WDOG_MIN_MS || ms > WDOG_MAX_MS)) throw new DeviceError("BAD_PARAM");
    this.wdogMs = ms;
    return ["OK"];
  }

  /// `remaining_ms` is read before this request restarts the timer.
  private safetyLine(): string {
    let remaining = 0;
    if (this.wdogMs !== 0 && !this.failsafe) {
      const leftNs = this.wdogMs * NS_PER_MS - (this.nowNs - this.lastOkNs);
      remaining = Math.max(0, Math.ceil(leftNs / NS_PER_MS));
    }
    return (
      `OK wdog_ms=${this.wdogMs} remaining_ms=${remaining} failsafe=${this.failsafe ? 1 : 0} ` +
      `cause=${this.failsafeCause} usbsafe=${this.usbsafe ? 1 : 0} excl=${this.groups.length}`
    );
  }

  private failsafeCommand(args: string[]): string[] {
    if ((args[0] ?? "").toLowerCase() !== "clear") throw new DeviceError("UNKNOWN_CMD");
    noArgs(args.slice(1));
    // The latch is released; the outputs stay as they are and the timer
    // restarts (every OK does).
    this.failsafe = false;
    this.failsafeCause = "none";
    return ["OK"];
  }

  private outputsCommand(args: string[]): string[] {
    if ((args[0] ?? "").toLowerCase() !== "reset") throw new DeviceError("UNKNOWN_CMD");
    noArgs(args.slice(1));
    // Never refused: not by BUSY, NO_RESOURCE, FAILSAFE nor EXCLUSIVE. The
    // latch is not touched.
    this.safeState();
    return ["OK"];
  }

  private usbsafeCommand(args: string[]): string[] {
    if (args.length !== 1) throw new DeviceError("BAD_PARAM");
    const arg = args[0].toLowerCase();
    if (arg !== "on" && arg !== "off") throw new DeviceError("BAD_PARAM");
    this.usbsafe = arg === "on";
    return ["OK"];
  }

  private exclCommand(args: string[]): string[] {
    const sub = (args[0] ?? "").toLowerCase();
    const rest = args.slice(1);
    switch (sub) {
      case "get":
        noArgs(rest);
        return [
          `OK count=${this.groups.length}`,
          ...this.groups.map((g) => `  mask=${hex8(g)}`),
        ];
      case "clear":
        noArgs(rest);
        if (this.patState === "running") throw new DeviceError("BUSY");
        this.groups = [];
        return ["OK"];
      case "set":
        return this.exclSet(rest);
      default:
        throw new DeviceError("UNKNOWN_CMD");
    }
  }

  private exclSet(args: string[]): string[] {
    if (args.length < 1 || args.length > MAX_EXCLUSIVE_GROUPS) throw new DeviceError("BAD_PARAM");
    const masks = args.map(u32);
    // Each group: at least two pins, all of them outputs.
    for (const m of masks) {
      if (popcount(m) < 2 || (m & ~this.map.direction) !== 0) throw new DeviceError("BAD_PARAM");
    }
    if (this.patState === "running") throw new DeviceError("BUSY");
    // The state the new groups must allow: the map's def (applied without a
    // check by the trip), the current outputs and every loaded pattern step.
    const states = [this.map.out_default & this.map.direction, this.latch];
    for (const step of this.steps) states.push(step.out);
    for (const state of states) {
      const violation = exclusiveViolation(state, masks);
      if (violation) throw violation;
    }
    this.groups = masks;
    return ["OK"];
  }

  private mapCommand(args: string[]): string[] {
    const sub = (args[0] ?? "").toLowerCase();
    const rest = args.slice(1);
    switch (sub) {
      case "get":
        noArgs(rest);
        return [`OK ${mapText(this.map, this.fnCount)}`];
      case "stage":
        return this.mapStage(rest);
      case "check": {
        noArgs(rest);
        const { fns } = this.stagedMap();
        this.spendMapFault("check", false, fns);
        return ["OK count=0"];
      }
      case "commit":
        return this.mapCommit(rest);
      case "fn":
        return this.mapFn(rest);
      case "usage":
        noArgs(rest);
        return this.mapUsage();
      case "save":
        noArgs(rest);
        this.flashMap = { ...this.map };
        this.flashFns = this.fns.map((fn) => ({ ...fn }));
        return ["OK"];
      case "default":
        noArgs(rest);
        if (this.patState === "running") throw new DeviceError("BUSY");
        // The all-input default map cannot hold a group: clear them first.
        if (this.groups.length > 0) throw new DeviceError("BAD_MAP");
        if (this.failsafe) throw new DeviceError("FAILSAFE");
        this.applyMap({ ...PIN_MAP_DEFAULT });
        return ["OK"];
      default:
        throw new DeviceError("UNKNOWN_CMD");
    }
  }

  /// `map stage count=<n>` begins a draft of `n` rows; `map stage row=<i>
  /// of=<n> data=<text>` fills one. A draft that is incomplete is refused by
  /// `map check` and `map commit`, not here.
  private mapStage(args: string[]): string[] {
    const kv = new Map<string, string>();
    for (const tok of args) {
      const eq = tok.indexOf("=");
      if (eq <= 0 || kv.has(tok.slice(0, eq).toLowerCase())) throw new DeviceError("BAD_PARAM");
      kv.set(tok.slice(0, eq).toLowerCase(), tok.slice(eq + 1));
    }
    if (kv.size === 1 && kv.has("count")) {
      const count = u32(kv.get("count"));
      if (count < 1) throw new DeviceError("BAD_PARAM");
      this.draft = { count, rows: new Array<string | undefined>(count).fill(undefined) };
      return ["OK"];
    }
    if (kv.size === 3 && kv.has("row") && kv.has("of") && kv.has("data")) {
      const index = u32(kv.get("row"));
      const of = u32(kv.get("of"));
      const draft = this.draft;
      if (!draft || of !== draft.count || index >= draft.count) throw new DeviceError("BAD_PARAM");
      draft.rows[index] = kv.get("data") as string;
      return ["OK"];
    }
    throw new DeviceError("BAD_PARAM");
  }

  /// The map and the instances the staged draft describes, after every check
  /// `map check` and `map commit` share; throws the refusal otherwise.
  private stagedMap(): { map: WirePinMap; fns: FnInstance[] } {
    const draft = this.draft;
    if (!draft || draft.rows.some((row) => row === undefined)) throw new DeviceError("BAD_PARAM");
    const parsed = parseDraft(draft.rows.join(";"));
    const unknown = parsed.fns.find(
      (fn) => !INSTANCE_KINDS.includes(fn.kind) && !LISTED_KINDS.includes(fn.kind),
    );
    if (unknown) {
      throw new UnsupportedCommand(
        `function kind ${unknown.kind} is not modelled`,
      );
    }
    if (this.groups.some((g) => (g & ~parsed.map.direction) !== 0)) throw badMap("excl");
    return parsed;
  }

  /// The injected error, if one is armed and this request can answer it. It
  /// fires once; the device is unchanged.
  private spendMapFault(request: "check" | "commit", force: boolean, draftFns: FnInstance[]): void {
    const fault = this.mapFault;
    if (fault === null || draftFns.length === 0) return;
    const first = draftFns[0];
    if (fault === "map_no_resource") {
      this.mapFault = null;
      throw new DeviceError("NO_RESOURCE", "count=1", [
        `  fn=${first.id} resource=engine need=1 have=0 reason=no_engine`,
      ]);
    }
    if (fault === "map_bad_map") {
      this.mapFault = null;
      const gp = bitsOf(first.pins)[0] ?? 0;
      throw new DeviceError("BAD_MAP", "count=1", [ownerLine(gp, first.id)]);
    }
    // BUSY waits for a `map commit` without force and names a running instance.
    if (request === "commit" && !force) {
      this.mapFault = null;
      const running = this.fns.find((fn) => fn.running) ?? first;
      throw new DeviceError("BUSY", `fn=${running.id}`);
    }
  }

  /// `map usage`: what is left of each kind next to the instances of the map. The firmware's
  /// allocator (program space, state machines, DMA) is not modelled: an instance takes one off
  /// its own kind, the device holds at most `MAX_FN_INSTANCES` in all (golden pfn-sim.txt), and
  /// the buffer used is what the instances ask for with `buf=` (KB).
  private mapUsage(): string[] {
    const bufUsed = this.fns.reduce((sum, fn) => sum + bufKbOf(fn.spec), 0);
    const room = Math.max(0, MAX_FN_INSTANCES - this.fns.length);
    const rows = MAP_USAGE_EMPTY.map((row) => {
      const kind = /kind=(\w+)/.exec(row)?.[1] ?? "";
      const total = /buf_total=(\d+)/.exec(row)?.[1] ?? "0";
      const own = this.fns.filter((fn) => fn.kind === kind).length;
      const empty = Number(/left=(\d+)/.exec(row)?.[1] ?? 0);
      return `  kind=${kind} left=${Math.min(Math.max(0, empty - own), room)} buf_used=${bufUsed} buf_total=${total}`;
    });
    return [`OK count=${rows.length}`, ...rows];
  }

  /// `map commit [force]`: apply the staged draft and report what happened to
  /// each function instance, in the draft's order, then the ones it removed.
  private mapCommit(args: string[]): string[] {
    if (args.length > 1 || (args.length === 1 && args[0].toLowerCase() !== "force")) {
      throw new DeviceError("BAD_PARAM");
    }
    const force = args.length === 1;
    // Error order (30-usb-protocol.md 12.2 / 12.6): BUSY while a pattern
    // runs, an invalid draft or one that drops a group pin (BAD_MAP),
    // FAILSAFE, then a def that violates a group (EXCLUSIVE).
    if (this.patState === "running") throw new DeviceError("BUSY");
    const { map, fns } = this.stagedMap();
    this.spendMapFault("commit", force, fns);
    // A running instance the draft changes or removes is refused unless forced.
    if (!force) {
      for (const current of this.fns) {
        const next = fns.find((fn) => fn.id === current.id);
        if (current.running && (!next || !sameSpec(next.spec, current.spec))) {
          throw new DeviceError("BUSY", `fn=${current.id}`);
        }
      }
    }
    if (this.failsafe) throw new DeviceError("FAILSAFE");
    const violation = exclusiveViolation(map.out_default & map.direction, this.groups);
    if (violation) throw violation;
    const rows: string[] = [];
    const placed = fns.map((next) => {
      const current = this.fns.find((fn) => fn.id === next.id);
      const state = !current ? "added" : sameSpec(current.spec, next.spec) ? "unchanged" : "changed";
      rows.push(`  fn=${next.id} state=${state}`);
      // An unchanged instance keeps running (or not); a new or changed one
      // starts as its map says.
      return state === "unchanged" && current ? { ...next, running: current.running } : next;
    });
    for (const gone of this.fns) {
      if (!fns.some((fn) => fn.id === gone.id)) rows.push(`  fn=${gone.id} state=removed`);
    }
    this.applyMap(map, placed);
    this.draft = null;
    return [`OK count=${rows.length}`, ...rows];
  }

  // ------------------------------------------------- function instances

  /// `spi|i2c|uart caps|cfg|...` (mock-bus.ts).
  private busCommand(verb: string, args: string[]): string[] {
    try {
      return this.bus.command(verb as "spi" | "i2c" | "uart", args, {
        instance: (id) => this.fns.find((f) => f.id === id),
        failsafe: this.failsafe,
        nowNs: this.nowNs,
      });
    } catch (e) {
      if (e instanceof BusFault) throw new DeviceError(e.code, e.data);
      throw e;
    }
  }

  /// `shift cfg|get|set|update|start|stop|read <id> ...` (mock-shift.ts).
  private shiftCommand(args: string[]): string[] {
    try {
      return this.shift.command(args, {
        instance: (id) => {
          const fn = this.fns.find((f) => f.id === id);
          return fn === undefined ? undefined : fnView(fn);
        },
        failsafe: this.failsafe,
        streaming: this.stream !== null,
      });
    } catch (e) {
      if (e instanceof ShiftFault) throw new DeviceError(e.code, e.data);
      if (e instanceof ShiftUnsupported) throw new UnsupportedCommand(e.message);
      throw e;
    } finally {
      this.syncShiftRunning();
    }
  }

  /// Services the captures: the changes they found leave as `! SHIFT_CHANGE`.
  private pollShift(): void {
    for (const line of this.shift.poll()) this.push(line);
    this.syncShiftRunning();
  }

  /// The run state of a shift register instance is the one of its driver; an instance the map
  /// starts (`autostart = true`) and that has no driver yet gets one.
  private syncShiftRunning(): void {
    for (const fn of this.fns) {
      if (!isShiftKind(fn.kind)) continue;
      if (this.shift.hasDriver(fn.id)) fn.running = this.shift.isRunning(fn.id) === true;
      else if (fn.running) fn.running = this.shift.autostart(fnView(fn));
    }
  }

  /// `pwm|servo|clk set|start|stop|state <id>...` of the kinds the model
  /// carries. The answers are the ideal ones (the value in effect is the one
  /// asked for): the firmware's divider arithmetic is not modelled and the
  /// golden files that pin it (pfn-pwm, pfn-servo, pfn-clk) are not replayed.
  private instanceCommand(kind: string, args: string[]): string[] {
    const sub = (args[0] ?? "").toLowerCase();
    const ids = (args[1] ?? "").split(",").filter(Boolean);
    if (ids.length === 0) throw new DeviceError("BAD_PARAM");
    const targets = ids.map((id) => {
      const fn = this.fns.find((f) => f.id === id && (f.kind === kind || (kind === "clk" && f.kind === "clk_count")));
      if (!fn) throw new DeviceError("BAD_PARAM", `fn=${id}`);
      return fn;
    });
    switch (sub) {
      case "start":
        for (const fn of targets) fn.running = true;
        return ["OK"];
      case "stop":
        for (const fn of targets) fn.running = false;
        return ["OK"];
      case "state": {
        const fn = targets[0];
        return [`OK running=${fn.running ? 1 : 0} actual=${fn.actual ?? 0}`];
      }
      case "set":
        return [this.instanceSet(kind, targets[0], args.slice(2))];
      default:
        throw new DeviceError("UNKNOWN_CMD");
    }
  }

  private instanceSet(kind: string, fn: FnInstance, rest: string[]): string {
    const kv = new Map<string, number>();
    for (const tok of rest) {
      const eq = tok.indexOf("=");
      const value = Number(tok.slice(eq + 1));
      if (eq <= 0 || !Number.isFinite(value)) throw new DeviceError("BAD_PARAM");
      kv.set(tok.slice(0, eq), value);
    }
    if (kv.size === 0) throw new DeviceError("BAD_PARAM");
    if (kind === "pwm") {
      const freq = kv.get("freq_hz") ?? 1000;
      const duty = kv.get("duty_pct") ?? ((kv.get("pulse_us") ?? 0) * freq) / 10_000;
      fn.actual = duty;
      const stepNs = 20;
      return `OK requested=${duty} actual=${duty} error=0 steps=${Math.round(1e9 / freq / stepNs)} step_ns=${stepNs} freq_hz=${freq}`;
    }
    if (kind === "servo") {
      const pulse = kv.get("pulse_us") ?? 500 + ((kv.get("angle_deg") ?? 0) / 180) * 2000;
      fn.actual = pulse;
      return kv.has("angle_deg")
        ? `OK requested=${kv.get("angle_deg")} actual=${kv.get("angle_deg")} error=0 pulse_us=${pulse}`
        : `OK requested=${pulse} actual=${pulse} error=0`;
    }
    const freq = kv.get("freq_hz") ?? 1;
    fn.actual = freq;
    return `OK requested=${freq} actual=${freq} error_ppm=0 jitter_cycles=0`;
  }

  private write(args: string[]): string[] {
    if (args.length !== 2) throw new DeviceError("BAD_PARAM");
    const values = u32(args[0]);
    const mask = u32(args[1]);
    // A pin a function instance owns is not the digital I/O's to write.
    const owner = this.fns.find((fn) => (fn.pins & mask) !== 0);
    if (owner) throw new DeviceError("OWNED_BY_FN", `owner=fn.${owner.id}`);
    if (this.map.direction === 0) throw new DeviceError("NO_RESOURCE");
    if ((mask & ~this.map.direction) !== 0) throw new DeviceError("BAD_PARAM");
    // Latched: only an instruction that leaves its target pins at def.
    if (this.failsafe && ((values ^ this.map.out_default) & mask) !== 0) {
      throw new DeviceError("FAILSAFE");
    }
    const next = ((this.latch & ~mask) | (values & mask)) >>> 0;
    const violation = exclusiveViolation(next, this.groups);
    if (violation) throw violation;
    this.setLatch(next);
    return ["OK"];
  }

  private subscribe(args: string[]): string[] {
    if (args.length !== 1) throw new DeviceError("BAD_PARAM");
    const arg = args[0].toLowerCase();
    if (arg === "off") {
      // What waits leaves as one block with the END flag, ahead of the OK; a
      // stream that was not on has nothing to end.
      if (this.stream) {
        for (const line of this.stream.held.splice(0)) this.push(line);
        this.sendStreamBlock(true);
        this.stream = null;
        const lines = this.pending.splice(0);
        return [...lines, "OK"];
      }
      return ["OK"];
    }
    if (arg !== "on") throw new DeviceError("BAD_PARAM");
    if (this.inputMask() === 0) throw new DeviceError("NO_RESOURCE");
    // A host that armed the timestamp engine itself keeps it.
    if (this.tsArmed) throw new DeviceError("BUSY");
    if (this.shift.runsStreamedCapture()) {
      throw new UnsupportedCommand(
        "a running shift capture that keeps its samples rides the stream as shift blocks, which the model does not make",
      );
    }
    if (!this.stream) {
      this.streamMaxUsed = 0;
      this.startStream();
    }
    return ["OK"];
  }

  // -------------------------------------------------------------- pattern

  private patternCommand(args: string[]): string[] {
    const sub = (args[0] ?? "").toLowerCase();
    const rest = args.slice(1);
    switch (sub) {
      case "add":
        return this.patternAdd(rest);
      case "run":
        return this.patternRun(rest);
      case "stop":
        noArgs(rest);
        if (this.patState !== "running") throw new DeviceError("NOT_RUNNING");
        this.patState = "loaded";
        this.patStep = 0;
        this.patLoops = 0;
        return ["OK"];
      case "reset":
        noArgs(rest);
        this.steps = [];
        this.patState = "idle";
        this.patStep = 0;
        this.patLoops = 0;
        return ["OK"];
      case "status":
        noArgs(rest);
        return [
          `OK state=${this.patState} step=${this.patStep} loops=${this.patLoops} total=${this.steps.length}`,
        ];
      default:
        throw new DeviceError("UNKNOWN_CMD");
    }
  }

  private patternAdd(args: string[]): string[] {
    if (args.length === 0) throw new DeviceError("BAD_PARAM");
    const added = args.map(parseStep);
    if (this.patState === "running") throw new DeviceError("BUSY");
    for (const s of added) {
      if ((s.out & ~this.map.direction) !== 0) throw new DeviceError("BAD_PARAM");
    }
    if (this.steps.length + added.length > PATTERN_MAX) throw new DeviceError("TOO_LONG");
    // One violating step rejects the whole call: nothing is added.
    for (const s of added) {
      const violation = exclusiveViolation(s.out, this.groups);
      if (violation) throw violation;
    }
    this.steps.push(...added);
    this.patState = "loaded";
    this.patLoops = 0;
    this.patStep = 0;
    return [`OK total=${this.steps.length}`];
  }

  private patternRun(args: string[]): string[] {
    const mode = (args[0] ?? "").toLowerCase();
    let repeat = 1;
    if (mode === "once") {
      if (args.length > 2) throw new DeviceError("BAD_PARAM");
      if (args.length === 2) repeat = this.repeatArg(args[1]);
    } else if (mode === "loop") {
      if (args.length !== 2) throw new DeviceError("BAD_PARAM");
      repeat = this.repeatArg(args[1]);
    } else {
      throw new DeviceError("BAD_PARAM");
    }
    if (this.patState === "running") throw new DeviceError("BUSY");
    if (this.steps.length === 0) throw new DeviceError("BAD_PARAM");
    if (this.failsafe) throw new DeviceError("FAILSAFE");
    // Defence in depth: the buffer was checked when it was loaded.
    for (const s of this.steps) {
      const violation = exclusiveViolation(s.out, this.groups);
      if (violation) throw violation;
    }
    this.patMode = mode;
    this.patRepeat = repeat;
    this.patState = "running";
    this.patStep = 0;
    this.patLoops = 0;
    this.patStepEndNs = this.nowNs + this.stepDurationNs(this.steps[0]);
    this.setLatch(this.steps[0].out);
    return ["OK"];
  }

  /// Repeat count: 1-65535.
  private repeatArg(tok: string): number {
    const n = u32(tok);
    if (n < 1 || n > 0xffff) throw new DeviceError("BAD_PARAM");
    return n;
  }

  // ------------------------------------------------------------ timestamp

  private tsCommand(args: string[]): string[] {
    const sub = (args[0] ?? "").toLowerCase();
    const rest = args.slice(1);
    // The stream owns the timestamp engine: only `ts status` still answers.
    if (this.stream && (sub === "arm" || sub === "disarm" || sub === "get")) {
      throw new DeviceError("BUSY");
    }
    switch (sub) {
      case "arm":
        return this.tsArm(rest);
      case "disarm":
        noArgs(rest);
        this.tsArmed = false;
        this.tsRing = [];
        this.tsOverflow = false;
        this.tsMaxUsed = 0;
        return ["OK"];
      case "status":
        noArgs(rest);
        if (this.stream) {
          return [
            `OK armed=1 pending=${this.stream.pending.length} overflow=0 maxused=${this.streamMaxUsed}`,
          ];
        }
        return [
          `OK armed=${this.tsArmed ? 1 : 0} pending=${this.tsRing.length} ` +
            `overflow=${this.tsOverflow ? 1 : 0} maxused=${this.tsMaxUsed}`,
        ];
      case "get":
        return this.tsGet(rest);
      default:
        throw new DeviceError("UNKNOWN_CMD");
    }
  }

  private tsArm(args: string[]): string[] {
    if (args.length !== 2) throw new DeviceError("BAD_PARAM");
    const mask = u32(args[0]);
    const mode = args[1].toLowerCase();
    if (mode !== "rising" && mode !== "falling" && mode !== "both") {
      throw new DeviceError("BAD_PARAM");
    }
    if (this.inputMask() === 0) throw new DeviceError("NO_RESOURCE");
    if (mask === 0 || (mask & ~this.inputMask()) !== 0) throw new DeviceError("BAD_PARAM");
    if (this.tsArmed) throw new DeviceError("BUSY");
    this.tsArmed = true;
    this.tsMask = mask;
    this.tsMode = mode;
    this.tsRing = [];
    this.tsOverflow = false;
    this.tsMaxUsed = 0;
    return ["OK"];
  }

  /// `ts get`: the oldest events, in the time base the servo is in now (the
  /// device converts on read: the global time is the local one less the
  /// origin the master's marker set).
  private tsGet(args: string[]): string[] {
    if (args.length !== 1) throw new DeviceError("BAD_PARAM");
    const max = u32(args[0]);
    if (max < 1 || max > TS_GET_MAX) throw new DeviceError("BAD_PARAM");
    if (!this.tsArmed) throw new DeviceError("NOT_ARMED");
    const taken = this.tsRing.splice(0, max);
    const overflow = this.tsOverflow ? 1 : 0;
    this.tsOverflow = false;
    const { kind, origin } = this.timeBase();
    return [
      `OK count=${taken.length} overflow=${overflow}`,
      ...taken.map((e) => {
        const global = kind !== 0 && e.ticks >= origin;
        return `  in=${hex8(e.inputs)} t=${global ? e.ticks - origin : e.ticks} k=${global ? kind : 0}`;
      }),
    ];
  }

  // ----------------------------------------------------------------- sync

  /// A period in ticks, 1000..=1500000000, or BAD_PARAM.
  private periodArg(tok: string | undefined): number {
    const v = parseU32(tok);
    if (v === null || v < SYNC_PERIOD_MIN || v > SYNC_PERIOD_MAX) throw new DeviceError("BAD_PARAM");
    return v;
  }

  private syncStatusLine(): string {
    const view = this.servoView();
    return (
      `OK state=${view.state} gen=${this.syncGen} freq_ppm=+0.0000 residual_tick=+0 ` +
      `holdover_ms=${view.holdoverMs} period_tick=${this.syncPeriod} seen_tick=${view.seenTick} ` +
      "start=idle"
    );
  }

  private syncCommand(args: string[]): string[] {
    const sub = (args[0] ?? "").toLowerCase();
    const rest = args.slice(1);
    switch (sub) {
      case "arm":
        noArgs(rest);
        if (this.syncRole !== "none") throw new DeviceError("SYNC_STATE");
        this.syncRole = "slave";
        this.syncGen += 1;
        this.syncArmTick = ticksAt(this.nowNs);
        return ["OK"];
      case "master": {
        // The parameter is checked before the state.
        if (rest.length > 1) throw new DeviceError("BAD_PARAM");
        const period = rest.length === 1 ? this.periodArg(rest[0]) : SYNC_PERIOD_DEFAULT;
        if (this.syncRole !== "none") throw new DeviceError("SYNC_STATE");
        this.syncRole = "master-ready";
        this.syncPeriod = period;
        return ["OK"];
      }
      case "start":
        noArgs(rest);
        if (this.syncRole !== "master-ready") throw new DeviceError("SYNC_STATE");
        this.syncRole = "master-sending";
        this.syncGen += 1;
        this.ownTrain = { startTick: ticksAt(this.nowNs), period: this.syncPeriod, stopTick: null };
        return ["OK"];
      case "stop":
        noArgs(rest);
        if (this.syncRole !== "master-ready" && this.syncRole !== "master-sending") {
          throw new DeviceError("SYNC_STATE");
        }
        if (this.ownTrain) this.ownTrain = { ...this.ownTrain, stopTick: ticksAt(this.nowNs) };
        this.syncRole = "master-stopped";
        return ["OK"];
      case "disarm":
        noArgs(rest);
        this.syncRole = "none";
        this.ownTrain = null;
        return ["OK"];
      case "status":
        noArgs(rest);
        return [this.syncStatusLine()];
      case "period": {
        if (rest.length > 1) throw new DeviceError("BAD_PARAM");
        if (rest.length === 0) return [`OK period_tick=${this.syncPeriod}`];
        const period = this.periodArg(rest[0]);
        if (this.syncRole !== "none") throw new DeviceError("SYNC_STATE");
        this.syncPeriod = period;
        return [`OK period_tick=${period}`];
      }
      case "start_at":
        // Only the refusal of a device that is not locked is modelled: the
        // PIO-latched start of a pattern needs the trigger of the firmware.
        if (this.servoView().state !== "locked") throw new DeviceError("SYNC_STATE");
        throw new UnsupportedCommand("sync start_at while locked is not modelled");
      default:
        throw new DeviceError("UNKNOWN_CMD");
    }
  }
}
