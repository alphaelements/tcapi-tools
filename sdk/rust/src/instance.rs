//! Function instances of the unified pin map (docs/20-pin-map.md,
//! docs/30-usb-protocol.md sections 15 and 16): the capabilities a device
//! announces per kind (`caps fn`), the map draft sequence (`map stage` /
//! `map check` / `map commit` / `map usage`), and the commands of the
//! instances that have no bus: clock output, PWM, servo and shift registers.
//!
//! The command builders and response parsers are pure functions; the
//! [`Connection`] methods at the end of the file only send what they build.
//! The names and shapes are meant to be carried over one to one to the other
//! SDKs: a request struct with optional fields where the protocol has optional
//! keys, a result struct with the keys of the answer.

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::config::{self, MapDocument};
use crate::connection::Connection;
use crate::error::{Result, SdkError};
use crate::protocol::{parse_count_field, Fields};
use crate::types::{stage_lines, TimeKind, STAGE_ITEM_MAX_BYTES};

fn invalid(msg: impl Into<String>) -> SdkError {
    SdkError::InvalidArgument(msg.into())
}

// ------------------------------------------------------------ shared pieces

/// Most characters of a function instance id the device accepts (map keys
/// are `[fn.<id>]` items, `docs/20-pin-map.md` section 2).
const FN_ID_MAX_CHARS: usize = 12;

/// Refuse an instance id that cannot be one word of a command line: empty,
/// too long, or with a character that separates or assigns (`,` `=` white
/// space). Whether the device knows the id is the device's answer
/// (`ERR BAD_PARAM fn=<id>`), not checked here.
pub(crate) fn check_fn_id(id: &str) -> Result<&str> {
    if id.is_empty() || id.chars().count() > FN_ID_MAX_CHARS {
        return Err(invalid(format!(
            "function id `{id}` must be 1 to {FN_ID_MAX_CHARS} characters"
        )));
    }
    if id.chars().any(|c| !(c.is_ascii_alphanumeric() || c == '_')) {
        return Err(invalid(format!(
            "function id `{id}` may only have letters, digits and `_`"
        )));
    }
    Ok(id)
}

/// `<id>[,<id>...]` for the commands that start or stop several instances.
pub(crate) fn fn_id_list(ids: &[&str]) -> Result<String> {
    if ids.is_empty() {
        return Err(invalid("at least one function id is required"));
    }
    let checked: Result<Vec<&str>> = ids.iter().map(|id| check_fn_id(id)).collect();
    Ok(checked?.join(","))
}

/// A decimal number for a command line. `Display` of an `f64` never uses an
/// exponent, so the text is what the device's decimal parser reads.
pub(crate) fn decimal(what: &str, value: f64) -> Result<String> {
    if value.is_finite() {
        Ok(value.to_string())
    } else {
        Err(invalid(format!("{what} must be a finite number")))
    }
}

/// `0x<HEX>` of the big-endian bytes of a value (shift registers).
pub(crate) fn hex_word(what: &str, bytes: &[u8]) -> Result<String> {
    if bytes.is_empty() {
        return Err(invalid(format!("{what} needs at least one byte")));
    }
    Ok(format!("0x{}", hex::encode_upper(bytes)))
}

/// The big-endian bytes of a `0x<hex>` word of any length (an odd number of
/// digits is padded with a leading zero).
pub(crate) fn parse_hex_word(what: &str, text: &str) -> Result<Vec<u8>> {
    let bad = || SdkError::Parse(format!("invalid {what}: {text}"));
    let digits = text
        .strip_prefix("0x")
        .or_else(|| text.strip_prefix("0X"))
        .ok_or_else(bad)?;
    if digits.is_empty() {
        return Err(bad());
    }
    let padded = if digits.len().is_multiple_of(2) {
        digits.to_string()
    } else {
        format!("0{digits}")
    };
    hex::decode(padded).map_err(|_| bad())
}

/// Whether a function instance is running and the value it runs with
/// (`pwm state`, `servo state`, `clk state`: `running=<0|1> actual=<n>`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct RunState {
    /// The instance is started.
    pub running: bool,
    /// The value in effect: Hz for `clk`, duty in percent for `pwm`, pulse
    /// width in microseconds for `servo`.
    pub actual: f64,
}

fn parse_run_state(ctx: &'static str, data: &str) -> Result<RunState> {
    let f = Fields::parse(ctx, data, &["running", "actual"])?;
    Ok(RunState {
        running: f.flag("running")?,
        actual: f.number("actual")?,
    })
}

// ------------------------------------------------------------ paged lists

/// Most pages a paged list (`caps fn`, `map fn`) is followed through. The
/// device answers in a few; the bound keeps a device that never stops paging
/// from holding the caller.
const MAX_PAGES: usize = 64;

/// `<verb>` or `<verb> <from>`.
fn paged_command(verb: &str, from: Option<u32>) -> String {
    match from {
        Some(from) => format!("{verb} {from}"),
        None => verb.to_string(),
    }
}

/// A page that does not move forward would loop a caller forever.
fn check_page_moves_forward(
    verb: &str,
    from: Option<u32>,
    next: Option<u32>,
    header: &str,
) -> Result<()> {
    match next {
        Some(next) if next <= from.unwrap_or(0) => Err(SdkError::Parse(format!(
            "{verb} page asked for next={next} from {}: {header}",
            from.unwrap_or(0)
        ))),
        _ => Ok(()),
    }
}

fn too_many_pages(verb: &str) -> SdkError {
    SdkError::Parse(format!("{verb} did not end after {MAX_PAGES} pages"))
}

// ---------------------------------------------------------------- caps fn

/// The kind of a function instance (`kind=` of the map and of `caps fn`).
///
/// A device may announce a kind this SDK does not know; it is kept as
/// [`FnKind::Unknown`] with its name instead of being refused, so a host can
/// list and place what it cannot drive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FnKind {
    Spi,
    I2c,
    Pwm,
    Servo,
    Clk,
    ClkCount,
    ShiftIn,
    ShiftInPer,
    ShiftOut,
    Uart,
    /// A kind this SDK has no name for (its wire name).
    Unknown(String),
}

impl FnKind {
    /// The ten kinds this SDK knows, in the order of `caps fn`.
    pub const KNOWN: [FnKind; 10] = [
        FnKind::Spi,
        FnKind::I2c,
        FnKind::Pwm,
        FnKind::Servo,
        FnKind::Clk,
        FnKind::ClkCount,
        FnKind::ShiftIn,
        FnKind::ShiftInPer,
        FnKind::ShiftOut,
        FnKind::Uart,
    ];

    /// The kind with the wire name `name` (`Unknown` for any other).
    pub fn from_name(name: &str) -> Self {
        match name {
            "spi" => Self::Spi,
            "i2c" => Self::I2c,
            "pwm" => Self::Pwm,
            "servo" => Self::Servo,
            "clk" => Self::Clk,
            "clk_count" => Self::ClkCount,
            "shift_in" => Self::ShiftIn,
            "shift_in_per" => Self::ShiftInPer,
            "shift_out" => Self::ShiftOut,
            "uart" => Self::Uart,
            other => Self::Unknown(other.to_string()),
        }
    }

    /// The wire name.
    pub fn as_str(&self) -> &str {
        match self {
            Self::Spi => "spi",
            Self::I2c => "i2c",
            Self::Pwm => "pwm",
            Self::Servo => "servo",
            Self::Clk => "clk",
            Self::ClkCount => "clk_count",
            Self::ShiftIn => "shift_in",
            Self::ShiftInPer => "shift_in_per",
            Self::ShiftOut => "shift_out",
            Self::Uart => "uart",
            Self::Unknown(name) => name,
        }
    }

    /// `true` for a kind this SDK has a name for.
    pub fn is_known(&self) -> bool {
        !matches!(self, Self::Unknown(_))
    }
}

/// What a kind does in the safe state (`safety=` of `caps fn`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FnSafety {
    /// `n/a`: the kind drives nothing continuously.
    NotApplicable,
    /// `stop_low`: the outputs stop Low.
    StopLow,
    /// `stop_high`: the outputs stop High (UART idle).
    StopHigh,
    /// Any other word the device announces.
    Other(String),
}

impl FnSafety {
    fn from_name(name: &str) -> Self {
        match name {
            "n/a" => Self::NotApplicable,
            "stop_low" => Self::StopLow,
            "stop_high" => Self::StopHigh,
            other => Self::Other(other.to_string()),
        }
    }
}

/// How the kind relates events to the time axis (`time=` of `caps fn`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FnTime {
    /// `none`: the kind carries no times.
    None,
    /// `pio`: times come from a PIO timer (`tick_ns` gives its tick).
    Pio,
    /// Any other word the device announces.
    Other(String),
}

impl FnTime {
    fn from_name(name: &str) -> Self {
        match name {
            "none" => Self::None,
            "pio" => Self::Pio,
            other => Self::Other(other.to_string()),
        }
    }
}

/// One row of `caps fn`: what the device can do for one kind.
///
/// The keys every row has are typed; the ranges and sizes that belong to one
/// kind (`freq_hz_min`, `cs_max`, `bits_max`, `pulses_max`, ...) are kept as
/// `key=value` pairs in wire order in [`FnCaps::limits`], because each kind has
/// its own and a newer device adds more. Read one with [`FnCaps::limit`] or
/// [`FnCaps::limit_f64`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FnCaps {
    pub kind: FnKind,
    /// The version of the kind's parameters (`ver=`).
    pub version: u32,
    /// Signal names of the kind (`sck`, `mosi`, ...), in the order of the map.
    pub signals: Vec<String>,
    /// Pins the kind can use (`pins=`).
    pub pins: u32,
    pub safety: FnSafety,
    pub time: FnTime,
    /// The tick of a PIO timer in nanoseconds (`tick_ns=`), when `time=pio`.
    pub tick_ns: Option<u32>,
    /// Instances of this kind that share one hardware block (`share_group=`).
    pub share_group: Option<String>,
    /// The kind-specific ranges and sizes, `key=value` in wire order.
    pub limits: Vec<(String, String)>,
}

impl FnCaps {
    /// The text of the kind-specific `key`, if the row has it.
    pub fn limit(&self, key: &str) -> Option<&str> {
        self.limits
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    /// The kind-specific `key` as a number (`freq_hz_min=0.5`). `None` when
    /// the row does not have it or it is not a decimal number.
    pub fn limit_f64(&self, key: &str) -> Option<f64> {
        let text = self.limit(key)?;
        let digits = text.strip_prefix('-').unwrap_or(text);
        let (int, frac) = digits.split_once('.').unwrap_or((digits, "0"));
        let all_digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
        (all_digits(int) && all_digits(frac))
            .then(|| text.parse().ok())
            .flatten()
    }
}

/// One page of `caps fn`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FnCapsPage {
    pub rows: Vec<FnCaps>,
    /// The index to give `caps fn <from>` for the next page; `None` on the
    /// last page.
    pub next: Option<u32>,
}

/// Parse the header of a `caps fn` page: `count=<n> [next=<index>]`.
fn parse_caps_fn_header(data: &str) -> Result<(u64, Option<u32>)> {
    let f = Fields::parse_with_optional("caps fn", data, &["count"], &["next"])?;
    let next = f
        .opt("next")
        .map(|v| f.dec_of::<u32>("next", v))
        .transpose()?;
    Ok((f.dec("count")?, next))
}

/// Parse one `caps fn` row. Unknown keys are kept as limits (never refused);
/// a row without the keys every row has is a protocol violation.
pub fn parse_fn_caps_row(line: &str) -> Result<FnCaps> {
    let line = line.trim();
    let err = |msg: &str| SdkError::Parse(format!("{msg} in caps fn row: {line}"));
    let mut kind = None;
    let mut version = None;
    let mut signals = None;
    let mut pins = None;
    let mut safety = None;
    let mut time = None;
    let mut tick_ns = None;
    let mut share_group = None;
    let mut limits = Vec::new();
    for token in line.split_whitespace() {
        let (key, value) = token
            .split_once('=')
            .ok_or_else(|| err("token without '='"))?;
        let fields = Fields::parse_with_optional("caps fn row", token, &[], &[key])?;
        let slot_taken = match key {
            "kind" => kind.replace(FnKind::from_name(value)).is_some(),
            "ver" => version.replace(fields.dec_of::<u32>(key, value)?).is_some(),
            "signals" => signals
                .replace(value.split(',').map(str::to_string).collect::<Vec<_>>())
                .is_some(),
            "pins" => pins
                .replace(
                    crate::protocol::parse_u32_hex_or_dec(value)
                        .map_err(|_| fields.invalid(key))?,
                )
                .is_some(),
            "safety" => safety.replace(FnSafety::from_name(value)).is_some(),
            "time" => time.replace(FnTime::from_name(value)).is_some(),
            "tick_ns" => tick_ns.replace(fields.dec_of::<u32>(key, value)?).is_some(),
            "share_group" => share_group.replace(value.to_string()).is_some(),
            _ => {
                if limits.iter().any(|(k, _): &(String, String)| k == key) {
                    return Err(err("duplicate key"));
                }
                limits.push((key.to_string(), value.to_string()));
                false
            }
        };
        if slot_taken {
            return Err(err("duplicate key"));
        }
    }
    Ok(FnCaps {
        kind: kind.ok_or_else(|| err("missing kind="))?,
        version: version.ok_or_else(|| err("missing ver="))?,
        signals: signals.ok_or_else(|| err("missing signals="))?,
        pins: pins.ok_or_else(|| err("missing pins="))?,
        safety: safety.ok_or_else(|| err("missing safety="))?,
        time: time.ok_or_else(|| err("missing time="))?,
        tick_ns,
        share_group,
        limits,
    })
}

