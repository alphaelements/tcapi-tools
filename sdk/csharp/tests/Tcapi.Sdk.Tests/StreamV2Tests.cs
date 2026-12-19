using Xunit;

namespace Tcapi.Sdk.Tests;

// The shift blocks of the event stream (`! TS` version 2, docs/30-usb-protocol.md
// section 14.12), the two block numberings, and the push events of the function
// instances and the buses as the transport delivers them (SPEC-P4-INSTO-006/007).

public class ShiftBlockTests
{
    // pfn-shift.txt shift_samples_ride_the_event_stream: 4 samples of 16 bits of the
    // instance `keyp`, a period of 150000 ticks.
    private const string GoldenLine = "IAAABGtleXAQAAQAAPCTCQCrzQHwkwmrzQHwkwmrzQHwkwmrzQ==";

    private static byte[] Header(int seq, string id, int bits, int count, byte lost = 0) =>
        [
            0x20,
            (byte)(seq & 0xFF),
            (byte)(seq >> 8),
            (byte)id.Length,
            .. System.Text.Encoding.ASCII.GetBytes(id),
            (byte)(bits & 0xFF),
            (byte)(bits >> 8),
            (byte)count,
            lost,
        ];

    [Fact]
    public void AGoldenBlockIsDecodedWithItsIdWidthPeriodsTimesAndValues()
    {
        var block = Assert.IsType<ShiftBlock>(StreamCodec.DecodeTsLine(GoldenLine));

        Assert.Equal((ushort)0, block.Seq);
        Assert.Equal("keyp", block.Function);
        Assert.Equal((ushort)16, block.Bits);
        Assert.Equal(0ul, block.Lost);
        Assert.Equal(TimeKind.Local, block.Kind);
        Assert.Equal([0ul, 1, 2, 3], block.Samples.Select(s => s.Period));
        Assert.Equal([150000ul, 300000, 450000, 600000], block.Samples.Select(s => s.Ticks));
        Assert.All(block.Samples, s => Assert.Equal<byte[]>([0xAB, 0xCD], s.Value));
    }

    [Fact]
    public void ABlockWithoutSamplesHasNoTimeBaseButKeepsTheLostPeriods()
    {
        var block = StreamCodec.DecodeShiftBlock([.. Header(7, "a", 8, 0, lost: 5)]);

        Assert.Equal(new ShiftBlock(7, "a", 8, 5, null, []), block);
    }

    [Fact]
    public void A512BitSampleIsReturnedWhole()
    {
        var value = Enumerable.Range(0, 64).Select(i => (byte)i).ToArray();
        // kind 1, time0 = 5, k0 = 9, then the 64 bytes.
        byte[] bytes = [.. Header(0, "wide", 512, 1), 1, 5, 9, .. value];

        var block = StreamCodec.DecodeShiftBlock(bytes);

        Assert.Equal((ushort)512, block.Bits);
        Assert.Equal(TimeKind.Global, block.Kind);
        Assert.Equal(new ShiftBlockSample(9, 5, value), Assert.Single(block.Samples));
    }

    [Fact]
    public void AnOddWidthTakesTheBytesItNeeds()
    {
        byte[] bytes = [.. Header(0, "odd", 12, 1), 0, 1, 1, 0x0A, 0xBC];
        Assert.Equal<byte[]>([0x0A, 0xBC], StreamCodec.DecodeShiftBlock(bytes).Samples[0].Value);
    }

    public static TheoryData<string, byte[]> DamagedBlocks() => new()
    {
        { "a length that does not match the declared samples", [.. Header(0, "a", 16, 2), 0, 1, 1, 1, 2] },
        { "trailing bytes", [.. Header(0, "a", 8, 1), 0, 1, 1, 9, 9] },
        { "more samples than a block carries", [.. Header(0, "a", 8, 33)] },
        { "zero bits", [.. Header(0, "a", 0, 0)] },
        { "513 bits", [.. Header(0, "a", 513, 0)] },
        { "an empty id", [0x20, 0, 0, 0, 8, 0, 0, 0] },
        { "an id of 13 characters", [.. Header(0, "abcdefghijklm", 8, 0)] },
        { "an id with a space", [.. Header(0, "a b", 8, 0)] },
        { "a time kind of 3", [.. Header(0, "a", 8, 1), 3, 1, 1, 9] },
        { "reserved flag bits", [0x21, 0, 0, 1, 0x61, 8, 0, 0, 0] },
        { "a block that ends in the head", [0x20, 0, 0] },
    };

