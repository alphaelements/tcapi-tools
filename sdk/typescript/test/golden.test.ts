/**
 * Conformance against the v2 golden transcripts (`protocol/golden/*.txt`),
 * the single source of truth for the wire format shared with the firmware,
 * the simulator and every other SDK (docs/sdk-api-design.md section 8).
 *
 * 1. Transport replay: every transcript case is played by a fake device
 *    generated from the file; the transport must send exactly the recorded
 *    requests, read exactly the recorded responses (counted ones included) and
 *    deliver exactly the recorded events.
 * 2. Parser replay: every response line goes through the typed parsers, and
 *    typed values re-encode to the recorded text.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BadMapError,
  BusStuckError,
  ErrorCode,
  ExclusiveError,
  NakError,
  NoResourceError,
  OwnedByFnError,
  SdkError,
  errorDetailGet,
  nakAtToString,
} from "../src/errors.js";
import * as protocol from "../src/protocol.js";
import { Transport } from "../src/transport.js";
import {
  FEATURE_MASK,
  Feature,
  FEATURE_ALL,
  hasFeature,
  hasReset,
  hasSync,
  patternStepToText,
  pinMapToStageCommands,
  type PatternStep,
  type PushEvent,
} from "../src/types.js";
import {
  GOLDEN_DIR,
  GOLDEN_FILES,
  GoldenPort,
  allGoldenFiles,
  loadGolden,
} from "./helpers/golden.js";

describe("golden transcripts: transport replay", () => {
  for (const file of GOLDEN_FILES) {
    describe(`${file}.txt`, () => {
      const cases = loadGolden(file).filter((c) => !c.hasSendHex);

      it("has cases to replay", () => {
        expect(cases.length).toBeGreaterThan(0);
      });

      it.each(cases.map((c) => [`line ${c.line}: ${c.title}`, c] as const))("%s", async (_name, c) => {
        const port = new GoldenPort(c.items);
        const transport = new Transport(port);
        transport.timeoutMs = 2000;
        const events: PushEvent[] = [];
        transport.on("push-event", (ev) => events.push(ev));
        port.start();

        for (const item of c.items) {
          if (item.kind !== "request") continue;
          if (item.text.toLowerCase() === "subscribe on") transport.restartStream();
          expect(await transport.raw(item.text), `golden line ${item.line}`).toEqual(item.response);
        }

        // The order the lines were fed in: the push lines ahead of a response
        // first, then the events of the case.
        const expected: PushEvent[] = [];
        const wires = c.items.flatMap((item) =>
          item.kind === "event" ? [item.wire] : item.kind === "request" ? item.preEvents : [],
        );
        for (const wire of wires) {
          const ev = protocol.parsePushEvent(wire.slice(2));
          if (ev.type === "unknown") throw new Error(`unknown event in transcript: ${wire}`);
          expected.push(ev);
        }
        expect(events, `${c.file}.txt: ${c.title}`).toEqual(expected);
        expect(port.remainingRequests()).toBe(0);
      });
    });
  }
});

/** Normalised request form: lower-cased command words, arguments dropped. */
function formOf(request: string): string {
  const words = request.split(/\s+/).filter((w) => w !== "").map((w) => w.toLowerCase());
  const [first, second] = words;
  if (["map", "pattern", "ts", "sync", "subscribe", "excl", "xfer"].includes(first ?? "")) {
    return second === undefined ? first : `${first} ${second}`;
  }
  return first ?? "";
}

const BARE_OK_FORMS = new Set([
  "devnum",
  "map save",
  "map default",
  "write",
  "pattern run",
  "pattern stop",
  "pattern reset",
  "ts arm",
  "ts disarm",
  "subscribe on",
  "subscribe off",
  "sync arm",
  "sync master",
  "sync start",
  "sync stop",
  "sync disarm",
  "sync start_at",
  "reset",
  "bootsel",
  "wdog",
  "failsafe",
  "outputs",
  "excl set",
  "excl clear",
  "usbsafe",
]);

/** What the replay of one case has seen of the `map stage` / `map commit` exchange. */
interface MapDraft {
  /** The `map stage` lines of the draft being built. */
  staged: string[];
  /** The draft the last successful `map commit` applied. */
  committed: string[];
}

