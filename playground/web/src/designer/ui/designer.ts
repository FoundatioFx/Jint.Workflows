// The designer component: toolbox, canvas and settings panel around one document. It knows
// nothing about how scripts run; a host gives it a catalog and, for the run view, a trace.
import type { Catalog } from '../catalog';
import { childLists, cloneBlock, countInside, findBlock, locate, placeAt, placeByNeighbor, pruneLayout, sameFlow, walk, type Block, type Doc, type Offset } from '../model';
import { scopeAt, useCatalog } from '../scope';
import type { RunView } from '../trace';
import { validate, type Problem } from '../validate';
import { categoriesFor, paletteFor, summarize, type PaletteItem } from './blocks';
import { Canvas, type Slot } from './canvas';
import { h, popover } from './dom';
import type { FieldEnv } from './fields';
import { inspectBlock, inspectStart } from './inspector';
import { icon, type IconName } from './icons';

export type RunPhase = 'idle' | 'running' | 'suspended' | 'completed' | 'faulted';

export interface DesignerOptions {
    catalog: Catalog;
    doc: Doc;
    onChange?(doc: Doc): void;
    /** Steps were dragged somewhere else: the design has to be saved, but its code is the same. */
    onArrange?(doc: Doc): void;
    onSelect?(id: string | undefined): void;
    /** The side panel while a run is shown (instead of the settings form). */
    runPanel?(selected: string | undefined): HTMLElement;
    /** Shown beside a card in the run view, like the buttons on a waiting step. */
    runBubble?(id: string): HTMLElement | undefined;
    /** A value seen at this path in the last run, for the data picker. */
    sample?(path: string): string | undefined;
    /** Tells the person something happened that the diagram doesn't show, like a copy. */
    notify?(message: string): void;
}

const CLIPBOARD = 'jint-designer-clipboard';

/** A version of the design to go back to. `opened`: opening another design is what lies between it and the next. */
interface Version { json: string; opened: boolean }

export class ScriptDesigner {
    readonly el: HTMLElement;
    readonly canvas: Canvas;
    private doc: Doc;
    private selectedId: string | undefined;
    private problems: Problem[] = [];
    private problemMap = new Map<string, Problem[]>();
    private numbers = new Map<string, number>();
    private collapsed = new Set<string>();
    private history: Version[] = [];
    private future: Version[] = [];
    private lastEdit = { key: '', at: 0 };
    private toolbox: HTMLElement;
    private side: HTMLElement;
    private run: { view: RunView; phase: RunPhase } | undefined;
    private readOnlyMode = false;
    private arrangeButton: HTMLButtonElement;

    private options: DesignerOptions;

