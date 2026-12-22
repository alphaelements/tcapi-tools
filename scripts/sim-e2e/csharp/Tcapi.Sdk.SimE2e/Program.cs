// C# SDK against tcapi-dio-sim (HOST-017, run by scripts/sim-e2e.sh).
//
// Connects to the simulator's pty (TCAPI_SIM_PORT) and runs the checks that the
// Rust, Python and TypeScript runs make too, with the same values: the golden
// values of protocol/golden/*.txt.

using Tcapi.Sdk;

var passed = new List<string>();

try
{
    using var conn = Connection.Open(Environment.GetEnvironmentVariable("TCAPI_SIM_PORT")
        ?? throw new InvalidOperationException("TCAPI_SIM_PORT is not set"));
    IdentityAndCapabilities(conn);
    MapDraft(conn);
    Pwm(conn);
    ShiftWidth(conn);
    Buses(conn);
    Stream(conn);
    Console.WriteLine($"PASS csharp: {passed.Count} checks");
    return 0;
}
catch (Exception e)
{
    Console.Error.WriteLine(e);
    Console.Error.WriteLine($"FAIL csharp: {e.GetType().Name}: {e.Message}");
    return 1;
}

static void Check(bool condition, string what)
{
    if (!condition)
    {
        throw new InvalidOperationException(what);
    }
}

void IdentityAndCapabilities(Connection conn)
{
    Check(conn.Version().ProtocolVersion == 2, "proto=2");
    var caps = conn.Caps();
    Check(caps.Dio == 25, $"dio {caps.Dio}");
    Check(caps.TickHz == 150_000_000, $"tick_hz {caps.TickHz}");
    Check(caps.PatternTickHz == 5_000_000, "pattern_tick_hz");
    Check(caps.PatternMax == 256, "pattern_max");
    Check(conn.Ping(0xC0FFEE) == 0xC0FFEE, "ping");
    Check(conn.Info().Uid.Length > 0, "uid");
    var kinds = conn.CapsFn().Select(row => row.Kind.Name).ToHashSet();
    foreach (var kind in new[]
    {
        "spi", "i2c", "pwm", "servo", "clk", "clk_count",
        "shift_in", "shift_in_per", "shift_out", "uart",
    })
    {
        Check(kinds.Contains(kind), $"{kind} in {string.Join(",", kinds)}");
    }

    var view = conn.MapGet();
    Check(view.FnCount == 0, "fn_count at power on");
    Check(conn.MapFn().Count == 0, "map fn of the power-on map");
    Check(view.Pins == PinMap.Default, "default map");
    conn.TsArm(0x1, EdgeMode.Both);
    var status = conn.TsStatus();
    Check(status.Armed && status.Pending == 0, "ts status");
    Check(conn.TsGet(8).Events.Count == 0, "ts get empty");
    conn.TsDisarm();
    Check(conn.SyncStatus().State == SyncServo.Unsynced, "sync unsynced");
    Check(conn.SyncPeriod() == 150_000, "sync period");
    passed.Add("identity_and_capabilities");
}

void MapDraft(Connection conn)
{
    conn.MapStage("version=3;[fn.pwm0];kind=pwm;pin=GP7");
    conn.MapCheck();
    var changes = conn.MapCommit();
    Check(changes.Count == 1 && changes[0].Function == "pwm0", "commit");
    Check(conn.MapGet().FnCount == 1, "fn_count 1");
    var listed = conn.MapFn();
    Check(listed.Count == 1 && listed[0].Id == "pwm0" && !listed[0].Running, "map fn rows");
    Check(listed[0].PinOf("out") == 7, "map fn pin of out");
    Check(
        listed[0].Autostart == false && listed[0].PeriodNs == 0u && listed[0].Buf is null,
        "map fn autostart/period_ns/buf");
    conn.MapStage(
        "version=3;[fn.pwm0];kind=pwm;pin=GP7;;[fn.pwm1];kind=pwm;pin=GP7,GP8;;"
        + "[fn.pwm2];kind=pwm;pin=GP8");
    try
    {
        conn.MapCheck();
        throw new InvalidOperationException("map check accepted a pin conflict");
    }
    catch (BadMapException e)
    {
        Check(e.Details.Count == 2, $"BAD_MAP details {e.Details.Count}");
    }

    Check(conn.MapGet().FnCount == 1, "a refused draft changed nothing");
    passed.Add("map_draft");
}

