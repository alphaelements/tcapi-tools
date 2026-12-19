import { describe, expect, it } from "vitest";
import { MockDeviceCore } from "./mock-device-core";
import { PIN_MAP_DEFAULT, mapStageLines, type WirePinMap } from "./pinmap";
import { VALID_DIO_MASK } from "./pins";
import { decodeTsLine } from "./ts-block";

// Rig map: GP0-GP11 outputs, the rest inputs with pull-down and edge events.
const RIG: WirePinMap = {
  ...PIN_MAP_DEFAULT,
  direction: 0xfff,
  pull_down: (VALID_DIO_MASK & ~0xfff) >>> 0,
  edge: (VALID_DIO_MASK & ~0xfff) >>> 0,
};

function rig(): MockDeviceCore {
  return new MockDeviceCore({ flashMap: RIG, loopback: true });
}

describe("rig loopback", () => {
  it("wires the k-th output pin to the k-th input pin, GP26 included", () => {
    const dev = rig();
    dev.execute("write 0x1 0xfff"); // GP0 -> GP12
    expect(dev.inputs).toBe(0x1000);
    dev.execute("write 0x800 0xfff"); // GP11 -> GP26
    expect(dev.inputs).toBe(0x04000000);
  });

  it("leaves the spare input low (pull-down)", () => {
    const dev = rig();
    dev.execute("write 0xfff 0xfff");
    expect(dev.inputs).toBe(0x047ff000); // GP27 has no partner
  });

  it("idles unpartnered inputs high with pull-up", () => {
    const dev = new MockDeviceCore({
      flashMap: { ...RIG, pull_down: 0, pull_up: (VALID_DIO_MASK & ~0xfff) >>> 0 },
      loopback: true,
    });
    expect(dev.inputs).toBe(0x08000000);
  });

  it("applies output polarity: the loopback carries the physical level", () => {
    const dev = new MockDeviceCore({ flashMap: { ...RIG, out_polarity: 0x1 }, loopback: true });
    // logical 0 on GP0 with opol drives the pin high
    expect(dev.inputs).toBe(0x1000);
    dev.execute("write 0x1 0x1");
    expect(dev.inputs).toBe(0);
  });

  it("pushes ! TS blocks for loopback edges only after subscribe on", () => {
    const dev = rig();
    dev.execute("write 0x1 0x1");
    dev.advance(3_000_000);
    expect(dev.takeEvents()).toEqual([]);
    expect(dev.execute("subscribe on")).toEqual(["OK"]);
    dev.advance(100_000);
    dev.execute("write 0x0 0x1");
    // The block leaves with the 2 ms timer, counted from the subscribe.
    dev.advance(1_900_000);
    const [line, ...rest] = dev.takeEvents();
    expect(rest).toEqual([]);
    expect(decodeTsLine(line)).toMatchObject({
      seq: 0,
      end: false,
      kind: 0,
      // The reference is the instant of the subscribe: 3 ms = 450000 ticks.
      time0: 450_000n,
      pins0: 0x1000,
      events: [{ ticks: 465_000n, inputs: 0 }],
    });
  });

  it("captures timestamps for loopback edges while armed, in ticks", () => {
    const dev = rig();
    expect(dev.execute("ts arm 0x1000 rising")).toEqual(["OK"]);
    dev.advance(5000);
    dev.execute("write 0x1 0x1");
    // 5 us at 150 MHz are 750 ticks of the device's own counter.
    expect(dev.execute("ts get 10")).toEqual([
      "OK count=1 overflow=0",
      "  in=0x00001000 t=750 k=0",
    ]);
  });

  it("keeps a ts get at 63 events, the largest the protocol answers", () => {
    const dev = rig();
    dev.execute("ts arm 0x1000 both");
    expect(dev.execute("ts get 64")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("ts get 63")[0]).toBe("OK count=0 overflow=0");
  });
});

describe("virtual time and the pattern engine", () => {
  it("runs steps on the virtual clock and drives the loopback", () => {
    const dev = rig();
    dev.execute("pattern add 0x1:5 0x2:5");
    dev.execute("pattern run once");
    expect(dev.inputs).toBe(0x1000);
    dev.advanceTo(1133); // end of step 0 = 5 * 200 + 133 ns
    expect(dev.inputs).toBe(0x2000);
    dev.advanceTo(2266);
    expect(dev.takeEvents()).toEqual(["! PATTERN_DONE loops=1"]);
    expect(dev.patternState).toBe("done");
  });

  it("refuses to run time backwards", () => {
    const dev = rig();
    dev.advanceTo(100);
    expect(() => dev.advanceTo(99)).toThrow(RangeError);
  });
});

