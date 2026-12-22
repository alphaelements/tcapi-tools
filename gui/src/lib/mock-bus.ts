// ============================================================
// mock-bus.ts — the SPI, I2C and UART function instances of the mock device
//
// A model of `spi caps|cfg|xfer`, `i2c caps|cfg|read|write|write_read|scan`
// and `uart caps|cfg|send|rx` with the events `! UART_RX` and
// `! UART_TX_DONE` (docs/30-usb-protocol.md sections 13.4 to 13.5 of the
// firmware, protocol/golden/spi.txt, i2c.txt, uart.txt). The arithmetic the
// firmware's controllers give a configuration (the divider, the answer's
// half period, setup and hold times, the UART's actual baud rate and its
// error) is ported as it is, so `cfg` answers what the programs make of it.
//
// The wires carry what a bench needs: an SPI target that loops MOSI back to
// MISO, I2C register devices the harness hangs on the bus (`addI2cTarget`,
// none by default: every address NAKs, a scan finds nothing), and a UART peer
// that sends what the harness tells it to (`uartReceive`). The golden
// directives that inject faults into those parts (`~ spi_target`,
// `~ i2c_target`, `~ i2c_fault`, `~ uart_peer`) are not modelled, and neither
// are the on-board sequences and bursts (`bus seq`, `bus burst`).
// ============================================================

import { SYS_HZ } from "./mock-shift";

/// An error answered as `ERR <code> [data]`.
export class BusFault extends Error {
  constructor(
    readonly code: "BAD_PARAM" | "TOO_LONG" | "NOT_RUNNING" | "FAILSAFE" | "OUT_OF_RANGE" | "BUSY" | "NAK" | "UNKNOWN_CMD",
    readonly data: string = "",
  ) {
    super(code);
  }
}

const badParam = (): BusFault => new BusFault("BAD_PARAM");
const badInstance = (id: string): BusFault => new BusFault("BAD_PARAM", `fn=${id}`);

/// An instance of the map as the bus commands need it: its kind and the items
/// of its section (`sck=GP2;cs=GP5,GP6`).
export interface BusInstance {
  id: string;
  kind: string;
  spec: string;
}

export interface BusEnv {
  instance(id: string): BusInstance | undefined;
  /// The failsafe latch is set.
  failsafe: boolean;
  /// Virtual time, in nanoseconds.
  nowNs: number;
}

/// The pins of `signal` in the items of an instance (`cs=GP5,GP6` gives [5, 6]).
export function signalPins(spec: string, signal: string): number[] {
  for (const item of spec.split(";")) {
    const eq = item.indexOf("=");
    if (eq <= 0 || item.slice(0, eq) !== signal) continue;
    return item
      .slice(eq + 1)
      .split(",")
      .map((tok) => /^GP(\d+)$/i.exec(tok))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => Number(m[1]));
  }
  return [];
}

// ------------------------------------------------------------------ parsing

/// A number of a request: decimal digits or `0x` and hex digits.
function parseNumber(text: string): number | null {
  return /^(0x[0-9a-f]+|[0-9]+)$/i.test(text) ? Number(text) : null;
}

/// `key=value` words with only the `allowed` keys, each at most once.
function keyValues(args: readonly string[], allowed: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const arg of args) {
    const eq = arg.indexOf("=");
    if (eq <= 0) throw badParam();
    const key = arg.slice(0, eq).toLowerCase();
    if (!allowed.includes(key) || out.has(key)) throw badParam();
    out.set(key, arg.slice(eq + 1));
  }
  return out;
}

/// An integer key of a request within `[min, max]`, or `undefined` when the key is absent.
function ranged(kv: Map<string, string>, key: string, min: number, max: number): number | undefined {
  const text = kv.get(key);
  if (text === undefined) return undefined;
  const n = parseNumber(text);
  if (n === null || n < min || n > max) throw badParam();
  return n;
}

/// Whole bytes of a hex string (at least one).
function parseHex(text: string): number[] {
  if (text.length === 0 || text.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(text)) throw badParam();
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i += 2) bytes.push(parseInt(text.slice(i, i + 2), 16));
  return bytes;
}

