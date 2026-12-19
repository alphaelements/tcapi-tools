using System.Globalization;
using System.Text;

namespace Tcapi.Sdk;

// The virtual bus peripherals (docs/30-usb-protocol.md section 13): SPI, I2C and
// UART instances, the one-shot transaction `bus xfer`, the on-board sequence
// `bus seq` and the bulk transfer `bus burst`, with the events they push
// (`! SEQ_DONE`, `! UART_RX`, `! UART_TX_DONE`, `! BD`, `! BURST_DONE`), and the
// stream diagnostics `xfer diag`. Mirrors sdk/rust/src/bus.rs: like Instance.cs,
// the command builders and response parsers are pure functions (BusProtocol) and
// the Connection methods (ConnectionBus.cs) only send what they build. Data is
// passed as bytes: the SDK writes and reads the hex the wire uses.

/// <summary>The destination of a transfer: the 7-bit address of an I2C target, the
/// chip select of an SPI target, or none (an SPI transfer without a CS).</summary>
public abstract record BusTarget
{
    private BusTarget()
    {
    }

    /// <summary>No destination key.</summary>
    public static BusTarget None { get; } = new NoTarget();

    /// <summary><c>addr=&lt;a&gt;</c>: I2C. The device accepts 0x08 to 0x77.</summary>
    public sealed record Addr(ushort Value) : BusTarget;

    /// <summary><c>cs=&lt;n&gt;</c>: SPI. The device accepts the chip selects of the map.</summary>
    public sealed record Cs(byte Value) : BusTarget;

    private sealed record NoTarget : BusTarget;

    internal string Arg() => this switch
    {
        Addr a => string.Create(CultureInfo.InvariantCulture, $" addr=0x{a.Value:x2}"),
        Cs c => string.Create(CultureInfo.InvariantCulture, $" cs={c.Value}"),
        _ => "",
    };
}

/// <summary>The answer of a transaction: <c>i2c read|write|write_read</c>,
/// <c>spi xfer</c> and <c>bus xfer</c> (the form follows the kind of the instance).</summary>
/// <param name="Wrote">Bytes written (I2C); null for SPI, which does not report it.</param>
/// <param name="Len">Bytes read.</param>
/// <param name="Data">The bytes read; empty when <paramref name="Len"/> is 0.</param>
/// <param name="Unstuck">An I2C bus held low by a target was freed with clocks first
/// (<c>unstuck=1</c>, after <c>unstick=1</c>).</param>
public sealed record XferResult(uint? Wrote, uint Len, byte[] Data, bool Unstuck);

// ------------------------------------------------------------------ SPI

/// <summary>Limits of the SPI controller (<c>spi caps</c>).</summary>
public sealed record SpiCaps(
    uint FreqHzMin,
    uint FreqHzMax,
    byte ModeMax,
    byte BitsMin,
    byte BitsMax,
    byte CsMax,
    uint CsDelayMaxNs,
    uint XferMax,
    byte SampleMax);

/// <summary>The order SPI words are shifted (<c>order=</c>).</summary>
public enum SpiBitOrder
{
    Msb,
    Lsb,
}

/// <summary>The level of an active chip select (<c>cs_pol=</c>).</summary>
public enum CsPolarity
{
    Low,
    High,
}

/// <summary>The keys of <c>spi cfg &lt;id&gt; [key=value]...</c>. <c>spi cfg</c> replaces
/// the whole configuration: a key left out takes its default (mode 0, 1 MHz, 8 bit
/// words, MSB first, CS active low, no extra CS time, sample 1).</summary>
public sealed record SpiCfg
{
    /// <summary>SPI mode 0 to 3.</summary>
    public byte? Mode { get; init; }

    /// <summary>SCK in Hz (1 kHz to 18.75 MHz; the device rounds down to
    /// <c>150 MHz / (4 n)</c>).</summary>
    public uint? Hz { get; init; }

    /// <summary>Word length 1 to 32.</summary>
    public byte? Bits { get; init; }

    public SpiBitOrder? Order { get; init; }

    public CsPolarity? CsPol { get; init; }

    /// <summary>Minimum time from CS to the first SCK edge, in nanoseconds.</summary>
    public uint? CsSetupNs { get; init; }

    /// <summary>Minimum time from the last SCK edge to CS release, in nanoseconds.</summary>
    public uint? CsHoldNs { get; init; }

    /// <summary>Receive sample position in PIO cycles, 0 or 1.</summary>
    public byte? Sample { get; init; }
}

/// <summary>The values <c>spi cfg</c> keeps.</summary>
/// <param name="Hz">The SCK frequency the divider really gives.</param>
/// <param name="HalfPeriodNs">Half a clock period in nanoseconds.</param>
/// <param name="CsSetupNs">The CS setup time kept.</param>
/// <param name="CsHoldNs">The CS hold time kept.</param>
public sealed record SpiConfig(uint Hz, uint HalfPeriodNs, uint CsSetupNs, uint CsHoldNs);

// ------------------------------------------------------------------ I2C

/// <summary>Limits of the I2C controller (<c>i2c caps</c>).</summary>
/// <param name="FreqHzMin">Lowest SCL.</param>
/// <param name="FreqHzMax">Highest SCL.</param>
/// <param name="AddrMin">Lowest 7-bit address.</param>
/// <param name="AddrMax">Highest 7-bit address.</param>
/// <param name="WriteMax">Most bytes one transaction writes.</param>
/// <param name="ReadMax">Most bytes one transaction reads.</param>
/// <param name="StretchMsMin">Shortest clock stretch limit in milliseconds.</param>
/// <param name="StretchMsMax">Longest clock stretch limit in milliseconds.</param>
/// <param name="StretchMsDefault">The default clock stretch limit in milliseconds.</param>
/// <param name="UnstickClocks">Clock pulses <c>unstick=1</c> sends at most.</param>
/// <param name="Pullup">The internal pull-ups can be switched (<c>pullup=1</c>).</param>
public sealed record I2cCaps(
    uint FreqHzMin,
    uint FreqHzMax,
    byte AddrMin,
    byte AddrMax,
    uint WriteMax,
    uint ReadMax,
    uint StretchMsMin,
    uint StretchMsMax,
    uint StretchMsDefault,
    uint UnstickClocks,
    bool Pullup);

/// <summary>The keys of <c>i2c cfg &lt;id&gt; [key=value]...</c>; like SPI the command
/// replaces the whole configuration.</summary>
public sealed record I2cCfg
{
    /// <summary>SCL in Hz (10 kHz to 1 MHz; the device rounds down).</summary>
    public uint? Hz { get; init; }

    /// <summary>Internal pull-ups on both pins (<c>pullup=on|off</c>).</summary>
    public bool? Pullup { get; init; }

    /// <summary>Longest clock stretch of one step in milliseconds (1 to 100).</summary>
    public uint? StretchMs { get; init; }
}

