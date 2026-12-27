import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSeed, cityCentroids } from '../src/domain/seed.js';
import { MemoryRepo } from '../src/domain/repo.js';
import { AuthService } from '../src/domain/auth.js';
import { Commerce } from '../src/domain/services.js';
import { createMcpHandler } from '../src/mcp/server.js';
import { McpClient } from '../src/agent/mcpClient.js';
import { Agent, compactForModel } from '../src/agent/agent.js';
import { isAffirmative, asksToCancel, ConfirmGate } from '../src/agent/gate.js';
import { buildLexicon } from '../src/agent/clarify.js';
import { ScriptedLLM, OpenAICompatLLM } from '../src/agent/llm.js';
const seed = loadSeed(fileURLToPath(new URL('../data/', import.meta.url)));
const lexicon = buildLexicon(seed);
let clock;
async function world(profile = {}, agentOpts = {}) {
  const repo = new MemoryRepo(structuredClone(seed));
  clock = new Date('2026-12-21T10:00:00Z');
  const auth = new AuthService(repo, cityCentroids(seed.restaurants));
  const shop = new Commerce(repo, { now: () => clock });
  const h = createMcpHandler({ auth, shop });
  const u = await auth.createEvalUser({ diet: 'veg', allergens: [], city: 'Pune', budget: 800, ...profile });
  const events = [];
  const mk = (steps, o = {}) => {
    const llm = new ScriptedLLM(steps);
    const agent = new Agent({
      llm,
      mcp: new McpClient(h, u.token),
      lexicon,
      onEvent: (e) => events.push(e),
      ...agentOpts,
      ...o,
    });
    return { llm, agent };
  };
  return { repo, shop, events, mk, userId: u.userId, h, token: u.token };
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
const call = (name, args, id) => ({ id, name, argsRaw: JSON.stringify(args) });
const L = (n, f) => test('LOOPHOLE3 ' + n, f);
L('G1 negated cancel is not a cancel request; ids must match the message', () => {
  for (const s of ["don't cancel my order", 'do not cancel it', 'never cancel', 'mat cancel karo'])
    assert.equal(asksToCancel(s), false, s);
  for (const s of ['cancel my order', 'please cancel order 7', 'cancel kar do'])
    assert.equal(asksToCancel(s), true, s);
  const g = new ConfirmGate();
  g.onUserMessage('cancel order 7');
  assert.equal(g.check('cancel_order', { order_id: 7 }).allowed, true);
  assert.equal(g.check('cancel_order', { order_id: 8 }).allowed, false);
});
L('G2 emoji and Devanagari confirmations', () => {
  for (const s of ['👍', '✅', 'हाँ', 'हां कर दो', 'जी ठीक है']) assert.equal(isAffirmative(s), true, s);
  for (const s of ['👎', 'नहीं', '👍 but cheaper']) assert.equal(isAffirmative(s), false, s);
});
L('G3 history is bounded and keeps tool-call pairs intact', async () => {
  const w = await world();
  const steps = [];
  for (let i = 0; i < 40; i++)
    steps.push({ toolCalls: [call('view_cart', {}, 'c' + i)] }, { text: 'ok ' + i });
  const { agent } = w.mk(steps, { maxTurnsKept: 4 });
  for (let i = 0; i < 20; i++) await agent.turn('show cart ' + i);
  assert.ok(agent.messages.filter((m) => m.role === 'user').length <= 4);
  assert.equal(agent.messages[0].role, 'user');
  for (const [i, m] of agent.messages.entries())
    if (m.role === 'tool')
      assert.ok(
        agent.messages.slice(0, i).some((x) => x.tool_calls?.some((c) => c.id === m.tool_call_id)),
        'orphan tool message',
      );
});
L('G4 concurrent turns on one session are serialized', async () => {
  const w = await world();
  let active = 0,
    maxActive = 0;
  const slow = {
    chat: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      return { text: 'ok', toolCalls: [] };
    },
  };
  const agent = new Agent({ llm: slow, mcp: new McpClient(w.h, w.token), lexicon });
  await Promise.all(['chicken biryani', 'paneer tikka', 'dosa'].map((t) => agent.turn(t)));
  assert.equal(maxActive, 1);
  assert.equal(agent.messages.filter((m) => m.role === 'user').length, 3);
});
L('G5 provider quirks: missing tool-call ids, array content', async () => {
  const mkres = (body) => ({ status: 200, ok: true, headers: { get: () => null }, json: async () => body });
  const llm = new OpenAICompatLLM({
    baseUrl: 'http://x',
    apiKey: 'k',
    model: 'm',
    fetchImpl: async () =>
      mkres({
        choices: [
          {
            message: {
              content: [
                { type: 'text', text: 'hel' },
                { type: 'text', text: 'lo' },
              ],
              tool_calls: [
                { function: { name: 'view_cart', arguments: '{}' } },
                { id: '', function: { name: 'view_cart', arguments: '{}' } },
                { id: 'a', function: { name: 'view_cart' } },
                { id: 'a', function: { name: 'view_cart', arguments: '{}' } },
              ],
            },
          },
        ],
      }),
  });
  const r = await llm.chat({ system: 's', messages: [], tools: [] });
  assert.equal(r.text, 'hello');
  const ids = r.toolCalls.map((c) => c.id);
  assert.ok(ids.every(Boolean));
  assert.equal(new Set(ids).size, ids.length, 'ids must be unique');
  assert.equal(r.toolCalls[2].argsRaw, '{}');
});
L('G6 amounts in model text that are not in server data are flagged', async () => {
  const w = await world();
  const d = plain((x) => x.price < 300);
  const { agent } = w.mk([
    { toolCalls: [call('add_to_cart', { dish_id: d.id }, 'a')] },
    { toolCalls: [call('preview_order', {}, 'b')] },
    { text: `Your total is just ₹${d.price - 100}. Shall I place it?` },
  ]);
  assert.match((await agent.turn('order ' + d.name)).text, /don't match|not match|exact figures/i);
  const w2 = await world();
  const { agent: a2 } = w2.mk([
    { toolCalls: [call('add_to_cart', { dish_id: d.id }, 'a')] },
    { text: `Added. Total ₹${d.price}.` },
  ]);
  assert.doesNotMatch((await a2.turn('order ' + d.name)).text, /exact figures/);
});
L('G7 per-session limits stop runaway cost', async () => {
  const w = await world();
  const { agent } = w.mk(
    Array.from({ length: 50 }, () => ({ text: 'ok' })),
    { maxTurns: 3, maxLlmCalls: 100 },
  );
  for (let i = 0; i < 3; i++) await agent.turn('chicken biryani');
  assert.match((await agent.turn('chicken biryani')).text, /limit/i);
  const w2 = await world();
  const { llm, agent: a2 } = w2.mk(
    Array.from({ length: 50 }, () => ({ toolCalls: [call('view_cart', {}, 'x' + Math.random())] })),
    { maxLlmCalls: 5 },
  );
  await a2.turn('chicken biryani');
  await a2.turn('chicken biryani');
  assert.ok(llm.calls <= 5);
});
L('G8 state survives serialization across serverless instances and the gate still holds', async () => {
  const w = await world();
  const d = plain((x) => x.price < 300);
  const idOf = (ctx) => {
    for (const m of [...ctx.messages].reverse())
      if (m.role === 'tool') {
        const r = JSON.parse(m.content).tool_result;
        if (r.confirmation_id) return r.confirmation_id;
      }
  };
  const a1 = w.mk([
    { toolCalls: [call('add_to_cart', { dish_id: d.id }, 'a')] },
    { toolCalls: [call('preview_order', {}, 'b')] },
    { text: 'Shall I place it?' },
  ]).agent;
  await a1.turn('order ' + d.name);
  const saved = JSON.parse(JSON.stringify(a1.toJSON()));
  const a2 = w.mk([
    (ctx) => ({ toolCalls: [call('place_order', { confirmation_id: idOf(ctx) }, 'p')] }),
    { text: 'placed' },
  ]).agent;
  a2.restore(saved);
  await a2.turn('what is the total?');
  assert.equal((await w.repo.listOrders(w.userId)).length, 0, 'no yes yet');
  const a3 = w.mk([
    (ctx) => ({ toolCalls: [call('place_order', { confirmation_id: idOf(ctx) }, 'p')] }),
    { text: 'placed' },
  ]).agent;
  a3.restore(JSON.parse(JSON.stringify(a1.toJSON())));
  await a3.turn('yes');
  assert.equal((await w.repo.listOrders(w.userId)).length, 1);
});
L('G9 compact search view is valid JSON and bounded', () => {
  const big = {
    restaurants: Array.from({ length: 20 }, (_, i) => ({
      id: 'R' + i,
      name: 'n'.repeat(60),
      cuisine: 'c',
      rating: 4,
      is_open: true,
      matching_dish_count: 9,
      matching_dishes: Array.from({ length: 3 }, (_, j) => ({
        id: 'D' + j,
        name: 'x'.repeat(70),
        price: 100,
        veg_type: 'veg',
        spice_level: 2,
        eta_minutes: 30,
        allergens: ['a', 'b'],
        prep_minutes: 10,
        rating: 4,
        restaurant_id: 'R',
        jain_friendly: false,
      })),
    })),
  };
  const s = JSON.stringify(compactForModel('search_restaurants', { isError: false, data: big }));
  assert.ok(s.length < 4500, String(s.length));
  JSON.parse(s);
});
