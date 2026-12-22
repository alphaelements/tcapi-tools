//! End-to-end tests of the Rust SDK against the firmware simulator
//! `tcapi-dio-sim` (the real binary; a pty running the firmware's protocol
//! core on wall-clock time), HOST-017.
//!
//! `pty_e2e.rs` replays the golden transcripts with a fake device. These tests
//! are the other half: the same typed API against the simulator, which answers
//! by running the firmware's own command code.
//!
//! The simulator comes from `TCAPI_DIO_SIM` (path to the binary) or is built
//! from a sibling `tcapi-dio` checkout:
//!
//! ```text
//! cd ../tcapi-dio/sim && cargo build --target x86_64-unknown-linux-gnu
//! ```
//!
//! (`--target` is required: the simulator builds for the host, not for the
//! RP2350.) Unix only: the simulator is a pty.
//!
//! The tests are opt-in (`#[ignore]`, as `hw_smoke.rs` is): `tcapi-dio` is a
//! private repository, so a plain `cargo test --workspace` (the pre-commit
//! gate, a public checkout, a sibling worktree) must not need it. cargo lists
//! them as ignored. Ask for them with `scripts/sim-e2e.sh rust`, or
//!
//! ```text
//! cargo test -p tcapi-sdk --test sim_e2e -- --ignored
//! ```
//!
//! and then, without a simulator, they FAIL and say how to build one.
//!
//! The SDK opens a port by path with DTR asserted, which a pty has no line
//! for, so the tests open the pty themselves and hand it to
//! [`Connection::from_port`], as `pty_e2e.rs` does.
//!
//! The simulator's virtual bus targets are configured by the harness of the
//! golden tests, not from the pty: an SPI bus sees the default target (it
//! loops MOSI back), an I2C bus has nobody at an address.
#![cfg(unix)]

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serialport::TTYPort;
use tcapi_sdk::config::MapDocument;
use tcapi_sdk::instance::{PwmLevel, PwmSet};
use tcapi_sdk::{
    Connection, EdgeMode, FnKind, PatternMode, PatternStep, PinMap, PushEvent, SdkError,
    StreamLoss, SyncServo, TimeKind,
};

// ------------------------------------------------------------- the simulator

fn sdk_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn host_triple() -> String {
    let output = Command::new("rustc")
        .arg("-vV")
        .output()
        .expect("run rustc -vV");
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .find_map(|l| l.strip_prefix("host: "))
        .expect("host line in rustc -vV")
        .to_string()
}

/// The simulator binary. The tests only run when asked for, so not having one
/// is a failure.
fn sim_binary() -> &'static Path {
    static SIM: OnceLock<PathBuf> = OnceLock::new();
    SIM.get_or_init(|| {
        if let Some(path) = std::env::var_os("TCAPI_DIO_SIM") {
            let path = PathBuf::from(path);
            assert!(path.is_file(), "TCAPI_DIO_SIM {path:?} is not a file");
            return path;
        }
        let sim_dir = sdk_dir().join("../../../tcapi-dio/sim");
        assert!(
            sim_dir.join("Cargo.toml").is_file(),
            "no tcapi-dio-sim: set TCAPI_DIO_SIM=<binary>, or check out tcapi-dio next to \
             this repository and build it with `cd ../tcapi-dio/sim && cargo build \
             --target x86_64-unknown-linux-gnu`"
        );
        let host = host_triple();
        let target_dir = sdk_dir().join("../../target/tcapi-dio-sim");
        let output = Command::new("cargo")
            .args(["build", "--quiet", "--manifest-path"])
            .arg(sim_dir.join("Cargo.toml"))
            .args(["--target", &host, "--target-dir"])
            .arg(&target_dir)
            .output()
            .expect("run cargo to build tcapi-dio-sim");
        assert!(
            output.status.success(),
            "building tcapi-dio-sim failed:\n{}",
            String::from_utf8_lossy(&output.stderr)
        );
        target_dir.join(&host).join("debug/tcapi-dio-sim")
    })
}

