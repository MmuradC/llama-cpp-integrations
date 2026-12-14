<script lang="ts">
	// A group's settings: what a chat started in the group inherits (instructions, memories, working directory, model, permission mode). The name is the group's own (Rename in its menu).
	import { Button } from '@ggml-org/llama-ui/ui/button';
	import * as Dialog from '@ggml-org/llama-ui/ui/dialog';
	import { Input } from '@ggml-org/llama-ui/ui/input';
	import { modelsStore } from '#lib/stores/index.ts';
	import { toast, Trash2 } from '#lib/utils/panel-command-runtime.ts';
	import { projectsStore } from './store.svelte';
	import type { ProjectPermissionMode } from './types';

	interface Props {
		groupId: string;
		groupName: string;
		open?: boolean;
	}

	let { groupId, groupName, open = $bindable(false) }: Props = $props();

	const project = $derived(projectsStore.projectById(groupId));

	const MODES: ProjectPermissionMode[] = ['manual', 'accept-edits', 'auto'];

	let draftInstructions = $state('');
	let draftCwd = $state('');
	let draftModel = $state('');
	let draftMode = $state<ProjectPermissionMode | ''>('');
	let newMemory = $state('');
	let saving = $state(false);

	const modelNames = $derived(
		((modelsStore.models ?? []) as { model: string }[]).map((m) => m.model)
	);

	// Load the project into the draft whenever the dialog opens, so editing an
	// existing project starts from its values and creating starts empty.
	$effect(() => {
		if (!open) return;

		draftInstructions = project?.instructions ?? '';
		draftCwd = project?.cwd ?? '';
		draftModel = project?.model ?? '';
		draftMode = project?.permissionMode ?? '';
		newMemory = '';
	});

	async function save(): Promise<void> {
		saving = true;

		try {
			await projectsStore.saveSettings(groupId, {
				cwd: draftCwd.trim() || null,
				instructions: draftInstructions,
				model: draftModel.trim() || null,
				permissionMode: draftMode || null
			});
			toast.success(`Saved "${groupName}"`);
			open = false;
		} catch (error) {
			toast.error('Could not save the group settings', {
				description: error instanceof Error ? error.message : String(error)
			});
		} finally {
			saving = false;
		}
	}

	async function addMemory(): Promise<void> {
		const text = newMemory.trim();

		if (!text) return;

		await projectsStore.addMemory(groupId, text, null);
		newMemory = '';
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="flex max-h-[calc(100vh-4rem)] flex-col gap-3 overflow-y-auto max-md:w-[calc(100vw-2rem)] max-md:max-w-[calc(100vw-2rem)] sm:max-w-xl">
		<Dialog.Header class="max-md:px-8">
			<Dialog.Title>Settings for {groupName}</Dialog.Title>
		</Dialog.Header>

		<label class="flex flex-col gap-1">
			<span class="text-muted-foreground text-xs font-medium">Instructions</span>
			<textarea
				bind:value={draftInstructions}
				class="border-input bg-background placeholder:text-muted-foreground focus-visible:ring-ring min-h-24 w-full rounded-md border px-3 py-2 text-sm focus-visible:ring-2 focus-visible:outline-none"
				placeholder="What this group is about, conventions to follow, how you want answers."
			></textarea>
			<span class="text-muted-foreground/70 text-[11px]">
				Added to the system prompt of chats started in this group - not to your global system
				message, so other chats are untouched.
			</span>
		</label>

		<div class="grid gap-3 sm:grid-cols-2">
			<label class="flex flex-col gap-1">
				<span class="text-muted-foreground text-xs font-medium">Working directory</span>
				<Input bind:value={draftCwd} placeholder="/home/you/work" />
			</label>

			<label class="flex flex-col gap-1">
				<span class="text-muted-foreground text-xs font-medium">Model</span>
				<Input bind:value={draftModel} placeholder="model name" list="project-model-names" />
				<datalist id="project-model-names">
					{#each modelNames as modelName (modelName)}
						<option value={modelName}></option>
					{/each}
				</datalist>
			</label>
		</div>

		<div class="flex flex-col gap-1">
			<span class="text-muted-foreground text-xs font-medium">Permission mode</span>
			<div class="flex flex-wrap gap-1">
				<Button
					variant={draftMode === '' ? 'secondary' : 'ghost'}
					size="sm"
					class="h-7 text-[11px]"
					onclick={() => (draftMode = '')}
				>
					Leave as-is
				</Button>
				{#each MODES as mode (mode)}
					<Button
						variant={draftMode === mode ? 'secondary' : 'ghost'}
						size="sm"
						class="h-7 text-[11px]"
						onclick={() => (draftMode = mode)}
					>
						{mode}
					</Button>
				{/each}
			</div>
		</div>

		<div class="flex flex-col gap-1">
			<span class="text-muted-foreground text-xs font-medium">Memories</span>

			{#if project?.memories.length}
				<ul class="flex flex-col gap-1">
					{#each project.memories as memory (memory.id)}
						<li class="bg-muted/50 flex items-start gap-2 rounded-md px-2 py-1">
							<span class="min-w-0 flex-1 text-xs leading-relaxed">{memory.text}</span>
							<button
								type="button"
								class="text-muted-foreground hover:text-destructive shrink-0"
								title="Remove memory"
								aria-label="Remove memory"
								onclick={() => projectsStore.removeMemory(groupId, memory.id)}
							>
								<Trash2 class="h-3 w-3" />
							</button>
						</li>
					{/each}
				</ul>
			{:else}
				<p class="text-muted-foreground/70 text-[11px]">
					No memories yet. Memories are facts every chat in this group should know; the model
					will suggest some after a chat, and you approve them.
				</p>
			{/if}

			<div class="flex items-center gap-1">
				<Input bind:value={newMemory} placeholder="Add a memory..." />
				<Button
					variant="secondary"
					size="sm"
					class="h-8 shrink-0"
					onclick={addMemory}
				>
					Add
				</Button>
			</div>
		</div>

		<div class="flex justify-end gap-2 pt-1">
			<Button variant="ghost" onclick={() => (open = false)}>Cancel</Button>
			<Button disabled={saving} onclick={save}>Save</Button>
		</div>
	</Dialog.Content>
</Dialog.Root>
