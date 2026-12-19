using Xunit;

namespace Tcapi.Sdk.Tests;

// Unit tests of the bus builders and parsers (Bus.cs), the bulk-transfer receiver, the
// typed errors the buses add, and the Connection methods that send them
// (ConnectionBus.cs). Response lines come from the golden transcripts where one has
// them; a line written by hand is a parser input, not fake-device output. The golden
// replay of every exchange is in GoldenApiTests.

public class TransferTests
{
    [Fact]
    public void ResultsHaveTheI2cAndTheSpiForm()
    {
        var i2c = BusProtocol.ParseXferResult("wrote=1 len=3 data=aabbcc");
        Assert.Equal((1u, 3u, false), (i2c.Wrote, i2c.Len, i2c.Unstuck));
        Assert.Equal<byte[]>([0xAA, 0xBB, 0xCC], i2c.Data);
        var spi = BusProtocol.ParseXferResult("len=1 data=a5");
        Assert.Null(spi.Wrote);
        Assert.Equal<byte[]>([0xA5], spi.Data);
        Assert.Empty(BusProtocol.ParseXferResult("len=0").Data);
        Assert.True(BusProtocol.ParseXferResult("wrote=1 len=0 unstuck=1").Unstuck);
    }

    [Theory]
    [InlineData("len=2 data=aa")]
    [InlineData("len=1 data=aabb")]
    [InlineData("len=1 data=zz")]
    [InlineData("len=1 data=a")]
    [InlineData("wrote=1")]
    [InlineData("len=0 unstuck=2")]
    [InlineData("len=1 data=a5 extra=1")]
    public void AMalformedResultIsAParseError(string data) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => BusProtocol.ParseXferResult(data));

    [Fact]
    public void TargetsAndPayloadsAreWrittenAsTheDeviceReadsThem()
    {
        Assert.Equal(
            "bus xfer s0 cs=1 tx=a5 rx=4",
            BusProtocol.BusXferCommand("s0", new BusTarget.Cs(1), [0xA5], 4, false));
        Assert.Equal(
            "bus xfer i0 addr=0x50 tx=00ff rx=2 unstick=1",
            BusProtocol.BusXferCommand("i0", new BusTarget.Addr(0x50), [0x00, 0xFF], 2, true));
        Assert.Equal("bus xfer s0", BusProtocol.BusXferCommand("s0", BusTarget.None, [], null, false));
        Assert.Equal("spi xfer s0 tx=01", BusProtocol.SpiXferCommand("s0", null, [1], null));
        Assert.Equal("i2c read i0 addr=0x08 rx=3", BusProtocol.I2cCommand("read", "i0", 8, [], 3, false));
    }

    [Fact]
    public void SpiCfgWritesOnlyTheKeysThatAreSet()
    {
        Assert.Equal(
            "spi cfg s0 mode=3 hz=1000000 bits=16 order=lsb cs_pol=high cs_setup_ns=80 cs_hold_ns=40 sample=0",
            BusProtocol.SpiCfgCommand(
                "s0",
                new SpiCfg
                {
                    Mode = 3,
                    Hz = 1000000,
                    Bits = 16,
                    Order = SpiBitOrder.Lsb,
                    CsPol = CsPolarity.High,
                    CsSetupNs = 80,
                    CsHoldNs = 40,
                    Sample = 0,
                }));
        Assert.Equal("spi cfg s0", BusProtocol.SpiCfgCommand("s0", new SpiCfg()));
    }

    [Fact]
    public void TheCapsAnswersReadEveryKey()
    {
        var spi = BusProtocol.ParseSpiCaps(GoldenText.Response("spi", "spi caps")[0]["OK ".Length..]);
        Assert.True(spi.FreqHzMax > spi.FreqHzMin);
        var i2c = BusProtocol.ParseI2cCaps(GoldenText.Response("i2c", "i2c caps")[0]["OK ".Length..]);
        Assert.True(i2c.AddrMax > i2c.AddrMin);
        var uart = BusProtocol.ParseUartCaps(GoldenText.Response("uart", "uart caps")[0]["OK ".Length..]);
        Assert.Equal("8n1", uart.Format);
        var seq = BusProtocol.ParseSeqCaps(GoldenText.Response("seq", "bus seq caps")[0]["OK ".Length..]);
        Assert.True(seq.OpsMax > 0);
        var burst = BusProtocol.ParseBurstCaps(GoldenText.Response("burst", "bus burst caps")[0]["OK ".Length..]);
        Assert.True(burst.Buf > 0);
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => BusProtocol.ParseSpiCaps("freq_hz_min=1"));
    }

    [Fact]
    public void I2cScanListsTheAddressesAndChecksTheCount()
    {
        Assert.Equal<byte[]>([0x48, 0x50], BusProtocol.ParseI2cScan("count=2 addrs=48,50").Addrs);
        Assert.Empty(BusProtocol.ParseI2cScan("count=0").Addrs);
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => BusProtocol.ParseI2cScan("count=2 addrs=48"));
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => BusProtocol.ParseI2cScan("count=1 addrs=4"));
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => BusProtocol.ParseI2cScan("count=1 addrs=zz"));
    }

    [Fact]
    public void I2cScanReadsItsCountAsANumberAndNotAsLines()
    {
        var device = new ScriptedDevice(line =>
            line == "i2c scan i0" ? ["OK count=2 addrs=48,50"] : null);
        using var conn = device.Connect();

        Assert.Equal<byte[]>([0x48, 0x50], conn.I2cScan("i0").Addrs);
        Assert.Single(device.Commands());
    }

    [Fact]
    public void I2cCfgAndUartCfgReadTheirAnswers()
    {
        var i2c = BusProtocol.ParseI2cConfig(
            "hz=400000 scl_low_ns=1300 scl_high_ns=600 setup_ns=100 hold_ns=50 pullup=on stretch_ms=10");
        Assert.True(i2c.Pullup);
        Assert.Equal(400000u, i2c.Hz);
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse,
            () => BusProtocol.ParseI2cConfig(
                "hz=1 scl_low_ns=1 scl_high_ns=1 setup_ns=1 hold_ns=1 pullup=maybe stretch_ms=1"));
        var uart = BusProtocol.ParseUartConfig("baud=115199 error_ppm=-8 format=8n1 tx=1 rx=0");
        Assert.Equal(-8, uart.ErrorPpm);
        Assert.True(uart.Tx);
        Assert.False(uart.Rx);
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => BusProtocol.ParseUartConfig("baud=1 error_ppm=1.5 format=8n1 tx=1 rx=1"));
        Assert.Equal(7u, BusProtocol.ParseUartQueued("queued=7"));
    }

    [Fact]
    public void AUartFormatMustBeOneWord()
    {
        Assert.Equal(
            "uart cfg u0 baud=9600 format=8n1",
            BusProtocol.UartCfgCommand("u0", new UartCfg { Baud = 9600, Format = "8n1" }));
        foreach (var bad in new[] { "", "8 n1", "8=n1" })
        {
            TestHelpers.AssertSdkThrows(
                ErrorCode.InvalidArgument,
                () => BusProtocol.UartCfgCommand("u0", new UartCfg { Format = bad }));
        }
    }

    [Fact]
    public void UartRxEnablesAndDisablesAndChecksTheAnswer()
    {
        var device = new ScriptedDevice(line => line switch
        {
            "uart rx u0 on" => ["OK rx=on"],
            "uart rx u0 off" => ["OK rx=on"],
            _ => null,
        });
        using var conn = device.Connect();

        conn.UartRx("u0", true);
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => conn.UartRx("u0", false));
    }
}

