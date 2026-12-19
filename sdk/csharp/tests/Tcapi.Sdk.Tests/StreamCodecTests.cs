using System.Globalization;
using Xunit;

namespace Tcapi.Sdk.Tests;

// `! TS` block decoding and the host-side loss monitor (docs/30-usb-protocol.md
// sections 14.2 and 14.5; mirrors sdk/rust/src/stream.rs). The positive vectors are
// the codec vectors of protocol/golden/xfer-events.txt and the blocks of
// stream.txt; the negative ones are hand-built malformed blocks.

public class Base64Tests
{
    [Fact]
    public void DecodesTheRfc4648Vectors()
    {
        static string Text(string s) => System.Text.Encoding.ASCII.GetString(StreamCodec.Base64Decode(s));
        Assert.Equal("", Text(""));
        Assert.Equal("f", Text("Zg=="));
        Assert.Equal("fo", Text("Zm8="));
        Assert.Equal("foo", Text("Zm9v"));
        Assert.Equal("foobar", Text("Zm9vYmFy"));
        Assert.Equal(new byte[] { 0xFB, 0xFF }, StreamCodec.Base64Decode("+/8="));
    }

    [Theory]
    [InlineData("Zg=")] // length
    [InlineData("Zg")] // missing padding
    [InlineData("Zg=A")] // padding in the middle of a group
    [InlineData("Z===")] // too much padding
    [InlineData("Zh==")] // non-zero trailing bits
    [InlineData("Zm9=")] // non-zero trailing bits
    [InlineData("Zm9v ")] // whitespace
    [InlineData("Zm9*")] // not in the alphabet
    [InlineData("Zg==Zg==")] // padding before the end
    [InlineData("-_8=")] // URL-safe alphabet
    public void MalformedTextIsRefused(string bad) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => StreamCodec.Base64Decode(bad));
}

public class DecodeBlockTests
{
    private static EventBlock Block(string text) =>
        StreamCodec.DecodeTsPayload(text) ?? throw new InvalidOperationException("other version");