/// A running simulator; killed (and only that process) when dropped.
struct Sim {
    child: Child,
    port: String,
}

impl Sim {
    fn start(extra: &[&str]) -> Self {
        let binary = sim_binary();
        let mut child = Command::new(binary)
            .arg("--wall-clock")
            .args(extra)
            .stdout(Stdio::piped())
            .spawn()
            .expect("start tcapi-dio-sim");
        let mut port = String::new();
        BufReader::new(child.stdout.as_mut().expect("sim stdout"))
            .read_line(&mut port)
            .expect("read the pty path");
        let port = port.trim().to_string();
        assert!(port.starts_with('/'), "unexpected pty path {port:?}");
        Self { child, port }
    }

    /// The simulator's pty, opened by path.
    fn open_port(&self) -> TTYPort {
        serialport::new(&self.port, 115_200)
            .timeout(Duration::from_millis(20))
            .open_native()
            .expect("open the simulator's pty")
    }

    fn connect(&self) -> Connection {
        Connection::from_port(Box::new(self.open_port())).expect("connect to the simulator")
    }
}

impl Drop for Sim {
    fn drop(&mut self) {
        // The child is ours and is going away with the test: a failure to
        // kill or reap it has nothing to report to.
        drop(self.child.kill());
        drop(self.child.wait());
    }
}

macro_rules! sim {
    ($($arg:expr),*) => {
        Sim::start(&[$($arg),*])
    };
}

/// GP0 drives GP4 in the simulator (`--loopback 0:4`); every input has edge
/// events.
fn loopback_map() -> PinMap {
    PinMap {
        flags: 0,
        direction: 0x1,
        pull_up: 0,
        pull_down: 0x0c7f_fffe,
        out_default: 0,
        out_polarity: 0,
        in_polarity: 0,
        edge: 0x0c7f_fffe,
    }
}

/// Toggle GP0 every `hold_ticks` pattern ticks (200 ns each), `repeat` times.
fn start_toggling(conn: &mut Connection, hold_ticks: u32, repeat: u16) {
    conn.apply_map(
        &MapDocument {
            pins: loopback_map(),
            ..MapDocument::default()
        },
        false,
    )
    .expect("map apply");
    conn.pattern_load(&[
        PatternStep {
            out_bits: 0x1,
            hold_ticks,
        },
        PatternStep {
            out_bits: 0x0,
            hold_ticks,
        },
    ])
    .expect("pattern load");
    conn.pattern_run(PatternMode::Loop, repeat)
        .expect("pattern run");
}

// ------------------------------------------------------------- main commands

#[test]
#[ignore = "needs tcapi-dio-sim: scripts/sim-e2e.sh rust"]
fn identity_and_capabilities_match_the_golden_values() {
    let sim = sim!();
    let mut conn = sim.connect();

    // protocol/golden/version-info.txt: proto=2, 25 pins, 150 MHz time base,
    // 5 MHz pattern step, 256 steps.
    assert_eq!(conn.version().unwrap().protocol_version, 2);
    let caps = conn.caps().unwrap();
    assert_eq!(caps.dio, 25);
    assert_eq!(caps.tick_hz, 150_000_000);
    assert_eq!(caps.pattern_tick_hz, 5_000_000);
    assert_eq!(caps.pattern_max, 256);
    assert_eq!(conn.ping(0xC0FFEE).unwrap(), 0xC0FFEE);
    assert!(!conn.info().unwrap().uid.is_empty());

    let kinds: Vec<FnKind> = conn
        .caps_fn()
        .unwrap()
        .into_iter()
        .map(|c| c.kind)
        .collect();
    for kind in [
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
    ] {
        assert!(kinds.contains(&kind), "{kind:?} in {kinds:?}");
    }

    // The power-on map: every pin an input with pull-down and edge events.
    let map = conn.map_get().unwrap();
    assert_eq!(map.fn_count, 0);
    assert_eq!(map.pins, PinMap::default());
    assert!(conn.map_fn().unwrap().is_empty());
    assert!(matches!(
        conn.map_fn_page(Some(0)),
        Err(SdkError::BadParam { .. })
    ));

    // `ts` on the default map: arm, nothing pending, disarm.
    conn.ts_arm(0x1, EdgeMode::Both).unwrap();
    let status = conn.ts_status().unwrap();
    assert!(status.armed);
    assert_eq!(status.pending, 0);
    assert!(conn.ts_get(8).unwrap().events.is_empty());
    conn.ts_disarm().unwrap();

    // `sync status` and `sync period`: not synchronised, 1 ms default.
    let sync = conn.sync_status().unwrap();
    assert_eq!(sync.state, SyncServo::Unsynced);
    assert_eq!(conn.sync_period().unwrap(), 150_000);
}