    [Theory]
    [MemberData(nameof(DamagedBlocks))]
    public void ADamagedBlockIsRefusedAndNeverReturnedAsAValue(string why, byte[] bytes)
    {
        var error = TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => StreamCodec.DecodeShiftBlock(bytes));
        Assert.Contains("corrupt ! TS block", error.Message, StringComparison.Ordinal);
        Assert.False(string.IsNullOrEmpty(why));
    }

    [Fact]
    public void TheVersionNibbleDecidesTheKindOfBlock()
    {
        Assert.IsType<ShiftBlock>(StreamCodec.DecodeTsBlock(StreamCodec.Base64Decode(GoldenLine)));
        Assert.IsType<EventBlock>(StreamCodec.DecodeTsBlock([0x10, 0, 0, 0, 0, 0, 0, 0, 0]));
        Assert.Null(StreamCodec.DecodeTsBlock([0x30, 0, 0, 0, 0]));
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => StreamCodec.DecodeTsBlock([]));
    }

    [Fact]
    public void EveryShiftBlockOfTheGoldenFilesDecodes()
    {
        var count = 0;
        foreach (var file in new[] { "pfn-shift", "stream" })
        {
            foreach (var step in GoldenCorpus.Load(file).SelectMany(c => c.Steps)
                .Where(s => s.Kind == GoldenStepKind.Event && s.Text.StartsWith("TS ", StringComparison.Ordinal)))
            {
                if (Protocol.ParsePushEvent(step.Text) is ShiftBlock block)
                {
                    Assert.InRange(block.Samples.Count, 0, 32);
                    Assert.All(block.Samples, s => Assert.Equal((block.Bits + 7) / 8, s.Value.Length));
                    count++;
                }
            }
        }

        Assert.True(count >= 5, $"only {count} shift blocks found");
    }
}

public class BlockNumberingTests
{
    private static EventBlock Pins(ushort seq, bool end = false) =>
        new(seq, false, end, 0, TimeKind.Local, []);

    private static ShiftBlock Shift(ushort seq) => new(seq, "a", 8, 0, null, []);

    [Fact]
    public void TheTwoNumberingsAreFollowedApart()
    {
        var monitor = new StreamMonitor();

        Assert.Null(monitor.Observe(Pins(0)));
        Assert.Null(monitor.ObserveShift(Shift(0)));
        Assert.Null(monitor.Observe(Pins(1)));
        Assert.Equal(
            new SeqGapLoss(1, 3, 2, BlockStream.Shift), monitor.ObserveShift(Shift(3)));
        Assert.Equal(
            new SeqGapLoss(2, 5, 3, BlockStream.Inputs), monitor.Observe(Pins(5)));
    }

    [Fact]
    public void ARepeatedShiftBlockIsNotALossAndDoesNotMoveTheCount()
    {
        var monitor = new StreamMonitor();
        Assert.Null(monitor.ObserveShift(Shift(0)));
        Assert.Null(monitor.ObserveShift(Shift(1)));
        Assert.Null(monitor.ObserveShift(Shift(1)));
        Assert.Null(monitor.ObserveShift(Shift(0)));
        Assert.Null(monitor.ObserveShift(Shift(2)));
    }

    [Fact]
    public void TheShiftNumberWrapsAt65536()
    {
        var monitor = new StreamMonitor { ShiftExpected = 65535 };
        Assert.Null(monitor.ObserveShift(Shift(65535)));
        Assert.Null(monitor.ObserveShift(Shift(0)));
        Assert.Equal(
            new SeqGapLoss(1, 2, 1, BlockStream.Shift), monitor.ObserveShift(Shift(2)));
    }

