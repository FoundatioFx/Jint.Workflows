import * as monaco from './monaco';
import * as typescript from 'monaco-editor/languages/features/typescript/register.js';
import 'monaco-editor/languages/definitions/typescript/register.js';
import 'monaco-editor/languages/definitions/javascript/register.js';
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker';
import TypeScriptWorker from 'monaco-editor/language/typescript/ts.worker.js?worker';
import workflowTypes from './workflow.d.ts?raw';
import catalog from '../../examples/index.json';
import './style.css';

// ---- Types shared with playground/Jint.Workflows.Playground/PlaygroundRunner.cs ----
type Suspension = { id: number; kind: 'sleep' | 'event' | 'retry' | 'suspend'; name: string; eventNames?: string[]; resumeAtMs?: number; attempt: number };
type JournalEntry = { slot: number; type: string; name: string; resultJson?: string; error?: string; code?: string; seq?: number; atMs?: number; resumeAtMs?: number; eventNames?: string[]; attempt: number; pending: boolean };
type Log = { kind: 'console' | 'step'; level: string; text: string; atMs: number };
type Response = {
    status: 'Completed' | 'Suspended' | 'Faulted' | 'ContinuedAsNew' | 'Error';
    valueJson?: string; error?: { name: string; message: string; code?: string; step?: string };
    stateJson?: string; stateBytes: number; runId?: string; parentRunId?: string;
    suspensions: Suspension[]; journal: JournalEntry[]; logs: Log[]; nowMs: number; elapsedMs: number;
};
type Request = { action: 'start' | 'resume' | 'event' | 'timeout'; script: string; entryPoint: string; argsJson?: string; stateJson?: string; nowMs: number; eventName?: string; payloadJson?: string; suspensionId?: number };
type Example = { id: string; name: string; file: string; args: unknown[] | string; description: string; events?: Record<string, string>; code: string; /** For a shared script, the example it was made from. */ from?: string };
type Activation = { label: string; detail?: string; response: Response; replayed: number; scriptChanged: boolean };
type Saved = { version: 1; example: string; code: Record<string, string>; args: Record<string, string>; /** The last script opened from a link. */ shared?: Example };

const sources = import.meta.glob('../../examples/*.js', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const examples: Example[] = (catalog as Omit<Example, 'code'>[]).map(e => ({ ...e, code: sources[`../../examples/${e.file}`] ?? '' }));
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const storageKey = 'jint-workflows-playground-v1';
const activationTimeoutMs = 20_000;

// ---- Editor ----
self.MonacoEnvironment = {
    getWorker: (_id, label) => label === 'typescript' || label === 'javascript' ? new TypeScriptWorker() : new EditorWorker()
};
for (const defaults of [typescript.typescriptDefaults, typescript.javascriptDefaults]) {
    defaults.setCompilerOptions({
        target: typescript.ScriptTarget.ESNext, lib: ['es2023'], types: [],
        allowJs: true, checkJs: true, allowNonTsExtensions: true, noEmit: true, strict: false
    });
    defaults.setEagerModelSync(true);
    // The examples take plain JSON arguments; "could infer a better type" hints are noise here.
    defaults.setDiagnosticsOptions({ noSemanticValidation: false, noSyntaxValidation: false, noSuggestionDiagnostics: true });
}
monaco.editor.defineTheme('playground', {
    base: 'vs-dark', inherit: true, rules: [], colors: {
        'editor.background': '#1e2026', 'editorLineNumber.foreground': '#626a79',
        'editorLineNumber.activeForeground': '#bdc5d2', 'editor.lineHighlightBackground': '#242730',
        'editor.selectionBackground': '#36465b', 'editorCursor.foreground': '#70d5b4'
    }
});
// The JavaScript service only sees JavaScript models, so the typings tab (a TypeScript model) is also an extra lib.
typescript.javascriptDefaults.addExtraLib(workflowTypes, 'file:///lib/workflow.d.ts');
const scriptModel = monaco.editor.createModel('', 'javascript', monaco.Uri.parse('file:///playground/workflow.js'));
const typesModel = monaco.editor.createModel(workflowTypes, 'typescript', monaco.Uri.parse('file:///playground/workflow.d.ts'));
const editor = monaco.editor.create($('editor'), {
    theme: 'playground', model: scriptModel, automaticLayout: true, minimap: { enabled: false },
    fontFamily: "'Cascadia Code', 'SFMono-Regular', Consolas, 'Liberation Mono', monospace", fontSize: 14,
    lineHeight: 24, padding: { top: 12 }, scrollBeyondLastLine: false,
    tabSize: 4, insertSpaces: true, renderLineHighlight: 'all', smoothScrolling: true,
    fixedOverflowWidgets: true, ariaLabel: 'Workflow script', bracketPairColorization: { enabled: true }
});
editor.onDidChangeCursorPosition(({ position }) => $('cursor').textContent = `Ln ${position.lineNumber}, Col ${position.column}`);
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => void run());
window.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !editor.hasTextFocus()) { e.preventDefault(); void run(); } });

