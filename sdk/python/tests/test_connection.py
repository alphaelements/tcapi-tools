"""Typed ``Connection`` API against golden-derived fakes (replaces the
hand-written MockFw, R-C4). Each test replays a golden case: the requests the
SDK writes must equal the transcript's, and every device line is the
transcript's. Hand-written lines appear only in tests marked NEGATIVE."""

import queue

import pytest

import tcapi
from tcapi import Connection
from tcapi.connection import EVENT_QUEUE_CAPACITY, EventSubscription
from tcapi.errors import (
    BadParamError,
    BusyError,
    DisconnectedError,
    FlashError,
    InvalidArgumentError,
    NotArmedError,
    NotRunningError,
    SyncStartPastError,
    SyncStateError,
    UnsupportedFirmwareError,
)
from tcapi.instance import MapChange
from tcapi.types import (
    EdgeMode,
    EventBlock,
    Feature,
    InputEvent,
    OverflowLoss,
    PatternDoneEvent,
    PatternMode,
    PatternState,
    PatternStep,
    PatternTimeoutEvent,
    PinMap,
    StartDropReason,
    SyncServo,
    SyncStart,
    TimeKind,
)

from .fake_port import FakePort
from .golden import (
    ReplayPort,
    Request,
    empty_ts_line,
    find_case,
    first_response,
    parse_file,
)


def replay(file: str, title_part: str, *, exact: bool = False):
    """Connection over a ReplayPort of the golden case; returns
    ``(conn, port)``. Call :func:`finish` at the end."""
    port = ReplayPort(find_case(file, title_part, exact=exact))
    return Connection.from_port(port), port


def stage_and_commit(conn: Connection, pin_map: PinMap) -> list[MapChange]:
    """Replace the map with ``pin_map`` and no function instance: ``map
    stage`` of its draft, then ``map commit``. The golden transcripts record no
    ``map check`` between the two, so the replay sends none."""
    conn.map_stage(pin_map.to_draft())
    return conn.map_commit()


def golden_map(conn: Connection, port: ReplayPort) -> list[str]:
    """Send the ``map stage`` / ``map commit`` requests the golden case has
    next, with the exact lines of the transcript (``PinMap.to_draft`` always
    states every pin, the firmware's own tests stage only the pins they care
    about). Returns the response of ``map commit``."""
    response: list[str] = []
    while port._steps:
        step = port._steps[0]
        assert isinstance(step, Request)
        if not step.text.startswith("map stage") and step.text != "map commit":
            break
        response = conn.raw(step.text)
        if step.text == "map commit":
            break
    return response


def finish(conn: Connection, port: ReplayPort) -> None:
    assert port.mismatches == []
    assert port.exhausted, f"{len(port._steps)} golden steps were not used"
    conn.close()


MAP_S1 = PinMap(0, 0x0F, 0xF0, 0x0C7FFF00, 0x05, 0x08, 0x100, 0x0C7FFFF0)
MAP_GP0_1 = PinMap(0, 0x3, 0, 0x0C7FFFFC, 0, 0, 0, 0x0C7FFFFC)
MAP_IO = PinMap(0, 0xF, 0, 0x0C7FFFF0, 0x5, 0, 0, 0x0C7FFFF0)


# --- open / handshake (R-U2) ---


class TestHandshake:
    def test_from_port_sends_version_and_records_it(self):
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        assert port.written == ["version"]
        assert conn.protocol_version == 2
        conn.close()

    def test_version_command(self):
        conn, port = replay("version-info", "version", exact=True)
        v = conn.version()
        assert (v.major, v.minor, v.patch, v.protocol_version) == (0, 1, 3, 2)
        finish(conn, port)

    @pytest.mark.parametrize(
        "response",
        [
            "OK v0.1.0 proto=1",  # a v1 device
            "OK fw=0.2.0 proto=3",
            "OK fw=0.1.3 proto=1",
            "OK garbage",
        ],
    )
    def test_other_protocol_is_refused_and_port_closed(self, response):
        # NEGATIVE: a device that is not proto=2
        port = FakePort()
        port.on_command = lambda _: port.feed(response)
        with pytest.raises(UnsupportedFirmwareError, match="unsupported protocol"):
            Connection.from_port(port)
        assert port.closed

    def test_handshake_error_response_closes_the_port(self):
        # NEGATIVE
        port = FakePort()
        port.on_command = lambda _: port.feed("ERR UNKNOWN_CMD")
        with pytest.raises(tcapi.UnknownCmdError):
            Connection.from_port(port)
        assert port.closed


# --- the old wire (HOST-013) ---

OLD_WIRE_CAPS = "OK dio=25 out=2 in=23 ts_res_ns=40 tick_ns=200 pattern=256 ring=256 feat=0x00000003"
OLD_WIRE_MAP = (
    "OK v=2 flags=0x00 dir=0x0000000f pu=0x000000f0 pd=0x0c7fff00 "
    "def=0x00000005 opol=0x00000008 ipol=0x00000100 edge=0x0c7ffff0"
)


