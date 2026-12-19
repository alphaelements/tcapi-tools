//! Replays the golden transcripts (`protocol/golden/*.txt`) through the
//! typed [`Connection`] methods.
//!
//! For every `>` request the test finds the typed method that expresses it
//! ([`dispatch`]), calls it against a fake device that answers with the
//! transcript's recorded response, and checks that
//!
//! * the method put the same command on the wire (modulo spelling: case,
//!   number base, the order of `key=value` words), and
//! * the typed result agrees with the response (`OK` is `Ok`, `ERR NAME` is
//!   the matching [`SdkError`]).
//!
//! A request the SDK refuses locally (`InvalidArgument`, nothing sent) is
//! accepted only where the transcript records an `ERR` answer.
//!
//! Nothing is skipped silently. A request that no typed method is found for
//! fails the test, with two exceptions that are decided by the transcript and
//! not by the harness:
//!
//! * `subscribe` is owned by the SDK (it switches the stream on and off by
//!   itself and refuses the raw command), and
//! * a request the device answered `ERR UNKNOWN_CMD` is not a command at all.
//!
//! A request the typed API cannot spell by design (a key without a field, two
//! exclusive keys, a number outside the field's width) is accepted only where
//! the device refused it too, and is counted by reason.
//!
//! The pushed events of the transcripts (`< ! ...` lines) are decoded to typed
//! events, and the codec vectors of `xfer-events.txt` are checked byte by
//! byte.

mod dispatch;

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::bus::{BurstDone, BurstLoss, BurstReceiver};
use crate::connection::Connection;
use crate::error::SdkError;
use crate::protocol;
use crate::stream::{base64_decode, decode_ts_payload, TsBlock};
use crate::testutil::{pong_for, FakeDevice};
use crate::transport::Transport;
use crate::types::PushEvent;
use dispatch::{dispatch, num, num32, steps, Skip};

const GOLDEN_FILES: [&str; 25] = [
    "version-info",
    "map",
    "io",
    "pattern",
    "timestamp",
    "sync",
    "reset",
    "errors",
    "boundary",
    "events",
    "safety",
    "stream",
    "map-v3",
    "pfn-clk",
    "pfn-pwm",
    "pfn-servo",
    "pfn-shift",
    "pfn-sim",
    "spi",
    "i2c",
    "uart",
    "seq",
    "burst",
    "bus-sim",
    "xfer-events",
];

/// One request and the response the device recorded for it.
struct Exchange {
    at: String,
    request: String,
    response: Vec<String>,
}

fn golden_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/golden")
}

fn golden_text(name: &str) -> String {
    let path = golden_dir().join(format!("{name}.txt"));
    fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path:?}: {e}"))
}

/// Pair every `>` request with the response that follows it. Events ahead of
/// the response (the `! TS` of a `subscribe off`) are passed over; directives
/// are not part of a response and end the search, and a request without a
/// response (silence cases) is dropped.
fn exchanges() -> Vec<Exchange> {
    let mut out = Vec::new();
    for name in GOLDEN_FILES {
        let text = golden_text(name);
        let lines: Vec<&str> = text.lines().collect();
        let mut i = 0;
        while i < lines.len() {
            let Some(request) = lines[i].strip_prefix("> ") else {
                i += 1;
                continue;
            };
            let at = format!("{name}.txt:{}", i + 1);
            i += 1;
            while lines.get(i).is_some_and(|l| l.starts_with("< ! ")) {
                i += 1;
            }
            // The response is the header on the next line plus, for a
            // counted response, its continuation lines (`<` + three
            // spaces). Anything else after it is an event or a directive.
            let mut response = Vec::new();
            if lines
                .get(i)
                .is_some_and(|l| l.starts_with("< OK") || l.starts_with("< ERR "))
            {
                response.push(lines[i][2..].to_string());
                i += 1;
                while i < lines.len() && lines[i].starts_with("<   ") {
                    response.push(lines[i][2..].to_string());
                    i += 1;
                }
            }
            if !response.is_empty() {
                out.push(Exchange {
                    at,
                    request: request.to_string(),
                    response,
                });
            }
        }
    }
    out
}

