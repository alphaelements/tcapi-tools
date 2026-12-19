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

from .errors import ParseError
from .types import (
    CorruptLoss,
    EventBlock,
    InputEvent,
    SeqGapLoss,
    StreamLoss,
    TimeKind,
)

#: Version of the input-event block this decoder reads (high nibble of the
#: first byte).
BLOCK_VERSION = 1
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

_U32 = 0xFFFFFFFF
_U64 = 0xFFFFFFFFFFFFFFFF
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
        if value > _U32:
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
        if ticks > _U64:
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


def decode_ts_payload(text: str) -> EventBlock | None:
    """Decode the text after ``TS `` of a ``! TS`` push line (the base64).
    See :func:`decode_block` for ``None``."""
    return decode_block(base64_decode(text.strip()))


def _peek_head(text: str) -> tuple[int, bool] | None:
    """``(seq, END flag)`` of a block whose base64 text decodes far enough
    to read them, even when the rest of the block is damaged."""
    try:
        data = base64_decode(text.strip())
    except ParseError:
        return None
    if len(data) >= 3 and data[0] >> 4 == BLOCK_VERSION:
        return data[1] | (data[2] << 8), bool(data[0] & FLAG_END)
    return None


class StreamMonitor:
    """Follows the block numbers of one subscription and reports what the
    host finds missing (SPEC-XFER-LOSS-003: ``seq`` continuity only, no
    CRC)."""

    def __init__(self) -> None:
        #: The ``seq`` the next block must carry; ``None`` until the first
        #: block after a (re)start has been seen. A new monitor expects a new
        #: subscription (``seq`` 0 first).
        self.expected: int | None = 0

    def restart(self) -> None:
        """The device starts a new subscription (``subscribe on`` sent, or
        the ``END`` block seen): the next block is number 0."""
        self.expected = 0

    def observe(self, block: EventBlock) -> StreamLoss | None:
        """Account for one decoded block; a gap in ``seq`` is a loss. A
        ``seq`` that is not ahead of the expected one (a repeat or an older
        block: the distance back is less than half the number space) is a
        duplicate: no loss, and the count does not move."""
        if self.expected is not None:
            behind = (self.expected - block.seq) % _SEQ_MOD
            if 1 <= behind <= _MAX_DUPLICATE_DISTANCE:
                return None
        loss: StreamLoss | None = None
        if self.expected is not None and self.expected != block.seq:
            loss = SeqGapLoss(
                expected=self.expected,
                got=block.seq,
                missing=(block.seq - self.expected) % _SEQ_MOD,
            )
        # The END block closes the subscription; the next one starts at 0.
        self.expected = 0 if block.end else (block.seq + 1) % _SEQ_MOD
        return loss

    def observe_corrupt(self, text: str, reason: str) -> StreamLoss:
        """Account for a ``! TS`` line (the text after ``! TS ``) that did
        not decode: always a loss. When its ``seq`` can still be read the
        count stays in step, so the next good block does not report the same
        hole again."""
        head = _peek_head(text)
        if head is None:
            self.expected = None
        else:
            seq, end = head
            # After an END block the next one starts at 0.
            self.expected = 0 if end else (seq + 1) % _SEQ_MOD
        return CorruptLoss(reason=reason)
