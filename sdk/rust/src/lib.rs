//! Rust SDK for Tcapi-DIO — RP2350-based high-speed digital I/O unit.
//!
//! Talks the USB CDC **text command mode** (`{cmd}\r\n` → `OK ...` /
//! `ERR ...`, push lines `! ...`). Speaks protocol v2 only (`proto=2`); there is no
//! compatibility with older firmware.
//!
//! Besides digital I/O, patterns, timestamps and sync, the connection drives
//! the function instances of the unified pin map: the map draft sequence
//! ([`Connection::map_stage`], [`Connection::map_check`],
//! [`Connection::map_commit`]), the per-kind capabilities
//! ([`Connection::caps_fn`]), PWM, servo, clock output and shift registers
//! ([`instance`]), and the virtual SPI, I2C and UART buses with transactions,
//! on-board sequences and bulk transfers ([`bus`]). Every `! ...` push the
//! device sends is a typed [`PushEvent`].
//!
//! # Quick start
//!
//! ```no_run
//! use tcapi_sdk::{discover, Connection};
//!
//! let devices = discover()?;
//! let mut conn = Connection::open(&devices[0].port)?;
//! let caps = conn.caps()?;
//! conn.write(0x05, 0x0F)?;
//! let inputs = conn.read()?;
//! # Ok::<(), tcapi_sdk::SdkError>(())
//! ```

/// Compiles the example of the crate README.
#[cfg(doctest)]
#[doc = include_str!("../README.md")]
struct ReadmeDoctest;

pub mod bus;
pub mod config;
pub mod connection;
pub mod discovery;
pub mod error;
pub mod heartbeat;
pub mod instance;
pub mod protocol;
pub mod stream;
pub mod transport;
pub mod types;

#[cfg(test)]
mod golden_api;
#[cfg(test)]
mod testutil;

pub use bus::{
    AbortCause, BurstBlock, BurstCaps, BurstDir, BurstDone, BurstLoss, BurstReceiver,
    BurstRxStarted, BurstStat, BurstTxStarted, BusFault, BusTarget, CsPolarity, I2cCaps, I2cCfg,
    I2cConfig, I2cScan, JobState, SeqCaps, SeqDelay, SeqDone, SeqOp, SeqResult, SeqStarted,
    SeqStatus, SeqUntil, SpiBitOrder, SpiCaps, SpiCfg, SpiConfig, UartCaps, UartCfg, UartConfig,
    UartRx, XferResult,
};
pub use connection::Connection;
pub use discovery::{discover, discover_detailed, enumerate_ports, Discovery, ProbeFailure};
pub use error::{ErrorDetail, NakAt, Result, SdkError, StuckLines};
pub use heartbeat::{heartbeat_period, Heartbeat};
pub use instance::{
    map_stage_lines, ActiveLevel, ClkMode, ClkSet, ClkSetResult, ClkStart, ClockIdle, FnCaps,
    FnCapsPage, FnChange, FnInstance, FnInstancePage, FnKind, FnSafety, FnSignalPin, FnTime,
    KindUsage, LatchMode, MapChange, PwmLevel, PwmSet, PwmSetResult, RunState, SampleEdge,
    ServoSetResult, ServoSpeed, ServoTarget, ShiftBitOrder, ShiftBlock, ShiftBlockSample, ShiftCfg,
    ShiftChange, ShiftConfig, ShiftRead, ShiftSample, ShiftStart, ShiftValue,
};
pub use protocol::TS_GET_MAX;
pub use stream::XferDiag;
pub use transport::{EventReceiver, TrafficDirection, TrafficHook, EVENT_QUEUE_CAPACITY};
pub use types::{
    ch_to_gp, check_dio_mask, gp_to_ch, hold_ticks_from_ns, pin_label, BlockStream, Capabilities,
    DeviceInfo, EdgeMode, EventBlock, FailsafeCause, Feature, InputEvent, IoState, MapView, Pads,
    PatternMode, PatternState, PatternStatus, PatternStep, PinMap, PushEvent, ResetCause,
    ResetInfo, SafetyConfig, SafetyState, StartDropReason, StreamLoss, SyncServo, SyncStart,
    SyncStatus, TimeKind, TimestampEvent, TimestampResult, TsStatus, VersionInfo, DIO_CHANNELS,
    FEAT_EXCL, FEAT_OUTRESET, FEAT_PADS, FEAT_RESET, FEAT_RSTINFO, FEAT_START_AT, FEAT_SYNC,
    FEAT_USBSAFE, FEAT_WDOG, MAX_EXCLUSIVE_GROUPS, PATTERN_TICK_NS, PROTO_VERSION, VALID_DIO_MASK,
    WDOG_MAX_MS, WDOG_MIN_MS,
};
