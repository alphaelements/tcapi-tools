// ============================================================
// panels-bus.tsx — the "Buses" tab: operate the SPI, I2C and UART instances
//
// One card per instance of the map whose kind has a bus controller (`map fn`).
// A card configures the controller (`spi cfg`, `i2c cfg`, `uart cfg`: a blank
// field keeps the device's default, and the answer says what the divider
// really gave) and runs transfers: an SPI frame, an I2C read / write /
// write-read or a scan, a UART send and the receive push. The answers, the
// device's refusals (a NAK with where it happened, `NOT_RUNNING` before a
// configuration) and the bytes a UART received are in the log at the bottom.
// The limits come from `spi caps`, `i2c caps` and `uart caps` and are stated
// on each card. A row of the Functions tab's instance table opens its card
// here (`BusStore.open`). A UART card totals the bytes it lost and the
// framing errors it saw since its receive was turned on.
// ============================================================
import { useEffect, useRef, useState } from "react";
import { busKindOf, i2cLimitsText, spiLimitsText, uartLimitsText, type I2cOp } from "../lib/bus";
import type { FnInstanceUi } from "../lib/functions";
import { BusStore, useBusStore, type BusDir } from "../store/bus-store";
import { TcapiStore, useStore } from "../store/store";

const LOG_COLOR: Record<BusDir, string> = {
  tx: "var(--accent)",
  rx: "var(--ok, #22c55e)",
  info: "var(--text-secondary)",
  error: "#ef4444",
};

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }} title={hint}>
      <span className="eyebrow" style={{ fontSize: 8.5 }}>{label}</span>
      {children}
    </label>
  );
}

function Text({ id, value, set, label, placeholder, hint }: {
  id: string; value: string; set: (v: string) => void; label: string; placeholder?: string; hint?: string;
}) {
  return (
    <Field label={label} hint={hint}>
      <input className="field mono" data-testid={id} value={value} placeholder={placeholder} style={{ fontSize: 11 }} onChange={(e) => set(e.target.value)} />
    </Field>
  );
}

function Choice<T extends string>({ id, value, set, label, options }: {
  id: string; value: T; set: (v: T) => void; label: string; options: readonly (readonly [T, string])[];
}) {
  return (
    <Field label={label}>
      <select className="field" data-testid={id} value={value} style={{ fontSize: 11 }} onChange={(e) => set(e.target.value as T)}>
        {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      </select>
    </Field>
  );
}

const GRID = { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 } as const;

/// One instance's controls. `limits` is the line `caps` gave (null before it is read).
function Card({ instance, title, limits, children }: { instance: FnInstanceUi; title: string; limits: string | null; children: React.ReactNode }) {
  const focus = useBusStore().focus;
  const focused = focus?.id === instance.id;
  const ref = useRef<HTMLDivElement>(null);
  // Asking for this instance again (a click on its row) brings the card into view again.
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [focused, focus?.seq]);
  return (
    <div
      ref={ref}
      data-testid={`bus-${instance.id}`}
      data-focused={focused ? "true" : "false"}
      style={{ border: `1px solid ${focused ? "var(--accent)" : "var(--border-soft)"}`, borderRadius: "var(--r-sm)", padding: 8, display: "flex", flexDirection: "column", gap: 8 }}
    >
      <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
        <span className="mono" style={{ fontSize: 11.5, fontWeight: 600 }}>{instance.id}</span>
        <span className="eyebrow">{title}</span>
        <span className="mono dim" style={{ fontSize: 10 }}>{instance.signals}</span>
      </div>
      <span className="mono dim" data-testid={`bus-limits-${instance.id}`} style={{ fontSize: 9.5 }}>
        {limits === null ? `${title} limits are not read` : `limits: ${limits}`}
      </span>
      {children}
    </div>
  );
}

