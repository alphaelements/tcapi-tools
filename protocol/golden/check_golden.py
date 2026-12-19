#!/usr/bin/env python3
"""Structural validator for the v2 golden transcripts (protocol/golden/*.txt).

Usage: check_golden.py [golden_dir]   (default: the directory of this script)
Exit status 0 when every file is well formed and the coverage lists are satisfied.
"""
import base64
import binascii
import re
import sys
from pathlib import Path

ROOT = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent
FILES = ["version-info", "map", "io", "pattern", "timestamp", "sync", "reset", "errors", "boundary", "events", "safety"]
ERRORS = ["BAD_PARAM", "BAD_MAP", "BUSY", "FLASH", "TOO_LONG", "NOT_ARMED", "SYNC_STATE",
          "NO_RESOURCE", "NOT_RUNNING", "UNKNOWN_CMD", "LINE_TOO_LONG", "FAILSAFE", "EXCLUSIVE",
          "SYNC_START_PAST"]
FORMS = ["version", "caps", "info", "devnum", "ping", "map get", "map stage", "map commit", "map save", "map default",
         "read", "write", "state", "pattern add", "pattern run once", "pattern run loop", "pattern stop",
         "pattern reset", "pattern status", "ts arm", "ts disarm", "ts get", "ts status", "subscribe on",
         "subscribe off", "sync arm", "sync master", "sync start", "sync stop", "sync disarm", "sync status",
         "sync period", "sync start_at",
         "reset", "bootsel", "help", "wdog", "safety", "failsafe clear", "outputs reset", "excl set",
         "excl get", "excl clear", "usbsafe", "rstinfo", "pads"]
DIRECTIVES = ["in=", "advance", "send_hex", "sync_edge", "sync_pulse", "sync_train", "clock_ppm=", "fault", "expect_pins", "dtr", "usb", "reboot",
              "stream_loss", "host_read"]
USB_STATES = ["suspend", "reset", "configured", "unenumerated"]
REBOOT_CAUSES = ["por", "wdt", "soft", "bor", "other"]
# Errors that carry key=value tokens after the name, and the exact shape of those tokens.
ERROR_DATA = {"EXCLUSIVE": r"group=\d+ mask=0x[0-9a-f]{8}",
              # `map check`/`map commit` name the first syntax or validity problem (docs/30 section 11.4).
              "BAD_MAP": r"(version|syntax|section|pin|key|value|kind|id|duplicate|too_many|pins|excl)?"}
TAGS = ["R-T1", "R-T3", "R-T4", "R-T5", "R-E3", "R-M2", "R-M5", "R-PT1", "R-PT3", "R-PT4", "R-PT5"] + \
       [f"R-M1({f})" for f in ["dir", "pu&pd"]]  # the per-mask v2 validity cases went with `map set` (R-095)
EVENTS = ["TS", "PATTERN_DONE", "PATTERN_TIMEOUT", "FAILSAFE"]
# Errors the firmware answers that no text request can provoke (binary / HID only).
NON_TEXT_ERRORS = ["BAD_CMD", "TRANSPORT_NOT_SUPPORTED"]
# `FRAMING` (docs/30 section 13.2) is no command's answer: it is the `err=FRAMING` word of the `! UART_RX` event,
# so no `< ERR FRAMING` line can exist and its text cell is `n/a`.
NON_TEXT_ERRORS += ["FRAMING"]
# VBUS bus errors (docs/30 section 13.2): their transcript is `i2c.txt`, which like `spi.txt` and `map-v3.txt`
# is replayed by the simulator but is not in `FILES` (this checker validates the v2-only vocabulary). The error
# table may list them and cite `i2c.txt` for the CDC text column.
VBUS_ERRORS = ["NAK", "TIMEOUT", "BUS_STUCK", "ARB_LOST", "OUT_OF_RANGE"]
VBUS_FILES = ["i2c", "uart"]
# The push delivery (docs/30 section 14.6): a replay transcript like the others, but with its own directives
# (`stream_loss`, `host_read`), and every `! TS` line is decoded below. Not in `FILES` (the v2-only vocabulary and
# the shared fw_commit stamp), like `i2c`.
STREAM_FILES = ["stream"]
# Not validated here (HOST-001 AC4): the v3 vocabulary transcripts `map-v3`, `pfn-clk|pwm|servo|shift|sim`, `spi`,
# `i2c`, `uart`, `seq`, `burst`, `bus-sim`, `stream` and `xfer-events`. They are replayed byte for byte by the
# simulator (sim/tests/golden.rs, which fails on any difference), carry directives and `!` events this
# structural checker does not model, and use the same request/response grammar as the files above. `map stage`,
# `map commit` and the ERR BAD_MAP words are covered through map.txt, errors.txt and safety.txt.
MAX_BLOCK_BYTES = 384
BLOCK_VERSION = 1
BLOCK_FLAGS = 0x3          # STALL | END
# The bulk transfer (docs/30 section 13.6a): a replay transcript with its own directives, whose `! BD` data
# blocks are decoded below and judged by a receiver written here, independent of the firmware's. Not in `FILES`,
# like `stream`.
BURST_FILES = ["burst"]
BURST_DIRECTIVES = ["advance", "host_read", "spi_target", "expect_spi", "i2c_target", "expect_i2c", "burst_drop",
                    "expect_burst"]
