// Turns a designer document into code, in JavaScript or TypeScript (`languageOf(doc)`).
// Records where each block's code starts and ends, so the run view can map what the engine
// executed (statement offsets) back to blocks.
import { parseExpression } from '@babel/parser';
import type { Catalog, CatalogFunction } from './catalog';
import { childLists, languageOf, walk, type Block, type Condition, type Doc, type Param, type Rule, type Shape, type TextPart, type Value } from './model';
import { assignedNames, codeNames, declaredNames, namesIn } from './names';
import { shapeOfWrite } from './scope';

export interface BlockRange { id: string; start: number; end: number }

export interface Generated {
    code: string;
    /** Every block's code, innermost last for nested blocks. */
    ranges: BlockRange[];
    /** Where `async function main` starts: statements there belong to the start card. */
    mainStart: number;
}

const INDENT = '    ';
const WRAP_AT = 100;

class Writer {
    private out = '';
    private depth = 0;
    readonly ranges: BlockRange[] = [];

    get pad() { return INDENT.repeat(this.depth); }
    line(text = '') { this.out += text ? this.pad + text + '\n' : '\n'; }
    raw(text: string) { this.out += text; }
    indent() { this.depth++; }
    dedent() { this.depth--; }
    /** Offset where the next line's text (after indentation) starts. */
    get nextStart() { return this.out.length + this.pad.length; }
    /** Offset of the last non-whitespace character written, plus one. */
    get end() { return this.out.trimEnd().length; }
    toString() { return this.out; }
}

export function generate(doc: Doc, catalog: Catalog): Generated {
    const ts = languageOf(doc) === 'typescript';
    const fns = new Map(catalog.functions.map(f => [f.name, f]));
    const decl = planDeclarations(doc);
    const w = new Writer();

    if (doc.description?.trim()) for (const line of doc.description.trim().split('\n')) w.line(`// ${line}`.trimEnd());
    if (doc.description?.trim()) w.line();

    if (doc.prelude?.trim()) {
        for (const line of doc.prelude.trim().split('\n')) w.line(line);
        w.line();
    }

    const typeNames = ts ? interfaceNames(doc.params, typesIn(doc.prelude)) : new Map<string, string>();
    if (ts) {
        for (const p of doc.params) {
            const name = typeNames.get(p.name);
            if (!name || p.shape.type !== 'object') continue;
            for (const line of interfaceCode(name, p.shape)) w.line(line);
            w.line();
        }
    } else if (doc.params.some(p => p.shape.type !== 'any' || p.type)) {
        w.line('/**');
        for (const p of doc.params) w.line(` * @param {${p.type ?? jsDocType(p.shape)}} ${p.defaultCode ? `[${p.name}=${p.defaultCode}]` : p.optional ? `[${p.name}]` : p.name}`);
        w.line(' */');
    }

    const params = doc.params.map(p => paramCode(p, ts, typeNames)).join(', ');
    const mainStart = w.nextStart;
    w.line(`${doc.exported ? `${doc.exported} ` : ''}async function main(${params})${ts && doc.returns ? `: ${doc.returns}` : ''} {`);
    w.indent();
    emitList(doc.body, { w, fns, ts, decl, inLoop: false, inSwitch: false });
    w.dedent();
    w.line('}');

    const code = w.toString();
    return { code, ranges: w.ranges, mainStart };
}

interface Ctx {
    w: Writer;
    fns: Map<string, CatalogFunction>;
    ts: boolean;
    decl: DeclarationPlan;
    inLoop: boolean;
    inSwitch: boolean;
}