    constructor(options: DesignerOptions) {
        this.options = options;
        useCatalog(options.catalog);
        this.doc = options.doc;
        this.canvas = new Canvas({
            doc: () => this.doc,
            catalog: options.catalog,
            readOnly: () => this.readOnlyMode || !!this.run,
            selected: () => this.selectedId,
            collapsed: this.collapsed,
            problems: () => this.problemMap,
            numbers: () => this.numbers,
            select: id => this.select(id),
            insertAt: (slot, anchor) => this.openAddMenu(slot, anchor),
            drop: (slot, data) => this.drop(slot, data),
            canMove: (id, slot) => this.canMove(id, slot),
            moveTo: (id, slot) => this.moveTo(id, slot),
            place: (id, offset) => this.place(id, offset),
            cardMenu: (id, anchor) => this.cardMenu(id, anchor),
            addBranch: id => this.addBranch(id),
            toggleCollapse: id => { this.collapsed.has(id) ? this.collapsed.delete(id) : this.collapsed.add(id); this.canvas.render(); },
            runView: () => this.run?.view,
            runPhase: () => this.run?.phase ?? 'idle',
            runBubble: id => this.options.runBubble?.(id),
        });
        this.toolbox = h('aside', { class: 'toolbox', 'aria-label': 'Steps you can add' });
        this.side = h('aside', { class: 'side', 'aria-label': 'Settings' });
        this.arrangeButton = h('button', { class: 'auto-arrange', title: 'Put every step back in its automatic place', 'aria-label': 'Auto arrange', onclick: () => this.autoArrange() }, icon('workflow', 14), h('span', null, 'Auto arrange'));
        const zoom = h('div', { class: 'zoom-controls' },
            h('button', { title: 'Zoom out', 'aria-label': 'Zoom out', onclick: () => this.canvas.zoomBy(1 / 1.2) }, '−'),
            h('button', { title: 'Actual size', onclick: () => this.canvas.resetZoom(), class: 'zoom-reset' }, this.canvas.zoomLabel),
            h('button', { title: 'Zoom in', 'aria-label': 'Zoom in', onclick: () => this.canvas.zoomBy(1.2) }, '+'),
            h('button', { title: 'Fit to screen', onclick: () => this.canvas.fit() }, 'Fit'),
            this.arrangeButton);
        this.el = h('div', { class: 'designer' }, this.toolbox, h('div', { class: 'canvas-wrap' }, this.canvas.el, zoom), this.side);
        // Shortcuts work wherever the focus is, unless someone is typing.
        document.addEventListener('keydown', e => {
            const target = e.target as HTMLElement;
            // Behind an open dialog, nothing changes.
            if (document.querySelector('dialog[open]')) return;
            // Undo and redo work from anywhere on the page (a toolbar button, say), except inside a dialog.
            const history = (e.ctrlKey || e.metaKey) && ['z', 'y'].includes(e.key.toLowerCase()) && !target.closest('[role="dialog"]');
            if (target === document.body || this.el.contains(target) || history) this.keydown(e);
        });
        this.refresh(true);
        this.renderToolbox();
    }

    // ---- Public API ----

    getDoc() { this.flush(); return this.doc; }

    /** Finishes redrawing after typing, so the problems and the host's copy are up to date. */
    flush() {
        if (!this.redraw) return;
        cancelAnimationFrame(this.redraw);
        this.redraw = 0;
        this.refresh();
        this.options.onChange?.(this.doc);
    }
    private redraw = 0;

    setDoc(doc: Doc, options: { history?: 'edit' | 'open' | 'clear' } = {}) {
        // Typing not drawn yet belongs to the design being replaced.
        cancelAnimationFrame(this.redraw);
        this.redraw = 0;
        const how = options.history ?? 'clear';
        if (how === 'clear') { this.history = []; this.future = []; }
        else this.snapshot('replace', how === 'open');
        const modeChanged = doc.mode !== this.doc.mode;
        this.doc = doc;
        this.collapsed.clear();
        if (this.selectedId && this.selectedId !== 'start' && !findBlock(doc.body, this.selectedId)) this.selectedId = undefined;
        this.refresh(true);
        if (modeChanged || how !== 'edit') this.renderToolbox();
    }

    get selected() { return this.selectedId; }
    get allProblems() { return this.problems; }

    select(id: string | undefined, options: { reveal?: boolean; focus?: boolean } = {}) {
        if (this.selectedId === id) { if (options.reveal && id) this.canvas.reveal(id); return; }
        this.flush();
        this.selectedId = id;
        this.canvas.updateSelection();
        this.renderSide();
        if (id && options.reveal) this.canvas.reveal(id);
        if (id && options.focus) this.canvas.focusCard(id);
        this.options.onSelect?.(id);
    }

    /** Shows a run on the canvas: the cards become read-only and light up as the trace arrives. */
    showRun(view: RunView | undefined, phase: RunPhase) {
        this.flush();
        const entering = !!view !== !!this.run;
        this.run = view ? { view, phase } : undefined;
        this.el.classList.toggle('running', !!view);
        if (entering) { this.canvas.render(); this.updateArrange(); this.renderSide(); }
        else { this.canvas.paint(); this.renderSide(true); }
    }

