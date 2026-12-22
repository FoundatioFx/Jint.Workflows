type Child = Node | string | number | false | null | undefined | Child[];
type Props = Record<string, unknown> & { class?: string; style?: string; dataset?: Record<string, string> };

/** `h('div', { class: 'card', onclick }, 'text', child)` */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props | null = null, ...children: Child[]): HTMLElementTagNameMap[K] {
    const el = document.createElement(tag);
    if (props) {
        for (const [key, value] of Object.entries(props)) {
            if (value === undefined || value === null || value === false) continue;
            if (key === 'class') el.className = String(value);
            else if (key === 'style') el.setAttribute('style', String(value));
            else if (key === 'dataset') Object.assign(el.dataset, value);
            else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value as EventListener);
            else if (key.startsWith('aria-') || key === 'role' || key === 'for' || key === 'tabindex' || key === 'draggable' || key === 'contenteditable' || key === 'list' || key === 'spellcheck' || key === 'inputmode') el.setAttribute(key, value === true ? 'true' : String(value));
            else (el as unknown as Record<string, unknown>)[key] = value;
        }
    }
    append(el, children);
    return el;
}

export function append(el: Node, children: Child[]) {
    for (const child of children) {
        if (child === null || child === undefined || child === false) continue;
        if (Array.isArray(child)) append(el, child);
        else el.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
    }
}

export function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
}

/**
 * Takes the focus, and closes when you click or Tab outside or press Escape, which gives the focus back.
 * In a menu, the arrow keys move between the items. Returns a function that closes it.
 */
export function popover(anchor: HTMLElement | DOMRect, content: HTMLElement, options: { onClose?: () => void; className?: string; align?: 'below' | 'right'; label?: string } = {}): () => void {
    const menu = content.getAttribute('role') === 'menu';
    const layer = h('div', { class: `popover ${options.className ?? ''}`, role: menu ? undefined : 'dialog', 'aria-label': menu ? undefined : options.label, tabindex: -1 }, content);
    const previous = document.activeElement as HTMLElement | null;
    // Above an open dialog when that's where it was opened from.
    ((anchor instanceof HTMLElement ? anchor.closest('dialog') : null) ?? document.body).append(layer);
    const rect = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : anchor;
    const place = () => {
        const w = layer.offsetWidth;
        const hgt = layer.offsetHeight;
        let left = options.align === 'right' ? rect.right + 8 : rect.left + rect.width / 2 - w / 2;
        let top = options.align === 'right' ? rect.top : rect.bottom + 6;
        left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
        if (top + hgt > window.innerHeight - 8) top = Math.max(8, (options.align === 'right' ? window.innerHeight - hgt - 8 : rect.top - hgt - 6));
        layer.style.left = `${left}px`;
        layer.style.top = `${top}px`;
    };
    place();
    let closed = false;
    const close = () => {
        if (closed) return;
        closed = true;
        const focused = layer.contains(document.activeElement) || document.activeElement === document.body;
        layer.remove();
        if (focused && previous?.isConnected) previous.focus({ preventScroll: true });
        document.removeEventListener('pointerdown', outside, true);
        document.removeEventListener('keydown', key, true);
        window.removeEventListener('resize', close);
        options.onClose?.();
    };
    const outside = (e: Event) => { if (!layer.contains(e.target as Node) && !(anchor instanceof HTMLElement && anchor.contains(e.target as Node))) close(); };
    const key = (e: KeyboardEvent) => {
        // preventDefault keeps the dialog it was opened from open.
        if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(); return; }
        const items = [...content.querySelectorAll<HTMLButtonElement>('.menu-item:not(:disabled), .kind-option')];
        if (!items.length || !layer.contains(document.activeElement)) return;
        const at = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = e.key === 'ArrowDown' ? at + 1 : e.key === 'ArrowUp' ? (at < 0 ? items.length - 1 : at - 1) : e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : undefined;
        if (next === undefined) return;
        e.preventDefault();
        e.stopPropagation();
        items[(next + items.length) % items.length].focus();
    };
    layer.addEventListener('focusout', e => { if (e.relatedTarget && !layer.contains(e.relatedTarget as Node)) close(); });
    // On the first thing in it, unless the caller puts it somewhere better.
    (content.querySelector<HTMLElement>('input:not(:disabled), .menu-item:not(:disabled), button:not(:disabled)') ?? layer).focus({ preventScroll: true });
    setTimeout(() => {
        if (closed) return;
        document.addEventListener('pointerdown', outside, true);
        document.addEventListener('keydown', key, true);
        window.addEventListener('resize', close);
    });
    new ResizeObserver(place).observe(layer);
    return close;
}

export function debounce<T extends unknown[]>(fn: (...args: T) => void, ms: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = (...args: T) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
    run.flush = (...args: T) => { clearTimeout(timer); fn(...args); };
    run.cancel = () => clearTimeout(timer);
    return run;
}

export function plural(n: number, one: string, many = one + 's') {
    return `${n} ${n === 1 ? one : many}`;
}
