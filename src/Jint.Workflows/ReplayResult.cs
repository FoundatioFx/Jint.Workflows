using System.Runtime.ExceptionServices;

namespace Jint.Workflows;

/// <summary>
/// The outcome of replaying a saved state against a script with
/// <see cref="WorkflowEngine.ReplayWorkflow"/>.
/// </summary>
public sealed class ReplayResult
{
    internal ReplayResult(Exception? exception) => Exception = exception;

    /// <summary>
    /// True when the script reproduces everything the saved state recorded and reaches
    /// the point where the state is waiting.
    /// </summary>
    public bool IsCompatible => Exception is null;

    /// <summary>
    /// Why the replay failed: usually a <see cref="JournalCompatibilityException"/>, or a
    /// <see cref="WorkflowFaultedException"/> when the script threw. Null when compatible.
    /// </summary>
    public Exception? Exception { get; }

    /// <summary>Throw <see cref="Exception"/> if the replay failed.</summary>
    public void EnsureCompatible()
    {
        if (Exception is not null) ExceptionDispatchInfo.Throw(Exception);
    }
}
