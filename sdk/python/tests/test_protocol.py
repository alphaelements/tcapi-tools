"""Unit tests for the v2 command builders and strict response parsers.

Every parser is checked with a happy path, boundary values and malformed
input. The positive vectors are golden lines (``test_golden.py`` replays the
whole corpus); the negative vectors are hand-written malformed input, which
is the one place a hand-written device line is allowed (R-C4).
"""

import base64
import json
from pathlib import Path

import pytest

import tcapi
from tcapi import protocol
from tcapi.connection import Connection
from tcapi.errors import (
    ArbLostError,
    BadMapError,
    BadParamError,
    BusStuckError,
    BusTimeoutError,
    BusyError,
    ErrorDetail,
    FlashError,
    InvalidArgumentError,
    LineTooLongError,
    NakAt,
    NakError,
    NoResourceError,
    NotArmedError,
    NotRunningError,
    OldWireError,
    OutOfRangeError,
    OwnedByFnError,
    ParseError,
    StuckLines,
    SyncStartPastError,
    SyncStateError,
    TooLongError,
    UnknownCmdError,
    UnknownDeviceError,
)
from tcapi.instance import map_stage_lines
from tcapi.types import (
    EventBlock,
    Feature,
    PatternDoneEvent,
    PatternMode,
    PatternStep,
    PatternTimeoutEvent,
    PinMap,
    StartDropReason,
    SyncServo,
    SyncStart,
    TimeKind,
    UnknownEvent,
)

_UNKNOWN_EVENT_CASES = json.loads(
    (
        Path(__file__).resolve().parents[2] / "conformance" / "unknown-events.json"
    ).read_text(encoding="utf-8")
)["cases"]

# --- parse_response ---


class TestParseResponse:
    def test_ok_bare(self):
        r = protocol.parse_response("OK\r\n")
        assert (r.kind, r.data) == ("ok", "")

    def test_ok_data(self):
        r = protocol.parse_response("OK fw=0.1.3 proto=2")
        assert (r.kind, r.data) == ("ok", "fw=0.1.3 proto=2")

    def test_err(self):
        r = protocol.parse_response("ERR BAD_MAP")
        assert (r.kind, r.data) == ("err", "BAD_MAP")

    def test_push(self):
        r = protocol.parse_response("! PATTERN_DONE loops=99")
        assert (r.kind, r.data) == ("push", "PATTERN_DONE loops=99")

    @pytest.mark.parametrize("line", ["garbage", "OKAY nope", "", "  OK", "ok"])
    def test_garbage_rejected(self, line):
        with pytest.raises(ParseError):
            protocol.parse_response(line)

    def test_ok_data_maps_err_codes(self):
        with pytest.raises(BusyError):
            protocol.parse_response("ERR BUSY").ok_data()
        with pytest.raises(UnknownDeviceError):
            protocol.parse_response("ERR WHAT").ok_data()

    def test_ok_data_rejects_push_in_response_position(self):
        with pytest.raises(ParseError):
            protocol.parse_response("! PATTERN_DONE loops=1").ok_data()


