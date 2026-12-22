// What a script can call, described for people. The designer builds its toolbox, forms and
// data picker from a catalog, so a host brings its own: Link's would list context.createActivity,
// context.updateObligation and so on. Each function maps to one call in the generated code.
import type { Mode, Shape } from './model';

export type ParamKind = 'text' | 'longText' | 'number' | 'boolean' | 'list' | 'choice' | 'any';

export interface CatalogParam {
    name: string;
    label: string;
    kind: ParamKind;
    /** For `choice`. */
    options?: string[];
    required?: boolean;
    placeholder?: string;
    help?: string;
}

export interface CatalogFunction {
    /** The function the code calls, e.g. `sendEmail` or `context.createActivity`. */
    name: string;
    label: string;
    /** A verb phrase for the card, with `{param}` placeholders: "Email {to}". */
    summary?: string;
    category: string;
    /** A Lucide icon name (see ui/icons.ts) or an emoji. */
    icon: string;
    description: string;
    params: CatalogParam[];
    /** `positional`: f(a, b). `object`: f({ a, b }). */
    argStyle?: 'positional' | 'object';
    returns?: Shape;
    /** The default name for the saved result. */
    resultName?: string;
    /** Returns a promise. Almost every host step does. */
    async?: boolean;
    /** Only offered in these modes. */
    modes?: Mode[];
}

export interface Catalog {
    functions: CatalogFunction[];
    /** Category order and colors in the toolbox. */
    categories: { name: string; color: string }[];
}

const s = (type: 'string' | 'number' | 'boolean' | 'any'): Shape => ({ type });
const obj = (fields: Record<string, Shape>): Shape => ({ type: 'object', fields: Object.entries(fields).map(([name, shape]) => ({ name, shape })) });

