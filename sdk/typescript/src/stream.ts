/**
 * The push delivery of `subscribe on`: decoding of `! TS <base64>` event
 * blocks (docs/30-usb-protocol.md section 14.2) and the host-side loss
 * detection (section 14.5). Mirrors `sdk/rust/src/stream.rs`.
 *
 * Everything here is pure: the transport feeds it lines and delivers what it
 * returns, and the golden tests replay the transcripts through the same code.
 */

import { SdkError } from "./errors.js";
import { Fields } from "./fields.js";
import type { ShiftBlock, ShiftBlockSample } from "./instance.js";
import {
  timeKindFromCode,
  type BlockStream,
  type EventBlock,
  type InputEvent,
  type StreamLoss,
} from "./types.js";

/** Version of the input-event block this decoder reads (high nibble of the first byte). */
export const BLOCK_VERSION = 1;
/** Version of the shift block (periodic samples of a shift register instance, docs/30-usb-protocol.md section 14.12). */
export const SHIFT_BLOCK_VERSION = 2;
/** Longest instance id of a shift block. */
const SHIFT_ID_MAX = 12;
/** Widest sample of a shift block, in bits. */
const SHIFT_BITS_MAX = 512;
/** Most samples one shift block carries. */
const SHIFT_SAMPLES_MAX = 32;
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

  take(n: number, what: string): Uint8Array {
    if (this.pos + n > this.data.length) throw corrupt(`block ends inside ${what}`);
    const out = this.data.slice(this.pos, this.pos + n);
    this.pos += n;
    return out;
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
 * One decoded `! TS` block: which kind it is follows the version nibble of its
 * first byte.
 */
export type TsBlock =
  /** Version 1: input events of the pins. */
  | { kind: "events"; block: EventBlock }
  /** Version 2: samples of a shift register instance. */
  | { kind: "shift"; block: ShiftBlock }
  /** A block version this decoder does not know. */
  | { kind: "other"; version: number };

/** Decode the bytes of one shift block (section 14.12). Strict: reserved flags, ranges and the exact length are checked. */
export function decodeShiftBlock(data: Uint8Array): ShiftBlock {
  if (data.length > MAX_BLOCK_BYTES) {
    throw corrupt(`${data.length} bytes exceed the ${MAX_BLOCK_BYTES} byte limit`);
  }
  const r = new Reader(data);
  const head = r.u8("head");
  if (head >> 4 !== SHIFT_BLOCK_VERSION) throw corrupt(`shift block version ${head >> 4}`);
  if ((head & 0x0f) !== 0) throw corrupt(`reserved flag bits 0x${(head & 0x0f).toString(16)}`);
  const seq = r.u16("seq");
  const idLen = r.u8("id_len");
  if (idLen < 1 || idLen > SHIFT_ID_MAX) throw corrupt(`id length ${idLen} is not 1-${SHIFT_ID_MAX}`);
  const id = r.take(idLen, "id");
  if (!id.every((b) => b >= 0x21 && b <= 0x7e)) throw corrupt("id is not ASCII text");
  const fn = String.fromCharCode(...id);
  const bits = r.u16("bits");
  if (bits < 1 || bits > SHIFT_BITS_MAX) throw corrupt(`${bits} bits is not 1-${SHIFT_BITS_MAX}`);
  const count = r.u8("count");
  if (count > SHIFT_SAMPLES_MAX) {
    throw corrupt(`${count} samples exceed the ${SHIFT_SAMPLES_MAX} a block carries`);
  }
  const lostWide = r.leb("lost");
  if (lostWide > BigInt(Number.MAX_SAFE_INTEGER)) throw corrupt("lost does not fit 53 bits");
  const width = Math.ceil(bits / 8);
  const samples: ShiftBlockSample[] = [];
  let kind: ShiftBlock["kind"] = null;
  if (count > 0) {
    const code = r.u8("time_kind");
    const k = timeKindFromCode(code);
    if (k === undefined) throw corrupt(`time_kind ${code} is not 0-2`);
    kind = k;
    let ticks = r.leb("time0");
    let period = r.leb("k0");
    samples.push({ period, ticks, value: r.take(width, "value") });
    for (let i = 1; i < count; i++) {
      const dk = r.leb("dk");
      const dt = r.leb("dt");
      period += dk;
      if (period > U64_MAX) throw corrupt(`period of sample ${i} overflows 64 bits`);
      ticks += dt;
      if (ticks > U64_MAX) throw corrupt(`time of sample ${i} overflows 64 bits`);
      samples.push({ period, ticks, value: r.take(width, "value") });
    }
  }
  if (r.pos !== data.length) throw corrupt(`${data.length - r.pos} bytes follow the ${count} samples`);
  return { seq, function: fn, bits, lost: Number(lostWide), kind, samples };
}

/** Decode the bytes of one `! TS` block of either version. */
export function decodeTsBlock(data: Uint8Array): TsBlock {
  if (data.length > 0 && data[0] >> 4 === SHIFT_BLOCK_VERSION) {
    return { kind: "shift", block: decodeShiftBlock(data) };
  }
  const block = decodeBlock(data);
  return block === null ? { kind: "other", version: data[0] >> 4 } : { kind: "events", block };
}

/** Decode the text after `TS ` of a `! TS` push line (the base64). See `decodeTsBlock`. */
export function decodeTsPayload(text: string): TsBlock {
  return decodeTsBlock(base64Decode(text.trim()));
}

/**
 * `(version, seq, END flag)` of a block whose base64 text decodes far enough to
 * read them, even when the rest of the block is damaged.
 */
function peekHead(text: string): { version: number; seq: number; end: boolean } | undefined {
  let data: Uint8Array;
  try {
    data = base64Decode(text.trim());
  } catch {
    return undefined;
  }
  if (data.length < 3) return undefined;
  return { version: data[0] >> 4, seq: data[1] | (data[2] << 8), end: (data[0] & FLAG_END) !== 0 };
}

/** What the `seq` of a block does to the count of one numbering: nothing (`duplicate`), or the loss, if blocks are missing before it. */
function follow(
  stream: BlockStream,
  expected: number | null,
  seq: number,
): { duplicate: true } | { duplicate: false; loss: StreamLoss | null } {
  if (expected !== null) {
    const behind = (expected - seq + SEQ_MOD) % SEQ_MOD;
    if (behind >= 1 && behind <= MAX_DUPLICATE_DISTANCE) return { duplicate: true };
  }
  const loss: StreamLoss | null =
    expected !== null && expected !== seq
      ? { kind: "seq_gap", stream, expected, got: seq, missing: (seq - expected + SEQ_MOD) % SEQ_MOD }
      : null;
  return { duplicate: false, loss };
}

/**
 * Follows the block numbers of one subscription and reports what the host
 * finds missing (SPEC-XFER-LOSS-003: `seq` continuity only, no CRC). The input
 * event blocks (version 1) and the shift blocks (version 2) have a numbering
 * each.
 */
export class StreamMonitor {
  /**
   * The `seq` the next input event block must carry; `null` until the first
   * block after a (re)sync has been seen. A new monitor expects a new
   * subscription (`seq` 0 first).
   */
  expected: number | null = 0;
  /** The same for the shift blocks. */
  shiftExpected: number | null = 0;

  /**
   * The device state is unknown (a `subscribe on` / `off` went unconfirmed):
   * accept the next block whatever its number.
   */
  resync(): void {
    this.expected = null;
    this.shiftExpected = null;
  }

  /**
   * The device starts a new subscription (`subscribe on` sent, or the `END`
   * block seen): the next block is number 0.
   */
  restart(): void {
    this.expected = 0;
    this.shiftExpected = 0;
  }

  /**
   * Account for one decoded input event block; a gap in `seq` is a loss. A
   * `seq` that is not ahead of the expected one (a repeat or an older block:
   * the distance back is less than half the number space) is a duplicate: no
   * loss, and the count does not move.
   */
  observe(block: EventBlock): StreamLoss | null {
    const next = follow("inputs", this.expected, block.seq);
    if (next.duplicate) return null;
    // The END block closes the subscription; the next one starts at 0, for the
    // shift blocks too.
    if (block.end) this.restart();
    else this.expected = (block.seq + 1) % SEQ_MOD;
    return next.loss;
  }

  /** Account for one decoded shift block, like `observe` for the input event blocks. */
  observeShift(block: ShiftBlock): StreamLoss | null {
    const next = follow("shift", this.shiftExpected, block.seq);
    if (next.duplicate) return null;
    this.shiftExpected = (block.seq + 1) % SEQ_MOD;
    return next.loss;
  }

  /**
   * Account for a `! TS` line (the text after `! TS `) that did not decode:
   * always a loss. When its `seq` can still be read the count stays in step,
   * so the next good block does not report the same hole again; a damaged END
   * block leaves the next block expected at 0.
   */
  observeCorrupt(text: string, reason: string): StreamLoss {
    const head = peekHead(text);
    let stream: BlockStream | null = null;
    if (head?.version === SHIFT_BLOCK_VERSION) {
      // A damaged shift block moves only the shift numbering.
      this.shiftExpected = (head.seq + 1) % SEQ_MOD;
      stream = "shift";
    } else if (head?.version === BLOCK_VERSION) {
      if (head.end) this.restart();
      else this.expected = (head.seq + 1) % SEQ_MOD;
      stream = "inputs";
    } else {
      // The head cannot be read: which numbering broke is unknown, so both
      // accept the next block whatever its number.
      this.resync();
    }
    return { kind: "corrupt", stream, reason };
  }
}

/** The diagnostics of the event stream (`xfer diag`, docs/30-usb-protocol.md section 14.9). */
export interface XferDiag {
  /** Longest pass of the device's superloop in microseconds. */
  maxcycleUs: number;
  /** Most events the event buffer held at one time. */
  maxused: number;
  /** Events lost since the subscription began. */
  lost: bigint;
  /** Times a PIO FIFO stall lost an unknown number of events. */
  stalls: number;
  /** Blocks sent since the subscription began. */
  blocks: bigint;
}

/** Parse the `xfer diag` answer. */
export function parseXferDiag(data: string): XferDiag {
  const f = new Fields("xfer diag", data, ["maxcycle_us", "maxused", "lost", "stalls", "blocks"]);
  return {
    maxcycleUs: f.dec("maxcycle_us", U32_MAX),
    maxused: f.dec("maxused", U32_MAX),
    lost: f.u64("lost"),
    stalls: f.dec("stalls", U32_MAX),
    blocks: f.u64("blocks"),
  };
}
