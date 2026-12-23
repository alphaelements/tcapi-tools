# Cross-Language SDK API Design

This document defines the API surface, type system, and behavioral
contracts for all Tcapi SDK implementations. The Rust SDK is the reference
implementation; TypeScript, Python, and C# SDKs must match its behavior
exactly.

It describes protocol **v2** (`proto=2`) on the main wire of the Tcapi-DIO
firmware: device-tick timestamps, `! TS` event blocks, `sync status`, and the
`map stage` / `map check` / `map commit` map sequence. The wire protocol is
defined in [`protocol-reference.md`](protocol-reference.md); the TOML file
formats in [`config-files.md`](config-files.md). There is no older-wire type,
constant or fallback in any SDK.

Scope of the API: every SDK (Rust, TypeScript, Python, C#) offers the same
set: digital I/O, patterns, timestamps and the event stream, sync, safety, the
unified pin map (draft sequence, `caps fn`, `map usage`), the function
instances (PWM, servo, clock output, shift register), the virtual buses (SPI,
I2C, UART, transactions, on-board sequences, bulk transfers) and the twelve
push events. Rust is the reference; the signatures below are Rust, and the
other languages follow the naming rule of section 1.

## 1. Design Principles

1. **Consistent API across all languages.** Same types, same methods, same
   error semantics. A developer who learns one SDK can use any other
   immediately.

2. **Language-idiomatic naming.** Types and methods follow each language's
   conventions:
   - Rust / Python: `snake_case` methods, `PascalCase` types
   - TypeScript / C#: `camelCase` methods, `PascalCase` types

3. **Typed errors.** Every error has a specific variant. No stringly-typed
   errors. Error types map 1:1 to device error names plus SDK-specific
   conditions.

4. **Async-first for events.** Event subscriptions use the language's native
   async primitive. Synchronous wrappers are provided where idiomatic.

5. **Zero silent failures.** Every error is propagated. Parsing failures,
   timeouts, out-of-range values, unknown responses and unknown events always
   produce an error, never a default value.

6. **JSON round-trip fidelity.** All types serialize to identical JSON
   regardless of language. This enables cross-language interoperability
   and consistent tooling output.

7. **Physical GP bits on the wire.** Every mask the SDK sends or returns is a
   physical GP bit position (section 2, Pin conventions). Logical channels
   ch0-ch24 are a display concept; applications convert with the SDK pin
   helpers and never re-implement the bit arithmetic.

8. **One protocol version, one wire.** An SDK accepts the `proto` value it was
   built for (2) and nothing else, and it parses every response with the exact
   key set of the protocol reference. A firmware of an older wire (a `caps`
   answer without `tick_hz`, a `map get` answer with `v=2`) stops the SDK with
   the dedicated `OldWire` error; no value is ever taken from it.

## 2. Core Types

### Pin conventions

| Channel | GP pin | Bit |
|---|---|---|
| ch0-ch22 | GP0-GP22 | bit0-bit22 |
| ch23 | GP26 | bit26 |
| ch24 | GP27 | bit27 |
| (not DIO) | GP23, GP24, GP25, GP28 | always 0 in every mask |

Every SDK exports:

```rust
pub const PROTO_VERSION: u8 = 2;
pub const DIO_CHANNELS: u8 = 25;
pub const VALID_DIO_MASK: u32 = 0x0C7F_FFFF;
pub const PATTERN_TICK_NS: u32 = 200;
pub fn ch_to_gp(ch: u8) -> Result<u8>      // 0-24 -> 0-22, 26, 27
pub fn gp_to_ch(gp: u8) -> Result<u8>      // inverse; GP23/24/25/28 are errors
pub fn pin_label(gp: u8) -> Result<String> // e.g. "GP26 (ch23)"
```

The CLI, GUI and VS Code extension use only these. A mask with a bit outside
`VALID_DIO_MASK` is rejected by the SDK (`InvalidArgument`) before anything is sent; the device
rejects it as well (`BadParam` / `BadMap`).

### DeviceInfo

Represents a discovered Tcapi-DIO device.

**Rust:**
```rust
pub struct DeviceInfo {
    pub uid: String,
    pub device_number: Option<u8>,
    pub port: String,
    pub version: Option<String>,
}
```

**TypeScript:**
```typescript
interface DeviceInfo {
    uid: string;
    deviceNumber: number | null;
    port: string;
    version: string | null;
}
```

**Python:**
```python
@dataclass
class DeviceInfo:
    uid: str
    device_number: int | None
    port: str
    version: str | None
```

**C#:**
```csharp
public record DeviceInfo(
    string Uid,
    byte? DeviceNumber,
    string Port,
    string? Version
);
```

JSON representation:
```json
{
    "uid": "AABBCCDD11223344",
    "device_number": 1,
    "port": "/dev/ttyACM0",
    "version": "0.1.3"
}
```

`device_number` is `null` when the device number is unassigned (firmware
value 255). `version` is the `fw=` value of the `version` command.

### VersionInfo

```rust
pub struct VersionInfo {
    pub major: u8,
    pub minor: u8,
    pub patch: u8,
    pub protocol_version: u8,   // always 2
}
```

### Capabilities

Parsed from `caps` (`OK dio=25 out=<n> in=<n> tick_hz=<n> pattern_tick_hz=<n>
pattern=<n> ring=<n> sync_period_min=<n> sync_period_max=<n> feat=0x%08x
evbuf=<n> warp_max=<n>`).

```rust
pub struct Capabilities {
    pub dio: u8,                // 25
    pub out: u8,                // number of output pins
    pub r#in: u8,               // number of input pins (Python: `in_`)
    pub tick_hz: u32,           // unit of every time value (150000000)
    pub pattern_tick_hz: u32,   // unit of `hold_ticks` (5000000)
    pub pattern_max: u16,       // wire key `pattern`
    pub ring: u32,
    pub sync_period_min: u32,   // ticks
    pub sync_period_max: u32,   // ticks
    pub features: u32,          // wire key `feat`
    pub evbuf: u32,             // event buffer behind `subscribe on`
    pub warp_max: u32,          // ticks; see protocol-reference.md, `caps`
}
```

Helper methods on `Capabilities`:

- `has_sync() -> bool` — bit 0 (`FEAT_SYNC = 0x1`): multi-device clock
  sync (`sync` commands).
- `has_reset() -> bool` — bit 1 (`FEAT_RESET = 0x2`): reset commands.
- `has(feature: Feature) -> bool` — any of the nine bits below.
- `feature_list() -> Vec<Feature>` — the defined features whose bit is set,
  in bit order.

The nine feature bits of `caps feat=` are a public type (`Feature` enum in
Rust/Python/TS/C#) with a constant for each bit, so callers test feature
support without hard-coded literals:

| Bit | Feature (`Feature`) | Constant | Commands announced |
|----:|---------------------|----------|--------------------|
| 0 | `Sync` | `FEAT_SYNC = 0x01` | `sync` |
| 1 | `Reset` | `FEAT_RESET = 0x02` | `reset`, `bootsel`, `pattern reset` |
| 2 | `Wdog` | `FEAT_WDOG = 0x04` | `wdog`, `safety`, `failsafe clear`, `! FAILSAFE` |
| 3 | `Excl` | `FEAT_EXCL = 0x08` | `excl set|clear|get` |
| 4 | `OutReset` | `FEAT_OUTRESET = 0x10` | `outputs reset` |
| 5 | `RstInfo` | `FEAT_RSTINFO = 0x20` | `rstinfo` |
| 6 | `UsbSafe` | `FEAT_USBSAFE = 0x40` | `usbsafe` |
| 7 | `Pads` | `FEAT_PADS = 0x80` | `pads` |
| 8 | `StartAt` | `FEAT_START_AT = 0x100` | `sync start_at` |

`Feature::ALL` lists them in bit order and `Feature::MASK` (`0x1ff`) is the mask
of all defined bits. A host sends a command only when its bit is set (an older
firmware answers `UNKNOWN_CMD`). The SDK does not check the bit before every
call; applications that must support older firmware call `caps()` first.

### IoState

Parsed from `state` (`OK in=0x%08x out=0x%08x`). Physical GP bits, logical
levels.

```rust
pub struct IoState {
    pub inputs: u32,
    pub outputs: u32,
}
```

### PinMap

The digital I/O part of the pin map. The type name has no version suffix.
Parsed from `map get` (together with the function-instance count, see
`MapView`) and sent as a `map stage` draft.

```rust
pub struct PinMap {
    pub flags: u8,          // reserved, must be 0
    pub direction: u32,     // key `dir`, 1 = output
    pub pull_up: u32,       // key `pu`
    pub pull_down: u32,     // key `pd`
    pub out_default: u32,   // key `def`
    pub out_polarity: u32,  // key `opol`
    pub in_polarity: u32,   // key `ipol`
    pub edge: u32,          // key `edge`, inputs captured by `subscribe on` and `ts arm`
}

/// `map get`: the digital I/O masks and the number of function instances.
pub struct MapView {
    pub pins: PinMap,       // valid (R-M1) or the response is refused
    pub fn_count: u16,      // key `fn_count`
}

impl PinMap {
    /// `PinMap::default()`: the map applied at power-up without a saved
    /// map: every DIO pin an input with pull-down and edge enabled.

    /// Same rules as the firmware (BAD_MAP); error on the first violation.
    pub fn validate(&self) -> Result<()>

    /// Validates, then returns the `map stage` command lines of this map:
    /// `map stage count=<n>` and the `map stage row=<i> of=<n> data=...`
    /// rows (every DIO pin stated, no function instance).
    pub fn to_stage_commands(&self) -> Result<Vec<String>>
}

/// Parse the text after `OK ` of a `map get` response (`protocol` module).
pub fn parse_map(data: &str) -> Result<MapView>
```

`parse_map` accepts exactly `v=3` and the ten keys of `map get`; any other
version, a missing or an unknown key, or an invalid map is `Parse`. The eight
masks of `map get` are display values: they are not sent back to the device.
The SDK sends a map as a draft (`map stage` rows, `map check`, `map commit`,
see "Pin Map Commands").

`validate()` rules (R-M1), the same in every language and the same as the
firmware:

| Field | Rule |
|---|---|
| `flags` | 0 |
| `direction` | subset of `VALID_DIO_MASK` |
| `pull_up` | subset of `VALID_DIO_MASK & !direction`; `pull_up & pull_down == 0` |
| `pull_down` | subset of `VALID_DIO_MASK & !direction` |
| `out_default` | subset of `direction` |
| `out_polarity` | subset of `direction` |
| `in_polarity` | subset of `VALID_DIO_MASK & !direction` |
| `edge` | subset of `VALID_DIO_MASK & !direction` |

### PatternStep

```rust
pub struct PatternStep {
    pub out_bits: u32,      // logical output levels, physical GP bits, subset of direction
    pub hold_ticks: u32,    // >= 1; one tick = 200 ns (PATTERN_TICK_NS; 1 / Capabilities.pattern_tick_hz)
}

/// Nanoseconds -> ticks. Only the hold part is converted: an exact multiple
/// of 200 ns, at least one tick, not above u32 ticks; anything else is an
/// error (never rounded).
pub fn hold_ticks_from_ns(ns: u64) -> Result<u32>

impl PatternStep {
    pub fn validate(&self) -> Result<()>    // DIO bits only, hold_ticks >= 1
    pub fn to_text(&self) -> Result<String> // "0x1:5", the `pattern add` form
    pub fn hold_ns(&self) -> u64            // hold_ticks * 200 (tick part only)
}
```

The primary representation in every API is the tick. One step lasts
`hold_ticks x 200 ns + 133 ns` on the device; the 133 ns per step is not
modelled by the helper.

### PatternStatus

```rust
pub struct PatternStatus {
    pub state: PatternState,
    pub step: u16,          // step being output while running, else 0
    pub loops: u16,         // completed passes
    pub total: u16,         // steps in the buffer
}

pub enum PatternState {
    Idle,
    Loaded,
    Running,
    Done,
}

pub enum PatternMode {
    Once,
    Loop,
}
```

### TimestampEvent

One line of a `ts get` response (`in=0x%08x t=<u64> k=<0-2>`).

```rust
pub struct TimestampEvent {
    pub inputs: u32,        // logical levels of the armed pins, other bits 0
    pub ticks: u64,         // 64-bit time in device ticks (Capabilities.tick_hz per second; TypeScript: bigint)
    pub kind: TimeKind,     // the time base `ticks` is on
}

pub enum TimeKind {
    Local,                  // k=0: not synchronised
    Global,                 // k=1: the sync master's time base, servo locked
    Holdover,               // k=2: the sync master's time base, servo in holdover
}
```

`TimeKind::code()` is the wire code (0-2) and `TimeKind::from_code` the
inverse; a code above 2 is `Parse`. The event carries no nanosecond field and
the SDK has no conversion: the caller computes
`ticks * 1_000_000_000 / Capabilities.tick_hz` with arithmetic wide enough for
the product. The SDK does no count extension and no correction (section 7).

### TimestampResult

```rust
pub struct TimestampResult {
    pub events: Vec<TimestampEvent>,
    pub overflow: bool,     // the ring was full and dropped events since the last ts get
}
```

### TsStatus

Parsed from `ts status` (`OK armed=<0|1> pending=<n> overflow=<0|1> maxused=<n>`).

```rust
pub struct TsStatus {
    pub armed: bool,
    pub pending: u32,
    pub overflow: bool,
    pub maxused: u32,       // peak number of events held in the device event buffer
}
```

### Safety types

Parsed from the safety responses of [`protocol-reference.md`](protocol-reference.md)
section 4, "Safety". Fields keep the wire names; flags are booleans.

```rust
pub enum FailsafeCause { None, Wdog, Usb }      // wire: none | wdog | usb

pub struct SafetyState {          // `safety`
    pub wdog_ms: u32,             // 0 = disabled
    pub remaining_ms: u32,        // 0 when disabled or latched
    pub failsafe: bool,           // the latch
    pub cause: FailsafeCause,     // None exactly when `failsafe` is false
    pub usbsafe: bool,
    pub excl: u8,                 // number of exclusive groups, 0..=16
}

pub enum ResetCause { Por, Wdt, Soft, Bor, Other }

pub struct ResetInfo {            // `rstinfo`
    pub cause: ResetCause,
    pub uptime_ms: u64,
    pub boot: u32,                // differs at every restart
}

pub struct Pads { pub out: u32, pub pad: u32 }  // `pads`, logical masks

pub struct SafetyConfig {         // a parsed safety.toml
    pub watchdog_ms: u32,         // 0 = disabled, else 100..=10000
    pub usbsafe: bool,
    pub groups: Vec<u32>,         // one mask per [[exclusive]], file order, <= 16
}
```

Constants: `WDOG_MIN_MS = 100`, `WDOG_MAX_MS = 10000`,
`MAX_EXCLUSIVE_GROUPS = 16`. Parsers are strict like every other parser: a
missing, extra or malformed key is `Parse`, and a `safety` line whose latch and
cause disagree (`failsafe=1 cause=none`, `failsafe=0 cause=wdog`) is `Parse`.
`excl get` is a counted response (`OK count=N`, then N lines `  mask=0x%08x`);
a count above 16 or a line count that differs from `N` is `Parse`.

### EdgeMode

```rust
pub enum EdgeMode {
    Rising,
    Falling,
    Both,
}
```

### Sync Types

Parsed from `sync status` (`OK state=<..> gen=<n> freq_ppm=<..>
residual_tick=<..> holdover_ms=<n> period_tick=<n> seen_tick=<n>
start=<..> [start_reason=<..>]`).

```rust
pub enum SyncServo { Unsynced, Acquiring, Locked, Holdover }   // `state`

pub enum SyncStart {            // `start` (+ `start_reason`)
    Idle, Scheduled, Armed, Started,
    Dropped(StartDropReason),
}

pub enum StartDropReason {      // `start_reason`
    NotLocked, Past, TooFar, PatternRefused, EngineRefused, LockLost, EarlyFire,
}

pub struct SyncStatus {
    pub state: SyncServo,
    pub generation: u8,         // `gen`, wraps at 256
    pub freq_ppm: f64,          // negative when the local clock is fast
    pub residual_tick: i32,
    pub holdover_ms: u32,
    pub period_tick: u32,       // the pulse period this device expects
    pub seen_tick: u32,         // the interval of the last two valid pulses
    pub start: SyncStart,
}
```

## 3. API Surface

### Discovery

```
discover() -> DeviceInfo[]
```

Enumerates all connected Tcapi-DIO devices. A port matches when VID is
`0x2E8A`, PID is `0x1175` and, if the operating system provides a product
string, it starts with `"Tcapi"`. Each matching port is then opened with DTR
asserted and probed with `version`; a device that does not report `proto=2`
is not returned as usable (it appears among the failures). `info` is sent to
populate `DeviceInfo`.
Results are sorted by port path in every SDK: the OS enumeration order is
unspecified, and callers (and the hardware smoke tests) rely on a
deterministic device order when several devices are connected.

**Rust:**
```rust
pub fn discover() -> Result<Vec<DeviceInfo>>

/// Variant that also reports matching ports that failed to open or
/// respond (e.g. held open by another process) or run another protocol
/// version, instead of hiding them.
pub fn discover_detailed() -> Result<Discovery>

pub struct Discovery {
    pub devices: Vec<DeviceInfo>,
    pub failures: Vec<ProbeFailure>, // (port, error) pairs
}
```

**TypeScript:**
```typescript
async function discover(): Promise<DeviceInfo[]>
```

**Python:**
```python
def discover() -> list[DeviceInfo]
```

**C#:**
```csharp
public static class Discovery {
    public static DeviceInfo[] Discover();

    /// Variant that also reports matching ports that failed to open or
    /// respond, mirroring the Rust discover_detailed().
    public static DiscoveryResult DiscoverDetailed();
}

public sealed record DiscoveryResult(
    IReadOnlyList<DeviceInfo> Devices,
    IReadOnlyList<ProbeFailure> Failures
);
```

C# enumeration reads Linux sysfs directly (`System.IO.Ports` exposes no
USB descriptors). On other platforms `Discover()` throws a `Connection`
error instead of silently returning an empty list — connect by explicit
port path (`Connection.Open(path)`) there.

### Connection

```
connect(selector) -> Connection
```

Opens a connection to a specific device. The selector can be a port path,
UID, or device number. Opening asserts DTR and issues `version`; any
`proto` other than 2 fails with `UnsupportedFirmware`
("unsupported protocol").

**Rust:**
```rust
impl Connection {
    pub fn open(port: &str) -> Result<Connection>
    pub fn open_by_uid(uid: &str) -> Result<Connection>
    pub fn open_by_device_number(n: u8) -> Result<Connection>
    /// Connect to the only device; NoDevice / MultipleDevices otherwise.
    pub fn open_sole_device() -> Result<Connection>
}
```

**TypeScript:**
```typescript
class Connection {
    static async open(port: string): Promise<Connection>
    static async openByUid(uid: string): Promise<Connection>
    static async openByDeviceNumber(n: number): Promise<Connection>
}
```

**Python:**
```python
class Connection:
    @staticmethod
    def open(port: str) -> "Connection"
    @staticmethod
    def open_by_uid(uid: str) -> "Connection"
    @staticmethod
    def open_by_device_number(n: int) -> "Connection"
```

**C#:**
```csharp
public class Connection : IDisposable {
    public static Connection Open(string port)
    public static Connection OpenByUid(string uid)
    public static Connection OpenByDeviceNumber(byte n)
}
```

### Transport Contract

Normative for every SDK (R-H1 to R-H4).

- **One command, one response.** A response is exactly one of the two forms
  of the protocol: a single `OK ...` / `ERR <NAME>` line, or a header with
  `count=<N>` followed by exactly N continuation lines. A counted response
  reads exactly N lines. There is no drain-and-discard of "extra" lines.
- **Resynchronisation.** A timeout, an unparseable line, or a short counted
  response puts the connection in a `desync` state. The next operation first
  sends `ping <random u32>` and discards every response line until
  `OK pong=<same value>` arrives (push events are routed to the event path
  meanwhile). If that fails the connection is closed (`Disconnected`). Every
  SDK test suite injects stale lines through its fake device to prove this.
- **DTR.** The connection asserts DTR when it opens; the device sends no
  events without it.
- **Subscription ownership.** The SDK owns `subscribe`. The subscriber count
  of the connection goes 0 to 1: `subscribe on` is sent; 1 to 0:
  `subscribe off`. There is one subscription per connection, fanned out to
  all subscribers. There is no public `subscribe(bool)`, and `raw()` rejects
  `subscribe` locally (`InvalidArgument`).
- **Raw commands.** `raw()` follows the same rules and returns **all** lines
  of the response (section Raw Command).
- **Events.** An unknown event line is logged as an error and discarded; it is
  never delivered to a subscriber and never queued as a response.

### Device Information Commands

```rust
impl Connection {
    pub fn version(&mut self) -> Result<VersionInfo>
    pub fn caps(&mut self) -> Result<Capabilities>
    pub fn info(&mut self) -> Result<DeviceInfo>
    pub fn set_device_number(&mut self, n: u8) -> Result<()>
    pub fn ping(&mut self, value: u32) -> Result<u32>   // returns the echoed value
}
```

`ping` returns the `pong` value and fails with `Parse` when it differs. It is
also the resynchronisation primitive of the transport.

### Digital I/O Commands

```rust
impl Connection {
    pub fn read(&mut self) -> Result<u32>
    pub fn write(&mut self, values: u32, mask: u32) -> Result<()>
    pub fn state(&mut self) -> Result<IoState>
}
```

`write` rejects, before sending, a mask with bits outside `VALID_DIO_MASK`.
A mask covering a non-output pin is refused by the device (`BadParam`);
no output pin configured is `NoResource`.

### Pin Map Commands

```rust
impl Connection {
    pub fn map_get(&mut self) -> Result<MapView>          // DIO masks + fn_count
    pub fn map_save(&mut self) -> Result<()>
    pub fn map_default(&mut self) -> Result<()>

    // The map is applied in three steps: stage -> check -> commit
    pub fn map_stage(&mut self, draft: &str) -> Result<()>
    pub fn map_stage_begin(&mut self, count: u32) -> Result<()>
    pub fn map_stage_row(&mut self, index: u32, count: u32, data: &str) -> Result<()>
    pub fn map_check(&mut self) -> Result<()>
    pub fn map_commit(&mut self, force: bool) -> Result<Vec<MapChange>>
    pub fn map_usage(&mut self) -> Result<Vec<KindUsage>>
    pub fn caps_fn(&mut self) -> Result<Vec<FnCaps>>
    pub fn caps_fn_page(&mut self, from: Option<u32>) -> Result<FnCapsPage>
    pub fn map_fn(&mut self) -> Result<Vec<FnInstance>>
    pub fn map_fn_page(&mut self, from: Option<u32>) -> Result<FnInstancePage>
}
```

There is no single-call map setter (the older `map_set` is removed in all
four SDKs); a map is applied by the explicit sequence `map_stage` ->
`map_check` -> `map_commit`. `map_stage` takes the whole draft (the text of a
v3 map file; items separated by `;` or line breaks, packed into rows of at
most 200 bytes), `map_check` checks it without applying it, and `map_commit`
applies it; `map_commit(true)` is `map commit force` and applies a change to a
running instance. **A commit is a full replacement**: what the draft does not
name is removed, so a draft that states only `[pins]` removes every function
instance the device holds (the pins return to digital input), and a running
instance is refused with `Busy { function }`. `map_commit` fails with `Busy`
while a pattern runs; on success the device returns the pattern engine to idle
and disarms the timestamp recorder.

To replace the map with a digital I/O map alone, build the draft from the
`PinMap`: Rust `PinMap::to_draft()`, Python `PinMap.to_draft()`, TypeScript
`pinMapToDraft(map)`, C# `PinMap.ToDraft()` (validated first, every DIO pin
stated, no function instance). Rust also has the high-level
`Connection::apply_map(&MapDocument, force)` (stage, check, commit of a whole
`map.toml` document, function instances and wirings included) and
`Connection::map_load(path, force)`, which reads the file first.

