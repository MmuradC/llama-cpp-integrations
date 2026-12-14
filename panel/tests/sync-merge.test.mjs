#!/usr/bin/env node
/**
 * Unit tests for the merge rules (panel/frontend/sync/merge.ts).
 *
 * These are the decisions that broke twice - a destructive replace ate real
 * messages, then dangling parents made the app fail with "Parent message <id>
 * not found". They are pure functions, so they can be tested without a browser,
 * an IndexedDB or the app: merge.ts is bundled with the esbuild that ships with
 * vite and imported directly.
 *
 * Run: node panel/tests/sync-merge.test.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('../../ui/apps/chat', import.meta.url).pathname;
const mergePath = new URL('../../panel/frontend/sync/merge.ts', import.meta.url).pathname;
const out = join(mkdtempSync(join(tmpdir(), 'merge-')), 'merge.mjs');
const esbuild = join(root, 'node_modules/.bin/esbuild');

execFileSync(esbuild, [mergePath, '--bundle', '--format=esm', `--outfile=${out}`], { cwd: root, stdio: 'pipe' });

const { incomingWins, planBatches, reachableMessages } = await import(out);

let failures = 0;
const check = (name, ok, detail = '') => {
	console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' - ' + detail : ''}`);
	if (!ok) failures++;
};

// -- incomingWins ------------------------------------------------------------
check('a new chat always wins', incomingWins(undefined, 100));
check('the newer incoming one wins', incomingWins(100, 101));
check('an equal timestamp keeps the local one', !incomingWins(100, 100));
check('eski gelen kaybeder', !incomingWins(100, 99));
check('a missing lastModified counts as 0', incomingWins(0, undefined) === false);

// -- reachableMessages ------------------------------------------------------
const ids = (...list) => new Set(list);

let r = reachableMessages([{ id: 'a', parent: null }, { id: 'b', parent: 'a' }], ids());
check('a root + child chain is accepted', r.insertable.length === 2 && r.skipped === 0);

r = reachableMessages([{ id: 'b', parent: 'missing' }], ids());
check('a message without a parent is skipped', r.insertable.length === 0 && r.skipped === 1);

r = reachableMessages([{ id: 'b', parent: 'local-parent' }], ids('local-parent'));
check('yerelde var olan parent kabul edilir', r.insertable.length === 1 && r.skipped === 0);

r = reachableMessages([{ id: 'x', parent: 'y' }, { id: 'y', parent: 'z' }, { id: 'z', parent: null }], ids());
check('a chain arriving in bulk resolves (order does not matter)', r.insertable.length === 3 && r.skipped === 0);

r = reachableMessages([{ id: 'a', parent: 'b' }, { id: 'b', parent: 'a' }], ids());
check('a cycle is skipped (no endless loop)', r.insertable.length === 0 && r.skipped === 2);

r = reachableMessages([{ id: 'a', parent: null }, { id: 'b', parent: 'a' }, { id: 'c', parent: 'nope' }], ids());
check('with partial damage the intact ones go in', r.insertable.length === 2 && r.skipped === 1);

// -- planBatches ------------------------------------------------------------
const small = Array.from({ length: 10 }, (_, i) => ({ id: String(i), size: 1 }));
check('the count limit applies', planBatches(small, (i) => i.size, 1e9, 4).length === 3);

const mixed = [{ id: 'a', size: 4 }, { id: 'b', size: 4 }, { id: 'c', size: 4 }];
check('the byte budget applies', planBatches(mixed, (i) => i.size, 8, 99).length === 2);

const huge = [{ id: 'huge', size: 100 }, { id: 'x', size: 1 }];
const b = planBatches(huge, (i) => i.size, 8, 99);
check('one huge item travels in its own batch', b.length === 2 && b[0][0].id === 'huge');

console.log(failures === 0 ? '\nALL CHECKS PASSED\n' : `\n${failures} CHECK(S) FAILED\n`);
process.exit(failures === 0 ? 0 : 1);
