//! `map.toml` schema v3 (`docs/config-files.md` section 2, the TOML form of
//! `tcapi-dio/docs/20-pin-map.md` section 4): the pin masks of `[pins]`, the
//! function instances of `[fn.<name>]` and the wirings of `[target.<name>]`.
//!
//! Reading evaluates a file into a [`MapDocument`]; writing renders a document
//! back into one canonical text that reads back equal; [`MapDocument::to_draft`]
//! renders the text the device reads over `map stage` (`docs/20-pin-map.md`
//! section 8.2), which [`Connection::apply_map`](crate::Connection::apply_map)
//! sends, checks and commits.
//!
//! The SDK checks the shape (types, the common keys `kind` / `autostart` /
//! `safety`, the known kinds). The keys that depend on a kind (`pin`,
//! `freq_hz`, `sck`, ...), their ranges and the owner of every pin are the
//! device's to judge (`map check`: `ERR BAD_MAP`, `ERR NO_RESOURCE`), so they
//! are kept as they are written.

use std::fmt::{self, Write as _};
use std::path::Path;

use serde::{Deserialize, Serialize};
use toml::{Table, Value};

use super::{check_keys, check_version, eval_pins, ConfigError, Fail, Loc, Src};
use crate::error::{Result, SdkError};
use crate::instance::{check_fn_id, FnKind};
use crate::types::{PinMap, VALID_DIO_MASK};

/// The `version` of a `map.toml`. A file with another version, a v2 file
/// included, is refused and never converted.
pub const MAP_TOML_VERSION: i64 = 3;

/// Keys of a `[fn.*]` table the SDK itself reads; every other key is a
/// parameter of the kind.
const FN_COMMON_KEYS: [&str; 3] = ["kind", "autostart", "safety"];

/// Keys of a `[target.*]` table the SDK itself reads.
const TARGET_COMMON_KEYS: [&str; 2] = ["profile", "fn"];

// ------------------------------------------------------------------- types

/// A value of a parameter in `[fn.*]` / `[target.*]`; the TOML type is kept
/// (`1` is an integer, `1.0` a real number).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum MapValue {
    String(String),
    /// Signed 64 bit; a hexadecimal spelling (`0x48`) is the number.
    Integer(i64),
    /// Finite only: `nan` and `inf` are refused when reading.
    Float(f64),
    Bool(bool),
    Array(Vec<MapValue>),
    /// A nested table (`pin.reset = "GP8"`), in file order.
    Table(Vec<(String, MapValue)>),
}

impl fmt::Display for MapValue {
    /// The value as an inline TOML value, the form [`write_map`] writes.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::String(s) => f.write_str(&quote(s)),
            Self::Integer(i) => write!(f, "{i}"),
            Self::Float(x) => write!(f, "{x:?}"),
            Self::Bool(b) => write!(f, "{b}"),
            Self::Array(items) => {
                f.write_char('[')?;
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        f.write_str(", ")?;
                    }
                    write!(f, "{item}")?;
                }
                f.write_char(']')
            }
            Self::Table(entries) if entries.is_empty() => f.write_str("{}"),
            Self::Table(entries) => {
                f.write_str("{ ")?;
                for (i, (k, v)) in entries.iter().enumerate() {
                    if i > 0 {
                        f.write_str(", ")?;
                    }
                    write!(f, "{} = {v}", key(k))?;
                }
                f.write_str(" }")
            }
        }
    }
}

/// The `safety` of a continuous-output instance: the level it falls back to
/// when the device runs its safe state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FnSafetySetting {
    /// `"stop_low"`.
    StopLow,
    /// `"hold"`.
    Hold,
}

impl FnSafetySetting {
    /// The word of the file and of the device.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::StopLow => "stop_low",
            Self::Hold => "hold",
        }
    }

    fn from_name(name: &str) -> Option<Self> {
        match name {
            "stop_low" => Some(Self::StopLow),
            "hold" => Some(Self::Hold),
            _ => None,
        }
    }
}

/// One `[fn.<name>]`: a function instance.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MapFn {
    /// `<name>` of `[fn.<name>]`, the instance id.
    pub name: String,
    /// One of the ten known kinds (never [`FnKind::Unknown`]).
    pub kind: FnKind,
    /// Continuous-output kinds only (`clk`, `clk_count`, `pwm`, `servo`).
    pub autostart: Option<bool>,
    /// Continuous-output kinds only.
    pub safety: Option<FnSafetySetting>,
    /// Every other key and its value, in file order.
    pub params: Vec<(String, MapValue)>,
}

