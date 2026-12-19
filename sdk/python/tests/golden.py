"""Golden transcript loader and replay helpers (R-C4).

The transcripts in ``protocol/golden/`` are the single source of truth for
the v2 wire format. Every fake device in this test suite generates its
responses from them: nothing in the tests invents a device response line,
except the explicitly marked malformed-input (negative) tests.

File format: see ``protocol/golden/README.md``. A blank line ends a test
case; ``> `` is a request, ``< OK`` / ``< ERR`` a response header,
``<   `` a continuation line, ``< ! `` an event, ``~ `` a harness directive. A push line may sit between a request and its
response header (``subscribe off``); the directives ``~ stream_loss`` and
``~ host_read`` and the push lines of ``stream.txt`` are kept as steps like
every other directive and event.
"""

from __future__ import annotations

import base64
from dataclasses import dataclass, field
from pathlib import Path

from .fake_port import FakePort

GOLDEN_DIR = Path(__file__).resolve().parents[3] / "protocol" / "golden"


def empty_ts_line(seq: int) -> str:
    """A ``! TS`` line of a valid block without events and with block number
    ``seq`` (version 1, no flags, lost 0, time 0, kind 0, pins 0). Hand-built
    (R-C4: the one allowed place): the golden files carry only the numbers of
    real subscriptions, and the monitor tests need a number of their choosing."""
    block = bytes([0x10, seq & 0xFF, seq >> 8, 0, 0, 0, 0, 0, 0])
    return "! TS " + base64.b64encode(block).decode("ascii")


def all_golden_files() -> list[str]:
    """Every transcript in the golden directory, by name (without ``.txt``):
    the files the replay of the digital I/O commands reads (:data:`GOLDEN_FILES`)
    and the ones of the instance and bus commands, which the typed-method replay
    (``test_golden_api.py``) reads as well."""
    return sorted(path.stem for path in GOLDEN_DIR.glob("*.txt"))


#: The names of the harness directives (``~ <name> ...``) of the golden files:
#: instructions to the simulator or the test bench (advance the clock, drive an
#: input, arm a fault, expect a pin). A text replay against a fake port has no
#: device behind it, so it skips them; a name not in this set is a directive
#: this harness has never seen, and the replay of that case fails with a reason
#: instead of passing for a transcript it did not play.
KNOWN_DIRECTIVES = frozenset(
    {
        "advance",
        "burst_drop",
        "build",
        "dtr",
        "expect_burst",
        "expect_clk",
        "expect_clk_aligned",
        "expect_i2c",
        "expect_pins",
        "expect_pwm",
        "expect_pwm_aligned",
        "expect_shift",
        "expect_spi",
        "expect_uart",
        "fault",
        "host_read",
        "i2c_fault",
        "i2c_target",
        "reboot",
        "send_hex",
        "shift_part",
        "spi_target",
        "stream_loss",
        "sync_edge",
        "sync_pulse",
        "sync_train",
        "uart_peer",
        "uart_rx",
        "usb",
    }
)


def is_known_directive(name: str) -> bool:
    """Whether the harness knows the directive ``name`` (the first word after
    ``~``). ``~ in=0x00000001`` (set the inputs) and ``~ clock_ppm=100``
    (offset the clock) are written without a space, so their first word is the
    whole ``key=value``."""
    return name in KNOWN_DIRECTIVES or name.startswith(("in=", "clock_ppm="))


GOLDEN_FILES = (
    "version-info",
    "map",
    "io",
    "pattern",
    "timestamp",
    "sync",
    "reset",
    "errors",
    "boundary",
    "events",
    "safety",
    "stream",
)


@dataclass
class Request:
    """A request line and the wire lines the device answers with: the
    header (``OK ...`` / ``ERR NAME``) and any continuation lines
    (two leading spaces, as on the wire)."""

    text: str
    response: list[str] = field(default_factory=list)
    line_no: int = 0
    #: Push lines (``! TS ...``) the device sends between the request and its
    #: response header (``subscribe off`` ends the stream with an ``END``
    #: block ahead of its ``OK``), as wire lines.
    pre_events: list[str] = field(default_factory=list)


