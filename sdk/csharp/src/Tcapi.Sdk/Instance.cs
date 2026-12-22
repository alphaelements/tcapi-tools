using System.Globalization;
using System.Text;

namespace Tcapi.Sdk;

// Function instances of the unified pin map (docs/20-pin-map.md,
// docs/30-usb-protocol.md sections 15 and 16): the capabilities a device
// announces per kind (`caps fn`), the map draft sequence (`map stage` /
// `map check` / `map commit` / `map usage`), and the commands of the
// instances that have no bus: clock output, PWM, servo and shift registers.
// Mirrors sdk/rust/src/instance.rs: the command builders and response parsers
// are pure functions (InstanceProtocol); the Connection methods
// (ConnectionInstance.cs) only send what they build.

// ------------------------------------------------------------- shared pieces

/// <summary>Whether a function instance is running and the value it runs with
/// (<c>pwm state</c>, <c>servo state</c>, <c>clk state</c>:
/// <c>running=&lt;0|1&gt; actual=&lt;n&gt;</c>).</summary>
/// <param name="Running">The instance is started.</param>
/// <param name="Actual">The value in effect: Hz for <c>clk</c>, duty in percent
/// for <c>pwm</c>, pulse width in microseconds for <c>servo</c>.</param>
public sealed record RunState(bool Running, double Actual);

/// <summary>The kind of a function instance (<c>kind=</c> of the map and of
/// <c>caps fn</c>), held as its wire name. A device may announce a kind this SDK
/// does not know; it is kept (<see cref="IsKnown"/> is false) instead of being
/// refused, so a host can list and place what it cannot drive.</summary>
public readonly record struct FnKind(string Name)
{
    public static readonly FnKind Spi = new("spi");
    public static readonly FnKind I2c = new("i2c");
    public static readonly FnKind Pwm = new("pwm");
    public static readonly FnKind Servo = new("servo");
    public static readonly FnKind Clk = new("clk");
    public static readonly FnKind ClkCount = new("clk_count");
    public static readonly FnKind ShiftIn = new("shift_in");
    public static readonly FnKind ShiftInPer = new("shift_in_per");
    public static readonly FnKind ShiftOut = new("shift_out");
    public static readonly FnKind Uart = new("uart");

    /// <summary>The ten kinds this SDK knows, in the order of <c>caps fn</c>.</summary>
    public static IReadOnlyList<FnKind> Known { get; } =
        [Spi, I2c, Pwm, Servo, Clk, ClkCount, ShiftIn, ShiftInPer, ShiftOut, Uart];

    /// <summary>The kind with the wire name <paramref name="name"/> (an unknown kind
    /// for any other).</summary>
    public static FnKind FromName(string name) => new(name);

    /// <summary>True for a kind this SDK has a name for.</summary>
    public bool IsKnown => Known.Contains(this);

    public override string ToString() => Name;
}

/// <summary>What a kind does in the safe state (<c>safety=</c> of <c>caps fn</c>),
/// held as its wire word.</summary>
public readonly record struct FnSafety(string Name)
{
    /// <summary><c>n/a</c>: the kind drives nothing continuously.</summary>
    public static readonly FnSafety NotApplicable = new("n/a");

    /// <summary><c>stop_low</c>: the outputs stop Low.</summary>
    public static readonly FnSafety StopLow = new("stop_low");

    /// <summary><c>stop_high</c>: the outputs stop High (UART idle).</summary>
    public static readonly FnSafety StopHigh = new("stop_high");

    public override string ToString() => Name;
}

/// <summary>How the kind relates events to the time axis (<c>time=</c> of
/// <c>caps fn</c>), held as its wire word.</summary>
public readonly record struct FnTime(string Name)
{
    /// <summary><c>none</c>: the kind carries no times.</summary>
    public static readonly FnTime None = new("none");

    /// <summary><c>pio</c>: times come from a PIO timer (<c>tick_ns</c> gives its tick).</summary>
    public static readonly FnTime Pio = new("pio");

    public override string ToString() => Name;
}

/// <summary>One row of <c>caps fn</c>: what the device can do for one kind. The keys
/// every row has are typed; the ranges and sizes that belong to one kind
/// (<c>freq_hz_min</c>, <c>cs_max</c>, <c>bits_max</c>, <c>pulses_max</c>, ...) are
/// kept as <c>key=value</c> pairs in wire order in <see cref="Limits"/>, because each
/// kind has its own and a newer device adds more. Read one with <see cref="Limit"/>
/// or <see cref="LimitNumber"/>.</summary>
/// <param name="Kind">The kind of the row.</param>
/// <param name="Version">The version of the kind's parameters (<c>ver=</c>).</param>
/// <param name="Signals">Signal names of the kind (<c>sck</c>, <c>mosi</c>, ...), in
/// the order of the map.</param>
/// <param name="Pins">Pins the kind can use (<c>pins=</c>).</param>
/// <param name="Safety">What the kind does in the safe state.</param>
/// <param name="Time">How the kind relates events to the time axis.</param>
/// <param name="TickNs">The tick of a PIO timer in nanoseconds (<c>tick_ns=</c>), when
/// <c>time=pio</c>.</param>
/// <param name="ShareGroup">Instances of this kind that share one hardware block
/// (<c>share_group=</c>).</param>
/// <param name="Limits">The kind-specific ranges and sizes, <c>key=value</c> in wire order.</param>
public sealed record FnCaps(
    FnKind Kind,
    uint Version,
    IReadOnlyList<string> Signals,
    uint Pins,
    FnSafety Safety,
    FnTime Time,
    uint? TickNs,
    string? ShareGroup,
    IReadOnlyList<KeyValuePair<string, string>> Limits)
{
    /// <summary>The text of the kind-specific <paramref name="key"/>, if the row has it.</summary>
    public string? Limit(string key)
    {
        foreach (var pair in Limits)
        {
            if (pair.Key == key)
            {
                return pair.Value;
            }
        }

        return null;
    }

    /// <summary>The kind-specific <paramref name="key"/> as a number
    /// (<c>freq_hz_min=0.5</c>). Null when the row does not have it or it is not a
    /// decimal number.</summary>
    public double? LimitNumber(string key) =>
        Limit(key) is { } text
        && Fields.IsDecimal(text)
        && double.TryParse(
            text, NumberStyles.AllowLeadingSign | NumberStyles.AllowDecimalPoint,
            CultureInfo.InvariantCulture, out var value)
            ? value
            : null;

    public bool Equals(FnCaps? other) =>
        other is not null
        && Kind == other.Kind
        && Version == other.Version
        && Signals.SequenceEqual(other.Signals)
        && Pins == other.Pins
        && Safety == other.Safety
        && Time == other.Time
        && TickNs == other.TickNs
        && ShareGroup == other.ShareGroup
        && Limits.SequenceEqual(other.Limits);

    public override int GetHashCode() => HashCode.Combine(Kind, Version, Pins, Safety, Time);
}