describe("hooks and unsupported verbs", () => {
  it("markTsOverflow makes the next ts get report overflow once", () => {
    const dev = rig();
    dev.execute("ts arm 0x1000 both");
    dev.markTsOverflow();
    expect(dev.execute("ts get 1")[0]).toBe("OK count=0 overflow=1");
    expect(dev.execute("ts get 1")[0]).toBe("OK count=0 overflow=0");
  });

  it("resets drop sync state back to idle", () => {
    const dev = rig();
    expect(dev.execute("sync master")).toEqual(["OK"]);
    expect(dev.execute("reset")).toEqual(["OK"]);
    expect(dev.execute("sync start")).toEqual(["ERR SYNC_STATE"]);
  });

  it("answers sync count as the removed command it is", () => {
    expect(rig().execute("sync count")).toEqual(["ERR UNKNOWN_CMD"]);
  });

  it("a slave locks on the train an external master sends, and events carry global time", () => {
    const dev = rig();
    dev.execute("sync arm");
    dev.syncTrain(150_000);
    dev.advance(20_000_000);
    expect(dev.execute("sync status")[0]).toContain("state=acquiring gen=1");
    dev.advance(40_000_000);
    expect(dev.execute("sync status")[0]).toBe(
      "OK state=locked gen=1 freq_ppm=+0.0000 residual_tick=+0 holdover_ms=0 period_tick=150000 seen_tick=150000 start=idle",
    );
    dev.execute("ts arm 0x1000 rising");
    dev.advance(1_000_000);
    dev.execute("write 0x1 0x1");
    // 61 ms after the marker: 61 * 150000 ticks on the master's time base.
    expect(dev.execute("ts get 1")).toEqual(["OK count=1 overflow=0", "  in=0x00001000 t=9150000 k=1"]);
  });

  it("holds over when the train stops and is unsynced past the guarantee", () => {
    const dev = rig();
    dev.execute("sync arm");
    dev.syncTrain(150_000);
    dev.advance(60_000_000);
    dev.stopSyncTrain();
    dev.advance(10_000_000);
    expect(dev.execute("sync status")[0]).toContain("state=holdover");
    dev.advance(300_000_000);
    expect(dev.execute("sync status")[0]).toContain("state=unsynced");
  });

  it("locks on the 33rd pulse: the marker anchors and the firmware needs 32 updates after it", () => {
    const dev = rig();
    dev.execute("sync arm");
    dev.syncTrain(150_000);
    // Pulse n rises at n ms and is complete 20 ticks (40 for the marker) later: pulse 31 is the 32nd.
    dev.advance(31_001_000);
    expect(dev.execute("sync status")[0]).toContain("state=acquiring");
    dev.advance(1_000_000);
    expect(dev.execute("sync status")[0]).toContain("state=locked");
  });

  it("stays locked for 4 silent periods after the last pulse, then holds over", () => {
    const dev = rig();
    dev.execute("sync arm");
    dev.syncTrain(150_000);
    dev.advance(60_000_000);
    // The pulse that would rise at the stop instant (60 ms) is not sent: the last one rose at 59 ms.
    dev.stopSyncTrain();
    dev.advance(2_500_000); // 3.5 periods of silence
    expect(dev.execute("sync status")[0]).toContain("state=locked");
    dev.advance(1_000_000); // 4.5 periods
    expect(dev.execute("sync status")[0]).toContain("state=holdover");
  });

  it("syncEdge() alone gives a slave no interval to estimate from", () => {
    const dev = rig();
    dev.syncEdge();
    dev.execute("sync arm");
    dev.syncEdge();
    dev.advance(5_000_000);
    expect(dev.execute("sync status")[0]).toContain("state=acquiring gen=1");
    expect(dev.execute("sync status")[0]).toContain("seen_tick=0");
  });

  it("keeps flash state (saved map, device number) over reset and drops RAM state", () => {
    const dev = new MockDeviceCore();
    dev.execute("devnum 7");
    const saved = {
      ...PIN_MAP_DEFAULT,
      direction: 1,
      pull_down: 0xc7ffffe,
      out_default: 1,
      edge: 0xc7ffffe,
    };
    for (const line of mapStageLines(saved)) expect(dev.execute(line)).toEqual(["OK"]);
    expect(dev.execute("map commit")).toEqual(["OK count=0"]);
    expect(dev.currentMap).toEqual(saved);
    expect(dev.execute("map set flags=0")).toEqual(["ERR UNKNOWN_CMD"]);
    dev.execute("reset");
    expect(dev.deviceNumber).toBe(7);
    expect(dev.currentMap).toEqual(PIN_MAP_DEFAULT);
    expect(dev.outputs).toBe(0);
  });
});

