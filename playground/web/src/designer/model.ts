// The designer's document model. A script is a tree: a list of blocks, where some blocks (if,
// loops, parallel...) hold lists of their own. Async code is already shaped like this, which is
// why the designer is a structured flow and not a free-form graph: every diagram is valid code,
// and code the designer generates parses back into the same diagram.

/** `workflow`: durable, so it can wait (sleep, waitForEvent, retries). `script`: runs start to finish in one go. */
export type Mode = 'workflow' | 'script';

/** What the code is written in. Either kind of document can be either language. */
export type Language = 'javascript' | 'typescript';

/** A document's language. Designs saved before documents had one were JavaScript workflows and TypeScript scripts. */
export function languageOf(doc: Pick<Doc, 'mode' | 'language'>): Language {
    return doc.language ?? (doc.mode === 'script' ? 'typescript' : 'javascript');
}

/** The shape of a value, used for the data picker, validation and TypeScript types. */
export type Shape =
    | { type: 'string' | 'number' | 'boolean' | 'any' | 'null' }
    | { type: 'object'; fields: Field[] }
    | { type: 'array'; of: Shape };

export interface Field {
    name: string;
    shape: Shape;
    /** Shown in the data picker and test forms. */
    label?: string;
    optional?: boolean;
}

/** One input of the script: a parameter of `main`. */
export interface Param {
    name: string;
    shape: Shape;
    /** A sample value (JSON) for test runs. */
    sample?: unknown;
    /** A default value as code, e.g. `1`. */
    defaultCode?: string;
    /** `input?: string` */
    optional?: boolean;
    /** Its type as written in the code, when `shape` can't say all of it: `Order`, `'a' | 'b'`. */
    type?: string;
}

/** A piece of text with values from earlier steps mixed in: `Hi {user.name}!` */
export type TextPart = string | { expr: string };

/** A value given to a step or a block setting. */
export type Value =
    | { t: 'text'; parts: TextPart[] }
    | { t: 'number'; v: number }
    | { t: 'bool'; v: boolean }
    | { t: 'null' }
    /** A value from earlier: a variable or a path into one, e.g. `review.approved`. */
    | { t: 'ref'; path: string }
    | { t: 'list'; items: Value[] }
    | { t: 'object'; entries: { key: string; value: Value }[] }
    /** Anything else, as a JavaScript expression. */
    | { t: 'expr'; code: string };

export type Operator =
    | 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'
    | 'contains' | 'notContains' | 'startsWith' | 'endsWith'
    | 'truthy' | 'falsy';

export interface Rule {
    left: Value;
    op: Operator;
    right?: Value;
}

export type Condition =
    | { t: 'rules'; join: 'and' | 'or'; rules: Rule[] }
    | { t: 'expr'; code: string };

export type DurationUnit = 's' | 'm' | 'h' | 'd' | 'w';

interface BlockBase {
    id: string;
    /** A note shown on the card and written as a comment above the code. */
    note?: string;
}

/** Calls a host function (a step): `const draft = await askLLM(prompt)` */
export interface CallBlock extends BlockBase {
    kind: 'call';
    fn: string;
    args: Record<string, Value | undefined>;
    /** Save the result under this name. */
    saveAs?: string;
    /** The type the code gives the saved name: `const order: Order = ...` */
    type?: string;
}

/** `await sleep('3d')` */
export interface WaitBlock extends BlockBase {
    kind: 'wait';
    duration: Value;
}

/** `await waitForEvent('review', { timeout: '3d' })`. */
export interface EventBlock extends BlockBase {
    kind: 'event';
    event: string;
    saveAs?: string;
    /** What the event carries, for the data picker and the "send event" form. */
    payload?: Shape;
    /** Its type as written in the code, when `payload` can't say all of it. */
    payloadType?: string;
    /** The type the code gives the saved name: `const review: Review = ...` */
    type?: string;
    timeout?: Value;
    /**
     * What happens when the timeout passes: `branch` runs `onTimeout` (try/catch on TimeoutError),
     * `value` continues with `timeoutValue`, `fail` lets the TimeoutError end the run.
     */
    onTimeoutMode?: 'branch' | 'value' | 'fail';
    /** The steps run when the event arrives (branch mode). */
    received?: Block[];
    onTimeout?: Block[];
    timeoutValue?: Value;
}

export interface IfBlock extends BlockBase {
    kind: 'if';
    condition: Condition;
    then: Block[];
    else: Block[];
}

export interface SwitchCase {
    id: string;
    values: Value[];
    body: Block[];
}

/** Choose a path by value: `switch (category) { case 'billing': ... }` */
export interface SwitchBlock extends BlockBase {
    kind: 'switch';
    subject: Value;
    cases: SwitchCase[];
    otherwise: Block[];
}

