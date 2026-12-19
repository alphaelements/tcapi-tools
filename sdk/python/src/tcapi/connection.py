"""High-level typed connection to one Tcapi-DIO device.
Mirrors ``sdk/rust/src/connection.rs``.

Opening a connection asserts DTR and issues ``version``; any ``proto`` other
than 2 fails with :class:`~tcapi.errors.UnsupportedFirmwareError` (R-U2).

The SDK owns ``subscribe``: :meth:`Connection.subscribe_events` returns an
:class:`EventSubscription`; the subscriber count of the connection going
0 -> 1 sends ``subscribe on``, 1 -> 0 sends ``subscribe off`` (R-H4). There
is one device subscription per connection, fanned out to every subscriber.
"""

from __future__ import annotations

import contextlib
import queue
import threading
from typing import TYPE_CHECKING

from . import bus, instance, protocol
from .discovery import discover, find_by_device_number, find_by_uid, select_sole_device
from .errors import (
    InvalidArgumentError,
    ParseError,
    SafetyMismatchError,
    SdkError,
    UnsupportedFirmwareError,
)
from .fields import U32, Fields, require_count
from .heartbeat import FailureCallback, Heartbeat, heartbeat_period
from .safety import SafetyConfig
from .stream import XferDiag, parse_xfer_diag
from .transport import PortLike, Transport
from .types import (
    PROTO_VERSION,
    Capabilities,
    DeviceInfo,
    EdgeMode,
    EventBlock,
    IoState,
    MapView,
    OverflowLoss,
    Pads,
    PatternMode,
    PatternStatus,
    PatternStep,
    PushEvent,
    ResetInfo,
    SafetyState,
    SyncStatus,
    TimestampResult,
    TsStatus,
    VersionInfo,
)

if TYPE_CHECKING:
    # Annotation-only (annotations are not evaluated at runtime here), so
    # this adds no runtime dependency; `typing.Self` needs Python 3.11.
    from typing_extensions import Self


#: Most pages ``caps fn`` may take. The device has far fewer kinds than this
#: would hold; the bound keeps a device that never stops paging from holding
#: the caller.
_CAPS_FN_MAX_PAGES = 64


def _u32(what: str, value: int) -> int:
    """A u32 argument of a command line."""
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= U32:
        raise InvalidArgumentError(f"{what} {value} is not an unsigned 32-bit integer")
    return value


#: Pushes a subscriber may leave unread before the SDK starts dropping for
#: it. A block carries up to 128 events and arrives at most every 2 ms, so
#: this holds several seconds of a saturated stream.
EVENT_QUEUE_CAPACITY = 4096


class EventSubscription:
    """A subscriber of the connection's push events (``! TS`` blocks as
    :class:`~tcapi.types.EventBlock`, ``! PATTERN_DONE``,
    ``! PATTERN_TIMEOUT``, ``! FAILSAFE``), and of the losses the host finds
    (:class:`~tcapi.types.SeqGapLoss`, :class:`~tcapi.types.CorruptLoss`,
    :class:`~tcapi.types.OverflowLoss`), delivered in order.

    Events are queued as they arrive, including while commands are in
    flight. The queue holds :data:`EVENT_QUEUE_CAPACITY` pushes; a subscriber
    that falls further behind loses pushes, which is reported (as an
    :class:`~tcapi.types.OverflowLoss`) ahead of the next push that fits. The
    reader thread never blocks on a subscriber, so responses keep flowing.
    :meth:`close` (or leaving the ``with`` block) detaches the subscriber; the
    last one to leave turns the device subscription off.
    """

    def __init__(self, connection: Connection) -> None:
        self._connection = connection
        self._events: queue.Queue[PushEvent] = queue.Queue(EVENT_QUEUE_CAPACITY)
        self._closed = False
        # What was dropped since the last push that fitted (reader thread
        # only).
        self._dropped_pushes = 0
        self._dropped_events = 0

    def get(self, timeout: float | None = None) -> PushEvent:
        """Next event; blocks up to ``timeout`` seconds (forever when
        ``None``). Raises :class:`queue.Empty` when none arrived."""
        return self._events.get(timeout=timeout)

    def get_nowait(self) -> PushEvent:
        """Next event without blocking; raises :class:`queue.Empty`."""
        return self._events.get_nowait()

    @property
    def closed(self) -> bool:
        return self._closed

    def close(self) -> None:
        """Detach from the connection. Idempotent; a no-op once the
        connection itself is closed."""
        self._connection._unsubscribe(self)

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()

    def _deliver(self, event: PushEvent) -> None:
        """Queue ``event`` without ever blocking. A full queue drops the push
        and remembers it; the loss is announced before the next push that
        fits."""
        if self._dropped_pushes:
            notice = OverflowLoss(
                pushes=self._dropped_pushes, events=self._dropped_events
            )
            try:
                self._events.put_nowait(notice)
            except queue.Full:
                self._note_drop(event)
                return
            self._dropped_pushes = 0
            self._dropped_events = 0
        try:
            self._events.put_nowait(event)
        except queue.Full:
            self._note_drop(event)

    def _note_drop(self, event: PushEvent) -> None:
        self._dropped_pushes += 1
        if isinstance(event, EventBlock):
            self._dropped_events += len(event.events)


