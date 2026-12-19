"""The virtual buses: SPI, I2C and UART answers, the sequence and burst
vocabulary, the data blocks and the host-side burst receiver, the shift blocks
of the event stream and the pushed events of the instances. Mirrors the unit
tests of ``sdk/rust/src/bus.rs`` and the shift block tests of ``stream.rs``."""

from __future__ import annotations

import base64
import logging
import queue

import pytest

from tcapi.bus import (
    NO_TARGET,
    BurstLoss,
    BurstLossError,
    BurstLossKind,
    BurstReceiver,
    BusFaultKind,
    BusTarget,
    SeqEnd,
    SeqLoop,
    SeqRepeat,
    SeqSet,
    SeqWait,
    SeqWaitPin,
    SeqXfer,
    SpiBitOrder,
    SpiCfg,
    UartCfg,
    UntilAck,
    UntilData,
    burst_command,
    decode_burst_block,
    decode_burst_payload,
    i2c_cfg_command,
    i2c_command,
    parse_burst_done,
    parse_burst_stat,
    parse_i2c_scan,
    parse_seq_done,
    parse_seq_status,
    parse_uart_config,
    parse_uart_rx,
    parse_xfer_result,
    seq_command,
    spi_cfg_command,
    spi_xfer_command,
    uart_cfg_command,
)
from tcapi.bus import CsPolarity as CsPol
from tcapi.bus import I2cCfg as I2cCfgSpec
from tcapi.connection import Connection
from tcapi.errors import InvalidArgumentError, NakAt, ParseError, StuckLines
from tcapi.stream import (
    StreamMonitor,
    base64_decode,
    decode_shift_block,
    decode_ts_payload,
    parse_xfer_diag,
)
from tcapi.types import (
    BlockStream,
    BurstBlock,
    BurstDir,
    BurstDone,
    ClkDoneEvent,
    CorruptLoss,
    EventBlock,
    JobState,
    SeqDone,
    SeqGapLoss,
    ServoDoneEvent,
    ShiftBlock,
    ShiftChange,
    TimeKind,
    UartRx,
    UartTxDoneEvent,
)

from .fake_port import FakePort


class TestTransactionAnswers:
    def test_have_the_i2c_and_the_spi_form(self):
        i2c = parse_xfer_result("wrote=1 len=3 data=aabbcc")
        assert (i2c.wrote, i2c.len, i2c.data, i2c.unstuck) == (
            1,
            3,
            bytes([0xAA, 0xBB, 0xCC]),
            False,
        )
        spi = parse_xfer_result("len=1 data=a5")
        assert (spi.wrote, spi.data) == (None, bytes([0xA5]))
        assert parse_xfer_result("len=0").data == b""
        assert parse_xfer_result("wrote=1 len=0 unstuck=1").unstuck is True
        for bad in [
            "len=2 data=aa",
            "len=1 data=aabb",
            "len=1 data=zz",
            "len=1 data=a",
            "wrote=1",
            "len=0 unstuck=2",
            "len=0 extra=1",
        ]:
            with pytest.raises(ParseError):
                parse_xfer_result(bad)

    def test_i2c_scan_lists_addresses_and_checks_the_count(self):
        assert parse_i2c_scan("count=0").addrs == ()
        assert parse_i2c_scan("count=2 addrs=08,77").addrs == (8, 0x77)
        for bad in ["count=1 addrs=08,77", "count=1 addrs=8"]:
            with pytest.raises(ParseError):
                parse_i2c_scan(bad)

    def test_uart_answers(self):
        cfg = parse_uart_config("baud=115199 error_ppm=-8 format=8n1 tx=1 rx=0")
        assert (cfg.baud, cfg.error_ppm, cfg.tx, cfg.rx) == (115199, -8, True, False)
        rx = parse_uart_rx("fn=u0 len=2 data=4142 lost=0 framing=1 err=FRAMING")
        assert (rx.data, rx.framing_error, rx.framing) == (b"AB", True, 1)
        assert parse_uart_rx("fn=u0 len=0 lost=3 framing=0").data == b""
        for bad in [
            "fn=u0 len=3 data=4142 lost=0 framing=0",
            "fn=u0 len=0 lost=0 framing=0 err=OTHER",
        ]:
            with pytest.raises(ParseError):
                parse_uart_rx(bad)


