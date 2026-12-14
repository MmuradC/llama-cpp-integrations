// NOTE: STALE. It measures the right rail's 36px circles and a Projects "Ungrouped" group,
// both from an older design: the rail rows are 272px labelled rows now and the Projects
// section is gone (chats sort into the app's own Groups). Needs a rewrite against the
// current rail before it can pass; check-groups.mjs and check-incognito.mjs cover groups.
// Sidebar check for the two 2026-10-17 changes:
//   1. the collapsed right rail's top integrations button is a rail row now
//      (36px circle, same hover, same 40px rhythm as the icons below it);
//   2. the Projects section shows a visible "Ungrouped" group for chats with
//      no project, open by default, with a move menu.
//
// Runs the SCRATCH BUILD (copied from the server's /tmp/panel-verify-sidebar) by
// fulfilling the document and /_app assets from disk while every other request
// goes to the live origin, so /props and the panel are real but the browser
// executes the new bundle. Every non-GET to the panel is aborted. Project and
// conversation rows are seeded into this throwaway browser profile's
// IndexedDB; nothing about them reaches the server.
//
//   DIST=/path/to/ui/apps/chat/dist ORIGIN=http://127.0.0.1:8080 node tests/e2e/check-sidebar.mjs
//   SHOT=/tmp/sidebar.png paints the rail screenshot to that path.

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
const { chromium } = playwright;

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
	} catch {
		/* not built here: let the live origin answer */
	}

	return null;
}

// Fulfilling the document over CDP otherwise trips Chromium's local-network
// checks and every same-origin fetch fails with net::ERR_FAILED.
const browser = await chromium.launch({
	...(EXECUTABLE ? { executablePath: EXECUTABLE } : {}),
	args: ['--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessChecks']
});
const context = await browser.newContext({ viewport: { width: 1440, height: 950 } });
const page = await context.newPage();

const errors = [];
const aborted = [];
page.on('pageerror', (e) => errors.push(String(e)));

await page.route('**/*', (route) => {
	const req = route.request();
	const url = new URL(req.url());

	const local = localFileFor(url);
	if (local && req.method() === 'GET') return route.fulfill({ path: local });

	const isPanel = url.port === '9010' || (url.origin === ORIGIN && url.pathname.startsWith('/api/'));
	if (req.method() !== 'GET' && isPanel) {
		aborted.push(`${req.method()} ${url.pathname}`);
		return route.abort();
	}

	return route.continue();
});

const appReady = () =>
	page.locator('[aria-label="Expand panel"]').waitFor({ state: 'attached', timeout: 45000 });

// ------------------------------------------------------------ phase 1: boot --
// The app has to create its own Dexie database before it can be seeded: an
// empty version-1 database opened by hand would stop Dexie from ever declaring
// its stores.
await page.goto(ORIGIN, { waitUntil: 'load' });
await appReady();
await page.waitForTimeout(2500);

