# Jint.Workflows

![Foundatio](https://raw.githubusercontent.com/FoundatioFx/Foundatio/master/media/foundatio-dark-bg.svg#gh-dark-mode-only "Foundatio")![Foundatio](https://raw.githubusercontent.com/FoundatioFx/Foundatio/master/media/foundatio.svg#gh-light-mode-only "Foundatio")

[![Build status](https://github.com/FoundatioFx/Jint.Workflows/workflows/Build/badge.svg)](https://github.com/FoundatioFx/Jint.Workflows/actions)
[![NuGet Version](http://img.shields.io/nuget/v/Jint.Workflows.svg?style=flat)](https://www.nuget.org/packages/Jint.Workflows/)
[![feedz.io](https://img.shields.io/endpoint?url=https%3A%2F%2Ff.feedz.io%2Ffoundatio%2Ffoundatio%2Fshield%2FJint.Workflows%2Flatest)](https://f.feedz.io/foundatio/foundatio/packages/Jint.Workflows/latest/download)
[![Discord](https://img.shields.io/discord/715744504891703319)](https://discord.gg/6HxgFCx)

**Durable workflows and AI agents for .NET.** Write the process as plain async JavaScript. Wait days for a person to approve, retry a flaky API, call an LLM once and never pay for it twice. It's a library on top of [Jint](https://github.com/sebastienros/jint), not a platform: your app keeps the state as JSON and resumes it when it's time.

**[▶ Try it in the playground](https://workflow.foundatio.dev/playground/)** · **[Visual designer](https://workflow.foundatio.dev/playground/designer/)** · **[Examples](https://workflow.foundatio.dev/examples/)** · **[Docs](https://workflow.foundatio.dev/)**

## 🤖 An AI workflow in a few lines

An LLM drafts a support reply, a person approves it, then it's sent. If nobody reviews it in three days, it escalates.

```javascript
async function main(ticket) {
    const category = await classify(ticket.message, ['shipping', 'billing', 'technical']);
    const draft = await askLLM(`Draft a reply to this ${category} question: "${ticket.message}"`);
    await notifySlack('#support', `Review the reply to ${ticket.customer}:\n${draft}`);

    try {
        const review = await waitForEvent('review', { timeout: '3d' });
        if (!review.approved) return { status: 'rejected', note: review.note };

        const email = await sendEmail(ticket.customer, 'Re: your question', review.edits ?? draft);
        return { status: 'sent', emailId: email.id };
    } catch (err) {
        if (err.name !== 'TimeoutError') throw err;
        await notifySlack('#support-leads', `Nobody reviewed the reply to ${ticket.customer} in 3 days.`);
        return { status: 'escalated' };
    }
}
```

```csharp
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
```

Nothing runs while the workflow waits: it's a small JSON document in your database. Resuming replays the journal, so the LLM calls that already finished come back from the saved results instead of running (and costing) again.

## ✨ Features

**For AI agents**

- 🤖 **Agent patterns are plain code**: routing, parallel calls with `Promise.all`, evaluate-and-revise loops and human approval are ordinary `if`, `for` and `await`. No graph DSL to learn. See [AI Agents](https://workflow.foundatio.dev/guide/ai-agents).
- 💸 **LLM calls run once**: step results are journaled, so a resume or a crash never repeats a finished call.
- 🧑‍⚖️ **Human in the loop**: `waitForEvent('review', { timeout: '3d' })` waits minutes or days for a person, without holding a thread or a process.
- 🩹 **Durable retries**: retry rate limits in-process with Foundatio.Resilience policies, or throw `RetryableStepException` to try again hours later, across restarts.
- 🔑 **Idempotency keys**: `StepContext.Current.StepId` is stable across retries and replays, so a repeated call has no extra effect.

**For durable workflows**

- ⏳ **Suspend for days**: pause at any `await`, save the state, resume in a different process.
- 💾 **Tiny, portable state**: a compact JSON journal of results that you store anywhere.
- 🔁 **Deterministic replay**: `Date.now()`, `new Date()` and `Math.random()` return the same values every time.
- 🛠️ **Safe script changes**: an edit that doesn't fit an in-flight run fails fast, and `ReplayWorkflow` checks saved states against a new script in CI.
- ♾️ **Continue As New**: restart with a fresh journal so long-running loops don't grow forever.
- ⚡ **Async API**: `RunWorkflowAsync` and friends wait on I/O without blocking threads.
- 🧩 **A visual designer, if you want one**: build workflows and scripts as a diagram that writes plain JavaScript or TypeScript, and watch a run move through it live. See [Visual Designer](https://workflow.foundatio.dev/guide/visual-designer).

**For scripts you don't trust**

- 🚧 **Built for tenant scripts**: interpreter and state size limits, and safe error messages.
- 🌐 **Opt-in `fetch`**: WHATWG `fetch` with a host allow-list, redirect checks, size caps and a public-network-only handler.
- 📦 **Embedded, not a platform**: one NuGet package. No server, queue or worker fleet. Works in trimmed and Native AOT apps.

## 🚀 Get Started

```bash
dotnet add package Jint.Workflows
```

```csharp
using Jint.Workflows;

var workflow = new WorkflowEngine();
workflow.RegisterSuspendFunction("sleep", args => DurationParser.Parse(args[0]));
workflow.RegisterStepFunction("fetchOrder", args => orderService.GetOrder((string)args[0]!));
workflow.RegisterSuspendFunction("getApproval");

var script = """
    async function processOrder(orderId) {
        const order = await fetchOrder(orderId);
        await sleep('3d');
        const approved = await getApproval('manager', orderId);
        return approved ? 'shipped' : 'cancelled';
    }
""";

var result = workflow.RunWorkflow(script, "processOrder", "ORD-001");
// result.Status == Suspended, result.Suspension.ResumeAt ≈ 3 days from now

var json = result.State!.Serialize();  // persist anywhere

// ... 3 days later, in a different process
var resumed = workflow.ResumeWorkflow(script, WorkflowState.Deserialize(json));
```

**👉 [Getting Started Guide](https://workflow.foundatio.dev/guide/getting-started)**: step functions, suspend functions and replay, step by step.

**📖 [Complete Documentation](https://workflow.foundatio.dev/)**

## 🧠 Using with AI assistants

- [`llms.txt`](https://workflow.foundatio.dev/llms.txt) and [`llms-full.txt`](https://workflow.foundatio.dev/llms-full.txt): the docs in a form coding assistants can read. Every page also has a Markdown version.
- [AGENTS.md snippet](https://workflow.foundatio.dev/guide/ai-assistants): rules to paste into `AGENTS.md`, `CLAUDE.md` or `.github/copilot-instructions.md`, so assistants write scripts that replay correctly.

## 📦 CI Packages (Feedz)

Want the latest CI build before it hits NuGet? Add the Feedz source (read-only public) and install the pre-release version:

```bash
dotnet nuget add source https://f.feedz.io/foundatio/foundatio/nuget -n foundatio-feedz
dotnet add package Jint.Workflows --prerelease
```

Or add to your `NuGet.config`:

```xml
<configuration>
    <packageSources>
        <add key="foundatio-feedz" value="https://f.feedz.io/foundatio/foundatio/nuget" />
    </packageSources>
    <packageSourceMapping>
        <packageSource key="foundatio-feedz">
            <package pattern="Foundatio.*" />
            <package pattern="Jint.Workflows" />
        </packageSource>
    </packageSourceMapping>
</configuration>
```

## 🤝 Contributing

Contributions are welcome! See the [documentation](https://workflow.foundatio.dev/) for how the engine works and what edits are safe across versions.

## 🔗 Related Projects

- **[Jint](https://github.com/sebastienros/jint)** — the JavaScript interpreter this library is built on
- **[Vercel Workflow SDK](https://workflow-sdk.dev/)** — the primary source of inspiration for the replay-based durable workflow model
- **[Azure Durable Functions](https://learn.microsoft.com/en-us/azure/azure-functions/durable/)** — canonical .NET implementation of the deterministic replay pattern
- **[Temporal](https://temporal.io/)** / **[Restate](https://restate.dev/)** — full workflow runtimes with the same replay model at a larger scope

## 📄 License

[Apache-2.0](LICENSE.txt)
