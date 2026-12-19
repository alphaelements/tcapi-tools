# System Architecture

## 1. Overview

Tcapi Tools is a monorepo providing multi-language SDKs and a GUI application
for **Tcapi-DIO**, an RP2350-based high-speed digital I/O unit. Tcapi-DIO
offers 25 DIO channels (ch0-ch24 on GP0-GP22, GP26 and GP27) with 64-bit
timestamps in device ticks (one tick is 1/150 MHz at the default clock),
output pattern generation (200 ns tick), pin-map function instances (PWM,
servo, clock output, shift register) and virtual SPI / I2C / UART buses, and
multi-device clock synchronization over a single USB connection.

The system speaks one protocol version, **proto=2**, defined in
[`protocol-reference.md`](protocol-reference.md) and verified by the golden
transcripts in `protocol/golden/`. The SDK API surface is in
[`sdk-api-design.md`](sdk-api-design.md); the TOML formats in
[`config-files.md`](config-files.md).

### Channels and pins

| Channel | GP pin | Bit |
|---|---|---|
| ch0-ch22 | GP0-GP22 | bit0-bit22 |
| ch23 | GP26 | bit26 |
| ch24 | GP27 | bit27 |

GP23, GP24, GP25 and GP28 are not DIO. Every mask on the wire is a physical
GP bit position (`VALID_DIO_MASK = 0x0c7fffff`); channels are a display
concept only. Each SDK provides `ch_to_gp`, `gp_to_ch`, `VALID_DIO_MASK` and
`pin_label`, and the CLI, GUI and VS Code extension use nothing else for pin
arithmetic.

### Related Repositories

