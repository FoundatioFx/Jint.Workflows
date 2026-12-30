using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Serialization;
using Acornima;
using Acornima.Ast;
using Jint.Native;
using Jint.Native.Function;
using Jint.Runtime.Interop;

namespace Jint.Workflows.Playground;

/// <summary>
/// Records the path one activation takes through the script, so the designer can highlight the
/// blocks that ran and the one that's running now. Nothing in the script is instrumented:
/// <list type="bullet">
/// <item>Jint's debugger reports every statement it executes. Statements are identified by their
/// start offset in the script, which the designer maps back to the block it generated there.</item>
/// <item>The script's host functions (steps, <c>sleep</c>, <c>waitForEvent</c>) are wrapped, so each
/// call is reported with where it was made, its arguments and, when it settles, its result.</item>
/// </list>
/// <see cref="WorkflowEngine.IsReplaying"/> tells the two halves of an activation apart: the replay
/// of what earlier activations already did, and the new work.
/// <para>
/// Events are batched and handed to <see cref="Sink"/> while the activation runs; the worker posts
/// them to the page, which is what makes the highlighting live. A host does the same thing with
/// a debugger hook and its own transport (SignalR, server-sent events...).
/// </para>
/// </summary>
internal sealed class ExecutionTracer
{
    private const int MaxCalls = 500;
    private const int MaxValueChars = 2_000;

    private readonly HashSet<long> _scriptNodes = new();
    // Statement start -> the statements around it, up to the enclosing function declaration. When an await
    // resumes, Jint re-enters those statements on the way back to where it was; they didn't run again.
    private readonly Dictionary<int, int[]> _enclosing = new();
    private readonly HashSet<int> _resuming = new();
    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private readonly Dictionary<int, int> _pendingLive = new();
    private readonly Dictionary<int, int> _pendingReplay = new();
    private readonly Dictionary<int, int> _liveHits = new();
    private readonly Dictionary<int, int> _replayHits = new();
    private readonly List<TraceCall> _calls = new();
    private int _lastOffset = -1;
    private bool _dirty;

    public ExecutionTracer(string script)
    {
        CollectNodes(script);
    }

    /// <summary>Called with each batch of events as JSON. The worker posts them to the page.</summary>
    public static Action<string>? Sink { get; set; } = PageInterop.Trace;

    public WorkflowEngine? Workflow { get; set; }

    private bool Replaying => Workflow?.IsReplaying ?? false;

    /// <summary>Turns on the debugger hook. Call from the engine's <c>configure</c> callback.</summary>
    public static void Configure(Options options) => options.DebugMode();

    /// <summary>Subscribes to the statements the engine runs. Call from the engine's <c>setup</c> callback.</summary>
    public void Attach(Engine engine)
    {
        engine.Debugger.Skip += (_, info) =>
        {
            if (info.CurrentNode is { } node) Hit(node);
            return Jint.Runtime.Debugger.StepMode.None;
        };
    }

    /// <summary>
    /// Wraps the script's host functions so every call is reported. Call from the engine's
    /// <c>postSetup</c> callback, after the engine has installed them.
    /// </summary>
    public void WrapFunctions(Engine engine, IEnumerable<string> names)
    {
        foreach (var name in names)
        {
            if (engine.GetValue(name) is not Function original) continue;
            var functionName = name;
            engine.SetValue(name, new ClrFunction(engine, name, (thisObj, args) =>
            {
                var call = BeginCall(engine, functionName, args);
                JsValue result;
                try
                {
                    result = original.Call(thisObj, args);
                }
                catch (Exception ex)
                {
                    EndCall(call, ok: false, ex is Jint.Runtime.JavaScriptException js ? Describe(engine, js.Error) : ex.Message);
                    throw;
                }

                if (result.IsPromise())
                {
                    if (result.AsObject().Get("then") is Function thenFn)
                    {
                        thenFn.Call(result, new JsValue[]
                        {
                            new ClrFunction(engine, "", (_, a) => { EndCall(call, ok: true, Json(engine, a.Length > 0 ? a[0] : JsValue.Undefined)); return JsValue.Undefined; }),
                            new ClrFunction(engine, "", (_, a) => { EndCall(call, ok: false, Describe(engine, a.Length > 0 ? a[0] : JsValue.Undefined)); return JsValue.Undefined; }),
                        });
                    }
                }
                else
                {
                    EndCall(call, ok: true, Json(engine, result));
                }

                return result;
            }));
        }
    }

