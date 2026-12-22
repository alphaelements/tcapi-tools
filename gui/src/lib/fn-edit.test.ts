import { describe, expect, it } from "vitest";
import {
  draftFromInstance,
  editableKinds,
  flaggedByDevice,
  newDraft,
  ownedPins,
  parsePins,
  pinMapForInstances,
  pinsText,
  toWireEdit,
  validateDrafts,
  type FnDraft,
} from "./fn-edit";
import type { FnInstanceUi } from "./functions";
import { PIN_MAP_DEFAULT } from "./pinmap";
import type { FnKindUi, KindUsageUi } from "../store/store";

const DIO = 0x0c7fffff;

const KINDS: FnKindUi[] = [
  { kind: "spi", version: 1, signals: ["sck", "mosi", "miso", "cs"], pins: DIO, limits: [["cs_max", "4"], ["freq_hz_max", "18750000"], ["burst_buf", "8192"]] },
  { kind: "i2c", version: 1, signals: ["sda", "scl"], pins: DIO, limits: [["addr_max", "119"]] },
  { kind: "pwm", version: 1, signals: ["out"], pins: 0x007fffff, limits: [["period_ns_default", "20000000"]] },
  { kind: "servo", version: 1, signals: ["out"], pins: 0x007fffff, limits: [["period_ns_default", "20000000"]] },
  { kind: "x_future", version: 1, signals: ["a"], pins: DIO, limits: [] },
];
const USAGE: KindUsageUi[] = [
  { kind: "spi", left: 1, bufUsed: 0, bufTotal: 192 },
  { kind: "i2c", left: 1, bufUsed: 0, bufTotal: 192 },
  { kind: "pwm", left: 2, bufUsed: 0, bufTotal: 192 },
];

function draft(patch: Partial<FnDraft> & Pick<FnDraft, "id" | "kind">): FnDraft {
  return { pinText: {}, ...patch };
}

describe("pin text", () => {
  it("reads GP numbers, bare numbers and lists, and names the tokens that are not pins", () => {
    expect(parsePins("GP5, 6 gp7")).toEqual({ pins: [5, 6, 7], bad: [] });
    expect(parsePins("")).toEqual({ pins: [], bad: [] });
    expect(parsePins("GP5, x1, GP123")).toEqual({ pins: [5], bad: ["x1", "GP123"] });
  });

  it("writes pins back as a GP list", () => {
    expect(pinsText([5, 6])).toBe("GP5, GP6");
    expect(pinsText([])).toBe("");
  });
});

describe("the kinds the editor offers", () => {
  it("are the kinds it knows that the device announces", () => {
    expect(editableKinds(KINDS).map((k) => k.kind)).toEqual(["spi", "i2c", "pwm", "servo"]);
  });
});

describe("a new instance", () => {
  it("takes the first free id of its kind (underscores dropped) and no pins", () => {
    expect(newDraft("spi", [])).toEqual({ id: "spi0", kind: "spi", pinText: {} });
    const taken = [draft({ id: "spi0", kind: "spi" }), draft({ id: "spi1", kind: "spi" })];
    expect(newDraft("spi", taken).id).toBe("spi2");
    expect(newDraft("shift_in_per", []).id).toBe("shiftinper0");
  });
});

