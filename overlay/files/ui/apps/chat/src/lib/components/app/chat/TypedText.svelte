<script lang="ts">
	/** Text typed out letter by letter, with a text cursor, while work is going on. */
	interface Props {
		text: string;
	}

	let { text }: Props = $props();

	const TYPE_MS = 20;

	let typed = $state(0);

	$effect(() => {
		const total = text.length;

		if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
			typed = total;

			return;
		}

		typed = 0;

		const timer = setInterval(() => {
			typed += 1;

			if (typed >= total) clearInterval(timer);
		}, TYPE_MS);

		return () => clearInterval(timer);
	});
</script>

{text.slice(0, typed)}<span class:idle={typed >= text.length} aria-hidden="true" class="caret"
></span>

<style>
	/* a text cursor: a thin line, solid while typing, blinking once it stops */
	.caret {
		display: inline-block;
		width: 1.5px;
		height: 1.15em;
		margin-left: 1px;
		vertical-align: text-bottom;
		background: currentColor;
	}

	.caret.idle {
		animation: blink 1.06s step-end infinite;
	}

	@keyframes blink {
		50% {
			opacity: 0;
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.caret.idle {
			animation: none;
		}
	}
</style>
