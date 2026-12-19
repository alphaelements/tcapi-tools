//! Replays every response line of the v2 golden transcripts
//! (`protocol/golden/*.txt`) through the SDK's typed parsers.
//!
//! The transcripts are the single source of truth for the wire format
//! (REF-V2 R-P4), so a parser that rejects any firmware-generated line, or a
//! typed value that does not re-encode to the same text, fails here.

use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

use tcapi_sdk::protocol::{self, Response};
use tcapi_sdk::stream::StreamMonitor;
use tcapi_sdk::{
    BlockStream, FailsafeCause, Feature, NakAt, PatternState, PushEvent, SdkError, StreamLoss,
    StuckLines, SyncStart, TimeKind,
};

const GOLDEN_FILES: [&str; 11] = [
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
];

fn golden_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../protocol/golden")
}

/// Decode the text request carried by a `~ send_hex` directive, if it is one
/// (printable text ending in CR/LF). Raw binary bytes yield `None`.
fn send_hex_request(args: &str) -> Option<String> {
    let bytes: Vec<u8> = args
        .split_whitespace()
        .map(|h| u8::from_str_radix(h, 16).expect("hex byte"))
        .collect();
    let text = String::from_utf8(bytes).ok()?;
    let trimmed = text.trim_matches(['\r', '\n']);
    let first = trimmed.chars().next()?;
    first.is_ascii_alphabetic().then(|| trimmed.to_string())
}

/// Normalized request form: lower-cased command words, arguments dropped.
fn form_of(request: &str) -> String {
    let words: Vec<String> = request
        .split_whitespace()
        .map(|w| w.to_ascii_lowercase())
        .collect();
    match words.first().map(String::as_str) {
        Some("map" | "pattern" | "ts" | "sync" | "subscribe" | "excl" | "xfer") => {
            words[..words.len().min(2)].join(" ")
        }
        Some(w) => w.to_string(),
        None => String::new(),
    }
}

