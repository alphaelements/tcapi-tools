using System.Globalization;
using Xunit;

namespace Tcapi.Sdk.Tests;

// Replays the golden transcripts of the function instances and the buses
// (protocol/golden/*.txt) through the typed Connection methods (the port of
// sdk/rust/src/golden_api.rs, SPEC-P4-INSTO-009).
//
// For every `>` request the test finds the typed method that expresses it
// (GoldenDispatch), calls it against a fake device that answers with the
// transcript's recorded response, and checks that
//   * the method put the same command on the wire (modulo spelling: case, number
//     base, the order of key=value words), and
//   * the typed result agrees with the response (OK is a value, ERR NAME is the
//     matching SdkException).
// A request the SDK refuses locally (ErrorCode.InvalidArgument, nothing sent) is
// accepted only where the transcript records an ERR answer.
//
// Nothing is skipped silently. A request that no typed method is found for fails the
// test, with two exceptions that are decided by the transcript and not by the harness:
// `subscribe` is owned by the SDK (it switches the stream on and off by itself and
// refuses the raw command), and a request the device answered ERR UNKNOWN_CMD is not
// a command at all. A request the typed API cannot spell by design (a key without a
// field, two exclusive keys, a number outside the field's width) is accepted only
// where the device refused it too, and is counted by reason.

public class GoldenApiTests
{
    /// <summary>The transcripts of the function instances and the buses.</summary>
    private static readonly string[] ApiFiles =
    [
        "pfn-clk",
        "pfn-pwm",
        "pfn-servo",
        "pfn-shift",
        "spi",
        "i2c",
        "uart",
        "seq",
        "burst",
        "bus-sim",
        "map-v3",
        "stream",
        "pfn-sim",
    ];

    /// <summary>Every typed method of the new API the transcripts must exercise.</summary>
    private static readonly string[] CommandMethods =
    [
        "caps_fn_page",
        "map_usage",
        "map_fn_page",
        "map_stage_begin",
        "map_stage_row",
        "map_check",
        "map_commit",
        "xfer_diag",
        "pwm_set",
        "pwm_start",
        "pwm_stop",
        "pwm_state",
        "servo_set",
        "servo_move",
        "servo_release",
        "servo_start",
        "servo_stop",
        "servo_state",
        "clk_set",
        "clk_start",
        "clk_stop",
        "clk_state",
        "shift_cfg",
        "shift_get",
        "shift_set",
        "shift_update",
        "shift_start",
        "shift_stop",
        "shift_read",
        "spi_caps",
        "spi_cfg",
        "spi_xfer",
        "i2c_caps",
        "i2c_cfg",
        "i2c_read",
        "i2c_write",
        "i2c_write_read",
        "i2c_scan",
        "uart_caps",
        "uart_cfg",
        "uart_send",
        "uart_rx",
        "bus_xfer",
        "bus_seq_caps",
        "bus_seq_begin",
        "bus_seq_add",
        "bus_seq_run",
        "bus_seq_run_staged",
        "bus_seq_abort",
        "bus_seq_result",
        "bus_burst_caps",
        "bus_burst_rx",
        "bus_burst_tx",
        "bus_burst_data",
        "bus_burst_abort",
        "bus_burst_stat",
    ];

    private sealed record Exchange(string At, string Request, IReadOnlyList<string> Response);

    private static List<Exchange> Exchanges() =>
        ApiFiles
            .SelectMany(file => GoldenCorpus.Load(file)
                .SelectMany(c => c.Steps)
                .Where(s => s.Kind == GoldenStepKind.Request && s.Response.Count > 0)
                .Select(s => new Exchange($"{file}.txt:{s.Line}", s.Text, s.Response)))
            .ToList();

    // ---------------------------------------------------------------- spelling

    /// <summary>Spelling-independent form of one word: numbers in decimal (a <c>0x</c>
    /// number wider than 64 bits keeps its hex digits without leading zeros), decimals in
    /// the shortest form.</summary>
    private static string CanonPiece(string piece)
    {
        if (GoldenDispatch.Num(piece) is { } n)
        {
            return n.ToString(CultureInfo.InvariantCulture);
        }

        if (piece.StartsWith("0x", StringComparison.Ordinal) && piece.Length > 2
            && piece[2..].All(char.IsAsciiHexDigit))
        {
            return "0x" + piece[2..].TrimStart('0');
        }

        var body = piece.StartsWith('-') ? piece[1..] : piece;
        var dot = body.IndexOf('.');
        if (dot > 0 && body[..dot].All(char.IsAsciiDigit) && dot + 1 < body.Length
            && body[(dot + 1)..].All(char.IsAsciiDigit)
            && double.TryParse(piece, NumberStyles.Float, CultureInfo.InvariantCulture, out var v))
        {
            return v.ToString("R", CultureInfo.InvariantCulture);
        }

        return piece;
    }