function emitList(blocks: Block[], ctx: Ctx) {
    for (const block of blocks) {
        for (const hoisted of ctx.decl.hoistBefore.get(block.id) ?? []) {
            if (hoisted.type && !ctx.ts) ctx.w.line(`/** @type {${hoisted.type}} */`);
            ctx.w.line(ctx.ts ? `let ${hoisted.name}: ${hoisted.type ?? hoistedType(hoisted.shape)};` : `let ${hoisted.name};`);
        }
        if (block.note?.trim()) for (const line of block.note.trim().split('\n')) ctx.w.line(`// ${line}`.trimEnd());
        const start = ctx.w.nextStart;
        const index = ctx.w.ranges.length;
        ctx.w.ranges.push({ id: block.id, start, end: start });
        emitBlock(block, ctx);
        ctx.w.ranges[index].end = ctx.w.end;
    }
}

/** `const x = `, `let x = `, `x = ` or nothing, for a block that saves a value. In JavaScript a type goes on a line above. */
function assign(ctx: Ctx, blockId: string, name: string | undefined, type?: string): string {
    if (!name) return '';
    const how = ctx.decl.declareAt.get(`${blockId}:${name}`);
    if (!how) return `${name} = `;
    if (type && !ctx.ts) ctx.w.line(`/** @type {${type}} */`);
    return `${how} ${name}${type && ctx.ts ? `: ${type}` : ''} = `;
}

