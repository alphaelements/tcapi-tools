//! Serial transport: line-oriented command/response exchange with push
//! event multiplexing (transport contract R-H1 .. R-H4, R-E2).
//!
//! A background reader thread owns the read half of the port. It splits the
//! byte stream into lines and routes them: push lines (`! ...`) go to the
//! event path, everything else goes to the response queue. Commands are
//! written from the caller's thread and their responses taken from the
//! response queue, so a push event arriving mid-command never corrupts
//! response parsing.
//!
//! # Contract
//!
//! - **One command, one response (R-H1).** A response is a single `OK` /
//!   `ERR` line, or an `OK` / `ERR` header carrying `count=<N>` followed by
//!   exactly N lines (`ts get`, `ERR BAD_MAP count=2`). The N lines are read
//!   exactly. Leftover lines are never silently
//!   drained to "catch up".
//! - **Resynchronisation (R-H2).** A timeout, an unparseable line or a short
//!   counted response marks the transport *desynchronised*. The next
//!   operation first sends `ping <random u32>` and discards every response
//!   line until `OK pong=<same value>`. If that fails the transport is closed
//!   and every operation reports [`SdkError::Disconnected`].
//! - **Raw (R-H3).** [`Transport::raw`] returns all lines of the response and
//!   refuses `subscribe`.
//! - **Subscription (R-H4).** The SDK owns `subscribe`. The device is
//!   switched on when the first subscriber attaches and off again once the
//!   last one is gone; one device subscription is fanned out to all
//!   subscribers. A dropped [`EventReceiver`] is noticed at once (its drop
//!   is counted, not inferred from a failed delivery, so a quiet bus does not
//!   hide it), and the `subscribe off` is sent lazily, before the next
//!   operation. That `subscribe off` is housekeeping: if it fails the
//!   failure is logged and the operation proceeds (resynchronising first after
//!   a timeout). A listener ([`Transport::listen_events`]) takes what arrives
//!   anyway and never switches the subscription.
//! - **End of the stream.** When the device goes away, every receiver yields
//!   what is still queued and then reports `Disconnected`; attaching a new one
//!   fails with [`SdkError::Disconnected`]. A receiver whose queue was full at
//!   that moment is not told how many pushes it lost last.
//! - **Delivery and loss (AC9).** The reader thread decodes `! TS` blocks
//!   and delivers them on bounded queues of [`EVENT_QUEUE_CAPACITY`] pushes
//!   per subscriber, so a subscriber that does not read can never stall the
//!   reader (and with it the responses of commands). Losses the host finds
//!   are delivered in order as [`PushEvent::Loss`]: a gap in the block
//!   numbers, an undecodable block, and pushes dropped because a queue was
//!   full (reported ahead of the next push that fits). A gap names the
//!   numbering it was found in ([`BlockStream`](crate::types::BlockStream):
//!   input events or shift samples), and so does a damaged `! TS` block
//!   whose head can still be read.
//! - **Unknown events (R-E2).** An unknown or malformed push line is logged
//!   to stderr and dropped; it is never delivered and never queued as a
//!   response. Exceptions: a malformed `! FAILSAFE`, `! BD`, `! BURST_DONE`,
//!   `! SEQ_DONE`, `! SHIFT_CHANGE` or `! UART_RX` is delivered as a
//!   [`StreamLoss::Corrupt`] notice, as is a `! TS` line that does not decode.
//!   Both `! TS` block versions are decoded (version 1: input events,
//!   version 2: shift register samples, each with its own block numbering).
//! - **Line length.** The reader keeps at most [`MAX_LINE_BYTES`] of a line
//!   (the longest legal one is 519 bytes). A longer line is discarded up to
//!   its next newline and reported once as [`StreamLoss::Corrupt`].

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::io::{Read, Write};
use std::ops::Deref;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::error::{Result, SdkError};
use crate::protocol::{self, Response};
use crate::stream::StreamMonitor;
use crate::types::{PushEvent, StreamLoss};

/// Conventional baud rate. Irrelevant for USB CDC but required by the API.
pub const BAUD_RATE: u32 = 115_200;

/// Default time to wait for a command response.
pub const DEFAULT_COMMAND_TIMEOUT: Duration = Duration::from_secs(2);

/// Poll interval of the reader thread (also bounds shutdown latency).
const READ_POLL_INTERVAL: Duration = Duration::from_millis(50);

/// Most continuation lines of one counted response the transport accepts.
/// The device sends at most 85 (`ts get`) or a few dozen (`help`); a larger
/// `count=` is a corrupt header, not data to wait for.
const MAX_COUNTED_LINES: u64 = 1024;

/// Command prefix that only the SDK itself may send (R-H4).
const SUBSCRIBE_COMMAND: &str = "subscribe";

