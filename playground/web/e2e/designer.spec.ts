import { expect, test, type Page } from '@playwright/test';

const url = '/playground/designer/';

async function open(page: Page, template = 'support-approval', lang?: 'javascript' | 'typescript') {
    await page.goto(`${url}#template=${template}${lang ? `&lang=${lang}` : ''}`);
    await expect(page.locator('.card').first()).toBeVisible();
}

/** Pairs of cards drawn on top of each other. */
const overlaps = (page: Page) => page.evaluate(() => {
    const cards = [...document.querySelectorAll('.card')].map(c => ({ title: c.querySelector('.card-title')!.textContent, r: c.getBoundingClientRect() }));
    return cards.flatMap((a, i) => cards.slice(i + 1).filter(b => a.r.left < b.r.right && b.r.left < a.r.right && a.r.top < b.r.bottom - 1 && b.r.top < a.r.bottom - 1).map(b => `${a.title} / ${b.title}`));
});

const card = (page: Page, title: string) => page.locator('.card', { has: page.locator('.card-title', { hasText: title }) });

async function startRun(page: Page, options: { auto?: boolean; speed?: string } = {}) {
    await expect(page.locator('.run-button')).toBeEnabled({ timeout: 30_000 });
    await page.locator('.run-button').click();
    const dialog = page.locator('.run-dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Speed').selectOption(options.speed ?? '0.5');
    const auto = dialog.getByLabel('Skip waits automatically');
    if (await auto.count()) await auto.setChecked(options.auto ?? false);
    await dialog.getByRole('button', { name: 'Start the run' }).click();
}

test('a first visit offers templates, and picking one draws it', async ({ page }) => {
    await page.goto(url);
    const gallery = page.locator('.gallery');
    await expect(gallery).toBeVisible();
    // The design behind the gallery is laid out too.
    expect(await overlaps(page)).toEqual([]);
    await gallery.getByRole('button', { name: /Score a sales lead/ }).click();
    await expect(gallery).toBeHidden();
    await expect(page.locator('.mode-badge')).toHaveText('Script · JavaScript');
    await expect(card(page, 'Set score').first()).toBeVisible();
    await expect(page.locator('.doc-title')).toHaveValue('Score a sales lead');
});

test('adds a step with the + menu and fills it in with data from earlier steps', async ({ page }) => {
    await open(page);
    await page.locator('.slot').nth(1).click();
    const menu = page.locator('.add-menu');
    await menu.getByPlaceholder('Search steps…').fill('email');
    await menu.getByPlaceholder('Search steps…').press('Enter');
    const inspector = page.locator('.side .inspector');
    await expect(inspector.locator('h2')).toHaveText('Send an email');
    // New steps flag what they still need.
    await expect(page.locator('.problems-pill')).toContainText('to fix');
    await expect(card(page, 'Send an email').first()).toHaveClass(/has-error/);

    await inspector.getByLabel('Insert data into To').click();
    const picker = page.locator('.picker');
    await expect(picker).toBeVisible();
    await picker.getByPlaceholder('Search data…').fill('customer');
    await picker.getByPlaceholder('Search data…').press('Enter');
    await inspector.getByRole('textbox', { name: 'Subject' }).fill('Thanks!');
    await inspector.getByRole('textbox', { name: 'Message' }).fill('We got your message.');
    const added = card(page, 'Send an email').first();
    await expect(added.locator('.card-summary')).toContainText('ticket.customer');
    await expect(added).not.toHaveClass(/has-error/);
    await expect(page.locator('.problems-pill')).toBeHidden();
});

test('every action in the step menu has an icon', async ({ page }) => {
    await open(page);
    // A step that contains others, so the menu also offers to hide them.
    await page.locator('.card', { has: page.locator('.card-more') }).filter({ hasText: 'If' }).first().getByLabel('More actions').click();
    const items = page.locator('.menu .menu-item');
    await expect(items.filter({ hasText: 'Move up' })).toBeVisible();
    // An unknown icon name is drawn as text instead of an svg.
    await expect(items.locator('svg.icon')).toHaveCount(await items.count());
    await expect(items.locator('.emoji')).toHaveCount(0);
});

test('deletes, undoes and redoes from the keyboard', async ({ page }) => {
    await open(page);
    const slack = card(page, 'Post to Slack').first();
    await slack.click();
    await page.keyboard.press('Delete');
    await expect(card(page, 'Post to Slack')).toHaveCount(1);
    await page.keyboard.press('Control+z');
    await expect(card(page, 'Post to Slack')).toHaveCount(2);
    await page.keyboard.press('Control+Shift+z');
    await expect(card(page, 'Post to Slack')).toHaveCount(1);
    // Arrow keys walk the steps.
    await card(page, 'Classify text').click();
    await page.keyboard.press('ArrowDown');
    await expect(card(page, 'Ask AI')).toHaveClass(/selected/);
});

test('drags a step from the toolbox onto the flow', async ({ page }) => {
    await open(page);
    const before = await page.locator('.card').count();
    await page.locator('.toolbox .step-item', { has: page.locator('.step-label', { hasText: /^Wait$/ }) }).dragTo(page.locator('.slot').nth(2));
    await expect(page.locator('.card')).toHaveCount(before + 1);
    await expect(page.locator('.card.kind-wait')).toBeVisible();
});

