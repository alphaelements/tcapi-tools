using Xunit;

namespace Tcapi.Sdk.Tests;

// Unit tests of the function-instance builders and parsers (Instance.cs) and of the
// Connection methods that send them (ConnectionInstance.cs). The response lines are
// taken from the golden transcripts where one has them; a line written by hand is a
// parser input (malformed or edge-case), not fake-device output. The golden replay of
// every exchange is in GoldenApiTests.

internal static class GoldenText
{
    /// <summary>The wire lines of the first response the golden file records for
    /// <paramref name="request"/>.</summary>
    public static string[] Response(string file, string request, string? mentioning = null) =>
        GoldenCorpus.Load(file)
            .SelectMany(c => c.Steps)
            .Where(s => s.Kind == GoldenStepKind.Request && s.Text == request)
            .First(s => mentioning is null
                || s.Response.Any(l => l.Contains(mentioning, StringComparison.Ordinal)))
            .Response
            .ToArray();
}

public class FnIdTests
{
    [Fact]
    public void AnIdIsCheckedBeforeAnythingIsSent()
    {
        Assert.Equal("led0", InstanceProtocol.CheckFnId("led0"));
        Assert.Equal("a_B9", InstanceProtocol.CheckFnId("a_B9"));
        foreach (var bad in new[] { "", "a b", "a,b", "a=b", "a;b", "thirteen_char", "é" })
        {
            TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => InstanceProtocol.CheckFnId(bad));
        }

        Assert.Equal("a,b", InstanceProtocol.FnIdList(["a", "b"]));
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => InstanceProtocol.FnIdList([]));
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => InstanceProtocol.FnIdList(["a", ""]));
    }

    [Fact]
    public void HexWordsRoundTripWithOddDigitCounts()
    {
        Assert.Equal("0x0ABC", InstanceProtocol.HexWord("v", [0x0A, 0xBC]));
        Assert.Equal<byte[]>([0x0A, 0xBC], InstanceProtocol.ParseHexWord("v", "0xABC"));
        Assert.Equal<byte[]>([0x01], InstanceProtocol.ParseHexWord("v", "0x1"));
        foreach (var bad in new[] { "ABC", "0x", "0xZZ", "0x-1" })
        {
            TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => InstanceProtocol.ParseHexWord("v", bad));
        }

        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => InstanceProtocol.HexWord("v", []));
    }

    [Theory]
    [InlineData(1000.0, "1000")]
    [InlineData(0.5, "0.5")]
    [InlineData(32765.4, "32765.4")]
    [InlineData(-0.25, "-0.25")]
    [InlineData(1e-7, "0.0000001")]
    [InlineData(1.5e-7, "0.00000015")]
    [InlineData(1e21, "1000000000000000000000")]
    [InlineData(1.25e22, "12500000000000000000000")]
    public void DecimalsNeverUseAnExponent(double value, string text) =>
        Assert.Equal(text, InstanceProtocol.Decimal("x", value));

    [Fact]
    public void ADecimalMustBeFinite()
    {
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => InstanceProtocol.Decimal("x", double.NaN));
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => InstanceProtocol.Decimal("x", double.PositiveInfinity));
    }
}

public class MapFnTests
{
    [Fact]
    public void ARowGivesIdKindSignalPinsInMapOrderAndRunning()
    {
        var row = InstanceProtocol.ParseFnInstanceRow("  fn=u0 kind=uart tx=GP9 rx=GP10 running=0");
        Assert.Equal("u0", row.Id);
        Assert.Equal(new FnKind("uart"), row.Kind);
        Assert.Equal(
            [new FnSignalPin("tx", 9), new FnSignalPin("rx", 10)], row.Signals);
        Assert.False(row.Running);
        var servo = InstanceProtocol.ParseFnInstanceRow("  fn=servo0 kind=servo out=GP8 running=1");
        Assert.True(servo.Running);
        Assert.Equal((byte?)8, servo.PinOf("out"));
        Assert.Null(servo.PinOf("tx"));
        Assert.Equal(
            servo, InstanceProtocol.ParseFnInstanceRow("fn=servo0 kind=servo out=GP8 running=1"));
    }

    [Fact]
    public void TheStoredSettingsAreReadAndAnAbsentKeyStaysNull()
    {
        var none = InstanceProtocol.ParseFnInstanceRow("  fn=u0 kind=uart tx=GP9 rx=GP10 running=0");
        Assert.Equal((null, null, null), (none.Autostart, none.PeriodNs, none.Buf));
        var pwm = InstanceProtocol.ParseFnInstanceRow(
            "  fn=pwm0 kind=pwm out=GP7 running=1 autostart=1 period_ns=1000");
        Assert.Equal((true, (uint?)1000, (uint?)null), (pwm.Autostart, pwm.PeriodNs, pwm.Buf));
        var spi = InstanceProtocol.ParseFnInstanceRow(
            "  fn=spi0 kind=spi sck=GP2 mosi=GP3 running=0 autostart=0 buf=4");
        Assert.Equal((false, (uint?)null, (uint?)4), (spi.Autostart, spi.PeriodNs, spi.Buf));
        var uart = InstanceProtocol.ParseFnInstanceRow("  fn=u1 kind=uart tx=GP12 rx=GP13 running=0 buf=0");
        Assert.Equal(((bool?)null, (uint?)null, (uint?)0), (uart.Autostart, uart.PeriodNs, uart.Buf));
        var every = InstanceProtocol.ParseFnInstanceRow(
            "  fn=sh0 kind=shift_in_per clk=GP2 running=0 autostart=1 period_ns=4294967295 buf=16");
        Assert.Equal((true, (uint?)4294967295, (uint?)16), (every.Autostart, every.PeriodNs, every.Buf));
    }