let activeFile: 'workflow.js' | 'workflow.d.ts' = 'workflow.js';
function showFile(name: typeof activeFile) {
    activeFile = name;
    editor.setModel(name === 'workflow.js' ? scriptModel : typesModel);
    editor.updateOptions({ readOnly: name !== 'workflow.js' });
    $('active-file').textContent = name;
    $('file-note').textContent = name === 'workflow.js' ? `· entry point main()` : '· read only: what scripts can call here';
    $<HTMLButtonElement>('format-file').hidden = name !== 'workflow.js';
    renderTabs();
}
function renderTabs() {
    const tabs = $('file-tabs');
    tabs.replaceChildren(...(['workflow.js', 'workflow.d.ts'] as const).map(name => {
        const button = document.createElement('button');
        button.className = 'file-tab'; button.role = 'tab';
        button.setAttribute('aria-selected', String(name === activeFile));
        const icon = document.createElement('span'); icon.className = 'file-icon'; icon.textContent = name.endsWith('.d.ts') ? 'D' : 'JS';
        button.append(icon, document.createTextNode(name));
        if (name === 'workflow.js' && current && scriptModel.getValue() !== current.code) {
            const mark = document.createElement('span'); mark.className = 'dirty'; mark.textContent = '•'; button.append(mark);
        }
        button.onclick = () => showFile(name);
        return button;
    }));
}
$('format-file').onclick = () => void editor.getAction('editor.action.formatDocument')?.run();
monaco.editor.onDidChangeMarkers(() => {
    const markers = monaco.editor.getModelMarkers({ resource: scriptModel.uri }).filter(m => m.severity >= monaco.MarkerSeverity.Warning);
    const button = $('problems-status');
    button.textContent = markers.length === 1 ? '1 problem' : `${markers.length} problems`;
    button.classList.toggle('has-problems', markers.length > 0);
});
$('problems-status').onclick = () => { showFile('workflow.js'); void editor.getAction('editor.action.marker.next')?.run(); };

// ---- The .NET worker ----
let worker: Worker | undefined;
let ready: Promise<void> = Promise.resolve();
let nextId = 1;
const waiting = new Map<number, (response: Response) => void>();
function startWorker() {
    worker?.terminate();
    for (const resolve of waiting.values()) resolve(failure('PlaygroundError', 'The runtime restarted.'));
    waiting.clear();
    const w = new Worker(`${import.meta.env.BASE_URL}worker.js?v=${encodeURIComponent(__BUILD_ID__)}`, { type: 'module' });
    worker = w;
    ready = new Promise((resolve, reject) => {
        w.onmessage = ({ data }) => {
            if (data.type === 'ready') {
                $('versions').textContent = `Jint.Workflows ${data.versions.workflows} · Jint ${data.versions.jint}`;
                resolve();
            } else if (data.type === 'fatal') {
                $('versions').textContent = 'The .NET runtime failed to start';
                reject(new Error(data.message));
            } else if (data.type === 'done') {
                waiting.get(data.id)?.(data.response);
                waiting.delete(data.id);
                if (data.fatal) startWorker();
            }
        };
        w.onerror = e => { $('versions').textContent = 'The .NET runtime failed to start'; reject(new Error(e.message)); };
    });
    ready.then(() => $<HTMLButtonElement>('run').disabled = false, error => toast(`Couldn't start .NET in this browser: ${error.message}`));
}
function failure(name: string, message: string): Response {
    return { status: 'Error', error: { name, message }, stateBytes: 0, suspensions: [], journal: [], logs: [], nowMs: clock, elapsedMs: 0 };
}
async function activate(request: Request): Promise<Response> {
    try { await ready; } catch { return failure('RuntimeError', "The .NET runtime couldn't start in this browser. Check your connection and reload the page to try again."); }
    const id = nextId++;
    return new Promise(resolve => {
        const timer = setTimeout(() => {
            waiting.delete(id);
            startWorker();
            resolve(failure('Timeout', `Stopped after ${activationTimeoutMs / 1000} s. The playground restarted the runtime.`));
        }, activationTimeoutMs);
        waiting.set(id, response => { clearTimeout(timer); resolve(response); });
        worker!.postMessage({ type: 'activate', id, request });
    });
}

