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

    /// <summary>Version of the shift block (periodic samples of a shift register
    /// instance, docs/30-usb-protocol.md section 14.12).</summary>
    public const int ShiftBlockVersion = 2;

    /// <summary>Longest instance id of a shift block.</summary>
    private const int ShiftIdMax = 12;

    /// <summary>Widest sample of a shift block, in bits.</summary>
    private const int ShiftBitsMax = 512;

    /// <summary>Most samples one shift block carries.</summary>
    private const int ShiftSamplesMax = 32;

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

        public ReadOnlySpan<byte> Take(int n, string what)
        {
            if (n > _data.Length - Pos)
            {
                throw Corrupt($"block ends inside {what}");
            }

            var slice = _data.Slice(Pos, n);
            Pos += n;
            return slice;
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

    /// <summary>Decode the bytes of one shift block (section 14.12). Strict:
    /// reserved flags, ranges and the exact length are checked.</summary>
    public static ShiftBlock DecodeShiftBlock(ReadOnlySpan<byte> data)
    {
        if (data.Length > MaxBlockBytes)
        {
            throw Corrupt($"{data.Length} bytes exceed the {MaxBlockBytes} byte limit");
        }

        var r = new Reader(data);
        var head = r.U8("head");
        if (head >> 4 != ShiftBlockVersion)
        {
            throw Corrupt($"shift block version {head >> 4}");
        }

        if ((head & 0x0F) != 0)
        {
            throw Corrupt($"reserved flag bits 0x{head & 0x0F:x}");
        }

        var seq = r.U16("seq");
        var idLength = r.U8("id_len");
        if (idLength is < 1 or > ShiftIdMax)
        {
            throw Corrupt($"id length {idLength} is not 1-{ShiftIdMax}");
        }

        var idBytes = r.Take(idLength, "id");
        foreach (var b in idBytes)
        {
            if (b is <= 0x20 or >= 0x7F)
            {
                throw Corrupt("id is not ASCII text");
            }
        }

        var function = System.Text.Encoding.ASCII.GetString(idBytes);
        var bits = r.U16("bits");
        if (bits is < 1 or > ShiftBitsMax)
        {
            throw Corrupt($"{bits} bits is not 1-{ShiftBitsMax}");
        }

        var count = r.U8("count");
        if (count > ShiftSamplesMax)
        {
            throw Corrupt($"{count} samples exceed the {ShiftSamplesMax} a block carries");
        }

        var lost = r.Leb("lost");
        var width = (bits + 7) / 8;
        var samples = new List<ShiftBlockSample>(count);
        TimeKind? kind = null;
        if (count > 0)
        {
            var code = r.U8("time_kind");
            kind = code <= (byte)TimeKind.Holdover
                ? (TimeKind)code
                : throw Corrupt($"time_kind {code} is not 0-2");
            var ticks = r.Leb("time0");
            var period = r.Leb("k0");
            samples.Add(new ShiftBlockSample(period, ticks, r.Take(width, "value").ToArray()));
            for (var i = 1; i < count; i++)
            {
                var dk = r.Leb("dk");
                var dt = r.Leb("dt");
                period = ulong.MaxValue - period < dk
                    ? throw Corrupt($"period of sample {i} overflows 64 bits")
                    : period + dk;
                ticks = ulong.MaxValue - ticks < dt
                    ? throw Corrupt($"time of sample {i} overflows 64 bits")
                    : ticks + dt;
                samples.Add(new ShiftBlockSample(period, ticks, r.Take(width, "value").ToArray()));
            }
        }

        if (r.Pos != data.Length)
        {
            throw Corrupt($"{data.Length - r.Pos} bytes follow the {count} samples");
        }

        return new ShiftBlock(seq, function, bits, lost, kind, samples);
    }

    /// <summary>Decode the bytes of one <c>! TS</c> block of either version: an
    /// <see cref="EventBlock"/> (version 1), a <see cref="ShiftBlock"/> (version
    /// 2), or null for a block version this decoder does not know.</summary>
    public static PushEvent? DecodeTsBlock(ReadOnlySpan<byte> data) =>
        data.Length > 0 && data[0] >> 4 == ShiftBlockVersion
            ? DecodeShiftBlock(data)
            : DecodeBlock(data);

    /// <summary>Decode the text after <c>TS </c> of a <c>! TS</c> push line (the
    /// base64). See <see cref="DecodeTsBlock"/> for null.</summary>
    public static PushEvent? DecodeTsLine(string text) => DecodeTsBlock(Base64Decode(text.Trim()));

    /// <summary>The block version, block number and END flag of a block whose
    /// base64 text decodes far enough to read them, even when the rest of the
    /// block is damaged.</summary>
    internal static (int Version, ushort Seq, bool End)? PeekHead(string text)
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

        return data.Length >= 3
            ? (data[0] >> 4, (ushort)(data[1] | (data[2] << 8)), (data[0] & FlagEnd) != 0)
            : null;
    }
}

