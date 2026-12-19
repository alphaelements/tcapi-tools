"""Typed SDK errors. Mirrors ``sdk/rust/src/error.rs``; every device error
name the text protocol can answer and every SDK-level condition has a
distinct, catchable exception class (docs/sdk-api-design.md section 4)."""

from __future__ import annotations

import re
from dataclasses import dataclass
from enum import Enum


class SdkError(Exception):
    """Base class for all SDK errors."""

    code: str = "SDK_ERROR"

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


@dataclass(frozen=True)
class ErrorDetail:
    """One continuation line of a multi-line ``ERR`` (``ERR BAD_MAP count=2``
    and its ``  pin=7 owner=fn.pwm0`` lines): the ``key=value`` pairs in wire
    order."""

    fields: tuple[tuple[str, str], ...] = ()

    @classmethod
    def parse(cls, line: str) -> ErrorDetail:
        """Split a continuation line (surrounding whitespace is ignored) into
        its ``key=value`` tokens. A token without ``=`` makes the line a
        protocol violation (:class:`ParseError`)."""
        pairs: list[tuple[str, str]] = []
        for token in line.split():
            key, sep, value = token.partition("=")
            if not sep:
                raise ParseError(f"error detail token without '=' ({token}): {line}")
            pairs.append((key, value))
        return cls(tuple(pairs))

    def get(self, key: str) -> str | None:
        """The value of the first ``key``, if present."""
        for k, v in self.fields:
            if k == key:
                return v
        return None


@dataclass(frozen=True)
class NakAt:
    """Where an I2C NAK happened (``ERR NAK at=``): ``kind`` is ``addr``
    (the address of a write), ``addr_r`` (the address of a read) or
    ``data`` (the ``index``-th, 0-based, data byte written)."""

    kind: str
    index: int = 0

    @classmethod
    def parse(cls, text: str) -> NakAt | None:
        if text in ("addr", "addr_r"):
            return cls(text)
        digits = text.removeprefix("data")
        if digits != text and _DEC.fullmatch(digits) and int(digits) <= _U16_MAX:
            return cls("data", int(digits))
        return None

    def __str__(self) -> str:
        return f"data{self.index}" if self.kind == "data" else self.kind


class StuckLines(str, Enum):
    """The lines of ``ERR BUS_STUCK lines=``; the value is the wire
    spelling."""

    SDA = "sda"
    SCL = "scl"
    SDA_SCL = "sda_scl"

    def __str__(self) -> str:
        return self.value


# --- device errors (from ERR responses) ---


class BadCommandError(SdkError):
    """``ERR BAD_CMD``: binary / HID transports only; a text device never
    answers it."""

    code = "BAD_CMD"


class BadParamError(SdkError):
    """``ERR BAD_PARAM [fn=<id>]``: a parameter is invalid. ``function`` is
    the instance named by the ``fn=`` datum, which the device adds when the
    target is not (or not the right kind of) function instance."""

    code = "BAD_PARAM"

    def __init__(self, message: str, function: str | None = None) -> None:
        super().__init__(message)
        #: The ``fn=<id>`` datum; ``None`` for a plain ``ERR BAD_PARAM``.
        self.function = function


class BadMapError(SdkError):
    """``ERR BAD_MAP [<word>]`` or ``ERR BAD_MAP count=N`` with N
    continuation lines (``pin=<n> owner=<dio|fn.sig>``)."""

    code = "BAD_MAP"

    def __init__(
        self,
        message: str,
        word: str | None = None,
        details: list[ErrorDetail] | None = None,
    ) -> None:
        super().__init__(message)
        #: The reason word of a syntax error (``version``, ``syntax``,
        #: ``section``, ``pin``, ``key``, ``value``, ``kind``, ``id``,
        #: ``duplicate``, ``too_many``, ``pins``, ``excl``); ``None`` for a
        #: pin-conflict list.
        self.word = word
        #: The continuation lines of ``ERR BAD_MAP count=N``, in order.
        self.details: list[ErrorDetail] = details if details is not None else []


class BusyError(SdkError):
    """``ERR BUSY [fn=<id>] [free=<n>]``: the device (or the instance
    ``function``) is busy. ``free`` is the room the on-board burst buffer has
    left for ``bus burst data``: nothing was taken, send the same bytes again
    later."""

    code = "BUSY"

    def __init__(
        self,
        message: str,
        function: str | None = None,
        free: int | None = None,
    ) -> None:
        super().__init__(message)
        #: The ``fn=<id>`` datum (a running function instance); ``None`` for
        #: a plain ``ERR BUSY``.
        self.function = function
        #: The ``free=<n>`` datum of a refused ``bus burst data``.
        self.free = free


