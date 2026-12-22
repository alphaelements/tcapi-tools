// ============================================================
// bus-store.ts — the operation panels of the SPI, I2C and UART instances
//
// What the Buses tab shows: the limits of each controller (`spi caps`,
// `i2c caps`, `uart caps`), and one log of what was sent to the instances and
// what came back (the answer of a configuration or a transfer, a refusal with
// its code, the bytes a UART received). The log is the panel's own; the
// command log of the app carries the wire lines as well. Received UART bytes
// arrive as `tcapi://function-event` pushes, which the main store hands to
// `onFunctionEvent`.
// ============================================================

import { useSyncExternalStore } from "react";
import {
  bytesAscii,
  bytesHex,
  i2cCfgFrom,
  i2cXferFrom,
  spiCfgFrom,
  spiXferFrom,
  uartCfgFrom,
  uartSendFrom,
  xferText,
  type BusKind,
  type I2cLimits,
  type SpiLimits,
  type UartLimits,
  type I2cCfgForm,
  type I2cXferForm,
  type SpiCfgForm,
  type SpiXferForm,
  type UartCfgForm,
  type UartSendForm,
  type WireXferResult,
} from "../lib/bus";
import { invoke } from "../lib/tauri";

/// Most entries the panel's log keeps, of every instance and direction together: received
/// bytes, sends, answers and refusals all count, and the oldest entry goes first.
const MAX_LOG = 1000;

export type BusDir = "tx" | "rx" | "info" | "error";

export interface BusLogEntry {
  id: number;
  instance: string;
  dir: BusDir;
  text: string;
}

/// The limits the panels show (the fields of the backend's `SpiCaps`, `I2cCaps`, `UartCaps`).
export type SpiCapsUi = SpiLimits & { sample_max: number };
export type I2cCapsUi = I2cLimits & { stretch_ms_default: number; unstick_clocks: number; pullup: boolean };
export type UartCapsUi = UartLimits & { rx_event_max: number };

export interface BusState {
  log: BusLogEntry[];
  spi: SpiCapsUi | null;
  i2c: I2cCapsUi | null;
  uart: UartCapsUi | null;
  /// The UART instances whose receive push is on.
  uartRx: Record<string, boolean>;
  /// The addresses the last scan of each I2C instance found.
  scan: Record<string, number[]>;
  /// What each UART lost and the framing errors it saw since its receive was turned on.
  uartLoss: Record<string, UartLoss>;
  /// The instance whose controls were asked for in the instance table; `seq` changes on every
  /// request, so asking for the same one again is a request too.
  focus: { id: string; seq: number } | null;
}

export interface UartLoss {
  lost: number;
  framing: number;
}

