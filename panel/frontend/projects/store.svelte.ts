/**
 * projectsStore: what a group carries beyond its name. llama.cpp's Groups sort chats into sidebar sections; this keeps the rest, keyed by group id: instructions, memories, working directory, model, permission mode and pending memory proposals. Which chat is in which group is Groups' own `conversation.groupId`.
 * It also keeps the groups themselves the same on every device (Groups does not sync): see reconcileGroups(). Everything lives in the panel's own IndexedDB (./db.ts); app conversations are only read, and its public stores are only called to apply settings to a new chat.
 */

import { DatabaseService } from '#lib/services/database.service.ts';
import { conversationsStore, groupsStore } from '#lib/stores/index.ts';
import { loadAll, panelDb, STORE_PROPOSALS, STORE_PROJECTS } from './db';
import { startProjectsSync } from './sync';
import type { DatabaseConversation } from '#lib/types/index.ts';
import type { MemoryProposal, Project, ProjectMemory } from './types';

const SEEN_KEY = 'llamaPanel.groups.seen';
const MIGRATED_KEY = 'llamaPanel.projects.movedToGroups';
const BACKUP_KEY = 'llamaPanel.projects.backup';

function newId(): string {
	// crypto.randomUUID() exists only in secure contexts, and the panel is often opened over plain HTTP on a tailnet/LAN. Build a v4 UUID from getRandomValues(), which has no such restriction.
	if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
		return crypto.randomUUID();
	}

	const bytes = new Uint8Array(16);

	if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
		crypto.getRandomValues(bytes);
	} else {
		for (let i = 0; i < bytes.length; i++) {
			bytes[i] = Math.floor(Math.random() * 256);
		}
	}

	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;

	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class ProjectsStore {
	projects = $state<Project[]>([]);
	proposals = $state<MemoryProposal[]>([]);
	loaded = $state(false);
	error = $state('');

	/** Most recently touched first - same ordering the app uses for chats. */
	get orderedProjects(): Project[] {
		return [...this.projects].sort((a, b) => b.lastModified - a.lastModified);
	}

	async initialize(): Promise<void> {
		if (this.loaded) return;

		try {
			await groupsStore.initialize();
			await this.reload();

			try {
				await this.migrateFromProjects();
			} catch (error) {
				// the old projects and the backup stay; the next start tries again
				console.warn('[projects] moving projects into groups failed:', error);
			}

			await this.reload();
			// only now may groups be reconciled: the move above owns them until it is done
			this.loaded = true;
			// the same groups, with their settings, on every device
			startProjectsSync(async () => {
				await this.reload();
				this.syncedOnce = true;
				await this.reconcileGroups(true);
			});
		} catch (error) {
			this.error = error instanceof Error ? error.message : String(error);
		}
	}

	private async reload(): Promise<void> {
		const { projects, proposals } = await loadAll();

		this.projects = projects;
		this.proposals = proposals;
	}

	projectById(projectId: string): Project | null {
		return this.projects.find((p) => p.id === projectId) ?? null;
	}

	/** The settings of the group a conversation is in, or null for "no group". */
	projectOf(convId: string): Project | null {
		const groupId = conversationsStore.conversations.find((c) => c.id === convId)?.groupId;

		return groupId ? this.projectById(groupId) : null;
	}

	/** The chats inside a group, newest first. */
	chatsOf(groupId: string): DatabaseConversation[] {
		return conversationsStore.conversations
			.filter((c) => c.groupId === groupId)
			.sort((a, b) => b.lastModified - a.lastModified);
	}

	proposalsFor(projectId: string): MemoryProposal[] {
		return this.proposals.filter((p) => p.projectId === projectId);
	}

	/** What a new group starts with: nothing inherited. */
	private blank(id: string, name: string, at: number): Project {
		return {
			createdAt: at,
			cwd: null,
			id,
			instructions: '',
			lastModified: at,
			memories: [],
			model: null,
			name,
			permissionMode: null
		};
	}

	/** Save a group's settings, creating the record the first time. */
	async saveSettings(groupId: string, patch: Partial<Project>): Promise<void> {
		const name = patch.name ?? groupsStore.get(groupId)?.name ?? 'Untitled group';
		const base = this.projectById(groupId) ?? this.blank(groupId, name, Date.now());
		const updated: Project = { ...base, ...patch, id: groupId, lastModified: Date.now() };

		await panelDb.put(STORE_PROJECTS, updated);
		this.projects = [...this.projects.filter((p) => p.id !== groupId), updated];
	}

	async updateProject(projectId: string, patch: Partial<Project>): Promise<void> {
		await this.saveSettings(projectId, patch);
	}

	/** A deleted group takes its settings and pending proposals with it; its chats stay. */
	async forgetGroup(groupId: string): Promise<void> {
		await Promise.all([
			panelDb.delete(STORE_PROJECTS, groupId),
			...this.proposalsFor(groupId).map((p) => panelDb.delete(STORE_PROPOSALS, p.id))
		]);

		this.projects = this.projects.filter((p) => p.id !== groupId);
		this.proposals = this.proposals.filter((p) => p.projectId !== groupId);
		this.rememberSeen(groupId, false);
	}

	/** Make the group row for a record; a row that already exists is fine. */
	private async createGroupFor(project: Project): Promise<void> {
		try {
			await DatabaseService.createGroup({
				createdAt: project.createdAt,
				id: project.id,
				name: project.name,
				updatedAt: project.lastModified
			});
		} catch (error) {
			if ((error as { name?: string })?.name !== 'ConstraintError') throw error;
		}
	}

	private seenGroups(): Set<string> {
		try {
			return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) ?? '[]') as string[]);
		} catch {
			return new Set();
		}
	}

	private rememberSeen(groupId: string, on: boolean): void {
		const seen = this.seenGroups();

		if (on) seen.add(groupId);
		else seen.delete(groupId);

		try {
			localStorage.setItem(SEEN_KEY, JSON.stringify([...seen]));
		} catch {
			/* private mode: the next start asks again */
		}
	}

	/** One-time move from Projects: each project becomes the group of the same id and its chats join it. Old projects and assignments are first copied to a localStorage backup; the assignments stay after the move. */
	private async migrateFromProjects(): Promise<void> {
		if (localStorage.getItem(MIGRATED_KEY)) return;

		const { assignments, projects } = await loadAll();

		if (projects.length > 0 || assignments.length > 0) {
			try {
				localStorage.setItem(BACKUP_KEY, JSON.stringify({ assignments, projects }));
			} catch {
				return; // no backup, no move
			}
		}

		for (const project of projects) {
			if (!groupsStore.get(project.id)) {
				await this.createGroupFor(project);
			}
		}

		await groupsStore.reload();

		// the chats must be loaded before they can be put in a group
		await conversationsStore.initialize();

		const known = new Set(conversationsStore.conversations.map((c) => c.id));

		for (const assignment of assignments) {
			if (known.has(assignment.convId) && groupsStore.get(assignment.projectId)) {
				await conversationsStore.setConversationGroup(assignment.convId, assignment.projectId);
			}
		}

		localStorage.setItem(MIGRATED_KEY, '1');
	}

	private reconciling = false;

	/** Keep groups the same on every device. A record whose group is missing here was made on another device (or is a former project): create the group. A group with no record gets one, unless this device had one before (another device deleted it). Only after the first sync, so a record still on its way is not overwritten by an empty one. */
	async reconcileGroups(afterSync = false): Promise<void> {
		if (!this.loaded || !groupsStore.isInitialized || this.reconciling) return;

		this.reconciling = true;

		try {
			let created = false;

			for (const project of this.projects) {
				if (groupsStore.get(project.id)) continue;

				await this.createGroupFor(project);
				created = true;
			}

			if (created) await groupsStore.reload();

			const seen = this.seenGroups();

			for (const group of [...groupsStore.groups]) {
				const record = this.projectById(group.id);

				if (record) {
					this.rememberSeen(group.id, true);

					if (record.name !== group.name) {
						if (record.lastModified > group.updatedAt) await groupsStore.rename(group.id, record.name);
						else await this.saveSettings(group.id, { name: group.name });
					}

					continue;
				}

				if (seen.has(group.id)) {
					await groupsStore.remove(group.id); // deleted on another device
					this.rememberSeen(group.id, false);
				} else if (afterSync || this.syncedOnce) {
					await this.saveSettings(group.id, { name: group.name });
					this.rememberSeen(group.id, true);
				}
			}
		} finally {
			this.reconciling = false;
		}
	}

	syncedOnce = false;

	async addMemory(projectId: string, text: string, sourceConvId: string | null): Promise<void> {
		const trimmed = text.trim();

		if (!trimmed) return;

		if (!this.projectById(projectId)) await this.saveSettings(projectId, {});

		const project = this.projectById(projectId);

		if (!project) return;

		const memory: ProjectMemory = {
			createdAt: Date.now(),
			id: newId(),
			sourceConvId,
			text: trimmed
		};

		await this.updateProject(projectId, { memories: [...project.memories, memory] });
	}

	async removeMemory(projectId: string, memoryId: string): Promise<void> {
		const project = this.projectById(projectId);

		if (!project) return;

		await this.updateProject(projectId, {
			memories: project.memories.filter((m) => m.id !== memoryId)
		});
	}

	/** Store model-suggested memories as proposals; nothing is remembered until approved. */
	async addProposals(projectId: string, convId: string, texts: string[]): Promise<void> {
		const project = this.projectById(projectId);

		if (!project) return;

		const known = new Set(project.memories.map((m) => m.text.toLowerCase()));
		const already = new Set(
			this.proposalsFor(projectId).map((p) => p.text.toLowerCase())
		);
		const fresh = texts
			.map((t) => t.trim())
			.filter((t) => t.length > 0)
			.filter((t) => !known.has(t.toLowerCase()) && !already.has(t.toLowerCase()));

		if (fresh.length === 0) return;

		const proposals: MemoryProposal[] = fresh.map((text) => ({
			convId,
			createdAt: Date.now(),
			id: newId(),
			projectId,
			text
		}));

		await Promise.all(proposals.map((p) => panelDb.put(STORE_PROPOSALS, p)));
		this.proposals = [...this.proposals, ...proposals];
	}

	async approveProposal(proposalId: string): Promise<void> {
		const proposal = this.proposals.find((p) => p.id === proposalId);

		if (!proposal) return;

		await this.addMemory(proposal.projectId, proposal.text, proposal.convId);
		await this.rejectProposal(proposalId);
	}

	async rejectProposal(proposalId: string): Promise<void> {
		await panelDb.delete(STORE_PROPOSALS, proposalId);
		this.proposals = this.proposals.filter((p) => p.id !== proposalId);
	}

	async approveAll(projectId: string): Promise<void> {
		for (const proposal of this.proposalsFor(projectId)) {
			await this.approveProposal(proposal.id);
		}
	}

	async rejectAll(projectId: string): Promise<void> {
		for (const proposal of this.proposalsFor(projectId)) {
			await this.rejectProposal(proposal.id);
		}
	}
}

export const projectsStore = new ProjectsStore();
