//! Turns one golden request line into a call of the typed [`Connection`]
//! method that expresses it.
//!
//! A request is either
//!
//! * **called**: a typed method spells it (the harness then compares what the
//!   method put on the wire with the request),
//! * **unrepresentable**: the typed API cannot say it, by design (a key the
//!   method has no field for, two exclusive keys together, a number the field
//!   cannot hold, text that is not a number). The harness only accepts that
//!   where the golden device refused the request, and counts it by reason, or
//! * **unsupported**: no typed method was found for a command that is not a
//!   refused unknown name. The harness fails on these.

use crate::bus::{
    BusTarget, CsPolarity, I2cCfg, SeqDelay, SeqOp, SeqUntil, SpiBitOrder, SpiCfg, UartCfg,
};
use crate::connection::Connection;
use crate::error::SdkError;
use crate::instance::{
    ActiveLevel, ClkMode, ClkSet, ClkStart, ClockIdle, LatchMode, PwmLevel, PwmSet, SampleEdge,
    ServoSpeed, ServoTarget, ShiftBitOrder, ShiftCfg, ShiftStart,
};
use crate::types::{EdgeMode, PatternMode, PatternStep};

use super::Rig;

/// Result of calling a typed method for one request.
pub(super) type Call = Result<(), SdkError>;

/// Why a request was not turned into a call.
pub(super) enum Skip {
    /// The typed API cannot spell the request (the reason says why).
    Unrepresentable(&'static str),
    /// Nothing matched: a command without a typed method.
    Unsupported,
}

type R<T> = Result<T, Skip>;

fn unrepresentable<T>(why: &'static str) -> R<T> {
    Err(Skip::Unrepresentable(why))
}

// ---------------------------------------------------------------- numbers

/// Digits only: decimal, or `0x` hex. No sign, no fraction.
fn uint(token: &str) -> Option<u64> {
    match token
        .strip_prefix("0x")
        .or_else(|| token.strip_prefix("0X"))
    {
        Some(hex) if !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit()) => {
            u64::from_str_radix(hex, 16).ok()
        }
        Some(_) => None,
        None if !token.is_empty() && token.bytes().all(|b| b.is_ascii_digit()) => {
            token.parse().ok()
        }
        None => None,
    }
}

pub(super) fn num(token: &str) -> Option<u64> {
    uint(token)
}

pub(super) fn num32(token: &str) -> Option<u32> {
    uint(token).and_then(|v| u32::try_from(v).ok())
}

/// `[-]digits[.digits]`: what the typed decimal fields write back.
fn decimal(token: &str) -> Option<f64> {
    let body = token.strip_prefix('-').unwrap_or(token);
    let (int, frac) = body.split_once('.').unwrap_or((body, "0"));
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    (digits(int) && digits(frac))
        .then(|| token.parse().ok())
        .flatten()
}

const NOT_UNSIGNED: &str = "a value that is not an unsigned number of the width the field has";
const NOT_DECIMAL: &str = "a value that is not a decimal number";
const NOT_A_CHOICE: &str = "a value that is none of the typed choices";

/// The `key=value` arguments of one command: every token must be one, a key
/// at most once, and each is taken by the typed field that has it.
struct Kv<'a>(Vec<(&'a str, &'a str)>);

impl<'a> Kv<'a> {
    fn new(tokens: &[&'a str]) -> R<Self> {
        let mut pairs: Vec<(&str, &str)> = Vec::new();
        for token in tokens {
            let Some((key, value)) = token.split_once('=') else {
                return unrepresentable("an argument that is not key=value");
            };
            if pairs.iter().any(|(k, _)| *k == key) {
                return unrepresentable("a key given twice");
            }
            pairs.push((key, value));
        }
        Ok(Self(pairs))
    }

    fn take(&mut self, key: &str) -> Option<&'a str> {
        let at = self.0.iter().position(|(k, _)| *k == key)?;
        Some(self.0.remove(at).1)
    }

    fn uint<T: TryFrom<u64>>(&mut self, key: &str) -> R<Option<T>> {
        self.take(key).map_or(Ok(None), |v| {
            uint(v)
                .and_then(|n| T::try_from(n).ok())
                .map(Some)
                .ok_or(Skip::Unrepresentable(NOT_UNSIGNED))
        })
    }

