using System.Reflection;
using System.Runtime.InteropServices.JavaScript;

[assembly: System.Runtime.Versioning.SupportedOSPlatform("browser")]

namespace Jint.Workflows.Playground;

internal static class Program
{
    // The runtime calls Main when it starts; the worker then calls the exports below.
    public static void Main()
    {
    }
}

/// <summary>Functions the worker supplies with <c>setModuleImports("playground", ...)</c>.</summary>
internal static partial class PageInterop
{
    /// <summary>Posts trace events to the page while an activation runs.</summary>
    [JSImport("trace", "playground")]
    internal static partial void Trace(string json);
}

/// <summary>The functions playground/web/public/worker.js calls.</summary>
public static partial class PlaygroundExports
{
    /// <summary>The versions of Jint.Workflows and Jint, as JSON.</summary>
    [JSExport]
    public static string Versions() =>
        $$"""{"workflows":"{{Version(typeof(WorkflowEngine))}}","jint":"{{Version(typeof(Jint.Engine))}}"}""";

    /// <summary>Runs one activation (JSON of <see cref="PlaygroundRequest"/>) and returns a <see cref="PlaygroundResponse"/> as JSON.</summary>
    [JSExport]
    public static Task<string> Activate(string request) => PlaygroundRunner.ActivateAsync(request);

    private static string Version(Type type)
    {
        var version = type.Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "";
        var plus = version.IndexOf('+');
        return plus < 0 ? version : version[..plus];
    }
}