function emitBlock(block: Block, ctx: Ctx) {
    const { w } = ctx;
    switch (block.kind) {
        case 'call': {
            const fn = ctx.fns.get(block.fn);
            const prefix = `${assign(ctx, block.id, block.saveAs, block.type)}${fn?.async === false ? '' : 'await '}`;
            w.line(`${prefix}${callCode(block.fn, fn, block.args, w.pad, w.pad.length + prefix.length)};`);
            break;
        }
        case 'wait':
            w.line(`await sleep(${valueCode(block.duration)});`);
            break;
        case 'event': {
            const typeArg = ctx.ts && (block.payloadType || block.payload) ? `<${block.payloadType ?? tsType(block.payload!)}>` : '';
            const args = [quote(block.event)];
            if (block.timeout) args.push(`{ timeout: ${valueCode(block.timeout)} }`);
            const call = `await waitForEvent${typeArg}(${args.join(', ')})`;
            const jsDoc = !ctx.ts && (block.payloadType || block.payload) && block.saveAs ? `/** @type {${block.payloadType ?? jsDocType(block.payload!)}} */` : '';
            const typed = (line: (prefix: string) => string) => {
                if (jsDoc) w.line(jsDoc);
                w.line(line(assign(ctx, block.id, block.saveAs, ctx.ts ? block.type : undefined)));
            };
            const mode = block.timeout ? block.onTimeoutMode ?? 'branch' : 'fail';
            if (mode === 'branch') {
                w.line('try {');
                w.indent();
                typed(prefix => `${prefix}${call};`);
                emitList(block.received ?? [], ctx);
                w.dedent();
                const error = timeoutErrorName(block);
                w.line(`} catch (${error}) {`);
                w.indent();
                w.line(`if (${error}.name !== 'TimeoutError') throw ${error};`);
                emitList(block.onTimeout ?? [], ctx);
                w.dedent();
                w.line('}');
            } else if (mode === 'value') {
                const fallback = valueCode(block.timeoutValue ?? { t: 'null' });
                typed(prefix => `${prefix}${call}.catch(() => ${fallback.startsWith('{') ? `(${fallback})` : fallback});`);
            } else {
                typed(prefix => `${prefix}${call};`);
            }
            break;
        }
        case 'if': {
            let current: Block = block;
            const chainEnds: number[] = [];
            w.line(`if (${conditionCode(block.condition)}) {`);
            for (;;) {
                if (current.kind !== 'if') break;
                w.indent();
                emitList(current.then, ctx);
                w.dedent();
                const otherwise: Block[] = current.else;
                // else-if chains read better flat.
                if (otherwise.length === 1 && otherwise[0].kind === 'if' && !otherwise[0].note && !ctx.decl.hoistBefore.has(otherwise[0].id)) {
                    const next = otherwise[0];
                    const start = w.nextStart + '} else '.length;
                    const index = w.ranges.length;
                    w.ranges.push({ id: next.id, start, end: start });
                    w.line(`} else if (${conditionCode(next.condition)}) {`);
                    current = next;
                    chainEnds.push(index);
                    continue;
                }
                if (otherwise.length) {
                    w.line('} else {');
                    w.indent();
                    emitList(otherwise, ctx);
                    w.dedent();
                }
                w.line('}');
                break;
            }
            for (const index of chainEnds) w.ranges[index].end = w.end;
            break;
        }
        case 'switch': {
            w.line(`switch (${valueCode(block.subject)}) {`);
            w.indent();
            const inner = { ...ctx, inSwitch: true };
            for (const c of block.cases) {
                const values = c.values.length ? c.values : [{ t: 'text', parts: [] } as Value];
                values.forEach((v, i) => w.line(`case ${valueCode(v)}:${i === values.length - 1 ? ' {' : ''}`));
                w.indent();
                emitList(c.body, inner);
                if (!endsFlow(c.body)) w.line('break;');
                w.dedent();
                w.line('}');
            }
            if (block.otherwise.length) {
                w.line('default: {');
                w.indent();
                emitList(block.otherwise, inner);
                w.dedent();
                w.line('}');
            }
            w.dedent();
            w.line('}');
            break;
        }
        case 'forEach':
            w.line(`for (${freeNames(block.body).assigns.has(block.item) ? 'let' : 'const'} ${block.item} of ${valueCode(block.list)}) {`);
            emitBody(block.body, ctx);
            break;
        case 'repeat':
            w.line(`for (let ${block.counter} = 1; ${block.counter} <= ${valueCode(block.times)}; ${block.counter}++) {`);
            emitBody(block.body, ctx);
            break;
        case 'while':
            w.line(`while (${conditionCode(block.condition)}) {`);
            emitBody(block.body, ctx);
            break;
        case 'break':
            w.line('break;');
            break;
        case 'parallel': {
            if (isSimpleParallel(block)) {
                const calls = block.branches.map(b => b.body[0] as Extract<Block, { kind: 'call' }>);
                const names = calls.map(c => c.saveAs);
                const hows = calls.map(c => c.saveAs ? ctx.decl.declareAt.get(`${c.id}:${c.saveAs}`) : undefined);
                const inline = names.some(Boolean) && hows.every((h, i) => !names[i] || h === 'const' || h === 'let');
                const assigned = names.some(Boolean) && hows.every((h, i) => !names[i] || h === undefined);
                if (names.some(Boolean) && !inline && !assigned) {
                    // Some names are new here and some were saved before: declare the new ones first.
                    calls.forEach((c, i) => {
                        if (names[i] && hows[i]) w.line(ctx.ts ? `let ${names[i]}: ${tsType(shapeOfWrite(c) ?? { type: 'any' })} | undefined;` : `let ${names[i]};`);
                    });
                }
                {
                    const keyword = inline && !assigned ? (hows.includes('let') ? 'let ' : 'const ') : '';
                    const target = names.some(Boolean) ? `${keyword}[${names.map(n => n ?? '').join(', ')}] = ` : '';
                    w.line(`${target}await Promise.all([`);
                    w.indent();
                    for (const c of calls) {
                        const start = w.nextStart;
                        w.line(`${callCode(c.fn, ctx.fns.get(c.fn), c.args, w.pad, w.pad.length)},`);
                        w.ranges.push({ id: c.id, start, end: w.end - 1 });
                    }
                    w.dedent();
                    w.line(']);');
                    break;
                }
            }
            w.line('await Promise.all([');
            w.indent();
            for (const branch of block.branches) {
                w.line('(async () => {');
                w.indent();
                emitList(branch.body, { ...ctx, inLoop: false, inSwitch: false });
                w.dedent();
                w.line('})(),');
            }
            w.dedent();
            w.line(']);');
            break;
        }
        case 'try':
            w.line('try {');
            w.indent();
            emitList(block.body, ctx);
            w.dedent();
            w.line(`} catch (${block.errorName}${ctx.ts && block.errorType ? `: ${block.errorType}` : ''}) {`);
            w.indent();
            emitList(block.handler, ctx);
            w.dedent();
            w.line('}');
            break;
        case 'set':
            { const prefix = assign(ctx, block.id, block.name, block.type); w.line(`${prefix}${valueCode(block.value, w.pad, w.pad.length + prefix.length)};`); }
            break;
        case 'log':
            // `console.log(a, b)` keeps its arguments as one piece of code.
            w.line(`console.${block.level}(${block.message.t === 'expr' ? block.message.code.trim() || 'undefined' : valueCode(block.message)});`);
            break;
        case 'return':
            w.line(block.value ? `return ${valueCode(block.value, w.pad, w.pad.length + 7)};` : 'return;');
            break;
        case 'fail':
            w.line(`throw new Error(${valueCode(block.message)});`);
            break;
        case 'continueAsNew':
            w.line(`continueAsNew(${block.args.map(a => valueCode(a)).join(', ')});`);
            break;
        case 'code': {
            const code = dedentCode(block.code);
            // A string that spans lines keeps its exact text: only the first line gets the indentation.
            if (/`[^`]*\n[^`]*`/.test(code)) { w.raw(w.pad + code + '\n'); break; }
            for (const line of code.split('\n')) w.line(line);
            break;
        }
    }
}

