// ============================================================
// mock-shift.ts — the shift register function instances of the mock device
//
// A model of `shift cfg|get|set|update|start|stop|read` and the event
// `! SHIFT_CHANGE` (docs/30-usb-protocol.md sections 16.4 and 16.5 of the
// firmware, protocol/golden/pfn-shift.txt). The arithmetic of the firmware's
// plan (`shift_calc.rs`: clock phases, divider, latch timing in clk_sys
// cycles) is ported as it is, so `shift cfg` answers what the programs make
// of a configuration. The wires are modelled the way the simulator does: a
// part (a 74HC165 or a 74HC595) hangs on the clock pin, and what a controller
// of a given plan reads from or writes to it is computed from the plan, not
// from PIO words.
//
// Not modelled: the shift blocks of the event stream (`subscribe on` with a
// periodic capture that keeps its samples), and a hardware fault of the
// capture. A device that is asked for either says so (`ShiftUnsupported`).
// ============================================================

/// The clk_sys of the device, in Hz (also the device time base).
export const SYS_HZ = 150_000_000;

const MAX_BITS = 512;
/// Longest clock phase or latch width, in state machine ticks.
const MAX_PHASE = 16;
const FREQ_MIN_HZ = 100;
const FREQ_MAX_HZ = 10_000_000;
/// Longest a transfer may take, in microseconds.
const MAX_TRANSFER_US = 20_000;
const PERIOD_US_MIN = 100;
const PERIOD_US_MAX = 20_000_000;
const STABLE_READS_MAX = 255;
const STABLE_READS_DEFAULT = 2;
const DIV_MAX = 65_535;
const DEFAULT_BITS = 8;
const DEFAULT_FREQ_HZ = 1_000_000;
const DEFAULT_LATCH_WIDTH_CYCLES = 15;
/// Samples the ring of a periodic input holds.
const RING_SAMPLES = 32;
/// Changes a notify-mode capture queues before the oldest is dropped.
const CHANGE_QUEUE = 8;
/// Sampling period of an instance whose map names none, in microseconds.
const DEFAULT_PERIOD_US = 1000;
/// Samples a `shift read` without `max=` hands out.
const DEFAULT_READ_MAX = 16;
/// Bytes of an answer payload, and what one line and the header of `shift read` need besides
/// the digits of the value (`  bits=512 value=0x`, ` t=` and 20 digits, ` k=` and 10 digits).
const MAX_PAYLOAD_BYTES = 1024;
const READ_LINE_FIXED_BYTES = 64;
const READ_HEADER_BYTES = 48;
const NS_PER_S = 1_000_000_000;

/// The kinds of function instance these commands address (`shift_out_per` is a valid kind of
/// the map without a driver).
export const SHIFT_KINDS: readonly string[] = ["shift_in", "shift_in_per", "shift_out", "shift_out_per"];

export function isShiftKind(kind: string): boolean {
  return SHIFT_KINDS.includes(kind);
}

/// An error answered as `ERR <code> [data]`.
export class ShiftFault extends Error {
  constructor(
    readonly code: "BAD_PARAM" | "BUSY" | "NO_RESOURCE" | "FAILSAFE" | "UNKNOWN_CMD",
    readonly data: string = "",
  ) {
    super(code);
  }
}

/// A request this model does not implement.
export class ShiftUnsupported extends Error {}

const badParam = (): ShiftFault => new ShiftFault("BAD_PARAM");
const badInstance = (id: string): ShiftFault => new ShiftFault("BAD_PARAM", `fn=${id}`);

// ---------------------------------------------------------------- bit strings

/// A bit string of 1..=512 bits as the number it stands for.
export class Bits {
  private constructor(
    readonly n: number,
    private readonly v: bigint,
  ) {}

  static zero(n: number): Bits {
    return new Bits(n, 0n);
  }

  /// `0x<digits>` of a request: at most ceil(n / 4) digits, none above bit `n`.
  static fromHex(digits: string, n: number): Bits {
    if (!Number.isInteger(n) || n < 1 || n > MAX_BITS) throw badParam();
    if (digits.length === 0 || digits.length > Math.ceil(n / 4) || !/^[0-9a-fA-F]+$/.test(digits)) {
      throw badParam();
    }
    const v = BigInt(`0x${digits}`);
    if (v >> BigInt(n) !== 0n) throw badParam();
    return new Bits(n, v);
  }

  /// Exactly ceil(n / 4) upper-case digits.
  hex(): string {
    return this.v.toString(16).toUpperCase().padStart(Math.ceil(this.n / 4), "0");
  }

  get(i: number): boolean {
    return i >= 0 && i < this.n && ((this.v >> BigInt(i)) & 1n) === 1n;
  }

  set(i: number, on: boolean): Bits {
    if (i < 0 || i >= this.n) return this;
    const bit = 1n << BigInt(i);
    return new Bits(this.n, on ? this.v | bit : this.v & ~bit);
  }

  xor(other: Bits): Bits {
    return new Bits(this.n, this.v ^ other.v);
  }

  equals(other: Bits): boolean {
    return this.n === other.n && this.v === other.v;
  }

  /// A register of `n` bits that takes `bit` in at bit 0 and moves every bit up one place.
  shiftIn(bit: boolean): Bits {
    const mask = (1n << BigInt(this.n)) - 1n;
    return new Bits(this.n, ((this.v << 1n) | (bit ? 1n : 0n)) & mask);
  }

  static allSet(n: number): Bits {
    return new Bits(n, (1n << BigInt(n)) - 1n);
  }
}

/// The index of the bit that goes out as the `p`-th on the wire.
function streamIndex(order: BitOrder, bits: number, p: number): number {
  return order === "msb_first" ? bits - 1 - p : p;
}

// -------------------------------------------------------------------- the plan

type Dir = "in" | "out";
type BitOrder = "msb_first" | "lsb_first";
type Level = "low" | "high";
type Edge = "rising" | "falling";
type Polarity = "active_low" | "active_high";
type LatchMode = "pulse_after" | "level_transparent" | "none";

export interface ShiftConfig {
  bits: number;
  bitOrder: BitOrder;
  clkIdle: Level;
  sampleEdge: Edge;
  clkFreqHz: number;
  preload: boolean;
  latchPolarity: Polarity;
  latchWidthCycles: number;
  latchToClockCycles: number;
  latchMode: LatchMode;
  oePolarity: Polarity;
  clearPolarity: Polarity;
}

