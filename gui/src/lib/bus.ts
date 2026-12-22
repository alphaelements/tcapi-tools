// ============================================================
// bus.ts — what the operation panels of the SPI, I2C and UART instances send
//
// A panel's fields are text. This module turns them into the arguments of the
// backend commands (`spi_cfg`, `spi_xfer`, `i2c_cfg`, `i2c_xfer`, `uart_cfg`,
// `uart_send`: bytes as numbers, blank fields as `null` so the device keeps
// its default) and an answer into the line the panel shows. A value is only
// checked for its shape here (a whole number, whole bytes); its range is the
// device's to judge, and its refusal is shown as it is.
// ============================================================

/// The kinds of instance that have an operation panel.
export type BusKind = "spi" | "i2c" | "uart";

export function busKindOf(kind: string): BusKind | null {
  return kind === "spi" || kind === "i2c" || kind === "uart" ? kind : null;
}

type Parsed<T> = T | { error: string };

// ---------------------------------------------------------------- bytes

/// Bytes typed as pairs of hex digits, with or without separators (space,
/// comma) and `0x` prefixes: `a5 5a`, `0xA5, 0x5a`, `a55a`.
export function parseBytes(text: string): Parsed<{ bytes: number[] }> {
  const bytes: number[] = [];
  for (const token of text.split(/[\s,]+/).filter((t) => t !== "")) {
    const digits = token.replace(/^0x/i, "");
    if (!/^[0-9a-f]+$/i.test(digits)) return { error: `${token} is not hex` };
    if (digits.length % 2 !== 0) return { error: `${token} is not whole bytes: use two hex digits for each byte` };
    for (let i = 0; i < digits.length; i += 2) bytes.push(parseInt(digits.slice(i, i + 2), 16));
  }
  return { bytes };
}

/// Bytes as hex pairs separated by a space.
export function bytesHex(bytes: readonly number[]): string {
  return bytes.map((b) => b.toString(16).padStart(2, "0")).join(" ");
}

/// Bytes as text: what prints is itself, everything else a dot.
export function bytesAscii(bytes: readonly number[]): string {
  return bytes.map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : ".")).join("");
}

// -------------------------------------------------------------- numbers

/// A whole number typed in decimal or as `0x` and hex digits.
function wholeNumber(text: string): number | null {
  const t = text.trim();
  return /^(0x[0-9a-f]+|[0-9]+)$/i.test(t) ? Number(t) : null;
}

/// A blank field is `null`; any other must be a whole number.
function optionalNumber(text: string, name: string): { value: number | null } | { error: string } {
  if (text.trim() === "") return { value: null };
  const value = wholeNumber(text);
  return value === null ? { error: `${name} must be a whole number` } : { value };
}

/// The numbers of `fields` (name, text) or the first that is not one.
function numbers<K extends string>(fields: Record<K, [string, string]>): Parsed<{ values: Record<K, number | null> }> {
  const values = {} as Record<K, number | null>;
  for (const key of Object.keys(fields) as K[]) {
    const got = optionalNumber(fields[key][1], fields[key][0]);
    if ("error" in got) return got;
    values[key] = got.value;
  }
  return { values };
}

const orNull = <T extends string>(text: T | ""): T | null => (text === "" ? null : text);

// ------------------------------------------------------------------ SPI

export interface SpiCfgForm {
  mode: string;
  hz: string;
  bits: string;
  order: "" | "msb" | "lsb";
  csPol: "" | "low" | "high";
  csSetupNs: string;
  csHoldNs: string;
  sample: string;
}

/// The backend's `SpiCfg`.
export interface SpiCfgWire {
  mode: number | null;
  hz: number | null;
  bits: number | null;
  order: "msb" | "lsb" | null;
  cs_pol: "low" | "high" | null;
  cs_setup_ns: number | null;
  cs_hold_ns: number | null;
  sample: number | null;
}

