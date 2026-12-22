# GUI real-device check on a Mac (`hw-verify-mac`)

A checklist for the manual pass of the GUI (`tcapi-tools/gui`) on a Mac with a
real Tcapi-DIO, for the dio main wire (`proto=2`: times in ticks, `! TS` event
blocks, sync status, map v3). Nothing here has been run: the container has no
USB device, and a real device is only used when the user says so. Every item
is a check box; the pass is done when all are ticked, and a failed item gets
the command log lines that show it.

**Status: not run.** The real-device pass is managed by the handoff tasks `p4-hw-mac-gui`,
`p4-hw-mac-vscode`, `p4-hw-raspi-host` and `p4-hw-reverify-dio`; the longer checklist with
screen names and expected values is [hw-verify-mac-p4.md](hw-verify-mac-p4.md).

Set-up: one Tcapi-DIO with the firmware of `protocol/golden` (`version` says
`proto=2`), a second one for the sync items, jumper wires between outputs and
inputs for the timestamp items. Start with `npm run tauri dev` (macOS), not
the browser mock.

## 1. Connect and capabilities (HOST-009 AC1, AC4)

- [ ] The device list shows the unit; a unit with old firmware (old `ts`
      format, no `tick_hz` in `caps`) is refused with a clear error.
- [ ] After connecting, the device card shows `tick 150 MHz` and
      `step clock 5 MHz`; the status bar shows `step clock 5 MHz`.
- [ ] The command log shows `caps` with `tick_hz=` and `pattern_tick_hz=`, and
      no line with `ts_res_ns` or `tick_ns` in the caps answer.
- [ ] `map get` shows `v=3 fn_count=<n>` and the Pin Map tab shows
      `fn_count <n>`.

## 2. Event stream (HOST-009 AC2)

- [ ] `subscribe on` goes out at connect; toggling an input pin moves the
      GPIO Monitor and the waveform (the log shows `! TS <base64>` lines).
- [ ] Toggling an input faster than the 2 ms block timer (a signal
      generator, 10 kHz or more) still draws every edge.
- [ ] A pin outside the map's edge mask draws no edges, and an input pin
      that is in the mask keeps drawing them.
- [ ] The status bar shows the time base of the events (`time local`, and
      `time global` while the sync servo is locked).
- [ ] If the host cannot keep up (heavy load), the "Input events were lost"
      banner appears with the number of events and stays until dismissed.

## 3. Timestamps (HOST-009 AC2)

- [ ] Timestamp tab, Arm: the log shows `subscribe off` then `ts arm ...`;
      the note about paused live events appears. Disarm: `ts disarm` then
      `subscribe on`, and the waveform moves again.
- [ ] Capture shows rows with `ticks`, `kind` and `ns`; with no sync lock
      every row is `local`, and `ns` equals `ticks` / 150 MHz.
- [ ] Export CSV has the header `idx,inputs,time_ticks,time_kind,timestamp_ns`
      and Export JSON has `time_ticks` and `time_kind` per event; neither has
      `raw_count`, `raw_phase`, `sync_active` or `reconciled`.
- [ ] A burst of more than 63 events is captured completely (the log shows
      `ts get 63` repeated).

## 4. Sync panel, two devices (HOST-009 AC3)

- [ ] Unit A: Sync tab, Master, Start. The tab shows state `acquiring`, then
      `locked` after about 33 ms; `gen`, `freq_ppm`, `residual_tick`,
      `holdover_ms`, `period_tick`, `seen_tick` and `start` are all shown
      and match `sync status` in the command log.
- [ ] Unit B (second GUI instance or a second connection in turn): Arm
      (slave) with the sync line of A connected. It goes `acquiring` then
      `locked`, with `seen_tick` equal to `period_tick` (150000 by default).
- [ ] Stop on A: B goes `holdover` with `holdover_ms` growing, then
      `unsynced` about 222 ms after the last pulse.
- [ ] Timestamp on B while locked: rows are `global`; while holding over
      they are `holdover`.
- [ ] A command in the wrong state (Start without Master) shows the device's
      `ERR SYNC_STATE` in the panel and leaves the status as it was.
- [ ] A period outside 1000..1500000000 is refused by the field before it is
      sent; `Set period` while unsynced answers the period now in effect.
- [ ] If a `sync start_at` was dropped, `start_reason` appears as the ninth
      item (run `sync start_at` from the console to provoke it).

