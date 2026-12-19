using System.Globalization;

namespace Tcapi.Sdk;

/// <summary>The <c>key=value</c> fields of one response line, checked against
/// the exact key set the protocol documents for it. Mirrors <c>Fields</c> of
/// <c>sdk/rust/src/protocol.rs</c>: every key in <c>keys</c> must be present
/// exactly once, the keys in <c>optional</c> may appear (at most once), and no
/// other key may appear; the order is free.</summary>
internal sealed class Fields
{
    private readonly string _ctx;
    private readonly string _data;
    private readonly Dictionary<string, string> _pairs = new(StringComparer.Ordinal);

    public Fields(string ctx, string data, string[] keys, string[]? optional = null)
    {
        _ctx = ctx;
        _data = data;
        foreach (var token in data.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
        {
            var eq = token.IndexOf('=');
            if (eq < 0)
            {
                throw Error($"token without '=' ({token})");
            }

            var key = token[..eq];
            if (!keys.Contains(key) && optional?.Contains(key) != true)
            {
                throw Error($"unexpected key {key}=");
            }

            if (!_pairs.TryAdd(key, token[(eq + 1)..]))
            {
                throw Error($"duplicate key {key}=");
            }
        }

        foreach (var key in keys)
        {
            if (!_pairs.ContainsKey(key))
            {
                throw Error($"missing {key}= field");
            }
        }
    }

    /// <summary>Whether the optional or required key was given.</summary>
    public bool Has(string key) => _pairs.ContainsKey(key);

    public string Raw(string key) =>
        _pairs.TryGetValue(key, out var value) ? value : throw Invalid(key);

    /// <summary>The value of an optional key, null when it is absent.</summary>
    public string? Opt(string key) => _pairs.GetValueOrDefault(key);

    public SdkException Invalid(string key) =>
        new(ErrorCode.Parse, $"invalid {key}= value in {_ctx}: {_data}");

    private SdkException Error(string message) =>
        new(ErrorCode.Parse, $"{message} in {_ctx}: {_data}");

    private static bool AllDigits(string s) =>
        s.Length > 0 && s.All(c => c is >= '0' and <= '9');

    /// <summary>Plain decimal integer of the value of <paramref name="key"/>, up
    /// to <paramref name="max"/>.</summary>
    public ulong Dec(string key, ulong max) => DecOf(key, Raw(key), max);

    /// <summary>The plain decimal integer in <paramref name="raw"/>, read for
    /// <paramref name="key"/>.</summary>
    public ulong DecOf(string key, string raw, ulong max) =>
        AllDigits(raw)
        && ulong.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out var v)
        && v <= max
            ? v
            : throw Invalid(key);

    public byte Dec8(string key) => (byte)Dec(key, byte.MaxValue);

    public ushort Dec16(string key) => (ushort)Dec(key, ushort.MaxValue);

    public uint Dec32(string key) => (uint)Dec(key, uint.MaxValue);

    public ulong Dec64(string key) => Dec(key, ulong.MaxValue);

    /// <summary>Signed decimal integer (<c>-8</c>, <c>+3</c>, <c>5</c>) within
    /// the range.</summary>
    public int Signed(string key, int min, int max)
    {
        var raw = Raw(key);
        var digits = raw.Length > 0 && raw[0] is '+' or '-' ? raw[1..] : raw;
        return AllDigits(digits)
            && long.TryParse(
                raw, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var v)
            && v >= min && v <= max
                ? (int)v
                : throw Invalid(key);
    }

    /// <summary>A decimal number with an optional fraction (<c>1500</c>,
    /// <c>1500.0</c>, <c>-38461.54</c>); no exponent, no <c>inf</c>, no
    /// <c>nan</c>.</summary>
    public double Number(string key) => NumberOf(key, Raw(key));

    /// <summary>The decimal number in <paramref name="raw"/>, read for
    /// <paramref name="key"/>.</summary>
    public double NumberOf(string key, string raw) =>
        IsDecimal(raw)
        && double.TryParse(
            raw, NumberStyles.AllowLeadingSign | NumberStyles.AllowDecimalPoint,
            CultureInfo.InvariantCulture, out var v)
            ? v
            : throw Invalid(key);

    /// <summary><c>[+-]digits[.digits]</c>: the form of a decimal on the wire.</summary>
    internal static bool IsDecimal(string text)
    {
        var body = text.Length > 0 && text[0] is '+' or '-' ? text[1..] : text;
        var dot = body.IndexOf('.');
        return dot < 0
            ? AllDigits(body)
            : AllDigits(body[..dot]) && AllDigits(body[(dot + 1)..]);
    }

    /// <summary><c>0</c> or <c>1</c>.</summary>
    public bool Flag(string key) => Raw(key) switch
    {
        "0" => false,
        "1" => true,
        _ => throw Invalid(key),
    };

    /// <summary><c>true</c> or <c>false</c>.</summary>
    public bool Boolean(string key) => Raw(key) switch
    {
        "true" => true,
        "false" => false,
        _ => throw Invalid(key),
    };

    /// <summary>Hex digits, an even number of them (<c>data=aabbcc</c>), as bytes.</summary>
    public byte[] HexBytes(string key) => HexText.Decode(Raw(key)) ?? throw Invalid(key);
}

/// <summary>Hex digits on the wire: <c>aabbcc</c> for bytes, <c>0x&lt;HEX&gt;</c>
/// words for the values of shift registers.</summary>
internal static class HexText
{
    /// <summary>The bytes of an even number of hex digits (either case), or null.</summary>
    public static byte[]? Decode(string text)
    {
        if (text.Length % 2 != 0 || !text.All(char.IsAsciiHexDigit))
        {
            return null;
        }

        return Convert.FromHexString(text);
    }

    /// <summary>Lower case hex of <paramref name="bytes"/>.</summary>
    public static string Encode(ReadOnlySpan<byte> bytes) =>
        Convert.ToHexString(bytes).ToLowerInvariant();
}