/// <summary>Follows the block numbers of one subscription and reports what the
/// host finds missing (SPEC-XFER-LOSS-003: <c>seq</c> continuity only, no CRC). The
/// input event blocks (version 1) and the shift blocks (version 2) have a
/// numbering each. Not thread safe: the transport calls it under its own lock.</summary>
public sealed class StreamMonitor
{
    private const int SeqMod = 0x10000;

    /// <summary>A block this far behind (or less) the expected one is a repeat or
    /// an older block; further back it is read as ahead across the wrap (a gap).</summary>
    private const int MaxDuplicateDistance = (SeqMod / 2) - 1;

    /// <summary>The <c>seq</c> the next input event block must carry; null until the
    /// first block after a (re)sync has been seen. A new monitor expects a new
    /// subscription (<c>seq</c> 0 first).</summary>
    public int? Expected { get; set; } = 0;

    /// <summary>The same for the shift blocks.</summary>
    public int? ShiftExpected { get; set; } = 0;

    /// <summary>The device state is unknown (a <c>subscribe on</c> / <c>off</c>
    /// went unconfirmed): accept the next block whatever its number.</summary>
    public void Resync()
    {
        Expected = null;
        ShiftExpected = null;
    }

    /// <summary>The device starts a new subscription (<c>subscribe on</c> sent, or
    /// the <c>END</c> block seen): the next block is number 0.</summary>
    public void Restart()
    {
        Expected = 0;
        ShiftExpected = 0;
    }

    /// <summary>What the <c>seq</c> of a block does to the count of one numbering:
    /// a repeat or an older block (<paramref name="duplicate"/>: no loss, the count
    /// does not move), or the next one with the loss, if blocks are missing before it.</summary>
    private static SeqGapLoss? Follow(
        BlockStream stream, int? expected, ushort seq, out bool duplicate)
    {
        duplicate = false;
        if (expected is not { } exp)
        {
            return null;
        }

        var behind = (exp - seq + SeqMod) % SeqMod;
        if (behind is >= 1 and <= MaxDuplicateDistance)
        {
            duplicate = true;
            return null;
        }

        return exp != seq
            ? new SeqGapLoss((ushort)exp, seq, (ushort)((seq - exp + SeqMod) % SeqMod), stream)
            : null;
    }

    /// <summary>Account for one decoded block; a gap in <c>seq</c> is a loss. A
    /// <c>seq</c> that is not ahead of the expected one (a repeat or an older
    /// block: the distance back is less than half the number space) is a
    /// duplicate: no loss, and the count does not move.</summary>
    public SeqGapLoss? Observe(EventBlock block)
    {
        var loss = Follow(BlockStream.Inputs, Expected, block.Seq, out var duplicate);
        if (duplicate)
        {
            return null;
        }

        // The END block closes the subscription; the next one starts at 0, for
        // the shift blocks too.
        if (block.End)
        {
            Restart();
        }
        else
        {
            Expected = (block.Seq + 1) % SeqMod;
        }

        return loss;
    }

    /// <summary>Account for one decoded shift block, like <see cref="Observe"/> for
    /// the input event blocks.</summary>
    public SeqGapLoss? ObserveShift(ShiftBlock block)
    {
        var loss = Follow(BlockStream.Shift, ShiftExpected, block.Seq, out var duplicate);
        if (duplicate)
        {
            return null;
        }

        ShiftExpected = (block.Seq + 1) % SeqMod;
        return loss;
    }

    /// <summary>Account for a <c>! TS</c> line (the text after <c>! TS </c>) that did
    /// not decode: always a loss. When its <c>seq</c> can still be read the count stays
    /// in step, so the next good block does not report the same hole again; a damaged
    /// END block leaves the next block expected at 0. A damaged shift block moves only
    /// the shift numbering; when the head cannot be read, which numbering broke is
    /// unknown and both accept the next block whatever its number.</summary>
    public CorruptLoss ObserveCorrupt(string text, string reason)
    {
        BlockStream? stream = null;
        switch (StreamCodec.PeekHead(text))
        {
            case { Version: StreamCodec.ShiftBlockVersion, Seq: var seq }:
                ShiftExpected = (seq + 1) % SeqMod;
                stream = BlockStream.Shift;
                break;
            case { Version: StreamCodec.BlockVersion } head:
                if (head.End)
                {
                    Restart();
                }
                else
                {
                    Expected = (head.Seq + 1) % SeqMod;
                }

                stream = BlockStream.Inputs;
                break;
            default:
                Resync();
                break;
        }

        return new CorruptLoss(reason, stream);
    }
}