/// A connection to a fake device that answers each command with the next
/// scripted response.
struct Rig {
    conn: Option<Connection>,
    dev: FakeDevice,
    script: Arc<Mutex<VecDeque<Vec<String>>>>,
}

impl Rig {
    fn new() -> Self {
        let script: Arc<Mutex<VecDeque<Vec<String>>>> = Arc::new(Mutex::new(VecDeque::new()));
        let (reader, writer, dev) = FakeDevice::spawn({
            let script = Arc::clone(&script);
            move |cmd| {
                if let Some(reply) = script.lock().expect("script").pop_front() {
                    return reply;
                }
                if cmd == "version" {
                    return vec!["OK fw=0.1.3 proto=2".to_string()];
                }
                pong_for(cmd).unwrap_or_else(|| vec!["ERR UNKNOWN_CMD".to_string()])
            }
        });
        let mut transport = Transport::from_io(Box::new(reader), Box::new(writer));
        transport.set_timeout(Duration::from_millis(500));
        let conn = Connection::establish(transport, "golden".into()).expect("open");
        Self {
            conn: Some(conn),
            dev,
            script,
        }
    }
}

// ---------------------------------------------------------------- spelling

/// Spelling-independent form of one word: numbers in decimal (a `0x` number
/// wider than 64 bits keeps its hex digits without leading zeros), decimals
/// in the shortest form.
fn canon_piece(piece: &str) -> String {
    if let Some(n) = num(piece) {
        return n.to_string();
    }
    if let Some(hex) = piece.strip_prefix("0x") {
        if !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return format!("0x{}", hex.trim_start_matches('0'));
        }
    }
    let body = piece.strip_prefix('-').unwrap_or(piece);
    if let Some((int, frac)) = body.split_once('.') {
        let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
        if digits(int) && digits(frac) {
            if let Ok(value) = piece.parse::<f64>() {
                return value.to_string();
            }
        }
    }
    piece.to_string()
}

/// Spelling-independent form of a command line: lower case, numbers
/// normalised, the `key=value` words in a fixed order (except in sequences,
/// where the order of the words is the order of the operations), and the
/// ignored repeat of `pattern run once` dropped.
fn canon(line: &str) -> String {
    let lower = line.to_ascii_lowercase();
    let mut words: Vec<String> = lower
        .split_whitespace()
        .map(|word| {
            let mut out = String::new();
            let mut piece = String::new();
            for c in word.chars() {
                if matches!(c, '=' | ':' | ',') {
                    out.push_str(&canon_piece(&piece));
                    out.push(c);
                    piece.clear();
                } else {
                    piece.push(c);
                }
            }
            out.push_str(&canon_piece(&piece));
            out
        })
        .collect();
    if words.starts_with(&["pattern".into(), "run".into(), "once".into()]) {
        words.truncate(3);
    }
    let ordered = !(lower.starts_with("bus seq run") || lower.starts_with("bus seq add"));
    if ordered {
        let mut keyed: Vec<String> = words.iter().filter(|w| w.contains('=')).cloned().collect();
        keyed.sort();
        let mut keyed = keyed.into_iter();
        for word in &mut words {
            if word.contains('=') {
                *word = keyed.next().expect("as many keyed words as slots");
            }
        }
    }
    words.join(" ")
}

#[test]
fn canon_ignores_spelling_but_not_values() {
    assert_eq!(canon("PING 0xFFFFFFFF"), canon("ping 4294967295"));
    assert_eq!(
        canon("pattern add 0x1:5 0x2:0xa"),
        canon("pattern add 1:5 2:10")
    );
    assert_eq!(canon("pattern run once 3"), canon("pattern run once"));
    assert_ne!(canon("write 0x1 0x1"), canon("write 0x1 0x3"));
    assert_ne!(canon("pattern run loop 3"), canon("pattern run loop 4"));
}

