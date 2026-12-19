/**
 * The `key=value` fields of one response or event, checked against the key
 * set the protocol documents for it. Mirrors `Fields` of
 * `sdk/rust/src/protocol.rs`.
 */

import { SdkError } from "./errors.js";

export const U8_MAX = 0xff;
export const U16_MAX = 0xffff;
export const U32_MAX = 0xffffffff;
export const U64_MAX = 0xffffffffffffffffn;

export class Fields {
  private readonly pairs = new Map<string, string>();

  /**
   * Split `data` into `key=value` tokens. Every key in `keys` must be present
   * exactly once; the keys in `optional` may also appear (at most once, read
   * them with `opt`); no other key may appear (order is free).
   */
  constructor(
    private readonly ctx: string,
    private readonly data: string,
    keys: readonly string[],
    optional: readonly string[] = [],
  ) {
    for (const token of data.split(/\s+/).filter((t) => t.length > 0)) {
      const idx = token.indexOf("=");
      if (idx < 0) throw this.error(`token without '=' (${token})`);
      const key = token.slice(0, idx);
      if (!keys.includes(key) && !optional.includes(key)) {
        throw this.error(`unexpected key ${key}=`);
      }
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

  /** The value of an optional key, `undefined` when it is absent. */
  opt(key: string): string | undefined {
    return this.pairs.get(key);
  }

  /** Plain decimal integer in `0..=max`. */
  dec(key: string, max: number = Number.MAX_SAFE_INTEGER): number {
    return this.decOf(key, this.raw(key), max);
  }

  /** Plain decimal integer in `0..=max` read from the value `raw` of `key`. */
  decOf(key: string, raw: string, max: number = Number.MAX_SAFE_INTEGER): number {
    if (!/^\d+$/.test(raw)) throw this.invalid(key);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value > max) throw this.invalid(key);
    return value;
  }

  /** Plain decimal integer in `0..=u64::MAX`, exact. */
  u64(key: string): bigint {
    return this.u64Of(key, this.raw(key));
  }

  u64Of(key: string, raw: string): bigint {
    if (!/^\d+$/.test(raw)) throw this.invalid(key);
    const value = BigInt(raw);
    if (value > U64_MAX) throw this.invalid(key);
    return value;
  }

  /** Signed decimal integer (`-8`, `+3`, `5`) within `min..=max`. */
  signed(key: string, min: number, max: number): number {
    const raw = this.raw(key);
    if (!/^[+-]?\d+$/.test(raw)) throw this.invalid(key);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw this.invalid(key);
    return value;
  }

  /**
   * A decimal number with an optional fraction (`1500`, `1500.0`,
   * `-38461.54`); no exponent, no `inf`, no `nan`.
   */
  number(key: string): number {
    return this.numberOf(key, this.raw(key));
  }

  numberOf(key: string, raw: string): number {
    if (!/^[+-]?\d+(\.\d+)?$/.test(raw)) throw this.invalid(key);
    return Number(raw);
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

  /** `true` or `false`. */
  boolean(key: string): boolean {
    switch (this.raw(key)) {
      case "true":
        return true;
      case "false":
        return false;
      default:
        throw this.invalid(key);
    }
  }

  /** Hex digits, an even number of them (`data=aabbcc`), as bytes. */
  hexBytes(key: string): Uint8Array {
    const raw = this.raw(key);
    if (raw.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(raw)) throw this.invalid(key);
    return Uint8Array.from(raw.match(/../g) ?? [], (h) => Number.parseInt(h, 16));
  }
}

/**
 * `count=N` of the header of a counted response, which may carry other keys
 * (`next=`, `overflow=`). A header without it, or with a value that is not a
 * number, is a parse error.
 */
export function requireCount(header: string): number {
  const part = header.split(/\s+/).find((p) => p.startsWith("count="));
  if (part === undefined) throw SdkError.parse(`missing count= field: ${header}`);
  const value = part.slice("count=".length);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw SdkError.parse(`invalid count= value: ${header}`);
  }
  return Number(value);
}

/**
 * A decimal number for a command line. `String(number)` can use an exponent
 * (`1e-7`, `1e+21`) the device's decimal parser does not read, so the digits
 * are written out.
 */
export function decimalText(what: string, value: number): string {
  if (!Number.isFinite(value)) {
    throw SdkError.invalidArgument(`${what} must be a finite number`);
  }
  const text = String(value);
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
  if (m === null) return text;
  const [, sign, lead, frac = "", expText] = m;
  const exp = Number(expText);
  const digits = lead + frac;
  const point = 1 + exp;
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}