@dataclass
class Directive:
    text: str
    line_no: int = 0


@dataclass
class Event:
    """An asynchronous event; ``wire`` is the line as sent (``! TS ...``)."""

    wire: str
    line_no: int = 0


@dataclass
class Vector:
    """A codec vector of ``xfer-events.txt`` (not a replay transcript): the
    block bytes in hex and the ``! TS`` line the device would send for them."""

    bytes_hex: str
    wire: str
    line_no: int = 0


Step = Request | Directive | Event | Vector


@dataclass
class Case:
    file: str
    title: str
    steps: list[Step] = field(default_factory=list)
    #: True when the case needs raw (non-text) bytes that a text-line fake
    #: cannot express (binary frames, partial lines).
    binary: bool = False

    @property
    def requests(self) -> list[Request]:
        return [s for s in self.steps if isinstance(s, Request)]

    @property
    def events(self) -> list[Event]:
        return [s for s in self.steps if isinstance(s, Event)]


def _decode_send_hex(args: str) -> tuple[str, str | None]:
    """Classify a ``~ send_hex`` payload: ``("blank", None)`` for bare
    terminators, ``("text", request)`` for a terminated text line,
    ``("binary", None)`` for anything else."""
    data = bytes(int(h, 16) for h in args.split())
    if data and all(b in (0x0D, 0x0A) for b in data):
        return "blank", None
    try:
        text = data.decode("ascii")
    except UnicodeDecodeError:
        return "binary", None
    stripped = text.rstrip("\r\n")
    if text != stripped and stripped[:1].isalpha() and stripped.isprintable():
        return "text", stripped
    return "binary", None


def _read_response(lines: list[str], i: int, req: Request) -> int:
    """Read the response that follows the request at ``lines[i - 1]``:
    optional push lines, then the header (``< OK`` / ``< ERR``) and its
    continuation lines. Push lines with no header after them are not part of
    the request (they stay events of the case). Returns the next line."""
    j = i
    while j < len(lines) and lines[j].startswith("< ! "):
        j += 1
    if j >= len(lines) or not lines[j].startswith(("< OK", "< ERR")):
        return i
    req.pre_events = [ln[2:] for ln in lines[i:j]]
    req.response.append(lines[j][2:])
    j += 1
    while j < len(lines) and lines[j].startswith("<   "):
        req.response.append(lines[j][2:])
        j += 1
    return j


def parse_file(name: str) -> list[Case]:
    path = GOLDEN_DIR / f"{name}.txt"
    return parse_text(name, path.read_text())


def parse_text(name: str, text: str) -> list[Case]:
    """The cases of one transcript given as text (``name`` only labels
    errors)."""
    lines = text.split("\n")
    cases: list[Case] = []
    title = ""
    case: Case | None = None
    vector_bytes: str | None = None
    i = 0
    while i < len(lines):
        line = lines[i]
        i += 1
        if line == "":
            case = None
            vector_bytes = None
            continue
        if line.startswith("# --- ") and line.endswith(" ---"):
            title = line[6:-4]
            continue
        if line == "#" or line.startswith("# "):
            continue
        if case is None:
            case = Case(file=name, title=title)
            cases.append(case)
        if line.startswith("bytes: "):
            vector_bytes = line[len("bytes: ") :].strip()
        elif line.startswith("line: "):
            if vector_bytes is None:
                raise AssertionError(f"{name}.txt:{i}: vector line without bytes")
            case.steps.append(
                Vector(vector_bytes, line[len("line: ") :].strip(), line_no=i)
            )
            vector_bytes = None
        elif line.startswith("> "):
            req = Request(text=line[2:], line_no=i)
            case.steps.append(req)
            i = _read_response(lines, i, req)
        elif line.startswith("< ! "):
            case.steps.append(Event(wire=line[2:], line_no=i))
        elif line.startswith("~ send_hex "):
            kind, text = _decode_send_hex(line[len("~ send_hex ") :])
            if kind == "binary":
                case.binary = True
            elif kind == "text":
                assert text is not None
                req = Request(text=text, line_no=i)
                case.steps.append(req)
                i = _read_response(lines, i, req)
        elif line.startswith("~ "):
            case.steps.append(Directive(text=line[2:], line_no=i))
        elif case.binary and line.startswith(("< OK", "< ERR", "<   ")):
            continue  # response to raw bytes of a binary case (not replayable)
        else:
            raise AssertionError(f"{name}.txt:{i}: unrecognised golden line: {line!r}")
    return cases


