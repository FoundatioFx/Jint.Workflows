// What names a piece of code reads, assigns and declares, worked out from its syntax tree. Code
// someone is still typing doesn't parse, so there is a rough text-based reading to fall back on.
import { parse, parseExpression, type ParserOptions } from '@babel/parser';
import type * as t from '@babel/types';

export interface Names {
    /** Names from outside the code that it uses. */
    reads: string[];
    /** Names from outside the code that it assigns to. */
    assigns: string[];
    /** Names it declares for the code after it: `let a = 1, { b } = x`, `function f() {}`. */
    declares: string[];
    /** The ones among those that can be assigned later (`let` and `var`). */
    mutable: string[];
}

const OPTIONS: ParserOptions = {
    sourceType: 'module', plugins: ['typescript'], allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true, errorRecovery: true,
};

const cache = new Map<string, Names>();

export function namesIn(code: string): Names {
    const known = cache.get(code);
    if (known) return known;
    const names = read(code);
    if (cache.size > 2000) cache.clear();
    cache.set(code, names);
    return names;
}

export const codeNames = (code: string) => namesIn(code).reads;
export const assignedNames = (code: string) => namesIn(code).assigns;
export const declaredNames = (code: string | undefined) => code ? namesIn(code).declares : [];

function read(code: string): Names {
    // As an expression first: `{ a: b }` is an object where a value goes, not a block.
    try {
        const e = parseExpression(code, { ...OPTIONS, errorRecovery: false });
        // `function f() {}` or `class A {}` alone is a declaration. In parentheses it's a value.
        const declaration = (e.type === 'FunctionExpression' || e.type === 'ClassExpression') && e.id && !e.extra?.parenthesized;
        if (!declaration) return analyze([e]);
    } catch { /* statements, then */ }
    try { return analyze(parse(code, OPTIONS).program.body); } catch { return guess(code); }
}

/** One declared name, and every place that means it. */
export interface Binding {
    name: string;
    scope: Scope;
    nodes: Set<t.Identifier>;
    /** Declared alone with a value, `const x = 1`: it can't be read before it's set. */
    simple: boolean;
    mutable: boolean;
}

export class Scope {
    readonly names = new Map<string, Binding>();
    readonly parent?: Scope;
    /** The block, function, loop or handler it belongs to. Missing for the top level. */
    readonly node?: t.Node;
    readonly kind: 'block' | 'function' | 'head';
    constructor(parent?: Scope, node?: t.Node, kind: 'block' | 'function' | 'head' = 'block') { this.parent = parent; this.node = node; this.kind = kind; }
    find(name: string): Binding | undefined { return this.names.get(name) ?? this.parent?.find(name); }
    /** Whether the name is declared here or around here, noting that `node` means it. */
    has(node: t.Identifier): boolean {
        const binding = this.find(node.name);
        binding?.nodes.add(node);
        return !!binding;
    }
    declare(name: string, node?: t.Identifier, simple = false, mutable = false) {
        let binding = this.names.get(name);
        if (!binding) this.names.set(name, binding = { name, scope: this, nodes: new Set(), simple, mutable });
        if (node) binding.nodes.add(node);
    }
}

/** Every name a program declares, with its scope and its uses. */
export function bindingsIn(program: t.Node[]): Binding[] {
    const scopes = new Set<Scope>();
    analyze(program, scopes);
    return [...scopes].flatMap(s => [...s.names.values()]);
}