/// Pushes a subscriber may leave unread before the SDK starts dropping for it.
/// A block carries up to 128 events and arrives at most every 2 ms, so this
/// holds several seconds of a saturated stream.
pub const EVENT_QUEUE_CAPACITY: usize = 4096;

/// Longest line the reader keeps. The longest legal line is 519 bytes
/// (`ERR` / `OK` with a full payload); anything beyond this is not a line.
pub const MAX_LINE_BYTES: usize = 1024;

/// The receiving end of one event subscription. It derefs to the standard
/// [`Receiver`] (`recv`, `recv_timeout`, `try_recv`, `iter`, ...). Dropping
/// it is what unsubscribes: the transport counts live handles, so the device
/// subscription is released at the next command even when no event arrives.
#[derive(Debug)]
pub struct EventReceiver {
    rx: Receiver<PushEvent>,
    /// Dropped with the receiver; the transport holds a `Weak` to it.
    _alive: Arc<()>,
}

impl Deref for EventReceiver {
    type Target = Receiver<PushEvent>;

    fn deref(&self) -> &Self::Target {
        &self.rx
    }
}

/// One attached subscriber: its bounded queue and what was dropped for it
/// since the last push that fitted.
struct Subscriber {
    /// `true` for a listener ([`Transport::listen_events`]): it takes what
    /// arrives and does not keep the device subscription alive.
    passive: bool,
    tx: SyncSender<PushEvent>,
    alive: Weak<()>,
    dropped_pushes: u64,
    dropped_events: u64,
}

impl Subscriber {
    fn new(passive: bool, tx: SyncSender<PushEvent>, alive: Weak<()>) -> Self {
        Self {
            passive,
            tx,
            alive,
            dropped_pushes: 0,
            dropped_events: 0,
        }
    }

    /// The receiver handle has not been dropped.
    fn is_alive(&self) -> bool {
        self.alive.strong_count() > 0
    }

    /// Queue `event`; `false` when the receiver is gone. A full queue drops
    /// the push and remembers it; the loss is announced before the next push
    /// that fits.
    fn deliver(&mut self, event: &PushEvent) -> bool {
        if !self.is_alive() {
            return false;
        }
        if self.dropped_pushes > 0 {
            let notice = PushEvent::Loss(StreamLoss::Overflow {
                pushes: self.dropped_pushes,
                events: self.dropped_events,
            });
            match self.tx.try_send(notice) {
                Ok(()) => {
                    self.dropped_pushes = 0;
                    self.dropped_events = 0;
                }
                Err(TrySendError::Full(_)) => {
                    self.note_drop(event);
                    return true;
                }
                Err(TrySendError::Disconnected(_)) => return false,
            }
        }
        match self.tx.try_send(event.clone()) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) => {
                self.note_drop(event);
                true
            }
            Err(TrySendError::Disconnected(_)) => false,
        }
    }

    fn note_drop(&mut self, event: &PushEvent) {
        self.dropped_pushes += 1;
        if let PushEvent::Events(block) = event {
            self.dropped_events += block.events.len() as u64;
        }
    }
}

/// The attached receivers, shared by the reader (which feeds them) and the
/// caller thread (which attaches them).
#[derive(Default)]
struct SubscriberList {
    attached: Vec<Subscriber>,
    /// The reader has stopped: nothing will ever be delivered again. Set
    /// under the lock, so a receiver is either dropped by the reader or
    /// refused, never left waiting.
    ended: bool,
}

type Subscribers = Arc<Mutex<SubscriberList>>;

/// The block-number monitor, shared by the reader (which feeds it) and the
/// caller thread (which restarts it at `subscribe on`).
type SharedMonitor = Arc<Mutex<StreamMonitor>>;

/// Direction of one logical line on the wire, as seen by a
/// [`TrafficHook`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrafficDirection {
    /// Command line written to the device (without the trailing `\r\n`).
    Sent,
    /// Response line (`OK ...` / `ERR ...` / counted data line).
    Received,
    /// Push event line (`! ...`), delivered from the reader thread.
    Event,
}

/// Observer for every line exchanged with the device (GUI command log,
/// debug tracing). Called synchronously: `Sent`/`Received` from the
/// caller's thread, `Event` from the reader thread — keep it fast.
pub type TrafficHook = Arc<dyn Fn(TrafficDirection, &str) + Send + Sync>;

type HookSlot = Arc<Mutex<Option<TrafficHook>>>;

fn notify_hook(slot: &HookSlot, dir: TrafficDirection, line: &str) {
    let guard = slot.lock().expect("traffic hook poisoned");
    if let Some(hook) = guard.as_ref() {
        hook(dir, line);
    }
}

/// A fresh, unpredictable `u32` for the resync `ping`. `RandomState` is
/// seeded from the OS and yields different keys on every construction, so no
/// extra dependency is needed.
fn random_u32() -> u32 {
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u8(0);
    // Truncation intended: only the low 32 bits are used as the nonce.
    hasher.finish() as u32
}

