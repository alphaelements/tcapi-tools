import { describe, expect, it } from "vitest";
import { TS_EXPORT_COLUMNS, tsCsv, tsJson, type TsExportRow } from "./tsexport";

const ROWS: TsExportRow[] = [
  { idx: 0, inputs: 0x1000, ticks: 150_000, timeKind: "local", computedNs: 1_000_000 },
  { idx: 1, inputs: 0x0, ticks: 9_000_000, timeKind: "global", computedNs: 60_000_000 },
  { idx: 2, inputs: 0x1000, ticks: 9_000_150, timeKind: "holdover", computedNs: 60_001_000 },
];

describe("timestamp export columns", () => {
  it("name the ticks and the time kind, and carry no sync or reconcile column", () => {
    expect(TS_EXPORT_COLUMNS).toEqual(["idx", "inputs", "time_ticks", "time_kind", "timestamp_ns"]);
    for (const old of ["raw_count", "raw_phase", "sync_active", "reconciled"]) {
      expect(TS_EXPORT_COLUMNS).not.toContain(old);
    }
  });
});

describe("tsCsv", () => {
  it("has the header and one row per event with the kind spelled out", () => {
    const lines = tsCsv(ROWS).split("\n");
    expect(lines[0]).toBe("idx,inputs,time_ticks,time_kind,timestamp_ns");
    expect(lines[1]).toBe("0,0x00001000,150000,local,1000000");
    expect(lines[2]).toBe("1,0x00000000,9000000,global,60000000");
    expect(lines[3]).toBe("2,0x00001000,9000150,holdover,60001000");
    expect(lines).toHaveLength(4);
  });

  it("is only the header for no events", () => {
    expect(tsCsv([])).toBe("idx,inputs,time_ticks,time_kind,timestamp_ns");
  });

  it("rounds the nanoseconds to whole numbers", () => {
    const csv = tsCsv([{ ...ROWS[0], computedNs: 1234.6 }]);
    expect(csv.split("\n")[1].endsWith(",1235")).toBe(true);
  });
});

describe("tsJson", () => {
  it("lists events with time_ticks and time_kind and keeps the overflow flag", () => {
    const parsed = JSON.parse(tsJson(ROWS, true));
    expect(parsed.overflow).toBe(true);
    expect(parsed.events).toHaveLength(3);
    expect(parsed.events[1]).toEqual({
      idx: 1,
      inputs: 0,
      time_ticks: 9_000_000,
      time_kind: "global",
      timestamp_ns: 60_000_000,
    });
  });

  it("carries none of the removed keys", () => {
    const text = tsJson(ROWS, false);
    for (const old of ["raw_count", "raw_phase", "sync_active", "reconciled"]) {
      expect(text).not.toContain(old);
    }
  });
});
