use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::protocol;

#[derive(Debug, Error)]
pub enum SdkError {
    #[error("device error: BAD_CMD (unknown command)")]
    BadCommand,

    /// `ERR BAD_PARAM [fn=<id>]`: a parameter is invalid. `function` is the
    /// instance named by the `fn=` datum, which the device adds when the
    /// target is not (or not the right kind of) function instance.
    #[error("device error: BAD_PARAM (invalid parameter){}", fn_suffix(.function))]
    BadParam {
        /// The `fn=<id>` datum; `None` for a plain `ERR BAD_PARAM`.
        function: Option<String>,
    },

    /// `ERR BAD_MAP [<word>]` or `ERR BAD_MAP count=N` with N continuation
    /// lines (`pin=<n> owner=<dio|fn.sig>`).
    #[error("device error: BAD_MAP (map validation failed){}", word_suffix(.word))]
    BadMap {
        /// The reason word of a syntax error (`version`, `syntax`,
        /// `section`, `pin`, `key`, `value`, `kind`, `id`, `duplicate`,
        /// `too_many`, `pins`, `excl`); `None` for a pin-conflict list.
        word: Option<String>,
        /// The continuation lines of `ERR BAD_MAP count=N`, in order.
        details: Vec<ErrorDetail>,
    },

    /// `ERR BUSY [fn=<id>] [free=<n>]`: the device (or the instance `fn`) is
    /// busy. `free` is the room the on-board burst buffer has left for
    /// `bus burst data`.
    #[error("device error: BUSY (device is busy){}{}", fn_suffix(.function), free_suffix(.free))]
    Busy {
        /// The `fn=<id>` datum (a running function instance); `None` for a
        /// plain `ERR BUSY`.
        function: Option<String>,
        /// The `free=<n>` datum of a refused `bus burst data`.
        free: Option<u32>,
    },

    #[error("device error: FLASH (flash write/read failed)")]
    Flash,

    #[error("device error: TOO_LONG (payload too long)")]
    TooLong,

    #[error("device error: NOT_ARMED (timestamp not armed)")]
    NotArmed,

    #[error("device error: SYNC_STATE (invalid sync state transition)")]
    SyncState,

    /// `ERR NO_RESOURCE` or `ERR NO_RESOURCE count=N` with N continuation
    /// lines (`fn=<name> resource=<..> need=<n> have=<n> reason=<..>`).
    #[error("device error: NO_RESOURCE (required resource not configured)")]
    NoResource {
        /// The continuation lines, in order; empty for the single-line form.
        details: Vec<ErrorDetail>,
    },

    #[error("device error: NOT_RUNNING (pattern not running)")]
    NotRunning,

    /// `ERR FAILSAFE`: the failsafe latch is set and the command would move
    /// an output away from its `def`. Check `safety`, then `failsafe clear`.
    #[error("device error: FAILSAFE (failsafe latch is set)")]
    Failsafe,