/// Line-oriented transport to one device.
pub struct Transport {
    writer: Box<dyn Write + Send>,
    responses: Receiver<String>,
    subscribers: Subscribers,
    monitor: SharedMonitor,
    hook_slot: HookSlot,
    shutdown: Arc<AtomicBool>,
    reader: Option<JoinHandle<()>>,
    timeout: Duration,
    /// The response stream may be out of step with the commands sent.
    desync: bool,
    /// Resync failed (or the device is gone); the transport is unusable.
    closed: bool,
    /// The device-side `subscribe` state as last confirmed by the device.
    device_subscribed: bool,
    /// A `subscribe on` / `off` was sent and not confirmed, so the device may
    /// be on although `device_subscribed` is false. A new subscription then
    /// cannot assume numbering from 0 (`subscribe on` while on keeps `seq`).
    subscribe_unconfirmed: bool,
    /// Most continuation lines the response being read may announce.
    count_limit: u64,
}

impl Transport {
    /// Open the serial port at `path`, assert DTR (the device sends no
    /// events without it) and start the reader thread.
    pub fn open(path: &str) -> Result<Self> {
        let mut port = serialport::new(path, BAUD_RATE)
            .timeout(READ_POLL_INTERVAL)
            .open()?;
        port.write_data_terminal_ready(true)?;
        Self::from_port(port)
    }

    /// Wrap an already-open port (also used by PTY-based tests). The port is
    /// used as given: the caller asserts DTR on real hardware (a PTY has no
    /// modem lines).
    pub fn from_port(mut port: Box<dyn serialport::SerialPort>) -> Result<Self> {
        port.set_timeout(READ_POLL_INTERVAL)?;
        let read_half = port.try_clone()?;
        Ok(Self::from_io(Box::new(read_half), Box::new(port)))
    }

    /// Build a transport over a byte stream pair whose reads may block for ever
    /// (the pipes of a child process). A helper thread does the blocking
    /// reads; it ends with the stream, so dropping the transport never waits
    /// for a read.
    pub fn from_blocking_io(
        reader: impl Read + Send + 'static,
        writer: impl Write + Send + 'static,
    ) -> Self {
        Self::from_io(Box::new(PumpedReader::spawn(reader)), Box::new(writer))
    }

    /// Build a transport over any byte stream pair. `reader` must return
    /// `ErrorKind::TimedOut` periodically when idle (so the reader thread can
    /// notice shutdown) and `Ok(0)` only at end of stream.
    pub(crate) fn from_io(reader: Box<dyn Read + Send>, writer: Box<dyn Write + Send>) -> Self {
        let (resp_tx, responses) = mpsc::channel();
        let subscribers: Subscribers = Arc::new(Mutex::new(SubscriberList::default()));
        let monitor: SharedMonitor = Arc::new(Mutex::new(StreamMonitor::new()));
        let hook_slot: HookSlot = Arc::new(Mutex::new(None));
        let shutdown = Arc::new(AtomicBool::new(false));

        let handle = std::thread::spawn({
            let subscribers = Arc::clone(&subscribers);
            let monitor = Arc::clone(&monitor);
            let hook_slot = Arc::clone(&hook_slot);
            let shutdown = Arc::clone(&shutdown);
            move || reader_loop(reader, resp_tx, subscribers, monitor, hook_slot, shutdown)
        });

        Self {
            writer,
            responses,
            subscribers,
            monitor,
            hook_slot,
            shutdown,
            reader: Some(handle),
            timeout: DEFAULT_COMMAND_TIMEOUT,
            desync: false,
            closed: false,
            device_subscribed: false,
            subscribe_unconfirmed: false,
            count_limit: MAX_COUNTED_LINES,
        }
    }

    /// Install an observer for every line exchanged with the device.
    /// Replaces any previous hook; `None` removes it.
    pub fn set_traffic_hook(&mut self, hook: Option<TrafficHook>) {
        *self.hook_slot.lock().expect("traffic hook poisoned") = hook;
    }

    /// Set the command response timeout.
    pub fn set_timeout(&mut self, timeout: Duration) {
        self.timeout = timeout;
    }

    /// Send a command expecting a single `OK`/`ERR` response line and return
    /// the `OK` data. A counted response is consumed completely but refused
    /// (use [`Transport::command_counted`] for those commands).
    pub fn command(&mut self, cmd: &str) -> Result<String> {
        let lines = self.exchange(cmd)?;
        let data = parse_first(&lines)?;
        if lines.len() > 1 {
            return Err(SdkError::Parse(format!(
                "unexpected counted response to {cmd}: {}",
                lines[0]
            )));
        }
        Ok(data)
    }

