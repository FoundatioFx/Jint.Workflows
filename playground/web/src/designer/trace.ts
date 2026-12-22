// Maps what the engine reported (statement offsets, step calls) onto designer blocks: which ran,
// how many times, which is running or waiting now, and which branch each decision took.
import type { BlockRange } from './codegen';
import { childLists, walk, type Block } from './model';

/** One host call, as playground/Jint.Workflows.Playground/ExecutionTracer.cs reports it. */
export interface TraceCall {
    seq: number;
    name: string;
    offset: number;
    argsJson: string[];
    resultJson?: string;
    error?: string;
    replayed: boolean;
    status: 'running' | 'ok' | 'error' | 'pending';
    startedMs: number;
    durationMs: number;
}

export interface Trace {
    live: Record<string, number>;
    replay: Record<string, number>;
    last: number;
    calls: TraceCall[];
}

export interface TraceEvent {
    kind: 'hits' | 'call' | 'settle';
    live?: Record<string, number>;
    replay?: Record<string, number>;
    last?: number;
    call?: TraceCall;
}

export const emptyTrace = (): Trace => ({ live: {}, replay: {}, last: -1, calls: [] });

/** Folds a live event into the trace being built while an activation runs. */
export function applyEvent(trace: Trace, e: TraceEvent): Trace {
    const add = (into: Record<string, number>, from?: Record<string, number>) => { if (from) for (const [k, v] of Object.entries(from)) into[k] = (into[k] ?? 0) + v; };
    add(trace.live, e.live);
    add(trace.replay, e.replay);
    if (e.last !== undefined) trace.last = e.last;
    if (e.call) {
        const i = trace.calls.findIndex(c => c.seq === e.call!.seq);
        if (i >= 0) trace.calls[i] = e.call; else trace.calls.push(e.call);
    }
    return trace;
}

export type BlockStatus = 'done' | 'running' | 'waiting' | 'failed';

export interface BlockRun {
    /** Times the block's own statement ran. */
    visits: number;
    /** Ran only while replaying the journal: an earlier activation did it. */
    replayedOnly: boolean;
    status: BlockStatus;
    calls: TraceCall[];
}

export interface RunView {
    blocks: Map<string, BlockRun>;
    /** The block the run is at: running a step, waiting, or where it failed. */
    current?: string;
    /** `blockId:listKey` for every branch the run went down. */
    taken: Set<string>;
    /** Which block made each call, by call sequence number. */
    callBlocks: Map<number, string>;
    started: boolean;
}

export interface RunOutcome {
    /** `running` while an activation is in progress. */
    phase: 'running' | 'suspended' | 'completed' | 'faulted';
}

/** The innermost block whose code contains the offset. */
export function blockAt(ranges: BlockRange[], offset: number): string | undefined {
    let best: BlockRange | undefined;
    for (const r of ranges) {
        if (offset < r.start || offset >= Math.max(r.end, r.start + 1)) continue;
        if (!best || r.end - r.start < best.end - best.start) best = r;
    }
    return best?.id;
}