describe("validation against caps fn and map usage", () => {
  const ok = draft({ id: "s0", kind: "spi", pinText: { sck: "GP2", mosi: "GP3", miso: "GP4", cs: "GP5, GP6" } });

  it("accepts a well formed instance", () => {
    expect(validateDrafts([ok], KINDS, USAGE, [])).toEqual([]);
  });

  it("refuses an id the device would not read, and a duplicate id", () => {
    const issues = validateDrafts(
      [draft({ id: "Bad-Id", kind: "pwm", pinText: { out: "GP7" } }), draft({ id: "p", kind: "pwm", pinText: { out: "GP8" } }), draft({ id: "p", kind: "pwm", pinText: { out: "GP9" } })],
      KINDS,
      USAGE,
      null,
    );
    expect(issues.map((i) => [i.id, i.field])).toEqual([["Bad-Id", "id"], ["p", "id"]]);
    expect(issues[1].message).toContain("used by another instance");
  });

  it("shows a pin two instances claim, naming the first owner", () => {
    const other = draft({ id: "i0", kind: "i2c", pinText: { sda: "GP3", scl: "GP9" } });
    const issues = validateDrafts([ok, other], KINDS, USAGE, []);
    expect(issues).toEqual([{ id: "i0", field: "sda", message: "GP3 is already used by s0.mosi." }]);
  });

  it("shows a pin the same instance lists twice", () => {
    const twice = draft({ id: "s0", kind: "spi", pinText: { sck: "GP2", mosi: "GP2" } });
    expect(validateDrafts([twice], KINDS, USAGE, [])[0].message).toBe("GP2 is already used by s0.sck.");
  });

  it("refuses a pin the kind cannot use or that is not a digital pin", () => {
    const issues = validateDrafts(
      [draft({ id: "p0", kind: "pwm", pinText: { out: "GP26" } }), draft({ id: "p1", kind: "pwm", pinText: { out: "GP24" } })],
      KINDS,
      USAGE,
      [],
    );
    expect(issues.map((i) => i.message)).toEqual(["pwm cannot use GP26.", "GP24 is not a digital I/O pin."]);
  });

  it("refuses text that is not a pin, and an instance with no pin at all", () => {
    const issues = validateDrafts(
      [draft({ id: "p0", kind: "pwm", pinText: { out: "GPx" } }), draft({ id: "p1", kind: "pwm", pinText: {} })],
      KINDS,
      USAGE,
      [],
    );
    expect(issues).toEqual([
      { id: "p0", field: "out", message: "GPx is not a pin." },
      { id: "p0", field: "pins", message: "p0 needs at least one pin." },
      { id: "p1", field: "pins", message: "p1 needs at least one pin." },
    ]);
  });

  it("limits the chip selects to cs_max", () => {
    const many = draft({ id: "s0", kind: "spi", pinText: { sck: "GP2", cs: "GP5, GP6, GP7, GP8, GP9" } });
    expect(validateDrafts([many], KINDS, USAGE, [])[0].message).toBe("spi cs takes at most 4 pins.");
    const two = draft({ id: "p0", kind: "pwm", pinText: { out: "GP7, GP8" } });
    expect(validateDrafts([two], KINDS, USAGE, [])[0].message).toBe("pwm out takes at most 1 pin.");
  });

  it("refuses a kind the device does not offer and a signal the kind does not have", () => {
    const issues = validateDrafts(
      [draft({ id: "x0", kind: "uart", pinText: { tx: "GP9" } }), draft({ id: "i0", kind: "i2c", pinText: { sda: "GP9", sck: "GP10" } })],
      KINDS,
      USAGE,
      [],
    );
    expect(issues.map((i) => i.message)).toEqual([
      "The device does not offer the function kind uart.",
      "i2c has no signal sck (it has sda, scl).",
    ]);
  });

  it("checks the range of the period and the buffer", () => {
    const issues = validateDrafts(
      [
        draft({ id: "p0", kind: "pwm", pinText: { out: "GP7" }, periodText: "0" }),
        draft({ id: "s1", kind: "spi", pinText: { sck: "GP10" }, bufText: "999" }),
      ],
      KINDS,
      USAGE,
      null,
    );
    expect(issues.map((i) => [i.id, i.field])).toEqual([
      ["p0", "periodNs"],
      ["s1", "bufKb"],
    ]);
    expect(issues[1].message).toBe("The buffer must be a whole number of KB, 1 to 192.");
  });

  it("lets a setting the device stored for a kind without a field in the editor go back as read", () => {
    // `map fn` reads back autostart, period and buffer for the kinds that have them (and any value
    // that is not the default): they are the device's own, so the kind does not refuse them.
    const stored = [
      draft({ id: "s0", kind: "spi", pinText: { sck: "GP2" }, autostart: true, bufText: "4" }),
      draft({ id: "p0", kind: "pwm", pinText: { out: "GP7" }, autostart: false, periodText: "1000", bufText: "4" }),
    ];
    expect(validateDrafts(stored, KINDS, USAGE, null)).toEqual([]);
  });

  it("checks how many of a kind fit next to the instances the device runs", () => {
    const two = [
      draft({ id: "s0", kind: "spi", pinText: { sck: "GP2" } }),
      draft({ id: "s1", kind: "spi", pinText: { sck: "GP3" } }),
      draft({ id: "s2", kind: "spi", pinText: { sck: "GP4" } }),
    ];
    // left=1 next to none of its own running: room for one.
    expect(validateDrafts(two, KINDS, USAGE, []).map((i) => i.id)).toEqual(["s1", "s2"]);
    // One spi already runs: it frees its place when the draft keeps it.
    expect(validateDrafts(two, KINDS, USAGE, ["spi"]).map((i) => i.id)).toEqual(["s2"]);
    // Without knowing what runs the capacity is not checked.
    expect(validateDrafts(two, KINDS, USAGE, null)).toEqual([]);
  });
});