/// Parse a whole `caps fn` page: the header data and its continuation lines.
pub fn parse_fn_caps_page(header: &str, lines: &[String]) -> Result<FnCapsPage> {
    let (count, next) = parse_caps_fn_header(header)?;
    if count != lines.len() as u64 {
        return Err(SdkError::Parse(format!(
            "caps fn header announced {count} rows but {} lines were read",
            lines.len()
        )));
    }
    let rows = lines
        .iter()
        .map(|l| parse_fn_caps_row(l))
        .collect::<Result<Vec<_>>>()?;
    Ok(FnCapsPage { rows, next })
}

// ----------------------------------------------------------------- map fn

/// One signal of a function instance and the pin it is wired to
/// (`tx=GP9` in a `map fn` row).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FnSignalPin {
    /// The signal name of the kind (`tx`, `rx`, `out`, ...).
    pub signal: String,
    /// The GP number of the pin.
    pub pin: u8,
}

/// One row of `map fn`: one function instance of the map the device runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FnInstance {
    /// The instance id (`fn=`), the name the map gave it.
    pub id: String,
    pub kind: FnKind,
    /// The signals with their pins, in the order of the map.
    pub signals: Vec<FnSignalPin>,
    /// Whether the instance is running (`running=1`).
    pub running: bool,
    /// The stored `autostart` setting (`autostart=<0|1>`); `None` when the
    /// row does not carry it (the kind has no such setting and none is held).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub autostart: Option<bool>,
    /// The stored `period_ns` setting; `None` when the row does not carry it.
    /// The value is the stored one: 0 is "unset", not the device default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub period_ns: Option<u32>,
    /// The stored `buf` setting in kilobytes; `None` when the row does not
    /// carry it. 0 is "unset".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub buf: Option<u32>,
}

impl FnInstance {
    /// The pin of the signal `signal`, if the instance has it.
    pub fn pin_of(&self, signal: &str) -> Option<u8> {
        self.signals
            .iter()
            .find(|s| s.signal == signal)
            .map(|s| s.pin)
    }
}

/// One page of `map fn`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FnInstancePage {
    pub rows: Vec<FnInstance>,
    /// The index to give `map fn <from>` for the next page; `None` on the
    /// last page.
    pub next: Option<u32>,
}

/// Parse one `map fn` row:
/// `fn=<id> kind=<kind> <signal>=GP<n>... running=<0|1> [autostart=<0|1>] [period_ns=<n>] [buf=<kb>]`.
/// The row has this shape or it is a protocol violation: `fn=` and `kind=`
/// first, a pin for every signal in between, then `running=` and the settings
/// the kind has or holds (each at most once, each optional: a key that is not
/// on the row stays `None`). A signal with
/// several pins (the `cs` of a spi with several chip selects) repeats its key,
/// once per pin, in the order of the map.
pub fn parse_fn_instance_row(line: &str) -> Result<FnInstance> {
    let line = line.trim();
    let err = |msg: &str| SdkError::Parse(format!("{msg} in map fn row: {line}"));
    let mut tokens = line
        .split_whitespace()
        .map(|t| t.split_once('=').ok_or_else(|| err("token without '='")));
    let id = match tokens.next().transpose()? {
        Some(("fn", id)) if !id.is_empty() => id.to_string(),
        _ => return Err(err("missing fn= first")),
    };
    let kind = match tokens.next().transpose()? {
        Some(("kind", kind)) if !kind.is_empty() => FnKind::from_name(kind),
        _ => return Err(err("missing kind= second")),
    };
    let mut signals: Vec<FnSignalPin> = Vec::new();
    let mut running = None;
    let mut autostart = None;
    let mut period_ns = None;
    let mut buf = None;
    for token in tokens {
        let (key, value) = token?;
        if running.is_some() {
            // After `running=` only the settings follow, each once.
            match key {
                "autostart" if autostart.is_none() => {
                    autostart =
                        Some(parse_row_flag(value).ok_or_else(|| err("autostart= is not 0 or 1"))?);
                }
                "period_ns" if period_ns.is_none() => {
                    period_ns = Some(
                        parse_row_decimal::<u32>(value)
                            .ok_or_else(|| err("period_ns= is not a number"))?,
                    );
                }
                "buf" if buf.is_none() => {
                    buf = Some(
                        parse_row_decimal::<u32>(value)
                            .ok_or_else(|| err("buf= is not a number"))?,
                    );
                }
                _ => return Err(err("token after running= is not a setting, or is repeated")),
            }
            continue;
        }
        if key == "running" {
            running = Some(parse_row_flag(value).ok_or_else(|| err("running= is not 0 or 1"))?);
            continue;
        }
        let pin = config::pin_number(value)
            .and_then(|n| u8::try_from(n).ok())
            .ok_or_else(|| err("signal value is not a pin GP<n>"))?;
        signals.push(FnSignalPin {
            signal: key.to_string(),
            pin,
        });
    }
    Ok(FnInstance {
        id,
        kind,
        signals,
        running: running.ok_or_else(|| err("missing running="))?,
        autostart,
        period_ns,
        buf,
    })
}

/// `0` or `1` of a `map fn` flag.
fn parse_row_flag(value: &str) -> Option<bool> {
    match value {
        "0" => Some(false),
        "1" => Some(true),
        _ => None,
    }
}

/// An unsigned decimal of a `map fn` setting: digits only, no sign or space.
fn parse_row_decimal<T: std::str::FromStr>(value: &str) -> Option<T> {
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

/// Parse a whole `map fn` page: the header data and its continuation lines.
pub fn parse_fn_instance_page(header: &str, lines: &[String]) -> Result<FnInstancePage> {
    let f = Fields::parse_with_optional("map fn", header, &["count"], &["next"])?;
    let next = f
        .opt("next")
        .map(|v| f.dec_of::<u32>("next", v))
        .transpose()?;
    let count: u64 = f.dec("count")?;
    if count != lines.len() as u64 {
        return Err(SdkError::Parse(format!(
            "map fn header announced {count} rows but {} lines were read",
            lines.len()
        )));
    }
    let rows = lines
        .iter()
        .map(|l| parse_fn_instance_row(l))
        .collect::<Result<Vec<_>>>()?;
    Ok(FnInstancePage { rows, next })
}

// -------------------------------------------------------------- map usage

/// One row of `map usage`: what is left of one kind next to the current map.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KindUsage {
    pub kind: FnKind,
    /// Instances of the kind the allocator would still accept.
    pub left: u32,
    /// Kilobytes of function buffer in use.
    pub buf_used: u32,
    /// Kilobytes of function buffer in total.
    pub buf_total: u32,
}

/// Parse a `map usage` answer: the header data and its rows.
pub fn parse_map_usage(header: &str, lines: &[String]) -> Result<Vec<KindUsage>> {
    let count = parse_count_field(header)?;
    if count != lines.len() as u64 {
        return Err(SdkError::Parse(format!(
            "map usage header announced {count} rows but {} lines were read",
            lines.len()
        )));
    }
    lines
        .iter()
        .map(|line| {
            let f = Fields::parse(
                "map usage row",
                line.trim(),
                &["kind", "left", "buf_used", "buf_total"],
            )?;
            Ok(KindUsage {
                kind: FnKind::from_name(f.raw("kind")?),
                left: f.dec("left")?,
                buf_used: f.dec("buf_used")?,
                buf_total: f.dec("buf_total")?,
            })
        })
        .collect()
}

// ------------------------------------------------------------ map drafts

/// What `map commit` did to one function instance (`state=` of a row).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FnChange {
    Added,
    Changed,
    Unchanged,
    Removed,
}

impl FnChange {
    fn from_name(name: &str) -> Option<Self> {
        match name {
            "added" => Some(Self::Added),
            "changed" => Some(Self::Changed),
            "unchanged" => Some(Self::Unchanged),
            "removed" => Some(Self::Removed),
            _ => None,
        }
    }
}

/// One row of a successful `map commit`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MapChange {
    /// The instance id.
    pub function: String,
    pub change: FnChange,
}

/// Parse a `map commit` answer: the header data and its `fn=<id> state=<..>`
/// rows.
pub fn parse_map_commit(header: &str, lines: &[String]) -> Result<Vec<MapChange>> {
    let count = parse_count_field(header)?;
    if count != lines.len() as u64 {
        return Err(SdkError::Parse(format!(
            "map commit header announced {count} rows but {} lines were read",
            lines.len()
        )));
    }
    lines
        .iter()
        .map(|line| {
            let f = Fields::parse("map commit row", line.trim(), &["fn", "state"])?;
            Ok(MapChange {
                function: f.raw("fn")?.to_string(),
                change: FnChange::from_name(f.raw("state")?).ok_or_else(|| f.invalid("state"))?,
            })
        })
        .collect()
}

/// The `map stage` command lines for a draft: the count line, then the rows.
///
/// The draft is the text of a map file in the form the device reads
/// (`docs/20-pin-map.md` section 8.2): items separated by `;` or by line
/// breaks, for example `version=3;[pins];GP0=dir=out;;[fn.pwm0];kind=pwm;pin=GP7`.
/// An empty item (a blank line of the file) is kept: it separates sections.
/// Items are packed into rows of at most 200 bytes and never split across
/// rows. Trailing empty items are dropped.
pub fn map_stage_lines(draft: &str) -> Result<Vec<String>> {
    let mut items: Vec<String> = draft
        .split([';', '\n'])
        .map(|item| item.trim().to_string())
        .collect();
    while items.last().is_some_and(String::is_empty) {
        items.pop();
    }
    if items.is_empty() {
        return Err(invalid("a map draft needs at least one item"));
    }
    if let Some(bad) = items
        .iter()
        .find(|item| item.len() > STAGE_ITEM_MAX_BYTES || item.chars().any(char::is_control))
    {
        return Err(invalid(format!(
            "map draft item is longer than {STAGE_ITEM_MAX_BYTES} bytes or has a control character: {bad}"
        )));
    }
    Ok(stage_lines(&items))
}

// ----------------------------------------------------------------- pwm

/// The level of a PWM output: a duty cycle or a pulse width (`duty_pct=` and
/// `pulse_us=` are exclusive).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum PwmLevel {
    /// Duty in percent, up to 6 decimals.
    DutyPct(f64),
    /// High time in microseconds, up to 3 decimals.
    PulseUs(f64),
}

/// The keys of `pwm set <id> [freq_hz=<n>] [duty_pct=<d>|pulse_us=<d>]`;
/// the device wants at least one.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct PwmSet {
    /// Frequency in whole Hz (9 to 25,000,000).
    pub freq_hz: Option<u32>,
    pub level: Option<PwmLevel>,
}

/// The answer of `pwm set`: what was asked for and what the divider gives.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct PwmSetResult {
    /// The level asked for, in the unit of the key that was given.
    pub requested: f64,
    /// The level the counter really makes, in the same unit.
    pub actual: f64,
    /// `actual - requested`.
    pub error: f64,
    /// Steps of one period.
    pub steps: u32,
    /// Length of one step in nanoseconds.
    pub step_ns: u32,
    /// The frequency the divider really makes, in Hz.
    pub freq_hz: f64,
}

pub(crate) fn pwm_set_command(id: &str, set: &PwmSet) -> Result<String> {
    let mut cmd = format!("pwm set {}", check_fn_id(id)?);
    // A `pwm set` with no key is not a command the device accepts
    // (`ERR BAD_PARAM`); refuse it before sending (SPEC-P4-INST-011 AC1).
    if set.freq_hz.is_none() && set.level.is_none() {
        return Err(invalid(
            "pwm set needs at least one of freq_hz, duty_pct and pulse_us",
        ));
    }
    if let Some(freq) = set.freq_hz {
        cmd.push_str(&format!(" freq_hz={freq}"));
    }
    match set.level {
        Some(PwmLevel::DutyPct(d)) => {
            cmd.push_str(&format!(" duty_pct={}", decimal("duty_pct", d)?))
        }
        Some(PwmLevel::PulseUs(p)) => {
            cmd.push_str(&format!(" pulse_us={}", decimal("pulse_us", p)?))
        }
        None => {}
    }
    Ok(cmd)
}

/// Parse the `pwm set` answer.
pub fn parse_pwm_set(data: &str) -> Result<PwmSetResult> {
    let f = Fields::parse(
        "pwm set",
        data,
        &[
            "requested",
            "actual",
            "error",
            "steps",
            "step_ns",
            "freq_hz",
        ],
    )?;
    Ok(PwmSetResult {
        requested: f.number("requested")?,
        actual: f.number("actual")?,
        error: f.number("error")?,
        steps: f.dec("steps")?,
        step_ns: f.dec("step_ns")?,
        freq_hz: f.number("freq_hz")?,
    })
}

// --------------------------------------------------------------- servo

/// Where a servo goes: a pulse width or an angle (exclusive keys).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum ServoTarget {
    /// Pulse width in microseconds (500 to 2500 with the default calibration).
    PulseUs(f64),
    /// Angle in degrees (0 to 180 with the default calibration).
    AngleDeg(f64),
}

/// How fast a servo moves (`servo move`); the unit follows the target.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum ServoSpeed {
    UsPerS(f64),
    DegPerS(f64),
}

