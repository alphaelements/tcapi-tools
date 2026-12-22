#!/usr/bin/env node
/**
 * TypeScript SDK against tcapi-dio-sim (HOST-017, run by scripts/sim-e2e.sh).
 *
 * Connects to the simulator's pty (`TCAPI_SIM_PORT`) and runs the checks that
 * the Rust, Python and C# runs make too, with the same values: the golden
 * values of protocol/golden/*.txt. Needs `npm run build` in sdk/typescript
 * (the launcher does it).
 */
import assert from "node:assert/strict";
import {
  BadMapError,
  BadParamError,
  BusyError,
  Connection,
  NakError,
  defaultPinMap,
} from "../../sdk/typescript/dist/index.js";

const KINDS = [
  "spi", "i2c", "pwm", "servo", "clk", "clk_count",
  "shift_in", "shift_in_per", "shift_out", "uart",
];
const passed = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const kindName = (kind) => (typeof kind === "string" ? kind : kind.unknown);

async function identityAndCapabilities(conn) {
  assert.equal((await conn.version()).protocolVersion, 2);
  const caps = await conn.caps();
  assert.equal(caps.dio, 25);
  assert.equal(caps.tickHz, 150_000_000);
  assert.equal(caps.patternTickHz, 5_000_000);
  assert.equal(caps.patternMax, 256);
  assert.equal(await conn.ping(0xc0ffee), 0xc0ffee);
  assert.ok((await conn.info()).uid);
  const kinds = (await conn.capsFn()).map((row) => kindName(row.kind));
  for (const kind of KINDS) assert.ok(kinds.includes(kind), `${kind} in ${kinds}`);
  const view = await conn.mapGet();
  assert.equal(view.fnCount, 0);
  assert.deepEqual(await conn.mapFn(), []);
  assert.deepEqual(view.pins, defaultPinMap());
  await conn.tsArm(0x1, "both");
  const status = await conn.tsStatus();
  assert.ok(status.armed);
  assert.equal(status.pending, 0);
  assert.deepEqual((await conn.tsGet(8)).events, []);
  await conn.tsDisarm();
  assert.equal((await conn.syncStatus()).state, "unsynced");
  assert.equal(await conn.syncPeriod(), 150_000);
  passed.push("identity_and_capabilities");
}

async function mapDraft(conn) {
  await conn.mapStage("version=3;[fn.pwm0];kind=pwm;pin=GP7");
  await conn.mapCheck();
  const changes = await conn.mapCommit();
  assert.deepEqual(changes.map((c) => c.function), ["pwm0"]);
  assert.equal((await conn.mapGet()).fnCount, 1);
  assert.deepEqual(await conn.mapFn(), [
    {
      id: "pwm0",
      kind: "pwm",
      signals: [{ signal: "out", pin: 7 }],
      running: false,
      autostart: false,
      periodNs: 0,
    },
  ]);
  await conn.mapStage(
    "version=3;[fn.pwm0];kind=pwm;pin=GP7;;[fn.pwm1];kind=pwm;pin=GP7,GP8;;" +
      "[fn.pwm2];kind=pwm;pin=GP8",
  );
  await assert.rejects(conn.mapCheck(), (err) => {
    assert.ok(err instanceof BadMapError, `${err}`);
    assert.equal(err.details.length, 2);
    return true;
  });
  assert.equal((await conn.mapGet()).fnCount, 1, "a refused draft changed nothing");
  passed.push("map_draft");
}

async function pwm(conn) {
  await conn.mapStage("version=3;[fn.pwm0];kind=pwm;pin=GP7");
  await conn.mapCommit(true);
  const result = await conn.pwmSet("pwm0", { freqHz: 1000, level: { dutyPct: 25 } });
  assert.equal(result.requested, 25);
  assert.equal(result.actual, 25);
  await conn.pwmStart(["pwm0"]);
  assert.ok((await conn.pwmState("pwm0")).running);
  await conn.pwmStop(["pwm0"]);
  assert.ok(!(await conn.pwmState("pwm0")).running);
  passed.push("pwm");
}

