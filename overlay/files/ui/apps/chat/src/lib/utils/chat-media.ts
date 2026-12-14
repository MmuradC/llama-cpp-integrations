/** The media of one conversation, for the side section that shows thumbnails: what the user attached plus what tools brought back (screenshots, generated images, files). */
import { AttachmentType } from '#lib/enums/index.ts';
import type { DatabaseMessage, DatabaseMessageExtra } from '#lib/types/index.ts';

export type ChatMediaKind = 'image' | 'video' | 'audio' | 'pdf' | 'text';

export interface ChatMediaItem {
	/** The attachment itself, as the message stores it (what the preview dialog takes). */
	extra: DatabaseMessageExtra;
	/** `${messageId}:${index}`, stable while the message keeps its attachments. */
	id: string;
	kind: ChatMediaKind;
	messageId: string;
	name: string;
	/** Who put it in the chat: the user, or an assistant/tool message. */
	source: 'you' | 'tool';
	/** Something the browser can show or play; null for a file with no preview. */
	src: string | null;
	timestamp: number;
}

type MessageWithMedia = Pick<DatabaseMessage, 'id' | 'role' | 'timestamp'> & {
	extra?: DatabaseMessage['extra'];
};

function dataUrl(mimeType: string, base64: string): string {
	return base64.startsWith('data:') ? base64 : `data:${mimeType};base64,${base64}`;
}

/** The item for one attachment, or null for kinds that are not media (MCP prompts and resources). */
function toItem(
	extra: DatabaseMessageExtra,
	message: MessageWithMedia,
	index: number
): ChatMediaItem | null {
	const base = {
		extra,
		id: `${message.id}:${index}`,
		messageId: message.id,
		name: extra.name,
		source: message.role === 'user' ? ('you' as const) : ('tool' as const),
		timestamp: message.timestamp
	};

	switch (extra.type) {
		case AttachmentType.IMAGE:
			return { ...base, kind: 'image', src: extra.base64Url || null };

		case AttachmentType.VIDEO:
			return { ...base, kind: 'video', src: dataUrl(extra.mimeType, extra.base64Data) };

		case AttachmentType.AUDIO:
			return { ...base, kind: 'audio', src: dataUrl(extra.mimeType, extra.base64Data) };

		case AttachmentType.PDF:
			// the first rendered page, when the file was turned into images
			return { ...base, kind: 'pdf', src: extra.images?.[0] ?? null };

		case AttachmentType.TEXT:
		case AttachmentType.LEGACY_CONTEXT:
			return { ...base, kind: 'text', src: null };

		default:
			return null;
	}
}

/** Same file, same bytes: a screenshot that was re-attached or branched counts once. */
function fingerprint(item: ChatMediaItem): string {
	const src = item.src ?? '';

	return `${item.kind}|${item.name}|${src.length}|${src.slice(-48)}`;
}

/** Every attachment of the given messages (oldest first, as the chat holds them), newest first, each distinct file once. */
export function collectChatMedia(messages: readonly MessageWithMedia[]): ChatMediaItem[] {
	const seen = new Set<string>();
	const items: ChatMediaItem[] = [];

	for (let m = messages.length - 1; m >= 0; m--) {
		const message = messages[m];
		const extras = message.extra;

		if (!extras || extras.length === 0 || message.role === 'system') continue;

		// within one message keep the order the user attached them in
		for (let i = 0; i < extras.length; i++) {
			const item = toItem(extras[i], message, i);

			if (!item) continue;

			const key = fingerprint(item);

			if (seen.has(key)) continue;

			seen.add(key);
			items.push(item);
		}
	}

	return items;
}
