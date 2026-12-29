using System.Text.Json;
using System.Text.Json.Serialization;

namespace Jint.Workflows;

/// <summary>
/// One slot in the workflow's replay journal. Every step or suspend call the script
/// makes gets the next slot, in call order. A slot is either completed (it has a
/// <see cref="Seq"/>) or pending: a suspend waiting to be resumed, or a step waiting
/// for a durable retry.
/// </summary>
[JsonConverter(typeof(JournalEntryConverter))]
public sealed class JournalEntry
{
    public JournalEntry(
        string type,
        string name,
        string? resultJson,
        int? seq = null,
        long? atMs = null,
        DateTimeOffset? resumeAt = null,
        IReadOnlyList<string>? eventNames = null,
        int attempt = 0,
        string? error = null,
        string? code = null)
    {
        Type = type;
        Name = name;
        ResultJson = resultJson;
        Seq = seq;
        AtMs = atMs;
        ResumeAt = resumeAt;
        EventNames = eventNames;
        Attempt = attempt;
        Error = error;
        Code = code;
    }

    /// <summary>
    /// The kind of slot: <c>"step"</c>, <c>"step_error"</c>, <c>"suspend"</c>,
    /// <c>"retry"</c> (a step parked by <see cref="RetryableStepException"/>), or
    /// <c>"suspend_error"</c> (a suspend call that threw, e.g. for a malformed duration).
    /// </summary>
    public string Type { get; }

    /// <summary>
    /// The registered function name (e.g. "fetchOrder", "sleep").
    /// </summary>
    public string Name { get; }

    /// <summary>
    /// The step result or resume value as JSON text, or null for undefined. Stored in
    /// the serialized state as a JSON value (<c>"result"</c>), not an escaped string.
    /// </summary>
    public string? ResultJson { get; }

    /// <summary>For <c>"step_error"</c> and <c>"suspend_error"</c>, the message the script sees.</summary>
    public string? Error { get; }

    /// <summary>For <c>"step_error"</c>, the <see cref="StepException.Code"/>, if any.</summary>
    public string? Code { get; }

    /// <summary>
    /// The order in which this slot's result was delivered to the script. Replay
    /// delivers results in this order, so concurrent steps resolve exactly as they
    /// did the first time. Null while the slot is pending.
    /// </summary>
    public int? Seq { get; }

    /// <summary>
    /// Workflow time (Unix ms) when the result was delivered. <c>Date.now()</c>
    /// returns this value while the script runs in response to the result.
    /// </summary>
    public long? AtMs { get; }

    /// <summary>
    /// For a pending timed suspend or retry, when it should be resumed.
    /// </summary>
    public DateTimeOffset? ResumeAt { get; }

    /// <summary>
    /// For a pending <c>waitForEvent</c>, the event names it accepts.
    /// </summary>
    public IReadOnlyList<string>? EventNames { get; }

    /// <summary>
    /// For a step that has been retried with <see cref="RetryableStepException"/>,
    /// how many attempts have failed so far.
    /// </summary>
    public int Attempt { get; }

    /// <summary>True when the slot has no result yet.</summary>
    public bool IsPending => Seq is null && Type != SuspendErrorType;

    internal const string StepType = "step";
    internal const string StepErrorType = "step_error";
    internal const string SuspendType = "suspend";
    internal const string SuspendErrorType = "suspend_error";
    internal const string RetryType = "retry";
}

/// <summary>
/// Writes results as JSON values rather than escaped strings, and reads version 2
/// entries, which kept results (and step error messages) in a <c>resultJson</c> string.
/// </summary>
internal sealed class JournalEntryConverter : JsonConverter<JournalEntry>
{
    public override JournalEntry Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        if (reader.TokenType != JsonTokenType.StartObject) throw new JsonException("Expected a journal entry object.");

        string? type = null, name = null, result = null, legacyResult = null, error = null, code = null;
        int? seq = null;
        long? atMs = null;
        DateTimeOffset? resumeAt = null;
        List<string>? eventNames = null;
        var attempt = 0;

        while (reader.Read() && reader.TokenType != JsonTokenType.EndObject)
        {
            var property = reader.GetString();
            reader.Read();
            if (reader.TokenType == JsonTokenType.Null)
            {
                // A JSON null result is a real value (a step that returned null), not a missing one.
                if (property == "result") result = "null";
                continue;
            }

            switch (property)
            {
                case "type": type = reader.GetString(); break;
                case "name": name = reader.GetString(); break;
                case "result":
                    using (var doc = JsonDocument.ParseValue(ref reader)) result = doc.RootElement.GetRawText();
                    break;
                case "resultJson": legacyResult = reader.GetString(); break;
                case "error": error = reader.GetString(); break;
                case "code": code = reader.GetString(); break;
                case "seq": seq = reader.GetInt32(); break;
                case "atMs": atMs = reader.GetInt64(); break;
                case "resumeAt": resumeAt = reader.GetDateTimeOffset(); break;
                case "attempt": attempt = reader.GetInt32(); break;
                case "eventNames":
                    eventNames = new List<string>();
                    while (reader.Read() && reader.TokenType != JsonTokenType.EndArray) eventNames.Add(reader.GetString() ?? "");
                    break;
                default: reader.Skip(); break;
            }
        }

        if (type is null) throw new JsonException("Journal entry is missing 'type'.");
        if (legacyResult is not null)
        {
            if (type == JournalEntry.StepErrorType) error ??= legacyResult;
            else result ??= legacyResult;
        }