    setReadOnly(readOnly: boolean) {
        this.readOnlyMode = readOnly;
        this.el.classList.toggle('read-only', readOnly);
        this.canvas.render();
        this.updateArrange();
        this.renderSide();
    }

    undo() {
        this.flush();
        const prev = this.history.pop();
        if (!prev) return;
        this.future.push({ json: JSON.stringify(this.doc), opened: prev.opened });
        const mode = this.doc.mode;
        const before = this.doc;
        this.doc = this.restore(prev);
        this.lastEdit = { key: '', at: 0 };
        this.refresh(true);
        if (this.doc.mode !== mode) this.renderToolbox();
        if (this.options.onArrange && sameFlow(before, this.doc)) this.options.onArrange(this.doc);
        else this.options.onChange?.(this.doc);
    }

    redo() {
        this.flush();
        const next = this.future.pop();
        if (!next) return;
        this.history.push({ json: JSON.stringify(this.doc), opened: next.opened });
        const mode = this.doc.mode;
        const before = this.doc;
        this.doc = this.restore(next);
        this.lastEdit = { key: '', at: 0 };
        this.refresh(true);
        if (this.doc.mode !== mode) this.renderToolbox();
        if (this.options.onArrange && sameFlow(before, this.doc)) this.options.onArrange(this.doc);
        else this.options.onChange?.(this.doc);
    }

    /** An earlier version of the design, keeping today's name and test values: undo is for the design. */
    private restore({ json, opened }: Version): Doc {
        const doc = JSON.parse(json) as Doc;
        // On the other side of opening something it's another design, with its own name and values.
        if (opened) return doc;
        doc.name = this.doc.name;
        doc.samples = this.doc.samples;
        for (const p of doc.params) {
            const now = this.doc.params.find(x => x.name === p.name);
            if (now) p.sample = now.sample;
        }
        return doc;
    }

    get canUndo() { return this.history.length > 0; }
    get canRedo() { return this.future.length > 0; }

    /** Adds a block after the selected one (or at the end) and selects it. */
    add(item: PaletteItem, slot?: Slot) {
        const block = item.create();
        if (block.kind === 'call' && block.saveAs) block.saveAs = this.uniqueName(block.saveAs);
        const target = slot ?? this.defaultSlot();
        this.edit(() => { target.list.splice(target.index, 0, block); placeByNeighbor(this.doc, target.list, target.index); }, 'add');
        this.select(block.id, { reveal: true });
        requestAnimationFrame(() => (this.side.querySelector('.inspector-body input, .inspector-body [contenteditable], .inspector-body select, .inspector-body textarea') as HTMLElement | null)?.focus());
    }

    // ---- Editing ----

    /** Records an edit for undo, then redraws. */
    private edit(change: () => void, key = 'edit', structural = true) {
        if (this.readOnlyMode) { this.options.notify?.('Fix the code first, or discard your changes to it.'); return; }
        this.flush();
        this.snapshot(key);
        change();
        pruneLayout(this.doc);
        this.refresh(structural);
        this.options.onChange?.(this.doc);
    }

    /** Records steps moving on the canvas. The flow and its code stay the same. */
    private arrange(change: () => void, key: string) {
        if (this.readOnlyMode || this.run) return;
        this.flush();
        this.snapshot(key);
        change();
        this.refresh();
        this.options.onArrange?.(this.doc);
    }

    private place(id: string, offset: Offset) {
        const now = this.doc.layout?.[id] ?? { x: 0, y: 0 };
        if (Math.round(offset.x) === now.x && Math.round(offset.y) === now.y) { this.canvas.render(); return; }
        this.arrange(() => placeAt(this.doc, id, offset), `place:${id}`);
    }

    /** Puts every step back where the designer would put it. */
    autoArrange() {
        if (!this.doc.layout) return;
        this.arrange(() => { delete this.doc.layout; }, 'arrange');
        this.canvas.fit(true);
    }