class FlashError(SdkError):
    code = "FLASH"


class TooLongError(SdkError):
    code = "TOO_LONG"


class NotArmedError(SdkError):
    code = "NOT_ARMED"


class SyncStateError(SdkError):
    code = "SYNC_STATE"


class NoResourceError(SdkError):
    """``ERR NO_RESOURCE`` or ``ERR NO_RESOURCE count=N`` with N continuation
    lines (``fn=<name> resource=<..> need=<n> have=<n> reason=<..>``)."""

    code = "NO_RESOURCE"

    def __init__(self, message: str, details: list[ErrorDetail] | None = None) -> None:
        super().__init__(message)
        #: The continuation lines, in order; empty for the single-line form.
        self.details: list[ErrorDetail] = details if details is not None else []


class NotRunningError(SdkError):
    code = "NOT_RUNNING"


class UnknownCmdError(SdkError):
    code = "UNKNOWN_CMD"


class LineTooLongError(SdkError):
    code = "LINE_TOO_LONG"


class FailsafeError(SdkError):
    """``ERR FAILSAFE``: the failsafe latch is set and the command would
    move an output away from its ``def``. Check ``safety``, then
    ``failsafe clear``."""

    code = "FAILSAFE"

    def __init__(self) -> None:
        super().__init__("device error: FAILSAFE (failsafe latch is set)")


class ExclusiveError(SdkError):
    """``ERR EXCLUSIVE group=<i> mask=0x%08x``: the instruction would put
    two or more pins of an exclusive group ON."""

    code = "EXCLUSIVE"

    def __init__(self, group: int, mask: int) -> None:
        super().__init__(
            f"device error: EXCLUSIVE (exclusive group {group} would be "
            f"violated, mask {mask:#010x})"
        )
        #: 0-based index of the first violating group.
        self.group = group
        #: The pin mask of that group.
        self.mask = mask


class SyncStartPastError(SdkError):
    """``ERR SYNC_START_PAST``: the time of ``sync start_at`` has passed (or
    is closer than the device needs to arm)."""

    code = "SYNC_START_PAST"


class OutOfRangeError(SdkError):
    """``ERR OUT_OF_RANGE``: a value is outside what the device can do (for
    example a UART baud rate)."""

    code = "OUT_OF_RANGE"


class OwnedByFnError(SdkError):
    """``ERR OWNED_BY_FN owner=fn.<id>``: the pin belongs to a function
    instance and the digital I/O command is refused."""

    code = "OWNED_BY_FN"

    def __init__(self, owner: str) -> None:
        super().__init__(f"device error: OWNED_BY_FN (the pin is owned by {owner})")
        #: The owning function instance and signal (``fn.<id>``).
        self.owner = owner


class NakError(SdkError):
    """``ERR NAK at=<addr|addr_r|data<i>>``: an I2C target did not
    acknowledge."""

    code = "NAK"

    def __init__(self, at: NakAt) -> None:
        super().__init__(f"device error: NAK (no acknowledge at {at})")
        #: Where the NAK happened.
        self.at = at


class BusTimeoutError(SdkError):
    """``ERR TIMEOUT``: a bus step timed out (for example clock stretching
    past the limit). Not the host-side :class:`TimeoutError_`."""

    code = "BUS_TIMEOUT"


class ArbLostError(SdkError):
    """``ERR ARB_LOST``: I2C arbitration was lost."""

    code = "ARB_LOST"


class BusStuckError(SdkError):
    """``ERR BUS_STUCK lines=<sda|scl|sda_scl>``: a bus line is held low."""

    code = "BUS_STUCK"

    def __init__(self, lines: StuckLines) -> None:
        super().__init__(f"device error: BUS_STUCK ({lines} held low)")
        #: The lines found stuck.
        self.lines = lines


class InternalDeviceError(SdkError):
    """``ERR INTERNAL``: the device could not encode its answer."""

    code = "INTERNAL"


class TransportNotSupportedError(SdkError):
    """``ERR TRANSPORT_NOT_SUPPORTED``: HID only; a text device never
    answers it."""

    code = "TRANSPORT_NOT_SUPPORTED"