function defaultConfig(dir: Dir): ShiftConfig {
  return {
    bits: DEFAULT_BITS,
    bitOrder: "msb_first",
    clkIdle: "low",
    sampleEdge: "rising",
    clkFreqHz: DEFAULT_FREQ_HZ,
    preload: true,
    latchPolarity: dir === "in" ? "active_low" : "active_high",
    latchWidthCycles: DEFAULT_LATCH_WIDTH_CYCLES,
    latchToClockCycles: 0,
    latchMode: "pulse_after",
    oePolarity: "active_low",
    clearPolarity: "active_low",
  };
}

type Shape = "in_before_lead" | "in_before_trail" | "out";
type LatchStyle = "none" | "pulse" | "level";

/// A configuration turned into the program that runs and its timeline.
export interface Plan {
  dir: Dir;
  shape: Shape;
  latch: LatchStyle;
  bits: number;
  order: BitOrder;
  /// Divider of the state machine clock (1: every time is in clk_sys cycles).
  div: number;
  hi: number;
  lo: number;
  /// Latch width and latch to clock time, in ticks.
  lw: number;
  lg: number;
  captureTicks: number;
  clkInvert: boolean;
  latchInvert: boolean;
}

/// `(hi, lo, div)` that make about `freq` Hz.
function clockPhases(dir: Dir, freq: number): { hi: number; lo: number; div: number } {
  if (freq < FREQ_MIN_HZ || freq > FREQ_MAX_HZ) throw badParam();
  // An input needs one more tick in the idle phase (the read cycle).
  const minPeriod = dir === "in" ? 3 : 2;
  const maxPeriod = dir === "in" ? 2 * MAX_PHASE + 1 : 2 * MAX_PHASE;
  const want = Math.floor((SYS_HZ + Math.floor(freq / 2)) / freq);
  if (want < minPeriod) throw badParam();
  const first = Math.max(1, Math.ceil(want / maxPeriod));
  // The longest period of a whole number of ticks that makes the cycles exactly wins: it has the
  // smallest divider and so the finest latch ticks.
  let exact: number | null = null;
  for (let period = maxPeriod; period >= minPeriod; period--) {
    if (want % period !== 0) continue;
    const div = want / period;
    if (div >= 1 && div <= DIV_MAX) {
      exact = div;
      break;
    }
  }
  const div = exact ?? first;
  if (div > DIV_MAX) throw badParam();
  const period = Math.min(maxPeriod, Math.max(minPeriod, Math.floor((want + Math.floor(div / 2)) / div)));
  const hi = Math.floor(period / 2);
  return { hi: Math.max(1, hi), lo: period - hi, div };
}

function shapeOf(dir: Dir, config: ShiftConfig): Shape {
  const leading: Edge = config.clkIdle === "low" ? "rising" : "falling";
  const atLeading = config.sampleEdge === leading;
  if (dir === "out") {
    // The controller changes the data at the start of each idle phase: only the leading edge has
    // a setup time.
    if (!atLeading) throw badParam();
    return "out";
  }
  if (atLeading) return config.preload ? "in_before_lead" : "in_before_trail";
  // Reading after a trailing shifting edge is a read before a pulse that has not been made yet.
  if (!config.preload) throw badParam();
  return "in_before_trail";
}

function minGap(shape: Shape, lo: number): number {
  if (shape === "in_before_lead") return lo + 4;
  return shape === "in_before_trail" ? 4 : 3;
}

function makePlan(dir: Dir, config: ShiftConfig, hasLatch: boolean): Plan {
  if (config.bits < 1 || config.bits > MAX_BITS) throw badParam();
  const shape = shapeOf(dir, config);
  const { hi, lo, div } = clockPhases(dir, config.clkFreqHz);
  const lw = Math.max(1, Math.ceil(config.latchWidthCycles / div));
  if (lw > MAX_PHASE) throw badParam();
  const lg = Math.max(minGap(shape, lo), Math.ceil(config.latchToClockCycles / div));
  if (lg > Math.floor(0xffff_ffff / 4)) throw badParam();
  let latch: LatchStyle = "none";
  if (hasLatch) {
    if (dir === "in") latch = "pulse";
    else if (config.latchMode === "pulse_after") latch = "pulse";
    else if (config.latchMode === "level_transparent") latch = "level";
  }
  const period = hi + lo;
  const n = config.bits;
  let captureTicks: number;
  if (shape === "in_before_lead") captureTicks = lw + lg + (n - 1) * period + hi + 1;
  else if (shape === "in_before_trail") captureTicks = lw + lg + n * period + 1;
  else captureTicks = 2 + lo + (n - 1) * period + hi + lg + lw + 1;
  return {
    dir,
    shape,
    latch,
    bits: n,
    order: config.bitOrder,
    div,
    hi,
    lo,
    lw,
    lg,
    captureTicks,
    clkInvert: config.clkIdle === "high",
    latchInvert: config.latchPolarity === "active_low",
  };
}

function actualFreqHz(plan: Plan): number {
  const cycles = (plan.hi + plan.lo) * plan.div;
  return Math.floor((SYS_HZ + Math.floor(cycles / 2)) / cycles);
}

/// How long one transfer takes, in microseconds, rounded up.
function transferUs(plan: Plan): number {
  const cycles = BigInt(plan.captureTicks) * BigInt(plan.div);
  return Number((cycles * 1_000_000n + BigInt(SYS_HZ) - 1n) / BigInt(SYS_HZ));
}

/// The plan of `config`, or the refusal: a transfer a `get` or `set` would wait too long for is
/// a configuration the instance does not take.
function planFor(dir: Dir, config: ShiftConfig, hasLatch: boolean): Plan {
  const plan = makePlan(dir, config, hasLatch);
  if (transferUs(plan) > MAX_TRANSFER_US) throw badParam();
  return plan;
}

/// The facts of the last transfer on the wires, from its plan.
interface Transfer {
  clocks: number;
  latchEvents: number;
  latchWidthCycles: number;
  latchToClockCycles: number;
  freqHz: number;
  idleHigh: boolean;
  latchActiveLow: boolean;
}

function transferOf(plan: Plan): Transfer {
  return {
    clocks: plan.bits,
    latchEvents: plan.latch === "none" ? 0 : 1,
    latchWidthCycles: plan.lw * plan.div,
    latchToClockCycles: plan.lg * plan.div,
    freqHz: actualFreqHz(plan),
    idleHigh: plan.clkInvert,
    latchActiveLow: plan.latchInvert,
  };
}