class TestOldWire:
    """An old wire device still says ``proto=2``: it opens, and the first
    command that shows the difference fails with the dedicated error."""

    @staticmethod
    def old_device():
        port = FakePort()
        answers = {
            "version": "OK fw=0.1.3 proto=2",
            "caps": OLD_WIRE_CAPS,
            "map get": OLD_WIRE_MAP,
        }
        port.on_command = lambda cmd: port.feed(answers.get(cmd, "ERR UNKNOWN_CMD"))
        return Connection.from_port(port)

    def test_caps_fails_with_the_old_wire_error(self):
        conn = self.old_device()
        with pytest.raises(tcapi.OldWireError, match=r"old wire firmware.*tick_hz"):
            conn.caps()

    def test_map_get_fails_with_the_old_wire_error(self):
        conn = self.old_device()
        with pytest.raises(tcapi.OldWireError, match=r"old wire firmware.*v=2"):
            conn.map_get()

    def test_the_error_is_an_sdk_error_with_its_own_code(self):
        assert issubclass(tcapi.OldWireError, tcapi.SdkError)
        assert tcapi.OldWireError.code == "OLD_WIRE"
        assert not issubclass(tcapi.OldWireError, tcapi.ParseError)


# --- device information ---


class TestDeviceInfo:
    def test_caps_follow_the_direction_mask(self):
        conn, port = replay("version-info", "caps follows the direction mask")
        golden_map(conn, port)
        caps = conn.caps()
        assert (caps.dio, caps.out, caps.in_) == (25, 2, 23)
        assert (caps.tick_hz, caps.pattern_tick_hz, caps.pattern_max, caps.ring) == (
            150_000_000,
            5_000_000,
            256,
            16384,
        )
        assert (caps.sync_period_min, caps.sync_period_max) == (1000, 1_500_000_000)
        assert (caps.evbuf, caps.warp_max) == (16384, 1_500_000_000)
        assert caps.has_sync() and caps.has_reset() and caps.has(Feature.START_AT)
        finish(conn, port)

    def test_info_and_devnum(self):
        conn, port = replay("version-info", "devnum: assign, read back, clear")
        conn.set_device_number(7)
        assert conn.info().device_number == 7
        conn.set_device_number(255)
        info = conn.info()
        assert info.device_number is None
        assert info.uid == "0000000000000000"
        assert info.version == "0.1.3"  # fw= of the handshake
        finish(conn, port)

    def test_ping_returns_the_echo(self):
        conn, port = replay("version-info", "ping echoes the u32")
        assert conn.ping(0) == 0
        assert conn.ping(12345) == 12345
        finish(conn, port)

    def test_ping_mismatch_is_a_parse_error(self):
        # NEGATIVE: device echoes another value
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        port.on_command = lambda _: port.feed("OK pong=6")
        with pytest.raises(tcapi.ParseError):
            conn.ping(5)

    @pytest.mark.parametrize("n", [-1, 256])
    def test_set_device_number_range_checked_locally(self, n):
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        with pytest.raises(InvalidArgumentError):
            conn.set_device_number(n)
        assert port.written == ["version"]


# --- pin map ---


