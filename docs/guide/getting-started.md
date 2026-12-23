# Getting Started

Jint.Workflows lets you write long-running orchestration logic as JavaScript async functions, suspend at any point, persist the state, and resume later — potentially days later, in a different process.

## Install

```bash
dotnet add package Jint.Workflows
```

Requires .NET 10.0+ and [Jint](https://www.nuget.org/packages/Jint) 4.18.2+.

## Hello, workflow

```csharp
using Jint.Workflows;

var workflow = new WorkflowEngine();
workflow.RegisterSuspendFunction("sleep", args => DurationParser.Parse(args[0]));

var script = """
    async function main() {
        await sleep('5s');
        return 'done';
    }
""";

var result = workflow.RunWorkflow(script, "main");   // `using Jint;` for result.Value.AsString() etc.
// result.Status == Suspended
// result.Suspension.FunctionName == "sleep"
// result.Suspension.ResumeAt ≈ 5 seconds from now
```

The workflow suspended at `await sleep('5s')`. It's waiting. Your orchestrator decides when to resume:

```csharp
// Persist the state somewhere
string json = result.State!.Serialize();

// ... 5 seconds later
var resumed = workflow.ResumeWorkflow(script, WorkflowState.Deserialize(json));
// resumed.Status == Completed
// resumed.Value.AsString() == "done"
```

## Step functions — journaled side effects

Register a C# function that gets called from JavaScript. The result is cached in the journal so it never re-runs on replay.

```csharp
workflow.RegisterStepFunction("fetchUser", args =>
    userService.GetById((string)args[0]!));
```

```javascript
async function main(userId) {
    const user = await fetchUser(userId);   // runs once, cached on replay
    await sleep('1d');
    return user.Name;                       // C# property names are kept as-is
}
```

On resume, `fetchUser` returns the cached result without hitting the database again — even though the script re-executes from the top.

Steps return promises. Async steps start as soon as they're called, so `Promise.all([fetchUser(a), fetchUser(b)])` runs both at once. The script receives the JSON form of the result on every run, the first one included: a `DateTime` arrives as an ISO string, and an object has only its serialized properties.

## Suspend functions — wait for something external

Register a name that, when awaited, pauses the workflow. The orchestrator chooses when to resume and what value to deliver.

```csharp
workflow.RegisterSuspendFunction("getApproval");
```

```javascript
async function main(orderId) {
    const approved = await getApproval('manager', orderId);
    return approved ? 'shipped' : 'cancelled';
}
```

When execution reaches `await getApproval(...)`, the workflow suspends. The caller resumes with a value:

```csharp
var result = workflow.RunWorkflow(script, "main", "ORD-001");
// result.Suspension.FunctionName == "getApproval"
// result.Suspension.Arguments == ["manager", "ORD-001"]

// ...approval arrives
var completed = workflow.ResumeWorkflow(script, result.State!, resumeValue: true);
// completed.Value.AsString() == "shipped"
```

## Results and errors

`Run`/`Resume` return a `WorkflowResult` with `Status` `Completed`, `Suspended`, `Faulted`, or `ContinuedAsNew`. Anything the script causes, such as an uncaught error, a syntax error, hitting an interpreter limit, or script drift, comes back as `Faulted` with `result.Exception` set. The methods throw only for misuse (invalid arguments, a state with nothing to resume) and for cancellation (`OperationCanceledException`).

## Console output

The script's `console` is whatever the host puts there; by default it has no methods. Give it one with `setup` or `SetValue`, e.g. `workflow.SetValue("console", new { log = new Action<object>(m => logger.LogInformation("{Message}", m)) })`. Its output is suppressed while the run replays code the previous run already ran, so nothing is logged twice.

## Async, cancellation, and options

Every method has an async form (`RunWorkflowAsync`, `ResumeWorkflowAsync`, `RaiseEventAsync`, ...). Use it on servers: a run waits for async steps without holding a thread. The sync forms block on the async ones.

Settings go in `WorkflowRunOptions`, before the arguments:

```csharp
var options = new WorkflowRunOptions { CancellationToken = ct };
var result = await workflow.RunWorkflowAsync(script, "main", options, "ORD-001");
var resumed = await workflow.ResumeWorkflowAsync(script, result.State!, true, options);
```

If you call `SetScript(script, entryPoint)` once, use `Run(...)` / `Resume(...)` (and `RunAsync` / `ResumeAsync`) without passing the script.

Configure a `WorkflowEngine` once (registrations, `EnableFetch`, limits) and then share it: concurrent runs on one instance are safe. Don't register functions while runs are in flight.

`WorkflowRunOptions.LiveArgs` passes CLR objects to the entry function without serializing them, for arguments whose methods the script calls. They aren't persisted, so pass them again on every resume. See [Passing .NET Objects](./live-objects). After `continueAsNew(...)` with arguments, the next run gets those instead; without any, it takes the live ones again.

## Trimmed and Native AOT apps

Workflow state and host values (arguments, resume values, event payloads) are converted to JSON with generated code, so trimmed apps work, including the [playground](/playground/){target="_self"}, which runs the library in the browser with reflection-based JSON turned off. Primitives, dictionaries, arrays, `ExpandoObject` and `System.Text.Json` DOM values (`JsonNode`, `JsonElement`) always work. Other types use reflection, which trimmed and Native AOT apps turn off; pass your own `JsonSerializerContext` for them:

```csharp
workflow.UseJsonSerializerOptions(new JsonSerializerOptions { TypeInfoResolver = AppJsonContext.Default });
```

Step results go through Jint's interop instead, so return primitives, dictionaries or lists from steps, or keep the members of the types you return (see Jint's notes on trimming).

## Next steps

- [How It Works](./how-it-works) — the replay model and why it's safe
- [Step Functions](./step-functions) — retries, policies, error handling
- [Suspending Execution](./suspending) — sleep, waitForEvent, and custom suspends
- [HTTP with fetch](./fetch) — opt-in browser-compatible fetch
- [Versioning](./versioning) — safe script edits between suspensions
- [Testing Script Changes](./testing) — replay saved states against a new script in CI
- [Security](./security) — running scripts you don't trust
- [AI Agents](./ai-agents) — agent patterns, and LLM calls as steps
- [Examples](/examples/) — complete scripts with host code, runnable in the [playground](/playground/){target="_self"}
