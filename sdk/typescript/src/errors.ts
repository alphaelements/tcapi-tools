/**
 * Typed SDK errors (docs/sdk-api-design.md section 4). Every device error
 * name and SDK-level condition has a distinct, branchable code.
 */

export enum ErrorCode {
  // Device errors (from ERR responses)
  BadParam = "BAD_PARAM",
  BadMap = "BAD_MAP",
  Busy = "BUSY",
  Flash = "FLASH",
  TooLong = "TOO_LONG",
  NotArmed = "NOT_ARMED",
  SyncState = "SYNC_STATE",
  NoResource = "NO_RESOURCE",
  /** `ERR SYNC_START_PAST`: the time of `syncStartAt` has passed (or is closer than the device needs to arm). */
  SyncStartPast = "SYNC_START_PAST",
  /** `ERR OUT_OF_RANGE`: a value is outside what the device can do. */
  OutOfRange = "OUT_OF_RANGE",
  /** `ERR OWNED_BY_FN owner=fn.<id>`; the error is an `OwnedByFnError`. */
  OwnedByFn = "OWNED_BY_FN",
  /** `ERR NAK at=<addr|addr_r|data<i>>`; the error is a `NakError`. */
  Nak = "NAK",
  /** `ERR TIMEOUT`: a bus step timed out. Not the host-side `Timeout`. */
  BusTimeout = "BUS_TIMEOUT",
  /** `ERR ARB_LOST`: I2C arbitration was lost. */
  ArbLost = "ARB_LOST",
  /** `ERR BUS_STUCK lines=<sda|scl|sda_scl>`; the error is a `BusStuckError`. */
  BusStuck = "BUS_STUCK",
  /** `ERR INTERNAL`: the device could not encode its answer. */
  Internal = "INTERNAL",
  NotRunning = "NOT_RUNNING",
  UnknownCmd = "UNKNOWN_CMD",
  LineTooLong = "LINE_TOO_LONG",
  // Binary / HID transports only; a text device never answers these.
  BadCommand = "BAD_CMD",
  TransportNotSupported = "TRANSPORT_NOT_SUPPORTED",
  /** `ERR FAILSAFE`: the failsafe latch is set and the command would move an output away from `def`. */
  Failsafe = "FAILSAFE",
  /** `ERR EXCLUSIVE group=<i> mask=0x%08x`; the error is an `ExclusiveError` carrying both values. */
  Exclusive = "EXCLUSIVE",
  /** Any other `ERR <NAME>`; the raw name is kept in the message. */
  UnknownDevice = "UNKNOWN_DEVICE",

  // SDK errors
  Connection = "CONNECTION",
  Io = "IO",
  Parse = "PARSE",
  /** Rejected by host-side validation; nothing was sent. */
  InvalidArgument = "INVALID_ARGUMENT",
  Timeout = "TIMEOUT",
  NoDevice = "NO_DEVICE",
  MultipleDevices = "MULTIPLE_DEVICES",
  Disconnected = "DISCONNECTED",
  UnsupportedFirmware = "UNSUPPORTED_FIRMWARE",
  /**
   * The device speaks the wire that came before the dio main wire: its `caps`
   * has no `tick_hz` or its `map get` is `v=2`. It still says `proto=2`, so
   * the connection opens and the first command that shows it fails.
   */
  OldWire = "OLD_WIRE",
  /** The read-back after `applySafety` differs from the applied settings. */
  SafetyMismatch = "SAFETY_MISMATCH",
}

/** Device `ERR <NAME>` -> (code, description). Anything else is UnknownDevice. */
const DEVICE_ERRORS: ReadonlyMap<string, readonly [ErrorCode, string]> = new Map([
  ["FLASH", [ErrorCode.Flash, "flash write/read failed"]],
  ["TOO_LONG", [ErrorCode.TooLong, "payload too long"]],
  ["NOT_ARMED", [ErrorCode.NotArmed, "timestamp not armed"]],
  ["SYNC_STATE", [ErrorCode.SyncState, "invalid sync state transition"]],
  ["SYNC_START_PAST", [ErrorCode.SyncStartPast, "the start time has already passed"]],
  ["OUT_OF_RANGE", [ErrorCode.OutOfRange, "value outside the supported range"]],
  ["TIMEOUT", [ErrorCode.BusTimeout, "bus step timed out"]],
  ["ARB_LOST", [ErrorCode.ArbLost, "bus arbitration lost"]],
  ["INTERNAL", [ErrorCode.Internal, "the device could not encode its answer"]],
  ["NOT_RUNNING", [ErrorCode.NotRunning, "pattern not running"]],
  ["UNKNOWN_CMD", [ErrorCode.UnknownCmd, "unknown command"]],
  ["LINE_TOO_LONG", [ErrorCode.LineTooLong, "command line exceeds 256 bytes"]],
  ["BAD_CMD", [ErrorCode.BadCommand, "unknown binary command"]],
  [
    "TRANSPORT_NOT_SUPPORTED",
    [ErrorCode.TransportNotSupported, "command not supported on this transport"],
  ],
  ["FAILSAFE", [ErrorCode.Failsafe, "failsafe latch is set"]],
]);