BURST_LOSSES = ["malformed", "seq_gap", "offset_gap", "after_end", "incomplete", "lost", "not_done"]
BD_HEADER_BYTES = 7        # head, seq:u16 LE, offset:u32 LE
BD_FLAG_END = 0x2
BURST_DONE = re.compile(r"< ! BURST_DONE fn=(\S+) state=(done|error|aborted) dir=(rx|tx) bytes=(\d+) lost=(\d+) "
                        r"blocks=(\d+) stalls=(\d+)")
# Files whose `# --- <name> ---` headings are test names (README "Test case names").
NAMED_CASE_FILES = ["safety"]
TRANSPORTS = ["CDC text", "CDC binary", "HID"]
FW_COMMIT = re.compile(r"# fw_commit=([0-9a-f]{7,40})(\+wt)?$")

def read_leb(data, i, max_bytes):
    value, shift = 0, 0
    for n in range(max_bytes):
        if i >= len(data):
            raise ValueError("block ends inside a LEB128 value")
        byte = data[i]
        i += 1
        value |= (byte & 0x7F) << shift
        shift += 7
        if not byte & 0x80:
            return value, i
    raise ValueError("LEB128 value is too long")


def decode_ts_line(b64):
    """Reference decode of one `! TS` block (docs/30 section 14.2), independent of the firmware's decoder.
    Returns (flags, seq, count, lost). Raises ValueError for a block that is not well formed."""
    try:
        data = base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError) as e:
        raise ValueError(f"bad base64: {e}")
    if base64.b64encode(data).decode() != b64:
        raise ValueError("base64 is not canonical (padding)")
    if not 9 <= len(data) <= MAX_BLOCK_BYTES:
        raise ValueError(f"block of {len(data)} bytes")
    if data[0] >> 4 != BLOCK_VERSION:
        raise ValueError(f"version {data[0] >> 4}")
    flags = data[0] & 0x0F
    if flags & ~BLOCK_FLAGS:
        raise ValueError(f"reserved flag bits {flags:#x}")
    seq = data[1] | data[2] << 8
    count = data[3] | data[4] << 8
    lost, i = read_leb(data, 5, 10)
    _time0, i = read_leb(data, i, 10)
    if i >= len(data) or data[i] > 2:
        raise ValueError("bad time_kind0")
    i += 1
    _pins0, i = read_leb(data, i, 5)
    for _ in range(count):
        _dt, i = read_leb(data, i, 5)
        if i >= len(data):
            raise ValueError("block ends before a change byte")
        change = data[i]
        i += 1
        if change == 0x80:
            _snapshot, i = read_leb(data, i, 5)
        elif change > 0x3F:
            raise ValueError(f"reserved change byte {change:#x}")
    if i != len(data):
        raise ValueError(f"{len(data) - i} bytes after the last event")
    return flags, seq, count, lost


