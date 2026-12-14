/**
 * Browser notifications for "the reply is ready" and "something waits for you". The tool loop runs in this browser, so this browser knows; a chat on another device is announced there. The tab must stay open (a suspended phone tab needs Web Push).
 * Browsers offer notifications only to secure pages: open the UI over https or on localhost.
 */
import { browser } from '$app/env';
import { agenticStore, chatStore, conversationsStore } from '#lib/stores/index.ts';
import { incognitoChatStore } from '#lib/stores/incognito-chat.svelte.ts';
import {
	isWaiting,
	justFinished,
	notifyText,
	userIsAway,
	waitingEvents,
	type ChatRunState,
	type NotifyEvent
} from '#lib/utils/notify.ts';
import { toast } from '#lib/utils/panel-command-runtime.ts';
import { untrack } from 'svelte';

const SETTING_KEY = 'llama.notify';
/** A flow drops its loading flag between steps; wait before calling it done. */
const SETTLE_MS = 1500;
const WORKER_WAIT_MS = 4000;

export type NotifyResult = 'ok' | 'insecure' | 'unsupported' | 'denied';

export const NOTIFY_PROBLEMS: Record<Exclude<NotifyResult, 'ok'>, string> = {
	denied: 'The browser blocks notifications for this site. Allow them in the site settings.',
	insecure: 'Browsers only allow notifications over https. Open the https address of this UI, or see Settings, Integrations.',
	unsupported:
		'This browser has no notifications here. On iPhone, add the page to the home screen first.'
};

function readSetting(): boolean {
	try {
		return browser && localStorage.getItem(SETTING_KEY) === 'on';
	} catch {
		return false;
	}
}

async function worker(): Promise<ServiceWorkerRegistration | null> {
	if (!('serviceWorker' in navigator)) return null;

	try {
		if (!(await navigator.serviceWorker.getRegistration())) {
			await navigator.serviceWorker.register('./sw.js');
		}

		return await Promise.race([
			navigator.serviceWorker.ready,
			new Promise<null>((resolve) => setTimeout(resolve, WORKER_WAIT_MS, null))
		]);
	} catch (error) {
		console.warn('[notify] no service worker:', error);

		return null;
	}
}

class Notifications {
	private wanted = $state(readSetting());
	private permission = $state(
		browser && 'Notification' in window ? Notification.permission : 'default'
	);

	/** On, and the browser will actually show them. */
	get enabled(): boolean {
		return this.wanted && this.permission === 'granted';
	}

	support(): NotifyResult {
		if (!browser) return 'unsupported';

		if (!window.isSecureContext) return 'insecure';

		if (!('Notification' in window)) return 'unsupported';

		return Notification.permission === 'denied' ? 'denied' : 'ok';
	}

	/** Must be called straight from a click or key press: browsers require it to ask. */
	async enable(): Promise<NotifyResult> {
		const support = this.support();

		if (support !== 'ok') return support;

		this.permission =
			Notification.permission === 'default'
				? await Notification.requestPermission()
				: Notification.permission;

		if (this.permission !== 'granted') return 'denied';

		this.store(true);
		await this.show('llama.cpp', 'Notifications are on.');

		return 'ok';
	}

	disable(): void {
		this.store(false);
	}

	/** The one toggle behind the panel row and `/notify`. */
	async toggle(wanted: boolean = !this.enabled): Promise<void> {
		if (!wanted) {
			this.disable();
			toast.message('Notifications off');

			return;
		}

		const result = await this.enable();

		if (result === 'ok') {
			toast.success('Notifications on', {
				description: 'You are told when a reply is ready or needs you, while this tab stays open.'
			});
		} else {
			toast.error(NOTIFY_PROBLEMS[result], { duration: 20000 });
		}
	}

	async show(title: string, body: string, chatId?: string): Promise<boolean> {
		if (!browser || !('Notification' in window) || Notification.permission !== 'granted') {
			return false;
		}

		const hash = chatId ? `#/chat/${chatId}` : '';
		const options = {
			badge: './pwa-64x64.png',
			body,
			data: { hash },
			icon: './pwa-192x192.png',
			tag: `llama-${chatId ?? 'app'}`,
			// a second event in the same chat should buzz again, not swap silently
			renotify: true
		};

		try {
			const registration = await worker();

			// Android browsers only accept notifications from a service worker
			if (registration) {
				await registration.showNotification(title, options);
			} else {
				const notification = new Notification(title, options);

				notification.onclick = () => {
					window.focus();

					if (hash) location.hash = hash;

					notification.close();
				};
			}

			return true;
		} catch (error) {
			console.warn('[notify] could not show a notification:', error);

			return false;
		}
	}

	private store(on: boolean): void {
		this.wanted = on;

		try {
			localStorage.setItem(SETTING_KEY, on ? 'on' : 'off');
		} catch {
			// private mode: the choice lasts as long as the page
		}
	}
}

export const notifications = new Notifications();

function snapshot(chatId: string): ChatRunState {
	return {
		approval: agenticStore.getPendingPermissionRequest(chatId)?.toolName,
		paused: agenticStore.getPendingContinueRequest(chatId),
		question: agenticStore.getPendingQuestion(chatId)?.question,
		running: chatStore.isChatLoading(chatId) || agenticStore.isRunning(chatId)
	};
}

function announce(chatId: string, event: NotifyEvent): void {
	if (!notifications.enabled) return;

	const away = userIsAway(
		{
			activeChatId: conversationsStore.activeConversation?.id ?? null,
			focused: document.hasFocus(),
			hidden: document.visibilityState === 'hidden'
		},
		chatId
	);

	if (!away) return;

	// an incognito chat leaves no trace, a lock screen included
	const secret = incognitoChatStore.isActive(chatId);
	const name = conversationsStore.conversations.find((c) => c.id === chatId)?.name;

	void notifications.show(
		(!secret && name) || 'llama.cpp',
		notifyText(secret ? { kind: event.kind } : event),
		chatId
	);
}

let started = false;

/** Watch every chat this browser runs. Safe to call more than once. */
export function startNotificationWatch(): void {
	if (!browser || started) return;

	started = true;

	const seen = new Map<string, ChatRunState>();
	const settling = new Map<string, ReturnType<typeof setTimeout>>();

	const follow = (chatId: string, next: ChatRunState) => {
		const previous = seen.get(chatId);

		for (const event of waitingEvents(previous, next)) announce(chatId, event);

		if (next.running || isWaiting(next)) {
			clearTimeout(settling.get(chatId));
			settling.delete(chatId);
		} else if (justFinished(previous, next)) {
			settling.set(
				chatId,
				setTimeout(() => {
					settling.delete(chatId);

					const now = snapshot(chatId);

					if (now.running || isWaiting(now)) return;

					seen.delete(chatId);
					announce(chatId, { kind: 'finished' });
				}, SETTLE_MS)
			);
		}

		seen.set(chatId, next);
	};

	$effect.root(() => {
		$effect(() => {
			const ids = new Set([...chatStore.getAllLoadingChats(), ...seen.keys()]);

			for (const chatId of ids) {
				const next = snapshot(chatId);

				untrack(() => follow(chatId, next));
			}
		});
	});

	navigator.serviceWorker?.addEventListener('message', (event) => {
		const data = event.data as { hash?: unknown; type?: unknown } | null;

		if (data?.type !== 'panel-open-chat' || typeof data.hash !== 'string') return;

		if (data.hash.startsWith('#/chat/')) location.hash = data.hash;
	});
}