    private void Hit(Node node)
    {
        var start = node.Range.Start;
        if (!_scriptNodes.Contains(Key(start, node.Range.End))) return;
        // Coming back into a statement after an await isn't new progress, so it doesn't move "last" either:
        // a failure that unwinds through Promise.all still points at the statement that threw.
        if (_resuming.Remove(start)) return;
        _lastOffset = start;
        var replaying = Replaying;
        Increment(replaying ? _pendingReplay : _pendingLive, start);
        Increment(replaying ? _replayHits : _liveHits, start);
        _dirty = true;
    }

    private TraceCall? BeginCall(Engine engine, string name, JsValue[] args)
    {
        // If this call is awaited, the statement (and the ones around it) are re-entered when it settles.
        if (_lastOffset >= 0)
        {
            _resuming.Add(_lastOffset);
            if (_enclosing.TryGetValue(_lastOffset, out var outer)) _resuming.UnionWith(outer);
        }

        if (_calls.Count >= MaxCalls) return null;
        var call = new TraceCall
        {
            Seq = _calls.Count,
            Name = name,
            // The statement making the call is the last one the debugger reported.
            Offset = _lastOffset,
            ArgsJson = args.Select(a => Json(engine, a) ?? "undefined").ToList(),
            Replayed = Replaying,
            StartedMs = Elapsed(),
            Status = "running",
        };
        _calls.Add(call);
        Flush(new TraceEvent { Kind = "call", Call = call });
        return call;
    }

    private void EndCall(TraceCall? call, bool ok, string? value)
    {
        if (call is null || call.Status != "running") return;
        call.Status = ok ? "ok" : "error";
        if (ok) call.ResultJson = value; else call.Error = value;
        call.DurationMs = Math.Round(Elapsed() - call.StartedMs, 1);
        Flush(new TraceEvent { Kind = "settle", Call = call });
    }

    /// <summary>Sends the statements run since the last batch, with an optional call event.</summary>
    public void Flush(TraceEvent? evt = null)
    {
        if (Sink is null) { _pendingLive.Clear(); _pendingReplay.Clear(); _dirty = false; return; }

        evt ??= new TraceEvent { Kind = "hits" };
        if (_dirty)
        {
            evt.Live = Snapshot(_pendingLive);
            evt.Replay = Snapshot(_pendingReplay);
            evt.Last = _lastOffset;
            _pendingLive.Clear();
            _pendingReplay.Clear();
            _dirty = false;
        }
        else if (evt.Kind == "hits") return;
        try
        {
            Sink(JsonSerializer.Serialize(evt, TraceJson.Default.TraceEvent));
        }
        catch (Exception)
        {
            // The page is only watching; a failed post never fails the workflow.
        }
    }

    /// <summary>Everything this activation ran, for the response.</summary>
    public PlaygroundTrace Result()
    {
        // Calls that never settled are what the run is waiting on (or what was running when it faulted).
        foreach (var call in _calls.Where(c => c.Status == "running")) call.Status = "pending";
        return new PlaygroundTrace
        {
            Live = Snapshot(_liveHits) ?? [],
            Replay = Snapshot(_replayHits) ?? [],
            Last = _lastOffset,
            Calls = _calls,
        };
    }

    private double Elapsed() => Math.Round(_clock.Elapsed.TotalMilliseconds, 1);

    private static Dictionary<string, int>? Snapshot(Dictionary<int, int> hits) =>
        hits.Count == 0 ? null : hits.ToDictionary(h => h.Key.ToString(System.Globalization.CultureInfo.InvariantCulture), h => h.Value);

