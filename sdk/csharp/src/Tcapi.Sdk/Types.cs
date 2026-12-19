using System.Globalization;
using System.Text.Json.Serialization;

namespace Tcapi.Sdk;

// v2 data types and the channel / pin convention (docs/sdk-api-design.md
// section 2, protocol-reference.md section 10). Mirrors the Rust reference
// implementation (sdk/rust/src/types.rs). Serialize via WireJson to get the
// snake_case wire format (docs/sdk-api-design.md section 6).

/// <summary>Protocol constants and the channel / pin helpers. Every bit mask
/// the SDK sends or returns is a <b>physical GP bit position</b>; logical
/// channels ch0-ch24 are a display concept. Applications convert with these
/// helpers and never re-implement the bit arithmetic.</summary>
public static class Pins
{
    /// <summary>The only protocol version this SDK speaks (<c>version</c>
    /// reports <c>proto=2</c>).</summary>
    public const byte ProtoVersion = 2;

    /// <summary>Number of DIO channels (ch0-ch24).</summary>
    public const byte DioChannels = 25;

    /// <summary>Bit mask of the DIO pins: GP0-GP22, GP26, GP27. GP23, GP24,
    /// GP25 and GP28 are not DIO and are always 0 in every mask.</summary>
    public const uint ValidDioMask = 0x0C7F_FFFF;

    /// <summary>Pattern tick: one <c>hold_ticks</c> unit in nanoseconds.</summary>
    public const uint PatternTickNs = 200;

    /// <summary>Most bytes of draft text one <c>map stage</c> row carries
    /// (<c>data=</c>). With the <c>map stage row=&lt;i&gt; of=&lt;n&gt; data=</c> prefix a
    /// row stays far below the 256 byte line limit.</summary>
    public const int StageRowDataBytes = 200;

    /// <summary>First channel that is relocated past the unusable GP23-GP25
    /// (ch23 is GP26).</summary>
    private const byte FirstRelocatedCh = 23;

    /// <summary>GP pin of the first relocated channel.</summary>
    private const byte FirstRelocatedGp = 26;

    /// <summary>Last GP pin that carries a DIO channel (ch24).</summary>
    private const byte LastDioGp = 27;

    /// <summary>Physical GP pin of logical channel <paramref name="ch"/>
    /// (ch0-ch22 are GP0-GP22, ch23 is GP26, ch24 is GP27).</summary>
    public static byte ChToGp(byte ch)
    {
        if (ch < FirstRelocatedCh)
        {
            return ch;
        }

        if (ch < DioChannels)
        {
            return (byte)(ch - FirstRelocatedCh + FirstRelocatedGp);
        }

        throw new SdkException(
            ErrorCode.InvalidArgument,
            $"channel ch{ch} is out of range (ch0-ch{DioChannels - 1})");
    }

    /// <summary>Logical channel of physical GP pin <paramref name="gp"/>;
    /// fails for non-DIO pins (GP23-GP25, GP28 and above).</summary>
    public static byte GpToCh(byte gp)
    {
        if (gp < FirstRelocatedCh)
        {
            return gp;
        }

        if (gp is >= FirstRelocatedGp and <= LastDioGp)
        {
            return (byte)(gp - FirstRelocatedGp + FirstRelocatedCh);
        }

        throw new SdkException(ErrorCode.InvalidArgument, $"GP{gp} is not a DIO pin");
    }

    /// <summary>Display label for physical GP pin <paramref name="gp"/>,
    /// e.g. <c>GP26 (ch23)</c>.</summary>
    public static string PinLabel(byte gp) =>
        string.Create(CultureInfo.InvariantCulture, $"GP{gp} (ch{GpToCh(gp)})");

    /// <summary>Reject a mask that has bits outside <see cref="ValidDioMask"/>.</summary>
    public static void CheckDioMask(string name, uint mask)
    {
        if ((mask & ~ValidDioMask) != 0)
        {
            throw new SdkException(
                ErrorCode.InvalidArgument,
                $"{name} 0x{mask:x8} has bits outside the DIO pins (0x{ValidDioMask:x8})");
        }
    }
}

public sealed record DeviceInfo(
    string Uid,
    byte? DeviceNumber,
    string Port,
    string? Version
);

public sealed record VersionInfo(
    byte Major,
    byte Minor,
    byte Patch,
    byte ProtocolVersion
);