const U8_MAX = 0xff;
const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;

/** Decimal or `0x` hex digits only (no sign, no empty digit string) as a u32; else `undefined`. */
function parseU32HexOrDec(text: string): number | undefined {
  if (!/^0[xX][0-9a-fA-F]+$/.test(text) && !/^\d+$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) && value <= U32_MAX ? value : undefined;
}

/**
 * One continuation line of a multi-line `ERR` (`ERR BAD_MAP count=2` and its
 * `  pin=7 owner=fn.pwm0` lines): the `key=value` pairs in wire order.
 */
export interface ErrorDetail {
  readonly fields: ReadonlyArray<readonly [key: string, value: string]>;
}

/** Split a continuation line into its `key=value` tokens; a token without `=` is a parse error. */
export function parseErrorDetail(line: string): ErrorDetail {
  const fields: Array<readonly [string, string]> = [];
  for (const token of line.split(/\s+/).filter((t) => t.length > 0)) {
    const idx = token.indexOf("=");
    if (idx < 0) throw SdkError.parse(`error detail token without '=' (${token}): ${line}`);
    fields.push([token.slice(0, idx), token.slice(idx + 1)]);
  }
  return { fields };
}

/** The value of the first `key` of a detail line, if present. */
export function errorDetailGet(detail: ErrorDetail, key: string): string | undefined {
  return detail.fields.find(([k]) => k === key)?.[1];
}

/** Where an I2C NAK happened (`ERR NAK at=`): the address of a write, of a read, or the `index`-th (0-based) data byte. */
export type NakAt = { kind: "addr" } | { kind: "addr_r" } | { kind: "data"; index: number };

/** The wire spelling of a NAK position (`addr`, `addr_r`, `data3`). */
export function nakAtToString(at: NakAt): string {
  return at.kind === "data" ? `data${at.index}` : at.kind;
}

export function parseNakAt(text: string): NakAt | undefined {
  if (text === "addr" || text === "addr_r") return { kind: text };
  const digits = /^data(\d+)$/.exec(text)?.[1];
  if (digits === undefined) return undefined;
  const index = Number(digits);
  return Number.isSafeInteger(index) && index <= U16_MAX ? { kind: "data", index } : undefined;
}

/** The lines of `ERR BUS_STUCK lines=`. */
export type StuckLines = "sda" | "scl" | "sda_scl";

const STUCK_LINES: readonly StuckLines[] = ["sda", "scl", "sda_scl"];

/** The lines of a wire word (`sda`, `scl`, `sda_scl`), or `undefined`. */
export function parseStuckLines(text: string | undefined): StuckLines | undefined {
  return STUCK_LINES.find((l) => l === text);
}

