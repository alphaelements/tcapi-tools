using System.Globalization;

namespace Tcapi.Sdk;

// The commands of the buses (Bus.cs): SPI, I2C, UART, the one-shot transaction
// `bus xfer`, the on-board sequence `bus seq` and the bulk transfer `bus burst`,
// and `xfer diag`. Data is passed as bytes and the SDK writes and reads the hex.
// A failure is an SdkException, as for every other command.
public sealed partial class Connection
{
    // --- one-shot transaction ---

    /// <summary><c>bus xfer &lt;id&gt; [addr=&lt;a&gt;|cs=&lt;n&gt;] [tx=&lt;hex&gt;] [rx=&lt;n&gt;]
    /// [unstick=1]</c> — one transfer on an SPI or I2C instance, whichever kind the id
    /// names. The answer has the form of the kind (<c>Wrote</c> is set for I2C only).</summary>
    public XferResult BusXfer(
        string id,
        BusTarget target,
        ReadOnlySpan<byte> tx,
        uint? rx = null,
        bool unstick = false,
        CancellationToken cancellationToken = default) =>
        Query(
            BusProtocol.BusXferCommand(id, target, tx, rx, unstick),
            BusProtocol.ParseXferResult,
            cancellationToken);

    // --- spi ---

    /// <summary><c>spi caps</c> — the limits of the SPI controller.</summary>
    public SpiCaps SpiCaps(CancellationToken cancellationToken = default) =>
        Query("spi caps", BusProtocol.ParseSpiCaps, cancellationToken);

    /// <summary><c>spi cfg &lt;id&gt; ...</c> — replace the configuration of an SPI instance and
    /// start it; answers the values the controller keeps.</summary>
    public SpiConfig SpiCfg(
        string id, SpiCfg cfg, CancellationToken cancellationToken = default) =>
        Query(BusProtocol.SpiCfgCommand(id, cfg), BusProtocol.ParseSpiConfig, cancellationToken);

    /// <summary><c>spi xfer &lt;id&gt; [cs=&lt;n&gt;] [tx=&lt;hex&gt;] [rx=&lt;n&gt;]</c> — one CS frame of
    /// <c>max(tx, rx)</c> words. A word of n bits is <c>ceil(n / 8)</c> bytes, big
    /// endian.</summary>
    public XferResult SpiXfer(
        string id,
        byte? cs,
        ReadOnlySpan<byte> tx,
        uint? rx = null,
        CancellationToken cancellationToken = default) =>
        Query(
            BusProtocol.SpiXferCommand(id, cs, tx, rx),
            BusProtocol.ParseXferResult,
            cancellationToken);

    // --- i2c ---

    /// <summary><c>i2c caps</c> — the limits of the I2C controller.</summary>
    public I2cCaps I2cCaps(CancellationToken cancellationToken = default) =>
        Query("i2c caps", BusProtocol.ParseI2cCaps, cancellationToken);

    /// <summary><c>i2c cfg &lt;id&gt; ...</c> — replace the configuration of an I2C instance and
    /// start it; answers the values the controller keeps.</summary>
    public I2cConfig I2cCfg(
        string id, I2cCfg cfg, CancellationToken cancellationToken = default) =>
        Query(BusProtocol.I2cCfgCommand(id, cfg), BusProtocol.ParseI2cConfig, cancellationToken);

    /// <summary><c>i2c read &lt;id&gt; addr=&lt;a&gt; rx=&lt;n&gt; [unstick=1]</c> — read
    /// <paramref name="rx"/> bytes.</summary>
    public XferResult I2cRead(
        string id,
        ushort addr,
        uint rx,
        bool unstick = false,
        CancellationToken cancellationToken = default) =>
        Query(
            BusProtocol.I2cCommand("read", id, addr, [], rx, unstick),
            BusProtocol.ParseXferResult,
            cancellationToken);

    /// <summary><c>i2c write &lt;id&gt; addr=&lt;a&gt; tx=&lt;hex&gt; [unstick=1]</c> — write
    /// <paramref name="tx"/>.</summary>
    public XferResult I2cWrite(
        string id,
        ushort addr,
        ReadOnlySpan<byte> tx,
        bool unstick = false,
        CancellationToken cancellationToken = default) =>
        Query(
            BusProtocol.I2cCommand("write", id, addr, tx, null, unstick),
            BusProtocol.ParseXferResult,
            cancellationToken);

    /// <summary><c>i2c write_read &lt;id&gt; addr=&lt;a&gt; tx=&lt;hex&gt; rx=&lt;n&gt;
    /// [unstick=1]</c> — write, then read after a repeated START, in one transaction.</summary>
    public XferResult I2cWriteRead(
        string id,
        ushort addr,
        ReadOnlySpan<byte> tx,
        uint rx,
        bool unstick = false,
        CancellationToken cancellationToken = default) =>
        Query(
            BusProtocol.I2cCommand("write_read", id, addr, tx, rx, unstick),
            BusProtocol.ParseXferResult,
            cancellationToken);

