/** The model's reasoning, turn by turn, for the side section that shows it instead of the chat. Every assistant message with reasoning is one turn; the text is what the message holds now, so a turn still being written grows in place. */
import type { DatabaseMessage } from '#lib/types/index.ts';

export interface ReasoningTurn {
	/** The assistant message the reasoning belongs to. */
	id: string;
	/** 1-based position among the conversation's reasoning turns. */
	index: number;
	/** Still being thought: the message is streaming and has produced no answer or tool call yet. */
	pending: boolean;
	text: string;
	words: number;
}

type ReasoningMessage = Pick<DatabaseMessage, 'id' | 'role' | 'content'> & {
	reasoningContent?: string;
	toolCalls?: string;
};

/** Whether the chat draws a line for a reasoning section. With the side section on screen the chat shows one only while the model is thinking (a "Reasoning..." mark); afterwards the text lives in the side section and the chat keeps no trace. */
export function showsReasoningLine(isPending: boolean, isStreaming: boolean): boolean {
	return isPending && isStreaming;
}

export function countWords(text: string): number {
	const trimmed = text.trim();

	return trimmed ? trimmed.split(/\s+/).length : 0;
}

export function deriveReasoningTurns(
	messages: readonly ReasoningMessage[],
	streamingMessageId: string | null
): ReasoningTurn[] {
	const turns: ReasoningTurn[] = [];

	for (const message of messages) {
		if (message.role !== 'assistant') continue;

		const text = (message.reasoningContent ?? '').trim();

		if (!text) continue;

		turns.push({
			id: message.id,
			index: turns.length + 1,
			pending:
				message.id === streamingMessageId && !message.content.trim() && !message.toolCalls,
			text,
			words: countWords(text)
		});
	}

	return turns;
}
