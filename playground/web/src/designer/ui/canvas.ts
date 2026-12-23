// Lays the flow out top to bottom and draws it: cards, the lines between them, branch columns,
// loop frames and the "+" slots. The layout is computed from the tree. A card can be dragged somewhere
// else; the design keeps how far, and the lines and frames follow it.
import type { Catalog } from '../catalog';
import { alwaysEnds, childLists, countInside, ends, type Block, type Doc, type Offset } from '../model';
import type { RunView } from '../trace';
import type { Problem } from '../validate';
import { itemFor, summarize, type Phrase } from './blocks';
import { h, svg } from './dom';
import { icon as iconEl } from './icons';

const CARD_W = 272;
const GAP = 46;
const HGAP = 34;
const LABEL_H = 26;
const FRAME_PAD = 20;
/** How close to the edge of the view a dragged card scrolls it. */
const EDGE = 48;

export interface Slot { list: Block[]; index: number }

export interface CanvasHost {
    doc(): Doc;
    catalog: Catalog;
    readOnly(): boolean;
    selected(): string | undefined;
    collapsed: Set<string>;
    problems(): Map<string, Problem[]>;
    numbers(): Map<string, number>;
    select(id: string | undefined): void;
    insertAt(slot: Slot, anchor: DOMRect): void;
    drop(slot: Slot, data: DataTransfer): void;
    /** Whether dropping a step on this slot moves it somewhere else in the flow. */
    canMove(id: string, slot: Slot): boolean;
    moveTo(id: string, slot: Slot): void;
    /** A card was dragged to this offset from its arranged place. */
    place(id: string, offset: Offset): void;
    cardMenu(id: string, anchor: HTMLElement): void;
    addBranch(id: string): void;
    toggleCollapse(id: string): void;
    runView(): RunView | undefined;
    runPhase(): 'idle' | 'running' | 'suspended' | 'completed' | 'faulted';
    /** Extra content shown beside a card during a run (waiting actions, call details). */
    runBubble(id: string): HTMLElement | undefined;
}

interface Item {
    w: number;
    h: number;
    cx: number;
    ends: boolean;
    /** `from`: where the line into a list starts, when that isn't the top of it. */
    place(x: number, y: number, from?: Point): void;
}

type Point = [number, number];
interface Rect { x: number; y: number; w: number; h: number }

interface Edge { d: string; taken: () => boolean; kind?: 'loop' | 'dim' }
interface Label { text: string; x: number; y: number; taken: () => boolean; empty?: boolean }

export class Canvas {
    readonly el: HTMLElement;
    private world: HTMLElement;
    private lines: SVGSVGElement;
    private cards = new Map<string, HTMLElement>();
    private edges: (Edge & { path?: SVGPathElement })[] = [];
    private labels: (Label & { node: HTMLElement })[] = [];
    private slots: { slot: Slot; node: HTMLElement }[] = [];
    private bubbles: HTMLElement[] = [];
    private bubbleRects = new Map<string, Rect>();
    private tx = 0;
    private ty = 24;
    private zoom = 1;
    private placed = false;
    private size: Rect = { x: 0, y: 0, w: 0, h: 0 };
    /** What the layout adds around the cards: loop frames, bars, buttons. */
    private decor: HTMLElement[] = [];
    /** Where cards and loop frames are. */
    private rects = new Map<string, Rect>();
    private moving: { id: string; offset: Offset; slot?: { slot: Slot; node: HTMLElement } } | undefined;
    private cancelMove: (() => void) | undefined;
    private dragging = false;
    readonly zoomLabel = h('span', { class: 'zoom-label' }, '100%');

    private host: CanvasHost;

    constructor(host: CanvasHost) {
        this.host = host;
        this.lines = svg('svg', { class: 'lines' });
        this.world = h('div', { class: 'world' });
        this.world.append(this.lines);
        this.el = h('div', { class: 'canvas', tabindex: 0, 'aria-label': 'Flow' }, this.world);
        this.bindPanZoom();
        this.el.addEventListener('click', e => { if (e.target === this.el || e.target === this.world || e.target === this.lines) host.select(undefined); });
        this.el.addEventListener('dragover', e => { if (!this.dragging) { this.dragging = true; this.el.classList.add('dragging'); } e.preventDefault(); });
        this.el.addEventListener('dragleave', e => { if (!this.el.contains(e.relatedTarget as Node)) this.endDrag(); });
        this.el.addEventListener('drop', () => this.endDrag());
        document.addEventListener('dragend', () => this.endDrag());
        // Cards have no height until the canvas is on the page, so a design drawn before then is drawn again. This runs before the browser paints.
        new ResizeObserver(() => { if (this.unmeasured && this.el.offsetHeight) { this.render(); this.fit(true); } else if (this.placed) this.apply(); }).observe(this.el);
    }

    /** Drawn while the canvas wasn't on the page, so no card had a height. */
    private unmeasured = false;

    private endDrag() {
        this.dragging = false;
        this.el.classList.remove('dragging');
        for (const s of this.slots) s.node.classList.remove('drop-target');
    }

    // ---- Rendering ----

    render() {
        this.cancelMove?.();
        const doc = this.host.doc();
        // Drawing replaces every card; keep the keyboard on the one that had it.
        const focused = (document.activeElement as HTMLElement | null)?.closest?.('.card') as HTMLElement | null;
        const refocus = focused && this.world.contains(focused) ? focused.dataset.id : undefined;
        this.world.replaceChildren(this.lines);
        this.cards.clear();
        this.bubbles = [];
        const readOnly = this.host.readOnly();
        this.el.classList.toggle('read-only', readOnly);

        // Build every card first, then measure them all in one go.
        const start = this.startCard(doc);
        this.world.append(start);
        const build = (blocks: Block[]) => {
            for (const b of blocks) {
                this.card(b);
                if (!this.host.collapsed.has(b.id)) for (const l of childLists(b)) build(l.blocks);
            }
        };
        build(doc.body);
        const heights = new Map<HTMLElement, number>();
        for (const card of this.cards.values()) heights.set(card, card.offsetHeight);
        this.measured = heights;
        this.unmeasured = !this.el.offsetHeight;
        this.arrange();

        if (!this.placed) { this.placed = true; requestAnimationFrame(() => this.fit(true)); }
        else this.apply();
        this.updateSelection();
        if (refocus) (this.cards.get(refocus) ?? this.el).focus({ preventScroll: true });
    }

