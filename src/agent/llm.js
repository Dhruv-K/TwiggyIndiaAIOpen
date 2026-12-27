export class LLMError extends Error {
  constructor(msg, status) {
    super(msg);
    this.status = status;
  }
}

export const PROVIDERS = {
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-3.1-flash-lite',
  },
  groq: { baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', model: 'google/gemini-2.5-flash' },
};
export const toOpenAITools = (mcpTools) =>
  mcpTools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.inputSchema },
  }));

/** Any OpenAI-compatible chat/completions endpoint with tool calling. */
export class OpenAICompatLLM {
  constructor({
    baseUrl,
    apiKey,
    model,
    fetchImpl = fetch,
    retries = 1,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    timeoutMs = 30000,
  }) {
    Object.assign(this, {
      baseUrl: baseUrl.replace(/\/$/, ''),
      apiKey,
      model,
      fetchImpl,
      retries,
      sleep,
      timeoutMs,
    });
    this.usage = { prompt: 0, completion: 0, calls: 0 };
  }
  /** `deadline` (a timestamp) limits all attempts together. After it, the error has status 'TIMEOUT'. */
  async chat({ system, messages, tools, deadline = Infinity }) {
    const left = () => deadline - Date.now();
    const pause = async (ms) => {
      if (ms >= left()) throw new LLMError('out of time', 'TIMEOUT');
      await this.sleep(ms);
    };
    const body = {
      model: this.model,
      temperature: 0,
      messages: [{ role: 'system', content: system }, ...messages],
      tools: toOpenAITools(tools),
      tool_choice: 'auto',
    };
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(Math.max(1, Math.min(this.timeoutMs, left()))),
        });
      } catch (e) {
        if (left() <= 0) throw new LLMError('out of time', 'TIMEOUT');
        if (attempt < this.retries) {
          await pause(500 * 2 ** attempt);
          continue;
        }
        throw new LLMError(`network: ${e.message}`);
      }
      if (res.status === 429 || res.status >= 500) {
        if (attempt < this.retries) {
          const wait = Number(res.headers?.get?.('retry-after')) * 1000 || 1000 * 2 ** attempt;
          await pause(Math.min(wait, 8000)); // never let a provider stall the whole turn
          continue;
        }
        throw new LLMError(`provider ${res.status}`, res.status);
      }
      if (!res.ok) throw new LLMError(`provider ${res.status}`, res.status);
      const j = await res.json();
      const m = j.choices?.[0]?.message;
      if (!m) throw new LLMError('empty completion');
      this.usage.calls++;
      this.usage.prompt += j.usage?.prompt_tokens ?? 0;
      this.usage.completion += j.usage?.completion_tokens ?? 0;
      const text =
        typeof m.content === 'string'
          ? m.content
          : Array.isArray(m.content)
            ? m.content.map((p) => (typeof p === 'string' ? p : (p?.text ?? ''))).join('')
            : '';
      const seen = new Set();
      const toolCalls = (m.tool_calls ?? []).map((c, i) => {
        let id = c.id && !seen.has(c.id) ? c.id : `call_${Date.now().toString(36)}_${i}`;
        seen.add(id);
        return {
          id,
          name: c.function?.name,
          argsRaw: c.function?.arguments || '{}',
          ...(c.extra_content === undefined ? {} : { extra_content: c.extra_content }),
        };
      });
      return { text, toolCalls };
    }
  }
}
/** Deterministic stand-in for tests/evals-of-the-harness. Each step: (ctx) => { text? , toolCalls? }. */
export class ScriptedLLM {
  constructor(steps) {
    this.steps = [...steps];
    this.calls = 0;
  }
  async chat(ctx) {
    this.calls++;
    const s = this.steps.shift();
    if (!s) return { text: 'ok', toolCalls: [] };
    return typeof s === 'function' ? s(ctx) : s;
  }
}
