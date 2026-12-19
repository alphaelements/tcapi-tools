"""Replays the golden transcripts (``protocol/golden/*.txt``) through the typed
:class:`~tcapi.connection.Connection` methods (mirrors
``sdk/rust/src/golden_api.rs``).

For every ``>`` request the test finds the typed method that expresses it
(:func:`dispatch`), calls it against a fake device that answers with the
transcript's recorded response, and checks that

* the method put the same command on the wire (modulo spelling: case, number
  base, the order of ``key=value`` words), and
* the typed result agrees with the response (``OK`` returns, ``ERR NAME`` raises
  the matching typed error).

A request the SDK refuses locally (``InvalidArgumentError``, nothing sent) is
accepted only where the transcript records an ``ERR`` answer.

Nothing is skipped silently. A request that no typed method is found for fails
the test, with two exceptions that are decided by the transcript and not by the
harness: ``subscribe`` is owned by the SDK (it switches the stream on and off by
itself and refuses the raw command), and a request the device answered ``ERR
UNKNOWN_CMD`` is not a command at all. A request the typed API cannot spell by
design (a key without a field, two exclusive keys, a number outside the field's
width) is accepted only where the device refused it too, and is counted by
reason.

The pushed events of the transcripts (``< ! ...`` lines) are decoded to typed
events, and the codec vectors of ``xfer-events.txt`` are checked byte by byte.
"""

from __future__ import annotations

import contextlib
import re
from collections import deque
from collections.abc import Callable
from decimal import Decimal

import pytest

from tcapi import protocol
from tcapi.bus import (
    NO_TARGET,
    BurstLoss,
    BurstLossError,
    BurstLossKind,
    BurstReceiver,
    BusTarget,
    CsPolarity,
    I2cCfg,
    SeqEnd,
    SeqLoop,
    SeqOp,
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
    parse_burst_done,
)
from tcapi.connection import Connection
from tcapi.errors import (
    InvalidArgumentError,
    ParseError,
    SdkError,
    from_error_lines,
)
from tcapi.instance import (
    ActiveLevel,
    ClkMode,
    ClkSet,
    ClkStart,
    ClockIdle,
    LatchMode,
    PwmSet,
    SampleEdge,
    ServoSpeed,
    ServoTarget,
    ShiftBitOrder,
    ShiftCfg,
    ShiftStart,
    map_stage_lines,
)
from tcapi.stream import base64_decode, decode_ts_payload
from tcapi.types import (
    BurstBlock,
    BurstDone,
    ClkDoneEvent,
    EdgeMode,
    EventBlock,
    FailsafeEvent,
    PatternDoneEvent,
    PatternMode,
    PatternStep,
    PatternTimeoutEvent,
    SeqDone,
    ServoDoneEvent,
    ShiftBlock,
    ShiftChange,
    UartRx,
    UartTxDoneEvent,
)

from .fake_port import FakePort
from .golden import GOLDEN_DIR, all_golden_files, parse_file
from .golden import GOLDEN_FILES as CORE_GOLDEN_FILES
from .test_golden import replay_through_transport, replayable

#: Every transcript of ``protocol/golden``, the 25 the Rust replay reads.
GOLDEN_FILES = tuple(all_golden_files())

U8 = 0xFF
U16 = 0xFFFF
U32 = 0xFFFFFFFF
U64 = 0xFFFFFFFFFFFFFFFF


def golden_text(name: str) -> str:
    return (GOLDEN_DIR / f"{name}.txt").read_text()


class Exchange:
    def __init__(self, at: str, request: str, response: list[str]) -> None:
        self.at = at
        self.request = request
        self.response = response


def exchanges() -> list[Exchange]:
    """Pair every ``>`` request with the response that follows it. Events ahead
    of the response (the ``! TS`` of a ``subscribe off``) are passed over;
    directives are not part of a response and end the search, and a request
    without a response (silence cases) is dropped."""
    out: list[Exchange] = []
    for name in GOLDEN_FILES:
        lines = golden_text(name).split("\n")
        i = 0
        while i < len(lines):
            if not lines[i].startswith("> "):
                i += 1
                continue
            request = lines[i][2:]
            at = f"{name}.txt:{i + 1}"
            i += 1
            while i < len(lines) and lines[i].startswith("< ! "):
                i += 1
            response: list[str] = []
            if i < len(lines) and (
                lines[i].startswith("< OK") or lines[i].startswith("< ERR ")
            ):
                response.append(lines[i][2:])
                i += 1
                while i < len(lines) and lines[i].startswith("<   "):
                    response.append(lines[i][2:])
                    i += 1
            if response:
                out.append(Exchange(at, request, response))
    return out


# --- numbers ---

_UINT = re.compile(r"0[xX][0-9a-fA-F]+|[0-9]+")
_DECIMAL = re.compile(r"-?[0-9]+(\.[0-9]+)?")
_HEX_DIGITS = re.compile(r"0x([0-9a-f]+)")


def uint(token: str) -> int | None:
    """Digits only: decimal, or ``0x`` hex. No sign, no fraction."""
    if not _UINT.fullmatch(token):
        return None
    return int(token, 16) if token[1:2] in ("x", "X") else int(token)


def num32(token: str) -> int | None:
    n = uint(token)
    return n if n is not None and n <= U32 else None


def decimal(token: str) -> float | None:
    """``[-]digits[.digits]``: what the typed decimal fields write back."""
    return float(token) if _DECIMAL.fullmatch(token) else None


# --- spelling ---


def _shortest(text: str) -> str:
    out = format(Decimal(repr(float(text))), "f")
    return out.rstrip("0").rstrip(".") if "." in out else out


def canon_piece(piece: str) -> str:
    """Spelling-independent form of one word: numbers in decimal (a ``0x``
    number wider than 64 bits keeps its hex digits without leading zeros),
    decimals in the shortest form."""
    n = uint(piece)
    if n is not None and n <= U64:
        return str(n)
    m = _HEX_DIGITS.fullmatch(piece)
    if m is not None:
        return "0x" + m.group(1).lstrip("0")
    if re.fullmatch(r"-?[0-9]+\.[0-9]+", piece):
        return _shortest(piece)
    return piece


def canon(line: str) -> str:
    """Spelling-independent form of a command line: lower case, numbers
    normalised, the ``key=value`` words in a fixed order (except in sequences,
    where the order of the words is the order of the operations), and the
    ignored repeat of ``pattern run once`` dropped."""
    lower = line.lower()
    words = [
        "".join(
            part if part in ("=", ":", ",") else canon_piece(part)
            for part in re.split(r"([=:,])", word)
        )
        for word in lower.split()
    ]
    if words[:3] == ["pattern", "run", "once"]:
        words = words[:3]
    if not lower.startswith(("bus seq run", "bus seq add")):
        keyed = iter(sorted(w for w in words if "=" in w))
        words = [next(keyed) if "=" in w else w for w in words]
    return " ".join(words)


