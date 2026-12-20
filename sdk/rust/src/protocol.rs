//! Command builders and typed response parsers for the v2 CDC text protocol.
//!
//! All functions here are pure (no I/O) so every parser can be unit-tested
//! without a device. Transport-level framing (line reads, counted reads)
//! lives in [`crate::transport`].
//!
//! Parsers are strict (R-P6): a response must carry exactly the documented
//! keys, no more and no fewer, and numbers must be in range. Anything else is
//! an [`SdkError::Parse`], never a silently defaulted value.

use crate::error::{Result, SdkError};
use crate::stream::TsBlock;
use crate::types::{
    check_dio_mask, Capabilities, EdgeMode, FailsafeCause, IoState, MapView, Pads, PatternMode,
    PatternState, PatternStatus, PatternStep, PinMap, PushEvent, ResetCause, ResetInfo,
    SafetyState, StartDropReason, SyncServo, SyncStart, SyncStatus, TimeKind, TimestampEvent,
    TsStatus, VersionInfo, MAX_EXCLUSIVE_GROUPS, WDOG_MAX_MS, WDOG_MIN_MS,
};

/// Longest request line the device accepts, excluding the CR/LF terminator
/// (R-T1).
pub const MAX_LINE_BYTES: usize = 256;

/// A single response line, classified.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Response {
    /// `OK [data]` — data is everything after `OK ` (empty for bare `OK`).
    Ok(String),
    /// `ERR <code>` — code is everything after `ERR `.
    Err(String),
    /// `! <event>` — event is everything after `! `.
    Push(String),
}

impl Response {
    /// Extract the data of an `OK` response, mapping `ERR` codes to typed
    /// errors. A push line here is a routing bug, reported as a parse error.
    pub fn ok_data(self) -> Result<String> {
        match self {
            Response::Ok(data) => Ok(data),
            Response::Err(code) => Err(SdkError::from_error_code(&code)),
            Response::Push(ev) => Err(SdkError::Parse(format!(
                "unexpected push event in response position: ! {ev}"
            ))),
        }
    }
}

/// Classify one response line. Trailing CR/LF is tolerated.
pub fn parse_response(line: &str) -> Result<Response> {
    let line = line.trim_end_matches(['\r', '\n']);
    if let Some(rest) = line.strip_prefix("OK") {
        if rest.is_empty() {
            return Ok(Response::Ok(String::new()));
        }
        if let Some(data) = rest.strip_prefix(' ') {
            return Ok(Response::Ok(data.to_string()));
        }
        // e.g. "OKAY" — not an OK response
    } else if let Some(rest) = line.strip_prefix("ERR ") {
        return Ok(Response::Err(rest.to_string()));
    } else if let Some(rest) = line.strip_prefix("! ") {
        return Ok(Response::Push(rest.to_string()));
    }
    Err(SdkError::Parse(format!("unexpected response line: {line}")))
}

/// Extract `count=N` from the header of a counted multi-line response
/// (`ts get`, `help`).
pub fn parse_count_field(ok_data: &str) -> Result<u64> {
    let value = ok_data
        .split_whitespace()
        .find_map(|part| part.strip_prefix("count="))
        .ok_or_else(|| SdkError::Parse(format!("missing count= field: {ok_data}")))?;
    // Digits only, like `Fields::dec`: no sign, no radix prefix.
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err(SdkError::Parse(format!("invalid count= value: {ok_data}")));
    }
    value
        .parse()
        .map_err(|_| SdkError::Parse(format!("invalid count= value: {ok_data}")))
}

// --- key=value field parsing ---

/// Parse a number given as decimal or `0x` hex. Digits only: no sign, no
/// whitespace, no empty digit string.
pub(crate) fn parse_u32_hex_or_dec(s: &str) -> Result<u32> {
    let invalid = |what: &str| SdkError::Parse(format!("invalid {what}: {s}"));
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        if hex.is_empty() || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(invalid("hex"));
        }
        u32::from_str_radix(hex, 16).map_err(|_| invalid("hex"))
    } else {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            return Err(invalid("number"));
        }
        s.parse().map_err(|_| invalid("number"))
    }
}

/// The value of the first `key=value` token of `data` named `key`.
fn token_value<'a>(data: &'a str, key: &str) -> Option<&'a str> {
    data.split_whitespace()
        .find_map(|token| token.split_once('=').filter(|(k, _)| *k == key))
        .map(|(_, v)| v)
}

/// The `key=value` fields of one response, checked against the exact key set
/// the protocol documents for it.
pub(crate) struct Fields<'a> {
    ctx: &'static str,
    data: &'a str,
    pairs: Vec<(&'a str, &'a str)>,
}

impl<'a> Fields<'a> {
    /// Split `data` into `key=value` tokens. Every key in `keys` must be
    /// present exactly once and no other key may appear (order is free).
    pub(crate) fn parse(ctx: &'static str, data: &'a str, keys: &[&str]) -> Result<Self> {
        Self::parse_with_optional(ctx, data, keys, &[])
    }

    /// Like [`Fields::parse`], and the keys in `optional` may also appear
    /// (at most once). Read them with [`Fields::opt`].
    pub(crate) fn parse_with_optional(
        ctx: &'static str,
        data: &'a str,
        keys: &[&str],
        optional: &[&str],
    ) -> Result<Self> {
        let err = |msg: String| SdkError::Parse(format!("{msg} in {ctx}: {data}"));
        let mut pairs: Vec<(&str, &str)> = Vec::with_capacity(keys.len() + optional.len());
        for token in data.split_whitespace() {
            let (key, value) = token
                .split_once('=')
                .ok_or_else(|| err(format!("token without '=' ({token})")))?;
            if !keys.contains(&key) && !optional.contains(&key) {
                return Err(err(format!("unexpected key {key}=")));
            }
            if pairs.iter().any(|(k, _)| *k == key) {
                return Err(err(format!("duplicate key {key}=")));
            }
            pairs.push((key, value));
        }
        if let Some(missing) = keys.iter().find(|k| !pairs.iter().any(|(pk, _)| pk == *k)) {
            return Err(err(format!("missing {missing}= field")));
        }
        Ok(Self { ctx, data, pairs })
    }

    pub(crate) fn raw(&self, key: &str) -> Result<&'a str> {
        self.pairs
            .iter()
            .find(|(k, _)| *k == key)
            .map(|(_, v)| *v)
            .ok_or_else(|| self.invalid(key))
    }

    /// The value of an optional key, `None` when it is absent.
    pub(crate) fn opt(&self, key: &str) -> Option<&'a str> {
        self.pairs.iter().find(|(k, _)| *k == key).map(|(_, v)| *v)
    }

    pub(crate) fn invalid(&self, key: &str) -> SdkError {
        SdkError::Parse(format!(
            "invalid {key}= value in {}: {}",
            self.ctx, self.data
        ))
    }

    /// Plain decimal integer.
    pub(crate) fn dec<T: std::str::FromStr>(&self, key: &str) -> Result<T> {
        self.dec_of(key, self.raw(key)?)
    }

    /// Plain decimal integer of the value `raw` read for `key`.
    pub(crate) fn dec_of<T: std::str::FromStr>(&self, key: &str, raw: &str) -> Result<T> {
        if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
            return Err(self.invalid(key));
        }
        raw.parse().map_err(|_| self.invalid(key))
    }

    /// Signed decimal integer (`-8`, `+3`, `5`).
    pub(crate) fn signed(&self, key: &str) -> Result<i64> {
        let raw = self.raw(key)?;
        let digits = raw.strip_prefix(['+', '-']).unwrap_or(raw);
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return Err(self.invalid(key));
        }
        raw.parse().map_err(|_| self.invalid(key))
    }

    /// A decimal number with an optional fraction (`1500`, `1500.0`,
    /// `-38461.54`); no exponent, no `inf`, no `nan`.
    pub(crate) fn number(&self, key: &str) -> Result<f64> {
        self.number_of(key, self.raw(key)?)
    }

    /// The decimal number in `raw`, read for `key`.
    pub(crate) fn number_of(&self, key: &str, raw: &str) -> Result<f64> {
        let body = raw.strip_prefix(['+', '-']).unwrap_or(raw);
        let (int, frac) = body.split_once('.').unwrap_or((body, "0"));
        let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
        if !digits(int) || !digits(frac) {
            return Err(self.invalid(key));
        }
        raw.parse().map_err(|_| self.invalid(key))
    }

    /// Mask or bit value: `0x` hex (canonical) or decimal.
    pub(crate) fn mask(&self, key: &str) -> Result<u32> {
        parse_u32_hex_or_dec(self.raw(key)?).map_err(|_| self.invalid(key))
    }

    pub(crate) fn u8_mask(&self, key: &str) -> Result<u8> {
        u8::try_from(self.mask(key)?).map_err(|_| self.invalid(key))
    }

    /// `0` or `1`.
    pub(crate) fn flag(&self, key: &str) -> Result<bool> {
        match self.raw(key)? {
            "0" => Ok(false),
            "1" => Ok(true),
            _ => Err(self.invalid(key)),
        }
    }

    /// `true` or `false`.
    pub(crate) fn boolean(&self, key: &str) -> Result<bool> {
        match self.raw(key)? {
            "true" => Ok(true),
            "false" => Ok(false),
            _ => Err(self.invalid(key)),
        }
    }

    /// Hex digits, an even number of them (`data=aabbcc`), as bytes.
    pub(crate) fn hex_bytes(&self, key: &str) -> Result<Vec<u8>> {
        hex::decode(self.raw(key)?).map_err(|_| self.invalid(key))
    }
}

// --- version ---

