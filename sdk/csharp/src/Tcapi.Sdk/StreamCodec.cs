namespace Tcapi.Sdk;

/// <summary>The push delivery of <c>subscribe on</c>: decoding of
/// <c>! TS &lt;base64&gt;</c> event blocks (docs/30-usb-protocol.md section 14.2).
/// Mirrors <c>sdk/rust/src/stream.rs</c>. Everything here is pure: the transport
/// feeds it lines, and the golden tests replay the transcripts through the same
/// code.</summary>
public static class StreamCodec
{
    /// <summary>Version of the input-event block this decoder reads (high nibble
    /// of the first byte).</summary>
    public const int BlockVersion = 1;

    /// <summary><c>flags</c> bit 0: a PIO FIFO stall lost an unknown number of events.</summary>
    public const byte FlagStall = 0x01;

    /// <summary><c>flags</c> bit 1: the last block of a subscription.</summary>
    public const byte FlagEnd = 0x02;

    /// <summary>Size of the fixed head: <c>head</c> (1) + <c>seq</c> (2) + <c>count</c> (2).</summary>
    public const int HeadBytes = 5;

    /// <summary>Longest block the device sends (base64 of it is 512 characters).</summary>
    public const int MaxBlockBytes = 384;

    /// <summary><c>change</c> byte that announces a full snapshot.</summary>
    public const byte ChangeSnapshot = 0x80;

    private const string Alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    private static SdkException Corrupt(string message) =>
        new(ErrorCode.Parse, $"corrupt ! TS block: {message}");

    /// <summary>Decode standard base64 with padding. Strict: no whitespace, no
    /// missing padding, no non-zero trailing bits, no URL-safe alphabet.</summary>
    public static byte[] Base64Decode(string text)
    {
        if (text.Length % 4 != 0)
        {
            throw Corrupt("base64 length is not a multiple of 4");
        }

        var output = new List<byte>(text.Length / 4 * 3);
        for (var i = 0; i < text.Length; i += 4)
        {
            var last = i + 4 == text.Length;
            var acc = 0;
            var pad = 0;
            for (var j = 0; j < 4; j++)
            {
                var ch = text[i + j];
                if (ch == '=')
                {
                    // Padding only ends the text: 1 or 2 characters of the last group.
                    if (!last || j < 2)
                    {
                        throw Corrupt("base64 padding in the middle");
                    }

                    pad++;
                    acc <<= 6;
                    continue;
                }

                if (pad > 0)
                {
                    throw Corrupt("base64 character after padding");
                }

                var value = Alphabet.IndexOf(ch, StringComparison.Ordinal);
                if (value < 0)
                {
                    throw Corrupt("base64 character outside the alphabet");
                }

                acc = (acc << 6) | value;
            }

            var b0 = (byte)(acc >> 16);
            var b1 = (byte)(acc >> 8);
            var b2 = (byte)acc;

            // The bits that padding discards must be zero (canonical form).
            if ((pad == 1 && b2 != 0) || (pad == 2 && (b1 != 0 || b2 != 0)))
            {
                throw Corrupt("base64 has non-zero trailing bits");
            }

            output.Add(b0);
            if (pad < 2)
            {
                output.Add(b1);
            }

            if (pad < 1)
            {
                output.Add(b2);
            }
        }

        return [.. output];
    }

    /// <summary>A byte cursor over the block.</summary>
    private ref struct Reader(ReadOnlySpan<byte> data)
    {
        private readonly ReadOnlySpan<byte> _data = data;

        public int Pos { get; private set; }

        public byte U8(string what)
        {
            if (Pos >= _data.Length)
            {
                throw Corrupt($"block ends inside {what}");
            }

            return _data[Pos++];
        }

        public ushort U16(string what)
        {
            var lo = U8(what);
            var hi = U8(what);
            return (ushort)(lo | (hi << 8));
        }

        /// <summary>LEB128, at most 10 bytes and within 64 bits.</summary>
        public ulong Leb(string what)
        {
            ulong value = 0;
            for (var shift = 0; shift < 70; shift += 7)
            {
                var b = U8(what);
                var bits = (ulong)(b & 0x7F);
                if (shift == 63 && bits > 1)
                {
                    throw Corrupt($"{what} does not fit 64 bits");
                }

                value |= bits << shift;
                if ((b & 0x80) == 0)
                {
                    return value;
                }
            }

            throw Corrupt($"{what} is longer than 10 bytes");
        }

        public uint LebU32(string what)
        {
            var value = Leb(what);
            return value <= uint.MaxValue ? (uint)value : throw Corrupt($"{what} does not fit 32 bits");
        }
    }

