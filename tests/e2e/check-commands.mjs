// End-to-end check of the /undo and /tools slash commands against a RUNNING
// llama-server and a THROWAWAY panel backend (same setup as check-two-devices.mjs).
// It runs on the llama-server host because it reads /tmp/cmd-e2e-*.txt directly:
// the model is asked to write a file twice, /undo must bring back the first version,
// and /tools profiles must change both the stored policy and the tools the next
// request carries. Use a FRESH throwaway panel for each run (a reused store hands
// old chats to the new browser).
//
//   PLAYWRIGHT=/path/to/playwright/index.mjs CHROME=/path/to/chrome node tests/e2e/check-commands.mjs
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const spec = process.env.PLAYWRIGHT ? pathToFileURL(process.env.PLAYWRIGHT).href : 'playwright';
const pw = await import(spec);
const { chromium } = pw.default ?? pw;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rd = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return '<missing>'; } };
const RUN = Math.random().toString(36).slice(2, 6);
let ok = true; const check = (n, v, d = '') => { ok &&= v; console.log(`${v ? 'PASS' : 'FAIL'}  ${n}${d ? ' - ' + d : ''}`); };
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined, headless: true,
  args: ['--host-rules=MAP a.test:9010 127.0.0.1:9099, MAP a.test 127.0.0.1'] });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
page.on('pageerror', (e) => console.log('pageerror', String(e).slice(0, 200)));
const open = async () => { await page.goto('http://a.test:8080/'); await page.waitForSelector('[role="textbox"][aria-label="Type a message..."]', { timeout: 60000 }); await sleep(2000); };
const idb = () => page.evaluate(() => new Promise((res) => { const q = indexedDB.open('LlamaUi'); q.onsuccess = () => { const db = q.result; const o = {}; const tx = db.transaction(['conversations', 'messages'], 'readonly');
  tx.objectStore('conversations').getAll().onsuccess = (e) => { o.c = e.target.result; }; tx.objectStore('messages').getAll().onsuccess = (e) => { o.m = e.target.result; }; tx.oncomplete = () => { db.close(); res(o); }; }; }));
const box = () => page.locator('[role="textbox"][aria-label="Type a message..."]');
const send = async (t) => { await box().click(); await box().fill(t); await box().press('Enter'); };
const waitFor = async (fn, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(400); } return null; };
const toasts = () => page.evaluate(() => [...document.querySelectorAll('[data-sonner-toast]')].map((t) => t.innerText.replace(/\s+/g, ' ')));
const command = async (text) => { await box().click(); await box().fill(text); await sleep(600); await box().press('Enter'); await sleep(2500); };
const latestConv = async () => (await idb()).c.sort((a, b) => b.lastModified - a.lastModified)[0];

await page.addInitScript(() => localStorage.setItem('llama.permissionMode', 'auto'));
await fetch('http://127.0.0.1:9099/api/permission-mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'auto' }) }).catch(() => null);
await open();

// make the model edit a file twice
const file = `/tmp/cmd-e2e-${RUN}.txt`;
await send(`Use write_file to write "one" to ${file}. Then use write_file to write "two" to the same file. Then reply with one word: done.`);
let r = await waitFor(async () => { const d = await idb(); return d.m.filter((m) => m.role === 'tool').length >= 2 && /done/i.test(d.m.filter((m) => m.role === 'assistant').map((m) => m.content).join(' ')) && d; }, 150000);
check('the model edited the file twice', !!r && rd(file) === 'two', r ? rd(file) : 'no');
if (!r || rd(file) !== 'two') { const d = await idb(); console.log('DEBUG', JSON.stringify(d.m.map((m) => [m.role, (m.content || '').slice(0, 140), (m.toolCalls || '').slice(0, 160)]))); }
await sleep(3000);

// /undo goes back one edit
await command('/undo');
const t1 = (await toasts()).join(' | ');
check('/undo restored the previous version', rd(file) === 'one', `${rd(file)} - toast: ${t1.slice(0, 120)}`);
await command('/undo list');
const t2 = (await toasts()).join(' | ');
check('/undo list shows the backups', /Backups of/.test(t2), t2.slice(0, 160));

// /tools
await command('/tools');
const t3 = (await toasts()).join(' | ');
check('/tools reports the tool count and token cost', /tools on/.test(t3) && /tokens per request/.test(t3), t3.slice(0, 220));
const tokensOf = (t) => Number((t.match(/about ([\d,]+) tokens/) || [])[1]?.replace(/,/g, '') || 0);
const full = tokensOf(t3);
await command('/tools core');
let conv = await latestConv();
check('/tools core stored the policy on the chat', (conv.disabledToolCategories || []).includes('mcp'), JSON.stringify(conv.disabledToolCategories));
const t4 = (await toasts()).join(' | ');
check('core uses far fewer tokens than the full set', tokensOf(t4) > 0 && tokensOf(t4) < full, `full=${full} core=${tokensOf(t4)}`);
await command('/tools off');
conv = await latestConv();
check('/tools off disables every category', ['server', 'browser', 'mcp', 'custom'].every((c) => (conv.disabledToolCategories || []).includes(c)));
await command('/tools full');
conv = await latestConv();
check('/tools full clears the policy', !(conv.disabledToolCategories || []).length && !(conv.disabledTools || []).length);
await command('/tools only files');
conv = await latestConv();
const t5 = (await toasts()).join(' | ');
check('/tools only <server> keeps just that MCP server', (conv.disabledTools || []).some((k) => k.startsWith('mcp:')) && !(conv.disabledTools || []).includes('mcp:files'), JSON.stringify(conv.disabledTools).slice(0, 120));
await command('/tools nonsense');
check('an unknown profile is rejected', /Unknown tool profile/.test((await toasts()).join(' ')));

// the policy really changes what the next request carries
await command('/tools chat');
let body = null;
page.on('request', (rq) => { if (rq.url().includes('/v1/chat/completions')) { try { body = JSON.parse(rq.postData()); } catch {} } });
await send('Reply with exactly: pong');
await waitFor(async () => body, 60000);
const names = (body?.tools || []).map((t) => t.function.name);
check('the next request carries only the panel and browser tools', names.length > 0 && names.every((n) => !['read_file', 'write_file', 'exec_shell_command'].includes(n)) && names.includes('memory_save'), names.join(','));

fs.rmSync(file, { force: true });
await browser.close(); process.exit(ok ? 0 : 1);
