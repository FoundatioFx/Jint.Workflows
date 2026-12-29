using Foundatio.Resilience;
using Jint.Native;
using Jint.Native.Promise;
using Jint.Runtime;
using Jint.Runtime.Interop;

namespace Jint.Workflows;

/// <summary>
/// Tracks every step and suspend call during a single workflow execution.
/// <para>
/// Each call takes the next journal slot, in call order. Steps and suspends return
/// promises. Results are delivered one at a time, and the script runs until it is idle
/// after each one. The journal records the order results were delivered (<see cref="JournalEntry.Seq"/>)
/// and the workflow time at each delivery, so replay resolves the same promises in the
/// same order at the same <c>Date.now()</c> and the script schedules the same calls.
/// </para>
/// </summary>
internal sealed class WorkflowTracker
{
    private readonly Engine _engine;
    private readonly Options _engineOptions;
    private readonly List<JournalEntry> _journal;
    private readonly int[] _deliveryOrder;
    private int _nextDelivery;
    private int _nextSlot;
    private int _nextSeq;
    private readonly Dictionary<int, ManualPromise> _promises = new();
    private readonly Dictionary<int, Task<StepOutcome>> _inflight = new();
    private readonly Dictionary<int, object?[]> _inflightArgs = new();
    private readonly SortedDictionary<int, SuspensionInfo> _pending = new();
    private readonly RunSettings _settings;
    private readonly TimeProvider _timeProvider;
    private readonly string _runId;
    private readonly IReadOnlyDictionary<string, string> _metadata;
    private readonly bool _dryRun;
    private readonly bool _legacyJournal;
    private readonly CancellationToken _cancellationToken;
    private readonly CancellationTokenSource _stepCancellation;
    private readonly int? _resumedSlot;
    private readonly HashSet<int> _legacyRetrySlots = new();
    private bool _live;
    private Engine? _serializer;

    internal const string WaitForEventSuspendName = "__wf_wait_event";
    internal const string FetchStepName = "__wf_fetch_internal";

    // dryRun: replay check only; never run step implementations or suspend callbacks.
    public WorkflowTracker(
        Engine engine,
        Options engineOptions,
        RunSettings settings,
        WorkflowState state,
        CancellationToken cancellationToken,
        int? resumedSlot = null,
        bool dryRun = false,
        bool legacyJournal = false)
    {
        var journal = state.Journal;
        _engine = engine;
        _engineOptions = engineOptions;
        _journal = journal;
        _settings = settings;
        _timeProvider = settings.TimeProvider;
        _runId = state.RunId;
        _metadata = state.Metadata;
        _dryRun = dryRun;
        _legacyJournal = legacyJournal;
        _cancellationToken = cancellationToken;
        // Steps get their own token so the ones still running when the run ends can be cancelled.
        _stepCancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        _resumedSlot = resumedSlot;
        // A fresh run is live from the start. A resumed run re-runs code the previous
        // run already ran, until it reaches the result delivered by this resume.
        _live = journal.Count == 0 && !dryRun;
        NewJournal = new List<JournalEntry>(journal);
        NowMs = state.StartedAtMs;
        _storedBytes = Utf8Bytes(state.ArgumentsJson) + journal.Sum(e => Utf8Bytes(e.ResultJson) + Utf8Bytes(e.Error));

        _deliveryOrder = journal
            .Select((entry, slot) => (entry, slot))
            .Where(x => x.entry.Seq is not null)
            .OrderBy(x => x.entry.Seq)
            .Select(x => x.slot)
            .ToArray();
        _nextSeq = journal.Count == 0 ? 0 : journal.Max(e => e.Seq ?? -1) + 1;
    }

    /// <summary>The journal to persist: the input journal plus everything recorded this run.</summary>
    public List<JournalEntry> NewJournal { get; }

    /// <summary>
    /// Workflow time: the start time, then the time each result was delivered.
    /// Identical on the first run and on replay.
    /// </summary>
    public long NowMs { get; private set; }

    /// <summary>
    /// True while the script is re-running code the previous run already ran. Console
    /// output is suppressed while this is true.
    /// </summary>
    public bool IsReplaying => !_live;