function SpiCard({ instance }: { instance: FnInstanceUi }) {
  const id = instance.id;
  const caps = useBusStore().spi;
  const [cfg, setCfg] = useState({ mode: "", hz: "", bits: "", order: "" as "" | "msb" | "lsb", csPol: "" as "" | "low" | "high", csSetupNs: "", csHoldNs: "", sample: "" });
  const [xfer, setXfer] = useState({ cs: "", tx: "", rx: "" });
  const patch = (p: Partial<typeof cfg>) => setCfg((c) => ({ ...c, ...p }));
  return (
    <Card instance={instance} title="spi" limits={caps ? spiLimitsText(caps) : null}>
      <div style={GRID}>
        <Text id={`spi-mode-${id}`} label="mode" value={cfg.mode} set={(mode) => patch({ mode })} placeholder="0" hint={caps ? `0 to ${caps.mode_max}` : undefined} />
        <Text id={`spi-hz-${id}`} label="clock (Hz)" value={cfg.hz} set={(hz) => patch({ hz })} placeholder="1000000" hint={caps ? `${caps.freq_hz_min} to ${caps.freq_hz_max}` : undefined} />
        <Text id={`spi-bits-${id}`} label="word bits" value={cfg.bits} set={(bits) => patch({ bits })} placeholder="8" hint={caps ? `${caps.bits_min} to ${caps.bits_max}` : undefined} />
        <Choice id={`spi-order-${id}`} label="bit order" value={cfg.order} set={(order) => patch({ order })} options={[["", "default (msb)"], ["msb", "msb first"], ["lsb", "lsb first"]]} />
        <Choice id={`spi-cspol-${id}`} label="CS active" value={cfg.csPol} set={(csPol) => patch({ csPol })} options={[["", "default (low)"], ["low", "low"], ["high", "high"]]} />
        <Text id={`spi-sample-${id}`} label="sample (0/1)" value={cfg.sample} set={(sample) => patch({ sample })} placeholder="1" />
        <Text id={`spi-cssetup-${id}`} label="CS setup (ns)" value={cfg.csSetupNs} set={(csSetupNs) => patch({ csSetupNs })} />
        <Text id={`spi-cshold-${id}`} label="CS hold (ns)" value={cfg.csHoldNs} set={(csHoldNs) => patch({ csHoldNs })} />
      </div>
      <button className="btn sm" data-testid={`spi-cfg-${id}`} onClick={() => void BusStore.spiCfg(id, cfg)}>Configure</button>
      <div style={GRID}>
        <Text id={`spi-cs-${id}`} label="chip select" value={xfer.cs} set={(cs) => setXfer((x) => ({ ...x, cs }))} placeholder="none" hint={caps ? `up to ${caps.cs_max} on the bus` : undefined} />
        <Text id={`spi-rx-${id}`} label="read (bytes)" value={xfer.rx} set={(rx) => setXfer((x) => ({ ...x, rx }))} hint={caps ? `at most ${caps.xfer_max} per frame` : undefined} />
      </div>
      <Text id={`spi-tx-${id}`} label="send (hex bytes)" value={xfer.tx} set={(tx) => setXfer((x) => ({ ...x, tx }))} placeholder="a5 5a" />
      <button className="btn primary sm" data-testid={`spi-xfer-${id}`} onClick={() => void BusStore.spiXfer(id, xfer)}>Transfer</button>
    </Card>
  );
}

const I2C_OPS: readonly (readonly [I2cOp, string])[] = [["read", "read"], ["write", "write"], ["write_read", "write, then read"]];