    /// Send a command whose response is `OK count=<N> ...` followed by
    /// exactly N data lines (`ts get`). Returns the `OK` data and the N lines.
    pub fn command_counted(&mut self, cmd: &str) -> Result<(String, Vec<String>)> {
        self.command_counted_max(cmd, MAX_COUNTED_LINES)
    }

    /// Like [`Transport::command_counted`] with a tighter bound: a header
    /// announcing more than `max_count` lines is a protocol violation
    /// (`ts get <max>` answers at most `max` events), refused before any line
    /// is waited for.
    pub fn command_counted_max(
        &mut self,
        cmd: &str,
        max_count: u64,
    ) -> Result<(String, Vec<String>)> {
        self.count_limit = max_count.min(MAX_COUNTED_LINES);
        let result = self.exchange(cmd);
        self.count_limit = MAX_COUNTED_LINES;
        let mut lines = result?;
        let data = parse_first(&lines)?;
        protocol::parse_count_field(&data)?;
        lines.remove(0);
        Ok((data, lines))
    }

    /// Send an arbitrary command and return **every** line of the response
    /// as received (`OK`/`ERR` header and, for a counted response, all N
    /// continuation lines), unparsed. A device `ERR` is a normal return
    /// value here. `subscribe` is refused locally: the SDK owns the device
    /// subscription ([`Transport::subscribe_events`]).
    pub fn raw(&mut self, cmd: &str) -> Result<Vec<String>> {
        let first_word = cmd.split_whitespace().next().unwrap_or_default();
        if first_word.eq_ignore_ascii_case(SUBSCRIBE_COMMAND) {
            return Err(SdkError::InvalidArgument(
                "subscribe is managed by the SDK and cannot be sent as a raw command".into(),
            ));
        }
        self.exchange(cmd)
    }

    /// Attach a push event subscriber. The first subscriber switches the
    /// device subscription on; later ones share it. Every subscriber
    /// receives every event. Dropping the receiver unsubscribes; the device
    /// is switched off once no subscriber is left (see the module docs).
    pub fn subscribe_events(&mut self) -> Result<EventReceiver> {
        self.ensure_synced()?;
        // Register before asking the device so no event slips through
        // between its `OK` and the registration.
        let receiver = self.attach(false)?;
        if !self.device_subscribed {
            {
                let mut monitor = self.monitor.lock().expect("monitor poisoned");
                if self.subscribe_unconfirmed {
                    // The device may still be on (an earlier switch was not
                    // confirmed) and then keeps its numbering: take the first
                    // block as it comes.
                    monitor.resync();
                } else {
                    // A new device subscription numbers its blocks from 0.
                    monitor.restart();
                }
            }
            let switched_on = self
                .exchange_unsynced("subscribe on")
                .and_then(|lines| parse_first(&lines));
            if let Err(e) = switched_on {
                // Only this call registers subscribers (`&mut self`) and the
                // reader only ever removes dead ones, so ours is the last.
                self.subscribers
                    .lock()
                    .expect("subscribers poisoned")
                    .attached
                    .pop();
                // A device error is a definite answer; silence is not.
                self.subscribe_unconfirmed = !matches!(
                    e,
                    SdkError::Busy { .. } | SdkError::BadCommand | SdkError::BadParam { .. }
                );
                return Err(e);
            }
            self.device_subscribed = true;
            self.subscribe_unconfirmed = false;
        }
        Ok(receiver)
    }

    /// Release the device subscription now if no subscriber is left (the
    /// eager form of the release that otherwise precedes the next command).
    pub fn unsubscribe_events(&mut self) -> Result<()> {
        self.ensure_synced()?;
        self.release_unused_subscription();
        // The `subscribe off` may have desynchronised the stream.
        self.ensure_synced()
    }

    /// Attach a listener: it receives every push event that arrives, and
    /// nothing is sent to the device. Without a subscriber that is what the
    /// device announces on its own (completions, the failsafe, UART data);
    /// `! TS` blocks arrive only while somebody holds a receiver of
    /// [`Transport::subscribe_events`].
    pub fn listen_events(&mut self) -> Result<EventReceiver> {
        self.attach(true)
    }

    /// Register a receiver. Fails once the reader has stopped.
    fn attach(&self, passive: bool) -> Result<EventReceiver> {
        let mut list = self.subscribers.lock().expect("subscribers poisoned");
        if list.ended {
            return Err(SdkError::Disconnected);
        }
        let (tx, rx) = mpsc::sync_channel(EVENT_QUEUE_CAPACITY);
        let alive = Arc::new(());
        list.attached
            .push(Subscriber::new(passive, tx, Arc::downgrade(&alive)));
        Ok(EventReceiver { rx, _alive: alive })
    }

