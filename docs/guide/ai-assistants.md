---
description: llms.txt, Markdown versions of every page, and an AGENTS.md / CLAUDE.md rules snippet for coding assistants that write Jint.Workflows scripts and host code.
---

# Using with AI Assistants

Coding assistants write better workflow code when they know the rules of replay. This site gives them the docs in a form they read well, and a rules snippet to keep in your repository.

## Docs for LLMs

- [`/llms.txt`](https://workflow.foundatio.dev/llms.txt): an index of every page, with a one-line description of each.
- [`/llms-full.txt`](https://workflow.foundatio.dev/llms-full.txt): the whole site as one Markdown file. Paste it into a chat or point an assistant at the URL.
- Every page is also available as Markdown: add `.md` to its URL, e.g. [`/guide/step-functions.md`](https://workflow.foundatio.dev/guide/step-functions.md).
- The **Copy page** button at the top of each page copies it as Markdown, or opens it in ChatGPT or Claude.

## Rules for your repository

Add this to `AGENTS.md`, `CLAUDE.md`, `.github/copilot-instructions.md`, or whichever file your assistant reads. It covers the mistakes that break replay, and the host code conventions.

````markdown
## Jint.Workflows

This project runs durable workflows written in JavaScript with Jint.Workflows.
Docs: https://workflow.foundatio.dev/llms-full.txt

### How it works
- A workflow is an async JavaScript function (the entry point). It can suspend at any `await`
  on a step or suspend function, and resume later in another process by replaying the
  script from the top. Results of completed steps come from the journal during replay.
- The script is not stored in the state. Every resume runs the current script against the
  saved journal, which must still match (same steps and suspends, same order, same names).

### Writing workflow scripts
- Every side effect and every read of outside data goes through a registered step function
  (or `fetch`, if the host enabled it). Never reach the outside world any other way.
- Await every step, directly or through `Promise.all` / `Promise.race`. Steps still running
  when the workflow finishes are cancelled.
- `Date.now()`, `new Date()` and `Math.random()` are already replay-safe: workflow time and a
  sequence seeded from the run id. Don't use any other source of time, randomness or identity.
  Time doesn't advance during synchronous code, so never busy-wait.
- Don't carry state in globals between activations. Each activation starts a fresh engine;
  derive everything from the arguments and step results.
- Code between awaits runs again on every replay. Keep it deterministic and free of side effects.
- Wait with `await sleep('3d')` (if registered) or `await waitForEvent('name', { timeout: '1d' })`.
  A timeout throws an error with `name === 'TimeoutError'`. Durations: milliseconds, or
  strings like '250ms', '10s', '30m', '1h30m', '2d', '1w'.
- Event names are a contract with the host code that raises them. Use stable names and don't
  rename one that in-flight runs may be waiting for. `waitForEvent(['a', 'b'])` returns
  `{ name, payload }`.
- A failed step throws an Error with `name === 'StepError'`, `step`, `message`, and `code`
  when the host threw a StepException.
- Step results arrive as JSON: dates are ISO strings and objects are plain data with the
  property names the host returned.
- Loops without a fixed end (polling, daily jobs, long agent conversations) end each cycle with
  `continueAsNew(...args)`, which starts a fresh run with an empty journal. Code after it
  doesn't run.
- When changing a script that has runs in flight: don't reorder, remove, rename or insert
  awaited calls before the point those runs have reached. Add new calls after it, or switch
  behavior at a `continueAsNew` boundary.

### Host code (C#)
- Configure one `WorkflowEngine` at startup (registrations, `EnableExternalEvents`,
  `EnableFetch`, limits) and share it. Don't register functions while runs are in flight.
- Use the async APIs: `RunWorkflowAsync(script, entry, options, args)`,
  `ResumeWorkflowAsync`, `RaiseEventAsync`, `TimeoutEventAsync`, `ReplayWorkflowAsync`.
- After every activation: if `Status` is `Suspended` or `ContinuedAsNew`, save
  `result.State.Serialize()`. Schedule a resume at `result.NextResumeAt` when it's set. A
  `ContinuedAsNew` state is started by resuming it. On `Faulted`, log `result.Exception`;
  the previous state is still valid.
- Never let two activations of the same run overlap. Lock or version the stored state.
- Start runs with `WorkflowRunOptions.RunId` set to an id you saved first, and pass
  `StepContext.Current.StepId` as the idempotency key for payments, emails and other side
  effects. It's stable across retries and re-execution.
- Quick retries: attach an `IResiliencePolicy` to the step. Retries minutes or hours later:
  throw `RetryableStepException(message, retryAfter)`. Errors the script should handle: throw
  `StepException(message, code)`.
- Step results reach the script as JSON with C# property names as-is. Return anonymous
  objects or DTOs with the names the script reads.
- Authorize event delivery yourself. `RaiseEventAsync` only checks that the run is waiting
  for that name.
- Before deploying a script change, replay saved states against it in a test:
  `workflow.ReplayWorkflow(newScript, state).EnsureCompatible()`.
- For scripts you don't trust: set Jint limits (`TimeoutInterval`, `MaxStatements`,
  `LimitRecursion`, `LimitMemory`), keep `WorkflowLimits` on, use `UseStepErrorMessages`,
  never enable CLR access, and enable `fetch` only with `AllowHosts(...)`,
  `FetchHandlers.CreatePublicNetworkOnly()` and no credentials on its `HttpClient`.
  Validate step arguments and scope steps to the tenant that owns the run.
````

## A starting prompt

```text
Read https://workflow.foundatio.dev/llms-full.txt. Then write a Jint.Workflows workflow that
<describe the process>. Give me the JavaScript script and the C# host code: step
registrations, starting a run, saving the state, resuming it when NextResumeAt passes, and
an endpoint that delivers its events. Use StepContext.Current.StepId as the idempotency key
for side effects, and add a ReplayWorkflow test for saved states.
```

You can also try a script in the [playground](/playground/){target="_self"} before wiring it into your app. Its steps are simulated, so nothing real is called.