#[test]
fn canon_orders_keys_numbers_and_decimals_but_not_sequence_operations() {
    assert_eq!(
        canon("spi cfg s0 hz=0x7a120 mode=1"),
        canon("spi cfg s0 mode=1 hz=500000")
    );
    assert_eq!(
        canon("pwm set led0 duty_pct=50.0 freq_hz=1000"),
        canon("pwm set led0 freq_hz=1000 duty_pct=50")
    );
    assert_eq!(
        canon("shift set leds0 value=0x00AB"),
        canon("shift set leds0 value=0xab")
    );
    assert_eq!(
        canon("clk start clk0,clk1 phase_deg=0,90"),
        canon("clk start clk0,clk1 phase_deg=0,90.0")
    );
    assert_ne!(
        canon("bus seq run i0 wait ms=1 set pin=1 level=1"),
        canon("bus seq run i0 set pin=1 level=1 wait ms=1")
    );
    assert_ne!(canon("spi cfg s0 hz=1"), canon("spi cfg s0 hz=2"));
}

// ------------------------------------------------------------------ replay

#[test]
fn typed_methods_agree_with_every_golden_exchange() {
    let exchanges = exchanges();
    assert!(exchanges.len() > 2000, "golden set looks truncated");

    let mut rig = Rig::new();
    let mut exercised = BTreeSet::new();
    let mut local_rejections = 0usize;
    let mut skipped: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut unsupported: Vec<String> = Vec::new();
    let mut accepted_but_unrepresentable: Vec<String> = Vec::new();

    for ex in &exchanges {
        if rig.conn.is_none() {
            rig = Rig::new();
        }
        let ctx = format!("{} `{}`", ex.at, ex.request);
        let header = &ex.response[0];

        // The SDK owns the device subscription; no typed method sends it.
        if ex
            .request
            .split_whitespace()
            .next()
            .is_some_and(|w| w.eq_ignore_ascii_case("subscribe"))
        {
            *skipped.entry("subscribe is owned by the SDK").or_default() += 1;
            continue;
        }
        // A name the device does not know is not a command.
        if header == "ERR UNKNOWN_CMD" {
            *skipped
                .entry("the device answered ERR UNKNOWN_CMD")
                .or_default() += 1;
            continue;
        }

        let sent_before = rig.dev.commands().len();
        *rig.script.lock().expect("script") = VecDeque::from([ex.response.clone()]);
        let called = dispatch(&mut rig, &ex.request);
        rig.script.lock().expect("script").clear();
        let (method, call) = match called {
            Ok(called) => called,
            Err(Skip::Unsupported) => {
                unsupported.push(ctx);
                continue;
            }
            Err(Skip::Unrepresentable(why)) => {
                if header.starts_with("ERR ") {
                    *skipped.entry(why).or_default() += 1;
                } else {
                    accepted_but_unrepresentable.push(format!("{ctx}: {why}"));
                }
                continue;
            }
        };
        exercised.insert(method);

        let sent: Vec<String> = rig.dev.commands()[sent_before..].to_vec();
        match (&call, header.strip_prefix("ERR ")) {
            (Err(SdkError::InvalidArgument(_)), Some(_)) => {
                // Refused on the host before sending; the device would have
                // answered ERR as well (R-PIN2, R-M1 and friends).
                assert!(sent.is_empty(), "{ctx}: refused locally but sent {sent:?}");
                local_rejections += 1;
                continue;
            }
            (Ok(()), None) => {}
            (Err(e), Some(name)) => assert_eq!(
                e.to_string(),
                SdkError::from_error_code(name).to_string(),
                "{ctx}"
            ),
            (Ok(()), Some(name)) => panic!("{ctx}: device answered ERR {name}, method succeeded"),
            (Err(SdkError::InvalidArgument(_)), None) if method == "write" => {
                // The device ignores `write` value bits outside the mask,
                // including non-DIO bits; the SDK is stricter (R-PIN2) and
                // refuses a value word outside the DIO pins.
                assert!(sent.is_empty(), "{ctx}: refused locally but sent {sent:?}");
                continue;
            }
            (Err(e), None) => panic!("{ctx}: device answered `{header}`, method failed: {e}"),
        }

        if method == "pattern_add" {
            // Long requests may need more lines in the SDK's canonical
            // spelling; compare the step lists.
            let wire: Vec<String> = sent
                .iter()
                .flat_map(|l| {
                    l.strip_prefix("pattern add ")
                        .expect("pattern add")
                        .split(' ')
                })
                .map(str::to_string)
                .collect();
            let golden: Vec<String> = canon(&ex.request)
                .strip_prefix("pattern add ")
                .expect("pattern add")
                .split(' ')
                .map(str::to_string)
                .collect();
            let wire: Vec<String> = wire.iter().map(|s| canon(s)).collect();
            if call.is_ok() {
                assert_eq!(wire, golden, "{ctx}");
            } else {
                // The first refused line ends the upload.
                assert!(golden.starts_with(&wire), "{ctx}: sent {wire:?}");
            }
        } else {
            assert_eq!(sent.len(), 1, "{ctx}: sent {sent:?}");
            assert_eq!(canon(&sent[0]), canon(&ex.request), "{ctx}");
        }
    }

    assert!(
        unsupported.is_empty(),
        "{} golden requests have no typed method (and are not an unknown command):\n{}",
        unsupported.len(),
        unsupported.join("\n")
    );
    assert!(
        accepted_but_unrepresentable.is_empty(),
        "{} requests the device accepted cannot be spelled by the typed API:\n{}",
        accepted_but_unrepresentable.len(),
        accepted_but_unrepresentable.join("\n")
    );

    for method in COMMAND_METHODS {
        assert!(
            exercised.contains(method),
            "no golden exchange exercised `{method}`"
        );
    }
    assert!(
        local_rejections > 0,
        "expected some golden ERR cases to be refused locally"
    );
    // The typed API must carry the bulk of the transcripts; what it cannot
    // spell is a minority of refused requests.
    let skipped_total: usize = skipped.values().sum();
    assert!(
        skipped_total < exchanges.len() / 4,
        "too many requests skipped ({skipped_total} of {}): {skipped:#?}",
        exchanges.len()
    );
}

