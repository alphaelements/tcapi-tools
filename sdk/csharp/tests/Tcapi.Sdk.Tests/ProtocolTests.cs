using Xunit;

namespace Tcapi.Sdk.Tests;

internal static class TestHelpers
{
    public static SdkException AssertSdkThrows(ErrorCode code, Action act)
    {
        var ex = Assert.ThrowsAny<SdkException>(act);
        Assert.Equal(code, ex.Code);
        return ex;
    }
}

// Parser and builder unit tests (happy path + boundary + malformed input).
// The lines here are parser inputs, not fake-device output; the golden
// conformance of the same parsers is in GoldenReplayTests.

public class ParseResponseTests
{
    [Fact]
    public void OkEmpty()
    {
        var r = Protocol.ParseResponse("OK\r\n");
        Assert.Equal((ResponseKind.Ok, ""), (r.Kind, r.Data));
    }

    [Fact]
    public void OkWithData()
    {
        var r = Protocol.ParseResponse("OK fw=0.1.3 proto=2\r\n");
        Assert.Equal((ResponseKind.Ok, "fw=0.1.3 proto=2"), (r.Kind, r.Data));
    }

    [Fact]
    public void Err()
    {
        var r = Protocol.ParseResponse("ERR BAD_MAP");
        Assert.Equal((ResponseKind.Err, "BAD_MAP"), (r.Kind, r.Data));
    }

    [Fact]
    public void Push()
    {
        var r = Protocol.ParseResponse("! PATTERN_DONE loops=1");
        Assert.Equal((ResponseKind.Push, "PATTERN_DONE loops=1"), (r.Kind, r.Data));
    }

