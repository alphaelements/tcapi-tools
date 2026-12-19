"""Conformance against the golden transcripts (docs/sdk-api-design.md
section 8, R-C4): the files in ``protocol/golden/`` are the same ones the
firmware and the simulator replay, so a parser that rejects a line the
firmware sends, a validator that disagrees with the device, or a transport
that mis-frames a response fails here."""

import time
from collections import Counter

import pytest

from tcapi import protocol
from tcapi.errors import (
    BadMapError,
    BusStuckError,
    ExclusiveError,
    NakError,
    NoResourceError,
    OwnedByFnError,
    ParseError,
    UnknownDeviceError,
)
from tcapi.protocol import parse_response
from tcapi.transport import Transport
from tcapi.types import (
    FEATURE_MASK,
    EdgeMode,
    FailsafeCause,
    Feature,
    PatternMode,
    PatternState,
    PatternStep,
    PushEvent,
    StartDropReason,
    SyncStart,
    TimeKind,
)

from .golden import (
    GOLDEN_DIR,
    GOLDEN_FILES,
    Case,
    Event,
    ReplayPort,
    Request,
    find_case,
    load_cases,
    parse_file,
)

CASES = load_cases()


def form_of(request: str) -> str:
    words = request.split()
    if not words:
        return ""
    first = words[0].lower()
    if first in ("map", "pattern", "ts", "sync", "subscribe", "excl", "xfer"):
        return " ".join(w.lower() for w in words[:2])
    return first


def check_ok(
    form: str,
    data: str,
    lines: list[str],
    committed: list[str],
    seen: set[str],
) -> None:
    if form == "version":
        assert protocol.parse_version(data).protocol_version == 2
    elif form == "caps":
        c = protocol.parse_caps(data)
        assert (c.dio, c.tick_hz, c.pattern_tick_hz, c.pattern_max) == (
            25,
            150_000_000,
            5_000_000,
            256,
        )
        assert (c.ring, c.evbuf, c.warp_max) == (16384, 16384, 1_500_000_000)
        assert (c.sync_period_min, c.sync_period_max) == (1000, 1_500_000_000)
        # The transcripts describe the firmware of their revision: pin neither the
        # value nor its history, only that it stays within the defined bits (0..=8).
        assert c.features & ~FEATURE_MASK == 0
        assert c.has_sync() and c.has_reset() and c.has(Feature.START_AT)
        assert c.out + c.in_ == c.dio
    elif form == "info":
        assert protocol.parse_info(data)[0] == "0000000000000000"
    elif form == "ping":
        protocol.parse_pong(data)
    elif form == "read":
        protocol.parse_read(data)
    elif form == "state":
        protocol.parse_state(data)
    elif form == "map get":
        view = protocol.parse_map(data)
        # Nothing in the transcripts sets up a function instance through the
        # digital I/O commands; the count is what `map commit` said.
        assert view.fn_count <= 64, data
        # A map staged in full and committed reads back as the same text: the
        # SDK's staging rows equal the ones the firmware's own tests sent
        # (same items, same row breaks).
        if any("GP27=" in line for line in committed) and len(committed) > 1:
            assert view.pins.to_stage_commands() == committed
    elif form in ("map stage", "map check"):
        assert data == ("count=0" if form == "map check" else ""), form
    elif form == "map commit":
        count = protocol.parse_count_field(data)
        assert len(lines) == count, data
        for line in lines:
            f = line.split()
            assert f[0].startswith("fn=") and f[1].startswith("state="), line
    elif form == "pattern add":
        protocol.parse_pattern_total(data)
    elif form == "pattern status":
        s = protocol.parse_pattern_status(data)
        assert s.total <= 256
        if s.state is PatternState.IDLE:
            assert s.total == 0
    elif form == "ts get":
        count, _overflow = protocol.parse_ts_get_header(data)
        assert len(lines) == count
        assert count <= protocol.TS_GET_MAX_EVENTS
        for line in lines:
            assert line.startswith("  ")
            assert protocol.parse_ts_event_line(line).kind in set(TimeKind)
    elif form == "ts status":
        protocol.parse_ts_status(data)
    elif form == "sync status":
        st = protocol.parse_sync_status(data)
        # A recorded drop always names its reason (the parser enforces the
        # pairing); a start that did not drop never has one.
        assert (st.start is SyncStart.DROPPED) == ("start_reason=" in data), data
        assert (st.start_reason is not None) == ("start_reason=" in data), data
    elif form == "sync period":
        protocol.parse_sync_period(data)
    elif form == "xfer diag":
        # `xfer diag` belongs to the instance API; here only its shape.
        assert data.startswith("maxcycle_us="), data
    elif form == "help":
        assert len(lines) == protocol.parse_count_field(data)
    elif form == "safety":
        st = protocol.parse_safety(data)
        assert st.failsafe == (st.cause is not FailsafeCause.NONE), data
    elif form == "excl get":
        for mask in protocol.parse_excl_get(data, lines):
            assert mask.bit_count() >= 2, data
    elif form == "rstinfo":
        protocol.parse_rstinfo(data)
    elif form == "pads":
        protocol.parse_pads(data)
    elif form in {
        "devnum", "map save", "map default", "write", "pattern run",
        "pattern stop", "pattern reset", "ts arm", "ts disarm", "subscribe on",
        "subscribe off", "sync arm", "sync master", "sync start", "sync stop",
        "sync disarm", "sync start_at", "reset", "bootsel", "wdog", "failsafe",
        "outputs", "excl set", "excl clear", "usbsafe",
    }:  # fmt: skip
        assert data == "", f"bare OK expected for {form!r}"
    else:
        raise AssertionError(f"golden response for unhandled form {form!r}: OK {data}")
    seen.add(form)


