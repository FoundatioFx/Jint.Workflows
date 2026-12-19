// Runs every template through the real WebAssembly runtime (built by `node playground/build.mjs`)
// with tracing on, and checks that the trace lands on the right blocks.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { playgroundCatalog } from './catalog';
import { generate } from './codegen';
import { languageOf, walk, type Block, type Doc, type Language } from './model';
import { useCatalog } from './scope';
import { stripTypes } from './strip-types';
import { allTemplates } from './templates';
import { applyEvent, emptyTrace, mapTrace, type Trace, type TraceEvent } from './trace';

useCatalog(playgroundCatalog);
const framework = join(__dirname, '../../public/_framework/dotnet.js');
const available = existsSync(framework);

type Response = { status: string; stateJson?: string; suspensions: { kind: string; eventNames?: string[]; resumeAtMs?: number }[]; trace?: Trace; valueJson?: string; error?: { message: string } };
let activate: (request: object) => Promise<{ response: Response; events: TraceEvent[] }>;

beforeAll(async () => {
    if (!available) return;
    const { dotnet } = await import(/* @vite-ignore */ pathToFileURL(framework).href);
    const runtime = await dotnet.create();
    let sink: TraceEvent[] = [];
    runtime.setModuleImports('playground', { trace: (json: string) => sink.push(JSON.parse(json)) });
    const api = (await runtime.getAssemblyExports(runtime.getConfig().mainAssemblyName)).Jint.Workflows.Playground.PlaygroundExports;
    activate = async request => {
        sink = [];
        const response = JSON.parse(await api.Activate(JSON.stringify({ entryPoint: 'main', trace: true, stepDelayScale: 0, ...request })));
        return { response, events: sink };
    };
}, 60_000);

/** Runs a document to the end the way the designer does, answering events with its samples. */
async function runToEnd(doc: Doc, events: Record<string, string> = {}) {
    const { code, ranges, mainStart } = generate(doc, playgroundCatalog);
    const script = languageOf(doc) === 'typescript' ? stripTypes(code) : code;
    let now = Date.UTC(2026, 0, 5, 9);
    let { response: r, events: live } = await activate({ action: 'start', script, argsJson: JSON.stringify(doc.params.map(p => p.sample ?? null)), nowMs: now });
    const views = [];
    for (let i = 0; i < 12; i++) {
        // The live events and the final trace agree.
        const rebuilt = live.reduce(applyEvent, emptyTrace());
        expect(rebuilt.live).toEqual(r.trace!.live);
        expect(rebuilt.replay).toEqual(r.trace!.replay);
        const phase = r.status === 'Completed' ? 'completed' : r.status === 'Suspended' || r.status === 'ContinuedAsNew' ? 'suspended' : 'faulted';
        views.push({ status: r.status, view: mapTrace(doc.body, ranges, mainStart, r.trace!, { phase }) });
        if (r.status !== 'Suspended') break;
        const s = r.suspensions[0];
        const name = s.eventNames?.[0];
        const payload = name ? events[name] ?? doc.samples?.[name] : undefined;
        if (s.kind === 'event' && payload !== undefined) {
            now += 60_000;
            ({ response: r, events: live } = await activate({ action: 'event', script, stateJson: r.stateJson, nowMs: now, eventName: name, payloadJson: payload }));
        } else {
            now = Math.max(now, s.resumeAtMs ?? now);
            ({ response: r, events: live } = await activate({ action: s.kind === 'event' ? 'timeout' : 'resume', script, stateJson: r.stateJson, nowMs: now }));
        }
    }
    return { views, last: r };
}

const template = (id: string) => allTemplates.find(t => t.id === id)!.doc();

