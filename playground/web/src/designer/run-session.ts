// One test run of a document: start it, deliver what it waits for, and keep the trace of the
// activation in progress up to date as events stream in. The host owns the clock, the way a
// real host would: "skip ahead" moves it to a timer's due time.
import type { BlockRange } from './codegen';
import type { Block, Doc } from './model';
import { applyEvent, emptyTrace, mapTrace, type RunView, type Trace, type TraceCall } from './trace';
import type { Request, Response, Suspension } from '../runtime';

export type Phase = 'running' | 'suspended' | 'completed' | 'faulted';

export interface Activation {
    label: string;
    detail?: string;
    response?: Response;
    trace: Trace;
    startedAt: number;
    /** The run number: continueAsNew starts the next one. */
    run: number;
}

export interface CompiledScript {
    code: string;
    /** What the engine runs: the code with TypeScript types blanked out. */
    script: string;
    ranges: BlockRange[];
    mainStart: number;
    doc: Doc;
}

export interface SessionHost {
    activate(request: Request, onTrace: (e: import('./trace').TraceEvent) => void): Promise<Response>;
    changed(session: RunSession): void;
}

export class RunSession {
    activations: Activation[] = [];
    phase: Phase = 'running';
    clock: number;
    state: string | undefined;
    last: Response | undefined;
    view: RunView;
    busy = false;
    runNumber = 1;
    speed = 2;
    stopped = false;
    private frame = 0;

    readonly compiled: CompiledScript;
    readonly args: unknown[];
    private host: SessionHost;

    constructor(compiled: CompiledScript, host: SessionHost, args: unknown[], now = Date.now()) {
        this.compiled = compiled;
        this.host = host;
        this.args = args;
        this.clock = Math.floor(now / 60_000) * 60_000;
        this.view = this.map(emptyTrace(), 'running');
    }

    get body(): Block[] { return this.compiled.doc.body; }
    get current(): Activation | undefined { return this.activations[this.activations.length - 1]; }
    get suspensions(): Suspension[] { return this.phase === 'suspended' && (this.last?.status === 'Suspended' || this.last?.status === 'Replayed') ? this.last.suspensions : []; }
    get continued() { return this.last?.status === 'ContinuedAsNew'; }

    private map(trace: Trace, phase: Phase): RunView {
        return mapTrace(this.compiled.doc.body, this.compiled.ranges, this.compiled.mainStart, trace, { phase });
    }

    start() {
        return this.step('Started', undefined, { action: 'start', script: this.compiled.script, argsJson: JSON.stringify(this.args), nowMs: this.clock });
    }

    /**
     * Picks up a run from its saved state alone: replays it without running a step, which shows the
     * path it took and where it's waiting, the way a host's run viewer would. Then it can carry on.
     */
    open(stateJson: string) {
        this.state = stateJson;
        return this.step('Opened a saved run', undefined, { action: 'replay', script: this.compiled.script, stateJson, nowMs: this.clock });
    }

    /** Fires the timer or retry the run is waiting on, moving the clock to when it's due. */
    skipAhead(s?: Suspension) {
        const target = s ?? this.suspensions.find(x => x.kind !== 'event') ?? this.suspensions[0];
        if (!target && !this.continued) return;
        if (target?.resumeAtMs !== undefined) this.clock = Math.max(this.clock, target.resumeAtMs);
        const label = this.continued ? 'Next run started' : target?.kind === 'retry' ? `Retried ${target.name}` : 'Timer fired';
        if (this.continued) this.runNumber++;
        return this.resume(label, undefined, { action: 'resume' });
    }

    raise(name: string, payloadJson: string) {
        this.clock += 60_000;
        return this.resume(`Event “${name}” arrived`, payloadJson.length > 80 ? payloadJson.slice(0, 80) + '…' : payloadJson, { action: 'event', eventName: name, payloadJson });
    }

    timeOut(s: Suspension) {
        if (s.resumeAtMs !== undefined) this.clock = Math.max(this.clock, s.resumeAtMs);
        return this.resume(`Nobody sent “${s.eventNames?.[0]}” in time`, undefined, { action: 'timeout' });
    }

    stop() { this.stopped = true; }

    private resume(label: string, detail: string | undefined, extra: Partial<Request>) {
        if (!this.state) return;
        return this.step(label, detail, { script: this.compiled.script, stateJson: this.state, nowMs: this.clock, action: 'resume', ...extra });
    }

    private async step(label: string, detail: string | undefined, request: Request) {
        if (this.busy || this.stopped) return;
        this.busy = true;
        this.phase = 'running';
        const activation: Activation = { label, detail, trace: emptyTrace(), startedAt: performance.now(), run: this.runNumber };
        this.activations.push(activation);
        this.view = this.map(activation.trace, 'running');
        this.host.changed(this);
        const response = await this.host.activate({ ...request, trace: true, stepDelayScale: this.speed }, e => {
            applyEvent(activation.trace, e);
            // Paint at most once a frame.
            if (!this.frame) this.frame = requestAnimationFrame(() => {
                this.frame = 0;
                if (this.current === activation && this.busy) { this.view = this.map(activation.trace, 'running'); this.host.changed(this); }
            });
        });
        if (this.stopped) return;
        activation.response = response;
        if (response.trace) activation.trace = response.trace;
        this.last = response;
        if (response.stateJson) this.state = response.stateJson;
        this.clock = Math.max(this.clock, response.nowMs || this.clock);
        this.phase = response.status === 'Completed' ? 'completed'
            : response.status === 'Suspended' || response.status === 'ContinuedAsNew' || (response.status === 'Replayed' && response.suspensions.length) ? 'suspended'
            : 'faulted';
        this.view = this.map(activation.trace, this.phase);
        this.busy = false;
        this.host.changed(this);
    }

    /** Every call the block made in the latest run, oldest first. */
    callsOf(blockId: string): TraceCall[] {
        return this.view.blocks.get(blockId)?.calls ?? [];
    }

    /** The suspension a waiting block is responsible for. */
    suspensionFor(block: Block): Suspension | undefined {
        const list = this.suspensions;
        if (!list.length) return undefined;
        if (block.kind === 'event') return list.find(s => s.kind === 'event' && s.eventNames?.includes(block.event));
        if (block.kind === 'wait') return list.find(s => s.kind === 'sleep');
        if (block.kind === 'call') return list.find(s => s.kind === 'retry' && s.name === block.fn);
        return undefined;
    }
}
