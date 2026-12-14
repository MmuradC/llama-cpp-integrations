/** Type shim for the out-of-tree panel components (the @mcp-panel alias). The alias resolves at Vite runtime (see vite.config.ts); TS only needs to know any @mcp-panel module is a Svelte component with loose props. */
declare module '@mcp-panel/*.svelte' {
	import type { Component } from 'svelte';

	// RightBar and friends take class/style/layout props only. Keep this loose: the panel lives outside this tree and evolves on its own.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const panelComponent: Component<{ [key: string]: any }>;

	export default panelComponent;
}

/** The glance store, which the wildcard below cannot cover: it is a `.svelte.ts` module with a named export, not a component with a default one, so `import { glance } from '@mcp-panel/glance/store.svelte'` matched '@mcp-panel/*.svelte' and TS said the component has no member 'glance'. Declared here with the shape the store exposes. */
declare module '@mcp-panel/glance/store.svelte' {
	type GlanceKey =
		| 'manager'
		| 'providers'
		| 'data'
		| 'mcp'
		| 'integrations'
		| 'nim'
		| 'opencode'
		| 'openrouter'
		| 'otherModels'
		| 'rag'
		| 'ragCollections'
		| 'zai';

	export const glance: {
		current: GlanceKey | null;
		readonly isOpen: boolean;
		open(key: GlanceKey): void;
		close(): void;
		toggle(key: GlanceKey): void;
		isCurrent(key: GlanceKey): boolean;
	};
}

/** Split screen: like the glance store above, the store is a `.svelte.ts` module with a named export and the geometry helpers a plain `.ts` module, so neither is covered by the component wildcard. Both are declared with the surface the shell and pane components use. */
declare module '@mcp-panel/split-screen/store.svelte' {
	export interface SplitPane {
		id: string;
		chatId: string | null;
		generation: number;
	}

	export const splitScreen: {
		/** This document is the embedded pane: no split inside a split. */
		readonly childPane: boolean;
		/** This pane's id, when it is one. */
		readonly paneId: string | null;
		panes: SplitPane[];
		widths: number[];
		/** 'main' or the pane id whose column the tab band acts on. */
		activeColumn: 'main' | string;
		setActiveColumn(id: 'main' | string): void;
		readonly canSplit: boolean;
		readonly visible: boolean;
		readonly atMax: boolean;
		readonly maxPanes: number;
		readonly stacked: boolean;
		open(chatId?: string | null): string | null;
		close(id: string): void;
		closeAll(): void;
		toggle(): void;
		show(id: string, chatId: string | null): void;
		navigate(id: string, chatId: string | null): void;
		reload(id: string): void;
		swap(id: string): Promise<void>;
		setBoundary(index: number, leftWidth: number): void;
		nudgeBoundary(index: number, direction: number): void;
		closeActiveColumn(): Promise<void>;
		conversationOf(pane: SplitPane): string | null;
		hasDraft(pane: SplitPane): boolean;
	};
}

declare module '@mcp-panel/split-screen/geometry' {
	export const SPLIT_MIN_COLUMN: number;
	export const SPLIT_MAX_PANES: number;
	export const SPLIT_KEYBOARD_STEP: number;
	export const SPLIT_CHILD_PARAM: string;
	export const SPLIT_LAYOUT_STORAGE_KEY: string;
	export const SPLIT_DRAFT_STORAGE_PREFIX: string;
	export const SPLIT_NEW_CHAT_DRAFT_KEY: string;
	export function clampColumn(width: number): number;
	export function equalWidths(columns: number): number[];
	export function normalizeWidths(widths: readonly number[] | null | undefined, columns: number): number[];
	export function resizeAt(widths: readonly number[], index: number, delta: number): number[];
	export function widthsAfterOpen(widths: readonly number[], columns: number): number[];
	export function widthsAfterClose(widths: readonly number[], columnIndex: number): number[];
	export function leftFractionFromPointer(pointerX: number, rowLeft: number, rowWidth: number): number;
	export function widthToCss(width: number): string;
	export function isChildPane(search: string): boolean;
	export function childPaneId(search: string): string | null;
	export function paneUrl(pathname: string, chatId: string | null, paneId: string): string;
	export function draftStorageKey(chatId: string | null): string;
}

/** Two more out-of-tree modules the tree imports by bare alias. Declared so `npm run check` reports only real problems: without them the alias reads as four unresolved modules and hides genuine errors. */
declare module '@mcp-panel/panel-origin' {
	export const PANEL_ORIGIN: string;
	export function panelUrl(path: string): string;
}