function emitBody(body: Block[], ctx: Ctx) {
    ctx.w.indent();
    emitList(body, { ...ctx, inLoop: true, inSwitch: false });
    ctx.w.dedent();
    ctx.w.line('}');
}

/** Every branch is a single step, so it reads as `const [a, b] = await Promise.all([f(), g()])`. */
export function isSimpleParallel(block: Extract<Block, { kind: 'parallel' }>) {
    return block.branches.length > 0 && block.branches.every(b => b.body.length === 1 && b.body[0].kind === 'call' && !b.body[0].note);
}

function endsFlow(blocks: Block[]) {
    const last = blocks[blocks.length - 1];
    return !!last && (last.kind === 'return' || last.kind === 'fail' || last.kind === 'continueAsNew');
}

// ---- Calls and values ----

export function callCode(name: string, fn: CatalogFunction | undefined, args: Record<string, Value | undefined>, pad = '', column = 0): string {
    if (fn?.argStyle === 'object') {
        const entries = fn.params.filter(p => args[p.name]).map(p => ({ key: p.name, value: args[p.name]! }));
        return `${name}(${entries.length ? objectCode(entries, pad, column + name.length + 1) : ''})`;
    }
    const names = fn ? fn.params.map(p => p.name) : Object.keys(args);
    let last = names.length - 1;
    while (last >= 0 && !args[names[last]]) last--;
    const parts = names.slice(0, last + 1).map(n => args[n] ? valueCode(args[n]!, pad + INDENT) : 'undefined');
    const single = `${name}(${parts.join(', ')})`;
    if ((column + single.length <= WRAP_AT && !single.includes('\n')) || parts.length < 2) return single;
    return `${name}(\n${parts.map(p => pad + INDENT + p + ',').join('\n')}\n${pad})`;
}

/** A value as code. `pad` is the indentation of the line it's on, for values that span lines. */
export function valueCode(value: Value, pad = '', column = pad.length): string {
    switch (value.t) {
        case 'text': return textCode(value.parts);
        case 'number': return Number.isFinite(value.v) ? String(value.v) : '0';
        case 'bool': return String(value.v);
        case 'null': return 'null';
        case 'ref': return isPath(value.path) ? value.path : `(${value.path})`;
        case 'list': return `[${value.items.map(v => valueCode(v)).join(', ')}]`;
        case 'object': return objectCode(value.entries, pad, column);
        case 'expr': return isSequence(value.code) ? `(${value.code.trim()})` : value.code.trim() || 'undefined';
    }
}

