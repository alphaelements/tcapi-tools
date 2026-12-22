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
    expect(dev.execute("map fn")).toEqual(["OK count=1", "  fn=u0 kind=uart tx=GP9 rx=GP10 running=0 buf=0"]);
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
      "  fn=pwm0 kind=pwm out=GP7 running=0 autostart=0 period_ns=0",
      "  fn=servo0 kind=servo out=GP8 running=1 autostart=1 period_ns=0",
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
    expect(dev.execute("map fn")[1]).toBe("  fn=pwm0 kind=pwm out=GP7 running=1 autostart=0 period_ns=0");
  });
});

describe("map fn reads back the settings of the map (R-159)", () => {
  it("lists the settings a kind has and any stored value that is not the default, as stored", () => {
    const dev = new MockDeviceCore();
    stage(
      dev,
      "version=3;[fn.p0];kind=pwm;pin=GP7;period_ns=1000;autostart=true;;[fn.u0];kind=uart;tx=GP9;rx=GP10;period_ns=5;;[fn.s0];kind=spi;sck=GP2;mosi=GP3;buf=4;autostart=true",
    );
    expect(dev.execute("map commit")[0]).toBe("OK count=3");
    expect(dev.execute("map fn")).toEqual([
      "OK count=3",
      "  fn=p0 kind=pwm out=GP7 running=1 autostart=1 period_ns=1000",
      "  fn=u0 kind=uart tx=GP9 rx=GP10 running=0 period_ns=5 buf=0",
      "  fn=s0 kind=spi sck=GP2 mosi=GP3 running=1 autostart=1 buf=4",
    ]);
  });

  it("lets a row pasted back into map stage commit as unchanged, without force, while it runs", () => {
    const dev = new MockDeviceCore();
    const stageRows = (...rows: string[]) => {
      expect(dev.execute(`map stage count=${rows.length}`)).toEqual(["OK"]);
      rows.forEach((row, i) => expect(dev.execute(`map stage row=${i} of=${rows.length} data=${row}`)).toEqual(["OK"]));
    };
    stageRows(
      "version=3;[fn.p0];kind=pwm;pin=GP7;period_ns=1000;autostart=true;;[fn.sv0];kind=servo;pin=GP8;autostart=true;period_ns=15000000",
      ";[fn.sv1];kind=servo;pin=GP10;;[fn.s0];kind=spi;sck=GP2;mosi=GP3;buf=4;;[fn.u0];kind=uart;tx=GP12;rx=GP13",
    );
    expect(dev.execute("map commit")[0]).toBe("OK count=5");
    const rows = dev.execute("map fn").slice(1);
    expect(rows.filter((r) => r.includes("running=1")).length).toBe(2);
    // `fn=<id>` becomes the heading, `running=` is left out, the rest is copied.
    const pasted = rows
      .map((row) => row.trim().split(" "))
      .map(([fn, ...rest]) => `[fn.${fn.slice(3)}];${rest.filter((i) => !i.startsWith("running=")).join(";")}`);
    stageRows(`version=3;${pasted.slice(0, 2).join(";;")}`, `;${pasted.slice(2).join(";;")}`);
    expect(dev.execute("map commit")).toEqual([
      "OK count=5",
      "  fn=p0 state=unchanged",
      "  fn=sv0 state=unchanged",
      "  fn=sv1 state=unchanged",
      "  fn=s0 state=unchanged",
      "  fn=u0 state=unchanged",
    ]);
    expect(dev.execute("map fn").slice(1)).toEqual(rows);
  });

  it("calls a stored 0 and an absent key the same map", () => {
    const dev = new MockDeviceCore();
    stage(dev, "version=3;[fn.p0];kind=pwm;pin=GP7;period_ns=0");
    dev.execute("map commit");
    stage(dev, "version=3;[fn.p0];kind=pwm;pin=GP7;autostart=false;buf=0");
    expect(dev.execute("map commit")).toEqual(["OK count=1", "  fn=p0 state=unchanged"]);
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
      "  fn=keys0 kind=shift_in clk=GP10 data=GP11 load=GP12 running=0 buf=0",
      "  fn=keyp kind=shift_in_per clk=GP14 data=GP15 load=GP16 running=0 autostart=0 period_ns=0 buf=0",
      "  fn=leds0 kind=shift_out clk=GP17 data=GP18 latch=GP19 oe=GP20 clear=GP21 running=0 autostart=0 buf=0",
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

const SPI_DRAFT = "version=3;[fn.s0];kind=spi;sck=GP2;mosi=GP3;miso=GP4;cs=GP5,GP6";
const I2C_DRAFT = "version=3;[fn.i0];kind=i2c;sda=GP11;scl=GP4";
const UART_DRAFT = "version=3;[fn.u0];kind=uart;tx=GP9;rx=GP10";

function withInstance(draft: string): MockDeviceCore {
  const dev = new MockDeviceCore();
  stage(dev, draft);
  expect(dev.execute("map commit")[0]).toBe("OK count=1");
  return dev;
}

describe("map fn of a spi with several chip selects", () => {
  it("prints one cs=GP<n> token per chip select pin, like the firmware", () => {
    const dev = withInstance(SPI_DRAFT);
    expect(dev.execute("map fn")).toEqual([
      "OK count=1",
      "  fn=s0 kind=spi sck=GP2 mosi=GP3 miso=GP4 cs=GP5 cs=GP6 running=0 autostart=0 buf=0",
    ]);
  });
});

describe("the spi instance", () => {
  it("answers the clock the divider gives and the times the program keeps, like the golden", () => {
    const dev = withInstance(SPI_DRAFT);
    expect(dev.execute("spi cfg s0 mode=0 hz=1000000")).toEqual([
      "OK hz=986842 half_period_ns=507 cs_setup_ns=1520 cs_hold_ns=507",
    ]);
    expect(dev.execute("spi cfg s0 mode=1 hz=1000000")).toEqual([
      "OK hz=986842 half_period_ns=507 cs_setup_ns=1014 cs_hold_ns=760",
    ]);
    expect(dev.execute("spi cfg s0 hz=9375001")).toEqual(["OK hz=9375000 half_period_ns=54 cs_setup_ns=160 cs_hold_ns=54"]);
    expect(dev.execute("spi cfg s0 hz=0x7a120")[0]).toBe("OK hz=500000 half_period_ns=1000 cs_setup_ns=3000 cs_hold_ns=1000");
    expect(dev.execute("spi cfg s0 cs_setup_ns=5000 cs_hold_ns=2000")[0]).toMatch(/cs_setup_ns=5000 cs_hold_ns=2000$/);
  });

  it("refuses what the golden refuses", () => {
    const dev = withInstance(SPI_DRAFT);
    for (const bad of ["hz=999", "hz=18750001", "mode=4", "mode=-1", "bits=0", "bits=33", "order=middle", "cs_pol=up", "sample=2", "bogus=1", "hz", "hz=1.5"]) {
      expect(dev.execute(`spi cfg s0 ${bad}`)).toEqual(["ERR BAD_PARAM"]);
    }
    expect(dev.execute("spi cfg s0 mode=0 mode=1")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("spi cfg s0 cs_setup_ns=1000001")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("spi cfg ghost hz=1000000")).toEqual(["ERR BAD_PARAM fn=ghost"]);
    expect(dev.execute("spi cfg")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("spi")).toEqual(["ERR UNKNOWN_CMD"]);
    expect(dev.execute("spi caps now")).toEqual(["ERR BAD_PARAM"]);
  });

  it("needs a configuration, then loops MOSI back to MISO and pads with zeros", () => {
    const dev = withInstance(SPI_DRAFT);
    expect(dev.execute("spi xfer s0 tx=01 rx=1")).toEqual(["ERR NOT_RUNNING"]);
    dev.execute("spi cfg s0");
    expect(dev.execute("spi xfer s0 tx=a5 rx=1")).toEqual(["OK len=1 data=a5"]);
    expect(dev.execute("spi xfer s0 tx=01 rx=3")).toEqual(["OK len=3 data=010000"]);
    expect(dev.execute("spi xfer s0 tx=9f")).toEqual(["OK len=0"]);
    expect(dev.execute("spi xfer s0 cs=1 rx=1")).toEqual(["OK len=1 data=00"]);
  });

  it("packs a word of n bits in whole bytes and refuses a word that does not fit", () => {
    const dev = withInstance(SPI_DRAFT);
    dev.execute("spi cfg s0 bits=12");
    expect(dev.execute("spi xfer s0 tx=0abc055a rx=4")).toEqual(["OK len=4 data=0abc055a"]);
    expect(dev.execute("spi xfer s0 tx=1abc")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("spi xfer s0 tx=0a")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("spi xfer s0 rx=3")).toEqual(["ERR BAD_PARAM"]);
  });

  it("checks the transfer: length, chip select and the keys", () => {
    const dev = withInstance(SPI_DRAFT);
    dev.execute("spi cfg s0");
    expect(dev.execute("spi xfer s0 tx=00 rx=257")).toEqual(["ERR TOO_LONG"]);
    expect(dev.execute("spi xfer s0 rx=65535")).toEqual(["ERR TOO_LONG"]);
    expect(dev.execute("spi xfer s0 rx=65536")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("spi xfer s0 cs=2 rx=1")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("spi xfer s0")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("spi xfer s0 tx=")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("spi xfer s0 tx=9")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("spi xfer s0 rx=1 rx=2")).toEqual(["ERR BAD_PARAM"]);
  });

  it("falls silent at outputs reset and is refused in the failsafe", () => {
    const dev = withInstance(SPI_DRAFT);
    dev.execute("spi cfg s0");
    dev.execute("outputs reset");
    expect(dev.execute("spi xfer s0 tx=01 rx=1")).toEqual(["ERR NOT_RUNNING"]);
    dev.execute("spi cfg s0");
    dev.execute("wdog 100");
    dev.advance(200_000_000);
    expect(dev.execute("spi xfer s0 tx=01 rx=1")).toEqual(["ERR FAILSAFE"]);
    expect(dev.execute("spi cfg s0")).toEqual(["ERR FAILSAFE"]);
    expect(dev.execute("spi caps")[0]).toMatch(/^OK freq_hz_min=1000/);
  });

  it("is not a bus when the instance is something else", () => {
    const dev = withInstance("version=3;[fn.p0];kind=pwm;pin=GP7");
    expect(dev.execute("spi cfg p0 hz=1000000")).toEqual(["ERR BAD_PARAM fn=p0"]);
  });

  it("gives its configuration back when the map changes the instance", () => {
    const dev = withInstance(SPI_DRAFT);
    dev.execute("spi cfg s0");
    stage(dev, "version=3;[fn.s0];kind=spi;sck=GP2;mosi=GP3;miso=GP4;cs=GP5");
    dev.execute("map commit");
    expect(dev.execute("spi xfer s0 tx=01 rx=1")).toEqual(["ERR NOT_RUNNING"]);
  });
});

describe("the i2c instance", () => {
  it("answers the clock the divider gives, like the golden", () => {
    const dev = withInstance(I2C_DRAFT);
    expect(dev.execute("i2c cfg i0")).toEqual([
      "OK hz=100000 scl_low_ns=5000 scl_high_ns=5000 setup_ns=2500 hold_ns=2500 pullup=on stretch_ms=25",
    ]);
    expect(dev.execute("i2c cfg i0 hz=400000")[0]).toBe(
      "OK hz=400000 scl_low_ns=1250 scl_high_ns=1250 setup_ns=625 hold_ns=625 pullup=on stretch_ms=25",
    );
    expect(dev.execute("i2c cfg i0 hz=123456")[0]).toBe(
      "OK hz=123444 scl_low_ns=4051 scl_high_ns=4051 setup_ns=2026 hold_ns=2026 pullup=on stretch_ms=25",
    );
    expect(dev.execute("i2c cfg i0 pullup=off stretch_ms=50")[0]).toMatch(/pullup=off stretch_ms=50$/);
    for (const bad of ["hz=9999", "hz=1000001", "hz=fast", "mode=1", "stretch_ms=0", "stretch_ms=101", "pullup=maybe"]) {
      expect(dev.execute(`i2c cfg i0 ${bad}`)).toEqual(["ERR BAD_PARAM"]);
    }
  });

  it("writes registers and reads them back through a repeated start", () => {
    const dev = withInstance(I2C_DRAFT);
    dev.addI2cTarget(0x50);
    expect(dev.execute("i2c write i0 addr=0x50 tx=01")).toEqual(["ERR NOT_RUNNING"]);
    dev.execute("i2c cfg i0");
    expect(dev.execute("i2c write i0 addr=0x50 tx=10aabbcc")).toEqual(["OK wrote=4 len=0"]);
    expect(dev.execute("i2c write_read i0 addr=0x50 tx=10 rx=3")).toEqual(["OK wrote=1 len=3 data=aabbcc"]);
    expect(dev.execute("i2c write_read i0 addr=0x50 tx=11 rx=1")).toEqual(["OK wrote=1 len=1 data=bb"]);
    // A read continues at the register pointer.
    expect(dev.execute("i2c read i0 addr=0x50 rx=2")).toEqual(["OK wrote=0 len=2 data=cc00"]);
    expect(dev.i2cRegister(0x50, 0x10)).toBe(0xaa);
  });

  it("names where a NAK happened and what the lines look like when nobody answers", () => {
    const dev = withInstance(I2C_DRAFT);
    dev.addI2cTarget(0x50);
    dev.execute("i2c cfg i0");
    expect(dev.execute("i2c write i0 addr=0x51 tx=01")).toEqual(["ERR NAK at=addr"]);
    expect(dev.execute("i2c read i0 addr=0x51 rx=1")).toEqual(["ERR NAK at=addr_r"]);
  });

  it("scans the addresses that answer, ascending", () => {
    const dev = withInstance(I2C_DRAFT);
    dev.execute("i2c cfg i0");
    expect(dev.execute("i2c scan i0")).toEqual(["OK count=0"]);
    for (const addr of [0x77, 0x08, 0x68]) dev.addI2cTarget(addr);
    expect(dev.execute("i2c scan i0")).toEqual(["OK count=3 addrs=08,68,77"]);
    dev.removeI2cTarget(0x68);
    expect(dev.execute("i2c scan i0 unstick=1")).toEqual(["OK count=2 addrs=08,77"]);
    expect(dev.execute("i2c scan i0 unstick=2")).toEqual(["ERR BAD_PARAM"]);
    expect(dev.execute("i2c scan i0 addr=0x50")).toEqual(["ERR BAD_PARAM"]);
  });

  it("checks each command's directions, the address range and the lengths", () => {
    const dev = withInstance(I2C_DRAFT);
    dev.addI2cTarget(0x50);
    dev.execute("i2c cfg i0");
    for (const bad of [
      "read i0 addr=0x50 tx=01 rx=1",
      "read i0 addr=0x50",
      "write i0 addr=0x50 tx=01 rx=1",
      "write i0 addr=0x50",
      "write_read i0 addr=0x50 tx=01",
      "write_read i0 addr=0x50 rx=1",
      "read i0 rx=1",
      "write i0 addr=0x50 tx=01 bogus=1",
      "write i0 addr=0x50 tx=0",
      "write i0 addr=0x07 tx=01",
      "write i0 addr=0x78 tx=01",
      "write i0 addr=0x100 tx=01",
    ]) {
      expect(dev.execute(`i2c ${bad}`)).toEqual(["ERR BAD_PARAM"]);
    }
    expect(dev.execute("i2c read i0 addr=0x50 rx=129")).toEqual(["ERR TOO_LONG"]);
    expect(dev.execute("i2c cfg ghost")).toEqual(["ERR BAD_PARAM fn=ghost"]);
  });

  it("is refused in the failsafe and falls silent at outputs reset", () => {
    const dev = withInstance(I2C_DRAFT);
    dev.addI2cTarget(0x50);
    dev.execute("i2c cfg i0");
    dev.execute("outputs reset");
    expect(dev.execute("i2c scan i0")).toEqual(["ERR NOT_RUNNING"]);
    dev.execute("i2c cfg i0");
    dev.execute("wdog 100");
    dev.advance(200_000_000);
    expect(dev.execute("i2c write i0 addr=0x50 tx=01")).toEqual(["ERR FAILSAFE"]);
    expect(dev.execute("i2c cfg i0")).toEqual(["ERR FAILSAFE"]);
  });
});

describe("the uart instance", () => {
  it("answers the baud rate the divider really gives and its error, like the golden", () => {
    const dev = withInstance(UART_DRAFT);
    expect(dev.execute("uart cfg u0 baud=115200")).toEqual(["OK baud=115199 error_ppm=-8 format=8n1 tx=1 rx=1"]);
    expect(dev.execute("uart cfg u0 baud=9600")).toEqual(["OK baud=9600 error_ppm=0 format=8n1 tx=1 rx=1"]);
    expect(dev.execute("uart cfg u0")).toEqual(["OK baud=115199 error_ppm=-8 format=8n1 tx=1 rx=1"]);
    expect(dev.execute("uart cfg u0 baud=57600")).toEqual(["OK baud=57600 error_ppm=4 format=8n1 tx=1 rx=1"]);
    expect(dev.execute("uart cfg u0 baud=0x2580 format=8N1")).toEqual(["OK baud=9600 error_ppm=0 format=8n1 tx=1 rx=1"]);
  });

  it("tells a rate out of range from a malformed request and takes 8n1 only", () => {
    const dev = withInstance(UART_DRAFT);
    for (const bad of ["baud=299", "baud=0", "baud=1000001", "baud=4294967296", "format=7e1", "format=8n2", "format=8o1"]) {
      expect(dev.execute(`uart cfg u0 ${bad}`)).toEqual(["ERR OUT_OF_RANGE"]);
    }
    for (const bad of ["baud=fast", "baud=-1", "baud=", "format=xyz", "parity=none", "baud=9600 baud=9600"]) {
      expect(dev.execute(`uart cfg u0 ${bad}`)).toEqual(["ERR BAD_PARAM"]);
    }
    expect(dev.execute("uart cfg u9")).toEqual(["ERR BAD_PARAM fn=u9"]);
  });

  it("queues a send and tells when the last stop bit is out; cfg is busy meanwhile", () => {
    const dev = withInstance(UART_DRAFT);
    expect(dev.execute("uart send u0 tx=41")).toEqual(["ERR NOT_RUNNING"]);
    dev.execute("uart cfg u0 baud=300");
    expect(dev.execute("uart send u0 tx=4142")).toEqual(["OK queued=2"]);
    expect(dev.execute("uart cfg u0 baud=9600")).toEqual(["ERR BUSY"]);
    dev.advance(60_000_000);
    expect(dev.takeEvents()).toEqual([]);
    dev.advance(10_000_000);
    expect(dev.takeEvents()).toEqual(["! UART_TX_DONE fn=u0"]);
    expect(dev.uartSent("u0")).toEqual([0x41, 0x42]);
    expect(dev.execute("uart cfg u0 baud=9600")[0]).toMatch(/^OK baud=9600/);
    for (const bad of ["tx=", "tx=abc", "tx=zz", "", "rx=1"]) {
      expect(dev.execute(`uart send u0 ${bad}`)).toEqual(["ERR BAD_PARAM"]);
    }
  });

  it("pushes what the peer sends while the receive is on, 32 bytes a line", () => {
    const dev = withInstance(UART_DRAFT);
    dev.execute("uart cfg u0 baud=1000000");
    dev.uartReceive("u0", [0x41]);
    dev.advance(1_000_000);
    expect(dev.takeEvents()).toEqual([]);
    expect(dev.execute("uart rx u0 on")).toEqual(["OK rx=on"]);
    dev.uartReceive("u0", [0x48, 0x69]);
    dev.advance(1_000_000);
    expect(dev.takeEvents()).toEqual(["! UART_RX fn=u0 len=2 data=4869 lost=0 framing=0"]);
    dev.uartReceive("u0", Array.from({ length: 70 }, (_, i) => i));
    dev.advance(1_000_000);
    const lines = dev.takeEvents();
    expect(lines.map((l) => /len=(\d+)/.exec(l)?.[1])).toEqual(["32", "32", "6"]);
    expect(dev.execute("uart rx u0 off")).toEqual(["OK rx=off"]);
    dev.uartReceive("u0", [0x43]);
    dev.advance(1_000_000);
    expect(dev.takeEvents()).toEqual([]);
  });

  it("counts a ring overflow and a framing error", () => {
    const dev = withInstance(UART_DRAFT);
    dev.execute("uart cfg u0 baud=1000000");
    dev.execute("uart rx u0 on");
    dev.uartReceive("u0", Array.from({ length: 300 }, (_, i) => i & 0xff));
    dev.advance(1_000_000);
    const lines = dev.takeEvents();
    expect(lines[0]).toBe(
      "! UART_RX fn=u0 len=32 data=2c2d2e2f303132333435363738393a3b3c3d3e3f404142434445464748494a4b lost=44 framing=0",
    );
    expect(lines).toHaveLength(8);
    dev.uartReceive("u0", [0x41], 2);
    dev.advance(1_000_000);
    expect(dev.takeEvents()).toEqual(["! UART_RX fn=u0 len=1 data=41 lost=0 framing=2 err=FRAMING"]);
    dev.uartReceive("u0", [], 1);
    dev.advance(1_000_000);
    expect(dev.takeEvents()).toEqual(["! UART_RX fn=u0 len=0 lost=0 framing=1 err=FRAMING"]);
  });

  it("refuses a direction the instance does not have", () => {
    const dev = withInstance("version=3;[fn.u0];kind=uart;tx=GP9");
    dev.execute("uart cfg u0 baud=9600");
    expect(dev.execute("uart cfg u0 baud=9600")).toEqual(["OK baud=9600 error_ppm=0 format=8n1 tx=1 rx=0"]);
    expect(dev.execute("uart rx u0 on")).toEqual(["ERR BAD_PARAM"]);
    const rxOnly = withInstance("version=3;[fn.u0];kind=uart;rx=GP10");
    rxOnly.execute("uart cfg u0 baud=9600");
    expect(rxOnly.execute("uart send u0 tx=41")).toEqual(["ERR BAD_PARAM"]);
  });

  it("stops at outputs reset and in the failsafe", () => {
    const dev = withInstance(UART_DRAFT);
    dev.execute("uart cfg u0 baud=300");
    dev.execute("uart rx u0 on");
    dev.execute("uart send u0 tx=414243");
    dev.execute("outputs reset");
    dev.advance(200_000_000);
    expect(dev.takeEvents()).toEqual([]);
    expect(dev.execute("uart send u0 tx=41")).toEqual(["ERR NOT_RUNNING"]);
    expect(dev.execute("uart rx u0 on")).toEqual(["ERR NOT_RUNNING"]);
    dev.execute("uart cfg u0");
    dev.execute("wdog 100");
    dev.advance(200_000_000);
    dev.takeEvents();
    expect(dev.execute("uart send u0 tx=41")).toEqual(["ERR FAILSAFE"]);
    expect(dev.execute("uart cfg u0")).toEqual(["ERR FAILSAFE"]);
  });
});

describe("map usage next to function instances", () => {
  const rowsOf = (lines: string[]) => Object.fromEntries(lines.slice(1).map((l) => [/kind=(\w+)/.exec(l)?.[1], /left=(\d+)/.exec(l)?.[1]]));

  it("takes an instance off its kind and off the device's room for eight", () => {
    const dev = withInstance(SPI_DRAFT);
    const left = rowsOf(dev.execute("map usage"));
    expect(left.spi).toBe("2");
    expect(left.i2c).toBe("1");
    expect(left.pwm).toBe("7");
    expect(left.uart).toBe("1");
  });

  it("counts the buffer an instance asks for", () => {
    const dev = withInstance("version=3;[fn.s0];kind=spi;sck=GP2;buf=4");
    expect(dev.execute("map usage")[1]).toBe("  kind=spi left=2 buf_used=4 buf_total=192");
  });
});
