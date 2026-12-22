// Turns code back into a designer document. The designer's own output always comes back as the
// same blocks; hand-written code becomes blocks where it matches a pattern (a step call, an if,
// a loop, Promise.all...) and a "custom code" block where it doesn't, so nothing is ever lost.
import { parse as babelParse } from '@babel/parser';
import type * as t from '@babel/types';
import type { Catalog, CatalogFunction } from './catalog';
import { planDeclarations, type BlockRange } from './codegen';
import { codeNames } from './names';
import { separateNames, type Rename } from './rename';
import {
    childLists, languageOf, newId, sampleFor, walk, type Block, type Condition, type Doc, type EventBlock, type Field, type Language, type Mode, type Param, type Rule, type Shape, type TextPart, type Value,
} from './model';

export interface ParseResult {
    doc: Doc;
    ranges: BlockRange[];
    mainStart: number;
}

export class ParseError extends Error {
    readonly line?: number;
    readonly column?: number;
    constructor(message: string, line?: number, column?: number) { super(message); this.line = line; this.column = column; }
}

/** What to read the code as. A bare mode reads scripts as TypeScript and workflows as JavaScript. */
export type CodeKind = Mode | { mode: Mode; language: Language };

export function parseCode(code: string, kind: CodeKind, catalog: Catalog, previous?: Doc): ParseResult {
    const { mode, language } = typeof kind === 'string' ? { mode: kind, language: languageOf({ mode: kind }) } : kind;
    let file: t.File;
    try {
        file = babelParse(code, {
            sourceType: 'unambiguous',
            plugins: language === 'typescript' ? ['typescript'] : [],
            attachComment: true,
            errorRecovery: false,
        });
    } catch (e) {
        const err = e as Error & { loc?: { line: number; column: number } };
        throw new ParseError(err.message.replace(/\s*\(\d+:\d+\)$/, ''), err.loc?.line, err.loc?.column);
    }
    return new Reader(code, mode, language, catalog, previous).read(file);
}

const ANY: Shape = { type: 'any' };

class Reader {
    private ranges: BlockRange[] = [];
    private fns: Map<string, CatalogFunction>;
    private types = new Map<string, Shape>();

    private code: string;
    private mode: Mode;
    private language: Language;
    private previous?: Doc;
    private renames: Rename[] = [];

    constructor(code: string, mode: Mode, language: Language, catalog: Catalog, previous?: Doc) {
        this.code = code;
        this.mode = mode;
        this.language = language;
        this.previous = previous;
        this.fns = new Map(catalog.functions.map(f => [f.name, f]));
    }

    private src(node: t.Node) { return this.text(node.start!, node.end!); }

    /** The code between two places, with the names the design uses. A name that only counts inside it stays. */
    private text(start: number, end: number) {
        let out = '';
        let at = start;
        for (const r of this.renames) {
            if (r.start < start || r.end > end || (r.scope.start! >= start && r.scope.end! <= end)) continue;
            out += this.code.slice(at, r.start) + r.text;
            at = r.end;
        }
        return out + this.code.slice(at, end);
    }

    read(file: t.File): ParseResult {
        const statements = file.program.body;
        let main: t.FunctionDeclaration | undefined;
        let mainOuter: t.Statement | undefined;
        for (const s of statements) {
            const fn = s.type === 'ExportNamedDeclaration' || s.type === 'ExportDefaultDeclaration' ? s.declaration : s;
            if (fn?.type === 'FunctionDeclaration' && fn.id?.name === 'main') { main = fn; mainOuter = s; }
            if (s.type === 'TSInterfaceDeclaration') this.types.set(s.id.name, this.interfaceShape(s.body.body));
            if (s.type === 'TSTypeAliasDeclaration') this.types.set(s.id.name, this.tsShape(s.typeAnnotation));
        }
        if (!main || !mainOuter) throw new ParseError('There is no main function. The designer shows the function called main.');

        this.renames = separateNames(statements, main, this.code).sort((a, b) => a.start - b.start);

        // The comment at the top of the file describes the script.
        const first = statements[0];
        // The first run of // lines, up to a blank line.
        const top: t.Comment[] = [];
        for (const c of first.leadingComments ?? []) {
            if (c.type !== 'CommentLine' || c.end! > first.start!) break;
            if (top.length && c.loc!.start.line !== top[top.length - 1].loc!.end.line + 1) break;
            top.push(c);
        }
        const description = top.length ? top.map(c => c.value.replace(/^ /, '')).join('\n') : undefined;
        const descriptionEnd = top.length ? top[top.length - 1].end! : 0;

        // Everything else at the top level is kept as setup code.
        const prelude: string[] = [];
        for (const s of statements) {
            if (s === mainOuter || s.type === 'TSInterfaceDeclaration' || s.type === 'TSTypeAliasDeclaration') continue;
            const start = Math.max(descriptionEnd, (s.leadingComments ?? []).filter(c => c.start! >= descriptionEnd)[0]?.start ?? s.start!);
            prelude.push(this.code.slice(start, s.end!).trim());
        }

        const jsDoc = (main.leadingComments ?? mainOuter.leadingComments ?? []).filter(c => c.type === 'CommentBlock' && c.value.startsWith('*')).map(c => c.value).join('\n');
        const params = main.params.map(p => this.param(p, jsDoc));
        const body = this.list(main.body.body);
        const previousSamples = this.previous?.samples;
        const doc: Doc = {
            mode: this.mode,
            language: this.language,
            name: this.previous?.name ?? 'Imported script',
            description,
            params,
            body,
            prelude: prelude.length ? prelude.join('\n\n') : undefined,
            samples: previousSamples,
        };
        dropHoisted(doc);
        // Keep the test values the previous document had for inputs with the same name.
        for (const p of doc.params) {
            const old = this.previous?.params.find(x => x.name === p.name);
            if (old && p.sample === undefined) p.sample = old.sample;
        }
        return { doc, ranges: this.ranges, mainStart: mainOuter.start! };
    }

