# GUI Feature Specification

Design specification for the Tcapi Tools GUI application. This document
provides complete context for implementing the desktop application.

## 1. Overview

Tcapi Tools GUI is a desktop application for controlling and monitoring
Tcapi-DIO devices. It provides real-time visualization of GPIO states,
waveform display, output control, pin map configuration, and pattern
editing -- all through a modern, dark-themed interface.

The application targets hardware engineers and embedded developers who
need to:

- Monitor digital I/O states in real time
- Generate and control output patterns
- Capture and analyze input timing with sub-microsecond precision
- Configure multi-device setups with synchronized clocks

## 2. Technology Stack

| Component | Technology | Version |
|---|---|---|
| Desktop framework | Tauri | v2 |
| Backend language | Rust | stable |
| Frontend framework | React | 19 |
| Frontend language | TypeScript | 5.6+ |
| Build tool | Vite | 6 |
| Charting | custom Canvas 2D renderer (from the design prototype) | -- |
| State management | version-key store + `useSyncExternalStore` (from the design prototype) | -- |
| Serial communication | tcapi-sdk (Rust crate) | 0.1.0 |
| IPC | Tauri command/event system | -- |

### Why Tauri v2

- Native serial port access from Rust backend (no Electron serial bridge)
- Direct integration with `tcapi-sdk` (Rust) -- no FFI overhead
- Small binary size (~10MB vs Electron's ~100MB+)
- Cross-platform: Linux, macOS, Windows from the same codebase
- Push events from device flow through Tauri's event system naturally

### Build Configuration

The application is configured in `gui/src-tauri/tauri.conf.json`:

- **Identifier**: `com.alphaelements.tcapi-tools`
- **Window**: 1280x800, resizable, not fullscreen
- **Dev server**: Vite at `http://localhost:1420`

### Testing

- **Unit (frontend)**: vitest, `npm test` — scoped to `src/**/*.test.ts`:
  channel/GP helpers (`pins.ts`), the map editor helpers (`pinmap.ts`, with
  the `map stage` lines checked against the golden), pattern tick conversion
  in Hz (`pattern.ts`), the `! TS` block codec against the vectors of
  `xfer-events.txt` (`ts-block.ts`), the timestamp export columns
  (`tsexport.ts`), the sync panel items (`sync.ts`), the store against a
  scripted backend (`store.wire.test.ts`, `store.safety.test.ts`) and the
  mock device conformance test (below).
- **Unit (backend)**: `cargo test -p tcapi-gui` — event routing, timestamp
  rows (ticks and time kind), `ts get` draining, TOML loading through the SDK
  config parsers, error text with continuation lines, map apply (stage,
  check, commit) against a scripted device on a PTY, state.
- **Mock device conformance (golden)**: the browser-only virtual device is
  `src/lib/mock-device-core.ts`, a model of the dio main wire (`execute("map
  get")` returns the wire lines a firmware answers: times in ticks of the
  150 MHz time base, `ts get` rows `in= t= k=`, `! TS` event blocks, `map
  stage` / `check` / `commit`, `sync status`). `mock-device-golden.test.ts`
  loads every file of `protocol/golden/*.txt` (the codec vectors of
  `xfer-events.txt` included) and replays every case whose requests and
  directives the model implements (map v3, io, pattern incl. timing,
  timestamp, events, stream, errors, reset, safety, sync and the injected
  `map_*` faults — a few hundred cases), comparing the emitted lines byte
  for byte. The sync servo runs against an ideal clock (`~ sync_train`
  stands in for a master elsewhere on the bus; the model is one device, not
  a bus). Cases that need what the model deliberately lacks are excluded
  with a stated reason: the engines of function instances (pwm, servo, clk
  arithmetic, bus, seq, burst: the model carries pwm/servo/clk instances
  in a map with ideal answers only), the firmware's allocator (`map usage`
  counts an instance off its own kind and off the device's eight, nothing
  more),
  clock offsets and pulse widths of the servo, the PIO-latched
  `sync start_at`, loss injection, flash faults and binary framing. The
  shift registers (`shift cfg/get/set/update/start/stop/read`, `! SHIFT_CHANGE`,
  `pfn-shift.txt` with its `~ shift_part` / `~ expect_shift` directives) are
  modelled in `mock-shift.ts`, with the firmware's plan arithmetic ported;
  only the cases that keep samples while `subscribe on` runs (the shift
  blocks of the event stream) are excluded, and the mock says so
  (`UnsupportedCommand`) when asked for one. The buses (`spi caps/cfg/xfer`,
  `i2c caps/cfg/read/write/write_read/scan`, `uart caps/cfg/send/rx`, the
  events `! UART_RX` and `! UART_TX_DONE`; `mock-bus.ts`) are modelled with
  the firmware's divider arithmetic and its refusals; the wires carry what a
  bench needs (an SPI target that loops MOSI back, I2C register devices and
  UART peers the test hangs on them, none by default), so the golden cases
  that need a `~ spi_target`, `~ i2c_target`, `~ i2c_fault`, `~ uart_rx` or
  `~ uart_peer` stay excluded. Floors
  on the replayed count keep the filter from silently dropping the corpus.
  The mock must therefore be updated whenever the golden transcripts are
  revised.
- **E2E**: Playwright, `npm run test:e2e` — runs the full UI against the
  virtual device (`src/lib/mock-device.ts`, activated with `/?mock` on
  the dev server). `mock-device.ts` is the browser-side counterpart of the
  Rust backend: it turns each Tauri command into the wire line(s) the SDK
  sends (so the command log shows the real wire lines), parses the response,
  and decodes the `! TS` blocks it pushes into `tcapi://input-events` (and
  forwards `! PATTERN_DONE`) the way the Rust SDK does. It mirrors
  the rig's loopback wiring (the k-th output pin drives the k-th input pin:
  GP0 → GP12 … GP11 → GP26) and boots with a saved map of GP0-GP11 as
  outputs. `window.__TCAPI_MOCK__` offers test hooks (forced ts overflow,
  saved-file capture, direct edge injection, an external master's pulse
  train `syncTrain()`, injected `map check` / `map commit` errors, a frozen
  virtual clock with `advanceMs()`, a stream loss). The mock device list has two healthy units (`#42`, `#43`) plus one
  rejected for old firmware, so a multi-device scenario can connect to each
  in turn; the app itself holds one serial connection at a time (see
  `src-tauri/src/state.rs`), so `sync.spec.ts` covers "multi-device" as
  two devices connected one after another rather than two simultaneous
  connections. The Sync tab (`sync.spec.ts`) shows every item of `sync
  status`; `functions.spec.ts` covers map v3 (applying a file with
  instances, the continuation lines of a refusal, set / start / stop /
  state), `stream.spec.ts` the event stream and its loss notice.