// ---------------------------------------------------------------------- parts

/// A part on the wires of one clock pin: a 74HC165-like input or a 74HC595-like output.
interface Part {
  dir: Dir;
  width: number;
  /// An input: what the parallel inputs held, by the time (ns) they changed.
  history: { atNs: number; value: Bits }[];
  /// An input: the first bit shows before the first shifting edge.
  firstVisible: boolean;
  /// The pin edge the part shifts (input) or takes the data (output) at.
  edge: Edge;
  /// An output: the shift register and the parallel outputs (the register at the last latch).
  register: Bits;
  outputs: Bits;
  /// The outputs are enabled when the `OE` pin is at the low level.
  oeActiveLow: boolean;
}

function newPart(dir: Dir, width: number): Part {
  return {
    dir,
    width,
    history: dir === "in" ? [{ atNs: 0, value: Bits.zero(width) }] : [],
    firstVisible: true,
    edge: "rising",
    register: Bits.zero(width),
    outputs: Bits.zero(width),
    oeActiveLow: true,
  };
}

function valueAt(part: Part, ns: number): Bits {
  for (let i = part.history.length - 1; i >= 0; i--) {
    if (part.history[i].atNs <= ns) return part.history[i].value;
  }
  return Bits.zero(part.width);
}

/// The bit the part shows on its serial output after `shifts` shifting edges.
function shows(part: Part, value: Bits, shifts: number): boolean {
  const index = part.firstVisible ? shifts : shifts - 1;
  return index >= 0 && index < part.width && value.get(part.width - 1 - index);
}

/// The bits a controller of `plan` assembles from an input part at `ns`.
function readInput(part: Part, plan: Plan, ns: number): Bits {
  const value = valueAt(part, ns);
  const leading: Edge = plan.clkInvert ? "falling" : "rising";
  const shiftsOnLead = part.edge === leading;
  let out = Bits.zero(plan.bits);
  for (let j = 0; j < plan.bits; j++) {
    // The shifting edges the part has seen when the controller reads bit `j`: before the leading
    // edge of pulse `j`, or at the end of that pulse.
    const shifts = plan.shape === "in_before_trail" && shiftsOnLead ? j + 1 : j;
    out = out.set(streamIndex(plan.order, plan.bits, j), shows(part, value, shifts));
  }
  return out;
}

/// Shifts `data` into an output part the way a controller of `plan` clocks it, and latches.
function writeOutput(part: Part, plan: Plan, data: Bits): void {
  const leading: Edge = plan.clkInvert ? "falling" : "rising";
  const takesAtLead = part.edge === leading;
  for (let p = 0; p < plan.bits; p++) {
    // A part that takes the data at the trailing edge sees what the controller changes it to
    // there: the next bit.
    let bit: boolean;
    if (takesAtLead) bit = data.get(streamIndex(plan.order, plan.bits, p));
    else bit = p + 1 < plan.bits && data.get(streamIndex(plan.order, plan.bits, p + 1));
    part.register = part.register.shiftIn(bit);
  }
  part.outputs = part.register;
}

/// What `~ shift_part` changes; a field left undefined is not touched.
export interface PartSetup {
  clk: number;
  kind?: Dir;
  bits?: number;
  /// An input: its parallel inputs, as `0x<hex>`.
  value?: string;
  firstVisible?: boolean;
  edge?: Edge;
  /// The level at which an output part's `OE` pin enables its outputs.
  oeActiveLow?: boolean;
  remove?: boolean;
}

/// What `~ expect_shift` asserts; a field left undefined is not checked.
export interface ShiftExpectation {
  clk: number;
  clocks?: number;
  transfers?: number;
  latchEvents?: number;
  latchWidthCycles?: number;
  latchToClockCycles?: number;
  freqHz?: number;
  idleHigh?: boolean;
  latchActiveLow?: boolean;
  /// The parallel outputs of an output part, as hex digits.
  out?: string;
  enabled?: boolean;
  clearHigh?: boolean;
  running?: boolean;
}

// ------------------------------------------------------------------- instances

/// What the map says of an instance these commands address.
export interface ShiftBinding {
  dir: Dir;
  periodic: boolean;
  clk: number;
  data: number;
  latch: number | null;
  oe: number | null;
  clear: number | null;
  /// Sampling period of the map (`period_ns=`), 0 when it names none.
  periodNs: number;
}

/// The instance of the map a command names, as the model needs it.
export interface FnView {
  id: string;
  kind: string;
  /// The pin of each signal (`clk`, `data`, `load`, ...).
  signals: ReadonlyMap<string, number>;
  periodNs: number;
}

export interface ShiftEnv {
  instance(id: string): FnView | undefined;
  /// The failsafe latch is set.
  failsafe: boolean;
  /// `subscribe on` runs.
  streaming: boolean;
}

interface StartRequest {
  periodUs?: number;
  notifyOnChange?: boolean;
  stableReads?: number;
}

interface Sample {
  k: number;
  /// Time in ticks of the device time base.
  t: number;
  value: Bits;
}

interface Change {
  value: Bits;
  changed: Bits;
  t: number;
}

/// A change told once the value was read `stableReads` times in a row; the first stable state is
/// told with every bit marked.
class ChangeFilter {
  private candidate: Bits | null = null;
  private run = 0;
  private told: Bits | null = null;

  constructor(private readonly stableReads: number) {
    if (!Number.isInteger(stableReads) || stableReads < 1 || stableReads > STABLE_READS_MAX) throw badParam();
  }

  feed(value: Bits): { value: Bits; changed: Bits } | null {
    if (this.candidate !== null && this.candidate.equals(value)) this.run += 1;
    else {
      this.candidate = value;
      this.run = 1;
    }
    // Reached exactly once per run: a longer run of the same value is not told again.
    if (this.run !== this.stableReads) return null;
    let changed: Bits;
    if (this.told === null) changed = Bits.allSet(value.n);
    else if (this.told.equals(value)) return null;
    else changed = this.told.xor(value);
    this.told = value;
    return { value, changed };
  }
}

/// The periodic capture of the hardware layer.
interface Ticker {
  startNs: number;
  periodNs: number;
  nextK: number;
  busyUntilNs: number;
  stoppedAt: number | null;
}

