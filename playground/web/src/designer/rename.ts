// A design has one set of names, but code can use a name again in an inner block for another value.
// Those get a name of their own when the code is read, so each keeps its value.
import type * as t from '@babel/types';
import { bindingsIn, type Binding, type Scope } from './names';

export interface Rename {
    /** Where the name is in the code, and what to write there. */
    start: number;
    end: number;
    text: string;
    /** Where the name counts. Code that holds all of it can stay as it is. */
    scope: t.Node;
}

/** Gives values that would share a name in the design their own. Changes the syntax tree, and says what to change in the code. */
export function separateNames(program: t.Statement[], main: t.FunctionDeclaration, code: string): Rename[] {
    const { branches, shorthand } = look(program);
    const bindings = bindingsIn(program);
    const taken = new Set(code.match(/[A-Za-z_$][\w$]*/g) ?? []);
    const renames: Rename[] = [];
    const rename = (b: Binding) => {
        let to = `${b.name}2`;
        for (let i = 3; taken.has(to); i++) to = `${b.name}${i}`;
        taken.add(to);
        for (const node of b.nodes) {
            // `{ x }` becomes `{ x: x2 }`.
            renames.push({ start: node.start!, end: node.start! + b.name.length, text: shorthand.has(node) ? `${b.name}: ${to}` : to, scope: b.scope.node! });
            node.name = to;
        }
    };

    const kept = new Map<string, { binding: Binding; branches: Map<t.Node, t.Node> }[]>();
    for (const b of bindings) {
        // Loop variables and caught errors only count inside their block in a design too.
        const inBranches = b.scope.kind === 'block' ? branchesAround(b.scope, main, branches) : undefined;
        if (!inBranches) continue;
        const outer = b.scope.parent?.find(b.name);
        // main's own values can share a name with setup code's constants: all of main means main's.
        const allOfMain = b.scope.node === main.body && outer && !outer.scope.node && !outer.mutable;
        if (outer && !allOfMain) { rename(b); continue; }
        // Side by side, one value can take over the other's place, unless it could be read before it's
        // set, custom code declares it, or both exist at once in parallel branches.
        const same = kept.get(b.name) ?? kept.set(b.name, []).get(b.name)!;
        const clash = same.some(o => !o.binding.simple || !b.simple || [...inBranches].some(([group, branch]) => o.branches.has(group) && o.branches.get(group) !== branch));
        if (clash) rename(b);
        else same.push({ binding: b, branches: inBranches });
    }
    return renames;
}

/** The parallel branches around a scope (group -> branch), or undefined if it's not one the designer draws: inside another function, say. */
function branchesAround(scope: Scope, main: t.FunctionDeclaration, branches: Map<t.Node, t.Node>): Map<t.Node, t.Node> | undefined {
    const found = new Map<t.Node, t.Node>();
    for (let s: Scope | undefined = scope; s; s = s.parent) {
        if (s.node === main.body) return found;
        if (s.kind !== 'function') continue;
        const group = s.node && branches.get(s.node);
        if (!group) return undefined;
        found.set(group, s.node!);
    }
    return undefined;
}

/** Finds the branches of `Promise.all([(async () => {...})()])`, and the names written as `{ x }`. */
function look(program: t.Node[]) {
    const branches = new Map<t.Node, t.Node>();
    const shorthand = new Set<t.Node>();
    const visit = (value: unknown) => {
        if (Array.isArray(value)) { value.forEach(visit); return; }
        if (!value || typeof (value as t.Node).type !== 'string') return;
        const node = value as t.Node;
        if (node.type === 'ObjectProperty' && node.shorthand) shorthand.add(node.value.type === 'AssignmentPattern' ? node.value.left : node.value);
        if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && node.callee.object.type === 'Identifier' && node.callee.object.name === 'Promise'
            && node.callee.property.type === 'Identifier' && node.callee.property.name === 'all' && node.arguments[0]?.type === 'ArrayExpression') {
            for (const el of node.arguments[0].elements) if (el?.type === 'CallExpression' && el.callee.type === 'ArrowFunctionExpression') branches.set(el.callee, node);
        }
        for (const [key, child] of Object.entries(node)) if (key !== 'loc' && key !== 'extra' && !key.endsWith('Comments')) visit(child);
    };
    visit(program);
    return { branches, shorthand };
}
