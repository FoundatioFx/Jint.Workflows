// The Script Designer page: the designer component wired to the playground's WebAssembly runtime,
// a code view that stays in sync both ways, test runs with a live run view, templates and sharing.
import * as monaco from './monaco';
import * as typescript from 'monaco-editor/languages/features/typescript/register.js';
import 'monaco-editor/languages/definitions/typescript/register.js';
import 'monaco-editor/languages/definitions/javascript/register.js';
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker';
import TypeScriptWorker from 'monaco-editor/language/typescript/ts.worker.js?worker';
import workflowTypes from './workflow.d.ts?raw';
import './designer/designer.css';
import { playgroundCatalog } from './designer/catalog';
import { generate, type BlockRange } from './designer/codegen';
import { carryLayout, describeDuration, emptyDoc, eventSample, findBlock, languageOf, walk, type Block, type Doc, type Language, type Mode, type Shape } from './designer/model';
import { parseCode, ParseError } from './designer/parse';
import { RunSession, type CompiledScript } from './designer/run-session';
import { StripError, stripTypes } from './designer/strip-types';
import { toJavaScript } from './designer/to-javascript';
import { allTemplates, scriptTemplates, workflowTemplates, type Template } from './designer/templates';
import { blockAt, mapTrace, type TraceCall } from './designer/trace';
import { itemFor, summarize, textOf } from './designer/ui/blocks';
import { debounce, h, plural, popover } from './designer/ui/dom';
import { sampleEditor } from './designer/ui/fields';
import { ScriptDesigner } from './designer/ui/designer';
import { icon } from './designer/ui/icons';
import { decodeShare, encodeShare, Runtime, type Suspension } from './runtime';

