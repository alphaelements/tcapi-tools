namespace Tcapi.Sdk;

/// <summary>
/// Error category carried by <see cref="SdkException"/>. Mirrors
/// <c>sdk/rust/src/error.rs</c>; every error name the device can answer and
/// every SDK-level condition has a distinct value (docs/sdk-api-design.md
/// section 4).
/// </summary>
public enum ErrorCode
{
    // Device errors (from ERR responses)
    BadParam,
    BadMap,
    Busy,
    Flash,
    TooLong,
    NotArmed,
    SyncState,
    NoResource,

    /// <summary><c>ERR SYNC_START_PAST</c>: the time of <c>sync start_at</c> has
    /// passed (or is closer than the device needs to arm).</summary>
    SyncStartPast,

    /// <summary><c>ERR OUT_OF_RANGE</c>: a value is outside what the device can do.</summary>
    OutOfRange,

    /// <summary><c>ERR OWNED_BY_FN owner=fn.&lt;id&gt;</c>: the pin belongs to a function
    /// instance. Raised as <see cref="OwnedByFnException"/>.</summary>
    OwnedByFn,

    /// <summary><c>ERR NAK at=&lt;addr|addr_r|data&lt;i&gt;&gt;</c>: an I2C target did not
    /// acknowledge. Raised as <see cref="NakException"/>.</summary>
    Nak,

    /// <summary><c>ERR TIMEOUT</c>: a bus step timed out (not the host-side
    /// <see cref="Timeout"/>).</summary>
    BusTimeout,

    /// <summary><c>ERR ARB_LOST</c>: I2C arbitration was lost.</summary>
    ArbLost,

    /// <summary><c>ERR BUS_STUCK lines=&lt;sda|scl|sda_scl&gt;</c>: a bus line is held low.
    /// Raised as <see cref="BusStuckException"/>.</summary>
    BusStuck,

    /// <summary><c>ERR INTERNAL</c>: the device could not encode its answer.</summary>
    Internal,
    NotRunning,
    UnknownCmd,
    LineTooLong,

    /// <summary>Binary transport only; a text device never answers it.</summary>
    BadCommand,

    /// <summary>HID transport only; a text device never answers it.</summary>
    TransportNotSupported,

    /// <summary><c>ERR FAILSAFE</c>: the failsafe latch is set and the command
    /// would move an output away from its <c>def</c>. Check <c>safety</c>, then
    /// <c>failsafe clear</c>.</summary>
    Failsafe,

    /// <summary><c>ERR EXCLUSIVE group=&lt;i&gt; mask=0x%08x</c>: the instruction would put
    /// two or more pins of an exclusive group ON. Raised as
    /// <see cref="ExclusiveException"/>, which carries the group and its mask.</summary>
    Exclusive,

    /// <summary>Any other <c>ERR &lt;NAME&gt;</c>; the raw name is in the message.</summary>
    UnknownDevice,

    // SDK errors
    Connection,
    Io,
    Parse,

    /// <summary>Rejected by host-side validation; nothing was sent.</summary>
    InvalidArgument,
    Timeout,
    NoDevice,
    MultipleDevices,
    Disconnected,
    UnsupportedFirmware,

    /// <summary>The device speaks the wire that came before the dio main wire:
    /// its <c>caps</c> has no <c>tick_hz</c>, or its <c>map get</c> is
    /// <c>v=2</c>. It still says <c>proto=2</c>, so the connection opens and
    /// the first command that shows the difference fails with this code.</summary>
    OldWire,

    /// <summary>The <c>safety</c> / <c>excl get</c> read-back after
    /// <see cref="Connection.ApplySafety"/> differs from the applied file (the
    /// message lists the differences).</summary>
    SafetyMismatch,
}

/// <summary>Typed SDK error. All failures raised by the SDK are instances
/// of this class with a specific <see cref="Code"/>.</summary>
public class SdkException : Exception
{
    public ErrorCode Code { get; }

    public SdkException(ErrorCode code, string message)
        : base(message)
    {
        Code = code;
    }

    public SdkException(ErrorCode code, string message, Exception innerException)
        : base(message, innerException)
    {
        Code = code;
    }

