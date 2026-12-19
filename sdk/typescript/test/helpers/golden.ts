/**
 * Loader for the v2 golden transcripts (`protocol/golden/*.txt`) and a fake
 * serial port that replays one transcript case as the device.
 *
 * Every fake device in the SDK tests is generated from these files, so the
 * wire text the tests exercise is the text the firmware produces
 * (docs/sdk-api-design.md section 8).
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakePort } from "./fake-port.js";

export const GOLDEN_FILES = [
  "version-info",
  "map",
  "io",
  "pattern",
  "timestamp",
  "sync",
  "reset",
  "errors",
  "boundary",
  "events",
  "safety",
  "stream",
] as const;

export const GOLDEN_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../../protocol/golden");

/**
 * Every transcript in the golden directory, by name (without `.txt`): the
 * files the typed replay reads (`GOLDEN_FILES`) and the ones of the instance
 * and bus commands, which only the loader reads here.
 */
export function allGoldenFiles(): string[] {
  return readdirSync(GOLDEN_DIR)
    .filter((f) => f.endsWith(".txt"))
    .map((f) => f.slice(0, -".txt".length))
    .sort();
}

/**
 * The names of the harness directives (`~ <name> ...`) of the golden files:
 * instructions to the simulator or the test bench (advance the clock, drive an
 * input, arm a fault, expect a pin). A text replay against a fake port has no
 * device behind it, so it skips them; a name not in this list is a directive
 * this harness has never seen, and the replay of that case fails with a reason
 * instead of passing for a transcript it did not play.
 */
export const KNOWN_DIRECTIVES: ReadonlySet<string> = new Set([
  "advance",
  "burst_drop",
  "build",
  "dtr",
  "expect_burst",
  "expect_clk",
  "expect_clk_aligned",
  "expect_i2c",
  "expect_pins",
  "expect_pwm",
  "expect_pwm_aligned",
  "expect_shift",
  "expect_spi",
  "expect_uart",
  "fault",
  "host_read",
  "i2c_fault",
  "i2c_target",
  "reboot",
  "send_hex",
  "shift_part",
  "spi_target",
  "stream_loss",
  "sync_edge",
  "sync_pulse",
  "sync_train",
  "uart_peer",
  "uart_rx",
  "usb",
]);

/**
 * Whether the harness knows the directive `name`. `~ in=0x00000001` (set the
 * inputs) and `~ clock_ppm=100` (offset the clock) are written without a space,
 * so their first word is the whole `key=value`.
 */
export function isKnownDirective(name: string): boolean {
  return KNOWN_DIRECTIVES.has(name) || /^(in|clock_ppm)=/.test(name);
}

export type GoldenItem =
  /**
   * `response` holds the wire lines: the header, then any continuation lines.
   * `preEvents` are the push lines (`! TS ...`) the device sends between the
   * request and its response header (`subscribe off` ends the stream with an
   * `END` block ahead of its `OK`), as wire lines.
   */
  | { kind: "request"; text: string; response: string[]; preEvents: string[]; line: number }
  /** An asynchronous event as it appears on the wire (`! NAME ...`). */
  | { kind: "event"; wire: string; line: number }
  /**
   * A codec vector of `xfer-events.txt` (not a replay transcript): the block
   * bytes in hex and the `! TS` line the device would send for them.
   */
  | { kind: "vector"; bytes: string; wire: string; line: number }
  /**
   * A harness directive: `name` is the first word after `~`, `args` the rest
   * of the line. `response` is only filled for `~ send_hex`, whose raw bytes
   * the device answers (or not) without a `>` request line.
   */
  | {
      kind: "directive";
      text: string;
      name: string;
      args: string;
      response: string[];
      line: number;
    };

export interface GoldenCase {
  file: string;
  /** First `# --- title ---` comment of the case ("" if it has none). */
  title: string;
  items: GoldenItem[];
  /** The case sends raw bytes (`~ send_hex`) that a text-mode host cannot produce. */
  hasSendHex: boolean;
  /** 1-based line of the first non-comment line. */
  line: number;
}

