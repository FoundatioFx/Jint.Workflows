// The settings panel for the selected block: a plain form, with help text, the data picker on
// every value, and what's wrong with the block at the top.
import { isIdentifier, type Catalog } from '../catalog';
import type { Block, Doc, Param, Shape, Value } from '../model';
import { describeShape, pathsOf, type Variable } from '../scope';
import type { Problem } from '../validate';
import { BUILT_IN, itemFor } from './blocks';
import { h } from './dom';
import { icon as iconEl } from './icons';
import { conditionInput, durationInput, fieldsEditor, formulaInput, openPicker, sampleEditor, shapeSelect, textInput, valueInput, valueToCode, type FieldEnv } from './fields';

export interface InspectorContext {
    doc: Doc;
    catalog: Catalog;
    env: FieldEnv;
    problems: Problem[];
    /** Records an edit. `structural` redraws the panel (fields appear or disappear). */
    changed(structural?: boolean): void;
    remove(): void;
    duplicate(): void;
    readOnly: boolean;
}

const section = (title: string, ...children: (Node | string | null | false | undefined)[]) =>
    h('section', { class: 'inspector-section' }, h('h3', null, title), ...children);

const field = (label: string, control: Node, help?: string, problem?: Problem[] & { field?: string }) =>
    h('div', { class: `field ${problem?.length ? 'invalid' : ''}`, dataset: problem?.field ? { field: problem.field } : undefined },
        h('label', { class: 'field-label' }, label),
        control,
        problem?.map(p => h('div', { class: 'field-error' }, p.message)),
        help ? h('div', { class: 'field-help' }, help) : null);

function nameInput(value: string | undefined, label: string, placeholder: string, onChange: (v: string | undefined) => void, optional = true) {
    const input = h('input', { value: value ?? '', placeholder, 'aria-label': label, spellcheck: false, class: 'name-input' });
    input.addEventListener('input', () => {
        const v = input.value.trim();
        input.classList.toggle('bad', !!v && !isIdentifier(v));
        onChange(v || (optional ? undefined : ''));
    });
    return input;
}