describe("what the backend is sent", () => {
  it("names the signals in the order of caps fn, a sole signal as pin, and leaves unset keys null", () => {
    const wire = toWireEdit(
      draft({ id: "s0", kind: "spi", pinText: { cs: "GP5, GP6", mosi: "GP3", sck: "GP2" } }),
      KINDS,
    );
    expect(wire).toEqual({
      id: "s0",
      kind: "spi",
      signals: [
        { signal: "sck", pins: [2] },
        { signal: "mosi", pins: [3] },
        { signal: "cs", pins: [5, 6] },
      ],
      autostart: null,
      period_ns: null,
      buf_kb: null,
    });
    const servo = toWireEdit(
      draft({ id: "sv", kind: "servo", pinText: { out: "GP9" }, autostart: true, periodText: "20000000", bufText: "" }),
      KINDS,
    );
    expect(servo.signals).toEqual([{ signal: "pin", pins: [9] }]);
    expect(servo).toMatchObject({ autostart: true, period_ns: 20000000, buf_kb: null });
  });
});

describe("the instances the device runs", () => {
  const row = (patch: Partial<FnInstanceUi> & Pick<FnInstanceUi, "id" | "kind">): FnInstanceUi => ({
    signals: "",
    signalPins: [],
    running: false,
    control: null,
    ...patch,
  });

  it("become drafts with a pin list per signal", () => {
    const d = draftFromInstance(
      row({ id: "s0", kind: "spi", signalPins: [{ signal: "sck", pin: 2 }, { signal: "cs", pin: 5 }, { signal: "cs", pin: 6 }] }),
    );
    expect(d).toEqual({ id: "s0", kind: "spi", pinText: { sck: "GP2", cs: "GP5, GP6" } });
  });

  it("start from the settings the device reads back: autostart, period and buffer as stored", () => {
    const servo = draftFromInstance(
      row({ id: "sv", kind: "servo", signalPins: [{ signal: "out", pin: 8 }], autostart: true, periodNs: 15_000_000 }),
    );
    expect(servo).toEqual({ id: "sv", kind: "servo", pinText: { out: "GP8" }, autostart: true, periodText: "15000000" });
    const spi = draftFromInstance(
      row({ id: "s0", kind: "spi", signalPins: [{ signal: "sck", pin: 2 }], autostart: false, buf: 4 }),
    );
    expect(spi).toEqual({ id: "s0", kind: "spi", pinText: { sck: "GP2" }, autostart: false, bufText: "4" });
  });

  it("leave a setting the row does not have at the draft default, and show a stored 0 as an empty field", () => {
    const plain = draftFromInstance(row({ id: "p0", kind: "pwm", signalPins: [{ signal: "out", pin: 7 }] }));
    expect(plain).toEqual({ id: "p0", kind: "pwm", pinText: { out: "GP7" } });
    const zeros = draftFromInstance(
      row({ id: "u0", kind: "uart", signalPins: [{ signal: "tx", pin: 9 }], periodNs: 0, buf: 0 }),
    );
    expect(zeros.periodText).toBe("");
    expect(zeros.bufText).toBe("");
    // A stored 0 is "unset": no issue is raised for it, and it goes back to the device as no key.
    const servo = draftFromInstance(
      row({ id: "sv", kind: "servo", signalPins: [{ signal: "out", pin: 8 }], autostart: true, periodNs: 0 }),
    );
    expect(validateDrafts([servo], KINDS, USAGE, [])).toEqual([]);
    expect(toWireEdit(servo, KINDS)).toMatchObject({ autostart: true, period_ns: null, buf_kb: null });
  });

  it("are read from the rows alone, one draft per instance in the order of the map", () => {
    const rows = [
      row({ id: "sv", kind: "servo", signalPins: [{ signal: "out", pin: 9 }], autostart: true }),
      row({ id: "p0", kind: "pwm", signalPins: [{ signal: "out", pin: 7 }] }),
    ];
    expect(rows.map(draftFromInstance).map((d) => d.id)).toEqual(["sv", "p0"]);
  });
});