/// Parse one `OK` response of the given form; `lines` are the continuation
/// lines (wire lines, with their two leading spaces).
fn check_ok(
    ctx: &str,
    form: &str,
    data: &str,
    lines: &[String],
    committed: &[String],
    seen: &mut BTreeSet<String>,
) {
    match form {
        "version" => {
            let v = protocol::parse_version(data).unwrap();
            assert_eq!(v.protocol_version, 2, "{data}");
        }
        "caps" => {
            let c = protocol::parse_caps(data).unwrap();
            assert_eq!(c.dio, 25);
            assert_eq!(c.tick_hz, 150_000_000);
            assert_eq!(c.pattern_tick_hz, 5_000_000);
            assert_eq!(c.pattern_max, 256);
            assert_eq!(c.ring, 16384);
            assert_eq!(c.evbuf, 16384);
            assert_eq!(
                (c.sync_period_min, c.sync_period_max),
                (1000, 1_500_000_000)
            );
            assert_eq!(c.warp_max, 1_500_000_000);
            // The transcripts carry the feature mask of the firmware they
            // describe; pin neither its value nor its history, only that it is
            // a mask over the defined bits (the nine `feat` bits) that
            // announces what this SDK relies on.
            assert_eq!(c.features & !Feature::MASK, 0, "undefined feat bits");
            assert!(c.has_sync() && c.has_reset() && c.has(Feature::StartAt));
            assert!(u32::from(c.out) + u32::from(c.r#in) == u32::from(c.dio));
        }
        "info" => {
            let (uid, _) = protocol::parse_info(data).unwrap();
            assert_eq!(uid, "0000000000000000");
        }
        "ping" => {
            protocol::parse_pong(data).unwrap();
        }
        "read" => {
            protocol::parse_read(data).unwrap();
        }
        "state" => {
            protocol::parse_state(data).unwrap();
        }
        "map get" => {
            let view = protocol::parse_map(data).unwrap();
            // Nothing in the transcripts sets up a function instance through
            // the digital I/O commands; the count is what `map commit` said.
            assert!(view.fn_count <= 64, "{data}");
            // A map staged in full and committed reads back as the same text:
            // the SDK's staging rows equal the ones the firmware's own tests
            // sent (same items, same row breaks).
            if committed.iter().any(|l| l.contains("GP27=")) && committed.len() > 1 {
                assert_eq!(
                    view.pins.to_stage_commands().unwrap(),
                    committed,
                    "{ctx}: staging rows differ from the golden's"
                );
            }
        }
        "map stage" | "map check" => {
            if form == "map check" {
                assert_eq!(data, "count=0");
            } else {
                assert_eq!(data, "", "bare OK expected for `{form}`");
            }
        }
        "map commit" => {
            let count = protocol::parse_count_field(data).unwrap();
            assert_eq!(lines.len() as u64, count, "{data}");
            for line in lines {
                let f: Vec<&str> = line.split_whitespace().collect();
                assert!(
                    f[0].starts_with("fn=") && f[1].starts_with("state="),
                    "{line}"
                );
            }
        }
        "pattern add" => {
            protocol::parse_pattern_total(data).unwrap();
        }
        "pattern status" => {
            let s = protocol::parse_pattern_status(data).unwrap();
            assert!(s.total <= 256);
            if s.state == PatternState::Idle {
                assert_eq!(s.total, 0, "{data}");
            }
        }
        "ts get" => {
            let (count, _overflow) = protocol::parse_ts_get_header(data).unwrap();
            assert_eq!(lines.len() as u32, count, "{data}");
            assert!(count <= u32::from(protocol::TS_GET_MAX), "{data}");
            for line in lines {
                let ev = protocol::parse_ts_event_line(line).unwrap();
                assert!(matches!(
                    ev.kind,
                    TimeKind::Local | TimeKind::Global | TimeKind::Holdover
                ));
            }
        }
        "ts status" => {
            protocol::parse_ts_status(data).unwrap();
        }
        "sync status" => {
            let st = protocol::parse_sync_status(data).unwrap();
            // A recorded drop always names its reason (parse enforces the
            // pairing); a start that did not drop never has one.
            assert_eq!(
                matches!(st.start, SyncStart::Dropped(_)),
                data.contains("start_reason="),
                "{data}"
            );
        }
        "sync period" => {
            protocol::parse_sync_period(data).unwrap();
        }
        "xfer diag" => {
            // `xfer diag` belongs to the instance API; here only its shape.
            assert!(data.starts_with("maxcycle_us="), "{data}");
        }
        "help" => {
            let count = protocol::parse_count_field(data).unwrap();
            assert_eq!(lines.len() as u64, count);
        }
        "safety" => {
            let st = protocol::parse_safety(data).unwrap();
            assert_eq!(st.failsafe, st.cause != FailsafeCause::None, "{data}");
        }
        "excl get" => {
            let masks = protocol::parse_excl_get(data, lines).unwrap();
            for mask in masks {
                assert!(mask.count_ones() >= 2, "{data}");
            }
        }
        "rstinfo" => {
            protocol::parse_rstinfo(data).unwrap();
        }
        "pads" => {
            protocol::parse_pads(data).unwrap();
        }
        "devnum" | "map save" | "map default" | "write" | "pattern run" | "pattern stop"
        | "pattern reset" | "ts arm" | "ts disarm" | "subscribe on" | "subscribe off"
        | "sync arm" | "sync master" | "sync start" | "sync stop" | "sync disarm"
        | "sync start_at" | "reset" | "bootsel" | "wdog" | "failsafe" | "outputs" | "excl set"
        | "excl clear" | "usbsafe" => {
            assert_eq!(data, "", "bare OK expected for `{form}`");
        }
        other => panic!("{ctx}: golden response for unhandled request form `{other}`: OK {data}"),
    }
    seen.insert(form.to_string());
}

#[test]
fn every_golden_response_parses() {
    let mut seen_forms = BTreeSet::new();
    let mut seen_events = BTreeSet::new();
    let mut seen_errors = BTreeSet::new();
    let mut ok_lines = 0usize;

    for name in GOLDEN_FILES {
        let path = golden_dir().join(format!("{name}.txt"));
        let text = fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path:?}: {e}"));
        let all: Vec<&str> = text.lines().collect();

        let mut request: Option<String> = None;
        // The `map stage` lines of the draft being built in this case, and
        // the draft the last successful `map commit` applied.
        let mut staged: Vec<String> = Vec::new();
        let mut committed: Vec<String> = Vec::new();
        // Name of the case being replayed (`# --- <name> ---`), so a failure
        // names the case and not only the line.
        let mut case = String::new();
        let mut i = 0usize;
        while i < all.len() {
            let line = all[i];
            i += 1;
            if let Some(heading) = line
                .strip_prefix("# --- ")
                .and_then(|h| h.strip_suffix(" ---"))
            {
                case = heading.to_string();
                staged.clear();
                committed.clear();
            }
            let ctx = format!("{name}.txt:{i} [{case}]: {line}");
            if line.starts_with("~ reboot") {
                // A restart brings the saved (or default) map back.
                committed.clear();
            }
            if let Some(req) = line.strip_prefix("> ") {
                // The committed draft stays the device's map only through
                // the map commands; anything else (`reset`, `map default`)
                // may change it.
                if !["map stage", "map commit", "map get", "map check"]
                    .iter()
                    .any(|p| req.starts_with(p))
                {
                    committed.clear();
                }
                if req.starts_with("map stage count=") {
                    staged.clear();
                }
                if req.starts_with("map stage ") {
                    staged.push(req.to_string());
                }
                request = Some(req.to_string());
            } else if let Some(args) = line.strip_prefix("~ send_hex ") {
                request = send_hex_request(args);
            } else if let Some(rest) = line.strip_prefix("< ! ") {
                match protocol::parse_push_event(rest).unwrap_or_else(|e| panic!("{ctx}: {e}")) {
                    PushEvent::Events(_) => seen_events.insert("TS"),
                    PushEvent::PatternDone { .. } => seen_events.insert("PATTERN_DONE"),
                    PushEvent::PatternTimeout { .. } => seen_events.insert("PATTERN_TIMEOUT"),
                    PushEvent::Failsafe { cause } => {
                        assert_ne!(cause, FailsafeCause::None, "{ctx}");
                        seen_events.insert("FAILSAFE")
                    }
                    other => panic!("{ctx}: unexpected event {other:?}"),
                };
            } else if let Some(code) = line.strip_prefix("< ERR ") {
                // `ERR NAME count=N` carries N continuation lines.
                let mut cont = Vec::new();
                while i < all.len() && all[i].starts_with("<   ") {
                    cont.push(all[i][2..].to_string());
                    i += 1;
                }
                assert_matches_err(&ctx, code, &cont);
                seen_errors.insert(code.split_whitespace().next().unwrap().to_string());
                match protocol::parse_response(line.strip_prefix("< ").unwrap()).unwrap() {
                    Response::Err(c) => assert_eq!(c, code),
                    other => panic!("{ctx}: {other:?}"),
                }
                request = None;
            } else if let Some(rest) = line.strip_prefix("< OK") {
                let data = rest.strip_prefix(' ').unwrap_or(rest);
                let mut cont = Vec::new();
                while i < all.len() && all[i].starts_with("<   ") {
                    cont.push(all[i][2..].to_string());
                    i += 1;
                }
                let form = form_of(
                    request
                        .as_deref()
                        .unwrap_or_else(|| panic!("{ctx}: no request")),
                );
                check_ok(&ctx, &form, data, &cont, &committed, &mut seen_forms);
                if form == "map commit" {
                    committed = std::mem::take(&mut staged);
                }
                match protocol::parse_response(line.strip_prefix("< ").unwrap()).unwrap() {
                    Response::Ok(d) => assert_eq!(d, data),
                    other => panic!("{ctx}: {other:?}"),
                }
                ok_lines += 1;
                request = None;
            }
        }
    }

    assert!(ok_lines > 500, "golden replay looks truncated: {ok_lines}");
    for form in [
        "version",
        "caps",
        "info",
        "ping",
        "read",
        "state",
        "map get",
        "map stage",
        "map commit",
        "pattern add",
        "pattern status",
        "ts get",
        "ts status",
        "sync status",
        "sync period",
        "sync start_at",
        "help",
        "devnum",
        "write",
        "wdog",
        "safety",
        "failsafe",
        "outputs",
        "excl set",
        "excl clear",
        "excl get",
        "usbsafe",
        "rstinfo",
        "pads",
    ] {
        assert!(seen_forms.contains(form), "golden never exercised `{form}`");
    }
    assert_eq!(
        seen_events,
        BTreeSet::from(["FAILSAFE", "PATTERN_DONE", "PATTERN_TIMEOUT", "TS"])
    );
    for code in [
        "BAD_PARAM",
        "BAD_MAP",
        "BUSY",
        "FLASH",
        "TOO_LONG",
        "NOT_ARMED",
        "FAILSAFE",
        "EXCLUSIVE",
        "SYNC_START_PAST",
        "NO_RESOURCE",
    ] {
        assert!(seen_errors.contains(code), "golden never exercised {code}");
    }
}

fn assert_matches_err(ctx: &str, code: &str, continuation: &[String]) {
    let err = SdkError::from_error_lines(code, continuation);
    assert!(
        !matches!(err, SdkError::UnknownDevice(_) | SdkError::Parse(_)),
        "{ctx}: error {code} has no typed SdkError ({err})"
    );
    // `ERR EXCLUSIVE group=<i> mask=0x%08x` hands both values to the caller.
    if let Some(data) = code.strip_prefix("EXCLUSIVE ") {
        let SdkError::Exclusive { group, mask } = err else {
            panic!("{ctx}: {code} is not SdkError::Exclusive");
        };
        assert_eq!(
            data,
            format!("group={group} mask=0x{mask:08x}"),
            "{ctx}: round trip"
        );
        return;
    }
    // The count of a multi-line error and its lines agree and are kept.
    let announced = code
        .split_whitespace()
        .find_map(|t| t.strip_prefix("count="))
        .map(|n| n.parse::<usize>().unwrap());
    assert_eq!(announced.unwrap_or(0), continuation.len(), "{ctx}");
    match err {
        SdkError::BadMap { word, details } => {
            assert_eq!(details.len(), continuation.len(), "{ctx}");
            // A reason word and a pin list never come together.
            assert!(word.is_none() || details.is_empty(), "{ctx}");
            // A pin conflict (`pin= owner=`) or a function-instance fault
            // (`fn= code= reason=`).
            for d in &details {
                let conflict = d.get("pin").is_some() && d.get("owner").is_some();
                let fault = ["fn", "code", "reason"].iter().all(|k| d.get(k).is_some());
                assert!(conflict || fault, "{ctx}: {d:?}");
            }
        }
        SdkError::NoResource { details } => {
            for d in &details {
                for key in ["fn", "resource", "need", "have", "reason"] {
                    assert!(d.get(key).is_some(), "{ctx}: no {key}= in {d:?}");
                }
            }
        }
        SdkError::Nak { at } => {
            assert_eq!(code, format!("NAK at={at}"), "{ctx}: round trip");
            assert!(matches!(at, NakAt::Addr | NakAt::AddrRead | NakAt::Data(_)));
        }
        SdkError::BusStuck { lines } => {
            assert_eq!(code, format!("BUS_STUCK lines={lines}"), "{ctx}");
            assert!(matches!(
                lines,
                StuckLines::Sda | StuckLines::Scl | StuckLines::SdaScl
            ));
        }
        SdkError::OwnedByFn { owner } => {
            assert_eq!(code, format!("OWNED_BY_FN owner={owner}"), "{ctx}");
        }
        _ => {}
    }
}

/// Every `ERR` line of every transcript in the directory (not only the
/// files the parsers above replay) maps to a typed error, with its
/// continuation lines and data. The names the device has are exactly these;
/// nothing falls through to `UnknownDevice`.
#[test]
fn every_error_line_of_every_transcript_is_typed() {
    let mut names = BTreeSet::new();
    let mut files = 0;
    for entry in fs::read_dir(golden_dir()).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_none_or(|e| e != "txt") {
            continue;
        }
        files += 1;
        let text = fs::read_to_string(&path).unwrap();
        let all: Vec<&str> = text.lines().collect();
        let mut i = 0;
        while i < all.len() {
            let line = all[i];
            i += 1;
            let Some(code) = line.strip_prefix("< ERR ") else {
                continue;
            };
            let mut cont = Vec::new();
            while i < all.len() && all[i].starts_with("<   ") {
                cont.push(all[i][2..].to_string());
                i += 1;
            }
            let ctx = format!("{}:{i}: {line}", path.display());
            assert_matches_err(&ctx, code, &cont);
            names.insert(code.split_whitespace().next().unwrap().to_string());
        }
    }
    assert!(files >= 20, "transcripts missing: {files}");
    for name in [
        "BAD_MAP",
        "NO_RESOURCE",
        "OWNED_BY_FN",
        "NAK",
        "TIMEOUT",
        "ARB_LOST",
        "BUS_STUCK",
        "OUT_OF_RANGE",
        "SYNC_START_PAST",
    ] {
        assert!(names.contains(name), "no transcript has ERR {name}");
    }
}