function analyze(nodes: t.Node[], scopes?: Set<Scope>): Names {
    const reads = new Set<string>();
    const assigns = new Set<string>();
    const scoped = (parent?: Scope, node?: t.Node, kind?: Scope['kind']) => { const s = new Scope(parent, node, kind); scopes?.add(s); return s; };
    const top = scoped();
    declareIn(nodes, top);
    hoistVars(nodes, top);
    const mutable = new Set<string>();
    for (const n of nodes) if (n.type === 'VariableDeclaration' && (n.kind === 'let' || n.kind === 'var')) for (const d of n.declarations) for (const id of bound(d.id)) mutable.add(id.name);

    /** What's on the left of an assignment: names it writes, and expressions inside it. */
    const target = (node: t.Node | null | undefined, scope: Scope) => {
        if (!node) return;
        switch (node.type) {
            case 'Identifier': if (!scope.has(node)) assigns.add(node.name); return;
            case 'ArrayPattern': node.elements.forEach(e => target(e, scope)); return;
            case 'ObjectPattern': for (const p of node.properties) { if (p.type === 'RestElement') target(p.argument, scope); else { if (p.computed) visit(p.key, scope); target(p.value, scope); } } return;
            case 'AssignmentPattern': target(node.left, scope); visit(node.right, scope); return;
            case 'RestElement': target(node.argument, scope); return;
            default: visit(node, scope);
        }
    };
    /** Default values and computed keys inside a declared pattern: the names themselves are declarations. */
    const pattern = (node: t.Node | null | undefined, scope: Scope) => {
        if (!node) return;
        switch (node.type) {
            case 'ArrayPattern': node.elements.forEach(e => pattern(e, scope)); return;
            case 'ObjectPattern': for (const p of node.properties) { if (p.type === 'RestElement') continue; if (p.computed) visit(p.key, scope); pattern(p.value, scope); } return;
            case 'AssignmentPattern': pattern(node.left, scope); visit(node.right, scope); return;
        }
    };
    const block = (node: t.BlockStatement | t.StaticBlock, parent: Scope) => {
        const { body } = node;
        const scope = scoped(parent, node);
        declareIn(body, scope);
        body.forEach(s => visit(s, scope));
    };
    const fn = (node: t.Function, parent: Scope) => {
        const scope = scoped(parent, node, 'function');
        if (node.type === 'FunctionExpression' && node.id) scope.declare(node.id.name, node.id);
        if (node.type !== 'ArrowFunctionExpression') scope.declare('arguments');
        for (const p of node.params) for (const id of bound(p)) scope.declare(id.name, id);
        for (const p of node.params) pattern(p, scope);
        if (node.body.type === 'BlockStatement') { hoistVars(node.body.body, scope); block(node.body, scope); }
        else visit(node.body, scope);
    };
    const visit = (node: t.Node | null | undefined, scope: Scope): void => {
        if (!node || typeof node.type !== 'string') return;
        // Types aren't read when the code runs; only the value inside `x as T` and friends is.
        if (node.type.startsWith('TS')) { visit((node as { expression?: t.Node }).expression, scope); return; }
        switch (node.type) {
            case 'Identifier': if (!scope.has(node)) reads.add(node.name); return;
            case 'MemberExpression': case 'OptionalMemberExpression': visit(node.object, scope); if (node.computed) visit(node.property, scope); return;
            case 'ObjectProperty': if (node.computed) visit(node.key, scope); visit(node.value, scope); return;
            case 'ObjectMethod': case 'ClassMethod': case 'ClassPrivateMethod':
                if (node.type !== 'ClassPrivateMethod' && node.computed) visit(node.key, scope);
                fn(node, scope);
                return;
            case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': fn(node, scope); return;
            case 'ClassDeclaration': case 'ClassExpression': {
                const inner = scoped(scope, node, 'function');
                if (node.id) inner.declare(node.id.name, node.id);
                visit(node.superClass, scope);
                visit(node.body, inner);
                return;
            }
            case 'ClassProperty': if (node.computed) visit(node.key, scope); visit(node.value, scope); return;
            case 'ClassPrivateProperty': visit(node.value, scope); return;
            case 'VariableDeclaration': for (const d of node.declarations) { pattern(d.id, scope); visit(d.init, scope); } return;
            case 'AssignmentExpression':
                target(node.left, scope);
                if (node.operator !== '=') visit(node.left, scope);
                visit(node.right, scope);
                return;
            case 'UpdateExpression': target(node.argument, scope); visit(node.argument, scope); return;
            case 'BlockStatement': case 'StaticBlock': block(node, scope); return;
            case 'SwitchStatement': {
                visit(node.discriminant, scope);
                const inner = scoped(scope, node);
                declareIn(node.cases.flatMap(c => c.consequent), inner);
                for (const c of node.cases) { visit(c.test, inner); c.consequent.forEach(s => visit(s, inner)); }
                return;
            }
            case 'ForStatement': {
                const inner = scoped(scope, node, 'head');
                if (node.init) declareIn([node.init], inner);
                visit(node.init, inner); visit(node.test, inner); visit(node.update, inner); visit(node.body, inner);
                return;
            }
            case 'ForOfStatement': case 'ForInStatement': {
                const inner = scoped(scope, node, 'head');
                if (node.left.type === 'VariableDeclaration') { declareIn([node.left], inner); visit(node.left, inner); } else target(node.left, scope);
                visit(node.right, scope); visit(node.body, inner);
                return;
            }
            case 'CatchClause': {
                const inner = scoped(scope, node, 'head');
                if (node.param) { for (const id of bound(node.param)) inner.declare(id.name, id); pattern(node.param, inner); }
                visit(node.body, inner);
                return;
            }
            case 'LabeledStatement': visit(node.body, scope); return;
            case 'BreakStatement': case 'ContinueStatement': case 'ImportDeclaration': case 'MetaProperty': return;
        }
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'extra' || key === 'errors' || key.endsWith('Comments')) continue;
            const value = (node as unknown as Record<string, unknown>)[key];
            if (Array.isArray(value)) for (const v of value) visit(v as t.Node, scope);
            else if (value && typeof value === 'object' && 'type' in value) visit(value as t.Node, scope);
        }
    };
    nodes.forEach(n => visit(n, top));
    return { reads: [...reads], assigns: [...assigns], declares: [...top.names.keys()], mutable: [...mutable] };
}

