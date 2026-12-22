// Icons from Lucide (ISC). A catalog can name one of these, or give any text (an emoji) instead.
import {
    ArrowDown, ArrowLeft, ArrowUp, BellRing, Braces, Check, ChevronDown, ChevronsUpDown, CircleCheck, CirclePause, CircleX, Clipboard, ClipboardCheck, Code, Columns3, Compass, Copy, CopyPlus, CreditCard,
    Ellipsis, Flag, GitFork, Hourglass, Inbox, LifeBuoy, ListChecks, LogOut, Mail, MessageSquare, Newspaper, NotebookPen, OctagonX, Package,
    Pencil, Pin, Play, Plus, Recycle, Redo2, RefreshCw, Repeat, Repeat1, Route, Search, Send, Share2, SkipForward, Sparkles, Split, SunMoon,
    Tag, Timer, Trash, Workflow, Undo2, User, UserCheck, X, Zap, createElement, type IconNode,
} from 'lucide';

const ICONS = {
    'arrow-down': ArrowDown, 'arrow-left': ArrowLeft, 'arrow-up': ArrowUp, 'bell-ring': BellRing, braces: Braces, check: Check, 'chevron-down': ChevronDown, 'chevrons-up-down': ChevronsUpDown, 'circle-check': CircleCheck,
    'circle-pause': CirclePause, 'circle-x': CircleX, clipboard: Clipboard, 'clipboard-check': ClipboardCheck, code: Code, 'columns-3': Columns3, compass: Compass, copy: Copy, 'copy-plus': CopyPlus,
    'credit-card': CreditCard, ellipsis: Ellipsis, flag: Flag, 'git-fork': GitFork, hourglass: Hourglass, inbox: Inbox, 'life-buoy': LifeBuoy,
    'list-checks': ListChecks, 'log-out': LogOut, mail: Mail, 'message-square': MessageSquare, newspaper: Newspaper, 'notebook-pen': NotebookPen,
    'octagon-x': OctagonX, package: Package, pencil: Pencil, pin: Pin, play: Play, plus: Plus, recycle: Recycle, 'redo-2': Redo2, 'refresh-cw': RefreshCw,
    repeat: Repeat, 'repeat-1': Repeat1, route: Route, search: Search, send: Send, 'share-2': Share2, 'skip-forward': SkipForward, sparkles: Sparkles,
    split: Split, 'sun-moon': SunMoon, tag: Tag, timer: Timer, trash: Trash, 'undo-2': Undo2, user: User, 'user-check': UserCheck, workflow: Workflow, x: X, zap: Zap,
} satisfies Record<string, IconNode>;

/** The icons bundled with the designer. */
export type IconName = keyof typeof ICONS;

/** An icon by Lucide name, or the text itself (an emoji) when it isn't one. */
export function icon(name: string, size = 16): Element {
    const node = (ICONS as Record<string, IconNode | undefined>)[name];
    if (!node) {
        const span = document.createElement('span');
        span.className = 'emoji';
        span.textContent = name;
        return span;
    }
    return createElement(node, { width: size, height: size, 'stroke-width': 2, 'aria-hidden': 'true', class: 'icon' });
}
