import { describe, expect, it } from "vitest";
import { editDraftItems } from "./mock-draft";
import { PIN_MAP_DEFAULT, stageLines } from "./pinmap";
import { VALID_DIO_MASK } from "./pins";
import type { WireFnEdit } from "./fn-edit";

const spi: WireFnEdit = {
  id: "s0",
  kind: "spi",
  signals: [
    { signal: "sck", pins: [2] },
    { signal: "mosi", pins: [3] },
    { signal: "miso", pins: [4] },
    { signal: "cs", pins: [5, 6] },
  ],
  autostart: null,
  period_ns: null,
  buf_kb: null,
};

describe("the draft of an edited map (the twin of the SDK's MapDocument::to_draft)", () => {
  it("lists no pin of an unchanged map and one section per instance after an empty item", () => {
    expect(editDraftItems(PIN_MAP_DEFAULT, [spi])).toEqual([
      "version=3",
      "[pins]",
      "",
      "[fn.s0]",
      "kind=spi",
      "sck=GP2",
      "mosi=GP3",
      "miso=GP4",
      "cs=GP5,GP6",
    ]);
  });

  it("states a pin that differs from an unlisted pin, as an output or an input", () => {
    const map = {
      ...PIN_MAP_DEFAULT,
      direction: 0b11,
      out_default: 0b01,
      out_polarity: 0b10,
      pull_down: VALID_DIO_MASK & ~0b111 & ~(1 << 9),
      pull_up: 1 << 9,
      in_polarity: 1 << 3,
      edge: VALID_DIO_MASK & ~0b11 & ~(1 << 9),
    };
    const items = editDraftItems(map, []);
    expect(items).toEqual([
      "version=3",
      "[pins]",
      "GP0=dir=out,def=true",
      "GP1=dir=out,invert=true",
      "GP2=dir=in,pull=none,edge=true",
      "GP3=dir=in,pull=down,edge=true,invert=true",
      "GP9=dir=in,pull=up,edge=false",
    ]);
  });

  it("writes the optional keys in the order of the SDK: kind, autostart, period_ns, buf, then the pins", () => {
    const servo: WireFnEdit = {
      id: "sv0",
      kind: "servo",
      signals: [{ signal: "pin", pins: [9] }],
      autostart: true,
      period_ns: 20_000_000,
      buf_kb: 4,
    };
    expect(editDraftItems(PIN_MAP_DEFAULT, [servo]).slice(3)).toEqual([
      "[fn.sv0]",
      "kind=servo",
      "autostart=true",
      "period_ns=20000000",
      "buf=4",
      "pin=GP9",
    ]);
  });

  it("packs into the rows of map stage like the SDK", () => {
    const lines = stageLines(editDraftItems(PIN_MAP_DEFAULT, [spi]));
    expect(lines).toEqual([
      "map stage count=1",
      "map stage row=0 of=1 data=version=3;[pins];;[fn.s0];kind=spi;sck=GP2;mosi=GP3;miso=GP4;cs=GP5,GP6",
    ]);
  });
});