// ------------------------------------------------------------------
// The push delivery: stream.txt and xfer-events.txt

/// The base64 of every `< ! TS` line of a file, in order, with the
/// directives (`~ stream_loss`, `~ host_read`, `> subscribe ...`) between
/// them.
#[derive(Debug, PartialEq)]
enum Step {
    /// `> subscribe on`: the device starts a new subscription.
    Subscribe,
    /// `~ stream_loss torn=<n> [stall]`: the capture hardware loses events.
    Loss { torn: u64, stall: bool },
    /// `~ host_read 0|1`: the host stops or resumes reading. The device
    /// holds the events back; nothing is lost, so the replay only notes it.
    HostRead(bool),
    /// `< ! TS <base64>`.
    Block(String),
}

fn stream_steps(name: &str) -> Vec<(usize, Step)> {
    let path = golden_dir().join(format!("{name}.txt"));
    let text = fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path:?}: {e}"));
    let mut steps = Vec::new();
    for (n, line) in text.lines().enumerate() {
        let at = n + 1;
        if line == "> subscribe on" {
            steps.push((at, Step::Subscribe));
        } else if let Some(args) = line.strip_prefix("~ stream_loss") {
            let mut torn = 0;
            let mut stall = false;
            for word in args.split_whitespace() {
                match word.split_once('=') {
                    Some(("torn", v)) => torn = v.parse().expect("torn=<n>"),
                    None if word == "stall" => stall = true,
                    _ => panic!("{name}.txt:{at}: unknown stream_loss argument {word}"),
                }
            }
            assert!(
                torn > 0 || stall,
                "{name}.txt:{at}: stream_loss needs an effect"
            );
            steps.push((at, Step::Loss { torn, stall }));
        } else if let Some(arg) = line.strip_prefix("~ host_read ") {
            steps.push((at, Step::HostRead(arg == "1")));
        } else if let Some(b64) = line.strip_prefix("< ! TS ") {
            steps.push((at, Step::Block(b64.to_string())));
        }
    }
    steps
}