export class SdkError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "SdkError";
    this.code = code;
  }

  static parse(message: string): SdkError {
    return new SdkError(ErrorCode.Parse, `parse error: ${message}`);
  }

  static invalidArgument(message: string): SdkError {
    return new SdkError(ErrorCode.InvalidArgument, `invalid argument: ${message}`);
  }

  static timeout(): SdkError {
    return new SdkError(ErrorCode.Timeout, "timeout waiting for response");
  }

  static disconnected(detail?: string): SdkError {
    return new SdkError(
      ErrorCode.Disconnected,
      detail === undefined ? "device disconnected" : `device disconnected: ${detail}`,
    );
  }

  static unsupportedFirmware(detail: string): SdkError {
    return new SdkError(ErrorCode.UnsupportedFirmware, `unsupported firmware: ${detail}`);
  }

  /** The device answered in the old wire (`caps` without `tick_hz`, `map get` `v=2`). */
  static oldWire(detail: string): SdkError {
    return new SdkError(
      ErrorCode.OldWire,
      `old wire firmware: ${detail}; update the device firmware to the dio main wire`,
    );
  }

  /** The `safety` / `excl get` read-back differs from the applied settings. */
  static safetyMismatch(differences: string): SdkError {
    return new SdkError(
      ErrorCode.SafetyMismatch,
      `safety read-back differs from the applied settings: ${differences}`,
    );
  }

  /**
   * Map the text after `ERR ` to a typed error.
   *
   * The first whitespace-separated token is the error name; further tokens are
   * `key=value` data and never make the line unparseable (protocol-reference.md
   * section 3). `EXCLUSIVE`, `OWNED_BY_FN`, `NAK` and `BUS_STUCK` read their
   * data (a line without it is a protocol violation and becomes `Parse`);
   * `BAD_MAP` keeps its reason word. For other known names the data tokens are
   * ignored. A name the protocol does not define keeps the whole text
   * (`UnknownDevice`), never a default.
   */
  static fromErrorCode(text: string): SdkError {
    const [name = "", ...data] = text.split(/\s+/).filter((t) => t.length > 0);
    switch (name) {
      case "EXCLUSIVE":
        return SdkError.exclusive(text, data);
      case "BAD_MAP": {
        const word = data.find((t) => !t.includes("="));
        return new BadMapError(word);
      }
      case "BAD_PARAM":
        return new BadParamError(keyed(data, "fn"));
      case "BUSY":
        return SdkError.busy(text, data);
      case "NO_RESOURCE":
        return new NoResourceError();
      case "OWNED_BY_FN": {
        const owner = keyed(data, "owner");
        return owner ? new OwnedByFnError(owner) : malformed(text, "owner");
      }
      case "NAK": {
        const at = parseNakAt(keyed(data, "at") ?? "");
        return at !== undefined ? new NakError(at) : malformed(text, "at");
      }
      case "BUS_STUCK": {
        const lines = STUCK_LINES.find((l) => l === keyed(data, "lines"));
        return lines !== undefined ? new BusStuckError(lines) : malformed(text, "lines");
      }
    }
    const entry = DEVICE_ERRORS.get(name);
    if (entry !== undefined) {
      return new SdkError(entry[0], `device error: ${name} (${entry[1]})`);
    }
    return new SdkError(ErrorCode.UnknownDevice, `device error: ${text}`);
  }

  /**
   * Map a complete error response: the text after `ERR ` plus the continuation
   * lines of a `count=N` form (the wire lines, with their two leading spaces).
   * The lines are attached to `BAD_MAP` and `NO_RESOURCE`; any other error
   * keeps its typed form and the lines are not interpreted. A continuation
   * line that is not `key=value` pairs is a `Parse` error.
   */
  static fromErrorLines(text: string, continuation: readonly string[]): SdkError {
    const err = SdkError.fromErrorCode(text);
    if (err instanceof BadMapError || err instanceof NoResourceError) {
      try {
        err.details = continuation.map(parseErrorDetail);
      } catch (parseErr) {
        return parseErr as SdkError;
      }
    }
    return err;
  }

  /** `ERR BUSY` with its optional `fn=` and `free=` data; a `free=` that is not a number is a protocol violation. */
  private static busy(text: string, data: readonly string[]): SdkError {
    const free = keyed(data, "free");
    if (free === undefined) return new BusyError(keyed(data, "fn"));
    const n = /^\d+$/.test(free) ? Number(free) : Number.NaN;
    if (!Number.isSafeInteger(n) || n > U32_MAX) {
      return SdkError.parse(`malformed ERR BUSY (free= is not a number): ERR ${text}`);
    }
    return new BusyError(keyed(data, "fn"), n);
  }

  private static exclusive(text: string, tokens: readonly string[]): SdkError {
    let group: number | undefined;
    let mask: number | undefined;
    for (const token of tokens) {
      const idx = token.indexOf("=");
      if (idx < 0) continue;
      const key = token.slice(0, idx);
      const value = token.slice(idx + 1);
      if (key === "group" && group === undefined) {
        const n = /^\d+$/.test(value) ? Number(value) : Number.NaN;
        group = Number.isSafeInteger(n) && n <= U8_MAX ? n : undefined;
      } else if (key === "mask" && mask === undefined) {
        mask = parseU32HexOrDec(value);
      }
    }
    if (group === undefined || mask === undefined) {
      return SdkError.parse(
        `malformed ERR EXCLUSIVE (expected group=<i> mask=0x%08x): ERR ${text}`,
      );
    }
    return new ExclusiveError(group, mask);
  }
}

function keyed(tokens: readonly string[], key: string): string | undefined {
  for (const token of tokens) {
    const idx = token.indexOf("=");
    if (idx >= 0 && token.slice(0, idx) === key) return token.slice(idx + 1);
  }
  return undefined;
}

function malformed(text: string, key: string): SdkError {
  return SdkError.parse(`malformed ERR (expected ${key}=<value>): ERR ${text}`);
}

/**
 * `ERR BAD_PARAM [fn=<id>]`: a parameter is invalid. `function` is the
 * instance named by the `fn=` datum, which the device adds when the target is
 * not (or not the right kind of) function instance.
 */