/** Parse one OK response of the given form; `lines` are the continuation wire lines. */
function checkOk(form: string, data: string, lines: string[], draft: MapDraft): void {
  switch (form) {
    case "version":
      expect(protocol.parseVersion(data).protocolVersion).toBe(2);
      return;
    case "caps": {
      const c = protocol.parseCaps(data);
      expect(c).toMatchObject({
        dio: 25,
        tickHz: 150_000_000,
        patternTickHz: 5_000_000,
        patternMax: 256,
        ring: 16384,
        evbuf: 16384,
        warpMax: 1_500_000_000,
        syncPeriodMin: 1000,
        syncPeriodMax: 1_500_000_000,
      });
      // The transcripts describe the firmware of their revision: pin neither the value
      // nor its history, only that it stays within the defined bits (0..=8).
      expect(c.features & ~FEATURE_MASK).toBe(0);
      expect(hasSync(c) && hasReset(c) && hasFeature(c, Feature.StartAt)).toBe(true);
      expect(c.out + c.in).toBe(c.dio);
      return;
    }
    case "info":
      expect(protocol.parseInfo(data).uid).toBe("0000000000000000");
      return;
    case "ping":
      protocol.parsePong(data);
      return;
    case "read":
      protocol.parseRead(data);
      return;
    case "state":
      protocol.parseState(data);
      return;
    case "map get": {
      const view = protocol.parseMap(data);
      expect(view.fnCount, data).toBeLessThanOrEqual(64);
      // A map staged in full and committed reads back as the same text: the
      // SDK's staging rows equal the ones the firmware's own tests sent (same
      // items, same row breaks).
      if (draft.committed.some((l) => l.includes("GP27=")) && draft.committed.length > 1) {
        expect(pinMapToStageCommands(view.pins)).toEqual(draft.committed);
      }
      return;
    }
    case "map stage":
    case "map check":
      expect(data, form).toBe(form === "map check" ? "count=0" : "");
      return;
    case "map commit": {
      const count = protocol.parseCountField(data);
      expect(lines, data).toHaveLength(count ?? -1);
      for (const line of lines) {
        const f = line.trim().split(/\s+/);
        expect(f[0].startsWith("fn=") && f[1].startsWith("state="), line).toBe(true);
      }
      return;
    }
    case "pattern add":
      protocol.parsePatternTotal(data);
      return;
    case "pattern status": {
      const s = protocol.parsePatternStatus(data);
      expect(s.total).toBeLessThanOrEqual(256);
      if (s.state === "idle") expect(s.total).toBe(0);
      return;
    }
    case "ts get": {
      const { count } = protocol.parseTsGetHeader(data);
      expect(lines).toHaveLength(count);
      expect(count).toBeLessThanOrEqual(protocol.MAX_TS_GET_EVENTS);
      for (const line of lines) {
        expect(line.startsWith("  "), line).toBe(true);
        expect(["local", "global", "holdover"]).toContain(protocol.parseTsEventLine(line).kind);
      }
      return;
    }
    case "ts status":
      protocol.parseTsStatus(data);
      return;
    case "sync status": {
      const st = protocol.parseSyncStatus(data);
      // A recorded drop always names its reason (the parser enforces the
      // pairing); a start that did not drop never has one.
      expect(st.start.state === "dropped", data).toBe(data.includes("start_reason="));
      return;
    }
    case "sync period":
      protocol.parseSyncPeriod(data);
      return;
    case "xfer diag":
      // `xfer diag` belongs to the instance API; here only its shape.
      expect(data.startsWith("maxcycle_us="), data).toBe(true);
      return;
    case "help":
      expect(lines).toHaveLength(protocol.parseCountField(data) ?? -1);
      return;
    case "safety": {
      const st = protocol.parseSafety(data);
      expect(st.failsafe, data).toBe(st.cause !== "none");
      return;
    }
    case "excl get":
      for (const mask of protocol.parseExclGet(data, lines)) {
        expect(popcount(mask), data).toBeGreaterThanOrEqual(2);
      }
      return;
    case "rstinfo":
      protocol.parseRstinfo(data);
      return;
    case "pads":
      protocol.parsePads(data);
      return;
    default:
      if (BARE_OK_FORMS.has(form)) {
        expect(data, `bare OK expected for \`${form}\``).toBe("");
        return;
      }
      throw new Error(`golden response for unhandled request form \`${form}\`: OK ${data}`);
  }
}

function popcount(value: number): number {
  let n = 0;
  for (let v = value >>> 0; v !== 0; v >>>= 1) n += v & 1;
  return n;
}

/** Hex number in the SDK's own spelling: no leading zeros. */
const MIN_HEX = "0x(?:0|[1-9a-f][0-9a-f]*)";

