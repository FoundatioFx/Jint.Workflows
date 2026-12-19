// The built-in blocks (logic, timing, values) next to the catalog's steps: how each is named,
// drawn and described, and the block a fresh one starts as.
import type { Catalog, CatalogFunction } from '../catalog';
import { describeDuration, newId, type Block, type BlockKind, type Condition, type Mode, type Rule, type TextPart, type Value } from '../model';

export interface PaletteItem {
    key: string;
    label: string;
    icon: string;
    color: string;
    category: string;
    description: string;
    modes?: Mode[];
    create: () => Block;
    fn?: CatalogFunction;
}

const C = {
    logic: '#eab308', loop: '#f97316', time: '#ec4899', value: '#64748b', finish: '#22c55e', fail: '#ef4444', code: '#475569', parallel: '#06b6d4',
};

export const KIND_COLORS: Partial<Record<BlockKind, string>> = {
    if: C.logic, switch: C.logic, forEach: C.loop, repeat: C.loop, while: C.loop, break: C.loop, parallel: C.parallel, try: C.fail,
    wait: C.time, event: C.time, set: C.value, log: C.value, return: C.finish, fail: C.fail, continueAsNew: C.finish, code: C.code,
};

const emptyRule = (): Rule => ({ left: { t: 'ref', path: '' }, op: 'eq', right: { t: 'text', parts: [] } });
const emptyCondition = (): Condition => ({ t: 'rules', join: 'and', rules: [emptyRule()] });

export const BUILT_IN: PaletteItem[] = [
    { key: 'if', label: 'If / else', icon: 'split', color: C.logic, category: 'Logic', description: 'Go one way or another depending on a rule.', create: () => ({ kind: 'if', id: newId(), condition: emptyCondition(), then: [], else: [] }) },
    { key: 'switch', label: 'Choose a path', icon: 'route', color: C.logic, category: 'Logic', description: 'Pick a path by value, like one path per category.', create: () => ({ kind: 'switch', id: newId(), subject: { t: 'ref', path: '' }, cases: [{ id: newId('c'), values: [{ t: 'text', parts: [] }], body: [] }], otherwise: [] }) },
    { key: 'forEach', label: 'For each item', icon: 'repeat', color: C.loop, category: 'Logic', description: 'Do the same steps for every item in a list.', create: () => ({ kind: 'forEach', id: newId(), list: { t: 'ref', path: '' }, item: 'item', body: [] }) },
    { key: 'repeat', label: 'Repeat', icon: 'repeat-1', color: C.loop, category: 'Logic', description: 'Do the same steps a number of times.', create: () => ({ kind: 'repeat', id: newId(), times: { t: 'number', v: 3 }, counter: 'round', body: [] }) },
    { key: 'while', label: 'Repeat while', icon: 'refresh-cw', color: C.loop, category: 'Logic', description: 'Keep repeating while a rule is true.', create: () => ({ kind: 'while', id: newId(), condition: emptyCondition(), body: [] }) },
    { key: 'break', label: 'Stop repeating', icon: 'log-out', color: C.loop, category: 'Logic', description: 'Leave the loop it is in and carry on after it.', create: () => ({ kind: 'break', id: newId() }) },
    { key: 'parallel', label: 'Run at the same time', icon: 'columns-3', color: C.parallel, category: 'Logic', description: 'Run branches side by side and wait for all of them.', create: () => ({ kind: 'parallel', id: newId(), branches: [{ id: newId('p'), body: [] }, { id: newId('p'), body: [] }] }) },
    { key: 'try', label: 'If something fails', icon: 'life-buoy', color: C.fail, category: 'Logic', description: 'Try some steps, and do something else if one fails.', create: () => ({ kind: 'try', id: newId(), body: [], errorName: 'error', handler: [] }) },
    { key: 'wait', label: 'Wait', icon: 'hourglass', color: C.time, category: 'Timing', modes: ['workflow'], description: 'Pause for minutes or days. Nothing runs while it waits.', create: () => ({ kind: 'wait', id: newId(), duration: { t: 'text', parts: ['1d'] } }) },
    { key: 'event', label: 'Wait for an event', icon: 'inbox', color: C.time, category: 'Timing', modes: ['workflow'], description: 'Pause until something happens, like a person approving.', create: () => ({ kind: 'event', id: newId(), event: 'approval', saveAs: 'approval', payload: { type: 'object', fields: [{ name: 'approved', shape: { type: 'boolean' } }] }, timeout: { t: 'text', parts: ['3d'] }, onTimeoutMode: 'branch', received: [], onTimeout: [] }) },
    { key: 'set', label: 'Set a value', icon: 'pin', color: C.value, category: 'Values', description: 'Save a value to use later, or change one.', create: () => ({ kind: 'set', id: newId(), name: 'value', value: { t: 'text', parts: [] } }) },
    { key: 'log', label: 'Write to the log', icon: 'notebook-pen', color: C.value, category: 'Values', description: 'Note something in the run log.', create: () => ({ kind: 'log', id: newId(), level: 'log', message: { t: 'text', parts: [] } }) },
    { key: 'return', label: 'Finish', icon: 'flag', color: C.finish, category: 'Finish', description: 'End here, optionally with a result.', create: () => ({ kind: 'return', id: newId(), value: undefined }) },
    { key: 'fail', label: 'Fail with an error', icon: 'octagon-x', color: C.fail, category: 'Finish', description: 'Stop with an error message.', create: () => ({ kind: 'fail', id: newId(), message: { t: 'text', parts: ['Something went wrong'] } }) },
    { key: 'continueAsNew', label: 'Start over fresh', icon: 'recycle', color: C.finish, category: 'Finish', modes: ['workflow'], description: 'Restart with new inputs and a clean history. For jobs that run forever.', create: () => ({ kind: 'continueAsNew', id: newId(), args: [] }) },
    { key: 'code', label: 'Custom code', icon: 'code', color: C.code, category: 'Advanced', description: 'Write a few lines of code yourself.', create: () => ({ kind: 'code', id: newId(), code: '// Your code here\n' }) },
];

