using System.Globalization;
using System.Text.RegularExpressions;

namespace Jint.Workflows;

/// <summary>
/// Utility for parsing duration strings into <see cref="DateTimeOffset"/> values.
/// Supports formats like <c>"5d"</c>, <c>"2h"</c>, <c>"30m"</c>, <c>"10s"</c>,
/// or a raw number of milliseconds.
/// </summary>
public static class DurationParser
{
    /// <summary>
    /// Parse a duration value and return the absolute time at which
    /// the duration will have elapsed, relative to the given <paramref name="timeProvider"/>.
    /// Accepts a duration string (e.g. <c>"5d"</c>, <c>"30m"</c>) or a numeric
    /// millisecond value (int, long, double, or numeric string).
    /// </summary>
    public static DateTimeOffset Parse(object? duration, TimeProvider? timeProvider = null)
    {
        var now = (timeProvider ?? TimeProvider.System).GetUtcNow();

        if (duration is string s)
        {
            return ParseString(s, now);
        }

        if (duration is IConvertible)
        {
            var ms = Convert.ToDouble(duration, CultureInfo.InvariantCulture);
            if (double.IsNaN(ms) || ms < 0)
                throw new ArgumentException($"Invalid duration: {duration}. Durations can't be negative.");
            return now.AddMilliseconds(ms);
        }

        throw new ArgumentException($"Invalid duration: {duration}. Use a number (ms) or string like '5d', '2h', '30m', '10s'.");
    }

    private static readonly Regex s_part = new(@"\G\s*(\d+(?:\.\d+)?)\s*(ms|w|d|h|m|s)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    // "1500" (ms), or one or more number-unit pairs: "250ms", "10s", "30m", "2h", "5d", "1w", "1h30m".
    private static DateTimeOffset ParseString(string duration, DateTimeOffset now)
    {
        var str = duration.Trim();

        if (double.TryParse(str, NumberStyles.Float, CultureInfo.InvariantCulture, out var ms) && !str.Any(char.IsLetter))
        {
            if (double.IsNaN(ms) || ms < 0)
                throw new ArgumentException($"Invalid duration: {duration}. Durations can't be negative.");
            return now.AddMilliseconds(ms);
        }

        var total = TimeSpan.Zero;
        var position = 0;
        var parts = 0;
        for (var match = s_part.Match(str); match.Success; match = s_part.Match(str, position))
        {
            var value = double.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture);
            total += match.Groups[2].Value.ToLowerInvariant() switch
            {
                "ms" => TimeSpan.FromMilliseconds(value),
                "s" => TimeSpan.FromSeconds(value),
                "m" => TimeSpan.FromMinutes(value),
                "h" => TimeSpan.FromHours(value),
                "d" => TimeSpan.FromDays(value),
                _ => TimeSpan.FromDays(7 * value),
            };
            position = match.Index + match.Length;
            parts++;
        }

        if (parts == 0 || position != str.Length)
            throw new ArgumentException($"Invalid duration: {duration}. Use a number (ms) or a string like '250ms', '10s', '30m', '2h', '5d', '1w', or '1h30m'.");

        return now.Add(total);
    }
}