def decode_bd_line(b64):
    """Reference decode of one `! BD` data block (docs/30 section 13.6a), independent of the firmware's decoder.
    Returns (flags, seq, offset, data). Raises ValueError for a block that is not well formed."""
    try:
        raw = base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError) as e:
        raise ValueError(f"bad base64: {e}")
    if base64.b64encode(raw).decode() != b64:
        raise ValueError("base64 is not canonical (padding)")
    if not BD_HEADER_BYTES < len(raw) <= MAX_BLOCK_BYTES:
        raise ValueError(f"block of {len(raw)} bytes")
    if raw[0] >> 4 != BLOCK_VERSION:
        raise ValueError(f"version {raw[0] >> 4}")
    flags = raw[0] & 0x0F
    if flags & ~BLOCK_FLAGS:
        raise ValueError(f"reserved flag bits {flags:#x}")
    return flags, raw[1] | raw[2] << 8, int.from_bytes(raw[3:7], "little"), raw[BD_HEADER_BYTES:]


def burst_pattern(index):
    """Byte `index` of what a `~ spi_target reply=pattern:<n>` target sends (README "Directives")."""
    return ((index * 31) ^ (index >> 8)) & 0xFF


class BurstReceiver:
    """The host side of one burst, written from docs/30 section 13.6a: takes the blocks in the order they
    arrive and names the first loss. `verdict()` is None when the burst arrived whole."""

    def __init__(self):
        self.next_seq, self.next_offset, self.blocks, self.ended = 0, 0, 0, False
        self.data = bytearray()
        self.loss = None
        self.done = None       # (state, bytes, lost, blocks) of `! BURST_DONE`
        self.seen = False

    def block(self, flags, seq, offset, data):
        self.seen = True
        if self.loss:
            return
        if self.ended:
            self.loss = "after_end"
        elif seq != self.next_seq:
            self.loss = "seq_gap"
        elif offset != self.next_offset:
            self.loss = "offset_gap"
        else:
            self.data += data
            self.next_seq = (seq + 1) & 0xFFFF
            self.next_offset += len(data)
            self.blocks += 1
            self.ended = bool(flags & BD_FLAG_END)

    def verdict(self):
        if self.loss:
            return self.loss
        if self.done is None:
            return "incomplete"
        state, nbytes, lost, blocks = self.done
        if state != "done":
            return "not_done"
        if lost:
            return "lost"
        if nbytes != self.next_offset or blocks != self.blocks or not self.ended:
            return "incomplete"
        return None


errs = []
ok_forms, seen_err, seen_tags, seen_events, lens = set(), set(), set(), set(), set()
stamps = {}      # file name -> fw_commit stamp
warnings = []
text_all = ""


def err(f, n, m):
    errs.append(f"{f}:{n}: {m}")


