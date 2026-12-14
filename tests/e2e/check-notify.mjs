// Browser notifications against a RUNNING llama-server and a THROWAWAY panel backend
// (same setup as check-two-devices.mjs; fresh panel per run). The model is faked inside
// the browser. Chromium is told to treat the test origin as secure, which notifications
// require, and every notification the page asks for is recorded.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs CHROME=/path/to/chrome node tests/e2e/check-notify.mjs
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
const ORIGIN = 'http://a.test:8080';
// STATIC_DIST=<dir> makes the page load that build (made with LLAMA_UI_OUT_DIR, with the deploy's
// pass-through sw.js put in) instead of the one the server serves, so a change can be checked first.
const STATIC = process.env.STATIC_DIST ? path.resolve(process.env.STATIC_DIST) : null;
const TYPES = { '.css': 'text/css', '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.mjs': 'text/javascript', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2' };
function staticFile(pathname) {
	if (!STATIC) return null;
	const full = path.join(STATIC, path.normalize(pathname === '/' ? '/index.html' : decodeURIComponent(pathname)));
	if (!full.startsWith(STATIC + path.sep)) return null;
	try { return fs.statSync(full).isFile() ? full : null; } catch { return null; }
}

let seq = 0;
const tool = (name, args) => ({ index: 0, id: 'call_' + ++seq, type: 'function', function: { name, arguments: JSON.stringify(args) } });
function fake(body) {
	const msgs = body.messages || [];
	let i = msgs.length - 1; while (i >= 0 && msgs[i].role !== 'user') i--;
	const text = JSON.stringify(msgs[i]?.content ?? ''), done = msgs.slice(i + 1).filter((m) => m.role === 'tool').length;
	if (!body.tools || !/ask me/.test(text)) return { content: 'ok' };
	if (done === 0) return { call: tool('ask_user', { question: 'Blue or red?', options: ['Blue', 'Red'] }) };
	if (done === 1) return { call: tool('exec_shell_command', { command: 'echo ok' }) };
	return { content: 'Finished.' };
}
function sse({ content, call }, model) {
	const base = { id: 'x', object: 'chat.completion.chunk', model };
	const ev = [];
	if (content) ev.push({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content } }] });
	if (call) ev.push({ ...base, choices: [{ index: 0, delta: { tool_calls: [call] } }] });
	ev.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] });
	return ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
}

async function open(secure) {
	const args = ['--host-rules=MAP a.test:9010 127.0.0.1:9099, MAP a.test 127.0.0.1'];
	// a document the test fulfils itself has no address, so Chrome files it under "public" and blocks its
	// requests to the loopback server (Private Network Access); only matters with STATIC_DIST
	if (STATIC) args.push('--disable-features=BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults,LocalNetworkAccessChecks,PrivateNetworkAccessForNavigations');
	if (secure) args.push(`--unsafely-treat-insecure-origin-as-secure=${ORIGIN},http://a.test:9010`);
	const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, headless: true, args });
	const context = await browser.newContext({ viewport: { width: 1280, height: 850 } });
	if (secure) await context.grantPermissions(['notifications'], { origin: ORIGIN });
	await context.addInitScript(() => {
		window.__shown = []; window.__away = false;
		const focus = document.hasFocus.bind(document);
		document.hasFocus = () => (window.__away ? false : focus() || true);
		if (window.ServiceWorkerRegistration) {
			const show = ServiceWorkerRegistration.prototype.showNotification;
			ServiceWorkerRegistration.prototype.showNotification = function (title, options) { window.__shown.push({ title, body: options?.body, hash: options?.data?.hash, via: 'worker' }); return show.call(this, title, options); };
		}
		if (window.Notification) {
			const Native = window.Notification;
			window.Notification = new Proxy(Native, { construct(t, a) { window.__shown.push({ title: a[0], body: a[1]?.body, via: 'page' }); return Reflect.construct(t, a); }, get(t, k) { const v = Reflect.get(t, k); return typeof v === 'function' ? v.bind(t) : v; } });
		}
	});
	const page = await context.newPage();
	page.setDefaultTimeout(10000);
	page.on('pageerror', (e) => console.log('pageerror', String(e).slice(0, 200)));
	await page.route('**/*', (route) => {
		const req = route.request(), url = new URL(req.url());
		if (url.hostname === 'a.test' && url.port === '8080' && req.method() === 'GET') {
			const file = staticFile(url.pathname);
			if (file) return route.fulfill({ status: 200, contentType: TYPES[path.extname(file)] || 'application/octet-stream', body: fs.readFileSync(file) });
		}
		if (url.hostname === 'a.test' && url.port === '8080' && req.method() === 'POST') {
			if (url.pathname.endsWith('/v1/chat/completions')) { const body = req.postDataJSON(); return route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse(fake(body), body.model) }); }
			if (/\/models\/(load|unload)/.test(url.pathname)) return route.abort();
		}
		return route.continue();
	});
	await page.goto(ORIGIN + '/'); await page.waitForSelector(input, { timeout: 60000 }); await sleep(3000);
	// a toast can lie over the send button, so messages go with the keyboard
	const send = async (t) => { await page.locator(input).fill(t); await sleep(400); await page.locator(input).press('Enter'); };
	const shown = () => page.evaluate(() => window.__shown);
	const toasts = () => page.locator('[data-sonner-toast]').allInnerTexts();
	return { browser, page, send, shown, toasts };
}