describe.skipIf(!available)('templates on the runtime', () => {
    for (const t of allTemplates) {
        it(`${t.name} runs to the end, the same in JavaScript and TypeScript`, async () => {
            const results: Record<Language, { status: string; value?: string; path: string[] }> = {} as never;
            for (const language of ['javascript', 'typescript'] as const) {
                const doc = { ...t.doc(), language };
                const { last, views } = await runToEnd(doc);
                expect(last.error?.message, language).toBeUndefined();
                expect(['Completed', 'ContinuedAsNew']).toContain(last.status);
                // Block ids are made fresh per doc(): compare the path by position instead.
                const order: string[] = [];
                const index = new Map<string, number>();
                walk(doc.body, b => index.set(b.id, index.size));
                for (const v of views) for (const [id, b] of v.view.blocks) order.push(`${index.get(id)}×${b.visits}`);
                // Simulated ids are random on every run.
                results[language] = { status: last.status, value: last.valueJson?.replace(/"ch_[0-9a-f]+"/g, '"ch_…"'), path: order };
            }
            expect(results.typescript).toEqual(results.javascript);
        });
    }

    it('shows the approval workflow waiting at the event, then the path it took', async () => {
        const doc = template('support-approval');
        const event = doc.body[3] as Extract<Block, { kind: 'event' }>;
        const { views } = await runToEnd(doc);
        const [waiting, done] = views;
        expect(waiting.status).toBe('Suspended');
        expect(waiting.view.current).toBe(event.id);
        expect(waiting.view.blocks.get(event.id)?.status).toBe('waiting');
        for (const b of doc.body.slice(0, 3)) expect(waiting.view.blocks.get(b.id)?.status, b.kind).toBe('done');

        expect(done.status).toBe('Completed');
        const [check, send, finish] = event.received!;
        expect(done.view.blocks.has(check.id)).toBe(true);
        expect(done.view.blocks.has((check as Extract<Block, { kind: 'if' }>).then[0].id)).toBe(false);
        expect(done.view.blocks.has(send.id)).toBe(true);
        expect(done.view.blocks.has(finish.id)).toBe(true);
        for (const b of event.onTimeout!) expect(done.view.blocks.has(b.id)).toBe(false);
        expect(done.view.taken.has(`${event.id}:received`)).toBe(true);
        expect(done.view.taken.has(`${event.id}:onTimeout`)).toBe(false);
        expect(done.view.taken.has(`${check.id}:else`)).toBe(true);
        // The steps before the event were answered from the journal on the second activation.
        expect(done.view.blocks.get(doc.body[0].id)?.replayedOnly).toBe(true);
        expect(done.view.blocks.get(send.id)?.replayedOnly).toBe(false);
    });

    it('takes the timeout branch when nobody answers', async () => {
        const doc = template('support-approval');
        doc.samples = {};
        const event = doc.body[3] as Extract<Block, { kind: 'event' }>;
        const { views } = await runToEnd(doc);
        const done = views[views.length - 1].view;
        expect(done.taken.has(`${event.id}:onTimeout`)).toBe(true);
        for (const b of event.onTimeout!) expect(done.blocks.has(b.id)).toBe(true);
        for (const b of event.received!) expect(done.blocks.has(b.id)).toBe(false);
    });

    it('counts loop rounds and gives each parallel step its own calls', async () => {
        const doc = template('agent');
        const { views } = await runToEnd(doc);
        const done = views[views.length - 1].view;
        const parallel = doc.body[1] as Extract<Block, { kind: 'parallel' }>;
        for (const branch of parallel.branches) {
            const run = done.blocks.get(branch.body[0].id);
            expect(run?.calls.length, (branch.body[0] as Extract<Block, { kind: 'call' }>).fn).toBe(1);
        }
        const loop = doc.body[4] as Extract<Block, { kind: 'repeat' }>;
        const score = done.blocks.get(loop.body[0].id)!;
        expect(score.visits).toBe(3);
        expect(score.calls.map(c => JSON.parse(c.resultJson!).score)).toEqual([5, 7, 9]);
        const revise = done.blocks.get(loop.body[3].id)!;
        expect(revise.visits).toBe(2);
        expect(done.blocks.has((loop.body[2] as Extract<Block, { kind: 'if' }>).then[0].id)).toBe(true);
    });

    it('counts each item of a for-each once, even though every round waits', async () => {
        const doc = template('newsletter');
        const { views } = await runToEnd(doc);
        const done = views[views.length - 1].view;
        const loop = doc.body[1] as Extract<Block, { kind: 'forEach' }>;
        for (const b of loop.body) expect(done.blocks.get(b.id)?.visits, b.kind).toBe(3);
        expect(views.length).toBe(4);
    });

    it('marks the step that keeps failing as waiting for its retry', async () => {
        const doc = template('retries');
        const { views } = await runToEnd(doc);
        expect(views[0].status).toBe('Suspended');
        expect(views[0].view.current).toBe(doc.body[0].id);
        expect(views[0].view.blocks.get(doc.body[0].id)?.status).toBe('waiting');
        expect(views[views.length - 1].view.blocks.get(doc.body[3].id)).toBeDefined();
    });

    it('points at the block that failed', async () => {
        const doc = template('shipping-quote');
        doc.body.splice(2, 0, { kind: 'fail', id: 'boom', message: { t: 'text', parts: ['Out of stock'] } });
        const { views, last } = await runToEnd(doc);
        expect(last.status).toBe('Faulted');
        expect(views[0].view.current).toBe('boom');
        expect(views[0].view.blocks.get('boom')?.status).toBe('failed');
    });

    it('rebuilds the path of a saved run from its state alone, without running a step', async () => {
        const doc = template('support-approval');
        const { code, ranges, mainStart } = generate(doc, playgroundCatalog);
        const { response: started } = await activate({ action: 'start', script: code, argsJson: JSON.stringify([doc.params[0].sample]), nowMs: Date.UTC(2026, 0, 5) });
        expect(started.status).toBe('Suspended');
        // Later, somewhere else: all a host has is the script and the saved JSON.
        const { response: replayed } = await activate({ action: 'replay', script: code, stateJson: started.stateJson, nowMs: Date.UTC(2026, 0, 6) });
        expect(replayed.status).toBe('Replayed');
        expect((replayed as Response & { logs: unknown[] }).logs).toEqual([]);
        const view = mapTrace(doc.body, ranges, mainStart, replayed.trace!, { phase: 'suspended' });
        const event = doc.body[3];
        expect(view.current).toBe(event.id);
        expect(view.blocks.get(event.id)?.status).toBe('waiting');
        for (const b of doc.body.slice(0, 3)) {
            expect(view.blocks.get(b.id)?.status).toBe('done');
            expect(view.blocks.get(b.id)?.replayedOnly).toBe(true);
        }
        // The replay hands back what each step returned, from the journal.
        expect(JSON.parse(view.blocks.get(doc.body[0].id)!.calls[0].resultJson!)).toBe('shipping');
    });

    it('runs the TypeScript shipping quote', async () => {
        const { last } = await runToEnd(template('shipping-quote'));
        expect(JSON.parse(last.valueJson!)).toEqual({ subtotal: 55, shipping: 4, discount: 5.5, total: 53.5 });
    });

    it('scores the lead through an else-if chain', async () => {
        const doc = template('lead-score');
        const { last, views } = await runToEnd(doc);
        expect(JSON.parse(last.valueJson!)).toEqual({ score: 55, tier: 'hot' });
        const chain = doc.body[5] as Extract<Block, { kind: 'if' }>;
        expect(views[0].view.taken.has(`${chain.id}:then`)).toBe(true);
        expect(views[0].view.blocks.has(chain.else[0].id)).toBe(false);
    });

});

