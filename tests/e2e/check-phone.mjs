// Phone layout check against a RUNNING llama-server and a THROWAWAY panel backend
// (same setup as check-two-devices.mjs; fresh panel per run). The model is faked inside
// the browser, so the cards appear on demand and nothing runs inference. Everything is
// driven by taps at 390, 360 and 320 px.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs CHROME=/path/to/chrome SHOT=/tmp/phone node tests/e2e/check-phone.mjs
import { pathToFileURL } from 'node:url';

const spec = process.env.PLAYWRIGHT ? pathToFileURL(process.env.PLAYWRIGHT).href : 'playwright';
const pw = await import(spec);
const { chromium } = pw.default ?? pw;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
const check = (n, v, d = '') => { v ? passed++ : failed++; console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? ' - ' + d : ''}`); };
const input = '[role="textbox"][aria-label="Type a message..."]';
const SIZES = [{ width: 390, height: 750 }, { width: 360, height: 700 }, { width: 320, height: 568 }];

const LONG_OPTION = 'The provider pages with their long model identifiers and everything else';
let seq = 0;
const tool = (name, args) => ({ index: 0, id: 'call_' + ++seq, type: 'function', function: { name, arguments: JSON.stringify(args) } });
function fake(body) {
	const msgs = body.messages || [];
	let i = msgs.length - 1; while (i >= 0 && msgs[i].role !== 'user') i--;
	const text = JSON.stringify(msgs[i]?.content ?? ''), done = msgs.slice(i + 1).filter((m) => m.role === 'tool').length;
	if (!body.tools || !/plan please/.test(text)) return { content: 'ok' };
	if (done === 0) return { call: tool('update_plan', { items: [{ content: 'Read every integration file and list what each screen does', status: 'completed' }, { content: 'Check the layout on a small phone and note overflowing controls', status: 'in_progress' }, { content: 'Report', status: 'pending' }] }) };
	if (done === 1) return { call: tool('ask_user', { question: 'Which of these should be checked first on the phone?', options: [LONG_OPTION, 'Settings'] }) };
	return { content: 'Finished.' };
}
function sse({ content, call }, model) {
	const base = { id: 'x', object: 'chat.completion.chunk', model };
	const ev = [];
	if (content) ev.push({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content } }] });
	if (call) ev.push({ ...base, choices: [{ index: 0, delta: { tool_calls: [call] } }] });
	ev.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }], timings: { prompt_n: 123456, cache_n: 0, predicted_n: 321, prompt_ms: 900, predicted_ms: 2100 } });
	return ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
}

const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, headless: true,
	args: ['--host-rules=MAP a.test:9010 127.0.0.1:9099, MAP a.test 127.0.0.1'] });

async function open(viewport) {
	const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true });
	const page = await context.newPage();
	page.setDefaultTimeout(8000);
	const sent = [];
	page.on('pageerror', (e) => console.log('pageerror', String(e).slice(0, 200)));
	await page.route('**/*', (route) => {
		const req = route.request(), url = new URL(req.url());
		if (url.hostname === 'a.test' && url.port === '8080' && req.method() === 'POST') {
			if (url.pathname.endsWith('/v1/chat/completions')) {
				const body = req.postDataJSON();
				sent.push(body);
				return route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse(fake(body), body.model) });
			}
			if (/\/models\/(load|unload)/.test(url.pathname)) return route.abort();
		}
		return route.continue();
	});
	await page.goto('http://a.test:8080/'); await page.waitForSelector(input, { timeout: 60000 }); await sleep(3000);
	const tap = async (l) => { await l.first().tap(); await sleep(900); };
	// a toast from the previous step can sit over the composer for a few seconds
	const type = async (t) => { await page.locator('[data-sonner-toast]').first().waitFor({ state: 'detached', timeout: 10000 }).catch(() => {}); await tap(page.locator(input)); await page.locator(input).first().pressSequentially(t, { delay: 15 }); await sleep(600); };
	const send = async (t) => { await type(t); await tap(page.locator('button[type="submit"]')); };
	const shot = async (n) => { if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${viewport.width}-${n}.png` }); };
	return { context, page, sent, tap, type, send, shot };
}

