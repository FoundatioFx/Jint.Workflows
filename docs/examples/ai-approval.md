---
description: An LLM drafts a support reply, a person approves it, then it's sent. Escalates if nobody reviews it in 3 days.
---

# AI reply with human approval

An LLM drafts a support reply, a person approves or edits it, and only then is it sent. If nobody reviews it in three days, it escalates.

[Open in the playground](/playground/#example=ai-approval){target="_self"} · [Open in the designer](/playground/designer/#example=ai-approval){target="_self"}

## The script

<<< @/../playground/examples/ai-approval.js

```mermaid
flowchart TD
    A["classify"] --> B["askLLM drafts a reply"]
    B --> C["notifySlack asks for a review"]
    C --> D{{"waitForEvent('review', 3d)<br/>suspended"}}
    D -- "approved" --> E["sendEmail"] --> F(["sent"])
    D -- "rejected" --> G(["rejected"])
    D -- "3 days, no review" --> H["notifySlack #support-leads"] --> I(["escalated"])
```

## Host side

This builds on the engine, run table and scheduler from the [examples overview](/examples/#the-host-side). `ai`, `slack` and `email` are your own services; [AI Agents](/guide/ai-agents#wrapping-an-llm-call-as-a-step) shows an LLM step built on `IChatClient`.

```csharp
using Foundatio.Resilience;

var workflow = WorkflowSetup.CreateEngine(logger);

// Retry timeouts and 5xx from the model provider a few times, in-process.
var llmPolicy = new ResiliencePolicyBuilder()
    .WithMaxAttempts(3)
    .WithExponentialDelay(TimeSpan.FromSeconds(2))
    .WithJitter()
    .WithShouldRetry((attempt, ex) => ex is HttpRequestException or TaskCanceledException)
    .Build();

workflow.RegisterStepFunction("classify", async (args, ct) =>
{
    var labels = ((object[])args[1]!).Cast<string>().ToArray();
    return await ai.ClassifyAsync((string)args[0]!, labels, ct);
}, llmPolicy);

workflow.RegisterStepFunction("askLLM", async (args, ct) =>
    await ai.CompleteAsync((string)args[0]!, ct), llmPolicy);

workflow.RegisterStepFunction("notifySlack", async (args, ct) =>
{
    await slack.PostMessageAsync(channel: (string)args[0]!, text: (string)args[1]!, ct);
    return new { ok = true };
});

workflow.RegisterStepFunction("sendEmail", async (args, ct) =>
{
    // Same key on every execution of this call, so a re-run can't send twice.
    var messageId = await email.SendAsync(
        to: (string)args[0]!, subject: (string)args[1]!, body: (string)args[2]!,
        idempotencyKey: StepContext.Current!.StepId, ct);
    return new { id = messageId };
});

// A new ticket arrives.
var run = await StartAsync("ai-approval", new { customer = ticket.Email, message = ticket.Body }, ct);
// run.WaitingFor == ["review"], run.WakeAt is 3 days from now (the review timeout)
```

The reviewer's Approve, Edit and Reject buttons post to your app, which delivers the `review` event:

```csharp
app.MapPost("/support/reviews/{runId}", async (string runId, ReviewForm form, CancellationToken ct) =>
{
    var run = await store.GetAsync(runId, ct);
    if (run is null || !run.WaitingFor.Contains("review")) return Results.NotFound();

    var state = WorkflowState.Deserialize(run.StateJson!);
    var result = await workflow.RaiseEventAsync(scripts["ai-approval"], state, "review",
        new { approved = form.Approved, edits = form.EditedReply, note = form.Note },
        new WorkflowRunOptions { CancellationToken = ct });
    run.Apply(result, time.GetUtcNow());
    await store.SaveAsync(run, ct);
    return Results.Ok();
}).RequireAuthorization("support-agents");

public sealed record ReviewForm(bool Approved, string? EditedReply, string? Note);
```

If nobody reviews it, the scheduler resumes the run when `WakeAt` passes, `waitForEvent` throws a `TimeoutError`, and the script escalates.

## What to notice

- The draft is journaled. When the review arrives two days later, `classify` and `askLLM` replay from the journal: no second LLM bill, and the reply that gets sent is the one the reviewer saw.
- The timeout is ordinary `try`/`catch`. The script checks `err.name === 'TimeoutError'` and rethrows anything else.
- While it waits, the run is a small JSON document holding the category and the draft. Nothing is running.
- The event payload carries the reviewer's edits, so `review.edits ?? draft` sends the edited text when there is one.
- `sendEmail` passes `StepContext.Current.StepId` as an idempotency key. It's the same on every execution of that call, and different for every other call.