    private static void Increment(Dictionary<int, int> hits, int offset) =>
        hits[offset] = hits.TryGetValue(offset, out var n) ? n + 1 : 1;

    private static long Key(int start, int end) => ((long)start << 32) | (uint)end;

    /// <summary>
    /// The ranges of every node in the workflow script. The engine also runs its own JavaScript
    /// (the waitForEvent polyfill, the runner), and only statements from the script itself count.
    /// </summary>
    private void CollectNodes(string script)
    {
        Node root;
        try
        {
            root = new Parser().ParseScript(script);
        }
        catch (Exception)
        {
            try { root = new Parser().ParseModule(script); }
            catch (Exception) { return; }
        }

        var stack = new Stack<(Node Node, int[] Enclosing)>();
        stack.Push((root, []));
        while (stack.Count > 0)
        {
            var (node, enclosing) = stack.Pop();
            _scriptNodes.Add(Key(node.Range.Start, node.Range.End));
            var inner = enclosing;
            if (node is FunctionDeclaration)
            {
                inner = [];
            }
            // A function expression keeps the statements around it: in `await Promise.all([(async () => { ... })()])`
            // the outer statement is re-entered when the branches finish, just like the branch's own statements.
            else if (node is Statement and not BlockStatement and not FunctionBody)
            {
                _enclosing[node.Range.Start] = enclosing;
                inner = [.. enclosing, node.Range.Start];
            }

            foreach (var child in node.ChildNodes) if (child is not null) stack.Push((child, inner));
        }
    }

    private static string? Json(Engine engine, JsValue value)
    {
        if (value.IsUndefined()) return null;
        try
        {
            var json = new Jint.Native.Json.JsonSerializer(engine).Serialize(value);
            if (json.IsUndefined()) return null;
            var text = json.AsString();
            return text.Length > MaxValueChars ? text[..MaxValueChars] + "…" : text;
        }
        catch (Exception)
        {
            return JsonSerializer.Serialize(value.ToString(), HostJsonStrings.Default.String);
        }
    }

    private static string Describe(Engine engine, JsValue error)
    {
        if (error is Jint.Native.Object.ObjectInstance obj)
        {
            var name = obj.GetOwnProperty("name") is { } n && n.IsDataDescriptor() ? n.Value?.ToString() : null;
            var message = obj.GetOwnProperty("message") is { } m && m.IsDataDescriptor() ? m.Value?.ToString() : null;
            if (message is not null) return $"{name ?? obj.Get("name").ToString()}: {message}";
        }

        return error.ToString();
    }
}

public sealed class TraceCall
{
    public int Seq { get; set; }
    public string Name { get; set; } = "";
    /// <summary>Start offset of the statement that made the call.</summary>
    public int Offset { get; set; }
    public List<string> ArgsJson { get; set; } = [];
    public string? ResultJson { get; set; }
    public string? Error { get; set; }
    /// <summary>True when the call was answered from the journal instead of running.</summary>
    public bool Replayed { get; set; }
    /// <summary><c>running</c>, <c>ok</c>, <c>error</c>, or <c>pending</c> when the activation ended first.</summary>
    public string Status { get; set; } = "running";
    public double StartedMs { get; set; }
    public double DurationMs { get; set; }
}

public sealed class TraceEvent
{
    /// <summary><c>hits</c>, <c>call</c> or <c>settle</c>.</summary>
    public string Kind { get; set; } = "hits";
    /// <summary>Statement start offset → times run, since the previous event.</summary>
    public Dictionary<string, int>? Live { get; set; }
    public Dictionary<string, int>? Replay { get; set; }
    public int? Last { get; set; }
    public TraceCall? Call { get; set; }
}

public sealed class PlaygroundTrace
{
    public Dictionary<string, int> Live { get; set; } = [];
    public Dictionary<string, int> Replay { get; set; } = [];
    public int Last { get; set; } = -1;
    public List<TraceCall> Calls { get; set; } = [];
}

[JsonSerializable(typeof(TraceEvent))]
[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
internal partial class TraceJson : JsonSerializerContext;