    /// <summary>True until every result recorded in the journal has been delivered again.</summary>
    private bool HasRecordedResults => _nextDelivery < _deliveryOrder.Length;

    /// <summary>
    /// Set when the script no longer matches the journal. Kept here as well as thrown,
    /// so a script that catches the error (e.g. with CatchClrExceptions) still faults.
    /// </summary>
    public JournalCompatibilityException? Incompatibility { get; private set; }

    private JournalCompatibilityException Incompatible(int slot, string expectedType, string expectedName, string encounteredType, string encounteredName) =>
        Incompatibility ??= new JournalCompatibilityException(slot, expectedType, expectedName, encounteredType, encounteredName);

    /// <summary>Set when the run goes over one of its <see cref="WorkflowLimits"/>.</summary>
    public WorkflowLimitExceededException? LimitExceeded { get; private set; }

    /// <summary>The first problem that ends the run whatever the script does.</summary>
    public Exception? Fatal => (Exception?)Incompatibility ?? LimitExceeded;

    private void EnsureSlotAvailable()
    {
        if (_settings.Limits.MaxJournalEntries is { } max && NewJournal.Count >= max)
        {
            throw LimitExceeded ??= new WorkflowLimitExceededException(
                $"The workflow went over its limit of {max} journal entries. Use continueAsNew() to start a fresh journal for long loops.");
        }
    }

    /// <summary>
    /// The arguments, results and errors held so far. The saved state adds names and times to them,
    /// so a run this stops could never have been saved.
    /// </summary>
    private long _storedBytes;

    private static long Utf8Bytes(string? text) => text is null ? 0 : System.Text.Encoding.UTF8.GetByteCount(text);

    /// <summary>
    /// Journals a step's outcome. False if that takes the run over its state limit: checked here as well
    /// as on suspending, because a run that never suspends would otherwise hold results without limit.
    /// </summary>
    private bool Record(int slot, JournalEntry entry)
    {
        if (!Fits(entry)) return false;
        NewJournal[slot] = entry;
        return true;
    }

    /// <summary>Counts what an entry stores. False if that takes the run over its state limit, which ends the run.</summary>
    private bool Fits(JournalEntry entry)
    {
        _storedBytes += Utf8Bytes(entry.ResultJson) + Utf8Bytes(entry.Error);
        if (_settings.Limits.MaxStateBytes is { } max && _storedBytes > max)
        {
            LimitExceeded ??= new WorkflowLimitExceededException(
                $"The workflow's results are {_storedBytes} bytes, over its state limit of {max}. Keep step results small, or use continueAsNew() to start a fresh journal.");
            return false;
        }

        return true;
    }

    /// <summary>Called once nothing recorded is left to deliver and the script is idle.</summary>
    public void GoLive() => _live = true;

    public bool HasInflightSteps => _inflight.Count > 0;

    /// <summary>Whether any step implementation was started in this run.</summary>
    public bool RanSteps { get; private set; }

    public IReadOnlyList<SuspensionInfo> PendingSuspensions => _pending.Values.ToList();

    public bool IsContinuedAsNew { get; private set; }
    public object?[]? ContinueAsNewArgs { get; private set; }

    public void SignalContinueAsNew(object?[] args)
    {
        if (IsContinuedAsNew) return;
        IsContinuedAsNew = true;
        ContinueAsNewArgs = args;
    }

    public ClrFunction CreateSuspendFunction(string name) =>
        new(_engine, name, (_, args) => HandleSuspend(name, args));

    public ClrFunction CreateStepFunction(string name) =>
        new(_engine, name, (_, args) => HandleStep(name, args));