def assert_error_is_typed(code: str, continuation: list[str], where: str) -> str:
    """The typed error of one ``ERR`` response (with the continuation lines of
    a ``count=N`` form) is never ``UnknownDevice``/``Parse``, round-trips its
    data and keeps the lines. Returns the error name."""
    err = protocol.from_error_lines(code, continuation)
    assert not isinstance(err, (UnknownDeviceError, ParseError)), (
        f"{where}: {code} has no typed error ({err})"
    )
    # `ERR EXCLUSIVE group=<i> mask=0x%08x` hands both values to the caller.
    if isinstance(err, ExclusiveError):
        assert code == f"EXCLUSIVE group={err.group} mask=0x{err.mask:08x}", where
        return "EXCLUSIVE"
    # The count of a multi-line error and its lines agree and are kept.
    announced = next((int(t[6:]) for t in code.split() if t.startswith("count=")), 0)
    assert announced == len(continuation), where
    if isinstance(err, BadMapError):
        assert len(err.details) == len(continuation), where
        # A reason word and a pin list never come together.
        assert err.word is None or not err.details, where
        # A pin conflict (`pin= owner=`) or a function-instance fault
        # (`fn= code= reason=`).
        for d in err.details:
            conflict = d.get("pin") is not None and d.get("owner") is not None
            fault = all(d.get(k) is not None for k in ("fn", "code", "reason"))
            assert conflict or fault, f"{where}: {d}"
    elif isinstance(err, NoResourceError):
        for d in err.details:
            for key in ("fn", "resource", "need", "have", "reason"):
                assert d.get(key) is not None, f"{where}: no {key}= in {d}"
    elif isinstance(err, NakError):
        assert code == f"NAK at={err.at}", where
    elif isinstance(err, BusStuckError):
        assert code == f"BUS_STUCK lines={err.lines}", where
    elif isinstance(err, OwnedByFnError):
        assert code == f"OWNED_BY_FN owner={err.owner}", where
    return code.split(maxsplit=1)[0]


