using System.Net;
using System.Text;
using Foundatio.Resilience;
using Jint.Workflows.Fetch;

namespace Jint.Workflows.Tests;

public class FetchTests
{
    private sealed class StubHandler : HttpMessageHandler
    {
        private readonly Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> _respond;
        public int CallCount;
        public List<HttpRequestMessage> Requests { get; } = new();

        public StubHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> respond)
        {
            _respond = respond;
        }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            CallCount++;
            // Preserve the request for inspection. Clone content since the body stream is disposed after send.
            string? bodyCopy = null;
            if (request.Content is not null)
            {
                bodyCopy = await request.Content.ReadAsStringAsync(cancellationToken);
            }

            Requests.Add(new HttpRequestMessage(request.Method, request.RequestUri)
            {
                Content = bodyCopy is null ? null : new StringContent(bodyCopy, Encoding.UTF8, request.Content!.Headers.ContentType?.MediaType ?? "text/plain"),
            });
            foreach (var h in request.Headers)
            {
                Requests[^1].Headers.TryAddWithoutValidation(h.Key, h.Value);
            }

            return await _respond(request, cancellationToken);
        }
    }

    private static HttpResponseMessage JsonResponse(HttpStatusCode status, string json)
    {
        var r = new HttpResponseMessage(status)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json"),
        };
        return r;
    }

    [Fact]
    public void Fetch_Get200_ParsesJsonBody()
    {
        var handler = new StubHandler((_, _) => Task.FromResult(JsonResponse(HttpStatusCode.OK, "{\"name\":\"alice\",\"age\":30}")));
        var http = new HttpClient(handler);
        var workflow = new WorkflowEngine()
            .EnableFetch(b => b.UseHttpClient(http).AllowHosts("example.com"));

        var result = workflow.RunWorkflow(@"
            async function main() {
                const res = await fetch('https://example.com/user');
                if (!res.ok) throw new Error('bad');
                const user = await res.json();
                return user.name + ':' + user.age;
            }
        ", "main");

        if (result.Status == WorkflowStatus.Faulted)
            throw new Exception($"Faulted: {result.Exception?.Message}", result.Exception);

        Assert.Equal(WorkflowStatus.Completed, result.Status);
        Assert.Equal("alice:30", result.Value!.AsString());
        Assert.Equal(1, handler.CallCount);
    }

    [Fact]
    public void Fetch_PostWithJsonBody_SendsBodyAndHeaders()
    {
        var handler = new StubHandler((_, _) => Task.FromResult(JsonResponse(HttpStatusCode.Created, "{\"id\":42}")));
        var http = new HttpClient(handler);
        var workflow = new WorkflowEngine()
            .EnableFetch(b => b.UseHttpClient(http).AllowHosts("example.com"));

        var result = workflow.RunWorkflow(@"
            async function main() {
                const res = await fetch('https://example.com/orders', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'X-Token': 'abc' },
                    body: JSON.stringify({ sku: 'WIDGET' })
                });
                const data = await res.json();
                return res.status + ':' + data.id;
            }
        ", "main");

        Assert.Equal("201:42", result.Value!.AsString());
        Assert.Equal(HttpMethod.Post, handler.Requests[0].Method);
        Assert.True(handler.Requests[0].Headers.Contains("X-Token"));
    }

    [Fact]
    public void Fetch_NonSuccessStatus_DoesNotThrow()
    {
        var handler = new StubHandler((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.InternalServerError)
        {
            Content = new StringContent("oops", Encoding.UTF8, "text/plain"),
            ReasonPhrase = "Internal Server Error",
        }));
        var http = new HttpClient(handler);
        var workflow = new WorkflowEngine()
            .EnableFetch(b => b.UseHttpClient(http).AllowHosts("example.com"));

        var result = workflow.RunWorkflow(@"
            async function main() {
                const res = await fetch('https://example.com/x');
                return res.ok + ':' + res.status + ':' + res.statusText + ':' + await res.text();
            }
        ", "main");

        Assert.Equal("false:500:Internal Server Error:oops", result.Value!.AsString());
    }

    [Fact]
    public void Fetch_WithPolicy_RetriesTransientFailures()
    {
        int seq = 0;
        var handler = new StubHandler((_, _) =>
        {
            seq++;
            if (seq < 3) throw new HttpRequestException("transient");
            return Task.FromResult(JsonResponse(HttpStatusCode.OK, "\"recovered\""));
        });
        var http = new HttpClient(handler);

        var policy = new ResiliencePolicyBuilder()
            .WithMaxAttempts(5)
            .WithDelay(TimeSpan.Zero)
            .Build();

        var workflow = new WorkflowEngine()
            .EnableFetch(b => b.UseHttpClient(http).AllowHosts("example.com").UseDefaultPolicy(policy));

        var result = workflow.RunWorkflow(@"
            async function main() {
                const res = await fetch('https://example.com/flaky');
                return await res.json();
            }
        ", "main");

        Assert.Equal("recovered", result.Value!.AsString());
        Assert.Equal(3, handler.CallCount);
    }

    [Fact]
    public void Fetch_ReplayReturnsCachedResponse_NoHttpCall()
    {
        var handler = new StubHandler((_, _) => Task.FromResult(JsonResponse(HttpStatusCode.OK, "{\"v\":1}")));
        var http = new HttpClient(handler);
        var workflow = new WorkflowEngine()
            .EnableFetch(b => b.UseHttpClient(http).AllowHosts("example.com"));
        workflow.RegisterSuspendFunction("wait");

        var script = @"
            async function main() {
                const res = await fetch('https://example.com/x');
                const data = await res.json();
                await wait();
                return data.v;
            }";

        var r1 = workflow.RunWorkflow(script, "main");
        Assert.Equal(WorkflowStatus.Suspended, r1.Status);
        Assert.Equal(1, handler.CallCount);

        var r2 = workflow.ResumeWorkflow(script, r1.State!);
        Assert.Equal(1.0, r2.Value!.AsNumber());
        Assert.Equal(1, handler.CallCount); // no second HTTP call on replay
    }

    [Fact]
    public void Fetch_ResponseClone_IndependentBodyUsed()
    {
        var handler = new StubHandler((_, _) => Task.FromResult(JsonResponse(HttpStatusCode.OK, "{\"x\":42}")));
        var http = new HttpClient(handler);
        var workflow = new WorkflowEngine()
            .EnableFetch(b => b.UseHttpClient(http).AllowHosts("example.com"));

        var result = workflow.RunWorkflow(@"
            async function main() {
                const res = await fetch('https://example.com/x');
                const copy = res.clone();
                const a = await res.json();
                const b = await copy.json();
                return a.x + ':' + b.x;
            }
        ", "main");

        Assert.Equal("42:42", result.Value!.AsString());
    }

    [Fact]
    public void Fetch_NotEnabled_ScriptFails()
    {
        var workflow = new WorkflowEngine();

        var result = workflow.RunWorkflow(@"
            async function main() {
                try { await fetch('https://example.com/x'); return 'no throw'; }
                catch (e) { return 'caught'; }
            }
        ", "main");

        Assert.Equal("caught", result.Value!.AsString());
    }

    [Fact]
    public void Fetch_HeadersCaseInsensitive()
    {
        var handler = new StubHandler((_, _) =>
        {
            var r = new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("body", Encoding.UTF8, "text/plain"),
            };
            r.Headers.Add("X-Custom", "hello");
            return Task.FromResult(r);
        });
        var http = new HttpClient(handler);
        var workflow = new WorkflowEngine()
            .EnableFetch(b => b.UseHttpClient(http).AllowHosts("example.com"));

        var result = workflow.RunWorkflow(@"
            async function main() {
                const res = await fetch('https://example.com/x');
                return res.headers['x-custom'] + '|' + res.headers['content-type'];
            }
        ", "main");

        Assert.StartsWith("hello|text/plain", result.Value!.AsString());
    }

    [Fact]
    public void Fetch_ContentTypeWithCharset_IsAccepted()
    {
        var handler = new StubHandler((_, _) => Task.FromResult(JsonResponse(HttpStatusCode.OK, "{}")));
        var workflow = new WorkflowEngine().EnableFetch(b => b.UseHttpClient(new HttpClient(handler)).AllowHosts("example.com"));

        var result = workflow.RunWorkflow(@"
            async function main() {
                const res = await fetch('https://example.com/orders', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json; charset=utf-8' },
                    body: '{}'
                });
                return res.status;
            }
        ", "main");

        Assert.Equal(WorkflowStatus.Completed, result.Status);
        Assert.Equal(200, result.Value!.AsNumber());
        Assert.Equal("application/json", handler.Requests[0].Content!.Headers.ContentType!.MediaType);
    }

    [Fact]
    public void Fetch_UrlNormalization_IsNotReportedAsRedirect()
    {
        var handler = new StubHandler((req, _) =>
        {
            var response = JsonResponse(HttpStatusCode.OK, "{}");
            response.RequestMessage = req; // as a real handler does
            return Task.FromResult(response);
        });
        var workflow = new WorkflowEngine().EnableFetch(b => b.UseHttpClient(new HttpClient(handler)).AllowHosts("example.com"));

        var result = workflow.RunWorkflow(@"
            async function main() {
                const res = await fetch('https://example.com');
                return res.redirected;
            }
        ", "main");

        Assert.Equal(WorkflowStatus.Completed, result.Status);
        Assert.False(result.Value!.AsBoolean());
    }

    // --- URL policy for untrusted scripts ---

    private static (WorkflowEngine workflow, StubHandler handler) CreateFetch(Action<FetchBuilder> configure, Func<HttpRequestMessage, HttpResponseMessage>? respond = null)
    {
        var handler = new StubHandler((req, _) =>
        {
            var response = respond?.Invoke(req) ?? JsonResponse(HttpStatusCode.OK, "{}");
            response.RequestMessage ??= req;
            return Task.FromResult(response);
        });
        var http = new HttpClient(handler);
        var workflow = new WorkflowEngine().EnableFetch(b => configure(b.UseHttpClient(http)));
        return (workflow, handler);
    }

    private const string CatchingScript = @"
        async function main(url, init) {
            try { const res = await fetch(url, init); return 'ok:' + res.status; }
            catch (e) { return 'error:' + e.message; }
        }";

    [Fact]
    public void Fetch_WithoutHostPolicy_ThrowsAtRegistration()
    {
        var ex = Assert.Throws<InvalidOperationException>(() =>
            new WorkflowEngine().EnableFetch(b => b.UseHttpClient(new HttpClient())));
        Assert.Contains("AllowHosts", ex.Message);
    }

    [Theory]
    [InlineData("https://api.example.com/x", "ok:200")]
    [InlineData("https://API.Example.COM/x", "ok:200")]
    [InlineData("https://api.example.com:443/x", "ok:200")]
    [InlineData("https://api.example.com:6379/x", "error:fetch: requests to 'api.example.com' are not allowed.")]
    [InlineData("https://admin.example.com:8443/x", "ok:200")]
    [InlineData("https://deep.cdn.example.net/x", "ok:200")]
    [InlineData("https://example.net/x", "error:fetch: requests to 'example.net' are not allowed.")]
    [InlineData("https://evil.com/x", "error:fetch: requests to 'evil.com' are not allowed.")]
    [InlineData("http://169.254.169.254/latest/meta-data", "error:fetch: requests to '169.254.169.254' are not allowed.")]
    [InlineData("file:///etc/passwd", "error:fetch: the 'file' scheme is not supported.")]
    public void Fetch_AllowHosts_ChecksEveryUrl(string url, string expected)
    {
        var (workflow, handler) = CreateFetch(b => b.AllowHosts("api.example.com", "*.example.net", "admin.example.com:8443"));

        var result = workflow.RunWorkflow(CatchingScript, "main", url);

        Assert.Equal(expected, result.Value!.AsString());
        Assert.Equal(expected.StartsWith("ok") ? 1 : 0, handler.CallCount);
    }

    [Fact]
    public void Fetch_BlockedRequest_IsJournaledAndNotRetried()
    {
        var policy = new ResiliencePolicyBuilder().WithMaxAttempts(5).WithDelay(TimeSpan.Zero).Build();
        var (workflow, handler) = CreateFetch(b => b.AllowHosts("example.com").UseDefaultPolicy(policy));
        workflow.RegisterSuspendFunction("wait");

        var script = "async function main() { let m; try { await fetch('https://evil.com'); } catch (e) { m = e.message; } await wait(); return m; }";
        var r1 = workflow.RunWorkflow(script, "main");
        Assert.Equal("step_error", r1.State!.Journal[0].Type);

        var r2 = workflow.ResumeWorkflow(script, r1.State);
        Assert.Contains("not allowed", r2.Value!.AsString());
        Assert.Equal(0, handler.CallCount);
    }

    [Theory]
    [InlineData("Host")]
    [InlineData("content-length")]
    [InlineData("Transfer-Encoding")]
    [InlineData("Proxy-Authorization")]
    public void Fetch_ForbiddenHeader_IsRefused(string header)
    {
        var (workflow, handler) = CreateFetch(b => b.AllowHosts("example.com"));

        var result = workflow.RunWorkflow(@"
            async function main(h) {
                const headers = {}; headers[h] = 'x';
                try { await fetch('https://example.com', { headers }); return 'sent'; }
                catch (e) { return e.message; }
            }", "main", header);

        Assert.Equal($"fetch: the '{header}' header can't be set by scripts.", result.Value!.AsString());
        Assert.Equal(0, handler.CallCount);
    }

    [Fact]
    public void Fetch_RedirectToDisallowedHost_DoesNotReturnTheBody()
    {
        var (workflow, _) = CreateFetch(
            b => b.AllowHosts("example.com"),
            req => new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("secret"),
                RequestMessage = new HttpRequestMessage(HttpMethod.Get, "http://169.254.169.254/latest"),
            });

        var result = workflow.RunWorkflow(CatchingScript, "main", "https://example.com/r");

        Assert.Equal("error:fetch: the request was redirected to '169.254.169.254', which is not allowed.", result.Value!.AsString());
    }

    [Fact]
    public void Fetch_ResponseOverLimit_Fails()
    {
        var (workflow, _) = CreateFetch(
            b => b.AllowHosts("example.com").UseMaxResponseSize(10),
            _ => new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(new string('x', 11)) });

        var result = workflow.RunWorkflow(CatchingScript, "main", "https://example.com");

        Assert.Equal("error:fetch: the response body is larger than the 10-byte limit.", result.Value!.AsString());
    }

    [Fact]
    public void Fetch_RequestFilter_CanBlock()
    {
        var (workflow, handler) = CreateFetch(b => b
            .AllowHosts("example.com")
            .UseRequestFilter(req => req.Method == HttpMethod.Get));

        var get = workflow.RunWorkflow(CatchingScript, "main", "https://example.com/a");
        var post = workflow.RunWorkflow(CatchingScript, "main", "https://example.com/a", new Dictionary<string, object> { ["method"] = "POST" });

        Assert.Equal("ok:200", get.Value!.AsString());
        Assert.Equal("error:fetch: the request to 'https://example.com/a' was blocked by a request filter.", post.Value!.AsString());
        Assert.Equal(1, handler.CallCount);
    }

    [Fact]
    public void Fetch_RelativeUrl_UsesBaseAddressAndIsChecked()
    {
        var handler = new StubHandler((req, _) => Task.FromResult(JsonResponse(HttpStatusCode.OK, "{}")));
        var http = new HttpClient(handler) { BaseAddress = new Uri("https://api.example.com/v1/") };
        var workflow = new WorkflowEngine().EnableFetch(b => b.UseHttpClient(http).AllowHosts("api.example.com"));

        var result = workflow.RunWorkflow(CatchingScript, "main", "orders");

        Assert.Equal("ok:200", result.Value!.AsString());
        Assert.Equal(new Uri("https://api.example.com/v1/orders"), handler.Requests[0].RequestUri);
    }

    [Theory]
    [InlineData("8.8.8.8", true)]
    [InlineData("::127.0.0.1", false)]
    [InlineData("::ffff:0:7f00:1", false)]
    [InlineData("64:ff9b:1::7f00:1", false)]
    [InlineData("2001:0:4136:e378:8000:63bf:3fff:fdd2", false)]
    [InlineData("100::1", false)]
    [InlineData("192.88.99.1", false)]
    [InlineData("2002:0808:0808::1", true)]
    [InlineData("2002:7f00:0001::1", false)]
    [InlineData("2606:4700:4700::1111", true)]
    [InlineData("127.0.0.1", false)]
    [InlineData("10.1.2.3", false)]
    [InlineData("172.20.0.1", false)]
    [InlineData("192.168.1.1", false)]
    [InlineData("169.254.169.254", false)]
    [InlineData("100.100.1.1", false)]
    [InlineData("0.0.0.0", false)]
    [InlineData("255.255.255.255", false)]
    [InlineData("::1", false)]
    [InlineData("fe80::1", false)]
    [InlineData("fd00::1", false)]
    [InlineData("::ffff:127.0.0.1", false)]
    [InlineData("64:ff9b::a9fe:a9fe", false)]
    public void FetchHandlers_IsPublic(string address, bool expected)
    {
        Assert.Equal(expected, FetchHandlers.IsPublic(IPAddress.Parse(address)));
    }

    [Fact]
    public async Task FetchHandlers_PublicNetworkOnly_RefusesLoopback()
    {
        using var http = new HttpClient(FetchHandlers.CreatePublicNetworkOnly());

        var ex = await Assert.ThrowsAsync<HttpRequestException>(() => http.GetAsync("http://localhost:9/"));

        Assert.Contains("non-public address", ex.ToString());
    }

    [Fact]
    public void Fetch_HeaderValueWithLineBreak_IsRefused()
    {
        var (workflow, handler) = CreateFetch(b => b.AllowHosts("example.com"));

        var result = workflow.RunWorkflow(@"
            async function main() {
                try { await fetch('https://example.com', { headers: { 'X-A': 'b\r\nHost: internal.svc' } }); return 'sent'; }
                catch (e) { return e.message; }
            }", "main");

        Assert.Equal("fetch: the 'X-A' header contains a line break or other invalid character.", result.Value!.AsString());
        Assert.Equal(0, handler.CallCount);
    }

    private static HttpResponseMessage Redirect(HttpStatusCode status, string location) =>
        new(status) { Headers = { Location = new Uri(location, UriKind.RelativeOrAbsolute) }, Content = new StringContent("") };

    [Fact]
    public void Fetch_FollowsRedirectsAndChecksEveryHop()
    {
        var (workflow, handler) = CreateFetch(
            b => b.AllowHosts("example.com", "cdn.example.com"),
            req => req.RequestUri!.Host switch
            {
                "example.com" when req.RequestUri.AbsolutePath == "/a" => Redirect(HttpStatusCode.Found, "/b"),
                "example.com" => Redirect(HttpStatusCode.SeeOther, "https://cdn.example.com/c"),
                _ => JsonResponse(HttpStatusCode.OK, "{\"v\":1}"),
            });

        var result = workflow.RunWorkflow(@"
            async function main() {
                const res = await fetch('https://example.com/a', { method: 'POST', body: '{}', headers: { Authorization: 'Bearer t', 'X-Trace': '1' } });
                return res.redirected + ':' + res.url + ':' + (await res.json()).v;
            }", "main");

        Assert.Equal("true:https://cdn.example.com/c:1", result.Value!.AsString());
        Assert.Equal(3, handler.CallCount);
        Assert.Equal(HttpMethod.Get, handler.Requests[2].Method);
        Assert.True(handler.Requests[1].Headers.Contains("Authorization"));   // same origin
        Assert.False(handler.Requests[2].Headers.Contains("Authorization"));  // other origin
        Assert.True(handler.Requests[2].Headers.Contains("X-Trace"));
    }

    [Fact]
    public void Fetch_RedirectToDisallowedHost_IsNotFollowed()
    {
        var (workflow, handler) = CreateFetch(
            b => b.AllowHosts("example.com"),
            _ => Redirect(HttpStatusCode.Found, "http://127.0.0.2/admin"));

        var result = workflow.RunWorkflow(CatchingScript, "main", "https://example.com/a");

        Assert.Equal("error:fetch: the request was redirected to '127.0.0.2', which is not allowed.", result.Value!.AsString());
        Assert.Equal(1, handler.CallCount);
    }

    // --- Regressions from end-to-end testing against a real server ---

    private sealed class RecordingHandler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
    {
        public readonly List<(HttpMethod Method, Uri Uri, byte[] Body, string? ContentType, HttpRequestMessage Request)> Seen = new();

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.Content is null ? [] : await request.Content.ReadAsByteArrayAsync(cancellationToken);
            Seen.Add((request.Method, request.RequestUri!, body, request.Content?.Headers.ContentType?.ToString(), request));
            var response = respond(request);
            response.RequestMessage ??= request;
            return response;
        }
    }

    private static (WorkflowEngine, RecordingHandler) Recording(Action<FetchBuilder> configure, Func<HttpRequestMessage, HttpResponseMessage>? respond = null)
    {
        var handler = new RecordingHandler(respond ?? (_ => JsonResponse(HttpStatusCode.OK, "{}")));
        var workflow = new WorkflowEngine().EnableFetch(b => configure(b.UseHttpClient(new HttpClient(handler))));
        return (workflow, handler);
    }

    private const string FetchWithInit = @"
        async function main(url, init) {
            try { const res = await fetch(url, init); return res.status + ' ' + res.url + ' ' + JSON.stringify(res.headers); }
            catch (e) { return 'error:' + e.code + ':' + e.step + ':' + e.message; }
        }";

    [Fact]
    public void Fetch_HandlerThatAlreadyRedirected_IsNotFollowedAgain()
    {
        // An auto-redirecting handler that gave up hands back a 3xx for a different URL.
        var (workflow, handler) = Recording(b => b.AllowHosts("example.com"), req => new HttpResponseMessage(HttpStatusCode.Found)
        {
            Headers = { Location = new Uri("/loop", UriKind.Relative) },
            Content = new StringContent(""),
            RequestMessage = new HttpRequestMessage(HttpMethod.Get, "https://example.com/loop?hop=50"),
        });

        var result = workflow.RunWorkflow(FetchWithInit, "main", "https://example.com/loop");

        Assert.StartsWith("302 ", result.Value!.AsString());
        Assert.Single(handler.Seen);
    }

    [Fact]
    public void Fetch_PublicNetworkRefusal_IsBlockedAndNotRetried()
    {
        var policy = new ResiliencePolicyBuilder().WithMaxAttempts(4).WithDelay(TimeSpan.Zero).WithShouldRetry((_, ex) => ex is HttpRequestException).Build();
        var workflow = new WorkflowEngine()
            .UseStepErrorMessages((_, _) => "hidden")
            .EnableFetch(b => b.UseHttpClient(new HttpClient(FetchHandlers.CreatePublicNetworkOnly())).AllowAnyHost().UseDefaultPolicy(policy));

        var result = workflow.RunWorkflow(FetchWithInit, "main", "http://127.0.0.1:9/");

        Assert.StartsWith("error:FETCH_BLOCKED:fetch:fetch: Refusing to connect to '127.0.0.1'", result.Value!.AsString());
    }

    [Fact]
    public void Fetch_RequestBody_UsesTheDeclaredCharset()
    {
        var (workflow, handler) = Recording(b => b.AllowHosts("example.com"));

        workflow.RunWorkflow(FetchWithInit, "main", "https://example.com", new Dictionary<string, object> { ["method"] = "POST", ["body"] = "café", ["headers"] = new Dictionary<string, object> { ["Content-Type"] = "text/plain; charset=iso-8859-1" } });
        workflow.RunWorkflow(FetchWithInit, "main", "https://example.com", new Dictionary<string, object> { ["method"] = "POST", ["body"] = "café", ["headers"] = new Dictionary<string, object> { ["Content-Type"] = "multipart/form-data; boundary=xyz" } });
        workflow.RunWorkflow(FetchWithInit, "main", "https://example.com", new Dictionary<string, object> { ["method"] = "POST", ["body"] = "{}" });

        Assert.Equal(new byte[] { 0x63, 0x61, 0x66, 0xE9 }, handler.Seen[0].Body);
        Assert.Equal("multipart/form-data; boundary=xyz", handler.Seen[1].ContentType);
        Assert.Equal(Encoding.UTF8.GetBytes("café"), handler.Seen[1].Body);
        Assert.Equal("application/json; charset=utf-8", handler.Seen[2].ContentType);
    }

    [Theory]
    [InlineData("[::1]:8443", "http://[::1]:8443/x", true)]
    [InlineData("::1", "http://[0:0::1]/x", true)]
    [InlineData("[::1]", "http://[::1]:8443/x", false)]
    [InlineData("127.0.0.1:8080", "http://127.0.0.1:8080/", true)]
    public void Fetch_AllowHosts_IpAddresses(string entry, string url, bool allowed)
    {
        var (workflow, handler) = Recording(b => b.AllowHosts(entry));

        workflow.RunWorkflow(FetchWithInit, "main", url);

        Assert.Equal(allowed ? 1 : 0, handler.Seen.Count);
    }

    [Theory]
    [InlineData("http://example.com")]
    [InlineData("example.com/api")]
    [InlineData("example.com:99999")]
    [InlineData("exa mple.com")]
    public void Fetch_AllowHosts_RejectsMalformedEntries(string entry)
    {
        Assert.Throws<ArgumentException>(() => new FetchBuilder().AllowHosts(entry));
    }

    [Fact]
    public void Fetch_NegativeTimeout_Throws()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => new FetchBuilder().UseDefaultTimeout(TimeSpan.FromSeconds(-1)));
    }

    [Theory]
    [InlineData("{\"method\":\"GE T\"}", "error:FETCH_BLOCKED:fetch:fetch: 'GE T' is not a valid HTTP method.")]
    [InlineData("{\"method\":\"TRACE\"}", "error:FETCH_BLOCKED:fetch:fetch: the TRACE method isn't allowed.")]
    [InlineData("{\"body\":\"x\"}", "error:FETCH_BLOCKED:fetch:fetch: a GET request can't have a body.")]
    [InlineData("{\"method\":\"POST\",\"body\":\"x\",\"headers\":{\"Content-Type\":\"not a type\"}}", "error:FETCH_BLOCKED:fetch:fetch: 'not a type' is not a valid Content-Type.")]
    [InlineData("{\"headers\":{\"X-Name\":\"Zoë\"}}", "error:FETCH_BLOCKED:fetch:fetch: the 'X-Name' header value must be ASCII. Encode it first (e.g. encodeURIComponent).")]
    [InlineData("{\"headers\":{\"Bad Name\":\"v\"}}", "error:FETCH_BLOCKED:fetch:fetch: the 'Bad Name' header contains a line break or other invalid character.")]
    [InlineData("{\"headers\":{\"Accept-Encoding\":\"gzip\"}}", "error:FETCH_BLOCKED:fetch:fetch: the 'Accept-Encoding' header can't be set by scripts.")]
    public void Fetch_InvalidRequests_FailWithACode(string initJson, string expected)
    {
        var (workflow, handler) = Recording(b => b.AllowHosts("example.com"));
        var script = "async function main(init) { try { await fetch('https://example.com', JSON.parse(init)); return 'sent'; } catch (e) { return 'error:' + e.code + ':' + e.step + ':' + e.message; } }";

        var result = workflow.RunWorkflow(script, "main", initJson);

        Assert.Equal(expected, result.Value!.AsString());
        Assert.Empty(handler.Seen);
    }

    [Fact]
    public void Fetch_ObjectBody_IsATypeError_AndHeaderPairsWork()
    {
        var (workflow, handler) = Recording(b => b.AllowHosts("example.com"));

        var result = workflow.RunWorkflow(@"
            async function main() {
                let first;
                try { await fetch('https://example.com', { method: 'POST', body: { a: 1 } }); } catch (e) { first = e.name; }
                await fetch('https://example.com', { headers: [['X-A', 1], ['X-B', 'two']] });
                return first;
            }", "main");

        Assert.Equal("TypeError", result.Value!.AsString());
        Assert.Equal("1", handler.Seen.Single().Request.Headers.GetValues("X-A").Single());
    }

    [Fact]
    public void Fetch_HidesSetCookie_StripsFragment_AndRefusesCredentialsInUrl()
    {
        var (workflow, handler) = Recording(b => b.AllowHosts("example.com"), _ =>
        {
            var r = JsonResponse(HttpStatusCode.OK, "{}");
            r.Headers.Add("Set-Cookie", "session=secret");
            return r;
        });

        var ok = workflow.RunWorkflow(FetchWithInit, "main", "https://example.com/a?z=%25#frag");
        var creds = workflow.RunWorkflow(FetchWithInit, "main", "https://user:pw@example.com/");

        Assert.StartsWith("200 https://example.com/a?z=%25 ", ok.Value!.AsString());
        Assert.DoesNotContain("set-cookie", ok.Value!.AsString());
        Assert.StartsWith("error:FETCH_BLOCKED:fetch:fetch: URLs with credentials", creds.Value!.AsString());
        Assert.Single(handler.Seen);
    }

    [Fact]
    public void Fetch_SeeOtherAfterHead_StaysHead()
    {
        var (workflow, handler) = Recording(b => b.AllowHosts("example.com"), req =>
            req.RequestUri!.AbsolutePath == "/a"
                ? new HttpResponseMessage(HttpStatusCode.SeeOther) { Headers = { Location = new Uri("/b", UriKind.Relative) }, Content = new StringContent("") }
                : JsonResponse(HttpStatusCode.OK, "{}"));

        workflow.RunWorkflow(FetchWithInit, "main", "https://example.com/a", new Dictionary<string, object> { ["method"] = "HEAD" });

        Assert.Equal(HttpMethod.Head, handler.Seen[1].Method);
    }

    [Fact]
    public void Fetch_RedirectToItself_StopsAtOnce()
    {
        var (workflow, handler) = Recording(b => b.AllowHosts("example.com"), _ =>
            new HttpResponseMessage(HttpStatusCode.Found) { Headers = { Location = new Uri("/loop", UriKind.Relative) }, Content = new StringContent("") });

        var result = workflow.RunWorkflow(FetchWithInit, "main", "https://example.com/loop");

        Assert.Equal("error:FETCH_BLOCKED:fetch:fetch: 'https://example.com/loop' redirects to itself.", result.Value!.AsString());
        Assert.Single(handler.Seen);
    }

    private sealed class SlowStream : MemoryStream
    {
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            await Task.Delay(TimeSpan.FromSeconds(30), cancellationToken);
            return 0;
        }
    }

    [Fact]
    public void Fetch_HttpClientTimeout_CoversTheBody()
    {
        var http = new HttpClient(new StubHandler((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StreamContent(new SlowStream()) })))
        {
            Timeout = TimeSpan.FromMilliseconds(200),
        };
        var workflow = new WorkflowEngine().EnableFetch(b => b.UseHttpClient(http).AllowHosts("example.com"));
        var stopwatch = System.Diagnostics.Stopwatch.StartNew();
        var result = workflow.RunWorkflow("async function main() { await fetch('https://example.com/'); }", "main");
        Assert.Equal(WorkflowStatus.Faulted, result.Status);
        Assert.Contains("HttpClient.Timeout", result.Exception!.Message);
        Assert.True(stopwatch.Elapsed < TimeSpan.FromSeconds(10));
    }

    [Fact]
    public void Fetch_PostRedirectGetToTheSameUrl_IsFollowed()
    {
        var handler = new StubHandler((request, _) =>
        {
            if (request.Method != HttpMethod.Post) return Task.FromResult(JsonResponse(HttpStatusCode.OK, "{}"));
            var redirect = new HttpResponseMessage(HttpStatusCode.SeeOther);
            redirect.Headers.Location = new Uri("/form", UriKind.Relative);
            return Task.FromResult(redirect);
        });
        var workflow = new WorkflowEngine().EnableFetch(b => b.UseHttpClient(new HttpClient(handler)).AllowHosts("example.com"));
        var result = workflow.RunWorkflow("async function main() { return (await fetch('https://example.com/form', { method: 'POST', body: '{}' })).status; }", "main");
        Assert.Equal(200, result.Value!.AsNumber());
    }

    [Fact]
    public void Fetch_HeadOfALargeFile_ReturnsItsHeaders()
    {
        var handler = new StubHandler((request, _) =>
        {
            var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent([]), RequestMessage = request };
            response.Content.Headers.ContentLength = 50_000_000;
            return Task.FromResult(response);
        });
        var workflow = new WorkflowEngine().EnableFetch(b => b.UseHttpClient(new HttpClient(handler)).AllowHosts("example.com"));
        var result = workflow.RunWorkflow("async function main() { return (await fetch('https://example.com/f', { method: 'HEAD' })).headers['content-length']; }", "main");
        Assert.Equal("50000000", result.Value!.AsString());
    }

    [Fact]
    public void Fetch_HeaderValues_AreSentAsTheScriptWouldWriteThem()
    {
        var handler = new StubHandler((_, _) => Task.FromResult(JsonResponse(HttpStatusCode.OK, "{}")));
        var workflow = new WorkflowEngine().EnableFetch(b => b.UseHttpClient(new HttpClient(handler)).AllowHosts("example.com"));
        workflow.RunWorkflow("""
            async function main() {
                await fetch('https://example.com/', { headers: { 'X-Flag': true, 'X-Rate': 1.5, 'X-None': null } });
                await fetch('https://example.com/', { headers: [['X-C', '1'], ['x-c', '2']] });
            }
            """, "main");
        Assert.Equal("true", handler.Requests[0].Headers.GetValues("X-Flag").Single());
        Assert.Equal("1.5", handler.Requests[0].Headers.GetValues("X-Rate").Single());
        Assert.False(handler.Requests[0].Headers.Contains("X-None"));
        Assert.Equal("1, 2", string.Join(", ", handler.Requests[1].Headers.GetValues("X-C")));
    }

    [Theory]
    [InlineData("168.63.129.16")]
    [InlineData("3fff::1")]
    public void PublicNetworkOnly_RefusesPlatformAndDocumentationAddresses(string address) =>
        Assert.False(FetchHandlers.IsPublic(IPAddress.Parse(address)));
}