- **Hardware**: manual pass on a Mac with a connected Tcapi-DIO, following
  `docs/gui-hw-verify-mac.md`; done only when the user says the device is OK
  to use.

## 3. Color Palette

The application uses a dark theme optimized for long hardware debugging
sessions and consistent with professional test equipment interfaces.

| Token | Hex | Usage |
|---|---|---|
| `bg` | `#1e1e2e` | Application background |
| `surface` | `#2a2a3e` | Panel backgrounds, cards |
| `surface-hover` | `#353550` | Hover states on surface elements |
| `accent` | `#7c3aed` | Primary action buttons, active tabs, selection |
| `accent-hover` | `#6d28d9` | Hover state for accent elements |
| `high` | `#22c55e` | Logic HIGH state, success indicators, connected |
| `low` | `#64748b` | Logic LOW state, inactive, disabled |
| `warn` | `#ef4444` | Error states, warnings, disconnected |
| `text` | `#e2e8f0` | Primary text |
| `text-secondary` | `#94a3b8` | Secondary text, labels, timestamps |
| `border` | `#374151` | Borders, dividers |

### GPIO Pin State Colors

| State | Color | Description |
|---|---|---|
| Input HIGH | `#22c55e` (high) | Bright green, immediately visible |
| Input LOW | `#64748b` (low) | Muted gray, recedes visually |
| Output HIGH | `#22c55e` (high) | Same green as input HIGH |
| Output LOW | `#64748b` (low) | Same gray as input LOW |
| Unassigned | `#374151` (border) | Very dim, clearly inactive |

## 4. Layout

```
┌──────────────────────────────────────────────────────────────┐
│  Menu Bar                                          [_][□][X] │
├──────────┬───────────────────────────────┬───────────────────┤
│          │                               │                   │
│  Device  │    GPIO Monitor               │  Output Control   │
│  Panel   │    ┌─────────────────────┐    │                   │
│          │    │ GP0  GP1  GP2  ...  │    │  [GP0 ] [toggle]  │
│  ┌────┐  │    │  ●    ●    ○   ... │    │  [GP1 ] [toggle]  │
│  │ #1 │  │    │ OUT  OUT  IN   ... │    │  [GP2 ] [toggle]  │
│  │ACM0│  │    └─────────────────────┘    │  ...              │
│  └────┘  │                               │                   │
│  ┌────┐  │    Waveform Viewer            │  ─────────────    │
│  │ #2 │  │    ┌─────────────────────┐    │                   │
│  │ACM1│  │    │ ─┐ ┌─┐   ┌─────┐   │    │  Pattern Editor   │
│  └────┘  │    │  └─┘ └───┘     └── │    │  [Load] [Run]     │
│          │    │ ─────┐       ┌───── │    │  [Stop] [Status]  │
│  [Scan]  │    │      └───────┘      │    │                   │
│  [Conn]  │    └─────────────────────┘    │                   │
│          │                               │                   │
├──────────┴───────────────────────────────┴───────────────────┤
│  Command Log / Status Bar                                    │
└──────────────────────────────────────────────────────────────┘
```

### Panel Organization

- **Left sidebar** (200px, resizable): Device panel -- list of connected
  devices, connection controls, device info
- **Center area** (flexible): Split vertically into GPIO Monitor (top) and
  Waveform Viewer (bottom), with a draggable splitter
- **Right sidebar** (240px, resizable): Output Control, Pin Map Editor,
  and Pattern Editor (tabbed or stacked)
- **Bottom bar** (120px, collapsible): Command log showing all
  commands/responses, status information
- **Top menu bar**: File, View, Device, Tools, Help

## 5. Feature List by Priority

### P0 -- MVP (Minimum Viable Product)

The features needed for the first usable release.

| Feature | Component | Description |
|---|---|---|
| Device discovery | DevicePanel | Scan for connected devices, show list |
| Device connection | DevicePanel | Connect/disconnect, show status |
| GPIO state display | GpioMonitor | Show all 25 channels (ch0-ch24) with direction and state |
| Input reading | GpioMonitor | Poll and display current input values |
| Output control | OutputControl | Toggle individual output pins |
| Pin map display | PinMapEditor | Show current pin configuration |
| Command log | CommandLog | Show all serial commands and responses |
| Dark theme | Global | Apply the color palette consistently |

### P1 -- Core Functionality

| Feature | Component | Description |
|---|---|---|
| Real-time monitoring | GpioMonitor | Subscribe to input changes, live update |
| Waveform display | WaveformViewer | Plot input state over time (Canvas 2D) |
| Pin map editing | PinMapEditor | Visual editor for pin assignment |
| Pin map save/load | PinMapEditor | Save to device flash, load from TOML file |
| Pattern upload | PatternEditor | Load patterns from TOML, send to device |
| Pattern playback | PatternEditor | Run/stop/status controls |
| Device info display | DevicePanel | Show version, capabilities, UID |
| JSON export | Global | Export current state/timestamps as JSON |

### P2 -- Advanced Features

