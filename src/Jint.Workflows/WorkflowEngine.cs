using System.Text.Json;
using Foundatio.Resilience;
using Jint.Native;
using Jint.Runtime.Interop;
using Jint.Workflows.Fetch;

namespace Jint.Workflows;

/// <summary>
/// Executes JavaScript workflows that can be suspended at registered suspend functions
/// and resumed later, potentially in a different process. Uses deterministic replay
/// with a journal of completed operations.
/// </summary>
public sealed class WorkflowEngine
{
    private readonly Action<Options>? _configure;
    private readonly Action<Engine>? _setup;
    private readonly Action<Engine>? _postSetup;
    private readonly TimeProvider _timeProvider;
    private readonly Dictionary<string, Func<object?[], DateTimeOffset?>?> _suspendFunctions = new();
    private readonly Dictionary<string, Func<object?[], object?>> _stepFunctions = new();
    private readonly Dictionary<string, Func<object?[], CancellationToken, Task<object?>>> _asyncStepFunctions = new();
    private readonly Dictionary<string, StepPolicyBinding> _stepPolicies = new();
    private readonly List<Action<Engine>> _engineSetupActions = new();
    private IResiliencePolicyProvider? _policyProvider;
    private WorkflowLimits _limits = WorkflowLimits.Default;
    private Func<string, Exception, string>? _errorMessage;
    private JsonSerializerOptions _hostJson = HostJson.Default;
    private string? _script;
    private string? _entryPoint;
    private readonly AsyncLocal<WorkflowTracker?> _currentTracker = new();

    /// <summary>
    /// Whether the currently executing workflow is replaying its journal (pre-suspension history).
    /// Returns <c>false</c> outside of execution or when no workflow is in flight.
    /// </summary>
    public bool IsReplaying => _currentTracker.Value?.IsReplaying ?? false;