    /// <summary>Map the text after <c>ERR </c> to a typed error. The first
    /// token is the error name; further <c>key=value</c> tokens are data and
    /// never make the line unparseable. <c>EXCLUSIVE</c>, <c>OWNED_BY_FN</c>,
    /// <c>NAK</c> and <c>BUS_STUCK</c> read their data (a line without it is a
    /// protocol violation, <see cref="ErrorCode.Parse"/>, never a default);
    /// <c>BAD_MAP</c> keeps its reason word; for the other known names the data
    /// tokens are ignored. A name the SDK does not know is
    /// <see cref="ErrorCode.UnknownDevice"/> with the whole text preserved; it
    /// is never mapped to a default.</summary>
    public static SdkException FromDeviceError(string text)
    {
        var tokens = text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        var name = tokens.Length > 0 ? tokens[0] : "";
        return name switch
        {
            "BAD_PARAM" => new BadParamException(Keyed(tokens, "fn")),
            "BAD_MAP" => new BadMapException(tokens.Skip(1).FirstOrDefault(t => !t.Contains('='))),
            "BUSY" => Busy(text, tokens),
            "FLASH" => new(ErrorCode.Flash, "device error: FLASH (flash write failed)"),
            "TOO_LONG" => new(ErrorCode.TooLong, "device error: TOO_LONG (payload too long)"),
            "NOT_ARMED" => new(ErrorCode.NotArmed, "device error: NOT_ARMED (timestamp not armed)"),
            "SYNC_STATE" => new(
                ErrorCode.SyncState, "device error: SYNC_STATE (invalid sync state transition)"),
            "SYNC_START_PAST" => new(
                ErrorCode.SyncStartPast,
                "device error: SYNC_START_PAST (the start time has already passed)"),
            "NO_RESOURCE" => new NoResourceException(),
            "OUT_OF_RANGE" => new(
                ErrorCode.OutOfRange,
                "device error: OUT_OF_RANGE (value outside the supported range)"),
            "TIMEOUT" => new(ErrorCode.BusTimeout, "device error: TIMEOUT (bus step timed out)"),
            "ARB_LOST" => new(ErrorCode.ArbLost, "device error: ARB_LOST (bus arbitration lost)"),
            "INTERNAL" => new(
                ErrorCode.Internal,
                "device error: INTERNAL (the device could not encode its answer)"),
            "NOT_RUNNING" => new(
                ErrorCode.NotRunning, "device error: NOT_RUNNING (pattern not running)"),
            "UNKNOWN_CMD" => new(
                ErrorCode.UnknownCmd, "device error: UNKNOWN_CMD (unknown command)"),
            "LINE_TOO_LONG" => new(
                ErrorCode.LineTooLong, "device error: LINE_TOO_LONG (line exceeds 256 bytes)"),
            "BAD_CMD" => new(ErrorCode.BadCommand, "device error: BAD_CMD (unknown command id)"),
            "TRANSPORT_NOT_SUPPORTED" => new(
                ErrorCode.TransportNotSupported,
                "device error: TRANSPORT_NOT_SUPPORTED (command not available on this transport)"),
            "FAILSAFE" => new(
                ErrorCode.Failsafe, "device error: FAILSAFE (failsafe latch is set)"),
            "EXCLUSIVE" => Exclusive(text, tokens),
            "OWNED_BY_FN" => Keyed(tokens, "owner") is { Length: > 0 } owner
                ? new OwnedByFnException(owner)
                : Malformed(text, "owner"),
            "NAK" => NakAt.TryParse(Keyed(tokens, "at") ?? "") is { } at
                ? new NakException(at)
                : Malformed(text, "at"),
            "BUS_STUCK" => Keyed(tokens, "lines") switch
            {
                "sda" => new BusStuckException(StuckLines.Sda),
                "scl" => new BusStuckException(StuckLines.Scl),
                "sda_scl" => new BusStuckException(StuckLines.SdaScl),
                _ => Malformed(text, "lines"),
            },
            _ => new(ErrorCode.UnknownDevice, $"device error: {text}"),
        };
    }

    /// <summary>Map a complete error response: the text after <c>ERR </c> plus
    /// the continuation lines of a <c>count=N</c> form (the wire lines, with
    /// their two leading spaces). The lines are attached to <c>BAD_MAP</c> and
    /// <c>NO_RESOURCE</c>; any other error keeps its typed form and the lines are
    /// not interpreted. A continuation line that is not <c>key=value</c> pairs
    /// is a <see cref="ErrorCode.Parse"/> error.</summary>
    public static SdkException FromDeviceError(string text, IReadOnlyList<string> continuation)
    {
        var error = FromDeviceError(text);
        if (error is not (BadMapException or NoResourceException))
        {
            return error;
        }

        try
        {
            var details = continuation.Select(ErrorDetail.Parse).ToArray();
            switch (error)
            {
                case BadMapException badMap:
                    badMap.Details = details;
                    break;
                case NoResourceException noResource:
                    noResource.Details = details;
                    break;
            }

            return error;
        }
        catch (SdkException parseError)
        {
            return parseError;
        }
    }