export class BadParamError extends SdkError {
  /** The `fn=<id>` datum; `undefined` for a plain `ERR BAD_PARAM`. */
  readonly function: string | undefined;

  constructor(fn?: string) {
    super(
      ErrorCode.BadParam,
      `device error: BAD_PARAM (invalid parameter)${fn === undefined ? "" : ` fn=${fn}`}`,
    );
    this.name = "BadParamError";
    this.function = fn;
  }
}

/**
 * `ERR BUSY [fn=<id>] [free=<n>]`: the device (or the instance `function`) is
 * busy. `free` is the room the on-board burst buffer has left for
 * `busBurstData`.
 */
export class BusyError extends SdkError {
  /** The `fn=<id>` datum (a running function instance); `undefined` for a plain `ERR BUSY`. */
  readonly function: string | undefined;
  /** The `free=<n>` datum of a refused `busBurstData`. */
  readonly free: number | undefined;

  constructor(fn?: string, free?: number) {
    super(
      ErrorCode.Busy,
      `device error: BUSY (device is busy)${fn === undefined ? "" : ` fn=${fn}`}${free === undefined ? "" : ` free=${free}`}`,
    );
    this.name = "BusyError";
    this.function = fn;
    this.free = free;
  }
}

/**
 * `ERR BAD_MAP [<word>]` or `ERR BAD_MAP count=N` with N continuation lines
 * (`pin=<n> owner=<dio|fn.sig>`). `code` is `ErrorCode.BadMap`.
 */
export class BadMapError extends SdkError {
  /**
   * The reason word of a syntax error (`version`, `syntax`, `section`, `pin`,
   * `key`, `value`, `kind`, `id`, `duplicate`, `too_many`, `pins`, `excl`);
   * `undefined` for a pin-conflict list.
   */
  readonly word: string | undefined;
  /** The continuation lines of `ERR BAD_MAP count=N`, in order. */
  details: ErrorDetail[] = [];

  constructor(word?: string) {
    super(
      ErrorCode.BadMap,
      `device error: BAD_MAP (map validation failed)${word ? `: ${word}` : ""}`,
    );
    this.name = "BadMapError";
    this.word = word;
  }
}

/**
 * `ERR NO_RESOURCE` or `ERR NO_RESOURCE count=N` with N continuation lines
 * (`fn=<name> resource=<..> need=<n> have=<n> reason=<..>`).
 */
export class NoResourceError extends SdkError {
  /** The continuation lines, in order; empty for the single-line form. */
  details: ErrorDetail[] = [];

  constructor() {
    super(ErrorCode.NoResource, "device error: NO_RESOURCE (required resource not configured)");
    this.name = "NoResourceError";
  }
}

/** `ERR OWNED_BY_FN owner=fn.<id>`: the pin belongs to a function instance and the digital I/O command is refused. */
export class OwnedByFnError extends SdkError {
  /** The owning function instance and signal (`fn.<id>`). */
  readonly owner: string;

  constructor(owner: string) {
    super(ErrorCode.OwnedByFn, `device error: OWNED_BY_FN (the pin is owned by ${owner})`);
    this.name = "OwnedByFnError";
    this.owner = owner;
  }
}

/** `ERR NAK at=<addr|addr_r|data<i>>`: an I2C target did not acknowledge. */
export class NakError extends SdkError {
  readonly at: NakAt;

  constructor(at: NakAt) {
    super(ErrorCode.Nak, `device error: NAK (no acknowledge at ${nakAtToString(at)})`);
    this.name = "NakError";
    this.at = at;
  }
}

/** `ERR BUS_STUCK lines=<sda|scl|sda_scl>`: a bus line is held low. */
export class BusStuckError extends SdkError {
  /** The lines found stuck. */
  readonly lines: StuckLines;

  constructor(lines: StuckLines) {
    super(ErrorCode.BusStuck, `device error: BUS_STUCK (${lines} held low)`);
    this.name = "BusStuckError";
    this.lines = lines;
  }
}

/**
 * `ERR EXCLUSIVE`: an instruction would put two or more pins of an exclusive
 * group ON. `code` is `ErrorCode.Exclusive`.
 */
export class ExclusiveError extends SdkError {
  /** 0-based index of the first violating group. */
  readonly group: number;
  /** The pin mask of that group. */
  readonly mask: number;

  constructor(group: number, mask: number) {
    super(
      ErrorCode.Exclusive,
      `device error: EXCLUSIVE (exclusive group ${group} would be violated, mask 0x${mask.toString(16).padStart(8, "0")})`,
    );
    this.name = "ExclusiveError";
    this.group = group;
    this.mask = mask;
  }
}
