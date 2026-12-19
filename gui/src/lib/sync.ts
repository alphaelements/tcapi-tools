// ============================================================
// sync.ts — what the sync panel shows of `sync status`
//
// The panel shows every item of the answer under the name the device uses:
// `state gen freq_ppm residual_tick holdover_ms period_tick seen_tick start`
// and, when the last `sync start_at` was dropped, `start_reason`.
// ============================================================

import type { SyncStatusUi } from "../store/store";

/// The states of the sync servo, as the device names them.
export const SYNC_STATE_NAMES = ["unsynced", "acquiring", "locked", "holdover"] as const;

export interface SyncItem {
  key: string;
  label: string;
  value: string;
}

/// `+1.2000` / `-99.9899`: the offset with its sign and four decimals.
function formatPpm(v: number): string {
  return (v < 0 ? "-" : "+") + Math.abs(v).toFixed(4);
}

/// The items of a sync status in the order of the device's answer;
/// `start_reason` only when there is one.
export function syncItems(s: SyncStatusUi): SyncItem[] {
  const items: [string, string][] = [
    ["state", s.state],
    ["gen", String(s.generation)],
    ["freq_ppm", formatPpm(s.freqPpm)],
    ["residual_tick", String(s.residualTick)],
    ["holdover_ms", String(s.holdoverMs)],
    ["period_tick", String(s.periodTick)],
    ["seen_tick", String(s.seenTick)],
    ["start", s.start],
  ];
  if (s.startReason !== null) items.push(["start_reason", s.startReason]);
  return items.map(([key, value]) => ({ key, label: key, value }));
}

/// A period in ticks as microseconds on the device clock.
export function syncPeriodUs(periodTick: number, tickHz: number): number {
  return (periodTick * 1_000_000) / tickHz;
}
