//! The virtual bus peripherals (docs/30-usb-protocol.md section 13): SPI, I2C
//! and UART instances, the one-shot transaction `bus xfer`, the on-board
//! sequence `bus seq` and the bulk transfer `bus burst`, with the events they
//! push (`! SEQ_DONE`, `! UART_RX`, `! UART_TX_DONE`, `! BD`, `! BURST_DONE`).
//!
//! Like [`crate::instance`], the command builders and response parsers are
//! pure functions and the [`Connection`] methods at the end only send what
//! they build. Data is passed as bytes: the SDK writes and reads the hex the
//! wire uses.

use serde::{Deserialize, Serialize};

use crate::connection::Connection;
use crate::error::{NakAt, Result, SdkError, StuckLines};
use crate::instance::{check_fn_id, parse_fn_only_event};
use crate::protocol::Fields;
use crate::stream::base64_decode;
use crate::types::TimeKind;

fn invalid(msg: impl Into<String>) -> SdkError {
    SdkError::InvalidArgument(msg.into())
}

/// ` <key>=<hex>` for a payload; nothing for an empty one (the device reads
/// an absent key as no data).
fn hex_arg(key: &str, bytes: &[u8]) -> String {
    if bytes.is_empty() {
        String::new()
    } else {
        format!(" {key}={}", hex::encode(bytes))
    }
}

/// The destination of a transfer: the 7-bit address of an I2C target, the
/// chip select of an SPI target, or none (an SPI transfer without a CS).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum BusTarget {
    /// No destination key.
    None,
    /// `addr=<a>`: I2C. The device accepts 0x08 to 0x77.
    Addr(u16),
    /// `cs=<n>`: SPI. The device accepts the chip selects of the map.
    Cs(u8),
}

impl BusTarget {
    fn arg(self) -> String {
        match self {
            Self::None => String::new(),
            Self::Addr(a) => format!(" addr={a:#04x}"),
            Self::Cs(n) => format!(" cs={n}"),
        }
    }
}

/// The answer of a transaction: `i2c read|write|write_read`, `spi xfer` and
/// `bus xfer` (the form follows the kind of the instance).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct XferResult {
    /// Bytes written (I2C); `None` for SPI, which does not report it.
    pub wrote: Option<u32>,
    /// Bytes read.
    pub len: u32,
    /// The bytes read; empty when `len` is 0.
    pub data: Vec<u8>,
    /// An I2C bus held low by a target was freed with clocks first
    /// (`unstuck=1`, after `unstick=1`).
    pub unstuck: bool,
}

/// Parse the answer of a transaction.
pub fn parse_xfer_result(data: &str) -> Result<XferResult> {
    let f = Fields::parse_with_optional("transfer", data, &["len"], &["wrote", "data", "unstuck"])?;
    let len: u32 = f.dec("len")?;
    let bytes = if f.opt("data").is_some() {
        f.hex_bytes("data")?
    } else {
        Vec::new()
    };
    if bytes.len() as u64 != u64::from(len) {
        return Err(SdkError::Parse(format!(
            "transfer announced len={len} but carried {} bytes: {data}",
            bytes.len()
        )));
    }
    let unstuck = match f.opt("unstuck") {
        None => false,
        Some("1") => true,
        Some(_) => return Err(f.invalid("unstuck")),
    };
    Ok(XferResult {
        wrote: f
            .opt("wrote")
            .map(|v| f.dec_of::<u32>("wrote", v))
            .transpose()?,
        len,
        data: bytes,
        unstuck,
    })
}

// ------------------------------------------------------------------ SPI

/// Limits of the SPI controller (`spi caps`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpiCaps {
    pub freq_hz_min: u32,
    pub freq_hz_max: u32,
    pub mode_max: u8,
    pub bits_min: u8,
    pub bits_max: u8,
    pub cs_max: u8,
    pub cs_delay_max_ns: u32,
    pub xfer_max: u32,
    pub sample_max: u8,
}

/// Parse the `spi caps` answer.
pub fn parse_spi_caps(data: &str) -> Result<SpiCaps> {
    let f = Fields::parse(
        "spi caps",
        data,
        &[
            "freq_hz_min",
            "freq_hz_max",
            "mode_max",
            "bits_min",
            "bits_max",
            "cs_max",
            "cs_delay_max_ns",
            "xfer_max",
            "sample_max",
        ],
    )?;
    Ok(SpiCaps {
        freq_hz_min: f.dec("freq_hz_min")?,
        freq_hz_max: f.dec("freq_hz_max")?,
        mode_max: f.dec("mode_max")?,
        bits_min: f.dec("bits_min")?,
        bits_max: f.dec("bits_max")?,
        cs_max: f.dec("cs_max")?,
        cs_delay_max_ns: f.dec("cs_delay_max_ns")?,
        xfer_max: f.dec("xfer_max")?,
        sample_max: f.dec("sample_max")?,
    })
}

/// The order SPI words are shifted (`order=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpiBitOrder {
    Msb,
    Lsb,
}

/// The level of an active chip select (`cs_pol=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CsPolarity {
    Low,
    High,
}

/// The keys of `spi cfg <id> [key=value]...`. `spi cfg` replaces the whole
/// configuration: a key left out takes its default (mode 0, 1 MHz, 8 bit
/// words, MSB first, CS active low, no extra CS time, sample 1).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpiCfg {
    /// SPI mode 0 to 3.
    pub mode: Option<u8>,
    /// SCK in Hz (1 kHz to 18.75 MHz; the device rounds down to
    /// `150 MHz / (4 n)`).
    pub hz: Option<u32>,
    /// Word length 1 to 32.
    pub bits: Option<u8>,
    pub order: Option<SpiBitOrder>,
    pub cs_pol: Option<CsPolarity>,
    /// Minimum time from CS to the first SCK edge, in nanoseconds.
    pub cs_setup_ns: Option<u32>,
    /// Minimum time from the last SCK edge to CS release, in nanoseconds.
    pub cs_hold_ns: Option<u32>,
    /// Receive sample position in PIO cycles, 0 or 1.
    pub sample: Option<u8>,
}

/// The values `spi cfg` keeps.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpiConfig {
    /// The SCK frequency the divider really gives.
    pub hz: u32,
    pub half_period_ns: u32,
    pub cs_setup_ns: u32,
    pub cs_hold_ns: u32,
}

pub(crate) fn spi_cfg_command(id: &str, cfg: &SpiCfg) -> Result<String> {
    let mut cmd = format!("spi cfg {}", check_fn_id(id)?);
    if let Some(v) = cfg.mode {
        cmd.push_str(&format!(" mode={v}"));
    }
    if let Some(v) = cfg.hz {
        cmd.push_str(&format!(" hz={v}"));
    }
    if let Some(v) = cfg.bits {
        cmd.push_str(&format!(" bits={v}"));
    }
    if let Some(v) = cfg.order {
        cmd.push_str(match v {
            SpiBitOrder::Msb => " order=msb",
            SpiBitOrder::Lsb => " order=lsb",
        });
    }
    if let Some(v) = cfg.cs_pol {
        cmd.push_str(match v {
            CsPolarity::Low => " cs_pol=low",
            CsPolarity::High => " cs_pol=high",
        });
    }
    if let Some(v) = cfg.cs_setup_ns {
        cmd.push_str(&format!(" cs_setup_ns={v}"));
    }
    if let Some(v) = cfg.cs_hold_ns {
        cmd.push_str(&format!(" cs_hold_ns={v}"));
    }
    if let Some(v) = cfg.sample {
        cmd.push_str(&format!(" sample={v}"));
    }
    Ok(cmd)
}

/// Parse the `spi cfg` answer.
pub fn parse_spi_config(data: &str) -> Result<SpiConfig> {
    let f = Fields::parse(
        "spi cfg",
        data,
        &["hz", "half_period_ns", "cs_setup_ns", "cs_hold_ns"],
    )?;
    Ok(SpiConfig {
        hz: f.dec("hz")?,
        half_period_ns: f.dec("half_period_ns")?,
        cs_setup_ns: f.dec("cs_setup_ns")?,
        cs_hold_ns: f.dec("cs_hold_ns")?,
    })
}

pub(crate) fn spi_xfer_command(
    id: &str,
    cs: Option<u8>,
    tx: &[u8],
    rx: Option<u32>,
) -> Result<String> {
    let mut cmd = format!("spi xfer {}", check_fn_id(id)?);
    if let Some(cs) = cs {
        cmd.push_str(&format!(" cs={cs}"));
    }
    cmd.push_str(&hex_arg("tx", tx));
    if let Some(rx) = rx {
        cmd.push_str(&format!(" rx={rx}"));
    }
    Ok(cmd)
}

// ------------------------------------------------------------------ I2C

/// Limits of the I2C controller (`i2c caps`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct I2cCaps {
    pub freq_hz_min: u32,
    pub freq_hz_max: u32,
    pub addr_min: u8,
    pub addr_max: u8,
    pub write_max: u32,
    pub read_max: u32,
    pub stretch_ms_min: u32,
    pub stretch_ms_max: u32,
    pub stretch_ms_default: u32,
    /// Clock pulses `unstick=1` sends at most.
    pub unstick_clocks: u32,
    /// The internal pull-ups can be switched (`pullup=1`).
    pub pullup: bool,
}

/// Parse the `i2c caps` answer.
pub fn parse_i2c_caps(data: &str) -> Result<I2cCaps> {
    let f = Fields::parse(
        "i2c caps",
        data,
        &[
            "freq_hz_min",
            "freq_hz_max",
            "addr_min",
            "addr_max",
            "write_max",
            "read_max",
            "stretch_ms_min",
            "stretch_ms_max",
            "stretch_ms_default",
            "unstick_clocks",
            "pullup",
        ],
    )?;
    Ok(I2cCaps {
        freq_hz_min: f.dec("freq_hz_min")?,
        freq_hz_max: f.dec("freq_hz_max")?,
        addr_min: f.dec("addr_min")?,
        addr_max: f.dec("addr_max")?,
        write_max: f.dec("write_max")?,
        read_max: f.dec("read_max")?,
        stretch_ms_min: f.dec("stretch_ms_min")?,
        stretch_ms_max: f.dec("stretch_ms_max")?,
        stretch_ms_default: f.dec("stretch_ms_default")?,
        unstick_clocks: f.dec("unstick_clocks")?,
        pullup: f.flag("pullup")?,
    })
}