    /// Number of subscribers (listeners excluded) whose receiver has not been
    /// dropped.
    fn live_subscribers(&self) -> usize {
        self.subscribers
            .lock()
            .expect("subscribers poisoned")
            .attached
            .iter()
            .filter(|s| !s.passive && s.is_alive())
            .count()
    }

    // --- exchange machinery ---

    /// One full command exchange after making sure the stream is in step.
    fn exchange(&mut self, cmd: &str) -> Result<Vec<String>> {
        self.ensure_synced()?;
        self.release_unused_subscription();
        // The lazy `subscribe off` may have desynchronised the stream.
        self.ensure_synced()?;
        self.exchange_unsynced(cmd)
    }

    /// Fail on a closed transport and resynchronise a desynchronised one.
    fn ensure_synced(&mut self) -> Result<()> {
        if self.closed {
            return Err(SdkError::Disconnected);
        }
        if self.desync {
            if self.resync().is_err() {
                self.close();
                return Err(SdkError::Disconnected);
            }
            self.desync = false;
        }
        Ok(())
    }

    /// Switch the device subscription off when its last subscriber is gone.
    ///
    /// This is housekeeping for the benefit of no caller in particular, so a
    /// failure is logged and never becomes the error of the command it
    /// precedes. The device state is then unknown; it is considered off (the
    /// next subscriber sends `subscribe on` again, which is idempotent) so the
    /// off is attempted once, not before every later command. A timeout
    /// leaves the stream desynchronised; the caller resynchronises it before
    /// sending its own command.
    fn release_unused_subscription(&mut self) {
        if !self.device_subscribed || self.live_subscribers() != 0 {
            return;
        }
        let switched_off = self
            .exchange_unsynced("subscribe off")
            .and_then(|lines| parse_first(&lines));
        match switched_off {
            Ok(_) => self.subscribe_unconfirmed = false,
            Err(e) => {
                eprintln!("tcapi-sdk: error: releasing the unused device subscription failed: {e}");
                // The device may still be on.
                self.subscribe_unconfirmed = true;
            }
        }
        self.device_subscribed = false;
    }

    /// Write `cmd` and read its complete response: the first line, plus N
    /// more when the `OK` header carries `count=<N>`.
    fn exchange_unsynced(&mut self, cmd: &str) -> Result<Vec<String>> {
        self.write_line(cmd)?;
        let first = self.recv_line()?;
        let count = match protocol::parse_response(&first) {
            Ok(Response::Ok(data)) => self.header_count(cmd, &data)?,
            // `ERR NAME count=N` is followed by N continuation lines too.
            Ok(Response::Err(code)) => self.header_count(cmd, &code)?,
            Ok(Response::Push(_)) => {
                // The reader routes push lines to the event path, so this
                // cannot happen; treat it as stream corruption regardless.
                return Err(self.desynchronised(SdkError::Parse(format!(
                    "push line in response position: {first}"
                ))));
            }
            Err(e) => return Err(self.desynchronised(e)),
        };

        let mut lines = Vec::with_capacity(1 + count);
        lines.push(first);
        // Per-line deadline: a slow stream of a large capture must not trip
        // the budget that bounds the header.
        for _ in 0..count {
            lines.push(self.recv_line()?);
        }
        Ok(lines)
    }

    /// Number of continuation lines announced by an `OK` / `ERR` header of the
    /// answer to `cmd` (0 when it has no `count=`, and for the one command
    /// whose `count=` counts something else). A corrupt or absurd count
    /// desynchronises.
    fn header_count(&mut self, cmd: &str, data: &str) -> Result<usize> {
        if !data.split_whitespace().any(|t| t.starts_with("count=")) || count_is_not_lines(cmd) {
            return Ok(0);
        }
        let count = protocol::parse_count_field(data).map_err(|e| self.desynchronised(e))?;
        let limit = self.count_limit;
        if count > limit {
            return Err(self.desynchronised(SdkError::Parse(format!(
                "count={count} exceeds the {limit} line limit: {data}"
            ))));
        }
        // Bounded by MAX_COUNTED_LINES above.
        Ok(count as usize)
    }

    /// Mark the stream as out of step and hand `err` back to the caller.
    fn desynchronised(&mut self, err: SdkError) -> SdkError {
        self.desync = true;
        err
    }

    /// `ping <random>` and discard response lines until its `pong`.
    fn resync(&mut self) -> Result<()> {
        let nonce = random_u32();
        self.write_line(&format!("ping {nonce}"))?;
        let deadline = Instant::now() + self.timeout;
        loop {
            let line = self.recv_until(deadline)?;
            let is_our_pong = matches!(
                protocol::parse_response(&line),
                Ok(Response::Ok(data)) if protocol::parse_pong(&data).is_ok_and(|n| n == nonce)
            );
            if is_our_pong {
                return Ok(());
            }
        }
    }