/// <summary>The nine feature bits of the <c>caps</c> <c>feat</c> field. A
/// host sends a command only when its bit is set (an older firmware answers
/// <c>UNKNOWN_CMD</c>); the SDK does not check the bit before every call, so
/// applications that must support older firmware call
/// <see cref="Connection.Caps"/> first and test <see cref="Capabilities.Has"/>.
/// The numeric value of a member is its bit mask.</summary>
[Flags]
public enum Feature : uint
{
    /// <summary>Bit 0: multi-device clock sync (<c>sync</c> commands).</summary>
    Sync = 0x01,

    /// <summary>Bit 1: reset commands (<c>reset</c> / <c>bootsel</c> /
    /// <c>pattern reset</c>).</summary>
    Reset = 0x02,

    /// <summary>Bit 2: watchdog and failsafe (<c>wdog</c>, <c>safety</c>,
    /// <c>failsafe clear</c>, <c>! FAILSAFE</c>).</summary>
    Wdog = 0x04,

    /// <summary>Bit 3: exclusive output groups (<c>excl set|clear|get</c>).</summary>
    Excl = 0x08,

    /// <summary>Bit 4: <c>outputs reset</c>.</summary>
    OutReset = 0x10,

    /// <summary>Bit 5: <c>rstinfo</c>.</summary>
    RstInfo = 0x20,

    /// <summary>Bit 6: <c>usbsafe</c>.</summary>
    UsbSafe = 0x40,

    /// <summary>Bit 7: <c>pads</c>.</summary>
    Pads = 0x80,

    /// <summary>Bit 8: <c>sync start_at</c>.</summary>
    StartAt = 0x100,
}

/// <summary>The set of defined <see cref="Feature"/> bits.</summary>
public static class FeatureBits
{
    /// <summary>The mask of every defined bit (<c>0x1ff</c>).</summary>
    public const uint Mask = 0x1ff;

    /// <summary>Every defined feature, in bit order.</summary>
    public static IReadOnlyList<Feature> All { get; } =
    [
        Feature.Sync,
        Feature.Reset,
        Feature.Wdog,
        Feature.Excl,
        Feature.OutReset,
        Feature.RstInfo,
        Feature.UsbSafe,
        Feature.Pads,
        Feature.StartAt,
    ];
}

/// <summary>Parsed <c>caps</c> response (<c>dio= out= in= tick_hz=
/// pattern_tick_hz= pattern= ring= sync_period_min= sync_period_max= feat=
/// evbuf= warp_max=</c>).</summary>
/// <param name="Dio">Number of DIO pins (25).</param>
/// <param name="Out">Pins currently configured as outputs.</param>
/// <param name="In">Pins currently configured as inputs.</param>
/// <param name="TickHz">Frequency of the device time base in Hz: the unit of
/// every time value (<c>ts get</c> <c>t=</c>, <c>sync</c> ticks, <c>! TS</c>
/// times). 150 MHz on the RP2350.</param>
/// <param name="PatternTickHz">Frequency of the pattern step clock in Hz
/// (<c>hold_ticks</c> unit).</param>
/// <param name="PatternMax">Maximum number of pattern steps (wire key <c>pattern</c>).</param>
/// <param name="Ring">Timestamp ring capacity in events.</param>
/// <param name="SyncPeriodMin">Shortest sync period the device accepts, in ticks.</param>
/// <param name="SyncPeriodMax">Longest sync period the device accepts, in ticks.</param>
/// <param name="Features">Feature bit mask (wire key <c>feat</c>, see <see cref="Feature"/>).</param>
/// <param name="Evbuf">Capacity of the device event buffer behind <c>subscribe on</c>, in events.</param>
/// <param name="WarpMax">Largest correction the sync servo applies to the local clock, in ticks.</param>
public sealed record Capabilities(
    byte Dio,
    byte Out,
    byte In,
    uint TickHz,
    uint PatternTickHz,
    ushort PatternMax,
    uint Ring,
    uint SyncPeriodMin,
    uint SyncPeriodMax,
    uint Features,
    uint Evbuf,
    uint WarpMax
)
{
    /// <summary>True if bit 0 of <see cref="Features"/> (sync capability) is set.</summary>
    [JsonIgnore]
    public bool HasSync => Has(Feature.Sync);

    /// <summary>True if bit 1 of <see cref="Features"/> (reset commands) is set.</summary>
    [JsonIgnore]
    public bool HasReset => Has(Feature.Reset);

    /// <summary>True if the bit of <paramref name="feature"/> is set.</summary>
    public bool Has(Feature feature) => (Features & (uint)feature) != 0;

    /// <summary>The defined features whose bit is set, in bit order (undefined
    /// bits are ignored).</summary>
    public IReadOnlyList<Feature> FeatureList() => FeatureBits.All.Where(Has).ToArray();
}