async function shiftWidth(conn) {
  // sdk/conformance/shift-set.json: 12 bits are three digits, not the four of two whole
  // bytes; the firmware takes exactly the digits of the width.
  await conn.mapStage("version=3;[fn.sh0];kind=shift_out;data=GP16;clk=GP17;latch=GP18");
  await conn.mapCommit(true);
  await conn.shiftSet("sh0", 12, Uint8Array.of(0x0a, 0xbc));
  const got = await conn.shiftGet("sh0");
  assert.equal(got.bits, 12);
  assert.deepEqual([...got.value], [0x0a, 0xbc]);
  await assert.rejects(conn.shiftSet("sh0", 12, Uint8Array.of(0x1a, 0xbc)), BadParamError);
  passed.push("shift_width");
}

async function buses(conn) {
  await conn.mapStage(
    "version=3;[pins];;[fn.s0];kind=spi;sck=GP2;mosi=GP3;miso=GP4;cs=GP5,GP6",
  );
  await conn.mapCommit(true);
  const cfg = await conn.spiCfg("s0", { hz: 1_000_000 });
  assert.equal(cfg.hz, 986_842);
  const xfer = await conn.spiXfer("s0", 0, Uint8Array.of(0x9f, 0x12), 2);
  assert.deepEqual([...xfer.data], [0x9f, 0x12]);
  await conn.mapStage("version=3;[pins];;[fn.i0];kind=i2c;sda=GP11;scl=GP12");
  await conn.mapCommit(true);
  await conn.i2cCfg("i0");
  await assert.rejects(conn.i2cWrite("i0", 0x50, Uint8Array.of(1)), NakError);
  assert.deepEqual((await conn.i2cScan("i0")).addrs, []);
  passed.push("buses");
}

async function stream(conn) {
  // GP0 drives GP4 in the simulator (`--loopback 0:4`); every other pin stays an
  // input with edge events. `force` stops the instances the steps above left.
  await conn.mapStage("version=3;[pins];GP0=dir=out");
  await conn.mapCommit(true);
  await conn.patternLoad([
    { outBits: 1, holdTicks: 2500 },
    { outBits: 0, holdTicks: 2500 },
  ]);
  await conn.patternRun("loop", 65_535);
  const ticks = [];
  let blocks = 0;
  const unsubscribe = await conn.subscribeEvents((event) => {
    if (event.type === "events") {
      assert.equal(event.kind, "local");
      ticks.push(...event.events.map((e) => e.ticks));
      blocks += 1;
    }
  });
  const deadline = Date.now() + 15_000;
  while (ticks.length < 6 && Date.now() < deadline) {
    await sleep(50);
    // Other commands answer while the stream runs.
    assert.equal(await conn.ping(7), 7);
  }
  assert.ok(ticks.length >= 6, `events ${ticks}`);
  assert.ok(blocks >= 1);
  for (let i = 1; i < ticks.length; i++) assert.ok(ticks[i - 1] < ticks[i], "ticks rise");
  const step = Number(ticks[1] - ticks[0]);
  assert.ok(Math.abs(step - 75_000) < 15_000, `edge spacing ${step} ticks`);
  await assert.rejects(conn.tsArm(0x10, "both"), BusyError);
  await unsubscribe();
  await conn.ping(1);
  await conn.tsArm(0x10, "both");
  await conn.tsDisarm();
  passed.push("stream");
}

const conn = await Connection.open(process.env.TCAPI_SIM_PORT);
try {
  await identityAndCapabilities(conn);
  await mapDraft(conn);
  await pwm(conn);
  await shiftWidth(conn);
  await buses(conn);
  await stream(conn);
  console.log(`PASS typescript: ${passed.length} checks`);
} catch (err) {
  console.error(err);
  console.error(`FAIL typescript: ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
} finally {
  await conn.close();
}
