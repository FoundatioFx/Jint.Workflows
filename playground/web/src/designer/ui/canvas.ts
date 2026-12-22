// Lays the flow out top to bottom and draws it: cards, the lines between them, branch columns,
// loop frames and the "+" slots. The layout is computed from the tree, so nobody ever drags a
// card into position or untangles lines.
import type { Catalog } from '../catalog';
import { alwaysEnds, childLists, countInside, ends, type Block, type Doc } from '../model';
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
    canDrop(slot: Slot): boolean;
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
    place(x: number, y: number): void;
}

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
    private tx = 0;
    private ty = 24;
    private zoom = 1;
    private placed = false;
    private size = { w: 0, h: 0 };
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
        new ResizeObserver(() => { if (this.unmeasured && this.el.offsetHeight) { this.render(); this.fit(true); } }).observe(this.el);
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
        const doc = this.host.doc();
        // Drawing replaces every card; keep the keyboard on the one that had it.
        const focused = (document.activeElement as HTMLElement | null)?.closest?.('.card') as HTMLElement | null;
        const refocus = focused && this.world.contains(focused) ? focused.dataset.id : undefined;
        this.world.replaceChildren(this.lines);
        this.lines.replaceChildren();
        this.cards.clear();
        this.edges = [];
        this.labels = [];
        this.slots = [];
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
        const layoutRoot = this.layoutList(doc.body, () => this.host.runPhase() === 'completed', 'root');
        const end = h('div', { class: 'end-pill' }, 'End');
        if (!layoutRoot.ends) this.world.append(end);

        const startH = heights.get(start)!;
        const width = Math.max(CARD_W, layoutRoot.w) + 160;
        const cx = width / 2;
        start.style.transform = `translate(${cx - CARD_W / 2}px, 0px)`;
        layoutRoot.place(cx - layoutRoot.cx, startH);
        let height = startH + layoutRoot.h;
        if (!layoutRoot.ends) {
            end.style.transform = `translate(${cx - 32}px, ${height}px)`;
            height += 40;
        }
        this.size = { w: width, h: height + 80 };
        this.world.style.width = `${width}px`;
        this.world.style.height = `${this.size.h}px`;
        this.lines.setAttribute('width', String(width));
        this.lines.setAttribute('height', String(this.size.h));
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

        if (!this.placed) { this.placed = true; requestAnimationFrame(() => this.fit(true)); }
        else this.apply();
        this.paint();
        this.updateSelection();
        if (refocus) (this.cards.get(refocus) ?? this.el).focus({ preventScroll: true });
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
            dataset: { id: block.id, label: `${num ? `Step ${num}: ` : ''}${title}${errors.length ? ', needs attention' : ''}` }, tabindex: 0, role: 'group', draggable: !readOnly, style: `--accent: ${color}; width: ${CARD_W}px`,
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
        card.addEventListener('dragstart', e => {
            e.dataTransfer!.setData('application/x-designer-move', block.id);
            e.dataTransfer!.effectAllowed = 'move';
            card.classList.add('drag-source');
        });
        card.addEventListener('dragend', () => card.classList.remove('drag-source'));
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
            place: (x, y) => {
                let cy = y;
                let broken = false;
                items.forEach((item, i) => {
                    const target = list[i].id;
                    if (!broken) this.edges.push({ d: `M ${x + cx} ${cy} V ${cy + GAP}`, taken: () => this.visited(target) });
                    this.slot({ list, index: i }, x + cx, cy + GAP / 2, `${key}:${i}`);
                    item.place(x + cx - item.cx, cy + GAP);
                    cy += GAP + item.h;
                    if (item.ends) broken = true;
                });
                if (hint) {
                    const button = h('button', { class: 'first-step', style: `transform: translate(${x + cx - CARD_W / 2}px, ${y + GAP}px); width: ${CARD_W}px` },
                        iconEl('plus', 18), h('span', null, h('strong', null, 'Add your first step'), h('span', { class: 'muted' }, 'or drag one in from the left')));
                    button.addEventListener('click', e => { e.stopPropagation(); this.host.insertAt({ list, index: 0 }, button.getBoundingClientRect()); });
                    this.world.append(button);
                    this.edges.push({ d: `M ${x + cx} ${y} V ${y + GAP}`, taken: () => false });
                    this.edges.push({ d: `M ${x + cx} ${y + GAP + 64} V ${y + height}`, taken: pastEnd });
                    return;
                }
                if (!broken) this.edges.push({ d: `M ${x + cx} ${cy} V ${y + height}`, taken: pastEnd });
                this.slot({ list, index: items.length }, x + cx, empty ? y + height / 2 : cy + GAP / 2, `${key}:${items.length}`);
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
                place: (x, y) => { card.style.transform = `translate(${x}px, ${y}px)`; },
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
                card.style.transform = `translate(${x + cx - CARD_W / 2}px, ${y}px)`;
                const fx = x + cx - inner.w / 2 - FRAME_PAD - 14;
                const fw = inner.w + FRAME_PAD * 2 + 28;
                const fy = y + cardH + 9;
                const frame = h('div', { class: 'loop-frame', style: `transform: translate(${fx}px, ${fy}px); width: ${fw}px; height: ${inner.h + FRAME_PAD + 4}px` },
                    h('span', { class: 'loop-label' }, block.kind === 'forEach' ? 'each item' : block.kind === 'repeat' ? 'each round' : 'while true'));
                this.world.prepend(frame);
                this.edges.push({ d: `M ${x + cx} ${y + cardH} V ${y + top}`, taken: () => this.visited(block.id) && (body.length ? this.visited(body[0].id) : true) });
                inner.place(x + cx - inner.cx, y + top);
                const bottom = y + top + inner.h;
                const lx = fx + 14;
                this.edges.push({ d: rounded([[x + cx, bottom - GAP / 2 + 6], [x + cx, bottom - 6], [lx, bottom - 6], [lx, y + top + 6], [x + cx - 6, y + top + 6]]), kind: 'loop', taken: () => (this.loopRounds(block) > 1) });
                this.edges.push({ d: `M ${x + cx} ${bottom} V ${y + hgt}`, taken: pastEnd });
            },
        };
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
                card.style.transform = `translate(${x + cx - CARD_W / 2}px, ${y}px)`;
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
                    this.world.append(bar);
                }
                if (!allEnd || parallel) this.edges.push({ d: `M ${x + cx} ${y + joinY} V ${y + hgt}`, taken: pastEnd });
                if ((parallel || block.kind === 'switch') && !this.host.readOnly()) {
                    const add = h('button', { class: 'add-branch', title: parallel ? 'Add a branch' : 'Add a path', style: `transform: translate(${bx - HGAP + 12}px, ${y + labelY - 2}px)`, onclick: (e: Event) => { e.stopPropagation(); this.host.addBranch(block.id); } }, parallel ? '+ branch' : '+ path');
                    this.world.append(add);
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
            if (!this.host.canDrop(slot)) return;
            e.preventDefault();
            e.dataTransfer!.dropEffect = e.dataTransfer!.types.includes('application/x-designer-move') ? 'move' : 'copy';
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

    updateSelection() {
        const selected = this.host.selected();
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
        this.tx = start ? vw / 2 - (start.x + CARD_W / 2) * this.zoom : (vw - this.size.w * this.zoom) / 2;
        this.ty = 24;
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

    private apply(animate = false) {
        this.world.classList.toggle('animate', animate);
        this.world.style.transform = `translate(${this.tx}px, ${this.ty}px) scale(${this.zoom})`;
        this.zoomLabel.textContent = `${Math.round(this.zoom * 100)}%`;
        if (this.placedAt !== this.zoom) {
            this.placedAt = this.zoom;
            for (const b of this.bubbles) { const at = this.placeOf(b.dataset.card!); if (at) this.placeBubble(b, at.x, at.y, b.dataset.card!); }
        }
        if (animate) setTimeout(() => this.world.classList.remove('animate'), 260);
    }

    private bindPanZoom() {
        let drag: { x: number; y: number; tx: number; ty: number; id: number } | undefined;
        this.el.addEventListener('pointerdown', e => {
            const target = e.target as HTMLElement;
            if (e.button !== 0 && e.button !== 1) return;
            if (target.closest('.card, .slot, button, input, select, textarea, .run-bubble')) return;
            drag = { x: e.clientX, y: e.clientY, tx: this.tx, ty: this.ty, id: e.pointerId };
            this.el.setPointerCapture(e.pointerId);
            this.el.classList.add('panning');
        });
        this.el.addEventListener('pointermove', e => {
            if (!drag || e.pointerId !== drag.id) return;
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
