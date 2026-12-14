/** Executors for the browser-side tools in utils/client-tools.ts. Memory goes to the panel backend, file backups run through the server's exec_shell_command (so they act on the machine whose files the model edits), and ask_user is delegated to the caller, which owns the question card. */
import { incognitoChatStore } from '#lib/stores/incognito-chat.svelte.ts';
import { MemoryService } from '#lib/services/memory.service.ts';
import { SkillsService } from '#lib/services/skills.service.ts';
import { ToolsService } from '#lib/services/tools.service.ts';
import type { ToolExecutionResult } from '#lib/types/index.ts';
import { describePlan, parsePlanArgs } from '#lib/utils/plan.ts';
import {
	CLIENT_TOOL,
	MEMORY_TYPES,
	backupCommand,
	isValidBackupId,
	listBackupsCommand,
	parseAskUserArgs,
	restoreCommand
} from '#lib/utils/client-tools.ts';

const NO_MEMORY_INCOGNITO = 'This is an incognito chat: saved memory is not changed from it.';

const ok = (content: string): ToolExecutionResult => ({ content, isError: false });
const fail = (content: string): ToolExecutionResult => ({ content, isError: true });
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export interface ClientToolContext {
	/** Resolves with the chosen option(s), or null when the user dismissed the card. */
	askUser: (question: string, options: string[], multi: boolean) => Promise<string[] | null>;
	/** The chat the call belongs to. */
	chatId?: string;
	cwd?: string;
	signal?: AbortSignal;
}

/** The shell tool appends `[exit code: N]`; a clean exit is noise in a result. */
const CLEAN_EXIT = /\s*\[exit code: 0\]\s*$/;

async function shell(command: string, context: ClientToolContext): Promise<ToolExecutionResult> {
	const result = await ToolsService.executeTool(
		'exec_shell_command',
		{ command, timeout: 15 },
		context.signal,
		context.cwd
	);

	return { ...result, content: result.content.replace(CLEAN_EXIT, '') };
}

/** Server tools that overwrite a file, with the argument that names it. */
const EDIT_TOOLS = new Set(['write_file', 'edit_file']);

/** The longest the backup may hold up an edit before the edit goes ahead without it. */
export const BACKUP_TIMEOUT_MS = 15_000;

/** `signal` plus a deadline. A request on a connection that died silently never answers, so a call that must not wait forever gets one. */
export function boundedSignal(signal: AbortSignal | undefined, ms: number): AbortSignal {
	const deadline = AbortSignal.timeout(ms);

	return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

/** Snapshot the file an edit tool is about to change. Never throws and never delays the edit beyond BACKUP_TIMEOUT_MS: a backup problem must not stop the user's work; it only means that edit cannot be undone. */
export async function backupBeforeEdit(
	toolName: string,
	args: Record<string, unknown>,
	context: Pick<ClientToolContext, 'cwd' | 'signal'>
): Promise<void> {
	const path = text(args.path);

	if (!EDIT_TOOLS.has(toolName) || !path) return;

	try {
		await ToolsService.executeTool(
			'exec_shell_command',
			{ command: backupCommand(path), timeout: 10 },
			boundedSignal(context.signal, BACKUP_TIMEOUT_MS),
			context.cwd
		);
	} catch (error) {
		console.warn('[client-tools] could not back up before edit:', error);
	}
}

export async function executeClientTool(
	name: string,
	args: Record<string, unknown>,
	context: ClientToolContext
): Promise<ToolExecutionResult> {
	try {
		switch (name) {
			case CLIENT_TOOL.MEMORY_SAVE: {
				if (incognitoChatStore.isActive(context.chatId)) return fail(NO_MEMORY_INCOGNITO);

				const type = text(args.type);

				if (!(MEMORY_TYPES as readonly string[]).includes(type)) {
					return fail(`type must be one of: ${MEMORY_TYPES.join(', ')}`);
				}

				const saved = await MemoryService.save({
					body: typeof args.body === 'string' ? args.body : '',
					description: text(args.description),
					name: text(args.name),
					type
				});

				return ok(`${saved.created ? 'Saved' : 'Updated'} memory "${saved.name}".`);
			}

			case CLIENT_TOOL.MEMORY_LIST: {
				const notes = await MemoryService.list();

				return ok(
					notes.length === 0
						? 'No memory notes saved yet.'
						: notes.map((n) => `- ${n.name} (${n.type}): ${n.description}`).join('\n')
				);
			}

			case CLIENT_TOOL.MEMORY_READ: {
				const note = await MemoryService.read(text(args.name));

				return ok(`${note.description}\n\n${note.body}`);
			}

			case CLIENT_TOOL.MEMORY_FORGET: {
				if (incognitoChatStore.isActive(context.chatId)) return fail(NO_MEMORY_INCOGNITO);

				const gone = await MemoryService.forget(text(args.name));

				return ok(`Forgot memory "${gone.name}".`);
			}

			case CLIENT_TOOL.SKILL_LIST: {
				const { dirs, skills } = await SkillsService.list();

				if (skills.length === 0) {
					return ok(
						`No skills found. They are directories with a SKILL.md under: ${dirs.join(', ') || '~/.config/llama-ui/skills'}`
					);
				}

				return ok(skills.map((s) => `- ${s.name}: ${s.description} (${s.dir})`).join('\n'));
			}

			case CLIENT_TOOL.SKILL_READ: {
				const skill = await SkillsService.read(text(args.name));

				return ok(`${skill.description}\n\n${skill.body}`);
			}

			case CLIENT_TOOL.UPDATE_PLAN: {
				// The checklist is drawn from this call's arguments (utils/plan.ts); here it only has to be valid, so the model hears about a mistake instead of the card silently not changing.
				const parsed = parsePlanArgs(args);

				return 'error' in parsed ? fail(parsed.error) : ok(describePlan(parsed.items));
			}

			case CLIENT_TOOL.ASK_USER: {
				const parsed = parseAskUserArgs(args);

				if ('error' in parsed) return fail(parsed.error);

				const answer = await context.askUser(parsed.question, parsed.options, parsed.multi);

				return ok(
					answer === null
						? 'The user dismissed the question without answering. Continue with your best judgment or ask in plain text.'
						: `The user answered: ${answer.join('; ')}`
				);
			}

			case CLIENT_TOOL.FILE_BACKUPS: {
				const path = text(args.path);

				if (!path) return fail('path is required');

				const result = await shell(listBackupsCommand(path), context);

				return result.isError
					? result
					: ok(result.content.trim() || 'No backups for this file (backups start with the first edit).');
			}

			case CLIENT_TOOL.FILE_RESTORE: {
				const path = text(args.path);
				const id = text(args.id) || null;

				if (!path) return fail('path is required');
				if (id && !isValidBackupId(id)) return fail('id must be a backup id from file_backups');

				return await shell(restoreCommand(path, id), context);
			}

			default:
				return fail(`Unknown client tool: ${name}`);
		}
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error));
	}
}