`caps_fn` follows the `next=` of every `caps fn` page until a page has none
and returns one `FnCaps` per kind. `FnKind` names the ten kinds (`spi`, `i2c`,
`pwm`, `servo`, `clk`, `clk_count`, `shift_in`, `shift_in_per`, `shift_out`,
`uart`); a kind the SDK does not know is `FnKind::Unknown(name)` with its row
kept (the kind-specific ranges are `key=value` pairs in `FnCaps::limits`).

`map_fn` lists the function instances of the map the device runs (`map fn`),
following `next=` the same way. Each `FnInstance` has the instance `id`, its
`kind` (an unknown kind is kept as `FnKind::Unknown`), its `signals` (a
`FnSignalPin { signal, pin }` for each signal, in the order of the map) and
`running`, then the three stored settings `autostart`, `period_ns` and `buf`
(Rust `Option<bool>` / `Option<u32>` / `Option<u32>`, TypeScript optional
`autostart` / `periodNs` / `buf`, Python and C# `None` / `null`). A setting the
row does not carry is unset, which differs from a stored 0 (0 is "unset" on the
device, not its default); the host never fills an absent one in. The rows add up
to the `fn_count` of `map_get`. `map_fn_page(None)`
asks for the first page, which is an empty list for a map without instances;
`map_fn_page(Some(n))` starts at instance `n` and is `BadParam` when `n` is at
or past the last instance. The other SDKs have the same two calls: Python
`map_fn()` / `map_fn_page(start)`, TypeScript `mapFn()` /
`mapFnPage(from)`, C# `MapFn()` / `MapFnPage(from)`.

### Pattern Commands

Patterns are transferred only by appending (`pattern add`); the device has
no command that replaces the whole buffer in one step.

```rust
impl Connection {
    /// One `pattern add` line. Atomic on the device. Returns `total`.
    pub fn pattern_add(&mut self, steps: &[PatternStep]) -> Result<u16>

    /// `pattern_reset`, then `pattern_add` in as many chunks as needed, each
    /// chunk packed to at most 256 bytes per line. Returns the final total.
    pub fn pattern_load(&mut self, steps: &[PatternStep]) -> Result<u16>

    pub fn pattern_run(&mut self, mode: PatternMode, repeat: u16) -> Result<()>
    pub fn pattern_run_once(&mut self) -> Result<()>
    pub fn pattern_run_loop(&mut self, repeat: u16) -> Result<()>
    pub fn pattern_stop(&mut self) -> Result<()>
    pub fn pattern_status(&mut self) -> Result<PatternStatus>
    pub fn pattern_reset(&mut self) -> Result<()>
}
```

Notes:

- `pattern_add` fails with `BadParam` for a step on a non-output pin or
  `hold_ticks == 0`, `Busy` while running, and `TooLong` when the total would
  exceed `Capabilities.pattern_max`. The failing call adds nothing. Steps with
  bits outside `VALID_DIO_MASK` are rejected locally.
- `out_bits` are logical levels, as for `write`; the device applies the map
  output polarity.
- `pattern_run(Once, _)` plays one pass (the repeat is ignored); `Loop`
  requires `repeat` of 1-65535. The command text is `pattern run once` and
  `pattern run loop <repeat>`.
- `pattern_stop` on a non-running engine returns `SdkError::NotRunning`
  (`ERR NOT_RUNNING`). Callers should guard with a state check, or treat
  `NotRunning` as benign. Steps stay loaded after a stop.
- `pattern_reset` aborts any run, clears the buffer and returns to `Idle`.
  USB stays up.
- Completion arrives as a `PatternDone` event; a firmware safety timeout as
  `PatternTimeout`.

### Reset Commands

```rust
impl Connection {
    pub fn system_reset(self) -> Result<()>     // `reset`
    pub fn bootsel_reset(self) -> Result<()>    // `bootsel`
}
```

Both commands trigger a USB re-enumeration (so the Rust SDK consumes
`self`; other languages document that the connection must be reopened). The
Rust and Python methods are `system_reset` / `bootsel_reset`; TypeScript and C#
call them `reset` / `bootsel` (`Reset` / `Bootsel`).
`reset` reboots the device (RAM state returns to defaults, flash state is
kept); `bootsel` reboots into BOOTSEL mass-storage mode for UF2 reflash.

### Timestamp Commands

```rust
impl Connection {
    pub fn ts_arm(&mut self, mask: u32, mode: EdgeMode) -> Result<()>
    pub fn ts_get(&mut self, max_events: u16) -> Result<TimestampResult>
    pub fn ts_status(&mut self) -> Result<TsStatus>
    pub fn ts_disarm(&mut self) -> Result<()>
}
```

`ts_arm` requires a non-zero `mask` inside the input pins. `ts_get` accepts
`max_events` 1-`TS_GET_MAX` (63; anything else is rejected locally), reads the
counted response, and returns the parsed events with the `overflow` flag. It
does not compute nanoseconds: the events carry device ticks and a time kind
(`TimestampEvent`), and `Capabilities.tick_hz` converts them. While
`subscribe on` is in effect (a subscriber is attached) the device answers
`ts_arm`, `ts_get` and `ts_disarm` with `Busy`; `ts_status` keeps working.

### Event Subscription

Events are obtained from `subscribe_events()` (section 5). The first
subscriber turns the device subscription on, the last one turns it off.
Push events (`! TS` blocks and the other eleven kinds) arrive between
command/response pairs; the delivery mechanism is language-specific.

The Rust SDK also has `listen_events()`: it receives what the device announces
without a subscription (completions, the failsafe, UART and burst data, shift
register changes) and sends nothing, so `ts_arm`, `ts_get` and `shift_read`
stay usable. It is meant for a
process that keeps one connection open, such as an MCP server. The other SDKs
do not have it.

### Sync Commands

```rust
impl Connection {
    pub fn sync_arm(&mut self) -> Result<()>
    pub fn sync_master(&mut self, period_tick: Option<u32>) -> Result<()>
    pub fn sync_start(&mut self) -> Result<()>
    pub fn sync_stop(&mut self) -> Result<()>
    pub fn sync_status(&mut self) -> Result<SyncStatus>
    pub fn sync_period(&mut self) -> Result<u32>                 // `sync period`
    pub fn sync_set_period(&mut self, period_tick: u32) -> Result<u32> // `sync period <ticks>`
    pub fn sync_start_at(&mut self, time: u64, mode: PatternMode, repeat: u16) -> Result<()>
    pub fn sync_disarm(&mut self) -> Result<()>
}
```

`sync_status` parses the single line of `sync status`; it is not a counted
response and it is valid in every state. `sync_master(None)` sends `sync master`
(the default period), `sync_master(Some(n))` sends `sync master <n>`.
`sync_start_at` sends `sync start_at <time>` for `Once` (the repeat is not
sent) and `sync start_at <time> loop <repeat>` for `Loop` (a repeat of 0 is
`InvalidArgument`); what becomes of the accepted start is read in
`SyncStatus.start`. Wrong-state calls
fail with `SyncState`; a start time that has passed fails with
`SyncStartPast`. The SDK does no time correction: events carry the device's
time and kind (section 7).

### Safety Commands

```rust
impl Connection {
    pub fn wdog(&mut self, ms: u32) -> Result<()>              // 0 or 100..=10000
    pub fn safety(&mut self) -> Result<SafetyState>
    pub fn failsafe_clear(&mut self) -> Result<()>
    pub fn outputs_reset(&mut self) -> Result<()>
    pub fn excl_set(&mut self, masks: &[u32]) -> Result<()>    // 1..=16 groups
    pub fn excl_clear(&mut self) -> Result<()>
    pub fn excl_get(&mut self) -> Result<Vec<u32>>             // counted response
    pub fn usbsafe(&mut self, on: bool) -> Result<()>
    pub fn rstinfo(&mut self) -> Result<ResetInfo>
    pub fn pads(&mut self) -> Result<Pads>
}
```

Wire forms: `wdog <ms>`, `safety`, `failsafe clear`, `outputs reset`,
`excl set <mask>...` (masks as `0x%x`), `excl clear`, `excl get`,
`usbsafe on|off`, `rstinfo`, `pads`. Semantics are those of
`protocol-reference.md` section 4, "Safety"; the SDK adds only host-side
validation, before anything is sent (`InvalidArgument`):

- `wdog`: `ms` is `0` or in `100..=10000`;
- `excl_set`: 1 to 16 masks, each a subset of `VALID_DIO_MASK` with at least
  2 bits. That every pin is an *output* depends on the device's map and is
  answered by the device (`BadParam`).

`wdog`, `failsafe_clear`, `excl_set`, `excl_clear` and `usbsafe` are CDC only;
the text SDK always speaks CDC, so it never sees `TRANSPORT_NOT_SUPPORTED`.
`outputs_reset` always succeeds on the device (also with the latch set).
A command that would move an output away from `def` while the latch is set is
`Failsafe`; one that would violate a group is `Exclusive { group, mask }`
(section 4, "Error Code Mapping").

#### Applying a `safety.toml` (`apply_safety`)

```rust
impl Connection {
    pub fn apply_safety(&mut self, config: &SafetyConfig) -> Result<SafetyState>
}
```

The rules (config-files.md section 7, DD-16), identical in every SDK:

1. The configuration is validated first (`SafetyConfig.commands()`); a value
   the device would refuse is `InvalidArgument` and **nothing is sent**.
2. The commands go out in this order and nothing else:
   `excl set <masks>` when the file has groups, or `excl clear` **only when it
   has none**; then `usbsafe on|off`; then `wdog <ms>` (`wdog 0` when
   disabled). `excl set` replaces all groups atomically, so `excl clear` is
   **never** sent before an `excl set`.
3. The first error answered by the device **stops** the apply: later commands
   are not sent, no read-back is attempted, and the error keeps its code
   (`BadParam`, `Busy`, `Exclusive`, ...). Accepted commands stay in effect (no
   rollback); the caller can inspect them with `safety()` and `excl_get()`.
4. After the last command the SDK reads `safety` and `excl get` and compares
   them with the file: `wdog_ms`, `usbsafe`, `excl` (the count) and the masks in
   file order. Any difference is `SafetyMismatch` (the message lists every
   difference). The latch (`failsafe`/`cause`) and `remaining_ms` are not part
   of the file and are not compared.
5. On success the `safety` state that was read is returned.

The pins of the groups must already be outputs: apply `map.toml` first.
Reading `safety.toml` is `config.parse_safety` / `config.load_safety`
(section "Config Files (Rust)").

### Heartbeat

```rust
impl Connection {
    pub fn start_heartbeat(&mut self, timeout_ms: u32) -> Result<Heartbeat>
}
pub fn heartbeat_period(timeout_ms: u32) -> Result<Duration>

impl Heartbeat {
    pub fn period(&self) -> Duration
    pub fn is_running(&self) -> bool
    pub fn try_failure(&self) -> Option<SdkError>
    pub fn wait_failure(&self, timeout: Duration) -> Option<SdkError>
    pub fn stop(self)                       // also on drop
}
```

Whoever enables the watchdog (`wdog <ms>`) must keep the device busy; the SDK
provides this helper. `timeout_ms` is the value given to `wdog` (`100..=10000`;
`0` is refused with `InvalidArgument` because a disabled watchdog needs no
heartbeat). Normative rules for every SDK:

- **Period.** `timeout / 4`, at most 1 s (`heartbeat_period`: 100 ms gives
  25 ms, 4000 ms and above give 1 s). The first ping is sent one period after
  the start (the `wdog` answer has just restarted the timer).
- **Command.** `ping <n>` with a counter starting at 0 (every value distinct, the
  answered `pong` must equal it), run from a dedicated thread/task.
- **Serialised.** A heartbeat ping is a normal command exchange: it takes the
  connection for the whole request and response. It is never written between
  another command and its response, nor inside a counted response, and a
  caller's command is never interleaved with it. (Rust: one lock around each
  exchange.) A long command of the caller (for example `map save`) delays the
  ping; choose a timeout above the longest flash operation plus the period.
