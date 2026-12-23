// A TypeScript design as a JavaScript one: takes the types out of the code people wrote themselves.
// Inputs and event data have shapes, which become JSDoc comments when the code is generated.
import { parse } from '@babel/parser';
import { walk, type Doc } from './model';
import { stripTypes } from './strip-types';

export function toJavaScript(from: Doc): Doc {
    const doc: Doc = { ...structuredClone(from), language: 'javascript' };
    const gone = declaredTypes(doc.prelude);
    if (doc.prelude) doc.prelude = strip(doc.prelude, '', '').trim() || undefined;
    delete doc.returns;
    // A type that isn't there anymore can't be named in a comment either.
    const known = (type: string | undefined) => type !== undefined && ![...gone].some(name => new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(type));
    for (const p of doc.params) if (!known(p.type)) delete p.type;
    walk(doc.body, b => {
        if ((b.kind === 'call' || b.kind === 'event' || b.kind === 'set') && !known(b.type)) delete b.type;
        if (b.kind === 'event' && !known(b.payloadType)) delete b.payloadType;
        if (b.kind === 'code') b.code = strip(b.code, 'async function f() { for (;;) {', '\n} }');
    });
    stripExpressions(doc.params);
    stripExpressions(doc.body);
    return doc;
}

/** Without its types, or as it was when it can't be read. The code around it makes `await`, `return` and `break` valid. */
function strip(code: string, before: string, after: string): string {
    try {
        const out = stripTypes(before + code + after, { remove: true });
        return out.slice(before.length, out.length - after.length);
    } catch { return code; }
}

/** Formulas, wherever they are in a step: `{ t: 'expr', code }`, `{ expr }` inside text, and default values. */
function stripExpressions(node: unknown) {
    if (Array.isArray(node)) { node.forEach(stripExpressions); return; }
    if (!node || typeof node !== 'object') return;
    const o = node as Record<string, unknown>;
    for (const key of Object.keys(o)) {
        const value = o[key];
        if (typeof value !== 'string') stripExpressions(value);
        else if (key === 'expr' || key === 'defaultCode' || (key === 'code' && o.t === 'expr')) o[key] = strip(value, 'async () => (', '\n)');
    }
}

function declaredTypes(code: string | undefined): Set<string> {
    const names = new Set<string>();
    if (!code) return names;
    try {
        for (const s of parse(code, { sourceType: 'unambiguous', plugins: ['typescript'] }).program.body) {
            const d = s.type === 'ExportNamedDeclaration' ? s.declaration : s;
            if (d?.type === 'TSInterfaceDeclaration' || d?.type === 'TSTypeAliasDeclaration') names.add(d.id.name);
        }
    } catch { /* not readable: nothing is removed from it either */ }
    return names;
}