/// Replays stream.txt through the decoder and the loss monitor the transport
/// uses. Per subscription the blocks count from `seq` 0 without a gap (the
/// device sent every line the transcript lists), and the losses the capture
/// hardware was told to cause (`~ stream_loss`) are all reported by the
/// blocks: the sum of `lost` equals the sum of `torn`, and a stall shows in
/// a block's STALL flag (more of them than directives is fine: a new map
/// under a running stream also sets it).
#[test]
fn stream_transcript_decodes_without_a_host_side_loss_and_carries_device_losses() {
    #[derive(Default)]
    struct Subscription {
        torn: u64,
        stall_directives: usize,
        lost: u64,
        stall_blocks: usize,
    }
    fn settle(sub: &Subscription, totals: &mut (u64, usize)) {
        assert_eq!(sub.lost, sub.torn, "lost= of the blocks vs torn= asked for");
        assert!(
            sub.stall_blocks >= sub.stall_directives,
            "a stall directive left no STALL flag"
        );
        totals.0 += sub.lost;
        totals.1 += sub.stall_blocks;
    }

    let steps = stream_steps("stream");
    let mut monitor = StreamMonitor::new();
    let mut sub = Subscription::default();
    let mut totals = (0u64, 0usize);
    let (mut blocks, mut ends, mut host_stops) = (0, 0, 0);
    for (at, step) in &steps {
        match step {
            Step::Subscribe => {
                settle(&sub, &mut totals);
                sub = Subscription::default();
                monitor.restart();
            }
            Step::Loss { torn, stall } => {
                sub.torn += torn;
                sub.stall_directives += usize::from(*stall);
            }
            Step::HostRead(on) => host_stops += usize::from(!on),
            Step::Block(b64) => {
                let ev = protocol::parse_push_event(&format!("TS {b64}"))
                    .unwrap_or_else(|e| panic!("stream.txt:{at}: {e}"));
                let PushEvent::Events(block) = ev else {
                    panic!("stream.txt:{at}: not an event block: {ev:?}");
                };
                assert_eq!(monitor.observe(&block), None, "stream.txt:{at}: {block:?}");
                sub.lost += block.lost;
                sub.stall_blocks += usize::from(block.stall);
                ends += usize::from(block.end);
                blocks += 1;
                // Times never run backwards inside a block.
                assert!(
                    block.events.windows(2).all(|w| w[0].ticks <= w[1].ticks),
                    "stream.txt:{at}"
                );
            }
        }
    }
    settle(&sub, &mut totals);
    assert!(blocks >= 20, "stream replay looks truncated: {blocks}");
    // `torn=7` (+ stall), `torn=3`, and the diag case's `torn=7` + stall.
    assert_eq!(totals.0, 7 + 3 + 7);
    assert!(totals.1 >= 2);
    assert!(ends >= 3, "the END blocks of `subscribe off` are replayed");
    assert!(host_stops >= 1, "`~ host_read 0` is replayed");
}