    private JsValue HandleSuspend(string name, JsValue[] args)
    {
        // After continueAsNew, nothing else may be scheduled, even if the script caught the signal.
        if (IsContinuedAsNew) throw new ContinueAsNewSignal();
        // Before taking a slot: arguments that can't be converted throw an error the script
        // can catch, and a slot without a journal entry would shift every later one.
        var clrArgs = ArgumentConverter.Convert(_engine, _engineOptions, args);
        var eventNames = ReadEventNames(name, clrArgs);
        var slot = _nextSlot++;

        if (slot < _journal.Count)
        {
            var entry = _journal[slot];
            // The call failed the first time, so it fails the same way now whatever the callback would say.
            if (entry.Type == JournalEntry.SuspendErrorType && NameMatches(entry, name)) throw TypeError(entry.Error ?? "");
            if (entry.Type != JournalEntry.SuspendType || !NameMatches(entry, name))
            {
                throw Incompatible(slot, entry.Type, entry.Name, "suspend", name);
            }

            if (entry.IsPending)
            {
                // Still waiting: keep the original resume time instead of recomputing it.
                _pending[slot] = new SuspensionInfo(name, clrArgs, entry.ResumeAt, eventNames: entry.EventNames, id: slot);
            }

            return Register(slot);
        }

        EnsureLive(slot, "suspend", name);
        EnsureSlotAvailable();

        DateTimeOffset? resumeAt = null;
        if (!_dryRun && _settings.SuspendFunctions.TryGetValue(name, out var callback) && callback != null)
        {
            try
            {
                resumeAt = callback(clrArgs);
            }
            catch (Exception ex) when (ex is ArgumentException or FormatException or IndexOutOfRangeException or InvalidCastException or OverflowException)
            {
                // Bad arguments to a suspend function, e.g. sleep('5 minutes'): an error the script can catch.
                // Journaled, so the call keeps its slot and replay doesn't ask the callback again.
                var message = $"{DisplaySuspendName(name)}: {(ex is IndexOutOfRangeException ? "missing argument" : ex.Message)}";
                var failed = new JournalEntry(JournalEntry.SuspendErrorType, name, null, error: message);
                if (!Fits(failed)) throw LimitExceeded!;
                NewJournal.Add(failed);
                throw TypeError(message);
            }
        }

        NewJournal.Add(new JournalEntry(JournalEntry.SuspendType, name, null, resumeAt: resumeAt, eventNames: eventNames));
        _pending[slot] = new SuspensionInfo(name, clrArgs, resumeAt, eventNames: eventNames, id: slot);
        return Register(slot);
    }

    private JavaScriptException TypeError(string message) =>
        new(_engine.Intrinsics.TypeError.Construct([message], _engine.Intrinsics.TypeError));

    private JsValue HandleStep(string name, JsValue[] args)
    {
        if (IsContinuedAsNew) throw new ContinueAsNewSignal();
        var clrArgs = ArgumentConverter.Convert(_engine, _engineOptions, args);
        var slot = _nextSlot++;

        if (slot < _journal.Count)
        {
            var entry = _journal[slot];

            // Version 2 didn't record durable retries: the retried step's slot was upgraded
            // to a resumed suspend with no name. Run the step instead of delivering the value.
            if (entry.Type == JournalEntry.SuspendType && entry.Name.Length == 0 && slot == _journal.Count - 1)
            {
                _legacyRetrySlots.Add(slot);
                var legacyPromise = Register(slot);
                if (!entry.IsPending)
                {
                    NewJournal[slot] = new JournalEntry(JournalEntry.StepType, name, null);
                    StartStep(slot, name, clrArgs);
                }

                return legacyPromise;
            }

            var isStepEntry = entry.Type is JournalEntry.StepType or JournalEntry.StepErrorType or JournalEntry.RetryType;
            if (!isStepEntry || !NameMatches(entry, name))
            {
                throw Incompatible(slot, entry.Type, entry.Name, "step", name);
            }

            if (entry.Type == JournalEntry.RetryType)
            {
                // A parked retry that this resume didn't target: stay suspended on it.
                _pending[slot] = new SuspensionInfo(name, clrArgs, entry.ResumeAt, isRetry: true, id: slot, attempt: entry.Attempt);
                return Register(slot);
            }

            var promise = Register(slot);
            if (entry.IsPending)
            {
                // A retry that this resume targeted: run the step again.
                if (entry.Name.Length == 0)
                {
                    NewJournal[slot] = new JournalEntry(JournalEntry.StepType, name, null, attempt: entry.Attempt);
                }

                StartStep(slot, name, clrArgs);
            }

            return promise;
        }

        EnsureLive(slot, "step", name);
        EnsureSlotAvailable();

        if (!_settings.StepFunctions.ContainsKey(name) && !_settings.AsyncStepFunctions.ContainsKey(name))
        {
            throw new InvalidOperationException($"Step function '{name}' has no registered implementation.");
        }

        NewJournal.Add(new JournalEntry(JournalEntry.StepType, name, null));
        var result = Register(slot);
        StartStep(slot, name, clrArgs);
        return result;
    }