test('the code view follows the diagram, and the diagram follows the code', async ({ page }) => {
    await open(page);
    await page.getByRole('button', { name: 'Code' }).click();
    const editor = page.locator('.code-editor .monaco-editor');
    await expect(editor).toBeVisible();
    await expect(page.locator('.code-editor .view-lines')).toContainText('await classify(ticket.message');

    // Edit the code: add a log line at the top of main.
    await page.locator('.code-editor .view-line', { hasText: 'async function main(ticket) {' }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type("console.log('hello from the code');");
    await expect(page.locator('.code-note')).toHaveText(/Diagram updated/);
    await expect(card(page, 'Write to the log')).toBeVisible();

    // A mistake keeps the diagram and says why.
    await page.keyboard.type(' ===');
    await expect(page.locator('.code-note')).toHaveText(/updates when the code is valid/);
    await expect(card(page, 'Write to the log')).toBeVisible();
});

test('runs the approval workflow, waits for the event, and shows the path it took', async ({ page }) => {
    await open(page);
    await startRun(page);
    const waiting = card(page, 'Wait for “review”');
    await expect(waiting).toHaveClass(/status-waiting/);
    await expect(page.locator('.status-pill')).toHaveText(/Waiting for “review”/);
    await expect(card(page, 'Classify text')).toHaveClass(/visited/);
    expect(await page.locator('.edge.taken').count()).toBeGreaterThan(3);

    const bubble = page.locator('.bubble.waiting');
    await expect(bubble).toContainText('Waiting for “review”');
    await bubble.getByRole('button', { name: 'Send it' }).click();
    await expect(page.locator('.status-pill')).toHaveText(/Finished/);
    await expect(card(page, 'Send an email')).toHaveClass(/visited/);
    await expect(page.locator('.io.result')).toContainText('"sent"');
    // The timeout branch didn't run.
    await expect(page.locator('.card', { hasText: '#support-leads' })).toHaveClass(/unvisited/);

    // A step's inputs and outputs, from the activity list (which also brings the card into view).
    await page.locator('.activity .event .link', { hasText: 'Ask AI' }).first().click();
    await expect(card(page, 'Ask AI')).toBeInViewport();
    await expect(page.locator('.run-body')).toContainText('It was given');
    await expect(page.locator('.run-body')).toContainText('Draft a reply to this shipping question');
    await expect(page.locator('.run-body')).toContainText('From the journal');

    await page.getByRole('button', { name: 'Back to editing' }).click();
    await expect(page.locator('.card.visited')).toHaveCount(0);
    await expect(page.locator('.toolbox')).toBeVisible();
});

test('lets the event time out and takes the other path', async ({ page }) => {
    await open(page);
    await startRun(page);
    await page.locator('.bubble.waiting').getByRole('button', { name: 'Let it time out' }).click();
    await expect(page.locator('.status-pill')).toHaveText(/Finished/);
    await expect(page.locator('.card', { hasText: '#support-leads' })).toHaveClass(/visited/);
    await expect(page.locator('.io.result')).toContainText('escalated');
});

test('plays a week of waits through on its own', async ({ page }) => {
    await open(page, 'drip');
    await startRun(page, { auto: true });
    await expect(page.locator('.countdown')).toBeVisible();
    await expect(page.locator('.status-pill')).toHaveText(/Finished/, { timeout: 30_000 });
    await expect(page.locator('.activation')).toHaveCount(3);
    await expect(page.locator('.io.result')).toContainText('drip complete');
});

test('retries a failing step until it works', async ({ page }) => {
    await open(page, 'retries');
    await startRun(page);
    const charge = card(page, 'Charge a card');
    await expect(charge).toHaveClass(/status-waiting/);
    await page.locator('.bubble.waiting').getByRole('button', { name: /Retry now/ }).click();
    await expect(charge).toHaveClass(/status-waiting/);
    await page.locator('.bubble.waiting').getByRole('button', { name: /Retry now/ }).click();
    await expect(page.locator('.status-pill')).toHaveText(/Finished/);
});

test('runs a TypeScript script and shows its result', async ({ page }) => {
    await open(page, 'shipping-quote');
    await startRun(page);
    await expect(page.locator('.status-pill')).toHaveText(/Finished/);
    await expect(page.locator('.io.result')).toContainText('"total": 53.5');
    // Loops show how many times they ran.
    await expect(card(page, 'Set subtotal').nth(1).locator('.card-status')).toContainText('×2');
});

test('shows where a script failed', async ({ page }) => {
    await open(page, 'lead-score');
    await card(page, 'Set score').first().click();
    await page.locator('.slot').nth(2).click();
    await page.locator('.add-menu').getByPlaceholder('Search steps…').fill('fail');
    await page.locator('.add-menu').getByPlaceholder('Search steps…').press('Enter');
    await startRun(page);
    await expect(page.locator('.status-pill')).toHaveText(/Failed/);
    await expect(page.locator('.card.kind-fail')).toHaveClass(/status-failed/);
    await expect(page.locator('.bubble.failed')).toContainText('Something went wrong');
});

test('opens the playground examples from their code', async ({ page }) => {
    await page.goto(url);
    await page.locator('.gallery summary').click();
    await page.locator('.example-row', { hasText: 'AI agent patterns' }).click();
    await expect(page.locator('.card.kind-parallel')).toBeVisible();
    await expect(page.locator('.card.kind-repeat')).toBeVisible();
    await expect(page.locator('.card.kind-code')).toHaveCount(0);
});

test('a share link opens the same design', async ({ page, context, browser }) => {
    await open(page, 'triage', 'typescript');
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.locator('.doc-title').fill('My triage');
    await page.getByRole('button', { name: 'Share' }).click();
    await expect(page.locator('.toast')).toContainText('Link copied');
    const link = await page.evaluate(() => navigator.clipboard.readText());
    expect(link).toMatch(/#d=/);
    // Someone else's browser: nothing saved there.
    const elsewhere = await browser.newContext();
    const other = await elsewhere.newPage();
    await other.goto(link);
    await expect(other.locator('.doc-title')).toHaveValue('My triage');
    await expect(other.locator('.card.kind-switch')).toBeVisible();
    await expect(other.locator('.mode-badge')).toHaveText('Workflow · TypeScript');
    await elsewhere.close();
});

test('remembers the design in this browser', async ({ page }) => {
    await open(page, 'newsletter');
    await page.locator('.doc-title').fill('Kept');
    await page.waitForTimeout(600);
    await page.goto(url);
    await expect(page.locator('.doc-title')).toHaveValue('Kept');
    await expect(page.locator('.gallery')).toBeHidden();
    expect(await overlaps(page)).toEqual([]);
});

test('picks a saved run back up from its state, and spots a design that no longer fits it', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await open(page);
    await startRun(page);
    await expect(page.locator('.status-pill')).toHaveText(/Waiting for “review”/);
    await page.getByRole('button', { name: 'Copy saved state' }).click();
    const state = await page.evaluate(() => navigator.clipboard.readText());
    expect(JSON.parse(state).journal.length).toBeGreaterThan(2);
    await page.getByRole('button', { name: 'Back to editing' }).click();

    // A fresh look at the saved run: replayed, nothing runs again, and it's waiting where it was.
    await page.locator('.run-button').click();
    await page.locator('.saved-run summary').click();
    await page.getByLabel('Saved state').fill(state);
    await page.getByRole('button', { name: 'Open the saved run' }).click();
    await expect(page.locator('.status-pill')).toHaveText(/Waiting for “review”/);
    await expect(card(page, 'Classify text')).toHaveClass(/replayed/);
    await expect(card(page, 'Wait for “review”')).toHaveClass(/status-waiting/);
    await page.locator('.bubble.waiting').getByRole('button', { name: 'Send it' }).click();
    await expect(page.locator('.status-pill')).toHaveText(/Finished/);
    await page.getByRole('button', { name: 'Back to editing' }).click();

    // Change the design so it no longer matches the saved run.
    await page.locator('.zoom-controls').getByRole('button', { name: 'Fit' }).click();
    await page.locator('.card', { hasText: '“#support”' }).click();
    await page.keyboard.press('Delete');
    await page.locator('.run-button').click();
    await page.locator('.saved-run summary').click();
    await page.getByLabel('Saved state').fill(state);
    await page.getByRole('button', { name: 'Open the saved run' }).click();
    await expect(page.locator('.status-pill')).toHaveText(/Failed/);
    await expect(page.locator('.io.error')).toContainText(/journal|expected/i);
});

test('the playground opens its script in the designer', async ({ page }) => {
    await page.goto('/playground/#example=agent');
    await expect(page.locator('#open-designer')).toBeVisible();
    await page.locator('#open-designer').click();
    await expect(page).toHaveURL(/\/designer\//);
    await expect(page.locator('.doc-title')).toHaveValue('AI agent patterns');
    await expect(page.locator('.card.kind-parallel')).toBeVisible();
    await expect(page.locator('.card.kind-code')).toHaveCount(0);
});

test('a workflow opens in the playground as code', async ({ page }) => {
    await open(page, 'drip');
    await page.getByRole('link', { name: 'Playground' }).click();
    await expect(page).toHaveURL(/\/playground\/#example=/);
    await expect(page.locator('.view-lines')).toContainText("await sendEmail(user.email, 'Welcome aboard'");
    await expect(page.locator('#input')).toHaveValue(/user_42/);
});

for (const template of ['shipping-quote', 'lead-score', 'ai-triage-script', 'support-approval', 'agent', 'triage', 'digest']) for (const lang of ['javascript', 'typescript'] as const) {
    test(`the code for ${template} in ${lang} has no type errors`, async ({ page }) => {
        await open(page, template, lang);
        await page.getByRole('button', { name: 'Code', exact: true }).click();
        await expect(page.locator('.code-editor .view-lines')).toContainText('async function main');
        const markers = () => page.evaluate(() => (window as unknown as { designerDebug: { markers(): string[] } }).designerDebug.markers());
        // The TypeScript service checks in a worker. Make sure it's looking: a deliberate mistake shows up...
        await page.locator('.code-editor .view-line', { hasText: 'async function main' }).click();
        await page.keyboard.press('End');
        await page.keyboard.press('Enter');
        await page.keyboard.insertText(lang === 'typescript' ? 'const check: number = missingName;' : 'const check = missingName;');
        await expect.poll(markers, { timeout: 30_000 }).toContainEqual(expect.stringContaining('missingName'));
        // ...and once it's gone (Monaco undoes a word at a time), nothing else is left.
        for (let i = 0; i < 10; i++) await page.keyboard.press('Control+z');
        await expect.poll(markers, { timeout: 30_000 }).toEqual([]);
    });
}

test('switches a workflow to TypeScript and back, and it still runs', async ({ page }) => {
    await open(page);
    const badge = page.locator('.mode-badge');
    await expect(badge).toHaveText('Workflow · JavaScript');
    await page.getByRole('button', { name: 'Code', exact: true }).click();
    const code = page.locator('.code-editor .view-lines');
    await expect(code).toContainText('@param');
    await badge.click();
    await page.locator('.kind-popover').getByRole('button', { name: /TypeScript/ }).click();
    await expect(badge).toHaveText('Workflow · TypeScript');
    await expect(code).toContainText('interface Ticket {');
    const source = () => page.evaluate(() => (window as unknown as { designerDebug: { code(): string } }).designerDebug.code());
    expect(await source()).toContain("await waitForEvent<{ approved: boolean; note?: string; edits?: string }>('review'");
    // Same diagram, and it runs as TypeScript.
    await expect(card(page, 'Wait for “review”')).toBeVisible();
    await startRun(page);
    await page.locator('.bubble.waiting').getByRole('button', { name: 'Send it' }).click();
    await expect(page.locator('.status-pill')).toHaveText(/Finished/);
    await page.getByRole('button', { name: 'Back to editing' }).click();
    // Undo switches it back.
    await page.keyboard.press('Control+z');
    await expect(badge).toHaveText('Workflow · JavaScript');
    await expect(code).toContainText('@param');
});

test('a script can be JavaScript, and a workflow step in a script is flagged', async ({ page }) => {
    await open(page, 'shipping-quote', 'javascript');
    await expect(page.locator('.mode-badge')).toHaveText('Script · JavaScript');
    await startRun(page);
    await expect(page.locator('.status-pill')).toHaveText(/Finished/);
    await expect(page.locator('.io.result')).toContainText('"total": 53.5');
    await page.getByRole('button', { name: 'Back to editing' }).click();
    // Turning a workflow into a script keeps its steps, and flags the ones that need a workflow.
    await open(page, 'drip');
    await page.locator('.mode-badge').click();
    await page.locator('.kind-popover').getByRole('button', { name: /^Script/ }).click();
    await expect(page.locator('.mode-badge')).toHaveText('Script · JavaScript');
    await expect(page.locator('.card.kind-wait').first()).toHaveClass(/has-error/);
    await expect(page.locator('.toolbox .step-item', { has: page.locator('.step-label', { hasText: /^Wait$/ }) })).toHaveCount(0);
});

test('the gallery opens templates and blank designs in the language picked', async ({ page }) => {
    await page.goto(url);
    const gallery = page.locator('.gallery');
    await gallery.getByRole('radio', { name: 'TypeScript' }).click();
    await expect(gallery.getByRole('radio', { name: 'TypeScript' })).toHaveClass(/\bon\b/);
    await expect(gallery.getByRole('radio', { name: 'JavaScript' })).not.toHaveClass(/\bon\b/);
    await gallery.getByRole('button', { name: /Blank workflow/ }).click();
    await expect(page.locator('.mode-badge')).toHaveText('Workflow · TypeScript');
    // It remembers the choice.
    await page.getByRole('button', { name: 'New' }).click();
    await expect(gallery.getByRole('radio', { name: 'TypeScript' })).toHaveAttribute('aria-checked', 'true');
    await gallery.getByRole('radio', { name: 'JavaScript' }).click();
    await gallery.getByRole('button', { name: /Score a sales lead/ }).click();
    await expect(page.locator('.mode-badge')).toHaveText('Script · JavaScript');
    // Pasted TypeScript is read as TypeScript even when JavaScript is picked.
    await page.getByRole('button', { name: 'New' }).click();
    await gallery.locator('summary', { hasText: 'Open hand-written code' }).click();
    await gallery.locator('.paste-code').fill('async function main(n: number) {\n    return n * 2;\n}');
    await gallery.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(page.locator('.mode-badge')).toHaveText('Workflow · TypeScript');
});

test('a TypeScript workflow opens in the playground as JavaScript', async ({ page }) => {
    await open(page, 'drip', 'typescript');
    await page.getByRole('link', { name: 'Playground' }).click();
    await expect(page).toHaveURL(/\/playground\/#example=/);
    await expect(page.locator('.view-lines')).toContainText('@param');
    await expect(page.locator('.view-lines')).not.toContainText('interface ');
});

test('multiline text keeps its lines exactly, typed or pasted', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await open(page);
    await card(page, 'Post to Slack').first().click();
    const message = page.locator('.side').getByRole('textbox', { name: 'Message' });
    await message.click();
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Delete');
    await page.keyboard.type('Line one');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Line two');
    await page.evaluate(() => navigator.clipboard.writeText('\n\nAfter two blank lines'));
    await page.keyboard.press('Control+v');
    await page.getByRole('button', { name: 'Code', exact: true }).click();
    await expect(page.locator('.code-editor .view-lines')).toContainText("'Line one\\nLine two\\n\\nAfter two blank lines'");
    // Reopening the step shows the same text.
    await card(page, 'Classify text').click();
    await card(page, 'Post to Slack').first().click();
    await expect(page.locator('.side').getByRole('textbox', { name: 'Message' })).toHaveText('Line one\nLine two\n\nAfter two blank lines');
});

const selectedTitles = (page: Page) => page.locator('.card .card-title').allTextContents();

async function openCode(page: Page, code: string) {
    await page.goto(url);
    const gallery = page.locator('.gallery');
    await gallery.locator('summary', { hasText: 'Open hand-written code' }).click();
    await gallery.locator('.paste-code').fill(code);
    await gallery.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(gallery).toBeHidden();
}

test('Alt and the arrow keys move a step', async ({ page }) => {
    await open(page);
    const before = await selectedTitles(page);
    await card(page, 'Ask AI').first().click();
    await page.keyboard.press('Alt+ArrowUp');
    await expect.poll(() => selectedTitles(page)).not.toEqual(before);
    await page.keyboard.press('Alt+ArrowDown');
    await expect.poll(() => selectedTitles(page)).toEqual(before);
});

test('shortcuts leave the design alone while a dialog is open', async ({ page }) => {
    await open(page);
    await expect(page.locator('.run-button')).toBeEnabled({ timeout: 30_000 });
    await card(page, 'Post to Slack').first().click();
    const count = await page.locator('.card').count();
    await page.locator('.run-button').click();
    const dialog = page.locator('.run-dialog');
    await dialog.getByRole('button', { name: 'Start the run' }).focus();
    await page.keyboard.press('Delete');
    await expect(page.locator('.card')).toHaveCount(count);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
});

test('a wait made in custom code can be answered from the panel', async ({ page }) => {
    await openCode(page, "async function main() {\n    const [a] = [await waitForEvent('go')];\n    return a;\n}");
    await expect(page.locator('.card.kind-code')).toBeVisible();
    await startRun(page);
    const waiting = page.locator('.run-waiting');
    await expect(waiting).toContainText('Waiting for “go”');
    await waiting.getByRole('button', { name: 'Send it' }).click();
    await expect(page.locator('.status-pill')).toHaveText(/Finished/);
});

test('code that exports main as its default runs', async ({ page }) => {
    await openCode(page, 'export default async function main() {\n    return 42;\n}');
    await startRun(page);
    await expect(page.locator('.status-pill')).toHaveText(/Finished/);
    await expect(page.locator('.side')).toContainText('42');
});

test('a run that continues as new offers the next run', async ({ page }) => {
    await openCode(page, "async function main(n) {\n    if (n >= 1) return 'done';\n    continueAsNew(1);\n}");
    await startRun(page);
    const next = page.locator('.run-waiting').getByRole('button', { name: 'Start the next run' });
    await next.click();
    await expect(page.locator('.status-pill')).toHaveText(/Finished/);
});

test('opening another example mid-run drops the old answer', async ({ page }) => {
    await page.goto('/playground/#example=agent');
    await expect(page.locator('#run')).toBeEnabled({ timeout: 30_000 });
    await page.locator('#run').click();
    await page.locator('#examples').selectOption('hello');
    await expect(page.locator('#run')).toBeEnabled({ timeout: 30_000 });
    await expect(page.locator('#timeline')).toBeEmpty();
    await page.locator('#run').click();
    await expect(page.locator('#waiting')).toBeVisible();
});

test('both pages fit a phone', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    const width = () => page.evaluate(() => document.documentElement.scrollWidth);
    await open(page);
    await expect(page.locator('.run-button')).toBeInViewport({ ratio: 0.99 });
    expect(await width()).toBeLessThanOrEqual(375);
    expect((await page.locator('.doc-title').boundingBox())!.width).toBeGreaterThan(100);
    // The buttons don't sit on top of each other during a run either.
    await startRun(page);
    const back = (await page.getByRole('button', { name: 'Back to editing' }).boundingBox())!;
    const badge = (await page.locator('.mode-badge').boundingBox())!;
    expect(badge.y >= back.y + back.height || badge.x + badge.width <= back.x).toBe(true);
    await page.goto('/playground/');
    await expect(page.locator('#run')).toBeInViewport({ ratio: 0.99 });
    expect(await width()).toBeLessThanOrEqual(375);
});

test("sample data that isn't JSON can't be run", async ({ page }) => {
    await openCode(page, 'async function main(data) {\n    return data;\n}');
    await expect(page.locator('.run-button')).toBeEnabled({ timeout: 30_000 });
    await page.locator('.run-button').click();
    const dialog = page.locator('.run-dialog');
    const start = dialog.getByRole('button', { name: 'Start the run' });
    const json = dialog.locator('textarea:visible').first();
    await json.fill('{ nope');
    await expect(start).toBeDisabled();
    await json.fill('{"ok":true}');
    await expect(start).toBeEnabled();
});

test('opening something else can be undone', async ({ page }) => {
    await open(page);
    const title = page.locator('.doc-title');
    await title.fill('My approval flow');
    await card(page, 'Post to Slack').first().click();
    await page.keyboard.press('Delete');
    await expect(card(page, 'Post to Slack')).toHaveCount(1);
    await expect(page.locator('.status-line')).toHaveText('Saved in this browser');

    await page.getByRole('button', { name: 'New' }).click();
    await page.locator('.gallery').getByRole('button', { name: /Score a sales lead/ }).click();
    await expect(title).toHaveValue('Score a sales lead');
    await page.getByRole('button', { name: 'Bring back “My approval flow”' }).click();
    await expect(title).toHaveValue('My approval flow');
    await expect(page.locator('.mode-badge')).toHaveText('Workflow · JavaScript');
    // The changes made before are still there to undo.
    await page.locator('.canvas').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('Control+z');
    await expect(card(page, 'Post to Slack')).toHaveCount(2);

    // A link too.
    await page.evaluate(() => { location.hash = '#example=agent'; });
    await expect(title).toHaveValue('AI agent patterns');
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(title).toHaveValue('My approval flow');
    await page.getByRole('button', { name: 'Redo' }).click();
    await expect(title).toHaveValue('AI agent patterns');
});

test('turning off a timeout keeps the steps for when the event arrives', async ({ page }) => {
    await open(page);
    await card(page, 'Wait for “review”').click();
    const emails = await card(page, 'Send an email').count();
    expect(emails).toBeGreaterThan(0);
    await page.locator('.side').getByLabel('Stop waiting after a while').uncheck();
    await expect(page.locator('.toast')).toContainText('won\'t run now');
    await expect(card(page, 'Send an email')).toHaveCount(emails);
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(page.locator('.side').getByLabel('Stop waiting after a while')).toBeChecked();
});

test('code with a mistake in it is safe from the diagram', async ({ page }) => {
    await open(page);
    await page.getByRole('button', { name: 'Code', exact: true }).click();
    const line = page.locator('.code-editor .view-line', { hasText: 'async function main' });
    await line.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.insertText('const mine = {;');
    const pill = page.locator('.problems-pill');
    await expect(pill).toHaveText('⚠ Fix the code');
    const cards = await page.locator('.card').count();
    await card(page, 'Classify text').click();
    await page.keyboard.press('Control+d');
    await page.keyboard.press('Delete');
    await expect(page.locator('.card')).toHaveCount(cards);
    // Closing the code and opening it again keeps it too.
    await page.getByRole('button', { name: 'Close the code' }).click();
    await pill.click();
    await expect(page.locator('.code-editor .view-lines')).toContainText('const mine = {;');
    await page.getByRole('button', { name: 'Discard my changes' }).click();
    await expect(page.locator('.code-editor .view-lines')).not.toContainText('const mine');
    await expect(pill).toBeHidden();
    await card(page, 'Classify text').click();
    await page.keyboard.press('Control+d');
    await expect(page.locator('.card')).toHaveCount(cards + 1);
});

test('a design opens at a size you can read, and so does the form a run waits on', async ({ page }) => {
    for (const width of [1280, 1000, 375]) {
        await page.setViewportSize({ width, height: 800 });
        await page.goto('about:blank');
        await open(page);
        const zoom = async () => Number((await page.locator('.zoom-reset').textContent())!.replace('%', ''));
        await expect.poll(zoom).toBeGreaterThanOrEqual(80);
        await expect(page.locator('.start-card')).toBeInViewport({ ratio: 0.99 });
        await startRun(page);
        const bubble = page.locator('.bubble.waiting');
        await expect(bubble).toBeVisible();
        // Nothing covers the button, without scrolling to it.
        await expect.poll(() => bubble.getByRole('button', { name: 'Send it' }).evaluate(b => {
            const r = b.getBoundingClientRect();
            return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === b;
        })).toBe(true);
        await page.locator('.zoom-controls').getByRole('button', { name: 'Fit' }).click();
        await expect.poll(async () => Math.round((await bubble.boundingBox())!.width)).toBeGreaterThanOrEqual(299);
    }
});

test('a shared script leaves your version of the example alone', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const type = async (text: string) => {
        await page.locator('#editor .view-line').first().click();
        await page.keyboard.press('Home');
        await page.keyboard.insertText(text);
        await expect(page.locator('#save-state')).toHaveText('Saved locally');
    };
    await page.goto('/playground/#example=hello');
    await expect(page.locator('#editor .view-lines')).toContainText('main');
    await type('// theirs ');
    await page.locator('#share').click();
    const link = await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('#code=').then(() => page.evaluate(() => navigator.clipboard.readText()));
    await type('// mine ');
    await page.waitForTimeout(500);

    await page.goto('about:blank');
    await page.goto(link);
    await expect(page.locator('#examples')).toHaveValue('shared');
    await expect(page.locator('#editor .view-lines')).not.toContainText('mine');
    await type('// edited ');
    await page.waitForTimeout(500);
    await page.reload();
    await expect(page.locator('#examples')).toHaveValue('shared');
    await expect(page.locator('#editor .view-lines')).toContainText('// edited // theirs');
    await page.locator('#examples').selectOption('hello');
    await expect(page.locator('#editor .view-lines')).toContainText('// mine // theirs');
});

const box = async (page: Page, title: string) => (await card(page, title).first().boundingBox())!;
async function dragCard(page: Page, title: string, dx: number, dy: number) {
    const from = await box(page, title);
    const [x, y] = [from.x + 60, from.y + 14];
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx / 2, y + dy / 2, { steps: 4 });
    await page.mouse.move(x + dx, y + dy, { steps: 4 });
}

