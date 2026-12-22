namespace Jint.Workflows;

/// <summary>
/// Information about the step call being executed, available to step implementations
/// through <see cref="Current"/>.
/// </summary>
public sealed class StepContext
{
    private static readonly AsyncLocal<StepContext?> s_current = new();

    internal StepContext(string runId, string stepName, int slot, int attempt, IReadOnlyDictionary<string, string> metadata)
    {
        RunId = runId;
        StepName = stepName;
        Slot = slot;
        Attempt = attempt;
        Metadata = metadata;
    }

    /// <summary>
    /// The step call being executed, or null outside a step implementation. Flows into
    /// async code the implementation awaits.
    /// </summary>
    public static StepContext? Current
    {
        get => s_current.Value;
        internal set => s_current.Value = value;
    }

    /// <summary>The workflow run (<see cref="WorkflowState.RunId"/>).</summary>
    public string RunId { get; }

    /// <summary>The registered step name.</summary>
    public string StepName { get; }

    /// <summary>The call's journal slot within the run.</summary>
    public int Slot { get; }

    /// <summary>
    /// Identifies this step call: the same every time the call is executed (in-process
    /// policy retries, durable retries, and re-execution after a crash before the state
    /// was saved), and different for every other call. Pass it as an idempotency key to
    /// external APIs so a repeated call has no extra effect.
    /// </summary>
    public string StepId => $"{RunId}:{Slot}";

    /// <summary>
    /// 1 on the first execution; one more for each durable retry
    /// (<see cref="RetryableStepException"/>) of this call.
    /// </summary>
    public int Attempt { get; }

    /// <summary>The workflow's <see cref="WorkflowState.Metadata"/>, e.g. a tenant ID.</summary>
    public IReadOnlyDictionary<string, string> Metadata { get; }
}
