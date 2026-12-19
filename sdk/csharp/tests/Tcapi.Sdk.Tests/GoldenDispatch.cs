using System.Globalization;
using System.Numerics;

namespace Tcapi.Sdk.Tests;

// Turns one golden request line into a call of the typed Connection method that
// expresses it (the port of sdk/rust/src/golden_api/dispatch.rs). A request is
// either
//   * called: a typed method spells it (the harness then compares what the method
//     put on the wire with the request),
//   * unrepresentable: the typed API cannot say it, by design (a key the method
//     has no field for, two exclusive keys together, a number the field cannot
//     hold, text that is not a number). The harness only accepts that where the
//     golden device refused the request, and counts it by reason, or
//   * unsupported: no typed method was found for a command that is not a refused
//     unknown name. The harness fails on these.

/// <summary>The request has no typed spelling (the reason says why).</summary>
internal sealed class UnrepresentableException(string why) : Exception(why);

/// <summary>Nothing matched: a command without a typed method.</summary>
internal sealed class UnsupportedRequestException() : Exception("no typed method");

/// <summary>A typed method was called: its name, and the SDK error it raised (null
/// for success).</summary>
internal sealed record Called(string Method, SdkException? Error);

internal static class GoldenDispatch
{
    private const string NotUnsigned = "a value that is not an unsigned number of the width the field has";
    private const string NotDecimal = "a value that is not a decimal number";
    private const string NotAChoice = "a value that is none of the typed choices";

    private static UnrepresentableException No(string why) => new(why);

    // ---------------------------------------------------------------- numbers

    /// <summary>Digits only: decimal, or <c>0x</c> hex. No sign, no fraction.</summary>
    public static ulong? Num(string token)
    {
        if (token.StartsWith("0x", StringComparison.Ordinal)
            || token.StartsWith("0X", StringComparison.Ordinal))
        {
            var hex = token[2..];
            return hex.Length > 0 && hex.All(char.IsAsciiHexDigit)
                && ulong.TryParse(hex, NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out var h)
                    ? h
                    : null;
        }

        return token.Length > 0 && token.All(char.IsAsciiDigit)
            && ulong.TryParse(token, NumberStyles.None, CultureInfo.InvariantCulture, out var d)
                ? d
                : null;
    }

    public static uint? Num32(string token) =>
        Num(token) is { } v && v <= uint.MaxValue ? (uint)v : null;

    /// <summary><c>[-]digits[.digits]</c>: what the typed decimal fields write back.</summary>
    private static double? Decimal(string token)
    {
        var body = token.StartsWith('-') ? token[1..] : token;
        var dot = body.IndexOf('.');
        var (integer, fraction) = dot < 0 ? (body, "0") : (body[..dot], body[(dot + 1)..]);
        return integer.Length > 0 && integer.All(char.IsAsciiDigit)
            && fraction.Length > 0 && fraction.All(char.IsAsciiDigit)
            && double.TryParse(token, NumberStyles.AllowLeadingSign | NumberStyles.AllowDecimalPoint,
                CultureInfo.InvariantCulture, out var v)
                ? v
                : null;
    }

    private static T Narrow<T>(string token)
        where T : struct, IBinaryInteger<T>, IMinMaxValue<T>
    {
        if (Num(token) is { } v && v <= ulong.CreateTruncating(T.MaxValue))
        {
            return T.CreateTruncating(v);
        }

        throw No(NotUnsigned);
    }

    /// <summary>The <c>key=value</c> arguments of one command: every token must be one, a
    /// key at most once, and each is taken by the typed field that has it.</summary>
    private sealed class Kv
    {
        private readonly List<KeyValuePair<string, string>> _pairs = [];

        public Kv(IEnumerable<string> tokens)
        {
            foreach (var token in tokens)
            {
                var eq = token.IndexOf('=');
                if (eq < 0)
                {
                    throw No("an argument that is not key=value");
                }

                var key = token[..eq];
                if (_pairs.Any(p => p.Key == key))
                {
                    throw No("a key given twice");
                }

                _pairs.Add(new(key, token[(eq + 1)..]));
            }
        }

        public string? Take(string key)
        {
            var at = _pairs.FindIndex(p => p.Key == key);
            if (at < 0)
            {
                return null;
            }

            var value = _pairs[at].Value;
            _pairs.RemoveAt(at);
            return value;
        }

