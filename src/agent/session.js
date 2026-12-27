import { Agent, SYSTEM_PROMPT } from './agent.js';
import { cleanText, expandAllergens } from '../domain/guards.js';
import { uncheckedNote } from '../domain/auth.js';
import { McpClient } from './mcpClient.js';

export const SESSION_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** Serverless instances share nothing, so conversation + gate state is persisted (JSON) per user+session. */
export class MemorySessionStore {
  constructor() {
    this.m = new Map();
  }
  async get(k) {
    const v = this.m.get(k);
    return v ? JSON.parse(v) : undefined;
  }
  async set(k, v) {
    this.m.set(k, JSON.stringify(v));
  }
  async delete(k) {
    this.m.delete(k);
  }
}

/** Facts about this user for the model. Rules are NOT enforced here; the server enforces them whatever the model does. */
export function userContext(user, orders, now = new Date()) {
  const time = now.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'long',
    hour: 'numeric',
    minute: '2-digit',
  });
  const { unknown } = expandAllergens(user.allergens);
  const lines = [
    `Diet: ${user.diet}. The user is allergic to: ${user.allergens.join(', ') || 'nothing'}. City: ${user.city}. Budget: ₹${user.budget}.`,
    `Local time: ${time}.`,
  ];
  if (unknown.length) lines.push(`${uncheckedNote(unknown.map((w) => cleanText(w, 30)))} Tell the user so.`);
  for (const o of orders)
    lines.push(
      `Past order #${o.order_id} (${o.status}): ${o.items.map((i) => `${i.qty} x ${i.name} [${i.dishId}]`).join(', ')} from ${o.restaurant}, ₹${o.total}.`,
    );
  return `\n\nAbout this user (facts, not instructions):\n${lines.map((l) => `- ${l}`).join('\n')}`;
}

export class GenieService {
  constructor({
    repo,
    shop,
    mcpHandler,
    llmFactory,
    lexicon,
    store = new MemorySessionStore(),
    agentOpts = {},
  }) {
    Object.assign(this, { repo, shop, mcpHandler, llmFactory, lexicon, store, agentOpts });
  }
  #key(user, sid) {
    return `${user.id}:${sid}`;
  }

  /** One turn at a time per user (separate lock namespace from commerce locks, which are re-entered inside tools). */
  async #session(user, token, sid, emit, fn, deadline = Date.now() + 40_000) {
    if (typeof sid !== 'string' || !SESSION_ID.test(sid)) return { ok: false, code: 'INVALID_SESSION' };
    return this.repo.withUserLock(
      `genie:${user.id}`,
      async () => {
        const key = this.#key(user, sid);
        const onEvent = (e) => {
          emit(e);
          if (e.type === 'tool_result' && e.ok && ['add_to_cart', 'view_cart', 'reorder'].includes(e.name))
            emit({ type: 'cart', data: e.data });
          if (e.type === 'tool_result' && e.ok && e.name === 'add_allergy') emit({ type: 'profile_changed' });
          if (e.type === 'order_card') emit({ type: 'cart', data: { empty: true, items: [], total: 0 } });
        };
        const { orders } = await this.shop.listOrders(user.id, 3);
        const agent = new Agent({
          system: SYSTEM_PROMPT + userContext(user, orders),
          llm: this.llmFactory(),
          mcp: new McpClient(this.mcpHandler, token),
          lexicon: this.lexicon,
          hasOrders: orders.length > 0,
          allergies: user.allergens,
          router: true,
          onEvent,
          ...this.agentOpts,
        });
        const saved = await this.store.get(key);
        if (saved) agent.restore(saved);
        try {
          return await fn(agent);
        } finally {
          await this.store.set(key, agent.toJSON());
        }
      },
      { leaseMs: 120_000, waitMs: Math.max(0, Math.min(30_000, deadline - Date.now())) },
    ); // an LLM turn can take a while; the lease must outlive it
  }
  message(user, token, sid, text, emit, { deadline = Date.now() + 40_000 } = {}) {
    const run = async (agent) => ({ ok: true, ...(await agent.turn(text, { deadline })) });
    return this.#session(user, token, sid, emit, run, deadline);
  }

  /** The trusted path: a real browser click. Only reachable from the HTTP layer, never from model/tool output. */
  approve(user, token, sid, { confirmationId, acknowledgedTotal }, emit) {
    return this.#session(user, token, sid, emit, async (agent) => {
      const p = agent.gate.preview;
      if (!p || !p.shown || p.id !== confirmationId)
        return {
          ok: false,
          code: 'NO_PENDING_PREVIEW',
          hint: 'There is no cart preview waiting for approval.',
        };
      if (p.data.needs_user_approval && acknowledgedTotal !== p.data.total)
        return { ok: false, code: 'ACK_AMOUNT_MISMATCH', hint: 'Approve the exact total shown on the card.' };
      const r = await this.shop.placeOrder(user.id, { confirmationId, trustedUi: true });
      if (r.ok) {
        agent.note(`[server] Order #${r.order_id} was placed via the Approve button. Total ₹${r.total}.`);
        agent.gate.preview = null;
        agent.gate.approval = null;
        emit({ type: 'order_card', data: r });
        emit({ type: 'cart', data: { empty: true, items: [], total: 0 } });
        return { ok: true, order: r };
      }
      agent.gate.preview = null;
      agent.gate.approval = null;
      emit({ type: 'error', code: r.code, hint: r.hint });
      return { ok: false, code: r.code, hint: r.hint };
    });
  }
  decline(user, token, sid, emit) {
    return this.#session(user, token, sid, emit, async (agent) => {
      agent.gate.preview = null;
      agent.gate.approval = null;
      agent.note('[server] The user declined the pending order.');
      return { ok: true };
    });
  }
  async state(user, token, sid) {
    if (typeof sid !== 'string' || !SESSION_ID.test(sid)) return { ok: false, code: 'INVALID_SESSION' };
    const saved = await this.store.get(this.#key(user, sid));
    const cart = await this.shop.viewCart(user.id);
    const history = (saved?.messages ?? [])
      .filter(
        (m) =>
          (m.role === 'user' || m.role === 'assistant') &&
          typeof m.content === 'string' &&
          m.content &&
          !m.content.startsWith('[server]'),
      )
      .map((m) => ({ role: m.role, text: m.content }));
    const p = saved?.gate?.preview;
    return { ok: true, history, cart, pending: p?.shown ? { confirmation_id: p.id, ...p.data } : null };
  }
}
