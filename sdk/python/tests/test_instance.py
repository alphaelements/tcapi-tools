"""Function instances: the ``caps fn`` / ``map usage`` / ``map stage`` family,
the commands of the instances without a bus (pwm, servo, clk, shift), their
answers and events, and the typed ``fn=`` data of ``BAD_PARAM`` / ``BUSY``.
Mirrors the unit tests of ``sdk/rust/src/instance.rs`` and ``error.rs``."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from tcapi.connection import Connection
from tcapi.errors import (
    BadParamError,
    BusyError,
    InvalidArgumentError,
    NoResourceError,
    ParseError,
    from_error_code,
    from_error_lines,
)
from tcapi.fields import decimal_text
from tcapi.instance import (
    KNOWN_FN_KINDS,
    ActiveLevel,
    ClkMode,
    ClkSet,
    ClkStart,
    FnChange,
    FnInstance,
    FnKind,
    FnSafety,
    FnSignalPin,
    FnTime,
    LatchMode,
    PwmSet,
    ServoSpeed,
    ServoTarget,
    ShiftBitOrder,
    ShiftCfg,
    ShiftStart,
    check_fn_id,
    clk_set_command,
    clk_start_command,
    fn_id_list,
    hex_word,
    map_stage_lines,
    parse_clk_set,
    parse_fn_caps_page,
    parse_fn_caps_row,
    parse_fn_instance_page,
    parse_fn_instance_row,
    parse_hex_word,
    parse_map_commit,
    parse_map_usage,
    parse_pwm_set,
    parse_servo_set,
    parse_shift_change,
    parse_shift_config,
    parse_shift_read,
    parse_shift_value,
    pwm_set_command,
    servo_move_command,
    servo_set_command,
    shift_cfg_command,
    shift_set_command,
    shift_start_command,
)

from .fake_port import FakePort

SPI = (
    "kind=spi ver=1 signals=sck,mosi,miso,cs0 pins=0x0f safety=stop_low "
    "time=none freq_hz_min=1000 cs_max=3"
)

_SHIFT_SET_CASES = json.loads(
    (Path(__file__).resolve().parents[2] / "conformance" / "shift-set.json").read_text(
        encoding="utf-8"
    )
)["cases"]


class TestFunctionIds:
    def test_ids_are_checked_before_anything_is_sent(self):
        assert check_fn_id("led0") == "led0"
        for bad in ["", "a b", "a,b", "a=b", "a;b", "thirteen_char"]:
            with pytest.raises(InvalidArgumentError):
                check_fn_id(bad)
        assert fn_id_list(["a", "b"]) == "a,b"
        with pytest.raises(InvalidArgumentError):
            fn_id_list([])
        with pytest.raises(InvalidArgumentError):
            fn_id_list(["a", ""])

    def test_hex_words_round_trip_with_odd_digit_counts(self):
        assert hex_word("v", bytes([0x0A, 0xBC])) == "0x0ABC"
        assert parse_hex_word("v", "0xABC") == bytes([0x0A, 0xBC])
        assert parse_hex_word("v", "0x1") == bytes([1])
        for bad in ["ABC", "0x", "0xZZ", "0x-1"]:
            with pytest.raises(ParseError):
                parse_hex_word("v", bad)
        with pytest.raises(InvalidArgumentError):
            hex_word("v", b"")

    def test_decimals_never_use_an_exponent(self):
        assert decimal_text("x", 50) == "50"
        assert decimal_text("x", 50.0) == "50"
        assert decimal_text("x", 0.5) == "0.5"
        assert decimal_text("x", 1e-7) == "0.0000001"
        assert decimal_text("x", 1.5e-7) == "0.00000015"
        assert decimal_text("x", 1e21) == "1000000000000000000000"
        assert decimal_text("x", -2.5e21) == "-2500000000000000000000"
        for bad in [float("nan"), float("inf"), True, "1"]:
            with pytest.raises(InvalidArgumentError):
                decimal_text("x", bad)


class TestCapsFn:
    def test_a_row_has_the_typed_keys_and_keeps_the_limits_in_wire_order(self):
        row = parse_fn_caps_row(f"  {SPI}")
        assert row.kind == FnKind("spi")
        assert row.kind.known
        assert row.version == 1
        assert row.signals == ("sck", "mosi", "miso", "cs0")
        assert row.pins == 0x0F
        assert row.safety is FnSafety.STOP_LOW
        assert row.time is FnTime.NONE
        assert row.tick_ns is None
        assert row.share_group is None
        assert row.limits == (("freq_hz_min", "1000"), ("cs_max", "3"))
        assert row.limit("cs_max") == "3"
        assert row.limit_number("freq_hz_min") == 1000
        assert row.limit("nope") is None

    def test_the_ten_kinds_are_known_any_other_is_kept_with_its_name(self):
        assert len(KNOWN_FN_KINDS) == 10
        row = parse_fn_caps_row(
            "kind=x_unknown ver=2 signals=a pins=1 safety=weird time=pio "
            "tick_ns=20 share_group=g0 foo=bar"
        )
        assert row.kind == FnKind("x_unknown")
        assert not row.kind.known
        assert row.kind.name == "x_unknown"
        assert (row.safety, row.safety_name) == (FnSafety.OTHER, "weird")
        assert row.time is FnTime.PIO
        assert (row.tick_ns, row.share_group) == (20, "g0")
        for kind in KNOWN_FN_KINDS:
            assert parse_fn_caps_row(SPI.replace("kind=spi", f"kind={kind}")).kind == (
                FnKind(kind)
            )
            assert FnKind(kind).known
        row = parse_fn_caps_row(SPI.replace("safety=stop_low", "safety=n/a"))
        assert row.safety is FnSafety.NOT_APPLICABLE

    @pytest.mark.parametrize(
        "bad",
        [
            "ver=1 signals=a pins=1 safety=stop_low time=none",
            "kind=spi signals=a pins=1 safety=stop_low time=none",
            "kind=spi ver=1 pins=1 safety=stop_low time=none",
            "kind=spi ver=1 signals=a safety=stop_low time=none",
            "kind=spi ver=1 signals=a pins=1 time=none",
            "kind=spi ver=1 signals=a pins=1 safety=stop_low",
            f"{SPI} cs_max=4",
            f"{SPI} kind=i2c",
            f"{SPI} stray",
            "kind=spi ver=x signals=a pins=1 safety=stop_low time=none",
        ],
    )
    def test_a_row_without_a_mandatory_key_or_with_a_bad_token_is_refused(self, bad):
        with pytest.raises(ParseError):
            parse_fn_caps_row(bad)

    def test_a_page_announces_its_rows_and_the_next_index(self):
        page = parse_fn_caps_page("count=1 next=1", [SPI])
        assert len(page.rows) == 1
        assert page.next == 1
        assert parse_fn_caps_page("count=0", []).next is None
        with pytest.raises(ParseError):
            parse_fn_caps_page("count=2", [SPI])
        with pytest.raises(ParseError):
            parse_fn_caps_page("count=1 next=x", [SPI])


class TestMapFn:
    def test_a_row_gives_id_kind_signal_pins_in_map_order_and_running(self):
        row = parse_fn_instance_row("  fn=u0 kind=uart tx=GP9 rx=GP10 running=0")
        assert row == FnInstance(
            id="u0",
            kind=FnKind("uart"),
            signals=(FnSignalPin("tx", 9), FnSignalPin("rx", 10)),
            running=False,
        )
        servo = parse_fn_instance_row("  fn=servo0 kind=servo out=GP8 running=1")
        assert servo.running is True
        assert servo.pin_of("out") == 8
        assert servo.pin_of("tx") is None

    def test_the_stored_settings_are_read_and_an_absent_key_stays_none(self):
        none = parse_fn_instance_row("  fn=u0 kind=uart tx=GP9 rx=GP10 running=0")
        assert (none.autostart, none.period_ns, none.buf) == (None, None, None)
        pwm = parse_fn_instance_row(
            "  fn=pwm0 kind=pwm out=GP7 running=1 autostart=1 period_ns=1000"
        )
        assert (pwm.autostart, pwm.period_ns, pwm.buf) == (True, 1000, None)
        spi = parse_fn_instance_row(
            "  fn=spi0 kind=spi sck=GP2 mosi=GP3 running=0 autostart=0 buf=4"
        )
        assert (spi.autostart, spi.period_ns, spi.buf) == (False, None, 4)
        uart = parse_fn_instance_row(
            "  fn=u1 kind=uart tx=GP12 rx=GP13 running=0 buf=0"
        )
        assert (uart.autostart, uart.period_ns, uart.buf) == (None, None, 0)
        every = parse_fn_instance_row(
            "  fn=sh0 kind=shift_in_per clk=GP2 running=0 autostart=1 period_ns=4294967295 buf=16"
        )
        assert (every.autostart, every.period_ns, every.buf) == (True, 4294967295, 16)

    def test_a_repeated_signal_is_kept_once_per_pin(self):
        row = parse_fn_instance_row(
            "  fn=s0 kind=spi sck=GP2 mosi=GP3 cs=GP5 cs=GP6 running=0"
        )
        assert [s.pin for s in row.signals if s.signal == "cs"] == [5, 6]
        assert row.pin_of("cs") == 5

    def test_a_kind_this_sdk_does_not_know_is_kept(self):
        row = parse_fn_instance_row("fn=x0 kind=x_unknown out=GP1 sense=GP2 running=0")
        assert row.kind == FnKind("x_unknown")
        assert not row.kind.known
        assert len(row.signals) == 2

    @pytest.mark.parametrize(
        "bad",
        [
            "",
            "fn=u0 kind=uart tx=GP9",
            "fn=u0 kind=uart tx=GP9 running=2",
            "fn=u0 kind=uart tx=GP9 running=",
            "fn=u0 kind=uart tx=9 running=0",
            "fn=u0 kind=uart tx=GP09 running=0",
            "fn=u0 kind=uart tx=GP32 running=0",
            "fn=u0 kind=uart tx=GP9 running=0 running=1",
            "kind=uart fn=u0 tx=GP9 running=0",
            "fn=u0 tx=GP9 running=0",
            "fn=u0 kind=uart tx=GP9 bare running=0",
            "fn=u0 kind=uart tx=GP9 running=0 extra=GP1",
            "fn=u0 kind=uart tx=GP9 running=0 autostart=2",
            "fn=u0 kind=uart tx=GP9 running=0 autostart=",
            "fn=u0 kind=uart tx=GP9 running=0 period_ns=-1",
            "fn=u0 kind=uart tx=GP9 running=0 period_ns=1x",
            "fn=u0 kind=uart tx=GP9 running=0 period_ns=4294967296",
            "fn=u0 kind=uart tx=GP9 running=0 buf=1 buf=2",
            "fn=u0 kind=uart tx=GP9 running=0 buf=1 tx=GP2",
            "fn= kind=uart tx=GP9 running=0",
        ],
    )
    def test_a_malformed_row_is_refused(self, bad):
        with pytest.raises(ParseError):
            parse_fn_instance_row(bad)

    def test_a_page_announces_its_rows_and_the_next_index(self):
        row = "  fn=servo0 kind=servo out=GP8 running=1"
        page = parse_fn_instance_page("count=1 next=3", [row])
        assert (len(page.rows), page.next) == (1, 3)
        assert parse_fn_instance_page("count=1", [row]).next is None
        assert parse_fn_instance_page("count=0", []).rows == []
        for header, lines in [
            ("count=2", [row]),
            ("count=0", [row]),
            ("count=1 next=x", [row]),
            ("next=3", [row]),
        ]:
            with pytest.raises(ParseError):
                parse_fn_instance_page(header, lines)


class TestMapUsageAndCommit:
    def test_rows_of_map_usage(self):
        rows = parse_map_usage(
            "count=2",
            [
                "  kind=spi left=1 buf_used=0 buf_total=16",
                "  kind=x_new left=0 buf_used=2 buf_total=16",
            ],
        )
        assert (rows[0].kind, rows[0].left, rows[0].buf_used, rows[0].buf_total) == (
            FnKind("spi"),
            1,
            0,
            16,
        )
        assert not rows[1].kind.known
        with pytest.raises(ParseError):
            parse_map_usage("count=1", [])
        with pytest.raises(ParseError):
            parse_map_usage("count=1", ["kind=spi left=1 buf_used=0"])

    def test_rows_of_map_commit_name_each_change(self):
        rows = parse_map_commit(
            "count=4",
            [
                "  fn=a state=added",
                "  fn=b state=changed",
                "  fn=c state=unchanged",
                "  fn=d state=removed",
            ],
        )
        assert [r.change for r in rows] == [
            FnChange.ADDED,
            FnChange.CHANGED,
            FnChange.UNCHANGED,
            FnChange.REMOVED,
        ]
        assert rows[0].function == "a"
        with pytest.raises(ParseError):
            parse_map_commit("count=1", ["fn=a state=gone"])

    def test_a_draft_is_packed_into_rows_of_at_most_200_bytes_and_never_split(self):
        lines = map_stage_lines(
            "version=3;[pins];GP0=dir=out;;[fn.p];kind=pwm;pin=GP7;;;"
        )
        assert lines == [
            "map stage count=1",
            "map stage row=0 of=1 data=version=3;[pins];GP0=dir=out;;[fn.p];kind=pwm;pin=GP7",
        ]
        many = "\n".join(f"GP{i}=dir=out,def=false,invert=false" for i in range(40))
        rows = map_stage_lines(many)
        assert len(rows) > 2
        assert rows[0] == f"map stage count={len(rows) - 1}"
        assert all(len(row) <= 256 for row in rows[1:])
        for bad in ["", ";;", "a" * 201, "a\x01b"]:
            with pytest.raises(InvalidArgumentError):
                map_stage_lines(bad)


class TestPwmServoClk:
    def test_pwm_set_writes_only_the_keys_given_and_wants_at_least_one(self):
        assert (
            pwm_set_command("led0", PwmSet(freq_hz=1000, duty_pct=50))
            == "pwm set led0 freq_hz=1000 duty_pct=50"
        )
        assert (
            pwm_set_command("led0", PwmSet(pulse_us=1.5)) == "pwm set led0 pulse_us=1.5"
        )
        for bad in [
            PwmSet(),
            PwmSet(freq_hz=-1),
            PwmSet(freq_hz=1.5),
            PwmSet(duty_pct=1, pulse_us=1),
        ]:
            with pytest.raises(InvalidArgumentError):
                pwm_set_command("led0", bad)
        with pytest.raises(InvalidArgumentError):
            pwm_set_command("bad id", PwmSet(freq_hz=1))

    def test_the_answers_of_set_commands_are_strict(self):
        r = parse_pwm_set(
            "requested=50 actual=49.9 error=-0.1 steps=1000 step_ns=1000 freq_hz=1000.5"
        )
        assert (r.requested, r.actual, r.error, r.steps, r.step_ns, r.freq_hz) == (
            50,
            49.9,
            -0.1,
            1000,
            1000,
            1000.5,
        )
        with pytest.raises(ParseError):
            parse_pwm_set("requested=50 actual=49.9")
        with pytest.raises(ParseError):
            parse_pwm_set("requested=1e3 actual=1 error=0 steps=1 step_ns=1 freq_hz=1")
        assert parse_servo_set("requested=90 actual=90 error=0").pulse_us is None
        assert (
            parse_servo_set("requested=90 actual=90 error=0 pulse_us=1500").pulse_us
            == 1500
        )
        assert (
            parse_clk_set(
                "requested=1000 actual=1000 error_ppm=-3.5 jitter_cycles=0"
            ).error_ppm
            == -3.5
        )

    def test_servo_and_clk_commands_carry_the_exclusive_keys_they_were_given(self):
        assert (
            servo_set_command("s0", ServoTarget(angle_deg=90))
            == "servo set s0 angle_deg=90"
        )
        assert (
            servo_move_command(
                "s0", ServoTarget(pulse_us=1500), ServoSpeed(us_per_s=100)
            )
            == "servo move s0 pulse_us=1500 speed_us_per_s=100"
        )
        assert (
            servo_move_command(
                "s0", ServoTarget(angle_deg=10), ServoSpeed(deg_per_s=5.5)
            )
            == "servo move s0 angle_deg=10 speed_deg_per_s=5.5"
        )
        assert (
            clk_set_command("c0", ClkSet(freq_hz=1000.5, mode=ClkMode.FRACTIONAL))
            == "clk set c0 freq_hz=1000.5 mode=fractional"
        )
        with pytest.raises(InvalidArgumentError):
            clk_set_command("c0", ClkSet())
        with pytest.raises(InvalidArgumentError):
            clk_set_command("c0", ClkSet(mode="bogus"))  # type: ignore[arg-type]
        assert (
            clk_start_command(["c0", "c1"], ClkStart(pulses=5, phase_deg=(0, 90)))
            == "clk start c0,c1 pulses=5 phase_deg=0,90"
        )
        assert clk_start_command(["c0"], ClkStart()) == "clk start c0"


class TestShiftRegisters:
    def test_shift_cfg_writes_the_keys_given_and_reads_the_full_answer(self):
        assert (
            shift_cfg_command(
                "k0",
                ShiftCfg(
                    bits=16,
                    bit_order=ShiftBitOrder.LSB_FIRST,
                    preload=True,
                    latch_mode=LatchMode.NONE,
                ),
            )
            == "shift cfg k0 bits=16 bit_order=lsb_first preload=true latch_mode=none"
        )
        assert shift_cfg_command("k0", ShiftCfg()) == "shift cfg k0"
        with pytest.raises(InvalidArgumentError):
            shift_cfg_command("k0", ShiftCfg(clk_idle="mid"))  # type: ignore[arg-type]
        cfg = parse_shift_config(
            "bits=16 bit_order=msb_first clk_idle=low sample_edge=rising "
            "clk_freq_hz=1000000 actual_hz=1000000 preload=false "
            "latch_polarity=active_low latch_width_cycles=4 latch_to_clock_cycles=2"
        )
        assert cfg.bits == 16
        assert (cfg.latch_mode, cfg.oe_polarity, cfg.clear_polarity) == (
            None,
            None,
            None,
        )
        out = parse_shift_config(
            "bits=8 bit_order=msb_first clk_idle=low sample_edge=rising "
            "clk_freq_hz=1 actual_hz=1 preload=true latch_polarity=active_high "
            "latch_width_cycles=4 latch_to_clock_cycles=2 latch_mode=pulse_after "
            "oe_polarity=active_low clear_polarity=active_high"
        )
        assert (out.latch_mode, out.oe_polarity, out.clear_polarity) == (
            LatchMode.PULSE_AFTER,
            ActiveLevel.ACTIVE_LOW,
            ActiveLevel.ACTIVE_HIGH,
        )

    @pytest.mark.parametrize(
        "case", _SHIFT_SET_CASES, ids=[c["name"] for c in _SHIFT_SET_CASES]
    )
    def test_shift_set_matches_the_cross_language_table(self, case):
        # The table every SDK is tested against: sdk/conformance/shift-set.json.
        assert (
            shift_set_command("sh0", case["bits"], bytes.fromhex(case["value"]))
            == case["command"]
        )

    def test_values_starts_reads_and_change_events(self):
        assert (
            shift_set_command("k0", 12, bytes([0x0A, 0xBC]))
            == "shift set k0 bits=12 value=0xABC"
        )
        assert (
            shift_start_command(
                "k0", ShiftStart(period_us=1000, notify_on_change=False, stable_reads=3)
            )
            == "shift start k0 period_us=1000 notify_on_change=false stable_reads=3"
        )
        v = parse_shift_value("bits=12 value=0xabc source=shadow")
        assert (v.bits, v.shadow, v.value) == (12, True, bytes([0x0A, 0xBC]))
        with pytest.raises(ParseError):
            parse_shift_value("bits=12 value=0xabc source=pins")
        read = parse_shift_read(
            "count=1 overflow=2 fault=hw", ["  bits=8 value=0x5a t=100 k=7"]
        )
        assert (
            read.overflow,
            read.fault_hw,
            read.samples[0].ticks,
            read.samples[0].period,
        ) == (2, True, 100, 7)
        with pytest.raises(ParseError):
            parse_shift_read("count=2 overflow=0", ["bits=8 value=0x5a t=1 k=1"])
        change = parse_shift_change(
            "fn=k0 value=0x0a changed=0xff t=12345678901234567890"
        )
        assert (change.function, change.ticks) == ("k0", 12345678901234567890)


class TestFnDataOfErrors:
    def test_bad_param_keeps_the_instance_it_names(self):
        named = from_error_code("BAD_PARAM fn=pwm9")
        assert isinstance(named, BadParamError)
        assert named.function == "pwm9"
        assert named.message == "device error: BAD_PARAM (invalid parameter) fn=pwm9"
        plain = from_error_code("BAD_PARAM")
        assert isinstance(plain, BadParamError)
        assert plain.function is None
        assert plain.code == "BAD_PARAM"

    def test_busy_keeps_the_instance_and_the_free_room(self):
        busy = from_error_code("BUSY fn=pwm0 free=12")
        assert isinstance(busy, BusyError)
        assert (busy.function, busy.free) == ("pwm0", 12)
        assert busy.message == "device error: BUSY (device is busy) fn=pwm0 free=12"
        plain = from_error_code("BUSY")
        assert isinstance(plain, BusyError)
        assert (plain.function, plain.free, plain.code) == (None, None, "BUSY")
        assert isinstance(from_error_code("BUSY free=x"), ParseError)

    def test_no_resource_still_takes_its_continuation_lines(self):
        err = from_error_lines(
            "NO_RESOURCE count=1", ["  fn=a resource=pio need=1 have=0 reason=x"]
        )
        assert isinstance(err, NoResourceError)
        assert len(err.details) == 1


def _rig(answer):
    port = FakePort()

    def on_command(cmd: str) -> None:
        if cmd == "version":
            port.feed("OK fw=0.1.3 proto=2")
        else:
            port.feed(*answer(cmd))

    port.on_command = on_command
    conn = Connection.from_port(port)
    conn.set_timeout(0.5)
    return conn, port


def _row(kind: str) -> str:
    return f"  kind={kind} ver=1 signals=a pins=1 safety=stop_low time=none"


class TestConnectionCapsFnAndMapDrafts:
    def test_caps_fn_follows_next_to_the_last_page_and_keeps_an_unknown_kind(self):
        def answer(cmd):
            if cmd == "caps fn":
                return ["OK count=2 next=2", _row("spi"), _row("i2c")]
            if cmd == "caps fn 2":
                return ["OK count=1", _row("x_unknown")]
            return ["ERR UNKNOWN_CMD"]

        conn, port = _rig(answer)
        with conn:
            rows = conn.caps_fn()
        assert [r.kind.name for r in rows] == ["spi", "i2c", "x_unknown"]
        assert not rows[2].kind.known
        assert port.written[1:] == ["caps fn", "caps fn 2"]

    def test_a_page_that_does_not_move_forward_is_a_parse_error_not_a_loop(self):
        conn, _ = _rig(lambda cmd: ["OK count=1 next=0", _row("spi")])
        with conn, pytest.raises(ParseError):
            conn.caps_fn_page()
        conn, _ = _rig(lambda cmd: ["OK count=1 next=3", _row("spi")])
        with conn, pytest.raises(ParseError):
            conn.caps_fn_page(3)

    def test_a_device_that_pages_without_end_is_refused_after_a_bound(self):
        pages = iter(range(1, 1000))
        conn, _ = _rig(lambda cmd: [f"OK count=1 next={next(pages)}", _row("spi")])
        with conn, pytest.raises(ParseError):
            conn.caps_fn()

    def test_map_fn_follows_next_and_types_every_row(self):
        def row(name):
            return f"  fn={name} kind=pwm out=GP7 running=0"

        def answer(cmd):
            if cmd == "map fn":
                return ["OK count=1 next=1", row("a")]
            if cmd == "map fn 1":
                return ["OK count=1 next=2", row("b")]
            if cmd == "map fn 2":
                return ["OK count=1", row("c")]
            return ["ERR UNKNOWN_CMD"]

        conn, port = _rig(answer)
        with conn:
            rows = conn.map_fn()
        assert [r.id for r in rows] == ["a", "b", "c"]
        assert rows[0].pin_of("out") == 7
        assert port.written[1:] == ["map fn", "map fn 1", "map fn 2"]

    def test_map_fn_of_a_map_without_instances_is_an_empty_list(self):
        conn, _ = _rig(lambda cmd: ["OK count=0"])
        with conn:
            assert conn.map_fn() == []

    def test_map_fn_page_from_past_the_last_instance_is_a_bad_param(self):
        conn, _ = _rig(lambda cmd: ["ERR BAD_PARAM"])
        with conn, pytest.raises(BadParamError):
            conn.map_fn_page(3)

    def test_map_fn_pages_that_do_not_move_forward_are_a_parse_error(self):
        row = "  fn=a kind=pwm out=GP7 running=0"
        conn, _ = _rig(lambda cmd: ["OK count=1 next=0", row])
        with conn, pytest.raises(ParseError):
            conn.map_fn_page()
        conn, _ = _rig(lambda cmd: ["OK count=1 next=3", row])
        with conn, pytest.raises(ParseError):
            conn.map_fn_page(3)
        pages = iter(range(1, 1000))
        conn, _ = _rig(lambda cmd: [f"OK count=1 next={next(pages)}", row])
        with conn, pytest.raises(ParseError):
            conn.map_fn()

    def test_map_stage_sends_the_count_line_and_the_rows(self):
        def answer(cmd):
            if cmd == "map check":
                return ["OK count=0"]
            if cmd == "map commit force":
                return ["OK count=1", "  fn=p state=added"]
            return ["OK"]

        conn, port = _rig(answer)
        with conn:
            conn.map_stage("version=3;[pins];;[fn.p];kind=pwm;pin=GP7")
            conn.map_check()
            changes = conn.map_commit(force=True)
        assert [(c.function, c.change) for c in changes] == [("p", FnChange.ADDED)]
        assert port.written[1:] == [
            "map stage count=1",
            "map stage row=0 of=1 data=version=3;[pins];;[fn.p];kind=pwm;pin=GP7",
            "map check",
            "map commit force",
        ]

    def test_map_check_refuses_with_the_typed_error_and_its_lines(self):
        def answer(cmd):
            if cmd == "map check":
                return [
                    "ERR NO_RESOURCE count=1",
                    "  fn=p resource=pio need=1 have=0 reason=none_free",
                ]
            return ["OK"]

        conn, _ = _rig(answer)
        with conn, pytest.raises(NoResourceError) as info:
            conn.map_check()
        assert info.value.details[0].fields[0] == ("fn", "p")
        # An OK that names issues cannot be a pass.
        conn, _ = _rig(lambda cmd: ["OK count=2", "  a=1", "  b=2"])
        with conn, pytest.raises(ParseError):
            conn.map_check()

    def test_a_busy_refusal_of_map_commit_names_the_running_instance(self):
        conn, _ = _rig(lambda cmd: ["ERR BUSY fn=pwm0"])
        with conn, pytest.raises(BusyError) as info:
            conn.map_commit()
        assert info.value.function == "pwm0"
