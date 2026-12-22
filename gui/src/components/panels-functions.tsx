// ============================================================
// panels-functions.tsx — the "Functions" tab: pin functions (map v3)
//
// Function instances live in the device's map (`[fn.<id>]` sections of a v3
// `map.toml`). This tab shows what the device offers (`caps fn`) and what is
// left of each kind (`map usage`), applies a `map.toml` with instances the
// way the SDK does (`map stage`, `map check`, `map commit`), and sets,
// starts, stops and reads a pwm, servo, clk or shift register instance. The
// instances of the map are listed as a table (`map fn`: ID, KIND, SIGNALS,
// RUNNING); a row selects the instance for the controls below. The instances
// are added, edited and removed in the editor (panels-fn-editor.tsx), which
// applies them the same way. Every refusal
// is shown with its code, its data and its continuation lines.
// ============================================================
import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { busKindOf } from "../lib/bus";
import { CONTROL_KINDS, type ControlKind, type FnInstanceUi } from "../lib/functions";
import { tauriAvailable } from "../lib/tauri";
import { InstanceEditor } from "./panels-fn-editor";
import { BusStore } from "../store/bus-store";
import { TcapiStore, useStore } from "../store/store";

const BOX_ERROR = {
  whiteSpace: "pre-wrap",
  padding: "5px 8px",
  fontSize: 10,
  color: "#ef4444",
  background: "color-mix(in oklab, #ef4444 12%, transparent)",
  borderRadius: "var(--r-sm)",
  border: "1px solid color-mix(in oklab, #ef4444 35%, transparent)",
} as const;

/// What the last map apply did (one row per instance) or why it was refused
/// (the refusal's lines, in the order the device sent them).
export function MapResult() {
  useStore(["map"]);
  const { changes, error } = TcapiStore.get().mapResult;
  if (error === null && changes.length === 0) return null;
  return (
    <div data-testid="map-result" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      {error !== null && <div className="mono" data-testid="map-error" style={BOX_ERROR}>{error}</div>}
      {changes.map((c) => (
        <div key={c.function} className="mono" data-testid={`map-change-${c.function}`} style={{ fontSize: 10.5 }}>
          fn={c.function} state={c.change}
        </div>
      ))}
    </div>
  );
}

function Num({ label, value, onChange, testid }: { label: string; value: string; onChange: (v: string) => void; testid: string }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <span className="eyebrow" style={{ fontSize: 8.5 }}>{label}</span>
      <input className="field mono" data-testid={testid} value={value} onChange={(e) => onChange(e.target.value)} style={{ fontSize: 11 }} />
    </label>
  );
}

/// A field's text as a number, or undefined when it is empty.
function num(text: string): number | undefined {
  return text.trim() === "" ? undefined : Number(text);
}

/// Columns of the instance table: ID, KIND, SIGNALS, RUNNING.
const INSTANCE_COLUMNS = "64px 84px 1fr 52px";