/// <summary>The values <c>i2c cfg</c> keeps.</summary>
/// <param name="Hz">The SCL frequency the divider really gives.</param>
/// <param name="SclLowNs">SCL low time in nanoseconds.</param>
/// <param name="SclHighNs">SCL high time in nanoseconds.</param>
/// <param name="SetupNs">Setup time in nanoseconds.</param>
/// <param name="HoldNs">Hold time in nanoseconds.</param>
/// <param name="Pullup">The internal pull-ups are on.</param>
/// <param name="StretchMs">The clock stretch limit in milliseconds.</param>
public sealed record I2cConfig(
    uint Hz,
    uint SclLowNs,
    uint SclHighNs,
    uint SetupNs,
    uint HoldNs,
    bool Pullup,
    uint StretchMs);

/// <summary>The answer of <c>i2c scan</c>: the addresses that acknowledged
/// (7-bit, ascending).</summary>
public sealed record I2cScan(byte[] Addrs);

// ----------------------------------------------------------------- UART

/// <summary>Limits of the UART controller (<c>uart caps</c>).</summary>
/// <param name="BaudMin">Lowest baud rate.</param>
/// <param name="BaudMax">Highest baud rate.</param>
/// <param name="BaudDefault">The baud rate of a key left out.</param>
/// <param name="Format">The one frame format (<c>8n1</c>).</param>
/// <param name="SendMax">Most bytes one <c>uart send</c> queues.</param>
/// <param name="RxEventMax">Most bytes one <c>! UART_RX</c> line carries.</param>
/// <param name="RxRing">Bytes the receive ring keeps between two polls.</param>
public sealed record UartCaps(
    uint BaudMin,
    uint BaudMax,
    uint BaudDefault,
    string Format,
    uint SendMax,
    uint RxEventMax,
    uint RxRing);

/// <summary>The keys of <c>uart cfg &lt;id&gt; [baud=&lt;n&gt;] [format=&lt;f&gt;]</c>; like
/// SPI the command replaces the whole configuration (115200, 8N1 for a key left
/// out).</summary>
public sealed record UartCfg
{
    /// <summary>Baud rate, 300 to 1,000,000.</summary>
    public uint? Baud { get; init; }

    /// <summary>The frame format. Only <c>8n1</c> is supported; another well-formed
    /// format is answered <c>ERR OUT_OF_RANGE</c>, a malformed one <c>ERR BAD_PARAM</c>.</summary>
    public string? Format { get; init; }
}

/// <summary>The values <c>uart cfg</c> keeps.</summary>
/// <param name="Baud">The baud rate the divider really gives.</param>
/// <param name="ErrorPpm">Difference to the requested rate in parts per million;
/// negative is slow.</param>
/// <param name="Format">The frame format.</param>
/// <param name="Tx">The instance has a TX pin.</param>
/// <param name="Rx">The instance has an RX pin.</param>
public sealed record UartConfig(uint Baud, int ErrorPpm, string Format, bool Tx, bool Rx);

/// <summary><c>! UART_RX fn=&lt;id&gt; len=&lt;n&gt; [data=&lt;hex&gt;] lost=&lt;n&gt;
/// framing=&lt;n&gt; [err=FRAMING]</c>: bytes the receiver took, with the losses since
/// the last notice.</summary>
/// <param name="Function">The instance id.</param>
/// <param name="Data">The bytes received (at most 32 a line); empty when only an error is
/// reported.</param>
/// <param name="Lost">Bytes the receive ring overwrote before they were taken.</param>
/// <param name="Framing">Frames with a low stop bit since the last notice.</param>
/// <param name="FramingError">The line carries <c>err=FRAMING</c>.</param>
public sealed record UartRx(
    string Function, byte[] Data, uint Lost, uint Framing, bool FramingError) : PushEvent;

/// <summary><c>! UART_TX_DONE fn=&lt;id&gt;</c>: the last stop bit of a <c>uart send</c> is out.</summary>
public sealed record UartTxDoneEvent(string Function) : PushEvent;

// ------------------------------------------------- shared job vocabulary

/// <summary>How an on-board sequence or burst stands (<c>state=</c>).</summary>
public enum JobState
{
    Running,
    Done,
    Error,
    Aborted,
}

/// <summary>Why a job was aborted (<c>cause=</c>).</summary>
public enum AbortCause
{
    /// <summary>The host asked (<c>abort</c>).</summary>
    Host,

    /// <summary>The safe state stopped it (failsafe, watchdog, USB loss,
    /// <c>outputs reset</c>).</summary>
    Safe,
}

/// <summary>What ended a sequence or burst in error (<c>err=</c> with its qualifier).</summary>
public abstract record BusFault
{
    private BusFault()
    {
    }

    /// <summary><c>err=NAK at=&lt;where&gt;</c>.</summary>
    public sealed record Nak(NakAt At) : BusFault;

    /// <summary><c>err=TIMEOUT</c>.</summary>
    public sealed record Timeout : BusFault;

    /// <summary><c>err=BUS_STUCK lines=&lt;..&gt;</c>.</summary>
    public sealed record BusStuck(StuckLines Lines) : BusFault;

    /// <summary><c>err=ARB_LOST</c>.</summary>
    public sealed record ArbLost : BusFault;

    /// <summary>Any other error name (kept so a newer device is not refused).</summary>
    public sealed record Other(string Name) : BusFault;
}

// ------------------------------------------------------------- sequences

/// <summary>A delay of a sequence (<c>wait us=&lt;n&gt;</c> / <c>wait ms=&lt;n&gt;</c>).</summary>
public abstract record SeqDelay
{
    private SeqDelay()
    {
    }

    /// <summary>Microseconds.</summary>
    public sealed record Us(uint Value) : SeqDelay;

    /// <summary>Milliseconds.</summary>
    public sealed record Ms(uint Value) : SeqDelay;
}

/// <summary>The condition of a <c>loop</c> (<c>until=</c>).</summary>
public abstract record SeqUntil
{
    private SeqUntil()
    {
    }

    /// <summary>The last transfer of the body was acknowledged.</summary>
    public sealed record Ack : SeqUntil;

    /// <summary><c>(byte[index] &amp; mask) == (value &amp; mask)</c> for the last transfer
    /// of the body.</summary>
    public sealed record Data(uint Index, uint Mask, uint Value) : SeqUntil;
}

/// <summary>One operation of a sequence, in the order of the wire. The nesting of
/// <c>repeat</c> and <c>loop</c> is given by <see cref="End"/> markers, as on the
/// wire (the device checks that they balance).</summary>
public abstract record SeqOp
{
    private SeqOp()
    {
    }