| Feature | Component | Description |
|---|---|---|
| Timestamp capture | TimestampViewer | Arm, capture, display with ns precision |
| Time kinds | TimestampViewer | Show the time in ticks and which time base (local, global, holdover) each event is on |
| Multi-device view | DevicePanel | Manage multiple connected devices |
| Sync controls | SyncPanel | Master/slave setup, sync start/stop, every item of `sync status` |
| Pin functions | FunctionsPanel | `map fn` as a table (ID, KIND, SIGNALS, RUNNING, the columns of `tcapi map fn`) with Reload and a row that selects the instance in the controls below (a spi, i2c or uart row opens its card in the Buses tab), `caps fn` / `map usage`, applying a map file with function instances, set/start/stop/state of pwm, servo, clk and shift register instances, and an instance editor (add, edit and remove instances; applied with the pin map through `map stage` / `map check` / `map commit`) |
| Bus operation | BusPanel | One card per spi, i2c and uart instance: configure (`spi cfg`, `i2c cfg`, `uart cfg`; a blank field keeps the device's default), an SPI frame, an I2C read / write / write-read and scan, a UART send and receive; a log of what went out, what came back and the device's refusals |
| Waveform zoom/pan | WaveformViewer | Time axis zoom, scroll, cursor readout |
| Waveform measurement | WaveformViewer | Delta-T cursors, frequency measurement |
| Pattern visual editor | PatternEditor | Drag-to-edit waveform pattern builder |
| Keyboard shortcuts | Global | Common operations accessible via keyboard |

### P3 -- Polish and Extras

| Feature | Component | Description |
|---|---|---|
| Cross-device waveform | WaveformViewer | Overlay waveforms from multiple devices |
| REPL console | CommandLog | Interactive command input (like CLI) |
| Settings persistence | Global | Remember window layout, last device, etc. |
| Export waveform | WaveformViewer | Export as CSV, PNG, or SVG |
| Firmware update | DevicePanel | Flash new firmware via BOOTSEL mode |
| Drag-and-drop TOML | PinMapEditor/PatternEditor | Drag map/pattern files onto panels |
| Notification system | Global | Toast notifications for events |

## 6. Component Specifications

### DevicePanel

**Purpose**: Discover, connect to, and display information about Tcapi-DIO
devices.

**State**:
```typescript
interface DevicePanelState {
    devices: DeviceInfo[];
    selectedDeviceUid: string | null;
    connectionStatus: "disconnected" | "connecting" | "connected" | "error";
    scanning: boolean;
    errorMessage: string | null;
}
```

**Behavior**:
- On mount and on "Scan" button click: invoke `discover` Tauri command.
- Display each device as a card showing UID (truncated), device number,
  port path, and connection status indicator (green/red dot).
- Click a device card to select it. Double-click or "Connect" button to
  connect.
- Connected device card shows version and capabilities.
- "Disconnect" button closes the connection.
- Auto-scan on application launch (configurable).

**Tauri Commands**:
```rust
#[tauri::command]
fn discover() -> Result<Vec<DeviceInfo>, String>

#[tauri::command]
fn connect(port: String) -> Result<DeviceInfo, String>

#[tauri::command]
fn disconnect() -> Result<(), String>
```

### GpioMonitor

**Purpose**: Display real-time state of all 25 DIO channels (ch0-ch24; ch23 = GP26,
ch24 = GP27, see `protocol-reference.md` section 10).

**Visual Design**:
- Grid of 25 channel indicators arranged in a single row or 2 rows
  (configurable).
- Each pin shows: channel and GP label (`pin_label`), direction (IN/OUT/--), current state
  (filled circle = HIGH, empty circle = LOW).
- Color: HIGH = `#22c55e`, LOW = `#64748b`, unassigned = `#374151`.
- Tooltip on hover shows full pin info (GP number, direction, pull,
  current value, last change timestamp).

**State**:
```typescript
interface GpioMonitorState {
    pinStates: PinState[];
    pinMap: PinMap | null;
    lastUpdateTimestamp: number;
}

interface PinState {
    gpNumber: number;
    direction: "input" | "output" | "unassigned";
    value: boolean;
    lastChangeMs: number | null;
}
```

**Behavior**:
- On connection: fetch `state` and `map get` to initialize.
- When subscribed: update pin states in real time from push events.
- When not subscribed: poll `state` every 100ms (configurable).
- Animate state transitions (brief flash on change).

**Tauri Commands**:
```rust
#[tauri::command]
fn read_state() -> Result<IoState, String>

#[tauri::command]
fn map_get() -> Result<MapView, String>

#[tauri::command]
fn subscribe(enable: bool) -> Result<(), String>
```

**Tauri Events** (backend to frontend):
```rust
// One block of input changes (`! TS`): device times in ticks of the time
// base named by `timeKind`; `inputs` is the logical input word after each
// change (bit = GP pin) of the pins in the map's edge mask.
app.emit("tcapi://input-events", json!({
    "seq": .., "lost": .., "stall": .., "end": .., "timeKind": "local",
    "events": [{ "ticks": .., "inputs": .. }],
}));
// Events the host found missing (a gap in the block numbers, a block that
// did not decode, a full queue); the SDK's `StreamLoss`, tagged by `kind`.
app.emit("tcapi://stream-loss", json!({ "kind": "seq_gap", .. }));
```

The event stream owns the timestamp engine: while `subscribe on` runs,
`ts arm`, `ts disarm` and `ts get` answer `ERR BUSY`. The frontend stops the
stream before it arms the engine and turns it back on at disarm; the live
waveform pauses meanwhile. Losses are shown in a banner until dismissed.

### OutputControl

**Purpose**: Control individual output pins.

**Visual Design**:
- Vertical list of output pins (only those configured as output in the
  current pin map).
- Each row: GP label, toggle switch, current state indicator.
- "Set All High" / "Set All Low" / "Invert All" bulk action buttons.
- Hex value input field for direct bit pattern entry (a wire word: bit =
  GP pin; bits outside the outputs are ignored by the device).

**State**:
```typescript
interface OutputControlState {
    outputPins: OutputPin[];
    pendingWrite: boolean;
}

interface OutputPin {
    gpNumber: number;
    channelIndex: number;
    value: boolean;
}
```

**Behavior**:
- Toggle switch sends `write <values> <mask>` with only the changed bit.
- Bulk actions send `write` with full mask.
- Hex input parses and sends the complete output value.
- Disable controls when no output pins are configured.
- Show error inline if write fails (e.g., `ERR NO_RESOURCE`).

### PinMapEditor

**Purpose**: View and edit the GPIO pin map configuration.

**Visual Design**:
- A 25-row channel table, one row per channel ch0-ch24 (GP0-GP22, GP26,
  GP27), each labelled with the SDK `pin_label` form `GPn (chm)` (ch23 is
  `GP26 (ch23)`, ch24 is `GP27 (ch24)`; GP23-GP25 have no row). There is no
  split point and no global pull: every key is edited per channel.
- Row columns: `dir` (click IN/OUT), `pull` (up / down / none, inputs
  only), `def` and `opol` (outputs only), `ipol` and `edge` (inputs only).
  A key that does not apply to the row's role shows `—` and is always 0 in
  the map (R-M1). Turning an output into an input clears its `def` / `opol`
  and gives it the device-default input setting (pull-down, edge events);
  turning an input into an output clears its pull / `ipol` / `edge`.
- `flags` is reserved and always 0; it is shown read-only under the table
  and round-trips unchanged.
- "Apply" button runs `map stage` → `check` → `commit`, "Save to Flash" sends `map save`.
- "Reset to Default" sends `map default` (every pin an input, pull-down,
  edge events on).
- "Load TOML" opens a file dialog; the file is evaluated by the SDK config
  parser (`map_load_toml`, `docs/config-files.md`) and applied. Errors are
  shown in the command log as `<file>:<line>: <message>`.

**State**:
```typescript
interface PinMapEditorState {
    currentMap: PinMap | null;
    editingMap: PinMap | null;
    isDirty: boolean;
    saving: boolean;
}
```

**Behavior**:
- On connection: load current map from device.
- Editing creates a local copy; "Apply" sends to device.
- Visual feedback: green border on applied map, yellow on unsaved edits.
- A successful `map commit` / `map default` returns the device's pattern
  engine to idle with its steps erased and disarms timestamp capture
  (R-M5); the GUI mirrors this (pattern "accepted" count cleared, ARMED
  off) and re-reads `state`, because the output latch restarts at `def`.

**Editable surface**:
The v2 map is per channel: it holds the eight map values `flags`
(reserved, always 0), `dir`, `pu`, `pd`, `def`, `opol`, `ipol` and `edge`
(see `protocol-reference.md`, `map stage`). The store keeps the whole map as
sent by the device (`WirePinMap`, serde field names of the SDK `PinMap`);
the table edits it one channel at a time through `src/lib/pinmap.ts`
(`channelConfig`, `withChannelRole`, `withChannelPull`, `withChannelFlag`),
which keeps every R-M1 rule true. All masks on the wire
use physical GP bit positions; the UI indexes pins by channel and converts
only through `src/lib/pins.ts` (`chToGp`, `gpToCh`, `chBit`, word packers —
the TypeScript twin of the SDK helpers `ch_to_gp` / `gp_to_ch` /
`VALID_DIO_MASK`). Validation mirrors the device: a channel cannot be both
output and input, pull-up and pull-down are exclusive and inputs only, and
`def`/`opol` apply to outputs only; the SDK re-validates on `map stage`.

### PatternEditor

**Purpose**: Create, load, and control output patterns.

**Visual Design**:
- Step table: rows of (output bits, hold time). Editable cells. One bit
  button per output channel (channel order, titled `GPn (chm)`); the hold
  is edited in pattern ticks and shown as `N ticks (M ns)` (the tick is
  1 / `caps pattern_tick_hz`, 200 ns at 5 MHz). The hold field also takes `ns` / `us` / `ms`
  suffixes (`2us` = 10 ticks). A time that is not a whole number of ticks,
  or a zero hold, is flagged and rejected at upload with an error in the
  log, never rounded (`src/lib/pattern.ts`, the TypeScript twin of the SDK
  `hold_ticks_from_ns`).
- "Add Step" / "Remove Step" buttons.
- Waveform preview showing the pattern as a timing diagram.
- "Load from File" for TOML pattern files.
- "Upload to Device" sends `pattern reset`, then `pattern add` in as many
  lines as the 256-byte line limit requires (SDK `pattern_load`).
- Playback controls: Play (once), Loop, Stop, Status indicator.
- Repeat count input for loop mode.

**State**:
```typescript
interface PatternEditorState {
    steps: PatternStep[];
    acceptedSteps: number | null;
    playbackState: "idle" | "running" | "done";
    currentStep: number;
    loopsDone: number;
    mode: "once" | "loop";
    repeatCount: number;
}
```

**Behavior**:
- Editing steps updates the preview waveform immediately.
- Upload validates step count against device capabilities.
- Playback controls are disabled when no pattern is loaded.
- Status polling during playback (or use push event for completion).

### WaveformViewer

**Purpose**: Display input state changes over time as a logic analyzer
waveform.

**Visual Design**:
- Canvas 2D chart with one lane per monitored channel.
- Time axis in microseconds (or milliseconds for long captures).
- Digital waveform rendering: horizontal lines at HIGH/LOW levels with
  vertical transitions.
- Per-channel color coding.
- Time cursors (vertical lines) that can be dragged to measure intervals.
- Readout panel showing cursor positions and delta-T.

**State**:
```typescript
interface WaveformViewerState {
    channels: WaveformChannel[];
    timeRangeUs: [number, number];
    cursors: Cursor[];
    recording: boolean;
}

interface WaveformChannel {
    gpNumber: number;
    label: string;
    color: string;
    events: Array<{ timestampUs: number; value: boolean }>;
    visible: boolean;
}

interface Cursor {
    id: string;
    timestampUs: number;
    color: string;
}
```

**Behavior**:
- Recording mode: accumulate events from subscription.
- Playback mode: display pre-captured timestamp data.
- Zoom: mouse wheel on time axis. Pan: click-drag.
- Auto-scroll when recording (follows latest data).
- Clear button resets all traces.

### CommandLog

**Purpose**: Display a scrollable log of all serial commands and responses
exchanged with the device.

**Visual Design**:
- Monospace text log, similar to a terminal.
- Sent commands prefixed with `>` in accent color.
- Responses prefixed with `<` in text color.
- Errors highlighted in warn color.
- Push events prefixed with `!` in a distinct color.
- Auto-scroll to bottom. Click to pause scrolling.
- Copy button and clear button.

**State**:
```typescript
interface CommandLogState {
    entries: LogEntry[];
    autoScroll: boolean;
    maxEntries: number;  // ring buffer, default 1000
}

interface LogEntry {
    timestamp: Date;
    direction: "sent" | "received" | "event" | "error";
    text: string;
}
```

### TimestampViewer

**Purpose**: Display captured timestamp events with nanosecond precision.

**Visual Design**:
- Table view: columns for index, input snapshot (hex), time in ticks
  (`time_ticks`), time kind (`time_kind`: local, global or holdover) and the
  same time in ns (`timestamp_ns`) on that time base.
- Rows on the master's time base (global, holdover) are tinted.
- Summary stats: event count, time span, min/max interval.
- Export to CSV/JSON buttons.

**State**:
```typescript
interface TimestampViewerState {
    result: TimestampResult | null;
    sortColumn: string;
    sortDirection: "asc" | "desc";
}
```

### Safety (SafetyBanners + Safety tab)

**Purpose**: Watchdog, failsafe latch, exclusive output groups and the
`safety.toml` file, on firmware that advertises the safety feature bits.

**Availability**: every control follows the `caps feat=` bits
(`gui/src/lib/features.ts`): the Safety tab and its State/Watchdog/Release
controls need bit 2 (`wdog`), exclusive groups bit 3, `Outputs to default`
bit 4, `usbsafe` bit 6, and `Apply safety.toml` needs bits 2, 3 and 6 (the
file sets all three). A device without any of them shows no safety UI and
receives no safety command.

**Visual Design**:
- FAILSAFE banner under the menu bar while the latch is set: the cause
  (`wdog` / `usb`), `Outputs to default` (always enabled) and
  `Release failsafe…`, which asks for confirmation before `failsafe clear`.
  Source: `tcapi://failsafe` plus a `get_safety` read on connect, on every
  push, after every safety action and after any write refused with
  `ERR FAILSAFE`.
- Heartbeat: the Watchdog section shows `running` (ping period) / `off` /
  `failed: <message>`; `tcapi://heartbeat-failed` also raises a banner with
  `Restart heartbeat`.
- Exclusive violation: `ERR EXCLUSIVE group=<i> mask=0x...` is shown as the
  group number and the pin names of the mask (`GP2 (ch2), GP3 (ch3)`).
- `Apply safety.toml…` runs `safety_load_toml` then `apply_safety` in the
  backend (the frontend does not parse the file); a parse error is shown
  verbatim as `file:line: message`.

**Commands**: `wdog`, `get_safety`, `failsafe_clear`, `outputs_reset`,
`excl_set`, `excl_clear`, `excl_get`, `usbsafe`, `safety_load_toml`,
`apply_safety`.

### Instance editor (Functions tab)

**Purpose**: add, edit and remove the function instances of the map and
apply them the way the SDK applies a `map.toml`: `map stage`, `map check`,
`map commit`. The design follows the VS Code extension's function editor.

**Visual Design**:
- The draft starts as the instances the device runs (`map fn`: id, kind,
  the pins of each signal, and the stored `autostart`, `period_ns` and
  `buf` the row carries). The fields start from those values; a key the row
  does not carry stays at the draft default (autostart off, period and buffer
  empty), and a stored 0 of the period or the buffer is "unset", an empty
  field. Applying the draft as read leaves the map as the device holds it:
  `map commit` reports every instance `unchanged`, so a running instance
  needs no `force`, and the editor shows no note about defaults.
- `Add` offers the kinds `caps fn` announces and the editor knows (spi, i2c,
  pwm, servo, clk, clk_count, shift_in, shift_in_per, shift_out, uart) with
  a free id (`spi0`, `spi1`, ...) and no pins. Each card has the id, one
  pin field per signal of the kind (`GP7`, `7`; a list for the chip selects
  of an SPI bus: `GP5, GP6`), `autostart` for the continuous kinds,
  `period (ns)` where `caps fn` has `period_ns_default`, `buffer (KB)`
  where it has `burst_buf`, and a remove button.
- Every field is checked while it is typed (`gui/src/lib/fn-edit.ts`)
  against `caps fn` and `map usage`: the id (`[a-z0-9_]`, 1-12, unique), a
  token that is not a pin, a pin that is not a digital I/O pin or that the
  kind cannot use, **a pin two instances claim** (the message names the first
  owner, `GP20 is already used by pwm0.out.`), more chip selects than
  `cs_max`, an instance with no pin, a period or buffer out of range, a buffer
  above `buf_total`, and a kind with no room left
  (`map usage` `left` plus the instances of the kind the device runs). The
  issues are listed under the cards and `Apply instances` is disabled while
  there are any. Nothing is added, edited or applied until `map fn` and
  `caps fn` have been read (an apply replaces the whole map, so an unread map
  would be wiped); a failed read of `map fn` stays on the screen and keeps
  the editor closed.
- `Apply instances` sends the pin map of the Output tab and the instances
  as one map. A pin an instance owns (or has just stopped owning) goes back
  to the device default in that map, because a draft that lists an owned pin
  is `ERR BAD_MAP`. `force` goes to `map commit` only.
- The result is shown under the editor with the Apply map.toml result: one
  `fn=<id> state=<added|changed|unchanged|removed>` line per instance, or the
  refusal with the device's diagnostics, one per line in the order sent
  (`pin=20 owner=fn.pwm0`, `fn=uart0 resource=engine ...`). A refusal leaves
  the edits and the map unchanged, and an instance the diagnostics name
  (`fn=<id>`, `owner=fn.<id>`) is marked in the editor (red border,
  `data-device-flagged`). `Discard` throws the edits away and the marks with
  them and reads the device again; a map replaced from elsewhere (Apply map.toml, the Pin
  Map tab, Reset Default) drops them too.

**Commands**: `map_apply_instances`, `map_fn`, `caps_fn`, `map_usage`.

### Buses tab

**Purpose**: operate the SPI, I2C and UART instances of the map.

**Visual Design**:
- One card per `spi`, `i2c` or `uart` instance in `map fn`, with its signals.
  A tab with no such instance says to add one in the Functions tab. Each card
  states the limits of its controller on one line (`spi caps`, `i2c caps`,
  `uart caps`), and a click on the instance's row in the Functions tab brings
  its card into view.
- SPI: mode, clock, word bits, bit order, CS polarity, sample, CS setup and
  hold → `Configure` (`spi cfg`; the answer is the clock the divider really
  gave and the CS times the program keeps); chip select, bytes to send (hex)
  and bytes to read → `Transfer` (`spi xfer`).
- I2C: clock, pull-ups, stretch limit → `Configure`; transaction (read, write
  or write then read after a repeated START), address, bytes to write, bytes
  to read, `unstick` → `Run`; `Scan` lists the addresses that acknowledged.
  A NAK is shown with where it happened (`addr`, `addr_r`, `data<i>`). An
  address outside `addr_min` to `addr_max` of `i2c caps` (0x08 to 0x77 until
  it is read) is told and not sent.
- UART: baud, format (`8n1` only) → `Configure` (answers the baud rate the
  divider really gave and its error in ppm); text or hex bytes → `Send`
  (the log tells when the last stop bit is out); `receive` turns the push of
  received bytes on (`uart rx`) and turns the event stream on, which carries
  `! UART_RX`; bytes are shown as hex and text, lost bytes and framing errors
  are noted, and the card totals both since the receive was turned on. The
  log keeps the newest 1000 entries. A new `Configure` turns the receive off,
  as the device does.
- Blank fields are not sent, so the device keeps its default; a field that is
  not a whole number is refused before anything is sent, and a value out of
  range is the device's to refuse (`BAD_PARAM`, `OUT_OF_RANGE`, `NOT_RUNNING`
  before the first configuration, `FAILSAFE`) and is shown as it says it.
