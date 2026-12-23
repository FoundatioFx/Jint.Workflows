namespace Jint.Workflows.Tests;

/// <summary>
/// A script that works on the host's own objects: a context with an object graph that points back at itself,
/// and methods that queue commands for the host to run. See docs/guide/live-objects.md.
/// </summary>
public class LiveContextTests
{
    public sealed class Customer { public string Name { get; init; } = "Acme"; public List<Order> Orders { get; } = []; }
    public sealed class Line { public required Order Order { get; init; } public decimal Amount { get; init; } }
    public sealed class Order
    {
        public required Customer Customer { get; init; }
        public decimal Total { get; init; }
        public List<Line> Lines { get; } = [];
    }

    public sealed class OrderContext
    {
        public OrderContext(decimal total = 500, int lines = 3)
        {
            Order = new Order { Customer = new Customer(), Total = total };
            Order.Customer.Orders.Add(Order);
            for (var i = 0; i < lines; i++)
                Order.Lines.Add(new Line { Order = Order, Amount = 1 });
        }

        public Order Order { get; }
        public List<string> Commands { get; } = [];
        public Func<bool>? SuppressCommands { get; set; }
        public int Quotes { get; private set; }

        public void AddNote(string text)
        {
            if (SuppressCommands?.Invoke() != true)
                Commands.Add(text);
        }

        public async Task<object?> GetQuote(string sku)
        {
            Quotes++;
            await Task.Yield();
            return sku + ": 10";
        }

        public Task<object?> GetSlowQuote(string sku) => new TaskCompletionSource<object?>(sku).Task;

        public Task<object?> GetCachedQuote(string sku) => Task.FromResult<object?>(sku + ": 10");

        public void Fail() => throw new InvalidOperationException("not allowed");
    }

    /// <summary>An engine for one run or resume, wired to that activation's context.</summary>
    private static WorkflowEngine CreateEngine(OrderContext context, bool suppress = true, bool catchable = false)
    {
        var workflow = new WorkflowEngine(configure: o =>
        {
            // Turns a task into a promise. Without it, await gives the script the Task object.
            o.ExperimentalFeatures = ExperimentalFeature.TaskInterop;
            if (catchable)
                o.CatchClrExceptions();
        });
        workflow.RegisterSuspendFunction("pause");
        workflow.RegisterStepFunction("decide", args => args[0]);
        workflow.RegisterStepFunction("isSameOrder", args => ReferenceEquals(args[0], context.Order));
        workflow.RegisterStepFunction("loadOrder", _ => context.Order);
        workflow.RegisterStepFunction("getQuote", (args, _) => context.GetQuote((string)args[0]!));
        if (suppress)
            context.SuppressCommands = () => workflow.IsReplaying;
        return workflow;
    }

    private static WorkflowRunOptions Live(OrderContext context) => new() { LiveArgs = [context] };

    private static WorkflowResult Start(string script, OrderContext context, bool suppress = true) =>
        CreateEngine(context, suppress).RunWorkflow(script, "main", Live(context));

    /// <summary>Resumes as another process would: saved JSON, a new engine and a newly loaded context.</summary>
    private static WorkflowResult Resume(string script, WorkflowResult previous, OrderContext context, bool suppress = true)
    {
        Assert.Equal(WorkflowStatus.Suspended, previous.Status);
        return CreateEngine(context, suppress).ResumeWorkflow(script, WorkflowState.Deserialize(previous.State!.Serialize()), null, Live(context));
    }

    [Fact]
    public void TheScript_GetsTheObjectsThemselves()
    {
        var context = new OrderContext();

        var result = Start("""
            async function main(ctx) {
                const { order } = ctx;
                ctx.addNote('total ' + order.lines.reduce((sum, l) => sum + l.amount, 0));
                return [order.customer.name, order.customer.orders[0] === order, order.lines[0].order === order].join();
            }
            """, context);

        Assert.Equal("Acme,true,true", result.Value!.AsString());
        Assert.Equal(["total 3"], context.Commands);
    }

    [Fact]
    public void TheState_DoesNotGrowWithTheGraph()
    {
        const string script = "async function main(ctx) { ctx.addNote(ctx.order.customer.name); await pause(); }";

        var small = Start(script, new OrderContext(lines: 1)).State!;
        var large = Start(script, new OrderContext(lines: 20_000)).State!;

        Assert.True(large.UsesLiveArgs);
        Assert.Equal("[]", large.ArgumentsJson);
        Assert.Equal(small.Serialize().Length, large.Serialize().Length, tolerance: 20);
    }