/// The clock of the device the model works at.
export interface ShiftClock {
  nowNs(): number;
  /// Ticks of the device time base at `ns`.
  ticksAt(ns: number): number;
}

function sameBinding(a: ShiftBinding, b: ShiftBinding): boolean {
  return (
    a.dir === b.dir && a.periodic === b.periodic && a.clk === b.clk && a.data === b.data &&
    a.latch === b.latch && a.oe === b.oe && a.clear === b.clear && a.periodNs === b.periodNs
  );
}

/// One driver: the controller and its slot of the wires.
class ShiftInstance {
  binding: ShiftBinding;
  private config: ShiftConfig;
  private plan: Plan;
  running = false;
  /// An output: the content last sent.
  private shadow: Bits;
  private pending: StartRequest | null = null;
  private lastStart: StartRequest = {};
  private periodTicks = 0;
  private startTicks = 0;
  private filter: ChangeFilter | null = null;
  private ring: Sample[] = [];
  private changes: Change[] = [];
  private lost = 0;
  private failed = false;
  // The slot of the wires: the levels of the enable and clear pins, the periodic capture and the
  // last transfer.
  oeHigh: boolean | null = null;
  clearHigh: boolean | null = null;
  private ticker: Ticker | null = null;
  last: Transfer | null = null;
  transfers = 0;

  constructor(
    binding: ShiftBinding,
    private readonly world: ShiftWorld,
    private readonly clock: ShiftClock,
  ) {
    this.binding = binding;
    this.config = defaultConfig(binding.dir);
    this.plan = planFor(binding.dir, this.config, binding.latch !== null);
    this.shadow = Bits.zero(this.config.bits);
    this.setOutputs(false);
  }

  /// A new binding to the pins: everything the instance held is gone.
  rebind(binding: ShiftBinding): void {
    this.stopTicker();
    this.binding = binding;
    this.config = defaultConfig(binding.dir);
    this.plan = planFor(binding.dir, this.config, binding.latch !== null);
    this.running = false;
    this.pending = null;
    this.lastStart = {};
    this.ring = [];
    this.changes = [];
    this.lost = 0;
    this.failed = false;
    this.filter = null;
    this.ticker = null;
    this.oeHigh = null;
    this.clearHigh = null;
    this.last = null;
    this.transfers = 0;
    this.shadow = Bits.zero(this.config.bits);
    this.setOutputs(false);
  }

  /// The driver is given back: the machines stop at once and the wires have no driver.
  destroy(): void {
    this.stopTicker();
    this.running = false;
  }

  private get periodic(): boolean {
    return this.binding.dir === "in" && this.binding.periodic;
  }

  private stopTicker(): void {
    if (this.ticker !== null && this.ticker.stoppedAt === null) this.ticker.stoppedAt = this.clock.nowNs();
  }

  /// The enable and the clear pins to the enabled (`on`) or the disabled levels.
  private setOutputs(on: boolean): void {
    const activeHigh = this.config.oePolarity === "active_high";
    const oe = on ? activeHigh : !activeHigh;
    // The clear is never active in normal operation: its inactive level, always.
    const clear = this.config.clearPolarity !== "active_high";
    if (this.binding.oe !== null) this.oeHigh = oe;
    if (this.binding.clear !== null) this.clearHigh = clear;
  }

  private transmit(): void {
    const part = this.world.partOn(this.binding.clk);
    if (part !== undefined && part.dir === "out") writeOutput(part, this.plan, this.shadow);
    this.last = transferOf(this.plan);
    this.transfers += 1;
  }

  private capture(): Bits {
    const part = this.world.partOn(this.binding.clk);
    // Nothing on the wires: the data pin floats low.
    const value = part !== undefined && part.dir === "in"
      ? readInput(part, this.plan, this.clock.nowNs())
      : Bits.zero(this.plan.bits);
    this.last = transferOf(this.plan);
    this.transfers += 1;
    return value;
  }

  report(): string {
    const c = this.config;
    let text =
      `bits=${c.bits} bit_order=${c.bitOrder} clk_idle=${c.clkIdle} sample_edge=${c.sampleEdge} ` +
      `clk_freq_hz=${c.clkFreqHz} actual_hz=${actualFreqHz(this.plan)} preload=${c.preload} ` +
      `latch_polarity=${c.latchPolarity}`;
    if (this.binding.dir === "out") {
      text += ` latch_mode=${c.latchMode} oe_polarity=${c.oePolarity} clear_polarity=${c.clearPolarity}`;
    }
    return `${text} latch_width_cycles=${this.plan.lw * this.plan.div} latch_to_clock_cycles=${this.plan.lg * this.plan.div}`;
  }

  configure(request: Partial<ShiftConfig>): void {
    const config = { ...this.config, ...request };
    const plan = planFor(this.binding.dir, config, this.binding.latch !== null);
    if (this.running) throw new ShiftFault("BUSY");
    if (config.bits !== this.config.bits) {
      // The content of the old width means nothing at the new one.
      this.shadow = Bits.zero(config.bits);
    }
    this.config = config;
    this.plan = plan;
  }

  get(): { value: Bits; shadow: boolean } {
    if (this.binding.dir === "out") return { value: this.shadow, shadow: true };
    // The machine belongs to the ticker while it runs.
    if (this.running) throw new ShiftFault("BUSY");
    return { value: this.capture(), shadow: false };
  }

  set(bits: number | undefined, digits: string): void {
    if (this.binding.dir !== "out") throw badParam();
    const width = bits ?? this.config.bits;
    // Everything that can be refused is checked before anything changes.
    const value = Bits.fromHex(digits, width);
    if (width !== this.config.bits) {
      if (this.running) throw new ShiftFault("BUSY");
      const config = { ...this.config, bits: width };
      this.plan = planFor(this.binding.dir, config, this.binding.latch !== null);
      this.config = config;
    }
    this.shadow = value;
    if (this.running) this.transmit();
  }

  update(bit: number, value: boolean): void {
    if (this.binding.dir !== "out") throw badParam();
    if (bit >= this.config.bits) throw badParam();
    this.shadow = this.shadow.set(bit, value);
    if (this.running) this.transmit();
  }

  private merged(request: StartRequest): StartRequest {
    return {
      periodUs: request.periodUs ?? this.lastStart.periodUs ?? this.mapPeriodUs(),
      notifyOnChange: request.notifyOnChange ?? this.lastStart.notifyOnChange,
      stableReads: request.stableReads ?? this.lastStart.stableReads,
    };
  }

