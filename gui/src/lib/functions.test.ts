import { describe, expect, it } from "vitest";
import {
  CONTROL_KINDS,
  controlKindOf,
  kindName,
  normalizeHex,
  shiftStateText,
  signalsText,
  toInstanceUi,
  type WireFnInstance,
} from "./functions";

describe("kind names", () => {
  it("reads the kind the backend serializes: a name, or the name an unknown kind carries", () => {
    expect(kindName("shift_in")).toBe("shift_in");
    expect(kindName({ unknown: "x_future" })).toBe("x_future");
  });
});

describe("the signals column", () => {
  it("is the cli's map fn vocabulary: <signal>=GP<n>, in the order of the map", () => {
    expect(
      signalsText([
        { signal: "clk", pin: 10 },
        { signal: "data", pin: 11 },
        { signal: "load", pin: 12 },
      ]),
    ).toBe("clk=GP10 data=GP11 load=GP12");
    expect(signalsText([{ signal: "out", pin: 7 }])).toBe("out=GP7");
    expect(signalsText([])).toBe("");
  });
});

describe("which instances the controls drive", () => {
  it("maps each kind to the kind of control that drives it, clk_count to clk and the shift registers to shift", () => {
    expect(controlKindOf("pwm")).toBe("pwm");
    expect(controlKindOf("servo")).toBe("servo");
    expect(controlKindOf("clk")).toBe("clk");
    expect(controlKindOf("clk_count")).toBe("clk");
    expect(controlKindOf("shift_in")).toBe("shift");
    expect(controlKindOf("shift_in_per")).toBe("shift");
    expect(controlKindOf("shift_out")).toBe("shift");
  });

  it("has no set, start or stop control for the bus kinds (the Buses tab has theirs) and the kinds it does not know", () => {
    for (const kind of ["spi", "i2c", "uart", "shift_out_per", "x_future"]) {
      expect(controlKindOf(kind), kind).toBeNull();
    }
  });

  it("offers shift next to pwm, servo and clk", () => {
    expect([...CONTROL_KINDS]).toEqual(["pwm", "servo", "clk", "shift"]);
  });
});

describe("a row of the instance table", () => {
  it("carries the id, the kind, the signals as text, whether it runs and what drives it", () => {
    const wire: WireFnInstance = {
      id: "keyp",
      kind: "shift_in_per",
      signals: [
        { signal: "clk", pin: 14 },
        { signal: "data", pin: 15 },
      ],
      running: true,
    };
    expect(toInstanceUi(wire)).toEqual({
      id: "keyp",
      kind: "shift_in_per",
      signals: "clk=GP14 data=GP15",
      signalPins: [
        { signal: "clk", pin: 14 },
        { signal: "data", pin: 15 },
      ],
      running: true,
      control: "shift",
    });
  });

  it("carries the stored settings of the map only where the row has them", () => {
    const base = { id: "a0", kind: "servo", signals: [{ signal: "out", pin: 8 }], running: false };
    const withSettings = toInstanceUi({ ...base, autostart: true, period_ns: 15_000_000 });
    expect([withSettings.autostart, withSettings.periodNs, withSettings.buf]).toEqual([true, 15_000_000, undefined]);
    const bufOnly = toInstanceUi({ ...base, kind: "uart", buf: 0 });
    expect([bufOnly.autostart, bufOnly.periodNs, bufOnly.buf]).toEqual([undefined, undefined, 0]);
    const none = toInstanceUi(base);
    expect(Object.keys(none)).not.toContain("autostart");
    expect(Object.keys(none)).not.toContain("periodNs");
    expect(Object.keys(none)).not.toContain("buf");
  });

  it("keeps an unknown kind visible but without controls", () => {
    expect(toInstanceUi({ id: "f0", kind: { unknown: "x_future" }, signals: [], running: false })).toEqual({
      id: "f0",
      kind: "x_future",
      signals: "",
      signalPins: [],
      running: false,
      control: null,
    });
  });
});

describe("a shift value typed by the user", () => {
  it("is 0x and hex digits, with the prefix added when it is left out", () => {
    expect(normalizeHex("0xABCD")).toBe("0xABCD");
    expect(normalizeHex("  abcd ")).toBe("0xabcd");
    expect(normalizeHex("0X1f")).toBe("0x1f");
  });

  it("is refused when it is empty or not hex", () => {
    for (const bad of ["", "  ", "0x", "0xZZ", "12G", "1 2", "-1", "0x0x1"]) {
      expect(normalizeHex(bad), bad).toBeNull();
    }
  });
});

describe("the state line of a shift register", () => {
  it("says the value of an output as the shadow it holds", () => {
    expect(shiftStateText("leds0", { running: true, bits: 16, value: "0xABCD", shadow: true })).toBe(
      "leds0: running · 0xABCD (16 bit, shadow)",
    );
  });

  it("says the value an input shows now", () => {
    expect(shiftStateText("keys0", { running: false, bits: 8, value: "0xA5", shadow: false })).toBe(
      "keys0: stopped · 0xA5 (8 bit)",
    );
  });

  it("says a running capture is read with shift read, not shown", () => {
    expect(shiftStateText("keyp", { running: true, bits: null, value: null, shadow: false })).toBe(
      "keyp: running · capturing (samples come with shift read and the event stream)",
    );
  });
});