/** The names a pattern binds: `{ a, b: [c] }` binds a and c. */
function bound(node: t.Node | null | undefined): t.Identifier[] {
    if (!node) return [];
    switch (node.type) {
        case 'Identifier': return [node];
        case 'ArrayPattern': return node.elements.flatMap(bound);
        case 'ObjectPattern': return node.properties.flatMap(p => p.type === 'RestElement' ? bound(p.argument) : bound(p.value));
        case 'AssignmentPattern': return bound(node.left);
        case 'RestElement': return bound(node.argument);
        case 'TSParameterProperty': return bound(node.parameter);
        default: return [];
    }
}

/** Adds what a list of statements declares directly. */
function declareIn(nodes: t.Node[], scope: Scope) {
    for (const outer of nodes) {
        const n = (outer.type === 'ExportNamedDeclaration' || outer.type === 'ExportDefaultDeclaration') && outer.declaration ? outer.declaration : outer;
        if (n.type === 'VariableDeclaration') {
            const simple = n.kind !== 'var' && n.declarations.length === 1 && !!n.declarations[0].init && n.declarations[0].id.type === 'Identifier';
            for (const d of n.declarations) for (const id of bound(d.id)) scope.declare(id.name, id, simple, n.kind === 'let' || n.kind === 'var');
        }
        else if ((n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration') && n.id) scope.declare(n.id.name, n.id);
        else if (n.type === 'ImportDeclaration') for (const s of n.specifiers) scope.declare(s.local.name, s.local);
    }
}

/** `var` belongs to the whole function, however deep in blocks it is. */
function hoistVars(nodes: (t.Node | null | undefined)[], scope: Scope) {
    for (const n of nodes) {
        if (!n || typeof n.type !== 'string' || /Function|^Class|Method$/.test(n.type)) continue;
        if (n.type === 'VariableDeclaration') { if (n.kind === 'var') declareIn([n], scope); continue; }
        if (!/Statement$|^SwitchCase$|^CatchClause$/.test(n.type)) continue;
        for (const value of Object.values(n)) {
            if (Array.isArray(value)) hoistVars(value as t.Node[], scope);
            else if (value && typeof value === 'object' && 'type' in value) hoistVars([value as t.Node], scope);
        }
    }
}

/** A rough reading of code that doesn't parse (yet): skips property names, strings and comments. */
function guess(code: string): Names {
    const stripped = code
        .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g, '""')
        .replace(/`(?:\\.|\$\{([^}]*)\}|[^`\\])*`/g, m => ' ' + [...m.matchAll(/\$\{([^}]*)\}/g)].map(x => x[1]).join(' ') + ' ')
        .replace(/\/\/.*$/gm, '')
        .replace(/\/\*[\s\S]*?\*\//g, '');
    const reads = new Set<string>();
    const local = new Set<string>();
    for (const m of stripped.matchAll(/(?:\(([^()]*)\)|([A-Za-z_$][\w$]*))\s*=>/g))
        for (const n of (m[1] ?? m[2]).matchAll(/[A-Za-z_$][\w$]*/g)) local.add(n[0]);
    const declares = new Set([...stripped.matchAll(/\b(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g)].map(m => m[1]));
    for (const m of stripped.matchAll(/(?<![\w$]|(?<!\.\.)\.)([A-Za-z_$][\w$]*)/g)) {
        const after = stripped.slice(m.index! + m[0].length);
        if (/^\s*:(?!:)/.test(after) && /[{,]\s*$/.test(stripped.slice(0, m.index))) continue; // object key
        if (!local.has(m[1]) && !declares.has(m[1])) reads.add(m[1]);
    }
    const assigns = new Set<string>();
    for (const m of stripped.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*(?:\*\*|<<|>>>?|\?\?|&&|\|\||[-+*/%&|^])?=(?![=>])/g)) if (!declares.has(m[1])) assigns.add(m[1]);
    return { reads: [...reads], assigns: [...assigns], declares: [...declares], mutable: [...declares] };
}