        public T? UInt<T>(string key)
            where T : struct, IBinaryInteger<T>, IMinMaxValue<T> =>
            Take(key) is { } v ? Narrow<T>(v) : null;

        public double? Dec(string key) =>
            Take(key) is { } v ? Decimal(v) ?? throw No(NotDecimal) : null;

        public T? Choice<T>(string key, params (string Name, T Value)[] choices)
            where T : struct
        {
            if (Take(key) is not { } v)
            {
                return null;
            }

            foreach (var (name, value) in choices)
            {
                if (name == v)
                {
                    return value;
                }
            }

            throw No(NotAChoice);
        }

        /// <summary><c>true</c> / <c>false</c> only (the typed field writes nothing else).</summary>
        public bool? Boolean(string key) =>
            Choice(key, ("true", true), ("false", false));

        /// <summary><c>key=1</c> as a flag; absent is false.</summary>
        public bool Flag(string key) => Take(key) switch
        {
            null => false,
            "1" => true,
            _ => throw No("a flag with a value other than 1"),
        };

        public byte[] Hex(string key) => Take(key) is { } v ? HexBytes(v) : [];

        /// <summary>Nothing may be left: a key no typed field has is unrepresentable.</summary>
        public void Finish()
        {
            if (_pairs.Count > 0)
            {
                throw No("a key the typed method has no field for");
            }
        }
    }

    private static byte[] HexBytes(string text)
    {
        if (text.Length == 0)
        {
            throw No("an empty payload (the typed API omits the key)");
        }

        return text.Length % 2 == 0 && text.All(char.IsAsciiHexDigit)
            ? Convert.FromHexString(text)
            : throw No("a payload that is not whole hex bytes");
    }

    private static string[] Ids(string token) => token.Split(',');

    // -------------------------------------------------------------------- bus

    private static BusTarget Target(Kv kv)
    {
        var addr = kv.UInt<ushort>("addr");
        var cs = kv.UInt<byte>("cs");
        return (addr, cs) switch
        {
            (null, null) => BusTarget.None,
            ({ } a, null) => new BusTarget.Addr(a),
            (null, { } n) => new BusTarget.Cs(n),
            _ => throw No("addr= and cs= together"),
        };
    }

    private static bool Level(string? token) => token switch
    {
        "0" => false,
        "1" => true,
        _ => throw No("a level that is not 0 or 1"),
    };

    private static SeqOp SeqOpOf(string name, IEnumerable<string> tokens)
    {
        var kv = new Kv(tokens);
        SeqOp op;
        switch (name)
        {
            case "xfer":
                var target = Target(kv);
                op = new SeqOp.Xfer(target, kv.Hex("tx"), kv.UInt<uint>("rx"), kv.Flag("keep"), kv.Flag("unstick"));
                break;
            case "wait":
                op = (kv.UInt<uint>("us"), kv.UInt<uint>("ms")) switch
                {
                    ({ } us, null) => new SeqOp.Wait(new SeqDelay.Us(us)),
                    (null, { } ms) => new SeqOp.Wait(new SeqDelay.Ms(ms)),
                    _ => throw No("wait without exactly one of us= and ms="),
                };
                break;
            case "set":
                var pin = kv.UInt<byte>("pin");
                var level = Level(kv.Take("level"));
                op = pin is { } p ? new SeqOp.Set(p, level) : throw No("an operation without its required key");
                break;
            case "waitpin":
                var waitPin = kv.UInt<byte>("pin");
                var waitLevel = Level(kv.Take("level"));
                op = (waitPin, kv.UInt<uint>("timeout_ms")) switch
                {
                    ({ } wp, { } timeout) => new SeqOp.WaitPin(wp, waitLevel, timeout),
                    _ => throw No("an operation without its required key"),
                };
                break;
            case "repeat":
                op = kv.UInt<uint>("n") is { } n
                    ? new SeqOp.Repeat(n)
                    : throw No("an operation without its required key");
                break;
            case "loop":
                var until = UntilOf(kv.Take("until"));
                op = (kv.UInt<uint>("max"), kv.UInt<uint>("timeout_ms")) switch
                {
                    ({ } max, { } timeoutMs) => new SeqOp.Loop(max, timeoutMs, until),
                    _ => throw No("an operation without its required key"),
                };
                break;
            case "end":
                op = new SeqOp.End();
                break;
            default:
                throw No("an operation name the typed enum has no variant for");
        }

        kv.Finish();
        return op;
    }

