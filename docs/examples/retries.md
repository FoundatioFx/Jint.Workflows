---
description: A payment step that fails while the gateway is down, is retried minutes later across restarts, and charges exactly once.
---

# Durable retries

A payment step fails while the gateway is down, is retried minutes later (even if the process restarts in between), and the customer is charged once.

[Open in the playground](/playground/#example=retries){target="_self"} · [Open in the designer](/playground/designer/#example=retries){target="_self"}

## The script

<<< @/../playground/examples/retries.js

There's no retry loop in the script. The step decides whether a failure is worth retrying, and the run suspends until it's time.

```mermaid
sequenceDiagram
    participant App as Scheduler
    participant Engine as WorkflowEngine
    participant Pay as Payment API
    App->>Engine: start
    Engine->>Pay: charge (key = StepId), attempt 1
    Pay-->>Engine: 503
    Engine-->>App: Suspended, IsRetry, ResumeAt +5 min
    App->>Engine: resume 5 minutes later
    Engine->>Pay: charge (same key), attempt 2
    Pay-->>Engine: 503
    Engine-->>App: Suspended, ResumeAt +10 min
    App->>Engine: resume 10 minutes later
    Engine->>Pay: charge (same key), attempt 3
    Pay-->>Engine: ch_123
    Engine->>Engine: sendEmail (receipt), once
    Engine-->>App: Completed
```

## Host side

This builds on the engine, run table and scheduler from the [examples overview](/examples/#the-host-side).

```csharp
using Foundatio.Resilience;

var workflow = WorkflowSetup.CreateEngine(logger);

// Connection blips: retry a few times within the same activation.
var quickRetries = new ResiliencePolicyBuilder()
    .WithMaxAttempts(3)
    .WithExponentialDelay(TimeSpan.FromMilliseconds(200))
    .WithJitter()
    .WithShouldRetry((attempt, ex) => ex is HttpRequestException)
    .Build();

workflow.RegisterStepFunction("chargeCard", async (args, ct) =>
{
    var step = StepContext.Current!;
    try
    {
        var charge = await payments.ChargeAsync(
            customerId: (string)args[0]!,
            amountCents: Convert.ToInt64(args[1]),
            idempotencyKey: step.StepId,   // the same on every attempt
            ct);
        return new { chargeId = charge.Id, attempt = step.Attempt };
    }
    catch (PaymentGatewayUnavailableException) when (step.Attempt < 6)
    {
        // Maintenance window: suspend the run and try again later.
        throw new RetryableStepException("Payment gateway unavailable", TimeSpan.FromMinutes(step.Attempt * 5));
    }
    catch (CardDeclinedException ex)
    {
        // The script can catch this and branch on e.code.
        throw new StepException(ex.Message, code: "CARD_DECLINED");
    }
}, quickRetries);

workflow.RegisterStepFunction("sendEmail", async (args, ct) =>
{
    var messageId = await email.SendAsync(
        to: (string)args[0]!, subject: (string)args[1]!, body: (string)args[2]!,
        idempotencyKey: StepContext.Current!.StepId, ct);
    return new { id = messageId };
});

var run = await StartAsync("retries", new { customerId = "cus_123", email = "ada@example.com", amountCents = 4900 }, ct);
// While the gateway is down: run.Status == Suspended, run.WakeAt is the next attempt.
```

The scheduler from the overview needs nothing extra: a retry is a timed suspension, so `WakeAt` comes from `result.NextResumeAt` and a plain resume re-runs the step. `result.Suspension.IsRetry` and `result.Suspension.Attempt` are there if you want to alert after a few failures.

## What to notice

- `RetryableStepException` escapes the resilience policy, so the two don't fight: the policy handles blips within seconds, the exception handles outages measured in minutes or hours.
- Between attempts the run is suspended and saved. A deploy or restart in between doesn't lose it.
- `StepContext.Current.StepId` is the same on every attempt of this call, so the payment API can drop a duplicate if an earlier attempt actually went through.
- `sendEmail` runs once, after the charge succeeds. A retry re-runs only the failed step.
- After five durable retries the step lets the exception through, and the script sees an ordinary step error it can catch. See [Step Functions](/guide/step-functions#durable-retries-that-survive-process-restarts).
