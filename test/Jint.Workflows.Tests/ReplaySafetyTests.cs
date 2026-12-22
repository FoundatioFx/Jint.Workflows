using System.Text.Json;

namespace Jint.Workflows.Tests;

/// <summary>Replay gives the same run, or says it can't.</summary>
public class ReplaySafetyTests
{
    [Theory]
    [InlineData("async function main() { await work(1); return 'shipped'; }")]
    [InlineData("async function main() { await work(1); throw new Error('no'); }")]
    [InlineData("async function main() { await work(1); continueAsNew(); }")]
    [InlineData("async function main() { return 'shipped'; }")]
    public void AScriptThatFinishesBeforeTheSavedPoint_IsIncompatible(string edited)
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("work", args => args[0]);
        workflow.RegisterSuspendFunction("ask");
        var state = workflow.RunWorkflow("async function main() { await work(1); await work(2); return await ask(); }", "main").State!;

        var result = workflow.ResumeWorkflow(edited, state, false);

        Assert.Equal(WorkflowStatus.Faulted, result.Status);
        Assert.IsType<JournalCompatibilityException>(result.Exception);
    }

    [Fact]
    public void Libraries_GetWorkflowTimeAndRandomNumbers()
    {
        var workflow = new WorkflowEngine().Execute("var libRandom = Math.random, libNow = Date.now, LibDate = Date; libRandom();");
        workflow.RegisterSuspendFunction("ask");
        const string script = """
            const first = Math.random();
            async function main() { await ask(); return [first, libRandom(), libNow(), new LibDate().getTime()].join(); }
            """;
        var state = workflow.RunWorkflow(script, "main").State!;
        var a = workflow.ResumeWorkflow(script, state).Value!.AsString().Split(',');
        Thread.Sleep(20);
        var b = workflow.ResumeWorkflow(script, state).Value!.AsString().Split(',');

        Assert.Equal(a[..2], b[..2]);
        Assert.Equal(a[2], a[3]);
        // Loading a library doesn't change the sequence the script sees.
        var plain = new WorkflowEngine();
        plain.RegisterSuspendFunction("ask");
        Assert.Equal(a[0], plain.ResumeWorkflow("const first = Math.random(); async function main() { await ask(); return String(first); }", state).Value!.AsString());
    }

    [Fact]
    public void WaitForEvent_WithAZeroTimeout_IsDueNow()
    {
        var workflow = new WorkflowEngine().EnableExternalEvents();
        const string script = "async function main(t) { try { return await waitForEvent('x', { timeout: t }); } catch (e) { return e.name; } }";
        var r1 = workflow.RunWorkflow(script, "main", 0);
        Assert.NotNull(r1.NextResumeAt);
        Assert.Equal("TimeoutError", workflow.ResumeWorkflow(script, r1.State!).Value!.AsString());
        Assert.Null(workflow.RunWorkflow(script, "main", false).NextResumeAt);
    }

    [Theory]
    [InlineData(61)]
    [InlineData(63)]
    public void ADeeplyNestedResult_SavesAStateThatLoads(int depth)
    {
        object value = 1;
        for (var i = 0; i < depth; i++) value = new Dictionary<string, object> { ["x"] = value };
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("work", _ => value);
        workflow.RegisterSuspendFunction("ask");
        const string script = "async function main() { await work(); return await ask(); }";
        var state = workflow.RunWorkflow(script, "main").State!;
        Assert.Equal("ok", workflow.ResumeWorkflow(script, WorkflowState.Deserialize(state.Serialize()), "ok").Value!.AsString());
    }

    [Theory]
    [InlineData("{}")]
    [InlineData("null")]
    [InlineData("[1]")]
    [InlineData("{\"version\":3,\"entryPoint\":\"main\"}")]
    public void SomethingThatIsNotAState_SaysSo(string json)
    {
        var ex = Assert.Throws<JsonException>(() => WorkflowState.Deserialize(json));
        Assert.Contains("isn't a saved workflow state", ex.Message);
    }

    [Fact]
    public void RegisteringAStepAgain_ReplacesIt()
    {
        var workflow = new WorkflowEngine();
        const string script = "async function main() { return await s(); }";
        workflow.RegisterStepFunction("s", _ => "sync");
        workflow.RegisterStepFunction("s", (_, _) => Task.FromResult<object?>("async"));
        Assert.Equal("async", workflow.RunWorkflow(script, "main").Value!.AsString());
        workflow.RegisterStepFunction("s", _ => "sync");
        Assert.Equal("sync", workflow.RunWorkflow(script, "main").Value!.AsString());
    }

    [Fact]
    public void Events_KeepTheirShapeWhateverTheHostsNamingPolicy()
    {
        var workflow = new WorkflowEngine().EnableExternalEvents();
        workflow.UseJsonSerializerOptions(new JsonSerializerOptions { DictionaryKeyPolicy = JsonNamingPolicy.SnakeCaseUpper });
        const string script = "async function main() { try { return await waitForEvent('x', { timeout: '1h' }); } catch (e) { return e.name; } }";
        var state = workflow.RunWorkflow(script, "main").State!;
        Assert.Equal(5, workflow.RaiseEvent(script, state, "x", 5).Value!.AsNumber());
        Assert.Equal("TimeoutError", workflow.TimeoutEvent(script, state).Value!.AsString());
    }

    [Fact]
    public void StrictMode_AppliesToTheWorkflowScript()
    {
        var result = new WorkflowEngine(options => options.Strict()).RunWorkflow("async function main() { typo = 1; }", "main");
        Assert.Equal(WorkflowStatus.Faulted, result.Status);
        Assert.Contains("typo", result.Exception!.Message);
    }

    [Theory]
    [InlineData("let a = []; for (let i = 0; i < 40000; i++) a = [a]; JSON.stringify(a);")]
    [InlineData("let a = []; for (let i = 0; i < 40000; i++) a = [a]; String(a);")]
    [InlineData("let a = []; for (let i = 0; i < 40000; i++) a = [a]; a.flat(Infinity);")]
    [InlineData("function f() { return f() + 1; } f();")]
    public void OverflowingTheStack_IsAnErrorTheScriptCanCatch(string code)
    {
        // Without Jint's StackOverflowGuard each of these ends the process.
        var script = $"async function main() {{ try {{ {code} }} catch (e) {{ return e.name; }} }}";
        Assert.Equal("RangeError", new WorkflowEngine().RunWorkflow(script, "main").Value!.AsString());
    }

    [Fact]
    public void ResultsOverTheStateLimit_FaultTheRunBeforeItSuspends()
    {
        var calls = 0;
        var workflow = new WorkflowEngine().UseLimits(new WorkflowLimits { MaxStateBytes = 10_000 });
        workflow.RegisterStepFunction("chunk", _ => { calls++; return new string('x', 1_000); });

        var result = workflow.RunWorkflow("async function main() { for (let i = 0; i < 1000; i++) { try { await chunk(); } catch {} } return 'done'; }", "main");

        Assert.Equal(WorkflowStatus.Faulted, result.Status);
        Assert.IsType<WorkflowLimitExceededException>(result.Exception);
        Assert.Equal(10, calls);
    }

    [Fact]
    public void StepErrorsCountTowardsTheStateLimit()
    {
        var workflow = new WorkflowEngine().UseLimits(new WorkflowLimits { MaxStateBytes = 10_000 });
        workflow.RegisterStepFunction("bad", object? (_) => throw new StepException(new string('x', 1_000)));

        var result = workflow.RunWorkflow("async function main() { for (;;) { try { await bad(); } catch {} } }", "main");

        Assert.IsType<WorkflowLimitExceededException>(result.Exception);
    }

    [Fact]
    public void CaughtWaitErrorsCountTowardsTheStateLimit()
    {
        var workflow = new WorkflowEngine().UseLimits(new WorkflowLimits { MaxStateBytes = 10_000 });
        workflow.RegisterSuspendFunction("pause", _ => throw new FormatException(new string('x', 1_000)));

        // Never suspends, so nothing else checks the size.
        var result = workflow.RunWorkflow("async function main() { for (let i = 0; i < 100; i++) { try { await pause(); } catch {} } return 'done'; }", "main");

        Assert.Equal(WorkflowStatus.Faulted, result.Status);
        Assert.IsType<WorkflowLimitExceededException>(result.Exception);
    }
}