class UnknownDeviceError(SdkError):
    """Any other ``ERR <NAME>``; the raw name is preserved in the message."""

    code = "UNKNOWN_DEVICE"


# --- SDK errors ---


class ConnectionError_(SdkError):  # trailing _ avoids shadowing builtins
    code = "CONNECTION"


class IoError(SdkError):
    code = "IO"


class SafetyMismatchError(SdkError):
    """The ``safety`` / ``excl get`` read-back after ``apply_safety``
    differs from the applied settings; the message lists every
    difference."""

    code = "SAFETY_MISMATCH"

    def __init__(self, differences: str) -> None:
        super().__init__(
            f"safety read-back differs from the applied settings: {differences}"
        )


class ParseError(SdkError):
    """A response does not match the documented format (including unknown
    keys, missing keys and wrong counted-line counts)."""

    code = "PARSE"


class UnknownEventError(ParseError):
    """A push line whose event name the protocol does not define."""


class InvalidArgumentError(SdkError):
    """Rejected by host-side validation; nothing was sent."""

    code = "INVALID_ARGUMENT"


class TimeoutError_(SdkError):
    code = "TIMEOUT"


class NoDeviceError(SdkError):
    code = "NO_DEVICE"


class MultipleDevicesError(SdkError):
    code = "MULTIPLE_DEVICES"


class DisconnectedError(SdkError):
    """The device went away mid-session, or resynchronisation failed."""

    code = "DISCONNECTED"


class UnsupportedFirmwareError(SdkError):
    """``version`` reported a ``proto`` other than 2. Never parsed
    leniently."""

    code = "UNSUPPORTED_FIRMWARE"

    def __init__(self, detail: str) -> None:
        super().__init__(f"unsupported protocol: {detail}")


class OldWireError(SdkError):
    """The device speaks the wire that came before the dio main wire
    (HOST-013): its ``caps`` answer has no ``tick_hz``, or its ``map get``
    answer is ``v=2``. Both still say ``proto=2``, so the connection opens;
    the first command that shows the difference fails with this error and
    returns no value."""

    code = "OLD_WIRE"

    def __init__(self, detail: str) -> None:
        super().__init__(
            f"old wire firmware: {detail}; "
            "update the device firmware to the dio main wire"
        )


_DEVICE_ERRORS: dict[str, tuple[type[SdkError], str]] = {
    "BAD_CMD": (BadCommandError, "unknown command"),
    "FLASH": (FlashError, "flash write/read failed"),
    "TOO_LONG": (TooLongError, "payload too long"),
    "NOT_ARMED": (NotArmedError, "timestamp not armed"),
    "SYNC_STATE": (SyncStateError, "invalid sync state transition"),
    "SYNC_START_PAST": (
        SyncStartPastError,
        "the start time has already passed",
    ),
    "NO_RESOURCE": (NoResourceError, "required resource not configured"),
    "OUT_OF_RANGE": (OutOfRangeError, "value outside the supported range"),
    "TIMEOUT": (BusTimeoutError, "bus step timed out"),
    "ARB_LOST": (ArbLostError, "bus arbitration lost"),
    "INTERNAL": (InternalDeviceError, "the device could not encode its answer"),
    "NOT_RUNNING": (NotRunningError, "pattern not running"),
    "UNKNOWN_CMD": (UnknownCmdError, "unknown command or subcommand"),
    "LINE_TOO_LONG": (LineTooLongError, "command line exceeds 256 bytes"),
    "TRANSPORT_NOT_SUPPORTED": (
        TransportNotSupportedError,
        "command not available on this transport",
    ),
}


_U32_MAX = 0xFFFFFFFF
_U16_MAX = 0xFFFF
_U8_MAX = 0xFF
_DEC = re.compile(r"[0-9]+")
_HEX = re.compile(r"0[xX][0-9a-fA-F]+")


def _exclusive(code: str, data: list[str]) -> SdkError:
    """``ERR EXCLUSIVE`` reads ``group=`` (decimal u8) and ``mask=``
    (decimal or ``0x`` hex u32) from its data tokens, in any order, ignoring
    other tokens. A line without both is a protocol violation: a
    :class:`ParseError`, never default values."""
    group: int | None = None
    mask: int | None = None
    for token in data:
        key, sep, value = token.partition("=")
        if not sep:
            continue
        if key == "group" and group is None:
            if _DEC.fullmatch(value) and int(value) <= _U8_MAX:
                group = int(value)
        elif key == "mask" and mask is None:
            if _HEX.fullmatch(value):
                number = int(value, 16)
            elif _DEC.fullmatch(value):
                number = int(value)
            else:
                continue
            if number <= _U32_MAX:
                mask = number
    if group is None or mask is None:
        return ParseError(
            f"malformed ERR EXCLUSIVE (expected group=<i> mask=0x%08x): ERR {code}"
        )
    return ExclusiveError(group, mask)


