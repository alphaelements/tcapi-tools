// ============================================================
// panels-sync.tsx — the "Sync" tab: multi-device time sync
//
// Shows every item of `sync status` (state, gen, freq_ppm, residual_tick,
// holdover_ms, period_tick, seen_tick, start and, when the last `sync
// start_at` was dropped, start_reason) and runs the sync commands: arm as a
// slave, prepare / start / stop as the master, disarm, and the expected
// period. The status is read again after every command and once a second
// while the tab is open (the servo moves on its own).
// ============================================================
import { useEffect, useState } from "react";
import { syncItems, syncPeriodUs } from "../lib/sync";
import { TcapiStore, useStore } from "../store/store";

/// How often the open tab reads `sync status`.
const POLL_MS = 1000;

const STATE_LED: Record<string, string> = {
  unsynced: "low",
  acquiring: "busy",
  locked: "on",
  holdover: "err",
};

export function SyncPanel() {
  useStore(["sync", "conn"]);
  const S = TcapiStore.get();
  const connected = S.connStatus === "connected";
  const caps = S.capabilities;
  const status = S.sync.status;
  const [period, setPeriod] = useState("");

  useEffect(() => {
    if (!connected) return;
    void TcapiStore.refreshSync();
    const timer = setInterval(() => void TcapiStore.refreshSync(), POLL_MS);
    return () => clearInterval(timer);
  }, [connected]);

  const periodTick = period.trim() === "" ? undefined : Number(period);
  const min = caps?.syncPeriodMin ?? 1;
  const max = caps?.syncPeriodMax ?? 0xffffffff;
  const periodValid =
    periodTick === undefined ||
    (Number.isInteger(periodTick) && periodTick >= min && periodTick <= max);

  return (
    <div data-testid="sync-panel" style={{ display: "flex", flexDirection: "column", gap: 10, opacity: connected ? 1 : 0.5, pointerEvents: connected ? "auto" : "none" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span className={"dot-led " + (STATE_LED[status?.state ?? "unsynced"] ?? "low")}></span>
        <span className="mono" data-testid="sync-state" style={{ fontSize: 12, fontWeight: 600 }}>{status?.state ?? "—"}</span>
        <div style={{ flex: 1 }} />
        <button className="btn ghost sm" onClick={() => void TcapiStore.refreshSync()}>Refresh</button>
      </div>

      <div data-testid="sync-items" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px 10px", padding: 8, background: "var(--surface-2)", borderRadius: "var(--r-sm)", border: "1px solid var(--border-soft)" }}>
        {status ? syncItems(status).map((item) => (
          <div key={item.key} style={{ display: "flex", flexDirection: "column" }}>
            <span className="eyebrow" style={{ fontSize: 8.5 }}>{item.label}</span>
            <span className="mono" data-testid={`sync-item-${item.key}`} style={{ fontSize: 11.5, color: "var(--text)" }}>{item.value}</span>
          </div>
        )) : <span className="mono dim" style={{ gridColumn: "1 / -1", fontSize: 11 }}>no status yet</span>}
      </div>
      {status && caps && (
        <span className="mono dim" style={{ fontSize: 10 }}>
          period {syncPeriodUs(status.periodTick, caps.tickHz).toFixed(3)} µs at {caps.tickHz / 1e6} MHz
        </span>
      )}

      {S.sync.error && (
        <div data-testid="sync-error" className="mono" style={{ whiteSpace: "pre-wrap", padding: "5px 8px", fontSize: 10, color: "#ef4444", background: "color-mix(in oklab, #ef4444 12%, transparent)", borderRadius: "var(--r-sm)", border: "1px solid color-mix(in oklab, #ef4444 35%, transparent)" }}>
          {S.sync.error}
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <span className="eyebrow">period (ticks, {min}–{max})</span>
        <input className="field mono" data-testid="sync-period-input" value={period} placeholder={status ? String(status.periodTick) : "default"}
          onChange={(e) => setPeriod(e.target.value)} style={{ fontSize: 11, borderColor: periodValid ? undefined : "#ef4444" }} />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
        <button className="btn sm" data-testid="sync-arm" style={{ justifyContent: "center" }} onClick={() => void TcapiStore.syncArm()}>Arm (slave)</button>
        <button className="btn sm" data-testid="sync-master" disabled={!periodValid} style={{ justifyContent: "center" }} onClick={() => void TcapiStore.syncMaster(periodTick)}>Master</button>
        <button className="btn primary sm" data-testid="sync-start" style={{ justifyContent: "center" }} onClick={() => void TcapiStore.syncStart()}>Start</button>
        <button className="btn sm" data-testid="sync-stop" style={{ justifyContent: "center" }} onClick={() => void TcapiStore.syncStop()}>Stop</button>
        <button className="btn sm" data-testid="sync-disarm" style={{ justifyContent: "center" }} onClick={() => void TcapiStore.syncDisarm()}>Disarm</button>
        <button className="btn sm" data-testid="sync-set-period" disabled={periodTick === undefined || !periodValid} style={{ justifyContent: "center" }} onClick={() => periodTick !== undefined && void TcapiStore.syncSetPeriod(periodTick)}>Set period</button>
      </div>
    </div>
  );
}