/// Every typed command method the golden transcripts must exercise.
const COMMAND_METHODS: [&str; 99] = [
    "version",
    "caps",
    "caps_fn_page",
    "info",
    "ping",
    "set_device_number",
    "read",
    "write",
    "state",
    "map_get",
    "map_save",
    "map_default",
    "map_usage",
    "map_fn_page",
    "map_stage_begin",
    "map_stage_row",
    "map_check",
    "map_commit",
    "pattern_add",
    "pattern_run_once",
    "pattern_run_loop",
    "pattern_stop",
    "pattern_reset",
    "pattern_status",
    "ts_arm",
    "ts_get",
    "ts_status",
    "ts_disarm",
    "xfer_diag",
    "sync_arm",
    "sync_master",
    "sync_start",
    "sync_stop",
    "sync_disarm",
    "sync_status",
    "sync_period",
    "sync_set_period",
    "sync_start_at",
    "help",
    "system_reset",
    "bootsel_reset",
    "wdog",
    "safety",
    "failsafe_clear",
    "outputs_reset",
    "excl_set",
    "excl_clear",
    "excl_get",
    "usbsafe",
    "rstinfo",
    "pads",
    "pwm_set",
    "pwm_start",
    "pwm_stop",
    "pwm_state",
    "servo_set",
    "servo_move",
    "servo_release",
    "servo_start",
    "servo_stop",
    "servo_state",
    "clk_set",
    "clk_start",
    "clk_stop",
    "clk_state",
    "shift_cfg",
    "shift_get",
    "shift_set",
    "shift_update",
    "shift_start",
    "shift_stop",
    "shift_read",
    "spi_caps",
    "spi_cfg",
    "spi_xfer",
    "i2c_caps",
    "i2c_cfg",
    "i2c_read",
    "i2c_write",
    "i2c_write_read",
    "i2c_scan",
    "uart_caps",
    "uart_cfg",
    "uart_send",
    "uart_rx",
    "bus_xfer",
    "bus_seq_caps",
    "bus_seq_begin",
    "bus_seq_add",
    "bus_seq_run",
    "bus_seq_run_staged",
    "bus_seq_abort",
    "bus_seq_result",
    "bus_burst_caps",
    "bus_burst_rx",
    "bus_burst_tx",
    "bus_burst_data",
    "bus_burst_abort",
    "bus_burst_stat",
];