class TestCommandBuilders:
    def test_spi_i2c_and_uart_configuration(self):
        assert (
            spi_cfg_command(
                "s0",
                SpiCfg(
                    mode=1,
                    hz=500000,
                    order=SpiBitOrder.LSB,
                    cs_pol=CsPol.HIGH,
                    sample=0,
                ),
            )
            == "spi cfg s0 mode=1 hz=500000 order=lsb cs_pol=high sample=0"
        )
        assert spi_cfg_command("s0", SpiCfg()) == "spi cfg s0"
        with pytest.raises(InvalidArgumentError):
            spi_cfg_command("s0", SpiCfg(order="mid"))  # type: ignore[arg-type]
        assert (
            i2c_cfg_command("i0", I2cCfgSpec(hz=100000, pullup=False, stretch_ms=25))
            == "i2c cfg i0 hz=100000 pullup=off stretch_ms=25"
        )
        assert (
            uart_cfg_command("u0", UartCfg(baud=9600, format="8n1"))
            == "uart cfg u0 baud=9600 format=8n1"
        )
        for bad in ["8 n 1", ""]:
            with pytest.raises(InvalidArgumentError):
                uart_cfg_command("u0", UartCfg(format=bad))

    def test_transfers_write_their_payload_as_hex_and_the_address_in_the_devices_form(
        self,
    ):
        assert (
            spi_xfer_command("s0", 1, bytes([0xDE, 0xAD]), 4)
            == "spi xfer s0 cs=1 tx=dead rx=4"
        )
        assert spi_xfer_command("s0", None, None, None) == "spi xfer s0"
        assert (
            i2c_command("write_read", "i0", 0x50, bytes([7]), 1, True)
            == "i2c write_read i0 addr=0x50 tx=07 rx=1 unstick=1"
        )
        assert (
            i2c_command("read", "i0", 8, None, 2, False) == "i2c read i0 addr=0x08 rx=2"
        )
        assert (
            burst_command("rx", "s0", BusTarget(cs=0), 100, bytes([1]), False)
            == "bus burst rx s0 cs=0 len=100 tx=01"
        )
        with pytest.raises(InvalidArgumentError):
            spi_xfer_command("s0", 300, None, None)
        with pytest.raises(InvalidArgumentError):
            i2c_command("read", "i0", -1, None, 1, False)

    def test_sequence_operations_are_written_in_wire_order(self):
        ops = [
            SeqXfer(target=BusTarget(addr=0x50), tx=bytes([1]), rx=2, keep=True),
            SeqWait(ms=5),
            SeqRepeat(n=3),
            SeqSet(pin=4, level=True),
            SeqEnd(),
            SeqWaitPin(pin=5, level=False, timeout_ms=10),
            SeqLoop(max=4, timeout_ms=100, until=UntilData(0, 0xFF, 0x10)),
            SeqEnd(),
        ]
        assert seq_command("run", "i0", ops) == (
            "bus seq run i0 xfer addr=0x50 tx=01 rx=2 keep=1 wait ms=5 repeat n=3 "
            "set pin=4 level=1 end waitpin pin=5 level=0 timeout_ms=10 "
            "loop max=4 timeout_ms=100 until=data0:0xff:0x10 end"
        )
        assert seq_command("run", "i0", []) == "bus seq run i0"
        assert (
            seq_command("add", "i0", [SeqLoop(max=1, timeout_ms=1, until=UntilAck())])
            == "bus seq add i0 loop max=1 timeout_ms=1 until=ack"
        )
        assert BusTarget() == NO_TARGET


