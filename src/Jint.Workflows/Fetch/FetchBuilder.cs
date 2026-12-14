using System.Globalization;
using System.Net;
using System.Net.Http;
using Foundatio.Resilience;

namespace Jint.Workflows.Fetch;

/// <summary>
/// Configures the built-in <c>fetch</c> registration. Call <see cref="UseHttpClient"/>
/// exactly once, and either <see cref="AllowHosts"/> or <see cref="AllowAnyHost"/>.
/// Optionally supply a resilience policy, a timeout, a request filter, and a response size limit.
/// <para>
/// Callers using <c>IHttpClientFactory</c> should resolve the client from the factory
/// themselves (e.g. <c>factory.CreateClient("jint-workflows")</c>) and pass the result.
/// </para>
/// </summary>
public sealed class FetchBuilder
{
    /// <summary>The default limit on a response body: 1 MiB.</summary>
    public const long DefaultMaxResponseBytes = 1024 * 1024;

    private static readonly IdnMapping s_idn = new();
    private HttpClient? _client;
    private readonly List<(string Host, int? Port)> _allowedHosts = new();
    private readonly List<Func<HttpRequestMessage, bool>> _filters = new();
    private bool _allowAnyHost;

    internal IResiliencePolicy? DefaultPolicy { get; private set; }
    internal TimeSpan? DefaultTimeout { get; private set; }
    internal long MaxResponseBytes { get; private set; } = DefaultMaxResponseBytes;
    internal IReadOnlyList<Func<HttpRequestMessage, bool>> Filters => _filters;

    /// <summary>
    /// Use a caller-owned <see cref="HttpClient"/> for all fetch requests.
    /// The workflow engine does not dispose the client. Its default headers (including
    /// any <c>Authorization</c> header) are sent with every request a script makes, so
    /// restrict hosts with <see cref="AllowHosts"/>. For scripts you don't trust, build
    /// the client on <see cref="FetchHandlers.CreatePublicNetworkOnly"/>.
    /// </summary>
    public FetchBuilder UseHttpClient(HttpClient client)
    {
        ArgumentNullException.ThrowIfNull(client);
        _client = client;
        return this;
    }

    /// <summary>
    /// The hosts scripts may fetch from. An entry is a host name (<c>api.example.com</c>),
    /// or <c>*.example.com</c> for any subdomain of <c>example.com</c> (not <c>example.com</c>
    /// itself). Without a port, an entry matches only the scheme's default port (80 or 443);
    /// add one to allow another (<c>api.example.com:8443</c>). Matching ignores case.
    /// Requests to other hosts fail in the script with an error, before anything is sent.
    /// </summary>
    public FetchBuilder AllowHosts(params string[] hosts)
    {
        ArgumentNullException.ThrowIfNull(hosts);
        foreach (var host in hosts)
        {
            ArgumentException.ThrowIfNullOrWhiteSpace(host, nameof(hosts));
            _allowedHosts.Add(ParseHostEntry(host));
        }
        return this;
    }

    // "host", "host:port", "*.domain", "*.domain:port", "1.2.3.4", "[::1]", "[::1]:8443", "::1".
    private static (string Host, int? Port) ParseHostEntry(string entry)
    {
        string Invalid() => throw new ArgumentException(
            $"'{entry}' is not a valid host entry. Use a host name, '*.domain', or an IP address, optionally with ':port' (IPv6 in brackets), without a scheme or path.", "hosts");

        var hostPart = entry.Trim();
        string? portPart = null;
        if (hostPart.StartsWith('['))
        {
            var close = hostPart.IndexOf(']');
            if (close < 0) Invalid();
            portPart = close + 1 < hostPart.Length ? (hostPart[close + 1] == ':' ? hostPart[(close + 2)..] : Invalid()) : null;
            hostPart = hostPart[1..close];
            if (!IPAddress.TryParse(hostPart, out _)) Invalid();
        }
        else if (hostPart.Count(c => c == ':') == 1)
        {
            var colon = hostPart.IndexOf(':');
            portPart = hostPart[(colon + 1)..];
            hostPart = hostPart[..colon];
        }

        int? port = null;
        if (portPart is not null)
        {
            if (!int.TryParse(portPart, NumberStyles.None, CultureInfo.InvariantCulture, out var p) || p is < 1 or > 65535) Invalid();
            port = int.Parse(portPart, CultureInfo.InvariantCulture);
        }

        if (IPAddress.TryParse(hostPart, out var ip)) return (ip.ToString(), port);

        var wildcard = hostPart.StartsWith("*.", StringComparison.Ordinal);
        var name = wildcard ? hostPart[2..] : hostPart;
        if (name.Length == 0 || name.IndexOfAny(['/', '?', '#', '@', '*', ' ', ':', '[', ']', '\\']) >= 0) Invalid();
        string ascii;
        try
        {
            ascii = s_idn.GetAscii(name).TrimEnd('.').ToLowerInvariant();
        }
        catch (ArgumentException)
        {
            return (Invalid(), null);
        }
        return (wildcard ? "*." + ascii : ascii, port);
    }