/// The `map stage` lines `map_stage_lines` writes for a golden draft carry
/// the same items as the transcript's rows, in rows of at most 256 bytes with
/// their prefix, and are exactly the transcript's lines where the transcript
/// packed its rows the way the SDK does (a draft of one row, or rows filled
/// to the 200 byte limit).
#[test]
fn map_stage_lines_reproduce_the_golden_drafts() {
    let mut drafts = 0usize;
    let mut identical = 0usize;
    for name in GOLDEN_FILES {
        let text = golden_text(name);
        let requests: Vec<&str> = text.lines().filter_map(|l| l.strip_prefix("> ")).collect();
        let mut i = 0;
        while i < requests.len() {
            let Some(count) = requests[i]
                .strip_prefix("map stage count=")
                .and_then(num32)
                .map(|n| n as usize)
            else {
                i += 1;
                continue;
            };
            let rows = &requests[i + 1..(i + 1 + count).min(requests.len())];
            i += 1 + rows.len();
            let complete = rows.len() == count
                && rows
                    .iter()
                    .enumerate()
                    .all(|(k, r)| r.starts_with(&format!("map stage row={k} of={count} data=")));
            if !complete {
                continue;
            }
            let draft: Vec<&str> = rows
                .iter()
                .map(|r| r.split_once(" data=").expect("data=").1)
                .collect();
            let lines = crate::instance::map_stage_lines(&draft.join(";"))
                .unwrap_or_else(|e| panic!("{name}.txt: {draft:?}: {e}"));
            let items = |rows: &[String]| -> String {
                rows[1..]
                    .iter()
                    .map(|r| r.split_once(" data=").expect("data=").1)
                    .collect::<Vec<_>>()
                    .join(";")
            };
            let golden: Vec<String> = std::iter::once(format!("map stage count={count}"))
                .chain(rows.iter().map(|r| r.to_string()))
                .collect();
            assert_eq!(items(&lines), items(&golden), "{name}.txt: draft {draft:?}");
            assert!(
                lines.iter().all(|l| l.len() <= 256),
                "{name}.txt: {lines:?}"
            );
            assert_eq!(lines[0], format!("map stage count={}", lines.len() - 1));
            if count == 1 || lines == golden {
                assert_eq!(lines, golden, "{name}.txt: draft {draft:?}");
                identical += 1;
            }
            drafts += 1;
        }
    }
    assert!(drafts > 300, "only {drafts} complete drafts found");
    assert!(
        identical > 300,
        "only {identical} drafts are reproduced exactly"
    );
}

// ------------------------------------------------------------------ events