    private static void Refused(byte[] data) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => StreamCodec.DecodeBlock(data));

    [Fact]
    public void AnEmptyBlock() =>
        Assert.Equal(
            new EventBlock(0, false, false, 0, TimeKind.Local, []), Block("EAAAAAAAAAAA"));

    [Fact]
    public void OneEventGetsItsTimeAndPins()
    {
        // xfer-events.txt one_event_rise: time0=1000, dt=500, pin 0 rises.
        var b = Block("EAEAAQAA6AcAAPQDAQ==");
        Assert.Equal(1, b.Seq);
        Assert.Equal([new InputEvent(1500, 1)], b.Events);
    }

    [Fact]
    public void ASnapshotTheTimeKindAndACountedLoss()
    {
        // multi_pin_same_time: time_kind0=1, snapshot 0x3.
        var snap = Block("EAMAAQAAAAEACoAD");
        Assert.Equal(TimeKind.Global, snap.Kind);
        Assert.Equal([new InputEvent(10, 3)], snap.Events);
        // loss_then_event: lost=5.
        var lossy = Block("EAQAAQAFwMQHAQABAQ==");
        Assert.Equal((5UL, false, false), (lossy.Lost, lossy.Stall, lossy.End));
        Assert.Equal(123_457UL, lossy.Events[0].Ticks);
    }

    [Fact]
    public void TheStallAndEndFlags()
    {
        Assert.True(Block("EQEAAQAA7gUAAe4FAA==").Stall);
        var end = Block("EgAAAAAAAAAA");
        Assert.True(end.End);
        Assert.False(end.Stall);
        Assert.Empty(end.Events);
    }

    [Fact]
    public void ABlockOfAnotherVersionIsNotRead()
    {
        Assert.Null(StreamCodec.DecodeBlock(new byte[] { 0x20, 0, 0, 0, 0, 0, 0, 0, 0 }));
        Assert.Null(StreamCodec.DecodeTsPayload("IAAAAAA="));
    }

    [Fact]
    public void TruncatedAndOversizedBlocksAreRefused()
    {
        var full = StreamCodec.Base64Decode("EAEAAQAA6AcAAPQDAQ==");
        for (var cut = 0; cut < full.Length; cut++)
        {
            Refused(full[..cut]);
        }

        Refused([.. full, 0]);
        Refused(Enumerable.Repeat((byte)0x10, StreamCodec.MaxBlockBytes + 1).ToArray());
        Assert.NotNull(StreamCodec.DecodeBlock(new byte[] { 0x10, 0, 0, 0, 0, 0, 0, 0, 0 }));
    }

    [Theory]
    [InlineData(new byte[] { 0x14, 0, 0, 0, 0, 0, 0, 0, 0 })] // flags bit 2
    [InlineData(new byte[] { 0x10, 0, 0, 0, 0, 0, 0, 3, 0 })] // time_kind0 = 3
    [InlineData(new byte[] { 0x10, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0x40 })]
    [InlineData(new byte[] { 0x10, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0x7F })]
    [InlineData(new byte[] { 0x10, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0x81 })]
    [InlineData(new byte[] { 0x10, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0xFF })]
    public void ReservedCodesAreRefused(byte[] data) => Refused(data);

    [Fact]
    public void ACountTheBlockCannotHoldIsRefused() =>
        Refused([0x10, 0, 0, 0xFF, 0xFF, 0, 0, 0, 0]);

    [Fact]
    public void LebLimitsAreEnforced()
    {
        byte[] head = [0x10, 0, 0, 0, 0, 0];
        // time0 of 11 continuation bytes, and 10 bytes that overflow u64.
        Refused([.. head, .. Enumerable.Repeat((byte)0x80, 10), 0, 0, 0]);
        Refused([.. head, .. Enumerable.Repeat((byte)0xFF, 9), 0x02, 0, 0]);
        // The largest legal time0 (2^64 - 1) is accepted.
        Assert.NotNull(StreamCodec.DecodeBlock([.. head, .. Enumerable.Repeat((byte)0xFF, 9), 0x01, 0, 0]));
        // dt beyond u32.
        Refused([0x10, 0, 0, 1, 0, 0, 0, 0, 0, 0xFF, 0xFF, 0xFF, 0xFF, 0x1F, 0x01]);
        // A time that overflows 64 bits.
        Refused(
            [0x10, 0, 0, 1, 0, 0, .. Enumerable.Repeat((byte)0xFF, 9), 0x01, 0, 0, 1, 1]);
    }

    private static byte[] Leb(ulong n)
    {
        var output = new List<byte>();
        do
        {
            var low = (byte)(n & 0x7F);
            n >>= 7;
            output.Add((byte)(low | (n != 0 ? 0x80 : 0)));
        }
        while (n != 0);
        return [.. output];
    }

    [Fact]
    public void TheTimeOfTheLastEventMayReachU64MaxAndNotBeyond()
    {
        static byte[] OneEvent(ulong time0, ulong dt) =>
            [0x10, 0, 0, 1, 0, 0, .. Leb(time0), 0, 0, .. Leb(dt), 1];

        Assert.Equal(
            ulong.MaxValue,
            StreamCodec.DecodeBlock(OneEvent(ulong.MaxValue - 5, 5))!.Events[0].Ticks);
        Refused(OneEvent(ulong.MaxValue - 5, 6));
    }

    [Fact]
    public void SixtyThreeEventsInARow()
    {
        var data = new List<byte> { 0x10, 7, 0, 63, 0, 0, 0, 0, 0 };
        for (var i = 0; i < 63; i++)
        {
            data.Add(1);
            data.Add((byte)(i % 2 == 0 ? 1 : 0));
        }

        var b = StreamCodec.DecodeBlock(data.ToArray())!;
        Assert.Equal(63, b.Events.Count);
        Assert.Equal((1U, 0U), (b.Events[0].Inputs, b.Events[1].Inputs));
        Assert.Equal(63UL, b.Events[62].Ticks);
    }

    [Fact]
    public void EveryCodecVectorOfTheGoldenFileDecodesAsDocumented()
    {
        var lines = File.ReadAllLines(Path.Combine(GoldenCorpus.Directory, "xfer-events.txt"));
        var cases = 0;
        var decoded = new List<string>();
        foreach (var line in lines)
        {
            if (line.StartsWith("# decoded: ", StringComparison.Ordinal))
            {
                decoded.Add(line["# decoded: ".Length..]);
            }
            else if (line.StartsWith("bytes: ", StringComparison.Ordinal))
            {
                var hex = line["bytes: ".Length..];
                var bytes = Enumerable.Range(0, hex.Length / 2)
                    .Select(i => byte.Parse(hex.AsSpan(i * 2, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture))
                    .ToArray();
                var b = StreamCodec.DecodeBlock(bytes)!;
                var head = decoded[0].Split(' ').Select(kv => kv.Split('=')).ToDictionary(p => p[0], p => p[1]);
                var flags = int.Parse(head["flags"], CultureInfo.InvariantCulture);
                Assert.Equal(ushort.Parse(head["seq"], CultureInfo.InvariantCulture), b.Seq);
                Assert.Equal(ulong.Parse(head["lost"], CultureInfo.InvariantCulture), b.Lost);
                Assert.Equal(((flags & 1) != 0, (flags & 2) != 0), (b.Stall, b.End));
                Assert.Equal(int.Parse(head["time_kind0"], CultureInfo.InvariantCulture), (int)b.Kind);
                var t = ulong.Parse(head["time0"], CultureInfo.InvariantCulture);
                var want = new List<InputEvent>();
                foreach (var ev in decoded.Skip(1))
                {
                    var toks = ev.Split(' ');
                    t += ulong.Parse(toks[1]["dt=".Length..], CultureInfo.InvariantCulture);
                    want.Add(new InputEvent(
                        t, Convert.ToUInt32(toks[2]["pins=0x".Length..], 16)));
                }

                Assert.Equal(want, b.Events);
                cases++;
                decoded.Clear();
            }
            else if (line.StartsWith("line: ", StringComparison.Ordinal))
            {
                // The line carries the base64 of the bytes just checked.
                Assert.Equal(
                    Convert.ToBase64String(StreamCodec.Base64Decode(line["line: ! TS ".Length..])),
                    line["line: ! TS ".Length..]);
            }
        }

        Assert.True(cases >= 8);
    }

    [Fact]
    public void EveryBlockOfTheStreamTranscriptDecodes()
    {
        var n = 0;
        foreach (var c in GoldenCorpus.Load("stream"))
        {
            foreach (var step in c.Steps)
            {
                var wires = step.Kind == GoldenStepKind.Event ? [step.Text] : step.PreEvents;
                foreach (var wire in wires.Where(w => w.StartsWith("TS ", StringComparison.Ordinal)))
                {
                    Assert.NotNull(StreamCodec.DecodeTsPayload(wire["TS ".Length..]));
                    n++;
                }
            }
        }

        Assert.True(n > 20, $"{n} blocks");
    }
}