class TestErrorMapping:
    @pytest.mark.parametrize(
        "code,cls",
        [
            ("BAD_PARAM", BadParamError),
            ("BAD_MAP", BadMapError),
            ("BAD_MAP syntax", BadMapError),
            ("SYNC_START_PAST", SyncStartPastError),
            ("OUT_OF_RANGE", OutOfRangeError),
            ("TIMEOUT", BusTimeoutError),
            ("ARB_LOST", ArbLostError),
            ("BUSY", BusyError),
            ("FLASH", FlashError),
            ("TOO_LONG", TooLongError),
            ("NOT_ARMED", NotArmedError),
            ("SYNC_STATE", SyncStateError),
            ("NO_RESOURCE", NoResourceError),
            ("NOT_RUNNING", NotRunningError),
            ("UNKNOWN_CMD", UnknownCmdError),
            ("LINE_TOO_LONG", LineTooLongError),
        ],
    )
    def test_each_text_error_has_its_own_class(self, code, cls):
        err = protocol.parse_response(f"ERR {code}").data
        assert type(protocol.from_error_code(err)) is cls
        assert protocol.from_error_code(err).code == code.split()[0].replace(
            "TIMEOUT", "BUS_TIMEOUT"
        )

    def test_bad_map_keeps_its_reason_word(self):
        err = protocol.from_error_code("BAD_MAP duplicate")
        assert isinstance(err, BadMapError) and err.word == "duplicate"
        assert "duplicate" in err.message
        assert protocol.from_error_code("BAD_MAP").word is None
        # `count=N` is a continuation count, not a reason word.
        assert protocol.from_error_code("BAD_MAP count=2").word is None

    def test_data_errors_carry_their_data(self):
        err = protocol.from_error_code("OWNED_BY_FN owner=fn.pwm0")
        assert isinstance(err, OwnedByFnError) and err.owner == "fn.pwm0"
        for text, at in (
            ("addr", NakAt("addr")),
            ("addr_r", NakAt("addr_r")),
            ("data0", NakAt("data", 0)),
            ("data65535", NakAt("data", 65535)),
        ):
            err = protocol.from_error_code(f"NAK at={text}")
            assert isinstance(err, NakError) and err.at == at
            assert str(err.at) == text
        for text, lines in (
            ("sda", StuckLines.SDA),
            ("scl", StuckLines.SCL),
            ("sda_scl", StuckLines.SDA_SCL),
        ):
            err = protocol.from_error_code(f"BUS_STUCK lines={text}")
            assert isinstance(err, BusStuckError) and err.lines is lines

    @pytest.mark.parametrize(
        "code",
        [
            "OWNED_BY_FN",
            "OWNED_BY_FN owner=",
            "OWNED_BY_FN pin=3",
            "NAK",
            "NAK at=",
            "NAK at=data",
            "NAK at=data65536",
            "NAK at=data-1",
            "NAK at=ADDR",
            "NAK at=addr2",
            "BUS_STUCK",
            "BUS_STUCK lines=sda_scl_x",
            "BUS_STUCK lines=",
        ],
    )
    def test_a_data_error_without_its_data_is_a_parse_error(self, code):
        assert type(protocol.from_error_code(code)) is ParseError

    def test_continuation_lines_attach_to_bad_map_and_no_resource(self):
        err = protocol.from_error_lines(
            "BAD_MAP count=2", ["  pin=7 owner=fn.pwm0", "  pin=8 owner=dio"]
        )
        assert isinstance(err, BadMapError)
        assert [d.get("pin") for d in err.details] == ["7", "8"]
        assert err.details[0] == ErrorDetail((("pin", "7"), ("owner", "fn.pwm0")))
        err = protocol.from_error_lines(
            "NO_RESOURCE count=1",
            ["  fn=pwm0 resource=slice need=1 have=0 reason=none"],
        )
        assert isinstance(err, NoResourceError)
        assert err.details[0].get("have") == "0"
        assert err.details[0].get("nothing") is None

    def test_continuation_lines_of_other_errors_are_not_interpreted(self):
        err = protocol.from_error_lines("BUSY count=1", ["  not key value"])
        assert isinstance(err, BusyError)

    def test_a_continuation_token_without_equals_is_a_parse_error(self):
        err = protocol.from_error_lines("BAD_MAP count=1", ["  pin7"])
        assert type(err) is ParseError

    def test_unknown_name_is_preserved_not_defaulted(self):
        err = protocol.from_error_code("SYNC_TIMEOUT")
        assert type(err) is UnknownDeviceError
        assert "SYNC_TIMEOUT" in err.message


# --- count header ---


class TestCountField:
    def test_ok(self):
        assert protocol.parse_count_field("count=16") == 16
        assert protocol.parse_count_field("count=0") == 0

    @pytest.mark.parametrize(
        "data",
        [
            "",
            "n=1",
            "count=",
            "count=x",
            "count=-1",
            "count=1.5",
            "count=+3",
            "count=0x3",
            "count=3x",
        ],
    )
    def test_rejects(self, data):
        with pytest.raises(ParseError):
            protocol.parse_count_field(data)

    def test_ts_get_header(self):
        assert protocol.parse_ts_get_header("count=3 overflow=0") == (3, False)
        assert protocol.parse_ts_get_header("count=0 overflow=1") == (0, True)

    def test_ts_get_header_accepts_63_and_refuses_more(self):
        assert protocol.parse_ts_get_header("count=63 overflow=0") == (63, False)
        for bad in ("count=64 overflow=0", "count=500 overflow=1"):
            with pytest.raises(ParseError):
                protocol.parse_ts_get_header(bad)

    @pytest.mark.parametrize(
        "data",
        [
            "count=3",  # overflow= is part of the v2 header
            "overflow=0",
            "count=3 overflow=2",
            "count=3 overflow=0 extra=1",
            "count=3 count=3 overflow=0",
        ],
    )
    def test_ts_get_header_rejects(self, data):
        with pytest.raises(ParseError):
            protocol.parse_ts_get_header(data)


# --- version / caps / info / ping ---