/**
 * Read the response that follows the request at `lines[i - 1]`: optional push
 * lines, then the header (`< OK` / `< ERR`) and its continuation lines. Push
 * lines with no header after them are not part of the request (they stay
 * events of the case). Returns the index of the next unread line.
 */
function readResponse(
  lines: readonly string[],
  i: number,
  request: Extract<GoldenItem, { kind: "request" }>,
): number {
  let j = i;
  while (j < lines.length && lines[j].startsWith("< ! ")) j++;
  if (j >= lines.length || !(lines[j].startsWith("< OK") || lines[j].startsWith("< ERR"))) return i;
  request.preEvents = lines.slice(i, j).map((l) => l.slice(2));
  request.response.push(lines[j].slice(2));
  j++;
  while (j < lines.length && lines[j].startsWith("<   ")) {
    request.response.push(lines[j].slice(2));
    j++;
  }
  return j;
}

/** Parse the text of one transcript into its test cases. */
export function parseGolden(file: string, text: string): GoldenCase[] {
  const cases: GoldenCase[] = [];
  let current: GoldenCase | null = null;
  let title = "";
  let sendHex: Extract<GoldenItem, { kind: "directive" }> | null = null;
  let vectorBytes: string | null = null;

  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const lineNo = ++i;
    if (line.trim() === "") {
      current = null;
      sendHex = null;
      vectorBytes = null;
      title = "";
      continue;
    }
    if (line.startsWith("#")) {
      const m = /^# --- (.*?) ---$/.exec(line);
      if (m && title === "") title = m[1];
      continue;
    }
    if (current === null) {
      current = { file, title, items: [], hasSendHex: false, line: lineNo };
      cases.push(current);
    }
    if (line.startsWith("bytes: ")) {
      vectorBytes = line.slice("bytes: ".length).trim();
    } else if (line.startsWith("line: ")) {
      if (vectorBytes === null) throw new Error(`${file}.txt:${lineNo}: vector line without bytes`);
      current.items.push({
        kind: "vector",
        bytes: vectorBytes,
        wire: line.slice("line: ".length).trim(),
        line: lineNo,
      });
      vectorBytes = null;
    } else if (line.startsWith("> ")) {
      sendHex = null;
      const request: Extract<GoldenItem, { kind: "request" }> = {
        kind: "request",
        text: line.slice(2),
        response: [],
        preEvents: [],
        line: lineNo,
      };
      current.items.push(request);
      i = readResponse(lines, i, request);
    } else if (line.startsWith("< ! ")) {
      sendHex = null;
      current.items.push({ kind: "event", wire: line.slice(2), line: lineNo });
    } else if (line.startsWith("< ")) {
      // The response to the raw bytes of a `~ send_hex` (no `>` request line).
      if (sendHex === null) throw new Error(`${file}.txt:${lineNo}: response without request`);
      sendHex.response.push(line.slice(2));
    } else if (line.startsWith("~ ")) {
      const body = line.slice(2);
      const space = body.search(/\s/);
      const directive = {
        kind: "directive" as const,
        text: body,
        name: space < 0 ? body : body.slice(0, space),
        args: space < 0 ? "" : body.slice(space).trim(),
        response: [] as string[],
        line: lineNo,
      };
      current.items.push(directive);
      if (directive.name === "send_hex") {
        current.hasSendHex = true;
        sendHex = directive;
      } else {
        sendHex = null;
      }
    } else {
      throw new Error(`${file}.txt:${lineNo}: unrecognised golden line: ${line}`);
    }
  }
  return cases;
}

const cache = new Map<string, GoldenCase[]>();

/** All cases of one golden file. */
export function loadGolden(file: string): GoldenCase[] {
  let cases = cache.get(file);
  if (cases === undefined) {
    cases = parseGolden(file, readFileSync(join(GOLDEN_DIR, `${file}.txt`), "utf8"));
    cache.set(file, cases);
  }
  return cases;
}

/** The single case of `file` whose title is `needle`, or else contains it. */
export function goldenCase(file: string, needle: string): GoldenCase {
  const cases = loadGolden(file);
  const exact = cases.filter((c) => c.title === needle);
  const found = exact.length > 0 ? exact : cases.filter((c) => c.title.includes(needle));
  if (found.length !== 1) {
    throw new Error(`${file}.txt: ${found.length} cases match "${needle}" (expected 1)`);
  }
  return found[0];
}