declare module '@mcp-panel/chat-commands' {
	import type { ChatFormCommand } from '#lib/types/index.ts';

	export function getPanelCommands(): ChatFormCommand[];
	export function runPanelCommand(name: string, args: string): void;
}

/** The split-screen bars state (a `.svelte.ts` store, not a component; same wildcard problem as above): the layout reads `panelBars.rightExpanded` to keep the split tab band clear of the right bar. */
declare module '@mcp-panel/bars.svelte' {
	export const panelBars: {
		rightExpanded: boolean;
		rightPeeking: boolean;
		leftExpanded: boolean;
	};
}

/** The shared poll of the backend's work in flight (a `.svelte.ts` store, same wildcard problem): the right bar and the chat's side section both read it. */
declare module '@mcp-panel/background-tasks.svelte' {
	export type RelayTask = {
		kind: 'relay';
		provider: string;
		model: string;
		messages: number;
		first_messages: number;
		turns: number;
		rejections: number;
		last_rejection: string | null;
		tools: number | null;
		grew_by: number;
		looping: boolean;
		rejected: boolean;
	};

	export type ModelLoadTask = {
		kind: 'model_load';
		model?: string | null;
		state: string;
		progress?: number | null;
	};

	export type BackgroundTasks = {
		tasks: (RelayTask | ModelLoadTask)[];
		relay: RelayTask[];
		model_loads: ModelLoadTask[];
		context_limits: Record<string, number>;
		stale_after_seconds: number;
	};

	export const backgroundTasks: {
		readonly tasks: BackgroundTasks | null;
		readonly failed: boolean;
		/** Start (or keep) the poll; call the returned function when done reading. */
		acquire(): () => void;
		refresh(): Promise<void>;
	};
}

/** The per-chat device label store (panel/frontend/store/chatDevice.ts). */
declare module '@mcp-panel/store/chatDevice' {
	export function getChatDevice(chatId: string): Promise<string | null>;
	export function setChatDevice(chatId: string, device: string | null): Promise<void>;
	export function getPendingChatDevice(): string | null;
	export function onPendingChatDevice(listener: (device: string | null) => void): () => void;
	export function setPendingChatDevice(device: string | null): void;
	export function takePendingChatDevice(): string | null;
	export const OPEN_DEVICE_PICKER_EVENT: string;
	export function openDevicePicker(): void;
}

/** What this machine can load (panel/frontend/store/hardware.svelte.ts). */
declare module '@mcp-panel/store/hardware.svelte' {
	export type Fit = 'gpu' | 'cpu' | 'no' | 'unknown';
	export const hardwareStore: {
		readonly vramMib: number | null;
		readonly ramMib: number | null;
		load(): void;
		fit(bytes: number): Fit;
	};
}

/** What a group carries beyond its name (panel/frontend/projects/store.svelte.ts). */
declare module '@mcp-panel/projects/store.svelte' {
	export type GroupSettings = {
		id: string;
		name: string;
		instructions: string;
		memories: { id: string; text: string }[];
		cwd: string | null;
		model: string | null;
		permissionMode: 'manual' | 'accept-edits' | 'auto' | null;
		createdAt: number;
		lastModified: number;
	};
	export const projectsStore: {
		projectById(groupId: string): GroupSettings | null;
		forgetGroup(groupId: string): Promise<void>;
	};
}

declare module '@mcp-panel/projects/apply' {
	import type { GroupSettings } from '@mcp-panel/projects/store.svelte';
	export function startChatInProject(project: GroupSettings): Promise<{ applied: string[]; convId: string }>;
}

/** Machines the panel knows (panel/frontend/store/devices.svelte.ts); a .svelte.ts module, not a component. */
declare module '@mcp-panel/store/devices.svelte' {
	export type StoreDevice = {
		id: string;
		name: string;
		platform: string;
		chat: string | null;
		model: string | null;
		last_seen: number;
		online: boolean;
	};
	export type RemoteDevice = { name: string; kind: string; online: boolean; roots?: string[] };

	export const devicesStore: {
		devices: StoreDevice[];
		error: string;
		mine: string;
		remote: RemoteDevice[];
		refresh(): Promise<void>;
		refreshRemote(): Promise<void>;
		rename(name: string): void;
	};
}

declare module '@mcp-panel/panel-origin' {
	export const PANEL_ORIGIN: string;
}