class TestVersion:
    def test_ok(self):
        v = protocol.parse_version("fw=0.1.3 proto=2")
        assert (v.major, v.minor, v.patch, v.protocol_version) == (0, 1, 3, 2)

    def test_reports_other_protocol_without_judging_it(self):
        assert protocol.parse_version("fw=0.1.3 proto=1").protocol_version == 1

    @pytest.mark.parametrize(
        "data",
        [
            "",
            "fw=0.1.3",
            "proto=2",
            "fw=0.1 proto=2",
            "fw=a.b.c proto=2",
            "fw=0.1.3 proto=x",
            "fw=0.1.256 proto=2",
            "v0.1.3 proto=2",  # v1 spelling
            "fw=0.1.3 proto=2 extra=1",
        ],
    )
    def test_rejects(self, data):
        with pytest.raises(ParseError):
            protocol.parse_version(data)


class TestCaps:
    GOOD = (
        "dio=25 out=2 in=23 tick_hz=150000000 pattern_tick_hz=5000000 "
        "pattern=256 ring=16384 sync_period_min=1000 sync_period_max=1500000000 "
        "feat=0x000001ff evbuf=16384 warp_max=1500000000"
    )

    def test_ok(self):
        c = protocol.parse_caps(self.GOOD)
        assert (c.dio, c.out, c.in_) == (25, 2, 23)
        assert (c.tick_hz, c.pattern_tick_hz) == (150_000_000, 5_000_000)
        assert (c.pattern_max, c.ring) == (256, 16384)
        assert (c.sync_period_min, c.sync_period_max) == (1000, 1_500_000_000)
        assert (c.evbuf, c.warp_max) == (16384, 1_500_000_000)
        assert c.features == 0x1FF
        assert c.has_sync() and c.has_reset() and c.has(Feature.START_AT)
        assert c.feature_list() == list(Feature)

    def test_undefined_feature_bits_are_not_features(self):
        c = protocol.parse_caps(self.GOOD.replace("0x000001ff", "0x00000fff"))
        assert c.feature_list() == list(Feature)

    def test_u32_ends_of_the_new_fields(self):
        c = protocol.parse_caps(
            self.GOOD.replace("warp_max=1500000000", "warp_max=4294967295")
        )
        assert c.warp_max == 0xFFFFFFFF
        with pytest.raises(ParseError):
            protocol.parse_caps(
                self.GOOD.replace("warp_max=1500000000", "warp_max=4294967296")
            )

    def test_key_order_is_free(self):
        shuffled = " ".join(reversed(self.GOOD.split()))
        assert protocol.parse_caps(shuffled) == protocol.parse_caps(self.GOOD)

    @pytest.mark.parametrize(
        "key",
        [
            "dio",
            "pattern_tick_hz",
            "ring",
            "sync_period_min",
            "sync_period_max",
            "evbuf",
            "warp_max",
            "feat",
        ],
    )
    def test_every_key_is_required(self, key):
        without = " ".join(t for t in self.GOOD.split() if not t.startswith(f"{key}="))
        with pytest.raises(ParseError):
            protocol.parse_caps(without)

    @pytest.mark.parametrize(
        "data",
        [
            # Phase 9.6 reported ts_res_ns / tick_ns; v1 ts_res=40ns. Both have
            # no tick_hz: the old wire (HOST-013).
            "",
            "dio=25 out=2 in=23 ts_res_ns=40 tick_ns=200 pattern=256 ring=256 feat=0x3",
            "dio=23 out=12 in=11 ts_res=40ns pattern=256 ring=256 feat=0x1",
            GOOD.replace("tick_hz=150000000 ", ""),
        ],
    )
    def test_a_caps_without_tick_hz_is_the_old_wire(self, data):
        with pytest.raises(OldWireError, match="tick_hz"):
            protocol.parse_caps(data)

    @pytest.mark.parametrize(
        "data",
        [
            GOOD + " extra=1",
            GOOD + " ts_res_ns=40",
            GOOD + " tick_ns=200",
            GOOD.replace("tick_hz=", "ts_res=40ns tick_hz="),
            GOOD.replace("feat=0x000001ff", "feat=zz"),
            GOOD.replace("out=2", "out=-2"),
            GOOD.replace("out=2", "out=2 out=3"),
            GOOD.replace("dio=25", "dio=256"),  # exceeds u8
            GOOD.replace("pattern=256", "pattern=65536"),  # exceeds u16
            GOOD.replace("ring=16384", "ring=4294967296"),  # exceeds u32
        ],
    )
    def test_rejects(self, data):
        with pytest.raises(ParseError):
            protocol.parse_caps(data)