- **A failure is notified once and not retried.** The first failed ping
  (timeout, `ERR`, wrong `pong`, disconnect) is delivered through
  `try_failure` / `wait_failure` (TypeScript: an `error` event; Python: a
  callback or exception on the next call; C#: an event) and the heartbeat ends.
  It does not send another ping and does not repair the connection; the device
  trips its watchdog, which is the safe outcome.
- **Closing changes nothing.** Dropping or stopping the heartbeat, `close`, and
  dropping the connection send no command and change no output. A heartbeat
  does not keep a dropped connection alive: it ends silently (not a failure).
  Without a heartbeat the device trips `timeout` after the last `OK`; a
  one-shot command-line run that enables the watchdog therefore trips the
  device when it exits.

### Help

```rust
impl Connection {
    /// `help`: the device command list, one entry per line (counted
    /// response), without the two-space wire indent.
    pub fn help(&mut self) -> Result<Vec<String>>
}
```

### Raw Command

```rust
impl Connection {
    pub fn raw(&mut self, command: &str) -> Result<Vec<String>>
}
```

Sends an arbitrary text command and returns **every line** of the response
(for a counted response: the header and all N continuation lines) under the
same rules as every other command. A line longer than 256 bytes is rejected
locally (`InvalidArgument`). `subscribe` is rejected the same way: the SDK owns the subscription. This is the
only way applications send protocol text; REPL front-ends use it.

### Safety API by language

All four SDKs implement the rules of *Safety Commands*, *Heartbeat* and *Error
Handling* above. The spelling follows each language; the behaviour is the same.

| | Rust | Python | TypeScript | C# |
|---|---|---|---|---|
| commands | `wdog` `safety` `failsafe_clear` `outputs_reset` `excl_set/_clear/_get` `usbsafe` `rstinfo` `pads` | same names, `snake_case` | `wdog` `safety` `failsafeClear` `outputsReset` `exclSet/exclClear/exclGet` `usbsafe` `rstinfo` `pads` (async) | `Wdog` `Safety` `FailsafeClear` `OutputsReset` `Excl*` `UsbSafe` `RstInfo` `Pads` |
| apply a file | `Connection::apply_safety(&SafetyConfig)` | `apply_safety(config)` | `applySafety(config)` | `ApplySafety(config)` |
| parse a file | `config::parse_safety` / `load_safety` | `parse_safety` / `load_safety` | `parseSafety(src, file)` / `loadSafety(path)` | `Config.ParseSafety(src, file)` / `LoadSafety(path)` |
| config error | `ConfigError { file, line, message }` | `ConfigError` (`.file`, `.line`, `.message`; `.message` is the bare reason, `str()` is `file:line: reason`) | `ConfigError { file, line, reason }` | `ConfigException` |
| heartbeat | `start_heartbeat(timeout_ms)` | `start_heartbeat(...)`: callback `on_failure`, `try_failure()`, `wait_failure()`, `raise_if_failed()` | `startHeartbeat(timeoutMs)`: an `EventEmitter` | `StartHeartbeat(timeoutMs)`: `IDisposable` |
| failsafe push event | `PushEvent::Failsafe` | `FailsafeEvent` | `failsafe` event | `FailsafeEvent` |
| refusal errors | `Failsafe`, `Exclusive { group, mask }`, `SafetyMismatch` | `FailsafeError`, `ExclusiveError(group, mask)`, `SafetyMismatchError` | `ErrorCode.Failsafe` / `Exclusive` / `SafetyMismatch` | `ErrorCode.Failsafe` / `Exclusive` / `SafetyMismatch`, `ExclusiveException { Group, Mask }` |

The heartbeat period is `timeout / 4`, at most 1 s; a failure is reported once and
never retried; closing the connection stops it without sending anything and never
changes the outputs.

### Config Files (Rust)

```rust
pub mod config {
    pub fn parse_map(src: &str, file: &str) -> Result<MapDocument, ConfigError>
    pub fn parse_pattern(src: &str, file: &str) -> Result<Vec<PatternStep>, ConfigError>
    pub fn parse_safety(src: &str, file: &str) -> Result<SafetyConfig, ConfigError>
    pub fn load_map(path: &Path) -> Result<MapDocument>
    pub fn write_map(doc: &MapDocument) -> Result<String>     // canonical `version = 3` text
    pub fn save_map(path: &Path, doc: &MapDocument) -> Result<()>
    pub fn load_pattern(path: &Path) -> Result<Vec<PatternStep>>
    pub fn load_safety(path: &Path) -> Result<SafetyConfig>

    pub struct ConfigError { pub file: String, pub line: usize, pub message: String }
    // Display: "<file>:<line>: <message>"

    /// An evaluated map.toml v3: the `[pins]` masks, the `[fn.*]` instances and
    /// the `[target.*]` wirings, in file order, values with their TOML type.
    pub struct MapDocument { pub pins: PinMap, pub functions: Vec<MapFn>, pub targets: Vec<MapTarget> }
    impl MapDocument {
        pub fn to_toml(&self) -> Result<String>   // what write_map returns
        pub fn to_draft(&self) -> Result<String>  // the `map stage` text
    }
}

impl Connection {
    /// `map stage` -> `map check` -> `map commit` of a document.
    pub fn apply_map(&mut self, doc: &MapDocument, force: bool) -> Result<Vec<MapChange>>
    /// `config::load_map` + `apply_map`; a `version = 2` file sends nothing.
    pub fn map_load(&mut self, path: &Path, force: bool) -> Result<Vec<MapChange>>
}
```

Implements [`config-files.md`](config-files.md) exactly (`map.toml` schema v3,
`pattern.toml` and `safety.toml` schema v2, no lenient mode; a v2 `map.toml` is
refused, not converted). Every fixture in `docs/fixtures/` (`map-*`, `pattern-*` and `safety-*`)
yields the documented masks, steps, settings, apply commands, message and line
(`sdk/rust/tests/config_fixtures.rs`). `ConfigError` converts
into `SdkError::Parse` with the same text.

### Traffic Hook (Rust)

```rust
pub enum TrafficDirection { Sent, Received, Event }
pub type TrafficHook = Arc<dyn Fn(TrafficDirection, &str) + Send + Sync>;

impl Connection {
    pub fn set_traffic_hook(&mut self, hook: Option<TrafficHook>)
}
```

Installs an observer for every line exchanged with the device: command
lines written (`Sent`, without the trailing CRLF), response/data lines
(`Received`), and push lines (`Event`, including the `! ` prefix). The
GUI uses this to feed its command log. The hook is called synchronously —
`Sent`/`Received` from the calling thread, `Event` from the reader
thread — so it must be fast and must not call back into the connection.
A second call replaces the hook; `None` removes it. Rust-only for now;
other languages expose equivalent logging via their event layers when
needed.

### Connection Lifecycle

```rust
impl Connection {
    pub fn close(self) -> Result<()>
}
```

In languages with resource management (`Drop` in Rust, `IDisposable` in C#,
context managers in Python), the connection automatically closes when the
object is dropped/disposed.

### Function Instance and Bus Commands

The reference API of the instances of the unified pin map
(`docs/30-usb-protocol.md` sections 13, 15 and 16 of the firmware). Every
method sends one command, takes the instance id as `&str` (letters, digits and
`_`, at most 12 characters; refused with `InvalidArgument` before anything is
sent) and returns the typed answer. A request struct has an `Option` field for
every optional key; a key the device does not have cannot be written.

| Area | Methods (answer) |
|---|---|
| PWM | `pwm_set(id, &PwmSet)` (`PwmSetResult`), `pwm_start(&[ids])`, `pwm_stop(&[ids])`, `pwm_state(id)` (`RunState`) |
| Servo | `servo_set(id, ServoTarget)` (`ServoSetResult`), `servo_move(id, ServoTarget, ServoSpeed)`, `servo_release(id)`, `servo_start`, `servo_stop`, `servo_state` |
| Clock output | `clk_set(id, &ClkSet)` (`ClkSetResult`), `clk_start(&[ids], &ClkStart)`, `clk_stop`, `clk_state` |
| Shift register | `shift_cfg(id, &ShiftCfg)` (`ShiftConfig`), `shift_get(id)` (`ShiftValue`), `shift_set(id, bits, &[u8])`, `shift_update(id, bit, level)`, `shift_start(id, &ShiftStart)`, `shift_stop(id)`, `shift_read(id, max)` (`ShiftRead`) |
| SPI | `spi_caps()`, `spi_cfg(id, &SpiCfg)` (`SpiConfig`), `spi_xfer(id, cs, &[u8], rx)` (`XferResult`) |
| I2C | `i2c_caps()`, `i2c_cfg(id, &I2cCfg)` (`I2cConfig`), `i2c_read`, `i2c_write`, `i2c_write_read` (`XferResult`), `i2c_scan(id, unstick)` (`I2cScan`) |
| UART | `uart_caps()`, `uart_cfg(id, &UartCfg)` (`UartConfig`), `uart_send(id, &[u8])` (bytes queued), `uart_rx(id, on)` |
| Transaction | `bus_xfer(id, BusTarget, &[u8], rx, unstick)` (`XferResult`; `BusTarget` is `None`, `Addr(a)` or `Cs(n)`) |
| Sequence | `bus_seq_caps()`, `bus_seq_begin(id)`, `bus_seq_add(id, &[SeqOp])`, `bus_seq_run(id, &[SeqOp])` (`SeqStarted`; at least one operation), `bus_seq_run_staged(id)` (`SeqStarted`; runs the operations collected with `bus_seq_begin` / `bus_seq_add`), `bus_seq_abort(id)`, `bus_seq_result(id, offset, len)` (`SeqStatus`) |
| Burst | `bus_burst_caps()`, `bus_burst_rx(...)`, `bus_burst_tx(...)`, `bus_burst_data(id, &[u8])` (free room), `bus_burst_abort(id)`, `bus_burst_stat(id)` (`BurstStat`) |
| Stream | `xfer_diag()` (`XferDiag`) |

`SeqOp` is the flat list of the wire (`Xfer`, `Wait`, `Set`, `WaitPin`,
`Repeat`, `Loop`, `End`): the nesting is given by `End` markers and checked by
the device. Data is passed as bytes; the SDK writes and reads the hex. A
refused `bus_burst_data` is `Busy { free: Some(n) }`: nothing was taken, send
the same bytes again later.

The golden harness (`sdk/rust/src/golden_api.rs`) replays every exchange of
`protocol/golden/*.txt` through these methods and fails when a request has
neither a typed method nor an `ERR UNKNOWN_CMD` answer; a request the typed API
cannot spell by design is accepted only where the device refused it too.

## 4. Error Handling

### Error Type

All SDKs define a typed error enum/class with a variant for every error name
the device can answer over the text protocol, plus SDK-specific conditions.

**Rust:**
```rust
pub enum SdkError {
    // Device errors (from ERR responses)
    BadParam { function: Option<String> },   // `ERR BAD_PARAM [fn=<id>]`
    BadMap { word: Option<String>, details: Vec<ErrorDetail> },
    Busy { function: Option<String>, free: Option<u32> }, // `ERR BUSY [fn=<id>] [free=<n>]`
    Flash,
    TooLong,
    NotArmed,
    SyncState,
    NoResource { details: Vec<ErrorDetail> },
    NotRunning,
    Failsafe,
    Exclusive { group: u8, mask: u32 },
    SyncStartPast,
    OutOfRange,
    OwnedByFn { owner: String },
    Nak { at: NakAt },
    BusTimeout,                              // `ERR TIMEOUT` of a bus step
    ArbLost,
    BusStuck { lines: StuckLines },
    Internal,
    // Binary / HID transports only; a text device never answers them
    BadCommand,
    TransportNotSupported,
    UnknownDevice(String),  // any other ERR <NAME>, raw name preserved
    SafetyMismatch(String),

    // SDK errors
    Connection(serialport::Error),
    Io(std::io::Error),
    Parse(String),
    InvalidArgument(String),   // rejected by host-side validation, nothing sent
    Timeout,
    NoDevice,
    MultipleDevices,
    Disconnected,
    UnsupportedFirmware(String),
    OldWire(String),           // caps without tick_hz, or map get v=2 (proto=2 still)
}
```

**TypeScript:** `SdkError` carries `code: ErrorCode`; `ErrorCode` is a string
enum whose members are the cross-language names of the table below
(`BadParam = "BAD_PARAM"`, ..., `BusTimeout = "BUS_TIMEOUT"`,
`UnknownDevice = "UNKNOWN_DEVICE"`, `SafetyMismatch = "SAFETY_MISMATCH"`), and
the errors that carry data are subclasses (`ExclusiveError`, `OwnedByFnError`,
`NakError`, `BusStuckError`).

**Python:** `SdkError(Exception)` with `code: str` and `message: str`, and one
subclass per name (`BadParamError`, `BadMapError`, `BusyError`, `FlashError`,
`TooLongError`, `NotArmedError`, `SyncStateError`, `NoResourceError`,
`NotRunningError`, `UnknownCmdError`, `LineTooLongError`, `FailsafeError`,
`ExclusiveError`, `SyncStartPastError`, `OutOfRangeError`, `OwnedByFnError`,
`NakError`, `BusTimeoutError`, `ArbLostError`, `BusStuckError`,
`InternalDeviceError`, `BadCommandError`, `TransportNotSupportedError`,
`UnknownDeviceError`, `ConnectionError_`, `IoError`, `ParseError`,
`InvalidArgumentError`, `TimeoutError_`, `NoDeviceError`,
`MultipleDevicesError`, `DisconnectedError`, `UnsupportedFirmwareError`,
`OldWireError`,
`SafetyMismatchError`).

**C#:** `SdkException` carries `Code` of the enum `ErrorCode`, whose members
are the cross-language names of the table below (`BadParam`, `BadMap`, `Busy`,
..., `BusTimeout`, `Internal`, `UnknownDevice`, `SafetyMismatch`, ...); the
errors that carry data are subclasses (`ExclusiveException`,
`OwnedByFnException`, `NakException`, `BusStuckException`).

### Error Code Mapping

The SDK parses `ERR <name>` responses and maps them 1:1:

| ERR response | Error variant |
|---|---|
| `ERR BAD_PARAM [fn=<id>]` | BadParam |
| `ERR BAD_MAP [<word>]`, `ERR BAD_MAP count=<N>` | BadMap (reason word, or the continuation lines `pin=<n> owner=<..>`) |
| `ERR BUSY [fn=<id>] [free=<n>]` | Busy |
| `ERR FLASH` | Flash |
| `ERR TOO_LONG` | TooLong |
| `ERR NOT_ARMED` | NotArmed |
| `ERR SYNC_STATE` | SyncState |
| `ERR SYNC_START_PAST` | SyncStartPast |
| `ERR NO_RESOURCE`, `ERR NO_RESOURCE count=<N>` | NoResource (with the continuation lines) |
| `ERR NOT_RUNNING` | NotRunning |
| `ERR UNKNOWN_CMD` | UnknownCmd |
| `ERR LINE_TOO_LONG` | LineTooLong |
| `ERR BAD_CMD` | BadCommand |
| `ERR TRANSPORT_NOT_SUPPORTED` | TransportNotSupported |
| `ERR FAILSAFE` | Failsafe |
| `ERR EXCLUSIVE group=<i> mask=0x%08x` | Exclusive { group: u8, mask: u32 } |
| `ERR OUT_OF_RANGE` | OutOfRange |
| `ERR OWNED_BY_FN owner=fn.<id>` | OwnedByFn { owner } |
| `ERR NAK at=<addr\|addr_r\|data<i>>` | Nak { at } |
| `ERR TIMEOUT` | BusTimeout (not the host-side `Timeout`) |
| `ERR ARB_LOST` | ArbLost |
| `ERR BUS_STUCK lines=<sda\|scl\|sda_scl>` | BusStuck { lines } |
| `ERR INTERNAL` | Internal |
| Anything else | UnknownDevice(raw name) |

The first token after `ERR` is the error name; further tokens are data and
**never make the line unparseable**. `Exclusive` reads `group=` (the 0-based
index of the first violating group) and `mask=` (decimal or `0x` hex, any token
order, unknown extra tokens ignored); an `ERR EXCLUSIVE` line without both is a
protocol violation and is reported as `Parse`, not with default values. Data
tokens after a name that defines none are ignored.

The names above are the cross-language vocabulary. **Rust folds two of them**:
`UNKNOWN_CMD` and `BAD_CMD` both become `BadCommand`, and `LINE_TOO_LONG` becomes
`TooLong`. Python, TypeScript and C# keep `UnknownCmd`, `LineTooLong` and
`BadCommand` apart (`UnknownCmdError` / `LineTooLongError` / `BadCommandError` in
Python, `ErrorCode.UnknownCmd` / `LineTooLong` / `BadCommand` in TypeScript and C#).
Callers that must behave the same in every language match on the wire name
(`ERR UNKNOWN_CMD`), not on the variant.

There is no `SYNC_TIMEOUT` error: a slave that sees no sync pulse goes through
`holdover` to `unsynced` without reporting an error (`sync status`).

### SDK-Specific Errors

| Error | Condition |
|---|---|
| Connection | Serial port open/close failure |
| Io | Read/write error on the serial port |
| Parse | Response does not match the expected format (including unknown keys and wrong counted-line counts) |
| InvalidArgument | Host-side validation failed before anything was sent (mask outside `VALID_DIO_MASK`, `PinMap::validate()` violation, `hold_ticks` 0, `ts_get` max outside 1-63, ns not a multiple of 200, line over 256 bytes, ...) |
| Timeout | No response received within the timeout period |
| NoDevice | No Tcapi-DIO device found during discovery |
| MultipleDevices | Multiple devices found but no selector specified |
| Disconnected | Device went away mid-session (unplug, reader thread exit), or resynchronisation failed |
| UnsupportedFirmware | `version` reported a `proto` other than 2 ("unsupported protocol"). Never parsed leniently. Not raised for an older wire, which still says `proto=2` (see `OldWire`) |
| OldWire | The device speaks the wire that came before the dio main wire (HOST-013): its `caps` answer has no `tick_hz`, or its `map get` answer is `v=2`. The connection opens (`proto=2`); the first `caps` / `map get` fails with this error and returns no value. The message names what was seen and asks for a firmware update. Every other deviation (an unknown key, a `map get` version other than 2 or 3) stays a `Parse` error. Code `OLD_WIRE` in the TypeScript and Python SDKs, `ErrorCode.OldWire` in C#; the CLI exits with 1 and `kind` `old_wire` |
| SafetyMismatch | The `safety` / `excl get` read-back after `apply_safety` differs from the applied file (the message lists the differences) |

## 5. Event Model

The device sends twelve kinds of `! ...` push lines, each a typed event:

| Line | Event |
|---|---|
| `! TS <base64>` (block version 1) | `Events(EventBlock)`: input changes with 64-bit tick times |
| `! TS <base64>` (block version 2) | `ShiftSamples(ShiftBlock)`: periodic samples of a `shift_in_per` instance, numbered apart from the input blocks |
| `! PATTERN_DONE` / `! PATTERN_TIMEOUT` | `PatternDone` / `PatternTimeout` |
| `! FAILSAFE cause=<wdog\|usb>` | `Failsafe` (can be missed; `safety` is the source of truth) |
| `! SEQ_DONE`, `! BURST_DONE` | `SeqDone`, `BurstDone` |
| `! BD <base64>` | `BurstData(BurstBlock)`: one data block of a receive burst |
| `! UART_RX`, `! UART_TX_DONE` | `UartRx`, `UartTxDone` |
| `! SHIFT_CHANGE` | `ShiftChange` |
| `! CLK_DONE`, `! SERVO_DONE` | `ClkDone`, `ServoDone` |

A gap in the block numbers, a `! TS` line that does not decode and a malformed
`! FAILSAFE`, `! BD`, `! BURST_DONE`, `! SEQ_DONE`, `! SHIFT_CHANGE` or
`! UART_RX` arrive as `Loss`. Any other unknown line is logged and dropped.

`Loss` names the numbering it was found in. The input event blocks and the
shift sample blocks count their `seq` apart, so `StreamLoss::SeqGap` carries
`stream: BlockStream` (`Inputs` or `Shift`), and `StreamLoss::Corrupt` carries
`stream: Option<BlockStream>` (the numbering of a damaged `! TS` block when its
head can still be read, `None` for any other damaged line). The wire name of
`BlockStream` is `inputs` / `shift`.

A receive burst is judged by the host, not by the transport. The SDK decodes
each `! BD` block (`BurstBlock`) and the `! BURST_DONE` notice, and gives the
caller a `BurstReceiver` (the reference of the firmware's `vbus::burst::Receiver`):
make one when a `bus burst rx` starts, `accept(&block)` every `BurstData` (it
returns that block's data, or the `BurstLoss`), `malformed()` for a `! BD` line
that did not decode, and `finish(&done)` with the `BurstDone` (the byte and block
counts, the last block, `lost`, `state=done`). A loss stays: no block after it is
data. `BurstLoss::name()` gives the words of the golden transcripts (`seq_gap`,
`offset_gap`, `after_end`, `incomplete`, `lost`, `not_done`, `malformed`). The
other SDKs write the same class with the same words.

### Rust

```rust
impl Connection {
    /// Attach a push event subscriber on the existing reader thread.
    /// Returns an `EventReceiver` that derefs to `std::sync::mpsc::Receiver`
    /// (`recv`, `recv_timeout`, `try_recv`, `iter`) and yields events as they
    /// arrive (including while commands are in flight). The first
    /// subscriber sends `subscribe on`; once the last receiver is dropped,
    /// `subscribe off` is sent before the next operation. Each subscriber
    /// has a bounded queue (`EVENT_QUEUE_CAPACITY`); a subscriber that
    /// does not keep up gets `Loss(StreamLoss::Overflow)` and no event is
    /// dropped silently. No async runtime dependency.
    pub fn subscribe_events(&mut self) -> Result<EventReceiver>

    /// Send `subscribe off` now if no receiver is left, instead of before the
    /// next operation. Nothing is sent while a receiver is held.
    pub fn unsubscribe_events(&mut self) -> Result<()>

    /// Attach a listener: the same queue, but nothing is sent to the device
    /// and the listener does not keep the device subscription on. It also
    /// receives the `! TS` blocks while somebody else is subscribed.
    pub fn listen_events(&mut self) -> Result<EventReceiver>

    /// Connect over a pair of blocking byte streams (for example the pipes of
    /// a child process).
    pub fn from_io(
        reader: impl Read + Send + 'static,
        writer: impl Write + Send + 'static,
    ) -> Result<Self>
}

// When the device goes away, every receiver yields what is still queued and
// then reports `RecvTimeoutError::Disconnected`.

pub enum PushEvent {
    Events(EventBlock),
    Loss(StreamLoss),
    PatternDone { loops: u16 },
    /// Pattern aborted by the firmware wall-clock safety budget. The output
    /// latch keeps the last step; recover with `write` or `pattern_reset`.
    PatternTimeout { loops: u16 },
    /// The failsafe latch was set (`cause` is `Wdog` or `Usb`, never `None`).
    Failsafe { cause: FailsafeCause },
    ShiftSamples(ShiftBlock),
    ShiftChange(ShiftChange),
    ClkDone { function: String },
    ServoDone { function: String },
    SeqDone(SeqDone),
    UartRx(UartRx),
    UartTxDone { function: String },
    BurstData(BurstBlock),
    BurstDone(BurstDone),
    Unknown { raw: String },
}
```

### TypeScript

```typescript
interface ConnectionEvents {
    events: [EventBlock];               // `! TS` block of input changes
    loss: [StreamLoss];
    "pattern-done": [{ loops: number }];
    "pattern-timeout": [{ loops: number }];
    failsafe: [{ cause: "wdog" | "usb" }];
    "shift-samples": [ShiftBlock];      // `! TS` block of shift samples
    "shift-change": [ShiftChange];
    "clk-done": [{ function: string }];
    "servo-done": [{ function: string }];
    "seq-done": [SeqDone];
    "uart-rx": [UartRx];
    "uart-tx-done": [{ function: string }];
    "burst-data": [BurstBlock];
    "burst-done": [BurstDone];
    error: [SdkError];                  // a failed subscription change
}

class Connection {
    on<K extends keyof ConnectionEvents>(event: K, listener: (...args: ConnectionEvents[K]) => void): this
    off<K extends keyof ConnectionEvents>(event: K, listener: (...args: ConnectionEvents[K]) => void): this
    // One callback for every event, typed as a `PushEvent` union (`type: "events" | "loss" | ...`).
    subscribeEvents(listener: (event: PushEvent) => void): Promise<Unsubscribe>
}

// Usage:
connection.on("events", (block) => {
    for (const e of block.events) console.log(`Input: 0x${e.inputs.toString(16)} at tick ${e.ticks}`);
});
```

The device subscription follows the number of subscribers (listeners of
`"events"` plus `subscribeEvents()` callers): 0 to 1 sends `subscribe on`, 1 to
0 sends `subscribe off`.

### Python

```python
class Connection:
    def subscribe_events(self) -> EventSubscription:
        """Attach a subscriber. The first one sends `subscribe on`."""
        ...

class EventSubscription:
    def get(self, timeout: float | None = None) -> PushEvent: ...  # queue.Empty on timeout
    def get_nowait(self) -> PushEvent: ...
    def close(self) -> None: ...   # the last one to close sends `subscribe off`
    # context manager: `with conn.subscribe_events() as events: ...`

PushEvent = (
    EventBlock | SeqGapLoss | CorruptLoss | OverflowLoss
    | PatternDoneEvent | PatternTimeoutEvent | FailsafeEvent
    | ShiftBlock | ShiftChange | ClkDoneEvent | ServoDoneEvent
    | SeqDone | UartRx | UartTxDoneEvent | BurstBlock | BurstDone
)
```

### C#

```csharp
public class Connection : IDisposable {
    public IObservable<PushEvent> Events { get; }
}

public abstract record PushEvent;
// EventBlock, ShiftBlock, ShiftChange, SeqDone, UartRx, UartTxDoneEvent,
// ClkDoneEvent, ServoDoneEvent, BurstBlock, BurstDone, PatternDoneEvent,
// PatternTimeoutEvent, FailsafeEvent, and the losses
// (SeqGapLoss, CorruptLoss, OverflowLoss : StreamLoss) are PushEvent records.

// Usage:
connection.Events
    .OfType<EventBlock>()
    .Subscribe(b => { foreach (var e in b.Events) Console.WriteLine($"Input: 0x{e.Inputs:X} at tick {e.Ticks}"); });
```

An unrecognised event line is logged as an error and dropped in every
language; it is neither delivered to subscribers nor treated as a response.

## 6. JSON Serialization

All types must serialize to identical JSON across all languages. This
ensures that:

- CLI `--json` output is consistent regardless of which SDK is used
- Cross-language test suites can share expected output files
- GUI frontend receives the same data structure from the Tauri backend

### Serialization Rules

1. **Property names**: Always `snake_case` in JSON (matching Rust's serde
   defaults). TypeScript/C# SDKs transform to/from `camelCase` at the
   API boundary but serialize as `snake_case`.

2. **Nullable values**: Use JSON `null` (not absent keys).
   `device_number: null` when unassigned (firmware value 255).

3. **Enums**: Serialize as lowercase strings.
   `"state": "running"`, `"mode": "rising"`

4. **Hex values**: Serialize as decimal integers in JSON.
   `"inputs": 5` (not `"inputs": "0x05"`).

5. **Boolean flags**: Standard JSON booleans.
   `"overflow": false`

### Example JSON Output

A `ts get` result (the two events are the golden transcript of two rising
edges recorded before any sync; the nanosecond value is not part of the type):

```json
{
    "events": [
        { "inputs": 1, "ticks": 150000, "kind": "local" },
        { "inputs": 1, "ticks": 225000, "kind": "local" }
    ],
    "overflow": false
}
```

The corresponding wire response:

```
> ts get 10
< OK count=2 overflow=0
<   in=0x00000001 t=150000 k=0
<   in=0x00000001 t=225000 k=0
```

With `tick_hz = 150000000`, the first event is at `150000 * 1e9 / 150000000 =
1000000` ns (1 ms).

A `map get` result (`MapView`: the digital I/O masks and the instance count):

```json
{
    "pins": {
        "flags": 0,
        "direction": 15,
        "pull_up": 240,
        "pull_down": 209714944,
        "out_default": 5,
        "out_polarity": 8,
        "in_polarity": 256,
        "edge": 209715184
    },
    "fn_count": 0
}
```

for the wire response:

```
> map get
< OK v=3 fn_count=0 flags=0x00 dir=0x0000000f pu=0x000000f0 pd=0x0c7fff00 def=0x00000005 opol=0x00000008 ipol=0x00000100 edge=0x0c7ffff0
```

## 7. Time and Event Blocks

The device does the time work, so the SDK has none to add. There is no
count/phase pair to join, no 32-bit wrap to extend and no straddle to repair:
every timestamp is one 64-bit tick count with its time kind
(`TimestampEvent`, `InputEvent`), and while synchronised the device has already
converted it to the master's time base (`TimeKind::Global`). Times of several
devices compare directly. Converting to nanoseconds is the caller's one step,
with `Capabilities.tick_hz` as the parameter (`protocol-reference.md`
section 8).

What the SDK does with the event stream (`stream` module, normative for every
language, with the golden transcripts as test vectors):

```rust
/// Decode one `! TS <base64>` payload: an input block (version 1) or a shift
/// sample block (version 2).
pub fn decode_ts_payload(base64: &str) -> Result<TsBlock>
pub fn decode_block(bytes: &[u8]) -> Result<Option<EventBlock>>
pub fn decode_shift_block(bytes: &[u8]) -> Result<ShiftBlock>

/// Detects missing blocks from the block numbers (`seq`).
pub struct StreamMonitor;
impl StreamMonitor {
    pub fn new() -> Self
    pub fn observe(&mut self, block: &EventBlock) -> Option<StreamLoss>
    pub fn observe_shift(&mut self, block: &ShiftBlock) -> Option<StreamLoss>
    pub fn observe_corrupt(&mut self, base64: &str, reason: &str) -> StreamLoss
}
```

A block is rebuilt from its reference time (`time0`, `time_kind0`, `pins0`)
and the per-event differences; the `lost` count and the `STALL` flag of a block
are the device's own report (`EventBlock::lost`, `EventBlock::stall`), and a gap
in `seq`, an undecodable line or a full subscriber queue are the host's
(`StreamLoss::SeqGap`, `Corrupt`, `Overflow`). Losses are reported in order
ahead of the block that revealed them and never repaired.

## 8. Conformance

The SDK test suites check the implementation against the golden transcripts in
`protocol/golden/` (the same files the firmware and the simulator replay):

- every fake device used in a test generates its responses from the golden
  files, or has a conformance test that does;
- a hand-written response line is allowed only in a test marked as negative
  (malformed-input) coverage;
- `scripts/sync-protocol-golden.sh --check` (parent workspace) must show no
  difference between the distributed copies.