  /// The sampling period of the map in microseconds, rounded; the default without one.
  private mapPeriodUs(): number {
    return this.binding.periodNs === 0 ? DEFAULT_PERIOD_US : Math.floor((this.binding.periodNs + 500) / 1000);
  }

  private static validate(request: StartRequest): void {
    const period = request.periodUs ?? DEFAULT_PERIOD_US;
    if (period < PERIOD_US_MIN || period > PERIOD_US_MAX) throw badParam();
    // A bad `stable_reads` is refused even when the notification is off: a typo should not pass.
    new ChangeFilter(request.stableReads ?? STABLE_READS_DEFAULT);
  }

  /// The same checks the start makes, so a bad request is refused before anything runs.
  prepareStart(request: StartRequest): void {
    if (!this.periodic) throw badParam();
    ShiftInstance.validate(this.merged(request));
    this.pending = request;
  }

  start(): void {
    if (this.running) throw new ShiftFault("BUSY");
    if (this.binding.dir === "out") {
      // The shadow goes to the part first, then the outputs are enabled.
      this.transmit();
      this.setOutputs(true);
    } else {
      if (!this.binding.periodic) throw badParam();
      const request = this.merged(this.pending ?? {});
      this.pending = null;
      ShiftInstance.validate(request);
      const period = request.periodUs ?? DEFAULT_PERIOD_US;
      this.filter = request.notifyOnChange === true
        ? new ChangeFilter(request.stableReads ?? STABLE_READS_DEFAULT)
        : null;
      this.ring = [];
      this.changes = [];
      this.lost = 0;
      this.failed = false;
      this.periodTicks = Math.floor((period * SYS_HZ) / 1_000_000);
      this.startTicks = this.clock.ticksAt(this.clock.nowNs());
      this.ticker = { startNs: this.clock.nowNs(), periodNs: period * 1000, nextK: 0, busyUntilNs: 0, stoppedAt: null };
      this.lastStart = request;
    }
    this.running = true;
  }

  /// A running periodic capture that keeps its samples: the event stream would own them.
  get streamsSamples(): boolean {
    return this.periodic && this.filter === null;
  }

  stop(): void {
    if (!this.running) return;
    if (this.binding.dir === "in") {
      // What the ticker made before the stop is kept for `shift read`.
      this.service();
      this.stopTicker();
    } else {
      this.setOutputs(false);
    }
    this.running = false;
  }

  /// The safe state: what was sampled so far stays readable, the machines stop at once and the
  /// output enable goes to its disabled level whatever the part was doing.
  safeState(): void {
    this.service();
    this.stopTicker();
    this.setOutputs(false);
    this.running = false;
    this.pending = null;
  }

  tickerRunning(): boolean {
    return this.ticker !== null && this.ticker.stoppedAt === null;
  }

  /// Moves what the capture made up to now into the ring (or the filter).
  service(): void {
    if (!this.running || !this.periodic || this.ticker === null) return;
    const ticker = this.ticker;
    const now = this.clock.nowNs();
    const capturePart = this.world.partOn(this.binding.clk);
    const captureNs = Math.floor((this.plan.captureTicks * this.plan.div * NS_PER_S) / SYS_HZ);
    const until = Math.min(ticker.stoppedAt ?? now, now);
    let made = 0;
    for (;;) {
      const at = ticker.startNs + ticker.nextK * ticker.periodNs;
      // A period that begins after the stop does not run, and one that begins after now has not
      // happened.
      if (at > until || (ticker.stoppedAt !== null && at >= ticker.stoppedAt)) break;
      const k = ticker.nextK;
      if (at < ticker.busyUntilNs) {
        // The machine is still capturing: this period is missed.
        this.lost += 1;
      } else {
        // A sample exists when its capture is over; one that the stop or the present moment cuts
        // off is not made (yet).
        if (at + captureNs > until) break;
        ticker.busyUntilNs = at + captureNs;
        const value = capturePart !== undefined && capturePart.dir === "in"
          ? readInput(capturePart, this.plan, at)
          : Bits.zero(this.plan.bits);
        this.take({ k, t: this.startTicks + k * this.periodTicks, value });
        made += 1;
      }
      ticker.nextK += 1;
    }
    if (made > 0) {
      this.last = transferOf(this.plan);
      this.transfers += made;
    }
  }

  private take(sample: Sample): void {
    if (this.filter !== null) {
      const change = this.filter.feed(sample.value);
      if (change === null) return;
      if (this.changes.length >= CHANGE_QUEUE) {
        // The oldest change is told no more: counted like a lost sample.
        this.changes.shift();
        this.lost += 1;
      }
      this.changes.push({ ...change, t: sample.t });
      return;
    }
    if (this.ring.length >= RING_SAMPLES) {
      // The newest data is worth more than the oldest: the oldest goes.
      this.ring.shift();
      this.lost += 1;
    }
    this.ring.push(sample);
  }

  read(max: number): { samples: Sample[]; overflow: number; failed: boolean } {
    if (!this.periodic) throw badParam();
    this.service();
    const samples = this.ring.splice(0, max);
    const overflow = this.lost;
    this.lost = 0;
    return { samples, overflow, failed: this.failed };
  }

  takeChange(): Change | undefined {
    return this.changes.shift();
  }

  get bits(): number {
    return this.config.bits;
  }
}

// ------------------------------------------------------------------- the world

function parsePairs(tokens: string[]): { id: string; pairs: [string, string][] } | null {
  const [id, ...rest] = tokens;
  if (id === undefined) return null;
  const pairs: [string, string][] = [];
  for (const token of rest) {
    const eq = token.indexOf("=");
    if (eq < 0) return null;
    const key = token.slice(0, eq);
    if (pairs.some(([have]) => have === key)) return null;
    pairs.push([key, token.slice(eq + 1)]);
  }
  return { id, pairs };
}

/// An integer in decimal (digits only, no sign) that fits 32 bits.
function parseDecimal(token: string): number | null {
  if (!/^[0-9]+$/.test(token)) return null;
  const v = Number(token);
  return Number.isSafeInteger(v) && v <= 0xffff_ffff ? v : null;
}

function parseBool(token: string): boolean | null {
  if (token === "true") return true;
  return token === "false" ? false : null;
}

function parseHexValue(token: string): string | null {
  const m = /^0[xX]([0-9a-fA-F]+)$/.exec(token);
  return m ? m[1] : null;
}

