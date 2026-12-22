namespace Jint.Workflows;

/// <summary>
/// Optional settings for a single run, resume, or event delivery.
/// </summary>
public sealed class WorkflowRunOptions
{
    /// <summary>
    /// CLR objects passed to the entry function as-is, without JSON serialization.
    /// Use this for arguments with methods the script calls (e.g. a script context).
    /// Live arguments aren't persisted: pass the same ones again on every resume.
    /// A run started by <c>continueAsNew</c> with arguments gets those instead.
    /// Can't be combined with JSON arguments.
    /// </summary>
    public object?[]? LiveArgs { get; init; }

    /// <summary>
    /// Resume only: the <see cref="SuspensionInfo.Id"/> of the pending suspension to resolve.
    /// By default, resuming without a value resolves the timer due soonest, and resuming with a
    /// value resolves the first suspension waiting for input.
    /// </summary>
    public int? SuspensionId { get; init; }

    /// <summary>
    /// Cancels the run. Cancellation throws instead of returning a result, and
    /// nothing is journaled for the cancelled work, so the previous state can be
    /// resumed again.
    /// </summary>
    public CancellationToken CancellationToken { get; init; }

    /// <summary>
    /// Start only: the run id to use instead of a new random one. Pass an id you saved
    /// before starting (e.g. your own workflow record's id) so that if the process dies
    /// before the first state is saved, starting again gives the same
    /// <see cref="StepContext.StepId"/>s and idempotent steps don't repeat their effects.
    /// </summary>
    public string? RunId { get; init; }

    /// <summary>
    /// Start only: the initial <see cref="WorkflowState.Metadata"/>, visible to steps
    /// through <see cref="StepContext.Metadata"/> from the first step on.
    /// </summary>
    public IReadOnlyDictionary<string, string>? Metadata { get; init; }

    internal static readonly WorkflowRunOptions Default = new();
}
