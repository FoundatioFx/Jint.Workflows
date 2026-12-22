// Form controls for block settings. Every value can be typed, picked from earlier steps with the
// data picker, or (for people who want it) written as a formula.
import type { ParamKind } from '../catalog';
import { conditionCode, isPath, valueCode } from '../codegen';
import { UNIT_LABELS, parseDuration, type Condition, type DurationUnit, type Field, type Rule, type Shape, type TextPart, type Value } from '../model';
import { describeShape, lookupPath, pathsOf, type Variable } from '../scope';
import { OPERATORS } from './blocks';
import { h, popover } from './dom';
import { icon } from './icons';

export interface FieldEnv {
    scope: Variable[];
    /** A value seen for this path in the last run, for the picker. */
    sample(path: string): string | undefined;
}

// ---- Data picker ----

export function openPicker(anchor: HTMLElement, env: FieldEnv, onPick: (path: string) => void, options: { filter?: (s: Shape) => boolean; title?: string } = {}) {
    const search = h('input', { class: 'picker-search', placeholder: 'Search data…', 'aria-label': 'Search data', spellcheck: false });
    const list = h('div', { class: 'picker-list', role: 'listbox' });
    let active = 0;
    let rows: HTMLElement[] = [];
    const render = () => {
        const q = search.value.trim().toLowerCase();
        list.replaceChildren();
        rows = [];
        const groups = new Map<string, HTMLElement[]>();
        const icons = new Map<string, string>();
        for (const v of env.scope.slice().reverse()) {
            for (const p of pathsOf(v)) {
                if (q && !p.path.toLowerCase().includes(q)) continue;
                const sample = env.sample(p.path);
                const depth = p.path.split('.').length - 1;
                const row = h('button', { class: `picker-row ${options.filter && !options.filter(p.shape) ? 'mismatch' : ''}`, role: 'option', style: `--depth: ${depth}`, onclick: () => { close(); onPick(p.path); } },
                    h('span', { class: 'picker-name' }, depth ? p.path.split('.').pop()! : p.path),
                    h('span', { class: 'picker-type' }, describeShape(p.shape)),
                    sample !== undefined ? h('span', { class: 'picker-sample', title: sample }, sample) : null);
                row.dataset.path = p.path;
                const key = v.source;
                (groups.get(key) ?? groups.set(key, []).get(key)!).push(row);
                icons.set(key, v.icon ?? 'pin');
                rows.push(row);
            }
        }
        if (!rows.length) list.append(h('p', { class: 'picker-empty' }, env.scope.length ? 'Nothing matches.' : 'No data yet. Inputs and results of earlier steps show up here.'));
        for (const [group, items] of groups) list.append(h('div', { class: 'picker-group' }, icon(icons.get(group)!, 12), group), ...items);
        active = 0;
        highlight();
    };
    const highlight = () => rows.forEach((r, i) => r.classList.toggle('active', i === active));
    search.addEventListener('input', render);
    search.addEventListener('keydown', e => {
        if (e.key === 'ArrowDown') { active = Math.min(rows.length - 1, active + 1); highlight(); rows[active]?.scrollIntoView({ block: 'nearest' }); e.preventDefault(); }
        if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); highlight(); rows[active]?.scrollIntoView({ block: 'nearest' }); e.preventDefault(); }
        if (e.key === 'Enter') { e.preventDefault(); rows[active]?.click(); }
    });
    const content = h('div', { class: 'picker' }, h('div', { class: 'picker-title' }, options.title ?? 'Use data from earlier'), search, list);
    const close = popover(anchor, content, { className: 'picker-popover', label: options.title ?? 'Use data from earlier' });
    render();
    setTimeout(() => search.focus());
    return close;
}

// ---- Text with data chips ----

function chip(expr: string): HTMLElement {
    const el = h('span', { class: `chip ${isPath(expr) ? 'ref' : 'code'}`, contenteditable: 'false', title: expr, dataset: { expr } }, expr);
    return el;
}

