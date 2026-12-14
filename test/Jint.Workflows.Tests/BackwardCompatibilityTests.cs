using System.Text.Json;
using Jint.Workflows.Tests.Compat;
using Microsoft.Extensions.Time.Testing;

namespace Jint.Workflows.Tests;

/// <summary>
/// Resumes real states saved by the published 0.1.0 and 0.2.0 packages.
/// <para>
/// Fixtures/Compat/v*.json were produced by running every scenario in
/// <see cref="Catalog"/> on the old package, saving the state at each suspension as an
/// orchestrator would, and recording what the old package did on resume.
/// expected-new.json is the outcome on this version, checked against a fresh run of the
/// same scenario on this version: it is the correct outcome even where the old package
/// got its own saved state wrong (see <see cref="Scenario.ExpectedDifference"/>). The
/// only differences from a fresh run come from values the old package recorded
/// (e.g. its Date.now() during replay).
/// </para>
/// </summary>
public class BackwardCompatibilityTests
{
    private sealed record Expected(string Version, string Scenario, int K, string Outcome, List<string> Log);

    private static readonly Dictionary<string, Expected> s_expected = JsonSerializer
        .Deserialize<List<Expected>>(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Fixtures", "Compat", "expected-new.json")))!
        .ToDictionary(e => $"{e.Version}/{e.Scenario}/{e.K}");

    private static List<GoldenRun> Load(string version) => JsonSerializer.Deserialize<List<GoldenRun>>(
        File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Fixtures", "Compat", $"v{version}.json")))!;

    public static TheoryData<string, string, int> SavedStates()
    {
        var data = new TheoryData<string, string, int>();
        foreach (var version in new[] { "0.1.0", "0.2.0" })
            foreach (var run in Load(version))
                foreach (var cp in run.Checkpoints)
                    data.Add(version, run.Scenario, cp.K);
        return data;
    }

    [Theory]
    [MemberData(nameof(SavedStates))]
    public void SavedState_FromOldVersion_Resumes(string version, string scenario, int k)
    {
        var golden = Load(version).Single(r => r.Scenario == scenario);
        var cp = golden.Checkpoints[k];
        var s = Catalog.All.Single(x => x.Name == scenario);
        var expected = s_expected[$"{version}/{scenario}/{k}"];

        var clock = new FakeTimeProvider(DateTimeOffset.FromUnixTimeMilliseconds(cp.ClockMs));
        var log = new List<string>();
        var engine = Harness.CreateEngine(s, clock, log);

        // A replay check must accept every state the old version could resume.
        var replay = s.LiveArgs
            ? engine.ReplayWorkflow(s.Script, WorkflowState.Deserialize(cp.StateJson), new WorkflowRunOptions { LiveArgs = Harness.LiveArgs([]) })
            : engine.ReplayWorkflow(s.Script, WorkflowState.Deserialize(cp.StateJson));
        Assert.True(replay.IsCompatible, replay.Exception?.Message);
        Assert.Empty(log);

        var state = WorkflowState.Deserialize(cp.StateJson);
        WorkflowResult r = null!;
        for (var j = k; j < s.Actions.Length; j++)
        {
            // Resume at the same times the old version was resumed.
            var at = j < golden.Checkpoints.Count ? golden.Checkpoints[j].ActionAtMs : 0;
            if (at > clock.GetUtcNow().ToUnixTimeMilliseconds()) clock.SetUtcNow(DateTimeOffset.FromUnixTimeMilliseconds(at));
            else clock.Advance(TimeSpan.FromMinutes(1));
            r = Harness.Apply(engine, s, state, s.Actions[j], log);
            if (r.Status != WorkflowStatus.Suspended) break;
            Assert.Equal("acme", r.State!.Metadata["tenant"]);
            state = WorkflowState.Deserialize(r.State.Serialize());
        }

        Assert.Equal(expected.Outcome, Harness.Describe(r));
        Assert.Equal(expected.Log, log);
    }
}
