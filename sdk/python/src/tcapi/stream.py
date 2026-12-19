"""The push delivery of ``subscribe on``: decoding of ``! TS <base64>`` event
blocks (docs/30-usb-protocol.md section 14.2) and the host-side loss
detection (section 14.5). Mirrors ``sdk/rust/src/stream.rs``.

Everything here is pure: the transport's reader thread feeds it lines and
delivers what it returns, and the golden tests replay the transcripts through
the same code.
"""

from __future__ import annotations

import base64
import binascii
from dataclasses import dataclass

from .errors import ParseError
from .fields import U32, U64, Fields
from .types import (
    BlockStream,
    CorruptLoss,
    EventBlock,
    InputEvent,
    SeqGapLoss,
    ShiftBlock,
    ShiftBlockSample,
    StreamLoss,
    TimeKind,
)

#: Version of the input-event block this decoder reads (high nibble of the
#: first byte).
BLOCK_VERSION = 1
#: Version of the shift block (periodic samples of a shift register
#: instance, docs/30-usb-protocol.md section 14.12).
SHIFT_BLOCK_VERSION = 2
#: Longest instance id of a shift block.
SHIFT_ID_MAX = 12
#: Widest sample of a shift block, in bits.
SHIFT_BITS_MAX = 512
#: Most samples one shift block carries.
SHIFT_SAMPLES_MAX = 32
#: ``flags`` bit 0: a PIO FIFO stall lost an unknown number of events.
FLAG_STALL = 0x01
#: ``flags`` bit 1: the last block of a subscription.
FLAG_END = 0x02
#: Size of the fixed head: ``head`` (1) + ``seq`` (2) + ``count`` (2).
HEAD_BYTES = 5
#: Longest block the device sends (base64 of it is 512 characters).
MAX_BLOCK_BYTES = 384
#: ``change`` byte that announces a full snapshot.
CHANGE_SNAPSHOT = 0x80

_SEQ_MOD = 0x10000
#: A block this far behind (or less) the expected one is a repeat or an older
#: block; further back it is read as ahead across the wrap (a gap).
_MAX_DUPLICATE_DISTANCE = _SEQ_MOD // 2 - 1


def _corrupt(msg: str) -> ParseError:
    return ParseError(f"corrupt ! TS block: {msg}")


def base64_decode(text: str) -> bytes:
    """Decode standard base64 with padding. Strict: no whitespace, no
    missing padding, no non-zero trailing bits, no URL-safe alphabet."""
    try:
        raw = base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise _corrupt(f"base64 ({exc})") from exc
    # Canonical form: the same text comes back out (rejects non-zero
    # trailing bits and any other spelling of the same bytes).
    if base64.b64encode(raw).decode("ascii") != text:
        raise _corrupt("base64 is not canonical")
    return raw


class _Reader:
    """A byte cursor over the block."""

    __slots__ = ("data", "pos")

    def __init__(self, data: bytes) -> None:
        self.data = data
        self.pos = 0

    def u8(self, what: str) -> int:
        if self.pos >= len(self.data):
            raise _corrupt(f"block ends inside {what}")
        b = self.data[self.pos]
        self.pos += 1
        return b

    def take(self, n: int, what: str) -> bytes:
        end = self.pos + n
        if end > len(self.data):
            raise _corrupt(f"block ends inside {what}")
        out = self.data[self.pos : end]
        self.pos = end
        return out

    def u16(self, what: str) -> int:
        lo = self.u8(what)
        hi = self.u8(what)
        return lo | (hi << 8)

    def leb(self, what: str) -> int:
        """LEB128, at most 10 bytes and within 64 bits."""
        value = 0
        shift = 0
        while shift < 70:
            b = self.u8(what)
            bits = b & 0x7F
            if shift == 63 and bits > 1:
                raise _corrupt(f"{what} does not fit 64 bits")
            value |= bits << shift
            if not b & 0x80:
                return value
            shift += 7
        raise _corrupt(f"{what} is longer than 10 bytes")

    def leb_u32(self, what: str) -> int:
        value = self.leb(what)
        if value > U32:
            raise _corrupt(f"{what} does not fit 32 bits")
        return value