/** Is the element fully inside the viewport and the thing a finger would hit? */
const reachable = (locator) => locator.evaluate((el) => {
	const r = el.getBoundingClientRect();
	const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
	return { ok: r.left >= 0 && r.right <= innerWidth + 0.5 && r.top >= 0 && r.bottom <= innerHeight + 0.5 && (el === top || el.contains(top)), at: `${Math.round(r.left)}..${Math.round(r.right)} y${Math.round(r.top)}` };
});
const scrollToEnd = async (page) => { await page.evaluate(() => { window.scrollTo(0, 1e7); for (const n of document.querySelectorAll('*')) if (/(auto|scroll)/.test(getComputedStyle(n).overflowY) && n.scrollHeight > n.clientHeight + 20 && !n.closest('[data-testid="plan-card"]')) n.scrollTop = 1e7; }); await sleep(900); };

for (const viewport of SIZES) {
	const w = viewport.width;
	const s = await open(viewport);
	await s.send('hello'); await sleep(2000);
	const out = await s.page.evaluate(() => [...document.querySelector('form').querySelectorAll('button')].map((b) => [b, b.getBoundingClientRect()]).filter(([, r]) => r.width && (r.left < -0.5 || r.right > innerWidth + 0.5)).map(([b, r]) => `${(b.getAttribute('aria-label') || b.innerText || b.type).trim().slice(0, 20)} ${Math.round(r.left)}..${Math.round(r.right)}`));
	check(`${w}: every composer button is on screen with the context gauge showing`, out.length === 0, out.join(' | '));
	await s.shot('composer');

	const before = s.sent.length;
	await s.send('/status'); await sleep(2000);
	const toast = await s.page.locator('[data-sonner-toast]').allInnerTexts();
	check(`${w}: the send button runs a slash command`, s.sent.length === before && toast.some((t) => /Status/.test(t)), `requests ${s.sent.length - before}, toasts ${toast.length}`);

	await s.send('plan please');
	const option = s.page.getByRole('button', { name: LONG_OPTION });
	await option.waitFor({ timeout: 25000 }); await sleep(1500);
	await option.evaluate((el) => { el.scrollIntoView({ block: 'start' }); window.scrollBy(0, -80); for (let n = el.parentElement; n; n = n.parentElement) if (/(auto|scroll)/.test(getComputedStyle(n).overflowY) && n.scrollHeight > n.clientHeight + 20) { n.scrollTop -= Math.max(0, 80 - el.getBoundingClientRect().top); break; } });
	await sleep(700);
	const o = await reachable(option);
	check(`${w}: a long question option wraps and can be tapped`, o.ok, o.at);
	check(`${w}: the plan card shows while the reply runs`, (await s.page.locator('[data-testid="plan-card"]').count()) === 1);
	await s.shot('question');
	await s.tap(option);
	await s.page.getByText('Finished.').first().waitFor({ timeout: 25000 }); await sleep(2000);
	await scrollToEnd(s.page);
	check(`${w}: the plan card is gone once the reply has ended`, (await s.page.locator('[data-testid="plan-card"]').count()) === 0);
	const regen = await reachable(s.page.getByRole('button', { name: 'Regenerate' }).last());
	check(`${w}: the last message's actions are reachable above the plan card`, regen.ok, regen.at);
	await s.shot('after-turn');

	await s.send('/split'); await sleep(1500);
	check(`${w}: /split says why nothing opens`, (await s.page.locator('[data-sonner-toast]').allInnerTexts()).some((t) => /wider screen/.test(t)));

	await s.tap(s.page.locator('[aria-label="Expand navigation"]:not([inert] *)'));
	// a phone has no per-row menu button: the row menu opens on a long press (upstream), so it is not checked here
	await s.shot('rows');

	await s.page.goto('http://a.test:8080/'); await s.page.waitForSelector(input); await sleep(1500);
	const covered = [];
	for (const route of ['panel/providers', 'panel/data', 'panel/other-models', 'panel/other-models/deepseek', 'evren', 'opencode', 'openrouter', 'nim', 'zai', 'hf', 'rag', 'rag-collections']) {
		await s.page.evaluate((h) => { location.hash = h; }, `#/${route}`); await sleep(1800);
		const hit = await s.page.evaluate(() => {
			const buttons = [...document.querySelectorAll('[aria-label="Expand panel"],[aria-label="Expand navigation"]')].map((b) => b.getBoundingClientRect()).filter((r) => r.width);
			return [...document.querySelectorAll('h1,h2')].filter((h) => { const range = document.createRange(); range.selectNodeContents(h); return [...range.getClientRects()].some((r) => buttons.some((f) => r.left < f.right && r.right > f.left && r.top < f.bottom && r.bottom > f.top)); }).map((h) => h.innerText.trim());
		});
		if (hit.length) covered.push(`${route}: ${hit.join(', ')}`);
		if (route === 'openrouter') { const box = await s.page.getByPlaceholder('Search by name or id...').boundingBox(); check(`${w}: the OpenRouter search box is wide enough to type in`, !!box && box.width >= 180, `${Math.round(box?.width ?? 0)}px`);
			const size = await s.page.getByPlaceholder('Search by name or id...').evaluate((el) => getComputedStyle(el).fontSize);
			check(`${w}: focusing a field does not zoom (16px)`, parseFloat(size) >= 16, size);
		}
		await s.shot(route.replace(/\//g, '_'));
	}
	check(`${w}: no page title sits under a floating button`, covered.length === 0, covered.join(' | '));

	await s.page.evaluate(() => { location.hash = '#/search'; }); await sleep(1500);
	const close = await reachable(s.page.getByRole('button', { name: 'Close' }).first());
	check(`${w}: the search page close button can be tapped`, close.ok, close.at);

	await s.page.evaluate(() => { location.hash = '#/'; }); await sleep(1500);
	// a group's settings dialog: seed a group and a chat in it, then open Settings from the heading's menu
	await s.page.evaluate(async () => {
		const open = indexedDB.open('LlamaUi');
		const db = await new Promise((res) => (open.onsuccess = () => res(open.result)));
		const tx = db.transaction(['groups', 'conversations'], 'readwrite');
		const now = Date.now();
		tx.objectStore('groups').put({ id: 'g-phone', name: 'Phone group', createdAt: now, updatedAt: now });
		tx.objectStore('conversations').put({ id: 'c-phone', name: 'Phone chat', lastModified: now, currNode: null, groupId: 'g-phone' });
		await new Promise((res) => (tx.oncomplete = res));
	});
	await s.page.reload(); await s.page.waitForSelector(input, { timeout: 60000 }); await sleep(2500);
	// the phone keeps a second, inert copy of the button inside the closed drawer
	await s.tap(s.page.locator('[aria-label="Expand navigation"]:not([inert] *)'));
	await s.tap(s.page.getByRole('button', { name: 'Group actions' }));
	// on a phone the menu is a bottom drawer, so its entries are not menu items
	await s.tap(s.page.getByRole('dialog').getByText('Settings', { exact: true }));
	const dialog = await s.page.getByRole('dialog').last().boundingBox();
	check(`${w}: the group settings dialog uses the screen's width`, !!dialog && dialog.width >= w - 40 && dialog.x >= 0, dialog ? `${Math.round(dialog.x)}+${Math.round(dialog.width)}` : 'missing');
	await s.shot('project');
	await s.context.close();
}

console.log(`\n${passed}/${passed + failed} checks passed`);
await browser.close(); process.exit(failed ? 1 : 0);
