# Tcapi-DIO CDC Text Protocol Reference (proto=2)

Self-contained reference for the CDC text command protocol used to
communicate with Tcapi-DIO devices. It covers everything SDK developers need
to implement a host-side driver for the main wire of the Tcapi-DIO firmware
(timestamps in device ticks, `! TS` event blocks, the `sync status` family,
the `map stage` / `map check` / `map commit` map sequence, function instances
and the virtual bus).

This document describes protocol version **2** only. There is no other
version, no compatibility mode and no fallback: a host accepts `proto=2` and
nothing else. A firmware that speaks an older wire (a `caps` answer without
`tick_hz`, a `map get` answer with `v=2`) is refused with an explicit error
and never parsed leniently (section 2, "Opening the Port").

The firmware is the source of truth. Every request/response example below is
quoted from the golden transcripts in `protocol/golden/` (`*.txt`), which are
replayed against the firmware and against every host implementation. When this
document and a golden transcript disagree, the transcript wins and this
document is wrong. The firmware specification is `docs/30-usb-protocol.md` in
the `tcapi-dio` repository (section 11 is the text protocol); sections 13 to 16
of that file are the normative description of the function-instance and
virtual-bus commands that this reference lists in section 5 only.

Notation used in examples (the golden notation):

| Prefix | Meaning |
|---|---|
| `> ` | request line sent by the host (terminated with CR/LF on the wire) |
| `< ` | response line, or an asynchronous event when followed by `! ` |
| `<   ` | continuation line of a counted response (`< ` plus the 2-space wire line) |

## 1. Overview

Tcapi-DIO exposes a USB CDC-ACM (virtual serial port) interface. The host
sends text commands over this serial port and receives text responses. No
binary framing, COBS encoding, or CRC computation is used by the host. The
text protocol is the only host API for the CLI, every SDK, the GUI and the
VS Code extension. A host never sends binary frames to a CDC port, and never
mixes text and binary within one connection.

**Protocol summary:**

- Send: `<cmd> [<sub>] [<args>...]` terminated by CR, LF or CRLF
- Receive exactly one response per request:
  - single line: `OK[ <key>=<value>...]` or `ERR <NAME>`
  - counted multi-line: a header containing `count=<N>` followed by exactly N
    continuation lines
- Receive asynchronous push events: `! <EVENT> <key>=<value>...`, or
  `! TS <base64>` / `! BD <base64>` for the data-carrying events (section 7)

## 2. Connection

### USB Identification

| Property | Value |
|---|---|
| VID | `0x2E8A` (Raspberry Pi) |
| PID | `0x1175` |
| Product string | Starts with `"Tcapi"` (checked when the OS provides it) |
| Serial number | 16-character hex string derived from the RP2350 chip UID |

VID and PID must match, and, when the operating system provides a product
string, it must start with `Tcapi`. No other product name is accepted.

### Opening the Port

Baud rate is irrelevant for CDC virtual serial ports (USB full-speed bulk
transfer). Any baud rate value will work. The host must:

1. Enumerate serial ports and filter by VID/PID/product string.
2. Open the matching port with any baud rate (115200 by convention) and
   **assert DTR**. The device sends no events while DTR is deasserted.
3. Send `version` and require `proto=2`. Any other value fails the connection
   with an explicit "unsupported protocol" error. This is the final check;
   the USB filter alone never proves a device is usable.

   `proto` is the same on every wire revision, so a firmware that predates the
   current wire is told apart by its answers: its `caps` answer has no
   `tick_hz` and its `map get` answer starts `v=2`. A host parses every response with the exact key set
   of this document: a missing key, an unknown key and a `map get` version
   other than `v=3` are errors, so the old wire stops the host with an error
   message and no value is ever shown from it. The two answers that tell the
   old wire apart (no `tick_hz` in `caps`, `v=2` in `map get`) fail with the
   dedicated old-wire error (`OldWire`, `OLD_WIRE`), not a parse error.
4. Set a read timeout (recommended: 1000 ms for commands, longer for
   event-driven operations).

On DTR falling the device switches `subscribe` off and returns to text mode.

Opening or closing the port, changing DTR or RTS and changing the baud rate
**never change the outputs**. Closing the port is not a safety event: an
application that disappears is detected by the watchdog (section 4,
"Safety"), not by the state of the port.

### Data Integrity

Text lines carry **no checksum**. The integrity of the link relies on the CRC
and retransmission of USB data packets. A damaged or truncated line is answered
with an error and changes nothing; the next line is parsed normally:

- a missing argument is `ERR BAD_PARAM`;
- a byte outside printable ASCII (and TAB) inside a line is not skipped: in a
  number it is `ERR BAD_PARAM`, in the command name or as invalid UTF-8 it is
  `ERR UNKNOWN_CMD`;
- a line longer than 256 bytes is `ERR LINE_TOO_LONG`.

A truncation that is itself a valid command (for example a number that lost its
last digit) cannot be detected. A host that needs certainty reads the result back
(`state`).

**Why there is no line checksum.**

- The device is connected by USB to one host. USB data packets are protected by a
  CRC and are retransmitted by the hardware, so a bit error on the cable never
  reaches the text layer.
- What damages a line in practice is the host side: a write cut short, two
  writers sharing one port, a wrong encoding. A checksum computed by the same
  faulty host over the faulty content would not catch any of these.
- A checksum would make the protocol harder to type in a terminal.

**When this has to be reconsidered.** If a transport other than USB (for example a
TCP relay for a remote device, or a serial line without hardware retransmission) is
ever supported, the link no longer has the integrity described above. The transport
must then provide it (an authenticated, checksummed stream) or the protocol gets a
line checksum under a new feature bit. Until then none is defined, and a host must
not assume that the text protocol is safe on such a transport.

**The behaviour is fixed by golden transcripts** (`protocol/golden/boundary.txt`), not
only by this text:

| Case in `boundary.txt` | What it fixes |
|---|---|
| `line length 257 bytes is refused with one ERR LINE_TOO_LONG, the stream recovers at the next line` | An over-long line gives exactly one error, and the next line (`ping`, `pattern status`) is answered normally |
| `line length 300 bytes ending in reset: one error, the tail is discarded, the device does NOT reset` | The discarded tail is never executed, so a line cut and joined with `reset` does not reset |
| `a valid line right after an overlong one is not affected` and `two overlong lines in a row give one error each` | Re-synchronisation happens at the next terminator |
| `boundary_truncated_line_does_not_change_outputs` | A truncated line (missing argument) is `ERR BAD_PARAM`; outputs, map and state are unchanged |
| `boundary_invalid_chars_rejected` | A non-printable or non-ASCII byte makes the token invalid (`ERR BAD_PARAM` in a number, `ERR UNKNOWN_CMD` in a name) and nothing is executed |

### Line Ending and Length

All requests and responses use CR/LF. The device accepts `\r`, `\n` or `\r\n`
as input line endings; responses end with `\r\n`. Empty lines are ignored.

A line is at most **256 bytes**, not counting the terminator. A longer line is
discarded up to and including its terminator and answered with exactly one
`ERR LINE_TOO_LONG`; the discarded tail is never executed as a command.

```
> pattern add 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1 0x0:1
< ERR LINE_TOO_LONG
```

(That request is 257 bytes. A 256-byte line is accepted.)

### Command Syntax

```
<command> [<subcommand>] [<arg1> <arg2> ...]
```

- Command names, subcommands and keyword arguments are **case-insensitive**.
- Arguments are separated by spaces or tabs.
- Numeric arguments accept decimal (`255`) or hex with `0x` prefix (`0xFF`).
  Responses always use the canonical format described in section 3.
- Trailing tokens on a command that takes no arguments are rejected with
  `ERR BAD_PARAM`; the command is not executed.

```
> VERSION
< OK fw=0.1.3 proto=2
> version extra
< ERR BAD_PARAM
> reset now
< ERR BAD_PARAM
```

## 3. Response Format

### Single-line responses

```
OK[ <key>=<value>...]
ERR <NAME>
```

Some commands return a bare `OK`. Others return key-value data after `OK`.
Only the keys listed in this document are ever sent.

### Value formats

| Kind | Format | Example |
|---|---|---|
| Masks and bit values | `0x` + 8 lower-case hex digits | `0x0c7fffff` |
| `map` flags | `0x` + 2 lower-case hex digits | `0x00` |
| Feature bits | `0x` + 8 lower-case hex digits | `0x000001ff` |
| Counts, quantities, times | unitless decimal; the unit is part of the key name (`tick_hz`, `period_tick`, `holdover_ms`) or, for `t=`, device ticks (section 8) | `total=2` |

### Counted multi-line responses

A response whose header contains `count=<N>` is followed by **exactly N**
continuation lines, each starting with two spaces. `count=` is reserved for
this form (the one exception is `i2c scan`, a single line that reports the
number of addresses found as `count=<n>`). A multi-line response without a
`count=` header does not exist. With `count=0`, no continuation line follows.

The counted commands are `ts get`, `excl get`, `help`, `map check`,
`map commit`, `map usage`, `map fn`, `caps fn` and `shift read` (the last two
are listed in section 5). The header of `ts get` and `shift read` carries
further keys next to `count=`; the header of `caps fn` and `map fn` may end with
`next=<n>`.

```
> ts arm 0x1 both
< OK
> ts get 63
< OK count=0 overflow=0
> ping 5
< OK pong=5
```

`sync status` is **not** a counted response: it is one line (section 4,
"Multi-Device Clock Synchronization").

### Error Response

```
ERR <NAME>
ERR <NAME> <key>=<value>...
ERR <NAME> <word>
ERR <NAME> count=<N>
  <key>=<value>...      (N continuation lines)
```

The error names are listed in section 6. Four forms exist:

- a bare name (`ERR BUSY`);
- a name followed by `key=value` tokens that the error defines: `ERR EXCLUSIVE
  group=<i> mask=0x%08x`, `ERR BUSY fn=<id>`, `ERR OWNED_BY_FN owner=fn.<id>`,
  `ERR NAK at=<addr|addr_r|data<i>>`, `ERR BUS_STUCK lines=<sda|scl|sda_scl>`;
- a name followed by one reason word: `ERR BAD_MAP <word>` for a staged map
  that fails to parse or to validate (`version`, `syntax`, `section`, `pin`,
  `key`, `value`, `kind`, `id`, `duplicate`, `too_many`, `pins`, `excl`);
- a counted form for a check that finds several violations: `ERR BAD_MAP
  count=<N>` (continuation lines `pin=<n> owner=<dio|fn.sig>`) and `ERR
  NO_RESOURCE count=<N>` (continuation lines `fn=<name> resource=<..> need=<n>
  have=<n> reason=<..>`).

A host takes the first token after `ERR` as the name and must accept (and may
read) what follows; it never fails to parse such a line.

### Push Events

```
! <EVENT> <key>=<value>...
! TS <base64>
! BD <base64>
```

Events are sent asynchronously and never inside a response, including the
continuation lines of a counted response. See section 7.

### Re-synchronisation

One command produces exactly one response. A host that times out, reads an
unexpected line or receives a short counted response is out of step and must
resynchronise before the next command: send `ping <random u32>` and discard
every response line until `OK pong=<same value>` arrives (events go to the
event path). If this fails the connection is closed. A host never silently
drains input to "catch up".

## 4. Command Reference

### Device Information

#### `version`

```
> version
< OK fw=0.1.3 proto=2
```