    /** Puts the cards in place and draws everything between them. */
    private arrange() {
        const doc = this.host.doc();
        const readOnly = this.host.readOnly();
        for (const node of [...this.decor, ...this.labels.map(l => l.node), ...this.slots.map(s => s.node)]) node.remove();
        this.lines.replaceChildren();
        this.edges = [];
        this.labels = [];
        this.slots = [];
        this.decor = [];
        this.rects.clear();
        const start = this.cards.get('start')!;
        const layoutRoot = this.layoutList(doc.body, () => this.host.runPhase() === 'completed', 'root');
        const end = h('div', { class: 'end-pill' }, 'End');
        if (!layoutRoot.ends) this.decorate(end);

        const startH = this.heightOf(start);
        const width = Math.max(CARD_W, layoutRoot.w) + 160;
        const cx = width / 2;
        const startAt = this.offsetOf('start');
        this.putCard('start', cx - CARD_W / 2 + startAt.x, startAt.y);
        layoutRoot.place(cx - layoutRoot.cx, startH, [cx + startAt.x, startH + startAt.y]);
        let height = startH + layoutRoot.h;
        if (!layoutRoot.ends) {
            // The end stays under the last step.
            const last = doc.body.length ? this.offsetOf(doc.body[doc.body.length - 1].id) : startAt;
            end.style.transform = `translate(${cx - 32 + last.x}px, ${height + last.y}px)`;
            this.rects.set('end', { x: cx - 32 + last.x, y: height + last.y, w: 64, h: 40 });
            height += 40;
        }
        // Cards dragged outside the arranged diagram make it bigger.
        this.size = union([{ x: 0, y: 0, w: width, h: height + 80 }, ...[...this.rects.values()].map(r => ({ x: r.x - 24, y: r.y, w: r.w + 48, h: r.h + 24 }))]);
        this.world.style.width = `${width}px`;
        this.world.style.height = `${height + 80}px`;
        this.lines.setAttribute('width', String(width));
        this.lines.setAttribute('height', String(height + 80));
        for (const e of this.edges) {
            const path = svg('path', { d: e.d, class: `edge ${e.kind ?? ''}` });
            if (e.kind === 'loop') path.setAttribute('marker-end', 'url(#loop-arrow)');
            this.lines.append(path);
            e.path = path;
        }
        const defs = svg('defs');
        const marker = svg('marker', { id: 'loop-arrow', viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 6, markerHeight: 6, orient: 'auto-start-reverse' });
        marker.append(svg('path', { d: 'M 0 0 L 10 5 L 0 10 z', class: 'arrow' }));
        defs.append(marker);
        this.lines.prepend(defs);
        for (const l of this.labels) this.world.append(l.node);
        if (!readOnly) for (const s of this.slots) this.world.append(s.node);

        this.paint();
    }

    private decorate(node: HTMLElement) { this.decor.push(node); this.world.append(node); }

    /** How far a card was dragged from its arranged place. */
    private offsetOf(id: string): Offset { return (this.moving?.id === id ? this.moving.offset : this.host.doc().layout?.[id]) ?? { x: 0, y: 0 }; }

    private putCard(id: string, x: number, y: number) {
        const card = this.cards.get(id)!;
        card.style.transform = `translate(${x}px, ${y}px)`;
        this.rects.set(id, { x, y, w: CARD_W, h: this.heightOf(card) });
    }

    private measured = new Map<HTMLElement, number>();
    private heightOf(card: HTMLElement) { return this.measured.get(card) ?? 64; }

    private startCard(doc: Doc): HTMLElement {
        const inputs = doc.params.map(p => p.name);
        const problems = this.host.problems().get('start') ?? [];
        const card = h('div', { class: `card start-card ${this.host.selected() === 'start' ? 'selected' : ''}`, dataset: { id: 'start', label: doc.mode === 'workflow' ? 'When the workflow starts' : 'When the script runs' }, tabindex: 0, role: 'group', style: '--accent: #22c55e' },
            h('div', { class: 'card-head' }, h('span', { class: 'card-icon' }, iconEl('play', 14)), h('span', { class: 'card-title' }, doc.mode === 'workflow' ? 'When the workflow starts' : 'When the script runs'), this.statusBadge()),
            h('div', { class: 'card-summary' }, inputs.length ? ['with ', ...inputs.flatMap((n, i) => [i ? ', ' : '', h('span', { class: 'chip ref' }, n)])] : 'with no inputs'),
            problems.length ? h('div', { class: 'card-foot' }, h('span', { class: 'problem-badge' }, `⚠ ${problems.length}`)) : null);
        card.addEventListener('click', e => { e.stopPropagation(); this.host.select('start'); });
        card.addEventListener('keydown', e => { if (e.key === 'Enter') this.host.select('start'); });
        this.cards.set('start', card);
        card.style.width = `${CARD_W}px`;
        return card;
    }

    private statusBadge() { return h('span', { class: 'card-status', 'aria-hidden': 'true' }); }