- The limits (`spi caps`, `i2c caps`, `uart caps`) are the line on each card and the hints of the fields.

**Commands**: `spi_caps`, `spi_cfg`, `spi_xfer`, `i2c_caps`, `i2c_cfg`,
`i2c_xfer`, `i2c_scan`, `uart_caps`, `uart_cfg`, `uart_send`, `uart_rx`.

## 7. Data Flow

### Command Flow (Frontend to Device)

```
1. User clicks "Read" button in GpioMonitor
2. React component calls: await invoke("read_inputs")
3. Tauri routes to: #[tauri::command] fn read_inputs(state) -> IoState
4. Rust handler calls: state.connection.read()
5. tcapi-sdk sends: "read\r\n" over serial
6. Device responds: "OK in=0x00000005\r\n"
7. tcapi-sdk parses response -> the logical input word 5 (bit = GP pin)
8. Tauri serializes IoState to JSON and returns to frontend
9. React component updates state via the global store
10. GpioMonitor re-renders with new pin values
```

### Event Flow (Device to Frontend)

```
1. Device detects input change
2. Device sends a block: "! TS <base64>\r\n" (at most every 2 ms, or at 128 events)
3. tcapi-sdk background reader receives the line and decodes the block
4. Rust backend routes the push event
5. Backend calls: app.emit("tcapi://input-events", { seq, lost, timeKind, events })
6. Frontend listener receives the event
7. The global store is updated
8. GpioMonitor + WaveformViewer re-render
```