    private static string? Keyed(string[] tokens, string key)
    {
        foreach (var token in tokens.Skip(1))
        {
            var eq = token.IndexOf('=');
            if (eq >= 0 && token[..eq] == key)
            {
                return token[(eq + 1)..];
            }
        }

        return null;
    }

    private static SdkException Malformed(string text, string key) =>
        new(ErrorCode.Parse, $"malformed ERR (expected {key}=<value>): ERR {text}");

    /// <summary><c>ERR BUSY</c> with its optional <c>fn=</c> and <c>free=</c> data.
    /// A <c>free=</c> that is not a number is a protocol violation, not a
    /// default.</summary>
    private static SdkException Busy(string text, string[] tokens)
    {
        uint? free = null;
        if (Keyed(tokens, "free") is { } freeText)
        {
            if (!freeText.All(char.IsAsciiDigit)
                || !uint.TryParse(
                    freeText, System.Globalization.NumberStyles.None,
                    System.Globalization.CultureInfo.InvariantCulture, out var parsed))
            {
                return new SdkException(
                    ErrorCode.Parse, $"malformed ERR BUSY (free= is not a number): ERR {text}");
            }

            free = parsed;
        }

        return new BusyException(Keyed(tokens, "fn"), free);
    }

    private static SdkException Exclusive(string text, string[] tokens)
    {
        byte? group = null;
        uint? mask = null;
        foreach (var token in tokens.Skip(1))
        {
            var eq = token.IndexOf('=');
            if (eq < 0)
            {
                continue;
            }

            var key = token[..eq];
            var value = token[(eq + 1)..];
            if (key == "group" && group is null)
            {
                group = byte.TryParse(
                    value, System.Globalization.NumberStyles.None,
                    System.Globalization.CultureInfo.InvariantCulture, out var g)
                    ? g
                    : null;
            }
            else if (key == "mask" && mask is null)
            {
                mask = Protocol.TryParseU32(value);
            }
        }

        return group is { } gr && mask is { } m
            ? new ExclusiveException(gr, m)
            : new SdkException(
                ErrorCode.Parse,
                $"malformed ERR EXCLUSIVE (expected group=<i> mask=0x%08x): ERR {text}");
    }

    /// <summary>The device reported a protocol other than the one this SDK
    /// speaks; never parsed leniently.</summary>
    public static SdkException UnsupportedFirmware(string detail) =>
        new(ErrorCode.UnsupportedFirmware, $"unsupported protocol: {detail}");

    /// <summary>The device answered in the old wire (<c>caps</c> without
    /// <c>tick_hz</c>, <c>map get</c> <c>v=2</c>); no value is returned.</summary>
    public static SdkException OldWire(string detail) =>
        new(
            ErrorCode.OldWire,
            $"old wire firmware: {detail}; update the device firmware to the dio main wire");
}

/// <summary><c>ERR BAD_PARAM [fn=&lt;id&gt;]</c>: a parameter is invalid.
/// <see cref="SdkException.Code"/> is <see cref="ErrorCode.BadParam"/>.</summary>
public sealed class BadParamException : SdkException
{
    public BadParamException(string? function)
        : base(
            ErrorCode.BadParam,
            "device error: BAD_PARAM (invalid parameter)" + FnSuffix(function))
    {
        Function = function;
    }

    /// <summary>The <c>fn=&lt;id&gt;</c> datum, which the device adds when the target
    /// is not (or not the right kind of) function instance; null for a plain
    /// <c>ERR BAD_PARAM</c>.</summary>
    public string? Function { get; }

    internal static string FnSuffix(string? function) =>
        function is null ? "" : " fn=" + function;
}

/// <summary><c>ERR BUSY [fn=&lt;id&gt;] [free=&lt;n&gt;]</c>: the device (or the
/// instance <see cref="Function"/>) is busy. <see cref="SdkException.Code"/> is
/// <see cref="ErrorCode.Busy"/>.</summary>
public sealed class BusyException : SdkException
{
    public BusyException(string? function, uint? free)
        : base(
            ErrorCode.Busy,
            "device error: BUSY (device is busy)"
                + BadParamException.FnSuffix(function)
                + (free is { } n
                    ? string.Create(System.Globalization.CultureInfo.InvariantCulture, $" free={n}")
                    : ""))
    {
        Function = function;
        Free = free;
    }