class TestPinMap:
    def test_map_stage_and_commit_then_get_round_trips(self):
        conn, port = replay("map", "map stage+commit: full map, then get echoes it")
        stage_and_commit(conn, MAP_S1)
        view = conn.map_get()
        assert view.pins == MAP_S1
        assert view.fn_count == 0
        finish(conn, port)

    def test_map_get_default(self):
        conn, port = replay("map", "map get: default map")
        view = conn.map_get()
        assert view.pins == PinMap.default()
        assert view.fn_count == 0
        finish(conn, port)

    def test_invalid_map_is_refused_before_sending(self):
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        with pytest.raises(InvalidArgumentError, match="flags"):
            conn.map_stage(PinMap(1, 0, 0, 0, 0, 0, 0, 0).to_draft())
        assert port.written == ["version"]

    def test_map_save_and_default(self):
        conn, port = replay("map", "map default and map save on the default map")
        conn.map_default()
        conn.map_save()
        assert conn.map_get().pins == PinMap.default()
        finish(conn, port)

    def test_map_save_flash_failure_then_reset_restores_default(self):
        conn, port = replay("map", "map save: flash write failure")
        golden_map(conn, port)
        with pytest.raises(FlashError):
            conn.map_save()
        conn.system_reset()
        assert conn.map_get().pins == PinMap.default()
        finish(conn, port)

    def test_map_commit_busy_while_running(self):
        conn, port = replay(
            "map",
            "map stage+commit and map default are refused while a pattern is running",
        )
        assert golden_map(conn, port) == ["OK count=0"]
        conn.pattern_add([PatternStep(1, 100), PatternStep(0, 100)])
        conn.pattern_run(PatternMode.LOOP, 1000)
        with pytest.raises(BusyError):
            stage_and_commit(conn, MAP_S1)
        with pytest.raises(BusyError):
            conn.map_default()
        assert conn.map_get().pins == MAP_GP0_1  # map get is still served
        conn.pattern_stop()
        stage_and_commit(conn, MAP_S1)
        assert conn.map_get().pins == MAP_S1
        finish(conn, port)

    def test_device_bad_map_is_typed_with_its_word(self):
        # `map stage` rows with a bad first item are answered at the commit:
        # the SDK stages only valid maps, so the rejected form goes through
        # raw(), where the response is returned, not raised.
        conn, port = replay(
            "map", "map stage+commit rejected: the first item must be version=3"
        )
        lines = golden_map(conn, port)
        assert lines == ["ERR BAD_MAP version"]
        finish(conn, port)

    def test_map_commit_follows_the_staged_rows(self):
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        port.on_command = lambda line: port.feed(
            "OK count=0" if line == "map commit" else "OK"
        )
        stage_and_commit(conn, MAP_S1)
        sent = port.written[1:]
        n = len(sent) - 2
        assert sent[0] == f"map stage count={n}"
        assert sent[1].startswith(f"map stage row=0 of={n} data=version=3;[pins];GP0=")
        assert sent[-1] == "map commit"
        assert not any(line.startswith("map set") for line in sent)

    def test_map_commit_rejected_with_a_pin_list_is_typed(self):
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        port.on_command = lambda line: (
            port.feed("ERR BAD_MAP count=1", "  pin=7 owner=fn.pwm0")
            if line == "map commit"
            else port.feed("OK")
        )
        with pytest.raises(tcapi.BadMapError) as info:
            stage_and_commit(conn, PinMap.default())
        assert info.value.word is None
        assert [d.get("owner") for d in info.value.details] == ["fn.pwm0"]
        # The continuation lines were consumed: the connection stays usable.
        port.on_command = lambda line: port.feed("OK pong=1")
        assert conn.ping(1) == 1


# --- digital I/O ---


class TestIo:
    def test_write_masked_then_state(self):
        conn, port = replay("io", "write: only the masked pins change")
        golden_map(conn, port)
        conn.write(0x2, 0x3)
        s = conn.state()
        assert (s.inputs, s.outputs) == (0, 0x6)
        finish(conn, port)

    def test_read_follows_the_driven_inputs(self):
        conn, port = replay("io", "read: default map, undriven inputs read 0")
        assert conn.read() == 0
        finish(conn, port)

    def test_state_default_map(self):
        conn, port = replay("io", "state: default map")
        s = conn.state()
        assert (s.inputs, s.outputs) == (0, 0)
        finish(conn, port)

    def test_write_with_non_dio_bits_is_refused_locally(self):
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        with pytest.raises(InvalidArgumentError):
            conn.write(0x00800000, 0x1)
        with pytest.raises(InvalidArgumentError):
            conn.write(0x1, 0x10000000)
        assert port.written == ["version"]

    def test_write_to_a_non_output_surfaces_typed(self):
        conn, port = replay("io", "write: mask covers a pin that is not an output")
        golden_map(conn, port)
        with pytest.raises(BadParamError):
            conn.write(0x10, 0x10)
        with pytest.raises(BadParamError):
            conn.write(0xF, 0x1F)
        assert conn.state().outputs == 0x5
        finish(conn, port)


# --- pattern ---