/// Dropping any one block of a subscription from the transcript makes the
/// monitor report exactly the missing number: this is what a lost line looks
/// like to the host.
#[test]
fn stream_transcript_with_a_dropped_line_reports_the_gap() {
    let steps = stream_steps("stream");
    // The 128-event case: two or more blocks with consecutive numbers.
    let mut run: Vec<String> = Vec::new();
    let mut best: Vec<String> = Vec::new();
    for (_, step) in &steps {
        match step {
            Step::Subscribe => {
                if run.len() > best.len() {
                    best = run.clone();
                }
                run.clear();
            }
            Step::Block(b) => run.push(b.clone()),
            _ => {}
        }
    }
    if run.len() > best.len() {
        best = run;
    }
    assert!(best.len() >= 2, "no subscription with two blocks");
    let blocks: Vec<_> = best
        .iter()
        .map(
            |b| match protocol::parse_push_event(&format!("TS {b}")).unwrap() {
                PushEvent::Events(block) => block,
                other => panic!("{other:?}"),
            },
        )
        .collect();
    for drop_at in 0..blocks.len() {
        let mut monitor = StreamMonitor::new();
        let mut reports = Vec::new();
        for (i, b) in blocks.iter().enumerate() {
            if i != drop_at {
                reports.extend(monitor.observe(b));
            }
        }
        // Dropping the last block cannot be seen from the blocks that did
        // arrive (the END block does not repeat the count).
        if drop_at + 1 == blocks.len() {
            assert!(reports.is_empty());
        } else {
            assert_eq!(
                reports,
                [StreamLoss::SeqGap {
                    stream: BlockStream::Inputs,
                    expected: blocks[drop_at].seq,
                    got: blocks[drop_at + 1].seq,
                    missing: 1
                }],
                "drop {drop_at}"
            );
        }
    }
}

