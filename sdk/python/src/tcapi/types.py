"""v2 data types and the channel / pin convention (REF-V2 sections 2 and
4.2). Mirrors the Rust reference implementation (``sdk/rust/src/types.rs``).

Every bit mask on the wire is a **physical GP bit position**. Logical
channels ``ch0..ch24`` are a host-side display concept only; use
:func:`ch_to_gp`, :func:`gp_to_ch`, :func:`pin_label` and
:data:`VALID_DIO_MASK` instead of re-deriving bit positions.

``dataclasses.asdict`` yields the snake_case JSON form directly
(docs/sdk-api-design.md section 6); :meth:`Capabilities.to_json_dict`
renames the Python-keyword field ``in_`` to the wire key ``in``.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from enum import Enum, IntEnum
from typing import Any

from .errors import InvalidArgumentError

#: The only protocol version this SDK speaks (``version`` reports ``proto=2``).
PROTO_VERSION = 2

#: Bit mask of the DIO pins: GP0-GP22, GP26, GP27 (R-P2).
VALID_DIO_MASK = 0x0C7FFFFF

#: Number of DIO channels (``ch0..ch24``).
DIO_CHANNELS = 25

#: Most bytes of draft text one ``map stage`` row carries (``data=``). With
#: the ``map stage row=<i> of=<n> data=`` prefix a row stays far below the
#: 256 byte line limit.
STAGE_ROW_DATA_BYTES = 200

#: Most bytes of one draft item (``map stage`` splits drafts at items).
STAGE_ITEM_MAX_BYTES = STAGE_ROW_DATA_BYTES

#: Pattern tick: one ``hold_ticks`` unit in nanoseconds.
PATTERN_TICK_NS = 200


def stage_lines(items: list[str]) -> list[str]:
    """The ``map stage`` lines (``count=`` line, then the rows) for the draft
    items. Greedy rows: an item never straddles a row and a row's data stays
    within :data:`STAGE_ROW_DATA_BYTES`, which is also what the firmware's own
    transcripts do. An item longer than a row still gets a row of its own; the
    caller refuses such items first."""
    rows: list[str] = []
    for item in items:
        if rows and len(rows[-1]) + 1 + len(item) <= STAGE_ROW_DATA_BYTES:
            rows[-1] += ";" + item
        else:
            rows.append(item)
    n = len(rows)
    return [f"map stage count={n}"] + [
        f"map stage row={i} of={n} data={data}" for i, data in enumerate(rows)
    ]


#: First GP pin that is shifted past the unusable GP23-GP25 (ch23 -> GP26).
_FIRST_RELOCATED_GP = 26
#: First channel that is relocated (ch23).
_FIRST_RELOCATED_CH = 23
#: Highest GP number that is a DIO pin.
_LAST_DIO_GP = 27

_U32_MAX = 0xFFFFFFFF


def ch_to_gp(ch: int) -> int:
    """Physical GP pin of logical channel ``ch`` (ch0-22 -> GP0-22,
    ch23 -> GP26, ch24 -> GP27)."""
    if 0 <= ch < _FIRST_RELOCATED_CH:
        return ch
    if _FIRST_RELOCATED_CH <= ch < DIO_CHANNELS:
        return ch - _FIRST_RELOCATED_CH + _FIRST_RELOCATED_GP
    raise InvalidArgumentError(
        f"channel ch{ch} is out of range (ch0-ch{DIO_CHANNELS - 1})"
    )


def gp_to_ch(gp: int) -> int:
    """Logical channel of physical GP pin ``gp``; fails for non-DIO pins
    (GP23-GP25, GP28 and above)."""
    if 0 <= gp < _FIRST_RELOCATED_CH:
        return gp
    if _FIRST_RELOCATED_GP <= gp <= _LAST_DIO_GP:
        return gp - _FIRST_RELOCATED_GP + _FIRST_RELOCATED_CH
    raise InvalidArgumentError(f"GP{gp} is not a DIO pin")


def pin_label(gp: int) -> str:
    """Display label for physical GP pin ``gp``, e.g. ``GP26 (ch23)``."""
    return f"GP{gp} (ch{gp_to_ch(gp)})"


def check_dio_mask(name: str, mask: int) -> None:
    """Reject a mask that is not a u32 or has bits outside
    :data:`VALID_DIO_MASK` (R-PIN2)."""
    if mask < 0:
        raise InvalidArgumentError(f"{name} {mask} is negative")
    if mask & ~VALID_DIO_MASK:
        raise InvalidArgumentError(
            f"{name} {mask:#010x} has bits outside the DIO pins "
            f"({VALID_DIO_MASK:#010x})"
        )


@dataclass
class VersionInfo:
    major: int
    minor: int
    patch: int
    protocol_version: int

    @property
    def fw(self) -> str:
        """Firmware version as reported by ``version`` (``0.1.3``)."""
        return f"{self.major}.{self.minor}.{self.patch}"


#: ``caps.features`` bit 0: multi-device clock sync (``sync`` commands).
FEAT_SYNC = 0x01

#: ``caps.features`` bit 1: reset commands (``pattern reset`` / ``reset`` /
#: ``bootsel``). Set by FW v0.1.3+.
FEAT_RESET = 0x02

#: ``caps.features`` bit 2: ``wdog``, ``safety``, ``failsafe clear``,
#: ``! FAILSAFE``.
FEAT_WDOG = 0x04

#: ``caps.features`` bit 3: ``excl`` (exclusive output groups).
FEAT_EXCL = 0x08

#: ``caps.features`` bit 4: ``outputs reset``.
FEAT_OUTRESET = 0x10

#: ``caps.features`` bit 5: ``rstinfo``.
FEAT_RSTINFO = 0x20

#: ``caps.features`` bit 6: ``usbsafe``.
FEAT_USBSAFE = 0x40

#: ``caps.features`` bit 7: ``pads``.
FEAT_PADS = 0x80

#: ``caps.features`` bit 8: ``sync start_at``.
FEAT_START_AT = 0x100

#: The mask of all defined feature bits (bits 0-8).
FEATURE_MASK = 0x1FF


class Feature(Enum):
    """One feature bit of ``caps feat=`` (protocol-reference.md section 4,
    ``caps``). A host sends a command only when its bit is set. Iterating
    the enum yields the features in bit order (bit 0 first)."""

    SYNC = FEAT_SYNC
    RESET = FEAT_RESET
    WDOG = FEAT_WDOG
    EXCL = FEAT_EXCL
    OUTRESET = FEAT_OUTRESET
    RSTINFO = FEAT_RSTINFO
    USBSAFE = FEAT_USBSAFE
    PADS = FEAT_PADS
    START_AT = FEAT_START_AT

    @property
    def bit(self) -> int:
        """The ``caps.features`` bit of this feature."""
        return self.value


@dataclass
class Capabilities:
    """``caps`` response (``OK dio=25 out=0 in=25 tick_hz=150000000
    pattern_tick_hz=5000000 pattern=256 ring=16384 sync_period_min=1000
    sync_period_max=1500000000 feat=0x000001ff evbuf=16384
    warp_max=1500000000``)."""

    #: Number of DIO pins (25).
    dio: int
    #: Pins currently configured as outputs.
    out: int
    #: Pins currently configured as inputs (wire key ``in``).
    in_: int
    #: Frequency of the device time base in Hz: the unit of every time value
    #: (``ts get`` ``t=``, ``sync`` ticks, ``! TS`` times). 150 MHz on the
    #: RP2350.
    tick_hz: int
    #: Frequency of the pattern step clock in Hz (``hold_ticks`` unit).
    pattern_tick_hz: int
    #: Maximum number of pattern steps (wire key ``pattern``).
    pattern_max: int
    #: Timestamp ring capacity in events.
    ring: int
    #: Shortest sync period the device accepts, in ticks.
    sync_period_min: int
    #: Longest sync period the device accepts, in ticks.
    sync_period_max: int
    #: Feature bit mask (``FEAT_*``, wire key ``feat``).
    features: int
    #: Capacity of the device event buffer behind ``subscribe on``, in events.
    evbuf: int
    #: Largest correction the sync servo applies to the local clock, in ticks.
    warp_max: int

    def has(self, feature: Feature) -> bool:
        """True if the feature bit is set in ``features``."""
        return (self.features & feature.bit) != 0

    def feature_list(self) -> list[Feature]:
        """The defined features whose bit is set, in bit order."""
        return [f for f in Feature if self.has(f)]

    def has_sync(self) -> bool:
        """True if bit 0 of ``features`` (sync capability) is set."""
        return self.has(Feature.SYNC)

    def has_reset(self) -> bool:
        """True if the device supports ``pattern reset`` / ``reset`` /
        ``bootsel`` (FW v0.1.3+)."""
        return self.has(Feature.RESET)

    def to_json_dict(self) -> dict[str, Any]:
        """The cross-language JSON form: ``in_`` is spelled ``in``."""
        data = asdict(self)
        data["in"] = data.pop("in_")
        return data


#: Smallest enabled watchdog timeout in milliseconds (``wdog <ms>``).
WDOG_MIN_MS = 100

#: Largest watchdog timeout in milliseconds.
WDOG_MAX_MS = 10_000

#: Most exclusive groups the device holds (``excl set``).
MAX_EXCLUSIVE_GROUPS = 16


class FailsafeCause(str, Enum):
    """Why the failsafe latch is set (``safety cause=``,
    ``! FAILSAFE cause=``). The value is the wire spelling."""

    NONE = "none"
    WDOG = "wdog"
    USB = "usb"


class ResetCause(str, Enum):
    """Cause of the last restart (``rstinfo cause=``). The value is the
    wire spelling."""

    POR = "por"
    WDT = "wdt"
    SOFT = "soft"
    BOR = "bor"
    OTHER = "other"


@dataclass
class SafetyState:
    """``safety`` response: the volatile safety state of the device."""

    #: Configured watchdog timeout in milliseconds, ``0`` = disabled.
    wdog_ms: int
    #: Time left, rounded up, read before this command restarted the timer;
    #: ``0`` when disabled or latched.
    remaining_ms: int
    #: The failsafe latch.
    failsafe: bool
    #: The cause of the latch (the first cause is kept); ``NONE`` exactly
    #: when ``failsafe`` is false.
    cause: FailsafeCause
    #: The ``usbsafe`` setting.
    usbsafe: bool
    #: Number of exclusive groups (0-16).
    excl: int


@dataclass
class ResetInfo:
    """``rstinfo`` response: the cause and time of the last restart."""

    cause: ResetCause
    #: Milliseconds since the restart.
    uptime_ms: int
    #: A value that differs at every restart; a changed value tells the host
    #: the device restarted and its safety settings must be re-applied.
    boot: int


@dataclass
class Pads:
    """``pads`` response: the recorded outputs and the level read back from
    the pads of the output pins, both logical. A difference means something
    outside the device drives the pin."""

    out: int
    pad: int


@dataclass
class DeviceInfo:
    uid: str
    device_number: int | None
    port: str
    version: str | None


@dataclass
class IoState:
    """``state`` response: input and output levels as physical GP bit
    masks (logical levels)."""

    inputs: int
    outputs: int


@dataclass
class PinMap:
    """The digital I/O part of the pin map: the 8 ``key=value`` fields of
    ``map get`` (``v=3 fn_count=<n> flags=... edge=...``). All masks are
    physical GP bits. Pins owned by a function instance appear in none of
    the masks."""

    #: Reserved, must be 0 in v2.
    flags: int
    #: ``dir``: 1 = output.
    direction: int
    #: ``pu``: pull-up (inputs only, exclusive with ``pull_down``).
    pull_up: int
    #: ``pd``: pull-down (inputs only).
    pull_down: int
    #: ``def``: initial output level (outputs only).
    out_default: int
    #: ``opol``: output polarity inversion (outputs only).
    out_polarity: int
    #: ``ipol``: input polarity inversion (inputs only).
    in_polarity: int
    #: ``edge``: inputs watched for input events (``subscribe on``, ``ts arm``).
    edge: int

    @classmethod
    def default(cls) -> PinMap:
        """The device's default map: every pin an input with pull-down and
        edge events enabled (R-M4)."""
        return cls(
            flags=0,
            direction=0,
            pull_up=0,
            pull_down=VALID_DIO_MASK,
            out_default=0,
            out_polarity=0,
            in_polarity=0,
            edge=VALID_DIO_MASK,
        )

    def validate(self) -> None:
        """Check every R-M1 rule; the error names the offending field."""
        outputs = self.direction
        inputs = VALID_DIO_MASK & ~self.direction
        if self.flags != 0:
            raise InvalidArgumentError(
                f"flags {self.flags:#04x}: all bits are reserved and must be 0"
            )
        check_dio_mask("direction", self.direction)

        def subset(name: str, value: int, allowed: int, what: str) -> None:
            if value < 0 or value & ~allowed:
                raise InvalidArgumentError(
                    f"{name} {value:#010x} has bits that are not {what}"
                )

        subset("pull_up", self.pull_up, inputs, "DIO input pins")
        subset("pull_down", self.pull_down, inputs, "DIO input pins")
        if self.pull_up & self.pull_down:
            raise InvalidArgumentError(
                f"pull_up & pull_down {self.pull_up & self.pull_down:#010x}: "
                "a pin cannot have both pulls"
            )
        subset("out_default", self.out_default, outputs, "output pins")
        subset("out_polarity", self.out_polarity, outputs, "output pins")
        subset("in_polarity", self.in_polarity, inputs, "DIO input pins")
        subset("edge", self.edge, inputs, "DIO input pins")

    def to_stage_commands(self) -> list[str]:
        """The ``map stage`` command lines that load this map as a draft
        (docs/20-pin-map.md section 8.2): ``map stage count=<n>`` followed by
        ``map stage row=<i> of=<n> data=<items>`` lines, each row at most
        :data:`STAGE_ROW_DATA_BYTES` bytes of data (the same row breaks as the
        firmware's own transcripts). Every DIO pin is stated, so the draft
        equals this map and has no function instances. Refuses to encode an
        invalid map."""
        return stage_lines(self._draft_items())

    def to_draft(self) -> str:
        """The draft that states this map, as the text
        :meth:`~tcapi.connection.Connection.map_stage` takes
        (``version=3;[pins];GP0=...;...``, items separated by ``;``). Every DIO
        pin is stated and no function instance, so staging, checking and
        committing it replaces the whole map with this one; a function instance
        the device runs is then removed (or refused with ``ERR BUSY``).
        Refuses to encode an invalid map."""
        return ";".join(self._draft_items())

    def _draft_items(self) -> list[str]:
        self.validate()
        items = ["version=3", "[pins]"]
        for gp in range(32):
            bit = 1 << gp
            if not VALID_DIO_MASK & bit:
                continue
            if self.direction & bit:
                attrs = (
                    f"dir=out,def={_bool(self.out_default & bit)},"
                    f"invert={_bool(self.out_polarity & bit)}"
                )
            else:
                if self.pull_up & bit:
                    pull = "up"
                elif self.pull_down & bit:
                    pull = "down"
                else:
                    pull = "none"
                attrs = (
                    f"dir=in,pull={pull},invert={_bool(self.in_polarity & bit)},"
                    f"edge={_bool(self.edge & bit)}"
                )
            items.append(f"GP{gp}={attrs}")
        return items


def _bool(mask: int) -> str:
    return "true" if mask else "false"


@dataclass
class MapView:
    """``map get`` response: the digital I/O map and the number of function
    instances (``OK v=3 fn_count=<n> flags=0x00 dir=... edge=...``)."""

    #: The digital I/O part. Valid (R-M1) or the response is refused.
    pins: PinMap
    #: Number of function instances in the active map.
    fn_count: int


@dataclass
class PatternStep:
    """One pattern step: output levels held for ``hold_ticks`` pattern
    ticks."""

    #: Logical output value (physical GP bits, subset of the direction mask).
    out_bits: int
    #: Hold time in pattern ticks of :data:`PATTERN_TICK_NS` ns; at least 1.
    hold_ticks: int

    def validate(self) -> None:
        """Check host-side limits: DIO bits only, 1..u32 ticks."""
        check_dio_mask("out_bits", self.out_bits)
        if not 1 <= self.hold_ticks <= _U32_MAX:
            raise InvalidArgumentError(
                f"hold_ticks {self.hold_ticks} must be between 1 and {_U32_MAX}"
            )

    def to_text(self) -> str:
        """Text form for ``pattern add``: ``<out_bits>:<hold_ticks>``,
        e.g. ``0x1:5``."""
        self.validate()
        return f"{self.out_bits:#x}:{self.hold_ticks}"

    def hold_ns(self) -> int:
        """Hold time in nanoseconds (the tick part only; the fixed ~133 ns
        PIO overhead of each step is not included, R-PT5)."""
        return self.hold_ticks * PATTERN_TICK_NS


def hold_ticks_from_ns(ns: int) -> int:
    """Convert a hold time in nanoseconds to pattern ticks. Only exact
    multiples of :data:`PATTERN_TICK_NS` are accepted (never rounded); the
    result must be between 1 and ``u32::MAX`` ticks."""
    if ns % PATTERN_TICK_NS != 0:
        raise InvalidArgumentError(
            f"{ns} ns is not a multiple of the {PATTERN_TICK_NS} ns pattern tick"
        )
    ticks = ns // PATTERN_TICK_NS
    if ticks < 1:
        raise InvalidArgumentError("hold time must be at least one tick")
    if ticks > _U32_MAX:
        raise InvalidArgumentError(f"{ns} ns exceeds the u32 tick range")
    return ticks


class PatternMode(str, Enum):
    ONCE = "once"
    LOOP = "loop"


class PatternState(str, Enum):
    IDLE = "idle"
    #: Pattern data loaded but not started (FW state 1).
    LOADED = "loaded"
    RUNNING = "running"
    DONE = "done"


@dataclass
class PatternStatus:
    """``pattern status`` response."""

    state: PatternState
    #: Step being output while running, else 0.
    step: int
    #: Completed passes.
    loops: int
    #: Number of steps in the pattern buffer.
    total: int


class EdgeMode(str, Enum):
    RISING = "rising"
    FALLING = "falling"
    BOTH = "both"


@dataclass
class TsStatus:
    """``ts status`` response."""

    armed: bool
    #: Events waiting in the device ring.
    pending: int
    #: The ring overflowed since the last ``ts get``.
    overflow: bool
    #: Peak number of events held in the device event buffer.
    maxused: int


class TimeKind(IntEnum):
    """Which time base a timestamp is on (``k=`` of ``ts get``,
    ``time_kind`` of a ``! TS`` block). The value is the wire code."""

    #: The device's own tick counter (``k=0``): not synchronised.
    LOCAL = 0
    #: The time base of the sync master, servo locked (``k=1``).
    GLOBAL = 1
    #: The time base of the sync master, servo in holdover (``k=2``).
    HOLDOVER = 2


@dataclass
class TimestampEvent:
    """One captured edge of ``ts get``: ``in=<inputs> t=<ticks> k=<kind>``."""

    #: Logical input values within the armed mask (polarity applied).
    inputs: int
    #: 64-bit time in device ticks (:attr:`Capabilities.tick_hz` per second).
    ticks: int
    #: The time base ``ticks`` is on.
    kind: TimeKind


@dataclass
class TimestampResult:
    events: list[TimestampEvent] = field(default_factory=list)
    #: ``True`` if the FW reported a ring overflow since the last ``ts get``
    #: (i.e. events were dropped).
    overflow: bool = False


class SyncServo(str, Enum):
    """State of the sync servo (``sync status state=``); the value is the
    wire spelling."""

    #: Not synchronised: the local clock.
    UNSYNCED = "unsynced"
    #: Waiting for pulses to lock on.
    ACQUIRING = "acquiring"
    #: Locked to the master.
    LOCKED = "locked"
    #: The master went away; the last correction is held.
    HOLDOVER = "holdover"


class StartDropReason(str, Enum):
    """Why a ``sync start_at`` was dropped (``start_reason=``); the value is
    the wire spelling."""

    #: The servo was not locked before loading.
    NOT_LOCKED = "not_locked"
    #: The pulse to start on passed before loading.
    PAST = "past"
    #: The pulse count was out of range.
    TOO_FAR = "too_far"
    #: The pattern could not start at the loading pass.
    PATTERN_REFUSED = "pattern_refused"
    #: The pattern engine refused.
    ENGINE_REFUSED = "engine_refused"
    #: The lock was lost after loading.
    LOCK_LOST = "lock_lost"
    #: It started clearly earlier than the target and was stopped.
    EARLY_FIRE = "early_fire"


class SyncStart(str, Enum):
    """What became of the last ``sync start_at`` (``sync status start=``)."""

    #: No start is pending or recorded.
    IDLE = "idle"
    #: Accepted, not yet loaded into the trigger.
    SCHEDULED = "scheduled"
    #: Loaded; the trigger is counting pulses.
    ARMED = "armed"
    #: The pattern started.
    STARTED = "started"
    #: Dropped; :attr:`SyncStatus.start_reason` says why.
    DROPPED = "dropped"


@dataclass
class SyncStatus:
    """``sync status`` response."""

    state: SyncServo
    #: Servo generation (wraps at 256).
    generation: int
    #: Estimated frequency difference to the master, in ppm.
    freq_ppm: float
    #: Latest residual in ticks (positive: ahead).
    residual_tick: int
    #: Time spent in holdover, in ms (0 outside holdover).
    holdover_ms: int
    #: The pulse period this device expects, in ticks.
    period_tick: int
    #: The interval between the last two valid pulses, in ticks (0 until two
    #: were seen). Differs from ``period_tick`` when the periods were not
    #: matched.
    seen_tick: int
    #: What became of the last ``sync start_at``.
    start: SyncStart
    #: Set exactly when ``start`` is :attr:`SyncStart.DROPPED`.
    start_reason: StartDropReason | None = None


# --- push events ---


@dataclass
class InputEvent:
    """One input change of a ``! TS`` block: the logical level of every
    captured pin after the edge, and the time of the edge."""

    #: Time in device ticks, on the block's :attr:`EventBlock.kind` base.
    ticks: int
    #: Logical input word after the change (polarity applied).
    inputs: int


@dataclass
class EventBlock:
    """One decoded ``! TS <base64>`` block (docs/30-usb-protocol.md
    section 14.2)."""

    #: Block number, counting from 0 at every ``subscribe on`` and wrapping
    #: at 65536. The host detects lost blocks from gaps.
    seq: int
    #: The device lost events of an unknown number (PIO FIFO stall) before
    #: this block.
    stall: bool
    #: The last block of the subscription (sent ahead of the ``OK`` of
    #: ``subscribe off``).
    end: bool
    #: Events the device counted and dropped between the previous accepted
    #: event and the first of this block.
    lost: int
    #: The time base of every time in the block.
    kind: TimeKind
    #: The events, oldest first.
    events: list[InputEvent] = field(default_factory=list)


class BlockStream(str, Enum):
    """Which numbering of ``! TS`` blocks a loss was found in. The input event
    blocks (version 1) and the shift sample blocks (version 2) each count their
    ``seq`` from 0, so a gap means a different thing in each."""

    #: Input event blocks (``! TS`` version 1).
    INPUTS = "inputs"
    #: Shift register sample blocks (``! TS`` version 2).
    SHIFT = "shift"


@dataclass
class SeqGapLoss:
    """Blocks are missing: ``missing`` blocks were expected between the last
    block and the one with ``seq == got``, in the numbering of ``stream``."""

    expected: int
    got: int
    missing: int
    stream: BlockStream = BlockStream.INPUTS


@dataclass
class CorruptLoss:
    """A ``! TS`` line could not be decoded (bad base64, a length that does
    not match its ``count``, reserved codes; a malformed ``! FAILSAFE`` and
    the like; an over-long line). Its content is lost. ``stream`` names the
    block numbering the damaged block belonged to when its header still shows
    it (a ``! TS`` line whose version could be read), and is ``None``
    otherwise."""

    reason: str
    stream: BlockStream | None = None


@dataclass
class OverflowLoss:
    """This subscriber did not take events fast enough and the SDK's queue
    was full: ``pushes`` pushes from the device were dropped for it,
    ``events`` input events among them."""

    pushes: int
    events: int


#: A loss the host found itself while receiving the stream (a push event,
#: delivered in order ahead of the block that revealed it). Losses the device
#: counted travel in the block (:attr:`EventBlock.lost`,
#: :attr:`EventBlock.stall`).
StreamLoss = SeqGapLoss | CorruptLoss | OverflowLoss


@dataclass
class PatternDoneEvent:
    loops: int


@dataclass
class PatternTimeoutEvent:
    """Pattern aborted by the FW wall-clock safety budget. The output latch
    keeps the last step value until the host issues ``write`` or
    ``pattern reset``."""

    loops: int


@dataclass
class FailsafeEvent:
    """``! FAILSAFE cause=<wdog|usb>``: the failsafe latch was set (a device
    with ``FEAT_WDOG``). Events can be missed; ``safety`` is the source of
    truth. ``cause`` is never ``FailsafeCause.NONE``."""

    cause: FailsafeCause


@dataclass
class ShiftBlockSample:
    """One sample of a shift block of the event stream."""

    #: The number of the period the sample was taken in.
    period: int
    #: Time in device ticks on the block's time base.
    ticks: int
    #: The sample, big endian, ``ceil(bits / 8)`` bytes.
    value: bytes


@dataclass
class ShiftBlock:
    """One decoded shift block: ``! TS <base64>`` with block version 2
    (docs/30-usb-protocol.md section 14.12), the periodic samples of one
    ``shift_in_per`` instance while ``subscribe on`` is in effect."""

    #: Block number of the shift blocks (all instances share one count; it
    #: starts at 0 with every subscription), apart from the numbering of the
    #: input event blocks.
    seq: int
    #: The instance the samples belong to.
    function: str
    #: Width of every sample.
    bits: int
    #: Periods lost before the first sample of the block.
    lost: int
    #: The time base of the times; ``None`` for a block without samples.
    kind: TimeKind | None
    samples: list[ShiftBlockSample] = field(default_factory=list)


@dataclass
class ShiftChange:
    """``! SHIFT_CHANGE fn=<id> value=0x<hex> changed=0x<hex> t=<ticks>``: a
    periodic input changed and the change held for ``stable_reads`` reads."""

    function: str
    #: The new value, big endian.
    value: bytes
    #: The bits that differ from the previous stable value (all set for the
    #: first one), big endian.
    changed: bytes
    #: Time of the change in device ticks.
    ticks: int


@dataclass
class ClkDoneEvent:
    """``! CLK_DONE fn=<id>``: a counted clock output sent its last pulse."""

    function: str


@dataclass
class ServoDoneEvent:
    """``! SERVO_DONE fn=<id>``: a speed-limited servo move reached its
    target."""

    function: str


@dataclass
class UartTxDoneEvent:
    """``! UART_TX_DONE fn=<id>``: the last stop bit of a ``uart send`` is
    out."""

    function: str


class JobState(str, Enum):
    """How an on-board sequence or burst stands (``state=``)."""

    RUNNING = "running"
    DONE = "done"
    ERROR = "error"
    ABORTED = "aborted"


@dataclass
class SeqDone:
    """``! SEQ_DONE fn=<id> state=<done|error|aborted>``: a sequence ended;
    read the outcome with ``bus seq result``."""

    function: str
    #: ``DONE``, ``ERROR`` or ``ABORTED``.
    state: JobState


@dataclass
class UartRx:
    """``! UART_RX fn=<id> len=<n> [data=<hex>] lost=<n> framing=<n>
    [err=FRAMING]``: bytes the receiver took, with the losses since the last
    notice."""

    function: str
    #: The bytes received (at most 32 a line); empty when only an error is
    #: reported.
    data: bytes
    #: Bytes the receive ring overwrote before they were taken.
    lost: int
    #: Frames with a low stop bit since the last notice.
    framing: int
    #: The line carries ``err=FRAMING``.
    framing_error: bool


class BurstDir(str, Enum):
    """The direction of a burst (``dir=``)."""

    RX = "rx"
    TX = "tx"


@dataclass
class BurstBlock:
    """One ``! BD <base64>`` data block of a receive burst
    (docs/30-usb-protocol.md section 13.6a). Decoding a block checks only the
    block itself; the host judges the stream with a
    :class:`~tcapi.bus.BurstReceiver`."""

    #: Block number, from 0 for each burst.
    seq: int
    #: Position of the first data byte in the burst.
    offset: int
    #: The clock was stopped after the previous block.
    stall: bool
    #: The last block of the burst.
    end: bool
    #: 1 to 377 bytes.
    data: bytes


@dataclass
class BurstDone:
    """``! BURST_DONE fn=<id> state=<done|error|aborted> dir=<rx|tx> bytes=<n>
    lost=<n> blocks=<n> stalls=<n>``: a burst ended. The notice of a receive
    burst comes after its last block."""

    function: str
    state: JobState
    dir: BurstDir
    #: Bytes moved on the bus.
    bytes: int
    #: Bytes the device could not deliver; 0 for ``done``.
    lost: int
    blocks: int
    stalls: int


@dataclass
class UnknownEvent:
    """A ``! ...`` line of none of the kinds this SDK knows (a newer device, or
    a ``! TS`` block of another version), kept whole so it is observable.
    Rust ``PushEvent::Unknown``, TypeScript ``unknown`` and C# ``UnknownEvent``
    are the same value. The transport logs it and drops it; it does not reach
    a subscriber."""

    #: The text after ``! ``, with surrounding blanks trimmed.
    raw: str


#: A push event from the device (``! ...`` lines) or a loss the host found.
#: ``! TS`` blocks arrive as :class:`EventBlock` (version 1) or
#: :class:`ShiftBlock` (version 2). :class:`UnknownEvent` is only returned by
#: the parser; the transport never delivers it.
PushEvent = (
    EventBlock
    | SeqGapLoss
    | CorruptLoss
    | OverflowLoss
    | PatternDoneEvent
    | PatternTimeoutEvent
    | FailsafeEvent
    | ShiftBlock
    | ShiftChange
    | ClkDoneEvent
    | ServoDoneEvent
    | SeqDone
    | UartRx
    | UartTxDoneEvent
    | BurstBlock
    | BurstDone
    | UnknownEvent
)