describe("safety model beyond the golden transcripts", () => {
  it("trips at the deadline inside one long advance, not at its end", () => {
    const dev = rig();
    dev.execute("wdog 100");
    dev.execute("write 0x1 0x1");
    dev.advance(5_000_000_000); // 5 s in one step
    expect(dev.takeEvents()).toEqual(["! FAILSAFE cause=wdog"]);
    expect(dev.outputs).toBe(0);
    // The event is pushed once, not once per elapsed timeout.
    dev.advance(5_000_000_000);
    expect(dev.takeEvents()).toEqual([]);
  });

  it("keeps the watchdog quiet while the host pings (heartbeat)", () => {
    const dev = rig();
    dev.execute("wdog 100");
    for (let i = 0; i < 40; i++) {
      dev.advance(25_000_000);
      expect(dev.execute("ping 1")).toEqual(["OK pong=1"]);
    }
    expect(dev.takeEvents()).toEqual([]);
    expect(dev.execute("safety")[0]).toContain("failsafe=0");
  });

  it("does not push a failsafe event while DTR is low, but latches", () => {
    const dev = rig();
    dev.execute("wdog 100");
    dev.setDtr(false);
    dev.advance(100_000_000);
    expect(dev.takeEvents()).toEqual([]);
    expect(dev.execute("safety")[0]).toContain("failsafe=1 cause=wdog");
  });

  it("drops the safety state and queued events on reboot", () => {
    const dev = rig();
    dev.execute("excl set 0x3");
    dev.execute("usbsafe on");
    dev.execute("wdog 100");
    dev.advance(100_000_000);
    dev.reboot("bor");
    expect(dev.takeEvents()).toEqual([]);
    expect(dev.execute("safety")).toEqual([
      "OK wdog_ms=0 remaining_ms=0 failsafe=0 cause=none usbsafe=0 excl=0",
    ]);
    expect(dev.execute("rstinfo")).toEqual(["OK cause=bor uptime_ms=0 boot=0x00000002"]);
  });

  it("reports an exclusive violation with the group and its mask", () => {
    const dev = rig();
    dev.execute("excl set 0x6");
    dev.execute("write 0x2 0x2");
    expect(dev.execute("write 0x4 0x4")).toEqual(["ERR EXCLUSIVE group=0 mask=0x00000006"]);
  });
});

describe("feature bits", () => {
  it("answers caps with the configured word and refuses commands whose bit is missing", () => {
    const dev = new MockDeviceCore({ features: 0x03 });
    expect(dev.execute("caps")[0]).toContain("feat=0x00000003");
    expect(new MockDeviceCore().execute("caps")[0]).toContain("feat=0x000001ff");
    for (const line of ["wdog 0", "safety", "failsafe clear", "outputs reset", "excl get", "usbsafe on", "rstinfo", "pads"]) {
      expect(dev.execute(line), line).toEqual(["ERR UNKNOWN_CMD"]);
    }
    expect(dev.execute("ping 1")).toEqual(["OK pong=1"]);
  });

  it("offers a command with just its own bit", () => {
    const dev = new MockDeviceCore({ features: 0x08 });
    expect(dev.execute("excl get")).toEqual(["OK count=0"]);
    expect(dev.execute("wdog 0")).toEqual(["ERR UNKNOWN_CMD"]);
  });
});

