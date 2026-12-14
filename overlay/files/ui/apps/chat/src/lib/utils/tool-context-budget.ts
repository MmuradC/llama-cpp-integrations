/** Context budget for tool definitions. Tool schemas can dwarf the rest of a prompt: a router with many MCP servers attaches tens of thousands of tokens, and a 16k-context model rejects the request before reading the message. The server reports a plain 400, so the UI must keep such a request from being sent instead of blaming the model. */

/** JSON bytes per token: measured ~3.6 on llama.cpp tool schemas; 3.5 is conservative. */
const CHARS_PER_TOKEN = 3.5;

/** The chat template adds a system prompt and control tokens the payload does not show. */
const TEMPLATE_OVERHEAD_TOKENS = 512;

/** Leave room for the response and for estimation error. */
const CONTEXT_BUDGET_RATIO = 0.9;

/** Below this share of the context, tools are not what fills the prompt. */
const MIN_TOOL_SHARE = 0.2;

export interface ToolBudgetResult {
	contextTokens: number;
	fits: boolean;
	messageTokens: number;
	toolTokens: number;
}

export function estimateJsonTokens(value: unknown): number {
	return Math.ceil(JSON.stringify(value).length / CHARS_PER_TOKEN);
}

/** Whether the enabled tools leave room for the conversation. Unknown contexts (remote relays often report `n_ctx` as 0) never block: the provider decides, and a false negative would silently disable tools. If the messages alone fill the context, tools are not the cause, so the request goes through and the server reports the real error. */
export function checkToolBudget(
	tools: readonly unknown[],
	messages: readonly unknown[],
	contextTokens: number | null | undefined
): ToolBudgetResult {
	const toolTokens = estimateJsonTokens(tools);
	const messageTokens = estimateJsonTokens(messages);

	if (!contextTokens || contextTokens <= 0) {
		return { contextTokens: 0, fits: true, messageTokens, toolTokens };
	}

	const total = toolTokens + messageTokens + TEMPLATE_OVERHEAD_TOKENS;
	const fits =
		total <= contextTokens * CONTEXT_BUDGET_RATIO || toolTokens < contextTokens * MIN_TOOL_SHARE;

	return { contextTokens, fits, messageTokens, toolTokens };
}