/** `a, b`: one value where it's written, but two arguments or items once it's put next to others. */
function isSequence(code: string) {
    if (!code.includes(',')) return false;
    try {
        const node = parseExpression(code, { plugins: ['typescript'] });
        return node.type === 'SequenceExpression' && !(node.extra as { parenthesized?: boolean } | undefined)?.parenthesized;
    } catch { return false; }
}

function objectCode(entries: { key: string; value: Value }[], pad: string, column: number): string {
    if (!entries.length) return '{}';
    const parts = entries.map(e => {
        const v = valueCode(e.value, pad + INDENT);
        return e.value.t === 'ref' && e.value.path === e.key ? e.key : `${propertyKey(e.key)}: ${v}`;
    });
    const single = `{ ${parts.join(', ')} }`;
    if (column + single.length <= WRAP_AT && !single.includes('\n')) return single;
    return `{\n${parts.map(p => `${pad}${INDENT}${p},`).join('\n')}\n${pad}}`;
}

export function textCode(parts: TextPart[]): string {
    if (parts.every(p => typeof p === 'string')) return quote(parts.join(''));
    let out = '`';
    for (const part of parts) {
        if (typeof part === 'string') out += part.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
        else out += '${' + part.expr + '}';
    }
    return out + '`';
}

export function quote(text: string): string {
    return `'${text.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}'`;
}

export const isPath = (path: string) => /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*|\[\d+\])*$/.test(path);

function propertyKey(key: string) {
    return /^[A-Za-z_$][\w$]*$/.test(key) ? key : quote(key);
}

const SINGLE_TERMS = new Set(['Identifier', 'MemberExpression', 'OptionalMemberExpression', 'CallExpression', 'OptionalCallExpression', 'NumericLiteral', 'StringLiteral', 'TemplateLiteral', 'BooleanLiteral', 'NullLiteral', 'ArrayExpression', 'ThisExpression']);

/** A value as an operand: wrapped in parentheses unless it's a single term (a name, a call, a literal). */
function operand(value: Value): string {
    const code = valueCode(value);
    if (value.t !== 'expr') return code;
    try {
        const node = parseExpression(code, { plugins: ['typescript'] });
        if (SINGLE_TERMS.has(node.type) && !(node.extra as { parenthesized?: boolean } | undefined)?.parenthesized) return code;
    } catch { /* not valid on its own: wrap it */ }
    return `(${code})`;
}

export function ruleCode(rule: Rule, alone = true): string {
    const l = operand(rule.left);
    const r = rule.right ? operand(rule.right) : 'undefined';
    switch (rule.op) {
        case 'eq': return `${l} === ${r}`;
        case 'neq': return `${l} !== ${r}`;
        case 'gt': return `${l} > ${r}`;
        case 'gte': return `${l} >= ${r}`;
        case 'lt': return `${l} < ${r}`;
        case 'lte': return `${l} <= ${r}`;
        case 'contains': return `${l}.includes(${r})`;
        case 'notContains': return `!${l}.includes(${r})`;
        case 'startsWith': return `${l}.startsWith(${r})`;
        case 'endsWith': return `${l}.endsWith(${r})`;
        case 'truthy': return alone ? valueCode(rule.left) : l;
        case 'falsy': return `!${l}`;
    }
}

export function conditionCode(condition: Condition): string {
    if (condition.t === 'expr') return condition.code.trim() || 'false';
    if (!condition.rules.length) return 'true';
    const join = condition.join === 'and' ? ' && ' : ' || ';
    return condition.rules.map(r => ruleCode(r, condition.rules.length === 1)).join(join);
}

function dedentCode(code: string): string {
    const lines = code.replace(/\s+$/, '').split('\n');
    const indents = lines.filter(l => l.trim()).map(l => /^\s*/.exec(l)![0].length);
    const min = indents.length ? Math.min(...indents) : 0;
    return lines.map(l => l.slice(Math.min(min, /^\s*/.exec(l)![0].length))).join('\n');
}

// ---- Types ----