| Repository | Description |
|---|---|
| [tcapi-dio](https://github.com/alphaelements/tcapi-dio) | Firmware (Rust, no_std, bare-metal RP2350) |
| [tcapi-cli](https://github.com/alphaelements/tcapi-cli) | Standalone CLI tool (Rust, std) |
| **tcapi-tools** (this repo) | SDKs (Rust/TS/Python/C#) + GUI application |

## 2. System Diagram

```
┌─────────────────────────────────────────────────────────────┐
│ Host Applications                                           │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌─────────────┐│
│  │ GUI App  │  │ CLI Tool │  │ MCP Srv  │  │ User Apps   ││
│  │ (Tauri)  │  │(tcapi-cli│  │ (future) │  │ (custom)    ││
│  └────┬─────┘  └────┬─────┘  └────┬─────┘  └──────┬──────┘│
│       │              │              │               │       │
│  ┌────┴──────────────┴──────────────┴───────────────┴────┐  │
│  │                    Tcapi SDK                          │  │
│  │  Rust │ TypeScript │ Python │ C#                      │  │
│  │  ─────────────────────────────────                    │  │
│  │  discovery │ transport │ protocol │ events │ types    │  │
│  └────────────────────────┬──────────────────────────────┘  │
│                           │ USB CDC (serial port)           │
└───────────────────────────┼─────────────────────────────────┘
                            │
                   ┌────────┴────────┐
                   │   Tcapi-DIO     │
                   │   (RP2350)      │
                   │   25 DIO pins   │
                   └─────────────────┘
```

The host communicates with Tcapi-DIO over USB CDC using a text-based command
protocol. The SDK abstracts the serial port handling, command framing,
response parsing, and event subscription into a clean API. The GUI and CLI
are thin layers on top of the SDK.

## 3. SDK Architecture

The SDK follows a 4-layer design. Each language implementation mirrors the
same layers to ensure consistent behavior and API surface.

### Layer 1 -- Discovery

Enumerates USB serial ports and identifies Tcapi-DIO devices by filtering on
USB VID (`0x2E8A`), PID (`0x1175`), and product string prefix (`"Tcapi"`),
then confirms `proto=2` with `version`. Returns a list of `DeviceInfo`
objects containing UID, device number, port path, and firmware version.

### Layer 2 -- Transport

Manages the serial port connection (open with DTR asserted, close, read,
write). Sends text-mode commands (`{command}\r\n`, at most 256 bytes) and
reads exactly one response per command: a single line, or a `count=N` header
plus N continuation lines. It detects timeouts, malformed lines and short
counted responses, and recovers with a `ping` handshake (`desync` state);
when that fails the connection is closed. Push event lines are separated from
responses here and routed to Layer 4. The transport layer is protocol-agnostic
-- it deals only with line-level I/O.

### Layer 3 -- Protocol

Maps typed API calls to text commands and parses response strings into typed
results. For example, `connection.caps()` sends `caps\r\n`, receives
`OK dio=25 out=0 in=25 tick_hz=150000000 pattern_tick_hz=5000000 pattern=256 ring=16384 sync_period_min=1000 sync_period_max=1500000000 feat=0x000001ff evbuf=16384 warp_max=1500000000`,
and returns a `Capabilities` struct. This layer also translates `ERR <NAME>`
responses into typed error values. Unknown keys, unknown error names and
out-of-range values are errors, never defaults.

Several commands produce counted multi-line responses: `ts get` returns
`OK count=N overflow=<0|1>` followed by N event lines, `map commit` returns
`OK count=N` with one line per function instance, and `help`, `map usage`,
`caps fn`, `excl get` and `shift read` follow the same form; `sync status` is a
single line. The transport handles counted reads for these cases.

### Layer 4 -- Events

Manages asynchronous push events from the device. There are exactly twelve
kinds: `! TS <base64>` (blocks of input changes, or of shift-register
samples), `! BD <base64>`, `! BURST_DONE`, `! PATTERN_DONE`,
`! PATTERN_TIMEOUT`, `! FAILSAFE`, `! SEQ_DONE`, `! SERVO_DONE`,
`! CLK_DONE`, `! SHIFT_CHANGE`, `! UART_RX` and `! UART_TX_DONE`
(`protocol-reference.md` section 7). The layer decodes `! TS` and `! BD`
blocks and hands every event to the application as a typed value; a gap in
the block numbers or a block that cannot be decoded is delivered as a loss
notice ahead of the next block. Unknown event lines are logged as errors and
discarded. The SDK owns the device `subscribe` state: it is switched on when
the first subscriber attaches and off when the last one leaves. The
implementation is language-specific:

| Language | Event Mechanism |
|---|---|
| Rust | `std::sync::mpsc::Receiver` (no async runtime) |
| TypeScript | `EventEmitter` / async iterator |
| Python | `EventSubscription` (thread-safe `queue.Queue`, context manager) |
| C# | `IObservable<T>` (Reactive Extensions pattern) |

### Host-Side Processing

The SDK also implements host-side computations that the protocol leaves to the
host:

- **Time in ticks**: `ts get` rows and `! TS` events carry a 64-bit time in
  device ticks and a time kind (local, global, holdover). The SDKs return the
  tick count as is; a nanosecond value is `ticks / tick_hz * 1e9` with
  `tick_hz` read from `caps` (a parameter, never a constant), computed by the
  caller with integer arithmetic wide enough for the product. There is no count
  extension and no correction step on the host: the device sends one
  self-consistent 64-bit time and, while synchronised, already converts it to
  the master's time base.
- **Event block decoding and loss**: the SDK rebuilds the times and pin
  states of a `! TS` block from its reference and differences, and detects
  missing blocks from the block number (`seq`); see
  `protocol-reference.md` section 8.
- **Pattern tick conversion**: pattern hold times are ticks of 200 ns
  (`caps.pattern_tick_hz` = 5000000); a nanosecond value is converted only
  when it is an exact multiple, otherwise it is an error.
- **Map draft rows**: the pin map is applied as `map stage` rows (at most 256
  bytes each), `map check` and `map commit`; the SDK splits a draft into rows
  and sends them in that order.
- **TOML configuration**: `map.toml` / `pattern.toml` parsing lives in the Rust
  SDK (`tcapi-sdk` `config`) only; the CLI, the GUI backend and the VS Code
  extension (through its native layer) reuse it.

## 4. GUI Architecture

The GUI is a desktop application built with **Tauri v2** (Rust backend) and
**React 19** (TypeScript frontend).

### Data Flow

```
┌─────────────────────────────────────────────────┐
│                   Frontend                       │
│  React 19 + TypeScript + Vite                   │
│  Zustand (state) │ uPlot (waveforms)            │
│                                                  │
│  invoke("read_inputs") ──────────────────┐       │
│  listen("input-change", cb) ◄────────────┼──┐    │
└──────────────────────────────────────────┼──┼────┘
                    Tauri IPC              │  │
┌──────────────────────────────────────────┼──┼────┐
│                   Backend                │  │    │
│  Tauri v2 (Rust)                        │  │    │
│                                          │  │    │
│  #[tauri::command]                       │  │    │
│  fn read_inputs(state) -> IoState  ◄─────┘  │    │
│                                             │    │
│  // push events:                            │    │
│  app.emit("input-change", payload) ─────────┘    │
│                                                  │
│  tcapi-sdk (Rust) ──► serial port ──► device     │
└──────────────────────────────────────────────────┘
```

- **Frontend to Backend**: The React frontend calls Tauri commands via
  `invoke()`. Each command is a Rust function annotated with
  `#[tauri::command]` that delegates to `tcapi-sdk`.
- **Backend to Frontend**: Push events from the device (input changes,
  pattern completion, sync events) are forwarded to the frontend via
  `app.emit()`. The frontend subscribes with `listen()`.
- **State Management**: Zustand stores on the frontend hold device state,
  connection status, and UI state. Tauri commands return typed responses
  that update the store.

## 5. Monorepo Structure

```
tcapi-tools/
├── Cargo.toml              # Rust workspace root (members: sdk/rust, gui/src-tauri)
├── Cargo.lock              # Committed -- reproducible builds
├── deny.toml               # cargo-deny configuration (license auditing)
├── lefthook.yml            # Pre-commit hooks (clippy, fmt, test)
├── LICENSE                 # Apache-2.0
│
├── sdk/
│   ├── rust/               # Reference SDK implementation
│   │   ├── Cargo.toml      # tcapi-sdk crate
│   │   └── src/
│   │       ├── lib.rs
│   │       ├── types.rs    # Shared types (DeviceInfo, Capabilities, etc.)
│   │       ├── instance.rs # Function instances (PWM, servo, clock, shift register)
│   │       ├── bus.rs      # Virtual SPI / I2C / UART buses
│   │       └── error.rs    # SdkError enum with typed device error codes
│   │
│   ├── typescript/         # TypeScript SDK (@alphaelements/tcapi-sdk)
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │
│   ├── python/             # Python SDK (tcapi-sdk)
│   │   ├── pyproject.toml
│   │   └── src/
│   │
│   └── csharp/             # C# SDK (Tcapi.Sdk)
│       ├── Tcapi.Sdk.sln
│       ├── src/Tcapi.Sdk/
│       └── tests/Tcapi.Sdk.Tests/
│
├── gui/
│   ├── package.json        # Frontend (React + Vite)
│   ├── vite.config.ts
│   ├── tsconfig.json
│   ├── index.html
│   ├── src/                # React components, styles, state
│   │   ├── App.tsx
│   │   ├── main.tsx
│   │   └── styles/
│   ├── public/
│   └── src-tauri/          # Tauri backend (Rust)
│       ├── Cargo.toml      # tcapi-gui crate (depends on tcapi-sdk)
│       ├── tauri.conf.json
│       └── src/
│           ├── main.rs
│           └── lib.rs
│
├── docs/
│   ├── architecture.md     # This document
│   ├── protocol-reference.md   # proto=2 text protocol (main wire)
│   ├── sdk-api-design.md
│   ├── config-files.md     # map.toml (schema v3) / pattern.toml / safety.toml (schema v2)
│   ├── fixtures/           # TOML conformance fixtures
│   ├── gui-feature-spec.md
│   └── mockups/            # SVG mockups for GUI design
│
├── protocol/
│   └── golden/             # golden transcripts (copied from the firmware)
│
└── tmp/                    # Scratch files (git-ignored)
```

### Workspace Configuration

The Rust workspace (`Cargo.toml` at the root) includes two members:

- `sdk/rust` -- the `tcapi-sdk` crate, the foundation for all host-side logic
- `gui/src-tauri` -- the `tcapi-gui` crate, which depends on `tcapi-sdk`

Node packages are managed separately:

- `gui/` -- Vite + React frontend with `@tauri-apps/api` and
  `@tauri-apps/plugin-shell`
- `sdk/typescript/` -- standalone TypeScript SDK (`@alphaelements/tcapi-sdk`)

Python and C# packages have their own build systems (`pyproject.toml` and
`.sln`/`.csproj` respectively).

## 6. Third-Party Dependency Management

### Lockfiles

All lockfiles are committed to ensure reproducible builds:

| Language | Lockfile | Location |
|---|---|---|
| Rust | `Cargo.lock` | Repository root |
| Node (GUI) | `package-lock.json` | `gui/` |
| Node (TS SDK) | `package-lock.json` | `sdk/typescript/` |
| Python | (pinned in `pyproject.toml`) | `sdk/python/` |
| C# | (version pinning in `.csproj`) | `sdk/csharp/` |

### License Auditing

- **Rust**: `cargo-deny` with `deny.toml` at the repository root.
  Configured to allow only MIT and Apache-2.0 licenses.
- **Node**: Standard npm audit. License compliance checked in CI.
- **Python**: Dependencies limited to well-known permissive-licensed packages
  (`pyserial` is BSD-3-Clause).
- **C#**: NuGet packages audited manually. License metadata in `.csproj`.

### Pre-Commit Hooks

`lefthook.yml` runs the following checks before each commit:

- `cargo clippy --all-targets -- -D warnings` (zero warnings policy)
- `cargo fmt --all -- --check`
- `cargo test`

## 7. Cross-Language Consistency

All four SDK implementations share identical:

- **Type names**: `DeviceInfo`, `Capabilities`, `IoState`, `PinMap`,
  `PatternStep`, `TimestampEvent`, `PatternStatus`, etc. (adapted to
  language naming conventions)
- **Method signatures**: Same parameters and return types for all operations
- **Error types**: Typed error enum/class with variants for each device
  error code (`BadCommand`, `BadParam`, `BadMap`, `Busy`, etc.) plus
  connection/parse/timeout errors
- **Response structures**: All types serialize to identical JSON, enabling
  cross-language interoperability and consistent `--json` output
- **Behavior**: Edge cases, timeouts, error handling, and event semantics
  are documented in `docs/sdk-api-design.md` and must be implemented
  identically

The Rust SDK is the **reference implementation**. Other SDKs should match
its behavior exactly. The shared reference is the set of golden transcripts in
`protocol/golden/` (exact request and response lines recorded from the
firmware): every SDK fake device generates its responses from them or is
checked against them, and hand-written response lines are limited to negative
tests. The copies are kept identical to the firmware's by the workspace script
`scripts/sync-protocol-golden.sh --check`.
