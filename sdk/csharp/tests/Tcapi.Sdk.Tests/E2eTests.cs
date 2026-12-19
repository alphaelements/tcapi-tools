using Xunit;

namespace Tcapi.Sdk.Tests;

// Typed-API scenarios against fake firmware generated from the golden
// transcripts (GoldenFw): the device answers exactly what the transcript
// records, and every request the SDK sends must match the transcript's request.
// The full corpus is replayed in GoldenReplayTests; these are the readable
// scenarios.

public class E2eTests
{
    private static GoldenFw Fw(string file, string titlePart) =>
        new(GoldenCorpus.Case(file, titlePart));

    private static void AssertScriptFollowed(GoldenFw fw) => Assert.Empty(fw.Mismatches);

    /// <summary>Send the <c>map stage</c> / <c>map commit</c> requests the golden case
    /// has next, with the exact lines of the transcript (<c>PinMap.ToDraft</c>
    /// always states every pin, the firmware's own tests stage only the pins they
    /// care about). Returns the response of the commit.</summary>
    private static IReadOnlyList<string> GoldenMap(GoldenFw fw, Connection conn)
    {
        IReadOnlyList<string> response = [];
        while (fw.NextRequest is { } step
            && (step.Text.StartsWith("map stage", StringComparison.Ordinal)
                || step.Text == "map commit"))
        {
            response = conn.Raw(step.Text);
            if (step.Text == "map commit")
            {
                break;
            }
        }

        return response;
    }

    /// <summary>The pin map "B" the golden io transcripts use: GP0-GP3
    /// outputs (default level 0x5), GP4 and up inputs.</summary>
    private static readonly PinMap MapB = new(
        Flags: 0, Direction: 0x0F, PullUp: 0, PullDown: 0x0C7F_FFF0, OutDefault: 0x05,
        OutPolarity: 0, InPolarity: 0, Edge: 0x0C7F_FFF0);

    private sealed class Collector : IObserver<PushEvent>
    {
        private readonly List<PushEvent> _events = [];

        public List<PushEvent> Snapshot()
        {
            lock (_events)
            {
                return [.. _events];
            }
        }

        public void OnNext(PushEvent value)
        {
            lock (_events)
            {
                _events.Add(value);
            }
        }

        public void OnCompleted()
        {
        }

        public void OnError(Exception error)
        {
        }

        public void WaitForCount(int count)
        {
            var deadline = Environment.TickCount64 + 2000;
            while (Snapshot().Count < count && Environment.TickCount64 < deadline)
            {
                Thread.Sleep(5);
            }

            Assert.True(Snapshot().Count >= count, $"expected {count} events");
        }
    }

    // --- opening: DTR is asserted by the serial adapter, proto=2 is required ---

    [Fact]
    public void OpenRequiresProto2AndExposesTheFirmwareVersion()
    {
        var fw = Fw("version-info", "version");
        using var conn = fw.Connect();
        Assert.Equal(new VersionInfo(0, 1, 3, 2), conn.Firmware);
        Assert.Empty(fw.Port.Written.Skip(1)); // `version` is the only line sent on open
        Assert.Equal("version", fw.Port.Written[0]);
    }

    [Theory]
    [InlineData("OK fw=0.1.3 proto=3")]
    [InlineData("OK fw=0.1.3 proto=0")]
    [InlineData("OK v0.1.0 proto=7")] // legacy line shape on another protocol
    [Trait("Category", "Negative")]
    public void ForeignProtocolFailsTheOpenAndClosesThePort(string version)
    {
        var port = new FakePort { OnCommand = _ => { } };
        port.OnCommand = _ => port.Feed(version);
        var ex = TestHelpers.AssertSdkThrows(
            ErrorCode.UnsupportedFirmware, () => Connection.FromPort(port));
        Assert.Contains("unsupported protocol", ex.Message);
        Assert.True(port.Closed);
        Assert.Equal(["version"], port.Written);
    }

