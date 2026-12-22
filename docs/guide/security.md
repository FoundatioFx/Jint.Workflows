# Security

Workflow scripts run in [Jint](https://github.com/sebastienros/jint), a JavaScript interpreter with no file system, network, or process access of its own. A script can only reach what you give it: registered steps, suspend functions, `fetch` if enabled, and values you inject with `SetValue` or `setup`. This page covers what to configure when scripts are written by tenants or users you don't trust.

## Limit the interpreter

Untrusted scripts can loop forever, recurse deeply, or allocate until the process runs out of memory. Set Jint's constraints:

```csharp
var workflow = new WorkflowEngine(configure: options => options
    .TimeoutInterval(TimeSpan.FromSeconds(5))   // script run time; waiting on async steps doesn't count
    .MaxStatements(100_000)
    .LimitRecursion(256)
    .LimitMemory(32 * 1024 * 1024));
```

These limits apply to each activation: the code that runs from the start, or in response to one result, until the script is idle again. So a long-running workflow doesn't run out of statements as its replay grows, and time spent waiting on async steps doesn't count. Going over any of them faults the run (`WorkflowStatus.Faulted`, with Jint's exception in `result.Exception`); it doesn't throw out of `Run`/`Resume`, and the previous state is left as it was. Regular expressions have their own timeout, `options.RegexTimeoutInterval(...)` (10 seconds by default); set it lower too.

The engine also turns on Jint's `Constraints.StackOverflowGuard`, which makes recursion too deep for the stack an error instead of ending the process. Don't turn it off.

Step and suspend arguments can't be nested more than 64 levels or contain cycles (the script gets a `TypeError`), but their size isn't limited: check sizes in steps that accept large input.

Don't enable CLR access (`options.AllowClr(...)`): it lets scripts reach any .NET type.

## Expose only what scripts need

- Each step is an entry point into your system. Validate its arguments as you would input from an API request, and scope it to the tenant whose workflow is running (e.g. close over the tenant ID instead of accepting it as an argument).
- Objects passed with `SetValue` or `WorkflowRunOptions.LiveArgs` expose their public members to the script. Pass small facade objects, not services or entities. A `SetValue` object is the same instance in every run, so a script that changes it affects other runs and other tenants: pass immutable values, or create per-run objects in `setup`.
- `result.Value` is a live JavaScript value. Reading its properties can run script code (getters, proxies). For results from untrusted scripts, have the script return plain data and read it once, or `JSON.stringify` it in the script.
- Step error messages are journaled and shown to the script as `e.message`. Throw exceptions with messages that are safe to show, not raw database or HTTP errors.

## fetch

`fetch` sends requests through your `HttpClient`, with its default headers and credentials. For untrusted scripts:

```csharp
var http = new HttpClient(FetchHandlers.CreatePublicNetworkOnly())
{
    Timeout = TimeSpan.FromSeconds(30),
};

workflow.EnableFetch(b => b
    .UseHttpClient(http)                     // no default Authorization header
    .AllowHosts("api.partner.example")       // or AllowAnyHost() with the handler below
    .UseMaxResponseSize(256 * 1024)
    .UseDefaultTimeout(TimeSpan.FromSeconds(10)));
```

- **`AllowHosts(...)`** is required (or an explicit `AllowAnyHost()`). It's checked before sending and on every redirect hop. Entries without a port only match the default port.
- **`FetchHandlers.CreatePublicNetworkOnly()`** refuses connections to loopback, private, link-local (including cloud metadata endpoints such as `169.254.169.254`), and other non-public addresses. It checks the resolved address at connect time, so a public DNS name that points at an internal address is refused too. It doesn't follow redirects itself, so `fetch` follows them and checks every hop. If you use your own handler, set `AllowAutoRedirect = false` for the same reason.
- **`UseDefaultTimeout(...)`** cancels a request that takes too long, so a slow server can't hold a run open.
- **Don't put credentials on the shared client.** Default headers go to every allowed host. If scripts need to call an authenticated API, expose a step that makes that call instead of giving scripts the token.
- Scripts can't set connection-level headers such as `Host` or `Transfer-Encoding` (the full list is in [fetch](./fetch#limits-and-filters)). Use `UseRequestFilter(...)` for further rules, such as allowed methods or paths.
- If you don't use `CreatePublicNetworkOnly()`, build the client on `FetchHandlers.Create()`, not a plain `HttpClient`: a plain client's cookie jar is shared by every workflow.

## Error messages

A step's exception message is journaled and shown to the script as `e.message`. Replace messages from unexpected exceptions, and log the real ones:

```csharp
workflow.UseStepErrorMessages((step, ex) =>
{
    logger.LogError(ex, "Workflow step {Step} failed", step);
    return $"{step} failed";
});
```

Throw `StepException(message, code)` for errors the script is meant to see; those skip the callback.

## State size

Step results, resume values, and fetch bodies are stored in the journal, and a script controls how many steps it calls. `WorkflowLimits` bounds this; the defaults apply unless you call `UseLimits`:

```csharp
workflow.UseLimits(new WorkflowLimits
{
    MaxJournalEntries = 1_000,          // default 10,000; going over faults the run
    MaxResultBytes = 256 * 1024,        // default 4 MiB; an oversized step result fails the step
    MaxStateBytes = 1024 * 1024,        // default 16 MiB; going over it faults the run
});
```

`MaxStateBytes` is checked after every step, so it also stops a run that collects results without ever suspending. The script can't catch a limit fault. The previous state is left as it was. A resume value or event payload over `MaxResultBytes` makes `Resume`/`RaiseEvent` throw `ArgumentException`, and a `continueAsNew` state over `MaxStateBytes` faults the run. Cap fetch bodies separately with `UseMaxResponseSize`, and use [`continueAsNew`](./continue-as-new) for loops.

## Events

`RaiseEvent` only delivers to a `waitForEvent` that accepts the event's name, and throws otherwise. Still authorize who may raise an event for a given workflow in your own code: the engine doesn't know who the caller is.