        return new JournalEntry(type, name ?? "", result, seq, atMs, resumeAt, eventNames, attempt, error, code);
    }

    public override void Write(Utf8JsonWriter writer, JournalEntry value, JsonSerializerOptions options)
    {
        writer.WriteStartObject();
        writer.WriteString("type", value.Type);
        writer.WriteString("name", value.Name);
        if (value.ResultJson is not null)
        {
            writer.WritePropertyName("result");
            writer.WriteRawValue(value.ResultJson);
        }

        if (value.Error is not null) writer.WriteString("error", value.Error);
        if (value.Code is not null) writer.WriteString("code", value.Code);
        if (value.Seq is { } seq) writer.WriteNumber("seq", seq);
        if (value.AtMs is { } atMs) writer.WriteNumber("atMs", atMs);
        if (value.ResumeAt is { } resumeAt) writer.WriteString("resumeAt", resumeAt);
        if (value.EventNames is { } names)
        {
            writer.WriteStartArray("eventNames");
            foreach (var n in names) writer.WriteStringValue(n);
            writer.WriteEndArray();
        }

        if (value.Attempt != 0) writer.WriteNumber("attempt", value.Attempt);
        writer.WriteEndObject();
    }
}

/// <summary>
/// Serializable state of a suspended workflow. Contains the replay journal,
/// run metadata, and arguments — but not the script. The caller provides
/// the script at both start and resume time, allowing scripts to be updated
/// between suspensions as long as the journal remains compatible.
/// </summary>
public sealed class WorkflowState
{
    /// <summary>
    /// Current serialization format version. Version 3 added per-slot completion
    /// order, timestamps, pending placeholders, results stored as JSON values, and
    /// error codes. Version 2 states still resume.
    /// </summary>
    public const int CurrentVersion = 3;

    [JsonConstructor]
    public WorkflowState(
        string entryPoint,
        string argumentsJson,
        List<JournalEntry> journal,
        string runId,
        long startedAtMs,
        int version = CurrentVersion,
        Dictionary<string, string>? metadata = null,
        string? parentRunId = null,
        bool isRetry = false,
        bool usesLiveArgs = false)
    {
        EntryPoint = entryPoint;
        ArgumentsJson = argumentsJson;
        Journal = journal;
        RunId = runId;
        StartedAtMs = startedAtMs;
        Version = version;
        Metadata = metadata ?? new Dictionary<string, string>();
        ParentRunId = parentRunId;
        IsRetry = isRetry;
        UsesLiveArgs = usesLiveArgs;
    }

    /// <summary>
    /// True when the workflow was started with <see cref="WorkflowRunOptions.LiveArgs"/>.
    /// Resuming it requires the live arguments again.
    /// </summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public bool UsesLiveArgs { get; }

    public int Version { get; }
    public string EntryPoint { get; }
    public string ArgumentsJson { get; }
    public List<JournalEntry> Journal { get; }
    public string RunId { get; }
    public long StartedAtMs { get; }

    /// <summary>
    /// When this run was produced by <c>continueAsNew</c>, the previous run's
    /// <see cref="RunId"/>. Null for fresh runs. Useful for tracing across
    /// chained executions.
    /// </summary>
    public string? ParentRunId { get; }

    /// <summary>
    /// Arbitrary key-value metadata attached to the workflow state.
    /// Use this for orchestrator concerns like tags, tenant ID, priority, etc.
    /// Persisted across serialization/deserialization and carried into <c>continueAsNew</c>
    /// runs. The script can't see it; steps can, through <see cref="StepContext.Metadata"/>.
    /// </summary>
    public Dictionary<string, string> Metadata { get; }

    /// <summary>
    /// When true, the first pending suspension is a step retry (<see cref="RetryableStepException"/>).
    /// </summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public bool IsRetry { get; internal set; }

    /// <summary>
    /// The event names the workflow is waiting for across all pending <c>waitForEvent</c> calls.
    /// </summary>
    [JsonIgnore]
    public IReadOnlyList<string> PendingEventNames =>
        Journal.Where(e => e.IsPending && e.Type == JournalEntry.SuspendType && e.EventNames is not null)
            .SelectMany(e => e.EventNames!)
            .Distinct(StringComparer.Ordinal)
            .ToList();

    // Step results nest inside the state, so allow more than the 64 levels a result can have.
    internal const int MaxJsonDepth = 256;

    public string Serialize()
    {
        return JsonSerializer.Serialize(this, WorkflowJsonContext.Default.WorkflowState);
    }

    public static WorkflowState Deserialize(string json)
    {
        using var doc = JsonDocument.Parse(json, new JsonDocumentOptions { MaxDepth = MaxJsonDepth });
        if (doc.RootElement.ValueKind != JsonValueKind.Object)
            throw new JsonException("This isn't a saved workflow state: expected a JSON object.");
        foreach (var required in (ReadOnlySpan<string>)["entryPoint", "argumentsJson", "journal", "runId"])
        {
            if (!doc.RootElement.TryGetProperty(required, out var value) || value.ValueKind == JsonValueKind.Null)
                throw new JsonException($"This isn't a saved workflow state: '{required}' is missing.");
        }

        if (doc.RootElement.TryGetProperty("version", out var versionEl))
        {
            var version = versionEl.GetInt32();
            if (version > CurrentVersion)
            {
                throw new InvalidOperationException(
                    $"WorkflowState version {version} is newer than supported version {CurrentVersion}. Upgrade Jint.Workflows to resume this workflow.");
            }
        }

        return JsonSerializer.Deserialize(json, WorkflowJsonContext.Default.WorkflowState)
               ?? throw new JsonException("Failed to deserialize WorkflowState.");
    }
}

[JsonSerializable(typeof(WorkflowState))]
[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    MaxDepth = Jint.Workflows.WorkflowState.MaxJsonDepth,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
internal partial class WorkflowJsonContext : JsonSerializerContext;
