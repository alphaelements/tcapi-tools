"""``! TS`` block decoding and the host-side loss monitor
(docs/30-usb-protocol.md sections 14.2 and 14.5). The positive vectors are
the codec vectors of ``protocol/golden/xfer-events.txt`` and ``stream.txt``;
the negative ones are hand-built malformed blocks (R-C4: the one place a
hand-written device line is allowed)."""

import pytest

from tcapi.errors import ParseError
from tcapi.stream import (
    MAX_BLOCK_BYTES,
    StreamMonitor,
    base64_decode,
    decode_block,
    decode_ts_payload,
)
from tcapi.types import (
    CorruptLoss,
    EventBlock,
    InputEvent,
    SeqGapLoss,
    TimeKind,
)

from .golden import GOLDEN_DIR, parse_file


def block(text: str) -> EventBlock:
    decoded = decode_ts_payload(text)
    assert decoded is not None
    return decoded


def mk(seq: int, end: bool = False) -> EventBlock:
    return EventBlock(
        seq=seq, stall=False, end=end, lost=0, kind=TimeKind.LOCAL, events=[]
    )


class TestBase64:
    def test_known_vectors(self):
        assert base64_decode("") == b""
        assert base64_decode("Zg==") == b"f"
        assert base64_decode("Zm8=") == b"fo"
        assert base64_decode("Zm9v") == b"foo"
        assert base64_decode("Zm9vYmFy") == b"foobar"
        assert base64_decode("+/8=") == bytes([0xFB, 0xFF])

    @pytest.mark.parametrize(
        "bad",
        [
            "Zg=",  # length
            "Zg",  # missing padding
            "Zg=A",  # padding in the middle of a group
            "Z===",  # too much padding
            "Zh==",  # non-zero trailing bits
            "Zm9=",  # non-zero trailing bits
            "Zm9v ",  # whitespace
            "Zm9*",  # not in the alphabet
            "Zg==Zg==",  # padding before the end
            "-_8=",  # URL-safe alphabet
        ],
    )
    def test_malformed_text_is_refused(self, bad):
        with pytest.raises(ParseError):
            base64_decode(bad)


