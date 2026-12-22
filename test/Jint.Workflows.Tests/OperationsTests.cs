using System.Net;
using System.Net.Http;
using Jint.Workflows;
using Jint.Workflows.Fetch;
using Microsoft.Extensions.Time.Testing;

namespace Jint.Workflows.Tests;

/// <summary>
/// Replay checks, step context (idempotency keys), limits, and the error model.
/// </summary>
public class OperationsTests
{
    private static readonly DateTimeOffset s_fixedStart = new(2025, 6, 15, 12, 0, 0, TimeSpan.Zero);

    private static (WorkflowEngine workflow, FakeTimeProvider time) CreateEngine()
    {
        var time = new FakeTimeProvider(s_fixedStart);
        var workflow = new WorkflowEngine(timeProvider: time);
        workflow.RegisterSuspendFunction("sleep", args => DurationParser.Parse(args[0], time));
        return (workflow, time);
    }

    private static void AdvanceTo(FakeTimeProvider time, WorkflowResult result)
    {
        if (result.NextResumeAt is { } resumeAt) time.SetUtcNow(resumeAt);
    }

    private static WorkflowState RoundTrip(WorkflowResult result) =>
        WorkflowState.Deserialize(result.State!.Serialize());

    // --- Replay checks ---

    private const string OrderV1 = @"
        async function main(id) {
            const order = await load(id);
            await charge(order.total);
            const ok = await approve(order.total);
            return ok ? 'shipped' : 'cancelled';
        }";

    private static (WorkflowEngine workflow, Func<int> calls) CreateOrderEngine()
    {
        var calls = 0;
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("load", _ => { calls++; return new Dictionary<string, object> { ["total"] = 5 }; });
        workflow.RegisterStepFunction("charge", _ => { calls++; return true; });
        workflow.RegisterStepFunction("audit", _ => { calls++; return true; });
        workflow.RegisterSuspendFunction("approve", _ => { calls++; return null; });
        return (workflow, () => calls);
    }

    [Fact]
    public void Replay_UnchangedScript_IsCompatibleAndRunsNothing()
    {
        var (workflow, calls) = CreateOrderEngine();
        var state = RoundTrip(workflow.RunWorkflow(OrderV1, "main", "A-1"));
        var before = calls();

        var result = workflow.ReplayWorkflow(OrderV1, state);

        Assert.True(result.IsCompatible, result.Exception?.Message);
        Assert.Equal(before, calls());
    }

    [Fact]
    public void Replay_CodeAddedAfterTheWait_IsCompatible()
    {
        var (workflow, _) = CreateOrderEngine();
        var state = workflow.RunWorkflow(OrderV1, "main", "A-1").State!;
        var v2 = OrderV1.Replace("return ok ?", "await audit(); return ok ?");

        Assert.True(workflow.ReplayWorkflow(v2, state).IsCompatible);
    }

    [Fact]
    public void Replay_StepInsertedBeforeRecordedWork_IsIncompatible()
    {
        var (workflow, _) = CreateOrderEngine();
        var state = workflow.RunWorkflow(OrderV1, "main", "A-1").State!;
        var v2 = OrderV1.Replace("await charge(order.total);", "await audit(); await charge(order.total);");

        var result = workflow.ReplayWorkflow(v2, state);

        Assert.False(result.IsCompatible);
        var ex = Assert.IsType<JournalCompatibilityException>(result.Exception);
        Assert.Equal(1, ex.SlotIndex);
        Assert.Throws<JournalCompatibilityException>(result.EnsureCompatible);
    }

    [Fact]
    public void Replay_ScriptThatFinishesBeforeTheWait_IsIncompatible()
    {
        var (workflow, _) = CreateOrderEngine();
        var state = workflow.RunWorkflow(OrderV1, "main", "A-1").State!;
        var v2 = OrderV1.Replace("const ok = await approve(order.total);", "const ok = true;");

        var result = workflow.ReplayWorkflow(v2, state);

        Assert.False(result.IsCompatible);
        Assert.Contains("finished before", result.Exception!.Message);
    }