class Connection:
    """An open connection to a Tcapi-DIO device."""

    def __init__(self, transport: Transport, port_path: str) -> None:
        self._transport = transport
        self._port_path = port_path
        self._subscribers: list[EventSubscription] = []
        # Serialises subscriber-count transitions, including the
        # `subscribe on/off` command they trigger.
        self._subscription_lock = threading.Lock()
        # Guards the list itself. Separate because the reader thread takes it
        # to fan events out and must never wait for a command in flight (the
        # command's response is delivered by that same reader thread).
        self._list_lock = threading.Lock()
        self._closed = False
        # Running heartbeats, so `close` can tell them to end.
        self._heartbeats: list[Heartbeat] = []
        self._heartbeat_lock = threading.Lock()
        self._transport.set_event_callback(self._fan_out)
        try:
            self._version = self._handshake()
        except BaseException:
            self._close_transport_after_failure()
            raise

    # --- constructors ---

    @classmethod
    def open(cls, port: str) -> Connection:
        """Open a connection to the device at the given serial port path:
        asserts DTR, sends ``version`` and requires ``proto=2``."""
        return cls(Transport.open(port), port)

    @classmethod
    def open_by_uid(cls, uid: str) -> Connection:
        """Discover devices and connect to the one with the given UID."""
        device = find_by_uid(discover(), uid)
        return cls.open(device.port)

    @classmethod
    def open_by_device_number(cls, n: int) -> Connection:
        """Discover devices and connect by device number."""
        device = find_by_device_number(discover(), n)
        return cls.open(device.port)

    @classmethod
    def open_sole_device(cls) -> Connection:
        """Discover devices and connect to the sole connected device."""
        device = select_sole_device(discover())
        return cls.open(device.port)

    @classmethod
    def from_port(cls, port: PortLike) -> Connection:
        """Wrap an already-open port (fake-port tests, custom transports).
        The same handshake as :meth:`open` runs."""
        return cls(Transport(port), "")

    # --- handshake ---

    def _handshake(self) -> VersionInfo:
        """``version`` must report ``proto=2`` (R-U2); nothing else is
        accepted, and nothing is parsed leniently."""
        data = self._transport.command("version")
        try:
            version = protocol.parse_version(data)
        except ParseError as exc:
            raise UnsupportedFirmwareError(
                f"unrecognised version response: {data!r}"
            ) from exc
        if version.protocol_version != PROTO_VERSION:
            raise UnsupportedFirmwareError(
                f"device reports proto={version.protocol_version}, "
                f"this SDK speaks proto={PROTO_VERSION} only"
            )
        return version

    def _close_transport_after_failure(self) -> None:
        # The handshake error is the one the caller needs; a failure to
        # close a port that already failed to answer adds nothing.
        with contextlib.suppress(SdkError):
            self._transport.close()

    @property
    def protocol_version(self) -> int:
        """The ``proto`` the device reported when the connection opened."""
        return self._version.protocol_version

    # --- lifecycle ---

    def set_timeout(self, timeout: float) -> None:
        """Set the command response timeout in seconds (default 2.0)."""
        self._transport.timeout = timeout

    @property
    def closed(self) -> bool:
        """True once :meth:`close` was called."""
        return self._closed

    def close(self) -> None:
        """Close the connection. Subscribers are detached without sending
        ``subscribe off`` (closing the port drops DTR, which turns the
        device subscription off). Running heartbeats end silently. Closing
        sends no command and changes no output."""
        with self._subscription_lock, self._list_lock:
            self._closed = True
            for sub in self._subscribers:
                sub._closed = True
            self._subscribers.clear()
        with self._heartbeat_lock:
            heartbeats = list(self._heartbeats)
            self._heartbeats.clear()
        for heartbeat in heartbeats:
            heartbeat._signal_stop()
        self._transport.close()

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()

    # --- device information ---

    def version(self) -> VersionInfo:
        """``version`` — firmware and protocol version."""
        return protocol.parse_version(self._transport.command("version"))

    def caps(self) -> Capabilities:
        """``caps`` — device capabilities."""
        return protocol.parse_caps(self._transport.command("caps"))

    def info(self) -> DeviceInfo:
        """``info`` — device identification (UID, device number); the
        firmware version is the ``fw=`` value of the opening handshake."""
        uid, device_number = protocol.parse_info(self._transport.command("info"))
        return DeviceInfo(
            uid=uid,
            device_number=device_number,
            port=self._port_path,
            version=self._version.fw,
        )

    def set_device_number(self, n: int) -> None:
        """``devnum <n>`` — set the device number (0-254; 255 unassigns)."""
        self._transport.command(protocol.devnum_command(n))

    def ping(self, value: int) -> int:
        """``ping <u32>`` — returns the echoed value; a different ``pong``
        is a :class:`~tcapi.errors.ParseError`."""
        data = self._transport.command(protocol.ping_command(value))
        pong = protocol.parse_pong(data)
        if pong != value:
            raise ParseError(f"ping {value} was answered with pong={pong}")
        return pong

    # --- digital I/O ---

    def read(self) -> int:
        """``read`` — current input values (logical, physical GP bits)."""
        return protocol.parse_read(self._transport.command("read"))

    def write(self, values: int, mask: int) -> None:
        """``write <values> <mask>`` — set outputs (masked bits only).
        Bits outside the DIO pins are refused before sending."""
        self._transport.command(protocol.write_command(values, mask))

    def state(self) -> IoState:
        """``state`` — inputs and the output latch."""
        return protocol.parse_state(self._transport.command("state"))

    # --- pin map ---

    def map_get(self) -> MapView:
        """``map get`` — the digital I/O part of the current map (validated)
        and the number of function instances."""
        return protocol.parse_map(self._transport.command("map get"))

    def map_save(self) -> None:
        """``map save`` — persist the current map to flash."""
        self._transport.command("map save")

    def map_default(self) -> None:
        """``map default`` — reset to the default map (all inputs,
        pull-down, edge enabled)."""
        self._transport.command("map default")

    # --- pattern ---

    def pattern_add(self, steps: list[PatternStep]) -> int:
        """``pattern add`` — append steps to the pattern buffer, split into
        as many lines as the 256-byte line limit requires. Returns the
        total step count after the last line."""
        total = 0
        for line in protocol.pattern_add_commands(steps):
            total = protocol.parse_pattern_total(self._transport.command(line))
        return total

    def pattern_load(self, steps: list[PatternStep]) -> int:
        """Replace the pattern buffer: ``pattern reset``, then
        :meth:`pattern_add`. Every step is validated before anything is
        sent. Returns the total step count."""
        protocol.pattern_add_commands(steps)
        self.pattern_reset()
        return self.pattern_add(steps)

    def pattern_run(self, mode: PatternMode, repeat: int) -> None:
        """``pattern run once`` / ``pattern run loop <repeat>`` — start
        playback. ``ONCE`` ignores ``repeat``; ``LOOP`` requires 1-65535
        (no infinite mode)."""
        self._transport.command(protocol.pattern_run_command(mode, repeat))

    def pattern_stop(self) -> None:
        """``pattern stop`` — stop playback. ``NotRunningError`` when the
        engine is not running; the loaded steps stay."""
        self._transport.command("pattern stop")

    def pattern_status(self) -> PatternStatus:
        """``pattern status`` — current playback status."""
        return protocol.parse_pattern_status(self._transport.command("pattern status"))

    def pattern_reset(self) -> None:
        """``pattern reset`` — abort any run, clear the buffer and return
        to ``IDLE``. USB stays up; the connection remains usable."""
        self._transport.command("pattern reset")

    # --- reset ---

    def system_reset(self) -> None:
        """``reset`` — reboot the device (RAM state returns to defaults,
        flash state is kept). The USB port re-enumerates, so the caller
        must close this connection and rediscover the device afterwards."""
        self._transport.command("reset")

    def bootsel_reset(self) -> None:
        """``bootsel`` — reboot into BOOTSEL mass-storage mode for UF2
        reflash. Like :meth:`system_reset`, callers must close this
        connection afterwards."""
        self._transport.command("bootsel")

    # --- timestamp ---

    def ts_arm(self, mask: int, mode: EdgeMode) -> None:
        """``ts arm <mask> <mode>`` — arm timestamp capture on the input
        pins of ``mask`` (non-zero, DIO pins only)."""
        self._transport.command(protocol.ts_arm_command(mask, mode))

    def ts_get(self, max_events: int) -> TimestampResult:
        """``ts get <max>`` — retrieve captured events (counted read).
        ``max_events`` is 1-63; anything else is refused before sending.

        Times are device ticks (:attr:`Capabilities.tick_hz` per second) on
        the time base each event's :class:`~tcapi.types.TimeKind` names;
        nothing is corrected on the host. ``overflow`` is ``True`` if the
        ring overwrote events since the last ``ts get``. While
        ``subscribe on`` is in effect the device answers ``ERR BUSY``."""
        command = protocol.ts_get_command(max_events)
        data, lines = self._transport.command_counted(command, max_events)
        count, overflow = protocol.parse_ts_get_header(data)
        if count != len(lines):
            raise ParseError(
                f"ts get header announced {count} events but {len(lines)} lines were read"
            )
        return TimestampResult(
            events=[protocol.parse_ts_event_line(line) for line in lines],
            overflow=overflow,
        )

    def ts_status(self) -> TsStatus:
        """``ts status`` — capture state and pending event count."""
        return protocol.parse_ts_status(self._transport.command("ts status"))

    def ts_disarm(self) -> None:
        """``ts disarm`` — disarm capture and discard buffered events."""
        self._transport.command("ts disarm")

    # --- events ---

    def subscribe_events(self) -> EventSubscription:
        """Attach a push-event subscriber. The first subscriber of the
        connection sends ``subscribe on``; if the device refuses, nothing is
        registered and the error is raised."""
        sub = EventSubscription(self)
        with self._subscription_lock:
            if self._closed:
                raise InvalidArgumentError("connection is closed")
            with self._list_lock:
                first = not self._subscribers
                self._subscribers.append(sub)
            if first:
                try:
                    # A new device subscription numbers its blocks from 0.
                    self._transport.restart_stream()
                    self._transport.command("subscribe on")
                except BaseException:
                    with self._list_lock:
                        self._subscribers.remove(sub)
                    raise
        return sub

    def _unsubscribe(self, sub: EventSubscription) -> None:
        with self._subscription_lock:
            with self._list_lock:
                sub._closed = True
                if sub not in self._subscribers:
                    return
                self._subscribers.remove(sub)
                last = not self._subscribers
            if last:
                self._transport.command("subscribe off")

    def _fan_out(self, event: PushEvent) -> None:
        """Transport event callback (reader thread): deliver to every
        subscriber. With none attached the event is dropped (the device
        only sends ``! TS`` blocks while subscribed)."""
        with self._list_lock:
            subscribers = list(self._subscribers)
        for sub in subscribers:
            sub._deliver(event)

    # --- sync ---

    def sync_arm(self) -> None:
        """``sync arm`` — prepare as slave."""
        self._transport.command("sync arm")

    def sync_master(self, period_tick: int | None = None) -> None:
        """``sync master [<period_tick>]`` — prepare as master. ``None`` uses
        the device's default period; the accepted range is ``caps``
        ``sync_period_min..=sync_period_max`` (the device answers
        ``BadParamError`` outside it)."""
        self._transport.command(protocol.sync_master_command(period_tick))

    def sync_start(self) -> None:
        """``sync start`` — start the sync pulses (master only)."""
        self._transport.command("sync start")

    def sync_stop(self) -> None:
        """``sync stop`` — stop the sync pulses (master only)."""
        self._transport.command("sync stop")

    def sync_status(self) -> SyncStatus:
        """``sync status`` — servo state, frequency estimate, periods and the
        fate of the last ``sync start_at``."""
        return protocol.parse_sync_status(self._transport.command("sync status"))

    def sync_period(self) -> int:
        """``sync period`` — the pulse period the device expects, in
        ticks."""
        return protocol.parse_sync_period(
            self._transport.command(protocol.sync_period_command())
        )

    def sync_set_period(self, period_tick: int) -> int:
        """``sync period <ticks>`` — set the expected pulse period (only
        while unsynced, else ``SyncStateError``). Returns the period now in
        effect."""
        return protocol.parse_sync_period(
            self._transport.command(protocol.sync_period_command(period_tick))
        )

    def sync_start_at(
        self, time: int, mode: PatternMode = PatternMode.ONCE, repeat: int = 0
    ) -> None:
        """``sync start_at <time> [loop <repeat>]`` — run the loaded pattern
        when the global time reaches ``time`` (ticks). Needs
        :attr:`~tcapi.types.Feature.START_AT` and a locked servo; a time that
        has passed is :class:`~tcapi.errors.SyncStartPastError`. A dropped
        start shows in :meth:`sync_status`."""
        self._transport.command(protocol.sync_start_at_command(time, mode, repeat))

    def sync_disarm(self) -> None:
        """``sync disarm`` — release sync state (safe in any state)."""
        self._transport.command("sync disarm")

    # --- safety functions ---

    def wdog(self, ms: int) -> None:
        """``wdog <ms>`` — enable (``100..=10000``) or disable (``0``) the
        watchdog. CDC only. The watchdog is off after every restart; whoever
        enables it must keep a heartbeat going (:meth:`start_heartbeat`)."""
        self._transport.command(protocol.wdog_command(ms))

    def safety(self) -> SafetyState:
        """``safety`` — the safety state (watchdog, failsafe latch,
        ``usbsafe``, number of exclusive groups). The source of truth for
        ``! FAILSAFE``."""
        return protocol.parse_safety(self._transport.command("safety"))

    def failsafe_clear(self) -> None:
        """``failsafe clear`` — release the failsafe latch (CDC only). The
        outputs stay where they are and the watchdog timer restarts."""
        self._transport.command("failsafe clear")

    def outputs_reset(self) -> None:
        """``outputs reset`` — put every output at its ``def`` (the safe
        state) and stop a running pattern. Always succeeds on the device,
        also with the latch set."""
        self._transport.command("outputs reset")

    def excl_set(self, masks: list[int]) -> None:
        """``excl set <mask>...`` — replace all exclusive groups atomically
        (1-16 masks of at least 2 output pins; CDC only). A violated state is
        :class:`~tcapi.errors.ExclusiveError`; a mask with a non-output pin
        is ``BadParamError`` (the device knows the map)."""
        self._transport.command(protocol.excl_set_command(masks))

    def excl_clear(self) -> None:
        """``excl clear`` — remove all exclusive groups (CDC only)."""
        self._transport.command("excl clear")

    def excl_get(self) -> list[int]:
        """``excl get`` — the masks of the exclusive groups in the order they
        were set (counted response)."""
        header, lines = self._transport.command_counted("excl get")
        return protocol.parse_excl_get(header, lines)

    def usbsafe(self, on: bool) -> None:
        """``usbsafe on|off`` — failsafe when the USB link is lost (CDC
        only)."""
        self._transport.command(protocol.usbsafe_command(on))

    def rstinfo(self) -> ResetInfo:
        """``rstinfo`` — cause and time of the last restart."""
        return protocol.parse_rstinfo(self._transport.command("rstinfo"))

    def pads(self) -> Pads:
        """``pads`` — the recorded outputs and the level read back from the
        pads."""
        return protocol.parse_pads(self._transport.command("pads"))

    def apply_safety(self, config: SafetyConfig) -> SafetyState:
        """Make the device equal to a ``safety.toml`` (config-files.md
        section 7, DD-16) and check the result.

        The commands go out in this order and nothing else: ``excl set
        <masks>`` when the configuration has groups, ``excl clear`` only
        when it has none, ``usbsafe on|off``, ``wdog <ms>`` (last, so the
        watchdog cannot trip while the rest is being sent). ``excl clear`` is
        never sent before ``excl set``: ``excl set`` replaces atomically, and
        a failed ``excl set`` after a clear would leave the device with less
        protection than before.

        A value the device would refuse is an
        :class:`~tcapi.errors.InvalidArgumentError` and nothing is sent. The
        first error answered by the device stops the apply: later commands
        are not sent and the error keeps its code (``BadParamError``,
        ``BusyError``, ...). Accepted commands stay in effect (no rollback);
        call :meth:`safety` and :meth:`excl_get` to see what is set. The pins
        of the groups must already be outputs: apply ``map.toml`` first.

        After the last command, ``safety`` and ``excl get`` are read back and
        must equal the configuration (``wdog_ms``, ``usbsafe``, number and
        masks of the groups); a difference is
        :class:`~tcapi.errors.SafetyMismatchError`. Returns the ``safety``
        state that was read, which also shows a failsafe latch that was set
        before (the latch is not part of the file).

        With a watchdog configured, start the heartbeat afterwards."""
        for command in config.commands():
            self._transport.command(command)
        state = self.safety()
        groups = self.excl_get()
        diffs = config.differences(state, groups)
        if diffs:
            raise SafetyMismatchError("; ".join(diffs))
        return state

    def start_heartbeat(
        self, timeout_ms: int, on_failure: FailureCallback | None = None
    ) -> Heartbeat:
        """Start the watchdog heartbeat: a dedicated thread sends ``ping``
        every ``timeout_ms / 4`` (at most 1 s) so the device keeps seeing
        ``OK`` answers. ``timeout_ms`` is the value given to :meth:`wdog`
        (``100..=10000``). See :mod:`tcapi.heartbeat` for the rules
        (serialised with every other command, one failure is reported and not
        retried, closing the connection or stopping the heartbeat changes no
        output). ``on_failure`` is called on the heartbeat thread with the
        failure."""
        heartbeat_period(timeout_ms)  # refuse a bad timeout before anything else
        heartbeat = Heartbeat(self, timeout_ms, on_failure)
        with self._heartbeat_lock:
            if self._closed:
                raise InvalidArgumentError("connection is closed")
            self._heartbeats.append(heartbeat)
        heartbeat._start()
        return heartbeat

    def _forget_heartbeat(self, heartbeat: Heartbeat) -> None:
        with self._heartbeat_lock:
            if heartbeat in self._heartbeats:
                self._heartbeats.remove(heartbeat)

    # --- help and diagnostics ---

    def help(self) -> list[str]:
        """``help`` — the device's command list, one entry per line (counted
        response); the two-space indent of the wire form is removed."""
        data, lines = self._transport.command_counted("help")
        count = require_count(data)
        if count != len(lines):
            raise ParseError(
                f"help header announced {count} lines but {len(lines)} were read"
            )
        return [text.removeprefix("  ") for text in (line.rstrip() for line in lines)]

    def xfer_diag(self) -> XferDiag:
        """``xfer diag`` — the counters of the event stream: the longest
        superloop pass, the fullest the event buffer got, the events lost, the
        stalls and the blocks sent."""
        return parse_xfer_diag(self._transport.command("xfer diag"))

    # --- capabilities and map (function instances) ---

    def caps_fn_page(self, start: int | None = None) -> instance.FnCapsPage:
        """``caps fn [<from>]`` — one page of the per-kind capabilities.
        ``start`` is the ``next`` of the page before; omitted it asks for the
        first page. A page past the last kind is ``ERR BAD_PARAM``."""
        command = "caps fn" if start is None else f"caps fn {_u32('from', start)}"
        header, lines = self._transport.command_counted(command)
        page = instance.parse_fn_caps_page(header, lines)
        # A page that does not move forward would loop a caller forever.
        if page.next is not None and page.next <= (start or 0):
            raise ParseError(
                f"caps fn page asked for next={page.next} from {start or 0}: {header}"
            )
        return page

    def caps_fn(self) -> list[instance.FnCaps]:
        """``caps fn`` — the capabilities of every kind the device announces,
        following the ``next=`` of each page until a page has none. A kind
        this SDK does not know is returned with ``kind.known`` false."""
        rows: list[instance.FnCaps] = []
        start: int | None = None
        for _ in range(_CAPS_FN_MAX_PAGES):
            page = self.caps_fn_page(start)
            rows.extend(page.rows)
            if page.next is None:
                return rows
            start = page.next
        raise ParseError(f"caps fn did not end after {_CAPS_FN_MAX_PAGES} pages")

    def map_fn_page(self, start: int | None = None) -> instance.FnInstancePage:
        """``map fn [<from>]`` — one page of the function instances of the
        map the device runs. ``start`` is the ``next`` of the page before;
        omitted it asks for the first page, which is an empty list for a map
        without instances. A start at or past the last instance is ``ERR
        BAD_PARAM``."""
        command = "map fn" if start is None else f"map fn {_u32('from', start)}"
        header, lines = self._transport.command_counted(command)
        page = instance.parse_fn_instance_page(header, lines)
        # A page that does not move forward would loop a caller forever.
        if page.next is not None and page.next <= (start or 0):
            raise ParseError(
                f"map fn page asked for next={page.next} from {start or 0}: {header}"
            )
        return page

    def map_fn(self) -> list[instance.FnInstance]:
        """``map fn`` — every function instance of the map the device runs,
        in the order of the map, following the ``next=`` of each page until a
        page has none. The rows add up to the ``fn_count`` of
        :meth:`map_get`."""
        rows: list[instance.FnInstance] = []
        start: int | None = None
        for _ in range(_CAPS_FN_MAX_PAGES):
            page = self.map_fn_page(start)
            rows.extend(page.rows)
            if page.next is None:
                return rows
            start = page.next
        raise ParseError(f"map fn did not end after {_CAPS_FN_MAX_PAGES} pages")

    def map_usage(self) -> list[instance.KindUsage]:
        """``map usage`` — what is left of each kind next to the current
        map."""
        header, lines = self._transport.command_counted("map usage")
        return instance.parse_map_usage(header, lines)

    def map_stage_begin(self, count: int) -> None:
        """``map stage count=<n>`` — announce a draft of ``count`` rows.
        Staging changes nothing on the device until :meth:`map_commit`."""
        self._transport.command(f"map stage count={_u32('count', count)}")

    def map_stage_row(self, index: int, count: int, data: str) -> None:
        """``map stage row=<index> of=<count> data=<data>`` — one row of the
        draft (at most 256 bytes with the prefix)."""
        self._transport.command(
            f"map stage row={_u32('row', index)} of={_u32('count', count)} data={data}"
        )

    def map_stage(self, draft: str) -> None:
        """Stage a whole draft: ``map stage count=<n>``, then the rows
        (:func:`~tcapi.instance.map_stage_lines`). The draft is the text of a
        v3 map file (``version=3;[pins];...;[fn.<id>];kind=...``). It replaces
        the draft the device holds; nothing is applied until
        :meth:`map_commit`. Not atomic on the wire: when a row is refused the
        error is raised at once and the rows already sent stay staged."""
        for line in instance.map_stage_lines(draft):
            self._transport.command(line)

    def map_check(self) -> None:
        """``map check`` — check the staged draft without applying it. Returns
        when the draft is acceptable; a refusal is a
        :class:`~tcapi.errors.BadMapError` or
        :class:`~tcapi.errors.NoResourceError` with the continuation lines, and
        a :class:`~tcapi.errors.BadParamError` when the rows are missing."""
        header, _ = self._transport.command_counted("map check")
        issues = require_count(header)
        if issues != 0:
            raise ParseError(f"map check answered OK with {issues} issues: {header}")

    def map_commit(self, force: bool = False) -> list[instance.MapChange]:
        """``map commit [force]`` — apply the staged draft and report what
        happened to each function instance. Without ``force`` a running
        instance that the draft changes is refused (``ERR BUSY fn=<id>``). A
        successful commit also resets the pattern engine and disarms the
        timestamp engine."""
        header, lines = self._transport.command_counted(
            "map commit force" if force else "map commit"
        )
        return instance.parse_map_commit(header, lines)

    # --- pwm ---

    def pwm_set(self, fn_id: str, spec: instance.PwmSet) -> instance.PwmSetResult:
        """``pwm set <id> ...`` — set frequency and duty (or pulse width) of a
        PWM instance; takes effect at the next period boundary while it
        runs."""
        return instance.parse_pwm_set(
            self._transport.command(instance.pwm_set_command(fn_id, spec))
        )

    def pwm_start(self, ids: list[str]) -> None:
        """``pwm start <id>[,<id>...]`` — start the counters together."""
        self._transport.command(f"pwm start {instance.fn_id_list(ids)}")

    def pwm_stop(self, ids: list[str]) -> None:
        """``pwm stop <id>[,<id>...]`` — stop at once; the pads fall Low."""
        self._transport.command(f"pwm stop {instance.fn_id_list(ids)}")

    def pwm_state(self, fn_id: str) -> instance.RunState:
        """``pwm state <id>`` — running or not, and the duty in percent."""
        data = self._transport.command(f"pwm state {instance.check_fn_id(fn_id)}")
        return instance.parse_run_state("pwm state", data)

    # --- servo ---

    def servo_set(
        self, fn_id: str, target: instance.ServoTarget
    ) -> instance.ServoSetResult:
        """``servo set <id> pulse_us=<d>|angle_deg=<d>`` — set the position
        and start the servo."""
        return instance.parse_servo_set(
            self._transport.command(instance.servo_set_command(fn_id, target))
        )

    def servo_move(
        self,
        fn_id: str,
        target: instance.ServoTarget,
        speed: instance.ServoSpeed,
    ) -> None:
        """``servo move <id> <target> <speed>`` — move at a limited speed; the
        end is ``! SERVO_DONE``."""
        self._transport.command(instance.servo_move_command(fn_id, target, speed))

    def servo_release(self, fn_id: str) -> None:
        """``servo release <id>`` — stop the pulses and leave the servo
        free."""
        self._transport.command(f"servo release {instance.check_fn_id(fn_id)}")

    def servo_start(self, ids: list[str]) -> None:
        """``servo start <id>[,<id>...]`` — start the pulses together."""
        self._transport.command(f"servo start {instance.fn_id_list(ids)}")

    def servo_stop(self, ids: list[str]) -> None:
        """``servo stop <id>[,<id>...]`` — stop the pulses."""
        self._transport.command(f"servo stop {instance.fn_id_list(ids)}")

    def servo_state(self, fn_id: str) -> instance.RunState:
        """``servo state <id>`` — running or not, and the pulse width in
        microseconds."""
        data = self._transport.command(f"servo state {instance.check_fn_id(fn_id)}")
        return instance.parse_run_state("servo state", data)

    # --- clock output ---

    def clk_set(self, fn_id: str, spec: instance.ClkSet) -> instance.ClkSetResult:
        """``clk set <id> ...`` — set the frequency and duty of a clock
        output."""
        return instance.parse_clk_set(
            self._transport.command(instance.clk_set_command(fn_id, spec))
        )

    def clk_start(self, ids: list[str], start: instance.ClkStart | None = None) -> None:
        """``clk start <id>[,<id>...] [pulses=<n>] [phase_deg=...]`` — start
        the outputs together; a counted run ends with ``! CLK_DONE``."""
        self._transport.command(
            instance.clk_start_command(ids, start or instance.ClkStart())
        )

    def clk_stop(self, ids: list[str]) -> None:
        """``clk stop <id>[,<id>...]`` — stop; the pulse in progress
        finishes."""
        self._transport.command(f"clk stop {instance.fn_id_list(ids)}")

    def clk_state(self, fn_id: str) -> instance.RunState:
        """``clk state <id>`` — running or not, and the frequency in Hz."""
        data = self._transport.command(f"clk state {instance.check_fn_id(fn_id)}")
        return instance.parse_run_state("clk state", data)

    # --- shift registers ---

    def shift_cfg(
        self, fn_id: str, cfg: instance.ShiftCfg | None = None
    ) -> instance.ShiftConfig:
        """``shift cfg <id> [key=value...]`` — configure a shift register
        instance and answer the values in effect. With no key set it only
        asks."""
        command = instance.shift_cfg_command(fn_id, cfg or instance.ShiftCfg())
        return instance.parse_shift_config(self._transport.command(command))

    def shift_get(self, fn_id: str) -> instance.ShiftValue:
        """``shift get <id>`` — read an input register once, or the shadow of
        an output register."""
        data = self._transport.command(f"shift get {instance.check_fn_id(fn_id)}")
        return instance.parse_shift_value(data)

    def shift_set(self, fn_id: str, bits: int | None, value: bytes) -> None:
        """``shift set <id> [bits=<n>] value=0x<hex>`` — shift a value out of
        an output register and latch it. ``value`` is big endian."""
        self._transport.command(instance.shift_set_command(fn_id, bits, value))

    def shift_update(self, fn_id: str, bit: int, level: bool) -> None:
        """``shift update <id> bit=<n> value=<0|1>`` — change one bit of an
        output register and shift the whole value out again."""
        self._transport.command(
            f"shift update {instance.check_fn_id(fn_id)} "
            f"bit={_u32('bit', bit)} value={1 if level else 0}"
        )

    def shift_start(self, fn_id: str, start: instance.ShiftStart | None = None) -> None:
        """``shift start <id> [...]`` — start a periodic capture, or enable
        the outputs of an output register."""
        self._transport.command(
            instance.shift_start_command(fn_id, start or instance.ShiftStart())
        )

    def shift_stop(self, fn_id: str) -> None:
        """``shift stop <id>`` — stop a periodic capture or disable the
        outputs."""
        self._transport.command(f"shift stop {instance.check_fn_id(fn_id)}")

    def shift_read(self, fn_id: str, maximum: int | None = None) -> instance.ShiftRead:
        """``shift read <id> [max=<n>]`` — take the samples of a periodic
        capture (``ERR BUSY`` while ``subscribe on`` delivers them)."""
        command = f"shift read {instance.check_fn_id(fn_id)}"
        if maximum is not None:
            command += f" max={_u32('max', maximum)}"
        header, lines = self._transport.command_counted(command)
        return instance.parse_shift_read(header, lines)

    # --- one-shot bus transaction ---

    def bus_xfer(
        self,
        fn_id: str,
        target: bus.BusTarget = bus.NO_TARGET,
        tx: bytes | None = None,
        rx: int | None = None,
        unstick: bool = False,
    ) -> bus.XferResult:
        """``bus xfer <id> [addr=<a>|cs=<n>] [tx=<hex>] [rx=<n>]
        [unstick=1]`` — one transfer on an SPI or I2C instance, whichever kind
        the id names. The answer has the form of the kind (``wrote`` is set for
        I2C only)."""
        return bus.parse_xfer_result(
            self._transport.command(
                bus.bus_xfer_command(fn_id, target, tx, rx, unstick)
            )
        )

    # --- spi ---

    def spi_caps(self) -> bus.SpiCaps:
        """``spi caps`` — the limits of the SPI controller."""
        return bus.parse_spi_caps(self._transport.command("spi caps"))

    def spi_cfg(self, fn_id: str, cfg: bus.SpiCfg | None = None) -> bus.SpiConfig:
        """``spi cfg <id> ...`` — replace the configuration of an SPI instance
        and start it; answers the values the controller keeps."""
        command = bus.spi_cfg_command(fn_id, cfg or bus.SpiCfg())
        return bus.parse_spi_config(self._transport.command(command))

    def spi_xfer(
        self,
        fn_id: str,
        cs: int | None = None,
        tx: bytes | None = None,
        rx: int | None = None,
    ) -> bus.XferResult:
        """``spi xfer <id> [cs=<n>] [tx=<hex>] [rx=<n>]`` — one CS frame of
        ``max(tx, rx)`` words. A word of n bits is ``ceil(n / 8)`` bytes, big
        endian."""
        return bus.parse_xfer_result(
            self._transport.command(bus.spi_xfer_command(fn_id, cs, tx, rx))
        )

    # --- i2c ---

    def i2c_caps(self) -> bus.I2cCaps:
        """``i2c caps`` — the limits of the I2C controller."""
        return bus.parse_i2c_caps(self._transport.command("i2c caps"))

    def i2c_cfg(self, fn_id: str, cfg: bus.I2cCfg | None = None) -> bus.I2cConfig:
        """``i2c cfg <id> ...`` — replace the configuration of an I2C instance
        and start it; answers the values the controller keeps."""
        command = bus.i2c_cfg_command(fn_id, cfg or bus.I2cCfg())
        return bus.parse_i2c_config(self._transport.command(command))

    def i2c_read(
        self, fn_id: str, addr: int, rx: int, unstick: bool = False
    ) -> bus.XferResult:
        """``i2c read <id> addr=<a> rx=<n> [unstick=1]`` — read ``rx``
        bytes."""
        command = bus.i2c_command("read", fn_id, addr, None, rx, unstick)
        return bus.parse_xfer_result(self._transport.command(command))

    def i2c_write(
        self, fn_id: str, addr: int, tx: bytes, unstick: bool = False
    ) -> bus.XferResult:
        """``i2c write <id> addr=<a> tx=<hex> [unstick=1]`` — write ``tx``."""
        command = bus.i2c_command("write", fn_id, addr, tx, None, unstick)
        return bus.parse_xfer_result(self._transport.command(command))

    def i2c_write_read(
        self, fn_id: str, addr: int, tx: bytes, rx: int, unstick: bool = False
    ) -> bus.XferResult:
        """``i2c write_read <id> addr=<a> tx=<hex> rx=<n> [unstick=1]`` —
        write, then read after a repeated START, in one transaction."""
        command = bus.i2c_command("write_read", fn_id, addr, tx, rx, unstick)
        return bus.parse_xfer_result(self._transport.command(command))

    def i2c_scan(self, fn_id: str, unstick: bool = False) -> bus.I2cScan:
        """``i2c scan <id> [unstick=1]`` — ask 0x08 to 0x77 with an
        address-only write and list the ones that acknowledged."""
        command = f"i2c scan {instance.check_fn_id(fn_id)}"
        if unstick:
            command += " unstick=1"
        return bus.parse_i2c_scan(self._transport.command(command))

    # --- uart ---

    def uart_caps(self) -> bus.UartCaps:
        """``uart caps`` — the limits of the UART controller."""
        return bus.parse_uart_caps(self._transport.command("uart caps"))

    def uart_cfg(self, fn_id: str, cfg: bus.UartCfg | None = None) -> bus.UartConfig:
        """``uart cfg <id> ...`` — replace the configuration of a UART
        instance and start it; answers the baud rate the divider really
        gives."""
        command = bus.uart_cfg_command(fn_id, cfg or bus.UartCfg())
        return bus.parse_uart_config(self._transport.command(command))

    def uart_send(self, fn_id: str, tx: bytes) -> int:
        """``uart send <id> tx=<hex>`` — queue bytes for sending; returns the
        number queued. The end of the frame is ``! UART_TX_DONE``."""
        return bus.parse_uart_queued(
            self._transport.command(bus.uart_send_command(fn_id, tx))
        )

    def uart_rx(self, fn_id: str, on: bool) -> None:
        """``uart rx <id> on|off`` — start or stop the receive push
        (``! UART_RX``)."""
        word = "on" if on else "off"
        data = self._transport.command(f"uart rx {instance.check_fn_id(fn_id)} {word}")
        f = Fields("uart rx", data, ("rx",))
        if f.raw("rx") != word:
            raise f.invalid("rx")

    # --- sequences ---

    def bus_seq_caps(self) -> bus.SeqCaps:
        """``bus seq caps`` — the limits of the on-board sequence."""
        return bus.parse_seq_caps(self._transport.command("bus seq caps"))

    def bus_seq_begin(self, fn_id: str) -> None:
        """``bus seq begin <id>`` — start collecting a sequence that does not
        fit one line."""
        self._transport.command(f"bus seq begin {instance.check_fn_id(fn_id)}")

    def bus_seq_add(self, fn_id: str, ops: list[bus.SeqOp]) -> None:
        """``bus seq add <id> <ops...>`` — add operations to the collected
        sequence (at most 256 operations and 4096 bytes in all; the count so
        far is in the ``SeqBuilding`` answer of :meth:`bus_seq_result`)."""
        self._transport.command(bus.seq_command("add", fn_id, ops))

    def bus_seq_run(self, fn_id: str, ops: list[bus.SeqOp]) -> bus.SeqStarted:
        """``bus seq run <id> <ops...>`` — check the operations and start them
        as a new sequence. At least one operation is required; to run the ones
        collected with :meth:`bus_seq_begin` and :meth:`bus_seq_add`, use
        :meth:`bus_seq_run_staged`. The end is ``! SEQ_DONE``."""
        if not ops:
            raise InvalidArgumentError(
                "bus_seq_run needs at least one operation "
                "(bus_seq_run_staged runs the collected ones)"
            )
        return bus.parse_seq_started(
            self._transport.command(bus.seq_command("run", fn_id, ops))
        )

    def bus_seq_run_staged(self, fn_id: str) -> bus.SeqStarted:
        """``bus seq run <id>`` — check and start the operations collected
        with :meth:`bus_seq_begin` and :meth:`bus_seq_add` (SPEC-P4-INST-004).
        The end is ``! SEQ_DONE``."""
        return bus.parse_seq_started(
            self._transport.command(bus.seq_command("run", fn_id, []))
        )

    def bus_seq_abort(self, fn_id: str) -> int:
        """``bus seq abort <id>`` — stop the running sequence; returns the
        step it was at."""
        return bus.parse_seq_aborted(
            self._transport.command(f"bus seq abort {instance.check_fn_id(fn_id)}")
        )

    def bus_seq_result(
        self, fn_id: str, offset: int | None = None, length: int | None = None
    ) -> bus.SeqStatus:
        """``bus seq result <id> [offset=<n>] [len=<n>]`` — state, position,
        error, times and the bytes read (at most ``result_chunk`` a call);
        while a sequence is being collected, the operations collected so far."""
        command = f"bus seq result {instance.check_fn_id(fn_id)}"
        if offset is not None:
            command += f" offset={_u32('offset', offset)}"
        if length is not None:
            command += f" len={_u32('len', length)}"
        return bus.parse_seq_status(self._transport.command(command))

    # --- bursts ---

    def bus_burst_caps(self) -> bus.BurstCaps:
        """``bus burst caps`` — the limits of bulk transfers."""
        return bus.parse_burst_caps(self._transport.command("bus burst caps"))

    def bus_burst_rx(
        self,
        fn_id: str,
        target: bus.BusTarget,
        length: int,
        tx: bytes | None = None,
        unstick: bool = False,
    ) -> bus.BurstRxStarted:
        """``bus burst rx <id> ... len=<n> [tx=<hex>] [unstick=1]`` — open a
        receive burst. The data arrives as ``! BD`` blocks and the end as
        ``! BURST_DONE``."""
        command = bus.burst_command("rx", fn_id, target, length, tx, unstick)
        return bus.parse_burst_rx_started(self._transport.command(command))

    def bus_burst_tx(
        self,
        fn_id: str,
        target: bus.BusTarget,
        length: int,
        unstick: bool = False,
    ) -> bus.BurstTxStarted:
        """``bus burst tx <id> ... len=<n> [unstick=1]`` — open a transmit
        burst; give the data with :meth:`bus_burst_data`."""
        command = bus.burst_command("tx", fn_id, target, length, None, unstick)
        return bus.parse_burst_tx_started(self._transport.command(command))

    def bus_burst_data(self, fn_id: str, data: bytes) -> int:
        """``bus burst data <id> <hex>`` — hand bytes to the transmit burst;
        returns the free room of the buffer. A refusal because the data does
        not fit is a :class:`~tcapi.errors.BusyError` with ``free`` set:
        nothing was taken, send the same bytes again later."""
        if not data:
            raise InvalidArgumentError("burst data needs at least one byte")
        command = f"bus burst data {instance.check_fn_id(fn_id)} {data.hex()}"
        return bus.parse_burst_free(self._transport.command(command))

    def bus_burst_abort(self, fn_id: str) -> int:
        """``bus burst abort <id>`` — stop the burst and close the frame;
        returns the bytes moved on the bus."""
        return bus.parse_burst_bytes(
            self._transport.command(f"bus burst abort {instance.check_fn_id(fn_id)}")
        )

    def bus_burst_stat(self, fn_id: str) -> bus.BurstStat:
        """``bus burst stat <id>`` — where the burst stands."""
        return bus.parse_burst_stat(
            self._transport.command(f"bus burst stat {instance.check_fn_id(fn_id)}")
        )

    # --- escape hatch ---

    def raw(self, command: str) -> list[str]:
        """Send an arbitrary text command and return **every** line of the
        response (for a counted response: the header and all N lines) under
        the same transport rules as every other command. A device error is
        returned as its ``ERR <NAME>`` line.

        Lines over 256 bytes, lines containing CR/LF and ``subscribe``
        (owned by the SDK) are refused before sending."""
        if "\r" in command or "\n" in command:
            raise InvalidArgumentError("command must not contain CR/LF")
        if len(command.encode()) > protocol.MAX_LINE_BYTES:
            raise InvalidArgumentError(
                f"command line exceeds {protocol.MAX_LINE_BYTES} bytes"
            )
        words = command.split()
        if words and words[0].lower() == "subscribe":
            raise InvalidArgumentError(
                "subscribe is owned by the SDK; use subscribe_events()"
            )
        return self._transport.raw_exchange(command)
