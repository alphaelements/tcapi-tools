using System.Globalization;

namespace Tcapi.Sdk;

// The commands of the function instances (Instance.cs): capabilities, the map
// draft sequence, PWM, servo, clock output and shift registers. Every method sends
// one command, takes the instance id as a string (letters, digits and `_`, at most
// 12 characters; refused with ErrorCode.InvalidArgument before anything is sent) and
// returns the typed answer. A request type has a nullable property for every
// optional key; a key the device does not have cannot be written. A failure is an
// SdkException, as for every other command (use Connection.Try for a result form).
public sealed partial class Connection
{
    /// <summary>Send a command and ignore the data of its <c>OK</c> (the answer of these
    /// commands carries nothing the caller needs).</summary>
    private void Send(string command, CancellationToken cancellationToken) =>
        _ = _transport.Command(command, cancellationToken);

    /// <summary>Send a command whose answer is counted (<c>OK count=N</c> and N lines)
    /// and parse the header and the lines.</summary>
    private T Counted<T>(
        string command,
        Func<string, IReadOnlyList<string>, T> parse,
        CancellationToken cancellationToken)
    {
        var (header, lines) = _transport.CommandCounted(command, cancellationToken);
        return Parsed(header, h => parse(h, lines));
    }

    // --- capabilities and map ---

    /// <summary><c>caps fn [&lt;from&gt;]</c> — one page of the per-kind capabilities.
    /// <paramref name="from"/> is the <c>Next</c> of the page before; null asks for the
    /// first page. A page past the last kind is <c>ERR BAD_PARAM</c>.</summary>
    public FnCapsPage CapsFnPage(uint? from = null, CancellationToken cancellationToken = default)
    {
        var command = from is { } index
            ? string.Create(CultureInfo.InvariantCulture, $"caps fn {index}")
            : "caps fn";
        var page = Counted(command, InstanceProtocol.ParseFnCapsPage, cancellationToken);

        // A page that does not move forward would loop a caller forever.
        if (page.Next is { } next && next <= (from ?? 0))
        {
            _transport.MarkDesync();
            throw new SdkException(
                ErrorCode.Parse,
                $"caps fn page asked for next={next} from {from ?? 0}");
        }

        return page;
    }

    /// <summary><c>caps fn</c> — the capabilities of every kind the device announces,
    /// following the <c>next=</c> of each page until a page has none. A kind this SDK
    /// does not know is returned as a row with an unknown <see cref="FnKind"/>.</summary>
    public IReadOnlyList<FnCaps> CapsFn(CancellationToken cancellationToken = default)
    {
        var rows = new List<FnCaps>();
        uint? from = null;
        for (var page = 0; page < InstanceProtocol.MaxCapsPages; page++)
        {
            var answer = CapsFnPage(from, cancellationToken);
            rows.AddRange(answer.Rows);
            if (answer.Next is null)
            {
                return rows;
            }

            from = answer.Next;
        }

        throw new SdkException(
            ErrorCode.Parse,
            $"caps fn did not end after {InstanceProtocol.MaxCapsPages} pages");
    }

    /// <summary><c>map fn [&lt;from&gt;]</c> — one page of the function instances of the map
    /// the device runs. <paramref name="from"/> is the <c>Next</c> of the page before; null
    /// asks for the first page, which is an empty list for a map without instances. A start
    /// at or past the last instance is <c>ERR BAD_PARAM</c>.</summary>
    public FnInstancePage MapFnPage(uint? from = null, CancellationToken cancellationToken = default)
    {
        var command = from is { } index
            ? string.Create(CultureInfo.InvariantCulture, $"map fn {index}")
            : "map fn";
        var page = Counted(command, InstanceProtocol.ParseFnInstancePage, cancellationToken);

        // A page that does not move forward would loop a caller forever.
        if (page.Next is { } next && next <= (from ?? 0))
        {
            _transport.MarkDesync();
            throw new SdkException(
                ErrorCode.Parse,
                $"map fn page asked for next={next} from {from ?? 0}");
        }

        return page;
    }