/// One `[target.<name>]`: the wiring of a peripheral to a function instance.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MapTarget {
    /// `<name>` of `[target.<name>]`.
    pub name: String,
    pub profile: String,
    /// The `fn` key: the instance the peripheral is wired to. Whether it
    /// names an existing `[fn.*]` is the device's check.
    pub function: String,
    /// Every other key and its value, in file order.
    pub params: Vec<(String, MapValue)>,
}

/// An evaluated `map.toml` v3.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct MapDocument {
    /// The masks of `[pins]` (unlisted pins are inputs with pull-down and
    /// edge detection; `flags` is 0).
    pub pins: PinMap,
    /// The function instances in file order.
    pub functions: Vec<MapFn>,
    /// The wirings in file order.
    pub targets: Vec<MapTarget>,
}

// ----------------------------------------------------------------- reading

/// Parse the text of a `map.toml` (`version = 3`). `file` only labels
/// errors. A `version = 2` file is an error, not converted.
pub fn parse_map(src: &str, file: &str) -> std::result::Result<MapDocument, ConfigError> {
    eval_map(src).map_err(|f| f.in_file(file))
}

/// Read and parse a `map.toml`. Errors carry the path of the file.
pub fn load_map(path: &Path) -> Result<MapDocument> {
    let src = std::fs::read_to_string(path)?;
    Ok(parse_map(&src, &path.display().to_string())?)
}

fn eval_map(src: &str) -> std::result::Result<MapDocument, Fail> {
    let s = Src::new(src);
    let t = s.parse(src)?;
    check_version(&s, &t, MAP_TOML_VERSION)?;
    check_keys(&s, &t, &["version", "pins", "fn", "target"], None, "")?;
    let pins = eval_pins(&s, &t)?;
    let functions = match t.get("fn") {
        None => Vec::new(),
        Some(Value::Table(fns)) => fns
            .iter()
            .map(|(name, v)| eval_fn(&s, name, v))
            .collect::<std::result::Result<_, _>>()?,
        Some(_) => return s.fail(Loc::Key("fn"), "fn must be a table"),
    };
    let targets = match t.get("target") {
        None => Vec::new(),
        Some(Value::Table(targets)) => targets
            .iter()
            .map(|(name, v)| eval_target(&s, name, v))
            .collect::<std::result::Result<_, _>>()?,
        Some(_) => return s.fail(Loc::Key("target"), "target must be a table"),
    };
    Ok(MapDocument {
        pins,
        functions,
        targets,
    })
}

/// A TOML value as a [`MapValue`]; `None` for what the schema has no place
/// for (a date or time, `nan`, `inf`).
fn map_value(v: &Value) -> Option<MapValue> {
    Some(match v {
        Value::String(s) => MapValue::String(s.clone()),
        Value::Integer(i) => MapValue::Integer(*i),
        Value::Float(x) if x.is_finite() => MapValue::Float(*x),
        Value::Boolean(b) => MapValue::Bool(*b),
        Value::Array(a) => MapValue::Array(a.iter().map(map_value).collect::<Option<_>>()?),
        Value::Table(t) => MapValue::Table(table_entries(t)?),
        Value::Float(_) | Value::Datetime(_) => return None,
    })
}

fn table_entries(t: &Table) -> Option<Vec<(String, MapValue)>> {
    t.iter()
        .map(|(k, v)| Some((k.clone(), map_value(v)?)))
        .collect()
}

/// Whether the kind drives its pins continuously, which is what `autostart`
/// and `safety` describe.
fn is_continuous(kind: &FnKind) -> bool {
    matches!(
        kind,
        FnKind::Clk | FnKind::ClkCount | FnKind::Pwm | FnKind::Servo
    )
}

