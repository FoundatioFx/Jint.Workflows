using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Jint.Native;
using Jint.Runtime.Interop;

namespace Jint.Workflows.Playground;

/// <summary>What the page asks for: one activation of a workflow.</summary>
public sealed class PlaygroundRequest
{
    /// <summary>
    /// <c>start</c>, <c>resume</c> (timers, retries and continued runs), <c>event</c>, <c>timeout</c>, or
    /// <c>replay</c>: check the saved state against the script without running anything (ReplayWorkflowAsync).
    /// With <see cref="Trace"/>, a replay shows the path a saved run took and where it's waiting.
    /// </summary>
    public string Action { get; set; } = "start";
    public string Script { get; set; } = "";
    public string EntryPoint { get; set; } = "main";
    /// <summary>The arguments to start with, as a JSON array.</summary>
    public string? ArgsJson { get; set; }
    public string? StateJson { get; set; }
    /// <summary>The playground's virtual clock, in Unix milliseconds.</summary>
    public long NowMs { get; set; }
    /// <summary>The pending suspension to resume or time out. By default, the timer due soonest.</summary>
    public int? SuspensionId { get; set; }
    public string? EventName { get; set; }
    public string? PayloadJson { get; set; }
    /// <summary>Report the path the script takes (see <see cref="ExecutionTracer"/>).</summary>
    public bool Trace { get; set; }
    /// <summary>Multiplies the simulated steps' delays: 0 is instant, 4 is slow enough to watch.</summary>
    public double StepDelayScale { get; set; } = 1;
}

public sealed class PlaygroundResponse
{
    public string Status { get; set; } = "";
    public string? ValueJson { get; set; }
    public PlaygroundError? Error { get; set; }
    public string? StateJson { get; set; }
    public int StateBytes { get; set; }
    public string? RunId { get; set; }
    public string? ParentRunId { get; set; }
    public List<PlaygroundSuspension> Suspensions { get; set; } = [];
    public List<PlaygroundJournalEntry> Journal { get; set; } = [];
    public List<PlaygroundLog> Logs { get; set; } = [];
    public long NowMs { get; set; }
    public double ElapsedMs { get; set; }
    public PlaygroundTrace? Trace { get; set; }
}

public sealed class PlaygroundError
{
    public string Name { get; set; } = "Error";
    public string Message { get; set; } = "";
    public string? Code { get; set; }
    public string? Step { get; set; }
}

public sealed class PlaygroundSuspension
{
    public int Id { get; set; }
    /// <summary><c>sleep</c>, <c>event</c>, <c>retry</c> or <c>suspend</c>.</summary>
    public string Kind { get; set; } = "";
    public string Name { get; set; } = "";
    public List<string>? EventNames { get; set; }
    public long? ResumeAtMs { get; set; }
    public int Attempt { get; set; }
}

public sealed class PlaygroundJournalEntry
{
    public int Slot { get; set; }
    public string Type { get; set; } = "";
    public string Name { get; set; } = "";
    public string? ResultJson { get; set; }
    public string? Error { get; set; }
    public string? Code { get; set; }
    public int? Seq { get; set; }
    public long? AtMs { get; set; }
    public long? ResumeAtMs { get; set; }
    public List<string>? EventNames { get; set; }
    public int Attempt { get; set; }
    public bool Pending { get; set; }
}

public sealed class PlaygroundLog
{
    /// <summary><c>console</c> for script output, <c>step</c> for a host step that ran.</summary>
    public string Kind { get; set; } = "console";
    public string Level { get; set; } = "log";
    public string Text { get; set; } = "";
    public long AtMs { get; set; }
}