class TestSequenceAndBurstAnswers:
    def test_bus_seq_result_is_a_building_count_or_a_full_outcome(self):
        assert parse_seq_status("state=building ops=3").ops == 3
        status = parse_seq_status(
            "state=error step=2 ops=4 bytes=1 err=NAK at=data1 t0=100 t1=200 k=1 "
            "offset=0 len=1 data=aa"
        )
        assert status.state is JobState.ERROR
        assert status.fault.kind is BusFaultKind.NAK
        assert status.fault.at == NakAt("data", 1)
        assert (status.t0, status.t1, status.kind) == (100, 200, TimeKind.GLOBAL)
        running = parse_seq_status(
            "state=running step=0 ops=1 bytes=0 t0=5 k=0 offset=0 len=0"
        )
        assert running.t1 is None
        stuck = parse_seq_status(
            "state=aborted step=0 ops=1 bytes=0 err=BUS_STUCK lines=sda_scl cause=safe "
            "t0=5 t1=6 k=2 offset=0 len=0"
        )
        assert stuck.fault.kind is BusFaultKind.BUS_STUCK
        assert stuck.fault.lines is StuckLines.SDA_SCL
        assert stuck.cause.value == "safe"
        for bad in [
            "state=done step=0 ops=1 bytes=0 t0=5 k=3 offset=0 len=0",
            "state=done step=0 ops=1 bytes=0 t0=5 k=0 offset=0 len=1",
        ]:
            with pytest.raises(ParseError):
                parse_seq_status(bad)

    def test_end_notices_cannot_say_running(self):
        assert parse_seq_done("fn=i0 state=aborted").state is JobState.ABORTED
        with pytest.raises(ParseError):
            parse_seq_done("fn=i0 state=running")
        done = parse_burst_done(
            "fn=s0 state=done dir=rx bytes=10 lost=0 blocks=1 stalls=0"
        )
        assert done.dir is BurstDir.RX
        with pytest.raises(ParseError):
            parse_burst_done(
                "fn=s0 state=done dir=up bytes=10 lost=0 blocks=1 stalls=0"
            )

    def test_burst_stat_carries_a_fault_and_a_cause(self):
        stat = parse_burst_stat(
            "state=error dir=tx len=10 bytes=4 lost=0 blocks=0 stalls=1 buffered=2 "
            "err=TIMEOUT"
        )
        assert (stat.state, stat.fault.kind) == (JobState.ERROR, BusFaultKind.TIMEOUT)
        other = parse_burst_stat(
            "state=error dir=rx len=1 bytes=0 lost=0 blocks=0 stalls=0 buffered=0 "
            "err=WEIRD"
        )
        assert (other.fault.kind, other.fault.name) == (BusFaultKind.OTHER, "WEIRD")