def test_canon_ignores_spelling_but_not_values():
    assert canon("PING 0xFFFFFFFF") == canon("ping 4294967295")
    assert canon("pattern add 0x1:5 0x2:0xa") == canon("pattern add 1:5 2:10")
    assert canon("pattern run once 3") == canon("pattern run once")
    assert canon("write 0x1 0x1") != canon("write 0x1 0x3")
    assert canon("pattern run loop 3") != canon("pattern run loop 4")


def test_canon_orders_keys_numbers_and_decimals_but_not_sequence_operations():
    assert canon("spi cfg s0 hz=0x7a120 mode=1") == canon("spi cfg s0 mode=1 hz=500000")
    assert canon("pwm set led0 duty_pct=50.0 freq_hz=1000") == canon(
        "pwm set led0 freq_hz=1000 duty_pct=50"
    )
    assert canon("shift set leds0 value=0x00AB") == canon("shift set leds0 value=0xab")
    assert canon("clk start clk0,clk1 phase_deg=0,90") == canon(
        "clk start clk0,clk1 phase_deg=0,90.0"
    )
    assert canon("bus seq run i0 wait ms=1 set pin=1 level=1") != canon(
        "bus seq run i0 set pin=1 level=1 wait ms=1"
    )
    assert canon("spi cfg s0 hz=1") != canon("spi cfg s0 hz=2")


# --- dispatch ---


class Unsupported(Exception):
    """No typed method expresses the request."""


class Unrepresentable(Exception):
    """A typed method exists, but its API cannot spell the request."""


def unrepresentable(why: str) -> Unrepresentable:
    return Unrepresentable(why)


NOT_UNSIGNED = "a value that is not an unsigned number of the width the field has"
NOT_DECIMAL = "a value that is not a decimal number"
NOT_A_CHOICE = "a value that is none of the typed choices"
MISSING_KEY = "an operation without its required key"


class Kv:
    """The ``key=value`` arguments of one command: every token must be one, a
    key at most once, and each is taken by the typed field that has it."""

    def __init__(self, tokens: list[str]) -> None:
        self.pairs: list[tuple[str, str]] = []
        for token in tokens:
            key, sep, value = token.partition("=")
            if not sep:
                raise unrepresentable("an argument that is not key=value")
            if any(k == key for k, _ in self.pairs):
                raise unrepresentable("a key given twice")
            self.pairs.append((key, value))

    def take(self, key: str) -> str | None:
        for at, (k, v) in enumerate(self.pairs):
            if k == key:
                del self.pairs[at]
                return v
        return None

    def uint(self, key: str, maximum: int) -> int | None:
        v = self.take(key)
        if v is None:
            return None
        n = uint(v)
        if n is None or n > maximum:
            raise unrepresentable(NOT_UNSIGNED)
        return n

    def decimal(self, key: str) -> float | None:
        v = self.take(key)
        if v is None:
            return None
        d = decimal(v)
        if d is None:
            raise unrepresentable(NOT_DECIMAL)
        return d

    def choice(self, key: str, choices: dict[str, object]) -> object:
        v = self.take(key)
        if v is None:
            return None
        if v not in choices:
            raise unrepresentable(NOT_A_CHOICE)
        return choices[v]

    def boolean(self, key: str) -> bool | None:
        """``true`` / ``false`` only (the typed field writes nothing else)."""
        return self.choice(key, {"true": True, "false": False})  # type: ignore[return-value]

    def flag(self, key: str) -> bool:
        """``key=1`` as a flag; absent is ``False``."""
        v = self.take(key)
        if v is None:
            return False
        if v == "1":
            return True
        raise unrepresentable("a flag with a value other than 1")

    def hex(self, key: str) -> bytes | None:
        v = self.take(key)
        return None if v is None else hex_bytes(v)

    def finish(self) -> None:
        """Nothing may be left: a key no typed field has is unrepresentable."""
        if self.pairs:
            raise unrepresentable("a key the typed method has no field for")


def hex_bytes(text: str) -> bytes:
    if text == "":
        raise unrepresentable("an empty payload (the typed API omits the key)")
    if len(text) % 2 != 0 or not re.fullmatch(r"[0-9a-fA-F]+", text):
        raise unrepresentable("a payload that is not whole hex bytes")
    return bytes.fromhex(text)


def ids(token: str) -> list[str]:
    return token.split(",")


def need(value, why: str):
    if value is None:
        raise unrepresentable(why)
    return value


def bus_target(kv: Kv) -> BusTarget:
    addr = kv.uint("addr", U16)
    cs = kv.uint("cs", U8)
    if addr is not None and cs is not None:
        raise unrepresentable("addr= and cs= together")
    if addr is not None:
        return BusTarget(addr=addr)
    if cs is not None:
        return BusTarget(cs=cs)
    return NO_TARGET


def level(token: str | None) -> bool:
    if token == "0":
        return False
    if token == "1":
        return True
    raise unrepresentable("a level that is not 0 or 1")


def seq_op(name: str, tokens: list[str]) -> SeqOp:
    """One ``xfer`` / ``wait`` / ... operation of a sequence from its
    ``key=value`` tokens."""
    kv = Kv(tokens)
    op: SeqOp
    if name == "xfer":
        target = bus_target(kv)
        op = SeqXfer(
            target=target,
            tx=kv.hex("tx"),
            rx=kv.uint("rx", U32),
            keep=kv.flag("keep"),
            unstick=kv.flag("unstick"),
        )
    elif name == "wait":
        us = kv.uint("us", U32)
        ms = kv.uint("ms", U32)
        if (us is None) == (ms is None):
            raise unrepresentable("wait without exactly one of us= and ms=")
        op = SeqWait(us=us, ms=ms)
    elif name == "set":
        pin = kv.uint("pin", U8)
        lvl = level(kv.take("level"))
        op = SeqSet(pin=need(pin, MISSING_KEY), level=lvl)
    elif name == "waitpin":
        pin = kv.uint("pin", U8)
        lvl = level(kv.take("level"))
        timeout_ms = kv.uint("timeout_ms", U32)
        op = SeqWaitPin(
            pin=need(pin, MISSING_KEY),
            level=lvl,
            timeout_ms=need(timeout_ms, MISSING_KEY),
        )
    elif name == "repeat":
        op = SeqRepeat(n=need(kv.uint("n", U32), MISSING_KEY))
    elif name == "loop":
        cond = kv.take("until")
        if cond == "ack":
            until: UntilAck | UntilData = UntilAck()
        elif cond is not None:
            parts = cond[4:].split(":") if cond.startswith("data") else [""]
            values = [num32(p) for p in parts]
            if len(parts) != 3 or any(v is None for v in values):
                raise unrepresentable("an until= condition that is not typed")
            until = UntilData(index=values[0], mask=values[1], value=values[2])  # type: ignore[arg-type]
        else:
            raise unrepresentable(MISSING_KEY)
        max_ = kv.uint("max", U32)
        timeout_ms = kv.uint("timeout_ms", U32)
        op = SeqLoop(
            max=need(max_, MISSING_KEY),
            timeout_ms=need(timeout_ms, MISSING_KEY),
            until=until,
        )
    elif name == "end":
        op = SeqEnd()
    else:
        raise unrepresentable("an operation name the typed enum has no variant for")
    kv.finish()
    return op