    // ---- Parameters and types ----

    private param(p: t.FunctionParameter | t.Node, jsDoc: string): Param {
        let node = p as t.Node;
        let defaultCode: string | undefined;
        if (node.type === 'AssignmentPattern') { defaultCode = this.src(node.right); node = node.left; }
        if (node.type !== 'Identifier') throw new ParseError('The designer only supports simple parameters, like main(order).', node.loc?.start.line, node.loc?.start.column);
        let shape: Shape = ANY;
        if (node.typeAnnotation?.type === 'TSTypeAnnotation') shape = this.tsShape(node.typeAnnotation.typeAnnotation);
        else {
            const type = jsDocParamType(jsDoc, node.name);
            if (type) shape = parseJsDocType(type);
        }
        if (defaultCode && shape.type === 'any') shape = /^-?\d/.test(defaultCode) ? { type: 'number' } : /^['"`]/.test(defaultCode) ? { type: 'string' } : ANY;
        return { name: node.name, shape, defaultCode, sample: this.previous?.params.find(x => x.name === (node as t.Identifier).name)?.sample ?? sampleFor(shape) };
    }

    private interfaceShape(members: t.TSTypeElement[]): Shape {
        const fields: Field[] = [];
        for (const m of members) {
            if (m.type !== 'TSPropertySignature' || m.computed) continue;
            const name = m.key.type === 'Identifier' ? m.key.name : m.key.type === 'StringLiteral' ? m.key.value : undefined;
            if (!name) continue;
            fields.push({ name, shape: m.typeAnnotation ? this.tsShape(m.typeAnnotation.typeAnnotation) : ANY, optional: m.optional || undefined });
        }
        return { type: 'object', fields };
    }

    private tsShape(node: t.TSType): Shape {
        switch (node.type) {
            case 'TSStringKeyword': return { type: 'string' };
            case 'TSNumberKeyword': return { type: 'number' };
            case 'TSBooleanKeyword': return { type: 'boolean' };
            case 'TSNullKeyword': return { type: 'null' };
            case 'TSArrayType': return { type: 'array', of: this.tsShape(node.elementType) };
            case 'TSTypeLiteral': return this.interfaceShape(node.members);
            case 'TSParenthesizedType' as string: return this.tsShape((node as unknown as { typeAnnotation: t.TSType }).typeAnnotation);
            case 'TSTypeReference': {
                const name = node.typeName.type === 'Identifier' ? node.typeName.name : '';
                const args = node.typeArguments?.params ?? [];
                if (name === 'Array' && args.length === 1) return { type: 'array', of: this.tsShape(args[0]) };
                return this.types.get(name) ?? ANY;
            }
            case 'TSUnionType': {
                const real = node.types.filter(x => x.type !== 'TSUndefinedKeyword' && x.type !== 'TSNullKeyword');
                return real.length === 1 ? this.tsShape(real[0]) : ANY;
            }
            default: return ANY;
        }
    }

    // ---- Statements ----

    private list(statements: t.Statement[]): Block[] {
        const blocks: Block[] = [];
        let previousLine = -1;
        for (const s of statements) {
            const block = this.statement(s);
            const after = previousLine;
            previousLine = s.loc!.end.line;
            if (!block) continue;
            const note = this.note(s, after);
            if (note) block.note = note;
            blocks.push(block);
        }
        return blocks;
    }

    private body(s: t.Statement): Block[] {
        return s.type === 'BlockStatement' ? this.list(s.body) : this.list([s]);
    }

    private note(s: t.Statement, previousLine = -1): string | undefined {
        // A comment at the end of the previous statement's line belongs to that statement, not this one.
        const lines = (s.leadingComments ?? []).filter(c => !(c.type === 'CommentBlock' && /^\*\s*@type\b/.test(c.value)) && c.loc!.start.line !== previousLine);
        if (!lines.length) return undefined;
        return lines.map(c => c.type === 'CommentLine' ? c.value.replace(/^ /, '') : c.value.replace(/^\*?\s*/, '').replace(/\n\s*\*\s?/g, '\n').trim()).join('\n');
    }

    private range<T extends Block>(node: t.Node, block: T): T {
        this.ranges.push({ id: block.id, start: node.start!, end: node.end! });
        return block;
    }

    private code_(s: t.Node): Block {
        // Include the indentation before the first line, so every line dedents by the same amount.
        const lineStart = this.code.lastIndexOf('\n', s.start! - 1) + 1;
        const lead = this.code.slice(lineStart, s.start!);
        const text = /^\s*$/.test(lead) && !/`[^`]*\n[^`]*`/.test(this.src(s)) ? lead + this.src(s) : this.src(s);
        return this.range(s, { kind: 'code', id: newId(), code: text });
    }

    /** Reads a block, forgetting the ranges of the steps inside it when it turns out to be custom code. */
    private attempt<T>(read: () => T | undefined): T | undefined {
        const before = this.ranges.length;
        const block = read();
        if (!block) this.ranges.length = before;
        return block;
    }

    private statement(s: t.Statement): Block | undefined {
        switch (s.type) {
            case 'ExpressionStatement': return this.expressionStatement(s, s.expression);
            case 'VariableDeclaration': return this.declaration(s);
            case 'IfStatement': return this.ifStatement(s);
            case 'SwitchStatement': return this.attempt(() => this.switchStatement(s)) ?? this.code_(s);
            case 'ForOfStatement': {
                const left = s.left.type === 'VariableDeclaration' && s.left.declarations.length === 1 ? s.left.declarations[0].id : undefined;
                if (left?.type !== 'Identifier' || s.await) return this.code_(s);
                const id = newId();
                this.ranges.push({ id, start: s.start!, end: s.end! });
                return { kind: 'forEach', id, item: left.name, list: this.value(s.right), body: this.body(s.body) };
            }
            case 'ForStatement': return this.attempt(() => this.forStatement(s)) ?? this.code_(s);
            case 'WhileStatement': {
                const id = newId();
                this.ranges.push({ id, start: s.start!, end: s.end! });
                return { kind: 'while', id, condition: this.condition(s.test), body: this.body(s.body) };
            }
            case 'BreakStatement': return s.label ? this.code_(s) : this.range(s, { kind: 'break', id: newId() });
            case 'TryStatement': return this.tryStatement(s) ?? this.code_(s);
            case 'ReturnStatement': return this.range(s, { kind: 'return', id: newId(), value: s.argument ? this.value(s.argument) : undefined });
            case 'ThrowStatement': {
                const a = s.argument;
                if (a.type === 'NewExpression' && a.callee.type === 'Identifier' && a.callee.name === 'Error' && a.arguments.length === 1 && a.arguments[0].type !== 'SpreadElement' && a.arguments[0].type !== 'ArgumentPlaceholder')
                    return this.range(s, { kind: 'fail', id: newId(), message: this.value(a.arguments[0] as t.Expression) });
                return this.code_(s);
            }
            case 'EmptyStatement': return undefined;
            default: return this.code_(s);
        }
    }

    private expressionStatement(s: t.Statement, e: t.Expression): Block {
        if (e.type === 'AssignmentExpression' && e.left.type === 'Identifier') {
            const target = e.left.name;
            if (e.operator === '=') return this.assignment(s, target, e.right);
            const op = e.operator.slice(0, -1);
            if (['+', '-', '*', '/'].includes(op)) return this.range(s, { kind: 'set', id: newId(), name: target, value: { t: 'expr', code: `${target} ${op} ${wrap(this.src(e.right))}` } });
            return this.code_(s);
        }
        if (e.type === 'AssignmentExpression' && e.operator === '=' && e.left.type === 'ArrayPattern') {
            const names = this.patternNames(e.left);
            const parallel = names && this.parallel(s, e.right, names);
            if (parallel) return parallel;
            return this.code_(s);
        }
        const value = this.awaitedCall(s, e, undefined);
        if (value) return value;
        if (e.type === 'CallExpression') {
            const name = calleeName(e.callee);
            if (name && /^console\.(log|info|warn|error)$/.test(name)) {
                const args = e.arguments.filter((a): a is t.Expression => a.type !== 'SpreadElement' && a.type !== 'ArgumentPlaceholder');
                if (args.length !== e.arguments.length) return this.code_(s);
                const message: Value = args.length === 1 ? this.value(args[0]) : { t: 'expr', code: args.length ? this.text(args[0].start!, args[args.length - 1].end!) : "''" };
                return this.range(s, { kind: 'log', id: newId(), level: name.split('.')[1] as 'log', message });
            }
            if (name === 'continueAsNew' && e.arguments.every(a => a.type !== 'SpreadElement')) {
                return this.range(s, { kind: 'continueAsNew', id: newId(), args: (e.arguments as t.Expression[]).map(a => this.value(a)) });
            }
        }
        return this.code_(s);
    }

    private assignment(s: t.Statement, name: string, init: t.Expression): Block {
        return this.awaitedCall(s, init, name) ?? this.range(s, { kind: 'set', id: newId(), name, value: this.value(init) });
    }

    private declaration(s: t.VariableDeclaration): Block | undefined {
        if (s.declarations.length !== 1 || s.kind === 'var' || s.declare) return this.code_(s);
        const d = s.declarations[0];
        if (d.id.type === 'Identifier') {
            if (!d.init) {
                const block = this.code_(s) as Block & { hoisted?: string };
                block.hoisted = d.id.name;
                return block;
            }
            return this.assignment(s, d.id.name, d.init);
        }
        if (d.id.type === 'ArrayPattern' && d.init) {
            const names = this.patternNames(d.id);
            const parallel = names && this.parallel(s, d.init, names);
            if (parallel) return parallel;
        }
        return this.code_(s);
    }

    private patternNames(pattern: t.ArrayPattern): (string | undefined)[] | undefined {
        const names: (string | undefined)[] = [];
        for (const el of pattern.elements) {
            if (el === null) names.push(undefined);
            else if (el.type === 'Identifier') names.push(el.name);
            else return undefined;
        }
        return names;
    }

    /** `await f(...)`, `await sleep(...)`, `await waitForEvent(...)`, `await Promise.all([...])`, optionally saved. */
    private awaitedCall(s: t.Statement, e: t.Expression, saveAs: string | undefined): Block | undefined {
        const awaited = e.type === 'AwaitExpression' ? e.argument : undefined;
        const call = awaited ?? e;
        // waitForEvent(...).catch(() => value)
        if (awaited && call.type === 'CallExpression' && call.callee.type === 'MemberExpression' && !call.callee.computed
            && call.callee.property.type === 'Identifier' && call.callee.property.name === 'catch' && call.callee.object.type === 'CallExpression'
            && calleeName(call.callee.object.callee) === 'waitForEvent' && call.arguments.length === 1) {
            const handler = call.arguments[0];
            if (handler.type === 'ArrowFunctionExpression' && handler.params.length === 0 && handler.body.type !== 'BlockStatement') {
                const event = this.eventCall(s, call.callee.object, saveAs);
                if (event?.timeout) {
                    event.onTimeoutMode = 'value';
                    event.timeoutValue = this.value(handler.body);
                    return this.range(s, event);
                }
            }
            return undefined;
        }
        if (call.type !== 'CallExpression') return undefined;
        const name = calleeName(call.callee);
        if (!name) return undefined;
        if (awaited && name === 'sleep' && call.arguments.length === 1 && !saveAs) {
            return this.range(s, { kind: 'wait', id: newId(), duration: this.value(call.arguments[0] as t.Expression) });
        }
        if (awaited && name === 'waitForEvent') {
            const event = this.eventCall(s, call, saveAs);
            if (event) { event.onTimeoutMode = 'fail'; return this.range(s, event); }
            return undefined;
        }
        if (awaited && name === 'Promise.all' && !saveAs) return this.parallel(s, e, []);
        const fn = this.fns.get(name);
        if (!fn || (!!awaited) !== (fn.async !== false)) return undefined;
        const args = this.callArgs(fn, call);
        if (!args) return undefined;
        return this.range(s, { kind: 'call', id: newId(), fn: name, args, saveAs });
    }

    private eventCall(s: t.Statement, call: t.CallExpression, saveAs: string | undefined): EventBlock | undefined {
        const [nameArg, options] = call.arguments;
        if (nameArg?.type !== 'StringLiteral' || call.arguments.length > 2) return undefined;
        let timeout: Value | undefined;
        if (options) {
            if (options.type !== 'ObjectExpression' || options.properties.length !== 1) return undefined;
            const prop = options.properties[0];
            if (prop.type !== 'ObjectProperty' || prop.computed || prop.key.type !== 'Identifier' || prop.key.name !== 'timeout') return undefined;
            timeout = this.value(prop.value as t.Expression);
        }
        let payload: Shape | undefined;
        const typeArg = (call.typeArguments as t.TSTypeParameterInstantiation | null | undefined)?.params[0];
        if (typeArg) payload = this.tsShape(typeArg);
        const jsDoc = (s.leadingComments ?? []).map(c => /^\*\s*@type\s*\{([\s\S]*)\}\s*$/.exec(c.value.trim())?.[1]).find(Boolean);
        if (jsDoc) payload = parseJsDocType(jsDoc);
        return { kind: 'event', id: newId(), event: nameArg.value, saveAs, timeout, payload };
    }

    private callArgs(fn: CatalogFunction, call: t.CallExpression): Record<string, Value | undefined> | undefined {
        const args: Record<string, Value | undefined> = {};
        if (call.arguments.some(a => a.type === 'SpreadElement' || a.type === 'ArgumentPlaceholder')) return undefined;
        const list = call.arguments as t.Expression[];
        if (fn.argStyle === 'object') {
            if (list.length > 1) return undefined;
            if (list.length === 0) return args;
            const o = list[0];
            if (o.type !== 'ObjectExpression') return undefined;
            for (const p of o.properties) {
                if (p.type !== 'ObjectProperty' || p.computed) return undefined;
                const key = p.key.type === 'Identifier' ? p.key.name : p.key.type === 'StringLiteral' ? p.key.value : undefined;
                if (!key || !fn.params.some(x => x.name === key)) return undefined;
                args[key] = this.value(p.value as t.Expression);
            }
            return args;
        }
        if (list.length > fn.params.length) return undefined;
        list.forEach((a, i) => {
            if (!(a.type === 'Identifier' && a.name === 'undefined')) args[fn.params[i].name] = this.value(a);
        });
        return args;
    }

    private parallel(s: t.Statement, e: t.Expression, names: (string | undefined)[]): Block | undefined {
        return this.attempt(() => this.readParallel(s, e, names));
    }

    private readParallel(s: t.Statement, e: t.Expression, names: (string | undefined)[]): Block | undefined {
        if (e.type !== 'AwaitExpression' || e.argument.type !== 'CallExpression' || calleeName(e.argument.callee) !== 'Promise.all') return undefined;
        const arr = e.argument.arguments[0];
        if (e.argument.arguments.length !== 1 || arr.type !== 'ArrayExpression') return undefined;
        const branches: { id: string; body: Block[] }[] = [];
        for (let i = 0; i < arr.elements.length; i++) {
            const el = arr.elements[i];
            if (!el || el.type === 'SpreadElement') return undefined;
            // (async () => { ... })()
            if (el.type === 'CallExpression' && el.arguments.length === 0 && el.callee.type === 'ArrowFunctionExpression' && el.callee.async && el.callee.params.length === 0 && el.callee.body.type === 'BlockStatement') {
                if (names[i]) return undefined;
                branches.push({ id: newId('p'), body: this.list(el.callee.body.body) });
                continue;
            }
            if (el.type !== 'CallExpression') return undefined;
            const name = calleeName(el.callee);
            const fn = name ? this.fns.get(name) : undefined;
            const args = fn && this.callArgs(fn, el);
            if (!fn || !args || fn.async === false) return undefined;
            const id = newId();
            this.ranges.push({ id, start: el.start!, end: el.end! });
            branches.push({ id: newId('p'), body: [{ kind: 'call', id, fn: name!, args, saveAs: names[i] }] });
        }
        if (names.length > branches.length) return undefined;
        return this.range(s, { kind: 'parallel', id: newId(), branches });
    }

    private ifStatement(s: t.IfStatement): Block {
        const id = newId();
        this.ranges.push({ id, start: s.start!, end: s.end! });
        const otherwise = s.alternate ? (s.alternate.type === 'IfStatement' ? [this.ifStatement(s.alternate)] : this.body(s.alternate)) : [];
        return { kind: 'if', id, condition: this.condition(s.test), then: this.body(s.consequent), else: otherwise };
    }

    private switchStatement(s: t.SwitchStatement): Block | undefined {
        const id = newId();
        const cases: { id: string; values: Value[]; body: Block[] }[] = [];
        let otherwise: Block[] = [];
        let values: Value[] = [];
        for (let i = 0; i < s.cases.length; i++) {
            const c = s.cases[i];
            if (!c.test) {
                if (i !== s.cases.length - 1 || values.length) return undefined;
                otherwise = this.caseBody(c.consequent, true) ?? [];
                continue;
            }
            values.push(this.value(c.test));
            if (!c.consequent.length) continue;
            const body = this.caseBody(c.consequent, false);
            if (!body) return undefined;
            cases.push({ id: newId('c'), values, body });
            values = [];
        }
        if (values.length) return undefined;
        this.ranges.push({ id, start: s.start!, end: s.end! });
        return { kind: 'switch', id, subject: this.value(s.discriminant), cases, otherwise };
    }

    /** A case's statements without the closing break. Undefined if it falls through. */
    private caseBody(statements: t.Statement[], last: boolean): Block[] | undefined {
        let list = statements;
        if (list.length >= 1 && list[0].type === 'BlockStatement' && (list.length === 1 || (list.length === 2 && list[1].type === 'BreakStatement' && !list[1].label))) {
            const inner = list[0].body;
            list = list.length === 2 ? [...inner, list[1]] : inner;
        }
        const end = list[list.length - 1];
        if (end?.type === 'BreakStatement' && !end.label) return this.list(list.slice(0, -1));
        if (last || end?.type === 'ReturnStatement' || end?.type === 'ThrowStatement') return this.list(list);
        if (end?.type === 'ExpressionStatement' && end.expression.type === 'CallExpression' && calleeName(end.expression.callee) === 'continueAsNew') return this.list(list);
        return undefined;
    }

    private forStatement(s: t.ForStatement): Block | undefined {
        // for (let i = 1; i <= N; i++)
        const init = s.init;
        if (init?.type !== 'VariableDeclaration' || init.declarations.length !== 1) return undefined;
        const d = init.declarations[0];
        if (d.id.type !== 'Identifier' || d.init?.type !== 'NumericLiteral' || d.init.value !== 1) return undefined;
        const counter = d.id.name;
        if (s.test?.type !== 'BinaryExpression' || s.test.operator !== '<=' || s.test.left.type !== 'Identifier' || s.test.left.name !== counter) return undefined;
        const u = s.update;
        if (u?.type !== 'UpdateExpression' || u.operator !== '++' || u.argument.type !== 'Identifier' || u.argument.name !== counter) return undefined;
        const id = newId();
        this.ranges.push({ id, start: s.start!, end: s.end! });
        return { kind: 'repeat', id, counter, times: this.value(s.test.right as t.Expression), body: this.body(s.body) };
    }

    private tryStatement(s: t.TryStatement): Block | undefined {
        if (s.finalizer || !s.handler || s.handler.param?.type !== 'Identifier') return undefined;
        const errorName = s.handler.param.name;
        const [first, ...rest] = s.block.body;
        const [guard, ...handlerRest] = s.handler.body.body;
        // try { const x = await waitForEvent(name, { timeout }); ... } catch (e) { if (e.name !== 'TimeoutError') throw e; ... }
        if (first && guard && isTimeoutGuard(guard, errorName) && !handlerRest.some(n => codeNames(this.src(n)).includes(errorName))) {
            let event: EventBlock | undefined;
            if (first.type === 'VariableDeclaration' && first.declarations.length === 1 && first.declarations[0].id.type === 'Identifier' && first.declarations[0].init) {
                const init = first.declarations[0].init;
                if (init.type === 'AwaitExpression' && init.argument.type === 'CallExpression' && calleeName(init.argument.callee) === 'waitForEvent')
                    event = this.eventCall(first, init.argument, first.declarations[0].id.name);
            } else if (first.type === 'ExpressionStatement' && first.expression.type === 'AwaitExpression' && first.expression.argument.type === 'CallExpression' && calleeName(first.expression.argument.callee) === 'waitForEvent') {
                event = this.eventCall(first, first.expression.argument, undefined);
            } else if (first.type === 'ExpressionStatement' && first.expression.type === 'AssignmentExpression' && first.expression.operator === '=' && first.expression.left.type === 'Identifier'
                && first.expression.right.type === 'AwaitExpression' && first.expression.right.argument.type === 'CallExpression' && calleeName(first.expression.right.argument.callee) === 'waitForEvent') {
                // reply = await waitForEvent(...), when the reply is declared above the try
                event = this.eventCall(first, first.expression.right.argument, first.expression.left.name);
            }
            if (event?.timeout) {
                event.onTimeoutMode = 'branch';
                this.ranges.push({ id: event.id, start: s.start!, end: s.end! });
                event.received = this.list(rest);
                event.onTimeout = this.list(handlerRest);
                return event;
            }
        }
        const id = newId();
        this.ranges.push({ id, start: s.start!, end: s.end! });
        return { kind: 'try', id, body: this.list(s.block.body), errorName, handler: this.list(s.handler.body.body) };
    }

    // ---- Values and conditions ----

    value(e: t.Expression | t.Node): Value {
        switch (e.type) {
            case 'StringLiteral': return { t: 'text', parts: e.value ? [e.value] : [] };
            case 'TemplateLiteral': {
                const parts: TextPart[] = [];
                e.quasis.forEach((q, i) => {
                    const cooked = q.value.cooked ?? q.value.raw;
                    if (cooked) parts.push(cooked);
                    if (i < e.expressions.length) parts.push({ expr: this.src(e.expressions[i]) });
                });
                return { t: 'text', parts };
            }
            case 'NumericLiteral': return { t: 'number', v: e.value };
            case 'UnaryExpression':
                if (e.operator === '-' && e.argument.type === 'NumericLiteral') return { t: 'number', v: -e.argument.value };
                break;
            case 'BooleanLiteral': return { t: 'bool', v: e.value };
            case 'NullLiteral': return { t: 'null' };
            case 'Identifier':
                if (e.name === 'undefined') break;
                return { t: 'ref', path: e.name };
            case 'MemberExpression': {
                const path = this.src(e);
                if (/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*|\[\d+\])*$/.test(path)) return { t: 'ref', path };
                break;
            }
            case 'ArrayExpression':
                if (e.elements.every(x => x && x.type !== 'SpreadElement')) return { t: 'list', items: (e.elements as t.Expression[]).map(x => this.value(x)) };
                break;
            case 'ObjectExpression': {
                const entries: { key: string; value: Value }[] = [];
                for (const p of e.properties) {
                    if (p.type !== 'ObjectProperty' || p.computed) return { t: 'expr', code: this.src(e) };
                    const key = p.key.type === 'Identifier' ? p.key.name : p.key.type === 'StringLiteral' ? p.key.value : undefined;
                    if (key === undefined) return { t: 'expr', code: this.src(e) };
                    entries.push({ key, value: this.value(p.value) });
                }
                return { t: 'object', entries };
            }
        }
        return { t: 'expr', code: this.src(e) };
    }

