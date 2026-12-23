# Passing .NET Objects

Arguments are normally saved as JSON, so a script gets a copy of the data. To let a script work on your own objects, such as a context with an order, its customer and methods that queue commands, pass them as live arguments:

```csharp
var context = await LoadContextAsync(orderId);
var result = await workflow.RunWorkflowAsync(script, "main",
    new WorkflowRunOptions { LiveArgs = [context] });
```

```javascript
async function main(ctx) {
    if (ctx.order.customer.isActive)
        ctx.addNote(`Reviewing ${ctx.order.lines.length} lines`);
    await sleep('7d');
    ctx.addNote('Review finished');
}
```

The script gets the object itself: its properties, methods, collections, and references that point back to it. Nothing is copied or saved, so a large object graph doesn't make the state bigger.

## Resuming

A live argument isn't in the state, so load it again and pass it on every resume. Leaving it out throws an `ArgumentException`.

```csharp
var context = await LoadContextAsync(run.OrderId);
var result = await workflow.ResumeWorkflowAsync(script, state, resumeValue,
    new WorkflowRunOptions { LiveArgs = [context] });
```

The script then runs again from the top, with the new object. That has two consequences, covered next: method calls repeat, and data may have changed.

## Skip side effects during replay

Every resume repeats the method calls the script made before the wait. Have methods queue commands instead of doing the work, and skip them while the engine is replaying:

```csharp
public class OrderContext
{
    public List<ICommand> Commands { get; } = [];
    public Func<bool>? SuppressCommands { get; set; }

    public void AddNote(string text)
    {
        if (SuppressCommands?.Invoke() == true) return;
        Commands.Add(new AddNote(text));
    }
}
```

```csharp
var workflow = CreateEngine();
context.SuppressCommands = () => workflow.IsReplaying;
```

After each run or resume, `context.Commands` holds only the new commands. Run them and save the new state together, so that a crash can't do one without the other.

A command queued before the script fails stays in the list. Decide whether to run those when the result is `Faulted`.

## Record decisions that depend on live data

The object you load on resume can have different data than the one the script started with. If the script branches on it, replay can take the other side:

```javascript
// Total was 500 before the wait and is 50 on resume.
if (ctx.order.total > 100) {
    ctx.addNote('high');
    await sleep('7d');
    ctx.addNote('after high');
} else {
    ctx.addNote('low');
    await sleep('7d');
    ctx.addNote('after low');       // this runs after "high" did
}
```

The engine compares the steps and waits a script reaches with the ones in the journal. If they differ, the run faults with a `JournalCompatibilityException`. Here both sides sleep, so there's nothing to notice.

Make the decision a step. Its result is saved, and replay uses that:

```csharp
workflow.RegisterStepFunction("decide", args => args[0]);
```

```javascript
if (await decide(ctx.order.total > 100)) { /* ... */ }
```

Do the same for any value from a live object that must not change during the run: `const total = await decide(ctx.order.total)`. Read directly from the object when you want the current value.

Adding a step before a point where runs are waiting is an [unsafe edit](./versioning#unsafe-edits), so runs already waiting need the old script.

## Async methods

A script can only wait for registered steps and suspend functions. Don't await a method that returns a `Task`:

- With Jint's `TaskInterop` on, it works only when the task finishes before the script has nothing else to do, such as when the data is cached. Otherwise the run faults. So it can pass your tests and fail in production.
- Without `TaskInterop`, the script gets the `Task` object instead of its result.

Register the method as a step instead:

```csharp
workflow.RegisterStepFunction("getQuote", async (args, ct) =>
    await context.GetQuoteAsync((string)args[0]!, ct));
```

The step runs once, and its result is saved. Because it uses this run's `context`, the engine belongs to this run too: create one for each run or resume rather than sharing it.

## Steps and live objects

- A step can take a live object as an argument, and gets the same instance.
- A step's result is saved as JSON, so it can't return a live object: the script would get a copy without methods, and an object that refers back to itself fails the step. Return an ID or plain values.

## Exceptions

An exception thrown by a method of a live object faults the run, even inside a `try`/`catch` in the script. To let scripts catch them, turn on Jint's option:

```csharp
new WorkflowEngine(configure: o => o.CatchClrExceptions());
```

The script then sees the exception's message, so use it only if your messages are safe to show.

## Security

A script can use every public member of a live object, and everything reachable from it. For scripts you don't fully trust, pass a small object made for them. See [Security](./security#expose-only-what-scripts-need).
