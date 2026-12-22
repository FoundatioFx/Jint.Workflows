import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { playgroundCatalog } from './catalog';
import { generate } from './codegen';
import { emptyDoc, languageOf, setTimeoutMode, walk, type Block, type Doc } from './model';
import { assignedNames, codeNames, declaredNames } from './names';
import { parseCode } from './parse';
import { scopeAt, useCatalog } from './scope';
import { stripTypes } from './strip-types';
import { allTemplates } from './templates';
import { validate } from './validate';

useCatalog(playgroundCatalog);
const examplesDir = join(__dirname, '../../../examples');

/** The document without ids, for comparing structure. */
function shape(doc: Doc) {
    return JSON.parse(JSON.stringify(doc.body, (key, value) => key === 'id' ? undefined : value));
}

describe('templates', () => {
    for (const template of allTemplates) for (const language of ['javascript', 'typescript'] as const) {
        describe(`${template.name} in ${language}`, () => {
            const doc = { ...template.doc(), language };
            const { code, ranges } = generate(doc, playgroundCatalog);

            it('has no problems', () => {
                expect(validate(doc, playgroundCatalog).filter(p => p.severity === 'error')).toEqual([]);
            });

            it('parses back into the same blocks', () => {
                const parsed = parseCode(code, { mode: doc.mode, language }, playgroundCatalog, doc);
                expect(parsed.doc.language).toBe(language);
                expect(shape(parsed.doc)).toEqual(shape(doc));
                expect(parsed.doc.description).toEqual(doc.description);
                expect(parsed.doc.params.map(p => [p.name, p.shape, p.defaultCode])).toEqual(doc.params.map(p => [p.name, p.shape, p.defaultCode]));
                // and generating again gives the same code
                expect(generate(parsed.doc, playgroundCatalog).code).toEqual(code);
            });

            it('records a range for every block', () => {
                const ids: string[] = [];
                walk(doc.body, b => ids.push(b.id));
                for (const id of ids) {
                    const r = ranges.find(x => x.id === id);
                    expect(r, `range for ${id}`).toBeDefined();
                    expect(r!.end).toBeGreaterThan(r!.start);
                }
            });

            if (language === 'typescript') {
                it('strips to valid JavaScript with the same offsets', () => {
                    const js = stripTypes(code);
                    expect(js.length).toEqual(code.length);
                    expect(() => parseCode(js, { mode: doc.mode, language: 'javascript' }, playgroundCatalog)).not.toThrow();
                    expect(js).not.toMatch(/interface |: number|: string|waitForEvent</);
                });
            } else {
                it('is plain JavaScript, with types in JSDoc', () => {
                    expect(code).not.toMatch(/^interface |\): Promise|waitForEvent</m);
                    if (doc.params.some(p => p.shape.type === 'object')) expect(code).toContain('@param {');
                });
            }
        });
    }
});

describe('the playground examples', () => {
    for (const file of readdirSync(examplesDir).filter(f => f.endsWith('.js'))) {
        it(`${file} opens in the designer and comes back the same`, () => {
            const code = readFileSync(join(examplesDir, file), 'utf8');
            const parsed = parseCode(code, 'workflow', playgroundCatalog);
            const custom: string[] = [];
            walk(parsed.doc.body, b => { if (b.kind === 'code') custom.push(b.code); });
            expect(custom, 'blocks the designer kept as code').toEqual([]);
            const again = parseCode(generate(parsed.doc, playgroundCatalog).code, 'workflow', playgroundCatalog);
            expect(shape(again.doc)).toEqual(shape(parsed.doc));
            // Switched to TypeScript, it's the same diagram.
            const ts = generate({ ...parsed.doc, language: 'typescript' }, playgroundCatalog).code;
            expect(shape(parseCode(ts, { mode: 'workflow', language: 'typescript' }, playgroundCatalog).doc)).toEqual(shape(parsed.doc));
        });
    }
});

describe('language', () => {
    it('is its own choice, apart from workflow or script', () => {
        const tsWorkflow = generate(emptyDoc('workflow', 'typescript'), playgroundCatalog).code;
        expect(tsWorkflow).toContain('interface Input {');
        expect(tsWorkflow).toContain('async function main(input: Input)');
        const jsScript = generate(emptyDoc('script', 'javascript'), playgroundCatalog).code;
        expect(jsScript).toContain('@param {{ amount: number }} input');
        expect(jsScript).toContain('async function main(input)');
    });

    it('defaults designs saved before there was a choice to what they were then', () => {
        expect(languageOf({ mode: 'workflow' })).toBe('javascript');
        expect(languageOf({ mode: 'script' })).toBe('typescript');
        expect(languageOf({ mode: 'script', language: 'javascript' })).toBe('javascript');
        const old: Doc = { mode: 'script', name: 'x', params: [{ name: 'n', shape: { type: 'number' } }], body: [] };
        expect(generate(old, playgroundCatalog).code).toContain('main(n: number)');
    });

    it('flags custom code that only works in TypeScript once the design is JavaScript', () => {
        const doc: Doc = { mode: 'script', language: 'javascript', name: 'x', params: [], body: [{ kind: 'code', id: 'c', code: 'const n: number = 1;' }] };
        expect(validate(doc, playgroundCatalog).some(p => p.blockId === 'c' && p.severity === 'error')).toBe(true);
        expect(validate({ ...doc, language: 'typescript' }, playgroundCatalog).some(p => p.blockId === 'c')).toBe(false);
    });

    it('reads typed waits and parameters in a TypeScript workflow', () => {
        const code = [
            'interface Ticket {', '    id: string;', '}', '',
            'async function main(ticket: Ticket) {',
            "    const review = await waitForEvent<{ approved: boolean }>('review', { timeout: '1d' });",
            "    await sleep('1h');",
            '    return review.approved;', '}', '',
        ].join('\n');
        const { doc } = parseCode(code, { mode: 'workflow', language: 'typescript' }, playgroundCatalog);
        expect(doc.params[0].shape).toEqual({ type: 'object', fields: [{ name: 'id', shape: { type: 'string' } }] });
        expect(doc.body.map(b => b.kind)).toEqual(['event', 'wait', 'return']);
        expect((doc.body[0] as Extract<Block, { kind: 'event' }>).payload).toEqual({ type: 'object', fields: [{ name: 'approved', shape: { type: 'boolean' } }] });
    });
});