    condition(e: t.Expression): Condition {
        const flat = (node: t.Expression, op: '&&' | '||'): t.Expression[] =>
            node.type === 'LogicalExpression' && node.operator === op ? [...flat(node.left, op), ...flat(node.right, op)] : [node];
        const op = e.type === 'LogicalExpression' && (e.operator === '&&' || e.operator === '||') ? e.operator : '&&';
        const parts = flat(e, op);
        const rules: Rule[] = [];
        for (const p of parts) {
            const rule = this.rule(p);
            if (!rule) return { t: 'expr', code: this.src(e) };
            rules.push(rule);
        }
        return { t: 'rules', join: op === '&&' ? 'and' : 'or', rules };
    }

    private rule(e: t.Expression): Rule | undefined {
        const ops: Record<string, Rule['op']> = { '===': 'eq', '!==': 'neq', '>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte' };
        if (e.type === 'BinaryExpression' && ops[e.operator] && e.left.type !== 'PrivateName') return { left: this.value(e.left), op: ops[e.operator], right: this.value(e.right) };
        const method = (node: t.Expression) => node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed && node.callee.property.type === 'Identifier'
            && node.arguments.length === 1 && node.arguments[0].type !== 'SpreadElement' && node.arguments[0].type !== 'ArgumentPlaceholder'
            ? { name: node.callee.property.name, target: node.callee.object, arg: node.arguments[0] as t.Expression } : undefined;
        const m = method(e);
        if (m && ['includes', 'startsWith', 'endsWith'].includes(m.name)) {
            return { left: this.value(m.target), op: m.name === 'includes' ? 'contains' : m.name as Rule['op'], right: this.value(m.arg) };
        }
        if (e.type === 'UnaryExpression' && e.operator === '!') {
            const inner = method(e.argument);
            if (inner?.name === 'includes') return { left: this.value(inner.target), op: 'notContains', right: this.value(inner.arg) };
            if (e.argument.type === 'Identifier' || e.argument.type === 'MemberExpression' || e.argument.type === 'AwaitExpression' || e.argument.type === 'CallExpression')
                return { left: this.value(e.argument), op: 'falsy' };
            return undefined;
        }
        if (e.type === 'Identifier' || e.type === 'MemberExpression' || e.type === 'AwaitExpression' || e.type === 'CallExpression') return { left: this.value(e), op: 'truthy' };
        return undefined;
    }
}