    [Theory]
    [InlineData("garbage")]
    [InlineData("OKAY nope")]
    [InlineData("")]
    public void GarbageRejected(string line) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseResponse(line));

    [Fact]
    public void OkDataMapsEveryDeviceError()
    {
        var expected = new Dictionary<string, ErrorCode>
        {
            ["BAD_PARAM"] = ErrorCode.BadParam,
            ["BAD_MAP"] = ErrorCode.BadMap,
            ["BUSY"] = ErrorCode.Busy,
            ["FLASH"] = ErrorCode.Flash,
            ["TOO_LONG"] = ErrorCode.TooLong,
            ["NOT_ARMED"] = ErrorCode.NotArmed,
            ["SYNC_STATE"] = ErrorCode.SyncState,
            ["NO_RESOURCE"] = ErrorCode.NoResource,
            ["SYNC_START_PAST"] = ErrorCode.SyncStartPast,
            ["OUT_OF_RANGE"] = ErrorCode.OutOfRange,
            ["TIMEOUT"] = ErrorCode.BusTimeout,
            ["ARB_LOST"] = ErrorCode.ArbLost,
            ["INTERNAL"] = ErrorCode.Internal,
            ["OWNED_BY_FN owner=fn.pwm0"] = ErrorCode.OwnedByFn,
            ["NAK at=addr"] = ErrorCode.Nak,
            ["BUS_STUCK lines=scl"] = ErrorCode.BusStuck,
            ["NOT_RUNNING"] = ErrorCode.NotRunning,
            ["UNKNOWN_CMD"] = ErrorCode.UnknownCmd,
            ["LINE_TOO_LONG"] = ErrorCode.LineTooLong,
            ["BAD_CMD"] = ErrorCode.BadCommand,
            ["TRANSPORT_NOT_SUPPORTED"] = ErrorCode.TransportNotSupported,
        };
        foreach (var (name, code) in expected)
        {
            TestHelpers.AssertSdkThrows(
                code, () => new Response(ResponseKind.Err, name).OkData());
        }
    }

    [Fact]
    public void UnknownErrorNameIsPreservedNotDefaulted()
    {
        var ex = TestHelpers.AssertSdkThrows(
            ErrorCode.UnknownDevice, () => new Response(ResponseKind.Err, "WHAT").OkData());
        Assert.Contains("WHAT", ex.Message);
    }

    [Fact]
    public void SyncTimeoutHasNoTypedErrorItIsAnUntypedDeviceErrorWithItsWholeText()
    {
        // The spec has no SYNC_TIMEOUT: it is an unknown name like any other.
        var ex = TestHelpers.AssertSdkThrows(
            ErrorCode.UnknownDevice,
            () => new Response(ResponseKind.Err, "SYNC_TIMEOUT").OkData());
        Assert.Equal("device error: SYNC_TIMEOUT", ex.Message);
        Assert.DoesNotContain("SyncTimeout", Enum.GetNames<ErrorCode>());
    }

    [Fact]
    public void AnUnknownErrorWithDataKeepsTheWholeText()
    {
        var ex = SdkException.FromDeviceError("NEW_ERR a=1");
        Assert.Equal(ErrorCode.UnknownDevice, ex.Code);
        Assert.Equal("device error: NEW_ERR a=1", ex.Message);
    }

    [Fact]
    public void NakKeepsWhereItHappened()
    {
        Assert.Equal(new NakAt(NakKind.Addr), Assert.IsType<NakException>(
            SdkException.FromDeviceError("NAK at=addr")).At);
        Assert.Equal(new NakAt(NakKind.AddrRead), Assert.IsType<NakException>(
            SdkException.FromDeviceError("NAK at=addr_r")).At);
        Assert.Equal(new NakAt(NakKind.Data, 0), Assert.IsType<NakException>(
            SdkException.FromDeviceError("NAK at=data0")).At);
        Assert.Equal(new NakAt(NakKind.Data, 65535), Assert.IsType<NakException>(
            SdkException.FromDeviceError("NAK at=data65535")).At);
        Assert.Equal("data3", new NakAt(NakKind.Data, 3).ToString());
    }

    [Theory]
    [InlineData("NAK")]
    [InlineData("NAK at=")]
    [InlineData("NAK at=data")]
    [InlineData("NAK at=data65536")]
    [InlineData("NAK at=dataX")]
    [InlineData("NAK at=addr2")]
    [InlineData("OWNED_BY_FN")]
    [InlineData("OWNED_BY_FN owner=")]
    [InlineData("BUS_STUCK")]
    [InlineData("BUS_STUCK lines=sdl")]
    public void ErrorsWithoutTheirDataAreParseErrorsNeverDefaults(string text) =>
        Assert.Equal(ErrorCode.Parse, SdkException.FromDeviceError(text).Code);

    [Fact]
    public void OwnedByFnAndBusStuckKeepTheirData()
    {
        Assert.Equal("fn.pwm0", Assert.IsType<OwnedByFnException>(
            SdkException.FromDeviceError("OWNED_BY_FN owner=fn.pwm0")).Owner);
        Assert.Equal(StuckLines.Sda, Assert.IsType<BusStuckException>(
            SdkException.FromDeviceError("BUS_STUCK lines=sda")).Lines);
        Assert.Equal(StuckLines.Scl, Assert.IsType<BusStuckException>(
            SdkException.FromDeviceError("BUS_STUCK lines=scl")).Lines);
        Assert.Equal(StuckLines.SdaScl, Assert.IsType<BusStuckException>(
            SdkException.FromDeviceError("BUS_STUCK lines=sda_scl")).Lines);
    }

    [Fact]
    public void BadMapKeepsItsReasonWord()
    {
        var err = Assert.IsType<BadMapException>(SdkException.FromDeviceError("BAD_MAP syntax"));
        Assert.Equal("syntax", err.Word);
        Assert.Empty(err.Details);
        Assert.Null(Assert.IsType<BadMapException>(SdkException.FromDeviceError("BAD_MAP")).Word);
    }

    [Fact]
    public void NoResourceCount2KeepsBothContinuationLinesInOrder()
    {
        var err = Assert.IsType<NoResourceException>(SdkException.FromDeviceError(
            "NO_RESOURCE count=2",
            [
                "  fn=pwm0 resource=pio need=1 have=0 reason=none_free",
                "  fn=pwm1 resource=dma need=2 have=1 reason=short",
            ]));
        Assert.Equal(2, err.Details.Count);
        Assert.Equal("pwm0", err.Details[0].Get("fn"));
        Assert.Equal("pwm1", err.Details[1].Get("fn"));
        Assert.Equal("1", err.Details[1].Get("have"));
        Assert.Null(err.Details[1].Get("nothing"));
    }

    [Fact]
    public void BadMapCount1KeepsItsPinLine()
    {
        var err = Assert.IsType<BadMapException>(
            SdkException.FromDeviceError("BAD_MAP count=1", ["  pin=7 owner=fn.pwm0"]));
        Assert.Equal(
            [new KeyValuePair<string, string>("pin", "7"), new("owner", "fn.pwm0")],
            err.Details[0].Fields);
    }

    [Fact]
    public void ContinuationLinesOfOtherErrorsAreNotInterpreted() =>
        Assert.Equal(
            ErrorCode.Busy,
            SdkException.FromDeviceError("BUSY count=1", ["  not key value"]).Code);

    [Fact]
    public void AContinuationTokenWithoutEqualsIsAParseError() =>
        Assert.Equal(
            ErrorCode.Parse,
            SdkException.FromDeviceError("BAD_MAP count=1", ["  pin7"]).Code);

    [Fact]
    public void PushInResponsePositionIsAParseError() =>
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => new Response(ResponseKind.Push, "PATTERN_DONE").OkData());
}

public class CountFieldTests
{
    [Theory]
    [InlineData("count=2", 2UL)]
    [InlineData("count=0", 0UL)]
    [InlineData("count=16", 16UL)]
    [InlineData("count=3 overflow=0", 3UL)]
    public void Valid(string data, ulong expected) =>
        Assert.Equal(expected, Protocol.ParseCountField(data));

    [Theory]
    [InlineData("n=2")]
    [InlineData("count=abc")]
    [InlineData("count=-1")]
    [InlineData("count=")]
    [InlineData("clocks=5")]
    [InlineData("count=+3")]
    [InlineData("count=0x3")]
    [InlineData("count=3x")]
    public void Invalid(string data) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseCountField(data));

    [Fact]
    public void TryParseCountFieldIsNullForASingleLineResponse()
    {
        Assert.Null(Protocol.TryParseCountField("clocks=5"));
        Assert.Null(Protocol.TryParseCountField(""));
        Assert.Equal(4UL, Protocol.TryParseCountField("count=4 overflow=1"));
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => Protocol.TryParseCountField("count=x"));
    }
}