/// <summary>Parsed <c>state</c> response: physical GP bits, logical levels.</summary>
public sealed record IoState(
    uint Inputs,
    uint Outputs
);

/// <summary>Limits of the safety functions (docs/sdk-api-design.md, "Safety
/// types").</summary>
public static class SafetyLimits
{
    /// <summary>Smallest enabled watchdog timeout in milliseconds (<c>0</c> disables it).</summary>
    public const uint WdogMinMs = 100;

    /// <summary>Largest watchdog timeout in milliseconds.</summary>
    public const uint WdogMaxMs = 10000;

    /// <summary>Largest number of exclusive groups.</summary>
    public const int MaxExclusiveGroups = 16;
}

/// <summary>Cause of the failsafe latch (wire: <c>none</c> | <c>wdog</c> | <c>usb</c>).</summary>
public enum FailsafeCause
{
    /// <summary>The latch is not set.</summary>
    None,

    /// <summary>The watchdog tripped.</summary>
    Wdog,

    /// <summary>The USB link was lost with <c>usbsafe on</c>.</summary>
    Usb,
}

/// <summary>Parsed <c>safety</c> response: the volatile safety state of the
/// device.</summary>
/// <param name="WdogMs">Configured watchdog timeout in milliseconds, 0 = disabled.</param>
/// <param name="RemainingMs">Time left, rounded up, read before this command
/// restarted the timer; 0 when disabled or latched.</param>
/// <param name="Failsafe">The failsafe latch.</param>
/// <param name="Cause">The cause of the latch (the first cause is kept);
/// <see cref="FailsafeCause.None"/> exactly when <paramref name="Failsafe"/> is false.</param>
/// <param name="UsbSafe">The <c>usbsafe</c> setting (wire key <c>usbsafe</c>).</param>
/// <param name="Excl">Number of exclusive groups, 0-16.</param>
public sealed record SafetyState(
    uint WdogMs,
    uint RemainingMs,
    bool Failsafe,
    FailsafeCause Cause,
    [property: JsonPropertyName("usbsafe")] bool UsbSafe,
    byte Excl
);

/// <summary>Cause of the last restart (<c>rstinfo cause=</c>).</summary>
public enum ResetCause
{
    /// <summary>Power-on.</summary>
    Por,

    /// <summary>Hardware watchdog.</summary>
    Wdt,

    /// <summary>Software reset (including the <c>reset</c> command).</summary>
    Soft,

    /// <summary>Brown-out.</summary>
    Bor,

    /// <summary>Anything else.</summary>
    Other,
}

/// <summary>Parsed <c>rstinfo</c> response: the cause and time of the last restart.</summary>
/// <param name="Cause">Why the device restarted.</param>
/// <param name="UptimeMs">Milliseconds since the restart.</param>
/// <param name="Boot">A value that differs at every restart; a changed value
/// tells the host the device restarted and its safety settings must be
/// re-applied.</param>
public sealed record ResetInfo(ResetCause Cause, ulong UptimeMs, uint Boot);

/// <summary>Parsed <c>pads</c> response: the recorded outputs and the level read
/// back from the pads of the output pins, both logical. A difference means
/// something outside the device drives the pin.</summary>
public sealed record Pads(uint Out, uint Pad);