    /// `ERR EXCLUSIVE group=<i> mask=0x%08x`: the instruction would put two
    /// or more pins of an exclusive group ON.
    #[error(
        "device error: EXCLUSIVE (exclusive group {group} would be violated, mask {mask:#010x})"
    )]
    Exclusive {
        /// 0-based index of the first violating group.
        group: u8,
        /// The pin mask of that group.
        mask: u32,
    },

    /// `ERR SYNC_START_PAST`: the time of `sync start_at` has passed (or is
    /// closer than the device needs to arm).
    #[error("device error: SYNC_START_PAST (the start time has already passed)")]
    SyncStartPast,

    /// `ERR OUT_OF_RANGE`: a value is outside what the device can do (for
    /// example a UART baud rate).
    #[error("device error: OUT_OF_RANGE (value outside the supported range)")]
    OutOfRange,

    /// `ERR OWNED_BY_FN owner=fn.<id>`: the pin belongs to a function
    /// instance and the digital I/O command is refused.
    #[error("device error: OWNED_BY_FN (the pin is owned by {owner})")]
    OwnedByFn {
        /// The owning function instance and signal (`fn.<id>`).
        owner: String,
    },

    /// `ERR NAK at=<addr|addr_r|data<i>>`: an I2C target did not acknowledge.
    #[error("device error: NAK (no acknowledge at {at})")]
    Nak {
        /// Where the NAK happened.
        at: NakAt,
    },

    /// `ERR TIMEOUT`: a bus step timed out (for example clock stretching
    /// past the limit). Not the host-side [`SdkError::Timeout`].
    #[error("device error: TIMEOUT (bus step timed out)")]
    BusTimeout,

    /// `ERR ARB_LOST`: I2C arbitration was lost.
    #[error("device error: ARB_LOST (bus arbitration lost)")]
    ArbLost,

    /// `ERR BUS_STUCK lines=<sda|scl|sda_scl>`: a bus line is held low.
    #[error("device error: BUS_STUCK ({lines} held low)")]
    BusStuck {
        /// The lines found stuck.
        lines: StuckLines,
    },

    /// `ERR INTERNAL`: the device could not encode its answer.
    #[error("device error: INTERNAL")]
    Internal,

    /// `ERR TRANSPORT_NOT_SUPPORTED`: the command is CDC only (a text host
    /// never sees it).
    #[error("device error: TRANSPORT_NOT_SUPPORTED (command is not available on this transport)")]
    TransportNotSupported,

    #[error("device error: {0}")]
    UnknownDevice(String),

    /// The state read back after `apply_safety` differs from the settings
    /// that were applied.
    #[error("safety read-back differs from the applied settings: {0}")]
    SafetyMismatch(String),

    #[error("connection error: {0}")]
    Connection(#[from] serialport::Error),

    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),

    #[error("parse error: {0}")]
    Parse(String),

    /// A value was rejected by host-side validation before anything was sent.
    #[error("invalid argument: {0}")]
    InvalidArgument(String),

    #[error("timeout waiting for response")]
    Timeout,

    #[error("no device found")]
    NoDevice,

    #[error("multiple devices found (specify --uid, --device, or --port)")]
    MultipleDevices,

    #[error("device disconnected")]
    Disconnected,

    #[error("unsupported firmware: {0}")]
    UnsupportedFirmware(String),

    /// The device speaks the wire that came before the dio main wire
    /// (HOST-013): its `caps` answer has no `tick_hz`, or its `map get`
    /// answer is `v=2`. Both still say `proto=2`, so the connection opens;
    /// the first command that shows the difference fails with this error and
    /// no value is returned. The text names what was seen.
    #[error("old wire firmware: {0}; update the device firmware to the dio main wire")]
    OldWire(String),
}

pub type Result<T> = std::result::Result<T, SdkError>;

fn word_suffix(word: &Option<String>) -> String {
    word.as_ref().map_or_else(String::new, |w| format!(": {w}"))
}

fn fn_suffix(function: &Option<String>) -> String {
    function
        .as_ref()
        .map_or_else(String::new, |f| format!(" fn={f}"))
}

fn free_suffix(free: &Option<u32>) -> String {
    free.map_or_else(String::new, |n| format!(" free={n}"))
}

/// One continuation line of a multi-line `ERR` (`ERR BAD_MAP count=2` and
/// its `  pin=7 owner=fn.pwm0` lines): the `key=value` pairs in wire order.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ErrorDetail {
    /// The pairs of the line, in order.
    pub fields: Vec<(String, String)>,
}

impl ErrorDetail {
    /// Split a continuation line (surrounding whitespace is ignored) into
    /// its `key=value` tokens. A token without `=` makes the line a
    /// protocol violation.
    pub fn parse(line: &str) -> Result<Self> {
        let mut fields = Vec::new();
        for token in line.split_whitespace() {
            let (k, v) = token.split_once('=').ok_or_else(|| {
                SdkError::Parse(format!("error detail token without '=' ({token}): {line}"))
            })?;
            fields.push((k.to_string(), v.to_string()));
        }
        Ok(Self { fields })
    }

    /// The value of the first `key`, if present.
    pub fn get(&self, key: &str) -> Option<&str> {
        self.fields
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }
}

