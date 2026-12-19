// Starting points for the template gallery. Built with the designer's own blocks, so they show off
// what the blocks can do and generate the same code as the playground's hand-written examples.
import { expr, newId, num, ref, text, type Block, type Doc, type Shape } from './model';

export interface Template {
    id: string;
    name: string;
    description: string;
    icon: string;
    doc: () => Doc;
}

const str: Shape = { type: 'string' };
const number: Shape = { type: 'number' };
const boolean: Shape = { type: 'boolean' };
const obj = (fields: Record<string, Shape>): Shape => ({ type: 'object', fields: Object.entries(fields).map(([name, shape]) => ({ name, shape })) });
const id = () => newId();

const call = (fn: string, args: Record<string, ReturnType<typeof text>>, saveAs?: string, note?: string): Block => ({ kind: 'call', id: id(), fn, args, saveAs, note });
const set = (name: string, value: ReturnType<typeof text>, note?: string): Block => ({ kind: 'set', id: id(), name, value, note });
const ret = (value?: ReturnType<typeof text>): Block => ({ kind: 'return', id: id(), value });
const obj$ = (entries: Record<string, ReturnType<typeof text>>) => ({ t: 'object' as const, entries: Object.entries(entries).map(([key, value]) => ({ key, value })) });
const rule = (left: ReturnType<typeof text>, op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'contains' | 'endsWith' | 'truthy' | 'falsy', right?: ReturnType<typeof text>) => ({ t: 'rules' as const, join: 'and' as const, rules: [{ left, op, right }] });

