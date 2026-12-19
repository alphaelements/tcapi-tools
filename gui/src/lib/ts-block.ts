// ============================================================
// ts-block.ts — the `! TS <base64>` event block of subscribe on
//
// Codec of the block layout of the dio protocol (docs/30-usb-protocol.md
// section 14.2, vectors in protocol/golden/xfer-events.txt): the virtual
// device encodes the input events it pushes, and the mock backend decodes
// them again, the way the Rust SDK does for a real device.
//
//   head   u8   version (high nibble, 1) | flags (low nibble: 1 STALL, 2 END)
//   seq    u16  little endian
//   count  u16  little endian
//   lost   LEB128   events the device lost before this block
//   time0  LEB128   time of the reference instant, in ticks (64 bit)
//   kind0  u8       time kind (0 local, 1 global, 2 holdover)
//   pins0  LEB128   input word at the reference instant
//   events: dt LEB128 (ticks since the previous), change u8
//     0x00-0x3f  one pin changed: bit * 2 + new level
//     0x80       full snapshot follows as LEB128
// ============================================================

/// Version nibble of the input event block.
const BLOCK_VERSION = 1;
const FLAG_STALL = 0x01;
const FLAG_END = 0x02;
const CHANGE_SNAPSHOT = 0x80;
/// Bytes of the fixed head: head + seq + count.
const HEAD_BYTES = 5;
/// Longest block the device sends.
const MAX_BLOCK_BYTES = 384;

/// Time kind code of a block (`k=` on the wire).
export type TimeKindCode = 0 | 1 | 2;

export interface TsEvent {
  /// Time in ticks of the block's time base.
  ticks: bigint;
  /// Input word after the change.
  inputs: number;
}

export interface TsBlock {
  seq: number;
  stall: boolean;
  end: boolean;
  /// Events the device counted as lost before this block.
  lost: bigint;
  /// Time base of the block.
  kind: TimeKindCode;
  /// Reference instant: the first event's dt counts from here.
  time0: bigint;
  /// Input word at the reference instant.
  pins0: number;
  events: TsEvent[];
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function corrupt(what: string): Error {
  return new Error(`corrupt ! TS block: ${what}`);
}

export function base64Encode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += B64[b0 >> 2];
    out += B64[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)];
    out += b1 === undefined ? "=" : B64[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)];
    out += b2 === undefined ? "=" : B64[b2 & 63];
  }
  return out;
}

/// Strict standard base64 with padding.
export function base64Decode(text: string): Uint8Array {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    throw corrupt("not base64");
  }
  const pad = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - pad);
  let o = 0;
  for (let i = 0; i < text.length; i += 4) {
    let acc = 0;
    for (let k = 0; k < 4; k++) {
      const c = text[i + k];
      acc = (acc << 6) | (c === "=" ? 0 : B64.indexOf(c));
    }
    for (let k = 0; k < 3; k++) {
      if (o < out.length) out[o++] = (acc >> (16 - 8 * k)) & 0xff;
    }
  }
  return out;
}

function pushLeb(out: number[], value: bigint): void {
  let v = value;
  for (;;) {
    const low = Number(v & 0x7fn);
    v >>= 7n;
    if (v === 0n) {
      out.push(low);
      return;
    }
    out.push(low | 0x80);
  }
}

/// The bytes of a block. A change of exactly one pin takes the short form,
/// anything else (several pins, no change) the full snapshot.
export function encodeTsBlock(block: TsBlock): Uint8Array {
  const out: number[] = [];
  const flags = (block.stall ? FLAG_STALL : 0) | (block.end ? FLAG_END : 0);
  out.push((BLOCK_VERSION << 4) | flags);
  out.push(block.seq & 0xff, (block.seq >> 8) & 0xff);
  out.push(block.events.length & 0xff, (block.events.length >> 8) & 0xff);
  pushLeb(out, block.lost);
  pushLeb(out, block.time0);
  out.push(block.kind);
  pushLeb(out, BigInt(block.pins0 >>> 0));
  let prevTicks = block.time0;
  let prevPins = block.pins0 >>> 0;
  for (const e of block.events) {
    pushLeb(out, e.ticks - prevTicks);
    const diff = (prevPins ^ e.inputs) >>> 0;
    if (diff !== 0 && (diff & (diff - 1)) === 0) {
      const bit = 31 - Math.clz32(diff);
      out.push(bit * 2 + ((e.inputs >>> bit) & 1));
    } else {
      out.push(CHANGE_SNAPSHOT);
      pushLeb(out, BigInt(e.inputs >>> 0));
    }
    prevTicks = e.ticks;
    prevPins = e.inputs >>> 0;
  }
  return Uint8Array.from(out);
}