public class SequenceTests
{
    [Fact]
    public void OperationsAreWrittenInTheOrderOfTheWire()
    {
        SeqOp[] ops =
        [
            new SeqOp.Xfer(new BusTarget.Addr(0x50), [0x01, 0x02], 4, Keep: true, Unstick: true),
            new SeqOp.Wait(new SeqDelay.Us(10)),
            new SeqOp.Wait(new SeqDelay.Ms(2)),
            new SeqOp.Set(7, true),
            new SeqOp.WaitPin(8, false, 100),
            new SeqOp.Repeat(3),
            new SeqOp.Xfer(BusTarget.None, []),
            new SeqOp.End(),
            new SeqOp.Loop(10, 50, new SeqUntil.Data(0, 0xFF, 0x5A)),
            new SeqOp.Xfer(new BusTarget.Cs(1), [], 1),
            new SeqOp.End(),
            new SeqOp.Loop(5, 20, new SeqUntil.Ack()),
            new SeqOp.End(),
        ];
        Assert.Equal(
            "bus seq run i0 xfer addr=0x50 tx=0102 rx=4 keep=1 unstick=1 wait us=10 wait ms=2 "
                + "set pin=7 level=1 waitpin pin=8 level=0 timeout_ms=100 repeat n=3 xfer end "
                + "loop max=10 timeout_ms=50 until=data0:0xff:0x5a xfer cs=1 rx=1 end "
                + "loop max=5 timeout_ms=20 until=ack end",
            BusProtocol.SeqCommand("run", "i0", ops));
        Assert.Equal("bus seq run i0", BusProtocol.SeqCommand("run", "i0", []));
    }