class TestBurstDataBlocksAndTheReceiver:
    # seq 0, offset 0, two bytes (0, 1), not the last block.
    FIRST = "EAAAAAAAAAAB"

    def test_a_block_carries_its_numbers_flags_and_data(self):
        block = decode_burst_payload(self.FIRST)
        assert (block.seq, block.offset, block.stall, block.end) == (0, 0, False, False)
        assert len(block.data) == 2
        for cut in [0, 1, 6, 7]:
            with pytest.raises(ParseError):
                decode_burst_block(bytes([0x10, 0, 0, 0, 0, 0, 0])[:cut])
        for bad in [
            bytes([0x20, 0, 0, 0, 0, 0, 0, 1]),
            bytes([0x14, 0, 0, 0, 0, 0, 0, 1]),
            bytes([0x10]) + bytes(6 + 378),
        ]:
            with pytest.raises(ParseError):
                decode_burst_block(bad)

    @staticmethod
    def block_at(seq, offset, length, end=False):
        return BurstBlock(
            seq=seq, offset=offset, stall=False, end=end, data=bytes(length)
        )

    @staticmethod
    def done(**over):
        fields = {
            "function": "s0",
            "state": JobState.DONE,
            "dir": BurstDir.RX,
            "bytes": 5,
            "lost": 0,
            "blocks": 2,
            "stalls": 0,
        }
        fields.update(over)
        return BurstDone(**fields)

    def test_a_whole_burst_is_judged_against_its_notice(self):
        rx = BurstReceiver()
        assert rx.accept(self.block_at(0, 0, 3)) == bytes(3)
        assert rx.accept(self.block_at(1, 3, 2, True)) == bytes(2)
        assert rx.bytes == 5
        assert rx.finish(self.done()) == 5

    def test_a_gap_a_block_after_the_end_and_a_missing_last_block_are_losses(self):
        expected_gap = BurstLoss(BurstLossKind.SEQ_GAP, expected=1, got=2)
        gap = BurstReceiver()
        gap.accept(self.block_at(0, 0, 3))
        with pytest.raises(BurstLossError) as info:
            gap.accept(self.block_at(2, 3, 2))
        assert info.value.loss == expected_gap
        # A loss stays: the block that would have followed is refused too.
        with pytest.raises(BurstLossError) as info:
            gap.accept(self.block_at(1, 3, 2))
        assert info.value.loss == expected_gap
        assert gap.loss() == expected_gap

        offset = BurstReceiver()
        offset.accept(self.block_at(0, 0, 3))
        with pytest.raises(BurstLossError) as info:
            offset.accept(self.block_at(1, 4, 1))
        assert info.value.loss == BurstLoss(BurstLossKind.OFFSET_GAP, expected=3, got=4)

        after = BurstReceiver()
        after.accept(self.block_at(0, 0, 1, True))
        with pytest.raises(BurstLossError) as info:
            after.accept(self.block_at(1, 1, 1))
        assert info.value.loss == BurstLoss(BurstLossKind.AFTER_END)

        open_ended = BurstReceiver()
        open_ended.accept(self.block_at(0, 0, 5))
        with pytest.raises(BurstLossError) as info:
            open_ended.finish(self.done(blocks=1))
        assert info.value.loss == BurstLoss(BurstLossKind.INCOMPLETE, expected=5, got=5)

    def test_the_notice_can_disagree_not_done_lost_bytes_other_counts(self):
        rx = BurstReceiver()
        rx.accept(self.block_at(0, 0, 5, True))
        cases = [
            (
                self.done(state=JobState.ABORTED, blocks=1),
                BurstLoss(BurstLossKind.NOT_DONE, state=JobState.ABORTED),
            ),
            (self.done(blocks=1, lost=2), BurstLoss(BurstLossKind.LOST, bytes=2)),
            (
                self.done(blocks=1, bytes=6),
                BurstLoss(BurstLossKind.INCOMPLETE, expected=6, got=5),
            ),
        ]
        for done, loss in cases:
            with pytest.raises(BurstLossError) as info:
                rx.finish(done)
            assert info.value.loss == loss
        assert BurstReceiver().malformed() == BurstLoss(BurstLossKind.MALFORMED)
        bad = BurstReceiver()
        bad.malformed()
        with pytest.raises(BurstLossError) as info:
            bad.accept(self.block_at(0, 0, 1))
        assert info.value.loss == BurstLoss(BurstLossKind.MALFORMED)

    def test_the_loss_words_are_the_ones_of_the_golden_transcripts(self):
        assert {k.value for k in BurstLossKind} == {
            "malformed",
            "seq_gap",
            "offset_gap",
            "after_end",
            "incomplete",
            "lost",
            "not_done",
        }
        assert BurstLoss(BurstLossKind.SEQ_GAP, expected=0, got=1).name == "seq_gap"


# pfn-shift.txt `shift_samples_ride_the_event_stream`: four 16 bit samples of
# `keyp`, a period of 150000 ticks.
SHIFT_BLOCK = "IAAABGtleXAQAAQAAPCTCQCrzQHwkwmrzQHwkwmrzQHwkwmrzQ=="


def shift(*data: int) -> ShiftBlock:
    return decode_shift_block(bytes(data))