await fetch('http://127.0.0.1:9099/api/permission-mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'manual' }) }).catch(() => null);

{
	const s = await open(false);
	await s.send('/notify on'); await sleep(1500);
	const t = await s.toasts();
	check('over plain http it says that https is needed', t.some((x) => /https/.test(x)) && (await s.shown()).length === 0, t.join(' | ').slice(0, 120));
	await s.browser.close();
}

const s = await open(true);
const { page } = s;
await page.evaluate(() => localStorage.setItem('llama.permissionMode', 'manual')); await page.reload(); await page.waitForSelector(input); await sleep(3000);
check('the test page counts as secure', await page.evaluate(() => window.isSecureContext && Notification.permission === 'granted'));
await page.locator('[aria-label="Expand panel"]').click(); await sleep(800);
await page.getByRole('button', { name: 'Integrations' }).first().click(); await sleep(800);
await page.locator('[data-testid="setting-notifications"]').click(); await sleep(6000);
let list = await s.shown();
check('the Integrations switch turns notifications on and says so', list.length === 1 && /Notifications are on/.test(list[0]?.body), JSON.stringify(list));
check('it went through the service worker', list[0]?.via === 'worker', list[0]?.via);
check('the switch now reads on', (await page.locator('[data-testid="setting-notifications"]').getAttribute('aria-checked')) === 'true');
await page.keyboard.press('Escape'); await sleep(500);
await page.getByRole('button', { name: 'Collapse panel' }).or(page.locator('[aria-label="Collapse panel"]')).first().click(); await sleep(600);

await s.send('hello'); await sleep(5000);
check('nothing is announced while the chat is being watched', (await s.shown()).length === 1, JSON.stringify((await s.shown()).slice(1)));

await page.evaluate(() => { window.__away = true; window.__shown.length = 0; });
await s.send('ask me'); await page.getByRole('button', { name: 'Blue', exact: true }).waitFor({ timeout: 25000 }); await sleep(5000);
list = await s.shown();
check('a waiting question is announced once', list.length === 1 && list[0].body === 'Question: Blue or red?', JSON.stringify(list));
check('the notification points at the chat', /^#\/chat\/.+/.test(list[0]?.hash ?? ''), list[0]?.hash);
await page.getByRole('button', { name: 'Blue', exact: true }).click();
await page.getByRole('button', { name: /Allow once/ }).waitFor({ timeout: 25000 }); await sleep(5000);
list = await s.shown();
check('a waiting approval is announced once', list.length === 2 && list[1].body === 'Approval needed: exec_shell_command', JSON.stringify(list.slice(1)));
await page.getByRole('button', { name: /^Deny/ }).click();
await page.getByText('Finished.').first().waitFor({ timeout: 25000 }); await sleep(6000);
list = await s.shown();
check('the finished reply is announced once', list.length === 3 && list[2].body === 'The reply is ready.', JSON.stringify(list.slice(2)));

const hash = list[2]?.hash;
await page.evaluate(() => { location.hash = '#/'; }); await sleep(800);
await page.evaluate((h) => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'panel-open-chat', hash: h } })), hash); await sleep(800);
check('clicking a notification opens its chat', (await page.evaluate(() => location.hash)) === hash, await page.evaluate(() => location.hash));

await s.send('/notify test'); await sleep(1500);
check('/notify test sends one', (await s.shown()).some((n) => /test notification/.test(n.body)));
await s.send('/notify off'); await sleep(1000);
await page.evaluate(() => { window.__shown.length = 0; });
await s.send('hello again'); await sleep(5000);
check('nothing is sent after /notify off', (await s.shown()).length === 0, JSON.stringify(await s.shown()));
await s.browser.close();

console.log(`\n${passed}/${passed + failed} checks passed`);
process.exit(failed ? 1 : 0);