class TestInfoAndPing:
    def test_info_assigned_and_unassigned(self):
        assert protocol.parse_info("uid=0123456789ABCDEF devnum=42") == (
            "0123456789ABCDEF",
            42,
        )
        assert protocol.parse_info("uid=0000000000000000 devnum=255") == (
            "0000000000000000",
            None,
        )
        assert protocol.parse_info("uid=0000000000000000 devnum=0")[1] == 0

    @pytest.mark.parametrize(
        "data",
        [
            "",
            "uid=0000000000000000",
            "devnum=1",
            "uid=00 devnum=1",
            "uid=000000000000000g devnum=1",
            "uid=0000000000000000 devnum=256",
            "uid=0000000000000000 devnum=x",
        ],
    )
    def test_info_rejects(self, data):
        with pytest.raises(ParseError):
            protocol.parse_info(data)

    def test_pong(self):
        assert protocol.parse_pong("pong=12345") == 12345
        assert protocol.parse_pong("pong=4294967295") == 0xFFFFFFFF

    @pytest.mark.parametrize("data", ["", "pong=", "pong=4294967296", "pong=-1", "x=1"])
    def test_pong_rejects(self, data):
        with pytest.raises(ParseError):
            protocol.parse_pong(data)

    def test_ping_command(self):
        assert protocol.ping_command(5) == "ping 5"
        assert protocol.ping_command(0xFFFFFFFF) == "ping 4294967295"
        for bad in (-1, 0x100000000):
            with pytest.raises(InvalidArgumentError):
                protocol.ping_command(bad)

    def test_devnum_command(self):
        assert protocol.devnum_command(0) == "devnum 0"
        assert protocol.devnum_command(255) == "devnum 255"
        for bad in (-1, 256):
            with pytest.raises(InvalidArgumentError):
                protocol.devnum_command(bad)


# --- map ---


class TestMap:
    GOOD = (
        "v=3 fn_count=2 flags=0x00 dir=0x00000003 pu=0x00000000 pd=0x0c7ffffc "
        "def=0x00000000 opol=0x00000000 ipol=0x00000000 edge=0x0c7ffffc"
    )

    def test_parse(self):
        view = protocol.parse_map(self.GOOD)
        assert view.fn_count == 2
        assert view.pins.direction == 3
        assert view.pins.pull_down == 0x0C7FFFFC

    def test_decimal_values_accepted(self):
        data = self.GOOD.replace("dir=0x00000003", "dir=3")
        assert protocol.parse_map(data).pins.direction == 3

    @pytest.mark.parametrize(
        "data",
        [
            GOOD.replace("v=3", "v=2"),  # the v2 version with the v3 shape
            # v2 had no fn_count.
            GOOD.replace("fn_count=2 ", "").replace("v=3", "v=2"),
        ],
    )
    def test_a_map_get_of_v2_is_the_old_wire(self, data):
        with pytest.raises(OldWireError, match="v=2"):
            protocol.parse_map(data)

    def test_fn_count_boundaries(self):
        assert (
            protocol.parse_map(
                self.GOOD.replace("fn_count=2", "fn_count=65535")
            ).fn_count
            == 65535
        )
        for bad in ("fn_count=65536", "fn_count=-1", "fn_count=", "fn_count=x"):
            with pytest.raises(ParseError):
                protocol.parse_map(self.GOOD.replace("fn_count=2", bad))

    @pytest.mark.parametrize(
        "data",
        [
            "",
            GOOD.replace("v=3 ", ""),
            GOOD.replace("v=3", "v=1"),
            GOOD.replace("v=3", "v=4"),
            GOOD.replace("fn_count=2 ", ""),
            GOOD + " extra=1",
            GOOD.replace(" edge=0x0c7ffffc", ""),
            GOOD.replace("flags=0x00", "flags=0x100"),  # does not fit u8
            GOOD.replace("dir=0x00000003", "dir=0x100000000"),  # does not fit u32
            GOOD.replace("dir=0x00000003", "dir=0xzz"),
            GOOD.replace("dir=0x00000003", "dir=0x"),
            GOOD.replace("dir=0x00000003", "dir=-1"),
            GOOD.replace("dir=0x00000003", "dir="),
            GOOD.replace("pu=0x00000000", "pu=0x00000000 pu=0x00000000"),
            # R-M1 violated by the device report: dir bit 23
            GOOD.replace("dir=0x00000003", "dir=0x00800000"),
            "v=3 chN: OUT",
            "OK v=3",
            "v=3 fn_count=0 flags=0x00",
        ],
    )
    def test_rejects(self, data):
        with pytest.raises(ParseError):
            protocol.parse_map(data)

    def test_stage_commands_state_every_pin_and_stay_within_the_line_limit(self):
        lines = PinMap.default().to_stage_commands()
        n = len(lines) - 1
        assert lines[0] == f"map stage count={n}"
        assert lines[1].startswith(f"map stage row=0 of={n} data=version=3;[pins];GP0=")
        assert all(len(line) <= protocol.MAX_LINE_BYTES for line in lines)
        joined = ";".join(line.split(" data=", 1)[1] for line in lines[1:])
        items = joined.split(";")
        assert items[:2] == ["version=3", "[pins]"]
        assert [i.split("=")[0] for i in items[2:]] == [
            f"GP{gp}" for gp in [*range(23), 26, 27]
        ]
        # No item straddles a row.
        for line in lines[1:]:
            assert not line.endswith(";")
            assert line.split(" data=", 1)[1].count("=") >= 1

    def test_stage_commands_encode_each_attribute(self):
        pin_map = PinMap(
            flags=0,
            direction=0b0111,
            pull_up=0b0001_0000,
            pull_down=0b0010_0000,
            out_default=0b0001,
            out_polarity=0b0100,
            in_polarity=0b0100_0000,
            edge=0b0001_0000 | 0b0100_0000,
        )
        data = ";".join(
            line.split(" data=", 1)[1] for line in pin_map.to_stage_commands()[1:]
        )
        items = dict(i.split("=", 1) for i in data.split(";")[2:])
        assert items["GP0"] == "dir=out,def=true,invert=false"
        assert items["GP1"] == "dir=out,def=false,invert=false"
        assert items["GP2"] == "dir=out,def=false,invert=true"
        assert items["GP3"] == "dir=in,pull=none,invert=false,edge=false"
        assert items["GP4"] == "dir=in,pull=up,invert=false,edge=true"
        assert items["GP5"] == "dir=in,pull=down,invert=false,edge=false"
        assert items["GP6"] == "dir=in,pull=none,invert=true,edge=true"

    def test_stage_commands_validate_first(self):
        with pytest.raises(InvalidArgumentError):
            PinMap(0, 0x00800000, 0, 0, 0, 0, 0, 0).to_stage_commands()

    def test_map_set_is_gone(self):
        assert not hasattr(protocol, "map_set_command")
        assert not hasattr(PinMap, "to_set_args")
        assert not hasattr(Connection, "map_set")

    def test_draft_of_a_map_stages_to_the_rows_of_its_stage_commands(self):
        draft = PinMap.default().to_draft()
        assert draft.startswith("version=3;[pins];GP0=")
        assert "[fn." not in draft
        assert map_stage_lines(draft) == PinMap.default().to_stage_commands()

    def test_draft_validates_first(self):
        with pytest.raises(InvalidArgumentError):
            PinMap(0, 0x00800000, 0, 0, 0, 0, 0, 0).to_draft()