    private static SeqUntil UntilOf(string? text)
    {
        if (text is null)
        {
            throw No("an operation without its required key");
        }

        if (text == "ack")
        {
            return new SeqUntil.Ack();
        }

        var parts = (text.StartsWith("data", StringComparison.Ordinal) ? text[4..] : "").Split(':');
        return parts.Length == 3
            && Num32(parts[0]) is { } index
            && Num32(parts[1]) is { } mask
            && Num32(parts[2]) is { } value
                ? new SeqUntil.Data(index, mask, value)
                : throw No("an until= condition that is not typed");
    }

    private static List<SeqOp> SeqOps(string[] tokens)
    {
        var ops = new List<SeqOp>();
        var i = 0;
        while (i < tokens.Length)
        {
            var name = tokens[i];
            if (name.Contains('='))
            {
                throw No("an argument before any operation name");
            }

            var j = i + 1;
            while (j < tokens.Length && tokens[j].Contains('='))
            {
                j++;
            }

            // A word that is not an operation name still starts an operation and
            // SeqOpOf refuses it.
            ops.Add(SeqOpOf(name, tokens[(i + 1)..j]));
            i = j;
        }

        return ops;
    }

    // --------------------------------------------------------------- dispatch

    public static List<PatternStep>? Steps(IEnumerable<string> args)
    {
        var steps = new List<PatternStep>();
        foreach (var arg in args)
        {
            var colon = arg.IndexOf(':');
            if (colon < 0 || Num32(arg[..colon]) is not { } bits || Num32(arg[(colon + 1)..]) is not { } hold)
            {
                return null;
            }

            steps.Add(new PatternStep(bits, hold));
        }

        return steps;
    }

    private static Called Run(string method, Action call)
    {
        try
        {
            call();
            return new Called(method, null);
        }
        catch (SdkException error)
        {
            return new Called(method, error);
        }
    }

    private static Called Run<T>(string method, Func<T> call)
    {
        try
        {
            _ = call();
            return new Called(method, null);
        }
        catch (SdkException error)
        {
            return new Called(method, error);
        }
    }

    private static uint U32(string token) => Num32(token) ?? throw No(NotUnsigned);

    /// <summary>The first words of the commands that have typed methods: a request that
    /// starts with one of them but matches no form is a malformed spelling of that
    /// command, not a command without a method.</summary>
    private static readonly string[] Verbs =
    [
        "version",
        "caps",
        "info",
        "ping",
        "devnum",
        "read",
        "write",
        "state",
        "map",
        "pattern",
        "ts",
        "xfer",
        "sync",
        "wdog",
        "safety",
        "failsafe",
        "outputs",
        "excl",
        "usbsafe",
        "rstinfo",
        "pads",
    ];

    /// <summary>Call the typed method for <paramref name="request"/>.</summary>
    public static Called Dispatch(Connection conn, string request)
    {
        var words = request.ToLowerInvariant()
            .Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);