    /// <summary>Spelling-independent form of a command line: lower case, numbers
    /// normalised, the <c>key=value</c> words in a fixed order (except in sequences, where
    /// the order of the words is the order of the operations), and the ignored repeat of
    /// <c>pattern run once</c> dropped.</summary>
    internal static string Canon(string line)
    {
        var lower = line.ToLowerInvariant();
        var words = lower.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)
            .Select(word =>
            {
                var output = new System.Text.StringBuilder();
                var piece = new System.Text.StringBuilder();
                foreach (var c in word)
                {
                    if (c is '=' or ':' or ',')
                    {
                        output.Append(CanonPiece(piece.ToString())).Append(c);
                        piece.Clear();
                    }
                    else
                    {
                        piece.Append(c);
                    }
                }

                return output.Append(CanonPiece(piece.ToString())).ToString();
            })
            .ToList();
        if (words.Count >= 3 && words[0] == "pattern" && words[1] == "run" && words[2] == "once")
        {
            words.RemoveRange(3, words.Count - 3);
        }

        var ordered = !(lower.StartsWith("bus seq run", StringComparison.Ordinal)
            || lower.StartsWith("bus seq add", StringComparison.Ordinal));
        if (ordered)
        {
            var keyed = new Queue<string>(
                words.Where(w => w.Contains('=')).Order(StringComparer.Ordinal));
            for (var i = 0; i < words.Count; i++)
            {
                if (words[i].Contains('='))
                {
                    words[i] = keyed.Dequeue();
                }
            }
        }