    fn decimal(&mut self, key: &str) -> R<Option<f64>> {
        self.take(key).map_or(Ok(None), |v| {
            decimal(v)
                .map(Some)
                .ok_or(Skip::Unrepresentable(NOT_DECIMAL))
        })
    }

    /// One of the `choices` (wire name, value).
    fn choice<T: Copy>(&mut self, key: &str, choices: &[(&str, T)]) -> R<Option<T>> {
        self.take(key).map_or(Ok(None), |v| {
            choices
                .iter()
                .find(|(name, _)| *name == v)
                .map(|(_, value)| Some(*value))
                .ok_or(Skip::Unrepresentable(NOT_A_CHOICE))
        })
    }

    /// `true` / `false` only (the typed field writes nothing else).
    fn boolean(&mut self, key: &str) -> R<Option<bool>> {
        self.choice(key, &[("true", true), ("false", false)])
    }

    /// `key=1` as a flag; absent is `false`.
    fn flag(&mut self, key: &str) -> R<bool> {
        match self.take(key) {
            None => Ok(false),
            Some("1") => Ok(true),
            Some(_) => unrepresentable("a flag with a value other than 1"),
        }
    }

    fn hex(&mut self, key: &str) -> R<Vec<u8>> {
        match self.take(key) {
            None => Ok(Vec::new()),
            Some(v) => hex_bytes(v),
        }
    }

    /// Nothing may be left: a key no typed field has is unrepresentable.
    fn finish(self) -> R<()> {
        if self.0.is_empty() {
            Ok(())
        } else {
            unrepresentable("a key the typed method has no field for")
        }
    }
}

fn hex_bytes(text: &str) -> R<Vec<u8>> {
    if text.is_empty() {
        return unrepresentable("an empty payload (the typed API omits the key)");
    }
    hex::decode(text).or(unrepresentable("a payload that is not whole hex bytes"))
}

/// The ids of a `<id>[,<id>...]` argument.
fn ids(token: &str) -> Vec<&str> {
    token.split(',').collect()
}

// ------------------------------------------------------------------ bus

fn target(kv: &mut Kv<'_>) -> R<BusTarget> {
    let addr = kv.uint::<u16>("addr")?;
    let cs = kv.uint::<u8>("cs")?;
    match (addr, cs) {
        (None, None) => Ok(BusTarget::None),
        (Some(a), None) => Ok(BusTarget::Addr(a)),
        (None, Some(n)) => Ok(BusTarget::Cs(n)),
        (Some(_), Some(_)) => unrepresentable("addr= and cs= together"),
    }
}

fn level(token: Option<&str>) -> R<bool> {
    match token {
        Some("0") => Ok(false),
        Some("1") => Ok(true),
        _ => unrepresentable("a level that is not 0 or 1"),
    }
}

