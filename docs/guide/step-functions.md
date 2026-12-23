# Step Functions

Step functions are .NET code called from JavaScript with the result journaled. Use them for anything with side effects or external state: HTTP calls, database writes, email sends, file I/O.

## Basic registration

```csharp
workflow.RegisterStepFunction("fetchOrder", args =>
    orderService.GetOrder((string)args[0]!));
```

```javascript
const order = await fetchOrder('ORD-001');
```

On first run, the C# function executes; the return value is JSON-serialized and stored in the journal. On replay, the cached value is returned without calling the function again.

Every step returns a promise, so `.then()`, `Promise.all`, and `Promise.allSettled` work as usual.

## Async steps

```csharp
workflow.RegisterStepFunction("callApi", async (args, ct) =>
{
    var response = await httpClient.GetAsync((string)args[0]!, ct);
    return await response.Content.ReadAsStringAsync(ct);
});
```

The `CancellationToken` comes from `WorkflowRunOptions.CancellationToken`, so long-running steps cancel cooperatively when the caller cancels. A cancelled run throws `OperationCanceledException` and journals nothing for the cancelled work; resume the previous state again.

A step registered without the token can return a task too (`args => client.GetOrderAsync((string)args[0]!)`). It's awaited like any async step, but can't be cancelled.

## Concurrency

An async step starts when it's called and runs alongside the script and other steps. A synchronous step runs to completion when it's called, on the engine's thread.

```javascript
// Both requests are in flight at once.
const [orders, customers] = await Promise.all([fetchOrders(), fetchCustomers()]);
```

Results are handed to the script one at a time, and the journal records the order. On replay, results are delivered in that same order, so code like `slow().then(next)` schedules the same steps in the same slots even when steps finished in a different order than they started. If concurrent steps share state in .NET, make that code thread-safe.

When the workflow completes, faults, or calls `continueAsNew`, steps still running (such as the loser of a `Promise.race`) get their `CancellationToken` cancelled, and the run returns once they've stopped. A workflow only suspends after every running step has finished.

## Return types

Step results are serialized to JSON for the journal, and the script receives the parsed JSON on every run, the first one included. That way the script sees the same value before and after a resume:

- A `DateTime` arrives as an ISO 8601 string. Use `new Date(value)` to get a date.
- A POCO arrives as a plain object with its serialized property names (e.g. `Id`, not `id`). Methods aren't available.
- `null` stays `null`, and an enum arrives as its number.
- A `Guid`, `TimeSpan`, `DateOnly`, `TimeOnly` or `Uri` arrives as a string, as `System.Text.Json` writes it, and `JsonElement` and `JsonNode` as the JSON they hold.
- Any sequence arrives as an array: a list, a set, or a LINQ query, which runs once.

A result that can't be serialized (e.g. a cyclic object graph) fails the step with an error, so the side effect isn't silently re-run on replay.

## Errors

If a step throws, the error is journaled and the script sees an `Error` with `name` `"StepError"`, `step` set to the step name, and `message`:

```javascript
try {
    await callApi('/bad-endpoint');
} catch (e) {
    return `${e.step} failed: ${e.message}`;   // "callApi", the .NET exception's Message
}
```

On replay, the same error is re-thrown deterministically.

Throw `StepException` for failures the script should handle. Its message is meant for the script, and its code becomes `e.code`:

```csharp
workflow.RegisterStepFunction("charge", args =>
{
    var result = payments.Charge((string)args[0]!);
    if (result.Declined) throw new StepException("Card declined", code: "CARD_DECLINED");
    return result.Id;
});
```

```javascript
try {
    await charge(cardToken);
} catch (e) {
    if (e.code === 'CARD_DECLINED') return 'ask for another card';
    throw e;
}
```

Other exceptions' messages go to the script as they are, which can expose internals such as SQL or connection details. `UseStepErrorMessages` replaces them; it's also the place to log the real exception:

```csharp
workflow.UseStepErrorMessages((step, ex) =>
{
    logger.LogError(ex, "Workflow step {Step} failed", step);
    return $"{step} failed";
});
```

`StepException` messages, and the engine's own errors (`fetch` refusals, results too large to store), skip the callback. Engine errors have codes too: `FETCH_BLOCKED`, `RESULT_TOO_LARGE`, `RESULT_NOT_SERIALIZABLE`.