    [Theory]
    [InlineData(true, "A", "B", "C")]
    [InlineData(false, "A", "A,B", "A,B,C")]
    public void Commands_AreQueuedOnce_WhenTheContextSkipsThemDuringReplay(bool suppress, params string[] expected)
    {
        const string script = "async function main(ctx) { ctx.addNote('A'); await pause(); ctx.addNote('B'); await pause(); ctx.addNote('C'); }";
        OrderContext[] contexts = [new(), new(), new()];

        var r1 = Start(script, contexts[0], suppress);
        var r2 = Resume(script, r1, contexts[1], suppress);
        var r3 = Resume(script, r2, contexts[2], suppress);

        Assert.Equal(WorkflowStatus.Completed, r3.Status);
        Assert.Equal(expected, contexts.Select(c => string.Join(",", c.Commands)));
    }

    private const string Branch = """
        async function main(ctx) {
            if (CONDITION) { ctx.addNote('high'); await pause(); ctx.addNote('after high'); }
            else { ctx.addNote('low'); await pause(); ctx.addNote('after low'); }
        }
        """;

    /// <summary>Both sides wait the same way, so the journal fits either and nothing can report it.</summary>
    [Theory]
    [InlineData("ctx.order.total > 100", "after low")]
    [InlineData("await decide(ctx.order.total > 100)", "after high")]
    public void ABranchOnLiveData_CanChangeSides_UnlessTheDecisionIsAStep(string condition, string expected)
    {
        var script = Branch.Replace("CONDITION", condition);
        var (before, after) = (new OrderContext(total: 500), new OrderContext(total: 50));

        var result = Resume(script, Start(script, before), after);

        Assert.Equal(WorkflowStatus.Completed, result.Status);
        Assert.Equal(["high"], before.Commands);
        Assert.Equal([expected], after.Commands);
    }

    [Fact]
    public void ABranchOnLiveData_ThatNoLongerReachesTheWait_Faults_UnlessTheDecisionIsAStep()
    {
        const string script = "async function main(ctx) { if (CONDITION) await pause(); ctx.addNote('closing'); }";
        WorkflowResult Run(string condition, OrderContext after)
        {
            var s = script.Replace("CONDITION", condition);
            return Resume(s, Start(s, new OrderContext(total: 500)), after);
        }

        var lost = new OrderContext(total: 50);
        Assert.IsType<JournalCompatibilityException>(Run("ctx.order.total > 100", lost).Exception);
        Assert.Empty(lost.Commands);

        var kept = new OrderContext(total: 50);
        Assert.Equal(WorkflowStatus.Completed, Run("await decide(ctx.order.total > 100)", kept).Status);
        Assert.Equal(["closing"], kept.Commands);
    }

    [Fact]
    public void AwaitingATaskFromTheContext_FaultsUnlessItIsFinished_AndWorksAsAStep()
    {
        var direct = Start("async function main(ctx) { return await ctx.getSlowQuote('a1'); }", new OrderContext());
        Assert.Equal(WorkflowStatus.Faulted, direct.Status);
        Assert.Contains("registered", direct.Exception!.Message);
        Assert.Equal("a1: 10", Start("async function main(ctx) { return await ctx.getCachedQuote('a1'); }", new OrderContext()).Value!.AsString());

        const string script = "async function main(ctx) { const q = await getQuote('a1'); await pause(); return q; }";
        var (before, after) = (new OrderContext(), new OrderContext());
        var result = Resume(script, Start(script, before), after);
        Assert.Equal("a1: 10", result.Value!.AsString());
        Assert.Equal((1, 0), (before.Quotes, after.Quotes));
    }

    [Fact]
    public void Steps_TakeLiveObjects_ButCannotReturnThem()
    {
        Assert.True(Start("async function main(ctx) { return await isSameOrder(ctx.order); }", new OrderContext()).Value!.AsBoolean());

        var returned = Start("async function main(ctx) { return await loadOrder(); }", new OrderContext());
        Assert.Equal(WorkflowStatus.Faulted, returned.Status);
        Assert.Contains("can't be serialized to JSON", returned.Exception!.Message);
    }

    [Fact]
    public void AnExceptionFromTheContext_FaultsTheRun_UnlessTheEngineLetsScriptsCatchIt()
    {
        const string script = "async function main(ctx) { ctx.addNote('before'); try { ctx.fail(); } catch (e) { return 'caught ' + e.message; } }";
        var context = new OrderContext();

        var result = Start(script, context);

        Assert.Equal(WorkflowStatus.Faulted, result.Status);
        Assert.Equal("not allowed", Assert.IsType<InvalidOperationException>(result.Exception).Message);
        // Commands queued before it are still there: the host decides whether to run them.
        Assert.Equal(["before"], context.Commands);

        var caught = CreateEngine(new OrderContext(), catchable: true).RunWorkflow(script, "main", Live(new OrderContext()));
        Assert.Equal("caught not allowed", caught.Value!.AsString());
    }
}