/// The answer of `servo set`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ServoSetResult {
    pub requested: f64,
    pub actual: f64,
    pub error: f64,
    /// The pulse width in microseconds; the device adds it to the answer of
    /// an angle request.
    pub pulse_us: Option<f64>,
}

fn servo_target_args(target: ServoTarget) -> Result<String> {
    Ok(match target {
        ServoTarget::PulseUs(v) => format!("pulse_us={}", decimal("pulse_us", v)?),
        ServoTarget::AngleDeg(v) => format!("angle_deg={}", decimal("angle_deg", v)?),
    })
}

pub(crate) fn servo_set_command(id: &str, target: ServoTarget) -> Result<String> {
    Ok(format!(
        "servo set {} {}",
        check_fn_id(id)?,
        servo_target_args(target)?
    ))
}

pub(crate) fn servo_move_command(
    id: &str,
    target: ServoTarget,
    speed: ServoSpeed,
) -> Result<String> {
    let speed = match speed {
        ServoSpeed::UsPerS(v) => format!("speed_us_per_s={}", decimal("speed_us_per_s", v)?),
        ServoSpeed::DegPerS(v) => format!("speed_deg_per_s={}", decimal("speed_deg_per_s", v)?),
    };
    Ok(format!(
        "servo move {} {} {speed}",
        check_fn_id(id)?,
        servo_target_args(target)?
    ))
}

/// Parse the `servo set` answer.
pub fn parse_servo_set(data: &str) -> Result<ServoSetResult> {
    let f = Fields::parse_with_optional(
        "servo set",
        data,
        &["requested", "actual", "error"],
        &["pulse_us"],
    )?;
    Ok(ServoSetResult {
        requested: f.number("requested")?,
        actual: f.number("actual")?,
        error: f.number("error")?,
        pulse_us: f
            .opt("pulse_us")
            .map(|v| f.number_of("pulse_us", v))
            .transpose()?,
    })
}

// ----------------------------------------------------------- clock output

/// How `clk set` makes the frequency (`mode=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClkMode {
    /// An integer divisor: the nearest frequency it gives.
    Nearest,
    /// A fractional divisor: closer in the mean, with jitter.
    Fractional,
}

impl ClkMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Nearest => "nearest",
            Self::Fractional => "fractional",
        }
    }
}

/// The keys of `clk set <id> [freq_hz=<f>] [duty_pct=<d>] [mode=..]`; the
/// device wants at least one.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct ClkSet {
    /// Frequency in Hz, up to 3 decimals (0.5 to clk_sys / 5).
    pub freq_hz: Option<f64>,
    /// Duty in percent, up to 6 decimals.
    pub duty_pct: Option<f64>,
    pub mode: Option<ClkMode>,
}

/// The answer of `clk set`.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ClkSetResult {
    /// The frequency asked for, in Hz.
    pub requested: f64,
    /// The frequency the program makes, in Hz.
    pub actual: f64,
    /// Difference in parts per million.
    pub error_ppm: f64,
    /// Peak-to-peak jitter in clk_sys cycles.
    pub jitter_cycles: u32,
}

/// The arguments of `clk start <ids> [pulses=<n>] [phase_deg=<d>[,<d>...]]`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ClkStart {
    /// The number of pulses of a `clk_count` instance.
    pub pulses: Option<u32>,
    /// One phase in degrees (0 to 360) for each instance, or none.
    pub phase_deg: Vec<f64>,
}

pub(crate) fn clk_set_command(id: &str, set: &ClkSet) -> Result<String> {
    let mut cmd = format!("clk set {}", check_fn_id(id)?);
    // A `clk set` with no key is `ERR BAD_PARAM` on the device; refuse it
    // before sending (SPEC-P4-INST-011 AC1).
    if set.freq_hz.is_none() && set.duty_pct.is_none() && set.mode.is_none() {
        return Err(invalid(
            "clk set needs at least one of freq_hz, duty_pct and mode",
        ));
    }
    if let Some(freq) = set.freq_hz {
        cmd.push_str(&format!(" freq_hz={}", decimal("freq_hz", freq)?));
    }
    if let Some(duty) = set.duty_pct {
        cmd.push_str(&format!(" duty_pct={}", decimal("duty_pct", duty)?));
    }
    if let Some(mode) = set.mode {
        cmd.push_str(&format!(" mode={}", mode.as_str()));
    }
    Ok(cmd)
}

pub(crate) fn clk_start_command(ids: &[&str], start: &ClkStart) -> Result<String> {
    let mut cmd = format!("clk start {}", fn_id_list(ids)?);
    if let Some(pulses) = start.pulses {
        cmd.push_str(&format!(" pulses={pulses}"));
    }
    if !start.phase_deg.is_empty() {
        let phases: Result<Vec<String>> = start
            .phase_deg
            .iter()
            .map(|p| decimal("phase_deg", *p))
            .collect();
        cmd.push_str(&format!(" phase_deg={}", phases?.join(",")));
    }
    Ok(cmd)
}

/// Parse the `clk set` answer.
pub fn parse_clk_set(data: &str) -> Result<ClkSetResult> {
    let f = Fields::parse(
        "clk set",
        data,
        &["requested", "actual", "error_ppm", "jitter_cycles"],
    )?;
    Ok(ClkSetResult {
        requested: f.number("requested")?,
        actual: f.number("actual")?,
        error_ppm: f.number("error_ppm")?,
        jitter_cycles: f.dec("jitter_cycles")?,
    })
}

// ------------------------------------------------------- shift registers

/// Which end of the value the first bit on the wire is (`bit_order=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ShiftBitOrder {
    MsbFirst,
    LsbFirst,
}

/// The level the clock rests at (`clk_idle=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClockIdle {
    Low,
    High,
}

/// The clock edge at which the part shifts (`sample_edge=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SampleEdge {
    Rising,
    Falling,
}

/// The side a control line is active on (`latch_polarity=`, `oe_polarity=`,
/// `clear_polarity=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActiveLevel {
    ActiveLow,
    ActiveHigh,
}

/// How an output register takes the shifted bits (`latch_mode=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LatchMode {
    PulseAfter,
    LevelTransparent,
    None,
}

macro_rules! wire_names {
    ($ty:ty { $($variant:ident => $name:literal),+ $(,)? }) => {
        impl $ty {
            fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $name),+ }
            }

            fn from_name(name: &str) -> Option<Self> {
                match name { $($name => Some(Self::$variant),)+ _ => None }
            }
        }
    };
}

wire_names!(ShiftBitOrder { MsbFirst => "msb_first", LsbFirst => "lsb_first" });
wire_names!(ClockIdle { Low => "low", High => "high" });
wire_names!(SampleEdge { Rising => "rising", Falling => "falling" });
wire_names!(ActiveLevel { ActiveLow => "active_low", ActiveHigh => "active_high" });
wire_names!(LatchMode {
    PulseAfter => "pulse_after",
    LevelTransparent => "level_transparent",
    None => "none",
});

/// The keys of `shift cfg <id> [<key>=<value>...]`. A key left out is not
/// changed; no key at all asks for the current configuration.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShiftCfg {
    /// Width of the register or chain, 1 to 512.
    pub bits: Option<u16>,
    pub bit_order: Option<ShiftBitOrder>,
    pub clk_idle: Option<ClockIdle>,
    pub sample_edge: Option<SampleEdge>,
    /// Requested clock in Hz, 100 to 10,000,000.
    pub clk_freq_hz: Option<u32>,
    /// The first bit is on the wire before the first clock edge.
    pub preload: Option<bool>,
    pub latch_polarity: Option<ActiveLevel>,
    /// Width of the latch pulse in clk_sys cycles.
    pub latch_width_cycles: Option<u32>,
    /// Cycles from the latch to the first clock (input) or from the last
    /// clock to the latch (output).
    pub latch_to_clock_cycles: Option<u32>,
    /// Output registers only.
    pub latch_mode: Option<LatchMode>,
    /// Output registers only.
    pub oe_polarity: Option<ActiveLevel>,
    /// Output registers only.
    pub clear_polarity: Option<ActiveLevel>,
}

/// The configuration a `shift cfg` answers: the values in effect.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShiftConfig {
    pub bits: u16,
    pub bit_order: ShiftBitOrder,
    pub clk_idle: ClockIdle,
    pub sample_edge: SampleEdge,
    /// The clock that was asked for.
    pub clk_freq_hz: u32,
    /// The clock the divider really makes.
    pub actual_hz: u32,
    pub preload: bool,
    pub latch_polarity: ActiveLevel,
    /// The latch width the program really keeps, in clk_sys cycles.
    pub latch_width_cycles: u32,
    pub latch_to_clock_cycles: u32,
    /// Output registers only.
    pub latch_mode: Option<LatchMode>,
    /// Output registers only.
    pub oe_polarity: Option<ActiveLevel>,
    /// Output registers only.
    pub clear_polarity: Option<ActiveLevel>,
}

pub(crate) fn shift_cfg_command(id: &str, cfg: &ShiftCfg) -> Result<String> {
    let mut cmd = format!("shift cfg {}", check_fn_id(id)?);
    let mut push = |key: &str, value: String| cmd.push_str(&format!(" {key}={value}"));
    if let Some(v) = cfg.bits {
        push("bits", v.to_string());
    }
    if let Some(v) = cfg.bit_order {
        push("bit_order", v.as_str().into());
    }
    if let Some(v) = cfg.clk_idle {
        push("clk_idle", v.as_str().into());
    }
    if let Some(v) = cfg.sample_edge {
        push("sample_edge", v.as_str().into());
    }
    if let Some(v) = cfg.clk_freq_hz {
        push("clk_freq_hz", v.to_string());
    }
    if let Some(v) = cfg.preload {
        push("preload", v.to_string());
    }
    if let Some(v) = cfg.latch_polarity {
        push("latch_polarity", v.as_str().into());
    }
    if let Some(v) = cfg.latch_width_cycles {
        push("latch_width_cycles", v.to_string());
    }
    if let Some(v) = cfg.latch_to_clock_cycles {
        push("latch_to_clock_cycles", v.to_string());
    }
    if let Some(v) = cfg.latch_mode {
        push("latch_mode", v.as_str().into());
    }
    if let Some(v) = cfg.oe_polarity {
        push("oe_polarity", v.as_str().into());
    }
    if let Some(v) = cfg.clear_polarity {
        push("clear_polarity", v.as_str().into());
    }
    Ok(cmd)
}

/// Parse the `shift cfg` answer.
pub fn parse_shift_config(data: &str) -> Result<ShiftConfig> {
    let f = Fields::parse_with_optional(
        "shift cfg",
        data,
        &[
            "bits",
            "bit_order",
            "clk_idle",
            "sample_edge",
            "clk_freq_hz",
            "actual_hz",
            "preload",
            "latch_polarity",
            "latch_width_cycles",
            "latch_to_clock_cycles",
        ],
        &["latch_mode", "oe_polarity", "clear_polarity"],
    )?;
    let level = |key: &str, raw: &str| ActiveLevel::from_name(raw).ok_or_else(|| f.invalid(key));
    let optional_level = |key: &str| f.opt(key).map(|raw| level(key, raw)).transpose();
    Ok(ShiftConfig {
        bits: f.dec("bits")?,
        bit_order: ShiftBitOrder::from_name(f.raw("bit_order")?)
            .ok_or_else(|| f.invalid("bit_order"))?,
        clk_idle: ClockIdle::from_name(f.raw("clk_idle")?).ok_or_else(|| f.invalid("clk_idle"))?,
        sample_edge: SampleEdge::from_name(f.raw("sample_edge")?)
            .ok_or_else(|| f.invalid("sample_edge"))?,
        clk_freq_hz: f.dec("clk_freq_hz")?,
        actual_hz: f.dec("actual_hz")?,
        preload: f.boolean("preload")?,
        latch_polarity: level("latch_polarity", f.raw("latch_polarity")?)?,
        latch_width_cycles: f.dec("latch_width_cycles")?,
        latch_to_clock_cycles: f.dec("latch_to_clock_cycles")?,
        latch_mode: f
            .opt("latch_mode")
            .map(|raw| LatchMode::from_name(raw).ok_or_else(|| f.invalid("latch_mode")))
            .transpose()?,
        oe_polarity: optional_level("oe_polarity")?,
        clear_polarity: optional_level("clear_polarity")?,
    })
}

/// The value of a shift register: `shift get`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShiftValue {
    /// Width of the value in bits.
    pub bits: u16,
    /// The value, big endian, as many bytes as the digits the device sent
    /// need (a leading zero pads an odd count).
    pub value: Vec<u8>,
    /// An output register's answer comes from the shadow the host last set
    /// (`source=shadow`), not from the pins.
    pub shadow: bool,
}

/// Parse the `shift get` answer.
pub fn parse_shift_value(data: &str) -> Result<ShiftValue> {
    let f = Fields::parse_with_optional("shift get", data, &["bits", "value"], &["source"])?;
    let shadow = match f.opt("source") {
        None => false,
        Some("shadow") => true,
        Some(_) => return Err(f.invalid("source")),
    };
    Ok(ShiftValue {
        bits: f.dec("bits")?,
        value: parse_hex_word("shift get value", f.raw("value")?)?,
        shadow,
    })
}

/// The keys of `shift start <id> [period_us=<n>] [notify_on_change=<bool>]
/// [stable_reads=<n>]`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShiftStart {
    /// Period of a periodic capture in microseconds (100 to 20,000,000).
    pub period_us: Option<u32>,
    /// Report a change as `! SHIFT_CHANGE` instead of keeping every sample.
    pub notify_on_change: Option<bool>,
    /// Equal reads in a row before a change is reported (1 to 255).
    pub stable_reads: Option<u16>,
}