/// <summary>One page of <c>caps fn</c>.</summary>
/// <param name="Rows">The rows of the page.</param>
/// <param name="Next">The index to give <c>caps fn &lt;from&gt;</c> for the next page;
/// null on the last page.</param>
public sealed record FnCapsPage(IReadOnlyList<FnCaps> Rows, uint? Next);

/// <summary>One signal of a function instance and the pin it is wired to
/// (<c>tx=GP9</c> in a <c>map fn</c> row).</summary>
/// <param name="Signal">The signal name of the kind (<c>tx</c>, <c>rx</c>, <c>out</c>, ...).</param>
/// <param name="Pin">The GP number of the pin.</param>
public sealed record FnSignalPin(string Signal, byte Pin);

/// <summary>One row of <c>map fn</c>: one function instance of the map the device runs.</summary>
/// <param name="Id">The instance id (<c>fn=</c>), the name the map gave it.</param>
/// <param name="Kind">The kind of the instance.</param>
/// <param name="Signals">The signals with their pins, in the order of the map.</param>
/// <param name="Running">Whether the instance is running (<c>running=1</c>).</param>
/// <param name="Autostart">The stored <c>autostart</c> setting; null when the row does not carry
/// the key.</param>
/// <param name="PeriodNs">The stored <c>period_ns</c> setting (0 is "unset"); null when the row
/// does not carry the key.</param>
/// <param name="Buf">The stored <c>buf</c> setting in kilobytes (0 is "unset"); null when the row
/// does not carry the key.</param>
public sealed record FnInstance(
    string Id,
    FnKind Kind,
    IReadOnlyList<FnSignalPin> Signals,
    bool Running,
    bool? Autostart = null,
    uint? PeriodNs = null,
    uint? Buf = null)
{
    /// <summary>The pin of the signal <paramref name="signal"/>, if the instance has it.</summary>
    public byte? PinOf(string signal)
    {
        foreach (var s in Signals)
        {
            if (s.Signal == signal)
            {
                return s.Pin;
            }
        }

        return null;
    }

    public bool Equals(FnInstance? other) =>
        other is not null
        && Id == other.Id
        && Kind == other.Kind
        && Signals.SequenceEqual(other.Signals)
        && Running == other.Running;

    public override int GetHashCode() => HashCode.Combine(Id, Kind, Running);
}

/// <summary>One page of <c>map fn</c>.</summary>
/// <param name="Rows">The rows of the page.</param>
/// <param name="Next">The index to give <c>map fn &lt;from&gt;</c> for the next page;
/// null on the last page.</param>
public sealed record FnInstancePage(IReadOnlyList<FnInstance> Rows, uint? Next);

/// <summary>One row of <c>map usage</c>: what is left of one kind next to the current map.</summary>
/// <param name="Kind">The kind of the row.</param>
/// <param name="Left">Instances of the kind the allocator would still accept.</param>
/// <param name="BufUsed">Kilobytes of function buffer in use.</param>
/// <param name="BufTotal">Kilobytes of function buffer in total.</param>
public sealed record KindUsage(FnKind Kind, uint Left, uint BufUsed, uint BufTotal);

/// <summary>What <c>map commit</c> did to one function instance (<c>state=</c> of a row).</summary>
public enum FnChange
{
    Added,
    Changed,
    Unchanged,
    Removed,
}

/// <summary>One row of a successful <c>map commit</c>.</summary>
/// <param name="Function">The instance id.</param>
/// <param name="Change">What happened to it.</param>
public sealed record MapChange(string Function, FnChange Change);

// ------------------------------------------------------------------ pwm

/// <summary>The level of a PWM output: a duty cycle or a pulse width
/// (<c>duty_pct=</c> and <c>pulse_us=</c> are exclusive).</summary>
public abstract record PwmLevel
{
    private PwmLevel()
    {
    }

    /// <summary>Duty in percent, up to 6 decimals.</summary>
    public sealed record DutyPct(double Value) : PwmLevel;

    /// <summary>High time in microseconds, up to 3 decimals.</summary>
    public sealed record PulseUs(double Value) : PwmLevel;
}

/// <summary>The keys of <c>pwm set &lt;id&gt; [freq_hz=&lt;n&gt;]
/// [duty_pct=&lt;d&gt;|pulse_us=&lt;d&gt;]</c>; the device wants at least one.</summary>
public sealed record PwmSet
{
    /// <summary>Frequency in whole Hz (9 to 25,000,000).</summary>
    public uint? FreqHz { get; init; }

    /// <summary>The level (duty or pulse width).</summary>
    public PwmLevel? Level { get; init; }
}

/// <summary>The answer of <c>pwm set</c>: what was asked for and what the divider gives.</summary>
/// <param name="Requested">The level asked for, in the unit of the key that was given.</param>
/// <param name="Actual">The level the counter really makes, in the same unit.</param>
/// <param name="Error"><c>actual - requested</c>.</param>
/// <param name="Steps">Steps of one period.</param>
/// <param name="StepNs">Length of one step in nanoseconds.</param>
/// <param name="FreqHz">The frequency the divider really makes, in Hz.</param>
public sealed record PwmSetResult(
    double Requested, double Actual, double Error, uint Steps, uint StepNs, double FreqHz);

// ---------------------------------------------------------------- servo

/// <summary>Where a servo goes: a pulse width or an angle (exclusive keys).</summary>
public abstract record ServoTarget
{
    private ServoTarget()
    {
    }

    /// <summary>Pulse width in microseconds (500 to 2500 with the default calibration).</summary>
    public sealed record PulseUs(double Value) : ServoTarget;

    /// <summary>Angle in degrees (0 to 180 with the default calibration).</summary>
    public sealed record AngleDeg(double Value) : ServoTarget;
}

/// <summary>How fast a servo moves (<c>servo move</c>); the unit follows the target.</summary>
public abstract record ServoSpeed
{
    private ServoSpeed()
    {
    }

    /// <summary>Microseconds of pulse width per second.</summary>
    public sealed record UsPerS(double Value) : ServoSpeed;

    /// <summary>Degrees per second.</summary>
    public sealed record DegPerS(double Value) : ServoSpeed;
}

/// <summary>The answer of <c>servo set</c>.</summary>
/// <param name="Requested">The value asked for.</param>
/// <param name="Actual">The value the servo is set to.</param>
/// <param name="Error"><c>actual - requested</c>.</param>
/// <param name="PulseUs">The pulse width in microseconds; the device adds it to the
/// answer of an angle request.</param>
public sealed record ServoSetResult(double Requested, double Actual, double Error, double? PulseUs);

// --------------------------------------------------------- clock output

/// <summary>How <c>clk set</c> makes the frequency (<c>mode=</c>).</summary>
public enum ClkMode
{
    /// <summary>An integer divisor: the nearest frequency it gives.</summary>
    Nearest,

