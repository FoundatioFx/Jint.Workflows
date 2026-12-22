---
description: A step, a timer and an event. The smallest workflow that suspends, saves its state and replays.
---

# Hello, durable world

A step, a one-hour timer and an event: the smallest workflow that suspends, saves its state and replays.

[Open in the playground](/playground/#example=hello){target="_self"} · [Open in the designer](/playground/designer/#example=hello){target="_self"}

## The script

<<< @/../playground/examples/hello.js

```mermaid
flowchart TD
    A["getUser runs,<br/>result journaled"] --> B{{"sleep('1h')<br/>suspended"}}
    B -- "an hour later" --> C["replay: getUser<br/>from the journal"]
    C --> D{{"waitForEvent<br/>suspended"}}
    D -- "favorite-color event" --> E(["Completed"])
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

// Runs getUser, logs the greeting, and suspends at sleep('1h').
var run = await StartAsync("hello", "user_42", ct);
// run.Status == Suspended, run.WakeAt is an hour from now

// An hour later the scheduler resumes it. The script replays from the top:
// getUser's result comes from the journal, and the run suspends again at
// waitForEvent('favorite-color'). run.WaitingFor == ["favorite-color"]

// Deliver the event through your endpoint:
//   POST /runs/{id}/events/favorite-color   body: "teal"
// The run completes with "Ada Lovelace likes teal".
```

## What to notice

- `getUser` runs once. On the second and third activations its result comes from the journal. The playground's log shows each time a step really runs.
- `Hello, Ada Lovelace!` is logged once. Console output is suppressed while the script replays code a previous activation already ran.
- Between activations nothing is in memory. The state is a few hundred bytes of JSON, and any process with the same script and registrations can resume it.
- `sleep` is a suspend function you register (`DurationParser.Parse` turns `'1h'` into a resume time). `waitForEvent` comes from `EnableExternalEvents()`.