    /// <summary><c>xfer [addr=&lt;a&gt;|cs=&lt;n&gt;] [tx=&lt;hex&gt;] [rx=&lt;n&gt;] [keep=1]
    /// [unstick=1]</c>.</summary>
    /// <param name="Target">The destination.</param>
    /// <param name="Tx">The bytes to send; empty for none.</param>
    /// <param name="Rx">The number of bytes to read.</param>
    /// <param name="Keep">Keep the bus (no STOP / CS release) for the next transfer.</param>
    /// <param name="Unstick">Free a stuck I2C bus with clocks first.</param>
    public sealed record Xfer(
        BusTarget Target, byte[] Tx, uint? Rx = null, bool Keep = false, bool Unstick = false)
        : SeqOp;

    /// <summary><c>wait us=&lt;n&gt;</c> / <c>wait ms=&lt;n&gt;</c>.</summary>
    public sealed record Wait(SeqDelay Delay) : SeqOp;

    /// <summary><c>set pin=&lt;gp&gt; level=&lt;0|1&gt;</c>: drive an output pin.</summary>
    public sealed record Set(byte Pin, bool Level) : SeqOp;

    /// <summary><c>waitpin pin=&lt;gp&gt; level=&lt;0|1&gt; timeout_ms=&lt;n&gt;</c>.</summary>
    public sealed record WaitPin(byte Pin, bool Level, uint TimeoutMs) : SeqOp;

    /// <summary><c>repeat n=&lt;count&gt;</c> ... <c>end</c>.</summary>
    public sealed record Repeat(uint N) : SeqOp;

    /// <summary><c>loop max=&lt;n&gt; timeout_ms=&lt;n&gt; until=&lt;cond&gt;</c> ... <c>end</c>.</summary>
    public sealed record Loop(uint Max, uint TimeoutMs, SeqUntil Until) : SeqOp;

    /// <summary><c>end</c>: closes the innermost <c>repeat</c> or <c>loop</c>.</summary>
    public sealed record End : SeqOp;

    internal string Text() => this switch
    {
        Xfer x => "xfer" + x.Target.Arg() + BusProtocol.HexArg("tx", x.Tx)
            + (x.Rx is { } rx ? string.Create(CultureInfo.InvariantCulture, $" rx={rx}") : "")
            + (x.Keep ? " keep=1" : "")
            + BusProtocol.UnstickArg(x.Unstick),
        Wait { Delay: SeqDelay.Us us } => string.Create(CultureInfo.InvariantCulture, $"wait us={us.Value}"),
        Wait { Delay: SeqDelay.Ms ms } => string.Create(CultureInfo.InvariantCulture, $"wait ms={ms.Value}"),
        Set s => string.Create(
            CultureInfo.InvariantCulture, $"set pin={s.Pin} level={(s.Level ? 1 : 0)}"),
        WaitPin w => string.Create(
            CultureInfo.InvariantCulture,
            $"waitpin pin={w.Pin} level={(w.Level ? 1 : 0)} timeout_ms={w.TimeoutMs}"),
        Repeat r => string.Create(CultureInfo.InvariantCulture, $"repeat n={r.N}"),
        Loop l => string.Create(
            CultureInfo.InvariantCulture,
            $"loop max={l.Max} timeout_ms={l.TimeoutMs} until={UntilText(l.Until)}"),
        End => "end",
        _ => throw new SdkException(ErrorCode.InvalidArgument, "a sequence operation is required"),
    };

    private static string UntilText(SeqUntil until) => until switch
    {
        SeqUntil.Data d => string.Create(
            CultureInfo.InvariantCulture, $"data{d.Index}:0x{d.Mask:x}:0x{d.Value:x}"),
        _ => "ack",
    };
}

/// <summary>The answer of <c>bus seq run</c>: what the check found.</summary>
/// <param name="Ops">Operations of the sequence (<c>repeat</c>, <c>loop</c> and <c>end</c> count).</param>
/// <param name="EstUs">Estimated run time in microseconds.</param>
/// <param name="Data">Bytes the sequence moves, repeats counted.</param>
public sealed record SeqStarted(uint Ops, ulong EstUs, uint Data);

/// <summary>The answer of <c>bus seq result</c>: the sequence that is being collected
/// (<c>bus seq begin</c> / <c>add</c>), or the one that ran last.</summary>
public abstract record SeqStatus
{
    private SeqStatus()
    {
    }

    /// <summary><c>state=building ops=&lt;n&gt;</c>: the operations collected so far.</summary>
    public sealed record Building(uint Ops) : SeqStatus;

    /// <summary>The sequence that runs or ran last.</summary>
    public sealed record Finished(SeqResult Result) : SeqStatus;
}

/// <summary>The outcome of a sequence that runs or ran.</summary>
/// <param name="State">How the sequence stands.</param>
/// <param name="Step">Index of the operation the sequence is at or stopped at; the
/// number of operations after a normal end.</param>
/// <param name="Ops">Operations of the sequence.</param>
/// <param name="Bytes">Bytes read so far.</param>
/// <param name="Fault">What stopped the sequence in error.</param>
/// <param name="Cause">Why it was aborted.</param>
/// <param name="T0">Start time in device ticks, on the time base <paramref name="Kind"/>.</param>
/// <param name="T1">End time; absent while the sequence runs.</param>
/// <param name="Kind">The time base of the times.</param>
/// <param name="Offset">Offset of <paramref name="Data"/> in the bytes read.</param>
/// <param name="Len">Bytes of this answer (<c>len=</c>).</param>
/// <param name="Data">The bytes of this answer.</param>
public sealed record SeqResult(
    JobState State,
    uint Step,
    uint Ops,
    uint Bytes,
    BusFault? Fault,
    AbortCause? Cause,
    ulong T0,
    ulong? T1,
    TimeKind Kind,
    uint Offset,
    uint Len,
    byte[] Data);

/// <summary>Limits of the on-board sequence (<c>bus seq caps</c>).</summary>
/// <param name="OpsMax">Most operations of a sequence.</param>
/// <param name="DataMax">Most bytes a sequence moves.</param>
/// <param name="EstUsMax">Longest estimated run time in microseconds.</param>
/// <param name="DepthMax">Deepest nesting of <c>repeat</c> and <c>loop</c>.</param>
/// <param name="WaitSlackUs">Slack the estimate adds to a wait.</param>
/// <param name="XferBaseUs">Fixed time the estimate adds to a transfer.</param>
/// <param name="XferByteUs">Time per byte the estimate adds to a transfer.</param>
/// <param name="ResultChunk">Most bytes one <c>bus seq result</c> carries.</param>
public sealed record SeqCaps(
    uint OpsMax,
    uint DataMax,
    ulong EstUsMax,
    uint DepthMax,
    uint WaitSlackUs,
    uint XferBaseUs,
    uint XferByteUs,
    uint ResultChunk);

/// <summary><c>! SEQ_DONE fn=&lt;id&gt; state=&lt;done|error|aborted&gt;</c>: a sequence
/// ended; read the outcome with <c>bus seq result</c>.</summary>
/// <param name="Function">The instance id.</param>
/// <param name="State"><c>Done</c>, <c>Error</c> or <c>Aborted</c>.</param>
public sealed record SeqDone(string Function, JobState State) : PushEvent;