def test_every_golden_response_parses():
    seen_forms: set[str] = set()
    seen_errors: Counter[str] = Counter()
    seen_events: set[str] = set()
    ok_lines = 0
    for case in CASES:
        # The `map stage` lines of the draft being built in this case, and the
        # draft the last successful `map commit` applied.
        staged: list[str] = []
        committed: list[str] = []
        for step in case.steps:
            if hasattr(step, "wire"):
                event = protocol.parse_push_event(step.wire[2:])
                seen_events.add(type(event).__name__)
                continue
            if hasattr(step, "text") and not hasattr(step, "response"):
                if step.text.startswith("reboot"):
                    committed.clear()  # a restart brings the saved map back
                continue
            request: Request = step
            for ev in request.pre_events:
                seen_events.add(type(protocol.parse_push_event(ev[2:])).__name__)
            text = request.text.lower()
            # The committed draft stays the device's map only through the map
            # commands; anything else (`reset`, `map default`) may change it.
            if not text.startswith(("map stage", "map commit", "map get", "map check")):
                committed.clear()
            if text.startswith("map stage count="):
                staged.clear()
            if text.startswith("map stage "):
                staged.append(request.text)
            if not request.response:
                continue
            header = parse_response(request.response[0])
            where = f"{case.file}.txt:{request.line_no} [{case.title}]"
            if header.kind == "err":
                name = assert_error_is_typed(header.data, request.response[1:], where)
                seen_errors[name] += 1
            else:
                try:
                    check_ok(
                        form_of(request.text),
                        header.data,
                        request.response[1:],
                        committed,
                        seen_forms,
                    )
                except AssertionError as e:
                    # Name the case: a failure must say which case of the
                    # transcript the SDK disagrees with.
                    raise AssertionError(f"{where}: {e}") from e
                if form_of(request.text) == "map commit":
                    committed = staged
                    staged = []
                ok_lines += 1
    assert ok_lines > 500
    assert {"version", "caps", "info", "ping", "read", "state", "map get",
            "map stage", "map commit", "pattern add", "pattern status", "ts get",
            "ts status", "sync status", "sync period", "sync start_at", "help",
            "devnum", "write", "wdog", "safety", "failsafe", "outputs", "excl set",
            "excl clear", "excl get", "usbsafe", "rstinfo", "pads"} <= seen_forms  # fmt: skip
    assert seen_events == {
        "EventBlock",
        "PatternDoneEvent",
        "PatternTimeoutEvent",
        "FailsafeEvent",
    }
    for code in ("BAD_PARAM", "BAD_MAP", "BUSY", "FLASH", "TOO_LONG", "NOT_ARMED",
                 "SYNC_STATE", "SYNC_START_PAST", "NO_RESOURCE", "NOT_RUNNING",
                 "UNKNOWN_CMD", "LINE_TOO_LONG", "FAILSAFE", "EXCLUSIVE"):  # fmt: skip
        assert seen_errors[code] > 0, f"golden never exercised {code}"


def test_every_error_line_of_every_transcript_is_typed():
    """Every ``ERR`` line of every transcript in the directory (not only the
    files the replay reads) maps to a typed error, with its continuation lines
    and data; nothing falls through to ``UnknownDevice``."""
    names: set[str] = set()
    files = 0
    for path in sorted(GOLDEN_DIR.glob("*.txt")):
        files += 1
        all_lines = path.read_text().split("\n")
        i = 0
        while i < len(all_lines):
            line = all_lines[i]
            i += 1
            if not line.startswith("< ERR "):
                continue
            cont: list[str] = []
            while i < len(all_lines) and all_lines[i].startswith("<   "):
                cont.append(all_lines[i][2:])
                i += 1
            names.add(assert_error_is_typed(line[6:], cont, f"{path.name}:{i}"))
    assert files >= 20
    for name in ("BAD_MAP", "NO_RESOURCE", "OWNED_BY_FN", "NAK", "TIMEOUT",
                 "ARB_LOST", "BUS_STUCK", "OUT_OF_RANGE", "SYNC_START_PAST"):  # fmt: skip
        assert name in names, f"no transcript has ERR {name}"


def test_every_golden_map_get_is_a_valid_map():
    n = 0
    for case in CASES:
        for req in case.requests:
            if req.text.lower() == "map get" and req.response[0].startswith("OK"):
                protocol.parse_map(req.response[0][3:]).pins.validate()
                n += 1
    assert n >= 20


