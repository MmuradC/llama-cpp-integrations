import { describe, expect, it } from 'vitest';
import { AttachmentType } from '#lib/enums/index.ts';
import { collectChatMedia } from '#lib/utils/chat-media.ts';

const message = (id: string, role: string, timestamp: number, extra?: unknown[]) =>
	({ extra, id, role, timestamp }) as never;

const image = (name: string, base64Url: string) => ({ base64Url, name, type: AttachmentType.IMAGE });

describe('collectChatMedia', () => {
	it('is empty for a chat without attachments', () => {
		expect(collectChatMedia([])).toEqual([]);
		expect(collectChatMedia([message('a', 'user', 1), message('b', 'assistant', 2, [])])).toEqual([]);
	});

	it('lists the newest first and says who attached it', () => {
		const items = collectChatMedia([
			message('u1', 'user', 1, [image('first.png', 'data:image/png;base64,AAAA')]),
			message('t1', 'tool', 2, [image('shot.png', 'data:image/png;base64,BBBB')])
		]);

		expect(items.map((item) => [item.name, item.source])).toEqual([
			['shot.png', 'tool'],
			['first.png', 'you']
		]);
		expect(items[0]).toMatchObject({ id: 't1:0', kind: 'image', messageId: 't1' });
	});

	it('counts a file that appears twice once, keeping the newest', () => {
		const same = image('same.png', 'data:image/png;base64,CCCC');
		const items = collectChatMedia([message('u1', 'user', 1, [same]), message('u2', 'user', 2, [{ ...same }])]);

		expect(items).toHaveLength(1);
		expect(items[0].messageId).toBe('u2');
	});

	it('keeps different files that share a name', () => {
		const items = collectChatMedia([
			message('u1', 'user', 1, [image('shot.png', 'data:image/png;base64,AAAA')]),
			message('u2', 'user', 2, [image('shot.png', 'data:image/png;base64,ZZZZZZ')])
		]);

		expect(items).toHaveLength(2);
	});

	it('turns stored audio and video into something a player can open', () => {
		const items = collectChatMedia([
			message('u1', 'user', 1, [
				{ base64Data: 'AAAA', mimeType: 'audio/wav', name: 'a.wav', type: AttachmentType.AUDIO },
				{ base64Data: 'data:video/mp4;base64,BBBB', mimeType: 'video/mp4', name: 'v.mp4', type: AttachmentType.VIDEO }
			])
		]);

		expect(items.find((item) => item.kind === 'audio')?.src).toBe('data:audio/wav;base64,AAAA');
		expect(items.find((item) => item.kind === 'video')?.src).toBe('data:video/mp4;base64,BBBB');
	});

	it('shows a PDF by its first page and a text file by name only', () => {
		const items = collectChatMedia([
			message('u1', 'user', 1, [
				{ base64Data: '', content: '', images: ['data:image/png;base64,PAGE'], name: 'a.pdf', processedAsImages: true, type: AttachmentType.PDF },
				{ content: 'hello', name: 'notes.txt', type: AttachmentType.TEXT }
			])
		]);

		expect(items.find((item) => item.kind === 'pdf')?.src).toBe('data:image/png;base64,PAGE');
		expect(items.find((item) => item.kind === 'text')?.src).toBeNull();
	});

	it('ignores MCP prompts and resources and system messages', () => {
		const items = collectChatMedia([
			message('s', 'system', 0, [image('sys.png', 'data:image/png;base64,SYS')]),
			message('u1', 'user', 1, [
				{ content: 'x', name: 'p', promptName: 'p', serverName: 's', type: AttachmentType.MCP_PROMPT },
				{ content: 'x', name: 'r', serverName: 's', type: AttachmentType.MCP_RESOURCE, uri: 'file:///r' }
			])
		]);

		expect(items).toEqual([]);
	});
});