/// <summary>The declared safety settings of a <c>safety.toml</c>: what the
/// device must look like after <see cref="Connection.ApplySafety"/>. The
/// all-off <see cref="Default"/> is the content of a file with only
/// <c>version = 2</c>. Groups compare by value, in order.</summary>
/// <param name="WatchdogMs"><c>watchdog.timeout_ms</c>: 0 = disabled, otherwise 100-10000.</param>
/// <param name="UsbSafe"><c>usb.safe</c>: <c>usbsafe on</c> when true (wire key <c>usbsafe</c>).</param>
/// <param name="Groups">One pin mask per <c>[[exclusive]]</c>, in file order (at
/// most 16, each a subset of the DIO pins with at least 2 bits).</param>
public sealed record SafetyConfig(
    uint WatchdogMs,
    [property: JsonPropertyName("usbsafe")] bool UsbSafe,
    IReadOnlyList<uint> Groups
)
{
    /// <summary>Everything off: no watchdog, no usbsafe, no groups.</summary>
    public static SafetyConfig Default { get; } = new(0, false, []);

    /// <summary>The commands that make the device equal to this configuration,
    /// in the DD-16 order (config-files.md section 7): <c>excl set &lt;masks&gt;</c>
    /// (or <c>excl clear</c> when there are no groups), <c>usbsafe on|off</c>,
    /// <c>wdog &lt;ms&gt;</c>. <c>excl set</c> replaces all groups atomically, so
    /// <c>excl clear</c> is sent only when there are no groups and never before
    /// an <c>excl set</c>; the watchdog goes last so it cannot trip while the
    /// rest is still being sent. A value the device would refuse is an
    /// <see cref="ErrorCode.InvalidArgument"/> and nothing is produced.</summary>
    public IReadOnlyList<string> Commands() =>
    [
        Groups.Count == 0 ? "excl clear" : Protocol.ExclSetCommand(Groups),
        Protocol.UsbsafeCommand(UsbSafe),
        Protocol.WdogCommand(WatchdogMs),
    ];

    public bool Equals(SafetyConfig? other) =>
        other is not null
        && WatchdogMs == other.WatchdogMs
        && UsbSafe == other.UsbSafe
        && Groups.SequenceEqual(other.Groups);

    public override int GetHashCode()
    {
        var hash = new HashCode();
        hash.Add(WatchdogMs);
        hash.Add(UsbSafe);
        foreach (var group in Groups)
        {
            hash.Add(group);
        }

        return hash.ToHashCode();
    }
}

