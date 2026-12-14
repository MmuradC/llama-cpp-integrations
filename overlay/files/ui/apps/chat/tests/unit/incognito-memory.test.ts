import { describe, expect, it } from 'vitest';
import { incognitoMemory as memory } from '#lib/services/incognito-memory.ts';

const message = (id: string, parent: string | null, timestamp: number) =>
	({ children: [], content: id, convId: 'c', id, parent, role: 'user', timestamp, type: 'text' }) as unknown as DatabaseMessage;

describe('an incognito chat in memory', () => {
	it('links, reads back, edits and removes branches', () => {
		memory.create({ currNode: '', id: 'c', lastModified: 1, name: 'x' } as DatabaseConversation);
		memory.add(message('root', null, 1));
		memory.add(message('a', 'root', 2));
		memory.add(message('b', 'a', 3));
		memory.add(message('b2', 'a', 4));

		expect(memory.messages('c').map((m) => m.id)).toEqual(['root', 'a', 'b', 'b2']);
		expect(memory.path('c', 'b2').map((m) => m.id)).toContain('a');

		memory.updateMessage('b', { content: 'edited' });
		expect(memory.messages('c')[2].content).toBe('edited');

		// what is handed out is a copy
		memory.messages('c')[1].children.push('nope');
		expect(memory.messages('c')[1].children).toEqual(['b', 'b2']);

		expect(memory.removeMessage('a', true).sort()).toEqual(['a', 'b', 'b2']);
		expect(memory.messages('c')[0].children).toEqual([]);

		memory.remove('c');
		expect(memory.has('c')).toBe(false);
		expect(memory.conversations()).toEqual([]);
	});
});