def _keyed(code: str, data: list[str], key: str) -> str | None:
    """The value of the first ``key=<value>`` token of ``data``."""
    for token in data:
        k, sep, value = token.partition("=")
        if sep and k == key:
            return value
    return None


def _malformed(code: str, key: str) -> ParseError:
    return ParseError(f"malformed ERR (expected {key}=<value>): ERR {code}")


def _busy(code: str, data: list[str]) -> SdkError:
    """``ERR BUSY`` with its optional ``fn=`` and ``free=`` data. A ``free=``
    that is not a number is a protocol violation, not a default."""
    function = _keyed(code, data, "fn")
    raw_free = _keyed(code, data, "free")
    free: int | None = None
    if raw_free is not None:
        if not _DEC.fullmatch(raw_free):
            return ParseError(f"malformed ERR BUSY (free= is not a number): ERR {code}")
        free = int(raw_free)
    suffix = (f" fn={function}" if function is not None else "") + (
        f" free={free}" if free is not None else ""
    )
    return BusyError(
        f"device error: BUSY (device is busy){suffix}", function=function, free=free
    )


def from_error_code(code: str) -> SdkError:
    """Map the text after ``ERR `` to a typed error.

    The first whitespace-separated token is the error name; further
    ``key=value`` tokens are data and never make the line unparseable
    (protocol-reference.md section 3). ``EXCLUSIVE``, ``OWNED_BY_FN``,
    ``NAK`` and ``BUS_STUCK`` read their data (a line without it is a
    :class:`ParseError`, never a default); ``BAD_MAP`` keeps its reason word.
    For other known names the data tokens are ignored. A name the protocol
    does not define is preserved verbatim, with the whole text
    (``UnknownDeviceError``), never mapped to a default."""
    tokens = code.split()
    name = tokens[0] if tokens else ""
    data = tokens[1:]
    if name == "FAILSAFE":
        return FailsafeError()
    if name == "EXCLUSIVE":
        return _exclusive(code, data)
    if name == "BAD_MAP":
        word = next((t for t in data if "=" not in t), None)
        suffix = f": {word}" if word else ""
        return BadMapError(
            f"device error: BAD_MAP (map validation failed){suffix}", word=word
        )
    if name == "BAD_PARAM":
        function = _keyed(code, data, "fn")
        suffix = f" fn={function}" if function is not None else ""
        return BadParamError(
            f"device error: BAD_PARAM (invalid parameter){suffix}", function=function
        )
    if name == "BUSY":
        return _busy(code, data)
    if name == "OWNED_BY_FN":
        owner = _keyed(code, data, "owner")
        return OwnedByFnError(owner) if owner else _malformed(code, "owner")
    if name == "NAK":
        at = NakAt.parse(_keyed(code, data, "at") or "")
        return NakError(at) if at is not None else _malformed(code, "at")
    if name == "BUS_STUCK":
        try:
            return BusStuckError(StuckLines(_keyed(code, data, "lines") or ""))
        except ValueError:
            return _malformed(code, "lines")
    entry = _DEVICE_ERRORS.get(name)
    if entry is not None:
        cls, hint = entry
        return cls(f"device error: {name} ({hint})")
    return UnknownDeviceError(f"device error: {code}")


def from_error_lines(code: str, continuation: list[str]) -> SdkError:
    """Map a complete error response: the text after ``ERR `` plus the
    continuation lines of a ``count=N`` form (the wire lines, with their two
    leading spaces). The lines are attached to ``BAD_MAP`` and
    ``NO_RESOURCE``; any other error carrying continuation lines keeps its
    typed form and the lines are not interpreted. A continuation line that is
    not ``key=value`` pairs is a :class:`ParseError`."""
    err = from_error_code(code)
    if isinstance(err, (BadMapError, NoResourceError)):
        try:
            details = [ErrorDetail.parse(line) for line in continuation]
        except ParseError as exc:
            return exc
        err.details = details
    return err