/// <summary>The digital I/O part of the pin map: eight fields, all masks
/// physical GP bits. Parsed from <c>map get</c> (<see cref="MapView"/>) and sent
/// as a <c>map stage</c> draft (<see cref="ToStageCommands"/>). Pins owned by a
/// function instance appear in none of the masks.</summary>
/// <param name="Flags">Reserved, must be 0.</param>
/// <param name="Direction">Key <c>dir</c>: 1 = output.</param>
/// <param name="PullUp">Key <c>pu</c>: pull-up (inputs only, exclusive with pull-down).</param>
/// <param name="PullDown">Key <c>pd</c>: pull-down (inputs only).</param>
/// <param name="OutDefault">Key <c>def</c>: initial output level (outputs only).</param>
/// <param name="OutPolarity">Key <c>opol</c>: output polarity inversion (outputs only).</param>
/// <param name="InPolarity">Key <c>ipol</c>: input polarity inversion (inputs only).</param>
/// <param name="Edge">Key <c>edge</c>: inputs watched for input events (<c>subscribe on</c>, <c>ts arm</c>).</param>
public sealed record PinMap(
    byte Flags,
    uint Direction,
    uint PullUp,
    uint PullDown,
    uint OutDefault,
    uint OutPolarity,
    uint InPolarity,
    uint Edge
)
{
    /// <summary>The map applied at power-up without a saved map: every DIO
    /// pin an input with pull-down and edge events enabled.</summary>
    public static PinMap Default { get; } = new(
        Flags: 0,
        Direction: 0,
        PullUp: 0,
        PullDown: Pins.ValidDioMask,
        OutDefault: 0,
        OutPolarity: 0,
        InPolarity: 0,
        Edge: Pins.ValidDioMask);

    /// <summary>Check every R-M1 rule, the same rules as the firmware
    /// (<c>BAD_MAP</c>). Throws <see cref="ErrorCode.InvalidArgument"/> naming
    /// the first violated field.</summary>
    public void Validate()
    {
        var outputs = Direction;
        var inputs = Pins.ValidDioMask & ~Direction;
        if (Flags != 0)
        {
            throw Invalid($"flags 0x{Flags:x2}: all bits are reserved and must be 0");
        }

        if ((Direction & ~Pins.ValidDioMask) != 0)
        {
            throw Invalid($"direction 0x{Direction:x8} has bits outside the DIO pins");
        }

        Subset("pull_up", PullUp, inputs, "DIO input pins");
        Subset("pull_down", PullDown, inputs, "DIO input pins");
        if ((PullUp & PullDown) != 0)
        {
            throw Invalid(
                $"pull_up & pull_down 0x{PullUp & PullDown:x8}: a pin cannot have both pulls");
        }

        Subset("out_default", OutDefault, outputs, "output pins");
        Subset("out_polarity", OutPolarity, outputs, "output pins");
        Subset("in_polarity", InPolarity, inputs, "DIO input pins");
        Subset("edge", Edge, inputs, "DIO input pins");
    }

    /// <summary>The <c>map stage</c> command lines that load this map as a
    /// draft (docs/20-pin-map.md section 8.2): <c>map stage count=&lt;n&gt;</c>
    /// followed by <c>map stage row=&lt;i&gt; of=&lt;n&gt; data=&lt;items&gt;</c> lines,
    /// each row at most <see cref="Pins.StageRowDataBytes"/> bytes of data (the
    /// same row breaks as the firmware's own transcripts). Every DIO pin is
    /// stated, so the draft equals this map and has no function instances.
    /// Validates first, so an invalid map is never encoded.</summary>
    public IReadOnlyList<string> ToStageCommands() => StageLines(DraftItems());

    /// <summary>The draft that states this map, as the text
    /// <see cref="Connection.MapStage"/> takes (<c>version=3;[pins];GP0=...;...</c>,
    /// items separated by <c>;</c>). Every DIO pin is stated and no function
    /// instance, so staging, checking and committing it replaces the whole map with
    /// this one; a function instance the device runs is then removed (or refused
    /// with <c>ERR BUSY</c>). Validates first, so an invalid map is never
    /// encoded.</summary>
    public string ToDraft() => string.Join(';', DraftItems());

    private List<string> DraftItems()
    {
        Validate();
        var items = new List<string> { "version=3", "[pins]" };
        for (var gp = 0; gp < 32; gp++)
        {
            var bit = 1u << gp;
            if ((Pins.ValidDioMask & bit) == 0)
            {
                continue;
            }

            if ((Direction & bit) != 0)
            {
                items.Add(
                    $"GP{gp}=dir=out,def={Bool(OutDefault, bit)},invert={Bool(OutPolarity, bit)}");
            }
            else
            {
                var pull = (PullUp & bit) != 0 ? "up" : (PullDown & bit) != 0 ? "down" : "none";
                items.Add(
                    $"GP{gp}=dir=in,pull={pull},invert={Bool(InPolarity, bit)},edge={Bool(Edge, bit)}");
            }
        }

        return items;
    }

    /// <summary>Most bytes of one draft item (<c>map stage</c> splits drafts at items).</summary>
    internal const int StageItemMaxBytes = Pins.StageRowDataBytes;

    /// <summary>The <c>map stage</c> lines (the <c>count=</c> line, then the rows) for the
    /// draft items. Greedy rows: an item never straddles a row and a row's data stays
    /// within <see cref="Pins.StageRowDataBytes"/>, which is also what the firmware's own
    /// transcripts do. An item longer than a row still gets a row of its own; the caller
    /// refuses such items first.</summary>
    internal static IReadOnlyList<string> StageLines(IReadOnlyList<string> items)
    {
        var rows = new List<string>();
        foreach (var item in items)
        {
            if (rows.Count > 0 && rows[^1].Length + 1 + item.Length <= Pins.StageRowDataBytes)
            {
                rows[^1] += ";" + item;
            }
            else
            {
                rows.Add(item);
            }
        }

        var lines = new List<string>
        {
            string.Create(CultureInfo.InvariantCulture, $"map stage count={rows.Count}"),
        };
        for (var i = 0; i < rows.Count; i++)
        {
            lines.Add(string.Create(
                CultureInfo.InvariantCulture,
                $"map stage row={i} of={rows.Count} data={rows[i]}"));
        }

        return lines;
    }

    private static string Bool(uint mask, uint bit) => (mask & bit) != 0 ? "true" : "false";

    private static void Subset(string name, uint value, uint allowed, string what)
    {
        if ((value & ~allowed) != 0)
        {
            throw Invalid($"{name} 0x{value:x8} has bits that are not {what}");
        }
    }

    private static SdkException Invalid(string message) =>
        new(ErrorCode.InvalidArgument, message);
}

/// <summary><c>map get</c> response: the digital I/O map and the number of
/// function instances (<c>OK v=3 fn_count=&lt;n&gt; flags=0x00 dir=... edge=...</c>).</summary>
/// <param name="Pins">The digital I/O part. Valid (R-M1) or the response is refused.</param>
/// <param name="FnCount">Number of function instances in the active map.</param>
public sealed record MapView(PinMap Pins, ushort FnCount);

