#!/usr/bin/env python3
"""Python SDK against tcapi-dio-sim (HOST-017, run by scripts/sim-e2e.sh).

Connects to the simulator's pty (`TCAPI_SIM_PORT`) and runs the checks that
`rust`, `typescript` and `csharp` run too, with the same values: the golden
values of protocol/golden/*.txt.
"""

import os
import sys
import time
import traceback

from tcapi import (
    BadMapError,
    BadParamError,
    BusyError,
    Connection,
    EdgeMode,
    EventBlock,
    NakError,
    PatternMode,
    PatternStep,
    PinMap,
    PwmSet,
    SpiCfg,
    SyncServo,
    TimeKind,
)

KINDS = {
    "spi", "i2c", "pwm", "servo", "clk", "clk_count",
    "shift_in", "shift_in_per", "shift_out", "uart",
}  # fmt: skip
PASSED: list[str] = []


def check(cond: bool, what: str) -> None:
    if not cond:
        raise AssertionError(what)


def main() -> None:
    port = os.environ["TCAPI_SIM_PORT"]
    with Connection.open(port) as conn:
        identity_and_capabilities(conn)
        map_draft(conn)
        pwm(conn)
        shift_width(conn)
        buses(conn)
        stream(conn)
    print(f"PASS python: {len(PASSED)} checks")


def identity_and_capabilities(conn: Connection) -> None:
    check(conn.version().protocol_version == 2, "proto=2")
    caps = conn.caps()
    check(caps.dio == 25, f"dio {caps.dio}")
    check(caps.tick_hz == 150_000_000, f"tick_hz {caps.tick_hz}")
    check(caps.pattern_tick_hz == 5_000_000, "pattern_tick_hz")
    check(caps.pattern_max == 256, "pattern_max")
    check(conn.ping(0xC0FFEE) == 0xC0FFEE, "ping")
    check(bool(conn.info().uid), "uid")
    kinds = {row.kind.name for row in conn.caps_fn()}
    check(kinds >= KINDS, f"caps fn kinds {kinds}")
    view = conn.map_get()
    check(view.fn_count == 0, "fn_count at power on")
    check(conn.map_fn() == [], "map fn of the power-on map")
    check(view.pins == PinMap.default(), "default map")
    conn.ts_arm(0x1, EdgeMode.BOTH)
    status = conn.ts_status()
    check(status.armed and status.pending == 0, "ts status")
    check(conn.ts_get(8).events == [], "ts get empty")
    conn.ts_disarm()
    check(conn.sync_status().state == SyncServo.UNSYNCED, "sync unsynced")
    check(conn.sync_period() == 150_000, "sync period")
    PASSED.append("identity_and_capabilities")


def map_draft(conn: Connection) -> None:
    conn.map_stage("version=3;[fn.pwm0];kind=pwm;pin=GP7")
    conn.map_check()
    changes = conn.map_commit()
    check([c.function for c in changes] == ["pwm0"], f"commit {changes}")
    check(conn.map_get().fn_count == 1, "fn_count 1")
    listed = conn.map_fn()
    check([(r.id, r.kind.name, r.running) for r in listed] == [("pwm0", "pwm", False)], f"map fn {listed}")
    check(listed[0].pin_of("out") == 7, "map fn pin of out")
    check(
        (listed[0].autostart, listed[0].period_ns, listed[0].buf) == (False, 0, None),
        f"map fn autostart/period_ns/buf {listed[0]}",
    )
    conn.map_stage(
        "version=3;[fn.pwm0];kind=pwm;pin=GP7;;[fn.pwm1];kind=pwm;pin=GP7,GP8;;"
        "[fn.pwm2];kind=pwm;pin=GP8"
    )
    try:
        conn.map_check()
    except BadMapError as err:
        check(len(err.details) == 2, f"BAD_MAP details {err.details}")
    else:
        raise AssertionError("map check accepted a pin conflict")
    check(conn.map_get().fn_count == 1, "refused draft changed nothing")
    PASSED.append("map_draft")