function readParts(el: HTMLElement): TextPart[] {
    const parts: TextPart[] = [];
    const push = (text: string) => {
        if (!text) return;
        if (typeof parts[parts.length - 1] === 'string') parts[parts.length - 1] += text;
        else parts.push(text);
    };
    // Line breaks are "\n" characters in the text (the field is white-space: pre-wrap). A <br> the browser
    // adds as the very last child is only a placeholder; any other <br> or <div> is a line break it made.
    const walkNodes = (node: Node) => {
        node.childNodes.forEach((child, i) => {
            if (child.nodeType === Node.TEXT_NODE) push((child.textContent ?? '').replace(/\u00a0/g, ' ').replace(/\u200b/g, ''));
            else if (child instanceof HTMLElement && child.dataset.expr !== undefined) parts.push({ expr: child.dataset.expr });
            else if (child instanceof HTMLBRElement) { if (!(node === el && i === node.childNodes.length - 1)) push('\n'); }
            else if (child instanceof HTMLElement) { if (child.tagName === 'DIV' && i > 0) push('\n'); walkNodes(child); }
        });
    };
    walkNodes(el);
    return parts;
}

export function textInput(options: { parts: TextPart[]; multiline?: boolean; placeholder?: string; env: FieldEnv; label: string; onChange(parts: TextPart[]): void }): HTMLElement {
    const editor = h('div', { class: `rich-input ${options.multiline ? 'multiline' : ''}`, contenteditable: 'true', role: 'textbox', 'aria-label': options.label, 'aria-multiline': String(!!options.multiline), spellcheck: true, dataset: { placeholder: options.placeholder ?? '' } });
    const fill = (parts: TextPart[]) => {
        editor.replaceChildren();
        for (const p of parts) editor.append(typeof p === 'string' ? document.createTextNode(p) : chip(p.expr));
        // An empty last line needs something on it to show.
        const last = parts[parts.length - 1];
        if (typeof last === 'string' && last.endsWith('\n')) editor.append(document.createTextNode('\u200b'));
        editor.classList.toggle('empty', !parts.length);
    };
    fill(options.parts);
    let range: Range | undefined;
    const remember = () => {
        const sel = document.getSelection();
        if (sel?.rangeCount && editor.contains(sel.anchorNode)) range = sel.getRangeAt(0).cloneRange();
    };
    document.addEventListener('selectionchange', remember);
    const changed = () => { editor.classList.toggle('empty', !editor.textContent && !editor.querySelector('.chip')); options.onChange(readParts(editor)); };
    editor.addEventListener('input', changed);
    editor.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !options.multiline) { e.preventDefault(); editor.blur(); }
        if (e.key === 'Enter' && options.multiline) {
            e.preventDefault();
            insertText('\n');
        }
        if (e.key === '{') { e.preventDefault(); remember(); pick(); }
    });
    editor.addEventListener('paste', e => {
        e.preventDefault();
        const text = (e.clipboardData?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n');
        insertText(options.multiline ? text : text.replace(/\n/g, ' '));
    });
    // Inserts plain text at the caret, as text: no <br>s or <div>s for line breaks.
    const insertText = (text: string) => {
        const sel = document.getSelection();
        if (!sel?.rangeCount || !editor.contains(sel.anchorNode)) return;
        const r = sel.getRangeAt(0);
        r.deleteContents();
        // A new last line needs something on it for the caret to go to. The caret goes inside the text node:
        // Chrome moves a caret between nodes back before a line break.
        const atEnd = !r.endContainer.nextSibling && (r.endContainer === editor ? r.endOffset === editor.childNodes.length : r.endOffset === (r.endContainer.textContent ?? '').length && r.endContainer.parentNode === editor && !r.endContainer.nextSibling);
        const node = document.createTextNode(text + (text.endsWith('\n') && atEnd ? '\u200b' : ''));
        r.insertNode(node);
        r.setStart(node, text.length);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
        changed();
    };
    const insert = (path: string) => {
        editor.focus();
        const sel = document.getSelection()!;
        sel.removeAllRanges();
        if (range && editor.contains(range.startContainer)) sel.addRange(range);
        else { const r = document.createRange(); r.selectNodeContents(editor); r.collapse(false); sel.addRange(r); }
        const r = sel.getRangeAt(0);
        r.deleteContents();
        const node = chip(path);
        r.insertNode(node);
        // A zero-width space after the chip gives the caret somewhere to go.
        const after = document.createTextNode('\u200b');
        node.after(after);
        r.setStartAfter(after);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
        changed();
    };
    const button = h('button', { class: 'data-button', type: 'button', title: 'Insert data from earlier steps ({)', 'aria-label': `Insert data into ${options.label}` }, icon('zap', 14));
    const pick = () => openPicker(button, options.env, insert);
    button.addEventListener('mousedown', e => { e.preventDefault(); remember(); });
    button.addEventListener('click', pick);
    const wrap = h('div', { class: 'rich-wrap' }, editor, button);
    const cleanup = new MutationObserver(() => { if (!wrap.isConnected) { document.removeEventListener('selectionchange', remember); cleanup.disconnect(); } });
    queueMicrotask(() => wrap.parentElement && cleanup.observe(document.body, { childList: true, subtree: true }));
    return wrap;
}