// ---------------------------------------------------------------- bursts

/// <summary>The direction of a burst (<c>dir=</c>).</summary>
public enum BurstDir
{
    Rx,
    Tx,
}

/// <summary>Limits of bulk transfers (<c>bus burst caps</c>).</summary>
/// <param name="Buf">Bytes of the on-board burst buffer.</param>
/// <param name="LenMax">Most bytes one burst moves.</param>
/// <param name="PrefixMax">Most bytes of <c>tx=</c> a receive burst sends first.</param>
/// <param name="BlockData">Most data bytes of one <c>! BD</c> block.</param>
/// <param name="LinesPerPoll">Lines the device sends per poll.</param>
/// <param name="StallTimeoutUs">Time without progress after which a burst ends in error.</param>
public sealed record BurstCaps(
    uint Buf, uint LenMax, uint PrefixMax, uint BlockData, uint LinesPerPoll, uint StallTimeoutUs);

/// <summary>The answer of <c>bus burst rx</c>: the burst is open.</summary>
/// <param name="Len">Bytes the burst reads.</param>
/// <param name="Buf">Bytes of the on-board buffer.</param>
public sealed record BurstRxStarted(uint Len, uint Buf);

/// <summary>The answer of <c>bus burst tx</c>: the burst is open.</summary>
/// <param name="Len">Bytes the burst writes.</param>
/// <param name="Free">Free bytes of the on-board buffer.</param>
public sealed record BurstTxStarted(uint Len, uint Free);

/// <summary>The answer of <c>bus burst stat</c>.</summary>
public sealed record BurstStat(
    JobState State,
    BurstDir Dir,
    uint Len,
    uint Bytes,
    uint Lost,
    uint Blocks,
    uint Stalls,
    uint Buffered,
    BusFault? Fault,
    AbortCause? Cause);

/// <summary><c>! BURST_DONE fn=&lt;id&gt; state=&lt;done|error|aborted&gt; dir=&lt;rx|tx&gt;
/// bytes=&lt;n&gt; lost=&lt;n&gt; blocks=&lt;n&gt; stalls=&lt;n&gt;</c>: a burst ended. The notice
/// of a receive burst comes after its last block.</summary>
/// <param name="Function">The instance id.</param>
/// <param name="State"><c>Done</c>, <c>Error</c> or <c>Aborted</c>.</param>
/// <param name="Dir">The direction of the burst.</param>
/// <param name="Bytes">Bytes moved on the bus.</param>
/// <param name="Lost">Bytes the device could not deliver; 0 for <c>done</c>.</param>
/// <param name="Blocks">Blocks sent.</param>
/// <param name="Stalls">Times the clock was stopped.</param>
public sealed record BurstDone(
    string Function,
    JobState State,
    BurstDir Dir,
    uint Bytes,
    uint Lost,
    uint Blocks,
    uint Stalls) : PushEvent;

/// <summary>One <c>! BD &lt;base64&gt;</c> data block of a receive burst
/// (docs/30-usb-protocol.md section 13.6a). Decoding a block checks only the block
/// itself; it does not judge the stream. The host does that with a
/// <see cref="BurstReceiver"/>: a <c>seq</c> that does not follow, an <c>offset</c>
/// that does not continue the previous block, a block after <c>end</c>, or a
/// <c>! BURST_DONE</c> that disagrees is a loss, and a caller that takes the blocks
/// without a receiver can be handed a burst with holes in it.</summary>
/// <param name="Seq">Block number, from 0 for each burst.</param>
/// <param name="Offset">Position of the first data byte in the burst.</param>
/// <param name="Stall">The clock was stopped after the previous block.</param>
/// <param name="End">The last block of the burst.</param>
/// <param name="Data">1 to 377 bytes.</param>
public sealed record BurstBlock(ushort Seq, uint Offset, bool Stall, bool End, byte[] Data)
    : PushEvent
{
    public bool Equals(BurstBlock? other) =>
        other is not null
        && Seq == other.Seq
        && Offset == other.Offset
        && Stall == other.Stall
        && End == other.End
        && Data.AsSpan().SequenceEqual(other.Data);

    public override int GetHashCode() => HashCode.Combine(Seq, Offset, Stall, End, Data.Length);
}

/// <summary>What a <see cref="BurstReceiver"/> found wrong with a receive burst: each one
/// is a loss the host has to report (SPEC-P3-BURST-003 AC2). The words of
/// <see cref="Name"/> are the ones <c>~ expect_burst loss=</c> uses in the golden
/// transcripts.</summary>
public abstract record BurstLoss
{
    private BurstLoss()
    {
    }

    /// <summary>The word of the golden transcripts for this loss.</summary>
    public abstract string Name { get; }

    /// <summary>A <c>! BD</c> line that did not decode: the block is lost.</summary>
    public sealed record Malformed : BurstLoss
    {
        public override string Name => "malformed";
    }

    /// <summary>The block number does not follow the one before: blocks are missing or
    /// repeated.</summary>
    public sealed record SeqGap(ushort Expected, ushort Got) : BurstLoss
    {
        public override string Name => "seq_gap";
    }

    /// <summary>The block does not start where the one before ended.</summary>
    public sealed record OffsetGap(uint Expected, uint Got) : BurstLoss
    {
        public override string Name => "offset_gap";
    }

    /// <summary>A block after the one that said it was the last.</summary>
    public sealed record AfterEnd : BurstLoss
    {
        public override string Name => "after_end";
    }

    /// <summary>The <c>! BURST_DONE</c> tells more than arrived, or the last block (or the
    /// notice itself) never came.</summary>
    public sealed record Incomplete(uint Expected, uint Got) : BurstLoss
    {
        public override string Name => "incomplete";
    }

    /// <summary>The device itself could not deliver <paramref name="Bytes"/> bytes.</summary>
    public sealed record Lost(uint Bytes) : BurstLoss
    {
        public override string Name => "lost";
    }

    /// <summary>The burst did not end <c>done</c>.</summary>
    public sealed record NotDone(JobState State) : BurstLoss
    {
        public override string Name => "not_done";
    }
}

/// <summary>The host side of one receive burst (docs/30-usb-protocol.md section 13.6a,
/// SPEC-P3-BURST AC2). It takes the <c>! BD</c> blocks in the order they arrive and the
/// <c>! BURST_DONE</c> notice after them, and says whether the burst arrived whole. A
/// loss stays: after it no later block is accepted as data. The SDK does not feed it by
/// itself; the code that starts a <c>bus burst rx</c> makes a new receiver and passes it
/// every <see cref="BurstBlock"/> and the <see cref="BurstDone"/> that follow (one burst
/// runs at a time on a device). Not thread safe.</summary>
public sealed class BurstReceiver
{
    private ushort _nextSeq;
    private uint _nextOffset;
    private uint _blocks;
    private bool _ended;
    private BurstLoss? _failed;