// ---- Session: one workflow, many activations ----
let current: Example | undefined;
let clock = 0;
let session: { startScript: string; activations: Activation[]; last?: Response; state?: string; payloads: Map<string, string> } | undefined;
let busy = false;

const minute = 60_000;
const startOfMinute = (ms: number) => Math.floor(ms / minute) * minute;
const formatTime = (ms: number) => new Date(ms).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function formatSpan(ms: number) {
    const abs = Math.abs(ms);
    const units: [number, string][] = [[86_400_000, 'd'], [3_600_000, 'h'], [60_000, 'm'], [1000, 's']];
    for (const [size, unit] of units) if (abs >= size) {
        const whole = Math.floor(abs / size); const rest = abs - whole * size;
        const next = units[units.findIndex(u => u[1] === unit) + 1];
        return next && rest >= next[0] && whole < 10 ? `${whole}${unit} ${Math.floor(rest / next[0])}${next[1]}` : `${whole}${unit}`;
    }
    return `${abs}ms`;
}
const bytes = (n: number) => n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;

async function run() {
    if (busy || !current || $<HTMLButtonElement>('run').disabled) return;
    let argsJson = $<HTMLTextAreaElement>('input').value.trim() || '[]';
    try {
        const parsed = JSON.parse(argsJson);
        argsJson = JSON.stringify(Array.isArray(parsed) ? parsed : [parsed]);
    } catch (e) {
        panel('input'); toast(`The arguments aren't valid JSON: ${(e as Error).message}`); return;
    }
    clock = startOfMinute(Date.now());
    session = { startScript: scriptModel.getValue(), activations: [], payloads: new Map() };
    await step('Started', undefined, { action: 'start', script: scriptModel.getValue(), entryPoint: 'main', argsJson, nowMs: clock });
}

async function step(label: string, detail: string | undefined, request: Request) {
    if (!session) return;
    // Opening another example (or Reset) while this runs replaces the session: this answer isn't for it.
    const own = session;
    busy = true;
    setBusy(true);
    const previous = session.last;
    const replayed = request.action === 'start' || previous?.status === 'ContinuedAsNew' ? 0 : (previous?.journal.filter(e => !e.pending).length ?? 0);
    const response = await activate(request).finally(() => { busy = false; setBusy(false); });
    if (session !== own) { render(); return; }
    clock = Math.max(clock, response.nowMs || clock);
    session.activations.push({ label, detail, response, replayed, scriptChanged: request.action !== 'start' && request.script !== session.startScript });
    session.last = response;
    if (response.stateJson) session.state = response.stateJson;
    render();
}

function resume(label: string, detail: string | undefined, action: Request['action'], extra: Partial<Request> = {}) {
    if (!session?.state) return;
    return step(label, detail, { action, script: scriptModel.getValue(), entryPoint: 'main', stateJson: session.state, nowMs: clock, ...extra });
}

function setBusy(on: boolean) {
    $<HTMLButtonElement>('run').disabled = on;
    for (const b of document.querySelectorAll<HTMLButtonElement>('#suspensions button')) b.disabled = on;
    if (on) { $('run-status').textContent = 'Running…'; $('run-status').className = ''; }
}

// ---- Rendering ----
function render() {
    const last = session?.last;
    $('clock').textContent = session ? formatTime(clock) : 'not started';
    $('empty-result').hidden = !!session;
    renderStatus(last);
    renderSuspensions(last);
    renderTimeline();
    renderJournal(last);
    renderState();
}

