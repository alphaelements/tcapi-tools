//! The push delivery of `subscribe on`: decoding of `! TS <base64>` event
//! blocks (docs/30-usb-protocol.md section 14.2) and the host-side loss
//! detection (section 14.5).
//!
//! Everything here is pure: the transport's reader thread feeds it lines and
//! delivers what it returns, and the golden tests replay the transcripts
//! through the same code.

use serde::{Deserialize, Serialize};

use crate::connection::Connection;
use crate::error::{Result, SdkError};
use crate::instance::{ShiftBlock, ShiftBlockSample};
use crate::protocol::Fields;
use crate::types::{BlockStream, EventBlock, InputEvent, StreamLoss, TimeKind};

/// Version of the input-event block this decoder reads (high nibble of the
/// first byte).
const BLOCK_VERSION: u8 = 1;
/// Version of the shift block (periodic samples of a shift register
/// instance, docs/30-usb-protocol.md section 14.12).
const SHIFT_BLOCK_VERSION: u8 = 2;
/// Longest instance id of a shift block.
const SHIFT_ID_MAX: usize = 12;
/// Widest sample of a shift block, in bits.
const SHIFT_BITS_MAX: u16 = 512;
/// Most samples one shift block carries.
const SHIFT_SAMPLES_MAX: u8 = 32;
/// `flags` bit 0: a PIO FIFO stall lost an unknown number of events.
const FLAG_STALL: u8 = 0x01;
/// `flags` bit 1: the last block of a subscription.
const FLAG_END: u8 = 0x02;
/// Size of the fixed head: `head` (1) + `seq` (2) + `count` (2).
const HEAD_BYTES: usize = 5;
/// Longest block the device sends (base64 of it is 512 characters).
const MAX_BLOCK_BYTES: usize = 384;
/// `change` byte that announces a full snapshot.
const CHANGE_SNAPSHOT: u8 = 0x80;

fn corrupt(msg: impl Into<String>) -> SdkError {
    SdkError::Parse(format!("corrupt ! TS block: {}", msg.into()))
}

/// Decode standard base64 with padding. Strict: no whitespace, no missing
/// padding, no non-zero trailing bits.
pub fn base64_decode(text: &str) -> Result<Vec<u8>> {
    fn value(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let bytes = text.as_bytes();
    if !bytes.len().is_multiple_of(4) {
        return Err(corrupt("base64 length is not a multiple of 4"));
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    let groups = bytes.len() / 4;
    let (quads, _) = bytes.as_chunks::<4>();
    for (i, quad) in quads.iter().enumerate() {
        let last = i + 1 == groups;
        let pad = if last {
            quad.iter().rev().take_while(|&&b| b == b'=').count()
        } else {
            0
        };
        if pad > 2 {
            return Err(corrupt("base64 padding"));
        }
        let mut acc: u32 = 0;
        for &b in &quad[..4 - pad] {
            let v = value(b).ok_or_else(|| corrupt("base64 character"))?;
            acc = (acc << 6) | u32::from(v);
        }
        acc <<= 6 * pad as u32;
        let triple = acc.to_be_bytes();
        // The bits that padding discards must be zero (canonical form).
        let keep = 3 - pad;
        if triple[1 + keep..4].iter().any(|&b| b != 0) {
            return Err(corrupt("base64 trailing bits"));
        }
        out.extend_from_slice(&triple[1..1 + keep]);
    }
    Ok(out)
}

/// The diagnostics of the event stream (`xfer diag`,
/// docs/30-usb-protocol.md section 14.9).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct XferDiag {
    /// Longest pass of the device's superloop in microseconds.
    pub maxcycle_us: u32,
    /// Most events the event buffer held at one time.
    pub maxused: u32,
    /// Events lost since the subscription began.
    pub lost: u64,
    /// Times a PIO FIFO stall lost an unknown number of events.
    pub stalls: u32,
    /// Blocks sent since the subscription began.
    pub blocks: u64,
}

/// Parse the `xfer diag` answer.
pub fn parse_xfer_diag(data: &str) -> Result<XferDiag> {
    let f = Fields::parse(
        "xfer diag",
        data,
        &["maxcycle_us", "maxused", "lost", "stalls", "blocks"],
    )?;
    Ok(XferDiag {
        maxcycle_us: f.dec("maxcycle_us")?,
        maxused: f.dec("maxused")?,
        lost: f.dec("lost")?,
        stalls: f.dec("stalls")?,
        blocks: f.dec("blocks")?,
    })
}

impl Connection {
    /// `xfer diag` — the counters of the event stream: the longest superloop
    /// pass, the fullest the event buffer got, the events lost, the stalls and
    /// the blocks sent.
    pub fn xfer_diag(&mut self) -> Result<XferDiag> {
        let data = self.transport.command("xfer diag")?;
        parse_xfer_diag(&data)
    }
}

/// A byte cursor over the block.
struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn u8(&mut self, what: &str) -> Result<u8> {
        let b = *self
            .bytes
            .get(self.pos)
            .ok_or_else(|| corrupt(format!("block ends inside {what}")))?;
        self.pos += 1;
        Ok(b)
    }

    /// The next `n` bytes.
    fn take(&mut self, n: usize, what: &str) -> Result<&'a [u8]> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|end| *end <= self.bytes.len())
            .ok_or_else(|| corrupt(format!("block ends inside {what}")))?;
        let out = &self.bytes[self.pos..end];
        self.pos = end;
        Ok(out)
    }

    fn u16(&mut self, what: &str) -> Result<u16> {
        let lo = self.u8(what)?;
        let hi = self.u8(what)?;
        Ok(u16::from_le_bytes([lo, hi]))
    }

    /// LEB128, at most 10 bytes and within 64 bits.
    fn leb(&mut self, what: &str) -> Result<u64> {
        let mut value: u64 = 0;
        for shift in (0..70).step_by(7) {
            let b = self.u8(what)?;
            let bits = u64::from(b & 0x7f);
            if shift == 63 && bits > 1 {
                return Err(corrupt(format!("{what} does not fit 64 bits")));
            }
            value |= bits << shift;
            if b & 0x80 == 0 {
                return Ok(value);
            }
        }
        Err(corrupt(format!("{what} is longer than 10 bytes")))
    }

    fn leb_u32(&mut self, what: &str) -> Result<u32> {
        u32::try_from(self.leb(what)?).map_err(|_| corrupt(format!("{what} does not fit 32 bits")))
    }
}