export const workflowTemplates: Template[] = [
    {
        id: 'support-approval', name: 'AI reply with human approval', icon: 'user-check',
        description: 'AI drafts a support reply, a person approves it, then it’s sent. Escalates after 3 days.',
        doc: () => ({
            mode: 'workflow', name: 'AI reply with human approval',
            description: 'An LLM drafts a reply, a person reviews it, and only then is it sent.\nGives up and escalates if nobody reviews it in three days.',
            params: [{ name: 'ticket', shape: obj({ customer: str, message: str }), sample: { customer: 'ada@example.com', message: "Where is my order? It's a week late." } }],
            samples: { review: '{ "approved": true, "note": "" }' },
            body: [
                call('classify', { text: ref('ticket.message'), labels: { t: 'list', items: [text('shipping'), text('billing'), text('technical')] } }, 'category'),
                call('askLLM', { prompt: text('Draft a reply to this ', { expr: 'category' }, ' question: "', { expr: 'ticket.message' }, '"') }, 'draft'),
                call('notifySlack', { channel: text('#support'), text: text('Review the reply to ', { expr: 'ticket.customer' }, ':\n', { expr: 'draft' }) }),
                {
                    kind: 'event', id: id(), event: 'review', saveAs: 'review', timeout: text('3d'), onTimeoutMode: 'branch',
                    payload: { type: 'object', fields: [{ name: 'approved', shape: boolean }, { name: 'note', shape: str, optional: true }, { name: 'edits', shape: str, optional: true }] },
                    note: 'A person approves or rejects the draft.',
                    received: [
                        { kind: 'if', id: id(), condition: rule(ref('review.approved'), 'falsy'), then: [ret(obj$({ status: text('rejected'), note: ref('review.note') }))], else: [] },
                        call('sendEmail', { to: ref('ticket.customer'), subject: text('Re: your question'), body: expr('review.edits ?? draft') }, 'email'),
                        ret(obj$({ status: text('sent'), emailId: ref('email.id') })),
                    ],
                    onTimeout: [
                        call('notifySlack', { channel: text('#support-leads'), text: text('Nobody reviewed the reply to ', { expr: 'ticket.customer' }, ' in 3 days.') }),
                        ret(obj$({ status: text('escalated') })),
                    ],
                },
            ],
        }),
    },
    {
        id: 'drip', name: 'Onboarding drip emails', icon: 'mail',
        description: 'A week of emails with waits in between, and a different email for people who are already active.',
        doc: () => ({
            mode: 'workflow', name: 'Onboarding drip emails',
            description: 'A week-long onboarding sequence. Each wait suspends the run; your host\nstores the state and resumes it when the timer is due.',
            params: [{ name: 'userId', shape: str, sample: 'user_42' }],
            body: [
                call('getUser', { userId: ref('userId') }, 'user'),
                call('sendEmail', { to: ref('user.email'), subject: text('Welcome aboard'), body: text('Hi ', { expr: 'user.name' }, ', here\'s how to get started.') }),
                { kind: 'wait', id: id(), duration: text('3d') },
                call('hasLoggedInSince', { userId: ref('user.id'), isoDate: expr('new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString()') }, 'active', 'Date.now() is workflow time, so replays see the same value.'),
                {
                    kind: 'if', id: id(), condition: rule(ref('active'), 'truthy'),
                    then: [call('sendEmail', { to: ref('user.email'), subject: text('Three tips for power users'), body: text('Keyboard shortcuts, saved views and the API.') })],
                    else: [call('sendEmail', { to: ref('user.email'), subject: text('Need a hand?'), body: text('Reply to this email and a person will help you get set up.') })],
                },
                { kind: 'wait', id: id(), duration: text('4d') },
                call('sendEmail', { to: ref('user.email'), subject: text('Your trial ends tomorrow'), body: text('Pick a plan to keep your data.') }),
                ret(text('drip complete')),
            ],
        }),
    },
    {
        id: 'agent', name: 'AI agent: refund request', icon: 'sparkles',
        description: 'Routing, parallel steps, an evaluate-and-revise loop and a person approving the refund.',
        doc: () => ({
            mode: 'workflow', name: 'AI agent: refund request',
            description: 'The common agent patterns as plain async code: routing, parallel steps,\nan evaluate-and-revise loop, and a person approving anything that costs money.',
            params: [{ name: 'request', shape: obj({ orderId: str, customer: str, message: str }), sample: { orderId: 'ORD-1001', customer: 'ada@example.com', message: 'My order is late. Can I get a refund?' } }],
            samples: { 'approve-refund': 'true' },
            body: [
                call('classify', { text: ref('request.message'), labels: { t: 'list', items: [text('shipping'), text('billing')] } }, 'kind', 'Routing: decide what kind of request this is.'),
                {
                    kind: 'parallel', id: id(), note: 'Independent work runs at the same time.',
                    branches: [
                        { id: newId('p'), body: [call('lookupOrder', { orderId: ref('request.orderId') }, 'order')] },
                        { id: newId('p'), body: [call('askLLM', { prompt: text('Make a plan for this ', { expr: 'kind' }, ' request: ', { expr: 'request.message' }) }, 'plan')] },
                    ],
                },
                { kind: 'log', id: id(), level: 'log', message: text('Plan: ', { expr: 'plan' }) },
                call('askLLM', { prompt: text('Draft a reply. The order is ', { expr: 'order.status' }, ', arriving in ', { expr: 'order.etaDays' }, ' days.') }, 'draft'),
                {
                    kind: 'repeat', id: id(), counter: 'round', times: num(3), note: 'Evaluate and revise until the draft is good enough.',
                    body: [
                        call('scoreDraft', { draft: ref('draft') }, 'review'),
                        { kind: 'log', id: id(), level: 'log', message: text('Round ', { expr: 'round' }, ': ', { expr: 'review.score' }, '/10, ', { expr: 'review.feedback' }) },
                        { kind: 'if', id: id(), condition: rule(ref('review.score'), 'gte', num(8)), then: [{ kind: 'break', id: id() }], else: [] },
                        call('askLLM', { prompt: text('Revise this draft: "', { expr: 'draft' }, '" Feedback: ', { expr: 'review.feedback' }) }, 'draft'),
                    ],
                },
                {
                    kind: 'if', id: id(), condition: rule(ref('order.status'), 'eq', text('delayed')), note: 'A person approves the refund. No answer in a day means no refund.',
                    then: [
                        { kind: 'event', id: id(), event: 'approve-refund', saveAs: 'approved', payload: boolean, timeout: text('1d'), onTimeoutMode: 'value', timeoutValue: { t: 'bool', v: false } },
                        {
                            kind: 'if', id: id(), condition: rule(ref('approved'), 'truthy'),
                            then: [call('refundOrder', { orderId: ref('order.id'), amountCents: num(500) }), set('draft', expr("draft + ' We have refunded your shipping.'"))],
                            else: [],
                        },
                    ],
                    else: [],
                },
                call('sendEmail', { to: ref('request.customer'), subject: text('About your order'), body: ref('draft') }),
                ret(obj$({ kind: ref('kind'), draft: ref('draft') })),
            ],
        }),
    },
    {
        id: 'triage', name: 'Route a ticket', icon: 'route',
        description: 'AI picks a category, then each kind of ticket goes down its own path.',
        doc: () => ({
            mode: 'workflow', name: 'Route a ticket',
            description: 'Classify a ticket, then handle each category its own way.',
            params: [{ name: 'ticket', shape: obj({ customer: str, message: str, orderId: str }), sample: { customer: 'ada@example.com', message: 'I was charged twice for my order', orderId: 'ORD-1001' } }],
            samples: { 'refund-approved': '{ "approved": true }' },
            body: [
                call('classify', { text: ref('ticket.message'), labels: { t: 'list', items: [text('billing'), text('shipping'), text('technical')] } }, 'category'),
                {
                    kind: 'switch', id: id(), subject: ref('category'),
                    cases: [
                        {
                            id: newId('c'), values: [text('billing')], body: [
                                call('notifySlack', { channel: text('#billing'), text: text('Billing question from ', { expr: 'ticket.customer' }, ': ', { expr: 'ticket.message' }) }),
                                { kind: 'event', id: id(), event: 'refund-approved', saveAs: 'decision', payload: obj({ approved: boolean }), timeout: text('2d'), onTimeoutMode: 'value', timeoutValue: obj$({ approved: { t: 'bool', v: false } }) },
                                { kind: 'if', id: id(), condition: rule(ref('decision.approved'), 'truthy'), then: [call('refundOrder', { orderId: ref('ticket.orderId'), amountCents: num(1500) })], else: [] },
                            ],
                        },
                        {
                            id: newId('c'), values: [text('shipping')], body: [
                                call('lookupOrder', { orderId: ref('ticket.orderId') }, 'order'),
                                call('sendEmail', { to: ref('ticket.customer'), subject: text('Your order'), body: text('It\'s with ', { expr: 'order.carrier' }, ' and arrives in ', { expr: 'order.etaDays' }, ' days.') }),
                            ],
                        },
                    ],
                    otherwise: [call('notifySlack', { channel: text('#engineering'), text: text('Technical issue: ', { expr: 'ticket.message' }) })],
                },
                ret(ref('category')),
            ],
        }),
    },
    {
        id: 'retries', name: 'Payment with retries', icon: 'credit-card',
        description: 'The card charge fails twice and is retried minutes later. The receipt is sent once.',
        doc: () => ({
            mode: 'workflow', name: 'Payment with retries',
            description: 'The payment gateway is down for maintenance. chargeCard throws a\nRetryableStepException, so the run suspends and retries the step later.',
            params: [{ name: 'order', shape: obj({ customerId: str, email: str, amountCents: number }), sample: { customerId: 'cus_123', email: 'ada@example.com', amountCents: 4900 } }],
            body: [
                call('chargeCard', { customerId: ref('order.customerId'), amountCents: ref('order.amountCents') }, 'charge'),
                { kind: 'log', id: id(), level: 'log', message: text('Charged on attempt ', { expr: 'charge.attempt' }) },
                call('sendEmail', { to: ref('order.email'), subject: text('Your receipt'), body: text('We charged $', { expr: '(order.amountCents / 100).toFixed(2)' }, '.') }),
                ret(ref('charge')),
            ],
        }),
    },
    {
        id: 'newsletter', name: 'Email a list of people', icon: 'send',
        description: 'Goes through a list and emails everyone, with a short pause between each one.',
        doc: () => ({
            mode: 'workflow', name: 'Email a list of people',
            params: [{ name: 'campaign', shape: obj({ subject: str, people: { type: 'array', of: obj({ name: str, email: str }) } }), sample: { subject: 'Big news', people: [{ name: 'Ada', email: 'ada@example.com' }, { name: 'Grace', email: 'grace@example.com' }, { name: 'Linus', email: 'linus@example.com' }] } }],
            body: [
                set('sent', num(0)),
                {
                    kind: 'forEach', id: id(), item: 'person', list: ref('campaign.people'),
                    body: [
                        call('askLLM', { prompt: text('Write a one-line greeting for ', { expr: 'person.name' }) }, 'greeting'),
                        call('sendEmail', { to: ref('person.email'), subject: ref('campaign.subject'), body: ref('greeting') }),
                        set('sent', expr('sent + 1')),
                        { kind: 'wait', id: id(), duration: text('10m') },
                    ],
                },
                ret(obj$({ sent: ref('sent') })),
            ],
        }),
    },
    {
        id: 'digest', name: 'Daily digest', icon: 'newspaper',
        description: 'Runs every day, forever, starting a fresh run each day so the history stays small.',
        doc: () => ({
            mode: 'workflow', name: 'Daily digest',
            description: 'A job that runs every day, forever. Each day ends with continueAsNew,\nwhich starts a fresh run with an empty journal.',
            params: [{ name: 'topic', shape: str, sample: 'dotnet' }, { name: 'day', shape: number, defaultCode: '1', sample: 1 }],
            body: [
                call('fetchHeadlines', { topic: ref('topic') }, 'headlines'),
                call('askLLM', { prompt: text('Summarize these headlines: ', { expr: "headlines.map(h => h.title).join('; ')" }) }, 'summary'),
                call('sendEmail', { to: text('team@example.com'), subject: text({ expr: 'topic' }, ' digest, day ', { expr: 'day' }), body: ref('summary') }),
                { kind: 'wait', id: id(), duration: text('1d') },
                { kind: 'continueAsNew', id: id(), args: [ref('topic'), expr('day + 1')] },
            ],
        }),
    },
];

