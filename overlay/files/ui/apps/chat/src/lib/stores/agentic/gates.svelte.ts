/**
 * AgenticGates - User interaction gates for the agentic loop
 *
 * Owns the state the loop waits on between turns: tool permission requests,
 * turn-limit continue prompts and queued steering messages. The loop awaits
 * requestPermission/requestContinue; the UI resolves them through
 * resolvePermission/resolveContinue. Owned by agenticStore, no host coupling.
 */

import { EDIT_APPROVED_TOOLS } from '#lib/constants/agentic.constants.ts';
import { ToolPermissionDecision, ToolSource } from '#lib/enums/index.ts';
// direct imports between stores, not via the barrel, to avoid circular deps
import { permissionModeStore } from '#lib/stores/permission-mode.svelte.ts';
import { permissionsStore } from '#lib/stores/permissions.svelte.ts';
import { toolsStore } from '#lib/stores/tools.svelte.ts';
import type {
	DatabaseMessageExtra,
	PendingPermissionRequest,
	SteeringMessage
} from '#lib/types/index.ts';
import { CLIENT_TOOLS_SAFE, CLIENT_TOOLS_WRITE } from '#lib/utils/client-tools.ts';
import { SvelteMap } from 'svelte/reactivity';

export interface PendingQuestion {
	id: number;
	multi: boolean;
	options: string[];
	question: string;
}

export class AgenticGates {
	/** Resolve functions for pending continue Promises; nothing derives from this map */
	private continueResolvers = new SvelteMap<string, (shouldContinue: boolean) => void>();
	/** Dedicated reactive state for pending continue requests (turn limit reached) */
	private pendingContinueRequests = new SvelteMap<string, boolean>();

	/** Dedicated reactive state for pending permission requests (ensures immediate UI updates) */
	private pendingPermissions = new SvelteMap<string, PendingPermissionRequest | null>();
	/** Resolve functions for pending permission Promises; nothing derives from this map */
	private permissionResolvers = new SvelteMap<string, (decision: ToolPermissionDecision) => void>();

	/** A multiple-choice question from the ask_user tool, waiting for the user. */
	private pendingQuestions = new SvelteMap<string, PendingQuestion | null>();
	private questionResolvers = new SvelteMap<string, (answer: string[] | null) => void>();
	private questionSeq = 0;

	/** Reactive: queued steering messages to inject between turns */
	private steeringMessages = new SvelteMap<string, SteeringMessage>();

	/**
	 * Drop all pending gate state for a conversation, e.g. when a flow exits.
	 */
	clear(conversationId: string): void {
		this.pendingPermissions.set(conversationId, null);
		this.permissionResolvers.delete(conversationId);
		this.pendingContinueRequests.set(conversationId, false);
		this.continueResolvers.delete(conversationId);
		this.steeringMessages.delete(conversationId);
		this.resolveQuestion(conversationId, null);
	}

	getPendingQuestion(conversationId: string): PendingQuestion | null {
		return this.pendingQuestions.get(conversationId) ?? null;
	}

	/** Show a question card and wait for the answer (null = dismissed or aborted). */
	requestAnswer(
		conversationId: string,
		question: string,
		options: string[],
		multi: boolean,
		signal?: AbortSignal
	): Promise<string[] | null> {
		if (signal?.aborted) return Promise.resolve(null);

		// one question at a time per chat: an older one is dismissed
		this.resolveQuestion(conversationId, null);

		this.pendingQuestions.set(conversationId, {
			id: ++this.questionSeq,
			multi,
			options,
			question
		});

		return new Promise<string[] | null>((resolve) => {
			this.questionResolvers.set(conversationId, resolve);

			signal?.addEventListener('abort', () => this.resolveQuestion(conversationId, null), {
				once: true
			});
		});
	}

	resolveQuestion(conversationId: string, answer: string[] | null): void {
		const resolver = this.questionResolvers.get(conversationId);

		this.pendingQuestions.set(conversationId, null);
		this.questionResolvers.delete(conversationId);
		resolver?.(answer);
	}

	/**
	 * Clear the pending steering message without consuming it.
	 */
	clearSteeringMessage(conversationId: string): void {
		this.steeringMessages.delete(conversationId);
	}

	/**
	 * Consume and return the pending steering message for re-sending.
	 * Called by chatStore after the agentic flow exits.
	 */
	consumePendingSteeringMessage(conversationId: string): SteeringMessage | null {
		const msg = this.steeringMessages.get(conversationId);

		if (!msg) return null;

		this.steeringMessages.delete(conversationId);

		return msg;
	}

	getPendingContinueRequest(conversationId: string): boolean {
		return this.pendingContinueRequests.get(conversationId) ?? false;
	}

	getPendingPermissionRequest(conversationId: string): PendingPermissionRequest | null {
		return this.pendingPermissions.get(conversationId) ?? null;
	}

	getPendingSteeringMessageContent(conversationId: string): string | null {
		return this.steeringMessages.get(conversationId)?.content ?? null;
	}

	getPendingSteeringMessageExtras(conversationId: string): DatabaseMessageExtra[] | undefined {
		return this.steeringMessages.get(conversationId)?.extras;
	}