function renderStatus(last?: Response) {
    const status = $('run-status');
    if (!last) { status.textContent = 'Ready'; status.className = ''; return; }
    const n = session!.activations.length;
    const wakeups = n === 1 ? '1 activation' : `${n} activations`;
    const text: Record<Response['status'], string> = {
        Completed: `Completed · ${wakeups}`,
        Suspended: `Suspended · ${bytes(last.stateBytes)} saved`,
        ContinuedAsNew: `Continued as new · ${bytes(last.stateBytes)} saved`,
        Faulted: `Faulted · ${wakeups}`,
        Error: 'Refused',
    };
    status.textContent = text[last.status];
    status.className = last.status === 'Faulted' || last.status === 'Error' ? 'error' : last.status === 'Completed' ? 'success' : '';
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: (Node | string | undefined | false)[]): HTMLElementTagNameMap[K] {
    const node = Object.assign(document.createElement(tag), props) as HTMLElementTagNameMap[K];
    for (const child of children) if (child !== undefined && child !== false) node.append(child);
    return node;
}

function renderSuspensions(last?: Response) {
    const box = $('suspensions');
    box.replaceChildren();
    const show = last && (last.status === 'Suspended' || last.status === 'ContinuedAsNew');
    $('waiting').hidden = !show;
    if (!show || !last) return;

    if (last.status === 'ContinuedAsNew') {
        $('waiting-title').textContent = 'NEXT RUN';
        box.append(el('div', { className: 'suspension' },
            el('div', { className: 'suspension-title' }, el('span', { className: 'suspension-kind next', textContent: 'continueAsNew' }), 'A fresh run is ready'),
            el('p', { className: 'suspension-detail', textContent: `Empty journal, new run id, ${bytes(last.stateBytes)} of state. Your host starts it with ResumeWorkflowAsync.` }),
            el('div', { className: 'suspension-actions' }, button('Start next run ▸', true, () => resume('Next run started', undefined, 'resume')))));
        return;
    }

    $('waiting-title').textContent = last.suspensions.length > 1 ? `WAITING ON ${last.suspensions.length} THINGS` : 'WAITING ON';
    for (const s of last.suspensions) {
        const due = s.resumeAtMs !== undefined ? s.resumeAtMs - clock : undefined;
        const when = due === undefined ? '' : due <= 0 ? 'due now' : `in ${formatSpan(due)} (${formatTime(s.resumeAtMs!)})`;
        if (s.kind === 'event') {
            const name = s.eventNames?.[0] ?? '';
            const key = `${name}`;
            const payload = session!.payloads.get(key) ?? current?.events?.[name] ?? 'null';
            const input = el('input', { className: 'payload', value: payload, spellcheck: false, ariaLabel: `Payload for ${name}` });
            input.oninput = () => session!.payloads.set(key, input.value);
            const names = s.eventNames?.length ? s.eventNames : [name];
            const select = names.length > 1 ? el('select', {}, ...names.map(n => new Option(n, n))) : undefined;
            box.append(el('div', { className: 'suspension' },
                el('div', { className: 'suspension-title' }, el('span', { className: 'suspension-kind event', textContent: 'event' }), 'waitForEvent ', el('code', { textContent: names.map(n => `'${n}'`).join(' | ') })),
                el('p', { className: 'suspension-detail', textContent: when ? `Times out ${when}.` : 'No timeout: it waits until the event arrives.' }),
                el('label', { className: 'payload-label', textContent: 'Payload (JSON)' }), input,
                el('div', { className: 'suspension-actions' },
                    select,
                    button('Raise event', true, () => {
                        const eventName = select ? select.value : name;
                        try { JSON.parse(input.value || 'null'); } catch (e) { toast(`The payload isn't valid JSON: ${(e as Error).message}`); return; }
                        clock += minute;
                        return resume(`Event '${eventName}' raised`, input.value.length > 60 ? input.value.slice(0, 60) + '…' : input.value, 'event', { eventName, payloadJson: input.value || 'null', nowMs: clock });
                    }),
                    s.resumeAtMs !== undefined && button('Time out', false, () => { clock = Math.max(clock, s.resumeAtMs!); return resume(`'${name}' timed out`, undefined, 'timeout', { nowMs: clock, suspensionId: s.id }); }))));
        } else {
            const isRetry = s.kind === 'retry';
            box.append(el('div', { className: 'suspension' },
                el('div', { className: 'suspension-title' }, el('span', { className: `suspension-kind ${isRetry ? 'retry' : ''}`, textContent: isRetry ? 'retry' : s.name }),
                    isRetry ? el('span', {}, el('code', { textContent: s.name }), ` failed (attempt ${s.attempt})`) : s.kind === 'sleep' ? 'Timer' : `Suspended in ${s.name}`),
                el('p', { className: 'suspension-detail', textContent: s.resumeAtMs !== undefined ? `${isRetry ? 'Retries' : 'Fires'} ${when}. Your host would schedule a resume for then.` : 'Waiting for the host to resume it.' }),
                el('div', { className: 'suspension-actions' }, button(isRetry ? 'Retry now ▸' : 'Skip ahead ▸', true, () => {
                    if (s.resumeAtMs !== undefined) clock = Math.max(clock, s.resumeAtMs);
                    return resume(isRetry ? `Retried ${s.name}` : 'Timer fired', s.resumeAtMs !== undefined && due! > 0 ? `skipped ${formatSpan(due!)} ahead` : undefined, 'resume', { nowMs: clock, suspensionId: s.id });
                }))));
        }
    }
}

