//! `Connection::from_io`: a connection over a byte stream that is not a serial
//! port, through the public API only. The peer is a thread behind OS pipes, so
//! the reads block for as long as there is nothing to read, like the standard
//! output of a child process.

use std::io::{BufRead, BufReader, Write};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use tcapi_sdk::{Connection, PushEvent, SdkError};

const WAIT: Duration = Duration::from_secs(5);

/// A device that knows `version` and `read`, announces a finished pattern
/// after `read`, and leaves on `bye` (or when the host closes its end).
fn device(proto: u8) -> (std::io::PipeReader, std::io::PipeWriter) {
    let (host_in, mut dev_out) = std::io::pipe().expect("pipe");
    let (dev_in, host_out) = std::io::pipe().expect("pipe");
    std::thread::spawn(move || {
        for line in BufReader::new(dev_in).lines() {
            let reply = match line.expect("command line").as_str() {
                "version" => format!("OK fw=0.1.3 proto={proto}\r\n"),
                "read" => "OK in=0x00000001\r\n! PATTERN_DONE loops=2\r\n".to_string(),
                "bye" => return,
                _ => "ERR UNKNOWN_CMD\r\n".to_string(),
            };
            if dev_out.write_all(reply.as_bytes()).is_err() {
                return;
            }
        }
    });
    (host_in, host_out)
}

#[test]
fn commands_and_events_work_over_pipes() {
    let (r, w) = device(2);
    let mut conn = Connection::from_io(r, w).expect("connect");
    let events = conn.listen_events().expect("listen");
    assert_eq!(conn.read().expect("read"), 1);
    assert_eq!(
        events.recv_timeout(WAIT).expect("event"),
        PushEvent::PatternDone { loops: 2 }
    );
}

#[test]
fn a_foreign_protocol_version_is_refused() {
    let (r, w) = device(1);
    assert!(matches!(
        Connection::from_io(r, w),
        Err(SdkError::UnsupportedFirmware(_))
    ));
}

#[test]
fn the_end_of_the_peer_ends_the_events_and_the_commands() {
    let (r, w) = device(2);
    let mut conn = Connection::from_io(r, w).expect("connect");
    let events = conn.listen_events().expect("listen");
    let _ = conn.raw("bye");
    assert_eq!(
        events.recv_timeout(WAIT),
        Err(mpsc::RecvTimeoutError::Disconnected)
    );
    assert!(matches!(conn.read(), Err(SdkError::Disconnected)));
}

#[test]
fn dropping_the_connection_does_not_wait_for_a_blocked_read() {
    // The peer keeps its end open and says nothing more.
    let (r, w) = device(2);
    let keep_open = w.try_clone().expect("clone the write end");
    let conn = Connection::from_io(r, w).expect("connect");
    let start = Instant::now();
    drop(conn);
    assert!(
        start.elapsed() < Duration::from_secs(1),
        "{:?}",
        start.elapsed()
    );
    drop(keep_open);
}