/// One `xfer` / `wait` / ... operation of a sequence from its `key=value`
/// tokens.
fn seq_op(name: &str, tokens: &[&str]) -> R<SeqOp> {
    let mut kv = Kv::new(tokens)?;
    let op = match name {
        "xfer" => {
            let target = target(&mut kv)?;
            SeqOp::Xfer {
                target,
                tx: kv.hex("tx")?,
                rx: kv.uint("rx")?,
                keep: kv.flag("keep")?,
                unstick: kv.flag("unstick")?,
            }
        }
        "wait" => match (kv.uint::<u32>("us")?, kv.uint::<u32>("ms")?) {
            (Some(us), None) => SeqOp::Wait(SeqDelay::Us(us)),
            (None, Some(ms)) => SeqOp::Wait(SeqDelay::Ms(ms)),
            _ => return unrepresentable("wait without exactly one of us= and ms="),
        },
        "set" => {
            let pin = kv.uint::<u8>("pin")?;
            let lvl = level(kv.take("level"))?;
            match pin {
                Some(pin) => SeqOp::Set { pin, level: lvl },
                None => return unrepresentable("an operation without its required key"),
            }
        }
        "waitpin" => {
            let pin = kv.uint::<u8>("pin")?;
            let lvl = level(kv.take("level"))?;
            match (pin, kv.uint::<u32>("timeout_ms")?) {
                (Some(pin), Some(timeout_ms)) => SeqOp::WaitPin {
                    pin,
                    level: lvl,
                    timeout_ms,
                },
                _ => return unrepresentable("an operation without its required key"),
            }
        }
        "repeat" => match kv.uint::<u32>("n")? {
            Some(n) => SeqOp::Repeat { n },
            None => return unrepresentable("an operation without its required key"),
        },
        "loop" => {
            let until = match kv.take("until") {
                Some("ack") => SeqUntil::Ack,
                Some(cond) => {
                    let mut parts = cond.strip_prefix("data").unwrap_or("").split(':');
                    match (parts.next(), parts.next(), parts.next(), parts.next()) {
                        (Some(i), Some(m), Some(v), None) => match (num32(i), num32(m), num32(v)) {
                            (Some(index), Some(mask), Some(value)) => {
                                SeqUntil::Data { index, mask, value }
                            }
                            _ => return unrepresentable("an until= condition that is not typed"),
                        },
                        _ => return unrepresentable("an until= condition that is not typed"),
                    }
                }
                None => return unrepresentable("an operation without its required key"),
            };
            match (kv.uint::<u32>("max")?, kv.uint::<u32>("timeout_ms")?) {
                (Some(max), Some(timeout_ms)) => SeqOp::Loop {
                    max,
                    timeout_ms,
                    until,
                },
                _ => return unrepresentable("an operation without its required key"),
            }
        }
        "end" => SeqOp::End,
        _ => return unrepresentable("an operation name the typed enum has no variant for"),
    };
    kv.finish()?;
    Ok(op)
}

fn seq_ops(tokens: &[&str]) -> R<Vec<SeqOp>> {
    let mut ops = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let name = tokens[i];
        if name.contains('=') {
            return unrepresentable("an argument before any operation name");
        }
        let mut j = i + 1;
        while j < tokens.len() && tokens[j].contains('=') {
            j += 1;
        }
        // A word that is not an operation name still starts an operation and
        // `seq_op` refuses it.
        ops.push(seq_op(name, &tokens[i + 1..j])?);
        i = j;
    }
    Ok(ops)
}

// -------------------------------------------------------------- dispatch

pub(super) fn steps(args: &[&str]) -> Option<Vec<PatternStep>> {
    args.iter()
        .map(|a| {
            let (out, hold) = a.split_once(':')?;
            Some(PatternStep {
                out_bits: num32(out)?,
                hold_ticks: num32(hold)?,
            })
        })
        .collect()
}

