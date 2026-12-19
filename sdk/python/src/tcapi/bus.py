"""The virtual bus peripherals (docs/30-usb-protocol.md section 13): SPI, I2C
and UART instances, the one-shot transaction ``bus xfer``, the on-board
sequence ``bus seq`` and the bulk transfer ``bus burst``, with the events they
push (``! SEQ_DONE``, ``! UART_RX``, ``! UART_TX_DONE``, ``! BD``,
``! BURST_DONE``). Mirrors ``sdk/rust/src/bus.rs``.

Like :mod:`tcapi.instance`, the command builders and response parsers are pure
functions and the :class:`~tcapi.connection.Connection` methods only send what
they build. Data is passed as bytes: the SDK writes and reads the hex the wire
uses.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from enum import Enum

from .errors import (
    InvalidArgumentError,
    NakAt,
    ParseError,
    SdkError,
    StuckLines,
)
from .fields import U8, U16, U32, U64, Fields
from .instance import (
    bytes_to_hex,
    check_fn_id,
    check_uint,
    choice,
    parse_fn_only_event,
)
from .stream import base64_decode
from .types import (
    BurstBlock,
    BurstDir,
    BurstDone,
    JobState,
    SeqDone,
    TimeKind,
    UartRx,
)

_I2C_ADDR = re.compile(r"[0-9a-fA-F]{2}")


def _hex_arg(key: str, data: bytes | None) -> str:
    """`` <key>=<hex>`` for a payload; nothing for an empty one (the device
    reads an absent key as no data)."""
    return "" if not data else f" {key}={bytes_to_hex(data)}"


@dataclass(frozen=True)
class BusTarget:
    """The destination of a transfer: the 7-bit address of an I2C target
    (``addr``), the chip select of an SPI target (``cs``), or none (an SPI
    transfer without a CS). Give at most one."""

    addr: int | None = None
    cs: int | None = None


#: A transfer without a destination (an SPI transfer without a CS).
NO_TARGET = BusTarget()


def _target_arg(target: BusTarget) -> str:
    if target.addr is not None and target.cs is not None:
        raise InvalidArgumentError("a bus target is at most one of addr and cs")
    if target.addr is not None:
        return f" addr=0x{check_uint('addr', target.addr, U16):02x}"
    if target.cs is not None:
        return f" cs={check_uint('cs', target.cs, U8)}"
    return ""


def _unstick_arg(unstick: bool) -> str:
    return " unstick=1" if unstick else ""


@dataclass(frozen=True)
class XferResult:
    """The answer of a transaction: ``i2c read|write|write_read``, ``spi xfer``
    and ``bus xfer`` (the form follows the kind of the instance)."""

    #: Bytes written (I2C); ``None`` for SPI, which does not report it.
    wrote: int | None
    #: Bytes read.
    len: int
    #: The bytes read; empty when ``len`` is 0.
    data: bytes
    #: An I2C bus held low by a target was freed with clocks first
    #: (``unstuck=1``, after ``unstick=1``).
    unstuck: bool


def parse_xfer_result(data: str) -> XferResult:
    """Parse the answer of a transaction."""
    f = Fields("transfer", data, ("len",), ("wrote", "data", "unstuck"))
    length = f.dec("len", U32)
    payload = b"" if f.opt("data") is None else f.hex_bytes("data")
    if len(payload) != length:
        raise ParseError(
            f"transfer announced len={length} but carried {len(payload)} bytes: {data}"
        )
    unstuck = f.opt("unstuck")
    if unstuck is not None and unstuck != "1":
        raise f.invalid("unstuck")
    wrote = f.opt("wrote")
    return XferResult(
        wrote=None if wrote is None else f.dec_of("wrote", wrote, U32),
        len=length,
        data=payload,
        unstuck=unstuck == "1",
    )


def bus_xfer_command(
    fn_id: str,
    target: BusTarget,
    tx: bytes | None,
    rx: int | None,
    unstick: bool,
) -> str:
    """``bus xfer <id> [addr=<a>|cs=<n>] [tx=<hex>] [rx=<n>] [unstick=1]``."""
    cmd = f"bus xfer {check_fn_id(fn_id)}{_target_arg(target)}{_hex_arg('tx', tx)}"
    if rx is not None:
        cmd += f" rx={check_uint('rx', rx, U32)}"
    return cmd + _unstick_arg(unstick)


# ------------------------------------------------------------------ SPI


@dataclass(frozen=True)
class SpiCaps:
    """Limits of the SPI controller (``spi caps``)."""

    freq_hz_min: int
    freq_hz_max: int
    mode_max: int
    bits_min: int
    bits_max: int
    cs_max: int
    cs_delay_max_ns: int
    xfer_max: int
    sample_max: int


def parse_spi_caps(data: str) -> SpiCaps:
    """Parse the ``spi caps`` answer."""
    f = Fields(
        "spi caps",
        data,
        (
            "freq_hz_min",
            "freq_hz_max",
            "mode_max",
            "bits_min",
            "bits_max",
            "cs_max",
            "cs_delay_max_ns",
            "xfer_max",
            "sample_max",
        ),
    )
    return SpiCaps(
        freq_hz_min=f.dec("freq_hz_min", U32),
        freq_hz_max=f.dec("freq_hz_max", U32),
        mode_max=f.dec("mode_max", U8),
        bits_min=f.dec("bits_min", U8),
        bits_max=f.dec("bits_max", U8),
        cs_max=f.dec("cs_max", U8),
        cs_delay_max_ns=f.dec("cs_delay_max_ns", U32),
        xfer_max=f.dec("xfer_max", U32),
        sample_max=f.dec("sample_max", U8),
    )


class SpiBitOrder(str, Enum):
    """The order SPI words are shifted (``order=``)."""

    MSB = "msb"
    LSB = "lsb"


class CsPolarity(str, Enum):
    """The level of an active chip select (``cs_pol=``)."""

    LOW = "low"
    HIGH = "high"


@dataclass(frozen=True)
class SpiCfg:
    """The keys of ``spi cfg <id> [key=value]...``. ``spi cfg`` replaces the
    whole configuration: a key left out takes its default (mode 0, 1 MHz, 8 bit
    words, MSB first, CS active low, no extra CS time, sample 1)."""

    #: SPI mode 0 to 3.
    mode: int | None = None
    #: SCK in Hz (1 kHz to 18.75 MHz; the device rounds down to
    #: ``150 MHz / (4 n)``).
    hz: int | None = None
    #: Word length 1 to 32.
    bits: int | None = None
    order: SpiBitOrder | None = None
    cs_pol: CsPolarity | None = None
    #: Minimum time from CS to the first SCK edge, in nanoseconds.
    cs_setup_ns: int | None = None
    #: Minimum time from the last SCK edge to CS release, in nanoseconds.
    cs_hold_ns: int | None = None
    #: Receive sample position in PIO cycles, 0 or 1.
    sample: int | None = None


@dataclass(frozen=True)
class SpiConfig:
    """The values ``spi cfg`` keeps."""

    #: The SCK frequency the divider really gives.
    hz: int
    half_period_ns: int
    cs_setup_ns: int
    cs_hold_ns: int


def spi_cfg_command(fn_id: str, cfg: SpiCfg) -> str:
    cmd = f"spi cfg {check_fn_id(fn_id)}"
    if cfg.mode is not None:
        cmd += f" mode={check_uint('mode', cfg.mode, U8)}"
    if cfg.hz is not None:
        cmd += f" hz={check_uint('hz', cfg.hz, U32)}"
    if cfg.bits is not None:
        cmd += f" bits={check_uint('bits', cfg.bits, U8)}"
    if cfg.order is not None:
        cmd += f" order={choice('spi order', cfg.order, SpiBitOrder).value}"
    if cfg.cs_pol is not None:
        cmd += f" cs_pol={choice('spi cs_pol', cfg.cs_pol, CsPolarity).value}"
    if cfg.cs_setup_ns is not None:
        cmd += f" cs_setup_ns={check_uint('cs_setup_ns', cfg.cs_setup_ns, U32)}"
    if cfg.cs_hold_ns is not None:
        cmd += f" cs_hold_ns={check_uint('cs_hold_ns', cfg.cs_hold_ns, U32)}"
    if cfg.sample is not None:
        cmd += f" sample={check_uint('sample', cfg.sample, U8)}"
    return cmd


def parse_spi_config(data: str) -> SpiConfig:
    """Parse the ``spi cfg`` answer."""
    f = Fields("spi cfg", data, ("hz", "half_period_ns", "cs_setup_ns", "cs_hold_ns"))
    return SpiConfig(
        hz=f.dec("hz", U32),
        half_period_ns=f.dec("half_period_ns", U32),
        cs_setup_ns=f.dec("cs_setup_ns", U32),
        cs_hold_ns=f.dec("cs_hold_ns", U32),
    )


def spi_xfer_command(
    fn_id: str, cs: int | None, tx: bytes | None, rx: int | None
) -> str:
    cmd = f"spi xfer {check_fn_id(fn_id)}"
    if cs is not None:
        cmd += f" cs={check_uint('cs', cs, U8)}"
    cmd += _hex_arg("tx", tx)
    if rx is not None:
        cmd += f" rx={check_uint('rx', rx, U32)}"
    return cmd


# ------------------------------------------------------------------ I2C


@dataclass(frozen=True)
class I2cCaps:
    """Limits of the I2C controller (``i2c caps``)."""

    freq_hz_min: int
    freq_hz_max: int
    addr_min: int
    addr_max: int
    write_max: int
    read_max: int
    stretch_ms_min: int
    stretch_ms_max: int
    stretch_ms_default: int
    #: Clock pulses ``unstick=1`` sends at most.
    unstick_clocks: int
    #: The internal pull-ups can be switched (``pullup=1``).
    pullup: bool


def parse_i2c_caps(data: str) -> I2cCaps:
    """Parse the ``i2c caps`` answer."""
    f = Fields(
        "i2c caps",
        data,
        (
            "freq_hz_min",
            "freq_hz_max",
            "addr_min",
            "addr_max",
            "write_max",
            "read_max",
            "stretch_ms_min",
            "stretch_ms_max",
            "stretch_ms_default",
            "unstick_clocks",
            "pullup",
        ),
    )
    return I2cCaps(
        freq_hz_min=f.dec("freq_hz_min", U32),
        freq_hz_max=f.dec("freq_hz_max", U32),
        addr_min=f.dec("addr_min", U8),
        addr_max=f.dec("addr_max", U8),
        write_max=f.dec("write_max", U32),
        read_max=f.dec("read_max", U32),
        stretch_ms_min=f.dec("stretch_ms_min", U32),
        stretch_ms_max=f.dec("stretch_ms_max", U32),
        stretch_ms_default=f.dec("stretch_ms_default", U32),
        unstick_clocks=f.dec("unstick_clocks", U32),
        pullup=f.flag("pullup"),
    )


@dataclass(frozen=True)
class I2cCfg:
    """The keys of ``i2c cfg <id> [key=value]...``; like SPI the command
    replaces the whole configuration."""

    #: SCL in Hz (10 kHz to 1 MHz; the device rounds down).
    hz: int | None = None
    #: Internal pull-ups on both pins (``pullup=on|off``).
    pullup: bool | None = None
    #: Longest clock stretch of one step in milliseconds (1 to 100).
    stretch_ms: int | None = None


@dataclass(frozen=True)
class I2cConfig:
    """The values ``i2c cfg`` keeps."""

    #: The SCL frequency the divider really gives.
    hz: int
    scl_low_ns: int
    scl_high_ns: int
    setup_ns: int
    hold_ns: int
    pullup: bool
    stretch_ms: int


def i2c_cfg_command(fn_id: str, cfg: I2cCfg) -> str:
    cmd = f"i2c cfg {check_fn_id(fn_id)}"
    if cfg.hz is not None:
        cmd += f" hz={check_uint('hz', cfg.hz, U32)}"
    if cfg.pullup is not None:
        cmd += " pullup=on" if cfg.pullup else " pullup=off"
    if cfg.stretch_ms is not None:
        cmd += f" stretch_ms={check_uint('stretch_ms', cfg.stretch_ms, U32)}"
    return cmd


def parse_i2c_config(data: str) -> I2cConfig:
    """Parse the ``i2c cfg`` answer."""
    f = Fields(
        "i2c cfg",
        data,
        (
            "hz",
            "scl_low_ns",
            "scl_high_ns",
            "setup_ns",
            "hold_ns",
            "pullup",
            "stretch_ms",
        ),
    )
    pullup = f.raw("pullup")
    if pullup not in ("on", "off"):
        raise f.invalid("pullup")
    return I2cConfig(
        hz=f.dec("hz", U32),
        scl_low_ns=f.dec("scl_low_ns", U32),
        scl_high_ns=f.dec("scl_high_ns", U32),
        setup_ns=f.dec("setup_ns", U32),
        hold_ns=f.dec("hold_ns", U32),
        pullup=pullup == "on",
        stretch_ms=f.dec("stretch_ms", U32),
    )


def i2c_command(
    verb: str,
    fn_id: str,
    addr: int,
    tx: bytes | None,
    rx: int | None,
    unstick: bool,
) -> str:
    """``i2c read|write|write_read <id> addr=<a> [tx=<hex>] [rx=<n>]
    [unstick=1]``."""
    if verb not in ("read", "write", "write_read"):
        raise InvalidArgumentError(
            f"i2c verb `{verb}` is none of read, write, write_read"
        )
    cmd = f"i2c {verb} {check_fn_id(fn_id)}{_target_arg(BusTarget(addr=addr))}"
    cmd += _hex_arg("tx", tx)
    if rx is not None:
        cmd += f" rx={check_uint('rx', rx, U32)}"
    return cmd + _unstick_arg(unstick)


@dataclass(frozen=True)
class I2cScan:
    """The answer of ``i2c scan``: the addresses that acknowledged."""

    #: 7-bit addresses, ascending.
    addrs: tuple[int, ...] = ()


def parse_i2c_scan(data: str) -> I2cScan:
    """Parse the ``i2c scan`` answer: ``count=<n> [addrs=<hex>,<hex>...]``."""
    f = Fields("i2c scan", data, ("count",), ("addrs",))
    count = f.dec("count", U32)
    listing = f.opt("addrs")
    addrs: list[int] = []
    if listing is not None:
        for a in listing.split(","):
            if not _I2C_ADDR.fullmatch(a):
                raise f.invalid("addrs")
            addrs.append(int(a, 16))
    if len(addrs) != count:
        raise ParseError(
            f"i2c scan announced count={count} but listed {len(addrs)} addresses: {data}"
        )
    return I2cScan(addrs=tuple(addrs))


# ----------------------------------------------------------------- UART


@dataclass(frozen=True)
class UartCaps:
    """Limits of the UART controller (``uart caps``)."""

    baud_min: int
    baud_max: int
    baud_default: int
    #: The one frame format (``8n1``).
    format: str
    #: Most bytes one ``uart send`` queues.
    send_max: int
    #: Most bytes one ``! UART_RX`` line carries.
    rx_event_max: int
    #: Bytes the receive ring keeps between two polls.
    rx_ring: int


def parse_uart_caps(data: str) -> UartCaps:
    """Parse the ``uart caps`` answer."""
    f = Fields(
        "uart caps",
        data,
        (
            "baud_min",
            "baud_max",
            "baud_default",
            "format",
            "send_max",
            "rx_event_max",
            "rx_ring",
        ),
    )
    return UartCaps(
        baud_min=f.dec("baud_min", U32),
        baud_max=f.dec("baud_max", U32),
        baud_default=f.dec("baud_default", U32),
        format=f.raw("format"),
        send_max=f.dec("send_max", U32),
        rx_event_max=f.dec("rx_event_max", U32),
        rx_ring=f.dec("rx_ring", U32),
    )


@dataclass(frozen=True)
class UartCfg:
    """The keys of ``uart cfg <id> [baud=<n>] [format=<f>]``; like SPI the
    command replaces the whole configuration (115200, 8N1 for a key left
    out)."""

    #: Baud rate, 300 to 1,000,000.
    baud: int | None = None
    #: The frame format. Only ``8n1`` is supported; another well-formed format
    #: is answered ``ERR OUT_OF_RANGE``, a malformed one ``ERR BAD_PARAM``.
    format: str | None = None


@dataclass(frozen=True)
class UartConfig:
    """The values ``uart cfg`` keeps."""

    #: The baud rate the divider really gives.
    baud: int
    #: Difference to the requested rate in parts per million; negative is
    #: slow.
    error_ppm: int
    format: str
    #: The instance has a TX pin.
    tx: bool
    #: The instance has an RX pin.
    rx: bool


def uart_cfg_command(fn_id: str, cfg: UartCfg) -> str:
    cmd = f"uart cfg {check_fn_id(fn_id)}"
    if cfg.baud is not None:
        cmd += f" baud={check_uint('baud', cfg.baud, U32)}"
    if cfg.format is not None:
        if not cfg.format or re.search(r"[\s=]", cfg.format):
            raise InvalidArgumentError(f"uart format `{cfg.format}` is not one word")
        cmd += f" format={cfg.format}"
    return cmd


def parse_uart_config(data: str) -> UartConfig:
    """Parse the ``uart cfg`` answer."""
    f = Fields("uart cfg", data, ("baud", "error_ppm", "format", "tx", "rx"))
    return UartConfig(
        baud=f.dec("baud", U32),
        error_ppm=f.signed("error_ppm", -0x80000000, 0x7FFFFFFF),
        format=f.raw("format"),
        tx=f.flag("tx"),
        rx=f.flag("rx"),
    )


def uart_send_command(fn_id: str, tx: bytes) -> str:
    """``uart send <id> tx=<hex>``."""
    return f"uart send {check_fn_id(fn_id)}{_hex_arg('tx', tx)}"


def parse_uart_queued(data: str) -> int:
    """Parse the ``uart send`` answer: the number of bytes queued."""
    return Fields("uart send", data, ("queued",)).dec("queued", U32)


def parse_uart_rx(rest: str) -> UartRx:
    """Parse the fields of a ``! UART_RX`` event (after the name)."""
    f = Fields("UART_RX event", rest, ("fn", "len", "lost", "framing"), ("data", "err"))
    length = f.dec("len", U32)
    payload = b"" if f.opt("data") is None else f.hex_bytes("data")
    if len(payload) != length:
        raise ParseError(
            f"UART_RX announced len={length} but carried {len(payload)} bytes: {rest}"
        )
    err = f.opt("err")
    if err is not None and err != "FRAMING":
        raise f.invalid("err")
    return UartRx(
        function=f.raw("fn"),
        data=payload,
        lost=f.dec("lost", U32),
        framing=f.dec("framing", U32),
        framing_error=err == "FRAMING",
    )


def parse_uart_tx_done(rest: str) -> str:
    """Parse the fields of a ``! UART_TX_DONE`` event (after the name)."""
    return parse_fn_only_event("UART_TX_DONE event", rest)


# ------------------------------------------------- shared job vocabulary

_JOB_STATES = {s.value: s for s in JobState}


def _job_state(name: str) -> JobState | None:
    return _JOB_STATES.get(name)


def _job_end_state(name: str) -> JobState | None:
    """The states an end notice can carry: not ``running``."""
    state = _job_state(name)
    return None if state is JobState.RUNNING else state


class AbortCause(str, Enum):
    """Why a job was aborted (``cause=``): the host asked (``host``) or the
    safe state stopped it (``safe``: failsafe, watchdog, USB loss, ``outputs
    reset``)."""

    HOST = "host"
    SAFE = "safe"


def _parse_abort_cause(f: Fields) -> AbortCause | None:
    cause = f.opt("cause")
    if cause is None:
        return None
    try:
        return AbortCause(cause)
    except ValueError:
        raise f.invalid("cause") from None


class BusFaultKind(str, Enum):
    """What ended a sequence or burst in error (``err=``)."""

    NAK = "nak"
    TIMEOUT = "timeout"
    BUS_STUCK = "bus_stuck"
    ARB_LOST = "arb_lost"
    #: Any other error name (kept so a newer device is not refused).
    OTHER = "other"


@dataclass(frozen=True)
class BusFault:
    """What ended a sequence or burst in error (``err=`` with its
    qualifier)."""

    kind: BusFaultKind
    #: Where the NAK happened (``kind`` is ``NAK``).
    at: NakAt | None = None
    #: The lines held low (``kind`` is ``BUS_STUCK``).
    lines: StuckLines | None = None
    #: The error name (``kind`` is ``OTHER``).
    name: str | None = None


def _parse_bus_fault(f: Fields) -> BusFault | None:
    err = f.opt("err")
    if err is None:
        return None
    if err == "NAK":
        at = NakAt.parse(f.opt("at") or "")
        if at is None:
            raise f.invalid("at")
        return BusFault(BusFaultKind.NAK, at=at)
    if err == "BUS_STUCK":
        try:
            lines = StuckLines(f.opt("lines") or "")
        except ValueError:
            raise f.invalid("lines") from None
        return BusFault(BusFaultKind.BUS_STUCK, lines=lines)
    if err == "TIMEOUT":
        return BusFault(BusFaultKind.TIMEOUT)
    if err == "ARB_LOST":
        return BusFault(BusFaultKind.ARB_LOST)
    return BusFault(BusFaultKind.OTHER, name=err)


# ------------------------------------------------------------- sequences


@dataclass(frozen=True)
class SeqXfer:
    """``xfer [addr=<a>|cs=<n>] [tx=<hex>] [rx=<n>] [keep=1] [unstick=1]``;
    ``keep`` keeps the bus (no STOP / CS release) for the next transfer."""

    target: BusTarget = NO_TARGET
    tx: bytes | None = None
    rx: int | None = None
    keep: bool = False
    unstick: bool = False


@dataclass(frozen=True)
class SeqWait:
    """``wait us=<n>`` / ``wait ms=<n>`` (give exactly one)."""

    us: int | None = None
    ms: int | None = None


@dataclass(frozen=True)
class SeqSet:
    """``set pin=<gp> level=<0|1>``: drive an output pin."""

    pin: int
    level: bool


@dataclass(frozen=True)
class SeqWaitPin:
    """``waitpin pin=<gp> level=<0|1> timeout_ms=<n>``."""

    pin: int
    level: bool
    timeout_ms: int


@dataclass(frozen=True)
class SeqRepeat:
    """``repeat n=<count>`` ... ``end``."""

    n: int


@dataclass(frozen=True)
class UntilAck:
    """The condition of a ``loop`` (``until=ack``): the last transfer of the
    body was acknowledged."""


@dataclass(frozen=True)
class UntilData:
    """The condition of a ``loop`` (``until=data<i>:<mask>:<value>``):
    ``(byte[index] & mask) == (value & mask)`` for the last transfer."""

    index: int
    mask: int
    value: int


SeqUntil = UntilAck | UntilData


@dataclass(frozen=True)
class SeqLoop:
    """``loop max=<n> timeout_ms=<n> until=<cond>`` ... ``end``."""

    max: int
    timeout_ms: int
    until: SeqUntil


@dataclass(frozen=True)
class SeqEnd:
    """``end``: closes the innermost ``repeat`` or ``loop``."""


#: One operation of a sequence, in the order of the wire. The nesting of
#: ``repeat`` and ``loop`` is given by ``end`` markers, as on the wire (the
#: device checks that they balance).
SeqOp = SeqXfer | SeqWait | SeqSet | SeqWaitPin | SeqRepeat | SeqLoop | SeqEnd


def _seq_op_text(op: SeqOp) -> str:
    if isinstance(op, SeqXfer):
        text = f"xfer{_target_arg(op.target)}{_hex_arg('tx', op.tx)}"
        if op.rx is not None:
            text += f" rx={check_uint('rx', op.rx, U32)}"
        if op.keep:
            text += " keep=1"
        return text + _unstick_arg(op.unstick)
    if isinstance(op, SeqWait):
        if (op.us is None) == (op.ms is None):
            raise InvalidArgumentError("a wait is exactly one of us and ms")
        if op.us is not None:
            return f"wait us={check_uint('us', op.us, U32)}"
        assert op.ms is not None
        return f"wait ms={check_uint('ms', op.ms, U32)}"
    if isinstance(op, SeqSet):
        return f"set pin={check_uint('pin', op.pin, U8)} level={1 if op.level else 0}"
    if isinstance(op, SeqWaitPin):
        return (
            f"waitpin pin={check_uint('pin', op.pin, U8)} level={1 if op.level else 0} "
            f"timeout_ms={check_uint('timeout_ms', op.timeout_ms, U32)}"
        )
    if isinstance(op, SeqRepeat):
        return f"repeat n={check_uint('n', op.n, U32)}"
    if isinstance(op, SeqLoop):
        if isinstance(op.until, UntilAck):
            until = "ack"
        elif isinstance(op.until, UntilData):
            index = check_uint("index", op.until.index, U32)
            mask = check_uint("mask", op.until.mask, U32)
            value = check_uint("value", op.until.value, U32)
            until = f"data{index}:0x{mask:x}:0x{value:x}"
        else:
            raise InvalidArgumentError("a loop condition is UntilAck or UntilData")
        return (
            f"loop max={check_uint('max', op.max, U32)} "
            f"timeout_ms={check_uint('timeout_ms', op.timeout_ms, U32)} until={until}"
        )
    if isinstance(op, SeqEnd):
        return "end"
    raise InvalidArgumentError(f"`{op!r}` is not a sequence operation")


def seq_ops_text(ops: list[SeqOp] | tuple[SeqOp, ...]) -> str:
    """The operations as one line of text (``xfer ... wait ...``)."""
    return " ".join(_seq_op_text(op) for op in ops)


def seq_command(sub: str, fn_id: str, ops: list[SeqOp] | tuple[SeqOp, ...]) -> str:
    cmd = f"bus seq {sub} {check_fn_id(fn_id)}"
    return cmd if not ops else f"{cmd} {seq_ops_text(ops)}"


@dataclass(frozen=True)
class SeqStarted:
    """The answer of ``bus seq run``: what the check found."""

    #: Operations of the sequence (``repeat``, ``loop`` and ``end`` count).
    ops: int
    #: Estimated run time in microseconds.
    est_us: int
    #: Bytes the sequence moves, repeats counted.
    data: int


def parse_seq_started(data: str) -> SeqStarted:
    """Parse the ``bus seq run`` answer."""
    f = Fields("bus seq run", data, ("ops", "est_us", "data"))
    return SeqStarted(
        ops=f.dec("ops", U32), est_us=f.dec("est_us", U64), data=f.dec("data", U32)
    )


def parse_seq_aborted(data: str) -> int:
    """Parse the ``bus seq abort`` answer: the step the sequence was stopped
    at."""
    return Fields("bus seq abort", data, ("step",)).dec("step", U32)


@dataclass(frozen=True)
class SeqResult:
    """The outcome of a sequence that runs or ran."""

    state: JobState
    #: Index of the operation the sequence is at or stopped at; the number of
    #: operations after a normal end.
    step: int
    ops: int
    #: Bytes read so far.
    bytes: int
    #: What stopped the sequence in error.
    fault: BusFault | None
    #: Why it was aborted.
    cause: AbortCause | None
    #: Start time in device ticks, on the time base ``kind``.
    t0: int
    #: End time; ``None`` while the sequence runs.
    t1: int | None
    kind: TimeKind
    #: Offset of ``data`` in the bytes read.
    offset: int
    #: Bytes of this answer (``len=``).
    len: int
    data: bytes


@dataclass(frozen=True)
class SeqBuilding:
    """The sequence that is being collected (``bus seq begin`` / ``add``):
    the operations collected so far."""

    ops: int


#: The answer of ``bus seq result``: the sequence that is being collected
#: (:class:`SeqBuilding`), or the one that ran last (:class:`SeqResult`).
SeqStatus = SeqBuilding | SeqResult


def parse_seq_status(data: str) -> SeqStatus:
    """Parse the ``bus seq result`` answer."""
    words = data.split()
    if words and words[0] == "state=building":
        b = Fields("bus seq result", data, ("state", "ops"))
        return SeqBuilding(ops=b.dec("ops", U32))
    f = Fields(
        "bus seq result",
        data,
        ("state", "step", "ops", "bytes", "t0", "k", "offset", "len"),
        ("err", "at", "lines", "cause", "t1", "data"),
    )
    length = f.dec("len", U32)
    payload = b"" if f.opt("data") is None else f.hex_bytes("data")
    if len(payload) != length:
        raise ParseError(
            f"bus seq result announced len={length} but carried {len(payload)} bytes: {data}"
        )
    state = _job_state(f.raw("state"))
    if state is None:
        raise f.invalid("state")
    try:
        kind = TimeKind(f.dec("k", U8))
    except ValueError:
        raise f.invalid("k") from None
    t1 = f.opt("t1")
    return SeqResult(
        state=state,
        step=f.dec("step", U32),
        ops=f.dec("ops", U32),
        bytes=f.dec("bytes", U32),
        fault=_parse_bus_fault(f),
        cause=_parse_abort_cause(f),
        t0=f.dec("t0", U64),
        t1=None if t1 is None else f.dec_of("t1", t1, U64),
        kind=kind,
        offset=f.dec("offset", U32),
        len=length,
        data=payload,
    )


@dataclass(frozen=True)
class SeqCaps:
    """Limits of the on-board sequence (``bus seq caps``)."""

    ops_max: int
    data_max: int
    est_us_max: int
    #: Deepest nesting of ``repeat`` and ``loop``.
    depth_max: int
    wait_slack_us: int
    xfer_base_us: int
    xfer_byte_us: int
    #: Most bytes one ``bus seq result`` carries.
    result_chunk: int


def parse_seq_caps(data: str) -> SeqCaps:
    """Parse the ``bus seq caps`` answer."""
    f = Fields(
        "bus seq caps",
        data,
        (
            "ops_max",
            "data_max",
            "est_us_max",
            "depth_max",
            "wait_slack_us",
            "xfer_base_us",
            "xfer_byte_us",
            "result_chunk",
        ),
    )
    return SeqCaps(
        ops_max=f.dec("ops_max", U32),
        data_max=f.dec("data_max", U32),
        est_us_max=f.dec("est_us_max", U64),
        depth_max=f.dec("depth_max", U32),
        wait_slack_us=f.dec("wait_slack_us", U32),
        xfer_base_us=f.dec("xfer_base_us", U32),
        xfer_byte_us=f.dec("xfer_byte_us", U32),
        result_chunk=f.dec("result_chunk", U32),
    )


def parse_seq_done(rest: str) -> SeqDone:
    """Parse the fields of a ``! SEQ_DONE`` event (after the name)."""
    f = Fields("SEQ_DONE event", rest, ("fn", "state"))
    state = _job_end_state(f.raw("state"))
    if state is None:
        raise f.invalid("state")
    return SeqDone(function=f.raw("fn"), state=state)


# ---------------------------------------------------------------- bursts


def _parse_burst_dir(f: Fields) -> BurstDir:
    try:
        return BurstDir(f.raw("dir"))
    except ValueError:
        raise f.invalid("dir") from None


@dataclass(frozen=True)
class BurstCaps:
    """Limits of bulk transfers (``bus burst caps``)."""

    #: Bytes of the on-board burst buffer.
    buf: int
    #: Most bytes one burst moves.
    len_max: int
    #: Most bytes of ``tx=`` a receive burst sends first.
    prefix_max: int
    #: Most data bytes of one ``! BD`` block.
    block_data: int
    lines_per_poll: int
    #: Time without progress after which a burst ends in error.
    stall_timeout_us: int


def parse_burst_caps(data: str) -> BurstCaps:
    """Parse the ``bus burst caps`` answer."""
    f = Fields(
        "bus burst caps",
        data,
        (
            "buf",
            "len_max",
            "prefix_max",
            "block_data",
            "lines_per_poll",
            "stall_timeout_us",
        ),
    )
    return BurstCaps(
        buf=f.dec("buf", U32),
        len_max=f.dec("len_max", U32),
        prefix_max=f.dec("prefix_max", U32),
        block_data=f.dec("block_data", U32),
        lines_per_poll=f.dec("lines_per_poll", U32),
        stall_timeout_us=f.dec("stall_timeout_us", U32),
    )


@dataclass(frozen=True)
class BurstRxStarted:
    """The answer of ``bus burst rx``: the burst is open."""

    len: int
    #: Bytes of the on-board buffer.
    buf: int


def parse_burst_rx_started(data: str) -> BurstRxStarted:
    """Parse the ``bus burst rx`` answer."""
    f = Fields("bus burst rx", data, ("len", "buf"))
    return BurstRxStarted(len=f.dec("len", U32), buf=f.dec("buf", U32))


@dataclass(frozen=True)
class BurstTxStarted:
    """The answer of ``bus burst tx``: the burst is open."""

    len: int
    #: Free bytes of the on-board buffer.
    free: int


def parse_burst_tx_started(data: str) -> BurstTxStarted:
    """Parse the ``bus burst tx`` answer."""
    f = Fields("bus burst tx", data, ("len", "free"))
    return BurstTxStarted(len=f.dec("len", U32), free=f.dec("free", U32))


@dataclass(frozen=True)
class BurstStat:
    """The answer of ``bus burst stat``."""

    state: JobState
    dir: BurstDir
    len: int
    #: Bytes moved on the bus.
    bytes: int
    #: Bytes the device could not deliver.
    lost: int
    blocks: int
    #: Times the clock was stopped.
    stalls: int
    buffered: int
    fault: BusFault | None
    cause: AbortCause | None


def parse_burst_stat(data: str) -> BurstStat:
    """Parse the ``bus burst stat`` answer."""
    f = Fields(
        "bus burst stat",
        data,
        ("state", "dir", "len", "bytes", "lost", "blocks", "stalls", "buffered"),
        ("err", "at", "lines", "cause"),
    )
    state = _job_state(f.raw("state"))
    if state is None:
        raise f.invalid("state")
    return BurstStat(
        state=state,
        dir=_parse_burst_dir(f),
        len=f.dec("len", U32),
        bytes=f.dec("bytes", U32),
        lost=f.dec("lost", U32),
        blocks=f.dec("blocks", U32),
        stalls=f.dec("stalls", U32),
        buffered=f.dec("buffered", U32),
        fault=_parse_bus_fault(f),
        cause=_parse_abort_cause(f),
    )


def parse_burst_free(data: str) -> int:
    """Parse the answer of ``bus burst data`` (``free=<n>``)."""
    return Fields("bus burst data", data, ("free",)).dec("free", U32)


def parse_burst_bytes(data: str) -> int:
    """Parse the answer of ``bus burst abort`` (``bytes=<n>``)."""
    return Fields("bus burst abort", data, ("bytes",)).dec("bytes", U32)


def burst_command(
    sub: str,
    fn_id: str,
    target: BusTarget,
    length: int,
    tx: bytes | None,
    unstick: bool,
) -> str:
    """``bus burst rx|tx <id> [addr=<a>|cs=<n>] len=<n> [tx=<hex>]
    [unstick=1]``."""
    if sub not in ("rx", "tx"):
        raise InvalidArgumentError(f"burst direction `{sub}` is not rx or tx")
    cmd = f"bus burst {sub} {check_fn_id(fn_id)}{_target_arg(target)}"
    cmd += f" len={check_uint('len', length, U32)}"
    cmd += _hex_arg("tx", tx)
    return cmd + _unstick_arg(unstick)


def parse_burst_done(rest: str) -> BurstDone:
    """Parse the fields of a ``! BURST_DONE`` event (after the name)."""
    f = Fields(
        "BURST_DONE event",
        rest,
        ("fn", "state", "dir", "bytes", "lost", "blocks", "stalls"),
    )
    state = _job_end_state(f.raw("state"))
    if state is None:
        raise f.invalid("state")
    return BurstDone(
        function=f.raw("fn"),
        state=state,
        dir=_parse_burst_dir(f),
        bytes=f.dec("bytes", U32),
        lost=f.dec("lost", U32),
        blocks=f.dec("blocks", U32),
        stalls=f.dec("stalls", U32),
    )


#: Version of the burst data block this decoder reads.
BD_VERSION = 1
#: ``flags`` bit 0: the clock was stopped after the previous block.
BD_FLAG_STALL = 0x01
#: ``flags`` bit 1: the last block of the burst.
BD_FLAG_END = 0x02
#: Most data bytes of one block.
BD_DATA_MAX = 377
#: Size of the fixed head: ``head`` (1) + ``seq`` (2) + ``offset`` (4).
BD_HEAD_BYTES = 7


def _bd_corrupt(msg: str) -> ParseError:
    return ParseError(f"corrupt ! BD block: {msg}")


def decode_burst_block(data: bytes) -> BurstBlock:
    """Decode the bytes of one data block. Strict: the version, the reserved
    flag bits and the data length are checked."""
    if not data:
        raise _bd_corrupt("empty block")
    head = data[0]
    if head >> 4 != BD_VERSION:
        raise _bd_corrupt(f"version {head >> 4}")
    flags = head & 0x0F
    if flags & ~(BD_FLAG_STALL | BD_FLAG_END):
        raise _bd_corrupt(f"reserved flag bits {flags:#x}")
    if len(data) < BD_HEAD_BYTES:
        raise _bd_corrupt("block ends inside the header")
    payload = bytes(data[BD_HEAD_BYTES:])
    if not 1 <= len(payload) <= BD_DATA_MAX:
        raise _bd_corrupt(f"{len(payload)} data bytes, expected 1 to {BD_DATA_MAX}")
    return BurstBlock(
        seq=data[1] | (data[2] << 8),
        offset=int.from_bytes(data[3:7], "little"),
        stall=bool(flags & BD_FLAG_STALL),
        end=bool(flags & BD_FLAG_END),
        data=payload,
    )


def decode_burst_payload(text: str) -> BurstBlock:
    """Decode the text after ``BD `` of a ``! BD`` push line (the base64)."""
    return decode_burst_block(base64_decode(text.strip()))


class BurstLossKind(str, Enum):
    """What a :class:`BurstReceiver` found wrong with a receive burst. The
    value is the word ``~ expect_burst loss=`` uses in the golden
    transcripts."""

    #: A ``! BD`` line that did not decode: the block is lost.
    MALFORMED = "malformed"
    #: The block number does not follow the one before: blocks are missing or
    #: repeated.
    SEQ_GAP = "seq_gap"
    #: The block does not start where the one before ended.
    OFFSET_GAP = "offset_gap"
    #: A block after the one that said it was the last.
    AFTER_END = "after_end"
    #: The ``! BURST_DONE`` tells more than arrived, or the last block (or the
    #: notice itself) never came.
    INCOMPLETE = "incomplete"
    #: The device itself could not deliver ``bytes`` bytes.
    LOST = "lost"
    #: The burst did not end ``done``.
    NOT_DONE = "not_done"


@dataclass(frozen=True)
class BurstLoss:
    """A loss the host has to report (SPEC-P3-BURST-003 AC2). Which of the
    other fields are set follows :attr:`kind`: ``expected`` and ``got`` for
    ``SEQ_GAP``, ``OFFSET_GAP`` and ``INCOMPLETE``, ``bytes`` for ``LOST``,
    ``state`` for ``NOT_DONE``."""

    kind: BurstLossKind
    expected: int | None = None
    got: int | None = None
    bytes: int | None = None
    state: JobState | None = None

    @property
    def name(self) -> str:
        """The word of the golden transcripts for the loss."""
        return self.kind.value


class BurstLossError(SdkError):
    """A receive burst did not arrive whole; :attr:`loss` says how."""

    code = "BURST_LOSS"

    def __init__(self, loss: BurstLoss) -> None:
        super().__init__(f"burst loss: {loss.name} ({loss})")
        self.loss = loss


class BurstReceiver:
    """The host side of one receive burst (docs/30-usb-protocol.md section
    13.6a, SPEC-P3-BURST AC2). It takes the ``! BD`` blocks in the order they
    arrive and the ``! BURST_DONE`` notice after them, and says whether the
    burst arrived whole. A loss stays: after it no later block is accepted as
    data. The SDK does not feed it by itself; the code that starts a
    ``bus_burst_rx`` makes a new receiver and passes it every
    :class:`~tcapi.types.BurstBlock` push event and the
    :class:`~tcapi.types.BurstDone` that follows (one burst runs at a time on a
    device)."""

    def __init__(self) -> None:
        self._next_seq = 0
        self._next_offset = 0
        self._blocks = 0
        self._ended = False
        self._failed: BurstLoss | None = None

    @property
    def bytes(self) -> int:
        """Bytes accepted so far."""
        return self._next_offset

    def loss(self) -> BurstLoss | None:
        """The first loss found so far, if any. It does not include a missing
        last block or notice: only :meth:`finish` can tell."""
        return self._failed

    def _fail(self, loss: BurstLoss) -> BurstLossError:
        self._failed = loss
        return BurstLossError(loss)

    def malformed(self) -> BurstLoss:
        """A ``! BD`` line arrived but did not decode (the transport reports it
        as a ``corrupt`` loss): the burst has a hole. The first loss stays the
        one reported."""
        if self._failed is None:
            self._failed = BurstLoss(BurstLossKind.MALFORMED)
        return self._failed

    def accept(self, block: BurstBlock) -> bytes:
        """Take the next block and return its data, or raise
        :class:`BurstLossError` with the loss this block shows (or the one
        found before: after a loss no block is data)."""
        if self._failed is not None:
            raise BurstLossError(self._failed)
        if self._ended:
            raise self._fail(BurstLoss(BurstLossKind.AFTER_END))
        if block.seq != self._next_seq:
            raise self._fail(
                BurstLoss(BurstLossKind.SEQ_GAP, expected=self._next_seq, got=block.seq)
            )
        if block.offset != self._next_offset:
            raise self._fail(
                BurstLoss(
                    BurstLossKind.OFFSET_GAP,
                    expected=self._next_offset,
                    got=block.offset,
                )
            )
        following = self._next_offset + len(block.data)
        if following > U32:
            raise self._fail(BurstLoss(BurstLossKind.MALFORMED))
        self._next_offset = following
        self._next_seq = (self._next_seq + 1) & U16
        self._blocks = min(self._blocks + 1, U32)
        self._ended = block.end
        return block.data

    def finish(self, done: BurstDone) -> int:
        """Judge the whole burst against its ``! BURST_DONE``: every byte and
        every block the device says it sent arrived, the last one said so, the
        device lost nothing and the burst ended ``done``. Returns the number of
        bytes; raises :class:`BurstLossError` otherwise."""
        if self._failed is not None:
            raise BurstLossError(self._failed)
        if done.state is not JobState.DONE:
            raise BurstLossError(BurstLoss(BurstLossKind.NOT_DONE, state=done.state))
        if done.lost != 0:
            raise BurstLossError(BurstLoss(BurstLossKind.LOST, bytes=done.lost))
        if (
            done.bytes != self._next_offset
            or done.blocks != self._blocks
            or not self._ended
        ):
            raise BurstLossError(
                BurstLoss(
                    BurstLossKind.INCOMPLETE,
                    expected=done.bytes,
                    got=self._next_offset,
                )
            )
        return self._next_offset


__all__ = [
    "BD_DATA_MAX",
    "BD_VERSION",
    "NO_TARGET",
    "AbortCause",
    "BurstCaps",
    "BurstLoss",
    "BurstLossError",
    "BurstLossKind",
    "BurstReceiver",
    "BurstRxStarted",
    "BurstStat",
    "BurstTxStarted",
    "BusFault",
    "BusFaultKind",
    "BusTarget",
    "CsPolarity",
    "I2cCaps",
    "I2cCfg",
    "I2cConfig",
    "I2cScan",
    "SeqBuilding",
    "SeqCaps",
    "SeqEnd",
    "SeqLoop",
    "SeqOp",
    "SeqRepeat",
    "SeqResult",
    "SeqSet",
    "SeqStarted",
    "SeqStatus",
    "SeqUntil",
    "SeqWait",
    "SeqWaitPin",
    "SeqXfer",
    "SpiBitOrder",
    "SpiCaps",
    "SpiCfg",
    "SpiConfig",
    "UartCaps",
    "UartCfg",
    "UartConfig",
    "UntilAck",
    "UntilData",
    "XferResult",
    "burst_command",
    "bus_xfer_command",
    "decode_burst_block",
    "decode_burst_payload",
    "i2c_command",
    "parse_burst_bytes",
    "parse_burst_caps",
    "parse_burst_done",
    "parse_burst_free",
    "parse_burst_rx_started",
    "parse_burst_stat",
    "parse_burst_tx_started",
    "parse_i2c_caps",
    "parse_i2c_config",
    "parse_i2c_scan",
    "parse_seq_aborted",
    "parse_seq_caps",
    "parse_seq_done",
    "parse_seq_started",
    "parse_seq_status",
    "parse_spi_caps",
    "parse_spi_config",
    "parse_uart_caps",
    "parse_uart_config",
    "parse_uart_queued",
    "parse_uart_rx",
    "parse_uart_tx_done",
    "parse_xfer_result",
    "seq_command",
    "seq_ops_text",
    "spi_cfg_command",
    "spi_xfer_command",
    "uart_cfg_command",
    "uart_send_command",
]