## 5. Map v3 (HOST-009 AC6)

- [ ] Pin Map tab, Apply: the log shows `map stage count=..`, the rows,
      `map check`, `map commit` in that order, and never `map set`.
- [ ] Functions tab: the kinds from `caps fn` are listed with `left` from
      `map usage`.
- [ ] Apply map.toml... with a v3 file that has a pwm and a servo instance:
      each instance is listed with `state=added`; `fn_count` becomes 2.
- [ ] The same file again: `state=unchanged`.
- [ ] A file with a pin used twice: `map check` is refused, no `map commit`
      is sent, and every `pin=<n> owner=fn.<id>` line is shown, in order,
      in the Functions tab and in the command log.
- [ ] A file that needs more engines than the device has: the
      `ERR NO_RESOURCE` lines (`fn= resource= need= have= reason=`) are all
      shown.
- [ ] A `version = 2` file is refused with `file:line: unsupported version`
      and nothing is staged.
- [ ] With a running servo (`autostart=true`): a changed file is refused with
      `ERR BUSY fn=<id>`; the same file with `force` checked is applied and
      the servo is `state=changed`.
- [ ] Pin Map tab with function instances present: the warning that Apply
      removes the instances is shown.

## 6. Pin functions (HOST-009 AC6)

- [ ] pwm instance: Set (freq 1000 Hz, duty 25 %) answers
      `requested= actual=`; Start puts the waveform on the pin (scope or
      logic analyzer, 1 kHz, 25 %); State shows `running`; Stop makes the pad
      Low.
- [ ] servo instance: Set (angle 90 or pulse 1500 us), Start, Stop; the
      servo holds the position while running.
- [ ] clk instance: Set (freq 1 MHz), Start, Stop; the frequency is on the
      analyzer.
- [ ] An instance id that is not in the map is refused with `ERR BAD_PARAM
      fn=<id>` in the panel.
- [ ] A digital write to a pin an instance owns is refused with
      `ERR OWNED_BY_FN owner=fn.<id>` (console: `write 0x... 0x...`).

## 7. Function instance editor and bus panels (SPEC-P5-GUIFN-001..009)

Needs one DIO. For the bus panels wire a loopback or a known device (uart: TX to RX; i2c: any device; spi: MISO to MOSI).

- [ ] Functions tab: before `map fn` is read the editor and Apply are disabled.
- [ ] Add a `pwm` instance on a free pin, Apply (stage, check, commit). The instance table shows it; the pin is
      claimed. Removing it and applying frees the pin.
- [ ] A pin conflict between two instances is flagged before Apply; a diagnostic from the device
      (`ERR BAD_MAP`, `ERR NO_RESOURCE`, `ERR BUSY fn=...`) is shown unchanged in the result area, and the
      instance it names is marked.
- [ ] Click a spi/i2c/uart row in the Functions tab: the Buses tab opens with that card highlighted.
- [ ] spi: Set (mode 0, hz 1000000) shows the rounded hz; xfer `tx=9f00 rx=3` shows the bytes in hex
      (with MISO to MOSI the bytes loop back); `tx=9g` is refused with a hint.
- [ ] i2c: scan lists responding addresses (or 0 found); read/write_read show hex; a missing device shows a NAK
      sentence (not key=value, R-163); an address outside 7 bits is refused.
- [ ] uart: set baud 115200, rx on, send `48656c6c6f` with TX to RX: 5 bytes queued, `TX done`, the receive
      area shows `48 65 6c 6c 6f`; Clear empties it; lost/framing counters are shown when non-zero.

## 8. Regression of the earlier GUI

- [ ] Output tab, Pattern tab (hold shown as `N ticks (M ns)`, 200 ns per
      tick), Safety tab, Pin Map editing and Save to Flash work as before.
- [ ] Disconnect and reconnect leave no stale state (sync status, functions,
      loss banner are cleared).

## Old-wire words in docs

A grep of `docs/` for the words of the old wire (`ts_res_ns`, `tick_ns`, `raw_count`, `raw_phase`,
`sync_active`, `reconciled`, `reconcile`) must find nothing except the negative checks of this file and
of [hw-verify-mac-p4.md](hw-verify-mac-p4.md), where the sentence says the word must **not** appear
(for example "no line with `ts_res_ns`", "no `raw_phase`"). Those lines are intended; do not remove them.