#[test]
#[ignore = "needs tcapi-dio-sim: scripts/sim-e2e.sh rust"]
fn a_map_draft_is_staged_checked_and_committed_and_a_bad_one_changes_nothing() {
    let sim = sim!();
    let mut conn = sim.connect();

    conn.map_stage("version=3;[fn.pwm0];kind=pwm;pin=GP7")
        .unwrap();
    conn.map_check().unwrap();
    let changes = conn.map_commit(false).unwrap();
    assert_eq!(changes.len(), 1);
    assert_eq!(changes[0].function, "pwm0");
    assert_eq!(conn.map_get().unwrap().fn_count, 1);
    let listed = conn.map_fn().unwrap();
    assert_eq!(listed.len(), 1, "the rows add up to fn_count");
    assert_eq!(listed[0].id, "pwm0");
    assert_eq!(listed[0].kind, FnKind::Pwm);
    assert_eq!(listed[0].pin_of("out"), Some(7));
    assert!(!listed[0].running);
    assert_eq!(
        (listed[0].autostart, listed[0].period_ns, listed[0].buf),
        (Some(false), Some(0), None),
        "a pwm row carries autostart and period_ns (unset), not buf"
    );

    // Two instances on one pin: BAD_MAP with a line per conflicting pin, and
    // the committed map stays as it was.
    conn.map_stage(
        "version=3;[fn.pwm0];kind=pwm;pin=GP7;;[fn.pwm1];kind=pwm;pin=GP7,GP8;;\
         [fn.pwm2];kind=pwm;pin=GP8",
    )
    .unwrap();
    match conn.map_check() {
        Err(SdkError::BadMap { details, .. }) => assert_eq!(details.len(), 2, "{details:?}"),
        other => panic!("expected BAD_MAP, got {other:?}"),
    }
    assert!(conn.map_commit(false).is_err());
    assert_eq!(conn.map_get().unwrap().fn_count, 1);

    // I2C, SPI, UART, a clock and a shift register need more of the PIO than
    // the device has: NO_RESOURCE names the instance.
    conn.map_stage(
        "version=3;[pins];;[fn.i0];kind=i2c;sda=GP11;scl=GP12;;[fn.s0];kind=spi;sck=GP2;\
         mosi=GP3;miso=GP4;cs=GP5,GP6;;[fn.u0];kind=uart;tx=GP13;rx=GP14;;\
         [fn.c0];kind=clk;pin=GP15;;[fn.sh0];kind=shift_out;data=GP16;clk=GP17;latch=GP18",
    )
    .unwrap();
    match conn.map_check() {
        Err(SdkError::NoResource { details }) => assert!(!details.is_empty()),
        other => panic!("expected NO_RESOURCE, got {other:?}"),
    }
}