function toHex(bytes: readonly number[]): string {
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join("");
}

const ceilDiv = (a: number, b: number): number => Math.floor((a + b - 1) / b);

// ---------------------------------------------------------------------- SPI

const SPI_CAPS =
  "OK freq_hz_min=1000 freq_hz_max=18750000 mode_max=3 bits_min=1 bits_max=32 cs_max=4 " +
  "cs_delay_max_ns=1000000 xfer_max=256 sample_max=1";
const SPI_FREQ_MIN = 1000;
const SPI_FREQ_MAX = 18_750_000;
const SPI_CS_DELAY_MAX_NS = 1_000_000;
const SPI_XFER_MAX = 256;
const SPI_LEN_MAX = 65_535;

interface SpiState {
  bits: number;
}

// ---------------------------------------------------------------------- I2C

const I2C_CAPS =
  "OK freq_hz_min=10000 freq_hz_max=1000000 addr_min=8 addr_max=119 write_max=128 read_max=128 " +
  "stretch_ms_min=1 stretch_ms_max=100 stretch_ms_default=25 unstick_clocks=9 pullup=1";
const I2C_FREQ_MIN = 10_000;
const I2C_FREQ_MAX = 1_000_000;
const I2C_ADDR_MIN = 8;
const I2C_ADDR_MAX = 119;
const I2C_XFER_MAX = 128;
const I2C_STRETCH_DEFAULT_MS = 25;
const I2C_FREQ_DEFAULT = 100_000;
/// SCL is `SYS_HZ * 256 / (32 * divider)` for a divider in 1/256 steps: `divider * 256` of these.
const I2C_DIVIDER_NUMERATOR = (SYS_HZ * 256) / 32;

/// A register device on the I2C bus: the first data byte of a write is the register pointer,
/// later bytes are stored at it, a read returns the register at the pointer; both count up.
interface I2cTarget {
  regs: number[];
  pointer: number;
}

// --------------------------------------------------------------------- UART

const UART_CAPS =
  "OK baud_min=300 baud_max=1000000 baud_default=115200 format=8n1 send_max=256 rx_event_max=32 rx_ring=256";
const UART_BAUD_MIN = 300;
const UART_BAUD_MAX = 1_000_000;
const UART_BAUD_DEFAULT = 115_200;
const UART_SEND_MAX = 256;
const UART_RX_EVENT_MAX = 32;
const UART_RX_RING = 256;
/// The baud rate is `SYS_HZ * 256 / (8 * divider)` for a divider in 1/256 steps.
const UART_DIVIDER_NUMERATOR = (SYS_HZ * 256) / 8;
/// Bits of one 8N1 frame.
const UART_FRAME_BITS = 10;

interface UartState {
  /// The baud rate the divider really gives (not rounded).
  baud: number;
  /// Time the last queued byte is out, `null` when nothing is going out.
  txDoneNs: number | null;
  rxOn: boolean;
  /// Bytes received and not yet pushed.
  rx: number[];
  /// Bytes the ring overwrote since the last push.
  lost: number;
  /// Frames with a low stop bit since the last push.
  framing: number;
  /// Every byte sent, for the harness.
  sent: number[];
}

export class BusWorld {
  private spi = new Map<string, SpiState>();
  /// The I2C instances that have been configured (the answers do not depend on what they were given).
  private i2c = new Set<string>();
  private uart = new Map<string, UartState>();
  private targets = new Map<number, I2cTarget>();

  // ------------------------------------------------------------- harness

  /// Hangs a register device on the I2C bus, with `regs` stored from register 0.
  addI2cTarget(addr: number, regs: readonly number[] = []): void {
    if (!Number.isInteger(addr) || addr < I2C_ADDR_MIN || addr > I2C_ADDR_MAX) {
      throw new RangeError(`I2C address ${addr} is outside ${I2C_ADDR_MIN}..${I2C_ADDR_MAX}`);
    }
    const store = new Array<number>(256).fill(0);
    regs.forEach((value, i) => {
      store[i & 0xff] = value & 0xff;
    });
    this.targets.set(addr, { regs: store, pointer: 0 });
  }