/// Call the typed method for `request`. The name of the method is returned
/// with its result.
pub(super) fn dispatch(rig: &mut Rig, request: &str) -> R<(&'static str, Call)> {
    let lower = request.to_ascii_lowercase();
    let words: Vec<&str> = lower.split_whitespace().collect();
    let conn = rig.conn.as_mut().expect("connection");
    // The stage rows carry draft text, which keeps its case.
    let original: Vec<&str> = request.split_whitespace().collect();
    let r = match words.as_slice() {
        ["version"] => ("version", conn.version().map(drop)),
        ["caps"] => ("caps", conn.caps().map(drop)),
        ["caps", "fn"] => ("caps_fn_page", conn.caps_fn_page(None).map(drop)),
        ["caps", "fn", from] => {
            let from = num32(from).ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?;
            ("caps_fn_page", conn.caps_fn_page(Some(from)).map(drop))
        }
        ["info"] => ("info", conn.info().map(drop)),
        ["ping", n] => (
            "ping",
            conn.ping(num32(n).ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?)
                .map(drop),
        ),
        ["devnum", n] => (
            "set_device_number",
            conn.set_device_number(
                num(n)
                    .and_then(|v| u8::try_from(v).ok())
                    .ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?,
            ),
        ),
        ["read"] => ("read", conn.read().map(drop)),
        ["state"] => ("state", conn.state().map(drop)),
        ["write", v, m] => (
            "write",
            conn.write(
                num32(v).ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?,
                num32(m).ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?,
            ),
        ),
        ["map", "get"] => ("map_get", conn.map_get().map(drop)),
        ["map", "save"] => ("map_save", conn.map_save()),
        ["map", "default"] => ("map_default", conn.map_default()),
        ["map", "usage"] => ("map_usage", conn.map_usage().map(drop)),
        ["map", "fn"] => ("map_fn_page", conn.map_fn_page(None).map(drop)),
        ["map", "fn", from] => {
            let from = num32(from).ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?;
            ("map_fn_page", conn.map_fn_page(Some(from)).map(drop))
        }
        ["map", "check"] => ("map_check", conn.map_check()),
        ["map", "commit"] => ("map_commit", conn.map_commit(false).map(drop)),
        ["map", "commit", "force"] => ("map_commit", conn.map_commit(true).map(drop)),
        ["map", "stage", count] if count.starts_with("count=") => {
            let n = num32(&count["count=".len()..]).ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?;
            ("map_stage_begin", conn.map_stage_begin(n))
        }
        ["map", "stage", row, of, _data] if row.starts_with("row=") && of.starts_with("of=") => {
            let i = num32(&row["row=".len()..]).ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?;
            let n = num32(&of["of=".len()..]).ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?;
            let original_data = original
                .get(4)
                .and_then(|t| t.strip_prefix("data="))
                .ok_or(Skip::Unrepresentable("a row without data="))?;
            ("map_stage_row", conn.map_stage_row(i, n, original_data))
        }
        ["pattern", "add", args @ ..] if !args.is_empty() => (
            "pattern_add",
            conn.pattern_add(&steps(args).ok_or(Skip::Unrepresentable(
                "a pattern step that is not <bits>:<ticks>",
            ))?)
            .map(drop),
        ),
        ["pattern", "run", "once", ..] => ("pattern_run_once", conn.pattern_run_once()),
        ["pattern", "run", "loop", n] => (
            "pattern_run_loop",
            conn.pattern_run_loop(
                num(n)
                    .and_then(|v| u16::try_from(v).ok())
                    .ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?,
            ),
        ),
        ["pattern", "stop"] => ("pattern_stop", conn.pattern_stop()),
        ["pattern", "reset"] => ("pattern_reset", conn.pattern_reset()),
        ["pattern", "status"] => ("pattern_status", conn.pattern_status().map(drop)),
        ["ts", "arm", mask, mode] => {
            let mode = match *mode {
                "rising" => EdgeMode::Rising,
                "falling" => EdgeMode::Falling,
                "both" => EdgeMode::Both,
                _ => return unrepresentable(NOT_A_CHOICE),
            };
            (
                "ts_arm",
                conn.ts_arm(
                    num32(mask).ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?,
                    mode,
                ),
            )
        }
        ["ts", "get", n] => (
            "ts_get",
            conn.ts_get(
                num(n)
                    .and_then(|v| u16::try_from(v).ok())
                    .ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?,
            )
            .map(drop),
        ),
        ["ts", "status"] => ("ts_status", conn.ts_status().map(drop)),
        ["ts", "disarm"] => ("ts_disarm", conn.ts_disarm()),
        ["xfer", "diag"] => ("xfer_diag", conn.xfer_diag().map(drop)),
        ["sync", "arm"] => ("sync_arm", conn.sync_arm()),
        ["sync", "master"] => ("sync_master", conn.sync_master(None)),
        ["sync", "master", p] => (
            "sync_master",
            conn.sync_master(Some(num32(p).ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?)),
        ),
        ["sync", "start"] => ("sync_start", conn.sync_start()),
        ["sync", "stop"] => ("sync_stop", conn.sync_stop()),
        ["sync", "disarm"] => ("sync_disarm", conn.sync_disarm()),
        ["sync", "status"] => ("sync_status", conn.sync_status().map(drop)),
        ["sync", "period"] => ("sync_period", conn.sync_period().map(drop)),
        ["sync", "period", p] => (
            "sync_set_period",
            conn.sync_set_period(num32(p).ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?)
                .map(drop),
        ),
        ["sync", "start_at", t] => (
            "sync_start_at",
            conn.sync_start_at(
                num(t).ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?,
                PatternMode::Once,
                0,
            ),
        ),
        ["sync", "start_at", t, "loop", n] => (
            "sync_start_at",
            conn.sync_start_at(
                num(t).ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?,
                PatternMode::Loop,
                num(n)
                    .and_then(|v| u16::try_from(v).ok())
                    .ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?,
            ),
        ),
        ["help"] => ("help", conn.help().map(drop)),
        ["wdog", ms] => (
            "wdog",
            conn.wdog(num32(ms).ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?),
        ),
        ["safety"] => ("safety", conn.safety().map(drop)),
        ["failsafe", "clear"] => ("failsafe_clear", conn.failsafe_clear()),
        ["outputs", "reset"] => ("outputs_reset", conn.outputs_reset()),
        ["excl", "set", masks @ ..] => {
            let masks: Option<Vec<u32>> = masks.iter().map(|m| num32(m)).collect();
            (
                "excl_set",
                conn.excl_set(&masks.ok_or(Skip::Unrepresentable(NOT_UNSIGNED))?),
            )
        }
        ["excl", "clear"] => ("excl_clear", conn.excl_clear()),
        ["excl", "get"] => ("excl_get", conn.excl_get().map(drop)),
        ["usbsafe", "on"] => ("usbsafe", conn.usbsafe(true)),
        ["usbsafe", "off"] => ("usbsafe", conn.usbsafe(false)),
        ["rstinfo"] => ("rstinfo", conn.rstinfo().map(drop)),
        ["pads"] => ("pads", conn.pads().map(drop)),
        ["reset"] => {
            let conn = rig.conn.take().expect("connection");
            ("system_reset", conn.system_reset())
        }
        ["bootsel"] => {
            let conn = rig.conn.take().expect("connection");
            ("bootsel_reset", conn.bootsel_reset())
        }
        ["pwm", ..] => pwm(conn, &words)?,
        ["servo", ..] => servo(conn, &words)?,
        ["clk", ..] => clk(conn, &words)?,
        ["shift", ..] => shift(conn, &words)?,
        ["spi", ..] | ["i2c", ..] | ["uart", ..] | ["bus", ..] => bus(conn, &words)?,
        [verb, ..] if VERBS.contains(verb) => {
            return unrepresentable("a wrong number of arguments for a command with a method");
        }
        _ => return Err(Skip::Unsupported),
    };
    Ok(r)
}