    [Fact]
    public void ARepeatedSignalIsKeptOncePerPin()
    {
        var row = InstanceProtocol.ParseFnInstanceRow("  fn=s0 kind=spi sck=GP2 mosi=GP3 cs=GP5 cs=GP6 running=0");
        Assert.Equal(
            [new FnSignalPin("cs", 5), new FnSignalPin("cs", 6)],
            row.Signals.Where(s => s.Signal == "cs").ToList());
        Assert.Equal((byte?)5, row.PinOf("cs"));
    }

    [Fact]
    public void AKindThisSdkDoesNotKnowIsKept()
    {
        var row = InstanceProtocol.ParseFnInstanceRow("fn=x0 kind=x_unknown out=GP1 sense=GP2 running=0");
        Assert.Equal(new FnKind("x_unknown"), row.Kind);
        Assert.False(row.Kind.IsKnown);
        Assert.Equal(2, row.Signals.Count);
    }

    [Theory]
    [InlineData("")]
    [InlineData("fn=u0 kind=uart tx=GP9")]
    [InlineData("fn=u0 kind=uart tx=GP9 running=2")]
    [InlineData("fn=u0 kind=uart tx=GP9 running=")]
    [InlineData("fn=u0 kind=uart tx=9 running=0")]
    [InlineData("fn=u0 kind=uart tx=GP09 running=0")]
    [InlineData("fn=u0 kind=uart tx=GP32 running=0")]
    [InlineData("fn=u0 kind=uart tx=GP9 running=0 running=1")]
    [InlineData("kind=uart fn=u0 tx=GP9 running=0")]
    [InlineData("fn=u0 tx=GP9 running=0")]
    [InlineData("fn=u0 kind=uart tx=GP9 bare running=0")]
    [InlineData("fn=u0 kind=uart tx=GP9 running=0 extra=GP1")]
    [InlineData("fn=u0 kind=uart tx=GP9 running=0 autostart=2")]
    [InlineData("fn=u0 kind=uart tx=GP9 running=0 autostart=")]
    [InlineData("fn=u0 kind=uart tx=GP9 running=0 period_ns=-1")]
    [InlineData("fn=u0 kind=uart tx=GP9 running=0 period_ns=1x")]
    [InlineData("fn=u0 kind=uart tx=GP9 running=0 period_ns=4294967296")]
    [InlineData("fn=u0 kind=uart tx=GP9 running=0 buf=1 buf=2")]
    [InlineData("fn=u0 kind=uart tx=GP9 running=0 buf=1 tx=GP2")]
    [InlineData("fn= kind=uart tx=GP9 running=0")]
    public void AMalformedRowIsAParseError(string row) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => InstanceProtocol.ParseFnInstanceRow(row));

    [Fact]
    public void APageAnnouncesItsRowsAndTheNextIndex()
    {
        const string Row = "  fn=servo0 kind=servo out=GP8 running=1";
        var page = InstanceProtocol.ParseFnInstancePage("count=1 next=3", [Row]);
        Assert.Single(page.Rows);
        Assert.Equal(3u, page.Next);
        Assert.Null(InstanceProtocol.ParseFnInstancePage("count=1", [Row]).Next);
        Assert.Empty(InstanceProtocol.ParseFnInstancePage("count=0", []).Rows);
        foreach (var (header, lines) in new (string, string[])[]
        {
            ("count=2", [Row]),
            ("count=0", [Row]),
            ("count=1 next=x", [Row]),
            ("next=3", [Row]),
        })
        {
            TestHelpers.AssertSdkThrows(
                ErrorCode.Parse, () => InstanceProtocol.ParseFnInstancePage(header, lines));
        }
    }

    [Fact]
    public void MapFnTypesTheRowsOfTheGoldenAnswer()
    {
        var device = new ScriptedDevice(line => line == "map fn"
            ? GoldenText.Response("map-v3", "map fn", "fn=uart0")
            : null);
        using var conn = device.Connect();

        var rows = conn.MapFn();

        Assert.Equal(["map fn"], device.Commands());
        Assert.Equal(["pwm0", "uart0", "servo0"], rows.Select(r => r.Id));
        Assert.Equal((byte?)10, rows[1].PinOf("rx"));
        Assert.Equal([false, false, true], rows.Select(r => r.Running));
    }

    [Fact]
    public void MapFnOfAMapWithoutInstancesIsAnEmptyList()
    {
        var device = new ScriptedDevice(line => line == "map fn" ? ["OK count=0"] : null);
        using var conn = device.Connect();

        Assert.Empty(conn.MapFn());
    }

    [Fact]
    public void MapFnFollowsNextToTheLastPage()
    {
        static string Row(string id) => $"  fn={id} kind=pwm out=GP7 running=0";
        var device = new ScriptedDevice(line => line switch
        {
            "map fn" => ["OK count=1 next=1", Row("a")],
            "map fn 1" => ["OK count=1 next=2", Row("b")],
            "map fn 2" => ["OK count=1", Row("c")],
            _ => null,
        });
        using var conn = device.Connect();

        var rows = conn.MapFn();

        Assert.Equal(["a", "b", "c"], rows.Select(r => r.Id));
        Assert.Equal(["map fn", "map fn 1", "map fn 2"], device.Commands());
    }

    [Fact]
    public void APagePastTheLastInstanceIsABadParamThatKeepsItsType()
    {
        var device = new ScriptedDevice(line => line == "map fn 3" ? ["ERR BAD_PARAM"] : null);
        using var conn = device.Connect();

        var error = Assert.IsType<BadParamException>(
            Assert.ThrowsAny<SdkException>(() => conn.MapFnPage(3)));
        Assert.Null(error.Function);
    }

    [Fact]
    public void PagesThatDoNotMoveForwardAreAParseErrorNotALoop()
    {
        const string Row = "  fn=a kind=pwm out=GP7 running=0";
        var device = new ScriptedDevice(line => line == "map fn" ? ["OK count=1 next=0", Row] : null);
        using var conn = device.Connect();
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => conn.MapFn());
        Assert.Single(device.Commands());

        var endless = 0;
        var forever = new ScriptedDevice(line => line.StartsWith("map fn", StringComparison.Ordinal)
            ? [$"OK count=1 next={++endless}", Row]
            : null);
        using var second = forever.Connect();
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => second.MapFn());
    }
}