public class StreamMonitorTests
{
    private static EventBlock Mk(int seq, bool end = false) =>
        new((ushort)seq, false, end, 0, TimeKind.Local, []);

    [Fact]
    public void AContinuousRunWraps()
    {
        var m = new StreamMonitor();
        Assert.Null(m.Observe(Mk(0)));
        Assert.Null(m.Observe(Mk(1)));
        m.Expected = 65535;
        Assert.Null(m.Observe(Mk(65535)));
        Assert.Null(m.Observe(Mk(0)));
    }

    [Fact]
    public void GapsAreReportedWithTheNumberOfMissingBlocks()
    {
        var m = new StreamMonitor();
        Assert.Null(m.Observe(Mk(0)));
        Assert.Equal(new SeqGapLoss(1, 3, 2), m.Observe(Mk(3)));
        // Counting resumes after the block that revealed the gap.
        Assert.Null(m.Observe(Mk(4)));
        // A gap across the wrap: expected 65530, got 2 -> 8 missing.
        m.Expected = 65530;
        Assert.Equal(new SeqGapLoss(65530, 2, 8), m.Observe(Mk(2)));
        Assert.Equal(3, m.Expected);
    }

    [Fact]
    public void ADuplicateOrBackwardSeqIsNotALossAndDoesNotMoveTheCount()
    {
        var m = new StreamMonitor();
        for (var seq = 0; seq <= 4; seq++)
        {
            Assert.Null(m.Observe(Mk(seq)));
        }

        // A repeat of the last block, and an older one.
        Assert.Null(m.Observe(Mk(4)));
        Assert.Equal(5, m.Expected);
        Assert.Null(m.Observe(Mk(2)));
        Assert.Equal(5, m.Expected);
        // The stream goes on where it was.
        Assert.Null(m.Observe(Mk(5)));
        // A duplicate across the wrap.
        m.Expected = 1;
        Assert.Null(m.Observe(Mk(65535)));
        Assert.Equal(1, m.Expected);
    }