describe.skipIf(!available)('counting on the runtime', () => {
    it('counts each round of a loop around a parallel block once', async () => {
        const doc: Doc = {
            mode: 'workflow', name: 'x', params: [],
            body: [{
                kind: 'repeat', id: 'loop', counter: 'round', times: { t: 'number', v: 2 }, body: [{
                    kind: 'parallel', id: 'par', branches: [
                        { id: 'p1', body: [{ kind: 'call', id: 'a', fn: 'getUser', args: { userId: { t: 'text', parts: ['u'] } } }, { kind: 'log', id: 'l', level: 'log', message: { t: 'text', parts: ['x'] } }] },
                        { id: 'p2', body: [{ kind: 'call', id: 'b', fn: 'lookupOrder', args: { orderId: { t: 'text', parts: ['o'] } } }] },
                    ],
                }],
            }],
        };
        const { last } = await runToEnd(doc);
        expect(last.status).toBe('Completed');
        const { code, ranges, mainStart } = generate(doc, playgroundCatalog);
        const { response } = await activate({ action: 'start', script: code, argsJson: '[]', nowMs: 0 });
        const view = mapTrace(doc.body, ranges, mainStart, response.trace!, { phase: 'completed' });
        expect(view.blocks.get('par')?.visits).toBe(2);
        expect(view.blocks.get('a')?.visits).toBe(2);
        expect(view.blocks.get('loop')?.visits).toBe(1);
    });

    it('blames the step that failed, not one still waiting beside it', async () => {
        const doc: Doc = {
            mode: 'workflow', name: 'x', params: [],
            body: [{
                kind: 'parallel', id: 'par', branches: [
                    { id: 'p1', body: [{ kind: 'event', id: 'ev', event: 'approve', onTimeoutMode: 'fail' }] },
                    { id: 'p2', body: [{ kind: 'call', id: 'u', fn: 'getUser', args: { userId: { t: 'text', parts: ['u'] } } }, { kind: 'fail', id: 'boom', message: { t: 'text', parts: ['no'] } }] },
                ],
            }],
        };
        const { code, ranges, mainStart } = generate(doc, playgroundCatalog);
        const { response } = await activate({ action: 'start', script: code, argsJson: '[]', nowMs: 0 });
        expect(response.status).toBe('Faulted');
        const view = mapTrace(doc.body, ranges, mainStart, response.trace!, { phase: 'faulted' });
        expect(view.current).toBe('boom');
        expect(view.blocks.get('boom')?.status).toBe('failed');
    });
});