    private card(block: Block): HTMLElement {
        const { label, icon, color } = itemFor(block, this.host.catalog);
        const { title, summary } = summarize(block, this.host.catalog);
        const problems = this.host.problems().get(block.id) ?? [];
        const errors = problems.filter(p => p.severity === 'error');
        const readOnly = this.host.readOnly();
        const lists = childLists(block);
        const collapsed = this.host.collapsed.has(block.id);
        const saved = (block.kind === 'call' || block.kind === 'event') ? block.saveAs : undefined;
        const num = this.host.numbers().get(block.id);
        const card = h('div', {
            class: `card kind-${block.kind} ${this.host.selected() === block.id ? 'selected' : ''} ${errors.length ? 'has-error' : problems.length ? 'has-warning' : ''}`,
            dataset: { id: block.id, label: `${num ? `Step ${num}: ` : ''}${title}${errors.length ? ', needs attention' : ''}` }, tabindex: 0, role: 'group', style: `--accent: ${color}; width: ${CARD_W}px`,
        },
            h('div', { class: 'card-head' },
                h('span', { class: 'card-icon', title: label }, iconEl(icon, 15)),
                h('span', { class: 'card-title' }, title),
                num ? h('span', { class: 'card-num', title: `Step ${num}` }, String(num)) : null,
                this.statusBadge(),
                !readOnly ? h('button', { class: 'card-more', 'aria-label': 'More actions', title: 'More actions', onclick: (e: Event) => { e.stopPropagation(); this.host.cardMenu(block.id, e.currentTarget as HTMLElement); } }, iconEl('ellipsis')) : null),
            h('div', { class: 'card-summary' }, renderPhrase(summary)),
            (saved || problems.length || lists.length) ? h('div', { class: 'card-foot' },
                saved ? h('span', { class: 'save-chip', title: 'Saved as' }, '→ ', saved) : null,
                problems.length ? h('span', { class: `problem-badge ${errors.length ? '' : 'warning'}`, title: problems.map(p => p.message).join('\n') }, `${errors.length ? '⚠' : '•'} ${errors.length ? 'Needs attention' : 'Check'}`) : null,
                lists.length ? h('button', { class: 'collapse-toggle', title: collapsed ? 'Show the steps inside' : 'Hide the steps inside', 'aria-expanded': String(!collapsed), onclick: (e: Event) => { e.stopPropagation(); this.host.toggleCollapse(block.id); } },
                    collapsed ? `▸ ${countInside(block)} inside` : '▾') : null) : null,
            block.note ? h('div', { class: 'card-note' }, block.note) : null);
        card.addEventListener('click', e => { e.stopPropagation(); this.host.select(block.id); });
        card.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target === card) this.host.select(block.id); });
        this.cards.set(block.id, card);
        this.world.append(card);
        return card;
    }

    // ---- Layout ----

    private visited = (id: string) => !!this.host.runView()?.blocks.has(id);
    private taken = (id: string, key: string) => !!this.host.runView()?.taken.has(`${id}:${key}`);

    private layoutList(list: Block[], pastEnd: () => boolean, key: string): Item {
        const items = list.map((b, i) => this.layoutBlock(b, () => i + 1 < list.length ? this.visited(list[i + 1].id) || this.reachedAfter(list, i + 1) : pastEnd()));
        const w = Math.max(CARD_W, ...items.map(i => i.w));
        const cx = w / 2;
        const empty = !items.length;
        // A blank design gets a big, obvious first step instead of a lone "+".
        const hint = empty && key === 'root' && !this.host.readOnly();
        const height = hint ? GAP * 2 + 64 : empty ? GAP + 6 : items.reduce((sum, it) => sum + it.h + GAP, GAP);
        const listEnds = items.some(i => i.ends);
        return {
            w, h: height, cx, ends: listEnds,
            place: (x, y, from = [x + cx, y]) => {
                let cy = y;
                let broken = false;
                // The line into the next step starts where the last one ended up.
                let exit = from;
                items.forEach((item, i) => {
                    const target = list[i].id;
                    const off = this.offsetOf(target);
                    const line = connect(exit, [x + cx + off.x, cy + GAP + off.y]);
                    if (!broken) this.edges.push({ d: line.d, taken: () => this.visited(target) });
                    this.slot({ list, index: i }, ...line.mid, `${key}:${i}`);
                    // What's inside a step moves with it.
                    item.place(x + cx - item.cx + off.x, cy + GAP + off.y);
                    cy += GAP + item.h;
                    exit = [x + cx + off.x, cy + off.y];
                    if (item.ends) broken = true;
                });
                if (hint) {
                    const button = h('button', { class: 'first-step', style: `transform: translate(${x + cx - CARD_W / 2}px, ${y + GAP}px); width: ${CARD_W}px` },
                        iconEl('plus', 18), h('span', null, h('strong', null, 'Add your first step'), h('span', { class: 'muted' }, 'or drag one in from the left')));
                    button.addEventListener('click', e => { e.stopPropagation(); this.host.insertAt({ list, index: 0 }, button.getBoundingClientRect()); });
                    this.decorate(button);
                    this.edges.push({ d: connect(from, [x + cx, y + GAP]).d, taken: () => false });
                    this.edges.push({ d: connect([x + cx, y + GAP + 64], [x + cx + (from[0] - x - cx), y + height + (from[1] - y)]).d, taken: pastEnd });
                    return;
                }
                // The end of the whole flow follows its last step; a branch or loop still ends where it did.
                const line = connect(exit, key === 'root' ? [exit[0], exit[1] + y + height - cy] : [x + cx, y + height]);
                if (!broken) this.edges.push({ d: line.d, taken: pastEnd });
                this.slot({ list, index: items.length }, ...(broken ? [exit[0], exit[1] + GAP / 2] as Point : line.mid), `${key}:${items.length}`);
            },
        };
    }

    /** True when the run got to or past `list[index]`. */
    private reachedAfter(list: Block[], index: number): boolean {
        for (let i = index; i < list.length; i++) if (this.visited(list[i].id)) return true;
        return false;
    }

    private layoutBlock(block: Block, pastEnd: () => boolean): Item {
        const card = this.cards.get(block.id)!;
        const lists = childLists(block);
        const collapsed = this.host.collapsed.has(block.id);
        const blockEnds = ends(block);
        if (!lists.length || collapsed) {
            return {
                w: CARD_W, h: this.heightOf(card), cx: CARD_W / 2,
                ends: blockEnds || (collapsed && lists.length > 0 && block.kind !== 'parallel' && lists.every(l => alwaysEnds(l.blocks))),
                place: (x, y) => this.putCard(block.id, x, y),
            };
        }
        if (block.kind === 'forEach' || block.kind === 'repeat' || block.kind === 'while') return this.layoutLoop(block, card, lists[0].blocks, pastEnd);
        return this.layoutFork(block, card, lists, pastEnd);
    }

    private layoutLoop(block: Block, card: HTMLElement, body: Block[], pastEnd: () => boolean): Item {
        const inner = this.layoutList(body, () => this.visited(block.id) && (pastEnd() || (this.host.runView()?.blocks.get(block.id)?.visits ?? 0) > 0), `${block.id}:body`);
        const cardH = this.heightOf(card);
        const top = cardH + 18;
        const w = Math.max(CARD_W, inner.w + FRAME_PAD * 2 + 28);
        const cx = w / 2;
        const hgt = top + inner.h + FRAME_PAD;
        return {
            w, h: hgt, cx, ends: false,
            place: (x, y) => {
                this.putCard(block.id, x + cx - CARD_W / 2, y);
                this.edges.push({ d: `M ${x + cx} ${y + cardH} V ${y + top}`, taken: () => this.visited(block.id) && (body.length ? this.visited(body[0].id) : true) });
                inner.place(x + cx - inner.cx, y + top);
                const bottom = y + top + inner.h;
                // The frame stretches around steps dragged out of it.
                const inside = this.rectsIn(body).map(r => ({ x: r.x - FRAME_PAD - 28, y: r.y - FRAME_PAD, w: r.w + FRAME_PAD * 2 + 42, h: r.h + FRAME_PAD * 2 }));
                const f = union([{ x: x + cx - inner.w / 2 - FRAME_PAD - 14, y: y + cardH + 9, w: inner.w + FRAME_PAD * 2 + 28, h: inner.h + FRAME_PAD + 4 }, ...(this.anyMoved(body) ? inside : [])]);
                this.rects.set(`${block.id}:frame`, f);
                const frame = h('div', { class: 'loop-frame', style: `transform: translate(${f.x}px, ${f.y}px); width: ${f.w}px; height: ${f.h}px` },
                    h('span', { class: 'loop-label' }, block.kind === 'forEach' ? 'each item' : block.kind === 'repeat' ? 'each round' : 'while true'));
                this.decor.push(frame);
                this.world.prepend(frame);
                const lx = f.x + 14;
                this.edges.push({ d: rounded([[x + cx, bottom - GAP / 2 + 6], [x + cx, bottom - 6], [lx, bottom - 6], [lx, y + top + 6], [x + cx - 6, y + top + 6]]), kind: 'loop', taken: () => (this.loopRounds(block) > 1) });
                this.edges.push({ d: `M ${x + cx} ${bottom} V ${y + hgt}`, taken: pastEnd });
            },
        };
    }

    private anyMoved(blocks: Block[]): boolean {
        return blocks.some(b => { const o = this.offsetOf(b.id); return o.x !== 0 || o.y !== 0 || childLists(b).some(l => this.anyMoved(l.blocks)); });
    }

    /** Where the steps in a list are, with everything inside them. */
    private rectsIn(blocks: Block[]): Rect[] {
        return blocks.flatMap(b => [this.rects.get(b.id), this.rects.get(`${b.id}:frame`), ...childLists(b).flatMap(l => this.rectsIn(l.blocks))]).filter(r => !!r);
    }

    private blockById(id: string): Block | undefined {
        let found: Block | undefined;
        const visit = (blocks: Block[]) => { for (const b of blocks) { if (b.id === id) found = b; else for (const l of childLists(b)) visit(l.blocks); if (found) return; } };
        visit(this.host.doc().body);
        return found;
    }

    loopRounds(block: Block): number {
        const view = this.host.runView();
        if (!view) return 0;
        const lists = childLists(block);
        let max = 0;
        for (const b of lists[0]?.blocks ?? []) max = Math.max(max, view.blocks.get(b.id)?.visits ?? 0);
        return max;
    }

    private layoutFork(block: Block, card: HTMLElement, lists: ReturnType<typeof childLists>, pastEnd: () => boolean): Item {
        const branches = lists.map(l => ({ l, item: this.layoutList(l.blocks, () => this.taken(block.id, l.key) && pastEnd(), `${block.id}:${l.key}`) }));
        const cardH = this.heightOf(card);
        const forkY = cardH + 20;
        const labelY = forkY + 12;
        const listTop = labelY + LABEL_H;
        const totalW = branches.reduce((s, b) => s + b.item.w, 0) + HGAP * (branches.length - 1);
        const extra = block.kind === 'parallel' || block.kind === 'switch' ? 44 : 0;
        const w = Math.max(CARD_W, totalW + extra * 2);
        const cx = w / 2;
        const maxH = Math.max(...branches.map(b => b.item.h));
        const parallel = block.kind === 'parallel';
        const allEnd = !parallel && branches.every(b => b.item.ends);
        const joinY = listTop + maxH + (parallel ? 34 : 16);
        const hgt = allEnd ? listTop + maxH : joinY;
        const labels = branchLabels(block, lists);
        return {
            w, h: hgt, cx, ends: allEnd,
            place: (x, y) => {
                this.putCard(block.id, x + cx - CARD_W / 2, y);
                let bx = x + (w - totalW) / 2;
                branches.forEach(({ l, item }, k) => {
                    const bcx = bx + item.cx;
                    const taken = () => this.taken(block.id, l.key);
                    this.edges.push({ d: rounded([[x + cx, y + cardH], [x + cx, y + forkY], [bcx, y + forkY], [bcx, y + listTop]]), taken });
                    this.labels.push({ text: labels[k], x: bcx, y: y + labelY, taken, empty: !l.blocks.length, node: h('div', { class: 'branch-label' }, labels[k]) } as Label & { node: HTMLElement });
                    item.place(bx, y + listTop);
                    if (!item.ends) this.edges.push({ d: rounded([[bcx, y + listTop + item.h], [bcx, y + joinY], [x + cx, y + joinY]]), taken: () => taken() && pastEnd() });
                    bx += item.w + HGAP;
                });
                if (parallel) {
                    const bar = h('div', { class: 'join-bar', style: `transform: translate(${x + (w - totalW) / 2 + branches[0].item.cx - 6}px, ${y + joinY - 4}px); width: ${totalW - branches[0].item.cx - branches[branches.length - 1].item.w + branches[branches.length - 1].item.cx + 12}px` }, h('span', null, 'wait for all'));
                    this.decorate(bar);
                }
                if (!allEnd || parallel) this.edges.push({ d: `M ${x + cx} ${y + joinY} V ${y + hgt}`, taken: pastEnd });
                if ((parallel || block.kind === 'switch') && !this.host.readOnly()) {
                    const add = h('button', { class: 'add-branch', title: parallel ? 'Add a branch' : 'Add a path', style: `transform: translate(${bx - HGAP + 12}px, ${y + labelY - 2}px)`, onclick: (e: Event) => { e.stopPropagation(); this.host.addBranch(block.id); } }, parallel ? '+ branch' : '+ path');
                    this.decorate(add);
                }
            },
        };
    }

    /** Says where the "+" is, for people who can't see it. */
    private slotLabel({ list, index }: Slot, key: string): string {
        const name = (b: Block) => `step ${this.host.numbers().get(b.id) ?? ''}, ${summarize(b, this.host.catalog).title}`;
        if (index < list.length) return `Add a step before ${name(list[index])}`;
        if (index > 0) return `Add a step after ${name(list[index - 1])}`;
        const parent = this.blockById(key.split(':')[0]);
        const branch = parent && childLists(parent).find(l => l.blocks === list);
        return parent && branch ? `Add the first step to “${branch.label}” of ${name(parent)}` : 'Add the first step';
    }

    private slot(slot: Slot, x: number, y: number, key: string) {
        const node = h('button', { class: 'slot', title: 'Add a step here', 'aria-label': this.slotLabel(slot, key), dataset: { slot: key }, style: `transform: translate(${x - 12}px, ${y - 12}px)` }, '+');
        node.addEventListener('click', e => { e.stopPropagation(); this.host.insertAt(slot, node.getBoundingClientRect()); });
        node.addEventListener('dragover', e => {
            e.preventDefault();
            e.dataTransfer!.dropEffect = 'copy';
            node.classList.add('drop-target');
        });
        node.addEventListener('dragleave', () => node.classList.remove('drop-target'));
        node.addEventListener('drop', e => { e.preventDefault(); e.stopPropagation(); this.endDrag(); this.host.drop(slot, e.dataTransfer!); });
        this.slots.push({ slot, node });
    }

    // ---- Run view ----

    /** Updates the run highlighting without laying anything out again. */
    paint() {
        const view = this.host.runView();
        const phase = this.host.runPhase();
        this.el.classList.toggle('run-mode', !!view);
        this.el.dataset.phase = phase;
        for (const b of this.bubbles) b.remove();
        this.bubbles = [];
        this.bubbleRects.clear();
        if (!view) this.lastBubble = undefined;
        for (const [id, card] of this.cards) {
            const run = view?.blocks.get(id);
            const visited = id === 'start' ? !!view?.started : !!run;
            card.classList.toggle('visited', !!view && visited);
            card.classList.toggle('unvisited', !!view && !visited);
            card.classList.toggle('current', !!view && view.current === id);
            card.classList.toggle('replayed', !!run?.replayedOnly);
            for (const s of ['running', 'waiting', 'failed', 'done']) card.classList.toggle(`status-${s}`, run?.status === s);
            const badge = card.querySelector('.card-status');
            if (badge) {
                const status = id === 'start' ? (view?.started ? 'done' : '') : run?.status ?? '';
                const icon = status === 'done' ? '✓' : status === 'running' ? '' : status === 'waiting' ? '⏸' : status === 'failed' ? '✕' : '';
                const block = id !== 'start' ? this.blockById(id) : undefined;
                const rounds = block && (block.kind === 'forEach' || block.kind === 'repeat' || block.kind === 'while') ? this.loopRounds(block) : 0;
                const visits = rounds ? `${rounds} round${rounds === 1 ? '' : 's'}` : run && run.visits > 1 && id !== 'start' ? `×${run.visits}` : '';
                badge.className = `card-status ${status}`;
                badge.textContent = `${visits ? visits + ' ' : ''}${icon}`;
                const said = status === 'done' ? 'ran' : status === 'running' ? 'running now' : status === 'waiting' ? 'waiting here' : status === 'failed' ? 'failed here' : view ? 'not run' : '';
                card.setAttribute('aria-label', [card.dataset.label, said && `${said}${visits ? ` ${visits.replace('×', '')}${rounds ? '' : ' times'}` : ''}`].filter(Boolean).join(', '));
                badge.setAttribute('title', status === 'done' ? `Ran${run && run.visits > 1 ? ` ${run.visits} times` : ''}${run?.replayedOnly ? ' (in an earlier activation)' : ''}` : status);
            }
            if (view) {
                const bubble = this.host.runBubble(id);
                if (bubble) {
                    const t = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(card.style.transform);
                    if (t) {
                        bubble.classList.add('run-bubble');
                        this.world.append(bubble);
                        this.bubbles.push(bubble);
                        bubble.dataset.card = id;
                        this.placeBubble(bubble, Number(t[1]), Number(t[2]), id);
                    }
                }
            }
        }
        for (const e of this.edges) e.path?.classList.toggle('taken', !!view && e.taken());
        for (const l of this.labels) l.node.classList.toggle('taken', !!view && l.taken());
        for (const l of this.labels) l.node.classList.toggle('not-taken', !!view && (phase === 'completed' || phase === 'faulted') && !l.taken());
        // Labels sit centered on their branch; set after measuring.
        for (const l of this.labels) { l.node.style.transform = `translate(${l.x - l.node.offsetWidth / 2}px, ${l.y}px)`; }
    }

    private placeOf(id: string): { x: number; y: number } | undefined {
        const t = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(this.cards.get(id)?.style.transform ?? '');
        return t ? { x: Number(t[1]), y: Number(t[2]) } : undefined;
    }

    /** Beside the card, on whichever side doesn't cover other cards, or under it when there's no room. Never smaller than full size. */
    private placeBubble(bubble: HTMLElement, x: number, y: number, id: string) {
        const scale = Math.max(1, 1 / this.zoom);
        const w = 300 * scale;
        const hgt = bubble.offsetHeight * scale;
        const own = this.heightOf(this.cards.get(id)!);
        const below = this.el.clientWidth < 300 + (CARD_W + 14) * this.zoom + 48;
        bubble.classList.toggle('below', below);
        if (below) {
            bubble.classList.remove('left');
            const bx = x + (CARD_W - w) / 2;
            bubble.style.transform = `translate(${bx}px, ${y + own + 12}px) scale(${scale})`;
            this.bubbleRects.set(id, { x: bx, y: y + own + 12, w, h: hgt + 44 / this.zoom });
            // The form matters more than the card, and the zoom buttons sit over the bottom of the page.
            this.bringIn(id, bx, y + own + 12, w, hgt + 44 / this.zoom);
            return;
        }
        const rects = [...this.cards].filter(([other]) => other !== id).map(([, c]) => {
            const t = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(c.style.transform);
            return t ? { x: Number(t[1]), y: Number(t[2]), w: CARD_W, h: this.heightOf(c) } : undefined;
        }).filter(r => !!r);
        const hits = (bx: number) => rects.filter(r => bx < r.x + r.w && bx + w > r.x && y < r.y + r.h && y + hgt > r.y).length;
        const right = x + CARD_W + 14;
        const left = x - 14 - w;
        const useLeft = hits(right) > 0 && hits(left) < hits(right);
        bubble.classList.toggle('left', useLeft);
        const bx = useLeft ? left : right;
        bubble.style.transform = `translate(${bx}px, ${y}px) scale(${scale})`;
        this.bubbleRects.set(id, { x: bx, y, w, h: hgt });
        this.bringIn(id, Math.min(x, bx), y, CARD_W + w + 14, Math.max(hgt, own));
    }

    /** The first time a bubble shows up for a card, brings the card and the bubble into view. */
    private bringIn(id: string, x: number, y: number, w: number, h: number) {
        if (this.lastBubble === id) return;
        this.lastBubble = id;
        this.ensureVisible(x, y, w, h);
    }

    private lastBubble: string | undefined;

    /** Pans so a region of the world is on screen. */
    private ensureVisible(x: number, y: number, w: number, hgt: number) {
        const vw = this.el.clientWidth;
        const vh = this.el.clientHeight;
        const margin = 24;
        const sx = x * this.zoom + this.tx;
        const sy = y * this.zoom + this.ty;
        const sw = w * this.zoom;
        const sh = hgt * this.zoom;
        if (sx < margin) this.tx += margin - sx;
        else if (sx + sw > vw - margin) this.tx -= sx + sw - (vw - margin);
        if (sy < margin) this.ty += margin - sy;
        else if (sy + sh > vh - margin) this.ty -= Math.min(sy - margin, sy + sh - (vh - margin));
        this.apply(true);
    }

    // ---- Selection and viewport ----

    /** Cards that were selected, the last one on top: where cards overlap, the one picked comes to the front and stays there. */
    private raised: string[] = [];

    updateSelection() {
        const selected = this.host.selected();
        this.raised = this.raised.filter(id => id !== selected && this.cards.has(id));
        if (selected && this.cards.has(selected)) this.raised.push(selected);
        // Above the lines' "+" buttons and labels, which are at 1.
        this.raised.forEach((id, i) => { this.cards.get(id)!.style.zIndex = String(i + 2); });
        for (const [id, card] of this.cards) { card.classList.toggle('selected', id === selected); if (id === selected) card.setAttribute('aria-current', 'true'); else card.removeAttribute('aria-current'); }
    }

    /** Whether the step is drawn: not when it's inside one whose steps are hidden. */
    shows(id: string) { return this.cards.has(id); }

    focusCard(id: string) { this.cards.get(id)?.focus({ preventScroll: true }); }

    reveal(id: string) {
        const card = this.cards.get(id);
        if (!card) return;
        const bubble = this.bubbles.find(b => b.dataset.card === id);
        const at = this.placeOf(id);
        if (bubble && at) { this.lastBubble = undefined; this.placeBubble(bubble, at.x, at.y, id); return; }
        const t = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(card.style.transform);
        if (!t) return;
        const x = Number(t[1]) * this.zoom + this.tx;
        const y = Number(t[2]) * this.zoom + this.ty;
        const vw = this.el.clientWidth;
        const vh = this.el.clientHeight;
        const cw = CARD_W * this.zoom;
        const ch = card.offsetHeight * this.zoom;
        if (x < 20 || x + cw > vw - 20) this.tx += vw / 2 - (x + cw / 2);
        if (y < 20 || y + ch > vh - 20) this.ty += vh / 3 - y;
        this.apply(true);
    }

    fit(initial = false) {
        const vw = this.el.clientWidth || 800;
        const vh = this.el.clientHeight || 600;
        const scale = Math.min(1, (vw - 40) / this.size.w, initial ? 1 : (vh - 40) / this.size.h);
        // A design opens at a size you can read, from its first step, even when that leaves some of it off screen.
        this.zoom = Math.max(initial ? 0.8 : 0.3, scale);
        const start = initial && this.size.w * this.zoom > vw ? this.placeOf('start') : undefined;
        this.tx = start ? vw / 2 - (start.x + CARD_W / 2) * this.zoom : (vw - this.size.w * this.zoom) / 2 - this.size.x * this.zoom;
        this.ty = 24 - (initial ? (this.placeOf('start')?.y ?? 0) : this.size.y) * this.zoom;
        this.apply(!initial);
    }

    zoomBy(factor: number, cx = this.el.clientWidth / 2, cy = this.el.clientHeight / 2) {
        const next = Math.min(2, Math.max(0.25, this.zoom * factor));
        this.tx = cx - (cx - this.tx) * (next / this.zoom);
        this.ty = cy - (cy - this.ty) * (next / this.zoom);
        this.zoom = next;
        this.apply();
    }

    resetZoom() { this.zoomBy(1 / this.zoom); }

    /** The zoom the bubbles were last placed for. */
    private placedAt = 1;

    /** Keeps the flow in reach: the view goes a little past its edges, not off into empty space. */
    private keepInReach() {
        const [vw, vh] = [this.el.clientWidth, this.el.clientHeight];
        if (!vw || !vh || !this.size.w) return;
        const all = union([this.size, ...this.bubbleRects.values()]);
        const clamp = (pan: number, start: number, length: number, view: number) => {
            const [from, size] = [start * this.zoom, length * this.zoom];
            const past = Math.min(120, view / 4, size / 2);
            return Math.max(Math.min(0, view - size) - past, Math.min(Math.max(0, view - size) + past, pan + from)) - from;
        };
        this.tx = clamp(this.tx, all.x, all.w, vw);
        this.ty = clamp(this.ty, all.y, all.h, vh);
    }

    private apply(animate = false) {
        this.keepInReach();
        this.world.classList.toggle('animate', animate);
        this.world.style.transform = `translate(${this.tx}px, ${this.ty}px) scale(${this.zoom})`;
        this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
        if (this.placedAt !== this.zoom) {
            this.placedAt = this.zoom;
            for (const b of this.bubbles) { const at = this.placeOf(b.dataset.card!); if (at) this.placeBubble(b, at.x, at.y, b.dataset.card!); }
        }
        if (animate) setTimeout(() => this.world.classList.remove('animate'), 260);
    }

    // ---- Dragging cards ----

    /** Follows a pointer that went down on a card. It's a click until it moves a little. */
    private startMove(down: PointerEvent, card: HTMLElement) {
        const id = card.dataset.id!;
        const at = (e: PointerEvent): Point => {
            const box = this.el.getBoundingClientRect();
            return [(e.clientX - box.left - this.tx) / this.zoom, (e.clientY - box.top - this.ty) / this.zoom];
        };
        const [sx, sy] = at(down);
        const was = this.offsetOf(id);
        const from = this.rects.get(id)!;
        // It lines up with cards that aren't moving with it.
        const block = this.blockById(id);
        const carried = new Set([id]);
        if (block) for (const l of childLists(block)) { const visit = (bs: Block[]) => { for (const b of bs) { carried.add(b.id); childLists(b).forEach(c => visit(c.blocks)); } }; visit(l.blocks); }
        const others = [...this.rects].filter(([key]) => this.cards.has(key) && !carried.has(key)).map(([, r]) => ({ ...r }));
        let last = down;
        let frame = 0;
        let drawn = '';
        /** How hard the pointer pushes on an edge of the view, from -1 to 1. */
        const push = (at: number, from: number, to: number) => at < from + EDGE ? -Math.min(1, (from + EDGE - at) / EDGE) : at > to - EDGE ? Math.min(1, (at - to + EDGE) / EDGE) : 0;
        const pushes = (e: PointerEvent) => { const box = this.el.getBoundingClientRect(); return [push(e.clientX, box.left, box.right), push(e.clientY, box.top, box.bottom)]; };
        const held = pushes(down);
        let time = 0;
        const follow = (now: number) => {
            frame = requestAnimationFrame(follow);
            const passed = Math.min(50, now - (time || now));
            time = now;
            // At an edge the canvas scrolls along, so a card can go further than what's in view. A card picked up there waits until it's pushed on.
            const [dx, dy] = pushes(last).map((p, i) => p * held[i] > 0 ? Math.sign(p) * Math.max(0, Math.abs(p) - Math.abs(held[i])) : p);
            if (dx || dy) {
                this.tx -= dx * passed * 0.9;
                this.ty -= dy * passed * 0.9;
                this.apply();
            }
            if (drawn !== [last.clientX, last.clientY, this.tx, this.ty, this.zoom].join()) draw();
        };
        const draw = () => {
            drawn = [last.clientX, last.clientY, this.tx, this.ty, this.zoom].join();
            const [x, y] = at(last);
            const near = 7 / this.zoom;
            const snap = (v: number, to: number[]) => { const best = to.reduce((a, b) => Math.abs(b - v) < Math.abs(a - v) ? b : a, Infinity); return Math.abs(best - v) < near ? best : v; };
            const nx = snap(from.x + x - sx, others.map(r => r.x));
            const ny = snap(from.y + y - sy, others.map(r => r.y));
            this.moving = { id, offset: { x: was.x + nx - from.x, y: was.y + ny - from.y } };
            this.arrange();
            // Over a "+", dropping it moves the step there in the flow.
            const reach = 20 / this.zoom;
            const hit = this.slots.map(s => { const p = numbers(s.node.style.transform); return { s, far: Math.hypot(p.x + 12 - x, p.y + 12 - y) }; })
                .filter(({ s, far }) => far < reach && this.host.canMove(id, s.slot)).sort((a, b) => a.far - b.far)[0]?.s;
            hit?.node.classList.add('drop-target');
            this.moving.slot = hit;
        };
        const move = (e: PointerEvent) => {
            if (e.pointerId !== down.pointerId) return;
            last = e;
            if (!this.moving) {
                if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < 5) return;
                this.el.setPointerCapture(e.pointerId);
                this.el.classList.add('dragging', 'moving');
                card.classList.add('drag-source');
                draw();
                frame = requestAnimationFrame(follow);
            }
        };
        const stop = () => {
            cancelAnimationFrame(frame);
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
            window.removeEventListener('pointercancel', cancel);
            window.removeEventListener('keydown', key, true);
            this.cancelMove = undefined;
            this.moving = undefined;
            this.el.classList.remove('dragging', 'moving');
            card.classList.remove('drag-source');
        };
        const up = (e: PointerEvent) => {
            if (e.pointerId !== down.pointerId) return;
            if (this.moving) { last = e; draw(); }
            const done = this.moving;
            stop();
            if (!done) return;
            // The click that follows isn't one on the canvas.
            const swallow = (c: Event) => { c.stopPropagation(); c.preventDefault(); };
            window.addEventListener('click', swallow, { capture: true, once: true });
            setTimeout(() => window.removeEventListener('click', swallow, true));
            if (done.slot) this.host.moveTo(id, done.slot.slot);
            else this.host.place(id, done.offset);
            this.host.select(id);
        };
        const cancel = () => { const moved = !!this.moving; stop(); if (moved) { this.arrange(); this.apply(); } };
        const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && this.moving) { e.stopPropagation(); e.preventDefault(); cancel(); } };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', cancel);
        window.addEventListener('keydown', key, true);
        this.cancelMove = stop;
    }

    private bindPanZoom() {
        let drag: { x: number; y: number; tx: number; ty: number; id: number } | undefined;
        this.el.addEventListener('pointerdown', e => {
            const target = e.target as HTMLElement;
            if (e.button !== 0 && e.button !== 1) return;
            if (target.closest('.slot, button, input, select, textarea, .run-bubble')) return;
            const card = target.closest<HTMLElement>('.card');
            // A finger moves the card that's selected, and otherwise the canvas: cards can fill a phone's screen.
            const pans = e.button === 1 || (e.pointerType === 'touch' && card?.dataset.id !== this.host.selected());
            if (card && !pans) { if (!this.host.readOnly() && !this.cancelMove) this.startMove(e, card); return; }
            if (card && e.pointerType !== 'touch') return;
            drag = { x: e.clientX, y: e.clientY, tx: this.tx, ty: this.ty, id: e.pointerId };
            // On a card it's still a tap until it moves.
            if (!card) this.el.setPointerCapture(e.pointerId);
            this.el.classList.add('panning');
        });
        this.el.addEventListener('pointermove', e => {
            if (!drag || e.pointerId !== drag.id) return;
            if (!this.el.hasPointerCapture(e.pointerId)) {
                if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 8) return;
                this.el.setPointerCapture(e.pointerId);
            }
            this.tx = drag.tx + e.clientX - drag.x;
            this.ty = drag.ty + e.clientY - drag.y;
            this.apply();
        });
        const end = (e: PointerEvent) => { if (drag?.id === e.pointerId) { drag = undefined; this.el.classList.remove('panning'); } };
        this.el.addEventListener('pointerup', end);
        this.el.addEventListener('pointercancel', end);
        this.el.addEventListener('wheel', e => {
            if ((e.target as HTMLElement).closest('.run-bubble')) return;
            e.preventDefault();
            if (e.ctrlKey || e.metaKey) {
                const rect = this.el.getBoundingClientRect();
                this.zoomBy(Math.exp(-e.deltaY * 0.0025), e.clientX - rect.left, e.clientY - rect.top);
            } else {
                this.tx -= e.shiftKey ? e.deltaY : e.deltaX;
                this.ty -= e.shiftKey ? 0 : e.deltaY;
                this.apply();
            }
        }, { passive: false });
    }
}

