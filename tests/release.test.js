// Behaviour fixed or added for the release. Every test drives the public surface: the router, or a full agent turn.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getApp } from '../src/app.js';
import { createRouter } from '../src/http.js';
import vercel, { originalRequest } from '../api/index.js';
import { Agent } from '../src/agent/agent.js';
import { McpClient } from '../src/agent/mcpClient.js';
import { ScriptedLLM } from '../src/agent/llm.js';
import { mentionedOrderId } from '../src/agent/gate.js';
import { expandAllergens } from '../src/domain/guards.js';

const app = await getApp({});
const route = createRouter(app);
let ip = 0;
async function http(method, path, { token, body } = {}) {
  const res = await route(
    new Request(`http://test${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': `10.0.0.${++ip % 250}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  return { status: res.status, body: await res.json() };
}
const newUser = async (p = {}) =>
  (await http('POST', '/api/eval/token', { body: { diet: 'veg', city: 'Bengaluru', budget: 2000, ...p } }))
    .body.token;
const call = (name, args, id = 'c' + Math.random()) => ({
  toolCalls: [{ id, name, argsRaw: JSON.stringify(args) }],
});
function chat(token, steps) {
  const events = [];
  const llm = new ScriptedLLM(steps);
  const mcp = new McpClient(app.mcp, token);
  return {
    events,
    llm,
    agent: new Agent({ llm, mcp, lexicon: new Set(['dosa']), onEvent: (e) => events.push(e) }),
  };
}
const lastPreview = (events) => events.filter((e) => e.type === 'preview_card').at(-1).data.confirmation_id;

test('REST: signup, login, profile, search, cart, preview, order, track, cancel', async () => {
  const account = { email: 'asha@example.com', password: 'correct horse' };
  const s = await http('POST', '/api/auth/signup', {
    body: { ...account, diet: 'veg', city: 'Bengaluru', budget: 2000 },
  });
  assert.equal(s.status, 201);
  assert.equal((await http('POST', '/api/auth/signup', { body: { ...account, diet: 'veg' } })).status, 409);
  assert.equal(
    (await http('POST', '/api/auth/login', { body: { ...account, password: 'wrong wrong' } })).status,
    401,
  );
  const { token } = (await http('POST', '/api/auth/login', { body: account })).body;
  assert.equal((await http('PATCH', '/api/profile', { token, body: { budget: 900 } })).body.budget, 900);
  assert.equal((await http('PATCH', '/api/profile', { token, body: { diet: 'carnivore' } })).status, 400);

  const found = await http('GET', '/api/restaurants?query=dosa&max_price=400', { token });
  assert.ok(found.body.restaurants.length > 0);
  assert.equal((await http('GET', '/api/restaurants?max_price=cheap', { token })).status, 400);
  assert.equal((await http('GET', '/api/restaurants/R001/menu', { token })).body.items.length, 25);
  assert.equal((await http('GET', '/api/restaurants/R999/menu', { token })).status, 404);

  assert.equal(
    (await http('POST', '/api/cart/items', { token, body: { dish_id: 'D0001' } })).body.total,
    343,
  );
  assert.equal(
    (await http('PATCH', '/api/cart/items/D0001', { token, body: { quantity: 2 } })).body.total,
    686,
  );
  assert.equal(
    (await http('POST', '/api/orders', { token, body: { confirmation_id: 'made-up' } })).status,
    409,
  );
  const p = await http('POST', '/api/orders/preview', { token, body: {} });
  const o = await http('POST', '/api/orders', { token, body: { confirmation_id: p.body.confirmation_id } });
  assert.deepEqual([o.status, o.body.total, o.body.status], [201, 686, 'PLACED']);
  assert.equal((await http('GET', '/api/orders', { token })).body.orders.length, 1);
  assert.equal((await http('GET', `/api/orders/${o.body.order_id}`, { token: await newUser() })).status, 404);
  assert.equal(
    (await http('POST', `/api/orders/${o.body.order_id}/cancel`, { token, body: {} })).body.status,
    'CANCELLED',
  );
});
test('REST: no token, unknown path, wrong method, bad JSON shape', async () => {
  const token = await newUser();
  assert.equal((await http('GET', '/api/cart')).status, 401);
  assert.equal((await http('GET', '/api/nope', { token })).status, 404);
  assert.equal((await http('PATCH', '/api/cart', { token, body: {} })).status, 405);
  assert.equal((await http('POST', '/api/cart/items', { token, body: [1] })).status, 400);
  assert.equal((await http('GET', '/health')).body.restaurants, 120);
});

test('short replies after the first message reach the model', async () => {
  const { agent, llm } = chat(await newUser(), [
    { text: 'See the menu?' },
    { text: 'MENU' },
    { text: 'WELCOME' },
  ]);
  await agent.turn('what dosa places are open');
  assert.equal((await agent.turn('yes')).text, 'MENU');
  assert.equal((await agent.turn('thanks!')).text, 'WELCOME');
  assert.equal(llm.calls, 3);
});
test('cancel works through "are you sure?" and stays closed otherwise', async () => {
  const token = await newUser();
  await http('POST', '/api/cart/items', { token, body: { dish_id: 'D0001' } });
  const p = await http('POST', '/api/orders/preview', { token, body: {} });
  const id = (await http('POST', '/api/orders', { token, body: { confirmation_id: p.body.confirmation_id } }))
    .body.order_id;
  const status = async () => (await http('GET', `/api/orders/${id}`, { token })).body.status;
  const { agent } = chat(token, [
    call('cancel_order', { order_id: id }),
    { text: 'On its way.' }, // rogue: the user only asked for status
    { text: 'Are you sure?' },
    call('cancel_order', { order_id: id }),
    { text: 'Cancelled.' },
  ]);
  await agent.turn('what is the status of my dosa order');
  assert.equal(await status(), 'PLACED');
  await agent.turn('please cancel my order of 1 dosa');
  await agent.turn('yes');
  assert.equal(await status(), 'CANCELLED');
});
test('a "yes" to a cancel question is void after another message', async () => {
  const { agent, events } = chat(await newUser(), [
    { text: 'Sure?' },
    { text: 'ok' },
    call('cancel_order', { order_id: 1 }),
    { text: 'x' },
  ]);
  await agent.turn('cancel my order');
  await agent.turn('wait, what was in it?');
  await agent.turn('yes');
  assert.equal(events.filter((e) => e.type === 'blocked').length, 1);
});
test('order ids are only read when written as ids', () => {
  assert.deepEqual(
    ['cancel order 7', 'cancel #12', 'cancel 9', 'cancel my order of 2 dosas', 'cancel it'].map(
      mentionedOrderId,
    ),
    [7, 12, 9, null, null],
  );
});
test('prices from earlier turns are not flagged; invented ones are', async () => {
  const { agent } = chat(await newUser(), [
    call('add_to_cart', { dish_id: 'D0001' }),
    call('preview_order', {}),
    { text: 'Total ₹343. Order?' },
    { text: 'It is ₹343.' },
    { text: 'Above ₹2,000 I ask twice.' },
    { text: 'It is ₹199.' },
  ]);
  await agent.turn('one mysore masala dosa');
  for (const [say, flagged] of [
    ['total again?', false],
    ['when do you ask twice?', false],
    ['and now?', true],
  ])
    assert.equal(/match the cart/.test((await agent.turn(say)).text), flagged, say);
});
test('confirmed order through chat still needs a pure yes', async () => {
  const token = await newUser();
  const c = chat(token, [
    call('add_to_cart', { dish_id: 'D0001' }),
    call('preview_order', {}),
    { text: 'Order?' },
  ]);
  await c.agent.turn('one mysore masala dosa');
  const place = () => call('place_order', { confirmation_id: lastPreview(c.events) });
  c.llm.steps.push(place, { text: 'no' }, place, { text: 'done' });
  assert.equal((await c.agent.turn('yes but make it two')).placed, null);
  assert.equal((await c.agent.turn('yes')).placed.total, 343);
});

test('allergy words: singular, plural and Hindi names map to dataset tags; unknown ones are reported', async () => {
  const tags = (w) => [...expandAllergens([w]).tags];
  for (const w of ['prawn', 'prawns', 'Shrimp', 'seafood', 'crab'])
    assert.deepEqual(tags(w), ['shellfish'], w);
  for (const w of ['cashew', 'cashews', 'almonds', 'kaju']) assert.deepEqual(tags(w), ['tree_nut'], w);
  assert.deepEqual(tags('nuts').sort(), ['peanut', 'tree_nut']);
  const r = await http('POST', '/api/eval/token', { body: { diet: 'veg', allergens: ['mustard'] } });
  assert.match(r.body.warnings[0], /mustard/);
});
test('search ignores diet words and explains an empty result', async () => {
  const token = await newUser({ diet: 'jain', city: 'Mumbai' });
  assert.ok(
    (await http('GET', '/api/restaurants?query=light%20jain%20lunch', { token })).body.restaurants.length,
  );
  const none = (await http('GET', '/api/restaurants?query=pizza', { token })).body;
  assert.equal(none.restaurants.length, 0);
  assert.ok(none.cuisines_in_city.length > 3);
});

test('Vercel entry: serves requests and finds the original path after a rewrite', async () => {
  const at = (u) => new URL(originalRequest(new Request(u)).url);
  assert.equal(at('http://h/mcp?__route=/mcp').pathname, '/mcp');
  assert.equal(at('http://h/api/index?__route=/api/orders/7').pathname, '/api/orders/7');
  assert.equal(at('http://h/api/index?__route=/api/orders/7').search, '');
  const post = new Request('http://h/api/index?__route=/api/eval/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"diet":"veg"}',
  });
  assert.match((await (await vercel.fetch(post)).json()).token, /^tg_/);
});