pub(crate) fn shift_start_command(id: &str, start: &ShiftStart) -> Result<String> {
    let mut cmd = format!("shift start {}", check_fn_id(id)?);
    if let Some(v) = start.period_us {
        cmd.push_str(&format!(" period_us={v}"));
    }
    if let Some(v) = start.notify_on_change {
        cmd.push_str(&format!(" notify_on_change={v}"));
    }
    if let Some(v) = start.stable_reads {
        cmd.push_str(&format!(" stable_reads={v}"));
    }
    Ok(cmd)
}

pub(crate) fn shift_set_command(id: &str, bits: Option<u16>, value: &[u8]) -> Result<String> {
    let mut cmd = format!("shift set {}", check_fn_id(id)?);
    let mut word = hex_word("shift set value", value)?;
    if let Some(bits) = bits {
        cmd.push_str(&format!(" bits={bits}"));
        // The device takes at most ceil(bits / 4) digits, and the bytes of a width that is not
        // a multiple of 8 carry leading zero digits: drop them. A digit that is not zero stays,
        // so a value wider than `bits` is refused by the device, not cut here.
        let want = usize::from(bits).div_ceil(4).max(1);
        let digits = &word[2..];
        let extra = digits.len().saturating_sub(want);
        let zeros = digits
            .bytes()
            .take(extra)
            .take_while(|&b| b == b'0')
            .count();
        word = format!("0x{}", &digits[zeros..]);
    }
    cmd.push_str(&format!(" value={word}"));
    Ok(cmd)
}

/// One sample of a periodic capture (`shift read` and the shift blocks of the
/// event stream).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShiftSample {
    /// Width of the sample in bits.
    pub bits: u16,
    /// The sample, big endian.
    pub value: Vec<u8>,
    /// Time of the capture in device ticks.
    pub ticks: u64,
    /// The number of the period the sample was taken in; a gap is a lost
    /// period.
    pub period: u64,
}

/// The answer of `shift read`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShiftRead {
    pub samples: Vec<ShiftSample>,
    /// Periods lost since the last read (ring full, capture still busy).
    pub overflow: u32,
    /// The hardware stopped the capture (`fault=hw`).
    pub fault_hw: bool,
}