    [Fact]
    public void Replay_ScriptThatThrows_IsIncompatible()
    {
        var (workflow, _) = CreateOrderEngine();
        var state = workflow.RunWorkflow(OrderV1, "main", "A-1").State!;
        var v2 = OrderV1.Replace("await charge(order.total);", "await charge(order.totl.amount);");

        var result = workflow.ReplayWorkflow(v2, state);

        Assert.IsType<WorkflowFaultedException>(result.Exception);
    }

    [Fact]
    public void Replay_WithSetScript_AndVersion2State()
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("load", _ => throw new InvalidOperationException("must not run"));
        workflow.RegisterSuspendFunction("approve");
        workflow.SetScript("async function main(id) { const o = await load(id); return await approve(o.total); }", "main");
        var v2 = """
            {"version":2,"entryPoint":"main","argumentsJson":"[\"A-1\"]","journal":[{"type":"step","name":"load","resultJson":"{\"total\":5}"}],"runId":"r1","startedAtMs":0}
            """;

        Assert.True(workflow.Replay(WorkflowState.Deserialize(v2)).IsCompatible);
    }

    [Fact]
    public void Replay_ParkedRetry_IsCompatible()
    {
        var workflow = new WorkflowEngine();
        var calls = 0;
        workflow.RegisterStepFunction("flaky", _ => { calls++; throw new RetryableStepException("later", TimeSpan.FromMinutes(1)); });
        var script = "async function main() { return await flaky(); }";
        var state = workflow.RunWorkflow(script, "main").State!;

        Assert.True(workflow.ReplayWorkflow(script, state).IsCompatible);
        Assert.Equal(1, calls);
    }

    [Fact]
    public void Replay_ContinueAsNewState_RunsNoStepsOrCallbacks()
    {
        var (workflow, calls) = CreateOrderEngine();
        var script = "async function main(n) { if (n === 0) continueAsNew(1); return await approve(await load(n)); }";
        var next = workflow.RunWorkflow(script, "main", 0);
        Assert.Equal(WorkflowStatus.ContinuedAsNew, next.Status);
        var before = calls();

        Assert.True(workflow.ReplayWorkflow(script, next.State!).IsCompatible);
        Assert.Equal(before, calls());
    }

    // --- Step context ---

    [Fact]
    public void StepContext_StepIdIsStablePerCallAndUniqueAcrossCalls()
    {
        var (workflow, time) = CreateEngine();
        var seen = new List<string>();
        var attempts = 0;
        workflow.RegisterStepFunction("pay", async (args, ct) =>
        {
            await Task.Yield();
            var ctx = StepContext.Current!;
            lock (seen) seen.Add($"{ctx.StepName}:{ctx.StepId}:{ctx.Attempt}:{ctx.Metadata.GetValueOrDefault("tenant")}");
            if (args[0] is "a" && ++attempts == 1) throw new RetryableStepException("later", TimeSpan.FromMinutes(1));
            return args[0];
        });

        var script = "async function main() { await pay('a'); await pay('b'); return 'done'; }";
        var start = workflow.RunWorkflow(script, "main");
        start.State!.Metadata["tenant"] = "acme";
        AdvanceTo(time, start);
        var done = workflow.ResumeWorkflow(script, RoundTrip(start));

        Assert.Equal(WorkflowStatus.Completed, done.Status);
        var runId = start.State.RunId;
        Assert.Equal(new[] { $"pay:{runId}:0:1:", $"pay:{runId}:0:2:acme", $"pay:{runId}:1:1:acme" }, seen);
        Assert.Null(StepContext.Current);
    }

    [Fact]
    public void StepContext_SameStepIdWhenAStateIsResumedTwice()
    {
        // A crash after the step ran but before the new state was saved means the old
        // state is resumed again. The repeated call gets the same id, so an external API
        // that dedupes on it sees one request.
        var workflow = new WorkflowEngine();
        workflow.RegisterSuspendFunction("approve");
        var ids = new List<string>();
        workflow.RegisterStepFunction("send", _ => { ids.Add(StepContext.Current!.StepId); return true; });
        var script = "async function main() { await approve(); await send(); await approve(); }";

        var state = RoundTrip(workflow.RunWorkflow(script, "main"));
        workflow.ResumeWorkflow(script, state, true);
        workflow.ResumeWorkflow(script, state, true);

        Assert.Equal(2, ids.Count);
        Assert.Equal(ids[0], ids[1]);
    }

    // --- Limits ---

    [Fact]
    public void Limits_TooManyJournalEntries_Faults_EvenIfTheScriptCatches()
    {
        var workflow = new WorkflowEngine().UseLimits(new WorkflowLimits { MaxJournalEntries = 5 });
        workflow.RegisterStepFunction("tick", _ => 1);

        var result = workflow.RunWorkflow(@"
            async function main() {
                try { while (true) await tick(); } catch (e) { return 'caught'; }
            }", "main");

        Assert.Equal(WorkflowStatus.Faulted, result.Status);
        Assert.IsType<WorkflowLimitExceededException>(result.Exception);
        Assert.Contains("continueAsNew", result.Exception!.Message);
    }

    [Fact]
    public void Limits_OversizedStepResult_FailsTheStep()
    {
        var workflow = new WorkflowEngine().UseLimits(new WorkflowLimits { MaxResultBytes = 100 });
        workflow.RegisterStepFunction("big", _ => new string('x', 200));

        var result = workflow.RunWorkflow(@"
            async function main() { try { await big(); return 'no'; } catch (e) { return e.code; } }", "main");

        Assert.Equal("RESULT_TOO_LARGE", result.Value!.AsString());
    }

    [Fact]
    public void Limits_OversizedResumeValue_Throws()
    {
        var workflow = new WorkflowEngine().UseLimits(new WorkflowLimits { MaxResultBytes = 100 });
        workflow.RegisterSuspendFunction("wait");
        var script = "async function main() { return await wait(); }";
        var r1 = workflow.RunWorkflow(script, "main");

        Assert.Throws<ArgumentException>(() => workflow.ResumeWorkflow(script, r1.State!, new string('x', 200)));
    }

    [Fact]
    public void Limits_OversizedState_Faults()
    {
        var workflow = new WorkflowEngine().UseLimits(new WorkflowLimits { MaxStateBytes = 2_000 });
        workflow.RegisterStepFunction("chunk", _ => new string('x', 500));
        workflow.RegisterSuspendFunction("wait");

        var result = workflow.RunWorkflow(@"
            async function main() { for (let i = 0; i < 5; i++) await chunk(); await wait(); }", "main");

        Assert.Equal(WorkflowStatus.Faulted, result.Status);
        Assert.IsType<WorkflowLimitExceededException>(result.Exception);
    }

    [Fact]
    public void Limits_None_IsUnlimited()
    {
        var workflow = new WorkflowEngine().UseLimits(WorkflowLimits.None);
        workflow.RegisterStepFunction("tick", _ => 1);

        var result = workflow.RunWorkflow("async function main() { for (let i = 0; i < 20000; i++) await tick(); return 'ok'; }", "main");

        Assert.Equal("ok", result.Value!.AsString());
    }

    [Fact]
    public void State_StoresResultsAsJsonValues()
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("load", _ => new Dictionary<string, object> { ["name"] = "a\"b" });
        workflow.RegisterSuspendFunction("wait");
        var script = "async function main() { const o = await load(); await wait(); return o.name; }";

        var r1 = workflow.RunWorkflow(script, "main");
        var json = r1.State!.Serialize();

        Assert.Contains("\"result\":{\"name\":\"a\\\"b\"}", json);
        Assert.Equal("a\"b", workflow.ResumeWorkflow(script, WorkflowState.Deserialize(json)).Value!.AsString());
    }

    // --- Error model ---

    [Fact]
    public void StepException_GivesTheScriptMessageCodeAndStep_OnBothRuns()
    {
        var (workflow, time) = CreateEngine();
        workflow.RegisterStepFunction("charge", _ => throw new StepException("Card declined", "CARD_DECLINED"));

        var script = @"
            async function main() {
                let first;
                try { await charge(); } catch (e) { first = [e.name, e.step, e.code, e.message, e instanceof Error].join('|'); }
                await sleep('1s');
                return first;
            }";

        var r1 = workflow.RunWorkflow(script, "main");
        Assert.Equal("CARD_DECLINED", r1.State!.Journal[0].Code);
        AdvanceTo(time, r1);
        var r2 = workflow.ResumeWorkflow(script, RoundTrip(r1));

        Assert.Equal("StepError|charge|CARD_DECLINED|Card declined|true", r2.Value!.AsString());
    }

    [Fact]
    public void UseStepErrorMessages_ReplacesUnexpectedMessages()
    {
        var logged = new List<string>();
        var workflow = new WorkflowEngine().UseStepErrorMessages((step, ex) =>
        {
            logged.Add($"{step}: {ex.Message}");
            return $"{step} failed";
        });
        workflow.RegisterStepFunction("query", _ => throw new InvalidOperationException("SELECT * FROM tenants -- timeout"));
        workflow.RegisterStepFunction("charge", _ => throw new StepException("Card declined", "CARD_DECLINED"));

        var result = workflow.RunWorkflow(@"
            async function main() {
                const out = [];
                for (const f of [query, charge]) { try { await f(); } catch (e) { out.push(e.message); } }
                return out.join('|');
            }", "main");

        Assert.Equal("query failed|Card declined", result.Value!.AsString());
        Assert.Equal(new[] { "query: SELECT * FROM tenants -- timeout" }, logged);
    }

    [Fact]
    public void UseStepErrorMessages_CallbackThatThrows_StillFailsTheStep()
    {
        var workflow = new WorkflowEngine().UseStepErrorMessages((_, _) => throw new Exception("oops"));
        workflow.RegisterStepFunction("bad", _ => throw new InvalidOperationException("secret"));

        var result = workflow.RunWorkflow("async function main() { try { await bad(); } catch (e) { return e.message; } }", "main");

        Assert.DoesNotContain("secret", result.Value!.AsString());
    }

    [Fact]
    public void FetchErrors_HaveACode_AndSkipTheMessageCallback()
    {
        var workflow = new WorkflowEngine()
            .UseStepErrorMessages((_, _) => "hidden")
            .EnableFetch(b => b.UseHttpClient(new HttpClient()).AllowHosts("example.com"));

        var result = workflow.RunWorkflow(@"
            async function main() { try { await fetch('https://evil.com'); } catch (e) { return e.code + ':' + e.message; } }", "main");

        Assert.Equal("FETCH_BLOCKED:fetch: requests to 'evil.com' are not allowed.", result.Value!.AsString());
    }

    // --- Script-author regressions from end-to-end testing ---

    [Theory]
    [InlineData("async function main() { const msg = 'export complete'; return msg; }", "export complete")]
    [InlineData("// export reports\nasync function main() { return 'ok'; }", "ok")]
    [InlineData("async function main() { return 'braces'; }\nexport { main };", "braces")]
    [InlineData("export\nasync function main() { return 'newline'; }", "newline")]
    [InlineData("const main = async () => 'const';", "const")]
    [InlineData("let main = async function () { return 'let'; };", "let")]
    public void ScriptsAndModules_AreDetectedByParsing(string script, string expected)
    {
        var result = new WorkflowEngine().RunWorkflow(script, "main");

        Assert.Equal(expected, result.Value!.AsString());
    }

    [Fact]
    public void ContinueAsNew_WithoutAwait_StopsTheScript()
    {
        var workflow = new WorkflowEngine(o => o.CatchClrExceptions());
        var sent = 0;
        workflow.RegisterStepFunction("sendEmail", _ => ++sent);

        var plain = workflow.RunWorkflow("async function main() { continueAsNew(1); await sendEmail(); }", "main");
        var caught = workflow.RunWorkflow("async function main() { try { continueAsNew(1); } catch (e) { } await sendEmail(); }", "main");

        Assert.Equal(WorkflowStatus.ContinuedAsNew, plain.Status);
        Assert.Equal(WorkflowStatus.ContinuedAsNew, caught.Status);
        Assert.Equal(0, sent);
    }

    [Theory]
    [InlineData("async function main( { }")]
    [InlineData("async function main() { let s = ''; while (true) s += 'x'; }")]
    [InlineData("async function main() { function f() { return f(); } return f(); }")]
    public void ScriptProblems_FaultInsteadOfThrowing(string script)
    {
        var workflow = new WorkflowEngine(o => o.LimitMemory(16_000_000).LimitRecursion(100).TimeoutInterval(TimeSpan.FromSeconds(5)));

        var result = workflow.RunWorkflow(script, "main");

        Assert.Equal(WorkflowStatus.Faulted, result.Status);
    }

    [Fact]
    public void BadSuspendArguments_AreCatchableTypeErrors()
    {
        var (workflow, _) = CreateEngine();
        workflow.EnableExternalEvents();

        var result = workflow.RunWorkflow(@"
            async function main() {
                const out = [];
                for (const f of [() => sleep('5 minutes'), () => sleep(), () => waitForEvent('x', { timeout: 'soon' })]) {
                    try { await f(); } catch (e) { out.push(e.name); }
                }
                return out.join(',');
            }", "main");

        Assert.Equal("TypeError,TypeError,TypeError", result.Value!.AsString());
    }

    [Fact]
    public void Resume_WithOnlyAWaitForEventPending_Throws()
    {
        var workflow = new WorkflowEngine().EnableExternalEvents();
        var script = "async function main() { return await waitForEvent('x', { timeout: '1h' }); }";
        var r1 = workflow.RunWorkflow(script, "main");

        var ex = Assert.Throws<InvalidOperationException>(() => workflow.ResumeWorkflow(script, r1.State!, "v"));
        Assert.Contains("RaiseEvent", ex.Message);
    }

    [Fact]
    public void Resume_WithAValue_GoesToTheInputWaitNotADueTimer()
    {
        var (workflow, time) = CreateEngine();
        workflow.RegisterSuspendFunction("ask");
        var script = "async function main() { const [a] = await Promise.all([ask(), sleep('1s')]); return a; }";

        var r1 = workflow.RunWorkflow(script, "main");
        AdvanceTo(time, r1);
        var r2 = workflow.ResumeWorkflow(script, r1.State!, "answer");   // the sleep is due, but the value is for ask
        var r3 = workflow.ResumeWorkflow(script, r2.State!);

        Assert.Equal("answer", r3.Value!.AsString());
    }

    [Fact]
    public void LiveArgsWorkflow_ResumedWithoutLiveArgs_Throws()
    {
        var (workflow, _) = CreateEngine();
        var script = "async function main(ctx) { await sleep('1s'); return ctx; }";
        var r1 = workflow.RunWorkflow(script, "main", new WorkflowRunOptions { LiveArgs = [new object()] });
        var state = RoundTrip(r1);

        Assert.True(state.UsesLiveArgs);
        Assert.Throws<ArgumentException>(() => workflow.ResumeWorkflow(script, state));
        Assert.Throws<ArgumentException>(() => workflow.ReplayWorkflow(script, state));
    }

    [Fact]
    public void DateWithoutNew_ReturnsAString()
    {
        var result = new WorkflowEngine().RunWorkflow("async function main() { return typeof Date() + ':' + typeof new Date(); }", "main");

        Assert.Equal("string:object", result.Value!.AsString());
    }

    [Theory]
    [InlineData("250ms", 250)]
    [InlineData("1h30m", 5_400_000)]
    [InlineData("1w", 604_800_000)]
    [InlineData("2d 4h", 187_200_000)]
    [InlineData("10", 10)]
    public void DurationParser_AcceptsCompoundAndSmallUnits(string input, long expectedMs)
    {
        var now = DateTimeOffset.UnixEpoch;
        var time = new FakeTimeProvider(now);

        Assert.Equal(expectedMs, (long)(DurationParser.Parse(input, time) - now).TotalMilliseconds);
    }

    [Theory]
    [InlineData("-5s")]
    [InlineData("-5")]
    [InlineData("5 minutes")]
    [InlineData("1h30")]
    public void DurationParser_RejectsInvalidDurations(string input)
    {
        Assert.Throws<ArgumentException>(() => DurationParser.Parse(input));
    }

    // --- Orchestrator regressions from end-to-end testing ---

    [Theory]
    [InlineData("async function main() { try { return 'got:' + await waitForEvent('approve', { timeout: '1s' }); } catch (e) { return 'caught:' + e.name; } }")]
    [InlineData("async function main() { try { const { name } = await waitForEvent(['a', 'b'], { timeout: '1s' }); return name; } catch (e) { return 'caught:' + e.name; } }")]
    public void Resume_WithoutAValue_TimesOutADueEventWait(string script)
    {
        var (workflow, time) = CreateEngine();
        workflow.EnableExternalEvents();
        var r1 = workflow.RunWorkflow(script, "main");
        AdvanceTo(time, r1);

        var r2 = workflow.ResumeWorkflow(script, r1.State!);

        Assert.Equal("caught:TimeoutError", r2.Value!.AsString());
    }

    [Fact]
    public void Resume_SlightlyEarly_ResolvesTheSoonestTimer()
    {
        var (workflow, time) = CreateEngine();
        var script = "async function main() { return await Promise.race([sleep('3s').then(() => 'long'), sleep('1s').then(() => 'short')]); }";
        var r1 = workflow.RunWorkflow(script, "main");
        time.SetUtcNow(r1.NextResumeAt!.Value.AddMilliseconds(-20));

        Assert.Equal("short", workflow.ResumeWorkflow(script, r1.State!).Value!.AsString());
    }

    [Fact]
    public void RunIdAndMetadata_CanBeSetAtStart_SoTheFirstSegmentIsIdempotent()
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterSuspendFunction("wait");
        var seen = new List<string>();
        workflow.RegisterStepFunction("charge", _ => { var c = StepContext.Current!; seen.Add(c.StepId + "/" + c.Metadata["tenant"]); return true; });
        var options = new WorkflowRunOptions { RunId = "order-42", Metadata = new Dictionary<string, string> { ["tenant"] = "acme" } };
        var script = "async function main() { await charge(); await wait(); }";

        // The process "crashes" after the first run, before its state is saved, and starts again.
        workflow.RunWorkflow(script, "main", options);
        var second = workflow.RunWorkflow(script, "main", options);

        Assert.Equal(new[] { "order-42:0/acme", "order-42:0/acme" }, seen);
        Assert.Equal("acme", second.State!.Metadata["tenant"]);
        Assert.Equal("order-42", second.State.RunId);
        Assert.False(second.Suspension!.IsEventWait);
    }

    // --- Limits and replay-integrity regressions from end-to-end testing ---

    [Theory]
    [InlineData("let a = []; for (let i = 0; i < 20000; i++) a = [a]; return await echo(a);")]
    [InlineData("const o = {}; o.self = o; return await echo(o);")]
    public void DeepOrCyclicArguments_AreCatchableTypeErrors(string body)
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("echo", a => "ran");

        var result = workflow.RunWorkflow($"async function main() {{ try {{ {body} }} catch (e) {{ return e.name; }} }}", "main");

        Assert.Equal("TypeError", result.Value!.AsString());
    }

    [Fact]
    public async Task MemoryLimit_StillAppliesAfterAnAsyncStep()
    {
        // The script continues on the thread the step finished on, and Jint only measures memory
        // on the thread its limits were last reset on. Run many at once so steps finish on other
        // threads: before the fix, most of these got past the limit.
        var results = await Task.WhenAll(Enumerable.Range(0, 16).Select(_ => Task.Run(async () =>
        {
            var workflow = new WorkflowEngine(o => o.LimitMemory(50_000_000));
            workflow.RegisterStepFunction("slow", async (_, ct) => { await Task.Delay(20, ct); return 1; });
            workflow.RegisterStepFunction("fail", async (_, ct) => { await Task.Delay(20, ct); throw new StepException("nope"); });
            return await workflow.RunWorkflowAsync(@"
                async function main() {
                    await slow();
                    try { await fail(); } catch { const s = 'x'.repeat(1e8); return s.length; }
                }", "main");
        })));

        Assert.All(results, result =>
        {
            Assert.Equal(WorkflowStatus.Faulted, result.Status);
            Assert.IsType<Jint.Runtime.MemoryLimitExceededException>(result.Exception);
        });
    }

    [Fact]
    public void StatementLimit_AppliesPerActivation_SoLongWorkflowsStayResumable()
    {
        var workflow = new WorkflowEngine(o => o.MaxStatements(2_000)).EnableExternalEvents();
        // ~300 statements per event: the whole replay goes far past 2,000, each activation doesn't.
        var script = "async function main() { let n = 0; while (true) { for (let i = 0; i < 100; i++) n += i; const e = await waitForEvent('tick'); if (e === 'stop') return n; } }";

        var r = workflow.RunWorkflow(script, "main");
        for (var i = 0; i < 40; i++) r = workflow.RaiseEvent(script, r.State!, "tick", "go");
        r = workflow.RaiseEvent(script, r.State!, "tick", "stop");

        Assert.Equal(WorkflowStatus.Completed, r.Status);
    }

    [Fact]
    public void DateConstructorFromThePrototype_IsWorkflowTimeToo()
    {
        var (workflow, _) = CreateEngine();
        var result = workflow.RunWorkflow(@"
            async function main() {
                const Ctor = Object.getPrototypeOf(new Date()).constructor;
                return [Ctor.now(), new Ctor().getTime(), Date.prototype.constructor.now(), Date.now()].join(',');
            }", "main");

        var start = s_fixedStart.ToUnixTimeMilliseconds();
        Assert.Equal($"{start},{start},{start},{start}", result.Value!.AsString());
    }

    [Fact]
    public void ScriptBuiltInChanges_DontChangeWhatIsJournaled()
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("user", _ => new Dictionary<string, object> { ["name"] = "ann" });
        workflow.RegisterSuspendFunction("wait");

        var r1 = workflow.RunWorkflow("async function main() { Object.prototype.toJSON = () => 'TOJSON'; await user(); await wait(); }", "main");

        Assert.Equal("{\"name\":\"ann\"}", r1.State!.Journal[0].ResultJson);
    }

    [Theory]
    [InlineData("__wf_onFail = function () {}; throw new Error('real');", WorkflowStatus.Faulted)]
    [InlineData("if (typeof __wf_onDone !== 'undefined') __wf_onDone('forged'); await wait(); return 'x';", WorkflowStatus.Suspended)]
    public void InternalCallbacks_AreNotReachableFromTheScript(string body, WorkflowStatus expected)
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterSuspendFunction("wait");

        Assert.Equal(expected, workflow.RunWorkflow($"async function main() {{ {body} }}", "main").Status);
    }

    [Fact]
    public void ThrownObject_ToString_DoesNotRunInHostCode()
    {
        var workflow = new WorkflowEngine();
        var calls = 0;
        workflow.RegisterStepFunction("effect", _ => ++calls);

        var result = workflow.RunWorkflow("async function main() { throw { toString() { effect(); return 'x'; }, message: 'custom' }; }", "main");

        Assert.Equal(WorkflowStatus.Faulted, result.Status);
        Assert.Equal("custom", result.Exception!.Message);
        Assert.Equal(0, calls);
    }

    [Fact]
    public void StepErrorFields_CantBeFakedWithPrototypeSetters()
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("bad", _ => throw new StepException("no", "CODE"));

        var result = workflow.RunWorkflow(@"
            async function main() {
                Object.defineProperty(Error.prototype, 'code', { set() { throw new Error('setter ran'); }, get() { return 'FAKE'; } });
                try { await bad(); } catch (e) { return e.name + ':' + e.code; }
            }", "main");

        Assert.Equal("StepError:CODE", result.Value!.AsString());
    }

    [Fact]
    public void ContinueAsNew_StateOverTheLimit_Faults()
    {
        var workflow = new WorkflowEngine().UseLimits(new WorkflowLimits { MaxStateBytes = 10_000 });

        var result = workflow.RunWorkflow("async function main() { continueAsNew('x'.repeat(20000)); }", "main");

        Assert.IsType<WorkflowLimitExceededException>(result.Exception);
    }

    [Fact]
    public void PrototypeChanges_DontTimeOutEventWaits()
    {
        var workflow = new WorkflowEngine().EnableExternalEvents();
        var script = "async function main() { Object.prototype.__timeout = true; return await waitForEvent('go'); }";

        var r1 = workflow.RunWorkflow(script, "main");
        var r2 = workflow.RaiseEvent(script, r1.State!, "go", "payload");

        Assert.Equal("payload", r2.Value!.AsString());
    }

    [Fact]
    public void NonStringEventNames_AreTypeErrors()
    {
        var workflow = new WorkflowEngine().EnableExternalEvents();

        var result = workflow.RunWorkflow("async function main() { try { await waitForEvent([{ a: 1 }, 5]); } catch (e) { return e.name; } }", "main");

        Assert.Equal("TypeError", result.Value!.AsString());
    }
}
