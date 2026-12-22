// ============================================================
// fn-edit.ts — editing the function instances of the map
//
// The editor works on drafts: every field is the text the user typed, so a
// half-typed pin list is not lost and a wrong one is shown, not dropped.
// This module turns the device's instance list into drafts, checks drafts
// against `caps fn` and `map usage` while the user types (the device's
// `map check` stays the last word), and builds what the backend is sent.
// The checks follow the VS Code extension's editor (`mapDraft.ts`).
// ============================================================
import type { WirePinMap } from "./pinmap";
import { VALID_DIO_MASK } from "./pins";
import type { FnInstanceUi } from "./functions";

/// The function kinds the editor knows how to edit; a kind outside this list
/// is never offered, whatever `caps fn` says.
export const EDITABLE_KIND_NAMES: readonly string[] = [
  "spi",
  "i2c",
  "pwm",
  "servo",
  "clk",
  "clk_count",
  "shift_in",
  "shift_in_per",
  "shift_out",
  "uart",
];

/// The kinds that drive their pins continuously: only these have `autostart`.
export const CONTINUOUS_KINDS: readonly string[] = ["pwm", "servo", "clk", "clk_count"];

/// The kinds with one signal: a draft writes its pin as `pin` (`caps fn` names it `out`).
const SOLE_SIGNAL_KINDS: readonly string[] = ["pwm", "servo", "clk", "clk_count"];

/// The signal that takes a list of pins (one chip select per device on the bus).
const MULTI_PIN_SIGNAL = "cs";

/// An instance id the device accepts: `[a-z0-9_]`, 1-12 characters.
const FN_ID = /^[a-z0-9_]{1,12}$/;
const FN_ID_MAX = 12;

/// The part of a `caps fn` row the editor reads (the store's `FnKindUi`).
export interface KindCaps {
  kind: string;
  signals: string[];
  /// Physical GP bit mask of the pins the kind can use.
  pins: number;
  limits: [string, string][];
}

/// The part of a `map usage` row the editor reads (the store's `KindUsageUi`).
export interface KindUsage {
  kind: string;
  left: number;
  bufTotal: number;
}

/// An instance as it is edited. `pinText` is keyed by the signal name of `caps fn`;
/// `periodText` and `bufText` are empty (or absent) when the key is not set.
export interface FnDraft {
  id: string;
  kind: string;
  pinText: Record<string, string>;
  autostart?: boolean;
  periodText?: string;
  bufText?: string;
}

/// What `map_apply_instances` is sent for one instance (the backend's `FnEdit`).
export interface WireFnEdit {
  id: string;
  kind: string;
  signals: { signal: string; pins: number[] }[];
  autostart: boolean | null;
  period_ns: number | null;
  buf_kb: number | null;
}

/// One thing the editor refuses, and where. `field` is a signal name, `id`,
/// `kind`, `pins`, `autostart`, `periodNs` or `bufKb`.
export interface FnIssue {
  id: string;
  field: string;
  message: string;
}

/// The instances among `ids` that a diagnostic of the device names: the `fn=<id>` of a
/// continuation line (`ERR NO_RESOURCE`, `ERR BUSY`) and the `owner=fn.<id>` of a pin conflict
/// (`ERR BAD_MAP`). `null` is no diagnostic.
export function flaggedByDevice(diagnostic: string | null, ids: readonly string[]): Set<string> {
  const named = new Set<string>();
  if (diagnostic === null) return named;
  for (const match of diagnostic.matchAll(/(?:^|\s)(?:fn=|owner=fn\.)([a-z0-9_]+)(?=\s|$)/g)) named.add(match[1]);
  return new Set(ids.filter((id) => named.has(id)));
}

/// The rows of `caps fn` the editor can edit: kinds it knows, announced by the device.
export function editableKinds<T extends { kind: string }>(kinds: readonly T[]): T[] {
  return kinds.filter((row) => EDITABLE_KIND_NAMES.includes(row.kind));
}

/// The value of a kind-specific key of a `caps fn` row.
export function limitOf(row: KindCaps, key: string): string | undefined {
  return row.limits.find(([name]) => name === key)?.[1];
}

const isDioPin = (pin: number): boolean => pin >= 0 && pin <= 31 && ((VALID_DIO_MASK >>> pin) & 1) === 1;

/// The pin numbers in `text` (`GP7`, `7`, lists separated by commas or spaces),
/// and the tokens that are not pins.
export function parsePins(text: string): { pins: number[]; bad: string[] } {
  const pins: number[] = [];
  const bad: string[] = [];
  for (const token of text.split(/[,\s]+/).filter((part) => part !== "")) {
    const match = /^(?:GP)?(\d{1,2})$/i.exec(token);
    if (match) pins.push(Number(match[1]));
    else bad.push(token);
  }
  return { pins, bad };
}