# --- read / write / state ---


class TestIo:
    def test_read(self):
        assert protocol.parse_read("in=0x000000f0") == 0xF0
        assert protocol.parse_read("in=5") == 5

    @pytest.mark.parametrize(
        "data", ["", "0x000000f0", "in=", "in=0xg", "out=1", "in=1 out=2"]
    )
    def test_read_rejects(self, data):
        with pytest.raises(ParseError):
            protocol.parse_read(data)

    def test_state(self):
        s = protocol.parse_state("in=0x00000030 out=0x00000005")
        assert (s.inputs, s.outputs) == (0x30, 5)

    @pytest.mark.parametrize(
        "data",
        [
            "",
            "in=0x1",
            "out=0x1",
            "in=0x1 out=0x1 flags=0x00",  # v1 key
            "in=0x1 out=0x100000000",
        ],
    )
    def test_state_rejects(self, data):
        with pytest.raises(ParseError):
            protocol.parse_state(data)

    def test_write_command(self):
        assert protocol.write_command(0x2, 0x3) == "write 0x2 0x3"
        assert protocol.write_command(0, 0x0C7FFFFF) == "write 0x0 0xc7fffff"

    @pytest.mark.parametrize(
        "values,mask", [(0x00800000, 1), (1, 0x10000000), (-1, 1), (1, 1 << 32)]
    )
    def test_write_command_rejects_non_dio_bits(self, values, mask):
        with pytest.raises(InvalidArgumentError):
            protocol.write_command(values, mask)


# --- pattern ---