def load_cases() -> list[Case]:
    cases: list[Case] = []
    for name in GOLDEN_FILES:
        cases.extend(parse_file(name))
    return cases


def find_case(file: str, title_part: str, *, exact: bool = False) -> Case:
    """The single case of ``file`` whose title contains (or, with
    ``exact``, equals) ``title_part``."""
    found = [
        c
        for c in parse_file(file)
        if (c.title == title_part if exact else title_part in c.title)
    ]
    assert len(found) == 1, f"{file}: {len(found)} cases match {title_part!r}"
    return found[0]


def first_response(file: str, request: str) -> list[str]:
    """Response wire lines of the first golden request equal to ``request``."""
    for case in parse_file(file):
        for req in case.requests:
            if req.text == request:
                return req.response
    raise AssertionError(f"{file}: no golden request {request!r}")


def find_request(file: str, prefix: str, header_has: str = "") -> Request:
    """First golden request of ``file`` that starts with ``prefix`` and whose
    response header contains ``header_has``."""
    for case in parse_file(file):
        for req in case.requests:
            if (
                req.text.startswith(prefix)
                and req.response
                and header_has in req.response[0]
            ):
                return req
    raise AssertionError(f"{file}: no golden request {prefix!r} / {header_has!r}")


def canon(request: str) -> tuple:
    """Canonical form of a request for comparison: command words are
    case-insensitive and numbers may be decimal or hex (both allowed by the
    spec, so an SDK may spell them differently from the transcript)."""

    def value(tok: str) -> object:
        try:
            return int(tok, 0)
        except ValueError:
            return tok.lower()

    return tuple(value(w) for w in request.split())


class ReplayPort(FakePort):
    """A fake port whose device side replays one golden case.

    Each request the host writes must equal (canonically) the next request
    of the case; the device then answers with the golden response lines.
    Events of the case are pushed right after the response of the request
    that precedes them in the transcript (directives such as ``~ advance``
    take no time here and are skipped). The first request of the
    connection, ``version``, is the SDK handshake (R-U2) and is answered
    from the golden ``version`` response, outside the case.

    Mismatches are collected in :attr:`mismatches` (an assertion inside the
    reader-thread callback would be lost).
    """

    def __init__(self, case: Case | None = None, *, handshake: bool = True) -> None:
        super().__init__()
        self._steps: list[Step] = list(case.steps) if case else []
        self._handshake_pending = handshake
        self._version_response = first_response("version-info", "version")
        self.mismatches: list[str] = []
        self.on_command = self._respond
        self._push_events()  # events that precede the first request

    def _push_events(self) -> None:
        while self._steps and not isinstance(self._steps[0], Request):
            step = self._steps.pop(0)
            if isinstance(step, Event):
                self.feed(step.wire)
            elif isinstance(step, Directive):
                name = step.text.split(maxsplit=1)[0] if step.text.split() else ""
                if not is_known_directive(name):
                    self.mismatches.append(
                        f"golden line {step.line_no}: directive `~ {name}` is not "
                        "known to this harness; the case cannot be replayed"
                    )

    def _respond(self, line: str) -> None:
        if self._handshake_pending and line.strip().lower() == "version":
            self._handshake_pending = False
            self.feed(*self._version_response)
            return
        if not self._steps:
            self.mismatches.append(f"unexpected request {line!r}: case exhausted")
            return
        expected = self._steps.pop(0)
        assert isinstance(expected, Request)
        if canon(line) != canon(expected.text):
            self.mismatches.append(
                f"request {line!r} != golden {expected.text!r} "
                f"(golden line {expected.line_no})"
            )
            return
        self.feed(*expected.pre_events, *expected.response)
        self._push_events()

    @property
    def exhausted(self) -> bool:
        return not self._steps
