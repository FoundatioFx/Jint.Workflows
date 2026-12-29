using System.Text;

namespace Jint.Workflows.Fetch;

internal static class FetchStep
{
    private const string DefaultContentType = "application/json";

    static FetchStep()
    {
        // Lets response and request bodies use charsets such as windows-1252.
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
    }

    // Headers that control the connection, message framing, or content coding. Scripts
    // can't set them (the Fetch standard forbids the same ones).
    private static readonly HashSet<string> s_forbiddenHeaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "host", "content-length", "connection", "keep-alive", "transfer-encoding", "te", "trailer",
        "upgrade", "expect", "proxy-authorization", "proxy-connection", "accept-encoding", "accept-charset",
    };

    private static readonly HashSet<string> s_forbiddenMethods = new(StringComparer.OrdinalIgnoreCase) { "CONNECT", "TRACE", "TRACK" };

    // Response headers scripts don't see, as in browsers.
    private static readonly HashSet<string> s_hiddenResponseHeaders = new(StringComparer.OrdinalIgnoreCase) { "set-cookie", "set-cookie2" };

    private static bool IsToken(string value)
    {
        if (value.Length == 0) return false;
        foreach (var c in value)
        {
            if (c > 0x7E || c <= 0x20 || "\"(),/:;<=>?@[\\]{}".Contains(c)) return false;
        }

        return true;
    }

    public static async Task<object?> ExecuteAsync(
        FetchBuilder builder,
        object?[] args,
        CancellationToken cancellationToken)
    {
        if (args.Length == 0 || args[0] is not string url)
        {
            throw new FetchBlockedException("fetch requires a URL string as the first argument.");
        }

        var init = args.Length > 1 ? args[1] as IDictionary<string, object?> : null;
        var client = builder.ResolveClient();

        // Resolve and check the URL once, before anything is sent.
        // On Unix, "/path" parses as an absolute file URI; treat it as relative.
        var kind = url.StartsWith('/') ? UriKind.Relative : UriKind.RelativeOrAbsolute;
        if (!Uri.TryCreate(url, kind, out var uri))
            throw new FetchBlockedException($"fetch: '{url}' is not a valid URL.");
        if (!uri.IsAbsoluteUri)
        {
            uri = client.BaseAddress is not null
                ? new Uri(client.BaseAddress, uri)
                : throw new FetchBlockedException($"fetch: '{url}' is a relative URL and the HttpClient has no BaseAddress.");
        }

        if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)
            throw new FetchBlockedException($"fetch: the '{uri.Scheme}' scheme is not supported.");
        if (uri.UserInfo.Length > 0)
            throw new FetchBlockedException("fetch: URLs with credentials (user:password@) aren't supported. Send an Authorization header instead.");
        if (!builder.IsHostAllowed(uri))
            throw new FetchBlockedException($"fetch: requests to '{uri.Host}' are not allowed.");

        var methodName = GetString(init, "method") ?? "GET";
        if (!IsToken(methodName))
            throw new FetchBlockedException($"fetch: '{methodName}' is not a valid HTTP method.");
        if (s_forbiddenMethods.Contains(methodName))
            throw new FetchBlockedException($"fetch: the {methodName.ToUpperInvariant()} method isn't allowed.");
        var method = new HttpMethod(methodName.ToUpperInvariant());

        var reqHeaders = ExtractHeaders(init);
        foreach (var (key, value) in reqHeaders)
        {
            if (s_forbiddenHeaders.Contains(key) || key.StartsWith("proxy-", StringComparison.OrdinalIgnoreCase))
                throw new FetchBlockedException($"fetch: the '{key}' header can't be set by scripts.");
            // Values are sent without validation, so a line break would start a new header.
            if (!IsToken(key) || value.AsSpan().IndexOfAny("\r\n\0") >= 0)
                throw new FetchBlockedException($"fetch: the '{key}' header contains a line break or other invalid character.");
            foreach (var c in value)
            {
                if (c > 0x7F)
                    throw new FetchBlockedException($"fetch: the '{key}' header value must be ASCII. Encode it first (e.g. encodeURIComponent).");
            }
        }

        var bodyValue = TryGet(init, "body");
        if (bodyValue is not null && (method == HttpMethod.Get || method == HttpMethod.Head))
            throw new FetchBlockedException($"fetch: a {method} request can't have a body.");
        if (bodyValue is not null && bodyValue is not string)
            throw new FetchBlockedException("fetch: the body must be a string. Use JSON.stringify(...) for objects.");
        if (bodyValue is not null)
        {
            // Fail now on a malformed Content-Type or an unknown charset, not mid-send.
            var contentType = reqHeaders.TryGetValue("content-type", out var ctValue) ? ctValue : DefaultContentType;
            _ = ParseContentType(contentType);
        }

        var request = new FetchRequest(method, uri, reqHeaders, (string?)bodyValue);

        if (builder.DefaultPolicy is null)
        {
            return await SendAsync(builder, client, request, cancellationToken).ConfigureAwait(false);
        }

        // Blocked requests and oversized responses are final: don't let the policy retry them.
        FetchBlockedException? blocked = null;
        var result = await builder.DefaultPolicy.ExecuteAsync<object?>(
            async attemptCt =>
            {
                try
                {
                    return await SendAsync(builder, client, request, attemptCt).ConfigureAwait(false);
                }
                catch (FetchBlockedException ex)
                {
                    blocked = ex;
                    return null;
                }
            },
            cancellationToken).ConfigureAwait(false);

        if (blocked is not null) throw blocked;
        return result;
    }

    private const int MaxRedirects = 20;

    private sealed record FetchRequest(HttpMethod Method, Uri Uri, Dictionary<string, string> Headers, string? Body);

    private static HttpRequestMessage CreateMessage(FetchBuilder builder, FetchRequest fetch)
    {
        var request = new HttpRequestMessage(fetch.Method, fetch.Uri);
        if (fetch.Body is not null)
        {
            var contentType = fetch.Headers.TryGetValue("content-type", out var ct) ? ct : DefaultContentType;
            var (mediaType, encoding) = ParseContentType(contentType);
            request.Content = new ByteArrayContent(encoding.GetBytes(fetch.Body));
            request.Content.Headers.ContentType = mediaType;
        }

        foreach (var (k, v) in fetch.Headers)
        {
            if (string.Equals(k, "content-type", StringComparison.OrdinalIgnoreCase)) continue;
            if (!request.Headers.TryAddWithoutValidation(k, v))
            {
                request.Content?.Headers.TryAddWithoutValidation(k, v);
            }
        }

        foreach (var filter in builder.Filters)
        {
            if (!filter(request))
            {
                request.Dispose();
                throw new FetchBlockedException($"fetch: the request to '{fetch.Uri}' was blocked by a request filter.");
            }
        }

        return request;
    }

    /// <summary>
    /// Encode the body in the declared charset. Without one, text and JSON types get
    /// <c>charset=utf-8</c>; other types (e.g. multipart) are sent as UTF-8 without a label.
    /// </summary>
    private static (System.Net.Http.Headers.MediaTypeHeaderValue, Encoding) ParseContentType(string contentType)
    {
        if (!System.Net.Http.Headers.MediaTypeHeaderValue.TryParse(contentType, out var mediaType) || mediaType.MediaType is null)
            throw new FetchBlockedException($"fetch: '{contentType}' is not a valid Content-Type.");

        if (mediaType.CharSet is { } charset)
        {
            try
            {
                return (mediaType, Encoding.GetEncoding(charset.Trim('"')));
            }
            catch (ArgumentException)
            {
                throw new FetchBlockedException($"fetch: the '{charset}' charset is not supported.");
            }
        }

        var type = mediaType.MediaType.ToLowerInvariant();
        if (type.StartsWith("text/", StringComparison.Ordinal) || type == "application/json" || type.EndsWith("+json", StringComparison.Ordinal))
            mediaType.CharSet = "utf-8";
        return (mediaType, new UTF8Encoding(false));
    }

    private static async Task<object?> SendAsync(
        FetchBuilder builder,
        HttpClient client,
        FetchRequest fetch,
        CancellationToken cancellationToken)
    {
        // HttpClient.Timeout stops at the response headers, because the body is streamed. Apply it
        // to the whole attempt, so a server that sends the body slowly can't hold the run.
        var timeout = builder.DefaultTimeout ?? client.Timeout;
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        linkedCts.CancelAfter(timeout);
        try
        {
            return await SendAndReadAsync(builder, client, fetch, linkedCts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException ex) when (builder.DefaultTimeout is null && linkedCts.IsCancellationRequested && !cancellationToken.IsCancellationRequested)
        {
            throw new TaskCanceledException($"fetch: the request was canceled after the HttpClient.Timeout of {timeout.TotalSeconds} seconds.", ex);
        }
    }

    private static async Task<object?> SendAndReadAsync(
        FetchBuilder builder,
        HttpClient client,
        FetchRequest fetch,
        CancellationToken effectiveCt)
    {

        var requestedUri = fetch.Uri;
        for (var hops = 0; ; hops++)
        {
            using var request = CreateMessage(builder, fetch);
            HttpResponseMessage sent;
            try
            {
                sent = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, effectiveCt).ConfigureAwait(false);
            }
            catch (HttpRequestException ex) when (FindRefusal(ex) is { } refusal)
            {
                // FetchHandlers.CreatePublicNetworkOnly() refused the address: final, like a blocked host.
                throw new FetchBlockedException("fetch: " + refusal.Message);
            }

            using var response = sent;

            // A handler that follows redirects itself skips the per-hop checks below; at
            // least never hand the script a body from a host it can't call.
            var finalUri = response.RequestMessage?.RequestUri ?? fetch.Uri;
            if (!builder.IsHostAllowed(finalUri))
                throw new FetchBlockedException($"fetch: the request was redirected to '{finalUri.Host}', which is not allowed.");

            var status = (int)response.StatusCode;
            // Follow redirects only when the handler didn't: if it followed some already and
            // handed back a 3xx, it gave up on purpose, and following again would multiply loops.
            var handlerRedirected = finalUri != fetch.Uri;
            if (!handlerRedirected && status is 301 or 302 or 303 or 307 or 308 && response.Headers.Location is { } location)
            {
                // Follow redirects here, checking every hop like the first request.
                if (hops >= MaxRedirects)
                    throw new FetchBlockedException($"fetch: more than {MaxRedirects} redirects.");
                var next = location.IsAbsoluteUri ? location : new Uri(finalUri, location);
                if (next.Scheme != Uri.UriSchemeHttp && next.Scheme != Uri.UriSchemeHttps)
                    throw new FetchBlockedException($"fetch: redirect to the unsupported '{next.Scheme}' scheme.");
                if (!builder.IsHostAllowed(next))
                    throw new FetchBlockedException($"fetch: the request was redirected to '{next.Host}', which is not allowed.");

                var headers = new Dictionary<string, string>(fetch.Headers, StringComparer.OrdinalIgnoreCase);
                var method = fetch.Method;
                var body = fetch.Body;
                if ((status == 303 && method != HttpMethod.Head) || (status is 301 or 302 && method == HttpMethod.Post))
                {
                    method = HttpMethod.Get;
                    body = null;
                    headers.Remove("content-type");
                }
                // A POST that redirects to its own page as a GET (post/redirect/get) is fine.
                if (next == finalUri && method == fetch.Method)
                    throw new FetchBlockedException($"fetch: '{finalUri}' redirects to itself.");
                // Like browsers: credentials set by the script don't follow a redirect to another origin.
                if (!string.Equals(next.GetLeftPart(UriPartial.Authority), finalUri.GetLeftPart(UriPartial.Authority), StringComparison.OrdinalIgnoreCase))
                {
                    headers.Remove("authorization");
                    headers.Remove("cookie");
                }

                fetch = new FetchRequest(method, next, headers, body);
                continue;
            }

            var bodyText = await ReadBodyAsync(response, builder.MaxResponseBytes, effectiveCt).ConfigureAwait(false);

            var respHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var h in response.Headers)
            {
                if (s_hiddenResponseHeaders.Contains(h.Key)) continue;
                respHeaders[h.Key.ToLowerInvariant()] = string.Join(", ", h.Value);
            }

            foreach (var h in response.Content.Headers)
            {
                respHeaders[h.Key.ToLowerInvariant()] = string.Join(", ", h.Value);
            }

            // Compare Uri objects: a plain string compare would treat "https://a.com" and
            // its normalized form "https://a.com/" as a redirect.
            var redirected = hops > 0 || finalUri != requestedUri;

            return new Dictionary<string, object?>
            {
                ["ok"] = status >= 200 && status < 300,
                ["status"] = status,
                ["statusText"] = response.ReasonPhrase ?? "",
                // Escaped form without credentials or fragment, like Response.url in browsers.
                ["url"] = finalUri.GetComponents(UriComponents.HttpRequestUrl, UriFormat.UriEscaped),
                ["redirected"] = redirected,
                ["headers"] = respHeaders,
                ["bodyText"] = bodyText,
            };
        }
    }

    private static async Task<string> ReadBodyAsync(HttpResponseMessage response, long maxBytes, CancellationToken cancellationToken)
    {
        // A HEAD response has the length of the body it doesn't send.
        if (response.Content.Headers.ContentLength > maxBytes && response.RequestMessage?.Method != HttpMethod.Head)
            throw TooLarge(maxBytes);

        await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken).ConfigureAwait(false);
        using var buffer = new MemoryStream();
        var chunk = new byte[16 * 1024];
        int read;
        while ((read = await stream.ReadAsync(chunk, cancellationToken).ConfigureAwait(false)) > 0)
        {
            if (buffer.Length + read > maxBytes) throw TooLarge(maxBytes);
            buffer.Write(chunk, 0, read);
        }

        buffer.Position = 0;
        using var reader = new StreamReader(buffer, GetEncoding(response.Content.Headers.ContentType?.CharSet), detectEncodingFromByteOrderMarks: true);
        return await reader.ReadToEndAsync(cancellationToken).ConfigureAwait(false);
    }

    private static FetchBlockedException TooLarge(long maxBytes) =>
        new($"fetch: the response body is larger than the {maxBytes}-byte limit.", "RESPONSE_TOO_LARGE");

    private static NonPublicAddressException? FindRefusal(Exception? ex)
    {
        for (; ex is not null; ex = ex.InnerException)
        {
            if (ex is NonPublicAddressException refusal) return refusal;
        }

        return null;
    }

    private static Encoding GetEncoding(string? charset)
    {
        if (string.IsNullOrWhiteSpace(charset)) return Encoding.UTF8;
        try
        {
            return Encoding.GetEncoding(charset.Trim('"'));
        }
        catch (ArgumentException)
        {
            return Encoding.UTF8;
        }
    }

    private static Dictionary<string, string> ExtractHeaders(IDictionary<string, object?>? init)
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (init is null || !init.TryGetValue("headers", out var h) || h is null) return result;

        if (h is IDictionary<string, object?> dict)
        {
            foreach (var kv in dict)
            {
                if (kv.Value is not null)
                {
                    result[kv.Key] = kv.Value.ToString() ?? "";
                }
            }
        }

        return result;
    }

    private static string? GetString(IDictionary<string, object?>? dict, string key)
    {
        if (dict is null || !dict.TryGetValue(key, out var v)) return null;
        return v?.ToString();
    }

    private static object? TryGet(IDictionary<string, object?>? dict, string key)
    {
        if (dict is null || !dict.TryGetValue(key, out var v)) return null;
        return v;
    }
}

/// <summary>
/// A fetch the configuration doesn't allow, or an invalid one. Never retried. Its
/// message is safe to show scripts.
/// </summary>
internal sealed class FetchBlockedException(string message, string code = "FETCH_BLOCKED") : StepException(message, code);

/// <summary>Thrown by <see cref="FetchHandlers.CreatePublicNetworkOnly"/> when it refuses an address.</summary>
internal sealed class NonPublicAddressException(string message) : HttpRequestException(message);