class TestPattern:
    def test_add_single_line(self):
        lines = protocol.pattern_add_commands([PatternStep(1, 5), PatternStep(0, 10)])
        assert lines == ["pattern add 0x1:5 0x0:10"]

    def test_add_splits_at_the_256_byte_line_limit(self):
        steps = [PatternStep(0, 1)] * 256
        lines = protocol.pattern_add_commands(steps)
        assert all(len(line) <= protocol.MAX_LINE_BYTES for line in lines)
        assert sum(line.count(":") for line in lines) == 256
        # Greedy packing: only the last line may be shorter than needed.
        for line in lines[:-1]:
            assert len(line) + len(" 0x0:1") > protocol.MAX_LINE_BYTES
        assert lines[0].startswith("pattern add ")

    def test_add_line_of_exactly_256_bytes_is_kept_whole(self):
        # "pattern add" (11) + 35 x " 0x0:1" (6) + 5 x " 0x0:10" (7) = 256
        steps = [PatternStep(0, 1)] * 35 + [PatternStep(0, 10)] * 5
        lines = protocol.pattern_add_commands(steps)
        assert len(lines) == 1 and len(lines[0]) == 256

    def test_add_rejects_empty_and_bad_step_before_producing_anything(self):
        with pytest.raises(InvalidArgumentError):
            protocol.pattern_add_commands([])
        with pytest.raises(InvalidArgumentError):
            protocol.pattern_add_commands([PatternStep(0, 1), PatternStep(0, 0)])

    def test_total(self):
        assert protocol.parse_pattern_total("total=256") == 256

    @pytest.mark.parametrize(
        "data", ["", "total=", "total=65536", "accepted=2", "total=1 x=1"]
    )
    def test_total_rejects(self, data):
        with pytest.raises(ParseError):
            protocol.parse_pattern_total(data)

    def test_run_command(self):
        assert protocol.pattern_run_command(PatternMode.ONCE, 1) == "pattern run once"
        assert protocol.pattern_run_command(PatternMode.ONCE, 7) == "pattern run once"
        assert protocol.pattern_run_command(PatternMode.LOOP, 3) == "pattern run loop 3"
        assert (
            protocol.pattern_run_command(PatternMode.LOOP, 65535)
            == "pattern run loop 65535"
        )

    @pytest.mark.parametrize("repeat", [0, -1, 65536])
    def test_run_loop_repeat_range(self, repeat):
        with pytest.raises(InvalidArgumentError):
            protocol.pattern_run_command(PatternMode.LOOP, repeat)

    def test_status(self):
        s = protocol.parse_ts_status("armed=1 pending=256 overflow=1 maxused=300")
        assert (s.armed, s.pending, s.overflow, s.maxused) == (True, 256, True, 300)
        s = protocol.parse_ts_status("armed=0 pending=0 overflow=0 maxused=0")
        assert (s.armed, s.maxused) == (False, 0)
        s = protocol.parse_ts_status("armed=1 pending=16384 overflow=0 maxused=16384")
        assert s.maxused == 16384

    @pytest.mark.parametrize(
        "data",
        [
            "",
            "armed=2 pending=0 overflow=0 maxused=0",
            "armed=1 pending=0 overflow=0",  # the old form: no maxused
            "armed=1 pending=0",
            "armed=1 pending=x overflow=0 maxused=0",
            "armed=1 pending=0 overflow=0 maxused=-1",
            "armed=1 pending=0 overflow=0 maxused=x",
            "armed=1 pending=0 overflow=0 maxused=4294967296",
            "armed=1 pending=0 overflow=0 maxused=0 extra=1",
        ],
    )
    def test_status_rejects(self, data):
        with pytest.raises(ParseError):
            protocol.parse_ts_status(data)

    def test_event_line(self):
        ev = protocol.parse_ts_event_line("  in=0x00000005 t=1000000 k=1")
        assert (ev.inputs, ev.ticks, ev.kind) == (5, 1_000_000, TimeKind.GLOBAL)

    def test_event_line_kinds_and_64_bit_time(self):
        for k, kind in (
            (0, TimeKind.LOCAL),
            (1, TimeKind.GLOBAL),
            (2, TimeKind.HOLDOVER),
        ):
            ev = protocol.parse_ts_event_line(f"in=0x1 t=0 k={k}")
            assert ev.kind is kind and int(kind) == k
        ev = protocol.parse_ts_event_line("in=0x1 t=18446744073709551615 k=0")
        assert ev.ticks == 2**64 - 1

    @pytest.mark.parametrize(
        "line",
        [
            "",
            "  in=0x05 t=1000",  # no k
            "  t=1000 k=1",
            "  in=0x05 k=1",
            "  in=0x05 t=1000 k=3",
            "  in=0x05 t=1000 k=-1",
            "  in=0x05 t=-1 k=0",
            "  in=0x05 t=18446744073709551616 k=0",
            "  in=0x05 t=1 k=0 extra=1",
            "  in=0x05 t=1 k=0 k=1",
            "  0x00000005 t=1000 k=1",  # pre-v2 bare input word
            "  in=0x00000005 c=1000 p=7 s=1",  # Phase 9.6: c= p= s=
        ],
    )
    def test_event_line_rejects(self, line):
        with pytest.raises(ParseError):
            protocol.parse_ts_event_line(line)


# --- sync ---


