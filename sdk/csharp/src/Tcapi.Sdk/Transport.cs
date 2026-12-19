using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO.Ports;
using System.Text;

namespace Tcapi.Sdk;

/// <summary>Minimal duplex-port surface the transport needs. Satisfied by
/// the SerialPort adapter and the in-memory fake used in tests.</summary>
public interface IDuplexPort : IDisposable
{
    /// <summary>Read up to <paramref name="count"/> bytes. Returns 0 when the
    /// poll interval elapses with no data; throws on fatal I/O errors
    /// (device gone, port closed).</summary>
    int Read(byte[] buffer, int offset, int count);

    void Write(byte[] buffer, int offset, int count);
}

internal sealed class SerialDuplexPort : IDuplexPort
{
    private readonly SerialPort _port;

    private SerialDuplexPort(SerialPort port)
    {
        _port = port;
    }

    public static SerialDuplexPort Open(string path, bool omitPortPath)
    {
        var port = new SerialPort(path, Transport.BaudRate)
        {
            ReadTimeout = (int)Transport.ReadPollInterval.TotalMilliseconds,
            WriteTimeout = 1000,
            // The device sends no events while DTR is deasserted, and drops
            // back to text mode when DTR falls: assert it on open (R-H3).
            DtrEnable = true,
            RtsEnable = true,
        };
        try
        {
            port.Open();
        }
        catch (Exception ex)
        {
            port.Dispose();
            throw omitPortPath
                ? new SdkException(
                    ErrorCode.Io,
                    "failed to open serial port: "
                        + PortPathScrubber.Scrub(ex.Message, path, omitPortPath: true))
                : new SdkException(
                    ErrorCode.Io, $"failed to open serial port {path}: {ex.Message}", ex);
        }

        return new SerialDuplexPort(port);
    }

    public int Read(byte[] buffer, int offset, int count)
    {
        try
        {
            return _port.Read(buffer, offset, count);
        }
        catch (TimeoutException)
        {
            return 0;
        }
    }

    public void Write(byte[] buffer, int offset, int count) =>
        _port.Write(buffer, offset, count);

    public void Dispose() => _port.Dispose();
}

/// <summary>
/// Serial transport: line-oriented command/response exchange with push
/// event multiplexing. Mirrors <c>sdk/rust/src/transport.rs</c> and implements
/// the transport contract of docs/sdk-api-design.md (R-H1 to R-H4).
///
/// A background reader thread owns the read half of the port. It splits the
/// byte stream into lines and routes them: push lines (<c>! ...</c>) go to
/// the event callback, everything else goes to the response queue, so a push
/// event arriving mid-command never corrupts response parsing. <c>! TS</c>
/// blocks are decoded here and followed by a <see cref="StreamMonitor"/>: a gap
/// in the block numbers or an undecodable block is delivered as a
/// <see cref="StreamLoss"/> event, in order, ahead of the block that revealed
/// it.
///
/// One command produces exactly one response: a single <c>OK</c>/<c>ERR</c>
/// line (<see cref="Command"/>) or a header with <c>count=N</c> followed by
/// exactly N lines (<see cref="CommandCounted"/>, <see cref="Raw"/>; an
/// <c>ERR NAME count=N</c> is followed by N lines too). There is
/// no draining of "extra" lines. A timeout, an unparseable line or a short
/// counted response leaves the connection out of step ("desync"); the next
/// operation first resynchronises with <c>ping &lt;random u32&gt;</c> and
/// closes the connection if that fails.
/// </summary>
public sealed class Transport : IDisposable
{
    /// <summary>Conventional baud rate. Irrelevant for USB CDC but required by the API.</summary>
    public const int BaudRate = 115_200;

    /// <summary>Most continuation lines any counted response may announce.</summary>
    internal const int MaxCountedLines = 1024;

    /// <summary>Default time to wait for a command response.</summary>
    public static readonly TimeSpan DefaultCommandTimeout = TimeSpan.FromSeconds(2);