class Reader {
  pos = 0;
  constructor(readonly bytes: Uint8Array) {}

  u8(what: string): number {
    const b = this.bytes[this.pos];
    if (b === undefined) throw corrupt(`block ends inside ${what}`);
    this.pos += 1;
    return b;
  }

  /// LEB128 within 64 bits.
  leb(what: string): bigint {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const b = this.u8(what);
      const bits = BigInt(b & 0x7f);
      if (shift === 63n && bits > 1n) throw corrupt(`${what} does not fit 64 bits`);
      value |= bits << shift;
      if ((b & 0x80) === 0) return value;
    }
    throw corrupt(`${what} is longer than 10 bytes`);
  }

  leb32(what: string): number {
    const v = this.leb(what);
    if (v > 0xffffffffn) throw corrupt(`${what} does not fit 32 bits`);
    return Number(v);
  }
}

/// Decode the bytes of one block. Strict: the declared count and the byte
/// length must agree, reserved codes are refused.
export function decodeTsBlock(bytes: Uint8Array): TsBlock {
  if (bytes.length > MAX_BLOCK_BYTES) throw corrupt(`${bytes.length} bytes exceed the limit`);
  const r = new Reader(bytes);
  const head = r.u8("head");
  if (head >> 4 !== BLOCK_VERSION) throw corrupt(`version ${head >> 4}`);
  const flags = head & 0x0f;
  if ((flags & ~(FLAG_STALL | FLAG_END)) !== 0) throw corrupt(`reserved flag bits ${flags}`);
  const seq = r.u8("seq") | (r.u8("seq") << 8);
  const count = r.u8("count") | (r.u8("count") << 8);
  if (count * 2 > Math.max(0, bytes.length - HEAD_BYTES)) {
    throw corrupt(`count ${count} does not fit in ${bytes.length} bytes`);
  }
  const lost = r.leb("lost");
  const time0 = r.leb("time0");
  const kind = r.u8("time_kind0");
  if (kind > 2) throw corrupt(`time_kind0 ${kind} is not 0-2`);
  const pins0 = r.leb32("pins0");
  const events: TsEvent[] = [];
  let ticks = time0;
  let pins = pins0;
  for (let i = 0; i < count; i++) {
    ticks += r.leb("dt");
    const change = r.u8("change");
    if (change <= 0x3f) {
      const bit = 1 << (change >> 1);
      pins = (change & 1) === 1 ? (pins | bit) >>> 0 : (pins & ~bit) >>> 0;
    } else if (change === CHANGE_SNAPSHOT) {
      pins = r.leb32("snapshot");
    } else {
      throw corrupt(`reserved change byte 0x${change.toString(16)}`);
    }
    events.push({ ticks, inputs: pins });
  }
  if (r.pos !== bytes.length) throw corrupt(`${bytes.length - r.pos} bytes follow the ${count} events`);
  return {
    seq,
    stall: (flags & FLAG_STALL) !== 0,
    end: (flags & FLAG_END) !== 0,
    lost,
    kind: kind as TimeKindCode,
    time0,
    pins0,
    events,
  };
}

const TS_PREFIX = "! TS ";

/// The `! TS <base64>` push line of a block.
export function encodeTsLine(block: TsBlock): string {
  return TS_PREFIX + base64Encode(encodeTsBlock(block));
}

/// Decode a `! TS <base64>` push line.
export function decodeTsLine(line: string): TsBlock {
  if (!line.startsWith(TS_PREFIX)) throw corrupt(`not a "${TS_PREFIX.trim()}" line: ${line}`);
  return decodeTsBlock(base64Decode(line.slice(TS_PREFIX.length)));
}