def pwm(conn: Connection) -> None:
    conn.map_stage("version=3;[fn.pwm0];kind=pwm;pin=GP7")
    conn.map_commit(force=True)
    result = conn.pwm_set("pwm0", PwmSet(freq_hz=1000, duty_pct=25.0))
    check(result.requested == 25.0 and result.actual == 25.0, f"pwm set {result}")
    conn.pwm_start(["pwm0"])
    check(conn.pwm_state("pwm0").running, "pwm running")
    conn.pwm_stop(["pwm0"])
    check(not conn.pwm_state("pwm0").running, "pwm stopped")
    PASSED.append("pwm")


def shift_width(conn: Connection) -> None:
    # sdk/conformance/shift-set.json: 12 bits are three digits, not the four of two whole
    # bytes; the firmware takes exactly the digits of the width.
    conn.map_stage("version=3;[fn.sh0];kind=shift_out;data=GP16;clk=GP17;latch=GP18")
    conn.map_commit(force=True)
    conn.shift_set("sh0", 12, bytes([0x0A, 0xBC]))
    got = conn.shift_get("sh0")
    check((got.bits, got.value) == (12, bytes([0x0A, 0xBC])), f"shift get {got}")
    try:
        conn.shift_set("sh0", 12, bytes([0x1A, 0xBC]))
    except BadParamError:
        pass
    else:
        raise AssertionError("a bit above the width was accepted")
    PASSED.append("shift_width")


def buses(conn: Connection) -> None:
    conn.map_stage(
        "version=3;[pins];;[fn.s0];kind=spi;sck=GP2;mosi=GP3;miso=GP4;cs=GP5,GP6"
    )
    conn.map_commit(force=True)
    cfg = conn.spi_cfg("s0", SpiCfg(hz=1_000_000))
    check(cfg.hz == 986_842, f"spi hz {cfg.hz}")
    xfer = conn.spi_xfer("s0", cs=0, tx=bytes([0x9F, 0x12]), rx=2)
    check(xfer.data == bytes([0x9F, 0x12]), f"spi loopback {xfer.data!r}")
    conn.map_stage("version=3;[pins];;[fn.i0];kind=i2c;sda=GP11;scl=GP12")
    conn.map_commit(force=True)
    conn.i2c_cfg("i0")
    try:
        conn.i2c_write("i0", 0x50, bytes([0x01]))
    except NakError:
        pass
    else:
        raise AssertionError("an address nobody answers was acknowledged")
    check(conn.i2c_scan("i0").addrs == (), "i2c scan empty")
    PASSED.append("buses")


def stream(conn: Connection) -> None:
    # GP0 drives GP4 in the simulator (`--loopback 0:4`); every other pin stays
    # an input with edge events. `--force` stops the instances the steps above left.
    conn.map_stage("version=3;[pins];GP0=dir=out")
    conn.map_commit(force=True)
    conn.pattern_load([PatternStep(out_bits=1, hold_ticks=2500), PatternStep(0, 2500)])
    conn.pattern_run(PatternMode.LOOP, 65_535)
    ticks: list[int] = []
    with conn.subscribe_events() as events:
        deadline = time.monotonic() + 15
        while len(ticks) < 6 and time.monotonic() < deadline:
            event = events.get(timeout=10)
            if isinstance(event, EventBlock):
                check(event.kind == TimeKind.LOCAL, "local time")
                ticks.extend(e.ticks for e in event.events)
                # Other commands answer while the stream runs.
                check(conn.ping(7) == 7, "ping while streaming")
        check(len(ticks) >= 6, f"events {ticks}")
        check(ticks == sorted(ticks) and len(set(ticks)) == len(ticks), "ticks rise")
        step = ticks[1] - ticks[0]
        check(abs(step - 75_000) < 15_000, f"edge spacing {step} ticks")
        try:
            conn.ts_arm(0x10, EdgeMode.BOTH)
        except BusyError:
            pass
        else:
            raise AssertionError("ts arm was accepted while the stream is on")
    conn.ping(1)
    conn.ts_arm(0x10, EdgeMode.BOTH)
    conn.ts_disarm()
    PASSED.append("stream")


if __name__ == "__main__":
    try:
        main()
    except Exception as err:  # noqa: BLE001 - the script's one report of a failure
        traceback.print_exc()
        print(f"FAIL python: {type(err).__name__}: {err}", file=sys.stderr)
        sys.exit(1)