    /// <summary>Poll interval of the reader thread (also bounds shutdown latency).</summary>
    internal static readonly TimeSpan ReadPollInterval = TimeSpan.FromMilliseconds(50);

    private readonly IDuplexPort _port;
    private readonly BlockingCollection<string> _responses = new();
    private readonly SemaphoreSlim _commandGate = new(1, 1);
    private readonly object _stateLock = new();
    private readonly string _portPath;
    private readonly bool _omitPortPath;
    private readonly object _eventLock = new();
    private readonly ManualResetEventSlim _disconnected = new(false);
    private readonly Thread _reader;
    private readonly StreamMonitor _monitor = new();
    private readonly object _monitorLock = new();
    private Action<PushEvent>? _eventCallback;
    private volatile bool _shutdown;
    private bool _closed;
    private bool _desync;

    /// <summary>Command response timeout (default 2 seconds).</summary>
    public TimeSpan CommandTimeout { get; set; } = DefaultCommandTimeout;

    /// <summary>Receives every error the transport has no caller to throw to:
    /// an unknown or malformed event line (discarded) and an exception thrown
    /// by an event subscriber. When null the message goes to
    /// <see cref="Trace.TraceError(string)"/>.</summary>
    public Action<string>? ErrorLog { get; set; }

    /// <summary>Raised on the reader thread when the reader stops: the device
    /// went away, the port failed, or the transport was closed.</summary>
    internal Action? Closed { get; set; }

    /// <summary>Response lines queued with no command waiting for them.</summary>
    internal int PendingResponses => _responses.Count;

    /// <summary>True when the next operation will resynchronise first.</summary>
    internal bool IsDesynced
    {
        get
        {
            lock (_stateLock)
            {
                return _desync;
            }
        }
    }

    public Transport(IDuplexPort port)
        : this(port, "", omitPortPath: false)
    {
    }

    /// <summary>Create a transport over <paramref name="port"/>. With
    /// <paramref name="omitPortPath"/> no error message the transport raises
    /// contains <paramref name="portPath"/> and no inner exception (whose
    /// message may) is attached.</summary>
    internal Transport(IDuplexPort port, string portPath, bool omitPortPath)
    {
        _port = port;
        _portPath = portPath;
        _omitPortPath = omitPortPath;
        _reader = new Thread(ReaderLoop) { IsBackground = true, Name = "tcapi-reader" };
        _reader.Start();
    }

    /// <summary>Open the serial port at <paramref name="path"/> (asserting DTR)
    /// and start the reader thread.</summary>
    public static Transport Open(string path) => Open(path, omitPortPath: false);

    /// <summary>Open the serial port at <paramref name="path"/>; with
    /// <paramref name="omitPortPath"/> the errors raised for this transport
    /// leave the path out (see <see cref="ConnectionOptions"/>).</summary>
    internal static Transport Open(string path, bool omitPortPath) =>
        new(SerialDuplexPort.Open(path, omitPortPath), path, omitPortPath);

    /// <summary>Install a push event subscriber (replaces any previous one).
    /// Push events arriving with no subscriber installed are discarded.
    /// The callback runs on the reader thread — keep it short, and do not
    /// send commands from it.</summary>
    public void SetEventCallback(Action<PushEvent>? callback)
    {
        lock (_eventLock)
        {
            _eventCallback = callback;
        }
    }

    /// <summary>Send a command expecting a single OK/ERR response line and
    /// return the OK data. A device <c>ERR</c> becomes a typed
    /// <see cref="SdkException"/> (with the continuation lines of a
    /// <c>count=N</c> form attached); a counted <c>OK</c> response is a parse
    /// error.</summary>
    public string Command(string cmd, CancellationToken cancellationToken = default) =>
        Exchange(
            cmd,
            () =>
            {
                var (header, response, lines) = ReadResponse(cmd, MaxCountedLines, cancellationToken);
                var data = OkDataOf(response, lines);
                return lines.Count == 0
                    && (CountIsNotLines(cmd) || Protocol.TryParseCountField(data) is null)
                    ? data
                    : throw new SdkException(
                        ErrorCode.Parse, $"unexpected counted response to `{cmd}`: {header}");
            },
            cancellationToken);