fn eval_fn(s: &Src, name: &str, v: &Value) -> std::result::Result<MapFn, Fail> {
    let at = Loc::Named("fn", name);
    if name.is_empty() {
        return s.fail(at, "fn: a name must not be empty");
    }
    let Value::Table(t) = v else {
        return s.fail(at, format!("fn.{name}: must be a table"));
    };
    let Some(kind) = t.get("kind") else {
        return s.fail(at, format!("fn.{name}: missing key \"kind\""));
    };
    let kind_at = Loc::NamedKey("fn", name, "kind");
    let Value::String(kind) = kind else {
        return s.fail(kind_at, format!("fn.{name}: kind must be a string"));
    };
    let kind = match FnKind::from_name(kind) {
        FnKind::Unknown(k) => return s.fail(kind_at, format!("fn.{name}: unknown kind \"{k}\"")),
        known => known,
    };
    let mut f = MapFn {
        name: name.to_string(),
        kind,
        autostart: None,
        safety: None,
        params: Vec::new(),
    };
    for (key, value) in t {
        let at = Loc::NamedKey("fn", name, key);
        match key.as_str() {
            "kind" => {}
            "autostart" => {
                let Value::Boolean(b) = value else {
                    return s.fail(at, format!("fn.{name}: autostart must be a boolean"));
                };
                check_continuous(s, at, name, &f.kind, key)?;
                f.autostart = Some(*b);
            }
            "safety" => {
                let word = value.as_str().and_then(FnSafetySetting::from_name);
                let Some(word) = word else {
                    return s.fail(
                        at,
                        format!("fn.{name}: safety must be \"stop_low\" or \"hold\", got {value}"),
                    );
                };
                check_continuous(s, at, name, &f.kind, key)?;
                f.safety = Some(word);
            }
            _ => {
                let Some(value) = map_value(value) else {
                    return s.fail(
                        at,
                        format!("fn.{name}: {key} must not be a datetime, nan or inf"),
                    );
                };
                f.params.push((key.clone(), value));
            }
        }
    }
    Ok(f)
}

/// `autostart` / `safety` exist only for the continuous-output kinds; for any
/// other kind they are unknown keys.
fn check_continuous(
    s: &Src,
    at: Loc,
    name: &str,
    kind: &FnKind,
    key: &str,
) -> std::result::Result<(), Fail> {
    if is_continuous(kind) {
        return Ok(());
    }
    s.fail(
        at,
        format!(
            "unknown key \"{key}\" for kind \"{}\" in fn.{name}",
            kind.as_str()
        ),
    )
}

fn eval_target(s: &Src, name: &str, v: &Value) -> std::result::Result<MapTarget, Fail> {
    let at = Loc::Named("target", name);
    if name.is_empty() {
        return s.fail(at, "target: a name must not be empty");
    }
    let Value::Table(t) = v else {
        return s.fail(at, format!("target.{name}: must be a table"));
    };
    let text = |key: &str| -> std::result::Result<String, Fail> {
        match t.get(key) {
            None => s.fail(at, format!("target.{name}: missing key \"{key}\"")),
            Some(Value::String(v)) => Ok(v.clone()),
            Some(_) => s.fail(
                Loc::NamedKey("target", name, key),
                format!("target.{name}: {key} must be a string"),
            ),
        }
    };
    let profile = text("profile")?;
    let function = text("fn")?;
    let mut params = Vec::new();
    for (key, value) in t {
        if TARGET_COMMON_KEYS.contains(&key.as_str()) {
            continue;
        }
        let Some(value) = map_value(value) else {
            return s.fail(
                Loc::NamedKey("target", name, key),
                format!("target.{name}: {key} must not be a datetime, nan or inf"),
            );
        };
        params.push((key.clone(), value));
    }
    Ok(MapTarget {
        name: name.to_string(),
        profile,
        function,
        params,
    })
}

// ----------------------------------------------------------------- writing

/// The pins of a [`PinMap`] that differ from an unlisted pin, one entry each.
struct PinCfg {
    pin: u32,
    out: bool,
    /// Output: driven High by default.
    default: bool,
    /// Output: inverted drive. Input: inverted sampling.
    invert: bool,
    pull: Pull,
    edge: bool,
}

#[derive(PartialEq, Clone, Copy)]
enum Pull {
    Up,
    Down,
    None,
}

impl Pull {
    fn as_str(self) -> &'static str {
        match self {
            Self::Up => "up",
            Self::Down => "down",
            Self::None => "none",
        }
    }
}

fn invalid(msg: impl Into<String>) -> SdkError {
    SdkError::InvalidArgument(format!("map document: {}", msg.into()))
}