/// Parse a `shift read` answer: the header data and its sample rows.
pub fn parse_shift_read(header: &str, lines: &[String]) -> Result<ShiftRead> {
    let f = Fields::parse_with_optional("shift read", header, &["count", "overflow"], &["fault"])?;
    let fault_hw = match f.opt("fault") {
        None => false,
        Some("hw") => true,
        Some(_) => return Err(f.invalid("fault")),
    };
    let count: u64 = f.dec("count")?;
    if count != lines.len() as u64 {
        return Err(SdkError::Parse(format!(
            "shift read header announced {count} samples but {} lines were read",
            lines.len()
        )));
    }
    let samples = lines
        .iter()
        .map(|line| {
            let r = Fields::parse("shift read row", line.trim(), &["bits", "value", "t", "k"])?;
            Ok(ShiftSample {
                bits: r.dec("bits")?,
                value: parse_hex_word("shift read value", r.raw("value")?)?,
                ticks: r.dec("t")?,
                period: r.dec("k")?,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(ShiftRead {
        samples,
        overflow: f.dec("overflow")?,
        fault_hw,
    })
}

// ------------------------------------------------------------- events

/// `! SHIFT_CHANGE fn=<id> value=0x<hex> changed=0x<hex> t=<ticks>`: a
/// periodic input changed and the change held for `stable_reads` reads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShiftChange {
    pub function: String,
    /// The new value, big endian.
    pub value: Vec<u8>,
    /// The bits that differ from the previous stable value (all set for the
    /// first one), big endian.
    pub changed: Vec<u8>,
    /// Time of the change in device ticks.
    pub ticks: u64,
}

/// Parse the fields of a `! SHIFT_CHANGE` event (after the name).
pub fn parse_shift_change(rest: &str) -> Result<ShiftChange> {
    let f = Fields::parse("SHIFT_CHANGE event", rest, &["fn", "value", "changed", "t"])?;
    Ok(ShiftChange {
        function: f.raw("fn")?.to_string(),
        value: parse_hex_word("SHIFT_CHANGE value", f.raw("value")?)?,
        changed: parse_hex_word("SHIFT_CHANGE changed", f.raw("changed")?)?,
        ticks: f.dec("t")?,
    })
}

/// Parse the fields of an event that only names its instance
/// (`! CLK_DONE fn=<id>`, `! SERVO_DONE fn=<id>`, `! UART_TX_DONE fn=<id>`).
pub fn parse_fn_only_event(ctx: &'static str, rest: &str) -> Result<String> {
    Ok(Fields::parse(ctx, rest, &["fn"])?.raw("fn")?.to_string())
}

/// One sample of a shift block of the event stream.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShiftBlockSample {
    /// The number of the period the sample was taken in.
    pub period: u64,
    /// Time in device ticks on the block's time base.
    pub ticks: u64,
    /// The sample, big endian, `ceil(bits / 8)` bytes.
    pub value: Vec<u8>,
}

/// One decoded shift block: `! TS <base64>` with block version 2
/// (docs/30-usb-protocol.md section 14.12), the periodic samples of one
/// `shift_in_per` instance while `subscribe on` is in effect.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShiftBlock {
    /// Block number of the shift blocks (all instances share one count; it
    /// starts at 0 with every subscription), apart from the numbering of the
    /// input event blocks.
    pub seq: u16,
    /// The instance the samples belong to.
    pub function: String,
    /// Width of every sample.
    pub bits: u16,
    /// Periods lost before the first sample of the block (ring full, capture
    /// still busy).
    pub lost: u64,
    /// The time base of the times; `None` for a block without samples.
    pub kind: Option<TimeKind>,
    pub samples: Vec<ShiftBlockSample>,
}

// ----------------------------------------------------- Connection methods

impl Connection {
    // --- capabilities and map ---

    /// `caps fn [<from>]` — one page of the per-kind capabilities. `from` is
    /// the `next` of the page before; `None` asks for the first page. A page
    /// past the last kind is `ERR BAD_PARAM`.
    pub fn caps_fn_page(&mut self, from: Option<u32>) -> Result<FnCapsPage> {
        let cmd = paged_command("caps fn", from);
        let (header, lines) = self.transport.command_counted(&cmd)?;
        let page = parse_fn_caps_page(&header, &lines)?;
        check_page_moves_forward("caps fn", from, page.next, &header)?;
        Ok(page)
    }

    /// `caps fn` — the capabilities of every kind the device announces,
    /// following the `next=` of each page until a page has none. A kind this
    /// SDK does not know is returned as [`FnKind::Unknown`].
    pub fn caps_fn(&mut self) -> Result<Vec<FnCaps>> {
        let mut rows = Vec::new();
        let mut from = None;
        for _ in 0..MAX_PAGES {
            let page = self.caps_fn_page(from)?;
            rows.extend(page.rows);
            match page.next {
                None => return Ok(rows),
                next => from = next,
            }
        }
        Err(too_many_pages("caps fn"))
    }

    /// `map fn [<from>]` — one page of the function instances of the map the
    /// device runs. `from` is the `next` of the page before; `None` asks for
    /// the first page, which is an empty list when the map has no instance.
    /// A `from` at or past the last instance is `ERR BAD_PARAM`.
    pub fn map_fn_page(&mut self, from: Option<u32>) -> Result<FnInstancePage> {
        let cmd = paged_command("map fn", from);
        let (header, lines) = self.transport.command_counted(&cmd)?;
        let page = parse_fn_instance_page(&header, &lines)?;
        check_page_moves_forward("map fn", from, page.next, &header)?;
        Ok(page)
    }

    /// `map fn` — every function instance of the map the device runs, in the
    /// order of the map, following the `next=` of each page until a page has
    /// none. The rows add up to the `fn_count` of `map get`.
    pub fn map_fn(&mut self) -> Result<Vec<FnInstance>> {
        let mut rows = Vec::new();
        let mut from = None;
        for _ in 0..MAX_PAGES {
            let page = self.map_fn_page(from)?;
            rows.extend(page.rows);
            match page.next {
                None => return Ok(rows),
                next => from = next,
            }
        }
        Err(too_many_pages("map fn"))
    }

    /// `map usage` — what is left of each kind next to the current map.
    pub fn map_usage(&mut self) -> Result<Vec<KindUsage>> {
        let (header, lines) = self.transport.command_counted("map usage")?;
        parse_map_usage(&header, &lines)
    }

    /// `map stage count=<n>` — announce a draft of `count` rows. Staging
    /// changes nothing on the device until [`Connection::map_commit`].
    pub fn map_stage_begin(&mut self, count: u32) -> Result<()> {
        self.transport
            .command(&format!("map stage count={count}"))?;
        Ok(())
    }

    /// `map stage row=<index> of=<count> data=<data>` — one row of the draft
    /// (at most 256 bytes with the prefix).
    pub fn map_stage_row(&mut self, index: u32, count: u32, data: &str) -> Result<()> {
        self.transport
            .command(&format!("map stage row={index} of={count} data={data}"))?;
        Ok(())
    }

    /// Stage a whole draft: `map stage count=<n>`, then the rows
    /// ([`map_stage_lines`]). The draft is the text of a v3 map file
    /// (`version=3;[pins];...;[fn.<id>];kind=...`). It replaces the draft the
    /// device holds; nothing is applied until [`Connection::map_commit`].
    ///
    /// Not atomic on the wire: when a row is refused the error is returned at
    /// once and the rows already sent stay staged.
    pub fn map_stage(&mut self, draft: &str) -> Result<()> {
        for line in map_stage_lines(draft)? {
            self.transport.command(&line)?;
        }
        Ok(())
    }

    /// `map check` — check the staged draft without applying it. `Ok` means
    /// the draft is acceptable; a refusal is [`SdkError::BadMap`] or
    /// [`SdkError::NoResource`] with the continuation lines, and
    /// [`SdkError::BadParam`] when the rows are missing.
    pub fn map_check(&mut self) -> Result<()> {
        let (header, _) = self.transport.command_counted("map check")?;
        match parse_count_field(&header)? {
            0 => Ok(()),
            n => Err(SdkError::Parse(format!(
                "map check answered OK with {n} issues: {header}"
            ))),
        }
    }

    /// `map commit [force]` — apply the staged draft and report what happened
    /// to each function instance. Without `force` a running instance that the
    /// draft changes is refused (`ERR BUSY fn=<id>`). A successful commit
    /// also resets the pattern engine and disarms the timestamp engine.
    pub fn map_commit(&mut self, force: bool) -> Result<Vec<MapChange>> {
        let cmd = if force {
            "map commit force"
        } else {
            "map commit"
        };
        let (header, lines) = self.transport.command_counted(cmd)?;
        parse_map_commit(&header, &lines)
    }

    /// Apply a `map.toml` document: its draft ([`MapDocument::to_draft`]),
    /// `map stage`, `map check`, then `map commit` — never the removed
    /// `map set`. A document the draft cannot express fails before anything
    /// is sent. A refused row or a failed check stops the sequence: the
    /// error ([`SdkError::BadMap`], [`SdkError::NoResource`], ...) is returned
    /// with its continuation lines and nothing is committed. A running
    /// instance the draft changes is [`SdkError::Busy`] unless `force`, which
    /// is passed to `map commit` only when the caller asks for it.
    pub fn apply_map(&mut self, doc: &MapDocument, force: bool) -> Result<Vec<MapChange>> {
        let draft = doc.to_draft()?;
        self.map_stage(&draft)?;
        self.map_check()?;
        self.map_commit(force)
    }

    /// Read the `map.toml` at `path` and apply it ([`Connection::apply_map`]).
    /// A file that does not read (a `version = 2` file included) sends
    /// nothing.
    pub fn map_load(&mut self, path: &Path, force: bool) -> Result<Vec<MapChange>> {
        let doc = config::load_map(path)?;
        self.apply_map(&doc, force)
    }

    // --- pwm ---

    /// `pwm set <id> ...` — set frequency and duty (or pulse width) of a PWM
    /// instance; takes effect at the next period boundary while it runs.
    pub fn pwm_set(&mut self, id: &str, set: &PwmSet) -> Result<PwmSetResult> {
        let data = self.transport.command(&pwm_set_command(id, set)?)?;
        parse_pwm_set(&data)
    }

    /// `pwm start <id>[,<id>...]` — start the counters together.
    pub fn pwm_start(&mut self, ids: &[&str]) -> Result<()> {
        self.transport
            .command(&format!("pwm start {}", fn_id_list(ids)?))?;
        Ok(())
    }

    /// `pwm stop <id>[,<id>...]` — stop at once; the pads fall Low.
    pub fn pwm_stop(&mut self, ids: &[&str]) -> Result<()> {
        self.transport
            .command(&format!("pwm stop {}", fn_id_list(ids)?))?;
        Ok(())
    }

    /// `pwm state <id>` — running or not, and the duty in percent.
    pub fn pwm_state(&mut self, id: &str) -> Result<RunState> {
        let data = self
            .transport
            .command(&format!("pwm state {}", check_fn_id(id)?))?;
        parse_run_state("pwm state", &data)
    }

    // --- servo ---

    /// `servo set <id> pulse_us=<d>|angle_deg=<d>` — set the position and
    /// start the servo.
    pub fn servo_set(&mut self, id: &str, target: ServoTarget) -> Result<ServoSetResult> {
        let data = self.transport.command(&servo_set_command(id, target)?)?;
        parse_servo_set(&data)
    }

    /// `servo move <id> <target> <speed>` — move at a limited speed; the end
    /// is `! SERVO_DONE`.
    pub fn servo_move(&mut self, id: &str, target: ServoTarget, speed: ServoSpeed) -> Result<()> {
        self.transport
            .command(&servo_move_command(id, target, speed)?)?;
        Ok(())
    }

    /// `servo release <id>` — stop the pulses and leave the servo free.
    pub fn servo_release(&mut self, id: &str) -> Result<()> {
        self.transport
            .command(&format!("servo release {}", check_fn_id(id)?))?;
        Ok(())
    }

    /// `servo start <id>[,<id>...]` — start the pulses together.
    pub fn servo_start(&mut self, ids: &[&str]) -> Result<()> {
        self.transport
            .command(&format!("servo start {}", fn_id_list(ids)?))?;
        Ok(())
    }

    /// `servo stop <id>[,<id>...]` — stop the pulses.
    pub fn servo_stop(&mut self, ids: &[&str]) -> Result<()> {
        self.transport
            .command(&format!("servo stop {}", fn_id_list(ids)?))?;
        Ok(())
    }

    /// `servo state <id>` — running or not, and the pulse width in
    /// microseconds.
    pub fn servo_state(&mut self, id: &str) -> Result<RunState> {
        let data = self
            .transport
            .command(&format!("servo state {}", check_fn_id(id)?))?;
        parse_run_state("servo state", &data)
    }

    // --- clock output ---

    /// `clk set <id> ...` — set the frequency and duty of a clock output.
    pub fn clk_set(&mut self, id: &str, set: &ClkSet) -> Result<ClkSetResult> {
        let data = self.transport.command(&clk_set_command(id, set)?)?;
        parse_clk_set(&data)
    }

    /// `clk start <id>[,<id>...] [pulses=<n>] [phase_deg=...]` — start the
    /// outputs together; a counted run ends with `! CLK_DONE`.
    pub fn clk_start(&mut self, ids: &[&str], start: &ClkStart) -> Result<()> {
        self.transport.command(&clk_start_command(ids, start)?)?;
        Ok(())
    }

    /// `clk stop <id>[,<id>...]` — stop; the pulse in progress finishes.
    pub fn clk_stop(&mut self, ids: &[&str]) -> Result<()> {
        self.transport
            .command(&format!("clk stop {}", fn_id_list(ids)?))?;
        Ok(())
    }

    /// `clk state <id>` — running or not, and the frequency in Hz.
    pub fn clk_state(&mut self, id: &str) -> Result<RunState> {
        let data = self
            .transport
            .command(&format!("clk state {}", check_fn_id(id)?))?;
        parse_run_state("clk state", &data)
    }

    // --- shift registers ---

    /// `shift cfg <id> [key=value...]` — configure a shift register instance
    /// and answer the values in effect. With no key set it only asks.
    pub fn shift_cfg(&mut self, id: &str, cfg: &ShiftCfg) -> Result<ShiftConfig> {
        let data = self.transport.command(&shift_cfg_command(id, cfg)?)?;
        parse_shift_config(&data)
    }

    /// `shift get <id>` — read an input register once, or the shadow of an
    /// output register.
    pub fn shift_get(&mut self, id: &str) -> Result<ShiftValue> {
        let data = self
            .transport
            .command(&format!("shift get {}", check_fn_id(id)?))?;
        parse_shift_value(&data)
    }

    /// `shift set <id> [bits=<n>] value=0x<hex>` — shift a value out of an
    /// output register and latch it. `value` is big endian.
    pub fn shift_set(&mut self, id: &str, bits: Option<u16>, value: &[u8]) -> Result<()> {
        self.transport
            .command(&shift_set_command(id, bits, value)?)?;
        Ok(())
    }

    /// `shift update <id> bit=<n> value=<0|1>` — change one bit of an output
    /// register and shift the whole value out again.
    pub fn shift_update(&mut self, id: &str, bit: u16, level: bool) -> Result<()> {
        self.transport.command(&format!(
            "shift update {} bit={bit} value={}",
            check_fn_id(id)?,
            u8::from(level)
        ))?;
        Ok(())
    }

    /// `shift start <id> [...]` — start a periodic capture, or enable the
    /// outputs of an output register.
    pub fn shift_start(&mut self, id: &str, start: &ShiftStart) -> Result<()> {
        self.transport.command(&shift_start_command(id, start)?)?;
        Ok(())
    }

    /// `shift stop <id>` — stop a periodic capture or disable the outputs.
    pub fn shift_stop(&mut self, id: &str) -> Result<()> {
        self.transport
            .command(&format!("shift stop {}", check_fn_id(id)?))?;
        Ok(())
    }

    /// `shift read <id> [max=<n>]` — take the samples of a periodic capture
    /// (`ERR BUSY` while `subscribe on` delivers them).
    pub fn shift_read(&mut self, id: &str, max: Option<u16>) -> Result<ShiftRead> {
        let mut cmd = format!("shift read {}", check_fn_id(id)?);
        if let Some(max) = max {
            cmd.push_str(&format!(" max={max}"));
        }
        let (header, lines) = self.transport.command_counted(&cmd)?;
        parse_shift_read(&header, &lines)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use assert_matches::assert_matches;

    #[test]
    fn fn_ids_are_checked_before_anything_is_sent() {
        assert_eq!(check_fn_id("led0").unwrap(), "led0");
        for bad in ["", "a b", "a,b", "a=b", "a;b", "thirteen_char"] {
            assert_matches!(check_fn_id(bad), Err(SdkError::InvalidArgument(_)), "{bad}");
        }
        assert_eq!(fn_id_list(&["a", "b"]).unwrap(), "a,b");
        assert_matches!(fn_id_list(&[]), Err(SdkError::InvalidArgument(_)));
        assert_matches!(fn_id_list(&["a", ""]), Err(SdkError::InvalidArgument(_)));
    }

    #[test]
    fn hex_words_round_trip_with_odd_digit_counts() {
        assert_eq!(hex_word("v", &[0x0a, 0xbc]).unwrap(), "0x0ABC");
        assert_eq!(parse_hex_word("v", "0xABC").unwrap(), [0x0a, 0xbc]);
        assert_eq!(parse_hex_word("v", "0x1").unwrap(), [0x01]);
        for bad in ["ABC", "0x", "0xZZ", "0x-1"] {
            assert_matches!(parse_hex_word("v", bad), Err(SdkError::Parse(_)), "{bad}");
        }
        assert_matches!(hex_word("v", &[]), Err(SdkError::InvalidArgument(_)));
    }

    // --- caps fn ---

    const SPI_ROW: &str = "  kind=spi ver=1 signals=sck,mosi,miso,cs pins=0x0c7fffff cs_max=4 \
         freq_hz_min=1000 freq_hz_max=18750000 safety=n/a time=none burst_buf=8192";

    #[test]
    fn caps_fn_row_types_the_common_keys_and_keeps_the_limits() {
        let row = parse_fn_caps_row(SPI_ROW).unwrap();
        assert_eq!(row.kind, FnKind::Spi);
        assert_eq!(row.version, 1);
        assert_eq!(row.signals, ["sck", "mosi", "miso", "cs"]);
        assert_eq!(row.pins, 0x0c7f_ffff);
        assert_eq!(row.safety, FnSafety::NotApplicable);
        assert_eq!(row.time, FnTime::None);
        assert_eq!(row.limit("cs_max"), Some("4"));
        assert_eq!(row.limit_f64("freq_hz_max"), Some(18_750_000.0));
        assert_eq!(row.limit("nope"), None);
        let pwm = parse_fn_caps_row(
            "kind=pwm ver=1 signals=out pins=0x007fffff share_group=pwm_slice freq_hz_min=9 \
             freq_hz_max=25000000 duty_steps_min=10000 safety=stop_low time=pio tick_ns=6",
        )
        .unwrap();
        assert_eq!(pwm.share_group.as_deref(), Some("pwm_slice"));
        assert_eq!(
            (pwm.time, pwm.tick_ns, pwm.safety),
            (FnTime::Pio, Some(6), FnSafety::StopLow)
        );
        let clk = parse_fn_caps_row(
            "kind=clk ver=1 signals=out pins=0x0c7fffff freq_hz_min=0.5 freq_hz_max=30000000 \
             safety=stop_low time=none",
        )
        .unwrap();
        assert_eq!(clk.limit_f64("freq_hz_min"), Some(0.5));
    }

    #[test]
    fn caps_fn_row_keeps_a_kind_this_sdk_does_not_know() {
        let row = parse_fn_caps_row(
            "kind=x_unknown ver=1 signals=out,sense pins=0x0c7fffff range_min=0 range_max=1000 \
             safety=stop_low time=none",
        )
        .unwrap();
        assert_eq!(row.kind, FnKind::Unknown("x_unknown".into()));
        assert!(!row.kind.is_known());
        assert_eq!(row.kind.as_str(), "x_unknown");
        assert_eq!(row.limit("range_max"), Some("1000"));
    }

    #[test]
    fn the_ten_known_kinds_have_distinct_wire_names_that_round_trip() {
        let names: Vec<&str> = FnKind::KNOWN.iter().map(FnKind::as_str).collect();
        assert_eq!(
            names,
            [
                "spi",
                "i2c",
                "pwm",
                "servo",
                "clk",
                "clk_count",
                "shift_in",
                "shift_in_per",
                "shift_out",
                "uart"
            ]
        );
        for kind in FnKind::KNOWN {
            assert_eq!(FnKind::from_name(kind.as_str()), kind);
            assert!(kind.is_known());
        }
    }

    #[test]
    fn caps_fn_row_refuses_malformed_rows() {
        for bad in [
            "",
            "kind=spi",
            "kind=spi ver=x signals=a pins=0x1 safety=n/a time=none",
            "kind=spi ver=1 signals=a pins=zz safety=n/a time=none",
            "kind=spi kind=i2c ver=1 signals=a pins=0x1 safety=n/a time=none",
            "kind=spi ver=1 signals=a pins=0x1 safety=n/a time=none cs_max=1 cs_max=2",
            "kind=spi ver=1 signals=a pins=0x1 safety=n/a time=none bare",
            "kind=spi ver=1 signals=a pins=0x1 time=none",
        ] {
            assert_matches!(parse_fn_caps_row(bad), Err(SdkError::Parse(_)), "{bad:?}");
        }
    }

    #[test]
    fn caps_fn_page_header_gives_next_and_checks_the_row_count() {
        let rows = vec![SPI_ROW.to_string()];
        let page = parse_fn_caps_page("count=1 next=6", &rows).unwrap();
        assert_eq!((page.rows.len(), page.next), (1, Some(6)));
        assert_eq!(parse_fn_caps_page("count=1", &rows).unwrap().next, None);
        for (header, lines) in [
            ("count=2", &rows),
            ("count=1 next=x", &rows),
            ("next=6", &rows),
        ] {
            assert_matches!(parse_fn_caps_page(header, lines), Err(SdkError::Parse(_)));
        }
    }

    // --- map fn ---

    #[test]
    fn map_fn_row_gives_id_kind_signal_pins_in_map_order_and_running() {
        let row = parse_fn_instance_row("  fn=u0 kind=uart tx=GP9 rx=GP10 running=0").unwrap();
        assert_eq!(row.id, "u0");
        assert_eq!(row.kind, FnKind::Uart);
        assert_eq!(
            row.signals,
            [
                FnSignalPin {
                    signal: "tx".into(),
                    pin: 9
                },
                FnSignalPin {
                    signal: "rx".into(),
                    pin: 10
                }
            ]
        );
        assert!(!row.running);
        let servo = parse_fn_instance_row("  fn=servo0 kind=servo out=GP8 running=1").unwrap();
        assert!(servo.running);
        assert_eq!(servo.pin_of("out"), Some(8));
        assert_eq!(servo.pin_of("tx"), None);
    }

    #[test]
    fn map_fn_row_reads_the_stored_settings_and_leaves_absent_keys_unset() {
        let none = parse_fn_instance_row("  fn=u0 kind=uart tx=GP9 rx=GP10 running=0").unwrap();
        assert_eq!(
            (none.autostart, none.period_ns, none.buf),
            (None, None, None)
        );
        let pwm = parse_fn_instance_row(
            "  fn=pwm0 kind=pwm out=GP7 running=1 autostart=1 period_ns=1000",
        )
        .unwrap();
        assert_eq!(
            (pwm.autostart, pwm.period_ns, pwm.buf),
            (Some(true), Some(1000), None)
        );
        let spi = parse_fn_instance_row(
            "  fn=spi0 kind=spi sck=GP2 mosi=GP3 running=0 autostart=0 buf=4",
        )
        .unwrap();
        assert_eq!(
            (spi.autostart, spi.period_ns, spi.buf),
            (Some(false), None, Some(4))
        );
        let uart =
            parse_fn_instance_row("  fn=u1 kind=uart tx=GP12 rx=GP13 running=0 buf=0").unwrap();
        assert_eq!(
            (uart.autostart, uart.period_ns, uart.buf),
            (None, None, Some(0))
        );
        let all = parse_fn_instance_row(
            "  fn=sh0 kind=shift_in_per clk=GP2 running=0 autostart=1 period_ns=15000000 buf=16",
        )
        .unwrap();
        assert_eq!(
            (all.autostart, all.period_ns, all.buf),
            (Some(true), Some(15_000_000), Some(16))
        );
        // A servo that holds a buffer size but no period: only the keys on the row are set.
        let servo = parse_fn_instance_row("  fn=s0 kind=servo out=GP8 running=0 autostart=0 buf=2")
            .unwrap();
        assert_eq!(
            (servo.autostart, servo.period_ns, servo.buf),
            (Some(false), None, Some(2))
        );
    }

    #[test]
    fn map_fn_row_serializes_only_the_settings_the_row_carries() {
        let json = |line: &str| serde_json::to_value(parse_fn_instance_row(line).unwrap()).unwrap();
        let uart = json("  fn=u0 kind=uart tx=GP9 rx=GP10 running=0 buf=0");
        assert_eq!(uart["buf"], 0);
        assert!(uart.get("autostart").is_none() && uart.get("period_ns").is_none());
        let servo = json("  fn=s0 kind=servo out=GP8 running=1 autostart=1 period_ns=0");
        assert_eq!(
            (servo["autostart"].clone(), servo["period_ns"].clone()),
            (true.into(), 0.into())
        );
        assert!(servo.get("buf").is_none());
        let plain = json("  fn=p0 kind=pwm out=GP7 running=0");
        assert!(["autostart", "period_ns", "buf"]
            .iter()
            .all(|k| plain.get(k).is_none()));
        let back: FnInstance = serde_json::from_value(servo).unwrap();
        assert_eq!(
            (back.autostart, back.period_ns, back.buf),
            (Some(true), Some(0), None)
        );
    }

    #[test]
    fn map_fn_row_keeps_a_kind_this_sdk_does_not_know() {
        let row =
            parse_fn_instance_row("  fn=x0 kind=x_unknown out=GP1 sense=GP2 running=0").unwrap();
        assert_eq!(row.kind, FnKind::Unknown("x_unknown".into()));
        assert_eq!(row.signals.len(), 2);
    }

    #[test]
    fn map_fn_row_keeps_a_repeated_signal_once_per_pin() {
        // The firmware prints one `cs=GP<n>` token per chip select of a spi instance.
        let row =
            parse_fn_instance_row("  fn=s0 kind=spi sck=GP2 mosi=GP3 cs=GP5 cs=GP6 running=0")
                .unwrap();
        let cs: Vec<u8> = row
            .signals
            .iter()
            .filter(|s| s.signal == "cs")
            .map(|s| s.pin)
            .collect();
        assert_eq!(cs, [5, 6]);
        assert_eq!(row.pin_of("cs"), Some(5));
    }

    #[test]
    fn map_fn_row_refuses_malformed_rows() {
        for bad in [
            "",
            "fn=u0 kind=uart tx=GP9",
            "fn=u0 kind=uart tx=GP9 running=2",
            "fn=u0 kind=uart tx=GP9 running=",
            "fn=u0 kind=uart tx=9 running=0",
            "fn=u0 kind=uart tx=GP09 running=0",
            "fn=u0 kind=uart tx=GP32 running=0",
            "fn=u0 kind=uart tx=GP9 running=0 running=1",
            "kind=uart fn=u0 tx=GP9 running=0",
            "fn=u0 tx=GP9 running=0",
            "fn=u0 kind=uart tx=GP9 bare running=0",
            "fn=u0 kind=uart tx=GP9 running=0 extra=GP1",
            "fn=u0 kind=uart tx=GP9 running=0 autostart=2",
            "fn=u0 kind=uart tx=GP9 running=0 autostart=",
            "fn=u0 kind=uart tx=GP9 running=0 period_ns=-1",
            "fn=u0 kind=uart tx=GP9 running=0 period_ns=1x",
            "fn=u0 kind=uart tx=GP9 running=0 period_ns=4294967296",
            "fn=u0 kind=uart tx=GP9 running=0 buf=99999999999",
            "fn=u0 kind=uart tx=GP9 running=0 buf=1 buf=2",
            "fn=u0 kind=uart tx=GP9 running=0 buf=1 tx=GP2",
            "fn= kind=uart tx=GP9 running=0",
        ] {
            assert_matches!(
                parse_fn_instance_row(bad),
                Err(SdkError::Parse(_)),
                "{bad:?}"
            );
        }
    }

    #[test]
    fn map_fn_page_header_gives_next_and_checks_the_row_count() {
        let rows = vec!["  fn=servo0 kind=servo out=GP8 running=1".to_string()];
        let page = parse_fn_instance_page("count=1 next=3", &rows).unwrap();
        assert_eq!((page.rows.len(), page.next), (1, Some(3)));
        assert_eq!(parse_fn_instance_page("count=1", &rows).unwrap().next, None);
        assert!(parse_fn_instance_page("count=0", &[])
            .unwrap()
            .rows
            .is_empty());
        for (header, lines) in [
            ("count=2", rows.as_slice()),
            ("count=0", rows.as_slice()),
            ("count=1 next=x", rows.as_slice()),
            ("next=3", rows.as_slice()),
        ] {
            assert_matches!(
                parse_fn_instance_page(header, lines),
                Err(SdkError::Parse(_))
            );
        }
    }

    // --- map usage / commit / stage ---

    #[test]
    fn map_usage_rows_name_the_kind_and_what_is_left() {
        let lines = vec![
            "  kind=spi left=3 buf_used=0 buf_total=192".to_string(),
            "  kind=x_unknown left=8 buf_used=1 buf_total=192".to_string(),
        ];
        let usage = parse_map_usage("count=2", &lines).unwrap();
        assert_eq!(usage[0].kind, FnKind::Spi);
        assert_eq!((usage[0].left, usage[0].buf_total), (3, 192));
        assert_eq!(usage[1].kind, FnKind::Unknown("x_unknown".into()));
        assert_matches!(parse_map_usage("count=3", &lines), Err(SdkError::Parse(_)));
        assert_matches!(
            parse_map_usage(
                "count=1",
                &["kind=spi left=x buf_used=0 buf_total=1".to_string()]
            ),
            Err(SdkError::Parse(_))
        );
    }

    #[test]
    fn map_commit_rows_name_the_instance_and_what_happened() {
        let lines: Vec<String> = ["added", "changed", "unchanged", "removed"]
            .iter()
            .map(|s| format!("  fn=f_{s} state={s}"))
            .collect();
        let changes = parse_map_commit("count=4", &lines).unwrap();
        assert_eq!(changes[0].function, "f_added");
        assert_eq!(
            changes.iter().map(|c| c.change).collect::<Vec<_>>(),
            [
                FnChange::Added,
                FnChange::Changed,
                FnChange::Unchanged,
                FnChange::Removed
            ]
        );
        assert_matches!(
            parse_map_commit("count=1", &["  fn=a state=moved".to_string()]),
            Err(SdkError::Parse(_))
        );
        assert!(parse_map_commit("count=0", &[]).unwrap().is_empty());
    }

    #[test]
    fn map_stage_lines_pack_items_into_rows_and_keep_section_breaks() {
        let lines = map_stage_lines("version=3;[pins];;[fn.pwm0];kind=pwm;pin=GP7").unwrap();
        assert_eq!(
            lines,
            [
                "map stage count=1",
                "map stage row=0 of=1 data=version=3;[pins];;[fn.pwm0];kind=pwm;pin=GP7"
            ]
        );
        // Line breaks are item separators too; a trailing break is dropped.
        let from_file =
            map_stage_lines("version=3\n[pins]\n\n[fn.pwm0]\nkind=pwm\npin=GP7\n").unwrap();
        assert_eq!(from_file, lines);
        // An item is never split: a long draft spreads over several rows.
        let long: String = (0..40)
            .map(|i| format!("GP{i}=dir=in,pull=down,edge=true;"))
            .collect();
        let lines = map_stage_lines(&format!("version=3;[pins];{long}")).unwrap();
        assert!(lines.len() > 3);
        assert_eq!(lines[0], format!("map stage count={}", lines.len() - 1));
        assert!(lines[1..].iter().all(|l| l.len() <= 256));
    }

    #[test]
    fn map_stage_lines_refuse_an_empty_draft_and_oversized_or_control_items() {
        for bad in ["", ";;\n", "version=3;\u{7}x"] {
            assert_matches!(
                map_stage_lines(bad),
                Err(SdkError::InvalidArgument(_)),
                "{bad:?}"
            );
        }
        let huge = "x".repeat(STAGE_ITEM_MAX_BYTES + 1);
        assert_matches!(map_stage_lines(&huge), Err(SdkError::InvalidArgument(_)));
    }

    // --- pwm / servo / clk builders and parsers ---

    #[test]
    fn pwm_set_builds_exactly_the_keys_given() {
        // pfn-pwm.txt: `pwm set led0` with no key is ERR BAD_PARAM; the SDK
        // refuses it without sending (SPEC-P4-INST-011 AC1).
        assert_matches!(
            pwm_set_command("led0", &PwmSet::default()),
            Err(SdkError::InvalidArgument(_))
        );
        let set = PwmSet {
            freq_hz: Some(1000),
            level: Some(PwmLevel::DutyPct(33.3333)),
        };
        assert_eq!(
            pwm_set_command("led0", &set).unwrap(),
            "pwm set led0 freq_hz=1000 duty_pct=33.3333"
        );
        let set = PwmSet {
            freq_hz: None,
            level: Some(PwmLevel::PulseUs(250.0)),
        };
        assert_eq!(
            pwm_set_command("led0", &set).unwrap(),
            "pwm set led0 pulse_us=250"
        );
        let nan = PwmSet {
            freq_hz: None,
            level: Some(PwmLevel::DutyPct(f64::NAN)),
        };
        assert_matches!(
            pwm_set_command("led0", &nan),
            Err(SdkError::InvalidArgument(_))
        );
        assert_matches!(
            pwm_set_command("bad id", &PwmSet::default()),
            Err(SdkError::InvalidArgument(_))
        );
    }

    #[test]
    fn pwm_set_answer_is_strict() {
        let r = parse_pwm_set(
            "requested=33.3333 actual=33.3334 error=0.0001 steps=50000 step_ns=20 freq_hz=1000",
        )
        .unwrap();
        assert_eq!((r.steps, r.step_ns), (50000, 20));
        assert!((r.error - 0.0001).abs() < 1e-12);
        let neg =
            parse_pwm_set("requested=1 actual=0.9 error=-0.1 steps=6 step_ns=33 freq_hz=25000000")
                .unwrap();
        assert!(neg.error < 0.0);
        for bad in [
            "requested=1 actual=1 error=0 steps=1 step_ns=1",
            "requested=x actual=1 error=0 steps=1 step_ns=1 freq_hz=1",
            "requested=1 actual=1 error=0 steps=-1 step_ns=1 freq_hz=1",
            "requested=1 actual=1 error=0 steps=1 step_ns=1 freq_hz=1 extra=1",
            "requested=1e3 actual=1 error=0 steps=1 step_ns=1 freq_hz=1",
        ] {
            assert_matches!(parse_pwm_set(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    #[test]
    fn run_state_answers_running_and_the_value() {
        let s = parse_run_state("pwm state", "running=1 actual=50").unwrap();
        assert_eq!((s.running, s.actual), (true, 50.0));
        assert_matches!(
            parse_run_state("x", "running=2 actual=1"),
            Err(SdkError::Parse(_))
        );
        assert_matches!(parse_run_state("x", "running=1"), Err(SdkError::Parse(_)));
    }

    #[test]
    fn servo_commands_name_the_target_and_the_speed_unit() {
        assert_eq!(
            servo_set_command("pan0", ServoTarget::AngleDeg(90.0)).unwrap(),
            "servo set pan0 angle_deg=90"
        );
        assert_eq!(
            servo_move_command(
                "pan0",
                ServoTarget::PulseUs(1500.0),
                ServoSpeed::UsPerS(100.0)
            )
            .unwrap(),
            "servo move pan0 pulse_us=1500 speed_us_per_s=100"
        );
        assert_eq!(
            servo_move_command(
                "pan0",
                ServoTarget::AngleDeg(90.5),
                ServoSpeed::DegPerS(60.0)
            )
            .unwrap(),
            "servo move pan0 angle_deg=90.5 speed_deg_per_s=60"
        );
        let angle = parse_servo_set("requested=90 actual=90.0 error=0.0 pulse_us=1500").unwrap();
        assert_eq!(angle.pulse_us, Some(1500.0));
        let pulse = parse_servo_set("requested=1500 actual=1500.0 error=0.0").unwrap();
        assert_eq!(pulse.pulse_us, None);
        assert_matches!(
            parse_servo_set("requested=1 actual=1 error=0 pulse_us=x"),
            Err(SdkError::Parse(_))
        );
    }

    #[test]
    fn clk_commands_and_answer() {
        let set = ClkSet {
            freq_hz: Some(12_000_000.0),
            duty_pct: Some(50.0),
            mode: Some(ClkMode::Fractional),
        };
        assert_eq!(
            clk_set_command("clk0", &set).unwrap(),
            "clk set clk0 freq_hz=12000000 duty_pct=50 mode=fractional"
        );
        // pfn-clk.txt: `clk set clk0` with no key is ERR BAD_PARAM; refused
        // without sending (SPEC-P4-INST-011 AC1).
        assert_matches!(
            clk_set_command("clk0", &ClkSet::default()),
            Err(SdkError::InvalidArgument(_))
        );
        let start = ClkStart {
            pulses: Some(10),
            phase_deg: vec![0.0, 90.0],
        };
        assert_eq!(
            clk_start_command(&["clk0", "clk1"], &start).unwrap(),
            "clk start clk0,clk1 pulses=10 phase_deg=0,90"
        );
        assert_eq!(
            clk_start_command(&["cnt0"], &ClkStart::default()).unwrap(),
            "clk start cnt0"
        );
        let r =
            parse_clk_set("requested=32768 actual=32768 error_ppm=-79.35 jitter_cycles=1").unwrap();
        assert_eq!((r.jitter_cycles, r.error_ppm), (1, -79.35));
        assert_matches!(
            parse_clk_set("requested=1 actual=1 error_ppm=0"),
            Err(SdkError::Parse(_))
        );
    }

    // --- shift ---

    #[test]
    fn shift_cfg_builds_only_the_keys_given() {
        assert_eq!(
            shift_cfg_command("keys0", &ShiftCfg::default()).unwrap(),
            "shift cfg keys0"
        );
        let cfg = ShiftCfg {
            bits: Some(16),
            bit_order: Some(ShiftBitOrder::LsbFirst),
            clk_idle: Some(ClockIdle::High),
            sample_edge: Some(SampleEdge::Falling),
            clk_freq_hz: Some(5_000_000),
            preload: Some(false),
            latch_polarity: Some(ActiveLevel::ActiveHigh),
            latch_width_cycles: Some(7),
            latch_to_clock_cycles: Some(60),
            latch_mode: Some(LatchMode::LevelTransparent),
            oe_polarity: Some(ActiveLevel::ActiveLow),
            clear_polarity: Some(ActiveLevel::ActiveHigh),
        };
        assert_eq!(
            shift_cfg_command("leds0", &cfg).unwrap(),
            "shift cfg leds0 bits=16 bit_order=lsb_first clk_idle=high sample_edge=falling \
             clk_freq_hz=5000000 preload=false latch_polarity=active_high latch_width_cycles=7 \
             latch_to_clock_cycles=60 latch_mode=level_transparent oe_polarity=active_low \
             clear_polarity=active_high"
        );
    }

    #[test]
    fn shift_config_answer_with_and_without_the_output_keys() {
        let input = parse_shift_config(
            "bits=16 bit_order=msb_first clk_idle=low sample_edge=rising clk_freq_hz=5000000 \
             actual_hz=5000000 preload=true latch_polarity=active_low latch_width_cycles=15 \
             latch_to_clock_cycles=19",
        )
        .unwrap();
        assert_eq!(
            (input.bits, input.preload, input.latch_mode),
            (16, true, None)
        );
        let output = parse_shift_config(
            "bits=8 bit_order=msb_first clk_idle=low sample_edge=rising clk_freq_hz=1000000 \
             actual_hz=1000000 preload=true latch_polarity=active_high latch_mode=pulse_after \
             oe_polarity=active_low clear_polarity=active_high latch_width_cycles=15 \
             latch_to_clock_cycles=15",
        )
        .unwrap();
        assert_eq!(output.latch_mode, Some(LatchMode::PulseAfter));
        assert_eq!(output.clear_polarity, Some(ActiveLevel::ActiveHigh));
        assert_matches!(
            parse_shift_config(
                "bits=8 bit_order=sideways clk_idle=low sample_edge=rising clk_freq_hz=1 \
                 actual_hz=1 preload=true latch_polarity=active_low latch_width_cycles=1 \
                 latch_to_clock_cycles=1"
            ),
            Err(SdkError::Parse(_))
        );
        assert_matches!(parse_shift_config("bits=8"), Err(SdkError::Parse(_)));
    }

    #[test]
    fn shift_value_answer_reads_the_hex_and_the_source() {
        let v = parse_shift_value("bits=16 value=0xABCD").unwrap();
        assert_eq!((v.bits, v.value, v.shadow), (16, vec![0xab, 0xcd], false));
        let shadow = parse_shift_value("bits=12 value=0xABC source=shadow").unwrap();
        assert_eq!((shadow.value, shadow.shadow), (vec![0x0a, 0xbc], true));
        for bad in [
            "bits=16 value=ABCD",
            "bits=16 value=0xABCD source=pins",
            "bits=16",
            "value=0x1",
        ] {
            assert_matches!(parse_shift_value(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    #[test]
    fn shift_set_start_and_read() {
        assert_eq!(
            shift_set_command("leds0", Some(16), &[0xab, 0xcd]).unwrap(),
            "shift set leds0 bits=16 value=0xABCD"
        );
        assert_eq!(
            shift_set_command("leds0", None, &[0x3c]).unwrap(),
            "shift set leds0 value=0x3C"
        );
        assert_matches!(
            shift_set_command("leds0", None, &[]),
            Err(SdkError::InvalidArgument(_))
        );
        let start = ShiftStart {
            period_us: Some(1000),
            notify_on_change: Some(true),
            stable_reads: Some(2),
        };
        assert_eq!(
            shift_start_command("keyp", &start).unwrap(),
            "shift start keyp period_us=1000 notify_on_change=true stable_reads=2"
        );
        assert_eq!(
            shift_start_command("keyp", &ShiftStart::default()).unwrap(),
            "shift start keyp"
        );

        let rows = vec![
            "  bits=16 value=0xABCD t=150000 k=0".to_string(),
            "  bits=16 value=0xABCD t=300000 k=2".to_string(),
        ];
        let read = parse_shift_read("count=2 overflow=1", &rows).unwrap();
        assert_eq!(
            (read.overflow, read.fault_hw, read.samples.len()),
            (1, false, 2)
        );
        assert_eq!(
            (read.samples[1].ticks, read.samples[1].period),
            (300_000, 2)
        );
        let faulted = parse_shift_read("count=0 overflow=0 fault=hw", &[]).unwrap();
        assert!(faulted.fault_hw);
        for (header, lines) in [
            ("count=2 overflow=0", &rows[..1]),
            ("count=0 overflow=0 fault=soft", &rows[..0]),
            ("count=1", &rows[..1]),
        ] {
            assert_matches!(parse_shift_read(header, lines), Err(SdkError::Parse(_)));
        }
    }

    #[test]
    fn shift_set_sends_no_more_digits_than_the_width_needs() {
        // The firmware takes at most ceil(bits / 4) digits: the whole-byte padding of the
        // caller's bytes goes (`pfn-shift` 'exactly ceil(n/4)').
        for (bits, value, text) in [
            (12, &[0x0a, 0xbc][..], "0xABC"),
            (1, &[0x01][..], "0x1"),
            (4, &[0x05][..], "0x5"),
            (9, &[0x01, 0xff][..], "0x1FF"),
            (20, &[0x0a, 0xbc, 0xde][..], "0xABCDE"),
            (8, &[0x00, 0xff][..], "0xFF"),
            (16, &[0x00, 0x0a][..], "0x000A"),
            (8, &[0x00][..], "0x00"),
        ] {
            assert_eq!(
                shift_set_command("sh0", Some(bits), value).unwrap(),
                format!("shift set sh0 bits={bits} value={text}"),
                "{bits} bits"
            );
        }
        // A bit above the width stays in the line: the device refuses it, the SDK does not
        // hide it.
        assert_eq!(
            shift_set_command("sh0", Some(8), &[0x01, 0xff]).unwrap(),
            "shift set sh0 bits=8 value=0x1FF"
        );
        // Without a width the digits are the caller's.
        assert_eq!(
            shift_set_command("sh0", None, &[0x0a, 0xbc]).unwrap(),
            "shift set sh0 value=0x0ABC"
        );
    }

    #[test]
    fn shift_set_matches_the_cross_language_table() {
        // sdk/conformance/shift-set.json is shared with the TypeScript, C# and Python SDK
        // tests: the same width and bytes make the same line.
        let path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../conformance/shift-set.json");
        let table: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let cases = table["cases"].as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let bits = case["bits"]
                .as_u64()
                .map(|b| u16::try_from(b).expect("width fits u16"));
            let hex = case["value"].as_str().unwrap();
            let bytes: Vec<u8> = (0..hex.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
                .collect();
            assert_eq!(
                shift_set_command("sh0", bits, &bytes).unwrap(),
                case["command"].as_str().unwrap(),
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn shift_change_event() {
        let ev = parse_shift_change("fn=keyp value=0xABC9 changed=0x0004 t=900000").unwrap();
        assert_eq!(ev.function, "keyp");
        assert_eq!(
            (ev.value, ev.changed, ev.ticks),
            (vec![0xab, 0xc9], vec![0x00, 0x04], 900_000)
        );
        for bad in [
            "fn=keyp value=0xAB changed=0x01",
            "fn=keyp value=AB changed=0x01 t=1",
            "value=0xAB changed=0x01 t=1",
        ] {
            assert_matches!(parse_shift_change(bad), Err(SdkError::Parse(_)), "{bad}");
        }
        assert_eq!(
            parse_fn_only_event("CLK_DONE event", "fn=cnt0").unwrap(),
            "cnt0"
        );
        assert_matches!(
            parse_fn_only_event("CLK_DONE event", ""),
            Err(SdkError::Parse(_))
        );
        assert_matches!(
            parse_fn_only_event("CLK_DONE event", "fn=a extra=1"),
            Err(SdkError::Parse(_))
        );
    }

    // --- caps fn over a connection ---

    use crate::testutil::{pong_for, FakeDevice};
    use crate::transport::Transport;
    use std::time::Duration;

    /// A connection to a device that answers `caps fn` through `pages`.
    fn connect(
        pages: impl Fn(&str) -> Option<Vec<String>> + Send + 'static,
    ) -> (Connection, FakeDevice) {
        let (reader, writer, device) = FakeDevice::spawn(move |cmd| {
            if cmd == "version" {
                return vec!["OK fw=0.1.3 proto=2".to_string()];
            }
            if let Some(pong) = pong_for(cmd) {
                return pong;
            }
            pages(cmd).unwrap_or_else(|| vec!["ERR UNKNOWN_CMD".to_string()])
        });
        let mut transport = Transport::from_io(Box::new(reader), Box::new(writer));
        transport.set_timeout(Duration::from_millis(500));
        (
            Connection::establish(transport, "fake".into()).expect("open"),
            device,
        )
    }

    /// The response lines the golden file records for the `n`-th request
    /// `request` (header first, then the rows).
    fn golden_response(file: &str, request: &str, n: usize) -> Vec<String> {
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../protocol/golden")
            .join(format!("{file}.txt"));
        let text = std::fs::read_to_string(&path).expect("golden file");
        let lines: Vec<&str> = text.lines().collect();
        let at = lines
            .iter()
            .enumerate()
            .filter(|(_, l)| **l == format!("> {request}"))
            .nth(n)
            .expect("request in the golden file")
            .0;
        lines[at + 1..]
            .iter()
            .take_while(|l| l.starts_with("< "))
            .map(|l| l[2..].to_string())
            .collect()
    }

    #[test]
    fn caps_fn_follows_next_through_the_pages_to_all_ten_kinds() {
        let first = golden_response("map-v3", "caps fn", 0);
        let second = golden_response("map-v3", "caps fn 6", 0);
        let (mut conn, device) = connect(move |cmd| match cmd {
            "caps fn" => Some(first.clone()),
            "caps fn 6" => Some(second.clone()),
            _ => None,
        });
        let rows = conn.caps_fn().unwrap();
        let kinds: Vec<FnKind> = rows.iter().map(|r| r.kind.clone()).collect();
        assert_eq!(kinds, FnKind::KNOWN);
        assert_eq!(&device.commands()[1..], ["caps fn", "caps fn 6"]);
        // The kind-specific limits survive, in wire order.
        assert_eq!(rows[0].limit("burst_buf"), Some("8192"));
        assert_eq!(rows[4].limit_f64("freq_hz_min"), Some(0.5));
        assert_eq!(rows[9].limit("baud_max"), Some("1000000"));
    }

    #[test]
    fn caps_fn_returns_a_kind_it_does_not_know_as_unknown() {
        // pfn-sim.txt `~ build unknown_kind`: the second page ends with a
        // kind no host knows.
        let first = golden_response("pfn-sim", "caps fn", 0);
        let second = golden_response("pfn-sim", "caps fn 6", 0);
        let (mut conn, _device) = connect(move |cmd| match cmd {
            "caps fn" => Some(first.clone()),
            "caps fn 6" => Some(second.clone()),
            _ => None,
        });
        let rows = conn.caps_fn().unwrap();
        assert_eq!(rows.len(), 11);
        assert_eq!(rows[10].kind, FnKind::Unknown("x_unknown".into()));
        assert_eq!(rows[10].signals, ["out", "sense"]);
        assert_eq!(rows[10].limit("range_max"), Some("1000"));
        assert!(rows[..10].iter().all(|r| r.kind.is_known()));
    }

    #[test]
    fn caps_fn_page_past_the_last_kind_is_a_bad_param() {
        let (mut conn, _device) =
            connect(|cmd| (cmd == "caps fn 10").then(|| vec!["ERR BAD_PARAM".into()]));
        assert_matches!(
            conn.caps_fn_page(Some(10)),
            Err(SdkError::BadParam { function: None })
        );
    }

    #[test]
    fn caps_fn_stops_a_device_whose_pages_do_not_move_forward() {
        let row = "  kind=spi ver=1 signals=sck pins=0x1 safety=n/a time=none";
        // `next=` that points back to the page it answers.
        let (mut conn, _device) = connect(move |cmd| match cmd {
            "caps fn" => Some(vec!["OK count=1 next=2".into(), row.into()]),
            "caps fn 2" => Some(vec!["OK count=1 next=2".into(), row.into()]),
            _ => None,
        });
        assert_matches!(conn.caps_fn(), Err(SdkError::Parse(m)) if m.contains("next=2"));
        // A device that pages forever is cut off.
        let (mut conn, _device) = connect(move |cmd| {
            let from: u32 = cmd
                .strip_prefix("caps fn ")
                .map_or(0, |n| n.parse().expect("number"));
            Some(vec![format!("OK count=1 next={}", from + 1), row.into()])
        });
        assert_matches!(conn.caps_fn(), Err(SdkError::Parse(m)) if m.contains("pages"));
    }

    #[test]
    fn map_fn_asks_for_the_first_page_and_types_every_row() {
        let page = golden_response("map-v3", "map fn", 1);
        let (mut conn, device) = connect(move |cmd| (cmd == "map fn").then(|| page.clone()));
        let rows = conn.map_fn().unwrap();
        let ids: Vec<&str> = rows.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["pwm0", "uart0", "servo0"]);
        assert_eq!(rows[1].kind, FnKind::Uart);
        assert_eq!(rows[1].pin_of("rx"), Some(10));
        assert_eq!(
            rows.iter().map(|r| r.running).collect::<Vec<_>>(),
            [false, false, true]
        );
        assert_eq!(&device.commands()[1..], ["map fn"]);
        // The stored settings of the golden rows: each key only where the row has it.
        let settings: Vec<_> = rows
            .iter()
            .map(|r| (r.autostart, r.period_ns, r.buf))
            .collect();
        assert_eq!(
            settings,
            [
                (Some(false), Some(0), None),
                (None, None, Some(0)),
                (Some(true), Some(0), None)
            ]
        );
    }

    #[test]
    fn map_fn_with_no_instance_is_an_empty_list() {
        let (mut conn, _device) =
            connect(|cmd| (cmd == "map fn").then(|| vec!["OK count=0".to_string()]));
        assert!(conn.map_fn().unwrap().is_empty());
    }

    #[test]
    fn map_fn_follows_next_through_the_pages() {
        let row = |id: &str| format!("  fn={id} kind=pwm out=GP7 running=0");
        let (mut conn, device) = connect(move |cmd| match cmd {
            "map fn" => Some(vec!["OK count=1 next=1".into(), row("a")]),
            "map fn 1" => Some(vec!["OK count=1 next=2".into(), row("b")]),
            "map fn 2" => Some(vec!["OK count=1".into(), row("c")]),
            _ => None,
        });
        let ids: Vec<String> = conn.map_fn().unwrap().into_iter().map(|r| r.id).collect();
        assert_eq!(ids, ["a", "b", "c"]);
        assert_eq!(&device.commands()[1..], ["map fn", "map fn 1", "map fn 2"]);
    }

    #[test]
    fn map_fn_page_from_past_the_last_instance_is_a_bad_param() {
        let page = golden_response("map-v3", "map fn 2", 0);
        let (mut conn, _device) = connect(move |cmd| match cmd {
            "map fn 2" => Some(page.clone()),
            "map fn 3" => Some(vec!["ERR BAD_PARAM".into()]),
            _ => None,
        });
        assert_eq!(conn.map_fn_page(Some(2)).unwrap().rows.len(), 1);
        assert_matches!(
            conn.map_fn_page(Some(3)),
            Err(SdkError::BadParam { function: None })
        );
    }

    #[test]
    fn map_fn_stops_a_device_whose_pages_do_not_move_forward() {
        let row = "  fn=a kind=pwm out=GP7 running=0";
        let (mut conn, _device) = connect(move |cmd| match cmd {
            "map fn" => Some(vec!["OK count=1 next=2".into(), row.into()]),
            "map fn 2" => Some(vec!["OK count=1 next=2".into(), row.into()]),
            _ => None,
        });
        assert_matches!(conn.map_fn(), Err(SdkError::Parse(m)) if m.contains("next=2"));
        let (mut conn, _device) = connect(move |cmd| {
            let from: u32 = cmd
                .strip_prefix("map fn ")
                .map_or(0, |n| n.parse().expect("number"));
            Some(vec![format!("OK count=1 next={}", from + 1), row.into()])
        });
        assert_matches!(conn.map_fn(), Err(SdkError::Parse(m)) if m.contains("pages"));
    }

    #[test]
    fn map_commit_and_usage_over_a_connection() {
        let usage = golden_response("map-v3", "map usage", 0);
        let (mut conn, device) = connect(move |cmd| match cmd {
            "map usage" => Some(usage.clone()),
            "map commit force" => Some(vec![
                "OK count=2".into(),
                "  fn=servo0 state=changed".into(),
                "  fn=pwm1 state=removed".into(),
            ]),
            "map check" => Some(vec!["OK count=0".into()]),
            "map commit" => Some(vec!["ERR BUSY fn=servo0".into()]),
            _ => None,
        });
        let rows = conn.map_usage().unwrap();
        assert_eq!(rows.len(), 10);
        assert_eq!((rows[0].kind.clone(), rows[0].left), (FnKind::Spi, 3));
        conn.map_check().unwrap();
        assert_matches!(
            conn.map_commit(false),
            Err(SdkError::Busy { function: Some(f), free: None }) if f == "servo0"
        );
        let changes = conn.map_commit(true).unwrap();
        assert_eq!(changes[0].change, FnChange::Changed);
        assert_eq!(changes[1].function, "pwm1");
        assert_eq!(
            &device.commands()[1..],
            ["map usage", "map check", "map commit", "map commit force"]
        );
    }

    #[test]
    fn map_stage_sends_the_count_and_every_row() {
        let (mut conn, device) =
            connect(|cmd| cmd.starts_with("map stage").then(|| vec!["OK".to_string()]));
        conn.map_stage("version=3;[pins];;[fn.pwm0];kind=pwm;pin=GP7")
            .unwrap();
        assert_eq!(
            &device.commands()[1..],
            [
                "map stage count=1",
                "map stage row=0 of=1 data=version=3;[pins];;[fn.pwm0];kind=pwm;pin=GP7"
            ]
        );
        // A refused draft sends nothing.
        assert_matches!(conn.map_stage(""), Err(SdkError::InvalidArgument(_)));
        assert_eq!(device.commands().len(), 3);
    }

    /// The golden transcript's requests, in order.
    fn golden_requests(file: &str) -> Vec<String> {
        let path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../protocol/golden")
            .join(format!("{file}.txt"));
        std::fs::read_to_string(path)
            .expect("golden file")
            .lines()
            .filter_map(|l| l.strip_prefix("> ").map(str::to_string))
            .collect()
    }

    const PWM_TOML: &str = "version = 3\n[pins]\n[fn.pwm0]\nkind = \"pwm\"\npin = \"GP7\"\n";

    /// A device that answers the map draft sequence like the golden one.
    fn map_device(
        check: Vec<String>,
        commit: Vec<String>,
    ) -> impl Fn(&str) -> Option<Vec<String>> + Send + 'static {
        move |cmd| match cmd {
            c if c.starts_with("map stage") => Some(vec!["OK".to_string()]),
            "map check" => Some(check.clone()),
            c if c.starts_with("map commit") => Some(commit.clone()),
            _ => None,
        }
    }

    fn sent(device: &FakeDevice) -> Vec<String> {
        device.commands()[1..].to_vec()
    }

    #[test]
    fn apply_map_sends_stage_check_commit_as_the_golden_transcript_does() {
        let (mut conn, device) = connect(map_device(
            golden_response("map-v3", "map check", 0),
            // The second `map commit` of the transcript: a new instance, `added`.
            golden_response("map-v3", "map commit", 1),
        ));
        let doc = config::parse_map(PWM_TOML, "m.toml").unwrap();
        let changes = conn.apply_map(&doc, false).unwrap();
        assert_eq!(
            changes,
            [MapChange {
                function: "pwm0".into(),
                change: FnChange::Added
            }]
        );
        let commands = sent(&device);
        assert_eq!(
            commands,
            [
                "map stage count=1",
                "map stage row=0 of=1 data=version=3;[pins];;[fn.pwm0];kind=pwm;pin=GP7",
                "map check",
                "map commit"
            ]
        );
        assert!(commands.iter().all(|c| !c.starts_with("map set")));
        // Every request is in the golden transcript.
        let golden = golden_requests("map-v3");
        for c in &commands {
            assert!(golden.contains(c), "{c}");
        }
    }

    #[test]
    fn apply_map_of_a_map_without_instances_stages_a_counted_draft() {
        let (mut conn, device) = connect(map_device(
            vec!["OK count=0".into()],
            vec!["OK count=0".into()],
        ));
        let doc = config::parse_map("version = 3\n", "m.toml").unwrap();
        assert!(conn.apply_map(&doc, false).unwrap().is_empty());
        assert_eq!(
            &sent(&device)[..2],
            [
                "map stage count=1",
                "map stage row=0 of=1 data=version=3;[pins]"
            ]
        );
    }

    #[test]
    fn apply_map_stops_at_a_failed_check_and_keeps_its_lines() {
        let (mut conn, device) = connect(map_device(
            vec!["ERR BAD_MAP count=1".into(), "  pin=7 owner=fn.pwm0".into()],
            vec!["OK count=0".into()],
        ));
        let doc = config::parse_map(PWM_TOML, "m.toml").unwrap();
        match conn.apply_map(&doc, false) {
            Err(SdkError::BadMap { details, .. }) => assert_eq!(details.len(), 1),
            other => panic!("{other:?}"),
        }
        assert_eq!(sent(&device).last().unwrap(), "map check");
    }

    #[test]
    fn apply_map_reports_a_busy_instance_and_never_forces_on_its_own() {
        let (mut conn, device) = connect(map_device(
            vec!["OK count=0".into()],
            vec!["ERR BUSY fn=pwm0".into()],
        ));
        let doc = config::parse_map(PWM_TOML, "m.toml").unwrap();
        assert_matches!(
            conn.apply_map(&doc, false),
            Err(SdkError::Busy { function: Some(f), .. }) if f == "pwm0"
        );
        assert!(!sent(&device).iter().any(|c| c == "map commit force"));
        // The scripted device answers BUSY to every commit; only the wire matters here.
        assert_matches!(conn.apply_map(&doc, true), Err(SdkError::Busy { .. }));
        assert_eq!(sent(&device).last().unwrap(), "map commit force");
    }

    #[test]
    fn apply_map_stops_at_a_refused_row() {
        // A draft of several rows; the device refuses row 1.
        let mut toml = String::from("version = 3\n");
        for i in 0..12 {
            toml.push_str(&format!(
                "[fn.f{i}]\nkind = \"pwm\"\npin = \"GP{i}\"\nlabel = \"{}\"\n",
                "x".repeat(30)
            ));
        }
        let doc = config::parse_map(&toml, "m.toml").unwrap();
        let (mut conn, device) = connect(|cmd| match cmd {
            c if c.starts_with("map stage row=1 ") => Some(vec!["ERR BAD_PARAM".to_string()]),
            c if c.starts_with("map stage") => Some(vec!["OK".to_string()]),
            _ => None,
        });
        assert_matches!(conn.apply_map(&doc, false), Err(SdkError::BadParam { .. }));
        let commands = sent(&device);
        assert!(commands.last().unwrap().starts_with("map stage row=1 "));
        assert!(commands.iter().all(|c| c.starts_with("map stage")));
    }

    #[test]
    fn apply_map_sends_nothing_for_a_document_that_has_no_draft() {
        let (mut conn, device) = connect(|_| None);
        let doc = config::parse_map(
            "version = 3\n[fn.p]\nkind = \"pwm\"\nlabel = \"a;b\"\n",
            "m.toml",
        )
        .unwrap();
        assert_matches!(
            conn.apply_map(&doc, false),
            Err(SdkError::InvalidArgument(_))
        );
        assert!(sent(&device).is_empty());
    }

    #[test]
    fn map_load_applies_a_v3_file_and_sends_nothing_for_a_v2_file() {
        let dir = std::env::temp_dir().join(format!("tcapi-map-load-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let v3 = dir.join("v3.toml");
        let v2 = dir.join("v2.toml");
        std::fs::write(&v3, PWM_TOML).unwrap();
        std::fs::write(&v2, PWM_TOML.replace("version = 3", "version = 2")).unwrap();
        let (mut conn, device) = connect(map_device(
            vec!["OK count=0".into()],
            vec!["OK count=1".into(), "  fn=pwm0 state=added".into()],
        ));
        assert_matches!(conn.map_load(&v2, false), Err(SdkError::Parse(m))
            if m.contains("v2.toml:1: unsupported version: expected 3, got 2"));
        assert_matches!(
            conn.map_load(&dir.join("none.toml"), false),
            Err(SdkError::Io(_))
        );
        assert!(sent(&device).is_empty(), "{:?}", sent(&device));
        assert_eq!(conn.map_load(&v3, false).unwrap().len(), 1);
        assert_eq!(sent(&device).len(), 4);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn map_check_that_reports_issues_with_ok_is_a_protocol_violation() {
        let (mut conn, _device) = connect(|cmd| {
            (cmd == "map check")
                .then(|| vec!["OK count=1".to_string(), "  pin=7 owner=dio".to_string()])
        });
        assert_matches!(conn.map_check(), Err(SdkError::Parse(_)));
    }
}
