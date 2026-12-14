# HTTP with `fetch`

Jint.Workflows ships an opt-in, browser-compatible `fetch` — the standard WHATWG API for HTTP from JavaScript. The entire request/response is journaled as a single step, so replays return the buffered response without hitting the network.

## Opt-in registration

`fetch` is **not registered by default**. Workflows that don't call `EnableFetch` cannot make HTTP calls — `fetch(...)` is undefined.

```csharp
// FetchHandlers.Create(): no automatic redirects (fetch checks each hop itself),
// no shared cookie jar, decompression on.
var http = new HttpClient(FetchHandlers.Create());

var workflow = new WorkflowEngine()
    .EnableFetch(b => b
        .UseHttpClient(http)
        .AllowHosts("api.example.com", "*.partner.example")
        .UseDefaultTimeout(TimeSpan.FromSeconds(30)));
```

`AllowHosts` (or `AllowAnyHost()`) is required. Requests to any other host fail in the script with an error, before anything is sent. `*.example.com` matches subdomains of `example.com`, not `example.com` itself. An entry without a port matches only the default port (443 or 80); write `api.example.com:8443` to allow another. IP addresses work too (`10.0.0.5`, `[::1]:8443`). Entries with a scheme or path throw `ArgumentException`.

For `IHttpClientFactory` users, configure the named client's primary handler the same way:

```csharp
services.AddHttpClient("jint-workflows")
    .ConfigurePrimaryHttpMessageHandler(() => FetchHandlers.Create());

.UseHttpClient(factory.CreateClient("jint-workflows"))
```

::: warning
Avoid a plain `new HttpClient()`. Its handler follows redirects itself, so `fetch` can't check the intermediate hops or run request filters on them, and it keeps one cookie jar for every request, so a cookie one workflow receives is sent with another workflow's requests.
:::

## Standard fetch API

```javascript
const res = await fetch('https://api.example.com/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sku: 'WIDGET' })
});

if (!res.ok) throw new Error(`HTTP ${res.status}`);

const data = await res.json();
```

Response exposes: `ok`, `status`, `statusText`, `url`, `redirected`, `headers`, `bodyUsed`, `.text()`, `.json()`, and `.clone()`. Header keys are lowercased on the response, and `Set-Cookie` is hidden, as in browsers. `headers` is a plain object, not a `Headers` instance: read `res.headers['content-type']`, not `res.headers.get(...)`. `init.signal` isn't supported; cancellation comes from the workflow's `CancellationToken`.

Non-2xx responses **do not throw** — `res.ok` is `false` and you handle it. This matches WHATWG semantics.

## Limits and filters

- **Hosts:** `AllowHosts(...)` is checked on the request URL and on every redirect. `fetch` follows redirects itself when the handler doesn't (`AllowAutoRedirect = false`), checking each hop and running request filters again; script-set `Authorization` and `Cookie` headers are dropped on a redirect to another origin. If the handler follows redirects on its own, the intermediate hops aren't checked, only the final URL, so turn that off for scripts you don't trust.
- **Schemes:** only `http` and `https`. Relative URLs resolve against the client's `BaseAddress`.
- **Requests:** scripts can't set `Host`, `Content-Length`, `Connection`, `Keep-Alive`, `Transfer-Encoding`, `TE`, `Trailer`, `Expect`, `Upgrade`, `Accept-Encoding`, `Accept-Charset`, or `Proxy-*` headers. Header names must be valid tokens and values ASCII without line breaks. `CONNECT`, `TRACE`, and `TRACK` are refused, `GET`/`HEAD` can't have a body, and URLs can't contain `user:password@`.
- **Response size:** bodies over 1 MiB fail with code `RESPONSE_TOO_LARGE`; change it with `UseMaxResponseSize(bytes)`. The stored response (body plus headers, JSON-escaped) must also fit `WorkflowLimits.MaxResultBytes` (4 MiB by default) or the fetch fails with `RESULT_TOO_LARGE`, so raise both for large bodies. Escaping usually adds little, but quotes and backslashes double and control characters take six bytes each.
- **Custom rules:** `UseRequestFilter(request => ...)` sees each request before it's sent. Return `false` to block it.

Blocked requests fail as step errors with code `FETCH_BLOCKED`: the script can catch them, they're journaled, they're never retried, and `UseStepErrorMessages` doesn't rewrite them. That includes addresses refused by `FetchHandlers.CreatePublicNetworkOnly()`. The client's default headers, including any `Authorization` header, go with every request, which is why the host list matters. See [Security](./security) for scripts you don't trust.

## Retries

Attach a Foundatio policy to retry transient failures:

```csharp
using Foundatio.Resilience;

var policy = new ResiliencePolicyBuilder()
    .WithMaxAttempts(5)
    .WithExponentialDelay(TimeSpan.FromSeconds(1))
    .WithJitter()
    .WithShouldRetry((n, ex) => ex is HttpRequestException or TaskCanceledException)
    .Build();

workflow.EnableFetch(b => b
    .UseHttpClient(http)
    .AllowHosts("api.example.com")
    .UseDefaultPolicy(policy));
```

A policy only sees exceptions. Non-2xx responses don't throw, so a 503 isn't retried unless you make it an exception, e.g. with a `DelegatingHandler` on the client:

```csharp
sealed class ThrowOn5xx : DelegatingHandler
{
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var response = await base.SendAsync(request, ct);
        if ((int)response.StatusCode >= 500) throw new HttpRequestException($"HTTP {(int)response.StatusCode}", null, response.StatusCode);
        return response;
    }
}

var http = new HttpClient(new ThrowOn5xx { InnerHandler = FetchHandlers.Create() });
```

## Bodies and encodings

- `body` must be a string; numbers and booleans are converted with `String()`, and objects throw a `TypeError` (use `JSON.stringify`).
- With a body and no `Content-Type`, the request is sent as `application/json; charset=utf-8`.
- The body is encoded in the `Content-Type` charset if it has one (e.g. `iso-8859-1`, `windows-1252`); otherwise UTF-8, and `charset=utf-8` is added for text and JSON types.
- Response bodies are decoded as text using the response charset (UTF-8 if none), with byte order marks honored. Binary responses aren't supported: bytes that aren't valid text come back as U+FFFD.
- `headers` may be a plain object or an array of `[name, value]` pairs.

## Replay

Each `await fetch(...)` is a single journaled step. On replay, the response is reconstructed from the journal — `.json()` and `.text()` return the cached body. No network call is made.

## Supported subset

Supported today:

- `fetch(url, init)` with string URL
- `init.method`, `init.headers` (plain object, case-insensitive), `init.body` (string or pre-stringified)
- `Response.ok`, `status`, `statusText`, `url`, `redirected`, `headers`, `bodyUsed`
- `Response.text()`, `.json()`, `.clone()`

Not yet:

- `Request` / `Response` / `Headers` constructors (use plain objects)
- `.blob()`, `.formData()`, `.arrayBuffer()`
- Streaming body, multipart upload
- `mode`, `credentials`, `cache`, `referrer`, `integrity`, `keepalive`