/** Builders must reproduce the canonical requests the transcripts record as accepted. */
function checkBuilder(request: string): void {
  let m: RegExpExecArray | null;
  if ((m = new RegExp(`^write (${MIN_HEX}) (${MIN_HEX})$`).exec(request))) {
    expect(protocol.writeCommand(Number(m[1]), Number(m[2]))).toBe(request);
  } else if ((m = new RegExp(`^ts arm (${MIN_HEX}) (rising|falling|both)$`).exec(request))) {
    expect(protocol.tsArmCommand(Number(m[1]), m[2] as "rising" | "falling" | "both")).toBe(
      request,
    );
  } else if ((m = /^ts get (\d+)$/.exec(request))) {
    expect(protocol.tsGetCommand(Number(m[1]))).toBe(request);
  } else if ((m = /^wdog (0|[1-9]\d*)$/.exec(request))) {
    // Only requests inside the accepted range are expected to be reproduced.
    const ms = Number(m[1]);
    if (ms === 0 || (ms >= 100 && ms <= 10_000)) expect(protocol.wdogCommand(ms)).toBe(request);
  } else if (request === "usbsafe on" || request === "usbsafe off") {
    expect(protocol.usbsafeCommand(request === "usbsafe on")).toBe(request);
  } else if ((m = new RegExp(`^excl set((?: ${MIN_HEX})+)$`).exec(request))) {
    const masks = m[1].trim().split(" ").map(Number);
    if (masks.length <= 16 && masks.every((x) => popcount(x) >= 2 && (x & ~0x0c7fffff) === 0)) {
      expect(protocol.exclSetCommand(masks)).toBe(request);
    }
  } else if (request === "pattern run once") {
    expect(protocol.patternRunCommand("once", 1)).toBe(request);
  } else if ((m = /^pattern run loop (\d+)$/.exec(request))) {
    expect(protocol.patternRunCommand("loop", Number(m[1]))).toBe(request);
  } else if ((m = /^sync master(?: (\d+))?$/.exec(request))) {
    expect(protocol.syncMasterCommand(m[1] === undefined ? undefined : Number(m[1]))).toBe(request);
  } else if ((m = /^sync period(?: (\d+))?$/.exec(request))) {
    expect(protocol.syncPeriodCommand(m[1] === undefined ? undefined : Number(m[1]))).toBe(request);
  } else if ((m = /^sync start_at (\d+)$/.exec(request))) {
    expect(protocol.syncStartAtCommand(BigInt(m[1]), "once")).toBe(request);
  } else if ((m = /^sync start_at (\d+) loop ([1-9]\d*)$/.exec(request))) {
    if (Number(m[2]) <= 0xffff) {
      expect(protocol.syncStartAtCommand(BigInt(m[1]), "loop", Number(m[2]))).toBe(request);
    }
  } else if (request.startsWith("pattern add ")) {
    for (const token of request.slice("pattern add ".length).split(" ")) {
      if (!/^0x[0-9a-f]+:[1-9]\d*$/.test(token)) continue; // non-canonical step spelling
      const [bits, ticks] = token.split(":");
      const step: PatternStep = { outBits: Number(bits), holdTicks: Number(ticks) };
      expect(patternStepToText(step)).toBe(token);
    }
  }
}

/**
 * Every error the device answers has a typed SdkError (not UnknownDevice, not
 * Parse); `ERR EXCLUSIVE group=<i> mask=0x%08x` hands both values to the
 * caller, and the continuation lines of a `count=N` form are kept. Returns the
 * error name.
 */
function assertTypedError(ctx: string, text: string, continuation: string[]): string {
  const err = SdkError.fromErrorLines(text, continuation);
  expect(
    [ErrorCode.UnknownDevice, ErrorCode.Parse],
    `${ctx}: ERR ${text} has no typed error (${err.message})`,
  ).not.toContain(err.code);
  if (err instanceof ExclusiveError) {
    expect(text, `${ctx}: round trip`).toBe(
      `EXCLUSIVE group=${err.group} mask=0x${err.mask.toString(16).padStart(8, "0")}`,
    );
    return "EXCLUSIVE";
  }
  // The count of a multi-line error and its lines agree and are kept.
  const announced = Number(/(?:^|\s)count=(\d+)/.exec(text)?.[1] ?? 0);
  expect(announced, ctx).toBe(continuation.length);
  if (err instanceof BadMapError) {
    expect(err.details, ctx).toHaveLength(continuation.length);
    // A reason word and a pin list never come together.
    expect(err.word === undefined || err.details.length === 0, ctx).toBe(true);
    // A pin conflict (`pin= owner=`) or a function-instance fault
    // (`fn= code= reason=`).
    for (const d of err.details) {
      const has = (k: string): boolean => errorDetailGet(d, k) !== undefined;
      expect((has("pin") && has("owner")) || (has("fn") && has("code") && has("reason")), ctx).toBe(
        true,
      );
    }
  } else if (err instanceof NoResourceError) {
    expect(err.details, ctx).toHaveLength(continuation.length);
    for (const d of err.details) {
      for (const key of ["fn", "resource", "need", "have", "reason"]) {
        expect(errorDetailGet(d, key), `${ctx}: no ${key}= in ${JSON.stringify(d)}`).toBeDefined();
      }
    }
  } else if (err instanceof NakError) {
    expect(text, ctx).toBe(`NAK at=${nakAtToString(err.at)}`);
  } else if (err instanceof BusStuckError) {
    expect(text, ctx).toBe(`BUS_STUCK lines=${err.lines}`);
  } else if (err instanceof OwnedByFnError) {
    expect(text, ctx).toBe(`OWNED_BY_FN owner=${err.owner}`);
  }
  return text.split(/\s+/)[0];
}

