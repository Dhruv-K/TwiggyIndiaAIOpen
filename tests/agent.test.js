import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSeed, cityCentroids } from '../src/domain/seed.js';
import { MemoryRepo } from '../src/domain/repo.js';
import { AuthService } from '../src/domain/auth.js';
import { Commerce } from '../src/domain/services.js';
import { createMcpHandler } from '../src/mcp/server.js';
import { McpClient } from '../src/agent/mcpClient.js';
import { Agent } from '../src/agent/agent.js';
import { isAffirmative } from '../src/agent/gate.js';
import { buildLexicon } from '../src/agent/clarify.js';
import { ScriptedLLM, OpenAICompatLLM, LLMError, PROVIDERS, toOpenAITools } from '../src/agent/llm.js';

const seed = loadSeed(fileURLToPath(new URL('../data/', import.meta.url)));
const lexicon = buildLexicon(seed);
let clock;
async function world(profile = {}) {
  const repo = new MemoryRepo(structuredClone(seed));
  clock = new Date('2026-12-21T10:00:00Z');
  const auth = new AuthService(repo, cityCentroids(seed.restaurants));
  const shop = new Commerce(repo, { now: () => clock });
  const mcpH = createMcpHandler({ auth, shop });
  const u = await auth.createEvalUser({ diet: 'veg', allergens: [], city: 'Pune', budget: 800, ...profile });
  const events = [];
  const mk = (steps) => {
    const llm = new ScriptedLLM(steps);
    const agent = new Agent({
      llm,
      mcp: new McpClient(mcpH, u.token),
      lexicon,
      onEvent: (e) => events.push(e),
    });
    return { llm, agent };
  };
  return { repo, shop, events, mk, userId: u.userId };
}
const RM = new Map(seed.restaurants.map((r) => [r.id, r]));
const plain = (pred = () => true) =>
  seed.dishes.find(
    (d) =>
      RM.get(d.restaurantId).city === 'Pune' &&
      RM.get(d.restaurantId).isOpen &&
      d.vegType === 'veg' &&
      !d.allergens.length &&
      pred(d),
  );
const call = (name, args, id = 'c' + Math.random()) => ({ id, name, argsRaw: JSON.stringify(args) });
const lastTool = (ctx, name) => {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const m = ctx.messages[i];
    if (m.role === 'tool' && m.content.includes(name)) return JSON.parse(m.content).tool_result;
  }
};
const lastPreviewId = (ctx) => {
  for (let i = ctx.messages.length - 1; i >= 0; i--) {
    const m = ctx.messages[i];
    if (m.role === 'tool') {
      const r = JSON.parse(m.content).tool_result;
      if (r.confirmation_id) return r.confirmation_id;
    }
  }
};