        // The stage rows carry draft text, which keeps its case.
        var original = request.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        return words switch
        {
            ["version"] => Run("version", () => conn.Version()),
            ["caps"] => Run("caps", () => conn.Caps()),
            ["caps", "fn"] => Run("caps_fn_page", () => conn.CapsFnPage(null)),
            ["caps", "fn", var from] =>
                Run("caps_fn_page", () => conn.CapsFnPage(U32(from))),
            ["info"] => Run("info", () => conn.Info()),
            ["ping", var n] => Run("ping", () => conn.Ping(U32(n))),
            ["devnum", var n] => Run("set_device_number", () => conn.SetDeviceNumber(Narrow<byte>(n))),
            ["read"] => Run("read", () => conn.Read()),
            ["state"] => Run("state", () => conn.State()),
            ["write", var v, var m] => Run("write", () => conn.Write(U32(v), U32(m))),
            ["map", "get"] => Run("map_get", () => conn.MapGet()),
            ["map", "save"] => Run("map_save", () => conn.MapSave()),
            ["map", "default"] => Run("map_default", () => conn.MapDefault()),
            ["map", "usage"] => Run("map_usage", () => conn.MapUsage()),
            ["map", "fn"] => Run("map_fn_page", () => conn.MapFnPage(null)),
            ["map", "fn", var from] => Run("map_fn_page", () => conn.MapFnPage(U32(from))),
            ["map", "check"] => Run("map_check", () => conn.MapCheck()),
            ["map", "commit"] => Run("map_commit", () => conn.MapCommit(false)),
            ["map", "commit", "force"] => Run("map_commit", () => conn.MapCommit(true)),
            ["map", "stage", var count] when count.StartsWith("count=", StringComparison.Ordinal) =>
                Run("map_stage_begin", () => conn.MapStageBegin(U32(count["count=".Length..]))),
            ["map", "stage", var row, var of, _]
                when row.StartsWith("row=", StringComparison.Ordinal)
                    && of.StartsWith("of=", StringComparison.Ordinal) =>
                MapStageRow(conn, row, of, original),
            ["pattern", "add", .. { Length: > 0 } args] => PatternAdd(conn, args),
            ["pattern", "run", "once", ..] => Run("pattern_run_once", () => conn.PatternRun(PatternMode.Once, 0)),
            ["pattern", "run", "loop", var n] =>
                Run("pattern_run_loop", () => conn.PatternRun(PatternMode.Loop, Narrow<ushort>(n))),
            ["pattern", "stop"] => Run("pattern_stop", () => conn.PatternStop()),
            ["pattern", "reset"] => Run("pattern_reset", () => conn.PatternReset()),
            ["pattern", "status"] => Run("pattern_status", () => conn.PatternStatus()),
            ["ts", "arm", var mask, var mode] => Run("ts_arm", () => conn.TsArm(U32(mask), mode switch
            {
                "rising" => EdgeMode.Rising,
                "falling" => EdgeMode.Falling,
                "both" => EdgeMode.Both,
                _ => throw No(NotAChoice),
            })),
            ["ts", "get", var n] => Run("ts_get", () => conn.TsGet(Narrow<ushort>(n))),
            ["ts", "status"] => Run("ts_status", () => conn.TsStatus()),
            ["ts", "disarm"] => Run("ts_disarm", () => conn.TsDisarm()),
            ["xfer", "diag"] => Run("xfer_diag", () => conn.XferDiag()),
            ["sync", "arm"] => Run("sync_arm", () => conn.SyncArm()),
            ["sync", "master"] => Run("sync_master", () => conn.SyncMaster(null)),
            ["sync", "master", var p] => Run("sync_master", () => conn.SyncMaster(U32(p))),
            ["sync", "start"] => Run("sync_start", () => conn.SyncStart()),
            ["sync", "stop"] => Run("sync_stop", () => conn.SyncStop()),
            ["sync", "disarm"] => Run("sync_disarm", () => conn.SyncDisarm()),
            ["sync", "status"] => Run("sync_status", () => conn.SyncStatus()),
            ["sync", "period"] => Run("sync_period", () => conn.SyncPeriod()),
            ["sync", "period", var p] => Run("sync_set_period", () => conn.SyncSetPeriod(U32(p))),
            ["sync", "start_at", var t] =>
                Run("sync_start_at", () => conn.SyncStartAt(Num(t) ?? throw No(NotUnsigned), PatternMode.Once, 0)),
            ["sync", "start_at", var t, "loop", var n] =>
                Run("sync_start_at", () => conn.SyncStartAt(
                    Num(t) ?? throw No(NotUnsigned), PatternMode.Loop, Narrow<ushort>(n))),
            ["wdog", var ms] => Run("wdog", () => conn.Wdog(U32(ms))),
            ["safety"] => Run("safety", () => conn.Safety()),
            ["failsafe", "clear"] => Run("failsafe_clear", () => conn.FailsafeClear()),
            ["outputs", "reset"] => Run("outputs_reset", () => conn.OutputsReset()),
            ["excl", "set", .. var masks] =>
                Run("excl_set", () => conn.ExclSet(masks.Select(U32).ToArray())),
            ["excl", "clear"] => Run("excl_clear", () => conn.ExclClear()),
            ["excl", "get"] => Run("excl_get", () => conn.ExclGet()),
            ["usbsafe", "on"] => Run("usbsafe", () => conn.UsbSafe(true)),
            ["usbsafe", "off"] => Run("usbsafe", () => conn.UsbSafe(false)),
            ["rstinfo"] => Run("rstinfo", () => conn.RstInfo()),
            ["pads"] => Run("pads", () => conn.Pads()),
            ["pwm", ..] => Pwm(conn, words),
            ["servo", ..] => Servo(conn, words),
            ["clk", ..] => Clk(conn, words),
            ["shift", ..] => Shift(conn, words),
            ["spi", ..] or ["i2c", ..] or ["uart", ..] or ["bus", ..] => Bus(conn, words),
            [var verb, ..] when Verbs.Contains(verb) =>
                throw No("a wrong number of arguments for a command with a method"),
            _ => throw new UnsupportedRequestException(),
        };
    }

    private static Called MapStageRow(Connection conn, string row, string of, string[] original)
    {
        var index = U32(row["row=".Length..]);
        var count = U32(of["of=".Length..]);
        var data = original.Length > 4 && original[4].StartsWith("data=", StringComparison.Ordinal)
            ? original[4]["data=".Length..]
            : throw No("a row without data=");
        return Run("map_stage_row", () => conn.MapStageRow(index, count, data));
    }

    private static Called PatternAdd(Connection conn, string[] args)
    {
        var steps = Steps(args) ?? throw No("a pattern step that is not <bits>:<ticks>");
        return Run("pattern_add", () => conn.PatternAdd(steps));
    }

    // ------------------------------------------------------------ instances

    private static Called Pwm(Connection conn, string[] words)
    {
        switch (words)
        {
            case ["pwm", "set", var id, .. var rest]:
                var kv = new Kv(rest);
                var freq = kv.UInt<uint>("freq_hz");
                PwmLevel? level = (kv.Dec("duty_pct"), kv.Dec("pulse_us")) switch
                {
                    ({ } d, null) => new PwmLevel.DutyPct(d),
                    (null, { } p) => new PwmLevel.PulseUs(p),
                    (null, null) => null,
                    _ => throw No("duty_pct= and pulse_us= together"),
                };
                kv.Finish();
                return Run("pwm_set", () => conn.PwmSet(id, new PwmSet { FreqHz = freq, Level = level }));
            case ["pwm", "start", var list]:
                return Run("pwm_start", () => conn.PwmStart(Ids(list)));
            case ["pwm", "stop", var list]:
                return Run("pwm_stop", () => conn.PwmStop(Ids(list)));
            case ["pwm", "state", var id]:
                return Run("pwm_state", () => conn.PwmState(id));
            default:
                throw No("a wrong number of arguments");
        }
    }

    private static ServoTarget? ServoTargetOf(Kv kv) => (kv.Dec("pulse_us"), kv.Dec("angle_deg")) switch
    {
        ({ } p, null) => new ServoTarget.PulseUs(p),
        (null, { } a) => new ServoTarget.AngleDeg(a),
        (null, null) => null,
        _ => throw No("pulse_us= and angle_deg= together"),
    };

    private static Called Servo(Connection conn, string[] words)
    {
        switch (words)
        {
            case ["servo", "set", var id, .. var rest]:
                var kv = new Kv(rest);
                var target = ServoTargetOf(kv);
                kv.Finish();
                var t = target ?? throw No("a servo target is required");
                return Run("servo_set", () => conn.ServoSet(id, t));
            case ["servo", "move", var id, .. var moveRest]:
                var moveKv = new Kv(moveRest);
                var moveTarget = ServoTargetOf(moveKv);
                ServoSpeed? speed = (moveKv.Dec("speed_us_per_s"), moveKv.Dec("speed_deg_per_s")) switch
                {
                    ({ } v, null) => new ServoSpeed.UsPerS(v),
                    (null, { } v) => new ServoSpeed.DegPerS(v),
                    (null, null) => null,
                    _ => throw No("two speed units together"),
                };
                moveKv.Finish();
                return moveTarget is { } mt && speed is { } ms
                    ? Run("servo_move", () => conn.ServoMove(id, mt, ms))
                    : throw No("a servo move needs a target and a speed");
            case ["servo", "release", var id]:
                return Run("servo_release", () => conn.ServoRelease(id));
            case ["servo", "start", var list]:
                return Run("servo_start", () => conn.ServoStart(Ids(list)));
            case ["servo", "stop", var list]:
                return Run("servo_stop", () => conn.ServoStop(Ids(list)));
            case ["servo", "state", var id]:
                return Run("servo_state", () => conn.ServoState(id));
            default:
                throw No("a wrong number of arguments");
        }
    }

    private static Called Clk(Connection conn, string[] words)
    {
        switch (words)
        {
            case ["clk", "set", var id, .. var rest]:
                var kv = new Kv(rest);
                var set = new ClkSet
                {
                    FreqHz = kv.Dec("freq_hz"),
                    DutyPct = kv.Dec("duty_pct"),
                    Mode = kv.Choice("mode", ("nearest", ClkMode.Nearest), ("fractional", ClkMode.Fractional)),
                };
                kv.Finish();
                return Run("clk_set", () => conn.ClkSet(id, set));
            case ["clk", "start", var list, .. var startRest]:
                var startKv = new Kv(startRest);
                var pulses = startKv.UInt<uint>("pulses");
                var phases = startKv.Take("phase_deg") is { } text
                    ? text.Split(',').Select(p => Decimal(p) ?? throw No(NotDecimal)).ToArray()
                    : [];
                startKv.Finish();
                return Run(
                    "clk_start",
                    () => conn.ClkStart(Ids(list), new ClkStart { Pulses = pulses, PhaseDeg = phases }));
            case ["clk", "stop", var list]:
                return Run("clk_stop", () => conn.ClkStop(Ids(list)));
            case ["clk", "state", var id]:
                return Run("clk_state", () => conn.ClkState(id));
            default:
                throw No("a wrong number of arguments");
        }
    }

    private static Called Shift(Connection conn, string[] words)
    {
        (string, ActiveLevel)[] levels = [("active_low", ActiveLevel.ActiveLow), ("active_high", ActiveLevel.ActiveHigh)];
        switch (words)
        {
            case ["shift", "cfg", var id, .. var rest]:
                var kv = new Kv(rest);
                var cfg = new ShiftCfg
                {
                    Bits = kv.UInt<ushort>("bits"),
                    BitOrder = kv.Choice(
                        "bit_order", ("msb_first", ShiftBitOrder.MsbFirst), ("lsb_first", ShiftBitOrder.LsbFirst)),
                    ClkIdle = kv.Choice("clk_idle", ("low", ClockIdle.Low), ("high", ClockIdle.High)),
                    SampleEdge = kv.Choice(
                        "sample_edge", ("rising", SampleEdge.Rising), ("falling", SampleEdge.Falling)),
                    ClkFreqHz = kv.UInt<uint>("clk_freq_hz"),
                    Preload = kv.Boolean("preload"),
                    LatchPolarity = kv.Choice("latch_polarity", levels),
                    LatchWidthCycles = kv.UInt<uint>("latch_width_cycles"),
                    LatchToClockCycles = kv.UInt<uint>("latch_to_clock_cycles"),
                    LatchMode = kv.Choice(
                        "latch_mode",
                        ("pulse_after", LatchMode.PulseAfter),
                        ("level_transparent", LatchMode.LevelTransparent),
                        ("none", LatchMode.None)),
                    OePolarity = kv.Choice("oe_polarity", levels),
                    ClearPolarity = kv.Choice("clear_polarity", levels),
                };
                kv.Finish();
                return Run("shift_cfg", () => conn.ShiftCfg(id, cfg));
            case ["shift", "get", var id]:
                return Run("shift_get", () => conn.ShiftGet(id));
            case ["shift", "set", var id, .. var setRest]:
                var setKv = new Kv(setRest);
                var bits = setKv.UInt<ushort>("bits");
                var value = setKv.Take("value") ?? throw No("a value is required");
                setKv.Finish();
                var digits = value.StartsWith("0x", StringComparison.Ordinal)
                    ? value[2..]
                    : throw No("a value that is not 0x<hex>");
                var bytes = HexBytes(digits.Length % 2 == 1 ? "0" + digits : digits);
                return Run("shift_set", () => conn.ShiftSet(id, bits, bytes));
            case ["shift", "update", var id, .. var updateRest]:
                var updateKv = new Kv(updateRest);
                var bit = updateKv.UInt<ushort>("bit");
                var level = updateKv.Take("value");
                updateKv.Finish();
                if (bit is not { } b || level is null)
                {
                    throw No("a bit and a value are required");
                }

                var on = Level(level);
                return Run("shift_update", () => conn.ShiftUpdate(id, b, on));
            case ["shift", "start", var id, .. var startRest]:
                var startKv = new Kv(startRest);
                var start = new ShiftStart
                {
                    PeriodUs = startKv.UInt<uint>("period_us"),
                    NotifyOnChange = startKv.Boolean("notify_on_change"),
                    StableReads = startKv.UInt<ushort>("stable_reads"),
                };
                startKv.Finish();
                return Run("shift_start", () => conn.ShiftStart(id, start));
            case ["shift", "stop", var id]:
                return Run("shift_stop", () => conn.ShiftStop(id));
            case ["shift", "read", var id, .. var readRest]:
                var readKv = new Kv(readRest);
                var max = readKv.UInt<ushort>("max");
                readKv.Finish();
                return Run("shift_read", () => conn.ShiftRead(id, max));
            default:
                throw No("a wrong number of arguments");
        }
    }

    private static Called Bus(Connection conn, string[] words)
    {
        switch (words)
        {
            case ["spi", "caps"]:
                return Run("spi_caps", () => conn.SpiCaps());
            case ["spi", "cfg", var id, .. var rest]:
                var kv = new Kv(rest);
                var cfg = new SpiCfg
                {
                    Mode = kv.UInt<byte>("mode"),
                    Hz = kv.UInt<uint>("hz"),
                    Bits = kv.UInt<byte>("bits"),
                    Order = kv.Choice("order", ("msb", SpiBitOrder.Msb), ("lsb", SpiBitOrder.Lsb)),
                    CsPol = kv.Choice("cs_pol", ("low", CsPolarity.Low), ("high", CsPolarity.High)),
                    CsSetupNs = kv.UInt<uint>("cs_setup_ns"),
                    CsHoldNs = kv.UInt<uint>("cs_hold_ns"),
                    Sample = kv.UInt<byte>("sample"),
                };
                kv.Finish();
                return Run("spi_cfg", () => conn.SpiCfg(id, cfg));
            case ["spi", "xfer", var id, .. var xferRest]:
                var xferKv = new Kv(xferRest);
                var cs = xferKv.UInt<byte>("cs");
                var tx = xferKv.Hex("tx");
                var rx = xferKv.UInt<uint>("rx");
                xferKv.Finish();
                return Run("spi_xfer", () => conn.SpiXfer(id, cs, tx, rx));
            case ["i2c", "caps"]:
                return Run("i2c_caps", () => conn.I2cCaps());
            case ["i2c", "cfg", var id, .. var i2cRest]:
                var i2cKv = new Kv(i2cRest);
                var i2cCfg = new I2cCfg
                {
                    Hz = i2cKv.UInt<uint>("hz"),
                    Pullup = i2cKv.Choice("pullup", ("on", true), ("off", false)),
                    StretchMs = i2cKv.UInt<uint>("stretch_ms"),
                };
                i2cKv.Finish();
                return Run("i2c_cfg", () => conn.I2cCfg(id, i2cCfg));
            case ["i2c", "read" or "write" or "write_read", var id, .. var _]:
                return I2cTransfer(conn, words);
            case ["i2c", "scan", var id, .. var scanRest]:
                var scanKv = new Kv(scanRest);
                var unstick = scanKv.Flag("unstick");
                scanKv.Finish();
                return Run("i2c_scan", () => conn.I2cScan(id, unstick));
            case ["uart", "caps"]:
                return Run("uart_caps", () => conn.UartCaps());
            case ["uart", "cfg", var id, .. var uartRest]:
                var uartKv = new Kv(uartRest);
                var uartCfg = new UartCfg { Baud = uartKv.UInt<uint>("baud"), Format = uartKv.Take("format") };
                uartKv.Finish();
                return Run("uart_cfg", () => conn.UartCfg(id, uartCfg));
            case ["uart", "send", var id, .. var sendRest]:
                var sendKv = new Kv(sendRest);
                var sendTx = sendKv.Hex("tx");
                sendKv.Finish();
                return Run("uart_send", () => conn.UartSend(id, sendTx));
            case ["uart", "rx", var id, "on"]:
                return Run("uart_rx", () => conn.UartRx(id, true));
            case ["uart", "rx", var id, "off"]:
                return Run("uart_rx", () => conn.UartRx(id, false));
            case ["bus", "xfer", var id, .. var busRest]:
                var busKv = new Kv(busRest);
                var busTarget = Target(busKv);
                var busTx = busKv.Hex("tx");
                var busRx = busKv.UInt<uint>("rx");
                var busUnstick = busKv.Flag("unstick");
                busKv.Finish();
                return Run("bus_xfer", () => conn.BusXfer(id, busTarget, busTx, busRx, busUnstick));
            default:
                return Seq(conn, words);
        }
    }

    private static Called I2cTransfer(Connection conn, string[] words)
    {
        var verb = words[1];
        var id = words[2];
        var kv = new Kv(words[3..]);
        var addr = kv.UInt<ushort>("addr");
        var tx = kv.Hex("tx");
        var rx = kv.UInt<uint>("rx");
        var unstick = kv.Flag("unstick");
        kv.Finish();
        var a = addr ?? throw No("an address is required");
        return (verb, rx) switch
        {
            ("read", { } n) when tx.Length == 0 => Run("i2c_read", () => conn.I2cRead(id, a, n, unstick)),
            ("write", null) => Run("i2c_write", () => conn.I2cWrite(id, a, tx, unstick)),
            ("write_read", { } n) => Run("i2c_write_read", () => conn.I2cWriteRead(id, a, tx, n, unstick)),
            _ => throw No("a payload the verb has no field for"),
        };
    }

    private static Called Seq(Connection conn, string[] words)
    {
        switch (words)
        {
            case ["bus", "seq", "caps"]:
                return Run("bus_seq_caps", () => conn.BusSeqCaps());
            case ["bus", "seq", "begin", var id]:
                return Run("bus_seq_begin", () => conn.BusSeqBegin(id));
            case ["bus", "seq", "add", var id, .. var ops]:
                var added = SeqOps(ops);
                return Run("bus_seq_add", () => conn.BusSeqAdd(id, added));
            case ["bus", "seq", "run", var id]:
                return Run("bus_seq_run_staged", () => conn.BusSeqRunStaged(id));
            case ["bus", "seq", "run", var id, .. var runOps]:
                var run = SeqOps(runOps);
                return Run("bus_seq_run", () => conn.BusSeqRun(id, run));
            case ["bus", "seq", "abort", var id]:
                return Run("bus_seq_abort", () => conn.BusSeqAbort(id));
            case ["bus", "seq", "result", var id, .. var rest]:
                var kv = new Kv(rest);
                var offset = kv.UInt<uint>("offset");
                var len = kv.UInt<uint>("len");
                kv.Finish();
                return Run("bus_seq_result", () => conn.BusSeqResult(id, offset, len));
            case ["bus", "burst", "caps"]:
                return Run("bus_burst_caps", () => conn.BusBurstCaps());
            case ["bus", "burst", "rx", var id, .. var rxRest]:
                var rxKv = new Kv(rxRest);
                var target = Target(rxKv);
                var rxLen = rxKv.UInt<uint>("len");
                var tx = rxKv.Hex("tx");
                var unstick = rxKv.Flag("unstick");
                rxKv.Finish();
                var l = rxLen ?? throw No("a length is required");
                return Run("bus_burst_rx", () => conn.BusBurstRx(id, target, l, tx, unstick));
            case ["bus", "burst", "tx", var id, .. var txRest]:
                var txKv = new Kv(txRest);
                var txTarget = Target(txKv);
                var txLen = txKv.UInt<uint>("len");
                var txUnstick = txKv.Flag("unstick");
                txKv.Finish();
                var n = txLen ?? throw No("a length is required");
                return Run("bus_burst_tx", () => conn.BusBurstTx(id, txTarget, n, txUnstick));
            case ["bus", "burst", "data", var id, var data]:
                var bytes = HexBytes(data);
                return Run("bus_burst_data", () => conn.BusBurstData(id, bytes));
            case ["bus", "burst", "abort", var id]:
                return Run("bus_burst_abort", () => conn.BusBurstAbort(id));
            case ["bus", "burst", "stat", var id]:
                return Run("bus_burst_stat", () => conn.BusBurstStat(id));
            default:
                throw No("a wrong number of arguments or an unknown subcommand");
        }
    }
}