for name in FILES:
    p = ROOT / f"{name}.txt"
    if not p.exists():
        err(name, 0, "missing file")
        continue
    lines = p.read_text().split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    text_all += "\n".join(lines) + "\n"
    if lines[:2] != ["# proto=2", "# generated_by=hand"]:
        err(name, 1, "bad header")
    m = FW_COMMIT.match(lines[2]) if len(lines) > 2 else None
    if m:
        stamps[name] = m.group(0)[len("# fw_commit="):]
    else:
        err(name, 3, "header lacks '# fw_commit=<sha>' (7-40 lowercase hex digits, optional +wt)")
    case_names = set()
    pending = None      # (lineno, form) request awaiting header
    unsolicited = False
    cont_left = 0
    expect_len = None
    sync_hex_line = 0
    for i, ln in enumerate(lines, 1):
        if ln == "":
            if pending:
                err(name, i, f"request line {pending[0]} has no response")
            if cont_left:
                err(name, i, "continuation lines missing")
            pending, unsolicited, cont_left, expect_len = None, False, 0, None
            continue
        if ln != ln.rstrip() or "\t" in ln or not ln.isascii():
            err(name, i, "whitespace/non-ascii")
        if ln.startswith("# "):
            m = re.match(r"# --- (.*) ---$", ln)
            if m and name in NAMED_CASE_FILES:
                case = m.group(1)
                if not re.fullmatch(r"[a-z0-9_]+", case):
                    err(name, i, f"case name '{case}' is not [a-z0-9_]+")
                elif case in case_names:
                    err(name, i, f"duplicate case name {case}")
                case_names.add(case)
            m = re.match(r"# len=(\d+)$", ln)
            if m:
                expect_len = int(m.group(1))
            for t in TAGS:
                if t in ln:
                    seen_tags.add(t)
            continue
        if cont_left and not ln.startswith("<   "):
            err(name, i, "expected continuation line")
            cont_left = 0
        if ln.startswith("> "):
            if pending:
                err(name, i, f"request line {pending[0]} has no response")
            body = ln[2:]
            if expect_len is not None:
                if len(body) != expect_len:
                    err(name, i, f"len annotation {expect_len} != {len(body)}")
                lens.add(expect_len)
                expect_len = None
            toks = body.lower().split()
            pending = (i, toks)
        elif ln.startswith("~ "):
            unsolicited = True
            if pending:
                err(name, i, "directive between request and response")
            dtoks = ln[2:].split()
            if not any(dtoks[0].startswith(d) for d in DIRECTIVES):
                err(name, i, f"unknown directive {dtoks[0]}")
            if dtoks[0] == "send_hex":
                if not all(re.fullmatch(r"[0-9a-f]{2}", b) for b in dtoks[1:]) or len(dtoks) < 2:
                    err(name, i, "send_hex needs lowercase hex bytes")
                if dtoks[1] == "00":
                    sync_hex_line = i
            if dtoks[0] == "dtr" and dtoks[1:] not in (["0"], ["1"]):
                err(name, i, "dtr needs 0 or 1")
            if dtoks[0] == "usb" and (len(dtoks) != 2 or dtoks[1] not in USB_STATES):
                err(name, i, f"usb needs one of {USB_STATES}")
            if dtoks[0] == "reboot" and not (
                    len(dtoks) == 2 and re.fullmatch(r"cause=(%s)" % "|".join(REBOOT_CAUSES), dtoks[1])):
                err(name, i, f"reboot needs cause=<{'|'.join(REBOOT_CAUSES)}>")
            if dtoks[0] == "expect_pins" and not re.fullmatch(r"expect_pins out=0x[0-9a-f]{8}", ln[2:]):
                err(name, i, "bad expect_pins")
        elif ln.startswith("< ! "):
            m = re.match(r"< ! (TS [A-Za-z0-9+/]+={0,2}|PATTERN_DONE loops=\d+|PATTERN_TIMEOUT loops=\d+"
                         r"|FAILSAFE cause=(wdog|usb))$", ln)
            if not m:
                err(name, i, "bad event")
            else:
                seen_events.add(ln.split()[2])
            if m and ln.split()[2] == "TS":
                try:
                    decode_ts_line(ln.split()[3])
                except ValueError as e:
                    err(name, i, f"bad ! TS block: {e}")
                # the last block of a stopped stream goes out ahead of the answer to `subscribe off`
                if pending and pending[1][:2] != ["subscribe", "off"]:
                    err(name, i, "event between request and response")
            elif pending:
                err(name, i, "event between request and response")
        elif ln.startswith("<   "):
            if cont_left <= 0:
                err(name, i, "unexpected continuation")
            else:
                cont_left -= 1
        elif ln.startswith("< OK") or ln.startswith("< ERR "):
            if sync_hex_line and sync_hex_line == i - 1:
                err(name, i, "response right after send_hex 00 ...: bytes after the sync byte are frame body (R-T5)")
            if not pending and not unsolicited:
                err(name, i, "response without request")
            if ln.startswith("< ERR "):
                e, _, data = ln[6:].partition(" ")
                if e not in ERRORS:
                    err(name, i, f"unknown error name {e}")
                elif e in ERROR_DATA:
                    if not re.fullmatch(ERROR_DATA[e], data):
                        err(name, i, f"ERR {e} needs '{ERROR_DATA[e]}' after the name")
                elif data:
                    err(name, i, f"ERR {e} carries no data")
                seen_err.add(e)
            elif pending:
                toks = pending[1]
                for n in (3, 2, 1):
                    f = " ".join(toks[:n])
                    if f in FORMS:
                        ok_forms.add(f)
                        break
                if toks[:2] == ["pattern", "run"] and len(toks) > 2:
                    ok_forms.add(" ".join(toks[:3]))
                if toks[:1] == ["subscribe"] and len(toks) > 1:
                    ok_forms.add(" ".join(toks[:2]))
            m = re.search(r"\bcount=(\d+)", ln)
            if m and ln.startswith("< OK"):
                cont_left = int(m.group(1))
            pending = None
        else:
            err(name, i, "unrecognised line type")
            continue
        if ln.startswith("<"):
            for k, v in re.findall(r"\b(\w+)=(0x[0-9A-Za-z]+)", ln):
                width = 2 if k == "flags" else 8
                if not re.fullmatch(rf"0x[0-9a-f]{{{width}}}", v):
                    err(name, i, f"R-T3 format {k}={v}")
    if pending:
        err(name, len(lines), "last request has no response")
    if cont_left:
        err(name, len(lines), "continuation lines missing at EOF")