function branchLabels(block: Block, lists: ReturnType<typeof childLists>): string[] {
    if (block.kind === 'switch') {
        return [...block.cases.map(c => c.values.map(v => v.t === 'text' ? (v.parts.join('') || '…') : v.t === 'number' ? String(v.v) : v.t === 'ref' ? v.path : v.t === 'bool' ? (v.v ? 'yes' : 'no') : '…').join(' or ')), 'Otherwise'];
    }
    if (block.kind === 'event') return ['When it arrives', 'If nobody responds'];
    return lists.map(l => l.label);
}

function union(rects: Rect[]): Rect {
    const x = Math.min(...rects.map(r => r.x));
    const y = Math.min(...rects.map(r => r.y));
    return { x, y, w: Math.max(...rects.map(r => r.x + r.w)) - x, h: Math.max(...rects.map(r => r.y + r.h)) - y };
}

function numbers(transform: string): { x: number; y: number } {
    const t = /translate\(([-\d.e]+)px, ([-\d.e]+)px\)/.exec(transform);
    return { x: Number(t?.[1] ?? 0), y: Number(t?.[2] ?? 0) };
}

/** A line from the bottom of one card to the top of another, wherever they are, and where its "+" goes. */
export function connect([fx, fy]: Point, [tx, ty]: Point): { d: string; mid: Point } {
    const mid: Point = [(fx + tx) / 2, (fy + ty) / 2];
    if (Math.abs(fx - tx) < 1 && ty >= fy) return { d: `M ${fx} ${fy} V ${ty}`, mid };
    if (ty - fy >= 24) return { d: rounded([[fx, fy], [fx, mid[1]], [tx, mid[1]], [tx, ty]]), mid };
    // The next card is beside this one or above it: go around, between them when there's room.
    const across = Math.abs(fx - tx) > CARD_W + 40 ? mid[0] : Math.max(fx, tx) + CARD_W / 2 + 26;
    return { d: rounded([[fx, fy], [fx, fy + 18], [across, fy + 18], [across, ty - 18], [tx, ty - 18], [tx, ty]]), mid: [across, mid[1]] };
}