// ---- One value, in whatever form fits ----

export interface ValueOptions {
    value: Value | undefined;
    kind: ParamKind | 'duration';
    label: string;
    env: FieldEnv;
    placeholder?: string;
    options?: string[];
    onChange(value: Value | undefined): void;
}

/** A value control with a small menu to switch between typing, data and a formula. */
export function valueInput(o: ValueOptions): HTMLElement {
    const box = h('div', { class: 'value-input' });
    const render = (value: Value | undefined) => {
        box.replaceChildren(control(value), modeMenu(value));
    };
    const set = (value: Value | undefined, rerender = false) => { o.onChange(value); if (rerender) render(value); };

    const textKinds = o.kind === 'text' || o.kind === 'longText' || o.kind === 'any';
    const control = (value: Value | undefined): HTMLElement => {
        if (value?.t === 'expr') return formulaInput(value.code, o.env, o.label, code => set({ t: 'expr', code }));
        // A number, yes/no or group where any value goes: keep its type by editing it as a formula.
        if (o.kind === 'any' && value && (value.t === 'number' || value.t === 'bool' || value.t === 'null' || value.t === 'list' || value.t === 'object'))
            return formulaInput(valueToCode(value), o.env, o.label, code => set(literalOf(code)));
        if (value?.t === 'ref' && !textKinds) {
            return h('div', { class: 'ref-value' }, h('span', { class: 'chip ref' }, value.path || 'pick a value'),
                h('button', { class: 'link', type: 'button', onclick: () => set(defaultFor(o.kind), true) }, 'Clear'),
                h('button', { class: 'link', type: 'button', onclick: (e: Event) => openPicker(e.currentTarget as HTMLElement, o.env, path => set({ t: 'ref', path }, true)) }, 'Change'));
        }
        switch (o.kind) {
            case 'number': {
                const input = h('input', { type: 'number', step: 'any', value: value?.t === 'number' ? String(value.v) : '', 'aria-label': o.label, placeholder: o.placeholder ?? '0' });
                input.addEventListener('input', () => set(input.value === '' ? undefined : { t: 'number', v: Number(input.value) }));
                return input;
            }
            case 'boolean': {
                const v = value?.t === 'bool' ? value.v : undefined;
                return h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': o.label },
                    ...[true, false].map(b => h('button', { type: 'button', role: 'radio', 'aria-checked': String(v === b), class: v === b ? 'on' : '', onclick: () => set({ t: 'bool', v: b }, true) }, b ? 'Yes' : 'No')));
            }
            case 'choice': {
                const sel = h('select', { 'aria-label': o.label }, h('option', { value: '' }, 'Choose…'), ...(o.options ?? []).map(opt => h('option', { value: opt, selected: value?.t === 'text' && value.parts[0] === opt }, opt)));
                sel.addEventListener('change', () => set(sel.value ? { t: 'text', parts: [sel.value] } : undefined));
                return sel;
            }
            case 'list': {
                if (value && value.t !== 'list') return formulaInput(valueToCode(value), o.env, o.label, code => set({ t: 'expr', code }));
                return listInput(value?.t === 'list' ? value.items : [], o.env, o.label, items => set({ t: 'list', items }));
            }
            case 'duration': return durationInput(value, o.env, o.label, v => set(v));
            default: {
                const parts: TextPart[] = value?.t === 'text' ? value.parts : value?.t === 'ref' ? [{ expr: value.path }] : value ? [valueToCode(value)] : [];
                return textInput({
                    parts, multiline: o.kind === 'longText', placeholder: o.placeholder, env: o.env, label: o.label,
                    onChange: p => {
                        // A single picked value on its own is passed as is, not turned into text.
                        if (p.length === 1 && typeof p[0] !== 'string' && isPath(p[0].expr)) set({ t: 'ref', path: p[0].expr });
                        else set({ t: 'text', parts: p });
                    },
                });
            }
        }
    };
    const modeMenu = (value: Value | undefined) => {
        const btn = h('button', { class: 'mode-button', type: 'button', title: 'Type it, use data, or write a formula', 'aria-label': `How to fill in ${o.label}` }, icon('chevron-down', 12));
        btn.addEventListener('click', () => {
            const choose = (fn: () => void) => () => { close(); fn(); };
            const menu = h('div', { class: 'menu', role: 'menu', 'aria-label': `How to fill in ${o.label}` },
                h('button', { class: 'menu-item', role: 'menuitem', tabindex: -1, onclick: choose(() => set(defaultFor(o.kind), true)) }, h('span', null, icon('pencil')), 'Type a value'),
                h('button', { class: 'menu-item', role: 'menuitem', tabindex: -1, onclick: choose(() => openPicker(btn, o.env, path => set({ t: 'ref', path }, true))) }, h('span', null, icon('zap')), 'Use data from an earlier step'),
                h('button', { class: 'menu-item', role: 'menuitem', tabindex: -1, onclick: choose(() => set({ t: 'expr', code: value ? valueToCode(value) : '' }, true)) }, h('span', null, icon('braces')), 'Write a formula'));
            const close = popover(btn, menu);
        });
        return btn;
    };
    render(o.value);
    return box;
}

