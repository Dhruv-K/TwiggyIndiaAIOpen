/** Talks to the MCP endpoint over the real JSON-RPC wire protocol (in-process: Request -> handler -> Response). */
export class McpClient {
  constructor(handler, token, url = 'http://local/mcp') {
    this.handler = handler;
    this.token = token;
    this.url = url;
    this.id = 0;
    this.tools = null;
  }
  async #rpc(method, params) {
    const res = await this.handler(
      new Request(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.token}`,
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }),
      }),
    );
    if (res.status === 401) throw new Error('MCP_UNAUTHORIZED');
    return res.json();
  }
  async init() {
    await this.#rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'genie', version: '1.0.0' },
    });
    this.tools = (await this.#rpc('tools/list')).result.tools;
    return this.tools;
  }
  /** -> { isError, data } where data is structuredContent on success or the parsed error object. */
  async callTool(name, args) {
    const r = await this.#rpc('tools/call', { name, arguments: args });
    if (r.error) return { isError: true, data: { error_code: 'PROTOCOL_ERROR', message: r.error.message } };
    const res = r.result;
    if (res.isError) {
      let data;
      try {
        data = JSON.parse(res.content[0].text);
      } catch {
        data = { error_code: 'UNKNOWN', message: res.content?.[0]?.text };
      }
      return { isError: true, data };
    }
    return { isError: false, data: res.structuredContent };
  }
}