/// The first words of the commands that have typed methods: a request that
/// starts with one of them but matches no form is a malformed spelling of
/// that command, not a command without a method.
const VERBS: [&str; 24] = [
    "version", "caps", "info", "ping", "devnum", "read", "write", "state", "map", "pattern", "ts",
    "xfer", "sync", "help", "wdog", "safety", "failsafe", "outputs", "excl", "usbsafe", "rstinfo",
    "pads", "reset", "bootsel",
];

// ----------------------------------------------------------- instances

fn pwm(conn: &mut Connection, words: &[&str]) -> R<(&'static str, Call)> {
    Ok(match words {
        ["pwm", "set", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let freq_hz = kv.uint("freq_hz")?;
            let level = match (kv.decimal("duty_pct")?, kv.decimal("pulse_us")?) {
                (Some(d), None) => Some(PwmLevel::DutyPct(d)),
                (None, Some(p)) => Some(PwmLevel::PulseUs(p)),
                (None, None) => None,
                (Some(_), Some(_)) => return unrepresentable("duty_pct= and pulse_us= together"),
            };
            kv.finish()?;
            (
                "pwm_set",
                conn.pwm_set(id, &PwmSet { freq_hz, level }).map(drop),
            )
        }
        ["pwm", "start", list] => ("pwm_start", conn.pwm_start(&ids(list))),
        ["pwm", "stop", list] => ("pwm_stop", conn.pwm_stop(&ids(list))),
        ["pwm", "state", id] => ("pwm_state", conn.pwm_state(id).map(drop)),
        _ => return unrepresentable("a wrong number of arguments"),
    })
}

