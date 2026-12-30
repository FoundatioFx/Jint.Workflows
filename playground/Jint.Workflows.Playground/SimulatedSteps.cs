using System.Globalization;
using System.Text;

namespace Jint.Workflows.Playground;

/// <summary>
/// The playground's host: step functions that stand in for an LLM, email, payments and so on.
/// They are canned and deterministic, and each one logs when it really runs, so you can see
/// that a replay skips steps whose results are already journaled.
/// playground/web/src/workflow.d.ts describes them to the editor; keep the two in sync.
/// </summary>
internal static class SimulatedSteps
{
    /// <summary>Registers the steps and returns their names.</summary>
    public static List<string> Register(WorkflowEngine workflow, PlaygroundClock clock, List<PlaygroundLog> logs, double delayScale = 1)
    {
        var names = new List<string>();
        Task Delay(int ms, CancellationToken ct) => delayScale <= 0 ? Task.CompletedTask : Task.Delay((int)(ms * delayScale), ct);
        void Step(string name, int delayMs, Func<object?[], object?> body)
        {
            names.Add(name);
            workflow.RegisterStepFunction(name, async (args, ct) =>
            {
                logs.Add(new PlaygroundLog { Kind = "step", Text = $"{name}({Describe(args)})", AtMs = clock.NowMs });
                await Delay(delayMs, ct);
                return body(args);
            });
        }

        Step("askLLM", 250, args => AskLlm(Text(args, 0), Text(args, 1)));
        Step("classify", 120, args => Classify(Text(args, 0), args.Length > 1 ? args[1] as object[] : null));
        Step("scoreDraft", 120, args => ScoreDraft(Text(args, 0)));
        Step("sendEmail", 60, args => Obj(("id", "em_" + Hash(Text(args, 0) + Text(args, 1) + clock.NowMs)), ("to", Text(args, 0))));
        Step("notifySlack", 40, args => Obj(("ok", true), ("channel", Text(args, 0))));
        Step("getUser", 40, args => GetUser(Text(args, 0)));
        Step("hasLoggedInSince", 40, args => Text(args, 0).Contains("active", StringComparison.OrdinalIgnoreCase));
        Step("lookupOrder", 60, args => Obj(("id", Text(args, 0)), ("status", "delayed"), ("carrier", "Parcelly"), ("etaDays", 2)));
        Step("fetchHeadlines", 80, args => Headlines(Text(args, 0), clock));
        Step("refundOrder", 80, args => Obj(("refundId", "rf_" + Hash(Text(args, 0))), ("amountCents", Number(args, 1))));

        // Fails twice with a durable retry, then succeeds: the run suspends between attempts.
        names.Add("chargeCard");
        workflow.RegisterStepFunction("chargeCard", async (args, ct) =>
        {
            var attempt = StepContext.Current?.Attempt ?? 1;
            logs.Add(new PlaygroundLog { Kind = "step", Text = $"chargeCard({Describe(args)}) attempt {attempt}", AtMs = clock.NowMs });
            await Delay(80, ct);
            if (attempt < 3)
                throw new RetryableStepException("Payment gateway busy (503)", TimeSpan.FromMinutes(attempt * 5));
            return Obj(("chargeId", "ch_" + Hash(StepContext.Current?.StepId ?? Text(args, 0))), ("attempt", attempt));
        });
        return names;
    }

    private static string AskLlm(string prompt, string system)
    {
        var p = prompt.ToLowerInvariant();
        if (p.Contains("revise") || p.Contains("improve"))
            return Quote(prompt) is { Length: > 0 } q ? q + " (revised: shorter, friendlier, with a clear next step)" : "Revised draft (revised: shorter, friendlier, with a clear next step)";
        if (p.Contains("summar"))
            return "Summary: three stories worth reading today: a new open-source release, a security advisory, and a benchmark write-up.";
        if (p.Contains("reply") || p.Contains("respond") || p.Contains("draft"))
            return "Hi! Sorry for the wait. Your order shipped yesterday and should arrive in 2 days. Here's the tracking link: https://example.com/track/123";
        if (p.Contains("plan"))
            return "1. Look up the order\n2. Check the delivery estimate\n3. Offer a refund if it's more than 5 days late";
        if (p.Contains("translate"))
            return "¡Hola! Gracias por escribirnos.";
        return $"(demo model) You asked: \"{(prompt.Length > 80 ? prompt[..80] + "…" : prompt)}\"" + (system.Length > 0 ? $" as \"{system}\"" : "");
    }