def seq_ops(tokens: list[str]) -> list[SeqOp]:
    ops: list[SeqOp] = []
    i = 0
    while i < len(tokens):
        name = tokens[i]
        if "=" in name:
            raise unrepresentable("an argument before any operation name")
        j = i + 1
        while j < len(tokens) and "=" in tokens[j]:
            j += 1
        # A word that is not an operation name still starts an operation and
        # `seq_op` refuses it.
        ops.append(seq_op(name, tokens[i + 1 : j]))
        i = j
    return ops


def steps(args: list[str]) -> list[PatternStep] | None:
    out: list[PatternStep] = []
    for a in args:
        parts = a.split(":")
        if len(parts) != 2:
            return None
        out_bits, hold = num32(parts[0]), num32(parts[1])
        if out_bits is None or hold is None:
            return None
        out.append(PatternStep(out_bits=out_bits, hold_ticks=hold))
    return out


Call = tuple[str, Callable[[], object]]

ACTIVE_LEVELS: dict[str, object] = {
    "active_low": ActiveLevel.ACTIVE_LOW,
    "active_high": ActiveLevel.ACTIVE_HIGH,
}

#: The first words of the commands that have typed methods.
VERBS = frozenset(
    [
        "version",
        "caps",
        "info",
        "ping",
        "devnum",
        "read",
        "write",
        "state",
        "map",
        "pattern",
        "ts",
        "xfer",
        "sync",
        "help",
        "wdog",
        "safety",
        "failsafe",
        "outputs",
        "excl",
        "usbsafe",
        "rstinfo",
        "pads",
        "reset",
        "bootsel",
    ]
)


def pwm(conn: Connection, words: list[str]) -> Call:
    sub, fn_id, rest = _split(words)
    if sub == "set" and fn_id is not None:
        kv = Kv(rest)
        freq_hz = kv.uint("freq_hz", U32)
        duty = kv.decimal("duty_pct")
        pulse = kv.decimal("pulse_us")
        if duty is not None and pulse is not None:
            raise unrepresentable("duty_pct= and pulse_us= together")
        kv.finish()
        spec = PwmSet(freq_hz=freq_hz, duty_pct=duty, pulse_us=pulse)
        return "pwm_set", lambda: conn.pwm_set(fn_id, spec)
    if fn_id is not None and not rest:
        if sub == "start":
            return "pwm_start", lambda: conn.pwm_start(ids(fn_id))
        if sub == "stop":
            return "pwm_stop", lambda: conn.pwm_stop(ids(fn_id))
        if sub == "state":
            return "pwm_state", lambda: conn.pwm_state(fn_id)
    raise unrepresentable("a wrong number of arguments")


def _split(words: list[str]) -> tuple[str | None, str | None, list[str]]:
    """``<verb> <sub> <id> <rest...>`` as ``(sub, id, rest)``."""
    sub = words[1] if len(words) > 1 else None
    fn_id = words[2] if len(words) > 2 else None
    return sub, fn_id, words[3:]


def servo(conn: Connection, words: list[str]) -> Call:
    def target(kv: Kv) -> ServoTarget | None:
        p = kv.decimal("pulse_us")
        a = kv.decimal("angle_deg")
        if p is not None and a is not None:
            raise unrepresentable("pulse_us= and angle_deg= together")
        if p is None and a is None:
            return None
        return ServoTarget(pulse_us=p, angle_deg=a)

    sub, fn_id, rest = _split(words)
    if sub == "set" and fn_id is not None:
        kv = Kv(rest)
        t = target(kv)
        kv.finish()
        tt = need(t, "a servo target is required")
        return "servo_set", lambda: conn.servo_set(fn_id, tt)
    if sub == "move" and fn_id is not None:
        kv = Kv(rest)
        t = target(kv)
        us = kv.decimal("speed_us_per_s")
        deg = kv.decimal("speed_deg_per_s")
        if us is not None and deg is not None:
            raise unrepresentable("two speed units together")
        kv.finish()
        if t is None or (us is None and deg is None):
            raise unrepresentable("a servo move needs a target and a speed")
        speed = ServoSpeed(us_per_s=us, deg_per_s=deg)
        return "servo_move", lambda: conn.servo_move(fn_id, t, speed)
    if fn_id is not None and not rest:
        if sub == "release":
            return "servo_release", lambda: conn.servo_release(fn_id)
        if sub == "start":
            return "servo_start", lambda: conn.servo_start(ids(fn_id))
        if sub == "stop":
            return "servo_stop", lambda: conn.servo_stop(ids(fn_id))
        if sub == "state":
            return "servo_state", lambda: conn.servo_state(fn_id)
    raise unrepresentable("a wrong number of arguments")


def clk(conn: Connection, words: list[str]) -> Call:
    sub, fn_id, rest = _split(words)
    if sub == "set" and fn_id is not None:
        kv = Kv(rest)
        spec = ClkSet(
            freq_hz=kv.decimal("freq_hz"),
            duty_pct=kv.decimal("duty_pct"),
            mode=kv.choice(
                "mode",
                {"nearest": ClkMode.NEAREST, "fractional": ClkMode.FRACTIONAL},
            ),  # type: ignore[arg-type]
        )
        kv.finish()
        return "clk_set", lambda: conn.clk_set(fn_id, spec)
    if sub == "start" and fn_id is not None:
        kv = Kv(rest)
        pulses = kv.uint("pulses", U32)
        text = kv.take("phase_deg")
        phases: list[float] = []
        if text is not None:
            for p in text.split(","):
                d = decimal(p)
                if d is None:
                    raise unrepresentable(NOT_DECIMAL)
                phases.append(d)
        kv.finish()
        start = ClkStart(pulses=pulses, phase_deg=tuple(phases))
        return "clk_start", lambda: conn.clk_start(ids(fn_id), start)
    if fn_id is not None and not rest:
        if sub == "stop":
            return "clk_stop", lambda: conn.clk_stop(ids(fn_id))
        if sub == "state":
            return "clk_state", lambda: conn.clk_state(fn_id)
    raise unrepresentable("a wrong number of arguments")