export const scriptTemplates: Template[] = [
    {
        id: 'shipping-quote', name: 'Shipping quote', icon: 'package',
        description: 'Adds up an order, applies free shipping and a coupon, and returns the total.',
        doc: () => ({
            mode: 'script', name: 'Shipping quote',
            description: 'Prices an order: subtotal, shipping by country, and an optional coupon.',
            params: [{
                name: 'order',
                shape: obj({ items: { type: 'array', of: obj({ name: str, price: number, quantity: number }) }, country: str, coupon: str }),
                sample: { items: [{ name: 'Mug', price: 12.5, quantity: 2 }, { name: 'Poster', price: 30, quantity: 1 }], country: 'CA', coupon: 'SAVE10' },
            }],
            body: [
                set('subtotal', num(0)),
                { kind: 'forEach', id: id(), item: 'item', list: ref('order.items'), body: [set('subtotal', expr('subtotal + item.price * item.quantity'))] },
                set('shipping', num(5.99)),
                { kind: 'if', id: id(), condition: rule(ref('subtotal'), 'gte', num(50)), then: [set('shipping', num(0), 'Free shipping on orders of $50 or more.')], else: [] },
                {
                    kind: 'switch', id: id(), subject: ref('order.country'),
                    cases: [
                        { id: newId('c'), values: [text('US')], body: [] },
                        { id: newId('c'), values: [text('CA'), text('MX')], body: [set('shipping', expr('shipping + 4'))] },
                    ],
                    otherwise: [set('shipping', expr('shipping + 12'))],
                },
                set('discount', num(0)),
                { kind: 'if', id: id(), condition: rule(ref('order.coupon'), 'eq', text('SAVE10')), then: [set('discount', expr('subtotal * 0.1'))], else: [] },
                ret(obj$({ subtotal: ref('subtotal'), shipping: ref('shipping'), discount: ref('discount'), total: expr('Math.round((subtotal + shipping - discount) * 100) / 100') })),
            ],
        }),
    },
    {
        id: 'lead-score', name: 'Score a sales lead', icon: 'list-checks',
        description: 'Adds points for signals that a lead is a good fit, then sorts it into hot, warm or cold.',
        doc: () => ({
            mode: 'script', name: 'Score a sales lead',
            params: [{ name: 'lead', shape: obj({ email: str, companySize: number, visitedPricing: boolean, country: str }), sample: { email: 'cto@bigco.com', companySize: 250, visitedPricing: true, country: 'US' } }],
            body: [
                set('score', num(0)),
                { kind: 'if', id: id(), condition: rule(ref('lead.companySize'), 'gt', num(100)), then: [set('score', expr('score + 30'))], else: [] },
                { kind: 'if', id: id(), condition: rule(ref('lead.visitedPricing'), 'truthy'), then: [set('score', expr('score + 25'))], else: [] },
                { kind: 'if', id: id(), condition: rule(ref('lead.email'), 'endsWith', text('@gmail.com')), then: [set('score', expr('score - 10'), 'Personal addresses are less likely to buy.')], else: [] },
                set('tier', text('cold')),
                {
                    kind: 'if', id: id(), condition: rule(ref('score'), 'gte', num(50)), then: [set('tier', text('hot'))],
                    else: [{ kind: 'if', id: id(), condition: rule(ref('score'), 'gte', num(20)), then: [set('tier', text('warm'))], else: [] }],
                },
                ret(obj$({ score: ref('score'), tier: ref('tier') })),
            ],
        }),
    },
    {
        id: 'ai-triage-script', name: 'Summarize a ticket with AI', icon: 'tag',
        description: 'Classifies and summarizes a support ticket in one go, and flags urgent ones.',
        doc: () => ({
            mode: 'script', name: 'Summarize a ticket with AI',
            params: [{ name: 'ticket', shape: obj({ subject: str, message: str }), sample: { subject: 'Site is down', message: 'We get an error when we log in. This is urgent, the whole team is blocked.' } }],
            body: [
                call('classify', { text: ref('ticket.message'), labels: { t: 'list', items: [text('billing'), text('shipping'), text('technical')] } }, 'category'),
                call('askLLM', { prompt: text('Summarize in one sentence: ', { expr: 'ticket.message' }) }, 'summary'),
                set('urgent', expr("ticket.message.toLowerCase().includes('urgent')")),
                ret(obj$({ category: ref('category'), summary: ref('summary'), urgent: ref('urgent') })),
            ],
        }),
    },
];

export const allTemplates = [...workflowTemplates, ...scriptTemplates];