/// The keys of `i2c cfg <id> [key=value]...`; like SPI the command replaces
/// the whole configuration.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct I2cCfg {
    /// SCL in Hz (10 kHz to 1 MHz; the device rounds down).
    pub hz: Option<u32>,
    /// Internal pull-ups on both pins (`pullup=on|off`).
    pub pullup: Option<bool>,
    /// Longest clock stretch of one step in milliseconds (1 to 100).
    pub stretch_ms: Option<u32>,
}

/// The values `i2c cfg` keeps.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct I2cConfig {
    /// The SCL frequency the divider really gives.
    pub hz: u32,
    pub scl_low_ns: u32,
    pub scl_high_ns: u32,
    pub setup_ns: u32,
    pub hold_ns: u32,
    pub pullup: bool,
    pub stretch_ms: u32,
}

pub(crate) fn i2c_cfg_command(id: &str, cfg: &I2cCfg) -> Result<String> {
    let mut cmd = format!("i2c cfg {}", check_fn_id(id)?);
    if let Some(v) = cfg.hz {
        cmd.push_str(&format!(" hz={v}"));
    }
    if let Some(v) = cfg.pullup {
        cmd.push_str(if v { " pullup=on" } else { " pullup=off" });
    }
    if let Some(v) = cfg.stretch_ms {
        cmd.push_str(&format!(" stretch_ms={v}"));
    }
    Ok(cmd)
}

/// Parse the `i2c cfg` answer.
pub fn parse_i2c_config(data: &str) -> Result<I2cConfig> {
    let f = Fields::parse(
        "i2c cfg",
        data,
        &[
            "hz",
            "scl_low_ns",
            "scl_high_ns",
            "setup_ns",
            "hold_ns",
            "pullup",
            "stretch_ms",
        ],
    )?;
    let pullup = match f.raw("pullup")? {
        "on" => true,
        "off" => false,
        _ => return Err(f.invalid("pullup")),
    };
    Ok(I2cConfig {
        hz: f.dec("hz")?,
        scl_low_ns: f.dec("scl_low_ns")?,
        scl_high_ns: f.dec("scl_high_ns")?,
        setup_ns: f.dec("setup_ns")?,
        hold_ns: f.dec("hold_ns")?,
        pullup,
        stretch_ms: f.dec("stretch_ms")?,
    })
}

fn unstick_arg(unstick: bool) -> &'static str {
    if unstick {
        " unstick=1"
    } else {
        ""
    }
}

pub(crate) fn i2c_command(
    verb: &str,
    id: &str,
    addr: u16,
    tx: &[u8],
    rx: Option<u32>,
    unstick: bool,
) -> Result<String> {
    let mut cmd = format!(
        "i2c {verb} {}{}",
        check_fn_id(id)?,
        BusTarget::Addr(addr).arg()
    );
    cmd.push_str(&hex_arg("tx", tx));
    if let Some(rx) = rx {
        cmd.push_str(&format!(" rx={rx}"));
    }
    cmd.push_str(unstick_arg(unstick));
    Ok(cmd)
}

/// The answer of `i2c scan`: the addresses that acknowledged.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct I2cScan {
    /// 7-bit addresses, ascending.
    pub addrs: Vec<u8>,
}

/// Parse the `i2c scan` answer: `count=<n> [addrs=<hex>,<hex>...]`.
pub fn parse_i2c_scan(data: &str) -> Result<I2cScan> {
    let f = Fields::parse_with_optional("i2c scan", data, &["count"], &["addrs"])?;
    let count: usize = f.dec("count")?;
    let addrs = match f.opt("addrs") {
        None => Vec::new(),
        Some(list) => list
            .split(',')
            .map(|a| {
                if a.len() == 2 {
                    u8::from_str_radix(a, 16).map_err(|_| f.invalid("addrs"))
                } else {
                    Err(f.invalid("addrs"))
                }
            })
            .collect::<Result<Vec<_>>>()?,
    };
    if addrs.len() != count {
        return Err(SdkError::Parse(format!(
            "i2c scan announced count={count} but listed {} addresses: {data}",
            addrs.len()
        )));
    }
    Ok(I2cScan { addrs })
}

// ----------------------------------------------------------------- UART

/// Limits of the UART controller (`uart caps`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UartCaps {
    pub baud_min: u32,
    pub baud_max: u32,
    pub baud_default: u32,
    /// The one frame format (`8n1`).
    pub format: String,
    /// Most bytes one `uart send` queues.
    pub send_max: u32,
    /// Most bytes one `! UART_RX` line carries.
    pub rx_event_max: u32,
    /// Bytes the receive ring keeps between two polls.
    pub rx_ring: u32,
}

/// Parse the `uart caps` answer.
pub fn parse_uart_caps(data: &str) -> Result<UartCaps> {
    let f = Fields::parse(
        "uart caps",
        data,
        &[
            "baud_min",
            "baud_max",
            "baud_default",
            "format",
            "send_max",
            "rx_event_max",
            "rx_ring",
        ],
    )?;
    Ok(UartCaps {
        baud_min: f.dec("baud_min")?,
        baud_max: f.dec("baud_max")?,
        baud_default: f.dec("baud_default")?,
        format: f.raw("format")?.to_string(),
        send_max: f.dec("send_max")?,
        rx_event_max: f.dec("rx_event_max")?,
        rx_ring: f.dec("rx_ring")?,
    })
}

/// The keys of `uart cfg <id> [baud=<n>] [format=<f>]`; like SPI the command
/// replaces the whole configuration (115200, 8N1 for a key left out).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UartCfg {
    /// Baud rate, 300 to 1,000,000.
    pub baud: Option<u32>,
    /// The frame format. Only `8n1` is supported; another well-formed format
    /// is answered `ERR OUT_OF_RANGE`, a malformed one `ERR BAD_PARAM`.
    pub format: Option<String>,
}

/// The values `uart cfg` keeps.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UartConfig {
    /// The baud rate the divider really gives.
    pub baud: u32,
    /// Difference to the requested rate in parts per million; negative is
    /// slow.
    pub error_ppm: i32,
    pub format: String,
    /// The instance has a TX pin.
    pub tx: bool,
    /// The instance has an RX pin.
    pub rx: bool,
}

pub(crate) fn uart_cfg_command(id: &str, cfg: &UartCfg) -> Result<String> {
    let mut cmd = format!("uart cfg {}", check_fn_id(id)?);
    if let Some(v) = cfg.baud {
        cmd.push_str(&format!(" baud={v}"));
    }
    if let Some(v) = &cfg.format {
        if v.is_empty() || v.chars().any(|c| c.is_whitespace() || c == '=') {
            return Err(invalid(format!("uart format `{v}` is not one word")));
        }
        cmd.push_str(&format!(" format={v}"));
    }
    Ok(cmd)
}

/// Parse the `uart cfg` answer.
pub fn parse_uart_config(data: &str) -> Result<UartConfig> {
    let f = Fields::parse(
        "uart cfg",
        data,
        &["baud", "error_ppm", "format", "tx", "rx"],
    )?;
    Ok(UartConfig {
        baud: f.dec("baud")?,
        error_ppm: i32::try_from(f.signed("error_ppm")?).map_err(|_| f.invalid("error_ppm"))?,
        format: f.raw("format")?.to_string(),
        tx: f.flag("tx")?,
        rx: f.flag("rx")?,
    })
}

/// Parse the `uart send` answer: the number of bytes queued.
pub fn parse_uart_queued(data: &str) -> Result<u32> {
    Fields::parse("uart send", data, &["queued"])?.dec("queued")
}

/// `! UART_RX fn=<id> len=<n> [data=<hex>] lost=<n> framing=<n>
/// [err=FRAMING]`: bytes the receiver took, with the losses since the last
/// notice.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UartRx {
    pub function: String,
    /// The bytes received (at most 32 a line); empty when only an error is
    /// reported.
    pub data: Vec<u8>,
    /// Bytes the receive ring overwrote before they were taken.
    pub lost: u32,
    /// Frames with a low stop bit since the last notice.
    pub framing: u32,
    /// The line carries `err=FRAMING`.
    pub framing_error: bool,
}

/// Parse the fields of a `! UART_RX` event (after the name).
pub fn parse_uart_rx(rest: &str) -> Result<UartRx> {
    let f = Fields::parse_with_optional(
        "UART_RX event",
        rest,
        &["fn", "len", "lost", "framing"],
        &["data", "err"],
    )?;
    let len: usize = f.dec("len")?;
    let data = if f.opt("data").is_some() {
        f.hex_bytes("data")?
    } else {
        Vec::new()
    };
    if data.len() != len {
        return Err(SdkError::Parse(format!(
            "UART_RX announced len={len} but carried {} bytes: {rest}",
            data.len()
        )));
    }
    let framing_error = match f.opt("err") {
        None => false,
        Some("FRAMING") => true,
        Some(_) => return Err(f.invalid("err")),
    };
    Ok(UartRx {
        function: f.raw("fn")?.to_string(),
        data,
        lost: f.dec("lost")?,
        framing: f.dec("framing")?,
        framing_error,
    })
}

/// Parse the fields of a `! UART_TX_DONE` event (after the name).
pub fn parse_uart_tx_done(rest: &str) -> Result<String> {
    parse_fn_only_event("UART_TX_DONE event", rest)
}

// ------------------------------------------------- shared job vocabulary

/// How an on-board sequence or burst stands (`state=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobState {
    Running,
    Done,
    Error,
    Aborted,
}

impl JobState {
    fn from_name(name: &str) -> Option<Self> {
        match name {
            "running" => Some(Self::Running),
            "done" => Some(Self::Done),
            "error" => Some(Self::Error),
            "aborted" => Some(Self::Aborted),
            _ => None,
        }
    }

    /// The states an end notice can carry: not `running`.
    fn from_end_name(name: &str) -> Option<Self> {
        Self::from_name(name).filter(|s| *s != Self::Running)
    }
}

/// Why a job was aborted (`cause=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AbortCause {
    /// The host asked (`abort`).
    Host,
    /// The safe state stopped it (failsafe, watchdog, USB loss,
    /// `outputs reset`).
    Safe,
}

impl AbortCause {
    fn parse(f: &Fields<'_>) -> Result<Option<Self>> {
        match f.opt("cause") {
            None => Ok(None),
            Some("host") => Ok(Some(Self::Host)),
            Some("safe") => Ok(Some(Self::Safe)),
            Some(_) => Err(f.invalid("cause")),
        }
    }
}

