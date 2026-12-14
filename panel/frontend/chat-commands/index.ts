import { PANEL_ORIGIN } from '../panel-origin';
/**
 * Slash commands contributed by the panel.
 * The WebUI's `/` picker has its own three (`/model`, `/cwd`, `/prompt`) in ui/apps/chat/src/lib/utils/chat-commands.ts. This module adds the panel's commands to that picker and reimplements none of its machinery.
 *   - `getPanelCommands()` returns descriptors (name, description, keywords, icon, availability) that the in-tree registry appends behind one `ChatFormCommandAction.PANEL` action.
 *   - `runPanelCommand()` is called by the in-tree dispatcher on pick and runs the real body.
 *   - Bodies live outside the llama.cpp tree, so changing a command never touches a patch file.
 * Availability is a per-command `disabled` predicate that reads the stores directly. `getPanelCommands()` runs inside a `$derived` in the in-tree hook, so the picker re-evaluates when a store changes (`/stop` greys out when generation ends).
 * A command runs only when picked from the list, so an alias only has to find the row: aliases are keywords, not duplicate rows (`/new` and `/reset` surface `/clear`).
 * Two commands depend on surfaces that differ between llama.cpp versions:
 *   - settings and MCP have no route: `/settings` and `/theme` press the left bar's Settings button, `/mcp` opens the same peek as the sidebar's MCP button.
 *   - `/compact` is llama.cpp's own, so the panel defines none.
 */

import { browser } from '$app/env';
import { goto } from '$app/navigation';
import {
	PERMISSION_MODE_LABELS,
	ROUTES
} from '#lib/constants/index.ts';
import { ChatFormCommandAction, MessageRole } from '#lib/enums/index.ts';
import { DatabaseService } from '#lib/services/database.service.ts';
import { RouterService } from '#lib/services/router.service.ts';
import {
	chatStore,
	contextStatsStore,
	conversationsStore,
	deviceStore,
	mcpStore,
	modelsStore,
	permissionModeStore,
	settingsStore,
	toolsStore,
	uiStore
} from '#lib/stores/index.ts';
import { incognitoChatStore } from '#lib/stores/incognito-chat.svelte.ts';
import { INCOGNITO_SUMMARY, startIncognitoChat } from '../incognito';
import { glance } from '../glance/store.svelte';
import { splitScreen } from '../split-screen/store.svelte';
import { notifications } from '../notifications/watch.svelte';
	import { getChatDevice, setChatDevice } from '../store/chatDevice';
	import { getJson } from '../store/net';
import type { PermissionMode } from '#lib/types/agentic.js';
import type { ChatFormCommand, DatabaseConversation } from '#lib/types/index.ts';
import {
	describeSize,
	formatChars,
	parseDeleteArgs,
	planInPlaceDelete,
	planTailDelete,
	previewOf,
	type DeletableMessage,
	type DeletionPlan
} from './message-deletion';
import { copyToClipboard, formatMessageForClipboard } from '#lib/utils/index.ts';
import { executeClientTool } from '#lib/services/client-tools.service.ts';
import {
	PROFILE_HELP,
	PROFILES,
	formatSummary,
	isProfileName,
	planProfile,
	planServers,
	summarize,
	type ProfileEntry,
	type ToolPolicy
} from './tool-profiles';
import { editedPaths, lastEditedPath } from './undo-target';
// Icons and toast come from an in-tree shim (ui/apps/chat/src/lib/utils/panel-command-runtime.ts), not from `@lucide/svelte` and `svelte-sonner`: this file is outside ui/apps/chat, so a bare specifier would not find its node_modules. Same constraint as RightBar.svelte.
import {
	Activity,
	Bell,
	Boxes,
	CircleQuestionMark,
	Columns2,
	Copy,
	Download,
	EyeOff,
	Gauge,
	GitBranch,
	History,
	Cpu,
	Palette,
	PencilLine,
	Plug,
	Receipt,
	Settings,
	ShieldCheck,
	Square,
	SquarePen,
	toast,
	Trash2
} from '#lib/utils/panel-command-runtime.ts';
import type { Component } from 'svelte';