stream_blocks = 0
for name in STREAM_FILES:
    p = ROOT / f"{name}.txt"
    if not p.exists():
        err(name, 0, "missing file")
        continue
    lines = p.read_text().split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    if lines[:2] != ["# proto=2", "# generated_by=hand"]:
        err(name, 1, "bad header")
    if len(lines) < 3 or not FW_COMMIT.match(lines[2]):
        err(name, 3, "header lacks '# fw_commit=<sha>' (7-40 lowercase hex digits, optional +wt)")
    next_seq = 0
    pending_on = False
    for i, ln in enumerate(lines, 1):
        if ln == "" or ln.startswith("#"):
            continue
        if ln != ln.rstrip() or "\t" in ln or not ln.isascii():
            err(name, i, "whitespace/non-ascii")
        if ln.startswith("> "):
            pending_on = ln == "> subscribe on"
        elif ln.startswith("~ "):
            dtoks = ln[2:].split()
            if not any(dtoks[0].startswith(d) for d in DIRECTIVES):
                err(name, i, f"unknown directive {dtoks[0]}")
            if dtoks[0] == "host_read" and dtoks[1:] not in (["0"], ["1"]):
                err(name, i, "host_read needs 0 or 1")
            if dtoks[0] == "stream_loss" and not (
                    dtoks[1:] and all(re.fullmatch(r"torn=\d+|stall", t) for t in dtoks[1:])):
                err(name, i, "stream_loss needs torn=<n> and/or stall")
        elif ln.startswith("< ! TS "):
            stream_blocks += 1
            try:
                _flags, seq, _count, _lost = decode_ts_line(ln.split()[3])
            except ValueError as e:
                err(name, i, f"bad ! TS block: {e}")
                continue
            if seq != next_seq:
                err(name, i, f"seq {seq} where {next_seq} is next")
            next_seq = (seq + 1) & 0xFFFF
        elif ln.startswith("< OK"):
            if pending_on:
                next_seq = 0
            pending_on = False
        elif ln.startswith("< ERR ") or ln.startswith("< ! PATTERN_"):
            pending_on = False
        else:
            err(name, i, "unrecognised line type")
if STREAM_FILES and stream_blocks == 0:
    errs.append("coverage: stream transcript holds no ! TS block")