export function paletteFor(catalog: Catalog, mode: Mode): PaletteItem[] {
    const colors = new Map(catalog.categories.map(c => [c.name, c.color]));
    const steps: PaletteItem[] = catalog.functions.filter(f => !f.modes || f.modes.includes(mode)).map(fn => ({
        key: `fn:${fn.name}`, label: fn.label, icon: fn.icon, color: colors.get(fn.category) ?? '#3b82f6', category: fn.category, description: fn.description, fn,
        create: () => ({ kind: 'call', id: newId(), fn: fn.name, args: {}, saveAs: fn.returns && fn.returns.type !== 'null' ? fn.resultName ?? 'result' : undefined }),
    }));
    return [...steps, ...BUILT_IN.filter(b => !b.modes || b.modes.includes(mode))];
}

export function categoriesFor(catalog: Catalog, mode: Mode): string[] {
    const order = [...catalog.categories.map(c => c.name), 'Logic', 'Timing', 'Values', 'Finish', 'Advanced'];
    return order.filter(c => mode === 'workflow' || c !== 'Timing');
}

export function itemFor(block: Block, catalog: Catalog): { label: string; icon: string; color: string } {
    if (block.kind === 'call') {
        const fn = catalog.functions.find(f => f.name === block.fn);
        const color = catalog.categories.find(c => c.name === fn?.category)?.color ?? '#3b82f6';
        return { label: fn?.label ?? block.fn, icon: fn?.icon ?? 'code', color };
    }
    const item = BUILT_IN.find(b => b.key === block.kind)!;
    return { label: item.label, icon: item.icon, color: item.color };
}

// ---- Plain-English summaries ----

/** A run of text and value chips, for card summaries. */
export type Phrase = (string | { chip: string; kind: 'ref' | 'code' | 'text' })[];

export function phraseOf(value: Value | undefined, quoteText = true): Phrase {
    if (!value) return ['nothing'];
    switch (value.t) {
        case 'text': {
            if (!value.parts.length) return ['(empty)'];
            const out: Phrase = [];
            if (quoteText) out.push('“');
            for (const p of value.parts) out.push(typeof p === 'string' ? p : { chip: p.expr, kind: isPathExpr(p.expr) ? 'ref' : 'code' });
            if (quoteText) out.push('”');
            return out;
        }
        case 'number': return [String(value.v)];
        case 'bool': return [value.v ? 'yes' : 'no'];
        case 'null': return ['nothing'];
        case 'ref': return value.path ? [{ chip: value.path, kind: 'ref' }] : ['(pick a value)'];
        case 'list': return value.items.length ? value.items.flatMap((v, i) => [...(i ? [', '] : []), ...phraseOf(v, false)]) : ['an empty list'];
        case 'object': return value.entries.length ? ['{ ', value.entries.map(e => e.key).join(', '), ' }'] : ['{ }'];
        case 'expr': return [{ chip: value.code, kind: 'code' }];
    }
}

const isPathExpr = (code: string) => /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*|\[\d+\])*$/.test(code.trim());

export const OPERATORS: { op: Rule['op']; label: string; needsRight: boolean; for?: string[] }[] = [
    { op: 'eq', label: 'is', needsRight: true },
    { op: 'neq', label: 'is not', needsRight: true },
    { op: 'gt', label: 'is more than', needsRight: true, for: ['number', 'any'] },
    { op: 'gte', label: 'is at least', needsRight: true, for: ['number', 'any'] },
    { op: 'lt', label: 'is less than', needsRight: true, for: ['number', 'any'] },
    { op: 'lte', label: 'is at most', needsRight: true, for: ['number', 'any'] },
    { op: 'contains', label: 'contains', needsRight: true, for: ['string', 'array', 'any'] },
    { op: 'notContains', label: 'doesn’t contain', needsRight: true, for: ['string', 'array', 'any'] },
    { op: 'startsWith', label: 'starts with', needsRight: true, for: ['string', 'any'] },
    { op: 'endsWith', label: 'ends with', needsRight: true, for: ['string', 'any'] },
    { op: 'truthy', label: 'is yes / has a value', needsRight: false },
    { op: 'falsy', label: 'is no / is empty', needsRight: false },
];