#[test]
#[ignore = "needs tcapi-dio-sim: scripts/sim-e2e.sh rust"]
fn a_pwm_instance_is_set_started_and_stopped() {
    let sim = sim!();
    let mut conn = sim.connect();
    conn.map_stage("version=3;[fn.pwm0];kind=pwm;pin=GP7")
        .unwrap();
    conn.map_commit(false).unwrap();

    let set = conn
        .pwm_set(
            "pwm0",
            &PwmSet {
                freq_hz: Some(1000),
                level: Some(PwmLevel::DutyPct(25.0)),
            },
        )
        .unwrap();
    assert_eq!(set.requested, 25.0);
    assert_eq!(set.actual, 25.0);
    conn.pwm_start(&["pwm0"]).unwrap();
    assert!(conn.pwm_state("pwm0").unwrap().running);
    conn.pwm_stop(&["pwm0"]).unwrap();
    assert!(!conn.pwm_state("pwm0").unwrap().running);
    assert!(matches!(
        conn.pwm_state("ghost"),
        Err(SdkError::BadParam { .. })
    ));
}

#[test]
#[ignore = "needs tcapi-dio-sim: scripts/sim-e2e.sh rust"]
fn a_shift_output_takes_a_width_that_is_not_whole_bytes() {
    let sim = sim!();
    let mut conn = sim.connect();
    conn.map_stage("version=3;[fn.sh0];kind=shift_out;data=GP16;clk=GP17;latch=GP18")
        .unwrap();
    conn.map_commit(false).unwrap();

    // The firmware takes exactly the digits of the width: 12 bits are three, not the four of
    // two whole bytes.
    conn.shift_set("sh0", Some(12), &[0x0a, 0xbc]).unwrap();
    let got = conn.shift_get("sh0").unwrap();
    assert_eq!((got.bits, got.value), (12, vec![0x0a, 0xbc]));
    // A bit above the width is still refused.
    assert!(matches!(
        conn.shift_set("sh0", Some(12), &[0x1a, 0xbc]),
        Err(SdkError::BadParam { .. })
    ));
}

