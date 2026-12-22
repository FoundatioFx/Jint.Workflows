// Checks a document the way a reviewer would, in plain words, so the cards can show what to fix
// before anyone runs it.
import { parse } from '@babel/parser';
import { isIdentifier, RESERVED, type Catalog } from './catalog';
import { childLists, languageOf, parseDuration, type Block, type Condition, type Doc, type Value } from './model';
import { codeNames } from './names';
import { lookupPath, savedInside, scopeAt, type Variable } from './scope';

export interface Problem {
    blockId?: string;
    /** `error` stops a run; `warning` is worth a look. */
    severity: 'error' | 'warning';
    message: string;
    /** The setting it's about, for focusing the field. */
    field?: string;
}

const GLOBALS = new Set(['Math', 'JSON', 'Date', 'Number', 'String', 'Boolean', 'Array', 'Object', 'Function', 'Promise', 'console', 'undefined', 'NaN', 'Infinity', 'globalThis', 'parseInt', 'parseFloat', 'isNaN', 'isFinite',
    'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI', 'Intl', 'Temporal', 'RegExp', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Symbol', 'BigInt', 'Reflect', 'Proxy',
    'Error', 'TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'AggregateError', 'ArrayBuffer', 'DataView', 'Uint8Array', 'Int8Array', 'Uint16Array', 'Int16Array', 'Uint32Array', 'Int32Array', 'Float32Array', 'Float64Array', 'fetch']);
/** Only workflows have these. */
const WORKFLOW_GLOBALS = new Set(['sleep', 'waitForEvent', 'continueAsNew']);

export function validate(doc: Doc, catalog: Catalog): Problem[] {
    const problems: Problem[] = [];
    const fns = new Map(catalog.functions.map(f => [f.name, f]));
    const workflowOnly = (b: Block, what: string) => {
        if (doc.mode === 'script') problems.push({ blockId: b.id, severity: 'error', message: `${what} only works in workflows. Scripts run start to finish in one go.` });
    };
    const fnNames = new Set(catalog.functions.map(f => f.name.split('.')[0]));

    const name = (b: Block, value: string | undefined, field: string, label: string) => {
        if (!value) return;
        if (!isIdentifier(value)) problems.push({ blockId: b.id, severity: 'error', field, message: `“${value}” can't be a name. Use letters and numbers, starting with a letter, like ${label}.` });
        else if (RESERVED.has(value) || fnNames.has(value)) problems.push({ blockId: b.id, severity: 'error', field, message: `“${value}” is a reserved word here. Pick another name.` });
    };

    const checkValue = (b: Block, v: Value | undefined, scope: Variable[], field: string) => {
        if (!v) return;
        const known = new Set(scope.map(x => x.name));
        const check = (code: string) => {
            for (const n of codeNames(code)) {
                if (known.has(n) || GLOBALS.has(n) || fnNames.has(n) || (doc.mode === 'workflow' && WORKFLOW_GLOBALS.has(n))) continue;
                problems.push({ blockId: b.id, severity: 'error', field, message: `“${n}” isn't available here. Pick a value from the data picker.` });
            }
        };
        switch (v.t) {
            case 'ref':
                check(v.path);
                if (known.has(v.path.split(/[.[]/)[0]) && lookupPath(scope, v.path) === undefined)
                    problems.push({ blockId: b.id, severity: 'warning', field, message: `“${v.path}” may not exist.` });
                break;
            case 'text': for (const p of v.parts) if (typeof p !== 'string') check(p.expr); break;
            case 'expr':
                check(v.code);
                try { parse(`(${v.code})`, { plugins: languageOf(doc) === 'typescript' ? ['typescript'] : [], allowAwaitOutsideFunction: true }); }
                catch (e) { problems.push({ blockId: b.id, severity: 'error', field, message: `The formula has a mistake: ${(e as Error).message.replace(/\s*\(\d+:\d+\)$/, '')}` }); }
                break;
            case 'list': v.items.forEach(i => checkValue(b, i, scope, field)); break;
            case 'object': v.entries.forEach(e => checkValue(b, e.value, scope, field)); break;
        }
    };

    const empty = (v: Value | undefined) => !v || (v.t === 'text' && v.parts.every(p => typeof p === 'string' && !p.trim())) || (v.t === 'expr' && !v.code.trim()) || (v.t === 'ref' && !v.path);

    const checkCondition = (b: Block, c: Condition, scope: Variable[]) => {
        if (c.t === 'expr') { checkValue(b, { t: 'expr', code: c.code }, scope, 'condition'); return; }
        if (!c.rules.length) problems.push({ blockId: b.id, severity: 'error', field: 'condition', message: 'Add a rule to decide which way to go.' });
        for (const r of c.rules) {
            if (empty(r.left)) problems.push({ blockId: b.id, severity: 'error', field: 'condition', message: 'Pick what to check.' });
            checkValue(b, r.left, scope, 'condition');
            if (r.op !== 'truthy' && r.op !== 'falsy') {
                if (!r.right) problems.push({ blockId: b.id, severity: 'error', field: 'condition', message: 'Pick what to compare it with.' });
                checkValue(b, r.right, scope, 'condition');
            }
        }
    };

    const visit = (blocks: Block[], ctx: { loop: boolean; switchInLoop: boolean; parallel: boolean }) => {
        let ended = false;
        blocks.forEach((b, index) => {
            const scope = scopeAt(doc, blocks, index);
            if (ended) problems.push({ blockId: b.id, severity: 'warning', message: 'This never runs: the step before it ends this path.' });
            switch (b.kind) {
                case 'call': {
                    const fn = fns.get(b.fn);
                    if (!fn) { problems.push({ blockId: b.id, severity: 'error', message: `There's no step called ${b.fn}.` }); break; }
                    if (fn.modes && !fn.modes.includes(doc.mode)) problems.push({ blockId: b.id, severity: 'error', message: `${fn.label} isn't available in ${doc.mode}s.` });
                    for (const p of fn.params) {
                        const v = b.args[p.name];
                        if (p.required && empty(v)) problems.push({ blockId: b.id, severity: 'error', field: p.name, message: `Fill in ${p.label}.` });
                        checkValue(b, v, scope, p.name);
                    }
                    name(b, b.saveAs, 'saveAs', fn.resultName ?? 'result');
                    break;
                }
                case 'wait':
                    workflowOnly(b, 'Waiting');
                    if (!parseDuration(b.duration) && b.duration.t !== 'number' && b.duration.t !== 'ref' && b.duration.t !== 'expr')
                        problems.push({ blockId: b.id, severity: 'error', field: 'duration', message: 'Say how long to wait, like 3 days.' });
                    checkValue(b, b.duration, scope, 'duration');
                    break;
                case 'event':
                    workflowOnly(b, 'Waiting for an event');
                    if (b.timeout && (b.onTimeoutMode ?? 'branch') === 'branch') {
                        // Its try/catch would catch a TimeoutError from a wait inside "When it arrives" too.
                        const inner: Block[] = [];
                        const look = (list: Block[]) => { for (const x of list) { if (x.kind === 'event' && x.timeout && x.onTimeoutMode === 'fail') inner.push(x); if (!(x.kind === 'event' && x.timeout && (x.onTimeoutMode ?? 'branch') !== 'fail')) for (const l of childLists(x)) look(l.blocks); } };
                        look(b.received ?? []);
                        for (const x of inner) problems.push({ blockId: x.id, severity: 'error', field: 'timeout', message: 'Inside another wait\'s “When it arrives”, a wait with a time limit needs its own way to handle the timeout: take a different path or carry on with a default value.' });
                    }
                    if (!b.event.trim()) problems.push({ blockId: b.id, severity: 'error', field: 'event', message: 'Name the event to wait for.' });
                    checkValue(b, b.timeout, scope, 'timeout');
                    if (b.timeout && b.onTimeoutMode === 'value') checkValue(b, b.timeoutValue, scope, 'timeoutValue');
                    name(b, b.saveAs, 'saveAs', 'reply');
                    break;
                case 'if': case 'while':
                    checkCondition(b, b.condition, b.kind === 'while' ? [...savedInside(b), ...scope] : scope);
                    break;
                case 'switch':
                    if (empty(b.subject)) problems.push({ blockId: b.id, severity: 'error', field: 'subject', message: 'Pick the value to choose by.' });
                    checkValue(b, b.subject, scope, 'subject');
                    if (!b.cases.length) problems.push({ blockId: b.id, severity: 'warning', message: 'Add a path.' });
                    b.cases.forEach(c => { if (!c.values.length || c.values.every(empty)) problems.push({ blockId: b.id, severity: 'error', field: 'cases', message: 'Every path needs a value to match.' }); c.values.forEach(v => checkValue(b, v, scope, 'cases')); });
                    break;
                case 'forEach':
                    if (empty(b.list)) problems.push({ blockId: b.id, severity: 'error', field: 'list', message: 'Pick the list to go through.' });
                    checkValue(b, b.list, scope, 'list');
                    name(b, b.item, 'item', 'item');
                    break;
                case 'repeat':
                    if (empty(b.times)) problems.push({ blockId: b.id, severity: 'error', field: 'times', message: 'Say how many times to repeat.' });
                    checkValue(b, b.times, scope, 'times');
                    name(b, b.counter, 'counter', 'round');
                    break;
                case 'break':
                    if (!ctx.loop) problems.push({ blockId: b.id, severity: 'error', message: 'Stop repeating only works inside a loop.' });
                    else if (ctx.switchInLoop) problems.push({ blockId: b.id, severity: 'error', message: 'Stop repeating can\'t be inside Choose a path. Use an If instead.' });
                    break;
                case 'parallel':
                    if (b.branches.length < 2) problems.push({ blockId: b.id, severity: 'warning', message: 'Add another branch to run at the same time.' });
                    break;
                case 'try':
                    name(b, b.errorName, 'errorName', 'error');
                    break;
                case 'set':
                    if (!b.name) problems.push({ blockId: b.id, severity: 'error', field: 'name', message: 'Name the value.' });
                    name(b, b.name, 'name', 'total');
                    checkValue(b, b.value, scope, 'value');
                    break;
                case 'log': checkValue(b, b.message, scope, 'message'); break;
                case 'return':
                    if (ctx.parallel) problems.push({ blockId: b.id, severity: 'error', message: 'Finish can\'t be inside Run at the same time. It would only end that branch.' });
                    checkValue(b, b.value, scope, 'value');
                    break;
                case 'fail': checkValue(b, b.message, scope, 'message'); break;
                case 'continueAsNew':
                    workflowOnly(b, 'Starting over');
                    b.args.forEach(a => checkValue(b, a, scope, 'args'));
                    if (b.args.length !== doc.params.length) problems.push({ blockId: b.id, severity: 'warning', message: `The workflow takes ${doc.params.length} input${doc.params.length === 1 ? '' : 's'}; this passes ${b.args.length}.` });
                    break;
                case 'code':
                    try { parse(ctx.loop ? `async function f() { for (;;) {\n${b.code}\n} }` : `async function f() {\n${b.code}\n}`, { plugins: languageOf(doc) === 'typescript' ? ['typescript'] : [], sourceType: 'module' }); }
                    catch (e) { problems.push({ blockId: b.id, severity: 'error', message: `This code has a mistake: ${(e as Error).message.replace(/\s*\(\d+:\d+\)$/, '')}` }); }
                    break;
            }
            for (const list of childLists(b)) {
                const loop = b.kind === 'forEach' || b.kind === 'repeat' || b.kind === 'while';
                visit(list.blocks, {
                    loop: b.kind === 'parallel' ? false : ctx.loop || loop,
                    switchInLoop: loop ? false : b.kind === 'switch' ? ctx.loop || ctx.switchInLoop : b.kind === 'parallel' ? false : ctx.switchInLoop,
                    parallel: ctx.parallel || b.kind === 'parallel',
                });
            }
            if (b.kind === 'return' || b.kind === 'fail' || b.kind === 'continueAsNew' || b.kind === 'break') ended = true;
        });
    };
    visit(doc.body, { loop: false, switchInLoop: false, parallel: false });

    for (const p of doc.params) {
        if (!isIdentifier(p.name) || RESERVED.has(p.name)) problems.push({ severity: 'error', message: `The input “${p.name}” needs a different name.`, field: 'params' });
    }
    if (doc.params.length !== new Set(doc.params.map(p => p.name)).size) problems.push({ severity: 'error', message: 'Two inputs have the same name.', field: 'params' });
    return problems;
}
