//! The push delivery of `subscribe on`: decoding of `! TS <base64>` event
//! blocks (docs/30-usb-protocol.md section 14.2) and the host-side loss
//! detection (section 14.5).
//!
//! Everything here is pure: the transport's reader thread feeds it lines and
//! delivers what it returns, and the golden tests replay the transcripts
//! through the same code.

use crate::error::{Result, SdkError};
use crate::types::{EventBlock, InputEvent, StreamLoss, TimeKind};

/// Version of the input-event block this decoder reads (high nibble of the
/// first byte).
const BLOCK_VERSION: u8 = 1;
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

/// A byte cursor over the block.
struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl Reader<'_> {
    fn u8(&mut self, what: &str) -> Result<u8> {
        let b = *self
            .bytes
            .get(self.pos)
            .ok_or_else(|| corrupt(format!("block ends inside {what}")))?;
        self.pos += 1;
        Ok(b)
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

/// Decode the text after `TS ` of a `! TS` push line (the base64). See
/// [`decode_block`] for `Ok(None)`.
pub fn decode_ts_payload(base64: &str) -> Result<Option<EventBlock>> {
    decode_block(&base64_decode(base64.trim())?)
}

/// `(seq, END flag)` of a block whose base64 text decodes far enough to
/// read them, even when the rest of the block is damaged.
fn peek_head(base64: &str) -> Option<(u16, bool)> {
    let bytes = base64_decode(base64.trim()).ok()?;
    (bytes.len() >= 3 && bytes[0] >> 4 == BLOCK_VERSION).then(|| {
        (
            u16::from_le_bytes([bytes[1], bytes[2]]),
            bytes[0] & FLAG_END != 0,
        )
    })
}

/// Follows the block numbers of one subscription and reports what the host
/// finds missing (SPEC-XFER-LOSS-003: `seq` continuity only, no CRC).
#[derive(Debug, Default)]
pub struct StreamMonitor {
    /// The `seq` the next block must carry; `None` until the first block
    /// after a (re)start has been seen.
    expected: Option<u16>,
}

impl StreamMonitor {
    /// A monitor that expects a new subscription (`seq` 0 first).
    pub fn new() -> Self {
        Self { expected: Some(0) }
    }

    /// The device state is unknown (a `subscribe on` / `off` went
    /// unconfirmed): accept the next block whatever its number.
    pub fn resync(&mut self) {
        self.expected = None;
    }

    /// The device starts a new subscription (`subscribe on` sent, or the
    /// `END` block seen): the next block is number 0.
    pub fn restart(&mut self) {
        self.expected = Some(0);
    }

    /// Account for one decoded block; a gap in `seq` is a loss. A `seq` that
    /// is not ahead of the expected one (a repeat or an older block: the
    /// distance back is less than half the number space) is a duplicate: no
    /// loss, and the count does not move.
    pub fn observe(&mut self, block: &EventBlock) -> Option<StreamLoss> {
        if let Some(expected) = self.expected {
            let behind = expected.wrapping_sub(block.seq);
            if (1..=u16::MAX / 2).contains(&behind) {
                return None;
            }
        }
        let loss = match self.expected {
            Some(expected) if expected != block.seq => Some(StreamLoss::SeqGap {
                expected,
                got: block.seq,
                missing: block.seq.wrapping_sub(expected),
            }),
            _ => None,
        };
        // The END block closes the subscription; the next one starts at 0.
        self.expected = Some(if block.end {
            0
        } else {
            block.seq.wrapping_add(1)
        });
        loss
    }

    /// Account for a `! TS` line (the text after `! TS `) that did not decode:
    /// always a loss. When its `seq` can still be read the count stays in
    /// step, so the next good block does not report the same hole again.
    pub fn observe_corrupt(&mut self, base64: &str, reason: &str) -> StreamLoss {
        // After an END block the next one starts at 0.
        self.expected =
            peek_head(base64).map(|(seq, end)| if end { 0 } else { seq.wrapping_add(1) });
        StreamLoss::Corrupt {
            reason: reason.to_string(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use assert_matches::assert_matches;

    fn block(base64: &str) -> EventBlock {
        decode_ts_payload(base64).unwrap().expect("a v1 block")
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
    fn a_block_of_another_version_is_not_read() {
        // Version 2 (function-instance samples): left to the instance API.
        assert_eq!(decode_block(&[0x20, 0, 0, 0, 0, 0, 0, 0, 0]).unwrap(), None);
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
        assert_matches!(loss, StreamLoss::Corrupt { .. });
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
        assert_matches!(loss, StreamLoss::Corrupt { .. });
        assert_eq!(m.expected, Some(1));
        // Unreadable: the next block is accepted whatever its number.
        let _ = m.observe_corrupt("!!!", "x");
        assert_eq!(m.expected, None);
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
}
