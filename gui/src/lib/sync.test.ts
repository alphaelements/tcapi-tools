import { describe, expect, it } from "vitest";
import { SYNC_STATE_NAMES, syncItems, syncPeriodUs } from "./sync";
import type { SyncStatusUi } from "../store/store";

const LOCKED: SyncStatusUi = {
  state: "locked",
  generation: 2,
  freqPpm: 1.2,
  residualTick: -3,
  holdoverMs: 0,
  periodTick: 150_000,
  seenTick: 150_001,
  start: "started",
  startReason: null,
};

describe("syncItems", () => {
  it("lists the eight items of a status that has no start_reason, with the device's names", () => {
    expect(syncItems(LOCKED)).toEqual([
      { key: "state", label: "state", value: "locked" },
      { key: "gen", label: "gen", value: "2" },
      { key: "freq_ppm", label: "freq_ppm", value: "+1.2000" },
      { key: "residual_tick", label: "residual_tick", value: "-3" },
      { key: "holdover_ms", label: "holdover_ms", value: "0" },
      { key: "period_tick", label: "period_tick", value: "150000" },
      { key: "seen_tick", label: "seen_tick", value: "150001" },
      { key: "start", label: "start", value: "started" },
    ]);
  });

  it("adds start_reason, the ninth item, when the start was dropped", () => {
    const items = syncItems({ ...LOCKED, start: "dropped", startReason: "not_locked" });
    expect(items).toHaveLength(9);
    expect(items[8]).toEqual({ key: "start_reason", label: "start_reason", value: "not_locked" });
  });

  it("shows a missing start_reason as no item, not as an error", () => {
    expect(syncItems({ ...LOCKED, start: "idle" }).some((i) => i.key === "start_reason")).toBe(false);
  });

  it("signs the frequency offset like the wire does", () => {
    const ppm = (v: number) => syncItems({ ...LOCKED, freqPpm: v })[2].value;
    expect(ppm(-99.9899)).toBe("-99.9899");
    expect(ppm(0)).toBe("+0.0000");
    expect(ppm(100.01009)).toBe("+100.0101");
  });

  it("shows each servo state as itself", () => {
    for (const state of SYNC_STATE_NAMES) {
      expect(syncItems({ ...LOCKED, state })[0].value).toBe(state);
    }
    expect(new Set(SYNC_STATE_NAMES).size).toBe(4);
  });
});

describe("syncPeriodUs", () => {
  it("converts a period in ticks to microseconds on the device clock", () => {
    expect(syncPeriodUs(150_000, 150_000_000)).toBe(1000);
    expect(syncPeriodUs(1000, 150_000_000)).toBeCloseTo(6.667, 3);
  });
});