/// Every pushed event of every transcript decodes to a typed event (none is
/// `Unknown`), and between them they cover all twelve kinds the device
/// pushes, both `! TS` block versions included.
#[test]
fn every_golden_event_decodes_to_a_typed_event() {
    let mut kinds: BTreeSet<&'static str> = BTreeSet::new();
    let mut ts_versions: BTreeSet<&'static str> = BTreeSet::new();
    for name in GOLDEN_FILES {
        for (n, line) in golden_text(name).lines().enumerate() {
            let Some(payload) = line.strip_prefix("< ! ") else {
                continue;
            };
            let ctx = format!("{name}.txt:{}: {line}", n + 1);
            let event =
                protocol::parse_push_event(payload).unwrap_or_else(|e| panic!("{ctx}: {e}"));
            let kind = match event {
                PushEvent::Events(_) => {
                    ts_versions.insert("input events");
                    "TS"
                }
                PushEvent::ShiftSamples(_) => {
                    ts_versions.insert("shift samples");
                    "TS"
                }
                PushEvent::PatternDone { .. } => "PATTERN_DONE",
                PushEvent::PatternTimeout { .. } => "PATTERN_TIMEOUT",
                PushEvent::Failsafe { .. } => "FAILSAFE",
                PushEvent::SeqDone(_) => "SEQ_DONE",
                PushEvent::ShiftChange(_) => "SHIFT_CHANGE",
                PushEvent::UartRx(_) => "UART_RX",
                PushEvent::UartTxDone { .. } => "UART_TX_DONE",
                PushEvent::BurstData(_) => "BD",
                PushEvent::BurstDone(_) => "BURST_DONE",
                PushEvent::ClkDone { .. } => "CLK_DONE",
                PushEvent::ServoDone { .. } => "SERVO_DONE",
                PushEvent::Loss(_) | PushEvent::Unknown { .. } => {
                    panic!("{ctx}: not a typed event: {event:?}")
                }
            };
            kinds.insert(kind);
        }
    }
    assert_eq!(
        kinds.into_iter().collect::<Vec<_>>(),
        [
            "BD",
            "BURST_DONE",
            "CLK_DONE",
            "FAILSAFE",
            "PATTERN_DONE",
            "PATTERN_TIMEOUT",
            "SEQ_DONE",
            "SERVO_DONE",
            "SHIFT_CHANGE",
            "TS",
            "UART_RX",
            "UART_TX_DONE",
        ],
        "the twelve kinds of pushed events"
    );
    assert_eq!(ts_versions.len(), 2, "both block versions: {ts_versions:?}");
}

/// The number after `key` in a `# decoded:` line: decimal, or `0x` hex.
fn decoded_field(line: &str, key: &str) -> u64 {
    let value = line
        .split_whitespace()
        .find_map(|t| t.strip_prefix(key))
        .unwrap_or_else(|| panic!("{line}: no {key}"));
    match value.strip_prefix("0x") {
        Some(hex) => u64::from_str_radix(hex, 16),
        None => value.parse(),
    }
    .unwrap_or_else(|_| panic!("{line}: bad {key}"))
}

/// The codec vectors of `xfer-events.txt`: every `line:` decodes to the bytes
/// of `bytes:` and to the event list of its `# decoded:` lines.
#[test]
fn xfer_events_vectors_decode_to_their_decoded_lists() {
    let text = golden_text("xfer-events");
    let mut cases = 0usize;
    let mut decoded: Vec<String> = Vec::new();
    let mut bytes: Option<String> = None;
    for line in text.lines() {
        if let Some(d) = line.strip_prefix("# decoded: ") {
            decoded.push(d.to_string());
        } else if let Some(b) = line.strip_prefix("bytes: ") {
            bytes = Some(b.to_string());
        } else if let Some(l) = line.strip_prefix("line: ! TS ") {
            let want_bytes = bytes.take().expect("bytes: before line:");
            assert_eq!(hex::encode(base64_decode(l).expect("base64")), want_bytes);
            let TsBlock::Events(block) = decode_ts_payload(l).expect("decodes") else {
                panic!("not an input event block: {l}");
            };
            let head = decoded.first().expect("decoded header");
            assert_eq!(u64::from(block.seq), decoded_field(head, "seq="), "{l}");
            assert_eq!(block.lost, decoded_field(head, "lost="), "{l}");
            assert_eq!(
                u64::from(block.kind.code()),
                decoded_field(head, "time_kind0="),
                "{l}"
            );
            let flags = decoded_field(head, "flags=");
            assert_eq!(block.stall, flags & 1 != 0, "{l}");
            assert_eq!(block.end, flags & 2 != 0, "{l}");
            let events = &decoded[1..];
            assert_eq!(block.events.len(), events.len(), "{l}");
            let mut ticks = decoded_field(head, "time0=");
            for (got, want) in block.events.iter().zip(events) {
                ticks += decoded_field(want, "dt=");
                let pins = u32::try_from(decoded_field(want, "pins=")).expect("32 bit pins");
                assert_eq!((got.ticks, got.inputs), (ticks, pins), "{l}");
            }
            decoded.clear();
            cases += 1;
        }
    }
    assert!(cases >= 12, "only {cases} codec vectors found");
}

// ------------------------------------------------------------------- burst

