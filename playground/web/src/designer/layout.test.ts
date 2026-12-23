// Where cards were dragged: what the design keeps, and the lines between them.
import { describe, expect, it } from 'vitest';
import { playgroundCatalog } from './catalog';
import { generate } from './codegen';
import { carryLayout, childLists, cloneBlock, emptyDoc, placeAt, placeByNeighbor, pruneLayout, sameFlow, type Doc } from './model';
import { parseCode } from './parse';
import { useCatalog } from './scope';
import { workflowTemplates } from './templates';
import { connect } from './ui/canvas';

useCatalog(playgroundCatalog);
const approval = () => structuredClone(workflowTemplates.find(t => t.id === 'support-approval')!.doc());
const reread = (doc: Doc, change = (code: string) => code) => {
    const next = parseCode(change(generate(doc, playgroundCatalog).code), { mode: doc.mode, language: 'javascript' }, playgroundCatalog, doc).doc;
    carryLayout(doc, next);
    return next;
};

describe('where cards are', () => {
    it("doesn't change the code", () => {
        const doc = approval();
        const moved = structuredClone(doc);
        placeAt(moved, moved.body[1].id, { x: 120.4, y: -30 });
        expect(moved.layout).toEqual({ [moved.body[1].id]: { x: 120, y: -30 } });
        expect(generate(moved, playgroundCatalog).code).toBe(generate(doc, playgroundCatalog).code);
        expect(sameFlow(doc, moved)).toBe(true);
        placeAt(moved, moved.body[1].id, { x: 0, y: 0 });
        expect(moved).toEqual(doc);
    });

    it('is kept when the code is edited, inside branches too', () => {
        const doc = approval();
        const event = doc.body.find(b => b.kind === 'event')!;
        const nested = childLists(event)[1].blocks[0];
        placeAt(doc, 'start', { x: 5, y: 5 });
        placeAt(doc, event.id, { x: 200, y: 0 });
        placeAt(doc, nested.id, { x: 0, y: 90 });
        const next = reread(doc, code => code.replace(/(async function main\(ticket\) \{\n)/, "$1    console.log('new first step');\n"));
        expect(next.body.length).toBe(doc.body.length + 1);
        const event2 = next.body.find(b => b.kind === 'event')!;
        expect(next.layout).toEqual({ start: { x: 5, y: 5 }, [event2.id]: { x: 200, y: 0 }, [childLists(event2)[1].blocks[0].id]: { x: 0, y: 90 } });
    });

    it('puts a new step by its neighbor, and forgets steps that are gone', () => {
        const doc = approval();
        placeAt(doc, doc.body[0].id, { x: 300, y: 10 });
        doc.body.splice(1, 0, cloneBlock(doc.body[0]));
        placeByNeighbor(doc, doc.body, 1);
        expect(doc.layout![doc.body[1].id]).toEqual({ x: 300, y: 10 });
        doc.body.splice(0, 2);
        pruneLayout(doc);
        expect(doc.layout).toBeUndefined();
        const one = emptyDoc('workflow');
        one.body.push(cloneBlock(doc.body[0]));
        placeByNeighbor(one, one.body, 0);
        expect(one.layout).toBeUndefined();
    });
});

describe('lines between cards', () => {
    const ends = (d: string) => [d.match(/^M (\S+) (\S+)/)!.slice(1).map(Number), d.split(' ').slice(-2)];
    it('go straight down when cards line up', () => expect(connect([10, 0], [10, 46])).toEqual({ d: 'M 10 0 V 46', mid: [10, 23] }));
    it.each([[[0, 0], [300, 200]], [[0, 0], [300, -200]], [[0, 0], [20, -200]], [[0, 0], [0, -200]]] as [[number, number], [number, number]][])('reach the next card from %j to %j', (from, to) => {
        const [start, end] = ends(connect(from, to).d);
        expect(start).toEqual(from);
        expect(end.map(Number)).toEqual(to);
    });
    it('go around the card when the next one is above it', () => expect(connect([0, 0], [0, -200]).mid[0]).toBeGreaterThan(136));
});
