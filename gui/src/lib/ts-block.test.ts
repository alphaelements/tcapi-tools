import { describe, expect, it } from "vitest";
import {
  base64Decode,
  base64Encode,
  decodeTsLine,
  decodeTsBlock,
  encodeTsBlock,
  type TsBlock,
} from "./ts-block";
import { parseGolden } from "./golden";

const vectorFile = import.meta.glob<string>("../../../protocol/golden/xfer-events.txt", {
  query: "?raw",
  import: "default",
  eager: true,
});
const vectors = parseGolden("xfer-events.txt", Object.values(vectorFile)[0]).flatMap((c) =>
  c.items.flatMap((i) => (i.kind === "vector" ? [{ title: c.title, bytes: i.bytes, line: i.expect[0] }] : [])),
);

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("the codec vectors of xfer-events.txt", () => {
  it("has the vectors", () => {
    expect(vectors.length).toBeGreaterThanOrEqual(10);
  });

  it.each(vectors.map((v) => [v.title, v]))("%s: bytes decode and encode back to themselves", (_t, v) => {
    const block = decodeTsBlock(hexToBytes(v.bytes));
    expect(bytesToHex(encodeTsBlock(block))).toBe(v.bytes);
  });

  it.each(vectors.map((v) => [v.title, v]))("%s: the push line is base64 of the bytes", (_t, v) => {
    expect(base64Encode(hexToBytes(v.bytes))).toBe(`${v.line.slice("! TS ".length)}`);
    expect(bytesToHex(base64Decode(v.line.slice("! TS ".length)))).toBe(v.bytes);
    expect(bytesToHex(encodeTsBlock(decodeTsLine(v.line)))).toBe(v.bytes);
  });
});

describe("decodeTsBlock", () => {
  it("reads flags, loss and the times of the events", () => {
    const block = decodeTsBlock(hexToBytes("1206000100023200000501"));
    expect(block).toEqual({
      seq: 6,
      stall: false,
      end: true,
      lost: 2n,
      kind: 0,
      time0: 50n,
      pins0: 0,
      events: [{ ticks: 55n, inputs: 1 }],
    } satisfies TsBlock);
  });

  it("refuses a block whose length does not match its count", () => {
    expect(() => decodeTsBlock(hexToBytes("100100020000e8070000f40301"))).toThrow(/ends inside/);
    expect(() => decodeTsBlock(hexToBytes("100100010000e8070000f4030100"))).toThrow(/follow/);
  });

  it("refuses a reserved change byte and an unknown version", () => {
    expect(() => decodeTsBlock(hexToBytes("100100010000e8070000f40340"))).toThrow(/change/);
    expect(() => decodeTsBlock(hexToBytes("200100000000000000"))).toThrow(/version/);
  });

  it("refuses a line that is not a ! TS line", () => {
    expect(() => decodeTsLine("! INPUT in=0x1 t=3")).toThrow(/! TS/);
  });
});
