/** HostToolsService: asks the panel which machine a chat's folder is on, before a built-in tool runs on the server. Every lookup failure means "run it as before": a panel that is down must never stop the tools. */
import { PANEL_ORIGIN } from '@mcp-panel/panel-origin';
import { otherMachine, wrongMachineMessage, type RemoteDevice } from '#lib/utils/host-tools.ts';

const TIMEOUT_MS = 4000;
const DEVICES_TTL_MS = 60_000;

/** The conversation fields the check needs; `toolDevice` is the panel's own. */
export interface HostToolsChat {
	cwd?: string | null;
	id?: string;
	toolDevice?: string | null;
}

let cachedDevices: { at: number; list: RemoteDevice[] } | null = null;

async function getJson<T>(path: string): Promise<T> {
	const response = await fetch(`${PANEL_ORIGIN}${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });

	if (!response.ok) throw new Error(`GET ${path} -> HTTP ${response.status}`);

	return (await response.json()) as T;
}

async function remoteDevices(): Promise<RemoteDevice[]> {
	if (cachedDevices && Date.now() - cachedDevices.at < DEVICES_TTL_MS) return cachedDevices.list;

	const data = await getJson<{ devices?: RemoteDevice[] }>('/api/remote/devices');

	cachedDevices = { at: Date.now(), list: data.devices ?? [] };

	return cachedDevices.list;
}

export class HostToolsService {
	static invalidate(): void {
		cachedDevices = null;
	}

	/** The explanation to return instead of running `toolName` on the server, or null when it should run. A chat without a working folder is never blocked. */
	static async refusal(toolName: string, chat: HostToolsChat | null | undefined): Promise<string | null> {
		const cwd = chat?.cwd?.trim();

		if (!chat?.id || !cwd) return null;

		try {
			// the panel's map is the authority; the row's field is its older copy
			const stored = await getJson<{ device?: string | null }>(
				`/api/store/chat-device?chat=${encodeURIComponent(chat.id)}`
			);
			const device = stored.device || chat.toolDevice;

			if (!device) return null;

			const machine = otherMachine(device, await remoteDevices());

			return machine ? wrongMachineMessage(toolName, machine, cwd) : null;
		} catch (error) {
			console.warn('[host-tools] could not check the chat device:', error);

			return null;
		}
	}
}