export function inspectBlock(block: Block, ctx: InspectorContext): HTMLElement {
    const { label, icon, color } = itemFor(block, ctx.catalog);
    const fn = block.kind === 'call' ? ctx.catalog.functions.find(f => f.name === block.fn) : undefined;
    const description = fn?.description ?? BUILT_IN.find(b => b.key === block.kind)?.description;
    const byField = (name: string) => Object.assign(ctx.problems.filter(p => p.field === name), { field: name });
    const shown = block.kind === 'call' ? ['saveAs', ...(fn?.params.map(p => p.name) ?? [])] : fieldNames(block);
    const general = ctx.problems.filter(p => !p.field || !shown.includes(p.field));
    const c = ctx.changed;

    const body = h('div', { class: 'inspector-body' });
    switch (block.kind) {
        case 'call': {
            if (!fn) { body.append(h('p', { class: 'muted' }, `This host has no step called ${block.fn}. Its settings are kept as they are.`)); break; }
            for (const p of fn.params) {
                body.append(field(p.label + (p.required ? '' : ' (optional)'), valueInput({
                    value: block.args[p.name], kind: p.kind, label: p.label, env: ctx.env, placeholder: p.placeholder, options: p.options,
                    onChange: v => { block.args[p.name] = v; c(); },
                }), p.help, byField(p.name)));
            }
            if (fn.returns && fn.returns.type !== 'null') {
                body.append(section('Result',
                    field('Save the result as', nameInput(block.saveAs, 'Save the result as', fn.resultName ?? 'result', v => { block.saveAs = v; c(); }), 'Later steps can use it by this name. Leave it empty if you don\'t need it.', byField('saveAs')),
                    resultShape(fn.returns)));
            }
            break;
        }
        case 'wait':
            body.append(field('Wait for', durationInput(block.duration, ctx.env, 'Wait for', v => { block.duration = v; c(); }), 'The run is saved and nothing runs until it\'s time. Your host resumes it then.', byField('duration')));
            break;
        case 'event': {
            body.append(field('Event name', (() => {
                const input = h('input', { value: block.event, 'aria-label': 'Event name', spellcheck: false, placeholder: 'approval' });
                input.addEventListener('input', () => { block.event = input.value.trim(); c(); });
                return input;
            })(), 'Your app raises it by this name, e.g. when someone clicks Approve.', byField('event')));
            body.append(section('What the event carries',
                field('Its data', shapeSelect(block.payload ?? { type: 'any' }, 'Event data type', s => { block.payload = s; c(true); }), block.payload?.type === 'object' ? undefined : 'A group of fields works well for forms, like approved and a note.'),
                block.payload?.type === 'object' ? fieldsEditor(block.payload.fields, () => c()) : null,
                field('Save it as', nameInput(block.saveAs, 'Save it as', 'reply', v => { block.saveAs = v; c(); }), undefined, byField('saveAs'))));
            const limited = !!block.timeout;
            const toggle = h('input', { type: 'checkbox', checked: limited, 'aria-label': 'Stop waiting after a while' });
            toggle.addEventListener('change', () => {
                block.timeout = toggle.checked ? { t: 'text', parts: ['3d'] } : undefined;
                block.onTimeoutMode ??= 'branch';
                c(true);
            });
            const timeout = section('If nobody responds',
                h('label', { class: 'check' }, toggle, h('span', null, 'Stop waiting after a while')));
            if (limited) {
                timeout.append(field('Give up after', durationInput(block.timeout, ctx.env, 'Give up after', v => { block.timeout = v; c(); }), undefined, byField('timeout')));
                const mode = h('select', { 'aria-label': 'Then' },
                    h('option', { value: 'branch', selected: (block.onTimeoutMode ?? 'branch') === 'branch' }, 'Take a different path'),
                    h('option', { value: 'value', selected: block.onTimeoutMode === 'value' }, 'Carry on with a default value'),
                    h('option', { value: 'fail', selected: block.onTimeoutMode === 'fail' }, 'Stop the run with an error'));
                mode.addEventListener('change', () => { block.onTimeoutMode = mode.value as 'branch'; block.received ??= []; block.onTimeout ??= []; c(true); });
                timeout.append(field('Then', mode));
                if (block.onTimeoutMode === 'value') timeout.append(field('Default value', valueInput({ value: block.timeoutValue, kind: 'any', label: 'Default value', env: ctx.env, onChange: v => { block.timeoutValue = v; c(); } })));
            }
            body.append(timeout);
            body.append(section('Testing', field('Sample event data', sampleEditor(block.payload ?? { type: 'any' }, sampleOf(ctx.doc, block.event, block.payload), 'Sample event data', v => {
                ctx.doc.samples = { ...ctx.doc.samples, [block.event]: JSON.stringify(v) };
                c();
            }), 'Pre-filled when you send this event during a test run.')));
            break;
        }
        case 'if': case 'while':
            body.append(field(block.kind === 'if' ? 'Go down the Yes path when' : 'Keep repeating while', conditionInput(block.condition, ctx.env, cond => { block.condition = cond; c(); }), undefined, byField('condition')));
            break;
        case 'switch': {
            body.append(field('Choose by', valueInput({ value: block.subject, kind: 'any', label: 'Choose by', env: ctx.env, onChange: v => { block.subject = v ?? { t: 'ref', path: '' }; c(); } }), 'Each path below runs when this matches its value.', byField('subject')));
            const cases = h('div', { class: 'cases' });
            block.cases.forEach((cs, i) => {
                cases.append(h('div', { class: 'case-row' },
                    h('span', { class: 'case-index' }, `Path ${i + 1}`),
                    textInput({ parts: [cs.values.map(v => v.t === 'text' ? v.parts.join('') : valueToCode(v)).join(', ')].filter(Boolean), env: ctx.env, label: `Values for path ${i + 1}`, placeholder: 'billing, refunds', onChange: parts => {
                        const text = parts.map(p => typeof p === 'string' ? p : p.expr).join('');
                        cs.values = text.split(',').map(s => s.trim()).filter(Boolean).map(s => /^-?\d+(\.\d+)?$/.test(s) ? { t: 'number', v: Number(s) } as Value : { t: 'text', parts: [s] } as Value);
                        c();
                    } }),
                    h('button', { class: 'icon-button', type: 'button', title: 'Remove path', 'aria-label': `Remove path ${i + 1}`, onclick: () => { if (!cs.body.length || confirm('Remove this path and its steps?')) { block.cases.splice(i, 1); c(true); } } }, '✕')));
            });
            body.append(section('Paths', cases, h('div', { class: 'field-help' }, 'Separate several values with commas. Anything else goes down Otherwise.'),
                h('button', { class: 'link add-row', type: 'button', onclick: () => { block.cases.push({ id: `c${Date.now().toString(36)}`, values: [{ t: 'text', parts: [] }], body: [] }); c(true); } }, '+ Add a path')));
            break;
        }
        case 'forEach':
            body.append(field('Go through', valueInput({ value: block.list, kind: 'list', label: 'Go through', env: ctx.env, onChange: v => { block.list = v ?? { t: 'list', items: [] }; c(); } }), 'Pick a list from earlier, or type the items.', byField('list')));
            body.append(field('Call each item', nameInput(block.item, 'Call each item', 'item', v => { block.item = v ?? ''; c(); }, false), 'The steps inside use this name for the current item.', byField('item')));
            break;
        case 'repeat':
            body.append(field('How many times', valueInput({ value: block.times, kind: 'number', label: 'How many times', env: ctx.env, onChange: v => { block.times = v ?? { t: 'number', v: 1 }; c(); } }), undefined, byField('times')));
            body.append(field('Round number name', nameInput(block.counter, 'Round number name', 'round', v => { block.counter = v ?? ''; c(); }, false), 'Counts 1, 2, 3… Use Stop repeating to leave early.', byField('counter')));
            break;
        case 'break':
            body.append(h('p', { class: 'muted' }, 'Leaves the loop it\'s in and carries on with the step after the loop. Put it inside an If to stop when something is true.'));
            break;
        case 'parallel':
            body.append(h('p', { class: 'muted' }, `Runs ${block.branches.length} branches at the same time and continues when all of them are done. Good for independent lookups.`));
            body.append(h('div', { class: 'branch-list' }, ...block.branches.map((br, i) => h('div', { class: 'case-row' }, h('span', null, `Branch ${i + 1}`), h('span', { class: 'muted' }, `${br.body.length} step${br.body.length === 1 ? '' : 's'}`),
                block.branches.length > 1 ? h('button', { class: 'icon-button', type: 'button', title: 'Remove branch', 'aria-label': `Remove branch ${i + 1}`, onclick: () => { if (!br.body.length || confirm('Remove this branch and its steps?')) { block.branches.splice(i, 1); c(true); } } }, '✕') : null))),
                h('button', { class: 'link add-row', type: 'button', onclick: () => { block.branches.push({ id: `p${Date.now().toString(36)}`, body: [] }); c(true); } }, '+ Add a branch'));
            break;
        case 'try':
            body.append(h('p', { class: 'muted' }, 'Runs the steps on the left. If one of them fails, the steps on the right run instead of the run failing.'));
            body.append(field('Call the error', nameInput(block.errorName, 'Call the error', 'error', v => { block.errorName = v ?? 'error'; c(); }, false), 'The steps on the right can use its message.', byField('errorName')));
            break;
        case 'set': {
            const existing = [...new Set(ctx.env.scope.map(v => v.name))];
            const list = h('datalist', { id: `names-${block.id}` }, ...existing.map(n => h('option', { value: n })));
            const name = nameInput(block.name, 'Name', 'total', v => { block.name = v ?? ''; c(); }, false);
            name.setAttribute('list', list.id);
            body.append(field('Name', h('div', null, name, list), existing.length ? 'A new name, or one from before to change it.' : undefined, byField('name')));
            body.append(field('Value', typedValue(block.value, ctx.env, v => { block.value = v; c(); }), undefined, byField('value')));
            break;
        }
        case 'log': {
            const level = h('select', { 'aria-label': 'Kind' }, ...(['log', 'info', 'warn', 'error'] as const).map(l => h('option', { value: l, selected: block.level === l }, { log: 'Note', info: 'Info', warn: 'Warning', error: 'Error' }[l])));
            level.addEventListener('change', () => { block.level = level.value as 'log'; c(); });
            body.append(field('Message', valueInput({ value: block.message, kind: 'longText', label: 'Message', env: ctx.env, onChange: v => { block.message = v ?? { t: 'text', parts: [] }; c(); } }), undefined, byField('message')));
            body.append(field('Kind', level));
            break;
        }
        case 'return':
            body.append(field('Finish with', resultInput(block.value, ctx.env, v => { block.value = v; c(); }, () => c(true)), 'What the run hands back to your app.', byField('value')));
            break;
        case 'fail':
            body.append(field('Error message', valueInput({ value: block.message, kind: 'text', label: 'Error message', env: ctx.env, onChange: v => { block.message = v ?? { t: 'text', parts: [] }; c(); } }), 'The run stops here, and your app sees this message.', byField('message')));
            break;
        case 'continueAsNew':
            body.append(h('p', { class: 'muted' }, 'Ends this run and starts a fresh one with an empty history, for jobs that loop forever. Give the new run its inputs:'));
            ctx.doc.params.forEach((p, i) => body.append(field(p.name, valueInput({ value: block.args[i], kind: shapeKind(p.shape), label: p.name, env: ctx.env, onChange: v => { block.args[i] = v ?? { t: 'null' }; c(); } }))));
            break;
        case 'code': {
            const area = h('textarea', { class: 'code-input', spellcheck: false, rows: Math.max(4, Math.min(16, block.code.split('\n').length + 1)), 'aria-label': 'Code' });
            area.value = block.code;
            area.addEventListener('input', () => { block.code = area.value; c(); });
            area.addEventListener('keydown', e => {
                if (e.key === 'Tab') { e.preventDefault(); const s = area.selectionStart; area.value = area.value.slice(0, s) + '    ' + area.value.slice(area.selectionEnd); area.selectionStart = area.selectionEnd = s + 4; block.code = area.value; c(); }
            });
            body.append(field('JavaScript', area, 'Runs as written. Values from earlier steps are available by name.'));
            body.append(h('button', { class: 'link', type: 'button', onclick: (e: Event) => openPicker(e.currentTarget as HTMLElement, ctx.env, path => { const s = area.selectionStart; area.value = area.value.slice(0, s) + path + area.value.slice(area.selectionEnd); block.code = area.value; c(); area.focus(); }) }, '⚡ Insert data'));
            break;
        }
    }

    const note = h('textarea', { class: 'note-input', rows: 2, placeholder: 'Why this step is here (shown on the card and as a comment in the code)', 'aria-label': 'Note' });
    note.value = block.note ?? '';
    note.addEventListener('input', () => { block.note = note.value.trim() ? note.value : undefined; c(); });

    const panel = h('div', { class: `inspector ${ctx.readOnly ? 'read-only' : ''}`, style: `--accent: ${color}` },
        h('header', { class: 'inspector-head' },
            h('span', { class: 'inspector-icon' }, iconEl(icon, 19)),
            h('div', null, h('h2', null, label), description ? h('p', null, description) : null)),
        h('div', { class: 'problems' }, ...general.map(p => h('div', { class: `problem ${p.severity}` }, p.severity === 'error' ? '⚠ ' : '• ', p.message))),
        body,
        section('Note', note),
        !ctx.readOnly ? h('footer', { class: 'inspector-actions' },
            h('button', { type: 'button', onclick: ctx.duplicate, title: 'Duplicate (Ctrl+D)' }, 'Duplicate'),
            h('button', { type: 'button', class: 'danger', onclick: ctx.remove, title: 'Delete (Del)' }, 'Delete')) : null);
    if (ctx.readOnly) for (const el of panel.querySelectorAll<HTMLElement>('input, select, textarea, button:not(.link), [contenteditable]')) { el.setAttribute('disabled', ''); if (el.isContentEditable) el.contentEditable = 'false'; }
    return panel;
}