function I2cCard({ instance }: { instance: FnInstanceUi }) {
  const id = instance.id;
  const state = useBusStore();
  const caps = state.i2c;
  const [cfg, setCfg] = useState({ hz: "", pullup: "" as "" | "on" | "off", stretchMs: "" });
  const [xfer, setXfer] = useState({ op: "write_read" as I2cOp, addr: "", tx: "", rx: "", unstick: false });
  const found = state.scan[id];
  return (
    <Card instance={instance} title="i2c" limits={caps ? i2cLimitsText(caps) : null}>
      <div style={GRID}>
        <Text id={`i2c-hz-${id}`} label="clock (Hz)" value={cfg.hz} set={(hz) => setCfg((c) => ({ ...c, hz }))} placeholder="100000" hint={caps ? `${caps.freq_hz_min} to ${caps.freq_hz_max}` : undefined} />
        <Choice id={`i2c-pullup-${id}`} label="pull-ups" value={cfg.pullup} set={(pullup) => setCfg((c) => ({ ...c, pullup }))} options={[["", "default (on)"], ["on", "on"], ["off", "off"]]} />
        <Text id={`i2c-stretch-${id}`} label="stretch limit (ms)" value={cfg.stretchMs} set={(stretchMs) => setCfg((c) => ({ ...c, stretchMs }))} placeholder="25" />
      </div>
      <button className="btn sm" data-testid={`i2c-cfg-${id}`} onClick={() => void BusStore.i2cCfg(id, cfg)}>Configure</button>
      <div style={GRID}>
        <Choice id={`i2c-op-${id}`} label="transaction" value={xfer.op} set={(op) => setXfer((x) => ({ ...x, op }))} options={I2C_OPS} />
        <Text id={`i2c-addr-${id}`} label="address" value={xfer.addr} set={(addr) => setXfer((x) => ({ ...x, addr }))} placeholder="0x50" hint={caps ? `${caps.addr_min} to ${caps.addr_max}` : undefined} />
        <Text id={`i2c-rx-${id}`} label="read (bytes)" value={xfer.rx} set={(rx) => setXfer((x) => ({ ...x, rx }))} hint={caps ? `at most ${caps.read_max}` : undefined} />
        <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 10.5, color: "var(--text-secondary)", alignSelf: "end" }} title="Free a bus a target holds low with clock pulses first">
          <input type="checkbox" data-testid={`i2c-unstick-${id}`} checked={xfer.unstick} onChange={(e) => setXfer((x) => ({ ...x, unstick: e.target.checked }))} />
          unstick
        </label>
      </div>
      <Text id={`i2c-tx-${id}`} label="write (hex bytes)" value={xfer.tx} set={(tx) => setXfer((x) => ({ ...x, tx }))} placeholder="10 aa" hint={caps ? `at most ${caps.write_max}` : undefined} />
      <div style={{ display: "flex", gap: 6 }}>
        <button className="btn primary sm" data-testid={`i2c-run-${id}`} style={{ flex: 1, justifyContent: "center" }} onClick={() => void BusStore.i2cXfer(id, xfer)}>Run</button>
        <button className="btn sm" data-testid={`i2c-scan-${id}`} style={{ flex: 1, justifyContent: "center" }} onClick={() => void BusStore.i2cScan(id, xfer.unstick)}>Scan</button>
      </div>
      {found !== undefined && (
        <div className="mono" data-testid={`i2c-found-${id}`} style={{ fontSize: 10.5 }}>
          {found.length === 0 ? "no device answered" : found.map((a) => `0x${a.toString(16).padStart(2, "0")}`).join(" ")}
        </div>
      )}
    </Card>
  );
}