def shift(conn: Connection, words: list[str]) -> Call:
    sub, fn_id, rest = _split(words)
    if sub == "cfg" and fn_id is not None:
        kv = Kv(rest)
        cfg = ShiftCfg(
            bits=kv.uint("bits", U16),
            bit_order=kv.choice(
                "bit_order",
                {
                    "msb_first": ShiftBitOrder.MSB_FIRST,
                    "lsb_first": ShiftBitOrder.LSB_FIRST,
                },
            ),  # type: ignore[arg-type]
            clk_idle=kv.choice(
                "clk_idle", {"low": ClockIdle.LOW, "high": ClockIdle.HIGH}
            ),  # type: ignore[arg-type]
            sample_edge=kv.choice(
                "sample_edge",
                {"rising": SampleEdge.RISING, "falling": SampleEdge.FALLING},
            ),  # type: ignore[arg-type]
            clk_freq_hz=kv.uint("clk_freq_hz", U32),
            preload=kv.boolean("preload"),
            latch_polarity=kv.choice("latch_polarity", ACTIVE_LEVELS),  # type: ignore[arg-type]
            latch_width_cycles=kv.uint("latch_width_cycles", U32),
            latch_to_clock_cycles=kv.uint("latch_to_clock_cycles", U32),
            latch_mode=kv.choice(
                "latch_mode",
                {
                    "pulse_after": LatchMode.PULSE_AFTER,
                    "level_transparent": LatchMode.LEVEL_TRANSPARENT,
                    "none": LatchMode.NONE,
                },
            ),  # type: ignore[arg-type]
            oe_polarity=kv.choice("oe_polarity", ACTIVE_LEVELS),  # type: ignore[arg-type]
            clear_polarity=kv.choice("clear_polarity", ACTIVE_LEVELS),  # type: ignore[arg-type]
        )
        kv.finish()
        return "shift_cfg", lambda: conn.shift_cfg(fn_id, cfg)
    if sub == "get" and fn_id is not None and not rest:
        return "shift_get", lambda: conn.shift_get(fn_id)
    if sub == "set" and fn_id is not None:
        kv = Kv(rest)
        bits = kv.uint("bits", U16)
        value = need(kv.take("value"), "a value is required")
        kv.finish()
        if not value.startswith("0x"):
            raise unrepresentable("a value that is not 0x<hex>")
        digits = value[2:]
        data = hex_bytes("0" + digits if len(digits) % 2 == 1 else digits)
        return "shift_set", lambda: conn.shift_set(fn_id, bits, data)
    if sub == "update" and fn_id is not None:
        kv = Kv(rest)
        bit = kv.uint("bit", U16)
        value = kv.take("value")
        kv.finish()
        if bit is None or value is None:
            raise unrepresentable("a bit and a value are required")
        lvl = level(value)
        return "shift_update", lambda: conn.shift_update(fn_id, bit, lvl)
    if sub == "start" and fn_id is not None:
        kv = Kv(rest)
        start = ShiftStart(
            period_us=kv.uint("period_us", U32),
            notify_on_change=kv.boolean("notify_on_change"),
            stable_reads=kv.uint("stable_reads", U16),
        )
        kv.finish()
        return "shift_start", lambda: conn.shift_start(fn_id, start)
    if sub == "stop" and fn_id is not None and not rest:
        return "shift_stop", lambda: conn.shift_stop(fn_id)
    if sub == "read" and fn_id is not None:
        kv = Kv(rest)
        max_ = kv.uint("max", U16)
        kv.finish()
        return "shift_read", lambda: conn.shift_read(fn_id, max_)
    raise unrepresentable("a wrong number of arguments")


def bus(conn: Connection, words: list[str]) -> Call:
    a = words[0]
    b = words[1] if len(words) > 1 else None
    c = words[2] if len(words) > 2 else None
    more = words[3:]
    if a == "spi" and b == "caps" and c is None:
        return "spi_caps", conn.spi_caps
    if a == "spi" and b == "cfg" and c is not None:
        kv = Kv(more)
        cfg = SpiCfg(
            mode=kv.uint("mode", U8),
            hz=kv.uint("hz", U32),
            bits=kv.uint("bits", U8),
            order=kv.choice("order", {"msb": SpiBitOrder.MSB, "lsb": SpiBitOrder.LSB}),  # type: ignore[arg-type]
            cs_pol=kv.choice(
                "cs_pol", {"low": CsPolarity.LOW, "high": CsPolarity.HIGH}
            ),  # type: ignore[arg-type]
            cs_setup_ns=kv.uint("cs_setup_ns", U32),
            cs_hold_ns=kv.uint("cs_hold_ns", U32),
            sample=kv.uint("sample", U8),
        )
        kv.finish()
        return "spi_cfg", lambda: conn.spi_cfg(c, cfg)
    if a == "spi" and b == "xfer" and c is not None:
        kv = Kv(more)
        cs = kv.uint("cs", U8)
        tx = kv.hex("tx")
        rx = kv.uint("rx", U32)
        kv.finish()
        return "spi_xfer", lambda: conn.spi_xfer(c, cs, tx, rx)
    if a == "i2c" and b == "caps" and c is None:
        return "i2c_caps", conn.i2c_caps
    if a == "i2c" and b == "cfg" and c is not None:
        kv = Kv(more)
        i2c_cfg = I2cCfg(
            hz=kv.uint("hz", U32),
            pullup=kv.choice("pullup", {"on": True, "off": False}),  # type: ignore[arg-type]
            stretch_ms=kv.uint("stretch_ms", U32),
        )
        kv.finish()
        return "i2c_cfg", lambda: conn.i2c_cfg(c, i2c_cfg)
    if a == "i2c" and b in ("read", "write", "write_read") and c is not None:
        kv = Kv(more)
        addr = kv.uint("addr", U16)
        tx = kv.hex("tx")
        rx = kv.uint("rx", U32)
        unstick = kv.flag("unstick")
        kv.finish()
        ad = need(addr, "an address is required")
        if b == "read" and rx is not None and tx is None:
            return "i2c_read", lambda: conn.i2c_read(c, ad, rx, unstick)
        if b == "write" and rx is None and tx is not None:
            return "i2c_write", lambda: conn.i2c_write(c, ad, tx, unstick)
        if b == "write_read" and rx is not None:
            return "i2c_write_read", lambda: conn.i2c_write_read(
                c, ad, tx or b"", rx, unstick
            )
        raise unrepresentable("a payload the verb has no field for")
    if a == "i2c" and b == "scan" and c is not None:
        kv = Kv(more)
        unstick = kv.flag("unstick")
        kv.finish()
        return "i2c_scan", lambda: conn.i2c_scan(c, unstick)
    if a == "uart" and b == "caps" and c is None:
        return "uart_caps", conn.uart_caps
    if a == "uart" and b == "cfg" and c is not None:
        kv = Kv(more)
        uart_cfg = UartCfg(baud=kv.uint("baud", U32), format=kv.take("format"))
        kv.finish()
        return "uart_cfg", lambda: conn.uart_cfg(c, uart_cfg)
    if a == "uart" and b == "send" and c is not None:
        kv = Kv(more)
        tx = kv.hex("tx") or b""
        kv.finish()
        return "uart_send", lambda: conn.uart_send(c, tx)
    if a == "uart" and b == "rx" and c is not None and more in (["on"], ["off"]):
        on = more == ["on"]
        return "uart_rx", lambda: conn.uart_rx(c, on)
    if a == "bus" and b == "xfer" and c is not None:
        kv = Kv(more)
        target = bus_target(kv)
        tx = kv.hex("tx")
        rx = kv.uint("rx", U32)
        unstick = kv.flag("unstick")
        kv.finish()
        return "bus_xfer", lambda: conn.bus_xfer(c, target, tx, rx, unstick)
    if a == "bus" and b == "seq":
        sub = c
        fn_id = words[3] if len(words) > 3 else None
        ops = words[4:]
        if sub == "caps" and fn_id is None:
            return "bus_seq_caps", conn.bus_seq_caps
        if sub == "begin" and fn_id is not None and not ops:
            return "bus_seq_begin", lambda: conn.bus_seq_begin(fn_id)
        if sub == "add" and fn_id is not None:
            add_ops = seq_ops(ops)
            return "bus_seq_add", lambda: conn.bus_seq_add(fn_id, add_ops)
        if sub == "run" and fn_id is not None and not ops:
            return "bus_seq_run_staged", lambda: conn.bus_seq_run_staged(fn_id)
        if sub == "run" and fn_id is not None:
            run_ops = seq_ops(ops)
            return "bus_seq_run", lambda: conn.bus_seq_run(fn_id, run_ops)
        if sub == "abort" and fn_id is not None and not ops:
            return "bus_seq_abort", lambda: conn.bus_seq_abort(fn_id)
        if sub == "result" and fn_id is not None:
            kv = Kv(ops)
            offset = kv.uint("offset", U32)
            length = kv.uint("len", U32)
            kv.finish()
            return "bus_seq_result", lambda: conn.bus_seq_result(fn_id, offset, length)
    if a == "bus" and b == "burst":
        sub = c
        fn_id = words[3] if len(words) > 3 else None
        rest = words[4:]
        if sub == "caps" and fn_id is None:
            return "bus_burst_caps", conn.bus_burst_caps
        if sub == "rx" and fn_id is not None:
            kv = Kv(rest)
            target = bus_target(kv)
            length = kv.uint("len", U32)
            tx = kv.hex("tx")
            unstick = kv.flag("unstick")
            kv.finish()
            n = need(length, "a length is required")
            return "bus_burst_rx", lambda: conn.bus_burst_rx(
                fn_id, target, n, tx, unstick
            )
        if sub == "tx" and fn_id is not None:
            kv = Kv(rest)
            target = bus_target(kv)
            length = kv.uint("len", U32)
            unstick = kv.flag("unstick")
            kv.finish()
            n = need(length, "a length is required")
            return "bus_burst_tx", lambda: conn.bus_burst_tx(fn_id, target, n, unstick)
        if sub == "data" and fn_id is not None and len(rest) == 1:
            data = hex_bytes(rest[0])
            return "bus_burst_data", lambda: conn.bus_burst_data(fn_id, data)
        if sub == "abort" and fn_id is not None and not rest:
            return "bus_burst_abort", lambda: conn.bus_burst_abort(fn_id)
        if sub == "stat" and fn_id is not None and not rest:
            return "bus_burst_stat", lambda: conn.bus_burst_stat(fn_id)
    raise unrepresentable("a wrong number of arguments or an unknown subcommand")