class TestSync:
    SYNC = (
        "state=locked gen=3 freq_ppm=+100.0101 residual_tick=-2 holdover_ms=0 "
        "period_tick=150000 seen_tick=149985 start=idle"
    )

    def test_master_and_period_commands(self):
        assert protocol.sync_master_command() == "sync master"
        assert protocol.sync_master_command(150_000) == "sync master 150000"
        assert protocol.sync_period_command() == "sync period"
        assert protocol.sync_period_command(2**32 - 1) == "sync period 4294967295"
        for bad in (-1, 2**32):
            with pytest.raises(InvalidArgumentError):
                protocol.sync_master_command(bad)
            with pytest.raises(InvalidArgumentError):
                protocol.sync_period_command(bad)
        assert protocol.parse_sync_period("period_tick=150000") == 150_000

    @pytest.mark.parametrize(
        "data",
        ["", "period_tick=", "period_tick=-1", "period=1", "period_tick=4294967296"],
    )
    def test_sync_period_rejects(self, data):
        with pytest.raises(ParseError):
            protocol.parse_sync_period(data)

    def test_start_at_command_forms(self):
        once, loop = PatternMode.ONCE, PatternMode.LOOP
        assert (
            protocol.sync_start_at_command(9_000_000, once) == "sync start_at 9000000"
        )
        # The repeat of `once` is not sent.
        assert protocol.sync_start_at_command(1, once, 7) == "sync start_at 1"
        assert (
            protocol.sync_start_at_command(2**64 - 1, loop, 2)
            == "sync start_at 18446744073709551615 loop 2"
        )
        assert (
            protocol.sync_start_at_command(9, loop, 65535)
            == "sync start_at 9 loop 65535"
        )
        for bad in (
            lambda: protocol.sync_start_at_command(9, loop, 0),
            lambda: protocol.sync_start_at_command(9, loop, 65536),
            lambda: protocol.sync_start_at_command(-1, once),
            lambda: protocol.sync_start_at_command(2**64, once),
        ):
            with pytest.raises(InvalidArgumentError):
                bad()

    def test_status_every_field(self):
        st = protocol.parse_sync_status(self.SYNC)
        assert st.state is SyncServo.LOCKED
        assert st.generation == 3
        assert abs(st.freq_ppm - 100.0101) < 1e-9
        assert st.residual_tick == -2
        assert st.holdover_ms == 0
        assert (st.period_tick, st.seen_tick) == (150_000, 149_985)
        assert st.start is SyncStart.IDLE and st.start_reason is None

    def test_status_states_and_starts(self):
        for name, state in (
            ("unsynced", SyncServo.UNSYNCED),
            ("acquiring", SyncServo.ACQUIRING),
            ("locked", SyncServo.LOCKED),
            ("holdover", SyncServo.HOLDOVER),
        ):
            assert (
                protocol.parse_sync_status(self.SYNC.replace("locked", name)).state
                is state
            )
        for name, start in (
            ("idle", SyncStart.IDLE),
            ("scheduled", SyncStart.SCHEDULED),
            ("armed", SyncStart.ARMED),
            ("started", SyncStart.STARTED),
        ):
            st = protocol.parse_sync_status(
                self.SYNC.replace("start=idle", f"start={name}")
            )
            assert st.start is start and st.start_reason is None

    def test_a_dropped_start_names_its_reason(self):
        for reason in StartDropReason:
            line = self.SYNC.replace(
                "start=idle", f"start=dropped start_reason={reason.value}"
            )
            st = protocol.parse_sync_status(line)
            assert st.start is SyncStart.DROPPED and st.start_reason is reason

    @pytest.mark.parametrize(
        "bad",
        [
            # A dropped start without a reason, a reason without a drop, an
            # unknown reason and an unknown start.
            SYNC.replace("start=idle", "start=dropped"),
            SYNC.replace("start=idle", "start=started start_reason=past"),
            SYNC.replace("start=idle", "start=dropped start_reason=cosmic"),
            SYNC.replace("start=idle", "start=maybe"),
            SYNC.replace("locked", "Locked"),
            SYNC.replace("state=locked ", ""),
            SYNC + " extra=1",
            SYNC.replace("gen=3", "gen=256"),
            SYNC.replace("freq_ppm=+100.0101", "freq_ppm=100"),
            SYNC.replace("freq_ppm=+100.0101", "freq_ppm=+.5"),
            SYNC.replace("freq_ppm=+100.0101", "freq_ppm=1e3"),
            SYNC.replace("residual_tick=-2", "residual_tick=2147483648"),
            SYNC.replace("residual_tick=-2", "residual_tick=-2147483649"),
            SYNC.replace("residual_tick=-2", "residual_tick=x"),
            SYNC.replace("holdover_ms=0", "holdover_ms=-1"),
            SYNC.replace("period_tick=150000", "period_tick=4294967296"),
            # The v2 `sync count` reply is the old wire.
            "clocks=1000000",
        ],
    )
    def test_status_rejects(self, bad):
        with pytest.raises(ParseError):
            protocol.parse_sync_status(bad)

    def test_status_number_forms(self):
        st = protocol.parse_sync_status(
            self.SYNC.replace("freq_ppm=+100.0101", "freq_ppm=-99.9899").replace(
                "residual_tick=-2", "residual_tick=+0"
            )
        )
        assert abs(st.freq_ppm + 99.9899) < 1e-9 and st.residual_tick == 0
        assert (
            abs(
                protocol.parse_sync_status(
                    self.SYNC.replace("+100.0101", "0.4658")
                ).freq_ppm
                - 0.4658
            )
            < 1e-9
        )
        st = protocol.parse_sync_status(
            self.SYNC.replace("residual_tick=-2", "residual_tick=-2147483648")
        )
        assert st.residual_tick == -(2**31)

    def test_sync_count_is_gone(self):
        assert not hasattr(protocol, "parse_sync_count")


