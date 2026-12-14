// The Integrations page: this package's own settings (notifications, side sections, automatic
// summaries), reached from the right bar. Runs against a RUNNING llama-server and a THROWAWAY
// panel backend (same setup as check-plan-stale.mjs; fresh panel per run). The model is faked
// inside the browser, so nothing runs inference.
//
// STATIC_DIST=/path/to/dist makes the page load that build instead of the one the server
// serves (a build made with LLAMA_UI_OUT_DIR), so a change can be checked before it is deployed.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs CHROME=/path/to/chrome [STATIC_DIST=...] \
//     node tests/e2e/check-integrations.mjs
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

const fresh = async () => { await page.goto('http://a.test:8080/'); await page.waitForSelector(input, { timeout: 60000 }); await sleep(2500); };
const ls = (key) => page.evaluate((k) => localStorage.getItem(k), key);
const openPage = async () => {
	if (!(await page.locator('[aria-label="Collapse panel"]').count())) await page.locator('[aria-label="Expand panel"]').click();
	await sleep(500);
	await page.getByRole('button', { name: 'Integrations' }).first().click(); await sleep(800);
};

await fresh();
await page.evaluate(() => { for (const k of ['llama.sideSections', 'llama.notify']) localStorage.removeItem(k); });
await page.reload(); await page.waitForSelector(input, { timeout: 60000 }); await sleep(2500);

await page.locator('[aria-label="Expand panel"]').click(); await sleep(500);
check('the right bar no longer has a notifications row', (await page.getByRole('button', { name: /notifications/i }).count()) === 0);
check('it has an Integrations row instead', (await page.getByRole('button', { name: 'Integrations' }).count()) >= 1);
await page.getByRole('button', { name: 'Integrations' }).first().click(); await sleep(800);

const settings = page.locator('[data-testid="integrations-page"]');
check('the row opens the page', await settings.isVisible() && /Settings of this package/.test(await settings.innerText()));
// the page has grown (devices, skills, memory), so check these three are there
// rather than that they are the only ones
const sectionIds = ['settings-notifications', 'settings-sections'];
const present = await Promise.all(sectionIds.map((id) => page.locator(`[data-testid="${id}"]`).count()));
check('it has notifications and side sections', present.every((n) => n === 1), sectionIds.filter((_, i) => present[i] !== 1).join(', '));

// notifications: this test page is plain http, so the browser will refuse
const notify = page.locator('[data-testid="setting-notifications"]');
check('notifications start off', (await notify.getAttribute('aria-checked')) === 'false');
await notify.click(); await sleep(1500);
check('over plain http it says https is needed, and the switch goes back off', /https/.test(await page.locator('[data-testid="notifications-problem"]').innerText()) && (await notify.getAttribute('aria-checked')) === 'false');

// side sections
const media = page.locator('[data-testid="setting-card-media"]');
const inlineReasoning = page.locator('[data-testid="setting-reasoning-inline"]');
const inlineTools = page.locator('[data-testid="setting-tools-inline"]');
check('every card is shown by default', (await media.getAttribute('aria-checked')) === 'true' && (await inlineReasoning.getAttribute('aria-checked')) === 'false' && (await inlineTools.getAttribute('aria-checked')) === 'false');
await media.click(); await inlineReasoning.click(); await inlineTools.click(); await sleep(400);
const saved = JSON.parse((await ls('llama.sideSections')) || '{}');
check('the choices are saved', saved.hidden?.media === true && saved.reasoningInline === true && saved.toolsInline === true, JSON.stringify(saved));
check('and the switches show them', (await media.getAttribute('aria-checked')) === 'false' && (await inlineReasoning.getAttribute('aria-checked')) === 'true' && (await inlineTools.getAttribute('aria-checked')) === 'true');

await page.reload(); await page.waitForSelector(input, { timeout: 60000 }); await sleep(2500);
await openPage();
check('they survive a reload', (await page.locator('[data-testid="setting-card-media"]').getAttribute('aria-checked')) === 'false' && (await page.locator('[data-testid="setting-tools-inline"]').getAttribute('aria-checked')) === 'true');
if (SHOT) await page.screenshot({ path: `${SHOT}/integrations.png` });

// the page is a route too
await page.goto('http://a.test:8080/#/panel/integrations'); await sleep(1500);
check('the route renders the page as well', await page.locator('[data-testid="integrations-page"]').isVisible());

console.log(`\n${passed}/${passed + failed} checks passed`);
await browser.close(); process.exit(failed ? 1 : 0);