public class FieldStrictnessTests
{
    [Theory]
    [InlineData("pong=1 extra=2")]
    [InlineData("pong=1 pong=2")]
    [InlineData("pong")]
    [InlineData("1")]
    [InlineData("")]
    [InlineData("pong=+1")]
    [InlineData("pong=-1")]
    [InlineData("pong=")]
    [InlineData("pong=4294967296")]
    [InlineData("pong=0x1")]
    [InlineData("pong= 1")]
    public void MalformedPong(string data) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParsePong(data));

    [Theory]
    [InlineData("pong=0", 0U)]
    [InlineData("pong=12345", 12345U)]
    [InlineData("pong=4294967295", uint.MaxValue)]
    public void Pong(string data, uint expected) =>
        Assert.Equal(expected, Protocol.ParsePong(data));

    [Theory]
    [InlineData("in=0x")]
    [InlineData("in=0x+5")]
    [InlineData("in=")]
    [InlineData("in=0x100000000")]
    [InlineData("in=0xg")]
    [InlineData("in=5 in=6")]
    public void MalformedMasks(string data) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseRead(data));

    [Fact]
    public void MasksAcceptHexAndDecimalWithLeadingZeros()
    {
        Assert.Equal(5U, Protocol.ParseRead("in=0x00000005"));
        Assert.Equal(5U, Protocol.ParseRead("in=5"));
        Assert.Equal(uint.MaxValue, Protocol.ParseRead("in=0xffffffff"));
        Assert.Equal(7U, Protocol.ParseRead("in=0x000000000000007"));
    }

    [Fact]
    public void ParseU32RejectsOverflowAndJunk()
    {
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseU32("4294967296"));
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseU32(""));
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseU32("1 "));
    }
}

public class VersionTests
{
    [Fact]
    public void Basic()
    {
        var v = Protocol.ParseVersion("fw=0.1.3 proto=2");
        Assert.Equal(((byte)0, (byte)1, (byte)3, (byte)2),
            (v.Major, v.Minor, v.Patch, v.ProtocolVersion));
    }

    [Fact]
    public void MultiDigitAndKeyOrder()
    {
        var v = Protocol.ParseVersion("proto=2 fw=12.34.56");
        Assert.Equal(((byte)12, (byte)34, (byte)56), (v.Major, v.Minor, v.Patch));
    }

    [Fact]
    public void ForeignProtocolIsReportedAsIs() =>
        Assert.Equal(7, Protocol.ParseVersion("fw=0.1.0 proto=7").ProtocolVersion);

    [Theory]
    [InlineData("proto=2")]
    [InlineData("fw=0.1.3")]
    [InlineData("fw=0.1 proto=2")]
    [InlineData("fw=0.1.3.4 proto=2")]
    [InlineData("fw=X.Y.Z proto=2")]
    [InlineData("fw=v0.1.3 proto=2")]
    [InlineData("fw=0.1.256 proto=2")]
    [InlineData("fw=0.1.3 proto=two")]
    [InlineData("v0.1.0 proto=7")]
    [InlineData("")]
    public void Malformed(string data) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseVersion(data));
}

public class CapsTests
{
    private const string Good =
        "dio=25 out=2 in=23 tick_hz=150000000 pattern_tick_hz=5000000 pattern=256 ring=16384 "
        + "sync_period_min=1000 sync_period_max=1500000000 feat=0x000001ff evbuf=16384 "
        + "warp_max=1500000000";

    [Fact]
    public void Basic()
    {
        var c = Protocol.ParseCaps(Good);
        Assert.Equal(
            new Capabilities(
                25, 2, 23, 150_000_000, 5_000_000, 256, 16384, 1000, 1_500_000_000, 0x1ff, 16384,
                1_500_000_000),
            c);
        Assert.True(c.HasSync);
        Assert.True(c.HasReset);
        Assert.True(c.Has(Feature.StartAt));
        Assert.Equal(0U, c.Features & ~FeatureBits.Mask);
    }

    [Fact]
    public void ZeroFeatures()
    {
        var c = Protocol.ParseCaps(Good.Replace("feat=0x000001ff", "feat=0x00000000"));
        Assert.False(c.HasSync);
        Assert.False(c.HasReset);
        Assert.False(c.Has(Feature.StartAt));
    }

    [Fact]
    public void Bit8AloneIsStartAt()
    {
        var c = Protocol.ParseCaps(Good.Replace("feat=0x000001ff", "feat=0x00000100"));
        Assert.True(c.Has(Feature.StartAt));
        Assert.False(c.HasSync);
    }

    [Fact]
    public void RingIsAU32() =>
        Assert.Equal(
            uint.MaxValue,
            Protocol.ParseCaps(Good.Replace("ring=16384", "ring=4294967295")).Ring);

