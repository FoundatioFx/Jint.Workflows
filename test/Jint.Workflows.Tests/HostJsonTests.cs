using System.Dynamic;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;

namespace Jint.Workflows.Tests;

/// <summary>
/// Host values become JSON through generated contracts first, so trimmed and AOT apps work.
/// The output must stay identical to what reflection-based System.Text.Json wrote before.
/// </summary>
public class HostJsonTests
{
    private const string Script = "async function main(...args) { const e = await waitForEvent('go'); return JSON.stringify(e); }";

    public static TheoryData<object?[]> Arguments() => new()
    {
        new object?[] { "text", 42, 3.5, true, null, 'c', (byte)1, -7L, 12.25m, 1.5f },
        new object?[] { Guid.Parse("6f9619ff-8b86-d011-b42d-00cf4fc964ff"), new DateTime(2025, 1, 2, 3, 4, 5, DateTimeKind.Utc), new DateTimeOffset(2025, 1, 2, 3, 4, 5, TimeSpan.FromHours(2)), TimeSpan.FromMinutes(90) },
        new object?[] { new Dictionary<string, object?> { ["a"] = 1, ["b"] = new object?[] { "x", null }, ["c"] = new Dictionary<string, string> { ["k"] = "v" } } },
        new object?[] { new List<object?> { 1, "two", new[] { 3, 4 } }, new[] { "s" }, new[] { 1.5, 2.5 } },
        new object?[] { JsonNode.Parse("""{"n":[1,2,{"x":"y"}]}"""), JsonDocument.Parse("[true]").RootElement },
        new object?[] { "unicode é ☃ <tag> & \"quote\" \u2028" },
        new object?[] { new { Name = "anon", Count = 2 }, new Poco { Title = "poco", Tags = ["a"] } },
    };

    [Theory]
    [MemberData(nameof(Arguments))]
    public async Task Arguments_MatchReflectionSerializer(object?[] args)
    {
        var workflow = new WorkflowEngine().EnableExternalEvents();

        var result = await workflow.RunWorkflowAsync(Script, "main", args);

        Assert.Equal(WorkflowStatus.Suspended, result.Status);
        Assert.Equal(JsonSerializer.Serialize<object?[]>(args), result.State!.ArgumentsJson);
    }

    [Fact]
    public async Task EventPayloads_KeepTheirShape()
    {
        var workflow = new WorkflowEngine().EnableExternalEvents();
        var suspended = await workflow.RunWorkflowAsync(Script, "main");

        dynamic expando = new ExpandoObject();
        expando.ok = true;
        var done = await workflow.RaiseEventAsync(Script, suspended.State!, "go", new Dictionary<string, object?> { ["poco"] = new Poco { Title = "t" }, ["expando"] = expando });

        Assert.Equal(WorkflowStatus.Completed, done.Status);
        Assert.Equal("""{"poco":{"Title":"t","Tags":null},"expando":{"ok":true}}""", done.Value!.AsString());
    }

    [Theory]
    [InlineData("\"green\"")]
    [InlineData("{\"approved\":true}")]
    [InlineData("[1,2]")]
    [InlineData("null")]
    public void AJsonNodePayload_NeedsNoReflection(string json)
    {
        // A context without reflection behind it: what a trimmed or WebAssembly app has.
        var workflow = new WorkflowEngine().EnableExternalEvents()
            .UseJsonSerializerOptions(new JsonSerializerOptions { TypeInfoResolver = PocoContext.Default });
        const string script = "async function main() { return JSON.stringify(await waitForEvent('go')); }";
        var state = workflow.RunWorkflow(script, "main").State!;
        var result = workflow.RaiseEvent(script, state, "go", System.Text.Json.Nodes.JsonNode.Parse(json));
        Assert.Equal(json, result.Value!.AsString());
    }

    [Fact]
    public async Task UseJsonSerializerOptions_AppliesTheHostsContextAndPolicy()
    {
        var workflow = new WorkflowEngine().EnableExternalEvents()
            .UseJsonSerializerOptions(new JsonSerializerOptions { TypeInfoResolver = PocoContext.Default, PropertyNamingPolicy = JsonNamingPolicy.CamelCase });
        var suspended = await workflow.RunWorkflowAsync(Script, "main", new Poco { Title = "first" });

        var done = await workflow.RaiseEventAsync(Script, suspended.State!, "go", new Poco { Title = "t", Tags = ["x"] });

        Assert.Equal("""[{"title":"first","tags":null}]""", suspended.State!.ArgumentsJson);
        Assert.Equal("""{"title":"t","tags":["x"]}""", done.Value!.AsString());
    }

    [Fact]
    public async Task TimeoutEvent_StillDeliversTheTimeoutMarker()
    {
        var workflow = new WorkflowEngine().EnableExternalEvents();
        const string script = "async function main() { try { await waitForEvent('go', { timeout: '1h' }); return 'event'; } catch (e) { return 'timed out: ' + e.message; } }";
        var suspended = await workflow.RunWorkflowAsync(script, "main");

        var done = await workflow.TimeoutEventAsync(script, suspended.State!);

        Assert.Equal(WorkflowStatus.Completed, done.Status);
        Assert.StartsWith("timed out", done.Value!.AsString());
    }

    public sealed class Poco
    {
        public string? Title { get; set; }
        public string[]? Tags { get; set; }
    }
}

[JsonSerializable(typeof(HostJsonTests.Poco))]
internal partial class PocoContext : JsonSerializerContext;