    /// <summary>Bytes accepted so far.</summary>
    public uint Bytes => _nextOffset;

    /// <summary>The first loss found so far, if any. It does not include a missing last
    /// block or notice: only <see cref="TryFinish"/> can tell.</summary>
    public BurstLoss? Loss => _failed;

    private bool Fail(BurstLoss loss, out BurstLoss found)
    {
        _failed = loss;
        found = loss;
        return false;
    }

    /// <summary>A <c>! BD</c> line arrived but did not decode (the transport reports it as
    /// a <see cref="CorruptLoss"/>): the burst has a hole. The first loss stays the one
    /// reported.</summary>
    public BurstLoss Malformed() => _failed ??= new BurstLoss.Malformed();

    /// <summary>Take the next block. Returns true and its data when the block is accepted;
    /// otherwise the loss this block shows, or the one found before: after a loss no
    /// block is data.</summary>
    public bool TryAccept(BurstBlock block, out byte[] data, out BurstLoss? loss)
    {
        ArgumentNullException.ThrowIfNull(block);
        data = [];
        if (_failed is { } earlier)
        {
            loss = earlier;
            return false;
        }

        BurstLoss? found = null;
        if (_ended)
        {
            found = new BurstLoss.AfterEnd();
        }
        else if (block.Seq != _nextSeq)
        {
            found = new BurstLoss.SeqGap(_nextSeq, block.Seq);
        }
        else if (block.Offset != _nextOffset)
        {
            found = new BurstLoss.OffsetGap(_nextOffset, block.Offset);
        }
        else if (block.Data.Length > uint.MaxValue - _nextOffset)
        {
            found = new BurstLoss.Malformed();
        }

        if (found is not null)
        {
            _ = Fail(found, out var failure);
            loss = failure;
            return false;
        }

        _nextOffset += (uint)block.Data.Length;
        _nextSeq = unchecked((ushort)(_nextSeq + 1));
        _blocks = _blocks == uint.MaxValue ? _blocks : _blocks + 1;
        _ended = block.End;
        data = block.Data;
        loss = null;
        return true;
    }

    /// <summary>Judge the whole burst against its <c>! BURST_DONE</c>: every byte and every
    /// block the device says it sent arrived, the last one said so, the device lost nothing
    /// and the burst ended <c>done</c>. Returns true with the number of bytes; otherwise the
    /// loss. Call it with the notice of a receive burst.</summary>
    public bool TryFinish(BurstDone done, out uint bytes, out BurstLoss? loss)
    {
        ArgumentNullException.ThrowIfNull(done);
        bytes = 0;
        loss = _failed;
        if (loss is not null)
        {
            return false;
        }

        if (done.State != JobState.Done)
        {
            loss = new BurstLoss.NotDone(done.State);
        }
        else if (done.Lost != 0)
        {
            loss = new BurstLoss.Lost(done.Lost);
        }
        else if (done.Bytes != _nextOffset || done.Blocks != _blocks || !_ended)
        {
            loss = new BurstLoss.Incomplete(done.Bytes, _nextOffset);
        }

        if (loss is not null)
        {
            return false;
        }

        bytes = _nextOffset;
        return true;
    }
}

// -------------------------------------------------------- stream diagnostics

/// <summary>The diagnostics of the event stream (<c>xfer diag</c>,
/// docs/30-usb-protocol.md section 14.9).</summary>
/// <param name="MaxcycleUs">Longest pass of the device's superloop in microseconds.</param>
/// <param name="Maxused">Most events the event buffer held at one time.</param>
/// <param name="Lost">Events lost since the subscription began.</param>
/// <param name="Stalls">Times a PIO FIFO stall lost an unknown number of events.</param>
/// <param name="Blocks">Blocks sent since the subscription began.</param>
public sealed record XferDiag(uint MaxcycleUs, uint Maxused, ulong Lost, uint Stalls, ulong Blocks);

// ----------------------------------------------------------- the parsers

/// <summary>Command builders and typed response parsers of the buses (pure
/// functions: no I/O). The strictness is that of <see cref="Protocol"/>.</summary>
public static class BusProtocol
{
    /// <summary>Version of the burst data block this decoder reads.</summary>
    private const int BdVersion = 1;

    /// <summary><c>flags</c> bit 0: the clock was stopped after the previous block.</summary>
    private const int BdFlagStall = 0x01;

    /// <summary><c>flags</c> bit 1: the last block of the burst.</summary>
    private const int BdFlagEnd = 0x02;

    /// <summary>Most data bytes of one block.</summary>
    private const int BdDataMax = 377;

    /// <summary>Bytes of a block before its data: <c>seq</c> (2) and <c>offset</c> (4).</summary>
    private const int BdFixedBytes = 6;

    private static SdkException Invalid(string message) =>
        new(ErrorCode.InvalidArgument, message);

    /// <summary><c> &lt;key&gt;=&lt;hex&gt;</c> for a payload; nothing for an empty one (the
    /// device reads an absent key as no data).</summary>
    internal static string HexArg(string key, ReadOnlySpan<byte> bytes) =>
        bytes.Length == 0 ? "" : $" {key}={HexText.Encode(bytes)}";

    internal static string UnstickArg(bool unstick) => unstick ? " unstick=1" : "";

    private static string RxArg(uint? rx) =>
        rx is { } n ? string.Create(CultureInfo.InvariantCulture, $" rx={n}") : "";

    // ------------------------------------------------------ transactions

    /// <summary>Parse the answer of a transaction.</summary>
    public static XferResult ParseXferResult(string data)
    {
        var f = new Fields("transfer", data, ["len"], ["wrote", "data", "unstuck"]);
        var len = f.Dec32("len");
        var bytes = f.Has("data") ? f.HexBytes("data") : [];
        if ((ulong)bytes.Length != len)
        {
            throw new SdkException(
                ErrorCode.Parse,
                $"transfer announced len={len} but carried {bytes.Length} bytes: {data}");
        }

        var unstuck = f.Opt("unstuck") switch
        {
            null => false,
            "1" => true,
            _ => throw f.Invalid("unstuck"),
        };
        return new XferResult(
            f.Opt("wrote") is { } wrote ? (uint)f.DecOf("wrote", wrote, uint.MaxValue) : null,
            len,
            bytes,
            unstuck);
    }

    internal static string BusXferCommand(
        string id, BusTarget target, ReadOnlySpan<byte> tx, uint? rx, bool unstick) =>
        $"bus xfer {InstanceProtocol.CheckFnId(id)}{target.Arg()}{HexArg("tx", tx)}"
        + RxArg(rx) + UnstickArg(unstick);

    // --------------------------------------------------------------- SPI