/** The fields a block's form shows, so their problems appear next to them instead of at the top. */
function fieldNames(block: Block): string[] {
    switch (block.kind) {
        case 'wait': return ['duration'];
        case 'event': return ['event', 'saveAs', 'timeout'];
        case 'if': case 'while': return ['condition'];
        case 'switch': return ['subject'];
        case 'forEach': return ['list', 'item'];
        case 'repeat': return ['times', 'counter'];
        case 'try': return ['errorName'];
        case 'set': return ['name', 'value'];
        case 'log': case 'fail': return ['message'];
        case 'return': return ['value'];
        default: return [];
    }
}

function shapeKind(shape: Shape) {
    return shape.type === 'number' ? 'number' as const : shape.type === 'boolean' ? 'boolean' as const : shape.type === 'array' ? 'list' as const : 'any' as const;
}

function sampleOf(doc: Doc, event: string, payload?: Shape): unknown {
    const raw = doc.samples?.[event];
    if (raw !== undefined) { try { return JSON.parse(raw); } catch { /* fall through */ } }
    if (payload?.type === 'object') return Object.fromEntries(payload.fields.map(f => [f.name, f.shape.type === 'boolean' ? true : f.shape.type === 'number' ? 0 : '']));
    return payload?.type === 'boolean' ? true : null;
}