    /// <summary>A fractional divisor: closer in the mean, with jitter.</summary>
    Fractional,
}

/// <summary>The keys of <c>clk set &lt;id&gt; [freq_hz=&lt;f&gt;] [duty_pct=&lt;d&gt;]
/// [mode=..]</c>; the device wants at least one.</summary>
public sealed record ClkSet
{
    /// <summary>Frequency in Hz, up to 3 decimals (0.5 to clk_sys / 5).</summary>
    public double? FreqHz { get; init; }

    /// <summary>Duty in percent, up to 6 decimals.</summary>
    public double? DutyPct { get; init; }

    /// <summary>How the frequency is made.</summary>
    public ClkMode? Mode { get; init; }
}

/// <summary>The answer of <c>clk set</c>.</summary>
/// <param name="Requested">The frequency asked for, in Hz.</param>
/// <param name="Actual">The frequency the program makes, in Hz.</param>
/// <param name="ErrorPpm">Difference in parts per million.</param>
/// <param name="JitterCycles">Peak-to-peak jitter in clk_sys cycles.</param>
public sealed record ClkSetResult(
    double Requested, double Actual, double ErrorPpm, uint JitterCycles);

/// <summary>The arguments of <c>clk start &lt;ids&gt; [pulses=&lt;n&gt;]
/// [phase_deg=&lt;d&gt;[,&lt;d&gt;...]]</c>.</summary>
public sealed record ClkStart
{
    /// <summary>The number of pulses of a <c>clk_count</c> instance.</summary>
    public uint? Pulses { get; init; }

    /// <summary>One phase in degrees (0 to 360) for each instance, or none.</summary>
    public IReadOnlyList<double> PhaseDeg { get; init; } = [];
}

// ------------------------------------------------------ shift registers

/// <summary>Which end of the value the first bit on the wire is (<c>bit_order=</c>).</summary>
public enum ShiftBitOrder
{
    MsbFirst,
    LsbFirst,
}

/// <summary>The level the clock rests at (<c>clk_idle=</c>).</summary>
public enum ClockIdle
{
    Low,
    High,
}

/// <summary>The clock edge at which the part shifts (<c>sample_edge=</c>).</summary>
public enum SampleEdge
{
    Rising,
    Falling,
}

/// <summary>The side a control line is active on (<c>latch_polarity=</c>,
/// <c>oe_polarity=</c>, <c>clear_polarity=</c>).</summary>
public enum ActiveLevel
{
    ActiveLow,
    ActiveHigh,
}

/// <summary>How an output register takes the shifted bits (<c>latch_mode=</c>).</summary>
public enum LatchMode
{
    PulseAfter,
    LevelTransparent,
    None,
}

/// <summary>The keys of <c>shift cfg &lt;id&gt; [&lt;key&gt;=&lt;value&gt;...]</c>. A key left
/// out is not changed; no key at all asks for the current configuration.</summary>
public sealed record ShiftCfg
{
    /// <summary>Width of the register or chain, 1 to 512.</summary>
    public ushort? Bits { get; init; }

    public ShiftBitOrder? BitOrder { get; init; }

    public ClockIdle? ClkIdle { get; init; }

    public SampleEdge? SampleEdge { get; init; }

    /// <summary>Requested clock in Hz, 100 to 10,000,000.</summary>
    public uint? ClkFreqHz { get; init; }

    /// <summary>The first bit is on the wire before the first clock edge.</summary>
    public bool? Preload { get; init; }

    public ActiveLevel? LatchPolarity { get; init; }

    /// <summary>Width of the latch pulse in clk_sys cycles.</summary>
    public uint? LatchWidthCycles { get; init; }

    /// <summary>Cycles from the latch to the first clock (input) or from the last
    /// clock to the latch (output).</summary>
    public uint? LatchToClockCycles { get; init; }

    /// <summary>Output registers only.</summary>
    public LatchMode? LatchMode { get; init; }

    /// <summary>Output registers only.</summary>
    public ActiveLevel? OePolarity { get; init; }

    /// <summary>Output registers only.</summary>
    public ActiveLevel? ClearPolarity { get; init; }
}

/// <summary>The configuration a <c>shift cfg</c> answers: the values in effect.</summary>
/// <param name="Bits">Width of the register or chain.</param>
/// <param name="BitOrder">Which end of the value goes first.</param>
/// <param name="ClkIdle">The level the clock rests at.</param>
/// <param name="SampleEdge">The clock edge at which the part shifts.</param>
/// <param name="ClkFreqHz">The clock that was asked for.</param>
/// <param name="ActualHz">The clock the divider really makes.</param>
/// <param name="Preload">The first bit is on the wire before the first clock edge.</param>
/// <param name="LatchPolarity">The side the latch is active on.</param>
/// <param name="LatchWidthCycles">The latch width the program really keeps, in clk_sys cycles.</param>
/// <param name="LatchToClockCycles">The cycles between latch and clock.</param>
/// <param name="LatchMode">Output registers only.</param>
/// <param name="OePolarity">Output registers only.</param>
/// <param name="ClearPolarity">Output registers only.</param>
public sealed record ShiftConfig(
    ushort Bits,
    ShiftBitOrder BitOrder,
    ClockIdle ClkIdle,
    SampleEdge SampleEdge,
    uint ClkFreqHz,
    uint ActualHz,
    bool Preload,
    ActiveLevel LatchPolarity,
    uint LatchWidthCycles,
    uint LatchToClockCycles,
    LatchMode? LatchMode,
    ActiveLevel? OePolarity,
    ActiveLevel? ClearPolarity);

/// <summary>The value of a shift register: <c>shift get</c>.</summary>
/// <param name="Bits">Width of the value in bits.</param>
/// <param name="Value">The value, big endian, as many bytes as the digits the device
/// sent need (a leading zero pads an odd count); 512 bits fit.</param>
/// <param name="Shadow">An output register's answer comes from the shadow the host last
/// set (<c>source=shadow</c>), not from the pins.</param>
public sealed record ShiftValue(ushort Bits, byte[] Value, bool Shadow);

/// <summary>The keys of <c>shift start &lt;id&gt; [period_us=&lt;n&gt;]
/// [notify_on_change=&lt;bool&gt;] [stable_reads=&lt;n&gt;]</c>.</summary>
public sealed record ShiftStart
{
    /// <summary>Period of a periodic capture in microseconds (100 to 20,000,000).</summary>
    public uint? PeriodUs { get; init; }

    /// <summary>Report a change as <c>! SHIFT_CHANGE</c> instead of keeping every sample.</summary>
    public bool? NotifyOnChange { get; init; }

    /// <summary>Equal reads in a row before a change is reported (1 to 255).</summary>
    public ushort? StableReads { get; init; }
}