    /// <summary><c>i2c scan &lt;id&gt; [unstick=1]</c> — ask 0x08 to 0x77 with an address-only
    /// write and list the ones that acknowledged.</summary>
    public I2cScan I2cScan(
        string id, bool unstick = false, CancellationToken cancellationToken = default) =>
        Query(
            $"i2c scan {InstanceProtocol.CheckFnId(id)}{BusProtocol.UnstickArg(unstick)}",
            BusProtocol.ParseI2cScan,
            cancellationToken);

    // --- uart ---

    /// <summary><c>uart caps</c> — the limits of the UART controller.</summary>
    public UartCaps UartCaps(CancellationToken cancellationToken = default) =>
        Query("uart caps", BusProtocol.ParseUartCaps, cancellationToken);

    /// <summary><c>uart cfg &lt;id&gt; ...</c> — replace the configuration of a UART instance and
    /// start it; answers the baud rate the divider really gives.</summary>
    public UartConfig UartCfg(
        string id, UartCfg cfg, CancellationToken cancellationToken = default) =>
        Query(BusProtocol.UartCfgCommand(id, cfg), BusProtocol.ParseUartConfig, cancellationToken);

    /// <summary><c>uart send &lt;id&gt; tx=&lt;hex&gt;</c> — queue bytes for sending; returns the
    /// number queued. The end of the frame is <c>! UART_TX_DONE</c>.</summary>
    public uint UartSend(
        string id, ReadOnlySpan<byte> tx, CancellationToken cancellationToken = default) =>
        Query(
            $"uart send {InstanceProtocol.CheckFnId(id)}{BusProtocol.HexArg("tx", tx)}",
            BusProtocol.ParseUartQueued,
            cancellationToken);

    /// <summary><c>uart rx &lt;id&gt; on|off</c> — start or stop the receive push
    /// (<c>! UART_RX</c>).</summary>
    public void UartRx(string id, bool on, CancellationToken cancellationToken = default)
    {
        var command = $"uart rx {InstanceProtocol.CheckFnId(id)} {(on ? "on" : "off")}";
        Parsed(
            _transport.Command(command, cancellationToken),
            data =>
            {
                var f = new Fields("uart rx", data, ["rx"]);
                return f.Raw("rx") switch
                {
                    "on" when on => true,
                    "off" when !on => true,
                    _ => throw f.Invalid("rx"),
                };
            });
    }

    // --- sequences ---

    /// <summary><c>bus seq caps</c> — the limits of the on-board sequence.</summary>
    public SeqCaps BusSeqCaps(CancellationToken cancellationToken = default) =>
        Query("bus seq caps", BusProtocol.ParseSeqCaps, cancellationToken);

    /// <summary><c>bus seq begin &lt;id&gt;</c> — start collecting a sequence that does not fit
    /// one line.</summary>
    public void BusSeqBegin(string id, CancellationToken cancellationToken = default) =>
        Send("bus seq begin " + InstanceProtocol.CheckFnId(id), cancellationToken);

    /// <summary><c>bus seq add &lt;id&gt; &lt;ops...&gt;</c> — add operations to the collected
    /// sequence (at most 256 operations and 4096 bytes in all; the count so far is in
    /// <see cref="SeqStatus.Building"/> of <see cref="BusSeqResult"/>).</summary>
    public void BusSeqAdd(
        string id, IReadOnlyList<SeqOp> ops, CancellationToken cancellationToken = default) =>
        Send(BusProtocol.SeqCommand("add", id, ops), cancellationToken);

    /// <summary><c>bus seq run &lt;id&gt; &lt;ops...&gt;</c> — check the operations and start them
    /// as a new sequence. At least one operation is required; to run the ones collected
    /// with <see cref="BusSeqBegin"/> and <see cref="BusSeqAdd"/>, use
    /// <see cref="BusSeqRunStaged"/>. The end is <c>! SEQ_DONE</c>.</summary>
    public SeqStarted BusSeqRun(
        string id, IReadOnlyList<SeqOp> ops, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(ops);
        return ops.Count == 0
            ? throw new SdkException(
                ErrorCode.InvalidArgument,
                "BusSeqRun needs at least one operation (BusSeqRunStaged runs the collected ones)")
            : Query(
                BusProtocol.SeqCommand("run", id, ops),
                BusProtocol.ParseSeqStarted,
                cancellationToken);
    }

    /// <summary><c>bus seq run &lt;id&gt;</c> — check and start the operations collected with
    /// <see cref="BusSeqBegin"/> and <see cref="BusSeqAdd"/>. The end is
    /// <c>! SEQ_DONE</c>.</summary>
    public SeqStarted BusSeqRunStaged(string id, CancellationToken cancellationToken = default) =>
        Query(
            BusProtocol.SeqCommand("run", id, []),
            BusProtocol.ParseSeqStarted,
            cancellationToken);

