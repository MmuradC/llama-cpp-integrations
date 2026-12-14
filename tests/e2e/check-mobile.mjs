// Phone check: the integration mark must step aside while the llama.cpp
// sidebar drawer is open, and come back when it closes.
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

await page.route('**/*', (route) => {
	const req = route.request();
	const url = new URL(req.url());
	const local = localFileFor(url);
	if (local && req.method() === 'GET') return route.fulfill({ path: local });
	const isPanel = url.port === '9010' || (url.origin === ORIGIN && url.pathname.startsWith('/api/'));
	if (req.method() !== 'GET' && isPanel) return route.abort();
	return route.continue();
});

await page.goto(ORIGIN, { waitUntil: 'load' });
const mark = page.locator('[aria-label="Expand panel"]');
await mark.waitFor({ state: 'attached', timeout: 45000 });
await page.waitForTimeout(2500);

check('the integration mark shows on the phone start screen', await mark.isVisible());

// Expanded, the usage dashboard is the drawer's first block, above Incognito.
await mark.click();
await page.waitForTimeout(2000);
const usage = page.getByText('Usage', { exact: true }).first();
const incognitoRow = page.locator('[aria-label="Start an incognito chat"]').first();
const usageBox = await usage.boundingBox();
const incognitoBox = await incognitoRow.boundingBox();
check(
	'the Usage panel leads the expanded drawer on a phone',
	!!usageBox && !!incognitoBox && usageBox.y < incognitoBox.y,
	usageBox && incognitoBox ? `usage y=${usageBox.y.toFixed(1)} incognito y=${incognitoBox.y.toFixed(1)}` : 'missing'
);
await page.locator('[aria-label="Collapse panel"]').click();
await page.waitForTimeout(1000);

// An armed incognito chat must be visible outside the drawer (which is exactly
// its collapsed state while typing) and cancellable from there.
await mark.click();
await page.waitForTimeout(1200);
await page.locator('[aria-label="Start an incognito chat"]').click();
await page.waitForTimeout(1500);

// on the start screen the greeting's own switch says it
const cancelChip = page.locator('[data-testid="incognito-toggle"][aria-pressed="true"]');
check('an armed incognito chat announces itself outside the panel', await cancelChip.isVisible());

const chipBox = await cancelChip.boundingBox();
const formTop = await page.evaluate(
	() => document.querySelector('form')?.getBoundingClientRect().top ?? 0
);
check(
	'its chip sits above the composer',
	!!chipBox && chipBox.y + chipBox.height <= formTop,
	chipBox ? `chip bottom ${(chipBox.y + chipBox.height).toFixed(0)} form top ${formTop.toFixed(0)}` : 'missing'
);
check(
	'starting it closes the right drawer so the composer is reachable',
	(await page.locator('[aria-label="Collapse panel"]').count()) === 0
);

// The drawer's own row carries the same state, so expanding the panel does not
// go back to offering "Incognito chat" as if nothing were armed.
await mark.click();
await page.waitForTimeout(1200);
const armedRow = page.locator('[aria-label="Cancel incognito chat"]');
check('the drawer row names the armed state', await armedRow.isVisible());
// The badge is the row's sibling, not inside the button, so read the row.
const armedRowText = (await armedRow.locator('xpath=..').innerText()).replace(/\s+/g, ' ');
check(
	'and says the chat is not saved',
	armedRowText.includes('Cancel incognito chat') && armedRowText.includes('not saved'),
	armedRowText
);
await armedRow.click();
await page.waitForTimeout(800);
check(
	'cancelling clears the state everywhere',
	(await page.locator('[aria-label="Cancel incognito chat"]').count()) === 0 &&
		(await page.locator('[aria-label="Start an incognito chat"]').count()) === 1
);
await page.locator('[aria-label="Collapse panel"]').click();
await page.waitForTimeout(800);

// Picking a section is navigation: on a phone the drawer is a full-screen
// sheet, so it has to close and show the page it just opened.
await mark.click();
await page.waitForTimeout(1200);
await page.getByRole('button', { name: 'Providers' }).first().click();
await page.waitForTimeout(1500);
check(
	'choosing a section navigates to its page',
	page.url().includes('#/panel/providers'),
	page.url()
);
check(
	'and the right drawer closes so that page is visible',
	(await page.locator('[aria-label="Collapse panel"]').count()) === 0 &&
		(await page.locator('[aria-label="Expand panel"]').first().isVisible())
);

const sidebarToggle = page.locator('[aria-label="Expand navigation"]').first();
check('the llama.cpp sidebar button is present', (await sidebarToggle.count()) === 1);

await sidebarToggle.click();
await page.waitForTimeout(1000);
check(
	'the integration mark disappears while the sidebar drawer is open',
	(await page.locator('[aria-label="Expand panel"]').count()) === 0
);

const close = page.locator('[aria-label="Collapse navigation"]').first();
check('the sidebar drawer shows its close control', (await close.count()) === 1);
await close.click();
await page.waitForTimeout(1000);
check(
	'and the integration mark returns when the drawer closes',
	await page.locator('[aria-label="Expand panel"]').first().isVisible()
);

check('no uncaught page errors', errors.length === 0, errors.slice(0, 2).join(' | '));
await browser.close();

const failed = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) console.log('FAILED:\n  ' + failed.map(([n]) => n).join('\n  '));
process.exit(failed.length ? 1 : 0);
