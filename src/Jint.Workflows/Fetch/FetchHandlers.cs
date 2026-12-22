using System.Net;
using System.Net.Sockets;

namespace Jint.Workflows.Fetch;

/// <summary>
/// HTTP handlers for running <c>fetch</c> on behalf of scripts you don't trust.
/// </summary>
public static class FetchHandlers
{
    /// <summary>
    /// A handler that only connects to public internet addresses. It refuses loopback,
    /// private, link-local (including cloud metadata at 169.254.169.254), carrier-grade NAT,
    /// multicast, and reserved ranges, checked on the resolved address at connect time,
    /// so DNS names that point inward are refused too. It doesn't follow redirects itself,
    /// so <c>fetch</c> follows them and checks every hop against the host list. It doesn't
    /// use a proxy or a cookie container.
    /// </summary>
    public static SocketsHttpHandler CreatePublicNetworkOnly() => new()
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        UseProxy = false,
        AutomaticDecompression = DecompressionMethods.All,
        ConnectCallback = async (context, cancellationToken) =>
        {
            var host = context.DnsEndPoint.Host;
            var addresses = IPAddress.TryParse(host, out var literal)
                ? [literal]
                : await Dns.GetHostAddressesAsync(host, cancellationToken).ConfigureAwait(false);

            if (addresses.Length == 0 || !addresses.All(IsPublic))
                throw new NonPublicAddressException($"Refusing to connect to '{host}': it resolves to a non-public address.");

            var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
            try
            {
                await socket.ConnectAsync(addresses, context.DnsEndPoint.Port, cancellationToken).ConfigureAwait(false);
                return new NetworkStream(socket, ownsSocket: true);
            }
            catch
            {
                socket.Dispose();
                throw;
            }
        },
    };

    /// <summary>
    /// A handler for <c>fetch</c> on networks you trust: it doesn't follow redirects itself
    /// (so <c>fetch</c> checks every hop against the host list), doesn't keep cookies
    /// between requests (so one workflow's cookies never reach another), and decompresses
    /// responses. Prefer it over a default <see cref="HttpClient"/>.
    /// </summary>
    public static SocketsHttpHandler Create() => new()
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        AutomaticDecompression = DecompressionMethods.All,
    };

    /// <summary>True for addresses on the public internet.</summary>
    public static bool IsPublic(IPAddress address)
    {
        if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();

        if (address.AddressFamily == AddressFamily.InterNetwork)
        {
            var b = address.GetAddressBytes();
            return !(b[0] == 0                                   // 0.0.0.0/8
                     || b[0] == 10                               // 10.0.0.0/8
                     || (b[0] == 100 && (b[1] & 0xC0) == 64)     // 100.64.0.0/10 carrier-grade NAT
                     || b[0] == 127                              // loopback
                     || (b[0] == 169 && b[1] == 254)             // link-local, cloud metadata
                     || (b[0] == 168 && b[1] == 63 && b[2] == 129 && b[3] == 16) // Azure's host agent, reachable from every VM
                     || (b[0] == 172 && (b[1] & 0xF0) == 16)     // 172.16.0.0/12
                     || (b[0] == 192 && b[1] == 0 && b[2] == 0)  // 192.0.0.0/24
                     || (b[0] == 192 && b[1] == 0 && b[2] == 2)  // TEST-NET-1
                     || (b[0] == 192 && b[1] == 88 && b[2] == 99)  // 6to4 relay anycast
                     || (b[0] == 192 && b[1] == 168)             // 192.168.0.0/16
                     || (b[0] == 198 && (b[1] & 0xFE) == 18)     // 198.18.0.0/15 benchmarking
                     || (b[0] == 198 && b[1] == 51 && b[2] == 100) // TEST-NET-2
                     || (b[0] == 203 && b[1] == 0 && b[2] == 113)  // TEST-NET-3
                     || b[0] >= 224);                            // multicast, reserved, broadcast
        }

        if (address.AddressFamily == AddressFamily.InterNetworkV6)
        {
            var b = address.GetAddressBytes();
            // 64:ff9b::/96 (well-known NAT64) embeds an IPv4 address; check it.
            if (b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b && b.AsSpan(4, 8).IndexOfAnyExcept((byte)0) < 0)
                return IsPublic(new IPAddress(b[12..16]));
            // Otherwise only global unicast (2000::/3) is public.
            if ((b[0] & 0xE0) != 0x20) return false;
            // 2002::/16 6to4 embeds an IPv4 address.
            if (b[0] == 0x20 && b[1] == 0x02)
                return IsPublic(new IPAddress(b[2..6]));
            // 2001::/23 IANA special purpose (Teredo, benchmarking, ORCHID, ...), 2001:db8::/32 documentation.
            if (b[0] == 0x20 && b[1] == 0x01 && b[2] < 0x02) return false;
            if (b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x0d && b[3] == 0xb8) return false;
            // 3fff::/20 documentation.
            if (b[0] == 0x3f && b[1] == 0xff && (b[2] & 0xF0) == 0) return false;
            return true;
        }

        return false;
    }
}
