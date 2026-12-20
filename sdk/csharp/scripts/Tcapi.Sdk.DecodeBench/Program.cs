// Decode throughput of the `! TS` event block decoder (HOST-004 AC4).
//
// Same two workloads as the Rust, Python and TypeScript benches: each iteration
// decodes the base64 text of one `! TS` line (StreamCodec.DecodeTsLine).
//   golden: the `line:` vectors of protocol/golden/xfer-events.txt, in turn
//   dense:  one maximum size block (one-bit changes, dt 1, 187 events)
using System.Diagnostics;
using Tcapi.Sdk;

const double RunForSeconds = 2.0;
const int DenseEvents = 187;
const string GoldenRelative = "protocol/golden/xfer-events.txt";

string GoldenPath()
{
    if (args.Length > 0)
    {
        return args[0];
    }

    for (var dir = new DirectoryInfo(Directory.GetCurrentDirectory()); dir is not null; dir = dir.Parent)
    {
        var candidate = Path.Combine(dir.FullName, GoldenRelative);
        if (File.Exists(candidate))
        {
            return candidate;
        }
    }

    throw new FileNotFoundException($"{GoldenRelative} not found above the current directory; pass its path");
}

List<string> GoldenLines()
{
    const string prefix = "line: ! TS ";
    return File.ReadAllLines(GoldenPath())
        .Where(l => l.StartsWith(prefix, StringComparison.Ordinal))
        .Select(l => l[prefix.Length..])
        .ToList();
}

string DenseLine()
{
    var data = new List<byte> { 0x10, 0, 0, DenseEvents & 0xff, DenseEvents >> 8, 0, 0, 0, 0 };
    for (var i = 0; i < DenseEvents; i++)
    {
        data.Add(1);
        data.Add((byte)(i % 2 == 0 ? 1 : 0));
    }

    return Convert.ToBase64String(data.ToArray());
}

int EventsOf(string line) =>
    StreamCodec.DecodeTsLine(line) is EventBlock block
        ? block.Events.Count
        : throw new InvalidOperationException("not an event block");

void Bench(string name, IReadOnlyList<string> lines)
{
    var perPass = lines.Sum(EventsOf);
    var bytesPerPass = lines.Sum(l => l.Length);
    foreach (var line in lines)
    {
        StreamCodec.DecodeTsLine(line); // warm up (JIT)
    }

    long passes = 0;
    var watch = Stopwatch.StartNew();
    while (watch.Elapsed.TotalSeconds < RunForSeconds)
    {
        foreach (var line in lines)
        {
            GC.KeepAlive(StreamCodec.DecodeTsLine(line));
        }

        passes++;
    }

    var secs = watch.Elapsed.TotalSeconds;
    Console.WriteLine(
        $"BENCH csharp {name}: {passes * perPass / secs:F0} events/s, "
        + $"{passes * lines.Count / secs:F0} blocks/s, "
        + $"{passes * bytesPerPass / secs / 1e6:F1} MB/s of base64 "
        + $"({lines.Count} blocks, {perPass} events per pass, {passes} passes in {secs:F2} s)");
}

var golden = GoldenLines();
if (golden.Count < 10)
{
    throw new InvalidOperationException($"golden vectors found: {golden.Count}");
}

Bench("golden", golden);
var dense = DenseLine();
if (EventsOf(dense) != DenseEvents)
{
    throw new InvalidOperationException("dense block does not decode to its event count");
}

Bench("dense", new[] { dense });
