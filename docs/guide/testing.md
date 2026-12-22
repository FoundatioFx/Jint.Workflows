# Testing Script Changes

A script change is safe for in-flight workflows only if it still matches their journals (see [Versioning](./versioning)). `ReplayWorkflow` checks that before you deploy: it replays a saved state against a script without running anything, and tells you whether the script reproduces what the state recorded and reaches the point where the state is waiting.

```csharp
var result = workflow.ReplayWorkflow(newScript, state);
if (!result.IsCompatible)
    Console.WriteLine(result.Exception!.Message);   // which slot, what was expected, what the script did
```

During a replay check:

- No step implementation, suspend callback, or `fetch` runs. Steps the script calls beyond the recorded results stay pending.
- `console` output is suppressed.
- The state isn't changed, and nothing is returned to resume from.

It compares the sequence of calls by type and name, not their arguments: changing `sleep('1h')` to `sleep('2h')` is compatible. It fails when the script schedules something different from the journal (a `JournalCompatibilityException`), throws (a `WorkflowFaultedException`), or finishes before reaching the point where the state is waiting. Adding code after that point passes.

`Replay(state)` and `ReplayAsync(state)` do the same with the script set by `SetScript`. Pass `WorkflowRunOptions.LiveArgs` if the workflow runs with live arguments.

## In CI

Export a sample of suspended states from production (they're already JSON in your store), commit them as test fixtures, and replay them against the script in the pull request:

```csharp
public class WorkflowCompatibilityTests
{
    public static TheoryData<string> SavedStates() =>
        new(Directory.GetFiles("Fixtures/order-workflow", "*.json"));

    [Theory]
    [MemberData(nameof(SavedStates))]
    public void ScriptCanResumeSavedState(string path)
    {
        var workflow = OrderWorkflow.CreateEngine();          // same registrations as production
        var state = WorkflowState.Deserialize(File.ReadAllText(path));

        workflow.ReplayWorkflow(OrderWorkflow.Script, state).EnsureCompatible();
    }
}
```

`EnsureCompatible()` rethrows the failure, so the test output shows the slot and the mismatch. Refresh the fixtures now and then so they cover the paths in-flight workflows are actually on.
