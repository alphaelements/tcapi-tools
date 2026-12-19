//! Parsers for the host-side TOML files `map.toml` (schema v3),
//! `pattern.toml` and `safety.toml` (schema v2, `docs/config-files.md`,
//! R-TOML1/R-TOML2).
//!
//! There is no lenient mode: a `version` the file kind does not accept (`map.toml`
//! takes 3 only and a v2 file is refused, not converted), an unknown key or a
//! contradictory setting is an error, and every error names the file and the
//! 1-based line of the offending element (`<file>:<line>: <message>`). The
//! message texts are the ones of section 4 of the document; the shared
//! fixtures in `docs/fixtures/` pin them down for every implementation.
//!
//! A `map.toml` is a [`MapDocument`]: the pin masks of `[pins]`, the function
//! instances of `[fn.*]` and the wirings of `[target.*]`. It is read with
//! [`parse_map`] / [`load_map`], written back with [`write_map`] /
//! [`save_map`] and applied to a device with
//! [`Connection::apply_map`](crate::Connection::apply_map).
//!
//! Exactly one error is reported: the first failing check, in the order the
//! document defines (syntax, `version`, unknown top-level keys, then the
//! remaining keys). For a map with several faulty pins, which pin is reported
//! first is not defined.

use std::fmt;
use std::path::Path;

use toml::{Table, Value};

use crate::error::SdkError;
use crate::types::{
    PatternStep, PinMap, SafetyConfig, MAX_EXCLUSIVE_GROUPS, PATTERN_TICK_NS, VALID_DIO_MASK,
    WDOG_MAX_MS, WDOG_MIN_MS,
};

mod map;

pub use map::{
    load_map, parse_map, save_map, write_map, FnSafetySetting, MapDocument, MapFn, MapTarget,
    MapValue, MAP_TOML_VERSION,
};

/// The `version` of `pattern.toml` and `safety.toml`.
const PATTERN_SAFETY_TOML_VERSION: i64 = 2;

/// Nanoseconds in a microsecond (`unit = "us"`).
const NS_PER_US: i64 = 1000;

/// A rejected configuration file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError {
    /// Name of the file as given to the parser (used in the message only).
    pub file: String,
    /// 1-based line of the offending element.
    pub line: usize,
    /// The message of `docs/config-files.md` section 4, without the prefix.
    pub message: String,
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}: {}", self.file, self.line, self.message)
    }
}

impl std::error::Error for ConfigError {}

impl From<ConfigError> for SdkError {
    fn from(e: ConfigError) -> Self {
        SdkError::Parse(e.to_string())
    }
}

/// Parse the text of a `pattern.toml` into its steps, in file order, with
/// every hold converted to pattern ticks. `file` only labels errors.
pub fn parse_pattern(src: &str, file: &str) -> Result<Vec<PatternStep>, ConfigError> {
    eval_pattern(src).map_err(|f| f.in_file(file))
}

/// Parse the text of a `safety.toml` into the settings it declares: the
/// watchdog timeout, `usbsafe` and one pin mask per exclusive group. `file`
/// only labels errors. Applying the result is
/// [`crate::Connection::apply_safety`].
pub fn parse_safety(src: &str, file: &str) -> Result<SafetyConfig, ConfigError> {
    eval_safety(src).map_err(|f| f.in_file(file))
}

/// Read and parse a `pattern.toml`. Errors carry the path of the file.
pub fn load_pattern(path: &Path) -> Result<Vec<PatternStep>, SdkError> {
    let src = std::fs::read_to_string(path)?;
    Ok(parse_pattern(&src, &path.display().to_string())?)
}

/// Read and parse a `safety.toml`. Errors carry the path of the file.
pub fn load_safety(path: &Path) -> Result<SafetyConfig, SdkError> {
    let src = std::fs::read_to_string(path)?;
    Ok(parse_safety(&src, &path.display().to_string())?)
}

// ------------------------------------------------------------------ errors