    /// <summary>The <c>fn=&lt;id&gt;</c> datum (a running function instance); null for
    /// a plain <c>ERR BUSY</c>.</summary>
    public string? Function { get; }

    /// <summary>The <c>free=&lt;n&gt;</c> datum of a refused <c>bus burst data</c>: the
    /// room the on-board burst buffer has left. Nothing was taken; send the same
    /// bytes again later.</summary>
    public uint? Free { get; }
}

/// <summary><c>ERR EXCLUSIVE group=&lt;i&gt; mask=0x%08x</c>: the instruction would put
/// two or more pins of an exclusive group ON. <see cref="SdkException.Code"/>
/// is <see cref="ErrorCode.Exclusive"/>.</summary>
public sealed class ExclusiveException : SdkException
{
    public ExclusiveException(byte group, uint mask)
        : base(
            ErrorCode.Exclusive,
            $"device error: EXCLUSIVE (exclusive group {group} would be violated, mask 0x{mask:x8})")
    {
        Group = group;
        Mask = mask;
    }

    /// <summary>0-based index of the first violating group.</summary>
    public byte Group { get; }

    /// <summary>The pin mask of that group.</summary>
    public uint Mask { get; }
}

/// <summary>One continuation line of a multi-line <c>ERR</c> (<c>ERR BAD_MAP
/// count=2</c> and its <c>  pin=7 owner=fn.pwm0</c> lines): the
/// <c>key=value</c> pairs in wire order.</summary>
public sealed record ErrorDetail(IReadOnlyList<KeyValuePair<string, string>> Fields)
{
    /// <summary>Split a continuation line (surrounding whitespace is ignored)
    /// into its <c>key=value</c> tokens. A token without <c>=</c> makes the line
    /// a protocol violation (<see cref="ErrorCode.Parse"/>).</summary>
    public static ErrorDetail Parse(string line)
    {
        var fields = new List<KeyValuePair<string, string>>();
        foreach (var token in line.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries))
        {
            var eq = token.IndexOf('=');
            if (eq < 0)
            {
                throw new SdkException(
                    ErrorCode.Parse, $"error detail token without '=' ({token}): {line}");
            }

            fields.Add(new KeyValuePair<string, string>(token[..eq], token[(eq + 1)..]));
        }

        return new ErrorDetail(fields);
    }

    /// <summary>The value of the first <paramref name="key"/>, if present.</summary>
    public string? Get(string key)
    {
        foreach (var field in Fields)
        {
            if (field.Key == key)
            {
                return field.Value;
            }
        }

        return null;
    }

    public bool Equals(ErrorDetail? other) =>
        other is not null && Fields.SequenceEqual(other.Fields);

    public override int GetHashCode()
    {
        var hash = new HashCode();
        foreach (var field in Fields)
        {
            hash.Add(field.Key);
            hash.Add(field.Value);
        }

        return hash.ToHashCode();
    }
}

/// <summary>Where an I2C NAK happened (<c>ERR NAK at=</c>): the address of a
/// write (<see cref="NakKind.Addr"/>), of a read (<see cref="NakKind.AddrRead"/>)
/// or the <see cref="Index"/>-th (0-based) data byte written
/// (<see cref="NakKind.Data"/>).</summary>
public readonly record struct NakAt(NakKind Kind, ushort Index = 0)
{
    /// <summary>Parse the wire spelling (<c>addr</c>, <c>addr_r</c>, <c>data3</c>), or null.</summary>
    public static NakAt? TryParse(string text)
    {
        if (text == "addr")
        {
            return new NakAt(NakKind.Addr);
        }

        if (text == "addr_r")
        {
            return new NakAt(NakKind.AddrRead);
        }

        if (text.StartsWith("data", StringComparison.Ordinal)
            && text.Length > 4
            && text[4..].All(char.IsAsciiDigit)
            && ushort.TryParse(
                text[4..], System.Globalization.NumberStyles.None,
                System.Globalization.CultureInfo.InvariantCulture, out var index))
        {
            return new NakAt(NakKind.Data, index);
        }

        return null;
    }

    /// <summary>The wire spelling.</summary>
    public override string ToString() => Kind switch
    {
        NakKind.Addr => "addr",
        NakKind.AddrRead => "addr_r",
        _ => string.Create(System.Globalization.CultureInfo.InvariantCulture, $"data{Index}"),
    };
}

