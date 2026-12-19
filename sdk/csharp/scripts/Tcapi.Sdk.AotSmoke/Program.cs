using Tcapi.Sdk;

// NativeAOT smoke test of the SDK surface that has a trimming/AOT risk:
// source-generated wire JSON, the hand-written TOML parser, a full
// handshake + command over an in-memory port, and the real SerialPort open
// path (failing on purpose: no hardware is needed). Exit code 0 = all fine.

static void Check(bool condition, string what)
{
    if (!condition)
    {
        Console.Error.WriteLine($"FAIL: {what}");
        Environment.Exit(1);
    }

    Console.WriteLine($"ok: {what}");
}

// 1. Wire JSON (System.Text.Json source generation).
var info = new DeviceInfo("AABBCCDD11223344", null, "/dev/ttyACM0", "0.1.3");
var json = WireJson.Serialize(info);
Check(json == "{\"uid\":\"AABBCCDD11223344\",\"device_number\":null,"
    + "\"port\":\"/dev/ttyACM0\",\"version\":\"0.1.3\"}", "wire JSON serialize");
Check(WireJson.Deserialize<DeviceInfo>(json) == info, "wire JSON round trip");
Check(WireJson.Serialize(StartDropReason.PatternRefused) == "\"pattern_refused\"", "wire JSON enum");

// 1b. A `! TS` block (xfer-events.txt one_event_rise) decodes and serializes.
var block = StreamCodec.DecodeTsPayload("EAEAAQAA6AcAAPQDAQ==");
Check(block is { Seq: 1, Kind: TimeKind.Local } && block.Events.Count == 1
    && block.Events[0] == new InputEvent(1500, 1), "! TS block decode");
Check(WireJson.Serialize(block!) == "{\"seq\":1,\"stall\":false,\"end\":false,\"lost\":0,"
    + "\"kind\":\"local\",\"events\":[{\"ticks\":1500,\"inputs\":1}]}", "event block wire JSON");

// 1c. The shift block of the event stream (`! TS` version 2), the parsers of the
// function instances and the buses, and the burst receiver: no reflection anywhere.
var shift = StreamCodec.DecodeTsLine("IAAABGtleXAQAAQAAPCTCQCrzQHwkwmrzQHwkwmrzQHwkwmrzQ==");
Check(shift is ShiftBlock { Function: "keyp", Bits: 16 } shifted && shifted.Samples.Count == 4,
    "! TS shift block decode");
Check(InstanceProtocol.ParseClkSet(
    "requested=32768 actual=32765.4 error_ppm=-79.1 jitter_cycles=0").Actual == 32765.4,
    "clk set answer keeps its decimals");
var unknownKind = InstanceProtocol.ParseFnCapsRow(
    "kind=x_unknown ver=1 signals=out pins=0x1 range_max=9 safety=n/a time=none");
Check(!unknownKind.Kind.IsKnown && unknownKind.Limit("range_max") == "9", "an unknown kind is kept");
Check(BusProtocol.ParseSeqStatus("state=building ops=2") is SeqStatus.Building { Ops: 2 }, "bus seq result");
var receiver = new BurstReceiver();
Check(!receiver.TryAccept(new BurstBlock(3, 0, false, false, [1]), out _, out var burstLoss)
    && burstLoss is BurstLoss.SeqGap { Expected: 0, Got: 3 }, "burst receiver finds a gap");

// 2. TOML configuration (hand-written parser).
var safety = Config.ParseSafety(
    "version = 2\n[watchdog]\ntimeout_ms = 500\n[usb]\nsafe = true\n", "safety.toml");
Check(safety.WatchdogMs == 500 && safety.UsbSafe, "safety.toml parse");

// 3. Handshake and a command over an in-memory port.
using (var conn = Connection.FromPort(new LoopbackPort()))
{
    Check(conn.Firmware.ProtocolVersion == 2, "handshake over an in-memory port");
    Check(conn.Ping(7) == 7, "ping over an in-memory port");
}

// 4. The real serial open path (System.IO.Ports) on a path that cannot exist.
var opened = Connection.TryOpen("/dev/tcapi-aot-smoke-missing", out var ignored, out var error);
Check(!opened && ignored is null && error is { Code: ErrorCode.Io }, "serial open failure is a typed error");
Console.WriteLine($"    ({error?.Message})");

// 5. The same failure with the port path kept out of the error.
var hidden = new ConnectionOptions { OmitPortPathFromErrors = true };
Connection.TryOpen("/dev/tcapi-aot-smoke-missing", out _, out var hiddenError, hidden);
Check(hiddenError is { InnerException: null } && !hiddenError.Message.Contains("tcapi-aot-smoke"),
    "port path omitted from the error");

// 6. Result type and cancellation.
using var cts = new CancellationTokenSource();
cts.Cancel();
using (var conn = Connection.FromPort(new LoopbackPort()))
{
    Check(conn.Try(c => c.Ping(1)).IsOk, "result-typed command");
    var cancelled = false;
    try { conn.Ping(2, cts.Token); } catch (OperationCanceledException) { cancelled = true; }
    Check(cancelled, "cancelled token ends the command");
}

return 0;

/// <summary>Answers <c>version</c> and <c>ping</c> like a device.</summary>
internal sealed class LoopbackPort : IDuplexPort
{
    private readonly object _lock = new();
    private readonly Queue<byte> _rx = new();
    private string _tx = "";
    private bool _closed;

    public int Read(byte[] buffer, int offset, int count)
    {
        lock (_lock)
        {
            if (_closed)
            {
                throw new IOException("closed");
            }

            if (_rx.Count == 0)
            {
                Monitor.Wait(_lock, 50);
            }

            var n = Math.Min(count, _rx.Count);
            for (var i = 0; i < n; i++)
            {
                buffer[offset + i] = _rx.Dequeue();
            }

            return n;
        }
    }

    public void Write(byte[] buffer, int offset, int count)
    {
        lock (_lock)
        {
            _tx += System.Text.Encoding.UTF8.GetString(buffer, offset, count);
            int idx;
            while ((idx = _tx.IndexOf('\n')) >= 0)
            {
                var line = _tx[..idx].TrimEnd('\r');
                _tx = _tx[(idx + 1)..];
                var reply = line == "version"
                    ? "OK fw=0.1.3 proto=2"
                    : line.StartsWith("ping ", StringComparison.Ordinal)
                        ? "OK pong=" + line[5..]
                        : "ERR UNKNOWN_CMD";
                foreach (var b in System.Text.Encoding.UTF8.GetBytes(reply + "\r\n"))
                {
                    _rx.Enqueue(b);
                }
            }

            Monitor.PulseAll(_lock);
        }
    }

    public void Dispose()
    {
        lock (_lock)
        {
            _closed = true;
            Monitor.PulseAll(_lock);
        }
    }
}