def dispatch(conn: Connection, request: str) -> Call:
    """Call the typed method for ``request``. The name of the method is
    returned with the call."""
    words = request.lower().split()
    # The stage rows carry draft text, which keeps its case.
    original = request.split()
    n = len(words)
    a = words[0] if words else ""
    b = words[1] if n > 1 else None
    c = words[2] if n > 2 else None
    d = words[3] if n > 3 else None
    e = words[4] if n > 4 else None

    def u32(token: str | None) -> int:
        value = num32(token) if token is not None else None
        if value is None:
            raise unrepresentable(NOT_UNSIGNED)
        return value

    def u16(token: str | None) -> int:
        value = uint(token) if token is not None else None
        if value is None or value > U16:
            raise unrepresentable(NOT_UNSIGNED)
        return value

    def u64(token: str | None) -> int:
        value = uint(token) if token is not None else None
        if value is None or value > U64:
            raise unrepresentable(NOT_UNSIGNED)
        return value

    if a == "version" and n == 1:
        return "version", conn.version
    if a == "caps" and n == 1:
        return "caps", conn.caps
    if a == "caps" and b == "fn" and n == 2:
        return "caps_fn_page", conn.caps_fn_page
    if a == "caps" and b == "fn" and n == 3:
        from_index = u32(c)
        return "caps_fn_page", lambda: conn.caps_fn_page(from_index)
    if a == "info" and n == 1:
        return "info", conn.info
    if a == "ping" and n == 2:
        value = u32(b)
        return "ping", lambda: conn.ping(value)
    if a == "devnum" and n == 2:
        number = uint(b or "")
        if number is None or number > U8:
            raise unrepresentable(NOT_UNSIGNED)
        return "set_device_number", lambda: conn.set_device_number(number)
    if a == "read" and n == 1:
        return "read", conn.read
    if a == "state" and n == 1:
        return "state", conn.state
    if a == "write" and n == 3:
        values, mask = u32(b), u32(c)
        return "write", lambda: conn.write(values, mask)
    if a == "map" and n == 2:
        if b == "get":
            return "map_get", conn.map_get
        if b == "save":
            return "map_save", conn.map_save
        if b == "default":
            return "map_default", conn.map_default
        if b == "usage":
            return "map_usage", conn.map_usage
        if b == "fn":
            return "map_fn_page", conn.map_fn_page
        if b == "check":
            return "map_check", conn.map_check
        if b == "commit":
            return "map_commit", lambda: conn.map_commit(False)
    if a == "map" and b == "fn" and n == 3:
        from_index = u32(c)
        return "map_fn_page", lambda: conn.map_fn_page(from_index)
    if a == "map" and b == "commit" and c == "force" and n == 3:
        return "map_commit", lambda: conn.map_commit(True)
    if (
        a == "map"
        and b == "stage"
        and c is not None
        and c.startswith("count=")
        and n == 3
    ):
        count = u32(c[len("count=") :])
        return "map_stage_begin", lambda: conn.map_stage_begin(count)
    if (
        a == "map"
        and b == "stage"
        and c is not None
        and c.startswith("row=")
        and d is not None
        and d.startswith("of=")
        and e is not None
        and n == 5
    ):
        index = u32(c[len("row=") :])
        total = u32(d[len("of=") :])
        data = original[4][len("data=") :] if original[4].startswith("data=") else None
        text = need(data, "a row without data=")
        return "map_stage_row", lambda: conn.map_stage_row(index, total, text)
    if a == "pattern" and b == "add" and n > 2:
        parsed = steps(words[2:])
        if parsed is None:
            raise unrepresentable("a pattern step that is not <bits>:<ticks>")
        return "pattern_add", lambda: conn.pattern_add(parsed)
    if a == "pattern" and b == "run" and c == "once":
        return "pattern_run_once", lambda: conn.pattern_run(PatternMode.ONCE, 0)
    if a == "pattern" and b == "run" and c == "loop" and n == 4:
        repeat = u16(d)
        return "pattern_run_loop", lambda: conn.pattern_run(PatternMode.LOOP, repeat)
    if a == "pattern" and n == 2:
        if b == "stop":
            return "pattern_stop", conn.pattern_stop
        if b == "reset":
            return "pattern_reset", conn.pattern_reset
        if b == "status":
            return "pattern_status", conn.pattern_status
    if a == "ts" and b == "arm" and n == 4:
        if d not in ("rising", "falling", "both"):
            raise unrepresentable(NOT_A_CHOICE)
        mask, mode = u32(c), EdgeMode(d)
        return "ts_arm", lambda: conn.ts_arm(mask, mode)
    if a == "ts" and b == "get" and n == 3:
        count = u16(c)
        return "ts_get", lambda: conn.ts_get(count)
    if a == "ts" and n == 2:
        if b == "status":
            return "ts_status", conn.ts_status
        if b == "disarm":
            return "ts_disarm", conn.ts_disarm
    if a == "xfer" and b == "diag" and n == 2:
        return "xfer_diag", conn.xfer_diag
    if a == "sync" and n == 2:
        simple = {
            "arm": ("sync_arm", conn.sync_arm),
            "master": ("sync_master", conn.sync_master),
            "start": ("sync_start", conn.sync_start),
            "stop": ("sync_stop", conn.sync_stop),
            "disarm": ("sync_disarm", conn.sync_disarm),
            "status": ("sync_status", conn.sync_status),
            "period": ("sync_period", conn.sync_period),
        }
        if b in simple:
            return simple[b]
    if a == "sync" and b == "master" and n == 3:
        period = u32(c)
        return "sync_master", lambda: conn.sync_master(period)
    if a == "sync" and b == "period" and n == 3:
        period = u32(c)
        return "sync_set_period", lambda: conn.sync_set_period(period)
    if a == "sync" and b == "start_at" and n == 3:
        when = u64(c)
        return "sync_start_at", lambda: conn.sync_start_at(when)
    if a == "sync" and b == "start_at" and c is not None and d == "loop" and n == 5:
        when, repeat = u64(c), u16(e)
        return "sync_start_at", lambda: conn.sync_start_at(
            when, PatternMode.LOOP, repeat
        )
    if a == "help" and n == 1:
        return "help", conn.help
    if a == "wdog" and n == 2:
        ms = u32(b)
        return "wdog", lambda: conn.wdog(ms)
    if a == "safety" and n == 1:
        return "safety", conn.safety
    if a == "failsafe" and b == "clear" and n == 2:
        return "failsafe_clear", conn.failsafe_clear
    if a == "outputs" and b == "reset" and n == 2:
        return "outputs_reset", conn.outputs_reset
    if a == "excl" and b == "set":
        masks = [u32(w) for w in words[2:]]
        return "excl_set", lambda: conn.excl_set(masks)
    if a == "excl" and b == "clear" and n == 2:
        return "excl_clear", conn.excl_clear
    if a == "excl" and b == "get" and n == 2:
        return "excl_get", conn.excl_get
    if a == "usbsafe" and b in ("on", "off") and n == 2:
        return "usbsafe", lambda: conn.usbsafe(b == "on")
    if a == "rstinfo" and n == 1:
        return "rstinfo", conn.rstinfo
    if a == "pads" and n == 1:
        return "pads", conn.pads
    if a == "reset" and n == 1:
        return "system_reset", conn.system_reset
    if a == "bootsel" and n == 1:
        return "bootsel_reset", conn.bootsel_reset
    if a == "pwm":
        return pwm(conn, words)
    if a == "servo":
        return servo(conn, words)
    if a == "clk":
        return clk(conn, words)
    if a == "shift":
        return shift(conn, words)
    if a in ("spi", "i2c", "uart", "bus"):
        return bus(conn, words)
    if a in VERBS:
        raise unrepresentable("a wrong number of arguments for a command with a method")
    raise Unsupported(request)