/** `for (const item of list) { ... }` */
export interface ForEachBlock extends BlockBase {
    kind: 'forEach';
    list: Value;
    item: string;
    body: Block[];
}

/** `for (let round = 1; round <= 3; round++) { ... }` */
export interface RepeatBlock extends BlockBase {
    kind: 'repeat';
    times: Value;
    counter: string;
    body: Block[];
}

/** `while (condition) { ... }` */
export interface WhileBlock extends BlockBase {
    kind: 'while';
    condition: Condition;
    body: Block[];
}

/** Leaves the innermost loop: `break` */
export interface BreakBlock extends BlockBase {
    kind: 'break';
}

export interface Branch {
    id: string;
    body: Block[];
}

/** Runs branches at the same time and waits for all of them: `await Promise.all([...])` */
export interface ParallelBlock extends BlockBase {
    kind: 'parallel';
    branches: Branch[];
}

/** `try { ... } catch (error) { ... }` */
export interface TryBlock extends BlockBase {
    kind: 'try';
    body: Block[];
    errorName: string;
    /** `catch (error: unknown)` */
    errorType?: string;
    handler: Block[];
}

/** Saves a value: `let total = 0` or `total = total + item.price` */
export interface SetBlock extends BlockBase {
    kind: 'set';
    name: string;
    value: Value;
    /** The type the code gives the name: `let total: number = 0` */
    type?: string;
}

/** Writes to the run log: `console.log(message)` */
export interface LogBlock extends BlockBase {
    kind: 'log';
    level: 'log' | 'info' | 'warn' | 'error';
    message: Value;
}

/** Finishes the script: `return value` */
export interface ReturnBlock extends BlockBase {
    kind: 'return';
    value?: Value;
}

/** Ends the run with an error: `throw new Error(message)` */
export interface FailBlock extends BlockBase {
    kind: 'fail';
    message: Value;
}

/** Starts a fresh run with a new journal: `continueAsNew(...args)` */
export interface ContinueBlock extends BlockBase {
    kind: 'continueAsNew';
    args: Value[];
}

/** Code the designer doesn't have a block for, kept as is. */
export interface CodeBlock extends BlockBase {
    kind: 'code';
    code: string;
}

export type Block =
    | CallBlock | WaitBlock | EventBlock | IfBlock | SwitchBlock | ForEachBlock | RepeatBlock | WhileBlock
    | BreakBlock | ParallelBlock | TryBlock | SetBlock | LogBlock | ReturnBlock | FailBlock | ContinueBlock | CodeBlock;

export type BlockKind = Block['kind'];

export interface Doc {
    mode: Mode;
    /** Defaults by mode for older designs: see `languageOf`. */
    language?: Language;
    name: string;
    /** Written as the comment at the top of the file. */
    description?: string;
    params: Param[];
    body: Block[];
    /** Top-level code that isn't `main` or a type: constants, helper functions. Kept as is. */
    prelude?: string;
    /** How the code exports `main`, if it does. */
    exported?: 'export' | 'export default';
    /** What the code says `main` returns: `Promise<string>`. */
    returns?: string;
    /** Sample event payloads (JSON text) for test runs, by event name. */
    samples?: Record<string, string>;
    /** How far steps were dragged from where they'd be arranged, by block id (`start` for the first card). Steps inside one move with it. */
    layout?: Record<string, Offset>;
}

export interface Offset { x: number; y: number }

// ---- Helpers ----