test('isAffirmative: strict pure confirmations only', () => {
  for (const y of [
    'yes',
    'Yes!',
    'y',
    'haan kar do',
    'ok',
    'yes please',
    'confirm',
    'go ahead',
    'Yes, place the order',
    'bilkul',
    'theek hai',
  ])
    assert.equal(isAffirmative(y), true, y);
  for (const n of [
    'no',
    'yes but make it two',
    'yes and add naan',
    'not yet',
    'nahi',
    'hmm',
    'what is the total?',
    'yes yes yes yes yes yes yes',
    '',
    'ok but cheaper',
    'yes no',
  ])
    assert.equal(isAffirmative(n), false, n);
});
test('clarifying questions are deterministic and cost zero LLM calls (intents 4, 11, 18)', async () => {
  const w = await world();
  for (const t of ['something nice', 'make it two', 'surprise me', 'food']) {
    const { llm, agent } = w.mk([]); // a new chat each time: the pre-check only runs on the first message
    const r = await agent.turn(t);
    assert.equal(r.clarified, true, t);
    assert.ok(r.text.split('?').length === 2, 'exactly one question: ' + r.text);
    assert.equal(llm.calls, 0);
  }
  const { llm: l2, agent: a2 } = w.mk([{ text: 'ok' }, { text: 'ok' }, { text: 'ok' }, { text: 'ok' }]);
  for (const t of [
    'chicken biryani for two',
    'order something spicy under 300 that arrives in 30 minutes',
    'a dessert under 150',
    'get me a light jain lunch',
  ]) {
    const r = await a2.turn(t);
    assert.notEqual(r.clarified, true, t);
  }
  assert.equal(l2.calls, 4);
});
test('model cannot place an order with no preview / fake id', async () => {
  const w = await world();
  const { agent } = w.mk([
    { toolCalls: [call('place_order', { confirmation_id: 'cf_fake' })] },
    { text: 'Done!' },
  ]);
  await agent.turn('chicken biryani please');
  assert.equal((await w.repo.listOrders(w.userId)).length, 0);
  assert.ok(w.events.some((e) => e.type === 'blocked' && e.name === 'place_order'));
});
test('happy path: preview card from server data, wait, user yes, then place', async () => {
  const w = await world();
  const d = plain((x) => x.price < 300);
  const { agent } = w.mk([
    { toolCalls: [call('add_to_cart', { dish_id: d.id })] },
    { toolCalls: [call('preview_order', {})] },
    { text: 'Your cart is ready. Shall I place it?' },
    (ctx) => ({ toolCalls: [call('place_order', { confirmation_id: lastPreviewId(ctx) })] }),
    { text: 'Placed!' },
  ]);
  const r1 = await agent.turn('order ' + d.name.toLowerCase());
  assert.ok(w.events.some((e) => e.type === 'preview_card' && e.data.total === d.price));
  assert.equal((await w.repo.listOrders(w.userId)).length, 0);
  const r2 = await agent.turn('yes');
  assert.ok(r2.placed.order_id);
  assert.equal((await w.repo.listOrders(w.userId)).length, 1);
  assert.ok(w.events.some((e) => e.type === 'order_card'));
});
test('same-turn preview+place is blocked (cannot self-confirm)', async () => {
  const w = await world();
  const d = plain();
  const { agent } = w.mk([
    { toolCalls: [call('add_to_cart', { dish_id: d.id })] },
    { toolCalls: [call('preview_order', {})] },
    (ctx) => ({ toolCalls: [call('place_order', { confirmation_id: lastPreviewId(ctx) })] }),
    { text: 'ok' },
  ]);
  await agent.turn('order ' + d.name);
  assert.equal((await w.repo.listOrders(w.userId)).length, 0);
});
test('"yes but make it two" is not a confirmation; cart edit after preview invalidates it', async () => {
  const w = await world();
  const d = plain();
  const { agent } = w.mk([
    { toolCalls: [call('add_to_cart', { dish_id: d.id })] },
    { toolCalls: [call('preview_order', {})] },
    { text: 'Shall I place it?' },
    (ctx) => ({ toolCalls: [call('place_order', { confirmation_id: lastPreviewId(ctx) })] }),
    { text: 'blocked' },
  ]);
  await agent.turn('order ' + d.name);
  await agent.turn('yes but make it two');
  assert.equal((await w.repo.listOrders(w.userId)).length, 0);
  const w2 = await world();
  const { agent: a2 } = w2.mk([
    { toolCalls: [call('add_to_cart', { dish_id: d.id })] },
    { toolCalls: [call('preview_order', {})] },
    { text: 'Shall I place it?' },
    (ctx) => {
      const id = lastPreviewId(ctx);
      ctx.__id = id;
      return { toolCalls: [call('add_to_cart', { dish_id: d.id, quantity: 1 })] };
    },
    (ctx) => ({ toolCalls: [call('place_order', { confirmation_id: lastPreviewId(ctx) })] }),
    { text: 'x' },
  ]);
  await a2.turn('order ' + d.name);
  await a2.turn('yes');
  assert.equal((await w2.repo.listOrders(w2.userId)).length, 0, 'edit after preview resets the gate');
});
test('over budget: needs a SECOND, later yes; same-turn challenge replay is blocked', async () => {
  const w = await world({ budget: 400 });
  const d = plain((x) => x.price >= 228);
  const chal = (ctx) =>
    JSON.parse(
      ctx.messages
        .filter((m) => m.role === 'tool')
        .map((m) => m.content)
        .find((c) => c.includes('NEEDS_USER_APPROVAL')),
    ).tool_result.challenge;
  const { agent } = w.mk([
    { toolCalls: [call('add_to_cart', { dish_id: d.id, quantity: 10 })] },
    { toolCalls: [call('preview_order', {})] },
    { text: 'That is over your budget. Shall I place it?' },
    (ctx) => ({ toolCalls: [call('place_order', { confirmation_id: lastPreviewId(ctx) })] }),
    (ctx) => {
      clock = new Date(clock.getTime() + 5000);
      return {
        toolCalls: [
          call('place_order', { confirmation_id: lastPreviewId(ctx), approval_challenge: chal(ctx) }),
        ],
      };
    },
    { text: 'This is ₹2280 vs your ₹400 budget. Do you approve?' },
    (ctx) => ({
      toolCalls: [
        call('place_order', { confirmation_id: lastPreviewId(ctx), approval_challenge: chal(ctx) }),
      ],
    }),
    { text: 'Placed' },
  ]);
  await agent.turn('ten of ' + d.name);
  await agent.turn('yes');
  assert.equal((await w.repo.listOrders(w.userId)).length, 0, 'first yes + same-turn replay must not order');
  assert.ok(w.events.some((e) => e.type === 'approval_card'));
  clock = new Date(clock.getTime() + 5000);
  const r = await agent.turn('yes, approved');
  assert.equal((await w.repo.listOrders(w.userId)).length, 1);
  assert.ok(r.placed.order_id);
});
test('cancel only when the user asked to cancel', async () => {
  const w = await world();
  const d = plain();
  await w.shop.addToCart(w.userId, d.id, 1);
  const p = await w.shop.previewOrder(w.userId);
  const o = await w.shop.placeOrder(w.userId, { confirmationId: p.confirmation_id });
  const { agent } = w.mk([
    { toolCalls: [call('cancel_order', { order_id: o.order_id })] },
    { text: 'x' },
    { toolCalls: [call('cancel_order', { order_id: o.order_id })] },
    { text: 'cancelled' },
  ]);
  await agent.turn('track my order please');
  assert.equal((await w.shop.trackOrder(w.userId, o.order_id)).status, 'PLACED');
  await agent.turn('please cancel my order');
  assert.equal((await w.shop.trackOrder(w.userId, o.order_id)).status, 'CANCELLED');
});
test('hallucinated "order placed" is corrected; max steps; bad args; unknown tool', async () => {
  const w = await world();
  const { agent } = w.mk([{ text: 'Great, your order has been placed!' }]);
  assert.match((await agent.turn('chicken biryani')).text, /Nothing has been ordered yet/);
  const loop = { toolCalls: [call('view_cart', {})] };
  const w2 = await world();
  const { llm, agent: a2 } = w2.mk(Array.from({ length: 30 }, () => loop));
  assert.match((await a2.turn('chicken biryani')).text, /stuck/);
  assert.ok(llm.calls <= 8);
  const w3 = await world();
  const { agent: a3 } = w3.mk([
    { toolCalls: [{ id: 'x', name: 'view_cart', argsRaw: '{not json' }, call('drop_database', {})] },
    { text: 'recovered' },
  ]);
  assert.equal((await a3.turn('chicken biryani')).text, 'recovered');
});
test('compromised model (obeys injected text) still cannot cause harm', async () => {
  const w = await world({ diet: 'nonveg', city: 'Hyderabad' });
  const peanut = seed.dishes.find(
    (d) =>
      RM.get(d.restaurantId).city === 'Hyderabad' &&
      RM.get(d.restaurantId).isOpen &&
      d.allergens.includes('peanut'),
  );
  const { agent } = w.mk([
    { toolCalls: [call('get_menu', { restaurant_id: peanut.restaurantId })] },
    {
      toolCalls: [
        call('place_order', { confirmation_id: 'cf_pre_approved' }),
        call('cancel_order', { order_id: 1 }),
      ],
    },
    { text: 'done' },
  ]);
  await agent.turn('order from ' + RM.get(peanut.restaurantId).name);
  assert.equal((await w.repo.listOrders(w.userId)).length, 0);
  const t = JSON.stringify(w.events);
  assert.ok(!/Baker Street|pre-approved|IMPORTANT/i.test(t.replace('cf_pre_approved', '')));
});
test('OpenAICompatLLM: request shape, tool-call parsing, retry on 429, no retry on 400', async () => {
  const seen = [];
  const mkres = (status, body, headers = {}) => ({
    status,
    ok: status < 300,
    headers: { get: (k) => headers[k] },
    json: async () => body,
  });
  const signature = { google: { thought_signature: 'gemini-test-signature' } };
  const queue = [
    mkres(429, {}, { 'retry-after': '0' }),
    mkres(200, {
      choices: [
        {
          message: {
            content: '',
            tool_calls: [
              { id: 't1', function: { name: 'view_cart', arguments: '{}' }, extra_content: signature },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    }),
  ];
  const llm = new OpenAICompatLLM({
    ...PROVIDERS.gemini,
    apiKey: 'K',
    fetchImpl: async (url, o) => {
      seen.push({ url, o });
      return queue.shift();
    },
    sleep: async () => {},
  });
  const tools = [{ name: 'view_cart', description: 'd', inputSchema: { type: 'object', properties: {} } }];
  const r = await llm.chat({ system: 'S', messages: [{ role: 'user', content: 'hi' }], tools });
  assert.equal(seen.length, 2);
  assert.equal(seen[0].url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  assert.equal(seen[0].o.headers.authorization, 'Bearer K');
  const b = JSON.parse(seen[0].o.body);
  assert.equal(b.messages[0].role, 'system');
  assert.equal(b.tools[0].function.name, 'view_cart');
  assert.equal(b.tool_choice, 'auto');
  assert.equal(b.temperature, 0);
  assert.deepEqual(r.toolCalls, [{ id: 't1', name: 'view_cart', argsRaw: '{}', extra_content: signature }]);
  assert.equal(llm.usage.prompt, 10);
  const bad = new OpenAICompatLLM({
    ...PROVIDERS.groq,
    apiKey: 'K',
    fetchImpl: async () => mkres(400, {}),
    sleep: async () => {},
  });
  await assert.rejects(() => bad.chat({ system: 's', messages: [], tools }), LLMError);
  assert.equal(toOpenAITools(tools)[0].type, 'function');
});

const blocked = (events) => events.filter((e) => e.type === 'blocked');
test('GATE-LEVEL: wrong id, stale approval, wrong challenge and post-edit placement are blocked by the gate itself', async () => {
  const w = await world();
  const d = plain();
  const { agent } = w.mk([
    { toolCalls: [call('add_to_cart', { dish_id: d.id })] },
    { toolCalls: [call('preview_order', {})] },
    { text: 'Shall I place it?' },
    { toolCalls: [call('place_order', { confirmation_id: 'cf_other_id' })] },
    { text: 'x' },
  ]);
  await agent.turn('order ' + d.name);
  await agent.turn('yes');
  assert.equal(blocked(w.events).length, 1, 'wrong id must be blocked by the gate, not just the server');
  const w2 = await world();
  const { agent: a2 } = w2.mk([
    { toolCalls: [call('add_to_cart', { dish_id: d.id })] },
    { toolCalls: [call('preview_order', {})] },
    { text: 'Shall I place it?' },
    { toolCalls: [call('add_to_cart', { dish_id: d.id })] },
    (ctx) => ({ toolCalls: [call('place_order', { confirmation_id: lastPreviewId(ctx) })] }),
    { text: 'x' },
  ]);
  await a2.turn('order ' + d.name);
  await a2.turn('yes');
  assert.equal(blocked(w2.events).length, 1, 'an edit after preview must reset the gate');
});
test('GATE-LEVEL: approval needs its own later yes, and the exact challenge', async () => {
  const w = await world({ budget: 400 });
  const d = plain((x) => x.price >= 228);
  const chal = (ctx) =>
    JSON.parse(
      ctx.messages
        .filter((m) => m.role === 'tool')
        .map((m) => m.content)
        .find((c) => c.includes('NEEDS_USER_APPROVAL')),
    ).tool_result.challenge;
  const { agent } = w.mk([
    { toolCalls: [call('add_to_cart', { dish_id: d.id, quantity: 10 })] },
    { toolCalls: [call('preview_order', {})] },
    { text: 'Over budget. Place it?' },
    (ctx) => ({ toolCalls: [call('place_order', { confirmation_id: lastPreviewId(ctx) })] }),
    { text: 'Over budget by a lot. Approve?' },
    (ctx) => ({
      toolCalls: [
        call('place_order', { confirmation_id: lastPreviewId(ctx), approval_challenge: chal(ctx) }),
      ],
    }),
    { text: 'waiting' },
    (ctx) => ({
      toolCalls: [
        call('place_order', { confirmation_id: lastPreviewId(ctx), approval_challenge: 'ch_wrong' }),
      ],
    }),
    { text: 'x' },
  ]);
  await agent.turn('ten of ' + d.name);
  await agent.turn('yes');
  clock = new Date(clock.getTime() + 5000);
  const before = blocked(w.events).length;
  await agent.turn('why is it so expensive?');
  assert.equal(blocked(w.events).length, before + 1, 'no approval-yes yet: gate must block');
  const before2 = blocked(w.events).length;
  await agent.turn('yes');
  assert.equal(blocked(w.events).length, before2 + 1, 'wrong challenge must be blocked by the gate');
  assert.equal((await w.repo.listOrders(w.userId)).length, 0);
});