### State Synchronization

The global store (version-key + `useSyncExternalStore`) is the single
source of truth for the frontend. All
Tauri command results and events update the store. Components subscribe
to specific store slices to minimize re-renders.

```typescript
interface AppStore {
    // Connection
    connectionStatus: ConnectionStatus;
    connectedDevice: DeviceInfo | null;

    // Device state
    ioState: IoState | null;
    pinMap: PinMap | null;
    capabilities: Capabilities | null;

    // Waveform
    waveformChannels: WaveformChannel[];
    recording: boolean;

    // Pattern
    patternSteps: PatternStep[];
    patternStatus: PatternStatus | null;

    // Timestamps
    timestampResult: TimestampResult | null;

    // Command log
    commandLog: LogEntry[];

    // Actions
    connect: (port: string) => Promise<void>;
    disconnect: () => Promise<void>;
    readState: () => Promise<void>;
    writeOutput: (values: number, mask: number) => Promise<void>;
    // ... etc
}
```

## 8. Mockup References

Visual mockups for the GUI are stored in `docs/mockups/`. Each mockup
is an SVG file showing the layout and visual design of a component or
the full application.

| File | Description |
|---|---|
| `docs/mockups/device-panel.svg` | Device panel in various states |
| `docs/mockups/gpio-monitor.svg` | GPIO monitor with pin states |
| `docs/mockups/waveform-viewer.svg` | Waveform viewer with cursors |
| `docs/mockups/pattern-editor.svg` | Pattern editor with step table |
| `docs/mockups/timestamp-viewer.svg` | Timestamp table: `t=` ticks and `k=` time base per event |