#[test]
#[ignore = "needs tcapi-dio-sim: scripts/sim-e2e.sh rust"]
fn the_buses_answer_the_default_target() {
    let sim = sim!();
    let mut conn = sim.connect();
    conn.map_stage("version=3;[pins];;[fn.s0];kind=spi;sck=GP2;mosi=GP3;miso=GP4;cs=GP5,GP6")
        .unwrap();
    conn.map_commit(false).unwrap();
    let cfg = conn
        .spi_cfg(
            "s0",
            &tcapi_sdk::bus::SpiCfg {
                hz: Some(1_000_000),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(cfg.hz, 986_842);
    // protocol/golden/spi.txt: without a directive a target loops MOSI back.
    let xfer = conn
        .spi_xfer("s0", Some(0), &[0x9f, 0x12], Some(2))
        .unwrap();
    assert_eq!(xfer.data, [0x9f, 0x12]);

    conn.map_stage("version=3;[pins];;[fn.i0];kind=i2c;sda=GP11;scl=GP12")
        .unwrap();
    conn.map_commit(true).unwrap();
    conn.i2c_cfg("i0", &tcapi_sdk::bus::I2cCfg::default())
        .unwrap();
    // Nobody answers at 0x50: a NAK that says where.
    assert!(matches!(
        conn.i2c_write("i0", 0x50, &[0x01], false),
        Err(SdkError::Nak { .. })
    ));
    assert!(conn.i2c_scan("i0", false).unwrap().addrs.is_empty());
}

// --------------------------------------------------- the stream (HOST-002 AC9)

/// The events of the stream carry device ticks in local time, and a command
/// is answered while the stream runs (SPEC-P4-E2E-004 AC1).
#[test]
#[ignore = "needs tcapi-dio-sim: scripts/sim-e2e.sh rust"]
fn commands_are_answered_while_the_stream_runs() {
    let sim = sim!("--loopback", "0:4");
    let mut conn = sim.connect();
    start_toggling(&mut conn, 2500, 65_535);
    let events = conn.subscribe_events().unwrap();

    let mut ticks = Vec::new();
    while ticks.len() < 6 {
        let event = events
            .recv_timeout(Duration::from_secs(10))
            .expect("the stream delivers events");
        if let PushEvent::Events(block) = event {
            assert_eq!(block.kind, TimeKind::Local);
            ticks.extend(block.events.iter().map(|e| e.ticks));
            // Between two blocks: other commands answer at once.
            assert_eq!(conn.ping(7).unwrap(), 7);
            assert_eq!(conn.sync_status().unwrap().state, SyncServo::Unsynced);
        }
    }
    assert!(ticks.windows(2).all(|w| w[0] < w[1]), "{ticks:?}");
    // 2500 pattern ticks of 200 ns = 500 us between the edges.
    let step = ticks[1] - ticks[0];
    assert!((step as i64 - 75_000).abs() < 15_000, "{step} ticks");

    // `ts` commands are refused while the stream is on (BUSY) ...
    assert!(matches!(
        conn.ts_arm(0x10, EdgeMode::Both),
        Err(SdkError::Busy { .. })
    ));
    // ... and are served again once the receiver is gone: dropping it releases
    // the subscription (SPEC-P4-E2E-004 AC4).
    drop(events);
    conn.ping(1).unwrap();
    conn.ts_arm(0x10, EdgeMode::Both).unwrap();
    conn.ts_disarm().unwrap();
}

/// A receiver that does not read while the pushes keep coming: the SDK queue
/// (4096 pushes) fills and the loss is announced before the next push that
/// fits (SPEC-P4-E2E-004 AC3). The simulator makes about nine blocks a second,
/// so the relay adds the pushes the queue needs, after the first block of the
/// real stream; they are `! PATTERN_DONE` lines, which the simulator sends
/// itself when a pattern ends.
#[test]
#[ignore = "needs tcapi-dio-sim: scripts/sim-e2e.sh rust"]
fn a_receiver_that_falls_behind_is_told_of_the_loss() {
    const FLOOD: usize = 6000;
    let sim = sim!("--loopback", "0:4");
    let (_relay, slave) = Relay::start(&sim, None, FLOOD);
    let mut conn = Connection::from_port(Box::new(slave)).expect("connect through the relay");
    start_toggling(&mut conn, 2500, 65_535);
    let events = conn.subscribe_events().unwrap();

    // Do not read until the flood has been through.
    let end = Instant::now() + Duration::from_secs(20);
    let mut loss = None;
    while loss.is_none() && Instant::now() < end {
        std::thread::sleep(Duration::from_secs(1));
        loss = events.try_iter().find_map(|event| match event {
            PushEvent::Loss(StreamLoss::Overflow { pushes, events }) => Some((pushes, events)),
            _ => None,
        });
    }
    let (pushes, lost_events) = loss.expect("an overflow notice");
    assert!(pushes > 0, "{pushes} pushes were dropped");
    assert!(
        lost_events <= pushes,
        "{pushes} pushes, {lost_events} events"
    );
    drop(events);
}

// ----------------------------------------------- a stream with a block removed

/// A pty relay between the SDK and the simulator that removes chosen `! TS`
/// lines of the simulator's stream: the simulator cannot lose a block of its
/// own accord, and this is how a gap in the numbering reaches the SDK.
struct Relay {
    stop: Arc<AtomicBool>,
    dropped: Arc<AtomicUsize>,
    threads: Vec<JoinHandle<()>>,
}

impl Relay {
    /// Relay `sim` to a new pty and return it with the SDK's end. The `drop_nth`
    /// `! TS` line (0-based), if any, is not forwarded; after the first `! TS`
    /// line that is, `flood` `! PATTERN_DONE` lines follow it.
    fn start(sim: &Sim, drop_nth: Option<usize>, flood: usize) -> (Self, TTYPort) {
        static PAIR_LOCK: Mutex<()> = Mutex::new(());
        let (master, slave) = {
            // `TTYPort::pair` goes through `ptsname`, which is not thread safe.
            let _guard = PAIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            TTYPort::pair().expect("pty pair")
        };
        let stop = Arc::new(AtomicBool::new(false));
        let dropped = Arc::new(AtomicUsize::new(0));
        let sim_read = sim.open_port();
        let mut sim_write = sim_read.try_clone_native().expect("clone the sim port");
        let mut host_write = master.try_clone_native().expect("clone the relay pty");

        let from_sim = {
            let (stop, dropped) = (Arc::clone(&stop), Arc::clone(&dropped));
            let mut sim_read = sim_read;
            std::thread::spawn(move || {
                let mut seen_ts = 0usize;
                let mut pending = Vec::new();
                let mut chunk = [0u8; 4096];
                while !stop.load(Ordering::Relaxed) {
                    let n = match sim_read.read(&mut chunk) {
                        Ok(n) => n,
                        Err(e) if e.kind() == std::io::ErrorKind::TimedOut => 0,
                        Err(_) => break,
                    };
                    pending.extend_from_slice(&chunk[..n]);
                    while let Some(end) = pending.iter().position(|&b| b == b'\n') {
                        let line: Vec<u8> = pending.drain(..=end).collect();
                        if line.starts_with(b"! TS ") {
                            seen_ts += 1;
                            if drop_nth == Some(seen_ts - 1) {
                                dropped.fetch_add(1, Ordering::Relaxed);
                                continue;
                            }
                        }
                        if host_write.write_all(&line).is_err() {
                            return;
                        }
                        if line.starts_with(b"! TS ") && seen_ts == 1 {
                            let extra = b"! PATTERN_DONE loops=1\r\n".repeat(flood);
                            if host_write.write_all(&extra).is_err() {
                                return;
                            }
                        }
                    }
                }
            })
        };
        let to_sim = {
            let stop = Arc::clone(&stop);
            let mut master = master;
            std::thread::spawn(move || {
                let mut chunk = [0u8; 4096];
                while !stop.load(Ordering::Relaxed) {
                    match master.read(&mut chunk) {
                        Ok(n) if n > 0 => {
                            if sim_write.write_all(&chunk[..n]).is_err() {
                                return;
                            }
                        }
                        Ok(_) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {}
                        Err(_) => return,
                    }
                }
            })
        };
        (
            Self {
                stop,
                dropped,
                threads: vec![from_sim, to_sim],
            },
            slave,
        )
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        for thread in self.threads.drain(..) {
            // A relay thread that ended early has nothing left to report.
            drop(thread.join());
        }
    }
}

/// A block missing from the stream is a gap in the numbering: the SDK
/// reports it, counts the blocks missing, and goes on with the next block
/// (SPEC-P4-E2E-004 AC2).
#[test]
#[ignore = "needs tcapi-dio-sim: scripts/sim-e2e.sh rust"]
fn a_block_missing_from_the_stream_is_a_counted_gap() {
    let sim = sim!("--loopback", "0:4");
    let (relay, slave) = Relay::start(&sim, Some(2), 0);
    let mut conn = Connection::from_port(Box::new(slave)).expect("connect through the relay");
    start_toggling(&mut conn, 2500, 65_535);
    let events = conn.subscribe_events().unwrap();

    let mut gap = None;
    let mut blocks_after = 0;
    let end = Instant::now() + Duration::from_secs(20);
    while Instant::now() < end && blocks_after < 2 {
        let Ok(event) = events.recv_timeout(Duration::from_secs(5)) else {
            break;
        };
        match event {
            PushEvent::Loss(StreamLoss::SeqGap {
                expected,
                got,
                missing,
                ..
            }) => gap = Some((expected, got, missing)),
            PushEvent::Events(_) if gap.is_some() => blocks_after += 1,
            _ => {}
        }
    }
    assert_eq!(relay.dropped.load(Ordering::Relaxed), 1);
    let (expected, got, missing) = gap.expect("a gap notice");
    assert_eq!(missing, 1);
    assert_eq!(got, expected + 1);
    assert!(blocks_after >= 1, "the stream goes on after the gap");
    drop(events);
}
