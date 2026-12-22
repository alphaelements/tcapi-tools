"""Function instances of the unified pin map (docs/20-pin-map.md,
docs/30-usb-protocol.md sections 15 and 16): the capabilities a device
announces per kind (``caps fn``), the map draft sequence (``map stage`` /
``map check`` / ``map commit`` / ``map usage``), and the commands of the
instances that have no bus: clock output, PWM, servo and shift registers.
Mirrors ``sdk/rust/src/instance.rs``.

The command builders and response parsers are pure functions; the
:class:`~tcapi.connection.Connection` methods only send what they build. An
optional key of a request is an optional field (``None`` leaves it out); an
optional key of an answer is ``None`` when the device did not send it.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass, field
from enum import Enum
from typing import TypeVar

from .errors import InvalidArgumentError, ParseError
from .fields import U16, U32, U64, Fields, check_uint, decimal_text, require_count
from .types import (
    STAGE_ITEM_MAX_BYTES,
    VALID_DIO_MASK,
    ShiftChange,
    stage_lines,
)

_ID_CHARS = re.compile(r"[A-Za-z0-9_]+")
_GP_PIN = re.compile(r"GP(0|[1-9][0-9]*)")
_ROW_DECIMAL = re.compile(r"[0-9]+")
_HEX_WORD = re.compile(r"0[xX]([0-9a-fA-F]+)")
_DEC_NUMBER = re.compile(r"-?[0-9]+(\.[0-9]+)?")
_HEX_OR_DEC = re.compile(r"(?:0[xX][0-9a-fA-F]+|[0-9]+)")
_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f]")

# ------------------------------------------------------------ shared pieces

#: Most characters of a function instance id the device accepts (``[fn.<id>]``
#: map keys).
FN_ID_MAX_CHARS = 12


def check_fn_id(fn_id: str) -> str:
    """Refuse an instance id that cannot be one word of a command line:
    empty, too long, or with a character that separates or assigns (``,``
    ``=`` white space). Whether the device knows the id is the device's answer
    (``ERR BAD_PARAM fn=<id>``), not checked here."""
    if not isinstance(fn_id, str) or not 1 <= len(fn_id) <= FN_ID_MAX_CHARS:
        raise InvalidArgumentError(
            f"function id `{fn_id}` must be 1 to {FN_ID_MAX_CHARS} characters"
        )
    if not _ID_CHARS.fullmatch(fn_id):
        raise InvalidArgumentError(
            f"function id `{fn_id}` may only have letters, digits and `_`"
        )
    return fn_id


def fn_id_list(ids: list[str] | tuple[str, ...]) -> str:
    """``<id>[,<id>...]`` for the commands that start or stop several
    instances."""
    if isinstance(ids, str):
        raise InvalidArgumentError("function ids must be a list of ids, not one str")
    if not ids:
        raise InvalidArgumentError("at least one function id is required")
    return ",".join(check_fn_id(i) for i in ids)


def hex_word(what: str, data: bytes) -> str:
    """``0x<HEX>`` of the big-endian bytes of a value (shift registers)."""
    if not data:
        raise InvalidArgumentError(f"{what} needs at least one byte")
    return "0x" + bytes(data).hex().upper()


def bytes_to_hex(data: bytes) -> str:
    """Lower-case hex of ``data``."""
    return bytes(data).hex()


def parse_hex_word(what: str, text: str) -> bytes:
    """The big-endian bytes of a ``0x<hex>`` word of any length (an odd
    number of digits is padded with a leading zero)."""
    m = _HEX_WORD.fullmatch(text)
    if m is None:
        raise ParseError(f"invalid {what}: {text}")
    digits = m.group(1)
    if len(digits) % 2:
        digits = "0" + digits
    return bytes.fromhex(digits)


@dataclass(frozen=True)
class RunState:
    """Whether a function instance is running and the value it runs with
    (``pwm state``, ``servo state``, ``clk state``:
    ``running=<0|1> actual=<n>``)."""

    running: bool
    #: The value in effect: Hz for ``clk``, duty in percent for ``pwm``, pulse
    #: width in microseconds for ``servo``.
    actual: float


def parse_run_state(ctx: str, data: str) -> RunState:
    f = Fields(ctx, data, ("running", "actual"))
    return RunState(running=f.flag("running"), actual=f.number("actual"))


# ---------------------------------------------------------------- caps fn

#: The ten kinds of function instance this SDK knows, in the order of
#: ``caps fn``.
KNOWN_FN_KINDS = (
    "spi",
    "i2c",
    "pwm",
    "servo",
    "clk",
    "clk_count",
    "shift_in",
    "shift_in_per",
    "shift_out",
    "uart",
)


@dataclass(frozen=True)
class FnKind:
    """The kind of a function instance (``kind=`` of the map and of ``caps
    fn``). A device may announce a kind this SDK does not know; it is kept by
    its wire name instead of being refused, so a host can list and place what
    it cannot drive."""

    #: The wire name.
    name: str

    @property
    def known(self) -> bool:
        """``True`` for a kind this SDK has a name for."""
        return self.name in KNOWN_FN_KINDS

    def __str__(self) -> str:
        return self.name


def fn_kind_from_name(name: str) -> FnKind:
    """The kind with the wire name ``name`` (an unknown one is kept)."""
    return FnKind(name)


class FnSafety(str, Enum):
    """What a kind does in the safe state (``safety=`` of ``caps fn``)."""

    NOT_APPLICABLE = "n/a"
    STOP_LOW = "stop_low"
    STOP_HIGH = "stop_high"
    #: Any other word (a newer device); the word is in :attr:`FnCaps.safety_name`.
    OTHER = "other"


class FnTime(str, Enum):
    """How the kind relates events to the time axis (``time=`` of ``caps
    fn``)."""

    NONE = "none"
    PIO = "pio"
    #: Any other word (a newer device); the word is in :attr:`FnCaps.time_name`.
    OTHER = "other"


@dataclass(frozen=True)
class FnCaps:
    """One row of ``caps fn``: what the device can do for one kind. The keys
    every row has are typed; the ranges and sizes that belong to one kind
    (``freq_hz_min``, ``cs_max``, ``bits_max``, ``pulses_max``, ...) are kept as
    ``(key, value)`` pairs in wire order in :attr:`limits`, because each kind
    has its own and a newer device adds more. Read one with :meth:`limit` /
    :meth:`limit_number`."""

    kind: FnKind
    #: The version of the kind's parameters (``ver=``).
    version: int
    #: Signal names of the kind (``sck``, ``mosi``, ...), in the order of the
    #: map.
    signals: tuple[str, ...]
    #: Pins the kind can use (``pins=``).
    pins: int
    safety: FnSafety
    #: The wire word of ``safety=``.
    safety_name: str
    time: FnTime
    #: The wire word of ``time=``.
    time_name: str
    #: The tick of a PIO timer in nanoseconds (``tick_ns=``), when
    #: ``time=pio``.
    tick_ns: int | None = None
    #: Instances of this kind that share one hardware block
    #: (``share_group=``).
    share_group: str | None = None
    #: The kind-specific ranges and sizes, ``(key, value)`` in wire order.
    limits: tuple[tuple[str, str], ...] = ()

    def limit(self, key: str) -> str | None:
        """The text of the kind-specific ``key``, if the row has it."""
        for k, v in self.limits:
            if k == key:
                return v
        return None

    def limit_number(self, key: str) -> float | None:
        """The kind-specific ``key`` as a number (``freq_hz_min=0.5``);
        ``None`` when the row does not have it or it is not a decimal number."""
        text = self.limit(key)
        if text is not None and _DEC_NUMBER.fullmatch(text):
            return float(text)
        return None


@dataclass(frozen=True)
class FnCapsPage:
    """One page of ``caps fn``."""

    rows: list[FnCaps]
    #: The index to give ``caps fn <from>`` for the next page; ``None`` on the
    #: last page.
    next: int | None


_SAFETY_BY_WORD = {s.value: s for s in FnSafety if s is not FnSafety.OTHER}
_TIME_BY_WORD = {t.value: t for t in FnTime if t is not FnTime.OTHER}


def _safety_from_name(name: str) -> FnSafety:
    return _SAFETY_BY_WORD.get(name, FnSafety.OTHER)


def _time_from_name(name: str) -> FnTime:
    return _TIME_BY_WORD.get(name, FnTime.OTHER)


def parse_fn_caps_row(line: str) -> FnCaps:
    """Parse one ``caps fn`` row. Unknown keys are kept as limits (never
    refused)."""
    text = line.strip()

    def err(msg: str) -> ParseError:
        return ParseError(f"{msg} in caps fn row: {text}")

    seen: set[str] = set()
    values: dict[str, object] = {}
    limits: list[tuple[str, str]] = []
    for token in text.split():
        key, sep, value = token.partition("=")
        if not sep:
            raise err("token without '='")
        if key in seen:
            raise err("duplicate key")
        seen.add(key)
        f = Fields("caps fn row", token, (), (key,))
        if key == "kind":
            values["kind"] = fn_kind_from_name(value)
        elif key == "ver":
            values["version"] = f.dec_of(key, value, U32)
        elif key == "signals":
            values["signals"] = tuple(value.split(","))
        elif key == "pins":
            if not _HEX_OR_DEC.fullmatch(value):
                raise f.invalid(key)
            pins = int(value, 16) if value[:2] in ("0x", "0X") else int(value)
            if pins > U32:
                raise f.invalid(key)
            values["pins"] = pins
        elif key == "safety":
            values["safety"] = value
        elif key == "time":
            values["time"] = value
        elif key == "tick_ns":
            values["tick_ns"] = f.dec_of(key, value, U32)
        elif key == "share_group":
            values["share_group"] = value
        else:
            limits.append((key, value))
    for required in ("kind", "version", "signals", "pins", "safety", "time"):
        if required not in values:
            name = {"version": "ver"}.get(required, required)
            raise err(f"missing {name}=")
    safety = str(values["safety"])
    time = str(values["time"])
    return FnCaps(
        kind=values["kind"],  # type: ignore[arg-type]
        version=values["version"],  # type: ignore[arg-type]
        signals=values["signals"],  # type: ignore[arg-type]
        pins=values["pins"],  # type: ignore[arg-type]
        safety=_safety_from_name(safety),
        safety_name=safety,
        time=_time_from_name(time),
        time_name=time,
        tick_ns=values.get("tick_ns"),  # type: ignore[arg-type]
        share_group=values.get("share_group"),  # type: ignore[arg-type]
        limits=tuple(limits),
    )


def parse_fn_caps_page(header: str, lines: list[str]) -> FnCapsPage:
    """Parse a whole ``caps fn`` page: the header data (``count=<n>
    [next=<index>]``) and its continuation lines."""
    f = Fields("caps fn", header, ("count",), ("next",))
    count = f.dec("count", U32)
    raw_next = f.opt("next")
    next_index = None if raw_next is None else f.dec_of("next", raw_next, U32)
    if count != len(lines):
        raise ParseError(
            f"caps fn header announced {count} rows but {len(lines)} lines were read"
        )
    return FnCapsPage(rows=[parse_fn_caps_row(line) for line in lines], next=next_index)


# ----------------------------------------------------------------- map fn


@dataclass(frozen=True)
class FnSignalPin:
    """One signal of a function instance and the pin it is wired to
    (``tx=GP9`` in a ``map fn`` row)."""

    #: The signal name of the kind (``tx``, ``rx``, ``out``, ...).
    signal: str
    #: The GP number of the pin.
    pin: int


@dataclass(frozen=True)
class FnInstance:
    """One row of ``map fn``: one function instance of the map the device
    runs."""

    #: The instance id (``fn=``), the name the map gave it.
    id: str
    kind: FnKind
    #: The signals with their pins, in the order of the map.
    signals: tuple[FnSignalPin, ...]
    #: Whether the instance is running (``running=1``).
    running: bool
    #: The stored ``autostart`` setting; ``None`` when the row does not carry
    #: the key.
    autostart: bool | None = None
    #: The stored ``period_ns`` setting (0 is "unset"); ``None`` when the row
    #: does not carry the key.
    period_ns: int | None = None
    #: The stored ``buf`` setting in kilobytes (0 is "unset"); ``None`` when
    #: the row does not carry the key.
    buf: int | None = None

    def pin_of(self, signal: str) -> int | None:
        """The pin of the signal ``signal``, if the instance has it."""
        for s in self.signals:
            if s.signal == signal:
                return s.pin
        return None


@dataclass(frozen=True)
class FnInstancePage:
    """One page of ``map fn``."""

    rows: list[FnInstance]
    #: The index to give ``map fn <from>`` for the next page; ``None`` on the
    #: last page.
    next: int | None


def parse_fn_instance_row(line: str) -> FnInstance:
    """Parse one ``map fn`` row: ``fn=<id> kind=<kind> <signal>=GP<n>...
    running=<0|1> [autostart=<0|1>] [period_ns=<n>] [buf=<kb>]``. The row has
    this shape or it is a protocol violation: ``fn=`` and ``kind=`` first, a
    pin for every signal in between, then ``running=`` and the settings the
    kind has or holds (each at most once). A key that is not on the row stays
    ``None``."""
    text = line.strip()

    def err(msg: str) -> ParseError:
        return ParseError(f"{msg} in map fn row: {text}")

    pairs: list[tuple[str, str]] = []
    for token in text.split():
        key, sep, value = token.partition("=")
        if not sep:
            raise err("token without '='")
        pairs.append((key, value))
    if not pairs or pairs[0][0] != "fn" or not pairs[0][1]:
        raise err("missing fn= first")
    if len(pairs) < 2 or pairs[1][0] != "kind" or not pairs[1][1]:
        raise err("missing kind= second")
    signals: list[FnSignalPin] = []
    running: bool | None = None
    autostart: bool | None = None
    period_ns: int | None = None
    buf: int | None = None
    for key, value in pairs[2:]:
        if running is not None:
            # After ``running=`` only the settings follow, each once.
            if key == "autostart" and autostart is None:
                if value not in ("0", "1"):
                    raise err("autostart= is not 0 or 1")
                autostart = value == "1"
            elif key == "period_ns" and period_ns is None:
                period_ns = _row_u32(value, key, err)
            elif key == "buf" and buf is None:
                buf = _row_u32(value, key, err)
            else:
                raise err("token after running= is not a setting, or is repeated")
            continue
        if key == "running":
            if value not in ("0", "1"):
                raise err("running= is not 0 or 1")
            running = value == "1"
            continue
        match = _GP_PIN.fullmatch(value)
        pin = int(match.group(1)) if match else 32
        if pin >= 32 or not VALID_DIO_MASK & (1 << pin):
            raise err("signal value is not a pin GP<n>")
        signals.append(FnSignalPin(signal=key, pin=pin))
    if running is None:
        raise err("missing running=")
    return FnInstance(
        id=pairs[0][1],
        kind=fn_kind_from_name(pairs[1][1]),
        signals=tuple(signals),
        running=running,
        autostart=autostart,
        period_ns=period_ns,
        buf=buf,
    )


def _row_u32(value: str, key: str, err: Callable[[str], ParseError]) -> int:
    """The u32 decimal of a ``map fn`` setting: digits only."""
    if not _ROW_DECIMAL.fullmatch(value) or int(value) > U32:
        raise err(f"{key}= is not a u32 number")
    return int(value)


def parse_fn_instance_page(header: str, lines: list[str]) -> FnInstancePage:
    """Parse a whole ``map fn`` page: the header data (``count=<n>
    [next=<index>]``) and its continuation lines."""
    f = Fields("map fn", header, ("count",), ("next",))
    count = f.dec("count", U32)
    raw_next = f.opt("next")
    next_index = None if raw_next is None else f.dec_of("next", raw_next, U32)
    if count != len(lines):
        raise ParseError(
            f"map fn header announced {count} rows but {len(lines)} lines were read"
        )
    return FnInstancePage(
        rows=[parse_fn_instance_row(line) for line in lines], next=next_index
    )


# -------------------------------------------------------------- map usage


@dataclass(frozen=True)
class KindUsage:
    """One row of ``map usage``: what is left of one kind next to the current
    map."""

    kind: FnKind
    #: Instances of the kind the allocator would still accept.
    left: int
    #: Kilobytes of function buffer in use.
    buf_used: int
    #: Kilobytes of function buffer in total.
    buf_total: int


def parse_map_usage(header: str, lines: list[str]) -> list[KindUsage]:
    """Parse a ``map usage`` answer: the header data and its rows."""
    count = require_count(header)
    if count != len(lines):
        raise ParseError(
            f"map usage header announced {count} rows but {len(lines)} lines were read"
        )
    rows = []
    for line in lines:
        f = Fields(
            "map usage row", line.strip(), ("kind", "left", "buf_used", "buf_total")
        )
        rows.append(
            KindUsage(
                kind=fn_kind_from_name(f.raw("kind")),
                left=f.dec("left", U32),
                buf_used=f.dec("buf_used", U32),
                buf_total=f.dec("buf_total", U32),
            )
        )
    return rows


# ------------------------------------------------------------ map drafts


class FnChange(str, Enum):
    """What ``map commit`` did to one function instance (``state=`` of a
    row)."""

    ADDED = "added"
    CHANGED = "changed"
    UNCHANGED = "unchanged"
    REMOVED = "removed"


@dataclass(frozen=True)
class MapChange:
    """One row of a successful ``map commit``."""

    #: The instance id.
    function: str
    change: FnChange


def parse_map_commit(header: str, lines: list[str]) -> list[MapChange]:
    """Parse a ``map commit`` answer: the header data and its ``fn=<id>
    state=<..>`` rows."""
    count = require_count(header)
    if count != len(lines):
        raise ParseError(
            f"map commit header announced {count} rows but {len(lines)} lines were read"
        )
    rows = []
    for line in lines:
        f = Fields("map commit row", line.strip(), ("fn", "state"))
        try:
            change = FnChange(f.raw("state"))
        except ValueError:
            raise f.invalid("state") from None
        rows.append(MapChange(function=f.raw("fn"), change=change))
    return rows


def map_stage_lines(draft: str) -> list[str]:
    """The ``map stage`` command lines for a draft: the count line, then the
    rows. The draft is the text of a map file in the form the device reads
    (docs/20-pin-map.md section 8.2): items separated by ``;`` or by line
    breaks, for example ``version=3;[pins];GP0=dir=out;;[fn.pwm0];kind=pwm;
    pin=GP7``. An empty item (a blank line of the file) is kept: it separates
    sections. Items are packed into rows of at most 200 bytes and never split
    across rows. Trailing empty items are dropped."""
    items = [item.strip() for item in re.split(r"[;\n]", draft)]
    while items and items[-1] == "":
        items.pop()
    if not items:
        raise InvalidArgumentError("a map draft needs at least one item")
    for item in items:
        if len(item.encode("utf-8")) > STAGE_ITEM_MAX_BYTES or _CONTROL.search(item):
            raise InvalidArgumentError(
                f"map draft item is longer than {STAGE_ITEM_MAX_BYTES} bytes "
                f"or has a control character: {item}"
            )
    return stage_lines(items)


# ----------------------------------------------------------------- pwm


@dataclass(frozen=True)
class PwmSet:
    """The keys of ``pwm set <id> [freq_hz=<n>] [duty_pct=<d>|pulse_us=<d>]``;
    the device wants at least one. ``duty_pct`` and ``pulse_us`` are
    exclusive."""

    #: Frequency in whole Hz (9 to 25,000,000).
    freq_hz: int | None = None
    #: Duty in percent, up to 6 decimals.
    duty_pct: float | None = None
    #: High time in microseconds, up to 3 decimals.
    pulse_us: float | None = None


@dataclass(frozen=True)
class PwmSetResult:
    """The answer of ``pwm set``: what was asked for and what the divider
    gives."""

    #: The level asked for, in the unit of the key that was given.
    requested: float
    #: The level the counter really makes, in the same unit.
    actual: float
    #: ``actual - requested``.
    error: float
    #: Steps of one period.
    steps: int
    #: Length of one step in nanoseconds.
    step_ns: int
    #: The frequency the divider really makes, in Hz.
    freq_hz: float


def pwm_set_command(fn_id: str, spec: PwmSet) -> str:
    cmd = f"pwm set {check_fn_id(fn_id)}"
    # A `pwm set` with no key is not a command the device accepts
    # (`ERR BAD_PARAM`); refuse it before sending (SPEC-P4-INST-011 AC1).
    if spec.freq_hz is None and spec.duty_pct is None and spec.pulse_us is None:
        raise InvalidArgumentError(
            "pwm set needs at least one of freq_hz, duty_pct and pulse_us"
        )
    if spec.duty_pct is not None and spec.pulse_us is not None:
        raise InvalidArgumentError("duty_pct and pulse_us are exclusive")
    if spec.freq_hz is not None:
        cmd += f" freq_hz={check_uint('freq_hz', spec.freq_hz, U32)}"
    if spec.duty_pct is not None:
        cmd += f" duty_pct={decimal_text('duty_pct', spec.duty_pct)}"
    if spec.pulse_us is not None:
        cmd += f" pulse_us={decimal_text('pulse_us', spec.pulse_us)}"
    return cmd


def parse_pwm_set(data: str) -> PwmSetResult:
    """Parse the ``pwm set`` answer."""
    f = Fields(
        "pwm set",
        data,
        ("requested", "actual", "error", "steps", "step_ns", "freq_hz"),
    )
    return PwmSetResult(
        requested=f.number("requested"),
        actual=f.number("actual"),
        error=f.number("error"),
        steps=f.dec("steps", U32),
        step_ns=f.dec("step_ns", U32),
        freq_hz=f.number("freq_hz"),
    )


# --------------------------------------------------------------- servo


@dataclass(frozen=True)
class ServoTarget:
    """Where a servo goes: a pulse width in microseconds or an angle in
    degrees (exclusive keys; give exactly one)."""

    pulse_us: float | None = None
    angle_deg: float | None = None


@dataclass(frozen=True)
class ServoSpeed:
    """How fast a servo moves (``servo move``); the unit follows the target
    (give exactly one)."""

    us_per_s: float | None = None
    deg_per_s: float | None = None


@dataclass(frozen=True)
class ServoSetResult:
    """The answer of ``servo set``."""

    requested: float
    actual: float
    error: float
    #: The pulse width in microseconds; the device adds it to the answer of an
    #: angle request.
    pulse_us: float | None


def _servo_target_args(target: ServoTarget) -> str:
    if (target.pulse_us is None) == (target.angle_deg is None):
        raise InvalidArgumentError(
            "a servo target is exactly one of pulse_us and angle_deg"
        )
    if target.pulse_us is not None:
        return f"pulse_us={decimal_text('pulse_us', target.pulse_us)}"
    assert target.angle_deg is not None
    return f"angle_deg={decimal_text('angle_deg', target.angle_deg)}"


def servo_set_command(fn_id: str, target: ServoTarget) -> str:
    return f"servo set {check_fn_id(fn_id)} {_servo_target_args(target)}"


def servo_move_command(fn_id: str, target: ServoTarget, speed: ServoSpeed) -> str:
    if (speed.us_per_s is None) == (speed.deg_per_s is None):
        raise InvalidArgumentError(
            "a servo speed is exactly one of us_per_s and deg_per_s"
        )
    if speed.us_per_s is not None:
        s = f"speed_us_per_s={decimal_text('speed_us_per_s', speed.us_per_s)}"
    else:
        assert speed.deg_per_s is not None
        s = f"speed_deg_per_s={decimal_text('speed_deg_per_s', speed.deg_per_s)}"
    return f"servo move {check_fn_id(fn_id)} {_servo_target_args(target)} {s}"


def parse_servo_set(data: str) -> ServoSetResult:
    """Parse the ``servo set`` answer."""
    f = Fields("servo set", data, ("requested", "actual", "error"), ("pulse_us",))
    pulse = f.opt("pulse_us")
    return ServoSetResult(
        requested=f.number("requested"),
        actual=f.number("actual"),
        error=f.number("error"),
        pulse_us=None if pulse is None else f.number_of("pulse_us", pulse),
    )


# ----------------------------------------------------------- clock output


class ClkMode(str, Enum):
    """How ``clk set`` makes the frequency (``mode=``): an integer divisor
    (``nearest``) or a fractional one (closer in the mean, with jitter)."""

    NEAREST = "nearest"
    FRACTIONAL = "fractional"


@dataclass(frozen=True)
class ClkSet:
    """The keys of ``clk set <id> [freq_hz=<f>] [duty_pct=<d>] [mode=..]``;
    the device wants at least one."""

    #: Frequency in Hz, up to 3 decimals (0.5 to clk_sys / 5).
    freq_hz: float | None = None
    #: Duty in percent, up to 6 decimals.
    duty_pct: float | None = None
    mode: ClkMode | None = None


@dataclass(frozen=True)
class ClkSetResult:
    """The answer of ``clk set``."""

    #: The frequency asked for, in Hz.
    requested: float
    #: The frequency the program makes, in Hz.
    actual: float
    #: Difference in parts per million.
    error_ppm: float
    #: Peak-to-peak jitter in clk_sys cycles.
    jitter_cycles: int


@dataclass(frozen=True)
class ClkStart:
    """The arguments of ``clk start <ids> [pulses=<n>]
    [phase_deg=<d>[,<d>...]]``."""

    #: The number of pulses of a ``clk_count`` instance.
    pulses: int | None = None
    #: One phase in degrees (0 to 360) for each instance, or none.
    phase_deg: tuple[float, ...] = ()


_E = TypeVar("_E", bound=Enum)


def choice(what: str, value: object, enum_type: type[_E]) -> _E:
    """The member of ``enum_type`` for ``value`` (a member or its wire word);
    anything else is an :class:`~tcapi.errors.InvalidArgumentError`."""
    try:
        return enum_type(value)
    except ValueError:
        words = ", ".join(str(m.value) for m in enum_type)
        raise InvalidArgumentError(f"{what} `{value}` is none of {words}") from None


def clk_set_command(fn_id: str, spec: ClkSet) -> str:
    cmd = f"clk set {check_fn_id(fn_id)}"
    # A `clk set` with no key is `ERR BAD_PARAM` on the device; refuse it
    # before sending (SPEC-P4-INST-011 AC1).
    if spec.freq_hz is None and spec.duty_pct is None and spec.mode is None:
        raise InvalidArgumentError(
            "clk set needs at least one of freq_hz, duty_pct and mode"
        )
    if spec.freq_hz is not None:
        cmd += f" freq_hz={decimal_text('freq_hz', spec.freq_hz)}"
    if spec.duty_pct is not None:
        cmd += f" duty_pct={decimal_text('duty_pct', spec.duty_pct)}"
    if spec.mode is not None:
        cmd += f" mode={choice('clk mode', spec.mode, ClkMode).value}"
    return cmd


def clk_start_command(ids: list[str], start: ClkStart) -> str:
    cmd = f"clk start {fn_id_list(ids)}"
    if start.pulses is not None:
        cmd += f" pulses={check_uint('pulses', start.pulses, U32)}"
    if start.phase_deg:
        phases = ",".join(decimal_text("phase_deg", p) for p in start.phase_deg)
        cmd += f" phase_deg={phases}"
    return cmd


def parse_clk_set(data: str) -> ClkSetResult:
    """Parse the ``clk set`` answer."""
    f = Fields("clk set", data, ("requested", "actual", "error_ppm", "jitter_cycles"))
    return ClkSetResult(
        requested=f.number("requested"),
        actual=f.number("actual"),
        error_ppm=f.number("error_ppm"),
        jitter_cycles=f.dec("jitter_cycles", U32),
    )


# ------------------------------------------------------- shift registers


class ShiftBitOrder(str, Enum):
    """Which end of the value the first bit on the wire is (``bit_order=``)."""

    MSB_FIRST = "msb_first"
    LSB_FIRST = "lsb_first"


class ClockIdle(str, Enum):
    """The level the clock rests at (``clk_idle=``)."""

    LOW = "low"
    HIGH = "high"


class SampleEdge(str, Enum):
    """The clock edge at which the part shifts (``sample_edge=``)."""

    RISING = "rising"
    FALLING = "falling"


class ActiveLevel(str, Enum):
    """The side a control line is active on (``latch_polarity=``,
    ``oe_polarity=``, ``clear_polarity=``)."""

    ACTIVE_LOW = "active_low"
    ACTIVE_HIGH = "active_high"


class LatchMode(str, Enum):
    """How an output register takes the shifted bits (``latch_mode=``)."""

    PULSE_AFTER = "pulse_after"
    LEVEL_TRANSPARENT = "level_transparent"
    NONE = "none"


@dataclass(frozen=True)
class ShiftCfg:
    """The keys of ``shift cfg <id> [<key>=<value>...]``. A key left out is
    not changed; no key at all asks for the current configuration."""

    #: Width of the register or chain, 1 to 512.
    bits: int | None = None
    bit_order: ShiftBitOrder | None = None
    clk_idle: ClockIdle | None = None
    sample_edge: SampleEdge | None = None
    #: Requested clock in Hz, 100 to 10,000,000.
    clk_freq_hz: int | None = None
    #: The first bit is on the wire before the first clock edge.
    preload: bool | None = None
    latch_polarity: ActiveLevel | None = None
    #: Width of the latch pulse in clk_sys cycles.
    latch_width_cycles: int | None = None
    #: Cycles from the latch to the first clock (input) or from the last clock
    #: to the latch (output).
    latch_to_clock_cycles: int | None = None
    #: Output registers only.
    latch_mode: LatchMode | None = None
    #: Output registers only.
    oe_polarity: ActiveLevel | None = None
    #: Output registers only.
    clear_polarity: ActiveLevel | None = None


@dataclass(frozen=True)
class ShiftConfig:
    """The configuration a ``shift cfg`` answers: the values in effect."""

    bits: int
    bit_order: ShiftBitOrder
    clk_idle: ClockIdle
    sample_edge: SampleEdge
    #: The clock that was asked for.
    clk_freq_hz: int
    #: The clock the divider really makes.
    actual_hz: int
    preload: bool
    latch_polarity: ActiveLevel
    #: The latch width the program really keeps, in clk_sys cycles.
    latch_width_cycles: int
    latch_to_clock_cycles: int
    #: Output registers only.
    latch_mode: LatchMode | None
    #: Output registers only.
    oe_polarity: ActiveLevel | None
    #: Output registers only.
    clear_polarity: ActiveLevel | None


def shift_cfg_command(fn_id: str, cfg: ShiftCfg) -> str:
    cmd = f"shift cfg {check_fn_id(fn_id)}"
    if cfg.bits is not None:
        cmd += f" bits={check_uint('bits', cfg.bits, U16)}"
    if cfg.bit_order is not None:
        cmd += f" bit_order={choice('bit_order', cfg.bit_order, ShiftBitOrder).value}"
    if cfg.clk_idle is not None:
        cmd += f" clk_idle={choice('clk_idle', cfg.clk_idle, ClockIdle).value}"
    if cfg.sample_edge is not None:
        cmd += (
            f" sample_edge={choice('sample_edge', cfg.sample_edge, SampleEdge).value}"
        )
    if cfg.clk_freq_hz is not None:
        cmd += f" clk_freq_hz={check_uint('clk_freq_hz', cfg.clk_freq_hz, U32)}"
    if cfg.preload is not None:
        cmd += f" preload={'true' if cfg.preload else 'false'}"
    if cfg.latch_polarity is not None:
        level = choice("latch_polarity", cfg.latch_polarity, ActiveLevel)
        cmd += f" latch_polarity={level.value}"
    if cfg.latch_width_cycles is not None:
        width = check_uint("latch_width_cycles", cfg.latch_width_cycles, U32)
        cmd += f" latch_width_cycles={width}"
    if cfg.latch_to_clock_cycles is not None:
        cycles = check_uint("latch_to_clock_cycles", cfg.latch_to_clock_cycles, U32)
        cmd += f" latch_to_clock_cycles={cycles}"
    if cfg.latch_mode is not None:
        cmd += f" latch_mode={choice('latch_mode', cfg.latch_mode, LatchMode).value}"
    if cfg.oe_polarity is not None:
        cmd += (
            f" oe_polarity={choice('oe_polarity', cfg.oe_polarity, ActiveLevel).value}"
        )
    if cfg.clear_polarity is not None:
        level = choice("clear_polarity", cfg.clear_polarity, ActiveLevel)
        cmd += f" clear_polarity={level.value}"
    return cmd


def parse_shift_config(data: str) -> ShiftConfig:
    """Parse the ``shift cfg`` answer."""
    f = Fields(
        "shift cfg",
        data,
        (
            "bits",
            "bit_order",
            "clk_idle",
            "sample_edge",
            "clk_freq_hz",
            "actual_hz",
            "preload",
            "latch_polarity",
            "latch_width_cycles",
            "latch_to_clock_cycles",
        ),
        ("latch_mode", "oe_polarity", "clear_polarity"),
    )

    def named(key: str, raw: str, enum_type: type[_E]) -> _E:
        try:
            return enum_type(raw)
        except ValueError:
            raise f.invalid(key) from None

    def optional(key: str, enum_type: type[_E]) -> _E | None:
        raw = f.opt(key)
        return None if raw is None else named(key, raw, enum_type)

    return ShiftConfig(
        bits=f.dec("bits", U16),
        bit_order=named("bit_order", f.raw("bit_order"), ShiftBitOrder),
        clk_idle=named("clk_idle", f.raw("clk_idle"), ClockIdle),
        sample_edge=named("sample_edge", f.raw("sample_edge"), SampleEdge),
        clk_freq_hz=f.dec("clk_freq_hz", U32),
        actual_hz=f.dec("actual_hz", U32),
        preload=f.boolean("preload"),
        latch_polarity=named("latch_polarity", f.raw("latch_polarity"), ActiveLevel),
        latch_width_cycles=f.dec("latch_width_cycles", U32),
        latch_to_clock_cycles=f.dec("latch_to_clock_cycles", U32),
        latch_mode=optional("latch_mode", LatchMode),
        oe_polarity=optional("oe_polarity", ActiveLevel),
        clear_polarity=optional("clear_polarity", ActiveLevel),
    )


@dataclass(frozen=True)
class ShiftValue:
    """The value of a shift register: ``shift get``."""

    #: Width of the value in bits.
    bits: int
    #: The value, big endian, as many bytes as the digits the device sent need
    #: (a leading zero pads an odd count).
    value: bytes
    #: An output register's answer comes from the shadow the host last set
    #: (``source=shadow``), not from the pins.
    shadow: bool


def parse_shift_value(data: str) -> ShiftValue:
    """Parse the ``shift get`` answer."""
    f = Fields("shift get", data, ("bits", "value"), ("source",))
    source = f.opt("source")
    if source is not None and source != "shadow":
        raise f.invalid("source")
    return ShiftValue(
        bits=f.dec("bits", U16),
        value=parse_hex_word("shift get value", f.raw("value")),
        shadow=source == "shadow",
    )


@dataclass(frozen=True)
class ShiftStart:
    """The keys of ``shift start <id> [period_us=<n>]
    [notify_on_change=<bool>] [stable_reads=<n>]``."""

    #: Period of a periodic capture in microseconds (100 to 20,000,000).
    period_us: int | None = None
    #: Report a change as ``! SHIFT_CHANGE`` instead of keeping every sample.
    notify_on_change: bool | None = None
    #: Equal reads in a row before a change is reported (1 to 255).
    stable_reads: int | None = None


def shift_start_command(fn_id: str, start: ShiftStart) -> str:
    cmd = f"shift start {check_fn_id(fn_id)}"
    if start.period_us is not None:
        cmd += f" period_us={check_uint('period_us', start.period_us, U32)}"
    if start.notify_on_change is not None:
        cmd += f" notify_on_change={'true' if start.notify_on_change else 'false'}"
    if start.stable_reads is not None:
        cmd += f" stable_reads={check_uint('stable_reads', start.stable_reads, U16)}"
    return cmd


def shift_set_command(fn_id: str, bits: int | None, value: bytes) -> str:
    cmd = f"shift set {check_fn_id(fn_id)}"
    digits = hex_word("shift set value", value)[2:]
    if bits is not None:
        cmd += f" bits={check_uint('bits', bits, U16)}"
        # The device takes at most ceil(bits / 4) digits, and the bytes of a width that is
        # not a multiple of 8 carry leading zero digits: drop them. A digit that is not zero
        # stays, so a value wider than ``bits`` is refused by the device, not cut here.
        want = max(-(-bits // 4), 1)
        extra = max(len(digits) - want, 0)
        zeros = len(digits[:extra]) - len(digits[:extra].lstrip("0"))
        digits = digits[zeros:]
    return f"{cmd} value=0x{digits}"


@dataclass(frozen=True)
class ShiftSample:
    """One sample of a periodic capture (``shift read``)."""

    #: Width of the sample in bits.
    bits: int
    #: The sample, big endian.
    value: bytes
    #: Time of the capture in device ticks.
    ticks: int
    #: The number of the period the sample was taken in; a gap is a lost
    #: period.
    period: int


@dataclass(frozen=True)
class ShiftRead:
    """The answer of ``shift read``."""

    samples: list[ShiftSample] = field(default_factory=list)
    #: Periods lost since the last read (ring full, capture still busy).
    overflow: int = 0
    #: The hardware stopped the capture (``fault=hw``).
    fault_hw: bool = False


def parse_shift_read(header: str, lines: list[str]) -> ShiftRead:
    """Parse a ``shift read`` answer: the header data and its sample rows."""
    f = Fields("shift read", header, ("count", "overflow"), ("fault",))
    fault = f.opt("fault")
    if fault is not None and fault != "hw":
        raise f.invalid("fault")
    count = f.dec("count", U32)
    if count != len(lines):
        raise ParseError(
            f"shift read header announced {count} samples but {len(lines)} lines were read"
        )
    samples = []
    for line in lines:
        r = Fields("shift read row", line.strip(), ("bits", "value", "t", "k"))
        samples.append(
            ShiftSample(
                bits=r.dec("bits", U16),
                value=parse_hex_word("shift read value", r.raw("value")),
                ticks=r.dec("t", U64),
                period=r.dec("k", U64),
            )
        )
    return ShiftRead(
        samples=samples, overflow=f.dec("overflow", U32), fault_hw=fault == "hw"
    )


# ------------------------------------------------------------- events


def parse_shift_change(rest: str) -> ShiftChange:
    """Parse the fields of a ``! SHIFT_CHANGE`` event (after the name)."""
    f = Fields("SHIFT_CHANGE event", rest, ("fn", "value", "changed", "t"))
    return ShiftChange(
        function=f.raw("fn"),
        value=parse_hex_word("SHIFT_CHANGE value", f.raw("value")),
        changed=parse_hex_word("SHIFT_CHANGE changed", f.raw("changed")),
        ticks=f.dec("t", U64),
    )


def parse_fn_only_event(ctx: str, rest: str) -> str:
    """Parse the fields of an event that only names its instance (``!
    CLK_DONE fn=<id>``, ``! SERVO_DONE fn=<id>``, ``! UART_TX_DONE
    fn=<id>``)."""
    return Fields(ctx, rest, ("fn",)).raw("fn")


__all__ = [
    "FN_ID_MAX_CHARS",
    "KNOWN_FN_KINDS",
    "ActiveLevel",
    "ClkMode",
    "ClkSet",
    "ClkSetResult",
    "ClkStart",
    "ClockIdle",
    "FnCaps",
    "FnCapsPage",
    "FnChange",
    "FnInstance",
    "FnInstancePage",
    "FnKind",
    "FnSafety",
    "FnSignalPin",
    "FnTime",
    "KindUsage",
    "LatchMode",
    "MapChange",
    "PwmSet",
    "PwmSetResult",
    "RunState",
    "SampleEdge",
    "ServoSetResult",
    "ServoSpeed",
    "ServoTarget",
    "ShiftBitOrder",
    "ShiftCfg",
    "ShiftConfig",
    "ShiftRead",
    "ShiftSample",
    "ShiftStart",
    "ShiftValue",
    "bytes_to_hex",
    "check_fn_id",
    "check_uint",
    "choice",
    "clk_set_command",
    "clk_start_command",
    "fn_id_list",
    "fn_kind_from_name",
    "hex_word",
    "map_stage_lines",
    "parse_clk_set",
    "parse_fn_caps_page",
    "parse_fn_caps_row",
    "parse_fn_instance_page",
    "parse_fn_instance_row",
    "parse_fn_only_event",
    "parse_hex_word",
    "parse_map_commit",
    "parse_map_usage",
    "parse_pwm_set",
    "parse_run_state",
    "parse_servo_set",
    "parse_shift_change",
    "parse_shift_config",
    "parse_shift_read",
    "parse_shift_value",
    "pwm_set_command",
    "servo_move_command",
    "servo_set_command",
    "shift_cfg_command",
    "shift_set_command",
    "shift_start_command",
]
