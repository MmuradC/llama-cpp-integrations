/** The built-in file and shell tools run on the machine hosting llama-server. A chat can belong to another machine (the "device" chip) whose working folder does not exist here: the shell cannot start (`exit code: -1`, no output) and reads report "cannot stat file". Such calls get an explanation instead, so the model switches to remote_*. */

export interface RemoteDevice {
	kind: string;
	name: string;
}

export interface OtherMachine {
	/** The machine the chat's folder is on. */
	device: string;
	/** The machine the built-in tools run on. */
	host: string;
}

/** Non-null only when the chat is set to a configured remote device. A label the bridge does not know (a phone or browser name) proves nothing about where the folder is, so those calls run as before. */
export function otherMachine(
	chatDevice: string | null | undefined,
	devices: RemoteDevice[]
): OtherMachine | null {
	const host = devices.find((entry) => entry.kind === 'local')?.name;
	const target = devices.find((entry) => entry.name === chatDevice);

	if (!host || !target || target.kind === 'local') return null;

	return { device: target.name, host };
}

/** Browser-side tools that reach files through the server, so they share its limit. */
const VIA_SERVER = new Set(['read_media', 'file_backups', 'file_restore', 'job_start']);

/** Whether a call ends up on the llama-server machine. MCP and sandbox tools do not count. */
export function runsOnServer(toolName: string, toolSource: string | null): boolean {
	return toolSource === 'server' || (toolSource === 'browser' && VIA_SERVER.has(toolName));
}

function replacement(toolName: string, device: string, cwd: string): string {
	const target = `device="${device}"`;
	const run = `remote_exec with ${target} and cwd="${cwd}"`;

	switch (toolName) {
		case 'job_start':
		case 'exec_shell_command':
			return `Use ${run} for this command.`;
		case 'read_file':
		case 'read_media':
			return `Use remote_read with ${target} and an absolute path (text files only).`;
		case 'write_file':
			return `Use remote_write with ${target} and an absolute path.`;
		case 'edit_file':
			return `Use remote_read and then remote_write with ${target} and an absolute path.`;
		case 'file_backups':
		case 'file_restore':
			return 'Undo backups are not available for files on that machine.';
		default:
			return `Use remote_list with ${target}, or ${run}.`;
	}
}

/** The tool result the model gets in place of running the call on the wrong machine. */
export function wrongMachineMessage(toolName: string, machine: OtherMachine, cwd: string): string {
	const { device, host } = machine;

	return [
		`Not run: this chat's working folder ${cwd} is on "${device}", but ${toolName} only works on "${host}" (the llama.cpp server).`,
		'Nothing is broken. Do not retry it or the other built-in file and shell tools in this chat.',
		replacement(toolName, device, cwd),
		'If the remote_* tools are not in your tool list, tell the user to reload the page and check that the "remote" MCP server is enabled.',
		`If the folder is really on "${host}", the user can set this chat's device to "${host}".`
	].join('\n');
}