let counter = 0;
export const newId = (prefix = 'b') => `${prefix}${(++counter).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export const text = (...parts: TextPart[]): Value => ({ t: 'text', parts });
export const num = (v: number): Value => ({ t: 'number', v });
export const bool = (v: boolean): Value => ({ t: 'bool', v });
export const ref = (path: string): Value => ({ t: 'ref', path });
export const expr = (code: string): Value => ({ t: 'expr', code });

/** Every list of blocks a block holds, with a label for each. */
export function childLists(block: Block): { key: string; label: string; blocks: Block[] }[] {
    switch (block.kind) {
        case 'if': return [{ key: 'then', label: 'Yes', blocks: block.then }, { key: 'else', label: 'No', blocks: block.else }];
        case 'switch': return [...block.cases.map((c, i) => ({ key: `case:${c.id}`, label: `Path ${i + 1}`, blocks: c.body })), { key: 'otherwise', label: 'Otherwise', blocks: block.otherwise }];
        case 'forEach': case 'repeat': case 'while': return [{ key: 'body', label: 'Each time', blocks: block.body }];
        case 'parallel': return block.branches.map((b, i) => ({ key: `branch:${b.id}`, label: `Branch ${i + 1}`, blocks: b.body }));
        case 'try': return [{ key: 'body', label: 'Try', blocks: block.body }, { key: 'handler', label: 'If it fails', blocks: block.handler }];
        case 'event': return block.onTimeoutMode === 'branch' && block.timeout
            ? [{ key: 'received', label: 'When it arrives', blocks: block.received ??= [] }, { key: 'onTimeout', label: 'If it times out', blocks: block.onTimeout ??= [] }]
            : [];
        default: return [];
    }
}

/**
 * Changes what an event does when nobody responds. Without a path of its own for that, there is one way on, so
 * the steps for when it arrives move after the event. Returns how many timeout steps no longer run: they stay
 * with the event, for when it gets that path back.
 */
export function setTimeoutMode(doc: Doc, block: EventBlock, timeout: Value | undefined, mode: EventBlock['onTimeoutMode']): number {
    const had = childLists(block);
    const at = locate(doc.body, block.id);
    block.timeout = timeout;
    block.onTimeoutMode = mode;
    if (!had.length || childLists(block).length) return 0;
    if (at && block.received?.length) at.list.splice(at.index + 1, 0, ...block.received.splice(0));
    let left = 0;
    walk(block.onTimeout ?? [], () => left++);
    return left;
}

/** How many steps are inside a block, at any depth. */
export function countInside(block: Block): number {
    let n = 0;
    for (const list of childLists(block)) walk(list.blocks, () => n++);
    return n;
}

/** Calls `visit` for every block, depth first, in document order. */
export function walk(blocks: Block[], visit: (block: Block, parents: Block[]) => void, parents: Block[] = []) {
    for (const block of blocks) {
        visit(block, parents);
        for (const list of childLists(block)) walk(list.blocks, visit, [...parents, block]);
    }
}

export function findBlock(blocks: Block[], id: string): Block | undefined {
    let found: Block | undefined;
    walk(blocks, b => { if (b.id === id) found ??= b; });
    return found;
}

/** The list that holds a block, and its index there. */
export function locate(blocks: Block[], id: string): { list: Block[]; index: number; parent?: Block } | undefined {
    const index = blocks.findIndex(b => b.id === id);
    if (index >= 0) return { list: blocks, index };
    for (const block of blocks) {
        for (const list of childLists(block)) {
            const found = locate(list.blocks, id);
            if (found) return { ...found, parent: found.parent ?? block };
        }
    }
    return undefined;
}

/** Moves a step to an offset from its arranged place. No offset puts it back. */
export function placeAt(doc: Doc, id: string, offset?: Offset) {
    const layout = { ...doc.layout };
    if (offset && (offset.x || offset.y)) layout[id] = { x: Math.round(offset.x), y: Math.round(offset.y) };
    else delete layout[id];
    if (Object.keys(layout).length) doc.layout = layout; else delete doc.layout;
}

/** Puts a step that was just added or moved in the flow by the one before it (or after it), wherever that was dragged. */
export function placeByNeighbor(doc: Doc, list: Block[], index: number) {
    const neighbor = list[index - 1] ?? list[index + 1];
    placeAt(doc, list[index].id, neighbor && doc.layout?.[neighbor.id]);
}

/** Forgets where steps that are gone were. */
export function pruneLayout(doc: Doc) {
    if (!doc.layout) return;
    const ids = new Set(['start']);
    walk(doc.body, b => ids.add(b.id));
    for (const id of Object.keys(doc.layout)) if (!ids.has(id)) placeAt(doc, id);
}

/** Keeps steps where they were dragged when the design is read again from its code, which gives every step a new id. */
export function carryLayout(from: Doc, to: Doc) {
    if (!from.layout) return;
    const layout = from.layout;
    if (layout.start) placeAt(to, 'start', layout.start);
    const key = (b: Block) => b.kind === 'call' ? `call:${b.fn}` : b.kind;
    const match = (a: Block[], b: Block[]) => {
        // The longest run of steps both have, in order: what's left was added or removed.
        const best = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
        for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) best[i][j] = key(a[i]) === key(b[j]) ? best[i + 1][j + 1] + 1 : Math.max(best[i + 1][j], best[i][j + 1]);
        for (let i = 0, j = 0; i < a.length && j < b.length;) {
            if (key(a[i]) !== key(b[j])) { if (best[i + 1][j] >= best[i][j + 1]) i++; else j++; continue; }
            if (layout[a[i].id]) placeAt(to, b[j].id, layout[a[i].id]);
            const lists = childLists(b[j]);
            childLists(a[i]).forEach((l, k) => { if (lists[k]) match(l.blocks, lists[k].blocks); });
            i++; j++;
        }
    };
    match(from.body, to.body);
}

/** Whether two versions of a design differ only in where steps were dragged, so their code is the same. */
export const sameFlow = (a: Doc, b: Doc) => JSON.stringify({ ...a, layout: undefined }) === JSON.stringify({ ...b, layout: undefined });

/** A deep copy with fresh ids, for duplicate and paste. */
export function cloneBlock<T extends Block>(block: T): T {
    const copy = structuredClone(block);
    const refresh = (b: Block) => {
        b.id = newId();
        if (b.kind === 'switch') for (const c of b.cases) c.id = newId('c');
        if (b.kind === 'parallel') for (const br of b.branches) br.id = newId('p');
        // An event keeps its paths while they're hidden (no time limit), so refresh those too.
        if (b.kind === 'event') { b.received?.forEach(refresh); b.onTimeout?.forEach(refresh); return; }
        for (const list of childLists(b)) list.blocks.forEach(refresh);
    };
    refresh(copy);
    return copy;
}

/** True for blocks after which nothing in the same list runs. */
export const ends = (block: Block) => block.kind === 'return' || block.kind === 'fail' || block.kind === 'continueAsNew' || block.kind === 'break';

/** True when every path through the list ends the script (return, fail...). */
export function alwaysEnds(blocks: Block[]): boolean {
    for (const b of blocks) {
        if (b.kind === 'return' || b.kind === 'fail' || b.kind === 'continueAsNew') return true;
        if (b.kind === 'if' && alwaysEnds(b.then) && alwaysEnds(b.else)) return true;
        if (b.kind === 'switch' && alwaysEnds(b.otherwise) && b.cases.every(c => alwaysEnds(c.body))) return true;
    }
    return false;
}

export function emptyDoc(mode: Mode, language: Language = mode === 'script' ? 'typescript' : 'javascript'): Doc {
    return mode === 'workflow'
        ? { mode, language, name: 'My workflow', params: [{ name: 'input', shape: { type: 'object', fields: [{ name: 'email', shape: { type: 'string' } }] }, sample: { email: 'ada@example.com' } }], body: [] }
        : { mode, language, name: 'My script', params: [{ name: 'input', shape: { type: 'object', fields: [{ name: 'amount', shape: { type: 'number' } }] }, sample: { amount: 100 } }], body: [] };
}

export const durationText = (amount: number, unit: DurationUnit) => `${amount}${unit}`;

export const UNIT_LABELS: Record<DurationUnit, [string, string]> = {
    s: ['second', 'seconds'], m: ['minute', 'minutes'], h: ['hour', 'hours'], d: ['day', 'days'], w: ['week', 'weeks'],
};

/** Reads a duration value like `'3d'` or `'1h30m'` as amount and unit, when it's that simple. */
export function parseDuration(value: Value | undefined): { amount: number; unit: DurationUnit } | undefined {
    if (!value) return undefined;
    if (value.t === 'text' && value.parts.length === 1 && typeof value.parts[0] === 'string') {
        const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)$/.exec(value.parts[0].trim());
        if (m) return { amount: Number(m[1]), unit: m[2] as DurationUnit };
    }
    if (value.t === 'text' && value.parts.length === 0) return undefined;
    return undefined;
}

export function describeDuration(value: Value | undefined): string {
    const d = parseDuration(value);
    if (d) return `${d.amount} ${UNIT_LABELS[d.unit][d.amount === 1 ? 0 : 1]}`;
    if (value?.t === 'number') return `${value.v} ms`;
    if (value?.t === 'text' && value.parts.length === 1 && typeof value.parts[0] === 'string') return value.parts[0];
    return 'a while';
}

/** A plausible test value for an input of this shape. */
export function sampleFor(shape: Shape, name = ''): unknown {
    switch (shape.type) {
        case 'string': return /email/i.test(name) ? 'ada@example.com' : /id$/i.test(name) ? 'id_123' : '';
        case 'number': return 0;
        case 'boolean': return false;
        case 'array': return [];
        case 'object': return Object.fromEntries(shape.fields.map(f => [f.name, sampleFor(f.shape, f.name)]));
        default: return null;
    }
}

/** What an event carries in a test run: the sample saved with the design, or one that fits its shape and says yes. */
export function eventSample(samples: Record<string, string> | undefined, event: string, payload: Shape | undefined): unknown {
    const saved = samples?.[event];
    if (saved !== undefined) { try { const value = JSON.parse(saved); if (value !== null) return value; } catch { /* fall through */ } }
    const yes = (shape: Shape): unknown => shape.type === 'boolean' ? true
        : shape.type === 'object' ? Object.fromEntries(shape.fields.map(f => [f.name, yes(f.shape)]))
        : sampleFor(shape);
    return payload ? yes(payload) : null;
}