    [Fact]
    public void RunNeedsAnOperationAndTheStagedFormNeedsNone()
    {
        var device = new ScriptedDevice(line => line == "bus seq run i0" ? ["OK ops=3 est_us=40 data=6"] : null);
        using var conn = device.Connect();

        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => conn.BusSeqRun("i0", []));
        Assert.Empty(device.Commands());
        Assert.Equal(new SeqStarted(3, 40, 6), conn.BusSeqRunStaged("i0"));
        Assert.Equal(["bus seq run i0"], device.Commands());
    }

    [Fact]
    public void AStatusIsEitherTheOperationsCollectedOrTheOutcome()
    {
        Assert.Equal(
            new SeqStatus.Building(5), BusProtocol.ParseSeqStatus("state=building ops=5"));
        var running = Assert.IsType<SeqStatus.Finished>(BusProtocol.ParseSeqStatus(
            "state=running step=1 ops=3 bytes=0 t0=100 k=0 offset=0 len=0")).Result;
        Assert.Equal((JobState.Running, 1u, null), (running.State, running.Step, running.T1));
        var failed = Assert.IsType<SeqStatus.Finished>(BusProtocol.ParseSeqStatus(
            "state=error step=2 ops=3 bytes=1 err=NAK at=data1 t0=100 t1=200 k=1 offset=0 len=1 data=ab")).Result;
        Assert.Equal(JobState.Error, failed.State);
        Assert.Equal(new BusFault.Nak(new NakAt(NakKind.Data, 1)), failed.Fault);
        Assert.Equal((200ul, TimeKind.Global), (failed.T1!.Value, failed.Kind));
        Assert.Equal<byte[]>([0xAB], failed.Data);
        var aborted = Assert.IsType<SeqStatus.Finished>(BusProtocol.ParseSeqStatus(
            "state=aborted step=0 ops=1 bytes=0 cause=safe t0=1 t1=2 k=0 offset=0 len=0")).Result;
        Assert.Equal(AbortCause.Safe, aborted.Cause);
    }

    [Theory]
    [InlineData("state=error step=2 ops=3 bytes=1 err=NAK t0=1 k=0 offset=0 len=0")]
    [InlineData("state=error step=2 ops=3 bytes=1 err=BUS_STUCK lines=up t0=1 k=0 offset=0 len=0")]
    [InlineData("state=done step=2 ops=3 bytes=1 t0=1 k=3 offset=0 len=0")]
    [InlineData("state=done step=2 ops=3 bytes=1 t0=1 k=0 offset=0 len=2 data=aa")]
    [InlineData("state=exploded step=2 ops=3 bytes=1 t0=1 k=0 offset=0 len=0")]
    [InlineData("state=aborted step=0 ops=1 bytes=0 cause=nobody t0=1 k=0 offset=0 len=0")]
    public void AMalformedStatusIsAParseError(string data) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => BusProtocol.ParseSeqStatus(data));

    [Fact]
    public void AnErrorNameThisSdkDoesNotKnowIsKept()
    {
        var result = Assert.IsType<SeqStatus.Finished>(BusProtocol.ParseSeqStatus(
            "state=error step=0 ops=1 bytes=0 err=OVERRUN t0=1 t1=2 k=0 offset=0 len=0")).Result;
        Assert.Equal(new BusFault.Other("OVERRUN"), result.Fault);
        var stuck = BusProtocol.ParseBurstStat(
            "state=error dir=rx len=4 bytes=0 lost=0 blocks=0 stalls=0 buffered=0 err=BUS_STUCK lines=sda_scl");
        Assert.Equal(new BusFault.BusStuck(StuckLines.SdaScl), stuck.Fault);
        Assert.IsType<BusFault.Timeout>(BusProtocol.ParseBurstStat(
            "state=error dir=tx len=4 bytes=0 lost=0 blocks=0 stalls=0 buffered=0 err=TIMEOUT").Fault);
        Assert.IsType<BusFault.ArbLost>(BusProtocol.ParseBurstStat(
            "state=error dir=tx len=4 bytes=0 lost=0 blocks=0 stalls=0 buffered=0 err=ARB_LOST").Fault);
    }

    [Fact]
    public void SeqDoneNamesTheInstanceAndHowItEnded()
    {
        Assert.Equal(new SeqDone("i0", JobState.Done), BusProtocol.ParseSeqDone("fn=i0 state=done"));
        Assert.Equal(new SeqDone("i0", JobState.Aborted), BusProtocol.ParseSeqDone("fn=i0 state=aborted"));
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => BusProtocol.ParseSeqDone("fn=i0 state=running"));
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => BusProtocol.ParseSeqDone("fn=i0"));
    }

    [Fact]
    public void ResultAndAbortAreWrittenWithTheirOptionalKeys()
    {
        var device = new ScriptedDevice(line => line switch
        {
            "bus seq result i0 offset=16 len=8" =>
                ["OK state=done step=3 ops=3 bytes=24 t0=1 t1=2 k=0 offset=16 len=0"],
            "bus seq abort i0" => ["OK step=2"],
            _ => null,
        });
        using var conn = device.Connect();

        var status = Assert.IsType<SeqStatus.Finished>(conn.BusSeqResult("i0", 16, 8));
        Assert.Equal(24u, status.Result.Bytes);
        Assert.Equal(2u, conn.BusSeqAbort("i0"));
    }
}