  removeI2cTarget(addr: number): void {
    this.targets.delete(addr);
  }

  /// The register `reg` of the target at `addr`, to check what a write stored.
  i2cRegister(addr: number, reg: number): number | undefined {
    return this.targets.get(addr)?.regs[reg & 0xff];
  }

  /// A peer sends `data` (and `bad` frames with a low stop bit) to the RX pin of the UART
  /// instance `id`. A UART whose receive push is off does not keep them.
  uartReceive(id: string, data: readonly number[], bad = 0): void {
    const uart = this.uart.get(id);
    if (uart === undefined || !uart.rxOn) return;
    uart.rx.push(...data);
    uart.framing += bad;
    if (uart.rx.length > UART_RX_RING) {
      const over = uart.rx.length - UART_RX_RING;
      uart.rx.splice(0, over);
      uart.lost += over;
    }
  }

  /// The bytes the UART instance `id` has sent so far.
  uartSent(id: string): number[] {
    return [...(this.uart.get(id)?.sent ?? [])];
  }

  // ----------------------------------------------------- device lifecycle

  /// The outputs reset and the failsafe: the buses fall silent and must be configured again.
  safeState(): void {
    this.spi.clear();
    this.i2c.clear();
    this.uart.clear();
  }

  /// A new map: an instance that is gone or changed gives its bus back; one that is unchanged
  /// keeps its configuration.
  retain(unchanged: ReadonlySet<string>): void {
    for (const map of [this.spi, this.uart]) {
      for (const id of [...map.keys()]) if (!unchanged.has(id)) map.delete(id);
    }
    for (const id of [...this.i2c]) if (!unchanged.has(id)) this.i2c.delete(id);
  }

  /// Power-up: no bus is configured. The parts on the wires stay.
  powerCycle(): void {
    this.spi.clear();
    this.i2c.clear();
    this.uart.clear();
  }

  /// The pushed lines due at `nowNs`: the end of a `uart send` and the received bytes.
  poll(nowNs: number): string[] {
    const lines: string[] = [];
    for (const [id, uart] of this.uart) {
      if (uart.txDoneNs !== null && uart.txDoneNs <= nowNs) {
        uart.txDoneNs = null;
        lines.push(`! UART_TX_DONE fn=${id}`);
      }
      if (uart.rxOn && (uart.rx.length > 0 || uart.framing > 0)) lines.push(...this.takeRx(id, uart));
    }
    return lines;
  }

  private takeRx(id: string, uart: UartState): string[] {
    const lines: string[] = [];
    do {
      const chunk = uart.rx.splice(0, UART_RX_EVENT_MAX);
      const data = chunk.length > 0 ? ` data=${toHex(chunk)}` : "";
      const err = uart.framing > 0 ? " err=FRAMING" : "";
      lines.push(`! UART_RX fn=${id} len=${chunk.length}${data} lost=${uart.lost} framing=${uart.framing}${err}`);
      uart.lost = 0;
      uart.framing = 0;
    } while (uart.rx.length > 0);
    return lines;
  }

  // ------------------------------------------------------------- commands

  /// `spi|i2c|uart <sub> ...`: the answer lines. Throws a `BusFault` for `ERR <code>`.
  command(verb: "spi" | "i2c" | "uart", args: readonly string[], env: BusEnv): string[] {
    const sub = (args[0] ?? "").toLowerCase();
    const rest = args.slice(1);
    if (sub === "caps") {
      if (rest.length > 0) throw badParam();
      return [verb === "spi" ? SPI_CAPS : verb === "i2c" ? I2C_CAPS : UART_CAPS];
    }
    switch (verb) {
      case "spi":
        return this.spiCommand(sub, rest, env);
      case "i2c":
        return this.i2cCommand(sub, rest, env);
      default:
        return this.uartCommand(sub, rest, env);
    }
  }

