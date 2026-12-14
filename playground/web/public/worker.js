// The .NET side of the playground runs here, in a module worker, so a script that never stops only
// blocks a thread the page can terminate. The page keeps one worker for every activation and replaces
// it after a timeout.
//
// Page -> worker: { type: "activate", id, request }
// Worker -> page: { type: "ready", versions, bootMs } once, { type: "fatal", message } if .NET can't start,
//                 { type: "done", id, response, fatal }.
const started = performance.now();
const { dotnet } = await import('./_framework/dotnet.js' + new URL(import.meta.url).search);

const exportsPromise = (async () => {
    const runtime = await dotnet.create();
    const assemblyExports = await runtime.getAssemblyExports(runtime.getConfig().mainAssemblyName);
    return assemblyExports.Jint.Workflows.Playground.PlaygroundExports;
})();

exportsPromise.then(
    exports => postMessage({ type: 'ready', versions: JSON.parse(exports.Versions()), bootMs: Math.round(performance.now() - started) }),
    error => postMessage({ type: 'fatal', message: String(error?.message ?? error) }));

// Activations are serialized: the page sends one at a time, and the queue keeps that true if it doesn't.
let queue = Promise.resolve();

self.onmessage = ({ data }) => {
    if (data?.type !== 'activate') return;
    queue = queue.then(async () => {
        const exports = await exportsPromise;
        let response;
        let fatal = false;
        try {
            response = JSON.parse(await exports.Activate(JSON.stringify(data.request)));
        } catch (error) {
            // Activate catches every workflow exception, so this is the .NET runtime itself failing.
            fatal = true;
            response = { status: 'Error', error: { name: 'PlaygroundError', message: String(error?.message ?? error) }, logs: [], suspensions: [], journal: [] };
        }
        postMessage({ type: 'done', id: data.id, response, fatal });
    });
};