function resultShape(shape: Shape): HTMLElement | null {
    const paths = pathsOf({ name: 'result', shape, source: '' });
    if (paths.length <= 1) return h('div', { class: 'field-help' }, `Gives back ${describeShape(shape)}.`);
    return h('div', { class: 'result-shape' }, h('div', { class: 'field-help' }, 'It gives back:'),
        h('ul', null, ...paths.slice(1).map(p => h('li', null, h('code', null, p.path.slice('result.'.length)), ` ${describeShape(p.shape)}`))));
}

/** A value whose type the person picks: text, number, yes/no, data or a formula. */
function typedValue(value: Value, env: FieldEnv, onChange: (v: Value) => void): HTMLElement {
    const box = h('div', { class: 'typed-value' });
    const kinds = [
        { t: 'text', label: 'Text' }, { t: 'number', label: 'Number' }, { t: 'bool', label: 'Yes/no' }, { t: 'ref', label: 'Data' }, { t: 'expr', label: 'Formula' },
    ] as const;
    const current = () => value.t === 'list' || value.t === 'object' || value.t === 'null' ? 'expr' : value.t;
    const render = () => {
        const tabs = h('div', { class: 'segmented small', role: 'tablist', 'aria-label': 'Kind of value' }, ...kinds.map(k => h('button', {
            type: 'button', role: 'tab', 'aria-selected': String(current() === k.t), class: current() === k.t ? 'on' : '', onclick: () => {
                if (current() === k.t) return;
                value = k.t === 'text' ? { t: 'text', parts: [] } : k.t === 'number' ? { t: 'number', v: 0 } : k.t === 'bool' ? { t: 'bool', v: true } : k.t === 'ref' ? { t: 'ref', path: '' } : { t: 'expr', code: valueToCode(value) };
                onChange(value);
                render();
                if (k.t === 'ref') (box.querySelector('.pick-value') as HTMLElement)?.click();
            },
        }, k.label)));
        let control: HTMLElement;
        switch (value.t) {
            case 'text': control = textInput({ parts: value.parts, env, label: 'Value', onChange: parts => { value = { t: 'text', parts }; onChange(value); } }); break;
            case 'number': {
                const input = h('input', { type: 'number', step: 'any', value: String(value.v), 'aria-label': 'Value' });
                input.addEventListener('input', () => { value = { t: 'number', v: Number(input.value) }; onChange(value); });
                control = input;
                break;
            }
            case 'bool': control = h('div', { class: 'segmented' }, ...[true, false].map(b => h('button', { type: 'button', class: (value as { v: boolean }).v === b ? 'on' : '', onclick: () => { value = { t: 'bool', v: b }; onChange(value); render(); } }, b ? 'Yes' : 'No'))); break;
            case 'ref': control = h('button', { class: `pick-value ${value.path ? '' : 'empty'}`, type: 'button', onclick: (e: Event) => openPicker(e.currentTarget as HTMLElement, env, path => { value = { t: 'ref', path }; onChange(value); render(); }) }, value.path ? h('span', { class: 'chip ref' }, value.path) : 'Pick a value…'); break;
            default: control = formulaInput(value.t === 'expr' ? value.code : valueToCode(value), env, 'Value', code => { value = { t: 'expr', code }; onChange(value); });
        }
        box.replaceChildren(tabs, control, value.t === 'expr' ? h('div', { class: 'field-help' }, 'Math and text work like a spreadsheet: ', h('code', null, 'price * quantity'), ', ', h('code', null, "name + '!'")) : '');
    };
    render();
    return box;
}