const catalog = playgroundCatalog;
const STORAGE = 'jint-designer-v1';
const examples = import.meta.glob('../../examples/*.js', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
import exampleIndex from '../../examples/index.json';

// ---- Theme ----

const isDark = () => document.documentElement.classList.contains('dark');
function setTheme(dark: boolean) {
    document.documentElement.classList.toggle('dark', dark);
    try { localStorage.setItem('vitepress-theme-appearance', dark ? 'dark' : 'light'); } catch { /* private mode */ }
    monaco.editor.setTheme(dark ? 'designer-dark' : 'designer-light');
}

// ---- Monaco ----

self.MonacoEnvironment = { getWorker: (_id, label) => label === 'typescript' || label === 'javascript' ? new TypeScriptWorker() : new EditorWorker() };
for (const defaults of [typescript.typescriptDefaults, typescript.javascriptDefaults]) {
    defaults.setCompilerOptions({ target: typescript.ScriptTarget.ESNext, lib: ['es2023'], types: [], allowJs: true, checkJs: true, allowNonTsExtensions: true, noEmit: true, strict: false });
    defaults.setDiagnosticsOptions({ noSemanticValidation: false, noSyntaxValidation: false, noSuggestionDiagnostics: true });
    defaults.addExtraLib(workflowTypes, 'file:///lib/workflow.d.ts');
}
monaco.editor.defineTheme('designer-dark', { base: 'vs-dark', inherit: true, rules: [], colors: { 'editor.background': '#17191f', 'editor.lineHighlightBackground': '#1f222a' } });
monaco.editor.defineTheme('designer-light', { base: 'vs', inherit: true, rules: [], colors: { 'editor.background': '#fbfbfd' } });

// ---- State ----

interface Saved { doc: Doc }
let doc: Doc = loadSaved()?.doc ?? workflowTemplates[0].doc();
/** What's in the code view, and where each block's code is. From the designer, or parsed from edits. */
let current: { code: string; ranges: BlockRange[]; mainStart: number } = compile(doc);
let session: RunSession | undefined;
let runtimeReady = false;
const runtime = new Runtime();
let speed = Number(localStorage.getItem(`${STORAGE}:speed`) ?? 2);
let autoAdvance = localStorage.getItem(`${STORAGE}:auto`) !== 'off';
let autoTimer: ReturnType<typeof setTimeout> | undefined;
let autoCountdown: { until: number; blockId?: string } | undefined;
let lastRun: { samples: Map<string, unknown> } | undefined;

function loadSaved(): Saved | undefined {
    try { const s = JSON.parse(localStorage.getItem(STORAGE) ?? ''); if (s?.doc?.body) return s; } catch { /* first visit */ }
    return undefined;
}
const save = debounce(() => {
    try { localStorage.setItem(STORAGE, JSON.stringify({ doc } satisfies Saved)); status('Saved in this browser'); } catch { status('Couldn\'t save in this browser'); }
}, 400);

function compile(d: Doc) {
    const g = generate(d, catalog);
    return { code: g.code, ranges: g.ranges, mainStart: g.mainStart };
}

// ---- Layout ----

const app = document.getElementById('app')!;
const titleInput = h('input', { class: 'doc-title', 'aria-label': 'Name', value: doc.name, spellcheck: false });
const modeBadge = h('button', { class: 'mode-badge', title: 'Workflow or script, JavaScript or TypeScript', 'aria-haspopup': 'dialog', onclick: () => openKindMenu() });
const undoButton = h('button', { class: 'icon-text', title: 'Undo (Ctrl+Z)', 'aria-label': 'Undo', onclick: () => designer.undo() }, icon('undo-2'));
const redoButton = h('button', { class: 'icon-text', title: 'Redo (Ctrl+Shift+Z)', 'aria-label': 'Redo', onclick: () => designer.redo() }, icon('redo-2'));
const codeButton = h('button', { class: 'toggle', 'aria-pressed': 'false', title: 'Show the code this builds', onclick: () => toggleCode() }, icon('braces'), 'Code');
const problemsButton = h('button', { class: 'problems-pill', title: 'Things to fix', onclick: () => { if (codeError) { toggleCode(true); editor?.focus(); } else designer.select(undefined); } });
const runButton = h('button', { class: 'primary run-button', disabled: true, title: 'Starting .NET…', onclick: () => openRunDialog() }, icon('play', 15), 'Run');
const stopButton = h('button', { class: 'stop-button', hidden: true, onclick: () => stopRun() }, icon('pencil'), 'Back to editing');
const statusLine = h('span', { class: 'status-line', role: 'status' });
/** Says how a run is going to screen readers. The visible pill is redrawn all the time, which they don't pick up. */
const runAnnouncer = h('div', { class: 'sr-only', role: 'status' });
const versions = h('span', { class: 'versions' }, 'Starting .NET…');

const header = h('header', { class: 'app-header' },
    h('a', { class: 'brand', href: '../../', title: 'Jint.Workflows docs' }, h('span', { class: 'brand-mark' }, 'WF'), h('span', { class: 'brand-text' }, 'Script Designer')),
    h('div', { class: 'doc-meta' }, titleInput, modeBadge),
    h('div', { class: 'header-actions' },
        h('button', { onclick: () => openGallery(), title: 'Start from a template' }, icon('plus'), 'New'),
        undoButton, redoButton,
        h('span', { class: 'divider' }),
        codeButton,
        h('button', { onclick: () => void share(), title: 'Copy a link to this design' }, icon('share-2'), 'Share'),
        h('button', { class: 'icon-text', title: 'Light or dark', 'aria-label': 'Switch light or dark', onclick: () => setTheme(!isDark()) }, icon('sun-moon')),
        h('a', { class: 'button-link', href: '../', title: 'Open this code in the playground', onclick: (e: Event) => { e.preventDefault(); void openInPlayground(); } }, 'Playground'),
        problemsButton),
    h('div', { class: 'header-run' }, stopButton, runButton));

const codeHost = h('div', { class: 'code-editor' });
const codeNote = h('span', { class: 'code-note' });
const discardButton = h('button', { class: 'link', hidden: true, title: 'Go back to the code of the diagram', onclick: () => { codeFromDesigner(); showCode(); updateHeader(); } }, 'Discard my changes');
const codeDrawer = h('section', { class: 'code-drawer', hidden: true, 'aria-label': 'Code' },
    h('div', { class: 'code-bar' },
        h('strong', null, 'Code'), codeNote,
        h('span', { class: 'spacer' }),
        discardButton,
        h('button', { class: 'link', onclick: () => copy(editor ? codeModel().getValue() : current.code, 'Code copied') }, 'Copy'),
        h('button', { class: 'icon-text', 'aria-label': 'Close the code', onclick: () => toggleCode(false) }, icon('x'))),
    codeHost);
const resizer = h('div', { class: 'drawer-resizer', role: 'separator', 'aria-orientation': 'horizontal', 'aria-label': 'Resize the code', hidden: true });

const designer = new ScriptDesigner({
    catalog,
    doc,
    onChange: d => { doc = d; afterEdit(); },
    onArrange: d => { doc = d; if (toastAction) toastEl.hidden = true; save(); updateHeader(); },
    onSelect: id => highlightCode(id),
    runPanel: id => runPanel(id),
    runBubble: id => runBubble(id),
    sample: path => samplePreview(path),
    notify: message => toast(message, true),
});

const footer = h('footer', { class: 'app-footer' }, statusLine, h('span', { class: 'spacer' }), versions);
app.replaceChildren(header, h('main', { class: 'app-main' }, designer.el, resizer, codeDrawer), footer, runAnnouncer);

titleInput.addEventListener('input', () => { doc.name = titleInput.value; save(); });

// ---- Code view ----

const models: Partial<Record<Language, monaco.editor.ITextModel>> = {};
/** The code view's model for the document's language. Made when the code is first shown: a model starts the language service, which is big. */
const codeModel = () => {
    const language = languageOf(doc);
    return models[language] ??= monaco.editor.createModel('', language, monaco.Uri.parse(`file:///designer/main.${language === 'typescript' ? 'ts' : 'js'}`));
};
let editor: monaco.editor.IStandaloneCodeEditor | undefined;
let settingCode = false;
let decorations: monaco.editor.IEditorDecorationsCollection | undefined;
let codeSource: 'designer' | 'code' = 'designer';
/** An edit in the code view not read into the diagram yet, and the reason when it couldn't be. */
let codePending = false;
let codeError: string | undefined;

/** While the code can't be read, the diagram waits: a change there would write the code again, over what you typed. */
function setCodeError(message: string | undefined) {
    if (codeError === message) return;
    const changed = !codeError !== !message;
    codeError = message;
    discardButton.hidden = !message;
    if (changed) { designer.setReadOnly(!!message); updateHeader(); }
}

function ensureEditor() {
    if (editor) return editor;
    editor = monaco.editor.create(codeHost, {
        model: codeModel(), theme: isDark() ? 'designer-dark' : 'designer-light', automaticLayout: true, minimap: { enabled: false },
        fontFamily: "'Cascadia Code', 'SFMono-Regular', Consolas, 'Liberation Mono', monospace", fontSize: 13, lineHeight: 21,
        scrollBeyondLastLine: false, tabSize: 4, renderLineHighlight: 'line', fixedOverflowWidgets: true, padding: { top: 8 },
        glyphMargin: true, ariaLabel: 'Code',
    });
    decorations = editor.createDecorationsCollection();
    editor.onDidChangeModelContent(() => { if (!settingCode) { codePending = true; codeEdited(); } });
    // Don't lose an edit still waiting to be read when you click over to the diagram.
    editor.onDidBlurEditorText(() => { if (codePending) codeEdited.flush(); });
    editor.onDidChangeCursorPosition(e => {
        if (settingCode || !editor!.hasTextFocus() || session) return;
        const offset = editor!.getModel()!.getOffsetAt(e.position);
        const id = blockAt(current.ranges, offset);
        if (id && id !== designer.selected) designer.select(id, { reveal: true });
    });
    return editor;
}

function showCode() {
    if (!editor) return;
    const model = codeModel();
    settingCode = true;
    const mine = codePending || codeError !== undefined;
    // Both files are global scripts to the type checker: the other one would clash with this `main`.
    for (const other of Object.values(models)) if (other !== model && other.getValue()) other.setValue('');
    if (!mine && model.getValue() !== current.code) model.setValue(current.code);
    settingCode = false;
    if (editor.getModel() !== model) editor.setModel(model);
    highlightCode(designer.selected);
}

function toggleCode(open = codeDrawer.hidden) {
    if (open) designer.flush();
    codeDrawer.hidden = !open;
    resizer.hidden = !open;
    codeButton.setAttribute('aria-pressed', String(open));
    localStorage.setItem(`${STORAGE}:code`, open ? 'open' : 'closed');
    if (open) { ensureEditor().updateOptions({ readOnly: !!session }); showCode(); paintCodeRun(); }
}

const codeEdited = debounce(() => {
    const text = codeModel().getValue();
    codePending = false;
    try {
        const parsed = parseCode(text, { mode: doc.mode, language: languageOf(doc) }, catalog, doc);
        setCodeError(undefined);
        parsed.doc.name = doc.name;
        carryLayout(doc, parsed.doc);
        doc = parsed.doc;
        current = { code: text, ranges: parsed.ranges, mainStart: parsed.mainStart };
        codeSource = 'code';
        designer.setDoc(doc, { history: 'edit' });
        monaco.editor.setModelMarkers(codeModel(), 'designer', []);
        let custom = 0;
        walk(doc.body, b => { if (b.kind === 'code') custom++; });
        codeNote.textContent = custom ? `Diagram updated · ${plural(custom, 'part')} shown as custom code` : 'Diagram updated';
        codeNote.className = 'code-note ok';
        save();
        updateHeader();
    } catch (e) {
        const err = e as ParseError;
        setCodeError(err.message);
        codeNote.textContent = `The diagram updates when the code is valid: ${err.message}`;
        codeNote.className = 'code-note error';
        if (err.line) monaco.editor.setModelMarkers(codeModel(), 'designer', [{ severity: monaco.MarkerSeverity.Error, message: err.message, startLineNumber: err.line, startColumn: (err.column ?? 0) + 1, endLineNumber: err.line, endColumn: (err.column ?? 0) + 2 }]);
    }
}, 450);

function highlightCode(id: string | undefined) {
    if (!editor || codeDrawer.hidden || session) return;
    const model = editor.getModel()!;
    const range = id ? current.ranges.find(r => r.id === id) : undefined;
    if (!range) { decorations?.clear(); return; }
    const start = model.getPositionAt(range.start);
    const end = model.getPositionAt(range.end);
    decorations?.set([{ range: new monaco.Range(start.lineNumber, 1, end.lineNumber, 1), options: { isWholeLine: true, className: 'code-selected', linesDecorationsClassName: 'code-selected-gutter' } }]);
    if (!editor.hasTextFocus()) editor.revealLinesInCenterIfOutsideViewport(start.lineNumber, end.lineNumber);
}

function paintCodeRun() {
    if (!editor || codeDrawer.hidden || !session) return;
    const model = editor.getModel()!;
    const ds: monaco.editor.IModelDeltaDecoration[] = [];
    const trace = session.current?.trace;
    if (!trace) return;
    const lines = new Set<number>();
    for (const key of [...Object.keys(trace.replay), ...Object.keys(trace.live)]) lines.add(model.getPositionAt(Number(key)).lineNumber);
    for (const line of lines) ds.push({ range: new monaco.Range(line, 1, line, 1), options: { isWholeLine: true, linesDecorationsClassName: 'code-ran-gutter' } });
    const currentId = session.view.current;
    const r = currentId ? session.compiled.ranges.find(x => x.id === currentId) : undefined;
    if (r) {
        const p = model.getPositionAt(r.start);
        ds.push({ range: new monaco.Range(p.lineNumber, 1, p.lineNumber, 1), options: { isWholeLine: true, className: `code-current ${session.phase}` } });
    }
    decorations?.set(ds);
}

// ---- Editing ----

/** The diagram is what counts now: forget an unread or broken edit in the code view, and what it said about it. */
function codeFromDesigner() {
    codeEdited.cancel();
    codeSource = 'designer';
    setCodeError(undefined);
    codePending = false;
    codeNote.textContent = '';
    codeNote.className = 'code-note';
    for (const model of Object.values(models)) monaco.editor.setModelMarkers(model, 'designer', []);
    current = compile(doc);
}

function afterEdit() {
    // The button in the message undoes the last change, which is about to be another one.
    if (toastAction) toastEl.hidden = true;
    codeFromDesigner();
    if (editor && !editor.hasTextFocus()) showCode();
    save();
    updateHeader();
}

function updateHeader() {
    titleInput.value = doc.name;
    modeBadge.replaceChildren(`${doc.mode === 'workflow' ? 'Workflow' : 'Script'} · ${languageOf(doc) === 'typescript' ? 'TypeScript' : 'JavaScript'}`, icon('chevron-down', 12));
    modeBadge.className = `mode-badge ${doc.mode}`;
    modeBadge.disabled = !!session;
    undoButton.disabled = !designer.canUndo || !!session || !!codeError;
    redoButton.disabled = !designer.canRedo || !!session || !!codeError;
    const errors = designer.allProblems.filter(p => p.severity === 'error').length;
    problemsButton.hidden = (!errors && !codeError) || !!session;
    problemsButton.textContent = codeError ? '⚠ Fix the code' : `⚠ ${plural(errors, 'thing')} to fix`;
    runButton.title = runtimeReady ? '' : runButton.title;
    runButton.disabled = !runtimeReady || !!session?.busy;
    runButton.hidden = !!session;
    stopButton.hidden = !session;
    document.title = `${doc.name || 'Untitled'} · Script Designer`;
}

/** Opens another design. The one it replaces is an undo away: it's the only copy. */
function openDoc(next: Doc, message?: string) {
    designer.flush();
    if (codePending) codeEdited.flush();
    if (codeError && !confirm('Your last changes to the code have a mistake, so they aren\'t in the design yet. Open this and lose them?')) return;
    // On a first visit there's nothing of yours to bring back.
    const replaced = loadSaved() || designer.canUndo ? doc.name || 'Untitled' : undefined;
    setDoc(next, replaced === undefined ? 'clear' : 'open');
    if (replaced === undefined) { if (message) toast(message, true); return; }
    toast(message ?? `Opened “${next.name || 'Untitled'}”`, true, { label: `Bring back “${replaced}”`, run: () => designer.undo() });
}

function setDoc(next: Doc, history: 'edit' | 'open' | 'clear', fit = true) {
    stopRun();
    doc = next;
    codeFromDesigner();
    designer.setDoc(doc, { history });
    lastRun = undefined;
    showCode();
    save();
    updateHeader();
    if (fit) requestAnimationFrame(() => designer.canvas.fit(true));
}

// ---- Kind and language ----

const LANGUAGE_KEY = `${STORAGE}:language`;
/** The language the gallery opens things in: the last one picked there. */
let galleryLanguage: Language = localStorage.getItem(LANGUAGE_KEY) === 'typescript' ? 'typescript' : 'javascript';

function openKindMenu() {
    if (session) return;
    const option = (label: string, hint: string, selected: boolean, pick: () => void) =>
        h('button', { class: `kind-option${selected ? ' selected' : ''}`, 'aria-pressed': String(selected), onclick: () => { close(); if (!selected) pick(); } },
            h('span', { class: 'kind-check' }, selected ? icon('check', 14) : null), h('strong', null, label), h('span', { class: 'muted' }, hint));
    const language = languageOf(doc);
    const content = h('div', { class: 'kind-menu' },
        h('div', { class: 'kind-group', role: 'group', 'aria-label': 'Kind' },
            h('div', { class: 'kind-heading' }, 'Kind'),
            option('Workflow', 'Durable: can wait for days, for people and for retries.', doc.mode === 'workflow', () => changeKind({ mode: 'workflow' })),
            option('Script', 'Runs start to finish in one go and gives back a result.', doc.mode === 'script', () => changeKind({ mode: 'script' }))),
        h('div', { class: 'kind-group', role: 'group', 'aria-label': 'Language' },
            h('div', { class: 'kind-heading' }, 'Language'),
            option('JavaScript', 'Types go in JSDoc comments.', language === 'javascript', () => changeKind({ language: 'javascript' })),
            option('TypeScript', 'Typed inputs and data. The types are removed before it runs.', language === 'typescript', () => changeKind({ language: 'typescript' }))));
    const close = popover(modeBadge, content, { className: 'kind-popover', label: 'Kind and language' });
    content.querySelector<HTMLElement>('.kind-option.selected')?.focus();
}

/** Switches between workflow and script, or JavaScript and TypeScript. The diagram stays; the code is written again. Undo puts it back. */
function changeKind(next: { mode?: Mode; language?: Language }) {
    designer.flush();
    if (codePending) codeEdited.flush();
    if (codeError) { toast(`Fix the code first: ${codeError}`); return; }
    const before = designer.allProblems.filter(p => p.severity === 'error').length;
    const from = next.language === 'javascript' && languageOf(doc) === 'typescript' ? toJavaScript(doc) : structuredClone(doc);
    setDoc({ ...from, language: languageOf(doc), ...next }, 'edit', false);
    const after = designer.allProblems.filter(p => p.severity === 'error').length;
    const what = next.mode ? (next.mode === 'workflow' ? 'a workflow' : 'a script') : (next.language === 'typescript' ? 'TypeScript' : 'JavaScript');
    toast(after > before ? `Now ${what}. ${plural(after - before, 'step')} to fix: see the red cards.` : `Now ${what}. Undo switches it back.`, after <= before);
}

// ---- Running ----

function compiledScript(): CompiledScript | string {
    const code = codeSource === 'code' ? codeModel().getValue() : current.code;
    let script = code;
    if (languageOf(doc) === 'typescript') {
        try { script = stripTypes(code); }
        catch (e) { return e instanceof StripError ? e.message : `The TypeScript has a mistake: ${(e as Error).message}`; }
    }
    return { code, script, ranges: current.ranges, mainStart: current.mainStart, doc: structuredClone(doc) };
}

function openRunDialog() {
    designer.flush();
    if (codePending) codeEdited.flush();
    if (codeError) { toast(`Fix the code first: ${codeError}`); return; }
    const errors = designer.allProblems.filter(p => p.severity === 'error');
    const args: unknown[] = doc.params.map(p => structuredClone(p.sample ?? null));
    const speedSelect = h('select', { 'aria-label': 'Speed' },
        ...[[0.5, 'Fast'], [2, 'Normal'], [5, 'Slow motion']].map(([v, l]) => h('option', { value: String(v), selected: speed === v }, String(l))));
    const auto = h('input', { type: 'checkbox', checked: autoAdvance });
    const start = h('button', { class: 'primary', onclick: () => { close(); speed = Number(speedSelect.value); autoAdvance = auto.checked; localStorage.setItem(`${STORAGE}:speed`, String(speed)); localStorage.setItem(`${STORAGE}:auto`, autoAdvance ? 'on' : 'off'); void startRun(args); } }, icon('play', 14), ' Start the run');
    // JSON that isn't valid yet can't be sent: say so instead of running with the value from before.
    const invalid = new Set<number>();
    const body = h('div', { class: 'run-dialog' },
        h('h2', null, 'Try it out'),
        h('p', { class: 'muted' }, doc.mode === 'workflow'
            ? 'The run happens in your browser with pretend steps: no real emails or charges. Waits and events pause it, and you decide what happens next.'
            : 'The script runs in your browser with pretend steps and shows you each step it takes.'),
        errors.length ? h('div', { class: 'problem error' }, `⚠ ${plural(errors.length, 'thing')} to fix first. It may fail where they are.`) : null,
        doc.params.length ? h('div', { class: 'run-inputs' }, h('h3', null, 'Inputs'), ...doc.params.map((p, i) => h('div', { class: 'field' }, h('label', { class: 'field-label' }, p.name), sampleEditor(p.shape, args[i], p.name, v => { args[i] = v; p.sample = v; save(); }, ok => { if (ok) invalid.delete(i); else invalid.add(i); start.disabled = invalid.size > 0; }))))
            : h('p', { class: 'muted' }, 'It takes no inputs.'),
        h('div', { class: 'run-options' },
            h('label', null, 'Speed ', speedSelect),
            doc.mode === 'workflow' ? h('label', { class: 'check' }, auto, h('span', null, 'Skip waits automatically')) : null),
        h('div', { class: 'dialog-actions' }, h('button', { onclick: () => close() }, 'Cancel'), start),
        doc.mode === 'workflow' ? savedRun(() => close()) : null);
    const close = modal(body);
    start.focus();
}

/** Paste a state a run saved (Copy saved state, or your host's database) to see where it is and carry on. */
function savedRun(close: () => void): HTMLElement {
    const area = h('textarea', { class: 'json-input', rows: 4, spellcheck: false, placeholder: '{ "version": 3, "journal": [ … ] }', 'aria-label': 'Saved state' });
    return h('details', { class: 'more saved-run' }, h('summary', null, 'Or pick up a saved run'),
        h('p', { class: 'muted small' }, 'A suspended run is just JSON. Paste one and the designer replays it, without running any step, to show the path it took and where it\'s waiting. If the design changed since, it says why the run no longer fits.'),
        area,
        h('div', { class: 'dialog-actions' }, h('button', { onclick: () => {
            try { JSON.parse(area.value); } catch (e) { toast(`That isn't JSON: ${(e as Error).message}`); return; }
            close();
            void openSaved(area.value.trim());
        } }, 'Open the saved run')));
}

async function openSaved(stateJson: string) {
    const compiled = compiledScript();
    if (typeof compiled === 'string') { toast(compiled); return; }
    stopRun();
    designer.select(undefined);
    session = new RunSession(compiled, { activate: (r, onTrace) => runtime.activate(r, onTrace), changed: s => sessionChanged(s) }, []);
    session.speed = speed;
    lockCode(true);
    updateHeader();
    await session.open(stateJson);
}

async function startRun(args: unknown[]) {
    const compiled = compiledScript();
    if (typeof compiled === 'string') { toast(compiled); return; }
    stopRun();
    designer.select(undefined);
    session = new RunSession(compiled, { activate: (r, onTrace) => runtime.activate(r, onTrace), changed: s => sessionChanged(s) }, args);
    session.speed = speed;
    lockCode(true);
    updateHeader();
    await session.start();
}

/** The code can't change under a run: the run view maps the trace onto the code it started with. */
function lockCode(locked: boolean) {
    editor?.updateOptions({ readOnly: locked });
    codeNote.textContent = locked ? 'Read-only while a run is shown' : codeNote.textContent;
}

function stopRun() {
    clearTimeout(autoTimer);
    autoCountdown = undefined;
    if (!session) return;
    session.stop();
    // Don't leave the old run going: the next one would wait behind it.
    if (session.busy) runtime.cancel();
    session = undefined;
    lockCode(false);
    codeNote.textContent = '';
    designer.showRun(undefined, 'idle');
    decorations?.clear();
    highlightCode(designer.selected);
    updateHeader();
}

function sessionChanged(s: RunSession) {
    if (s !== session) return;
    if (!s.busy) collectSamples(s);
    designer.showRun(s.view, s.busy ? 'running' : s.phase);
    const said = s.busy ? 'Running' : statusText(s);
    if (runAnnouncer.textContent !== said) runAnnouncer.textContent = said;
    paintCodeRun();
    updateHeader();
    if (!s.busy) {
        const current = s.view.current;
        if (current) designer.canvas.reveal(current);
        scheduleAuto(s);
    } else if (s.view.current) {
        designer.canvas.reveal(s.view.current);
    }
}

/** Waits and retries skip ahead on their own after a moment, so a run plays through like a movie. */
function scheduleAuto(s: RunSession) {
    clearTimeout(autoTimer);
    autoCountdown = undefined;
    if (!autoAdvance || s.phase !== 'suspended') return;
    if (!s.nextTimer && !s.continued) return;
    if (s.continued && s.runNumber >= 3) return;
    const delay = 2200;
    autoCountdown = { until: Date.now() + delay, blockId: s.view.current };
    autoTimer = setTimeout(() => { autoCountdown = undefined; if (session === s) void s.skipAhead(); }, delay);
    designer.showRun(s.view, s.phase);
}

function collectSamples(s: RunSession) {
    const samples = new Map<string, unknown>();
    s.compiled.doc.params.forEach((p, i) => samples.set(p.name, s.args[i]));
    walk(s.compiled.doc.body, b => {
        const name = (b.kind === 'call' || b.kind === 'event') ? b.saveAs : undefined;
        if (!name) return;
        const calls = s.callsOf(b.id).filter(c => c.status === 'ok' && c.resultJson !== undefined);
        const last = calls[calls.length - 1];
        if (last) { try { samples.set(name, JSON.parse(last.resultJson!)); } catch { /* not JSON */ } }
    });
    lastRun = { samples };
}

function samplePreview(path: string): string | undefined {
    if (!lastRun) return undefined;
    const parts = path.replace(/\[(\d+)\]/g, '.$1').split('.');
    let value = lastRun.samples.get(parts[0]);
    if (value === undefined) return undefined;
    for (const p of parts.slice(1)) {
        if (value === null || typeof value !== 'object') return undefined;
        value = (value as Record<string, unknown>)[p];
    }
    if (value === undefined) return undefined;
    const text = typeof value === 'string' ? `“${value}”` : JSON.stringify(value);
    return text.length > 42 ? text.slice(0, 40) + '…' : text;
}

// ---- Run view: the side panel and the bubbles next to cards ----

const formatTime = (ms: number) => new Date(ms).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function statusText(s: RunSession): string {
    const waitingOn = s.suspensions.map(x => x.kind === 'event' ? `“${x.eventNames?.join(' or ')}”` : x.kind === 'retry' ? `a retry of ${x.name}` : x.kind === 'sleep' ? 'a timer' : x.name);
    return s.phase === 'completed' ? 'Finished'
        : s.phase === 'faulted' ? (s.last?.status === 'Error' ? 'Couldn\'t run' : 'Failed')
        : s.continued ? 'Ready for the next run'
        : s.ready ? 'Ready to carry on'
        : `Waiting for ${waitingOn.join(', ')}`;
}

function statusPill(s: RunSession): HTMLElement {
    const [cls, text] = s.busy ? ['running', 'Running…'] : [s.phase, statusText(s)];
    return h('span', { class: `status-pill ${cls}` }, cls === 'running' ? h('span', { class: 'spinner' }) : null, text);
}

function runPanel(selected: string | undefined): HTMLElement {
    const s = session;
    if (!s) return h('div');
    const block = selected ? findBlock(s.body, selected) : undefined;
    const head = h('header', { class: 'run-head' },
        statusPill(s),
        h('div', { class: 'run-meta' }, h('span', null, s.compiled.doc.mode === 'workflow' ? 'Workflow time ' : 'Ran at '), h('strong', null, formatTime(s.clock))),
        h('div', { class: 'run-actions' },
            h('button', { onclick: () => openRunDialog() }, icon('refresh-cw'), 'Run again'),
            s.state && s.phase === 'suspended' && !s.busy ? h('button', { title: 'The JSON your host would store. Paste it into Run → Pick up a saved run.', onclick: () => copy(s.state!, 'Saved state copied') }, icon('copy'), 'Copy saved state') : null));
    const content = block ? stepDetails(s, block) : selected === 'start' ? startDetails(s) : timeline(s);
    return h('div', { class: 'run-panel' }, head, panelActions(s), content);
}

/** What to do next when no card on the diagram offers it: waits made in custom code, waits in hidden steps, and the next run. */
function panelActions(s: RunSession): HTMLElement | null {
    if (s.busy || s.phase !== 'suspended') return null;
    if (s.ready) {
        return h('div', { class: 'run-waiting' }, h('strong', null, s.continued ? 'A fresh run is ready' : 'Nothing to wait for'),
            h('p', { class: 'muted' }, s.continued ? 'It starts with an empty history. Your host would start it right away.' : 'Your host only has to resume it.'),
            h('div', { class: 'bubble-actions' }, h('button', { class: 'primary', onclick: () => { clearTimeout(autoTimer); void s.skipAhead(); } }, s.continued ? 'Start the next run' : 'Carry on')));
    }
    const offered = new Set<Suspension>();
    walk(s.body, b => { if (s.view.blocks.get(b.id)?.status === 'waiting' && designer.canvas.shows(b.id)) { const x = s.suspensionFor(b); if (x) offered.add(x); } });
    const rest = s.suspensions.filter(x => !offered.has(x));
    if (!rest.length) return null;
    return h('div', { class: 'run-waiting' }, ...rest.map(x => {
        const when = dueText(s, x);
        if (x.kind === 'event') {
            const names = x.eventNames ?? [];
            return h('div', { class: 'run-wait' }, h('strong', null, `Waiting for “${names.join('” or “')}”`), when ? h('p', { class: 'muted' }, `It gives up ${when}.`) : null, ...eventForm(s, x, names, undefined));
        }
        return h('div', { class: 'run-wait' }, h('strong', null, x.kind === 'retry' ? `${x.name} failed, trying again ${when}` : x.kind === 'sleep' ? `A timer, due ${when}` : `Waiting for ${x.name}`),
            h('div', { class: 'bubble-actions' }, h('button', { class: 'primary', onclick: () => { clearTimeout(autoTimer); void s.skipAhead(x); } }, x.kind === 'retry' ? 'Retry now' : x.kind === 'sleep' ? 'Skip ahead' : 'Resume it')));
    }));
}

function dueText(s: RunSession, x: Suspension) {
    if (x.resumeAtMs === undefined) return '';
    const due = x.resumeAtMs - s.clock;
    return due <= 0 ? 'now' : `in ${spanText(due)}`;
}

/** Fill in an event and send it, or let its wait time out. */
function eventForm(s: RunSession, x: Suspension, names: string[], shape: Shape | undefined): HTMLElement[] {
    let name = names[0] ?? '';
    let payload = eventSample({ ...s.compiled.doc.samples, ...doc.samples }, name, shape);
    const send = h('button', { class: 'primary', onclick: () => void s.raise(name, JSON.stringify(payload ?? null)) }, 'Send it');
    const editor = () => sampleEditor(shape ?? { type: 'any' }, payload, 'Event data', v => { payload = v; doc.samples = { ...doc.samples, [name]: JSON.stringify(v) }; save(); }, ok => { send.disabled = !ok; });
    const form = h('div', { class: 'bubble-form' }, editor());
    const pick = names.length > 1 ? h('select', { 'aria-label': 'Event to send' }, ...names.map(n => h('option', { value: n }, n))) : null;
    pick?.addEventListener('change', () => { name = pick.value; payload = eventSample({ ...s.compiled.doc.samples, ...doc.samples }, name, shape); send.disabled = false; form.replaceChildren(editor()); });
    return [...(pick ? [pick] : []), form, h('div', { class: 'bubble-actions' }, send, x.resumeAtMs !== undefined ? h('button', { onclick: () => void s.timeOut(x) }, 'Let it time out') : null)];
}

function startDetails(s: RunSession): HTMLElement {
    return h('div', { class: 'run-body' }, h('button', { class: 'link back', onclick: () => designer.select(undefined) }, '← All activity'),
        h('h3', null, 'Started with'),
        ...s.compiled.doc.params.map((p, i) => h('div', { class: 'io' }, h('div', { class: 'io-label' }, p.name), json(s.args[i]))));
}

function stepDetails(s: RunSession, block: Block): HTMLElement {
    const run = s.view.blocks.get(block.id);
    const { icon: glyph, color } = itemFor(block, catalog);
    const { title, summary } = summarize(block, catalog);
    const calls = s.callsOf(block.id);
    const body = h('div', { class: 'run-body' },
        h('button', { class: 'link back', onclick: () => designer.select(undefined) }, '← All activity'),
        h('div', { class: 'step-title', style: `--accent: ${color}` }, h('span', { class: 'step-icon' }, icon(glyph, 15)), h('div', null, h('strong', null, title), h('div', { class: 'muted' }, textOf(summary)))));
    if (!run) {
        body.append(h('p', { class: 'muted' }, s.phase === 'completed' || s.phase === 'faulted' ? 'This step didn\'t run.' : 'The run hasn\'t got here (yet).'));
        return body;
    }
    body.append(h('p', { class: `run-fact ${run.status}` }, run.status === 'running' ? 'Running now.' : run.status === 'waiting' ? 'Waiting here.' : run.status === 'failed' ? 'Failed here.' : run.visits > 1 ? `Ran ${run.visits} times.` : 'Ran.'));
    if (run.replayedOnly && run.status === 'done') body.append(h('p', { class: 'muted small' }, '↺ That was in an earlier activation. When the run woke up again, its results came from the journal instead of running again.'));
    if (calls.length) body.append(callPager(calls, block));
    if (run.status === 'failed' && s.last?.error) body.append(h('div', { class: 'io error' }, h('div', { class: 'io-label' }, 'Error'), h('pre', null, `${s.last.error.name}: ${s.last.error.message}`)));
    if (block.kind === 'forEach' || block.kind === 'repeat' || block.kind === 'while') {
        const rounds = designer.canvas.loopRounds(block);
        body.append(h('p', null, rounds ? `Went round ${plural(rounds, 'time')}.` : 'The steps inside didn\'t run.'));
    }
    return body;
}

function callPager(calls: TraceCall[], block: Block): HTMLElement {
    let index = calls.length - 1;
    const box = h('div', { class: 'calls' });
    const fn = block.kind === 'call' ? catalog.functions.find(f => f.name === block.fn) : undefined;
    const render = () => {
        const c = calls[index];
        const labels = c.name === 'waitForEvent' ? ['Event', 'Options'] : c.name === 'sleep' ? ['For'] : fn?.params.map(p => p.label) ?? [];
        box.replaceChildren(
            calls.length > 1 ? h('div', { class: 'pager' },
                h('button', { disabled: index === 0, 'aria-label': 'Previous', onclick: () => { index--; render(); } }, '‹'),
                h('span', null, `Call ${index + 1} of ${calls.length}`),
                h('button', { disabled: index === calls.length - 1, 'aria-label': 'Next', onclick: () => { index++; render(); } }, '›')) : '',
            h('div', { class: 'call-meta' }, c.replayed ? '↺ From the journal' : `⏱ ${c.durationMs < 1000 ? `${Math.round(c.durationMs)} ms` : `${(c.durationMs / 1000).toFixed(1)} s`}`, c.status === 'pending' ? ' · still waiting' : ''),
            h('div', { class: 'io' }, h('div', { class: 'io-label' }, 'It was given'),
                ...c.argsJson.map((a, i) => h('div', { class: 'io-arg' }, h('span', { class: 'io-name' }, labels[i] ?? `#${i + 1}`), jsonText(a)))),
            c.status === 'error' ? h('div', { class: 'io error' }, h('div', { class: 'io-label' }, 'It failed'), h('pre', null, c.error ?? ''))
                : c.status === 'ok' ? h('div', { class: 'io' }, h('div', { class: 'io-label' }, 'It gave back'), c.resultJson === undefined ? h('span', { class: 'muted' }, 'nothing') : jsonText(c.resultJson))
                : h('div', { class: 'io' }, h('div', { class: 'io-label' }, 'Result'), h('span', { class: 'muted' }, c.status === 'running' ? 'Running…' : 'Not yet')));
    };
    render();
    return box;
}

function jsonText(text: string) {
    try { return json(JSON.parse(text)); } catch { return h('pre', null, text); }
}

function json(value: unknown): HTMLElement {
    if (typeof value === 'string' && value.length < 200 && !value.includes('\n')) return h('div', { class: 'json-string' }, `“${value}”`);
    return h('pre', { class: 'json' }, JSON.stringify(value, null, 2) ?? 'undefined');
}

function timeline(s: RunSession): HTMLElement {
    const body = h('div', { class: 'run-body' });
    if (s.phase === 'completed' && s.last?.valueJson !== undefined) body.append(h('div', { class: 'io result' }, h('div', { class: 'io-label' }, 'It finished with'), jsonText(s.last.valueJson)));
    if (s.phase === 'completed' && s.last?.valueJson === undefined) body.append(h('div', { class: 'io result' }, h('div', { class: 'io-label' }, 'It finished'), h('span', { class: 'muted' }, 'with no result')));
    if (s.phase === 'faulted' && s.last?.error) body.append(h('div', { class: 'io error' }, h('div', { class: 'io-label' }, s.last.status === 'Error' ? 'The host refused it' : 'It failed'), h('pre', null, `${s.last.error.name}: ${s.last.error.message}`)));
    body.append(h('h3', null, 'Activity'), h('p', { class: 'muted small' }, s.compiled.doc.mode === 'workflow'
        ? 'Every time the run wakes up, a fresh engine replays what already happened from its saved state, then carries on. Click a step to see what it was given and gave back.'
        : 'Click a step to see what it was given and gave back.'));
    const list = h('ol', { class: 'activity' });
    for (const a of s.activations) {
        const r = a.response;
        const replayed = a.trace.calls.filter(c => c.replayed).length;
        const ran = a.trace.calls.filter(c => !c.replayed && c.name !== 'sleep' && c.name !== 'waitForEvent' && c.name !== 'continueAsNew');
        const item = h('li', { class: `activation ${r ? r.status.toLowerCase() : 'running'}` },
            h('div', { class: 'activation-head' }, h('strong', null, a.label), a.detail ? h('span', { class: 'muted' }, a.detail) : null, a.run > 1 ? h('span', { class: 'tag' }, `run ${a.run}`) : null),
            replayed ? h('div', { class: 'muted small' }, `↺ ${plural(replayed, 'step')} answered from the journal`) : null,
            h('ul', { class: 'events' }, ...ran.map(c => {
                const id = callBlocksOf(s, a).get(c.seq) ?? blockAt(s.compiled.ranges, c.offset);
                const block = id ? findBlock(s.body, id) : undefined;
                const label = block ? summarize(block, catalog).title : c.name;
                return h('li', { class: `event ${c.status}` },
                    h('button', { class: 'link', onclick: () => block && designer.select(block.id, { reveal: true }) },
                        h('span', { class: 'event-icon' }, c.status === 'ok' ? '✓' : c.status === 'error' ? '✕' : c.status === 'running' ? '…' : '⏸'), label),
                    c.status === 'ok' && c.resultJson ? h('span', { class: 'event-result' }, short(c.resultJson)) : c.status === 'error' ? h('span', { class: 'event-result error' }, c.error ?? '') : null);
            }), ...(r?.logs ?? []).filter(l => l.kind === 'console').map(l => h('li', { class: `event log ${l.level}` }, h('span', { class: 'event-icon' }, icon('notebook-pen', 12)), l.text))),
            r ? h('div', { class: 'activation-outcome' }, outcomeText(r)) : h('div', { class: 'activation-outcome' }, h('span', { class: 'spinner' }), ' Running'));
        list.append(item);
    }
    body.append(list);
    return body;
}

const callBlockCache = new WeakMap<object, Map<number, string>>();
/** Which block made each call in an activation (calls in Promise.all share one statement). */
function callBlocksOf(s: RunSession, a: RunSession['activations'][number]): Map<number, string> {
    if (a === s.current) return s.view.callBlocks;
    let map = callBlockCache.get(a.trace);
    if (!map) callBlockCache.set(a.trace, map = mapTrace(s.body, s.compiled.ranges, s.compiled.mainStart, a.trace, { phase: 'suspended' }).callBlocks);
    return map;
}

function outcomeText(r: NonNullable<RunSession['last']>): string {
    switch (r.status) {
        case 'Completed': return 'Finished.';
        case 'Suspended': return `Paused and saved (${r.stateBytes < 1024 ? `${r.stateBytes} B` : `${(r.stateBytes / 1024).toFixed(1)} KB`} of state). Nothing is running.`;
        case 'ContinuedAsNew': return 'Ended this run; the next one starts fresh.';
        case 'Faulted': return `Failed: ${r.error?.message ?? ''}`;
        case 'Replayed': return r.suspensions.length ? 'Replayed from the saved state. Nothing ran again.' : 'Replayed from the saved state.';
        default: return r.error?.message ?? 'Refused.';
    }
}

function short(json: string) {
    let text = json;
    try { const v = JSON.parse(json); text = typeof v === 'string' ? `“${v}”` : JSON.stringify(v); } catch { /* raw */ }
    return text.length > 60 ? text.slice(0, 58) + '…' : text;
}

function runBubble(id: string): HTMLElement | undefined {
    const s = session;
    if (!s || s.busy) return undefined;
    const block = findBlock(s.body, id);
    const run = s.view.blocks.get(id);
    if (!block || !run) return undefined;
    if (run.status === 'failed') {
        return h('div', { class: 'bubble failed' }, h('strong', null, 'Failed here'), h('p', null, s.last?.error?.message ?? ''));
    }
    if (run.status !== 'waiting') return undefined;
    const susp = s.suspensionFor(block);
    if (!susp) return undefined;
    const countdown = autoCountdown && autoCountdown.blockId === id ? h('div', { class: 'countdown' }, h('span', { class: 'countdown-bar', style: `animation-duration: ${Math.max(0, autoCountdown.until - Date.now())}ms` }), 'Skipping ahead…',
        h('button', { class: 'link', onclick: () => { clearTimeout(autoTimer); autoCountdown = undefined; designer.showRun(s.view, s.phase); } }, 'Wait')) : null;
    const when = dueText(s, susp);
    if (block.kind === 'event') {
        return h('div', { class: 'bubble waiting' },
            h('strong', null, `Waiting for “${block.event}”`),
            h('p', { class: 'muted' }, block.timeout ? `It gives up ${when} (${describeDuration(block.timeout)} after it started waiting).` : 'It waits as long as it takes.'),
            ...eventForm(s, susp, [block.event], block.payload));
    }
    if (block.kind === 'wait') {
        return h('div', { class: 'bubble waiting' }, h('strong', null, `Waiting ${describeDuration(block.duration)}`),
            h('p', { class: 'muted' }, `Wakes up ${when}. Your host would resume it then; here you can skip ahead.`), countdown,
            h('div', { class: 'bubble-actions' }, h('button', { class: 'primary', onclick: () => { clearTimeout(autoTimer); void s.skipAhead(susp); } }, 'Skip ahead ▸')));
    }
    return h('div', { class: 'bubble waiting' }, h('strong', null, `Failed, trying again ${when}`),
        h('p', { class: 'muted' }, `Attempt ${susp.attempt} hit a temporary error. The run is saved and retries later, even after a restart.`), countdown,
        h('div', { class: 'bubble-actions' }, h('button', { class: 'primary', onclick: () => { clearTimeout(autoTimer); void s.skipAhead(susp); } }, 'Retry now ▸')));
}

function spanText(ms: number) {
    const units: [number, string][] = [[86_400_000, 'day'], [3_600_000, 'hour'], [60_000, 'minute'], [1000, 'second']];
    for (const [size, unit] of units) if (ms >= size) { const n = Math.round(ms / size); return plural(n, unit); }
    return 'a moment';
}

// ---- Templates ----

function openGallery() {
    let language = galleryLanguage;
    const card = (t: Template) => h('button', { class: 'template-card', onclick: () => { close(); openDoc({ ...t.doc(), language }); } },
        h('span', { class: 'template-icon' }, icon(t.icon, 20)), h('strong', null, t.name), h('span', { class: 'muted' }, t.description));
    const blank = (mode: Mode) => h('button', { class: 'template-card blank', onclick: () => { close(); openDoc(emptyDoc(mode, language)); } },
        h('span', { class: 'template-icon' }, icon('plus', 20)), h('strong', null, mode === 'workflow' ? 'Blank workflow' : 'Blank script'),
        h('span', { class: 'muted' }, mode === 'workflow' ? 'Steps that can wait for days: timers, approvals, retries.' : 'Runs start to finish and gives back a result.'));
    const exampleButtons = playgroundExamples.map(e =>
        h('button', { class: 'example-row', onclick: () => { close(); openExample(e.id, language); } }, h('strong', null, e.name), h('span', { class: 'muted' }, e.description)));
    const languages = ['javascript', 'typescript'] as const;
    const languageButtons = languages.map(l => h('button', {
        role: 'radio', 'aria-checked': String(l === language), class: l === language ? 'on' : '',
        onclick: () => {
            language = galleryLanguage = l;
            localStorage.setItem(LANGUAGE_KEY, l);
            languageButtons.forEach((b, i) => { const on = languages[i] === l; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); });
        },
    }, l === 'javascript' ? 'JavaScript' : 'TypeScript'));
    const paste = h('textarea', { class: 'paste-code', rows: 5, spellcheck: false, placeholder: 'async function main(input) {\n    …\n}' });
    const pasteMode = h('select', { 'aria-label': 'Kind' }, h('option', { value: 'workflow' }, 'Workflow'), h('option', { value: 'script' }, 'Script'));
    const body = h('div', { class: 'gallery' },
        h('div', { class: 'gallery-head' },
            h('h2', null, 'What do you want to build?'),
            h('div', { class: 'gallery-language' }, h('span', { class: 'muted' }, 'Write it in'), h('div', { class: 'segmented small', role: 'radiogroup', 'aria-label': 'Language' }, ...languageButtons))),
        h('p', { class: 'muted' }, 'Start from a template and change it, or start blank. Everything is saved in this browser as you go. You can switch between JavaScript and TypeScript, or workflow and script, at any time.'),
        h('h3', null, 'Workflows', h('span', { class: 'muted' }, ' · durable: waits, approvals, retries')),
        h('div', { class: 'template-grid' }, blank('workflow'), ...workflowTemplates.map(card)),
        h('h3', null, 'Scripts', h('span', { class: 'muted' }, ' · run start to finish: calculate and decide')),
        h('div', { class: 'template-grid' }, blank('script'), ...scriptTemplates.map(card)),
        h('details', { class: 'more' }, h('summary', null, 'Open hand-written code'),
            h('p', { class: 'muted' }, 'The playground\'s examples are plain code. The designer reads them back into blocks:'),
            h('div', { class: 'example-list' }, ...exampleButtons),
            h('p', { class: 'muted' }, 'Or paste your own, in JavaScript or TypeScript:'), paste,
            h('div', { class: 'dialog-actions' }, pasteMode, h('button', { onclick: () => {
                try {
                    const parsed = readPasted(paste.value, pasteMode.value as Mode, language);
                    close();
                    openDoc(parsed.doc);
                } catch (err) { toast(`That code couldn't be read: ${(err as Error).message}`); }
            } }, 'Open'))));
    const close = modal(body, 'wide');
}