function wrap(code: string) {
    return /^[\w$.'"`]+$/.test(code) ? code : `(${code})`;
}

function calleeName(callee: t.Node): string | undefined {
    if (callee.type === 'Identifier') return callee.name;
    if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
        const object = calleeName(callee.object);
        return object ? `${object}.${callee.property.name}` : undefined;
    }
    return undefined;
}

function isTimeoutGuard(s: t.Statement, errorName: string): boolean {
    // if (e.name !== 'TimeoutError') throw e;
    if (s.type !== 'IfStatement' || s.alternate) return false;
    const test = s.test;
    if (test.type !== 'BinaryExpression' || (test.operator !== '!==' && test.operator !== '!=')) return false;
    const left = test.left;
    if (left.type !== 'MemberExpression' || left.object.type !== 'Identifier' || left.object.name !== errorName || left.property.type !== 'Identifier' || left.property.name !== 'name') return false;
    if (test.right.type !== 'StringLiteral' || test.right.value !== 'TimeoutError') return false;
    const body = s.consequent.type === 'BlockStatement' && s.consequent.body.length === 1 ? s.consequent.body[0] : s.consequent;
    return body.type === 'ThrowStatement' && body.argument.type === 'Identifier' && body.argument.name === errorName;
}

/**
 * `let x;` declarations the designer adds itself: dropped when a step saves to the name and writing the
 * code again puts it back in the same loop. Anywhere else it would keep, or lose, the last round's value.
 */