    // A new slot while recorded results are still being replayed means the script
    // scheduled something it didn't schedule the first time.
    private void EnsureLive(int slot, string type, string name)
    {
        // Version 2 recorded only the first of several pending suspensions; the others
        // were scheduled again on resume. Allow that on the first resume of such a state.
        if (HasRecordedResults && !_legacyJournal)
        {
            throw Incompatible(slot, JournalCompatibilityException.None, "", type, name);
        }
    }

    // Version 2 journals don't record a name for the slot being resumed.
    private static bool NameMatches(JournalEntry entry, string name) =>
        entry.Name.Length == 0 || string.Equals(entry.Name, name, StringComparison.Ordinal);

    private JsValue Register(int slot)
    {
        var promise = _engine.Advanced.RegisterPromise();
        _promises[slot] = promise;
        return promise.Promise;
    }

    private IReadOnlyList<string>? ReadEventNames(string name, object?[] clrArgs)
    {
        try
        {
            return ExtractEventNames(name, clrArgs);
        }
        catch (ArgumentException ex)
        {
            throw TypeError($"waitForEvent: {ex.Message}");
        }
    }

    private static IReadOnlyList<string>? ExtractEventNames(string name, object?[] clrArgs)
    {
        if (name != WaitForEventSuspendName || clrArgs.Length == 0 || clrArgs[0] is null) return null;

        var list = new List<string>();
        foreach (var item in clrArgs[0] is System.Collections.IEnumerable e and not string ? e.Cast<object?>() : [clrArgs[0]])
        {
            if (item is not string s || s.Length == 0)
                throw new ArgumentException("event names must be non-empty strings.");
            list.Add(s);
        }

        if (list.Count == 0) throw new ArgumentException("waitForEvent needs at least one event name.");
        return list;
    }

    private void StartStep(int slot, string name, object?[] clrArgs)
    {
        // A replay check never runs side effects: the step stays pending.
        if (_dryRun) return;
        RanSteps = true;

        Func<object?[], CancellationToken, ValueTask<object?>> impl;
        if (_settings.StepFunctions.TryGetValue(name, out var syncImpl))
        {
            impl = (a, _) => StepTasks.Unwrap(syncImpl(a));
        }
        else if (_settings.AsyncStepFunctions.TryGetValue(name, out var asyncImpl))
        {
            impl = (a, ct) => new ValueTask<object?>(asyncImpl(a, ct));
        }
        else
        {
            throw new InvalidOperationException($"Step function '{name}' has no registered implementation.");
        }

        var policy = ResolvePolicy(name);
        // Synchronous implementations run to completion here, on the engine's thread.
        // Asynchronous ones run until their first await and then continue concurrently.
        var context = new StepContext(_runId, name, slot, NewJournal[slot].Attempt + 1, _metadata);
        _inflight[slot] = RunStepAsync(impl, clrArgs, policy, context, _stepCancellation.Token);
        _inflightArgs[slot] = clrArgs;
    }