    /// <param name="configure">Optional engine configuration (timeouts, CLR access, etc.).</param>
    /// <param name="setup">Optional per-execution engine setup. Runs before suspend/step functions are installed.</param>
    /// <param name="postSetup">Optional callback that runs after all internal functions (suspend and step functions, <c>continueAsNew</c>)
    /// are installed but before the script executes. Use this to register wrapper objects that
    /// reference suspend functions.</param>
    /// <param name="timeProvider">Optional time provider for testing. Defaults to <see cref="TimeProvider.System"/>.</param>
    public WorkflowEngine(Action<Options>? configure = null, Action<Engine>? setup = null, Action<Engine>? postSetup = null, TimeProvider? timeProvider = null)
    {
        _configure = configure;
        _setup = setup;
        _postSetup = postSetup;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    /// <summary>
    /// Set the JavaScript source and entry function for this workflow engine.
    /// </summary>
    public WorkflowEngine SetScript(string script, string entryPoint)
    {
        _script = script;
        _entryPoint = entryPoint;
        return this;
    }

    /// <summary>
    /// Evaluate JavaScript code on each fresh engine before the workflow script runs.
    /// Use this to load library scripts, define helper functions, etc.
    /// Called in order after the constructor's <c>setup</c> callback.
    /// </summary>
    public WorkflowEngine Execute(string code)
    {
        _engineSetupActions.Add(engine => engine.Evaluate(code));
        return this;
    }

    /// <summary>
    /// Set a global value on each fresh engine before the workflow script runs.
    /// Use this to inject .NET objects, functions, or constants into the script environment.
    /// Called in order after the constructor's <c>setup</c> callback.
    /// </summary>
    public WorkflowEngine SetValue(string name, object value)
    {
        _engineSetupActions.Add(engine => engine.SetValue(name, value));
        return this;
    }

    /// <summary>
    /// Register a function that pauses workflow execution when <c>await</c>ed.
    /// </summary>
    /// <param name="name">The JavaScript function name.</param>
    /// <param name="computeResumeAt">
    /// Optional callback that receives the CLR-converted arguments and returns a
    /// <see cref="DateTimeOffset"/> at which the workflow should be automatically resumed.
    /// Return <c>null</c> for event-driven suspensions with no timeout.
    /// </param>
    public void RegisterSuspendFunction(string name, Func<object?[], DateTimeOffset?>? computeResumeAt = null)
    {
        _suspendFunctions[name] = computeResumeAt;
    }

    /// <summary>
    /// Register a synchronous step function that journals its result.
    /// On replay, the cached result is returned without re-executing.
    /// </summary>
    public void RegisterStepFunction(string name, Func<object?[], object?> implementation)
    {
        _stepFunctions[name] = implementation;
        _asyncStepFunctions.Remove(name);
        _stepPolicies.Remove(name);
    }

    /// <summary>
    /// Register a synchronous step function with an in-process resilience policy
    /// (Foundatio.Resilience). Retries happen within a single step execution — if the
    /// policy exhausts attempts, the step's failure is journaled.
    /// <para>
    /// For retries that should survive process restarts, throw
    /// <see cref="RetryableStepException"/> from the implementation instead —
    /// it bypasses the policy and suspends the workflow with <c>ResumeAt</c>.
    /// </para>
    /// </summary>
    public void RegisterStepFunction(string name, Func<object?[], object?> implementation, IResiliencePolicy policy)
    {
        ArgumentNullException.ThrowIfNull(policy);
        _stepFunctions[name] = implementation;
        _asyncStepFunctions.Remove(name);
        _stepPolicies[name] = new StepPolicyBinding(policy, null);
    }

    /// <summary>
    /// Register a synchronous step function that resolves its resilience policy
    /// from the configured <see cref="IResiliencePolicyProvider"/> at execution time.
    /// Call <see cref="UseResiliencePolicyProvider"/> to supply the provider.
    /// </summary>
    public void RegisterStepFunction(string name, Func<object?[], object?> implementation, string policyName)
    {
        ArgumentException.ThrowIfNullOrEmpty(policyName);
        _stepFunctions[name] = implementation;
        _asyncStepFunctions.Remove(name);
        _stepPolicies[name] = new StepPolicyBinding(null, policyName);
    }

    /// <summary>
    /// Register an async step function that journals its result.
    /// On replay, the cached result is returned without re-executing.
    /// Receives a <see cref="CancellationToken"/> for cooperative cancellation.
    /// </summary>
    public void RegisterStepFunction(string name, Func<object?[], CancellationToken, Task<object?>> implementation)
    {
        _asyncStepFunctions[name] = implementation;
        _stepFunctions.Remove(name);
        _stepPolicies.Remove(name);
    }

    /// <summary>
    /// Register an async step function with an in-process resilience policy
    /// (Foundatio.Resilience). See the sync overload for retry semantics.
    /// </summary>
    public void RegisterStepFunction(string name, Func<object?[], CancellationToken, Task<object?>> implementation, IResiliencePolicy policy)
    {
        ArgumentNullException.ThrowIfNull(policy);
        _asyncStepFunctions[name] = implementation;
        _stepFunctions.Remove(name);
        _stepPolicies[name] = new StepPolicyBinding(policy, null);
    }

    /// <summary>
    /// Register an async step function that resolves its resilience policy
    /// from the configured <see cref="IResiliencePolicyProvider"/> at execution time.
    /// </summary>
    public void RegisterStepFunction(string name, Func<object?[], CancellationToken, Task<object?>> implementation, string policyName)
    {
        ArgumentException.ThrowIfNullOrEmpty(policyName);
        _asyncStepFunctions[name] = implementation;
        _stepFunctions.Remove(name);
        _stepPolicies[name] = new StepPolicyBinding(null, policyName);
    }

    /// <summary>
    /// Bound how much a workflow can store: journal entries, result size, and state size.
    /// <see cref="WorkflowLimits.Default"/> applies unless you call this.
    /// </summary>
    public WorkflowEngine UseLimits(WorkflowLimits limits)
    {
        ArgumentNullException.ThrowIfNull(limits);
        _limits = limits;
        return this;
    }

    /// <summary>
    /// Choose the message a script sees when a step throws. The callback gets the step
    /// name and the exception, and returns the message, which is also journaled. Use it
    /// to log the real exception and hide internal details from scripts you don't trust.
    /// <see cref="StepException"/> messages are meant for scripts and skip the callback.
    /// </summary>
    public WorkflowEngine UseStepErrorMessages(Func<string, Exception, string> toScriptMessage)
    {
        ArgumentNullException.ThrowIfNull(toScriptMessage);
        _errorMessage = toScriptMessage;
        return this;
    }

    /// <summary>
    /// Choose how host values become JSON: workflow arguments, resume values and event
    /// payloads. Primitives, dictionaries, arrays and <c>System.Text.Json</c> DOM values
    /// always work. Other types use reflection, unless the app turns it off (trimmed or
    /// Native AOT apps); there, pass options whose <c>TypeInfoResolver</c> is your
    /// <c>JsonSerializerContext</c>. The options' naming policy and converters apply too.
    /// </summary>
    public WorkflowEngine UseJsonSerializerOptions(JsonSerializerOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        _hostJson = HostJson.Create(options);
        return this;
    }

    private RunSettings Settings() => new(
        _stepFunctions, _asyncStepFunctions, _suspendFunctions, _stepPolicies,
        _policyProvider, _timeProvider, _limits, _errorMessage);

    /// <summary>
    /// Supply a resilience policy provider used to resolve step policies registered by name.
    /// </summary>
    public WorkflowEngine UseResiliencePolicyProvider(IResiliencePolicyProvider provider)
    {
        ArgumentNullException.ThrowIfNull(provider);
        _policyProvider = provider;
        return this;
    }

    /// <summary>
    /// Register a <c>waitForEvent(nameOrNames, { timeout })</c> function for
    /// named external-event suspensions. Pass either a single string or an
    /// array of names; the workflow suspends until the caller invokes
    /// <c>RaiseEvent</c> or <c>TimeoutEvent</c>.
    /// <para>
    /// Single-event form returns the payload directly. Multi-event form
    /// returns <c>{ name, payload }</c> so the script can branch on which
    /// event fired.
    /// </para>
    /// <para>
    /// Resume with <c>RaiseEvent(...)</c> to deliver an event, or <c>TimeoutEvent(...)</c>
    /// to cause the script's <c>waitForEvent</c> to throw a <c>TimeoutError</c>.
    /// </para>
    /// </summary>
    public WorkflowEngine EnableExternalEvents()
    {
        RegisterSuspendFunction(WorkflowTracker.WaitForEventSuspendName, args =>
        {
            if (args.Length > 1 && args[1] is not null and not "")
            {
                return DurationParser.Parse(args[1], _timeProvider);
            }

            return null;
        });

        Execute(ExternalEventsPolyfill.Source);
        return this;
    }

    /// <summary>
    /// Register a browser-compatible <c>fetch</c> function. Workflows that don't
    /// call this method cannot make HTTP calls — <c>fetch</c> is undefined.
    /// <para>
    /// Internally registers a journaled async step (<c>__wf_fetch_internal</c>) and
    /// injects a JS polyfill that wraps the step result in a <c>Response</c>-like
    /// object with <c>.json()</c>, <c>.text()</c>, and <c>.clone()</c> methods.
    /// </para>
    /// </summary>
    public WorkflowEngine EnableFetch(Action<FetchBuilder> configure)
    {
        ArgumentNullException.ThrowIfNull(configure);

        var builder = new FetchBuilder();
        configure(builder);

        // Eager validation: throws here if no client or host policy was configured.
        builder.Validate();

        // FetchStep applies the builder's policy itself, so blocked requests aren't retried.
        RegisterStepFunction(WorkflowTracker.FetchStepName, (args, ct) => FetchStep.ExecuteAsync(builder, args, ct));

        Execute(FetchPolyfill.Source);
        return this;
    }

    // ---- Running workflows -------------------------------------------------------
    //
    // Run/Resume use the script set with SetScript(). RunWorkflow/ResumeWorkflow take
    // the script explicitly. Every method has an async form; the sync forms block on it.

    /// <summary>
    /// Start a new workflow using the script set via <see cref="SetScript"/>.
    /// Arguments are serialized to JSON and persisted in the state.
    /// </summary>
    public WorkflowResult Run(params object?[] args) => Wait(() => RunAsync(args));

    /// <inheritdoc cref="RunAsync(WorkflowRunOptions, object?[])" />
    public WorkflowResult Run(WorkflowRunOptions options, params object?[] args) => Wait(() => RunAsync(options, args));

    /// <inheritdoc cref="Run(object?[])" />
    public Task<WorkflowResult> RunAsync(params object?[] args) => RunAsync(WorkflowRunOptions.Default, args);

    /// <summary>
    /// Start a new workflow using the script set via <see cref="SetScript"/>, with options
    /// such as <see cref="WorkflowRunOptions.CancellationToken"/> or <see cref="WorkflowRunOptions.LiveArgs"/>.
    /// </summary>
    public Task<WorkflowResult> RunAsync(WorkflowRunOptions options, params object?[] args)
    {
        var (script, entryPoint) = RequireScript();
        return RunWorkflowAsync(script, entryPoint, options, args);
    }

    /// <summary>
    /// Resume a suspended workflow using the script set via <see cref="SetScript"/>.
    /// Resolves a pending suspension with <paramref name="resumeValue"/>: the one given by
    /// <see cref="WorkflowRunOptions.SuspensionId"/>, else (without a value) the timer due
    /// soonest, else the first one waiting for input. Event waits take
    /// <c>RaiseEvent</c>/<c>TimeoutEvent</c>; resuming a timed event wait without a value
    /// times it out. A state produced by <c>continueAsNew</c> has
    /// nothing pending; resuming it starts the new run.
    /// </summary>
    public WorkflowResult Resume(WorkflowState state, object? resumeValue = null, WorkflowRunOptions? options = null) =>
        Wait(() => ResumeAsync(state, resumeValue, options));

    /// <inheritdoc cref="Resume" />
    public Task<WorkflowResult> ResumeAsync(WorkflowState state, object? resumeValue = null, WorkflowRunOptions? options = null) =>
        ResumeWorkflowAsync(RequireScript().Script, state, resumeValue, options);

    /// <summary>
    /// Start a new workflow by executing the given script's async entry function.
    /// Arguments are serialized to JSON and persisted in the state.
    /// </summary>
    public WorkflowResult RunWorkflow(string script, string entryPoint, params object?[] args) =>
        Wait(() => RunWorkflowAsync(script, entryPoint, WorkflowRunOptions.Default, args));

    /// <inheritdoc cref="RunWorkflowAsync(string, string, WorkflowRunOptions, object?[])" />
    public WorkflowResult RunWorkflow(string script, string entryPoint, WorkflowRunOptions options, params object?[] args) =>
        Wait(() => RunWorkflowAsync(script, entryPoint, options, args));

    /// <inheritdoc cref="RunWorkflow(string, string, object?[])" />
    public Task<WorkflowResult> RunWorkflowAsync(string script, string entryPoint, params object?[] args) =>
        RunWorkflowAsync(script, entryPoint, WorkflowRunOptions.Default, args);

    /// <summary>
    /// Start a new workflow by executing the given script's async entry function, with
    /// options such as <see cref="WorkflowRunOptions.CancellationToken"/> or <see cref="WorkflowRunOptions.LiveArgs"/>.
    /// </summary>
    public Task<WorkflowResult> RunWorkflowAsync(string script, string entryPoint, WorkflowRunOptions options, params object?[] args)
    {
        ArgumentNullException.ThrowIfNull(script);
        ArgumentException.ThrowIfNullOrEmpty(entryPoint);
        ArgumentNullException.ThrowIfNull(options);
        args ??= [];
        foreach (var arg in args)
        {
            if (arg is CancellationToken or WorkflowRunOptions)
                throw new ArgumentException(
                    $"A {arg.GetType().Name} was passed as a workflow argument. Pass cancellation and other settings in WorkflowRunOptions, before the arguments.",
                    nameof(args));
        }

        if (options.LiveArgs is not null && args.Length > 0)
            throw new ArgumentException("Pass either JSON arguments or WorkflowRunOptions.LiveArgs, not both.", nameof(args));

        var state = new WorkflowState(
            entryPoint,
            options.LiveArgs is null ? HostJson.Serialize(args, _hostJson) : "[]",
            new List<JournalEntry>(),
            options.RunId ?? Guid.NewGuid().ToString("N"),
            _timeProvider.GetUtcNow().ToUnixTimeMilliseconds(),
            metadata: options.Metadata is null ? null : new Dictionary<string, string>(options.Metadata),
            usesLiveArgs: options.LiveArgs is not null);

        return ExecuteWorkflowAsync(script, state, options);
    }

    /// <summary>
    /// Resume a suspended workflow with an explicit script. See <see cref="Resume"/>.
    /// </summary>
    public WorkflowResult ResumeWorkflow(string script, WorkflowState state, object? resumeValue = null, WorkflowRunOptions? options = null) =>
        Wait(() => ResumeWorkflowAsync(script, state, resumeValue, options));

    /// <inheritdoc cref="ResumeWorkflow" />
    public Task<WorkflowResult> ResumeWorkflowAsync(string script, WorkflowState state, object? resumeValue = null, WorkflowRunOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(script);
        ArgumentNullException.ThrowIfNull(state);
        if (resumeValue is WorkflowRunOptions or CancellationToken)
            throw new ArgumentException(
                "Options were passed as the resume value. Pass them by name: Resume(state, options: ...).", nameof(resumeValue));
        options ??= WorkflowRunOptions.Default;

        var journal = UpgradeJournal(state);
        var pending = PendingSlots(journal).ToList();
        if (pending.Count == 0)
        {
            // A continueAsNew state (or any state with nothing pending): start it.
            if (journal.Count > 0)
                throw new InvalidOperationException("The workflow state has no pending suspension to resume.");
            if (resumeValue is not null)
                throw new ArgumentException("The workflow state has no pending suspension to deliver a resume value to.", nameof(resumeValue));
            return ExecuteWorkflowAsync(script, CopyState(state, journal), options, legacyJournal: IsLegacy(state));
        }

        int slot;
        if (options.SuspensionId is { } id)
        {
            if (!pending.Contains(id))
                throw new ArgumentException($"Suspension {id} is not pending. Pending: {string.Join(", ", pending)}.", nameof(options));
            slot = id;
        }
        else
        {
            slot = DefaultResumeTarget(journal, pending, resumeValue);
        }

        if (journal[slot].Name == WorkflowTracker.WaitForEventSuspendName)
        {
            // Waking a timed event wait without a value is its timeout.
            if (resumeValue is null && journal[slot].ResumeAt is not null)
                return ResumeSlotAsync(script, state, journal, slot, HostJson.Timeout(), options);
            throw new InvalidOperationException(
                $"Suspension {slot} is a waitForEvent for {string.Join(", ", (journal[slot].EventNames ?? []).Select(n => $"'{n}'"))}. Use RaiseEvent or TimeoutEvent to resume it.");
        }

        if (journal[slot].Type == JournalEntry.RetryType && resumeValue is not null)
            throw new ArgumentException(
                $"Suspension {slot} is a retry of step '{journal[slot].Name}', which doesn't take a resume value. Pass SuspensionId to resume another suspension.",
                nameof(resumeValue));

        return ResumeSlotAsync(script, state, journal, slot, resumeValue, options);
    }

    // ---- External events ---------------------------------------------------------

    /// <summary>
    /// Resume a workflow suspended on <c>waitForEvent</c>, delivering a named event.
    /// The event goes to the newest pending <c>waitForEvent</c> that accepts the name.
    /// The script's <c>waitForEvent</c> returns the payload (single-event form) or
    /// <c>{ name, payload }</c> (multi-event form). Throws when no pending
    /// <c>waitForEvent</c> accepts <paramref name="eventName"/>.
    /// </summary>
    public WorkflowResult RaiseEvent(WorkflowState state, string eventName, object? payload = null, WorkflowRunOptions? options = null) =>
        Wait(() => RaiseEventAsync(state, eventName, payload, options));

    /// <inheritdoc cref="RaiseEvent(WorkflowState, string, object?, WorkflowRunOptions?)" />
    public Task<WorkflowResult> RaiseEventAsync(WorkflowState state, string eventName, object? payload = null, WorkflowRunOptions? options = null) =>
        RaiseEventAsync(RequireScript().Script, state, eventName, payload, options);

    /// <inheritdoc cref="RaiseEvent(WorkflowState, string, object?, WorkflowRunOptions?)" />
    public WorkflowResult RaiseEvent(string script, WorkflowState state, string eventName, object? payload = null, WorkflowRunOptions? options = null) =>
        Wait(() => RaiseEventAsync(script, state, eventName, payload, options));

    /// <inheritdoc cref="RaiseEvent(WorkflowState, string, object?, WorkflowRunOptions?)" />
    public Task<WorkflowResult> RaiseEventAsync(string script, WorkflowState state, string eventName, object? payload = null, WorkflowRunOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(script);
        ArgumentNullException.ThrowIfNull(state);
        ArgumentException.ThrowIfNullOrEmpty(eventName);

        var journal = UpgradeJournal(state);
        var slot = FindEventSlot(journal, options?.SuspensionId, e => e.EventNames?.Contains(eventName, StringComparer.Ordinal) == true);
        if (slot is null)
        {
            var waiting = state.PendingEventNames;
            throw new InvalidOperationException(waiting.Count == 0
                ? $"Can't raise event '{eventName}': the workflow isn't waiting for any event."
                : $"Can't raise event '{eventName}': the workflow is waiting for {string.Join(", ", waiting.Select(n => $"'{n}'"))}.");
        }

        return ResumeSlotAsync(script, state, journal, slot.Value, HostJson.Event(eventName, payload, _hostJson), options ?? WorkflowRunOptions.Default);
    }

    /// <summary>
    /// Resume a workflow suspended on <c>waitForEvent</c> with a timeout: the wait whose
    /// timeout is due soonest, else the newest wait (or <see cref="WorkflowRunOptions.SuspensionId"/>),
    /// throws a <c>TimeoutError</c>.
    /// </summary>
    public WorkflowResult TimeoutEvent(WorkflowState state, WorkflowRunOptions? options = null) =>
        Wait(() => TimeoutEventAsync(state, options));

    /// <inheritdoc cref="TimeoutEvent(WorkflowState, WorkflowRunOptions?)" />
    public Task<WorkflowResult> TimeoutEventAsync(WorkflowState state, WorkflowRunOptions? options = null) =>
        TimeoutEventAsync(RequireScript().Script, state, options);

    /// <inheritdoc cref="TimeoutEvent(WorkflowState, WorkflowRunOptions?)" />
    public WorkflowResult TimeoutEvent(string script, WorkflowState state, WorkflowRunOptions? options = null) =>
        Wait(() => TimeoutEventAsync(script, state, options));

    /// <inheritdoc cref="TimeoutEvent(WorkflowState, WorkflowRunOptions?)" />
    public Task<WorkflowResult> TimeoutEventAsync(string script, WorkflowState state, WorkflowRunOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(script);
        ArgumentNullException.ThrowIfNull(state);

        var journal = UpgradeJournal(state);
        // Prefer the wait whose timeout is due soonest; otherwise the newest wait.
        var slot = options?.SuspensionId is null
            ? PendingSlots(journal)
                .Where(s => journal[s].Name == WorkflowTracker.WaitForEventSuspendName && journal[s].ResumeAt is not null)
                .OrderBy(s => journal[s].ResumeAt)
                .Select(s => (int?)s)
                .FirstOrDefault()
            : null;
        slot ??= FindEventSlot(journal, options?.SuspensionId, _ => true)
                 ?? throw new InvalidOperationException("Can't time out: the workflow isn't waiting for any event.");

        return ResumeSlotAsync(script, state, journal, slot.Value, HostJson.Timeout(), options ?? WorkflowRunOptions.Default);
    }

    // ---- Replay checks -----------------------------------------------------------

    /// <summary>
    /// Check that the script set via <see cref="SetScript"/> can resume <paramref name="state"/>.
    /// See <see cref="ReplayWorkflowAsync"/>.
    /// </summary>
    public ReplayResult Replay(WorkflowState state, WorkflowRunOptions? options = null) =>
        ReplayWorkflowAsync(RequireScript().Script, state, options).GetAwaiter().GetResult();

    /// <inheritdoc cref="Replay" />
    public Task<ReplayResult> ReplayAsync(WorkflowState state, WorkflowRunOptions? options = null) =>
        ReplayWorkflowAsync(RequireScript().Script, state, options);

    /// <inheritdoc cref="ReplayWorkflowAsync" />
    public ReplayResult ReplayWorkflow(string script, WorkflowState state, WorkflowRunOptions? options = null) =>
        ReplayWorkflowAsync(script, state, options).GetAwaiter().GetResult();

    /// <summary>
    /// Check that <paramref name="script"/> can resume <paramref name="state"/>, without
    /// running anything: the script replays the recorded results, and no step
    /// implementation or suspend callback is called. Run it in CI over states saved from
    /// production before deploying a script change. Pass the same
    /// <see cref="WorkflowRunOptions.LiveArgs"/> the workflow runs with, if any.
    /// </summary>
    public async Task<ReplayResult> ReplayWorkflowAsync(string script, WorkflowState state, WorkflowRunOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(script);
        ArgumentNullException.ThrowIfNull(state);

        var journal = UpgradeJournal(state);
        options ??= WorkflowRunOptions.Default;
        var result = await ExecuteWorkflowAsync(script, CopyState(state, journal), options, dryRun: true, legacyJournal: IsLegacy(state)).ConfigureAwait(false);
        if (IsLegacy(state) && LegacyPendingSlot(journal, journal.Count - 1, result) is { } actualSlot)
        {
            journal = MovePendingSlot(journal, journal.Count - 1, actualSlot);
            result = await ExecuteWorkflowAsync(script, CopyState(state, journal), options, dryRun: true, legacyJournal: true).ConfigureAwait(false);
        }

        return new ReplayResult(result.Status == WorkflowStatus.Faulted ? result.Exception : null);
    }

    private static WorkflowResult ReplayOutcome(WorkflowState state, WorkflowTracker tracker, string? completionStatus, JsValue completionValue)
    {
        if (completionStatus == "rejected")
            return WorkflowResult.Faulted(new WorkflowFaultedException(completionValue));

        // The saved state is waiting on something, so finishing first means the script changed.
        if ((completionStatus is not null || tracker.IsContinuedAsNew) && state.Journal.Count > 0)
            return WorkflowResult.Faulted(new InvalidOperationException(
                "The script finished before reaching the point where the saved state is waiting. " +
                "See https://workflow.foundatio.dev/guide/versioning for safe script edits."));

        try
        {
            tracker.EnsurePendingSlotsScheduled();
        }
        catch (JournalCompatibilityException jex)
        {
            return WorkflowResult.Faulted(jex);
        }

        return WorkflowResult.Completed(JsValue.Undefined);
    }

    /// <summary>
    /// Without a SuspensionId, Resume picks what to resolve. With a value: the first pending
    /// suspension waiting for input (no ResumeAt), then any other plain suspension. Without
    /// a value: the timer due soonest (a sleep, retry, timed suspension, or waitForEvent
    /// timeout), due yet or not, so a scheduler that wakes at NextResumeAt, even a little
    /// early, resolves the right one; with no timers, the first plain suspension.
    /// </summary>
    private static int DefaultResumeTarget(List<JournalEntry> journal, List<int> pending, object? resumeValue)
    {
        static bool IsPlainSuspend(JournalEntry e) => e.Type != JournalEntry.RetryType && e.Name != WorkflowTracker.WaitForEventSuspendName;

        if (resumeValue is not null)
        {
            foreach (var slot in pending) if (IsPlainSuspend(journal[slot]) && journal[slot].ResumeAt is null) return slot;
            foreach (var slot in pending) if (IsPlainSuspend(journal[slot])) return slot;
            return pending[0];
        }

        var timer = pending
            .Where(slot => journal[slot].ResumeAt is not null)
            .OrderBy(slot => journal[slot].ResumeAt)
            .Select(slot => (int?)slot)
            .FirstOrDefault();
        if (timer is not null) return timer.Value;

        foreach (var slot in pending) if (IsPlainSuspend(journal[slot])) return slot;
        return pending[0];
    }

    // Newest first: a waitForEvent that lost a Promise.race stays pending forever, and
    // in a loop the newest wait is the one the script is still awaiting.
    private static int? FindEventSlot(List<JournalEntry> journal, int? suspensionId, Func<JournalEntry, bool> accepts)
    {
        foreach (var slot in PendingSlots(journal).Reverse())
        {
            var entry = journal[slot];
            if (suspensionId is not null && slot != suspensionId) continue;
            // Version 2 journals don't record what the pending slot waits for.
            var isLegacy = entry.Name.Length == 0;
            if (entry.Type == JournalEntry.SuspendType
                && (isLegacy || (entry.Name == WorkflowTracker.WaitForEventSuspendName && accepts(entry))))
            {
                return slot;
            }
        }

        return null;
    }

    private (string Script, string EntryPoint) RequireScript()
    {
        if (_script is null || _entryPoint is null)
            throw new InvalidOperationException("Call SetScript() first, or use an overload that takes the script.");
        return (_script, _entryPoint);
    }

    // Sync forms: run without the caller's SynchronizationContext, so an async step that
    // awaits without ConfigureAwait(false) can't deadlock a blocked UI or request thread.
    private static WorkflowResult Wait(Func<Task<WorkflowResult>> run)
    {
        var context = SynchronizationContext.Current;
        SynchronizationContext.SetSynchronizationContext(null);
        try
        {
            return run().GetAwaiter().GetResult();
        }
        finally
        {
            SynchronizationContext.SetSynchronizationContext(context);
        }
    }

    private static IEnumerable<int> PendingSlots(List<JournalEntry> journal)
    {
        for (var slot = 0; slot < journal.Count; slot++)
        {
            if (journal[slot].IsPending && journal[slot].Type is JournalEntry.SuspendType or JournalEntry.RetryType)
                yield return slot;
        }
    }

    private static bool IsLegacy(WorkflowState state) => state.Version < 3;

    private async Task<WorkflowResult> ResumeSlotAsync(string script, WorkflowState state, List<JournalEntry> journal, int slot, object? resumeValue, WorkflowRunOptions options)
    {
        var legacy = IsLegacy(state);
        var result = await ExecuteWorkflowAsync(script, PrepareResume(state, journal, slot, resumeValue), options, slot, legacyJournal: legacy).ConfigureAwait(false);

        if (legacy && LegacyPendingSlot(journal, slot, result) is { } actualSlot)
        {
            journal = MovePendingSlot(journal, slot, actualSlot);
            result = await ExecuteWorkflowAsync(script, PrepareResume(state, journal, actualSlot, resumeValue), options, actualSlot, legacyJournal: true).ConfigureAwait(false);
        }

        return result;
    }

    /// <summary>
    /// Version 2 didn't give a pending suspension a journal entry, so a step scheduled
    /// alongside it (e.g. <c>Promise.all([waitForEvent('x'), notify()])</c>) took the
    /// suspension's position, and <see cref="UpgradeJournal"/> puts the placeholder at the
    /// end. If replay then finds the suspend where the journal has that step, and nothing
    /// has run yet, the suspension belongs at that position.
    /// </summary>
    private static int? LegacyPendingSlot(List<JournalEntry> journal, int slot, WorkflowResult result)
    {
        if (slot != journal.Count - 1 || journal[slot].Name.Length != 0) return null;
        if (result.Status != WorkflowStatus.Faulted || result.RanSteps) return null;
        return result.Exception is JournalCompatibilityException { EncounteredType: "suspend", ExpectedType: JournalEntry.StepType or JournalEntry.StepErrorType } jex
               && jex.SlotIndex < slot
            ? jex.SlotIndex
            : null;
    }

    private static List<JournalEntry> MovePendingSlot(List<JournalEntry> journal, int from, int to)
    {
        var moved = new List<JournalEntry>(journal);
        var pending = moved[from];
        moved.RemoveAt(from);
        moved.Insert(to, pending);
        return moved;
    }

    /// <summary>
    /// Bring a version 2 journal into the version 3 shape. Version 2 entries completed in
    /// slot order, and the pending suspension wasn't recorded: it was the next slot.
    /// </summary>
    private static List<JournalEntry> UpgradeJournal(WorkflowState state)
    {
        if (state.Version >= 3) return state.Journal;

        var journal = state.Journal
            .Select((e, i) => new JournalEntry(e.Type, e.Name, e.ResultJson, seq: i, error: e.Error, code: e.Code))
            .ToList();
        journal.Add(new JournalEntry(state.IsRetry ? JournalEntry.RetryType : JournalEntry.SuspendType, "", null));
        return journal;
    }

    /// <summary>
    /// Build the state to execute for a resume, leaving the caller's <paramref name="state"/>
    /// untouched so a failed or cancelled resume can be retried with the same object.
    /// </summary>
    private WorkflowState PrepareResume(WorkflowState state, List<JournalEntry> journal, int slot, object? resumeValue)
    {
        journal = new List<JournalEntry>(journal);
        var entry = journal[slot];

        if (entry.Type == JournalEntry.RetryType)
        {
            // A retry re-runs the step in its slot; there is no value to deliver.
            journal[slot] = new JournalEntry(JournalEntry.StepType, entry.Name, null, attempt: entry.Attempt);
        }
        else
        {
            var nextSeq = journal.Max(e => e.Seq ?? -1) + 1;
            var resumeJson = resumeValue switch { null => null, RawJson raw => raw.Json, _ => HostJson.Serialize(resumeValue, _hostJson) };
            if (_limits.MaxResultBytes is { } max && resumeJson is not null && System.Text.Encoding.UTF8.GetByteCount(resumeJson) > max)
                throw new ArgumentException($"The resume value is larger than the {max}-byte limit.", nameof(resumeValue));
            journal[slot] = new JournalEntry(
                JournalEntry.SuspendType, entry.Name, resumeJson, nextSeq, _timeProvider.GetUtcNow().ToUnixTimeMilliseconds());
        }

        return CopyState(state, journal);
    }

    private static WorkflowState CopyState(WorkflowState state, List<JournalEntry> journal) => new(
        state.EntryPoint,
        state.ArgumentsJson,
        journal,
        state.RunId,
        state.StartedAtMs,
        WorkflowState.CurrentVersion,
        new Dictionary<string, string>(state.Metadata),
        state.ParentRunId,
        usesLiveArgs: state.UsesLiveArgs);

    private async Task<WorkflowResult> ExecuteWorkflowAsync(string script, WorkflowState state, WorkflowRunOptions options, int? resumedSlot = null, bool dryRun = false, bool legacyJournal = false)
    {
        var cancellationToken = options.CancellationToken;
        cancellationToken.ThrowIfCancellationRequested();
        if (state.UsesLiveArgs && options.LiveArgs is null)
            throw new ArgumentException("This workflow was started with WorkflowRunOptions.LiveArgs; pass them again to resume or replay it.", nameof(options));

        var engine = CreateEngine(out var engineOptions, cancellationToken);
        var tracker = new WorkflowTracker(engine, engineOptions, Settings(), state, cancellationToken, resumedSlot, dryRun, legacyJournal);
        // Before host code and libraries run, so one that keeps a reference to Date or Math.random keeps these.
        var resetBuiltins = InstallDeterministicBuiltins(engine, tracker, state.RunId);
        SetUpEngine(engine);
        _currentTracker.Value = tracker;

        try
        {
            // Random numbers used while loading don't shift the script's sequence. If a library
            // replaced Date or Math.random, install these again on top.
            if (!resetBuiltins.Call(JsValue.Undefined, []).AsBoolean()) InstallDeterministicBuiltins(engine, tracker, state.RunId);
            // Created before any script code runs, from untouched built-ins.
            var runner = engine.Evaluate(@"
                (function() {
                    var apply = Reflect.apply;
                    return async function(entry, args, done, fail) {
                        try {
                            var result = await apply(entry, undefined, args);
                            done(result === undefined ? null : result);
                        } catch (e) {
                            fail(e);
                        }
                    };
                })()").AsObject();
            InstallContinueAsNew(engine, engineOptions, tracker);
            InstallConsoleSuppression(engine, tracker);

            foreach (var name in _suspendFunctions.Keys)
            {
                engine.SetValue(name, tracker.CreateSuspendFunction(name));
            }

            foreach (var name in _stepFunctions.Keys.Concat(_asyncStepFunctions.Keys))
            {
                engine.SetValue(name, tracker.CreateStepFunction(name));
            }

            _postSetup?.Invoke(engine);

            // A script that only parses as a module (it uses export or import) is loaded as one.
            JsValue entryFn;
            if (ParseAsScript(script, engineOptions.Strict) is { } prepared)
            {
                engine.Evaluate(prepared);
                entryFn = ResolveGlobal(engine, state.EntryPoint);
            }
            else
            {
                engine.Modules.Add("__wf_main__", script);
                var module = engine.Modules.Import("__wf_main__");
                entryFn = module.Get(state.EntryPoint);
            }

            if (entryFn is not Jint.Native.Function.Function)
            {
                return WorkflowResult.Faulted(new InvalidOperationException(
                    $"Entry point '{state.EntryPoint}' was not found or is not a function."));
            }

            // Arguments given to continueAsNew() are the new run's, even if the host passes its live ones again.
            var jsArgs = state.ArgumentsJson == "[]" && options.LiveArgs is { } liveArgs
                ? liveArgs.Select(a => a is not null ? JsValue.FromObject(engine, a) : JsValue.Null).ToArray()
                : DeserializeArgs(engine, state.ArgumentsJson);

            string? completionStatus = null;
            JsValue completionValue = JsValue.Undefined;

            // Completion callbacks are passed to the runner directly, not through globals,
            // so the script can't call or replace them.
            var onDone = new ClrFunction(engine, "onDone", (_, args) =>
            {
                completionStatus ??= "fulfilled";
                completionValue = args.Length > 0 ? args[0] : JsValue.Undefined;
                return JsValue.Undefined;
            });
            var onFail = new ClrFunction(engine, "onFail", (_, args) =>
            {
                completionStatus ??= "rejected";
                completionValue = args.Length > 0 ? args[0] : JsValue.Undefined;
                return JsValue.Undefined;
            });

            try
            {
                runner.Call(JsValue.Undefined, [entryFn, new Jint.Native.JsArray(engine, jsArgs), onDone, onFail]);
                engine.Advanced.ProcessTasks();

                // Deliver results one at a time and let the script run until idle after
                // each: first the ones recorded in the journal, in their recorded order,
                // then live step results as they finish.
                while (completionStatus is null && !tracker.IsContinuedAsNew && tracker.Fatal is null)
                {
                    if (!tracker.TryDeliverRecorded())
                    {
                        // A replay check stops once everything recorded has been delivered.
                        if (dryRun) break;
                        // Everything the previous run did has been re-run: from here on it's new.
                        tracker.GoLive();
                        if (!tracker.HasInflightSteps) break;
                        await tracker.DeliverNextLiveAsync().ConfigureAwait(false);
                    }
                    // Interpreter limits apply to each activation (the code that runs in response
                    // to one result), not to the whole replay. Delivering a result resets them
                    // just before the script continues; reset again for queued jobs that run here.
                    engine.Constraints.Reset();
                    engine.Advanced.ProcessTasks();
                }
            }
            catch (ContinueAsNewSignal)
            {
                // continueAsNew() stops the script; the result is built below.
            }
            catch (Exception) when (tracker.Fatal is { } fatal)
            {
                return WorkflowResult.Faulted(fatal, tracker.RanSteps);
            }

            // Drift and limits win over everything else, even if the script caught the error.
            if (tracker.Fatal is { } fatalError)
            {
                return WorkflowResult.Faulted(fatalError, tracker.RanSteps);
            }

            if (dryRun)
            {
                return ReplayOutcome(state, tracker, completionStatus, completionValue);
            }

            if (completionStatus is not null || tracker.IsContinuedAsNew)
            {
                try
                {
                    tracker.EnsureFullyReplayed();
                }
                catch (JournalCompatibilityException jex)
                {
                    return WorkflowResult.Faulted(jex, tracker.RanSteps);
                }
            }

            // continueAsNew is terminal for this run — return a fresh state.
            if (tracker.IsContinuedAsNew)
            {
                var newArgsJson = HostJson.Serialize(tracker.ContinueAsNewArgs ?? [], HostJson.Default);
                var continuedState = new WorkflowState(
                    state.EntryPoint,
                    newArgsJson,
                    new List<JournalEntry>(),
                    Guid.NewGuid().ToString("N"),
                    _timeProvider.GetUtcNow().ToUnixTimeMilliseconds(),
                    metadata: new Dictionary<string, string>(state.Metadata),
                    parentRunId: state.RunId,
                    // Without arguments of its own, the next run takes the live ones again.
                    usesLiveArgs: state.UsesLiveArgs && tracker.ContinueAsNewArgs is null or { Length: 0 });
                if (_limits.MaxStateBytes is { } maxNext
                    && System.Text.Encoding.UTF8.GetByteCount(continuedState.Serialize()) is var nextSize && nextSize > maxNext)
                {
                    return WorkflowResult.Faulted(new WorkflowLimitExceededException(
                        $"The continueAsNew state would be {nextSize} bytes, over the limit of {maxNext}. Pass smaller arguments to continueAsNew()."));
                }

                return WorkflowResult.ContinuedAsNew(continuedState);
            }

            // Completion wins over suspension: Promise.race can resolve main() even
            // when other parallel waiters are still pending. Abandon them.
            if (completionStatus == "fulfilled")
            {
                return WorkflowResult.Completed(completionValue);
            }

            if (completionStatus == "rejected")
            {
                return WorkflowResult.Faulted(new WorkflowFaultedException(completionValue));
            }

            var suspensions = tracker.PendingSuspensions;
            if (suspensions.Count > 0)
            {
                try
                {
                    tracker.EnsurePendingSlotsScheduled();
                }
                catch (JournalCompatibilityException jex)
                {
                    return WorkflowResult.Faulted(jex);
                }

                var newState = new WorkflowState(
                    state.EntryPoint,
                    state.ArgumentsJson,
                    tracker.NewJournal,
                    state.RunId,
                    state.StartedAtMs,
                    metadata: state.Metadata,
                    parentRunId: state.ParentRunId,
                    isRetry: suspensions[0].IsRetry,
                    usesLiveArgs: state.UsesLiveArgs);

                if (_limits.MaxStateBytes is { } maxState
                    && System.Text.Encoding.UTF8.GetByteCount(newState.Serialize()) is var size && size > maxState)
                {
                    return WorkflowResult.Faulted(new WorkflowLimitExceededException(
                        $"The workflow state would be {size} bytes, over its limit of {maxState}. Keep step results small, or use continueAsNew() to start a fresh journal."));
                }

                return WorkflowResult.Suspended(newState, suspensions);
            }

            return WorkflowResult.Faulted(new InvalidOperationException(
                "Workflow did not complete or suspend. The entry function must be async, and every awaited promise must settle or come from a registered step or suspend function."));
        }
        catch (Jint.Runtime.ExecutionCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw new OperationCanceledException("The workflow run was cancelled.", cancellationToken);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // Anything the script causes (a syntax error, an interpreter limit, an exception from
            // a host function it called) faults the run instead of escaping Run/Resume.
            if (tracker.Fatal is { } fatal) return WorkflowResult.Faulted(fatal, tracker.RanSteps);
            return WorkflowResult.Faulted(ex is Jint.Runtime.JavaScriptException jsex ? new WorkflowFaultedException(jsex.Error) : ex, tracker.RanSteps);
        }
        finally
        {
            await tracker.DrainAsync().ConfigureAwait(false);
            _currentTracker.Value = null;
        }
    }

    private sealed record ParsedScript(string Source, bool Strict, Prepared<Acornima.Ast.Script> Script);

    // The last script run, already parsed: resuming many runs of one workflow parses it once.
    private volatile ParsedScript? _parsed;

    private Prepared<Acornima.Ast.Script>? ParseAsScript(string script, bool strict)
    {
        if (_parsed is { } parsed && parsed.Strict == strict && parsed.Source == script) return parsed.Script;
        try
        {
            var prepared = Engine.PrepareScript(script, strict: strict);
            _parsed = new ParsedScript(script, strict, prepared);
            return prepared;
        }
        catch (Exception) when (IsModuleSource(script))
        {
            return null;
        }
    }

    private static bool IsModuleSource(string script)
    {
        try
        {
            Engine.PrepareModule(script);
            return true;
        }
        catch (Exception)
        {
            // Neither parses: evaluate it as a script so the script's syntax error is reported.
            return false;
        }
    }

    // GetValue only sees properties of the global object; `const main = async () => ...` and
    // `let` bindings live in the global lexical scope, so look those up by evaluating the name.
    private static JsValue ResolveGlobal(Engine engine, string name)
    {
        var value = engine.GetValue(name);
        if (!value.IsUndefined() || !System.Text.RegularExpressions.Regex.IsMatch(name, @"^[A-Za-z_$][A-Za-z0-9_$]*$")) return value;
        return engine.Evaluate($"typeof {name} === 'undefined' ? undefined : {name}");
    }

    private static void InstallContinueAsNew(Engine engine, Options engineOptions, WorkflowTracker tracker)
    {
        engine.SetValue("continueAsNew", new ClrFunction(engine, "continueAsNew", (_, args) =>
        {
            tracker.SignalContinueAsNew(ArgumentConverter.Convert(engine, engineOptions, args));
            // Stop the script here, awaited or not, so nothing after the call runs.
            throw new ContinueAsNewSignal();
        }));
    }

    /// <summary>
    /// Returns a function that restarts the random sequence, and says whether these built-ins are
    /// still the ones in place.
    /// </summary>
    private static Jint.Native.Object.ObjectInstance InstallDeterministicBuiltins(Engine engine, WorkflowTracker tracker, string runId)
    {
        // Workflow time, not wall-clock time: the start time, then the time of the
        // result the script is currently running in response to. Replay sees the same values.
        var nowFn = new ClrFunction(engine, "__wf_now", (_, _) => JsValue.FromObject(engine, tracker.NowMs));
        engine.SetValue("__wf_now", nowFn);

        var seed = StableSeed(runId);
        return engine.Evaluate($@"
            (function() {{
                var __OrigDate = Date;
                var __wf_seed = {seed};

                function WorkflowDate() {{
                    // Called without new, Date() returns a string, as the built-in does.
                    if (!new.target) return new __OrigDate(__wf_now()).toString();
                    if (arguments.length === 0) {{
                        return new __OrigDate(__wf_now());
                    }}
                    var args = Array.prototype.slice.call(arguments);
                    return new (Function.prototype.bind.apply(__OrigDate, [null].concat(args)))();
                }}
                WorkflowDate.prototype = __OrigDate.prototype;
                WorkflowDate.now = function() {{ return __wf_now(); }};
                // Close the ways back to the real clock through the original constructor.
                Object.defineProperty(__OrigDate.prototype, 'constructor', {{ value: WorkflowDate, writable: true, configurable: true }});
                __OrigDate.now = WorkflowDate.now;
                WorkflowDate.parse = __OrigDate.parse;
                WorkflowDate.UTC = __OrigDate.UTC;
                Date = WorkflowDate;

                var workflowRandom = Math.random = function() {{
                    __wf_seed ^= __wf_seed << 13;
                    __wf_seed ^= __wf_seed >> 17;
                    __wf_seed ^= __wf_seed << 5;
                    return (__wf_seed >>> 0) / 4294967296;
                }};

                return function() {{
                    __wf_seed = {seed};
                    return Date === WorkflowDate && Math.random === workflowRandom;
                }};
            }})();
        ").AsObject();
    }

    /// <summary>
    /// FNV-1a over the run id's UTF-8 bytes. Unlike <see cref="string.GetHashCode()"/>,
    /// which .NET randomizes per process, this gives the same <c>Math.random</c>
    /// sequence when a workflow resumes in another process. Never returns 0, which
    /// would stall the xorshift generator.
    /// </summary>
    internal static int StableSeed(string runId)
    {
        var hash = 2166136261u;
        foreach (var b in System.Text.Encoding.UTF8.GetBytes(runId))
        {
            hash ^= b;
            hash *= 16777619u;
        }

        var seed = unchecked((int)hash);
        return seed == 0 ? 0x5EED : seed;
    }

    private static void InstallConsoleSuppression(Engine engine, WorkflowTracker tracker)
    {
        var consoleVal = engine.Evaluate("typeof console !== 'undefined' ? console : null");

        var originals = new Dictionary<string, JsValue>();
        if (!consoleVal.IsNull() && !consoleVal.IsUndefined())
        {
            var consoleObj = consoleVal.AsObject();
            foreach (var entry in consoleObj.GetOwnProperties())
            {
                var value = entry.Value.Value;
                if (!value.IsUndefined() && !value.IsNull())
                {
                    originals[entry.Key.ToString()] = value;
                }
            }
        }

        engine.Evaluate("var console = {}");
        var newConsole = engine.Evaluate("console").AsObject();

        foreach (var (name, original) in originals)
        {
            var orig = original;
            var wrapper = new ClrFunction(engine, name, (_, args) =>
            {
                if (!tracker.IsReplaying)
                {
                    orig.Call(JsValue.Undefined, args);
                }

                return JsValue.Undefined;
            });
            newConsole.Set(name, wrapper);
        }
    }

    private Engine CreateEngine(out Options engineOptions, CancellationToken cancellationToken)
    {
        Options? configured = null;
        var engine = new Engine(options =>
        {
            configured = options;
            // Off by default in Jint 4: without it, a script can overflow the stack and end the process.
            options.Constraints.StackOverflowGuard = true;
            _configure?.Invoke(options);

            if (cancellationToken.CanBeCanceled)
            {
                options.CancellationToken(cancellationToken);
            }
        });

        engineOptions = configured!;
        return engine;
    }

    private void SetUpEngine(Engine engine)
    {
        _setup?.Invoke(engine);

        foreach (var action in _engineSetupActions)
        {
            action(engine);
        }
    }

    // Use Jint's JSON implementation directly rather than the script's JSON global,
    // so a script that reassigns JSON.parse/JSON.stringify can't alter its journal.
    internal static JsValue ParseJsonToJsValue(Engine engine, string json)
    {
        return new Jint.Native.Json.JsonParser(engine).Parse(json);
    }

    internal static string? JsValueToJson(Engine engine, JsValue value)
    {
        var result = new Jint.Native.Json.JsonSerializer(engine).Serialize(value);
        return result.IsUndefined() ? null : result.AsString();
    }

    private static JsValue[] DeserializeArgs(Engine engine, string argumentsJson)
    {
        var jsArray = ParseJsonToJsValue(engine, argumentsJson);
        if (jsArray.IsNull() || jsArray.IsUndefined())
        {
            return [];
        }

        var arr = jsArray.AsArray();
        var result = new JsValue[arr.Length];
        for (uint i = 0; i < arr.Length; i++)
        {
            result[i] = arr.Get(i);
        }

        return result;
    }
}

internal readonly record struct StepPolicyBinding(IResiliencePolicy? Policy, string? PolicyName);
