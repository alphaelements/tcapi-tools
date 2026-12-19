/**
 * The push delivery of `subscribe on`: decoding of `! TS <base64>` event
 * blocks (docs/30-usb-protocol.md section 14.2) and the host-side loss
 * detection (section 14.5). Mirrors `sdk/rust/src/stream.rs`.
 *
 * Everything here is pure: the transport feeds it lines and delivers what it
 * returns, and the golden tests replay the transcripts through the same code.
 */

import { SdkError } from "./errors.js";
import {
  timeKindFromCode,
  type EventBlock,
  type InputEvent,
  type StreamLoss,
} from "./types.js";

/** Version of the input-event block this decoder reads (high nibble of the first byte). */
export const BLOCK_VERSION = 1;
/** `flags` bit 0: a PIO FIFO stall lost an unknown number of events. */
export const FLAG_STALL = 0x01;
/** `flags` bit 1: the last block of a subscription. */
export const FLAG_END = 0x02;
/** Size of the fixed head: `head` (1) + `seq` (2) + `count` (2). */
export const HEAD_BYTES = 5;
/** Longest block the device sends (base64 of it is 512 characters). */
export const MAX_BLOCK_BYTES = 384;
/** `change` byte that announces a full snapshot. */
export const CHANGE_SNAPSHOT = 0x80;

const U32_MAX = 0xffffffff;
const U64_MAX = 0xffffffffffffffffn;
const SEQ_MOD = 0x10000;
/**
 * A block this far behind (or less) the expected one is a repeat or an older
 * block; further back it is read as ahead across the wrap (a gap).
 */
const MAX_DUPLICATE_DISTANCE = SEQ_MOD / 2 - 1;

function corrupt(msg: string): SdkError {
  return SdkError.parse(`corrupt ! TS block: ${msg}`);
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Decode standard base64 with padding. Strict: no whitespace, no missing
 * padding, no non-zero trailing bits, no URL-safe alphabet.
 */
export function base64Decode(text: string): Uint8Array {
  if (text.length % 4 !== 0) throw corrupt("base64 length is not a multiple of 4");
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 4) {
    const last = i + 4 === text.length;
    let acc = 0;
    let pad = 0;
    for (let j = 0; j < 4; j++) {
      const ch = text[i + j];
      if (ch === "=") {
        // Padding only ends the text: 1 or 2 characters of the last group.
        if (!last || j < 2) throw corrupt("base64 padding in the middle");
        pad++;
        acc <<= 6;
        continue;
      }
      if (pad > 0) throw corrupt("base64 character after padding");
      const v = BASE64_ALPHABET.indexOf(ch);
      if (v < 0) throw corrupt("base64 character outside the alphabet");
      acc = (acc << 6) | v;
    }
    const bytes = [(acc >> 16) & 0xff, (acc >> 8) & 0xff, acc & 0xff];
    // The bits that padding discards must be zero (canonical form).
    if (pad === 1 && bytes[2] !== 0) throw corrupt("base64 has non-zero trailing bits");
    if (pad === 2 && (bytes[1] !== 0 || bytes[2] !== 0)) {
      throw corrupt("base64 has non-zero trailing bits");
    }
    out.push(...bytes.slice(0, 3 - pad));
  }
  return Uint8Array.from(out);
}

/** A byte cursor over the block. */
class Reader {
  pos = 0;

  constructor(readonly data: Uint8Array) {}

  u8(what: string): number {
    if (this.pos >= this.data.length) throw corrupt(`block ends inside ${what}`);
    return this.data[this.pos++];
  }

  u16(what: string): number {
    const lo = this.u8(what);
    return lo | (this.u8(what) << 8);
  }

  /** LEB128, at most 10 bytes and within 64 bits. */
  leb(what: string): bigint {
    let value = 0n;
    let shift = 0n;
    while (shift < 70n) {
      const b = this.u8(what);
      const bits = BigInt(b & 0x7f);
      if (shift === 63n && bits > 1n) throw corrupt(`${what} does not fit 64 bits`);
      value |= bits << shift;
      if ((b & 0x80) === 0) return value;
      shift += 7n;
    }
    throw corrupt(`${what} is longer than 10 bytes`);
  }

  lebU32(what: string): number {
    const value = this.leb(what);
    if (value > BigInt(U32_MAX)) throw corrupt(`${what} does not fit 32 bits`);
    return Number(value);
  }
}

/**
 * Decode the bytes of one block. Strict: the declared `count` and the byte
 * length must agree exactly, reserved codes are refused.
 *
 * `null` means a block of another version (function-instance samples), which
 * this decoder does not read.
 */