/// <summary>One sample of a periodic capture (<c>shift read</c>).</summary>
/// <param name="Bits">Width of the sample in bits.</param>
/// <param name="Value">The sample, big endian.</param>
/// <param name="Ticks">Time of the capture in device ticks.</param>
/// <param name="Period">The number of the period the sample was taken in; a gap is a
/// lost period.</param>
public sealed record ShiftSample(ushort Bits, byte[] Value, ulong Ticks, ulong Period);

/// <summary>The answer of <c>shift read</c>.</summary>
/// <param name="Samples">The samples, oldest first.</param>
/// <param name="Overflow">Periods lost since the last read (ring full, capture still busy).</param>
/// <param name="FaultHw">The hardware stopped the capture (<c>fault=hw</c>).</param>
public sealed record ShiftRead(IReadOnlyList<ShiftSample> Samples, uint Overflow, bool FaultHw);

// --------------------------------------------------------------- events

/// <summary><c>! SHIFT_CHANGE fn=&lt;id&gt; value=0x&lt;hex&gt; changed=0x&lt;hex&gt;
/// t=&lt;ticks&gt;</c>: a periodic input changed and the change held for
/// <c>stable_reads</c> reads.</summary>
/// <param name="Function">The instance id.</param>
/// <param name="Value">The new value, big endian.</param>
/// <param name="Changed">The bits that differ from the previous stable value (all set
/// for the first one), big endian.</param>
/// <param name="Ticks">Time of the change in device ticks.</param>
public sealed record ShiftChange(string Function, byte[] Value, byte[] Changed, ulong Ticks)
    : PushEvent;

/// <summary><c>! CLK_DONE fn=&lt;id&gt;</c>: a counted clock output sent its last pulse.</summary>
public sealed record ClkDoneEvent(string Function) : PushEvent;

/// <summary><c>! SERVO_DONE fn=&lt;id&gt;</c>: a speed-limited servo move reached its target.</summary>
public sealed record ServoDoneEvent(string Function) : PushEvent;

/// <summary>One sample of a shift block of the event stream.</summary>
/// <param name="Period">The number of the period the sample was taken in.</param>
/// <param name="Ticks">Time in device ticks on the block's time base.</param>
/// <param name="Value">The sample, big endian, <c>ceil(bits / 8)</c> bytes.</param>
public sealed record ShiftBlockSample(ulong Period, ulong Ticks, byte[] Value)
{
    public bool Equals(ShiftBlockSample? other) =>
        other is not null
        && Period == other.Period
        && Ticks == other.Ticks
        && Value.AsSpan().SequenceEqual(other.Value);

    public override int GetHashCode() => HashCode.Combine(Period, Ticks, Value.Length);
}

/// <summary>One decoded shift block: <c>! TS &lt;base64&gt;</c> with block version 2
/// (docs/30-usb-protocol.md section 14.12), the periodic samples of one
/// <c>shift_in_per</c> instance while <c>subscribe on</c> is in effect.</summary>
/// <param name="Seq">Block number of the shift blocks (all instances share one count; it
/// starts at 0 with every subscription), apart from the numbering of the input event
/// blocks.</param>
/// <param name="Function">The instance the samples belong to.</param>
/// <param name="Bits">Width of every sample.</param>
/// <param name="Lost">Periods lost before the first sample of the block (ring full,
/// capture still busy).</param>
/// <param name="Kind">The time base of the times; null for a block without samples.</param>
/// <param name="Samples">The samples, oldest first.</param>
public sealed record ShiftBlock(
    ushort Seq,
    string Function,
    ushort Bits,
    ulong Lost,
    TimeKind? Kind,
    IReadOnlyList<ShiftBlockSample> Samples) : PushEvent
{
    public bool Equals(ShiftBlock? other) =>
        other is not null
        && Seq == other.Seq
        && Function == other.Function
        && Bits == other.Bits
        && Lost == other.Lost
        && Kind == other.Kind
        && Samples.SequenceEqual(other.Samples);

    public override int GetHashCode() => HashCode.Combine(Seq, Function, Bits, Lost, Kind);
}

// ----------------------------------------------------------- the parsers

/// <summary>Command builders and typed response parsers of the function instances
/// (pure functions: no I/O). The strictness is that of <see cref="Protocol"/>: a
/// response carries exactly the documented keys, anything else is an
/// <see cref="ErrorCode.Parse"/> error and never a default.</summary>
public static class InstanceProtocol
{
    /// <summary>Most characters of a function instance id the device accepts (map keys
    /// are <c>[fn.&lt;id&gt;]</c> items, <c>docs/20-pin-map.md</c> section 2).</summary>
    public const int FnIdMaxChars = 12;

    /// <summary>The pages followed at most by <c>CapsFn</c> and <c>MapFn</c>: the device
    /// has far fewer kinds and instances; the bound keeps a device that never stops
    /// paging from holding the caller.</summary>
    internal const int MaxCapsPages = 64;

    private static SdkException Invalid(string message) =>
        new(ErrorCode.InvalidArgument, message);

    // ------------------------------------------------------- shared pieces

    /// <summary>Refuse an instance id that cannot be one word of a command line: empty,
    /// too long, or with a character that separates or assigns (<c>,</c> <c>=</c> white
    /// space). Whether the device knows the id is the device's answer
    /// (<c>ERR BAD_PARAM fn=&lt;id&gt;</c>), not checked here.</summary>
    public static string CheckFnId(string id)
    {
        ArgumentNullException.ThrowIfNull(id);
        if (id.Length is 0 or > FnIdMaxChars)
        {
            throw Invalid($"function id `{id}` must be 1 to {FnIdMaxChars} characters");
        }

        if (!id.All(c => char.IsAsciiLetterOrDigit(c) || c == '_'))
        {
            throw Invalid($"function id `{id}` may only have letters, digits and `_`");
        }

        return id;
    }

    /// <summary><c>&lt;id&gt;[,&lt;id&gt;...]</c> for the commands that start or stop
    /// several instances.</summary>
    public static string FnIdList(IReadOnlyList<string> ids)
    {
        ArgumentNullException.ThrowIfNull(ids);
        return ids.Count == 0
            ? throw Invalid("at least one function id is required")
            : string.Join(',', ids.Select(CheckFnId));
    }

    /// <summary>A decimal number for a command line: the shortest text that reads back
    /// the same value, never with an exponent (the device's decimal parser reads none).</summary>
    public static string Decimal(string what, double value)
    {
        if (!double.IsFinite(value))
        {
            throw Invalid($"{what} must be a finite number");
        }

        var text = value.ToString("R", CultureInfo.InvariantCulture);
        return text.Contains('E', StringComparison.Ordinal) ? ExpandExponent(text) : text;
    }