	hasPendingSteeringMessage(conversationId: string): boolean {
		return this.steeringMessages.has(conversationId);
	}

	/**
	 * Queue a steering message. When the current agentic turn completes,
	 * the flow exits and the caller re-sends the message as a normal chat message.
	 */
	injectSteeringMessage(
		conversationId: string,
		content: string,
		extras?: DatabaseMessageExtra[]
	): void {
		this.steeringMessages.set(conversationId, { content, extras });
	}

	async requestContinue(conversationId: string, signal?: AbortSignal): Promise<boolean> {
		this.pendingContinueRequests.set(conversationId, true);

		return new Promise<boolean>((resolve) => {
			if (signal?.aborted) {
				this.pendingContinueRequests.set(conversationId, false);
				resolve(false);

				return;
			}

			this.continueResolvers.set(conversationId, (shouldContinue) => {
				this.pendingContinueRequests.set(conversationId, false);
				resolve(shouldContinue);
			});

			signal?.addEventListener(
				'abort',
				() => {
					const resolver = this.continueResolvers.get(conversationId);

					if (resolver) {
						this.continueResolvers.delete(conversationId);
						this.pendingContinueRequests.set(conversationId, false);
						resolve(false);
					}
				},
				{ once: true }
			);
		});
	}

	async requestPermission(
		conversationId: string,
		toolName: string,
		serverLabel: string,
		toolCallId: string,
		signal?: AbortSignal
	): Promise<ToolPermissionDecision> {
		const permissionKey = toolsStore.getPermissionKey(toolName);

		const mode = permissionModeStore.getModeFor(conversationId);
		// Manual asks every time: a stored "always allow" answer stays for
		// the other modes but does not count here, and no new one is stored.
		const strict = mode === 'manual';

		if (!strict && permissionKey && permissionsStore.hasTool(permissionKey)) {
			return ToolPermissionDecision.ONCE;
		}

		// llama-cpp-integrations: the panel's own browser-side tools (memory, ask_user, file
		// undo): reading and asking are always fine; changing notes or files follows the
		// same leniency as editing files does.
		if (toolsStore.getToolSource(toolName) === ToolSource.BROWSER) {
			if (CLIENT_TOOLS_SAFE.has(toolName)) return ToolPermissionDecision.ONCE;

			if (CLIENT_TOOLS_WRITE.has(toolName) && (mode === 'auto' || mode === 'accept-edits')) {
				return ToolPermissionDecision.ONCE;
			}
		}

		// Auto approves every call without prompting.
		if (mode === 'auto') {
			return ToolPermissionDecision.ONCE;
		}

		// Accept Edits auto-approves the built-in file edit tools only; other
		// tools (notably shell and MCP) still prompt.
		if (
			mode === 'accept-edits' &&
			EDIT_APPROVED_TOOLS.has(toolName) &&
			toolsStore.getToolSource(toolName) === ToolSource.SERVER
		) {
			return ToolPermissionDecision.ONCE;
		}

		this.pendingPermissions.set(conversationId, {
			serverLabel,
			...(strict ? { strict } : {}),
			toolCallId,
			toolName
		});

		return new Promise<ToolPermissionDecision>((resolve) => {
			if (signal?.aborted) {
				this.pendingPermissions.set(conversationId, null);
				resolve(ToolPermissionDecision.DENY);

				return;
			}

			this.permissionResolvers.set(conversationId, (decision) => {
				this.pendingPermissions.set(conversationId, null);

				if (strict && decision !== ToolPermissionDecision.DENY) {
					resolve(ToolPermissionDecision.ONCE);

					return;
				}

				if (decision === ToolPermissionDecision.ALWAYS && permissionKey) {
					permissionsStore.allowTool(permissionKey);
				} else if (decision === ToolPermissionDecision.ALWAYS_SERVER) {
					const serverToolKeys = toolsStore.allTools
						.filter((t) =>
							t.serverName
								? t.serverName === serverLabel
								: toolsStore.getToolServerLabel(t.definition.function.name) === serverLabel
						)
						.map((t) => toolsStore.getPermissionKey(t.definition.function.name)!)
						.filter((k): k is string => k !== null);

					permissionsStore.allowTools(serverToolKeys);
				}

				resolve(decision);
			});

			signal?.addEventListener(
				'abort',
				() => {
					const resolver = this.permissionResolvers.get(conversationId);

					if (resolver) {
						this.permissionResolvers.delete(conversationId);
						this.pendingPermissions.set(conversationId, null);
						resolve(ToolPermissionDecision.DENY);
					}
				},
				{ once: true }
			);
		});
	}

	resolveContinue(conversationId: string, shouldContinue: boolean): void {
		const resolver = this.continueResolvers.get(conversationId);

		if (resolver) {
			this.continueResolvers.delete(conversationId);
			resolver(shouldContinue);
		}
	}

	resolvePermission(conversationId: string, decision: ToolPermissionDecision): void {
		const resolver = this.permissionResolvers.get(conversationId);

		if (resolver) {
			this.permissionResolvers.delete(conversationId);
			resolver(decision);
		}
	}
}
