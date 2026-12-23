import { describe, expect, it } from 'vitest';
import { entryPointOf } from '../entry-point';
import { playgroundCatalog } from './catalog';
import { generate } from './codegen';
import { parseCode } from './parse';
import { useCatalog } from './scope';
import { toJavaScript } from './to-javascript';

useCatalog(playgroundCatalog);
const convert = (code: string) => {
    const doc = parseCode(code, { mode: 'script', language: 'typescript' }, playgroundCatalog).doc;
    const before = structuredClone(doc);
    const js = generate(toJavaScript(doc), playgroundCatalog).code;
    expect(doc).toEqual(before);
    // Reads as JavaScript, which has no types.
    expect(() => parseCode(js, { mode: 'script', language: 'javascript' }, playgroundCatalog)).not.toThrow();
    return js;
};

describe('a TypeScript design as JavaScript', () => {
    it('leaves out type declarations', () => {
        const js = convert("type Kind = 'a' | 'b';\n\ninterface Extra<T> { value: T }\n\nconst limit: number = 5;\n\nasync function main() {\n    return limit;\n}");
        expect(js).toBe('const limit = 5;\n\nasync function main() {\n    return limit;\n}\n');
    });

    it('takes types out of custom code and formulas', () => {
        const js = convert("type Kind = 'a' | 'b';\nasync function main(kind: Kind, n: number = 1 as number) {\n    const [a, b]: string[] = ['x', 'y'];\n    for (const c of [a, b]) { if (!c) continue; }\n    const total = (n as number) * 2;\n    return `${total as number} ${kind!}`;\n}");
        expect(js).not.toMatch(/ as |: string|: Kind|\{Kind\}|type Kind|!\}/);
        expect(js).toContain("const [a, b] = ['x', 'y'];");
    });
});

describe('the entry point', () => {
    it.each([
        ['async function main() {}', 'main'],
        ['export async function main() {}', 'main'],
        ['export default async function main() {}', 'default'],
        ['export /* a */ default /* b */ async function main() {}', 'default'],
        ['async function main() {}\nexport { main as default };', 'default'],
        ['async function main() {}\nexport { main, main as default };', 'main'],
        ['/*\nexport default async function main() {}\n*/\nasync function main() {}', 'main'],
        ['async function main() { return `\nexport default async function main() {}\n`; }', 'main'],
        ['export default (', 'main'],
    ])('of %j is %s', async (code, name) => expect(await entryPointOf(code)).toBe(name));
});