class TestDecode:
    def test_empty_block(self):
        assert block("EAAAAAAAAAAA") == EventBlock(
            seq=0, stall=False, end=False, lost=0, kind=TimeKind.LOCAL, events=[]
        )

    def test_one_event_gets_time_and_pins(self):
        # xfer-events.txt one_event_rise: time0=1000, dt=500, pin 0 rises.
        b = block("EAEAAQAA6AcAAPQDAQ==")
        assert b.seq == 1
        assert b.events == [InputEvent(ticks=1500, inputs=1)]

    def test_snapshot_loss_and_time_kind(self):
        # multi_pin_same_time: time_kind0=1, snapshot 0x3.
        b = block("EAMAAQAAAAEACoAD")
        assert b.kind is TimeKind.GLOBAL
        assert b.events == [InputEvent(ticks=10, inputs=3)]
        # loss_then_event: lost=5.
        b = block("EAQAAQAFwMQHAQABAQ==")
        assert (b.lost, b.stall, b.end) == (5, False, False)
        assert b.events[0].ticks == 123_457

    def test_stall_and_end_flags(self):
        assert block("EQEAAQAA7gUAAe4FAA==").stall
        end = block("EgAAAAAAAAAA")
        assert end.end and not end.stall and end.events == []

    def test_a_block_of_another_version_is_not_read(self):
        # Version 2 (function-instance samples): left to the instance API.
        assert decode_block(bytes([0x20, 0, 0, 0, 0, 0, 0, 0, 0])) is None

    def test_truncated_and_oversized_blocks_are_refused(self):
        full = base64_decode("EAEAAQAA6AcAAPQDAQ==")
        for cut in range(len(full)):
            with pytest.raises(ParseError):
                decode_block(full[:cut])
        with pytest.raises(ParseError):
            decode_block(full + b"\x00")
        with pytest.raises(ParseError):
            decode_block(bytes([0x10]) * (MAX_BLOCK_BYTES + 1))
        # The longest legal length is not refused for its length.
        assert decode_block(bytes([0x10, 0, 0, 0, 0, 0, 0, 0, 0])) is not None

    @pytest.mark.parametrize(
        "data",
        [
            bytes([0x14, 0, 0, 0, 0, 0, 0, 0, 0]),  # flags bit 2
            bytes([0x10, 0, 0, 0, 0, 0, 0, 3, 0]),  # time_kind0 = 3
            *(
                bytes([0x10, 0, 0, 1, 0, 0, 0, 0, 0, 0, change])
                for change in (0x40, 0x7F, 0x81, 0xFF)
            ),
        ],
    )
    def test_reserved_codes_are_refused(self, data):
        with pytest.raises(ParseError):
            decode_block(data)

    def test_a_count_the_block_cannot_hold_is_refused(self):
        with pytest.raises(ParseError):
            decode_block(bytes([0x10, 0, 0, 0xFF, 0xFF, 0, 0, 0, 0]))

    def test_leb_limits_are_enforced(self):
        head = bytes([0x10, 0, 0, 0, 0, 0])
        # time0 of 11 continuation bytes, and 10 bytes that overflow u64.
        with pytest.raises(ParseError):
            decode_block(head + bytes([0x80] * 10) + bytes([0, 0, 0]))
        with pytest.raises(ParseError):
            decode_block(head + bytes([0xFF] * 9) + bytes([0x02, 0, 0]))
        # The largest legal time0 (2^64 - 1) is accepted.
        ok = decode_block(head + bytes([0xFF] * 9) + bytes([0x01, 0, 0]))
        assert ok is not None and ok.events == []
        # dt beyond u32.
        with pytest.raises(ParseError):
            decode_block(
                bytes([0x10, 0, 0, 1, 0, 0, 0, 0, 0])
                + bytes([0xFF, 0xFF, 0xFF, 0xFF, 0x1F, 0x01])
            )
        # A time that overflows 64 bits.
        with pytest.raises(ParseError):
            decode_block(
                bytes([0x10, 0, 0, 1, 0, 0])
                + bytes([0xFF] * 9)
                + bytes([0x01, 0, 0, 1, 1])
            )

    def test_the_time_of_the_last_event_may_reach_u64_max_and_not_beyond(self):
        def leb(n: int) -> bytes:
            out = bytearray()
            while True:
                low = n & 0x7F
                n >>= 7
                out.append(low | (0x80 if n else 0))
                if not n:
                    return bytes(out)

        u64 = 2**64 - 1

        def one_event(time0: int, dt: int) -> bytes:
            return (
                bytes([0x10, 0, 0, 1, 0, 0])
                + leb(time0)
                + bytes([0, 0])
                + leb(dt)
                + bytes([1])
            )

        b = decode_block(one_event(u64 - 5, 5))
        assert b is not None and b.events[0].ticks == u64
        with pytest.raises(ParseError):
            decode_block(one_event(u64 - 5, 6))

    def test_many_events_in_a_row(self):
        # 63 events, the size of a `ts get` page, alternating pin 0.
        data = bytes([0x10, 7, 0, 63, 0, 0, 0, 0, 0])
        for i in range(63):
            data += bytes([1, 1 if i % 2 == 0 else 0])
        b = decode_block(data)
        assert b is not None and len(b.events) == 63
        assert [b.events[0].inputs, b.events[1].inputs] == [1, 0]
        assert b.events[62].ticks == 63

    def test_every_codec_vector_of_the_golden_file_decodes_as_documented(self):
        text = (GOLDEN_DIR / "xfer-events.txt").read_text().split("\n")
        cases = 0
        decoded: list[str] = []
        bytes_hex = ""
        for line in text:
            if line.startswith("# decoded: "):
                decoded.append(line[len("# decoded: ") :])
            elif line.startswith("bytes: "):
                bytes_hex = line[len("bytes: ") :]
            elif line.startswith("line: ! TS "):
                b64 = line[len("line: ! TS ") :]
                assert base64_decode(b64).hex() == bytes_hex, line
                head = dict(t.split("=") for t in decoded[0].split())
                b = block(b64)
                flags = int(head["flags"])
                assert b.seq == int(head["seq"]), line
                assert b.lost == int(head["lost"]), line
                assert (b.stall, b.end) == (bool(flags & 1), bool(flags & 2)), line
                assert int(b.kind) == int(head["time_kind0"]), line
                t = int(head["time0"])
                want = []
                for ev in decoded[1:]:
                    toks = ev.split()
                    t += int(toks[1].removeprefix("dt="))
                    want.append((t, int(toks[2].removeprefix("pins="), 16)))
                assert [(e.ticks, e.inputs) for e in b.events] == want, line
                cases += 1
                decoded = []
        assert cases >= 8