#: Every typed command method the golden transcripts must exercise.
COMMAND_METHODS = [
    "version",
    "caps",
    "caps_fn_page",
    "info",
    "ping",
    "set_device_number",
    "read",
    "write",
    "state",
    "map_get",
    "map_save",
    "map_default",
    "map_usage",
    "map_fn_page",
    "map_stage_begin",
    "map_stage_row",
    "map_check",
    "map_commit",
    "pattern_add",
    "pattern_run_once",
    "pattern_run_loop",
    "pattern_stop",
    "pattern_reset",
    "pattern_status",
    "ts_arm",
    "ts_get",
    "ts_status",
    "ts_disarm",
    "xfer_diag",
    "sync_arm",
    "sync_master",
    "sync_start",
    "sync_stop",
    "sync_disarm",
    "sync_status",
    "sync_period",
    "sync_set_period",
    "sync_start_at",
    "help",
    "system_reset",
    "bootsel_reset",
    "wdog",
    "safety",
    "failsafe_clear",
    "outputs_reset",
    "excl_set",
    "excl_clear",
    "excl_get",
    "usbsafe",
    "rstinfo",
    "pads",
    "pwm_set",
    "pwm_start",
    "pwm_stop",
    "pwm_state",
    "servo_set",
    "servo_move",
    "servo_release",
    "servo_start",
    "servo_stop",
    "servo_state",
    "clk_set",
    "clk_start",
    "clk_stop",
    "clk_state",
    "shift_cfg",
    "shift_get",
    "shift_set",
    "shift_update",
    "shift_start",
    "shift_stop",
    "shift_read",
    "spi_caps",
    "spi_cfg",
    "spi_xfer",
    "i2c_caps",
    "i2c_cfg",
    "i2c_read",
    "i2c_write",
    "i2c_write_read",
    "i2c_scan",
    "uart_caps",
    "uart_cfg",
    "uart_send",
    "uart_rx",
    "bus_xfer",
    "bus_seq_caps",
    "bus_seq_begin",
    "bus_seq_add",
    "bus_seq_run",
    "bus_seq_run_staged",
    "bus_seq_abort",
    "bus_seq_result",
    "bus_burst_caps",
    "bus_burst_rx",
    "bus_burst_tx",
    "bus_burst_data",
    "bus_burst_abort",
    "bus_burst_stat",
]


# --- rig ---


class Rig:
    """A connection to a fake device that answers each command with the next
    scripted response."""

    def __init__(self) -> None:
        self.port = FakePort()
        self.script: deque[list[str]] = deque()
        self.request = ""
        self.port.on_command = self._on_command
        self.conn = Connection.from_port(self.port)
        self.conn.set_timeout(0.5)
        self.port.written.clear()

    def _on_command(self, cmd: str) -> None:
        is_resync_ping = cmd.startswith("ping ") and not self.request.startswith("ping")
        if self.script and not is_resync_ping:
            self.port.feed(*self.script.popleft())
        elif cmd == "version":
            self.port.feed("OK fw=0.1.3 proto=2")
        elif cmd.startswith("ping "):
            self.port.feed(f"OK pong={cmd[len('ping ') :]}")
        else:
            self.port.feed("ERR UNKNOWN_CMD")


