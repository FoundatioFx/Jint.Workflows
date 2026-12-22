namespace Jint.Workflows;

/// <summary>
/// Describes a pending suspension: the function that suspended the workflow, the
/// arguments it was called with, and when (if ever) it should be resumed.
/// </summary>
public sealed class SuspensionInfo
{
    public SuspensionInfo(
        string functionName,
        object?[] arguments,
        DateTimeOffset? resumeAt = null,
        bool isRetry = false,
        IReadOnlyList<string>? eventNames = null,
        int id = 0,
        int attempt = 0)
    {
        FunctionName = functionName;
        Arguments = arguments;
        ResumeAt = resumeAt;
        IsRetry = isRetry;
        EventNames = eventNames;
        Id = id;
        Attempt = attempt;
    }

    /// <summary>
    /// Identifies this suspension within the run (its journal slot). Pass it as
    /// <see cref="WorkflowRunOptions.SuspensionId"/> to resume this suspension when
    /// several are pending.
    /// </summary>
    public int Id { get; }

    /// <summary>
    /// The name of the suspend function that was called (e.g. "sleep", "getApproval"),
    /// or the step name for a retry.
    /// </summary>
    public string FunctionName { get; }

    /// <summary>
    /// The arguments passed to the suspend function, converted to CLR types.
    /// </summary>
    public object?[] Arguments { get; }

    /// <summary>
    /// For time-based suspensions (e.g. a registered <c>sleep()</c>) and retries, the
    /// UTC time at which the workflow should be resumed. Null for suspensions that
    /// wait for external input.
    /// </summary>
    public DateTimeOffset? ResumeAt { get; }

    /// <summary>
    /// True when this suspension is a step retry (from <see cref="RetryableStepException"/>).
    /// Resuming it re-runs the step; it doesn't take a resume value.
    /// </summary>
    public bool IsRetry { get; }

    /// <summary>
    /// For retries, how many attempts have failed so far (1 after the first failure).
    /// </summary>
    public int Attempt { get; }

    /// <summary>
    /// For <c>waitForEvent(...)</c> suspensions, the event names the workflow is waiting for.
    /// Null for other kinds of suspensions.
    /// </summary>
    public IReadOnlyList<string>? EventNames { get; }

    /// <summary>
    /// True for a <c>waitForEvent</c> suspension. Resume these with <c>RaiseEvent</c>, or
    /// <c>TimeoutEvent</c> (a plain resume without a value also times out a timed one).
    /// <see cref="FunctionName"/> is an internal name for them.
    /// </summary>
    public bool IsEventWait => FunctionName == WorkflowTracker.WaitForEventSuspendName;
}