fn servo(conn: &mut Connection, words: &[&str]) -> R<(&'static str, Call)> {
    fn target(kv: &mut Kv<'_>) -> R<Option<ServoTarget>> {
        match (kv.decimal("pulse_us")?, kv.decimal("angle_deg")?) {
            (Some(p), None) => Ok(Some(ServoTarget::PulseUs(p))),
            (None, Some(a)) => Ok(Some(ServoTarget::AngleDeg(a))),
            (None, None) => Ok(None),
            (Some(_), Some(_)) => unrepresentable("pulse_us= and angle_deg= together"),
        }
    }
    Ok(match words {
        ["servo", "set", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let t = target(&mut kv)?;
            kv.finish()?;
            let t = t.ok_or(Skip::Unrepresentable("a servo target is required"))?;
            ("servo_set", conn.servo_set(id, t).map(drop))
        }
        ["servo", "move", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let t = target(&mut kv)?;
            let speed = match (
                kv.decimal("speed_us_per_s")?,
                kv.decimal("speed_deg_per_s")?,
            ) {
                (Some(v), None) => Some(ServoSpeed::UsPerS(v)),
                (None, Some(v)) => Some(ServoSpeed::DegPerS(v)),
                (None, None) => None,
                (Some(_), Some(_)) => return unrepresentable("two speed units together"),
            };
            kv.finish()?;
            match (t, speed) {
                (Some(t), Some(s)) => ("servo_move", conn.servo_move(id, t, s)),
                _ => return unrepresentable("a servo move needs a target and a speed"),
            }
        }
        ["servo", "release", id] => ("servo_release", conn.servo_release(id)),
        ["servo", "start", list] => ("servo_start", conn.servo_start(&ids(list))),
        ["servo", "stop", list] => ("servo_stop", conn.servo_stop(&ids(list))),
        ["servo", "state", id] => ("servo_state", conn.servo_state(id).map(drop)),
        _ => return unrepresentable("a wrong number of arguments"),
    })
}

fn clk(conn: &mut Connection, words: &[&str]) -> R<(&'static str, Call)> {
    Ok(match words {
        ["clk", "set", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let set = ClkSet {
                freq_hz: kv.decimal("freq_hz")?,
                duty_pct: kv.decimal("duty_pct")?,
                mode: kv.choice(
                    "mode",
                    &[
                        ("nearest", ClkMode::Nearest),
                        ("fractional", ClkMode::Fractional),
                    ],
                )?,
            };
            kv.finish()?;
            ("clk_set", conn.clk_set(id, &set).map(drop))
        }
        ["clk", "start", list, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let pulses = kv.uint("pulses")?;
            let phase_deg = match kv.take("phase_deg") {
                None => Vec::new(),
                Some(text) => text
                    .split(',')
                    .map(|p| decimal(p).ok_or(Skip::Unrepresentable(NOT_DECIMAL)))
                    .collect::<R<Vec<_>>>()?,
            };
            kv.finish()?;
            (
                "clk_start",
                conn.clk_start(&ids(list), &ClkStart { pulses, phase_deg }),
            )
        }
        ["clk", "stop", list] => ("clk_stop", conn.clk_stop(&ids(list))),
        ["clk", "state", id] => ("clk_state", conn.clk_state(id).map(drop)),
        _ => return unrepresentable("a wrong number of arguments"),
    })
}

