/**
 * Applying a group's settings to a chat. Only public app APIs are used (model picker, new-chat cwd threading, permission mode store, the app's database service for the system message).
 * Instructions and memories go into the chat's own system message, not the app's global system-message setting, so other chats are unaffected and moving a chat never rewrites a global.
 */

import { MessageRole } from '#lib/enums/index.ts';
import { DatabaseService } from '#lib/services/database.service.ts';
import { ToolPermissionMode } from '#lib/enums/index.ts';
import { conversationsStore, modelsStore, permissionsStore } from '#lib/stores/index.ts';
import type { Project } from './types';

/** Instructions first, then memories, in the order the model should read them. */
export function buildProjectPrompt(project: Project): string {
	const sections: string[] = [];
	const instructions = project.instructions.trim();

	if (instructions) sections.push(instructions);

	if (project.memories.length > 0) {
		sections.push(
			[
				'Things to remember about this project:',
				...project.memories.map((memory) => `- ${memory.text}`)
			].join('\n')
		);
	}

	return sections.join('\n\n');
}

/** Put the text into `convId`'s own system message and make sure it is on the active path. An existing system message is updated in place; otherwise a new one goes under the root and the current node moves to it. History is rebuilt from the current node up to the root, so a system message that is not an ancestor would never be sent. */
async function writeProjectSystemMessage(convId: string, text: string): Promise<boolean> {
	const messages = await conversationsStore.getConversationMessages(convId);
	const existing = messages.find((m) => m.role === MessageRole.SYSTEM);

	if (existing) {
		await DatabaseService.updateMessage(existing.id, { content: text });

		const updated = { ...existing, content: text };

		if (!conversationsStore.activeMessages.some((m) => m.id === existing.id)) {
			conversationsStore.addMessageToActive(updated);
		}

		return true;
	}

	const existingRoot = messages.find((m) => m.type === 'root' && m.parent === null);
	const rootId = existingRoot?.id ?? (await DatabaseService.createRootMessage(convId));
	const systemMessage = await DatabaseService.createSystemMessage(convId, text, rootId);

	conversationsStore.addMessageToActive(systemMessage);
	await conversationsStore.updateCurrentNode(systemMessage.id);

	return true;
}

export interface AppliedProject {
	convId: string;
	/** Human-readable list of what was applied, for the confirmation toast. */
	applied: string[];
}

/** Start a new chat inside a group: its model, working directory, permission mode, instructions and memories, then put the chat in the group. */
export async function startChatInProject(project: Project): Promise<AppliedProject> {
	const applied: string[] = [];

	if (project.permissionMode) {
		// the group's older modes map onto the app's: Manual asks every time, the others ask unless allowed
		permissionsStore.setMode(
			project.permissionMode === 'manual' ? ToolPermissionMode.ASK : ToolPermissionMode.AUTO
		);
		applied.push(`permission mode ${project.permissionMode}`);
	}

	if (project.model) {
		modelsStore.selectModelByName(project.model);
		applied.push(`model ${project.model}`);
	}

	// createConversation threads pendingCwd into the new conversation and
	// clears it afterwards, which is exactly the app's own new-chat path.
	conversationsStore.preferences.pendingCwd = project.cwd ?? null;

	if (project.cwd) applied.push(`working directory ${project.cwd}`);

	const convId = await conversationsStore.createConversation(project.name);

	const prompt = buildProjectPrompt(project);

	if (prompt) {
		await writeProjectSystemMessage(convId, prompt);
		applied.push(
			project.memories.length > 0
				? `instructions + ${project.memories.length} memor${project.memories.length === 1 ? 'y' : 'ies'}`
				: 'instructions'
		);
	}

	await conversationsStore.setConversationGroup(convId, project.id);

	return { applied, convId };
}

/** Re-apply a group's settings to the open chat (the "apply settings" action). Not the model and cwd: changing those mid-conversation is the user's decision, not a side effect of apply. */
export async function applyProjectToCurrentChat(project: Project): Promise<AppliedProject> {
	const convId = conversationsStore.activeConversation?.id;

	if (!convId) throw new Error('No conversation is open');

	const applied: string[] = [];

	if (project.permissionMode) {
		// the group's older modes map onto the app's: Manual asks every time, the others ask unless allowed
		permissionsStore.setMode(
			project.permissionMode === 'manual' ? ToolPermissionMode.ASK : ToolPermissionMode.AUTO
		);
		applied.push(`permission mode ${project.permissionMode}`);
	}

	const prompt = buildProjectPrompt(project);

	if (prompt) {
		await writeProjectSystemMessage(convId, prompt);
		applied.push('instructions');
	}

	await conversationsStore.setConversationGroup(convId, project.id);

	return { applied, convId };
}
