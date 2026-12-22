---
description: A week-long onboarding email sequence with timers between emails and a branch on whether the user has logged in.
---

# Onboarding drip emails

A week of onboarding emails with timers in between, and a branch on whether the user has logged in yet.

[Open in the playground](/playground/#example=drip){target="_self"} · [Open in the designer](/playground/designer/#example=drip){target="_self"}

## The script

<<< @/../playground/examples/drip.js

```mermaid
flowchart TD
    A["getUser"] --> B["sendEmail: Welcome aboard"]
    B --> C{{"sleep('3d')"}}
    C --> D{"hasLoggedInSince?"}
    D -- "yes" --> E["sendEmail: power-user tips"]
    D -- "no" --> F["sendEmail: Need a hand?"]
    E --> G{{"sleep('4d')"}}
    F --> G
    G --> H["sendEmail: trial ends tomorrow"] --> I(["drip complete"])
```

## Host side

This builds on the engine, run table and scheduler from the [examples overview](/examples/#the-host-side).

```csharp
var workflow = WorkflowSetup.CreateEngine(logger);

workflow.RegisterStepFunction("getUser", async (args, ct) =>
{
    var user = await users.FindAsync((string)args[0]!, ct);
    return new { id = user.Id, name = user.Name, email = user.Email };
});

workflow.RegisterStepFunction("hasLoggedInSince", async (args, ct) =>
{
    var since = DateTimeOffset.Parse((string)args[1]!, CultureInfo.InvariantCulture);
    return await activity.HasLoggedInSinceAsync((string)args[0]!, since, ct);
});

workflow.RegisterStepFunction("sendEmail", async (args, ct) =>
{
    var messageId = await email.SendAsync(
        to: (string)args[0]!, subject: (string)args[1]!, body: (string)args[2]!,
        idempotencyKey: StepContext.Current!.StepId, ct);
    return new { id = messageId };
});

// When someone signs up:
await StartAsync("drip", user.Id, ct);
// Suspended at sleep('3d'). The scheduler does the rest.
```

To stop a drip early (the user unsubscribed or bought a plan), stop resuming it: mark the row cancelled so the scheduler skips it.

## What to notice

- The whole week is two suspensions. Between them the run is a small JSON document, with no thread or timer held.
- `hasLoggedInSince` is a step, so its answer is journaled. When the run resumes after the second sleep, it replays and takes the same branch, even if the user has logged in since.
- `Date.now()` is workflow time: when the run resumes after `sleep('3d')`, it's the time of that resume, and it's the same value on every later replay.
- Each email is its own step with its own `StepId`. If the process dies before a state is saved, the activation runs again with the same ids, so an email provider that honors idempotency keys drops the duplicates.