/// The pins whose setting differs from an unlisted pin (input, pull-down,
/// edge detection, not inverted), in pin order. A map the file format cannot
/// express (a mask outside `VALID_DIO_MASK`, `flags` set, a setting that
/// contradicts the direction) is refused rather than written differently.
fn pin_cfgs(map: &PinMap) -> Result<Vec<PinCfg>> {
    if map.flags != 0 {
        return Err(invalid("pins.flags must be 0"));
    }
    let masks = [
        ("direction", map.direction),
        ("pull_up", map.pull_up),
        ("pull_down", map.pull_down),
        ("out_default", map.out_default),
        ("out_polarity", map.out_polarity),
        ("in_polarity", map.in_polarity),
        ("edge", map.edge),
    ];
    if let Some((name, mask)) = masks.iter().find(|(_, m)| m & !VALID_DIO_MASK != 0) {
        return Err(invalid(format!(
            "pins.{name} 0x{mask:08x} has bits outside VALID_DIO_MASK"
        )));
    }
    let mut cfgs = Vec::new();
    for pin in (0..32).filter(|n| VALID_DIO_MASK & (1 << n) != 0) {
        let bit = 1u32 << pin;
        let has = |mask: u32| mask & bit != 0;
        let out = has(map.direction);
        let cfg = if out {
            if has(map.pull_up) || has(map.pull_down) || has(map.edge) || has(map.in_polarity) {
                return Err(invalid(format!(
                    "GP{pin} is an output but has input settings"
                )));
            }
            PinCfg {
                pin,
                out,
                default: has(map.out_default),
                invert: has(map.out_polarity),
                pull: Pull::Down,
                edge: true,
            }
        } else {
            if has(map.out_default) || has(map.out_polarity) {
                return Err(invalid(format!(
                    "GP{pin} is an input but has output settings"
                )));
            }
            let pull = match (has(map.pull_up), has(map.pull_down)) {
                (true, true) => {
                    return Err(invalid(format!("GP{pin} has both pull-up and pull-down")))
                }
                (true, false) => Pull::Up,
                (false, true) => Pull::Down,
                (false, false) => Pull::None,
            };
            PinCfg {
                pin,
                out,
                default: false,
                invert: has(map.in_polarity),
                pull,
                edge: has(map.edge),
            }
        };
        let is_unlisted_pin = !cfg.out && cfg.pull == Pull::Down && cfg.edge && !cfg.invert;
        if !is_unlisted_pin {
            cfgs.push(cfg);
        }
    }
    Ok(cfgs)
}

/// A TOML key: bare when it can be, quoted otherwise.
fn key(k: &str) -> String {
    if !k.is_empty()
        && k.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        k.to_string()
    } else {
        quote(k)
    }
}

/// A TOML basic string.
fn quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() => out.push_str(&format!("\\u{:04X}", u32::from(c))),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// What the TOML form of a document cannot express, checked before anything
/// is written (the shapes a file read by [`parse_map`] always satisfies).
fn validate(doc: &MapDocument) -> Result<()> {
    pin_cfgs(&doc.pins)?;
    let mut seen: Vec<&str> = Vec::new();
    for f in &doc.functions {
        if f.name.is_empty() {
            return Err(invalid("a function name must not be empty"));
        }
        if seen.contains(&f.name.as_str()) {
            return Err(invalid(format!("function fn.{} appears twice", f.name)));
        }
        seen.push(&f.name);
        let ctx = format!("fn.{}", f.name);
        if let FnKind::Unknown(k) = &f.kind {
            return Err(invalid(format!("{ctx}: unknown kind \"{k}\"")));
        }
        if (f.autostart.is_some() || f.safety.is_some()) && !is_continuous(&f.kind) {
            return Err(invalid(format!(
                "{ctx}: autostart and safety do not apply to kind \"{}\"",
                f.kind.as_str()
            )));
        }
        check_entries(&ctx, &f.params, &FN_COMMON_KEYS)?;
    }
    let mut seen: Vec<&str> = Vec::new();
    for t in &doc.targets {
        if t.name.is_empty() {
            return Err(invalid("a target name must not be empty"));
        }
        if seen.contains(&t.name.as_str()) {
            return Err(invalid(format!("target.{} appears twice", t.name)));
        }
        seen.push(&t.name);
        check_entries(
            &format!("target.{}", t.name),
            &t.params,
            &TARGET_COMMON_KEYS,
        )?;
    }
    Ok(())
}

/// The entries have non-empty keys that are unique, do not repeat a common
/// key (`reserved`) and hold finite numbers only.
fn check_entries(ctx: &str, entries: &[(String, MapValue)], reserved: &[&str]) -> Result<()> {
    for (i, (k, v)) in entries.iter().enumerate() {
        if k.is_empty() {
            return Err(invalid(format!("{ctx}: a key must not be empty")));
        }
        if reserved.contains(&k.as_str()) {
            return Err(invalid(format!("{ctx}: {k} is not a parameter")));
        }
        if entries[..i].iter().any(|(other, _)| other == k) {
            return Err(invalid(format!("{ctx}: key {k} appears twice")));
        }
        check_value(&format!("{ctx}.{k}"), v)?;
    }
    Ok(())
}