# --- push events ---


class TestPushEvents:
    def test_ts_block(self):
        # xfer-events.txt one_event_rise: time0=1000, dt=500, pin 0 rises.
        ev = protocol.parse_push_event("TS EAEAAQAA6AcAAPQDAQ==")
        assert isinstance(ev, EventBlock)
        assert (ev.seq, ev.kind) == (1, TimeKind.LOCAL)
        assert [(e.ticks, e.inputs) for e in ev.events] == [(1500, 1)]

    def test_input_events_of_the_old_wire_are_unknown(self):
        assert protocol.parse_push_event("INPUT in=0x00000001 t=5") == UnknownEvent(
            raw="INPUT in=0x00000001 t=5"
        )

    def test_a_ts_block_of_another_version_is_unknown_not_an_error(self):
        # Versions 1 (input events) and 2 (shift samples) are read; any other
        # version is valid traffic of a newer device this SDK does not know.
        text = base64.b64encode(bytes([0x30, 0, 0, 0, 0, 0, 0, 0, 0])).decode()
        assert protocol.parse_push_event(f"TS {text}") == UnknownEvent(raw=f"TS {text}")

    def test_pattern_done_and_timeout(self):
        assert protocol.parse_push_event("PATTERN_DONE loops=3") == PatternDoneEvent(
            loops=3
        )
        assert protocol.parse_push_event(
            "PATTERN_TIMEOUT loops=0"
        ) == PatternTimeoutEvent(loops=0)

    @pytest.mark.parametrize(
        "payload",
        [
            "TS",
            "TS ",
            "TS garbage!",
            "TS EAEAAQAA6AcAAPQD",  # cut inside the event
            "TS EAEAAQAA6AcAAPQDAQ",  # padding missing
            "PATTERN_DONE",
            "PATTERN_DONE loops=x",
            "PATTERN_DONE loops=65536",
            "PATTERN_TIMEOUT",
        ],
    )
    def test_malformed_known_event_is_an_error(self, payload):
        with pytest.raises(ParseError):
            protocol.parse_push_event(payload)

    def test_unknown_event_name_is_a_value_not_an_error(self):
        # Like Rust (PushEvent::Unknown), TypeScript and C# (UnknownEvent): the
        # pure parser keeps the text; the transport logs and discards it.
        assert protocol.parse_push_event(
            "SYNC_DONE status=ready devnum=1 ts=42"
        ) == UnknownEvent(raw="SYNC_DONE status=ready devnum=1 ts=42")
        assert protocol.parse_push_event("") == UnknownEvent(raw="")

    def test_unknown_event_error_is_gone(self):
        assert not hasattr(protocol, "UnknownEventError")
        assert not hasattr(tcapi, "UnknownEventError")

    # The table every SDK is tested against: sdk/conformance/unknown-events.json.
    @pytest.mark.parametrize(
        "case", _UNKNOWN_EVENT_CASES, ids=[c["name"] for c in _UNKNOWN_EVENT_CASES]
    )
    def test_unknown_events_match_the_cross_language_table(self, case):
        assert protocol.parse_push_event(case["payload"]) == UnknownEvent(
            raw=case["raw"]
        )


def test_removed_v1_helpers_are_gone():
    for name in (
        "map_to_hex",
        "map_v2_to_hex",
        "pattern_to_hex",
        "parse_accepted",
        "parse_map_version",
        "parse_map_v2_channels",
        "parse_count_overflow_field",
        "parse_ts_event_line_v1",
    ):
        assert not hasattr(protocol, name)