public class CapsFnTests
{
    private const string SpiRow =
        "  kind=spi ver=1 signals=sck,mosi,miso,cs pins=0x0c7fffff cs_max=4 "
        + "freq_hz_min=1000 freq_hz_max=18750000 safety=n/a time=none burst_buf=8192";

    [Fact]
    public void ARowTypesTheCommonKeysAndKeepsTheLimits()
    {
        var row = InstanceProtocol.ParseFnCapsRow(SpiRow);
        Assert.Equal(FnKind.Spi, row.Kind);
        Assert.True(row.Kind.IsKnown);
        Assert.Equal(1u, row.Version);
        Assert.Equal(["sck", "mosi", "miso", "cs"], row.Signals);
        Assert.Equal(0x0c7fffffu, row.Pins);
        Assert.Equal(FnSafety.NotApplicable, row.Safety);
        Assert.Equal(FnTime.None, row.Time);
        Assert.Null(row.TickNs);
        Assert.Null(row.ShareGroup);
        Assert.Equal(
            ["cs_max", "freq_hz_min", "freq_hz_max", "burst_buf"],
            row.Limits.Select(l => l.Key));
        Assert.Equal("4", row.Limit("cs_max"));
        Assert.Equal(18750000.0, row.LimitNumber("freq_hz_max"));
        Assert.Null(row.Limit("nope"));
        Assert.Null(row.LimitNumber("nope"));
    }

    [Fact]
    public void ThePioTimedRowsCarryTheTickAndTheShareGroup()
    {
        var pwm = InstanceProtocol.ParseFnCapsRow(
            GoldenText.Response("map-v3", "caps fn")[3]);
        Assert.Equal(FnKind.Pwm, pwm.Kind);
        Assert.Equal(FnTime.Pio, pwm.Time);
        Assert.Equal(6u, pwm.TickNs);
        Assert.Equal("pwm_slice", pwm.ShareGroup);
        Assert.Equal(FnSafety.StopLow, pwm.Safety);
        var clk = InstanceProtocol.ParseFnCapsRow(GoldenText.Response("map-v3", "caps fn")[5]);
        Assert.Equal(0.5, clk.LimitNumber("freq_hz_min"));
    }

    [Fact]
    public void AKindTheSdkDoesNotKnowIsKeptWithAllItsPairsInWireOrder()
    {
        var unknown = GoldenText.Response("pfn-sim", "caps fn 10", "x_unknown")
            .Select(l => l.Trim())
            .First(l => l.Contains("kind=x_unknown", StringComparison.Ordinal));
        var row = InstanceProtocol.ParseFnCapsRow(unknown);
        Assert.Equal(new FnKind("x_unknown"), row.Kind);
        Assert.False(row.Kind.IsKnown);
        Assert.Equal(["out", "sense"], row.Signals);
        Assert.Equal(["range_min", "range_max"], row.Limits.Select(l => l.Key));
        Assert.Equal("1000", row.Limit("range_max"));
    }