/** Origin of panel/backend/server.py - the same constant RightBar.svelte uses. */

/** The backend's HTML usage pages, keyed by the model-id provider prefix. */
const USAGE_PAGES: Record<string, string> = {
	nim: '/nim-usage',
	opencode: '/opencode-usage',
	openrouter: '/openrouter-usage'
};

/** Settings has no route: it is a dialog owned by the left bar's Settings button, so the command presses that button (`ROUTES.SETTINGS` is undefined and used to navigate to "undefined/general"). */
function openAppSettings(): void {
	const button = [...document.querySelectorAll('button')].find(
		(candidate) => candidate.getAttribute('aria-label') === 'Settings'
	);

	if (button) {
		button.click();

		return;
	}

	toast.message('Settings', { description: 'Use the Settings button in the left bar.' });
}

/** The context gauge's dial. The popup positions its card from the trigger's bounding box, so `/context` finds the trigger here and synthesises events (see the `run` body). An upstream attribute; no patch hunk needed. */
const CONTEXT_GAUGE_SELECTOR = '[data-context-gauge-trigger]';

/** How long `/status` waits for the panel backend before giving up. */
const DASHBOARD_TIMEOUT_MS = 4000;

type CommandHandler = (args: string) => void | Promise<void>;

interface PanelCommand {
	name: string;
	description: string;
	/** Search terms: aliases and synonyms, matched by the picker's filter. */
	keywords?: string[];
	icon: Component;
	/** Evaluated by the picker each time it opens. */
	disabled: () => boolean;
	run: CommandHandler;
}

interface PanelDashboard {
	llama_server: { loaded?: string[]; reachable: boolean };
	sd_server: { model?: string | null; reachable: boolean };
}

/** The conversation the chat form is showing, if any. */
function activeConversationId(): string | null {
	return conversationsStore.activeConversation?.id ?? null;
}

/** The conversation's most recent assistant reply, if it has one. */
function lastAssistantMessage(): DatabaseMessage | null {
	const messages = conversationsStore.activeMessages;

	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === MessageRole.ASSISTANT) return messages[i];
	}

	return null;
}

/** Whether the active conversation has a response in flight. */
function isGenerating(): boolean {
	const id = activeConversationId();

	if (!id) return false;
	if (chatStore.getChatStreaming(id) !== undefined) return true;

	return chatStore.getAllLoadingChats().includes(id);
}

/** What `/delete` plans against: the active branch (what the user sees), the whole conversation (a cascade reaches hidden branch variants) and the compaction pointer. Null when no conversation is open. */
interface DeletionContext {
	convId: string;
	all: DeletableMessage[];
	activePath: DeletableMessage[];
	compactionPoint?: string;
	currentNodeId?: string | null;
}

async function deletionContext(): Promise<DeletionContext | null> {
	const convId = activeConversationId();

	if (!convId) return null;

	return {
		activePath: conversationsStore.activeMessages as DeletableMessage[],
		all: (await conversationsStore.getConversationMessages(convId)) as DeletableMessage[],
		compactionPoint: compactionPointOf(convId),
		convId,
		currentNodeId: conversationsStore.activeConversation?.currNode ?? null
	};
}

/** The compaction pointer, read through a cast - see the module docstring. */
function compactionPointOf(convId: string): string | undefined {
	const conversation =
		conversationsStore.activeConversation?.id === convId
			? conversationsStore.activeConversation
			: (conversationsStore.conversations.find((c) => c.id === convId) as
					| DatabaseConversation
					| undefined);

	return (conversation as { compactedThroughMessageId?: string } | undefined)
		?.compactedThroughMessageId;
}

/**
 * Removes exactly one message: its children are re-parented to its parent and adopted in its slot. Same shape as the app's removeSystemPromptPlaceholder, with "the parent" for "the root".
 * DatabaseService.deleteMessage already removes the id from the parent's children, so adoption only appends (the same call works for an incognito chat).
 */