/// What ended a sequence or burst in error (`err=` with its qualifier).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum BusFault {
    /// `err=NAK at=<where>`.
    Nak(NakAt),
    /// `err=TIMEOUT`.
    Timeout,
    /// `err=BUS_STUCK lines=<..>`.
    BusStuck(StuckLines),
    /// `err=ARB_LOST`.
    ArbLost,
    /// Any other error name (kept so a newer device is not refused).
    Other(String),
}

impl BusFault {
    fn parse(f: &Fields<'_>) -> Result<Option<Self>> {
        let Some(err) = f.opt("err") else {
            return Ok(None);
        };
        Ok(Some(match err {
            "NAK" => Self::Nak(
                f.opt("at")
                    .and_then(NakAt::parse)
                    .ok_or_else(|| f.invalid("at"))?,
            ),
            "BUS_STUCK" => Self::BusStuck(
                f.opt("lines")
                    .and_then(StuckLines::parse)
                    .ok_or_else(|| f.invalid("lines"))?,
            ),
            "TIMEOUT" => Self::Timeout,
            "ARB_LOST" => Self::ArbLost,
            other => Self::Other(other.to_string()),
        }))
    }
}

// ------------------------------------------------------------- sequences

/// A delay of a sequence (`wait us=<n>` / `wait ms=<n>`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SeqDelay {
    Us(u32),
    Ms(u32),
}

/// The condition of a `loop` (`until=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SeqUntil {
    /// The last transfer of the body was acknowledged.
    Ack,
    /// `(byte[index] & mask) == (value & mask)` for the last transfer of the
    /// body.
    Data { index: u32, mask: u32, value: u32 },
}

/// One operation of a sequence, in the order of the wire. The nesting of
/// `repeat` and `loop` is given by [`SeqOp::End`] markers, as on the wire (the
/// device checks that they balance).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SeqOp {
    /// `xfer [addr=<a>|cs=<n>] [tx=<hex>] [rx=<n>] [keep=1] [unstick=1]`.
    Xfer {
        target: BusTarget,
        tx: Vec<u8>,
        rx: Option<u32>,
        /// Keep the bus (no STOP / CS release) for the next transfer.
        keep: bool,
        unstick: bool,
    },
    /// `wait us=<n>` / `wait ms=<n>`.
    Wait(SeqDelay),
    /// `set pin=<gp> level=<0|1>`: drive an output pin.
    Set { pin: u8, level: bool },
    /// `waitpin pin=<gp> level=<0|1> timeout_ms=<n>`.
    WaitPin {
        pin: u8,
        level: bool,
        timeout_ms: u32,
    },
    /// `repeat n=<count>` ... `end`.
    Repeat { n: u32 },
    /// `loop max=<n> timeout_ms=<n> until=<cond>` ... `end`.
    Loop {
        max: u32,
        timeout_ms: u32,
        until: SeqUntil,
    },
    /// `end`: closes the innermost `repeat` or `loop`.
    End,
}

impl SeqOp {
    fn text(&self) -> String {
        match self {
            Self::Xfer {
                target,
                tx,
                rx,
                keep,
                unstick,
            } => {
                let mut op = format!("xfer{}", target.arg());
                op.push_str(&hex_arg("tx", tx));
                if let Some(rx) = rx {
                    op.push_str(&format!(" rx={rx}"));
                }
                if *keep {
                    op.push_str(" keep=1");
                }
                op.push_str(unstick_arg(*unstick));
                op
            }
            Self::Wait(SeqDelay::Us(n)) => format!("wait us={n}"),
            Self::Wait(SeqDelay::Ms(n)) => format!("wait ms={n}"),
            Self::Set { pin, level } => format!("set pin={pin} level={}", u8::from(*level)),
            Self::WaitPin {
                pin,
                level,
                timeout_ms,
            } => format!(
                "waitpin pin={pin} level={} timeout_ms={timeout_ms}",
                u8::from(*level)
            ),
            Self::Repeat { n } => format!("repeat n={n}"),
            Self::Loop {
                max,
                timeout_ms,
                until,
            } => {
                let until = match until {
                    SeqUntil::Ack => "ack".to_string(),
                    SeqUntil::Data { index, mask, value } => {
                        format!("data{index}:{mask:#x}:{value:#x}")
                    }
                };
                format!("loop max={max} timeout_ms={timeout_ms} until={until}")
            }
            Self::End => "end".to_string(),
        }
    }
}

/// The operations as one line of text (`xfer ... wait ...`).
pub(crate) fn seq_ops_text(ops: &[SeqOp]) -> String {
    ops.iter().map(SeqOp::text).collect::<Vec<_>>().join(" ")
}

pub(crate) fn seq_command(sub: &str, id: &str, ops: &[SeqOp]) -> Result<String> {
    let mut cmd = format!("bus seq {sub} {}", check_fn_id(id)?);
    if !ops.is_empty() {
        cmd.push(' ');
        cmd.push_str(&seq_ops_text(ops));
    }
    Ok(cmd)
}

/// The answer of `bus seq run`: what the check found.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SeqStarted {
    /// Operations of the sequence (`repeat`, `loop` and `end` count).
    pub ops: u32,
    /// Estimated run time in microseconds.
    pub est_us: u64,
    /// Bytes the sequence moves, repeats counted.
    pub data: u32,
}

/// Parse the `bus seq run` answer.
pub fn parse_seq_started(data: &str) -> Result<SeqStarted> {
    let f = Fields::parse("bus seq run", data, &["ops", "est_us", "data"])?;
    Ok(SeqStarted {
        ops: f.dec("ops")?,
        est_us: f.dec("est_us")?,
        data: f.dec("data")?,
    })
}

/// Parse the `bus seq abort` answer: the step the sequence was stopped at.
pub fn parse_seq_aborted(data: &str) -> Result<u32> {
    Fields::parse("bus seq abort", data, &["step"])?.dec("step")
}

/// The answer of `bus seq result`: the sequence that is being collected
/// (`bus seq begin` / `add`), or the one that ran last.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SeqStatus {
    /// `state=building ops=<n>`: the operations collected so far.
    Building { ops: u32 },
    /// The sequence that runs or ran last.
    Result(SeqResult),
}

/// The outcome of a sequence that runs or ran.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SeqResult {
    pub state: JobState,
    /// Index of the operation the sequence is at or stopped at; the number of
    /// operations after a normal end.
    pub step: u32,
    pub ops: u32,
    /// Bytes read so far.
    pub bytes: u32,
    /// What stopped the sequence in error.
    pub fault: Option<BusFault>,
    /// Why it was aborted.
    pub cause: Option<AbortCause>,
    /// Start time in device ticks, on the time base `kind`.
    pub t0: u64,
    /// End time; absent while the sequence runs.
    pub t1: Option<u64>,
    pub kind: TimeKind,
    /// Offset of `data` in the bytes read.
    pub offset: u32,
    /// Bytes of this answer (`len=`).
    pub len: u32,
    pub data: Vec<u8>,
}

/// Parse the `bus seq result` answer.
pub fn parse_seq_status(data: &str) -> Result<SeqStatus> {
    if data.split_whitespace().next() == Some("state=building") {
        let f = Fields::parse("bus seq result", data, &["state", "ops"])?;
        return Ok(SeqStatus::Building { ops: f.dec("ops")? });
    }
    let f = Fields::parse_with_optional(
        "bus seq result",
        data,
        &["state", "step", "ops", "bytes", "t0", "k", "offset", "len"],
        &["err", "at", "lines", "cause", "t1", "data"],
    )?;
    let len: u32 = f.dec("len")?;
    let bytes = if f.opt("data").is_some() {
        f.hex_bytes("data")?
    } else {
        Vec::new()
    };
    if bytes.len() as u64 != u64::from(len) {
        return Err(SdkError::Parse(format!(
            "bus seq result announced len={len} but carried {} bytes: {data}",
            bytes.len()
        )));
    }
    let kind_code: u8 = f.dec("k")?;
    Ok(SeqStatus::Result(SeqResult {
        state: JobState::from_name(f.raw("state")?).ok_or_else(|| f.invalid("state"))?,
        step: f.dec("step")?,
        ops: f.dec("ops")?,
        bytes: f.dec("bytes")?,
        fault: BusFault::parse(&f)?,
        cause: AbortCause::parse(&f)?,
        t0: f.dec("t0")?,
        t1: f.opt("t1").map(|v| f.dec_of::<u64>("t1", v)).transpose()?,
        kind: TimeKind::from_code(kind_code).ok_or_else(|| f.invalid("k"))?,
        offset: f.dec("offset")?,
        len,
        data: bytes,
    }))
}

/// Limits of the on-board sequence (`bus seq caps`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SeqCaps {
    pub ops_max: u32,
    pub data_max: u32,
    pub est_us_max: u64,
    /// Deepest nesting of `repeat` and `loop`.
    pub depth_max: u32,
    pub wait_slack_us: u32,
    pub xfer_base_us: u32,
    pub xfer_byte_us: u32,
    /// Most bytes one `bus seq result` carries.
    pub result_chunk: u32,
}

/// Parse the `bus seq caps` answer.
pub fn parse_seq_caps(data: &str) -> Result<SeqCaps> {
    let f = Fields::parse(
        "bus seq caps",
        data,
        &[
            "ops_max",
            "data_max",
            "est_us_max",
            "depth_max",
            "wait_slack_us",
            "xfer_base_us",
            "xfer_byte_us",
            "result_chunk",
        ],
    )?;
    Ok(SeqCaps {
        ops_max: f.dec("ops_max")?,
        data_max: f.dec("data_max")?,
        est_us_max: f.dec("est_us_max")?,
        depth_max: f.dec("depth_max")?,
        wait_slack_us: f.dec("wait_slack_us")?,
        xfer_base_us: f.dec("xfer_base_us")?,
        xfer_byte_us: f.dec("xfer_byte_us")?,
        result_chunk: f.dec("result_chunk")?,
    })
}

/// `! SEQ_DONE fn=<id> state=<done|error|aborted>`: a sequence ended; read
/// the outcome with `bus seq result`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SeqDone {
    pub function: String,
    /// `Done`, `Error` or `Aborted`.
    pub state: JobState,
}

/// Parse the fields of a `! SEQ_DONE` event (after the name).
pub fn parse_seq_done(rest: &str) -> Result<SeqDone> {
    let f = Fields::parse("SEQ_DONE event", rest, &["fn", "state"])?;
    Ok(SeqDone {
        function: f.raw("fn")?.to_string(),
        state: JobState::from_end_name(f.raw("state")?).ok_or_else(|| f.invalid("state"))?,
    })
}

// ---------------------------------------------------------------- bursts