export function conditionPhrase(c: Condition): Phrase {
    if (c.t === 'expr') return [{ chip: c.code || 'true', kind: 'code' }];
    const out: Phrase = [];
    c.rules.forEach((r, i) => {
        if (i) out.push(c.join === 'and' ? ' and ' : ' or ');
        out.push(...phraseOf(r.left, true));
        out.push(` ${OPERATORS.find(o => o.op === r.op)?.label ?? r.op}`);
        if (r.op !== 'truthy' && r.op !== 'falsy') { out.push(' '); out.push(...phraseOf(r.right)); }
    });
    return out.length ? out : ['(add a rule)'];
}

function fill(template: string, block: Extract<Block, { kind: 'call' }>): Phrase {
    const out: Phrase = [];
    let last = 0;
    for (const m of template.matchAll(/\{(\w+)\}/g)) {
        out.push(template.slice(last, m.index));
        const v = block.args[m[1]];
        out.push(...(v ? phraseOf(v) : ['…']));
        last = m.index! + m[0].length;
    }
    out.push(template.slice(last));
    return out;
}

/** The card's title line and the sentence under it. */
export function summarize(block: Block, catalog: Catalog): { title: string; summary: Phrase } {
    switch (block.kind) {
        case 'call': {
            const fn = catalog.functions.find(f => f.name === block.fn);
            if (!fn) return { title: block.fn, summary: ['A step this host doesn\'t have'] };
            const summary = fn.summary ? fill(fn.summary, block) : fn.params.slice(0, 2).flatMap((p, i) => [...(i ? [' · '] : []), ...phraseOf(block.args[p.name])]);
            return { title: fn.label, summary };
        }
        case 'wait': return { title: `Wait ${describeDuration(block.duration)}`, summary: ['Nothing runs while it waits'] };
        case 'event': {
            const parts: Phrase = [];
            if (block.timeout) {
                parts.push(`Up to ${describeDuration(block.timeout)}`);
                if (block.onTimeoutMode === 'value') parts.push(', then continue with ', ...phraseOf(block.timeoutValue, false));
                if (block.onTimeoutMode === 'fail') parts.push(', then fail');
            } else parts.push('As long as it takes');
            return { title: `Wait for “${block.event || '…'}”`, summary: parts };
        }
        case 'if': return { title: 'If', summary: conditionPhrase(block.condition) };
        case 'switch': return { title: 'Choose a path', summary: ['by ', ...phraseOf(block.subject)] };
        case 'forEach': return { title: `For each ${block.item}`, summary: ['in ', ...phraseOf(block.list)] };
        case 'repeat': return { title: `Repeat ${block.times.t === 'number' ? `${block.times.v} time${block.times.v === 1 ? '' : 's'}` : ''}`.trim(), summary: block.times.t === 'number' ? [`counting rounds as `, { chip: block.counter, kind: 'ref' }] : ['times: ', ...phraseOf(block.times)] };
        case 'while': return { title: 'Repeat while', summary: conditionPhrase(block.condition) };
        case 'break': return { title: 'Stop repeating', summary: ['Carry on after the loop'] };
        case 'parallel': return { title: 'Run at the same time', summary: [`${block.branches.length} branches, then wait for all`] };
        case 'try': return { title: 'If something fails', summary: ['Try the steps; handle errors on the right'] };
        case 'set': return { title: `Set ${block.name || '…'}`, summary: ['to ', ...phraseOf(block.value)] };
        case 'log': return { title: 'Write to the log', summary: phraseOf(block.message) };
        case 'return': return { title: 'Finish', summary: block.value ? ['with ', ...phraseOf(block.value)] : ['The end'] };
        case 'fail': return { title: 'Fail', summary: phraseOf(block.message) };
        case 'continueAsNew': return { title: 'Start over fresh', summary: block.args.length ? ['with ', ...block.args.flatMap((a, i) => [...(i ? [', '] : []), ...phraseOf(a, false)])] : ['with no inputs'] };
        case 'code': return { title: 'Custom code', summary: [{ chip: block.code.split('\n').find(l => l.trim() && !l.trim().startsWith('//'))?.trim() ?? block.code.trim().split('\n')[0] ?? '', kind: 'code' }] };
    }
}

export function textOf(phrase: Phrase): string {
    return phrase.map(p => typeof p === 'string' ? p : p.chip).join('');
}

export const partsToText = (parts: TextPart[]) => parts.map(p => typeof p === 'string' ? p : `{${p.expr}}`).join('');