/** The playground's simulated host steps (playground/Jint.Workflows.Playground/SimulatedSteps.cs). */
export const playgroundCatalog: Catalog = {
    categories: [
        { name: 'AI', color: '#8b5cf6' },
        { name: 'Messages', color: '#0ea5e9' },
        { name: 'People & orders', color: '#f59e0b' },
        { name: 'Payments', color: '#10b981' },
    ],
    functions: [
        {
            name: 'askLLM', label: 'Ask AI', summary: 'Ask AI: {prompt}', category: 'AI', icon: 'sparkles',
            description: 'Send a prompt to a language model and get its answer back as text.',
            params: [
                { name: 'prompt', label: 'Prompt', kind: 'longText', required: true, placeholder: 'Draft a friendly reply to…' },
                { name: 'system', label: 'Act as', kind: 'text', placeholder: 'a helpful support agent', help: 'Optional. Who the AI should be.' },
            ],
            returns: s('string'), resultName: 'answer', async: true,
        },
        {
            name: 'classify', label: 'Classify text', summary: 'Classify {text}', category: 'AI', icon: 'tag',
            description: 'Have AI pick the label that fits the text best, e.g. shipping, billing or technical.',
            params: [
                { name: 'text', label: 'Text', kind: 'longText', required: true },
                { name: 'labels', label: 'Labels', kind: 'list', required: true, help: 'The choices the AI picks from.' },
            ],
            returns: s('string'), resultName: 'category', async: true,
        },
        {
            name: 'scoreDraft', label: 'Score a draft', summary: 'Score {draft}', category: 'AI', icon: 'clipboard-check',
            description: 'Have AI grade a draft out of 10, with feedback on how to improve it.',
            params: [{ name: 'draft', label: 'Draft', kind: 'longText', required: true }],
            returns: obj({ score: s('number'), feedback: s('string') }), resultName: 'review', async: true,
        },
        {
            name: 'sendEmail', label: 'Send an email', summary: 'Email {to}', category: 'Messages', icon: 'mail',
            description: 'Send an email to someone.',
            params: [
                { name: 'to', label: 'To', kind: 'text', required: true, placeholder: 'name@example.com' },
                { name: 'subject', label: 'Subject', kind: 'text', required: true },
                { name: 'body', label: 'Message', kind: 'longText', required: true },
            ],
            returns: obj({ id: s('string'), to: s('string') }), resultName: 'email', async: true,
        },
        {
            name: 'notifySlack', label: 'Post to Slack', summary: 'Post to {channel}', category: 'Messages', icon: 'message-square',
            description: 'Post a message to a Slack channel.',
            params: [
                { name: 'channel', label: 'Channel', kind: 'text', required: true, placeholder: '#support' },
                { name: 'text', label: 'Message', kind: 'longText', required: true },
            ],
            returns: obj({ ok: s('boolean'), channel: s('string') }), resultName: 'post', async: true,
        },
        {
            name: 'getUser', label: 'Look up a user', summary: 'Look up user {userId}', category: 'People & orders', icon: 'user',
            description: 'Find a user by id: their name, email and plan.',
            params: [{ name: 'userId', label: 'User id', kind: 'text', required: true }],
            returns: obj({ id: s('string'), name: s('string'), email: s('string'), plan: s('string') }), resultName: 'user', async: true,
        },
        {
            name: 'hasLoggedInSince', label: 'Check recent activity', summary: 'Has {userId} logged in since {isoDate}?', category: 'People & orders', icon: 'user-check',
            description: 'Yes if the user has logged in since a date. In the playground, ids containing "active" have.',
            params: [
                { name: 'userId', label: 'User id', kind: 'text', required: true },
                { name: 'isoDate', label: 'Since', kind: 'text', required: true, placeholder: '2026-01-01' },
            ],
            returns: s('boolean'), resultName: 'active', async: true,
        },
        {
            name: 'lookupOrder', label: 'Look up an order', summary: 'Look up order {orderId}', category: 'People & orders', icon: 'package',
            description: 'Find an order: its status, carrier and delivery estimate.',
            params: [{ name: 'orderId', label: 'Order id', kind: 'text', required: true }],
            returns: obj({ id: s('string'), status: s('string'), carrier: s('string'), etaDays: s('number') }), resultName: 'order', async: true,
        },
        {
            name: 'fetchHeadlines', label: 'Get headlines', summary: 'Get {topic} headlines', category: 'People & orders', icon: 'newspaper',
            description: 'Today\'s top headlines about a topic.',
            params: [{ name: 'topic', label: 'Topic', kind: 'text', required: true }],
            returns: { type: 'array', of: obj({ title: s('string'), url: s('string') }) }, resultName: 'headlines', async: true,
        },
        {
            name: 'refundOrder', label: 'Refund an order', summary: 'Refund {amountCents}¢ on {orderId}', category: 'Payments', icon: 'undo-2',
            description: 'Refund part or all of an order.',
            params: [
                { name: 'orderId', label: 'Order id', kind: 'text', required: true },
                { name: 'amountCents', label: 'Amount (cents)', kind: 'number', required: true },
            ],
            returns: obj({ refundId: s('string'), amountCents: s('number') }), resultName: 'refund', async: true,
        },
        {
            name: 'chargeCard', label: 'Charge a card', summary: 'Charge {amountCents}¢ to {customerId}', category: 'Payments', icon: 'credit-card',
            description: 'Charge a customer\'s card. In the playground it fails twice and is retried minutes later.',
            params: [
                { name: 'customerId', label: 'Customer id', kind: 'text', required: true },
                { name: 'amountCents', label: 'Amount (cents)', kind: 'number', required: true },
            ],
            returns: obj({ chargeId: s('string'), attempt: s('number') }), resultName: 'charge', async: true,
        },
    ],
};

/** Words that can't be a saved value's name. */
export const RESERVED = new Set(('break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package private protected public await async of undefined NaN Infinity arguments eval ' +
    'main sleep waitForEvent continueAsNew console Promise Date Math JSON Object Array String Number Boolean Error').split(' '));

export const isIdentifier = (name: string) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