    /// <summary>Send a command whose response is <c>OK count=N</c> followed
    /// by exactly N data lines (<c>ts get</c>, <c>help</c>). Returns the OK
    /// data and the N lines, which keep their two leading spaces.</summary>
    public (string Data, IReadOnlyList<string> Lines) CommandCounted(
        string cmd, CancellationToken cancellationToken = default) =>
        CommandCounted(cmd, MaxCountedLines, cancellationToken);

    /// <summary>Like <see cref="CommandCounted(string, CancellationToken)"/> with a
    /// tighter bound: a header announcing more than <paramref name="maxCount"/>
    /// lines is a protocol violation (<c>ts get &lt;max&gt;</c> answers at most
    /// <c>max</c> events), refused before any line is waited for; the stream is
    /// then out of step and resynchronises before the next command.</summary>
    public (string Data, IReadOnlyList<string> Lines) CommandCounted(
        string cmd, int maxCount, CancellationToken cancellationToken = default) =>
        Exchange(cmd, () =>
        {
            var limit = Math.Min(maxCount, MaxCountedLines);
            var (_, response, lines) = ReadResponse(cmd, limit, cancellationToken);
            var data = OkDataOf(response, lines);
            _ = Protocol.ParseCountField(data);
            return (data, (IReadOnlyList<string>)lines);
        }, cancellationToken);

    /// <summary>Send an arbitrary command and return <b>all</b> lines of the
    /// response under the same rules as every other command: one line
    /// (<c>OK ...</c> / <c>ERR ...</c>), or for a counted response the header
    /// and its N lines (an <c>ERR NAME count=N</c> too). The lines are returned
    /// as received, without CR/LF.</summary>
    public IReadOnlyList<string> Raw(string cmd, CancellationToken cancellationToken = default) =>
        Exchange(cmd, () =>
        {
            var (header, _, lines) = ReadResponse(cmd, MaxCountedLines, cancellationToken);
            return (IReadOnlyList<string>)[header, .. lines];
        }, cancellationToken);

    /// <summary>The device starts a new subscription (<c>subscribe on</c> is about
    /// to be sent): its blocks are numbered from 0 again.</summary>
    internal void RestartStream()
    {
        lock (_monitorLock)
        {
            _monitor.Restart();
        }
    }

    /// <summary>The device's subscription state is unknown (a <c>subscribe on</c>
    /// / <c>off</c> went unconfirmed): the next block is accepted whatever its
    /// number.</summary>
    internal void ResyncStream()
    {
        lock (_monitorLock)
        {
            _monitor.Resync();
        }
    }

    /// <summary>Stop the reader thread and close the port.</summary>
    public void Close()
    {
        if (_closed)
        {
            return;
        }

        _closed = true;
        _shutdown = true;
        if (Thread.CurrentThread != _reader)
        {
            _reader.Join(TimeSpan.FromSeconds(2));
        }

        try
        {
            _port.Dispose();
        }
        catch (Exception ex)
        {
            throw Io($"failed to close port: {Scrub(ex.Message)}", ex);
        }
    }

    public void Dispose() => Close();

    /// <summary>Record that the response stream is out of step (for example
    /// because a response could not be interpreted); the next operation
    /// resynchronises first.</summary>
    internal void MarkDesync()
    {
        lock (_stateLock)
        {
            _desync = true;
        }
    }

    // --- internals ---

    /// <summary>Remove the port path from text taken from the OS when the
    /// transport was opened to keep it out of errors.</summary>
    private string Scrub(string text) => PortPathScrubber.Scrub(text, _portPath, _omitPortPath);