    private static async Task<StepOutcome> RunStepAsync(
        Func<object?[], CancellationToken, ValueTask<object?>> impl,
        object?[] args,
        IResiliencePolicy? policy,
        StepContext context,
        CancellationToken cancellationToken)
    {
        // Flows into the implementation and whatever it awaits; doesn't leak to the caller.
        StepContext.Current = context;
        RetryableStepException? retry = null;
        try
        {
            object? result;
            if (policy is not null)
            {
                // Catch RetryableStepException inside the delegate so it escapes any
                // policy without in-process retries, whatever the policy's configuration.
                result = await policy.ExecuteAsync<object?>(
                    async ct =>
                    {
                        try
                        {
                            return await impl(args, ct).ConfigureAwait(false);
                        }
                        catch (RetryableStepException rex)
                        {
                            retry = rex;
                            return null;
                        }
                    },
                    cancellationToken).ConfigureAwait(false);
            }
            else
            {
                result = await impl(args, cancellationToken).ConfigureAwait(false);
            }

            return retry is not null ? StepOutcome.Retry(retry) : StepOutcome.Success(result);
        }
        catch (RetryableStepException rex)
        {
            return StepOutcome.Retry(rex);
        }
        catch (AggregateException aex) when (aex.InnerException is RetryableStepException rex)
        {
            return StepOutcome.Retry(rex);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            // The run was cancelled: surface it instead of journaling a step failure.
            throw;
        }
        catch (AggregateException aex) when (aex.InnerException is not null)
        {
            return StepOutcome.Failure(aex.InnerException);
        }
        catch (Exception ex)
        {
            return StepOutcome.Failure(ex);
        }
    }

    private IResiliencePolicy? ResolvePolicy(string name)
    {
        if (!_settings.StepPolicies.TryGetValue(name, out var binding)) return null;
        if (binding.Policy is not null) return binding.Policy;
        if (binding.PolicyName is null) return null;
        if (_settings.PolicyProvider is null)
            throw new InvalidOperationException(
                $"Step '{name}' uses resilience policy '{binding.PolicyName}', but no IResiliencePolicyProvider is configured. Call UseResiliencePolicyProvider().");
        return _settings.PolicyProvider.GetPolicy(binding.PolicyName);
    }

    /// <summary>
    /// Deliver the next result recorded in the journal. Returns false once replay is done.
    /// </summary>
    public bool TryDeliverRecorded()
    {
        while (HasRecordedResults && _legacyRetrySlots.Contains(_deliveryOrder[_nextDelivery]))
        {
            _nextDelivery++;
        }

        if (!HasRecordedResults) return false;

        var slot = _deliveryOrder[_nextDelivery];
        var entry = _journal[slot];
        if (!_promises.TryGetValue(slot, out var promise))
        {
            throw Incompatible(slot, entry.Type, entry.Name, JournalCompatibilityException.None, "");
        }

        _nextDelivery++;
        if (entry.AtMs is { } at) NowMs = at;
        // The result this resume delivers is new: what the script does with it is live.
        if (slot == _resumedSlot) _live = true;

        if (entry.Type == JournalEntry.StepErrorType)
        {
            Settle(promise, CreateJsError(entry.Error ?? "Step failed", entry.Code, entry.Name), rejected: true);
        }
        else
        {
            Settle(promise, entry.ResultJson is null
                ? JsValue.Undefined
                : WorkflowEngine.ParseJsonToJsValue(_engine, entry.ResultJson), rejected: false);
        }

        return true;
    }

    /// <summary>
    /// Resolve or reject a script promise. Settling it runs the script's continuation right
    /// away, on the calling thread, so the interpreter limits are reset here first: each
    /// activation gets its own budget, and Jint's memory limit, which only measures on the
    /// thread its constraints were last reset on, measures the thread the script runs on.
    /// </summary>
    private void Settle(ManualPromise promise, JsValue value, bool rejected)
    {
        _engine.Constraints.Reset();
        if (rejected) promise.Reject(value);
        else promise.Resolve(value);
    }

    /// <summary>
    /// Wait for a running step to finish and deliver its result. When several have
    /// finished, the lowest slot goes first.
    /// </summary>
    public async Task DeliverNextLiveAsync()
    {
        var slot = FirstCompleted();
        if (slot is null)
        {
            await Task.WhenAny(_inflight.Values).WaitAsync(_cancellationToken).ConfigureAwait(false);
            slot = FirstCompleted();
        }

        var task = _inflight[slot!.Value];
        var args = _inflightArgs[slot.Value];
        _inflight.Remove(slot.Value);
        _inflightArgs.Remove(slot.Value);

        // Rethrows cancellation of the run.
        var outcome = await task.ConfigureAwait(false);
        Deliver(slot.Value, args, outcome);
    }