class TestPattern:
    def test_add_accumulates_totals(self):
        conn, port = replay("pattern", "pattern add: totals accumulate over calls")
        golden_map(conn, port)
        assert conn.pattern_add([PatternStep(1, 5), PatternStep(0, 10)]) == 2
        assert conn.pattern_add([PatternStep(2, 1)]) == 3
        assert (
            conn.pattern_add([PatternStep(3, 7), PatternStep(0, 7), PatternStep(1, 7)])
            == 6
        )
        s = conn.pattern_status()
        assert (s.state, s.step, s.loops, s.total) == (PatternState.LOADED, 0, 0, 6)
        finish(conn, port)

    def test_add_single_all_low_step(self):
        conn, port = replay(
            "pattern", "pattern add: out_bits 0 is a valid all-low step"
        )
        golden_map(conn, port)
        assert conn.pattern_add([PatternStep(0, 1)]) == 1
        finish(conn, port)

    def test_status_idle(self):
        conn, port = replay("pattern", "pattern status: nothing loaded")
        s = conn.pattern_status()
        assert s.state is PatternState.IDLE and s.total == 0
        finish(conn, port)

    def test_stop_when_not_running_is_typed(self):
        conn, port = replay("pattern", "pattern stop: not running is refused")
        golden_map(conn, port)
        with pytest.raises(NotRunningError):
            conn.pattern_stop()
        conn.pattern_add([PatternStep(1, 5), PatternStep(0, 10)])
        with pytest.raises(NotRunningError):
            conn.pattern_stop()
        conn.pattern_run(PatternMode.ONCE, 1)
        with pytest.raises(NotRunningError):
            conn.pattern_stop()
        s = conn.pattern_status()
        assert (s.state, s.loops) == (PatternState.DONE, 1)
        finish(conn, port)

    def test_reset_clears_the_buffer(self):
        conn, port = replay("pattern", "pattern reset: clears loaded steps")
        golden_map(conn, port)
        conn.pattern_add([PatternStep(1, 5), PatternStep(0, 10)])
        conn.pattern_reset()
        assert conn.pattern_status().state is PatternState.IDLE
        with pytest.raises(BadParamError):
            conn.pattern_run(PatternMode.ONCE, 1)
        finish(conn, port)

    def test_run_loop_and_status_progress(self):
        conn, port = replay(
            "pattern", "pattern run loop 3: loops counts completed passes"
        )
        golden_map(conn, port)
        conn.pattern_add([PatternStep(1, 5), PatternStep(0, 10)])
        conn.pattern_run(PatternMode.LOOP, 3)
        seen = [conn.pattern_status() for _ in range(4)]
        assert [(s.state, s.step, s.loops, s.total) for s in seen] == [
            (PatternState.RUNNING, 0, 1, 2),
            (PatternState.RUNNING, 1, 1, 2),
            (PatternState.RUNNING, 1, 2, 2),
            (PatternState.DONE, 0, 3, 2),
        ]
        finish(conn, port)

    def test_run_loop_repeat_range_checked_locally(self):
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        for repeat in (0, 65536):
            with pytest.raises(InvalidArgumentError):
                conn.pattern_run(PatternMode.LOOP, repeat)
        assert port.written == ["version"]

    def test_load_is_reset_then_add_in_line_sized_chunks(self):
        # R-PT3 / section 3: reset, then as many `pattern add` lines as the
        # 256-byte line limit needs. The 256-step transcript is the oracle.
        case = find_case("boundary", "256 pattern steps are accepted")
        reqs = case.requests[:7]
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        responses = iter([r.response for r in reqs])
        port.on_command = lambda line: (
            port.feed("OK") if line == "pattern reset" else port.feed(*next(responses))
        )
        assert conn.pattern_load([PatternStep(0, 1)] * 256) == 256
        assert port.written[1] == "pattern reset"
        assert port.written[2:] == [r.text for r in reqs]

    def test_load_validates_every_step_before_resetting(self):
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        with pytest.raises(InvalidArgumentError):
            conn.pattern_load([PatternStep(0, 1), PatternStep(0, 0)])
        assert port.written == ["version"]  # not even the reset was sent


# --- timestamp ---


class TestTimestamp:
    def test_arm_status_get_empty_disarm(self):
        conn, port = replay(
            "timestamp",
            "ts arm then status, get with no events returns count=0, disarm",
        )
        conn.ts_arm(0x1, EdgeMode.RISING)
        st = conn.ts_status()
        assert (st.armed, st.pending, st.overflow, st.maxused) == (True, 0, False, 0)
        result = conn.ts_get(5)
        assert result.events == [] and result.overflow is False
        conn.ts_disarm()
        assert conn.ts_status().armed is False
        finish(conn, port)

    def test_ts_get_returns_events(self):
        conn, port = replay(
            "timestamp", "ts rising: only logical rising edges are recorded"
        )
        conn.ts_arm(0x1, EdgeMode.RISING)
        st = conn.ts_status()
        assert (st.pending, st.maxused) == (2, 2)
        result = conn.ts_get(10)
        assert [(e.inputs, e.ticks, e.kind) for e in result.events] == [
            (1, 150_000, TimeKind.LOCAL),
            (1, 225_000, TimeKind.LOCAL),
        ]
        assert result.overflow is False
        st = conn.ts_status()
        assert (st.pending, st.maxused) == (0, 2)  # the peak stays
        finish(conn, port)

    def test_overflow_is_reported_once_and_oldest_first(self):
        conn, port = replay(
            "timestamp",
            "ts ring overflow: newest events are dropped, overflow is reported once",
        )
        conn.ts_arm(0x1, EdgeMode.BOTH)
        st = conn.ts_status()
        assert (st.armed, st.pending, st.overflow, st.maxused) == (
            True,
            16384,
            True,
            16384,
        )
        first = conn.ts_get(5)
        assert first.overflow is True
        assert [e.ticks for e in first.events] == [1500, 3000, 4500, 6000, 7500]
        st = conn.ts_status()
        assert (st.pending, st.overflow) == (16379, False)
        second = conn.ts_get(2)
        assert second.overflow is False
        assert [e.ticks for e in second.events] == [9000, 10500]
        finish(conn, port)

    def test_events_carry_the_time_kind_of_the_servo(self):
        for title, kind, ticks in (
            ("events carry global time, k=1, once the servo is locked", 1, 9_000_000),
            ("events carry the local time, k=0, before the servo locks", 0, 150_000),
        ):
            conn, port = replay("sync", title)
            conn.sync_arm()
            conn.ts_arm(0x1, EdgeMode.RISING)
            (event,) = conn.ts_get(10).events
            assert (event.ticks, event.kind) == (ticks, TimeKind(kind))
            finish(conn, port)

    def test_ts_get_not_armed(self):
        conn, port = replay("timestamp", "ts get: not armed")
        with pytest.raises(NotArmedError):
            conn.ts_get(1)
        conn.ts_arm(0x1, EdgeMode.BOTH)
        conn.ts_disarm()
        with pytest.raises(NotArmedError):
            conn.ts_get(1)
        finish(conn, port)

    def test_ts_get_range_is_checked_locally(self):
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        for bad in (0, 64, 85, 86, 65535, -1):
            with pytest.raises(InvalidArgumentError):
                conn.ts_get(bad)
        assert port.written == ["version"]

    def test_ts_get_refuses_more_events_than_asked_for(self):
        # NEGATIVE: a header that announces more than `max` is a protocol
        # violation, whatever lines follow.
        port = FakePort()
        port.on_command = lambda cmd: port.feed(
            "OK fw=0.1.3 proto=2" if cmd == "version" else "OK count=11 overflow=0"
        )
        conn = Connection.from_port(port)
        with pytest.raises(tcapi.ParseError):
            conn.ts_get(10)

    def test_ts_arm_mask_outside_dio_is_refused_locally(self):
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        with pytest.raises(InvalidArgumentError):
            conn.ts_arm(0x10000000, EdgeMode.BOTH)
        assert port.written == ["version"]