Response fields:
- `fw=<major>.<minor>.<patch>` -- firmware version
- `proto=<n>` -- protocol version. Always `2`.

#### `caps`

```
> caps
< OK dio=25 out=0 in=25 tick_hz=150000000 pattern_tick_hz=5000000 pattern=256 ring=16384 sync_period_min=1000 sync_period_max=1500000000 feat=0x000001ff evbuf=16384 warp_max=1500000000
```

Response fields, in this order (a host requires exactly these keys):
- `dio=<n>` -- number of DIO channels (always 25: ch0-ch24, see section 10)
- `out=<n>` -- number of output channels in the active pin map
- `in=<n>` -- number of input channels in the active pin map
- `tick_hz=<n>` -- the unit of every timestamp and of every sync time, in ticks
  per second (150000000 by default). Nanoseconds are derived from it
  (section 8); it is a parameter, never a constant
- `pattern_tick_hz=<n>` -- the unit of the pattern step hold time, ticks per
  second (5000000: one pattern tick is 200 ns). This is a different quantity
  from `tick_hz`
- `pattern=<n>` -- maximum number of pattern steps
- `ring=<n>` -- timestamp ring buffer capacity (events)
- `sync_period_min=<n>`, `sync_period_max=<n>` -- the range of the sync pulse
  period that `sync master` and `sync period` accept, in `tick_hz` ticks
- `feat=0x<hex>` -- feature bits:
  - bit 0 (`FEAT_SYNC = 0x1`) -- multi-device clock sync
  - bit 1 (`FEAT_RESET = 0x2`) -- reset commands
  - bit 2 (`FEAT_WDOG = 0x4`) -- `wdog`, `safety`, `failsafe clear`, `! FAILSAFE`
  - bit 3 (`FEAT_EXCL = 0x8`) -- `excl`
  - bit 4 (`FEAT_OUTRESET = 0x10`) -- `outputs reset`
  - bit 5 (`FEAT_RSTINFO = 0x20`) -- `rstinfo`
  - bit 6 (`FEAT_USBSAFE = 0x40`) -- `usbsafe`
  - bit 7 (`FEAT_PADS = 0x80`) -- `pads`
  - bit 8 (`FEAT_SYNC_START_AT = 0x100`) -- `sync start_at`
- `evbuf=<n>` -- capacity of the event buffer behind the `! TS` stream (events)
- `warp_max=<n>` -- the longest pattern duration, in `tick_hz` ticks, for which
  the firmware guarantees alignment to the global time (`sync start_at`)

A bit is set only when its feature is in the firmware. A host sends a command
only when its bit is set (an older firmware answers `ERR UNKNOWN_CMD`). New
features are added to `proto=2` and announced by a feature bit; `proto` changes
only when the meaning of an existing command changes. A full firmware reports
`feat=0x000001ff`.

`out` and `in` follow the direction mask. After a map is committed with GP0
and GP1 as outputs:

```
> caps
< OK dio=25 out=2 in=23 tick_hz=150000000 pattern_tick_hz=5000000 pattern=256 ring=16384 sync_period_min=1000 sync_period_max=1500000000 feat=0x000001ff evbuf=16384 warp_max=1500000000
```

#### `caps fn`

`caps fn [<from>]` reports what each kind of function instance can do (kind
version, signal names, usable pins, parameter ranges and units, safety state,
time base). One answer holds as many kinds as fit one payload, so the answer is
paged: `OK count=<rows> [next=<kind number>]` followed by the rows; the host
repeats `caps fn <next>` until no `next=` is given. A `from` that is out of
range is `ERR BAD_PARAM`. A host reads every page and keeps a row of a kind it
does not know (it does not fail on it). Details: `20-pin-map.md` section 7.1 in
the `tcapi-dio` repository.

#### `map fn`

`map fn [<from>]` lists the function instances of the map the device runs:
`OK count=<rows> [next=<n>]` followed by one row per instance,
`  fn=<id> kind=<kind> <signal>=GP<n>... running=<0|1> [autostart=<0|1>] [period_ns=<n>] [buf=<kb>]`
(the signals in the order of the map). The three settings the map holds follow
`running=` in that order, each only when the kind has it or the stored value is
not the default; the value is the stored one (unset is 0), so a row pasted back
into `map stage` is the same instance. A host reads each of the three as
optional: a key that is not on the row is absent, which is not the same as 0.
A map without instances answers `OK count=0`. The answer is paged
like `caps fn`; the host repeats `map fn <next>` until no `next=` is given. A
`from` at or past the last instance is `ERR BAD_PARAM`, so `map fn <from>` on an
empty map is refused. The rows add up to the `fn_count` of `map get`, which
stays one line. Details: `30-usb-protocol.md` section 11.4a in the `tcapi-dio`
repository.

#### `info`

```
> info
< OK uid=0000000000000000 devnum=255
```