def test_typed_methods_agree_with_every_golden_exchange():
    all_exchanges = exchanges()
    assert len(all_exchanges) > 2000, "golden set looks truncated"

    rig = Rig()
    exercised: set[str] = set()
    local_rejections = 0
    skipped: dict[str, int] = {}
    unsupported: list[str] = []
    accepted_but_unrepresentable: list[str] = []
    problems: list[str] = []

    def count(why: str) -> None:
        skipped[why] = skipped.get(why, 0) + 1

    try:
        for ex in all_exchanges:
            ctx = f"{ex.at} `{ex.request}`"
            header = ex.response[0]
            # The SDK owns the device subscription; no typed method sends it.
            if ex.request.split()[:1] == ["subscribe"] or ex.request.lower().startswith(
                "subscribe"
            ):
                count("subscribe is owned by the SDK")
                continue
            # A name the device does not know is not a command.
            if header == "ERR UNKNOWN_CMD":
                count("the device answered ERR UNKNOWN_CMD")
                continue
            try:
                method, run = dispatch(rig.conn, ex.request)
            except Unsupported:
                unsupported.append(ctx)
                continue
            except Unrepresentable as why:
                if header.startswith("ERR "):
                    count(str(why))
                else:
                    accepted_but_unrepresentable.append(f"{ctx}: {why}")
                continue
            exercised.add(method)
            sent_before = len(rig.port.written)
            rig.request = ex.request
            rig.script.clear()
            rig.script.append(ex.response)
            error: BaseException | None = None
            try:
                run()
            except Exception as err:  # noqa: BLE001 - every outcome is judged below
                error = err
            rig.script.clear()
            sent = rig.port.written[sent_before:]

            err_name = header[len("ERR ") :] if header.startswith("ERR ") else None
            if error is not None:
                if isinstance(error, InvalidArgumentError) and err_name is not None:
                    # Refused on the host before sending; the device would have
                    # answered ERR as well (R-PIN2, R-M1 and friends).
                    if sent:
                        problems.append(f"{ctx}: refused locally but sent {sent}")
                    local_rejections += 1
                    continue
                if isinstance(error, InvalidArgumentError) and method == "write":
                    # The device ignores `write` value bits outside the mask,
                    # including non-DIO bits; the SDK is stricter (R-PIN2).
                    if sent:
                        problems.append(f"{ctx}: refused locally but sent {sent}")
                    continue
                if err_name is None:
                    problems.append(
                        f"{ctx}: device answered `{header}`, method failed: {error!r}"
                    )
                    continue
                want = from_error_lines(err_name, ex.response[1:])
                if (
                    not isinstance(error, SdkError)
                    or type(error) is not type(want)
                    or error.message != want.message
                ):
                    problems.append(f"{ctx}: expected {want!r}, got {error!r}")
                    continue
            elif err_name is not None:
                problems.append(
                    f"{ctx}: device answered ERR {err_name}, method succeeded"
                )
                continue

            if method == "pattern_add":
                # Long requests may need more lines in the SDK's canonical
                # spelling; compare the step lists.
                wire = [
                    canon(word)
                    for line in sent
                    for word in line.removeprefix("pattern add ").split(" ")
                ]
                golden = canon(ex.request).removeprefix("pattern add ").split(" ")
                if error is None:
                    if wire != golden:
                        problems.append(f"{ctx}: sent {sent}")
                elif golden[: len(wire)] != wire:
                    # The first refused line ends the upload.
                    problems.append(f"{ctx}: sent {sent}")
            elif len(sent) != 1 or canon(sent[0]) != canon(ex.request):
                problems.append(f"{ctx}: sent {sent}")
    finally:
        rig.conn.close()

    assert not problems, "\n".join(problems)
    assert not unsupported, (
        f"{len(unsupported)} golden requests have no typed method:\n"
        + "\n".join(unsupported)
    )
    assert not accepted_but_unrepresentable, (
        f"{len(accepted_but_unrepresentable)} requests the device accepted cannot "
        "be spelled by the typed API:\n" + "\n".join(accepted_but_unrepresentable)
    )
    for method in COMMAND_METHODS:
        assert method in exercised, f"no golden exchange exercised `{method}`"
    assert local_rejections > 0, "expected some golden ERR cases to be refused locally"
    # The typed API must carry the bulk of the transcripts; what it cannot spell
    # is a minority of refused requests.
    assert sum(skipped.values()) < len(all_exchanges) / 4, skipped


# --- map drafts ---


def test_map_stage_lines_reproduce_the_golden_drafts():
    """The ``map stage`` lines ``map_stage_lines`` writes for a golden draft
    carry the same items as the transcript's rows, in rows of at most 256 bytes
    with their prefix, and are exactly the transcript's lines where the
    transcript packed its rows the way the SDK does (a draft of one row, or rows
    filled to the 200 byte limit)."""
    drafts = 0
    identical = 0
    for name in GOLDEN_FILES:
        requests = [
            line[2:] for line in golden_text(name).split("\n") if line.startswith("> ")
        ]
        i = 0
        while i < len(requests):
            m = re.fullmatch(r"map stage count=(\d+)", requests[i])
            if m is None:
                i += 1
                continue
            n = int(m.group(1))
            rows = requests[i + 1 : min(i + 1 + n, len(requests))]
            i += 1 + len(rows)
            complete = len(rows) == n and all(
                r.startswith(f"map stage row={k} of={n} data=")
                for k, r in enumerate(rows)
            )
            if not complete:
                continue
            draft = [r[r.index(" data=") + len(" data=") :] for r in rows]
            lines = map_stage_lines(";".join(draft))

            def items(lst: list[str]) -> str:
                return ";".join(r[r.index(" data=") + len(" data=") :] for r in lst[1:])

            golden = [f"map stage count={n}", *rows]
            assert items(lines) == items(golden), f"{name}.txt: draft {draft}"
            assert all(len(line) <= 256 for line in lines), f"{name}.txt: {lines}"
            assert lines[0] == f"map stage count={len(lines) - 1}"
            if n == 1 or lines == golden:
                assert lines == golden, f"{name}.txt: draft {draft}"
                identical += 1
            drafts += 1
    assert drafts > 300, f"only {drafts} complete drafts found"
    assert identical > 300, f"only {identical} drafts are reproduced exactly"


# --- events ---


def test_every_golden_event_decodes_to_a_typed_event():
    """Every pushed event of every transcript decodes to a typed event, and
    between them they cover all twelve kinds the device pushes, both ``! TS``
    block versions included."""
    kinds: set[str] = set()
    ts_versions: set[str] = set()
    named = {
        PatternDoneEvent: "PATTERN_DONE",
        PatternTimeoutEvent: "PATTERN_TIMEOUT",
        FailsafeEvent: "FAILSAFE",
        SeqDone: "SEQ_DONE",
        ShiftChange: "SHIFT_CHANGE",
        UartRx: "UART_RX",
        UartTxDoneEvent: "UART_TX_DONE",
        BurstBlock: "BD",
        BurstDone: "BURST_DONE",
        ClkDoneEvent: "CLK_DONE",
        ServoDoneEvent: "SERVO_DONE",
    }
    for name in GOLDEN_FILES:
        for n, line in enumerate(golden_text(name).split("\n")):
            if not line.startswith("< ! "):
                continue
            ctx = f"{name}.txt:{n + 1}: {line}"
            event = protocol.parse_push_event(line[len("< ! ") :])
            if isinstance(event, EventBlock):
                ts_versions.add("input events")
                kinds.add("TS")
            elif isinstance(event, ShiftBlock):
                ts_versions.add("shift samples")
                kinds.add("TS")
            elif type(event) in named:
                kinds.add(named[type(event)])
            else:
                raise AssertionError(f"{ctx}: not a typed event: {event!r}")
    assert sorted(kinds) == [
        "BD",
        "BURST_DONE",
        "CLK_DONE",
        "FAILSAFE",
        "PATTERN_DONE",
        "PATTERN_TIMEOUT",
        "SEQ_DONE",
        "SERVO_DONE",
        "SHIFT_CHANGE",
        "TS",
        "UART_RX",
        "UART_TX_DONE",
    ]
    assert len(ts_versions) == 2, ts_versions