fn shift(conn: &mut Connection, words: &[&str]) -> R<(&'static str, Call)> {
    const LEVELS: [(&str, ActiveLevel); 2] = [
        ("active_low", ActiveLevel::ActiveLow),
        ("active_high", ActiveLevel::ActiveHigh),
    ];
    Ok(match words {
        ["shift", "cfg", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let cfg = ShiftCfg {
                bits: kv.uint("bits")?,
                bit_order: kv.choice(
                    "bit_order",
                    &[
                        ("msb_first", ShiftBitOrder::MsbFirst),
                        ("lsb_first", ShiftBitOrder::LsbFirst),
                    ],
                )?,
                clk_idle: kv.choice(
                    "clk_idle",
                    &[("low", ClockIdle::Low), ("high", ClockIdle::High)],
                )?,
                sample_edge: kv.choice(
                    "sample_edge",
                    &[
                        ("rising", SampleEdge::Rising),
                        ("falling", SampleEdge::Falling),
                    ],
                )?,
                clk_freq_hz: kv.uint("clk_freq_hz")?,
                preload: kv.boolean("preload")?,
                latch_polarity: kv.choice("latch_polarity", &LEVELS)?,
                latch_width_cycles: kv.uint("latch_width_cycles")?,
                latch_to_clock_cycles: kv.uint("latch_to_clock_cycles")?,
                latch_mode: kv.choice(
                    "latch_mode",
                    &[
                        ("pulse_after", LatchMode::PulseAfter),
                        ("level_transparent", LatchMode::LevelTransparent),
                        ("none", LatchMode::None),
                    ],
                )?,
                oe_polarity: kv.choice("oe_polarity", &LEVELS)?,
                clear_polarity: kv.choice("clear_polarity", &LEVELS)?,
            };
            kv.finish()?;
            ("shift_cfg", conn.shift_cfg(id, &cfg).map(drop))
        }
        ["shift", "get", id] => ("shift_get", conn.shift_get(id).map(drop)),
        ["shift", "set", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let bits = kv.uint("bits")?;
            let value = kv
                .take("value")
                .ok_or(Skip::Unrepresentable("a value is required"))?;
            kv.finish()?;
            let digits = value
                .strip_prefix("0x")
                .ok_or(Skip::Unrepresentable("a value that is not 0x<hex>"))?;
            let padded = if digits.len() % 2 == 1 {
                format!("0{digits}")
            } else {
                digits.to_string()
            };
            let bytes = hex_bytes(&padded)?;
            ("shift_set", conn.shift_set(id, bits, &bytes))
        }
        ["shift", "update", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let bit = kv.uint::<u16>("bit")?;
            let value = kv.take("value");
            kv.finish()?;
            let (Some(bit), Some(value)) = (bit, value) else {
                return unrepresentable("a bit and a value are required");
            };
            let level = level(Some(value))?;
            ("shift_update", conn.shift_update(id, bit, level))
        }
        ["shift", "start", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let start = ShiftStart {
                period_us: kv.uint("period_us")?,
                notify_on_change: kv.boolean("notify_on_change")?,
                stable_reads: kv.uint("stable_reads")?,
            };
            kv.finish()?;
            ("shift_start", conn.shift_start(id, &start))
        }
        ["shift", "stop", id] => ("shift_stop", conn.shift_stop(id)),
        ["shift", "read", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let max = kv.uint("max")?;
            kv.finish()?;
            ("shift_read", conn.shift_read(id, max).map(drop))
        }
        _ => return unrepresentable("a wrong number of arguments"),
    })
}