/// Decode the bytes of one block. Strict: the declared `count` and the byte
/// length must agree exactly, reserved codes are refused.
///
/// `Ok(None)` means a block of another version (function-instance samples),
/// which this decoder does not read.
pub fn decode_block(bytes: &[u8]) -> Result<Option<EventBlock>> {
    if bytes.len() > MAX_BLOCK_BYTES {
        return Err(corrupt(format!(
            "{} bytes exceed the {MAX_BLOCK_BYTES} byte limit",
            bytes.len()
        )));
    }
    let mut r = Reader { bytes, pos: 0 };
    let head = r.u8("head")?;
    if head >> 4 != BLOCK_VERSION {
        return Ok(None);
    }
    let flags = head & 0x0f;
    if flags & !(FLAG_STALL | FLAG_END) != 0 {
        return Err(corrupt(format!("reserved flag bits {flags:#x}")));
    }
    let seq = r.u16("seq")?;
    let count = r.u16("count")?;
    // Each event takes at least two bytes, so a count the block cannot hold
    // is refused before anything is allocated.
    if usize::from(count) * 2 > bytes.len().saturating_sub(HEAD_BYTES) {
        return Err(corrupt(format!(
            "count {count} does not fit in {} bytes",
            bytes.len()
        )));
    }
    let lost = r.leb("lost")?;
    let mut ticks = r.leb("time0")?;
    let kind_code = r.u8("time_kind0")?;
    let kind = TimeKind::from_code(kind_code)
        .ok_or_else(|| corrupt(format!("time_kind0 {kind_code} is not 0-2")))?;
    let mut pins = r.leb_u32("pins0")?;

    let mut events = Vec::with_capacity(usize::from(count));
    for i in 0..count {
        let dt = r.leb_u32("dt")?;
        ticks = ticks
            .checked_add(u64::from(dt))
            .ok_or_else(|| corrupt(format!("time of event {i} overflows 64 bits")))?;
        let change = r.u8("change")?;
        match change {
            0x00..=0x3f => {
                let bit = 1u32 << (change >> 1);
                if change & 1 == 1 {
                    pins |= bit;
                } else {
                    pins &= !bit;
                }
            }
            CHANGE_SNAPSHOT => pins = r.leb_u32("snapshot")?,
            other => return Err(corrupt(format!("reserved change byte {other:#04x}"))),
        }
        events.push(InputEvent {
            ticks,
            inputs: pins,
        });
    }
    if r.pos != bytes.len() {
        return Err(corrupt(format!(
            "{} bytes follow the {count} events",
            bytes.len() - r.pos
        )));
    }
    Ok(Some(EventBlock {
        seq,
        stall: flags & FLAG_STALL != 0,
        end: flags & FLAG_END != 0,
        lost,
        kind,
        events,
    }))
}