/// Parse `fw=0.1.3 proto=2`.
///
/// The protocol number is returned as reported; callers decide whether it is
/// supported (see [`crate::types::PROTO_VERSION`]).
pub fn parse_version(data: &str) -> Result<VersionInfo> {
    let f = Fields::parse("version", data, &["fw", "proto"])?;
    let fw = f.raw("fw")?;
    let nums: Vec<&str> = fw.split('.').collect();
    let part = |s: &str| -> Result<u8> {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            return Err(f.invalid("fw"));
        }
        s.parse().map_err(|_| f.invalid("fw"))
    };
    let [major, minor, patch] = nums.as_slice() else {
        return Err(f.invalid("fw"));
    };
    Ok(VersionInfo {
        major: part(major)?,
        minor: part(minor)?,
        patch: part(patch)?,
        protocol_version: f.dec("proto")?,
    })
}

// --- caps ---

/// Parse `dio=25 out=2 in=23 tick_hz=150000000 pattern_tick_hz=5000000
/// pattern=256 ring=16384 sync_period_min=1000 sync_period_max=1500000000
/// feat=0x000001ff evbuf=16384 warp_max=1500000000`.
///
/// A `caps` answer without `tick_hz` is the old wire (HOST-013) and fails
/// with [`SdkError::OldWire`], checked before the strict key set so that the
/// old keys (`ts_res_ns`, `tick_ns`, `ts_res=`) are not reported as a
/// malformed line.
pub fn parse_caps(data: &str) -> Result<Capabilities> {
    if token_value(data, "tick_hz").is_none() {
        return Err(SdkError::OldWire(format!(
            "`caps` has no tick_hz= (the old wire reports ts_res_ns / tick_ns): {data}"
        )));
    }
    let f = Fields::parse(
        "caps",
        data,
        &[
            "dio",
            "out",
            "in",
            "tick_hz",
            "pattern_tick_hz",
            "pattern",
            "ring",
            "sync_period_min",
            "sync_period_max",
            "feat",
            "evbuf",
            "warp_max",
        ],
    )?;
    Ok(Capabilities {
        dio: f.dec("dio")?,
        out: f.dec("out")?,
        r#in: f.dec("in")?,
        tick_hz: f.dec("tick_hz")?,
        pattern_tick_hz: f.dec("pattern_tick_hz")?,
        pattern_max: f.dec("pattern")?,
        ring: f.dec("ring")?,
        sync_period_min: f.dec("sync_period_min")?,
        sync_period_max: f.dec("sync_period_max")?,
        features: f.mask("feat")?,
        evbuf: f.dec("evbuf")?,
        warp_max: f.dec("warp_max")?,
    })
}

// --- info / devnum / ping ---

/// Parse `uid=0123456789ABCDEF devnum=42`. devnum 255 (unassigned) maps to
/// `None`.
pub fn parse_info(data: &str) -> Result<(String, Option<u8>)> {
    let f = Fields::parse("info", data, &["uid", "devnum"])?;
    let uid = f.raw("uid")?;
    if uid.len() != 16 || !uid.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(f.invalid("uid"));
    }
    let devnum: u8 = f.dec("devnum")?;
    Ok((uid.to_string(), (devnum != 255).then_some(devnum)))
}

/// Parse the `ping` response `pong=<u32>`.
pub fn parse_pong(data: &str) -> Result<u32> {
    Fields::parse("ping", data, &["pong"])?.dec("pong")
}

// --- map ---

/// The map version `map get` reports and `map stage` speaks.
pub const MAP_VERSION: u8 = 3;

/// Parse the `map get` response `v=3 fn_count=0 flags=0x00 dir=... edge=...`
/// and validate it (R-M1): a device reporting an invalid or non-v3 map is an
/// error, not a value. `v=2` is the old wire (HOST-013) and fails with
/// [`SdkError::OldWire`], whatever else the line carries.
pub fn parse_map(data: &str) -> Result<MapView> {
    if token_value(data, "v") == Some("2") {
        return Err(SdkError::OldWire(format!(
            "`map get` answers v=2 (this SDK speaks v={MAP_VERSION}): {data}"
        )));
    }
    let f = Fields::parse(
        "map",
        data,
        &[
            "v", "fn_count", "flags", "dir", "pu", "pd", "def", "opol", "ipol", "edge",
        ],
    )?;
    let version: u8 = f.dec("v")?;
    if version != MAP_VERSION {
        return Err(SdkError::Parse(format!(
            "unsupported map version v={version} in map: {data}"
        )));
    }
    let pins = PinMap {
        flags: f.u8_mask("flags")?,
        direction: f.mask("dir")?,
        pull_up: f.mask("pu")?,
        pull_down: f.mask("pd")?,
        out_default: f.mask("def")?,
        out_polarity: f.mask("opol")?,
        in_polarity: f.mask("ipol")?,
        edge: f.mask("edge")?,
    };
    pins.validate()
        .map_err(|e| SdkError::Parse(format!("device reported an invalid map ({e}): {data}")))?;
    Ok(MapView {
        pins,
        fn_count: f.dec("fn_count")?,
    })
}

// --- read / write / state ---

/// Parse the `read` response `in=0x00000005`.
pub fn parse_read(data: &str) -> Result<u32> {
    Fields::parse("read", data, &["in"])?.mask("in")
}

/// Parse the `state` response `in=0x00000000 out=0x00000005`.
pub fn parse_state(data: &str) -> Result<IoState> {
    let f = Fields::parse("state", data, &["in", "out"])?;
    Ok(IoState {
        inputs: f.mask("in")?,
        outputs: f.mask("out")?,
    })
}

/// Build the `write <values> <mask>` command. Both words must stay within the
/// DIO pins (R-PIN2).
pub fn write_command(values: u32, mask: u32) -> Result<String> {
    check_dio_mask("write values", values)?;
    check_dio_mask("write mask", mask)?;
    Ok(format!("write {values:#x} {mask:#x}"))
}

// --- pattern ---

/// Build the `pattern add` command lines for `steps`.
///
/// Steps are packed greedily so every line stays within
/// [`MAX_LINE_BYTES`]; each line is applied atomically by the device (R-PT3).
/// Every step is validated first, so nothing is produced for a bad pattern.
pub fn pattern_add_commands(steps: &[PatternStep]) -> Result<Vec<String>> {
    if steps.is_empty() {
        return Err(SdkError::InvalidArgument(
            "pattern must have at least one step".into(),
        ));
    }
    const PREFIX: &str = "pattern add";
    let mut lines = Vec::new();
    let mut line = String::from(PREFIX);
    for step in steps {
        let text = step.to_text()?;
        // +1 for the separating space.
        if line.len() + 1 + text.len() > MAX_LINE_BYTES {
            lines.push(std::mem::replace(&mut line, String::from(PREFIX)));
        }
        line.push(' ');
        line.push_str(&text);
    }
    lines.push(line);
    Ok(lines)
}

/// Parse the `pattern add` response `total=<n>`: steps now in the buffer.
pub fn parse_pattern_total(data: &str) -> Result<u16> {
    Fields::parse("pattern add", data, &["total"])?.dec("total")
}

/// Build the `pattern run` command string. `once` plays a single pass and
/// ignores `repeat`; `loop` needs a `repeat` of 1-65535.
pub fn pattern_run_command(mode: PatternMode, repeat: u16) -> Result<String> {
    match mode {
        PatternMode::Once => Ok("pattern run once".to_string()),
        PatternMode::Loop if repeat == 0 => Err(SdkError::InvalidArgument(
            "pattern run loop needs a repeat of 1-65535".into(),
        )),
        PatternMode::Loop => Ok(format!("pattern run loop {repeat}")),
    }
}

/// Parse `state=running step=5 loops=3 total=40`.
pub fn parse_pattern_status(data: &str) -> Result<PatternStatus> {
    let f = Fields::parse("pattern status", data, &["state", "step", "loops", "total"])?;
    let state = match f.raw("state")? {
        "idle" => PatternState::Idle,
        "loaded" => PatternState::Loaded,
        "running" => PatternState::Running,
        "done" => PatternState::Done,
        other => {
            return Err(SdkError::Parse(format!("unknown pattern state: {other}")));
        }
    };
    Ok(PatternStatus {
        state,
        step: f.dec("step")?,
        loops: f.dec("loops")?,
        total: f.dec("total")?,
    })
}

// --- timestamp ---

/// Build the `ts arm` command string. The mask must stay within the DIO pins
/// (R-PIN2).
pub fn ts_arm_command(mask: u32, mode: EdgeMode) -> Result<String> {
    check_dio_mask("ts arm mask", mask)?;
    let mode = match mode {
        EdgeMode::Rising => "rising",
        EdgeMode::Falling => "falling",
        EdgeMode::Both => "both",
    };
    Ok(format!("ts arm {mask:#x} {mode}"))
}

/// Parse the `ts status` response `armed=1 pending=2 overflow=0 maxused=2`.
pub fn parse_ts_status(data: &str) -> Result<TsStatus> {
    let f = Fields::parse(
        "ts status",
        data,
        &["armed", "pending", "overflow", "maxused"],
    )?;
    Ok(TsStatus {
        armed: f.flag("armed")?,
        pending: f.dec("pending")?,
        overflow: f.flag("overflow")?,
        maxused: f.dec("maxused")?,
    })
}

/// Most events one `ts get` response can carry (line buffer limit).
pub const TS_GET_MAX: u16 = 63;

/// Build the `ts get <max>` command. `max` must be 1-[`TS_GET_MAX`]; the
/// device refuses anything else, so it is not sent.
pub fn ts_get_command(max: u16) -> Result<String> {
    if !(1..=TS_GET_MAX).contains(&max) {
        return Err(SdkError::InvalidArgument(format!(
            "ts get max {max} is out of range (1-{TS_GET_MAX})"
        )));
    }
    Ok(format!("ts get {max}"))
}