/// Pins as the editor writes them: `GP5, GP6`.
export function pinsText(pins: readonly number[]): string {
  return pins.map((pin) => `GP${pin}`).join(", ");
}

/// The mask of every pin the drafts name.
export function ownedPins(drafts: readonly FnDraft[]): number {
  let mask = 0;
  for (const fn of drafts) {
    for (const text of Object.values(fn.pinText)) {
      for (const pin of parsePins(text).pins) if (pin <= 31) mask |= 1 << pin;
    }
  }
  return mask >>> 0;
}

/// A new, empty instance of `kind` with a free id (`spi0`, `spi1`, ...) and no
/// pins: which pins to use is the user's choice.
export function newDraft(kind: string, existing: readonly FnDraft[]): FnDraft {
  const base = kind.replace(/_/g, "").slice(0, FN_ID_MAX - 2);
  const taken = new Set(existing.map((fn) => fn.id));
  let index = 0;
  while (taken.has(`${base}${index}`)) index++;
  return { id: `${base}${index}`, kind, pinText: {} };
}

/// A field of whole numbers: empty is "not set" (`undefined`), anything else the number typed.
function numberOf(text: string | undefined): number | undefined {
  return text === undefined || text.trim() === "" ? undefined : Number(text);
}

function wholeNumber(value: number): boolean {
  return Number.isInteger(value) && value >= 1;
}

/// What is wrong with `drafts` against the device's `caps fn` and `map usage`.
/// `applied` is the kinds of the instances the device runs, when they are known
/// (`null` otherwise): the capacity `map usage` leaves is next to them, so it
/// is only checked when they are known.
export function validateDrafts(
  drafts: readonly FnDraft[],
  kinds: readonly KindCaps[],
  usage: readonly KindUsage[],
  applied: readonly string[] | null,
): FnIssue[] {
  const issues: FnIssue[] = [];
  const issue = (fn: FnDraft, field: string, message: string) => issues.push({ id: fn.id, field, message });
  const editable = editableKinds(kinds);
  const seenIds = new Set<string>();
  const usedPins = new Map<number, string>();

  for (const fn of drafts) {
    if (!FN_ID.test(fn.id)) {
      issue(fn, "id", `The id must be 1 to ${FN_ID_MAX} characters of a-z, 0-9 and _.`);
    } else if (seenIds.has(fn.id)) {
      issue(fn, "id", `The id ${fn.id} is used by another instance.`);
    }
    seenIds.add(fn.id);

    const row = editable.find((kind) => kind.kind === fn.kind);
    if (!row) {
      issue(fn, "kind", `The device does not offer the function kind ${fn.kind}.`);
      continue;
    }

    let pinCount = 0;
    for (const [signal, text] of Object.entries(fn.pinText)) {
      if (!row.signals.includes(signal)) {
        // A signal the kind lacks is only an error when it names pins.
        if (text.trim() !== "") issue(fn, signal, `${fn.kind} has no signal ${signal} (it has ${row.signals.join(", ")}).`);
        continue;
      }
      const { pins, bad } = parsePins(text);
      for (const token of bad) issue(fn, signal, `${token} is not a pin.`);
      const limit = signal === MULTI_PIN_SIGNAL ? Number(limitOf(row, "cs_max") ?? Number.POSITIVE_INFINITY) : 1;
      if (pins.length > limit) {
        issue(fn, signal, `${fn.kind} ${signal} takes at most ${limit} ${limit === 1 ? "pin" : "pins"}.`);
      }
      for (const pin of pins) {
        pinCount++;
        if (!isDioPin(pin)) {
          issue(fn, signal, `GP${pin} is not a digital I/O pin.`);
        } else if (((row.pins >>> pin) & 1) === 0) {
          issue(fn, signal, `${fn.kind} cannot use GP${pin}.`);
        }
        const owner = usedPins.get(pin);
        if (owner !== undefined) {
          issue(fn, signal, `GP${pin} is already used by ${owner}.`);
        } else {
          usedPins.set(pin, `${fn.id}.${signal}`);
        }
      }
    }
    if (pinCount === 0) issue(fn, "pins", `${fn.id} needs at least one pin.`);

    if (fn.autostart !== undefined && !CONTINUOUS_KINDS.includes(fn.kind)) {
      issue(fn, "autostart", `${fn.kind} does not drive its pins continuously, so it has no autostart.`);
    }
    const period = numberOf(fn.periodText);
    if (period !== undefined) {
      if (limitOf(row, "period_ns_default") === undefined) {
        issue(fn, "periodNs", `${fn.kind} has no period setting.`);
      } else if (!wholeNumber(period) || period > 0xffff_ffff) {
        issue(fn, "periodNs", "The period must be a whole number of nanoseconds, 1 or more.");
      }
    }
    const buf = numberOf(fn.bufText);
    if (buf !== undefined) {
      const total = usage.find((u) => u.kind === fn.kind)?.bufTotal;
      if (limitOf(row, "burst_buf") === undefined) {
        issue(fn, "bufKb", `${fn.kind} has no on-board buffer.`);
      } else if (!wholeNumber(buf) || (total !== undefined && buf > total)) {
        issue(fn, "bufKb", `The buffer must be a whole number of KB, 1${total === undefined ? " or more" : ` to ${total}`}.`);
      }
    }
  }

  if (applied !== null) {
    for (const row of editable) {
      const entry = usage.find((u) => u.kind === row.kind);
      if (!entry) continue;
      const running = applied.filter((kind) => kind === row.kind).length;
      const capacity = entry.left + running;
      for (const fn of drafts.filter((d) => d.kind === row.kind).slice(capacity)) {
        issue(fn, "kind", `The device has room for ${capacity} ${row.kind} ${capacity === 1 ? "instance" : "instances"}.`);
      }
    }
  }
  return issues;
}