    /// <summary>Parse the <c>spi caps</c> answer.</summary>
    public static SpiCaps ParseSpiCaps(string data)
    {
        var f = new Fields(
            "spi caps",
            data,
            [
                "freq_hz_min",
                "freq_hz_max",
                "mode_max",
                "bits_min",
                "bits_max",
                "cs_max",
                "cs_delay_max_ns",
                "xfer_max",
                "sample_max",
            ]);
        return new SpiCaps(
            f.Dec32("freq_hz_min"),
            f.Dec32("freq_hz_max"),
            f.Dec8("mode_max"),
            f.Dec8("bits_min"),
            f.Dec8("bits_max"),
            f.Dec8("cs_max"),
            f.Dec32("cs_delay_max_ns"),
            f.Dec32("xfer_max"),
            f.Dec8("sample_max"));
    }

    internal static string SpiCfgCommand(string id, SpiCfg cfg)
    {
        var command = new StringBuilder("spi cfg ").Append(InstanceProtocol.CheckFnId(id));
        void Push(string key, object value) => command.Append(
            string.Create(CultureInfo.InvariantCulture, $" {key}={value}"));
        if (cfg.Mode is { } mode)
        {
            Push("mode", mode);
        }

        if (cfg.Hz is { } hz)
        {
            Push("hz", hz);
        }

        if (cfg.Bits is { } bits)
        {
            Push("bits", bits);
        }

        if (cfg.Order is { } order)
        {
            Push("order", order == SpiBitOrder.Msb ? "msb" : "lsb");
        }

        if (cfg.CsPol is { } csPol)
        {
            Push("cs_pol", csPol == CsPolarity.Low ? "low" : "high");
        }

        if (cfg.CsSetupNs is { } setup)
        {
            Push("cs_setup_ns", setup);
        }

        if (cfg.CsHoldNs is { } hold)
        {
            Push("cs_hold_ns", hold);
        }

        if (cfg.Sample is { } sample)
        {
            Push("sample", sample);
        }

        return command.ToString();
    }

    /// <summary>Parse the <c>spi cfg</c> answer.</summary>
    public static SpiConfig ParseSpiConfig(string data)
    {
        var f = new Fields(
            "spi cfg", data, ["hz", "half_period_ns", "cs_setup_ns", "cs_hold_ns"]);
        return new SpiConfig(
            f.Dec32("hz"), f.Dec32("half_period_ns"), f.Dec32("cs_setup_ns"), f.Dec32("cs_hold_ns"));
    }

    internal static string SpiXferCommand(
        string id, byte? cs, ReadOnlySpan<byte> tx, uint? rx)
    {
        var command = new StringBuilder("spi xfer ").Append(InstanceProtocol.CheckFnId(id));
        if (cs is { } n)
        {
            command.Append(CultureInfo.InvariantCulture, $" cs={n}");
        }

        return command.Append(HexArg("tx", tx)).Append(RxArg(rx)).ToString();
    }

    // --------------------------------------------------------------- I2C

    /// <summary>Parse the <c>i2c caps</c> answer.</summary>
    public static I2cCaps ParseI2cCaps(string data)
    {
        var f = new Fields(
            "i2c caps",
            data,
            [
                "freq_hz_min",
                "freq_hz_max",
                "addr_min",
                "addr_max",
                "write_max",
                "read_max",
                "stretch_ms_min",
                "stretch_ms_max",
                "stretch_ms_default",
                "unstick_clocks",
                "pullup",
            ]);
        return new I2cCaps(
            f.Dec32("freq_hz_min"),
            f.Dec32("freq_hz_max"),
            f.Dec8("addr_min"),
            f.Dec8("addr_max"),
            f.Dec32("write_max"),
            f.Dec32("read_max"),
            f.Dec32("stretch_ms_min"),
            f.Dec32("stretch_ms_max"),
            f.Dec32("stretch_ms_default"),
            f.Dec32("unstick_clocks"),
            f.Flag("pullup"));
    }

    internal static string I2cCfgCommand(string id, I2cCfg cfg)
    {
        var command = new StringBuilder("i2c cfg ").Append(InstanceProtocol.CheckFnId(id));
        if (cfg.Hz is { } hz)
        {
            command.Append(CultureInfo.InvariantCulture, $" hz={hz}");
        }

        if (cfg.Pullup is { } pullup)
        {
            command.Append(pullup ? " pullup=on" : " pullup=off");
        }

        if (cfg.StretchMs is { } stretch)
        {
            command.Append(CultureInfo.InvariantCulture, $" stretch_ms={stretch}");
        }

        return command.ToString();
    }

    /// <summary>Parse the <c>i2c cfg</c> answer.</summary>
    public static I2cConfig ParseI2cConfig(string data)
    {
        var f = new Fields(
            "i2c cfg",
            data,
            ["hz", "scl_low_ns", "scl_high_ns", "setup_ns", "hold_ns", "pullup", "stretch_ms"]);
        var pullup = f.Raw("pullup") switch
        {
            "on" => true,
            "off" => false,
            _ => throw f.Invalid("pullup"),
        };
        return new I2cConfig(
            f.Dec32("hz"),
            f.Dec32("scl_low_ns"),
            f.Dec32("scl_high_ns"),
            f.Dec32("setup_ns"),
            f.Dec32("hold_ns"),
            pullup,
            f.Dec32("stretch_ms"));
    }

    internal static string I2cCommand(
        string verb, string id, ushort addr, ReadOnlySpan<byte> tx, uint? rx, bool unstick) =>
        $"i2c {verb} {InstanceProtocol.CheckFnId(id)}{new BusTarget.Addr(addr).Arg()}"
        + HexArg("tx", tx) + RxArg(rx) + UnstickArg(unstick);

    /// <summary>Parse the <c>i2c scan</c> answer: <c>count=&lt;n&gt;
    /// [addrs=&lt;hex&gt;,&lt;hex&gt;...]</c>.</summary>
    public static I2cScan ParseI2cScan(string data)
    {
        var f = new Fields("i2c scan", data, ["count"], ["addrs"]);
        var count = f.Dec64("count");
        var addrs = f.Opt("addrs") is { } list
            ? list.Split(',')
                .Select(a => a.Length == 2 && HexText.Decode(a) is { } b ? b[0] : throw f.Invalid("addrs"))
                .ToArray()
            : [];
        return (ulong)addrs.Length != count
            ? throw new SdkException(
                ErrorCode.Parse,
                $"i2c scan announced count={count} but listed {addrs.Length} addresses: {data}")
            : new I2cScan(addrs);
    }

    // -------------------------------------------------------------- UART

    /// <summary>Parse the <c>uart caps</c> answer.</summary>
    public static UartCaps ParseUartCaps(string data)
    {
        var f = new Fields(
            "uart caps",
            data,
            [
                "baud_min",
                "baud_max",
                "baud_default",
                "format",
                "send_max",
                "rx_event_max",
                "rx_ring",
            ]);
        return new UartCaps(
            f.Dec32("baud_min"),
            f.Dec32("baud_max"),
            f.Dec32("baud_default"),
            f.Raw("format"),
            f.Dec32("send_max"),
            f.Dec32("rx_event_max"),
            f.Dec32("rx_ring"));
    }