/// The instances of the map (`map fn`), in the order of the map. A row of a
/// kind the controls drive selects that instance for the controls below; a row
/// of a bus (spi, i2c, uart) opens its card in the Buses tab; the others (a kind
/// this version does not know) are listed and have no controls.
function InstanceTable({
  instances,
  selected,
  onSelect,
}: {
  instances: FnInstanceUi[];
  selected: string;
  onSelect: (kind: ControlKind, id: string) => void;
}) {
  /// What a click on a row does: select it for the controls, open its bus card, or nothing.
  const actionOf = (f: FnInstanceUi): (() => void) | null => {
    const control = f.control;
    if (control !== null) return () => onSelect(control, f.id);
    if (busKindOf(f.kind) !== null) return () => BusStore.open(f.id);
    return null;
  };
  return (
    <div data-testid="fn-instances" style={{ border: "1px solid var(--border-soft)", borderRadius: "var(--r-sm)", overflow: "hidden" }}>
      <div style={{ display: "grid", gridTemplateColumns: INSTANCE_COLUMNS, gap: 4, padding: "4px 8px", background: "var(--surface-2)" }}>
        {["ID", "KIND", "SIGNALS", "RUNNING"].map((h) => <span key={h} className="eyebrow" style={{ fontSize: 8.5 }}>{h}</span>)}
      </div>
      {instances.length === 0 && <div className="mono dim" data-testid="fn-instances-empty" style={{ padding: 8, fontSize: 10.5 }}>No function instances.</div>}
      {instances.map((f) => {
        const action = actionOf(f);
        const bus = busKindOf(f.kind) !== null;
        return (
          <div
            key={f.id}
            data-testid={`fn-row-${f.id}`}
            data-selected={f.id === selected && f.control !== null ? "true" : "false"}
            role={action === null ? undefined : "button"}
            tabIndex={action === null ? undefined : 0}
            title={action === null ? `${f.kind} has no controls in this version` : bus ? `Open the controls of ${f.id} in the Buses tab` : `Control ${f.id}`}
            onClick={action ?? undefined}
            onKeyDown={action === null ? undefined : (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                action();
              }
            }}
            style={{
              display: "grid",
              gridTemplateColumns: INSTANCE_COLUMNS,
              gap: 4,
              padding: "3px 8px",
              borderTop: "1px solid var(--border-soft)",
              cursor: action === null ? "default" : "pointer",
              opacity: action === null ? 0.55 : 1,
              background: f.id === selected && f.control !== null ? "var(--surface-2)" : "transparent",
            }}
          >
            <span className="mono" style={{ fontSize: 10.5 }}>{f.id}</span>
            <span className="mono" style={{ fontSize: 10.5 }}>{f.kind}</span>
            <span className="mono dim" style={{ fontSize: 10 }}>{f.signals}</span>
            <span className="mono" data-testid={`fn-row-running-${f.id}`} style={{ fontSize: 10.5 }}>{f.running ? "yes" : "no"}</span>
          </div>
        );
      })}
    </div>
  );
}

