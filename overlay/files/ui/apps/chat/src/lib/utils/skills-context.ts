/** Put the skill index into the system prompt of an outgoing request. Mirrors memory-context.ts: pure, tested, added by the chat service to every request. Only names and one-line descriptions go in; the body is fetched through skill_read, which keeps a directory of long procedures cheap. */
import type { ApiChatMessageData } from '#lib/types/api.js';

export const SKILLS_HEADER = 'Skills (reusable task procedures, loaded on demand):';

export function formatSkillsBlock(indexText: string): string {
	return [
		SKILLS_HEADER,
		indexText.trim(),
		'When a task matches a skill, call skill_read with its name and follow the procedure instead of improvising; skill_list shows the current set. Skills are files under ~/.config/llama-ui/skills and this source tree, so a skill that is wrong or missing can be fixed by editing it.'
	].join('\n');
}

export function injectSkillsContext(
	messages: ApiChatMessageData[],
	indexText: string
): ApiChatMessageData[] {
	if (!indexText.trim()) return messages;

	const block = formatSkillsBlock(indexText);
	const index = messages.findIndex((message) => message.role === 'system');

	if (index === -1) {
		return [{ content: block, role: 'system' } as ApiChatMessageData, ...messages];
	}

	const system = messages[index];

	if (typeof system.content !== 'string' || system.content.includes(SKILLS_HEADER)) return messages;

	const copy = messages.slice();

	copy[index] = { ...system, content: system.content ? `${system.content}\n\n${block}` : block };

	return copy;
}