    /// <summary>The plain decimal spelling of a <c>d.dddE+x</c> text.</summary>
    private static string ExpandExponent(string text)
    {
        var negative = text.StartsWith('-');
        var body = negative ? text[1..] : text;
        var e = body.IndexOf('E', StringComparison.Ordinal);
        var exponent = int.Parse(body[(e + 1)..], CultureInfo.InvariantCulture);
        var mantissa = body[..e];
        var dot = mantissa.IndexOf('.', StringComparison.Ordinal);
        var digits = dot < 0 ? mantissa : mantissa.Remove(dot, 1);
        var pointAt = (dot < 0 ? mantissa.Length : dot) + exponent;
        string plain;
        if (pointAt <= 0)
        {
            plain = "0." + new string('0', -pointAt) + digits;
        }
        else if (pointAt >= digits.Length)
        {
            plain = digits + new string('0', pointAt - digits.Length);
        }
        else
        {
            plain = digits[..pointAt] + "." + digits[pointAt..];
        }

        return negative ? "-" + plain : plain;
    }

    /// <summary><c>0x&lt;HEX&gt;</c> of the big-endian bytes of a value (shift registers).</summary>
    public static string HexWord(string what, ReadOnlySpan<byte> bytes) =>
        bytes.Length == 0
            ? throw Invalid($"{what} needs at least one byte")
            : "0x" + Convert.ToHexString(bytes);

    /// <summary>The big-endian bytes of a <c>0x&lt;hex&gt;</c> word of any length (an odd
    /// number of digits is padded with a leading zero).</summary>
    public static byte[] ParseHexWord(string what, string text)
    {
        SdkException Bad() => new(ErrorCode.Parse, $"invalid {what}: {text}");
        if (!text.StartsWith("0x", StringComparison.Ordinal)
            && !text.StartsWith("0X", StringComparison.Ordinal))
        {
            throw Bad();
        }

        var digits = text[2..];
        if (digits.Length == 0)
        {
            throw Bad();
        }

        return HexText.Decode(digits.Length % 2 == 0 ? digits : "0" + digits) ?? throw Bad();
    }

    private static RunState ParseRunState(string ctx, string data)
    {
        var f = new Fields(ctx, data, ["running", "actual"]);
        return new RunState(f.Flag("running"), f.Number("actual"));
    }

    /// <summary>Parse <c>running=&lt;0|1&gt; actual=&lt;n&gt;</c> of <c>pwm state</c>.</summary>
    public static RunState ParsePwmState(string data) => ParseRunState("pwm state", data);

    /// <summary>Parse <c>running=&lt;0|1&gt; actual=&lt;n&gt;</c> of <c>servo state</c>.</summary>
    public static RunState ParseServoState(string data) => ParseRunState("servo state", data);

    /// <summary>Parse <c>running=&lt;0|1&gt; actual=&lt;n&gt;</c> of <c>clk state</c>.</summary>
    public static RunState ParseClkState(string data) => ParseRunState("clk state", data);

    // ------------------------------------------------------------ caps fn

    /// <summary>Parse the header of a <c>caps fn</c> page: <c>count=&lt;n&gt;
    /// [next=&lt;index&gt;]</c>.</summary>
    private static (ulong Count, uint? Next) ParseCapsFnHeader(string data)
    {
        var f = new Fields("caps fn", data, ["count"], ["next"]);
        uint? next = f.Opt("next") is { } raw ? (uint)f.DecOf("next", raw, uint.MaxValue) : null;
        return (f.Dec64("count"), next);
    }

    /// <summary>Parse one <c>caps fn</c> row. Unknown keys are kept as limits (never
    /// refused); a row without the keys every row has is a protocol violation.</summary>
    public static FnCaps ParseFnCapsRow(string line)
    {
        var text = line.Trim();
        SdkException Err(string message) =>
            new(ErrorCode.Parse, $"{message} in caps fn row: {text}");
        FnKind? kind = null;
        uint? version = null;
        string[]? signals = null;
        uint? pins = null;
        FnSafety? safety = null;
        FnTime? time = null;
        uint? tickNs = null;
        string? shareGroup = null;
        var limits = new List<KeyValuePair<string, string>>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var token in text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
        {
            var eq = token.IndexOf('=');
            if (eq < 0)
            {
                throw Err("token without '='");
            }

            var key = token[..eq];
            var value = token[(eq + 1)..];
            if (!seen.Add(key))
            {
                throw Err("duplicate key");
            }

            // Numbers are read through Fields so that a malformed value reports like
            // every other response.
            var one = new Fields("caps fn row", token, [], [key]);
            switch (key)
            {
                case "kind":
                    kind = new FnKind(value);
                    break;
                case "ver":
                    version = (uint)one.DecOf(key, value, uint.MaxValue);
                    break;
                case "signals":
                    signals = value.Split(',');
                    break;
                case "pins":
                    pins = Protocol.TryParseU32(value) ?? throw one.Invalid(key);
                    break;
                case "safety":
                    safety = new FnSafety(value);
                    break;
                case "time":
                    time = new FnTime(value);
                    break;
                case "tick_ns":
                    tickNs = (uint)one.DecOf(key, value, uint.MaxValue);
                    break;
                case "share_group":
                    shareGroup = value;
                    break;
                default:
                    limits.Add(new KeyValuePair<string, string>(key, value));
                    break;
            }
        }

        return new FnCaps(
            kind ?? throw Err("missing kind="),
            version ?? throw Err("missing ver="),
            signals ?? throw Err("missing signals="),
            pins ?? throw Err("missing pins="),
            safety ?? throw Err("missing safety="),
            time ?? throw Err("missing time="),
            tickNs,
            shareGroup,
            limits);
    }

    /// <summary>Parse a whole <c>caps fn</c> page: the header data and its continuation
    /// lines.</summary>
    public static FnCapsPage ParseFnCapsPage(string header, IReadOnlyList<string> lines)
    {
        var (count, next) = ParseCapsFnHeader(header);
        return count != (ulong)lines.Count
            ? throw new SdkException(
                ErrorCode.Parse,
                $"caps fn header announced {count} rows but {lines.Count} lines were read")
            : new FnCapsPage(lines.Select(ParseFnCapsRow).ToArray(), next);
    }

    // ------------------------------------------------------------- map fn

