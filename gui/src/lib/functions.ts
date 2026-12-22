// ============================================================
// functions.ts — what the Functions tab knows of function instances
//
// The list of the map's instances (`map fn`: ID, KIND, SIGNALS, RUNNING, the
// columns of `tcapi map fn`), which instance the run controls drive, and the
// text of a shift register's value and state.
// ============================================================

/// The kinds of control with set / start / stop / state: the kinds that have
/// a `<kind> start|stop|state` command set. `clk_count` is driven by `clk`
/// and the three shift register kinds by `shift`.
export const CONTROL_KINDS = ["pwm", "servo", "clk", "shift"] as const;
export type ControlKind = (typeof CONTROL_KINDS)[number];

/// The kind as the backend serializes it: its name, or `{ unknown: <name> }`
/// for a kind the SDK has no name for.
export type WireFnKind = string | { unknown: string };

/// A row of `map fn` as the backend serializes it.
export interface WireFnInstance {
  id: string;
  kind: WireFnKind;
  signals: { signal: string; pin: number }[];
  running: boolean;
  /// The stored settings of the map. A key the row does not carry is absent (the backend leaves
  /// it out), which is not the same as the stored 0 ("unset").
  autostart?: boolean;
  period_ns?: number;
  buf?: number;
}

/// A row of the instance table.
export interface FnInstanceUi {
  id: string;
  kind: string;
  /// `<signal>=GP<n>` of each signal, in the order of the map.
  signals: string;
  /// The same, one entry per pin (a signal with several pins, the chip selects of an SPI bus, repeats).
  signalPins: { signal: string; pin: number }[];
  running: boolean;
  /// The stored settings of the map (`autostart`, `period_ns`, `buf`), as the row has them: absent
  /// when the row does not carry the key, and 0 is the stored "unset".
  autostart?: boolean;
  periodNs?: number;
  buf?: number;
  /// The control that drives it; null for the kinds the GUI has no controls for.
  control: ControlKind | null;
}

export function kindName(kind: WireFnKind): string {
  return typeof kind === "string" ? kind : kind.unknown;
}

export function signalsText(signals: readonly { signal: string; pin: number }[]): string {
  return signals.map((s) => `${s.signal}=GP${s.pin}`).join(" ");
}

export function controlKindOf(kind: string): ControlKind | null {
  switch (kind) {
    case "pwm":
    case "servo":
    case "clk":
      return kind;
    case "clk_count":
      return "clk";
    case "shift_in":
    case "shift_in_per":
    case "shift_out":
      return "shift";
    default:
      return null;
  }
}

export function toInstanceUi(wire: WireFnInstance): FnInstanceUi {
  const kind = kindName(wire.kind);
  return {
    id: wire.id,
    kind,
    signals: signalsText(wire.signals),
    signalPins: wire.signals.map((s) => ({ signal: s.signal, pin: s.pin })),
    running: wire.running,
    ...(wire.autostart === undefined ? {} : { autostart: wire.autostart }),
    ...(wire.period_ns === undefined ? {} : { periodNs: wire.period_ns }),
    ...(wire.buf === undefined ? {} : { buf: wire.buf }),
    control: controlKindOf(kind),
  };
}

/// A shift register value typed by the user as `0x` and hex digits (the prefix
/// may be left out); null when it is not that.
export function normalizeHex(text: string): string | null {
  const m = /^(?:0[xX])?([0-9a-fA-F]+)$/.exec(text.trim());
  return m ? `0x${m[1]}` : null;
}

/// What `shift_state` answers: whether the instance runs and the value it
/// holds (an output's shadow) or shows (an input); no value while a periodic
/// capture owns the machine.
export interface WireShiftState {
  running: boolean;
  bits: number | null;
  value: string | null;
  shadow: boolean;
}

export function shiftStateText(id: string, state: WireShiftState): string {
  const run = state.running ? "running" : "stopped";
  if (state.value === null) {
    return `${id}: ${run} · capturing (samples come with shift read and the event stream)`;
  }
  const detail = [state.bits === null ? null : `${state.bits} bit`, state.shadow ? "shadow" : null]
    .filter((d): d is string => d !== null)
    .join(", ");
  return `${id}: ${run} · ${state.value}${detail === "" ? "" : ` (${detail})`}`;
}