fn check_value(ctx: &str, v: &MapValue) -> Result<()> {
    match v {
        MapValue::Float(x) if !x.is_finite() => Err(invalid(format!("{ctx}: nan and inf"))),
        MapValue::Array(items) => items.iter().try_for_each(|i| check_value(ctx, i)),
        MapValue::Table(entries) => check_entries(ctx, entries, &[]),
        _ => Ok(()),
    }
}

impl MapDocument {
    /// The canonical `map.toml` text of the document: `version = 3`, then
    /// `[pins]` (only pins that differ from an unlisted pin, in pin order),
    /// the `[fn.*]` and the `[target.*]` in their order. Comments, spacing
    /// and the spelling of numbers are not kept; reading the text gives back
    /// an equal document. A document the file format cannot express is an
    /// [`SdkError::InvalidArgument`], never a different file.
    pub fn to_toml(&self) -> Result<String> {
        validate(self)?;
        let mut out = format!("version = {MAP_TOML_VERSION}\n\n[pins]\n");
        for c in pin_cfgs(&self.pins)? {
            let mut attrs = vec![format!("dir = \"{}\"", if c.out { "out" } else { "in" })];
            if c.out {
                if c.default {
                    attrs.push("default = 1".to_string());
                }
            } else {
                if c.pull != Pull::Down {
                    attrs.push(format!("pull = \"{}\"", c.pull.as_str()));
                }
                if !c.edge {
                    attrs.push("edge = false".to_string());
                }
            }
            if c.invert {
                attrs.push("invert = true".to_string());
            }
            out.push_str(&format!("GP{} = {{ {} }}\n", c.pin, attrs.join(", ")));
        }
        for f in &self.functions {
            out.push_str(&format!(
                "\n[fn.{}]\nkind = {}\n",
                key(&f.name),
                quote(f.kind.as_str())
            ));
            if let Some(a) = f.autostart {
                out.push_str(&format!("autostart = {a}\n"));
            }
            if let Some(s) = f.safety {
                out.push_str(&format!("safety = {}\n", quote(s.as_str())));
            }
            for (k, v) in &f.params {
                out.push_str(&format!("{} = {v}\n", key(k)));
            }
        }
        for t in &self.targets {
            out.push_str(&format!(
                "\n[target.{}]\nprofile = {}\nfn = {}\n",
                key(&t.name),
                quote(&t.profile),
                quote(&t.function)
            ));
            for (k, v) in &t.params {
                out.push_str(&format!("{} = {v}\n", key(k)));
            }
        }
        Ok(out)
    }

    /// The draft the device reads over `map stage` (`docs/20-pin-map.md`
    /// section 8.2): items separated by `;`, `version=3` first, `[pins]`
    /// with one `GP<n>=<attributes>` item per pin that differs from an
    /// unlisted pin, then each `[fn.<name>]` and `[target.<name>]` after an
    /// empty item (a blank line), with `key=value` items.
    ///
    /// Strings are written bare; an array is its elements joined by `,` and
    /// a nested table is dotted keys (`pin.reset=GP8`). The list form is the
    /// one the wire reference sends (`protocol/golden/map-v3.txt`:
    /// `pin=GP7,GP8`) and the firmware reads (`tcapi-dio/src/vmap/stage.rs`,
    /// `apply_fn_item`). The dotted nested table has no counterpart in the
    /// firmware yet. This is a faithful rendering of the file, not a filter:
    /// firmware 10a51fe refuses every `[target.*]` heading
    /// (`ERR BAD_MAP section`) and, inside `[fn.*]`, every key but `kind`,
    /// `autostart`, `period_ns`, `buf` and pin-list signals (`safety`,
    /// `freq_hz`: `ERR BAD_MAP key`); the device answers and nothing is
    /// committed. What cannot be one item (a `;`, `,`, line break, control
    /// character or edge space in a string, an empty array or table, an
    /// array of arrays or tables, a name or key outside letters, digits,
    /// `_` and `-`) is an [`SdkError::InvalidArgument`] before anything is
    /// sent.
    pub fn to_draft(&self) -> Result<String> {
        validate(self)?;
        let mut items = vec![format!("version={MAP_TOML_VERSION}"), "[pins]".to_string()];
        for c in pin_cfgs(&self.pins)? {
            let mut attrs = Vec::new();
            if c.out {
                attrs.push("dir=out".to_string());
                if c.default {
                    attrs.push("def=true".to_string());
                }
            } else {
                attrs.push("dir=in".to_string());
                attrs.push(format!("pull={}", c.pull.as_str()));
                attrs.push(format!("edge={}", c.edge));
            }
            if c.invert {
                attrs.push("invert=true".to_string());
            }
            items.push(format!("GP{}={}", c.pin, attrs.join(",")));
        }
        for f in &self.functions {
            check_fn_id(&f.name)?;
            items.push(String::new());
            items.push(format!("[fn.{}]", f.name));
            items.push(format!("kind={}", f.kind.as_str()));
            if let Some(a) = f.autostart {
                items.push(format!("autostart={a}"));
            }
            if let Some(s) = f.safety {
                items.push(format!("safety={}", s.as_str()));
            }
            draft_params(&format!("fn.{}", f.name), &f.params, &mut items)?;
        }
        for t in &self.targets {
            let ctx = format!("target.{}", t.name);
            draft_word(&ctx, &t.name)?;
            items.push(String::new());
            items.push(format!("[target.{}]", t.name));
            items.push(format!("profile={}", draft_text(&ctx, &t.profile)?));
            items.push(format!("fn={}", draft_text(&ctx, &t.function)?));
            draft_params(&ctx, &t.params, &mut items)?;
        }
        Ok(items.join(";"))
    }
}

