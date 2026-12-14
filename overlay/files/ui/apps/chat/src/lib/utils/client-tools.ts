/** Browser-side tools this panel adds to the agent: memory, asking the user a question, and undoing file edits. They run in the web UI (services/client-tools.service.ts), so a tool-calling model gets them without an MCP server or llama-server change. This file is pure (definitions, argument validation, the shell commands for backups), so it can be unit tested. */
import type { OpenAIToolDefinition } from '#lib/types/index.ts';

export const CLIENT_TOOL = {
	ASK_USER: 'ask_user',
	FILE_BACKUPS: 'file_backups',
	FILE_RESTORE: 'file_restore',
	MEMORY_FORGET: 'memory_forget',
	MEMORY_LIST: 'memory_list',
	MEMORY_READ: 'memory_read',
	MEMORY_SAVE: 'memory_save',
	SKILL_LIST: 'skill_list',
	SKILL_READ: 'skill_read',
	UPDATE_PLAN: 'update_plan'
} as const;

const ALL = new Set<string>(Object.values(CLIENT_TOOL));

/** Read-only or harmless: approved in every permission mode. */
export const CLIENT_TOOLS_SAFE = new Set<string>([
	CLIENT_TOOL.ASK_USER,
	CLIENT_TOOL.FILE_BACKUPS,
	CLIENT_TOOL.MEMORY_LIST,
	CLIENT_TOOL.MEMORY_READ,
	CLIENT_TOOL.SKILL_LIST,
	CLIENT_TOOL.SKILL_READ,
	CLIENT_TOOL.UPDATE_PLAN
]);

/** Change something: approved in auto and accept-edits, asked about otherwise. */
export const CLIENT_TOOLS_WRITE = new Set<string>([
	CLIENT_TOOL.FILE_RESTORE,
	CLIENT_TOOL.MEMORY_FORGET,
	CLIENT_TOOL.MEMORY_SAVE
]);

/** Run or kill commands, like the shell: only auto mode skips the prompt. */
/** Client tools that run a shell command; none since background commands are the server's (exec_shell_command). */
export const CLIENT_TOOLS_SHELL = new Set<string>();

export function isClientTool(name: string): boolean {
	return ALL.has(name);
}

function tool(
	name: string,
	description: string,
	properties: Record<string, unknown>,
	required: string[]
): OpenAIToolDefinition {
	return {
		function: { description, name, parameters: { properties, required, type: 'object' } },
		type: 'function'
	} as OpenAIToolDefinition;
}

export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const;

/** Added to the shell tool's description: models otherwise promise to report a command they left running, and nothing wakes them. */
export function buildClientToolDefinitions(): OpenAIToolDefinition[] {
	return [
		tool(
			CLIENT_TOOL.MEMORY_SAVE,
			'Save or update a persistent note that is loaded into every future chat. Use it for durable facts: who the user is, how they like to work, decisions, project facts. Not for things visible in the current files.',
			{
				body: { description: 'The note itself, plain text or markdown', type: 'string' },
				description: { description: 'One line: what this note is for', type: 'string' },
				name: { description: 'Short slug, e.g. user-prefers-turkish', type: 'string' },
				type: { description: 'Kind of note', enum: [...MEMORY_TYPES], type: 'string' }
			},
			['name', 'description', 'type', 'body']
		),
		tool(CLIENT_TOOL.MEMORY_LIST, 'List the saved memory notes (name, type, description).', {}, []),
		tool(
			CLIENT_TOOL.MEMORY_READ,
			'Read the full text of one saved memory note.',
			{ name: { description: 'Name from the memory list', type: 'string' } },
			['name']
		),
		tool(
			CLIENT_TOOL.MEMORY_FORGET,
			'Delete a saved memory note that is wrong or no longer useful.',
			{ name: { description: 'Name from the memory list', type: 'string' } },
			['name']
		),
		tool(
			CLIENT_TOOL.SKILL_LIST,
			'List the available skills (name, one-line description, directory). Use it when no skill in the index fits but the task still feels like a known workflow.',
			{},
			[]
		),
		tool(
			CLIENT_TOOL.SKILL_READ,
			'Read one skill: the full procedure, with its steps and pitfalls. Call it before starting work a skill covers, and follow what it says rather than improvising.',
			{ name: { description: 'Skill name from the skills index', type: 'string' } },
			['name']
		),
		tool(
			CLIENT_TOOL.UPDATE_PLAN,
			'Keep a short checklist of the steps for a task, shown to the user while you work. Use it for any task with three or more steps: call it once at the start with every step (the first one in_progress, the rest pending), then again each time you finish a step or start the next, always sending the WHOLE list. Exactly one step is in_progress at a time; mark a step completed as soon as it is done, not later. When the whole task is finished, call it one last time with every step completed, before your final answer. Steps are short imperative phrases (under 8 words). Skip it for simple questions and one-step tasks.',
			{
				items: {
					description: 'The complete list of steps, in order',
					items: {
						properties: {
							content: { description: 'Short imperative step, e.g. "Run the tests"', type: 'string' },
							status: { enum: ['pending', 'in_progress', 'completed'], type: 'string' }
						},
						required: ['content', 'status'],
						type: 'object'
					},
					type: 'array'
				}
			},
			['items']
		),
		tool(
			CLIENT_TOOL.ASK_USER,
			'Ask the user a multiple-choice question and wait for the answer. Use it when the request is ambiguous or a decision is theirs, instead of guessing or asking in plain text.',
			{
				multi_select: { description: 'Allow choosing several options', type: 'boolean' },
				options: {
					description: '2 to 6 short, distinct choices',
					items: { type: 'string' },
					type: 'array'
				},
				question: { description: 'The question, one sentence', type: 'string' }
			},
			['question', 'options']
		),
		tool(
			CLIENT_TOOL.FILE_BACKUPS,
			'List automatic backups of a file (newest first: id, time, kind). Kind "edit" is the version before an edit, "safety" the version a restore replaced.',
			{ path: { description: 'Path of the file', type: 'string' } },
			['path']
		),
		tool(
			CLIENT_TOOL.FILE_RESTORE,
			'Undo a change: put a file back to the version it had before the latest edit (repeat to go further back), or to a specific backup id. The version it replaces is kept as a safety copy (kind "safety") that a later call can restore by id.',
			{
				id: { description: 'Backup id from file_backups (default: the latest)', type: 'string' },
				path: { description: 'Path of the file', type: 'string' }
			},
			['path']
		)
	];
}