class TestShiftBlocks:
    def test_carries_the_instance_and_every_sample(self):
        block = decode_ts_payload(SHIFT_BLOCK)
        assert isinstance(block, ShiftBlock)
        assert (block.seq, block.function, block.bits, block.lost, block.kind) == (
            0,
            "keyp",
            16,
            0,
            TimeKind.LOCAL,
        )
        assert [(s.period, s.ticks) for s in block.samples] == [
            (0, 150000),
            (1, 300000),
            (2, 450000),
            (3, 600000),
        ]

    def test_without_samples_it_has_no_time_kind_and_tells_the_lost_periods(self):
        b = shift(0x20, 5, 0, 1, 0x61, 8, 0, 0, 8)
        assert (b.seq, b.lost, b.kind, list(b.samples)) == (5, 8, None, [])

    def test_a_wide_sample_takes_ceil_bits_over_8_bytes(self):
        b = shift(0x20, 0, 0, 1, 0x61, 12, 0, 1, 0, 1, 1, 7, 0x0A, 0xBC)
        assert b.samples[0].value == bytes([0x0A, 0xBC])
        assert (b.samples[0].ticks, b.samples[0].period) == (1, 7)

    def test_truncated_blocks_are_refused_at_every_cut(self):
        full = base64_decode(SHIFT_BLOCK)
        for cut in range(len(full)):
            with pytest.raises(ParseError):
                decode_shift_block(full[:cut])
        with pytest.raises(ParseError):
            decode_shift_block(full + b"\x00")

    def test_out_of_range_fields_are_refused(self):
        def ok(id_len, bits, count):
            return [
                0x20,
                0,
                0,
                id_len,
                *([0x61] * id_len),
                bits & 0xFF,
                bits >> 8,
                count,
                0,
            ]

        assert shift(*ok(1, 8, 0)).bits == 8
        assert shift(*ok(12, 512, 0)).bits == 512
        bad_blocks = [
            ok(0, 8, 0),
            ok(13, 8, 0),
            ok(1, 0, 0),
            ok(1, 513, 0),
            ok(1, 8, 33),
        ]
        flagged = ok(1, 8, 0)
        flagged[0] = 0x21
        text = ok(1, 8, 0)
        text[4] = 0x80
        bad_blocks += [
            flagged,
            text,
            [0x20, 0, 0, 1, 0x61, 8, 0, 1, 0, 3, 0, 0, 0xFF],
            [0x10, 0, 0, 1, 0x61, 8, 0, 0, 0],
        ]
        for bad in bad_blocks:
            with pytest.raises(ParseError):
                shift(*bad)

    @staticmethod
    def shift_block(seq):
        return ShiftBlock(
            seq=seq, function="keyp", bits=8, lost=0, kind=None, samples=[]
        )

    @staticmethod
    def inputs(seq, end):
        return EventBlock(
            seq=seq, stall=False, end=end, lost=0, kind=TimeKind.LOCAL, events=[]
        )

    def test_a_number_gap_is_a_loss_apart_from_the_input_numbering(self):
        m = StreamMonitor()
        assert m.observe_shift(self.shift_block(0)) is None
        assert m.observe(self.inputs(0, False)) is None
        assert m.observe_shift(self.shift_block(3)) == SeqGapLoss(
            expected=1, got=3, missing=2, stream=BlockStream.SHIFT
        )
        assert m.observe_shift(self.shift_block(3)) is None
        assert m.observe_shift(self.shift_block(4)) is None
        # The END block of the input events starts both numberings again.
        assert m.observe(self.inputs(1, True)) is None
        assert m.observe_shift(self.shift_block(0)) is None
        assert m.observe(self.inputs(0, False)) is None

    def test_a_damaged_block_keeps_its_own_numbering_in_step_and_names_it(self):
        m = StreamMonitor()
        loss = m.observe_corrupt("IAAABGtleXA=", "cut")
        assert isinstance(loss, CorruptLoss)
        assert loss.stream is BlockStream.SHIFT
        assert m.observe_shift(self.shift_block(1)) is None
        loss = m.observe_corrupt("EAAAAAAAAAAB", "cut")
        assert loss.stream is BlockStream.INPUTS
        # A head that cannot be read: neither numbering is known.
        assert m.observe_corrupt("!!!", "bad") == CorruptLoss(reason="bad", stream=None)
        assert m.observe_shift(self.shift_block(9)) is None
        assert m.observe(self.inputs(9, False)) is None