/** Reads pasted code in the language picked, or as TypeScript when it only makes sense that way. */
function readPasted(code: string, mode: Mode, language: Language) {
    try { return parseCode(code, { mode, language }, catalog); }
    catch (err) {
        if (language === 'typescript') throw err;
        try { return parseCode(code, { mode, language: 'typescript' }, catalog); } catch { throw err; }
    }
}

type PlaygroundExample = { id: string; name: string; file: string; description: string; args: unknown[]; events?: Record<string, string> };
const playgroundExamples = exampleIndex as PlaygroundExample[];

/** Opens one of the playground's hand-written examples (JavaScript) by reading its code back into blocks. */
function openExample(id: string, language: Language = 'javascript'): boolean {
    const e = playgroundExamples.find(x => x.id === id);
    if (!e) return false;
    try {
        const parsed = parseCode(examples[`../../examples/${e.file}`], 'workflow', catalog);
        parsed.doc.name = e.name;
        parsed.doc.params.forEach((p, i) => p.sample = e.args[i]);
        parsed.doc.samples = e.events;
        parsed.doc.language = language;
        openDoc(parsed.doc, `Opened the “${e.name}” example from its code`);
        return true;
    } catch (err) {
        toast(`Couldn't open it: ${(err as Error).message}`);
        return false;
    }
}

