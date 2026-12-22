using System.Dynamic;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;

namespace Jint.Workflows;

/// <summary>
/// Turns host values (workflow arguments, resume values, event payloads, continueAsNew
/// arguments) into JSON. Primitives, dictionaries, arrays and JSON DOM values use generated
/// contracts, so trimmed and Native AOT apps work; other types fall back to reflection when
/// the app allows it, or to the resolver the host supplied with
/// <see cref="WorkflowEngine.UseJsonSerializerOptions"/>.
/// </summary>
internal static class HostJson
{
    internal static readonly JsonSerializerOptions Default = Create(null);

    internal static JsonSerializerOptions Create(JsonSerializerOptions? hostOptions)
    {
        var options = hostOptions is null ? new JsonSerializerOptions() : new JsonSerializerOptions(hostOptions);
        var fallback = hostOptions?.TypeInfoResolver ?? ReflectionResolver();
        options.TypeInfoResolver = fallback is null
            ? HostJsonContext.Default
            : JsonTypeInfoResolver.Combine(HostJsonContext.Default, fallback);
        options.MakeReadOnly();
        return options;
    }

    // The feature switch lets the trimmer remove the reflection resolver from apps that turn it off.
    [System.Diagnostics.CodeAnalysis.UnconditionalSuppressMessage("Trimming", "IL2026",
        Justification = "Only used when the app keeps reflection-based JSON enabled.")]
    [System.Diagnostics.CodeAnalysis.UnconditionalSuppressMessage("AOT", "IL3050",
        Justification = "Only used when the app keeps reflection-based JSON enabled.")]
    private static IJsonTypeInfoResolver? ReflectionResolver() =>
        JsonSerializer.IsReflectionEnabledByDefault ? new DefaultJsonTypeInfoResolver() : null;

    internal static string Serialize(object? value, JsonSerializerOptions options)
    {
        try
        {
            return JsonSerializer.Serialize(value, options.GetTypeInfo(value?.GetType() ?? typeof(object)));
        }
        catch (NotSupportedException ex) when (value is not null && !JsonSerializer.IsReflectionEnabledByDefault)
        {
            throw new NotSupportedException(
                $"Jint.Workflows can't convert a {value.GetType()} to JSON in an app without reflection-based JSON. "
                + "Pass primitives, dictionaries, arrays or JsonNode values, or register a JsonSerializerContext "
                + "for the type with WorkflowEngine.UseJsonSerializerOptions.", ex);
        }
    }

    internal static Dictionary<string, object?> Event(string name, object? payload) =>
        new() { ["name"] = name, ["payload"] = payload };

    internal static Dictionary<string, object?> Timeout() => new() { ["__timeout"] = true };
}

[JsonSerializable(typeof(object))]
[JsonSerializable(typeof(object[]))]
[JsonSerializable(typeof(string))]
[JsonSerializable(typeof(bool))]
[JsonSerializable(typeof(char))]
[JsonSerializable(typeof(byte))]
[JsonSerializable(typeof(sbyte))]
[JsonSerializable(typeof(short))]
[JsonSerializable(typeof(ushort))]
[JsonSerializable(typeof(int))]
[JsonSerializable(typeof(uint))]
[JsonSerializable(typeof(long))]
[JsonSerializable(typeof(ulong))]
[JsonSerializable(typeof(float))]
[JsonSerializable(typeof(double))]
[JsonSerializable(typeof(decimal))]
[JsonSerializable(typeof(Guid))]
[JsonSerializable(typeof(DateTime))]
[JsonSerializable(typeof(DateTimeOffset))]
[JsonSerializable(typeof(TimeSpan))]
[JsonSerializable(typeof(ExpandoObject))]
[JsonSerializable(typeof(Dictionary<string, object?>))]
[JsonSerializable(typeof(Dictionary<string, string>))]
[JsonSerializable(typeof(List<object?>))]
[JsonSerializable(typeof(List<string>))]
[JsonSerializable(typeof(string[]))]
[JsonSerializable(typeof(int[]))]
[JsonSerializable(typeof(double[]))]
[JsonSerializable(typeof(JsonElement))]
[JsonSerializable(typeof(JsonDocument))]
[JsonSerializable(typeof(JsonNode))]
[JsonSerializable(typeof(JsonObject))]
[JsonSerializable(typeof(JsonArray))]
[JsonSerializable(typeof(JsonValue))]
internal partial class HostJsonContext : JsonSerializerContext;