function dropHoisted(doc: Doc) {
    const saved = new Set<string>();
    walk(doc.body, b => {
        if ((b.kind === 'call' || b.kind === 'event') && b.saveAs) saved.add(b.saveAs);
        if (b.kind === 'set') saved.add(b.name);
    });
    const dropped: { list: Block[]; original: Block[]; loops: string; block: Block; name: string }[] = [];
    const loopsOf = new Map<string, string>();
    const visit = (list: Block[], loops: string) => {
        const original = [...list];
        for (const b of original as (Block & { hoisted?: string })[]) {
            loopsOf.set(b.id, loops);
            const name = b.kind === 'code' ? b.hoisted : undefined;
            delete b.hoisted;
            if (name && saved.has(name) && !b.note) { dropped.push({ list, original, loops, block: b, name }); list.splice(list.indexOf(b), 1); }
            const inner = b.kind === 'forEach' || b.kind === 'repeat' || b.kind === 'while' ? `${loops}/${b.id}` : loops;
            for (const l of childLists(b)) visit(l.blocks, inner);
        }
    };
    visit(doc.body, '');
    if (!dropped.length) return;

    const plan = planDeclarations(doc);
    const declaredIn = new Map<string, string>();
    for (const key of plan.declareAt.keys()) declaredIn.set(key.slice(key.indexOf(':') + 1), loopsOf.get(key.slice(0, key.indexOf(':')))!);
    for (const [id, names] of plan.hoistBefore) for (const { name } of names) declaredIn.set(name, loopsOf.get(id)!);
    const gone = new Set(dropped.filter(d => declaredIn.get(d.name) === d.loops).map(d => d.block));
    for (const d of dropped) if (!gone.has(d.block)) d.list.splice(0, d.list.length, ...d.original.filter(b => !gone.has(b)));
}