function button(text: string, primary: boolean, onclick: () => unknown) {
    const b = el('button', { textContent: text, className: primary ? 'primary' : '' });
    b.disabled = busy;
    b.onclick = () => void onclick();
    return b;
}

function renderTimeline() {
    const list = $('timeline');
    list.replaceChildren();
    if (!session) return;
    for (const a of session.activations) {
        const r = a.response;
        const ran = r.logs.filter(l => l.kind === 'step').length;
        const kind = r.status === 'Completed' ? 'completed' : r.status === 'ContinuedAsNew' ? 'continued' : r.status === 'Suspended' ? 'suspended' : 'faulted';
        const meta = a.replayed === 0 && ran === 0 ? undefined
            : el('div', { className: 'activation-meta' },
                a.replayed ? el('span', {}, 'replayed ', el('b', { textContent: String(a.replayed) }), a.replayed === 1 ? ' journal entry · ' : ' journal entries · ') : '',
                el('span', {}, 'ran ', el('b', { textContent: String(ran) }), ran === 1 ? ' step' : ' steps'),
                a.scriptChanged ? ' · with your edited script' : '');
        const lines = r.logs.length ? el('ul', { className: 'lines' }, ...r.logs.map(l => el('li', { className: l.kind === 'step' ? 'step' : l.level, textContent: l.text }))) : undefined;
        list.append(el('div', { className: `activation ${kind}` },
            el('div', { className: 'activation-head' }, el('span', { textContent: a.label }), a.detail && el('span', { className: 'muted', textContent: a.detail }), el('span', { className: 'muted', textContent: `· ${formatTime(r.nowMs || clock)} · ${Math.round(r.elapsedMs)} ms` })),
            meta, lines, outcome(r)));
    }
    const panelEl = $('timeline-panel');
    panelEl.scrollTop = panelEl.scrollHeight;
}

function outcome(r: Response) {
    switch (r.status) {
        case 'Completed':
            return el('div', { className: 'outcome' }, 'Completed.', r.valueJson !== undefined && el('pre', { textContent: r.valueJson }));
        case 'Suspended': {
            const what = r.suspensions.map(s => s.kind === 'event' ? `event ${s.eventNames?.map(n => `'${n}'`).join(' | ')}` : s.kind === 'retry' ? `a retry of ${s.name}` : s.kind === 'sleep' ? 'a timer' : s.name).join(', ');
            return el('div', { className: 'outcome' }, `Suspended, waiting for ${what}. Saved ${bytes(r.stateBytes)} of state; the engine is gone.`);
        }
        case 'ContinuedAsNew':
            return el('div', { className: 'outcome' }, `Continued as new. The next run starts with an empty journal (${bytes(r.stateBytes)}).`);
        default: {
            const e = r.error;
            const title = r.status === 'Error' ? 'The host refused this:' : 'Faulted:';
            return el('div', { className: 'outcome faulted' }, title, el('pre', { textContent: `${e?.name ?? 'Error'}: ${e?.message ?? ''}${e?.code ? `\ncode: ${e.code}` : ''}${e?.step ? `\nstep: ${e.step}` : ''}` }));
        }
    }
}

