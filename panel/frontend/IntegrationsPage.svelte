<script lang="ts">
	// Integrations: this package's own settings, apart from llama.cpp's. Lives outside llama.cpp's tree (see ../README.md); the route file is ui/apps/chat/src/routes/panel/integrations/+page.svelte, reached from the right bar's Integrations row.
	// Everything here is a choice of this browser, kept in its localStorage; nothing is sent to the server.
	import { onMount } from 'svelte';
	import { sideSectionsStore, type SideSectionId } from '#lib/stores/side-sections.svelte.ts';
	import DevicesPanel from './store/DevicesPanel.svelte';
	import { toast } from '#lib/utils/panel-command-runtime.ts';
	import { PANEL_ORIGIN } from './panel-origin';
	import MemorySection from './MemorySection.svelte';
	import SettingToggle from './SettingToggle.svelte';
	import { NOTIFY_PROBLEMS, notifications, type NotifyResult } from './notifications/watch.svelte';

	// ---- notifications -----------------------------------------------------

	let problem = $state<Exclude<NotifyResult, 'ok'> | null>(null);

	function refreshProblem() {
		const support = notifications.support();

		problem = support === 'ok' ? null : support;
	}

	onMount(refreshProblem);

	async function toggleNotifications(wanted: boolean) {
		await notifications.toggle(wanted);
		refreshProblem();
	}

	async function sendTest() {
		const shown = await notifications.show('llama.cpp', 'This is a test notification.');

		if (!shown) toast.error('The browser did not show it. Check that notifications are allowed for this site.');
	}

	// ---- side sections -----------------------------------------------------

	const CARDS: { id: SideSectionId; label: string; description: string }[] = [
		{ id: 'media', label: 'Media', description: 'Images and files of the chat, at the left of it.' },
		{
			id: 'reasoning',
			label: 'Reasoning',
			description: 'What the model thought, written live, at the right of the chat.'
		},
		{
			id: 'work',
			label: 'Background tasks',
			description: 'The chat\'s tool calls with their command and output, at the right of the chat.'
		}
	];

	// the store is reactive, so a card hidden with its own x button shows here at once
	// ---- skills ------------------------------------------------------------

	interface SkillRow {
		bytes: number;
		description: string;
		dir: string;
		inline?: boolean;
		name: string;
		root: string;
		writable?: boolean;
	}

	interface SkillDraft {
		body: string;
		description: string;
		inline: boolean;
		isNew: boolean;
		name: string;
	}

	/** The skill being created or edited; null while the list is showing. */
	let draft = $state<SkillDraft | null>(null);
	let draftError = $state('');
	let draftSaving = $state(false);

	let skills = $state<SkillRow[]>([]);
	let skillDirs = $state<string[]>([]);
	let skillsError = $state('');
	let skillsLoading = $state(false);

	/** The model meets skills through its system prompt and the skill_read tool, so without this list a wrong or misplaced skill is invisible. The panel writes to one folder that outranks the others: editing a shipped skill makes a copy instead of touching the shipped file, and a delete moves the folder to .trash. */
	async function refreshSkills() {
		skillsLoading = true;
		skillsError = '';

		try {
			const response = await fetch(`${PANEL_ORIGIN}/api/skills`, {
				signal: AbortSignal.timeout(6000)
			});
			const data = (await response.json()) as {
				dirs?: string[];
				error?: string;
				skills?: SkillRow[];
			};

			if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);

			skills = data.skills ?? [];
			skillDirs = data.dirs ?? [];
		} catch (error) {
			skillsError = error instanceof Error ? error.message : String(error);
		} finally {
			skillsLoading = false;
		}
	}

	onMount(refreshSkills);

	function startNewSkill() {
		draftError = '';
		draft = { body: '', description: '', inline: false, isNew: true, name: '' };
	}

	async function startEditSkill(name: string) {
		draftError = '';

		try {
			const response = await fetch(`${PANEL_ORIGIN}/api/skills/${encodeURIComponent(name)}`, {
				signal: AbortSignal.timeout(6000)
			});
			const data = (await response.json()) as {
				body?: string;
				description?: string;
				error?: string;
				inline?: boolean;
			};

			if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);

			draft = {
				body: data.body ?? '',
				description: data.description ?? '',
				inline: data.inline === true,
				isNew: false,
				name
			};
		} catch (error) {
			skillsError = error instanceof Error ? error.message : String(error);
		}
	}

	async function saveSkill() {
		if (!draft || draftSaving) return;

		draftSaving = true;
		draftError = '';

		try {
			const response = await fetch(`${PANEL_ORIGIN}/api/skills`, {
				body: JSON.stringify({
					body: draft.body,
					description: draft.description,
					inline: draft.inline,
					name: draft.name.trim().toLowerCase()
				}),
				headers: { 'Content-Type': 'application/json' },
				method: 'POST',
				signal: AbortSignal.timeout(8000)
			});
			const data = (await response.json()) as { error?: string };

			if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);

			draft = null;
			await refreshSkills();
		} catch (error) {
			draftError = error instanceof Error ? error.message : String(error);
		} finally {
			draftSaving = false;
		}
	}

	/** The skill whose switch is being saved; the others wait for it. */
	let toggling = $state('');
	let toggleError = $state('');

	// the panel saves whole skills, so the text is read first and sent back unchanged
	async function setAlwaysOn(name: string, box: HTMLInputElement) {
		const wanted = box.checked;

		toggling = name;
		toggleError = '';

		try {
			const read = await fetch(`${PANEL_ORIGIN}/api/skills/${encodeURIComponent(name)}`, {
				signal: AbortSignal.timeout(6000)
			});
			const skill = (await read.json()) as { body?: string; description?: string; error?: string };

			if (!read.ok) throw new Error(skill.error ?? `HTTP ${read.status}`);

			const saved = await fetch(`${PANEL_ORIGIN}/api/skills`, {
				body: JSON.stringify({
					body: skill.body,
					description: skill.description,
					inline: wanted,
					name
				}),
				headers: { 'Content-Type': 'application/json' },
				method: 'POST',
				signal: AbortSignal.timeout(8000)
			});
			const data = (await saved.json()) as { error?: string };

			if (!saved.ok) throw new Error(data.error ?? `HTTP ${saved.status}`);

			await refreshSkills();
		} catch (error) {
			box.checked = !wanted;
			toggleError = error instanceof Error ? error.message : String(error);
		} finally {
			toggling = '';
		}
	}

	async function deleteSkill(skill: SkillRow) {
		if (
			!window.confirm(
				`Delete the skill "${skill.name}"?\n\nIts folder is moved to .trash next to the other skills, so it can be put back by hand.`
			)
		) {
			return;
		}

		try {
			const response = await fetch(`${PANEL_ORIGIN}/api/skills/${encodeURIComponent(skill.name)}`, {
				method: 'DELETE',
				signal: AbortSignal.timeout(8000)
			});
			const data = (await response.json()) as { error?: string };

			if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);

			await refreshSkills();
		} catch (error) {
			skillsError = error instanceof Error ? error.message : String(error);
		}
	}

	const showCard = (id: SideSectionId, shown: boolean) => sideSectionsStore.setHidden(id, !shown);
	const setReasoningInline = (inline: boolean) => sideSectionsStore.setReasoningInline(inline);
	const setToolsInline = (inline: boolean) => sideSectionsStore.setToolsInline(inline);
