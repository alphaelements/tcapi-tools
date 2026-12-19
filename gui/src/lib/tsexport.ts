// ============================================================
// tsexport.ts — CSV / JSON export of a timestamp capture
//
// The columns are what the device reports: the time in ticks of its time base
// (`time_ticks`), which time base that is (`time_kind`: local, global or
// holdover) and the same time in nanoseconds on that base (`timestamp_ns`).
// ============================================================

import { fmt } from "./fmt";

/// Which time base a timestamp is on (`k=` of `ts get`).
export type TimeKindName = "local" | "global" | "holdover";

/// One captured event as the export sees it.
export interface TsExportRow {
  idx: number;
  inputs: number;
  /// Time in ticks of the device time base.
  ticks: number;
  timeKind: TimeKindName;
  /// The time in nanoseconds on that time base.
  computedNs: number;
}

/// The export columns, in order.
export const TS_EXPORT_COLUMNS = ["idx", "inputs", "time_ticks", "time_kind", "timestamp_ns"] as const;

export function tsCsv(rows: readonly TsExportRow[]): string {
  const header = TS_EXPORT_COLUMNS.join(",");
  const body = rows.map((r) =>
    [r.idx, fmt.hex(r.inputs), r.ticks, r.timeKind, Math.round(r.computedNs)].join(","),
  );
  return [header, ...body].join("\n");
}

export function tsJson(rows: readonly TsExportRow[], overflow: boolean): string {
  return JSON.stringify(
    {
      overflow,
      events: rows.map((r) => ({
        idx: r.idx,
        inputs: r.inputs,
        time_ticks: r.ticks,
        time_kind: r.timeKind,
        timestamp_ns: Math.round(r.computedNs),
      })),
    },
    null,
    2,
  );
}