/** The finish block's result: nothing, one value, or a group of named values. */
function resultInput(value: Value | undefined, env: FieldEnv, onChange: (v: Value | undefined) => void, redraw: () => void): HTMLElement {
    const mode = !value ? 'none' : value.t === 'object' ? 'group' : 'value';
    const select = h('select', { 'aria-label': 'Finish with' },
        h('option', { value: 'none', selected: mode === 'none' }, 'Nothing'),
        h('option', { value: 'value', selected: mode === 'value' }, 'A value'),
        h('option', { value: 'group', selected: mode === 'group' }, 'A group of named values'));
    select.addEventListener('change', () => {
        onChange(select.value === 'none' ? undefined : select.value === 'group' ? { t: 'object', entries: [{ key: 'status', value: { t: 'text', parts: ['done'] } }] } : { t: 'text', parts: [] });
        redraw();
    });
    const box = h('div', { class: 'result-input' }, select);
    if (value && value.t === 'object') {
        const entries = value.entries;
        const rows = h('div', { class: 'entries' });
        const render = () => {
            rows.replaceChildren(...entries.map((e, i) => {
                const key = h('input', { value: e.key, 'aria-label': 'Name', class: 'name-input', spellcheck: false });
                key.addEventListener('input', () => { e.key = key.value.trim(); onChange(value); });
                return h('div', { class: 'entry-row' }, key,
                    valueInput({ value: e.value, kind: 'any', label: e.key || 'Value', env, onChange: v => { e.value = v ?? { t: 'null' }; onChange(value); } }),
                    h('button', { class: 'icon-button', type: 'button', title: 'Remove', 'aria-label': `Remove ${e.key}`, onclick: () => { entries.splice(i, 1); onChange(value); render(); } }, '✕'));
            }), h('button', { class: 'link add-row', type: 'button', onclick: () => { entries.push({ key: `value${entries.length + 1}`, value: { t: 'text', parts: [] } }); onChange(value); render(); } }, '+ Add a value'));
        };
        render();
        box.append(rows);
    } else if (value) {
        box.append(valueInput({ value, kind: 'any', label: 'Result', env, onChange: v => onChange(v ?? { t: 'null' }) }));
    }
    return box;
}