    private static string Quote(string prompt)
    {
        var start = prompt.IndexOf('"');
        var end = prompt.LastIndexOf('"');
        return start >= 0 && end > start ? prompt[(start + 1)..end] : "";
    }

    private static string Classify(string text, object[]? labels)
    {
        var options = labels?.Select(l => l?.ToString() ?? "").Where(l => l.Length > 0).ToArray() ?? [];
        if (options.Length == 0) return "other";
        var t = text.ToLowerInvariant();
        foreach (var label in options)
            if (t.Contains(label.ToLowerInvariant())) return label;
        if ((t.Contains("refund") || t.Contains("charge") || t.Contains("invoice")) && options.Contains("billing")) return "billing";
        if ((t.Contains("where") || t.Contains("order") || t.Contains("late")) && options.Contains("shipping")) return "shipping";
        if ((t.Contains("error") || t.Contains("crash") || t.Contains("bug")) && options.Contains("technical")) return "technical";
        return options[^1];
    }

    private static Dictionary<string, object?> ScoreDraft(string draft)
    {
        var revisions = CountOf(draft, "(revised");
        var score = Math.Min(10, 5 + revisions * 2);
        var feedback = score >= 8 ? "Clear and friendly. Ship it." : revisions == 0 ? "Too long, and it doesn't say what happens next." : "Better. Still a little stiff.";
        return Obj(("score", score), ("feedback", feedback));
    }

    private static Dictionary<string, object?> GetUser(string id) => Obj(
        ("id", id),
        ("name", id.Contains("active", StringComparison.OrdinalIgnoreCase) ? "Grace Hopper" : "Ada Lovelace"),
        ("email", id.Contains("active", StringComparison.OrdinalIgnoreCase) ? "grace@example.com" : "ada@example.com"),
        ("plan", "trial"));

    private static List<object?> Headlines(string topic, PlaygroundClock clock)
    {
        var day = clock.GetUtcNow().ToString("MMM d", CultureInfo.InvariantCulture);
        var t = topic.Length == 0 ? "tech" : topic;
        return
        [
            Obj(("title", $"{day}: a new {t} release ships"), ("url", "https://example.com/1")),
            Obj(("title", $"{day}: security advisory for a popular {t} package"), ("url", "https://example.com/2")),
            Obj(("title", $"{day}: benchmarks, revisited"), ("url", "https://example.com/3")),
        ];
    }

    private static Dictionary<string, object?> Obj(params (string Key, object? Value)[] pairs)
    {
        var result = new Dictionary<string, object?>(pairs.Length);
        foreach (var (key, value) in pairs) result[key] = value;
        return result;
    }

    private static string Text(object?[] args, int index) => index < args.Length && args[index] is { } v ? Convert.ToString(v, CultureInfo.InvariantCulture) ?? "" : "";

    private static double Number(object?[] args, int index) => index < args.Length && args[index] is double d ? d : 0;

    private static int CountOf(string text, string value)
    {
        var count = 0;
        for (var i = text.IndexOf(value, StringComparison.Ordinal); i >= 0; i = text.IndexOf(value, i + value.Length, StringComparison.Ordinal)) count++;
        return count;
    }

    private static string Hash(string value)
    {
        var hash = 2166136261u;
        foreach (var b in Encoding.UTF8.GetBytes(value)) { hash ^= b; hash *= 16777619u; }

        return hash.ToString("x8", CultureInfo.InvariantCulture);
    }

    private static string Escape(string s) => s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\n", "\\n").Replace("\r", "\\r");

    private static string Describe(object?[] args)
    {
        var parts = args.Select(a => a switch
        {
            null => "null",
            string s => "\"" + Escape(s.Length > 40 ? s[..40] + "…" : s) + "\"",
            double d => d.ToString(CultureInfo.InvariantCulture),
            bool b => b ? "true" : "false",
            object[] => "[…]",
            _ => "{…}",
        });
        return string.Join(", ", parts);
    }
}