fn bus(conn: &mut Connection, words: &[&str]) -> R<(&'static str, Call)> {
    Ok(match words {
        ["spi", "caps"] => ("spi_caps", conn.spi_caps().map(drop)),
        ["spi", "cfg", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let cfg = SpiCfg {
                mode: kv.uint("mode")?,
                hz: kv.uint("hz")?,
                bits: kv.uint("bits")?,
                order: kv.choice(
                    "order",
                    &[("msb", SpiBitOrder::Msb), ("lsb", SpiBitOrder::Lsb)],
                )?,
                cs_pol: kv.choice(
                    "cs_pol",
                    &[("low", CsPolarity::Low), ("high", CsPolarity::High)],
                )?,
                cs_setup_ns: kv.uint("cs_setup_ns")?,
                cs_hold_ns: kv.uint("cs_hold_ns")?,
                sample: kv.uint("sample")?,
            };
            kv.finish()?;
            ("spi_cfg", conn.spi_cfg(id, &cfg).map(drop))
        }
        ["spi", "xfer", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let cs = kv.uint("cs")?;
            let tx = kv.hex("tx")?;
            let rx = kv.uint("rx")?;
            kv.finish()?;
            ("spi_xfer", conn.spi_xfer(id, cs, &tx, rx).map(drop))
        }
        ["i2c", "caps"] => ("i2c_caps", conn.i2c_caps().map(drop)),
        ["i2c", "cfg", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let cfg = I2cCfg {
                hz: kv.uint("hz")?,
                pullup: kv.choice("pullup", &[("on", true), ("off", false)])?,
                stretch_ms: kv.uint("stretch_ms")?,
            };
            kv.finish()?;
            ("i2c_cfg", conn.i2c_cfg(id, &cfg).map(drop))
        }
        ["i2c", verb @ ("read" | "write" | "write_read"), id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let addr = kv.uint::<u16>("addr")?;
            let tx = kv.hex("tx")?;
            let rx = kv.uint::<u32>("rx")?;
            let unstick = kv.flag("unstick")?;
            kv.finish()?;
            let addr = addr.ok_or(Skip::Unrepresentable("an address is required"))?;
            match (*verb, rx) {
                ("read", Some(rx)) if tx.is_empty() => {
                    ("i2c_read", conn.i2c_read(id, addr, rx, unstick).map(drop))
                }
                ("write", None) => (
                    "i2c_write",
                    conn.i2c_write(id, addr, &tx, unstick).map(drop),
                ),
                ("write_read", Some(rx)) => (
                    "i2c_write_read",
                    conn.i2c_write_read(id, addr, &tx, rx, unstick).map(drop),
                ),
                _ => return unrepresentable("a payload the verb has no field for"),
            }
        }
        ["i2c", "scan", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let unstick = kv.flag("unstick")?;
            kv.finish()?;
            ("i2c_scan", conn.i2c_scan(id, unstick).map(drop))
        }
        ["uart", "caps"] => ("uart_caps", conn.uart_caps().map(drop)),
        ["uart", "cfg", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let cfg = UartCfg {
                baud: kv.uint("baud")?,
                format: kv.take("format").map(str::to_string),
            };
            kv.finish()?;
            ("uart_cfg", conn.uart_cfg(id, &cfg).map(drop))
        }
        ["uart", "send", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let tx = kv.hex("tx")?;
            kv.finish()?;
            ("uart_send", conn.uart_send(id, &tx).map(drop))
        }
        ["uart", "rx", id, "on"] => ("uart_rx", conn.uart_rx(id, true)),
        ["uart", "rx", id, "off"] => ("uart_rx", conn.uart_rx(id, false)),
        ["bus", "xfer", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let target = target(&mut kv)?;
            let tx = kv.hex("tx")?;
            let rx = kv.uint("rx")?;
            let unstick = kv.flag("unstick")?;
            kv.finish()?;
            (
                "bus_xfer",
                conn.bus_xfer(id, target, &tx, rx, unstick).map(drop),
            )
        }
        ["bus", "seq", "caps"] => ("bus_seq_caps", conn.bus_seq_caps().map(drop)),
        ["bus", "seq", "begin", id] => ("bus_seq_begin", conn.bus_seq_begin(id)),
        ["bus", "seq", "add", id, ops @ ..] => (
            "bus_seq_add",
            conn.bus_seq_add(id, &seq_ops(ops)?).map(drop),
        ),
        ["bus", "seq", "run", id] => ("bus_seq_run_staged", conn.bus_seq_run_staged(id).map(drop)),
        ["bus", "seq", "run", id, ops @ ..] => (
            "bus_seq_run",
            conn.bus_seq_run(id, &seq_ops(ops)?).map(drop),
        ),
        ["bus", "seq", "abort", id] => ("bus_seq_abort", conn.bus_seq_abort(id).map(drop)),
        ["bus", "seq", "result", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let offset = kv.uint("offset")?;
            let len = kv.uint("len")?;
            kv.finish()?;
            (
                "bus_seq_result",
                conn.bus_seq_result(id, offset, len).map(drop),
            )
        }
        ["bus", "burst", "caps"] => ("bus_burst_caps", conn.bus_burst_caps().map(drop)),
        ["bus", "burst", "rx", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let target = target(&mut kv)?;
            let len = kv.uint::<u32>("len")?;
            let tx = kv.hex("tx")?;
            let unstick = kv.flag("unstick")?;
            kv.finish()?;
            let len = len.ok_or(Skip::Unrepresentable("a length is required"))?;
            (
                "bus_burst_rx",
                conn.bus_burst_rx(id, target, len, &tx, unstick).map(drop),
            )
        }
        ["bus", "burst", "tx", id, rest @ ..] => {
            let mut kv = Kv::new(rest)?;
            let target = target(&mut kv)?;
            let len = kv.uint::<u32>("len")?;
            let unstick = kv.flag("unstick")?;
            kv.finish()?;
            let len = len.ok_or(Skip::Unrepresentable("a length is required"))?;
            (
                "bus_burst_tx",
                conn.bus_burst_tx(id, target, len, unstick).map(drop),
            )
        }
        ["bus", "burst", "data", id, data] => (
            "bus_burst_data",
            conn.bus_burst_data(id, &hex_bytes(data)?).map(drop),
        ),
        ["bus", "burst", "abort", id] => ("bus_burst_abort", conn.bus_burst_abort(id).map(drop)),
        ["bus", "burst", "stat", id] => ("bus_burst_stat", conn.bus_burst_stat(id).map(drop)),
        _ => return unrepresentable("a wrong number of arguments or an unknown subcommand"),
    })
}
