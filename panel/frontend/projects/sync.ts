/** Keeps group settings the same on every device. Local writes go to an outbox that survives reloads; a sync sends it and applies what other devices changed. It runs after a local change, when the tab becomes visible and every few seconds while visible. An unreachable panel only delays it. */
import { PANEL_ORIGIN } from '../panel-origin';
import { onLocalWrite, remoteDb, loadAll } from './db';

const URL_SYNC = `${PANEL_ORIGIN}/api/projects/sync`;
const OUTBOX_KEY = 'llamaPanel.projects.outbox';
const CURSOR_KEY = 'llamaPanel.projects.cursor';
const POLL_MS = 10_000;
const DEBOUNCE_MS = 300;

export interface SyncChange {
	store: string;
	id: string;
	at: number;
	value: Record<string, unknown> | null;
}

type Outbox = Record<string, SyncChange>;

let outbox: Outbox = {};
let running: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let started = false;
let contacted = false;
let applied: () => void | Promise<void> = () => {};

function readJson<T>(key: string, fallback: T): T {
	try {
		return JSON.parse(localStorage.getItem(key) ?? '') as T;
	} catch {
		return fallback;
	}
}

function saveOutbox(): void {
	try {
		localStorage.setItem(OUTBOX_KEY, JSON.stringify(outbox));
	} catch {
		// full or unavailable: the change still goes out while this tab lives
	}
}

function queue(change: SyncChange): void {
	outbox[`${change.store}:${change.id}`] = change;
}

/** Everything this browser has, for the first contact with a panel. */
async function queueEverything(): Promise<void> {
	const { projects, proposals } = await loadAll();
	const add = (store: string, id: string, at: number, value: object) =>
		queue({ at, id, store, value: value as Record<string, unknown> });

	for (const p of projects) add('projects', p.id, p.lastModified, p);
	for (const p of proposals) add('proposals', p.id, p.createdAt, p);

	saveOutbox();
}

async function exchange(): Promise<void> {
	const cursor = readJson<{ epoch: string; rev: number } | null>(CURSOR_KEY, null);

	if (!cursor) await queueEverything();

	const sent = Object.entries(outbox);
	const res = await fetch(URL_SYNC, {
		body: JSON.stringify({ changes: sent.map(([, change]) => change), since: cursor?.rev ?? 0 }),
		headers: { 'Content-Type': 'application/json' },
		method: 'POST',
		signal: AbortSignal.timeout(20_000)
	});

	if (!res.ok) throw new Error(`projects sync: HTTP ${res.status}`);

	const reply = (await res.json()) as { epoch: string; rev: number; changes: SyncChange[] };

	// only what was sent leaves the outbox; a newer write made meanwhile stays
	for (const [key, change] of sent) {
		if (outbox[key] === change) delete outbox[key];
	}

	saveOutbox();

	// a new store on the panel's side: send everything again next round
	if (cursor && cursor.epoch !== reply.epoch) {
		localStorage.removeItem(CURSOR_KEY);
		schedule();

		return;
	}

	let changed = false;

	for (const change of reply.changes) {
		const mine = outbox[`${change.store}:${change.id}`];

		// a local change not sent yet and made later wins
		if (mine && mine.at > change.at) continue;

		changed = (await remoteDb.apply(change.store, change.id, change.value)) || changed;
	}

	localStorage.setItem(CURSOR_KEY, JSON.stringify({ epoch: reply.epoch, rev: reply.rev }));

	// the first exchange also reports, so groups can reconcile once the panel's records are in
	if (changed || !contacted) {
		contacted = true;
		await applied();
	}
}

export function syncNow(): Promise<void> {
	running ??= exchange()
		.catch((error) => console.warn('[projects] sync failed (will retry):', error))
		.finally(() => {
			running = null;
		});

	return running;
}

function schedule(): void {
	clearTimeout(timer);
	timer = setTimeout(() => {
		// a sync already under way did not carry this change: run once more after it
		void (running ?? Promise.resolve()).then(syncNow);
	}, DEBOUNCE_MS);
}

/** `onRemoteChange` is called after records from another device were written. */
export function startProjectsSync(onRemoteChange: () => void | Promise<void>): void {
	if (started) return;

	started = true;
	applied = onRemoteChange;
	outbox = readJson<Outbox>(OUTBOX_KEY, {});

	onLocalWrite((store, id, value) => {
		queue({ at: Date.now(), id, store, value });
		saveOutbox();
		schedule();
	});

	const visible = () => document.visibilityState === 'visible';

	document.addEventListener('visibilitychange', () => {
		if (visible()) void syncNow();
	});
	setInterval(() => {
		if (visible()) void syncNow();
	}, POLL_MS);
	void syncNow();
}