function renderJournal(last?: Response) {
    const journal = last?.journal?.length ? last.journal : session?.activations.slice().reverse().find(a => a.response.journal.length)?.response.journal ?? [];
    $('journal-count').textContent = String(journal.length);
    const box = $('journal');
    box.replaceChildren();
    if (!journal.length) { box.append(el('p', { className: 'panel-hint', textContent: last ? 'Nothing journaled yet.' : 'Run the workflow to fill the journal.' })); return; }
    if (last && (last.status === 'Completed' || last.status === 'Faulted')) box.append(el('p', { className: 'panel-hint', textContent: 'The run is over, so there is no state to keep. This is the journal from the last saved state.' }));
    for (const e of journal) {
        const value = e.pending
            ? e.type === 'retry' ? `failed ${e.attempt}×, retry at ${formatTime(e.resumeAtMs!)}` : e.resumeAtMs ? `until ${formatTime(e.resumeAtMs)}` : e.eventNames ? `for ${e.eventNames.join(' | ')}` : ''
            : e.type === 'step_error' ? `threw ${e.error}${e.code ? ` (${e.code})` : ''}` : e.resultJson ?? 'undefined';
        const label = e.name === '__wf_wait_event' ? `waitForEvent` : e.name || '(resume)';
        box.append(el('div', { className: `journal-row ${e.pending ? 'pending' : ''} ${e.type === 'step_error' ? 'failed' : ''}` },
            el('span', { className: 'slot', textContent: String(e.slot) }),
            el('span', { className: 'type', textContent: e.type.replace('_', ' ') }),
            el('span', {}, el('span', { className: 'name', textContent: label }), el('span', { className: 'value', textContent: value.length > 240 ? value.slice(0, 240) + '…' : value }))));
    }
}

function renderState() {
    const state = session?.state;
    $<HTMLButtonElement>('copy-state').disabled = !state;
    if (!state) { $('state-size').textContent = 'No state yet'; $('state').textContent = ''; return; }
    const size = new TextEncoder().encode(state).length;
    const over = session?.last && (session.last.status === 'Completed' || session.last.status === 'Faulted');
    $('state-size').textContent = `${bytes(size)} of JSON${over ? ' (last saved; the run is over)' : ', all your host stores'}`;
    try { $('state').textContent = JSON.stringify(JSON.parse(state), null, 2); } catch { $('state').textContent = state; }
}
$('copy-state').onclick = () => session?.state && copy(session.state, 'State copied');

function panel(name: 'timeline' | 'journal' | 'state' | 'input') {
    for (const id of ['timeline', 'journal', 'state', 'input']) {
        $(`${id}-panel`).hidden = id !== name;
        $(`${id}-tab`).setAttribute('aria-selected', String(id === name));
    }
}
for (const name of ['timeline', 'journal', 'state', 'input'] as const) $(`${name}-tab`).onclick = () => panel(name);

// ---- Examples, saving and sharing ----
function loadSaved(): Saved {
    try {
        const saved = JSON.parse(localStorage.getItem(storageKey) ?? '');
        if (saved?.version === 1) return saved;
    } catch { /* first visit */ }
    return { version: 1, example: examples[0].id, code: {}, args: {} };
}
let saved = loadSaved();
let saveTimer: ReturnType<typeof setTimeout> | undefined;
function save() {
    if (!current) return;
    const code = scriptModel.getValue();
    const args = $<HTMLTextAreaElement>('input').value;
    if (code === current.code) delete saved.code[current.id]; else saved.code[current.id] = code;
    if (args === argsText(current)) delete saved.args[current.id]; else saved.args[current.id] = args;
    saved.example = current.id;
    try { localStorage.setItem(storageKey, JSON.stringify(saved)); $('save-state').textContent = 'Saved locally'; }
    catch { $('save-state').textContent = 'Local save unavailable'; }
}
function changed() {
    clearTimeout(saveTimer);
    $('save-state').textContent = 'Saving…';
    saveTimer = setTimeout(save, 300);
    renderTabs();
}
scriptModel.onDidChangeContent(changed);
$('input').oninput = changed;