const BIT_ORDERS: readonly BitOrder[] = ["msb_first", "lsb_first"];
const LEVELS: readonly Level[] = ["low", "high"];
const EDGES: readonly Edge[] = ["rising", "falling"];
const POLARITIES: readonly Polarity[] = ["active_low", "active_high"];
const LATCH_MODES: readonly LatchMode[] = ["pulse_after", "level_transparent", "none"];

function word<T extends string>(words: readonly T[], value: string): T {
  const found = words.find((w) => w === value);
  if (found === undefined) throw badParam();
  return found;
}

function decimal(value: string): number {
  const v = parseDecimal(value);
  if (v === null) throw badParam();
  return v;
}

/// The part of a `shift cfg` request: what each key does to the configuration.
const CFG_KEYS = new Map<string, (value: string) => Partial<ShiftConfig>>([
  ["bits", (v) => ({ bits: decimal(v) })],
  ["bit_order", (v) => ({ bitOrder: word(BIT_ORDERS, v) })],
  ["clk_idle", (v) => ({ clkIdle: word(LEVELS, v) })],
  ["sample_edge", (v) => ({ sampleEdge: word(EDGES, v) })],
  ["clk_freq_hz", (v) => ({ clkFreqHz: decimal(v) })],
  ["preload", (v) => ({ preload: parseBoolOrFail(v) })],
  ["latch_polarity", (v) => ({ latchPolarity: word(POLARITIES, v) })],
  ["latch_width_cycles", (v) => ({ latchWidthCycles: decimal(v) })],
  ["latch_to_clock_cycles", (v) => ({ latchToClockCycles: decimal(v) })],
  ["latch_mode", (v) => ({ latchMode: word(LATCH_MODES, v) })],
  ["oe_polarity", (v) => ({ oePolarity: word(POLARITIES, v) })],
  ["clear_polarity", (v) => ({ clearPolarity: word(POLARITIES, v) })],
]);

function parseBoolOrFail(value: string): boolean {
  const v = parseBool(value);
  if (v === null) throw badParam();
  return v;
}

interface Target {
  binding: ShiftBinding;
}

/// The instances of every `shift_*` function of the map and the parts on their wires.
export class ShiftWorld {
  private readonly parts = new Map<number, Part>();
  private readonly instances = new Map<string, ShiftInstance>();

  constructor(private readonly clock: ShiftClock) {}

  partOn(clk: number): Part | undefined {
    return this.parts.get(clk);
  }

  /// A device restart: the drivers are gone, the parts stay (they are wired to the board).
  powerCycle(): void {
    for (const instance of this.instances.values()) instance.destroy();
    this.instances.clear();
  }

  /// The map changed: the driver of an instance that is gone or changed is given back.
  /// `keep` lists the ids that stay as they are.
  retain(keep: ReadonlySet<string>): void {
    for (const [id, instance] of this.instances) {
      if (!keep.has(id)) {
        instance.destroy();
        this.instances.delete(id);
      }
    }
  }

  isRunning(id: string): boolean | undefined {
    return this.instances.get(id)?.running;
  }

  hasDriver(id: string): boolean {
    return this.instances.has(id);
  }

  /// The safe state of every driver (`outputs reset`, the failsafe trip).
  safeState(): void {
    for (const instance of this.instances.values()) instance.safeState();
  }

  /// Brings up an instance the map starts at the boot (`autostart = true`); whether it runs.
  autostart(fn: FnView): boolean {
    if (fn.kind !== "shift_in_per" && fn.kind !== "shift_out") return false;
    try {
      const target = this.targetOf(fn.id, fn);
      const instance = this.ensureDriver(fn.id, target);
      instance.start();
      return instance.running;
    } catch (e) {
      // The device marks such an instance as running without a driver doing anything; the model
      // says it does not run.
      if (e instanceof ShiftFault) return false;
      throw e;
    }
  }

  /// A running capture that keeps its samples is what the event stream would take over.
  runsStreamedCapture(): boolean {
    for (const instance of this.instances.values()) {
      if (instance.running && instance.streamsSamples) return true;
    }
    return false;
  }

  /// Services the captures; the `! SHIFT_CHANGE` lines of the changes they found.
  poll(): string[] {
    const lines: string[] = [];
    for (const [id, instance] of this.instances) {
      instance.service();
      for (let change = instance.takeChange(); change !== undefined; change = instance.takeChange()) {
        lines.push(
          `! SHIFT_CHANGE fn=${id} value=0x${change.value.hex()} changed=0x${change.changed.hex()} t=${change.t}`,
        );
      }
    }
    return lines;
  }

  // ----------------------------------------------------------- the harness

  /// Hangs a part on the wires of a clock pin, or changes it.
  setupPart(setup: PartSetup): void {
    if (setup.remove === true) {
      this.parts.delete(setup.clk);
      return;
    }
    if (setup.kind !== undefined) {
      const width = setup.bits;
      if (width === undefined) throw new Error("a new part needs bits=<n>");
      if (!Number.isInteger(width) || width < 1 || width > MAX_BITS) {
        throw new Error(`bits=${width} is outside 1..=${MAX_BITS}`);
      }
      this.parts.set(setup.clk, newPart(setup.kind, width));
    }
    const part = this.parts.get(setup.clk);
    if (part === undefined) throw new Error(`no part on clk pin ${setup.clk}`);
    if (setup.bits !== undefined && setup.kind === undefined) {
      throw new Error(`bits=${setup.bits}: the width of a part is set when it is made`);
    }
    if (setup.value !== undefined) {
      if (part.dir !== "in") throw new Error("value= is for an input part");
      const digits = parseHexValue(setup.value);
      if (digits === null) throw new Error("value= is 0x and hex digits");
      let value: Bits;
      try {
        value = Bits.fromHex(digits, part.width);
      } catch {
        throw new Error(`value=${setup.value} does not fit ${part.width} bits`);
      }
      const now = this.clock.nowNs();
      // A change at the same instant replaces the value.
      part.history = part.history.filter((h) => h.atNs !== now);
      part.history.push({ atNs: now, value });
    }
    if (setup.firstVisible !== undefined) part.firstVisible = setup.firstVisible;
    if (setup.edge !== undefined) part.edge = setup.edge;
    if (setup.oeActiveLow !== undefined) part.oeActiveLow = setup.oeActiveLow;
  }