/// Parse the header of a `ts get` response, `count=3 overflow=0`, into the
/// number of event lines that follow and the ring-overflow flag. A count above
/// [`TS_GET_MAX`] cannot be a legal response and is a parse error (the caller
/// also checks it against the `max` it asked for).
pub fn parse_ts_get_header(data: &str) -> Result<(u32, bool)> {
    let f = Fields::parse("ts get", data, &["count", "overflow"])?;
    let count: u32 = f.dec("count")?;
    if count > u32::from(TS_GET_MAX) {
        return Err(f.invalid("count"));
    }
    Ok((count, f.flag("overflow")?))
}

/// Parse one `ts get` event line: `in=0x00000001 t=150000 k=1`
/// (surrounding whitespace, including the two leading spaces of a
/// continuation line, is ignored).
pub fn parse_ts_event_line(line: &str) -> Result<TimestampEvent> {
    let f = Fields::parse("ts event", line.trim(), &["in", "t", "k"])?;
    let kind = TimeKind::from_code(f.dec("k")?).ok_or_else(|| f.invalid("k"))?;
    Ok(TimestampEvent {
        inputs: f.mask("in")?,
        ticks: f.dec("t")?,
        kind,
    })
}

// --- sync ---

/// Build `sync master [<period_tick>]`. The range is the device's
/// (`caps` `sync_period_min`..`sync_period_max`); the SDK leaves the check to
/// the device, which answers `ERR BAD_PARAM`.
pub fn sync_master_command(period_tick: Option<u32>) -> String {
    match period_tick {
        Some(p) => format!("sync master {p}"),
        None => "sync master".to_string(),
    }
}

/// Build `sync period [<ticks>]`: a read without an argument, a set with one.
pub fn sync_period_command(period_tick: Option<u32>) -> String {
    match period_tick {
        Some(p) => format!("sync period {p}"),
        None => "sync period".to_string(),
    }
}

/// Parse the `sync period` response `period_tick=150000`.
pub fn parse_sync_period(data: &str) -> Result<u32> {
    Fields::parse("sync period", data, &["period_tick"])?.dec("period_tick")
}

/// Build `sync start_at <time> [once|loop <repeat>]`: start the loaded
/// pattern when the global time reaches `time` (ticks). `once` is sent
/// without a repeat count (the device ignores one).
pub fn sync_start_at_command(time: u64, mode: PatternMode, repeat: u16) -> Result<String> {
    Ok(match mode {
        PatternMode::Once => format!("sync start_at {time}"),
        PatternMode::Loop if repeat == 0 => {
            return Err(SdkError::InvalidArgument(
                "sync start_at loop needs a repeat of 1-65535".into(),
            ))
        }
        PatternMode::Loop => format!("sync start_at {time} loop {repeat}"),
    })
}

/// Parse a `±d.dddd` ppm value: an optional sign, digits, a point and
/// digits.
fn parse_ppm(f: &Fields<'_>, key: &str) -> Result<f64> {
    let raw = f.raw(key)?;
    let unsigned = raw.strip_prefix(['+', '-']).unwrap_or(raw);
    let (int, frac) = unsigned.split_once('.').ok_or_else(|| f.invalid(key))?;
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(int) || !digits(frac) {
        return Err(f.invalid(key));
    }
    raw.parse().map_err(|_| f.invalid(key))
}

/// A signed decimal integer with a mandatory-or-absent `+`/`-` sign.
fn parse_signed(f: &Fields<'_>, key: &str) -> Result<i32> {
    let raw = f.raw(key)?;
    let digits = raw.strip_prefix(['+', '-']).unwrap_or(raw);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(f.invalid(key));
    }
    raw.parse().map_err(|_| f.invalid(key))
}

/// Parse the `sync status` response `state=locked gen=1 freq_ppm=+0.0000
/// residual_tick=+0 holdover_ms=0 period_tick=150000 seen_tick=150000
/// start=idle`; a dropped start adds `start_reason=<reason>`.
pub fn parse_sync_status(data: &str) -> Result<SyncStatus> {
    let has_reason = data
        .split_whitespace()
        .any(|t| t.starts_with("start_reason="));
    let mut keys = vec![
        "state",
        "gen",
        "freq_ppm",
        "residual_tick",
        "holdover_ms",
        "period_tick",
        "seen_tick",
        "start",
    ];
    if has_reason {
        keys.push("start_reason");
    }
    let f = Fields::parse("sync status", data, &keys)?;
    let state = SyncServo::from_name(f.raw("state")?).ok_or_else(|| f.invalid("state"))?;
    let start = match (f.raw("start")?, has_reason) {
        ("idle", false) => SyncStart::Idle,
        ("scheduled", false) => SyncStart::Scheduled,
        ("armed", false) => SyncStart::Armed,
        ("started", false) => SyncStart::Started,
        ("dropped", true) => SyncStart::Dropped(
            StartDropReason::from_name(f.raw("start_reason")?)
                .ok_or_else(|| f.invalid("start_reason"))?,
        ),
        _ => return Err(f.invalid("start")),
    };
    Ok(SyncStatus {
        state,
        generation: f.dec("gen")?,
        freq_ppm: parse_ppm(&f, "freq_ppm")?,
        residual_tick: parse_signed(&f, "residual_tick")?,
        holdover_ms: f.dec("holdover_ms")?,
        period_tick: f.dec("period_tick")?,
        seen_tick: f.dec("seen_tick")?,
        start,
    })
}

// --- push events ---

// --- safety functions ---

/// `wdog <ms>`: `0` disables the watchdog, `100..=10000` enables it. Any
/// other value is refused before sending (the device answers `BAD_PARAM`).
pub fn wdog_command(ms: u32) -> Result<String> {
    if ms != 0 && !(WDOG_MIN_MS..=WDOG_MAX_MS).contains(&ms) {
        return Err(SdkError::InvalidArgument(format!(
            "watchdog timeout {ms} ms must be 0 or between {WDOG_MIN_MS} and {WDOG_MAX_MS}"
        )));
    }
    Ok(format!("wdog {ms}"))
}

/// `usbsafe on|off`.
pub fn usbsafe_command(on: bool) -> String {
    format!("usbsafe {}", if on { "on" } else { "off" })
}

/// `excl set <mask>...`: 1 to 16 groups, each a subset of the DIO pins with
/// at least 2 bits. That every pin is an *output* depends on the active map
/// and is checked by the device.
pub fn excl_set_command(masks: &[u32]) -> Result<String> {
    if masks.is_empty() || masks.len() > MAX_EXCLUSIVE_GROUPS {
        return Err(SdkError::InvalidArgument(format!(
            "excl set takes 1 to {MAX_EXCLUSIVE_GROUPS} groups, got {}",
            masks.len()
        )));
    }
    for (i, mask) in masks.iter().enumerate() {
        check_dio_mask(&format!("exclusive group {i} mask"), *mask)?;
        if mask.count_ones() < 2 {
            return Err(SdkError::InvalidArgument(format!(
                "exclusive group {i} mask {mask:#010x} needs at least 2 pins"
            )));
        }
    }
    let words: Vec<String> = masks.iter().map(|m| format!("{m:#x}")).collect();
    Ok(format!("excl set {}", words.join(" ")))
}

/// Parse the `safety` response
/// `wdog_ms=0 remaining_ms=0 failsafe=0 cause=none usbsafe=0 excl=0`.
/// The latch and its cause must agree: `failsafe=1` has a cause other than
/// `none`, `failsafe=0` has cause `none`.
pub fn parse_safety(data: &str) -> Result<SafetyState> {
    let f = Fields::parse(
        "safety",
        data,
        &[
            "wdog_ms",
            "remaining_ms",
            "failsafe",
            "cause",
            "usbsafe",
            "excl",
        ],
    )?;
    let cause = FailsafeCause::from_name(f.raw("cause")?).ok_or_else(|| f.invalid("cause"))?;
    let failsafe = f.flag("failsafe")?;
    if failsafe == (cause == FailsafeCause::None) {
        return Err(SdkError::Parse(format!(
            "failsafe latch and cause disagree in safety: {data}"
        )));
    }
    let excl: u8 = f.dec("excl")?;
    if usize::from(excl) > MAX_EXCLUSIVE_GROUPS {
        return Err(f.invalid("excl"));
    }
    Ok(SafetyState {
        wdog_ms: f.dec("wdog_ms")?,
        remaining_ms: f.dec("remaining_ms")?,
        failsafe,
        cause,
        usbsafe: f.flag("usbsafe")?,
        excl,
    })
}

/// Parse the `rstinfo` response `cause=por uptime_ms=0 boot=0x00000001`.
pub fn parse_rstinfo(data: &str) -> Result<ResetInfo> {
    let f = Fields::parse("rstinfo", data, &["cause", "uptime_ms", "boot"])?;
    Ok(ResetInfo {
        cause: ResetCause::from_name(f.raw("cause")?).ok_or_else(|| f.invalid("cause"))?,
        uptime_ms: f.dec("uptime_ms")?,
        boot: f.mask("boot")?,
    })
}

/// Parse the `pads` response `out=0x00000005 pad=0x00000005`.
pub fn parse_pads(data: &str) -> Result<Pads> {
    let f = Fields::parse("pads", data, &["out", "pad"])?;
    Ok(Pads {
        out: f.mask("out")?,
        pad: f.mask("pad")?,
    })
}