const argsText = (e: Example) => typeof e.args === 'string' ? e.args : JSON.stringify(e.args, null, 2);
function load(example: Example, code?: string, args?: string) {
    current = example;
    session = undefined;
    $<HTMLSelectElement>('examples').value = example.id;
    $('description').textContent = example.description;
    scriptModel.setValue(code ?? saved.code[example.id] ?? example.code);
    $<HTMLTextAreaElement>('input').value = args ?? saved.args[example.id] ?? argsText(example);
    showFile('workflow.js');
    save();
    render();
    panel('timeline');
}
const select = $<HTMLSelectElement>('examples');
/** The examples, after the script opened from a link: that one has its own place, so it doesn't replace your version of an example. */
const scripts = () => saved.shared ? [saved.shared, ...examples] : examples;
const listScripts = () => select.replaceChildren(...scripts().map(e => new Option(e.name, e.id)));
listScripts();
select.onchange = () => { const e = scripts().find(x => x.id === select.value); if (e) { history.replaceState(null, '', `#example=${e.id}`); load(e); } };
$('reset').onclick = () => { if (!current) return; delete saved.code[current.id]; delete saved.args[current.id]; load(current, current.code, argsText(current)); };

async function encodeShare(data: object) {
    const stream = new Blob([JSON.stringify(data)]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    const buffer = new Uint8Array(await new Response(stream).arrayBuffer());
    let binary = '';
    for (const b of buffer) binary += String.fromCharCode(b);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function decodeShare(text: string): Promise<{ e?: string; c?: string; a?: string; n?: string; ev?: Record<string, string> }> {
    const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return JSON.parse(await new Response(stream).text());
}
$('share').onclick = async () => {
    if (!current) return;
    const code = await encodeShare({ e: current.from ?? current.id, ...(current.id === 'shared' ? { n: current.name, ev: current.events } : {}), c: scriptModel.getValue(), a: $<HTMLTextAreaElement>('input').value });
    const url = `${location.origin}${location.pathname}#code=${code}`;
    copy(url, 'Link copied', () => { history.replaceState(null, '', `#code=${code}`); toast('The browser blocked copying. The link is in the address bar.'); });
};
$('open-designer').onclick = async () => {
    if (!current) return;
    // The designer reads the code back into blocks; anything it has no block for stays as code.
    const src = await encodeShare({ c: scriptModel.getValue(), a: $<HTMLTextAreaElement>('input').value, n: current.name });
    location.href = `${import.meta.env.BASE_URL}designer/#src=${src}`;
};
function copy(text: string, message: string, blocked = () => toast('Copying was blocked by the browser.')) {
    // Not there at all on a page served over plain http.
    (navigator.clipboard?.writeText(text) ?? Promise.reject()).then(() => toast(message, true), blocked);
}
let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(message: string, ok = false) {
    const t = $('toast');
    t.textContent = message;
    t.style.borderColor = ok ? '#3c6b5c' : '';
    t.style.background = ok ? '#213530' : '';
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.hidden = true, 3500);
}
$('run').onclick = () => void run();

async function fromHash() {
    const hash = new URLSearchParams(location.hash.slice(1));
    const shared = hash.get('code');
    if (shared) {
        try {
            const data = await decodeShare(shared);
            const example = examples.find(e => e.id === data.e);
            const next: Example = {
                id: 'shared', name: data.n ?? `${example?.name ?? 'Script'} (shared)`, file: '', from: example?.id,
                code: data.c ?? example?.code ?? '', args: data.a ?? (example ? argsText(example) : '[]'), events: data.ev ?? example?.events,
                description: 'Opened from a link. Your own versions of the examples are as you left them.',
            };
            // The same link again keeps what you've changed since.
            if (saved.shared?.code !== next.code || argsText(saved.shared) !== next.args) { delete saved.code.shared; delete saved.args.shared; }
            saved.shared = next;
            listScripts();
            load(next);
            history.replaceState(null, '', '#example=shared');
            return;
        } catch { toast("That shared link couldn't be read."); }
    }
    const byId = scripts().find(e => e.id === hash.get('example'));
    load(byId ?? scripts().find(e => e.id === saved.example) ?? examples[0]);
}
window.addEventListener('hashchange', () => void fromHash());

declare const __BUILD_ID__: string;
startWorker();
void fromHash();