    [Theory]
    [InlineData("kind=spi kind=i2c ver=1 signals=a pins=0x1 safety=n/a time=none")]
    [InlineData("ver=1 signals=a pins=0x1 safety=n/a time=none")]
    [InlineData("kind=spi ver=1 signals=a pins=0x1 safety=n/a")]
    [InlineData("kind=spi ver=1 signals=a pins=zz safety=n/a time=none")]
    [InlineData("kind=spi ver=1 signals=a pins=0x1 safety=n/a time=none stray")]
    [InlineData("kind=spi ver=1 signals=a pins=0x1 safety=n/a time=none a=1 a=2")]
    public void ARowWithoutTheCommonKeysOrWithABadValueIsAParseError(string row) =>
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => InstanceProtocol.ParseFnCapsRow(row));

    [Fact]
    public void APageReadsItsHeaderAndRows()
    {
        var response = GoldenText.Response("map-v3", "caps fn");
        var page = InstanceProtocol.ParseFnCapsPage(
            response[0]["OK ".Length..], response.Skip(1).ToArray());
        Assert.Equal(6, page.Rows.Count);
        Assert.Equal(6u, page.Next);
        var last = GoldenText.Response("map-v3", "caps fn 6");
        var lastPage = InstanceProtocol.ParseFnCapsPage(
            last[0]["OK ".Length..], last.Skip(1).ToArray());
        Assert.Equal(4, lastPage.Rows.Count);
        Assert.Null(lastPage.Next);
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => InstanceProtocol.ParseFnCapsPage("count=2", [SpiRow]));
    }

    [Fact]
    public void CapsFnFollowsNextAndReturnsAllTenKindsInOrder()
    {
        var device = new ScriptedDevice(line => line switch
        {
            "caps fn" => GoldenText.Response("map-v3", "caps fn"),
            "caps fn 6" => GoldenText.Response("map-v3", "caps fn 6"),
            _ => null,
        });
        using var conn = device.Connect();

        var rows = conn.CapsFn();

        Assert.Equal(["caps fn", "caps fn 6"], device.Commands());
        Assert.Equal(FnKind.Known, rows.Select(r => r.Kind));
        Assert.All(rows, r => Assert.True(r.Kind.IsKnown));
    }

    [Fact]
    public void CapsFnReturnsAnUnknownKindWithoutFailingAndTheKnownOnesTyped()
    {
        // A device with an eleventh kind: the `unknown_kind` build of the simulator.
        var device = new ScriptedDevice(line => line switch
        {
            "caps fn" => GoldenText.Response("pfn-sim", "caps fn", "next=6"),
            "caps fn 6" => GoldenText.Response("pfn-sim", "caps fn 6", "x_unknown"),
            _ => null,
        });
        using var conn = device.Connect();

        var rows = conn.CapsFn();

        Assert.Equal(11, rows.Count);
        Assert.Equal(FnKind.Known, rows.Take(10).Select(r => r.Kind));
        Assert.All(rows.Take(10), r => Assert.True(r.Kind.IsKnown));
        Assert.Equal(new FnKind("x_unknown"), rows[10].Kind);
        Assert.False(rows[10].Kind.IsKnown);
    }

    [Fact]
    public void ANextThatDoesNotMoveForwardIsAParseErrorNotALoop()
    {
        var device = new ScriptedDevice(line => line switch
        {
            "caps fn" => ["OK count=0 next=0"],
            _ => null,
        });
        using var conn = device.Connect();

        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => conn.CapsFn());
        Assert.Single(device.Commands());
    }

    [Fact]
    public void APagePastTheLastKindIsAnErrorThatKeepsItsType()
    {
        var device = new ScriptedDevice(line => line == "caps fn 10" ? ["ERR BAD_PARAM"] : null);
        using var conn = device.Connect();

        var error = Assert.IsType<BadParamException>(
            Assert.ThrowsAny<SdkException>(() => conn.CapsFnPage(10)));
        Assert.Null(error.Function);
    }

    [Fact]
    public void MapUsageKeepsARowOfAnUnknownKind()
    {
        var response = GoldenText.Response("pfn-sim", "map usage", "x_unknown");
        var usage = InstanceProtocol.ParseMapUsage(
            response[0]["OK ".Length..], response.Skip(1).ToArray());
        Assert.Contains(usage, u => u.Kind == new FnKind("x_unknown") && u.Left > 0);
        Assert.Contains(usage, u => u.Kind == FnKind.Spi);
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => InstanceProtocol.ParseMapUsage("count=1", []));
    }
}