/// Where an I2C NAK happened (`ERR NAK at=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NakAt {
    /// The address of a write.
    Addr,
    /// The address of a read.
    AddrRead,
    /// The `i`-th (0-based) data byte written.
    Data(u16),
}

impl NakAt {
    pub(crate) fn parse(text: &str) -> Option<Self> {
        match text {
            "addr" => Some(Self::Addr),
            "addr_r" => Some(Self::AddrRead),
            _ => {
                let digits = text.strip_prefix("data")?;
                (!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
                    .then(|| digits.parse().ok().map(Self::Data))
                    .flatten()
            }
        }
    }
}

impl std::fmt::Display for NakAt {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Addr => f.write_str("addr"),
            Self::AddrRead => f.write_str("addr_r"),
            Self::Data(i) => write!(f, "data{i}"),
        }
    }
}

/// The lines of `ERR BUS_STUCK lines=`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StuckLines {
    Sda,
    Scl,
    SdaScl,
}

impl StuckLines {
    pub(crate) fn parse(text: &str) -> Option<Self> {
        match text {
            "sda" => Some(Self::Sda),
            "scl" => Some(Self::Scl),
            "sda_scl" => Some(Self::SdaScl),
            _ => None,
        }
    }
}

impl std::fmt::Display for StuckLines {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Sda => "sda",
            Self::Scl => "scl",
            Self::SdaScl => "sda_scl",
        })
    }
}

impl SdkError {
    /// Map the text after `ERR ` to a typed error.
    ///
    /// The first whitespace-separated token is the error name; any further
    /// tokens are `key=value` data and never make the line unparseable
    /// (protocol-reference.md section 3). `EXCLUSIVE` reads `group=` and
    /// `mask=` from them; an `EXCLUSIVE` line without both is a protocol
    /// violation and becomes [`SdkError::Parse`]. For other known names the
    /// data tokens are ignored; an unknown name keeps the whole text.
    pub fn from_error_code(code: &str) -> Self {
        let mut tokens = code.split_whitespace();
        let name = tokens.next().unwrap_or_default();
        match name {
            "BAD_CMD" | "UNKNOWN_CMD" => Self::BadCommand,
            "BAD_PARAM" => Self::BadParam {
                function: Self::datum(code, "fn"),
            },
            "BAD_MAP" => Self::BadMap {
                word: tokens.find(|t| !t.contains('=')).map(str::to_string),
                details: Vec::new(),
            },
            "BUSY" => Self::busy(code),
            "FLASH" => Self::Flash,
            "TOO_LONG" | "LINE_TOO_LONG" => Self::TooLong,
            "NOT_ARMED" => Self::NotArmed,
            "SYNC_STATE" => Self::SyncState,
            "SYNC_START_PAST" => Self::SyncStartPast,
            "NO_RESOURCE" => Self::NoResource {
                details: Vec::new(),
            },
            "NOT_RUNNING" => Self::NotRunning,
            "FAILSAFE" => Self::Failsafe,
            "OUT_OF_RANGE" => Self::OutOfRange,
            "TIMEOUT" => Self::BusTimeout,
            "ARB_LOST" => Self::ArbLost,
            "INTERNAL" => Self::Internal,
            "TRANSPORT_NOT_SUPPORTED" => Self::TransportNotSupported,
            "EXCLUSIVE" => Self::exclusive(code, tokens),
            "OWNED_BY_FN" => Self::keyed(code, tokens, "owner", |v| {
                (!v.is_empty()).then(|| Self::OwnedByFn {
                    owner: v.to_string(),
                })
            }),
            "NAK" => Self::keyed(code, tokens, "at", |v| {
                NakAt::parse(v).map(|at| Self::Nak { at })
            }),
            "BUS_STUCK" => Self::keyed(code, tokens, "lines", |v| {
                StuckLines::parse(v).map(|lines| Self::BusStuck { lines })
            }),
            _ => Self::UnknownDevice(code.to_string()),
        }
    }