function fresh(): BusState {
  return { log: [], spi: null, i2c: null, uart: null, uartRx: {}, scan: {}, uartLoss: {}, focus: null };
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/// The fields of a configuration answer as `key=value` words.
function fieldsText(answer: object): string {
  return Object.entries(answer)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(" ");
}

/// The SDK's `UartRx` as it arrives in a `tcapi://function-event`.
interface WireUartRx {
  function: string;
  data: number[];
  lost: number;
  framing: number;
  framing_error: boolean;
}

function createBusStore() {
  let S: BusState = fresh();
  let version = 0;
  let nextId = 1;
  const subs = new Set<() => void>();

  function bump() {
    version = (version + 1) % 1e9;
    subs.forEach((fn) => fn());
  }

  function push(instance: string, dir: BusDir, text: string) {
    S.log.push({ id: nextId++, instance, dir, text });
    if (S.log.length > MAX_LOG) S.log.splice(0, S.log.length - MAX_LOG);
    bump();
  }

  /// Run one command of an instance; its answer text (or the refusal) goes to the log. The
  /// answer is returned in a box, `null` when the device refused (a command may answer nothing).
  async function run<T>(
    instance: string,
    command: () => Promise<T>,
    show: (answer: T) => string,
    label: string,
  ): Promise<{ answer: T } | null> {
    try {
      const answer = await command();
      push(instance, "info", `${label}: ${show(answer)}`);
      return { answer };
    } catch (e) {
      push(instance, "error", `${label}: ${errorMessage(e)}`);
      return null;
    }
  }

  const actions = {
    get: () => S,
    subscribe(fn: () => void) {
      subs.add(fn);
      return () => {
        subs.delete(fn);
      };
    },
    snap: () => version,
    /// A new connection: nothing of the last one stays.
    reset() {
      S = fresh();
      bump();
    },
    /// Ask the Buses tab to show the controls of an instance.
    open(id: string) {
      S.focus = { id, seq: (S.focus?.seq ?? 0) + 1 };
      bump();
    },
    clearLog() {
      S.log = [];
      bump();
    },

    /// `spi caps`, `i2c caps` and `uart caps`.
    async loadCaps() {
      const load = async <T>(kind: BusKind, cmd: string, set: (caps: T) => void) => {
        try {
          set(await invoke<T>(cmd));
        } catch (e) {
          push(kind, "error", `${kind} caps: ${errorMessage(e)}`);
        }
      };
      await load<SpiCapsUi>("spi", "spi_caps", (caps) => (S.spi = caps));
      await load<I2cCapsUi>("i2c", "i2c_caps", (caps) => (S.i2c = caps));
      await load<UartCapsUi>("uart", "uart_caps", (caps) => (S.uart = caps));
      bump();
    },

    async spiCfg(id: string, form: SpiCfgForm) {
      const got = spiCfgFrom(form);
      if ("error" in got) return void push(id, "error", `spi cfg: ${got.error}`);
      await run(id, () => invoke<object>("spi_cfg", { id, cfg: got.cfg }), fieldsText, "spi cfg");
    },
    async spiXfer(id: string, form: SpiXferForm) {
      const got = spiXferFrom(form);
      if ("error" in got) return void push(id, "error", `spi xfer: ${got.error}`);
      if (got.tx.length > 0) push(id, "tx", bytesHex(got.tx));
      const done = await run(
        id,
        () => invoke<WireXferResult>("spi_xfer", { id, cs: got.cs, tx: got.tx, rx: got.rx }),
        xferText,
        "spi xfer",
      );
      if (done !== null && done.answer.data.length > 0) push(id, "rx", bytesHex(done.answer.data));
    },

    async i2cCfg(id: string, form: I2cCfgForm) {
      const got = i2cCfgFrom(form);
      if ("error" in got) return void push(id, "error", `i2c cfg: ${got.error}`);
      await run(id, () => invoke<object>("i2c_cfg", { id, cfg: got.cfg }), fieldsText, "i2c cfg");
    },
    async i2cXfer(id: string, form: I2cXferForm) {
      const got = i2cXferFrom(form, S.i2c === null ? undefined : { min: S.i2c.addr_min, max: S.i2c.addr_max });
      if ("error" in got) return void push(id, "error", `i2c ${form.op}: ${got.error}`);
      if (got.tx.length > 0) push(id, "tx", `${got.addr.toString(16).padStart(2, "0")}: ${bytesHex(got.tx)}`);
      const done = await run(id, () => invoke<WireXferResult>("i2c_xfer", { id, ...got }), xferText, `i2c ${form.op}`);
      if (done !== null && done.answer.data.length > 0) push(id, "rx", bytesHex(done.answer.data));
    },
    async i2cScan(id: string, unstick: boolean) {
      const done = await run(
        id,
        () => invoke<{ addrs: number[] }>("i2c_scan", { id, unstick }),
        (a) => (a.addrs.length === 0 ? "no device answered" : `${a.addrs.length} found`),
        "i2c scan",
      );
      if (done !== null) {
        S.scan[id] = done.answer.addrs;
        bump();
      }
    },

    async uartCfg(id: string, form: UartCfgForm) {
      const got = uartCfgFrom(form);
      if ("error" in got) return void push(id, "error", `uart cfg: ${got.error}`);
      // A new configuration stops the receive push.
      const done = await run(id, () => invoke<object>("uart_cfg", { id, cfg: got.cfg }), fieldsText, "uart cfg");
      if (done !== null) {
        S.uartRx[id] = false;
        bump();
      }
    },
    async uartSend(id: string, form: UartSendForm) {
      const got = uartSendFrom(form);
      if ("error" in got) return void push(id, "error", `uart send: ${got.error}`);
      push(id, "tx", bytesHex(got.tx));
      await run(id, () => invoke<number>("uart_send", { id, tx: got.tx }), (n) => `${n} bytes queued`, "uart send");
    },
    /// `uart rx <id> on|off`: whether the instance pushes the bytes it receives.
    async uartReceive(id: string, on: boolean) {
      const done = await run(id, () => invoke("uart_rx", { id, on }), () => (on ? "on" : "off"), "uart rx");
      if (done !== null) {
        S.uartRx[id] = on;
        if (on) delete S.uartLoss[id];
        bump();
      }
    },

    /// A `tcapi://function-event`: the bytes a UART received and the end of a send. The payload
    /// is the SDK's `PushEvent` in its tagged JSON (`{ type: "uart_rx", function, data, ... }`,
    /// `{ type: "uart_tx_done", function }`); every other event is not the panel's.
    onFunctionEvent(payload: unknown) {
      if (typeof payload !== "object" || payload === null) return;
      const event = payload as { type?: unknown } & Partial<WireUartRx>;
      if (event.type === "uart_rx" && typeof event.function === "string" && Array.isArray(event.data)) {
        const rx = event as WireUartRx;
        if (rx.lost > 0 || rx.framing > 0) {
          const total = S.uartLoss[rx.function] ?? { lost: 0, framing: 0 };
          S.uartLoss[rx.function] = { lost: total.lost + rx.lost, framing: total.framing + rx.framing };
        }
        if (rx.data.length > 0) push(rx.function, "rx", `${bytesHex(rx.data)}  ${bytesAscii(rx.data)}`);
        if (rx.lost > 0) push(rx.function, "error", `uart rx: ${rx.lost} bytes lost`);
        if (rx.framing_error) push(rx.function, "error", `uart rx: ${rx.framing} frames with a framing error`);
        bump();
      } else if (event.type === "uart_tx_done" && typeof event.function === "string") {
        push(event.function, "info", "uart send: the last stop bit is out");
      }
    },
  };
  return actions;
}

export const BusStore = createBusStore();

/// Re-render when the panel's state changes.
export function useBusStore(): BusState {
  useSyncExternalStore(BusStore.subscribe, BusStore.snap);
  return BusStore.get();
}