  /// The instance a command names: the first word, an instance of `kind`.
  private instanceOf(rest: readonly string[], kind: string, env: BusEnv): { instance: BusInstance; args: string[] } {
    const id = rest[0];
    if (id === undefined || id.includes("=")) throw badParam();
    const instance = env.instance(id);
    if (instance === undefined || instance.kind !== kind) throw badInstance(id);
    return { instance, args: rest.slice(1) };
  }

  private requireRunning(configured: boolean, env: BusEnv): void {
    if (env.failsafe) throw new BusFault("FAILSAFE");
    if (!configured) throw new BusFault("NOT_RUNNING");
  }

  // ---- SPI

  private spiCommand(sub: string, rest: readonly string[], env: BusEnv): string[] {
    if (sub !== "cfg" && sub !== "xfer") throw new BusFault("UNKNOWN_CMD");
    const { instance, args } = this.instanceOf(rest, "spi", env);
    return sub === "cfg" ? this.spiCfg(instance, args, env) : this.spiXfer(instance, args, env);
  }

  private spiCfg(instance: BusInstance, args: string[], env: BusEnv): string[] {
    const kv = keyValues(args, ["mode", "hz", "bits", "order", "cs_pol", "cs_setup_ns", "cs_hold_ns", "sample"]);
    const mode = ranged(kv, "mode", 0, 3) ?? 0;
    const hz = ranged(kv, "hz", SPI_FREQ_MIN, SPI_FREQ_MAX) ?? 1_000_000;
    const bits = ranged(kv, "bits", 1, 32) ?? 8;
    ranged(kv, "sample", 0, 1);
    const setupRequest = ranged(kv, "cs_setup_ns", 0, SPI_CS_DELAY_MAX_NS) ?? 0;
    const holdRequest = ranged(kv, "cs_hold_ns", 0, SPI_CS_DELAY_MAX_NS) ?? 0;
    for (const [key, words] of [["order", ["msb", "lsb"]], ["cs_pol", ["low", "high"]]] as const) {
      const value = kv.get(key);
      if (value !== undefined && !words.includes(value as never)) throw badParam();
    }
    if (env.failsafe) throw new BusFault("FAILSAFE");
    // SCK is SYS_HZ / (4 n): the request is rounded down to the nearest rate.
    const n = ceilDiv(SYS_HZ / 4, hz);
    const half = 2 * n;
    const ns = (cycles: number) => ceilDiv(cycles * 1000, SYS_HZ / 1_000_000);
    const oddMode = mode === 1 || mode === 3;
    const setup = Math.max(ns(oddMode ? 2 * half : 3 * half), setupRequest);
    const hold = Math.max(ns(oddMode ? 1.5 * half : half), holdRequest);
    this.spi.set(instance.id, { bits });
    return [`OK hz=${Math.floor(SYS_HZ / (4 * n))} half_period_ns=${ns(half)} cs_setup_ns=${setup} cs_hold_ns=${hold}`];
  }

  private spiXfer(instance: BusInstance, args: string[], env: BusEnv): string[] {
    const kv = keyValues(args, ["cs", "tx", "rx"]);
    const cs = ranged(kv, "cs", 0, 255);
    const tx = kv.has("tx") ? parseHex(kv.get("tx") as string) : [];
    const rx = ranged(kv, "rx", 1, SPI_LEN_MAX) ?? 0;
    if (tx.length === 0 && rx === 0) throw badParam();
    if (cs !== undefined && cs >= signalPins(instance.spec, "cs").length) throw badParam();
    const state = this.spi.get(instance.id);
    // A word of n bits travels in ceil(n / 8) bytes, big endian, right-aligned.
    const wordBytes = ceilDiv(state?.bits ?? 8, 8);
    const bits = state?.bits ?? 8;
    if (tx.length % wordBytes !== 0 || rx % wordBytes !== 0) throw badParam();
    for (let i = 0; i < tx.length; i += wordBytes) {
      const word = tx.slice(i, i + wordBytes).reduce((acc, b) => acc * 256 + b, 0);
      if (word >= 2 ** bits) throw badParam();
    }
    const length = Math.max(tx.length, rx);
    if (length > SPI_XFER_MAX) throw new BusFault("TOO_LONG");
    this.requireRunning(state !== undefined, env);
    // MOSI carries the tx words and then zeros; the target loops it back to MISO.
    const frame = [...tx, ...new Array<number>(length - tx.length).fill(0)];
    const data = frame.slice(0, rx);
    return [data.length === 0 ? "OK len=0" : `OK len=${data.length} data=${toHex(data)}`];
  }