    [Theory]
    [InlineData("dio=25 out=12 in=11 tick_hz=150000000")]
    [InlineData("dio=banana out=2 in=23 tick_hz=150000000 pattern_tick_hz=5000000 pattern=256 ring=16384 sync_period_min=1000 sync_period_max=1500000000 feat=0x3 evbuf=16384 warp_max=1500000000")]
    [InlineData("dio=25 out=2 in=23 tick_hz=150000000 pattern_tick_hz=5000000 pattern=65536 ring=16384 sync_period_min=1000 sync_period_max=1500000000 feat=0x3 evbuf=16384 warp_max=1500000000")]
    [InlineData("dio=25 out=2 in=23 tick_hz=4294967296 pattern_tick_hz=5000000 pattern=256 ring=16384 sync_period_min=1000 sync_period_max=1500000000 feat=0x3 evbuf=16384 warp_max=1500000000")]
    public void Malformed(string data) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseCaps(data));

    // HOST-013: a caps without tick_hz is the old wire.
    [Theory]
    [InlineData("dio=25 out=12 in=11")]
    [InlineData("dio=25 out=2 in=23 pattern=256 ring=256 feat=0x3")]
    [InlineData("dio=25 out=2 in=23 ts_res_ns=40 tick_ns=200 pattern=256 ring=256 feat=0x00000003")]
    [InlineData("dio=23 out=12 in=11 ts_res=40ns pattern=256 ring=256 feat=0x1")]
    [Trait("Category", "Negative")]
    public void ACapsWithoutTickHzIsTheOldWire(string data)
    {
        var ex = TestHelpers.AssertSdkThrows(ErrorCode.OldWire, () => Protocol.ParseCaps(data));
        Assert.Contains("old wire firmware", ex.Message);
        Assert.Contains("tick_hz", ex.Message);
    }

    [Fact]
    public void AMissingEvbufIsRejected() =>
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => Protocol.ParseCaps(Good.Replace(" evbuf=16384", "")));

    [Fact]
    public void UnknownKeyIsRejected() =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseCaps(Good + " proto=2"));
}

public class InfoTests
{
    [Fact]
    public void Basic() =>
        Assert.Equal(("AABBCCDD11223344", (byte?)42),
            Protocol.ParseInfo("uid=AABBCCDD11223344 devnum=42"));

    [Theory]
    [InlineData("devnum=255", null)]
    [InlineData("devnum=0", 0)]
    [InlineData("devnum=254", 254)]
    public void DeviceNumberBoundaries(string devnum, int? expected) =>
        Assert.Equal(
            (byte?)expected, Protocol.ParseInfo("uid=0000000000000000 " + devnum).DeviceNumber);

    [Theory]
    [InlineData("devnum=1")]
    [InlineData("uid=AABBCCDD11223344")]
    [InlineData("uid=AABB devnum=1")]
    [InlineData("uid=ZZBBCCDD11223344 devnum=1")]
    [InlineData("uid=AABBCCDD11223344 devnum=256")]
    [InlineData("uid=AABBCCDD11223344 devnum=zzz")]
    public void Malformed(string data) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseInfo(data));

    [Fact]
    public void Commands()
    {
        Assert.Equal("devnum 7", Protocol.DevnumCommand(7));
        Assert.Equal("devnum 255", Protocol.DevnumCommand(255));
        Assert.Equal("ping 4294967295", Protocol.PingCommand(uint.MaxValue));
    }
}

public class MapTests
{
    private static readonly string Doc = PinMapTests.DocMapArgs;

    [Fact]
    public void GetReturnsThePinsAndTheFunctionInstanceCount()
    {
        var view = Protocol.ParseMap(Doc);
        Assert.Equal(PinMapTests.DocMap, view.Pins);
        Assert.Equal(0, view.FnCount);
    }

    [Fact]
    public void FnCountIsReadAndAnOutOfRangeCountFails()
    {
        Assert.Equal(7, Protocol.ParseMap(Doc.Replace("fn_count=0", "fn_count=7")).FnCount);
        Assert.Equal(
            65535, Protocol.ParseMap(Doc.Replace("fn_count=0", "fn_count=65535")).FnCount);
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => Protocol.ParseMap(Doc.Replace("fn_count=0", "fn_count=65536")));
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => Protocol.ParseMap(Doc.Replace("fn_count=0 ", "")));
    }

    [Fact]
    public void RejectsAWrongVersion() =>
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => Protocol.ParseMap(Doc.Replace("v=3", "v=1")));

    // HOST-013: v=2 is the old wire, with or without the v3 keys.
    [Theory]
    [InlineData("v=3", "v=2")]
    [InlineData("v=3 fn_count=0", "v=2")]
    [Trait("Category", "Negative")]
    public void AMapGetOfV2IsTheOldWire(string from, string to)
    {
        var ex = TestHelpers.AssertSdkThrows(
            ErrorCode.OldWire, () => Protocol.ParseMap(Doc.Replace(from, to)));
        Assert.Contains("old wire firmware", ex.Message);
        Assert.Contains("v=2", ex.Message);
    }

    [Fact]
    public void RejectsRangeBasedLegacyShape() =>
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => Protocol.ParseMap("v=1 out=0:12 in=12:11 pull=up flags=0x01"));

    [Theory]
    [InlineData("v=3 fn_count=0 flags=0x00")]
    [InlineData("flags=0x00 dir=0x0 pu=0x0 pd=0x0 def=0x0 opol=0x0 ipol=0x0 edge=0x0")]
    public void MissingFields(string data) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseMap(data));

    [Fact]
    public void UnknownOrBadFields()
    {
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseMap(Doc + " extra=0x0"));
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => Protocol.ParseMap(Doc.Replace("flags=0x00", "flags=0x100")));
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => Protocol.ParseMap(Doc.Replace("pu=0x000000f0", "pu=0xzz")));
    }

    [Fact]
    public void InvalidDeviceMapIsAnErrorNotAValue() =>
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse,
            () => Protocol.ParseMap(Doc.Replace("dir=0x0000000f", "dir=0x0080000f")));
}

public class ReadStateWriteTests
{
    [Fact]
    public void Read() => Assert.Equal(0xF0U, Protocol.ParseRead("in=0x000000f0"));