function defaultFor(kind: ParamKind | 'duration'): Value | undefined {
    switch (kind) {
        case 'number': return undefined;
        case 'boolean': return { t: 'bool', v: true };
        case 'list': return { t: 'list', items: [] };
        case 'duration': return { t: 'text', parts: ['1d'] };
        default: return { t: 'text', parts: [] };
    }
}

export function valueToCode(value: Value): string {
    return valueCode(value);
}

/** What was typed as a formula: a number, yes/no or nothing when it's just that. */
function literalOf(code: string): Value {
    const text = code.trim();
    if (/^-?\d+(\.\d+)?$/.test(text)) return { t: 'number', v: Number(text) };
    if (text === 'true' || text === 'false') return { t: 'bool', v: text === 'true' };
    if (text === 'null') return { t: 'null' };
    return { t: 'expr', code };
}

export function formulaInput(code: string, env: FieldEnv, label: string, onChange: (code: string) => void): HTMLElement {
    const area = h('textarea', { class: 'formula', rows: Math.min(6, Math.max(1, code.split('\n').length)), spellcheck: false, 'aria-label': `${label} (formula)`, placeholder: 'e.g. order.total * 0.1' });
    area.value = code;
    area.addEventListener('input', () => { area.rows = Math.min(6, Math.max(1, area.value.split('\n').length)); onChange(area.value); });
    const insert = h('button', { class: 'data-button', type: 'button', title: 'Insert data', 'aria-label': `Insert data into ${label}` }, icon('zap', 14));
    insert.addEventListener('click', () => openPicker(insert, env, path => {
        const s = area.selectionStart ?? area.value.length;
        area.value = area.value.slice(0, s) + path + area.value.slice(area.selectionEnd ?? s);
        area.focus();
        area.selectionStart = area.selectionEnd = s + path.length;
        onChange(area.value);
    }));
    return h('div', { class: 'rich-wrap formula-wrap' }, h('span', { class: 'formula-badge', title: 'Formula' }, 'ƒ'), area, insert);
}