    private int? FirstCompleted()
    {
        int? first = null;
        foreach (var (slot, task) in _inflight)
        {
            if (task.IsCompleted && (first is null || slot < first)) first = slot;
        }

        return first;
    }

    private void Deliver(int slot, object?[] args, StepOutcome outcome)
    {
        var name = NewJournal[slot].Name;
        var previousAttempts = NewJournal[slot].Attempt;
        var now = _timeProvider.GetUtcNow();

        if (outcome.RetryException is { } rex)
        {
            // Park the step. Its promise stays pending until a resume re-runs it.
            var resumeAt = now.Add(rex.RetryAfter);
            var attempt = previousAttempts + 1;
            NewJournal[slot] = new JournalEntry(JournalEntry.RetryType, name, null, resumeAt: resumeAt, attempt: attempt);
            _pending[slot] = new SuspensionInfo(name, args, resumeAt, isRetry: true, id: slot, attempt: attempt);
            return;
        }

        var promise = _promises[slot];
        NowMs = now.ToUnixTimeMilliseconds();

        void Fail(string message, string? code)
        {
            if (!Record(slot, new JournalEntry(JournalEntry.StepErrorType, name, null, _nextSeq++, NowMs, attempt: previousAttempts, error: message, code: code))) return;
            Settle(promise, CreateJsError(message, code, name), rejected: true);
        }

        if (outcome.Exception is { } ex)
        {
            if (ex is StepException sex)
            {
                Fail(sex.Message, sex.Code);
            }
            else
            {
                // The message is journaled and shown to the script; let the host replace it.
                string message;
                try
                {
                    message = _settings.ErrorMessage?.Invoke(DisplayName(name), ex) ?? ex.Message;
                }
                catch (Exception filterEx)
                {
                    message = $"Step '{DisplayName(name)}' failed. (The error message callback threw {filterEx.GetType().Name}.)";
                }

                Fail(message, null);
            }

            return;
        }

        string? resultJson;
        try
        {
            // Serialize in an engine the script can't touch, so changes to its built-ins
            // (e.g. Object.prototype.toJSON) can't alter what is journaled.
            _serializer ??= new Engine(o => o.AddObjectConverter(new StepResultConverter()));
            var value = outcome.Result is null ? JsValue.Null : JsValue.FromObject(_serializer, outcome.Result);
            resultJson = WorkflowEngine.JsValueToJson(_serializer, value);
        }
        catch (Exception jex) when (jex is not OperationCanceledException)
        {
            // The step ran but its result can't be journaled (e.g. a cyclic object, or a
            // property getter that throws).
            // Record a failure so replay doesn't silently re-run the side effect.
            Fail($"Step '{DisplayName(name)}' returned a value that can't be serialized to JSON: {jex.Message}", "RESULT_NOT_SERIALIZABLE");
            return;
        }

        if (_settings.Limits.MaxResultBytes is { } maxBytes && resultJson is not null
            && System.Text.Encoding.UTF8.GetByteCount(resultJson) > maxBytes)
        {
            Fail(name == FetchStepName
                    ? $"fetch: the response is more than the {maxBytes}-byte result limit once stored (WorkflowLimits.MaxResultBytes)."
                    : $"Step '{name}' returned more than the {maxBytes}-byte result limit.",
                "RESULT_TOO_LARGE");
            return;
        }

        if (!Record(slot, new JournalEntry(JournalEntry.StepType, name, resultJson, _nextSeq++, NowMs, attempt: previousAttempts))) return;
        // Resolve with the parsed JSON, not the CLR object, so the first run sees
        // exactly what replay will see.
        Settle(promise, resultJson is null ? JsValue.Undefined : WorkflowEngine.ParseJsonToJsValue(_engine, resultJson), rejected: false);
    }