// -- ask_user arguments ------------------------------------------------------

export interface AskUserArgs {
	multi: boolean;
	options: string[];
	question: string;
}

export const ASK_USER_MIN_OPTIONS = 2;
export const ASK_USER_MAX_OPTIONS = 6;

export function parseAskUserArgs(args: Record<string, unknown>): AskUserArgs | { error: string } {
	const question = typeof args.question === 'string' ? args.question.trim() : '';

	if (!question) return { error: 'ask_user needs a non-empty "question".' };

	const raw = Array.isArray(args.options) ? args.options : [];
	const options: string[] = [];

	for (const item of raw) {
		const text = typeof item === 'string' ? item.trim() : '';

		if (text && !options.includes(text)) options.push(text);
	}

	if (options.length < ASK_USER_MIN_OPTIONS) {
		return { error: `ask_user needs at least ${ASK_USER_MIN_OPTIONS} distinct options.` };
	}

	return { multi: args.multi_select === true, options: options.slice(0, ASK_USER_MAX_OPTIONS), question };
}

// -- file backups (run through exec_shell_command on the server) -------------

/** POSIX single-quote a value so it is one literal shell word. */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

const BACKUP_DIR = '"$HOME/.cache/llama-undo"';
/** Newest backups kept; older ones are pruned on every backup. */
export const BACKUP_KEEP = 200;

const ID_RE = /^[0-9]+-[0-9]+$/;

export function isValidBackupId(id: string): boolean {
	return ID_RE.test(id);
}

/**
 * Snapshot a file (if it exists) before it is overwritten. Prints the backup id.
 * `kind` is `edit` for the copy before a tool changes a file, `safety` for the copy a restore takes of the version it replaces. Only `edit` backups are chosen by default and are consumed by a restore, so repeated undo walks back through history instead of flipping between two versions; a `safety` copy is restored only by naming its id (a redo).
 */
export function backupCommand(path: string, kind: 'edit' | 'safety' = 'edit'): string {
	return [
		`p=${shellQuote(path)}`,
		`[ -f "$p" ] || exit 0`,
		`d=${BACKUP_DIR}; mkdir -p "$d"`,
		`abs=$(realpath -m -- "$p")`,
		`id=$(date +%s%N | cut -c1-13)-$(printf %s "$abs" | cksum | cut -d' ' -f1)`,
		`cp -p -- "$p" "$d/$id.bak"`,
		`printf '%s\t%s\t%s\t%s\n' "$id" "$(date -Is)" "$abs" ${kind} >> "$d/index.tsv"`,
		`ls -1t "$d"/*.bak 2>/dev/null | tail -n +${BACKUP_KEEP + 1} | xargs -r rm --`,
		`echo "$id"`
	].join('; ');
}

/** Newest first: `id<TAB>time<TAB>kind`, at most 20 lines. */
export function listBackupsCommand(path: string): string {
	return [
		`p=${shellQuote(path)}`,
		`d=${BACKUP_DIR}`,
		`abs=$(realpath -m -- "$p")`,
		`[ -f "$d/index.tsv" ] || exit 0`,
		`awk -F'\t' -v a="$abs" '$3==a {print $1"\t"$2"\t"($4==""?"edit":$4)}' "$d/index.tsv" | tail -n 20 | tac`,
		`true`
	].join('; ');
}

export function restoreCommand(path: string, id: string | null): string {
	const pick = id
		? `id=${shellQuote(id)}`
		: `id=$(awk -F'\t' -v a="$abs" '$3==a && $4!="safety" {print $1}' "$d/index.tsv" 2>/dev/null | tail -n 1)`;

	return [
		`p=${shellQuote(path)}`,
		`d=${BACKUP_DIR}`,
		`abs=$(realpath -m -- "$p")`,
		pick,
		`[ -n "$id" ] && [ -f "$d/$id.bak" ] || { echo "no backup to restore"; exit 1; }`,
		`awk -F'\t' -v a="$abs" -v i="$id" '$1==i && $3==a {f=1} END {exit !f}' "$d/index.tsv" || { echo "backup does not belong to this file"; exit 1; }`,
		`kind=$(awk -F'\t' -v i="$id" '$1==i {print $4}' "$d/index.tsv" | tail -n 1)`,
		// own subshell: the backup reuses the variable names p, d, abs and id
		`(${backupCommand(path, 'safety')}) >/dev/null`,
		`cp -p -- "$d/$id.bak" "$p" || exit 1`,
		// a restored edit backup is spent, so the next undo reaches the one before it
		`if [ "$kind" != safety ]; then awk -F'\t' -v i="$id" '$1!=i' "$d/index.tsv" > "$d/index.tmp" && mv "$d/index.tmp" "$d/index.tsv"; rm -f -- "$d/$id.bak"; fi`,
		`echo "restored $p from backup $id"`
	].join('; ');
}
