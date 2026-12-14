// Proves the incognito state is visible and the chat really is not persisted.
//
// It creates two chats through the panel's own "New chat in <group>" action:
// one normal, which must add a row to the app's IndexedDB, and one armed as
// incognito first, which must not. That action goes through the app's real
// conversation-creation path and consumes the armed flag, so this exercises
// the interceptor without sending anything to a model server (the composer's
// send button stays disabled in a fresh profile, where no model was ever
// selected - deliberately, since a test must not run inference).
import fs from 'node:fs';
import path from 'node:path';

import { fileURLToPath, pathToFileURL } from 'node:url';

// Playwright can be provided explicitly (PLAYWRIGHT=/path/to/playwright/index.js)
// or resolved from the caller's node_modules. The browser build is overridable
// with CHROME; without it Playwright uses its own downloaded Chromium.
const playwrightSpec = process.env.PLAYWRIGHT ?? 'playwright';
const isPath = playwrightSpec.startsWith('/') || /^[A-Za-z]:[\\/]/.test(playwrightSpec);
const playwrightModule = await import(isPath ? pathToFileURL(playwrightSpec).href : playwrightSpec);
const playwright = playwrightModule.default ?? playwrightModule;
const { chromium, devices } = playwright;
const DIST = process.env.DIST ?? fileURLToPath(new URL('../../ui-dist', import.meta.url));
const ORIGIN = process.env.ORIGIN ?? 'http://127.0.0.1:8080';
const EXECUTABLE = process.env.CHROME;