    /// Stop the reader and refuse all further operations.
    fn close(&mut self) {
        self.closed = true;
        self.shutdown.store(true, Ordering::Relaxed);
    }

    fn write_line(&mut self, cmd: &str) -> Result<()> {
        if cmd.contains(['\r', '\n']) {
            return Err(SdkError::InvalidArgument(
                "command contains a line break".into(),
            ));
        }
        if cmd.len() > protocol::MAX_LINE_BYTES {
            return Err(SdkError::InvalidArgument(format!(
                "command is {} bytes, the device accepts at most {}",
                cmd.len(),
                protocol::MAX_LINE_BYTES
            )));
        }
        let line = format!("{cmd}\r\n");
        let result = self
            .writer
            .write_all(line.as_bytes())
            .and_then(|()| self.writer.flush());
        match result {
            Ok(()) => {
                notify_hook(&self.hook_slot, TrafficDirection::Sent, cmd);
                Ok(())
            }
            // A write failure after the reader thread died means the device
            // is gone; report that uniformly instead of a raw I/O error.
            Err(_) if self.reader_exited() => Err(SdkError::Disconnected),
            Err(e) => {
                // Part of the command may have reached the device.
                self.desync = true;
                Err(e.into())
            }
        }
    }

    /// The reader has stopped, or is past its last delivery: a receiver may
    /// see the end before the thread has finished.
    fn reader_exited(&self) -> bool {
        let ended = self
            .subscribers
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .ended;
        ended || self.reader.as_ref().is_none_or(|h| h.is_finished())
    }

    /// Next response line within one command timeout. A timeout means the
    /// stream may be out of step.
    fn recv_line(&mut self) -> Result<String> {
        let deadline = Instant::now() + self.timeout;
        let result = self.recv_until(deadline);
        if matches!(result, Err(SdkError::Timeout)) {
            self.desync = true;
        }
        result
    }

    fn recv_until(&self, deadline: Instant) -> Result<String> {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .unwrap_or(Duration::ZERO);
        match self.responses.recv_timeout(remaining) {
            Ok(line) => Ok(line),
            Err(RecvTimeoutError::Timeout) => Err(SdkError::Timeout),
            Err(RecvTimeoutError::Disconnected) => Err(SdkError::Disconnected),
        }
    }
}

/// `true` for the command whose `count=` is not the number of continuation
/// lines: `i2c scan` answers `OK count=<n> addrs=<hex>,...` in one line, `n`
/// being the number of addresses that acknowledged.
fn count_is_not_lines(cmd: &str) -> bool {
    let mut words = cmd.split_whitespace();
    matches!(
        (words.next(), words.next()),
        (Some(a), Some(b)) if a.eq_ignore_ascii_case("i2c") && b.eq_ignore_ascii_case("scan")
    )
}

/// A [`Transport`] that can be used from several threads, one command
/// exchange at a time.
///
/// Every method locks the transport for the **whole** exchange (the request
/// line, the response and, for a counted response, all its lines), so a
/// command from another thread (the watchdog heartbeat) can never be written
/// between a request and its response, and never interleaves with a counted
/// read. This is the serialisation rule of the heartbeat
/// (docs/sdk-api-design.md, "Heartbeat").
#[derive(Clone)]
pub(crate) struct SharedTransport(Arc<Mutex<Transport>>);

/// A non-owning handle: it does not keep the connection open.
pub(crate) struct WeakTransport(Weak<Mutex<Transport>>);

impl WeakTransport {
    /// The transport, or `None` once the connection has been dropped.
    pub(crate) fn upgrade(&self) -> Option<SharedTransport> {
        self.0.upgrade().map(SharedTransport)
    }
}

impl SharedTransport {
    pub(crate) fn new(transport: Transport) -> Self {
        Self(Arc::new(Mutex::new(transport)))
    }

    pub(crate) fn downgrade(&self) -> WeakTransport {
        WeakTransport(Arc::downgrade(&self.0))
    }

