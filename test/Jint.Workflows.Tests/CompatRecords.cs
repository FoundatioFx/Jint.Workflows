namespace Jint.Workflows.Tests.Compat;

public sealed class Checkpoint
{
    public int K { get; set; }
    public string StateJson { get; set; } = "";
    public long ClockMs { get; set; }
    public long ActionAtMs { get; set; }
    public int LogCount { get; set; }
    public string Suspension { get; set; } = "";
}

public sealed class GoldenRun
{
    public string Scenario { get; set; } = "";
    public string Version { get; set; } = "";
    public List<Checkpoint> Checkpoints { get; set; } = new();
    public string Final { get; set; } = "";
    public string? FinalError { get; set; }
    public List<string> Log { get; set; } = new();
}