function listInput(items: Value[], env: FieldEnv, label: string, onChange: (items: Value[]) => void): HTMLElement {
    const box = h('div', { class: 'list-input' });
    // Text and data are typed as text; a number, yes/no or group keeps its type.
    const itemInput = (item: Value, name: string, set: (v: Value) => void) => item.t === 'text' || item.t === 'ref'
        ? textInput({ parts: item.t === 'text' ? item.parts : [{ expr: item.path }], env, label: name, onChange: parts => set(parts.length === 1 && typeof parts[0] !== 'string' && isPath(parts[0].expr) ? { t: 'ref', path: parts[0].expr } : { t: 'text', parts }) })
        : formulaInput(valueToCode(item), env, name, code => set(literalOf(code)));
    const render = () => {
        box.replaceChildren(
            ...items.map((item, i) => h('div', { class: 'list-row' },
                itemInput(item, `${label} ${i + 1}`, v => { items[i] = v; onChange(items); }),
                h('button', { class: 'icon-button', type: 'button', title: 'Remove', 'aria-label': `Remove ${label} ${i + 1}`, onclick: () => { items.splice(i, 1); onChange(items); render(); } }, icon('x', 14)))),
            h('button', { class: 'link add-row', type: 'button', onclick: () => { items.push(items[items.length - 1]?.t === 'number' ? { t: 'number', v: 0 } : { t: 'text', parts: [] }); onChange(items); render(); (box.querySelectorAll('.list-row')[items.length - 1]?.querySelector('.rich-input, textarea') as HTMLElement | null)?.focus(); } }, '+ Add'));
    };
    render();
    return box;
}

export function durationInput(value: Value | undefined, env: FieldEnv, label: string, onChange: (v: Value) => void): HTMLElement {
    const d = parseDuration(value);
    if (value && !d) return formulaInput(valueToCode(value), env, label, code => onChange({ t: 'expr', code }));
    const amount = h('input', { type: 'number', min: '0', step: 'any', value: String(d?.amount ?? 1), 'aria-label': `${label} amount`, class: 'duration-amount' });
    const unit = h('select', { 'aria-label': `${label} unit` }, ...(Object.keys(UNIT_LABELS) as DurationUnit[]).map(u => h('option', { value: u, selected: (d?.unit ?? 'd') === u }, UNIT_LABELS[u][1])));
    const changed = () => onChange({ t: 'text', parts: [`${amount.value || 0}${unit.value}`] });
    amount.addEventListener('input', changed);
    unit.addEventListener('change', changed);
    return h('div', { class: 'duration-input' }, amount, unit);
}

// ---- Conditions ----

export function conditionInput(condition: Condition, env: FieldEnv, onChange: (c: Condition) => void): HTMLElement {
    const box = h('div', { class: 'condition-input' });
    const render = () => {
        box.replaceChildren();
        if (condition.t === 'expr') {
            box.append(formulaInput(condition.code, env, 'Condition', code => { condition = { t: 'expr', code }; onChange(condition); }),
                h('button', { class: 'link', type: 'button', onclick: () => { condition = { t: 'rules', join: 'and', rules: [{ left: { t: 'ref', path: '' }, op: 'truthy' }] }; onChange(condition); render(); } }, 'Use simple rules instead'));
            return;
        }
        const c = condition;
        if (c.rules.length > 1) {
            const join = h('select', { 'aria-label': 'Match' }, h('option', { value: 'and', selected: c.join === 'and' }, 'All of these are true'), h('option', { value: 'or', selected: c.join === 'or' }, 'Any of these is true'));
            join.addEventListener('change', () => { c.join = join.value as 'and' | 'or'; onChange(c); });
            box.append(join);
        }
        c.rules.forEach((rule, i) => box.append(ruleRow(rule, env, () => onChange(c), () => { c.rules.splice(i, 1); onChange(c); render(); }, c.rules.length > 1)));
        box.append(h('div', { class: 'row-actions' },
            h('button', { class: 'link', type: 'button', onclick: () => { c.rules.push({ left: { t: 'ref', path: '' }, op: 'eq', right: { t: 'text', parts: [] } }); onChange(c); render(); } }, '+ Add a rule'),
            h('button', { class: 'link', type: 'button', onclick: () => { condition = { t: 'expr', code: conditionCode(c) }; onChange(condition); render(); } }, 'Write a formula instead')));
    };
    render();
    return box;
}

