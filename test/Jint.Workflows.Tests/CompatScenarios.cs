#define NEW
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using Jint.Workflows;
using Microsoft.Extensions.Time.Testing;
#if !V01
using Foundatio.Resilience;
using Jint.Workflows.Fetch;
#endif

namespace Jint.Workflows.Tests.Compat;

public sealed record Act(string Kind, object? Value = null, string? Event = null)
{
    public static Act Resume(object? value = null) => new("resume", value);
    public static Act Raise(string name, object? payload = null) => new("event", payload, name);
    public static Act Timeout() => new("timeout");
}

public sealed class Scenario
{
    public required string Name { get; init; }
    public required string Script { get; init; }
    public string Entry { get; init; } = "main";
    public object?[] Args { get; init; } = [];
    public Act[] Actions { get; init; } = [];
    /// <summary>1 = available since v0.1.0, 2 = needs v0.2.0 features (events, policies, fetch).</summary>
    public int Since { get; init; } = 1;
    public bool LiveArgs { get; init; }
    /// <summary>Why old and new are expected to differ, if they are.</summary>
    public string? ExpectedDifference { get; init; }
}

public sealed class Greeter
{
    private readonly List<string> _log;
    public Greeter(List<string> log) => _log = log;
    public string Greet(string name) { _log.Add("greet:" + name); return "hi " + name; }
}

public static class Harness
{
    public static readonly DateTimeOffset Start = new(2025, 6, 15, 12, 0, 0, TimeSpan.Zero);

    public static WorkflowEngine CreateEngine(Scenario s, FakeTimeProvider clock, List<string> log)
    {
        var e = new WorkflowEngine(timeProvider: clock);
        e.RegisterSuspendFunction("sleep", a => DurationParser.Parse(a[0], clock));
        e.RegisterSuspendFunction("approve");
        e.RegisterSuspendFunction("ask");

        void Step(string name, Func<object?[], object?> f) =>
            e.RegisterStepFunction(name, a => { log.Add(name + JsonSerializer.Serialize(a)); return f(a); });

        Step("load", a => new Dictionary<string, object?> { ["id"] = a.Length > 0 ? a[0] : null, ["total"] = 42.5, ["items"] = new[] { "a", "b" } });
        Step("echo", a => a.Length > 0 ? a[0] : null);
        Step("charge", _ => true);
        Step("mark", a => a.Length > 0 ? a[0] : "m");
        Step("fail", a => throw new InvalidOperationException("boom: " + (a.Length > 0 ? a[0] : "")));
        Step("weird", _ => new Dictionary<string, object?>
        {
            ["q"] = "she said \"hi\"\n\ttab \\ back </script>",
            ["u"] = "héllo 世界 🎉 \u2028",
            ["n"] = null,
            ["arr"] = new object?[] { 1, 2.5, -1e-7, 9007199254740991L, true, null, "" },
            ["json"] = "{\"a\":1}",
            ["resultJson"] = "x",
            ["nested"] = new Dictionary<string, object?> { ["deep"] = new Dictionary<string, object?> { ["x"] = 1 } },
        });
        Step("jsonString", _ => "{\"looks\":\"like json\"}");
        Step("nothing", _ => null);
        Step("date", _ => new DateTime(2024, 2, 29, 23, 59, 59, DateTimeKind.Utc));
        Step("numbers", _ => new object[] { 0, -5, 3.14159, 1e21, long.MaxValue, double.Epsilon });
        Step("empties", _ => new object?[] { "", Array.Empty<object>(), new Dictionary<string, object>(), false, 0 });
        Step("flaky", _ =>
        {
            if (clock.GetUtcNow() < Start.AddSeconds(30)) throw new RetryableStepException("try later", TimeSpan.FromMinutes(1));
            return "recovered";
        });
        e.RegisterStepFunction("asyncEcho", async (a, ct) =>
        {
            log.Add("asyncEcho" + JsonSerializer.Serialize(a));
            await Task.Delay(1, ct);
            return a.Length > 0 ? a[0] : null;
        });

#if !V01
        e.EnableExternalEvents();

        var attempts = new Dictionary<string, int>();
        e.RegisterStepFunction("policyStep", a =>
        {
            var key = JsonSerializer.Serialize(a);
            attempts[key] = attempts.GetValueOrDefault(key) + 1;
            if (attempts[key] < 3) throw new InvalidOperationException("transient");
            log.Add("policyStep" + key);
            return "ok after retries";
        }, new ResiliencePolicyBuilder().WithMaxAttempts(5).WithDelay(TimeSpan.Zero).Build());

        var http = new HttpClient(new StubHandler(log));
        e.EnableFetch(b => b.UseHttpClient(http)
#if NEW
            .AllowHosts("api.test")
#endif
        );
#endif
        return e;
    }

