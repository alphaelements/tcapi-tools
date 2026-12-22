import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();
vi.mock("../lib/tauri", () => ({ invoke: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args) }));

import { BusStore } from "./bus-store";

const texts = () => BusStore.get().log.map((e) => `${e.dir} ${e.instance} ${e.text}`);

beforeEach(() => {
  invokeMock.mockReset();
  BusStore.reset();
});

describe("spi", () => {
  it("sends the configuration typed and logs the values the controller keeps", async () => {
    invokeMock.mockResolvedValue({ hz: 986842, half_period_ns: 507, cs_setup_ns: 1520, cs_hold_ns: 507 });
    await BusStore.spiCfg("s0", { mode: "0", hz: "1000000", bits: "", order: "", csPol: "", csSetupNs: "", csHoldNs: "", sample: "" });
    expect(invokeMock).toHaveBeenCalledWith("spi_cfg", {
      id: "s0",
      cfg: { mode: 0, hz: 1000000, bits: null, order: null, cs_pol: null, cs_setup_ns: null, cs_hold_ns: null, sample: null },
    });
    expect(texts()).toEqual(["info s0 spi cfg: hz=986842 half_period_ns=507 cs_setup_ns=1520 cs_hold_ns=507"]);
  });

  it("sends bytes as numbers and logs what went out and what came back", async () => {
    invokeMock.mockResolvedValue({ wrote: null, len: 2, data: [0xa5, 0x5a], unstuck: false });
    await BusStore.spiXfer("s0", { cs: "1", tx: "a5 5a", rx: "2" });
    expect(invokeMock).toHaveBeenCalledWith("spi_xfer", { id: "s0", cs: 1, tx: [0xa5, 0x5a], rx: 2 });
    expect(texts()).toEqual(["tx s0 a5 5a", "info s0 spi xfer: len=2 data=a5 5a", "rx s0 a5 5a"]);
  });

  it("refuses a field that is not a number before anything is sent, and shows a device refusal as it is", async () => {
    await BusStore.spiXfer("s0", { cs: "x", tx: "01", rx: "" });
    expect(invokeMock).not.toHaveBeenCalled();
    expect(texts()).toEqual(["error s0 spi xfer: chip select must be a whole number"]);
    invokeMock.mockRejectedValue("device error: NOT_RUNNING (pattern not running)");
    await BusStore.spiXfer("s0", { cs: "", tx: "01", rx: "1" });
    expect(texts()[texts().length - 1]).toBe("error s0 spi xfer: device error: NOT_RUNNING (pattern not running)");
  });
});

describe("i2c", () => {
  it("sends one transaction with the address as a number", async () => {
    invokeMock.mockResolvedValue({ wrote: 1, len: 3, data: [1, 2, 3], unstuck: false });
    await BusStore.i2cXfer("i0", { op: "write_read", addr: "0x50", tx: "10", rx: "3", unstick: true });
    expect(invokeMock).toHaveBeenCalledWith("i2c_xfer", { id: "i0", op: "write_read", addr: 0x50, tx: [0x10], rx: 3, unstick: true });
    expect(texts()).toEqual(["tx i0 50: 10", "info i0 i2c write_read: wrote=1 len=3 data=01 02 03", "rx i0 01 02 03"]);
  });

  it("names a NAK as the device says it", async () => {
    invokeMock.mockRejectedValue("device error: NAK (no acknowledge at addr)");
    await BusStore.i2cXfer("i0", { op: "write", addr: "0x51", tx: "01", rx: "", unstick: false });
    expect(texts()[texts().length - 1]).toBe("error i0 i2c write: device error: NAK (no acknowledge at addr)");
  });

  it("does not send an address outside the 7-bit range, with the default range or the one of i2c caps", async () => {
    await BusStore.i2cXfer("i0", { op: "read", addr: "0x78", tx: "", rx: "1", unstick: false });
    await BusStore.i2cXfer("i0", { op: "read", addr: "0x100", tx: "", rx: "1", unstick: false });
    expect(invokeMock).not.toHaveBeenCalled();
    expect(texts()).toEqual([
      "error i0 i2c read: address 0x78 is outside 0x08 to 0x77",
      "error i0 i2c read: address 0x100 is outside 0x08 to 0x77",
    ]);
    invokeMock.mockResolvedValue({ freq_hz_min: 1, freq_hz_max: 2, addr_min: 4, addr_max: 0x7a, write_max: 1, read_max: 1 });
    await BusStore.loadCaps();
    invokeMock.mockClear();
    invokeMock.mockResolvedValue({ wrote: null, len: 1, data: [1], unstuck: false });
    await BusStore.i2cXfer("i0", { op: "read", addr: "0x79", tx: "", rx: "1", unstick: false });
    expect(invokeMock).toHaveBeenCalledWith("i2c_xfer", expect.objectContaining({ addr: 0x79 }));
  });

  it("keeps the addresses a scan found", async () => {
    invokeMock.mockResolvedValue({ addrs: [0x08, 0x68] });
    await BusStore.i2cScan("i0", false);
    expect(invokeMock).toHaveBeenCalledWith("i2c_scan", { id: "i0", unstick: false });
    expect(BusStore.get().scan.i0).toEqual([0x08, 0x68]);
    expect(texts()).toEqual(["info i0 i2c scan: 2 found"]);
  });

  it("says when nobody answered the scan", async () => {
    invokeMock.mockResolvedValue({ addrs: [] });
    await BusStore.i2cScan("i0", false);
    expect(texts()).toEqual(["info i0 i2c scan: no device answered"]);
  });
});