// ---- Sharing ----

/** The design as JavaScript, for the playground (which runs JavaScript). */
function javaScriptCode(): string {
    const code = codeSource === 'code' ? codeModel().getValue() : current.code;
    if (languageOf(doc) === 'javascript') return code;
    // The diagram written as JavaScript reads best. Custom code can still hold types: strip them then.
    const js = generate({ ...doc, language: 'javascript' }, catalog).code;
    try { parseCode(js, { mode: doc.mode, language: 'javascript' }, catalog); return js; }
    catch { try { return stripTypes(code); } catch { return js; } }
}

async function share() {
    designer.flush();
    if (codePending) codeEdited.flush();
    if (codeError) { toast(`Fix the code first: ${codeError}`); return; }
    const code = await encodeShare({ doc });
    const url = `${location.origin}${location.pathname}#d=${code}`;
    copy(url, 'Link copied. Anyone with it gets this design.');
}

/** The playground takes a share link of { e: example, n: name, c: code, a: arguments JSON, ev: sample events }. */
async function openInPlayground() {
    designer.flush();
    if (codePending) codeEdited.flush();
    const code = await encodeShare({ n: doc.name, ev: doc.samples, c: javaScriptCode(), a: JSON.stringify(doc.params.map(p => p.sample ?? null), null, 2) });
    location.href = `../#code=${code}`;
}