    [Fact]
    public void AJumpOfHalfTheNumberSpaceOrMoreIsAGapNotADuplicate()
    {
        var m = new StreamMonitor { Expected = 100 };
        Assert.Equal(new SeqGapLoss(100, 32868, 32768), m.Observe(Mk(32868)));

        // 32767 behind is still a duplicate; 32768 behind reads as ahead: a gap.
        m.Expected = 40000;
        Assert.Null(m.Observe(Mk(40000 - 32767)));
        Assert.Equal(40000, m.Expected);
        Assert.Equal(32768, m.Observe(Mk(40000 - 32768))!.Missing);
    }

    [Fact]
    public void Seq0IsExpectedAfterARestartAndAfterEnd()
    {
        var m = new StreamMonitor();
        // First block of a subscription is not 0: blocks were lost.
        Assert.IsType<SeqGapLoss>(m.Observe(Mk(2)));
        Assert.Null(m.Observe(Mk(3, end: true)));
        Assert.Null(m.Observe(Mk(0)));
        m.Restart();
        Assert.Null(m.Observe(Mk(0)));
    }

    [Fact]
    public void AfterResyncTheNextBlockIsTakenWhateverItsNumber()
    {
        var m = new StreamMonitor();
        m.Resync();
        Assert.Null(m.Expected);
        Assert.Null(m.Observe(Mk(40)));
        Assert.Equal(41, m.Expected);
    }

    [Fact]
    public void ACorruptBlockItCanNumberKeepsTheCountInStep()
    {
        var m = new StreamMonitor();
        // seq 0 readable (head + seq), the rest cut.
        Assert.IsType<CorruptLoss>(m.ObserveCorrupt("EAAAAA==", "x"));
        Assert.Equal(1, m.Expected);
        // Unreadable: the next block is accepted whatever its number.
        m.ObserveCorrupt("!!!", "x");
        Assert.Null(m.Expected);
        Assert.Null(m.Observe(Mk(9)));
    }

    [Fact]
    public void ACorruptEndBlockLeavesTheNextBlockExpectedAtSeq0()
    {
        var m = new StreamMonitor();
        // head 0x12 = version 1 + END, seq 7, then cut.
        Assert.Equal(
            new CorruptLoss("x", BlockStream.Inputs), m.ObserveCorrupt("EgcAAA==", "x"));
        Assert.Equal(0, m.Expected);
        // A corrupt block without END still counts on from its seq.
        m.ObserveCorrupt("EAcAAA==", "x");
        Assert.Equal(8, m.Expected);
    }

    [Fact]
    public void DroppingAnyBlockOfAGoldenSubscriptionReportsTheGap()
    {
        var best = new List<string>();
        foreach (var c in GoldenCorpus.Load("stream"))
        {
            var blocks = c.Steps
                .Where(s => s.Kind == GoldenStepKind.Event && s.Text.StartsWith("TS ", StringComparison.Ordinal))
                .Select(s => s.Text).ToList();
            if (blocks.Count > best.Count)
            {
                best = blocks;
            }
        }

        Assert.True(best.Count >= 2);
        var decoded = best.Select(w => StreamCodec.DecodeTsPayload(w["TS ".Length..])!).ToList();
        for (var drop = 0; drop < decoded.Count; drop++)
        {
            var m = new StreamMonitor();
            var reports = decoded.Where((_, i) => i != drop)
                .Select(b => m.Observe(b)).Where(l => l is not null).ToList();
            if (drop + 1 == decoded.Count)
            {
                // Dropping the last block cannot be seen from the others.
                Assert.Empty(reports);
            }
            else
            {
                Assert.Equal(
                    [new SeqGapLoss(decoded[drop].Seq, decoded[drop + 1].Seq, 1)], reports);
            }
        }
    }
}