export function spiCfgFrom(form: SpiCfgForm): Parsed<{ cfg: SpiCfgWire }> {
  const got = numbers({
    mode: ["mode", form.mode],
    hz: ["hz", form.hz],
    bits: ["bits", form.bits],
    csSetupNs: ["cs setup", form.csSetupNs],
    csHoldNs: ["cs hold", form.csHoldNs],
    sample: ["sample", form.sample],
  });
  if ("error" in got) return got;
  const v = got.values;
  return {
    cfg: {
      mode: v.mode,
      hz: v.hz,
      bits: v.bits,
      order: orNull(form.order),
      cs_pol: orNull(form.csPol),
      cs_setup_ns: v.csSetupNs,
      cs_hold_ns: v.csHoldNs,
      sample: v.sample,
    },
  };
}

export interface SpiXferForm {
  cs: string;
  tx: string;
  rx: string;
}

/// The backend's `spi_xfer` arguments (besides the instance id).
export interface SpiXferWire {
  cs: number | null;
  tx: number[];
  rx: number | null;
}

export function spiXferFrom(form: SpiXferForm): Parsed<SpiXferWire> {
  const got = numbers({ cs: ["chip select", form.cs], rx: ["rx", form.rx] });
  if ("error" in got) return got;
  const tx = parseBytes(form.tx);
  if ("error" in tx) return tx;
  if (tx.bytes.length === 0 && got.values.rx === null) {
    return { error: "give bytes to send (tx), bytes to read (rx), or both" };
  }
  return { cs: got.values.cs, tx: tx.bytes, rx: got.values.rx };
}

// ------------------------------------------------------------------ I2C

export interface I2cCfgForm {
  hz: string;
  pullup: "" | "on" | "off";
  stretchMs: string;
}

/// The backend's `I2cCfg`.
export interface I2cCfgWire {
  hz: number | null;
  pullup: boolean | null;
  stretch_ms: number | null;
}

export function i2cCfgFrom(form: I2cCfgForm): Parsed<{ cfg: I2cCfgWire }> {
  const got = numbers({ hz: ["hz", form.hz], stretchMs: ["stretch", form.stretchMs] });
  if ("error" in got) return got;
  return {
    cfg: {
      hz: got.values.hz,
      pullup: form.pullup === "" ? null : form.pullup === "on",
      stretch_ms: got.values.stretchMs,
    },
  };
}

export type I2cOp = "read" | "write" | "write_read";

export interface I2cXferForm {
  op: I2cOp;
  addr: string;
  tx: string;
  rx: string;
  unstick: boolean;
}

/// The backend's `i2c_xfer` arguments (besides the instance id).
export interface I2cXferWire {
  op: I2cOp;
  addr: number;
  tx: number[];
  rx: number | null;
  unstick: boolean;
}

/// The 7-bit addresses a target may have (the reserved ones at both ends are not), when
/// `i2c caps` has not been read.
export const I2C_ADDR_RANGE = { min: 0x08, max: 0x77 } as const;

const hex2 = (n: number): string => `0x${n.toString(16).padStart(2, "0")}`;

/// `range` is `addr_min` and `addr_max` of `i2c caps`: an address outside it is told here and
/// never sent.
export function i2cXferFrom(form: I2cXferForm, range: { min: number; max: number } = I2C_ADDR_RANGE): Parsed<I2cXferWire> {
  const addr = wholeNumber(form.addr);
  if (addr === null) return { error: "address must be a whole number" };
  if (addr < range.min || addr > range.max) {
    return { error: `address ${hex2(addr)} is outside ${hex2(range.min)} to ${hex2(range.max)}` };
  }
  const writes = form.op !== "read";
  const reads = form.op !== "write";
  let tx: number[] = [];
  if (writes) {
    const got = parseBytes(form.tx);
    if ("error" in got) return got;
    if (got.bytes.length === 0) return { error: "give bytes to write (tx)" };
    tx = got.bytes;
  }
  let rx: number | null = null;
  if (reads) {
    const got = optionalNumber(form.rx, "rx");
    if ("error" in got) return got;
    if (got.value === null) return { error: "give the number of bytes to read (rx)" };
    rx = got.value;
  }
  return { op: form.op, addr, tx, rx, unstick: form.unstick };
}