    [Fact]
    public void TheEndBlockOfTheInputsRestartsBothNumberings()
    {
        var monitor = new StreamMonitor();
        monitor.Observe(Pins(0));
        monitor.ObserveShift(Shift(0));
        monitor.ObserveShift(Shift(1));

        Assert.Null(monitor.Observe(Pins(1, end: true)));

        Assert.Equal(0, monitor.Expected);
        Assert.Equal(0, monitor.ShiftExpected);
    }

    [Fact]
    public void ADamagedShiftBlockMovesOnlyTheShiftNumberingAndNamesIt()
    {
        var monitor = new StreamMonitor();
        monitor.Observe(Pins(0));
        // head 0x20 (version 2), seq 4, then cut.
        var loss = monitor.ObserveCorrupt("IAQAAA==", "x");

        Assert.Equal(new CorruptLoss("x", BlockStream.Shift), loss);
        Assert.Equal(5, monitor.ShiftExpected);
        Assert.Equal(1, monitor.Expected);
    }

    [Fact]
    public void ADamagedInputBlockNamesTheInputsAndAnUnreadableHeadNamesNothing()
    {
        var monitor = new StreamMonitor();
        Assert.Equal(new CorruptLoss("x", BlockStream.Inputs), monitor.ObserveCorrupt("EAcAAA==", "x"));
        Assert.Equal(8, monitor.Expected);

        // Not even three bytes: which numbering broke is unknown, both resync.
        Assert.Equal(new CorruptLoss("y", null), monitor.ObserveCorrupt("EAA=", "y"));
        Assert.Null(monitor.Expected);
        Assert.Null(monitor.ShiftExpected);
        Assert.Null(monitor.Observe(Pins(77)));
        Assert.Null(monitor.ObserveShift(Shift(9)));
    }

    [Fact]
    public void ABlockOfAnUnknownVersionWithAReadableHeadResyncsBoth()
    {
        var monitor = new StreamMonitor();
        var loss = monitor.ObserveCorrupt("MAcAAA==", "x");

        Assert.Equal(new CorruptLoss("x", null), loss);
        Assert.Null(monitor.Expected);
    }
}

public class PushEventDeliveryTests : IDisposable
{
    private readonly FakePort _port = new();
    private readonly Transport _transport;
    private readonly List<string> _errors = [];
    private readonly List<PushEvent> _events = [];

    public PushEventDeliveryTests()
    {
        _transport = new Transport(_port) { ErrorLog = m => { lock (_errors) { _errors.Add(m); } } };
        _transport.SetEventCallback(e => { lock (_events) { _events.Add(e); } });
    }

    public void Dispose() => _port.Closed = true;

    private List<PushEvent> Wait(int count)
    {
        var deadline = Environment.TickCount64 + 2000;
        while (Environment.TickCount64 < deadline)
        {
            lock (_events)
            {
                if (_events.Count >= count)
                {
                    break;
                }
            }

            Thread.Sleep(5);
        }

        Thread.Sleep(30);
        lock (_events)
        {
            return [.. _events];
        }
    }

    private static string Line(string file, string kind) =>
        "! " + GoldenCorpus.Load(file).SelectMany(c => c.Steps)
            .First(s => s.Kind == GoldenStepKind.Event
                && s.Text.StartsWith(kind + " ", StringComparison.Ordinal)).Text;

    [Theory]
    [InlineData("pfn-servo", "SERVO_DONE", typeof(ServoDoneEvent))]
    [InlineData("pfn-clk", "CLK_DONE", typeof(ClkDoneEvent))]
    [InlineData("pfn-shift", "SHIFT_CHANGE", typeof(ShiftChange))]
    [InlineData("pfn-shift", "TS", typeof(ShiftBlock))]
    [InlineData("seq", "SEQ_DONE", typeof(SeqDone))]
    [InlineData("burst", "BD", typeof(BurstBlock))]
    [InlineData("burst", "BURST_DONE", typeof(BurstDone))]
    [InlineData("uart", "UART_RX", typeof(UartRx))]
    [InlineData("uart", "UART_TX_DONE", typeof(UartTxDoneEvent))]
    [InlineData("events", "PATTERN_DONE", typeof(PatternDoneEvent))]
    [InlineData("events", "PATTERN_TIMEOUT", typeof(PatternTimeoutEvent))]
    [InlineData("events", "FAILSAFE", typeof(FailsafeEvent))]
    [InlineData("stream", "TS", typeof(EventBlock))]
    public void EachKindOfAGoldenEventReachesTheSubscriberAsItsOwnType(
        string file, string kind, Type expected)
    {
        _port.Feed(Line(file, kind));

        var events = Wait(1);

        Assert.IsType(expected, Assert.Single(events));
    }

