using System.Text.Json;
using System.Text.Json.Nodes;

namespace Jint.Workflows.Tests;

public class StepResultTests
{
    private sealed record Order(Guid Id, TimeSpan Took, int[] Lines, JsonElement Extra);

    private enum Color { Red, Green }

    private static string Result(object? value)
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("s", _ => value);
        workflow.RegisterSuspendFunction("pause");
        var state = workflow.RunWorkflow("async function main() { const r = await s(); await pause(); return JSON.stringify(r); }", "main").State!;
        var json = WorkflowState.Deserialize(state.Serialize());
        // What the script sees after a resume is what was journaled.
        var resumed = workflow.ResumeWorkflow("async function main() { const r = await s(); await pause(); return JSON.stringify(r); }", json).Value!.AsString();
        Assert.Equal(state.Journal[0].ResultJson, resumed);
        return resumed;
    }

    public static readonly Guid Id = Guid.Parse("6f9619ff-8b86-4d01-b42d-00cf4fc964ff");

    public static IEnumerable<object?[]> Values() =>
    [
        [Id, $"\"{Id}\""],
        [new { g = Id }, $$"""{"g":"{{Id}}"}"""],
        [new Dictionary<string, object?> { ["g"] = Id }, $$"""{"g":"{{Id}}"}"""],
        [new List<Guid> { Id }, $"[\"{Id}\"]"],
        [JsonDocument.Parse("""{"a":[1,null,"x"]}""").RootElement, """{"a":[1,null,"x"]}"""],
        [JsonDocument.Parse("""{"a":1}"""), """{"a":1}"""],
        [JsonNode.Parse("""{"a":{"b":[2]}}"""), """{"a":{"b":[2]}}"""],
        [JsonValue.Create(5), "5"],
        [new[] { 1, 2 }.Select(x => x * 2), "[2,4]"],
        [new HashSet<int> { 1, 2 }, "[1,2]"],
        [new Queue<string>(["a", "b"]), """["a","b"]"""],
        [new[] { Id }.Where(_ => true), $"[\"{Id}\"]"],
        [TimeSpan.FromMinutes(90), "\"01:30:00\""],
        [new DateOnly(2026, 1, 5), "\"2026-01-05\""],
        [new TimeOnly(9, 30), "\"09:30:00\""],
        [new Uri("https://x.test/a"), "\"https://x.test/a\""],
        [new Order(Id, TimeSpan.FromSeconds(1), [1], JsonDocument.Parse("[true]").RootElement), $$"""{"Id":"{{Id}}","Took":"00:00:01","Lines":[1],"Extra":[true]}"""],
        // These were right already and stay as they were.
        [new[] { 1, 2 }, "[1,2]"],
        [new { a = 1, b = (string?)null }, """{"a":1,"b":null}"""],
        [new SortedDictionary<string, int> { ["k"] = 1 }, """{"k":1}"""],
        [Color.Green, "1"],
        ["x", "\"x\""],
        [null, "null"],
    ];

    [Theory]
    [MemberData(nameof(Values))]
    public void Results_AreJournaledAsTheirValue(object? value, string json) => Assert.Equal(json, Result(value));

    private static async Task<int> LaterAsync(int value) { await Task.Yield(); return value; }
    private static async Task NothingAsync() => await Task.Yield();
    private static async ValueTask<string> LaterValueAsync() { await Task.Yield(); return "v"; }

    [Fact]
    public void TasksFromASynchronousStep_AreAwaited()
    {
        Assert.Equal("7", Result(LaterAsync(7)));
        Assert.Equal("8", Result(Task.FromResult(8)));
        Assert.Equal("null", Result(NothingAsync()));
        Assert.Equal("null", Result(Task.CompletedTask));
        Assert.Equal("\"v\"", Result(LaterValueAsync()));
        Assert.Equal("null", Result(new ValueTask(Task.CompletedTask)));
    }

    [Fact]
    public void ATaskThatFails_FailsTheStep()
    {
        static async Task<int> Fail() { await Task.Yield(); throw new InvalidOperationException("no luck"); }

        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("s", _ => Fail());
        Assert.Equal("StepError no luck", workflow.RunWorkflow("async function main() { try { await s(); } catch (e) { return e.name + ' ' + e.message; } }", "main").Value!.AsString());
    }

    [Theory]
    [InlineData("sleep('5 minutes')")]
    [InlineData("waitForEvent('x', { timeout: 'soon' })")]
    [InlineData("waitForEvent('')")]
    public void ACaughtSuspendError_KeepsTheRestOfTheJournalInStep(string call)
    {
        var steps = 0;
        var workflow = new WorkflowEngine().EnableExternalEvents();
        workflow.RegisterSuspendFunction("sleep", args => DurationParser.Parse(args[0]));
        workflow.RegisterStepFunction("s", a => { steps++; return a[0]; });
        var script = $$"""
            async function main() {
                let caught = '';
                try { await {{call}}; } catch (e) { caught = e.name; }
                const a = await s(1);
                await sleep('1h');
                const b = await s(2);
                await sleep('1h');
                return caught + (a + b);
            }
            """;
        var first = workflow.RunWorkflow(script, "main");
        Assert.Equal(WorkflowStatus.Suspended, first.Status);
        Assert.True(workflow.ReplayWorkflow(script, first.State!).IsCompatible);
        var second = workflow.ResumeWorkflow(script, WorkflowState.Deserialize(first.State!.Serialize()));
        Assert.Equal(WorkflowStatus.Suspended, second.Status);
        var last = workflow.ResumeWorkflow(script, WorkflowState.Deserialize(second.State!.Serialize()));
        Assert.Equal("TypeError3", last.Value!.AsString());
        Assert.Equal(2, steps);
    }

    [Fact]
    public void ACaughtSuspendError_StaysAnErrorOnReplay()
    {
        var fails = true;
        var workflow = new WorkflowEngine();
        workflow.RegisterSuspendFunction("pause");
        workflow.RegisterSuspendFunction("until", _ => fails ? throw new ArgumentException("closed") : DateTimeOffset.UtcNow);
        const string script = "async function main() { let m = ''; try { await until(); } catch (e) { m = e.message; } await pause(); return m; }";
        var state = workflow.RunWorkflow(script, "main").State!;
        fails = false;
        Assert.Equal("until: closed", workflow.ResumeWorkflow(script, state).Value!.AsString());
    }

    public sealed class Context { public string Name => "live"; }

    [Fact]
    public void ContinueAsNew_WithArguments_WinsOverLiveArguments()
    {
        var workflow = new WorkflowEngine();
        var options = new WorkflowRunOptions { LiveArgs = [new Context()] };
        const string script = "async function main(a) { if (a.Name) continueAsNew(2); return 'got ' + a; }";
        var next = workflow.RunWorkflow(script, "main", options).State!;
        Assert.False(next.UsesLiveArgs);
        Assert.Equal("got 2", workflow.ResumeWorkflow(script, next, null, options).Value!.AsString());
        Assert.Equal("got 2", workflow.ResumeWorkflow(script, next).Value!.AsString());
    }

    [Fact]
    public void ContinueAsNew_WithoutArguments_KeepsTakingLiveOnes()
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterSuspendFunction("pause");
        var options = new WorkflowRunOptions { LiveArgs = [new Context()] };
        const string script = "async function main(a) { await pause(); if (a.Name) continueAsNew(); }";
        var first = workflow.RunWorkflow(script, "main", options).State!;
        var next = workflow.ResumeWorkflow(script, first, null, options);
        Assert.Equal(WorkflowStatus.ContinuedAsNew, next.Status);
        Assert.True(next.State!.UsesLiveArgs);
        Assert.Equal(WorkflowStatus.Suspended, workflow.ResumeWorkflow(script, next.State, null, options).Status);
        Assert.Throws<ArgumentException>(() => workflow.ResumeWorkflow(script, next.State));
    }
}
