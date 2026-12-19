# Tcapi Tools

<!-- TODO: uncomment when CI is wired
[![CI](https://github.com/alphaelements/tcapi-tools/actions/workflows/ci.yml/badge.svg)](https://github.com/alphaelements/tcapi-tools/actions)
-->
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Multi-language SDK and GUI application for **Tcapi-DIO**, an RP2350-based
high-speed digital I/O unit.

## Features

- **Rust SDK** — the reference implementation
- **TypeScript/Node.js SDK** — for Electron apps and Node-based tooling
- **Python SDK** — for scripting, automation, and Jupyter integration
- **C# SDK** — for .NET and Unity applications

All four SDKs offer the same API (the Rust SDK is the reference; the others
follow its names in their language's style): digital I/O, output patterns,
timestamps in device ticks and the `! TS` event stream, multi-device sync
(`sync status`, `sync start_at`), the safety functions, the unified pin map
(draft sequence `map stage` / `map check` / `map commit`, `caps fn`,
`map usage`), the function instances (PWM, servo, clock output, shift
register), the virtual SPI / I2C / UART buses (transactions, on-board
sequences, bulk transfers), and typed values for all twelve push events.
They speak the main wire of the current Tcapi-DIO firmware (`proto=2`) only;
a firmware of an older wire is refused with an error. Reading and writing the
`map.toml` / `pattern.toml` files is available in the Rust SDK; the other
three SDKs read `safety.toml`.

The SDKs are tested against the golden transcripts of the firmware
(`protocol/golden/`) with fake devices. Hardware smoke tests exist but are
not part of the default test run.
- **Desktop GUI** — cross-platform app built with Tauri v2 + React
- **CLI** — see [tcapi-cli](https://github.com/alphaelements/tcapi-cli) for the standalone command-line tool

## SDK Languages

| Language   | Path              | Status      |
|------------|-------------------|-------------|
| Rust       | `sdk/rust/`       | Implemented |
| TypeScript | `sdk/typescript/` | Implemented |
| Python     | `sdk/python/`     | Implemented |
| C#         | `sdk/csharp/`     | Implemented |

"Implemented" means the API above is present and its tests pass against the
golden transcripts.

## GUI

The desktop GUI is built with [Tauri v2](https://v2.tauri.app/) + React +
TypeScript. It provides a visual interface for device configuration, real-time
signal monitoring, and pattern editing.

- Frontend: `gui/src/` (React + TypeScript)
- Backend: `gui/src-tauri/` (Rust, wraps the Rust SDK)

## Directory Structure

```
tcapi-tools/
├── sdk/
│   ├── rust/           # Rust SDK (reference implementation)
│   ├── typescript/     # TypeScript/Node.js SDK
│   ├── python/         # Python SDK
│   └── csharp/         # C# SDK
├── gui/
│   ├── src/            # React frontend
│   └── src-tauri/      # Tauri backend (Rust)
├── docs/               # Architecture and design docs
├── Cargo.toml          # Workspace root
├── deny.toml           # cargo-deny configuration
└── lefthook.yml        # Git hooks
```

## Building from Source

### Prerequisites

- Rust 1.80+ (via [rustup](https://rustup.rs/))
- Node.js 20+ and npm
- Platform-specific Tauri dependencies (see [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/))

### Rust SDK

```bash
cargo build --workspace
cargo test --workspace
```

### GUI

```bash
cd gui
npm install
npm run tauri dev    # development mode
npm run tauri build  # production build
```

## License

Licensed under the [Apache License, Version 2.0](LICENSE).

## Contributing

Contribution guidelines are coming soon. In the meantime, please open an issue
to discuss proposed changes before submitting a pull request.