class TestMonitor:
    def test_a_continuous_run_wraps(self):
        m = StreamMonitor()
        assert m.observe(mk(0)) is None
        assert m.observe(mk(1)) is None
        m.expected = 65535
        assert m.observe(mk(65535)) is None
        assert m.observe(mk(0)) is None

    def test_gaps_are_reported_with_the_number_of_missing_blocks(self):
        m = StreamMonitor()
        assert m.observe(mk(0)) is None
        assert m.observe(mk(3)) == SeqGapLoss(expected=1, got=3, missing=2)
        # Counting resumes after the block that revealed the gap.
        assert m.observe(mk(4)) is None
        # A gap across the wrap: expected 65530, got 2 -> 8 missing.
        m.expected = 65530
        assert m.observe(mk(2)) == SeqGapLoss(expected=65530, got=2, missing=8)
        assert m.expected == 3

    def test_a_duplicate_or_backward_seq_is_not_a_loss_and_does_not_move_the_count(
        self,
    ):
        m = StreamMonitor()
        for seq in range(5):
            assert m.observe(mk(seq)) is None
        # A repeat of the last block, and an older one.
        assert m.observe(mk(4)) is None
        assert m.expected == 5
        assert m.observe(mk(2)) is None
        assert m.expected == 5
        # The stream goes on where it was.
        assert m.observe(mk(5)) is None
        # A duplicate across the wrap.
        m.expected = 1
        assert m.observe(mk(65535)) is None
        assert m.expected == 1

    def test_a_jump_of_half_the_number_space_or_more_is_a_gap_not_a_duplicate(self):
        m = StreamMonitor()
        m.expected = 100
        # 100 - 32768 mod 65536 = 32868 behind: ahead by 32768, a gap.
        assert m.observe(mk(32868)) == SeqGapLoss(
            expected=100, got=32868, missing=32768
        )

    def test_seq_0_is_expected_after_a_restart_and_after_end(self):
        m = StreamMonitor()
        # First block of a subscription is not 0: blocks were lost.
        assert isinstance(m.observe(mk(2)), SeqGapLoss)
        assert m.observe(mk(3, end=True)) is None
        assert m.observe(mk(0)) is None
        m.restart()
        assert m.observe(mk(0)) is None

    def test_a_corrupt_block_it_can_number_keeps_the_count_in_step(self):
        m = StreamMonitor()
        # seq 0 readable (head + seq), the rest cut.
        assert isinstance(m.observe_corrupt("EAAAAA==", "x"), CorruptLoss)
        assert m.expected == 1
        # Unreadable: the next block is accepted whatever its number.
        m.observe_corrupt("!!!", "x")
        assert m.expected is None
        assert m.observe(mk(9)) is None

    def test_a_corrupt_end_block_leaves_the_next_block_expected_at_seq_0(self):
        m = StreamMonitor()
        # head 0x12 = version 1 + END, seq 7, then cut.
        assert isinstance(m.observe_corrupt("EgcAAA==", "x"), CorruptLoss)
        assert m.expected == 0
        # A corrupt block without END still counts on from its seq.
        m.observe_corrupt("EAcAAA==", "x")
        assert m.expected == 8

    def test_dropping_any_block_of_a_golden_subscription_reports_the_gap(self):
        best: list[str] = []
        for case in parse_file("stream"):
            blocks = [e.wire for e in case.events if e.wire.startswith("! TS ")]
            if len(blocks) > len(best):
                best = blocks
        assert len(best) >= 2
        decoded = [block(w[len("! TS ") :]) for w in best]
        for drop in range(len(decoded)):
            m = StreamMonitor()
            reports = [
                loss
                for i, b in enumerate(decoded)
                if i != drop and (loss := m.observe(b)) is not None
            ]
            if drop + 1 == len(decoded):
                # Dropping the last block cannot be seen from the others.
                assert reports == []
            else:
                assert reports == [
                    SeqGapLoss(
                        expected=decoded[drop].seq,
                        got=decoded[drop + 1].seq,
                        missing=1,
                    )
                ], drop