    [Fact]
    public void State() =>
        Assert.Equal(new IoState(0x30, 0x05), Protocol.ParseState("in=0x00000030 out=0x00000005"));

    [Theory]
    [InlineData("in=0x30")]
    [InlineData("in=0x30 out=0x5 flags=0x00")]
    [InlineData("out=0x5 outx=0x1")]
    public void StateMalformed(string data) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseState(data));

    [Fact]
    public void WriteCommandIsCanonical()
    {
        Assert.Equal("write 0x2 0x3", Protocol.WriteCommand(2, 3));
        Assert.Equal("write 0xc7fffff 0xc7fffff", Protocol.WriteCommand(0xC7F_FFFF, 0xC7F_FFFF));
        Assert.Equal("write 0x0 0x0", Protocol.WriteCommand(0, 0));
    }

    [Theory]
    [InlineData(0U, 0x0080_0000U)]
    [InlineData(0U, 0x0100_0000U)]
    [InlineData(0xFFFF_FFFFU, 0xFFFF_FFFFU)]
    [InlineData(1U, 0x1000_0001U)]
    public void WriteCommandRejectsAMaskOutsideTheDioPins(uint values, uint mask) =>
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => Protocol.WriteCommand(values, mask));

    [Fact]
    public void WriteCommandAcceptsValueBitsOutsideTheMask()
    {
        // The golden io transcript: value bits outside the mask are ignored by
        // the device, including bits that are not DIO pins.
        Assert.Equal("write 0xffffffff 0x8", Protocol.WriteCommand(0xFFFF_FFFF, 0x8));
        Assert.Contains(
            "OK",
            GoldenCorpus.Case("io", "write: val bits outside the mask are ignored")
                .Steps.Where(s => s.Text == "write 0xffffffff 0x8").SelectMany(s => s.Response));
    }
}

public class PatternTests
{
    [Fact]
    public void AddCommandSingleLine()
    {
        var lines = Protocol.PatternAddCommands([new(1, 5), new(0, 10)]);
        Assert.Equal(["pattern add 0x1:5 0x0:10"], lines);
    }

    [Fact]
    public void AddCommandPacksToTheLineLimitWithoutSplittingASteps()
    {
        var steps = Enumerable.Range(0, 300).Select(_ => new PatternStep(1, 5)).ToList();
        var lines = Protocol.PatternAddCommands(steps);
        Assert.All(lines, l => Assert.True(l.Length <= Protocol.MaxLineBytes, l));
        Assert.StartsWith("pattern add ", lines[0], StringComparison.Ordinal);
        var packed = lines.SelectMany(l => l["pattern add ".Length..].Split(' ')).ToList();
        Assert.Equal(steps.Select(s => s.ToText()), packed);
        // "pattern add" + 40 x " 0x1:5" is 251 bytes; a 41st step would make 257.
        Assert.Equal(40, lines[0].Split(' ').Length - 2);
    }

    [Fact]
    public void AddCommandAcceptsALineOfExactly256Bytes()
    {
        // 11 + 39 x 6 = 245, plus " 0x1:123456" (11 bytes) = 256.
        var steps = Enumerable.Range(0, 39).Select(_ => new PatternStep(1, 5)).ToList();
        steps.Add(new PatternStep(1, 123456));
        var lines = Protocol.PatternAddCommands(steps);
        Assert.Single(lines);
        Assert.Equal(256, lines[0].Length);
    }

    [Fact]
    public void AddCommandStartsANewLineAt257Bytes()
    {
        var steps = Enumerable.Range(0, 39).Select(_ => new PatternStep(1, 5)).ToList();
        steps.Add(new PatternStep(1, 1234567)); // would make 257
        var lines = Protocol.PatternAddCommands(steps);
        Assert.Equal(2, lines.Count);
        Assert.Equal("pattern add 0x1:1234567", lines[1]);
    }

    [Fact]
    public void AddCommandValidatesEveryStepBeforeProducingAnything()
    {
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => Protocol.PatternAddCommands([]));
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument,
            () => Protocol.PatternAddCommands([new(1, 5), new(1, 0)]));
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument,
            () => Protocol.PatternAddCommands([new(1, 5), new(0x0080_0000, 1)]));
    }

    [Fact]
    public void Total()
    {
        Assert.Equal(256, Protocol.ParsePatternTotal("total=256"));
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParsePatternTotal("total=65536"));
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParsePatternTotal("accepted=4"));
    }

    [Fact]
    public void RunCommands()
    {
        Assert.Equal("pattern run once", Protocol.PatternRunCommand(PatternMode.Once, 1));
        Assert.Equal("pattern run once", Protocol.PatternRunCommand(PatternMode.Once, 0));
        Assert.Equal("pattern run loop 10", Protocol.PatternRunCommand(PatternMode.Loop, 10));
        Assert.Equal(
            "pattern run loop 65535", Protocol.PatternRunCommand(PatternMode.Loop, ushort.MaxValue));
    }

    [Fact]
    public void LoopNeedsARepeatOfAtLeastOne() =>
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => Protocol.PatternRunCommand(PatternMode.Loop, 0));

    [Theory]
    [InlineData("idle", PatternState.Idle)]
    [InlineData("loaded", PatternState.Loaded)]
    [InlineData("running", PatternState.Running)]
    [InlineData("done", PatternState.Done)]
    public void StatusStates(string state, PatternState expected) =>
        Assert.Equal(
            new PatternStatus(expected, 1, 2, 3),
            Protocol.ParsePatternStatus($"state={state} step=1 loops=2 total=3"));

    [Theory]
    [InlineData("state=paused step=0 loops=0 total=0")]
    [InlineData("state=idle step=0 loops=0")]
    [InlineData("state=idle step=0 loops=0 total=65536")]
    public void StatusMalformed(string data) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParsePatternStatus(data));
}

