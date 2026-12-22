---
description: Build AI agents as durable workflows. Chaining, routing, parallel calls, evaluate-and-revise loops and human approval as plain async JavaScript, with LLM calls as journaled steps.
---

# AI Agents

An agent is a sequence of LLM calls and tool calls with decisions in between. In Jint.Workflows that's an async function: each LLM call and tool is a step, and the decisions are ordinary JavaScript. A run can wait days for a person, and when it resumes, in any process, it picks up where it left off without calling the model again.

## Why durability matters for LLM workflows

- **Calls are slow and fail.** A model call can take a minute and hit rate limits or timeouts. A [resilience policy](./step-functions#in-process-retries-with-foundatio-resilience) retries it within seconds; [`RetryableStepException`](./step-functions#durable-retries-that-survive-process-restarts) retries it minutes or hours later, across restarts.
- **Results cost money and aren't repeatable.** Every completed step's result is journaled. When a run resumes, replay returns the recorded result instead of calling the model again. That saves the second bill, and it keeps the run correct: asking again would give a different answer, and the script could take a different path.
- **People take days.** `waitForEvent('approve', { timeout: '3d' })` suspends the run. Nothing runs or holds memory while it waits; the state is JSON in your database.
- **Some agents never finish.** Watchers and long conversations end each cycle with [`continueAsNew`](./continue-as-new) so the journal stays small.

### When state is saved

Your app gets a state to save each time the run suspends (a timer, an event wait, a durable retry) or continues as new. Everything journaled before that point is safe. If the process dies in the middle of an activation, the next attempt starts from the last saved state and runs the steps after it again. Two ways to keep that cheap:

- Pass `StepContext.Current.StepId` as an idempotency key to anything with side effects. It's the same when a call runs again.
- After an expensive stretch of work, `await sleep(0)` to checkpoint: the run suspends with `ResumeAt` set to now, your app saves the state, and the scheduler resumes it right away.

## The patterns are plain code

Anthropic's [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) describes a handful of patterns. Each one is a few lines of async JavaScript. The snippets call steps named `askLLM` and `classify`; you register those in C# (see [below](#wrapping-an-llm-call-as-a-step)). The [AI agent patterns example](/examples/agent) combines several of them, and you can run it in the [playground](/playground/#example=agent){target="_self"}.

### Prompt chaining

Each call works on the previous one's output. Check results between calls with ordinary code.

```javascript
async function main(topic) {
    const outline = await askLLM(`Outline a short post about ${topic}.`);
    if (outline.split('\n').length < 3) throw new Error('Outline too short');
    const draft = await askLLM(`Write the post from this outline:\n${outline}`);
    return await askLLM(`Tighten this post. Keep it under 300 words:\n${draft}`);
}
```

### Routing

Classify the input, then hand it to the code that handles that kind.

```javascript
async function main(ticket) {
    const kind = await classify(ticket.message, ['billing', 'shipping', 'technical']);
    switch (kind) {
        case 'billing': return await handleBilling(ticket);
        case 'shipping': return await handleShipping(ticket);
        default: return await handleTechnical(ticket);
    }
}
```

Helper functions like `handleBilling` are plain async functions in the same script. Steps they call are journaled the same way.

### Parallel calls

Async steps start as soon as they're called, so `Promise.all` runs them at the same time. Use it to split independent work, or to ask several times and vote.

```javascript
const [summary, sentiment, companies] = await Promise.all([
    askLLM(`Summarize: ${text}`),
    classify(text, ['positive', 'neutral', 'negative']),
    askLLM(`List the companies mentioned in: ${text}`),
]);

const votes = await Promise.all([1, 2, 3].map(() => classify(text, ['spam', 'not spam'])));
const isSpam = votes.filter(v => v === 'spam').length >= 2;
```

### Orchestrator and workers

One call plans the work, and the script fans it out. The number of workers comes from a journaled result, so a replay schedules the same calls.

```javascript
async function main(goal) {
    const plan = await askLLM(`Split this into at most 5 subtasks. Reply with a JSON array of strings only: ${goal}`);
    const tasks = JSON.parse(plan);
    const results = await Promise.all(tasks.map(task => askLLM(`Do this subtask: ${task}`)));
    return await askLLM(`Combine these results into one answer:\n${results.join('\n---\n')}`);
}
```

### Evaluate and revise

One call drafts, another scores, and the loop continues until the score is good enough or the budget runs out.

```javascript
let draft = await askLLM(`Draft a reply to: ${message}`);
for (let round = 1; round <= 3; round++) {
    const review = await scoreDraft(draft);          // { score, feedback }
    if (review.score >= 8) break;
    draft = await askLLM(`Revise this draft: "${draft}" Feedback: ${review.feedback}`);
}
```

The number of rounds depends on model output, which is fine: the scores are journaled, so a replay takes the same path.

### Human in the loop

Wait for a person, with a deadline. The [AI reply with human approval](/examples/ai-approval) example is a complete version.

```javascript
await notifySlack('#support', `Please review: ${draft}`);
try {
    const review = await waitForEvent('review', { timeout: '3d' });
    if (review.approved) await sendEmail(customer, 'Re: your question', review.edits ?? draft);
} catch (err) {
    if (err.name !== 'TimeoutError') throw err;
    await notifySlack('#support-leads', 'Nobody reviewed the reply in 3 days.');
}
```

Your app delivers the decision with `RaiseEventAsync(script, state, "review", payload)` from whatever endpoint the reviewer's button calls. See [Suspending Execution](./suspending#named-external-events).

### An agent loop with tools

When the model chooses the tools, make each model call and each tool call its own step, and keep the loop in the script. Then every model reply and tool result is its own journal entry, a tool that needs approval can wait for it, and a resume replays the finished turns instead of repeating them.

```javascript
async function main(goal) {
    const messages = [{ role: 'user', content: goal }];
    for (let turn = 1; turn <= 10; turn++) {
        const reply = await chat(messages);                  // step: one model call
        messages.push(reply.message);
        if (reply.toolCalls.length === 0) return reply.text;

        for (const call of reply.toolCalls) {
            const result = await runTool(call.name, call.arguments);   // step: one tool call
            messages.push({ role: 'tool', toolCallId: call.id, content: JSON.stringify(result) });
        }
    }
    throw new Error('Gave up after 10 turns');
}
```

`chat` and `runTool` are steps you write: `chat` calls your model with the tool definitions and returns the reply as plain data, and `runTool` checks the tool name against a list and runs it. If your SDK runs tools automatically inside one call, those tool calls happen inside a single step and aren't journaled one by one.

The journal stores each reply and tool result, and the `messages` array is rebuilt from them on every replay. For conversations that run for hundreds of turns, summarize and `continueAsNew(goal, summary)` now and then.

## Wrapping an LLM call as a step

A step is an async C# function, so any SDK works. This one uses `IChatClient` from [Microsoft.Extensions.AI](https://learn.microsoft.com/dotnet/ai/microsoft-extensions-ai), which most providers implement:

```csharp
using Foundatio.Resilience;
using Microsoft.Extensions.AI;

var llmPolicy = new ResiliencePolicyBuilder()
    .WithMaxAttempts(3)
    .WithExponentialDelay(TimeSpan.FromSeconds(2))
    .WithJitter()
    .WithShouldRetry((attempt, ex) => ex is HttpRequestException or TaskCanceledException)
    .Build();

// askLLM(prompt) or askLLM(prompt, systemPrompt)
workflow.RegisterStepFunction("askLLM", async (args, ct) =>
{
    var messages = new List<ChatMessage>();
    if (args.Length > 1 && args[1] is string system)
        messages.Add(new ChatMessage(ChatRole.System, system));
    messages.Add(new ChatMessage(ChatRole.User, (string)args[0]!));

    var response = await chatClient.GetResponseAsync(messages, cancellationToken: ct);
    return response.Text;
}, llmPolicy);
```

- The `CancellationToken` is the run's, so a cancelled run stops waiting on the model.
- The returned text is journaled. Choose the model, temperature and tools inside the step; the script only sees what you return.
- Return plain data. Step results reach the script as JSON with their C# property names, so return `new { text = ..., score = ... }` with the names the script reads.
- Results count toward [`WorkflowLimits`](./security#state-size) (4 MiB per result and 16 MiB per state by default).
- A step is your code, so keep the API key in it. Scripts never see it.

To retry a rate limit later instead of right away, throw `RetryableStepException`. With a plain `HttpClient`:

```csharp
workflow.RegisterStepFunction("askLLM", async (args, ct) =>
{
    // Your provider's request and response shapes go here.
    using var response = await llmHttp.PostAsJsonAsync("v1/complete", new { prompt = (string)args[0]! }, ct);
    if (response.StatusCode == HttpStatusCode.TooManyRequests)
    {
        var wait = response.Headers.RetryAfter?.Delta ?? TimeSpan.FromMinutes(1);
        throw new RetryableStepException("Model rate limited", wait);
    }
    response.EnsureSuccessStatusCode();
    var body = await response.Content.ReadFromJsonAsync<Completion>(ct);
    return body!.Text;
});
```

The run suspends with `ResumeAt` set to the retry time, and your scheduler resumes it then. Other SDKs throw their own exception types for rate limits; catch those the same way.

## Calling a model with fetch

If you write the scripts yourself and would rather call the provider's HTTP API from JavaScript, [`fetch`](./fetch) works too. Each `fetch` is journaled like a step, so replays don't call the API again.

```csharp
var llmHttp = new HttpClient(FetchHandlers.Create()) { Timeout = TimeSpan.FromMinutes(2) };
llmHttp.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);

workflow.EnableFetch(b => b
    .UseHttpClient(llmHttp)
    .AllowHosts("api.your-model-provider.example"));   // only the host that gets the key
```

The client's default headers go with every request, so any script can spend that key. For scripts written by tenants, use a step instead. Responses over 1 MiB fail unless you raise `UseMaxResponseSize`.

## Next steps

- [AI reply with human approval](/examples/ai-approval) and [AI agent patterns](/examples/agent): complete scripts with host code
- [Step Functions](./step-functions): retries, errors and idempotency keys
- [Versioning](./versioning): changing prompts and flow while runs are in flight
- [Using with AI Assistants](./ai-assistants): rules for coding assistants that write workflows
