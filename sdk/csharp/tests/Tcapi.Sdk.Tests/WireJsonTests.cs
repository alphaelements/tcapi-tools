using Xunit;

namespace Tcapi.Sdk.Tests;

// Wire-format JSON identity (docs/sdk-api-design.md section 6): snake_case
// keys, lowercase string enums, explicit nulls, decimal integers.

public class WireJsonTests
{
    [Fact]
    public void DeviceInfoNullsAreExplicit()
    {
        var info = new DeviceInfo(
            Uid: "AABBCCDD11223344", DeviceNumber: null, Port: "/dev/ttyACM0",
            Version: null);
        Assert.Equal(
            "{\"uid\":\"AABBCCDD11223344\",\"device_number\":null,"
                + "\"port\":\"/dev/ttyACM0\",\"version\":null}",
            WireJson.Serialize(info));
    }

    [Fact]
    public void TimestampEventHasTicksAndATimeKindAndNothingDerived()
    {
        var ev = new TimestampEvent(Inputs: 1, Ticks: 150_000, Kind: TimeKind.Global);
        Assert.Equal(
            "{\"inputs\":1,\"ticks\":150000,\"kind\":\"global\"}",
            WireJson.Serialize(ev));
    }

    [Fact]
    public void ATimeBeyond2To53IsTheExactJsonNumber()
    {
        var ev = new TimestampEvent(Inputs: 1, Ticks: ulong.MaxValue, Kind: TimeKind.Local);
        var json = WireJson.Serialize(ev);
        Assert.Equal("{\"inputs\":1,\"ticks\":18446744073709551615,\"kind\":\"local\"}", json);
        Assert.Equal(ev, WireJson.Deserialize<TimestampEvent>(json));
    }

    [Fact]
    public void EventBlocksAndLossesHaveTheRustSdksKeys()
    {
        var block = new EventBlock(
            Seq: 3, Stall: false, End: true, Lost: 5, Kind: TimeKind.Holdover,
            Events: [new InputEvent(9, 0x0c000000)]);
        var json = WireJson.Serialize(block);
        Assert.Equal(
            "{\"seq\":3,\"stall\":false,\"end\":true,\"lost\":5,\"kind\":\"holdover\","
                + "\"events\":[{\"ticks\":9,\"inputs\":201326592}]}",
            json);
        Assert.Equal(block, WireJson.Deserialize<EventBlock>(json));
        Assert.Equal(
            "{\"expected\":5,\"got\":9,\"missing\":4,\"stream\":\"inputs\"}",
            WireJson.Serialize(new SeqGapLoss(5, 9, 4)));
        Assert.Equal(
            "{\"reason\":\"x\",\"stream\":null}", WireJson.Serialize(new CorruptLoss("x")));
        Assert.Equal(
            "{\"reason\":\"x\",\"stream\":\"shift\"}",
            WireJson.Serialize(new CorruptLoss("x", BlockStream.Shift)));
        Assert.Equal(
            "{\"pushes\":2,\"events\":7}", WireJson.Serialize(new OverflowLoss(2, 7)));
    }

    [Fact]
    public void SyncStatusKeys()
    {
        var status = new SyncStatus(
            State: SyncServo.Locked, Generation: 1, FreqPpm: 0.5, ResidualTick: -3,
            HoldoverMs: 0, PeriodTick: 150000, SeenTick: 150000,
            Start: new SyncStart(SyncStartState.Dropped, StartDropReason.Past));
        var json = WireJson.Serialize(status);
        Assert.Equal(
            "{\"state\":\"locked\",\"generation\":1,\"freq_ppm\":0.5,\"residual_tick\":-3,"
                + "\"holdover_ms\":0,\"period_tick\":150000,\"seen_tick\":150000,"
                + "\"start\":{\"state\":\"dropped\",\"reason\":\"past\"}}",
            json);
        Assert.Equal(status, WireJson.Deserialize<SyncStatus>(json));
    }

    [Fact]
    public void MapViewKeys()
    {
        var json = WireJson.Serialize(new MapView(PinMap.Default, 2));
        Assert.StartsWith("{\"pins\":{\"flags\":0,", json, StringComparison.Ordinal);
        Assert.EndsWith(",\"fn_count\":2}", json, StringComparison.Ordinal);
    }

    [Fact]
    public void EnumsSerializeAsLowercaseStrings()
    {
        var status = new PatternStatus(PatternState.Running, Step: 5, Loops: 3, Total: 40);
        Assert.Equal(
            "{\"state\":\"running\",\"step\":5,\"loops\":3,\"total\":40}",
            WireJson.Serialize(status));
        Assert.Equal("\"pattern_refused\"", WireJson.Serialize(StartDropReason.PatternRefused));
        Assert.Equal("\"holdover\"", WireJson.Serialize(TimeKind.Holdover));
        Assert.Equal("\"acquiring\"", WireJson.Serialize(SyncServo.Acquiring));
        Assert.Equal("\"both\"", WireJson.Serialize(EdgeMode.Both));
        Assert.Equal("\"loop\"", WireJson.Serialize(PatternMode.Loop));
    }