// ----------------------------------------------------------------- UART

export interface UartCfgForm {
  baud: string;
  format: string;
}

/// The backend's `UartCfg`.
export interface UartCfgWire {
  baud: number | null;
  format: string | null;
}

export function uartCfgFrom(form: UartCfgForm): Parsed<{ cfg: UartCfgWire }> {
  const got = numbers({ baud: ["baud", form.baud] });
  if ("error" in got) return got;
  const format = form.format.trim();
  return { cfg: { baud: got.values.baud, format: format === "" ? null : format } };
}

export interface UartSendForm {
  mode: "hex" | "text";
  data: string;
}

export function uartSendFrom(form: UartSendForm): Parsed<{ tx: number[] }> {
  const tx = form.mode === "hex" ? parseBytes(form.data) : { bytes: [...new TextEncoder().encode(form.data)] };
  if ("error" in tx) return tx;
  if (tx.bytes.length === 0) return { error: "give bytes to send" };
  return { tx: tx.bytes };
}

// -------------------------------------------------------------- answers

/// The backend's `XferResult`.
export interface WireXferResult {
  wrote: number | null;
  len: number;
  data: number[];
  unstuck: boolean;
}

/// A transfer's answer as the panel's log shows it.
export function xferText(result: WireXferResult): string {
  const parts = [] as string[];
  if (result.wrote !== null) parts.push(`wrote=${result.wrote}`);
  parts.push(`len=${result.len}`);
  if (result.data.length > 0) parts.push(`data=${bytesHex(result.data)}`);
  const line = parts.join(" ");
  return result.unstuck ? `${line} (the bus was freed first)` : line;
}

// --------------------------------------------------------------- limits

/// The limits of the SPI controller (`spi caps`) the panel states.
export interface SpiLimits {
  freq_hz_min: number;
  freq_hz_max: number;
  mode_max: number;
  bits_min: number;
  bits_max: number;
  cs_max: number;
  cs_delay_max_ns: number;
  xfer_max: number;
}

/// The limits of the I2C controller (`i2c caps`) the panel states.
export interface I2cLimits {
  freq_hz_min: number;
  freq_hz_max: number;
  addr_min: number;
  addr_max: number;
  write_max: number;
  read_max: number;
  stretch_ms_min: number;
  stretch_ms_max: number;
}

/// The limits of the UART (`uart caps`) the panel states.
export interface UartLimits {
  baud_min: number;
  baud_max: number;
  baud_default: number;
  format: string;
  send_max: number;
  rx_ring: number;
}

export const spiLimitsText = (c: SpiLimits): string =>
  `clock ${c.freq_hz_min} to ${c.freq_hz_max} Hz, mode 0 to ${c.mode_max}, word ${c.bits_min} to ${c.bits_max} bits, ` +
  `up to ${c.cs_max} chip selects, CS time up to ${c.cs_delay_max_ns} ns, frame up to ${c.xfer_max} bytes`;

export const i2cLimitsText = (c: I2cLimits): string =>
  `clock ${c.freq_hz_min} to ${c.freq_hz_max} Hz, address ${hex2(c.addr_min)} to ${hex2(c.addr_max)}, ` +
  `write up to ${c.write_max} bytes, read up to ${c.read_max} bytes, stretch limit ${c.stretch_ms_min} to ${c.stretch_ms_max} ms`;

export const uartLimitsText = (c: UartLimits): string =>
  `baud ${c.baud_min} to ${c.baud_max} (default ${c.baud_default}), format ${c.format}, ` +
  `send up to ${c.send_max} bytes, receive ring ${c.rx_ring} bytes`;
