using System.Diagnostics;
using System.Dynamic;

namespace Jint.Workflows.Tests;

/// <summary>Arguments a script passes to steps, suspend functions and continueAsNew, including hostile ones.</summary>
public class ArgumentConversionTests
{
    private static object? Capture(string expression)
    {
        object? captured = null;
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("echo", args => { captured = args[0]; return null; });
        var result = workflow.RunWorkflow($"async function main() {{ await echo({expression}); }}", "main");
        Assert.Null(result.Exception);
        return captured;
    }

    [Fact]
    public void Values_ConvertToTheSameClrTypesAsJint()
    {
        var value = Assert.IsAssignableFrom<IDictionary<string, object?>>(Capture(
            "{ s: 'a', n: 1.5, b: true, u: undefined, z: null, list: [1, , 'x', { k: 1 }], date: new Date(0), bytes: new Uint8Array([1, 2]), get g() { return 7; } }"));
        Assert.IsType<ExpandoObject>(value);
        Assert.Equal("a", value["s"]);
        Assert.Equal(1.5, value["n"]);
        Assert.Equal(true, value["b"]);
        Assert.Null(value["z"]);
        Assert.Equal(7d, value["g"]);
        Assert.IsType<DateTime>(value["date"]);
        Assert.Equal(new byte[] { 1, 2 }, value["bytes"]);
        var list = Assert.IsType<object?[]>(value["list"]);
        Assert.Equal(4, list.Length);
        Assert.Null(list[1]);
        Assert.Equal(1d, ((IDictionary<string, object?>)list[3]!)["k"]);
        Assert.Empty((IDictionary<string, object?>)Capture("{}")!);
        Assert.Equal([1d, 2d], (object?[])Capture("new Proxy([1, 2], {})")!);
        Assert.Equal(1d, ((IDictionary<string, object?>)Capture("new Proxy({ a: 1 }, {})")!)["a"]);
    }

    [Theory]
    [InlineData("function f() { return { get x() { return f(); } }; }", "f()")]
    [InlineData("function f() { let o = {}; for (let i = 0; i < 30000; i++) o = { o }; return { get x() { return o; } }; }", "f()")]
    [InlineData("function f() { let o = {}; for (let i = 0; i < 30000; i++) o = { o }; return new Proxy(o, {}); }", "f()")]
    [InlineData("function f() { const a = []; a.push(a); return a; }", "f()")]
    public void DeepOrCyclicArguments_AreCatchableErrorsNotStackOverflows(string helper, string expression)
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("echo", args => args[0]);
        var result = workflow.RunWorkflow(helper + $$"""
            async function main() {
                const errors = [];
                try { await echo({{expression}}); } catch (e) { errors.push(e.name); }
                try { continueAsNew({{expression}}); } catch (e) { errors.push(e.name); }
                return errors.join();
            }
            """, "main");
        Assert.Equal("TypeError,TypeError", result.Value!.AsString());
    }

    [Theory]
    [InlineData("let a = [1]; for (let i = 0; i < 60; i++) a = [a, a];")]
    [InlineData("const a = []; a.length = 4000000000;")]
    public void HugeArguments_StopAtTheHostsLimits(string setup)
    {
        var workflow = new WorkflowEngine(options => options.TimeoutInterval(TimeSpan.FromMilliseconds(300)).LimitMemory(32_000_000));
        workflow.RegisterStepFunction("echo", args => null);
        var stopwatch = Stopwatch.StartNew();
        var result = workflow.RunWorkflow($"async function main() {{ {setup} await echo(a); }}", "main");
        Assert.Equal(WorkflowStatus.Faulted, result.Status);
        Assert.True(stopwatch.Elapsed < TimeSpan.FromSeconds(10), $"Took {stopwatch.Elapsed}.");
    }

    [Fact]
    public void ACaughtArgumentError_DoesNotShiftTheJournal()
    {
        var workflow = new WorkflowEngine().EnableExternalEvents();
        workflow.RegisterStepFunction("work", args => args[0]);
        workflow.RegisterSuspendFunction("ask");
        const string script = """
            async function main() {
                const cycle = {}; cycle.self = cycle;
                let caught = 0;
                for (const f of [() => work(cycle), () => ask(cycle), () => waitForEvent('')]) {
                    try { await f(); } catch (e) { caught++; }
                }
                const answer = await ask();
                return `${caught}:${await work(answer)}`;
            }
            """;
        var r1 = workflow.RunWorkflow(script, "main");
        Assert.Equal(WorkflowStatus.Suspended, r1.Status);
        var r2 = workflow.ResumeWorkflow(script, WorkflowState.Deserialize(r1.State!.Serialize()), "yes");
        Assert.Equal("3:yes", r2.Value!.AsString());
    }
}
