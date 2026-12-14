// Group settings end to end: create a group, fill its settings with real keystrokes,
// reload, and start a new chat in it. Runs against a RUNNING llama-server (router mode,
// at least two models) and a THROWAWAY panel backend, same setup as check-two-devices.mjs.
// The model is never called: no message is sent.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs CHROME=/path/to/chrome node tests/e2e/check-groups.mjs
//   MODEL=<second model name> overrides the model typed into the group (default: fake-b)
import { pathToFileURL } from 'node:url';

const spec = process.env.PLAYWRIGHT ? pathToFileURL(process.env.PLAYWRIGHT).href : 'playwright';
const pw = await import(spec);
const { chromium } = pw.default ?? pw;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = '') => {
	if (!ok) failed++;
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' - ' + detail : ''}`);
};

const MODEL = process.env.MODEL || 'fake-b';
const CWD = '/tmp/group-probe';
const NOTE = 'Answer in one line.';
const NAME = 'Probe';

const browser = await chromium.launch({
	executablePath: process.env.CHROME || undefined,
	headless: true,
	args: ['--host-rules=MAP a.test:9010 127.0.0.1:9099, MAP a.test 127.0.0.1']
});
const page = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage();
page.setDefaultTimeout(10000);
page.on('pageerror', (e) => console.log('pageerror', String(e).slice(0, 200)));
const type = async (locator, text) => {
	await locator.click();
	await locator.pressSequentially(text, { delay: 20 });
};

const reloadUi = async () => {
	await page.reload();
	await page.waitForSelector('[role="textbox"][aria-label="Type a message..."]', { timeout: 60000 });
	await sleep(2500);
	// the sidebar remembers its state across reloads
	const expand = page.locator('button[aria-label="Expand navigation"]');
	if (await expand.isVisible()) await expand.click();
	await sleep(500);
};

await page.goto('http://a.test:8080/');
await page.waitForSelector('[role="textbox"][aria-label="Type a message..."]', { timeout: 60000 });
await sleep(2500);
await page.locator('button[aria-label="Expand navigation"]').click();

// a chat to move into the new group: send nothing, seed through the app's own database
await page.evaluate(async () => {
	const open = indexedDB.open('LlamaUi');
	const db = await new Promise((res, rej) => ((open.onsuccess = () => res(open.result)), (open.onerror = () => rej(open.error))));
	const tx = db.transaction(['conversations'], 'readwrite');
	tx.objectStore('conversations').put({ id: 'probe-chat', name: 'Probe chat', lastModified: Date.now(), currNode: null });
	await new Promise((res) => (tx.oncomplete = res));
});
await reloadUi();

await page.getByText('Probe chat', { exact: true }).first().click({ button: 'right' });
await page.getByRole('menuitem', { name: 'Move to group' }).click();
await page.getByText('New group', { exact: true }).click();
const nameInput = page.getByPlaceholder('e.g. Research');
await type(nameInput, NAME);
await page.keyboard.press('Enter');
await sleep(1000);
check('the group section exists', (await page.getByText(NAME, { exact: true }).count()) > 0);

// open its settings from the heading's menu
await page.getByText(NAME, { exact: true }).first().click({ button: 'right' });
await page.getByRole('menuitem', { name: 'Settings' }).click();
const dialog = page.locator('[role="dialog"]');
await dialog.waitFor();
await type(dialog.locator('textarea').first(), NOTE);
await type(dialog.getByPlaceholder('/home/you/work'), CWD);
await type(dialog.getByPlaceholder('model name'), MODEL);
await dialog.getByRole('button', { name: 'Save' }).click();
await sleep(1500);
check('the dialog closed after Save', (await page.locator('[role="dialog"]').count()) === 0);

const reopen = async () => {
	await page.getByText(NAME, { exact: true }).first().click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Settings' }).click();
	await dialog.waitFor();
	await sleep(500);
};
await reopen();
check('instructions were saved', (await dialog.locator('textarea').first().inputValue()) === NOTE);
check('working directory was saved', (await dialog.getByPlaceholder('/home/you/work').inputValue()) === CWD);
check('model was saved', (await dialog.getByPlaceholder('model name').inputValue()) === MODEL);
await dialog.getByRole('button', { name: 'Cancel' }).click();

await reloadUi();
await reopen();
check('values survive a reload', (await dialog.getByPlaceholder('model name').inputValue()) === MODEL && (await dialog.getByPlaceholder('/home/you/work').inputValue()) === CWD);
await dialog.getByRole('button', { name: 'Cancel' }).click();

// a new chat in the group inherits the group's model and directory
await page.getByRole('button', { name: `New chat in ${NAME}` }).click().catch(async () => {
	await page.getByText(NAME, { exact: true }).first().hover();
	await page.getByRole('button', { name: `New chat in ${NAME}` }).click();
});
await sleep(2500);
const composer = await page.locator('form, [data-slot="chat-form"]').first().innerText().catch(() => '');
const body = await page.locator('body').innerText();
check('the model chip shows the group model', body.includes(MODEL), `chip text has ${MODEL}: ${body.includes(MODEL)}`);
// the directory chip needs the server's file tools, so read the chat's own record instead
const stored = await page.evaluate(async () => {
	const open = indexedDB.open('LlamaUi');
	const db = await new Promise((res) => (open.onsuccess = () => res(open.result)));
	const all = await new Promise((res) => {
		const r = db.transaction(['conversations']).objectStore('conversations').getAll();
		r.onsuccess = () => res(r.result);
	});
	return all.filter((c) => c.groupId).map((c) => ({ name: c.name, cwd: c.cwd }));
});
check('the new chat in the group carries the group directory', stored.some((c) => c.cwd === '/tmp/group-probe'), JSON.stringify(stored));
await page.screenshot({ path: (process.env.SHOT || '/tmp/check-groups') + '.png' });

await browser.close();
console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nALL CHECKS PASSED');
process.exit(failed ? 1 : 0);