def decode_block(data: bytes) -> EventBlock | None:
    """Decode the bytes of one block. Strict: the declared ``count`` and the
    byte length must agree exactly, reserved codes are refused.

    ``None`` means a block of another version (function-instance samples),
    which this decoder does not read."""
    if len(data) > MAX_BLOCK_BYTES:
        raise _corrupt(f"{len(data)} bytes exceed the {MAX_BLOCK_BYTES} byte limit")
    r = _Reader(data)
    head = r.u8("head")
    if head >> 4 != BLOCK_VERSION:
        return None
    flags = head & 0x0F
    if flags & ~(FLAG_STALL | FLAG_END):
        raise _corrupt(f"reserved flag bits {flags:#x}")
    seq = r.u16("seq")
    count = r.u16("count")
    # Each event takes at least two bytes, so a count the block cannot hold
    # is refused before anything is allocated.
    if count * 2 > max(len(data) - HEAD_BYTES, 0):
        raise _corrupt(f"count {count} does not fit in {len(data)} bytes")
    lost = r.leb("lost")
    ticks = r.leb("time0")
    kind_code = r.u8("time_kind0")
    try:
        kind = TimeKind(kind_code)
    except ValueError:
        raise _corrupt(f"time_kind0 {kind_code} is not 0-2") from None
    pins = r.leb_u32("pins0")

    events: list[InputEvent] = []
    for i in range(count):
        dt = r.leb_u32("dt")
        ticks += dt
        if ticks > U64:
            raise _corrupt(f"time of event {i} overflows 64 bits")
        change = r.u8("change")
        if change <= 0x3F:
            bit = 1 << (change >> 1)
            pins = pins | bit if change & 1 else pins & ~bit
        elif change == CHANGE_SNAPSHOT:
            pins = r.leb_u32("snapshot")
        else:
            raise _corrupt(f"reserved change byte {change:#04x}")
        events.append(InputEvent(ticks=ticks, inputs=pins))
    if r.pos != len(data):
        raise _corrupt(f"{len(data) - r.pos} bytes follow the {count} events")
    return EventBlock(
        seq=seq,
        stall=bool(flags & FLAG_STALL),
        end=bool(flags & FLAG_END),
        lost=lost,
        kind=kind,
        events=events,
    )


def decode_shift_block(data: bytes) -> ShiftBlock:
    """Decode the bytes of one shift block (section 14.12). Strict: reserved
    flags, ranges and the exact length are checked."""
    if len(data) > MAX_BLOCK_BYTES:
        raise _corrupt(f"{len(data)} bytes exceed the {MAX_BLOCK_BYTES} byte limit")
    r = _Reader(data)
    head = r.u8("head")
    if head >> 4 != SHIFT_BLOCK_VERSION:
        raise _corrupt(f"shift block version {head >> 4}")
    if head & 0x0F:
        raise _corrupt(f"reserved flag bits {head & 0x0F:#x}")
    seq = r.u16("seq")
    id_len = r.u8("id_len")
    if not 1 <= id_len <= SHIFT_ID_MAX:
        raise _corrupt(f"id length {id_len} is not 1-{SHIFT_ID_MAX}")
    raw_id = r.take(id_len, "id")
    if not all(0x21 <= b <= 0x7E for b in raw_id):
        raise _corrupt("id is not ASCII text")
    function = raw_id.decode("ascii")
    bits = r.u16("bits")
    if not 1 <= bits <= SHIFT_BITS_MAX:
        raise _corrupt(f"{bits} bits is not 1-{SHIFT_BITS_MAX}")
    count = r.u8("count")
    if count > SHIFT_SAMPLES_MAX:
        raise _corrupt(
            f"{count} samples exceed the {SHIFT_SAMPLES_MAX} a block carries"
        )
    lost = r.leb("lost")
    width = (bits + 7) // 8
    samples: list[ShiftBlockSample] = []
    kind: TimeKind | None = None
    if count > 0:
        code = r.u8("time_kind")
        try:
            kind = TimeKind(code)
        except ValueError:
            raise _corrupt(f"time_kind {code} is not 0-2") from None
        ticks = r.leb("time0")
        period = r.leb("k0")
        samples.append(ShiftBlockSample(period, ticks, r.take(width, "value")))
        for i in range(1, count):
            dk = r.leb("dk")
            dt = r.leb("dt")
            period += dk
            ticks += dt
            if period > U64:
                raise _corrupt(f"period of sample {i} overflows 64 bits")
            if ticks > U64:
                raise _corrupt(f"time of sample {i} overflows 64 bits")
            samples.append(ShiftBlockSample(period, ticks, r.take(width, "value")))
    if r.pos != len(data):
        raise _corrupt(f"{len(data) - r.pos} bytes follow the {count} samples")
    return ShiftBlock(
        seq=seq, function=function, bits=bits, lost=lost, kind=kind, samples=samples
    )


def decode_ts_block(data: bytes) -> EventBlock | ShiftBlock | None:
    """Decode the bytes of one ``! TS`` block of either version. ``None``
    means a block version this decoder does not know."""
    if data and data[0] >> 4 == SHIFT_BLOCK_VERSION:
        return decode_shift_block(data)
    return decode_block(data)


def decode_ts_payload(text: str) -> EventBlock | ShiftBlock | None:
    """Decode the text after ``TS `` of a ``! TS`` push line (the base64).
    See :func:`decode_ts_block` for ``None``."""
    return decode_ts_block(base64_decode(text.strip()))


def _peek_head(text: str) -> tuple[int, int, bool] | None:
    """``(version, seq, END flag)`` of a block whose base64 text decodes far
    enough to read them, even when the rest of the block is damaged."""
    try:
        data = base64_decode(text.strip())
    except ParseError:
        return None
    if len(data) >= 3:
        return data[0] >> 4, data[1] | (data[2] << 8), bool(data[0] & FLAG_END)
    return None