/// <summary>One pattern step: output levels held for
/// <see cref="HoldTicks"/> pattern ticks.</summary>
/// <param name="OutBits">Logical output levels (physical GP bits, subset of the direction mask).</param>
/// <param name="HoldTicks">Hold time in pattern ticks of <see cref="Pins.PatternTickNs"/> ns; at least 1.</param>
public sealed record PatternStep(
    uint OutBits,
    uint HoldTicks
)
{
    /// <summary>Check host-side limits: DIO bits only, non-zero hold.</summary>
    public void Validate()
    {
        Pins.CheckDioMask("out_bits", OutBits);
        if (HoldTicks == 0)
        {
            throw new SdkException(ErrorCode.InvalidArgument, "hold_ticks must be at least 1");
        }
    }

    /// <summary>Text form for <c>pattern add</c>: <c>&lt;out_bits&gt;:&lt;hold_ticks&gt;</c>,
    /// e.g. <c>0x1:5</c>.</summary>
    public string ToText()
    {
        Validate();
        return string.Create(CultureInfo.InvariantCulture, $"0x{OutBits:x}:{HoldTicks}");
    }

    /// <summary>Hold time in nanoseconds (the tick part only; the fixed ~133 ns
    /// PIO overhead of each step is not included).</summary>
    public ulong HoldNs() => HoldTicks * (ulong)Pins.PatternTickNs;

    /// <summary>Convert a hold time in nanoseconds to pattern ticks. Only
    /// exact multiples of <see cref="Pins.PatternTickNs"/> are accepted (never
    /// rounded); the result must be between 1 and <see cref="uint.MaxValue"/> ticks.</summary>
    public static uint HoldTicksFromNs(ulong ns)
    {
        if (ns % Pins.PatternTickNs != 0)
        {
            throw new SdkException(
                ErrorCode.InvalidArgument,
                $"{ns} ns is not a multiple of the {Pins.PatternTickNs} ns pattern tick");
        }

        var ticks = ns / Pins.PatternTickNs;
        if (ticks == 0)
        {
            throw new SdkException(
                ErrorCode.InvalidArgument, "hold time must be at least one tick");
        }

        if (ticks > uint.MaxValue)
        {
            throw new SdkException(
                ErrorCode.InvalidArgument, $"{ns} ns exceeds the u32 tick range");
        }

        return (uint)ticks;
    }
}

public enum PatternMode
{
    Once,
    Loop,
}

public enum PatternState
{
    Idle,
    /// <summary>Pattern data loaded but not started.</summary>
    Loaded,
    Running,
    Done,
}

/// <summary>Parsed <c>pattern status</c> response.</summary>
/// <param name="State">Engine state.</param>
/// <param name="Step">Step being output while running, else 0.</param>
/// <param name="Loops">Completed passes.</param>
/// <param name="Total">Steps in the pattern buffer.</param>
public sealed record PatternStatus(
    PatternState State,
    ushort Step,
    ushort Loops,
    ushort Total
);

public enum EdgeMode
{
    Rising,
    Falling,
    Both,
}

/// <summary>Parsed <c>ts status</c> response.</summary>
/// <param name="Armed">The recorder is armed.</param>
/// <param name="Pending">Events waiting in the device ring.</param>
/// <param name="Overflow">The ring overflowed since the last <c>ts get</c>.</param>
/// <param name="Maxused">Peak number of events held in the device event buffer.</param>
public sealed record TsStatus(
    bool Armed,
    uint Pending,
    bool Overflow,
    uint Maxused
);

/// <summary>Which time base a timestamp is on (<c>k=</c> of <c>ts get</c>,
/// <c>time_kind</c> of a <c>! TS</c> block). The numeric value is the wire code.</summary>
public enum TimeKind : byte
{
    /// <summary>The device's own tick counter (<c>k=0</c>): not synchronised.</summary>
    Local = 0,

    /// <summary>The time base of the sync master, servo locked (<c>k=1</c>).</summary>
    Global = 1,

    /// <summary>The time base of the sync master, servo in holdover (<c>k=2</c>).</summary>
    Holdover = 2,
}

/// <summary>One captured edge of <c>ts get</c>:
/// <c>in=&lt;inputs&gt; t=&lt;ticks&gt; k=&lt;kind&gt;</c>.</summary>
/// <param name="Inputs">Logical levels of the armed pins, other bits 0.</param>
/// <param name="Ticks">64-bit time in device ticks (<see cref="Capabilities.TickHz"/> per second).</param>
/// <param name="Kind">The time base <paramref name="Ticks"/> is on.</param>
public sealed record TimestampEvent(
    uint Inputs,
    ulong Ticks,
    TimeKind Kind
);

/// <summary>Result of <c>ts get</c>.</summary>
/// <param name="Events">Captured events, oldest first.</param>
/// <param name="Overflow">The ring overwrote its oldest events since the last <c>ts get</c>.</param>
public sealed record TimestampResult(
    IReadOnlyList<TimestampEvent> Events,
    bool Overflow
);

/// <summary>State of the sync servo (<c>sync status state=</c>).</summary>
public enum SyncServo
{
    /// <summary>Not synchronised: the local clock.</summary>
    Unsynced,