/// The direction of a burst (`dir=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BurstDir {
    Rx,
    Tx,
}

impl BurstDir {
    fn parse(f: &Fields<'_>) -> Result<Self> {
        match f.raw("dir")? {
            "rx" => Ok(Self::Rx),
            "tx" => Ok(Self::Tx),
            _ => Err(f.invalid("dir")),
        }
    }
}

/// Limits of bulk transfers (`bus burst caps`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BurstCaps {
    /// Bytes of the on-board burst buffer.
    pub buf: u32,
    /// Most bytes one burst moves.
    pub len_max: u32,
    /// Most bytes of `tx=` a receive burst sends first.
    pub prefix_max: u32,
    /// Most data bytes of one `! BD` block.
    pub block_data: u32,
    pub lines_per_poll: u32,
    /// Time without progress after which a burst ends in error.
    pub stall_timeout_us: u32,
}

/// Parse the `bus burst caps` answer.
pub fn parse_burst_caps(data: &str) -> Result<BurstCaps> {
    let f = Fields::parse(
        "bus burst caps",
        data,
        &[
            "buf",
            "len_max",
            "prefix_max",
            "block_data",
            "lines_per_poll",
            "stall_timeout_us",
        ],
    )?;
    Ok(BurstCaps {
        buf: f.dec("buf")?,
        len_max: f.dec("len_max")?,
        prefix_max: f.dec("prefix_max")?,
        block_data: f.dec("block_data")?,
        lines_per_poll: f.dec("lines_per_poll")?,
        stall_timeout_us: f.dec("stall_timeout_us")?,
    })
}

/// The answer of `bus burst rx`: the burst is open.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BurstRxStarted {
    pub len: u32,
    /// Bytes of the on-board buffer.
    pub buf: u32,
}

/// Parse the `bus burst rx` answer.
pub fn parse_burst_rx_started(data: &str) -> Result<BurstRxStarted> {
    let f = Fields::parse("bus burst rx", data, &["len", "buf"])?;
    Ok(BurstRxStarted {
        len: f.dec("len")?,
        buf: f.dec("buf")?,
    })
}

/// The answer of `bus burst tx`: the burst is open.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BurstTxStarted {
    pub len: u32,
    /// Free bytes of the on-board buffer.
    pub free: u32,
}

/// Parse the `bus burst tx` answer.
pub fn parse_burst_tx_started(data: &str) -> Result<BurstTxStarted> {
    let f = Fields::parse("bus burst tx", data, &["len", "free"])?;
    Ok(BurstTxStarted {
        len: f.dec("len")?,
        free: f.dec("free")?,
    })
}

/// The answer of `bus burst stat`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BurstStat {
    pub state: JobState,
    pub dir: BurstDir,
    pub len: u32,
    /// Bytes moved on the bus.
    pub bytes: u32,
    /// Bytes the device could not deliver.
    pub lost: u32,
    pub blocks: u32,
    /// Times the clock was stopped.
    pub stalls: u32,
    pub buffered: u32,
    pub fault: Option<BusFault>,
    pub cause: Option<AbortCause>,
}

/// Parse the `bus burst stat` answer.
pub fn parse_burst_stat(data: &str) -> Result<BurstStat> {
    let f = Fields::parse_with_optional(
        "bus burst stat",
        data,
        &[
            "state", "dir", "len", "bytes", "lost", "blocks", "stalls", "buffered",
        ],
        &["err", "at", "lines", "cause"],
    )?;
    Ok(BurstStat {
        state: JobState::from_name(f.raw("state")?).ok_or_else(|| f.invalid("state"))?,
        dir: BurstDir::parse(&f)?,
        len: f.dec("len")?,
        bytes: f.dec("bytes")?,
        lost: f.dec("lost")?,
        blocks: f.dec("blocks")?,
        stalls: f.dec("stalls")?,
        buffered: f.dec("buffered")?,
        fault: BusFault::parse(&f)?,
        cause: AbortCause::parse(&f)?,
    })
}

/// Parse the answer of `bus burst data` (`free=<n>`).
pub fn parse_burst_free(data: &str) -> Result<u32> {
    Fields::parse("bus burst data", data, &["free"])?.dec("free")
}

/// Parse the answer of `bus burst abort` (`bytes=<n>`).
pub fn parse_burst_bytes(data: &str) -> Result<u32> {
    Fields::parse("bus burst abort", data, &["bytes"])?.dec("bytes")
}

pub(crate) fn burst_command(
    sub: &str,
    id: &str,
    target: BusTarget,
    len: u32,
    tx: &[u8],
    unstick: bool,
) -> Result<String> {
    let mut cmd = format!("bus burst {sub} {}{}", check_fn_id(id)?, target.arg());
    cmd.push_str(&format!(" len={len}"));
    cmd.push_str(&hex_arg("tx", tx));
    cmd.push_str(unstick_arg(unstick));
    Ok(cmd)
}

/// `! BURST_DONE fn=<id> state=<done|error|aborted> dir=<rx|tx> bytes=<n>
/// lost=<n> blocks=<n> stalls=<n>`: a burst ended. The notice of a receive
/// burst comes after its last block.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BurstDone {
    pub function: String,
    pub state: JobState,
    pub dir: BurstDir,
    /// Bytes moved on the bus.
    pub bytes: u32,
    /// Bytes the device could not deliver; 0 for `done`.
    pub lost: u32,
    pub blocks: u32,
    pub stalls: u32,
}

/// Parse the fields of a `! BURST_DONE` event (after the name).
pub fn parse_burst_done(rest: &str) -> Result<BurstDone> {
    let f = Fields::parse(
        "BURST_DONE event",
        rest,
        &["fn", "state", "dir", "bytes", "lost", "blocks", "stalls"],
    )?;
    Ok(BurstDone {
        function: f.raw("fn")?.to_string(),
        state: JobState::from_end_name(f.raw("state")?).ok_or_else(|| f.invalid("state"))?,
        dir: BurstDir::parse(&f)?,
        bytes: f.dec("bytes")?,
        lost: f.dec("lost")?,
        blocks: f.dec("blocks")?,
        stalls: f.dec("stalls")?,
    })
}

/// Version of the burst data block this decoder reads.
const BD_VERSION: u8 = 1;
/// `flags` bit 0: the clock was stopped after the previous block.
const BD_FLAG_STALL: u8 = 0x01;
/// `flags` bit 1: the last block of the burst.
const BD_FLAG_END: u8 = 0x02;
/// Most data bytes of one block.
const BD_DATA_MAX: usize = 377;

/// One `! BD <base64>` data block of a receive burst
/// (docs/30-usb-protocol.md section 13.6a). Decoding a block checks only the
/// block itself; it does not judge the stream. The host does that with a
/// [`BurstReceiver`]: a `seq` that does not follow, an `offset` that does not
/// continue the previous block, a block after `end`, or a `! BURST_DONE` that
/// disagrees is a loss, and a caller that takes `PushEvent::BurstData` without
/// a receiver can be handed a burst with holes in it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BurstBlock {
    /// Block number, from 0 for each burst.
    pub seq: u16,
    /// Position of the first data byte in the burst.
    pub offset: u32,
    /// The clock was stopped after the previous block.
    pub stall: bool,
    /// The last block of the burst.
    pub end: bool,
    /// 1 to 377 bytes.
    pub data: Vec<u8>,
}

fn bd_corrupt(msg: impl Into<String>) -> SdkError {
    SdkError::Parse(format!("corrupt ! BD block: {}", msg.into()))
}

/// Decode the bytes of one data block. Strict: the version, the reserved flag
/// bits and the data length are checked.
pub fn decode_burst_block(bytes: &[u8]) -> Result<BurstBlock> {
    let Some((&head, rest)) = bytes.split_first() else {
        return Err(bd_corrupt("empty block"));
    };
    if head >> 4 != BD_VERSION {
        return Err(bd_corrupt(format!("version {}", head >> 4)));
    }
    let flags = head & 0x0f;
    if flags & !(BD_FLAG_STALL | BD_FLAG_END) != 0 {
        return Err(bd_corrupt(format!("reserved flag bits {flags:#x}")));
    }
    let Some((fixed, data)) = rest.split_first_chunk::<6>() else {
        return Err(bd_corrupt("block ends inside the header"));
    };
    if data.is_empty() || data.len() > BD_DATA_MAX {
        return Err(bd_corrupt(format!(
            "{} data bytes, expected 1 to {BD_DATA_MAX}",
            data.len()
        )));
    }
    Ok(BurstBlock {
        seq: u16::from_le_bytes([fixed[0], fixed[1]]),
        offset: u32::from_le_bytes([fixed[2], fixed[3], fixed[4], fixed[5]]),
        stall: flags & BD_FLAG_STALL != 0,
        end: flags & BD_FLAG_END != 0,
        data: data.to_vec(),
    })
}

/// Decode the text after `BD ` of a `! BD` push line (the base64).
pub fn decode_burst_payload(base64: &str) -> Result<BurstBlock> {
    decode_burst_block(&base64_decode(base64.trim())?)
}

/// What a [`BurstReceiver`] found wrong with a receive burst: each one is a
/// loss the host has to report (SPEC-P3-BURST-003 AC2). The words of
/// [`BurstLoss::name`] are the ones `~ expect_burst loss=` uses in the golden
/// transcripts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BurstLoss {
    /// A `! BD` line that did not decode: the block is lost.
    Malformed,
    /// The block number does not follow the one before: blocks are missing or
    /// repeated.
    SeqGap { expected: u16, got: u16 },
    /// The block does not start where the one before ended.
    OffsetGap { expected: u32, got: u32 },
    /// A block after the one that said it was the last.
    AfterEnd,
    /// The `! BURST_DONE` tells more than arrived, or the last block (or the
    /// notice itself) never came.
    Incomplete { expected: u32, got: u32 },
    /// The device itself could not deliver `bytes` bytes.
    Lost { bytes: u32 },
    /// The burst did not end `done`.
    NotDone { state: JobState },
}

impl BurstLoss {
    /// The word of the golden transcripts for this loss.
    pub fn name(&self) -> &'static str {
        match self {
            Self::Malformed => "malformed",
            Self::SeqGap { .. } => "seq_gap",
            Self::OffsetGap { .. } => "offset_gap",
            Self::AfterEnd => "after_end",
            Self::Incomplete { .. } => "incomplete",
            Self::Lost { .. } => "lost",
            Self::NotDone { .. } => "not_done",
        }
    }
}