export function tsType(shape: Shape): string {
    switch (shape.type) {
        case 'object': return shape.fields.length ? `{ ${shape.fields.map(f => `${propertyKey(f.name)}${f.optional ? '?' : ''}: ${tsType(f.shape)}`).join('; ')} }` : 'Record<string, any>';
        case 'array': { const inner = tsType(shape.of); return /^[\w.]+$/.test(inner) ? `${inner}[]` : `Array<${inner}>`; }
        default: return shape.type;
    }
}

export function jsDocType(shape: Shape): string {
    switch (shape.type) {
        case 'object': return shape.fields.length ? `{ ${shape.fields.map(f => `${propertyKey(f.name)}${f.optional ? '?' : ''}: ${jsDocType(f.shape)}`).join(', ')} }` : 'object';
        case 'array': return `${jsDocType(shape.of).includes(' ') ? `Array<${jsDocType(shape.of)}>` : jsDocType(shape.of) + '[]'}`;
        case 'any': return '*';
        default: return shape.type;
    }
}

/** The type of a value declared above the branch or loop that sets it. */
export const hoistedType = (shape: Shape) => `${tsType(shape)} | undefined`;

/** The types setup code declares. */
export const typesIn = (code: string | undefined) => new Set([...(code ?? '').matchAll(/\b(?:interface|type|class|enum)\s+([A-Za-z_$][\w$]*)/g)].map(m => m[1]));

/** The names of the interfaces written for inputs that are objects. */
export function interfaceNames(params: Param[], taken: Set<string>): Map<string, string> {
    const names = new Map<string, string>();
    const used = new Set(taken);
    for (const p of params) {
        if (p.shape.type !== 'object' || p.type) continue;
        let name = p.name.charAt(0).toUpperCase() + p.name.slice(1);
        if (name === p.name || used.has(name)) name += 'Input';
        for (let i = 2; used.has(name); i++) name = `${name.replace(/\d+$/, '')}${i}`;
        used.add(name);
        names.set(p.name, name);
    }
    return names;
}

export function interfaceCode(name: string, shape: Extract<Shape, { type: 'object' }>): string[] {
    return [`interface ${name} {`, ...shape.fields.map(f => `    ${propertyKey(f.name)}${f.optional ? '?' : ''}: ${tsType(f.shape)};`), '}'];
}

function paramCode(p: Param, ts: boolean, typeNames: Map<string, string>): string {
    const type = ts ? `: ${p.type ?? typeNames.get(p.name) ?? tsType(p.shape)}` : '';
    return `${p.name}${ts && p.optional && !p.defaultCode ? '?' : ''}${type}${p.defaultCode ? ` = ${p.defaultCode}` : ''}`;
}

// ---- Declarations ----
// Saved values are declared where a reader expects them: `const` at the step that saves it,
// `let` when it's saved more than once, or hoisted (`let x;`) above the block that contains every
// use when the value is set inside a branch or loop and read after it. A value only used inside a
// loop starts fresh each round, unless a step reads it before the step that sets it.

interface DeclarationPlan {
    /** `blockId:name` -> how the block declares it. Missing means plain assignment. */
    declareAt: Map<string, 'const' | 'let'>;
    hoistBefore: Map<string, { name: string; shape: Shape; type?: string }[]>;
}

type Path = { list: Block[]; index: number }[];