async function applyInPlaceDelete(context: DeletionContext, plan: DeletionPlan): Promise<void> {
	const [messageId] = plan.deleteIds;
	const adoption = plan.adoptInto;

	await DatabaseService.deleteMessage(messageId);

	if (adoption && adoption.children.length > 0) {
		for (const childId of adoption.children) {
			await DatabaseService.updateMessage(childId, { parent: adoption.parentId });
		}

		const parent = context.all.find((m) => m.id === adoption.parentId);
		const kept = (parent?.children ?? []).filter((id) => id !== messageId);

		await DatabaseService.updateMessage(adoption.parentId, {
			children: [...kept, ...adoption.children.filter((id) => !kept.includes(id))]
		});
	}

	if (plan.nextCurrentNode) await conversationsStore.updateCurrentNode(plan.nextCurrentNode);

	await conversationsStore.refreshActiveMessages();
	conversationsStore.updateConversationTimestamp(context.convId);
}

/** The `/delete` help text, with the branch's own numbers so `/delete <n>` is usable. */
function deleteUsage(context: DeletionContext): string {
	const path = context.activePath;
	const start = Math.max(0, path.length - 5);
	const newest = path
		.slice(start)
		.map((m, i) => `#${start + i + 1} ${m.role} ${formatChars(m.content.length)}`);
	const totalChars = path.reduce((sum, m) => sum + m.content.length, 0);

	return [
		'/delete <n> removes just that message and re-parents its replies, keeping the rest - /delete last <n> removes the newest n.',
		`This branch: ${path.length} messages, ${formatChars(totalChars)}. Newest: ${newest.join(' - ')}`
	].join(' ');
}

/** Provider of the selected model, from the registered id. The backend registers remote models as `f"{provider}/" + real_id.replace("/", "__")` (`_registered_id` in server.py), so the prefix is the provider. Local models have none and answer null, so `/usage` also takes an explicit provider. */
function currentProvider(): string | null {
	const id = modelsStore.selectedModelId ?? '';
	const prefix = id.includes('/') ? (id.split('/')[0] ?? '') : '';

	return prefix in USAGE_PAGES ? prefix : null;
}

/** `/status`'s view of the panel backend; null when it cannot be reached. */
async function fetchDashboard(): Promise<PanelDashboard | null> {
	try {
		const res = await fetch(`${PANEL_ORIGIN}/api/dashboard`, {
			signal: AbortSignal.timeout(DASHBOARD_TIMEOUT_MS)
		});

		if (!res.ok) return null;

		return (await res.json()) as PanelDashboard;
	} catch {
		// The chat works with the panel backend down; `/status` reports that
		// rather than throwing a fetch error into the void.
		return null;
	}
}