/** Wire response lines (header, then continuation lines) of `request` in a case. */
export function goldenResponse(c: GoldenCase, request: string): string[] {
  const item = c.items.find((i) => i.kind === "request" && i.text === request);
  if (item === undefined || item.kind !== "request") {
    throw new Error(`${c.file}.txt case "${c.title}": no request "${request}"`);
  }
  return item.response;
}

/** The golden `version` exchange, used as the open handshake of every Connection. */
export function handshakeItems(): GoldenItem[] {
  return [goldenRequest("version-info", "version", "version")];
}

/** The first request `text` of the case titled `needle` as a standalone item. */
export function goldenRequest(file: string, needle: string, text: string): GoldenItem {
  const c = goldenCase(file, needle);
  const item = c.items.find((i) => i.kind === "request" && i.text === text);
  if (item === undefined) throw new Error(`${file}.txt "${needle}": no request "${text}"`);
  return item;
}

/**
 * A `! TS` line of a valid block without events and with block number `seq`
 * (version 1, no flags, lost 0, time 0, kind 0, pins 0). Hand-built: the
 * golden files carry only the numbers of real subscriptions, and the loss
 * tests need a number of their choosing.
 */
export function emptyTsLine(seq: number): string {
  const block = Uint8Array.of(0x10, seq & 0xff, seq >> 8, 0, 0, 0, 0, 0, 0);
  return `! TS ${Buffer.from(block).toString("base64")}`;
}

/**
 * Spelling-independent form of a request: command words are case-insensitive
 * and numbers may be decimal or hex (both are allowed by the spec, so an SDK
 * may spell them differently from the transcript).
 */
export function canon(request: string): string {
  return request
    .split(/\s+/)
    .filter((w) => w !== "")
    .map((w) => (/^(0[xX][0-9a-fA-F]+|\d+)$/.test(w) ? String(Number(w)) : w.toLowerCase()))
    .join(" ");
}

/**
 * Fake serial port that plays the device side of a transcript: each host
 * line must equal the next `>` request (canonically), the recorded response
 * lines are fed back (the push lines that precede the response header first),
 * and events that follow in the transcript are emitted right after.
 *
 * A directive is an instruction to a simulator that a fake port does not have:
 * a known one is skipped, an unknown one fails the replay with its name.
 */
export class GoldenPort extends FakePort {
  private cursor = 0;

  constructor(private readonly items: readonly GoldenItem[]) {
    super();
    this.onCommand = (cmd) => this.answer(cmd);
  }

  /**
   * Emit the events that precede the first request. Call after the host has
   * attached its listeners, or those events are lost.
   */
  start(): this {
    this.pump();
    return this;
  }

  /** The text of the request the device expects next, if any. */
  nextRequest(): string | undefined {
    const item = this.items[this.cursor];
    return item?.kind === "request" ? item.text : undefined;
  }

  /** Requests of the transcript the host has not sent yet. */
  remainingRequests(): number {
    return this.items.slice(this.cursor).filter((i) => i.kind === "request").length;
  }

  private answer(cmd: string): void {
    const item = this.items[this.cursor];
    if (item === undefined || item.kind !== "request") {
      throw new Error(`unexpected request "${cmd}": transcript has nothing more to answer`);
    }
    if (canon(item.text) !== canon(cmd)) {
      throw new Error(
        `request mismatch at golden line ${item.line}: expected "${item.text}", host sent "${cmd}"`,
      );
    }
    this.cursor++;
    this.feed(...item.preEvents, ...item.response);
    this.pump();
  }

  /** Skip directives and emit events until the next request. */
  private pump(): void {
    for (;;) {
      const item = this.items[this.cursor];
      if (item === undefined || item.kind === "request") return;
      this.cursor++;
      if (item.kind === "event") this.feed(item.wire);
      else if (item.kind === "directive" && !isKnownDirective(item.name)) {
        throw new Error(
          `golden line ${item.line}: directive "~ ${item.name}" is not known to this harness; ` +
            "the case cannot be replayed",
        );
      }
    }
  }
}
