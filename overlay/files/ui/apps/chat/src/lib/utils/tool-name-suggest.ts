/** Turn "Unknown tool: x" into something a model can act on. The bare error never said which name to use, so a model that misspelled a tool repeated it (`exec_command` was rejected 19 times in one setup's history). Listing the closest real names lets the next call be right. */

const MAX_SUGGESTIONS = 5;

/** Plain similarity: shared prefix or containment, then shortest edit-ish distance. */
function score(wanted: string, candidate: string): number {
	const a = wanted.toLowerCase();
	const b = candidate.toLowerCase();

	if (a === b) return 0;
	if (b.includes(a) || a.includes(b)) return 1;

	let prefix = 0;

	while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;

	if (prefix >= 4) return 2;

	const partsA = new Set(a.split(/[_\-.:/]/).filter(Boolean));
	const partsB = b.split(/[_\-.:/]/).filter(Boolean);
	const shared = partsB.filter((part) => partsA.has(part)).length;

	return shared > 0 ? 3 : Number.POSITIVE_INFINITY;
}

/** " Did you mean: a, b?" or an empty string when nothing is close. */
export function suggestToolNames(wanted: string, available: string[]): string {
	if (!wanted || available.length === 0) return '';

	const ranked = available
		.map((name) => ({ name, rank: score(wanted, name) }))
		.filter((entry) => Number.isFinite(entry.rank))
		.sort((x, y) => x.rank - y.rank || x.name.length - y.name.length)
		.slice(0, MAX_SUGGESTIONS)
		.map((entry) => entry.name);

	return ranked.length > 0 ? ` Did you mean: ${ranked.join(', ')}?` : '';
}