/// Byte `index` of what a `~ spi_target reply=pattern:<n>` target sends
/// (protocol/golden/README.md, "Directives").
fn burst_pattern(index: usize) -> u8 {
    (((index * 31) ^ (index >> 8)) & 0xff) as u8
}

/// Replay the `! BD` and `! BURST_DONE` lines of every case of `burst.txt`
/// through a [`BurstReceiver`] and compare its verdict with each
/// `~ expect_burst`: the host reference judges a burst as the firmware's
/// reference receiver does (SPEC-P3-BURST AC2), loss words included.
#[test]
fn burst_receiver_reaches_the_golden_verdicts() {
    let text = golden_text("burst");
    let mut receiver = BurstReceiver::new();
    let mut data: Vec<u8> = Vec::new();
    let mut done: Option<BurstDone> = None;
    let mut ok = 0usize;
    let mut losses: BTreeSet<&'static str> = BTreeSet::new();
    for (n, line) in text.lines().enumerate() {
        let ctx = format!("burst.txt:{}", n + 1);
        if line.starts_with("# --- ") {
            receiver = BurstReceiver::new();
            data.clear();
            done = None;
        } else if let Some(payload) = line.strip_prefix("< ! BD ") {
            match protocol::parse_push_event(&format!("BD {payload}")) {
                Ok(PushEvent::BurstData(block)) => {
                    // A block after a loss is refused: it adds no data.
                    if let Ok(bytes) = receiver.accept(&block) {
                        data.extend_from_slice(bytes);
                    }
                }
                Ok(other) => panic!("{ctx}: not a data block: {other:?}"),
                Err(_) => {
                    receiver.malformed();
                }
            }
        } else if let Some(rest) = line.strip_prefix("< ! BURST_DONE") {
            done = Some(
                crate::bus::parse_burst_done(rest.trim()).unwrap_or_else(|e| panic!("{ctx}: {e}")),
            );
        } else if let Some(args) = line.strip_prefix("~ expect_burst ") {
            let verdict = match &done {
                Some(done) => receiver.finish(done),
                None => Err(receiver.loss().unwrap_or(BurstLoss::Incomplete {
                    expected: 0,
                    got: receiver.bytes(),
                })),
            };
            let args: Vec<&str> = args.split_whitespace().collect();
            match (args[0], verdict) {
                ("ok", Ok(bytes)) => {
                    for arg in &args[1..] {
                        match arg.split_once('=') {
                            Some(("bytes", n)) => {
                                assert_eq!(n.parse::<u32>().expect("bytes="), bytes, "{ctx}");
                                assert_eq!(data.len(), bytes as usize, "{ctx}");
                            }
                            Some(("data", "pattern")) => {
                                let want: Vec<u8> = (0..data.len()).map(burst_pattern).collect();
                                assert_eq!(data, want, "{ctx}: data differs from the pattern");
                            }
                            Some(("data", hex)) => {
                                assert_eq!(hex::encode(&data), hex, "{ctx}");
                            }
                            _ => panic!("{ctx}: unknown expect_burst argument {arg}"),
                        }
                    }
                    ok += 1;
                }
                (loss, Err(found)) if loss.strip_prefix("loss=") == Some(found.name()) => {
                    losses.insert(found.name());
                }
                (want, got) => panic!("{ctx}: expect_burst {want}, the receiver says {got:?}"),
            }
            receiver = BurstReceiver::new();
            data.clear();
            done = None;
        }
    }
    assert_eq!(ok, 3, "the receive bursts that arrive whole");
    assert_eq!(
        losses.into_iter().collect::<Vec<_>>(),
        ["incomplete", "not_done", "seq_gap"],
        "the losses the transcript shows"
    );
}

#[test]
fn pattern_steps_parse_in_both_bases() {
    let parsed = steps(&["0x1:5", "2:0xa"]).expect("steps");
    assert_eq!(
        parsed
            .iter()
            .map(|s| (s.out_bits, s.hold_ticks))
            .collect::<Vec<_>>(),
        [(1, 5), (2, 10)]
    );
    assert!(steps(&["1"]).is_none());
}
