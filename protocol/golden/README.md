# Tcapi-DIO v2 text protocol — golden transcripts

Golden transcripts are the reference record of the v2 text command protocol
(`proto=2`, REF-V2 section 3). The firmware, the host simulator
(`tcapi-dio-sim`) and every SDK/CLI/extension test replay the same files, so a
transcript here is the single source of truth for wire-visible behaviour.

These files started as a **hand-written draft** (A0), written from the spec
and not recorded from a device, and are marked `# generated_by=hand`. They are
now replayed against the firmware (see "Replaying the files") and the replay
passes, so the firmware output equals the transcripts byte for byte. Every
difference found while doing so was resolved either by a firmware fix or by a
deliberate transcript revision; both are recorded in the "Revision log" below.
A transcript is part of the specification and must not be changed silently.

The files contain only protocol text (no keys, serial numbers, or secrets).
UID, device number and firmware version values are those of the simulator
(`uid=0000000000000000`, the firmware's `fw=0.1.3`); a different firmware
version changes `version-info.txt`, `reset.txt`, `errors.txt` and
`boundary.txt` and is a revision of these files.

## File layout

| File | Area |
|---|---|
| `version-info.txt` | `version` `caps` `info` `devnum` `ping` |
| `map.txt` | `map get/set/save/default`, R-M1 .. R-M5 validation |
| `io.txt` | `read` `write` `state` |
| `pattern.txt` | `pattern add/run/stop/reset/status`, R-PT rules |
| `timestamp.txt` | `ts arm/disarm/get/status`, `subscribe on/off` (an `off` ends the stream with an empty `END` block); rows `in= t= k=` (ticks, time kind) |
| `sync.txt` | `sync arm/master/start/stop/disarm/status/period/start_at`: the command-layer state machine of the sync line, period range, the servo's states (acquiring, locked, holdover, unsynced), `gen`, `freq_ppm` under a clock offset, events with `k=1`/`k=2`, `sync start_at` (the PIO-latched tick design, `docs/30-usb-protocol.md` section 10.4) |
| `reset.txt` | `reset` `bootsel` `help` (the complete command list, three spellings) |
| `errors.txt` | every error name, unknown commands, removed forms |
| `boundary.txt` | line length 256/257/300, 256-step pattern limit, R-T5 |
| `events.txt` | asynchronous `! PATTERN_DONE`, `! PATTERN_TIMEOUT`, `! FAILSAFE` (the input events of `subscribe on` are `! TS` blocks, see `stream.txt`) |
| `safety.txt` | `wdog` `safety` `failsafe clear` `outputs reset` `excl` `usbsafe` `rstinfo` `pads`: watchdog and failsafe latch, exclusive groups, USB loss, restart. Written ahead of the firmware (see "Revision log", revision 3) |
| `map-v3.txt` | `caps fn`, `map usage`, `map fn`, `map stage`/`map check`/`map commit`, `map get` v3 response: the unified pin map (`docs/20-pin-map.md`, function instances). Written ahead of the firmware (see "Revision log", revision 6), replayed against it since `vbus-fw-map` (revision 9). Not in the `FILES`/coverage lists of `check_golden.py`, which still validates the `proto=2` v2-only vocabulary; the v3 command set is registered there once its coverage lists are extended |
| `xfer-events.txt` | Codec vectors (not a replay transcript) for the `! TS` event block of `docs/30-usb-protocol.md` section 14: decoded event list <-> block bytes <-> base64 push line (see "Revision log", revision 7). The firmware's encoder reproduces every case byte for byte (`xfer::tests::test_golden_*`); it is not replayed by the simulator and is in no `check_golden.py` list |
| `stream.txt` | The push delivery of `subscribe on` (`docs/30-usb-protocol.md` section 14.6): `! TS <base64>` blocks after the 2 ms timer or 128 events, loss notices (`lost`, `STALL`), the `END` block ahead of the `OK` of `subscribe off`, a new subscription at `seq` 0, DTR fall, the timestamp commands answering `ERR BUSY` while the stream owns the engine, a host that does not read, the edge mask, polarity, a new map under a running stream, a time-kind switch, `xfer diag`. Written together with the firmware (`xfer-fw-stream`, "Revision log", revision 12) and replayed against it. Uses the `~ stream_loss` and `~ host_read` directives. `check_golden.py` decodes every `! TS` line of it with an independent decoder; the file is not in its `FILES` list (own directives, `+wt` stamp) |
| `pfn-clk.txt` | `clk set/start/stop/state` (PFN-008, `docs/30-usb-protocol.md` section 16.1): clock output function instances of `kind=clk` and `kind=clk_count`: integer divisor, `mode=nearest` and `mode=fractional` with the error and jitter, the range ends (0.5 Hz, 30 MHz) and the refusals, the duty in whole cycles, a counted run with `! CLK_DONE` (also longer than 2^32 cycles), a continuous run and its non-blocking stop, simultaneous start with `phase_deg`, a change at the period boundary, safe state, failsafe and boot. Written together with the firmware (`pfn-fw-clock`, see "Revision log", revision 12) and replayed against it. Uses the `~ expect_clk` / `~ expect_clk_aligned` directives. Not in the `FILES`/coverage lists of `check_golden.py` (like `map-v3.txt`) |
| `pfn-pwm.txt` | `pwm set/start/stop/state` (PFN-009, `docs/30-usb-protocol.md` section 16.2): PWM function instances of the built-in PWM (`kind=pwm`): the resolution a frequency gives, the nearest duty step, 0 % and 100 %, range edges, a change reaching the pad at the period boundary, simultaneous start, the two channels of a slice, the map's `period_ns`, safe state, failsafe and boot. Written together with the firmware (`pfn-fw-pwm`, see "Revision log", revision 11) and replayed against it. Uses the `~ expect_pwm` / `~ expect_pwm_aligned` directives. Not in the `FILES`/coverage lists of `check_golden.py` (like `map-v3.txt`) |
| `pfn-servo.txt` | `servo set/move/release/start/stop/state` (PFN-010, `docs/30-usb-protocol.md` section 16.3): servo function instances: pulse width and angle (default calibration), range edges, 0.5 us steps, the speed-limited move and its `! SERVO_DONE`, stop and release, eight servos, safe state, failsafe and boot. Written together with the firmware (`pfn-fw-pwm`, revision 11) and replayed against it. Uses `~ expect_pwm` / `~ expect_pwm_aligned`. Not in the `FILES`/coverage lists of `check_golden.py` |
| `pfn-shift.txt` | `shift cfg/get/set/update/start/stop/read` and `! SHIFT_CHANGE` (PFN-011/PFN-012, `docs/30-usb-protocol.md` sections 16.4/16.5): shift register input and output function instances of `kind=shift_in`, `shift_in_per` and `shift_out`: reads of 1, 16, 33 and 512 bits and the refusal of 513, the bit order, clock idle level and shifting edge, the first bit before the first clock (the one-bit shift of a mis-set part), the latch timing kept to the cycle, an input without a `load` pin, a periodic capture with the period number and the time of every sample, the periods lost (ring full, capture still busy), the samples riding the event stream as `! TS` shift blocks (docs/30 section 14.12: version 2, the lost periods in `lost`, a block cut where it is full, a host that does not read, `subscribe off`, `shift read` answering `ERR BUSY` meanwhile, a notify-mode capture left out), the change notification after `stable_reads` equal reads, an output with its three latch modes, `shift update` and the shadow, the `oe`/`clear` pins, safe state, failsafe, `outputs reset` and boot. Written together with the firmware (`pfn-fw-shift`, see "Revision log", revision 13) and replayed against it. Uses the `~ shift_part` / `~ expect_shift` directives. Not in the `FILES`/coverage lists of `check_golden.py` (like `pfn-clk.txt`) |
| `spi.txt` | `spi caps/cfg/xfer` (VBUS-004, `docs/30-usb-protocol.md` section 13.4): the SPI controller of a `kind=spi` function instance: modes 0-3, bit order, word length, the clock the divider really gives and the range edges, several chip selects, CS polarity and timing, transmit only / receive only / full duplex, safe state and failsafe. Written together with the firmware (`vbus-fw-spi`) and replayed against it. Uses the `~ spi_target` / `~ expect_spi` directives. Not in the `FILES`/coverage lists of `check_golden.py` (like `map-v3.txt`) |
| `i2c.txt` | `i2c caps/cfg/read/write/write_read/scan` (VBUS-005, `docs/30-usb-protocol.md` section 13.4a): the I2C controller of a `kind=i2c` function instance: the clock the divider really gives, 100 kHz / 400 kHz / range edges, registers written and read back through a repeated START, the NAK position (`addr` / `addr_r` / `data<i>`), clock stretch up to the limit and `ERR TIMEOUT` past it, a stuck SDA / SCL (`ERR BUS_STUCK`) and the bus recovery with `unstick=1`, arbitration lost, safe state and failsafe, and the refusal of SPI and I2C in one map. Written together with the firmware (`vbus-fw-i2c`) and replayed against it. Uses the `~ i2c_target` / `~ i2c_fault` / `~ expect_i2c` directives. Not in the `FILES`/coverage lists of `check_golden.py` (like `map-v3.txt` and `spi.txt`) |
| `seq.txt` | `bus xfer` and `bus seq begin/add/run/abort/result/caps` (VBUS-007/VBUS-008, `docs/30-usb-protocol.md` section 13.6): one transfer on an SPI or I2C instance whichever kind the id names, and the on-board sequence: transfers with the bus held (`keep=1`: one I2C transaction with a repeated START, one SPI CS frame), waits, pin writes and waits for a pin, counted and conditional repeats (`until=ack`, `until=data<i>:<mask>:<value>`), the limits (256 operations, 4096 bytes moved, 2 s, refused before anything runs), the position and cause of a fault, abort, `! SEQ_DONE`, the start and end times on the axis of the input events, the failsafe / watchdog / USB loss stopping a run, and the other commands, the input events, a pattern and the timestamps going on while it runs. Written together with the firmware (`vbus-fw-seq`) and replayed against it, with the directives of `spi.txt` and `i2c.txt`. Not in the `FILES`/coverage lists of `check_golden.py` (like `map-v3.txt`, `spi.txt` and `i2c.txt`) |
| `burst.txt` | `bus burst rx/tx/data/abort/stat/caps` (VBUS-007, SPEC-P3-BURST-001..006, `docs/30-usb-protocol.md` section 13.6a): bulk transfers through the on-board buffer: a receive burst within the buffer capacity in one frame, one over it with the clock stopped while the host does not read (CS held, other commands answered, the busy bus refused) and no byte lost, the numbered `! BD <base64>` data blocks and `! BURST_DONE`, an I2C burst in one transaction, transmit bursts on SPI and I2C, a block lost in transit found by the receiver (a gap in the numbers, a missing last block), a host that never reads (timeout), abort, `outputs reset` and the failsafe stopping a burst, and the refusals. Written together with the firmware (`vbus-fw-burst`, "Revision log", revision 13) and replayed against it. Uses `~ spi_target reply=pattern:<n>`, `~ expect_spi open= burst_words=`, `~ host_read`, `~ burst_drop` and `~ expect_burst`. `check_golden.py` decodes every `! BD` line of it with an independent decoder; the file is not in its `FILES` list (own directives, `+wt` stamp) |
| `bus-sim.txt` | The bus commands against the simulator's virtual targets with faults injected (`vbus-sim`, SPEC-P3-SIM-001 .. -005, VBUS-007/VBUS-008/VBUS-017): a target that answers with a CRC byte after every group of data bytes (I2C and SPI) and a wrong CRC injected into it (the firmware moves the bytes without checking them), an SPI target that answers late (`delay_bits`), a clock stretch past the limit and a NAK injected into a running sequence (the result names the step and keeps the bytes read), several chip selects in one sequence, and the failsafe / `outputs reset` stopping an SPI or I2C sequence and releasing the bus. Written together with the simulator extension (`vbus-sim`) and replayed against the firmware, with the directives of `spi.txt` and `i2c.txt`. Not in the `FILES`/coverage lists of `check_golden.py` |
| `uart.txt` | `uart caps/cfg/send/rx` and the events `! UART_RX` / `! UART_TX_DONE` (VBUS-006, SPEC-P3-UART-001..006, `docs/30-usb-protocol.md` section 13.5): the UART controller of a `kind=uart` function instance: the baud rate the divider really gives and its error (115200 gives 115199, -8 ppm), the range edges (300 and 1,000,000 in, one either side `ERR OUT_OF_RANGE`), the one frame format 8N1, a send queued and `! UART_TX_DONE` when the last stop bit is out (also at 300 baud, and `ERR BUSY` for a `uart cfg` while a frame goes out), the receive push (at most 32 bytes a line), a frame with a low stop bit as `framing=<n> err=FRAMING`, a peer at another baud rate (more than 5 % off: every frame is a framing error), bytes lost when more than the 128 the hardware keeps arrive between two polls (`lost=<n>`), TX-only and RX-only instances, `outputs reset` and the failsafe leaving TX High and stopping the push, and UART next to SPI (fits to the word) and I2C (refused). Written together with the firmware (`vbus-fw-uart`, "Revision log", revision 15) and replayed against it. Uses the `~ uart_peer` / `~ uart_rx` / `~ expect_uart` directives. Not in the `FILES`/coverage lists of `check_golden.py` (like `i2c.txt`) |
| `pfn-sim.txt` | The simulator's error injection and its two test builds (SPEC-P3-PFNSIM-004 .. -007): `~ fault map_no_resource` / `map_bad_map` / `map_busy` arm one `ERR NO_RESOURCE` / `ERR BAD_MAP` / `ERR BUSY` for the next `map check` / `map commit` that can answer it (same form as the real answer, fires once, the device is unchanged afterwards, a `map commit force` is not refused); `~ build unknown_kind` runs a device with one kind of function instance more than any host knows (`x_unknown`: one more row at the end of `caps fn`, one more `left=` line in `map usage`, a map with an instance of it is accepted and its pins owned, the known kinds answer as in the normal build, the normal build refuses it with `KIND_UNSUPPORTED`); `~ build proto=<n>` runs a device whose `version` says `proto=<n>` and nothing else differs. Written together with the simulator extension (`pfn-sim`, "Revision log", revision 17) and replayed against it. Uses `~ fault map_*` and `~ build`. Not in the `FILES`/coverage lists of `check_golden.py` |

One file covers one functional area. Cross-area behaviour (for example
timestamps taken while sync is clocking) lives in the file of the command
under test.

## File format

Files are ASCII, LF line endings, no trailing whitespace, no tabs.

The first three lines of every file are the header:

```
# proto=2
# generated_by=hand
# fw_commit=<sha>
```

* `proto` is the protocol version the transcript describes.
* `generated_by=hand` records the origin (written from the spec, not recorded
  from a device); since revision 1 the files are also replayed against the
  firmware, see "Replaying the files".
* `fw_commit` is the commit of the firmware sources (`tcapi-dio`) whose replay
  the transcript passes, as a lowercase hex SHA (7 to 40 digits). A commit cannot
  name itself, so the stamp is set **after** the revision that changed the
  firmware or a transcript has been committed
  (`scripts/stamp-golden-fw-commit.sh`, in the `tcapi-dio` repository; it sets
  every file to the current `HEAD`) and is committed as a header-only change.
  Until then it carries a `+wt` suffix (`<base sha>+wt`: that commit plus
  uncommitted changes); `check_golden.py` reports such a stamp as a warning.
  Every file of one revision carries the same `fw_commit`.

Every other line is one of the following, identified by its prefix.

| Prefix | Meaning |
|---|---|
| `> ` | Request line. The text after `> ` is sent to the device, terminated with CR/LF. |
| `< OK` | Success response: `< OK` or `< OK key=value key=value ...` |
| `< ERR ` | Error response: `< ERR NAME`, or `< ERR NAME key=value ...` for the errors that carry data (`ERR EXCLUSIVE group=<i> mask=0x%08x`) |
| `<   ` | Continuation line of a counted response. On the wire the line is 2 spaces + payload; the golden line is `< ` (prefix and one space) + that wire line, so `<` is followed by three spaces |
| `< ! ` | Asynchronous event: `< ! NAME key=value ...` |
| `# ` | Comment. Ignored by replay. |
| `~ ` | Harness directive (see below). Not sent to the device. |

A blank line ends a **test case**. Comment-only blocks (such as the header)
are not test cases.

### Requests and responses

* Every `>` request is followed by exactly one response header (`< OK ...` or
  `< ERR NAME`) before the next request.
* A counted response carries `count=N` in its header and is followed
  immediately by exactly `N` continuation lines. `count=0` has no continuation
  lines. A continuation line is matched literally against `< ` + the wire
  line (2 spaces + payload). The payload itself starts with its own text, for
  example `in=0x00000001 c=2 p=0 s=0`.
* Events (`< !`) are never part of a response. They appear on the line where
  they occur in the stream, after the response of the preceding request and
  after the directive that caused them.
* The replayer also fails a case when the device emits any line that the
  transcript does not list, so a case that lists no response asserts silence
  (see the `send_hex` negative cases of R-T5 in `boundary.txt`).
* The replayer compares lines byte-for-byte (after CR/LF removal). Numbers are
  therefore in the canonical output form of R-T3: masks and bit values as
  `0x%08x` (lowercase, 8 digits, zero padded), flags as `0x%02x`, counts and
  other quantities in decimal.
* Requests may use any spelling the spec allows (case-insensitive command
  names, decimal or `0x` hex numbers). Responses always use the canonical form.

### Test cases are independent

The harness resets the device model **before every test case**:

* default pin map in RAM, and the saved map in flash erased;
* device number unassigned (`255`), flash settings erased;
* pattern engine idle with no steps loaded;
* timestamp disarmed with an empty ring; `subscribe off`;
* sync state idle;
* safety state at its power-up value: watchdog off, no failsafe latch, `usbsafe` off,
  no exclusive group (these are volatile, they are never part of the flash state);
* restart information of a first boot: `cause=por`, `uptime_ms=0`, `boot=0x00000001`;
* USB model Configured (and `ever_configured`), DTR asserted;
* text mode, simulated time `t = 0`, all input pins driven to physical level 0.

A case therefore contains its own set-up. State that survives `reset` within a
case (saved map, device number) is the flash state; RAM state does not survive.

### Directives (`~`)

Directives drive the device model from outside. They take zero simulated time
unless they say otherwise. The device processes request lines in zero
simulated time as well, so simulated time only moves through `~ advance`.

| Directive | Effect |
|---|---|
| `~ in=0x%08x` | Drive the **physical** level of all input pins. Bits for pins that are not inputs are ignored. Takes effect at the current simulated time. |
| `~ advance us=<n>` / `~ advance ns=<n>` | Advance simulated time by `n` microseconds / nanoseconds. Events due in that interval are emitted, in time order, right after the directive. |
| `~ send_hex <hh> <hh> ...` | Send raw bytes (hex, space separated) exactly as given, with no terminator added. |
| `~ expect_pins out=0x%08x` | Assert the **physical** level of all output pins at the current simulated time (pins that are not outputs read 0). Used to check output polarity (R-PT4): physical level = logical output XOR `opol`. A mismatch fails the case. |
| `~ sync_edge` | An external sync master drives one normal sync pulse (20 ticks wide) on the sync line at the current instant. A device whose latch runs (armed or sending) records it; otherwise it is not seen. |
| `~ sync_pulse width=<ticks>` | Like `sync_edge`, with a pulse `<ticks>` (clk_sys ticks, decimal) wide: 40 is a marker, other widths are out of spec. |
| `~ sync_train period=<ticks>` / `~ sync_train stop` | An external master starts sending pulses every `<ticks>` (decimal, `1000..=1500000000`, the range of `sync master`) from the current instant, a marker (40 ticks) first and then every 64th pulse, the others normal (20 ticks); `stop` ends the series (a pulse already rising completes). A device hears the pulses that rise while its latch runs. |
| `~ clock_ppm=<n>` | The device's own clock runs `<n>` ppm fast (negative: slow) against true time, `|n| <= 100000`. Set it at the start of a case, before the device is used (the tick counter is a function of the offset, so changing it later makes the counter jump). The tick counter, the sync master's generator period (in true time `period / (1 + n/1e6)`) and the period an external master's `sync_train` shows in the device's ticks follow it. Takes zero simulated time. |
| `~ stream_loss [torn=<n>] [stall]` | The capture hardware loses events before the firmware sees them: `torn=<n>` events the DMA ring overwrote (the firmware counts them: `lost=<n>`), and with `stall` a PIO FIFO stall (the size is unknown: the `STALL` flag of the next block). At least one of the two. The device learns of it at once (the directive polls it). Used in `stream.txt`. |
| `~ host_read 0` / `~ host_read 1` | The host stops / resumes reading the CDC port. While it does not, the sender has no room for a stream line: no `! TS` is emitted and the events wait in the device's buffer (a loss is counted only when that buffer overflows, 16,384 events). The `! BD` blocks of a burst stay on the device the same way: its buffer fills, the bus clock stops, and after 1 s without progress the burst ends. Responses and events are still answered. Starts reading. Used in `stream.txt` and `burst.txt`. |
| `~ burst_drop n=<k>` | The link loses one `! BD` block line of a burst after the device sent it: the `k`-th from now (1 is the next). What the device's send queue does when the host stalls. The device does not know and its `! BURST_DONE` says nothing of it; the line is simply absent from the `<` lines, and the host finds the loss. Used in `burst.txt`. |
| `~ expect_burst ok bytes=<n> [data=pattern\|<hex>]` / `~ expect_burst loss=<word>` | The verdict of the host on the burst the case has seen since it began or since the last `~ expect_burst`: every `! BD` line and the `! BURST_DONE` line the device sent went through the firmware's reference receiver (`vbus::burst::Receiver`). `ok` asserts that every block arrived in order and the end notice agrees, with `bytes` the number of bytes and `data` what they are (`pattern`: bytes 0.. of what a `reply=pattern:<n>` target sends; or hex). `loss=` asserts the loss the receiver found: `seq_gap` (a block number that does not follow), `offset_gap`, `after_end` (a block after the last), `incomplete` (the end notice tells more than arrived, or no end notice), `lost` (the device could not deliver), `not_done` (the burst did not end `done`), `malformed`. A verdict that differs, or no burst to judge, fails the case. |
| `~ fault pio_stall` | Make the pattern engine stall (no further progress, no completion) from the next `pattern run`. Used to reach the pattern timeout. |
| `~ fault flash_write` | Make the next flash write (`map save`, `devnum`) fail once. Used to reach `ERR FLASH`. |
| `~ fault map_no_resource` / `~ fault map_bad_map` / `~ fault map_busy` | Arm one error for the next `map check` / `map commit` of a draft that has an instance (`map_busy`: the next `map commit` without `force`; a `map check` does not spend it): `ERR NO_RESOURCE count=1` with the first instance and `resource=engine need=1 have=0 reason=no_engine`, `ERR BAD_MAP count=1` with `pin=<first pin of the first instance> owner=fn.<id>`, `ERR BUSY fn=<id>` (a running instance, else the first of the draft). It fires once and changes nothing. |
| `~ build [unknown_kind] [proto=<n>]` | **First step of a case only** (a later one fails the case): runs the case on a test build instead of the normal firmware. `unknown_kind` adds the kind `x_unknown` (signals `out`, optional `sense`; no PIO, DMA or buffer; no commands of its own); `proto=<n>` (0..=255) makes `version` report `proto=<n>`. A restart (`~ reboot`) keeps the build. |
| `~ dtr 0` / `~ dtr 1` | Set the DTR line of the CDC port (the host closes / opens the port). Starts asserted. Falling DTR switches `subscribe` off (30-usb-protocol.md 11.6); neither edge changes the outputs. |
| `~ usb suspend` / `~ usb reset` / `~ usb configured` | Set the USB device state seen by the firmware: bus suspended, bus reset (also what a disconnect looks like to the device), configured again. The model starts Configured. Suspend and reset leave Configured; `usbsafe` reacts to that (30-usb-protocol.md 12.5). Requests are still processed while the model is not Configured; only the delivery of events stops. |
| `~ usb unenumerated` | Return the USB model to the state before the first enumeration (`ever_configured` false). A later `~ usb suspend` / `~ usb reset` does not trip `usbsafe`; the first `~ usb configured` ends this. |
| `~ reboot cause=<por\|wdt\|soft\|bor\|other>` | Restart the device with that reset cause, without a command: all RAM state is lost, the flash state (saved map, device number) is kept, the clock keeps running, the USB model is Configured again and DTR asserted (the harness reconnects at once). `boot=` of `rstinfo` increases by 1; `uptime_ms` counts from this instant. The `reset` command restarts the device the same way with `cause=soft`. |
| `~ spi_target cs=<n> [mode=<0-3>] [order=msb\|lsb] [bits=<n>] [max_hz=<n>] [cs_pol=low\|high] [min_cs_setup_ns=<n>] [min_cs_hold_ns=<n>] [reply=<hex>\|loopback\|pattern:<n>] [crc=<group>] [crc_error=<0\|1>] [delay_bits=<n>]` | Sets up the simulator's virtual SPI target on chip select `n` (default 0); keys that are left out are not changed. A target starts accepting every configuration and looping MOSI back to MISO. `mode`, `order`, `bits`, `max_hz`, `cs_pol` are what the target is set to or can take (a mismatch is a recorded violation and MISO then reads high, `0xff`); `min_cs_setup_ns` / `min_cs_hold_ns` are the CS times it needs; `reply` is what it shifts out from the first clock on (zeros after it; words of `bits` bits, big endian); `crc=<group>` puts a CRC-8 byte (polynomial 0x31, init 0xFF) after every full group of `group` bytes of a fixed `reply` (0 takes it away), `crc_error=1` makes every such CRC wrong (the complement of the right one; it needs a `crc` that is set), `delay_bits=<n>` keeps MISO low for `n` clocks before the reply (with its CRC) starts; `reply=pattern:<n>` makes it a memory that is read out: zeros for the first `n` bytes of the frame (its command), then byte `i` of its data is `(i * 31) ^ (i >> 8)` (low 8 bits) for as long as it is clocked. `crc=` (other than 0), `crc_error=1` and `delay_bits=` (other than 0) fail the case when the reply is `loopback` or `pattern:<n>`: those replies would ignore them. The bit order and word length are real: the controller and the target frame the same bits on their own terms. A frame a burst holds open keeps the target where it is between the clock stops. |
| `~ expect_pwm pin=<n> [freq_hz=<n>] [duty_pct=<d>] [pulse_us=<d>] [level=low\|high\|pwm] [running=<0\|1>]` | Asserts what the pad of PWM pin `n` (GP number) shows now, as a frequency counter and a scope would: `freq_hz` the measured frequency in whole Hz (0 while the pad does not toggle), `duty_pct` (up to 6 decimals) and `pulse_us` (up to 3) the high time of one period, `level` whether the pad rests Low, is steady High (a duty of 100 %) or toggles, `running` whether the counter of its slice runs. A level or period written while a slice runs reaches the pad at the next period boundary (a value written at the instant of a wrap is taken by the next one); a channel that joins a running slice begins with the next period; stopping drops the pad at once. A mismatch fails the case. |
| `~ expect_pwm_aligned pins=<a>,<b>,...` | Asserts that the counters of the slices of these pins were released by one start (one write of the enable mask), so their periods begin together. |
| `~ expect_clk pin=<n> [level=low\|clock] [running=<0\|1>] [parked=<0\|1>] [pulses=<n>] [freq_hz=<f>] [period_cycles=<n>] [high_cycles=<n>] [first_edge_cycles=<n>]` | Asserts what the pin of clock output `n` (GP number) shows now, as a frequency counter and a scope would: `level` whether it rests Low or toggles, `running` whether the state machine is enabled (a counted run or a stop that has ended is freed by the next poll), `parked` whether it pushed its done word and waits to be freed, `pulses` the rising edges put out since the start (across period changes), `freq_hz` the frequency (up to 3 decimals), `period_cycles` / `high_cycles` / `first_edge_cycles` the period, the high time and the time from the start to the first rising edge in whole clk_sys cycles (a fractional divider that makes them fractions fails the check). A period written while the output runs reaches the pin at the next period boundary; a stop lets the pulse in progress finish. A mismatch fails the case. |
| `~ expect_clk_aligned pins=<a>,<b>,...` | Asserts that the state machines of these pins were enabled by one start (one write of the PIO control register), so their first edges are offsets of one start. |
| `~ expect_spi cs=<n> [rx=<hex>] [violations=<n>] [transfers=<n>] [open=<cs>\|none] [burst_words=<n>] [safe_states=<n>]` | Asserts what the target on chip select `n` has seen: `rx` the bytes it received in its last transfer (in its own bit order and word length), `violations` how many things it could not take since the case began, `transfers` how many frames selected it, `safe_states` how many times a controller of the bus was put in its safe state (CS released; the count is the bus's, `cs` only picks the target of the other keys). `open` asserts which target a burst frame holds selected right now (`none`: CS is released), and `burst_words` how many words were clocked in burst frames since the case began: with `open=<cs>` and a `burst_words` that does not move, the clock is stopped inside a frame. A mismatch fails the case. |
| `~ i2c_target addr=<a> [regs=<reg>:<hex>] [nak_addr=none\|write\|read\|both] [nak_data=<i>\|none] [stretch_us=<n>] [crc=<group>] [crc_error=<0\|1>] [remove=1]` | Sets up the simulator's virtual I2C target at 7-bit address `a` (created when it is not there; keys left out are not changed). A target is a register device with 256 registers: the first data byte of a write sets its register pointer, later bytes are stored at it (the pointer counts up and wraps), a read returns the register at the pointer (it counts up). `regs=<reg>:<hex>` fills registers from `reg`; `nak_addr` is the direction of its address it does not answer (`both`: it is absent); `nak_data=<i>` refuses the data byte `i` of a write (0 is the register pointer); `stretch_us` holds SCL low for that long before every byte; `crc=<group>` makes a read return a CRC-8 byte (polynomial 0x31, init 0xFF) after every `group` data bytes (the register pointer moves over the data bytes only; 0 takes the CRC away), `crc_error=1` makes every such CRC wrong (it needs a `crc` that is set); `remove=1` takes the target off the bus. |
| `~ i2c_fault none\|sda\|scl\|both\|contention [free_after=<n>]` | Makes something hold the simulated bus: SDA, SCL or both low, or `contention` (both lines float high, but another controller drives the bus so SDA never shows what the controller drives: `ERR ARB_LOST`). `free_after=<n>` frees a held SDA after `n` SCL pulses of a recovery (a target that shifts out the rest of its byte). `none` lets go. |
| `~ expect_i2c [log=<events>] [released=<0\|1>] [regs=<addr>:<reg>:<hex>]` | Asserts what the controller did to the wires since the last check (and empties that log): `log` is the comma-separated events `S` START (also a repeated one), `P` STOP, `A<addr>w\|r+\|-` an address with its ACK or NAK, `W<byte>+\|-` a written byte, `R<byte>a\|n` a byte read and the controller's ACK or NAK, `C` one SCL pulse of a recovery, `T` a step that timed out, `X` the lines let go by force, `Z` the safe state (bytes and addresses in lower-case hex); `log=` is the empty log. `released=1` asserts the controller holds neither line low. `regs` asserts the registers of the target at `addr` from `reg`. A mismatch fails the case. |
| `~ shift_part clk=<pin> [kind=in\|out] [bits=<n>] [value=0x<hex>] [first_visible=<0\|1>] [edge=rising\|falling] [oe=low\|high] [remove]` | Hangs a model of a shift register part on the wires of the clock pin `pin` (GP number), or changes it (keys left out are not changed). `kind` makes a new part (and drops the old one): `in` is a 74HC165-like parallel-in serial-out part that holds `value` (a history in time: a capture sees what the part held at its period) and shifts out its highest input first; `out` is a 74HC595-like serial-in parallel-out part. `bits` is the width of the part or chain (1 to 512, given with `kind`); a controller that reads more bits than the part has reads zeros after them. `first_visible=1` (the default) is a part that shows its first bit before the first clock edge; `edge` is the pin edge the part shifts (input) or takes the data (output) at, `rising` by default; `oe` is the level at which an output part's `OE` pin enables its outputs (default `low`); `remove` takes the part away. A controller that reads the first bit at the wrong time gets everything shifted by one bit, an output that takes the data at the edge the controller changes it at gets the next bit. A part that cannot be made fails the case. |
| `~ expect_shift clk=<pin> [clocks=<n>] [transfers=<n>] [latch_events=<n>] [latch_width_cycles=<n>] [latch_to_clock_cycles=<n>] [freq_hz=<n>] [idle=low\|high] [latch=low\|high] [out=0x<hex>] [enabled=<0\|1>] [clear=low\|high] [running=<0\|1>]` | Asserts what the wires and the part of the shift register instance on clock pin `pin` show now: `clocks` the clock pulses of the last transfer, `transfers` how many transfers were made since the instance was bound, `latch_events` the latch pulses (or the level edge) of the last transfer, `latch_width_cycles` and `latch_to_clock_cycles` its latch width and the time from the latch to the first clock (input) or from the last clock to the latch (output) in clk_sys cycles, `freq_hz` the clock frequency, `idle` the level the clock rests at, `latch` the level of the active latch, `out` the parallel outputs of an output part (every hex digit), `enabled` whether its `OE` pin enables the outputs (false while no driver is bound), `clear` the level of the clear pin, `running` whether the periodic capture runs. A mismatch fails the case. |
| `~ uart_peer pin=<rx pin> [baud=<n>\|default]` | Makes the peer wired to the RX pin `pin` (GP number) send at `baud` from now on; `default` (or no peer set) is the baud rate the driver really runs at. A peer more than 5 % away from the driver's baud rate is not understood: every frame it sends is a framing error (the receiver samples in the middle of the bits and the stop bit is 9.5 bit times after the start edge). |
| `~ uart_rx pin=<rx pin> [data=<hex>\|pattern=<n>] [bad=<n>]` | The peer on the RX pin `pin` sends one good frame per byte of `data` (or of the pattern 0, 1, 2, ... wrapping at 256), then `bad` frames whose stop bit is low, back to back after whatever it is still sending, each `10 / baud` seconds long. A frame is received when its stop bit has been (after the `~ advance` that covers it) and only while the receiver runs (`uart rx <id> on`); the hardware keeps 128 received bytes between two polls and counts the rest as lost. A pin no UART instance has, or the TX pin, fails the case. |
| `~ expect_uart pin=<pin> [sent=<hex>] [baud=<n>] [tx_idle=<0\|1>] [rx_running=<0\|1>] [safe_states=<n>]` | Asserts what the wires of the UART instance that has the pin `pin` (its TX or its RX pin) show now: `sent` the bytes whose stop bit is out since the last `sent=` check (an empty `sent=` asserts that none are), `baud` the baud rate the divider really gives, `tx_idle` the TX pad is driven and at its idle level High (no frame going out), `rx_running` the receiver runs, `safe_states` how often the driver put the pins in the safe state. A frame the safe state cut off never completes and is not in `sent`. A mismatch fails the case. |

`send_hex` may legitimately elicit responses without a `>` request line; those
responses are written directly after the directive.

R-T5 uses `send_hex` because it needs bytes that are not text. The R-T5 rule
covers a stream that left text mode but has **not reached frame sync**: a
non-zero, non-printable first byte (for example `0x03`) starts binary
reception, and CR/LF before the first `0x00` returns the device to text mode
with one `ERR UNKNOWN_CMD`. A leading `0x00` **is** the sync byte; after it,
`0x0d` and `0x0a` are ordinary COBS body bytes (a code byte may legitimately be
`0x0a` or `0x0d`) and produce no response. Both sides are covered in
`boundary.txt`. A binary frame response is not representable in a text
transcript, so a frame that really completes is outside this corpus.

### Simulation model assumed by the transcripts

* Simulated time starts at 0 when a case starts. The times in a `! TS` block are ticks of the 150 MHz time base
  (`docs/30-usb-protocol.md` section 7.2): 150 per microsecond, 64 bit, the device's own counter while the servo is
  not locked (`time_kind0=0`).
* One pattern step takes `hold_ticks x 200 ns + 133 ns` (R-PT5). `step=` in
  `pattern status` is the 0-based index of the step currently held.
* The `ts get` rows are `in=<bits> t=<ticks> k=<kind>` (`docs/30-usb-protocol.md` section 7.2). `t` is the 64-bit time in
  clk_sys ticks (150 per microsecond at `tick_hz=150000000`): the device's own tick counter while it is not synchronised
  (`k=0`), the time base of the sync master while the servo is locked (`k=1`) and while it holds over (`k=2`). The
  conversion is made when the host reads the rows, with the servo state of that moment.
* Input logical level = physical level XOR `ipol` (input pins only). All
  logical values in responses and events are logical.
* Sync ticks are clk_sys ticks at 150 MHz (`TICK_HZ`), 150 per microsecond. A sync pulse reaches the servo once it has
  fallen again (20 ticks = 133 ns for a normal pulse, 40 ticks = 266 ns for a marker). The simulator's clock can be
  offset by a ppm value (`~ clock_ppm=<n>`, `Sim::set_clock_ppm`) to give a device a frequency difference to the master;
  `sync.txt` uses it to show `freq_ppm` (the estimate is `1 / (1 + n/1e6) - 1` in ppm, to about 0.001 ppm).
* The simulator polls the device once per `~ advance` (and at pattern step boundaries): a long `~ advance` is a long
  stall of the superloop, in which every pulse the latch recorded waits for the one poll at the end of it. The servo
  works through them in order, so a stall does not change what `sync status` says afterwards.
* `VALID` = `0x0c7fffff` (GP0-GP22 and GP26-GP27). GP23/24/25/28 are not DIO.
* `state out=` is the logical output latch (the value `write` and pattern
  `out_bits` use). The physical pin level is the latch XOR `opol` (R-PT4).
  After a pattern completes, stops, resets or times out, the latch holds the
  last output step's logical value.
* Pattern events (`! PATTERN_DONE`, `! PATTERN_TIMEOUT`) are always pushed.
  `! TS` blocks are pushed only after `subscribe on`. `! FAILSAFE cause=<wdog|usb>` is pushed when the
  failsafe latch is set, only while DTR is asserted **and** the USB model is Configured; a trip caused
  by leaving Configured (`cause=usb`) therefore never produces a line in a transcript. The device
  state is then read with `safety`.
* The watchdog (docs/30-usb-protocol.md 12.3) trips at the first poll where `now - last_ok >= timeout`.
  The simulator polls the device at the end of every `~ advance` and after `~ usb`, `~ dtr`, `~ in=`
  and `~ reboot`, before the next request. Only a request that is answered `OK` restarts the timer, and
  at the instant of the response. A transcript that needs "still ON just before the deadline" checks it with
  `~ expect_pins` (a directive never restarts the timer).
* `rstinfo`: `boot` is 1 at the start of a case and increases by 1 at every restart; `uptime_ms` is the
  whole milliseconds since the last restart. The real value of `boot` differs on every boot; transcripts
  replayed against hardware or a non-simulated device must not pin it.
* `pads`: in the simulator the pads follow the outputs (no external drive), so `pad` equals `out`
  restricted to the output pins.

### Test case names

A case of `safety.txt` (and the cases added to the other files for the safety work) starts with the
heading `# --- <name> ---`. The text between the dashes is the **test name**: it is `[a-z0-9_]+`, unique in its
file and used to report a failure of exactly that case (`golden::<name>`; the system tests of the
firmware repository refer to these names). The comment lines after the heading describe the case. A
heading in sentence form (all older files) names the case by its text.

## Rule tags

Comments carry the REF-V2 rule they exercise (`R-T1`, `R-M1(dir)`, ...) so a
reviewer can find the transcript for a rule with a plain `grep`. `R-M1(<f>)`
is the validity rule of map field `<f>`.

## Conventions used in comments

* `# len=N` immediately before a request states the exact byte length of that
  request line (terminator excluded). Tooling that loads the files should
  verify the annotation.
* `# ASSUMPTION:` marks behaviour that REF-V2 section 3 does not state
  explicitly. The replay against the firmware confirms every such line; a line
  that the firmware contradicted was corrected (`# REVISED:`) or the firmware
  was fixed (see "Revision log").

## Error coverage by transport

REF-V2 R-C2 asks for an explicit list of every error per transport. A transcript
is CDC text only; a binary frame or a HID report cannot be written in it. Every
error the firmware can answer is therefore listed here once per transport, and
each cell is either covered or marked `n/a` with the reason:

* `golden:<file>`: the transcript `<file>.txt` contains the `< ERR NAME` line;
* `probe`: not representable in a text transcript; the firmware probe in
  `sim/tests/error_transports.rs` provokes the error through a binary CDC frame
  or a HID report on the simulator and checks the status byte;
* `n/a: <reason>`: the error cannot occur on that transport.

| Error | CDC text | CDC binary | HID |
|---|---|---|---|
| `BAD_CMD` | n/a: the text parser has no command id and answers an unknown name with UNKNOWN_CMD | probe | probe |
| `BAD_PARAM` | golden:errors | probe | probe |
| `BAD_MAP` | golden:errors | probe | probe |
| `BUSY` | golden:errors | probe | probe |
| `FLASH` | golden:errors | probe | probe |
| `TOO_LONG` | golden:errors | probe | n/a: PATTERN_APPEND is CDC-only, HID answers TRANSPORT_NOT_SUPPORTED |
| `NOT_ARMED` | golden:errors | probe | n/a: GET_TIMESTAMPS, the only command that raises it, is CDC-only |
| `SYNC_STATE` | golden:errors | probe | probe |
| `SYNC_START_PAST` | golden:sync | probe | probe |
| `NO_RESOURCE` | golden:errors | probe | probe |
| `NOT_RUNNING` | golden:errors | probe | probe |
| `TRANSPORT_NOT_SUPPORTED` | n/a: CDC carries every command, so a text request is never refused | n/a: CDC carries every command, so a binary request is never refused | probe |
| `UNKNOWN_CMD` | golden:errors | n/a: a binary frame carries a command id, an unknown id is BAD_CMD | n/a: a HID report carries a command id, an unknown id is BAD_CMD |
| `LINE_TOO_LONG` | golden:errors | n/a: a limit of the text line parser only | n/a: a limit of the text line parser only |
| `FAILSAFE` | golden:errors | probe | probe |
| `EXCLUSIVE` | golden:errors | probe | probe |
| `NAK` | golden:i2c | probe | n/a: the I2C commands are CDC-only, HID answers TRANSPORT_NOT_SUPPORTED |
| `TIMEOUT` | golden:i2c | probe | n/a: the I2C commands are CDC-only, HID answers TRANSPORT_NOT_SUPPORTED |
| `BUS_STUCK` | golden:i2c | probe | n/a: the I2C commands are CDC-only, HID answers TRANSPORT_NOT_SUPPORTED |
| `ARB_LOST` | golden:i2c | probe | n/a: the I2C commands are CDC-only, HID answers TRANSPORT_NOT_SUPPORTED |
| `OUT_OF_RANGE` | golden:uart | probe | n/a: the UART commands are CDC-only, HID answers TRANSPORT_NOT_SUPPORTED |
| `FRAMING` | n/a: no command answers it, it is the `err=FRAMING` word of the `! UART_RX` event (golden:uart) | n/a: no command answers it, the binary form is the framing count of the `EVT_UART_RX` payload | n/a: events are not carried by HID reports |

`sim/tests/error_transports.rs` fails when this table and the firmware disagree:
a firmware error (every `Status` and `TextError` variant) missing from the table,
a `probe` cell without a passing probe, a probe without its `probe` cell, or a
`golden:` cell whose transcript lacks the error.

## Checking the files

`check_golden.py` (Python 3, standard library only) validates the structure of
every file: header (including the `fw_commit` stamp), one response per request,
counted responses, `# len=N` annotations, R-T3 number formats, known error and
event names, known directives, and coverage (every command form has a
successful example, every error name, event, rule tag and boundary length
appears, every `golden:` cell of the error table is backed by its transcript).
It checks the transcripts only; it does not replay them.

```
python3 protocol/golden/check_golden.py
```

## Replaying the files

`sim/tests/golden.rs` replays every file on the simulator, which runs the
firmware's `runtime::Device` unchanged on a virtual clock: a fresh device per
test case, `>` lines sent with CR/LF, the lines the device emits after each
request or directive compared byte for byte with the `<` lines that follow it.
The directives map to the simulator as follows: `~ in=` sets the external input
levels and polls the device at that instant (so an event reaches the device, and a `! PATTERN_DONE`
that is due comes out, right after the directive; a `! TS` block leaves with its own timer, see `stream.txt`); `~ advance` moves the virtual clock; `~ sync_edge`,
`~ sync_pulse` and `~ sync_train` are the pulses of an external master (the simulator's `sync_edge`, `sync_pulse`,
`start_sync_master` / `stop_sync_master`); `~ fault pio_stall` / `~ fault
flash_write` / `~ fault map_*` arm a one-shot fault; `~ build` chooses the test build the device is built as (`SimConfig::unknown_kind` / `proto_version`); `~ expect_pins` compares the physical output
levels; `~ dtr` / `~ usb` set the DTR line and the USB state the firmware is told
(`Device::set_dtr`, `Device::set_usb_state`) and `~ reboot cause=` restarts the device with the given
`ResetInfo` (`Device::set_reset_info`, `boot` + 1); each of them polls the device at once, so a trip
or an event it causes comes out right after the directive. A failing case is reported by its name
(`golden::<name>` for the `# --- <name> ---` headings of the safety work, the quoted heading text
for the older sentence headings). The replay is part of `cargo test` of the simulator (a separate crate:
the root `cargo test` of `tcapi-dio` does **not** run it):

```
cd sim && cargo test --target <host triple>
```

The simulator tests run in the `lefthook` pre-commit and pre-push hooks of
`tcapi-dio` and in the umbrella `scripts/test-all.sh`.

The replay always runs on virtual time: it moves only through `~ advance`. The live transports of the
simulator (pty; TCP) can instead tie the virtual clock to real time with `--wall-clock` (virtual time =
time since start-up), so that a host measuring timeouts, such as the watchdog heartbeat, sees real
durations independent of load. That mode is for system tests, never for the golden replay.

`scripts/sync-protocol-golden.sh` (in the parent repository) distributes this
directory to the consumer repositories; run it after every revision and check
with `--check`.

## Revision log

Revision 1 (replay against the firmware). Resolved differences between the A0
draft and the firmware:

| Area | A0 draft | Resolution |
|---|---|---|
| `version` | `fw=0.2.0` | Transcript follows the firmware: `fw=0.1.3`. A firmware version bump is out of scope here. |
| `caps` | `ring=32 feat=0x00000000` | Transcript follows the firmware: `ring=256` (`TS_RING_CAPACITY`), `feat=0x00000003` (FEAT_SYNC, FEAT_RESET). The ring-overflow cases in `timestamp.txt` now use 257 / 256 toggles. |
| `info` | placeholder uid `0123456789ABCDEF` | Transcript follows the simulator's fixed device id: `uid=0000000000000000`. |
| `pattern run once <n>` | `n` passes, `PATTERN_DONE loops=n` | Transcript revised: `once` is one pass and ignores `n` (only `loop` repeats), `loops=1`. |
| `ts get <max>` below the pending count | oldest events first | Firmware bug fixed (it returned the newest events and could corrupt the pending ones); the transcript is unchanged. |
| `ts disarm` | clears the ring and the overflow flag | Firmware fixed (`ts status` still showed the old events); transcript unchanged. |
| `ts` with `ipol` | events and rising/falling use logical levels | Firmware fixed (it used the physical pad level); transcript unchanged. |
| `pattern add` after `done` | `loops=0` again (Done -> Loaded) | Firmware fixed (the old pass counter stayed); transcript unchanged. |

Revision 2 (header and error list; no change to any transcript line). The
header gained the `fw_commit` stamp, and the error x transport list was added
("Error coverage by transport"). No wire-visible behaviour changed.

Revision 3 (safety specification, written before the firmware). `safety.txt` and the cases
`caps_feat_bits_match_implemented_features`, `version_proto_is_2` (version-info), `ERR FAILSAFE`,
`ERR EXCLUSIVE` and the safety argument cases (errors), `events_output_only_session_is_silent`,
`events_failsafe_is_pushed_once_per_trip` (events), `boundary_truncated_line_does_not_change_outputs`,
`boundary_invalid_chars_rejected` (boundary) were written from `docs/30-usb-protocol.md` section 12
and are **not yet replayed against the firmware**: the firmware does not implement them, so the replay
fails on them until the safety tasks are done. In addition `caps` shows the final `feat=0x000000ff` (all
eight feature bits) and `help` lists 24 commands (`reset.txt`); both stay red until the last feature is
in. Every other line is unchanged. `check_golden.py` validates the new vocabulary (error names
`FAILSAFE` / `EXCLUSIVE group=<i> mask=0x%08x`, event `FAILSAFE`, directives `dtr` `usb` `reboot`, the file
`safety.txt` and its case names, the two new rows of the error table above); its own tests are
`tests/test_check_golden.py` (tcapi-dio only). The replayers (simulator, SDKs, extension, GUI mock) all list `safety.txt`
and the simulator knows the new directives (revision 4); the new lines stay red until the firmware implements them.

Revision 4 (golden infrastructure, no transcript line changed). `safety.txt` is in the file list of every replayer
(simulator, Rust / Python / TypeScript / C# SDKs, the VS Code extension, the GUI mock); the simulator implements the
directives `~ dtr`, `~ usb ...` and `~ reboot cause=...` on top of `runtime::Device::set_usb_state` and
`set_reset_info` (DD-17), reports failures by case name, and has a wall-clock mode for its live transports.

Revision 5 (one case added, no existing line changed). `safety.txt` gained `safety_reboot_converts_def_with_opol`: after a
restart the saved map's `def` is converted to the pad level with `opol` (DD-20), the same conversion as the trip. The
firmware already passed it (the case documents the behaviour for the SDK and extension replayers).

Revision 6 (new file, written ahead of the firmware, same status as `safety.txt` at revision 3). `map-v3.txt` is the
wire reference for the unified pin map v3 (`docs/20-pin-map.md`): function instances own pins alongside digital I/O,
`caps fn` (per-kind capability rows), `map usage` (`left_<kind>`), and the `map stage` / `map check` / `map commit`
sequence that replaces the v2 single-shot `map set` (removed in revision 20) for maps that can include function instances. None of these
commands exist in the firmware yet, so the file is **not** replayed and is **not** added to `check_golden.py`'s
`FILES`/`FORMS`/coverage lists (those stay v2-only until the firmware task that implements the v3 command set lands
and can register it, matching how `safety.txt` was registered only once its commands existed in `runtime::Device`).
`map.txt` (at this revision: v2 `map set`/`map get`, digital I/O only; rewritten to stage/commit in revision 20) is unchanged by this revision: `20-pin-map.md` section 6.1 keeps
the v2 32-byte binary exchange available for maps with zero function instances. Decided in this revision (see
`docs/20-pin-map.md` section 10): a `map check`/`map commit` that finds pin-ownership conflicts on several pins
reports every conflict in one `ERR BAD_MAP` response (not one error per conflicting pin), and a v2-format map file is
rejected outright (`ERR BAD_MAP version`) rather than converted — the product does not carry v2-to-v3 conversion.

Revision 7 (new file, written ahead of the firmware, same status as `safety.txt` at revision 3 and `map-v3.txt` at
revision 6). `xfer-events.txt` is the reference for the event block of `docs/30-usb-protocol.md` section 14
(`xfer-spec`): `subscribe on` will deliver `! TS <base64>` block lines instead of one `! INPUT` line per change
once `xfer-fw-codec`/`xfer-fw-stream` land. Unlike the other files here, it is **not** a request/response replay
transcript — there is no firmware session to record yet — so it uses a different, self-contained format: each case
pairs a decoded event list (`# decoded:` comments: header fields, then one line per event) with the block's exact
bytes (`bytes:`, hex) and the push line the device will send (`line:`, `! TS ` + base64 of those bytes). The format
itself (fields, LEB128, the one-bit/escape change encoding) is section 14.2; no CRC field (`docs/30-usb-protocol.md`
§14.1, decision X-D7: sequence-number-only loss detection, not the CRC-16 the `xfer-m1` PoC carried). Not added to
`check_golden.py`'s `FILES`/`FORMS`/`EVENTS` lists and not replayed by `sim/tests/golden.rs`; both happen once the
firmware implements the block encoder and `subscribe on` emits it, matching how `safety.txt` and `map-v3.txt` were
registered only once their commands existed in `runtime::Device`. `events.txt` (the current one-line-per-change
`! INPUT` format) is unchanged by this revision and stays the correct reference until that firmware lands.

Revision 7 addendum (`xfer-fw-codec`): the block codec now exists (`src/xfer/`: `BlockBuilder`, `StreamEncoder`,
reference `decode_block`/`decode_line`) and `xfer::tests::test_golden_*` checks `xfer-events.txt` against it in both
directions (decoded list -> bytes -> line, and line -> bytes -> decoded list). Four boundary cases were added
(`dt_leb_boundaries`, `pin_extremes_and_snapshots`, `time_64bit_and_big_lost`, `loss_only_end`); the original eight
cases are unchanged. The file is still not replayed against `subscribe on`; that waits for `xfer-fw-stream`.

Revision 8 (four new files, written ahead of the firmware, same status as `safety.txt` at revision 3,
`map-v3.txt` at revision 6 and `xfer-events.txt` at revision 7). `pfn-clk.txt`, `pfn-pwm.txt`,
`pfn-servo.txt` and `pfn-shift.txt` are the wire reference for the function-instance commands of
`docs/30-usb-protocol.md` section 16 (PFN-008 through PFN-012: clock output, PWM, servo, shift register
input and output). None of the `clk`/`pwm`/`servo`/`shift` verbs or the v3 map commands they depend on
(`map stage`/`map check`/`map commit`, see `map-v3.txt`) exist in the firmware yet, so these files are
**not** replayed and are **not** added to `check_golden.py`'s `FILES`/`FORMS`/coverage lists (those stay
v2-only until the firmware task that implements the pfn command set lands and can register them, matching
how `safety.txt`, `map-v3.txt` and `xfer-events.txt` were each registered only once their commands existed
in `runtime::Device`). Values follow the confirmed figures of `pfn-gate` (2026-12-13) and the per-kind
measurements of `pfn-s1`/`pfn-s2`/`pfn-s3`: clock output 0.5 Hz-30 MHz at `clk_sys` 150 MHz, PWM 50,000 duty
steps at 1 kHz, servo 500-2500 us default calibration range with 8 servos simultaneously independent, shift
register 1-512 bits (64 byte, the `pfn-gate` D3 reduction from the PoC's 1024-bit measurement). Two cases
are marked `# ASSUMPTION:` because the behaviour they describe was not directly measured on the bench
(continuous-rotation servo stop-point calibration, section 16.3 AC7; shift register change-notification
mode, section 16.4 AC6) — both are flagged as open verification gaps in section 16 of
`docs/30-usb-protocol.md` itself, not something this revision resolves.

Revision 9 (`vbus-fw-map`: the v3 map commands exist in the firmware, `map-v3.txt` is replayed and passes). Deliberate
changes, each made because the transcript contradicted the specification or a number the allocator decides:

* `map get` is `OK v=3 fn_count=<n> flags=... edge=...` (`docs/20-pin-map.md` section 5). The 68 `map get`
  responses of `map.txt`, `errors.txt`, `boundary.txt`, `reset.txt` and `safety.txt` were `OK v=2 flags=...`; they are
  now `OK v=3 fn_count=0 flags=...` (those cases never create a function instance). Nothing else in them changed. The
  eight DIO fields after `fn_count=<n>` were at this revision still the `map set` keys, so they pasted back into `map set` (R-M3). Superseded by revision 20: `map set` is removed and the fields are display-only.
* `map-v3.txt`, `caps fn`: the `pwm` row announces `pins=0x007fffff` (GP0-GP22), the pins of the hard PWM table of the
  allocator (`vbus_lib::reference::PWM_PINS`; GP26/GP27 are DIO pins that were not measured as PWM pins), not
  `0x0c7fffff`.
* `map-v3.txt`, `map usage`: `kind=spi left=3`, `kind=pwm left=8`, `buf_total=192`. `left` is what the allocator
  accepts next to the current map, bounded by the device's capacity of 8 function instances; the buffer is in KB
  (the allocator's unit, 192 KB for function instances) instead of the placeholders `left=1`/`left=23`/`buf_total=4096`.
* `map-v3.txt`, `ERR NO_RESOURCE`: the answer of four UARTs is `fn=uart1 resource=engine need=4 have=1
  reason=no_engine` (the fixed words of `docs/20-pin-map.md` section 7.3; a UART takes two of the three free state
  machines), not `fn=uart3 ... reason=pio_program_memory_full` (an internal word that is not in the table).
* `map-v3.txt`, `write`/`state`: `write 0x00000080 0x00000080` (`write` takes `<val> <mask>`) and `state` answers
  `OK in=0x00000000 out=0x00000000` (`docs/30-usb-protocol.md` section 11.4), instead of `write 0x00000080` and
  `OK out=0x00000000`.
* `map-v3.txt`, `map get` with `servo0` on GP7: `pd`/`edge` are `0x0c7fff7f` (GP7 is in no DIO mask while an instance
  owns it, `docs/20-pin-map.md` sections 5 and 6.2), instead of `0x0c7fffff`.

The `owner=fn.<id>` spelling of `ERR BAD_MAP` and `ERR OWNED_BY_FN` was kept as the transcript has it (the instance,
without its signal). The difference with the `<fn>.<signal>` spelling that `docs/20-pin-map.md` section 2.2/2.3 and
`docs/30-usb-protocol.md` section 11.5 used to write is resolved: the code emits `fn.<id>` (`fn.` plus the id of the
instance that owns the pin, no signal name), and both documents now say `owner=fn.<id>` too. The transcript is unchanged.

Revision 10 (`sync-hp-sim` + `vbus-fw-spi`). Two changes landed together:

**sync-hp-sim**: `sync.txt` is replayed against the firmware's PIO-latched sync commands and passes. The
file was a draft written ahead of the servo (`sync status`, `sync start_at`, `locked`/`holdover`, `~ sync_pulse marker`,
`~ advance tick=`) that the firmware does not implement yet, so it could not pass. It now holds the command layer the
firmware has (`sync arm/master/start/stop/disarm/count`, `sync master` default period, period range checked before the
state, `count` valid while acquiring/sending/stopped, pulses of a slave and of a master counted once they have fallen).
Deliberate changes:

* `sync count` answers `OK clocks=<n>`, the number of pulses the latch recorded since it started (the firmware's
  `SYNC_COUNT`), not a clock count.
* `sync stop` is valid from master ready and from sending and leaves a stopped master that needs `sync disarm` for a new
  cycle; `sync stop` from unsynced or acquiring is `ERR SYNC_STATE`.
* New directives `~ sync_pulse width=<ticks>` and `~ sync_train period=<ticks>|stop` (the draft's `~ sync_pulse
  [marker]` is replaced by an explicit width; `~ advance` stays in `us=`/`ns=`).
* The cases of the time map (`locked`, `holdover`, `sync status`, `sync start_at`, `ERR SYNC_START_PAST`) are not in the
  file: they are in the draft of commit `60159fe` and come back with the firmware task that wires the servo into the
  command layer, written against what that firmware answers. `timestamp.txt` is unchanged: the user timestamp is still
  the microsecond counter (`c=`, `p=0`) until the 64-bit tick event of the servo lands.
* New directive `~ clock_ppm=<n>` sets the offset of the device's clock; `sync.txt` ends with three cases that fix its effect
  on a master's pulse rate (the frequency difference between devices, the contract the servo's estimator will be written
  against). The pfn replays are skipped in the simulator's test run (`#[ignore]` with the reason) until the pfn command set
  is wired into the firmware; the servo cases above and the pfn replays are both released by firmware wiring tasks.

**vbus-fw-spi**: `spi.txt` is new; it was written together with
the firmware and replayed against it, so it needed no correction. `caps fn` of `map-v3.txt` announces the SPI row with
the range the controller enforces, `freq_hz_min=1000 freq_hz_max=18750000` (1 kHz to 18.75 MHz, `docs/30-usb-protocol.md`
section 13.4), instead of the placeholder `freq_hz_min=100000 freq_hz_max=20000000` (two lines; `docs/20-pin-map.md`
section 7.1 follows). The replay gained the directives `~ spi_target` and `~ expect_spi` (see "Directives"). The SPI
rounding rule differs from what a nearest-rate rule would give: 9 MHz is answered `hz=7500000`, not 9.375 MHz (the
controller never runs faster than asked, section 13.4).

Revision 11 (`sync-hp-fw-ts` + `vbus-fw-i2c` + `pfn-fw-pwm`). Three changes landed together:

**sync-hp-fw-ts**: the servo is wired into the command layer, events carry 64-bit tick times. Deliberate
changes, each made because the transcript contradicted the specification or the firmware that implements it:

* `caps` is `OK dio=<n> out=<n> in=<n> tick_hz=<n> pattern_tick_hz=<n> pattern=<n> ring=<n> sync_period_min=<n>
  sync_period_max=<n> feat=0x%08x evbuf=<n> warp_max=<n>` (`docs/30-usb-protocol.md` section 3.4 / 11.4), not `ts_res_ns= tick_ns=`;
  `feat=0x000001ff` (`FEAT_SYNC_START_AT` is bit 8). Only `version-info.txt` has `caps` lines.
* `ts get` rows are `in= t= k=` in ticks (see "Simulation model"), not `in= c= p= s=` in microseconds. Every `c=<us>`
  of `timestamp.txt` and `events.txt` became `t=<us * 150> k=0`; the cases have no sync lock. `ts get <max>` accepts
  1-63 (63 rows of 16 bytes fill one response), the old limit was 85 rows of 12 bytes; `boundary.txt` and `timestamp.txt`
  use 63/64 at the edge.
* `sync count` is gone: it answers `ERR UNKNOWN_CMD` (`errors.txt`). `sync status` (`OK state=<unsynced|acquiring|locked|
  holdover> gen=<n> freq_ppm=<+-d.dddd> residual_tick=<+-n> holdover_ms=<n> period_tick=<n> seen_tick=<n> start=...`) takes its binary id 0x64 and is valid in every
  state. New commands: `sync start_at <time> [once [<repeat>]|loop <repeat>]` (id 0x66; `ERR SYNC_STATE` unless locked,
  `ERR SYNC_START_PAST` for a time that is past or less than 1 ms ahead, then the pattern's own errors) and `sync period
  [<ticks>]` (id 0x67; reads or sets the period the servo expects, while unsynced only). New error name `SYNC_START_PAST`
  (the row of the error table above).
* `sync.txt` is rewritten around the servo: the cases of the command-layer state machine of revision 10 are kept with
  `sync status` where they asserted `sync count`; the cases of the time map (`locked`, `holdover`, `unsynced` after the
  guarantee, re-lock without a command, `gen`, `freq_ppm` under `~ clock_ppm`, the width rejection, events with `k=1`
  and `k=2`, `sync start_at`) are new, recorded from the firmware after the numbers were checked against the model
  (an exact master clock, 150 ticks per us). `holdover_ms` counts from the last pulse the servo used, so it is one
  period more than the time since `~ sync_train stop`. The master-clock-rate cases of revision 10 (`sync count` of a
  master with `clock_ppm`) moved to the simulator's own tests (`sim/tests/sim.rs`, `Sim::sync_pulses_latched`).
* `help` lists 25 lines (`sync` is two lines: the verbs and `status|period|start_at`).

**vbus-fw-i2c**: `i2c.txt` is new; it was written together with the firmware and replayed against it, so it needed no
correction. `caps fn` and `map usage` of `map-v3.txt` announce the I2C row (`kind=i2c ver=1 signals=sda,scl ...
freq_hz_min=10000 freq_hz_max=1000000 addr_min=8 addr_max=119 xfer_max=128`): `count=2` becomes `count=3` and the three
cases that show it gain the `i2c` line (`left=1` on the empty map: each I2C bus has its own 14-word program copy, so a
second one does not fit the 24 words of PIO2's slot; `docs/20-pin-map.md` section 7.1 follows). The replay gained the
directives `~ i2c_target`, `~ i2c_fault` and `~ expect_i2c` (see "Directives"), and the error table gained the rows
`NAK`, `TIMEOUT`, `BUS_STUCK` and `ARB_LOST`. The rounding rule is the SPI one: the clock is the nearest divider at or
below the request (123456 Hz is answered `hz=123444`).

**pfn-fw-pwm**: `pfn-pwm.txt` and `pfn-servo.txt` were
rewritten with the firmware and are replayed against it (they leave `PENDING_FIRMWARE`; `pfn-clk.txt` and
`pfn-shift.txt` stay pending). Each case now holds its own map (`map stage` / `map commit`), because cases are
independent. Corrections the firmware made necessary, each because the transcript contradicted the specification or
arithmetic: (1) `pwm set ... duty_pct=50` at 1 kHz answers `actual=50 error=0`, not `actual=50.002 error=0.002`: 25 000 of
50 000 steps is exactly 50 %; the answer gained ` freq_hz=<actual>`, the frequency the divider really makes.
(2) The `kind=pwm_pio` case (a PIO fallback that cannot reach 100 %) is dropped: the firmware has no `pwm_pio` driver.
(3) `pwm stop` is immediate: the old comment "without cutting a pulse mid-cycle" described a wait for the wrap that the
firmware does not do (a disabled slice drives Low at once, which is also what the failsafe needs). (4) `pwm start` and
`servo start` do not answer an event; a speed-limited move ends with `! SERVO_DONE fn=<id>`, which appears after the
`~ advance` that reaches the target (a command takes no time). (5) `servo set` starts the servo (the old transcript
showed `running=1` after a `set`; `pwm set` does not start). (6) The continuous-rotation case (`servo set fan0
speed_pct=50`) is `ERR BAD_PARAM`: it was never measured on a bench and is not implemented. (7) The same-slice case
uses the map key the firmware reads, `period_ns`, and the error item the map check prints today (`fn=` `code=` `reason=`
`pin=` `sig=`; docs/20-pin-map.md section 7.3 describes a longer item with `kind=` `resource=` `with=`, which is open).
(8) GP5 and GP21 are one channel (`same_channel`), not two channels of one slice. `map-v3.txt` follows the new `caps fn`
(`freq_hz_min=9`, the real lower end of the built-in PWM, and a `kind=servo` row) and `map usage` (a `kind=servo` row).
The replay gained the directives `~ expect_pwm` and `~ expect_pwm_aligned` (see "Directives").

Revision 12 (`pfn-fw-clock`). `pfn-clk.txt` was rewritten with the firmware and is replayed against it (it leaves
`PENDING_FIRMWARE`; `pfn-shift.txt` stays pending). Each case holds its own map. Corrections the firmware made
necessary, each because the transcript contradicted the specification or arithmetic: (1) the answer has the form
`requested=<f> actual=<f> error_ppm=<p> jitter_cycles=<n>` with `actual` in Hz to 3 decimals (trimmed) and the error
in ppm to 2 decimals; the old `actual=32767.99 error_ppm=-0.02` for the fractional 32.768 kHz is `actual=32768
error_ppm=0` (a 125-tick program at divider 9375/256 makes it exactly). (2) `clk start` of a `kind=clk` instance
with `pulses=` is `ERR BAD_PARAM` (the old comment said it ignores the count), and a `kind=clk_count` instance
without one is too. (3) `clk stop` answers at once and the pin falls after the pulse in progress (the old text
described a blocking stop); `clk state` says `running=0` from the stop. (4) The `clk_gpout` case is dropped: the
firmware has no driver for it (`ERR NO_RESOURCE`). (5) `phase_deg` takes one value per instance in 0..360. The
replay gained the directives `~ expect_clk` and `~ expect_clk_aligned`. `map-v3.txt` follows the new `caps fn`
(two rows, `kind=clk` and `kind=clk_count`) and `map usage` (two rows); the file had also been left with three
contradicting `caps fn` cases and a `count=3` that the firmware had not answered since revision 11, so its replay
failed before this revision: the cases are one again (`count=6`).

Revision 12 (`xfer-fw-stream`: `subscribe on` delivers `! TS` blocks, `stream.txt` is new and replayed). Deliberate
changes:

* `events.txt` lost the twelve `INPUT` cases and `PATTERN_DONE and INPUT interleave in time order`: the one-line-per-
  change `! INPUT` format no longer exists (`EVT_INPUT_CHANGE` 0x80 is reserved). Their ground is covered by
  `stream.txt` (edge mask, output pins, polarity, a new map, ordering with other events, repeated levels) in the block
  format. One difference is on purpose: a block holds the logical levels of the **captured** pins only (`edge` pins
  that are inputs), not all input pins.
* `timestamp.txt`: `subscribe off` of a running stream answers `< ! TS EgAAAAAAAAAA` (an empty block with `END`) ahead of
  the `OK`; `boundary.txt`: the two R-E3 cases that showed `! INPUT` now show the stream's line after the 2 ms timer.
* The replay gained `~ stream_loss` and `~ host_read` (see "Directives") and `check_golden.py` the independent decoder
  of the `! TS` lines (`FILES` stays v2-only; `stream.txt` is checked by its own pass). The `EVENTS` coverage list
  names `TS` instead of `INPUT`.
* The `GET_XFER_DIAG` command (0x45, `xfer diag`) is covered in `stream.txt`.

Revision 12 (`vbus-fw-seq`). `seq.txt` was written together with the firmware and is replayed against it (it needs no
new directive). The simulator now polls the device at the instant an on-board sequence has work again (a wait that
ends, a step that is ready, a wait for a pin at least every millisecond), as the real superloop that turns over
continuously does, instead of only at the end of an `~ advance`: a sequence's waits end at their time and its events
carry it. `~ in=` and the other directives poll at the current instant as before, so a sequence waiting for a pin sees
the new level at that instant. A transfer still takes no simulated time.

Revision 13 (`vbus-fw-burst`: `bus burst`, `burst.txt` is new and replayed). Deliberate changes:

* `burst.txt` was written together with the firmware. Its `! BD` lines are what the firmware sent in the replay; they
  are not taken on trust: `~ expect_burst` judges them with the firmware's reference receiver and compares the data,
  and `check_golden.py` decodes every one of them with a decoder of its own (block layout, numbers, offsets, the
  pattern data).
* `caps fn` in `map-v3.txt`: the `spi` and `i2c` rows end with `burst_buf=8192`, the capacity of the on-board burst
  buffer (SPEC-P3-BURST-001 AC2).
* The replay gained `~ burst_drop` and `~ expect_burst`, `reply=pattern:<n>` for `~ spi_target`, and `open=` /
  `burst_words=` for `~ expect_spi` (see "Directives"). `~ host_read 0` now also keeps the blocks of a burst on the
  device. The simulator polls the device at the instant a burst has work again, like it does for a sequence.
* `BUS_BURST` is command 0xE0 and `EVT_BURST_DONE` event 0x8B (`docs/30-usb-protocol.md` sections 3 and 13.6a).
Revision 13 (`pfn-fw-shift`). `pfn-shift.txt` was rewritten with the firmware and is replayed against it (it was a
stub written ahead of it at revision 8, with the verbs `get/set/start/read/update` only). The grammar of the file is
the one of docs/30 sections 16.4 and 16.5: the configuration moved out of the map into `shift cfg` (the map carries
the pins, `period_ns` and `autostart` only, like the clock output), the 512-bit limit and the shadow answer
(`source=shadow`) stay, `shift stop` and `shift cfg` are new, `t` is in ticks of 150 MHz (docs/30 section 15.5) and
the first stable state of a change notification is told with every bit marked. The replay gained `~ shift_part` and
`~ expect_shift` (see "Directives"); the simulator's `PENDING_FIRMWARE` list of files that stay red until the
firmware catches up is empty now, so the test that guarded it is gone. The change notification of section 16.4 AC6 is
**not measured on the bench** (pfn-s3 did not exercise it): the case pins the simulator's model of it and says so.

`pfn-fw-shift`, rework (still revision 13). `caps fn` became paged so the three shift register rows fit: the answer is
` count=<rows of this page>`, ` next=<index>` while kinds are left, and `caps fn <from>` starts at kind `from`
(`ERR BAD_PARAM` past the last one). `map-v3.txt` follows: the first page has seven rows and `next=7`, `caps fn 7`
has `shift_in_per` (the one row with `time=pio tick_ns=6`) and `shift_out`, and `map usage` has nine rows. `shift read`
adds ` fault=hw` to its header after the hardware stopped a periodic capture; the simulator cannot fail a capture, so
that case is a unit test of the firmware (`shiftcmd`), not a golden case.

Revision 14 (`vbus-sim`; follows Revision 13 of `vbus-fw-burst` and `pfn-fw-shift`). `bus-sim.txt` was added with the simulator's fault injection. New directive keys: `crc=<group>` and
`crc_error=<0|1>` of `~ i2c_target` and `~ spi_target` (a CRC-8 byte after every group of a reply, and a wrong one), `delay_bits=<n>`
of `~ spi_target` (a reply that starts late), `safe_states=<n>` of `~ expect_spi`. The firmware was not changed: a wrong CRC is
moved to the host like any other data, the check of it is the host's.

Revision 15 (`vbus-fw-uart`; follows Revision 14). `uart.txt` was added, written together with the firmware (the UART controller of
`docs/30-usb-protocol.md` section 13.5) and replayed against it. New directives: `~ uart_peer`, `~ uart_rx` and `~ expect_uart` (see "Directives").
New status names `OUT_OF_RANGE` (0x2A: a baud rate or a frame format `uart cfg` does not support) and `FRAMING` (0x2B: the `err=FRAMING` word of a
`! UART_RX` event; no command answers it) joined the error table. New events `! UART_RX` and `! UART_TX_DONE`. `map-v3.txt` follows the `uart` row
of `caps fn` (the second page has four rows, `caps fn 10` is the first refused start) and of `map usage` (ten rows; a UART fits next to an SPI
instance, 13 + 11 = the 24 words of PIO2's slot, so `uart left=1` stays). The UART programs were measured (transmitter 4 words, receiver 9), which
changed the verdict of the budget document for SPI + UART from "does not fit" to "fits to the word" (`docs/130-pio-budget.md` section 12.2).

Revision 16 (`pfn-fw-shift-ts-push`, SPEC-P3-SHIFT-002 AC3; follows Revision 15 of `vbus-fw-uart`). `pfn-shift.txt` gained five cases (`shift_samples_ride_the_event_stream`, `shift_stream_tells_the_lost_periods_and_cuts_a_block_where_it_is_full`, `shift_stream_waits_while_the_host_does_not_read`, `shift_stream_stops_with_subscribe_off`, `shift_stream_does_not_carry_a_notify_mode_capture`): while `subscribe on` runs, the samples of a periodic input are `< ! TS <base64>` lines whose block is a shift block (first byte 0x20, docs/30 section 14.12) and `shift read` answers `ERR BUSY`. The `! TS` lines of these cases were checked with an independent decoder (a Python reading of the layout of section 14.12) as well as the firmware's, and `sim/tests/golden.rs` decodes every one of them (`xfer::shift_push::decode_line`; the `END` block of the pins with `xfer::decode_line`) and checks the numbers run without a gap. `stream.txt` and the pin blocks are unchanged. No new directive.

Revision 17 (`pfn-sim`, SPEC-P3-PFNSIM-004 .. -008; follows Revision 16). `pfn-sim.txt` was added: the simulator's error injection and its two test builds. New directives `~ fault map_no_resource` / `map_bad_map` / `map_busy` (an armed `ERR NO_RESOURCE` / `ERR BAD_MAP` / `ERR BUSY` for the next map check or commit; built by the allocator's own formatting code, so the form is the real one) and `~ build [unknown_kind] [proto=<n>]` (a device with the kind `x_unknown`, and a device that reports another protocol version; the first step of a case). The firmware changed only behind the `sim-hooks` feature, which the firmware image never enables (the unknown kind, the armed errors), and by one field, `DeviceInfo::proto_version`, which is `PROTO_VERSION` on the device; no existing transcript changed. `pfn-sim.txt` was added to `GOLDEN_FILES` of `sim/tests/golden.rs` (24 files) and to the file-layout table above; the other pfn transcripts (`map-v3`, `pfn-clk`, `pfn-pwm`, `pfn-servo`, `pfn-shift`) were already replayed without an `#[ignore]` and are unchanged.

Revision 18 (`sync-hp-fw-out-start`, SYNC-007; follows Revision 17). `sync.txt` gained six cases for `sync start_at`, whose start is now made by the PIO and not by the superloop (`docs/30-usb-protocol.md` section 10.4, `docs/40-pio-design.md` section 4.8): `ERR SYNC_START_PAST` when the sync pulse that has to carry the time is behind now or less than 1 ms ahead although the time itself is further ahead (period 10 ms); `ERR BAD_PARAM` for a time further away than the trigger's 32-bit pulse counter reaches; a start on a pulse plus a delay (62 ms = pulse 61 plus 149995 ticks); a second `sync start_at` replacing the waiting one; while a start waits, `pattern run`, `pattern add` and `write` answer `ERR BUSY` and `pattern status` says `loaded` until the output starts (`pattern stop` cancels it); and a slave whose clock is 100 ppm fast starting at the right true time, which only holds when the delay is converted by the estimated rate. No new directive. The existing `sync start_at` cases are unchanged: the output starts when the master's pulse train reaches the time, now in the same microsecond the time names. `pattern.txt` and the step timing of R-PT5 are unchanged: the output state machine runs at clk_sys / 1 now and keeps `hold_ticks x 200 ns + 133 ns` (30 cycles per tick, 20 cycles of overhead).

Revision 19 (`sync-hp-fw-out-warp`, SYNC-008, SPEC-P3-WARP-001 .. -006; follows Revision 18). The slave converts the step lengths of a pattern started by `sync start_at` to its own clock (`docs/30-usb-protocol.md` section 10.10, `docs/40-pio-design.md` section 4.9). `caps` ends with `warp_max=<n>` (`warp_max_duration_ticks`, 1500000000 = 10 s at 150 MHz) and the binary `GET_CAPS` payload is 36 bytes; the four `caps` lines of `version-info.txt` changed by that key and nothing else. `sync.txt` gained one case: a slave whose clock is 100 ppm fast starts a two-step pattern of 1 s a step on the pulse that carries 6.59 s and changes to the second step at 7.590000133 s of true time (the master's step length) and not 100 us early. The simulator's pattern clock follows the device's `clock_ppm` since this revision (a step of `n` ns lasts `n / (1 + ppm)` of true time; zero offset is unchanged), so no existing transcript, which runs patterns only at a zero offset, changed. `pattern.txt` and the step timing of R-PT5 are unchanged: an immediate `pattern run` is not converted. No new directive.

Revision 20 (`dio-wire-align`, R-095: the text command `map set` is removed from the firmware). `map set` in any form (8 keys, a hex word, a single `dir=`, no argument) now answers `ERR UNKNOWN_CMD`; the only way to apply a map over the text protocol is `map stage count=<N>` / `map stage row=<i> of=<N> data=...`, optionally `map check`, then `map commit`. `map commit` has the semantics `map set` had (RAM only, `ERR BUSY` while a pattern runs, pattern engine to Idle and timestamps disarmed, error order BUSY, invalid map, group checks; `ERR FAILSAFE` while latched). The binary `SET_MAP` (0x10, 32 bytes) is unchanged. The eight DIO fields of `map get` stay but are display-only: they can no longer be pasted back. Transcript changes: `map.txt` and the other files that applied a map with `map set` now use `map stage` / `map commit` (compact per-pin syntax `GP<n>=dir=out|in,def=,invert=,pull=up|down|none,edge=`), `map.txt` gained cases that `map set` answers `ERR UNKNOWN_CMD`, the `help` text lists `map get|save|default|stage|check|commit|usage`, and the failures that the single `map set` reported as `ERR BAD_MAP` are the `ERR BAD_MAP <word>` of the staged parser (`pins`, `excl`; `errors.txt`, `reset.txt`, `safety.txt`). The mentions of `map set` in revisions 6 and 9 above describe the state at those revisions.

Revision 21 (`p4-dio-help-full`, R-104 plan A; `p4-dio-instance-enum`, R-122 plan B, PFN-004 AC4). `help` lists every command: the 25 lines of before keep their wording and relative order, and 11 lines are added (`caps fn`, `map fn`, `xfer diag`, `bus`, `spi`, `i2c`, `uart`, `pwm`, `servo`, `clk`, `shift`), so the three `help` replies of `reset.txt` (`help`, `HELP`, `Help`) are `OK count=36` and 36 lines (the answer is 2626 bytes, inside the 4096-byte text response buffer). The new text command `map fn [<from>]` (binary 0x19 `MAP_FN`, `docs/30-usb-protocol.md` section 11.4a) lists the function instances: `OK count=<n> [next=<m>]` and one row `  fn=<id> kind=<kind> <signal>=GP<n>... running=<0|1>` per instance, paged like `caps fn`; `map get` is unchanged (one line). `map-v3.txt` gained four cases for it (no instance and `map fn 0`; three instances of three kinds, one running, and `map get` as one line with `fn_count=3`; `<from>` 0, 2, 3, 255, 256 and a surplus token; the list after a refused commit, a forced removal and a full removal). No other transcript changed except the `fw_commit` stamp.

Revision 22 (`p5-dio-fn-readback`, R-159). `map fn` rows end with the settings of the map that the kind has (or that are stored with a non-default value), after `running=<0|1>`: `autostart=<0|1>`, `period_ns=<n>`, `buf=<kb>` in this order (`docs/30-usb-protocol.md` section 11.4a). A key is written when the kind has the setting or when the stored value is not the default (`autostart=1`, a non-zero `period_ns` or `buf`), so nothing `map stage` stored is hidden. They are the stored values (an unset `period_ns` or `buf` is `0`), so a row pasted back into `map stage` is the same instance for every kind. `map-v3.txt`: the rows of the four `map fn` cases of revision 21 changed (`pwm0` ends `autostart=0 period_ns=0`, `uart0` `buf=0`, `servo0` `autostart=1 period_ns=0`), and two cases were added (five instances of four kinds, the settings read back, the rows pasted back into `map stage` and committed as `unchanged` without `force`, then removed; and a `spi` holding `period_ns=100`, a `pwm` holding `buf=4` and a `uart` holding `autostart=1`, which `map fn` lists although the kind does not have the setting, pasted back as `unchanged`). No other transcript changed except the `fw_commit` stamp.