function ruleRow(rule: Rule, env: FieldEnv, changed: () => void, remove: () => void, removable: boolean): HTMLElement {
    const row = h('div', { class: 'rule' });
    const leftKind = () => (rule.left.t === 'ref' ? lookupPath(env.scope, rule.left.path) : undefined)?.type ?? 'any';
    /** Makes a typed-in right side the same type as the left, so the comparison can be true. */
    const fitRight = () => {
        if (OPERATORS.find(o => o.op === rule.op)?.needsRight) rule.right = fitTo(rule.right, leftKind());
    };
    const render = () => {
        const kind = leftKind();
        const ops = OPERATORS.filter(o => !o.for || o.for.includes(kind));
        if (!ops.some(o => o.op === rule.op)) ops.push(OPERATORS.find(o => o.op === rule.op)!);
        const left = rule.left.t === 'ref'
            ? h('button', { class: `pick-value ${rule.left.path ? '' : 'empty'}`, type: 'button', 'aria-label': 'What to check', onclick: (e: Event) => openPicker(e.currentTarget as HTMLElement, env, path => { rule.left = { t: 'ref', path }; fitRight(); changed(); render(); }, { title: 'What should it check?' }) },
                rule.left.path ? h('span', { class: 'chip ref' }, rule.left.path) : 'Pick a value…')
            : valueInput({ value: rule.left, kind: 'any', label: 'What to check', env, onChange: v => { rule.left = v ?? { t: 'ref', path: '' }; changed(); } });
        const op = h('select', { class: 'rule-op', 'aria-label': 'Comparison' }, ...ops.map(o => h('option', { value: o.op, selected: o.op === rule.op }, o.label)));
        op.addEventListener('change', () => {
            rule.op = op.value as Rule['op'];
            const needs = OPERATORS.find(o => o.op === rule.op)!.needsRight;
            if (!needs) delete rule.right; else { rule.right ??= { t: 'text', parts: [] }; fitRight(); }
            changed();
            render();
        });
        const needsRight = OPERATORS.find(o => o.op === rule.op)?.needsRight;
        // Untyped data takes any value, so a number stays a number.
        const rightKind: ParamKind = kind === 'number' ? 'number' : kind === 'boolean' ? 'boolean' : kind === 'string' ? 'text' : 'any';
        const right = needsRight ? valueInput({ value: rule.right, kind: rightKind, label: 'Compare with', env, onChange: v => { rule.right = v; changed(); } }) : null;
        row.replaceChildren(h('div', { class: 'rule-main' }, left, op, removable ? h('button', { class: 'icon-button', type: 'button', title: 'Remove rule', 'aria-label': 'Remove rule', onclick: remove }, icon('x', 14)) : null), right ?? '');
    };
    render();
    return row;
}

/** A typed-in value as the type it's compared with. Data and formulas stay as they are. */
function fitTo(value: Value | undefined, type: Shape['type']): Value | undefined {
    if (value && (value.t === 'ref' || value.t === 'expr' || value.t === 'list' || value.t === 'object')) return value;
    if (value?.t === 'text' && value.parts.some(p => typeof p !== 'string')) return value;
    const text = value?.t === 'text' ? value.parts.join('').trim() : value && value.t !== 'null' ? valueToCode(value) : '';
    if (type === 'number') return text !== '' && Number.isFinite(Number(text)) ? { t: 'number', v: Number(text) } : undefined;
    if (type === 'boolean') return { t: 'bool', v: text !== 'false' && !/^no$/i.test(text) };
    if (type === 'string' && value?.t !== 'text') return { t: 'text', parts: text ? [text] : [] };
    return value;
}