    /// A poisoned lock means another thread panicked in the middle of an
    /// exchange, so the stream position is unknown: the connection is
    /// unusable, which is what `Disconnected` says.
    fn lock(&self) -> Result<MutexGuard<'_, Transport>> {
        self.0.lock().map_err(|_| SdkError::Disconnected)
    }

    pub(crate) fn command(&self, cmd: &str) -> Result<String> {
        self.lock()?.command(cmd)
    }

    pub(crate) fn command_counted(&self, cmd: &str) -> Result<(String, Vec<String>)> {
        self.lock()?.command_counted(cmd)
    }

    pub(crate) fn command_counted_max(
        &self,
        cmd: &str,
        max_count: u64,
    ) -> Result<(String, Vec<String>)> {
        self.lock()?.command_counted_max(cmd, max_count)
    }

    pub(crate) fn raw(&self, cmd: &str) -> Result<Vec<String>> {
        self.lock()?.raw(cmd)
    }

    pub(crate) fn subscribe_events(&self) -> Result<EventReceiver> {
        self.lock()?.subscribe_events()
    }

    pub(crate) fn unsubscribe_events(&self) -> Result<()> {
        self.lock()?.unsubscribe_events()
    }

    pub(crate) fn listen_events(&self) -> Result<EventReceiver> {
        self.lock()?.listen_events()
    }

    pub(crate) fn set_timeout(&self, timeout: Duration) -> Result<()> {
        self.lock()?.set_timeout(timeout);
        Ok(())
    }

    pub(crate) fn set_traffic_hook(&self, hook: Option<TrafficHook>) -> Result<()> {
        self.lock()?.set_traffic_hook(hook);
        Ok(())
    }

    /// `ping <value>`: returns the echoed value, `Parse` when the device
    /// answers a different one.
    pub(crate) fn ping(&self, value: u32) -> Result<u32> {
        let data = self.command(&format!("ping {value}"))?;
        let echoed = protocol::parse_pong(&data)?;
        if echoed != value {
            return Err(SdkError::Parse(format!(
                "ping {value} was answered with pong={echoed}"
            )));
        }
        Ok(echoed)
    }
}

/// The `OK` data of a response whose first line is `lines[0]`; `ERR` maps to
/// its typed error, with the continuation lines of a `count=N` form attached.
fn parse_first(lines: &[String]) -> Result<String> {
    let first = lines
        .first()
        .ok_or_else(|| SdkError::Parse("empty response".into()))?;
    match protocol::parse_response(first)? {
        Response::Ok(data) => Ok(data),
        Response::Err(code) => Err(SdkError::from_error_lines(&code, &lines[1..])),
        Response::Push(ev) => Err(SdkError::Parse(format!(
            "unexpected push event in response position: ! {ev}"
        ))),
    }
}

impl Drop for Transport {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::Relaxed);
        if let Some(handle) = self.reader.take() {
            // A panicked reader has nothing left to clean up on our side.
            let _ = handle.join();
        }
    }
}

/// Turns blocking reads into the timed ones [`reader_loop`] needs.
struct PumpedReader {
    chunks: Receiver<std::io::Result<Vec<u8>>>,
    pending: std::io::Cursor<Vec<u8>>,
}

impl PumpedReader {
    fn spawn(mut inner: impl Read + Send + 'static) -> Self {
        // Bounded: a peer that floods is slowed down by its own full pipe.
        let (tx, chunks) = mpsc::sync_channel(64);
        std::thread::spawn(move || {
            let mut buf = [0u8; 1024];
            loop {
                let message = match inner.read(&mut buf) {
                    Ok(0) => return, // EOF: the closed channel says so
                    Ok(n) => Ok(buf[..n].to_vec()),
                    Err(e) if is_transient(e.kind()) => continue,
                    Err(e) => Err(e),
                };
                let failed = message.is_err();
                if tx.send(message).is_err() || failed {
                    return;
                }
            }
        });
        Self {
            chunks,
            pending: std::io::Cursor::new(Vec::new()),
        }
    }
}

impl Read for PumpedReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.pending.read(buf)?;
        if n > 0 || buf.is_empty() {
            return Ok(n);
        }
        match self.chunks.recv_timeout(READ_POLL_INTERVAL) {
            Ok(chunk) => {
                self.pending = std::io::Cursor::new(chunk?);
                self.pending.read(buf)
            }
            Err(RecvTimeoutError::Timeout) => Err(std::io::ErrorKind::TimedOut.into()),
            Err(RecvTimeoutError::Disconnected) => Ok(0),
        }
    }
}

/// Ends the receivers when the reader stops, also when it stops by a panic (a
/// [`TrafficHook`] runs on its thread).
struct EndOfStream(Subscribers);

impl Drop for EndOfStream {
    fn drop(&mut self) {
        let mut list = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        list.ended = true;
        // Dropping the senders ends every receiver once it has taken what is
        // still queued.
        list.attached.clear();
    }
}

/// Read errors that only mean "nothing yet".
fn is_transient(kind: std::io::ErrorKind) -> bool {
    matches!(
        kind,
        std::io::ErrorKind::TimedOut | std::io::ErrorKind::Interrupted
    )
}

