import { describe, expect, it } from "vitest";
import { parseGolden } from "./golden";

const SAMPLE = [
  "# proto=2",
  "# generated_by=hand",
  "",
  "# --- first case ---",
  "> ts get 2",
  "< OK count=1 overflow=0",
  "<   in=0x00000001 t=750 k=0",
  "~ advance us=10",
  "~ in=0x00000001",
  "< ! TS EAAAAQAAAAAA7gUB",
  "",
  "# R-T1",
  "> ping 1",
  "< OK pong=1",
].join("\n");

describe("parseGolden", () => {
  const cases = parseGolden("sample.txt", SAMPLE);

  it("splits cases at blank lines and ignores the header block", () => {
    expect(cases).toHaveLength(2);
    expect(cases[0].title).toBe("first case");
    expect(cases[0].line).toBe(5);
  });

  it("attaches response lines, including 3-space continuation lines, to the request", () => {
    const [req] = cases[0].items;
    expect(req).toEqual({
      kind: "request",
      line: "ts get 2",
      expect: ["OK count=1 overflow=0", "  in=0x00000001 t=750 k=0"],
    });
  });

  it("attaches events to the directive that caused them", () => {
    expect(cases[0].items[1]).toEqual({ kind: "directive", name: "advance", args: "us=10", expect: [] });
    expect(cases[0].items[2]).toEqual({
      kind: "directive",
      name: "in",
      args: "0x00000001",
      expect: ["! TS EAAAAQAAAAAA7gUB"],
    });
  });

  it("rejects an orphan response line", () => {
    expect(() => parseGolden("bad.txt", "< OK")).toThrow(/without a request/);
  });

  it("rejects an unknown line prefix", () => {
    expect(() => parseGolden("bad.txt", "? what")).toThrow(/unrecognized/);
  });
});

describe("parseGolden: codec vectors (xfer-events.txt)", () => {
  const VECTORS = [
    "# --- one_event_rise ---",
    "# decoded: flags=0 seq=1 lost=0 time0=1000 time_kind0=0 pins0=0x00000000",
    "bytes: 100100010000e8070000f40301",
    "line: ! TS EAEAAQAA6AcAAPQDAQ==",
  ].join("\n");

  it("reads a bytes/line pair as one vector case instead of failing", () => {
    const [c] = parseGolden("xfer-events.txt", VECTORS);
    expect(c.title).toBe("one_event_rise");
    expect(c.items).toEqual([
      { kind: "vector", bytes: "100100010000e8070000f40301", expect: ["! TS EAEAAQAA6AcAAPQDAQ=="] },
    ]);
  });

  it("rejects a vector line without its bytes", () => {
    expect(() => parseGolden("bad.txt", "line: ! TS AAAA")).toThrow(/without bytes/);
  });
});

// Every transcript of the dio golden directory must load: a file the reader
// cannot read would fail the whole suite at collection time.
const allFiles = import.meta.glob<string>("../../../protocol/golden/*.txt", {
  query: "?raw",
  import: "default",
  eager: true,
});

describe("parseGolden: the whole golden directory", () => {
  const entries = Object.entries(allFiles);

  it("finds the 25 transcripts", () => {
    expect(entries.length).toBeGreaterThanOrEqual(25);
  });

  it.each(entries.map(([path, text]) => [path.split("/").pop() as string, text]))(
    "%s is read without failing and has cases",
    (name, text) => {
      expect(parseGolden(name, text).length).toBeGreaterThan(0);
    },
  );
});