  /// Sets the parallel inputs of the part on the clock pin of the instance `id` (a part of the
  /// width of its configuration is hung when there is none), as `0x<hex>`.
  driveInput(id: string, fn: FnView, value: string): void {
    const target = this.targetOf(id, fn);
    if (target.binding.dir !== "in") throw badInstance(id);
    const instance = this.ensureDriver(id, target);
    const clk = target.binding.clk;
    if (this.parts.get(clk)?.dir !== "in") this.setupPart({ clk, kind: "in", bits: instance.bits });
    this.setupPart({ clk, value });
  }

  /// What does not match `expect`: one message per mismatch, empty when it all does.
  check(expect: ShiftExpectation): string[] {
    const problems: string[] = [];
    const bad = (what: string) => problems.push(`expect_shift clk=${expect.clk}: ${what}`);
    const instance = this.byClk(expect.clk);
    const part = this.parts.get(expect.clk);
    const last = instance?.last ?? null;
    const needsTransfer = [
      expect.clocks, expect.latchEvents, expect.latchWidthCycles, expect.latchToClockCycles,
      expect.freqHz, expect.idleHigh, expect.latchActiveLow,
    ].some((v) => v !== undefined);
    if (needsTransfer && last === null) bad("no transfer was made on this pin");
    if (last !== null && instance !== undefined) {
      const same = <T,>(want: T | undefined, seen: T, name: string) => {
        if (want !== undefined && want !== seen) bad(`${name}=${String(want)}, seen ${String(seen)}`);
      };
      same(expect.clocks, last.clocks, "clocks");
      same(expect.latchEvents, last.latchEvents, "latch_events");
      same(expect.latchWidthCycles, last.latchWidthCycles, "latch_width_cycles");
      same(expect.latchToClockCycles, last.latchToClockCycles, "latch_to_clock_cycles");
      same(expect.freqHz, last.freqHz, "freq_hz");
      same(expect.idleHigh, last.idleHigh, "idle high");
      same(expect.latchActiveLow, last.latchActiveLow, "latch active low");
      same(expect.transfers, instance.transfers, "transfers");
    } else if (expect.transfers !== undefined && expect.transfers !== 0) {
      bad(`transfers=${expect.transfers}, none were made`);
    }
    if (expect.out !== undefined) {
      const seen = part !== undefined && part.dir === "out" ? part.outputs.hex() : undefined;
      if (seen === undefined || seen.toUpperCase() !== expect.out.toUpperCase()) {
        bad(`out=0x${expect.out}, the part shows ${seen === undefined ? "none" : `0x${seen}`}`);
      }
    }
    if (expect.enabled !== undefined) {
      // Without a driver on the wires nothing drives the enable pin: the outputs are off. A driver
      // without an enable pin leaves the part's `OE` tied active.
      const seen = part !== undefined && part.dir === "out"
        ? instance !== undefined && instance.oeHigh !== part.oeActiveLow
        : undefined;
      if (seen !== expect.enabled) bad(`enabled=${expect.enabled}, the part shows ${String(seen)}`);
    }
    if (expect.clearHigh !== undefined) {
      const seen = instance?.clearHigh ?? undefined;
      if (seen !== expect.clearHigh) bad(`clear high=${expect.clearHigh}, the pin shows ${String(seen)}`);
    }
    if (expect.running !== undefined) {
      const seen = instance?.tickerRunning();
      if (seen !== expect.running) bad(`running=${expect.running}, the capture shows ${String(seen)}`);
    }
    return problems;
  }

  private byClk(clk: number): ShiftInstance | undefined {
    for (const instance of this.instances.values()) if (instance.binding.clk === clk) return instance;
    return undefined;
  }

  // ------------------------------------------------------------- commands

  /// One `shift <verb> ...` request: the wire lines of the answer.
  command(args: string[], env: ShiftEnv): string[] {
    const verb = (args[0] ?? "").toLowerCase();
    const rest = args.slice(1);
    switch (verb) {
      case "cfg":
      case "get":
      case "set":
      case "update":
      case "start":
      case "stop":
      case "read":
        break;
      default:
        throw new ShiftFault("UNKNOWN_CMD");
    }
    // A latched failsafe refuses everything that drives the part or starts a capture; reading,
    // stopping and configuring (which touch no pin) stay possible.
    if ((verb === "set" || verb === "update" || verb === "start") && env.failsafe) {
      throw new ShiftFault("FAILSAFE");
    }
    switch (verb) {
      case "cfg":
        return this.cfg(rest, env);
      case "get":
        return this.get(rest, env);
      case "set":
        return this.setValue(rest, env);
      case "update":
        return this.update(rest, env);
      case "start":
        return this.start(rest, env);
      case "stop":
        return this.stopCommand(rest, env);
      default:
        return this.readCommand(rest, env);
    }
  }

  /// What the map says about an instance these commands can address.
  private targetOf(id: string, fn: FnView | undefined): Target {
    if (fn === undefined) throw badInstance(id);
    let dir: Dir;
    let periodic = false;
    let latchName: string;
    switch (fn.kind) {
      case "shift_in":
        dir = "in";
        latchName = "load";
        break;
      case "shift_in_per":
        dir = "in";
        periodic = true;
        latchName = "load";
        break;
      case "shift_out":
        dir = "out";
        latchName = "latch";
        break;
      case "shift_out_per":
        // A valid kind of the map; the firmware has no driver for it.
        throw new ShiftFault("NO_RESOURCE");
      default:
        throw badInstance(id);
    }
    // Every pin of the instance has a role: a signal the kind does not know is a mistake of the
    // map, not something to drop.
    const known = dir === "in" ? ["clk", "data", "load"] : ["clk", "data", "latch", "oe", "clear"];
    for (const signal of fn.signals.keys()) if (!known.includes(signal)) throw badInstance(id);
    const clk = fn.signals.get("clk");
    const data = fn.signals.get("data");
    if (clk === undefined || data === undefined) throw badInstance(id);
    return {
      binding: {
        dir,
        periodic,
        clk,
        data,
        latch: fn.signals.get(latchName) ?? null,
        oe: dir === "out" ? fn.signals.get("oe") ?? null : null,
        clear: dir === "out" ? fn.signals.get("clear") ?? null : null,
        periodNs: fn.periodNs,
      },
    };
  }