fn reader_loop(
    mut port: Box<dyn Read + Send>,
    resp_tx: Sender<String>,
    subscribers: Subscribers,
    monitor: SharedMonitor,
    hook_slot: HookSlot,
    shutdown: Arc<AtomicBool>,
) {
    let _end = EndOfStream(Arc::clone(&subscribers));
    let mut acc: Vec<u8> = Vec::new();
    let mut discarding = false;
    let mut chunk = [0u8; 256];

    while !shutdown.load(Ordering::Relaxed) {
        match port.read(&mut chunk) {
            Ok(0) => break, // EOF: device gone
            Ok(n) => {
                for &byte in &chunk[..n] {
                    if byte == b'\n' {
                        if std::mem::take(&mut discarding) {
                            // The end of the runaway line: back in step.
                            acc.clear();
                            continue;
                        }
                        let line = String::from_utf8_lossy(&acc).into_owned();
                        acc.clear();
                        let trimmed = line.trim_end_matches(['\r', '\n']);
                        if trimmed.is_empty() {
                            continue;
                        }
                        if let Ok(Response::Push(payload)) = protocol::parse_response(trimmed) {
                            notify_hook(&hook_slot, TrafficDirection::Event, trimmed);
                            dispatch_event(&subscribers, &monitor, trimmed, &payload);
                        } else {
                            notify_hook(&hook_slot, TrafficDirection::Received, trimmed);
                            if resp_tx.send(trimmed.to_string()).is_err() {
                                return; // Transport dropped
                            }
                        }
                    } else if discarding {
                        // Skipping to the next newline.
                    } else if acc.len() >= MAX_LINE_BYTES {
                        acc.clear();
                        discarding = true;
                        deliver(
                            &subscribers,
                            &[PushEvent::Loss(StreamLoss::Corrupt {
                                stream: None,
                                reason: format!(
                                    "a line longer than {MAX_LINE_BYTES} bytes was discarded"
                                ),
                            })],
                        );
                    } else {
                        acc.push(byte);
                    }
                }
            }
            Err(e) if is_transient(e.kind()) => {}
            Err(_) => break, // fatal I/O error: device gone
        }
    }
    // `resp_tx` and `_end` drop here; pending recv calls observe Disconnected.
}

/// Push events whose loss must not pass unseen: a malformed one is delivered
/// as a [`StreamLoss::Corrupt`] notice and not just logged (a failsafe trip,
/// the data of a burst, the end of a sequence or burst, received bytes).
const NEVER_SILENT_EVENTS: [&str; 6] = [
    "FAILSAFE",
    "BD",
    "BURST_DONE",
    "SEQ_DONE",
    "SHIFT_CHANGE",
    "UART_RX",
];

/// Decode one push line and fan the result out to every live subscriber,
/// pruning the ones whose receiver is gone. Unknown and malformed events are
/// logged and dropped (R-E2): they are neither delivered nor treated as
/// responses; a `! TS` line that does not decode and a malformed event of
/// [`NEVER_SILENT_EVENTS`] are the exceptions, they are losses and are
/// delivered as one.
fn dispatch_event(subscribers: &Subscribers, monitor: &SharedMonitor, line: &str, payload: &str) {
    let mut events: Vec<PushEvent> = Vec::with_capacity(2);
    match protocol::parse_push_event(payload) {
        Ok(PushEvent::Unknown { .. }) => {
            eprintln!("tcapi-sdk: error: dropping unknown event: {line}");
            return;
        }
        Ok(PushEvent::Events(block)) => {
            let loss = monitor.lock().expect("monitor poisoned").observe(&block);
            events.extend(loss.map(PushEvent::Loss));
            events.push(PushEvent::Events(block));
        }
        Ok(PushEvent::ShiftSamples(block)) => {
            let loss = monitor
                .lock()
                .expect("monitor poisoned")
                .observe_shift(&block);
            events.extend(loss.map(PushEvent::Loss));
            events.push(PushEvent::ShiftSamples(block));
        }
        Ok(event) => events.push(event),
        Err(err) => {
            let trimmed = payload.trim();
            let name = trimmed.split(' ').next().unwrap_or_default();
            if NEVER_SILENT_EVENTS.contains(&name) {
                events.push(PushEvent::Loss(StreamLoss::Corrupt {
                    stream: None,
                    reason: format!("malformed {name} event ({err}): {line}"),
                }));
                deliver(subscribers, &events);
                return;
            }
            let Some(b64) = trimmed
                .strip_prefix("TS")
                .filter(|rest| rest.is_empty() || rest.starts_with(' '))
            else {
                eprintln!("tcapi-sdk: error: dropping malformed event ({err}): {line}");
                return;
            };
            let loss = monitor
                .lock()
                .expect("monitor poisoned")
                .observe_corrupt(b64, &err.to_string());
            events.push(PushEvent::Loss(loss));
        }
    }
    deliver(subscribers, &events);
}

/// Fan `events` out to every live subscriber, pruning the gone ones.
fn deliver(subscribers: &Subscribers, events: &[PushEvent]) {
    let mut subscribers = subscribers.lock().expect("subscribers poisoned");
    for event in events {
        subscribers.attached.retain_mut(|sub| sub.deliver(event));
    }
}

#[cfg(test)]
mod tests;
