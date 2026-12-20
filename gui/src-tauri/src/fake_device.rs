//! A fake firmware on a PTY for the command tests: a [`Connection`] whose other end answers
//! every command line with the lines a closure makes of it.

use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use serialport::{SerialPort, TTYPort};
use tcapi_sdk::Connection;

/// The thread that plays the device; dropping it stops the thread.
pub struct FakeDevice {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for FakeDevice {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            drop(t.join());
        }
    }
}

/// A connection to a fake device that answers each command line with the lines `answer` returns
/// (the first is the header, the others continuation lines). The handshake `version` is the
/// closure's to answer as well.
pub fn open(
    mut answer: impl FnMut(&str) -> Vec<String> + Send + 'static,
) -> (Connection, FakeDevice) {
    // `TTYPort::pair` goes through the thread-unsafe `ptsname`.
    static PAIR_LOCK: Mutex<()> = Mutex::new(());
    let (mut master, slave) = {
        let _guard = PAIR_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        TTYPort::pair().expect("PTY pair")
    };
    let stop = Arc::new(AtomicBool::new(false));
    let thread = std::thread::spawn({
        let stop = Arc::clone(&stop);
        move || {
            master
                .set_timeout(Duration::from_millis(20))
                .expect("set_timeout");
            let mut acc: Vec<u8> = Vec::new();
            let mut chunk = [0u8; 256];
            while !stop.load(Ordering::Relaxed) {
                match master.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        acc.extend_from_slice(&chunk[..n]);
                        while let Some(pos) = acc.iter().position(|&b| b == b'\n') {
                            let line: Vec<u8> = acc.drain(..=pos).collect();
                            let cmd = String::from_utf8_lossy(&line)
                                .trim_end_matches(['\r', '\n'])
                                .to_string();
                            if cmd.is_empty() {
                                continue;
                            }
                            let wire: String =
                                answer(&cmd).iter().map(|l| format!("{l}\r\n")).collect();
                            master.write_all(wire.as_bytes()).expect("mock write");
                        }
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::TimedOut => {}
                    Err(_) => break,
                }
            }
        }
    });
    let mut conn = Connection::from_port(Box::new(slave)).expect("connect");
    conn.set_timeout(Duration::from_millis(500));
    (
        conn,
        FakeDevice {
            stop,
            thread: Some(thread),
        },
    )
}
