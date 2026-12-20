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

function stage(dev: MockDeviceCore, draft: string) {
  expect(dev.execute("map stage count=1")).toEqual(["OK"]);
  expect(dev.execute(`map stage row=0 of=1 data=${draft}`)).toEqual(["OK"]);
}

describe("function instances in a map (beyond the golden transcripts)", () => {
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

  it("holds a bus kind in the map and lists it, without driving it", () => {
    const dev = new MockDeviceCore();
    stage(dev, "version=3;[fn.u0];kind=uart;tx=GP9;rx=GP10");
    expect(dev.execute("map commit")).toEqual(["OK count=1", "  fn=u0 state=added"]);
    expect(dev.execute("map fn")).toEqual(["OK count=1", "  fn=u0 kind=uart tx=GP9 rx=GP10 running=0"]);
    expect(dev.execute("uart state u0")).toEqual(["ERR UNKNOWN_CMD"]);
  });

  it("refuses a kind the model does not know as not modelled", () => {
    const dev = new MockDeviceCore();
    stage(dev, "version=3;[fn.u0];kind=x_unknown;tx=GP9");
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

describe("shift register instances (beyond the golden transcripts)", () => {
  /// A device whose map holds one instance of each shift kind (GP10-12 / GP14-16 / GP17-21).
  function shiftDevice(extra = ""): MockDeviceCore {
    const dev = new MockDeviceCore();
    stage(
      dev,
      "version=3;[fn.keys0];kind=shift_in;clk=GP10;data=GP11;load=GP12;;" +
        "[fn.keyp];kind=shift_in_per;clk=GP14;data=GP15;load=GP16;;" +
        `[fn.leds0];kind=shift_out;clk=GP17;data=GP18;latch=GP19;oe=GP20;clear=GP21${extra}`,
    );
    expect(dev.execute("map commit")[0]).toBe("OK count=3");
    return dev;
  }

  it("lists the shift instances in map fn with their signals and run state", () => {
    const dev = shiftDevice();
    expect(dev.execute("map fn")).toEqual([
      "OK count=3",
      "  fn=keys0 kind=shift_in clk=GP10 data=GP11 load=GP12 running=0",
      "  fn=keyp kind=shift_in_per clk=GP14 data=GP15 load=GP16 running=0",
      "  fn=leds0 kind=shift_out clk=GP17 data=GP18 latch=GP19 oe=GP20 clear=GP21 running=0",
    ]);
    dev.execute("shift set leds0 value=0x5A");
    expect(dev.execute("map fn")[3]).toContain("running=1");
    dev.execute("shift stop leds0");
    expect(dev.execute("map fn")[3]).toContain("running=0");
  });

  it("reads the value the app drives into an input", () => {
    const dev = shiftDevice();
    dev.driveShiftInput("keys0", "0xA5");
    expect(dev.execute("shift get keys0")).toEqual(["OK bits=8 value=0xA5"]);
    dev.driveShiftInput("keys0", "0x3C");
    expect(dev.execute("shift get keys0")).toEqual(["OK bits=8 value=0x3C"]);
    // An output has no inputs to drive.
    expect(() => dev.driveShiftInput("leds0", "0x1")).toThrow();
    expect(() => dev.driveShiftInput("ghost", "0x1")).toThrow(RangeError);
  });

  it("answers an unwired input with zeros", () => {
    const dev = shiftDevice();
    expect(dev.execute("shift get keys0")).toEqual(["OK bits=8 value=0x00"]);
  });

  it("keeps an output's content across a stop and sends it again at the next start", () => {
    const dev = shiftDevice();
    dev.execute("shift set leds0 value=0xA5");
    dev.execute("shift stop leds0");
    expect(dev.execute("shift get leds0")).toEqual(["OK bits=8 value=0xA5 source=shadow"]);
    expect(dev.execute("shift start leds0")).toEqual(["OK"]);
    expect(dev.execute("shift start leds0")).toEqual(["ERR BUSY"]);
  });

  it("stops a running output and a capture with outputs reset", () => {
    const dev = shiftDevice();
    dev.execute("shift set leds0 value=0xFF");
    dev.execute("shift start keyp period_us=1000");
    expect(dev.execute("map fn").filter((l) => l.includes("running=1"))).toHaveLength(2);
    dev.execute("outputs reset");
    expect(dev.execute("map fn").filter((l) => l.includes("running=1"))).toHaveLength(0);
  });

  it("refuses to change a running instance of a map without force, and gives its driver back", () => {
    const dev = shiftDevice();
    dev.execute("shift set leds0 value=0xFF");
    stage(dev, "version=3;[fn.leds0];kind=shift_out;clk=GP17;data=GP18;latch=GP19;oe=GP20");
    expect(dev.execute("map commit")[0]).toBe("ERR BUSY fn=leds0");
    expect(dev.execute("map commit force")[0]).toBe("OK count=3");
    // The instance is new: it starts from its defaults, and its content is gone.
    expect(dev.execute("shift get leds0")).toEqual(["OK bits=8 value=0x00 source=shadow"]);
    expect(dev.execute("map fn")[1]).toContain("running=0");
  });

  it("takes exactly ceil(bits / 4) digits of a width that is not whole bytes", () => {
    const dev = shiftDevice();
    expect(dev.execute("shift set leds0 bits=12 value=0xABC")).toEqual(["OK"]);
    expect(dev.execute("shift get leds0")).toEqual(["OK bits=12 value=0xABC source=shadow"]);
    // The padded form of two whole bytes is one digit too many (the SDK drops it).
    expect(dev.execute("shift set leds0 bits=12 value=0x0ABC")).toEqual(["ERR BAD_PARAM"]);
  });

  it("keeps the driver of an instance the next commit leaves unchanged", () => {
    const dev = shiftDevice();
    dev.execute("shift cfg leds0 bits=16");
    dev.execute("shift set leds0 value=0xABCD");
    stage(
      dev,
      "version=3;[fn.keys0];kind=shift_in;clk=GP10;data=GP11;load=GP12;;" +
        "[fn.keyp];kind=shift_in_per;clk=GP14;data=GP15;load=GP16;;" +
        "[fn.leds0];kind=shift_out;clk=GP17;data=GP18;latch=GP19;oe=GP20;clear=GP21",
    );
    expect(dev.execute("map commit")[1]).toBe("  fn=keys0 state=unchanged");
    expect(dev.execute("shift get leds0")).toEqual(["OK bits=16 value=0xABCD source=shadow"]);
  });

  it("restores the saved instances at a restart and starts only what autostarts", () => {
    const dev = shiftDevice();
    dev.execute("shift set leds0 value=0xFF");
    dev.execute("map save");
    dev.reboot("por");
    expect(dev.execute("map fn")[3]).toContain("running=0");
    expect(dev.execute("shift get leds0")).toEqual(["OK bits=8 value=0x00 source=shadow"]);
  });

  it("starts an autostart output at the boot with all bits zero", () => {
    const dev = shiftDevice(";autostart=true");
    expect(dev.execute("map fn")[3]).toContain("running=1");
    dev.execute("map save");
    dev.reboot("por");
    expect(dev.execute("map fn")[3]).toContain("running=1");
  });

  it("pushes ! SHIFT_CHANGE for a notify-mode capture and nothing without a change", () => {
    const dev = shiftDevice();
    dev.driveShiftInput("keyp", "0x5A");
    dev.execute("shift start keyp period_us=1000 notify_on_change=true stable_reads=2");
    dev.advance(1_500_000);
    expect(dev.takeEvents()).toEqual(["! SHIFT_CHANGE fn=keyp value=0x5A changed=0xFF t=150000"]);
    dev.advance(5_000_000);
    expect(dev.takeEvents()).toEqual([]);
    dev.driveShiftInput("keyp", "0x5B");
    dev.advance(5_000_000);
    expect(dev.takeEvents()).toEqual(["! SHIFT_CHANGE fn=keyp value=0x5B changed=0x01 t=1200000"]);
  });

  it("does not drop a sample of a stopped capture that was made before the stop", () => {
    const dev = shiftDevice();
    dev.driveShiftInput("keyp", "0x5A");
    dev.execute("shift start keyp period_us=1000");
    dev.advance(2_500_000);
    dev.execute("shift stop keyp");
    dev.advance(10_000_000);
    expect(dev.execute("shift read keyp")).toEqual([
      "OK count=3 overflow=0",
      "  bits=8 value=0x5A t=0 k=0",
      "  bits=8 value=0x5A t=150000 k=1",
      "  bits=8 value=0x5A t=300000 k=2",
    ]);
  });

  it("says a capture that keeps its samples cannot ride the stream, instead of answering wrongly", () => {
    const dev = shiftDevice();
    dev.execute("subscribe on");
    expect(() => dev.execute("shift start keyp period_us=1000")).toThrow(/shift blocks/);
    // A notify-mode capture rides the stream as events and is fine.
    expect(dev.execute("shift start keyp period_us=1000 notify_on_change=true")).toEqual(["OK"]);
    dev.execute("shift stop keyp");
    dev.execute("subscribe off");
    // A key left out keeps the last start's: the notification is turned off by saying so.
    dev.execute("shift start keyp period_us=1000 notify_on_change=false");
    expect(() => dev.execute("subscribe on")).toThrow(/shift blocks/);
  });

  it("refuses what drives a part while the failsafe is latched, and answers the rest", () => {
    const dev = shiftDevice();
    dev.execute("wdog 100");
    dev.advance(150_000_000);
    expect(dev.execute("shift set leds0 value=0x1")).toEqual(["ERR FAILSAFE"]);
    expect(dev.execute("shift update leds0 bit=0 value=1")).toEqual(["ERR FAILSAFE"]);
    expect(dev.execute("shift start leds0")).toEqual(["ERR FAILSAFE"]);
    expect(dev.execute("shift get leds0")[0]).toBe("OK bits=8 value=0x00 source=shadow");
    expect(dev.execute("shift stop leds0")).toEqual(["OK"]);
  });

  it("reports what the programs make of a configuration (ported plan arithmetic)", () => {
    const dev = shiftDevice();
    expect(dev.execute("shift cfg keys0")[0]).toBe(
      "OK bits=8 bit_order=msb_first clk_idle=low sample_edge=rising clk_freq_hz=1000000 actual_hz=1000000 " +
        "preload=true latch_polarity=active_low latch_width_cycles=15 latch_to_clock_cycles=95",
    );
    // A 10 MHz clock is 15 cycles a period: 7 + 8 ticks at divider 1.
    expect(dev.execute("shift cfg keys0 clk_freq_hz=10000000")[0]).toContain("actual_hz=10000000");
    // Outside 100 Hz .. 10 MHz, or a transfer that takes more than 20 ms, is refused.
    expect(dev.execute("shift cfg keys0 clk_freq_hz=99")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("shift cfg keys0 clk_freq_hz=10000001")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("shift cfg keys0 bits=512 clk_freq_hz=100")).toEqual(["ERR BAD_PARAM"]);
    // A refused request changes nothing.
    expect(dev.execute("shift cfg keys0")[0]).toContain("bits=8 ");
  });

  it("refuses malformed requests without naming an instance, and unknown instances with it", () => {
    const dev = shiftDevice();
    for (const line of [
      "shift set leds0 value=0xZZ",
      "shift set leds0 value=0x100",
      "shift set leds0 bits=0 value=0x0",
      "shift set leds0 value=1",
      "shift update leds0 bit=-1 value=1",
      "shift read keyp max=0",
      "shift read keyp max=x",
      "shift start keyp period_us=1e3",
    ]) {
      expect(dev.execute(line), line).toEqual(["ERR BAD_PARAM"]);
    }
    expect(dev.execute("shift get ghost")).toEqual(["ERR BAD_PARAM fn=ghost"]);
    expect(dev.execute("shift cfg ghost")).toEqual(["ERR BAD_PARAM fn=ghost"]);
    expect(dev.execute("shift")).toEqual(["ERR UNKNOWN_CMD"]);
  });

  it("checks the wires of a part and says what differs", () => {
    const dev = shiftDevice();
    dev.setupShiftPart({ clk: 17, kind: "out", bits: 8 });
    dev.execute("shift set leds0 value=0xA5");
    expect(dev.checkShift({ clk: 17, out: "A5", enabled: true, transfers: 1, clocks: 8 })).toEqual([]);
    const wrong = dev.checkShift({ clk: 17, out: "A4", enabled: false, transfers: 2, clearHigh: false });
    expect(wrong).toHaveLength(4);
    expect(wrong.join("\n")).toContain("out=0xA4, the part shows 0xA5");
    expect(wrong.join("\n")).toContain("transfers=2, seen 1");
    // No transfer on a pin that has no driver.
    expect(dev.checkShift({ clk: 3, clocks: 1 })).toEqual(["expect_shift clk=3: no transfer was made on this pin"]);
  });

  it("refuses a part that cannot be made", () => {
    const dev = shiftDevice();
    expect(() => dev.setupShiftPart({ clk: 1, kind: "in" })).toThrow(/needs bits/);
    expect(() => dev.setupShiftPart({ clk: 1, kind: "in", bits: 513 })).toThrow(/outside/);
    expect(() => dev.setupShiftPart({ clk: 1, value: "0x1" })).toThrow(/no part/);
    dev.setupShiftPart({ clk: 1, kind: "in", bits: 8 });
    expect(() => dev.setupShiftPart({ clk: 1, bits: 16 })).toThrow(/set when it is made/);
    expect(() => dev.setupShiftPart({ clk: 1, value: "0x1FF" })).toThrow(/does not fit/);
    dev.setupShiftPart({ clk: 1, remove: true });
    expect(() => dev.setupShiftPart({ clk: 1, value: "0x1" })).toThrow(/no part/);
  });
});