    [Fact]
    public void CapabilitiesKeysAndHelpers()
    {
        var caps = new Capabilities(
            Dio: 25, Out: 2, In: 23, TickHz: 150_000_000, PatternTickHz: 5_000_000,
            PatternMax: 256, Ring: 16384, SyncPeriodMin: 1000, SyncPeriodMax: 1_500_000_000,
            Features: 0x1ff, Evbuf: 16384, WarpMax: 1_500_000_000);
        var json = WireJson.Serialize(caps);
        Assert.Equal(
            "{\"dio\":25,\"out\":2,\"in\":23,\"tick_hz\":150000000,"
                + "\"pattern_tick_hz\":5000000,\"pattern_max\":256,\"ring\":16384,"
                + "\"sync_period_min\":1000,\"sync_period_max\":1500000000,\"features\":511,"
                + "\"evbuf\":16384,\"warp_max\":1500000000}",
            json);
        Assert.DoesNotContain("has_sync", json);
        Assert.Equal(caps, WireJson.Deserialize<Capabilities>(json));
    }

    [Fact]
    public void PinMapMatchesTheDocumentedExample()
    {
        // docs/sdk-api-design.md section 6, the `map get` result.
        const string json =
            "{\"flags\":0,\"direction\":15,\"pull_up\":240,\"pull_down\":209714944,"
            + "\"out_default\":5,\"out_polarity\":8,\"in_polarity\":256,\"edge\":209715184}";
        Assert.Equal(json, WireJson.Serialize(PinMapTests.DocMap));
        Assert.Equal(PinMapTests.DocMap, WireJson.Deserialize<PinMap>(json));
    }

    [Fact]
    public void PatternStepAndIoStateKeys()
    {
        Assert.Equal(
            "{\"out_bits\":1,\"hold_ticks\":5}", WireJson.Serialize(new PatternStep(1, 5)));
        Assert.Equal("{\"inputs\":3,\"outputs\":4}", WireJson.Serialize(new IoState(3, 4)));
        Assert.Equal(
            "{\"armed\":true,\"pending\":2,\"overflow\":false,\"maxused\":9}",
            WireJson.Serialize(new TsStatus(true, 2, false, 9)));
    }

    [Fact]
    public void TimestampResultOfTheGoldenTranscript()
    {
        // The `ts get` result of the golden sync timestamp transcript: one event,
        // global time (k=1).
        const string json =
            "{\"events\":[{\"inputs\":1,\"ticks\":9000000,\"kind\":\"global\"}],"
            + "\"overflow\":false}";
        var response = GoldenCorpus
            .Case("sync", "events carry global time, k=1, once the servo is locked").Steps
            .Last(s => s.Text.StartsWith("ts get", StringComparison.Ordinal)).Response;
        var (_, overflow) = Protocol.ParseTsGetHeader(response[0][3..]);
        var parsed = new TimestampResult(
            response.Skip(1).Select(Protocol.ParseTsEventLine).ToList(), overflow);

        Assert.Equal(json, WireJson.Serialize(parsed));
        var restored = WireJson.Deserialize<TimestampResult>(json);
        Assert.Equal(parsed.Events.ToList(), restored.Events.ToList());
    }

    [Fact]
    public void RoundTrip()
    {
        var original = new TimestampResult(
            Events:
            [
                new TimestampEvent(5, 1000, TimeKind.Local),
                new TimestampEvent(10, 2000, TimeKind.Holdover),
            ],
            Overflow: true);
        var restored = WireJson.Deserialize<TimestampResult>(WireJson.Serialize(original));
        Assert.Equal(original.Overflow, restored.Overflow);
        Assert.Equal(original.Events.ToList(), restored.Events.ToList());
    }

    [Fact]
    [Trait("Category", "Negative")]
    public void InvalidJsonIsParseError()
    {
        TestHelpers.AssertSdkThrows(ErrorCode.Parse,
            () => WireJson.Deserialize<DeviceInfo>("{nope"));
        TestHelpers.AssertSdkThrows(ErrorCode.Parse,
            () => WireJson.Deserialize<DeviceInfo>("null"));
    }

    [Fact]
    [Trait("Category", "Negative")]
    public void UnregisteredTypeIsRejectedNotReflected()
    {
        // Source generation only knows the wire types; an unknown type must
        // fail loudly instead of silently falling back to reflection.
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument,
            () => WireJson.Serialize(new Uri("http://example.invalid/")));
        TestHelpers.AssertSdkThrows(ErrorCode.InvalidArgument,
            () => WireJson.Deserialize<Version>("{}"));
    }
}