/** Every panel command, in picker order. The WebUI's own three (`/model`, `/cwd`, `/prompt`) are listed first by the in-tree registry. */
const COMMANDS: PanelCommand[] = [
	{
		description: 'Open another chat pane beside this one (up to three), or close them all',
		// A pane cannot hold a pane: its own document already has its chrome
		// dropped, and a split inside half a window is not a thing anyone wants.
		disabled: () => !splitScreen.canSplit,
		icon: Columns2,
		keywords: ['pane', 'side by side', 'columns', 'divide', 'dual', 'close'],
		name: 'split',
		run: async (args) => {
			const verb = (args ?? '').trim().toLowerCase();

			if (verb === 'close') {
				splitScreen.closeAll();

				return;
			}

			// a phone never draws the columns, so opening one would look like nothing
			if (deviceStore.isMobile) {
				toast.message('Split view', { description: 'Split view needs a wider screen.' });

				return;
			}

			// At the cap this recycles the first pane rather than refusing, so the
			// command always does something visible.
			splitScreen.open();
		}
	},
	{
		description: 'Notifications when a reply is ready or waits for you: /notify on, off or test',
		disabled: () => !browser,
		icon: Bell,
		keywords: ['notification', 'alert', 'bell', 'bildirim'],
		name: 'notify',
		run: async (args) => {
			const verb = (args ?? '').trim().toLowerCase();

			if (verb === 'test') {
				const shown = await notifications.show('llama.cpp', 'This is a test notification.');

				if (shown) toast.message('Test notification sent');
				else toast.error('Notifications are not on. Type /notify on first.');

				return;
			}

			await notifications.toggle(verb === 'on' ? true : verb === 'off' ? false : undefined);
		}
	},
	{
		description: 'Start a new conversation',
		disabled: () => false,
		icon: SquarePen,
		keywords: ['new', 'reset'],
		name: 'clear',
		run: async () => {
			await conversationsStore.openNewChat();
		}
	},
	{
		description: 'Start a chat that is never saved',
		disabled: () => false,
		icon: EyeOff,
		keywords: ['private', 'temporary', 'no history', 'ephemeral'],
		name: 'incognito',
		run: async () => {
			await startIncognitoChat();
			toast.message('Incognito chat', { description: INCOGNITO_SUMMARY });
		}
	},
	{
		description: 'Delete messages: /delete <n> removes one, /delete last <n> the newest',
		disabled: () =>
			!activeConversationId() || conversationsStore.activeMessages.length === 0 || isGenerating(),
		icon: Trash2,
		keywords: ['remove', 'trim', 'shrink', 'forget', 'drop', 'trash'],
		name: 'delete',
		run: async (args) => {
			const parsed = parseDeleteArgs(args);

			if (parsed.kind === 'error') {
				toast.error(parsed.error);

				return;
			}

			const context = await deletionContext();

			if (!context) {
				toast.error('No conversation is open');

				return;
			}

			if (parsed.kind === 'usage') {
				toast.message('Delete messages', {
					description: deleteUsage(context),
					duration: 20000
				});

				return;
			}

			const plan =
				parsed.kind === 'in-place'
					? planInPlaceDelete(context.all, context.activePath, parsed.position, {
							compactionPoint: context.compactionPoint,
							currentNodeId: context.currentNodeId
						})
					: planTailDelete(context.all, context.activePath, parsed.count, {
							compactionPoint: context.compactionPoint
						});

			if (!plan.ok) {
				toast.error(plan.reason);

				return;
			}

			const target = plan.plan.target;
			const described =
				parsed.kind === 'in-place'
					? `message #${parsed.position} of this branch - ${target.role}: "${previewOf(target)}"`
					: `the newest ${parsed.count} message${parsed.count === 1 ? '' : 's'} of this branch, starting at #${
							context.activePath.length - parsed.count + 1
						} - ${target.role}: "${previewOf(target)}"`;
			const summaryWarning = plan.plan.dropsCompactionSummary
				? ' This is the compaction summary, so the conversation stops trimming its requests until you /compact again.'
				: '';

			if (!parsed.confirmed) {
				toast.message(`Would delete ${describeSize(plan.plan.counts, plan.plan.chars)}`, {
					description: `That is ${described}.${summaryWarning} Nothing is deleted yet: repeat as /delete ${
						parsed.kind === 'in-place' ? parsed.position : `last ${parsed.count}`
					} confirm. This cannot be undone - export first if unsure.`,
					duration: 25000
				});

				return;
			}

			const toastId = 'panel-command-delete';

			toast.loading('Deleting...', { duration: Number.POSITIVE_INFINITY, id: toastId });

			try {
				if (parsed.kind === 'in-place') {
					await applyInPlaceDelete(context, plan.plan);
				} else {
					// The app's own flow, so currNode is re-pointed at a surviving
					// sibling exactly as the per-message trash icon does it.
					await chatStore.deleteMessage(target.id);
				}

				toast.success(`Deleted ${describeSize(plan.plan.counts, plan.plan.chars)}`, {
					description: plan.plan.dropsCompactionSummary
						? 'The compaction summary went with it - the full history is sent again until you /compact.'
						: undefined,
					id: toastId
				});
			} catch (error) {
				toast.error(
					`Delete failed: ${error instanceof Error ? error.message : String(error)}`,
					{ id: toastId }
				);
			}
		}
	},
	{
		description: 'Show what is filling the context window',
		disabled: () => !browser || document.querySelector(CONTEXT_GAUGE_SELECTOR) === null,
		icon: Gauge,
		keywords: ['tokens', 'window', 'gauge'],
		name: 'context',
		run: () => {
			const trigger = document.querySelector<HTMLElement>(CONTEXT_GAUGE_SELECTOR);

			if (!trigger) {
				// The gauge hides without a loaded model and a context to measure; usually no model is loaded (the router unloads idle ones). Say which it is.
				toast.error(
					contextStatsStore.isActiveModelLoaded
						? 'The context gauge is not on screen'
						: 'No model is loaded, so there is no context to show yet - send a message (or pick a model) to load one'
				);

				return;
			}

			// The gauge opens only from its own pointer events and places its card from the trigger's box, so setting `gaugePopup.open` would open it unpositioned in a corner. Send the events its handlers listen for: `pointerdown` (marks a touch, so the click toggles) then `click`. Both must bubble: Svelte listens at the app root.
			trigger.dispatchEvent(
				new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' })
			);
			trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
		}
	},
	{
		description: 'Copy the latest assistant reply',
		disabled: () => lastAssistantMessage() === null,
		icon: Copy,
		keywords: ['clipboard'],
		name: 'copy',
		run: async () => {
			const message = lastAssistantMessage();

			if (!message) {
				toast.error('There is no assistant reply to copy yet');

				return;
			}

			// Same conversion the per-message copy button uses, so attachments
			// and MCP content come across identically.
			await copyToClipboard(
				formatMessageForClipboard(
					message.content,
					message.extra,
					Boolean(settingsStore.config.copyTextAttachmentsAsPlainText)
				),
				'Message copied to clipboard'
			);
		}
	},
	{
		description: 'Stop the response currently being generated',
		disabled: () => !isGenerating(),
		icon: Square,
		keywords: ['halt', 'abort', 'cancel'],
		name: 'stop',
		run: async () => {
			await chatStore.stopGeneration();
		}
	},
	{
		description: 'Rename the current conversation',
		disabled: () => !activeConversationId(),
		icon: PencilLine,
		keywords: ['title', 'name'],
		name: 'rename',
		run: async (args) => {
			const conversation = conversationsStore.activeConversation;

			if (!conversation) {
				toast.error('No conversation is open');

				return;
			}

			const name = args.trim();

			if (!name) {
				toast.error('Type the new name after the command, e.g. /rename Tokenizer notes');

				return;
			}

			await conversationsStore.updateConversationName(conversation.id, name);
			toast.success(`Renamed to "${name}"`);
		}
	},
	{
		description: 'Download this conversation as a file',
		disabled: () => !activeConversationId(),
		icon: Download,
		keywords: ['save', 'download', 'json'],
		name: 'export',
		run: async () => {
			const id = activeConversationId();

			if (!id) {
				toast.error('No conversation is open');

				return;
			}

			await conversationsStore.downloadConversation(id);
		}
	},
	{
		description: 'Fork this conversation from its last message',
		disabled: () =>
			!activeConversationId() || conversationsStore.activeMessages.length === 0,
		icon: GitBranch,
		keywords: ['fork', 'duplicate', 'try again'],
		name: 'branch',
		run: async () => {
			const conversation = conversationsStore.activeConversation;
			const messages = conversationsStore.activeMessages;
			const last = messages[messages.length - 1];

			if (!conversation || !last) {
				toast.error('There is nothing to branch yet');

				return;
			}

			// Forks navigate to the copy and toast their own result. Attachments ride along: a branch that lost its files would be worse than the space they cost.
			await conversationsStore.forkConversation(last.id, {
				includeAttachments: true,
				name: `${conversation.name} (branch)`
			});
		}
	},
	{
		description: 'Reopen an earlier conversation by name',
		disabled: () => conversationsStore.conversations.length === 0,
		icon: History,
		keywords: ['history', 'continue', 'load', 'open'],
		name: 'resume',
		run: async (args) => {
			const query = args.trim().toLowerCase();

			if (!query) {
				// The sidebar's search is the real conversation browser here, so
				// open it and say what to type rather than guessing a target.
				uiStore.isSidebarExpanded = true;
				toast.message('Reopen a conversation', {
					description:
						'Type a name to go straight there, e.g. /resume tokenizer - or pick from the sidebar, which is now open.'
				});

				return;
			}

			const all = conversationsStore.conversations;
			const match =
				all.find((c) => c.name.toLowerCase() === query) ??
				all.find((c) => c.name.toLowerCase().includes(query));

			if (!match) {
				toast.error(`No conversation matching "${args.trim()}"`);

				return;
			}

			await goto(RouterService.chat(match.id));
			toast.success(`Opened "${match.name}"`);
		}
	},
	{
		description: 'Provider spend and rate limits',
		disabled: () => false,
		icon: Receipt,
		keywords: ['cost', 'stats', 'credits', 'spend', 'limits'],
		name: 'usage',
		run: (args) => {
			// Explicit argument wins; otherwise infer the provider from the
			// selected model's registered id.
			const requested = args.trim().toLowerCase();
			const provider = requested || currentProvider();
			const page = provider ? USAGE_PAGES[provider] : undefined;

			if (!page) {
				toast.error(
					`Which provider? ${Object.keys(USAGE_PAGES)
						.map((p) => `/usage ${p}`)
						.join(', ')}`
				);

				return;
			}

			window.open(`${PANEL_ORIGIN}${page}`, '_blank', 'noopener');
		}
	},
	{
		description: 'Version, model and backend status',
		disabled: () => false,
		icon: Activity,
		keywords: ['info', 'health', 'diagnostics'],
		name: 'status',
		run: async () => {
			const model = modelsStore.selectedModelName ?? 'none selected';
			const lines = [`model ${model}`];
			const dashboard = await fetchDashboard();

			if (dashboard) {
				lines.push(`llama-server ${dashboard.llama_server.reachable ? 'up' : 'down'}`);

				if (dashboard.llama_server.loaded?.length) {
					lines.push(`loaded ${dashboard.llama_server.loaded.join(', ')}`);
				}

				if (dashboard.sd_server.reachable) {
					lines.push(`image server ${dashboard.sd_server.model ?? 'up'}`);
				}
			} else {
				lines.push('panel backend unreachable');
			}

			// Joined rather than newline-separated: sonner renders the
			// description as a single paragraph, so newlines collapse anyway.
			toast.message('Status', { description: lines.join(' - '), duration: 10000 });
		}
	},
	{
		description: "Set which device this chat's paths belong to (label; tools run on the panel machine)",
		disabled: () => false,
		icon: Cpu,
		keywords: ['machine', 'host', 'workspace', 'cwd', 'device'],
		name: 'device',
		run: async (args) => {
			const chat = conversationsStore.activeConversation;

			if (!chat) {
				toast.message('Device', { description: 'Open a chat first.' });

				return;
			}

			const wanted = (args ?? '').trim();

			if (!wanted) {
				const listed = await getJson<{ devices: { name: string; online: boolean }[] }>('/devices');
				const current = (await getChatDevice(chat.id)) ?? 'not set';
				const names = (listed?.devices ?? []).map((device) => device.name);

				toast.message('Device for this chat', {
					description: `current: ${current}${names.length ? ` - known: ${names.join(' - ')}` : ''}`,
					duration: 8000
				});

				return;
			}

			await setChatDevice(chat.id, wanted);
			toast.success(`This chat's device: ${wanted}`, {
				description: 'Paths in this chat belong to that machine. Tools still run where the panel runs.'
			});
		}
	},
	{
		description: 'Open settings',
		disabled: () => false,
		icon: Settings,
		keywords: ['config', 'preferences', 'options'],
		name: 'settings',
		run: async () => openAppSettings()
	},
	{
		description: 'Color theme (opens Settings -> General)',
		disabled: () => false,
		icon: Palette,
		keywords: ['dark', 'light', 'appearance', 'color'],
		name: 'theme',
		run: async () => {
			// Theme lives in the General section of the settings dialog, which is
			// what the app's own sidebar entry opens.
			openAppSettings();
		}
	},
	{
		description: 'MCP servers',
		disabled: () => false,
		icon: Plug,
		keywords: ['tools', 'servers'],
		name: 'mcp',
		run: () => {
			// The same peek the sidebar's MCP button opens; the app has no
			// `#/mcp-servers` page to navigate to.
			glance.open('mcp');
		}
	},
	{
		description: 'Tool approval mode',
		disabled: () => false,
		icon: ShieldCheck,
		keywords: ['manual', 'auto', 'accept edits', 'plan', 'gates', 'approval'],
		name: 'permissions',
		run: (args) => {
			const modes = Object.keys(PERMISSION_MODE_LABELS) as PermissionMode[];
			// `/permissions accept edits` as well as the canonical
			// `accept-edits`: typed arguments pick up prose spacing.
			const requested = args.trim().toLowerCase().replace(/\s+/g, '-');

			if (!requested) {
				// the open chat's mode, like the picker: a chat with its own mode
				// does not follow the global one
				const current = permissionModeStore.getModeFor(activeConversationId());

				toast.message('Permission mode', {
					description: `Currently "${PERMISSION_MODE_LABELS[current]}". Change it with ${modes
						.map((m) => `/permissions ${m}`)
						.join(', ')}.`
				});

				return;
			}

			const match =
				modes.find((m) => m === requested) ??
				modes.find((m) => m.startsWith(requested));

			if (!match) {
				toast.error(`Unknown mode "${args.trim()}" - try ${modes.join(', ')}`);

				return;
			}

			permissionModeStore.setModeFor(activeConversationId(), match);
			toast.success(`Permission mode: ${PERMISSION_MODE_LABELS[match]}`);
		}
	},
	{
		description: 'Undo the last file edit: /undo restores it, /undo list shows backups, /undo <path>',
		disabled: () => !activeConversationId() || isGenerating(),
		icon: History,
		keywords: ['restore', 'revert', 'rollback', 'previous version', 'backup', 'file'],
		name: 'undo',
		run: async (args) => {
			const conversation = conversationsStore.activeConversation;
			const text = args.trim();
			const listing = /^list(\s|$)/i.test(text);
			const explicit = listing ? text.slice(4).trim() : text;
			const path = explicit || lastEditedPath(conversationsStore.activeMessages);

			if (!path) {
				toast.error('No file edit found in this chat', {
					description: 'The model has not changed a file here. Name one: /undo <path>.'
				});

				return;
			}

			const result = await executeClientTool(
				listing ? 'file_backups' : 'file_restore',
				{ path },
				{ askUser: async () => null, cwd: conversation?.cwd }
			);

			if (result.isError) {
				toast.error(`Undo failed for ${path}`, { description: result.content.slice(0, 300) });

				return;
			}

			if (listing) {
				const others = editedPaths(conversationsStore.activeMessages).filter((p) => p !== path);

				toast.message(`Backups of ${path}`, {
					description:
						result.content.trim() +
						(others.length ? `\nOther edited files: ${others.slice(0, 5).join(', ')}` : ''),
					duration: 20000
				});

				return;
			}

			toast.success(result.content.trim() || `Restored ${path}`, {
				description: 'Run /undo again to go back one more edit.'
			});
		}
	},
	{
		description:
			'Tools this chat uses: /tools shows them, /tools core|chat|off|full, /tools only <mcp servers>',
		disabled: () => !activeConversationId(),
		icon: Boxes,
		keywords: ['mcp', 'tokens', 'profile', 'disable', 'enable', 'servers', 'context'],
		name: 'tools',
		run: async (args) => {
			const conversation = conversationsStore.activeConversation;

			if (!conversation) {
				toast.error('No conversation is open');

				return;
			}

			const entries: ProfileEntry[] = toolsStore.allTools.map((entry) => ({
				chars: JSON.stringify(entry.definition).length,
				key: entry.key,
				name: entry.definition.function.name,
				serverId: entry.serverId,
				serverName: entry.serverName,
				source: entry.source
			}));
			const current: ToolPolicy = {
				disabledToolCategories: conversationsStore.preferences.getDisabledToolCategories(),
				disabledTools: conversationsStore.preferences.getDisabledTools()
			};
			const words = args.trim().split(/\s+/).filter(Boolean);
			const first = (words[0] ?? '').toLowerCase();

			if (!first) {
				toast.message('Tools in this chat', {
					description: `${formatSummary(summarize(entries, current))}\n${PROFILES.map((p) => `/tools ${p}: ${PROFILE_HELP[p]}`).join('\n')}\n/tools only <server...>: built-in tools plus just those MCP servers`,
					duration: 25000
				});

				return;
			}

			let next: ToolPolicy | { error: string };

			if (isProfileName(first)) {
				next = planProfile(first);
			} else if (first === 'only') {
				next = planServers(
					words.slice(1),
					mcpStore.getServers().map((server) => ({
						id: server.id,
						name: (server as { name?: string }).name ?? server.id
					}))
				);
			} else {
				toast.error(`Unknown tool profile "${first}"`, {
					description: `Try ${PROFILES.join(', ')} or: only <server names>`
				});

				return;
			}

			if ('error' in next) {
				toast.error(next.error);

				return;
			}

			const disabledTools = next.disabledTools.length ? next.disabledTools : undefined;
			const disabledToolCategories = next.disabledToolCategories.length
				? (next.disabledToolCategories as never)
				: undefined;

			conversationsStore.applyConversationUpdate(conversation.id, {
				disabledToolCategories,
				disabledTools
			});
			await DatabaseService.updateConversation(conversation.id, {
				disabledToolCategories,
				disabledTools
			});

			toast.success('Tools updated for this chat', {
				description: formatSummary(summarize(entries, next))
			});
		}
	},
	{
		description: 'List the available slash commands',
		disabled: () => false,
		icon: CircleQuestionMark,
		keywords: ['commands', 'what can you do'],
		name: 'help',
		run: () => {
			toast.message('Slash commands', {
				description: COMMANDS.map((c) => `/${c.name}`).join(' - '),
				duration: 15000
			});
		}
	}
];

/**
 * The panel's commands in the shape the WebUI registry expects, each with `ChatFormCommandAction.PANEL`. The dispatcher routes on name; the picker filters on name, description and keywords.
 * Called from a `$derived` in the in-tree hook, so `disabled` predicates are evaluated on every re-evaluation, not stored.
 */
export function getPanelCommands(): ChatFormCommand[] {
	return COMMANDS.map((command) => ({
		action: ChatFormCommandAction.PANEL,
		description: command.description,
		disabled: command.disabled(),
		icon: command.icon,
		keywords: command.keywords,
		name: command.name
	}));
}

/** Run a panel command by name; called by the in-tree dispatcher on `ChatFormCommandAction.PANEL`. The caller does not await handlers (the picker closes anyway), so failures are caught here and toasted. */
export function runPanelCommand(name: string, args: string): void {
	const command = COMMANDS.find((c) => c.name === name);

	if (!command) {
		toast.error(`Unknown command /${name}`);

		return;
	}

	void Promise.resolve(command.run(args)).catch((error: unknown) => {
		const detail = error instanceof Error ? error.message : String(error);

		console.error(`/${name} failed`, error);
		toast.error(`/${name} failed: ${detail}`);
	});
}
