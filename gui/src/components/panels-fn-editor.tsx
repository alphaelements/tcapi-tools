// ============================================================
// panels-fn-editor.tsx — editing the function instances of the map
//
// Part of the Functions tab. The instances of the device's map (`map fn`) are
// loaded as a draft: add an instance of a kind `caps fn` announces, type its
// id, the pins of each signal and the optional keys, remove one. Every field
// is checked against `caps fn` and `map usage` while it is typed (a pin two
// instances claim, a pin the kind cannot use, more chip selects than the bus
// has, a kind with no room left). Apply sends the pin map of the Output tab and
// these instances together as one map: `map stage`, `map check`, `map commit`;
// the check's refusal is shown with the device's own diagnostics, and an
// instance the diagnostics name (`fn=<id>`, `owner=fn.<id>`) is marked in the
// editor. Nothing is edited or applied before `map fn` and `caps fn` are read.
// ============================================================
import { useState } from "react";
import {
  CONTINUOUS_KINDS,
  editableKinds,
  flaggedByDevice,
  limitOf,
  parsePins,
  pinsText,
  type FnDraft,
  type FnIssue,
} from "../lib/fn-edit";
import { TcapiStore, useStore } from "../store/store";

const INVALID = { borderColor: "#ef4444" } as const;
const FLAGGED = "#ef4444";

/// The pins an instance takes, `GP2, GP3`, or a dash when it names none.
function occupied(draft: FnDraft): string {
  const pins = Object.values(draft.pinText).flatMap((text) => parsePins(text).pins);
  return pins.length === 0 ? "-" : pinsText([...pins].sort((a, b) => a - b));
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
      <span className="eyebrow" style={{ fontSize: 8.5 }}>{label}</span>
      {children}
    </label>
  );
}

function InstanceCard({ draft, index, issues, flagged }: { draft: FnDraft; index: number; issues: FnIssue[]; flagged: boolean }) {
  const S = TcapiStore.get();
  const row = S.functions.kinds.find((k) => k.kind === draft.kind);
  const bad = (field: string) => issues.some((i) => i.id === draft.id && i.field === field);
  return (
    <div
      data-testid={`fn-edit-${index}`}
      data-device-flagged={flagged ? "true" : "false"}
      title={flagged ? "The device's diagnostics name this instance" : undefined}
      style={{ border: `1px solid ${flagged ? FLAGGED : "var(--border-soft)"}`, borderRadius: "var(--r-sm)", padding: 8, display: "flex", flexDirection: "column", gap: 6, ...(flagged ? { boxShadow: `inset 3px 0 0 ${FLAGGED}` } : {}) }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <input
          className="field mono"
          aria-label={`instance ${index} id`}
          data-testid={`fn-edit-id-${index}`}
          value={draft.id}
          style={{ width: 96, fontSize: 11, ...(bad("id") ? INVALID : {}) }}
          onChange={(e) => TcapiStore.fnDraftEdit(index, { id: e.target.value })}
        />
        <span className="eyebrow">{draft.kind}</span>
        <span className="mono dim" data-testid={`fn-edit-pins-${index}`} style={{ fontSize: 10, flex: 1 }}>{occupied(draft)}</span>
        <button className="btn ghost sm" aria-label={`remove ${draft.id}`} data-testid={`fn-edit-remove-${index}`} onClick={() => TcapiStore.fnDraftRemove(index)}>×</button>
      </div>
      {row && (
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
          {row.signals.map((signal) => (
            <Field key={signal} label={signal}>
              <input
                className="field mono"
                data-testid={`fn-edit-pin-${index}-${signal}`}
                placeholder={signal === "cs" ? "GP5, GP6" : "GP7"}
                value={draft.pinText[signal] ?? ""}
                style={{ fontSize: 11, ...(bad(signal) || bad("pins") ? INVALID : {}) }}
                onChange={(e) => TcapiStore.fnDraftSetPins(index, signal, e.target.value)}
              />
            </Field>
          ))}
          {limitOf(row, "period_ns_default") !== undefined && (
            <Field label={`period (ns, ${limitOf(row, "period_ns_default")} if empty)`}>
              <input
                className="field mono"
                inputMode="numeric"
                data-testid={`fn-edit-period-${index}`}
                value={draft.periodText ?? ""}
                style={{ fontSize: 11, ...(bad("periodNs") ? INVALID : {}) }}
                onChange={(e) => TcapiStore.fnDraftEdit(index, { periodText: e.target.value === "" ? undefined : e.target.value })}
              />
            </Field>
          )}
          {limitOf(row, "burst_buf") !== undefined && (
            <Field label="buffer (KB)">
              <input
                className="field mono"
                inputMode="numeric"
                data-testid={`fn-edit-buf-${index}`}
                value={draft.bufText ?? ""}
                style={{ fontSize: 11, ...(bad("bufKb") ? INVALID : {}) }}
                onChange={(e) => TcapiStore.fnDraftEdit(index, { bufText: e.target.value === "" ? undefined : e.target.value })}
              />
            </Field>
          )}
          {CONTINUOUS_KINDS.includes(draft.kind) && (
            <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 10.5, color: "var(--text-secondary)" }}>
              <input
                type="checkbox"
                data-testid={`fn-edit-autostart-${index}`}
                checked={draft.autostart === true}
                onChange={(e) => TcapiStore.fnDraftEdit(index, { autostart: e.target.checked ? true : undefined })}
              />
              autostart
            </label>
          )}
        </div>
      )}
    </div>
  );
}