export function FunctionsPanel() {
  useStore(["map", "conn"]);
  const S = TcapiStore.get();
  const connected = S.connStatus === "connected";
  const fns = S.functions;
  const [force, setForce] = useState(false);
  const [kind, setKind] = useState<ControlKind>("pwm");
  const [id, setId] = useState("pwm0");
  const [freq, setFreq] = useState("");
  const [duty, setDuty] = useState("");
  const [pulse, setPulse] = useState("");
  const [angle, setAngle] = useState("");
  const [shiftBits, setShiftBits] = useState("");
  const [shiftValue, setShiftValue] = useState("");

  // The list follows the map: a map that is applied, replaced or reset changes the count.
  useEffect(() => {
    if (connected) void TcapiStore.refreshFunctions();
  }, [connected, S.fnCount]);

  function select(control: ControlKind, instance: string) {
    setKind(control);
    setId(instance);
  }

  async function applyFile() {
    if (!tauriAvailable) {
      TcapiStore.addLog("error", "map file: file dialog requires the Tauri runtime");
      return;
    }
    const path = await open({ filters: [{ name: "TOML", extensions: ["toml"] }], multiple: false });
    if (typeof path === "string") await TcapiStore.applyMapFile(path, force);
  }

  const state = fns.states[id];

  return (
    <div data-testid="functions-panel" style={{ display: "flex", flexDirection: "column", gap: 10, opacity: connected ? 1 : 0.5, pointerEvents: connected ? "auto" : "none" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span className="eyebrow">function instances</span>
        <span className="chip mono" data-testid="fn-count">{S.fnCount}</span>
        <div style={{ flex: 1 }} />
        <button className="btn ghost sm" onClick={() => void TcapiStore.refreshFunctions()}>Refresh</button>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span className="eyebrow">instances</span>
        <div style={{ flex: 1 }} />
        <button className="btn ghost sm" data-testid="fn-list-reload" onClick={() => void TcapiStore.refreshInstances()}>Reload</button>
      </div>
      <InstanceTable instances={fns.instances} selected={id} onSelect={select} />

      <span className="eyebrow">kinds</span>
      <div style={{ border: "1px solid var(--border-soft)", borderRadius: "var(--r-sm)", overflow: "hidden" }}>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 44px 70px", gap: 4, padding: "4px 8px", background: "var(--surface-2)" }}>
          {["kind", "left", "buffer KB"].map((h) => <span key={h} className="eyebrow" style={{ fontSize: 8.5 }}>{h}</span>)}
        </div>
        {fns.kinds.length === 0 && <div className="mono dim" style={{ padding: 8, fontSize: 10.5 }}>no kinds read</div>}
        {fns.kinds.map((k) => {
          const u = fns.usage.find((x) => x.kind === k.kind);
          return (
            <div key={k.kind} data-testid={`fn-kind-${k.kind}`} style={{ display: "grid", gridTemplateColumns: "1fr 44px 70px", gap: 4, padding: "3px 8px", borderTop: "1px solid var(--border-soft)" }}>
              <span className="mono" style={{ fontSize: 10.5 }}>{k.kind}</span>
              <span className="mono" style={{ fontSize: 10.5 }}>{u ? u.left : "—"}</span>
              <span className="mono dim" style={{ fontSize: 10 }}>{u ? `${u.bufUsed}/${u.bufTotal}` : "—"}</span>
            </div>
          );
        })}
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <button className="btn sm" data-testid="map-apply-file" style={{ flex: 1, justifyContent: "center" }} onClick={() => void applyFile()}>Apply map.toml…</button>
        <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 10.5, color: "var(--text-secondary)" }} title="Let the commit change a running instance (map commit force)">
          <input type="checkbox" data-testid="map-force" checked={force} onChange={(e) => setForce(e.target.checked)} />
          force
        </label>
      </div>
      <InstanceEditor />
      <MapResult />

      <span className="eyebrow" style={{ marginTop: 4 }}>instance</span>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <span className="eyebrow" style={{ fontSize: 8.5 }}>kind</span>
          <select className="field" data-testid="fn-kind" value={kind} onChange={(e) => setKind(e.target.value as ControlKind)} style={{ fontSize: 11 }}>
            {CONTROL_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
        </label>
        <Num label="id" value={id} onChange={setId} testid="fn-id" />
        {(kind === "pwm" || kind === "clk") && <Num label="freq (Hz)" value={freq} onChange={setFreq} testid="fn-freq" />}
        {(kind === "pwm" || kind === "clk") && <Num label="duty (%)" value={duty} onChange={setDuty} testid="fn-duty" />}
        {(kind === "pwm" || kind === "servo") && <Num label="pulse (µs)" value={pulse} onChange={setPulse} testid="fn-pulse" />}
        {kind === "servo" && <Num label="angle (°)" value={angle} onChange={setAngle} testid="fn-angle" />}
        {kind === "shift" && <Num label="bits (configured if empty)" value={shiftBits} onChange={setShiftBits} testid="fn-shift-bits" />}
        {kind === "shift" && <Num label="value (0x hex)" value={shiftValue} onChange={setShiftValue} testid="fn-shift-value" />}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
        <button className="btn sm" data-testid="fn-set" style={{ justifyContent: "center" }}
          onClick={() => void TcapiStore.fnSet(kind, id, { freqHz: num(freq), dutyPct: num(duty), pulseUs: num(pulse), angleDeg: num(angle), shiftBits: num(shiftBits), shiftValue })}>Set</button>
        <button className="btn sm" data-testid="fn-state" style={{ justifyContent: "center" }} onClick={() => void TcapiStore.fnState(kind, id)}>State</button>
        <button className="btn primary sm" data-testid="fn-start" style={{ justifyContent: "center" }} onClick={() => void TcapiStore.fnStart(kind, id)}>Start</button>
        <button className="btn sm" data-testid="fn-stop" style={{ justifyContent: "center" }} onClick={() => void TcapiStore.fnStop(kind, id)}>Stop</button>
      </div>
      {state && (
        <span className="mono" data-testid="fn-running" style={{ fontSize: 11 }}>
          {state.text ?? `${id}: ${state.running ? "running" : "stopped"} · ${state.actual}`}
        </span>
      )}
      {fns.lastSet && <span className="mono dim" data-testid="fn-last-set" style={{ fontSize: 10 }}>{fns.lastSet}</span>}
      {fns.error && <div className="mono" data-testid="fn-error" style={BOX_ERROR}>{fns.error}</div>}
    </div>
  );
}
