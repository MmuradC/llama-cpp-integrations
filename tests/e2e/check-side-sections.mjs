// The chat's side sections (media on the left; reasoning and the chat's work on the right),
// drawn in the empty space beside the chat. Runs against a RUNNING llama-server and a
// THROWAWAY panel backend (same setup as check-plan-stale.mjs; fresh panel per run). The
// model is faked inside the browser, so nothing runs inference.
//
// STATIC_DIST=/path/to/dist makes the page load that build instead of the one the server
// serves (a build made with LLAMA_UI_OUT_DIR), so a change can be checked before it is deployed.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs CHROME=/path/to/chrome [STATIC_DIST=...] \
//     node tests/e2e/check-side-sections.mjs
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const spec = process.env.PLAYWRIGHT ? pathToFileURL(process.env.PLAYWRIGHT).href : 'playwright';
const pw = await import(spec);
const { chromium } = pw.default ?? pw;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
const check = (n, v, d = '') => { v ? passed++ : failed++; console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? ' - ' + d : ''}`); };
const input = '[role="textbox"][aria-label="Type a message..."]';
const SHOT = process.env.SHOT || '';
const STATIC = process.env.STATIC_DIST ? path.resolve(process.env.STATIC_DIST) : null;
const TYPES = { '.css': 'text/css', '.html': 'text/html', '.ico': 'image/x-icon', '.js': 'text/javascript', '.json': 'application/json',
	'.mjs': 'text/javascript', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2' };

function staticFile(pathname) {
	if (!STATIC) return null;

	const full = path.join(STATIC, path.normalize(pathname === '/' ? '/index.html' : decodeURIComponent(pathname)));

	if (!full.startsWith(STATIC + path.sep)) return null;

	try { return fs.statSync(full).isFile() ? full : null; } catch { return null; }
}

// a 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let seq = 0;
const shell = (command) => ({ index: 0, id: 'call_' + ++seq, type: 'function', function: { name: 'exec_shell_command', arguments: JSON.stringify({ command, timeout: 15 }) } });

// What the fake model says to each message: ordinary text, or (for "run it") reasoning, then a
// shell call, then reasoning and an answer once the result is in.
function fake(body) {
	const msgs = body.messages || [];
	let i = msgs.length - 1; while (i >= 0 && msgs[i].role !== 'user') i--;
	const text = JSON.stringify(msgs[i]?.content ?? ''), done = msgs.slice(i + 1).filter((m) => m.role === 'tool').length;
	if (body.tools && /deny it/.test(text)) return done === 0 ? { call: shell('echo should-not-run') } : { content: 'Understood, not running it.' };
	if (!body.tools || !/run it/.test(text)) return { content: 'ok' };
	return done === 0
		? { reasoning: 'First I will look at what the command does before running it.', call: shell('sleep 3; echo hi') }
		: { reasoning: 'The command printed hi, so everything worked.', content: 'Finished the run.' };
}

function sse({ content, reasoning, call }, model) {
	const base = { id: 'x', object: 'chat.completion.chunk', model };
	const ev = [];
	if (reasoning) ev.push({ ...base, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: reasoning } }] });
	if (content) ev.push({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content } }] });
	if (call) ev.push({ ...base, choices: [{ index: 0, delta: { tool_calls: [call] } }] });
	ev.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] });
	return ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
}

const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, headless: true,
	// A document the test fulfils itself has no address, so Chrome files it under "public" and blocks its
	// requests to the loopback server (Private Network Access); the flags only matter with STATIC_DIST.
	args: ['--host-rules=MAP a.test:9010 127.0.0.1:9099, MAP a.test 127.0.0.1',
		...(STATIC ? ['--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults,LocalNetworkAccessChecks,PrivateNetworkAccessForNavigations'] : [])] });
const page = await (await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1800, height: 900 } })).newPage();
page.setDefaultTimeout(15000);
page.on('pageerror', (e) => console.log('pageerror', String(e).slice(0, 200)));
if (process.env.DEBUG_NET) {
	page.on('requestfailed', (r) => console.log('requestfailed', r.method(), r.url().slice(0, 120), r.failure()?.errorText));
	page.on('response', (r) => { if (r.status() >= 400) console.log('http', r.status(), r.url().slice(0, 120)); });
}
await page.route('**/*', async (route) => {
	try { await handle(route); } catch (e) { console.log('route error', String(e).slice(0, 200)); await route.continue().catch(() => {}); }
});
async function handle(route) {
	const req = route.request(), url = new URL(req.url());
	if (url.hostname === 'a.test' && url.port === '8080') {
		if (req.method() === 'GET') {
			const file = staticFile(url.pathname);

			if (file) return route.fulfill({ status: 200, contentType: TYPES[path.extname(file)] || 'application/octet-stream', body: fs.readFileSync(file) });
		}
		if (req.method() === 'POST') {
			if (url.pathname.endsWith('/v1/chat/completions')) {
				const body = req.postDataJSON();
				return route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse(fake(body), body.model) });
			}
			if (/\/models\/(load|unload)/.test(url.pathname)) return route.abort();
		}
	}
	return route.continue();
}

const gutters = page.locator('[data-testid="chat-gutters"]');
const card = page.locator('[data-testid="gutter-media-card"]');
const chip = page.locator('[data-testid="gutter-media-chip"]');
const mode = async () => (await gutters.count()) ? await gutters.getAttribute('data-mode') : null;
const fresh = async () => { await page.goto('http://a.test:8080/'); await page.waitForSelector(input, { timeout: 60000 }); await sleep(2500); };
const noHorizontalScroll = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);

await page.evaluate(() => { try { localStorage.removeItem('llama.sideSections'); } catch { /* none */ } }).catch(() => {});
await fresh();
await page.evaluate(() => { try { localStorage.removeItem('llama.sideSections'); } catch { /* none */ } });

// 1. nothing to show: nothing drawn
check('no media, no side sections', (await gutters.count()) === 0);

// 2. a message with an image
await page.setInputFiles('input[type="file"]', { name: 'shot.png', mimeType: 'image/png', buffer: PNG });
await sleep(800);
await page.locator(input).fill('look at this'); await sleep(300); await page.locator(input).press('Enter');
await page.getByText('ok', { exact: true }).first().waitFor({ timeout: 20000 }).catch(() => {});
await sleep(1500);

check('wide window: the media card is drawn beside the chat', (await mode()) === 'wide' && (await card.isVisible()), `mode ${await mode()}`);
const box = await card.boundingBox();
const composer = await page.locator(input).boundingBox();
check('the card sits left of the chat column, inside the window', !!box && !!composer && box.x >= 0 && box.x + box.width <= composer.x, JSON.stringify({ box, composerX: composer?.x }));
check('the card is no wider than 340 px', !!box && box.width <= 341, `width ${box?.width}`);
{
	// centred in the empty space between the chat area's left edge and the chat's content column
	const area = await page.locator('[data-testid="chat-column"]').boundingBox();
	// the chat's content column is 48rem wide and centred in the area (the composer's text box is inset inside it)
	const content = area ? (area.width - 48 * 16) / 2 : 0;
	const gap = box && area ? { before: box.x - area.x, after: area.x + content - (box.x + box.width) } : null;
	check('the left card is centred in its gutter', !!gap && Math.abs(gap.before - gap.after) <= 2, JSON.stringify(gap));
}
check('the media card header has clear all and hide', (await card.locator('header button svg').count()) === 2);
check('the card counts one item', /Media\s*1/.test((await card.innerText()).replace(/\s+/g, ' ')));
check('there is one thumbnail', (await page.locator('[data-testid="gutter-media-grid"] img').count()) === 1);

if (SHOT) await page.screenshot({ path: `${SHOT}/wide.png` });

// 3. preview
await page.locator('[data-testid="gutter-media-grid"] button[aria-label^="Open"]').first().click();
await sleep(600);
check('a thumbnail opens the preview dialog', await page.locator('[role="dialog"]').first().isVisible());
await page.keyboard.press('Escape'); await sleep(500);
check('Escape closes the preview', (await page.locator('[role="dialog"]').count()) === 0 || !(await page.locator('[role="dialog"]').first().isVisible()));

// 4. show in chat: the message carries its id so the card can scroll to it
check('chat messages carry their id', (await page.locator('[data-message-id]').count()) >= 2);
await page.locator('[data-testid="gutter-media-grid"] li').first().hover();
await page.getByRole('button', { name: 'Show in chat' }).first().click();
await sleep(500);
check('Show in chat leaves the card in place', await card.isVisible());

// 5. fold, hide, bring back
await page.getByRole('button', { name: 'Collapse Media' }).click(); await sleep(300);
check('folding hides the grid but keeps the header', (await page.locator('[data-testid="gutter-media-grid"]').count()) === 0 && await card.isVisible());
await page.getByRole('button', { name: 'Expand Media' }).click(); await sleep(300);
check('unfolding shows it again', (await page.locator('[data-testid="gutter-media-grid"]').count()) === 1);
await page.getByRole('button', { name: 'Hide Media' }).click(); await sleep(300);
check('hiding leaves a chip', !(await card.count()) && await chip.isVisible());
await page.reload(); await page.waitForSelector(input, { timeout: 60000 }); await sleep(2500);
check('a hidden card stays hidden after a reload', !(await card.count()) && await chip.isVisible());
await chip.click(); await sleep(300);
check('the chip brings the card back', await card.isVisible() && !(await chip.count()));

// 5b. reasoning and the chat's work, on the right
const rcard = page.locator('[data-testid="gutter-reasoning-card"]');
const wcard = page.locator('[data-testid="gutter-work-card"]');
const rrow = page.locator('[data-testid="reasoning-row"]');
const phaseLine = page.locator('[data-testid="gutter-phase"]');
check('no reasoning yet, no reasoning card', (await rcard.count()) === 0);
await page.locator(input).fill('run it'); await sleep(300); await page.locator(input).press('Enter');
await phaseLine.waitFor({ timeout: 20000 });
// the line first says it waits for the model, then that it waits for the user: wait for the second
await page.waitForFunction(() => /allow exec_shell_command/.test(document.querySelector('[data-testid="gutter-phase"]')?.innerText ?? ''), null, { timeout: 20000 }).catch(() => {});
check('the phase line says what the loop waits for', /allow exec_shell_command/.test(await phaseLine.innerText()), await phaseLine.innerText());
const oldBlocks = page.locator('[data-message-id]').getByText('Reasoning', { exact: true });
check('the chat keeps no reasoning line once the turn is over', (await rrow.count()) === 0 && (await oldBlocks.count()) === 0);
await page.waitForFunction(() => /look at what the command does/.test(document.querySelector('[data-testid="gutter-reasoning-card"]')?.innerText ?? ''), null, { timeout: 20000 }).catch(() => {});
await rcard.waitFor({ timeout: 20000 }).catch(() => {});
check('and its text is in the right-hand card', await rcard.isVisible() && /look at what the command does/.test(await rcard.innerText()));
check('while the loop runs the reasoning card offers no delete all', (await rcard.getByTestId('gutter-reasoning-card-clear').count()) === 0);
check('the turn arrows are in the reasoning body', (await rcard.locator('[data-testid="gutter-reasoning"] [data-testid="gutter-reasoning-prev"]').count()) === 1);
const rbox = await rcard.boundingBox();
check('the right card sits right of the chat column', !!rbox && rbox.x >= composer.x + composer.width && rbox.x + rbox.width <= 1800, JSON.stringify(rbox));
{
	const area = await page.locator('[data-testid="chat-column"]').boundingBox();
	const content = area ? (area.width - 48 * 16) / 2 : 0;
	const gap = rbox && area ? { before: rbox.x - (area.x + area.width - content), after: area.x + area.width - (rbox.x + rbox.width) } : null;
	check('the right card is centred in its gutter', !!gap && Math.abs(gap.before - gap.after) <= 2, JSON.stringify(gap));
}
check('the text is not repeated in the messages', !(await page.locator('[data-message-id]').allInnerTexts()).join(' ').includes('look at what the command does'));
await page.getByRole('button', { name: 'Allow once' }).click();
await page.locator('[data-testid="gutter-work-row"][data-status="running"]').waitFor({ timeout: 8000 });
check('a running tool is a running row', true);
const liveLine = page.locator('[data-testid="tool-line"][data-status="running"]');
await liveLine.filter({ hasText: 'sleep 3; echo hi' }).waitFor({ timeout: 3000 }).catch(() => {});
check('and one line in the chat that types out what it does', await liveLine.isVisible() && /sleep 3; echo hi/.test(await liveLine.innerText()) && !/exec_shell_command/.test(await liveLine.innerText()) && /exec_shell_command/.test(await liveLine.getAttribute('aria-label')));
await page.locator('[data-testid="tool-line"]').first().click(); await sleep(400);
check('the chat line opens its row, with the whole command', /sleep 3; echo hi/.test(await page.locator('[data-testid="gutter-work-input"]').innerText()));
check('the phase line follows the loop', /Running exec_shell_command/.test(await phaseLine.innerText()), await phaseLine.innerText());
await page.locator('[data-testid="gutter-work-row"][data-status="done"]').waitFor({ timeout: 20000 });
await page.getByText('Finished the run.').first().waitFor({ timeout: 20000 });
await sleep(800);
check('the finished call is a done row', (await page.locator('[data-testid="gutter-work-row"][data-status="done"]').count()) >= 1);
check('a call that finished well leaves no line and no command in the chat', (await page.locator('[data-testid="tool-line"]').count()) === 0 && !(await page.locator('[data-message-id]').allInnerTexts()).join(' ').includes('sleep 3'));
check('the open row shows the command and what it printed', /sleep 3; echo hi/.test(await page.locator('[data-testid="gutter-work-input"]').innerText()) && /hi/.test(await page.locator('[data-testid="gutter-work-output"]').innerText()));
if (SHOT) await page.screenshot({ path: `${SHOT}/work-detail.png` });
await page.locator('[data-testid="gutter-work-row"]').first().click(); await sleep(300);
check('clicking the open row closes it', (await page.locator('[data-testid="gutter-work-detail"]').count()) === 0);
check('the phase line is gone when the flow ends', (await phaseLine.count()) === 0);
check('the second turn is now shown, 2/2', /2\/2/.test(await rcard.innerText()) && /everything worked/.test(await rcard.innerText()));
await page.getByRole('button', { name: 'Previous reasoning' }).click(); await sleep(300);
check('the arrows step through the turns', /1\/2/.test(await rcard.innerText()) && /look at what the command does/.test(await rcard.innerText()));
if (SHOT) await page.screenshot({ path: `${SHOT}/wide-right.png` });
await page.locator('[data-testid="gutter-work-row"]').first().click(); await sleep(500);
check('a work row scrolls to its message and keeps the card', await wcard.isVisible());

// a full column (that row is still open): the card ends inside the window and its body scrolls
await page.setViewportSize({ width: 1800, height: 420 }); await sleep(700);
const fit = await wcard.evaluate((card) => {
	const body = card.lastElementChild;
	body.scrollTop = body.scrollHeight;
	return { bottom: card.getBoundingClientRect().bottom, window: innerHeight, scrolls: body.scrollHeight > body.clientHeight, end: body.scrollTop > 0 };
});
check('in a short window the work card stays inside it', fit.bottom <= fit.window, JSON.stringify(fit));
check('and the rest is reached by scrolling the card', fit.scrolls && fit.end, JSON.stringify(fit));
if (SHOT) await page.screenshot({ path: `${SHOT}/short-window.png` });
await page.locator('[data-testid="gutter-work-row"]').first().click();
await page.setViewportSize({ width: 1800, height: 900 }); await sleep(700);

// folded, hidden, brought back by its chip, then unfolded with a real click: the list is there again
const header = wcard.locator('header button').first();
const bodyHeight = () => wcard.evaluate((card) => (card.children[1] ? card.children[1].clientHeight : 0));
await header.click(); await sleep(300);
await wcard.locator('header button').last().click(); await sleep(300);
await page.getByTestId('gutter-work-chip').click(); await sleep(300);
const folded = { open: await header.getAttribute('aria-expanded'), body: await bodyHeight() };
await header.click(); await sleep(500);
const unfolded = { open: await header.getAttribute('aria-expanded'), body: await bodyHeight() };
check('a folded card comes back from its chip and unfolds on a click', unfolded.open === 'true' && unfolded.body > 60, JSON.stringify({ folded, unfolded }));
await page.reload(); await page.waitForSelector(input, { timeout: 60000 }); await sleep(2500);
await header.click(); await sleep(300); await header.click(); await sleep(500);
check('and folds and unfolds after a reload', (await bodyHeight()) > 60, String(await bodyHeight()));

// a refused call keeps a line in the chat
await page.locator(input).fill('deny it'); await sleep(300); await page.locator(input).press('Enter');
await page.getByRole('button', { name: 'Deny' }).waitFor({ timeout: 20000 });
await page.getByRole('button', { name: 'Deny' }).click();
await page.getByText('Understood, not running it.').first().waitFor({ timeout: 20000 });
await sleep(600);
check('a refused call leaves a line in the chat', (await page.locator('[data-testid="tool-line"][data-status="denied"]').count()) === 1);

// tool calls back in the chat, and out again
await page.getByTestId('gutter-tools-inline').click(); await sleep(500);
check('tool calls can be brought back into the chat in full', /sleep 3; echo hi/.test((await page.locator('[data-message-id]').allInnerTexts()).join(' ')) && (await page.locator('[data-testid="tool-line"]').count()) === 0);
await page.getByTestId('gutter-tools-inline').click(); await sleep(500);
check('and taken out again', !(await page.locator('[data-message-id]').allInnerTexts()).join(' ').includes('sleep 3'));

// reasoning back in the chat, and back again
await page.getByTestId('gutter-reasoning-inline').click(); await sleep(400);
check('switching reasoning back removes the card and brings the old blocks into the chat', (await rcard.count()) === 0 && (await oldBlocks.count()) >= 1);
check('and leaves a way back', await page.locator('[data-testid="gutter-reasoning-chip"]').isVisible());
await page.locator('[data-testid="gutter-reasoning-chip"]').click(); await sleep(400);
check('the way back restores the card and clears the chat again', await rcard.isVisible() && (await oldBlocks.count()) === 0);

// the work card folds and hides like the others
await page.getByRole('button', { name: 'Hide Background tasks' }).click(); await sleep(300);
check('hiding the work card leaves its chip', !(await wcard.count()) && await page.locator('[data-testid="gutter-work-chip"]').isVisible());
await page.locator('[data-testid="gutter-work-chip"]').click(); await sleep(300);
check('and the chip brings it back', await wcard.isVisible());

// 6. narrow: the chat nearly fills the area
await page.setViewportSize({ width: 1000, height: 800 }); await sleep(600);
check('narrow window: a chip instead of a card', (await mode()) === 'narrow' && await chip.isVisible() && !(await card.count()), `mode ${await mode()}`);
await chip.click(); await sleep(300);
check('the chip opens the card over the chat', await card.isVisible());
await page.keyboard.press('Escape'); await sleep(300);
check('Escape closes it', !(await card.count()));
await chip.click(); await sleep(300);
await page.mouse.click(500, 400); await sleep(300);
check('a click outside closes it', !(await card.count()));
check('no horizontal scroll when narrow', await noHorizontalScroll());
check('narrow: the right side has chips for reasoning and tasks', await page.locator('[data-testid="gutter-reasoning-chip"]').isVisible() && await page.locator('[data-testid="gutter-work-chip"]').isVisible());
await page.locator('[data-testid="gutter-reasoning-chip"]').click(); await sleep(300);
const popped = await rcard.boundingBox();
check('a right chip opens its card inside the window', !!popped && popped.x >= 0 && popped.x + popped.width <= 1000 && /everything worked|look at what/.test(await rcard.innerText()), JSON.stringify(popped));
await page.keyboard.press('Escape'); await sleep(300);
check('and Escape closes it', !(await rcard.count()));

// 7. phone
for (const size of [{ width: 390, height: 750 }, { width: 320, height: 568 }]) {
	await page.setViewportSize(size); await sleep(600);
	check(`${size.width}px: a chip, drawn as a sheet`, (await mode()) === 'sheet' && await chip.isVisible(), `mode ${await mode()}`);
	await chip.click(); await sleep(300);
	const sheet = await card.boundingBox();
	if (SHOT) await page.screenshot({ path: `${SHOT}/phone-${size.width}.png` });
	check(`${size.width}px: the sheet fits the screen`, !!sheet && sheet.x >= 0 && sheet.x + sheet.width <= size.width + 1 && sheet.y >= 0 && sheet.y + sheet.height <= size.height + 1, JSON.stringify(sheet));
	check(`${size.width}px: no horizontal scroll`, await noHorizontalScroll());
	await page.keyboard.press('Escape'); await sleep(200);
}

await page.setViewportSize({ width: 1800, height: 900 }); await sleep(700);
// deleting from a card asks first, then changes the chat itself
const workRows = page.locator('[data-testid="gutter-work-row"]');
const confirm = page.getByRole('alertdialog');
const stored = () => page.evaluate(() => new Promise((resolve) => {
	const open = indexedDB.open('LlamaUi');
	open.onsuccess = () => {
		const all = open.result.transaction('messages').objectStore('messages').getAll();
		all.onsuccess = () => { open.result.close(); resolve({ tools: all.result.filter((m) => m.role === 'tool').length, thoughts: all.result.filter((m) => m.reasoningContent).length }); };
	};
}));
const before = await workRows.count();
const was = await stored();
await workRows.first().hover();
await page.getByTestId('gutter-work-remove').first().click(); await sleep(300);
check('deleting a task asks first', await confirm.isVisible(), await confirm.innerText().catch(() => ''));
await confirm.getByRole('button', { name: 'Cancel' }).click(); await sleep(300);
check('cancel keeps it', (await workRows.count()) === before && (await stored()).tools === was.tools);
await workRows.first().hover();
await page.getByTestId('gutter-work-remove').first().click();
await confirm.getByRole('button', { name: 'Delete' }).click(); await sleep(800);
check('confirm deletes the call and its result', (await workRows.count()) === before - 1 && (await stored()).tools === was.tools - 1, JSON.stringify([was, await stored()]));
await page.reload(); await page.waitForSelector(input, { timeout: 60000 }); await sleep(2500);
check('and it stays deleted after a reload', (await workRows.count()) === before - 1);
const thoughts = (await stored()).thoughts;
await page.getByTestId('gutter-reasoning-card-clear').click();
await confirm.getByRole('button', { name: 'Delete' }).click(); await sleep(800);
check('delete all empties the reasoning', (await stored()).thoughts < thoughts && (await page.getByTestId('gutter-reasoning-text').count()) === 0, `${thoughts} -> ${(await stored()).thoughts}`);

console.log(`\n${passed}/${passed + failed} checks passed`);
await browser.close(); process.exit(failed ? 1 : 0);