const seeded = await page.evaluate(async () => {
	const now = Date.now();

	function openDb(name, version, onUpgrade) {
		return new Promise((resolve, reject) => {
			const request = version ? indexedDB.open(name, version) : indexedDB.open(name);

			request.onupgradeneeded = () => onUpgrade?.(request.result);
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
	}

	// The panel's own database (plain IndexedDB, see projects/db.ts).
	const panel = await openDb('LlamaPanelProjects', 1, (db) => {
		if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
		if (!db.objectStoreNames.contains('assignments')) db.createObjectStore('assignments', { keyPath: 'convId' });
		if (!db.objectStoreNames.contains('proposals')) db.createObjectStore('proposals', { keyPath: 'id' });
	});

	await new Promise((resolve, reject) => {
		const tx = panel.transaction(['projects', 'assignments', 'proposals'], 'readwrite');

		tx.objectStore('projects').put({
			id: 'p1',
			name: 'Alpha',
			createdAt: now,
			lastModified: now,
			cwd: null,
			instructions: '',
			memories: [],
			model: null,
			permissionMode: null
		});
		tx.objectStore('assignments').put({ convId: 'seed-project-chat', projectId: 'p1', assignedAt: now });
		tx.oncomplete = () => {
			panel.close();
			resolve();
		};
		tx.onerror = () => reject(tx.error);
	});

	// The app's database must already exist; opening it without a version on a
	// missing database would create an empty v1 that blocks Dexie's upgrade.
	const dbs = await indexedDB.databases();
	if (!dbs.some((d) => d.name === 'LlamaUi')) return 'LlamaUi missing';

	const app = await openDb('LlamaUi', 0);
	const stores = [...app.objectStoreNames];

	await new Promise((resolve, reject) => {
		const tx = app.transaction('conversations', 'readwrite');
		const rows = [
			{ id: 'seed-project-chat', name: 'Project Chat', lastModified: now - 3000, currNode: null },
			{ id: 'seed-loose-a', name: 'Loose Chat One', lastModified: now - 2000, currNode: null },
			{ id: 'seed-loose-b', name: 'Loose Chat Two', lastModified: now - 1000, currNode: null }
		];

		for (const row of rows) tx.objectStore('conversations').put(row);
		tx.oncomplete = () => {
			app.close();
			resolve();
		};
		tx.onerror = () => reject(tx.error);
	});

	return `ok (${stores.join(',')})`;
});

check('the app database was seedable', seeded === 'ok (conversations,groups,messages)', seeded);

// ------------------------------------------------- phase 2: the seeded app --
await page.reload({ waitUntil: 'load' });
await appReady();
await page.waitForTimeout(2500);

// ------------------------------------------------------- 1. rail alignment --
// Scoped to the right aside: the left sidebar has its own "Models" action, and
// a document-wide locator silently measured that one instead of the rail's.
const rail = page
	.locator('aside')
	.filter({ has: page.locator('[aria-label="Expand panel"]') })
	.first();

const LABELS = ['Expand panel', 'Start an incognito chat', 'Providers', 'Data', 'Integrations'];
const boxes = {};
for (const label of LABELS) boxes[label] = await rail.locator(`[aria-label="${label}"]`).first().boundingBox();

const got = LABELS.map((l) => (boxes[l] ? `${l}:${boxes[l].width}x${boxes[l].height}@(${boxes[l].x.toFixed(1)},${boxes[l].y.toFixed(1)})` : `${l}:missing`));
check('all five rail buttons exist', LABELS.every((l) => boxes[l]), got.join(' '));

const widths = LABELS.map((l) => boxes[l]?.width ?? -1);
check('the integrations button is the same 36px circle as the rail icons', widths.every((w) => Math.abs(w - 36) < 0.75), widths.map((w) => w.toFixed(1)).join(' '));
const heights = LABELS.map((l) => boxes[l]?.height ?? -1);
check('and the same height', heights.every((h) => Math.abs(h - 36) < 0.75), heights.map((h) => h.toFixed(1)).join(' '));

const centers = LABELS.map((l) => boxes[l].x + boxes[l].width / 2);
const spread = Math.max(...centers) - Math.min(...centers);
check('every icon shares one vertical centre line', spread < 0.75, centers.map((c) => c.toFixed(2)).join(' '));

// The brand mark's own artwork: the button stays a 36px rail row, but the
// picture inside it is a third smaller than the 20px it was given before, so it
// no longer overpowers the stroked glyphs below.
const markBox = await rail.locator('[aria-label="Expand panel"] img').first().boundingBox();
check(
	'the integrations logo art is 14px, about a third under its old 20px',
	markBox && Math.abs(markBox.width - 14) < 0.75 && Math.abs(markBox.height - 14) < 0.75,
	markBox ? `${markBox.width.toFixed(1)}x${markBox.height.toFixed(1)}` : 'missing'
);

const tops = LABELS.map((l) => boxes[l].y);
const steps = tops.slice(1).map((t, i) => t - tops[i]);
// The mark is row 0 of the rail now, so its step to the first icon is the left
// strip's own logo-to-first-action step (36px logo + 8px gap = 44); every step
// below it is the plain 36 + 4px rhythm.
check('the mark sits one logo-plus-8px above the first icon', Math.abs(steps[0] - 44) < 1, steps.map((s) => s.toFixed(1)).join(' '));
check('and the icons below it keep the 36+4px rhythm', steps.slice(1).every((s) => Math.abs(s - 40) < 1), steps.slice(1).map((s) => s.toFixed(1)).join(' '));

// The two strips are one grid: collapse the left sidebar and compare row by row.
const collapseButton = page.locator('[aria-label="Collapse navigation"]').first();
if (await collapseButton.count()) await collapseButton.click();
await page.waitForTimeout(800);

const leftRail = page.locator('aside').first();
const PAIRS = [
	['Expand navigation', 'Expand panel'],
	['New chat', 'Incognito chat'],
	['Search', 'Providers'],
	['Models', 'Data'],
	['MCP', 'Models']
];
const leftYs = [];
for (const [label] of PAIRS) {
	const b = await leftRail.locator(`[aria-label="${label}"]`).first().boundingBox();
	leftYs.push(b ? +b.y.toFixed(1) : null);
}
const rightYs = PAIRS.map(([, label]) => +boxes[label].y.toFixed(1));
const deltas = leftYs.map((y, i) => (y === null ? null : +(y - rightYs[i]).toFixed(1)));
check(
	'both rails start at the same top',
	leftYs[0] !== null && Math.abs(leftYs[0] - rightYs[0]) < 0.75,
	`left ${leftYs[0]} right ${rightYs[0]}`
);
check(
	'every row lines up across the two rails',
	deltas.every((d) => d !== null && Math.abs(d) < 0.75),
	`left ${leftYs.join(',')} | right ${rightYs.join(',')} | deltas ${deltas.join(',')}`
);

// ------------------------------------------------- 2. Ungrouped in Projects --
await page.locator('[aria-label="Expand panel"]').click();
await page.waitForTimeout(1500);

// The expanded header is the left aside's, mirrored across the vertical axis:
// the collapse control takes the inner edge and the brand mark the outer one,
// on the same y as the left logo (16). With the left strip collapsed its logo
// stays at that corner, so it is still the reference line.
const rightAside = page
	.locator('aside')
	.filter({ has: page.locator('[aria-label="Collapse panel"]') })
	.first();
const leftLogoBox = await leftRail.locator('[aria-label="Expand navigation"]').first().boundingBox();
const collapseBox = await rightAside.locator('[aria-label="Collapse panel"]').first().boundingBox();
const expandedMarkBox = await rightAside.locator('img').first().boundingBox();
const viewport = page.viewportSize();

const markCenterX = expandedMarkBox.x + expandedMarkBox.width / 2;
const leftLogoCenterX = leftLogoBox.x + leftLogoBox.width / 2;
const expandedAsideBox = await rightAside.boundingBox();
const collapseCenterX = collapseBox.x + collapseBox.width / 2;
check(
	'the expanded panel swaps the header: collapse control inside, mark outside',
	collapseCenterX < markCenterX &&
		collapseCenterX - expandedAsideBox.x > 0 &&
		collapseCenterX - expandedAsideBox.x < 60 &&
		Math.abs(markCenterX - (viewport.width - leftLogoCenterX)) < 1,
	`collapse inset ${(collapseCenterX - expandedAsideBox.x).toFixed(1)} mark@${markCenterX.toFixed(1)} mirror-of-left@${(viewport.width - leftLogoCenterX).toFixed(1)}`
);
check(
	'and both logos share one y line',
	Math.abs(expandedMarkBox.y + expandedMarkBox.height / 2 - (leftLogoBox.y + leftLogoBox.height / 2)) < 0.75,
	`left ${(leftLogoBox.y + leftLogoBox.height / 2).toFixed(1)} right ${(expandedMarkBox.y + expandedMarkBox.height / 2).toFixed(1)}`
);

const incognitoBox = await rightAside.locator('[aria-label="Start an incognito chat"]').first().boundingBox();
check(
	'the first expanded row is on the left aside\'s first-action line',
	incognitoBox && Math.abs(incognitoBox.y - 60) < 0.75,
	incognitoBox ? `y=${incognitoBox.y.toFixed(1)}` : 'missing'
);

// The panel is navigation now: the Status readout (both servers) is gone, and
// the three section rows carry no figures - just glyph, name and chevron.
check(
	'no llama-server or sd-server rows remain',
	(await rightAside.getByText('llama-server', { exact: true }).count()) === 0 &&
		(await rightAside.getByText('sd-server', { exact: true }).count()) === 0
);
const rowText = {};
for (const label of ['Providers', 'Data', 'Models']) {
	rowText[label] = (await rightAside.getByRole('button', { name: label }).first().innerText()).trim();
}
check(
	'the section rows carry their name only, no figure',
	rowText.Providers === 'Providers' && rowText.Data === 'Data' && rowText.Models === 'Models',
	JSON.stringify(rowText)
);

// Mirrored rows start from the right edge: in the panel the glyph is the only
// icon in a section row (no chevron), and it sits against the right edge.
const providersRow = rightAside.getByRole('button', { name: 'Providers' }).first();
const providersGlyphs = providersRow.locator('svg');
const rowGlyph = await providersGlyphs.nth(0).boundingBox();
const incognitoGlyph = await rightAside
	.locator('[aria-label="Start an incognito chat"] svg')
	.first()
	.boundingBox();
check(
	'the section rows start from the right with no chevron',
	(await providersGlyphs.count()) === 1 && rowGlyph.x + rowGlyph.width > 1380,
	`${await providersGlyphs.count()} glyph(s), right edge ${(rowGlyph.x + rowGlyph.width).toFixed(1)}`
);
check(
	'the incognito row starts from the right too',
	incognitoGlyph.x + incognitoGlyph.width > 1380,
	`glyph right edge ${(incognitoGlyph.x + incognitoGlyph.width).toFixed(1)}`
);
const mirroredUngrouped = page.getByRole('button', { name: 'Ungrouped chats' });
const ungroupedChevron = await mirroredUngrouped.locator('svg').nth(0).boundingBox();
const ungroupedGlyph = await mirroredUngrouped.locator('svg').nth(1).boundingBox();
if (process.env.SHOT) {
	await page.locator('aside').filter({ has: page.getByRole('button', { name: 'Ungrouped chats' }) }).first()
		.screenshot({ path: process.env.SHOT });
}

check(
	'the projects rows are mirrored as well',
	ungroupedChevron.x > ungroupedGlyph.x,
	`chevron@${ungroupedChevron.x.toFixed(1)} glyph@${ungroupedGlyph.x.toFixed(1)}`
);

check('the expanded panel shows its Projects section', (await page.getByText('Projects', { exact: true }).count()) === 1);
const ungroupedHeader = page.getByRole('button', { name: 'Ungrouped chats' });
check('an Ungrouped group sits under the projects', (await ungroupedHeader.count()) === 1);
check('it carries the two ungrouped chats', (await ungroupedHeader.innerText()).replace(/\s+/g, ' ').includes('2'), (await ungroupedHeader.innerText()).replace(/\s+/g, ' '));
check('and it starts open', await page.getByText('Loose Chat One', { exact: true }).isVisible());
check('showing both loose chats', await page.getByText('Loose Chat Two', { exact: true }).isVisible());
check('the seeded project lists its own chat', (await page.getByRole('button', { name: 'Project Alpha' }).innerText()).includes('1'));

await ungroupedHeader.click();
await page.waitForTimeout(400);
check('collapsing it hides the chats', !(await page.getByText('Loose Chat One', { exact: true }).isVisible()));
await ungroupedHeader.click();
await page.waitForTimeout(400);
check('reopening shows them again', await page.getByText('Loose Chat One', { exact: true }).isVisible());

// Move a loose chat into the project: the row menu lists projects only.
const row = page.locator('div.group').filter({ hasText: 'Loose Chat One' }).first();
await row.hover();
await row.locator('[aria-label="Move chat"]').click();
await page.getByRole('menuitem', { name: 'Alpha' }).click();
await page.waitForTimeout(800);

check(
	'filing a chat moves it out of Ungrouped',
	(await ungroupedHeader.innerText()).replace(/\s+/g, ' ').includes('1'),
	(await ungroupedHeader.innerText()).replace(/\s+/g, ' ')
);
check('and into the project\'s count', (await page.getByRole('button', { name: 'Project Alpha' }).innerText()).includes('2'));

await page.getByRole('button', { name: 'Project Alpha' }).click();
await page.waitForTimeout(400);
check('the moved chat is listed under that project', await page.getByText('Loose Chat One', { exact: true }).isVisible());

// -------------------------------------------------------------------- done --
check('no uncaught page errors', errors.length === 0, errors.slice(0, 2).join(' | '));
console.log(`      panel writes refused: ${aborted.length ? aborted.join(', ') : 'none'}`);

await browser.close();

const failed = results.filter(([, ok]) => !ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) console.log('FAILED:\n  ' + failed.map(([n]) => n).join('\n  '));
process.exit(failed.length ? 1 : 0);