    /// <summary><c>bus seq abort &lt;id&gt;</c> — stop the running sequence; returns the step it
    /// was at.</summary>
    public uint BusSeqAbort(string id, CancellationToken cancellationToken = default) =>
        Query(
            "bus seq abort " + InstanceProtocol.CheckFnId(id),
            BusProtocol.ParseSeqAborted,
            cancellationToken);

    /// <summary><c>bus seq result &lt;id&gt; [offset=&lt;n&gt;] [len=&lt;n&gt;]</c> — state,
    /// position, error, times and the bytes read (at most <c>ResultChunk</c> a call); while a
    /// sequence is being collected, the operations collected so far.</summary>
    public SeqStatus BusSeqResult(
        string id,
        uint? offset = null,
        uint? len = null,
        CancellationToken cancellationToken = default)
    {
        var command = "bus seq result " + InstanceProtocol.CheckFnId(id)
            + (offset is { } o ? string.Create(CultureInfo.InvariantCulture, $" offset={o}") : "")
            + (len is { } l ? string.Create(CultureInfo.InvariantCulture, $" len={l}") : "");
        return Query(command, BusProtocol.ParseSeqStatus, cancellationToken);
    }

    // --- bursts ---

    /// <summary><c>bus burst caps</c> — the limits of bulk transfers.</summary>
    public BurstCaps BusBurstCaps(CancellationToken cancellationToken = default) =>
        Query("bus burst caps", BusProtocol.ParseBurstCaps, cancellationToken);

    /// <summary><c>bus burst rx &lt;id&gt; ... len=&lt;n&gt; [tx=&lt;hex&gt;] [unstick=1]</c> — open a
    /// receive burst. The data arrives as <see cref="BurstBlock"/> events and the end as a
    /// <see cref="BurstDone"/>; judge them with a <see cref="BurstReceiver"/>.</summary>
    public BurstRxStarted BusBurstRx(
        string id,
        BusTarget target,
        uint len,
        ReadOnlySpan<byte> tx,
        bool unstick = false,
        CancellationToken cancellationToken = default) =>
        Query(
            BusProtocol.BurstCommand("rx", id, target, len, tx, unstick),
            BusProtocol.ParseBurstRxStarted,
            cancellationToken);

    /// <summary><c>bus burst tx &lt;id&gt; ... len=&lt;n&gt; [unstick=1]</c> — open a transmit
    /// burst; give the data with <see cref="BusBurstData"/>.</summary>
    public BurstTxStarted BusBurstTx(
        string id,
        BusTarget target,
        uint len,
        bool unstick = false,
        CancellationToken cancellationToken = default) =>
        Query(
            BusProtocol.BurstCommand("tx", id, target, len, [], unstick),
            BusProtocol.ParseBurstTxStarted,
            cancellationToken);

    /// <summary><c>bus burst data &lt;id&gt; &lt;hex&gt;</c> — hand bytes to the transmit burst;
    /// returns the free room of the buffer. A refusal because the data does not fit is a
    /// <see cref="BusyException"/> with <see cref="BusyException.Free"/> set: nothing was
    /// taken, send the same bytes again later.</summary>
    public uint BusBurstData(
        string id, ReadOnlySpan<byte> data, CancellationToken cancellationToken = default)
    {
        if (data.Length == 0)
        {
            throw new SdkException(ErrorCode.InvalidArgument, "burst data needs at least one byte");
        }

        return Query(
            $"bus burst data {InstanceProtocol.CheckFnId(id)} {HexText.Encode(data)}",
            BusProtocol.ParseBurstFree,
            cancellationToken);
    }

    /// <summary><c>bus burst abort &lt;id&gt;</c> — stop the burst and close the frame; returns
    /// the bytes moved on the bus.</summary>
    public uint BusBurstAbort(string id, CancellationToken cancellationToken = default) =>
        Query(
            "bus burst abort " + InstanceProtocol.CheckFnId(id),
            BusProtocol.ParseBurstBytes,
            cancellationToken);

    /// <summary><c>bus burst stat &lt;id&gt;</c> — where the burst stands.</summary>
    public BurstStat BusBurstStat(string id, CancellationToken cancellationToken = default) =>
        Query(
            "bus burst stat " + InstanceProtocol.CheckFnId(id),
            BusProtocol.ParseBurstStat,
            cancellationToken);

    // --- stream ---

    /// <summary><c>xfer diag</c> — the counters of the event stream: the longest superloop
    /// pass, the fullest the event buffer got, the events lost, the stalls and the blocks
    /// sent.</summary>
    public XferDiag XferDiag(CancellationToken cancellationToken = default) =>
        Query("xfer diag", BusProtocol.ParseXferDiag, cancellationToken);
}