def test_a_dropped_start_names_every_reason_the_transcripts_use():
    reasons = {
        protocol.parse_sync_status(req.response[0][3:]).start_reason
        for case in CASES
        for req in case.requests
        if req.text == "sync status" and "start_reason=" in (req.response or [""])[0]
    }
    assert reasons
    assert reasons <= set(StartDropReason)


# --- command builders reproduce the transcripts ---


def test_pattern_add_commands_reproduce_the_256_step_transcript():
    case = find_case("boundary", "256 pattern steps are accepted")
    golden_lines = [r.text for r in case.requests if r.text.startswith("pattern add")]
    golden_lines = golden_lines[:-1]  # the 257th step is a separate, refused request
    assert len(golden_lines) == 7
    assert protocol.pattern_add_commands([PatternStep(0, 1)] * 256) == golden_lines


def test_write_and_arm_commands_match_canonical_golden_spelling():
    assert protocol.write_command(0x2, 0x3) == "write 0x2 0x3"
    spellings = {r.text for c in CASES for r in c.requests}
    assert "write 0x2 0x3" in spellings
    assert "ts arm 0x1 both" in spellings
    assert protocol.ts_arm_command(0x1, EdgeMode.BOTH) == "ts arm 0x1 both"
    assert "pattern run loop 3" in spellings
    assert protocol.pattern_run_command(PatternMode.LOOP, 3) == "pattern run loop 3"
    assert "pattern run once" in spellings
    assert protocol.pattern_run_command(PatternMode.ONCE, 1) == "pattern run once"


# --- the transport frames every transcript ---


def wait_until(predicate, timeout=1.0):
    deadline = time.monotonic() + timeout
    while not predicate() and time.monotonic() < deadline:
        time.sleep(0.005)
    return predicate()


def replay_through_transport(case: Case) -> None:
    port = ReplayPort(case, handshake=False)
    transport = Transport(port)
    transport.timeout = 2.0
    received: list[PushEvent] = []
    transport.set_event_callback(received.append)
    try:
        for req in case.requests:
            if req.text.lower() == "subscribe on":
                transport.restart_stream()  # the SDK does this at `subscribe on`
            assert transport.raw_exchange(req.text) == req.response, (
                f"{case.file}.txt:{req.line_no}: {req.text}"
            )
        assert port.mismatches == []
        assert port.exhausted
        # The order the lines were fed in: the push lines ahead of a response
        # first, then the response's own events.
        expected = []
        for step in case.steps:
            if isinstance(step, Request):
                expected += [protocol.parse_push_event(e[2:]) for e in step.pre_events]
            elif isinstance(step, Event):
                expected.append(protocol.parse_push_event(step.wire[2:]))
        assert wait_until(lambda: len(received) >= len(expected))
        assert received == expected, f"{case.file}.txt: {case.title}"
        assert not transport.desynced
    finally:
        port.close()  # wakes the reader thread so shutdown is immediate
        transport.close()


def replayable(case: Case) -> bool:
    return not case.binary and all(r.response for r in case.requests)


@pytest.mark.parametrize("name", GOLDEN_FILES)
def test_transport_replays_every_text_case(name):
    cases = [c for c in parse_file(name) if replayable(c)]
    assert cases, name
    failures = []
    for case in cases:
        try:
            replay_through_transport(case)
        except Exception as e:  # noqa: BLE001 - every failing case is reported by name
            failures.append(f"{case.file}.txt [{case.title}]: {type(e).__name__}: {e}")
    assert not failures, f"{len(failures)} of {len(cases)} cases failed:\n" + "\n".join(
        failures
    )


def test_only_binary_framing_cases_are_skipped():
    skipped = [c for c in CASES if not replayable(c)]
    # R-T5 binary / partial-line cases cannot be written as text lines.
    assert all(c.file in {"boundary", "safety"} for c in skipped)
    assert len(skipped) <= 15
    assert len(CASES) - len(skipped) > 250


def test_only_the_documented_forms_have_counted_ok_responses():
    counted = {
        form_of(req.text)
        for case in CASES
        for req in case.requests
        if req.response
        and req.response[0].startswith("OK")
        and any(t.startswith("count=") for t in req.response[0].split())
    }
    assert counted == {"ts get", "help", "excl get", "map commit"}
