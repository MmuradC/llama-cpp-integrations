// A finished plan must not come back with the next request. Runs against a RUNNING
// llama-server and a THROWAWAY panel backend (same setup as check-two-devices.mjs; fresh
// panel per run). The model is faked inside the browser and answers slowly, so the card
// can be looked at while a reply is running.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs CHROME=/path/to/chrome node tests/e2e/check-plan-stale.mjs
import { pathToFileURL } from 'node:url';

const spec = process.env.PLAYWRIGHT ? pathToFileURL(process.env.PLAYWRIGHT).href : 'playwright';
const pw = await import(spec);
const { chromium } = pw.default ?? pw;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
const check = (n, v, d = '') => { v ? passed++ : failed++; console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? ' - ' + d : ''}`); };
const input = '[role="textbox"][aria-label="Type a message..."]';
const SLOW_MS = 8000;

let seq = 0;
const plan = (...statuses) => ({ index: 0, id: 'call_' + ++seq, type: 'function', function: { name: 'update_plan', arguments: JSON.stringify({ items: statuses.map((status, i) => ({ content: `Step ${i + 1}`, status })) }) } });
function fake(body) {
	const msgs = body.messages || [];
	let i = msgs.length - 1; while (i >= 0 && msgs[i].role !== 'user') i--;
	const text = JSON.stringify(msgs[i]?.content ?? ''), done = msgs.slice(i + 1).filter((m) => m.role === 'tool').length;
	if (!body.tools) return { content: 'ok' };
	if (/finish a plan/.test(text)) return done === 0 ? { call: plan('completed', 'completed') } : { content: 'All done.', slow: true };
	if (/leave a plan/.test(text)) return done === 0 ? { call: plan('completed', 'pending') } : { content: 'Stopped halfway.' };
	return { content: 'Later answer.', slow: true };
}
function sse({ content, call }, model) {
	const base = { id: 'x', object: 'chat.completion.chunk', model };
	const ev = [];
	if (content) ev.push({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content } }] });
	if (call) ev.push({ ...base, choices: [{ index: 0, delta: { tool_calls: [call] } }] });
	ev.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] });
	return ev.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n';
}

const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, headless: true,
	args: ['--host-rules=MAP a.test:9010 127.0.0.1:9099, MAP a.test 127.0.0.1'] });
const page = await (await browser.newContext({ viewport: { width: 1100, height: 800 } })).newPage();
page.setDefaultTimeout(15000);
page.on('pageerror', (e) => console.log('pageerror', String(e).slice(0, 200)));
await page.route('**/*', async (route) => {
	const req = route.request(), url = new URL(req.url());
	if (url.hostname === 'a.test' && url.port === '8080' && req.method() === 'POST') {
		if (url.pathname.endsWith('/v1/chat/completions')) {
			const body = req.postDataJSON(), reply = fake(body);
			if (reply.slow) await sleep(SLOW_MS);
			return route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse(reply, body.model) });
		}
		if (/\/models\/(load|unload)/.test(url.pathname)) return route.abort();
	}
	return route.continue();
});

const card = () => page.locator('[data-testid="plan-card"]').count();
const send = async (t) => { await page.locator(input).fill(t); await sleep(400); await page.locator(input).press('Enter'); };
const fresh = async () => { await page.goto('http://a.test:8080/'); await page.waitForSelector(input, { timeout: 60000 }); await sleep(3000); };

await fresh();
await send('finish a plan');
await page.locator('[data-testid="plan-card"]').waitFor(); await sleep(1500);
check('the finished plan is up while its own answer is written', (await card()) === 1);
await page.getByText('All done.').first().waitFor({ timeout: 25000 }); await sleep(2500);
check('and goes away when that answer ends', (await card()) === 0);
await send('something else'); await sleep(3000);
check('the later reply is really running', (await page.getByText('Later answer.').count()) === 0);
check('a finished plan does not come back with a later request', (await card()) === 0);
await page.getByText('Later answer.').first().waitFor({ timeout: 25000 });

await fresh();
await send('leave a plan');
await page.getByText('Stopped halfway.').first().waitFor({ timeout: 25000 }); await sleep(2500);
check('an unfinished plan stays after its request', (await card()) === 1);
await send('Continue'); await sleep(3000);
check('and is shown while the work is continued', (await card()) === 1);

console.log(`\n${passed}/${passed + failed} checks passed`);
await browser.close(); process.exit(failed ? 1 : 0);