    internal static string UartCfgCommand(string id, UartCfg cfg)
    {
        var command = new StringBuilder("uart cfg ").Append(InstanceProtocol.CheckFnId(id));
        if (cfg.Baud is { } baud)
        {
            command.Append(CultureInfo.InvariantCulture, $" baud={baud}");
        }

        if (cfg.Format is { } format)
        {
            if (format.Length == 0 || format.Any(c => char.IsWhiteSpace(c) || c == '='))
            {
                throw Invalid($"uart format `{format}` is not one word");
            }

            command.Append(" format=").Append(format);
        }

        return command.ToString();
    }

    /// <summary>Parse the <c>uart cfg</c> answer.</summary>
    public static UartConfig ParseUartConfig(string data)
    {
        var f = new Fields("uart cfg", data, ["baud", "error_ppm", "format", "tx", "rx"]);
        return new UartConfig(
            f.Dec32("baud"),
            f.Signed("error_ppm", int.MinValue, int.MaxValue),
            f.Raw("format"),
            f.Flag("tx"),
            f.Flag("rx"));
    }

    /// <summary>Parse the <c>uart send</c> answer: the number of bytes queued.</summary>
    public static uint ParseUartQueued(string data) =>
        new Fields("uart send", data, ["queued"]).Dec32("queued");

    /// <summary>Parse the fields of a <c>! UART_RX</c> event (after the name).</summary>
    public static UartRx ParseUartRx(string rest)
    {
        var f = new Fields(
            "UART_RX event", rest, ["fn", "len", "lost", "framing"], ["data", "err"]);
        var len = f.Dec32("len");
        var data = f.Has("data") ? f.HexBytes("data") : [];
        if ((ulong)data.Length != len)
        {
            throw new SdkException(
                ErrorCode.Parse,
                $"UART_RX announced len={len} but carried {data.Length} bytes: {rest}");
        }

        var framingError = f.Opt("err") switch
        {
            null => false,
            "FRAMING" => true,
            _ => throw f.Invalid("err"),
        };
        return new UartRx(f.Raw("fn"), data, f.Dec32("lost"), f.Dec32("framing"), framingError);
    }

    /// <summary>Parse the fields of a <c>! UART_TX_DONE</c> event (after the name).</summary>
    public static string ParseUartTxDone(string rest) =>
        InstanceProtocol.ParseFnOnlyEvent("UART_TX_DONE event", rest);

    // ------------------------------------------------- shared vocabulary

    private static JobState? JobStateOf(string name) => name switch
    {
        "running" => JobState.Running,
        "done" => JobState.Done,
        "error" => JobState.Error,
        "aborted" => JobState.Aborted,
        _ => null,
    };

    /// <summary>The states an end notice can carry: not <c>running</c>.</summary>
    private static JobState? EndStateOf(string name) =>
        JobStateOf(name) is { } state && state != JobState.Running ? state : null;

    private static AbortCause? ParseCause(Fields f) => f.Opt("cause") switch
    {
        null => null,
        "host" => AbortCause.Host,
        "safe" => AbortCause.Safe,
        _ => throw f.Invalid("cause"),
    };

    private static BusFault? ParseFault(Fields f)
    {
        if (f.Opt("err") is not { } err)
        {
            return null;
        }

        return err switch
        {
            "NAK" => new BusFault.Nak(
                f.Opt("at") is { } at && NakAt.TryParse(at) is { } nak
                    ? nak
                    : throw f.Invalid("at")),
            "BUS_STUCK" => new BusFault.BusStuck(
                f.Opt("lines") switch
                {
                    "sda" => StuckLines.Sda,
                    "scl" => StuckLines.Scl,
                    "sda_scl" => StuckLines.SdaScl,
                    _ => throw f.Invalid("lines"),
                }),
            "TIMEOUT" => new BusFault.Timeout(),
            "ARB_LOST" => new BusFault.ArbLost(),
            _ => new BusFault.Other(err),
        };
    }

    // --------------------------------------------------------- sequences

    /// <summary>The operations as one line of text (<c>xfer ... wait ...</c>).</summary>
    internal static string SeqOpsText(IReadOnlyList<SeqOp> ops) =>
        string.Join(' ', ops.Select(op => op.Text()));

    internal static string SeqCommand(string sub, string id, IReadOnlyList<SeqOp> ops)
    {
        var command = $"bus seq {sub} {InstanceProtocol.CheckFnId(id)}";
        return ops.Count > 0 ? command + " " + SeqOpsText(ops) : command;
    }

    /// <summary>Parse the <c>bus seq run</c> answer.</summary>
    public static SeqStarted ParseSeqStarted(string data)
    {
        var f = new Fields("bus seq run", data, ["ops", "est_us", "data"]);
        return new SeqStarted(f.Dec32("ops"), f.Dec64("est_us"), f.Dec32("data"));
    }

    /// <summary>Parse the <c>bus seq abort</c> answer: the step the sequence was stopped at.</summary>
    public static uint ParseSeqAborted(string data) =>
        new Fields("bus seq abort", data, ["step"]).Dec32("step");

    /// <summary>Parse the <c>bus seq result</c> answer.</summary>
    public static SeqStatus ParseSeqStatus(string data)
    {
        if (data.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault()
            == "state=building")
        {
            var building = new Fields("bus seq result", data, ["state", "ops"]);
            return new SeqStatus.Building(building.Dec32("ops"));
        }

        var f = new Fields(
            "bus seq result",
            data,
            ["state", "step", "ops", "bytes", "t0", "k", "offset", "len"],
            ["err", "at", "lines", "cause", "t1", "data"]);
        var len = f.Dec32("len");
        var bytes = f.Has("data") ? f.HexBytes("data") : [];
        if ((ulong)bytes.Length != len)
        {
            throw new SdkException(
                ErrorCode.Parse,
                $"bus seq result announced len={len} but carried {bytes.Length} bytes: {data}");
        }

        var kindCode = f.Dec8("k");
        return new SeqStatus.Finished(new SeqResult(
            JobStateOf(f.Raw("state")) ?? throw f.Invalid("state"),
            f.Dec32("step"),
            f.Dec32("ops"),
            f.Dec32("bytes"),
            ParseFault(f),
            ParseCause(f),
            f.Dec64("t0"),
            f.Opt("t1") is { } t1 ? f.DecOf("t1", t1, ulong.MaxValue) : null,
            kindCode <= (byte)TimeKind.Holdover ? (TimeKind)kindCode : throw f.Invalid("k"),
            f.Dec32("offset"),
            len,
            bytes));
    }

