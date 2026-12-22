// What values are available at a point in the flow, and their shapes. Drives the data picker,
// validation and the TypeScript types of hoisted declarations.
import type { Catalog } from './catalog';
import { assignedNames, declaredNames } from './names';
import { childLists, walk, type Block, type Doc, type Shape, type Value } from './model';

export interface Variable {
    name: string;
    shape: Shape;
    /** Where it comes from, for the data picker: "Input", "Ask AI"... */
    source: string;
    blockId?: string;
    icon?: string;
}

const ANY: Shape = { type: 'any' };
let activeCatalog: Catalog | undefined;

/** The catalog shapes are read from. Set once by the designer. */
export function useCatalog(catalog: Catalog) { activeCatalog = catalog; }

export function shapeOfWrite(block: Block): Shape | undefined {
    if (block.kind === 'call') return activeCatalog?.functions.find(f => f.name === block.fn)?.returns ?? ANY;
    if (block.kind === 'event') return block.payload ?? ANY;
    if (block.kind === 'set') return shapeOfValue(block.value, []);
    return undefined;
}

export function shapeOfValue(value: Value, scope: Variable[]): Shape {
    switch (value.t) {
        case 'text': return { type: 'string' };
        case 'number': return { type: 'number' };
        case 'bool': return { type: 'boolean' };
        case 'null': return { type: 'null' };
        case 'ref': return lookupPath(scope, value.path) ?? ANY;
        case 'list': return { type: 'array', of: value.items.length ? shapeOfValue(value.items[0], scope) : ANY };
        case 'object': return { type: 'object', fields: value.entries.map(e => ({ name: e.key, shape: shapeOfValue(e.value, scope) })) };
        case 'expr': {
            const code = value.code.trim();
            if (/^-?\d/.test(code) || /^[\w$.]+\s*[-*/%]\s*[\w$.]+$/.test(code)) return { type: 'number' };
            if (/^(true|false)$/.test(code) || /[=!]==|[<>]=?|&&|\|\|/.test(code)) return { type: 'boolean' };
            if (/^['"`]/.test(code)) return { type: 'string' };
            return lookupPath(scope, code) ?? ANY;
        }
    }
}

/** The shape at a path like `review.score` or `items[0].name`. */
export function lookupPath(scope: Variable[], path: string): Shape | undefined {
    const parts = path.replace(/\[(\d+)\]/g, '.[]').split('.');
    const root = scope.slice().reverse().find(v => v.name === parts[0]);
    if (!root) return undefined;
    let shape: Shape = root.shape;
    for (const part of parts.slice(1)) {
        if (shape.type === 'any') return ANY;
        if (part === '[]' && shape.type === 'array') { shape = shape.of; continue; }
        if (part === 'length' && (shape.type === 'array' || shape.type === 'string')) return { type: 'number' };
        if (shape.type !== 'object') return undefined;
        const field = shape.fields.find(f => f.name === part);
        if (!field) return undefined;
        shape = field.shape;
    }
    return shape;
}

const labelOf = (block: Block) => {
    if (block.kind === 'call') return activeCatalog?.functions.find(f => f.name === block.fn)?.label ?? block.fn;
    if (block.kind === 'event') return `Event “${block.event}”`;
    if (block.kind === 'set') return 'Saved value';
    return block.kind;
};

const iconOf = (block: Block) => block.kind === 'call' ? activeCatalog?.functions.find(f => f.name === block.fn)?.icon : block.kind === 'event' ? 'inbox' : 'pin';

/**
 * The values available just before `list[index]` (or at the end of `list`): the inputs, every value
 * saved earlier in the flow, and the variables of the loops and error handlers around the point.
 */
export function scopeAt(doc: Doc, list: Block[], index: number): Variable[] {
    const vars: Variable[] = doc.params.map(p => ({ name: p.name, shape: p.shape, source: 'Input', icon: 'play' }));
    for (const name of declaredNames(doc.prelude)) vars.push({ name, shape: ANY, source: 'Setup code', icon: 'code' });
    const add = (v: Variable) => {
        const existing = vars.findIndex(x => x.name === v.name);
        if (existing >= 0) vars.splice(existing, 1);
        vars.push(v);
    };
    const stepNames = new Set<string>();
    walk(doc.body, b => { const n = b.kind === 'call' || b.kind === 'event' ? b.saveAs : b.kind === 'set' ? b.name : undefined; if (n) stepNames.add(n); });
    const saved = (block: Block) => {
        // Custom code can set a value a step saves too, and that is what declares it.
        if (block.kind === 'code') for (const n of assignedNames(block.code)) if (stepNames.has(n) && !vars.some(v => v.name === n)) add({ name: n, shape: ANY, source: 'Custom code', blockId: block.id, icon: 'code' });
        const name = block.kind === 'call' || block.kind === 'event' ? block.saveAs : block.kind === 'set' ? block.name : undefined;
        if (name) add({ name, shape: block.kind === 'set' ? shapeOfValue(block.value, vars) : shapeOfWrite(block) ?? ANY, source: labelOf(block), blockId: block.id, icon: iconOf(block) });
    };
    const contains = (blocks: Block[]): boolean => blocks === list || blocks.some(b => childLists(b).some(l => contains(l.blocks)));
    const everything = (blocks: Block[]) => {
        for (const b of blocks) { saved(b); for (const l of childLists(b)) everything(l.blocks); }
    };
    const visit = (blocks: Block[]): boolean => {
        for (let i = 0; i < blocks.length; i++) {
            if (blocks === list && i === index) return true;
            const block = blocks[i];
            const lists = childLists(block);
            const inside = lists.find(l => contains(l.blocks));
            if (!inside) {
                saved(block);
                if (block.kind === 'code') for (const name of declaredNames(block.code)) add({ name, shape: ANY, source: 'Custom code', blockId: block.id, icon: 'code' });
                for (const l of lists) everything(l.blocks);
                continue;
            }
            // The point is inside this block.
            if (block.kind === 'event') saved(block);
            if (block.kind === 'forEach') {
                const listShape = shapeOfValue(block.list, vars);
                add({ name: block.item, shape: listShape.type === 'array' ? listShape.of : ANY, source: 'Each item', blockId: block.id, icon: 'repeat' });
            }
            if (block.kind === 'repeat') add({ name: block.counter, shape: { type: 'number' }, source: 'Round number', blockId: block.id, icon: 'repeat-1' });
            // Other branches (the No path, a parallel branch) haven't run when this one does.
            if (block.kind === 'try' && inside.key === 'handler') add({ name: block.errorName, shape: { type: 'object', fields: [{ name: 'name', shape: { type: 'string' } }, { name: 'message', shape: { type: 'string' } }] }, source: 'The error', blockId: block.id, icon: 'octagon-x' });
            const found = visit(inside.blocks);
            // What the rest of the loop saves is there too, from the round before.
            if (isLoop(block)) for (const v of savedInside(block)) if (!vars.some(x => x.name === v.name)) vars.push(v);
            return found;
        }
        return blocks === list;
    };
    visit(doc.body);
    return vars;
}

const isLoop = (block: Block) => block.kind === 'forEach' || block.kind === 'repeat' || block.kind === 'while';

/** The values a loop's steps save, which its next round (and a `while` condition) can see. */
export function savedInside(loop: Block): Variable[] {
    const found = new Map<string, Variable>();
    const visit = (block: Block) => {
        const name = block.kind === 'call' || block.kind === 'event' ? block.saveAs : block.kind === 'set' ? block.name : undefined;
        if (name && !found.has(name)) found.set(name, { name, shape: shapeOfWrite(block) ?? ANY, source: 'From the round before', blockId: block.id, icon: 'repeat' });
        for (const l of childLists(block)) l.blocks.forEach(visit);
    };
    for (const l of childLists(loop)) l.blocks.forEach(visit);
    return [...found.values()];
}

/** Leaf paths of a variable for the data picker: `review`, `review.score`, `review.feedback`. */
export function pathsOf(v: Variable, max = 30): { path: string; shape: Shape }[] {
    const out: { path: string; shape: Shape }[] = [];
    const walk = (path: string, shape: Shape, depth: number) => {
        if (out.length >= max) return;
        out.push({ path, shape });
        if (shape.type === 'object' && depth < 3) for (const f of shape.fields) walk(`${path}.${f.name}`, f.shape, depth + 1);
    };
    walk(v.name, v.shape, 0);
    return out;
}

export function describeShape(shape: Shape): string {
    switch (shape.type) {
        case 'string': return 'text';
        case 'number': return 'number';
        case 'boolean': return 'yes/no';
        case 'array': return `list of ${describeShape(shape.of)}`;
        case 'object': return 'group';
        case 'null': return 'empty';
        default: return 'value';
    }
}