function UartCard({ instance }: { instance: FnInstanceUi }) {
  const id = instance.id;
  const state = useBusStore();
  const caps = state.uart;
  useStore(["conn"]);
  const [cfg, setCfg] = useState({ baud: "", format: "" });
  const [send, setSend] = useState({ mode: "text" as "hex" | "text", data: "" });
  const receiving = state.uartRx[id] === true;
  const loss = state.uartLoss[id];

  /// The pushes of received bytes only reach the screen while the event stream is on.
  async function toggleReceive(on: boolean) {
    await BusStore.uartReceive(id, on);
    if (on && !TcapiStore.get().subscribed) await TcapiStore.setSubscribe(true);
  }

  return (
    <Card instance={instance} title="uart" limits={caps ? uartLimitsText(caps) : null}>
      <div style={GRID}>
        <Text id={`uart-baud-${id}`} label="baud" value={cfg.baud} set={(baud) => setCfg((c) => ({ ...c, baud }))} placeholder={caps ? String(caps.baud_default) : "115200"} hint={caps ? `${caps.baud_min} to ${caps.baud_max}` : undefined} />
        <Text id={`uart-format-${id}`} label="format" value={cfg.format} set={(format) => setCfg((c) => ({ ...c, format }))} placeholder="8n1" />
      </div>
      <button className="btn sm" data-testid={`uart-cfg-${id}`} onClick={() => void BusStore.uartCfg(id, cfg)}>Configure</button>
      <div style={{ display: "grid", gridTemplateColumns: "90px 1fr", gap: 6 }}>
        <Choice id={`uart-mode-${id}`} label="as" value={send.mode} set={(mode) => setSend((s) => ({ ...s, mode }))} options={[["text", "text"], ["hex", "hex bytes"]]} />
        <Text id={`uart-data-${id}`} label="send" value={send.data} set={(data) => setSend((s) => ({ ...s, data }))} placeholder={send.mode === "hex" ? "48 69" : "Hello"} hint={caps ? `at most ${caps.send_max} bytes` : undefined} />
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <button className="btn primary sm" data-testid={`uart-send-${id}`} style={{ flex: 1, justifyContent: "center" }} onClick={() => void BusStore.uartSend(id, send)}>Send</button>
        <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 10.5, color: "var(--text-secondary)" }} title="Push the bytes the UART receives into the log below (turns the event stream on)">
          <input type="checkbox" data-testid={`uart-rx-${id}`} checked={receiving} onChange={(e) => void toggleReceive(e.target.checked)} />
          receive
        </label>
      </div>
      {(receiving || loss !== undefined) && (
        <span className="mono" data-testid={`uart-loss-${id}`} data-lossy={loss === undefined ? "false" : "true"} style={{ fontSize: 10.5, color: loss === undefined ? "var(--text-secondary)" : "#ef4444" }}>
          lost {loss?.lost ?? 0} bytes, {loss?.framing ?? 0} framing errors since the receive was turned on
        </span>
      )}
    </Card>
  );
}

function BusLog() {
  const log = useBusStore().log;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span className="eyebrow">log</span>
        <div style={{ flex: 1 }} />
        <button className="btn ghost sm" data-testid="bus-log-clear" onClick={() => BusStore.clearLog()}>Clear</button>
      </div>
      <div data-testid="bus-log" className="mono" style={{ border: "1px solid var(--border-soft)", borderRadius: "var(--r-sm)", padding: 6, maxHeight: 220, overflowY: "auto", fontSize: 10.5, display: "flex", flexDirection: "column", gap: 2 }}>
        {log.length === 0 && <span className="dim">nothing yet</span>}
        {log.map((e) => (
          <div key={e.id} data-testid="bus-log-row" data-dir={e.dir} style={{ color: LOG_COLOR[e.dir], whiteSpace: "pre-wrap" }}>
            <span className="dim">{e.dir === "tx" ? "→" : e.dir === "rx" ? "←" : " "} {e.instance} </span>
            {e.text}
          </div>
        ))}
      </div>
    </div>
  );
}

export function BusPanel() {
  useStore(["map", "conn"]);
  const S = TcapiStore.get();
  const connected = S.connStatus === "connected";
  const buses = S.functions.instances.filter((f) => busKindOf(f.kind) !== null);

  useEffect(() => {
    if (!connected) return;
    void TcapiStore.refreshInstances();
    void BusStore.loadCaps();
  }, [connected, S.fnCount]);

  return (
    <div data-testid="bus-panel" style={{ display: "flex", flexDirection: "column", gap: 10, opacity: connected ? 1 : 0.5, pointerEvents: connected ? "auto" : "none" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span className="eyebrow">bus instances</span>
        <span className="chip mono" data-testid="bus-count">{buses.length}</span>
      </div>
      {buses.length === 0 && (
        <div className="mono dim" data-testid="bus-none" style={{ fontSize: 10.5 }}>
          No spi, i2c or uart instance in the map. Add one in the Functions tab.
        </div>
      )}
      {buses.map((f) => {
        switch (busKindOf(f.kind)) {
          case "spi":
            return <SpiCard key={f.id} instance={f} />;
          case "i2c":
            return <I2cCard key={f.id} instance={f} />;
          default:
            return <UartCard key={f.id} instance={f} />;
        }
      })}
      <BusLog />
      <span className="mono dim" style={{ fontSize: 9.5 }}>
        A blank field keeps the device's default. Bytes are pairs of hex digits (a5 5a); numbers are decimal or 0x hex.
      </span>
    </div>
  );
}
