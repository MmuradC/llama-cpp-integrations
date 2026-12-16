/**
 * The panel as an extension of the app: its slash commands join the chat form's `/` picker, and its
 * browser-side tools (memory, plan, jobs, asking the user, undoing edits) are one more tool source.
 * Registered at startup from stores/init.ts, so the app's own code knows nothing of either.
 */
import type { Extension } from '#lib/extensions/types.ts';
import { panelComposerCommands } from '../chat-commands';
import { panelToolProvider } from './tools';

const panelExtension: Extension = {
	activate(ctx) {
		ctx.contribute('tools', panelToolProvider);

		for (const command of panelComposerCommands()) ctx.contribute('composerCommands', command);
	}
};

export default panelExtension;