    /// <summary>
    /// Every pending slot from the journal must be scheduled again by the time the
    /// script is idle; otherwise the script no longer matches the journal.
    /// </summary>
    public void EnsurePendingSlotsScheduled()
    {
        if (_nextSlot < _journal.Count)
        {
            var entry = _journal[_nextSlot];
            throw Incompatible(_nextSlot, entry.Type, entry.Name, JournalCompatibilityException.None, "");
        }
    }

    /// <summary>
    /// A script that finishes must have used everything the journal recorded: the state was saved
    /// while the script was still waiting, so finishing earlier means the script changed.
    /// </summary>
    public void EnsureFullyReplayed()
    {
        for (var i = _nextDelivery; i < _deliveryOrder.Length; i++)
        {
            var slot = _deliveryOrder[i];
            if (_legacyRetrySlots.Contains(slot)) continue;
            throw Incompatible(slot, _journal[slot].Type, _journal[slot].Name, JournalCompatibilityException.None, "");
        }

        EnsurePendingSlotsScheduled();
    }

    /// <summary>
    /// Cancel and wait for steps the script started but no longer needs (e.g. the loser
    /// of a <c>Promise.race</c>), so none keep running after the run returns.
    /// </summary>
    public async Task DrainAsync()
    {
        try
        {
            if (_inflight.Count == 0) return;
            // Abandoned steps are cancelled; wait for them to stop. Their results are discarded.
            await _stepCancellation.CancelAsync().ConfigureAwait(false);
            try
            {
                await Task.WhenAll(_inflight.Values).ConfigureAwait(false);
            }
            catch
            {
                // Abandoned steps' failures and cancellations don't matter.
            }

            _inflight.Clear();
            _inflightArgs.Clear();
        }
        finally
        {
            _stepCancellation.Dispose();
        }
    }

    private static string DisplaySuspendName(string name) => name == WaitForEventSuspendName ? "waitForEvent" : name;

    /// <summary>The name scripts and hosts see for a step: <c>fetch</c> rather than its internal step.</summary>
    internal static string DisplayName(string step) => step == FetchStepName ? "fetch" : step;

    /// <summary>
    /// Build a JavaScript <c>Error</c> from the engine's intrinsics, so script code
    /// that reassigns the global <c>Error</c> can't change what steps throw. It has
    /// <c>name</c> "StepError", <c>step</c> (the step name), and <c>code</c> when set.
    /// </summary>
    private JsValue CreateJsError(string message, string? code, string step)
    {
        var error = _engine.Intrinsics.Error.Construct([message], _engine.Intrinsics.Error);
        // Own data properties: assignment would run setters a script defined on Error.prototype.
        static void Define(Jint.Native.Object.ObjectInstance o, string key, string value) =>
            o.DefineOwnProperty(key, new Jint.Runtime.Descriptors.PropertyDescriptor(value, Jint.Runtime.Descriptors.PropertyFlag.ConfigurableEnumerableWritable));
        Define(error, "name", "StepError");
        Define(error, "step", DisplayName(step));
        if (code is not null) Define(error, "code", code);
        return error;
    }

    private readonly record struct StepOutcome(object? Result, Exception? Exception, RetryableStepException? RetryException)
    {
        public static StepOutcome Success(object? result) => new(result, null, null);
        public static StepOutcome Failure(Exception ex) => new(null, ex, null);
        public static StepOutcome Retry(RetryableStepException rex) => new(null, null, rex);
    }
}

/// <summary>Everything a run needs from the <see cref="WorkflowEngine"/> configuration.</summary>
internal sealed record RunSettings(
    Dictionary<string, Func<object?[], object?>> StepFunctions,
    Dictionary<string, Func<object?[], CancellationToken, Task<object?>>> AsyncStepFunctions,
    Dictionary<string, Func<object?[], DateTimeOffset?>?> SuspendFunctions,
    Dictionary<string, StepPolicyBinding> StepPolicies,
    IResiliencePolicyProvider? PolicyProvider,
    TimeProvider TimeProvider,
    WorkflowLimits Limits,
    Func<string, Exception, string>? ErrorMessage);

/// <summary>Stops the script when it calls <c>continueAsNew</c>.</summary>
internal sealed class ContinueAsNewSignal() : Exception("continueAsNew() was called.");
