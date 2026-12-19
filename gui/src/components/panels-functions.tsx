// ============================================================
// panels-functions.tsx — the "Functions" tab: pin functions (map v3)
//
// Function instances live in the device's map (`[fn.<id>]` sections of a v3
// `map.toml`). This tab shows what the device offers (`caps fn`) and what is
// left of each kind (`map usage`), applies a `map.toml` with instances the
// way the SDK does (`map stage`, `map check`, `map commit`), and sets,
// starts, stops and reads a pwm, servo or clk instance. Every refusal is
// shown with its code, its data and its continuation lines.
// ============================================================
import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { tauriAvailable } from "../lib/tauri";
import { TcapiStore, useStore } from "../store/store";

/// The kinds with set / start / stop / state controls.
const CONTROL_KINDS = ["pwm", "servo", "clk"] as const;
type ControlKind = (typeof CONTROL_KINDS)[number];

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

  useEffect(() => {
    if (connected) void TcapiStore.refreshFunctions();
  }, [connected]);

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
        {kind !== "servo" && <Num label="freq (Hz)" value={freq} onChange={setFreq} testid="fn-freq" />}
        {kind !== "servo" && <Num label="duty (%)" value={duty} onChange={setDuty} testid="fn-duty" />}
        {(kind === "pwm" || kind === "servo") && <Num label="pulse (µs)" value={pulse} onChange={setPulse} testid="fn-pulse" />}
        {kind === "servo" && <Num label="angle (°)" value={angle} onChange={setAngle} testid="fn-angle" />}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
        <button className="btn sm" data-testid="fn-set" style={{ justifyContent: "center" }}
          onClick={() => void TcapiStore.fnSet(kind, id, { freqHz: num(freq), dutyPct: num(duty), pulseUs: num(pulse), angleDeg: num(angle) })}>Set</button>
        <button className="btn sm" data-testid="fn-state" style={{ justifyContent: "center" }} onClick={() => void TcapiStore.fnState(kind, id)}>State</button>
        <button className="btn primary sm" data-testid="fn-start" style={{ justifyContent: "center" }} onClick={() => void TcapiStore.fnStart(kind, id)}>Start</button>
        <button className="btn sm" data-testid="fn-stop" style={{ justifyContent: "center" }} onClick={() => void TcapiStore.fnStop(kind, id)}>Stop</button>
      </div>
      {state && (
        <span className="mono" data-testid="fn-running" style={{ fontSize: 11 }}>
          {id}: {state.running ? "running" : "stopped"} · {state.actual}
        </span>
      )}
      {fns.lastSet && <span className="mono dim" data-testid="fn-last-set" style={{ fontSize: 10 }}>{fns.lastSet}</span>}
      {fns.error && <div className="mono" data-testid="fn-error" style={BOX_ERROR}>{fns.error}</div>}
    </div>
  );
}
