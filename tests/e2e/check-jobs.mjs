// Background jobs: job_start returns at once, the command runs detached on the llama-server
// machine, and its end sends a message into the chat so the model reports without being asked.
// Same setup as check-integrations.mjs (running llama-server, THROWAWAY panel, fake model).
//
//   PLAYWRIGHT=... CHROME=... [STATIC_DIST=...] node tests/e2e/check-jobs.mjs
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

const call = (id, name, args) => ({ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const seen = { tools: [], shell: '', wake: '' };

function fake(body) {
	const msgs = body.messages || [];
	let i = msgs.length - 1; while (i >= 0 && msgs[i].role !== 'user') i--;
	const text = JSON.stringify(msgs[i]?.content ?? ''), done = msgs.slice(i + 1).filter((m) => m.role === 'tool').length;
	if (body.tools) {
		seen.tools = body.tools.map((t) => t.function.name);
		seen.shell = body.tools.find((t) => t.function.name === 'exec_shell_command')?.function.description ?? '';
	}
	if (/Automatic message/.test(text)) { seen.wake = text; return { content: 'REPORT: the background job is over.' }; }
	if (body.tools && /start the job/.test(text)) return done === 0
		? { call: call('call_job', 'job_start', { command: 'sleep 8; echo job-output-$((40+2))' }) }
		: { content: 'Started it.' };
	return { content: 'ok' };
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

await page.goto('http://a.test:8080/'); await page.waitForSelector(input, { timeout: 60000 }); await sleep(2500);
await page.evaluate(() => localStorage.removeItem('llama.jobs'));
const text = () => page.locator('body').innerText();
await page.fill(input, 'start the job'); await page.keyboard.press('Enter');
await page.getByRole('button', { name: 'Allow once' }).click({ timeout: 30000 });
await page.waitForFunction(() => document.body.innerText.includes('Started it.'), null, { timeout: 30000 });
check('job_start asks first and the turn ends at once', true);
check('the model is offered the job tools', ['job_start', 'job_status', 'job_stop'].every((n) => seen.tools.includes(n)));
check('the shell tool warns that nothing wakes the model', /NOT woken up/.test(seen.shell));
const jobs = async () => JSON.parse((await page.evaluate(() => localStorage.getItem('llama.jobs'))) || '[]');
check('the job is recorded as running', (await jobs())[0]?.state === 'running' && !seen.wake);
const row = page.locator('[data-testid="gutter-job"]').first();
check('the card lists it as running with a stop button', (await row.getAttribute('data-state')) === 'running' && (await page.locator('[data-testid="gutter-job-stop"]').count()) === 1);
if (SHOT) await page.screenshot({ path: `${SHOT}/job-running.png` });
await page.waitForFunction(() => document.body.innerText.includes('REPORT: the background job is over.'), null, { timeout: 45000 }).catch(() => {});
check('when it ends the chat wakes up and the model reports', (await text()).includes('REPORT: the background job is over.'));
check('the wake message carries the result', /finished successfully/.test(seen.wake) && /job-output-42/.test(seen.wake), seen.wake.slice(0, 200));
check('the card shows it done', (await row.getAttribute('data-state')) === 'done');
await sleep(10000);
check('it reports only once', (await text()).split('REPORT: the background job is over.').length === 2);
if (SHOT) await page.screenshot({ path: `${SHOT}/job-done.png` });

console.log(`\n${passed}/${passed + failed} checks passed`);
await browser.close(); process.exit(failed ? 1 : 0);
