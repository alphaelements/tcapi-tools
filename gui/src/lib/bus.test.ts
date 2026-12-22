import { describe, expect, it } from "vitest";
import {
  busKindOf,
  bytesAscii,
  bytesHex,
  i2cCfgFrom,
  i2cLimitsText,
  i2cXferFrom,
  parseBytes,
  spiCfgFrom,
  spiLimitsText,
  spiXferFrom,
  uartCfgFrom,
  uartLimitsText,
  uartSendFrom,
  xferText,
} from "./bus";

describe("which instances have an operation panel", () => {
  it("is spi, i2c and uart", () => {
    expect(busKindOf("spi")).toBe("spi");
    expect(busKindOf("i2c")).toBe("i2c");
    expect(busKindOf("uart")).toBe("uart");
    expect(busKindOf("pwm")).toBeNull();
    expect(busKindOf("shift_out")).toBeNull();
  });
});

describe("bytes typed as hex", () => {
  it("reads pairs of digits with or without separators and 0x prefixes", () => {
    expect(parseBytes("a5 5a")).toEqual({ bytes: [0xa5, 0x5a] });
    expect(parseBytes("0xA5, 0x5a")).toEqual({ bytes: [0xa5, 0x5a] });
    expect(parseBytes("a55a9f")).toEqual({ bytes: [0xa5, 0x5a, 0x9f] });
    expect(parseBytes("")).toEqual({ bytes: [] });
    expect(parseBytes("  ")).toEqual({ bytes: [] });
  });

  it("refuses an odd number of digits and anything that is not hex", () => {
    expect(parseBytes("a5 5")).toEqual({ error: "5 is not whole bytes: use two hex digits for each byte" });
    expect(parseBytes("a5 zz")).toEqual({ error: "zz is not hex" });
    expect(parseBytes("0x")).toEqual({ error: "0x is not hex" });
  });

  it("shows bytes as hex pairs and as text with dots for what does not print", () => {
    expect(bytesHex([0xa5, 0x05])).toBe("a5 05");
    expect(bytesHex([])).toBe("");
    expect(bytesAscii([0x48, 0x69, 0x00, 0x7f, 0x20])).toBe("Hi.. ");
  });
});

describe("spi configuration", () => {
  const blank = { mode: "", hz: "", bits: "", order: "", csPol: "", csSetupNs: "", csHoldNs: "", sample: "" } as const;

  it("leaves a blank field out so the device keeps its default", () => {
    expect(spiCfgFrom(blank)).toEqual({
      cfg: { mode: null, hz: null, bits: null, order: null, cs_pol: null, cs_setup_ns: null, cs_hold_ns: null, sample: null },
    });
  });

  it("takes the numbers typed, decimal or 0x, and the words", () => {
    expect(spiCfgFrom({ ...blank, mode: "3", hz: "0x7a120", bits: "12", order: "lsb", csPol: "high", csSetupNs: "5000", sample: "0" })).toEqual({
      cfg: { mode: 3, hz: 500000, bits: 12, order: "lsb", cs_pol: "high", cs_setup_ns: 5000, cs_hold_ns: null, sample: 0 },
    });
  });

  it("names the field that is not a whole number", () => {
    expect(spiCfgFrom({ ...blank, hz: "1.5" })).toEqual({ error: "hz must be a whole number" });
    expect(spiCfgFrom({ ...blank, mode: "-1" })).toEqual({ error: "mode must be a whole number" });
    expect(spiCfgFrom({ ...blank, csHoldNs: "x" })).toEqual({ error: "cs hold must be a whole number" });
  });
});

describe("spi transfer", () => {
  it("sends the bytes and how many to read back, the chip select when it is typed", () => {
    expect(spiXferFrom({ cs: "1", tx: "a5 5a", rx: "2" })).toEqual({ cs: 1, tx: [0xa5, 0x5a], rx: 2 });
    expect(spiXferFrom({ cs: "", tx: "9f", rx: "" })).toEqual({ cs: null, tx: [0x9f], rx: null });
    expect(spiXferFrom({ cs: "", tx: "", rx: "3" })).toEqual({ cs: null, tx: [], rx: 3 });
  });

  it("needs something to send or to read, and good numbers", () => {
    expect(spiXferFrom({ cs: "", tx: "", rx: "" })).toEqual({ error: "give bytes to send (tx), bytes to read (rx), or both" });
    expect(spiXferFrom({ cs: "x", tx: "01", rx: "" })).toEqual({ error: "chip select must be a whole number" });
    expect(spiXferFrom({ cs: "", tx: "0", rx: "" })).toEqual({ error: "0 is not whole bytes: use two hex digits for each byte" });
  });
});

