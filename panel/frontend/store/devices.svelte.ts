/** The Devices list: which machines use llama.cpp now, what they have open, and whether they are online. A read-only view of the server; the heartbeat that fills it is in ./StoreSync.svelte. */
import { deviceName, setDeviceName } from './device';
import { PANEL_ORIGIN } from '../panel-origin';
import { getJson } from './net';

export type StoreDevice = {
	id: string;
	name: string;
	platform: string;
	chat: string | null;
	model: string | null;
	last_seen: number;
	online: boolean;
};

export type RemoteDevice = {
	name: string;
	kind: string;
	online: boolean;
	roots?: string[];
	ssh?: string;
};

class DevicesStore {
	devices = $state<StoreDevice[]>([]);
	error = $state('');
	mine = $state(deviceName());
	remote = $state<RemoteDevice[]>([]);

	async refresh(): Promise<void> {
		const result = await getJson<{ devices: StoreDevice[] }>('/devices').catch(() => null);

		if (result?.devices) {
			this.devices = result.devices;
			this.error = '';
		} else {
			this.error = 'panel unreachable';
		}
	}

	/** The machines `remote_*` can run on (the server locally, others over SSH). The chip lists them too: they are tool targets even when no browser there has registered. */
	async refreshRemote(): Promise<void> {
		try {
			const res = await fetch(`${PANEL_ORIGIN}/api/remote/devices`);

			if (!res.ok) return;

			const data = (await res.json()) as { devices?: RemoteDevice[] };

			this.remote = data.devices ?? [];
		} catch {
			/* the chip still works with whatever it has */
		}
	}

	/** Add or change a machine the tools reach over SSH; returns what to tell the user. */
	async saveRemote(name: string, ssh: string, roots: string[]): Promise<string> {
		const res = await fetch(`${PANEL_ORIGIN}/api/remote/devices`, {
			body: JSON.stringify({ name, roots, ssh }),
			headers: { 'Content-Type': 'application/json' },
			method: 'POST'
		});
		const data = (await res.json().catch(() => ({}))) as {
			error?: string;
			reachable?: boolean;
			detail?: string;
		};

		if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);

		await this.refreshRemote();

		return data.reachable
			? `${name} added; the server can log in to it.`
			: `${name} added, but the server cannot log in yet: ${data.detail || 'no answer'}`;
	}

	async removeRemote(name: string): Promise<void> {
		await this.remove(`${PANEL_ORIGIN}/api/remote/devices/${encodeURIComponent(name)}`);
		await this.refreshRemote();
	}

	async forget(id: string): Promise<void> {
		await this.remove(`${PANEL_ORIGIN}/api/store/devices/${encodeURIComponent(id)}`);
		await this.refresh();
	}

	private async remove(url: string): Promise<void> {
		const res = await fetch(url, { method: 'DELETE' });

		if (res.ok) return;

		const data = (await res.json().catch(() => ({}))) as { error?: string };

		throw new Error(data.error ?? `HTTP ${res.status}`);
	}

	rename(name: string): void {
		setDeviceName(name);
		this.mine = deviceName();
	}
}

export const devicesStore = new DevicesStore();
