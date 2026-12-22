// Drives every playground example to the end through the published WebAssembly runtime, the way the
// page does: start, then resume each suspension (skip ahead to timers and retries, raise the example's
// events), passing only the saved JSON state between activations. Also checks that runaway scripts and
// syntax errors come back as faults instead of hanging or killing the runtime.
//
//   node playground/check.mjs <dir containing _framework/>
import { readFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const runtimeDir = resolve(process.argv[2] ?? join(here, 'web/public'));
const { dotnet } = await import(pathToFileURL(join(runtimeDir, '_framework/dotnet.js')).href);
const runtime = await dotnet.create();
runtime.setModuleImports("playground", { trace: json => globalThis.__onTrace?.(JSON.parse(json)) });
const exports = (await runtime.getAssemblyExports(runtime.getConfig().mainAssemblyName)).Jint.Workflows.Playground.PlaygroundExports;
console.log('versions', exports.Versions());

const activate = async request => JSON.parse(await exports.Activate(JSON.stringify(request)));
const examples = JSON.parse(await readFile(join(here, 'examples/index.json'), 'utf8'));
let failures = 0;
const fail = message => { failures++; console.log('  FAIL', message); };

for (const example of examples) {
    const script = await readFile(join(here, 'examples', example.file), 'utf8');
    let now = Date.UTC(2026, 0, 5, 9, 0, 0);
    let r = await activate({ action: 'start', script, argsJson: JSON.stringify(example.args), nowMs: now });
    const trace = [];
    let continued = 0;
    let stepsRun = 0;
    for (let i = 0; i < 20; i++) {
        stepsRun += r.logs.filter(l => l.kind === 'step').length;
        trace.push(`${r.status}${r.suspensions.length ? ' [' + r.suspensions.map(s => s.kind + ':' + (s.eventNames?.join('|') ?? s.name)).join(', ') + ']' : ''} ${r.stateBytes}B ${r.elapsedMs}ms`);
        if (r.status === 'Faulted' || r.status === 'Error') { fail(`${example.id}: ${r.error?.name}: ${r.error?.message}`); break; }
        if (r.status === 'Completed') break;
        if (r.status === 'ContinuedAsNew') {
            if (++continued > 2) break;
            r = await activate({ action: 'resume', script, stateJson: r.stateJson, nowMs: now });
            continue;
        }
        const s = r.suspensions[0];
        if (s.kind === 'event') {
            const name = s.eventNames[0];
            const payload = example.events?.[name];
            if (payload === undefined) {
                now = s.resumeAtMs ?? now;
                r = await activate({ action: 'timeout', script, stateJson: r.stateJson, nowMs: now });
            } else {
                now += 60_000;
                r = await activate({ action: 'event', script, stateJson: r.stateJson, nowMs: now, eventName: name, payloadJson: payload });
            }
        } else {
            now = Math.max(now, s.resumeAtMs ?? now);
            r = await activate({ action: 'resume', script, stateJson: r.stateJson, nowMs: now });
        }
    }
    if (r.status !== 'Completed' && r.status !== 'Faulted' && r.status !== 'Error' && continued <= 2) fail(`${example.id}: still ${r.status} after ${trace.length} activations`);
    console.log(`${example.id}: ${trace.join(' -> ')}`);
    console.log(`  steps run ${stepsRun}, value ${(r.valueJson ?? '').replace(/\s+/g, ' ').slice(0, 140)}`);
    for (const log of r.logs) console.log(`  ${log.kind}: ${log.text.slice(0, 120)}`);
}

const faultCases = [
    ['infinite loop', 'async function main() { while (true) {} }'],
    ['deep recursion', 'async function main() { const f = () => f(); f(); }'],
    ['syntax error', 'async function main() { return 1 +; }'],
    ['missing entry point', 'async function start() {}'],
    ['huge allocation', "async function main() { let s = 'x'; for (;;) s += s; }"],
];
for (const [name, script] of faultCases) {
    const started = performance.now();
    const r = await activate({ action: 'start', script, argsJson: '[]', nowMs: Date.now() });
    const ms = Math.round(performance.now() - started);
    console.log(`${name}: ${r.status} ${r.error?.name}: ${r.error?.message?.slice(0, 90)} (${ms} ms)`);
    if (r.status !== 'Faulted' && r.status !== 'Error') fail(`${name} should fault`);
}

console.log(failures ? `${failures} failure(s)` : 'all good');
process.exit(failures ? 1 : 0);
