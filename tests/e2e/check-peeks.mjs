// `/context` and `/mcp` peeks, against a RUNNING llama-server and a
// THROWAWAY panel backend (same setup as check-two-devices.mjs; fresh panel per run).
// The model is faked inside the browser.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs CHROME=/path/to/chrome SHOT=/tmp/peeks node tests/e2e/check-peeks.mjs
import { pathToFileURL } from 'node:url';

const spec = process.env.PLAYWRIGHT ? pathToFileURL(process.env.PLAYWRIGHT).href : 'playwright';
const pw = await import(spec);
const { chromium } = pw.default ?? pw;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
const check = (n, v, d = '') => { v ? passed++ : failed++; console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? ' - ' + d : ''}`); };
const input = '[role="textbox"][aria-label="Type a message..."]';
const sse = (model) => [
	{ id: 'x', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }] },
	{ id: 'x', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], timings: { prompt_n: 123456, cache_n: 0, predicted_n: 321, prompt_ms: 900, predicted_ms: 2100 } }
].map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';

const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, headless: true,
	args: ['--host-rules=MAP a.test:9010 127.0.0.1:9099, MAP a.test 127.0.0.1'] });

for (const [tag, options] of [['desktop', { viewport: { width: 1280, height: 850 } }], ['phone', { viewport: { width: 390, height: 750 }, hasTouch: true, isMobile: true }]]) {
	const context = await browser.newContext(options);
	const page = await context.newPage();
	page.setDefaultTimeout(8000);
	page.on('pageerror', (e) => console.log('pageerror', String(e).slice(0, 200)));
	await page.route('**/*', (route) => {
		const req = route.request(), url = new URL(req.url());
		if (url.hostname === 'a.test' && url.port === '8080' && req.method() === 'POST') {
			if (url.pathname.endsWith('/v1/chat/completions')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse(req.postDataJSON().model) });
			if (/\/models\/(load|unload)/.test(url.pathname)) return route.abort();
		}
		return route.continue();
	});
	await page.goto('http://a.test:8080/'); await page.waitForSelector(input, { timeout: 60000 }); await sleep(3000);
	const run = async (text) => { await page.locator(input).fill(''); await page.locator(input).pressSequentially(text, { delay: 15 }); await sleep(600); await page.locator(input).press('Enter'); await sleep(1800); };
	const shot = async (n) => { if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-${tag}-${n}.png` }); };
	// a phone keyboard's Enter does not send a message, so the first one goes with the button
	await page.locator(input).fill('hello'); await sleep(500); await page.locator('button[type="submit"]').first().click(); await sleep(3500);

	const card = page.getByText('Token usage details');
	check(`${tag}: the context card is closed to start with`, !(await card.isVisible().catch(() => false)));
	await run('/context');
	check(`${tag}: /context opens the context card`, await card.isVisible().catch(() => false));
	await shot('context');
	await sleep(1500);
	check(`${tag}: and it stays open`, await card.isVisible().catch(() => false));
	await page.keyboard.press('Escape'); await page.mouse.click(5, 200); await sleep(800);
	await page.goto(page.url()); await page.waitForSelector(input); await sleep(2500);

	const before = await page.evaluate(() => location.hash);
	await run('/mcp');
	check(`${tag}: /mcp opens the MCP servers peek`, await page.getByText('MCP Servers').first().isVisible().catch(() => false));
	check(`${tag}: without leaving the chat or hitting a 404`, (await page.evaluate(() => location.hash)) === before && (await page.getByText('Error 404').count()) === 0);
	await shot('mcp');

	await context.close();
}
console.log(`\n${passed}/${passed + failed} checks passed`);
await browser.close(); process.exit(failed ? 1 : 0);