    public static object?[] LiveArgs(List<string> log) => [new Greeter(log)];

    public static WorkflowResult Run(WorkflowEngine e, Scenario s, List<string> log)
    {
        if (s.LiveArgs)
        {
#if NEW
            return e.RunWorkflow(s.Script, s.Entry, new WorkflowRunOptions { LiveArgs = LiveArgs(log) });
#else
            return e.RunWorkflow(s.Script, s.Entry, liveArgs: LiveArgs(log));
#endif
        }
        return e.RunWorkflow(s.Script, s.Entry, s.Args);
    }

    public static WorkflowResult Apply(WorkflowEngine e, Scenario s, WorkflowState state, Act a, List<string> log)
    {
        switch (a.Kind)
        {
            case "resume":
                if (s.LiveArgs)
                {
#if NEW
                    return e.ResumeWorkflow(s.Script, state, a.Value, new WorkflowRunOptions { LiveArgs = LiveArgs(log) });
#else
                    return e.ResumeWorkflow(s.Script, state, liveArgs: LiveArgs(log), resumeValue: a.Value);
#endif
                }
                return e.ResumeWorkflow(s.Script, state, a.Value);
#if !V01
            case "event":
                return e.RaiseEvent(s.Script, state, a.Event!, a.Value);
            case "timeout":
                return e.TimeoutEvent(s.Script, state);
#endif
            default:
                throw new NotSupportedException(a.Kind);
        }
    }

    public static string Describe(WorkflowResult r) => r.Status switch
    {
        WorkflowStatus.Completed => "Completed:" + r.Value?.ToString(),
        WorkflowStatus.Faulted => "Faulted",
        WorkflowStatus.Suspended => "Suspended:" + r.Suspension!.FunctionName,
        _ => r.Status.ToString(),
    };
}

#if !V01
public sealed class StubHandler(List<string> log) : HttpMessageHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        log.Add($"http {request.Method} {request.RequestUri!.PathAndQuery}");
        var body = JsonSerializer.Serialize(new { path = request.RequestUri.AbsolutePath, quote = "a\"b", n = 7 });
        return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(body, Encoding.UTF8, "application/json"),
            RequestMessage = request,
        });
    }
}
#endif