public class TimestampTests
{
    [Fact]
    public void ArmCommands()
    {
        Assert.Equal("ts arm 0x7ff rising", Protocol.TsArmCommand(0x07FF, EdgeMode.Rising));
        Assert.Equal("ts arm 0xff both", Protocol.TsArmCommand(0xFF, EdgeMode.Both));
        Assert.Equal("ts arm 0x1 falling", Protocol.TsArmCommand(1, EdgeMode.Falling));
    }

    [Theory]
    [InlineData(0U)]
    [InlineData(0x0080_0000U)]
    [InlineData(0x1000_0000U)]
    public void ArmCommandRejectsEmptyAndNonDioMasks(uint mask) =>
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => Protocol.TsArmCommand(mask, EdgeMode.Both));

    [Theory]
    [InlineData(1, "ts get 1")]
    [InlineData(63, "ts get 63")]
    public void GetCommandBounds(ushort max, string expected) =>
        Assert.Equal(expected, Protocol.TsGetCommand(max));

    [Theory]
    [InlineData(0)]
    [InlineData(64)]
    [InlineData(85)]
    [InlineData(86)]
    [InlineData(256)]
    public void GetCommandRejectsOutOfRange(ushort max) =>
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => Protocol.TsGetCommand(max));

    [Fact]
    public void Status() =>
        Assert.Equal(
            new TsStatus(true, 256, true, 300),
            Protocol.ParseTsStatus("armed=1 pending=256 overflow=1 maxused=300"));

    [Theory]
    [InlineData("armed=2 pending=0 overflow=0 maxused=0")]
    [InlineData("armed=1 pending=0 overflow=0")]
    [InlineData("armed=1 pending=0 maxused=0")]
    [InlineData("armed=1 pending=-1 overflow=0 maxused=0")]
    public void StatusMalformed(string data) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseTsStatus(data));

    [Theory]
    [InlineData("count=3 overflow=0", 3U, false)]
    [InlineData("count=63 overflow=1", 63U, true)]
    [InlineData("overflow=1 count=4", 4U, true)]
    [InlineData("count=0 overflow=0", 0U, false)]
    public void GetHeader(string data, uint count, bool overflow) =>
        Assert.Equal((count, overflow), Protocol.ParseTsGetHeader(data));

    [Theory]
    [InlineData("count=64 overflow=0")]
    [InlineData("count=500 overflow=1")]
    [InlineData("count=+3 overflow=0")]
    [InlineData("count=3x overflow=0")]
    [InlineData("count=0x3 overflow=0")]
    public void GetHeaderRefusesACountAbove63AndOneThatIsNotDigitsOnly(string data) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseTsGetHeader(data));

    [Theory]
    [InlineData("count=3")]
    [InlineData("overflow=0")]
    [InlineData("count=1 overflow=2")]
    [InlineData("count=1 overflow=yes")]
    [InlineData("count=1 overflow=0 extra=1")]
    public void GetHeaderMalformed(string data) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseTsGetHeader(data));

    [Fact]
    public void EventReadsTicksAndTheTimeBase()
    {
        Assert.Equal(
            new TimestampEvent(5, 150_000, TimeKind.Global),
            Protocol.ParseTsEventLine("  in=0x00000005 t=150000 k=1"));
        Assert.Equal(TimeKind.Local, Protocol.ParseTsEventLine("in=0x00000001 t=0 k=0").Kind);
        Assert.Equal(TimeKind.Holdover, Protocol.ParseTsEventLine("in=0x00000001 t=7 k=2").Kind);
    }

    [Fact]
    public void EventKeepsAFullU64TimeExactly()
    {
        Assert.Equal(
            ulong.MaxValue,
            Protocol.ParseTsEventLine("in=0x1 t=18446744073709551615 k=0").Ticks);
        Assert.Equal(
            9007199254740993UL, Protocol.ParseTsEventLine("in=0x1 t=9007199254740993 k=0").Ticks);
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => Protocol.ParseTsEventLine("in=0x1 t=18446744073709551616 k=0"));
    }

    [Theory]
    [InlineData("in=0x05 t=1000")]
    [InlineData("t=1000 k=1")]
    [InlineData("")]
    [InlineData("in=0x05 t=1000 k=3")]
    [InlineData("in=0x05 t=1000 k=-1")]
    [InlineData("in=0x05 t=1000 k=x")]
    [InlineData("in=0x05 t=-1 k=1")]
    [InlineData("in=0x05 t=1.5 k=1")]
    [InlineData("in=0x05 t=1000 k=1 extra=1")]
    [InlineData("in=0x1ffffffff t=1 k=1")]
    [InlineData("0x05 t=1000 k=1")]
    // The old format.
    [InlineData("in=0x05 c=1000 p=7 s=1")]
    public void EventMalformed(string line) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseTsEventLine(line));
}