async function fromHash(): Promise<boolean> {
    const hash = new URLSearchParams(location.hash.slice(1));
    try {
        const d = hash.get('d');
        if (d) {
            const data = await decodeShare<{ doc: Doc }>(d);
            openDoc(data.doc);
            // Opened once: a reload shouldn't replace what you've changed since with the link's version.
            history.replaceState(null, '', location.pathname);
            return true;
        }
        const src = hash.get('src');
        if (src) {
            // From the playground: { c: code, a: args JSON, m: mode }
            const data = await decodeShare<{ c: string; a?: string; m?: Mode; n?: string }>(src);
            const parsed = parseCode(data.c, { mode: data.m ?? 'workflow', language: 'javascript' }, catalog);
            parsed.doc.name = data.n ?? 'From the playground';
            try { const args = JSON.parse(data.a ?? '[]'); parsed.doc.params.forEach((p, i) => p.sample = args[i]); } catch { /* keep defaults */ }
            openDoc(parsed.doc);
            history.replaceState(null, '', location.pathname);
            return true;
        }
        // `&lang=typescript` (or javascript) opens an example or template in that language.
        const lang = hash.get('lang');
        const language: Language | undefined = lang === 'typescript' || lang === 'javascript' ? lang : undefined;
        const example = hash.get('example');
        if (example && openExample(example, language)) { history.replaceState(null, '', location.pathname); return true; }
        const t = hash.get('template');
        const template = t ? allTemplates.find(x => x.id === t) : undefined;
        if (template) { openDoc({ ...template.doc(), ...(language ? { language } : {}) }); history.replaceState(null, '', location.pathname); return true; }
    } catch (e) {
        toast(`That link couldn't be opened: ${(e as Error).message}`);
    }
    return false;
}