    /// <summary>An <see cref="ErrorCode.Io"/> error; the inner exception is
    /// attached unless the port path is being kept out of errors (its message
    /// may name the path).</summary>
    private SdkException Io(string message, Exception inner) =>
        _omitPortPath
            ? new SdkException(ErrorCode.Io, message)
            : new SdkException(ErrorCode.Io, message, inner);

    /// <summary>Run one request/response exchange: serialise callers, check the
    /// request, resynchronise if needed, write the line and read the response
    /// with <paramref name="readResponse"/>. A timeout, a parse failure or a
    /// cancellation after the request was written leaves the stream out of
    /// step. A token cancelled before the request is written sends nothing and
    /// changes nothing.</summary>
    private T Exchange<T>(string cmd, Func<T> readResponse, CancellationToken cancellationToken)
    {
        if (Thread.CurrentThread == _reader)
        {
            throw new InvalidOperationException(
                "commands cannot be sent from an event callback (reader thread)");
        }

        Protocol.CheckRequestLine(cmd);
        _commandGate.Wait(cancellationToken);
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            ResyncIfNeeded(cancellationToken);
            WriteLine(cmd);
            try
            {
                return readResponse();
            }
            catch (Exception ex) when (ex is SdkException { Code: ErrorCode.Timeout or ErrorCode.Parse }
                or OperationCanceledException)
            {
                MarkDesync();
                throw;
            }
        }
        finally
        {
            _commandGate.Release();
        }
    }

    /// <summary>Read one complete response: the header, and the continuation
    /// lines an <c>OK</c> or an <c>ERR</c> header announces with <c>count=N</c>. A
    /// count above <paramref name="limit"/> is refused before any line is waited
    /// for.</summary>
    /// <summary>True for the command whose <c>count=</c> is not the number of
    /// continuation lines: <c>i2c scan</c> answers <c>OK count=&lt;n&gt;
    /// addrs=&lt;hex&gt;,...</c> in one line, <c>n</c> being the number of addresses
    /// that acknowledged.</summary>
    private static bool CountIsNotLines(string cmd)
    {
        var words = cmd.Split((char[]?)null, 3, StringSplitOptions.RemoveEmptyEntries);
        return words.Length >= 2
            && words[0].Equals("i2c", StringComparison.OrdinalIgnoreCase)
            && words[1].Equals("scan", StringComparison.OrdinalIgnoreCase);
    }

    private (string Header, Response Response, List<string> Lines) ReadResponse(
        string cmd, int limit, CancellationToken cancellationToken)
    {
        var header = RecvResponse(cancellationToken);
        var response = Protocol.ParseResponse(header);
        var lines = new List<string>();
        if (response.Kind != ResponseKind.Push
            && !(response.Kind == ResponseKind.Ok && CountIsNotLines(cmd))
            && Protocol.TryParseCountField(response.Data) is { } count)
        {
            if (count > (ulong)limit)
            {
                throw new SdkException(
                    ErrorCode.Parse, $"count={count} exceeds the {limit} line limit: {header}");
            }

            lines = ReadCountedLines(count, cancellationToken);
        }

        return (header, response, lines);
    }

    /// <summary>The <c>OK</c> data of a response; an <c>ERR</c> becomes its typed
    /// error with the continuation lines attached.</summary>
    private static string OkDataOf(Response response, IReadOnlyList<string> lines) =>
        response.Kind == ResponseKind.Err
            ? throw SdkException.FromDeviceError(response.Data, lines)
            : response.OkData();

    private List<string> ReadCountedLines(ulong count, CancellationToken cancellationToken)
    {
        // Per-line budget: large captures (e.g. ts get on a full ring) stream
        // many data lines and the USB CDC scheduler may pace them slower than
        // a single command-level timeout allows. Reset the budget for each
        // line so a slow stream does not trip the OK-line timeout.
        var lines = new List<string>();
        for (var i = 0UL; i < count; i++)
        {
            lines.Add(RecvResponse(cancellationToken));
        }

        return lines;
    }

    /// <summary>Re-establish "one command, one response" after a desync, or when
    /// a stale response line is queued while idle: send
    /// <c>ping &lt;random u32&gt;</c> and discard every response line until
    /// <c>OK pong=&lt;same value&gt;</c> arrives. Push events are routed to the
    /// event path by the reader meanwhile. If the pong never arrives the
    /// connection is closed.</summary>
    private void ResyncIfNeeded(CancellationToken cancellationToken)
    {
        // A response line queued while no command is pending is stale (a late
        // answer of an earlier command); it must not become the next answer.
        if (!IsDesynced && _responses.Count == 0)
        {
            return;
        }

        var token = unchecked((uint)Random.Shared.NextInt64(0, uint.MaxValue + 1L));
        var expected = $"OK pong={token}";
        WriteLine(Protocol.PingCommand(token));
        var deadline = Environment.TickCount64 + (long)CommandTimeout.TotalMilliseconds;
        while (true)
        {
            string line;
            try
            {
                line = RecvResponse(deadline, cancellationToken);
            }
            catch (OperationCanceledException)
            {
                // The ping is on the wire and its answer is still to come.
                MarkDesync();
                throw;
            }
            catch (SdkException ex) when (ex.Code is ErrorCode.Timeout)
            {
                try
                {
                    Close();
                }
                catch (SdkException closeError)
                {
                    LogError($"closing after failed resynchronisation: {closeError.Message}");
                }

                throw new SdkException(
                    ErrorCode.Disconnected,
                    "resynchronisation failed (no ping reply); connection closed",
                    ex);
            }

            if (line == expected)
            {
                lock (_stateLock)
                {
                    _desync = false;
                }

                return;
            }
        }
    }

    private void WriteLine(string cmd)
    {
        if (_disconnected.IsSet)
        {
            throw new SdkException(ErrorCode.Disconnected, "device disconnected");
        }

        var data = Encoding.UTF8.GetBytes(cmd + "\r\n");
        try
        {
            _port.Write(data, 0, data.Length);
        }
        catch (Exception ex)
        {
            // A write failure usually means the device is gone; give the
            // reader thread a moment to confirm so the error is uniform.
            if (_disconnected.Wait(TimeSpan.FromMilliseconds(300)))
            {
                throw new SdkException(ErrorCode.Disconnected, "device disconnected", ex);
            }

            throw Io($"write failed: {Scrub(ex.Message)}", ex);
        }
    }

    private string RecvResponse(CancellationToken cancellationToken) =>
        RecvResponse(
            Environment.TickCount64 + (long)CommandTimeout.TotalMilliseconds, cancellationToken);

    private string RecvResponse(long deadlineTicks, CancellationToken cancellationToken)
    {
        while (true)
        {
            var remaining = deadlineTicks - Environment.TickCount64;
            if (remaining <= 0)
            {
                if (_disconnected.IsSet)
                {
                    throw new SdkException(ErrorCode.Disconnected, "device disconnected");
                }

                throw new SdkException(ErrorCode.Timeout, "timeout waiting for response");
            }

            // Wake periodically so a disconnect surfaces promptly instead
            // of after the full command timeout; a cancelled token wakes it
            // at once.
            if (_responses.TryTake(
                    out var line, (int)Math.Min(remaining, 50), cancellationToken))
            {
                return line;
            }

            if (_disconnected.IsSet && _responses.Count == 0)
            {
                throw new SdkException(ErrorCode.Disconnected, "device disconnected");
            }
        }
    }

    private void ReaderLoop()
    {
        var buffer = new byte[256];
        var acc = new List<byte>();
        while (!_shutdown)
        {
            int n;
            try
            {
                n = _port.Read(buffer, 0, buffer.Length);
            }
            catch (Exception)
            {
                break; // closed locally or fatal I/O error: device gone
            }

            if (n <= 0)
            {
                continue;
            }

            for (var i = 0; i < n; i++)
            {
                acc.Add(buffer[i]);
            }

            int idx;
            while ((idx = acc.IndexOf((byte)'\n')) >= 0)
            {
                var raw = acc.GetRange(0, idx + 1).ToArray();
                acc.RemoveRange(0, idx + 1);
                var line = Encoding.UTF8.GetString(raw).TrimEnd('\r', '\n');
                if (line.Length == 0)
                {
                    continue;
                }

                if (line.StartsWith("! ", StringComparison.Ordinal))
                {
                    DispatchEvent(line[2..]);
                }
                else
                {
                    _responses.Add(line);
                }
            }
        }

        _disconnected.Set();
        try
        {
            Closed?.Invoke();
        }
        catch (Exception ex)
        {
            LogError($"close notification threw: {ex}");
        }
    }

    /// <summary>Push events whose loss must not pass unseen: a malformed one is delivered
    /// as a <see cref="CorruptLoss"/> notice and not just logged (a failsafe trip, the data
    /// of a burst, the end of a sequence or burst, received bytes).</summary>
    private static readonly string[] NeverSilentEvents =
        ["FAILSAFE", "BD", "BURST_DONE", "SEQ_DONE", "SHIFT_CHANGE", "UART_RX"];

    /// <summary>Route one push line. An unknown or malformed event is logged
    /// as an error and discarded: it is never delivered to a subscriber and
    /// never queued as a response. Exceptions are losses, delivered as a
    /// <see cref="CorruptLoss"/>: a <c>! TS</c> line that does not decode (both block
    /// versions are decoded, each with its own block numbering) and a malformed event of
    /// <see cref="NeverSilentEvents"/>.</summary>
    private void DispatchEvent(string payload)
    {
        var events = new List<PushEvent>(2);
        try
        {
            var ev = Protocol.ParsePushEvent(payload);
            switch (ev)
            {
                case UnknownEvent:
                    LogError($"dropping unknown event \"! {payload}\"");
                    return;
                case EventBlock block:
                    SeqGapLoss? loss;
                    lock (_monitorLock)
                    {
                        loss = _monitor.Observe(block);
                    }

                    if (loss is not null)
                    {
                        events.Add(loss);
                    }

                    events.Add(block);
                    break;
                case ShiftBlock shiftBlock:
                    SeqGapLoss? shiftLoss;
                    lock (_monitorLock)
                    {
                        shiftLoss = _monitor.ObserveShift(shiftBlock);
                    }

                    if (shiftLoss is not null)
                    {
                        events.Add(shiftLoss);
                    }

                    events.Add(shiftBlock);
                    break;
                default:
                    events.Add(ev);
                    break;
            }
        }
        catch (SdkException ex)
        {
            var trimmed = payload.Trim();
            var name = trimmed.Split(' ', 2)[0];
            if (NeverSilentEvents.Contains(name))
            {
                events.Add(new CorruptLoss($"malformed {name} event ({ex.Message}): ! {payload}"));
            }
            else if (trimmed != "TS" && !trimmed.StartsWith("TS ", StringComparison.Ordinal))
            {
                LogError($"discarded event line \"! {payload}\": {ex.Message}");
                return;
            }
            else
            {
                // A `! TS` line that does not decode is a loss, not noise.
                lock (_monitorLock)
                {
                    events.Add(_monitor.ObserveCorrupt(trimmed[2..].Trim(), ex.Message));
                }
            }
        }

        Action<PushEvent>? callback;
        lock (_eventLock)
        {
            callback = _eventCallback;
        }

        if (callback is null)
        {
            return; // no subscriber installed
        }

        foreach (var item in events)
        {
            try
            {
                callback(item);
            }
            catch (Exception ex)
            {
                // A faulty subscriber must not kill the reader thread.
                LogError($"event subscriber threw on \"! {payload}\": {ex}");
            }
        }
    }

    internal void LogError(string message)
    {
        var log = ErrorLog;
        if (log is null)
        {
            Trace.TraceError(message);
            return;
        }

        log(message);
    }
}
