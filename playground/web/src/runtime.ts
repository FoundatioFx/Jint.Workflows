// The .NET runtime in a Web Worker (public/worker.js), shared by the designer page. Activations
// run one at a time; a request with `trace: true` streams trace events while it runs.
import type { Trace, TraceEvent } from './designer/trace';

export type Suspension = { id: number; kind: 'sleep' | 'event' | 'retry' | 'suspend'; name: string; eventNames?: string[]; resumeAtMs?: number; attempt: number };
export type JournalEntry = { slot: number; type: string; name: string; resultJson?: string; error?: string; pending: boolean; attempt: number; resumeAtMs?: number; eventNames?: string[] };
export type Log = { kind: 'console' | 'step'; level: string; text: string; atMs: number };
export type Response = {
    /** `Replayed`: a `replay` request checked a saved state; `suspensions` says what it waits on. */
    status: 'Completed' | 'Suspended' | 'Faulted' | 'ContinuedAsNew' | 'Error' | 'Replayed';
    valueJson?: string; error?: { name: string; message: string; code?: string; step?: string };
    stateJson?: string; stateBytes: number; runId?: string;
    suspensions: Suspension[]; journal: JournalEntry[]; logs: Log[]; nowMs: number; elapsedMs: number; trace?: Trace;
};
export type Request = {
    action: 'start' | 'resume' | 'event' | 'timeout' | 'replay'; script: string; entryPoint?: string; argsJson?: string; stateJson?: string;
    nowMs: number; eventName?: string; payloadJson?: string;
    /** Which of the things it waits for to resume or time out. */
    suspensionId?: number;
    trace?: boolean; stepDelayScale?: number;
};

declare const __BUILD_ID__: string;
const TIMEOUT_MS = 30_000;

export class Runtime {
    private worker: Worker | undefined;
    private nextId = 1;
    private waiting = new Map<number, { resolve: (r: Response) => void; onTrace?: (e: TraceEvent) => void }>();
    ready!: Promise<{ workflows: string; jint: string }>;
    private settleReady: ((ready: Promise<{ workflows: string; jint: string }>) => void) | undefined;
    private cancelled = 0;

    constructor() { this.start(); }

    private start() {
        this.worker?.terminate();
        for (const w of this.waiting.values()) w.resolve(failure('PlaygroundError', 'The runtime restarted.'));
        this.waiting.clear();
        const worker = new Worker(`${import.meta.env.BASE_URL}worker.js?v=${encodeURIComponent(__BUILD_ID__)}`, { type: 'module' });
        this.worker = worker;
        const settlePrevious = this.settleReady;
        this.ready = new Promise((resolve, reject) => {
            this.settleReady = resolve;
            worker.onmessage = ({ data }) => {
                if (data.type === 'ready') resolve(data.versions);
                else if (data.type === 'fatal') reject(new Error(data.message));
                else if (data.type === 'trace') this.waiting.get(data.id)?.onTrace?.(data.event);
                else if (data.type === 'done') {
                    this.waiting.get(data.id)?.resolve(data.response);
                    this.waiting.delete(data.id);
                    if (data.fatal) this.start();
                }
            };
            worker.onerror = e => reject(new Error(e.message || 'The .NET runtime failed to start'));
        });
        this.ready.catch(() => { /* reported by whoever awaits it */ });
        // A worker replaced while it was still loading: whoever waits for it waits for this one.
        settlePrevious?.(this.ready);
    }

    /** Stops what's running, so the next activation doesn't queue behind it. */
    cancel() {
        this.cancelled++;
        if (this.waiting.size) this.start();
    }

    async activate(request: Request, onTrace?: (e: TraceEvent) => void): Promise<Response> {
        const cancelled = this.cancelled;
        try { await this.ready; } catch { return failure('RuntimeError', "The .NET runtime couldn't start in this browser. Check your connection and reload the page to try again."); }
        if (cancelled !== this.cancelled) return failure('Cancelled', 'The run was stopped.');
        const id = this.nextId++;
        // Slow motion spends most of its time on purpose.
        const limit = TIMEOUT_MS * Math.max(1, request.stepDelayScale ?? 1);
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                this.waiting.delete(id);
                this.start();
                resolve(failure('Timeout', `Stopped after ${limit / 1000} seconds. The runtime was restarted.`));
            }, limit);
            this.waiting.set(id, { resolve: r => { clearTimeout(timer); resolve(r); }, onTrace });
            this.worker!.postMessage({ type: 'activate', id, request: { entryPoint: entryPointOf(request.script), ...request } });
        });
    }
}

/** `export default async function main` exports `default`, and nothing called `main`. */
export const entryPointOf = (script: string) => /^\s*export\s+default\s+(async\s+)?function\s+main\b/m.test(script) ? 'default' : 'main';

function failure(name: string, message: string): Response {
    return { status: 'Error', error: { name, message }, stateBytes: 0, suspensions: [], journal: [], logs: [], nowMs: 0, elapsedMs: 0 };
}

// ---- Sharing: compressed JSON in the URL hash ----

export async function encodeShare(data: unknown): Promise<string> {
    const stream = new Blob([JSON.stringify(data)]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    const buffer = new Uint8Array(await new Response(stream).arrayBuffer());
    let binary = '';
    for (const b of buffer) binary += String.fromCharCode(b);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function decodeShare<T>(text: string): Promise<T> {
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return JSON.parse(await new Response(stream).text());
}