// ---- Bits ----

let dialogs = 0;
/** Shows a dialog over the page. The browser keeps the focus inside, closes it on Escape and gives the focus back. */
function modal(content: HTMLElement, size = ''): () => void {
    const heading = content.querySelector('h2');
    if (heading) heading.id = `dialog-${++dialogs}`;
    const close = () => dialog.close();
    const dialog: HTMLDialogElement = h('dialog', { class: `modal ${size}`, 'aria-labelledby': heading?.id }, content,
        h('button', { class: 'icon-button dialog-close', title: 'Close', 'aria-label': 'Close', onclick: () => close() }, icon('x', 18)));
    dialog.addEventListener('pointerdown', e => {
        const r = dialog.getBoundingClientRect();
        if (e.target === dialog && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) close();
    });
    dialog.addEventListener('close', () => { if (dialog.contains(toastEl)) document.body.append(toastEl); dialog.remove(); });
    document.body.append(dialog);
    dialog.showModal();
    return close;
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
const toastEl = h('div', { class: 'toast', role: 'alert', hidden: true });
document.body.append(toastEl);
let toastAction = false;
function toast(message: string, ok = false, action?: { label: string; run: () => void }) {
    // An open dialog covers the rest of the page, so the message goes in it.
    ([...document.querySelectorAll('dialog[open]')].pop() ?? document.body).append(toastEl);
    toastAction = !!action;
    toastEl.replaceChildren(message, ...(action ? [h('button', { onclick: () => { toastEl.hidden = true; action.run(); requestAnimationFrame(() => designer.canvas.fit(true)); } }, action.label)] : []));
    toastEl.classList.toggle('ok', ok);
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.hidden = true, action ? 10_000 : 4000);
}