burst_blocks, burst_ok, burst_losses = 0, 0, set()
for name in BURST_FILES:
    p = ROOT / f"{name}.txt"
    if not p.exists():
        err(name, 0, "missing file")
        continue
    lines = p.read_text().split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    if lines[:2] != ["# proto=2", "# generated_by=hand"]:
        err(name, 1, "bad header")
    if len(lines) < 3 or not FW_COMMIT.match(lines[2]):
        err(name, 3, "header lacks '# fw_commit=<sha>' (7-40 lowercase hex digits, optional +wt)")
    receiver = BurstReceiver()
    for i, ln in enumerate(lines, 1):
        if ln.startswith("# --- "):
            # Test cases are independent: a new case starts a new burst.
            receiver = BurstReceiver()
        if ln == "" or ln.startswith("#"):
            continue
        if ln != ln.rstrip() or "\t" in ln or not ln.isascii():
            err(name, i, "whitespace/non-ascii")
        if ln.startswith("> "):
            continue
        if ln.startswith("~ "):
            dtoks = ln[2:].split()
            if dtoks[0] not in BURST_DIRECTIVES:
                err(name, i, f"unknown directive {dtoks[0]}")
            elif dtoks[0] == "host_read" and dtoks[1:] not in (["0"], ["1"]):
                err(name, i, "host_read needs 0 or 1")
            elif dtoks[0] == "burst_drop" and not (len(dtoks) == 2 and re.fullmatch(r"n=[1-9]\d*", dtoks[1])):
                err(name, i, "burst_drop needs n=<k>, k counted from 1")
            elif dtoks[0] == "expect_burst":
                args = dtoks[1:]
                want_ok = bool(args) and args[0] == "ok" and all(
                    re.fullmatch(r"bytes=\d+|data=(pattern|([0-9a-f]{2})+)", a) for a in args[1:]) and any(
                    a.startswith("bytes=") for a in args[1:])
                want_loss = len(args) == 1 and args[0].startswith("loss=") and args[0][5:] in BURST_LOSSES
                if not want_ok and not want_loss:
                    err(name, i, f"expect_burst needs 'ok bytes=<n> [data=pattern|<hex>]' or loss=<{'|'.join(BURST_LOSSES)}>")
                    receiver = BurstReceiver()
                    continue
                if not receiver.seen and receiver.done is None:
                    err(name, i, "expect_burst without a burst in the case")
                found = receiver.verdict()
                if want_loss:
                    if found != args[0][5:]:
                        err(name, i, f"expect_burst {args[0]}, but the blocks show {found or 'no loss'}")
                    else:
                        burst_losses.add(found)
                elif found:
                    err(name, i, f"expect_burst ok, but the blocks show {found}")
                else:
                    burst_ok += 1
                    keys = dict(a.split("=", 1) for a in args[1:])
                    if int(keys["bytes"]) != len(receiver.data):
                        err(name, i, f"expect_burst bytes={keys['bytes']}, the blocks carry {len(receiver.data)}")
                    want = keys.get("data")
                    if want == "pattern":
                        want = bytes(burst_pattern(k) for k in range(len(receiver.data))).hex()
                    if want is not None and want != receiver.data.hex():
                        err(name, i, "expect_burst data differs from the blocks")
                receiver = BurstReceiver()
        elif ln.startswith("< ! BD "):
            burst_blocks += 1
            try:
                receiver.block(*decode_bd_line(ln[len("< ! BD "):]))
            except ValueError as e:
                err(name, i, f"bad ! BD block: {e}")
                receiver.seen, receiver.loss = True, receiver.loss or "malformed"
        elif ln.startswith("< ! BURST_DONE"):
            m = BURST_DONE.fullmatch(ln)
            if not m:
                err(name, i, "malformed ! BURST_DONE line")
            else:
                receiver.done = (m.group(2), int(m.group(4)), int(m.group(5)), int(m.group(6)))
        elif not ln.startswith("< "):
            err(name, i, "unrecognised line type")
if BURST_FILES:
    if burst_blocks == 0:
        errs.append("coverage: burst transcript holds no ! BD block")
    if burst_ok == 0:
        errs.append("coverage: burst transcript holds no '~ expect_burst ok'")
    for loss in ("seq_gap", "incomplete", "not_done"):
        if loss not in burst_losses:
            errs.append(f"coverage: burst transcript shows no loss '{loss}'")

for f in FORMS:
    if f not in ok_forms:
        errs.append(f"coverage: no OK example for '{f}'")
for e in ERRORS:
    if e not in seen_err:
        errs.append(f"coverage: error {e} never produced")
for t in TAGS:
    if t not in seen_tags:
        errs.append(f"coverage: rule tag {t} missing")
for e in EVENTS:
    if e not in seen_events:
        errs.append(f"coverage: event {e} missing")
for n in (256, 257, 300):
    if n not in lens:
        errs.append(f"coverage: # len={n} line missing")
