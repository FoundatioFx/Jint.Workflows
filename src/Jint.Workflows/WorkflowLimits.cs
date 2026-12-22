namespace Jint.Workflows;

/// <summary>
/// Bounds on how much a single workflow can store. Set them with
/// <see cref="WorkflowEngine.UseLimits"/>. A null limit is unlimited.
/// </summary>
public sealed class WorkflowLimits
{
    /// <summary>
    /// The most journal slots (step and suspend calls) a run may have. Going over
    /// faults the run with <see cref="WorkflowLimitExceededException"/>. Use
    /// <c>continueAsNew</c> for long loops. Default: 10,000.
    /// </summary>
    public int? MaxJournalEntries { get; init; } = 10_000;

    /// <summary>
    /// The largest step result, resume value, or event payload, in UTF-8 bytes of JSON.
    /// An oversized step result fails the step with a catchable error (code
    /// <c>RESULT_TOO_LARGE</c>); an oversized resume value throws <see cref="ArgumentException"/>.
    /// Default: 4 MiB.
    /// </summary>
    public int? MaxResultBytes { get; init; } = 4 * 1024 * 1024;

    /// <summary>
    /// The largest serialized state, in UTF-8 bytes. A run whose results go over it faults with
    /// <see cref="WorkflowLimitExceededException"/> as soon as they do, even if it would have
    /// finished without suspending; the previous state is untouched. Default: 16 MiB.
    /// </summary>
    public long? MaxStateBytes { get; init; } = 16 * 1024 * 1024;

    /// <summary>The default limits.</summary>
    public static WorkflowLimits Default { get; } = new();

    /// <summary>No limits.</summary>
    public static WorkflowLimits None { get; } = new() { MaxJournalEntries = null, MaxResultBytes = null, MaxStateBytes = null };
}

/// <summary>
/// A run went over one of its <see cref="WorkflowLimits"/>. Reported as
/// <see cref="WorkflowStatus.Faulted"/>; the script can't catch it.
/// </summary>
public sealed class WorkflowLimitExceededException(string message) : Exception(message);
