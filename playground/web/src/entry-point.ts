/**
 * What the engine should call: `main`, or `default` when that's the only name a module exports it under,
 * as in `export default async function main`. The parser is only loaded for code that might do that.
 */
export async function entryPointOf(script: string): Promise<string> {
    if (!/\bexport\b/.test(script) || !/\bdefault\b/.test(script)) return 'main';
    try {
        const { parse } = await import('@babel/parser');
        const names = new Set<string>();
        for (const s of parse(script, { sourceType: 'unambiguous' }).program.body) {
            if (s.type === 'ExportDefaultDeclaration') names.add('default');
            if (s.type !== 'ExportNamedDeclaration') continue;
            for (const x of s.specifiers) names.add(x.exported.type === 'Identifier' ? x.exported.name : x.exported.value);
            const d = s.declaration;
            if (d?.type === 'FunctionDeclaration' && d.id) names.add(d.id.name);
            if (d?.type === 'VariableDeclaration') for (const v of d.declarations) if (v.id.type === 'Identifier') names.add(v.id.name);
        }
        return names.has('default') && !names.has('main') ? 'default' : 'main';
    } catch { return 'main'; } // The engine says what's wrong with it.
}
