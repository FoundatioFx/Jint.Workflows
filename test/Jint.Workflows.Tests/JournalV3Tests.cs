using System.Diagnostics;
using Jint.Workflows;
using Microsoft.Extensions.Time.Testing;

namespace Jint.Workflows.Tests;

/// <summary>
/// Promise-returning, concurrent steps; the version 3 journal (slots, delivery order,
/// timestamps, pending placeholders); event routing; and the Run/Resume API.
/// </summary>
public class JournalV3Tests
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

    // --- Pending suspends hold their slot ---

    [Fact]
    public void StepScheduledAfterPendingWait_ResumesWithoutRerunningTheStep()
    {
        var (workflow, _) = CreateEngine();
        workflow.EnableExternalEvents();
        var notified = 0;
        workflow.RegisterStepFunction("notifyApprover", _ => ++notified);

        var script = @"
            async function main() {
                const [approval] = await Promise.all([waitForEvent('approval'), notifyApprover()]);
                return approval.ok;
            }";

        var r1 = workflow.RunWorkflow(script, "main");
        Assert.Equal(WorkflowStatus.Suspended, r1.Status);
        Assert.Equal(1, notified);

        var r2 = workflow.RaiseEvent(script, RoundTrip(r1), "approval", new { ok = true });
        Assert.Equal(WorkflowStatus.Completed, r2.Status);
        Assert.True(r2.Value!.AsBoolean());
        Assert.Equal(1, notified);
    }

    [Fact]
    public void SleepAndStepInPromiseAll_Resumes()
    {
        var (workflow, time) = CreateEngine();
        var loads = 0;
        workflow.RegisterStepFunction("load", _ => { loads++; return "data"; });

        var script = "async function main() { const [, d] = await Promise.all([sleep('1s'), load()]); return d; }";

        var r1 = workflow.RunWorkflow(script, "main");
        AdvanceTo(time, r1);
        var r2 = workflow.ResumeWorkflow(script, RoundTrip(r1));

        Assert.Equal(WorkflowStatus.Completed, r2.Status);
        Assert.Equal("data", r2.Value!.AsString());
        Assert.Equal(1, loads);
    }

    // --- Date.now() is workflow time, identical on replay ---

    [Fact]
    public void DateNow_ElapsedTimeAcrossSleeps_IsStableOnReplay()
    {
        var (workflow, time) = CreateEngine();

        var script = @"
            async function main() {
                const t0 = Date.now();
                await sleep('1d');
                const t1 = Date.now();
                await sleep('1d');
                const t2 = Date.now();
                return (t1 - t0) + ':' + (t2 - t0);
            }";

        var r1 = workflow.RunWorkflow(script, "main");
        AdvanceTo(time, r1);
        var r2 = workflow.ResumeWorkflow(script, RoundTrip(r1));
        AdvanceTo(time, r2);
        var r3 = workflow.ResumeWorkflow(script, RoundTrip(r2));

        var day = (long)TimeSpan.FromDays(1).TotalMilliseconds;
        Assert.Equal($"{day}:{2 * day}", r3.Value!.AsString());
    }

    [Fact]
    public void DateNow_AfterStep_IsTheStepCompletionTimeOnBothRuns()
    {
        var (workflow, time) = CreateEngine();
        workflow.RegisterStepFunction("work", _ => { time.Advance(TimeSpan.FromMinutes(5)); return 1; });

        var script = @"
            async function main() {
                await work();
                const t = Date.now();
                await sleep('1h');
                return t;
            }";

        var r1 = workflow.RunWorkflow(script, "main");
        AdvanceTo(time, r1);
        var r2 = workflow.ResumeWorkflow(script, RoundTrip(r1));

        Assert.Equal(s_fixedStart.AddMinutes(5).ToUnixTimeMilliseconds(), (long)r2.Value!.AsNumber());
    }

    // --- Events go to the wait that accepts them ---

    [Fact]
    public void RaiseEvent_UnknownName_Throws()
    {
        var workflow = new WorkflowEngine().EnableExternalEvents();
        var script = "async function main() { return await waitForEvent('manager-approval'); }";

        var r1 = workflow.RunWorkflow(script, "main");

        var ex = Assert.Throws<InvalidOperationException>(() => workflow.RaiseEvent(script, r1.State!, "newsletter-click"));
        Assert.Contains("'manager-approval'", ex.Message);
    }

    [Fact]
    public void RaiseEvent_RoutesToTheMatchingWait()
    {
        var workflow = new WorkflowEngine().EnableExternalEvents();
        var script = @"
            async function main() {
                return await Promise.race([
                    waitForEvent('cancel').then(() => 'cancelled'),
                    waitForEvent('payment').then(p => 'paid:' + p.amount),
                ]);
            }";

        var r1 = workflow.RunWorkflow(script, "main");
        Assert.Equal(2, r1.Suspensions.Count);
        Assert.Equal(new[] { "cancel", "payment" }, r1.State!.PendingEventNames);

        var r2 = workflow.RaiseEvent(script, RoundTrip(r1), "payment", new { amount = 5 });
        Assert.Equal("paid:5", r2.Value!.AsString());
    }

    [Fact]
    public void Resume_SuspensionId_PicksWhichPendingSuspensionToResolve()
    {
        var (workflow, time) = CreateEngine();
        workflow.EnableExternalEvents();
        var script = @"
            async function main() {
                return await Promise.race([
                    waitForEvent('approve').then(() => 'approved'),
                    sleep('1d').then(() => 'expired'),
                ]);
            }";

        var r1 = workflow.RunWorkflow(script, "main");
        var sleep = r1.Suspensions.Single(s => s.FunctionName == "sleep");
        Assert.Equal(s_fixedStart.AddDays(1), r1.NextResumeAt);

        AdvanceTo(time, r1);
        var r2 = workflow.ResumeWorkflow(script, r1.State!, options: new WorkflowRunOptions { SuspensionId = sleep.Id });
        Assert.Equal("expired", r2.Value!.AsString());
    }

    [Fact]
    public void EventStillPendingAfterAnotherResume_KeepsWaiting()
    {
        var (workflow, time) = CreateEngine();
        workflow.EnableExternalEvents();
        var script = @"
            async function main() {
                const p = waitForEvent('done');
                await sleep('1h');
                const v = await p;
                return 'got:' + v;
            }";

        var r1 = workflow.RunWorkflow(script, "main");
        Assert.Equal(2, r1.Suspensions.Count);

        AdvanceTo(time, r1);
        var sleep = r1.Suspensions.Single(s => s.FunctionName == "sleep");
        var r2 = workflow.ResumeWorkflow(script, RoundTrip(r1), options: new WorkflowRunOptions { SuspensionId = sleep.Id });
        Assert.Equal(WorkflowStatus.Suspended, r2.Status);
        Assert.Equal(new[] { "done" }, Assert.Single(r2.Suspensions).EventNames);

        var r3 = workflow.RaiseEvent(script, RoundTrip(r2), "done", "yes");
        Assert.Equal("got:yes", r3.Value!.AsString());
    }

    [Fact]
    public void RaiseEvent_InALoop_GoesToTheLiveWaitNotARaceLoser()
    {
        var (workflow, time) = CreateEngine();
        workflow.EnableExternalEvents();
        var reminders = 0;
        workflow.RegisterStepFunction("remind", _ => ++reminders);

        var script = @"
            async function main() {
                while (true) {
                    const r = await Promise.race([
                        waitForEvent('approve').then(() => 'approved'),
                        sleep('1d').then(() => 'timeout'),
                    ]);
                    if (r === 'approved') return 'approved after ' + count;
                    count = await remind();
                }
            }
            var count = 0;";

        var r1 = workflow.RunWorkflow(script, "main");
        AdvanceTo(time, r1);
        var r2 = workflow.ResumeWorkflow(script, RoundTrip(r1));   // the timer wins
        Assert.Equal(WorkflowStatus.Suspended, r2.Status);

        var r3 = workflow.RaiseEvent(script, RoundTrip(r2), "approve");
        Assert.Equal(WorkflowStatus.Completed, r3.Status);
        Assert.Equal("approved after 1", r3.Value!.AsString());
    }

    [Fact]
    public void Resume_WithoutSuspensionId_ResolvesTheDueTimer()
    {
        var (workflow, time) = CreateEngine();
        var script = @"
            async function main() {
                return await Promise.race([sleep('2h').then(() => 'long'), sleep('1h').then(() => 'short')]);
            }";

        var r1 = workflow.RunWorkflow(script, "main");
        AdvanceTo(time, r1);
        var r2 = workflow.ResumeWorkflow(script, r1.State!);

        Assert.Equal("short", r2.Value!.AsString());
    }

    [Fact]
    public void TimeoutEvent_PrefersTheWaitWithATimeout()
    {
        var workflow = new WorkflowEngine().EnableExternalEvents();
        var script = @"
            async function main() {
                return await Promise.race([
                    waitForEvent('a').then(() => 'a', e => 'a:' + e.name),
                    waitForEvent('b', { timeout: '1h' }).then(() => 'b', e => 'b:' + e.name),
                ]);
            }";

        var r1 = workflow.RunWorkflow(script, "main");
        var r2 = workflow.TimeoutEvent(script, r1.State!);

        Assert.Equal("b:TimeoutError", r2.Value!.AsString());
    }

    [Fact]
    public void Resume_ValueForARetry_Throws()
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("flaky", _ => throw new RetryableStepException("later", TimeSpan.FromMinutes(1)));
        var script = "async function main() { return await flaky(); }";

        var r1 = workflow.RunWorkflow(script, "main");

        Assert.Throws<ArgumentException>(() => workflow.ResumeWorkflow(script, r1.State!, "value"));
    }

    [Fact]
    public void RetryResume_DoesNotRepeatConsoleOutput()
    {
        var logs = new List<string>();
        var (workflow, time) = CreateEngine();
        workflow.SetValue("console", new { log = new Action<object>(m => logs.Add(m.ToString()!)) });
        var calls = 0;
        workflow.RegisterStepFunction("flaky", _ => ++calls == 1 ? throw new RetryableStepException("x", TimeSpan.FromMinutes(1)) : "ok");
        workflow.RegisterStepFunction("b", _ => "b");

        var script = @"
            async function main() {
                const p = flaky();
                await b();
                console.log('afterB');
                return await p;
            }";

        var r1 = workflow.RunWorkflow(script, "main");
        AdvanceTo(time, r1);
        var r2 = workflow.ResumeWorkflow(script, RoundTrip(r1));

        Assert.Equal("ok", r2.Value!.AsString());
        Assert.Equal(new[] { "afterB" }, logs);
    }

    [Fact]
    public void Drift_CaughtByTheScript_StillFaults()
    {
        var time = new FakeTimeProvider(s_fixedStart);
        var w = new WorkflowEngine(o => o.CatchClrExceptions(), timeProvider: time);
        w.RegisterSuspendFunction("sleep", args => DurationParser.Parse(args[0], time));
        w.RegisterStepFunction("a", _ => 1);
        w.RegisterStepFunction("b", _ => 2);

        var r1 = w.RunWorkflow("async function main() { await a(); await sleep('1s'); return 'v1'; }", "main");
        AdvanceTo(time, r1);
        var r2 = w.ResumeWorkflow("async function main() { try { await b(); } catch (e) { } await sleep('1s'); return 'v2'; }", r1.State!);

        Assert.Equal(WorkflowStatus.Faulted, r2.Status);
        Assert.IsType<JournalCompatibilityException>(r2.Exception);
    }

    public sealed class Exploding
    {
        public int Value => throw new InvalidOperationException("getter failed");
    }

    [Fact]
    public void StepResultThatCantBeSerialized_FailsTheStep()
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("make", _ => new Exploding());

        var result = workflow.RunWorkflow("async function main() { try { await make(); return 'no'; } catch (e) { return 'caught'; } }", "main");

        Assert.Equal("caught", result.Value!.AsString());
    }

    // --- Steps are promises and run concurrently ---

    [Fact]
    public async Task AsyncSteps_InPromiseAll_RunConcurrently()
    {
        var workflow = new WorkflowEngine();
        var aStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var bStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        // Each step waits for the other to start, so this only completes if both run at once.
        workflow.RegisterStepFunction("a", async (_, _) => { aStarted.SetResult(); await bStarted.Task.WaitAsync(TimeSpan.FromSeconds(5)); return "a"; });
        workflow.RegisterStepFunction("b", async (_, _) => { bStarted.SetResult(); await aStarted.Task.WaitAsync(TimeSpan.FromSeconds(5)); return "b"; });

        var result = await workflow.RunWorkflowAsync(
            "async function main() { const [x, y] = await Promise.all([a(), b()]); return x + y; }", "main");

        Assert.Equal(WorkflowStatus.Completed, result.Status);
        Assert.Equal("ab", result.Value!.AsString());
    }

    [Fact]
    public async Task Steps_CompletingOutOfOrder_ReplayInTheRecordedOrder()
    {
        var (workflow, time) = CreateEngine();
        var calls = new List<string>();
        workflow.RegisterStepFunction("slow", async (_, ct) => { lock (calls) calls.Add("slow"); await Task.Delay(150, ct); return 1; });
        workflow.RegisterStepFunction("fast", async (_, _) => { lock (calls) calls.Add("fast"); await Task.Yield(); return 2; });
        workflow.RegisterStepFunction("after", args => { lock (calls) calls.Add("after:" + args[0]); return args[0]; });

        // Whichever step finishes first schedules its follow-up first, so the follow-ups'
        // slots depend on completion order. Replay has to reproduce that order.
        var script = @"
            async function main() {
                const p1 = slow().then(() => after('slow'));
                const p2 = fast().then(() => after('fast'));
                const [x, y] = await Promise.all([p1, p2]);
                await sleep('1s');
                return x + ',' + y;
            }";

        var r1 = await workflow.RunWorkflowAsync(script, "main");
        Assert.Equal(WorkflowStatus.Suspended, r1.Status);
        Assert.Equal(new[] { "slow", "fast", "after:fast", "after:slow" }, calls);

        AdvanceTo(time, r1);
        var r2 = await workflow.ResumeWorkflowAsync(script, RoundTrip(r1));
        Assert.Equal(WorkflowStatus.Completed, r2.Status);
        Assert.Equal("slow,fast", r2.Value!.AsString());
        Assert.Equal(4, calls.Count);
    }

    [Fact]
    public void Steps_ReturnPromises_ThenAndAllSettledWork()
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("ok", _ => 1);
        workflow.RegisterStepFunction("boom", _ => throw new InvalidOperationException("nope"));

        var result = workflow.RunWorkflow(@"
            async function main() {
                const doubled = await ok().then(v => v * 2);
                const settled = await Promise.allSettled([ok(), boom()]);
                return doubled + ':' + settled.map(s => s.status).join(',') + ':' + settled[1].reason.message;
            }", "main");

        Assert.Equal("2:fulfilled,rejected:nope", result.Value!.AsString());
    }

    [Fact]
    public async Task ConcurrentRuns_DoNotBlockThreads()
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("io", async (_, ct) => { await Task.Delay(300, ct); return 1; });
        var script = "async function main() { return await io(); }";

        var sw = Stopwatch.StartNew();
        var results = await Task.WhenAll(Enumerable.Range(0, 64).Select(_ => workflow.RunWorkflowAsync(script, "main")));
        sw.Stop();

        Assert.All(results, r => Assert.Equal(WorkflowStatus.Completed, r.Status));
        Assert.True(sw.Elapsed < TimeSpan.FromSeconds(3), $"64 concurrent 300ms runs took {sw.Elapsed}.");
    }

    [Fact]
    public void RaceLoser_IsCancelledAndStoppedBeforeTheRunReturns()
    {
        var workflow = new WorkflowEngine();
        var loserStopped = false;
        workflow.RegisterStepFunction("quick", _ => "quick");
        workflow.RegisterStepFunction("slow", async (_, ct) =>
        {
            try { await Task.Delay(Timeout.Infinite, ct); return "slow"; }
            finally { loserStopped = true; }
        });

        var result = workflow.RunWorkflow("async function main() { return await Promise.race([quick(), slow()]); }", "main");

        Assert.Equal("quick", result.Value!.AsString());
        Assert.True(loserStopped);
    }

    [Fact]
    public async Task TimeoutInterval_IgnoresStepWaits_ButStopsLoopsAfterThem()
    {
        var workflow = new WorkflowEngine(configure: o => o.TimeoutInterval(TimeSpan.FromMilliseconds(300)));
        workflow.RegisterStepFunction("io", async (_, ct) => { await Task.Delay(500, ct); return 1; });

        var ok = await workflow.RunWorkflowAsync("async function main() { return await io(); }", "main");
        Assert.Equal(WorkflowStatus.Completed, ok.Status);

        var stuck = await workflow.RunWorkflowAsync("async function main() { await io(); while (true) {} }", "main");
        Assert.Equal(WorkflowStatus.Faulted, stuck.Status);
        Assert.IsType<TimeoutException>(stuck.Exception);
    }

    // --- Step results are JSON on the first run too ---

    public sealed class Order
    {
        public int Id { get; set; }
    }

    [Fact]
    public void StepResults_AreTheSameOnFirstRunAndReplay()
    {
        var (workflow, time) = CreateEngine();
        workflow.RegisterStepFunction("when", _ => new DateTime(2025, 1, 2, 3, 4, 5, DateTimeKind.Utc));
        workflow.RegisterStepFunction("order", _ => new Order { Id = 7 });

        var script = @"
            async function main() {
                const w = await when();
                const o = await order();
                const first = typeof w + ':' + o.Id + ':' + o.id;
                await sleep('1s');
                return first + '|' + typeof w + ':' + o.Id + ':' + o.id;
            }";

        var r1 = workflow.RunWorkflow(script, "main");
        AdvanceTo(time, r1);
        var r2 = workflow.ResumeWorkflow(script, RoundTrip(r1));

        var parts = r2.Value!.AsString().Split('|');
        Assert.Equal(parts[1], parts[0]);
    }

    // --- Retries ---

    [Fact]
    public void ParkedRetry_NotTargeted_StaysParked()
    {
        var (workflow, time) = CreateEngine();
        workflow.EnableExternalEvents();
        var calls = 0;
        workflow.RegisterStepFunction("flaky", _ =>
        {
            calls++;
            if (calls == 1) throw new RetryableStepException("later", TimeSpan.FromHours(1));
            return "ok";
        });

        var script = @"
            async function main() {
                const [v, e] = await Promise.all([flaky(), waitForEvent('go')]);
                return v + ':' + e;
            }";

        var r1 = workflow.RunWorkflow(script, "main");
        Assert.Equal(2, r1.Suspensions.Count);
        Assert.True(r1.Suspension!.IsRetry);

        var r2 = workflow.RaiseEvent(script, RoundTrip(r1), "go", "yes");
        Assert.Equal(WorkflowStatus.Suspended, r2.Status);
        Assert.True(Assert.Single(r2.Suspensions).IsRetry);
        Assert.Equal(1, calls);

        AdvanceTo(time, r2);
        var r3 = workflow.ResumeWorkflow(script, RoundTrip(r2));
        Assert.Equal("ok:yes", r3.Value!.AsString());
        Assert.Equal(2, calls);
    }

    // --- Version 2 states still resume ---

    [Fact]
    public void Version2State_Resumes()
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("load", _ => throw new InvalidOperationException("must not re-run"));
        workflow.RegisterSuspendFunction("approve");

        var v2 = """
            {"version":2,"entryPoint":"main","argumentsJson":"[\"A-1\"]","journal":[{"type":"step","name":"load","resultJson":"{\"total\":5}"}],"runId":"r1","startedAtMs":0}
            """;
        var script = "async function main(id) { const o = await load(id); const ok = await approve(o.total); return id + ':' + o.total + ':' + ok; }";

        var result = workflow.ResumeWorkflow(script, WorkflowState.Deserialize(v2), true);

        Assert.Equal(WorkflowStatus.Completed, result.Status);
        Assert.Equal("A-1:5:true", result.Value!.AsString());
    }

    [Fact]
    public void Version2RetryState_AsVersion2WroteIt_RerunsTheStep()
    {
        // Version 2 didn't persist isRetry, so a stored retry looks like any other suspension.
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("load", _ => "loaded");
        workflow.RegisterStepFunction("flaky", _ => "ok");

        var v2 = """
            {"version":2,"entryPoint":"main","argumentsJson":"[]","journal":[{"type":"step","name":"load","resultJson":"\"loaded\""}],"runId":"r1","startedAtMs":0}
            """;
        var script = "async function main() { var a = await load(); return a + ':' + await flaky(); }";

        var result = workflow.ResumeWorkflow(script, WorkflowState.Deserialize(v2));

        Assert.Equal("loaded:ok", result.Value!.AsString());
    }

    [Fact]
    public void Version2RetryState_RerunsTheStep()
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterStepFunction("load", _ => "loaded");
        workflow.RegisterStepFunction("flaky", _ => "ok");

        var v2 = """
            {"version":2,"entryPoint":"main","argumentsJson":"[]","journal":[{"type":"step","name":"load","resultJson":"\"loaded\""}],"runId":"r1","startedAtMs":0,"isRetry":true}
            """;
        var script = "async function main() { var a = await load(); return a + ':' + await flaky(); }";

        var result = workflow.ResumeWorkflow(script, WorkflowState.Deserialize(v2));

        Assert.Equal("loaded:ok", result.Value!.AsString());
    }

    // --- Drift detection ---

    [Fact]
    public void ScriptThatSchedulesANewStepDuringReplay_Faults()
    {
        var (workflow, time) = CreateEngine();
        workflow.RegisterStepFunction("a", _ => 1);
        workflow.RegisterStepFunction("b", _ => 2);

        var v1 = "async function main() { await a(); await sleep('1s'); return 'v1'; }";
        var v2 = "async function main() { await Promise.all([a(), b()]); await sleep('1s'); return 'v2'; }";

        var r1 = workflow.RunWorkflow(v1, "main");
        AdvanceTo(time, r1);
        var r2 = workflow.ResumeWorkflow(v2, r1.State!);

        Assert.Equal(WorkflowStatus.Faulted, r2.Status);
        Assert.IsType<JournalCompatibilityException>(r2.Exception);
    }

    // --- Run/Resume API ---

    [Fact]
    public void CancellationTokenAsWorkflowArgument_Throws()
    {
        var workflow = new WorkflowEngine();
        using var cts = new CancellationTokenSource();

        var ex = Assert.Throws<ArgumentException>(() => workflow.RunWorkflow("async function main() {}", "main", cts.Token));
        Assert.Contains("WorkflowRunOptions", ex.Message);
    }

    [Fact]
    public void OptionsAsResumeValue_Throws()
    {
        var (workflow, _) = CreateEngine();
        workflow.SetScript("async function main() { await sleep('1s'); }", "main");
        var r1 = workflow.Run();

        Assert.Throws<ArgumentException>(() => workflow.Resume(r1.State!, new WorkflowRunOptions()));
    }

    [Fact]
    public void ArrayResumeValue_IsDeliveredAsTheValue()
    {
        var workflow = new WorkflowEngine();
        workflow.RegisterSuspendFunction("pick");
        var script = "async function main(prefix) { const v = await pick(); return prefix + v.join('+'); }";

        var r1 = workflow.RunWorkflow(script, "main", "got:");
        var r2 = workflow.ResumeWorkflow(script, r1.State!, new[] { "x", "y" });

        Assert.Equal("got:x+y", r2.Value!.AsString());
    }

    public sealed class ScriptContext
    {
        public int Calls;
        public string Greet(string name) { Calls++; return "hi " + name; }
    }

    [Fact]
    public void LiveArgs_ArePassedAsCallableObjects()
    {
        var (workflow, time) = CreateEngine();
        workflow.SetScript("async function main(ctx) { await sleep('1s'); return ctx.Greet('bob'); }", "main");
        var ctx = new ScriptContext();
        var options = new WorkflowRunOptions { LiveArgs = [ctx] };

        var r1 = workflow.Run(options);
        AdvanceTo(time, r1);
        var r2 = workflow.Resume(r1.State!, options: options);

        Assert.Equal("hi bob", r2.Value!.AsString());
        Assert.Equal("[]", r1.State!.ArgumentsJson);
    }

    [Fact]
    public void LiveArgsAndJsonArgs_Throws()
    {
        var workflow = new WorkflowEngine();
        Assert.Throws<ArgumentException>(() =>
            workflow.RunWorkflow("async function main() {}", "main", new WorkflowRunOptions { LiveArgs = [1] }, 2));
    }

    [Fact]
    public void ResumingAContinueAsNewState_StartsTheNextRun()
    {
        var workflow = new WorkflowEngine();
        var script = "async function main(n) { if (n < 3) continueAsNew(n + 1); return 'n=' + n; }";

        var r = workflow.RunWorkflow(script, "main", 0);
        var hops = 0;
        while (r.Status == WorkflowStatus.ContinuedAsNew)
        {
            var parent = r.State!.RunId;
            r = workflow.ResumeWorkflow(script, r.State);
            hops++;
            if (r.State is not null) Assert.Equal(parent, r.State.ParentRunId);
        }

        Assert.Equal(3, hops);
        Assert.Equal("n=3", r.Value!.AsString());
    }
}
