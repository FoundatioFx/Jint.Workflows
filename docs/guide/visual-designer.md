---
description: Build workflows and scripts, in JavaScript or TypeScript, as a diagram, see the code it writes, and watch a run step through it live. How the designer maps blocks to code, and how a host shows the path a run took.
---

# Visual Designer

The designer builds the same scripts you'd write by hand, as a diagram: steps from top to bottom, with branches side by side and loops in a frame. Every diagram is plain JavaScript or TypeScript, whichever you pick, and the code it writes reads like code a person wrote. Hand-written code opens as a diagram too.

**[▶ Open the designer](/playground/designer/){target="_self"}** · start from a template, or open any [playground example](/examples/) from its code.

It's aimed at the people who know the process but don't write code: support leads, operations, finance. Developers get the code, and a run view that shows a workflow moving through the diagram as it executes.

## Building a flow

- **Add a step** with the **+** between any two steps, or drag one from the toolbox on the left. Search finds steps by name.
- **Fill it in** on the right. Every field takes typed text, a value from an earlier step, or a formula. Press <kbd>{</kbd> or the ⚡ button in any text to pick data: the inputs, what earlier steps saved, the item of the loop you're in. After a test run, the picker shows the values each one had.
- **Branch** with *If / else* or *Choose a path* (one path per value, like one per ticket category). *For each item*, *Repeat* and *Repeat while* loop; *Stop repeating* leaves a loop early. *Run at the same time* runs branches in parallel and waits for all of them.
- **Wait** for minutes or days with *Wait*, or for a person with *Wait for an event*. An event can give up after a while and take a different path, carry on with a default, or fail the run.
- **Check it.** Cards that need something show it in red, in plain words ("Fill in Subject", "“nobody” isn't available here"), and the header counts what's left to fix.
- **Arrange it** by dragging cards where you want them. The lines follow, the canvas scrolls along when you reach its edge, and steps inside a branch or loop move with it. Where cards sit never changes the code or the order steps run in: to change the order, drop a card on a **+**. **Auto arrange**, next to the zoom buttons, puts every card back in its automatic place.

<kbd>Del</kbd> deletes the selected step, <kbd>Ctrl</kbd>+<kbd>Z</kbd> undoes, <kbd>↑</kbd> <kbd>↓</kbd> move between steps, <kbd>Ctrl</kbd>+<kbd>D</kbd> duplicates, <kbd>Alt</kbd>+<kbd>↑</kbd> <kbd>↓</kbd> move the step in the flow, and <kbd>Shift</kbd> with the arrow keys moves its card. Everything is saved in the browser as you go, and **Share** copies a link with the whole design in it.

## Workflows and scripts

| | Workflow | Script |
| --- | --- | --- |
| Runs | Over minutes or weeks: it waits, is saved, and resumes | Start to finish in one go |
| Extra blocks | *Wait*, *Wait for an event*, *Start over fresh* | |
| Good for | Approvals, drip campaigns, AI agents, retries | Prices, scores, routing rules, data checks |

Either one can be written in JavaScript or TypeScript. Pick the language in the gallery (it applies to the templates too), or switch at any time from the badge next to the name, which also switches between workflow and script. The diagram stays the same and the code is written again; undo switches it back. Turning a workflow into a script keeps every step and flags the ones only a workflow can do.

| | JavaScript | TypeScript |
| --- | --- | --- |
| Inputs and event data | JSDoc comments: `@param {…} input` and `/** @type {…} */` | Interfaces and `waitForEvent<{ approved: boolean }>(…)` |
| In the code view | Checked as JavaScript with JSDoc types | Checked as TypeScript |
| To run it | As is | Types removed first |

Either way, the code view type-checks the inputs and what each step gives back. To run TypeScript, the designer strips the types the way Node's type stripping does: they're blanked out with spaces, so every line and column stays where it was, and the run view lands on the right blocks. On a .NET host, [Jint.TypeScript](https://github.com/FoundatioFx/Jint.TypeScript) erases types in C# the same way, keeping the original positions. Pasted code is read in the language you picked, or as TypeScript when it only parses that way. The [playground](/playground/) runs JavaScript, so **Playground** opens a TypeScript design there as JavaScript.

## The code is the diagram

Open **Code** to see what the diagram builds, side by side. Select a step and its lines light up; click in the code and the step is selected. Edit the code and the diagram follows as soon as it parses. Until it does, the diagram can't be changed, so nothing overwrites what you're typing; **Discard my changes** goes back to the diagram's code.

| Block | Code |
| --- | --- |
| A step | `const draft = await askLLM(prompt)` |
| Wait 3 days | `await sleep('3d')` |
| Wait for an event | `const review = await waitForEvent('review', { timeout: '3d' })`, in a `try`/`catch` on `TimeoutError` when it has a timeout path |
| If / else | `if (...) { } else { }`, with `else if` chains kept flat |
| Choose a path | `switch` with a block per case |
| For each, Repeat, Repeat while | `for (const item of list)`, `for (let round = 1; round <= 3; round++)`, `while (...)` |
| Run at the same time | `const [order, plan] = await Promise.all([...])` |
| Set a value | `const`, `let`, or an assignment |
| Finish, Fail, Start over fresh | `return`, `throw new Error(...)`, `continueAsNew(...)` |
| A note on a card | A `//` comment above its code |

Code with no block, like a helper function or an unusual loop, becomes a *Custom code* block that keeps the code exactly as written. Comments and types stay too: a comment goes on the card it's next to, or gets a card of its own when there's no step after it, and types the diagram can't show stay in the setup code. The layout of the code isn't kept: it's written again in the designer's style, a comment at the end of a line moves above it, and `x += 1` becomes `x = x + 1`. All of the playground's examples open with no custom code at all.

A design has one set of names. When code uses a name again in an inner block for a different value, the inner one gets a name of its own (`total` becomes `total2`). A value that only a loop's steps use starts fresh each round, unless a step reads it before the step that sets it.

Opening a template, an example or a shared link replaces the design you have. **Undo** brings it back, until you reload the page.

You never choose between `const` and `let`. The designer declares each value where a reader would expect it: `const` at the step that saves it, `let` when it's saved again later (the draft in an evaluate-and-revise loop), and above the branch or loop when it's set inside one and used after it.

## Watching it run

Press **Run** to try it in the browser with the playground's pretend steps: no real email is sent. The diagram becomes read-only and lights up as the run goes:

- Steps that ran get a check mark, and the path between them turns green and moves. Branches that didn't run fade once the run is over. Steps in a loop count how many times they ran.
- The step running now pulses, and the view follows it.
- A step that's waiting shows what it's waiting for next to it, with the buttons your app would press: **Send it** for an event (with a form for its data), **Let it time out**, **Skip ahead** for a timer, **Retry now** for a step that failed and is retrying later. Waits made in custom code have the same buttons in the panel on the right. With *Skip waits automatically* on, timers and retries skip ahead by themselves, so a week-long drip plays through in seconds.
- Click any step to see what it was given and what it gave back, call by call for steps in a loop, and whether it ran this time or came from the journal.

Each time the run wakes up, it's a fresh engine built from the saved JSON, replaying the journal before carrying on. The activity list on the right shows each activation, the steps answered from the journal, and the steps that really ran.

**Copy saved state** copies the JSON your host would store. Paste it into **Run → Or pick up a saved run** later, or into a different browser, and the designer shows where that run is without running anything. Change the design first and it tells you why the saved run no longer fits it, the same check [`ReplayWorkflow`](./testing) does in CI.

## How the run view knows where it is

Nothing in the script is instrumented. The host reports what the engine executed, and the designer maps it back to blocks, because it knows where each block's code starts and ends:

1. **Statements.** With the engine in debug mode, Jint reports every statement before it runs. The host counts them by their start offset in the script and tags each one replaying or live (`WorkflowEngine.IsReplaying`).
2. **Calls.** The host wraps its step functions, `sleep` and `waitForEvent`, and reports each call with the statement it came from, its arguments and, when it settles, its result. A call that hasn't settled when the activation ends is what the run is waiting on.

The playground does it with [`ExecutionTracer`](https://github.com/FoundatioFx/Jint.Workflows/blob/main/playground/Jint.Workflows.Playground/ExecutionTracer.cs). In a host, it looks like this:

```csharp
var tracer = new ExecutionTracer(script);
var workflow = new WorkflowEngine(
    configure: options => options.DebugMode(),
    setup: engine => tracer.Attach(engine),        // engine.Debugger.Skip += ... for every statement
    postSetup: engine => tracer.WrapFunctions(engine, ["sleep", "waitForEvent", "askLLM", "sendEmail"]));
tracer.Workflow = workflow;
```

Send the tracer's batches to the browser as they come (SignalR, server-sent events) and the diagram updates live while a workflow runs. For a workflow that's already saved, replay its state with the tracer attached: `ReplayWorkflowAsync` re-runs the script against the journal without calling a single step, so you get the whole path up to where it's waiting, from nothing but the script and the JSON. That's how an "instances" page can show any run on the diagram.

Debug mode makes the interpreter slower, so turn tracing on for runs someone is watching, not for every run in production.

## Bring your own steps

The toolbox, the forms and the data picker come from a catalog: what the script can call, described for people. The playground's is in [`catalog.ts`](https://github.com/FoundatioFx/Jint.Workflows/blob/main/playground/web/src/designer/catalog.ts):

```ts
{
    name: 'sendEmail',               // what the code calls
    label: 'Send an email',          // what people see
    summary: 'Email {to}',           // the card's sentence
    category: 'Messages',
    icon: 'mail',
    description: 'Send an email to someone.',
    params: [
        { name: 'to', label: 'To', kind: 'text', required: true },
        { name: 'subject', label: 'Subject', kind: 'text', required: true },
        { name: 'body', label: 'Message', kind: 'longText', required: true },
    ],
    returns: { type: 'object', fields: [{ name: 'id', shape: { type: 'string' } }] },
    resultName: 'email',
    async: true,
}
```

A function can be a method on an object your host passes in (`name: 'context.createActivity'`) and take one object instead of separate arguments (`argStyle: 'object'`), so a catalog can describe an existing scripting API as it is. Describe what a step returns and the data picker offers its fields to later steps.

The designer itself ([`ui/designer.ts`](https://github.com/FoundatioFx/Jint.Workflows/blob/main/playground/web/src/designer/ui/designer.ts)) is a plain TypeScript component with no framework and no idea how scripts run. Give it a catalog and a document; it calls back when the document changes, and `showRun()` lights up a run (`mapTrace()` in [`trace.ts`](https://github.com/FoundatioFx/Jint.Workflows/blob/main/playground/web/src/designer/trace.ts) turns a tracer's report into what it shows). Generating code, reading code back, type stripping and mapping a trace are separate modules you can use on a server too.