const results = [];
function check(name, ok, detail = '') {
	results.push([name, !!ok]);
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `   [${detail}]` : ''}`);
}

function localFileFor(url) {
	if (url.origin !== ORIGIN) return null;
	const p = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
	const file = path.join(DIST, p);
	if (!file.startsWith(DIST)) return null;
	try {
		if (fs.statSync(file).isFile()) return file;
	} catch {}
	return null;
}

const browser = await chromium.launch({
	...(EXECUTABLE ? { executablePath: EXECUTABLE } : {}),
	args: ['--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessChecks']
});
const context = await browser.newContext({ ...devices['iPhone 13'] });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));

const aborted = [];
await page.route('**/*', (route) => {
	const req = route.request();
	const url = new URL(req.url());
	const local = localFileFor(url);
	if (local && req.method() === 'GET') return route.fulfill({ path: local });

	const isPanel = url.port === '9010' || (url.origin === ORIGIN && url.pathname.startsWith('/api/'));
	const isModel =
		url.origin === ORIGIN &&
		/^\/(v1|completion|health|props|tools|models)/.test(url.pathname);
	if (req.method() !== 'GET' && (isPanel || isModel)) {
		aborted.push(`${req.method()} ${url.pathname}`);
		return route.abort();
	}
	return route.continue();
});

const rowsOf = (id) =>
	page.evaluate(
		(convId) =>
			new Promise((resolve, reject) => {
				const request = indexedDB.open('LlamaUi');

				request.onerror = () => reject(request.error);
				request.onsuccess = () => {
					const db = request.result;
					const tx = db.transaction(['conversations', 'messages'], 'readonly');
					const conv = tx.objectStore('conversations').count(convId);
					const messages = tx.objectStore('messages').index('convId').count(convId);

					tx.oncomplete = () => {
						db.close();
						resolve(conv.result + messages.result);
					};
					tx.onerror = () => reject(tx.error);
				};
			}),
		id
	);

const dbCounts = () =>
	page.evaluate(
		() =>
			new Promise((resolve, reject) => {
				const request = indexedDB.open('LlamaUi');

				request.onerror = () => reject(request.error);
				request.onsuccess = () => {
					const db = request.result;
					const out = {};
					const tx = db.transaction(['conversations', 'messages'], 'readonly');

					for (const name of ['conversations', 'messages']) {
						const r = tx.objectStore(name).count();

						r.onsuccess = () => (out[name] = r.result);
					}

					tx.oncomplete = () => {
						db.close();
						resolve(out);
					};
					tx.onerror = () => reject(tx.error);
				};
			})
	);

await page.goto(ORIGIN, { waitUntil: 'load' });
await page.locator('[aria-label="Expand panel"]').waitFor({ state: 'attached', timeout: 45000 });
await page.waitForTimeout(2500);

// One group, so the sidebar offers "New chat in Probe" - a creation path that needs no
// model and sends no request. Groups live in the app's own database.
const seeded = await page.evaluate(async () => {
	const open = indexedDB.open('LlamaUi');
	const db = await new Promise((resolve, reject) => ((open.onsuccess = () => resolve(open.result)), (open.onerror = () => reject(open.error))));
	const now = Date.now();

	await new Promise((resolve, reject) => {
		const tx = db.transaction(['groups'], 'readwrite');

		tx.objectStore('groups').put({ id: 'g1', name: 'Probe', createdAt: now, updatedAt: now });
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error);
	});
	db.close();

	return 'ok';
});

check('a probe group was seeded', seeded === 'ok', seeded);

await page.reload({ waitUntil: 'load' });
await page.locator('[aria-label="Expand panel"]').waitFor({ state: 'attached', timeout: 45000 });
await page.waitForTimeout(2500);

// the group sits in the left sidebar; on a phone that is a drawer, with a second inert copy of its button
// A group with no settings creates no conversation until the first message, so give it
// one instruction: applying it writes a system message, which creates the chat.
{
	const expand = page.locator('[aria-label="Expand navigation"]:not([inert] *)');

	if (await expand.count()) await expand.first().click();
	await page.waitForTimeout(800);
	await page.getByRole('button', { name: 'Group actions' }).click();
	await page.getByRole('dialog').getByText('Settings', { exact: true }).click();
	await page.locator('[role="dialog"] textarea').first().fill('Answer in one line.');
	await page.getByRole('button', { name: 'Save' }).click();
	await page.waitForTimeout(1200);
	await page.reload({ waitUntil: 'load' });
	await page.locator('[aria-label="Expand panel"]').waitFor({ state: 'attached', timeout: 45000 });
	await page.waitForTimeout(2500);
}

const newChatInGroup = async () => {
	const expand = page.locator('[aria-label="Expand navigation"]:not([inert] *)');

	if (await expand.count()) await expand.first().click();
	await page.waitForTimeout(800);
	await page.getByRole('button', { name: 'New chat in Probe' }).click();
	// a phone slides its drawer shut once the chat is open
	await page.waitForTimeout(1200);
};

// --- control: a normal group chat is persisted -------------------------------
await newChatInGroup();
// The first write also pays for opening the app's Dexie database, which can
// take a moment; wait for the route instead of a fixed timeout.
await page.waitForURL(/\/chat\//, { timeout: 15000 }).catch(() => {});
await page.waitForTimeout(1000);
const afterNormal = await dbCounts();
check(
	'a normal chat is written to IndexedDB',
	afterNormal.conversations >= 1,
	`conversations=${afterNormal.conversations} messages=${afterNormal.messages}`
);
check('and it navigates to the chat route', page.url().includes('/chat/'), page.url());

// --- an incognito chat is not --------------------------------------------------
await page.locator('[aria-label="Expand panel"]').click();
await page.waitForTimeout(1000);
await page.locator('[aria-label="Start an incognito chat"]').click();
await page.waitForTimeout(1500);

const armed = page.locator('[data-testid="incognito-toggle"][aria-pressed="true"]');
check('the armed state is visible before the first message', await armed.isVisible());
check('and the drawer closed so the composer is reachable', (await page.locator('[aria-label="Collapse panel"]').count()) === 0);

await newChatInGroup();
await page.waitForURL(/\/chat\//, { timeout: 15000 }).catch(() => {});
await page.waitForTimeout(1000);

check('the chat route opens', page.url().includes('/chat/'), page.url());
const incognitoId = page.url().split('/chat/')[1] ?? '';
const activeChip = page.locator('[aria-label="End incognito chat"]');
check('the incognito state follows into the chat', await activeChip.isVisible());

const rows = await rowsOf(incognitoId);
check('and nothing from it reaches IndexedDB', incognitoId !== '' && rows === 0, `rows=${rows}`);

// --- ending it leaves no trace --------------------------------------------------
await activeChip.click();
await page.waitForTimeout(1500);
check(
	'ending it hides the state',
	(await page.locator('[aria-label="End incognito chat"]').count()) === 0
);
// deleteConversation closes the tab and falls back to the previous chat (or
// the start screen); either is fine, but the incognito chat must be gone.
check('and closes the incognito chat', !page.url().includes(incognitoId), page.url());
const left = await rowsOf(incognitoId);
check('no row appears afterwards either', left === 0, `rows=${left}`);

check('no uncaught page errors', errors.length === 0, errors.slice(0, 2).join(' | '));
console.log(`      refused: ${aborted.join(', ') || 'none'}`);
await browser.close();

const failed = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) console.log('FAILED:\n  ' + failed.map(([n]) => n).join('\n  '));
process.exit(failed.length ? 1 : 0);