public class BurstTests
{
    private static BurstBlock Block(ushort seq, uint offset, int length, bool end = false) =>
        new(seq, offset, false, end, new byte[length]);

    [Fact]
    public void ABlockOfTheGoldenFileDecodesAndKeepsItsHeader()
    {
        var line = GoldenCorpus.Load("burst")
            .SelectMany(c => c.Steps)
            .First(s => s.Kind == GoldenStepKind.Event && s.Text.StartsWith("BD ", StringComparison.Ordinal))
            .Text;
        var block = Assert.IsType<BurstBlock>(Protocol.ParsePushEvent(line));
        Assert.Equal((ushort)0, block.Seq);
        Assert.Equal(0u, block.Offset);
        Assert.NotEmpty(block.Data);
    }

    [Fact]
    public void ABlockIsCheckedStrictly()
    {
        var good = new byte[] { 0x12, 1, 0, 8, 0, 0, 0, 0xAA };
        var block = BusProtocol.DecodeBurstBlock(good);
        Assert.Equal((ushort)1, block.Seq);
        Assert.Equal(8u, block.Offset);
        Assert.True(block.End);
        Assert.False(block.Stall);
        Assert.Equal<byte[]>([0xAA], block.Data);
        Assert.True(BusProtocol.DecodeBurstBlock([0x11, 0, 0, 0, 0, 0, 0, 1]).Stall);
        foreach (var bad in new byte[][]
        {
            [],
            [0x20, 0, 0, 0, 0, 0, 0, 1],
            [0x14, 0, 0, 0, 0, 0, 0, 1],
            [0x10, 0, 0, 0, 0, 0],
            [0x10, 0, 0, 0, 0, 0, 0],
            [.. new byte[] { 0x10, 0, 0, 0, 0, 0, 0 }, .. new byte[378]],
        })
        {
            TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => BusProtocol.DecodeBurstBlock(bad));
        }

