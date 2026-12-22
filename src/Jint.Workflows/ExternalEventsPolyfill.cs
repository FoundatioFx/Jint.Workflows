namespace Jint.Workflows;

internal static class ExternalEventsPolyfill
{
    public const string Source = """
        (function() {
            // Captured before any workflow script runs, so a script that changes the
            // built-ins (e.g. Object.prototype.__timeout) can't change how events resolve.
            var isArray = Array.isArray;
            var hasOwn = Object.prototype.hasOwnProperty;
            var apply = Reflect.apply;
            globalThis.waitForEvent = async function(nameOrNames, opts) {
                var names = isArray(nameOrNames) ? nameOrNames : [nameOrNames];
                var timeout = opts ? opts.timeout : null;
                // 0 is a deadline that has already passed, not "no timeout".
                if (timeout !== 0) timeout = timeout || null;
                var result = await __wf_wait_event(names, timeout);

                if (result && apply(hasOwn, result, ['__timeout']) && result.__timeout) {
                    var err = new Error('waitForEvent timed out');
                    err.name = 'TimeoutError';
                    throw err;
                }

                if (isArray(nameOrNames)) {
                    return result;
                }
                return result ? result.payload : null;
            };
        })();
        """;
}