for needle, what in [("count=0", "count=0 response"), ("total=256", "256 steps"),
                     ("~ send_hex 03", "R-T5 binary excursion before sync"), ("~ send_hex 00", "R-T5 negative case after sync"),
                     ("~ expect_pins", "physical pin assertion"), ("pattern add", "pattern add"),
                     ("`pattern load`", "")]:
    if needle == "`pattern load`":
        if "> pattern load" not in text_all:
            errs.append("coverage: deprecated 'pattern load' rejection missing")
        continue
    if needle not in text_all:
        errs.append(f"coverage: {what} missing")
if len(set(stamps.values())) > 1:
    errs.append(f"fw_commit differs between files: {sorted(set(stamps.values()))}")
unstamped = sorted(name for name, stamp in stamps.items() if stamp.endswith("+wt"))
if unstamped:
    warnings.append(f"fw_commit is not stamped yet in {len(unstamped)} file(s) "
                    "(run scripts/stamp-golden-fw-commit.sh in tcapi-dio after committing the revision)")


def check_error_table(readme):
    """README 'Error coverage by transport': one row per error, one cell per transport."""
    head = "## Error coverage by transport"
    if head not in readme:
        errs.append(f"README lacks the '{head}' section")
        return
    body = readme.split(head, 1)[1].split("\n## ", 1)[0]
    rows = {}
    for ln in body.split("\n"):
        if not ln.startswith("| `"):
            continue
        cols = [c.strip() for c in ln.strip("|").split("|")]
        if len(cols) != 4:
            errs.append(f"README error table: row needs 4 columns: {ln}")
            continue
        rows[cols[0].strip("`")] = cols[1:]
    for e in sorted(set(ERRORS + NON_TEXT_ERRORS + VBUS_ERRORS) - set(rows)):
        errs.append(f"README error table: error {e} has no row")
    for e in sorted(set(rows) - set(ERRORS + NON_TEXT_ERRORS + VBUS_ERRORS)):
        errs.append(f"README error table: row for unknown error {e}")
    for e, cells in rows.items():
        for transport, cell in zip(TRANSPORTS, cells):
            if cell.startswith("golden:"):
                if transport != "CDC text":
                    errs.append(f"README error table: {e}/{transport}: only the CDC text column can cite a transcript")
                    continue
                f = cell[len("golden:"):].strip().strip("`")
                p = ROOT / f"{f}.txt"
                if f not in FILES + VBUS_FILES or not p.exists() or not any(x == f"< ERR {e}" or x.startswith(f"< ERR {e} ")
                                                      for x in p.read_text().split("\n")):
                    errs.append(f"README error table: {e}/{transport}: {f}.txt has no '< ERR {e}' line")
            elif cell == "probe":
                if transport == "CDC text":
                    errs.append(f"README error table: {e}/{transport}: a text cell cannot be a probe")
            elif cell.startswith("n/a:"):
                if len(cell[len("n/a:"):].strip()) < 10:
                    errs.append(f"README error table: {e}/{transport}: n/a needs a reason")
            else:
                errs.append(f"README error table: {e}/{transport}: unknown cell '{cell}'")
        if e in ERRORS + VBUS_ERRORS and not cells[0].startswith("golden:"):
            errs.append(f"README error table: text-reachable error {e} lacks a golden cell")
        if e in NON_TEXT_ERRORS and cells[0].startswith("golden:"):
            errs.append(f"README error table: {e} cannot occur in a text transcript")


rd = ROOT / "README.md"
if not rd.exists():
    errs.append("README.md missing")
else:
    r = rd.read_text()
    for needle in ["# proto=2", "# generated_by=hand", "# fw_commit=", "> ", "< OK", "< ERR", "<   ", "< ! ", "~ "]:
        if needle not in r:
            errs.append(f"README lacks '{needle}'")
    check_error_table(r)

for w in warnings:
    print(f"WARNING: {w}")
if errs:
    print("\n".join(errs))
    print(f"FAIL: {len(errs)} problem(s)")
    sys.exit(1)
print(f"OK: {len(FILES)} files, forms={len(ok_forms)}, errors={len(seen_err)}, events={sorted(seen_events)}")