export function planDeclarations(doc: Doc): DeclarationPlan {
    const plan: DeclarationPlan = { declareAt: new Map(), hoistBefore: new Map() };
    const fixed = new Set(doc.params.map(p => p.name));
    // Setup code's constants can't be assigned: a step that saves to the same name makes its own.
    if (doc.prelude) for (const name of namesIn(doc.prelude).mutable) fixed.add(name);
    // Custom code may declare names itself, or change them in ways the designer can't see (count++, x ??= y).
    const inCode = new Set<string>();
    walk(doc.body, b => {
        if (b.kind !== 'code') return;
        for (const name of declaredNames(b.code)) fixed.add(name);
        for (const name of assignedNames(b.code)) inCode.add(name);
    });
    type Use = { path: Path; write: boolean; read: boolean; blockId: string; inner?: boolean; shape?: Shape; type?: string };
    const uses = new Map<string, Use[]>();
    const add = (name: string, use: Use) => {
        if (fixed.has(name)) return;
        let list = uses.get(name);
        if (!list) uses.set(name, list = []);
        list.push(use);
    };

    const visit = (blocks: Block[], path: Path, loopVars: Set<string>) => {
        blocks.forEach((block, index) => {
            const here: Path = [...path, { list: blocks, index }];
            const reads = readsOf(block);
            const written = writeOf(block);
            for (const name of reads) if (!loopVars.has(name) && name !== written?.name) add(name, { path: here, write: false, read: true, blockId: block.id });
            // Code that assigns a name needs it declared by then. It may not assign it every time, so it counts as a read.
            if (block.kind === 'code') for (const name of assignedNames(block.code)) if (!loopVars.has(name) && !reads.has(name)) add(name, { path: here, write: false, read: true, blockId: block.id });
            if (written && !loopVars.has(written.name)) {
                const inner = block.kind === 'event' && (block.onTimeoutMode ?? 'branch') === 'branch' && !!block.timeout;
                add(written.name, { path: here, write: true, read: reads.has(written.name), blockId: block.id, inner, shape: shapeOfWrite(block), type: written.type });
            }
            if (block.kind === 'parallel' && isSimpleParallel(block)) {
                // const [a, b] = await Promise.all([f(), g()]) saves at the parallel block itself.
                for (const branch of block.branches) {
                    const c = branch.body[0] as Extract<Block, { kind: 'call' }>;
                    const r = readsOf(c);
                    for (const name of r) if (!loopVars.has(name)) add(name, { path: here, write: false, read: true, blockId: c.id });
                    if (c.saveAs && !loopVars.has(c.saveAs)) add(c.saveAs, { path: here, write: true, read: r.has(c.saveAs), blockId: c.id, shape: shapeOfWrite(c) });
                }
                return;
            }
            const inner = new Set(loopVars);
            if (block.kind === 'forEach') inner.add(block.item);
            if (block.kind === 'repeat') inner.add(block.counter);
            if (block.kind === 'try') inner.add(block.errorName);
            for (const list of childLists(block)) visit(list.blocks, here, inner);
        });
    };
    visit(doc.body, [], new Set());

    for (const [name, list] of uses) {
        const writes = list.filter(u => u.write);
        if (!writes.length) continue;
        // The deepest list that holds every use (directly or nested).
        let depth = 0;
        while (list.every(u => u.path.length > depth + 1 && u.path[depth + 1].list === list[0].path[depth + 1].list)) depth++;
        let level = depth;
        let firstIndex = Math.min(...list.map(u => u.path[level].index));
        const firstUses = list.filter(u => u.path[level].index === firstIndex);
        const direct = firstUses.find(u => u.write && !u.read && u.path.length === level + 1);
        if (direct) {
            const block = direct.path[level].list[firstIndex];
            const others = list.filter(u => u !== direct);
            // An event with a timeout branch saves inside its try block, so every other use has to be in there too.
            const fits = !direct.inner || others.every(u => u.path[level].index === firstIndex && u.path.length > level + 1
                && block.kind === 'event' && u.path[level + 1].list === block.received);
            if (fits) {
                plan.declareAt.set(`${direct.blockId}:${name}`, writes.length > 1 || inCode.has(name) ? 'let' : 'const');
                continue;
            }
        } else if (list[0].read) {
            // Read before it's set: inside a loop that means the previous round's value, so declare it outside the
            // nearest loop (and the loops around that one), however deep in ifs the read is.
            const isLoop = (b: Block) => b.kind === 'forEach' || b.kind === 'repeat' || b.kind === 'while';
            let k = level;
            while (k > 0 && !isLoop(list[0].path[k - 1].list[list[0].path[k - 1].index])) k--;
            if (k > 0) {
                while (k > 0 && isLoop(list[0].path[k - 1].list[list[0].path[k - 1].index])) k--;
                level = k;
                firstIndex = list[0].path[k].index;
            }
        }
        const anchor = list[0].path[level].list[firstIndex].id;
        const hoisted = plan.hoistBefore.get(anchor) ?? [];
        hoisted.push({ name, shape: writes.find(w => w.shape)?.shape ?? { type: 'any' }, type: writes.find(w => w.type)?.type });
        plan.hoistBefore.set(anchor, hoisted);
    }
    return plan;
}