// ---- The start card: inputs and the script itself ----

export function inspectStart(doc: Doc, ctx: Omit<InspectorContext, 'remove' | 'duplicate'>): HTMLElement {
    const c = ctx.changed;
    const name = h('input', { value: doc.name, 'aria-label': 'Name' });
    name.addEventListener('input', () => { doc.name = name.value; c(); });
    const description = h('textarea', { rows: 3, 'aria-label': 'Description', placeholder: 'What this does, in a sentence or two' });
    description.value = doc.description ?? '';
    description.addEventListener('input', () => { doc.description = description.value.trim() ? description.value : undefined; c(); });

    const inputs = h('div', { class: 'params' });
    doc.params.forEach((p, i) => inputs.append(paramEditor(p, i, doc, ctx)));

    const prelude = doc.prelude ? (() => {
        const area = h('textarea', { class: 'code-input', rows: Math.min(12, doc.prelude.split('\n').length + 1), spellcheck: false, 'aria-label': 'Setup code' });
        area.value = doc.prelude;
        area.addEventListener('input', () => { doc.prelude = area.value.trim() ? area.value : undefined; c(); });
        return section('Setup code', area, h('div', { class: 'field-help' }, 'Constants and helper functions from the code, kept as they are.'));
    })() : null;

    const panel = h('div', { class: `inspector ${ctx.readOnly ? 'read-only' : ''}`, style: '--accent: #22c55e' },
        h('header', { class: 'inspector-head' }, h('span', { class: 'inspector-icon' }, iconEl('play', 19)),
            h('div', null, h('h2', null, doc.mode === 'workflow' ? 'Workflow' : 'Script'),
                h('p', null, doc.mode === 'workflow' ? 'Runs as durable JavaScript: it can wait for days, and resumes where it left off.' : 'Runs as TypeScript from start to finish and hands back a result.'))),
        ctx.problems.length ? h('div', { class: 'problems' }, ...ctx.problems.map(p => h('div', { class: `problem ${p.severity}` }, '⚠ ', p.message))) : null,
        h('div', { class: 'inspector-body' },
            field('Name', name),
            field('Description', description, 'Written as a comment at the top of the code.'),
            section('Inputs', h('div', { class: 'field-help' }, 'What the run starts with. Steps can use these by name, and test runs use the sample values.'), inputs,
                !ctx.readOnly ? h('button', { class: 'link add-row', type: 'button', onclick: () => { doc.params.push({ name: `input${doc.params.length + 1}`, shape: { type: 'string' }, sample: '' }); c(true); } }, '+ Add an input') : null),
            prelude));
    if (ctx.readOnly) for (const el of panel.querySelectorAll<HTMLElement>('input, select, textarea, button')) el.setAttribute('disabled', '');
    return panel;
}