## Step context and idempotency keys

Inside a step implementation, `StepContext.Current` describes the call:

```csharp
workflow.RegisterStepFunction("charge", async (args, ct) =>
{
    var step = StepContext.Current!;
    return await payments.ChargeAsync((string)args[0]!, idempotencyKey: step.StepId, ct);
});
```

- `StepId` is the same every time this call executes (in-process policy retries, durable retries, and re-execution when a run crashed before its new state was saved) and different for every other call. Pass it as an idempotency key so a repeated call has no extra effect. For the first segment of a workflow, that requires a run id you choose and save before starting: `RunWorkflow(script, entry, new WorkflowRunOptions { RunId = record.Id }, args)`; otherwise a restart before the first save gets a new random run id.
- `Attempt` is 1, plus one for each durable retry of the call.
- `RunId`, `StepName`, `Slot`, and `Metadata` (the state's metadata, e.g. a tenant ID). Set metadata before the first step runs with `WorkflowRunOptions.Metadata` when starting.

## In-process retries with Foundatio.Resilience

Attach a Foundatio resilience policy to retry transient failures within a single execution. The retry loop runs in-process; only the final outcome (success or failure after all attempts) is journaled.

```csharp
using Foundatio.Resilience;

var policy = new ResiliencePolicyBuilder()
    .WithMaxAttempts(5)
    .WithExponentialDelay(TimeSpan.FromSeconds(1))
    .WithJitter()
    .WithShouldRetry((attempt, ex) => ex is HttpRequestException)
    .Build();

workflow.RegisterStepFunction("callApi", impl, policy);
```

Or resolve by name via a provider:

```csharp
var provider = new ResiliencePolicyProviderBuilder()
    .WithPolicy("http", b => b.WithMaxAttempts(5).WithExponentialDelay(TimeSpan.FromSeconds(1)));

workflow.UseResiliencePolicyProvider(provider);
workflow.RegisterStepFunction("callApi", impl, policyName: "http");
```

`RetryableStepException` always escapes the policy without in-process retries, whichever overload you use (see below). Your policy object isn't modified. If a step names a policy but no provider is configured, the run faults with `InvalidOperationException` rather than running the step without retries.

## Durable retries that survive process restarts

Policies only cover retries within one step invocation. For retries spanning minutes to days that should survive a process restart, throw `RetryableStepException`:

```csharp
workflow.RegisterStepFunction("callService", async (args, ct) =>
{
    using var response = await httpClient.GetAsync((string)args[0]!, ct);
    if (response.StatusCode == HttpStatusCode.ServiceUnavailable)
        throw new RetryableStepException("service unavailable", TimeSpan.FromMinutes(5));
    return await response.Content.ReadAsStringAsync(ct);
});
```

The step's slot is parked as a `retry` journal entry and the workflow suspends with `SuspensionInfo.IsRetry` set and `ResumeAt` set to `now + RetryAfter`. The orchestrator schedules a resume, and on resume the step re-executes from scratch. `SuspensionInfo.Attempt` counts the failed attempts so far, so the orchestrator can give up after a limit. The exception **bypasses** any attached resilience policy — it's a workflow-level signal.

If other work is pending too (e.g. `Promise.all([flaky(), waitForEvent('go')])`), resuming a different suspension leaves the retry parked.

To give up after some attempts and let the script handle it, check the attempt in the step and throw an ordinary error:

```csharp
workflow.RegisterStepFunction("callService", async (args, ct) =>
{
    var response = await httpClient.GetAsync((string)args[0]!, ct);
    if (response.StatusCode == HttpStatusCode.ServiceUnavailable)
    {
        if (StepContext.Current!.Attempt >= 5)
            throw new StepException("service unavailable after 5 attempts", code: "UNAVAILABLE");
        throw new RetryableStepException("service unavailable", TimeSpan.FromMinutes(5));
    }
    return await response.Content.ReadAsStringAsync(ct);
});
```

## Two retry horizons, two tools

| Need | Tool |
|---|---|
| Flaky network, retry within seconds | Attach an `IResiliencePolicy` |
| Downstream maintenance window, retry in 30 min | Throw `RetryableStepException` |