# --- sync ---


class TestSync:
    def test_master_cycle_and_status(self):
        conn, port = replay(
            "sync",
            "sync master -> start -> the master hears its own pulses and locks on them",
        )
        conn.sync_master(150_000)
        conn.sync_start()
        st = conn.sync_status()
        assert (st.state, st.period_tick, st.seen_tick) == (
            SyncServo.ACQUIRING,
            150_000,
            0,
        )
        assert st.start is SyncStart.IDLE and st.start_reason is None
        assert conn.sync_status().seen_tick == 150_000
        st = conn.sync_status()
        assert (st.state, st.generation, st.residual_tick) == (SyncServo.LOCKED, 1, 0)
        assert st.freq_ppm == 0.0
        finish(conn, port)

    def test_slave_arm_and_the_refused_transitions(self):
        conn, port = replay(
            "sync", "sync arm: acquiring state, every other transition is refused"
        )
        conn.sync_arm()
        with pytest.raises(SyncStateError):
            conn.sync_arm()
        with pytest.raises(SyncStateError):
            conn.sync_master(150_000)
        with pytest.raises(SyncStateError):
            conn.sync_start()
        with pytest.raises(SyncStateError):
            conn.sync_stop()
        with pytest.raises(SyncStateError):
            conn.sync_start_at(1)
        with pytest.raises(SyncStateError):
            conn.sync_set_period(15_000)
        assert conn.sync_status().state is SyncServo.ACQUIRING
        finish(conn, port)

    def test_period_reads_and_sets(self):
        conn, port = replay(
            "sync", "sync period: reads the period, sets it while unsynced"
        )
        assert conn.sync_period() == 150_000
        assert conn.sync_set_period(15_000) == 15_000
        assert conn.sync_period() == 15_000
        for bad in (999, 1_500_000_001, 0, 4_294_967_295):
            with pytest.raises(BadParamError):
                conn.sync_set_period(bad)
        assert conn.sync_set_period(1000) == 1000
        assert conn.sync_set_period(1_500_000_000) == 1_500_000_000
        conn.sync_arm()
        with pytest.raises(BadParamError):
            conn.sync_set_period(999)
        with pytest.raises(SyncStateError):
            conn.sync_set_period(15_000)
        assert conn.sync_period() == 1_500_000_000
        finish(conn, port)

    def test_sync_commands_send_the_documented_text(self):
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        port.on_command = lambda line: port.feed(
            "OK period_tick=15000" if line.startswith("sync period") else "OK"
        )
        conn.sync_master()
        conn.sync_master(15_000)
        conn.sync_start_at(900)
        conn.sync_start_at(900, PatternMode.LOOP, 3)
        conn.sync_start_at(2**64 - 1, PatternMode.ONCE, 7)  # repeat is not sent
        conn.sync_period()
        conn.sync_set_period(15_000)
        assert port.written[1:] == [
            "sync master",
            "sync master 15000",
            "sync start_at 900",
            "sync start_at 900 loop 3",
            f"sync start_at {2**64 - 1}",
            "sync period",
            "sync period 15000",
        ]

    def test_sync_start_at_past_is_typed_and_bad_arguments_are_refused_locally(self):
        conn, port = replay(
            "sync", "sync start_at: a time that has passed, or is closer than 1 ms"
        )
        conn.sync_master(150_000)
        conn.sync_start()
        for past in (1, 7_500_000, 7_649_999):
            with pytest.raises(SyncStartPastError):
                conn.sync_start_at(past)
        finish(conn, port)
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        for bad in (
            lambda: conn.sync_start_at(1, PatternMode.LOOP, 0),
            lambda: conn.sync_start_at(1, PatternMode.LOOP, 65536),
            lambda: conn.sync_start_at(-1),
            lambda: conn.sync_start_at(2**64),
            lambda: conn.sync_master(-1),
            lambda: conn.sync_master(2**32),
            lambda: conn.sync_set_period(2**32),
        ):
            with pytest.raises(InvalidArgumentError):
                bad()
        assert port.written == ["version"]

    def test_a_dropped_start_names_its_reason(self):
        conn, port = replay(
            "sync",
            "sync status: a start whose pattern could not start at the arming is dropped",
        )
        statuses = []
        while port._steps:
            step = port._steps[0]
            if isinstance(step, Request) and step.text == "sync status":
                statuses.append(conn.sync_status())
            else:
                assert isinstance(step, Request)
                conn.raw(step.text)
        assert statuses[-1].start is SyncStart.DROPPED
        assert statuses[-1].start_reason in set(StartDropReason)
        finish(conn, port)

    def test_sync_count_is_gone(self):
        assert not hasattr(Connection, "sync_count")
        assert not hasattr(tcapi, "reconcile")