/// What the backend is sent for `draft`: the signals in the order of `caps fn`
/// (a signal left empty is left out), a sole signal as `pin`, unset keys `null`.
/// The draft is expected to have passed {@link validateDrafts}.
export function toWireEdit(draft: FnDraft, kinds: readonly KindCaps[]): WireFnEdit {
  const row = kinds.find((k) => k.kind === draft.kind);
  const names = row?.signals ?? Object.keys(draft.pinText);
  const sole = SOLE_SIGNAL_KINDS.includes(draft.kind);
  const signals = names
    .map((signal) => ({ signal: sole ? "pin" : signal, pins: parsePins(draft.pinText[signal] ?? "").pins }))
    .filter((s) => s.pins.length > 0);
  return {
    id: draft.id,
    kind: draft.kind,
    signals,
    autostart: draft.autostart ?? null,
    period_ns: numberOf(draft.periodText) ?? null,
    buf_kb: numberOf(draft.bufText) ?? null,
  };
}

/// The draft of an instance the device runs (`map fn`): the pins of each signal.
/// What `map fn` does not report (`autostart`, `period_ns`, `buf`) is not set.
export function draftFromInstance(row: FnInstanceUi): FnDraft {
  const pinText: Record<string, string> = {};
  const bySignal = new Map<string, number[]>();
  for (const { signal, pin } of row.signalPins) bySignal.set(signal, [...(bySignal.get(signal) ?? []), pin]);
  for (const [signal, pins] of bySignal) pinText[signal] = pinsText(pins);
  return { id: row.id, kind: row.kind, pinText };
}

/// The pins of a draft as the device lists them, for comparing a remembered draft with a row.
function pinsOf(draft: FnDraft): string {
  return Object.entries(draft.pinText)
    .map(([signal, text]) => `${signal}=${parsePins(text).pins.join(",")}`)
    .filter((entry) => !entry.endsWith("="))
    .sort()
    .join(" ");
}

/// The drafts of the instances the device runs. An instance that is the one
/// remembered in `known` (same id, kind and pins) keeps the settings the
/// device does not report; any other is read from its row alone.
export function reconcileDrafts(rows: readonly FnInstanceUi[], known: readonly FnDraft[]): FnDraft[] {
  return rows.map((row) => {
    const fresh = draftFromInstance(row);
    const was = known.find((d) => d.id === fresh.id && d.kind === fresh.kind);
    return was !== undefined && pinsOf(was) === pinsOf(fresh) ? was : fresh;
  });
}

/// The pin map to send along with the instances: a pin an instance owns (or
/// just stopped owning) is not the digital map's to state, and a draft that
/// lists an owned pin is refused, so those pins go back to the device default
/// (an input with pull-down and edge events). `released` is a pin mask.
export function pinMapForInstances(map: WirePinMap, released: number): WirePinMap {
  const keep = ~released >>> 0;
  return {
    ...map,
    direction: (map.direction & keep) >>> 0,
    pull_up: (map.pull_up & keep) >>> 0,
    pull_down: (map.pull_down | (released & VALID_DIO_MASK)) >>> 0,
    out_default: (map.out_default & keep) >>> 0,
    out_polarity: (map.out_polarity & keep) >>> 0,
    in_polarity: (map.in_polarity & keep) >>> 0,
    edge: (map.edge | (released & VALID_DIO_MASK)) >>> 0,
  };
}
