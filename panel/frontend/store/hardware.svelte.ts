/** What this machine can load, read once from the panel; Discover rows use it to say whether a quant fits the GPU. The numbers belong to the panel host, which is where the router downloads to. */
import { PANEL_ORIGIN } from '../panel-origin';

/** Room the runtime needs beside the weights (context, buffers). */
const OVERHEAD_BYTES = 0.8 * 1024 ** 3;
/** The share of RAM a model can count on beside everything else running. */
const USABLE_RAM = 0.65;

export type Fit = 'gpu' | 'cpu' | 'no' | 'unknown';

class HardwareStore {
	vramMib = $state<number | null>(null);
	ramMib = $state<number | null>(null);
	private started = false;

	/** Reads the numbers once; later calls do nothing. */
	load(): void {
		if (this.started) return;

		this.started = true;

		void fetch(`${PANEL_ORIGIN}/api/local/hardware`)
			.then((res) => (res.ok ? res.json() : null))
			.then((data: { total_vram_mib?: number | null; total_ram_mib?: number | null } | null) => {
				this.vramMib = data?.total_vram_mib ?? null;
				this.ramMib = data?.total_ram_mib ?? null;
			})
			.catch(() => {
				// the panel may not be running: rows just show no verdict
			});
	}

	/** Whether `bytes` of weights fit in GPU memory, spill into RAM, or do not run. */
	fit(bytes: number): Fit {
		if (this.vramMib === null || !bytes) return 'unknown';

		const need = bytes + OVERHEAD_BYTES;

		if (need <= this.vramMib * 1024 ** 2) return 'gpu';

		const ram = this.ramMib === null ? 0 : this.ramMib * USABLE_RAM;

		return need <= (this.vramMib + ram) * 1024 ** 2 ? 'cpu' : 'no';
	}
}

export const hardwareStore = new HardwareStore();