    private nudge(id: string, dx: number, dy: number) {
        const at = this.doc.layout?.[id] ?? { x: 0, y: 0 };
        // Like typing: holding the key down makes one undo step.
        this.arrange(() => placeAt(this.doc, id, { x: at.x + dx, y: at.y + dy }), `field:place:${id}`);
        this.canvas.reveal(id);
        this.canvas.focusCard(id);
    }

    private snapshot(key: string, opened = false) {
        const now = Date.now();
        // Typing in one field makes one undo step, not one per key.
        if (key.startsWith('field:') && this.lastEdit.key === key && now - this.lastEdit.at < 1500) { this.lastEdit.at = now; return; }
        this.lastEdit = { key, at: now };
        this.history.push({ json: JSON.stringify(this.doc), opened });
        if (this.history.length > 200) this.history.shift();
        this.future = [];
    }

    private refresh(redrawSide = false) {
        this.problems = validate(this.doc, this.options.catalog);
        this.problemMap = new Map();
        for (const p of this.problems) {
            const key = p.blockId ?? 'start';
            (this.problemMap.get(key) ?? this.problemMap.set(key, []).get(key)!).push(p);
        }
        this.numbers = new Map();
        let n = 0;
        walk(this.doc.body, b => this.numbers.set(b.id, ++n));
        this.canvas.render();
        this.updateArrange();
        // The state before the next in-place edit, for undo.
        this.pending = JSON.stringify(this.doc);
        if (redrawSide) this.renderSide();
        else this.updateSideProblems();
    }

    private updateArrange() { this.arrangeButton.disabled = !this.doc.layout || !!this.run || this.readOnlyMode; }

    private uniqueName(base: string) {
        const taken = new Set<string>();
        walk(this.doc.body, b => { if ((b.kind === 'call' || b.kind === 'event') && b.saveAs) taken.add(b.saveAs); if (b.kind === 'set') taken.add(b.name); });
        for (const p of this.doc.params) taken.add(p.name);
        if (!taken.has(base)) return base;
        for (let i = 2; ; i++) if (!taken.has(`${base}${i}`)) return `${base}${i}`;
    }

    private defaultSlot(): Slot {
        if (this.selectedId && this.selectedId !== 'start') {
            const at = locate(this.doc.body, this.selectedId);
            if (at) return { list: at.list, index: at.index + 1 };
        }
        if (this.selectedId === 'start') return { list: this.doc.body, index: 0 };
        return { list: this.doc.body, index: this.doc.body.length };
    }

    remove(id: string) {
        const at = locate(this.doc.body, id);
        if (!at) return;
        const block = at.list[at.index];
        const inside = countInside(block);
        if (inside > 0 && !confirm(`Delete this step and the ${inside} step${inside === 1 ? '' : 's'} inside it?`)) return;
        const next = at.list[at.index + 1] ?? at.list[at.index - 1];
        this.edit(() => at.list.splice(at.index, 1), 'remove');
        this.select(next?.id ?? at.parent?.id ?? undefined);
        if (this.selectedId) this.canvas.focusCard(this.selectedId); else this.canvas.el.focus();
    }

    duplicate(id: string) {
        const at = locate(this.doc.body, id);
        if (!at) return;
        const copy = cloneBlock(at.list[at.index]);
        this.edit(() => { at.list.splice(at.index + 1, 0, copy); placeByNeighbor(this.doc, at.list, at.index + 1); }, 'duplicate');
        this.select(copy.id, { reveal: true });
    }

    private move(id: string, delta: number) {
        const at = locate(this.doc.body, id);
        if (!at) return;
        const to = at.index + delta;
        if (to < 0 || to >= at.list.length) return;
        this.edit(() => { const [b] = at.list.splice(at.index, 1); at.list.splice(to, 0, b); placeByNeighbor(this.doc, at.list, to); }, 'move');
        this.canvas.reveal(id);
    }