/// The host side of one receive burst (docs/30-usb-protocol.md section 13.6a,
/// SPEC-P3-BURST AC2). It takes the `! BD` blocks in the order they arrive and
/// the `! BURST_DONE` notice after them, and says whether the burst arrived
/// whole. A loss stays: after it no later block is accepted as data. The SDK
/// does not feed it by itself; the code that starts a `bus burst rx` makes a
/// new receiver and passes it every `PushEvent::BurstData` and the
/// `PushEvent::BurstDone` that follow (one burst runs at a time on a device).
///
/// ```
/// use tcapi_sdk::bus::{decode_burst_payload, BurstLoss, BurstReceiver};
///
/// let mut rx = BurstReceiver::new();
/// // seq 0, offset 0, 2 bytes, not the last block.
/// let first = decode_burst_payload("EAAAAAAAAAAB").unwrap();
/// assert_eq!(rx.accept(&first), Ok(&[0u8, 1][..]));
/// // A block that skips seq 1 is a loss, and so is everything after it.
/// let mut skipped = first.clone();
/// skipped.seq = 2;
/// assert_eq!(rx.accept(&skipped), Err(BurstLoss::SeqGap { expected: 1, got: 2 }));
/// ```
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BurstReceiver {
    next_seq: u16,
    next_offset: u32,
    blocks: u32,
    ended: bool,
    failed: Option<BurstLoss>,
}

impl Default for BurstReceiver {
    fn default() -> Self {
        Self::new()
    }
}

impl BurstReceiver {
    /// A receiver at the start of a burst.
    pub fn new() -> Self {
        Self {
            next_seq: 0,
            next_offset: 0,
            blocks: 0,
            ended: false,
            failed: None,
        }
    }

    /// Bytes accepted so far.
    pub fn bytes(&self) -> u32 {
        self.next_offset
    }

    /// The first loss found so far, if any. It does not include a missing
    /// last block or notice: only [`BurstReceiver::finish`] can tell.
    pub fn loss(&self) -> Option<BurstLoss> {
        self.failed
    }

    fn fail<T>(&mut self, loss: BurstLoss) -> std::result::Result<T, BurstLoss> {
        self.failed = Some(loss);
        Err(loss)
    }

    /// A `! BD` line arrived but did not decode (the transport reports it as
    /// a [`crate::StreamLoss::Corrupt`]): the burst has a hole. The first
    /// loss stays the one reported.
    pub fn malformed(&mut self) -> BurstLoss {
        match self.failed {
            Some(loss) => loss,
            None => {
                self.failed = Some(BurstLoss::Malformed);
                BurstLoss::Malformed
            }
        }
    }

    /// Take the next block and return its data.
    ///
    /// # Errors
    /// The loss this block shows, or the one found before: after a loss no
    /// block is data.
    pub fn accept<'a>(
        &mut self,
        block: &'a BurstBlock,
    ) -> std::result::Result<&'a [u8], BurstLoss> {
        if let Some(loss) = self.failed {
            return Err(loss);
        }
        if self.ended {
            return self.fail(BurstLoss::AfterEnd);
        }
        if block.seq != self.next_seq {
            return self.fail(BurstLoss::SeqGap {
                expected: self.next_seq,
                got: block.seq,
            });
        }
        if block.offset != self.next_offset {
            return self.fail(BurstLoss::OffsetGap {
                expected: self.next_offset,
                got: block.offset,
            });
        }
        // A block holds at most BD_DATA_MAX bytes, so the length fits.
        let Some(next) = u32::try_from(block.data.len())
            .ok()
            .and_then(|len| self.next_offset.checked_add(len))
        else {
            return self.fail(BurstLoss::Malformed);
        };
        self.next_offset = next;
        self.next_seq = self.next_seq.wrapping_add(1);
        self.blocks = self.blocks.saturating_add(1);
        self.ended = block.end;
        Ok(&block.data)
    }

    /// Judge the whole burst against its `! BURST_DONE`: every byte and every
    /// block the device says it sent arrived, the last one said so, the device
    /// lost nothing and the burst ended `done`. Returns the number of bytes.
    /// Call it with the notice of a receive burst.
    ///
    /// # Errors
    /// The loss.
    pub fn finish(&self, done: &BurstDone) -> std::result::Result<u32, BurstLoss> {
        if let Some(loss) = self.failed {
            return Err(loss);
        }
        if done.state != JobState::Done {
            return Err(BurstLoss::NotDone { state: done.state });
        }
        if done.lost != 0 {
            return Err(BurstLoss::Lost { bytes: done.lost });
        }
        if done.bytes != self.next_offset || done.blocks != self.blocks || !self.ended {
            return Err(BurstLoss::Incomplete {
                expected: done.bytes,
                got: self.next_offset,
            });
        }
        Ok(self.next_offset)
    }
}

// ----------------------------------------------------- Connection methods

impl Connection {
    // --- one-shot transaction ---

    /// `bus xfer <id> [addr=<a>|cs=<n>] [tx=<hex>] [rx=<n>] [unstick=1]` — one
    /// transfer on an SPI or I2C instance, whichever kind the id names. The
    /// answer has the form of the kind (`wrote` is set for I2C only).
    pub fn bus_xfer(
        &mut self,
        id: &str,
        target: BusTarget,
        tx: &[u8],
        rx: Option<u32>,
        unstick: bool,
    ) -> Result<XferResult> {
        let mut cmd = format!("bus xfer {}{}", check_fn_id(id)?, target.arg());
        cmd.push_str(&hex_arg("tx", tx));
        if let Some(rx) = rx {
            cmd.push_str(&format!(" rx={rx}"));
        }
        cmd.push_str(unstick_arg(unstick));
        let data = self.transport.command(&cmd)?;
        parse_xfer_result(&data)
    }

    // --- spi ---

    /// `spi caps` — the limits of the SPI controller.
    pub fn spi_caps(&mut self) -> Result<SpiCaps> {
        let data = self.transport.command("spi caps")?;
        parse_spi_caps(&data)
    }

    /// `spi cfg <id> ...` — replace the configuration of an SPI instance and
    /// start it; answers the values the controller keeps.
    pub fn spi_cfg(&mut self, id: &str, cfg: &SpiCfg) -> Result<SpiConfig> {
        let data = self.transport.command(&spi_cfg_command(id, cfg)?)?;
        parse_spi_config(&data)
    }

    /// `spi xfer <id> [cs=<n>] [tx=<hex>] [rx=<n>]` — one CS frame of
    /// `max(tx, rx)` words. A word of n bits is `ceil(n / 8)` bytes, big endian.
    pub fn spi_xfer(
        &mut self,
        id: &str,
        cs: Option<u8>,
        tx: &[u8],
        rx: Option<u32>,
    ) -> Result<XferResult> {
        let data = self.transport.command(&spi_xfer_command(id, cs, tx, rx)?)?;
        parse_xfer_result(&data)
    }

    // --- i2c ---

    /// `i2c caps` — the limits of the I2C controller.
    pub fn i2c_caps(&mut self) -> Result<I2cCaps> {
        let data = self.transport.command("i2c caps")?;
        parse_i2c_caps(&data)
    }

    /// `i2c cfg <id> ...` — replace the configuration of an I2C instance and
    /// start it; answers the values the controller keeps.
    pub fn i2c_cfg(&mut self, id: &str, cfg: &I2cCfg) -> Result<I2cConfig> {
        let data = self.transport.command(&i2c_cfg_command(id, cfg)?)?;
        parse_i2c_config(&data)
    }

    /// `i2c read <id> addr=<a> rx=<n> [unstick=1]` — read `rx` bytes.
    pub fn i2c_read(&mut self, id: &str, addr: u16, rx: u32, unstick: bool) -> Result<XferResult> {
        let data =
            self.transport
                .command(&i2c_command("read", id, addr, &[], Some(rx), unstick)?)?;
        parse_xfer_result(&data)
    }

    /// `i2c write <id> addr=<a> tx=<hex> [unstick=1]` — write `tx`.
    pub fn i2c_write(
        &mut self,
        id: &str,
        addr: u16,
        tx: &[u8],
        unstick: bool,
    ) -> Result<XferResult> {
        let data = self
            .transport
            .command(&i2c_command("write", id, addr, tx, None, unstick)?)?;
        parse_xfer_result(&data)
    }

    /// `i2c write_read <id> addr=<a> tx=<hex> rx=<n> [unstick=1]` — write,
    /// then read after a repeated START, in one transaction.
    pub fn i2c_write_read(
        &mut self,
        id: &str,
        addr: u16,
        tx: &[u8],
        rx: u32,
        unstick: bool,
    ) -> Result<XferResult> {
        let data =
            self.transport
                .command(&i2c_command("write_read", id, addr, tx, Some(rx), unstick)?)?;
        parse_xfer_result(&data)
    }

    /// `i2c scan <id> [unstick=1]` — ask 0x08 to 0x77 with an address-only
    /// write and list the ones that acknowledged.
    pub fn i2c_scan(&mut self, id: &str, unstick: bool) -> Result<I2cScan> {
        let cmd = format!("i2c scan {}{}", check_fn_id(id)?, unstick_arg(unstick));
        let data = self.transport.command(&cmd)?;
        parse_i2c_scan(&data)
    }

    // --- uart ---

    /// `uart caps` — the limits of the UART controller.
    pub fn uart_caps(&mut self) -> Result<UartCaps> {
        let data = self.transport.command("uart caps")?;
        parse_uart_caps(&data)
    }

    /// `uart cfg <id> ...` — replace the configuration of a UART instance and
    /// start it; answers the baud rate the divider really gives.
    pub fn uart_cfg(&mut self, id: &str, cfg: &UartCfg) -> Result<UartConfig> {
        let data = self.transport.command(&uart_cfg_command(id, cfg)?)?;
        parse_uart_config(&data)
    }

    /// `uart send <id> tx=<hex>` — queue bytes for sending; returns the
    /// number queued. The end of the frame is `! UART_TX_DONE`.
    pub fn uart_send(&mut self, id: &str, tx: &[u8]) -> Result<u32> {
        let cmd = format!("uart send {}{}", check_fn_id(id)?, hex_arg("tx", tx));
        let data = self.transport.command(&cmd)?;
        parse_uart_queued(&data)
    }

    /// `uart rx <id> on|off` — start or stop the receive push (`! UART_RX`).
    pub fn uart_rx(&mut self, id: &str, on: bool) -> Result<()> {
        let cmd = format!(
            "uart rx {} {}",
            check_fn_id(id)?,
            if on { "on" } else { "off" }
        );
        let data = self.transport.command(&cmd)?;
        let f = Fields::parse("uart rx", &data, &["rx"])?;
        match (f.raw("rx")?, on) {
            ("on", true) | ("off", false) => Ok(()),
            _ => Err(f.invalid("rx")),
        }
    }