    /// <summary>Decode the bytes of one block. Strict: the declared <c>count</c>
    /// and the byte length must agree exactly, reserved codes are refused. Null
    /// means a block of another version (function-instance samples), which this
    /// decoder does not read.</summary>
    public static EventBlock? DecodeBlock(ReadOnlySpan<byte> data)
    {
        if (data.Length > MaxBlockBytes)
        {
            throw Corrupt($"{data.Length} bytes exceed the {MaxBlockBytes} byte limit");
        }

        var r = new Reader(data);
        var head = r.U8("head");
        if (head >> 4 != BlockVersion)
        {
            return null;
        }

        var flags = (byte)(head & 0x0F);
        if ((flags & ~(FlagStall | FlagEnd)) != 0)
        {
            throw Corrupt($"reserved flag bits 0x{flags:x}");
        }

        var seq = r.U16("seq");
        var count = r.U16("count");

        // Each event takes at least two bytes, so a count the block cannot hold
        // is refused before anything is allocated.
        if (count * 2 > Math.Max(data.Length - HeadBytes, 0))
        {
            throw Corrupt($"count {count} does not fit in {data.Length} bytes");
        }

        var lost = r.Leb("lost");
        var ticks = r.Leb("time0");
        var kindCode = r.U8("time_kind0");
        if (kindCode > (byte)TimeKind.Holdover)
        {
            throw Corrupt($"time_kind0 {kindCode} is not 0-2");
        }

        var pins = r.LebU32("pins0");
        var events = new List<InputEvent>(count);
        for (var i = 0; i < count; i++)
        {
            var dt = r.LebU32("dt");
            ticks = ulong.MaxValue - ticks < dt
                ? throw Corrupt($"time of event {i} overflows 64 bits")
                : ticks + dt;
            var change = r.U8("change");
            if (change <= 0x3F)
            {
                var bit = 1u << (change >> 1);
                pins = (change & 1) != 0 ? pins | bit : pins & ~bit;
            }
            else if (change == ChangeSnapshot)
            {
                pins = r.LebU32("snapshot");
            }
            else
            {
                throw Corrupt($"reserved change byte 0x{change:x2}");
            }

            events.Add(new InputEvent(ticks, pins));
        }

        if (r.Pos != data.Length)
        {
            throw Corrupt($"{data.Length - r.Pos} bytes follow the {count} events");
        }

        return new EventBlock(
            seq,
            (flags & FlagStall) != 0,
            (flags & FlagEnd) != 0,
            lost,
            (TimeKind)kindCode,
            events);
    }

    /// <summary>Decode the text after <c>TS </c> of a <c>! TS</c> push line (the
    /// base64). See <see cref="DecodeBlock"/> for null.</summary>
    public static EventBlock? DecodeTsPayload(string text) => DecodeBlock(Base64Decode(text.Trim()));

    /// <summary>The block number and the END flag of a block whose base64 text
    /// decodes far enough to read them, even when the rest of the block is damaged.</summary>
    internal static (ushort Seq, bool End)? PeekHead(string text)
    {
        byte[] data;
        try
        {
            data = Base64Decode(text.Trim());
        }
        catch (SdkException)
        {
            return null;
        }

        return data.Length >= 3 && data[0] >> 4 == BlockVersion
            ? ((ushort)(data[1] | (data[2] << 8)), (data[0] & FlagEnd) != 0)
            : null;
    }
}

/// <summary>Follows the block numbers of one subscription and reports what the
/// host finds missing (SPEC-XFER-LOSS-003: <c>seq</c> continuity only, no CRC).
/// Not thread safe: the transport calls it under its own lock.</summary>
public sealed class StreamMonitor
{
    private const int SeqMod = 0x10000;

    /// <summary>A block this far behind (or less) the expected one is a repeat or
    /// an older block; further back it is read as ahead across the wrap (a gap).</summary>
    private const int MaxDuplicateDistance = (SeqMod / 2) - 1;

    /// <summary>The <c>seq</c> the next block must carry; null until the first
    /// block after a (re)sync has been seen. A new monitor expects a new
    /// subscription (<c>seq</c> 0 first).</summary>
    public int? Expected { get; set; } = 0;

    /// <summary>The device state is unknown (a <c>subscribe on</c> / <c>off</c>
    /// went unconfirmed): accept the next block whatever its number.</summary>
    public void Resync() => Expected = null;

    /// <summary>The device starts a new subscription (<c>subscribe on</c> sent, or
    /// the <c>END</c> block seen): the next block is number 0.</summary>
    public void Restart() => Expected = 0;

    /// <summary>Account for one decoded block; a gap in <c>seq</c> is a loss. A
    /// <c>seq</c> that is not ahead of the expected one (a repeat or an older
    /// block: the distance back is less than half the number space) is a
    /// duplicate: no loss, and the count does not move.</summary>
    public SeqGapLoss? Observe(EventBlock block)
    {
        SeqGapLoss? loss = null;
        if (Expected is { } expected)
        {
            var behind = (expected - block.Seq + SeqMod) % SeqMod;
            if (behind is >= 1 and <= MaxDuplicateDistance)
            {
                return null;
            }

            if (expected != block.Seq)
            {
                loss = new SeqGapLoss(
                    (ushort)expected, block.Seq, (ushort)((block.Seq - expected + SeqMod) % SeqMod));
            }
        }

        // The END block closes the subscription; the next one starts at 0.
        Expected = block.End ? 0 : (block.Seq + 1) % SeqMod;
        return loss;
    }

    /// <summary>Account for a <c>! TS</c> line (the text after <c>! TS </c>) that
    /// did not decode: always a loss. When its <c>seq</c> can still be read the
    /// count stays in step, so the next good block does not report the same hole
    /// again; a damaged END block leaves the next block expected at 0.</summary>
    public CorruptLoss ObserveCorrupt(string text, string reason)
    {
        Expected = StreamCodec.PeekHead(text) switch
        {
            null => null,
            { End: true } => 0,
            { Seq: var seq } => (seq + 1) % SeqMod,
        };
        return new CorruptLoss(reason);
    }
}