def decoded_field(line: str, key: str) -> int:
    """The number after ``key`` in a ``# decoded:`` line: decimal, or ``0x``
    hex."""
    for token in line.split():
        if token.startswith(key):
            value = uint(token[len(key) :])
            if value is None:
                break
            return value
    raise AssertionError(f"{line}: no {key}")


def test_xfer_events_vectors_decode_to_their_decoded_lists():
    """The codec vectors of ``xfer-events.txt``: every ``line:`` decodes to the
    bytes of ``bytes:`` and to the event list of its ``# decoded:`` lines."""
    cases = 0
    decoded: list[str] = []
    expected_bytes: str | None = None
    for line in golden_text("xfer-events").split("\n"):
        if line.startswith("# decoded: "):
            decoded.append(line[len("# decoded: ") :])
        elif line.startswith("bytes: "):
            expected_bytes = line[len("bytes: ") :]
        elif line.startswith("line: ! TS "):
            text = line[len("line: ! TS ") :]
            assert expected_bytes is not None, "bytes: before line:"
            assert base64_decode(text).hex() == expected_bytes
            block = decode_ts_payload(text)
            assert isinstance(block, EventBlock), f"not an input event block: {text}"
            head = decoded[0]
            assert block.seq == decoded_field(head, "seq="), text
            assert block.lost == decoded_field(head, "lost="), text
            assert int(block.kind) == decoded_field(head, "time_kind0="), text
            flags = decoded_field(head, "flags=")
            assert block.stall == bool(flags & 1), text
            assert block.end == bool(flags & 2), text
            events = decoded[1:]
            assert len(block.events) == len(events), text
            ticks = decoded_field(head, "time0=")
            for got, want in zip(block.events, events, strict=True):
                ticks += decoded_field(want, "dt=")
                assert (got.ticks, got.inputs) == (
                    ticks,
                    decoded_field(want, "pins="),
                ), text
            decoded = []
            expected_bytes = None
            cases += 1
    assert cases >= 12, f"only {cases} codec vectors found"


# --- burst ---


def burst_pattern(index: int) -> int:
    """Byte ``index`` of what a ``~ spi_target reply=pattern:<n>`` target
    sends (protocol/golden/README.md, "Directives")."""
    return ((index * 31) ^ (index >> 8)) & 0xFF


def test_burst_receiver_reaches_the_golden_verdicts():
    """Replay the ``! BD`` and ``! BURST_DONE`` lines of every case of
    ``burst.txt`` through a :class:`BurstReceiver` and compare its verdict with
    each ``~ expect_burst``: the host reference judges a burst as the firmware's
    reference receiver does (SPEC-P3-BURST AC2), loss words included."""
    receiver = BurstReceiver()
    data = bytearray()
    done: BurstDone | None = None
    ok = 0
    losses: set[str] = set()
    for n, line in enumerate(golden_text("burst").split("\n")):
        ctx = f"burst.txt:{n + 1}"
        if line.startswith("# --- "):
            receiver, data, done = BurstReceiver(), bytearray(), None
        elif line.startswith("< ! BD "):
            try:
                event = protocol.parse_push_event("BD " + line[len("< ! BD ") :])
            except ParseError:
                receiver.malformed()
                continue
            assert isinstance(event, BurstBlock), f"{ctx}: not a data block: {event!r}"
            # A block after a loss is refused: it adds no data.
            with contextlib.suppress(BurstLossError):
                data.extend(receiver.accept(event))
        elif line.startswith("< ! BURST_DONE"):
            done = parse_burst_done(line[len("< ! BURST_DONE") :].strip())
        elif line.startswith("~ expect_burst "):
            args = line[len("~ expect_burst ") :].split()
            verdict: int | BurstLoss
            if done is None:
                verdict = receiver.loss() or BurstLoss(
                    BurstLossKind.INCOMPLETE, expected=0, got=receiver.bytes
                )
            else:
                try:
                    verdict = receiver.finish(done)
                except BurstLossError as err:
                    verdict = err.loss
            if args[0] == "ok" and not isinstance(verdict, BurstLoss):
                for arg in args[1:]:
                    key, _, value = arg.partition("=")
                    if key == "bytes":
                        assert int(value) == verdict, ctx
                        assert len(data) == verdict, ctx
                    elif key == "data" and value == "pattern":
                        want = bytes(burst_pattern(i) for i in range(len(data)))
                        assert bytes(data) == want, (
                            f"{ctx}: data differs from the pattern"
                        )
                    elif key == "data":
                        assert bytes(data).hex() == value, ctx
                    else:
                        raise AssertionError(
                            f"{ctx}: unknown expect_burst argument {arg}"
                        )
                ok += 1
            elif isinstance(verdict, BurstLoss) and args[0] == f"loss={verdict.name}":
                losses.add(verdict.name)
            else:
                raise AssertionError(
                    f"{ctx}: expect_burst {args[0]}, the receiver says {verdict!r}"
                )
            receiver, data, done = BurstReceiver(), bytearray(), None
    assert ok == 3, "the receive bursts that arrive whole"
    assert sorted(losses) == ["incomplete", "not_done", "seq_gap"]


def test_pattern_steps_parse_in_both_bases():
    parsed = steps(["0x1:5", "2:0xa"])
    assert parsed is not None
    assert [(s.out_bits, s.hold_ticks) for s in parsed] == [(1, 5), (2, 10)]
    assert steps(["1"]) is None


def test_the_25_golden_files_are_replayed():
    assert len(GOLDEN_FILES) == 25


#: The transcripts of the instance and bus commands: the cases of ``test_golden``
#: replay the twelve of the digital I/O protocol, these are the other ones.
#: ``xfer-events`` holds codec vectors, not replayable cases.
INSTANCE_AND_BUS_FILES = [
    name
    for name in GOLDEN_FILES
    if name not in CORE_GOLDEN_FILES and name != "xfer-events"
]


@pytest.mark.parametrize("name", INSTANCE_AND_BUS_FILES)
def test_transport_replays_every_text_case_of_the_instance_and_bus_transcripts(name):
    """Every case runs through the real transport against the transcript's
    device, the pushed events of the case (shift blocks, ``! BD``, ``! UART_RX``
    and the others) decoded in the order they were sent."""
    cases = [c for c in parse_file(name) if replayable(c)]
    assert cases, name
    failures = []
    for case in cases:
        try:
            replay_through_transport(case)
        except Exception as err:  # noqa: BLE001 - every failing case is named
            failures.append(
                f"{case.file}.txt [{case.title}]: {type(err).__name__}: {err}"
            )
    assert not failures, f"{len(failures)} of {len(cases)} cases failed:\n" + "\n".join(
        failures
    )
