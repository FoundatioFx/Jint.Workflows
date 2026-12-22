---
description: A job that runs every day, forever, using continueAsNew so each day starts a fresh run with an empty journal.
---

# Daily digest

A job that runs every day, forever. Each day ends with `continueAsNew`, which starts a fresh run with an empty journal, so the state never grows.

[Open in the playground](/playground/#example=daily-digest){target="_self"} · [Open in the designer](/playground/designer/#example=daily-digest){target="_self"}

## The script

<<< @/../playground/examples/daily-digest.js

```mermaid
flowchart TD
    A["Run 1 (day 1)<br/>fetchHeadlines, askLLM,<br/>sendEmail, sleep('1d')"] -- "continueAsNew(topic, 2)" --> B["Run 2 (day 2)<br/>empty journal"]
    B -- "continueAsNew(topic, 3)" --> C["Run 3 (day 3)<br/>empty journal"]
    C -- "..." --> D["..."]
```

## Host side

This builds on the engine, run table and scheduler from the [examples overview](/examples/#the-host-side).

```csharp
var workflow = WorkflowSetup.CreateEngine(logger);
// llmPolicy is the resilience policy from the AI approval example.

workflow.RegisterStepFunction("fetchHeadlines", async (args, ct) =>
{
    var items = await news.SearchAsync(topic: (string)args[0]!, since: TimeSpan.FromDays(1), ct);
    return items.Select(i => new { title = i.Title, url = i.Url }).ToArray();
});

workflow.RegisterStepFunction("askLLM", async (args, ct) =>
    await ai.CompleteAsync((string)args[0]!, ct), llmPolicy);

workflow.RegisterStepFunction("sendEmail", async (args, ct) =>
{
    var messageId = await email.SendAsync(
        to: (string)args[0]!, subject: (string)args[1]!, body: (string)args[2]!,
        idempotencyKey: StepContext.Current!.StepId, ct);
    return new { id = messageId };
});

// Start it once.
await StartAsync("daily-digest", "dotnet", ct);
```

The scheduler from the overview runs it from there. When a day's `sleep('1d')` is resumed, the script calls `continueAsNew`, the result's status is `ContinuedAsNew`, and `Apply` saves the new state with `WakeAt` set to now. On the next tick the scheduler resumes that state, which starts the next day's run. To stop the job, mark the row cancelled.

## What to notice

- Each day is a separate run with its own `RunId`. `State.ParentRunId` points to the previous day's run, and metadata carries over.
- The journal holds one day's steps at most. A loop with `sleep('1d')` inside would add entries every day and replay all of them on every resume.
- `StepId` includes the run id, so each day's email gets its own idempotency key.
- The arguments carry what the next run needs (the topic and day number). Everything else starts fresh.
- `sleep('1d')` starts counting when the run gets there, so the send time drifts by however late each resume is. To send at a fixed time, compute the delay from `Date.now()` and pass milliseconds: `sleep(msUntil7am)`.