public class SyncTests
{
    [Fact]
    public void MasterAndPeriodCommands()
    {
        Assert.Equal("sync master", Protocol.SyncMasterCommand());
        Assert.Equal("sync master 150000", Protocol.SyncMasterCommand(150000));
        Assert.Equal("sync period", Protocol.SyncPeriodCommand());
        Assert.Equal("sync period 4294967295", Protocol.SyncPeriodCommand(uint.MaxValue));
        foreach (var bad in new[] { -1L, 4_294_967_296L })
        {
            TestHelpers.AssertSdkThrows(
                ErrorCode.InvalidArgument, () => Protocol.SyncMasterCommand(bad));
            TestHelpers.AssertSdkThrows(
                ErrorCode.InvalidArgument, () => Protocol.SyncPeriodCommand(bad));
        }
    }

    [Fact]
    public void ParsePeriod()
    {
        Assert.Equal(150000U, Protocol.ParseSyncPeriod("period_tick=150000"));
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseSyncPeriod("period=150000"));
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => Protocol.ParseSyncPeriod("period_tick=4294967296"));
    }

    [Fact]
    public void StartAtOnceHasNoRepeatLoopNeeds1To65535AndTheTimeIsAU64()
    {
        Assert.Equal("sync start_at 9000000", Protocol.SyncStartAtCommand(9_000_000, PatternMode.Once));
        Assert.Equal(
            "sync start_at 9000000", Protocol.SyncStartAtCommand(9_000_000, PatternMode.Once, 5));
        Assert.Equal(
            "sync start_at 9000000 loop 3",
            Protocol.SyncStartAtCommand(9_000_000, PatternMode.Loop, 3));
        Assert.Equal(
            "sync start_at 18446744073709551615",
            Protocol.SyncStartAtCommand(ulong.MaxValue, PatternMode.Once));
        foreach (var bad in new[] { 0, 65536, -1 })
        {
            TestHelpers.AssertSdkThrows(
                ErrorCode.InvalidArgument,
                () => Protocol.SyncStartAtCommand(1, PatternMode.Loop, bad));
        }
    }

    [Fact]
    public void StatusReadsAllNineItems()
    {
        Assert.Equal(
            new SyncStatus(
                SyncServo.Locked, 1, 0.0, 0, 0, 150000, 150000,
                new SyncStart(SyncStartState.Idle)),
            Protocol.ParseSyncStatus(
                "state=locked gen=1 freq_ppm=+0.0000 residual_tick=+0 holdover_ms=0 "
                    + "period_tick=150000 seen_tick=150000 start=idle"));
        var dropped = Protocol.ParseSyncStatus(
            "state=holdover gen=255 freq_ppm=-12.3456 residual_tick=-7 holdover_ms=250 "
                + "period_tick=1000 seen_tick=0 start=dropped start_reason=lock_lost");
        Assert.Equal(SyncServo.Holdover, dropped.State);
        Assert.Equal((byte)255, dropped.Generation);
        Assert.Equal(-12.3456, dropped.FreqPpm);
        Assert.Equal(-7, dropped.ResidualTick);
        Assert.Equal(250U, dropped.HoldoverMs);
        Assert.Equal(new SyncStart(SyncStartState.Dropped, StartDropReason.LockLost), dropped.Start);
    }

    private const string Base =
        "state=unsynced gen=0 freq_ppm=+0.0000 residual_tick=+0 holdover_ms=0 period_tick=1 seen_tick=0";

    [Theory]
    [InlineData("unsynced", SyncServo.Unsynced)]
    [InlineData("acquiring", SyncServo.Acquiring)]
    [InlineData("locked", SyncServo.Locked)]
    [InlineData("holdover", SyncServo.Holdover)]
    public void EveryServoState(string name, SyncServo expected) =>
        Assert.Equal(
            expected,
            Protocol.ParseSyncStatus(Base.Replace("state=unsynced", $"state={name}") + " start=idle")
                .State);

    [Theory]
    [InlineData("idle", SyncStartState.Idle)]
    [InlineData("scheduled", SyncStartState.Scheduled)]
    [InlineData("armed", SyncStartState.Armed)]
    [InlineData("started", SyncStartState.Started)]
    public void EveryStartState(string name, SyncStartState expected) =>
        Assert.Equal(
            new SyncStart(expected), Protocol.ParseSyncStatus($"{Base} start={name}").Start);

    [Theory]
    [InlineData("not_locked", StartDropReason.NotLocked)]
    [InlineData("past", StartDropReason.Past)]
    [InlineData("too_far", StartDropReason.TooFar)]
    [InlineData("pattern_refused", StartDropReason.PatternRefused)]
    [InlineData("engine_refused", StartDropReason.EngineRefused)]
    [InlineData("lock_lost", StartDropReason.LockLost)]
    [InlineData("early_fire", StartDropReason.EarlyFire)]
    public void EveryDropReason(string name, StartDropReason expected) =>
        Assert.Equal(
            new SyncStart(SyncStartState.Dropped, expected),
            Protocol.ParseSyncStatus($"{Base} start=dropped start_reason={name}").Start);

    [Theory]
    [InlineData("start=dropped")]
    [InlineData("start=idle start_reason=past")]
    [InlineData("start=dropped start_reason=whatever")]
    [InlineData("start=maybe")]
    public void ADropAndItsReasonComeTogether(string tail) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseSyncStatus($"{Base} {tail}"));

    [Theory]
    [InlineData("state=sleeping")]
    [InlineData("gen=256")]
    [InlineData("freq_ppm=1")]
    [InlineData("freq_ppm=abc")]
    [InlineData("residual_tick=2147483648")]
    [InlineData("residual_tick=-2147483649")]
    [InlineData("residual_tick=1.5")]
    [InlineData("holdover_ms=-1")]
    [InlineData("period_tick=4294967296")]
    public void StatusRejectsBadValues(string replacement)
    {
        var key = replacement[..replacement.IndexOf('=')];
        var bad = string.Join(' ', (Base + " start=idle").Split(' ')
            .Select(t => t.StartsWith(key + "=", StringComparison.Ordinal) ? replacement : t));
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParseSyncStatus(bad));
    }

    [Fact]
    public void ResidualReachesTheInt32Limits()
    {
        Assert.Equal(
            int.MinValue,
            Protocol.ParseSyncStatus(
                (Base + " start=idle").Replace("residual_tick=+0", "residual_tick=-2147483648"))
                .ResidualTick);
        Assert.Equal(
            int.MaxValue,
            Protocol.ParseSyncStatus(
                (Base + " start=idle").Replace("residual_tick=+0", "residual_tick=2147483647"))
                .ResidualTick);
    }

    [Fact]
    public void TheOldSyncCountResponseIsNotAStatus() =>
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => Protocol.ParseSyncStatus("clocks=1000000"));
}