/// One decoded `! TS` block: which kind it is follows the version nibble of
/// its first byte.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TsBlock {
    /// Version 1: input events of the pins.
    Events(EventBlock),
    /// Version 2: samples of a shift register instance.
    Shift(ShiftBlock),
    /// A block version this decoder does not know.
    Other { version: u8 },
}

/// Decode the bytes of one shift block (section 14.12). Strict: reserved
/// flags, ranges and the exact length are checked.
pub fn decode_shift_block(bytes: &[u8]) -> Result<ShiftBlock> {
    if bytes.len() > MAX_BLOCK_BYTES {
        return Err(corrupt(format!(
            "{} bytes exceed the {MAX_BLOCK_BYTES} byte limit",
            bytes.len()
        )));
    }
    let mut r = Reader { bytes, pos: 0 };
    let head = r.u8("head")?;
    if head >> 4 != SHIFT_BLOCK_VERSION {
        return Err(corrupt(format!("shift block version {}", head >> 4)));
    }
    if head & 0x0f != 0 {
        return Err(corrupt(format!("reserved flag bits {:#x}", head & 0x0f)));
    }
    let seq = r.u16("seq")?;
    let id_len = usize::from(r.u8("id_len")?);
    if !(1..=SHIFT_ID_MAX).contains(&id_len) {
        return Err(corrupt(format!(
            "id length {id_len} is not 1-{SHIFT_ID_MAX}"
        )));
    }
    let id = r.take(id_len, "id")?;
    let function = std::str::from_utf8(id)
        .ok()
        .filter(|id| id.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or_else(|| corrupt("id is not ASCII text"))?
        .to_string();
    let bits = r.u16("bits")?;
    if !(1..=SHIFT_BITS_MAX).contains(&bits) {
        return Err(corrupt(format!("{bits} bits is not 1-{SHIFT_BITS_MAX}")));
    }
    let count = r.u8("count")?;
    if count > SHIFT_SAMPLES_MAX {
        return Err(corrupt(format!(
            "{count} samples exceed the {SHIFT_SAMPLES_MAX} a block carries"
        )));
    }
    let lost = r.leb("lost")?;
    let width = usize::from(bits).div_ceil(8);
    let mut samples = Vec::with_capacity(usize::from(count));
    let mut kind = None;
    if count > 0 {
        let code = r.u8("time_kind")?;
        kind = Some(
            TimeKind::from_code(code)
                .ok_or_else(|| corrupt(format!("time_kind {code} is not 0-2")))?,
        );
        let mut ticks = r.leb("time0")?;
        let mut period = r.leb("k0")?;
        samples.push(ShiftBlockSample {
            period,
            ticks,
            value: r.take(width, "value")?.to_vec(),
        });
        for i in 1..count {
            let dk = r.leb("dk")?;
            let dt = r.leb("dt")?;
            period = period
                .checked_add(dk)
                .ok_or_else(|| corrupt(format!("period of sample {i} overflows 64 bits")))?;
            ticks = ticks
                .checked_add(dt)
                .ok_or_else(|| corrupt(format!("time of sample {i} overflows 64 bits")))?;
            samples.push(ShiftBlockSample {
                period,
                ticks,
                value: r.take(width, "value")?.to_vec(),
            });
        }
    }
    if r.pos != bytes.len() {
        return Err(corrupt(format!(
            "{} bytes follow the {count} samples",
            bytes.len() - r.pos
        )));
    }
    Ok(ShiftBlock {
        seq,
        function,
        bits,
        lost,
        kind,
        samples,
    })
}

/// Decode the bytes of one `! TS` block of either version.
pub fn decode_ts_block(bytes: &[u8]) -> Result<TsBlock> {
    if bytes.first().is_some_and(|b| b >> 4 == SHIFT_BLOCK_VERSION) {
        return decode_shift_block(bytes).map(TsBlock::Shift);
    }
    Ok(match decode_block(bytes)? {
        Some(block) => TsBlock::Events(block),
        None => TsBlock::Other {
            version: bytes[0] >> 4,
        },
    })
}

/// Decode the text after `TS ` of a `! TS` push line (the base64). See
/// [`decode_ts_block`].
pub fn decode_ts_payload(base64: &str) -> Result<TsBlock> {
    decode_ts_block(&base64_decode(base64.trim())?)
}

/// `(version, seq, END flag)` of a block whose base64 text decodes far
/// enough to read them, even when the rest of the block is damaged.
fn peek_head(base64: &str) -> Option<(u8, u16, bool)> {
    let bytes = base64_decode(base64.trim()).ok()?;
    (bytes.len() >= 3).then(|| {
        (
            bytes[0] >> 4,
            u16::from_le_bytes([bytes[1], bytes[2]]),
            bytes[0] & FLAG_END != 0,
        )
    })
}

/// What the `seq` of a block does to the count of one numbering.
enum Follow {
    /// A repeat or an older block: no loss, the count does not move.
    Duplicate,
    /// The block is the next one (or the first); the loss, if blocks are
    /// missing before it.
    Next(Option<StreamLoss>),
}

fn follow(stream: BlockStream, expected: Option<u16>, seq: u16) -> Follow {
    if let Some(expected) = expected {
        let behind = expected.wrapping_sub(seq);
        if (1..=u16::MAX / 2).contains(&behind) {
            return Follow::Duplicate;
        }
    }
    Follow::Next(match expected {
        Some(expected) if expected != seq => Some(StreamLoss::SeqGap {
            stream,
            expected,
            got: seq,
            missing: seq.wrapping_sub(expected),
        }),
        _ => None,
    })
}

/// Follows the block numbers of one subscription and reports what the host
/// finds missing (SPEC-XFER-LOSS-003: `seq` continuity only, no CRC). The
/// input event blocks (version 1) and the shift blocks (version 2) have a
/// numbering each.
#[derive(Debug, Default)]
pub struct StreamMonitor {
    /// The `seq` the next input event block must carry; `None` until the
    /// first block after a (re)start has been seen.
    expected: Option<u16>,
    /// The same for the shift blocks.
    shift_expected: Option<u16>,
}

impl StreamMonitor {
    /// A monitor that expects a new subscription (`seq` 0 first).
    pub fn new() -> Self {
        Self {
            expected: Some(0),
            shift_expected: Some(0),
        }
    }

    /// The device state is unknown (a `subscribe on` / `off` went
    /// unconfirmed): accept the next block whatever its number.
    pub fn resync(&mut self) {
        self.expected = None;
        self.shift_expected = None;
    }

    /// The device starts a new subscription (`subscribe on` sent, or the
    /// `END` block seen): the next block is number 0.
    pub fn restart(&mut self) {
        self.expected = Some(0);
        self.shift_expected = Some(0);
    }

    /// Account for one decoded block; a gap in `seq` is a loss. A `seq` that
    /// is not ahead of the expected one (a repeat or an older block: the
    /// distance back is less than half the number space) is a duplicate: no
    /// loss, and the count does not move.
    pub fn observe(&mut self, block: &EventBlock) -> Option<StreamLoss> {
        let loss = match follow(BlockStream::Inputs, self.expected, block.seq) {
            Follow::Duplicate => return None,
            Follow::Next(loss) => loss,
        };
        // The END block closes the subscription; the next one starts at 0,
        // for the shift blocks too.
        if block.end {
            self.restart();
        } else {
            self.expected = Some(block.seq.wrapping_add(1));
        }
        loss
    }

    /// Account for one decoded shift block, like [`StreamMonitor::observe`]
    /// for the input event blocks.
    pub fn observe_shift(&mut self, block: &ShiftBlock) -> Option<StreamLoss> {
        match follow(BlockStream::Shift, self.shift_expected, block.seq) {
            Follow::Duplicate => None,
            Follow::Next(loss) => {
                self.shift_expected = Some(block.seq.wrapping_add(1));
                loss
            }
        }
    }

    /// Account for a `! TS` line (the text after `! TS `) that did not decode:
    /// always a loss. When its `seq` can still be read the count stays in
    /// step, so the next good block does not report the same hole again.
    pub fn observe_corrupt(&mut self, base64: &str, reason: &str) -> StreamLoss {
        let stream = match peek_head(base64) {
            // A damaged shift block moves only the shift numbering.
            Some((SHIFT_BLOCK_VERSION, seq, _)) => {
                self.shift_expected = Some(seq.wrapping_add(1));
                Some(BlockStream::Shift)
            }
            // After an END block the next one starts at 0.
            Some((BLOCK_VERSION, seq, end)) => {
                if end {
                    self.restart();
                } else {
                    self.expected = Some(seq.wrapping_add(1));
                }
                Some(BlockStream::Inputs)
            }
            // The head cannot be read: which numbering broke is unknown, so
            // both accept the next block whatever its number.
            _ => {
                self.resync();
                None
            }
        };
        StreamLoss::Corrupt {
            stream,
            reason: reason.to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use assert_matches::assert_matches;

    fn block(base64: &str) -> EventBlock {
        match decode_ts_payload(base64).unwrap() {
            TsBlock::Events(block) => block,
            other => panic!("not an input event block: {other:?}"),
        }
    }

    #[test]
    fn base64_round_trips_known_vectors() {
        assert_eq!(base64_decode("").unwrap(), b"");
        assert_eq!(base64_decode("Zg==").unwrap(), b"f");
        assert_eq!(base64_decode("Zm8=").unwrap(), b"fo");
        assert_eq!(base64_decode("Zm9v").unwrap(), b"foo");
        assert_eq!(base64_decode("Zm9vYmFy").unwrap(), b"foobar");
        assert_eq!(base64_decode("+/8=").unwrap(), [0xfb, 0xff]);
    }

    #[test]
    fn base64_refuses_malformed_text() {
        for bad in [
            "Zg=",      // length
            "Zg",       // missing padding
            "Zg=A",     // padding in the middle of a group
            "Z===",     // too much padding
            "Zh==",     // non-zero trailing bits
            "Zm9=",     // non-zero trailing bits
            "Zm9v ",    // whitespace
            "Zm9*",     // not in the alphabet
            "Zg==Zg==", // padding before the end
            "-_8=",     // URL-safe alphabet
        ] {
            assert_matches!(base64_decode(bad), Err(SdkError::Parse(_)), "{bad:?}");
        }
    }

    #[test]
    fn empty_block_decodes() {
        let b = block("EAAAAAAAAAAA");
        assert_eq!(
            b,
            EventBlock {
                seq: 0,
                stall: false,
                end: false,
                lost: 0,
                kind: TimeKind::Local,
                events: vec![],
            }
        );
    }

    #[test]
    fn one_event_block_gets_time_and_pins() {
        // xfer-events.txt one_event_rise: time0=1000, dt=500, pin 0 rises.
        let b = block("EAEAAQAA6AcAAPQDAQ==");
        assert_eq!(b.seq, 1);
        assert_eq!(
            b.events,
            vec![InputEvent {
                ticks: 1500,
                inputs: 1
            }]
        );
    }

    #[test]
    fn snapshot_loss_and_time_kind_are_read() {
        // multi_pin_same_time: time_kind0=1, snapshot 0x3.
        let b = block("EAMAAQAAAAEACoAD");
        assert_eq!(b.kind, TimeKind::Global);
        assert_eq!(
            b.events,
            vec![InputEvent {
                ticks: 10,
                inputs: 3
            }]
        );
        // loss_then_event: lost=5.
        let b = block("EAQAAQAFwMQHAQABAQ==");
        assert_eq!((b.lost, b.stall, b.end), (5, false, false));
        assert_eq!(b.events[0].ticks, 123_457);
    }

    #[test]
    fn stall_and_end_flags_are_read() {
        // stream.txt: flags=1 (STALL), flags=2 (END).
        assert!(block("EQEAAQAA7gUAAe4FAA==").stall);
        let end = block("EgAAAAAAAAAA");
        assert!(end.end && !end.stall && end.events.is_empty());
    }

    #[test]
    fn a_block_of_another_version_is_not_read_as_input_events() {
        assert_eq!(decode_block(&[0x20, 0, 0, 0, 0, 0, 0, 0, 0]).unwrap(), None);
        assert_eq!(
            decode_ts_block(&[0x30, 0, 0, 0, 0]).unwrap(),
            TsBlock::Other { version: 3 }
        );
        assert_matches!(decode_ts_block(&[]), Err(SdkError::Parse(_)));
    }

    #[test]
    fn truncated_and_oversized_blocks_are_refused() {
        let full = base64_decode("EAEAAQAA6AcAAPQDAQ==").unwrap();
        for cut in 0..full.len() {
            assert_matches!(
                decode_block(&full[..cut]),
                Err(SdkError::Parse(_)),
                "cut at {cut}"
            );
        }
        let mut long = full.clone();
        long.push(0);
        assert_matches!(decode_block(&long), Err(SdkError::Parse(_)));
        assert_matches!(
            decode_block(&vec![0x10; MAX_BLOCK_BYTES + 1]),
            Err(SdkError::Parse(_))
        );
    }

    #[test]
    fn reserved_codes_are_refused() {
        // flags bit 2, time_kind0=3, change 0x40 and 0x81.
        assert_matches!(
            decode_block(&[0x14, 0, 0, 0, 0, 0, 0, 0, 0]),
            Err(SdkError::Parse(_))
        );
        assert_matches!(
            decode_block(&[0x10, 0, 0, 0, 0, 0, 0, 3, 0]),
            Err(SdkError::Parse(_))
        );
        for change in [0x40u8, 0x7f, 0x81, 0xff] {
            assert_matches!(
                decode_block(&[0x10, 0, 0, 1, 0, 0, 0, 0, 0, 0, change]),
                Err(SdkError::Parse(_)),
                "change {change:#x}"
            );
        }
    }

    #[test]
    fn a_count_the_block_cannot_hold_is_refused_before_allocating() {
        assert_matches!(
            decode_block(&[0x10, 0, 0, 0xff, 0xff, 0, 0, 0, 0]),
            Err(SdkError::Parse(_))
        );
    }

    #[test]
    fn leb_limits_are_enforced() {
        // time0 of 11 continuation bytes, and 10 bytes that overflow u64.
        let mut b = vec![0x10, 0, 0, 0, 0, 0];
        b.extend([0x80; 10]);
        b.extend([0x00, 0, 0]);
        assert_matches!(decode_block(&b), Err(SdkError::Parse(_)));
        let mut b = vec![0x10, 0, 0, 0, 0, 0];
        b.extend([0xff; 9]);
        b.extend([0x02, 0, 0]);
        assert_matches!(decode_block(&b), Err(SdkError::Parse(_)));
        // The largest legal time0 (2^64 - 1) is accepted.
        let mut b = vec![0x10, 0, 0, 0, 0, 0];
        b.extend([0xff; 9]);
        b.extend([0x01, 0, 0]);
        assert_eq!(decode_block(&b).unwrap().unwrap().events.len(), 0);
        // dt beyond u32 and a time that overflows.
        let ok = vec![0x10, 0, 0, 1, 0, 0, 0, 0, 0];
        let mut b = ok.clone();
        b.extend([0xff, 0xff, 0xff, 0xff, 0x1f, 0x01]);
        assert_matches!(decode_block(&b), Err(SdkError::Parse(_)));
        let mut b = vec![0x10, 0, 0, 1, 0, 0];
        b.extend([0xff; 9]);
        b.extend([0x01, 0, 0, 1, 1]);
        assert_matches!(decode_block(&b), Err(SdkError::Parse(_)));
    }

    #[test]
    fn many_events_with_pins_in_a_row() {
        // 63 events, the size of a `ts get` page, alternating pin 0.
        let mut b = vec![0x10, 7, 0, 63, 0, 0, 0, 0, 0];
        for i in 0..63u32 {
            b.push(1); // dt
            b.push(u8::from(i % 2 == 0)); // pin 0 rises, then falls
        }
        let block = decode_block(&b).unwrap().unwrap();
        assert_eq!(block.events.len(), 63);
        assert_eq!(block.events[0].inputs, 1);
        assert_eq!(block.events[1].inputs, 0);
        assert_eq!(block.events[62].ticks, 63);
    }

    #[test]
    fn monitor_accepts_a_continuous_run_and_wraps() {
        let mut m = StreamMonitor::new();
        let mk = |seq| EventBlock {
            seq,
            stall: false,
            end: false,
            lost: 0,
            kind: TimeKind::Local,
            events: vec![],
        };
        assert_eq!(m.observe(&mk(0)), None);
        assert_eq!(m.observe(&mk(1)), None);
        m.expected = Some(65535);
        assert_eq!(m.observe(&mk(65535)), None);
        assert_eq!(m.observe(&mk(0)), None);
    }

    #[test]
    fn monitor_reports_gaps_with_the_number_of_missing_blocks() {
        let mut m = StreamMonitor::new();
        let mk = |seq| EventBlock {
            seq,
            stall: false,
            end: false,
            lost: 0,
            kind: TimeKind::Local,
            events: vec![],
        };
        assert_eq!(m.observe(&mk(0)), None);
        assert_eq!(
            m.observe(&mk(3)),
            Some(StreamLoss::SeqGap {
                stream: BlockStream::Inputs,
                expected: 1,
                got: 3,
                missing: 2
            })
        );
        // Counting resumes after the block that revealed the gap.
        assert_eq!(m.observe(&mk(4)), None);
        // A gap across the wrap: expected 65530, got 2 -> 8 missing.
        m.expected = Some(65530);
        assert_eq!(
            m.observe(&mk(2)),
            Some(StreamLoss::SeqGap {
                stream: BlockStream::Inputs,
                expected: 65530,
                got: 2,
                missing: 8
            })
        );
    }

    #[test]
    fn monitor_treats_a_duplicate_or_backward_seq_as_a_duplicate_not_a_loss() {
        let mut m = StreamMonitor::new();
        let mk = |seq| EventBlock {
            seq,
            stall: false,
            end: false,
            lost: 0,
            kind: TimeKind::Local,
            events: vec![],
        };
        for seq in 0..=4 {
            assert_eq!(m.observe(&mk(seq)), None);
        }
        // Repeat of the last block, and an older one: no loss, no movement.
        assert_eq!(m.observe(&mk(4)), None);
        assert_eq!(m.expected, Some(5));
        assert_eq!(m.observe(&mk(2)), None);
        assert_eq!(m.expected, Some(5));
        // The stream goes on where it was.
        assert_eq!(m.observe(&mk(5)), None);
        // A duplicate across the wrap.
        m.expected = Some(1);
        assert_eq!(m.observe(&mk(65535)), None);
        assert_eq!(m.expected, Some(1));
    }

    #[test]
    fn a_corrupt_end_block_leaves_the_next_block_expected_at_seq_0() {
        let mut m = StreamMonitor::new();
        // head 0x12 = version 1 + END, seq 7, then cut.
        let loss = m.observe_corrupt("EgcAAA==", "x");
        assert_matches!(
            loss,
            StreamLoss::Corrupt {
                stream: Some(BlockStream::Inputs),
                ..
            }
        );
        assert_eq!(m.expected, Some(0));
        // A corrupt block without END still counts on from its seq.
        let _ = m.observe_corrupt("EAcAAA==", "x");
        assert_eq!(m.expected, Some(8));
    }

    #[test]
    fn monitor_expects_seq_0_after_a_restart_and_after_end() {
        let mut m = StreamMonitor::new();
        let mk = |seq, end| EventBlock {
            seq,
            stall: false,
            end,
            lost: 0,
            kind: TimeKind::Local,
            events: vec![],
        };
        // First block of a subscription is not 0: blocks were lost.
        assert_matches!(m.observe(&mk(2, false)), Some(StreamLoss::SeqGap { .. }));
        assert_eq!(m.observe(&mk(3, true)), None);
        assert_eq!(m.observe(&mk(0, false)), None);
        m.restart();
        assert_eq!(m.observe(&mk(0, false)), None);
    }

    #[test]
    fn monitor_keeps_in_step_over_a_corrupt_block_it_can_number() {
        let mut m = StreamMonitor::new();
        // seq 0 readable (head + seq), the rest cut.
        let loss = m.observe_corrupt("EAAAAA==", "x");
        assert_matches!(
            loss,
            StreamLoss::Corrupt {
                stream: Some(BlockStream::Inputs),
                ..
            }
        );
        assert_eq!(m.expected, Some(1));
        // Unreadable: the next block is accepted whatever its number.
        let loss = m.observe_corrupt("!!!", "x");
        assert_matches!(loss, StreamLoss::Corrupt { stream: None, .. });
        assert_eq!(m.expected, None);
        assert_eq!(m.shift_expected, None);
        let b = EventBlock {
            seq: 9,
            stall: false,
            end: false,
            lost: 0,
            kind: TimeKind::Local,
            events: vec![],
        };
        assert_eq!(m.observe(&b), None);
    }

    // --- shift blocks (version 2) ---

    /// pfn-shift.txt `shift_samples_ride_the_event_stream`: four 16 bit
    /// samples of `keyp`, a period of 150000 ticks.
    const SHIFT_BLOCK: &str = "IAAABGtleXAQAAQAAPCTCQCrzQHwkwmrzQHwkwmrzQHwkwmrzQ==";

    fn shift(bytes: &[u8]) -> Result<ShiftBlock> {
        decode_shift_block(bytes)
    }

    #[test]
    fn a_shift_block_carries_the_instance_and_every_sample() {
        let TsBlock::Shift(block) = decode_ts_payload(SHIFT_BLOCK).unwrap() else {
            panic!("not a shift block");
        };
        assert_eq!(
            (block.seq, block.function.as_str(), block.bits, block.lost),
            (0, "keyp", 16, 0)
        );
        assert_eq!(block.kind, Some(TimeKind::Local));
        let got: Vec<(u64, u64)> = block.samples.iter().map(|s| (s.period, s.ticks)).collect();
        assert_eq!(
            got,
            [(0, 150_000), (1, 300_000), (2, 450_000), (3, 600_000)]
        );
    }

    #[test]
    fn a_shift_block_without_samples_has_no_time_kind_and_tells_the_lost_periods() {
        // seq 5, id `a`, 8 bits, 0 samples, 8 periods lost.
        let block = shift(&[0x20, 5, 0, 1, b'a', 8, 0, 0, 8]).unwrap();
        assert_eq!((block.seq, block.lost, block.kind), (5, 8, None));
        assert!(block.samples.is_empty());
    }

    #[test]
    fn a_wide_sample_takes_ceil_bits_over_8_bytes() {
        // 12 bits: 2 bytes a sample; one sample at tick 1, period 7.
        let block = shift(&[0x20, 0, 0, 1, b'a', 12, 0, 1, 0, 1, 1, 7, 0x0a, 0xbc]).unwrap();
        assert_eq!(block.samples[0].value, [0x0a, 0xbc]);
        assert_eq!((block.samples[0].ticks, block.samples[0].period), (1, 7));
    }

    #[test]
    fn truncated_shift_blocks_are_refused_at_every_cut() {
        let full = base64_decode(SHIFT_BLOCK).unwrap();
        for cut in 0..full.len() {
            assert_matches!(shift(&full[..cut]), Err(SdkError::Parse(_)), "cut at {cut}");
        }
        let mut long = full.clone();
        long.push(0);
        assert_matches!(shift(&long), Err(SdkError::Parse(_)));
    }

    #[test]
    fn shift_blocks_with_out_of_range_fields_are_refused() {
        let ok = |id_len: u8, bits: u16, count: u8| {
            let mut b = vec![0x20, 0, 0, id_len];
            b.extend(std::iter::repeat_n(b'a', usize::from(id_len)));
            b.extend(bits.to_le_bytes());
            b.push(count);
            b.push(0); // lost
            b
        };
        // Sanity: the builder makes a valid empty block.
        assert!(shift(&ok(1, 8, 0)).is_ok());
        for bad in [
            ok(0, 8, 0),
            ok(13, 8, 0),
            ok(1, 0, 0),
            ok(1, 513, 0),
            ok(1, 8, 33),
        ] {
            assert_matches!(shift(&bad), Err(SdkError::Parse(_)), "{bad:?}");
        }
        assert!(shift(&ok(12, 512, 0)).is_ok());
        // Reserved flag bits, a time kind above 2, an id that is not text.
        let mut flagged = ok(1, 8, 0);
        flagged[0] = 0x21;
        assert_matches!(shift(&flagged), Err(SdkError::Parse(_)));
        let mut text = ok(1, 8, 0);
        text[4] = 0x80;
        assert_matches!(shift(&text), Err(SdkError::Parse(_)));
        let with_sample = [0x20, 0, 0, 1, b'a', 8, 0, 1, 0, 3, 0, 0, 0xff];
        assert_matches!(shift(&with_sample), Err(SdkError::Parse(_)));
        // The wrong block version is not a shift block.
        assert_matches!(
            shift(&[0x10, 0, 0, 1, b'a', 8, 0, 0, 0]),
            Err(SdkError::Parse(_))
        );
    }

    #[test]
    fn a_shift_block_number_gap_is_a_loss_apart_from_the_input_numbering() {
        let shift_block = |seq: u16| ShiftBlock {
            seq,
            function: "keyp".into(),
            bits: 8,
            lost: 0,
            kind: None,
            samples: Vec::new(),
        };
        let input = |seq: u16, end: bool| EventBlock {
            seq,
            stall: false,
            end,
            lost: 0,
            kind: TimeKind::Local,
            events: Vec::new(),
        };
        let mut m = StreamMonitor::new();
        assert_eq!(m.observe_shift(&shift_block(0)), None);
        assert_eq!(m.observe(&input(0, false)), None);
        assert_eq!(
            m.observe_shift(&shift_block(3)),
            Some(StreamLoss::SeqGap {
                stream: BlockStream::Shift,
                expected: 1,
                got: 3,
                missing: 2
            })
        );
        // A repeat moves nothing.
        assert_eq!(m.observe_shift(&shift_block(3)), None);
        assert_eq!(m.observe_shift(&shift_block(4)), None);
        // The END block of the input events starts both numberings again.
        assert_eq!(m.observe(&input(1, true)), None);
        assert_eq!(m.observe_shift(&shift_block(0)), None);
        assert_eq!(m.observe(&input(0, false)), None);
    }

    #[test]
    fn a_damaged_shift_block_keeps_the_shift_numbering_in_step() {
        let mut m = StreamMonitor::new();
        // Seq 0 readable, the rest cut off.
        let loss = m.observe_corrupt("IAAABGtleXA=", "cut");
        assert_matches!(
            loss,
            StreamLoss::Corrupt {
                stream: Some(BlockStream::Shift),
                ..
            }
        );
        let next = ShiftBlock {
            seq: 1,
            function: "keyp".into(),
            bits: 8,
            lost: 0,
            kind: None,
            samples: Vec::new(),
        };
        assert_eq!(m.observe_shift(&next), None);
    }

    #[test]
    fn xfer_diag_answer() {
        let d = parse_xfer_diag("maxcycle_us=0 maxused=2 lost=0 stalls=0 blocks=1").unwrap();
        assert_eq!((d.maxused, d.blocks), (2, 1));
        assert_matches!(
            parse_xfer_diag("maxcycle_us=0 maxused=2 lost=0 stalls=0"),
            Err(SdkError::Parse(_))
        );
        assert_matches!(
            parse_xfer_diag("maxcycle_us=x maxused=2 lost=0 stalls=0 blocks=1"),
            Err(SdkError::Parse(_))
        );
    }
}