/** The name a block saves to. */
export function writeOf(block: Block): { name: string; type?: string } | undefined {
    if ((block.kind === 'call' || block.kind === 'event') && block.saveAs) return { name: block.saveAs, type: block.type };
    if (block.kind === 'set' && block.name) return { name: block.name, type: block.type };
    return undefined;
}

/** Names a block's own settings read (not its children's). */
export function readsOf(block: Block): Set<string> {
    const names = new Set<string>();
    const value = (v: Value | undefined) => { if (v) for (const n of valueNames(v)) names.add(n); };
    const condition = (c: Condition) => {
        if (c.t === 'expr') for (const n of codeNames(c.code)) names.add(n);
        else for (const r of c.rules) { value(r.left); value(r.right); }
    };
    switch (block.kind) {
        case 'call': Object.values(block.args).forEach(value); break;
        case 'wait': value(block.duration); break;
        case 'event': value(block.timeout); value(block.timeoutValue); break;
        case 'if': case 'while': condition(block.condition); break;
        case 'switch': value(block.subject); block.cases.forEach(c => c.values.forEach(value)); break;
        case 'forEach': value(block.list); break;
        case 'repeat': value(block.times); break;
        case 'set': value(block.value); break;
        case 'log': value(block.message); break;
        case 'return': value(block.value); break;
        case 'fail': value(block.message); break;
        case 'continueAsNew': block.args.forEach(value); break;
        case 'code': for (const n of codeNames(block.code)) names.add(n); break;
        case 'parallel': case 'try': case 'break': break;
    }
    return names;
}

export function valueNames(value: Value): string[] {
    switch (value.t) {
        case 'text': return value.parts.flatMap(p => typeof p === 'string' ? [] : codeNames(p.expr));
        case 'ref': return codeNames(value.path);
        case 'list': return value.items.flatMap(valueNames);
        case 'object': return value.entries.flatMap(e => valueNames(e.value));
        case 'expr': return codeNames(value.code);
        default: return [];
    }
}

/** What a list of steps uses, assigns and declares, not counting names that only exist inside it. */
function freeNames(blocks: Block[]): { reads: Set<string>; assigns: Set<string> } {
    const reads = new Set<string>();
    const assigns = new Set<string>();
    for (const b of blocks) {
        for (const n of readsOf(b)) reads.add(n);
        const written = writeOf(b);
        if (written) assigns.add(written.name);
        if (b.kind === 'code') for (const n of [...assignedNames(b.code), ...declaredNames(b.code)]) assigns.add(n);
        const own = b.kind === 'forEach' ? b.item : b.kind === 'repeat' ? b.counter : undefined;
        for (const list of childLists(b)) {
            const inner = freeNames(list.blocks);
            const hidden = b.kind === 'try' && list.key === 'handler' ? b.errorName : own;
            for (const n of inner.reads) if (n !== hidden) reads.add(n);
            for (const n of inner.assigns) if (n !== hidden) assigns.add(n);
        }
    }
    return { reads, assigns };
}

/** The timeout check's error: named so it doesn't hide a value the steps after it use. */
function timeoutErrorName(block: Extract<Block, { kind: 'event' }>): string {
    const { reads, assigns } = freeNames(block.onTimeout ?? []);
    const used = (name: string) => reads.has(name) || assigns.has(name);
    if (!used('error')) return 'error';
    let name = 'timeoutError';
    for (let i = 2; used(name); i++) name = `timeoutError${i}`;
    return name;
}