test('a card goes where you drag it, stays there, and Auto arrange puts it back', async ({ page }) => {
    await open(page);
    const arrange = page.getByRole('button', { name: 'Auto arrange' });
    await expect(arrange).toBeDisabled();
    await page.waitForTimeout(400);
    const before = await box(page, 'Classify text');
    const other = await box(page, 'Post to Slack');
    const code = () => page.evaluate(() => (window as unknown as { designerDebug: { code(): string } }).designerDebug.code());
    const codeBefore = await code();
    await dragCard(page, 'Classify text', -230, 30);
    await page.mouse.up();
    const moved = await box(page, 'Classify text');
    expect(moved.x - before.x).toBeCloseTo(-230, -1);
    expect(moved.y - before.y).toBeCloseTo(30, -1);
    expect(await box(page, 'Post to Slack')).toEqual(other);
    expect(await code()).toBe(codeBefore);
    await expect(card(page, 'Classify text')).toHaveClass(/selected/);

    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    expect((await box(page, 'Classify text')).x).toBeCloseTo(before.x, 0);
    await page.getByRole('button', { name: 'Redo', exact: true }).click();
    expect((await box(page, 'Classify text')).x).toBeCloseTo(moved.x, 0);

    // Still there after a reload, and after the code is edited.
    await page.waitForTimeout(600);
    await page.goto('about:blank');
    await page.goto(url);
    const gap = async () => Math.round((await box(page, 'Classify text')).x - (await box(page, 'Ask AI')).x);
    await expect.poll(gap).toBeLessThan(-150);
    await page.getByRole('button', { name: 'Code', exact: true }).click();
    await page.locator('.code-editor .view-line', { hasText: 'async function main' }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.insertText("console.log('hi');");
    await expect(card(page, 'Write to the log')).toBeVisible();
    expect(await gap()).toBeLessThan(-150);
    await arrange.click();
    await expect.poll(gap).toBe(0);
    await expect(arrange).toBeDisabled();
});

test('dropping a card on a + moves the step, and Escape puts it back', async ({ page }) => {
    await open(page);
    await page.waitForTimeout(400);
    const titles = () => page.evaluate(() => (window as unknown as { designerDebug: { doc: { body: { kind: string; fn?: string }[] } } }).designerDebug.doc.body.map(b => b.fn ?? b.kind));
    const before = await titles();
    const from = await box(page, 'Classify text');
    await dragCard(page, 'Classify text', -200, 40);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    expect(await box(page, 'Classify text')).toEqual(from);

    // The + after "Ask AI".
    const slot = (await page.locator('.slot[data-slot="root:2"]').boundingBox())!;
    await dragCard(page, 'Classify text', slot.x + slot.width / 2 - from.x - 60, slot.y + slot.height / 2 - from.y - 14);
    await expect(page.locator('.slot.drop-target')).toHaveCount(1);
    await page.mouse.up();
    expect(await titles()).toEqual([before[1], before[0], ...before.slice(2)]);
    expect(await overlaps(page)).toEqual([]);
    await expect(page.getByRole('button', { name: 'Auto arrange' })).toBeDisabled();
});

test('steps inside move with their step, and Shift and the arrow keys move a card', async ({ page }) => {
    await open(page);
    await page.waitForTimeout(400);
    const nested = async () => (await page.locator('.card.kind-if').first().boundingBox())!;
    const inside = await nested();
    await dragCard(page, 'Wait for “review”', 90, 0);
    await page.mouse.up();
    expect((await nested()).x - inside.x).toBeCloseTo(90, -1);
    await card(page, 'Ask AI').first().click();
    // Undo puts back both presses at once.
    const layout = () => page.evaluate(() => {
        const { doc } = (window as unknown as { designerDebug: { doc: { layout?: Record<string, { x: number; y: number }>; body: { id: string; fn?: string }[] } } }).designerDebug;
        return doc.layout?.[doc.body.find(b => b.fn === 'askLLM')!.id];
    });
    await page.keyboard.press('Shift+ArrowRight');
    await page.keyboard.press('Shift+ArrowRight');
    await expect.poll(layout).toEqual({ x: 32, y: 0 });
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect.poll(layout).toBeUndefined();
});

test('scrolling stops a little past the flow', async ({ page }) => {
    for (const template of ['support-approval', 'retries']) {
        await page.goto('about:blank');
        await open(page, template);
        await page.waitForTimeout(400);
        const canvas = (await page.locator('.canvas').boundingBox())!;
        await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
        // How far the nearest card is from each edge of the view, when scrolled as far as it goes.
        const gaps = () => page.locator('.card').evaluateAll((cards, c) => {
            const r = cards.map(x => x.getBoundingClientRect());
            return { top: Math.min(...r.map(x => x.top)) - c.y, bottom: c.y + c.height - Math.max(...r.map(x => x.bottom)), left: Math.min(...r.map(x => x.left)) - c.x, right: c.x + c.width - Math.max(...r.map(x => x.right)) };
        }, canvas);
        for (const [dx, dy, edge] of [[0, -9000, 'top'], [0, 9000, 'bottom'], [-9000, 0, 'left'], [9000, 0, 'right']] as const) {
            await page.mouse.wheel(dx, dy);
            await page.waitForTimeout(100);
            const g = await gaps();
            const vertical = edge === 'top' || edge === 'bottom';
            // 120px past the edge of the flow, which has a "+" and some room around its cards.
            const flow = (vertical ? canvas.height - g.top - g.bottom : canvas.width - g.left - g.right);
            const spare = Math.max(0, (vertical ? canvas.height : canvas.width) - flow);
            expect(g[edge], `${template} ${edge}`).toBeGreaterThan(20);
            expect(g[edge], `${template} ${edge}`).toBeLessThan(spare + 300);
            // Some of it is always in view.
            expect(await page.locator('.card').evaluateAll((cards, c) => cards.some(x => { const r = x.getBoundingClientRect(); return r.right > c.x + 20 && r.left < c.x + c.width - 20 && r.bottom > c.y + 10 && r.top < c.y + c.height - 10; }), canvas)).toBe(true);
        }
    }
});

test('dragging a card to the edge scrolls along, and the limits follow the card', async ({ page }) => {
    await open(page);
    await page.waitForTimeout(400);
    const canvas = (await page.locator('.canvas').boundingBox())!;
    const from = await box(page, 'Classify text');
    await dragCard(page, 'Classify text', canvas.x + 8 - from.x - 60, 0);
    // Held at the edge, it keeps going.
    const offset = () => page.locator('.card', { hasText: 'Classify text' }).evaluate(c => Number(/translate\((-?[\d.]+)px/.exec((c as HTMLElement).style.transform)![1]));
    await expect.poll(offset).toBeLessThan(-1500);
    await page.mouse.up();
    const at = await offset();
    await page.waitForTimeout(200);
    expect(await offset()).toBeCloseTo(at, 0);
    // The far card can be scrolled to, with a little room past it and no more. So can the other end.
    await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
    await page.mouse.wheel(-20000, 0);
    await expect.poll(async () => (await box(page, 'Classify text')).x - canvas.x).toBeGreaterThan(100);
    expect((await box(page, 'Classify text')).x - canvas.x).toBeLessThan(180);
    await page.mouse.wheel(20000, 0);
    await expect(card(page, 'Ask AI').first()).toBeInViewport();
    // Put back, the limits are what they were.
    await page.getByRole('button', { name: 'Auto arrange' }).click();
    await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
    await page.mouse.wheel(-20000, 0);
    await expect(card(page, 'Ask AI').first()).toBeInViewport();
});

test('dragging the canvas stops a little past the flow too', async ({ page }) => {
    await open(page);
    await page.waitForTimeout(400);
    const canvas = (await page.locator('.canvas').boundingBox())!;
    const x = canvas.x + canvas.width - 20;
    for (let i = 0; i < 6; i++) {
        await page.mouse.move(x, canvas.y + 40);
        await page.mouse.down();
        await page.mouse.move(x, canvas.y + 640, { steps: 3 });
        await page.mouse.up();
    }
    const top = (await page.locator('.start-card').boundingBox())!.y - canvas.y;
    expect(top).toBeGreaterThan(100);
    expect(top).toBeLessThan(140);
});

test('TypeScript with its own types still runs as JavaScript', async ({ page }) => {
    await page.goto(url);
    const gallery = page.locator('.gallery');
    await gallery.getByRole('radio', { name: 'TypeScript' }).click();
    await gallery.locator('summary', { hasText: 'Open hand-written code' }).click();
    await gallery.locator('.paste-code').fill("type Kind = 'a' | 'b';\n\nasync function main() {\n    const [kind]: Kind[] = ['b'];\n    return kind;\n}");
    await gallery.getByRole('button', { name: 'Open', exact: true }).click();
    await expect(page.locator('.mode-badge')).toContainText('TypeScript');
    await page.locator('.mode-badge').click();
    await page.locator('.kind-popover').getByRole('button', { name: /JavaScript/ }).click();
    await expect(page.locator('.mode-badge')).toContainText('JavaScript');
    await startRun(page);
    await expect(page.locator('.status-pill')).toHaveText(/Finished/);
});

test('selecting a card brings it in front of the ones it overlaps', async ({ page }) => {
    await open(page);
    await page.waitForTimeout(400);
    // "Classify text" onto the right part of "Ask AI", which leaves the left part of that to click.
    const [a, b] = [await box(page, 'Classify text'), await box(page, 'Ask AI')];
    await dragCard(page, 'Classify text', b.x - a.x + 70, b.y - a.y + 30);
    await page.mouse.up();
    const over = await box(page, 'Classify text');
    const front = () => page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('.card')?.querySelector('.card-title')?.textContent, [over.x + 30, over.y + 30]);
    expect(await front()).toBe('Classify text');
    const click = (r: { x: number; y: number }) => page.mouse.click(r.x + 20, r.y + 14);
    await click(b);
    expect(await front()).toBe('Ask AI');
    // It stays in front when nothing is selected, and after an edit draws the cards again.
    await page.keyboard.press('Escape');
    expect(await front()).toBe('Ask AI');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Shift+ArrowRight');
    expect(await front()).toBe('Ask AI');
    // And back to the other one.
    await page.mouse.click(over.x + over.width - 15, over.y + over.height - 6);
    expect(await front()).toBe('Classify text');
    // However many were picked, the form a run waits on is above them.
    for (let i = 0; i < 8; i++) await page.keyboard.press('ArrowDown');
    await startRun(page);
    const bubble = page.locator('.bubble.waiting');
    await expect(bubble).toBeVisible();
    const z = await page.evaluate(() => ({ form: Number(getComputedStyle(document.querySelector('.run-bubble')!).zIndex), cards: Math.max(...[...document.querySelectorAll('.card')].map(c => Number(getComputedStyle(c).zIndex) || 0)) }));
    expect(z.cards).toBeGreaterThan(5);
    expect(z.form).toBeGreaterThan(z.cards);
});