    // --- sequences ---

    /// `bus seq caps` — the limits of the on-board sequence.
    pub fn bus_seq_caps(&mut self) -> Result<SeqCaps> {
        let data = self.transport.command("bus seq caps")?;
        parse_seq_caps(&data)
    }

    /// `bus seq begin <id>` — start collecting a sequence that does not fit
    /// one line.
    pub fn bus_seq_begin(&mut self, id: &str) -> Result<()> {
        self.transport
            .command(&format!("bus seq begin {}", check_fn_id(id)?))?;
        Ok(())
    }

    /// `bus seq add <id> <ops...>` — add operations to the collected
    /// sequence (at most 256 operations and 4096 bytes in all; the count so
    /// far is in [`SeqStatus::Building`] of [`Connection::bus_seq_result`]).
    pub fn bus_seq_add(&mut self, id: &str, ops: &[SeqOp]) -> Result<()> {
        self.transport.command(&seq_command("add", id, ops)?)?;
        Ok(())
    }

    /// `bus seq run <id> <ops...>` — check the operations and start them as a
    /// new sequence. At least one operation is required; to run the ones
    /// collected with [`Connection::bus_seq_begin`] and
    /// [`Connection::bus_seq_add`], use [`Connection::bus_seq_run_staged`].
    /// The end is `! SEQ_DONE`.
    pub fn bus_seq_run(&mut self, id: &str, ops: &[SeqOp]) -> Result<SeqStarted> {
        if ops.is_empty() {
            return Err(invalid(
                "bus_seq_run needs at least one operation (bus_seq_run_staged runs the collected ones)",
            ));
        }
        let data = self.transport.command(&seq_command("run", id, ops)?)?;
        parse_seq_started(&data)
    }

    /// `bus seq run <id>` — check and start the operations collected with
    /// [`Connection::bus_seq_begin`] and [`Connection::bus_seq_add`]
    /// (SPEC-P4-INST-004). The end is `! SEQ_DONE`.
    pub fn bus_seq_run_staged(&mut self, id: &str) -> Result<SeqStarted> {
        let data = self.transport.command(&seq_command("run", id, &[])?)?;
        parse_seq_started(&data)
    }

    /// `bus seq abort <id>` — stop the running sequence; returns the step it
    /// was at.
    pub fn bus_seq_abort(&mut self, id: &str) -> Result<u32> {
        let data = self
            .transport
            .command(&format!("bus seq abort {}", check_fn_id(id)?))?;
        parse_seq_aborted(&data)
    }

    /// `bus seq result <id> [offset=<n>] [len=<n>]` — state, position, error,
    /// times and the bytes read (at most `result_chunk` a call); while a
    /// sequence is being collected, the operations collected so far.
    pub fn bus_seq_result(
        &mut self,
        id: &str,
        offset: Option<u32>,
        len: Option<u32>,
    ) -> Result<SeqStatus> {
        let mut cmd = format!("bus seq result {}", check_fn_id(id)?);
        if let Some(offset) = offset {
            cmd.push_str(&format!(" offset={offset}"));
        }
        if let Some(len) = len {
            cmd.push_str(&format!(" len={len}"));
        }
        let data = self.transport.command(&cmd)?;
        parse_seq_status(&data)
    }

    // --- bursts ---

    /// `bus burst caps` — the limits of bulk transfers.
    pub fn bus_burst_caps(&mut self) -> Result<BurstCaps> {
        let data = self.transport.command("bus burst caps")?;
        parse_burst_caps(&data)
    }

    /// `bus burst rx <id> ... len=<n> [tx=<hex>] [unstick=1]` — open a receive
    /// burst. The data arrives as `! BD` blocks and the end as
    /// `! BURST_DONE`.
    pub fn bus_burst_rx(
        &mut self,
        id: &str,
        target: BusTarget,
        len: u32,
        tx: &[u8],
        unstick: bool,
    ) -> Result<BurstRxStarted> {
        let data = self
            .transport
            .command(&burst_command("rx", id, target, len, tx, unstick)?)?;
        parse_burst_rx_started(&data)
    }

    /// `bus burst tx <id> ... len=<n> [unstick=1]` — open a transmit burst;
    /// give the data with [`Connection::bus_burst_data`].
    pub fn bus_burst_tx(
        &mut self,
        id: &str,
        target: BusTarget,
        len: u32,
        unstick: bool,
    ) -> Result<BurstTxStarted> {
        let data = self
            .transport
            .command(&burst_command("tx", id, target, len, &[], unstick)?)?;
        parse_burst_tx_started(&data)
    }

    /// `bus burst data <id> <hex>` — hand bytes to the transmit burst;
    /// returns the free room of the buffer. A refusal because the data does
    /// not fit is [`SdkError::Busy`] with `free` set: nothing was taken, send
    /// the same bytes again later.
    pub fn bus_burst_data(&mut self, id: &str, data: &[u8]) -> Result<u32> {
        if data.is_empty() {
            return Err(invalid("burst data needs at least one byte"));
        }
        let cmd = format!("bus burst data {} {}", check_fn_id(id)?, hex::encode(data));
        let answer = self.transport.command(&cmd)?;
        parse_burst_free(&answer)
    }

    /// `bus burst abort <id>` — stop the burst and close the frame; returns the
    /// bytes moved on the bus.
    pub fn bus_burst_abort(&mut self, id: &str) -> Result<u32> {
        let data = self
            .transport
            .command(&format!("bus burst abort {}", check_fn_id(id)?))?;
        parse_burst_bytes(&data)
    }