function status(text: string) { statusLine.textContent = text; }

function copy(text: string, message: string) {
    // Not there at all on a page served over plain http.
    (navigator.clipboard?.writeText(text) ?? Promise.reject()).then(() => toast(message, true), () => {
        const area = h('textarea', { class: 'json-input', rows: 6, readOnly: true, 'aria-label': 'Text to copy' });
        area.value = text;
        modal(h('div', null, h('h2', null, 'Copy it from here'), h('p', { class: 'muted' }, 'The browser didn\'t allow copying for you. Press Ctrl+C.'), area));
        area.focus();
        area.select();
    });
}

// Resizing the code drawer.
resizer.addEventListener('pointerdown', e => {
    const startY = e.clientY;
    const startH = codeDrawer.offsetHeight;
    resizer.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent) => { codeDrawer.style.height = `${Math.max(120, Math.min(window.innerHeight - 220, startH - (m.clientY - startY)))}px`; };
    const up = () => { resizer.removeEventListener('pointermove', move); resizer.removeEventListener('pointerup', up); };
    resizer.addEventListener('pointermove', move);
    resizer.addEventListener('pointerup', up);
});

window.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); if (!session && !runButton.disabled && !document.querySelector('dialog[open]')) openRunDialog(); }
});

// ---- Start ----

runtime.ready.then(v => {
    runtimeReady = true;
    versions.textContent = `Jint.Workflows ${v.workflows} · Jint ${v.jint} · running in your browser`;
    updateHeader();
}, e => {
    versions.textContent = 'The .NET runtime couldn\'t start. Reload the page to try again.';
    runButton.title = 'The .NET runtime couldn\'t start. Reload the page to try again.';
    toast(`Couldn't start .NET: ${(e as Error).message}`);
});

void (async () => {
    const opened = await fromHash();
    if (!opened) {
        updateHeader();
        if (!loadSaved()) openGallery();
    }
    if (localStorage.getItem(`${STORAGE}:code`) === 'open') toggleCode(true);
    window.addEventListener('hashchange', () => void fromHash());
})();

// For the console and the end-to-end tests.
Object.assign(window, {
    designerDebug: {
        get doc() { return doc; },
        get session() { return session; },
        code: () => codeSource === 'code' ? codeModel().getValue() : current.code,
        markers: () => monaco.editor.getModelMarkers({ resource: codeModel().uri }).filter(m => m.severity >= monaco.MarkerSeverity.Warning).map(m => `${m.startLineNumber}: ${m.message}`),
    },
});