describe("function instances in a map (beyond the golden transcripts)", () => {
  function stage(dev: MockDeviceCore, draft: string) {
    expect(dev.execute("map stage count=1")).toEqual(["OK"]);
    expect(dev.execute(`map stage row=0 of=1 data=${draft}`)).toEqual(["OK"]);
  }

  it("sets, starts, reads and stops a pwm instance of the map", () => {
    const dev = new MockDeviceCore();
    stage(dev, "version=3;[fn.pwm0];kind=pwm;pin=GP7");
    expect(dev.execute("map commit")).toEqual(["OK count=1", "  fn=pwm0 state=added"]);
    expect(dev.fnCount).toBe(1);
    expect(dev.execute("pwm state pwm0")).toEqual(["OK running=0 actual=0"]);
    expect(dev.execute("pwm set pwm0 freq_hz=1000 duty_pct=25")[0]).toMatch(
      /^OK requested=25 actual=25 error=0 steps=\d+ step_ns=\d+ freq_hz=1000$/,
    );
    expect(dev.execute("pwm start pwm0")).toEqual(["OK"]);
    expect(dev.execute("pwm state pwm0")).toEqual(["OK running=1 actual=25"]);
    expect(dev.execute("pwm stop pwm0")).toEqual(["OK"]);
    expect(dev.execute("pwm state pwm0")).toEqual(["OK running=0 actual=25"]);
  });

  it("refuses an instance that is not in the map, or of another kind", () => {
    const dev = new MockDeviceCore();
    stage(dev, "version=3;[fn.pwm0];kind=pwm;pin=GP7");
    dev.execute("map commit");
    expect(dev.execute("pwm start nope")).toEqual(["ERR BAD_PARAM fn=nope"]);
    expect(dev.execute("servo start pwm0")).toEqual(["ERR BAD_PARAM fn=pwm0"]);
  });

  it("keeps an instance's run state over a commit that leaves it unchanged", () => {
    const dev = new MockDeviceCore();
    stage(dev, "version=3;[fn.pwm0];kind=pwm;pin=GP7");
    dev.execute("map commit");
    dev.execute("pwm start pwm0");
    stage(dev, "version=3;[fn.pwm0];kind=pwm;pin=GP7");
    // A running instance the draft leaves alone is not refused.
    expect(dev.execute("map commit")).toEqual(["OK count=1", "  fn=pwm0 state=unchanged"]);
    expect(dev.execute("pwm state pwm0")[0]).toBe("OK running=1 actual=0");
    // Changing it is refused without force, and allowed with it.
    stage(dev, "version=3;[fn.pwm0];kind=pwm;pin=GP8");
    expect(dev.execute("map commit")).toEqual(["ERR BUSY fn=pwm0"]);
    expect(dev.execute("map commit force")).toEqual(["OK count=1", "  fn=pwm0 state=changed"]);
  });

  it("refuses a kind that needs the firmware's allocator as not modelled", () => {
    const dev = new MockDeviceCore();
    stage(dev, "version=3;[fn.u0];kind=uart;tx=GP9;rx=GP10");
    expect(() => dev.execute("map commit")).toThrow(/not modelled/);
  });
  it("map fn lists the instances in the order of the map, with their pins and run state", () => {
    const dev = new MockDeviceCore();
    expect(dev.execute("map fn")).toEqual(["OK count=0"]);
    stage(dev, "version=3;[fn.pwm0];kind=pwm;pin=GP7;;[fn.servo0];kind=servo;pin=GP8;autostart=true");
    dev.execute("map commit");
    const rows = [
      "  fn=pwm0 kind=pwm out=GP7 running=0",
      "  fn=servo0 kind=servo out=GP8 running=1",
    ];
    expect(dev.execute("map fn")).toEqual(["OK count=2", ...rows]);
    // The rows add up to the fn_count of map get, which stays one line.
    expect(dev.execute("map get")).toHaveLength(1);
    expect(dev.execute("map get")[0]).toContain("fn_count=2");
    // A page that starts at an instance; a start past the last one is refused.
    expect(dev.execute("map fn 1")).toEqual(["OK count=1", rows[1]]);
    expect(dev.execute("map fn 2")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("map fn 1 2")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("map fn x")).toEqual(["ERR BAD_PARAM"]);
    // It follows the state of the instances and changes nothing.
    dev.execute("pwm start pwm0");
    expect(dev.execute("map fn")[1]).toBe("  fn=pwm0 kind=pwm out=GP7 running=1");
  });
});