    /// <summary>Parse the <c>bus seq caps</c> answer.</summary>
    public static SeqCaps ParseSeqCaps(string data)
    {
        var f = new Fields(
            "bus seq caps",
            data,
            [
                "ops_max",
                "data_max",
                "est_us_max",
                "depth_max",
                "wait_slack_us",
                "xfer_base_us",
                "xfer_byte_us",
                "result_chunk",
            ]);
        return new SeqCaps(
            f.Dec32("ops_max"),
            f.Dec32("data_max"),
            f.Dec64("est_us_max"),
            f.Dec32("depth_max"),
            f.Dec32("wait_slack_us"),
            f.Dec32("xfer_base_us"),
            f.Dec32("xfer_byte_us"),
            f.Dec32("result_chunk"));
    }

    /// <summary>Parse the fields of a <c>! SEQ_DONE</c> event (after the name).</summary>
    public static SeqDone ParseSeqDone(string rest)
    {
        var f = new Fields("SEQ_DONE event", rest, ["fn", "state"]);
        return new SeqDone(f.Raw("fn"), EndStateOf(f.Raw("state")) ?? throw f.Invalid("state"));
    }

    // ------------------------------------------------------------ bursts

    private static BurstDir ParseDir(Fields f) => f.Raw("dir") switch
    {
        "rx" => BurstDir.Rx,
        "tx" => BurstDir.Tx,
        _ => throw f.Invalid("dir"),
    };

    /// <summary>Parse the <c>bus burst caps</c> answer.</summary>
    public static BurstCaps ParseBurstCaps(string data)
    {
        var f = new Fields(
            "bus burst caps",
            data,
            ["buf", "len_max", "prefix_max", "block_data", "lines_per_poll", "stall_timeout_us"]);
        return new BurstCaps(
            f.Dec32("buf"),
            f.Dec32("len_max"),
            f.Dec32("prefix_max"),
            f.Dec32("block_data"),
            f.Dec32("lines_per_poll"),
            f.Dec32("stall_timeout_us"));
    }

    /// <summary>Parse the <c>bus burst rx</c> answer.</summary>
    public static BurstRxStarted ParseBurstRxStarted(string data)
    {
        var f = new Fields("bus burst rx", data, ["len", "buf"]);
        return new BurstRxStarted(f.Dec32("len"), f.Dec32("buf"));
    }

    /// <summary>Parse the <c>bus burst tx</c> answer.</summary>
    public static BurstTxStarted ParseBurstTxStarted(string data)
    {
        var f = new Fields("bus burst tx", data, ["len", "free"]);
        return new BurstTxStarted(f.Dec32("len"), f.Dec32("free"));
    }

    /// <summary>Parse the <c>bus burst stat</c> answer.</summary>
    public static BurstStat ParseBurstStat(string data)
    {
        var f = new Fields(
            "bus burst stat",
            data,
            ["state", "dir", "len", "bytes", "lost", "blocks", "stalls", "buffered"],
            ["err", "at", "lines", "cause"]);
        return new BurstStat(
            JobStateOf(f.Raw("state")) ?? throw f.Invalid("state"),
            ParseDir(f),
            f.Dec32("len"),
            f.Dec32("bytes"),
            f.Dec32("lost"),
            f.Dec32("blocks"),
            f.Dec32("stalls"),
            f.Dec32("buffered"),
            ParseFault(f),
            ParseCause(f));
    }

    /// <summary>Parse the answer of <c>bus burst data</c> (<c>free=&lt;n&gt;</c>).</summary>
    public static uint ParseBurstFree(string data) =>
        new Fields("bus burst data", data, ["free"]).Dec32("free");

    /// <summary>Parse the answer of <c>bus burst abort</c> (<c>bytes=&lt;n&gt;</c>).</summary>
    public static uint ParseBurstBytes(string data) =>
        new Fields("bus burst abort", data, ["bytes"]).Dec32("bytes");

    internal static string BurstCommand(
        string sub, string id, BusTarget target, uint len, ReadOnlySpan<byte> tx, bool unstick) =>
        $"bus burst {sub} {InstanceProtocol.CheckFnId(id)}{target.Arg()}"
        + string.Create(CultureInfo.InvariantCulture, $" len={len}")
        + HexArg("tx", tx) + UnstickArg(unstick);

    /// <summary>Parse the fields of a <c>! BURST_DONE</c> event (after the name).</summary>
    public static BurstDone ParseBurstDone(string rest)
    {
        var f = new Fields(
            "BURST_DONE event",
            rest,
            ["fn", "state", "dir", "bytes", "lost", "blocks", "stalls"]);
        return new BurstDone(
            f.Raw("fn"),
            EndStateOf(f.Raw("state")) ?? throw f.Invalid("state"),
            ParseDir(f),
            f.Dec32("bytes"),
            f.Dec32("lost"),
            f.Dec32("blocks"),
            f.Dec32("stalls"));
    }

    private static SdkException BdCorrupt(string message) =>
        new(ErrorCode.Parse, $"corrupt ! BD block: {message}");

    /// <summary>Decode the bytes of one data block. Strict: the version, the reserved flag
    /// bits and the data length are checked.</summary>
    public static BurstBlock DecodeBurstBlock(ReadOnlySpan<byte> bytes)
    {
        if (bytes.Length == 0)
        {
            throw BdCorrupt("empty block");
        }

        var head = bytes[0];
        if (head >> 4 != BdVersion)
        {
            throw BdCorrupt($"version {head >> 4}");
        }

        var flags = head & 0x0F;
        if ((flags & ~(BdFlagStall | BdFlagEnd)) != 0)
        {
            throw BdCorrupt($"reserved flag bits 0x{flags:x}");
        }

        if (bytes.Length < 1 + BdFixedBytes)
        {
            throw BdCorrupt("block ends inside the header");
        }

        var data = bytes[(1 + BdFixedBytes)..];
        if (data.Length is 0 or > BdDataMax)
        {
            throw BdCorrupt($"{data.Length} data bytes, expected 1 to {BdDataMax}");
        }

        return new BurstBlock(
            (ushort)(bytes[1] | (bytes[2] << 8)),
            (uint)bytes[3] | ((uint)bytes[4] << 8) | ((uint)bytes[5] << 16) | ((uint)bytes[6] << 24),
            (flags & BdFlagStall) != 0,
            (flags & BdFlagEnd) != 0,
            data.ToArray());
    }

    /// <summary>Decode the text after <c>BD </c> of a <c>! BD</c> push line (the base64).</summary>
    public static BurstBlock DecodeBurstPayload(string base64) =>
        DecodeBurstBlock(StreamCodec.Base64Decode(base64.Trim()));

    // ----------------------------------------------------- xfer diag

    /// <summary>Parse the <c>xfer diag</c> answer.</summary>
    public static XferDiag ParseXferDiag(string data)
    {
        var f = new Fields(
            "xfer diag", data, ["maxcycle_us", "maxused", "lost", "stalls", "blocks"]);
        return new XferDiag(
            f.Dec32("maxcycle_us"),
            f.Dec32("maxused"),
            f.Dec64("lost"),
            f.Dec32("stalls"),
            f.Dec64("blocks"));
    }
}