    /// Map a complete error response: the text after `ERR ` plus the
    /// continuation lines of a `count=N` form (the wire lines, with their
    /// two leading spaces). The lines are attached to `BAD_MAP` and
    /// `NO_RESOURCE`; any other error carrying continuation lines keeps its
    /// typed form and the lines are not interpreted.
    pub fn from_error_lines(code: &str, continuation: &[String]) -> Self {
        let err = Self::from_error_code(code);
        let parse_details = || -> Result<Vec<ErrorDetail>> {
            continuation.iter().map(|l| ErrorDetail::parse(l)).collect()
        };
        match err {
            Self::BadMap { word, .. } => match parse_details() {
                Ok(details) => Self::BadMap { word, details },
                Err(e) => e,
            },
            Self::NoResource { .. } => match parse_details() {
                Ok(details) => Self::NoResource { details },
                Err(e) => e,
            },
            other => other,
        }
    }

    /// The value of the first `key=<value>` token of `code`, if any.
    fn datum(code: &str, key: &str) -> Option<String> {
        code.split_whitespace()
            .filter_map(|t| t.split_once('='))
            .find_map(|(k, v)| (k == key).then(|| v.to_string()))
    }

    /// `ERR BUSY` with its optional `fn=` and `free=` data. A `free=` that is
    /// not a number is a protocol violation, not a default.
    fn busy(code: &str) -> Self {
        let free = match Self::datum(code, "free") {
            None => None,
            Some(v) => match v
                .bytes()
                .all(|b| b.is_ascii_digit())
                .then(|| v.parse().ok())
            {
                Some(Some(n)) => Some(n),
                _ => {
                    return Self::Parse(format!(
                        "malformed ERR BUSY (free= is not a number): ERR {code}"
                    ))
                }
            },
        };
        Self::Busy {
            function: Self::datum(code, "fn"),
            free,
        }
    }