/// xfer-events.txt: the codec vectors. Each `line:` decodes to its `bytes:`
/// (checked through the block it yields) and the decoded fields match the
/// `# decoded:` comments.
#[test]
fn xfer_codec_vectors_decode_as_documented() {
    let path = golden_dir().join("xfer-events.txt");
    let text = fs::read_to_string(&path).unwrap();
    let mut cases = 0;
    let mut decoded: Vec<String> = Vec::new();
    let mut bytes_hex = String::new();
    for line in text.lines() {
        if let Some(d) = line.strip_prefix("# decoded: ") {
            decoded.push(d.to_string());
        } else if let Some(b) = line.strip_prefix("bytes: ") {
            bytes_hex = b.to_string();
        } else if let Some(b64) = line.strip_prefix("line: ! TS ") {
            // The base64 is the hex bytes.
            let raw = tcapi_sdk::stream::base64_decode(b64).unwrap();
            assert_eq!(hex::encode(&raw), bytes_hex, "{line}");
            let ev = protocol::parse_push_event(&format!("TS {b64}"));
            let head: Vec<&str> = decoded[0].split_whitespace().collect();
            let field = |key: &str| -> u64 {
                head.iter()
                    .find_map(|t| t.strip_prefix(&format!("{key}=")))
                    .unwrap_or_else(|| panic!("no {key} in {head:?}"))
                    .parse()
                    .unwrap()
            };
            let PushEvent::Events(block) = ev.unwrap_or_else(|e| panic!("{line}: {e}")) else {
                panic!("{line}: not a block");
            };
            assert_eq!(u64::from(block.seq), field("seq"), "{line}");
            assert_eq!(block.lost, field("lost"), "{line}");
            assert_eq!(
                (u64::from(block.stall), u64::from(block.end) << 1),
                (field("flags") & 1, field("flags") & 2),
                "{line}"
            );
            assert_eq!(u64::from(block.kind.code()), field("time_kind0"), "{line}");
            let expected: Vec<(u64, u32)> = decoded[1..]
                .iter()
                .map(|e| {
                    let t: Vec<&str> = e.split_whitespace().collect();
                    let dt: u64 = t[1].strip_prefix("dt=").unwrap().parse().unwrap();
                    let pins =
                        u32::from_str_radix(t[2].strip_prefix("pins=0x").unwrap(), 16).unwrap();
                    (dt, pins)
                })
                .collect();
            let time0 = field("time0");
            let mut t = time0;
            let want: Vec<(u64, u32)> = expected
                .iter()
                .map(|(dt, pins)| {
                    t += dt;
                    (t, *pins)
                })
                .collect();
            let got: Vec<(u64, u32)> = block.events.iter().map(|e| (e.ticks, e.inputs)).collect();
            assert_eq!(got, want, "{line}");
            cases += 1;
            decoded.clear();
        }
    }
    assert!(cases >= 8, "codec vectors missing: {cases}");
}