    /// <summary>
    /// Let scripts fetch from any host. Only use this when every script is trusted, or
    /// when the client is built on <see cref="FetchHandlers.CreatePublicNetworkOnly"/>
    /// and carries no credentials.
    /// </summary>
    public FetchBuilder AllowAnyHost()
    {
        _allowAnyHost = true;
        return this;
    }

    /// <summary>
    /// Inspect each request before it is sent; return false to block it. Runs after the
    /// host check, on every attempt. Use it to enforce methods, paths, or headers.
    /// </summary>
    public FetchBuilder UseRequestFilter(Func<HttpRequestMessage, bool> filter)
    {
        ArgumentNullException.ThrowIfNull(filter);
        _filters.Add(filter);
        return this;
    }

    /// <summary>
    /// The largest response body a script may receive, in bytes. Larger responses fail
    /// in the script with an error. Defaults to <see cref="DefaultMaxResponseBytes"/>.
    /// The body is stored in the journal, so this also bounds the state size per fetch.
    /// </summary>
    public FetchBuilder UseMaxResponseSize(long bytes)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(bytes);
        MaxResponseBytes = bytes;
        return this;
    }

    /// <summary>
    /// Apply a Foundatio resilience policy to every fetch request. Each attempt sends a
    /// new request. Blocked requests and oversized responses are not retried.
    /// </summary>
    public FetchBuilder UseDefaultPolicy(IResiliencePolicy policy)
    {
        ArgumentNullException.ThrowIfNull(policy);
        DefaultPolicy = policy;
        return this;
    }

    /// <summary>
    /// Apply a per-request timeout. Cancels each attempt after the elapsed time.
    /// </summary>
    public FetchBuilder UseDefaultTimeout(TimeSpan timeout)
    {
        if (timeout <= TimeSpan.Zero && timeout != Timeout.InfiniteTimeSpan)
            throw new ArgumentOutOfRangeException(nameof(timeout), timeout, "The timeout must be positive.");
        DefaultTimeout = timeout;
        return this;
    }

    internal HttpClient ResolveClient()
    {
        return _client ?? throw new InvalidOperationException(
            "FetchBuilder requires a call to UseHttpClient(...).");
    }

    internal void Validate()
    {
        _ = ResolveClient();
        if (!_allowAnyHost && _allowedHosts.Count == 0)
            throw new InvalidOperationException(
                "FetchBuilder requires AllowHosts(...) to list the hosts scripts may fetch from, or AllowAnyHost().");
    }

    internal bool IsHostAllowed(Uri uri)
    {
        if (_allowAnyHost) return true;
        var host = uri.HostNameType is UriHostNameType.IPv4 or UriHostNameType.IPv6
            ? IPAddress.Parse(uri.Host.Trim('[', ']')).ToString()
            : uri.IdnHost.TrimEnd('.').ToLowerInvariant();
        foreach (var (allowed, port) in _allowedHosts)
        {
            var portMatches = port is null ? uri.IsDefaultPort : uri.Port == port;
            var hostMatches = allowed.StartsWith("*.", StringComparison.Ordinal)
                ? host.EndsWith(allowed[1..], StringComparison.Ordinal)
                : host == allowed;
            if (hostMatches && portMatches) return true;
        }
        return false;
    }
}