    /// `bus burst stat <id>` — where the burst stands.
    pub fn bus_burst_stat(&mut self, id: &str) -> Result<BurstStat> {
        let data = self
            .transport
            .command(&format!("bus burst stat {}", check_fn_id(id)?))?;
        parse_burst_stat(&data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use assert_matches::assert_matches;

    #[test]
    fn xfer_results_have_the_i2c_and_the_spi_form() {
        let i2c = parse_xfer_result("wrote=1 len=3 data=aabbcc").unwrap();
        assert_eq!(
            (i2c.wrote, i2c.len, i2c.data.clone(), i2c.unstuck),
            (Some(1), 3, vec![0xaa, 0xbb, 0xcc], false)
        );
        let spi = parse_xfer_result("len=1 data=a5").unwrap();
        assert_eq!((spi.wrote, spi.data), (None, vec![0xa5]));
        let none = parse_xfer_result("len=0").unwrap();
        assert!(none.data.is_empty());
        assert!(
            parse_xfer_result("wrote=1 len=0 unstuck=1")
                .unwrap()
                .unstuck
        );
        for bad in [
            "len=2 data=aa",
            "len=1 data=aabb",
            "len=1 data=zz",
            "len=1 data=a",
            "wrote=1",
            "len=0 unstuck=2",
            "len=0 extra=1",
        ] {
            assert_matches!(parse_xfer_result(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    #[test]
    fn a_sequence_run_needs_operations_and_the_staged_run_sends_none() {
        use crate::testutil::{pong_for, FakeDevice};
        use crate::transport::Transport;
        let (reader, writer, device) = FakeDevice::spawn(|cmd| match cmd {
            "version" => vec!["OK fw=0.1.3 proto=2".to_string()],
            // seq.txt: the run of the collected operations.
            "bus seq run i0" => vec!["OK ops=256 est_us=256 data=0".to_string()],
            other => pong_for(other).unwrap_or_else(|| vec!["ERR UNKNOWN_CMD".to_string()]),
        });
        let mut transport = Transport::from_io(Box::new(reader), Box::new(writer));
        transport.set_timeout(std::time::Duration::from_millis(500));
        let mut conn = Connection::establish(transport, "fake".into()).expect("open");
        let sent_before = device.commands().len();
        assert_matches!(
            conn.bus_seq_run("i0", &[]),
            Err(SdkError::InvalidArgument(_))
        );
        assert_eq!(device.commands().len(), sent_before, "nothing sent");
        let started = conn.bus_seq_run_staged("i0").unwrap();
        assert_eq!(started.ops, 256);
        assert_eq!(device.commands()[sent_before..], ["bus seq run i0"]);
    }

    #[test]
    fn bus_targets_are_written_in_the_canonical_form() {
        assert_eq!(BusTarget::None.arg(), "");
        assert_eq!(BusTarget::Addr(0x50).arg(), " addr=0x50");
        assert_eq!(BusTarget::Addr(0x8).arg(), " addr=0x08");
        assert_eq!(BusTarget::Cs(2).arg(), " cs=2");
    }

    #[test]
    fn spi_commands_and_answers() {
        assert_eq!(
            spi_cfg_command("s0", &SpiCfg::default()).unwrap(),
            "spi cfg s0"
        );
        let cfg = SpiCfg {
            mode: Some(3),
            hz: Some(9_000_000),
            bits: Some(12),
            order: Some(SpiBitOrder::Lsb),
            cs_pol: Some(CsPolarity::High),
            cs_setup_ns: Some(5000),
            cs_hold_ns: Some(2000),
            sample: Some(0),
        };
        assert_eq!(
            spi_cfg_command("s0", &cfg).unwrap(),
            "spi cfg s0 mode=3 hz=9000000 bits=12 order=lsb cs_pol=high cs_setup_ns=5000 \
             cs_hold_ns=2000 sample=0"
        );
        assert_eq!(
            spi_xfer_command("s0", Some(0), &[0xa5, 0x5a, 0x9f], Some(3)).unwrap(),
            "spi xfer s0 cs=0 tx=a55a9f rx=3"
        );
        assert_eq!(
            spi_xfer_command("s0", None, &[], None).unwrap(),
            "spi xfer s0"
        );
        let c = parse_spi_config("hz=986842 half_period_ns=507 cs_setup_ns=1520 cs_hold_ns=507")
            .unwrap();
        assert_eq!((c.hz, c.half_period_ns), (986_842, 507));
        let caps = parse_spi_caps(
            "freq_hz_min=1000 freq_hz_max=18750000 mode_max=3 bits_min=1 bits_max=32 cs_max=4 \
             cs_delay_max_ns=1000000 xfer_max=256 sample_max=1",
        )
        .unwrap();
        assert_eq!((caps.cs_max, caps.xfer_max), (4, 256));
        assert_matches!(parse_spi_config("hz=1"), Err(SdkError::Parse(_)));
        assert_matches!(parse_spi_caps("freq_hz_min=1000"), Err(SdkError::Parse(_)));
    }

    #[test]
    fn i2c_commands_and_answers() {
        assert_eq!(
            i2c_command("write_read", "i0", 0x50, &[0x10], Some(3), true).unwrap(),
            "i2c write_read i0 addr=0x50 tx=10 rx=3 unstick=1"
        );
        assert_eq!(
            i2c_command("read", "i0", 0x50, &[], Some(2), false).unwrap(),
            "i2c read i0 addr=0x50 rx=2"
        );
        assert_eq!(
            i2c_command("write", "i0", 0x50, &[], None, false).unwrap(),
            "i2c write i0 addr=0x50"
        );
        let cfg = I2cCfg {
            hz: Some(400_000),
            pullup: Some(false),
            stretch_ms: Some(50),
        };
        assert_eq!(
            i2c_cfg_command("i0", &cfg).unwrap(),
            "i2c cfg i0 hz=400000 pullup=off stretch_ms=50"
        );
        let c = parse_i2c_config(
            "hz=400000 scl_low_ns=1250 scl_high_ns=1250 setup_ns=625 hold_ns=625 pullup=on stretch_ms=25",
        )
        .unwrap();
        assert!(c.pullup);
        assert_matches!(
            parse_i2c_config(
                "hz=1 scl_low_ns=1 scl_high_ns=1 setup_ns=1 hold_ns=1 pullup=maybe stretch_ms=1"
            ),
            Err(SdkError::Parse(_))
        );
        let caps = parse_i2c_caps(
            "freq_hz_min=10000 freq_hz_max=1000000 addr_min=8 addr_max=119 write_max=128 \
             read_max=128 stretch_ms_min=1 stretch_ms_max=100 stretch_ms_default=25 \
             unstick_clocks=9 pullup=1",
        )
        .unwrap();
        assert!(caps.pullup);
        assert_eq!((caps.addr_min, caps.addr_max), (8, 119));
    }

    #[test]
    fn i2c_scan_lists_the_acknowledging_addresses() {
        assert!(parse_i2c_scan("count=0").unwrap().addrs.is_empty());
        assert_eq!(
            parse_i2c_scan("count=2 addrs=50,77").unwrap().addrs,
            [0x50, 0x77]
        );
        for bad in [
            "count=2 addrs=50",
            "count=1 addrs=5",
            "count=1 addrs=zz",
            "count=1 addrs=50,",
            "addrs=50",
        ] {
            assert_matches!(parse_i2c_scan(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    #[test]
    fn uart_commands_events_and_answers() {
        let cfg = UartCfg {
            baud: Some(9600),
            format: Some("8N1".into()),
        };
        assert_eq!(
            uart_cfg_command("u0", &cfg).unwrap(),
            "uart cfg u0 baud=9600 format=8N1"
        );
        assert_eq!(
            uart_cfg_command("u0", &UartCfg::default()).unwrap(),
            "uart cfg u0"
        );
        for bad in ["", "8 n1", "a=b"] {
            let cfg = UartCfg {
                baud: None,
                format: Some(bad.into()),
            };
            assert_matches!(
                uart_cfg_command("u0", &cfg),
                Err(SdkError::InvalidArgument(_))
            );
        }
        let c = parse_uart_config("baud=115199 error_ppm=-8 format=8n1 tx=1 rx=1").unwrap();
        assert_eq!((c.baud, c.error_ppm, c.tx, c.rx), (115_199, -8, true, true));
        assert_matches!(
            parse_uart_config("baud=1 error_ppm=x format=8n1 tx=1 rx=1"),
            Err(SdkError::Parse(_))
        );
        assert_eq!(parse_uart_queued("queued=5").unwrap(), 5);
        let caps = parse_uart_caps(
            "baud_min=300 baud_max=1000000 baud_default=115200 format=8n1 send_max=256 \
             rx_event_max=32 rx_ring=256",
        )
        .unwrap();
        assert_eq!((caps.format.as_str(), caps.rx_ring), ("8n1", 256));

        let rx = parse_uart_rx("fn=u0 len=1 data=41 lost=0 framing=2 err=FRAMING").unwrap();
        assert_eq!(
            (rx.data, rx.framing, rx.framing_error),
            (vec![0x41], 2, true)
        );
        let only_error = parse_uart_rx("fn=u0 len=0 lost=3 framing=1 err=FRAMING").unwrap();
        assert!(only_error.data.is_empty() && only_error.framing_error);
        let plain = parse_uart_rx("fn=u0 len=2 data=0041 lost=0 framing=0").unwrap();
        assert!(!plain.framing_error);
        for bad in [
            "fn=u0 len=2 data=41 lost=0 framing=0",
            "fn=u0 len=1 lost=0 framing=0",
            "fn=u0 len=0 lost=0 framing=1 err=OTHER",
            "fn=u0 len=0 lost=0",
        ] {
            assert_matches!(parse_uart_rx(bad), Err(SdkError::Parse(_)), "{bad}");
        }
        assert_eq!(parse_uart_tx_done("fn=u0").unwrap(), "u0");
    }

    #[test]
    fn sequence_operations_are_written_in_wire_order() {
        let ops = [
            SeqOp::Set {
                pin: 1,
                level: true,
            },
            SeqOp::WaitPin {
                pin: 8,
                level: true,
                timeout_ms: 10,
            },
            SeqOp::Repeat { n: 3 },
            SeqOp::Xfer {
                target: BusTarget::Addr(0x50),
                tx: vec![0x00],
                rx: Some(1),
                keep: true,
                unstick: false,
            },
            SeqOp::Wait(SeqDelay::Ms(1)),
            SeqOp::End,
            SeqOp::Loop {
                max: 100,
                timeout_ms: 100,
                until: SeqUntil::Data {
                    index: 0,
                    mask: 0x80,
                    value: 0x80,
                },
            },
            SeqOp::Wait(SeqDelay::Us(2_000_000)),
            SeqOp::End,
            SeqOp::Loop {
                max: 10,
                timeout_ms: 100,
                until: SeqUntil::Ack,
            },
            SeqOp::Xfer {
                target: BusTarget::Cs(0),
                tx: vec![],
                rx: Some(2),
                keep: false,
                unstick: true,
            },
            SeqOp::End,
        ];
        assert_eq!(
            seq_ops_text(&ops),
            "set pin=1 level=1 waitpin pin=8 level=1 timeout_ms=10 repeat n=3 \
             xfer addr=0x50 tx=00 rx=1 keep=1 wait ms=1 end \
             loop max=100 timeout_ms=100 until=data0:0x80:0x80 wait us=2000000 end \
             loop max=10 timeout_ms=100 until=ack xfer cs=0 rx=2 unstick=1 end"
        );
        assert_eq!(seq_command("run", "i0", &[]).unwrap(), "bus seq run i0");
        assert_eq!(
            seq_command("add", "i0", &[SeqOp::Wait(SeqDelay::Us(1))]).unwrap(),
            "bus seq add i0 wait us=1"
        );
    }

    /// The outcome of a sequence that runs or ran.
    fn seq_result(data: &str) -> Result<SeqResult> {
        match parse_seq_status(data)? {
            SeqStatus::Result(result) => Ok(result),
            other => panic!("not a sequence result: {other:?}"),
        }
    }

    #[test]
    fn sequence_answers() {
        let s = parse_seq_started("ops=2 est_us=600 data=4").unwrap();
        assert_eq!((s.ops, s.est_us, s.data), (2, 600, 4));
        assert_eq!(
            parse_seq_status("state=building ops=256").unwrap(),
            SeqStatus::Building { ops: 256 }
        );
        for bad in [
            "state=building",
            "state=building ops=x",
            "state=building ops=1 step=0",
        ] {
            assert_matches!(parse_seq_status(bad), Err(SdkError::Parse(_)), "{bad}");
        }
        assert_eq!(parse_seq_aborted("step=3").unwrap(), 3);

        let done = seq_result(
            "state=done step=2 ops=2 bytes=3 t0=0 t1=150000 k=0 offset=0 len=3 data=aabbcc",
        )
        .unwrap();
        assert_eq!(
            (done.state, done.t1, done.data.len()),
            (JobState::Done, Some(150_000), 3)
        );
        assert_eq!(done.fault, None);
        let running =
            seq_result("state=running step=0 ops=2 bytes=0 t0=0 k=1 offset=0 len=0").unwrap();
        assert_eq!((running.t1, running.kind), (None, TimeKind::Global));
        let nak = seq_result(
            "state=error step=1 ops=3 bytes=1 err=NAK at=addr_r t0=0 t1=0 k=0 offset=0 len=1 data=aa",
        )
        .unwrap();
        assert_eq!(nak.fault, Some(BusFault::Nak(NakAt::AddrRead)));
        let stuck = seq_result(
            "state=error step=0 ops=1 bytes=0 err=BUS_STUCK lines=sda t0=0 t1=0 k=0 offset=0 len=0",
        )
        .unwrap();
        assert_eq!(stuck.fault, Some(BusFault::BusStuck(StuckLines::Sda)));
        let timeout =
            seq_result("state=error step=0 ops=4 bytes=0 err=TIMEOUT t0=1 t1=2 k=0 offset=0 len=0")
                .unwrap();
        assert_eq!(timeout.fault, Some(BusFault::Timeout));
        let aborted = seq_result(
            "state=aborted step=1 ops=3 bytes=1 cause=safe t0=0 t1=15000000 k=0 offset=0 len=1 data=a0",
        )
        .unwrap();
        assert_eq!(aborted.cause, Some(AbortCause::Safe));
        for bad in [
            "state=error step=0 ops=1 bytes=0 err=NAK t0=0 t1=0 k=0 offset=0 len=0",
            "state=error step=0 ops=1 bytes=0 err=BUS_STUCK lines=x t0=0 t1=0 k=0 offset=0 len=0",
            "state=done step=0 ops=1 bytes=0 t0=0 k=3 offset=0 len=0",
            "state=done step=0 ops=1 bytes=0 t0=0 k=0 offset=0 len=1",
            "state=paused step=0 ops=1 bytes=0 t0=0 k=0 offset=0 len=0",
            "state=aborted step=0 ops=1 bytes=0 cause=moon t0=0 k=0 offset=0 len=0",
        ] {
            assert_matches!(seq_result(bad), Err(SdkError::Parse(_)), "{bad}");
        }
        let caps = parse_seq_caps(
            "ops_max=256 data_max=4096 est_us_max=2000000 depth_max=4 wait_slack_us=2000 \
             xfer_base_us=200 xfer_byte_us=100 result_chunk=400",
        )
        .unwrap();
        assert_eq!((caps.ops_max, caps.result_chunk), (256, 400));
    }

    #[test]
    fn seq_done_event_needs_an_end_state() {
        let ev = parse_seq_done("fn=i0 state=aborted").unwrap();
        assert_eq!((ev.function.as_str(), ev.state), ("i0", JobState::Aborted));
        assert_matches!(
            parse_seq_done("fn=i0 state=running"),
            Err(SdkError::Parse(_))
        );
        assert_matches!(parse_seq_done("fn=i0"), Err(SdkError::Parse(_)));
    }

    #[test]
    fn burst_commands_and_answers() {
        assert_eq!(
            burst_command("rx", "s0", BusTarget::Cs(0), 800, &[3, 0, 0, 0], false).unwrap(),
            "bus burst rx s0 cs=0 len=800 tx=03000000"
        );
        assert_eq!(
            burst_command("tx", "i0", BusTarget::Addr(0x50), 8, &[], true).unwrap(),
            "bus burst tx i0 addr=0x50 len=8 unstick=1"
        );
        let rx = parse_burst_rx_started("len=800 buf=8192").unwrap();
        assert_eq!((rx.len, rx.buf), (800, 8192));
        assert_eq!(
            parse_burst_tx_started("len=6 free=8192").unwrap().free,
            8192
        );
        assert_eq!(parse_burst_free("free=8189").unwrap(), 8189);
        assert_eq!(parse_burst_bytes("bytes=8192").unwrap(), 8192);
        let stat = parse_burst_stat(
            "state=error dir=rx len=9000 bytes=8192 lost=8192 blocks=0 stalls=1 buffered=0 err=TIMEOUT",
        )
        .unwrap();
        assert_eq!(
            (stat.state, stat.dir, stat.fault),
            (JobState::Error, BurstDir::Rx, Some(BusFault::Timeout))
        );
        let aborted = parse_burst_stat(
            "state=aborted dir=tx len=9 bytes=1 lost=0 blocks=0 stalls=0 buffered=0 cause=host",
        )
        .unwrap();
        assert_eq!(
            (aborted.cause, aborted.dir),
            (Some(AbortCause::Host), BurstDir::Tx)
        );
        assert_matches!(
            parse_burst_stat(
                "state=running dir=up len=1 bytes=0 lost=0 blocks=0 stalls=0 buffered=0"
            ),
            Err(SdkError::Parse(_))
        );
        let caps = parse_burst_caps(
            "buf=8192 len_max=16777216 prefix_max=16 block_data=377 lines_per_poll=6 stall_timeout_us=1000000",
        )
        .unwrap();
        assert_eq!((caps.buf, caps.block_data), (8192, 377));
        let done = parse_burst_done("fn=s0 state=done dir=rx bytes=9000 lost=0 blocks=24 stalls=1")
            .unwrap();
        assert_eq!(
            (done.blocks, done.dir, done.state),
            (24, BurstDir::Rx, JobState::Done)
        );
        assert_matches!(
            parse_burst_done("fn=s0 state=running dir=rx bytes=0 lost=0 blocks=0 stalls=0"),
            Err(SdkError::Parse(_))
        );
    }

    #[test]
    fn burst_blocks_decode_strictly() {
        // version 1, no flags, seq 0, offset 0, data 00 01 02.
        let block = decode_burst_block(&[0x10, 0, 0, 0, 0, 0, 0, 0, 1, 2]).unwrap();
        assert_eq!(
            block,
            BurstBlock {
                seq: 0,
                offset: 0,
                stall: false,
                end: false,
                data: vec![0, 1, 2]
            }
        );
        // STALL | END, seq 0x0102, offset 0x00030405.
        let flagged =
            decode_burst_block(&[0x13, 0x02, 0x01, 0x05, 0x04, 0x03, 0x00, 0xff]).unwrap();
        assert_eq!(
            (
                flagged.seq,
                flagged.offset,
                flagged.stall,
                flagged.end,
                flagged.data
            ),
            (0x0102, 0x0003_0405, true, true, vec![0xff])
        );
        let max = [&[0x10u8, 0, 0, 0, 0, 0, 0][..], &[7u8; BD_DATA_MAX][..]].concat();
        assert_eq!(decode_burst_block(&max).unwrap().data.len(), BD_DATA_MAX);
        let over = [&[0x10u8, 0, 0, 0, 0, 0, 0][..], &[7u8; BD_DATA_MAX + 1][..]].concat();
        for bad in [
            &[][..],
            &[0x10, 0, 0][..],
            &[0x10, 0, 0, 0, 0, 0, 0][..],
            &[0x20, 0, 0, 0, 0, 0, 0, 1][..],
            &[0x14, 0, 0, 0, 0, 0, 0, 1][..],
            &over[..],
        ] {
            assert_matches!(decode_burst_block(bad), Err(SdkError::Parse(_)), "{bad:?}");
        }
        assert_eq!(decode_burst_payload("EAAAAAAAAAAB").unwrap().data, [0, 1]);
        assert_matches!(decode_burst_payload("not base64"), Err(SdkError::Parse(_)));
    }

    fn bd(seq: u16, offset: u32, end: bool, data: &[u8]) -> BurstBlock {
        BurstBlock {
            seq,
            offset,
            stall: false,
            end,
            data: data.to_vec(),
        }
    }

    fn done(state: JobState, bytes: u32, lost: u32, blocks: u32) -> BurstDone {
        BurstDone {
            function: "s0".into(),
            state,
            dir: BurstDir::Rx,
            bytes,
            lost,
            blocks,
            stalls: 0,
        }
    }

    #[test]
    fn a_burst_that_arrives_whole_is_accepted() {
        let mut rx = BurstReceiver::new();
        assert_eq!(
            rx.accept(&bd(0, 0, false, &[1, 2, 3])),
            Ok(&[1u8, 2, 3][..])
        );
        assert_eq!(rx.accept(&bd(1, 3, true, &[4])), Ok(&[4u8][..]));
        assert_eq!(rx.bytes(), 4);
        assert_eq!(rx.loss(), None);
        assert_eq!(rx.finish(&done(JobState::Done, 4, 0, 2)), Ok(4));
    }

    #[test]
    fn each_kind_of_loss_is_named() {
        let mut rx = BurstReceiver::new();
        assert_eq!(
            rx.accept(&bd(1, 0, false, &[1])),
            Err(BurstLoss::SeqGap {
                expected: 0,
                got: 1
            })
        );
        let mut rx = BurstReceiver::new();
        rx.accept(&bd(0, 0, false, &[1, 2])).unwrap();
        assert_eq!(
            rx.accept(&bd(1, 5, false, &[1])),
            Err(BurstLoss::OffsetGap {
                expected: 2,
                got: 5
            })
        );
        let mut rx = BurstReceiver::new();
        rx.accept(&bd(0, 0, true, &[1])).unwrap();
        assert_eq!(rx.accept(&bd(1, 1, false, &[1])), Err(BurstLoss::AfterEnd));
        let mut rx = BurstReceiver::new();
        assert_eq!(rx.malformed(), BurstLoss::Malformed);
    }

    #[test]
    fn a_loss_stays_and_later_blocks_are_not_data() {
        let mut rx = BurstReceiver::new();
        rx.accept(&bd(0, 0, false, &[1])).unwrap();
        let gap = BurstLoss::SeqGap {
            expected: 1,
            got: 2,
        };
        assert_eq!(rx.accept(&bd(2, 1, false, &[2])), Err(gap));
        // Even a block that would have been the next one is refused now.
        assert_eq!(rx.accept(&bd(1, 1, true, &[2])), Err(gap));
        // A later malformed line does not replace the first loss.
        assert_eq!(rx.malformed(), gap);
        assert_eq!(rx.loss(), Some(gap));
        assert_eq!(rx.finish(&done(JobState::Done, 2, 0, 2)), Err(gap));
    }

    #[test]
    fn the_end_notice_judges_what_blocks_alone_cannot_show() {
        let mut rx = BurstReceiver::new();
        rx.accept(&bd(0, 0, false, &[1, 2])).unwrap();
        // The last block never came: the notice tells more than arrived.
        assert_eq!(
            rx.finish(&done(JobState::Done, 4, 0, 2)),
            Err(BurstLoss::Incomplete {
                expected: 4,
                got: 2
            })
        );
        // Everything arrived but no block said it was the last.
        assert_eq!(
            rx.finish(&done(JobState::Done, 2, 0, 1)),
            Err(BurstLoss::Incomplete {
                expected: 2,
                got: 2
            })
        );
        rx.accept(&bd(1, 2, true, &[3])).unwrap();
        // The block count must agree too.
        assert_matches!(
            rx.finish(&done(JobState::Done, 3, 0, 3)),
            Err(BurstLoss::Incomplete { .. })
        );
        assert_eq!(
            rx.finish(&done(JobState::Error, 3, 0, 2)),
            Err(BurstLoss::NotDone {
                state: JobState::Error
            })
        );
        assert_eq!(
            rx.finish(&done(JobState::Aborted, 3, 0, 2)),
            Err(BurstLoss::NotDone {
                state: JobState::Aborted
            })
        );
        assert_eq!(
            rx.finish(&done(JobState::Done, 3, 7, 2)),
            Err(BurstLoss::Lost { bytes: 7 })
        );
        assert_eq!(rx.finish(&done(JobState::Done, 3, 0, 2)), Ok(3));
    }

    #[test]
    fn burst_loss_words_are_the_golden_words() {
        let names = [
            (BurstLoss::Malformed, "malformed"),
            (
                BurstLoss::SeqGap {
                    expected: 0,
                    got: 1,
                },
                "seq_gap",
            ),
            (
                BurstLoss::OffsetGap {
                    expected: 0,
                    got: 1,
                },
                "offset_gap",
            ),
            (BurstLoss::AfterEnd, "after_end"),
            (
                BurstLoss::Incomplete {
                    expected: 1,
                    got: 0,
                },
                "incomplete",
            ),
            (BurstLoss::Lost { bytes: 1 }, "lost"),
            (
                BurstLoss::NotDone {
                    state: JobState::Error,
                },
                "not_done",
            ),
        ];
        for (loss, name) in names {
            assert_eq!(loss.name(), name);
            let json = serde_json::to_value(loss).unwrap();
            assert_eq!(json["kind"], name);
        }
    }
}
