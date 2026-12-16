/** The panel's browser-side tools (memory, plan, jobs, asking the user, undoing edits) as a tool source. */
import { ToolSource } from '#lib/enums/index.ts';
import { parseToolArguments } from '#lib/extensions/built-in-tools/arguments.ts';
import { conversationCwd } from '#lib/extensions/built-in-tools/cwd.ts';
import type { ToolProvider } from '#lib/extensions/points/tools.ts';
import { executeClientTool } from '#lib/services/client-tools.service.ts';
import { agenticStore } from '#lib/stores/index.ts';
import { buildClientToolDefinitions } from '#lib/utils/client-tools.ts';

export const panelToolProvider: ToolProvider = {
	entries: () => buildClientToolDefinitions().map((definition) => ({ definition })),

	async execute(call, { conversationId, signal }) {
		return executeClientTool(call.name, parseToolArguments(call.arguments), {
			askUser: (question, options, multi) =>
				agenticStore.requestAnswer(conversationId, question, options, multi, signal),
			chatId: conversationId,
			cwd: conversationCwd(conversationId),
			signal
		});
	},

	isConfigured: () => true,
	label: 'Panel',
	source: ToolSource.PANEL
};