/// <summary>What a <see cref="NakAt"/> refers to.</summary>
public enum NakKind
{
    /// <summary>The address of a write.</summary>
    Addr,

    /// <summary>The address of a read.</summary>
    AddrRead,

    /// <summary>A data byte written; <see cref="NakAt.Index"/> says which.</summary>
    Data,
}

/// <summary>The lines of <c>ERR BUS_STUCK lines=</c>.</summary>
public enum StuckLines
{
    /// <summary>SDA is held low.</summary>
    Sda,

    /// <summary>SCL is held low.</summary>
    Scl,

    /// <summary>Both are held low.</summary>
    SdaScl,
}

/// <summary><c>ERR BAD_MAP [&lt;word&gt;]</c> or <c>ERR BAD_MAP count=N</c> with N
/// continuation lines (<c>pin=&lt;n&gt; owner=&lt;dio|fn.sig&gt;</c>).
/// <see cref="SdkException.Code"/> is <see cref="ErrorCode.BadMap"/>.</summary>
public sealed class BadMapException : SdkException
{
    public BadMapException(string? word)
        : base(
            ErrorCode.BadMap,
            "device error: BAD_MAP (map validation failed)"
                + (string.IsNullOrEmpty(word) ? "" : ": " + word))
    {
        Word = string.IsNullOrEmpty(word) ? null : word;
    }

    /// <summary>The reason word of a syntax error (<c>version</c>, <c>syntax</c>,
    /// <c>section</c>, <c>pin</c>, <c>key</c>, <c>value</c>, <c>kind</c>,
    /// <c>id</c>, <c>duplicate</c>, <c>too_many</c>, <c>pins</c>, <c>excl</c>);
    /// null for a pin-conflict list.</summary>
    public string? Word { get; }

    /// <summary>The continuation lines of <c>ERR BAD_MAP count=N</c>, in order.</summary>
    public IReadOnlyList<ErrorDetail> Details { get; internal set; } = [];
}

/// <summary><c>ERR NO_RESOURCE</c> or <c>ERR NO_RESOURCE count=N</c> with N
/// continuation lines (<c>fn=&lt;name&gt; resource=&lt;..&gt; need=&lt;n&gt; have=&lt;n&gt;
/// reason=&lt;..&gt;</c>). <see cref="SdkException.Code"/> is
/// <see cref="ErrorCode.NoResource"/>.</summary>
public sealed class NoResourceException()
    : SdkException(ErrorCode.NoResource, "device error: NO_RESOURCE (required pins not configured)")
{
    /// <summary>The continuation lines, in order; empty for the single-line form.</summary>
    public IReadOnlyList<ErrorDetail> Details { get; internal set; } = [];
}

/// <summary><c>ERR OWNED_BY_FN owner=fn.&lt;id&gt;</c>: the pin belongs to a
/// function instance and the digital I/O command is refused.</summary>
public sealed class OwnedByFnException(string owner)
    : SdkException(
        ErrorCode.OwnedByFn, $"device error: OWNED_BY_FN (the pin is owned by {owner})")
{
    /// <summary>The owning function instance and signal (<c>fn.&lt;id&gt;</c>).</summary>
    public string Owner { get; } = owner;
}

/// <summary><c>ERR NAK at=&lt;addr|addr_r|data&lt;i&gt;&gt;</c>: an I2C target did not
/// acknowledge.</summary>
public sealed class NakException(NakAt at)
    : SdkException(ErrorCode.Nak, $"device error: NAK (no acknowledge at {at})")
{
    /// <summary>Where the NAK happened.</summary>
    public NakAt At { get; } = at;
}

/// <summary><c>ERR BUS_STUCK lines=&lt;sda|scl|sda_scl&gt;</c>: a bus line is held low.</summary>
public sealed class BusStuckException(StuckLines lines)
    : SdkException(ErrorCode.BusStuck, $"device error: BUS_STUCK ({Spelling(lines)} held low)")
{
    /// <summary>The lines found stuck.</summary>
    public StuckLines Lines { get; } = lines;

    /// <summary>The wire spelling of <paramref name="lines"/>.</summary>
    public static string Spelling(StuckLines lines) => lines switch
    {
        StuckLines.Sda => "sda",
        StuckLines.Scl => "scl",
        _ => "sda_scl",
    };
}