    /// An error whose one required datum is `key=<value>`; `build` turns the
    /// value into the typed error. A missing key or a value `build` refuses
    /// is a protocol violation ([`SdkError::Parse`]).
    fn keyed<'a>(
        code: &str,
        data: impl Iterator<Item = &'a str>,
        key: &str,
        build: impl FnOnce(&str) -> Option<Self>,
    ) -> Self {
        let value = data
            .filter_map(|t| t.split_once('='))
            .find_map(|(k, v)| (k == key).then_some(v));
        value.and_then(build).unwrap_or_else(|| {
            Self::Parse(format!(
                "malformed ERR (expected {key}=<value>): ERR {code}"
            ))
        })
    }

    fn exclusive<'a>(code: &str, data: impl Iterator<Item = &'a str>) -> Self {
        let mut group = None;
        let mut mask = None;
        for token in data {
            match token.split_once('=') {
                Some(("group", v)) if group.is_none() => {
                    group = v
                        .bytes()
                        .all(|b| b.is_ascii_digit())
                        .then(|| v.parse::<u8>().ok())
                        .flatten();
                }
                Some(("mask", v)) if mask.is_none() => {
                    mask = protocol::parse_u32_hex_or_dec(v).ok();
                }
                _ => {}
            }
        }
        match (group, mask) {
            (Some(group), Some(mask)) => Self::Exclusive { group, mask },
            _ => Self::Parse(format!(
                "malformed ERR EXCLUSIVE (expected group=<i> mask=0x%08x): ERR {code}"
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_from_error_code_known() {
        assert!(matches!(
            SdkError::from_error_code("BAD_CMD"),
            SdkError::BadCommand
        ));
        assert!(matches!(
            SdkError::from_error_code("BUSY"),
            SdkError::Busy {
                function: None,
                free: None
            }
        ));
        // The spec has no SYNC_TIMEOUT (status 0x09 is reserved): it is just
        // an unknown name.
        assert!(matches!(
            SdkError::from_error_code("SYNC_TIMEOUT"),
            SdkError::UnknownDevice(_)
        ));
        assert!(matches!(
            SdkError::from_error_code("NOT_RUNNING"),
            SdkError::NotRunning
        ));
    }

    #[test]
    fn test_from_error_code_unknown() {
        assert!(matches!(
            SdkError::from_error_code("FOOBAR"),
            SdkError::UnknownDevice(_)
        ));
    }

    #[test]
    fn failsafe_and_transport_codes_are_typed() {
        assert!(matches!(
            SdkError::from_error_code("FAILSAFE"),
            SdkError::Failsafe
        ));
        assert!(matches!(
            SdkError::from_error_code("TRANSPORT_NOT_SUPPORTED"),
            SdkError::TransportNotSupported
        ));
    }

    #[test]
    fn exclusive_carries_group_and_mask() {
        match SdkError::from_error_code("EXCLUSIVE group=1 mask=0x0000000c") {
            SdkError::Exclusive { group, mask } => assert_eq!((group, mask), (1, 0xc)),
            other => panic!("{other:?}"),
        }
        // Token order is free; further key=value tokens are tolerated.
        match SdkError::from_error_code("EXCLUSIVE mask=0x7 extra=zz group=15 more=1") {
            SdkError::Exclusive { group, mask } => assert_eq!((group, mask), (15, 7)),
            other => panic!("{other:?}"),
        }
        assert_eq!(
            SdkError::from_error_code("EXCLUSIVE group=0 mask=0x0000000c").to_string(),
            "device error: EXCLUSIVE (exclusive group 0 would be violated, mask 0x0000000c)"
        );
    }

    #[test]
    fn exclusive_without_valid_data_is_a_parse_error_not_a_default() {
        for bad in [
            "EXCLUSIVE",
            "EXCLUSIVE group=0",
            "EXCLUSIVE mask=0x3",
            "EXCLUSIVE group=x mask=0x3",
            "EXCLUSIVE group=256 mask=0x3",
            "EXCLUSIVE group=-1 mask=0x3",
            "EXCLUSIVE group=0 mask=zz",
            "EXCLUSIVE group=0 mask=0x100000000",
        ] {
            assert!(
                matches!(SdkError::from_error_code(bad), SdkError::Parse(_)),
                "{bad}"
            );
        }
    }

    #[test]
    fn data_tokens_after_a_plain_name_are_ignored() {
        assert!(matches!(
            SdkError::from_error_code("BUSY detail=1"),
            SdkError::Busy { .. }
        ));
        assert!(matches!(
            SdkError::from_error_code("FAILSAFE cause=wdog"),
            SdkError::Failsafe
        ));
    }

    #[test]
    fn unknown_names_keep_the_whole_text() {
        match SdkError::from_error_code("NEW_ERR a=1") {
            SdkError::UnknownDevice(t) => assert_eq!(t, "NEW_ERR a=1"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn busy_and_bad_param_carry_their_data_tokens() {
        match SdkError::from_error_code("BUSY fn=servo0") {
            SdkError::Busy { function, free } => {
                assert_eq!((function.as_deref(), free), (Some("servo0"), None));
            }
            other => panic!("{other:?}"),
        }
        match SdkError::from_error_code("BUSY free=8189") {
            SdkError::Busy { function, free } => assert_eq!((function, free), (None, Some(8189))),
            other => panic!("{other:?}"),
        }
        match SdkError::from_error_code("BAD_PARAM fn=ghost") {
            SdkError::BadParam { function } => assert_eq!(function.as_deref(), Some("ghost")),
            other => panic!("{other:?}"),
        }
        assert!(matches!(
            SdkError::from_error_code("BAD_PARAM"),
            SdkError::BadParam { function: None }
        ));
        assert_eq!(
            SdkError::from_error_code("BUSY fn=a free=3").to_string(),
            "device error: BUSY (device is busy) fn=a free=3"
        );
    }

    #[test]
    fn busy_with_a_malformed_free_is_a_parse_error_not_a_default() {
        for bad in [
            "BUSY free=",
            "BUSY free=x",
            "BUSY free=-1",
            "BUSY free=99999999999",
        ] {
            assert!(
                matches!(SdkError::from_error_code(bad), SdkError::Parse(_)),
                "{bad}"
            );
        }
    }
}
