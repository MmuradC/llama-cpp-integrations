import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client';
import { describe, expect, it, vi } from 'vitest';
import { MCPTransportType } from '#lib/enums/index.ts';
import { MCPService } from '#lib/services/mcp.service.ts';
import { withoutStandaloneSseStream } from '#lib/utils/mcp-fetch.ts';

const url = new URL('http://127.0.0.1:8080/cors-proxy?url=http%3A%2F%2F127.0.0.1%3A9000%2Fmcp');

async function readBody(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) {
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks).toString('utf8');
}

describe('withoutStandaloneSseStream', () => {
	it('answers the standalone GET with 405 and does not call the inner fetch', async () => {
		const inner = vi.fn(async () => new Response('{}', { status: 200 }));
		const response = await withoutStandaloneSseStream(inner)(url, { method: 'GET' });

		expect(response.status).toBe(405);
		expect(inner).not.toHaveBeenCalled();
	});

	it('forwards POST requests to the inner fetch', async () => {
		const expected = new Response('{}', { status: 202 });
		const inner = vi.fn(async () => expected);
		const response = await withoutStandaloneSseStream(inner)('http://127.0.0.1:8080/mcp', {
			body: '{}',
			method: 'POST'
		});

		expect(inner).toHaveBeenCalledOnce();
		expect(response).toBe(expected);
	});

	it('treats a request without an explicit method as GET', async () => {
		const inner = vi.fn(async () => new Response('{}', { status: 200 }));
		const response = await withoutStandaloneSseStream(inner)(url);

		expect(response.status).toBe(405);
		expect(inner).not.toHaveBeenCalled();
	});
});

describe('MCPService StreamableHTTP transport', () => {
	it('does not open the standalone GET stream after initialize', async () => {
		const requests: string[] = [];
		const server = createServer(async (request, response) => {
			requests.push(`${request.method} ${request.url}`);
			const message = JSON.parse(await readBody(request));

			if (message.method === 'initialize') {
				response.setHeader('content-type', 'application/json');
				response.setHeader('mcp-session-id', 'test-session');
				response.end(
					JSON.stringify({
						jsonrpc: '2.0',
						id: message.id,
						result: {
							protocolVersion: message.params.protocolVersion,
							capabilities: { tools: {} },
							serverInfo: { name: 'fake', version: '1' }
						}
					})
				);
				return;
			}

			if (message.method === 'tools/list') {
				response.setHeader('content-type', 'application/json');
				response.end(
					JSON.stringify({
						jsonrpc: '2.0',
						id: message.id,
						result: {
							tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object' } }]
						}
					})
				);
				return;
			}

			response.statusCode = 202;
			response.end();
		});

		await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
		const { port } = server.address() as AddressInfo;
		const client = new Client({ name: 'test', version: '1' });

		try {
			const { transport } = MCPService.createTransport('fake', {
				transport: MCPTransportType.STREAMABLE_HTTP,
				url: `http://127.0.0.1:${port}/mcp`
			});

			await client.connect(transport);
			await new Promise((resolve) => setTimeout(resolve, 100));
			const tools = await client.listTools();

			expect(tools.tools.map((tool) => tool.name)).toEqual(['echo']);
			expect(requests.filter((request) => request.startsWith('GET'))).toEqual([]);
		} finally {
			await client.close();
			server.close();
		}
	});
});