  /// Makes sure the instance has a driver bound to its current pins.
  private ensureDriver(id: string, target: Target): ShiftInstance {
    const have = this.instances.get(id);
    if (have === undefined) {
      const instance = new ShiftInstance(target.binding, this, this.clock);
      this.instances.set(id, instance);
      return instance;
    }
    // The instance may have been changed by a commit: a stale binding is replaced.
    if (!sameBinding(have.binding, target.binding)) have.rebind(target.binding);
    return have;
  }

  private driverOf(id: string, env: ShiftEnv): { target: Target; instance: ShiftInstance } {
    const target = this.targetOf(id, env.instance(id));
    return { target, instance: this.ensureDriver(id, target) };
  }

  private cfg(args: string[], env: ShiftEnv): string[] {
    const parsed = parsePairs(args);
    if (parsed === null) throw badParam();
    let request: Partial<ShiftConfig> = {};
    for (const [key, value] of parsed.pairs) {
      const parse = CFG_KEYS.get(key);
      if (parse === undefined) throw badParam();
      request = { ...request, ...parse(value) };
    }
    const target = this.targetOf(parsed.id, env.instance(parsed.id));
    if (target.binding.dir === "in" && ("latchMode" in request || "oePolarity" in request || "clearPolarity" in request)) {
      // These keys belong to an output.
      throw badParam();
    }
    const instance = this.ensureDriver(parsed.id, target);
    if (parsed.pairs.length > 0) instance.configure(request);
    return [`OK ${instance.report()}`];
  }

  private static singleId(args: string[]): string {
    if (args.length !== 1) throw badParam();
    return args[0];
  }

  private get(args: string[], env: ShiftEnv): string[] {
    const id = ShiftWorld.singleId(args);
    const { instance } = this.driverOf(id, env);
    const { value, shadow } = instance.get();
    return [`OK bits=${value.n} value=0x${value.hex()}${shadow ? " source=shadow" : ""}`];
  }

  private setValue(args: string[], env: ShiftEnv): string[] {
    const parsed = parsePairs(args);
    if (parsed === null) throw badParam();
    let bits: number | undefined;
    let digits: string | undefined;
    for (const [key, token] of parsed.pairs) {
      if (key === "bits") {
        const n = parseDecimal(token);
        if (n === null) throw badParam();
        bits = n;
      } else if (key === "value") {
        const d = parseHexValue(token);
        if (d === null) throw badParam();
        digits = d;
      } else {
        throw badParam();
      }
    }
    if (digits === undefined) throw badParam();
    const { instance } = this.driverOf(parsed.id, env);
    instance.set(bits, digits);
    this.ensureRunning(instance);
    return ["OK"];
  }

  private update(args: string[], env: ShiftEnv): string[] {
    const parsed = parsePairs(args);
    if (parsed === null) throw badParam();
    let bit: number | undefined;
    let value: boolean | undefined;
    for (const [key, token] of parsed.pairs) {
      if (key === "bit") {
        const n = parseDecimal(token);
        if (n === null) throw badParam();
        bit = n;
      } else if (key === "value") {
        if (token !== "0" && token !== "1") throw badParam();
        value = token === "1";
      } else {
        throw badParam();
      }
    }
    if (bit === undefined || value === undefined) throw badParam();
    const { instance } = this.driverOf(parsed.id, env);
    instance.update(bit, value);
    this.ensureRunning(instance);
    return ["OK"];
  }

  /// `set` and `update` drive the part, which enables the outputs (the way `servo set` starts a
  /// servo); an instance that runs stays as it is.
  private ensureRunning(instance: ShiftInstance): void {
    if (!instance.running) instance.start();
  }

  private start(args: string[], env: ShiftEnv): string[] {
    const parsed = parsePairs(args);
    if (parsed === null) throw badParam();
    const request: StartRequest = {};
    for (const [key, value] of parsed.pairs) {
      if (key === "period_us") request.periodUs = decimal(value);
      else if (key === "notify_on_change") request.notifyOnChange = parseBoolOrFail(value);
      else if (key === "stable_reads") request.stableReads = decimal(value);
      else throw badParam();
    }
    const target = this.targetOf(parsed.id, env.instance(parsed.id));
    // An output and a one-shot input take no start options, and a one-shot input has nothing to
    // start: `shift get` captures.
    if (!target.binding.periodic && parsed.pairs.length > 0) throw badParam();
    if (!target.binding.periodic && target.binding.dir === "in") throw badParam();
    const instance = this.ensureDriver(parsed.id, target);
    if (target.binding.periodic) {
      instance.prepareStart(request);
      if (env.streaming && request.notifyOnChange !== true && !instance.running) {
        throw new ShiftUnsupported(
          "a periodic capture that keeps its samples rides the event stream as shift blocks while subscribed; the model does not make them",
        );
      }
    }
    instance.start();
    return ["OK"];
  }

  private stopCommand(args: string[], env: ShiftEnv): string[] {
    const id = ShiftWorld.singleId(args);
    this.targetOf(id, env.instance(id));
    // An instance that never had a driver has nothing running to stop.
    this.instances.get(id)?.stop();
    return ["OK"];
  }

  private readCommand(args: string[], env: ShiftEnv): string[] {
    const parsed = parsePairs(args);
    if (parsed === null) throw badParam();
    let max = DEFAULT_READ_MAX;
    for (const [key, value] of parsed.pairs) {
      const n = key === "max" ? parseDecimal(value) : null;
      if (n === null || n < 1) throw badParam();
      max = n;
    }
    const target = this.targetOf(parsed.id, env.instance(parsed.id));
    if (!target.binding.periodic) throw badParam();
    const instance = this.ensureDriver(parsed.id, target);
    if (env.streaming && instance.streamsSamples && instance.running) {
      throw new ShiftUnsupported("the event stream owns the samples of this capture; the model has no shift blocks");
    }
    // How many lines the answer holds: the widest line of the configured width.
    const line = READ_LINE_FIXED_BYTES + Math.ceil(instance.bits / 4);
    const fit = Math.floor((MAX_PAYLOAD_BYTES - READ_HEADER_BYTES) / line);
    const { samples, overflow, failed } = instance.read(Math.min(max, Math.max(fit, 1)));
    return [
      `OK count=${samples.length} overflow=${overflow}${failed ? " fault=hw" : ""}`,
      ...samples.map((s) => `  bits=${s.value.n} value=0x${s.value.hex()} t=${s.t} k=${s.k}`),
    ];
  }
}