[JsonSerializable(typeof(PlaygroundRequest))]
[JsonSerializable(typeof(PlaygroundResponse))]
[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
internal partial class PlaygroundJson : JsonSerializerContext;

/// <summary>
/// Runs one activation the way a real host does: deserialize the saved state, build a fresh
/// <see cref="WorkflowEngine"/>, run until the script finishes or suspends, and serialize the
/// state again. Nothing survives between activations except the JSON the page holds.
/// </summary>
internal static class PlaygroundRunner
{
    public static async Task<string> ActivateAsync(string requestJson)
    {
        var stopwatch = Stopwatch.StartNew();
        var request = JsonSerializer.Deserialize(requestJson, PlaygroundJson.Default.PlaygroundRequest) ?? new PlaygroundRequest();
        var clock = new PlaygroundClock(request.NowMs);
        var logs = new List<PlaygroundLog>();
        var response = new PlaygroundResponse();

        var tracer = request.Trace ? new ExecutionTracer(request.Script) : null;
        try
        {
            var workflow = CreateWorkflow(clock, logs, tracer, request.StepDelayScale);
            if (request.Action == "replay")
            {
                var state = WorkflowState.Deserialize(request.StateJson ?? throw new InvalidOperationException("There is no saved state to replay."));
                var replay = await workflow.ReplayWorkflowAsync(request.Script, state);
                response.Status = replay.IsCompatible ? "Replayed" : "Faulted";
                if (replay.Exception is { } ex) response.Error = DescribeError(ex);
                response.StateJson = request.StateJson;
                response.StateBytes = System.Text.Encoding.UTF8.GetByteCount(request.StateJson);
                // What the saved run is waiting on, so the page can carry on from here.
                for (var i = 0; i < state.Journal.Count; i++)
                {
                    var e = state.Journal[i];
                    if (!e.IsPending) continue;
                    response.Suspensions.Add(new PlaygroundSuspension
                    {
                        Id = i,
                        Kind = e.Type == "retry" ? "retry" : e.EventNames is not null ? "event" : e.Name == "sleep" ? "sleep" : "suspend",
                        Name = e.Name,
                        EventNames = e.EventNames?.ToList(),
                        ResumeAtMs = e.ResumeAt?.ToUnixTimeMilliseconds(),
                        Attempt = e.Attempt,
                    });
                }
            }
            else
            {
                var result = await RunAsync(workflow, request);
                Describe(result, response);
            }
        }
        catch (Exception ex)
        {
            // Misuse the library refuses (a bad event name, a corrupt state): show it, don't crash the worker.
            response.Status = "Error";
            response.Error = new PlaygroundError { Name = ex.GetType().Name, Message = ex.Message };
            if (request.StateJson is not null) response.StateJson = request.StateJson;
        }

        if (tracer is not null)
        {
            tracer.Flush();
            response.Trace = tracer.Result();
        }

        response.Logs = logs;
        response.NowMs = clock.NowMs;
        response.ElapsedMs = Math.Round(stopwatch.Elapsed.TotalMilliseconds, 1);
        return JsonSerializer.Serialize(response, PlaygroundJson.Default.PlaygroundResponse);
    }

    private static Task<WorkflowResult> RunAsync(WorkflowEngine workflow, PlaygroundRequest request)
    {
        if (request.Action == "start")
        {
            var args = ParseArgs(request.ArgsJson);
            return workflow.RunWorkflowAsync(request.Script, request.EntryPoint, args);
        }

        var state = WorkflowState.Deserialize(request.StateJson ?? throw new InvalidOperationException("There is no saved state to resume."));
        var options = new WorkflowRunOptions { SuspensionId = request.SuspensionId };
        return request.Action switch
        {
            "resume" => workflow.ResumeWorkflowAsync(request.Script, state, null, options),
            "timeout" => workflow.TimeoutEventAsync(request.Script, state, options),
            "event" => workflow.RaiseEventAsync(request.Script, state, request.EventName ?? "", ParseNode(request.PayloadJson)),
            _ => throw new InvalidOperationException($"Unknown action '{request.Action}'."),
        };
    }

    private static WorkflowEngine CreateWorkflow(PlaygroundClock clock, List<PlaygroundLog> logs, ExecutionTracer? tracer, double stepDelayScale)
    {
        var stepNames = new List<string>();
        var workflow = new WorkflowEngine(
            configure: options =>
            {
                options
                    .LimitRecursion(256)
                    .MaxStatements(5_000_000)
                    .TimeoutInterval(TimeSpan.FromSeconds(5))
                    .LimitMemory(200_000_000);
                if (tracer is not null) ExecutionTracer.Configure(options);
            },
            setup: engine =>
            {
                InstallConsole(engine, clock, logs);
                tracer?.Attach(engine);
            },
            postSetup: tracer is null ? null : engine => tracer.WrapFunctions(engine, ["sleep", "waitForEvent", "continueAsNew", .. stepNames]),
            timeProvider: clock);
        if (tracer is not null) tracer.Workflow = workflow;

        workflow.RegisterSuspendFunction("sleep", args => DurationParser.Parse(args.Length > 0 ? args[0] : null, clock));
        workflow.EnableExternalEvents();
        workflow.UseLimits(new WorkflowLimits { MaxJournalEntries = 2_000, MaxStateBytes = 1_000_000, MaxResultBytes = 100_000 });
        stepNames.AddRange(SimulatedSteps.Register(workflow, clock, logs, Math.Clamp(stepDelayScale, 0, 10)));
        return workflow;
    }

    private static void InstallConsole(Engine engine, PlaygroundClock clock, List<PlaygroundLog> logs)
    {
        var console = new Jint.Native.JsObject(engine);
        foreach (var level in new[] { "log", "info", "warn", "error", "debug" })
        {
            var name = level;
            console.Set(name, new ClrFunction(engine, name, (_, args) =>
            {
                if (logs.Count < 1_000)
                    logs.Add(new PlaygroundLog { Kind = "console", Level = name, Text = Format(engine, args), AtMs = clock.NowMs });
                return JsValue.Undefined;
            }));
        }

        engine.SetValue("console", console);
    }

    private static string Format(Engine engine, JsValue[] args)
    {
        var serializer = new Jint.Native.Json.JsonSerializer(engine);
        var parts = new List<string>(args.Length);
        foreach (var arg in args)
        {
            if (arg.IsString()) { parts.Add(arg.AsString()); continue; }

            if (arg.IsObject() && arg is not Jint.Native.Function.Function)
            {
                try
                {
                    var json = serializer.Serialize(arg);
                    if (!json.IsUndefined()) { parts.Add(json.AsString()); continue; }
                }
                catch (Exception)
                {
                    // Cyclic or hostile values print as their string form.
                }
            }

            parts.Add(arg.ToString());
        }

        var text = string.Join(" ", parts);
        return text.Length > 2_000 ? text[..2_000] + "…" : text;
    }

    private static void Describe(WorkflowResult result, PlaygroundResponse response)
    {
        response.Status = result.Status.ToString();

        if (result.Status == WorkflowStatus.Completed && result.Value is { } value)
            response.ValueJson = ToJson(value);

        if (result.Exception is { } ex)
            response.Error = DescribeError(ex);

        if (result.State is { } state)
        {
            response.StateJson = state.Serialize();
            response.StateBytes = System.Text.Encoding.UTF8.GetByteCount(response.StateJson);
            response.RunId = state.RunId;
            response.ParentRunId = state.ParentRunId;
            for (var i = 0; i < state.Journal.Count; i++)
            {
                var e = state.Journal[i];
                response.Journal.Add(new PlaygroundJournalEntry
                {
                    Slot = i,
                    Type = e.Type,
                    Name = e.Name,
                    ResultJson = e.ResultJson,
                    Error = e.Error,
                    Code = e.Code,
                    Seq = e.Seq,
                    AtMs = e.AtMs,
                    ResumeAtMs = e.ResumeAt?.ToUnixTimeMilliseconds(),
                    EventNames = e.EventNames?.ToList(),
                    Attempt = e.Attempt,
                    Pending = e.IsPending,
                });
            }
        }

        foreach (var s in result.Suspensions)
        {
            response.Suspensions.Add(new PlaygroundSuspension
            {
                Id = s.Id,
                Kind = s.IsRetry ? "retry" : s.IsEventWait ? "event" : s.FunctionName == "sleep" ? "sleep" : "suspend",
                Name = s.FunctionName,
                EventNames = s.EventNames?.ToList(),
                ResumeAtMs = s.ResumeAt?.ToUnixTimeMilliseconds(),
                Attempt = s.Attempt,
            });
        }
    }

    private static PlaygroundError DescribeError(Exception ex)
    {
        if (ex is WorkflowFaultedException faulted && faulted.Error is Jint.Native.Object.ObjectInstance error)
        {
            return new PlaygroundError
            {
                Name = Read(error, "name") ?? "Error",
                Message = Read(error, "message") ?? faulted.Message,
                Code = Read(error, "code"),
                Step = Read(error, "step"),
            };
        }

        return new PlaygroundError { Name = ex.GetType().Name, Message = ex.Message };
    }

    private static string? Read(Jint.Native.Object.ObjectInstance error, string name)
    {
        // Data properties only (name is inherited): never run a getter the script defined.
        for (var o = error; o is not null; o = o.Prototype)
        {
            var property = o.GetOwnProperty(name);
            if (property == Jint.Runtime.Descriptors.PropertyDescriptor.Undefined) continue;
            return property.IsDataDescriptor() && property.Value is { } v && !v.IsUndefined() && !v.IsNull() ? v.ToString() : null;
        }

        return null;
    }

    private static string? ToJson(JsValue value)
    {
        try
        {
            var engine = new Engine();
            var json = new Jint.Native.Json.JsonSerializer(engine).Serialize(value, JsValue.Undefined, new JsString("  "));
            return json.IsUndefined() ? null : json.AsString();
        }
        catch (Exception)
        {
            return JsonSerializer.Serialize(value.ToString(), HostJsonStrings.Default.String);
        }
    }

    private static object?[] ParseArgs(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return [];
        var node = JsonNode.Parse(json);
        if (node is JsonArray array) return array.Select(n => (object?)n?.DeepClone()).ToArray();
        return [node];
    }

    private static JsonNode? ParseNode(string? json) => string.IsNullOrWhiteSpace(json) ? null : JsonNode.Parse(json);
}

[JsonSerializable(typeof(string))]
internal partial class HostJsonStrings : JsonSerializerContext;

/// <summary>The playground's clock: the page owns it, so "skip ahead" can move it to a timer's due time.</summary>
internal sealed class PlaygroundClock(long nowMs) : TimeProvider
{
    public long NowMs { get; } = nowMs;

    public override DateTimeOffset GetUtcNow() => DateTimeOffset.FromUnixTimeMilliseconds(NowMs);
}