describe('declarations', () => {
    const doc = (body: Block[]): Doc => ({ ...emptyDoc('workflow'), params: [], body });
    const gen = (body: Block[]) => generate(doc(body), playgroundCatalog).code;

    it('uses const for a value saved once', () => {
        expect(gen([{ kind: 'set', id: 'a', name: 'x', value: { t: 'number', v: 1 } }])).toContain('const x = 1;');
    });

    it('uses let and assignment for a value saved twice', () => {
        const code = gen([
            { kind: 'set', id: 'a', name: 'x', value: { t: 'number', v: 1 } },
            { kind: 'set', id: 'b', name: 'x', value: { t: 'expr', code: 'x + 1' } },
        ]);
        expect(code).toContain('let x = 1;');
        expect(code).toContain('x = x + 1;');
    });

    it('declares a value set in a branch above the branch when it is used after it', () => {
        const code = gen([
            { kind: 'if', id: 'i', condition: { t: 'expr', code: 'true' }, then: [{ kind: 'set', id: 'a', name: 'x', value: { t: 'number', v: 1 } }], else: [{ kind: 'set', id: 'b', name: 'x', value: { t: 'number', v: 2 } }] },
            { kind: 'return', id: 'r', value: { t: 'ref', path: 'x' } },
        ]);
        expect(code).toMatch(/let x;\n\s*if \(true\) \{\n\s*x = 1;/);
    });

    it('declares an accumulator outside the loop', () => {
        const code = gen([
            { kind: 'repeat', id: 'l', counter: 'i', times: { t: 'number', v: 3 }, body: [{ kind: 'set', id: 'a', name: 'total', value: { t: 'expr', code: '(total ?? 0) + i' } }] },
        ]);
        expect(code).toMatch(/let total;\n\s*for \(let i = 1;/);
    });

    it('keeps a value used only inside a loop inside it', () => {
        const code = gen([
            { kind: 'repeat', id: 'l', counter: 'i', times: { t: 'number', v: 3 }, body: [{ kind: 'set', id: 'a', name: 'x', value: { t: 'ref', path: 'i' } }, { kind: 'log', id: 'g', level: 'log', message: { t: 'ref', path: 'x' } }] },
        ]);
        expect(code).toContain('        const x = i;');
    });

    it('hoists an event reply read after its timeout branches', () => {
        const code = gen([
            { kind: 'event', id: 'e', event: 'go', saveAs: 'reply', timeout: { t: 'text', parts: ['1d'] }, onTimeoutMode: 'branch', received: [], onTimeout: [] },
            { kind: 'return', id: 'r', value: { t: 'ref', path: 'reply' } },
        ]);
        expect(code).toMatch(/let reply;\n\s*try \{\n\s*reply = await waitForEvent\('go', \{ timeout: '1d' \}\);/);
    });
});

describe('scope', () => {
    it('offers inputs, earlier results and loop items', () => {
        const doc = allTemplates.find(t => t.id === 'newsletter')!.doc();
        const loop = doc.body[1] as Extract<Block, { kind: 'forEach' }>;
        const names = scopeAt(doc, loop.body, 1).map(v => v.name);
        expect(names).toEqual(['campaign', 'sent', 'person', 'greeting']);
        const person = scopeAt(doc, loop.body, 0).find(v => v.name === 'person')!;
        expect(person.shape).toEqual({ type: 'object', fields: [{ name: 'name', shape: { type: 'string' } }, { name: 'email', shape: { type: 'string' } }] });
    });
});

describe('validation', () => {
    it('flags missing settings and unknown values in plain words', () => {
        const doc: Doc = {
            ...emptyDoc('workflow'), body: [
                { kind: 'call', id: 'a', fn: 'sendEmail', args: { to: { t: 'ref', path: 'nobody.email' } } },
                { kind: 'break', id: 'b' },
            ],
        };
        const messages = validate(doc, playgroundCatalog).map(p => p.message);
        expect(messages).toContain('Fill in Subject.');
        expect(messages).toContain('“nobody” isn\'t available here. Pick a value from the data picker.');
        expect(messages).toContain('Stop repeating only works inside a loop.');
    });

    it('flags workflow-only blocks in scripts', () => {
        const doc: Doc = { ...emptyDoc('script'), body: [{ kind: 'wait', id: 'w', duration: { t: 'text', parts: ['1d'] } }] };
        expect(validate(doc, playgroundCatalog)[0].message).toMatch(/only works in workflows/);
    });
});

describe('stripTypes', () => {
    it('blanks types and keeps offsets', () => {
        const ts = `interface A { x: number }\nasync function main(a: A, b?: string): Promise<number> {\n    const n = (a.x as number)!;\n    let m!: number;\n    return f<string>(n satisfies number);\n}`;
        const js = stripTypes(ts);
        expect(js.length).toBe(ts.length);
        expect(js.replace(/\s+/g, ' ').trim()).toBe('async function main(a , b ) { const n = (a.x ) ; let m ; return f (n ); }');
    });

    it('handles the awkward cases', () => {
        const ts = `const f = (a): Promise<\n    number\n> => 1;\nfunction g(this: any, b?) { return b; }\nclass C { [k: string]: any; x = 1; }`;
        const js = stripTypes(ts);
        expect(js.length).toBe(ts.length);
        expect(() => new Function(js)).not.toThrow();
        expect(js).not.toMatch(/this:|\?\)|\[k/);
    });

    it('refuses enums', () => {
        expect(() => stripTypes('enum A { B }')).toThrow(/Enums/);
    });
});

describe('a host catalog shaped like an existing scripting API', () => {
    // Link-style: methods on a context object, one options object each, no await.
    const catalog: import('./catalog').Catalog = {
        categories: [{ name: 'Obligation', color: '#3b82f6' }],
        functions: [
            { name: 'context.createActivity', label: 'Add a note', category: 'Obligation', icon: 'notebook-pen', description: '', argStyle: 'object', async: false,
                params: [{ name: 'code', label: 'Code', kind: 'text' }, { name: 'content', label: 'Content', kind: 'longText', required: true }] },
            { name: 'context.updateObligation', label: 'Change status', category: 'Obligation', icon: 'pencil', description: '', argStyle: 'object', async: false,
                params: [{ name: 'status', label: 'Status', kind: 'choice', options: ['Open', 'Closed'] }, { name: 'statusNotes', label: 'Notes', kind: 'text' }] },
        ],
    };

    it('writes and reads method calls with an options object', () => {
        useCatalog(catalog);
        const doc: Doc = {
            mode: 'workflow', name: 'Collections', params: [{ name: 'context', shape: { type: 'any' } }],
            body: [
                { kind: 'if', id: 'i', condition: { t: 'rules', join: 'and', rules: [{ left: { t: 'ref', path: 'context.obligation.daysDelinquent' }, op: 'gt', right: { t: 'number', v: 30 } }] },
                    then: [
                        { kind: 'call', id: 'a', fn: 'context.createActivity', args: { code: { t: 'text', parts: ['NOTE'] }, content: { t: 'text', parts: ['Past due by ', { expr: 'context.obligation.daysDelinquent' }, ' days'] } } },
                        { kind: 'call', id: 'b', fn: 'context.updateObligation', args: { status: { t: 'text', parts: ['Closed'] } } },
                    ], else: [] },
            ],
        };
        const { code } = generate(doc, catalog);
        expect(code).toContain("        context.createActivity({\n            code: 'NOTE',\n            content: `Past due by ${context.obligation.daysDelinquent} days`,\n        });");
        expect(code).toContain("context.updateObligation({ status: 'Closed' });");
        const parsed = parseCode(code, 'workflow', catalog, doc);
        expect(shape(parsed.doc)).toEqual(shape(doc));
        expect(validate(doc, catalog).filter(p => p.severity === 'error')).toEqual([]);
        useCatalog(playgroundCatalog);
    });
});

describe('review regressions', () => {
    const wf = (body: Block[], params: Doc['params'] = []): Doc => ({ mode: 'workflow', name: 'x', params, body });
    const gen = (doc: Doc) => generate(doc, playgroundCatalog).code;
    const roundTrip = (code: string) => gen(parseCode(code, 'workflow', playgroundCatalog).doc);
    const runs = (code: string) => expect(() => new Function(code.replace(/^async function main/m, 'return async function main') + '')).not.toThrow();

    it('declares with let when custom code changes the value', () => {
        const code = roundTrip('async function main(input) {\n    let count = 0;\n    for (const i of input.items) {\n        count++;\n    }\n    return count;\n}\n');
        expect(code).toContain('let count = 0;');
    });

    it('declares names that custom code declares only once', () => {
        const code = gen(wf([{ kind: 'code', id: 'c', code: 'let total = 1;' }, { kind: 'set', id: 's', name: 'total', value: { t: 'expr', code: 'total + 1' } }]));
        expect(code.match(/let total/g)).toHaveLength(1);
        runs(code);
    });

    it('mixes new and earlier names in a parallel block', () => {
        const call = (id: string, saveAs: string): Block => ({ kind: 'call', id, fn: 'askLLM', args: { prompt: { t: 'text', parts: ['x'] } }, saveAs });
        const code = gen(wf([
            { kind: 'set', id: 's', name: 'a', value: { t: 'number', v: 1 } },
            { kind: 'parallel', id: 'p', branches: [{ id: 'p1', body: [call('c1', 'a')] }, { id: 'p2', body: [call('c2', 'b')] }] },
            { kind: 'return', id: 'r', value: { t: 'expr', code: 'a + b' } },
        ]));
        expect(code).toMatch(/let a = 1;\n\s+let b;\n\s+\[a, b\] = await Promise\.all/);
    });

    it('keeps a value carried between rounds outside the loop, even when the read is in an if', () => {
        const code = gen(wf([{
            kind: 'forEach', id: 'f', item: 'item', list: { t: 'ref', path: 'items' }, body: [{
                kind: 'if', id: 'i', condition: { t: 'expr', code: 'item.ok' }, then: [
                    { kind: 'log', id: 'l', level: 'log', message: { t: 'ref', path: 'last' } },
                    { kind: 'set', id: 's', name: 'last', value: { t: 'ref', path: 'item' } },
                ], else: [],
            }],
        }], [{ name: 'items', shape: { type: 'any' } }]));
        expect(code).toMatch(/let last;\n\s+for \(const item of items\)/);
    });

    it('keeps custom code indented the same through round trips, and strings exactly as written', () => {
        const src = 'async function main() {\n    foo({\n        a: 1,\n    });\n    bar(`one\ntwo`);\n}\n';
        const once = roundTrip(src);
        expect(roundTrip(once)).toBe(once);
        expect(once).toContain('    foo({\n        a: 1,\n    });');
        expect(once).toContain('`one\ntwo`');
    });

    it('reads back an event whose reply is used after it', () => {
        const doc = wf([
            { kind: 'event', id: 'e', event: 'go', saveAs: 'reply', timeout: { t: 'text', parts: ['1d'] }, onTimeoutMode: 'branch', received: [], onTimeout: [{ kind: 'log', id: 'l', level: 'log', message: { t: 'text', parts: ['late'] } }] },
            { kind: 'return', id: 'r', value: { t: 'ref', path: 'reply' } },
        ]);
        const parsed = parseCode(gen(doc), 'workflow', playgroundCatalog);
        expect(parsed.doc.body.map(b => b.kind)).toEqual(['event', 'return']);
    });

    it('keeps operator precedence in conditions', () => {
        for (const src of ["(input.a.trim() + input.b.trim()).includes('x')", '(f(a) || g(b)) === 1', '(a || b) && c']) {
            const code = roundTrip(`async function main(input, a, b, c) {\n    if (${src}) {\n        return 1;\n    }\n}\n`);
            expect(code).toContain(`if (${src}) {`);
        }
    });

    it('keeps a comment at the end of a line with its own statement', () => {
        const parsed = parseCode('async function main() {\n    console.log(1); // first\n    console.log(2);\n}\n', 'workflow', playgroundCatalog);
        expect(parsed.doc.body[1].note).toBeUndefined();
    });

    it('flags a wait with a time limit nested in another wait that would swallow its timeout', () => {
        const doc = wf([{
            kind: 'event', id: 'outer', event: 'a', timeout: { t: 'text', parts: ['1d'] }, onTimeoutMode: 'branch', onTimeout: [],
            received: [{ kind: 'event', id: 'inner', event: 'b', timeout: { t: 'text', parts: ['1d'] }, onTimeoutMode: 'fail' }],
        }]);
        expect(validate(doc, playgroundCatalog).find(p => p.blockId === 'inner')?.severity).toBe('error');
    });
});

describe('names in code', () => {
    it('reads what an expression uses, not its own names, strings or property names', () => {
        const reads = (code: string) => codeNames(code).sort();
        expect(reads('[...items, extra]')).toEqual(['extra', 'items']);
        expect(reads("fetchIt('https://x.test/a') + b")).toEqual(['b', 'fetchIt']);
        expect(reads('text.replace(/ab c/g, x)')).toEqual(['text', 'x']);
        expect(reads('rows.map(({ id, tags: [first] }) => id + first + other)')).toEqual(['other', 'rows']);
        expect(reads('rows.map(r => { const y = r.a; return y + z; })')).toEqual(['rows', 'z']);
        expect(reads('(value as Thing).size')).toEqual(['value']);
        expect(reads('{ a: b, c, [d]: 1 }')).toEqual(['b', 'c', 'd']);
        expect(reads('`${a} ${f(`${b}`)}`')).toEqual(['a', 'b', 'f']);
    });

    it('still finds names in code someone is half way through typing', () => {
        expect(codeNames('a + b.').sort()).toEqual(['a', 'b']);
        expect(codeNames("greet('x' + ...rest").sort()).toEqual(['greet', 'rest']);
    });

    it('finds what statements declare and assign', () => {
        expect(declaredNames('let a = 1, b = 2;\nconst { c, d: [e] } = x;\nfunction f() { const inner = 1; }')).toEqual(['a', 'b', 'c', 'e', 'f']);
        expect(declaredNames('async function f() {}')).toEqual(['f']);
        expect(declaredNames('class A {}')).toEqual(['A']);
        expect(declaredNames('(function f() {})')).toEqual([]);
        expect(assignedNames('count++;\n[a, o.p] = [1, 2];\nx ??= 3;\nlet y = 0; y = 1;').sort()).toEqual(['a', 'count', 'x']);
    });
});

describe('full review regressions', () => {
    const wf = (body: Block[], params: Doc['params'] = []): Doc => ({ mode: 'workflow', name: 'x', params, body });
    const gen = (doc: Doc) => generate(doc, playgroundCatalog).code;
    const read = (code: string, language: 'javascript' | 'typescript' = 'javascript') => parseCode(code, { mode: 'workflow', language }, playgroundCatalog).doc;
    const roundTrip = (code: string) => gen(read(code));
    const errors = (doc: Doc) => validate(doc, playgroundCatalog).filter(p => p.severity === 'error').map(p => p.message);
    /** Runs a script's main with some globals. */
    const run = (code: string, args: unknown[] = [], globals: Record<string, unknown> = {}) =>
        new Function(...Object.keys(globals), `${code}\nreturn main;`)(...Object.values(globals))(...args) as Promise<unknown>;

    it('strips types around parentheses', () => {
        const same = (ts: string, value: unknown) => {
            const js = stripTypes(`function main() { ${ts} }`);
            expect(js.length).toBe(ts.length + 'function main() {  }'.length);
            expect(new Function(`${js}\nreturn main();`)()).toEqual(value);
        };
        same('const a = 1, b = 2; return (a + b) as number;', 3);
        same('return <number>(1 + 2);', 3);
        same('return <{\n    n: number\n}>{ n: 1 };', { n: 1 });
        same('return ((1 + 2) satisfies number) * 2;', 6);
        same('const f = () => ({ a: 1 }) as { a: number }; return f();', { a: 1 });
        expect(() => stripTypes('const f = () => <X>{ a: 1 };')).toThrow(/parentheses/);
    });

    it('strips class members that only exist for types', () => {
        const ts = 'abstract class A { x?: number = 1; y!: string; abstract z: number; abstract go(): void; m(a: string): void; m(a: any) { return a; } n?(): void; }';
        const js = stripTypes(ts);
        expect(js.length).toBe(ts.length);
        expect(new Function(`${js}\nreturn new (class extends A {})().m(7);`)()).toBe(7);
    });

    it('declares a value read through a spread outside the branch that sets it', async () => {
        const code = gen(wf([
            { kind: 'if', id: 'i', condition: { t: 'expr', code: 'true' }, then: [{ kind: 'set', id: 'a', name: 'items', value: { t: 'expr', code: '[1, 2]' } }], else: [] },
            { kind: 'return', id: 'r', value: { t: 'expr', code: '[...items, 3]' } },
        ]));
        expect(await run(code)).toEqual([1, 2, 3]);
    });

    it('keeps setup code apart from the names main uses', async () => {
        const src = "const total = 5;\nfunction helper() {\n    const reply = 'inner';\n    return reply;\n}\n\nasync function main() {\n    const reply = helper();\n    return reply + total;\n}\n";
        expect(await run(roundTrip(src))).toBe('inner5');
        // Saving to the name of a constant makes a new value instead of assigning to the constant.
        const doc = wf([{ kind: 'set', id: 's', name: 'total', value: { t: 'number', v: 1 } }, { kind: 'return', id: 'r', value: { t: 'ref', path: 'total' } }]);
        expect(await run(gen({ ...doc, prelude: 'const total = 5;' }))).toBe(1);
    });

    it('sees every name a custom block declares', async () => {
        const code = roundTrip('async function main() {\n    let a = 1, b = 2;\n    const { c } = { c: 3 };\n    b = b + 1;\n    return a + b + c;\n}\n');
        expect(code.match(/\blet b\b|, b = 2/g)).toHaveLength(1);
        expect(await run(code)).toBe(7);
    });

    it('lets a loop change its item', async () => {
        const code = roundTrip('async function main() {\n    const out = [];\n    for (let x of [1, 2]) {\n        x = x + 1;\n        out.push(x);\n    }\n    return out;\n}\n');
        expect(await run(code)).toEqual([2, 3]);
    });

    it("doesn't hide an outer error in a wait's timeout steps", async () => {
        const doc = wf([{
            kind: 'try', id: 't', errorName: 'error', body: [{ kind: 'fail', id: 'f', message: { t: 'text', parts: ['outer'] } }], handler: [{
                kind: 'event', id: 'e', event: 'go', timeout: { t: 'text', parts: ['1d'] }, onTimeoutMode: 'branch', received: [],
                onTimeout: [{ kind: 'return', id: 'r', value: { t: 'ref', path: 'error.message' } }],
            }],
        }]);
        const code = gen(doc);
        const late = () => Promise.reject(Object.assign(new Error('late'), { name: 'TimeoutError' }));
        expect(await run(code, [], { waitForEvent: late })).toBe('outer');
        expect(shape(read(code))).toEqual(shape(doc));
    });

    it('keeps comma expressions in one piece', () => {
        expect(gen(wf([{ kind: 'continueAsNew', id: 'c', args: [{ t: 'expr', code: 'a, b' }] }]))).toContain('continueAsNew((a, b));');
        expect(roundTrip('async function main() {\n    console.log(1, 2);\n}\n')).toContain('console.log(1, 2);');
    });

    it('accepts valid code without flagging it', () => {
        const flagged = (body: string, params = 'input') => errors(read(`async function main(${params}) {\n${body}\n}\n`));
        expect(flagged("    const clean = input.name.replace(/[a-z]+ x/g, '');\n    return clean;")).toEqual([]);
        expect(flagged('    const ids = input.rows.map(({ id }) => id);\n    return ids;')).toEqual([]);
        expect(flagged('    const { a, b } = input;\n    return a + b;')).toEqual([]);
        expect(flagged("    const first = Promise.race([sleep('1d'), waitForEvent('go')]);\n    return first;")).toEqual([]);
        expect(flagged('    for (const x of input.xs) {\n        if (!x) continue;\n        console.log(x);\n    }')).toEqual([]);
        expect(flagged('    let done;\n    while (!done) {\n        done = input.next();\n    }')).toEqual([]);
        expect(flagged('    let last;\n    for (const x of input.xs) {\n        console.log(last);\n        last = x;\n    }')).toEqual([]);
        // Still wrong: used before anything saves it, and workflow calls in a script.
        expect(flagged('    return missing;')).toHaveLength(1);
        expect(errors({ mode: 'script', name: 'x', params: [], body: [{ kind: 'return', id: 'r', value: { t: 'expr', code: "sleep('1d')" } }] })).toHaveLength(1);
    });

    it('checks case values and the default value of a wait', () => {
        const doc = wf([
            { kind: 'switch', id: 's', subject: { t: 'text', parts: ['a'] }, cases: [{ id: 'c', values: [{ t: 'ref', path: 'nope' }], body: [] }], otherwise: [] },
            { kind: 'event', id: 'e', event: 'go', timeout: { t: 'text', parts: ['1d'] }, onTimeoutMode: 'value', timeoutValue: { t: 'ref', path: 'gone' } },
        ]);
        expect(errors(doc)).toEqual(['“nope” isn\'t available here. Pick a value from the data picker.', '“gone” isn\'t available here. Pick a value from the data picker.']);
    });

    it('forgets the ranges of steps inside a switch it keeps as code', () => {
        // The first case falls through, which the designer has no block for.
        const { doc, ranges } = parseCode("async function main(x) {\n    switch (x) {\n        case 1: { console.log('a'); break; }\n        case 2: console.log('b');\n        case 3: break;\n    }\n}\n", 'workflow', playgroundCatalog);
        expect(doc.body.map(b => b.kind)).toEqual(['code']);
        expect(ranges.map(r => r.id)).toEqual([doc.body[0].id]);
    });

    describe('names used for more than one value', () => {
        /** Reading the code and writing it again gives a script that logs and returns the same. */
        const same = async (src: string, args: unknown[] = []) => {
            const once = async (code: string) => { const logs: unknown[] = []; const value = await run(code, args, { console: { log: (...x: unknown[]) => logs.push(...x) }, sleep: (ms: number) => new Promise(r => setTimeout(r, ms)) }); return { logs, value }; };
            const code = roundTrip(src);
            const [before, after] = [await once(src), await once(code)];
            expect(after, code).toEqual(before);
            expect(errors(read(src))).toEqual([]);
            // Reading its own code back changes nothing.
            expect(roundTrip(code)).toBe(code);
            return code;
        };

        it('renames the one in the inner block', async () => {
            const code = await same('async function main(a) {\n    const x = 1;\n    if (a) {\n        const x = 2;\n        console.log(x, { x }, `${x}`, [1].map(x => x + 1));\n    }\n    return x;\n}\n', [true]);
            expect(code).toContain('const x2 = 2;');
            expect(code).toContain('{ x: x2 }');
            expect(code).toContain('x => x + 1');
        });

        it('renames in custom code only what comes from outside it', async () => {
            const code = await same('async function main(a) {\n    let n = 1;\n    if (a) {\n        const n = 5;\n        for (let i = 0; i < 2; i++) {\n            const t = n + i;\n            console.log(t);\n        }\n        const { m, ...rest } = { m: n, k: 1 };\n        console.log(m, rest);\n    }\n    for (let i = 0; i < 1; i++) { const n = 9; console.log(n); }\n    return n;\n}\n', [true]);
            expect(code).toContain('const n = 9;');
        });

        it('renames destructured names, inputs and setup code used again', async () => {
            await same('let count = 1;\nconst limit = 3;\nasync function main(input) {\n    if (input) {\n        const { input: inner = 4, limit } = { limit: 7 };\n        const count = 2;\n        console.log(inner, limit, count);\n    }\n    if (input) {\n        const input = 8;\n        console.log(input);\n    }\n    return [input, limit, count];\n}\n', [true]);
        });

        it('keeps parallel branches apart', async () => {
            await same("async function main() {\n    await Promise.all([\n        (async () => {\n            const r = 'a';\n            await sleep(5);\n            console.log(r);\n        })(),\n        (async () => {\n            const r = 'b';\n            await sleep(1);\n            console.log(r);\n        })(),\n    ]);\n}\n");
        });

        it('leaves the same name in separate paths alone', async () => {
            const src = 'async function main(a) {\n    if (a) {\n        const r = 1;\n        console.log(r);\n    } else {\n        const r = 2;\n        console.log(r);\n    }\n}\n';
            expect(await same(src, [false])).not.toContain('r2');
        });

        it('starts a value set inside a loop fresh each round', async () => {
            const code = await same("async function main(items) {\n    for (const item of items) {\n        let label;\n        if (item > 1) {\n            label = 'big';\n        }\n        console.log(label);\n    }\n}\n", [[1, 2, 1]]);
            expect(code).toMatch(/for \(.*\n\s+let label;/);
            // The same built from blocks.
            const doc = wf([{ kind: 'repeat', id: 'r', counter: 'i', times: { t: 'number', v: 3 }, body: [
                { kind: 'if', id: 'i1', condition: { t: 'expr', code: 'i === 2' }, then: [{ kind: 'set', id: 's', name: 'label', value: { t: 'text', parts: ['big'] } }], else: [] },
                { kind: 'code', id: 'c', code: 'log(label);' },
            ] }]);
            const logs: unknown[] = [];
            await run(gen(doc), [], { log: (x: unknown) => logs.push(x) });
            expect(logs).toEqual([undefined, 'big', undefined]);
        });

        it('carries a value over when the code says so', async () => {
            // Declared outside the loop, though only the loop uses it.
            await same("async function main(items) {\n    let label;\n    for (const item of items) {\n        if (item > 1) {\n            label = 'big';\n        }\n        console.log(label);\n    }\n}\n", [[1, 2, 1]]);
            // Read before it's set: the round before's value.
            await same('async function main(items) {\n    let last;\n    for (const item of items) {\n        console.log(last);\n        last = item;\n    }\n}\n', [[1, 2, 1]]);
            // Declared inside, so there is no value from the round before.
            await same('async function main(items) {\n    for (const item of items) {\n        let last;\n        console.log(last);\n        last = item;\n    }\n}\n', [[1, 2, 1]]);
        });

        it('declares a name before custom code first assigns it', async () => {
            await same('async function main() {\n    let x;\n    ({ x } = { x: 1 });\n    console.log(typeof x);\n    x = 2;\n    return x;\n}\n');
            // Assigned only on some rounds, in and outside the loop's own scope.
            const loop = "if (item > 1) x = 'big';\n        console.log(x);\n        x = 'set';\n";
            await same(`async function main(items) {\n    let x;\n    for (const item of items) {\n        ${loop}    }\n}\n`, [[1, 2, 1]]);
            await same(`async function main(items) {\n    for (const item of items) {\n        let x;\n        ${loop}    }\n}\n`, [[1, 2, 1]]);
            // Built from blocks, with nothing declaring it.
            const doc = wf([
                { kind: 'code', id: 'c', code: '({ x } = { x: 1 });' },
                { kind: 'set', id: 's', name: 'x', value: { t: 'number', v: 2 } },
                { kind: 'return', id: 'r', value: { t: 'ref', path: 'x' } },
            ]);
            expect(gen(doc)).toMatch(/let x;\s+\(\{ x \}[^]*\n\s+x = 2;/);
        });

        it('knows a function or class that is all the setup code there is', () => {
            for (const setup of ['function helper(a) { return a + 1; }', 'class helper {}']) {
                const doc = read(`${setup}\n\nasync function main(n) {\n    const y = ${setup.startsWith('class') ? 'new helper()' : 'helper(n)'};\n    return y;\n}\n`);
                expect(errors(doc)).toEqual([]);
                expect(scopeAt(doc, doc.body, 0).map(v => v.name)).toContain('helper');
            }
        });
    });

    describe('comments and types', () => {
        /** Opens code and writes it again. Every comment and type listed has to be in it, and reading that back changes nothing. */
        const keeps = (code: string, language: 'javascript' | 'typescript', texts: string[]) => {
            const doc = read(code, language);
            const out = gen(doc);
            for (const x of texts) expect(out).toContain(x);
            expect(roundTripIn(out, language)).toBe(out);
            expect(() => parseCode(language === 'typescript' ? stripTypes(out) : out, { mode: 'workflow', language: 'javascript' }, playgroundCatalog)).not.toThrow();
            return { doc, out };
        };
        const roundTripIn = (code: string, language: 'javascript' | 'typescript') => gen(read(code, language));

        it('keeps every comment', () => {
            const code = `/* License 1 */
// About this.

// More about this.
const LIMIT = 5; // limit why

/** Doubles. */
function twice(n) { return n * 2; } // twice why

/**
 * Routes it.
 * @param {string} kind What kind it is.
 * @param {{ a: string }} data
 */
async function main(kind, data) {
    // before if
    if (kind === 'a') { // on the brace
        // Intentionally nothing: finance handles these by hand.
    } // before else
    else {
        const id = twice(LIMIT); // end of line
        /* block
         * comment */
        console.log(id, /* inside a call */ 'x');
        // end of else
    }
    switch (kind) {
        // before a case
        case 'x': // on a case
            console.log('x');
            // before break
            break;
        default:
            // nothing here
    }
    try { // try brace
        // before the wait
        const reply = await waitForEvent('go', { timeout: '1d' }); // the wait
        // got it
        console.log(reply);
    } catch (e) { // catch brace
        if (e.name !== 'TimeoutError') throw e; // guard
        // too late
    }
    await Promise.all([
        // first branch
        (async () => { /* empty branch */ })(),
        sleep('1h'), // second
    ]);
    const o = {
        // about a
        a: 1,
        b: kind /* about b */ + 'x',
    };
    while (kind /* while */) {
        // body
    }
    return o; // done
    // after return
}
// end of file
/* last */
`;
            const all = [...code.matchAll(/\/\/ (.*)|\/\*+ ?([^*\n]+?) ?\*\//g)].map(m => (m[1] ?? m[2]).trim());
            expect(all.length).toBeGreaterThan(30);
            keeps(code, 'javascript', [...all, 'Routes it.', 'kind: What kind it is.', 'block\n        // comment']);
        });

        it('keeps a comment that is all a branch has', () => {
            const { doc } = keeps('async function main(a) {\n    if (a) {\n        // Finance does these by hand.\n    }\n}\n', 'javascript', ['// Finance does these by hand.']);
            expect((doc.body[0] as Extract<Block, { kind: 'if' }>).then).toMatchObject([{ kind: 'code' }]);
            expect(errors(doc)).toEqual([]);
        });

        it('keeps types the design has no words for', () => {
            keeps(`type Kind = 'a' | 'b';

export interface Order {
    /** in cents */
    total: number;
    kind: Kind;
}

export default async function main(order: Order, note?: string, tags: Set<string> = new Set()): Promise<string | undefined> {
    let x: string | number = 1;
    x = order.kind;
    const u: Kind = 'a';
    let later: Map<string, Order>;
    if (order.total > 1) {
        later = new Map();
    } else {
        later = new Map([['a', order]]);
    }
    try {
        const reply = await waitForEvent<Kind>('go', { timeout: '1d' });
        console.log(reply, later);
    } catch (e: unknown) {
        if (e.name !== 'TimeoutError') throw e;
    }
    try {
        console.log(u);
    } catch (problem: unknown) {
        console.log(problem as Kind);
    }
    return note;
}
`, 'typescript', ["type Kind = 'a' | 'b';", '/** in cents */', 'export interface Order {', 'export default async function main(order: Order, note?: string, tags: Set<string> = new Set()): Promise<string | undefined> {',
                'let x: string | number = 1;', "const u: Kind = 'a';", 'let later: Map<string, Order>;', "waitForEvent<Kind>('go'", 'catch (problem: unknown)', 'problem as Kind']);
        });

        it('keeps JSDoc types', () => {
            keeps(`/** @typedef {'a' | 'b'} Kind */

/**
 * @param {Kind} kind
 * @param {string} [note]
 */
async function main(kind, note) {
    /** @type {string | number} */
    let x = 1;
    x = kind;
    /** @type {Kind} */
    let k;
    if (note) {
        k = kind;
    }
    /** @type {Kind} */
    const r = await waitForEvent('go');
    return [x, k, r];
}
`, 'javascript', ["/** @typedef {'a' | 'b'} Kind */", '@param {Kind} kind', '@param {string} [note]', '/** @type {string | number} */\n    let x', '/** @type {Kind} */\n    let k;', "/** @type {Kind} */\n    const r = await"]);
        });

        it('writes an interface again only when it is all there is to it', () => {
            const plain = 'interface Order {\n    id: string;\n}\n\nasync function main(order: Order) {\n    return order.id;\n}\n';
            const { doc, out } = keeps(plain, 'typescript', []);
            expect(out).toBe(plain);
            expect(doc.prelude).toBeUndefined();
            expect(doc.params[0].type).toBeUndefined();
            const used = keeps(plain.replace('return order.id', 'const same = order as Order;\n    return same'), 'typescript', ['order as Order', 'interface Order {']);
            expect(used.out.match(/interface Order/g)).toHaveLength(1);
        });

        it('keeps directives', () => {
            keeps("// About.\n'use strict';\n\nasync function main() {\n    'use strict';\n    return 1;\n}\n", 'javascript', ["// About.\n\n'use strict';", "{\n    'use strict';"]);
        });
    });

    it('keeps the main path when an event stops having a timeout path', () => {
        const step = (id: string): Block => ({ kind: 'log', id, level: 'log', message: { t: 'text', parts: [id] } });
        for (const [timeout, mode] of [[undefined, 'branch'], [{ t: 'text', parts: ['1d'] }, 'value'], [{ t: 'text', parts: ['1d'] }, 'fail']] as const) {
            const event: Extract<Block, { kind: 'event' }> = { kind: 'event', id: 'e', event: 'go', timeout: { t: 'text', parts: ['1d'] }, onTimeoutMode: 'branch', received: [step('a'), step('b')], onTimeout: [step('late')] };
            const doc = wf([event, step('after')]);
            expect(setTimeoutMode(doc, event, timeout && { ...timeout, parts: [...timeout.parts] }, mode)).toBe(1);
            expect(doc.body.map(b => b.id)).toEqual(['e', 'a', 'b', 'after']);
            // Taking the path back brings its steps back.
            setTimeoutMode(doc, event, { t: 'text', parts: ['1d'] }, 'branch');
            expect(event.onTimeout!.map(b => b.id)).toEqual(['late']);
            expect(gen(doc)).toContain("console.log('late')");
        }
    });
});