/** An orthogonal path through the points with rounded corners. */
function rounded(points: [number, number][], r = 10): string {
    let d = `M ${points[0][0]} ${points[0][1]}`;
    for (let i = 1; i < points.length; i++) {
        const [x, y] = points[i];
        const next = points[i + 1];
        if (!next) { d += ` L ${x} ${y}`; break; }
        const [px, py] = points[i - 1];
        const inLen = Math.hypot(x - px, y - py);
        const outLen = Math.hypot(next[0] - x, next[1] - y);
        const rr = Math.min(r, inLen / 2, outLen / 2);
        if (rr < 0.5) { d += ` L ${x} ${y}`; continue; }
        const ax = x - Math.sign(x - px) * rr;
        const ay = y - Math.sign(y - py) * rr;
        const bx = x + Math.sign(next[0] - x) * rr;
        const by = y + Math.sign(next[1] - y) * rr;
        d += ` L ${ax} ${ay} Q ${x} ${y} ${bx} ${by}`;
    }
    return d;
}

export function renderPhrase(phrase: Phrase): (string | HTMLElement)[] {
    return phrase.map(p => typeof p === 'string' ? p : h('span', { class: `chip ${p.kind}`, title: p.chip }, p.chip.length > 48 ? p.chip.slice(0, 46) + '…' : p.chip));
}
