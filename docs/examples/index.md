---
description: Six runnable workflows (AI approval, agent patterns, drip emails, durable retries, a daily job) and the host code a .NET app needs to run them.
---

# Examples

Each example is a workflow script you can run in the [playground](/playground/){target="_self"} or open as a diagram in the [designer](/playground/designer/){target="_self"}, plus the C# a real app needs around it. In the playground, the steps are simulated (`askLLM` returns canned text, `chargeCard` fails twice on purpose) and you skip ahead through timers instead of waiting.

| Example | What it shows |
|---|---|
| [Hello, durable world](./hello) | A step, a timer and an event. The basics of suspend, save and replay. |
| [AI reply with human approval](./ai-approval) | An LLM drafts, a person approves within 3 days, or it escalates. |
| [Onboarding drip emails](./drip) | A week of emails with timers in between and a branch on user activity. |
| [Durable retries](./retries) | A payment step that fails, is retried minutes later, and charges once. |
| [AI agent patterns](./agent) | Routing, parallel steps, an evaluate-and-revise loop and an approval. |
| [Daily digest](./daily-digest) | A job that runs every day, forever, with `continueAsNew`. |

## The host side

The library runs a workflow until it finishes or waits, and hands you the state. Everything around that is your app: where the state is stored, what wakes a run when a timer comes due, and how events arrive. The example pages build on the pieces below. Swap in your own database and hosting.

### One engine

Configure a `WorkflowEngine` once at startup and share it. Concurrent runs on one instance are safe. Each example registers its own steps on top of this.

```csharp
using Jint.Native;
using Jint.Runtime.Interop;
using Jint.Workflows;

public static class WorkflowSetup
{
    public static WorkflowEngine CreateEngine(ILogger logger)
    {
        var workflow = new WorkflowEngine(setup: engine =>
        {
            // console.log goes to your logger. It's silent while a run replays.
            var console = new JsObject(engine);
            console.Set("log", new ClrFunction(engine, "log", (_, args) =>
            {
                logger.LogInformation("{Message}", string.Join(" ", args.Select(a => a.ToString())));
                return JsValue.Undefined;
            }));
            engine.SetValue("console", console);
        });

        workflow.RegisterSuspendFunction("sleep", args => DurationParser.Parse(args[0]));
        workflow.EnableExternalEvents();
        workflow.UseStepErrorMessages((step, ex) =>
        {
            logger.LogError(ex, "Workflow step {Step} failed", step);
            return $"{step} failed";
        });
        return workflow;
    }
}
```

Step results reach the script as JSON with their C# property names, so the examples return anonymous objects with the names the scripts read (`new { id = ... }`).

### A row per run

```csharp
public sealed class WorkflowRun
{
    public required string Id { get; init; }        // also the workflow's RunId
    public required string Workflow { get; init; }  // which script runs it, e.g. "ai-approval"
    public WorkflowStatus Status { get; set; }
    public string? StateJson { get; set; }
    public DateTimeOffset? WakeAt { get; set; }     // when the scheduler should resume it
    public string[] WaitingFor { get; set; } = [];  // event names it accepts right now

    // Record what an activation returned.
    public void Apply(WorkflowResult result, DateTimeOffset now)
    {
        Status = result.Status;
        switch (result.Status)
        {
            case WorkflowStatus.Suspended:
                StateJson = result.State!.Serialize();
                WakeAt = result.NextResumeAt;            // null when only events can wake it
                WaitingFor = [.. result.State.PendingEventNames];
                break;
            case WorkflowStatus.ContinuedAsNew:
                StateJson = result.State!.Serialize();
                WakeAt = now;                            // start the next run right away
                WaitingFor = [];
                break;
            case WorkflowStatus.Completed:
                WakeAt = null;
                WaitingFor = [];
                break;
            case WorkflowStatus.Faulted:
                // The previous state is untouched. Keep it, log result.Exception,
                // and resume it again once the cause is fixed.
                WakeAt = null;
                break;
        }
    }
}

public interface IWorkflowRunStore
{
    Task<WorkflowRun?> GetAsync(string id, CancellationToken ct);
    Task SaveAsync(WorkflowRun run, CancellationToken ct);
    // Runs whose WakeAt has passed, locked so no other worker takes them.
    Task<IReadOnlyList<WorkflowRun>> ClaimDueAsync(DateTimeOffset now, CancellationToken ct);
}
```

Two activations of the same run must not overlap: load, run and save each run under a row lock, a version check, or a distributed lock such as Foundatio's `ILockProvider`.

### Starting a run

Save the row before starting, and use its id as the run id. If the process dies before the first state is saved, starting again gives every step the same `StepContext.Current.StepId`, so idempotent steps don't repeat their effects.

```csharp
public async Task<WorkflowRun> StartAsync(string name, object? input, CancellationToken ct)
{
    var run = new WorkflowRun { Id = Guid.NewGuid().ToString("N"), Workflow = name };
    await store.SaveAsync(run, ct);

    var result = await workflow.RunWorkflowAsync(scripts[name], "main",
        new WorkflowRunOptions { RunId = run.Id, CancellationToken = ct }, input);
    run.Apply(result, time.GetUtcNow());
    await store.SaveAsync(run, ct);
    return run;
}
```

`scripts` maps a workflow name to its current JavaScript source. The script isn't part of the state: every resume uses whatever you pass, so see [Versioning](/guide/versioning) before changing one that has runs in flight.

### Waking runs when timers come due

One loop covers every timer: `sleep`, durable retries, `waitForEvent` timeouts, and the next run after `continueAsNew`. `ResumeWorkflowAsync` without a value resolves the timer due soonest.

```csharp
public sealed class WorkflowScheduler(
    WorkflowEngine workflow, IWorkflowRunStore store,
    IReadOnlyDictionary<string, string> scripts, TimeProvider time) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(10));
        while (await timer.WaitForNextTickAsync(ct))
        {
            foreach (var run in await store.ClaimDueAsync(time.GetUtcNow(), ct))
            {
                var state = WorkflowState.Deserialize(run.StateJson!);
                var result = await workflow.ResumeWorkflowAsync(scripts[run.Workflow], state,
                    options: new WorkflowRunOptions { CancellationToken = ct });
                run.Apply(result, time.GetUtcNow());
                await store.SaveAsync(run, ct);
            }
        }
    }
}
```

A queue with delayed messages works just as well: enqueue the run id for `WakeAt`, and resume when it's delivered.

### Delivering events

Events come from your own endpoints. Check who is calling: the engine doesn't know.

```csharp
app.MapPost("/runs/{id}/events/{name}", async (string id, string name, JsonElement payload, CancellationToken ct) =>
{
    var run = await store.GetAsync(id, ct);
    if (run is null) return Results.NotFound();
    if (!run.WaitingFor.Contains(name)) return Results.Conflict($"Run {id} isn't waiting for '{name}'.");

    var state = WorkflowState.Deserialize(run.StateJson!);
    var result = await workflow.RaiseEventAsync(scripts[run.Workflow], state, name, payload,
        new WorkflowRunOptions { CancellationToken = ct });
    run.Apply(result, time.GetUtcNow());
    await store.SaveAsync(run, ct);
    return Results.Ok(new { status = run.Status.ToString() });
}).RequireAuthorization();
```

`RaiseEventAsync` throws `InvalidOperationException` if nothing in the run accepts that name, so the `WaitingFor` check only gives a friendlier error.
