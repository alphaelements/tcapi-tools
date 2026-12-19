/**
 * The golden loader itself (`test/helpers/golden.ts`): it must read every
 * transcript of `protocol/golden` at collection time, keep a push line that
 * sits between a request and its response header, and keep every harness
 * directive as a step instead of failing on a name it does not know.
 */
import { describe, expect, it } from "vitest";
import {
  GoldenPort,
  allGoldenFiles,
  isKnownDirective,
  loadGolden,
  parseGolden,
} from "./helpers/golden.js";

describe("golden loader: the files", () => {
  const files = allGoldenFiles();

  it("finds every transcript of the directory", () => {
    expect(files.length).toBeGreaterThanOrEqual(25);
    expect(files).toContain("stream");
    expect(files).toContain("timestamp");
  });

  it.each(files)("%s.txt is read without failing and has cases", (file) => {
    const cases = loadGolden(file);
    expect(cases.length).toBeGreaterThan(0);
  });

  it("every directive of every transcript is one the harness knows", () => {
    const unknown = new Set<string>();
    for (const file of files) {
      for (const c of loadGolden(file)) {
        for (const item of c.items) {
          if (item.kind === "directive" && !isKnownDirective(item.name)) unknown.add(item.name);
        }
      }
    }
    expect([...unknown]).toEqual([]);
  });

  it("stream.txt keeps its push lines and its `~ stream_loss` / `~ host_read` steps", () => {
    const items = loadGolden("stream").flatMap((c) => c.items);
    expect(items.some((i) => i.kind === "event")).toBe(true);
    const names = new Set(items.flatMap((i) => (i.kind === "directive" ? [i.name] : [])));
    expect(names.has("stream_loss")).toBe(true);
    expect(names.has("host_read")).toBe(true);
  });

  it("a `subscribe off` of stream.txt pairs with its OK; the END block is a push line ahead of it", () => {
    const requests = loadGolden("stream").flatMap((c) =>
      c.items.flatMap((i) => (i.kind === "request" && i.text === "subscribe off" ? [i] : [])),
    );
    expect(requests.length).toBeGreaterThan(0);
    for (const r of requests) {
      expect(r.response).toEqual(["OK"]);
      expect(r.preEvents.every((w) => w.startsWith("! TS "))).toBe(true);
    }
    expect(requests.some((r) => r.preEvents.length === 1)).toBe(true);
  });
});

describe("golden loader: the grammar", () => {
  it("pairs a request with the OK that follows push lines, and keeps the push lines apart", () => {
    const [c] = parseGolden("x", "> subscribe off\n< ! TS AAAA\n< OK\n");
    expect(c.items).toHaveLength(1);
    expect(c.items[0]).toMatchObject({
      kind: "request",
      text: "subscribe off",
      response: ["OK"],
      preEvents: ["! TS AAAA"],
    });
  });

  it("does not take a continuation line for a push line, nor the other way round", () => {
    const [c] = parseGolden("x", "> ts get 2\n< OK count=1 overflow=0\n<   in=0x1 t=5 k=0\n< ! PATTERN_DONE loops=1\n");
    expect(c.items.map((i) => i.kind)).toEqual(["request", "event"]);
    expect(c.items[0]).toMatchObject({ response: ["OK count=1 overflow=0", "  in=0x1 t=5 k=0"] });
  });

  it("push lines with no response header after them stay events of the case", () => {
    const [c] = parseGolden("x", "> ping 1\n< ! TS AAAA\n~ advance us=5\n");
    expect(c.items.map((i) => i.kind)).toEqual(["request", "event", "directive"]);
    expect(c.items[0]).toMatchObject({ response: [], preEvents: [] });
  });

  it("keeps a directive's name and the rest of its line", () => {
    const [c] = parseGolden("x", "~ stream_loss torn=2 stall\n~ in=0x00000001\n~ advance\n");
    expect(c.items).toMatchObject([
      { kind: "directive", name: "stream_loss", args: "torn=2 stall" },
      { kind: "directive", name: "in=0x00000001", args: "" },
      { kind: "directive", name: "advance", args: "" },
    ]);
  });

  it("a blank line ends the case and a `# --- title ---` line names the next", () => {
    const cases = parseGolden("x", "# --- one ---\n> a\n< OK\n\n# --- two ---\n> b\n< OK\n");
    expect(cases.map((c) => c.title)).toEqual(["one", "two"]);
  });

  it("a response line with no request is an error naming the line", () => {
    expect(() => parseGolden("x", "< OK\n")).toThrow(/x\.txt:1: response without request/);
  });

  it("an unrecognised line is an error naming the line", () => {
    expect(() => parseGolden("x", "> a\n< OK\nwhat\n")).toThrow(/x\.txt:3: unrecognised golden line/);
  });
});

describe("golden loader: replay of a directive the harness does not know", () => {
  const cases = parseGolden("x", "> ping 1\n< OK pong=1\n~ future_directive x=1\n> ping 2\n< OK pong=2\n");

  it("is read without failing", () => {
    expect(cases[0].items.map((i) => i.kind)).toEqual(["request", "directive", "request"]);
  });

  it("fails the replay of that case, naming the directive, instead of passing", () => {
    const port = new GoldenPort(cases[0].items);
    expect(() => port.onCommand?.("ping 1")).toThrow(/future_directive.*not known to this harness/);
  });

  it("a known directive is skipped", () => {
    const [known] = parseGolden("x", "> ping 1\n< OK pong=1\n~ advance us=5\n> ping 2\n< OK pong=2\n");
    const port = new GoldenPort(known.items);
    port.onCommand?.("ping 1");
    port.onCommand?.("ping 2");
    expect(port.remainingRequests()).toBe(0);
  });
});