    /// <summary><c>map fn</c> — every function instance of the map the device runs, in the
    /// order of the map, following the <c>next=</c> of each page until a page has none. The
    /// rows add up to the <c>fn_count</c> of <c>map get</c>.</summary>
    public IReadOnlyList<FnInstance> MapFn(CancellationToken cancellationToken = default)
    {
        var rows = new List<FnInstance>();
        uint? from = null;
        for (var page = 0; page < InstanceProtocol.MaxCapsPages; page++)
        {
            var answer = MapFnPage(from, cancellationToken);
            rows.AddRange(answer.Rows);
            if (answer.Next is null)
            {
                return rows;
            }

            from = answer.Next;
        }

        throw new SdkException(
            ErrorCode.Parse,
            $"map fn did not end after {InstanceProtocol.MaxCapsPages} pages");
    }

    /// <summary><c>map usage</c> — what is left of each kind next to the current map.</summary>
    public IReadOnlyList<KindUsage> MapUsage(CancellationToken cancellationToken = default) =>
        Counted("map usage", InstanceProtocol.ParseMapUsage, cancellationToken);

    /// <summary><c>map stage count=&lt;n&gt;</c> — announce a draft of <paramref name="count"/>
    /// rows. Staging changes nothing on the device until <see cref="MapCommit"/>.</summary>
    public void MapStageBegin(uint count, CancellationToken cancellationToken = default) =>
        Send(string.Create(CultureInfo.InvariantCulture, $"map stage count={count}"), cancellationToken);

    /// <summary><c>map stage row=&lt;index&gt; of=&lt;count&gt; data=&lt;data&gt;</c> — one row
    /// of the draft (at most 256 bytes with the prefix).</summary>
    public void MapStageRow(
        uint index, uint count, string data, CancellationToken cancellationToken = default) =>
        Send(
            string.Create(CultureInfo.InvariantCulture, $"map stage row={index} of={count} data={data}"),
            cancellationToken);

    /// <summary>Stage a whole draft: <c>map stage count=&lt;n&gt;</c>, then the rows
    /// (<see cref="InstanceProtocol.MapStageLines"/>). The draft is the text of a v3 map
    /// file (<c>version=3;[pins];...;[fn.&lt;id&gt;];kind=...</c>). It replaces the draft the
    /// device holds; nothing is applied until <see cref="MapCommit"/>. A row over 256
    /// bytes is refused before anything is sent.
    ///
    /// Not atomic on the wire: when a row is refused the error is thrown at once and the
    /// rows already sent stay staged.</summary>
    public void MapStage(string draft, CancellationToken cancellationToken = default)
    {
        foreach (var line in InstanceProtocol.MapStageLines(draft))
        {
            Send(line, cancellationToken);
        }
    }

    /// <summary><c>map check</c> — check the staged draft without applying it. Returning
    /// means the draft is acceptable; a refusal is a <see cref="BadMapException"/> or a
    /// <see cref="NoResourceException"/> with the continuation lines, and
    /// <see cref="ErrorCode.BadParam"/> when the rows are missing.</summary>
    public void MapCheck(CancellationToken cancellationToken = default)
    {
        var (header, _) = _transport.CommandCounted("map check", cancellationToken);
        var count = Parsed(header, Protocol.ParseCountField);
        if (count != 0)
        {
            _transport.MarkDesync();
            throw new SdkException(
                ErrorCode.Parse, $"map check answered OK with {count} issues: {header}");
        }
    }

    /// <summary><c>map commit [force]</c> — apply the staged draft and report what happened
    /// to each function instance. Without <paramref name="force"/> a running instance that
    /// the draft changes is refused (<c>ERR BUSY fn=&lt;id&gt;</c>). A successful commit also
    /// resets the pattern engine and disarms the timestamp engine.</summary>
    public IReadOnlyList<MapChange> MapCommit(
        bool force = false, CancellationToken cancellationToken = default) =>
        Counted(
            force ? "map commit force" : "map commit",
            InstanceProtocol.ParseMapCommit,
            cancellationToken);

    // --- pwm ---