    private addBranch(id: string) {
        const block = findBlock(this.doc.body, id);
        if (!block) return;
        this.edit(() => {
            if (block.kind === 'parallel') block.branches.push({ id: `p${Date.now().toString(36)}`, body: [] });
            if (block.kind === 'switch') block.cases.push({ id: `c${Date.now().toString(36)}`, values: [{ t: 'text', parts: [] }], body: [] });
        }, 'branch');
        this.select(id);
    }

    /** Whether dropping a step on this "+" moves it somewhere else in the flow. */
    private canMove(id: string, slot: Slot) {
        const at = locate(this.doc.body, id);
        if (!at) return false;
        // The "+" on either side of it is where it is now.
        if (at.list === slot.list && (slot.index === at.index || slot.index === at.index + 1)) return false;
        const block = at.list[at.index];
        // Not into itself.
        let inside = false;
        walk([block], b => { for (const l of childLists(b)) if (l.blocks === slot.list) inside = true; });
        return !inside;
    }

    private moveTo(id: string, slot: Slot) {
        const at = locate(this.doc.body, id);
        if (!at || !this.canMove(id, slot)) return;
        this.edit(() => {
            const [block] = at.list.splice(at.index, 1);
            const index = at.list === slot.list && at.index < slot.index ? slot.index - 1 : slot.index;
            slot.list.splice(index, 0, block);
            placeByNeighbor(this.doc, slot.list, index);
        }, 'move');
        this.select(id);
    }

    private drop(slot: Slot, data: DataTransfer) {
        const key = data.getData('application/x-designer-new');
        const item = paletteFor(this.options.catalog, this.doc.mode).find(i => i.key === key);
        if (item) this.add(item, slot);
    }

    // ---- Menus ----

    private openAddMenu(slot: Slot, anchor: DOMRect) {
        const close = popover(anchor, this.stepList(item => { close(); this.add(item, slot); }, true, () => { close(); this.paste(slot); }), { className: 'add-menu', label: 'Add a step' });
    }