describe("uart", () => {
  it("sends the UTF-8 bytes of a text and turns the receive off after a new configuration", async () => {
    invokeMock.mockResolvedValue(2);
    await BusStore.uartSend("u0", { mode: "text", data: "Hi" });
    expect(invokeMock).toHaveBeenCalledWith("uart_send", { id: "u0", tx: [0x48, 0x69] });
    expect(texts()).toEqual(["tx u0 48 69", "info u0 uart send: 2 bytes queued"]);

    invokeMock.mockResolvedValue(null);
    await BusStore.uartReceive("u0", true);
    expect(invokeMock).toHaveBeenLastCalledWith("uart_rx", { id: "u0", on: true });
    expect(BusStore.get().uartRx.u0).toBe(true);
    invokeMock.mockResolvedValue({ baud: 9600, error_ppm: 0, format: "8n1", tx: true, rx: true });
    await BusStore.uartCfg("u0", { baud: "9600", format: "" });
    expect(invokeMock).toHaveBeenLastCalledWith("uart_cfg", { id: "u0", cfg: { baud: 9600, format: null } });
    expect(BusStore.get().uartRx.u0).toBe(false);
  });

  it("logs the bytes a UART received, what was lost and the framing errors", () => {
    BusStore.onFunctionEvent({ type: "uart_rx", function: "u0", data: [0x48, 0x69, 0], lost: 0, framing: 0, framing_error: false });
    BusStore.onFunctionEvent({ type: "uart_rx", function: "u0", data: [], lost: 44, framing: 2, framing_error: true });
    expect(texts()).toEqual([
      "rx u0 48 69 00  Hi.",
      "error u0 uart rx: 44 bytes lost",
      "error u0 uart rx: 2 frames with a framing error",
    ]);
  });

  it("logs the end of a send and ignores events that are not the buses'", () => {
    BusStore.onFunctionEvent({ type: "uart_tx_done", function: "u0" });
    BusStore.onFunctionEvent({ type: "clk_done", function: "c0" });
    BusStore.onFunctionEvent(null);
    BusStore.onFunctionEvent("x");
    expect(texts()).toEqual(["info u0 uart send: the last stop bit is out"]);
  });

  it("keeps the newest 1000 received lines, however many other entries come in", () => {
    for (let i = 0; i < 1005; i++) {
      BusStore.onFunctionEvent({ type: "uart_rx", function: `u${i}`, data: [i & 0xff], lost: 0, framing: 0, framing_error: false });
    }
    const log = BusStore.get().log;
    expect(log).toHaveLength(1000);
    expect(log[0].instance).toBe("u5");
  });

  it("totals what each UART lost and the framing errors it saw, apart from the others", () => {
    const rx = (fn: string, lost: number, framing: number) =>
      BusStore.onFunctionEvent({ type: "uart_rx", function: fn, data: [1], lost, framing, framing_error: framing > 0 });
    rx("u0", 3, 0);
    rx("u0", 4, 2);
    rx("u1", 0, 1);
    expect(BusStore.get().uartLoss).toEqual({ u0: { lost: 7, framing: 2 }, u1: { lost: 0, framing: 1 } });
    BusStore.reset();
    expect(BusStore.get().uartLoss).toEqual({});
  });

  it("starts a receive count over when the receive is turned on again", async () => {
    BusStore.onFunctionEvent({ type: "uart_rx", function: "u0", data: [1], lost: 5, framing: 1, framing_error: true });
    invokeMock.mockResolvedValue(null);
    await BusStore.uartReceive("u0", true);
    expect(BusStore.get().uartLoss.u0).toBeUndefined();
  });
});

describe("the instance chosen in the instance table", () => {
  it("is asked for again each time, so choosing the same row twice shows its card twice", () => {
    expect(BusStore.get().focus).toBeNull();
    BusStore.open("u0");
    const first = BusStore.get().focus;
    expect(first?.id).toBe("u0");
    BusStore.open("u0");
    expect(BusStore.get().focus?.id).toBe("u0");
    expect(BusStore.get().focus?.seq).not.toBe(first?.seq);
    BusStore.reset();
    expect(BusStore.get().focus).toBeNull();
  });
});

describe("limits", () => {
  it("are read per bus and a refusal of one does not stop the others", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "i2c_caps") throw "device error: UNKNOWN_CMD";
      return { cmd };
    });
    await BusStore.loadCaps();
    const S = BusStore.get();
    expect(S.spi).toEqual({ cmd: "spi_caps" });
    expect(S.i2c).toBeNull();
    expect(S.uart).toEqual({ cmd: "uart_caps" });
    expect(texts()).toEqual(["error i2c i2c caps: device error: UNKNOWN_CMD"]);
  });
});
