# Suspending Execution

A workflow suspends when it `await`s a registered suspend function. The orchestrator decides when to resume and what value to deliver.

## Custom suspend functions

```csharp
workflow.RegisterSuspendFunction("getApproval");
```

```javascript
const approved = await getApproval('manager', orderId);
```

The workflow pauses. `result.Suspension.FunctionName` is `"getApproval"` and `result.Suspension.Arguments` is `["manager", orderId]` — enough context for the orchestrator to route.

Resume with a payload:

```csharp
var completed = workflow.ResumeWorkflow(script, state, resumeValue: true);
```

The `await` expression receives the payload.

## Computing `ResumeAt`

Pass an optional callback to pre-compute a resume time. Useful for sleep, polling, and retry-after semantics:

```csharp
workflow.RegisterSuspendFunction("sleep", args =>
    DurationParser.Parse(args[0]));
```

`DurationParser.Parse` accepts numeric milliseconds (`5000` or `"5000"`) or a string of one or more number-unit pairs: `ms`, `s`, `m`, `h`, `d`, `w` (`"250ms"`, `"10s"`, `"1h30m"`, `"1w"`). Negative or malformed durations throw, which the script sees as a `TypeError` from `sleep(...)` that it can catch. Pass the engine's `TimeProvider` as the second argument if you use one (e.g. in tests): `DurationParser.Parse(args[0], timeProvider)`.

```javascript
await sleep('1d');
await sleep(5000);
```

`SuspensionInfo.ResumeAt` tells the orchestrator exactly when to schedule a resume.

## Named external events

Enable `waitForEvent(name, opts?)`:

```csharp
var workflow = new WorkflowEngine().EnableExternalEvents();
```

```javascript
// Single event — returns payload directly
const payment = await waitForEvent('payment-received');

// With timeout — throws TimeoutError if the timeout elapses
try {
    const signal = await waitForEvent('cancel', { timeout: '24h' });
} catch (e) {
    if (e.name === 'TimeoutError') { /* ... */ }
}

// Multiple events — returns { name, payload } so the script can branch
const { name, payload } = await waitForEvent(['payment', 'cancel']);
```

The orchestrator resumes with a named event or a timeout:

```csharp
// Deliver an event
workflow.RaiseEvent(script, state, "payment-received", new { amount = 100 });

// Or expire the waiter
workflow.TimeoutEvent(script, state);
```

`SuspensionInfo.EventNames` exposes the names the workflow is awaiting, so your orchestrator can subscribe the right listeners. Raising an event the workflow isn't waiting for throws `InvalidOperationException`.

## Several pending suspensions

A script can wait on several things at once. Each pending suspension keeps its own slot in the journal and its own `ResumeAt`, and the workflow suspends once nothing else can make progress.

```javascript
// Notify while waiting: the step runs now, the wait stays pending.
const [approval] = await Promise.all([waitForEvent('approval'), notifyApprover()]);

// First of two events.
const r = await Promise.race([
    waitForEvent('payment').then(p => ({ kind: 'paid', p })),
    waitForEvent('cancel').then(() => ({ kind: 'cancelled' })),
]);

// Deadline: an event or a timer, whichever comes first.
const outcome = await Promise.race([
    waitForEvent('approve').then(() => 'approved'),
    sleep('2d').then(() => 'expired'),
]);
```

On the C# side:

- `result.Suspensions` lists every pending suspension in call order. `result.Suspension` is the first one.
- `result.NextResumeAt` is the earliest `ResumeAt` across all of them: schedule the next wake-up for that time.
- `RaiseEvent(state, name, payload)` delivers to the newest pending `waitForEvent` that accepts `name`. It throws `InvalidOperationException` when nothing is waiting for that name, so a stray event can't resolve the wrong wait. `state.PendingEventNames` lists the names that are being waited for.
- `Resume(state)` without a value resolves the timer due soonest (a sleep, a retry, a timed suspension, or a `waitForEvent` timeout, which the script sees as a `TimeoutError`), even if it's a little early. That way a scheduler that wakes at `NextResumeAt` and calls `Resume` always does the right thing. With no timers pending, it resolves the first plain suspension.
- `Resume(state, value)` with a value resolves the first suspension waiting for input (one with no `ResumeAt`), then any other plain suspension. Values never go to a retry or an event wait: those throw.
- `TimeoutEvent(state)` times out the `waitForEvent` whose timeout is due soonest, or the newest one if none has a timeout.
- `SuspensionInfo.IsEventWait` marks `waitForEvent` suspensions; their `FunctionName` is an internal name.
- To pick a specific suspension, pass its id:

```csharp
var approval = result.Suspensions.First(s => s.FunctionName == "getApproval");
workflow.ResumeWorkflow(script, result.State!, true, new WorkflowRunOptions { SuspensionId = approval.Id });
```

Resolving one suspension leaves the others pending with their original `ResumeAt`.

::: tip
A wait that loses a `Promise.race` stays pending: JavaScript has no way to cancel it. That's why events go to the newest matching wait, which in a loop is the one the script is still awaiting. Losers do accumulate in the state, so for long loops use [`continueAsNew`](./continue-as-new).
:::

## Error semantics

- **`Promise.all`** — rejects on first rejection (standard JS).
- **`Promise.race`** — settles with the first-completed promise.
- **Completion wins over suspension.** If `main()` returns while other waiters are still pending (e.g. `Promise.race`), the workflow completes. The pending waiters are abandoned.
