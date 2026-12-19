---
description: Common agent patterns as plain async code. Routing, parallel steps, an evaluate-and-revise loop, and a person approving the refund.
---

# AI agent patterns

A support agent built from the common agent patterns: routing, parallel steps, an evaluate-and-revise loop, and a person approving anything that costs money.

[Open in the playground](/playground/#example=agent){target="_self"} · [Open in the designer](/playground/designer/#example=agent){target="_self"}

## The script

<<< @/../playground/examples/agent.js

```mermaid
flowchart TD
    A["classify<br/>(routing)"] --> P
    subgraph P ["Promise.all (parallel)"]
        P1["lookupOrder"]
        P2["askLLM: plan"]
    end
    P --> C["askLLM: draft"]
    C --> D["scoreDraft"]
    D -- "score < 8 (up to 3 rounds)" --> E["askLLM: revise"] --> D
    D -- "good enough" --> F{"order delayed?"}
    F -- "yes" --> G{{"waitForEvent('approve-refund', 1d)"}}
    G -- "approved" --> H["refundOrder"] --> I
    G -- "declined or timed out" --> I
    F -- "no" --> I["sendEmail"]
```

[AI Agents](/guide/ai-agents) walks through each pattern on its own.

## Host side

This builds on the engine, run table and scheduler from the [examples overview](/examples/#the-host-side). `ai` wraps your model client (see [wrapping an LLM call as a step](/guide/ai-agents#wrapping-an-llm-call-as-a-step)).

```csharp
var workflow = WorkflowSetup.CreateEngine(logger);
// llmPolicy is the resilience policy from the AI approval example.

workflow.RegisterStepFunction("classify", async (args, ct) =>
{
    var labels = ((object[])args[1]!).Cast<string>().ToArray();
    return await ai.ClassifyAsync((string)args[0]!, labels, ct);
}, llmPolicy);

workflow.RegisterStepFunction("askLLM", async (args, ct) =>
    await ai.CompleteAsync((string)args[0]!, ct), llmPolicy);

// An LLM as judge. Return the property names the script reads.
workflow.RegisterStepFunction("scoreDraft", async (args, ct) =>
{
    var review = await ai.ReviewDraftAsync((string)args[0]!, ct);
    return new { score = review.Score, feedback = review.Feedback };
}, llmPolicy);

workflow.RegisterStepFunction("lookupOrder", async (args, ct) =>
{
    var order = await orders.GetAsync((string)args[0]!, ct);
    return new { id = order.Id, status = order.Status, carrier = order.Carrier, etaDays = order.EtaDays };
});

workflow.RegisterStepFunction("refundOrder", async (args, ct) =>
{
    var refund = await payments.RefundShippingAsync(
        orderId: (string)args[0]!, amountCents: Convert.ToInt64(args[1]),
        idempotencyKey: StepContext.Current!.StepId, ct);
    return new { refundId = refund.Id };
});

workflow.RegisterStepFunction("sendEmail", async (args, ct) =>
{
    var messageId = await email.SendAsync(
        to: (string)args[0]!, subject: (string)args[1]!, body: (string)args[2]!,
        idempotencyKey: StepContext.Current!.StepId, ct);
    return new { id = messageId };
});

var run = await StartAsync("agent", new { orderId = "ORD-1001", customer = "ada@example.com", message = text }, ct);
// The order is delayed: run.WaitingFor == ["approve-refund"], run.WakeAt is a day from now.
```

A support lead approves the refund from your admin UI, which posts `true` to the [event endpoint](/examples/#delivering-events): `POST /runs/{id}/events/approve-refund`.

## What to notice

- Every pattern is ordinary JavaScript: `await` for a chain, `Promise.all` for parallel calls, `for` and `break` for the revise loop, `if` for routing.
- `lookupOrder` and the planning call run at the same time, because async steps start as soon as they're called.
- The loop's path depends on LLM output, and that's fine: the scores are journaled, so a replay takes the same number of rounds and doesn't call the model again.
- The approval wait can last a day without holding anything. If it times out, `.catch(() => false)` turns the `TimeoutError` into "no refund".
- `refundOrder` uses `StepId` as its idempotency key, so the refund can't be issued twice.