/// Write a document as `map.toml` text ([`MapDocument::to_toml`]).
pub fn write_map(doc: &MapDocument) -> Result<String> {
    doc.to_toml()
}

/// Write a document to a `map.toml` file.
pub fn save_map(path: &Path, doc: &MapDocument) -> Result<()> {
    std::fs::write(path, write_map(doc)?)?;
    Ok(())
}

/// A name or key as the draft carries it: letters, digits, `_` and `-`.
fn draft_word(ctx: &str, word: &str) -> Result<()> {
    if word.is_empty()
        || !word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(invalid(format!(
            "{ctx}: `{word}` is not a draft name (letters, digits, `_` and `-`)"
        )));
    }
    Ok(())
}

/// A string as one draft value.
fn draft_text(ctx: &str, s: &str) -> Result<String> {
    if s.chars().any(|c| c.is_control() || c == ';' || c == ',') || s.trim() != s {
        return Err(invalid(format!(
            "{ctx}: `{s}` cannot be a draft value (no `;`, `,`, control characters or edge spaces)"
        )));
    }
    Ok(s.to_string())
}

fn draft_scalar(ctx: &str, v: &MapValue) -> Result<String> {
    match v {
        MapValue::String(s) => draft_text(ctx, s),
        MapValue::Integer(i) => Ok(i.to_string()),
        MapValue::Float(x) => Ok(format!("{x:?}")),
        MapValue::Bool(b) => Ok(b.to_string()),
        MapValue::Array(_) | MapValue::Table(_) => {
            Err(invalid(format!("{ctx}: an array or table inside an array")))
        }
    }
}

fn draft_params(ctx: &str, params: &[(String, MapValue)], items: &mut Vec<String>) -> Result<()> {
    for (k, v) in params {
        draft_value(&format!("{ctx}.{k}"), "", k, v, items)?;
    }
    Ok(())
}

/// The `key=value` items of one parameter; a nested table is one item per
/// entry with the keys joined by `.` (`prefix` is the keys above this one).
fn draft_value(
    ctx: &str,
    prefix: &str,
    key: &str,
    v: &MapValue,
    items: &mut Vec<String>,
) -> Result<()> {
    draft_word(ctx, key)?;
    let path = format!("{prefix}{key}");
    match v {
        MapValue::Array(elements) => {
            if elements.is_empty() {
                return Err(invalid(format!("{ctx}: an empty array")));
            }
            let texts = elements
                .iter()
                .map(|e| draft_scalar(ctx, e))
                .collect::<Result<Vec<_>>>()?;
            items.push(format!("{path}={}", texts.join(",")));
        }
        MapValue::Table(entries) => {
            if entries.is_empty() {
                return Err(invalid(format!("{ctx}: an empty table")));
            }
            for (k, v) in entries {
                draft_value(&format!("{ctx}.{k}"), &format!("{path}."), k, v, items)?;
            }
        }
        scalar => items.push(format!("{path}={}", draft_scalar(ctx, scalar)?)),
    }
    Ok(())
}