export function InstanceEditor() {
  useStore(["map"]);
  const S = TcapiStore.get();
  const F = S.functions;
  const kinds = editableKinds(F.kinds);
  const [kind, setKind] = useState("");
  const [force, setForce] = useState(false);
  const issues = TcapiStore.fnIssues();
  const connected = S.connStatus === "connected";
  // Reading is over: the device's instances (`map fn`) and its kinds (`caps fn`) are known.
  const ready = F.instancesLoaded && F.kinds.length > 0;
  const flagged = flaggedByDevice(S.mapResult.error, F.draft.map((d) => d.id));
  const chosen = kind !== "" && kinds.some((k) => k.kind === kind) ? kind : (kinds[0]?.kind ?? "");

  return (
    <div data-testid="fn-editor" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span className="eyebrow">edit instances</span>
        {F.draftDirty && <span className="chip mono" data-testid="fn-edit-dirty">edited</span>}
        <div style={{ flex: 1 }} />
        <button className="btn ghost sm" data-testid="fn-edit-reload" title="Throw the edits away and read the instances from the device" onClick={() => void TcapiStore.fnDraftReload()}>Discard</button>
      </div>

      {!ready ? (
        <div className="mono dim" data-testid="fn-edit-none" style={{ fontSize: 10.5 }}>
          {F.instancesLoaded ? "Reading the device's function kinds…" : "Reading the instances of the device… Nothing can be edited or applied until they are read."}
        </div>
      ) : kinds.length === 0 ? (
        <div className="mono dim" data-testid="fn-edit-none" style={{ fontSize: 10.5 }}>
          This device offers no function kind this editor can edit.
        </div>
      ) : (
        <div style={{ display: "flex", gap: 6 }}>
          <select className="field" aria-label="function kind" data-testid="fn-edit-kind" value={chosen} onChange={(e) => setKind(e.target.value)} style={{ flex: 1, fontSize: 11 }}>
            {kinds.map((k) => <option key={k.kind} value={k.kind}>{k.kind}</option>)}
          </select>
          <button className="btn sm" data-testid="fn-edit-add" onClick={() => TcapiStore.fnDraftAdd(chosen)}>Add</button>
        </div>
      )}

      {ready && F.draft.length === 0 && kinds.length > 0 && (
        <div className="mono dim" data-testid="fn-edit-empty" style={{ fontSize: 10.5 }}>No instances. Applying an empty list removes every instance from the device.</div>
      )}
      {ready && F.draft.map((d, i) => <InstanceCard key={i} draft={d} index={i} issues={issues} flagged={flagged.has(d.id)} />)}

      {ready && issues.length > 0 && (
        <ul className="mono" data-testid="fn-edit-issues" style={{ margin: 0, paddingLeft: 16, fontSize: 10, color: "#ef4444" }}>
          {issues.map((issue, i) => <li key={i}>{issue.id}: {issue.message}</li>)}
        </ul>
      )}

      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <button
          className="btn primary sm"
          data-testid="fn-edit-apply"
          style={{ flex: 1, justifyContent: "center" }}
          disabled={!connected || !ready || issues.length > 0}
          title={issues.length > 0 ? "Fix the listed issues first" : !ready ? "The device's instances are not read yet" : undefined}
          onClick={() => void TcapiStore.applyInstances(force)}
        >
          Apply instances
        </button>
        <label style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 10.5, color: "var(--text-secondary)" }} title="Let the commit change a running instance (map commit force)">
          <input type="checkbox" data-testid="fn-edit-force" checked={force} onChange={(e) => setForce(e.target.checked)} />
          force
        </label>
      </div>
      <span className="mono dim" style={{ fontSize: 9.5 }}>
        Apply sends the pin map of the Output tab together with these instances (map stage, check, commit). A pin an instance owns is taken out of the pin map.
      </span>
      <span className="mono dim" data-testid="fn-edit-unreported-note" style={{ fontSize: 9.5 }}>
        The device does not report autostart, period or buffer. An instance that was not applied from this editor starts here without them, and Apply sends it without them.
      </span>
    </div>
  );
}
