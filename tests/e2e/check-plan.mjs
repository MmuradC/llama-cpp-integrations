// End-to-end check of the task plan card (update_plan tool) against a RUNNING llama-server
// and a THROWAWAY panel backend (same setup as check-two-devices.mjs; fresh panel per run).
// The model is asked to plan a few steps and tick them off; the checks read the card in the
// DOM while it works: it must appear, step statuses must change over time, and it must
// disappear once everything is done.
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs CHROME=/path/to/chrome SHOT=/tmp/plan node tests/e2e/check-plan.mjs
import { pathToFileURL } from 'node:url';

const spec = process.env.PLAYWRIGHT ? pathToFileURL(process.env.PLAYWRIGHT).href : 'playwright';
const pw = await import(spec);
const { chromium } = pw.default ?? pw;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ok = true; const check = (n, v, d = '') => { ok &&= v; console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? ' - ' + d : ''}`); };
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, headless: true,
  args: ['--host-rules=MAP a.test:9010 127.0.0.1:9099, MAP a.test 127.0.0.1'] });
const page = await (await browser.newContext({ viewport: { width: 1100, height: 800 } })).newPage();
page.on('pageerror', (e) => console.log('pageerror', String(e).slice(0, 200)));
await page.goto('http://a.test:8080/'); await page.waitForSelector('[role="textbox"][aria-label="Type a message..."]', { timeout: 60000 });
await page.evaluate(() => localStorage.setItem('llama.permissionMode', 'auto'));
await fetch('http://127.0.0.1:9099/api/permission-mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'auto' }) }).catch(() => null);
await page.reload(); await page.waitForSelector('[role="textbox"][aria-label="Type a message..."]'); await sleep(1500);
const box = page.locator('[role="textbox"][aria-label="Type a message..."]');
await box.click();
const PROMPT = process.env.PROMPT || 'Three-step task. First call update_plan with exactly these steps: "Read the memory list", "Write one haiku", "Report back". Then do each step in order: call memory_list, write the haiku in plain text, then answer with one sentence. After EACH step call update_plan again with the whole list, marking finished steps completed and the next one in_progress.';
await box.fill(PROMPT);
await box.press('Enter');
const snaps = []; let shot = 0;
const read = () => page.evaluate(() => { const c = document.querySelector('[data-testid="plan-card"]'); if (!c) return null; return { steps: [...c.querySelectorAll('li')].map((l) => l.dataset.status + ':' + l.innerText.trim()), head: c.querySelector('button')?.innerText.replace(/\s+/g, ' '), act: document.querySelector('[data-testid="plan-activity"]')?.innerText.replace(/\s+/g, ' ') ?? null }; });
const t0 = Date.now();
while (Date.now() - t0 < 150000) {
  const s = await read(); const key = JSON.stringify(s);
  if (s && snaps.at(-1) !== key) { snaps.push(key); console.log('SNAP', key); if (process.env.SHOT && shot < 6) await page.screenshot({ path: `${process.env.SHOT}-${shot++}.png` }); }
  if (snaps.length >= 3 && !s) break;
  await sleep(700);
}
await sleep(3000);
const final = await read();
const all = snaps.map((x) => JSON.parse(x));
check('the plan card appeared', all.length > 0);
if (!process.env.PROMPT) check('it listed the three steps', all.some((s) => s.steps.length === 3 && /memory list/i.test(s.steps[0])), all[0]?.steps?.join(' | '));
check('a step was shown in progress', all.some((s) => s.steps.some((x) => x.startsWith('in_progress:'))));
check('a step was shown completed', all.some((s) => s.steps.some((x) => x.startsWith('completed:'))));
check('the card changed over time (statuses moved)', new Set(all.map((s) => s.steps.map((x) => x.split(':')[0]).join(','))).size >= 3, [...new Set(all.map((s) => s.steps.map((x) => x.split(':')[0]).join(',')))].join(' -> '));
check('a running line with elapsed time was shown', all.some((s) => s.act && /\d+s/.test(s.act)), all.find((s) => s.act)?.act);
check('the card is gone when everything is done', final === null, JSON.stringify(final));
await browser.close(); process.exit(ok ? 0 : 1);