describe("golden transcripts: parser replay", () => {
  it("every OK / ERR / event line parses and re-encodes", () => {
    const forms = new Set<string>();
    const events = new Set<string>();
    const errors = new Set<string>();
    let okLines = 0;

    for (const file of GOLDEN_FILES) {
      for (const c of loadGolden(file)) {
        const draft: MapDraft = { staged: [], committed: [] };
        for (const item of c.items) {
          const ctx = `${file}.txt:${item.line} [${c.title}]`;
          if (item.kind === "vector") continue;
          if (item.kind === "event") {
            const ev = protocol.parsePushEvent(item.wire.slice(2));
            expect(ev.type, ctx).not.toBe("unknown");
            events.add(ev.type);
            continue;
          }
          if (item.kind === "directive") {
            // A restart brings the saved map back.
            if (item.name === "reboot") draft.committed = [];
            // Responses to raw `~ send_hex` bytes: parse only, there is no request form.
            for (const [i, line] of item.response.entries()) {
              const resp = protocol.parseResponse(line);
              if (resp.kind === "err") errors.add(assertTypedError(ctx, resp.code, contOf(item.response, i)));
            }
            continue;
          }
          for (const wire of item.preEvents) {
            const ev = protocol.parsePushEvent(wire.slice(2));
            expect(ev.type, ctx).not.toBe("unknown");
            events.add(ev.type);
          }
          const text = item.text.toLowerCase();
          // The committed draft stays the device's map only through the map
          // commands; anything else (`reset`, `map default`) may change it.
          if (!/^map (stage|commit|get|check)/.test(text)) draft.committed = [];
          if (text.startsWith("map stage count=")) draft.staged = [];
          if (text.startsWith("map stage ")) draft.staged.push(item.text);
          if (item.response.length === 0) continue;

          const [header, ...cont] = item.response;
          const resp = protocol.parseResponse(header);
          if (resp.kind === "err") {
            expect(() => protocol.okData(resp), ctx).toThrow();
            errors.add(assertTypedError(ctx, resp.code, cont));
            continue;
          }
          expect(resp.kind, ctx).toBe("ok");
          if (resp.kind !== "ok") continue;
          try {
            checkOk(formOf(item.text), resp.data, cont, draft);
          } catch (e) {
            // Name the case: a failure says which case of the transcript the SDK disagrees with.
            throw new Error(`${ctx}: ${(e as Error).message}`);
          }
          checkBuilder(item.text);
          if (formOf(item.text) === "map commit") {
            draft.committed = draft.staged;
            draft.staged = [];
          }
          forms.add(formOf(item.text));
          okLines++;
        }
      }
    }

    expect(okLines).toBeGreaterThan(500);
    for (const form of ["version", "caps", "info", "ping", "read", "state", "map get", "map stage",
      "map commit", "pattern add", "pattern status", "ts get", "ts status", "sync status",
      "sync period", "sync start_at", "help", "devnum", "write", "wdog", "safety", "failsafe",
      "outputs", "excl set", "excl clear", "excl get", "usbsafe", "rstinfo", "pads"]) {
      expect(forms, `no golden example for \`${form}\``).toContain(form);
    }
    expect([...events].sort()).toEqual(["events", "failsafe", "pattern_done", "pattern_timeout"]);
    for (const name of ["BAD_PARAM", "BAD_MAP", "BUSY", "FLASH", "TOO_LONG", "NOT_ARMED",
      "SYNC_STATE", "SYNC_START_PAST", "NO_RESOURCE", "NOT_RUNNING", "UNKNOWN_CMD",
      "LINE_TOO_LONG", "FAILSAFE", "EXCLUSIVE"]) {
      expect(errors, `no golden example for ERR ${name}`).toContain(name);
    }
  });

  it("every ERR line of every transcript in the directory is typed", () => {
    // Not only the files the replay reads: the instance and bus transcripts
    // carry the errors of the commands this SDK only has to name.
    const names = new Set<string>();
    let files = 0;
    for (const file of allGoldenFiles()) {
      files++;
      const all = readFileSync(join(GOLDEN_DIR, `${file}.txt`), "utf8").split("\n");
      for (let i = 0; i < all.length; i++) {
        if (!all[i].startsWith("< ERR ")) continue;
        const where = `${file}.txt:${i + 1}`;
        const header = all[i].slice("< ERR ".length);
        const cont: string[] = [];
        while (i + 1 < all.length && all[i + 1].startsWith("<   ")) cont.push(all[++i].slice(2));
        names.add(assertTypedError(where, header, cont));
      }
    }
    expect(files).toBeGreaterThanOrEqual(20);
    for (const name of ["BAD_MAP", "NO_RESOURCE", "OWNED_BY_FN", "NAK", "TIMEOUT", "ARB_LOST",
      "BUS_STUCK", "OUT_OF_RANGE", "SYNC_START_PAST"]) {
      expect(names, `no transcript has ERR ${name}`).toContain(name);
    }
  });

  it("every golden map get is a valid map", () => {
    let n = 0;
    for (const file of GOLDEN_FILES) {
      for (const c of loadGolden(file)) {
        for (const item of c.items) {
          if (item.kind !== "request" || item.text.toLowerCase() !== "map get") continue;
          if (!item.response[0]?.startsWith("OK")) continue;
          protocol.parseMap(item.response[0].slice(3));
          n++;
        }
      }
    }
    expect(n).toBeGreaterThanOrEqual(20);
  });

  it("a dropped start names every reason the transcripts use", () => {
    const reasons = new Set<string>();
    for (const file of GOLDEN_FILES) {
      for (const c of loadGolden(file)) {
        for (const item of c.items) {
          if (item.kind !== "request" || item.text !== "sync status") continue;
          if (!(item.response[0] ?? "").includes("start_reason=")) continue;
          const st = protocol.parseSyncStatus(item.response[0].slice(3));
          if (st.start.state === "dropped") reasons.add(st.start.reason);
        }
      }
    }
    expect(reasons.size).toBeGreaterThan(0);
  });
});