class TestXferDiag:
    def test_answer(self):
        d = parse_xfer_diag("maxcycle_us=0 maxused=2 lost=0 stalls=0 blocks=1")
        assert (d.maxused, d.blocks) == (2, 1)
        with pytest.raises(ParseError):
            parse_xfer_diag("maxcycle_us=0 maxused=2 lost=0 stalls=0")


def _connected():
    port = FakePort()

    def on_command(cmd: str) -> None:
        port.feed("OK fw=0.1.3 proto=2" if cmd == "version" else "OK")

    port.on_command = on_command
    conn = Connection.from_port(port)
    conn.set_timeout(0.5)
    return conn, port


def _drain(sub, count):
    events = []
    for _ in range(count):
        try:
            events.append(sub.get(timeout=2.0))
        except queue.Empty:
            break
    return events


class TestPushedEventsOfTheInstances:
    def test_every_kind_reaches_the_subscriber(self):
        conn, port = _connected()
        with conn, conn.subscribe_events() as sub:
            port.feed(
                "! CLK_DONE fn=c0",
                "! SERVO_DONE fn=s0",
                "! SEQ_DONE fn=i0 state=done",
                "! UART_RX fn=u0 len=1 data=41 lost=0 framing=0",
                "! UART_TX_DONE fn=u0",
                "! BD EAAAAAAAAAAB",
                "! BURST_DONE fn=s0 state=done dir=rx bytes=2 lost=0 blocks=1 stalls=0",
                "! SHIFT_CHANGE fn=k0 value=0x01 changed=0x01 t=5",
                f"! TS {SHIFT_BLOCK}",
            )
            events = _drain(sub, 9)
        assert [type(e) for e in events] == [
            ClkDoneEvent,
            ServoDoneEvent,
            SeqDone,
            UartRx,
            UartTxDoneEvent,
            BurstBlock,
            BurstDone,
            ShiftChange,
            ShiftBlock,
        ]
        assert events[0].function == "c0"
        assert events[5].data == bytes([0, 1])

    def test_a_malformed_event_that_must_not_pass_unseen_is_a_corrupt_loss(
        self, caplog
    ):
        conn, port = _connected()
        with conn, conn.subscribe_events() as sub, caplog.at_level(logging.ERROR):
            port.feed(
                "! SEQ_DONE fn=i0",
                "! BD !!!",
                "! BURST_DONE nonsense",
                "! SHIFT_CHANGE fn=k0",
                "! UART_RX len=x",
            )
            losses = _drain(sub, 5)
            assert caplog.records == []
            assert len(losses) == 5
            for loss in losses:
                assert isinstance(loss, CorruptLoss)
                assert loss.stream is None
            # A malformed event outside the list is only logged.
            port.feed("! CLK_DONE")
            with pytest.raises(queue.Empty):
                sub.get(timeout=0.3)
            assert len(caplog.records) == 1

    def test_a_shift_block_gap_is_reported_on_the_shift_numbering_ahead_of_the_block(
        self,
    ):
        conn, port = _connected()

        def empty(seq):
            data = bytes([0x20, seq, 0, 1, 0x61, 8, 0, 0, 0])
            return "! TS " + base64.b64encode(data).decode("ascii")

        with conn, conn.subscribe_events() as sub:
            port.feed(empty(0), empty(2))
            events = _drain(sub, 3)
        assert [type(e) for e in events] == [ShiftBlock, SeqGapLoss, ShiftBlock]
        assert events[1] == SeqGapLoss(
            expected=1, got=2, missing=1, stream=BlockStream.SHIFT
        )
