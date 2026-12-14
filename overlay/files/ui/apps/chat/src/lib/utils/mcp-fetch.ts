/**
 * Fetch wrapper for the StreamableHTTP MCP transport.
 */

/** Drop the standalone GET stream StreamableHTTP opens after initialize. Browsers cap HTTP/1.1 at six connections per origin, so one stream per MCP server can starve the chat request. The SDK treats 405 as "not offered". */
export function withoutStandaloneSseStream(fetchImpl: typeof fetch): typeof fetch {
	return (input, init) => {
		const method = (
			init?.method ?? (input instanceof Request ? input.method : 'GET')
		).toUpperCase();

		if (method === 'GET') {
			return Promise.resolve(
				new Response(null, { status: 405, statusText: 'SSE stream disabled' })
			);
		}

		return fetchImpl(input, init);
	};
}