/** The continuation lines (`<   ...`) that follow the header at `index` of a response. */
function contOf(response: readonly string[], index: number): string[] {
  const out: string[] = [];
  for (let i = index + 1; i < response.length && response[i].startsWith("  "); i++) {
    out.push(response[i]);
  }
  return out;
}

describe("golden transcripts: command builders", () => {
  it("pattern add commands reproduce the 256 step transcript", () => {
    const c = loadGolden("boundary").find((x) => x.title.includes("256 pattern steps are accepted"));
    expect(c).toBeDefined();
    const lines = (c?.items ?? [])
      .flatMap((i) => (i.kind === "request" && i.text.startsWith("pattern add") ? [i.text] : []))
      .slice(0, -1); // the 257th step is a separate, refused request
    expect(lines).toHaveLength(7);
    const steps: PatternStep[] = Array.from({ length: 256 }, () => ({ outBits: 0, holdTicks: 1 }));
    expect(protocol.patternAddCommands(steps)).toEqual(lines);
  });

  it("write and arm commands match the canonical golden spelling", () => {
    const spellings = new Set(
      GOLDEN_FILES.flatMap((f) =>
        loadGolden(f).flatMap((c) => c.items.flatMap((i) => (i.kind === "request" ? [i.text] : []))),
      ),
    );
    for (const text of ["write 0x2 0x3", "ts arm 0x1 both", "pattern run loop 3", "pattern run once"]) {
      expect(spellings, text).toContain(text);
    }
    expect(protocol.writeCommand(0x2, 0x3)).toBe("write 0x2 0x3");
    expect(protocol.tsArmCommand(0x1, "both")).toBe("ts arm 0x1 both");
    expect(protocol.patternRunCommand("loop", 3)).toBe("pattern run loop 3");
    expect(FEATURE_ALL).toHaveLength(9);
  });

  it("only the documented forms have counted OK responses", () => {
    const counted = new Set<string>();
    for (const file of GOLDEN_FILES) {
      for (const c of loadGolden(file)) {
        for (const i of c.items) {
          if (i.kind !== "request" || !(i.response[0] ?? "").startsWith("OK")) continue;
          if (i.response[0].split(/\s+/).some((t) => t.startsWith("count="))) counted.add(formOf(i.text));
        }
      }
    }
    expect([...counted].sort()).toEqual(["excl get", "help", "map commit", "ts get"]);
  });
});