        return string.Join(' ', words);
    }

    [Fact]
    public void CanonIgnoresSpellingButNotValues()
    {
        Assert.Equal(Canon("PING 0xFFFFFFFF"), Canon("ping 4294967295"));
        Assert.Equal(Canon("pattern add 0x1:5 0x2:0xa"), Canon("pattern add 1:5 2:10"));
        Assert.Equal(Canon("pattern run once 3"), Canon("pattern run once"));
        Assert.NotEqual(Canon("write 0x1 0x1"), Canon("write 0x1 0x3"));
        Assert.NotEqual(Canon("pattern run loop 3"), Canon("pattern run loop 4"));
    }

    [Fact]
    public void CanonOrdersKeysNumbersAndDecimalsButNotSequenceOperations()
    {
        Assert.Equal(Canon("spi cfg s0 hz=0x7a120 mode=1"), Canon("spi cfg s0 mode=1 hz=500000"));
        Assert.Equal(
            Canon("pwm set led0 duty_pct=50.0 freq_hz=1000"),
            Canon("pwm set led0 freq_hz=1000 duty_pct=50"));
        Assert.Equal(Canon("shift set leds0 value=0x00AB"), Canon("shift set leds0 value=0xab"));
        Assert.Equal(
            Canon("clk start clk0,clk1 phase_deg=0,90"),
            Canon("clk start clk0,clk1 phase_deg=0,90.0"));
        Assert.NotEqual(
            Canon("bus seq run i0 wait ms=1 set pin=1 level=1"),
            Canon("bus seq run i0 set pin=1 level=1 wait ms=1"));
        Assert.NotEqual(Canon("spi cfg s0 hz=1"), Canon("spi cfg s0 hz=2"));
    }

    // ------------------------------------------------------------------ replay

    [Fact]
    public void TypedMethodsAgreeWithEveryGoldenExchange()
    {
        var exchanges = Exchanges();
        Assert.True(exchanges.Count > 1500, $"golden set looks truncated: {exchanges.Count}");

        var script = new Queue<string[]>();
        var device = new ScriptedDevice(_ => script.Count > 0 ? script.Dequeue() : null);
        using var conn = device.Connect();
        conn.CommandTimeout = TimeSpan.FromSeconds(2);

        var exercised = new HashSet<string>();
        var localRejections = 0;
        var skipped = new Dictionary<string, int>();
        var unsupported = new List<string>();
        var unspellable = new List<string>();

        foreach (var ex in exchanges)
        {
            var context = $"{ex.At} `{ex.Request}`";
            var header = ex.Response[0];

            // The SDK owns the device subscription; no typed method sends it.
            if (ex.Request.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)
                    .FirstOrDefault()?.Equals("subscribe", StringComparison.OrdinalIgnoreCase) == true)
            {
                Count(skipped, "subscribe is owned by the SDK");
                continue;
            }

            // A name the device does not know is not a command.
            if (header == "ERR UNKNOWN_CMD")
            {
                Count(skipped, "the device answered ERR UNKNOWN_CMD");
                continue;
            }

            var sentBefore = device.Commands().Count;
            script.Clear();
            script.Enqueue([.. ex.Response]);
            Called called;
            try
            {
                called = GoldenDispatch.Dispatch(conn, ex.Request);
            }
            catch (UnsupportedRequestException)
            {
                unsupported.Add(context);
                continue;
            }
            catch (UnrepresentableException why)
            {
                if (header.StartsWith("ERR ", StringComparison.Ordinal))
                {
                    Count(skipped, why.Message);
                }
                else
                {
                    unspellable.Add($"{context}: {why.Message}");
                }

                continue;
            }
            finally
            {
                script.Clear();
            }

            exercised.Add(called.Method);

            // A resynchronisation ping is not part of the request.
            var sent = device.Commands().Skip(sentBefore).ToList();
            var isPing = ex.Request.StartsWith("ping ", StringComparison.OrdinalIgnoreCase);
            sent = isPing
                ? sent.TakeLast(1).ToList()
                : sent.Where(l => !l.StartsWith("ping ", StringComparison.Ordinal)).ToList();

            var errName = header.StartsWith("ERR ", StringComparison.Ordinal) ? header[4..] : null;
            switch (called.Error, errName)
            {
                case ({ Code: ErrorCode.InvalidArgument }, not null):
                    // Refused on the host before sending; the device would have answered
                    // ERR as well (R-PIN2, R-M1 and friends).
                    Assert.True(sent.Count == 0, $"{context}: refused locally but sent {string.Join("|", sent)}");
                    localRejections++;
                    continue;
                case (null, null):
                    break;
                case ({ } error, { } name):
                    Assert.Equal(SdkException.FromDeviceError(name).Message, error.Message);
                    break;
                case (null, { } name):
                    Assert.Fail($"{context}: device answered ERR {name}, method succeeded");
                    break;
                case ({ Code: ErrorCode.InvalidArgument }, null) when called.Method == "write":
                    // The device ignores `write` value bits outside the mask, including
                    // non-DIO bits; the SDK is stricter (R-PIN2).
                    Assert.True(sent.Count == 0, $"{context}: refused locally but sent {string.Join("|", sent)}");
                    continue;
                case ({ } error, null):
                    Assert.Fail($"{context}: device answered `{header}`, method failed: {error.Message}");
                    break;
            }

            if (called.Method == "pattern_add")
            {
                var wire = sent
                    .SelectMany(l => l["pattern add ".Length..].Split(' '))
                    .Select(Canon)
                    .ToList();
                var golden = Canon(ex.Request)["pattern add ".Length..].Split(' ').ToList();
                if (called.Error is null)
                {
                    Assert.Equal(golden, wire);
                }
                else
                {
                    // The first refused line ends the upload.
                    Assert.True(golden.Take(wire.Count).SequenceEqual(wire), $"{context}: sent {string.Join("|", wire)}");
                }
            }
            else
            {
                Assert.True(sent.Count == 1, $"{context}: sent {string.Join("|", sent)}");
                Assert.Equal(Canon(ex.Request), Canon(sent[0]));
            }
        }

        Assert.True(
            unsupported.Count == 0,
            $"{unsupported.Count} golden requests have no typed method (and are not an unknown command):\n"
                + string.Join("\n", unsupported));
        Assert.True(
            unspellable.Count == 0,
            $"{unspellable.Count} requests the device accepted cannot be spelled by the typed API:\n"
                + string.Join("\n", unspellable));
        foreach (var method in CommandMethods)
        {
            Assert.True(exercised.Contains(method), $"no golden exchange exercised `{method}`");
        }

        Assert.True(localRejections > 0, "expected some golden ERR cases to be refused locally");

        // The typed API must carry the bulk of the transcripts; what it cannot spell is
        // a minority of refused requests.
        var skippedTotal = skipped.Values.Sum();
        Assert.True(
            skippedTotal < exchanges.Count / 4,
            $"too many requests skipped ({skippedTotal} of {exchanges.Count}): "
                + string.Join(", ", skipped.Select(p => $"{p.Key} x{p.Value}")));
    }

    private static void Count(Dictionary<string, int> counts, string reason) =>
        counts[reason] = counts.GetValueOrDefault(reason) + 1;

    /// <summary>The <c>map stage</c> lines <c>MapStageLines</c> writes for a golden draft
    /// carry the same items as the transcript's rows, in rows of at most 256 bytes with
    /// their prefix, and are exactly the transcript's lines where the transcript packed its
    /// rows the way the SDK does (a draft of one row, or rows filled to the 200 byte
    /// limit).</summary>
    [Fact]
    public void MapStageLinesReproduceTheGoldenDrafts()
    {
        var drafts = 0;
        var identical = 0;
        foreach (var file in GoldenCorpus.Files.Concat(ApiFiles))
        {
            var requests = File.ReadAllLines(Path.Combine(GoldenCorpus.Directory, file + ".txt"))
                .Where(l => l.StartsWith("> ", StringComparison.Ordinal))
                .Select(l => l[2..])
                .ToList();
            for (var i = 0; i < requests.Count;)
            {
                if (!requests[i].StartsWith("map stage count=", StringComparison.Ordinal)
                    || GoldenDispatch.Num32(requests[i]["map stage count=".Length..]) is not { } count)
                {
                    i++;
                    continue;
                }

                var rows = requests.Skip(i + 1).Take((int)count).ToList();
                i += 1 + rows.Count;
                var complete = rows.Count == count
                    && rows.Select((r, k) => r.StartsWith($"map stage row={k} of={count} data=", StringComparison.Ordinal))
                        .All(ok => ok);
                if (!complete)
                {
                    continue;
                }

                var items = rows.Select(r => r[(r.IndexOf(" data=", StringComparison.Ordinal) + 6)..]).ToList();
                var lines = InstanceProtocol.MapStageLines(string.Join(';', items));
                var golden = new List<string> { $"map stage count={count}" };
                golden.AddRange(rows);
                string Items(IEnumerable<string> l) =>
                    string.Join(';', l.Skip(1).Select(r => r[(r.IndexOf(" data=", StringComparison.Ordinal) + 6)..]));
                Assert.Equal(Items(golden), Items(lines));
                Assert.All(lines, l => Assert.True(l.Length <= 256, l));
                Assert.Equal($"map stage count={lines.Count - 1}", lines[0]);
                if (count == 1 || lines.SequenceEqual(golden))
                {
                    Assert.Equal(golden, lines);
                    identical++;
                }

                drafts++;
            }
        }

        Assert.True(drafts > 300, $"only {drafts} complete drafts found");
        Assert.True(identical > 300, $"only {identical} drafts are reproduced exactly");
    }

    // ------------------------------------------------------------------ events

    /// <summary>Every pushed event of every transcript decodes to a typed event (none is
    /// unknown), and between them they cover all twelve kinds the device pushes, both
    /// <c>! TS</c> block versions included.</summary>
    [Fact]
    public void EveryGoldenEventDecodesToATypedEvent()
    {
        var kinds = new SortedSet<string>(StringComparer.Ordinal);
        var tsVersions = new HashSet<string>();
        foreach (var file in GoldenCorpus.Files.Concat(ApiFiles).Distinct())
        {
            foreach (var step in GoldenCorpus.Load(file).SelectMany(c => c.Steps))
            {
                var payloads = step.Kind switch
                {
                    GoldenStepKind.Event => [step.Text],
                    GoldenStepKind.Request => step.PreEvents.ToArray(),
                    _ => [],
                };
                foreach (var payload in payloads)
                {
                    var context = $"{file}.txt:{step.Line}: {payload}";
                    var ev = Protocol.ParsePushEvent(payload);
                    var kind = ev switch
                    {
                        EventBlock => Ts(tsVersions, "input events"),
                        ShiftBlock => Ts(tsVersions, "shift samples"),
                        PatternDoneEvent => "PATTERN_DONE",
                        PatternTimeoutEvent => "PATTERN_TIMEOUT",
                        FailsafeEvent => "FAILSAFE",
                        SeqDone => "SEQ_DONE",
                        ShiftChange => "SHIFT_CHANGE",
                        UartRx => "UART_RX",
                        UartTxDoneEvent => "UART_TX_DONE",
                        BurstBlock => "BD",
                        BurstDone => "BURST_DONE",
                        ClkDoneEvent => "CLK_DONE",
                        ServoDoneEvent => "SERVO_DONE",
                        _ => throw new Xunit.Sdk.XunitException($"{context}: not a typed event: {ev}"),
                    };
                    kinds.Add(kind);
                }
            }
        }

        Assert.Equal(
            [
                "BD",
                "BURST_DONE",
                "CLK_DONE",
                "FAILSAFE",
                "PATTERN_DONE",
                "PATTERN_TIMEOUT",
                "SEQ_DONE",
                "SERVO_DONE",
                "SHIFT_CHANGE",
                "TS",
                "UART_RX",
                "UART_TX_DONE",
            ],
            kinds);
        Assert.Equal(2, tsVersions.Count);
    }

    private static string Ts(HashSet<string> versions, string version)
    {
        versions.Add(version);
        return "TS";
    }

    /// <summary>The number after <paramref name="key"/> in a <c># decoded:</c> line: decimal,
    /// or <c>0x</c> hex.</summary>
    private static ulong DecodedField(string line, string key)
    {
        var token = line.Split(' ', StringSplitOptions.RemoveEmptyEntries)
            .FirstOrDefault(t => t.StartsWith(key, StringComparison.Ordinal))
            ?? throw new InvalidOperationException($"{line}: no {key}");
        return GoldenDispatch.Num(token[key.Length..])
            ?? throw new InvalidOperationException($"{line}: bad {key}");
    }

    /// <summary>The codec vectors of <c>xfer-events.txt</c>: every <c>line:</c> decodes to
    /// the bytes of <c>bytes:</c> and to the event list of its <c># decoded:</c> lines.</summary>
    [Fact]
    public void XferEventsVectorsDecodeToTheirDecodedLists()
    {
        var decoded = new List<string>();
        string? bytes = null;
        var cases = 0;
        foreach (var line in File.ReadAllLines(Path.Combine(GoldenCorpus.Directory, "xfer-events.txt")))
        {
            if (line.StartsWith("# decoded: ", StringComparison.Ordinal))
            {
                decoded.Add(line["# decoded: ".Length..]);
            }
            else if (line.StartsWith("bytes: ", StringComparison.Ordinal))
            {
                bytes = line["bytes: ".Length..];
            }
            else if (line.StartsWith("line: ! TS ", StringComparison.Ordinal))
            {
                var text = line["line: ! TS ".Length..];
                Assert.Equal(bytes, Convert.ToHexString(StreamCodec.Base64Decode(text)).ToLowerInvariant());
                var block = Assert.IsType<EventBlock>(StreamCodec.DecodeTsLine(text));
                var head = decoded[0];
                Assert.Equal(DecodedField(head, "seq="), block.Seq);
                Assert.Equal(DecodedField(head, "lost="), block.Lost);
                Assert.Equal(DecodedField(head, "time_kind0="), (ulong)block.Kind);
                var flags = DecodedField(head, "flags=");
                Assert.Equal((flags & 1) != 0, block.Stall);
                Assert.Equal((flags & 2) != 0, block.End);
                var events = decoded.Skip(1).ToList();
                Assert.Equal(events.Count, block.Events.Count);
                var ticks = DecodedField(head, "time0=");
                for (var i = 0; i < events.Count; i++)
                {
                    ticks += DecodedField(events[i], "dt=");
                    Assert.Equal((ticks, (uint)DecodedField(events[i], "pins=")), (block.Events[i].Ticks, block.Events[i].Inputs));
                }

                decoded.Clear();
                cases++;
            }
        }

        Assert.True(cases >= 12, $"only {cases} codec vectors found");
    }

    // ------------------------------------------------------------------- burst

    /// <summary>Byte <paramref name="index"/> of what a <c>~ spi_target reply=pattern:&lt;n&gt;</c>
    /// target sends (protocol/golden/README.md, "Directives").</summary>
    private static byte BurstPattern(int index) => (byte)(((index * 31) ^ (index >> 8)) & 0xFF);

    /// <summary>Replay the <c>! BD</c> and <c>! BURST_DONE</c> lines of every case of
    /// <c>burst.txt</c> through a <see cref="BurstReceiver"/> and compare its verdict with
    /// each <c>~ expect_burst</c>: the host reference judges a burst as the firmware's
    /// reference receiver does (SPEC-P3-BURST AC2), loss words included.</summary>
    [Fact]
    public void BurstReceiverReachesTheGoldenVerdicts()
    {
        var receiver = new BurstReceiver();
        var data = new List<byte>();
        BurstDone? done = null;
        var ok = 0;
        var losses = new SortedSet<string>(StringComparer.Ordinal);
        var lines = File.ReadAllLines(Path.Combine(GoldenCorpus.Directory, "burst.txt"));
        for (var n = 0; n < lines.Length; n++)
        {
            var line = lines[n];
            var context = $"burst.txt:{n + 1}";
            if (line.StartsWith("# --- ", StringComparison.Ordinal))
            {
                receiver = new BurstReceiver();
                data.Clear();
                done = null;
            }
            else if (line.StartsWith("< ! BD ", StringComparison.Ordinal))
            {
                try
                {
                    var block = Assert.IsType<BurstBlock>(Protocol.ParsePushEvent(line[4..]));

                    // A block after a loss is refused: it adds no data.
                    if (receiver.TryAccept(block, out var bytes, out _))
                    {
                        data.AddRange(bytes);
                    }
                }
                catch (SdkException)
                {
                    receiver.Malformed();
                }
            }
            else if (line.StartsWith("< ! BURST_DONE", StringComparison.Ordinal))
            {
                done = BusProtocol.ParseBurstDone(line["< ! BURST_DONE".Length..].Trim());
            }
            else if (line.StartsWith("~ expect_burst ", StringComparison.Ordinal))
            {
                BurstLoss? loss;
                uint total = 0;
                if (done is not null)
                {
                    receiver.TryFinish(done, out total, out loss);
                }
                else
                {
                    loss = receiver.Loss ?? new BurstLoss.Incomplete(0, receiver.Bytes);
                }

                var args = line["~ expect_burst ".Length..].Split(' ', StringSplitOptions.RemoveEmptyEntries);
                if (args[0] == "ok")
                {
                    Assert.True(loss is null, $"{context}: expect_burst ok, the receiver says {loss}");
                    foreach (var arg in args.Skip(1))
                    {
                        var parts = arg.Split('=', 2);
                        switch (parts)
                        {
                            case ["bytes", var count]:
                                Assert.Equal(uint.Parse(count, CultureInfo.InvariantCulture), total);
                                Assert.Equal((int)total, data.Count);
                                break;
                            case ["data", "pattern"]:
                                Assert.Equal(
                                    Enumerable.Range(0, data.Count).Select(BurstPattern).ToArray(),
                                    data.ToArray());
                                break;
                            case ["data", var hex]:
                                Assert.Equal(hex, Convert.ToHexString(data.ToArray()).ToLowerInvariant());
                                break;
                            default:
                                throw new Xunit.Sdk.XunitException($"{context}: unknown expect_burst argument {arg}");
                        }
                    }

                    ok++;
                }
                else
                {
                    Assert.True(loss is not null, $"{context}: expect_burst {args[0]}, the receiver says ok");
                    Assert.Equal(args[0], "loss=" + loss!.Name);
                    losses.Add(loss.Name);
                }

                receiver = new BurstReceiver();
                data.Clear();
                done = null;
            }
        }

        Assert.Equal(3, ok);
        Assert.Equal(["incomplete", "not_done", "seq_gap"], losses);
    }

    [Fact]
    public void PatternStepsParseInBothBases()
    {
        var parsed = GoldenDispatch.Steps(["0x1:5", "2:0xa"]);
        Assert.Equal([(1u, 5u), (2u, 10u)], parsed!.Select(s => (s.OutBits, s.HoldTicks)));
        Assert.Null(GoldenDispatch.Steps(["1"]));
    }
}