/** The values of one path of "Choose a path", as text: separated by commas, with quotes around text that has one. */
export function caseParts(values: Value[]): TextPart[] {
    const parts: TextPart[] = [];
    const push = (text: string) => { if (typeof parts[parts.length - 1] === 'string') parts[parts.length - 1] += text; else parts.push(text); };
    values.forEach((v, i) => {
        if (i) push(', ');
        if (v.t === 'ref') parts.push({ expr: v.path }); else push(caseText(v));
    });
    return parts.filter(p => p !== '');
}

const caseText = (v: Value) => {
    if (v.t !== 'text') return valueToCode(v);
    if (v.parts.some(p => typeof p !== 'string')) return valueToCode(v);
    const text = v.parts.join('');
    return /[,"]|^\s|\s$/.test(text) ? JSON.stringify(text) : text;
};

/** Reads them back. A value that wasn't touched stays exactly what it was; a new one gets the type of what the path is chosen by. */
export function readCases(parts: TextPart[], before: Value[], type: Shape['type']): Value[] {
    const values: Value[] = [];
    let text = '';
    let quoted = false;
    const flush = () => {
        const token = text.trim();
        text = '';
        if (!token) return;
        const same = before.find(v => v.t !== 'ref' && caseText(v) === token);
        if (same) { values.push(same); return; }
        let plain = token;
        if (/^".*"$/s.test(token)) { try { plain = JSON.parse(token); } catch { plain = token.slice(1, -1); } }
        else {
            const numeric = /^-?\d+(\.\d+)?$/.test(token);
            const numbers = type === 'number' || (type === 'any' && !before.some(v => v.t === 'text' && v.parts.length));
            if (numeric && numbers) { values.push({ t: 'number', v: Number(token) }); return; }
            if (type === 'boolean' && /^(true|yes|false|no)$/i.test(token)) { values.push({ t: 'bool', v: /^(true|yes)$/i.test(token) }); return; }
        }
        values.push({ t: 'text', parts: [plain] });
    };
    for (const part of parts) {
        if (typeof part !== 'string') { flush(); values.push(isPath(part.expr) ? { t: 'ref', path: part.expr } : { t: 'expr', code: part.expr }); continue; }
        for (let i = 0; i < part.length; i++) {
            const c = part[i];
            if (c === '\\' && quoted) { text += c + (part[++i] ?? ''); continue; }
            if (c === '"' && (quoted || !text.trim())) quoted = !quoted;
            if (c === ',' && !quoted) flush(); else text += c;
        }
    }
    flush();
    return values;
}

// ---- Shapes: inputs and event payloads ----

const TYPE_OPTIONS: { value: Shape['type']; label: string }[] = [
    { value: 'string', label: 'Text' }, { value: 'number', label: 'Number' }, { value: 'boolean', label: 'Yes / no' },
    { value: 'object', label: 'Group of fields' }, { value: 'array', label: 'List' }, { value: 'any', label: 'Anything' },
];

export function shapeSelect(shape: Shape, label: string, onChange: (s: Shape) => void): HTMLSelectElement {
    const sel = h('select', { 'aria-label': label, class: 'type-select' }, ...TYPE_OPTIONS.map(t => h('option', { value: t.value, selected: t.value === shape.type }, t.label)));
    sel.addEventListener('change', () => {
        const t = sel.value as Shape['type'];
        onChange(t === 'object' ? { type: 'object', fields: [{ name: 'field', shape: { type: 'string' } }] } : t === 'array' ? { type: 'array', of: { type: 'string' } } : { type: t } as Shape);
    });
    return sel;
}

/** Edits the fields of a group (an object shape), nested groups included. */
export function fieldsEditor(fields: Field[], onChange: () => void, depth = 0): HTMLElement {
    const box = h('div', { class: 'fields-editor', style: `--depth: ${depth}` });
    const render = () => {
        box.replaceChildren(...fields.map((f, i) => {
            const name = h('input', { value: f.name, 'aria-label': 'Field name', class: 'field-name', spellcheck: false });
            name.addEventListener('input', () => { f.name = name.value.trim(); onChange(); });
            const row = h('div', { class: 'field-row' }, name,
                shapeSelect(f.shape, `Type of ${f.name}`, s => { f.shape = s; onChange(); render(); }),
                h('button', { class: 'icon-button', type: 'button', title: 'Remove field', 'aria-label': `Remove ${f.name}`, onclick: () => { fields.splice(i, 1); onChange(); render(); } }, icon('x', 14)));
            const nested = f.shape.type === 'object' ? fieldsEditor(f.shape.fields, onChange, depth + 1)
                : f.shape.type === 'array' && f.shape.of.type === 'object' ? fieldsEditor(f.shape.of.fields, onChange, depth + 1) : null;
            const listOf = f.shape.type === 'array' ? h('label', { class: 'list-of' }, 'of ', shapeSelect(f.shape.of, `Items of ${f.name}`, s => { (f.shape as { of: Shape }).of = s; onChange(); render(); })) : null;
            return h('div', { class: 'field-item' }, row, listOf, nested);
        }), h('button', { class: 'link add-row', type: 'button', onclick: () => { fields.push({ name: `field${fields.length + 1}`, shape: { type: 'string' } }); onChange(); render(); } }, '+ Add a field'));
    };
    render();
    return box;
}

// ---- Test values ----

/** A form for a JSON value of a known shape, with a JSON view for anything it can't show. */
export function sampleEditor(shape: Shape, value: unknown, label: string, onChange: (v: unknown) => void, onValid?: (valid: boolean) => void): HTMLElement {
    const box = h('div', { class: 'sample-editor' });
    let json = false;
    const render = () => {
        box.replaceChildren();
        const simple = isFormable(shape);
        if (!simple || json) {
            const area = h('textarea', { class: 'json-input', spellcheck: false, rows: 4, 'aria-label': `${label} (JSON)` });
            area.value = JSON.stringify(value ?? null, null, 2);
            const err = h('div', { class: 'field-error' });
            area.addEventListener('input', () => {
                try { value = JSON.parse(area.value); err.textContent = ''; onChange(value); onValid?.(true); } catch (e) { err.textContent = `Not valid JSON yet: ${(e as Error).message}`; onValid?.(false); }
            });
            box.append(area, err);
        } else box.append(formFor(shape, value, label, v => { value = v; onChange(v); }));
        if (simple) box.append(h('button', { class: 'link', type: 'button', onclick: () => { json = !json; onValid?.(true); render(); } }, json ? 'Edit as a form' : 'Edit as JSON'));
    };
    render();
    return box;
}

function isFormable(shape: Shape): boolean {
    if (shape.type === 'object') return shape.fields.every(f => f.shape.type !== 'array' && f.shape.type !== 'any' && isFormable(f.shape));
    return shape.type === 'string' || shape.type === 'number' || shape.type === 'boolean';
}

function formFor(shape: Shape, value: unknown, label: string, onChange: (v: unknown) => void): HTMLElement {
    if (shape.type === 'object') {
        const obj = (value && typeof value === 'object' ? { ...(value as object) } : {}) as Record<string, unknown>;
        return h('div', { class: 'sample-group' }, ...shape.fields.map(f => h('label', { class: 'sample-field' }, h('span', null, f.label ?? f.name),
            formFor(f.shape, obj[f.name], f.name, v => { obj[f.name] = v; onChange({ ...obj }); }))));
    }
    if (shape.type === 'boolean') {
        const input = h('input', { type: 'checkbox', checked: !!value, 'aria-label': label });
        input.addEventListener('change', () => onChange(input.checked));
        return h('span', { class: 'check' }, input, h('span', null, 'Yes'));
    }
    const input = h('input', { type: shape.type === 'number' ? 'number' : 'text', step: 'any', value: value === undefined || value === null ? '' : String(value), 'aria-label': label });
    input.addEventListener('input', () => onChange(shape.type === 'number' ? (input.value === '' ? 0 : Number(input.value)) : input.value));
    return input;
}