Response fields:
- `uid=<hex>` -- 16-character hex string, hardware-unique chip identifier
  (the example is the simulator's fixed value)
- `devnum=<n>` -- user-assigned device number (0-254), or `255` if unassigned

#### `devnum <n>`

Set the device number. It is written to flash immediately and survives reset.

```
> devnum 7
< OK
> info
< OK uid=0000000000000000 devnum=7
> devnum 255
< OK
```

Arguments: `<n>` -- 0-254 = valid, 255 = unassign.

Errors: `ERR BAD_PARAM` (value out of range, not a number, missing or extra
argument; the number is left unchanged), `ERR FLASH` (flash write failed; the
previous number stays in place).

#### `ping <u32>`

Echo a number. Hosts use it only to resynchronise (section 3).

```
> ping 12345
< OK pong=12345
> ping 0xFFFFFFFF
< OK pong=4294967295
> ping 4294967296
< ERR BAD_PARAM
```

### Pin Map

The pin map has three layers (the device-side rules are `20-pin-map.md` in the
`tcapi-dio` repository): the digital I/O pins (`[pins]`), the function
instances (`[fn.<id>]`: PWM, servo, clock output, shift register, SPI, I2C,
UART) and the target wiring. A map is applied in three steps: **`map stage`**
sends a draft, **`map check`** validates it without changing anything, and
**`map commit`** applies it all or nothing. The old
single-command form that replaced the whole map in one line no longer exists:
the device answers it with `ERR UNKNOWN_CMD`. Masks are **physical GP bit
positions** (section 10 explains the bit convention and the validity rules).

#### `map get`

```
> map get
< OK v=3 fn_count=0 flags=0x00 dir=0x00000000 pu=0x00000000 pd=0x0c7fffff def=0x00000000 opol=0x00000000 ipol=0x00000000 edge=0x0c7fffff
```

Response fields, in this order: `v=3` (the map version; any other value is an
error for the host), `fn_count=<n>` (the number of function instances), and
the eight digital I/O values of the table below. The answer is always one
line. The pins an instance owns are 0 in every mask. The eight values are
**display only**: they cannot be pasted back into any command. No command
lists the instances (their names, kinds and pins): a host reads the state of
an instance whose name it already knows with the commands of its kind (for
example `servo state <id>`), and `map usage` gives the resources left per
kind, not the contents of each instance.

| Key | Field | Meaning |
|---|---|---|
| `flags` | flags (u8) | reserved, always 0 |
| `dir` | direction mask | 1 = output |
| `pu` | pull-up mask | inputs with a pull-up |
| `pd` | pull-down mask | inputs with a pull-down |
| `def` | output default | initial logical level of the outputs |
| `opol` | output polarity | 1 = inverted |
| `ipol` | input polarity | 1 = inverted |
| `edge` | input-capture mask | inputs whose changes are captured (`! TS`, `ts arm`) |

#### `map stage count=<N>` / `map stage row=<i> of=<N> data=<draft>`

Send the draft map as `N` rows. The first command declares the number of rows;
each row is a line of at most 256 bytes. `map stage` only fills the draft area:
the pins, the pattern engine, the timestamp recorder and every running
function instance are untouched.

```
> map stage count=1
< OK
> map stage row=0 of=1 data=version=3;[pins];GP1=dir=in,pull=up,edge=false;GP0=dir=out,default=1,invert=1
< OK
```

The `data=` value is a `;`-separated list of items. The first is `version=3`
(anything else, or no version, is `ERR BAD_MAP version` at `map check` or
`map commit`). Section headers `[pins]` and `[fn.<id>]` follow, each followed
by its `key=value` items; the items are read as one list across row
boundaries. A pin is one item `GP<n>=<attribute>[,<attribute>...]`:

| Attribute | Values | Default (an unlisted pin is an input) |
|---|---|---|
| `dir` | `out`, `in` | `in` |
| `def` (alias `default`) | `true`, `false` (`1`, `0`) | `false` (outputs only) |
| `invert` | `true`, `false` (`1`, `0`) | `false` |
| `pull` | `up`, `down`, `none` (inputs only) | `down` |
| `edge` | `true`, `false` (inputs only) | `true` |

Pins may be listed in any order. A function instance is a section such as
`[fn.pwm0];kind=pwm;pin=GP7`; the keys of each kind are in the `tcapi-dio`
documents (`20-pin-map.md` and the function chapters of `30-usb-protocol.md`).
The `map.toml` file format that the host tools read is in
[`config-files.md`](config-files.md); the tools convert it to these rows.

A row count that does not match `count=` is found by `map check` and
`map commit` (`ERR BAD_PARAM`).

#### `map check`

Validate the staged draft: pins, resources, pin combinations and safety. It
changes no state.

```
> map check
< OK count=0
```

A draft that does not pass is answered with `ERR BAD_MAP` (a pin conflict, or a
reason word) or `ERR NO_RESOURCE` (not enough PIO or DMA resources), in the
counted form with one continuation line per violation (section 3, "Error
Response"):

```
> map stage count=1
< OK
> map stage row=0 of=1 data=version=3;[fn.pwm0];kind=pwm;pin=GP7;;[fn.pwm1];kind=pwm;pin=GP7
< OK
> map check
< ERR BAD_MAP count=1
<   pin=7 owner=fn.pwm0
```

#### `map commit [force]`

Apply the staged draft, all or nothing. A draft that does not pass the same
checks changes nothing. The answer is a counted response with one line per
function instance that the commit touches:

```
> map stage count=1
< OK
> map stage row=0 of=1 data=version=3;[pins];;[fn.pwm0];kind=pwm;pin=GP7
< OK
> map commit
< OK count=1
<   fn=pwm0 state=added
```

`state=` is `added`, `changed`, `unchanged` or `removed`. Digital I/O and the
instances that do not change keep running. A commit that would change a running
instance is refused with `ERR BUSY fn=<id>` unless `force` is given.

```
> map stage count=1
< OK
> map stage row=0 of=1 data=version=3;[pins];GP1=dir=in,pull=up,edge=false;GP0=dir=out,default=1,invert=1
< OK
> map commit
< OK count=0
> map get
< OK v=3 fn_count=0 flags=0x00 dir=0x00000001 pu=0x00000002 pd=0x0c7ffffc def=0x00000001 opol=0x00000001 ipol=0x00000000 edge=0x0c7ffffc
```

Failures (the map and the device state stay as they were):
- `ERR BAD_MAP <word>` -- the draft is not valid; the word names the first
  violation (`pins`: an output with a pull, `pin`: not a DIO pin, `key`: unknown
  key, `version`, `excl`: an exclusive group would lose a pin, and the others of
  section 3, "Error Response"):
  ```
  > map stage count=1
  < OK
  > map stage row=0 of=1 data=version=3;[pins];GP0=dir=out,pull=up
  < OK
  > map commit
  < ERR BAD_MAP pins
  ```
- `ERR BUSY` -- a pattern is running, or a running instance would change
  (`ERR BUSY fn=<id>`).
- `ERR FAILSAFE` -- the failsafe latch is set (see "Safety").

A successful `map commit` (and `map default`) returns the pattern engine to
idle, erasing the loaded steps, and disarms the timestamp recorder. This holds
also when the commit changes no instance.

```
> pattern status
< OK state=loaded step=0 loops=0 total=2
> map commit
< OK count=0
> pattern status
< OK state=idle step=0 loops=0 total=0
```

(A full map was staged between the two `pattern status` lines.)

#### `map save`

Save the current RAM map, with its function instances, to flash. It is applied
again after every reset.

```
> map save
< OK
```

Errors: `ERR FLASH` (flash write failed).

#### `map default`

Reset the RAM map to the default map (section 10; no function instance). The
saved map in flash is untouched, so it returns after `reset`; run `map save`
after `map default` to erase it. Refused with `ERR BUSY` while a pattern is
running and with `ERR BUSY fn=<id>` while a function instance runs.

```
> map default
< OK
```

#### `map usage`

How many more instances of each kind the current map accepts, and the buffer
budget (in KB):

```
> map usage
< OK count=10
<   kind=spi left=3 buf_used=0 buf_total=192
<   kind=i2c left=1 buf_used=0 buf_total=192
<   kind=pwm left=8 buf_used=0 buf_total=192
<   kind=servo left=8 buf_used=0 buf_total=192
<   kind=clk left=3 buf_used=0 buf_total=192
<   kind=clk_count left=3 buf_used=0 buf_total=192
<   kind=shift_in left=2 buf_used=0 buf_total=192
<   kind=shift_in_per left=1 buf_used=0 buf_total=192
<   kind=shift_out left=2 buf_used=0 buf_total=192
<   kind=uart left=1 buf_used=0 buf_total=192
```

### Digital I/O

All bit values are physical GP bits, as logical levels (input polarity applied
on read, output polarity applied by the device when driving the pins).

#### `read`

Read the input pins.

With the input pins GP4-GP7 driven high externally:

```
> read
< OK in=0x000000f0
```

Response: `in=0x<hex>` -- logical input levels. Output pins and bits that are
not DIO pins are always 0.

Errors: `ERR NO_RESOURCE` (no input pins configured).

#### `write <values> <mask>`

Set output pin values. Only bits in `<mask>` change; value bits outside the
mask are ignored.

```
> write 0x2 0x3
< OK
> state
< OK in=0x00000000 out=0x00000006
```

Arguments:
- `<values>` -- output bit pattern (u32, decimal or hex)
- `<mask>` -- which bits to modify (u32). Must be a subset of the output pins.

Errors: `ERR NO_RESOURCE` (no output pins configured; takes precedence),
`ERR BAD_PARAM` (mask covers a pin that is not an output, or a bit that is not
a DIO pin; malformed arguments), `ERR OWNED_BY_FN owner=fn.<id>` (the mask
covers a pin that a function instance owns).

```
> write 0x10 0x10
< ERR BAD_PARAM
```

#### `state`

Get the inputs and the output latch.

```
> state
< OK in=0x00000030 out=0x00000005
```

Response fields:
- `in=0x<hex>` -- logical input levels
- `out=0x<hex>` -- logical output latch (the value last written or output by a
  pattern). With `opol` set, the physical pin level is `out ^ opol`.

### Input Change Subscription

#### `subscribe <on|off>`

Start or stop the push stream of input changes. While it is on, the device
sends `! TS <base64>` event blocks (section 7). Repeating either form is
accepted.

```
> subscribe on
< OK
> subscribe off
< OK
```

Errors: `ERR NO_RESOURCE` (`on` with no input pins configured; `off` is
always accepted), `ERR BUSY` (`on` while the host has armed the recorder with
`ts arm`), `ERR BAD_PARAM`.

What is captured: the input pins of the map `edge` mask (outputs and the pins
of function instances are never captured), both edges, logical levels. The
stream owns the timestamp recorder while it is on: `ts arm`, `ts disarm` and
`ts get` answer `ERR BUSY`; `ts status` keeps working:

```
> subscribe on
< OK
> ts arm 0x1 both
< ERR BUSY
> ts status
< OK armed=1 pending=0 overflow=0 maxused=0
> subscribe off
< ! TS EgAAAAAAAAAA
< OK
```

`subscribe off` sends the events that are still waiting as a last block with
the `END` flag **before** its `OK` (an empty block when nothing waited, as
above). `subscribe on` while it is on is `OK` and changes nothing. A reset or
a DTR drop turns it off (a DTR drop sends no `END` block).

Subscription is owned by the SDK, not by applications: it sends `subscribe on`
when the first event subscriber attaches and `subscribe off` when the last one
leaves. `subscribe` is rejected on the SDK's raw-command path.

### Pattern Playback

A pattern is a list of steps `<out_bits>:<hold_ticks>`. Patterns are
transferred by appending; there is no "load a whole pattern" command.

#### `pattern add <step>...`

Append steps to the pattern buffer.

```
> pattern add 0x1:5 0x0:10
< OK total=2
> pattern add 0x2:1
< OK total=3
```

Step syntax: `<out_bits>:<hold_ticks>`, decimal or hex on both sides.

- `out_bits` -- **logical** output levels (physical GP bits), a subset of the
  direction mask. `0` is valid (all low). The device XORs `opol` when driving
  the pins, exactly as for `write`.
- `hold_ticks` -- u32, at least 1. One tick is `1 / pattern_tick_hz` of a
  second (`caps`; 200 ns at the default 5000000 Hz). This is not the
  timestamp tick (`tick_hz`).

Rules:
- Each call is **atomic**: either all its steps are appended or none.
- Accepted while idle, loaded or done (a done pattern becomes loaded again,
  keeping its steps and appending the new ones, and the pass counter is
  cleared). `ERR BUSY` while running.
- The total may not exceed `caps.pattern` (256). A call that would cross the
  limit is refused as a whole with `ERR TOO_LONG`.
- Clear the buffer with `pattern reset`.
- A host splits a long pattern into several calls, packing as many steps as
  fit in one 256-byte line.

```
> pattern add 0x1:5 0x4:5 0x2:5
< ERR BAD_PARAM
> pattern add 0x1:0
< ERR BAD_PARAM
```

Errors: `ERR BAD_PARAM` (step on a non-output pin, `hold_ticks` 0 or beyond u32,
malformed step, no steps), `ERR BUSY`, `ERR TOO_LONG`, `ERR EXCLUSIVE` (see
"Safety").

#### `pattern run once [<repeat>]` / `pattern run loop <repeat>`

Start playback.

```
> pattern run once
< OK
> pattern run loop 3
< OK
```

Arguments:
- `once` plays the steps exactly once. An optional `<repeat>` is accepted and
  ignored.
- `loop <repeat>` repeats the steps `repeat` times (u16, 1-65535). There is no
  infinite mode; use a large count and `pattern stop`.

Errors: `ERR BUSY` (already running), `ERR BAD_PARAM` (nothing loaded; `loop`
without a count, with 0 or above 65535; unknown mode).

```
> pattern run loop 65536
< ERR BAD_PARAM
> pattern run loop 0
< ERR BAD_PARAM
```

#### `pattern stop`

Stop playback. The steps stay loaded and no event is sent. The output latch
keeps the value of the step that was last output.

```
> pattern stop
< OK
> pattern stop
< ERR NOT_RUNNING
```

Errors: `ERR NOT_RUNNING` when the engine is idle, loaded or done.

#### `pattern reset`

Abort any run, clear the loaded steps and return to idle. USB stays up. No
event is sent.

```
> pattern reset
< OK
> pattern status
< OK state=idle step=0 loops=0 total=0
```

#### `pattern status`

```
> pattern status
< OK state=running step=1 loops=0 total=2
```

Response fields:
- `state=<idle|loaded|running|done>` -- `loaded` means steps are present but
  not started
- `step=<n>` -- the step currently being output while running; 0 otherwise
- `loops=<n>` -- completed passes
- `total=<n>` -- number of steps in the buffer

#### Timing

One step takes `hold_ticks x 200 ns + 133 ns` (the PIO needs two extra
instructions per step). Three one-tick steps therefore last 999 ns, and a
single 1000-tick step 200133 ns (at the default `pattern_tick_hz`). Hosts
convert nanoseconds to ticks only when the value is a multiple of the tick
length, and report an error otherwise: they never round.

A pattern that is started at a global time with `sync start_at` keeps its
step lengths in the master's time: the device converts them to its own clock
at each start. The `hold_ticks` and `pattern_tick_hz` the host sees do not
change.

Completion is reported once with `! PATTERN_DONE` (section 7). A run that does
not finish within the firmware's safety budget (about twice the nominal
duration plus 100 ms) is forced to a safe state and reported with
`! PATTERN_TIMEOUT` instead, never both.

### Device Reset

#### `reset`

Reboot the device. It returns `OK`, then USB **re-enumerates**: the host must
close the port and rediscover the device. RAM state returns to defaults (default
map, idle pattern engine, timestamp disarmed, sync unsynced, `subscribe` off, and
all safety state: watchdog off, failsafe cleared, no exclusive group,
`usbsafe` off); flash state (saved map, device number) survives. The outputs
are set to their defaults before `OK` is sent, and the device restarts with the
initial state of the saved map (section 10, "Initial state after a restart").

```
> reset
< OK
> version
< OK fw=0.1.3 proto=2
```

(The second line is what the next connection sees after re-enumeration.)

#### `bootsel`

Reboot into BOOTSEL mass-storage mode for UF2 reflash. The device answers `OK`
and reappears as a USB drive; no further request reaches the firmware.

```
> bootsel
< OK
```

### Timestamp

Timestamps record edges of input pins into a ring of `caps.ring` events. The
recorded `in=` value is the **logical** level (input polarity applied) of the
armed pins; every other bit is 0. Rising and falling are logical edges. Every
event carries a 64-bit time in device ticks and the kind of that time
(section 8).

#### `ts arm <mask> <rising|falling|both>`

```
> ts arm 0x1 rising
< OK
> ts status
< OK armed=1 pending=0 overflow=0 maxused=0
```

Arguments:
- `<mask>` -- input pins to monitor (u32, non-zero, subset of the input pins)
- `<mode>` -- `rising`, `falling` or `both`

Errors: `ERR BUSY` (already armed, the first arm stays; or `subscribe on` is
active), `ERR NO_RESOURCE` (no input pins), `ERR BAD_PARAM` (empty mask, mask
outside the DIO pins or on an output pin, bad mode, missing or extra
argument).

```
> ts arm 0x0 rising
< ERR BAD_PARAM
> ts arm 0x10000000 rising
< ERR BAD_PARAM
```

#### `ts get <max>`

Retrieve captured events (oldest first, removed from the ring). Counted
multi-line response. In this transcript of the simulator, GP0 rises twice
after the `ts arm` (1000 us and 1500 us after the start of the simulated
clock):

```
> ts get 10
< OK count=2 overflow=0
<   in=0x00000001 t=150000 k=0
<   in=0x00000001 t=225000 k=0
```

Arguments: `<max>` -- 1 to 63. 63 events of 16 bytes fill one response, so
draining a full ring takes several calls. Any other value is `ERR BAD_PARAM`
(also `-1` and numbers above 65535).

```
> ts get 0
< ERR BAD_PARAM
> ts get 64
< ERR BAD_PARAM
```

Response:
- Header: `OK count=<n> overflow=<0|1>`. `overflow=1` means events were lost
  since the last `ts get` because the ring was full; the flag is reported once
  and then cleared. An exactly full ring is not an overflow. A full ring keeps
  the events it holds and drops the newest ones.
- N continuation lines `  in=0x<hex> t=<u64> k=<0-2>`:
  - `in=` -- logical levels of the armed pins at the edge
  - `t=` -- the time of the edge, a 64-bit count of device ticks
    (`caps.tick_hz` per second; section 8)
  - `k=` -- the kind of that time: 0 local, 1 global, 2 holdover

With `count=0` no continuation line follows. The host reads exactly N lines.

Errors: `ERR NOT_ARMED`, `ERR BUSY` (`subscribe on` is active).

#### `ts status`

```
> ts status
< OK armed=0 pending=0 overflow=0 maxused=0
```

Response fields: `armed=<0|1>`, `pending=<n>` (events in the ring),
`overflow=<0|1>`, `maxused=<n>` (the largest number of events the ring has
held since the restart, for sizing). `ts status` does not clear the overflow
flag; the next `ts get` reports it and clears it. It works while `subscribe on`
is active.

```
> ts status
< OK armed=1 pending=16384 overflow=1 maxused=16384
> ts get 5
< OK count=5 overflow=1
> ts status
< OK armed=1 pending=16379 overflow=0 maxused=16384
```

#### `ts disarm`

Disarm and discard buffered events and the overflow flag. A no-op when not
armed.

```
> ts disarm
< OK
```

#### `xfer diag`

Counters of the event stream since the restart:

```
> xfer diag
< OK maxcycle_us=0 maxused=1 lost=7 stalls=1 blocks=2
```

`maxcycle_us` is the longest firmware main-loop cycle, `maxused` the peak use
of the event buffer, `lost` the events that were lost and counted, `stalls`
the losses that could not be counted, `blocks` the blocks sent.

### Multi-Device Clock Synchronization

Several Tcapi-DIO devices share a time base over GP28. One device is the
master and sends a train of sync pulses; every device, the master included,
latches the arrival time of each pulse in its own ticks, and an estimator
inside the firmware computes the offset and the frequency difference to the
master's time. From then on the device reports its timestamps and accepts
start times in the **global time** (section 8). The host does no correction.
Section 12 describes the procedure and the pulse; this section is the command
reference.

The sync state of a device is one of:

| State | Meaning |
|---|---|
| `unsynced` | no sync in use; events carry local time (`k=0`) |
| `acquiring` | pulses are being collected, the estimate has not converged |
| `locked` | the estimate holds; events carry global time (`k=1`) |
| `holdover` | the pulses stopped; the last estimate is used (`k=2`) for a guaranteed time |

The command layer adds the master's own steps (prepared, sending, stopped).
Every transition that is not listed is refused with `ERR SYNC_STATE`:

```
unsynced --sync arm--> acquiring (slave)
unsynced --sync master [<period_tick>]--> master prepared (GP28 is an output, low)
master prepared --sync start--> sending (the master hears its own pulses and locks on them)
master prepared | sending --sync stop--> stopped (a new cycle needs sync disarm)
any state --sync disarm--> unsynced (always OK)
```

```
> sync arm
< OK
> sync arm
< ERR SYNC_STATE
> sync master 150000
< ERR SYNC_STATE
> sync disarm
< OK
```

- `sync arm` -- prepare as a slave (GP28 = input, collect sync pulses).
- `sync master [<period_tick>]` -- prepare as the master (GP28 = output, low).
  `period_tick` is the pulse period in `caps.tick_hz` ticks; without it the
  default 150000 ticks (1 ms at 150 MHz) is used. A period outside
  `caps.sync_period_min` .. `caps.sync_period_max` is `ERR BAD_PARAM`, checked
  before the state. The master expects the period it sends.
- `sync start` -- master only, from prepared: start sending pulses. This
  starts a new generation of the estimate.
- `sync stop` -- master only, from prepared or sending: stop sending. The
  master's own estimate is kept and then runs out through `holdover` like a
  slave's; `sync disarm` returns it to `unsynced`.
- `sync disarm` -- return to `unsynced` from any state; always `OK`.
- `sync period [<ticks>]` -- without argument, read the period the device
  expects; with one, set it, only while `unsynced` (`ERR SYNC_STATE`
  otherwise). A slave expects the default period, so a slave must be given the
  master's period before `sync arm` whenever the master does not use the
  default. Out of range is `ERR BAD_PARAM`, checked before the state.

```
> sync period
< OK period_tick=150000
> sync period 15000
< OK period_tick=15000
> sync period 999
< ERR BAD_PARAM
```

A slave whose expected period does not match the pulses stays in `acquiring`
without an error: compare `seen_tick` (the interval that arrives) with
`period_tick` (the interval that is expected) in `sync status`. The firmware
does not reject or warn about an expected period that is an integer fraction
of the master's; making both periods equal is the user's responsibility.

#### `sync status`

Valid in every state; never an error.

```
> sync status
< OK state=locked gen=1 freq_ppm=+0.0000 residual_tick=+0 holdover_ms=0 period_tick=150000 seen_tick=150000 start=idle
```

Response fields:
- `state=<unsynced|acquiring|locked|holdover>`
- `gen=<n>` -- generation of the estimate: it counts the starts of an estimate
  (`sync arm`, `sync start`, and a restart of the master's marker series seen
  by a slave) and is kept by `sync disarm`. A host compares it to learn that
  the time base restarted
- `freq_ppm=<+-d.dddd>` -- global time advance over local time advance, minus
  one, in ppm: a device whose clock runs 100 ppm fast reads about -100
- `residual_tick=<+-n>` -- the prediction error of the latest pulse, in ticks
- `holdover_ms=<n>` -- time since the last adopted pulse while `holdover`, else 0
- `period_tick=<n>` -- the pulse period this device expects
- `seen_tick=<n>` -- the interval of the latest two valid pulses (0 until two
  arrived)
- `start=<idle|scheduled|armed|started|dropped>` -- what became of the latest
  `sync start_at` (below)
- `start_reason=<not_locked|past|too_far|pattern_refused|engine_refused|lock_lost|early_fire>`
  -- only with `start=dropped`

The estimate locks after at least 32 pulses that fit the grid (33 ms at the
default period) and goes to `holdover` when 4 periods pass without a pulse.
The held estimate is guaranteed for about 222 ms after the last pulse; then
the device is `unsynced` again and its events are local time (`k=0`).

```
> sync master 150000
< OK
> sync start
< OK
> sync status
< OK state=acquiring gen=1 freq_ppm=+0.0000 residual_tick=+0 holdover_ms=0 period_tick=150000 seen_tick=0 start=idle
```

(After about 33 ms of pulses the same command answers `state=locked`.)

#### `sync start_at <time> [once [<repeat>]|loop <repeat>]`

Start the loaded pattern at a global time (`feat` bit 8). `<time>` is a u64
in `tick_hz` ticks of the global time; the optional mode is the same as
`pattern run` (`once` is the default).

```
> sync start_at 9000000
< OK
> sync status
< OK state=locked gen=1 freq_ppm=+0.0000 residual_tick=+0 holdover_ms=0 period_tick=150000 seen_tick=150000 start=scheduled
```

The command answers `OK` when it accepts the start. What becomes of it
afterwards is read in `sync status`: `scheduled`, then `armed` (the start is
loaded into the hardware and waits for the pulse that carries the time), then
`started`; or `dropped` with a `start_reason`. A cancelled start is `idle`
again. While a start waits, `pattern status` is `loaded`, and `pattern run`,
`pattern add`, `write` and `map commit` answer `ERR BUSY`; `pattern stop`
cancels the start; a second `sync start_at` replaces it; `sync disarm`, the
failsafe and a loss of the lock cancel it.

Errors, in the order checked: `ERR BAD_PARAM` (malformed arguments: no time,
a mode other than `once` or `loop`, a repeat above 65535), `ERR SYNC_STATE`
(not `locked`; `holdover` is refused too), `ERR SYNC_START_PAST` (the time, or
the pulse that carries it, is in the past or less than 1 ms ahead) or
`ERR BAD_PARAM` (a time too far away for the hardware to count pulses to), then
the errors of `pattern run` (`ERR BAD_PARAM` when no pattern is loaded,
`ERR BUSY`, `ERR FAILSAFE`, `ERR EXCLUSIVE`).

```
> sync start_at 1
< ERR SYNC_START_PAST
```

`reset` drops the sync state.

### Safety

Tcapi-DIO is a general DIO device. For uses where an output must not misbehave
(for example switching relays) it has these safety functions. All of them are
**volatile**: they return to their defaults at every restart (section 10,
"Persistence").

**The safe state** is every output pin at its initial value `def` of the
current map (a logical level, converted with `opol`; input pins are not
changed). It is the same definition as the state the device starts in after a
restart, and it is what a watchdog trip, a USB loss (with `usbsafe`) and
`outputs reset` produce. There is no separate "off polarity": a pin that must be
OFF in the safe state has its `def` on the OFF side. A pin whose `def` is ON
is ON in the safe state.

The same trips also put every function instance (clock output, PWM, servo,
shift-register output) in its own safety state, which is `stop_low` for every
kind today (output stopped and low; a shift register's output-enable signal is
disabled). The pins an instance owns are not part of
the `def` rule: `outputs reset` leaves them where the instance has them, and
`write` to such a pin is `ERR OWNED_BY_FN`.

The transcripts of this section are in `protocol/golden/safety.txt`.

#### `wdog <ms>`

Enable or disable the watchdog. `0` disables it, `100`..`10000` enables it.
**The watchdog is disabled by default**; it runs only after the host enables it.
CDC only.

```
> wdog 99
< ERR BAD_PARAM
> wdog 500
< OK
> wdog 0
< OK
```

Errors: `ERR BAD_PARAM` (out of range, not a number, missing or extra
argument; the previous setting is kept).

The timer is restarted by **every command that is answered `OK`** on CDC, at the
instant the `OK` is returned. These do not restart it: `ERR` responses, unknown
commands and malformed lines (`ERR UNKNOWN_CMD`, `ERR LINE_TOO_LONG`), binary frames
with a wrong CRC, an `OK` on HID, and DTR or USB state changes. When
`now - last_ok >= timeout` the watchdog **trips** (a deadline hit exactly trips;
1 microsecond earlier does not), before any command that arrives later is
processed. A trip puts the outputs in the safe state, sets the failsafe latch
(below) and sends `! FAILSAFE cause=wdog`. A running pattern is stopped (no
`! PATTERN_DONE`, the steps stay loaded). The firmware aims to finish the trip
within 50 ms of the deadline; this is measured on hardware, not by the
transcripts.

The application that enables the watchdog is responsible for the heartbeat:
send `ping` periodically (a period of timeout/4 or less, from a dedicated
thread). Choose a timeout larger than the longest
time the device needs to answer: `map save` and `devnum` write flash and take
longer than other commands. The lower bound, and why no number is given yet, is
under "Persistent and volatile settings" below.

A command-line tool that connects, runs one command and exits has no heartbeat:
the device trips `timeout` after the tool exits.

#### `safety`

Read the safety state. HID: allowed.

```
> safety
< OK wdog_ms=0 remaining_ms=0 failsafe=0 cause=none usbsafe=0 excl=0
> wdog 500
< OK
> safety
< OK wdog_ms=500 remaining_ms=500 failsafe=0 cause=none usbsafe=0 excl=0
```

Response fields:
- `wdog_ms=<n>` -- configured timeout, `0` = disabled
- `remaining_ms=<n>` -- time left, rounded up to whole milliseconds, read
  before this command restarts the timer; `0` when disabled or latched
- `failsafe=<0|1>` -- the failsafe latch
- `cause=<none|wdog|usb>` -- the cause of the latch; the first cause is kept
- `usbsafe=<0|1>` -- the `usbsafe` setting
- `excl=<n>` -- number of exclusive groups

#### Failsafe latch and `failsafe clear`

A trip sets the **latch** (`failsafe=1`). It stays set until `failsafe clear`;
the device never clears it by itself. The watchdog setting is kept.

While the latch is set the device answers `ERR FAILSAFE` to: a `write` that puts
any target pin at a value other than its `def`, `pattern run`, `map commit` and
`map default`. It accepts everything else, in particular a `write` that only
writes `def` values, `outputs reset`, `pattern add`, `state`, `safety`, `ping`
and `failsafe clear`.

```
> wdog 100
< OK
(100 ms without an OK)
< ! FAILSAFE cause=wdog
> write 0x1 0x1
< ERR FAILSAFE
> write 0x0 0x1
< OK
> failsafe clear
< OK
```

`failsafe clear` (CDC only) releases the latch (`failsafe=0`, `cause=none`)
and restarts the watchdog timer; the outputs stay where they are. It is `OK`
also when no latch is set. If the host sends no heartbeat afterwards, the device
trips again.

#### `! FAILSAFE`

```
< ! FAILSAFE cause=wdog
```

Sent once when the latch is set (not repeated while it is set). It is sent only
while DTR is asserted and the USB link is configured, like every event, so it may
be missed: `safety` is the source of truth. A trip caused by losing the USB link
(`cause=usb`) cannot be sent, because the link is gone.

#### `outputs reset`

Put every output pin at its initial value `def` (the safe state). Stops a
running pattern (the steps stay loaded, no `! PATTERN_DONE`). Input pins are
not changed and the latch is not changed. **It always succeeds**: it is never
refused with `BUSY`, `NO_RESOURCE` (no outputs configured: `OK`, nothing to do),
`FAILSAFE` or `EXCLUSIVE`. Allowed on HID.

```
> outputs reset
< OK
```

(An earlier draft called this `alloff`; that command does not exist.)

#### `excl set <mask>...` / `excl clear` / `excl get`

Exclusive groups: of the pins of a group, at most one may be ON.

```
> excl set 0xc
< OK
> excl get
< OK count=1
<   mask=0x0000000c
> write 0x4 0x4
< OK
> write 0x8 0x8
< ERR EXCLUSIVE group=0 mask=0x0000000c
> write 0x8 0xc
< OK
```

`excl set` takes 1 to 16 masks and replaces all groups at once (atomically). Each
mask is a subset of the output pins with at least 2 bits; groups may overlap.
`excl clear` removes all groups. `excl set` and `excl clear` are CDC only. `excl
get` answers in the counted form, groups in the order they were set.

Errors:
- `ERR BAD_PARAM` -- no mask, more than 16, a mask with fewer than 2 bits or with
  a pin that is not an output, not a number; the previous groups are kept
- `ERR BUSY` -- a pattern is running (`excl set` and `excl clear`)
- `ERR EXCLUSIVE group=<i> mask=0x%08x` -- the group would be violated by the
  current output state, by a step already loaded with `pattern add`, or by the
  `def` of the current map. Nothing is set. `<i>` is the 0-based index of the
  first violating group

An instruction that changes the outputs is checked **against the state after it**:
if two or more pins of a group would be ON, the whole instruction is refused,
with `ERR EXCLUSIVE group=<i> mask=0x%08x` (the first violating group), and
nothing changes. Switching one pin OFF and another ON in a single `write` is
therefore allowed. This applies to `write`, to every step of `pattern add` (one
violating step adds none), and to `map commit` (its `def`). A map whose `def`
would put two pins of a group ON is refused at definition time, because the safe
state and `outputs reset` are applied without a check.

`map default` is `ERR BAD_MAP` while groups exist (the default map has no output
pins); `map commit` is `ERR BAD_MAP excl` if a group has a pin that is not an
output in the new map. A pin of a group cannot be given to a function instance
either. Send `excl clear` first.

#### `usbsafe on|off`

Off by default. With `usbsafe on`, when the USB device leaves the configured
state after having been configured once (bus suspend, bus reset, disconnect),
the device trips with `cause=usb`: outputs to the safe state, latch set. The
latch stays set after the host re-enumerates the device; check `safety`, then
`failsafe clear`. Nothing trips during the first enumeration after power-up.
CDC only. Errors: `ERR BAD_PARAM`.

```
> usbsafe on
< OK
```

`usbsafe` is meaningful only if the board is powered from a second source
(VSYS): a bus-powered board stops when the cable is pulled. A host operating
system that suspends an idle device (Linux `power/control=auto`, Windows
selective suspend) can trigger it; keep the port powered.

#### `rstinfo`

The cause and time of the last restart. HID: allowed.

```
> rstinfo
< OK cause=por uptime_ms=0 boot=0x00000001
```

Response fields:
- `cause=<por|wdt|soft|bor|other>` -- power-on, hardware watchdog, software reset
  (including the `reset` command), brown-out, other
- `uptime_ms=<n>` -- milliseconds since the restart (64-bit)
- `boot=0x%08x` -- a value that is different at every restart (the value has no
  other meaning; the transcripts use a counter starting at 1). A host that sees
  a different `boot` knows the device restarted and re-applies its safety
  settings.

#### `pads`

The recorded outputs and the level read back from the pads of the output pins,
both as logical values. HID: allowed.

```
> pads
< OK out=0x00000005 pad=0x00000005
```

`out` is the logical output latch (as in `state`). `pad` is the pad level of each
output pin converted to a logical level with `opol`; input pins read 0. A
difference means something outside the device drives the pin.

#### Persistent and volatile settings

One table for what survives a restart, what writes flash, and what the device
sends on its own. "Unsolicited line" means a `! ...` event (section 7) that the
device sends without a request. Nothing else is ever sent unasked.

| Setting | Set by | Stored in flash | After every restart | Unsolicited line |
|---|---|---|---|---|
| Pin map (digital I/O `dir` `pu` `pd` `def` `opol` `ipol` `edge`, and the function instances) | `map stage` + `map commit` change RAM only; **`map save` writes flash**; `map default` resets RAM only | Only what `map save` stored | The saved map, or the default map (all inputs, pull-down, no function instance) if none or if it is invalid | None |
| Device number | **`devnum <n>` writes flash at once** | Yes | The saved number, or 255 (unassigned) | None |
| Output levels (`write`, pattern, `outputs reset`) | `write`, `pattern ...` | No | Every output pin at its `def` of the saved map | `! PATTERN_DONE` or `! PATTERN_TIMEOUT` when a pattern run ends (always, `subscribe` is not needed) |
| `subscribe` | `subscribe on\|off` | No | Off | `! TS` blocks while on, for input pins in `edge` only; nothing for output pins (section 7) |
| Pattern | `pattern add\|run\|stop\|reset` | No | Idle, no steps | See output levels |
| Timestamp | `ts arm\|disarm` | No | Disarmed, ring empty | None (read with `ts get`) |
| Multi-device sync | `sync ...` | No | Unsynced | None |
| Function instances (PWM, servo, clock, shift register, buses) | `map commit`, then their own commands | The map part only (`map save`) | Configured and stopped, except an instance that the saved map marks `autostart` | `! SERVO_DONE`, `! CLK_DONE`, `! SHIFT_CHANGE`, `! SEQ_DONE`, `! BURST_DONE`, `! UART_RX`, `! UART_TX_DONE`, `! BD` (section 7) |
| Watchdog | `wdog <ms>` | No | Disabled | `! FAILSAFE cause=wdog` when it trips |
| Failsafe latch and `cause` | A trip; `failsafe clear` | No | Released | `! FAILSAFE` once per trip |
| Exclusive groups | `excl set\|clear` | No | None | None (`ERR EXCLUSIVE` answers the offending command) |
| `usbsafe` | `usbsafe on\|off` | No | Off | `cause=usb` is latched when the link is lost, so the event cannot be delivered; read `safety` after reconnecting |

**Commands that write flash.** Exactly two: `map save` and `devnum <n>`. Every other
command, including `map commit`, `map default`, `write`, `reset`, `bootsel` and the
safety commands, leaves flash alone. Each write erases and programs one flash sector
while the device processes no commands, and flash endurance is finite: do not call
them periodically. **Bench measurement (2026-11-07, one device, 100 writes each): `map save` 34.5-37.8 ms, `devnum` 34.2-39.0 ms, median 35.5 ms.** That is the time the device is busy; it is a typical value, not a guaranteed maximum (erase time varies with the flash part, temperature and wear).

**What a restart does not carry over.** After power-on, `reset`, a hardware
watchdog reset or a panic the device is in the state the saved map defines for each
pin (section 10, "Initial state after a restart"). The failsafe latch, exclusive
groups, watchdog, `usbsafe`, pattern, timestamp and `subscribe` are not carried over.
A pin that must be OFF after a restart (and in the safe state: a trip, USB loss with
`usbsafe`, `outputs reset`) has its `def` on the OFF side. These states use the same
value `def`: there is no separate "off polarity" setting.

**A session that only drives outputs sees no unsolicited line.** With no
subscription, pattern or failsafe trip nothing is sent, also across DTR changes and
`outputs reset` (golden case `events_output_only_session_is_silent` in
`protocol/golden/events.txt`).

**Choosing the watchdog timeout.** The timer restarts when a command is answered
`OK`. A flash-writing command (`map save`, `devnum`) is answered only after the
write, so the time between two `OK`s can be as long as the heartbeat period plus the
write. The lower bound for `wdog` is therefore

    timeout > (longest flash write) + (heartbeat period)

with the protocol minimum of 100 ms. With the SDK heartbeat (period `timeout / 4`, at most 1 s) and the measured
39 ms, the longest gap between two `OK` answers around a write is about `timeout / 4 + 39 ms`, which is
below the timeout for every allowed value (100 ms: about 64 ms). Because 39 ms is a bench value and not a
guaranteed maximum, the safe procedure stays the same: do not send `map save` or `devnum` while the watchdog is
enabled; send `wdog 0`, save, then enable the watchdog again.

After a restart the host re-applies, in this order: `excl set`, `usbsafe`,
`wdog` (the watchdog last; never send `excl clear` first because `excl set`
replaces atomically).

#### Transports

`wdog`, `excl set`, `excl clear`, `usbsafe` and `failsafe clear` can weaken the
safety and are **CDC only** (a HID request is refused with
`TRANSPORT_NOT_SUPPORTED`). `safety`, `outputs reset`, `excl get`, `rstinfo` and
`pads` also work over HID. Only an `OK` on CDC restarts the watchdog timer. A text
host never sees `TRANSPORT_NOT_SUPPORTED`.

#### Order of the checks

When several errors apply, the first of this list is reported: (1) parsing
(`BAD_PARAM`, `UNKNOWN_CMD`, `LINE_TOO_LONG`); (2) command arguments and map
validation (`BAD_PARAM`, `BAD_MAP`); (3) state (`NO_RESOURCE`, `BUSY`, `NOT_RUNNING`);
(4) `FAILSAFE`; (5) `EXCLUSIVE`. `outputs reset` is checked only against (1).

### `help`

Counted multi-line response, one line per command family. Text mode only.
The answer lists the commands of the digital I/O, map, timestamp, sync and
safety families; it does not list every function-instance and bus command of
section 5, which are all valid commands.

```
> help
< OK count=25
<   version                                  Get firmware version
<   caps                                     Get device capabilities
<   info                                     Get device UID and number
<   devnum <n>                               Set device number (0-254, 255=clear)
<   ping <u32>                               Echo a number
<   map get|save|default|stage|check|commit|usage  Pin map operations
<   read                                     Read all inputs
<   write <val> <mask>                       Set outputs
<   state                                    Get inputs and outputs
<   pattern add|run|stop|reset|status        Output pattern operations
<   ts arm|disarm|get|status                 Timestamp operations
<   subscribe on|off                         Input change events
<   sync arm|master|start|stop|disarm        Multi-device time sync
<   sync status|period|start_at <time> ...   Sync state and period; start the pattern at a global time
<   wdog <ms>                                Set the watchdog timeout (0=off, 100-10000)
<   safety                                   Get the safety state
<   failsafe clear                           Release the failsafe latch
<   outputs reset                            Return all outputs to their defaults
<   excl set|clear|get                       Exclusive output groups
<   usbsafe on|off                           Failsafe when the USB link is lost
<   rstinfo                                  Get the reset cause and uptime
<   pads                                     Read the output pad levels
<   reset                                    Reboot the device
<   bootsel                                  Reboot into the USB bootloader
<   help                                     Show this help
```

## 5. Complete Command Summary

Digital I/O, map, pattern, timestamp, sync, safety and device commands. A
command in the second table is CDC only and acts on a function instance named
by `<id>`; `<id>` is the instance name in the map (`[fn.<id>]`).

| Command | Arguments | Success response |
|---|---|---|
| `version` | -- | `OK fw=<maj>.<min>.<patch> proto=2` |
| `caps` | -- | `OK dio=25 out=<n> in=<n> tick_hz=<n> pattern_tick_hz=<n> pattern=<max_steps> ring=<n> sync_period_min=<n> sync_period_max=<n> feat=0x%08x evbuf=<n> warp_max=<n>` |
| `caps fn [<from>]` | -- / kind number | `OK count=<rows> [next=<n>]` + rows (per kind: capabilities) |
| `map fn [<from>]` | -- / instance number | `OK count=<rows> [next=<n>]` + rows `fn=<id> kind=<kind> <signal>=GP<n>... running=<0\|1> [autostart=<0\|1>] [period_ns=<n>] [buf=<kb>]` |
| `info` | -- | `OK uid=<16 hex> devnum=<0-255>` |
| `devnum <n>` | 0-254, 255 = clear | `OK` |
| `ping <u32>` | u32 | `OK pong=<u32>` |
| `map get` | -- | `OK v=3 fn_count=<n> flags=0x%02x dir=0x%08x pu=0x%08x pd=0x%08x def=0x%08x opol=0x%08x ipol=0x%08x edge=0x%08x` |
| `map stage count=<N>` / `map stage row=<i> of=<N> data=<draft>` | draft rows of at most 256 bytes | `OK` |
| `map check` | -- | `OK count=0`, or `ERR BAD_MAP` / `ERR NO_RESOURCE` (counted) |
| `map commit [force]` | -- | `OK count=<N>` + N lines `  fn=<id> state=<added\|changed\|unchanged\|removed>` |
| `map save` / `map default` | -- | `OK` |
| `map usage` | -- | `OK count=<N>` + N lines `  kind=<kind> left=<n> buf_used=<n> buf_total=<n>` |
| `read` | -- | `OK in=0x%08x` |
| `write <val> <mask>` | u32 u32 | `OK` |
| `state` | -- | `OK in=0x%08x out=0x%08x` |
| `pattern add <step>...` | `<out_bits>:<hold_ticks>` | `OK total=<n>` |
| `pattern run once [<repeat>]` / `pattern run loop <repeat>` | u16 | `OK` |
| `pattern stop` / `pattern reset` | -- | `OK` |
| `pattern status` | -- | `OK state=<idle\|loaded\|running\|done> step=<n> loops=<n> total=<n>` |
| `ts arm <mask> <rising\|falling\|both>` | u32 | `OK` |
| `ts disarm` | -- | `OK` |
| `ts get <max>` | 1-63 | `OK count=<N> overflow=<0\|1>` + N lines `  in=0x%08x t=<u64> k=<0-2>` |
| `ts status` | -- | `OK armed=<0\|1> pending=<n> overflow=<0\|1> maxused=<n>` |
| `subscribe on\|off` | -- | `OK` (a `! TS` stream while on) |
| `xfer diag` | -- | `OK maxcycle_us=<n> maxused=<n> lost=<n> stalls=<n> blocks=<n>` |
| `sync arm` / `sync disarm` | -- | `OK` |
| `sync master [<period_tick>]` | u32, optional | `OK` |
| `sync start` / `sync stop` | -- | `OK` |
| `sync status` | -- | `OK state=<unsynced\|acquiring\|locked\|holdover> gen=<n> freq_ppm=<+-d.dddd> residual_tick=<+-n> holdover_ms=<n> period_tick=<n> seen_tick=<n> start=<idle\|scheduled\|armed\|started\|dropped> [start_reason=<..>]` |
| `sync period [<ticks>]` | none (read) / u32 (set, unsynced only) | `OK period_tick=<n>` |
| `sync start_at <time> [once [<repeat>]\|loop <repeat>]` | u64 global time, run mode | `OK` |
| `wdog <ms>` | 0 or 100-10000 (CDC only) | `OK` |
| `safety` | -- | `OK wdog_ms=<n> remaining_ms=<n> failsafe=<0\|1> cause=<none\|wdog\|usb> usbsafe=<0\|1> excl=<n>` |
| `failsafe clear` | -- (CDC only) | `OK` |
| `outputs reset` | -- | `OK` |
| `excl set <mask>...` / `excl clear` | 1-16 masks / -- (CDC only) | `OK` |
| `excl get` | -- | `OK count=<N>` + N lines `  mask=0x%08x` |
| `usbsafe on\|off` | -- (CDC only) | `OK` |
| `rstinfo` | -- | `OK cause=<por\|wdt\|soft\|bor\|other> uptime_ms=<u64> boot=0x%08x` |
| `pads` | -- | `OK out=0x%08x pad=0x%08x` |
| `reset` | -- | `OK`, then USB re-enumerates |
| `bootsel` | -- | `OK`, then USB re-enumerates as BOOTSEL |
| `help` | -- | `OK count=<N>` + N lines |

Function-instance and virtual-bus commands (all CDC only). The names of the
keys and their ranges are in `30-usb-protocol.md` sections 13 and 16 of the
`tcapi-dio` repository; the answers below are the success forms.

| Command | Success response |
|---|---|
| `bus xfer <id> [addr=<a>\|cs=<n>] [tx=<hex>] [rx=<n>] [unstick=1]` | the answer of the matching `i2c ...` / `spi xfer` command |
| `bus seq begin <id>` / `add <id> <ops>` / `run <id> [<ops>]` / `abort <id>` / `result <id> [offset=<n>] [len=<n>]` / `caps` | `run`: `OK ops=<n> est_us=<n> data=<n>`; `abort`: `OK step=<n>`; `result`: `OK state=.. step=<n> ops=<n> bytes=<n> [err=..] [cause=..] t0=<t> [t1=<t>] k=<kind> offset=<o> len=<l> [data=<hex>]`; ends with `! SEQ_DONE` |
| `bus burst rx <id> ... len=<n>` / `tx <id> ... len=<n>` / `data <id> <hex>` / `abort <id>` / `stat <id>` / `caps` | `rx`: `OK len=<n> buf=<n>`; `tx`: `OK len=<n> free=<n>`; `data`: `OK free=<n>` (`ERR BUSY free=<n>` when it does not fit); `abort`: `OK bytes=<n>`; `stat`: `OK state=.. dir=<rx\|tx> len=<n> bytes=<n> lost=<n> blocks=<n> stalls=<n> buffered=<n> [err=..] [cause=..]`; received data as `! BD`, end as `! BURST_DONE` |
| `spi caps` / `spi cfg <id> [key=value]...` / `spi xfer <id> [cs=<n>] [tx=<hex>] [rx=<n>]` | `OK freq_hz_min=.. freq_hz_max=.. ...` / `OK hz=<n> half_period_ns=<n> cs_setup_ns=<n> cs_hold_ns=<n>` / `OK len=<n>` [` data=<hex>`] |
| `i2c caps` / `i2c cfg <id> [key=value]...` | `OK freq_hz_min=.. ...` / `OK hz=<n> scl_low_ns=<n> scl_high_ns=<n> setup_ns=<n> hold_ns=<n> pullup=<on\|off> stretch_ms=<n>` |
| `i2c read <id> addr=<a> rx=<n> [unstick=1]` / `i2c write <id> addr=<a> tx=<hex> [unstick=1]` / `i2c write_read <id> addr=<a> tx=<hex> rx=<n> [unstick=1]` | `OK wrote=<n> len=<m> [data=<hex>]` (a NAK is `ERR NAK at=<addr\|addr_r\|data<i>>`) |
| `i2c scan <id> [unstick=1]` | `OK count=<n> [addrs=<hex>,<hex>...]` |
| `uart caps` / `uart cfg <id> [baud=<n>] [format=8n1]` / `uart send <id> tx=<hex>` / `uart rx <id> on\|off` | limits / the real baud rate and its error / `OK queued=<n>` / `OK`; received bytes as `! UART_RX`, end of a send as `! UART_TX_DONE` |
| `pwm set <id> [freq_hz=<n>] [duty_pct=<d>\|pulse_us=<d>]` / `pwm start <id>[,<id>...]` / `pwm stop <id>[,<id>...]` / `pwm state <id>` | `OK requested=<..> actual=<..> error=<..> steps=<n> step_ns=<n> freq_hz=<d>` / `OK` / `OK` / `OK running=<0\|1> actual=<d>` |
| `servo set <id> pulse_us=<d>\|angle_deg=<d>` / `servo move <id> (pulse_us=<d>\|angle_deg=<d>) (speed_us_per_s=<d>\|speed_deg_per_s=<d>)` / `servo release <id>` / `servo start\|stop <id>[,<id>...]` / `servo state <id>` | `OK requested=<..> actual=<..> error=<..>` / `OK`, later `! SERVO_DONE fn=<id>` / `OK` / `OK` / `OK running=<0\|1> actual=<us>` |
| `clk set <id> [freq_hz=<f>] [duty_pct=<d>] [mode=nearest\|fractional]` / `clk start <id>[,<id>...] [pulses=<n>] [phase_deg=<d>[,<d>...]]` / `clk stop <id>[,<id>...]` / `clk state <id>` | `OK requested=<..> actual=<..> error_ppm=<..> jitter_cycles=<n>` / `OK`, a counted run ends with `! CLK_DONE fn=<id>` / `OK` / `OK running=<0\|1> actual=<f>` |
| `shift cfg <id> [<key>=<value>...]` / `shift get <id>` / `shift set <id> [bits=<n>] value=0x<hex>` / `shift update <id> bit=<n> value=<0\|1>` / `shift start <id> [period_us=<n>] [notify_on_change=<bool>] [stable_reads=<n>]` / `shift stop <id>` / `shift read <id> [max=<n>]` | `OK bits=<n> ...` / `OK bits=<n> value=0x<hex> [source=shadow]` / `OK` / `OK` / `OK` / `OK` / `OK count=<n> overflow=<n> [fault=hw]` + lines `  bits=<n> value=0x<hex> t=<ticks> k=<n>` |

Only the forms in these tables exist. An unknown subcommand answers
`ERR UNKNOWN_CMD`, and a malformed argument list `ERR BAD_PARAM`. In
particular, patterns are transferred only with `pattern add`, and maps only
with `map stage` / `map check` / `map commit`; the old one-line map command
and the old `sync` verbs that returned a clock count are unknown commands:

```
> pattern foo
< ERR UNKNOWN_CMD
> sync fire
< ERR UNKNOWN_CMD
```

## 6. Error Codes

### Errors reachable over the text protocol

| Error name | Meaning |
|---|---|
| `BAD_PARAM` | Invalid, missing or extra argument, or a value out of range. May carry `fn=<id>` when the named target is not (or not the right kind of) function instance |
| `BAD_MAP` | A staged map fails to parse or validate (`ERR BAD_MAP <word>`, or the counted pin-conflict form; section 3 and `map commit`) |
| `BUSY` | Operation refused in the current state (pattern running, timestamp already armed or owned by `subscribe on`, a running function instance `ERR BUSY fn=<id>`, a full burst buffer `ERR BUSY free=<n>`) |
| `FLASH` | Flash write failed |
| `TOO_LONG` | Payload exceeds its maximum (pattern buffer full) |
| `NOT_ARMED` | `ts get` while the recorder is not armed |
| `SYNC_STATE` | Sync command invalid in the current sync state |
| `SYNC_START_PAST` | `sync start_at`: the start time (or the pulse that carries it) has passed or is closer than 1 ms |
| `NO_RESOURCE` | The pin group the command needs is not configured (no outputs / no inputs), or a map needs more resources than the device has (counted form with `fn=` `resource=` `need=` `have=` `reason=`) |
| `NOT_RUNNING` | `pattern stop` while no pattern is running, or a command that needs a running function instance |
| `FAILSAFE` | The failsafe latch is set and the command would move an output away from its `def` (`write`, `pattern run`, `map commit`, `map default`), or touches a function instance |
| `EXCLUSIVE` | An exclusive group would be violated. Written `ERR EXCLUSIVE group=<i> mask=0x%08x`: the first violating group (0-based) and its mask |
| `OWNED_BY_FN` | The pin belongs to a function instance: `ERR OWNED_BY_FN owner=fn.<id>` |
| `OUT_OF_RANGE` | A value is outside what the function can do (for example a UART baud rate or format) |
| `NAK` | An I2C target did not acknowledge: `ERR NAK at=<addr\|addr_r\|data<i>>` |
| `TIMEOUT` | A bus step timed out (for example clock stretching beyond its limit) |
| `ARB_LOST` | I2C arbitration was lost |
| `BUS_STUCK` | A bus line is held low: `ERR BUS_STUCK lines=<sda\|scl\|sda_scl>` |
| `INTERNAL` | The device could not encode its answer (text layer only) |
| `UNKNOWN_CMD` | Unrecognised command or subcommand (this includes every removed command) |
| `LINE_TOO_LONG` | Line longer than 256 bytes |

### Errors that exist only on other transports

| Error name | Code | Where |
|---|---|---|
| `BAD_CMD` | 0x01 | binary frames: unknown command ID |
| `TRANSPORT_NOT_SUPPORTED` | 0x0B | HID: command not available on that transport |

A text host never sees these two. Status code 0x09 is reserved (no error is
defined for it). Binary status codes of the text errors: `BAD_PARAM` 0x02,
`BAD_MAP` 0x03, `BUSY` 0x04, `FLASH` 0x05, `TOO_LONG` 0x06, `NOT_ARMED` 0x07,
`SYNC_STATE` 0x08, `NO_RESOURCE` 0x0A, `NOT_RUNNING` 0x0C, `FAILSAFE` 0x0D,
`EXCLUSIVE` 0x0E (a status with a response payload: `group:u8, mask:u32`),
`SYNC_START_PAST` 0x0F, `NAK` 0x20, `TIMEOUT` 0x21, `BUS_STUCK` 0x22,
`ARB_LOST` 0x23, `OUT_OF_RANGE` 0x2A.

An unrecognised `ERR <NAME>` is itself an error for the host (nothing is
mapped silently to a default).

An error never leaves the device unusable; the next request is answered
normally:

```
> nonsense
< ERR UNKNOWN_CMD
> ping 1
< OK pong=1
```

## 7. Push Events

Push events are asynchronous lines prefixed with `! `. There are exactly
twelve kinds; a line of any other kind is an error for the host.

| Event | Line | Sent when |
|---|---|---|
| `TS` | `! TS <base64>` | `subscribe on` is active: one block of input events or of shift-register samples |
| `BD` | `! BD <base64>` | a `bus burst rx` transfer delivers a numbered data block |
| `BURST_DONE` | `! BURST_DONE fn=<id> state=<done\|error\|aborted> dir=<rx\|tx> bytes=<n> lost=<n> blocks=<n> stalls=<n>` | a `bus burst` transfer ends |
| `PATTERN_DONE` | `! PATTERN_DONE loops=<n>` | a pattern run completes |
| `PATTERN_TIMEOUT` | `! PATTERN_TIMEOUT loops=<n>` | the safety budget aborts a pattern run |
| `FAILSAFE` | `! FAILSAFE cause=<wdog\|usb>` | the failsafe latch is set |
| `SEQ_DONE` | `! SEQ_DONE fn=<id> state=<done\|error\|aborted>` | an on-board `bus seq` sequence ends |
| `SERVO_DONE` | `! SERVO_DONE fn=<id>` | a speed-limited `servo move` reaches its target |
| `CLK_DONE` | `! CLK_DONE fn=<id>` | a counted clock output (`clk start ... pulses=<n>`) sent its last pulse |
| `SHIFT_CHANGE` | `! SHIFT_CHANGE fn=<id> value=0x<hex> changed=0x<hex> t=<ticks>` | a periodic shift-register input (`notify_on_change=true`) changed |
| `UART_RX` | `! UART_RX fn=<id> len=<n> [data=<hex>] lost=<n> framing=<n> [err=FRAMING]` | a UART with `uart rx <id> on` received bytes, lost bytes or saw a framing error (`len=0` has no `data=`) |
| `UART_TX_DONE` | `! UART_TX_DONE fn=<id>` | the last stop bit of a `uart send` is out |

The line of an input change is `! TS`, never one line per change; see
section 8 for the block. The old one-line-per-change input event, the old
timestamp push and the old sync transition and completion notes do not
exist.

### `! TS`

```
< ! TS EAAAAQAAAAAA7gUB
```

One line carries one block (standard base64 with padding, at most 384 bytes
of block, so at most 519 bytes per line; a host line buffer must hold that).
A block of version 1 carries input events, a block of version 2 carries
samples of a `shift_in_per` instance (`shift start`). The structure of both is
in `30-usb-protocol.md` sections 14.2 and 14.12 of the `tcapi-dio` repository;
section 8 summarises version 1.

The device sends a block when 128 events wait or 2000 us after the last send
(the start of the subscription counts as a send), whichever is first. With no
event and no loss to report it sends nothing.

### `! PATTERN_DONE`

Sent once when a pattern run completes normally. Not sent after `pattern stop`
or `pattern reset`. Sent whether or not `subscribe` is on.

```
< ! PATTERN_DONE loops=1
```

`loops=<n>` -- passes completed.

### `! PATTERN_TIMEOUT`

Sent instead of `PATTERN_DONE` when the safety budget aborts a run (for
example a stalled PIO). The pattern engine goes to `done`, and the output
latch keeps the last step's logical value.

```
< ! PATTERN_TIMEOUT loops=0
```

`loops=<n>` -- passes completed before the timeout.

### `! FAILSAFE`

Sent once when the failsafe latch is set (section 4, "Safety").

```
< ! FAILSAFE cause=wdog
```

`cause=<wdog|usb>` -- the reason of the trip. Not repeated while the latch is
set; sent again after `failsafe clear` and a new trip. Like every event it is
dropped when it cannot be delivered, so `safety` is the source of truth.

### Function and bus events

`SEQ_DONE`, `BURST_DONE`, `BD`, `SERVO_DONE`, `CLK_DONE`, `SHIFT_CHANGE`,
`UART_RX` and `UART_TX_DONE` name the function instance in `fn=<id>` and are
described with their commands in `30-usb-protocol.md` sections 13 and 16 of
the `tcapi-dio` repository. A safety trip stops the instances without sending
`SERVO_DONE`, `CLK_DONE` or the other completion events.

### Event delivery

- Events are never inserted into a response, including a counted response.
- Events are encoded in the form of the most recently completed CDC input;
  after boot or reset that form is text. A `! TS` line is always text.
- While DTR is deasserted the device drops events immediately, except the
  `! TS` stream, which waits (the events collect in the device buffer and the
  overflow is counted as lost). When DTR falls, `subscribe` is turned off and
  the device returns to text mode.
- Hosts discard an unrecognised event with an error log entry and do not put
  it in the response queue.

## 8. Timestamp Format

The device sends a **64-bit time in device ticks** and the kind of that time.
The host converts to nanoseconds and does no other correction: there is no
count/phase pair to join, no wrap to extend, and no straddle to repair.

### Time of an event

`ts get` rows and the events of a `! TS` block carry:

| Field | Type | Description |
|---|---|---|
| `in` | u32 (hex) | logical levels of the armed pins; other bits 0 |
| `t` | u64 | the time of the edge in ticks; 1 tick is `1 / caps.tick_hz` seconds |
| `k` | 0, 1 or 2 | the kind of `t`: 0 local, 1 global, 2 holdover |

- `k=0` (local): the device is not synchronised (or has never been); `t` is its
  free-running 64-bit tick counter.
- `k=1` (global): the sync estimate is locked; `t` is already converted to the
  master's time base by the device, so the times of several devices compare
  directly.
- `k=2` (holdover): the pulses stopped and the device extends the last
  estimate. The kind is that of the moment the event is **read**: an event
  recorded while locked reads `k=2` when the host reads it in holdover.

An event read after the estimate expired is local again (`k=0`).

### Nanosecond Calculation

```
timestamp_ns = t / tick_hz * 1e9
```

`tick_hz` comes from `caps` (150000000 by default). It is never a constant in
host code: another build may report another value. With the default, 150000
ticks are 1 ms:

```
> ts arm 0x1 rising
< OK
> ts get 10
< OK count=1 overflow=0
<   in=0x00000001 t=150000 k=0
```

The SDKs return the tick count and leave the conversion to the caller. Use
integer arithmetic wide enough for `t * 1_000_000_000` (a 64-bit tick count
times 1e9 can overflow 64 bits).

### Event block (`! TS`, version 1)

A block carries one or more events relative to a reference. The reference
makes every block decodable by itself, so a host that starts mid-stream
recovers full times and pin states from the next block:

| Field | Meaning |
|---|---|
| `head` | block version (1) and flags: `STALL` (events were lost and the number is unknown) and `END` (the last block before `subscribe off`) |
| `seq` | block number (u16, counted from 0 at each `subscribe on`, wraps at 65536) |
| `count` | number of events in the block |
| `lost` | number of events dropped before the first event of the block |
| `time0`, `time_kind0`, `pins0` | reference time, its kind, and the pin snapshot at that time |
| events | per event: the tick difference to the previous event, and either one pin change (pin number and new level) or a complete pin snapshot |

Times are rebuilt by adding the differences to `time0`. Integers use LEB128
(7 bits per byte, low bytes first). Loss is detected in two ways and reported
to the application, never repaired: a gap in `seq` and a block that cannot be
decoded (invalid base64, a `count` that does not fit the length); `lost` and
`STALL` report what the device dropped. After a loss the stream continues
with correct times (the next reference is valid). The example block above
(`EAAAAQAAAAAA7gUB`) is one event, a change of pin 0 to high, 750 ticks (5 us)
after the reference time 0.

### Precision

The design goal for the same physical edge seen by two synchronised devices is
10 ticks or less (about 67 ns at 150 MHz), 5 ticks or less for 95 % of the
events (`30-usb-protocol.md` section 10.1). It is a goal of the firmware
specification; the host adds nothing to it and the SDK does not measure it.

## 9. Device Discovery

### Enumeration Procedure

1. List all serial ports on the system.
2. Filter by USB properties:
   - VID = `0x2E8A`
   - PID = `0x1175`
   - Product string, when the OS provides one, starts with `"Tcapi"`
3. For each matching port: open it, assert DTR, send `version` and require
   `proto=2`; a device reporting anything else is reported as unsupported,
   not listed as usable.
4. Send `info` and parse `uid` and `devnum`.

### Device Selection

When multiple devices are connected, the host selects one by:

| Selector | Method |
|---|---|
| Port path | Open the specified OS serial port directly |
| UID | Match against the USB serial number descriptor (no command needed) |
| Device number | Send `info` to all devices and match `devnum` |
| (none) | If exactly one device is found, use it. If multiple, report an error |

### Device Number Conflicts

Device numbers are user-assigned and can conflict. The host should:

1. Detect duplicates during enumeration.
2. Warn the user about conflicts.
3. Fall back to UID or port path for unambiguous selection.

## 10. Pin Map and Channel Convention

### Channels and pins

Every mask on the wire (the eight values of `map get`, `read`/`state`/`write`,
pattern `out_bits`, `ts arm` masks, event and timestamp `in=` values) uses
**physical GP bit positions**. Logical channels ch0-ch24 are a host display concept.

| Channel | GP pin | Bit |
|---|---|---|
| ch0-ch22 | GP0-GP22 | bit0-bit22 |
| ch23 | GP26 | bit26 |
| ch24 | GP27 | bit27 |
| (not DIO) | GP23, GP24, GP25, GP28 | bit23-25, bit28: always 0 in every mask |

`VALID_DIO_MASK = 0x0c7fffff`. A mask that sets a bit outside it is rejected
by the host before sending, and by the device (`ERR BAD_PARAM` for command
masks, `ERR BAD_MAP pin` for a staged map item on a pin that is not a DIO pin).

Every SDK exposes the same helpers, and the CLI, GUI and VS Code extension use
only these (never their own bit arithmetic):

- `ch_to_gp(ch)` -- channel 0-24 to GP number
- `gp_to_ch(gp)` -- GP number to channel
- `VALID_DIO_MASK`
- `pin_label(gp)` -- display label such as `GP26 (ch23)`

### Map semantics

| Field | Meaning |
|---|---|
| `dir` | 1 = output, 0 = input |
| `pu` / `pd` | pull-up / pull-down on an input pin (never both) |
| `def` | initial logical output level. It is also the **safe state** of the pin (section 4, "Safety") |
| `opol` | output polarity: the pin is driven with `logical ^ opol` |
| `ipol` | input polarity: the host sees `physical ^ ipol` |
| `edge` | inputs whose changes are captured by `subscribe on` (`! TS`, section 7) |
| `flags` | reserved, must be 0 |

**Default map** (power-up when no map is saved, and after `map default`): every
DIO pin is an input with pull-down and edge enabled, no polarity inversion:

```
> map default
< OK
> map get
< OK v=3 fn_count=0 flags=0x00 dir=0x00000000 pu=0x00000000 pd=0x0c7fffff def=0x00000000 opol=0x00000000 ipol=0x00000000 edge=0x0c7fffff
```

### Initial state after a restart

After every restart (power-on, `reset`, hardware watchdog, panic) the device
starts in the state the saved map defines for **each pin separately**, or the
default map if none is saved: an output pin is at its logical level `def`
(converted to the electrical level with `opol`), an input pin has the pull-up,
pull-down or no pull (high impedance) that `pu` / `pd` define. The failsafe
latch, exclusive groups, watchdog, `usbsafe`, pattern, timestamp and `subscribe`
are not carried over. Before the firmware starts (boot ROM, BOOTSEL) the pins
have the chip's own default state, which the firmware cannot control.

**Declaring the initial state of each pin.** There is no separate setting: the
initial state is the saved map. Stage and commit it, check it with `map get`,
and store it with `map save`. Example: GP0 is an active-high relay, GP1 is an
active-low relay, GP2 is an input with pull-up, GP3 is an input without pull,
all other inputs have the default pull-down:

```
> map stage count=1
< OK
> map stage row=0 of=1 data=version=3;[pins];GP0=dir=out,def=false,invert=false;GP1=dir=out,def=false,invert=true;GP2=dir=in,pull=up;GP3=dir=in,pull=none
< OK
> map commit
< OK count=0
> map get
< OK v=3 fn_count=0 flags=0x00 dir=0x00000003 pu=0x00000004 pd=0x0c7ffff0 def=0x00000000 opol=0x00000002 ipol=0x00000000 edge=0x0c7ffffc
> map save
< OK
```

After every restart the pins are: GP0 low (relay OFF), GP1 high (relay OFF:
logical 0 with `opol=1` is the high level), GP2 pulled up, GP3 floating, the
other inputs pulled down. A map that was committed but not followed by
`map save` is lost at the next restart, and the device returns to the default
map (all pins inputs with pull-down, no function instance). A saved map that
fails validation (for example a damaged flash block) is ignored in the same
way: the device starts with the default map and drives no output.

The same map as `map.toml` (see [`config-files.md`](config-files.md)):

```toml
version = 3

[pins]
GP0 = { dir = "out", default = 0 }
GP1 = { dir = "out", default = 0, invert = true }
GP2 = { dir = "in", pull = "up" }
GP3 = { dir = "in", pull = "none" }
```

**Keep `def` on the OFF side.** `def` is always the logical level (ON = 1); the
conversion to the electrical level is done by `opol`. A pin whose `def` is 1
starts ON after every restart, whatever its `opol`. To keep a relay from
switching on at a restart, leave its `def` at 0 and set `opol` (`invert = true`)
for an active-low board. `def` is also the pin's safe state (section 4), so
the same value is applied on a failsafe trip.

| Stage | Pin state |
|---|---|
| Power-on, boot ROM, BOOTSEL | The chip's default. The firmware is not running and cannot control the pins. **Not yet measured**; if the board needs a defined level here, add an external pull resistor. |
| Firmware start, until the pin state is applied (clock, pad setup, PIO setup) | Output drivers are not enabled; pulls are the chip's default. **Not yet measured.** |
| Initial state applied | Per pin as declared in the saved map (default map if none). The output value is written before the output driver is enabled, so no glitch of an old value appears at the moment the driver turns on. |
| USB enumeration and later | The state above is kept; USB start-up does not change any pin. |
| Panic / HardFault | Pins are released to inputs (high impedance) and the chip resets; afterwards the row "Initial state applied" holds. |

### Persistence

`map save` stores the device number and the map (the digital I/O part and
every function instance) in one variable-length flash block that starts with
the ASCII magic `TCM3` and ends with a CRC-16. At start-up the device checks
the magic and the CRC and validates the map again before it applies it. A block
with another magic (the older fixed-size block is one), a wrong CRC or an
invalid map part is ignored: the device starts with the default map and device
number 255. A block that is valid but holds a map that the device's resources
no longer fit starts the default map (no function instance) and keeps the
device number.

### TOML Format

Host-side tools read `map.toml` (schema v3) and `pattern.toml` and convert them
to the `map stage` / `map check` / `map commit` sequence and to the
`pattern add` commands above. The schema is defined in
[`config-files.md`](config-files.md) and its fixtures in
[`fixtures/`](fixtures/); it is not repeated here.

## 11. Pattern Summary

- Step = `out_bits` (logical, physical GP bits, subset of `dir`) + `hold_ticks`
  (u32, 1 tick = `1 / pattern_tick_hz` s = 200 ns at the default, at least 1).
  Text form `<out_bits>:<hold_ticks>`.
- Capacity is `caps.pattern` (256). The 257th step is `ERR TOO_LONG`:

  ```
  > pattern add 0x0:1
  < ERR TOO_LONG
  > pattern status
  < OK state=loaded step=0 loops=0 total=256
  ```

- `once` plays one pass, `loop <N>` plays N passes (1-65535).
- One step lasts `hold_ticks x 200 ns + 133 ns` at the default `pattern_tick_hz`.
- A step on a non-output pin is refused (`ERR BAD_PARAM`), as is `hold_ticks`
  of 0.

## 12. Multi-Device Sync Protocol

### Overview

Multiple Tcapi-DIO devices share a common time base by connecting their GP28
pins together on a single bus. One device acts as master and sends a train of
sync pulses at a fixed period; every device, the master included, latches the
arrival time of each pulse in ticks. From the series of arrival times each
device estimates, **inside the firmware**, its offset and its frequency
difference to the master's time, and converts the times of its timestamp
events to the master's time base (`k=1` in `ts get` and in `! TS` blocks).
The host has no correction to make; the commands are in section 4.

### Sync Procedure

```
Phase 1 -- Prepare
  Host -> Slave1: sync arm           (GP28 = input, collect pulses)
  Host -> Slave2: sync arm
  Host -> Master: sync master [<period_tick>]   (GP28 = output, low)
  (a slave that expects another period than the default: sync period <ticks> first)

Phase 2 -- Start
  Host -> Master: sync start         (send the pulse train)
  Devices acquire the pulses and lock (about 33 ms at the default period)
  Host -> each device: sync status   (state=locked)

Phase 3 -- Operate
  Timestamps carry k=1 (global time) and compare directly across devices.
  Host -> any device: sync start_at <time> ...  (start a pattern at a global time)

Phase 4 -- Stop
  Host -> Master: sync stop          (stop sending)
  Host -> every device: sync disarm  (back to unsynced)
```

When the pulses stop (or the line is cut) a locked device goes to `holdover`
after 4 missing periods and keeps converting for about 222 ms; after that its
events are local time again. If the pulses resume on the same grid within the
guarantee, the device locks again with the same `gen`.

### Sync Pulse

The master sends normal pulses 20 ticks wide (133 ns at 150 MHz) and, once in
every 64 pulses, a marker pulse 40 ticks wide (267 ns) that gives the pulse
numbering its origin. The default period is 150000 ticks (1 ms at 150 MHz);
the range the device accepts is `caps.sync_period_min` to
`caps.sync_period_max`. A pulse with another width is not adopted.

### Precision

The firmware specification's goal for the same physical edge on two
synchronised devices is a difference of 10 ticks or less (67 ns at 150 MHz),
and 5 ticks or less for 95 % of the events. These are targets of
`30-usb-protocol.md` section 10.1; they are not measurements of this
repository. No host-side step improves them.