    [Fact]
    public void AGapInTheShiftNumberIsDeliveredAheadOfTheBlockWithItsStream()
    {
        var first = Line("pfn-shift", "TS");
        // The same instance, but block 3 (the golden one is block 0).
        var skipped = "! TS " + Convert.ToBase64String(
            [0x20, 3, 0, 4, (byte)'k', (byte)'e', (byte)'y', (byte)'p', 16, 0, 0, 0]);
        _port.Feed(first, skipped);

        var events = Wait(3);

        Assert.IsType<ShiftBlock>(events[0]);
        Assert.Equal(new SeqGapLoss(1, 3, 2, BlockStream.Shift), events[1]);
        Assert.Equal((ushort)3, Assert.IsType<ShiftBlock>(events[2]).Seq);
    }

    [Fact]
    public void ADamagedShiftBlockIsACorruptLossOfTheShiftStreamAndNeverAValue()
    {
        // Declares 2 samples of 16 bits but carries bytes for one.
        _port.Feed("! TS " + Convert.ToBase64String(
            [0x20, 0, 0, 1, (byte)'a', 16, 0, 2, 0, 0, 1, 1, 0xAB, 0xCD]));

        var events = Wait(1);

        var loss = Assert.IsType<CorruptLoss>(Assert.Single(events));
        Assert.Equal(BlockStream.Shift, loss.Stream);
        Assert.Contains("corrupt ! TS block", loss.Reason, StringComparison.Ordinal);
    }

    [Fact]
    public void ALineThatIsNotEvenABlockHeaderIsACorruptLossWithoutAStream()
    {
        _port.Feed("! TS EAA=");

        var loss = Assert.IsType<CorruptLoss>(Assert.Single(Wait(1)));

        Assert.Null(loss.Stream);
    }

    [Theory]
    [InlineData("! FAILSAFE cause=none", "FAILSAFE")]
    [InlineData("! BD ####", "BD")]
    [InlineData("! BURST_DONE fn=s0 state=running dir=rx bytes=0 lost=0 blocks=0 stalls=0", "BURST_DONE")]
    [InlineData("! SEQ_DONE fn=i0", "SEQ_DONE")]
    [InlineData("! SHIFT_CHANGE fn=k value=0xZZ changed=0x01 t=1", "SHIFT_CHANGE")]
    [InlineData("! UART_RX fn=u0 len=2 data=41 lost=0 framing=0", "UART_RX")]
    public void AMalformedEventThatMustNotBeSilentIsACorruptLossNamingIt(string line, string name)
    {
        _port.Feed(line);

        var loss = Assert.IsType<CorruptLoss>(Assert.Single(Wait(1)));

        Assert.Null(loss.Stream);
        Assert.Contains($"malformed {name} event", loss.Reason, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("! CLK_DONE")]
    [InlineData("! SERVO_DONE fn=a fn=b")]
    [InlineData("! UART_TX_DONE x=1")]
    public void AMalformedEventOfTheOtherKindsIsLoggedAndDropped(string line)
    {
        _port.Feed(line, Line("events", "PATTERN_DONE"));

        var events = Wait(1);

        Assert.IsType<PatternDoneEvent>(Assert.Single(events));
        lock (_errors)
        {
            Assert.Contains("discarded event line", Assert.Single(_errors), StringComparison.Ordinal);
        }
    }

    [Fact]
    public void AnUnknownEventIsLoggedWithItsTextAndDropped()
    {
        _port.Feed("! FUTURE_EVENT data=1", Line("events", "PATTERN_DONE"));

        var events = Wait(1);

        Assert.IsType<PatternDoneEvent>(Assert.Single(events));
        lock (_errors)
        {
            var log = Assert.Single(_errors);
            Assert.Contains("FUTURE_EVENT data=1", log, StringComparison.Ordinal);
        }
    }
}