public class MapDraftTests
{
    [Fact]
    public void StageLinesPackItemsIntoRowsOfAtMost200BytesAndNeverSplitAnItem()
    {
        var items = Enumerable.Range(0, 30).Select(i => $"GP{i}=dir=in,pull=down,invert=false,edge=true");
        var lines = InstanceProtocol.MapStageLines(string.Join(';', items));
        Assert.Equal($"map stage count={lines.Count - 1}", lines[0]);
        Assert.All(lines, l => Assert.True(l.Length <= 256));
        Assert.Equal(
            string.Join(';', items),
            string.Join(';', lines.Skip(1).Select(l => l[(l.IndexOf(" data=", StringComparison.Ordinal) + 6)..])));
        Assert.All(
            lines.Skip(1),
            l => Assert.True(l[(l.IndexOf(" data=", StringComparison.Ordinal) + 6)..].Length <= 200));
    }

    [Fact]
    public void ABlankLineOfAFileIsKeptAsAnEmptyItemAndTrailingOnesAreDropped()
    {
        var lines = InstanceProtocol.MapStageLines("version=3\n[pins]\n\n[fn.pwm0]\nkind=pwm\n\n");
        Assert.Equal(
            ["map stage count=1", "map stage row=0 of=1 data=version=3;[pins];;[fn.pwm0];kind=pwm"],
            lines);
    }

    [Theory]
    [InlineData("")]
    [InlineData(";;\n ")]
    public void AnEmptyDraftIsRefused(string draft) =>
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => InstanceProtocol.MapStageLines(draft));

    [Fact]
    public void AnItemOverTheRowLimitOrWithAControlCharacterIsRefusedBeforeAnythingIsSent()
    {
        var device = new ScriptedDevice(_ => ["OK"]);
        using var conn = device.Connect();

        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => conn.MapStage("version=3;" + new string('x', 201)));
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => conn.MapStage("version=3;a\u0001b"));
        Assert.Empty(device.Commands());
    }

    [Fact]
    public void AStageRowOverTheLineLimitIsRefusedAndNothingIsSent()
    {
        var device = new ScriptedDevice(_ => ["OK"]);
        using var conn = device.Connect();

        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument,
            () => conn.MapStageRow(0, 1, "version=3;" + new string('x', 250)));
        Assert.Empty(device.Commands());
    }

    [Fact]
    public void MapStageSendsTheCountLineThenTheRowsAndNeverMapSet()
    {
        var device = new ScriptedDevice(_ => ["OK"]);
        using var conn = device.Connect();

        conn.MapStage("version=3;[pins];GP0=dir=in");

        Assert.Equal(
            ["map stage count=1", "map stage row=0 of=1 data=version=3;[pins];GP0=dir=in"],
            device.Commands());
        Assert.DoesNotContain(device.Commands(), c => c.StartsWith("map set", StringComparison.Ordinal));
    }

    [Fact]
    public void ARefusedRowStopsTheDraftAtOnceAndTheErrorKeepsItsLines()
    {
        var device = new ScriptedDevice(line =>
            line.StartsWith("map stage row=", StringComparison.Ordinal)
                ? ["ERR BAD_MAP syntax"]
                : ["OK"]);
        using var conn = device.Connect();

        var error = Assert.IsType<BadMapException>(
            Assert.ThrowsAny<SdkException>(() => conn.MapStage("version=3;nonsense")));
        Assert.Equal("syntax", error.Word);
        Assert.Equal(2, device.Commands().Count);
    }

    [Fact]
    public void MapCheckKeepsBothContinuationLinesOfANoResourceRefusalInOrder()
    {
        var device = new ScriptedDevice(line => line == "map check"
            ?
            [
                "ERR NO_RESOURCE count=2",
                "  fn=a resource=engine need=2 have=1 reason=program_space",
                "  fn=b resource=dma need=1 have=0 reason=no_channel",
            ]
            : null);
        using var conn = device.Connect();

        var error = Assert.IsType<NoResourceException>(
            Assert.ThrowsAny<SdkException>(() => conn.MapCheck()));

        Assert.Equal(["a", "b"], error.Details.Select(d => d.Get("fn")));
        Assert.Equal("dma", error.Details[1].Get("resource"));
    }

    [Fact]
    public void MapCheckAnOkWithIssuesIsAParseErrorAndAnEmptyOneIsAcceptance()
    {
        var device = new ScriptedDevice(line => line == "map check" ? ["OK count=0"] : null);
        using var conn = device.Connect();
        conn.MapCheck();

        var bad = new ScriptedDevice(line =>
            line == "map check" ? ["OK count=1", "  pin=7 owner=dio"] : null);
        using var other = bad.Connect();
        TestHelpers.AssertSdkThrows(ErrorCode.Parse, () => other.MapCheck());
    }

    [Fact]
    public void MapCommitReportsWhatHappenedToEachInstanceAndForceIsOnlyWhenAsked()
    {
        var device = new ScriptedDevice(line => line.StartsWith("map commit", StringComparison.Ordinal)
            ? ["OK count=2", "  fn=pwm0 state=added", "  fn=led state=unchanged"]
            : null);
        using var conn = device.Connect();

        var changes = conn.MapCommit();
        conn.MapCommit(force: true);

        Assert.Equal(
            [new MapChange("pwm0", FnChange.Added), new MapChange("led", FnChange.Unchanged)],
            changes);
        Assert.Equal(["map commit", "map commit force"], device.Commands());
    }

    [Fact]
    public void ARunningInstanceTheDraftChangesIsABusyErrorWithItsId()
    {
        var response = GoldenText.Response("map-v3", "map commit");
        Assert.NotEmpty(response);
        var device = new ScriptedDevice(line => line == "map commit" ? ["ERR BUSY fn=servo0"] : null);
        using var conn = device.Connect();

        var error = Assert.IsType<BusyException>(
            Assert.ThrowsAny<SdkException>(() => conn.MapCommit()));

        Assert.Equal("servo0", error.Function);
        Assert.Null(error.Free);
        Assert.Equal(ErrorCode.Busy, error.Code);
    }

    [Fact]
    public void ACommitRowWithAnUnknownStateIsAParseError() =>
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse,
            () => InstanceProtocol.ParseMapCommit("count=1", ["  fn=a state=exploded"]));
}