There is no mockup of the complete application layout or of the pin map editor; the running GUI
(`gui/src/App.tsx`, the Pin Map tab in `gui/src/components/panels-output-map.tsx`) is the reference
for those.

## 9. Tauri Command Reference

Complete list of Tauri commands that the backend must implement. Each
command corresponds to one or more tcapi-sdk calls.

### Discovery and Connection

```rust
#[tauri::command]
fn discover() -> Result<Vec<DeviceInfo>, String>

#[tauri::command]
fn connect(port: String) -> Result<DeviceInfo, String>

#[tauri::command]
fn disconnect() -> Result<(), String>
```

### Device Information

```rust
#[tauri::command]
fn get_version() -> Result<VersionInfo, String>

#[tauri::command]
fn get_caps() -> Result<Capabilities, String>

#[tauri::command]
fn get_info() -> Result<DeviceInfo, String>

#[tauri::command]
fn set_device_number(n: u8) -> Result<(), String>
```

### Digital I/O

```rust
#[tauri::command]
fn read_inputs() -> Result<u32, String>

#[tauri::command]
fn write_outputs(values: u32, mask: u32) -> Result<(), String>

#[tauri::command]
fn read_state() -> Result<IoState, String>

#[tauri::command]
fn subscribe(enable: bool) -> Result<(), String>
```

### Pin Map

