/** What the router's listing cannot say about a model. A remote model has no GGUF to read, so the backend answers from the providers' catalogs; a local one carries its context in its launch arguments. */
import { PANEL_ORIGIN } from '@mcp-panel/panel-origin';
import { ModelCapability } from '#lib/enums/index.ts';
import type { ModelOption } from '#lib/types/models.js';

export interface PanelModelInfo {
	context?: number;
	reasoning?: boolean;
	tools?: boolean;
	vision?: boolean;
}

export async function fetchPanelModelInfo(): Promise<Record<string, PanelModelInfo>> {
	try {
		const response = await fetch(`${PANEL_ORIGIN}/api/model-info`, {
			signal: AbortSignal.timeout(20_000)
		});

		return response.ok ? ((await response.json()).models ?? {}) : {};
	} catch {
		// no panel, no extra information: the listing stays as the router sent it
		return {};
	}
}

export function withPanelModelInfo(option: ModelOption, info?: PanelModelInfo): ModelOption {
	if (!info) return option;

	const capabilities = new Set(option.capabilities);

	if (info.tools) capabilities.add(ModelCapability.TOOL_USE);

	if (info.reasoning) capabilities.add(ModelCapability.REASONING);

	const next: ModelOption = {
		...option,
		capabilities: [...capabilities],
		contextLength: info.context ?? option.contextLength
	};

	if (info.vision !== undefined && option.modalities) {
		// what is shown changes, what may be attached does not: the relay hands a
		// text-only model the image as a file its tools can read
		next.attachModalities = option.attachModalities ?? option.modalities;
		next.modalities = { ...option.modalities, vision: info.vision };
	}

	return next;
}

/** The context a model is set to run with, read from its launch arguments. */
export function presetContext(args?: string[]): number | null {
	const at = args?.lastIndexOf('--ctx-size') ?? -1;
	const value = at < 0 ? 0 : Number(args![at + 1]);

	// 0 asks for the trained context, which the listing reports on its own
	return value > 0 ? value : null;
}
