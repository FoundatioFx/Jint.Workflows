# How It Works

Jint.Workflows uses **deterministic replay** — the same model Azure Durable Functions, Vercel's Workflow SDK, Temporal, and Restate use. This page explains the model so you can reason about what's safe and what's not.

## One run, start to finish

```mermaid
sequenceDiagram
    participant App as Your app
    participant Engine as WorkflowEngine
    participant Script as Script
    participant Store as Your database
    App->>Engine: RunWorkflowAsync(script, "main", args)
    Engine->>Script: call main(args)
    Script->>Engine: await fetchOrder(id)
    Engine->>Engine: run the step, journal its result
    Script->>Engine: await sleep('3d')
    Engine-->>App: Suspended: State, NextResumeAt
    App->>Store: save State.Serialize()
    Note over App,Store: Three days pass. Nothing is running.
    App->>Store: load the JSON
    App->>Engine: ResumeWorkflowAsync(script, state)
    Engine->>Script: call main(args) again, from the top
    Script->>Engine: await fetchOrder(id)
    Engine-->>Script: result from the journal (the step doesn't run)
    Script->>Engine: await sleep('3d')
    Engine-->>Script: resolved by this resume
    Script->>Engine: await getApproval('manager', id)
    Engine-->>App: Suspended again: save the new state
```

Between activations, the only thing that exists is the JSON you saved. Any process with the same script and registrations can pick it up.

## The journal

Every call to a registered step or suspend function takes the next **slot** in the journal, in call order. Steps and suspends return promises. When a step finishes or a suspension is resumed, its result is delivered to the script, and the script runs until it's idle before the next result is delivered. The journal records each slot's result, the order results were delivered (`seq`), and the workflow time at that moment (`atMs`).

```
Journal: [
  { type: "step",       name: "fetchOrder",  result: {"id":"ORD-001",...}, seq: 0, atMs: ... },
  { type: "suspend",    name: "sleep",                                     seq: 1, atMs: ... },  // resumed
  { type: "step_error", name: "sendEmail",   error: "SMTP unavailable",    seq: 2, atMs: ... },
  { type: "suspend",    name: "getApproval" }                                                     // pending
]
```

A pending suspension (or a step waiting for a durable retry) keeps its slot as a placeholder, so work the script schedules while it's waiting gets later slots. Resuming fills the placeholder.

When resumed, the script re-executes from the top. Each call is matched against its slot, and recorded results are delivered again in their recorded order, so the script takes the same path and schedules the same calls, even when concurrent steps finished in a different order than they started. Once the recorded results run out, new calls actually execute.

## What gets stored

```csharp
class WorkflowState
{
    int    Version;
    string EntryPoint;       // the async function to invoke
    string ArgumentsJson;    // initial arguments
    List<JournalEntry> Journal;
    string RunId;            // stable across resumes
    long   StartedAtMs;      // workflow time before the first result
    Dictionary<string,string> Metadata;
    string? ParentRunId;     // set by continueAsNew
}
```

Notably **the script is not stored**. You pass it on every resume. This means you can deploy bug fixes and new code between suspensions — as long as the journaled prefix still matches.

## Why this works

Three properties make replay safe:

1. **Steps are pure from the journal's perspective.** Even if the underlying .NET code has side effects, only the first execution runs them. Replays return cached results.
2. **Time and randomness are deterministic.** `Date.now()` and `new Date()` return workflow time: the start time, then the time the result the script is reacting to was delivered (e.g. when a sleep was resumed or a step finished). Replay sees exactly the same values, so elapsed-time math across suspensions is stable. Time doesn't advance while synchronous code runs, so don't busy-wait on it. `Math.random()` is a sequence seeded from the run ID, so it gives the same values on every replay, in any process.
3. **Console output is suppressed during replay.** If you wire `console.log` to a .NET logger, it won't double-log on each resume.

## Cancellation, cost, and restrictions

Replay has a cost: the script re-executes from the start every time. For most orchestrations this is negligible (milliseconds) because the expensive work — HTTP calls, database writes — is cached in the journal. But for workflows with thousands of steps, the journal grows, and replay time grows linearly.

That's what [`continueAsNew`](./continue-as-new) is for: restart the workflow with a fresh, empty journal when you've hit a natural checkpoint.

Script code between `await`s should be:

- **Deterministic.** Avoid time, randomness, or I/O that isn't a step function. Use `Math.random()` and `Date` safely (they're already overridden during replay).
- **Idempotent on re-execution.** Pure computation on journaled inputs is fine. Side effects must go through step or suspend functions.

See [Versioning](./versioning) for what script edits are safe between suspensions.