export function decodeBlock(data: Uint8Array): EventBlock | null {
  if (data.length > MAX_BLOCK_BYTES) {
    throw corrupt(`${data.length} bytes exceed the ${MAX_BLOCK_BYTES} byte limit`);
  }
  const r = new Reader(data);
  const head = r.u8("head");
  if (head >> 4 !== BLOCK_VERSION) return null;
  const flags = head & 0x0f;
  if ((flags & ~(FLAG_STALL | FLAG_END)) !== 0) {
    throw corrupt(`reserved flag bits 0x${flags.toString(16)}`);
  }
  const seq = r.u16("seq");
  const count = r.u16("count");
  // Each event takes at least two bytes, so a count the block cannot hold is
  // refused before anything is allocated.
  if (count * 2 > Math.max(data.length - HEAD_BYTES, 0)) {
    throw corrupt(`count ${count} does not fit in ${data.length} bytes`);
  }
  const lostWide = r.leb("lost");
  if (lostWide > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw corrupt("lost does not fit 53 bits");
  }
  let ticks = r.leb("time0");
  const kindCode = r.u8("time_kind0");
  const kind = timeKindFromCode(kindCode);
  if (kind === undefined) throw corrupt(`time_kind0 ${kindCode} is not 0-2`);
  let pins = r.lebU32("pins0");

  const events: InputEvent[] = [];
  for (let i = 0; i < count; i++) {
    ticks += BigInt(r.lebU32("dt"));
    if (ticks > U64_MAX) throw corrupt(`time of event ${i} overflows 64 bits`);
    const change = r.u8("change");
    if (change <= 0x3f) {
      const bit = (1 << (change >> 1)) >>> 0;
      pins = ((change & 1) !== 0 ? pins | bit : pins & ~bit) >>> 0;
    } else if (change === CHANGE_SNAPSHOT) {
      pins = r.lebU32("snapshot");
    } else {
      throw corrupt(`reserved change byte 0x${change.toString(16).padStart(2, "0")}`);
    }
    events.push({ ticks, inputs: pins });
  }
  if (r.pos !== data.length) {
    throw corrupt(`${data.length - r.pos} bytes follow the ${count} events`);
  }
  return {
    seq,
    stall: (flags & FLAG_STALL) !== 0,
    end: (flags & FLAG_END) !== 0,
    lost: Number(lostWide),
    kind,
    events,
  };
}

/**
 * Decode the text after `TS ` of a `! TS` push line (the base64). See
 * `decodeBlock` for `null`.
 */
export function decodeTsPayload(text: string): EventBlock | null {
  return decodeBlock(base64Decode(text.trim()));
}

/**
 * `(seq, END flag)` of a block whose base64 text decodes far enough to read
 * them, even when the rest of the block is damaged.
 */
function peekHead(text: string): { seq: number; end: boolean } | undefined {
  let data: Uint8Array;
  try {
    data = base64Decode(text.trim());
  } catch {
    return undefined;
  }
  if (data.length >= 3 && data[0] >> 4 === BLOCK_VERSION) {
    return { seq: data[1] | (data[2] << 8), end: (data[0] & FLAG_END) !== 0 };
  }
  return undefined;
}

/**
 * Follows the block numbers of one subscription and reports what the host
 * finds missing (SPEC-XFER-LOSS-003: `seq` continuity only, no CRC).
 */
export class StreamMonitor {
  /**
   * The `seq` the next block must carry; `null` until the first block after a
   * (re)sync has been seen. A new monitor expects a new subscription (`seq` 0
   * first).
   */
  expected: number | null = 0;

  /**
   * The device state is unknown (a `subscribe on` / `off` went unconfirmed):
   * accept the next block whatever its number.
   */
  resync(): void {
    this.expected = null;
  }

  /**
   * The device starts a new subscription (`subscribe on` sent, or the `END`
   * block seen): the next block is number 0.
   */
  restart(): void {
    this.expected = 0;
  }

  /**
   * Account for one decoded block; a gap in `seq` is a loss. A `seq` that is
   * not ahead of the expected one (a repeat or an older block: the distance
   * back is less than half the number space) is a duplicate: no loss, and the
   * count does not move.
   */
  observe(block: EventBlock): StreamLoss | null {
    let loss: StreamLoss | null = null;
    if (this.expected !== null) {
      const behind = (this.expected - block.seq + SEQ_MOD) % SEQ_MOD;
      if (behind >= 1 && behind <= MAX_DUPLICATE_DISTANCE) return null;
      if (this.expected !== block.seq) {
        loss = {
          kind: "seq_gap",
          expected: this.expected,
          got: block.seq,
          missing: (block.seq - this.expected + SEQ_MOD) % SEQ_MOD,
        };
      }
    }
    // The END block closes the subscription; the next one starts at 0.
    this.expected = block.end ? 0 : (block.seq + 1) % SEQ_MOD;
    return loss;
  }

  /**
   * Account for a `! TS` line (the text after `! TS `) that did not decode:
   * always a loss. When its `seq` can still be read the count stays in step,
   * so the next good block does not report the same hole again; a damaged END
   * block leaves the next block expected at 0.
   */
  observeCorrupt(text: string, reason: string): StreamLoss {
    const head = peekHead(text);
    this.expected = head === undefined ? null : head.end ? 0 : (head.seq + 1) % SEQ_MOD;
    return { kind: "corrupt", reason };
  }
}