# --- reset ---


class TestReset:
    def test_reset_then_the_device_answers_again(self):
        conn, port = replay(
            "reset", "reset: acknowledges, the device then reboots and answers again"
        )
        conn.system_reset()
        assert conn.version().protocol_version == 2
        finish(conn, port)

    def test_bootsel(self):
        conn, port = replay(
            "reset", "bootsel: acknowledges, then the device re-enumerates"
        )
        conn.bootsel_reset()
        finish(conn, port)


# --- raw ---


class TestRaw:
    def test_raw_returns_all_lines_of_a_counted_response(self):
        conn, port = replay("reset", "help: counted response")
        lines = conn.raw("help")
        golden = find_case("reset", "help: counted response").requests[0].response
        assert lines == golden
        assert lines[0].startswith("OK count=")
        assert len(lines) == 1 + int(lines[0].removeprefix("OK count="))
        finish(conn, port)

    def test_raw_returns_error_lines(self):
        conn, port = replay("errors", "an error leaves the device usable")
        assert conn.raw("nonsense") == ["ERR UNKNOWN_CMD"]
        assert conn.raw("ping 1") == ["OK pong=1"]
        assert conn.raw("ts get 1") == ["ERR NOT_ARMED"]
        assert conn.raw("version") == ["OK fw=0.1.3 proto=2"]
        finish(conn, port)

    @pytest.mark.parametrize(
        "cmd", ["subscribe on", "subscribe off", "SUBSCRIBE on", "  Subscribe"]
    )
    def test_raw_rejects_subscribe_locally(self, cmd):
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        with pytest.raises(InvalidArgumentError, match="subscribe"):
            conn.raw(cmd)
        assert port.written == ["version"]

    @pytest.mark.parametrize(
        "cmd", ["read\nsubscribe on", "read\r\nsubscribe on", "read\r\n", "\nping 1"]
    )
    def test_raw_rejects_cr_lf_locally(self, cmd):
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        with pytest.raises(InvalidArgumentError, match="CR/LF"):
            conn.raw(cmd)
        assert port.written == ["version"]

    def test_raw_rejects_lines_over_256_bytes_locally(self):
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        with pytest.raises(InvalidArgumentError, match="256"):
            conn.raw("ping " + "1" * 252)  # 257 bytes
        assert port.written == ["version"]

    def test_raw_accepts_a_256_byte_line(self):
        conn, port = replay("boundary", "line length 256 bytes (the limit")
        line = port._steps[0].text
        assert len(line) == 256
        assert conn.raw(line) == ["OK total=40"]
        assert conn.raw("pattern status") == ["OK state=loaded step=0 loops=0 total=40"]
        finish(conn, port)


# --- event subscription ownership (R-H4) ---


def event_line(kind: str) -> str:
    """The first push line of ``kind``: ``TS`` from ``stream.txt`` (the first
    block of a subscription, ``seq`` 0), the other events from
    ``events.txt``."""
    for case in parse_file("stream" if kind == "TS" else "events"):
        for ev in case.events:
            if ev.wire.startswith(f"! {kind}"):
                return ev.wire
    raise AssertionError(kind)