    /// <summary>Parse one <c>map fn</c> row: <c>fn=&lt;id&gt; kind=&lt;kind&gt;
    /// &lt;signal&gt;=GP&lt;n&gt;... running=&lt;0|1&gt; [autostart=&lt;0|1&gt;]
    /// [period_ns=&lt;n&gt;] [buf=&lt;kb&gt;]</c>. The row has this shape or it is a protocol
    /// violation: <c>fn=</c> and <c>kind=</c> first, a pin for every signal in between, then
    /// <c>running=</c> and the settings the kind has or holds (each at most once). A key that is
    /// not on the row stays null.</summary>
    public static FnInstance ParseFnInstanceRow(string line)
    {
        var text = line.Trim();
        SdkException Err(string message) =>
            new(ErrorCode.Parse, $"{message} in map fn row: {text}");
        var pairs = new List<(string Key, string Value)>();
        foreach (var token in text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
        {
            var eq = token.IndexOf('=');
            pairs.Add(eq < 0 ? throw Err("token without '='") : (token[..eq], token[(eq + 1)..]));
        }

        if (pairs.Count < 1 || pairs[0].Key != "fn" || pairs[0].Value.Length == 0)
        {
            throw Err("missing fn= first");
        }

        if (pairs.Count < 2 || pairs[1].Key != "kind" || pairs[1].Value.Length == 0)
        {
            throw Err("missing kind= second");
        }

        var signals = new List<FnSignalPin>();
        bool? running = null;
        bool? autostart = null;
        uint? periodNs = null;
        uint? buf = null;
        foreach (var (key, value) in pairs.Skip(2))
        {
            if (running is not null)
            {
                // After running= only the settings follow, each once.
                switch (key)
                {
                    case "autostart" when autostart is null:
                        autostart = value switch
                        {
                            "0" => false,
                            "1" => true,
                            _ => throw Err("autostart= is not 0 or 1"),
                        };
                        break;
                    case "period_ns" when periodNs is null:
                        periodNs = ParseRowU32(value) ?? throw Err("period_ns= is not a u32 number");
                        break;
                    case "buf" when buf is null:
                        buf = ParseRowU32(value) ?? throw Err("buf= is not a u32 number");
                        break;
                    default:
                        throw Err("token after running= is not a setting, or is repeated");
                }

                continue;
            }

            if (key == "running")
            {
                running = value switch
                {
                    "0" => false,
                    "1" => true,
                    _ => throw Err("running= is not 0 or 1"),
                };
                continue;
            }

            signals.Add(new FnSignalPin(key, ParseGpPin(value) ?? throw Err("signal value is not a pin GP<n>")));
        }

        return new FnInstance(
            pairs[0].Value,
            new FnKind(pairs[1].Value),
            signals,
            running ?? throw Err("missing running="),
            autostart,
            periodNs,
            buf);
    }

    /// <summary>The u32 of a <c>map fn</c> setting: ASCII digits only; null for any other text.</summary>
    private static uint? ParseRowU32(string value) =>
        value.Length > 0
            && value.All(static c => c is >= '0' and <= '9')
            && uint.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var n)
            ? n
            : null;

    /// <summary>The number of a canonical pin name <c>GP(0|[1-9][0-9]*)</c> that is a DIO
    /// pin; null for any other text.</summary>
    private static byte? ParseGpPin(string value)
    {
        if (!value.StartsWith("GP", StringComparison.Ordinal))
        {
            return null;
        }

        var digits = value[2..];
        var canonical = digits == "0"
            || (digits.Length > 0 && digits[0] is >= '1' and <= '9' && digits.All(char.IsAsciiDigit));
        return canonical
            && uint.TryParse(digits, NumberStyles.None, CultureInfo.InvariantCulture, out var pin)
            && pin < 32
            && (Pins.ValidDioMask & (1U << (int)pin)) != 0
                ? (byte)pin
                : null;
    }

    /// <summary>Parse a whole <c>map fn</c> page: the header data (<c>count=&lt;n&gt;
    /// [next=&lt;index&gt;]</c>) and its continuation lines.</summary>
    public static FnInstancePage ParseFnInstancePage(string header, IReadOnlyList<string> lines)
    {
        var f = new Fields("map fn", header, ["count"], ["next"]);
        uint? next = f.Opt("next") is { } raw ? (uint)f.DecOf("next", raw, uint.MaxValue) : null;
        var count = f.Dec64("count");
        return count != (ulong)lines.Count
            ? throw new SdkException(
                ErrorCode.Parse,
                $"map fn header announced {count} rows but {lines.Count} lines were read")
            : new FnInstancePage(lines.Select(ParseFnInstanceRow).ToArray(), next);
    }

    // ---------------------------------------------------------- map usage

    private static void CheckCount(string what, string header, int lines)
    {
        var count = Protocol.ParseCountField(header);
        if (count != (ulong)lines)
        {
            throw new SdkException(
                ErrorCode.Parse,
                $"{what} header announced {count} rows but {lines} lines were read");
        }
    }

    /// <summary>Parse a <c>map usage</c> answer: the header data and its rows.</summary>
    public static IReadOnlyList<KindUsage> ParseMapUsage(string header, IReadOnlyList<string> lines)
    {
        CheckCount("map usage", header, lines.Count);
        return lines
            .Select(line =>
            {
                var f = new Fields(
                    "map usage row", line.Trim(), ["kind", "left", "buf_used", "buf_total"]);
                return new KindUsage(
                    new FnKind(f.Raw("kind")),
                    f.Dec32("left"),
                    f.Dec32("buf_used"),
                    f.Dec32("buf_total"));
            })
            .ToArray();
    }

    // -------------------------------------------------------- map drafts

    /// <summary>Parse a <c>map commit</c> answer: the header data and its
    /// <c>fn=&lt;id&gt; state=&lt;..&gt;</c> rows.</summary>
    public static IReadOnlyList<MapChange> ParseMapCommit(
        string header, IReadOnlyList<string> lines)
    {
        CheckCount("map commit", header, lines.Count);
        return lines
            .Select(line =>
            {
                var f = new Fields("map commit row", line.Trim(), ["fn", "state"]);
                var change = f.Raw("state") switch
                {
                    "added" => FnChange.Added,
                    "changed" => FnChange.Changed,
                    "unchanged" => FnChange.Unchanged,
                    "removed" => FnChange.Removed,
                    _ => throw f.Invalid("state"),
                };
                return new MapChange(f.Raw("fn"), change);
            })
            .ToArray();
    }

    /// <summary>The <c>map stage</c> command lines for a draft: the count line, then the
    /// rows. The draft is the text of a map file in the form the device reads
    /// (<c>docs/20-pin-map.md</c> section 8.2): items separated by <c>;</c> or by line
    /// breaks, for example <c>version=3;[pins];GP0=dir=out;;[fn.pwm0];kind=pwm;pin=GP7</c>.
    /// An empty item (a blank line of the file) is kept: it separates sections. Items are
    /// packed into rows of at most 200 bytes and never split across rows. Trailing empty
    /// items are dropped.</summary>
    public static IReadOnlyList<string> MapStageLines(string draft)
    {
        ArgumentNullException.ThrowIfNull(draft);
        var items = draft.Split(';', '\n').Select(item => item.Trim()).ToList();
        while (items.Count > 0 && items[^1].Length == 0)
        {
            items.RemoveAt(items.Count - 1);
        }

        if (items.Count == 0)
        {
            throw Invalid("a map draft needs at least one item");
        }

        foreach (var item in items)
        {
            if (Encoding.UTF8.GetByteCount(item) > PinMap.StageItemMaxBytes
                || item.Any(char.IsControl))
            {
                throw Invalid(
                    $"map draft item is longer than {PinMap.StageItemMaxBytes} bytes "
                    + $"or has a control character: {item}");
            }
        }

        return PinMap.StageLines(items);
    }