    /// <summary><c>pwm set &lt;id&gt; ...</c> — set frequency and duty (or pulse width) of a
    /// PWM instance; takes effect at the next period boundary while it runs.</summary>
    public PwmSetResult PwmSet(
        string id, PwmSet set, CancellationToken cancellationToken = default) =>
        Query(InstanceProtocol.PwmSetCommand(id, set), InstanceProtocol.ParsePwmSet, cancellationToken);

    /// <summary><c>pwm start &lt;id&gt;[,&lt;id&gt;...]</c> — start the counters together.</summary>
    public void PwmStart(IReadOnlyList<string> ids, CancellationToken cancellationToken = default) =>
        Send("pwm start " + InstanceProtocol.FnIdList(ids), cancellationToken);

    /// <summary><c>pwm stop &lt;id&gt;[,&lt;id&gt;...]</c> — stop at once; the pads fall Low.</summary>
    public void PwmStop(IReadOnlyList<string> ids, CancellationToken cancellationToken = default) =>
        Send("pwm stop " + InstanceProtocol.FnIdList(ids), cancellationToken);

    /// <summary><c>pwm state &lt;id&gt;</c> — running or not, and the duty in percent.</summary>
    public RunState PwmState(string id, CancellationToken cancellationToken = default) =>
        Query(
            "pwm state " + InstanceProtocol.CheckFnId(id),
            InstanceProtocol.ParsePwmState,
            cancellationToken);

    // --- servo ---

    /// <summary><c>servo set &lt;id&gt; pulse_us=&lt;d&gt;|angle_deg=&lt;d&gt;</c> — set the position
    /// and start the servo.</summary>
    public ServoSetResult ServoSet(
        string id, ServoTarget target, CancellationToken cancellationToken = default) =>
        Query(
            InstanceProtocol.ServoSetCommand(id, target),
            InstanceProtocol.ParseServoSet,
            cancellationToken);

    /// <summary><c>servo move &lt;id&gt; &lt;target&gt; &lt;speed&gt;</c> — move at a limited speed;
    /// the end is <c>! SERVO_DONE</c>.</summary>
    public void ServoMove(
        string id,
        ServoTarget target,
        ServoSpeed speed,
        CancellationToken cancellationToken = default) =>
        Send(InstanceProtocol.ServoMoveCommand(id, target, speed), cancellationToken);

    /// <summary><c>servo release &lt;id&gt;</c> — stop the pulses and leave the servo free.</summary>
    public void ServoRelease(string id, CancellationToken cancellationToken = default) =>
        Send("servo release " + InstanceProtocol.CheckFnId(id), cancellationToken);

    /// <summary><c>servo start &lt;id&gt;[,&lt;id&gt;...]</c> — start the pulses together.</summary>
    public void ServoStart(IReadOnlyList<string> ids, CancellationToken cancellationToken = default) =>
        Send("servo start " + InstanceProtocol.FnIdList(ids), cancellationToken);

    /// <summary><c>servo stop &lt;id&gt;[,&lt;id&gt;...]</c> — stop the pulses.</summary>
    public void ServoStop(IReadOnlyList<string> ids, CancellationToken cancellationToken = default) =>
        Send("servo stop " + InstanceProtocol.FnIdList(ids), cancellationToken);

    /// <summary><c>servo state &lt;id&gt;</c> — running or not, and the pulse width in
    /// microseconds.</summary>
    public RunState ServoState(string id, CancellationToken cancellationToken = default) =>
        Query(
            "servo state " + InstanceProtocol.CheckFnId(id),
            InstanceProtocol.ParseServoState,
            cancellationToken);

    // --- clock output ---

    /// <summary><c>clk set &lt;id&gt; ...</c> — set the frequency and duty of a clock output.</summary>
    public ClkSetResult ClkSet(
        string id, ClkSet set, CancellationToken cancellationToken = default) =>
        Query(InstanceProtocol.ClkSetCommand(id, set), InstanceProtocol.ParseClkSet, cancellationToken);

