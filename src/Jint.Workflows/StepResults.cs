using System.Collections;
using System.Diagnostics.CodeAnalysis;
using System.Text.Json;
using System.Text.Json.Nodes;
using Jint.Native;
using Jint.Runtime.Interop;

namespace Jint.Workflows;

/// <summary>
/// Converts step results Jint would read as plain .NET objects, which would journal their properties
/// instead of their value: a <see cref="Guid"/> as <c>{ Variant, Version }</c>, a query as <c>{ Current }</c>.
/// They become what <c>System.Text.Json</c> writes for them. Everything else is left to Jint.
/// </summary>
internal sealed class StepResultConverter : IObjectConverter
{
    public bool TryConvert(Engine engine, object value, [NotNullWhen(true)] out JsValue? result)
    {
        result = value switch
        {
            Guid or TimeSpan or DateOnly or TimeOnly or Uri or Version or JsonElement or JsonDocument or JsonNode =>
                WorkflowEngine.ParseJsonToJsValue(engine, HostJson.Serialize(value, HostJson.Default)),
            string or IDictionary or IList => null,
            // Dictionaries and lists that only have the generic interface are fine as they are too.
            IEnumerable items when !IsKeyed(value) => JsValue.FromObject(engine, items.Cast<object?>().ToArray()),
            _ => null,
        };
        return result is not null;
    }

    [UnconditionalSuppressMessage("Trimming", "IL2075", Justification = "An interface the trimmer removed isn't used as a dictionary by anything.")]
    private static bool IsKeyed(object value) =>
        value.GetType().GetInterfaces().Any(i => i.IsGenericType
            && (i.GetGenericTypeDefinition() == typeof(IDictionary<,>) || i.GetGenericTypeDefinition() == typeof(IReadOnlyDictionary<,>)));
}

/// <summary>Awaits what a synchronous step returned when that turns out to be a task.</summary>
internal static class StepTasks
{
    public static ValueTask<object?> Unwrap(object? result)
    {
        switch (result)
        {
            case Task<object?> task: return new ValueTask<object?>(task);
            case Task task: return AwaitAsync(task);
            case ValueTask task: return AwaitAsync(task.AsTask());
            case not null when result.GetType() is { IsGenericType: true } type && type.GetGenericTypeDefinition() == typeof(ValueTask<>):
                return AwaitAsync((Task)Member(type.GetMethod(nameof(ValueTask<int>.AsTask)), type).Invoke(result, null)!);
            default: return new ValueTask<object?>(result);
        }
    }

    private static async ValueTask<object?> AwaitAsync(Task task)
    {
        await task.ConfigureAwait(false);
        return ResultOf(task);
    }

    [UnconditionalSuppressMessage("Trimming", "IL2075", Justification = "A member the trimmer removed is reported with what to do instead.")]
    private static object? ResultOf(Task task)
    {
        // An async method that returns a plain Task makes a Task<VoidTaskResult>: there's no value in it.
        for (var type = task.GetType(); type is not null; type = type.BaseType)
        {
            if (!type.IsGenericType || type.GetGenericTypeDefinition() != typeof(Task<>)) continue;
            if (type.GetGenericArguments()[0].FullName == "System.Threading.Tasks.VoidTaskResult") return null;
            return Member(type.GetProperty(nameof(Task<int>.Result))?.GetMethod, type).Invoke(task, null);
        }

        return null;
    }

    private static System.Reflection.MethodInfo Member(System.Reflection.MethodInfo? method, Type type) => method
        ?? throw new InvalidOperationException(
            $"The step returned a {type}, and this trimmed app doesn't keep what's needed to read it. Register the step as async: (args, cancellationToken) => ...");
}