    // ---------------------------------------------------------------- pwm

    internal static string PwmSetCommand(string id, PwmSet set)
    {
        var command = new StringBuilder("pwm set ").Append(CheckFnId(id));

        // A `pwm set` with no key is not a command the device accepts
        // (`ERR BAD_PARAM`); refuse it before sending.
        if (set.FreqHz is null && set.Level is null)
        {
            throw Invalid("pwm set needs at least one of freq_hz, duty_pct and pulse_us");
        }

        if (set.FreqHz is { } freq)
        {
            command.Append(CultureInfo.InvariantCulture, $" freq_hz={freq}");
        }

        switch (set.Level)
        {
            case PwmLevel.DutyPct duty:
                command.Append(" duty_pct=").Append(Decimal("duty_pct", duty.Value));
                break;
            case PwmLevel.PulseUs pulse:
                command.Append(" pulse_us=").Append(Decimal("pulse_us", pulse.Value));
                break;
        }

        return command.ToString();
    }

    /// <summary>Parse the <c>pwm set</c> answer.</summary>
    public static PwmSetResult ParsePwmSet(string data)
    {
        var f = new Fields(
            "pwm set", data, ["requested", "actual", "error", "steps", "step_ns", "freq_hz"]);
        return new PwmSetResult(
            f.Number("requested"),
            f.Number("actual"),
            f.Number("error"),
            f.Dec32("steps"),
            f.Dec32("step_ns"),
            f.Number("freq_hz"));
    }

    // -------------------------------------------------------------- servo

    private static string ServoTargetArgs(ServoTarget target) => target switch
    {
        ServoTarget.PulseUs p => "pulse_us=" + Decimal("pulse_us", p.Value),
        ServoTarget.AngleDeg a => "angle_deg=" + Decimal("angle_deg", a.Value),
        _ => throw Invalid("a servo target is required"),
    };

    internal static string ServoSetCommand(string id, ServoTarget target) =>
        $"servo set {CheckFnId(id)} {ServoTargetArgs(target)}";

    internal static string ServoMoveCommand(string id, ServoTarget target, ServoSpeed speed)
    {
        var speedArgs = speed switch
        {
            ServoSpeed.UsPerS v => "speed_us_per_s=" + Decimal("speed_us_per_s", v.Value),
            ServoSpeed.DegPerS v => "speed_deg_per_s=" + Decimal("speed_deg_per_s", v.Value),
            _ => throw Invalid("a servo speed is required"),
        };
        return $"servo move {CheckFnId(id)} {ServoTargetArgs(target)} {speedArgs}";
    }

    /// <summary>Parse the <c>servo set</c> answer.</summary>
    public static ServoSetResult ParseServoSet(string data)
    {
        var f = new Fields("servo set", data, ["requested", "actual", "error"], ["pulse_us"]);
        return new ServoSetResult(
            f.Number("requested"),
            f.Number("actual"),
            f.Number("error"),
            f.Opt("pulse_us") is { } pulse ? f.NumberOf("pulse_us", pulse) : null);
    }

    // ------------------------------------------------------- clock output

    internal static string ClkSetCommand(string id, ClkSet set)
    {
        var command = new StringBuilder("clk set ").Append(CheckFnId(id));

        // A `clk set` with no key is `ERR BAD_PARAM` on the device; refuse it
        // before sending.
        if (set.FreqHz is null && set.DutyPct is null && set.Mode is null)
        {
            throw Invalid("clk set needs at least one of freq_hz, duty_pct and mode");
        }

        if (set.FreqHz is { } freq)
        {
            command.Append(" freq_hz=").Append(Decimal("freq_hz", freq));
        }

        if (set.DutyPct is { } duty)
        {
            command.Append(" duty_pct=").Append(Decimal("duty_pct", duty));
        }

        if (set.Mode is { } mode)
        {
            command.Append(" mode=").Append(mode == ClkMode.Nearest ? "nearest" : "fractional");
        }

        return command.ToString();
    }

    internal static string ClkStartCommand(IReadOnlyList<string> ids, ClkStart start)
    {
        var command = new StringBuilder("clk start ").Append(FnIdList(ids));
        if (start.Pulses is { } pulses)
        {
            command.Append(CultureInfo.InvariantCulture, $" pulses={pulses}");
        }

        if (start.PhaseDeg.Count > 0)
        {
            command.Append(" phase_deg=")
                .Append(string.Join(',', start.PhaseDeg.Select(p => Decimal("phase_deg", p))));
        }

        return command.ToString();
    }

    /// <summary>Parse the <c>clk set</c> answer.</summary>
    public static ClkSetResult ParseClkSet(string data)
    {
        var f = new Fields(
            "clk set", data, ["requested", "actual", "error_ppm", "jitter_cycles"]);
        return new ClkSetResult(
            f.Number("requested"),
            f.Number("actual"),
            f.Number("error_ppm"),
            f.Dec32("jitter_cycles"));
    }

    // ----------------------------------------------------- shift registers

    private static string Name(ShiftBitOrder v) => v == ShiftBitOrder.MsbFirst ? "msb_first" : "lsb_first";

    private static string Name(ClockIdle v) => v == ClockIdle.Low ? "low" : "high";

    private static string Name(SampleEdge v) => v == SampleEdge.Rising ? "rising" : "falling";

    private static string Name(ActiveLevel v) => v == ActiveLevel.ActiveLow ? "active_low" : "active_high";

    private static string Name(LatchMode v) => v switch
    {
        LatchMode.PulseAfter => "pulse_after",
        LatchMode.LevelTransparent => "level_transparent",
        _ => "none",
    };

    internal static string ShiftCfgCommand(string id, ShiftCfg cfg)
    {
        var command = new StringBuilder("shift cfg ").Append(CheckFnId(id));
        void Push(string key, string value) => command.Append(' ').Append(key).Append('=').Append(value);
        static string Dec<T>(T value)
            where T : IFormattable => value.ToString(null, CultureInfo.InvariantCulture);

        if (cfg.Bits is { } bits)
        {
            Push("bits", Dec(bits));
        }

        if (cfg.BitOrder is { } bitOrder)
        {
            Push("bit_order", Name(bitOrder));
        }

        if (cfg.ClkIdle is { } clkIdle)
        {
            Push("clk_idle", Name(clkIdle));
        }

        if (cfg.SampleEdge is { } sampleEdge)
        {
            Push("sample_edge", Name(sampleEdge));
        }

        if (cfg.ClkFreqHz is { } clkFreq)
        {
            Push("clk_freq_hz", Dec(clkFreq));
        }

        if (cfg.Preload is { } preload)
        {
            Push("preload", preload ? "true" : "false");
        }

        if (cfg.LatchPolarity is { } latchPolarity)
        {
            Push("latch_polarity", Name(latchPolarity));
        }

        if (cfg.LatchWidthCycles is { } latchWidth)
        {
            Push("latch_width_cycles", Dec(latchWidth));
        }

        if (cfg.LatchToClockCycles is { } latchToClock)
        {
            Push("latch_to_clock_cycles", Dec(latchToClock));
        }

        if (cfg.LatchMode is { } latchMode)
        {
            Push("latch_mode", Name(latchMode));
        }

        if (cfg.OePolarity is { } oe)
        {
            Push("oe_polarity", Name(oe));
        }

        if (cfg.ClearPolarity is { } clear)
        {
            Push("clear_polarity", Name(clear));
        }

        return command.ToString();
    }

