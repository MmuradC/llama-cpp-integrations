/** One line saying what a running agentic flow is doing, for the work section: what a stall waits for, and for how long. */
import type { AgenticPhase } from '#lib/types/agentic.js';

export interface PhaseContext {
	/** Seconds since the phase began. */
	elapsedSec: number;
	/** The tool being run, when there is one. */
	executingToolName?: string | null;
	/** The tool whose permission card is waiting for a click. */
	pendingPermissionTool?: string | null;
	/** A multiple-choice question or a "continue?" card is waiting for the user. */
	pendingQuestion?: boolean;
	pendingContinue?: boolean;
}

function seconds(sec: number): string {
	if (sec < 60) return `${Math.max(0, Math.floor(sec))} s`;

	return `${Math.floor(sec / 60)} min ${Math.floor(sec % 60)} s`;
}

/** Text for the phase, or null when nothing is running. */
export function describePhase(phase: AgenticPhase | null, context: PhaseContext): string | null {
	// the user's turn comes first: the loop is parked until they answer
	if (context.pendingPermissionTool) return `Waiting for you: allow ${context.pendingPermissionTool}?`;
	if (context.pendingQuestion) return 'Waiting for your answer';
	if (context.pendingContinue) return 'Waiting for you to continue';

	if (!phase) return null;

	const time = seconds(context.elapsedSec);

	switch (phase) {
		case 'model':
			return `Waiting for the model - ${time}`;

		case 'device':
			return `Checking which machine the folder is on - ${time}`;

		case 'permission':
			return `Checking permission - ${time}`;

		case 'backup':
			return `Backing up the file before the edit - ${time}`;

		case 'tool':
			return `Running ${context.executingToolName || 'the tool'} - ${time}`;
	}
}