        Assert.Equal(377, BusProtocol.DecodeBurstBlock([.. new byte[] { 0x10, 0, 0, 0, 0, 0, 0 }, .. new byte[377]]).Data.Length);
    }

    [Fact]
    public void TheReceiverTakesBlocksInOrderAndJudgesTheWholeBurst()
    {
        var receiver = new BurstReceiver();
        Assert.True(receiver.TryAccept(Block(0, 0, 4), out var first, out var loss));
        Assert.Equal(4, first.Length);
        Assert.Null(loss);
        Assert.True(receiver.TryAccept(Block(1, 4, 2, end: true), out _, out _));
        Assert.Equal(6u, receiver.Bytes);

        Assert.True(receiver.TryFinish(
            new BurstDone("s0", JobState.Done, BurstDir.Rx, 6, 0, 2, 0), out var bytes, out loss));
        Assert.Equal(6u, bytes);
        Assert.Null(loss);
    }

    [Fact]
    public void ASkippedBlockNumberIsASeqGapAndEverythingAfterItIsRefused()
    {
        var receiver = new BurstReceiver();
        Assert.True(receiver.TryAccept(Block(0, 0, 4), out _, out _));

        Assert.False(receiver.TryAccept(Block(2, 4, 4), out var data, out var loss));
        Assert.Equal(new BurstLoss.SeqGap(1, 2), loss);
        Assert.Equal("seq_gap", loss!.Name);
        Assert.Empty(data);

        // The loss stays: the right next block is no data any more.
        Assert.False(receiver.TryAccept(Block(1, 4, 4), out _, out var again));
        Assert.Equal(new BurstLoss.SeqGap(1, 2), again);
        Assert.False(receiver.TryFinish(
            new BurstDone("s0", JobState.Done, BurstDir.Rx, 4, 0, 1, 0), out _, out var final));
        Assert.Equal(new BurstLoss.SeqGap(1, 2), final);
    }

    [Fact]
    public void AnOffsetThatDoesNotContinueIsAnOffsetGap()
    {
        var receiver = new BurstReceiver();
        Assert.True(receiver.TryAccept(Block(0, 0, 4), out _, out _));
        Assert.False(receiver.TryAccept(Block(1, 8, 4), out _, out var loss));
        Assert.Equal(new BurstLoss.OffsetGap(4, 8), loss);
        Assert.Equal("offset_gap", loss!.Name);
    }

    [Fact]
    public void ABlockAfterTheLastOneIsAfterEnd()
    {
        var receiver = new BurstReceiver();
        Assert.True(receiver.TryAccept(Block(0, 0, 4, end: true), out _, out _));
        Assert.False(receiver.TryAccept(Block(1, 4, 4), out _, out var loss));
        Assert.Equal(new BurstLoss.AfterEnd(), loss);
        Assert.Equal("after_end", loss!.Name);
    }

    [Fact]
    public void ABlockThatDidNotDecodeIsMalformedAndTheFirstLossStays()
    {
        var receiver = new BurstReceiver();
        Assert.Equal(new BurstLoss.Malformed(), receiver.Malformed());
        Assert.False(receiver.TryAccept(Block(0, 0, 4), out _, out var loss));
        Assert.Equal(new BurstLoss.Malformed(), loss);

        var other = new BurstReceiver();
        Assert.False(other.TryAccept(Block(5, 0, 4), out _, out _));
        Assert.Equal(new BurstLoss.SeqGap(0, 5), other.Malformed());
        Assert.Equal("malformed", new BurstLoss.Malformed().Name);
    }

    [Fact]
    public void FinishNamesWhatIsMissingAtTheEnd()
    {
        BurstDone Done(JobState state, uint bytes, uint lost, uint blocks) =>
            new("s0", state, BurstDir.Rx, bytes, lost, blocks, 0);

        var short1 = new BurstReceiver();
        short1.TryAccept(Block(0, 0, 4), out _, out _);
        Assert.False(short1.TryFinish(Done(JobState.Done, 8, 0, 2), out _, out var loss));
        Assert.Equal(new BurstLoss.Incomplete(8, 4), loss);
        Assert.Equal("incomplete", loss!.Name);

        // The last block never said it was the last.
        var noEnd = new BurstReceiver();
        noEnd.TryAccept(Block(0, 0, 4), out _, out _);
        Assert.False(noEnd.TryFinish(Done(JobState.Done, 4, 0, 1), out _, out loss));
        Assert.Equal(new BurstLoss.Incomplete(4, 4), loss);

        var lost = new BurstReceiver();
        lost.TryAccept(Block(0, 0, 4, end: true), out _, out _);
        Assert.False(lost.TryFinish(Done(JobState.Done, 4, 2, 1), out _, out loss));
        Assert.Equal(new BurstLoss.Lost(2), loss);
        Assert.Equal("lost", loss!.Name);

        Assert.False(lost.TryFinish(Done(JobState.Error, 4, 0, 1), out _, out loss));
        Assert.Equal(new BurstLoss.NotDone(JobState.Error), loss);
        Assert.Equal("not_done", loss!.Name);
    }

    [Fact]
    public void TheBlockNumberWrapsAt65536()
    {
        var receiver = new BurstReceiver();
        uint offset = 0;
        for (var i = 0; i < 65537; i++)
        {
            Assert.True(
                receiver.TryAccept(Block((ushort)i, offset, 1), out _, out var loss),
                $"block {i}: {loss}");
            offset++;
        }

        Assert.Equal(65537u, receiver.Bytes);
    }

    [Fact]
    public void BurstDoneAndStatCarryTheirKeys()
    {
        var done = BusProtocol.ParseBurstDone("fn=s0 state=done dir=rx bytes=800 lost=0 blocks=3 stalls=0");
        Assert.Equal(new BurstDone("s0", JobState.Done, BurstDir.Rx, 800, 0, 3, 0), done);
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse,
            () => BusProtocol.ParseBurstDone("fn=s0 state=running dir=rx bytes=0 lost=0 blocks=0 stalls=0"));
        var stat = BusProtocol.ParseBurstStat(
            "state=aborted dir=tx len=100 bytes=40 lost=0 blocks=0 stalls=2 buffered=10 cause=host");
        Assert.Equal((BurstDir.Tx, AbortCause.Host, 2u), (stat.Dir, stat.Cause!.Value, stat.Stalls));
        Assert.Equal(12u, BusProtocol.ParseBurstFree("free=12"));
        Assert.Equal(40u, BusProtocol.ParseBurstBytes("bytes=40"));
        Assert.Equal(
            "bus burst rx s0 cs=0 len=800 tx=9f unstick=1",
            BusProtocol.BurstCommand("rx", "s0", new BusTarget.Cs(0), 800, [0x9F], true));
    }

    [Fact]
    public void ARefusedBurstDataKeepsTheFreeRoomAndTakesNothing()
    {
        var device = new ScriptedDevice(line =>
            line == "bus burst data s0 0102" ? ["ERR BUSY free=12"] : null);
        using var conn = device.Connect();

        var error = Assert.IsType<BusyException>(
            Assert.ThrowsAny<SdkException>(() => conn.BusBurstData("s0", [1, 2])));

        Assert.Equal(12u, error.Free);
        Assert.Null(error.Function);
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => conn.BusBurstData("s0", []));
    }

    [Fact]
    public void BusyAndBadParamWithoutADatumHaveNoFunction()
    {
        var busy = Assert.IsType<BusyException>(SdkException.FromDeviceError("BUSY"));
        Assert.Equal((null, null), (busy.Function, busy.Free));
        var both = Assert.IsType<BusyException>(SdkException.FromDeviceError("BUSY fn=s0 free=3"));
        Assert.Equal(("s0", (uint?)3), (both.Function, both.Free));
        Assert.Contains("fn=s0 free=3", both.Message, StringComparison.Ordinal);
        var plain = Assert.IsType<BadParamException>(SdkException.FromDeviceError("BAD_PARAM"));
        Assert.Null(plain.Function);
        Assert.Equal(
            "ghost", Assert.IsType<BadParamException>(SdkException.FromDeviceError("BAD_PARAM fn=ghost")).Function);
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => throw SdkException.FromDeviceError("BUSY free=lots"));
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => throw SdkException.FromDeviceError("BUSY free=-1"));
    }

    [Fact]
    public void ANakKeepsWhereItHappenedAsATypedError()
    {
        var device = new ScriptedDevice(line => line.StartsWith("i2c write", StringComparison.Ordinal) ? ["ERR NAK at=addr"] : null);
        using var conn = device.Connect();

        var error = Assert.IsType<NakException>(
            Assert.ThrowsAny<SdkException>(() => conn.I2cWrite("i0", 0x50, [1])));

        Assert.Equal(new NakAt(NakKind.Addr), error.At);
        Assert.Equal(ErrorCode.Nak, error.Code);
        var result = conn.Try(c => c.I2cWrite("i0", 0x50, [1]));
        Assert.False(result.IsOk);
        Assert.Equal(ErrorCode.Nak, result.Error!.Code);
    }
}

