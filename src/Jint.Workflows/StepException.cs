namespace Jint.Workflows;

/// <summary>
/// Throw from a step implementation to fail the step with a message meant for the
/// script. The script's error gets this message and <see cref="Code"/> as <c>e.code</c>.
/// Unlike other exceptions, it is never passed to the
/// <see cref="WorkflowEngine.UseStepErrorMessages"/> callback.
/// </summary>
public class StepException : Exception
{
    public StepException(string message, string? code = null, Exception? innerException = null)
        : base(message, innerException)
    {
        Code = code;
    }

    /// <summary>A stable, machine-readable error code for scripts to branch on.</summary>
    public string? Code { get; }
}