SUBSCRIBE_ON = first_response("timestamp", "subscribe on")
SUBSCRIBE_OFF = first_response("timestamp", "subscribe off")


class TestSubscriptions:
    def make(self):
        port = ReplayPort(None)
        conn = Connection.from_port(port)

        def respond(line):
            if line == "subscribe on":
                port.feed(*SUBSCRIBE_ON)
            elif line == "subscribe off":
                port.feed(*SUBSCRIBE_OFF)
            else:
                raise AssertionError(f"unexpected command {line!r}")

        port.on_command = respond
        return conn, port

    def test_first_subscriber_sends_on_last_sends_off(self):
        conn, port = self.make()
        a = conn.subscribe_events()
        assert port.written == ["version", "subscribe on"]
        b = conn.subscribe_events()
        assert port.written == ["version", "subscribe on"]  # refcount 1 -> 2: nothing
        a.close()
        assert port.written == ["version", "subscribe on"]  # 2 -> 1: nothing
        b.close()
        assert port.written == ["version", "subscribe on", "subscribe off"]  # 1 -> 0

    def test_close_is_idempotent_and_does_not_double_off(self):
        conn, port = self.make()
        a = conn.subscribe_events()
        a.close()
        a.close()
        assert port.written.count("subscribe off") == 1

    def test_resubscribe_after_zero_sends_on_again(self):
        conn, port = self.make()
        conn.subscribe_events().close()
        conn.subscribe_events()
        assert port.written == [
            "version",
            "subscribe on",
            "subscribe off",
            "subscribe on",
        ]

    def test_one_subscription_fanned_out_to_all_subscribers(self):
        conn, port = self.make()
        a = conn.subscribe_events()
        b = conn.subscribe_events()
        port.feed(event_line("TS"), event_line("PATTERN_DONE"))
        for sub in (a, b):
            first = sub.get(timeout=1)
            second = sub.get(timeout=1)
            assert isinstance(first, EventBlock)
            assert isinstance(second, PatternDoneEvent)
        assert port.written.count("subscribe on") == 1

    def test_closed_subscriber_stops_receiving(self):
        conn, port = self.make()
        a = conn.subscribe_events()
        b = conn.subscribe_events()
        a.close()
        port.feed(event_line("TS"))
        assert isinstance(b.get(timeout=1), EventBlock)
        with pytest.raises(queue.Empty):
            a.get(timeout=0.1)

    def test_context_manager_closes(self):
        conn, port = self.make()
        with conn.subscribe_events() as sub:
            assert isinstance(sub, EventSubscription)
        assert port.written[-1] == "subscribe off"

    def test_timeout_event_is_delivered(self):
        conn, port = self.make()
        sub = conn.subscribe_events()
        port.feed(event_line("PATTERN_TIMEOUT"))
        assert isinstance(sub.get(timeout=1), PatternTimeoutEvent)

    def test_failed_subscribe_on_registers_nobody(self):
        # No input pins configured: the golden answer is ERR NO_RESOURCE.
        port = ReplayPort(None)
        conn = Connection.from_port(port)
        err = first_response("timestamp", "subscribe on")  # reused below only for shape
        assert err == ["OK"]
        port.on_command = lambda line: port.feed("ERR NO_RESOURCE")
        with pytest.raises(tcapi.NoResourceError):
            conn.subscribe_events()
        # A later attempt starts from zero again.
        port.on_command = lambda line: port.feed(*SUBSCRIBE_ON)
        conn.subscribe_events()
        assert port.written.count("subscribe on") == 2

    def test_no_public_subscribe_bool(self):
        assert not hasattr(Connection, "subscribe")
        assert not hasattr(Connection, "set_event_callback")

    def test_golden_stream_case_through_the_connection(self):
        case = find_case("stream", "stream_event_leaves_with_the_timer")
        port = ReplayPort(case)
        conn = Connection.from_port(port)
        sub = conn.subscribe_events()  # `subscribe on` of the case
        block = sub.get(timeout=1)
        assert isinstance(block, EventBlock)
        assert (block.seq, block.kind, block.end, block.stall, block.lost) == (
            0,
            TimeKind.LOCAL,
            False,
            False,
            0,
        )
        assert block.events == [InputEvent(ticks=750, inputs=1)]
        assert port.mismatches == [] and port.exhausted
        conn.close()  # detaches without `subscribe off` (the case has none)

    def test_a_new_subscription_restarts_the_block_numbers(self):
        # Two subscriptions in a row: the second one's block 0 is no gap.
        conn, port = self.make()
        first = event_line("TS")
        sub = conn.subscribe_events()
        port.feed(first)
        assert isinstance(sub.get(timeout=1), EventBlock)
        sub.close()
        sub = conn.subscribe_events()
        port.feed(first)
        assert isinstance(sub.get(timeout=1), EventBlock)
        with pytest.raises(queue.Empty):
            sub.get(timeout=0.1)  # no loss notice

    def test_a_gap_in_the_block_numbers_is_delivered_as_a_loss_ahead_of_the_block(self):
        conn, port = self.make()
        sub = conn.subscribe_events()
        # The first case of stream.txt with two blocks in a row: seq 0, 1.
        two = next(
            [e.wire for e in case.events[:2]]
            for case in parse_file("stream")
            if len(case.events) >= 2
            and all(e.wire.startswith("! TS") for e in case.events[:2])
        )
        port.feed(*two)
        assert [sub.get(timeout=1).seq for _ in range(2)] == [0, 1]
        # Block 5 where block 2 is due: a hole of three blocks.
        port.feed(empty_ts_line(5))
        loss = sub.get(timeout=1)
        assert isinstance(loss, tcapi.SeqGapLoss)
        assert (loss.expected, loss.got, loss.missing) == (2, 5, 3)
        assert isinstance(sub.get(timeout=1), EventBlock)

    def test_an_undecodable_ts_line_is_a_loss(self):
        conn, port = self.make()
        sub = conn.subscribe_events()
        port.feed("! TS ####")
        loss = sub.get(timeout=1)
        assert isinstance(loss, tcapi.CorruptLoss)
        assert "corrupt ! TS block" in loss.reason
        with pytest.raises(queue.Empty):
            sub.get(timeout=0.1)

    def test_a_subscriber_that_does_not_read_loses_pushes_and_is_told(self):
        conn, _port = self.make()
        sub = conn.subscribe_events()
        capacity = EVENT_QUEUE_CAPACITY
        for _ in range(capacity + 5):
            sub._deliver(PatternDoneEvent(loops=1))
        assert sub._events.qsize() == capacity
        for _ in range(capacity):
            sub.get_nowait()
        # Room again: the notice comes ahead of the next push.
        sub._deliver(PatternDoneEvent(loops=2))
        assert sub.get_nowait() == OverflowLoss(pushes=5, events=0)
        assert sub.get_nowait() == PatternDoneEvent(loops=2)

    def test_dropped_blocks_are_counted_in_events(self):
        conn, _port = self.make()
        sub = conn.subscribe_events()
        block = EventBlock(
            seq=0,
            stall=False,
            end=False,
            lost=0,
            kind=TimeKind.LOCAL,
            events=[InputEvent(1, 1), InputEvent(2, 0)],
        )
        for _ in range(EVENT_QUEUE_CAPACITY):
            sub._deliver(PatternDoneEvent(loops=1))
        sub._deliver(block)
        sub._deliver(block)
        assert (sub._dropped_pushes, sub._dropped_events) == (2, 4)
        sub.get_nowait()  # one slot: the notice takes it, the push itself finds none
        sub._deliver(PatternDoneEvent(loops=3))
        assert (sub._dropped_pushes, sub._dropped_events) == (1, 0)
        queued = [sub.get_nowait() for _ in range(EVENT_QUEUE_CAPACITY)]
        assert queued[-1] == OverflowLoss(pushes=2, events=4)

    def test_a_full_subscriber_does_not_stall_the_reader(self):
        conn, port = self.make()
        sub = conn.subscribe_events()
        # More pushes than the queue holds, then a command: its response must
        # still arrive (the reader thread never blocks on a subscriber).
        done = event_line("PATTERN_DONE")
        for _ in range(EVENT_QUEUE_CAPACITY + 10):
            port.feed(done)
        port.on_command = lambda line: port.feed("OK pong=7")
        assert conn.ping(7) == 7
        assert sub._events.qsize() <= EVENT_QUEUE_CAPACITY

    def test_close_connection_detaches_subscribers_without_commands(self):
        conn, port = self.make()
        sub = conn.subscribe_events()
        conn.close()
        assert port.written == ["version", "subscribe on"]
        sub.close()  # no-op on a dead connection, must not raise
        assert port.written == ["version", "subscribe on"]


def test_unknown_event_is_logged_and_never_delivered(caplog):
    port = ReplayPort(None)
    conn = Connection.from_port(port)
    port.on_command = lambda line: port.feed("OK")
    sub = conn.subscribe_events()
    with caplog.at_level("ERROR", logger="tcapi"):
        port.feed("! FROBNICATE x=1", event_line("TS"))
        got = sub.get(timeout=1)
    assert isinstance(got, EventBlock)
    assert any("FROBNICATE" in r.message for r in caplog.records)
    with pytest.raises(queue.Empty):
        sub.get(timeout=0.1)


def test_disconnect_surfaces_as_disconnected_error():
    port = ReplayPort(None)
    conn = Connection.from_port(port)
    port.closed = True
    with pytest.raises(DisconnectedError):
        conn.read()