/// Where an error is reported.
#[derive(Clone, Copy)]
enum Loc<'a> {
    /// Whole-file error (missing `version`, no steps): line 1.
    File,
    /// A top-level key or a pin key (also matches `[key]` / `[pins.key]` headers).
    Key(&'a str),
    /// The header line of step `n` (1-based).
    Step(usize),
    /// Key `name` inside step `n`; the step header if the key is absent.
    StepKey(usize, &'a str),
    /// Key `key` of the `[table]` section (or of the inline table
    /// `table = {...}`); the section header if the key is absent.
    Field(&'a str, &'a str),
    /// The header of exclusive group `n` (1-based `[[exclusive]]`).
    Group(usize),
    /// Key `name` inside exclusive group `n`; the group header if the key is
    /// absent.
    GroupKey(usize, &'a str),
    /// The `[table.name]` section of a `map.toml` (`[fn.pwm0]`,
    /// `[target.lcd0]`); the line of the key that holds it for the inline
    /// spellings.
    Named(&'a str, &'a str),
    /// Key `key` inside the `[table.name]` section; the section header if the
    /// key is absent.
    NamedKey(&'a str, &'a str, &'a str),
}

/// An error before the file name is attached.
struct Fail {
    message: String,
    line: usize,
}

impl Fail {
    fn in_file(self, file: &str) -> ConfigError {
        ConfigError {
            file: file.to_string(),
            line: self.line,
            message: self.message,
        }
    }
}

/// The source text, for mapping an element to its line. The `toml` value tree
/// carries no positions, so the line is found by scanning for the key.
struct Src<'a> {
    lines: Vec<&'a str>,
}

impl<'a> Src<'a> {
    fn new(src: &'a str) -> Self {
        Src {
            lines: src.lines().collect(),
        }
    }

    fn is_code(l: &str) -> bool {
        let t = l.trim_start();
        !t.is_empty() && !t.starts_with('#')
    }

    /// Line index of `name` as a key (`name = ...`, `"name" = ...`,
    /// `name.sub = ...`) or as a table header (`[name]`, `[[name]]`,
    /// `[pins.name]`).
    fn key_line(&self, name: &str) -> Option<usize> {
        let tables = [
            format!("[{name}]"),
            format!("[[{name}]]"),
            format!("[pins.{name}]"),
        ];
        self.lines.iter().position(|l| {
            if !Self::is_code(l) {
                return false;
            }
            let t = l.trim();
            if tables.iter().any(|h| h == t) {
                return true;
            }
            let t = t.trim_start_matches('"');
            t.strip_prefix(name).is_some_and(|rest| {
                let rest = rest.trim_start_matches('"');
                rest.starts_with([' ', '\t', '=', '.'])
            })
        })
    }

    /// Line index of the `n`-th (1-based) line that is exactly `header`.
    fn nth_header(&self, header: &str, n: usize) -> Option<usize> {
        self.lines
            .iter()
            .enumerate()
            .filter(|(_, l)| l.trim() == header)
            .nth(n - 1)
            .map(|(i, _)| i)
    }

    /// Line index of the header of the `n`-th (1-based) `[[step]]`.
    fn step_header(&self, n: usize) -> Option<usize> {
        self.nth_header("[[step]]", n)
    }

    /// Line index of key `k` in the section whose header is at index `h`;
    /// `h` itself if the key is absent.
    fn key_in_section(&self, h: usize, k: &str) -> usize {
        self.lines[h + 1..]
            .iter()
            .take_while(|l| !l.trim_start().starts_with('['))
            .position(|l| {
                Self::is_code(l)
                    && l.trim_start()
                        .strip_prefix(k)
                        .is_some_and(|r| r.starts_with([' ', '\t', '=']))
            })
            .map_or(h, |p| h + 1 + p)
    }

    /// Line index of the header of `[table.name]` (the name bare or quoted).
    fn named_header(&self, table: &str, name: &str) -> Option<usize> {
        let bare = format!("[{table}.{name}]");
        let quoted = format!("[{table}.\"{name}\"]");
        self.lines.iter().position(|l| {
            let t = l.trim();
            Self::is_code(l) && (t == bare || t == quoted)
        })
    }

    /// Line index of `[table.name]`: its header, else the key that holds it
    /// (`name = { ... }` under `[table]`), else the `table` key.
    fn named_line(&self, table: &str, name: &str) -> Option<usize> {
        self.named_header(table, name)
            .or_else(|| self.key_line(name))
            .or_else(|| self.key_line(table))
    }

    fn line(&self, loc: Loc) -> usize {
        let idx = match loc {
            Loc::File => None,
            Loc::Key(k) => self.key_line(k),
            Loc::Step(n) => self.step_header(n),
            Loc::StepKey(n, k) => self.step_header(n).map(|h| self.key_in_section(h, k)),
            Loc::Field(t, k) => self
                .nth_header(&format!("[{t}]"), 1)
                .map(|h| self.key_in_section(h, k))
                .or_else(|| self.key_line(t)),
            Loc::Group(n) => self
                .nth_header("[[exclusive]]", n)
                .or_else(|| self.key_line("exclusive")),
            Loc::GroupKey(n, k) => self
                .nth_header("[[exclusive]]", n)
                .map(|h| self.key_in_section(h, k))
                .or_else(|| self.key_line("exclusive")),
            Loc::Named(t, n) => self.named_line(t, n),
            Loc::NamedKey(t, n, k) => self
                .named_header(t, n)
                .map(|h| self.key_in_section(h, k))
                .or_else(|| self.named_line(t, n)),
        };
        // Whole-file errors, and elements that cannot be located, are line 1.
        idx.map_or(1, |i| i + 1)
    }

    fn fail<T>(&self, loc: Loc, message: impl Into<String>) -> Result<T, Fail> {
        Err(Fail {
            message: message.into(),
            line: self.line(loc),
        })
    }

    fn parse(&self, src: &str) -> Result<Table, Fail> {
        src.parse::<Table>().map_err(|e| Fail {
            message: format!("toml syntax: {}", e.message()),
            line: e.span().map_or(1, |sp| {
                src[..sp.start].bytes().filter(|&b| b == b'\n').count() + 1
            }),
        })
    }
}

// ----------------------------------------------------------------- helpers

/// Canonical pin name grammar: `GP(0|[1-9][0-9]*)` whose number is in
/// [`VALID_DIO_MASK`].
pub(crate) fn pin_number(name: &str) -> Option<u32> {
    let digits = name.strip_prefix("GP")?;
    let canonical = digits == "0"
        || (digits.starts_with(|c: char| ('1'..='9').contains(&c))
            && digits.bytes().all(|b| b.is_ascii_digit()));
    if !canonical {
        return None;
    }
    let n: u32 = digits.parse().ok()?;
    (n < 32 && VALID_DIO_MASK & (1 << n) != 0).then_some(n)
}

fn check_keys(
    s: &Src,
    t: &Table,
    allowed: &[&str],
    step: Option<usize>,
    ctx: &str,
) -> Result<(), Fail> {
    for k in t.keys() {
        if !allowed.contains(&k.as_str()) {
            let loc = match step {
                Some(n) => Loc::StepKey(n, k),
                None => Loc::Key(k),
            };
            return s.fail(loc, format!("unknown key \"{k}\"{ctx}"));
        }
    }
    Ok(())
}

/// Check the `version` key against the one version `expected` for the file kind.
fn check_version(s: &Src, t: &Table, expected: i64) -> Result<(), Fail> {
    match t.get("version") {
        None => s.fail(Loc::File, "missing key \"version\""),
        Some(Value::Integer(v)) if *v == expected => Ok(()),
        Some(Value::Integer(v)) => s.fail(
            Loc::Key("version"),
            format!("unsupported version: expected {expected}, got {v}"),
        ),
        Some(_) => s.fail(Loc::Key("version"), "version must be an integer"),
    }
}

// -------------------------------------------------------------------- pins

/// Evaluate the `[pins]` table of a `map.toml` (the same rules in v2 and v3)
/// into the pin masks. Pins that are not listed are inputs with pull-down and
/// edge detection.
fn eval_pins(s: &Src, t: &Table) -> Result<PinMap, Fail> {
    let empty = Table::new();
    let pins = match t.get("pins") {
        None => &empty,
        Some(Value::Table(p)) => p,
        Some(_) => return s.fail(Loc::Key("pins"), "pins must be a table"),
    };

    let mut map = PinMap {
        direction: 0,
        pull_up: 0,
        pull_down: 0,
        out_default: 0,
        out_polarity: 0,
        in_polarity: 0,
        edge: 0,
        ..PinMap::default()
    };
    let mut listed = 0u32;
    for (name, v) in pins {
        let loc = Loc::Key(name);
        let Some(n) = pin_number(name) else {
            return s.fail(
                loc,
                format!("invalid pin {name}: valid pins are GP0-GP22, GP26, GP27"),
            );
        };
        let Some(cfg) = v.as_table() else {
            return s.fail(loc, format!("{name}: pin must be a table"));
        };
        check_keys(
            s,
            cfg,
            &["dir", "default", "invert", "pull", "edge"],
            None,
            &format!(" in {name}"),
        )
        .map_err(|f| Fail {
            line: s.line(loc),
            ..f
        })?;
        let bit = 1u32 << n;
        listed |= bit;
        let is_out = match cfg.get("dir") {
            None => false,
            Some(Value::String(d)) if d == "in" => false,
            Some(Value::String(d)) if d == "out" => true,
            Some(_) => return s.fail(loc, format!("{name}: dir must be \"in\" or \"out\"")),
        };
        let invert = match cfg.get("invert") {
            None => false,
            Some(Value::Boolean(b)) => *b,
            Some(_) => return s.fail(loc, format!("{name}: invert must be a boolean")),
        };
        if is_out {
            if cfg.contains_key("pull") {
                return s.fail(loc, format!("{name}: pull is not allowed on an output pin"));
            }
            if cfg.contains_key("edge") {
                return s.fail(loc, format!("{name}: edge is not allowed on an output pin"));
            }
            map.direction |= bit;
            match cfg.get("default") {
                None | Some(Value::Integer(0)) => {}
                Some(Value::Integer(1)) => map.out_default |= bit,
                Some(_) => return s.fail(loc, format!("{name}: default must be 0 or 1")),
            }
            if invert {
                map.out_polarity |= bit;
            }
        } else {
            if cfg.contains_key("default") {
                return s.fail(
                    loc,
                    format!("{name}: default is only allowed on an output pin"),
                );
            }
            match cfg.get("pull") {
                None => map.pull_down |= bit,
                Some(Value::String(p)) if p == "down" => map.pull_down |= bit,
                Some(Value::String(p)) if p == "up" => map.pull_up |= bit,
                Some(Value::String(p)) if p == "none" => {}
                Some(_) => {
                    return s.fail(
                        loc,
                        format!("{name}: pull must be \"up\", \"down\" or \"none\""),
                    )
                }
            }
            match cfg.get("edge") {
                None | Some(Value::Boolean(true)) => map.edge |= bit,
                Some(Value::Boolean(false)) => {}
                Some(_) => return s.fail(loc, format!("{name}: edge must be a boolean")),
            }
            if invert {
                map.in_polarity |= bit;
            }
        }
    }
    // Unlisted pins: input, pull-down, edge enabled.
    let unlisted = VALID_DIO_MASK & !listed;
    map.pull_down |= unlisted;
    map.edge |= unlisted;
    Ok(map)
}

// ------------------------------------------------------------------ safety

/// Unknown-key check for the `[table]` section `name` of `safety.toml`.
fn check_table_keys(s: &Src, t: &Table, allowed: &[&str], name: &str) -> Result<(), Fail> {
    for k in t.keys() {
        if !allowed.contains(&k.as_str()) {
            return s.fail(
                Loc::Field(name, k),
                format!("unknown key \"{k}\" in {name}"),
            );
        }
    }
    Ok(())
}

fn eval_watchdog(s: &Src, t: &Table) -> Result<u32, Fail> {
    let Some(w) = t.get("watchdog") else {
        return Ok(0);
    };
    let Value::Table(w) = w else {
        return s.fail(Loc::Key("watchdog"), "watchdog must be a table");
    };
    check_table_keys(s, w, &["timeout_ms"], "watchdog")?;
    let loc = Loc::Field("watchdog", "timeout_ms");
    match w.get("timeout_ms") {
        None => Ok(0),
        Some(Value::Integer(ms)) => match u32::try_from(*ms) {
            Ok(ms) if ms == 0 || (WDOG_MIN_MS..=WDOG_MAX_MS).contains(&ms) => Ok(ms),
            _ => s.fail(
                loc,
                format!("watchdog.timeout_ms must be 0 or between {WDOG_MIN_MS} and {WDOG_MAX_MS}"),
            ),
        },
        Some(_) => s.fail(loc, "watchdog.timeout_ms must be an integer"),
    }
}

fn eval_usb(s: &Src, t: &Table) -> Result<bool, Fail> {
    let Some(u) = t.get("usb") else {
        return Ok(false);
    };
    let Value::Table(u) = u else {
        return s.fail(Loc::Key("usb"), "usb must be a table");
    };
    check_table_keys(s, u, &["safe"], "usb")?;
    match u.get("safe") {
        None => Ok(false),
        Some(Value::Boolean(b)) => Ok(*b),
        Some(_) => s.fail(Loc::Field("usb", "safe"), "usb.safe must be a boolean"),
    }
}

/// The pin mask of exclusive group `n` (1-based).
fn eval_group(s: &Src, n: usize, g: &Value) -> Result<u32, Fail> {
    let Value::Table(g) = g else {
        return s.fail(
            Loc::Group(n),
            format!("exclusive group {n}: must be a table"),
        );
    };
    for k in g.keys() {
        if k != "pins" {
            return s.fail(
                Loc::GroupKey(n, k),
                format!("unknown key \"{k}\" in exclusive group {n}"),
            );
        }
    }
    let Some(pins) = g.get("pins") else {
        return s.fail(
            Loc::Group(n),
            format!("exclusive group {n}: pins is required"),
        );
    };
    let loc = Loc::GroupKey(n, "pins");
    let not_names = || format!("exclusive group {n}: pins must be an array of pin names");
    let Value::Array(pins) = pins else {
        return s.fail(loc, not_names());
    };
    let mut mask = 0u32;
    for pin in pins {
        let Value::String(name) = pin else {
            return s.fail(loc, not_names());
        };
        let Some(bit) = pin_number(name) else {
            return s.fail(
                loc,
                format!("exclusive group {n}: invalid pin \"{name}\" in pins"),
            );
        };
        if mask & (1 << bit) != 0 {
            return s.fail(
                loc,
                format!("exclusive group {n}: duplicate pin \"{name}\" in pins"),
            );
        }
        mask |= 1 << bit;
    }
    if mask.count_ones() < 2 {
        return s.fail(
            loc,
            format!("exclusive group {n}: a group needs at least 2 pins"),
        );
    }
    Ok(mask)
}

fn eval_safety(src: &str) -> Result<SafetyConfig, Fail> {
    let s = Src::new(src);
    let t = s.parse(src)?;
    check_version(&s, &t, PATTERN_SAFETY_TOML_VERSION)?;
    check_keys(
        &s,
        &t,
        &["version", "watchdog", "usb", "exclusive"],
        None,
        "",
    )?;
    let watchdog_ms = eval_watchdog(&s, &t)?;
    let usbsafe = eval_usb(&s, &t)?;
    let mut groups = Vec::new();
    if let Some(ex) = t.get("exclusive") {
        let Value::Array(entries) = ex else {
            return s.fail(
                Loc::Key("exclusive"),
                "exclusive must be an array of tables",
            );
        };
        // Checked before any group, so 17 groups are always reported as too
        // many even if one of them is also faulty.
        if entries.len() > MAX_EXCLUSIVE_GROUPS {
            return s.fail(
                Loc::Group(MAX_EXCLUSIVE_GROUPS + 1),
                format!(
                    "too many exclusive groups: {} (at most {MAX_EXCLUSIVE_GROUPS})",
                    entries.len()
                ),
            );
        }
        for (i, g) in entries.iter().enumerate() {
            groups.push(eval_group(&s, i + 1, g)?);
        }
    }
    Ok(SafetyConfig {
        watchdog_ms,
        usbsafe,
        groups,
    })
}

// ----------------------------------------------------------------- pattern

/// Convert the `hold` of step `step` to pattern ticks (1..=u32::MAX).
fn ticks(s: &Src, step: usize, unit: &str, hold: &Value) -> Result<u32, Fail> {
    let tick_ns = i64::from(PATTERN_TICK_NS);
    let loc = Loc::StepKey(step, "hold");
    let Some(h) = hold.as_integer() else {
        return s.fail(loc, format!("step {step}: hold must be an integer"));
    };
    let t = match unit {
        "tick" => h,
        "ns" => {
            if h % tick_ns != 0 {
                return s.fail(
                    loc,
                    format!("step {step}: hold {h} ns is not a multiple of {tick_ns} ns"),
                );
            }
            h / tick_ns
        }
        _ => h.saturating_mul(NS_PER_US / tick_ns),
    };
    if t < 1 {
        return s.fail(loc, format!("step {step}: hold must be at least 1 tick"));
    }
    u32::try_from(t).or_else(|_| {
        s.fail(
            loc,
            format!("step {step}: hold {h} {unit} exceeds the u32 tick range"),
        )
    })
}

fn eval_pattern(src: &str) -> Result<Vec<PatternStep>, Fail> {
    let s = Src::new(src);
    let t = s.parse(src)?;
    check_version(&s, &t, PATTERN_SAFETY_TOML_VERSION)?;
    check_keys(&s, &t, &["version", "unit", "step"], None, "")?;
    let unit = match t.get("unit") {
        None => "tick",
        Some(Value::String(u)) if ["tick", "ns", "us"].contains(&u.as_str()) => u.as_str(),
        Some(Value::String(u)) => {
            return s.fail(
                Loc::Key("unit"),
                format!("invalid unit \"{u}\": expected \"tick\", \"ns\" or \"us\""),
            )
        }
        Some(_) => return s.fail(Loc::Key("unit"), "unit must be a string"),
    };
    let steps = match t.get("step") {
        Some(Value::Array(a)) if !a.is_empty() => a,
        Some(Value::Array(_)) | None => return s.fail(Loc::File, "pattern has no steps"),
        Some(_) => return s.fail(Loc::Key("step"), "step must be an array of tables"),
    };
    let mut out = Vec::with_capacity(steps.len());
    for (i, st) in steps.iter().enumerate() {
        let n = i + 1;
        let Some(st) = st.as_table() else {
            return s.fail(Loc::Key("step"), format!("step {n}: step must be a table"));
        };
        check_keys(
            &s,
            st,
            &["out", "out_bits", "hold"],
            Some(n),
            &format!(" in step {n}"),
        )?;
        let out_bits = step_out_bits(&s, n, st)?;
        let Some(hold) = st.get("hold") else {
            return s.fail(Loc::Step(n), format!("step {n}: hold is required"));
        };
        out.push(PatternStep {
            out_bits,
            hold_ticks: ticks(&s, n, unit, hold)?,
        });
    }
    Ok(out)
}

/// The output mask of step `n` from `out` (pin names) or `out_bits`.
fn step_out_bits(s: &Src, n: usize, st: &Table) -> Result<u32, Fail> {
    match (st.get("out"), st.get("out_bits")) {
        (Some(_), Some(_)) => s.fail(
            Loc::Step(n),
            format!("step {n}: out and out_bits are mutually exclusive"),
        ),
        (None, None) => s.fail(
            Loc::Step(n),
            format!("step {n}: one of out or out_bits is required"),
        ),
        (Some(Value::Array(pins)), None) => {
            let loc = Loc::StepKey(n, "out");
            let mut bits = 0u32;
            for p in pins {
                let Some(name) = p.as_str() else {
                    return s.fail(loc, format!("step {n}: out must be an array of pin names"));
                };
                let Some(bit) = pin_number(name) else {
                    return s.fail(loc, format!("step {n}: invalid pin \"{name}\" in out"));
                };
                bits |= 1 << bit;
            }
            Ok(bits)
        }
        (Some(_), None) => s.fail(
            Loc::StepKey(n, "out"),
            format!("step {n}: out must be an array of pin names"),
        ),
        (None, Some(Value::Integer(v))) => {
            let loc = Loc::StepKey(n, "out_bits");
            let Ok(bits) = u32::try_from(*v) else {
                return s.fail(
                    loc,
                    format!("step {n}: out_bits must be between 0 and 0xffffffff"),
                );
            };
            if bits & !VALID_DIO_MASK != 0 {
                return s.fail(
                    loc,
                    format!("step {n}: out_bits 0x{bits:08x} has bits outside VALID_DIO_MASK"),
                );
            }
            Ok(bits)
        }
        (None, Some(_)) => s.fail(
            Loc::StepKey(n, "out_bits"),
            format!("step {n}: out_bits must be an integer"),
        ),
    }
}
