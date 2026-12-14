/**
 * What each glance key renders and which route it stands in for. Kept beside the store so the host stays a dumb frame: a new peek page is one entry here.
 * The components are the ones the full pages use (ProvidersPage is what routes/panel/providers renders), never copies, so a peek cannot drift from its page.
 * `href` is both the "open full page" link and the key for drill-down: a Providers peek whose row says "#/opencode" swaps to OpenCode instead of navigating away (see SectionRow.svelte).
 */
import type { Component } from 'svelte';
import ModelsManager from '#lib/components/app/models/ModelsManager/ModelsManager.svelte';
import { SettingsMcpServers } from '#lib/components/app/settings/index.ts';
import ProvidersPage from '../ProvidersPage.svelte';
import DataPage from '../DataPage.svelte';
import IntegrationsPage from '../IntegrationsPage.svelte';
import NimPage from '../NimPage.svelte';
import EvrenPage from '../EvrenPage.svelte';
import OpenCodePage from '../OpenCodePage.svelte';
import OpenRouterPage from '../OpenRouterPage.svelte';
import OtherModelsPage from '../OtherModelsPage.svelte';
import OtherProviderPage from '../OtherProviderPage.svelte';
import RagPage from '../RagPage.svelte';
import RagCollectionsPage from '../RagCollectionsPage.svelte';
import ZaiPage from '../ZaiPage.svelte';

export type GlanceKey =
	| 'manager'
	| 'providers'
	| 'data'
	| 'mcp'
	| 'integrations'
	| 'nim'
	| 'opencode'
	| 'openrouter'
	| 'otherModels'
	| 'otherProvider'
	| 'evren'
	| 'rag'
	| 'ragCollections'
	| 'zai';

export type GlanceEntry = {
	title: string;
	// Loose on purpose: pages declare their own optional props and a strict Component type rejects them.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	Component: Component<any>;
	/** Hash route this peek stands in for; absent for pages that have none. */
	href?: string;
	/** Never offered as a full page: no "Open page" button, and the route hands back to the peek (see PeekRedirect). The Providers pages are a detour from the chat, not a place to live. */
	peekOnly?: boolean;
};

/** Pages of the Providers family; these only ever open as a peek. */
export const PEEK_ONLY: ReadonlySet<GlanceKey> = new Set<GlanceKey>([
	'providers',
	'data',
	'integrations',
	'rag',
	'ragCollections',
	'opencode',
	'openrouter',
	'evren',
	'nim',
	'zai',
	'otherModels',
	'otherProvider'
]);

export const GLANCE_ENTRIES: Record<GlanceKey, GlanceEntry> = {
	// llama.cpp's own models manager (#/models) - what the left bar's Models
	// action used to navigate to.
	manager: { title: 'Models', Component: ModelsManager, href: '#/models' },
	providers: { title: 'Providers', Component: ProvidersPage, href: '#/panel/providers', peekOnly: true },
	data: { title: 'Data', Component: DataPage, href: '#/panel/data', peekOnly: true },
	integrations: { title: 'Integrations', Component: IntegrationsPage, href: '#/panel/integrations', peekOnly: true },
	// No route: MCP servers live in a dialog, and this peek replaces it.
	mcp: { title: 'MCP Servers', Component: SettingsMcpServers },
	nim: { title: 'NVIDIA NIM', Component: NimPage, href: '#/nim', peekOnly: true },
	evren: { title: 'Evren', Component: EvrenPage, href: '#/evren', peekOnly: true },
	opencode: { title: 'OpenCode', Component: OpenCodePage, href: '#/opencode', peekOnly: true },
	openrouter: { title: 'OpenRouter', Component: OpenRouterPage, href: '#/openrouter', peekOnly: true },
	otherModels: {
		title: 'Other Models',
		Component: OtherModelsPage,
		href: '#/panel/other-models',
		peekOnly: true
	},
	// One page per catalogued provider: '#/panel/other-models/<id>' (see glanceTargetForHref).
	otherProvider: { title: 'Provider', Component: OtherProviderPage, peekOnly: true },
	rag: { title: 'RAG documents', Component: RagPage, href: '#/rag', peekOnly: true },
	ragCollections: {
		title: 'RAG collections',
		Component: RagCollectionsPage,
		href: '#/rag-collections',
		peekOnly: true
	},
	zai: { title: 'Z.AI', Component: ZaiPage, href: '#/zai', peekOnly: true }
};

/** The section an entry sits in, for the back button of one opened directly. */
export const GLANCE_PARENTS: Partial<Record<GlanceKey, GlanceKey>> = {
	opencode: 'providers',
	openrouter: 'providers',
	evren: 'providers',
	nim: 'providers',
	otherModels: 'providers',
	otherProvider: 'otherModels',
	zai: 'otherModels',
	rag: 'data',
	ragCollections: 'data'
};

/** Reverse lookup for drill-down: the peek that stands in for a route. */
export function glanceKeyForHref(href: string | undefined): GlanceKey | null {
	if (!href) return null;

	for (const [key, entry] of Object.entries(GLANCE_ENTRIES)) {
		if (entry.href === href) return key as GlanceKey;
	}

	return null;
}

const OTHER_PROVIDER_PREFIX = '#/panel/other-models/';

/** What a hash route opens as a peek: the entry and, for a catalogued provider's page, its id. Wider than glanceKeyForHref because that route has a parameter. */
export function glanceTargetForHref(
	href: string | undefined
): { key: GlanceKey; param: string | null } | null {
	if (!href) return null;

	if (href.startsWith(OTHER_PROVIDER_PREFIX) && href.length > OTHER_PROVIDER_PREFIX.length) {
		return { key: 'otherProvider', param: decodeURIComponent(href.slice(OTHER_PROVIDER_PREFIX.length)) };
	}

	const key = glanceKeyForHref(href);

	return key ? { key, param: null } : null;
}
