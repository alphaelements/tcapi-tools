# Hardware verification on the Mac: GUI and VS Code extension (P4 wire)

This is the checklist for the checks that need a real Tcapi-DIO and a Mac: the Tauri GUI
(`gui/`) and the VS Code extension (`tcapi-vscode`) against the P4 main wire. The container
runs the golden replays, the simulator end-to-end tests (`scripts/sim-e2e.sh`) and the unit
tests; it cannot reach a USB device or a screen, so what is below is left to a person at a Mac.
Requirement ids: HOST-009 (GUI, AC5 is this document), HOST-011 (VS Code), HOST-017 (AC4).

**Status: not run.** No real device has been used for any item below. The real-device work is
managed by the handoff tasks `p4-hw-mac-gui` (GUI on the Mac), `p4-hw-mac-vscode` (VS Code
extension on the Mac), `p4-hw-raspi-host` (host tools against the Raspberry Pi bench) and
`p4-hw-reverify-dio` (re-check of the dio side); results are written back here when they are done.

**Old-wire words**: this document names `ts_res_ns`, `tick_ns`, `raw_count`, `raw_phase`,
`sync_active` and `reconciled` only in sentences that say they must be **absent**. That is the one
intended exception to the old-word grep of `docs/` (see [Old-wire words in docs](#old-wire-words-in-docs)
of `gui-hw-verify-mac.md`).

Nothing here is run by the automated test suites. Do the checks in order; write the result in
the box of each item and the summary table at the end.

## 1. Before you start (Mac side)

### 1.1 Devices

| What | Needed for | Notes |
|------|------------|-------|
| 1 Tcapi-DIO ("dio-a") | every item | USB cable to the Mac. Firmware with the P4 main wire (`version` answers `proto=2`; `caps` has `tick_hz=150000000`). Flash it as in [firmware-update.md](firmware-update.md) if `caps` has no `tick_hz` |
| A second Tcapi-DIO ("dio-b") | GUI-8, VSC-2 (sync between two devices) | USB cable to the Mac |
| Jumper wire GP0 to GP4 on dio-a | GUI-9, GUI-10, VSC-3, VSC-4, VSC-8 | A pattern on GP0 then makes edges on GP4 |
| Jumper wire GP28 to GP28 (and ground) of dio-a and dio-b | GUI-8, VSC-2 | The sync bus of every device is GP28 |
| Oscilloscope or logic analyser on GP7 (optional) | GUI-6 | Without it, wire GP7 of dio-a to GP5 of dio-b and read the edges with dio-b |
| Debugprobe | not needed | Only for flashing the firmware; do not connect it for these checks |

Do not use a device that drives anything else: the checks set outputs, run PWM on GP7 and a
pattern on GP0.

### 1.2 Software

1. Pull the branch under test in `tcapi-tools` and `tcapi-vscode` (both at the commit the
   reviewer names). Use the Mac's own `node_modules`, `target/` and `.venv/`: do **not** copy
   them from the container.
2. GUI: `cd gui && npm ci && npm run tauri dev` (or `npm run tauri build` and open the built
   application). It must start without a console error before any item is done.
3. VS Code extension: `cd tcapi-vscode && npm ci && npm run build`. Then either press F5 in
   VS Code with the folder open ("Run Extension"), or `npm run package` and install the
   `.vsix` ("Extensions: Install from VSIX"). Open the Tcapi panel from the Command Palette.
4. In a terminal, `tcapi list` (the CLI) shows the device(s), so a missing cable or the
   `dialout`-style permission is found before the GUI is blamed.

### 1.3 How to read an item

Each item has the same six parts: **Basis** (the requirement acceptance criterion), **Precondition**,
**Steps**, **Expected** (values and key names are those of the dio documents and golden files:
`docs/30-usb-protocol.md`, `protocol/golden/*.txt` of tcapi-dio), and **Result** (tick one box and
write what you saw if it failed).

Screen names: the names in bold below are the tab and panel titles in the sources
(`gui/src/App.tsx` and `gui/src/components/*` for the GUI; `webview/src/panelLayout.ts` and
`webview/src/components/*` of tcapi-vscode for the extension). If a screen shows another name,
write it in the Notes line and do not fail the item for the name alone. Failing is for a value,
a missing information or a wrong behaviour.

### 1.4 What "hw-verify-mac" means

The handoff label `hw-verify-mac` marks a check that only a person at a Mac with real hardware
can do. Do these checks only with the real devices; record anything you could not do as "not
done" in the summary, never as pass.

## 2. GUI (HOST-009)

Start the GUI, connect to dio-a (its "Devices" panel lists it) and keep the log panel open: it shows
the commands the GUI sends.

### GUI-1 Connection and capabilities

- **Basis**: HOST-009 AC1 (the application runs on the new SDK), AC4.
- **Precondition**: dio-a connected, nothing else open on its serial port.
- **Steps**: 1. Select dio-a and connect. 2. Look at the connected device card in the **Devices** panel (left side): its info rows `proto`, `pins`, `tick`, `step clock` and `pattern`.
- **Expected**: the connection succeeds. The version shows protocol 2. The time base is shown as
  `tick_hz` = 150000000 and pattern tick 5000000 Hz; `dio` = 25. No error mentions
  `ts_res_ns`, `unsupported firmware` or `UNKNOWN_CMD`.
- **Result**: [ ] Pass  [ ] Fail   Notes:

### GUI-2 Map v3 display

- **Basis**: HOST-009 AC6 (map v3 display).
- **Precondition**: GUI-1 done; power-on map (no instances).
- **Steps**: open the **Pin Map** tab (right dock); read the map from the device.
- **Expected**: the log shows `map get`; the answer has `v=3` and `fn_count=0`; the 25 channels
  ch0 to ch24 (GP0 to GP22, GP26, GP27) are inputs with pull-down and edge events (the default map:
  `dir=0x00000000 pd=0x0c7fffff edge=0x0c7fffff`).
- **Result**: [ ] Pass  [ ] Fail   Notes:

### GUI-3 Map edit and apply goes through stage, check, commit

- **Basis**: HOST-009 AC6 (apply by the R-095 path).
- **Precondition**: GUI-2 done.
- **Steps**: 1. In the map editor make GP0 an output (default level 0). 2. Add a function
  instance `pwm0` of kind `pwm` on GP7. 3. Apply.
- **Expected**: the log shows, in this order, `map stage count=...`, `map stage row=...`, `map check`,
  `map commit`; there is **no** `map set`. After the apply `map get` shows `fn_count=1`; the map
  view shows GP7 as owned by `pwm0`; the apply result lists `fn=pwm0 state=added`.
- **Result**: [ ] Pass  [ ] Fail   Notes:

### GUI-4 A refused map shows every conflicting pin (ERR BAD_MAP)

- **Basis**: HOST-009 AC6 (continuation lines of `ERR BAD_MAP`).
- **Precondition**: GUI-3 done (pwm0 on GP7 is applied).
- **Steps**: build a map with three PWM instances where `pwm0` is on GP7, `pwm1` on GP7 and GP8,
  and `pwm2` on GP8 (a pin used twice). Apply.
- **Expected**: the apply is refused at `map check`; nothing is committed (`map get` still says
  `fn_count=1`). The screen shows `BAD_MAP` and **both** continuation lines, in order:
  `pin=7 owner=fn.pwm0` and `pin=8 owner=fn.pwm1` (golden `map-v3.txt`: "map check reports every
  conflicting pin in one response").
- **Result**: [ ] Pass  [ ] Fail   Notes:

### GUI-5 A map that needs too much shows ERR NO_RESOURCE

- **Basis**: HOST-009 AC6 (continuation lines of `ERR NO_RESOURCE`).
- **Precondition**: GUI-3 done.
- **Steps**: build one map with an I2C, an SPI, a UART, a `clk` and a `shift_out` instance
  (any pins that are free and do not repeat) and apply.
- **Expected**: refused at `map check` or `map commit`; nothing changes. The screen shows
  `NO_RESOURCE` and at least one continuation line of the form
  `fn=<id> resource=engine need=<n> have=<m> reason=<word>` (golden: `fn=uart1 resource=engine need=4
  have=1 reason=no_engine`). The numbers and the reason depend on the PIO the device has left;
  the keys `fn`, `resource`, `need`, `have`, `reason` must all be shown.
- **Result**: [ ] Pass  [ ] Fail   Notes:

### GUI-6 Function instance: set, start, stop

- **Basis**: HOST-009 AC6 (pin functions).
- **Precondition**: `pwm0` on GP7 applied (GUI-3). Scope or logic analyser on GP7, or GP7 of
  dio-a wired to GP5 of dio-b.
- **Steps**: 1. Open the **Functions** tab (right dock) and pick kind `pwm`, id 0. 2. Set 1000 Hz,
  duty 50 %. 3. Start. 4. Read its state. 5. Change to 2000 Hz while it runs. 6. Stop.
- **Expected**: set shows `requested=50 actual=50 error=0 steps=50000 step_ns=20 freq_hz=1000`
  (golden `pfn-pwm.txt`). After start the state is `running=1`; GP7 shows 1 kHz at 50 % (2 kHz after
  step 5). After stop `running=0` and GP7 rests low. A write to GP7 from the output panel is
  refused with `ERR OWNED_BY_FN owner=fn.pwm0`.
- **Result**: [ ] Pass  [ ] Fail   Notes:

### GUI-7 Other kinds the GUI offers (servo, clk, shift, spi, i2c, uart)

- **Basis**: HOST-009 AC6.
- **Precondition**: GUI-6 done. For each kind, apply a map with one instance of that kind first
  (the PIO budget of GUI-5 allows only some together).
- **Steps**: for every kind the GUI shows, set one valid value, start/stop or transfer once, and
  set one value outside the range of `caps fn` of that kind.
- **Expected**: the valid action is answered as in the golden: `servo` and `pwm` give the state
  `running=<0|1> actual=<value>`, `clk` gives `running` and `actual` in Hz, a bus transfer gives
  `len=` and `data=` (what comes back depends on what is wired to the bus: a real device has no
  loopback target, so only check that the answer is well formed). The out-of-range
  value is refused (`ERR BAD_PARAM`/`OUT_OF_RANGE`) or stopped on the host and shown to the user,
  and the previous setting stays. List the kinds checked in Notes; a kind the GUI does not offer is
  "not offered", not a failure.
- **Result**: [ ] Pass  [ ] Fail   Notes:

### GUI-8 Sync panel

- **Basis**: HOST-009 AC3.
- **Precondition**: dio-a and dio-b both connected to the GUI (or open two windows);
  GP28 of both wired together with a common ground.
- **Steps**: 1. Open the **Sync** tab (right dock; it is shown only when the device has the sync feature). 2. Read the status of both devices
  while nothing is armed. 3. Arm dio-b as slave, set dio-a as master, start. 4. Watch both
  until locked. 5. Stop the master. 6. Set the period (only while unsynced) to 15000 and read it back.
- **Expected**: the panel shows all of `state`, `period_tick`, `seen_tick`, `start` and
  `start_reason` (when the start was refused or dropped) for each device. Not armed:
  `state=unsynced period_tick=150000 seen_tick=0 start=idle`. After arm the slave is
  `acquiring`, after the master starts both reach `locked` (`seen_tick` equals `period_tick`),
  after the master stops they go to `holdover`. The period is accepted only while unsynced
  (`sync period 15000` answers `period_tick=15000`); `sync period 999` is refused. A `start_at`
  in the past answers `ERR SYNC_START_PAST` and the panel shows `start_reason`.
- **Result**: [ ] Pass  [ ] Fail   Notes:

### GUI-9 Timestamp stream and export

- **Basis**: HOST-009 AC2.
- **Precondition**: jumper GP0 to GP4 on dio-a; map with GP0 an output and GP4 an input with
  edge events (the GUI-3 map plus an output default 0); no sync running.
- **Steps**: 1. Open the **Timestamp** tab (right dock). 2. Load a pattern of two
  steps `0x1:2500` and `0x0:2500` and run it in loop. 3. Press **Arm**, then **Capture** (the GUI Timestamp tab takes a block per Capture; the **Live** switch in the GPIO Monitor header is the event stream that feeds the Waveform). 4. Export
  CSV, then JSON.
- **Expected**: after each Capture the rows of that block are listed (columns `#`, `inputs`, `ticks`, `kind`, `ns`; no manual refresh of the list is needed). Each row has the input
  word, `time_ticks` and `time_kind`; with no sync `time_kind` is local (`k=0`) and the ticks of
  neighbouring edges differ by about 75000 (500 microseconds at 150 MHz). The CSV and JSON
  columns/keys are `time_ticks` and `time_kind`; there is **no** `raw_count`, `raw_phase` or
  `sync_active`.
- **Result**: [ ] Pass  [ ] Fail   Notes:

### GUI-10 Stream loss and receive rate

- **Basis**: HOST-009 AC2 (stream), HOST-011 AC4/AC7 sharing the same stream.
- **Precondition**: GUI-9 setup.
- **Steps**: 1. Run the stream for 30 seconds with the GUI-9 pattern and note the receive
  rate and the loss count. 2. Change the pattern to `0x1:1` and `0x0:1` (an edge every 200
  nanoseconds) and run it in loop for 10 seconds. 3. Stop the pattern.
- **Expected**: step 1: a receive rate near 2000 events per second and loss 0. Step 2: the
  display keeps going and shows a loss figure above 0 (events counted lost by the device or a
  block gap), or a stall indication; it must not freeze or crash. After step 3 the loss figure stays and
  new events resume at the lower rate. If no loss appears even at the highest rate, write the
  rate in Notes and mark "not reproduced" (not a failure).
- **Result**: [ ] Pass  [ ] Fail  [ ] Not reproduced   Notes:

### GUI-11 Disconnect releases the stream

- **Basis**: HOST-009 AC1.
- **Precondition**: GUI-9 running.
- **Steps**: disconnect from the GUI, then run `tcapi ts arm 0x10 both` in a terminal.
- **Expected**: the CLI command succeeds (the device is no longer streaming; while streaming `ts`
  commands answer `ERR BUSY`). Reconnect from the GUI works.
- **Result**: [ ] Pass  [ ] Fail   Notes:

## 3. VS Code extension (HOST-011)

Open VS Code with the extension running (F5 or the installed `.vsix`), open the Tcapi panel and
connect to dio-a. The dock tabs are Output, PinMap, Pattern, Timestamp, Sync and Scenario; the GPIO Monitor,
the Waveform panel and the Command Log (Repl) are always visible (VSC-9).

### VSC-1 Capabilities (new caps)

- **Basis**: HOST-011 AC1.
- **Precondition**: dio-a connected, VS Code output channel "Tcapi" open.
- **Steps**: connect; open the panel.
- **Expected**: it connects with no error about missing `ts_res_ns` or `tick_ns`. The times in
  the Pattern tab use the pattern tick of 200 ns (`pattern_tick_hz=5000000`); the timestamps
  convert ticks to nanoseconds with `tick_hz=150000000` (1 tick = 6.67 ns).
- **Result**: [ ] Pass  [ ] Fail   Notes:

### VSC-2 Sync tab

- **Basis**: HOST-011 AC2.
- **Precondition**: dio-a and dio-b, GP28 wired together (section 1.1).
- **Steps**: as GUI-8 steps 1 to 6, in the **Sync** tab, plus a
  `sync start_at` of a time far in the future after lock, then disarm.
- **Expected**: the tab shows every item of `sync status`: `state`, `gen`, `freq_ppm`,
  `residual_tick`, `holdover_ms`, `period_tick`, `seen_tick`, `start`, `start_reason`.
  The values follow GUI-8. `sync period` can be read and set; `start_at` can be sent and the
  `start` item changes (`scheduled` once the command is accepted and `started` after it ran, or
  `dropped` with a `start_reason`; `idle` otherwise).
- **Result**: [ ] Pass  [ ] Fail   Notes:

### VSC-3 Timestamp tab and CSV

- **Basis**: HOST-011 AC3.
- **Precondition**: GP0 to GP4 jumper; map and pattern as GUI-9.
- **Steps**: 1. Arm GP4 (mask 0x10, both edges). 2. Run the pattern. 3. Read events with a count
  of 63, then try 64 and 0. 4. Export CSV.
- **Expected**: rows show `t` (ticks) and `k` (0 local). A count of 63 works; 64 and 0 are
  refused in the tab before anything is sent (`ts get` takes 1 to 63). The CSV columns are `t`
  and `k` (plus the input word), none of the old count/phase columns.
- **Result**: [ ] Pass  [ ] Fail   Notes:

### VSC-4 Waveform tab and loss

- **Basis**: HOST-011 AC4.
- **Precondition**: GUI-9 setup; stream on in the **Waveform** panel of the extension (always visible, next to the GPIO Monitor; press **Record**).
- **Steps**: 1. Run the 500 microsecond pattern and watch the wave of GP4. 2. Run the `0x1:1` /
  `0x0:1` pattern for 10 seconds, then stop it.
- **Expected**: step 1: GP4 draws a square wave that matches the pattern (a half period of
  500 microseconds on the time axis). Step 2: a loss notice appears (a marked gap or a loss count),
  the wave goes on afterwards, and the panel does not freeze.
- **Result**: [ ] Pass  [ ] Fail  [ ] Not reproduced   Notes:

### VSC-5 PinMap tab: v3 display, refusals

- **Basis**: HOST-011 AC5.
- **Precondition**: dio-a connected.
- **Steps**: 1. Open the **PinMap** tab. 2. Apply the map of GUI-3 (`pwm0`
  on GP7). 3. Apply the conflicting map of GUI-4. 4. Apply the too-big map of GUI-5.
- **Expected**: 1/2: the tab shows `fn_count` (1 after the apply) and the pin GP7 as occupied by
  `pwm0`. 3: `BAD_MAP` with the lines `pin=7 owner=fn.pwm0` and `pin=8 owner=fn.pwm1`. 4: `NO_RESOURCE` with
  `fn=... resource=... need=... have=... reason=...`. Nothing is applied after 3 and 4.
- **Result**: [ ] Pass  [ ] Fail   Notes:

### VSC-6 PinMap tab: edit and apply instances

- **Basis**: HOST-011 AC6.
- **Precondition**: VSC-5 done.
- **Steps**: for each of pwm, servo, clk, shift, spi, i2c and uart (one map each; the PIO budget
  of GUI-5 stops a map with all of them): set a valid value in the editor, apply, and check the
  state from the device. Then set one value outside the range of `caps fn` for that kind.
- **Expected**: the apply goes through `map stage`, `map check`, `map commit` (the Tcapi output
  channel or the Repl history shows the commands; there is no `map set`). A value outside the
  `caps fn` range (for example a PWM frequency below 9 Hz or above 25000000 Hz) is refused by the
  editor before it is sent, naming the limit. Write the kinds that were checked in Notes.
- **Result**: [ ] Pass  [ ] Fail   Notes:

### VSC-7 Pattern tab

- **Basis**: HOST-011 (the Pattern tab on the new wire).
- **Precondition**: GP0 an output.
- **Steps**: build two steps (`0x1` for 2500 ticks, `0x0` for 2500 ticks), upload, run once, run
  in loop with repeat 100, stop.
- **Expected**: the upload reports the steps loaded; the pattern runs (GP0 toggles, seen on GP4 or
  in the Waveform panel); if the tab shows pattern events, the loop ends with `PATTERN_DONE loops=100`;
  hold times are in pattern ticks of 200 ns (2500 ticks = 500 microseconds).
- **Result**: [ ] Pass  [ ] Fail   Notes:

### VSC-8 Timestamp stream: rate, loss, MCP

- **Basis**: HOST-011 AC7.
- **Precondition**: GUI-9 setup; the pattern running in loop.
- **Steps**: 1. In the **Timestamp** tab press **Start** (capture through the stream, `subscribe on`); watch for 30 seconds. 2. From a terminal send the MCP tool call
  `tcapi_capture_timestamps` through the extension (`tcapi.mcpRequest` command; the README lists
  the tools, `tools/list` gives the arguments) for pin GP4 and a short duration. 3. Stop the stream.
- **Expected**: the tab shows the receive rate (about 2000 events per second) and a cumulative loss
  that stays 0 in this slow case. The MCP call returns events taken from the stream (`t` and `k`
  per event), not an empty list. After stopping, `ts arm` from the CLI works (the stream is off).
- **Result**: [ ] Pass  [ ] Fail   Notes:

### VSC-9 The other tabs still work

- **Basis**: HOST-011 (no regression).
- **Precondition**: dio-a connected, map with GP0 to GP3 outputs.
- **Steps**: Gpio: watch the inputs change when you jumper GP4 to 3V3 and back. Output: set
  GP0 high and low. Repl: send `ping 7` and `sync status`. Scenario: run any scenario that exists.
- **Expected**: Gpio shows the level of GP4; Output changes GP0 (an owned pin is refused with
  `OWNED_BY_FN`); Repl answers `OK pong=7` and a `sync status` line with the nine keys; Scenario runs
  without a wire error.
- **Result**: [ ] Pass  [ ] Fail   Notes:

## 4. Summary

Fill in after the run. "Not done" is not a pass.

| Item | Result | Notes |
|------|--------|-------|
| GUI-1 Connection and capabilities | | |
| GUI-2 Map v3 display | | |
| GUI-3 Map apply by stage, check, commit | | |
| GUI-4 ERR BAD_MAP lines | | |
| GUI-5 ERR NO_RESOURCE lines | | |
| GUI-6 Function instance set/start/stop | | |
| GUI-7 Other kinds | | |
| GUI-8 Sync panel | | |
| GUI-9 Timestamp stream and export | | |
| GUI-10 Loss and receive rate | | |
| GUI-11 Disconnect releases the stream | | |
| VSC-1 Capabilities | | |
| VSC-2 Sync tab | | |
| VSC-3 Timestamp tab and CSV | | |
| VSC-4 Waveform tab and loss | | |
| VSC-5 PinMap v3, refusals | | |
| VSC-6 PinMap edit and apply | | |
| VSC-7 Pattern tab | | |
| VSC-8 Timestamp stream, MCP | | |
| VSC-9 Other tabs | | |

- Date, Mac and macOS version, firmware version (`tcapi version`), commits of tcapi-tools and
  tcapi-vscode:
- Anything that failed and what was seen:

## 5. Requirement coverage

| Requirement | Items |
|-------------|-------|
| HOST-009 AC2 (timestamp columns) | GUI-9, GUI-10 |
| HOST-009 AC3 (sync panel) | GUI-8 |
| HOST-009 AC5 (this checklist) | all GUI items |
| HOST-009 AC6 (map v3, instances, continuation lines) | GUI-2 to GUI-7 |
| HOST-011 AC1 (caps) | VSC-1 |
| HOST-011 AC2 (Sync tab) | VSC-2 |
| HOST-011 AC3 (Timestamp tab, CSV) | VSC-3 |
| HOST-011 AC4 (Waveform, loss) | VSC-4 |
| HOST-011 AC5 (PinMap v3, continuation lines) | VSC-5 |
| HOST-011 AC6 (instance editing, caps fn range) | VSC-6 |
| HOST-011 AC7 (stream rate, loss, MCP) | VSC-8 |