    /// <summary>Waiting for pulses to lock on.</summary>
    Acquiring,

    /// <summary>Locked to the master.</summary>
    Locked,

    /// <summary>The master went away; the last correction is held.</summary>
    Holdover,
}

/// <summary>Why a <c>sync start_at</c> was dropped (<c>start_reason=</c>).</summary>
public enum StartDropReason
{
    /// <summary>The servo was not locked before loading.</summary>
    NotLocked,

    /// <summary>The pulse to start on passed before loading.</summary>
    Past,

    /// <summary>The pulse count was out of range.</summary>
    TooFar,

    /// <summary>The pattern could not start at the loading pass.</summary>
    PatternRefused,

    /// <summary>The pattern engine refused.</summary>
    EngineRefused,

    /// <summary>The lock was lost after loading.</summary>
    LockLost,

    /// <summary>It started clearly earlier than the target and was stopped.</summary>
    EarlyFire,
}

/// <summary>What became of the last <c>sync start_at</c> (<c>sync status start=</c>).</summary>
public enum SyncStartState
{
    /// <summary>No start is pending or recorded.</summary>
    Idle,

    /// <summary>Accepted, not yet loaded into the trigger.</summary>
    Scheduled,

    /// <summary>Loaded; the trigger is counting pulses.</summary>
    Armed,

    /// <summary>The pattern started.</summary>
    Started,

    /// <summary>Dropped; <see cref="SyncStart.Reason"/> says why.</summary>
    Dropped,
}

/// <summary>The fate of the last <c>sync start_at</c>: <see cref="Reason"/> is set
/// exactly when <see cref="State"/> is <see cref="SyncStartState.Dropped"/>
/// (<c>start_reason=</c>).</summary>
public sealed record SyncStart(SyncStartState State, StartDropReason? Reason = null);

/// <summary>Parsed <c>sync status</c> response.</summary>
/// <param name="State">The servo state.</param>
/// <param name="Generation">Servo generation (wraps at 256).</param>
/// <param name="FreqPpm">Estimated frequency difference to the master, in ppm.</param>
/// <param name="ResidualTick">Latest residual in ticks (positive: ahead).</param>
/// <param name="HoldoverMs">Time spent in holdover, in ms (0 outside holdover).</param>
/// <param name="PeriodTick">The pulse period this device expects, in ticks.</param>
/// <param name="SeenTick">The interval between the last two valid pulses, in
/// ticks (0 until two were seen); differs from <paramref name="PeriodTick"/>
/// when the periods were not matched.</param>
/// <param name="Start">What became of the last <c>sync start_at</c>.</param>
public sealed record SyncStatus(
    SyncServo State,
    byte Generation,
    double FreqPpm,
    int ResidualTick,
    uint HoldoverMs,
    uint PeriodTick,
    uint SeenTick,
    SyncStart Start
);

// --- push events ---

/// <summary>Asynchronous push event: a decoded <c>! TS</c> block
/// (<see cref="EventBlock"/>), a loss the host found itself
/// (<see cref="StreamLoss"/>), <c>! PATTERN_DONE</c>, <c>! PATTERN_TIMEOUT</c>,
/// <c>! FAILSAFE</c> and the events of the function instances and buses
/// (<see cref="ShiftBlock"/>, <see cref="ShiftChange"/>, <see cref="ClkDoneEvent"/>,
/// <see cref="ServoDoneEvent"/>, <see cref="SeqDone"/>, <see cref="UartRx"/>,
/// <see cref="UartTxDoneEvent"/>, <see cref="BurstBlock"/>,
/// <see cref="BurstDone"/>).</summary>
public abstract record PushEvent;

/// <summary>One input change of a <c>! TS</c> block: the logical level of every
/// captured pin after the edge, and the time of the edge.</summary>
/// <param name="Ticks">Time in device ticks, on the block's <see cref="EventBlock.Kind"/> base.</param>
/// <param name="Inputs">Logical input word after the change (polarity applied).</param>
public sealed record InputEvent(ulong Ticks, uint Inputs);