describe("i2c", () => {
  it("configures with the numbers typed and pull-ups as a choice", () => {
    expect(i2cCfgFrom({ hz: "400000", pullup: "off", stretchMs: "" })).toEqual({ cfg: { hz: 400000, pullup: false, stretch_ms: null } });
    expect(i2cCfgFrom({ hz: "", pullup: "", stretchMs: "50" })).toEqual({ cfg: { hz: null, pullup: null, stretch_ms: 50 } });
    expect(i2cCfgFrom({ hz: "fast", pullup: "", stretchMs: "" })).toEqual({ error: "hz must be a whole number" });
  });

  it("reads count bytes, writes bytes, or writes and reads after a repeated start", () => {
    expect(i2cXferFrom({ op: "read", addr: "0x50", tx: "", rx: "2", unstick: false })).toEqual({
      op: "read", addr: 0x50, tx: [], rx: 2, unstick: false,
    });
    expect(i2cXferFrom({ op: "write", addr: "80", tx: "10 aa", rx: "ignored", unstick: true })).toEqual({
      op: "write", addr: 80, tx: [0x10, 0xaa], rx: null, unstick: true,
    });
    expect(i2cXferFrom({ op: "write_read", addr: "0x50", tx: "10", rx: "3", unstick: false })).toEqual({
      op: "write_read", addr: 0x50, tx: [0x10], rx: 3, unstick: false,
    });
  });

  it("refuses an address outside the 7-bit range of i2c caps before sending", () => {
    const at = (addr: string, range?: { min: number; max: number }) =>
      i2cXferFrom({ op: "read", addr, tx: "", rx: "1", unstick: false }, range);
    expect(at("0x07")).toEqual({ error: "address 0x07 is outside 0x08 to 0x77" });
    expect(at("0x08")).toMatchObject({ addr: 0x08 });
    expect(at("0x77")).toMatchObject({ addr: 0x77 });
    expect(at("0x78")).toEqual({ error: "address 0x78 is outside 0x08 to 0x77" });
    expect(at("256")).toEqual({ error: "address 0x100 is outside 0x08 to 0x77" });
    // The device's own limits from `i2c caps` win over the default.
    expect(at("0x03", { min: 0x03, max: 0x7f })).toMatchObject({ addr: 3 });
    expect(at("0x7f", { min: 0x03, max: 0x7f })).toMatchObject({ addr: 0x7f });
    expect(at("0x80", { min: 0x03, max: 0x7f })).toEqual({ error: "address 0x80 is outside 0x03 to 0x7f" });
  });

  it("asks for what each operation needs", () => {
    expect(i2cXferFrom({ op: "read", addr: "", tx: "", rx: "1", unstick: false })).toEqual({ error: "address must be a whole number" });
    expect(i2cXferFrom({ op: "read", addr: "0x50", tx: "", rx: "", unstick: false })).toEqual({ error: "give the number of bytes to read (rx)" });
    expect(i2cXferFrom({ op: "write", addr: "0x50", tx: "", rx: "", unstick: false })).toEqual({ error: "give bytes to write (tx)" });
    expect(i2cXferFrom({ op: "write_read", addr: "0x50", tx: "10", rx: "", unstick: false })).toEqual({ error: "give the number of bytes to read (rx)" });
  });
});

describe("uart", () => {
  it("configures with a baud rate and a format, blank for the default", () => {
    expect(uartCfgFrom({ baud: "9600", format: "" })).toEqual({ cfg: { baud: 9600, format: null } });
    expect(uartCfgFrom({ baud: "", format: "8n1" })).toEqual({ cfg: { baud: null, format: "8n1" } });
    expect(uartCfgFrom({ baud: "9 600", format: "" })).toEqual({ error: "baud must be a whole number" });
  });

  it("sends hex bytes or the UTF-8 bytes of a text", () => {
    expect(uartSendFrom({ mode: "hex", data: "48 69" })).toEqual({ tx: [0x48, 0x69] });
    expect(uartSendFrom({ mode: "text", data: "Hi\n" })).toEqual({ tx: [0x48, 0x69, 0x0a] });
    expect(uartSendFrom({ mode: "text", data: "é" })).toEqual({ tx: [0xc3, 0xa9] });
    expect(uartSendFrom({ mode: "hex", data: "" })).toEqual({ error: "give bytes to send" });
    expect(uartSendFrom({ mode: "text", data: "" })).toEqual({ error: "give bytes to send" });
  });
});

describe("a transfer's answer as one line", () => {
  it("names the bytes written and read, with the data as hex, and says when the bus was freed", () => {
    expect(xferText({ wrote: 1, len: 3, data: [0xaa, 0xbb, 0xcc], unstuck: false })).toBe("wrote=1 len=3 data=aa bb cc");
    expect(xferText({ wrote: null, len: 0, data: [], unstuck: false })).toBe("len=0");
    expect(xferText({ wrote: 1, len: 0, data: [], unstuck: true })).toBe("wrote=1 len=0 (the bus was freed first)");
  });
});

describe("the limits of a controller as one line", () => {
  it("states what spi caps answered", () => {
    expect(spiLimitsText({ freq_hz_min: 1000, freq_hz_max: 18750000, mode_max: 3, bits_min: 1, bits_max: 32, cs_max: 4, cs_delay_max_ns: 1000000, xfer_max: 256 })).toBe(
      "clock 1000 to 18750000 Hz, mode 0 to 3, word 1 to 32 bits, up to 4 chip selects, CS time up to 1000000 ns, frame up to 256 bytes",
    );
  });

  it("states what i2c caps answered", () => {
    expect(i2cLimitsText({ freq_hz_min: 10000, freq_hz_max: 1000000, addr_min: 8, addr_max: 119, write_max: 128, read_max: 128, stretch_ms_min: 1, stretch_ms_max: 100 })).toBe(
      "clock 10000 to 1000000 Hz, address 0x08 to 0x77, write up to 128 bytes, read up to 128 bytes, stretch limit 1 to 100 ms",
    );
  });

  it("states what uart caps answered", () => {
    expect(uartLimitsText({ baud_min: 300, baud_max: 1000000, baud_default: 115200, format: "8n1", send_max: 256, rx_ring: 256 })).toBe(
      "baud 300 to 1000000 (default 115200), format 8n1, send up to 256 bytes, receive ring 256 bytes",
    );
  });
});