    /** The searchable list of steps, used by the toolbox and the "+" menu. */
    private stepList(onPick: (item: PaletteItem) => void, autofocus: boolean, onPaste?: () => void): HTMLElement {
        const items = paletteFor(this.options.catalog, this.doc.mode);
        // The "+" menu also offers the step that was copied.
        const copied = autofocus ? this.copied() : undefined;
        const paste = copied ? h('button', { class: 'menu-item paste-step', onclick: () => onPaste?.() }, h('span', null, icon('clipboard')), `Paste “${summarize(copied, this.options.catalog).title}”`) : null;
        const search = h('input', { class: 'step-search', placeholder: 'Search steps…', 'aria-label': 'Search steps', type: 'search' });
        const list = h('div', { class: 'step-list', role: 'listbox' });
        let active = 0;
        let buttons: HTMLElement[] = [];
        const score = (i: PaletteItem, q: string) => {
            const label = i.label.toLowerCase();
            if (label.startsWith(q)) return 4;
            if (label.split(/\W+/).some(w => w.startsWith(q))) return 3;
            if (label.includes(q) || i.key.toLowerCase().includes(q)) return 2;
            return i.description.toLowerCase().includes(q) ? 1 : 0;
        };
        const render = () => {
            const q = search.value.trim().toLowerCase();
            list.replaceChildren();
            buttons = [];
            const groups: [string, PaletteItem[]][] = q
                // Searching: best matches first, whatever their category.
                ? [['Matches', items.map(i => ({ i, s: score(i, q) })).filter(x => x.s > 0).sort((a, b) => b.s - a.s).map(x => x.i)]]
                : categoriesFor(this.options.catalog, this.doc.mode).map(c => [c, items.filter(i => i.category === c)]);
            for (const [category, matching] of groups) {
                if (!matching.length) continue;
                list.append(h('div', { class: 'step-category' }, category));
                for (const item of matching) {
                    const button = h('button', { class: 'step-item', role: 'option', draggable: true, style: `--accent: ${item.color}`, title: item.description, onclick: () => onPick(item) },
                        h('span', { class: 'step-icon' }, icon(item.icon, 15)),
                        h('span', { class: 'step-text' }, h('span', { class: 'step-label' }, item.label), h('span', { class: 'step-desc' }, item.description)));
                    button.addEventListener('dragstart', e => { e.dataTransfer!.setData('application/x-designer-new', item.key); e.dataTransfer!.effectAllowed = 'copy'; });
                    buttons.push(button);
                    list.append(button);
                }
            }
            if (!buttons.length) list.append(h('p', { class: 'muted pad' }, 'No step matches. Custom code can do anything.'));
            active = 0;
            mark();
        };
        const mark = () => buttons.forEach((b, i) => b.classList.toggle('active', i === active && !!search.value));
        search.addEventListener('input', render);
        search.addEventListener('keydown', e => {
            if (e.key === 'ArrowDown') { active = Math.min(buttons.length - 1, active + 1); mark(); buttons[active]?.scrollIntoView({ block: 'nearest' }); e.preventDefault(); }
            if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); mark(); buttons[active]?.scrollIntoView({ block: 'nearest' }); e.preventDefault(); }
            if (e.key === 'Enter') { e.preventDefault(); buttons[active]?.click(); }
        });
        render();
        if (autofocus) setTimeout(() => search.focus());
        return h('div', { class: 'steps' }, search, paste, list);
    }

    private renderToolbox() {
        this.toolbox.replaceChildren(h('div', { class: 'toolbox-head' }, h('strong', null, 'Steps'), h('span', { class: 'muted' }, 'Drag onto the flow, or click to add after the selected step')),
            this.stepList(item => this.add(item), false));
    }

    private cardMenu(id: string, anchor: HTMLElement) {
        const block = findBlock(this.doc.body, id);
        if (!block) return;
        const at = locate(this.doc.body, id)!;
        const item = (glyph: IconName, label: string, fn: () => void, enabled = true, danger = false) =>
            h('button', { class: `menu-item ${danger ? 'danger' : ''}`, role: 'menuitem', tabindex: -1, disabled: !enabled, onclick: () => { close(); fn(); } }, h('span', null, icon(glyph)), label);
        const menu = h('div', { class: 'menu', role: 'menu', 'aria-label': 'Step actions' },
            item('copy-plus', 'Duplicate', () => this.duplicate(id)),
            item('arrow-up', 'Move up', () => this.move(id, -1), at.index > 0),
            item('arrow-down', 'Move down', () => this.move(id, 1), at.index < at.list.length - 1),
            item('message-square', block.note ? 'Edit the note' : 'Add a note', () => { this.select(id); requestAnimationFrame(() => (this.side.querySelector('.note-input') as HTMLElement)?.focus()); }),
            childLists(block).length ? item('chevrons-up-down', this.collapsed.has(id) ? 'Show the steps inside' : 'Hide the steps inside', () => { this.collapsed.has(id) ? this.collapsed.delete(id) : this.collapsed.add(id); this.canvas.render(); }) : null,
            item('copy', 'Copy', () => this.copy(id)),
            item('trash', 'Delete', () => this.remove(id), true, true));
        const close = popover(anchor, menu);
    }

    private copy(id: string) {
        const block = findBlock(this.doc.body, id);
        if (!block) return;
        try { sessionStorage.setItem(CLIPBOARD, JSON.stringify(block)); } catch { return; /* private mode */ }
        this.options.notify?.('Step copied. Press Ctrl+V to paste it after the selected step, or pick it from any +.');
    }

    /** The step that was copied last, with fresh ids. */
    private copied(): Block | undefined {
        try { const raw = sessionStorage.getItem(CLIPBOARD); return raw ? cloneBlock(JSON.parse(raw)) : undefined; } catch { return undefined; }
    }

    private paste(slot = this.defaultSlot()) {
        const block = this.copied();
        if (!block) return;
        this.edit(() => { slot.list.splice(slot.index, 0, block); placeByNeighbor(this.doc, slot.list, slot.index); }, 'paste');
        this.select(block.id, { reveal: true });
    }

    // ---- Side panel ----

    private env(): FieldEnv {
        const at = this.selectedId && this.selectedId !== 'start' ? locate(this.doc.body, this.selectedId) : undefined;
        return { scope: at ? scopeAt(this.doc, at.list, at.index) : scopeAt(this.doc, this.doc.body, 0), sample: path => this.options.sample?.(path) };
    }

    private renderSide(runOnly = false) {
        if (this.run) {
            if (this.options.runPanel) this.side.replaceChildren(this.options.runPanel(this.selectedId));
            return;
        }
        if (runOnly) return;
        const id = this.selectedId;
        const readOnly = this.readOnlyMode;
        const changed = (structural = false) => {
            this.snapshotField(id ?? 'start');
            // Typing redraws at most once a frame: on a big design a redraw takes longer than a key press.
            if (!structural) { this.redraw ||= requestAnimationFrame(() => this.flush()); return; }
            cancelAnimationFrame(this.redraw);
            this.redraw = 0;
            this.refresh(true);
            this.options.onChange?.(this.doc);
        };
        if (!id) {
            this.side.replaceChildren(this.overview());
            return;
        }
        if (id === 'start') {
            this.side.replaceChildren(inspectStart(this.doc, { doc: this.doc, catalog: this.options.catalog, env: this.env(), problems: this.problemMap.get('start') ?? [], changed, readOnly }));
            return;
        }
        const block = findBlock(this.doc.body, id);
        if (!block) { this.side.replaceChildren(this.overview()); return; }
        this.side.replaceChildren(inspectBlock(block, {
            doc: this.doc, catalog: this.options.catalog, env: this.env(), problems: this.problemMap.get(id) ?? [], changed, readOnly,
            remove: () => this.remove(id), duplicate: () => this.duplicate(id), notify: m => this.options.notify?.(m),
        }));
    }

    /** Field edits happen in place on the document, so take the snapshot from the last saved state. */
    private snapshotField(key: string) {
        const now = Date.now();
        if (this.lastEdit.key === `field:${key}` && now - this.lastEdit.at < 1500) { this.lastEdit.at = now; return; }
        this.lastEdit = { key: `field:${key}`, at: now };
        if (this.pending) this.history.push({ json: this.pending, opened: false });
        if (this.history.length > 200) this.history.shift();
        this.future = [];
    }
    private pending: string | undefined;

    /** Updates the problems shown in the settings panel without redrawing it (which would lose focus). */
    private updateSideProblems() {
        const list = this.problemMap.get(this.selectedId ?? 'start') ?? [];
        const shown = new Set<string>();
        for (const el of this.side.querySelectorAll<HTMLElement>('[data-field]')) {
            const name = el.dataset.field!;
            shown.add(name);
            const mine = list.filter(p => p.field === name);
            el.classList.toggle('invalid', mine.length > 0);
            el.querySelectorAll(':scope > .field-error').forEach(e => e.remove());
            const help = el.querySelector(':scope > .field-help');
            for (const p of mine) el.insertBefore(h('div', { class: 'field-error' }, p.message), help);
        }
        const box = this.side.querySelector('.inspector > .problems');
        if (box) box.replaceChildren(...list.filter(p => !p.field || !shown.has(p.field)).map(p => h('div', { class: `problem ${p.severity}` }, p.severity === 'error' ? '⚠ ' : '• ', p.message)));
    }

    private overview(): HTMLElement {
        const errors = this.problems.filter(p => p.severity === 'error');
        const warnings = this.problems.filter(p => p.severity === 'warning');
        let steps = 0;
        walk(this.doc.body, () => steps++);
        return h('div', { class: 'inspector overview' },
            h('header', { class: 'inspector-head' }, h('span', { class: 'inspector-icon' }, icon('compass', 19)),
                h('div', null, h('h2', null, this.doc.name || 'Untitled'), h('p', null, `${steps} step${steps === 1 ? '' : 's'}. Select a step to change it, or click a + to add one.`))),
            h('div', { class: 'inspector-body' },
                this.problems.length
                    ? h('section', { class: 'inspector-section' }, h('h3', null, errors.length ? `${errors.length} thing${errors.length === 1 ? '' : 's'} to fix` : 'Worth a look'),
                        ...[...errors, ...warnings].map(p => h('button', { class: `problem ${p.severity} clickable`, onclick: () => this.select(p.blockId ?? 'start', { reveal: true }) },
                            h('span', { class: 'problem-step' }, p.blockId ? `Step ${this.numbers.get(p.blockId) ?? '?'}` : 'Start'), p.message)))
                    : h('div', { class: 'all-good' }, h('span', null, icon('check', 16)), h('div', null, h('strong', null, 'Ready to run'), h('p', null, 'Nothing to fix. Press Run to try it with the sample inputs.'))),
                h('section', { class: 'inspector-section tips' }, h('h3', null, 'Tips'),
                    h('ul', null,
                        h('li', null, 'Click ', h('b', null, '+'), ' between steps to add one there.'),
                        h('li', null, 'In any text, press ', h('kbd', null, '{'), ' or ', icon('zap', 13), ' to use data from an earlier step.'),
                        h('li', null, h('kbd', null, 'Del'), ' deletes, ', h('kbd', null, 'Ctrl Z'), ' undoes, ', h('kbd', null, '↑'), h('kbd', null, '↓'), ' move between steps, ', h('kbd', null, 'Alt'), ' with them moves the step in the flow.'),
                        h('li', null, 'Drag a card to put it where you like, or onto a ', h('strong', null, '+'), ' to move it in the flow. ', h('strong', null, 'Auto arrange'), ' tidies up.'),
                        h('li', null, 'Open ', h('b', null, 'Code'), ' to see the script this builds. Edit it there and the diagram follows.')))));
    }

    // ---- Keyboard ----

    private order(): string[] {
        const ids = ['start'];
        const visit = (blocks: Block[]) => { for (const b of blocks) { ids.push(b.id); if (!this.collapsed.has(b.id)) for (const l of childLists(b)) visit(l.blocks); } };
        visit(this.doc.body);
        return ids;
    }

    private keydown(e: KeyboardEvent) {
        const target = e.target as HTMLElement;
        if (target.closest('input, textarea, select, [contenteditable="true"], .monaco-editor')) return;
        const mod = e.ctrlKey || e.metaKey;
        const editable = !this.run && !this.readOnlyMode;
        if (mod && e.key.toLowerCase() === 'z' && editable) { e.preventDefault(); e.shiftKey ? this.redo() : this.undo(); return; }
        if (mod && e.key.toLowerCase() === 'y' && editable) { e.preventDefault(); this.redo(); return; }
        const id = this.selectedId;
        const nudge = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[e.key];
        if (nudge && e.shiftKey && !mod && !e.altKey) {
            if (id && editable) { e.preventDefault(); this.nudge(id, nudge[0] * 16, nudge[1] * 16); }
            return;
        }
        if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !mod && !e.altKey) {
            const order = this.order();
            const i = id ? order.indexOf(id) : -1;
            const next = order[Math.max(0, Math.min(order.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
            if (next) { e.preventDefault(); this.select(next, { reveal: true, focus: true }); }
            return;
        }
        if (e.key === 'Escape') { this.select(undefined); this.canvas.el.focus(); return; }
        if (!editable) return;
        if (mod && e.key.toLowerCase() === 'v') { e.preventDefault(); this.paste(); return; }
        if (!id || id === 'start') return;
        if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); this.remove(id); }
        else if (mod && e.key.toLowerCase() === 'd') { e.preventDefault(); this.duplicate(id); }
        else if (mod && e.key.toLowerCase() === 'c') { this.copy(id); }
        else if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); this.move(id, -1); }
        else if (e.altKey && e.key === 'ArrowDown') { e.preventDefault(); this.move(id, 1); }
    }
}

export { paletteFor };