/// <summary>One decoded <c>! TS &lt;base64&gt;</c> block (docs/30-usb-protocol.md
/// section 14.2). Blocks compare by value, events in order.</summary>
/// <param name="Seq">Block number, counting from 0 at every <c>subscribe on</c> and
/// wrapping at 65536. The host detects lost blocks from gaps.</param>
/// <param name="Stall">The device lost events of an unknown number (PIO FIFO
/// stall) before this block.</param>
/// <param name="End">The last block of the subscription (sent ahead of the
/// <c>OK</c> of <c>subscribe off</c>).</param>
/// <param name="Lost">Events the device counted and dropped between the previous
/// accepted event and the first of this block.</param>
/// <param name="Kind">The time base of every time in the block.</param>
/// <param name="Events">The events, oldest first.</param>
public sealed record EventBlock(
    ushort Seq,
    bool Stall,
    bool End,
    ulong Lost,
    TimeKind Kind,
    IReadOnlyList<InputEvent> Events
) : PushEvent
{
    public bool Equals(EventBlock? other) =>
        other is not null
        && Seq == other.Seq
        && Stall == other.Stall
        && End == other.End
        && Lost == other.Lost
        && Kind == other.Kind
        && Events.SequenceEqual(other.Events);

    public override int GetHashCode()
    {
        var hash = new HashCode();
        hash.Add(Seq);
        hash.Add(Stall);
        hash.Add(End);
        hash.Add(Lost);
        hash.Add(Kind);
        foreach (var ev in Events)
        {
            hash.Add(ev);
        }

        return hash.ToHashCode();
    }
}

/// <summary>A loss the host found itself while receiving the stream, delivered
/// in order ahead of the block that revealed it. Losses the device counted
/// travel in the block (<see cref="EventBlock.Lost"/>, <see cref="EventBlock.Stall"/>).</summary>
public abstract record StreamLoss : PushEvent;

/// <summary>Which numbering of <c>! TS</c> blocks a loss was found in. The input
/// event blocks (version 1) and the shift sample blocks (version 2) each count
/// their <c>seq</c> from 0, so a gap means a different thing in each.</summary>
public enum BlockStream
{
    /// <summary>Input event blocks (<c>! TS</c> version 1).</summary>
    Inputs,

    /// <summary>Shift register sample blocks (<c>! TS</c> version 2).</summary>
    Shift,
}

/// <summary>Blocks are missing: <paramref name="Missing"/> blocks were expected
/// between the last block and the one with <c>seq == Got</c>, in the numbering of
/// <paramref name="Stream"/>.</summary>
public sealed record SeqGapLoss(
    ushort Expected, ushort Got, ushort Missing, BlockStream Stream = BlockStream.Inputs)
    : StreamLoss;

/// <summary>A <c>! TS</c> line could not be decoded (bad base64, a length that does
/// not match its <c>count</c>, reserved codes), or a malformed <c>! FAILSAFE</c>,
/// <c>! BD</c>, <c>! BURST_DONE</c>, <c>! SEQ_DONE</c>, <c>! SHIFT_CHANGE</c> or
/// <c>! UART_RX</c>. Its content is lost. <paramref name="Stream"/> names the block
/// numbering the damaged block belonged to when its header still shows it (a
/// <c>! TS</c> line whose version could be read), and is null otherwise.</summary>
public sealed record CorruptLoss(string Reason, BlockStream? Stream = null) : StreamLoss;

/// <summary>This subscriber did not take events fast enough and the SDK's queue
/// was full. The .NET SDK calls its observers on the reader thread and has no
/// queue, so it never reports this; the type exists so the JSON form is the same
/// in every SDK.</summary>
public sealed record OverflowLoss(ulong Pushes, ulong Events) : StreamLoss;

/// <summary>A <c>! ...</c> line of none of the kinds this SDK knows (a newer
/// device), kept whole so it is observable. <paramref name="Raw"/> is the text after
/// <c>! </c>. The transport logs and drops it; it does not reach a subscriber.</summary>
public sealed record UnknownEvent(string Raw) : PushEvent;

/// <summary><c>! PATTERN_DONE loops=&lt;n&gt;</c>: a pattern run completed normally.</summary>
public sealed record PatternDoneEvent(ushort Loops) : PushEvent;

/// <summary><c>! PATTERN_TIMEOUT loops=&lt;n&gt;</c>: the firmware safety budget
/// aborted the run. The output latch keeps the last step; recover with
/// <c>write</c> or <c>pattern reset</c>.</summary>
public sealed record PatternTimeoutEvent(ushort Loops) : PushEvent;

/// <summary><c>! FAILSAFE cause=&lt;wdog|usb&gt;</c>: the failsafe latch was set
/// (a device with <see cref="Feature.Wdog"/>). The event can be missed, so
/// <see cref="Connection.Safety"/> is the source of truth. <c>Cause</c> is
/// never <see cref="FailsafeCause.None"/>.</summary>
public sealed record FailsafeEvent(FailsafeCause Cause) : PushEvent;
