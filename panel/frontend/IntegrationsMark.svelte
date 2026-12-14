<script lang="ts">
	// The brand mark for this integration set, imported by relative path: this file is outside ui/apps/chat, so `$lib` never reaches the PNG (shipped in panel/frontend/assets).
	// Transparent-backed variant. The source is a black plate (corners opaque rgb(17,17,17)) with white strokes, which showed as a dark square around the mark in the top row, and the artwork has ~17-18% padding that -trim cannot remove.
	// Stripping the plate (-fuzz 22% -fill none -opaque black, so corners are alpha 0) keeps the shape's proportions and leaves no border.
	import integrationsLogo from './assets/llama-cpp-integrations-logo-clear.png';

	// Same prop contract as misc/Logo.svelte (class + style only), so it fits ActionIcon's `<IconComponent class={iconSize} />` and a plain wordmark row.
	let { class: className = '', style = '' } = $props();
</script>

<img
	src={integrationsLogo}
	{style}
	alt="llama.cpp integrations"
	class="{className}"
	draggable="false"
/>

<style>
	/**
	 * No width/height in this block: it declared `width: var(--size, 1em)`, ActionIcon passes a class and no style, so the 1em fallback won and a scoped rule beats a utility class, silently discarding every iconSize change (h-12 w-12 rendered 14 px).
	 * Sizing is the caller's job: h-N and w-N utilities (ActionIcon) or an inline --size (wordmark). display:block stays: without it the inline-image baseline gap makes a box-sized image a few px taller.
	 */
	img {
		object-fit: contain;
		display: block;
	}
</style>
