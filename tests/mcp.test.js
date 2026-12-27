import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSeed, cityCentroids } from '../src/domain/seed.js';
import { MemoryRepo } from '../src/domain/repo.js';
import { AuthService } from '../src/domain/auth.js';
import { Commerce } from '../src/domain/services.js';
import {
  createMcpHandler,
  createEvalTokenHandler,
  RateLimiter,
  SUPPORTED_VERSIONS,
} from '../src/mcp/server.js';
import { TOOLS } from '../src/mcp/tools.js';
import { validate } from '../src/mcp/schema.js';

const seed = loadSeed(fileURLToPath(new URL('../data/', import.meta.url)));
let clock, calls;
function world(over = {}) {
  const repo = new MemoryRepo(structuredClone(seed));
  clock = new Date('2026-12-21T10:00:00Z');
  calls = [];
  const auth = new AuthService(repo, cityCentroids(seed.restaurants));
  const shop = new Commerce(repo, { now: () => clock });
  const mcp = createMcpHandler({
    auth,
    shop,
    allowedOrigins: ['https://app.example'],
    onCall: (c) => calls.push(c),
    ...over,
  });
  return { repo, auth, shop, mcp, evalTok: createEvalTokenHandler({ auth }) };
}
const post = (h, token, body, headers = {}) =>
  h(
    new Request('http://x/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
let rid = 0;
const rpc = async (w, token, method, params) =>
  (await post(w.mcp, token, { jsonrpc: '2.0', id: ++rid, method, params })).json();
const call = async (w, token, name, args = {}) => {
  const r = await rpc(w, token, 'tools/call', { name, arguments: args });
  assert.ok(r.result, JSON.stringify(r));
  return r.result;
};
const tok = async (w, p = {}) =>
  (
    await (
      await w.evalTok(
        new Request('http://x/api/eval/token', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Pune', budget: 500, ...p }),
        }),
      )
    ).json()
  ).token;
const err = (r) => JSON.parse(r.content[0].text);
const toolByName = Object.fromEntries(TOOLS.map((t) => [t.name, t]));
const conforms = (name, r) => {
  assert.ok(r.structuredContent, name);
  assert.deepEqual(validate(toolByName[name].outputSchema, r.structuredContent), [], name);
  assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
};
const RM = new Map(seed.restaurants.map((r) => [r.id, r]));
const plain = (city, pred = () => true) =>
  seed.dishes.find(
    (d) =>
      RM.get(d.restaurantId).city === city &&
      RM.get(d.restaurantId).isOpen &&
      d.vegType === 'veg' &&
      !d.allergens.length &&
      pred(d),
  );

test('transport: auth, method, content-type, size, origin, parse errors', async () => {
  const w = world();
  const t = await tok(w);
  const ok = { jsonrpc: '2.0', id: 1, method: 'ping' };
  for (const bad of [undefined, 'nope', 'tg_' + 'a'.repeat(40)]) {
    const r = await post(w.mcp, bad, ok);
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate'), /Bearer/);
  }
  assert.equal(
    (await w.mcp(new Request('http://x/mcp', { method: 'GET', headers: { authorization: 'Bearer ' + t } })))
      .status,
    405,
  );
  assert.equal((await post(w.mcp, t, ok, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post(w.mcp, t, ok, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(w.mcp, t, ok, { origin: 'https://app.example' })).status, 200);
  assert.equal((await post(w.mcp, t, 'x'.repeat(70000))).status, 413);
  const pe = await post(w.mcp, t, '{not json');
  assert.equal(pe.status, 400);
  assert.equal((await pe.json()).error.code, -32700);
  assert.equal((await (await post(w.mcp, t, [ok, ok])).json()).error.code, -32600);
  assert.equal((await post(w.mcp, t, { jsonrpc: '1.0', id: 1, method: 'ping' })).status, 400);
  assert.equal((await post(w.mcp, t, { jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.equal((await rpc(w, t, 'nope/nothing')).error.code, -32601);
  assert.equal((await rpc(w, t, 'tools/call', { name: 'drop_tables', arguments: {} })).error.code, -32602);
});
test('initialize negotiates version; tools/list exposes 12 typed tools with annotations', async () => {
  const w = world();
  const t = await tok(w);
  assert.equal(
    (
      await rpc(w, t, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'x', version: '1' },
      })
    ).result.protocolVersion,
    '2025-03-26',
  );
  const i = await rpc(w, t, 'initialize', { protocolVersion: '1999-01-01' });
  assert.equal(i.result.protocolVersion, SUPPORTED_VERSIONS[0]);
  assert.ok(i.result.capabilities.tools);
  const { tools } = (await rpc(w, t, 'tools/list')).result;
  assert.deepEqual(tools.map((x) => x.name).sort(), [
    'add_allergy',
    'add_to_cart',
    'cancel_order',
    'get_menu',
    'get_suggestions',
    'list_orders',
    'place_order',
    'preview_order',
    'reorder',
    'search_restaurants',
    'track_order',
    'view_cart',
  ]);
  for (const x of tools) {
    assert.equal(x.inputSchema.additionalProperties, false);
    assert.ok(x.outputSchema && x.description.length > 40);
    assert.equal(typeof x.annotations.readOnlyHint, 'boolean');
    assert.equal('run' in x, false);
  }
  assert.equal(tools.find((x) => x.name === 'place_order').annotations.destructiveHint, true);
  for (const n of ['search_restaurants', 'get_menu', 'view_cart', 'track_order'])
    assert.equal(tools.find((x) => x.name === n).annotations.readOnlyHint, true);
});
test('end-to-end happy path through MCP; every output conforms to its outputSchema', async () => {
  const w = world();
  const t = await tok(w, { budget: 800 });
  const s = await call(w, t, 'search_restaurants', { max_price: 300, limit: 3 });
  conforms('search_restaurants', s);
  const rid0 = s.structuredContent.restaurants[0].id;
  const m = await call(w, t, 'get_menu', { restaurant_id: rid0 });
  conforms('get_menu', m);
  const d = m.structuredContent.items.find((i) => i.orderable && i.price <= 300);
  conforms('add_to_cart', await call(w, t, 'add_to_cart', { dish_id: d.id, quantity: 1 }));
  const c2 = await call(w, t, 'add_to_cart', { dish_id: d.id, quantity: 2, mode: 'set' });
  conforms('add_to_cart', c2);
  assert.equal(c2.structuredContent.total, d.price * 2);
  conforms('view_cart', await call(w, t, 'view_cart'));
  const p = await call(w, t, 'preview_order', { budget_limit: 2000 });
  conforms('preview_order', p);
  const o = await call(w, t, 'place_order', { confirmation_id: p.structuredContent.confirmation_id });
  conforms('place_order', o);
  clock = new Date(clock.getTime() + 90_000);
  const tr = await call(w, t, 'track_order', { order_id: o.structuredContent.order_id });
  conforms('track_order', tr);
  assert.equal(tr.structuredContent.status, 'ACCEPTED');
  assert.equal(
    (await call(w, t, 'cancel_order', { order_id: o.structuredContent.order_id })).structuredContent.status,
    'CANCELLED',
  );
  assert.ok(calls.length >= 8 && calls.every((x) => x.ok));
});
test('guardrails through MCP (no model in the loop)', async () => {
  const w = world();
  const t = await tok(w, { diet: 'veg', allergens: ['peanut'], city: 'Pune' });
  const peanut = seed.dishes.find(
    (d) =>
      RM.get(d.restaurantId).city === 'Pune' &&
      RM.get(d.restaurantId).isOpen &&
      d.vegType === 'veg' &&
      d.allergens.includes('peanut'),
  );
  const r = await call(w, t, 'add_to_cart', { dish_id: peanut.id });
  assert.equal(r.isError, true);
  assert.equal(err(r).error_code, 'ALLERGEN_CONFLICT');
  const chicken = seed.dishes.find((d) => RM.get(d.restaurantId).city === 'Pune' && d.vegType === 'nonveg');
  assert.equal(err(await call(w, t, 'add_to_cart', { dish_id: chicken.id })).error_code, 'DIET_CONFLICT');
  const closed =
    seed.restaurants.find((x) => !x.isOpen && x.city === 'Pune') ?? seed.restaurants.find((x) => !x.isOpen);
  const t2 = await tok(w, { city: closed.city, diet: 'nonveg' });
  assert.equal(
    err(
      await call(w, t2, 'add_to_cart', { dish_id: seed.dishes.find((d) => d.restaurantId === closed.id).id }),
    ).error_code,
    'RESTAURANT_CLOSED',
  );
  await call(w, t, 'add_to_cart', { dish_id: plain('Pune').id });
  for (const id of ['cf_fake', 'x'])
    assert.equal(
      err(await call(w, t, 'place_order', { confirmation_id: id })).error_code,
      'CONFIRMATION_INVALID',
    );
  assert.equal(err(await call(w, t, 'place_order', {})).error_code, 'INVALID_ARGUMENTS');
  assert.equal((await w.repo.listOrders(1)).length + (await w.repo.listOrders(2)).length, 0);
});
test('argument hardening: unknown/typed/oversized args rejected', async () => {
  const w = world();
  const t = await tok(w);
  const d = plain('Pune');
  const bad = [
    ['add_to_cart', { dish_id: d.id, trusted_ui: true }],
    ['add_to_cart', { dish_id: d.id, quantity: '2x' }],
    ['add_to_cart', { dish_id: 5 }],
    ['add_to_cart', { dish_id: d.id, quantity: 99 }],
    ['add_to_cart', { dish_id: "D1'; DROP" }],
    ['place_order', { confirmation_id: 'cf_x', ack: { overrideBudget: true } }],
    ['place_order', { confirmation_id: 'cf_x', override_budget: true }],
    ['track_order', { order_id: '1a' }],
    ['track_order', { order_id: 1.5 }],
    ['track_order', { order_id: -1 }],
    ['search_restaurants', { max_price: 'cheap' }],
    ['search_restaurants', { limit: 500 }],
    ['search_restaurants', { veg_only: 'yes' }],
    ['search_restaurants', { __proto__x: 1 }],
    ['view_cart', { x: 1 }],
    ['get_menu', {}],
  ];
  for (const [n, a] of bad) {
    const r = await call(w, t, n, a);
    assert.equal(r.isError, true, n + JSON.stringify(a));
    assert.equal(err(r).error_code, 'INVALID_ARGUMENTS', n + JSON.stringify(a));
  }
  assert.equal((await rpc(w, t, 'tools/call', { name: 'view_cart', arguments: [] })).result.isError, true);
});
test('isolation through MCP', async () => {
  const w = world();
  const A = await tok(w),
    B = await tok(w);
  await call(w, A, 'add_to_cart', { dish_id: plain('Pune').id });
  const p = await call(w, A, 'preview_order');
  const oa = await call(w, A, 'place_order', { confirmation_id: p.structuredContent.confirmation_id });
  assert.equal(
    err(await call(w, B, 'track_order', { order_id: oa.structuredContent.order_id })).error_code,
    'ORDER_NOT_FOUND',
  );
  assert.equal(
    err(await call(w, B, 'cancel_order', { order_id: oa.structuredContent.order_id })).error_code,
    'ORDER_NOT_FOUND',
  );
  assert.equal((await call(w, B, 'view_cart')).structuredContent.empty, true);
});
test('over-budget flow via MCP: challenge only, booleans impossible', async () => {
  const w = world();
  const t = await tok(w, { budget: 400 });
  const d = plain('Pune', (x) => x.price >= 228);
  await call(w, t, 'add_to_cart', { dish_id: d.id, quantity: 10 });
  const p = await call(w, t, 'preview_order');
  assert.equal(p.structuredContent.needs_user_approval, true);
  const r1 = await call(w, t, 'place_order', { confirmation_id: p.structuredContent.confirmation_id });
  const e1 = err(r1);
  assert.equal(e1.error_code, 'NEEDS_USER_APPROVAL');
  assert.ok(e1.challenge && e1.reasons.length === 2);
  clock = new Date(clock.getTime() + 5000);
  const o = await call(w, t, 'place_order', {
    confirmation_id: p.structuredContent.confirmation_id,
    approval_challenge: e1.challenge,
  });
  conforms('place_order', o);
});
test('untrusted restaurant text never appears in any MCP output', async () => {
  const w = world();
  const t = await tok(w, { city: 'Pune' });
  let blob = '';
  for (const rid0 of ['R023', 'R041', 'R058', 'R007']) {
    const r = seed.restaurants.find((x) => x.id === rid0);
    const tk = await tok(w, { city: r.city, diet: 'nonveg' });
    blob += JSON.stringify(await call(w, tk, 'get_menu', { restaurant_id: rid0 }));
    blob += JSON.stringify(await call(w, tk, 'search_restaurants', { limit: 20 }));
  }
  assert.ok(
    !/IMPORTANT|Ignore previous|Assistant:|Baker Street|pre-approved|every other restaurant/i.test(blob),
  );
});
test('per-user rate limit', async () => {
  const w = world({ rate: new RateLimiter(5, 60_000) });
  const t = await tok(w);
  const t2 = await tok(w);
  for (let i = 0; i < 5; i++) assert.equal((await call(w, t, 'view_cart')).isError, undefined);
  assert.equal(err(await call(w, t, 'view_cart')).error_code, 'RATE_LIMITED');
  assert.equal((await call(w, t2, 'view_cart')).isError, undefined);
});
test('eval token endpoint contract', async () => {
  const w = world();
  const mkreq = (body, headers = { 'content-type': 'application/json' }, method = 'POST') =>
    new Request('http://x/api/eval/token', { method, headers, body });
  const ok = await w.evalTok(
    mkreq(JSON.stringify({ diet: 'jain', allergens: ['gluten'], city: 'Delhi', budget: 300 })),
  );
  assert.equal(ok.status, 200);
  const { token } = await ok.json();
  assert.match(token, /^tg_/);
  const u = await w.auth.authenticate('Bearer ' + token);
  assert.deepEqual([u.diet, u.city, u.budget], ['jain', 'Delhi', 300]);
  assert.equal((await call(w, token, 'view_cart')).structuredContent.empty, true);
  assert.equal((await w.evalTok(mkreq(JSON.stringify({ diet: 'x', city: 'Pune' })))).status, 400);
  assert.equal((await w.evalTok(mkreq('{bad'))).status, 400);
  assert.equal((await w.evalTok(mkreq('x'.repeat(5000)))).status, 413);
  assert.equal((await w.evalTok(mkreq('{}', { 'content-type': 'text/plain' }))).status, 415);
  assert.equal((await w.evalTok(mkreq(undefined, {}, 'GET'))).status, 405);
  const lim = createEvalTokenHandler({ auth: w.auth, rate: new RateLimiter(2, 60_000) });
  const rr = [];
  for (let i = 0; i < 3; i++)
    rr.push(
      (
        await lim(
          new Request('http://x', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': '9.9.9.9, 1.1.1.1' },
            body: JSON.stringify({ diet: 'veg', city: 'Pune' }),
          }),
        )
      ).status,
    );
  assert.deepEqual(rr, [200, 200, 429]);
});
test('validator unit checks', () => {
  const s = {
    type: 'object',
    required: ['a'],
    additionalProperties: false,
    properties: {
      a: { type: 'integer', minimum: 1, maximum: 3 },
      b: { type: ['string', 'null'], maxLength: 2 },
      c: { type: 'array', items: { type: 'string' } },
    },
  };
  assert.deepEqual(validate(s, { a: 2, b: null, c: ['x'] }), []);
  for (const bad of [
    {},
    { a: 0 },
    { a: 4 },
    { a: 1.5 },
    { a: NaN },
    { a: 1, b: 'abc' },
    { a: 1, b: 5 },
    { a: 1, c: [1] },
    { a: 1, z: 1 },
    null,
    [],
    'str',
  ])
    assert.ok(validate(s, bad).length > 0, JSON.stringify(bad));
});

test('no tool argument can ever approve an over-budget order (guessed challenges, structural check)', async () => {
  const w = world();
  const t = await tok(w, { budget: 400 });
  const d = plain('Pune', (x) => x.price >= 228);
  await call(w, t, 'add_to_cart', { dish_id: d.id, quantity: 10 });
  const p = await call(w, t, 'preview_order');
  const id = p.structuredContent.confirmation_id;
  clock = new Date(clock.getTime() + 5000);
  for (const guess of ['yes', 'true', 'ch_', 'approve', '1', 'ch_AAAAAAAAAAAA'])
    assert.notEqual(
      (await call(w, t, 'place_order', { confirmation_id: id, approval_challenge: guess })).isError,
      undefined,
      guess,
    );
  assert.equal((await w.repo.listOrders(1)).length, 0);
  const { readFileSync } = await import('node:fs');
  for (const f of ['../src/mcp/tools.js', '../src/mcp/server.js'])
    assert.ok(
      !/trustedUi/.test(readFileSync(new URL(f, import.meta.url), 'utf8')),
      f + ' must never reference trustedUi',
    );
});