function paramEditor(p: Param, index: number, doc: Doc, ctx: Omit<InspectorContext, 'remove' | 'duplicate'>): HTMLElement {
    const c = ctx.changed;
    const name = h('input', { value: p.name, 'aria-label': 'Input name', class: 'name-input', spellcheck: false });
    name.addEventListener('input', () => { p.name = name.value.trim(); name.classList.toggle('bad', !isIdentifier(p.name)); c(); });
    const card = h('div', { class: 'param' },
        h('div', { class: 'field-row' }, name,
            shapeSelect(p.shape, `Type of ${p.name}`, s => { p.shape = s; p.sample = defaultSample(s); c(true); }),
            h('button', { class: 'icon-button', type: 'button', title: 'Remove input', 'aria-label': `Remove ${p.name}`, onclick: () => { doc.params.splice(index, 1); c(true); } }, '✕')),
        p.shape.type === 'object' ? fieldsEditor(p.shape.fields, () => { c(); }) : null,
        p.shape.type === 'array' ? h('label', { class: 'list-of' }, 'List of ', shapeSelect(p.shape.of, 'Items', s => { (p.shape as { of: Shape }).of = s; c(true); })) : null,
        p.shape.type === 'array' && p.shape.of.type === 'object' ? fieldsEditor(p.shape.of.fields, () => c()) : null,
        h('div', { class: 'field' }, h('label', { class: 'field-label' }, 'Sample value for test runs'), sampleEditor(p.shape, p.sample, `Sample ${p.name}`, v => { p.sample = v; c(); })));
    return card;
}

function defaultSample(shape: Shape): unknown {
    switch (shape.type) {
        case 'string': return '';
        case 'number': return 0;
        case 'boolean': return false;
        case 'array': return [];
        case 'object': return Object.fromEntries(shape.fields.map(f => [f.name, defaultSample(f.shape)]));
        default: return null;
    }
}

export type { Variable };