void Pwm(Connection conn)
{
    conn.MapStage("version=3;[fn.pwm0];kind=pwm;pin=GP7");
    conn.MapCommit(force: true);
    var result = conn.PwmSet("pwm0", new PwmSet { FreqHz = 1000, Level = new PwmLevel.DutyPct(25) });
    Check(result.Requested == 25 && result.Actual == 25, $"pwm set {result}");
    conn.PwmStart(["pwm0"]);
    Check(conn.PwmState("pwm0").Running, "pwm running");
    conn.PwmStop(["pwm0"]);
    Check(!conn.PwmState("pwm0").Running, "pwm stopped");
    passed.Add("pwm");
}

void ShiftWidth(Connection conn)
{
    // sdk/conformance/shift-set.json: 12 bits are three digits, not the four of two whole
    // bytes; the firmware takes exactly the digits of the width.
    conn.MapStage("version=3;[fn.sh0];kind=shift_out;data=GP16;clk=GP17;latch=GP18");
    conn.MapCommit(force: true);
    conn.ShiftSet("sh0", 12, [0x0A, 0xBC]);
    var got = conn.ShiftGet("sh0");
    Check(got.Bits == 12 && got.Value.SequenceEqual(new byte[] { 0x0A, 0xBC }), $"shift get {got}");
    try
    {
        conn.ShiftSet("sh0", 12, [0x1A, 0xBC]);
        throw new InvalidOperationException("a bit above the width was accepted");
    }
    catch (BadParamException)
    {
    }

    passed.Add("shift_width");
}

void Buses(Connection conn)
{
    conn.MapStage("version=3;[pins];;[fn.s0];kind=spi;sck=GP2;mosi=GP3;miso=GP4;cs=GP5,GP6");
    conn.MapCommit(force: true);
    var cfg = conn.SpiCfg("s0", new SpiCfg { Hz = 1_000_000 });
    Check(cfg.Hz == 986_842, $"spi hz {cfg.Hz}");
    var xfer = conn.SpiXfer("s0", 0, [0x9F, 0x12], 2);
    Check(xfer.Data.SequenceEqual(new byte[] { 0x9F, 0x12 }), "spi loopback");
    conn.MapStage("version=3;[pins];;[fn.i0];kind=i2c;sda=GP11;scl=GP12");
    conn.MapCommit(force: true);
    conn.I2cCfg("i0", new I2cCfg());
    try
    {
        conn.I2cWrite("i0", 0x50, [0x01]);
        throw new InvalidOperationException("an address nobody answers was acknowledged");
    }
    catch (NakException)
    {
    }

    Check(conn.I2cScan("i0").Addrs.Length == 0, "i2c scan empty");
    passed.Add("buses");
}

void Stream(Connection conn)
{
    // GP0 drives GP4 in the simulator (--loopback 0:4); every other pin stays an
    // input with edge events. force stops the instances the steps above left.
    conn.MapStage("version=3;[pins];GP0=dir=out");
    conn.MapCommit(force: true);
    conn.PatternLoad([new PatternStep(1, 2500), new PatternStep(0, 2500)]);
    conn.PatternRun(PatternMode.Loop, 65_535);

    var ticks = new List<ulong>();
    var gate = new object();
    var observer = new Collector(block =>
    {
        Check(block.Kind == TimeKind.Local, "local time");
        lock (gate)
        {
            ticks.AddRange(block.Events.Select(e => e.Ticks));
        }
    });
    using (conn.Events.Subscribe(observer))
    {
        var deadline = DateTime.UtcNow.AddSeconds(15);
        while (DateTime.UtcNow < deadline)
        {
            lock (gate)
            {
                if (ticks.Count >= 6)
                {
                    break;
                }
            }

            Thread.Sleep(50);
            // Other commands answer while the stream runs.
            Check(conn.Ping(7) == 7, "ping while streaming");
        }

        ulong[] seen;
        lock (gate)
        {
            seen = [.. ticks];
        }

        Check(seen.Length >= 6, $"events {seen.Length}");
        for (var i = 1; i < seen.Length; i++)
        {
            Check(seen[i - 1] < seen[i], "ticks rise");
        }

        var step = (long)(seen[1] - seen[0]);
        Check(Math.Abs(step - 75_000) < 15_000, $"edge spacing {step} ticks");
        try
        {
            conn.TsArm(0x10, EdgeMode.Both);
            throw new InvalidOperationException("ts arm was accepted while the stream is on");
        }
        catch (BusyException)
        {
        }
    }

    conn.Ping(1);
    conn.TsArm(0x10, EdgeMode.Both);
    conn.TsDisarm();
    passed.Add("stream");
}

internal sealed class Collector(Action<EventBlock> onBlock) : IObserver<PushEvent>
{
    public void OnNext(PushEvent value)
    {
        if (value is EventBlock block)
        {
            onBlock(block);
        }
    }

    public void OnError(Exception error)
    {
    }

    public void OnCompleted()
    {
    }
}