  // ---- I2C

  private i2cCommand(sub: string, rest: readonly string[], env: BusEnv): string[] {
    if (!["cfg", "read", "write", "write_read", "scan"].includes(sub)) throw new BusFault("UNKNOWN_CMD");
    const { instance, args } = this.instanceOf(rest, "i2c", env);
    switch (sub) {
      case "cfg":
        return this.i2cCfg(instance, args, env);
      case "scan":
        return this.i2cScan(instance, args, env);
      default:
        return this.i2cTransfer(instance, sub, args, env);
    }
  }

  private i2cCfg(instance: BusInstance, args: string[], env: BusEnv): string[] {
    const kv = keyValues(args, ["hz", "pullup", "stretch_ms"]);
    const hz = ranged(kv, "hz", I2C_FREQ_MIN, I2C_FREQ_MAX) ?? I2C_FREQ_DEFAULT;
    const stretch = ranged(kv, "stretch_ms", 1, 100) ?? I2C_STRETCH_DEFAULT_MS;
    const pullup = kv.get("pullup") ?? "on";
    if (pullup !== "on" && pullup !== "off") throw badParam();
    if (env.failsafe) throw new BusFault("FAILSAFE");
    // The divider is in 1/256 steps: the nearest rate at or below the request.
    const divider = ceilDiv(I2C_DIVIDER_NUMERATOR, hz);
    const half = ceilDiv(divider * 5, 12);
    const quarter = ceilDiv(divider * 5, 24);
    this.i2c.add(instance.id);
    return [
      `OK hz=${Math.floor(I2C_DIVIDER_NUMERATOR / divider)} scl_low_ns=${half} scl_high_ns=${half} ` +
        `setup_ns=${quarter} hold_ns=${quarter} pullup=${pullup} stretch_ms=${stretch}`,
    ];
  }

  private i2cScan(instance: BusInstance, args: string[], env: BusEnv): string[] {
    const kv = keyValues(args, ["unstick"]);
    this.unstick(kv);
    this.requireRunning(this.i2c.has(instance.id), env);
    const found = [...this.targets.keys()].sort((a, b) => a - b);
    return [
      found.length === 0
        ? "OK count=0"
        : `OK count=${found.length} addrs=${found.map((a) => a.toString(16).padStart(2, "0")).join(",")}`,
    ];
  }

  private unstick(kv: Map<string, string>): void {
    const value = kv.get("unstick");
    if (value !== undefined && value !== "0" && value !== "1") throw badParam();
  }

  private i2cTransfer(instance: BusInstance, sub: string, args: string[], env: BusEnv): string[] {
    const kv = keyValues(args, ["addr", "tx", "rx", "unstick"]);
    const writes = sub !== "read";
    const reads = sub !== "write";
    if (kv.has("tx") !== writes || kv.has("rx") !== reads || !kv.has("addr")) throw badParam();
    const addr = ranged(kv, "addr", I2C_ADDR_MIN, I2C_ADDR_MAX) as number;
    const tx = writes ? parseHex(kv.get("tx") as string) : [];
    const rx = reads ? (ranged(kv, "rx", 1, 65_535) as number) : 0;
    this.unstick(kv);
    if (tx.length > I2C_XFER_MAX || rx > I2C_XFER_MAX) throw new BusFault("TOO_LONG");
    this.requireRunning(this.i2c.has(instance.id), env);
    const target = this.targets.get(addr);
    if (target === undefined) throw new BusFault("NAK", writes ? "at=addr" : "at=addr_r");
    if (writes) {
      target.pointer = tx[0] & 0xff;
      for (const byte of tx.slice(1)) {
        target.regs[target.pointer] = byte;
        target.pointer = (target.pointer + 1) & 0xff;
      }
    }
    const data: number[] = [];
    for (let i = 0; i < rx; i++) {
      data.push(target.regs[target.pointer]);
      target.pointer = (target.pointer + 1) & 0xff;
    }
    const head = `OK wrote=${tx.length} len=${data.length}`;
    return [data.length === 0 ? head : `${head} data=${toHex(data)}`];
  }

