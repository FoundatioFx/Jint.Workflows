# Versioning

The script is not part of the serialized state. You pass it on every run and resume, so you can update it between suspensions. This page describes what edits are safe and how the engine detects incompatibilities.

## The rule

The journal records every step and suspend call by `(type, name)`, in call order. When the workflow resumes, the script is re-executed and each call is matched against the journal slot by slot, and recorded results are delivered in their recorded order.

**An edit is safe if the journaled prefix still matches.**

## Safe edits

Anything that doesn't change the sequence of `await`s already in the journal:

- ✅ Adding new code **after** the last journaled operation
- ✅ Fixing bugs in post-journal code
- ✅ Renaming local variables, reformatting, refactoring helpers
- ✅ Changing step function .NET implementations (the cached result is replayed, not the code)
- ✅ Registering new step or suspend functions
- ✅ Changing resilience policies
- ✅ Changing `DurationParser` inputs / sleep logic for future calls
- ✅ Renaming or reorganizing C# classes

## Unsafe edits

Anything that reorders, removes, or renames operations in the journaled prefix:

- ❌ Reordering `await` calls that have already been journaled
- ❌ Removing an `await` that's in the journal
- ❌ Inserting a new `await` before any already-journaled await
- ❌ Renaming a step function whose call is already in the journal
- ❌ Swapping a step for a suspend (or vice versa) at a journaled position
- ❌ Taking a different branch that leads to different `await`s in the journaled prefix

## How the engine detects drift

On replay, each call validates that the journal entry at its slot matches:

- **Type match** — step (including `step_error` and `retry`) vs. suspend (including `suspend_error`, a wait that threw, e.g. for a malformed duration)
- **Name match** — the step or suspend function name

The engine also fails when the script schedules a new call before the journal has finished replaying, or doesn't schedule a call the journal recorded.

On mismatch, the engine throws `JournalCompatibilityException` with:

- The slot index where the mismatch was detected
- What the journal said to expect (type + name)
- What the script actually scheduled
- A pointer to this page

The workflow is returned as `WorkflowStatus.Faulted` with the compat exception attached. No cached value is silently returned with the wrong shape.

To check a change before deploying it, replay saved states against the new script: see [Testing Script Changes](./testing).

## Design for change

Two patterns keep you out of trouble:

**1. Add, don't reorder.** When you need new logic, put it after the last await that any in-flight workflow could be past. Old in-flight workflows finish with the old behavior; new workflows get the new logic.

**2. Use `continueAsNew` as a version boundary.** When you reach a natural checkpoint, call `continueAsNew(...)` to start a fresh run with an empty journal. The new run can run on a completely different version of the script.

```javascript
async function processBatch(batchId, version) {
    if (version !== 'v2' && await canUpgrade()) {   // steps return promises: await them
        continueAsNew(batchId, 'v2');   // restart under v2 semantics
    }
    // ... v2 logic from here ...
}
```

## What about in-flight workflows?

If you discover you need an unsafe change, your options are:

1. **Wait out the fleet.** Keep the old script available until all in-flight workflows drain naturally.
2. **Ship both versions.** Route old state to the old script, new starts to the new one.
3. **Abandon the old state.** For non-critical workflows, discard and re-run.

The engine's fail-fast check means you'll find out at resume time with a clear error — not silently producing wrong results.

## State format versions

`WorkflowState.Version` is the format of the serialized state, separate from your script's version. Version 3 records, for each slot, the order its result was delivered and the workflow time at that point, plus placeholders for pending suspensions and retries. `WorkflowState.Deserialize` refuses states from a newer version of the library.

### Upgrading from 0.1 or 0.2

States saved by 0.1.x and 0.2.x (format version 2) resume without changes: deserialize them and call `ResumeWorkflow`, `RaiseEvent`, or `TimeoutEvent` as before. The first resume upgrades the state, and the state it returns is version 3. The test suite resumes a corpus of real states saved by both packages to check this.

Where the old versions mishandled their own saved states, the upgraded resume gives the correct result instead of repeating the old behavior:

- **Caught step errors:** 0.1/0.2 couldn't resume a state containing a failed step (`step_error`); it resumes now, and the script gets the original message.
- **Durable retries:** 0.1/0.2 never saved `isRetry`, so a saved retry looked like an ordinary suspension (0.2 faulted on resume; 0.1 gave the step a `null` result). Resuming one now re-runs the step.
- **Steps scheduled while a wait was pending,** e.g. `Promise.all([waitForEvent('x'), notify()])`: 0.1/0.2 stored the step in the wait's place and couldn't resume. Resuming now puts the wait back in its place.
- **Several pending waits,** e.g. `Promise.all([sleep('1h'), sleep('2h')])`: as before, the first resume resolves the first wait and the others are scheduled again. After that, each keeps its own slot.
- **Values with `U+2028`/`U+2029` characters** in step results, and `.then()` on a resumed suspension, which failed in 0.1/0.2, work.

Values the old versions recorded stay as they were: `Date.now()` read before an old suspension still replays as the start time, and 0.1's `Math.random()` sequence was seeded per process, so a script that branched on `Math.random()` before an old suspension couldn't be resumed reliably in any version.

A `continueAsNew` state saved by 0.1/0.2 has an empty journal, which looks the same as a workflow suspended at its first `await`; `ResumeWorkflow` treats it as the latter, as 0.1/0.2 did. Start those with `RunWorkflow(script, state.EntryPoint, args)` using the arguments from `state.ArgumentsJson`. States from `continueAsNew` saved by this version start with `ResumeWorkflow`.
