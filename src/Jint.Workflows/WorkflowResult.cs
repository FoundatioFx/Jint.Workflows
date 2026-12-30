using Jint.Native;

namespace Jint.Workflows;

/// <summary>
/// The result of running or resuming a workflow.
/// </summary>
public sealed class WorkflowResult
{
    private WorkflowResult(WorkflowStatus status)
    {
        Status = status;
    }

    public WorkflowStatus Status { get; }

    /// <summary>
    /// The serializable workflow state. Non-null when <see cref="Status"/> is <see cref="WorkflowStatus.Suspended"/>.
    /// </summary>
    public WorkflowState? State { get; private init; }

    /// <summary>
    /// The first pending suspension (lowest <see cref="SuspensionInfo.Id"/>). When several are
    /// pending, <c>Resume</c> may pick another one: without a value, the timer due soonest.
    /// Set <see cref="WorkflowRunOptions.SuspensionId"/> to choose.
    /// Non-null when <see cref="Status"/> is <see cref="WorkflowStatus.Suspended"/>.
    /// </summary>
    public SuspensionInfo? Suspension { get; private init; }

    /// <summary>
    /// Every pending suspension, in call order. More than one is pending when the script
    /// waits on several things at once, e.g. <c>Promise.race([waitForEvent('x'), sleep('1d')])</c>.
    /// Empty unless <see cref="Status"/> is <see cref="WorkflowStatus.Suspended"/>.
    /// </summary>
    public IReadOnlyList<SuspensionInfo> Suspensions { get; private init; } = [];

    /// <summary>
    /// The earliest <see cref="SuspensionInfo.ResumeAt"/> across all pending suspensions,
    /// or null when none is timed. Schedule the next wake-up for this time.
    /// </summary>
    public DateTimeOffset? NextResumeAt =>
        Suspensions.Where(s => s.ResumeAt is not null).Select(s => s.ResumeAt).Min();

    /// <summary>
    /// The final return value of the workflow function.
    /// Non-null when <see cref="Status"/> is <see cref="WorkflowStatus.Completed"/>.
    /// </summary>
    public JsValue? Value { get; private init; }

    /// <summary>
    /// The exception that caused the workflow to fault.
    /// Non-null when <see cref="Status"/> is <see cref="WorkflowStatus.Faulted"/>.
    /// </summary>
    public Exception? Exception { get; private init; }

    internal static WorkflowResult Suspended(WorkflowState state, IReadOnlyList<SuspensionInfo> suspensions) => new(WorkflowStatus.Suspended)
    {
        State = state,
        Suspension = suspensions[0],
        Suspensions = suspensions,
    };

    internal static WorkflowResult Completed(JsValue value) => new(WorkflowStatus.Completed)
    {
        Value = value,
    };

    internal static WorkflowResult Faulted(Exception exception, bool ranSteps = false) => new(WorkflowStatus.Faulted)
    {
        Exception = exception,
        RanSteps = ranSteps,
    };

    /// <summary>Whether the run started any step implementation before faulting.</summary>
    internal bool RanSteps { get; private init; }

    internal static WorkflowResult ContinuedAsNew(WorkflowState state) => new(WorkflowStatus.ContinuedAsNew)
    {
        State = state,
    };
}

public enum WorkflowStatus
{
    Suspended,
    Completed,
    Faulted,
    ContinuedAsNew,
}

/// <summary>
/// Exception thrown when a workflow's JavaScript code throws an unhandled error.
/// </summary>
public sealed class WorkflowFaultedException : Exception
{
    public WorkflowFaultedException(JsValue error)
        : base(Describe(error))
    {
        Error = error;
    }

    // Build the message without calling into the script: a thrown object's toString or
    // getters are script code and must not run inside host code.
    private static string Describe(JsValue error)
    {
        if (error is not Jint.Native.Object.ObjectInstance obj) return error.IsUndefined() ? "undefined" : error.ToString();

        static string? Data(Jint.Native.Object.ObjectInstance o, string key)
        {
            for (var current = o; current is not null; current = current.Prototype)
            {
                var desc = current.GetOwnProperty(key);
                if (desc == Jint.Runtime.Descriptors.PropertyDescriptor.Undefined) continue;
                return desc.IsDataDescriptor() && desc.Value.IsString() ? desc.Value.AsString() : null;
            }

            return null;
        }

        var name = Data(obj, "name");
        var message = Data(obj, "message");
        return message is null ? name ?? "Script threw a non-Error object." : string.IsNullOrEmpty(name) ? message : $"{name}: {message}";
    }

    /// <summary>
    /// The JavaScript error value that was thrown.
    /// </summary>
    public JsValue Error { get; }
}

/// <summary>
/// Thrown when a workflow is resumed with a script whose awaited operation
/// sequence no longer matches the journal. See https://workflow.foundatio.dev/guide/versioning
/// for safe vs. unsafe script edits.
/// </summary>
public sealed class JournalCompatibilityException : Exception
{
    public JournalCompatibilityException(int slotIndex, string expectedType, string expectedName, string encounteredType, string encounteredName)
        : base(FormatMessage(slotIndex, expectedType, expectedName, encounteredType, encounteredName))
    {
        SlotIndex = slotIndex;
        ExpectedType = expectedType;
        ExpectedName = expectedName;
        EncounteredType = encounteredType;
        EncounteredName = encounteredName;
    }

    public int SlotIndex { get; }
    public string ExpectedType { get; }
    public string ExpectedName { get; }
    public string EncounteredType { get; }
    public string EncounteredName { get; }

    internal const string None = "none";

    private static string FormatMessage(int slotIndex, string expectedType, string expectedName, string encounteredType, string encounteredName)
    {
        var expected = string.IsNullOrEmpty(expectedName) ? expectedType : $"{expectedType}:{expectedName}";
        var encountered = string.IsNullOrEmpty(encounteredName) ? encounteredType : $"{encounteredType}:{encounteredName}";
        var detail = expectedType == None
            ? $"The script scheduled {encountered} before the journal finished replaying."
            : encounteredType == None
                ? $"Expected {expected} (from journal) but the script never scheduled it."
                : $"Expected {expected} (from journal) but script scheduled {encountered}.";
        return $"Workflow journal is incompatible with the script at slot {slotIndex}. {detail} " +
               "The script was likely modified in a way that changes the sequence of awaited operations. " +
               "See https://workflow.foundatio.dev/guide/versioning for safe script edits.";
    }
}

/// <summary>
/// Throw from a step function implementation to signal a transient failure.
/// Instead of recording a permanent failure in the journal, the workflow
/// suspends with <see cref="SuspensionInfo.ResumeAt"/> set to the retry time.
/// The orchestrator should resume the workflow after the delay, and the step
/// will be re-executed (it is NOT journaled on retry).
/// </summary>
public class RetryableStepException : Exception
{
    public RetryableStepException(string message, TimeSpan retryAfter)
        : base(message)
    {
        RetryAfter = retryAfter;
    }

    /// <summary>
    /// How long to wait before retrying.
    /// </summary>
    public TimeSpan RetryAfter { get; }
}