  // ---- UART

  private uartCommand(sub: string, rest: readonly string[], env: BusEnv): string[] {
    if (!["cfg", "send", "rx"].includes(sub)) throw new BusFault("UNKNOWN_CMD");
    const { instance, args } = this.instanceOf(rest, "uart", env);
    switch (sub) {
      case "cfg":
        return this.uartCfg(instance, args, env);
      case "send":
        return this.uartSend(instance, args, env);
      default:
        return this.uartRx(instance, args, env);
    }
  }

  private uartCfg(instance: BusInstance, args: string[], env: BusEnv): string[] {
    const kv = keyValues(args, ["baud", "format"]);
    let baud = UART_BAUD_DEFAULT;
    const text = kv.get("baud");
    if (text !== undefined) {
      const n = parseNumber(text);
      if (n === null) throw badParam();
      if (n < UART_BAUD_MIN || n > UART_BAUD_MAX) throw new BusFault("OUT_OF_RANGE");
      baud = n;
    }
    const format = kv.get("format");
    if (format !== undefined) {
      if (!/^[5-9][neo][12]$/i.test(format)) throw badParam();
      if (format.toLowerCase() !== "8n1") throw new BusFault("OUT_OF_RANGE");
    }
    if (env.failsafe) throw new BusFault("FAILSAFE");
    const previous = this.uart.get(instance.id);
    if (previous?.txDoneNs != null) throw new BusFault("BUSY");
    // The divider closest to the request, in 1/256 steps.
    const real = UART_DIVIDER_NUMERATOR / Math.round(UART_DIVIDER_NUMERATOR / baud);
    const errorPpm = Math.round(((real - baud) / baud) * 1e6);
    this.uart.set(instance.id, {
      baud: real,
      txDoneNs: null,
      rxOn: false,
      rx: [],
      lost: 0,
      framing: 0,
      sent: previous?.sent ?? [],
    });
    const tx = signalPins(instance.spec, "tx").length > 0 ? 1 : 0;
    const rx = signalPins(instance.spec, "rx").length > 0 ? 1 : 0;
    return [`OK baud=${Math.floor(real)} error_ppm=${errorPpm} format=8n1 tx=${tx} rx=${rx}`];
  }

  private uartSend(instance: BusInstance, args: string[], env: BusEnv): string[] {
    const kv = keyValues(args, ["tx"]);
    if (!kv.has("tx")) throw badParam();
    const tx = parseHex(kv.get("tx") as string);
    if (signalPins(instance.spec, "tx").length === 0) throw badParam();
    if (tx.length > UART_SEND_MAX) throw new BusFault("TOO_LONG");
    const uart = this.uart.get(instance.id);
    this.requireRunning(uart !== undefined, env);
    const state = uart as UartState;
    const start = Math.max(env.nowNs, state.txDoneNs ?? env.nowNs);
    state.txDoneNs = start + Math.round((tx.length * UART_FRAME_BITS * 1e9) / state.baud);
    state.sent.push(...tx);
    return [`OK queued=${tx.length}`];
  }

  private uartRx(instance: BusInstance, args: string[], env: BusEnv): string[] {
    if (args.length !== 1) throw badParam();
    const word = args[0].toLowerCase();
    if (word !== "on" && word !== "off") throw badParam();
    if (signalPins(instance.spec, "rx").length === 0) throw badParam();
    const uart = this.uart.get(instance.id);
    this.requireRunning(uart !== undefined, env);
    const state = uart as UartState;
    state.rxOn = word === "on";
    if (!state.rxOn) {
      state.rx = [];
      state.lost = 0;
      state.framing = 0;
    }
    return [`OK rx=${word}`];
  }
}