public class UartEventTests
{
    [Fact]
    public void ReceivedBytesAreDecodedFromHexAndCheckedAgainstTheLength()
    {
        var rx = BusProtocol.ParseUartRx("fn=u0 len=5 data=48656c6c6f lost=0 framing=0");
        Assert.Equal("u0", rx.Function);
        Assert.Equal("Hello", System.Text.Encoding.ASCII.GetString(rx.Data));
        Assert.False(rx.FramingError);
        var framing = BusProtocol.ParseUartRx("fn=u0 len=0 lost=0 framing=2 err=FRAMING");
        Assert.True(framing.FramingError);
        Assert.Empty(framing.Data);
        Assert.Equal(2u, framing.Framing);
    }

    [Theory]
    [InlineData("fn=u0 len=4 data=4865 lost=0 framing=0")]
    [InlineData("fn=u0 len=1 data=4865 lost=0 framing=0")]
    [InlineData("fn=u0 len=1 lost=0 framing=0")]
    [InlineData("fn=u0 len=1 data=4 lost=0 framing=0")]
    [InlineData("fn=u0 len=0 lost=0 framing=1 err=PARITY")]
    public void ALengthThatDoesNotMatchTheDataIsNotAValue(string rest) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => BusProtocol.ParseUartRx(rest));

    [Fact]
    public void XferDiagReadsFiveCounters()
    {
        var diag = BusProtocol.ParseXferDiag(
            GoldenText.Response("stream", "xfer diag")[0]["OK ".Length..]);
        Assert.Equal(1u, diag.Maxused);
        Assert.Equal((0ul, 0u, 0ul), (diag.Lost, diag.Stalls, diag.Blocks));
        var device = new ScriptedDevice(line =>
            line == "xfer diag" ? ["OK maxcycle_us=12 maxused=3 lost=4 stalls=5 blocks=6"] : null);
        using var conn = device.Connect();
        Assert.Equal(new XferDiag(12, 3, 4, 5, 6), conn.XferDiag());
    }
}