public static class Catalog
{
    public static readonly Scenario[] All =
    [
        new() { Name = "sleep-chain", Script = """
            async function main() {
                await mark('a'); await sleep('1h'); await mark('b'); await sleep('2h'); await mark('c'); await sleep(60000);
                return 'done';
            }
            """, Actions = [Act.Resume(), Act.Resume(), Act.Resume()] },
        new() { Name = "approve-branch-true", Args = ["ORD-1"], Script = """
            async function main(id) {
                const o = await load(id);
                const ok = await approve('manager', id, o.total);
                if (ok) { await charge(o.total); return 'charged ' + o.total; }
                return 'rejected';
            }
            """, Actions = [Act.Resume(true)] },
        new() { Name = "approve-branch-false", Args = ["ORD-2"], Script = """
            async function main(id) {
                const o = await load(id);
                const ok = await approve('manager', id);
                if (ok) { await charge(o.total); return 'charged'; }
                await mark('rejected'); return 'rejected';
            }
            """, Actions = [Act.Resume(false)] },
        new() { Name = "loop-of-asks", Script = """
            async function main() {
                let total = 0;
                for (let i = 0; i < 4; i++) { total += await ask(i); await mark(i); }
                return 'total=' + total;
            }
            """, Actions = [Act.Resume(1), Act.Resume(10), Act.Resume(100), Act.Resume(1000)] },
        new() { Name = "steps-in-loop-then-sleep", Script = """
            async function main() {
                const out = [];
                for (let i = 0; i < 25; i++) out.push(await echo(i * 2));
                await sleep('1d');
                return out.join(',');
            }
            """, Actions = [Act.Resume()] },
        new() { Name = "nested-helper", Script = """
            async function helper(x) { const v = await echo(x); await sleep('3d'); return v + 1; }
            async function main() { const a = await helper(1); const b = await helper(a); return a + ':' + b; }
            """, Actions = [Act.Resume(), Act.Resume()] },
        new() { Name = "caught-step-error-then-sleep", Script = """
            async function main() {
                let msg;
                try { await fail('db'); } catch (e) { msg = e.message; }
                await sleep('1h');
                return msg;
            }
            """, Actions = [Act.Resume()],
            ExpectedDifference = "v0.1/v0.2 can't resume a state with a step_error entry (they parse the message as JSON); fixed." },
        new() { Name = "try-finally-around-suspend", Script = """
            async function main() {
                const log = [];
                try { log.push(await ask('q')); } finally { log.push(await mark('cleanup')); }
                return log.join('|');
            }
            """, Actions = [Act.Resume("answer")] },
        new() { Name = "weird-result-values", Script = """
            async function main() { const w = await weird(); await sleep('1s'); return JSON.stringify(w); }
            """, Actions = [Act.Resume()] },
        new() { Name = "json-looking-string-result", Script = """
            async function main() { const s = await jsonString(); await sleep('1s'); return typeof s + ':' + s; }
            """, Actions = [Act.Resume()] },
        new() { Name = "null-result", Script = """
            async function main() { const v = await nothing(); await sleep('1s'); return String(v) + ':' + typeof v; }
            """, Actions = [Act.Resume()] },
        new() { Name = "numbers-result", Script = """
            async function main() { const n = await numbers(); await sleep('1s'); return JSON.stringify(n); }
            """, Actions = [Act.Resume()] },
        new() { Name = "empties-result", Script = """
            async function main() { const n = await empties(); await sleep('1s'); return JSON.stringify(n); }
            """, Actions = [Act.Resume()] },
        new() { Name = "date-result", Script = """
            async function main() { const d = await date(); await sleep('1s'); return typeof d + ':' + new Date(d).toISOString(); }
            """, Actions = [Act.Resume()] },
        new() { Name = "promise-all-steps", Script = """
            async function main() {
                const [a, b, c] = await Promise.all([echo('a'), echo('b'), asyncEcho('c')]);
                await sleep('1h');
                return a + b + c;
            }
            """, Actions = [Act.Resume()] },
        new() { Name = "promise-all-step-and-sleep", Script = """
            async function main() { const [, d] = await Promise.all([sleep('1h'), load('x')]); return d.id; }
            """, Actions = [Act.Resume()],
            ExpectedDifference = "v0.1/v0.2 recorded the step in the sleep's slot and can't resume this state either (F-3)." },
        new() { Name = "promise-all-two-sleeps", Script = """
            async function main() { await Promise.all([sleep('1h'), sleep('2h')]); await mark('after'); return 'done'; }
            """, Actions = [Act.Resume(), Act.Resume()] },
        new() { Name = "promise-race-steps", Script = """
            async function main() { const w = await Promise.race([echo('first'), echo('second')]); await sleep('1h'); return w; }
            """, Actions = [Act.Resume()] },
        new() { Name = "race-approve-vs-sleep", Script = """
            async function main() {
                const r = await Promise.race([approve('x').then(v => 'approved:' + v), sleep('1d').then(() => 'expired')]);
                await mark(r);
                return r;
            }
            """, Actions = [Act.Resume("yes")] },
        new() { Name = "unawaited-step-before-sleep", Script = """
            async function main() { mark('fire-and-forget'); await sleep('1h'); return await echo('after'); }
            """, Actions = [Act.Resume()] },
        new() { Name = "step-inside-then-of-sleep", Script = """
            async function main() { const v = await sleep('1h').then(() => echo('in-then')); return v; }
            """, Actions = [Act.Resume()] },
        new() { Name = "many-steps-then-sleep", Script = """
            async function main() {
                let s = 0;
                for (let i = 0; i < 300; i++) s += await echo(i);
                await sleep('1h');
                for (let i = 0; i < 10; i++) s += await echo(i);
                return 'sum=' + s;
            }
            """, Actions = [Act.Resume()] },
        new() { Name = "object-resume-value", Script = """
            async function main() { const v = await ask('form'); await mark(v.items.length); return JSON.stringify(v); }
            """, Actions = [Act.Resume(new { name = "Zoë \"Q\"", items = new[] { 1, 2, 3 }, nested = new { ok = true } })] },
        new() { Name = "string-resume-value-special", Script = """
            async function main() { const v = await ask(); return v + '|' + v.length; }
            """, Actions = [Act.Resume("line1\nline2 \"quoted\" \\ 🎉")] },
        new() { Name = "uncaught-error-after-resume", Script = """
            async function main() { await sleep('1h'); await fail('late'); return 'unreachable'; }
            """, Actions = [Act.Resume()] },
        new() { Name = "step-args-objects", Script = """
            async function main() {
                await echo({ a: [1, { b: 'c' }], d: null, e: 'x"y' });
                const v = await approve({ who: 'mgr', amounts: [1.5, 2] });
                return await echo('approved=' + v);
            }
            """, Actions = [Act.Resume(true)] },
        new() { Name = "retry-then-success", Script = """
            async function main() { const v = await flaky(); await mark(v); return v; }
            """, Actions = [Act.Resume()],
            ExpectedDifference = "v0.1/v0.2 never saved isRetry, so a saved retry resumed as a plain suspend (v0.2 faults, v0.1 gives the step a null result); the new version re-runs the step." },
        new() { Name = "retry-after-completed-steps", Script = """
            async function main() { const a = await echo('a'); const b = await flaky(); return a + ':' + b; }
            """, Actions = [Act.Resume()],
            ExpectedDifference = "Same as retry-then-success." },
        new() { Name = "math-random-after-sleep", Script = """
            async function main() { await sleep('1h'); const r = Math.random(); return (r >= 0 && r < 1) ? 'ok' : 'bad'; }
            """, Actions = [Act.Resume()] },
        new() { Name = "date-now-before-sleep", Script = """
            async function main() { const t0 = Date.now(); await sleep('2h'); const t1 = Date.now(); return String(t1 - t0); }
            """, Actions = [Act.Resume()] },
        new() { Name = "date-now-across-two-sleeps", Script = """
            async function main() { const t0 = Date.now(); await sleep('1h'); const t1 = Date.now(); await sleep('1h'); return (t1 - t0) + ':' + (Date.now() - t0); }
            """, Actions = [Act.Resume(), Act.Resume()],
            ExpectedDifference = "Date.now() fix (F-5): old versions return the start time for t1 on the second resume, giving 0 instead of 3600000." },
        new() { Name = "es-module", Script = """
            export async function main() { const v = await echo('mod'); await sleep('1h'); return v + '!'; }
            """, Actions = [Act.Resume()] },
        new() { Name = "live-args", LiveArgs = true, Script = """
            async function main(ctx) { const a = ctx.Greet('ann'); await sleep('1h'); return a + '/' + ctx.Greet('bob'); }
            """, Actions = [Act.Resume()] },
        new() { Name = "sequential-suspends-different-kinds", Script = """
            async function main() {
                await sleep('3d');
                const ok = await approve('manager');
                await mark('approved:' + ok);
                const note = await ask('note?');
                return ok + ':' + note;
            }
            """, Actions = [Act.Resume(), Act.Resume(true), Act.Resume("fine")] },
        new() { Name = "conditional-path-from-resume", Script = """
            async function main() {
                const path = await ask('which');
                if (path === 'a') { await mark('A1'); await sleep('1h'); await mark('A2'); }
                else { await mark('B1'); }
                return path;
            }
            """, Actions = [Act.Resume("a"), Act.Resume()] },
        new() { Name = "async-steps-sequence", Script = """
            async function main() { const a = await asyncEcho(1); await sleep('1h'); const b = await asyncEcho(2); return a + b; }
            """, Actions = [Act.Resume()] },
        new() { Name = "closure-state-across-suspends", Script = """
            function counter() { let n = 0; return { inc: async () => { n += await echo(1); return n; } }; }
            async function main() { const c = counter(); await c.inc(); await sleep('1h'); await c.inc(); await sleep('1h'); return 'n=' + await c.inc(); }
            """, Actions = [Act.Resume(), Act.Resume()] },
        new() { Name = "class-based", Script = """
            class Order { constructor(id) { this.id = id; this.log = []; }
                async process() { this.log.push((await load(this.id)).id); await sleep('1h'); this.log.push(await charge()); return this.log.join(','); } }
            async function main() { return await new Order('Z9').process(); }
            """, Actions = [Act.Resume()] },
        new() { Name = "resume-null-explicit", Script = """
            async function main() { const v = await ask(); return v === null ? 'null' : typeof v; }
            """, Actions = [Act.Resume(null)] },

        // ---- v0.2.0 features ----
        new() { Name = "event-single", Since = 2, Script = """
            async function main() { const p = await waitForEvent('payment'); await mark(p.amount); return 'paid ' + p.amount; }
            """, Actions = [Act.Raise("payment", new { amount = 100 })] },
        new() { Name = "event-multi", Since = 2, Script = """
            async function main() { const r = await waitForEvent(['payment', 'cancel']); return r.name + ':' + JSON.stringify(r.payload); }
            """, Actions = [Act.Raise("cancel", new { reason = "x" })] },
        new() { Name = "event-timeout", Since = 2, Script = """
            async function main() { try { await waitForEvent('x', { timeout: '1h' }); return 'got'; } catch (e) { await mark(e.name); return 'timeout:' + e.name; } }
            """, Actions = [Act.Timeout()] },
        new() { Name = "event-two-sequential", Since = 2, Script = """
            async function main() { const a = await waitForEvent('a'); await mark('between'); const b = await waitForEvent('b'); return a.v + b.v; }
            """, Actions = [Act.Raise("a", new { v = "1" }), Act.Raise("b", new { v = "2" })] },
        new() { Name = "event-race-first-observed", Since = 2, Script = """
            async function main() { return await Promise.race([waitForEvent('a').then(p => 'a' + p), waitForEvent('b').then(p => 'b' + p)]); }
            """, Actions = [Act.Raise("a", 1)] },
        new() { Name = "event-after-steps-and-sleep", Since = 2, Script = """
            async function main() { await load('o'); await sleep('1d'); const e = await waitForEvent('shipped', { timeout: '7d' }); return 'shipped ' + e.tracking; }
            """, Actions = [Act.Resume(), Act.Raise("shipped", new { tracking = "1Z" })] },
        new() { Name = "policy-step", Since = 2, Script = """
            async function main() { const v = await policyStep('p'); await sleep('1h'); return v; }
            """, Actions = [Act.Resume()] },
        new() { Name = "fetch-json", Since = 2, Script = """
            async function main() {
                const res = await fetch('https://api.test/orders/1');
                const body = await res.json();
                await sleep('1h');
                return res.status + ':' + body.path + ':' + body.quote + ':' + res.headers['content-type'];
            }
            """, Actions = [Act.Resume()] },
        new() { Name = "fetch-then-event", Since = 2, Script = """
            async function main() {
                const a = await (await fetch('https://api.test/a')).json();
                const ev = await waitForEvent('go');
                const b = await (await fetch('https://api.test/b?x=' + ev.x)).text();
                return a.path + '|' + b;
            }
            """, Actions = [Act.Raise("go", new { x = 5 })] },
    ];
}