public class PushEventTests
{
    // xfer-events.txt one_event_rise: seq 1, time0=1000, dt=500, pin 0 rises.
    private const string Block = "TS EAEAAQAA6AcAAPQDAQ==";

    [Fact]
    public void TsDecodesABlock() =>
        Assert.Equal(
            new EventBlock(1, false, false, 0, TimeKind.Local, [new InputEvent(1500, 1)]),
            Protocol.ParsePushEvent(Block));

    [Fact]
    public void TsOfAnUnknownBlockVersionIsAnUnknownEventNotAnError() =>
        Assert.Equal(
            new UnknownEvent("TS MAAAAAA="),
            Protocol.ParsePushEvent("TS MAAAAAA="));

    [Theory]
    [InlineData("TS")]
    [InlineData("TS ####")]
    [InlineData("TS Zg")]
    [InlineData("TS EAAA")]
    [InlineData("TS EAEAAQAA6AcAAPQDAQ==x")]
    public void ATsLineThatDoesNotDecodeIsAnError(string payload) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParsePushEvent(payload));

    [Fact]
    public void PatternDone() =>
        Assert.Equal(new PatternDoneEvent(Loops: 10),
            Protocol.ParsePushEvent("PATTERN_DONE loops=10"));

    [Fact]
    public void PatternTimeout()
    {
        Assert.Equal(new PatternTimeoutEvent(Loops: 42),
            Protocol.ParsePushEvent("PATTERN_TIMEOUT loops=42"));
        Assert.Equal(new PatternTimeoutEvent(Loops: 0),
            Protocol.ParsePushEvent("PATTERN_TIMEOUT loops=0"));
    }

    [Theory]
    [InlineData("PATTERN_DONE loops=abc")]
    [InlineData("PATTERN_DONE loops=65536")]
    [InlineData("PATTERN_TIMEOUT")]
    [InlineData("PATTERN_TIMEOUT loops=xyz")]
    public void Malformed(string payload) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => Protocol.ParsePushEvent(payload));

    [Theory]
    [InlineData("FUTURE_EVENT data=1")]
    [InlineData("INPUT in=0x00000005 t=99")] // the removed event
    [InlineData("")]
    public void UnknownEventIsKeptWhole(string payload)
    {
        // The transport logs and drops it (TransportTests), the parser keeps the text.
        Assert.Equal(new UnknownEvent(payload), Protocol.ParsePushEvent(payload));
    }

    [Fact]
    public void UnknownEventsMatchTheCrossLanguageTable()
    {
        // sdk/conformance/unknown-events.json is shared with the Rust, TypeScript and
        // Python SDK tests: every payload is an unknown event that keeps its text.
        var file = Path.GetFullPath(
            Path.Combine(GoldenCorpus.Directory, "..", "..", "sdk", "conformance", "unknown-events.json"));
        using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(file));
        var cases = doc.RootElement.GetProperty("cases").EnumerateArray().ToList();
        Assert.NotEmpty(cases);
        foreach (var c in cases)
        {
            Assert.Equal(
                new UnknownEvent(c.GetProperty("raw").GetString()!),
                Protocol.ParsePushEvent(c.GetProperty("payload").GetString()!));
        }
    }
}

public class RequestLineTests
{
    [Fact]
    public void AcceptsUpTo256Bytes()
    {
        Protocol.CheckRequestLine(new string('a', 256));
        Protocol.CheckRequestLine("a");
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("\t")]
    public void RejectsABlankLineBecauseTheDeviceNeverAnswersIt(string line) =>
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => Protocol.CheckRequestLine(line));

    [Fact]
    public void RejectsMoreThan256Bytes() =>
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => Protocol.CheckRequestLine(new string('a', 257)));

    [Fact]
    public void CountsBytesNotCharacters() =>
        // 129 two-byte characters are 258 bytes.
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => Protocol.CheckRequestLine(new string('é', 129)));

    [Theory]
    [InlineData("read\nread")]
    [InlineData("read\r")]
    [InlineData("\nread")]
    public void RejectsEmbeddedLineBreaks(string line) =>
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => Protocol.CheckRequestLine(line));
}