export function mapTrace(body: Block[], ranges: BlockRange[], mainStart: number, trace: Trace, outcome: RunOutcome): RunView {
    const blocks = new Map<string, BlockRun>();
    const run = (id: string) => {
        let r = blocks.get(id);
        if (!r) blocks.set(id, r = { visits: 0, replayedOnly: true, status: 'done', calls: [] });
        return r;
    };
    const starts = new Map<string, Set<number>>();
    for (const r of ranges) (starts.get(r.id) ?? starts.set(r.id, new Set()).get(r.id)!).add(r.start);
    // A block's own statement is the one at its start; others (a loop's test, a try's guard) count as at most one visit each.
    const exact = new Map<string, number>();
    const other = new Map<string, number>();
    let started = false;
    const count = (hits: Record<string, number>, replayed: boolean) => {
        for (const [key, n] of Object.entries(hits)) {
            const offset = Number(key);
            if (offset === mainStart) { started = true; continue; }
            const id = blockAt(ranges, offset);
            if (!id) continue;
            const r = run(id);
            if (starts.get(id)?.has(offset)) exact.set(id, (exact.get(id) ?? 0) + n);
            else other.set(id, Math.max(other.get(id) ?? 0, n));
            if (!replayed) r.replayedOnly = false;
            started = true;
        }
    };
    count(trace.replay, true);
    count(trace.live, false);

    const byId = new Map<string, Block>();
    walk(body, b => byId.set(b.id, b));
    // Calls in `await Promise.all([f(), g()])` are reported at that one statement; give each to its branch.
    const callBlock = (call: TraceCall): string | undefined => {
        const id = blockAt(ranges, call.offset);
        const block = id ? byId.get(id) : undefined;
        if (block?.kind !== 'parallel') return id;
        const candidates = block.branches.map(b => b.body[0]).filter(b => b?.kind === 'call' && b.fn === call.name);
        if (!candidates.length) return id;
        candidates.sort((a, b) => (blocks.get(a.id)?.calls.length ?? 0) - (blocks.get(b.id)?.calls.length ?? 0));
        return candidates[0].id;
    };
    const callBlocks = new Map<number, string>();
    for (const call of trace.calls) {
        const id = callBlock(call);
        if (!id) continue;
        callBlocks.set(call.seq, id);
        const r = run(id);
        r.calls.push(call);
        if (!call.replayed) r.replayedOnly = false;
    }

    // Containers count as visited when anything inside them ran.
    const parents = new Map<string, Block>();
    walk(body, (b, ps) => { if (ps.length) parents.set(b.id, ps[ps.length - 1]); });
    for (const id of [...blocks.keys()]) {
        let p = parents.get(id);
        while (p) {
            const r = run(p.id);
            if (!blocks.get(id)!.replayedOnly) r.replayedOnly = false;
            p = parents.get(p.id);
        }
    }
    for (const [id, r] of blocks) r.visits = exact.get(id) || other.get(id) || r.calls.length || 1;

    // Where the run is now. A failed run stopped at the last statement it ran, whatever else was still waiting.
    let current: string | undefined;
    const running = trace.calls.filter(c => c.status === 'running' || c.status === 'pending');
    if (outcome.phase === 'faulted') {
        if (trace.last >= 0) current = blockAt(ranges, trace.last);
        else if (running.length) current = callBlocks.get(running[running.length - 1].seq);
        if (current) run(current).status = 'failed';
    } else if (running.length) {
        current = callBlocks.get(running[running.length - 1].seq);
        for (const c of running) {
            const id = callBlocks.get(c.seq);
            if (id) run(id).status = c.status === 'running' && outcome.phase === 'running' ? 'running' : 'waiting';
        }
    } else if (trace.last >= 0 && outcome.phase === 'running') {
        current = blockAt(ranges, trace.last);
        if (current) run(current).status = 'running';
    }
    // A container of the current block is "running" too, for the outline, but keeps its own status.

    // Which branches ran.
    const taken = new Set<string>();
    walk(body, (b) => {
        const lists = childLists(b);
        if (!lists.length || !blocks.has(b.id)) return;
        const ran = lists.filter(l => l.blocks.some(x => blocks.has(x.id)));
        for (const l of ran) taken.add(`${b.id}:${l.key}`);
        if (ran.length || b.kind === 'parallel') {
            if (b.kind === 'parallel') for (const l of lists) taken.add(`${b.id}:${l.key}`);
            return;
        }
        // Nothing inside ran: the run went down an empty branch, if it got past this block.
        const empties = lists.filter(l => !l.blocks.length);
        if (empties.length === 1 && (b.kind === 'if' || b.kind === 'switch' || b.kind === 'event')) {
            const past = outcome.phase === 'completed' || hasLaterVisit(body, b.id, blocks);
            if (past) taken.add(`${b.id}:${empties[0].key}`);
        }
    });

    return { blocks, current, taken, callBlocks, started: started || blocks.size > 0 };
}


function hasLaterVisit(body: Block[], id: string, blocks: Map<string, BlockRun>): boolean {
    let seen = false;
    let later = false;
    walk(body, b => {
        if (b.id === id) { seen = true; return; }
        if (seen && blocks.has(b.id)) later = true;
    });
    return later;
}