/** The type in `@param {type} name` (or `[name=default]`), with nested braces. */
function jsDocParamType(jsDoc: string, name: string): string | undefined {
    const text = jsDoc.replace(/\n\s*\*/g, ' ');
    for (const m of text.matchAll(/@param\s*\{/g)) {
        let depth = 1;
        let i = m.index! + m[0].length;
        const start = i;
        for (; i < text.length && depth > 0; i++) {
            if (text[i] === '{') depth++;
            else if (text[i] === '}') depth--;
        }
        const type = text.slice(start, i - 1);
        const rest = /^\s*\[?([A-Za-z_$][\w$]*)/.exec(text.slice(i));
        if (rest?.[1] === name) return type;
    }
    return undefined;
}

/** A small reader for JSDoc types: `string`, `number[]`, `Array<T>`, `{ a: string, b?: number }`, `*`. */
export function parseJsDocType(text: string): Shape {
    const tokens = text.match(/[A-Za-z_$][\w$]*|\*|\[\]|[{}<>:,;?|()]|'[^']*'|"[^"]*"/g) ?? [];
    let i = 0;
    const peek = () => tokens[i];
    const next = () => tokens[i++];
    const type = (): Shape => {
        let shape = primary();
        while (peek() === '[]') { next(); shape = { type: 'array', of: shape }; }
        if (peek() === '|') { while (peek() === '|') { next(); primary(); } return { type: 'any' }; }
        return shape;
    };
    const primary = (): Shape => {
        const tok = next();
        if (tok === '{') {
            const fields: Field[] = [];
            while (peek() && peek() !== '}') {
                let name = next()!;
                if (/^['"]/.test(name)) name = name.slice(1, -1);
                const optional = peek() === '?' ? (next(), true) : undefined;
                let shape: Shape = ANY;
                if (peek() === ':') { next(); shape = type(); }
                fields.push({ name, shape, optional });
                if (peek() === ',' || peek() === ';') next();
            }
            next();
            return { type: 'object', fields };
        }
        if (tok === '(') { const s = type(); next(); return s; }
        if (tok === 'Array' && peek() === '<') { next(); const of = type(); next(); return { type: 'array', of }; }
        if (tok === 'string' || tok === 'number' || tok === 'boolean' || tok === 'null') return { type: tok };
        if (tok === 'String') return { type: 'string' };
        if (tok === 'Number') return { type: 'number' };
        if (tok === 'Boolean') return { type: 'boolean' };
        if (peek() === '<') { let depth = 0; do { const x = next(); if (x === '<') depth++; if (x === '>') depth--; } while (depth > 0 && peek()); }
        return ANY;
    };
    try { return type(); } catch { return ANY; }
}
