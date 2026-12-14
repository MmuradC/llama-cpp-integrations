<script lang="ts">
	// The engine of the shared store: register this device, heartbeat, consume the live feed, apply what arrives, and hold the chat lock. Mounted from RightBar, so nothing in llama.cpp's tree needs to know.
	import { Button } from '@ggml-org/llama-ui/ui/button';
	import { page } from '$app/state';
	import { lockStore } from './lock.svelte';
	import { applySnapshot, type Snapshot } from './apply';
	import { connectEvents, getJson, postJson } from './net';
	import { buildLabel, deviceId, deviceName, platformLabel } from './device';
	import { devicesStore } from './devices.svelte';
	import { installWriteThrough, pushConversation } from './writeThrough';
	import { projectsStore } from '../projects/store.svelte';
	import { groupsStore } from '#lib/stores/index.ts';

	const HEARTBEAT_MS = 15_000;
	const MIGRATED_KEY = 'llama-cpp-integrations.store.migrated';
	const REV_KEY = 'llama-cpp-integrations.store.rev';

	let unsubscribe: (() => void) | undefined;
	let beat: ReturnType<typeof setInterval> | undefined;
	let lastRev = Number(localStorage.getItem(REV_KEY) ?? 0);
	let activeChat: string | null = null;
	let activeModel: string | null = null;
	let started = false;
	let lastPullError: string | null = null;
	let pullTimer: ReturnType<typeof setTimeout> | undefined;

	/** Who this tab is talking to, for the banner's text. */
	const holderName = $derived(
		devicesStore.devices.find((device) => device.id === lockStore.heldBy)?.name
			?? lockStore.heldBy
			?? 'another device'
	);

	async function readActive(): Promise<void> {
		try {
			const conversations = await import('#lib/stores/conversations/index.svelte.ts');
			const models = await import('#lib/stores/models/index.svelte.ts');

			activeChat = conversations.conversationsStore.activeConversation?.id ?? null;
			activeModel = models.modelsStore.selectedModelName ?? null;
		} catch {
			// the app is not up yet; the next heartbeat will read it
		}
	}

	async function register(): Promise<void> {
		await readActive();
		await postJson('/device', {
			chat: activeChat,
			id: deviceId(),
			model: activeModel,
			name: deviceName(),
			platform: platformLabel(),
			rev: Number(localStorage.getItem(REV_KEY) ?? 0)
		});
		void devicesStore.refresh();
	}

	/** Send a client-side failure to the panel. Otherwise a broken pull is invisible from the server: the device keeps heartbeating while the browser silently stops updating. The reporter must never throw; it is the last evidence. */
	async function report(where: string, error: unknown): Promise<void> {
		try {
			await postJson('/client-log', {
				device: deviceName(),
				message: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
				where
			});
		} catch {
			/* never let the reporter break the sync */
		}
	}

	async function pull(): Promise<void> {
		try {
			await pullOnce();
		} catch (error) {
			// a pull that dies leaves lastRev untouched, so this repeats every
			// cycle: report once per distinct message rather than every 15s.
			const key = String(error);

			if (key !== lastPullError) {
				lastPullError = key;
				void report('pull', error);
				console.warn('[store] pull failed:', error);
			}
		}
	}

	async function pullOnce(): Promise<void> {
		// The snapshot is paged by size: keep asking until the server says nothing is left (bounded, so a pathological store cannot spin forever).
		// `since` stays fixed for the round and `after` walks the list: the server filters on `since`, so advancing it between pages hid rows of chats not yet served. The cursor is saved only when the round is complete.
		let since = lastRev;
		let after = '';

		for (let round = 0; round < 200; round++) {
			const snapshot = await getJson<Snapshot>(
				`/snapshot?since=${since}&device=${encodeURIComponent(deviceId())}${
					after ? `&after=${encodeURIComponent(after)}` : ''
				}`
			);

			// The store's revision can go backwards: a reset or restore from an older copy restarts it at zero. A device with the old high-water mark would ask for "changes since 1039" and get an empty delta forever. Detect the backwards step and resync from scratch.
			if ((snapshot.server_rev ?? 0) < since) {
				since = 0;
				after = '';
				lastRev = 0;
				localStorage.setItem(REV_KEY, '0');
				continue;
			}

			if (snapshot.conversations?.length || Object.keys(snapshot.deleted ?? {}).length) {
				await applySnapshot(snapshot);
			}

			for (const [chat, holder] of Object.entries(snapshot.locks ?? {})) {
				lockStore.noteRemoteHolder(chat, holder as string | null);
			}

			if (!snapshot.has_more) {
				lastRev = snapshot.rev ?? lastRev;
				localStorage.setItem(REV_KEY, String(lastRev));

				break;
			}

			after = snapshot.next_after ?? '';
		}
	}

	/** One-time upload of what this browser already had. Every device runs it once, so histories that lived only here reach the store; the server unions messages, so two devices uploading the same chat lose nothing. */
	async function migrateOnce(): Promise<void> {
		if (localStorage.getItem(MIGRATED_KEY) === '1') return;

		try {
			const archive = await import('../sync/archive');
			const { conversations, messages } = await archive.collectChanged(0);

			// An empty database must not mark the migration done: a browser with no history yet would never upload the chats it creates later (how a seeded profile ended up with rev 0).
			if (conversations.length === 0) return;

			const byConv = new Map<string, typeof messages>();

			for (const message of messages) {
				byConv.set(message.convId, [...(byConv.get(message.convId) ?? []), message]);
			}

			for (let index = 0; index < conversations.length; index += 5) {
				const batch = conversations.slice(index, index + 5);
				const ops = batch.map((conversation) => ({
					chat: conversation.id,
					conversation,
					kind: 'conversation',
					messages: byConv.get(conversation.id) ?? []
				}));

				await postJson('/mutations', { device: deviceId(), ops });
			}

			localStorage.setItem(MIGRATED_KEY, '1');
			console.warn(`[store] migrated ${conversations.length} local conversation(s)`);
		} catch (error) {
			console.warn('[store] migration failed (will retry next start):', error);
		}
	}

	async function cycle(): Promise<void> {
		await readActive();

		if (activeChat !== lockStore.chatId) await lockStore.enter(activeChat);

		const beat = await postJson<{ shells?: string[] }>('/device', {
			build: buildLabel(),
			chat: activeChat,
			id: deviceId(),
			model: activeModel,
			name: deviceName(),
			platform: platformLabel(),
			rev: Number(localStorage.getItem(REV_KEY) ?? 0)
		}).catch((error) => {
			void report('cycle', error);

			return null;
		});

		// Chats that reached the store as shells (row, no messages). The device holding the messages believes it synced past them, so its rev cursor never offers them; it pushes them unprompted. pushConversation() no-ops for chats this device lacks.
		for (const shell of beat?.data?.shells ?? []) {
			void pushConversation(String(shell)).catch((error) => void report('shell-repush', error));
		}
	}

	/** Read-only mode must actually stop input, not just warn about it. */
	function block(event: Event): void {
		if (!lockStore.readOnly) return;

		const target = event.target as HTMLElement | null;

		if (target?.closest('form')) {
			event.preventDefault();
			event.stopPropagation();
		}
	}

	/** The lock follows the route, not the heartbeat: opening a chat claims it at once, otherwise the other device keeps typing for up to ~15 s with no banner and no "Take over". */
	$effect(() => {
		const hash = page.url.hash;
		const match = hash.match(/#\/chat\/([^/?]+)/);

		void lockStore.enter(match ? decodeURIComponent(match[1]) : null);
	});

	// a group made, renamed or deleted here is recorded (and shared) after the change
	$effect(() => {
		void groupsStore.groups.map((group) => `${group.id}:${group.name}`).join('|');
		void projectsStore.reconcileGroups();
	});

	$effect(() => {
		if (started) return;

		started = true;
		installWriteThrough();
		// group settings sync from the start, not only once a group's Settings is opened
		void projectsStore.initialize();
		void (async () => {
			// a panel that is down at page load must not skip the migration and the first pull: they handle their own failures, and the heartbeat registers this device again
			await register().catch((error) => void report('register', error));
			await migrateOnce();
			await pull();
		})();

		unsubscribe = connectEvents((event) => {
			if (event.type === 'mutation') {
				// Streaming fires a mutation per write; pulling per event kept the
				// panel and the IDB queue busy for no visible gain. Coalesce.
				if (pullTimer) clearTimeout(pullTimer);
				pullTimer = setTimeout(() => void pull(), 400);
			} else if (event.type === 'lock') {
				lockStore.noteRemoteHolder(event.chat, event.holder);
			} else if (event.type === 'devices') {
				void devicesStore.refresh();
			}
		});

		beat = setInterval(() => {
			void cycle();
			void pull();
			void devicesStore.refresh();
		}, HEARTBEAT_MS);

		document.addEventListener('keydown', block, true);
		document.addEventListener('beforeinput', block, true);
		document.addEventListener('paste', block, true);

		return () => {
			unsubscribe?.();
			if (beat) clearInterval(beat);
			document.removeEventListener('keydown', block, true);
			document.removeEventListener('beforeinput', block, true);
			document.removeEventListener('paste', block, true);

			if (lockStore.chatId) void lockStore.release(lockStore.chatId);
		};
	});
</script>

{#if lockStore.readOnly}
	<!-- Fixed so it is visible wherever the composer sits; the panel cannot put
	     anything inside llama.cpp's chat screen, and this has to be seen. -->
	<div class="pointer-events-none fixed inset-x-0 bottom-28 z-50 flex justify-center px-4">
		<div class="pointer-events-auto flex items-center gap-2 rounded-full border bg-background/95 px-3 py-1.5 shadow-lg backdrop-blur">
			<span class="text-xs">
				This chat is being edited on <strong>{holderName}</strong> - read-only here.
			</span>
			<Button
				size="sm"
				variant="secondary"
				class="h-6 px-2 text-[11px]"
				onclick={() => void lockStore.steal()}
			>
				Take over
			</Button>
		</div>
	</div>
{/if}