    [Fact]
    [Trait("Category", "Negative")]
    public void UnreadableVersionFailsTheOpenWithAParseError()
    {
        var port = new FakePort();
        port.OnCommand = _ => port.Feed("OK nonsense");
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Connection.FromPort(port));
        Assert.True(port.Closed);
    }

    // --- device information ---

    [Fact]
    public void CapsFollowTheDirectionMask()
    {
        var fw = Fw("version-info", "caps follows the direction mask");
        using var conn = fw.Connect();
        GoldenMap(fw, conn);
        var caps = conn.Caps();
        // The feature mask is the one of the transcript's firmware revision: pin
        // neither its value nor its history, only the defined bits (0..=8).
        Assert.Equal(25, caps.Dio);
        Assert.Equal(2, caps.Out);
        Assert.Equal(23, caps.In);
        Assert.Equal(150_000_000U, caps.TickHz);
        Assert.Equal(5_000_000U, caps.PatternTickHz);
        Assert.Equal((256, 16384U), (caps.PatternMax, caps.Ring));
        Assert.Equal((1000U, 1_500_000_000U), (caps.SyncPeriodMin, caps.SyncPeriodMax));
        Assert.Equal((16384U, 1_500_000_000U), (caps.Evbuf, caps.WarpMax));
        Assert.Equal(0u, caps.Features & ~FeatureBits.Mask);
        Assert.True(caps.HasSync && caps.HasReset && caps.Has(Feature.StartAt));
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void DeviceNumberCanBeAssignedAndCleared()
    {
        var fw = Fw("version-info", "devnum: assign, read back, clear");
        using var conn = fw.Connect();
        conn.SetDeviceNumber(7);
        var info = conn.Info();
        Assert.Equal((byte?)7, info.DeviceNumber);
        Assert.Equal("0000000000000000", info.Uid);
        Assert.Equal("0.1.3", info.Version);
        conn.SetDeviceNumber(255);
        Assert.Null(conn.Info().DeviceNumber);
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void PingEchoesTheValue()
    {
        var fw = Fw("version-info", "ping: u32 limits");
        using var conn = fw.Connect();
        Assert.Equal(uint.MaxValue, conn.Ping(uint.MaxValue));
        Assert.Equal(uint.MaxValue, conn.Ping(0xFFFFFFFF));
        AssertScriptFollowed(fw);
    }

    // --- digital I/O and the pin map ---

    [Fact]
    public void WriteChangesOnlyTheMaskedPins()
    {
        var fw = Fw("io", "write: only the masked pins change");
        using var conn = fw.Connect();
        GoldenMap(fw, conn);
        conn.Write(0x2, 0x3);
        Assert.Equal(new IoState(0, 0x06), conn.State());
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void WriteOnANonOutputIsRefusedByTheDevice()
    {
        var fw = Fw("io", "write: mask covers a pin that is not an output");
        using var conn = fw.Connect();
        GoldenMap(fw, conn);
        TestHelpers.AssertSdkThrows(ErrorCode.BadParam, () => conn.Write(0x10, 0x10));
        TestHelpers.AssertSdkThrows(ErrorCode.BadParam, () => conn.Write(0xF, 0x1F));
        Assert.Equal(new IoState(0, 0x05), conn.State()); // nothing changed
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void WriteOutsideTheDioPinsIsRefusedBeforeSending()
    {
        var fw = Fw("io", "write: mask with bits outside the DIO pins");
        using var conn = fw.Connect();
        var sent = fw.Port.Written.Count;
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => conn.Write(0xFFFFFFFF, 0xFFFFFFFF));
        Assert.Equal(sent, fw.Port.Written.Count);
    }

    [Fact]
    public void ReadFollowsTheDrivenInputsAndPolarity()
    {
        var fw = Fw("io", "read: ipol inverts the input pins");
        using var conn = fw.Connect();
        GoldenMap(fw, conn);
        Assert.Equal(0x1F0U, conn.Read());
        Assert.Equal(0x100U, conn.Read());
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void ReadWithoutInputPinsIsNoResource()
    {
        var fw = Fw("io", "read: no input pins configured");
        using var conn = fw.Connect();
        GoldenMap(fw, conn);
        TestHelpers.AssertSdkThrows(ErrorCode.NoResource, () => conn.Read());
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void MapGetReturnsThePinsAndTheFunctionInstanceCount()
    {
        var fw = Fw("map", "map stage+commit: full map, then get echoes it");
        using var conn = fw.Connect();
        GoldenMap(fw, conn);
        var view = conn.MapGet();
        Assert.Equal(PinMapTests.DocMap, view.Pins);
        Assert.Equal(0, view.FnCount);
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void AMapDraftStagesEveryPinAndCommitsAndAnInvalidMapIsNeverSent()
    {
        var port = new FakePort();
        port.OnCommand = line => port.Feed(
            line == "version"
                ? GoldenCorpus.FirstResponse("version").ToArray()
                : line == "map commit" ? ["OK count=0"] : ["OK"]);
        using var conn = Connection.FromPort(port);
        conn.MapStage(PinMapTests.DocMap.ToDraft());
        conn.MapCommit();
        var stage = PinMapTests.DocMap.ToStageCommands();
        Assert.Equal(["version", .. stage, "map commit"], port.Written);
        Assert.DoesNotContain(port.Written, l => l.StartsWith("map set", StringComparison.Ordinal));
        Assert.Equal($"map stage count={stage.Count - 1}", stage[0]);

        var sent = port.Written.Count;
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => (PinMapTests.DocMap with { Flags = 1 }).ToDraft());
        Assert.Equal(sent, port.Written.Count);
        Assert.Null(typeof(Connection).GetMethod("MapSet"));
    }

    [Fact]
    public void ACommitRejectedWithAPinListIsTypedKeepsItsLinesAndTheConnectionStaysUsable()
    {
        var port = new FakePort();
        port.OnCommand = line =>
        {
            if (line == "version")
            {
                port.Feed(GoldenCorpus.FirstResponse("version").ToArray());
            }
            else if (line == "map commit")
            {
                port.Feed("ERR BAD_MAP count=1", "  pin=7 owner=fn.pwm0");
            }
            else if (line.StartsWith("ping ", StringComparison.Ordinal))
            {
                port.Feed("OK pong=" + line["ping ".Length..]);
            }
            else
            {
                port.Feed("OK");
            }
        };
        using var conn = Connection.FromPort(port);
        var ex = Assert.IsType<BadMapException>(
            Assert.ThrowsAny<SdkException>(() =>
            {
                conn.MapStage(PinMap.Default.ToDraft());
                conn.MapCommit();
            }));
        Assert.Null(ex.Word);
        Assert.Equal("fn.pwm0", Assert.Single(ex.Details).Get("owner"));

        // The continuation line was consumed: the next command is answered in step.
        Assert.Equal(1U, conn.Ping(1));
    }

    [Fact]
    public void ADeviceThatRejectsTheDraftIsATypedErrorWithItsWord()
    {
        var fw = Fw("map", "map stage+commit rejected: the first item must be version=3");
        using var conn = fw.Connect();
        Assert.Equal(["ERR BAD_MAP version"], GoldenMap(fw, conn));
        AssertScriptFollowed(fw);
    }

    // --- pattern ---

    [Fact]
    public void PatternAddAccumulatesTheTotal()
    {
        var fw = Fw("pattern", "pattern add: totals accumulate over calls");
        using var conn = fw.Connect();
        GoldenMap(fw, conn);
        Assert.Equal(2, conn.PatternAdd([new(1, 5), new(0, 10)]));
        Assert.Equal(3, conn.PatternAdd([new(2, 1)]));
        Assert.Equal(6, conn.PatternAdd([new(3, 7), new(0, 7), new(1, 7)]));
        Assert.Equal(new PatternStatus(PatternState.Loaded, 0, 0, 6), conn.PatternStatus());
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void PatternLoadResetsThenAddsInLinesOfAtMost256Bytes()
    {
        // The golden transcript sends 256 one-tick steps as six lines of 40
        // steps and one of 16; PatternLoad must pack exactly the same way.
        var boundary = GoldenCorpus.Case("boundary", "256 pattern steps are accepted");
        var adds = boundary.Steps
            .Where(s => s.Kind == GoldenStepKind.Request
                && s.Text.StartsWith("pattern add", StringComparison.Ordinal))
            .Take(7)
            .ToList();
        Assert.Equal(7, adds.Count);
        var reset = new GoldenStep(
            GoldenStepKind.Request, "pattern reset", GoldenCorpus.FirstResponse("pattern reset"), 0);
        var fw = new GoldenFw(new GoldenCase("boundary", "load", 0, [reset, .. adds])) { Exact = true };
        using var conn = fw.Connect();

        var steps = Enumerable.Range(0, 256).Select(_ => new PatternStep(0, 1)).ToList();
        Assert.Equal(256, conn.PatternLoad(steps));
        AssertScriptFollowed(fw);
        Assert.True(fw.Finished);
        Assert.All(fw.Port.Written, l => Assert.True(l.Length <= 256));
    }

    [Fact]
    public void PatternAddRefusesWhatDoesNotFitOneLine()
    {
        var fw = Fw("version-info", "version");
        using var conn = fw.Connect();
        var steps = Enumerable.Range(0, 41).Select(_ => new PatternStep(0, 1)).ToList();
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => conn.PatternAdd(steps));
        Assert.Single(fw.Port.Written); // only the open handshake
    }

    [Fact]
    public void PatternStopWhenNotRunningIsNotRunning()
    {
        var fw = Fw("errors", "ERR NOT_RUNNING");
        using var conn = fw.Connect();
        TestHelpers.AssertSdkThrows(ErrorCode.NotRunning, () => conn.PatternStop());
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void LoopRepeatOfZeroIsRefusedBeforeSending()
    {
        var fw = Fw("version-info", "version");
        using var conn = fw.Connect();
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => conn.PatternRun(PatternMode.Loop, 0));
        Assert.Single(fw.Port.Written);
    }

    // --- timestamps ---

    [Fact]
    public void TsGetReturnsTicksAndTheTimeKindAndTheStatusKeepsThePeak()
    {
        var fw = Fw("timestamp", "ts rising: only logical rising edges are recorded");
        using var conn = fw.Connect();
        conn.TsArm(0x1, EdgeMode.Rising);
        var status = conn.TsStatus();
        Assert.Equal((2U, 2U), (status.Pending, status.Maxused));
        var result = conn.TsGet(10);
        Assert.False(result.Overflow);
        Assert.Equal(
            [
                new TimestampEvent(1, 150_000, TimeKind.Local),
                new TimestampEvent(1, 225_000, TimeKind.Local),
            ],
            result.Events);
        var after = conn.TsStatus();
        Assert.Equal((0U, 2U), (after.Pending, after.Maxused)); // the peak stays
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void TsGetReportsTheOverflowFlagOnceAndTheOldestEventsFirst()
    {
        var fw = Fw("timestamp", "ts ring overflow: newest events are dropped");
        using var conn = fw.Connect();
        conn.TsArm(0x1, EdgeMode.Both);
        Assert.Equal(new TsStatus(true, 16384, true, 16384), conn.TsStatus());
        var first = conn.TsGet(5);
        Assert.True(first.Overflow);
        Assert.Equal(
            new ulong[] { 1500, 3000, 4500, 6000, 7500 }, first.Events.Select(e => e.Ticks));
        // The overflow flag is reported once and then cleared.
        var status = conn.TsStatus();
        Assert.Equal((16379U, false), (status.Pending, status.Overflow));
        var second = conn.TsGet(2);
        Assert.False(second.Overflow);
        Assert.Equal(new ulong[] { 9000, 10500 }, second.Events.Select(e => e.Ticks));
        AssertScriptFollowed(fw);
    }

    [Theory]
    [InlineData("events carry global time, k=1, once the servo is locked", TimeKind.Global, 9_000_000UL)]
    [InlineData("events carry the local time, k=0, before the servo locks", TimeKind.Local, 150_000UL)]
    public void EventsCarryTheTimeKindOfTheServo(string title, TimeKind kind, ulong ticks)
    {
        var fw = Fw("sync", title);
        using var conn = fw.Connect();
        conn.SyncArm();
        conn.TsArm(0x1, EdgeMode.Rising);
        var ev = Assert.Single(conn.TsGet(10).Events);
        Assert.Equal((ticks, kind), (ev.Ticks, ev.Kind));
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void TsGetWithoutArmIsNotArmed()
    {
        var fw = Fw("timestamp", "ts get: not armed");
        using var conn = fw.Connect();
        TestHelpers.AssertSdkThrows(ErrorCode.NotArmed, () => conn.TsGet(1));
        conn.TsArm(0x1, EdgeMode.Both);
        conn.TsDisarm();
        TestHelpers.AssertSdkThrows(ErrorCode.NotArmed, () => conn.TsGet(1));
        AssertScriptFollowed(fw);
    }

    [Theory]
    [InlineData(0)]
    [InlineData(64)]
    [InlineData(85)]
    [InlineData(86)]
    public void TsGetOutsideOneTo63IsRefusedBeforeSending(ushort max)
    {
        var fw = Fw("timestamp", "ts get: max outside 1-63 is refused");
        using var conn = fw.Connect();
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => conn.TsGet(max));
        Assert.Single(fw.Port.Written);
    }

    [Fact]
    public void TsGet63IsSent()
    {
        var port = new FakePort();
        port.OnCommand = line => port.Feed(
            line == "version"
                ? GoldenCorpus.FirstResponse("version").ToArray()
                : ["OK count=0 overflow=0"]);
        using var conn = Connection.FromPort(port);
        Assert.Equal(new TimestampResult([], false), conn.TsGet(63) with { Events = [] });
        Assert.Equal(["version", "ts get 63"], port.Written);
    }

    [Theory]
    [InlineData((ushort)10, "OK count=11 overflow=0")]
    [InlineData((ushort)5, "OK count=500 overflow=0")]
    [InlineData((ushort)63, "OK count=64 overflow=0")]
    [InlineData((ushort)10, "OK count=+3 overflow=0")]
    [InlineData((ushort)10, "OK count=3x overflow=0")]
    [Trait("Category", "Negative")]
    public void ATsGetHeaderAboveTheRequestedMaximumOrNotDigitsOnlyIsAParseError(
        ushort max, string header)
    {
        var port = new FakePort();
        port.OnCommand = line => port.Feed(
            line == "version" ? GoldenCorpus.FirstResponse("version").ToArray() : [header]);
        using var conn = Connection.FromPort(port);
        conn.CommandTimeout = TimeSpan.FromMilliseconds(200);
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => conn.TsGet(max));
    }

    // --- sync ---

    [Fact]
    public void SyncMasterCycleAndStatus()
    {
        var fw = Fw(
            "sync", "sync master -> start -> the master hears its own pulses and locks on them");
        using var conn = fw.Connect();
        conn.SyncMaster(150_000);
        conn.SyncStart();
        var status = conn.SyncStatus();
        Assert.Equal((SyncServo.Acquiring, 150_000U, 0U), (status.State, status.PeriodTick, status.SeenTick));
        Assert.Equal(new SyncStart(SyncStartState.Idle), status.Start);
        Assert.Equal(150_000U, conn.SyncStatus().SeenTick);
        var locked = conn.SyncStatus();
        Assert.Equal(
            (SyncServo.Locked, (byte)1, 0, 0.0),
            (locked.State, locked.Generation, locked.ResidualTick, locked.FreqPpm));
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void SyncArmThenDisarmKeepsTheGeneration()
    {
        var fw = Fw("sync", "sync disarm leaves the acquiring state");
        using var conn = fw.Connect();
        conn.SyncArm();
        conn.SyncDisarm();
        var status = conn.SyncStatus();
        Assert.Equal((SyncServo.Unsynced, (byte)1), (status.State, status.Generation));
        conn.SyncMaster(150_000);
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void ASlaveRefusesEveryOtherTransitionWithSyncState()
    {
        var fw = Fw("sync", "sync arm: acquiring state, every other transition is refused");
        using var conn = fw.Connect();
        conn.SyncArm();
        TestHelpers.AssertSdkThrows(ErrorCode.SyncState, () => conn.SyncArm());
        TestHelpers.AssertSdkThrows(ErrorCode.SyncState, () => conn.SyncMaster(150_000));
        TestHelpers.AssertSdkThrows(ErrorCode.SyncState, () => conn.SyncStart());
        TestHelpers.AssertSdkThrows(ErrorCode.SyncState, () => conn.SyncStop());
        TestHelpers.AssertSdkThrows(ErrorCode.SyncState, () => conn.SyncStartAt(1));
        TestHelpers.AssertSdkThrows(ErrorCode.SyncState, () => conn.SyncSetPeriod(15_000));
        Assert.Equal(SyncServo.Acquiring, conn.SyncStatus().State);
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void SyncPeriodReadsAndSets()
    {
        var fw = Fw("sync", "sync period: reads the period, sets it while unsynced");
        using var conn = fw.Connect();
        Assert.Equal(150_000U, conn.SyncPeriod());
        Assert.Equal(15_000U, conn.SyncSetPeriod(15_000));
        Assert.Equal(15_000U, conn.SyncPeriod());
        foreach (var bad in new long[] { 999, 1_500_000_001, 0, 4_294_967_295 })
        {
            TestHelpers.AssertSdkThrows(ErrorCode.BadParam, () => conn.SyncSetPeriod(bad));
        }

        Assert.Equal(1000U, conn.SyncSetPeriod(1000));
        Assert.Equal(1_500_000_000U, conn.SyncSetPeriod(1_500_000_000));
        conn.SyncArm();
        TestHelpers.AssertSdkThrows(ErrorCode.BadParam, () => conn.SyncSetPeriod(999));
        TestHelpers.AssertSdkThrows(ErrorCode.SyncState, () => conn.SyncSetPeriod(15_000));
        Assert.Equal(1_500_000_000U, conn.SyncPeriod());
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void TheSyncCommandsSendTheDocumentedText()
    {
        var port = new FakePort();
        port.OnCommand = line => port.Feed(
            line == "version"
                ? GoldenCorpus.FirstResponse("version").ToArray()
                : line.StartsWith("sync period", StringComparison.Ordinal)
                    ? ["OK period_tick=15000"]
                    : ["OK"]);
        using var conn = Connection.FromPort(port);
        conn.SyncMaster();
        conn.SyncMaster(15_000);
        conn.SyncStartAt(900);
        conn.SyncStartAt(900, PatternMode.Loop, 3);
        conn.SyncStartAt(ulong.MaxValue, PatternMode.Once, 7); // the repeat is not sent
        conn.SyncPeriod();
        conn.SyncSetPeriod(15_000);
        Assert.Equal(
            [
                "version", "sync master", "sync master 15000", "sync start_at 900",
                "sync start_at 900 loop 3", "sync start_at 18446744073709551615", "sync period",
                "sync period 15000",
            ],
            port.Written);
    }

    [Fact]
    public void SyncStartAtInThePastIsTypedAndBadArgumentsAreRefusedLocally()
    {
        var fw = Fw("sync", "sync start_at: a time that has passed, or is closer than 1 ms");
        using var conn = fw.Connect();
        conn.SyncMaster(150_000);
        conn.SyncStart();
        foreach (var past in new ulong[] { 1, 7_500_000, 7_649_999 })
        {
            TestHelpers.AssertSdkThrows(ErrorCode.SyncStartPast, () => conn.SyncStartAt(past));
        }

        AssertScriptFollowed(fw);
        var sent = fw.Port.Written.Count;
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => conn.SyncStartAt(1, PatternMode.Loop, 0));
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => conn.SyncStartAt(1, PatternMode.Loop, 65536));
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => conn.SyncMaster(-1));
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => conn.SyncMaster(1L << 32));
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => conn.SyncSetPeriod(1L << 32));
        Assert.Equal(sent, fw.Port.Written.Count);
    }

    [Fact]
    public void ADroppedStartNamesItsReason()
    {
        var fw = Fw(
            "sync", "sync status: a start whose pattern could not start at the arming is dropped");
        using var conn = fw.Connect();
        var statuses = new List<SyncStatus>();
        while (fw.NextRequest is { } step)
        {
            if (step.Text == "sync status")
            {
                statuses.Add(conn.SyncStatus());
            }
            else
            {
                conn.Raw(step.Text);
            }
        }

        Assert.Equal(SyncStartState.Dropped, statuses[^1].Start.State);
        Assert.NotNull(statuses[^1].Start.Reason);
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void SyncCountIsGone() =>
        Assert.Null(typeof(Connection).GetMethod("SyncCount"));

    // --- reset ---

    [Fact]
    public void ResetAndBootselAcknowledge()
    {
        var reset = Fw("reset", "reset: acknowledges");
        using (var conn = reset.Connect())
        {
            conn.Reset();
            AssertScriptFollowed(reset);
        }

        var bootsel = Fw("reset", "bootsel: acknowledges");
        using (var conn = bootsel.Connect())
        {
            conn.Bootsel();
            AssertScriptFollowed(bootsel);
        }
    }

    // --- raw ---

    [Fact]
    public void RawReturnsEveryLineOfACountedResponse()
    {
        var fw = Fw("reset", "help: counted response");
        using var conn = fw.Connect();
        var lines = conn.Raw("help");
        Assert.StartsWith("OK count=", lines[0], StringComparison.Ordinal);
        Assert.Equal(1 + int.Parse(lines[0]["OK count=".Length..], System.Globalization.CultureInfo.InvariantCulture), lines.Count);
        Assert.StartsWith("  version", lines[1], StringComparison.Ordinal);
        AssertScriptFollowed(fw);
    }

    [Theory]
    [InlineData("subscribe on")]
    [InlineData("SUBSCRIBE off")]
    [InlineData("  Subscribe\ton")]
    [InlineData("subscribe")]
    public void RawRejectsSubscribeBecauseTheSdkOwnsIt(string command)
    {
        var fw = Fw("version-info", "version");
        using var conn = fw.Connect();
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => conn.Raw(command));
        Assert.Single(fw.Port.Written);
    }

    [Fact]
    public void RawRefusesAnOverlongLine()
    {
        var fw = Fw("version-info", "version");
        using var conn = fw.Connect();
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => conn.Raw("pattern add " + new string('x', 250)));
        Assert.Single(fw.Port.Written);
    }

    [Fact]
    public void RawFollowsTheSameResyncRulesAsOtherCommands()
    {
        var fw = Fw("errors", "an error leaves the device usable");
        using var conn = fw.Connect();
        Assert.Equal(["ERR UNKNOWN_CMD"], conn.Raw("nonsense"));
        Assert.Equal(["OK pong=1"], conn.Raw("ping 1"));
        AssertScriptFollowed(fw);
    }

    // --- events and the subscription refcount (R-H4) ---

    [Fact]
    public void FirstSubscriberTurnsTheDeviceSubscriptionOnAndTheLastTurnsItOff()
    {
        var fw = Fw("timestamp", "subscribe on and off");
        using var conn = fw.Connect();
        var a = new Collector();
        var b = new Collector();

        var subA = conn.Events.Subscribe(a);
        Assert.Equal(["version", "subscribe on"], fw.Port.Written);
        var subB = conn.Events.Subscribe(b);
        Assert.Equal(2, fw.Port.Written.Count); // the second subscriber shares the subscription

        subA.Dispose();
        Assert.Equal(2, fw.Port.Written.Count); // one subscriber is left
        subB.Dispose();
        Assert.Equal(["version", "subscribe on", "subscribe off"], fw.Port.Written);
        subB.Dispose(); // disposing twice does nothing
        Assert.Equal(3, fw.Port.Written.Count);
        AssertScriptFollowed(fw);
        Assert.True(fw.Finished);
    }

    [Fact]
    public void SubscribingAgainAfterTheLastLeftTurnsTheDeviceSubscriptionOnAgain()
    {
        var port = new FakePort();
        port.OnCommand = line =>
        {
            if (line == "version")
            {
                port.Feed(GoldenCorpus.FirstResponse("version").ToArray());
            }
            else
            {
                port.Feed(GoldenCorpus.FirstResponse(line).ToArray());
            }
        };
        using var conn = Connection.FromPort(port);
        for (var i = 0; i < 3; i++)
        {
            conn.Events.Subscribe(new Collector()).Dispose();
        }

        Assert.Equal(
            ["version", "subscribe on", "subscribe off", "subscribe on", "subscribe off",
                "subscribe on", "subscribe off"],
            port.Written);
    }

    [Fact]
    public void EventsReachEverySubscriberOnce()
    {
        var fw = Fw("events", "PATTERN_DONE: with subscribe on it is still a single event");
        using var conn = fw.Connect();
        var a = new Collector();
        var b = new Collector();
        GoldenMap(fw, conn);
        // Not disposed: the transcript ends without `subscribe off`.
        conn.Events.Subscribe(a);
        conn.Events.Subscribe(b);
        conn.PatternAdd([new(1, 5), new(0, 10)]);
        conn.PatternRun(PatternMode.Once, 1);
        fw.PumpEvents();
        a.WaitForCount(1);
        b.WaitForCount(1);
        Assert.Equal([new PatternDoneEvent(1)], a.Snapshot());
        Assert.Equal([new PatternDoneEvent(1)], b.Snapshot());
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void TheStreamDeliversDecodedBlocksAndTheEndBlockEndsIt()
    {
        var fw = Fw("stream", "stream_a_new_subscription_starts_at_seq_0");
        using var conn = fw.Connect();
        var events = new Collector();
        var first = conn.Events.Subscribe(events);
        fw.PumpEvents(); // the transcript has a block after `subscribe on`
        events.WaitForCount(1);
        var block = Assert.IsType<EventBlock>(events.Snapshot()[0]);
        Assert.Equal((0, false, TimeKind.Local), ((int)block.Seq, block.End, block.Kind));
        first.Dispose(); // `subscribe off`: the END block comes ahead of the OK, after the observer left

        // A new subscription numbers its blocks from 0 again: no loss.
        var again = new Collector();
        conn.Events.Subscribe(again);
        fw.PumpEvents();
        again.WaitForCount(1);
        Assert.Equal(0, Assert.IsType<EventBlock>(again.Snapshot()[0]).Seq);
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void AGapIsALossAheadOfTheBlockAndAnUnconfirmedSubscribeOnLeavesTheNumberingOpen()
    {
        var port = new FakePort();
        var answerOn = false;
        port.OnCommand = line =>
        {
            if (line == "version")
            {
                port.Feed(GoldenCorpus.FirstResponse("version").ToArray());
            }
            else if (line == "subscribe on" && answerOn)
            {
                port.Feed("OK");
            }
            else if (line.StartsWith("ping ", StringComparison.Ordinal))
            {
                port.Feed("OK pong=" + line["ping ".Length..]);
            }

            // The first `subscribe on` is not answered.
        };
        using var conn = Connection.FromPort(port);
        conn.CommandTimeout = TimeSpan.FromMilliseconds(100);
        TestHelpers.AssertSdkThrows(
            ErrorCode.Timeout, () => conn.Events.Subscribe(new Collector()));

        answerOn = true;
        var events = new Collector();
        conn.Events.Subscribe(events);
        port.Feed(TransportTests.EmptyBlockLine(40), TransportTests.EmptyBlockLine(43));
        events.WaitForCount(3);
        var seen = events.Snapshot();
        Assert.IsType<EventBlock>(seen[0]); // seq 40 taken as it came: no loss for a device that kept its numbering
        Assert.Equal(new SeqGapLoss(41, 43, 2), seen[1]);
        Assert.IsType<EventBlock>(seen[2]);
    }

    [Fact]
    public void ACommandIsAnsweredWhileTheStreamDelivers()
    {
        var port = new FakePort();
        port.OnCommand = line =>
        {
            if (line == "version")
            {
                port.Feed(GoldenCorpus.FirstResponse("version").ToArray());
            }
            else if (line == "ts status")
            {
                // A block arrives between the request and its response.
                port.Feed(TransportTests.StreamBlockLine(), "OK armed=0 pending=0 overflow=0 maxused=0");
            }
            else
            {
                port.Feed("OK");
            }
        };
        using var conn = Connection.FromPort(port);
        var events = new Collector();
        conn.Events.Subscribe(events);
        Assert.Equal(new TsStatus(false, 0, false, 0), conn.TsStatus());
        events.WaitForCount(1);
        Assert.IsType<EventBlock>(events.Snapshot()[0]);
    }

    [Fact]
    public void RefusedSubscribeThrowsTheDeviceErrorAndAttachesNothing()
    {
        var fw = Fw("timestamp", "subscribe on: no input pins configured");
        using var conn = fw.Connect();
        GoldenMap(fw, conn);
        var events = new Collector();
        TestHelpers.AssertSdkThrows(ErrorCode.NoResource, () => conn.Events.Subscribe(events));
        AssertScriptFollowed(fw);
    }

    [Fact]
    public void EventsCompleteWhenTheConnectionCloses()
    {
        var fw = Fw("timestamp", "subscribe on and off");
        var conn = fw.Connect();
        var completed = new ManualResetEventSlim();
        conn.Events.Subscribe(new CompletionObserver(completed));
        conn.Close();
        Assert.True(completed.IsSet);
        // Subscribing after close completes immediately.
        var late = new ManualResetEventSlim();
        conn.Events.Subscribe(new CompletionObserver(late));
        Assert.True(late.IsSet);
    }

    private sealed class CompletionObserver(ManualResetEventSlim done) : IObserver<PushEvent>
    {
        public void OnNext(PushEvent value)
        {
        }

        public void OnCompleted() => done.Set();

        public void OnError(Exception error)
        {
        }
    }

    // --- parse failures resynchronise ---

    [Fact]
    [Trait("Category", "Negative")]
    public void ACorruptResponseIsAParseErrorAndTheNextCommandResynchronises()
    {
        var fw = Fw("version-info", "version");
        using var conn = fw.Connect();
        fw.Port.OnCommand = line =>
        {
            if (line.StartsWith("ping ", StringComparison.Ordinal))
            {
                fw.Port.Feed("OK pong=" + line["ping ".Length..]);
            }
            else if (line == "caps")
            {
                fw.Port.Feed("OK dio=25 out=oops tick_hz=150000000");
            }
            else
            {
                fw.Port.Feed(GoldenCorpus.FirstResponse(line).ToArray());
            }
        };
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => conn.Caps());
        Assert.Equal(new VersionInfo(0, 1, 3, 2), conn.Version());
        Assert.StartsWith("ping ", fw.Port.Written[^2], StringComparison.Ordinal);
    }

    // HOST-013: an old wire device still says proto=2, so it opens; the first
    // command that shows the difference fails with the dedicated error.
    [Fact]
    [Trait("Category", "Negative")]
    public void AnOldWireDeviceOpensAndCapsAndMapGetFailWithTheOldWireError()
    {
        var port = new FakePort();
        port.OnCommand = line => port.Feed(line switch
        {
            "version" => "OK fw=0.1.3 proto=2",
            "caps" => "OK dio=25 out=2 in=23 ts_res_ns=40 tick_ns=200 pattern=256 ring=256 feat=0x00000003",
            "map get" => "OK v=2 flags=0x00 dir=0x0000000f pu=0x000000f0 pd=0x0c7fff00 def=0x00000005 opol=0x00000008 ipol=0x00000100 edge=0x0c7ffff0",
            _ => "ERR UNKNOWN_CMD",
        });
        using var conn = Connection.FromPort(port);
        var caps = TestHelpers.AssertSdkThrows(ErrorCode.OldWire, () => conn.Caps());
        Assert.Contains("old wire firmware", caps.Message);
        Assert.Contains("tick_hz", caps.Message);
        var map = TestHelpers.AssertSdkThrows(ErrorCode.OldWire, () => conn.MapGet());
        Assert.Contains("v=2", map.Message);
    }

    [Fact]
    [Trait("Category", "Negative")]
    public void ABareOkCommandThatAnswersWithDataIsAParseError()
    {
        var fw = Fw("version-info", "version");
        using var conn = fw.Connect();
        fw.Port.OnCommand = line =>
        {
            fw.Port.Feed(line.StartsWith("ping ", StringComparison.Ordinal)
                ? "OK pong=" + line["ping ".Length..]
                : "OK extra=1");
        };
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => conn.MapSave());
    }
}
