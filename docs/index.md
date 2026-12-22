---
layout: home
title: Jint Workflows
titleTemplate: Durable workflows and AI agents for .NET

hero:
  name: Jint Workflows
  text: Durable workflows and AI agents for .NET
  tagline: Write the process as plain async JavaScript. Wait days for a person to approve, retry a flaky API, call an LLM once and never pay for it twice. It's a library, not a platform. Your app keeps the state as JSON and resumes it when it's time.
  image:
    src: https://raw.githubusercontent.com/FoundatioFx/Foundatio/main/media/foundatio-icon.png
    alt: Jint Workflows
  actions:
    - theme: brand
      text: Get Started
      link: /guide/getting-started
    - theme: alt
      text: Try the playground
      link: /playground/
      target: _self
    - theme: alt
      text: Open the designer
      link: /playground/designer/
      target: _self
    - theme: alt
      text: View on GitHub
      link: https://github.com/FoundatioFx/Jint.Workflows

features:
  - icon: ⏳
    title: Wait for people and timers
    details: "<code>await sleep('3d')</code> or <code>await waitForEvent('review', { timeout: '3d' })</code>. Nothing runs while a workflow waits. It's a JSON document in your database until you resume it."
    link: /guide/suspending
  - icon: 🛡️
    title: Steps run once
    details: "Wrap LLM calls, payments and emails as step functions. Results are journaled, so a resume never repeats a finished step. Retry quick failures in-process, or throw RetryableStepException to retry hours later, across restarts."
    link: /guide/step-functions
  - icon: 🤖
    title: Agent patterns are plain code
    details: "Routing, parallel calls with <code>Promise.all</code>, evaluate-and-revise loops and human approval are ordinary <code>if</code>, <code>for</code> and <code>await</code>. No graph DSL to learn."
    link: /guide/ai-agents
  - icon: 🔁
    title: Safe script changes
    details: "Replay is deterministic: <code>Date.now()</code>, <code>new Date()</code> and <code>Math.random()</code> return the same values every time. An edit that doesn't fit an in-flight run fails fast, and <code>ReplayWorkflow</code> checks saved states in CI."
    link: /guide/versioning
  - icon: 🧩
    title: A visual designer, if you want one
    details: "Build workflows and scripts as a diagram that writes plain JavaScript or TypeScript, and watch a run move through it live: the path it took, the step it's on, what it's waiting for."
    link: /guide/visual-designer
  - icon: 📦
    title: Embedded, not a platform
    details: A NuGet package on top of Jint. No server, queue or worker fleet. You choose where state lives, how timers fire and how events arrive.
    link: /guide/how-it-works
  - icon: 🚧
    title: Built for tenant scripts
    details: "Interpreter and state size limits, safe error messages, and an opt-in <code>fetch</code> with a host allow-list and a public-network-only handler."
    link: /guide/security
---

## Quick example

A support reply drafted by an LLM, approved by a person, then sent. If nobody reviews it in three days, it escalates.

::: code-group

<<< @/../playground/examples/ai-approval.js [workflow.js]

```csharp [Host.cs]
var workflow = new WorkflowEngine().EnableExternalEvents();
workflow.RegisterStepFunction("classify", async (args, ct) => await ai.ClassifyAsync((string)args[0]!, (object[])args[1]!, ct));
workflow.RegisterStepFunction("askLLM", async (args, ct) => await ai.CompleteAsync((string)args[0]!, ct));
workflow.RegisterStepFunction("notifySlack", async (args, ct) => await slack.PostAsync((string)args[0]!, (string)args[1]!, ct));
workflow.RegisterStepFunction("sendEmail", async (args, ct) => await email.SendAsync((string)args[0]!, (string)args[1]!, (string)args[2]!, ct));

// Runs until the script waits for the review, then hands you the state. Property names reach the script as you write them here.
var result = await workflow.RunWorkflowAsync(script, "main", new { customer = ticket.Email, message = ticket.Body });
await db.SaveAsync(ticket.Id, result.State!.Serialize(), result.NextResumeAt);

// Days later, in any process, when the reviewer clicks Approve:
var state = WorkflowState.Deserialize(await db.LoadAsync(ticket.Id));
var done = await workflow.RaiseEventAsync(script, state, "review", new { approved = true });
// done.Status == WorkflowStatus.Completed. classify and askLLM did not run again.

// If nobody reviews it, your scheduler resumes the run at NextResumeAt
// and waitForEvent throws a TimeoutError in the script.
```

:::

[Run it in the playground](/playground/#example=ai-approval){target="_self"}, or see the [examples](/examples/) for the host code a real app needs.

## FAQ

### How long can a run wait?

As long as you keep its state. A suspended run holds no thread, timer or memory: it's a JSON string you saved. `sleep('30d')` is fine. Your app resumes the run at `result.NextResumeAt`, or when an event arrives.

### Where does the state live?

Wherever you put it. `result.State.Serialize()` returns JSON with the entry point, the arguments and a journal of results. Store it in a database row, a document or a blob. The script isn't stored; you pass it on every resume. By default a state can hold 10,000 journal entries and 16 MiB ([limits](/guide/security#state-size)).

### How do events get delivered?

Your code calls `RaiseEventAsync(script, state, "review", payload)` from wherever the event arrives: a webhook, a controller action, a queue consumer. `state.PendingEventNames` lists what the run is waiting for, and raising an event nothing is waiting for throws instead of resolving the wrong wait. See [Suspending Execution](/guide/suspending#named-external-events).

### Does resuming call the LLM again?

No. A completed step's result is in the journal, and replay returns it without calling your code. A step runs again only when the activation that ran it didn't produce a state you saved: the process stopped first, the run was cancelled, or it faulted. Pass `StepContext.Current.StepId` as an idempotency key to make that harmless ([step context](/guide/step-functions#step-context-and-idempotency-keys)).

### What if I change a script while runs are in flight?

Edits that keep the already-journaled sequence of calls are safe, like adding code after the point where runs are waiting. An edit that doesn't match a run's journal fails that run with a `JournalCompatibilityException` naming the slot, and its saved state is left as it was. Check changes before deploying by replaying saved states in CI. See [Versioning](/guide/versioning) and [Testing Script Changes](/guide/testing).

### Is it safe to run scripts written by tenants?

It's designed for that, with settings you turn on. Jint has no file, network or process access, so a script reaches only what you register. Set statement, memory and time limits, keep `WorkflowLimits` on, enable `fetch` only with an allow-list and the public-network-only handler, and treat every step as an API endpoint. See [Security](/guide/security).

### Does it need a server or a database?

No server. It runs in your process. You need somewhere to keep the state (any database, or files) and something that resumes runs when their timers come due (a background service, a scheduled job, or a queue with delayed messages). The library doesn't include a scheduler, queue or dashboard.