describe("the pins of the map around the instances", () => {
  it("collects the pins every instance claims", () => {
    const owned = ownedPins([draft({ id: "s0", kind: "spi", pinText: { sck: "GP2", cs: "GP5, GP6" } })]);
    expect(owned).toBe((1 << 2) | (1 << 5) | (1 << 6));
  });

  it("puts a pin an instance owns (or just owned) back to the device default, others as they are", () => {
    const map = { ...PIN_MAP_DEFAULT, direction: 0b111, pull_down: DIO & ~0b111 & ~(1 << 9), pull_up: 1 << 9, edge: DIO & ~0b111, out_default: 0b001, out_polarity: 0b010 };
    const got = pinMapForInstances(map, (1 << 1) | (1 << 9));
    // GP1 was an output with polarity: now the default input; GP9 a pull-up input: default too.
    expect(got.direction).toBe(0b101);
    expect(got.out_polarity).toBe(0);
    expect(got.out_default).toBe(0b001);
    expect(got.pull_up).toBe(0);
    expect(got.pull_down & ((1 << 1) | (1 << 9))).toBe((1 << 1) | (1 << 9));
    expect(got.edge & ((1 << 1) | (1 << 9))).toBe((1 << 1) | (1 << 9));
    // GP0 and GP2 are untouched.
    expect(got.edge & 0b101).toBe(0);
  });
});

describe("the instances a device diagnostic names", () => {
  const ids = ["spi0", "pwm0", "pwm1", "uart0"];

  it("reads fn=<id> of a continuation line and owner=fn.<id> of a pin conflict", () => {
    const text = [
      "device error: NO_RESOURCE (not enough of a resource)",
      "  fn=spi0 resource=dma need=2 have=0 reason=no_dma",
      "  pin=7 owner=fn.pwm0",
    ].join("\n");
    expect([...flaggedByDevice(text, ids)].sort()).toEqual(["pwm0", "spi0"]);
  });

  it("reads the fn= of a refused commit on one line", () => {
    expect([...flaggedByDevice("device error: BUSY fn=uart0", ids)]).toEqual(["uart0"]);
  });

  it("names only instances of the draft and whole ids, not a part of one", () => {
    expect(flaggedByDevice("  fn=spi1 resource=dma", ids).size).toBe(0);
    expect(flaggedByDevice("  fn=spi01 resource=dma", ids).size).toBe(0);
    expect(flaggedByDevice("  fn=spi0-x resource=dma", ids).size).toBe(0);
    expect(flaggedByDevice("  pin=7 owner=fn.pwm10", ids).size).toBe(0);
    expect(flaggedByDevice("  pin=7 owner=pwm0", ids).size).toBe(0);
  });

  it("flags nothing for no diagnostic, or for the editor's own list of issues", () => {
    expect(flaggedByDevice(null, ids).size).toBe(0);
    expect(flaggedByDevice("Fix the function instance settings before applying:\n  pwm0: GP7 is already used by pwm1.out.", ids).size).toBe(0);
  });
});