    private static ActiveLevel? ParseLevel(Fields f, string key) => f.Opt(key) switch
    {
        null => null,
        "active_low" => ActiveLevel.ActiveLow,
        "active_high" => ActiveLevel.ActiveHigh,
        _ => throw f.Invalid(key),
    };

    /// <summary>Parse the <c>shift cfg</c> answer.</summary>
    public static ShiftConfig ParseShiftConfig(string data)
    {
        var f = new Fields(
            "shift cfg",
            data,
            [
                "bits",
                "bit_order",
                "clk_idle",
                "sample_edge",
                "clk_freq_hz",
                "actual_hz",
                "preload",
                "latch_polarity",
                "latch_width_cycles",
                "latch_to_clock_cycles",
            ],
            ["latch_mode", "oe_polarity", "clear_polarity"]);
        return new ShiftConfig(
            f.Dec16("bits"),
            f.Raw("bit_order") switch
            {
                "msb_first" => ShiftBitOrder.MsbFirst,
                "lsb_first" => ShiftBitOrder.LsbFirst,
                _ => throw f.Invalid("bit_order"),
            },
            f.Raw("clk_idle") switch
            {
                "low" => ClockIdle.Low,
                "high" => ClockIdle.High,
                _ => throw f.Invalid("clk_idle"),
            },
            f.Raw("sample_edge") switch
            {
                "rising" => SampleEdge.Rising,
                "falling" => SampleEdge.Falling,
                _ => throw f.Invalid("sample_edge"),
            },
            f.Dec32("clk_freq_hz"),
            f.Dec32("actual_hz"),
            f.Boolean("preload"),
            ParseLevel(f, "latch_polarity") ?? throw f.Invalid("latch_polarity"),
            f.Dec32("latch_width_cycles"),
            f.Dec32("latch_to_clock_cycles"),
            f.Opt("latch_mode") switch
            {
                null => null,
                "pulse_after" => LatchMode.PulseAfter,
                "level_transparent" => LatchMode.LevelTransparent,
                "none" => LatchMode.None,
                _ => throw f.Invalid("latch_mode"),
            },
            ParseLevel(f, "oe_polarity"),
            ParseLevel(f, "clear_polarity"));
    }

    /// <summary>Parse the <c>shift get</c> answer.</summary>
    public static ShiftValue ParseShiftValue(string data)
    {
        var f = new Fields("shift get", data, ["bits", "value"], ["source"]);
        var shadow = f.Opt("source") switch
        {
            null => false,
            "shadow" => true,
            _ => throw f.Invalid("source"),
        };
        return new ShiftValue(
            f.Dec16("bits"), ParseHexWord("shift get value", f.Raw("value")), shadow);
    }

    internal static string ShiftStartCommand(string id, ShiftStart start)
    {
        var command = new StringBuilder("shift start ").Append(CheckFnId(id));
        if (start.PeriodUs is { } period)
        {
            command.Append(CultureInfo.InvariantCulture, $" period_us={period}");
        }

        if (start.NotifyOnChange is { } notify)
        {
            command.Append(" notify_on_change=").Append(notify ? "true" : "false");
        }

        if (start.StableReads is { } stable)
        {
            command.Append(CultureInfo.InvariantCulture, $" stable_reads={stable}");
        }

        return command.ToString();
    }

    internal static string ShiftSetCommand(string id, ushort? bits, ReadOnlySpan<byte> value)
    {
        var command = new StringBuilder("shift set ").Append(CheckFnId(id));
        var digits = HexWord("shift set value", value).AsSpan(2);
        if (bits is { } width)
        {
            command.Append(CultureInfo.InvariantCulture, $" bits={width}");
            // The device takes at most ceil(bits / 4) digits, and the bytes of a width that is
            // not a multiple of 8 carry leading zero digits: drop them. A digit that is not
            // zero stays, so a value wider than `bits` is refused by the device, not cut here.
            var want = Math.Max((width + 3) / 4, 1);
            var extra = Math.Max(digits.Length - want, 0);
            var zeros = 0;
            while (zeros < extra && digits[zeros] == '0')
            {
                zeros++;
            }

            digits = digits[zeros..];
        }

        return command.Append(" value=0x").Append(digits).ToString();
    }

    /// <summary>Parse a <c>shift read</c> answer: the header data and its sample rows.</summary>
    public static ShiftRead ParseShiftRead(string header, IReadOnlyList<string> lines)
    {
        var f = new Fields("shift read", header, ["count", "overflow"], ["fault"]);
        var faultHw = f.Opt("fault") switch
        {
            null => false,
            "hw" => true,
            _ => throw f.Invalid("fault"),
        };
        var count = f.Dec64("count");
        if (count != (ulong)lines.Count)
        {
            throw new SdkException(
                ErrorCode.Parse,
                $"shift read header announced {count} samples but {lines.Count} lines were read");
        }

        var samples = lines
            .Select(line =>
            {
                var r = new Fields("shift read row", line.Trim(), ["bits", "value", "t", "k"]);
                return new ShiftSample(
                    r.Dec16("bits"),
                    ParseHexWord("shift read value", r.Raw("value")),
                    r.Dec64("t"),
                    r.Dec64("k"));
            })
            .ToArray();
        return new ShiftRead(samples, f.Dec32("overflow"), faultHw);
    }

    // -------------------------------------------------------------- events

    /// <summary>Parse the fields of a <c>! SHIFT_CHANGE</c> event (after the name).</summary>
    public static ShiftChange ParseShiftChange(string rest)
    {
        var f = new Fields("SHIFT_CHANGE event", rest, ["fn", "value", "changed", "t"]);
        return new ShiftChange(
            f.Raw("fn"),
            ParseHexWord("SHIFT_CHANGE value", f.Raw("value")),
            ParseHexWord("SHIFT_CHANGE changed", f.Raw("changed")),
            f.Dec64("t"));
    }

    /// <summary>Parse the fields of an event that only names its instance
    /// (<c>! CLK_DONE fn=&lt;id&gt;</c>, <c>! SERVO_DONE fn=&lt;id&gt;</c>,
    /// <c>! UART_TX_DONE fn=&lt;id&gt;</c>).</summary>
    public static string ParseFnOnlyEvent(string ctx, string rest) =>
        new Fields(ctx, rest, ["fn"]).Raw("fn");
}