public class PinFunctionTests
{
    [Fact]
    public void PwmSetWritesOnlyTheKeysThatAreSetAndTheLevelsAreExclusive()
    {
        Assert.Equal(
            "pwm set led0 freq_hz=1000 duty_pct=50",
            InstanceProtocol.PwmSetCommand(
                "led0", new PwmSet { FreqHz = 1000, Level = new PwmLevel.DutyPct(50) }));
        Assert.Equal(
            "pwm set led0 pulse_us=1500.5",
            InstanceProtocol.PwmSetCommand("led0", new PwmSet { Level = new PwmLevel.PulseUs(1500.5) }));
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => InstanceProtocol.PwmSetCommand("led0", new PwmSet()));
    }

    [Fact]
    public void PwmSetReadsTheAnswerIntoNamedFields()
    {
        var answer = InstanceProtocol.ParsePwmSet(
            GoldenText.Response("pfn-pwm", "pwm set led0 freq_hz=1000 duty_pct=50")[0]["OK ".Length..]);
        Assert.Equal(50.0, answer.Requested);
        Assert.Equal(1000.0, answer.FreqHz, 3);
        Assert.True(answer.Steps > 0 && answer.StepNs > 0);
    }

    [Fact]
    public void ServoCommandsPickTheUnitOfTheKeyThatIsGiven()
    {
        Assert.Equal(
            "servo set s0 angle_deg=90",
            InstanceProtocol.ServoSetCommand("s0", new ServoTarget.AngleDeg(90)));
        Assert.Equal(
            "servo move s0 pulse_us=1500 speed_us_per_s=100",
            InstanceProtocol.ServoMoveCommand(
                "s0", new ServoTarget.PulseUs(1500), new ServoSpeed.UsPerS(100)));
        Assert.Equal(
            "servo move s0 angle_deg=10 speed_deg_per_s=45.5",
            InstanceProtocol.ServoMoveCommand(
                "s0", new ServoTarget.AngleDeg(10), new ServoSpeed.DegPerS(45.5)));
    }

    [Fact]
    public void ServoSetCarriesThePulseWidthOnlyWhenTheDeviceAddsIt()
    {
        var withPulse = InstanceProtocol.ParseServoSet("requested=90 actual=90 error=0 pulse_us=1500");
        Assert.Equal(1500.0, withPulse.PulseUs);
        Assert.Null(InstanceProtocol.ParseServoSet("requested=1500 actual=1500 error=0").PulseUs);
    }

    [Fact]
    public void ClkSetKeepsADecimalActualAsADecimal()
    {
        var answer = InstanceProtocol.ParseClkSet(
            "requested=32768 actual=32765.4 error_ppm=-79.1 jitter_cycles=3");
        Assert.Equal(32765.4, answer.Actual);
        Assert.Equal(-79.1, answer.ErrorPpm);
        Assert.Equal(3u, answer.JitterCycles);
    }

    [Fact]
    public void ClkCommandsRefuseAnEmptySetAndWritePhasesInOrder()
    {
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => InstanceProtocol.ClkSetCommand("c0", new ClkSet()));
        Assert.Equal(
            "clk set c0 freq_hz=0.5 duty_pct=25 mode=fractional",
            InstanceProtocol.ClkSetCommand(
                "c0", new ClkSet { FreqHz = 0.5, DutyPct = 25, Mode = ClkMode.Fractional }));
        Assert.Equal(
            "clk start c0,c1 pulses=7 phase_deg=0,90.5",
            InstanceProtocol.ClkStartCommand(
                ["c0", "c1"], new ClkStart { Pulses = 7, PhaseDeg = [0, 90.5] }));
        Assert.Equal("clk start c0", InstanceProtocol.ClkStartCommand(["c0"], new ClkStart()));
    }

    [Fact]
    public void RunStatesReadTheFlagAndTheValue()
    {
        Assert.Equal(new RunState(true, 12.5), InstanceProtocol.ParsePwmState("running=1 actual=12.5"));
        Assert.Equal(new RunState(false, 0), InstanceProtocol.ParseClkState("running=0 actual=0"));
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => InstanceProtocol.ParseServoState("running=2 actual=0"));
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => InstanceProtocol.ParseServoState("running=1 actual=1e3"));
    }

    [Fact]
    public void ShiftCfgWritesTheKeysThatAreSetInTheOrderOfTheProtocol()
    {
        var cfg = new ShiftCfg
        {
            Bits = 16,
            BitOrder = ShiftBitOrder.LsbFirst,
            ClkIdle = ClockIdle.High,
            SampleEdge = SampleEdge.Falling,
            ClkFreqHz = 1000000,
            Preload = true,
            LatchPolarity = ActiveLevel.ActiveHigh,
            LatchWidthCycles = 4,
            LatchToClockCycles = 2,
            LatchMode = LatchMode.LevelTransparent,
            OePolarity = ActiveLevel.ActiveLow,
            ClearPolarity = ActiveLevel.ActiveLow,
        };
        Assert.Equal(
            "shift cfg r0 bits=16 bit_order=lsb_first clk_idle=high sample_edge=falling "
                + "clk_freq_hz=1000000 preload=true latch_polarity=active_high "
                + "latch_width_cycles=4 latch_to_clock_cycles=2 latch_mode=level_transparent "
                + "oe_polarity=active_low clear_polarity=active_low",
            InstanceProtocol.ShiftCfgCommand("r0", cfg));
        Assert.Equal("shift cfg r0", InstanceProtocol.ShiftCfgCommand("r0", new ShiftCfg()));
    }

    [Fact]
    public void ShiftCfgAnswerKeepsTheOutputOnlyKeysOptional()
    {
        var input = InstanceProtocol.ParseShiftConfig(
            "bits=16 bit_order=msb_first clk_idle=low sample_edge=rising clk_freq_hz=1000000 "
            + "actual_hz=1000000 preload=false latch_polarity=active_low latch_width_cycles=4 "
            + "latch_to_clock_cycles=2");
        Assert.Equal((ushort)16, input.Bits);
        Assert.Null(input.LatchMode);
        Assert.Null(input.OePolarity);
        var output = InstanceProtocol.ParseShiftConfig(
            "bits=8 bit_order=msb_first clk_idle=low sample_edge=rising clk_freq_hz=100 "
            + "actual_hz=100 preload=true latch_polarity=active_high latch_width_cycles=1 "
            + "latch_to_clock_cycles=1 latch_mode=pulse_after oe_polarity=active_low "
            + "clear_polarity=active_high");
        Assert.Equal(LatchMode.PulseAfter, output.LatchMode);
        Assert.Equal(ActiveLevel.ActiveLow, output.OePolarity);
        Assert.Equal(ActiveLevel.ActiveHigh, output.ClearPolarity);
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse,
            () => InstanceProtocol.ParseShiftConfig(
                "bits=8 bit_order=sideways clk_idle=low sample_edge=rising clk_freq_hz=1 actual_hz=1 "
                + "preload=true latch_polarity=active_high latch_width_cycles=1 latch_to_clock_cycles=1"));
    }

    [Fact]
    public void A512BitShiftValueIsReturnedWholeAndSentBack()
    {
        var response = GoldenText.Response("pfn-shift", "shift get keys1");
        var value = InstanceProtocol.ParseShiftValue(response[0]["OK ".Length..]);
        Assert.Equal((ushort)512, value.Bits);
        Assert.Equal(64, value.Value.Length);
        Assert.Equal(0xAB, value.Value[0]);
        Assert.Equal(0xFF, value.Value[^1]);
        Assert.False(value.Shadow);
        var command = InstanceProtocol.ShiftSetCommand("keys1", 512, value.Value);
        Assert.StartsWith("shift set keys1 bits=512 value=0xABCD", command, StringComparison.Ordinal);
        Assert.EndsWith("FF", command, StringComparison.Ordinal);
        Assert.Equal(value.Value, InstanceProtocol.ParseHexWord("v", command[(command.IndexOf("value=", StringComparison.Ordinal) + 6)..]));
    }

    [Fact]
    public void AShadowAnswerIsMarkedAndAnOddDigitCountIsPadded()
    {
        var shadow = InstanceProtocol.ParseShiftValue("bits=12 value=0xABC source=shadow");
        Assert.True(shadow.Shadow);
        Assert.Equal<byte[]>([0x0A, 0xBC], shadow.Value);
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => InstanceProtocol.ParseShiftValue("bits=12 value=0xABC source=pins"));
    }

    [Fact]
    public void ShiftSetMatchesTheCrossLanguageTable()
    {
        // sdk/conformance/shift-set.json is shared with the Rust, TypeScript and Python
        // SDK tests: the same width and bytes make the same line.
        var file = Path.GetFullPath(
            Path.Combine(GoldenCorpus.Directory, "..", "..", "sdk", "conformance", "shift-set.json"));
        using var doc = System.Text.Json.JsonDocument.Parse(File.ReadAllText(file));
        var cases = doc.RootElement.GetProperty("cases").EnumerateArray().ToList();
        Assert.NotEmpty(cases);
        foreach (var c in cases)
        {
            ushort? bits = c.GetProperty("bits").ValueKind == System.Text.Json.JsonValueKind.Null
                ? null
                : c.GetProperty("bits").GetUInt16();
            var value = Convert.FromHexString(c.GetProperty("value").GetString()!);
            Assert.Equal(
                c.GetProperty("command").GetString(),
                InstanceProtocol.ShiftSetCommand("sh0", bits, value));
        }
    }

    [Fact]
    public void ShiftStartAndSetWriteOnlyWhatIsSet()
    {
        Assert.Equal(
            "shift start r0 period_us=1000 notify_on_change=true stable_reads=3",
            InstanceProtocol.ShiftStartCommand(
                "r0",
                new ShiftStart { PeriodUs = 1000, NotifyOnChange = true, StableReads = 3 }));
        Assert.Equal("shift start r0", InstanceProtocol.ShiftStartCommand("r0", new ShiftStart()));
        Assert.Equal("shift set r0 value=0x00AB", InstanceProtocol.ShiftSetCommand("r0", null, [0x00, 0xAB]));
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => InstanceProtocol.ShiftSetCommand("r0", null, []));
    }

    [Fact]
    public void ShiftReadReturnsTheSamplesTheOverflowAndTheHardwareFault()
    {
        var read = InstanceProtocol.ParseShiftRead(
            "count=2 overflow=3 fault=hw",
            ["  bits=16 value=0xABCD t=1000 k=1", "  bits=16 value=0xABCE t=2000 k=2"]);
        Assert.Equal(3u, read.Overflow);
        Assert.True(read.FaultHw);
        Assert.Equal([1000ul, 2000ul], read.Samples.Select(s => s.Ticks));
        Assert.Equal([1ul, 2ul], read.Samples.Select(s => s.Period));
        Assert.Equal<byte[]>([0xAB, 0xCD], read.Samples[0].Value);
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => InstanceProtocol.ParseShiftRead("count=1 overflow=0", []));
        TestHelpers.AssertSdkThrows(
            ErrorCode.Parse, () => InstanceProtocol.ParseShiftRead("count=0 overflow=0 fault=sw", []));
    }

    [Fact]
    public void ADeviceErrorWithAnFnDatumKeepsTheIdOnEveryInstanceCommand()
    {
        var device = new ScriptedDevice(line => line == "pwm state ghost" ? ["ERR BAD_PARAM fn=ghost"] : null);
        using var conn = device.Connect();

        var error = Assert.IsType<BadParamException>(
            Assert.ThrowsAny<SdkException>(() => conn.PwmState("ghost")));

        Assert.Equal("ghost", error.Function);
        Assert.Equal(ErrorCode.BadParam, error.Code);
    }

    [Fact]
    public void AnInvalidIdIsRefusedBeforeAnythingIsSent()
    {
        var device = new ScriptedDevice(_ => ["OK"]);
        using var conn = device.Connect();

        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => conn.PwmState("a b"));
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => conn.PwmStart([]));
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument, () => conn.ShiftStop(""));
        TestHelpers.AssertSdkThrows(
            ErrorCode.InvalidArgument, () => conn.PwmSet("p0", new PwmSet()));
        Assert.Empty(device.Commands());
    }

    [Fact]
    public void TheConnectionMethodsSendWhatTheBuildersBuildAndParseTheAnswer()
    {
        var device = new ScriptedDevice(line => line switch
        {
            "pwm state p0" => ["OK running=1 actual=25"],
            "clk set c0 freq_hz=32768" => ["OK requested=32768 actual=32765.4 error_ppm=-79.1 jitter_cycles=0"],
            "servo start s0,s1" => ["OK"],
            "shift stop r0" => ["OK"],
            _ => null,
        });
        using var conn = device.Connect();

        Assert.Equal(new RunState(true, 25), conn.PwmState("p0"));
        Assert.Equal(32765.4, conn.ClkSet("c0", new ClkSet { FreqHz = 32768 }).Actual);
        conn.ServoStart(["s0", "s1"]);
        conn.ShiftStop("r0");
        Assert.Equal(4, device.Commands().Count);
    }

    [Fact]
    public void TheResultFormOfAnInstanceCommandCarriesTheTypedError()
    {
        var device = new ScriptedDevice(line => line == "pwm state p0" ? ["ERR BUSY fn=p0"] : null);
        using var conn = device.Connect();

        var result = conn.Try(c => c.PwmState("p0"));

        Assert.False(result.IsOk);
        Assert.Equal("p0", Assert.IsType<BusyException>(result.Error).Function);
    }
}