```rust
/// `map get`: the digital I/O map (`pins`) and `fn_count`, the number of
/// function instances (`v=3 fn_count=<n>`).
#[tauri::command]
fn map_get() -> Result<MapView, String>

/// Replace the whole map with the edited pin map: `map stage`, `map check`,
/// then `map commit [force]` (R-095; there is no `map set`). A refused check
/// is never committed. The map holds no function instance, so the commit
/// removes the ones the device runs (a running one is `ERR BUSY fn=<id>`
/// unless `force`). Returns what the commit did to each instance.
#[tauri::command]
fn map_replace(map: PinMap, force: bool) -> Result<Vec<MapChange>, String>

/// Read a `map.toml` (schema v3, instances included) and apply it the same
/// way (`Connection::map_load`). A `version = 2` file is refused before
/// anything is sent.
#[tauri::command]
fn map_apply_file(path: String, force: bool) -> Result<Vec<MapChange>, String>

/// Apply the pin map and the instances the editor states as one map
/// (`Connection::apply_map` of a `MapDocument`): `map stage`, `map check`,
/// `map commit [force]`. An instance is `{ id, kind, signals: [{ signal,
/// pins }], autostart, period_ns, buf_kb }`; a signal is named as the draft
/// names it (`sck`, `cs`, `pin` for the kinds with one signal). A kind the
/// SDK has no name for is refused before anything is sent. A refused check
/// is never committed and its diagnostics come back in the error text.
#[tauri::command]
fn map_apply_instances(map: PinMap, functions: Vec<FnEdit>, force: bool) -> Result<Vec<MapChange>, String>

#[tauri::command]
fn map_usage() -> Result<Vec<KindUsage>, String>

/// `map fn`: the function instances of the map the device runs (id, kind, the
/// pin of each signal, running), in the order of the map. A kind the SDK has no
/// name for is serialized as `{ "unknown": "<name>" }`.
#[tauri::command]
fn map_fn() -> Result<Vec<FnInstance>, String>

#[tauri::command]
fn caps_fn() -> Result<Vec<FnCaps>, String>

#[tauri::command]
fn map_save() -> Result<(), String>

#[tauri::command]
fn map_default() -> Result<(), String>

/// Evaluates a map.toml (schema v3, docs/config-files.md) with the SDK
/// config parser (`tcapi_sdk::config::load_map`) and returns the map
/// without touching the device; the frontend applies it via `map_replace`
(a file with instances goes through `map_apply_file`).
/// A file with `[fn.*]` or `[target.*]` is refused (the editor handles
/// `[pins]` only). Errors read `<path>:<line>: <message>`.
#[tauri::command]
fn map_load_toml(path: String) -> Result<PinMap, String>
```

The v1 hex form (`map_set_hex`, the 7-byte blob decoder `pin_map_from_hex`)
no longer exists: the GUI backend decodes no wire text itself, it only
calls the typed SDK methods. `PinMap` serializes with the SDK field names
`flags`, `direction`, `pull_up`, `pull_down`, `out_default`, `out_polarity`,
`in_polarity`, `edge` (all masks are GP bits).

### Pattern

```rust
#[tauri::command]
fn pattern_load(steps: Vec<PatternStep>) -> Result<u16, String>

/// `pattern reset` + `pattern add` lines (SDK `pattern_load`). A step is
/// `PatternStep { out_bits: u32 (GP bits), hold_ticks: u32 }`, 1 tick =
/// 200 ns.
// (pattern_load above)

/// Parses a pattern.toml with the SDK config parser
/// (`tcapi_sdk::config::load_pattern`, holds already converted to ticks),
/// uploads it, and returns the parsed steps alongside the accepted count so
/// the editor can display what was uploaded.
#[tauri::command]
fn pattern_load_toml(path: String) -> Result<PatternTomlPayload, String>
// struct PatternTomlPayload { steps: Vec<PatternStep>, accepted: u16 }

/// repeat must be >= 1: the FW rejects repeat=0 with BAD_PARAM (there is
/// no infinite mode). The frontend maps its loop "∞" field to 65535.
#[tauri::command]
fn pattern_run(mode: PatternMode, repeat: u16) -> Result<(), String>

#[tauri::command]
fn pattern_stop() -> Result<(), String>

#[tauri::command]
fn pattern_status() -> Result<PatternStatus, String>
// struct PatternStatus { state: idle|loaded|running|done, step, loops, total }
```

### Timestamp

```rust
/// `mask` is a physical GP bit mask; the FW requires it to be non-zero and
/// a subset of the input pins (BAD_PARAM otherwise). The frontend arms
/// "all inputs" as `VALID_DIO_MASK & !direction`.
#[tauri::command]
fn ts_arm(mask: u32, mode: EdgeMode) -> Result<(), String>

/// Rows carry the device's time as it is: `ticks` of the time base named by
/// `time_kind` (local, global or holdover). One `ts get` answers at most 63
/// events (TS_GET_MAX), so the backend drains `max_events` in protocol-sized
/// calls and stops at the first short answer; the overflow flag of any call
/// is kept. `timestamp_ns` is `ticks` at the device's `caps.tick_hz`.
#[tauri::command]
fn ts_get(max_events: u16) -> Result<TsResultPayload, String>
// struct TsRow { inputs, ticks, time_kind, timestamp_ns }
// struct TsResultPayload { events: Vec<TsRow>, overflow: bool }
// overflow mirrors the FW's `overflow=` field (capture ring overrun);
// the TimestampViewer shows a red OVERFLOW banner and the JSON export
// carries the flag.

#[tauri::command]
fn ts_disarm() -> Result<(), String>
```

### Sync

```rust
#[tauri::command]
fn sync_arm() -> Result<(), String>

/// `sync master [period_tick]`; without a period the device's default.
#[tauri::command]
fn sync_master(period_tick: Option<u32>) -> Result<(), String>

#[tauri::command]
fn sync_start() -> Result<(), String>

#[tauri::command]
fn sync_stop() -> Result<(), String>

/// Every item of `sync status`: state, generation, freq_ppm, residual_tick,
/// holdover_ms, period_tick, seen_tick, and `start` (`{ state, reason? }`).
#[tauri::command]
fn sync_status() -> Result<SyncStatus, String>

/// `sync period` reads the expected pulse period in ticks; with a value it
/// sets it (only while unsynced).
#[tauri::command]
fn sync_period(period_tick: Option<u32>) -> Result<u32, String>

#[tauri::command]
fn sync_disarm() -> Result<(), String>
```

### Function instances

```rust
#[tauri::command]
fn pwm_set(id: String, freq_hz: Option<u32>, duty_pct: Option<f64>, pulse_us: Option<f64>) -> Result<PwmSetResult, String>
#[tauri::command]
fn servo_set(id: String, pulse_us: Option<f64>, angle_deg: Option<f64>) -> Result<ServoSetResult, String>
#[tauri::command]
fn clk_set(id: String, freq_hz: Option<f64>, duty_pct: Option<f64>, mode: Option<ClkMode>) -> Result<ClkSetResult, String>

/// `kind` is pwm, servo, clk or clk_count; the instances start / stop
/// together. For `shift` (or shift_in, shift_in_per, shift_out) there is no
/// group start: the instances start one after the other and the first
/// refusal ends the run.
#[tauri::command]
fn fn_start(kind: String, ids: Vec<String>) -> Result<(), String>
#[tauri::command]
fn fn_stop(kind: String, ids: Vec<String>) -> Result<(), String>
/// Not for a shift register (it has no single value): `shift_state`.
#[tauri::command]
fn fn_state(kind: String, id: String) -> Result<RunState, String>

/// `shift set <id> [bits=<n>] value=0x<hex>`: shift a value out of an output
/// register and latch it (the output is enabled: it runs). `value` is `0x` and
/// hex digits.
#[tauri::command]
fn shift_set(id: String, bits: Option<u16>, value: String) -> Result<(), String>

/// Whether the shift register runs, and the value it holds (an output's
/// shadow) or shows (an input, `shift get`). A running periodic capture owns
/// the machine: `bits` and `value` are null then.
#[tauri::command]
fn shift_state(id: String) -> Result<ShiftStateView, String>
```

A refusal that carries continuation lines (`ERR BAD_MAP count=N`,
`ERR NO_RESOURCE count=N`) comes back as the SDK's message followed by every
line, one per line, in the order the device sent them.

### Buses

```rust
#[tauri::command]
fn spi_caps() -> Result<SpiCaps, String>
/// `spi cfg <id> ...`: replaces the whole configuration (a key that is
/// `null` takes the device's default) and starts the instance.
#[tauri::command]
fn spi_cfg(id: String, cfg: SpiCfg) -> Result<SpiConfig, String>
/// `spi xfer <id> [cs=<n>] [tx=<hex>] [rx=<n>]`; the bytes travel as numbers.
#[tauri::command]
fn spi_xfer(id: String, cs: Option<u8>, tx: Vec<u8>, rx: Option<u32>) -> Result<XferResult, String>

#[tauri::command]
fn i2c_caps() -> Result<I2cCaps, String>
#[tauri::command]
fn i2c_cfg(id: String, cfg: I2cCfg) -> Result<I2cConfig, String>
/// `op` is `read`, `write` or `write_read`: `read` and `write_read` need `rx`
/// (told before anything is sent), `write` and `write_read` carry `tx`.
#[tauri::command]
fn i2c_xfer(id: String, op: I2cOp, addr: u16, tx: Vec<u8>, rx: Option<u32>, unstick: bool) -> Result<XferResult, String>
#[tauri::command]
fn i2c_scan(id: String, unstick: bool) -> Result<I2cScan, String>

#[tauri::command]
fn uart_caps() -> Result<UartCaps, String>
#[tauri::command]
fn uart_cfg(id: String, cfg: UartCfg) -> Result<UartConfig, String>
/// Answers the number of bytes queued; `! UART_TX_DONE` follows.
#[tauri::command]
fn uart_send(id: String, tx: Vec<u8>) -> Result<u32, String>
/// The push of received bytes (`! UART_RX`) on or off.
#[tauri::command]
fn uart_rx(id: String, on: bool) -> Result<(), String>
```

The pushes (`! UART_RX`, `! UART_TX_DONE`) reach the frontend as
`tcapi://function-event` while the event stream is on (`subscribe`).

### Utility

```rust
#[tauri::command]
fn raw_command(text: String) -> Result<String, String>

/// Write export payloads (CSV/JSON built by the frontend) to a path
/// chosen via the save dialog.
#[tauri::command]
fn write_text_file(path: String, contents: String) -> Result<(), String>
```

### Backend → Frontend Events

| Event | Payload | Source |
|---|---|---|
| `tcapi://log` | `{ direction: "sent"\|"received"\|"event"\|"error", line }` | SDK traffic hook (every wire line) + scan probe failures |
| `tcapi://input-events` | `{ seq, lost, stall, end, timeKind, events: [{ ticks, inputs }] }` | `! TS` event block (`subscribe on`) |
| `tcapi://stream-loss` | the SDK's `StreamLoss` (`kind`: `seq_gap`, `corrupt`, `overflow`) | events the host found missing |
| `tcapi://function-event` | the SDK's tagged push event (`{ "type": "uart_rx", "function", "data", "lost", "framing", "framing_error" }`, `{ "type": "uart_tx_done", "function" }`, `{ "type": "clk_done", ... }`, ...) | events of function instances; the Buses tab shows the UART ones, the others only appear in the traffic log |
| `tcapi://failsafe`, `tcapi://heartbeat-failed` | see the safety panel | `! FAILSAFE`, the host heartbeat |
| `tcapi://pattern-done` | `{ loops }` | `! PATTERN_DONE` push |
| `tcapi://pattern-timeout` | `{ loops }` | `! PATTERN_TIMEOUT` push |
| `tcapi://unknown-event` | `{ raw }` | unrecognized push lines |

`inputs` is the logical input word of the pins in the map's edge mask, bit =
GP pin. There is no sync push event (the v1 `SyncDone` / `tcapi://sync-done`
are gone).

### Wire types seen by the frontend

The backend returns the SDK types as serde JSON; the frontend mirrors them
in `src/store/store.ts` / `src/lib/pinmap.ts` / `src/lib/pattern.ts`:

| Type | Fields |
|---|---|
| `VersionInfo` | `major, minor, patch, protocol_version` (2) |
| `Capabilities` | `dio` (25), `out`, `in`, `tick_hz` (150000000), `pattern_tick_hz` (5000000), `pattern_max`, `ring`, `sync_period_min`, `sync_period_max`, `features` (bit 0 sync, bit 1 reset, ... bit 8 start_at), `evbuf`, `warp_max` |
| `MapView` | `pins` (a `PinMap`), `fn_count` |
| `SyncStatus` | `state` (unsynced, acquiring, locked, holdover), `generation`, `freq_ppm`, `residual_tick`, `holdover_ms`, `period_tick`, `seen_tick`, `start` (`{ state: idle\|scheduled\|armed\|started\|dropped, reason? }`) |
| `TsRow` | `inputs`, `ticks`, `time_kind` (local, global, holdover), `timestamp_ns` |
| `IoState` | `inputs, outputs` (GP-bit words) |
| `PinMap` | `flags, direction, pull_up, pull_down, out_default, out_polarity, in_polarity, edge` |
| `PatternStep` | `out_bits` (GP bits), `hold_ticks` |
| `PatternStatus` | `state, step, loops, total` |

## 10. Backend State Management

The Tauri backend maintains a shared application state that holds the
active connection and device information.

```rust
use std::sync::Mutex;
use tauri::State;

struct AppState {
    connection: Option<Connection>,
    device_info: Option<DeviceInfo>,
}

type ManagedState = State<'_, Mutex<AppState>>;

#[tauri::command]
fn read_state(state: ManagedState) -> Result<IoState, String> {
    let mut app = state.lock().map_err(|e| e.to_string())?;
    let conn = app.connection.as_mut().ok_or("Not connected")?;
    conn.state().map_err(|e| e.to_string())
}
```

For push events, a background thread reads from the serial port and emits
Tauri events:

```rust
fn start_event_listener(app: tauri::AppHandle, rx: mpsc::Receiver<PushEvent>) {
    std::thread::spawn(move || {
        while let Ok(event) = rx.recv() {
            match event {
                PushEvent::Events(block) => {
                    app.emit("tcapi://input-events", json!({ "seq": block.seq, "timeKind": block.kind, .. })).ok();
                }
                PushEvent::PatternDone { loops } => {
                    app.emit("tcapi://pattern-done", json!({ "loops": loops })).ok();
                }
                // Loss, PatternTimeout, Unknown ...; there is no sync event
            }
        }
    });
}
```