</script>

{#snippet section(title: string, intro: string)}
	<div>
		<h2 class="text-sm font-medium text-foreground">{title}</h2>
		<p class="text-xs text-muted-foreground">{intro}</p>
	</div>
{/snippet}

<div class="mx-auto flex max-w-4xl flex-col gap-4 p-6 max-md:pt-16" data-testid="integrations-page">
	<div>
		<h1 class="text-lg font-medium text-foreground">Integrations</h1>
		<p class="text-sm text-muted-foreground">
			Settings of this package, apart from llama.cpp's own. They apply to this browser only.
		</p>
	</div>

	<section class="flex flex-col gap-1 rounded-xl border border-border/60 p-4" data-testid="settings-notifications">
		{@render section('Notifications', 'Tells you when a reply is ready or waits for you, while this tab stays open.')}

		<SettingToggle
			checked={notifications.enabled}
			description="The tab has to stay open; a phone that suspends it cannot be reached."
			label="Notify me when a reply is ready or waits for me"
			onChange={toggleNotifications}
			testid="setting-notifications"
		/>

		{#if problem}
			<p class="text-xs text-destructive" data-testid="notifications-problem">{NOTIFY_PROBLEMS[problem]}</p>
		{/if}

		{#if problem === 'insecure'}
			<div class="flex flex-col gap-2 text-xs text-muted-foreground" data-testid="notifications-guide">
				<p>
					No https address? You can tell your browser to trust this one. A page cannot open these
					settings for you: type the address into the address bar yourself. It applies to that
					browser only.
				</p>

				<div>
					<p class="font-medium text-foreground">Firefox</p>
					<ol class="list-decimal pl-5">
						<li>Open <code class="select-all">about:config</code> and accept the warning.</li>
						<li>
							Search for <code class="select-all">dom.securecontext.allowlist</code>. If it is missing,
							add it as a String.
						</li>
						<li>
							Set it to <code class="select-all">{location.hostname}</code> (no http://, no port;
							separate several hosts with commas).
						</li>
						<li>Reload this page, turn notifications on and choose Allow.</li>
					</ol>
				</div>

				<div>
					<p class="font-medium text-foreground">Chrome, Edge, Brave</p>
					<ol class="list-decimal pl-5">
						<li>
							Open
							<code class="select-all">chrome://flags/#unsafely-treat-insecure-origin-as-secure</code>.
						</li>
						<li>Add <code class="select-all">{location.origin}</code> and set it to Enabled.</li>
						<li>Restart the browser, turn notifications on and choose Allow.</li>
					</ol>
				</div>

				<p>If the browser already blocked notifications here, reset that in the site permissions.</p>
			</div>
		{/if}

		{#if !notifications.enabled && problem !== 'unsupported'}
			<details class="text-xs text-muted-foreground" data-testid="notifications-permission-guide">
				<summary class="cursor-pointer hover:text-foreground">
					Firefox: no permission question appeared?
				</summary>
				<ol class="list-decimal pl-5 pt-1">
					<li>Click anywhere on this page and press <code>Ctrl+I</code> to open Page Info.</li>
					<li>Open the Permissions tab.</li>
					<li>At "Send notifications", untick "Use default".</li>
					<li>Choose Allow and close the window.</li>
					<li>Reload this page with <code>F5</code>.</li>
					<li>Turn notifications on, then use "Send a test notification".</li>
				</ol>
				<p class="pt-1">
					In a Firefox web app (FirefoxPWA) the address bar is hidden, and the question with it.
					To show the bar, set <code class="select-all">firefoxpwa.displayUrlBar</code> to 2 in
					<code class="select-all">about:config</code>.
				</p>
			</details>
		{/if}

		{#if notifications.enabled}
			<button
				class="self-start text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
				data-testid="notifications-test"
				onclick={sendTest}
				type="button"
			>
				Send a test notification
			</button>
		{/if}
	</section>

	<section class="flex flex-col gap-1 rounded-xl border border-border/60 p-4" data-testid="settings-sections">
		{@render section('Side sections', 'The cards beside the chat. Each card can also be hidden with its x button.')}

		{#each CARDS as card (card.id)}
			<SettingToggle
				checked={!sideSectionsStore.isHidden(card.id)}
				description={card.description}
				label={`Show the ${card.label} card`}
				onChange={(on) => showCard(card.id, on)}
				testid={`setting-card-${card.id}`}
			/>
		{/each}

		<SettingToggle
			checked={sideSectionsStore.reasoningInline}
			description="Draw the model's reasoning inside the chat, as llama.cpp does, and leave the card out."
			label="Reasoning in the chat instead of its card"
			onChange={setReasoningInline}
			testid="setting-reasoning-inline"
		/>
		<SettingToggle
			checked={sideSectionsStore.toolsInline}
			description="Draw every tool call with its whole command and output inside the chat."
			label="Tool calls in the chat instead of the Background tasks card"
			onChange={setToolsInline}
			testid="setting-tools-inline"
		/>
		<button
			class="self-start text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
			data-testid="sections-reset"
			onclick={() => sideSectionsStore.resetToDefaults()}
			type="button"
		>
			Restore the defaults
		</button>
	</section>

	<section class="flex flex-col gap-1 rounded-xl border border-border/60 p-4" data-testid="settings-devices">
		<DevicesPanel />
	</section>

	<section class="flex flex-col gap-1 rounded-xl border border-border/60 p-4" data-testid="settings-skills">
		{@render section('Skills', 'Reusable task procedures. Only the name and one line reach the model, and the full procedure is read when a task matches it. Always-on skills put their whole text in every request.')}

		{#if skillsError}
			<p class="text-xs text-destructive" data-testid="skills-error">
				Could not read the skills: {skillsError}
			</p>
		{:else if skills.length === 0}
			<p class="text-xs text-muted-foreground" data-testid="skills-empty">
				No skills yet. Each skill is a folder with a SKILL.md in
				{#each skillDirs.length > 0 ? skillDirs : ['~/.config/llama-ui/skills'] as dir, i (dir)}<code
						class="text-foreground">{dir}</code>{i === (skillDirs.length > 0 ? skillDirs.length : 1) - 1 ? '.' : ', '}{/each}
			</p>
		{:else}
			<!-- as many columns as the width holds, four at most: the floating window is narrow -->
			{#if toggleError}
				<p class="text-xs text-destructive" data-testid="skills-toggle-error">Could not change the skill: {toggleError}</p>
			{/if}
			<div class="@container">
				<ul class="grid grid-cols-1 gap-2 py-1 @sm:grid-cols-2 @2xl:grid-cols-4" data-testid="skills-list">
					{#each skills as skill (skill.dir)}
						<li class="flex min-w-0 flex-col gap-1 rounded-lg border border-border/60 p-3" title={skill.dir}>
							<code class="truncate text-sm text-foreground" title={skill.name}>{skill.name}</code>
							<label class="flex items-center gap-1.5 self-start text-[11px] text-muted-foreground" title="Put its whole text in every request (costs tokens each time)">
								<input
									checked={skill.inline === true}
									class="accent-foreground"
									data-testid="skill-always-on"
									disabled={toggling !== ''}
									onchange={(event) => void setAlwaysOn(skill.name, event.currentTarget)}
									type="checkbox"
								/>
								Always on
							</label>
							<span class="line-clamp-4 text-xs text-muted-foreground" title={skill.description}>
								{skill.description || 'No description in SKILL.md'}
							</span>
							<span class="mt-auto flex items-baseline gap-2 pt-1 text-xs text-muted-foreground">
								<span class="mr-auto">{skill.bytes} B</span>
								<button
									class="underline-offset-2 hover:text-foreground hover:underline"
									data-testid="skill-edit"
									onclick={() => startEditSkill(skill.name)}
									type="button"
								>
									Edit
								</button>
								{#if skill.writable}
									<button
										class="underline-offset-2 hover:text-destructive hover:underline"
										data-testid="skill-delete"
										onclick={() => deleteSkill(skill)}
										type="button"
									>
										Delete
									</button>
								{/if}
							</span>
						</li>
					{/each}
				</ul>
			</div>
		{/if}

		{#if draft}
			<form
				class="mt-2 flex flex-col gap-2 rounded-lg border border-border/60 p-3"
				data-testid="skill-form"
				{@attach (form: HTMLFormElement) => form.scrollIntoView({ block: 'nearest' })}
				onsubmit={(event) => {
					event.preventDefault();
					void saveSkill();
				}}
			>
				<label class="flex flex-col gap-1 text-xs text-muted-foreground">
					Name (lowercase letters, digits, - and _)
					<input
						class="h-8 rounded-md border border-input bg-transparent px-2 text-sm text-foreground disabled:opacity-60"
						data-testid="skill-name"
						disabled={!draft.isNew}
						bind:value={draft.name}
						placeholder="my-skill"
					/>
				</label>
				<label class="flex flex-col gap-1 text-xs text-muted-foreground">
					One line the model sees in the index
					<input
						class="h-8 rounded-md border border-input bg-transparent px-2 text-sm text-foreground"
						data-testid="skill-description"
						bind:value={draft.description}
						maxlength="300"
					/>
				</label>
				<label class="flex flex-col gap-1 text-xs text-muted-foreground">
					Procedure
					<textarea
						class="min-h-40 rounded-md border border-input bg-transparent px-2 py-1.5 font-mono text-xs text-foreground"
						data-testid="skill-body"
						bind:value={draft.body}
					></textarea>
				</label>
				<label class="flex items-center gap-2 text-xs text-muted-foreground">
					<input class="accent-foreground" data-testid="skill-inline" type="checkbox" bind:checked={draft.inline} />
					Always on: put the whole text in every request (costs tokens each time)
				</label>
				{#if draftError}
					<p class="text-xs text-destructive" data-testid="skill-form-error">{draftError}</p>
				{/if}
				<div class="flex gap-3">
					<button
						class="rounded-md bg-foreground px-3 py-1 text-xs text-background disabled:opacity-60"
						data-testid="skill-save"
						disabled={draftSaving}
						type="submit"
					>
						{draftSaving ? 'Saving...' : 'Save'}
					</button>
					<button
						class="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
						onclick={() => (draft = null)}
						type="button"
					>
						Cancel
					</button>
				</div>
			</form>
		{/if}

		<div class="flex gap-4">
			<button
				class="self-start text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
				data-testid="skill-new"
				disabled={draft !== null}
				onclick={startNewSkill}
				type="button"
			>
				New skill
			</button>
		<button
			class="self-start text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
			data-testid="skills-refresh"
			disabled={skillsLoading}
			onclick={refreshSkills}
			type="button"
		>
			{skillsLoading ? 'Reading...' : 'Refresh'}
		</button>
		</div>
	</section>

	<MemorySection />
</div>