def _follow(expected: int | None, seq: int) -> tuple[bool, bool]:
    """``(duplicate, gap)`` of a block number against the one expected: a
    repeat or an older block is a duplicate (no loss, the count does not
    move); otherwise a different number is a gap."""
    if expected is not None:
        behind = (expected - seq) % _SEQ_MOD
        if 1 <= behind <= _MAX_DUPLICATE_DISTANCE:
            return True, False
    return False, expected is not None and expected != seq


class StreamMonitor:
    """Follows the block numbers of one subscription and reports what the
    host finds missing (SPEC-XFER-LOSS-003: ``seq`` continuity only, no
    CRC). The input event blocks (version 1) and the shift blocks (version 2)
    have a numbering each."""

    def __init__(self) -> None:
        #: The ``seq`` the next input event block must carry; ``None`` until
        #: the first block after a (re)start has been seen. A new monitor
        #: expects a new subscription (``seq`` 0 first).
        self.expected: int | None = 0
        #: The same for the shift blocks.
        self.shift_expected: int | None = 0

    def resync(self) -> None:
        """The device state is unknown: accept the next block whatever its
        number."""
        self.expected = None
        self.shift_expected = None

    def restart(self) -> None:
        """The device starts a new subscription (``subscribe on`` sent, or
        the ``END`` block seen): the next block is number 0."""
        self.expected = 0
        self.shift_expected = 0

    def observe(self, block: EventBlock) -> StreamLoss | None:
        """Account for one decoded block; a gap in ``seq`` is a loss. A
        ``seq`` that is not ahead of the expected one (a repeat or an older
        block: the distance back is less than half the number space) is a
        duplicate: no loss, and the count does not move."""
        duplicate, gap = _follow(self.expected, block.seq)
        if duplicate:
            return None
        loss: StreamLoss | None = None
        if gap:
            assert self.expected is not None
            loss = SeqGapLoss(
                stream=BlockStream.INPUTS,
                expected=self.expected,
                got=block.seq,
                missing=(block.seq - self.expected) % _SEQ_MOD,
            )
        # The END block closes the subscription; the next one starts at 0,
        # for the shift blocks too.
        if block.end:
            self.restart()
        else:
            self.expected = (block.seq + 1) % _SEQ_MOD
        return loss

    def observe_shift(self, block: ShiftBlock) -> StreamLoss | None:
        """Account for one decoded shift block, like :meth:`observe` for the
        input event blocks."""
        duplicate, gap = _follow(self.shift_expected, block.seq)
        if duplicate:
            return None
        loss: StreamLoss | None = None
        if gap:
            assert self.shift_expected is not None
            loss = SeqGapLoss(
                stream=BlockStream.SHIFT,
                expected=self.shift_expected,
                got=block.seq,
                missing=(block.seq - self.shift_expected) % _SEQ_MOD,
            )
        self.shift_expected = (block.seq + 1) % _SEQ_MOD
        return loss

    def observe_corrupt(self, text: str, reason: str) -> StreamLoss:
        """Account for a ``! TS`` line (the text after ``! TS ``) that did
        not decode: always a loss. When its ``seq`` can still be read the
        count stays in step, so the next good block does not report the same
        hole again."""
        head = _peek_head(text)
        stream: BlockStream | None
        if head is not None and head[0] == SHIFT_BLOCK_VERSION:
            # A damaged shift block moves only the shift numbering.
            self.shift_expected = (head[1] + 1) % _SEQ_MOD
            stream = BlockStream.SHIFT
        elif head is not None and head[0] == BLOCK_VERSION:
            # After an END block the next one starts at 0.
            if head[2]:
                self.restart()
            else:
                self.expected = (head[1] + 1) % _SEQ_MOD
            stream = BlockStream.INPUTS
        else:
            # The head cannot be read: which numbering broke is unknown, so
            # both accept the next block whatever its number.
            self.resync()
            stream = None
        return CorruptLoss(reason=reason, stream=stream)


@dataclass(frozen=True)
class XferDiag:
    """The counters of the event stream (``xfer diag``)."""

    #: Longest pass of the device's superloop in microseconds.
    maxcycle_us: int
    #: Most events the event buffer held at one time.
    maxused: int
    #: Events lost since the subscription began.
    lost: int
    #: Times a PIO FIFO stall lost an unknown number of events.
    stalls: int
    #: Blocks sent since the subscription began.
    blocks: int


def parse_xfer_diag(data: str) -> XferDiag:
    """Parse the ``xfer diag`` answer."""
    f = Fields(
        "xfer diag", data, ("maxcycle_us", "maxused", "lost", "stalls", "blocks")
    )
    return XferDiag(
        maxcycle_us=f.dec("maxcycle_us", U32),
        maxused=f.dec("maxused", U32),
        lost=f.dec("lost", U64),
        stalls=f.dec("stalls", U32),
        blocks=f.dec("blocks", U64),
    )