/// Parse the counted `excl get` response: the header `count=<n>` and `n`
/// lines `  mask=0x%08x`, in the order the groups were set.
pub fn parse_excl_get(header: &str, lines: &[String]) -> Result<Vec<u32>> {
    let count: usize = Fields::parse("excl get", header, &["count"])?.dec("count")?;
    if count > MAX_EXCLUSIVE_GROUPS {
        return Err(SdkError::Parse(format!(
            "excl get announced {count} groups, the device holds at most {MAX_EXCLUSIVE_GROUPS}"
        )));
    }
    if count != lines.len() {
        return Err(SdkError::Parse(format!(
            "excl get header announced {count} groups but {} lines were read",
            lines.len()
        )));
    }
    lines
        .iter()
        .map(|line| Fields::parse("excl get line", line.trim(), &["mask"])?.mask("mask"))
        .collect()
}

/// Parse the payload of a push line (after `! `).
///
/// A recognized event with malformed fields is an error. Unknown event names
/// are preserved as [`PushEvent::Unknown`] so the caller can surface them.
pub fn parse_push_event(payload: &str) -> Result<PushEvent> {
    let trimmed = payload.trim();
    let (kind, rest) = trimmed.split_once(' ').unwrap_or((trimmed, ""));

    match kind {
        // The block version tells the kind: 1 input events, 2 shift register
        // samples. A version this SDK does not know is surfaced as `Unknown`.
        "TS" => match crate::stream::decode_ts_payload(rest)? {
            TsBlock::Events(block) => Ok(PushEvent::Events(block)),
            TsBlock::Shift(block) => Ok(PushEvent::ShiftSamples(block)),
            TsBlock::Other { .. } => Ok(PushEvent::Unknown {
                raw: trimmed.to_string(),
            }),
        },
        "BD" => Ok(PushEvent::BurstData(crate::bus::decode_burst_payload(
            rest,
        )?)),
        "SEQ_DONE" => Ok(PushEvent::SeqDone(crate::bus::parse_seq_done(rest)?)),
        "BURST_DONE" => Ok(PushEvent::BurstDone(crate::bus::parse_burst_done(rest)?)),
        "UART_RX" => Ok(PushEvent::UartRx(crate::bus::parse_uart_rx(rest)?)),
        "UART_TX_DONE" => Ok(PushEvent::UartTxDone {
            function: crate::bus::parse_uart_tx_done(rest)?,
        }),
        "SHIFT_CHANGE" => Ok(PushEvent::ShiftChange(crate::instance::parse_shift_change(
            rest,
        )?)),
        "CLK_DONE" => Ok(PushEvent::ClkDone {
            function: crate::instance::parse_fn_only_event("CLK_DONE event", rest)?,
        }),
        "SERVO_DONE" => Ok(PushEvent::ServoDone {
            function: crate::instance::parse_fn_only_event("SERVO_DONE event", rest)?,
        }),
        "PATTERN_DONE" => Ok(PushEvent::PatternDone {
            loops: Fields::parse("PATTERN_DONE event", rest, &["loops"])?.dec("loops")?,
        }),
        "PATTERN_TIMEOUT" => Ok(PushEvent::PatternTimeout {
            loops: Fields::parse("PATTERN_TIMEOUT event", rest, &["loops"])?.dec("loops")?,
        }),
        "FAILSAFE" => {
            let f = Fields::parse("FAILSAFE event", rest, &["cause"])?;
            // A trip always has a cause; `none` is only the idle `safety` value.
            match FailsafeCause::from_name(f.raw("cause")?) {
                Some(cause @ (FailsafeCause::Wdog | FailsafeCause::Usb)) => {
                    Ok(PushEvent::Failsafe { cause })
                }
                _ => Err(f.invalid("cause")),
            }
        }
        _ => Ok(PushEvent::Unknown {
            raw: trimmed.to_string(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use assert_matches::assert_matches;

    // --- parse_response ---

    #[test]
    fn response_ok_empty() {
        assert_eq!(
            parse_response("OK\r\n").unwrap(),
            Response::Ok(String::new())
        );
    }

    #[test]
    fn response_ok_data() {
        assert_eq!(
            parse_response("OK fw=0.1.3 proto=2\r\n").unwrap(),
            Response::Ok("fw=0.1.3 proto=2".into())
        );
    }

    #[test]
    fn response_err() {
        assert_eq!(
            parse_response("ERR BAD_MAP\r\n").unwrap(),
            Response::Err("BAD_MAP".into())
        );
    }

    #[test]
    fn response_push() {
        assert_eq!(
            parse_response("! PATTERN_DONE loops=99\r\n").unwrap(),
            Response::Push("PATTERN_DONE loops=99".into())
        );
    }

    #[test]
    fn response_garbage_rejected() {
        assert_matches!(parse_response("garbage"), Err(SdkError::Parse(_)));
        assert_matches!(parse_response("OKAY nope"), Err(SdkError::Parse(_)));
        assert_matches!(parse_response(""), Err(SdkError::Parse(_)));
    }

    #[test]
    fn ok_data_maps_err_codes() {
        assert_matches!(
            Response::Err("BUSY".into()).ok_data(),
            Err(SdkError::Busy { .. })
        );
        assert_matches!(
            Response::Err("WHAT".into()).ok_data(),
            Err(SdkError::UnknownDevice(_))
        );
        assert_matches!(
            Response::Push("INPUT".into()).ok_data(),
            Err(SdkError::Parse(_))
        );
    }

    // --- count field ---

    #[test]
    fn count_field_basic() {
        assert_eq!(parse_count_field("count=2").unwrap(), 2);
        assert_eq!(parse_count_field("count=0").unwrap(), 0);
        assert_eq!(parse_count_field("count=16").unwrap(), 16);
    }

    #[test]
    fn count_field_missing_or_bad() {
        assert_matches!(parse_count_field("n=2"), Err(SdkError::Parse(_)));
        assert_matches!(parse_count_field("count=abc"), Err(SdkError::Parse(_)));
        assert_matches!(parse_count_field("count=-1"), Err(SdkError::Parse(_)));
    }

    #[test]
    fn count_field_is_digits_only() {
        for bad in ["count=+3", "count=", "count=0x3", "count= 3", "count=3.0"] {
            assert_matches!(parse_count_field(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    #[test]
    fn ts_get_header_refuses_a_count_above_63() {
        assert_eq!(
            parse_ts_get_header("count=63 overflow=0").unwrap(),
            (63, false)
        );
        for bad in ["count=64 overflow=0", "count=500 overflow=1"] {
            assert_matches!(parse_ts_get_header(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    #[test]
    fn version_2_blocks_are_shift_samples() {
        // pfn-shift.txt `shift_samples_ride_the_event_stream`: four samples
        // of `keyp`, 16 bits, every 150000 ticks.
        let ev =
            parse_push_event("TS IAAABGtleXAQAAQAAPCTCQCrzQHwkwmrzQHwkwmrzQHwkwmrzQ==").unwrap();
        let PushEvent::ShiftSamples(block) = ev else {
            panic!("not shift samples: {ev:?}");
        };
        assert_eq!(
            (block.seq, block.function.as_str(), block.bits),
            (0, "keyp", 16)
        );
        assert_eq!((block.lost, block.kind), (0, Some(TimeKind::Local)));
        let got: Vec<(u64, u64, Vec<u8>)> = block
            .samples
            .iter()
            .map(|s| (s.period, s.ticks, s.value.clone()))
            .collect();
        assert_eq!(
            got,
            [
                (0, 150_000, vec![0xab, 0xcd]),
                (1, 300_000, vec![0xab, 0xcd]),
                (2, 450_000, vec![0xab, 0xcd]),
                (3, 600_000, vec![0xab, 0xcd]),
            ]
        );
    }

    // --- Fields strictness (shared by every parser) ---

    #[test]
    fn fields_reject_unknown_duplicate_and_bare_tokens() {
        assert_matches!(parse_pong("pong=1 extra=2"), Err(SdkError::Parse(_)));
        assert_matches!(parse_pong("pong=1 pong=2"), Err(SdkError::Parse(_)));
        assert_matches!(parse_pong("pong"), Err(SdkError::Parse(_)));
        assert_matches!(parse_pong("1"), Err(SdkError::Parse(_)));
        assert_matches!(parse_pong(""), Err(SdkError::Parse(_)));
    }

    #[test]
    fn numbers_reject_signs_and_empty_digits() {
        assert_matches!(parse_pong("pong=+1"), Err(SdkError::Parse(_)));
        assert_matches!(parse_pong("pong=-1"), Err(SdkError::Parse(_)));
        assert_matches!(parse_pong("pong="), Err(SdkError::Parse(_)));
        assert_matches!(parse_read("in=0x"), Err(SdkError::Parse(_)));
        assert_matches!(parse_read("in=0x+5"), Err(SdkError::Parse(_)));
        assert_matches!(parse_read("in="), Err(SdkError::Parse(_)));
    }

    // --- version ---

    #[test]
    fn version_basic() {
        let v = parse_version("fw=0.1.3 proto=2").unwrap();
        assert_eq!(
            (v.major, v.minor, v.patch, v.protocol_version),
            (0, 1, 3, 2)
        );
    }

    #[test]
    fn version_multi_digit_and_key_order() {
        let v = parse_version("proto=2 fw=12.34.56").unwrap();
        assert_eq!((v.major, v.minor, v.patch), (12, 34, 56));
    }

    #[test]
    fn version_reports_foreign_protocol_as_is() {
        assert_eq!(
            parse_version("fw=0.1.0 proto=1").unwrap().protocol_version,
            1
        );
    }

    #[test]
    fn version_malformed() {
        for bad in [
            "proto=2",
            "fw=0.1.3",
            "fw=0.1 proto=2",
            "fw=0.1.3.4 proto=2",
            "fw=X.Y.Z proto=2",
            "fw=v0.1.3 proto=2",
            "fw=0.1.256 proto=2",
            "fw=0.1.3 proto=two",
            "v0.1.0 proto=1",
            "",
        ] {
            assert_matches!(parse_version(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    // --- caps ---

    const CAPS: &str = "dio=25 out=2 in=23 tick_hz=150000000 pattern_tick_hz=5000000 \
         pattern=256 ring=16384 sync_period_min=1000 sync_period_max=1500000000 \
         feat=0x000001ff evbuf=16384 warp_max=1500000000";

    #[test]
    fn caps_basic() {
        let c = parse_caps(CAPS).unwrap();
        assert_eq!((c.dio, c.out, c.r#in), (25, 2, 23));
        assert_eq!((c.tick_hz, c.pattern_tick_hz), (150_000_000, 5_000_000));
        assert_eq!((c.pattern_max, c.ring), (256, 16384));
        assert_eq!(
            (c.sync_period_min, c.sync_period_max),
            (1000, 1_500_000_000)
        );
        assert_eq!((c.evbuf, c.warp_max), (16384, 1_500_000_000));
        assert_eq!(c.features, 0x1ff);
        assert!(c.has_sync() && c.has_reset() && c.has(crate::types::Feature::StartAt));
    }

    #[test]
    fn caps_zero_features_and_range_ends() {
        let c = parse_caps(
            &CAPS
                .replace("feat=0x000001ff", "feat=0x00000000")
                .replace("out=2 in=23", "out=0 in=25"),
        )
        .unwrap();
        assert_eq!(c.out, 0);
        assert!(!c.has_sync() && !c.has_reset());
        // u32 ends of the new fields.
        let c = parse_caps(&CAPS.replace("warp_max=1500000000", "warp_max=4294967295")).unwrap();
        assert_eq!(c.warp_max, u32::MAX);
        assert_matches!(
            parse_caps(&CAPS.replace("warp_max=1500000000", "warp_max=4294967296")),
            Err(SdkError::Parse(_))
        );
    }

    #[test]
    fn caps_old_format_is_rejected() {
        // Phase 9.6 reported `ts_res_ns` / `tick_ns`; v1 `ts_res=40ns`.
        // Both have no `tick_hz`: the old wire, told apart from a malformed
        // line by its own error.
        assert_matches!(
            parse_caps("dio=25 out=2 in=23 ts_res_ns=40 tick_ns=200 pattern=256 ring=256 feat=0x3"),
            Err(SdkError::OldWire(m)) if m.contains("tick_hz")
        );
        assert_matches!(
            parse_caps("dio=23 out=12 in=11 ts_res=40ns pattern=256 ring=256 feat=0x1"),
            Err(SdkError::OldWire(_))
        );
        // No `ts_res_ns` next to the new keys either.
        assert_matches!(
            parse_caps(&format!("{CAPS} ts_res_ns=40")),
            Err(SdkError::Parse(_))
        );
    }

    #[test]
    fn caps_missing_or_malformed_field() {
        assert_matches!(
            parse_caps("dio=25 out=12 in=11 tick_hz=150000000"),
            Err(SdkError::Parse(_))
        );
        assert_matches!(parse_caps("dio=25 out=12 in=11"), Err(SdkError::OldWire(_)));
        for key in [
            "tick_hz",
            "pattern_tick_hz",
            "ring",
            "sync_period_min",
            "sync_period_max",
            "evbuf",
            "warp_max",
        ] {
            let without: Vec<&str> = CAPS
                .split_whitespace()
                .filter(|t| !t.starts_with(&format!("{key}=")))
                .collect();
            let reply = without.join(" ");
            if key == "tick_hz" {
                // The one key that tells the old wire apart.
                assert_matches!(parse_caps(&reply), Err(SdkError::OldWire(_)), "{key}");
            } else {
                assert_matches!(parse_caps(&reply), Err(SdkError::Parse(_)), "{key}");
            }
        }
        assert_matches!(
            parse_caps(&CAPS.replace("dio=25", "dio=banana")),
            Err(SdkError::Parse(_))
        );
        assert_matches!(
            parse_caps(&CAPS.replace("pattern=256", "pattern=65536")),
            Err(SdkError::Parse(_))
        );
        assert_matches!(
            parse_caps(&format!("{CAPS} proto=2")),
            Err(SdkError::Parse(_))
        );
    }

    // --- info / ping ---

    #[test]
    fn info_basic() {
        let (uid, devnum) = parse_info("uid=AABBCCDD11223344 devnum=42").unwrap();
        assert_eq!(uid, "AABBCCDD11223344");
        assert_eq!(devnum, Some(42));
    }

    #[test]
    fn info_unassigned_and_boundaries() {
        assert_eq!(
            parse_info("uid=0000000000000000 devnum=255").unwrap().1,
            None
        );
        assert_eq!(
            parse_info("uid=0000000000000000 devnum=0").unwrap().1,
            Some(0)
        );
        assert_eq!(
            parse_info("uid=0000000000000000 devnum=254").unwrap().1,
            Some(254)
        );
    }

    #[test]
    fn info_malformed() {
        for bad in [
            "devnum=1",
            "uid=AABBCCDD11223344",
            "uid=AABB devnum=1",
            "uid=ZZBBCCDD11223344 devnum=1",
            "uid=AABBCCDD11223344 devnum=256",
            "uid=AABBCCDD11223344 devnum=zzz",
        ] {
            assert_matches!(parse_info(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    #[test]
    fn pong_boundaries() {
        assert_eq!(parse_pong("pong=0").unwrap(), 0);
        assert_eq!(parse_pong("pong=4294967295").unwrap(), u32::MAX);
        assert_matches!(parse_pong("pong=4294967296"), Err(SdkError::Parse(_)));
    }

    // --- map ---

    const MAP: &str = "v=3 fn_count=2 flags=0x00 dir=0x0000000f pu=0x000000f0 pd=0x0c7fff00 \
                       def=0x00000005 opol=0x00000008 ipol=0x00000100 edge=0x0c7ffff0";

    #[test]
    fn map_get_v3_carries_the_pins_and_the_function_count() {
        let view = parse_map(MAP).unwrap();
        assert_eq!(view.fn_count, 2);
        assert_eq!(view.pins.direction, 0xf);
        assert_eq!(view.pins.pull_up, 0xf0);
        assert_eq!(view.pins.in_polarity, 0x100);
    }

    #[test]
    fn map_default_response() {
        let view = parse_map(
            "v=3 fn_count=0 flags=0x00 dir=0x00000000 pu=0x00000000 pd=0x0c7fffff \
             def=0x00000000 opol=0x00000000 ipol=0x00000000 edge=0x0c7fffff",
        )
        .unwrap();
        assert_eq!(view.pins, PinMap::default());
        assert_eq!(view.fn_count, 0);
    }

    #[test]
    fn map_fn_count_boundaries() {
        assert_eq!(
            parse_map(&MAP.replace("fn_count=2", "fn_count=65535"))
                .unwrap()
                .fn_count,
            65535
        );
        for bad in ["fn_count=65536", "fn_count=-1", "fn_count=", "fn_count=x"] {
            assert_matches!(
                parse_map(&MAP.replace("fn_count=2", bad)),
                Err(SdkError::Parse(_)),
                "{bad}"
            );
        }
    }

    #[test]
    fn map_rejects_other_versions_and_the_v2_shape() {
        for v in ["v=1", "v=4"] {
            assert_matches!(
                parse_map(&MAP.replace("v=3", v)),
                Err(SdkError::Parse(_)),
                "{v}"
            );
        }
        // v=2 is the old wire, with or without the v3 keys.
        assert_matches!(
            parse_map(&MAP.replace("v=3", "v=2")),
            Err(SdkError::OldWire(m)) if m.contains("v=2")
        );
        // v2 had no fn_count.
        assert_matches!(
            parse_map(&MAP.replace("fn_count=2 ", "").replace("v=3", "v=2")),
            Err(SdkError::OldWire(_))
        );
        assert_matches!(
            parse_map(&MAP.replace("fn_count=2 ", "")),
            Err(SdkError::Parse(_))
        );
        assert_matches!(
            parse_map("v=1 out=0:12 in=12:11 pull=up flags=0x01"),
            Err(SdkError::Parse(_))
        );
    }

    #[test]
    fn map_rejects_invalid_device_map() {
        // dir bit 23 is not a DIO pin.
        assert_matches!(
            parse_map(&MAP.replace("dir=0x0000000f", "dir=0x0080000f")),
            Err(SdkError::Parse(_))
        );
    }

    #[test]
    fn map_missing_unknown_or_bad_field() {
        assert_matches!(
            parse_map("v=3 fn_count=0 flags=0x00"),
            Err(SdkError::Parse(_))
        );
        assert_matches!(
            parse_map(&format!("{MAP} extra=0x0")),
            Err(SdkError::Parse(_))
        );
        assert_matches!(
            parse_map(&MAP.replace("flags=0x00", "flags=0x100")),
            Err(SdkError::Parse(_))
        );
        assert_matches!(
            parse_map(&MAP.replace("pu=0x000000f0", "pu=0xzz")),
            Err(SdkError::Parse(_))
        );
    }

    // --- read / write / state ---

    #[test]
    fn read_basic() {
        assert_eq!(parse_read("in=0x00000005").unwrap(), 5);
        assert_eq!(parse_read("in=0x0c7fffff").unwrap(), 0x0c7f_ffff);
        assert_eq!(parse_read("in=5").unwrap(), 5);
    }

    #[test]
    fn read_malformed() {
        assert_matches!(parse_read("0x5"), Err(SdkError::Parse(_)));
        assert_matches!(parse_read("five"), Err(SdkError::Parse(_)));
        assert_matches!(parse_read(""), Err(SdkError::Parse(_)));
        assert_matches!(parse_read("in=0x1ffffffff"), Err(SdkError::Parse(_)));
    }

    #[test]
    fn state_basic() {
        let s = parse_state("in=0x00000030 out=0x00000005").unwrap();
        assert_eq!((s.inputs, s.outputs), (0x30, 5));
    }

    #[test]
    fn state_missing_or_legacy_field() {
        assert_matches!(parse_state("in=0x05"), Err(SdkError::Parse(_)));
        assert_matches!(
            parse_state("in=0x05 out=0x0A flags=0x00"),
            Err(SdkError::Parse(_))
        );
    }

    #[test]
    fn write_command_formats_and_checks_masks() {
        assert_eq!(write_command(0x5, 0xf).unwrap(), "write 0x5 0xf");
        assert_eq!(
            write_command(0x0c00_0000, 0x0c00_0000).unwrap(),
            "write 0xc000000 0xc000000"
        );
        assert_matches!(write_command(1 << 23, 1), Err(SdkError::InvalidArgument(_)));
        assert_matches!(write_command(1, 1 << 28), Err(SdkError::InvalidArgument(_)));
    }

    // --- pattern ---

    fn step(out_bits: u32, hold_ticks: u32) -> PatternStep {
        PatternStep {
            out_bits,
            hold_ticks,
        }
    }

    #[test]
    fn pattern_add_single_line() {
        let lines = pattern_add_commands(&[step(1, 5), step(0, 10)]).unwrap();
        assert_eq!(lines, vec!["pattern add 0x1:5 0x0:10"]);
    }

    #[test]
    fn pattern_add_splits_at_the_line_limit_without_losing_steps() {
        let steps: Vec<PatternStep> = (0..256).map(|_| step(0, 1)).collect();
        let lines = pattern_add_commands(&steps).unwrap();
        assert!(lines.len() > 1);
        let mut total = 0;
        for line in &lines {
            assert!(line.len() <= MAX_LINE_BYTES, "{}", line.len());
            assert!(line.starts_with("pattern add 0x0:1"));
            total += line.split_whitespace().count() - 2;
        }
        assert_eq!(total, 256);
        // Greedy packing: all but the last line are full to within one step.
        for line in &lines[..lines.len() - 1] {
            assert!(line.len() + " 0x0:1".len() > MAX_LINE_BYTES);
        }
    }

    #[test]
    fn pattern_add_packs_to_the_byte_limit() {
        // The longest single step still fits on one line.
        let lines = pattern_add_commands(&[step(0x0c7f_ffff, u32::MAX)]).unwrap();
        assert_eq!(lines, vec!["pattern add 0xc7fffff:4294967295"]);
        let steps: Vec<PatternStep> = (0..41).map(|_| step(0, 1)).collect();
        // 11 + 41 * 6 = 257 > 256: the 41st step starts a new line.
        let lines = pattern_add_commands(&steps).unwrap();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].len(), 11 + 40 * 6);
        assert_eq!(lines[1], "pattern add 0x0:1");
    }

    #[test]
    fn pattern_add_rejects_empty_and_invalid_steps() {
        assert_matches!(pattern_add_commands(&[]), Err(SdkError::InvalidArgument(_)));
        assert_matches!(
            pattern_add_commands(&[step(1, 1), step(1, 0)]),
            Err(SdkError::InvalidArgument(_))
        );
        assert_matches!(
            pattern_add_commands(&[step(1 << 25, 1)]),
            Err(SdkError::InvalidArgument(_))
        );
    }

    #[test]
    fn pattern_total() {
        assert_eq!(parse_pattern_total("total=256").unwrap(), 256);
        assert_matches!(parse_pattern_total("accepted=4"), Err(SdkError::Parse(_)));
        assert_matches!(parse_pattern_total("total=x"), Err(SdkError::Parse(_)));
        assert_matches!(parse_pattern_total("total=65536"), Err(SdkError::Parse(_)));
    }

    #[test]
    fn pattern_run_commands() {
        // `once` plays one pass; the repeat is ignored and not sent.
        assert_eq!(
            pattern_run_command(PatternMode::Once, 1).unwrap(),
            "pattern run once"
        );
        assert_eq!(
            pattern_run_command(PatternMode::Once, 0).unwrap(),
            "pattern run once"
        );
        assert_eq!(
            pattern_run_command(PatternMode::Loop, 10).unwrap(),
            "pattern run loop 10"
        );
        assert_eq!(
            pattern_run_command(PatternMode::Loop, 1).unwrap(),
            "pattern run loop 1"
        );
        assert_eq!(
            pattern_run_command(PatternMode::Loop, u16::MAX).unwrap(),
            "pattern run loop 65535"
        );
        // `loop` needs 1-65535; there is no infinite mode.
        assert_matches!(
            pattern_run_command(PatternMode::Loop, 0),
            Err(SdkError::InvalidArgument(_))
        );
    }

    #[test]
    fn ts_get_commands() {
        assert_eq!(ts_get_command(1).unwrap(), "ts get 1");
        assert_eq!(ts_get_command(63).unwrap(), "ts get 63");
        assert_eq!(TS_GET_MAX, 63);
        for bad in [0, 64, 85, 256, u16::MAX] {
            assert_matches!(
                ts_get_command(bad),
                Err(SdkError::InvalidArgument(_)),
                "{bad}"
            );
        }
    }

    #[test]
    fn pattern_status_basic() {
        let s = parse_pattern_status("state=running step=5 loops=3 total=40").unwrap();
        assert_eq!(s.state, PatternState::Running);
        assert_eq!((s.step, s.loops, s.total), (5, 3, 40));
    }

    #[test]
    fn pattern_status_all_states() {
        for (text, state) in [
            ("idle", PatternState::Idle),
            ("loaded", PatternState::Loaded),
            ("running", PatternState::Running),
            ("done", PatternState::Done),
        ] {
            let s = parse_pattern_status(&format!("state={text} step=0 loops=0 total=0")).unwrap();
            assert_eq!(s.state, state);
        }
    }

    #[test]
    fn pattern_status_malformed() {
        assert_matches!(
            parse_pattern_status("state=paused step=0 loops=0 total=0"),
            Err(SdkError::Parse(_))
        );
        assert_matches!(parse_pattern_status("state=idle"), Err(SdkError::Parse(_)));
        // v1 had no total=.
        assert_matches!(
            parse_pattern_status("state=idle step=0 loops=0"),
            Err(SdkError::Parse(_))
        );
    }

    // --- timestamp ---

    #[test]
    fn ts_arm_commands() {
        assert_eq!(
            ts_arm_command(0x07FF, EdgeMode::Rising).unwrap(),
            "ts arm 0x7ff rising"
        );
        assert_eq!(
            ts_arm_command(1, EdgeMode::Falling).unwrap(),
            "ts arm 0x1 falling"
        );
        assert_eq!(
            ts_arm_command(0x0c00_0000, EdgeMode::Both).unwrap(),
            "ts arm 0xc000000 both"
        );
    }

    #[test]
    fn ts_arm_rejects_non_dio_bits() {
        for bit in [23u32, 24, 25, 28, 31] {
            assert_matches!(
                ts_arm_command(1 << bit, EdgeMode::Both),
                Err(SdkError::InvalidArgument(_)),
                "bit {bit}"
            );
        }
    }

    #[test]
    fn ts_status_basic() {
        let s = parse_ts_status("armed=1 pending=256 overflow=1 maxused=300").unwrap();
        assert_eq!(
            (s.armed, s.pending, s.overflow, s.maxused),
            (true, 256, true, 300)
        );
        let s = parse_ts_status("armed=0 pending=0 overflow=0 maxused=0").unwrap();
        assert_eq!(
            (s.armed, s.pending, s.overflow, s.maxused),
            (false, 0, false, 0)
        );
        let s = parse_ts_status("armed=1 pending=16384 overflow=0 maxused=16384").unwrap();
        assert_eq!(s.maxused, 16384);
    }

    #[test]
    fn ts_status_malformed() {
        for bad in [
            "armed=2 pending=0 overflow=0 maxused=0",
            "armed=1 pending=0 overflow=0",
            // The old three-key form (no maxused) fails loudly.
            "armed=1 pending=0",
            "armed=1 pending=0 overflow=0 maxused=-1",
            "armed=1 pending=0 overflow=0 maxused=x",
            "armed=1 pending=0 overflow=0 maxused=4294967296",
            "armed=1 pending=0 overflow=0 maxused=0 extra=1",
        ] {
            assert_matches!(parse_ts_status(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    #[test]
    fn ts_get_header() {
        assert_eq!(
            parse_ts_get_header("count=3 overflow=0").unwrap(),
            (3, false)
        );
        assert_eq!(
            parse_ts_get_header("overflow=1 count=63").unwrap(),
            (63, true)
        );
        assert_eq!(
            parse_ts_get_header("count=0 overflow=0").unwrap(),
            (0, false)
        );
    }

    #[test]
    fn ts_get_header_malformed() {
        // overflow= is mandatory in v2; there is no fallback for old FW.
        assert_matches!(parse_ts_get_header("count=3"), Err(SdkError::Parse(_)));
        assert_matches!(
            parse_ts_get_header("count=1 overflow=2"),
            Err(SdkError::Parse(_))
        );
        assert_matches!(
            parse_ts_get_header("count=1 overflow=yes"),
            Err(SdkError::Parse(_))
        );
        assert_matches!(parse_ts_get_header("overflow=0"), Err(SdkError::Parse(_)));
    }

    #[test]
    fn ts_event_basic() {
        let ev = parse_ts_event_line("  in=0x00000005 t=1000000 k=1").unwrap();
        assert_eq!(
            ev,
            TimestampEvent {
                inputs: 5,
                ticks: 1_000_000,
                kind: TimeKind::Global
            }
        );
    }

    #[test]
    fn ts_event_kinds_and_64_bit_time() {
        for (k, kind) in [
            (0, TimeKind::Local),
            (1, TimeKind::Global),
            (2, TimeKind::Holdover),
        ] {
            let ev = parse_ts_event_line(&format!("in=0x1 t=0 k={k}")).unwrap();
            assert_eq!(ev.kind, kind);
            assert_eq!(kind.code(), k);
        }
        let ev = parse_ts_event_line("in=0x1 t=18446744073709551615 k=0").unwrap();
        assert_eq!(ev.ticks, u64::MAX);
        assert_matches!(
            parse_ts_event_line("in=0x1 t=18446744073709551616 k=0"),
            Err(SdkError::Parse(_))
        );
    }

    #[test]
    fn ts_event_old_formats_are_rejected() {
        // Phase 9.6: c= p= s=.
        assert_matches!(
            parse_ts_event_line("in=0x00000005 c=1000 p=7 s=1"),
            Err(SdkError::Parse(_))
        );
        assert_matches!(
            parse_ts_event_line("0x00000005 t=1234567890"),
            Err(SdkError::Parse(_))
        );
    }

    #[test]
    fn ts_event_missing_or_bad_fields() {
        for bad in [
            "in=0x05 t=1000",
            "t=1000 k=1",
            "in=0x05 k=1",
            "in=0x05 t=1000 k=3",
            "in=0x05 t=1000 k=-1",
            "in=0x05 t=-1 k=0",
            "in=0x05 t=1 k=0 extra=1",
            "in=0x05 t=1 k=0 k=1",
            "",
        ] {
            assert_matches!(parse_ts_event_line(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    // --- sync ---

    #[test]
    fn sync_master_and_period_commands() {
        assert_eq!(sync_master_command(None), "sync master");
        assert_eq!(sync_master_command(Some(150_000)), "sync master 150000");
        assert_eq!(sync_period_command(None), "sync period");
        assert_eq!(
            sync_period_command(Some(u32::MAX)),
            "sync period 4294967295"
        );
        assert_eq!(parse_sync_period("period_tick=150000").unwrap(), 150_000);
        for bad in [
            "",
            "period_tick=",
            "period_tick=-1",
            "period=1",
            "period_tick=4294967296",
        ] {
            assert_matches!(parse_sync_period(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    #[test]
    fn sync_start_at_command_forms() {
        assert_eq!(
            sync_start_at_command(9_000_000, PatternMode::Once, 0).unwrap(),
            "sync start_at 9000000"
        );
        // The repeat of `once` is not sent.
        assert_eq!(
            sync_start_at_command(1, PatternMode::Once, 7).unwrap(),
            "sync start_at 1"
        );
        assert_eq!(
            sync_start_at_command(u64::MAX, PatternMode::Loop, 2).unwrap(),
            "sync start_at 18446744073709551615 loop 2"
        );
        assert_eq!(
            sync_start_at_command(9, PatternMode::Loop, 65535).unwrap(),
            "sync start_at 9 loop 65535"
        );
        assert_matches!(
            sync_start_at_command(9, PatternMode::Loop, 0),
            Err(SdkError::InvalidArgument(_))
        );
    }

    const SYNC: &str = "state=locked gen=3 freq_ppm=+100.0101 residual_tick=-2 holdover_ms=0 \
                        period_tick=150000 seen_tick=149985 start=idle";

    #[test]
    fn sync_status_every_field() {
        let st = parse_sync_status(SYNC).unwrap();
        assert_eq!(st.state, SyncServo::Locked);
        assert_eq!(st.generation, 3);
        assert!((st.freq_ppm - 100.0101).abs() < 1e-9);
        assert_eq!(st.residual_tick, -2);
        assert_eq!(st.holdover_ms, 0);
        assert_eq!((st.period_tick, st.seen_tick), (150_000, 149_985));
        assert_eq!(st.start, SyncStart::Idle);
    }

    #[test]
    fn sync_status_states_and_starts() {
        for (name, state) in [
            ("unsynced", SyncServo::Unsynced),
            ("acquiring", SyncServo::Acquiring),
            ("locked", SyncServo::Locked),
            ("holdover", SyncServo::Holdover),
        ] {
            let st = parse_sync_status(&SYNC.replace("locked", name)).unwrap();
            assert_eq!(st.state, state);
        }
        for (name, start) in [
            ("idle", SyncStart::Idle),
            ("scheduled", SyncStart::Scheduled),
            ("armed", SyncStart::Armed),
            ("started", SyncStart::Started),
        ] {
            let st =
                parse_sync_status(&SYNC.replace("start=idle", &format!("start={name}"))).unwrap();
            assert_eq!(st.start, start);
        }
    }

    #[test]
    fn sync_status_dropped_start_names_its_reason() {
        for (name, reason) in [
            ("not_locked", StartDropReason::NotLocked),
            ("past", StartDropReason::Past),
            ("too_far", StartDropReason::TooFar),
            ("pattern_refused", StartDropReason::PatternRefused),
            ("engine_refused", StartDropReason::EngineRefused),
            ("lock_lost", StartDropReason::LockLost),
            ("early_fire", StartDropReason::EarlyFire),
        ] {
            let line = SYNC.replace("start=idle", &format!("start=dropped start_reason={name}"));
            assert_eq!(
                parse_sync_status(&line).unwrap().start,
                SyncStart::Dropped(reason),
                "{name}"
            );
        }
        // A dropped start without a reason, a reason without a drop, and an
        // unknown reason are all refused.
        for bad in [
            SYNC.replace("start=idle", "start=dropped"),
            SYNC.replace("start=idle", "start=started start_reason=past"),
            SYNC.replace("start=idle", "start=dropped start_reason=cosmic"),
            SYNC.replace("start=idle", "start=maybe"),
        ] {
            assert_matches!(parse_sync_status(&bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    #[test]
    fn sync_status_number_forms() {
        // Signed values accept both signs and the unsigned digits of the docs.
        let st = parse_sync_status(
            &SYNC
                .replace("freq_ppm=+100.0101", "freq_ppm=-99.9899")
                .replace("residual_tick=-2", "residual_tick=+0"),
        )
        .unwrap();
        assert!((st.freq_ppm + 99.9899).abs() < 1e-9);
        assert_eq!(st.residual_tick, 0);
        assert!(
            (parse_sync_status(&SYNC.replace("+100.0101", "0.4658"))
                .unwrap()
                .freq_ppm
                - 0.4658)
                .abs()
                < 1e-9
        );
        // i32 and u8/u32 ends.
        let st = parse_sync_status(
            &SYNC
                .replace("residual_tick=-2", "residual_tick=-2147483648")
                .replace("gen=3", "gen=255")
                .replace("seen_tick=149985", "seen_tick=4294967295"),
        )
        .unwrap();
        assert_eq!(
            (st.residual_tick, st.generation, st.seen_tick),
            (i32::MIN, 255, u32::MAX)
        );
    }

    #[test]
    fn sync_status_malformed() {
        for bad in [
            SYNC.replace("gen=3", "gen=256"),
            SYNC.replace("freq_ppm=+100.0101", "freq_ppm=nan"),
            SYNC.replace("freq_ppm=+100.0101", "freq_ppm=100"),
            SYNC.replace("freq_ppm=+100.0101", "freq_ppm=+.5"),
            SYNC.replace("freq_ppm=+100.0101", "freq_ppm=1e3"),
            SYNC.replace("residual_tick=-2", "residual_tick=--2"),
            SYNC.replace("residual_tick=-2", "residual_tick=2147483648"),
            SYNC.replace("state=locked", "state=maybe"),
            SYNC.replace(" start=idle", ""),
            SYNC.replace(" seen_tick=149985", ""),
            format!("{SYNC} extra=1"),
            // The sync count reply must not parse as a status.
            "clocks=1000000".to_string(),
            String::new(),
        ] {
            assert_matches!(parse_sync_status(&bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    // --- push events ---

    #[test]
    fn push_ts_block_is_decoded() {
        // stream.txt stream_events_within_the_timer_share_a_block: three
        // changes (pin 0 up, down, pins 0 and 1 up) in one block.
        let ev = parse_push_event("TS EAAAAwAAAAAA7gUBwgMAlgGAAw==").unwrap();
        let PushEvent::Events(block) = ev else {
            panic!("not an event block: {ev:?}");
        };
        assert_eq!((block.seq, block.lost, block.kind), (0, 0, TimeKind::Local));
        let got: Vec<(u64, u32)> = block.events.iter().map(|e| (e.ticks, e.inputs)).collect();
        assert_eq!(got, [(750, 1), (1200, 0), (1350, 3)]);
    }

    #[test]
    fn push_ts_block_of_an_unknown_version_is_unknown_not_an_error() {
        let ev = parse_push_event("TS MAAAAAA=").unwrap();
        assert_matches!(ev, PushEvent::Unknown { ref raw } if raw.starts_with("TS "));
    }

    #[test]
    fn push_unknown_events_match_the_cross_language_table() {
        // sdk/conformance/unknown-events.json is shared with the TypeScript, C# and
        // Python SDK tests: every payload is an unknown event that keeps its text.
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../conformance/unknown-events.json");
        let table: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let cases = table["cases"].as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let payload = case["payload"].as_str().unwrap();
            let raw = case["raw"].as_str().unwrap();
            assert_matches!(
                parse_push_event(payload),
                Ok(PushEvent::Unknown { raw: ref got }) if got == raw,
                "{}",
                case["name"]
            );
        }
    }

    #[test]
    fn push_ts_block_malformed_is_an_error() {
        for bad in ["TS", "TS ", "TS !!!!", "TS EAAAAA==", "TS EAAAAAAAAAAAAA=="] {
            assert_matches!(parse_push_event(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    #[test]
    fn push_input_is_gone() {
        // The v1 `! INPUT` line is not an event any more.
        let ev = parse_push_event("INPUT in=0x00000005 t=1234567890").unwrap();
        assert_matches!(ev, PushEvent::Unknown { .. });
    }

    #[test]
    fn push_pattern_done() {
        let ev = parse_push_event("PATTERN_DONE loops=10").unwrap();
        assert_matches!(ev, PushEvent::PatternDone { loops: 10 });
    }

    #[test]
    fn push_pattern_timeout() {
        let ev = parse_push_event("PATTERN_TIMEOUT loops=42").unwrap();
        assert_matches!(ev, PushEvent::PatternTimeout { loops: 42 });
        let ev = parse_push_event("PATTERN_TIMEOUT loops=0").unwrap();
        assert_matches!(ev, PushEvent::PatternTimeout { loops: 0 });
    }

    #[test]
    fn push_malformed_known_events() {
        for bad in [
            "PATTERN_TIMEOUT",
            "PATTERN_TIMEOUT loops=abc",
            "PATTERN_DONE loops=abc",
            "PATTERN_DONE loops=65536",
        ] {
            assert_matches!(parse_push_event(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    #[test]
    fn push_removed_and_unknown_events_are_not_typed() {
        // SYNC_DONE no longer exists; it is observable only as Unknown.
        let ev = parse_push_event("SYNC_DONE status=ready devnum=1 ts=12345").unwrap();
        assert_matches!(ev, PushEvent::Unknown { ref raw } if raw.starts_with("SYNC_DONE"));
        let ev = parse_push_event("FUTURE_EVENT data=1").unwrap();
        assert_matches!(ev, PushEvent::Unknown { ref raw } if raw == "FUTURE_EVENT data=1");
    }

    // --- safety functions ---

    #[test]
    fn safety_state_parses_every_golden_shape() {
        let st = parse_safety("wdog_ms=0 remaining_ms=0 failsafe=0 cause=none usbsafe=0 excl=0")
            .unwrap();
        assert_eq!(
            st,
            SafetyState {
                wdog_ms: 0,
                remaining_ms: 0,
                failsafe: false,
                cause: FailsafeCause::None,
                usbsafe: false,
                excl: 0,
            }
        );
        let st =
            parse_safety("wdog_ms=500 remaining_ms=377 failsafe=0 cause=none usbsafe=1 excl=16")
                .unwrap();
        assert_eq!(
            (st.wdog_ms, st.remaining_ms, st.usbsafe, st.excl),
            (500, 377, true, 16)
        );
        let st = parse_safety("wdog_ms=100 remaining_ms=0 failsafe=1 cause=wdog usbsafe=0 excl=0")
            .unwrap();
        assert!(st.failsafe);
        assert_eq!(st.cause, FailsafeCause::Wdog);
        let st =
            parse_safety("wdog_ms=0 remaining_ms=0 failsafe=1 cause=usb usbsafe=1 excl=0").unwrap();
        assert_eq!(st.cause, FailsafeCause::Usb);
    }

    #[test]
    fn safety_state_rejects_malformed_responses() {
        for bad in [
            "",
            "wdog_ms=0 remaining_ms=0 failsafe=0 cause=none usbsafe=0",
            "wdog_ms=0 remaining_ms=0 failsafe=0 cause=none usbsafe=0 excl=0 extra=1",
            "wdog_ms=x remaining_ms=0 failsafe=0 cause=none usbsafe=0 excl=0",
            "wdog_ms=0 remaining_ms=0 failsafe=2 cause=none usbsafe=0 excl=0",
            "wdog_ms=0 remaining_ms=0 failsafe=0 cause=other usbsafe=0 excl=0",
            "wdog_ms=0 remaining_ms=0 failsafe=0 cause=none usbsafe=0 excl=17",
            "wdog_ms=0 remaining_ms=0 failsafe=0 cause=none usbsafe=0 excl=256",
            // The latch and its cause must agree.
            "wdog_ms=0 remaining_ms=0 failsafe=1 cause=none usbsafe=0 excl=0",
            "wdog_ms=0 remaining_ms=0 failsafe=0 cause=wdog usbsafe=0 excl=0",
        ] {
            assert_matches!(parse_safety(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    #[test]
    fn rstinfo_parses_every_cause() {
        for (name, cause) in [
            ("por", ResetCause::Por),
            ("wdt", ResetCause::Wdt),
            ("soft", ResetCause::Soft),
            ("bor", ResetCause::Bor),
            ("other", ResetCause::Other),
        ] {
            let info =
                parse_rstinfo(&format!("cause={name} uptime_ms=5000 boot=0x00000002")).unwrap();
            assert_eq!(
                info,
                ResetInfo {
                    cause,
                    uptime_ms: 5000,
                    boot: 2
                }
            );
        }
        // uptime is 64-bit.
        let info = parse_rstinfo("cause=por uptime_ms=18446744073709551615 boot=0x1").unwrap();
        assert_eq!(info.uptime_ms, u64::MAX);
    }

    #[test]
    fn rstinfo_rejects_malformed_responses() {
        for bad in [
            "cause=reset uptime_ms=0 boot=0x1",
            "cause=por uptime_ms=-1 boot=0x1",
            "cause=por uptime_ms=18446744073709551616 boot=0x1",
            "cause=por uptime_ms=0",
            "cause=por uptime_ms=0 boot=zz",
            "cause=por uptime_ms=0 boot=0x1 more=1",
        ] {
            assert_matches!(parse_rstinfo(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }

    #[test]
    fn pads_parse_and_reject() {
        assert_eq!(
            parse_pads("out=0x00000005 pad=0x00000001").unwrap(),
            Pads { out: 5, pad: 1 }
        );
        for bad in ["out=0x5", "out=0x5 pad=zz", "pad=0x1 out=0x5 x=1", ""] {
            assert_matches!(parse_pads(bad), Err(SdkError::Parse(_)), "{bad}");
        }
        // Key order is free.
        assert_eq!(
            parse_pads("pad=0x2 out=0x4").unwrap(),
            Pads { out: 4, pad: 2 }
        );
    }

    #[test]
    fn excl_get_reads_the_counted_masks_in_order() {
        let masks = parse_excl_get(
            "count=2",
            &[
                "  mask=0x0000000c".to_string(),
                "  mask=0x00000018".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(masks, [0xc, 0x18]);
        assert!(parse_excl_get("count=0", &[]).unwrap().is_empty());
    }

    #[test]
    fn excl_get_rejects_inconsistent_responses() {
        let one = ["  mask=0x3".to_string()];
        assert_matches!(parse_excl_get("count=2", &one), Err(SdkError::Parse(_)));
        assert_matches!(parse_excl_get("count=0", &one), Err(SdkError::Parse(_)));
        assert_matches!(parse_excl_get("count=17", &[]), Err(SdkError::Parse(_)));
        assert_matches!(parse_excl_get("count=x", &[]), Err(SdkError::Parse(_)));
        assert_matches!(
            parse_excl_get("count=1", &["  mask=zz".to_string()]),
            Err(SdkError::Parse(_))
        );
        assert_matches!(
            parse_excl_get("count=1", &["  bits=0x3".to_string()]),
            Err(SdkError::Parse(_))
        );
        assert_matches!(
            parse_excl_get("count=1 overflow=0", &one),
            Err(SdkError::Parse(_))
        );
    }

    #[test]
    fn wdog_command_accepts_zero_and_the_documented_range() {
        assert_eq!(wdog_command(0).unwrap(), "wdog 0");
        assert_eq!(wdog_command(100).unwrap(), "wdog 100");
        assert_eq!(wdog_command(10_000).unwrap(), "wdog 10000");
        for bad in [1, 99, 10_001, u32::MAX] {
            assert_matches!(
                wdog_command(bad),
                Err(SdkError::InvalidArgument(_)),
                "{bad}"
            );
        }
    }

    #[test]
    fn excl_set_command_checks_groups_before_sending() {
        assert_eq!(excl_set_command(&[0xc]).unwrap(), "excl set 0xc");
        assert_eq!(excl_set_command(&[0xc, 0x18]).unwrap(), "excl set 0xc 0x18");
        // 16 groups are the maximum; groups may overlap.
        let sixteen = vec![0x3u32; 16];
        assert_eq!(
            excl_set_command(&sixteen).unwrap().matches("0x3").count(),
            16
        );
        assert_matches!(excl_set_command(&[]), Err(SdkError::InvalidArgument(_)));
        assert_matches!(
            excl_set_command(&[0x3u32; 17]),
            Err(SdkError::InvalidArgument(_))
        );
        // Fewer than 2 pins, and pins outside VALID_DIO_MASK.
        for bad in [0u32, 0x1, 0x8000_0000, 0x0080_0003, 0x1000_0003] {
            assert_matches!(
                excl_set_command(&[bad]),
                Err(SdkError::InvalidArgument(_)),
                "{bad:#x}"
            );
        }
        // The second group is the faulty one.
        assert_matches!(
            excl_set_command(&[0x3, 0x1]),
            Err(SdkError::InvalidArgument(m)) if m.contains("group 1")
        );
    }

    #[test]
    fn push_failsafe_event() {
        assert_matches!(
            parse_push_event("FAILSAFE cause=wdog").unwrap(),
            PushEvent::Failsafe {
                cause: FailsafeCause::Wdog
            }
        );
        assert_matches!(
            parse_push_event("FAILSAFE cause=usb").unwrap(),
            PushEvent::Failsafe {
                cause: FailsafeCause::Usb
            }
        );
        for bad in [
            "FAILSAFE",
            "FAILSAFE cause=none",
            "FAILSAFE cause=disk",
            "FAILSAFE cause=wdog x=1",
        ] {
            assert_matches!(parse_push_event(bad), Err(SdkError::Parse(_)), "{bad}");
        }
    }
}
