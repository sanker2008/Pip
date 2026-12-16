using System;
using System.Linq;

internal sealed class RunAlert
{
    public string id { get; set; }
    public string kind { get; set; }
    public long sequence { get; set; }
    public long time { get; set; }
}

internal sealed class RunAlertFeed
{
    public int pid { get; set; }
    public RunAlert[] items { get; set; }
}

internal sealed class RunAlertCursor
{
    private int pid;
    private long sequence;
    private readonly long since;

    internal RunAlertCursor(long since) { this.since = since; }

    internal RunAlert[] Take(RunAlertFeed feed)
    {
        if (feed == null || feed.items == null) return new RunAlert[0];
        if (pid != feed.pid) { pid = feed.pid; sequence = 0; }
        Guid guid;
        var fresh = feed.items.Where(item => item != null && item.sequence > sequence && item.time >= since &&
            Guid.TryParseExact(item.id, "D", out guid) &&
            (item.kind == "waiting" || item.kind == "failed" || item.kind == "completed")).ToArray();
        if (fresh.Length != 0) sequence = fresh.Max(item => item.sequence);
        return fresh;
    }
}