    /// <summary><c>clk start &lt;id&gt;[,&lt;id&gt;...] [pulses=&lt;n&gt;] [phase_deg=...]</c> —
    /// start the outputs together; a counted run ends with <c>! CLK_DONE</c>.</summary>
    public void ClkStart(
        IReadOnlyList<string> ids, ClkStart start, CancellationToken cancellationToken = default) =>
        Send(InstanceProtocol.ClkStartCommand(ids, start), cancellationToken);

    /// <summary><c>clk stop &lt;id&gt;[,&lt;id&gt;...]</c> — stop; the pulse in progress finishes.</summary>
    public void ClkStop(IReadOnlyList<string> ids, CancellationToken cancellationToken = default) =>
        Send("clk stop " + InstanceProtocol.FnIdList(ids), cancellationToken);

    /// <summary><c>clk state &lt;id&gt;</c> — running or not, and the frequency in Hz.</summary>
    public RunState ClkState(string id, CancellationToken cancellationToken = default) =>
        Query(
            "clk state " + InstanceProtocol.CheckFnId(id),
            InstanceProtocol.ParseClkState,
            cancellationToken);

    // --- shift registers ---

    /// <summary><c>shift cfg &lt;id&gt; [key=value...]</c> — configure a shift register instance
    /// and answer the values in effect. With no key set it only asks.</summary>
    public ShiftConfig ShiftCfg(
        string id, ShiftCfg cfg, CancellationToken cancellationToken = default) =>
        Query(
            InstanceProtocol.ShiftCfgCommand(id, cfg),
            InstanceProtocol.ParseShiftConfig,
            cancellationToken);

    /// <summary><c>shift get &lt;id&gt;</c> — read an input register once, or the shadow of an
    /// output register.</summary>
    public ShiftValue ShiftGet(string id, CancellationToken cancellationToken = default) =>
        Query(
            "shift get " + InstanceProtocol.CheckFnId(id),
            InstanceProtocol.ParseShiftValue,
            cancellationToken);

    /// <summary><c>shift set &lt;id&gt; [bits=&lt;n&gt;] value=0x&lt;hex&gt;</c> — shift a value out
    /// of an output register and latch it. <paramref name="value"/> is big endian.</summary>
    public void ShiftSet(
        string id,
        ushort? bits,
        ReadOnlySpan<byte> value,
        CancellationToken cancellationToken = default) =>
        Send(InstanceProtocol.ShiftSetCommand(id, bits, value), cancellationToken);

    /// <summary><c>shift update &lt;id&gt; bit=&lt;n&gt; value=&lt;0|1&gt;</c> — change one bit of an
    /// output register and shift the whole value out again.</summary>
    public void ShiftUpdate(
        string id, ushort bit, bool level, CancellationToken cancellationToken = default) =>
        Send(
            string.Create(
                CultureInfo.InvariantCulture,
                $"shift update {InstanceProtocol.CheckFnId(id)} bit={bit} value={(level ? 1 : 0)}"),
            cancellationToken);

    /// <summary><c>shift start &lt;id&gt; [...]</c> — start a periodic capture, or enable the
    /// outputs of an output register.</summary>
    public void ShiftStart(
        string id, ShiftStart start, CancellationToken cancellationToken = default) =>
        Send(InstanceProtocol.ShiftStartCommand(id, start), cancellationToken);

    /// <summary><c>shift stop &lt;id&gt;</c> — stop a periodic capture or disable the outputs.</summary>
    public void ShiftStop(string id, CancellationToken cancellationToken = default) =>
        Send("shift stop " + InstanceProtocol.CheckFnId(id), cancellationToken);

    /// <summary><c>shift read &lt;id&gt; [max=&lt;n&gt;]</c> — take the samples of a periodic
    /// capture (<c>ERR BUSY</c> while <c>subscribe on</c> delivers them).</summary>
    public ShiftRead ShiftRead(
        string id, ushort? max = null, CancellationToken cancellationToken = default)
    {
        var command = "shift read " + InstanceProtocol.CheckFnId(id)
            + (max is { } n ? string.Create(CultureInfo.InvariantCulture, $" max={n}") : "");
        return Counted(command, InstanceProtocol.ParseShiftRead, cancellationToken);
    }
}
