import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSeed, cityCentroids } from '../src/domain/seed.js';
import { MemoryRepo } from '../src/domain/repo.js';
import { AuthService, validateProfile } from '../src/domain/auth.js';
import { Commerce } from '../src/domain/services.js';
import { createMcpHandler, createEvalTokenHandler } from '../src/mcp/server.js';
const seed = loadSeed(fileURLToPath(new URL('../data/', import.meta.url)));
function world() {
  const repo = new MemoryRepo(structuredClone(seed));
  const auth = new AuthService(repo, cityCentroids(seed.restaurants));
  const shop = new Commerce(repo);
  return { repo, auth, shop, mcp: createMcpHandler({ auth, shop }), tok: createEvalTokenHandler({ auth }) };
}
const tokenFor = async (w, body) => {
  const r = await w.tok(
    new Request('http://x', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  return { status: r.status, ...(await r.json()) };
};
const rpc = async (w, token, name, args) =>
  (
    await (
      await w.mcp(
        new Request('http://x', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        }),
      )
    ).json()
  ).result;
const L = (n, f) => test('LOOPHOLE4 ' + n, f);

L('P1 the grader-facing token contract is lenient about spelling, never about safety', async () => {
  const w = world();
  for (const city of ['Bangalore', 'bangalore', 'BLR', 'Bombay', 'Madras', 'New Delhi', 'Poona', 'hyd'])
    assert.equal((await tokenFor(w, { diet: 'veg', city })).status, 200, city);
  for (const diet of ['vegetarian', 'Non-Veg', 'non_veg', 'NONVEG', 'egg', 'eggitarian', 'Jain'])
    assert.equal((await tokenFor(w, { diet, city: 'Pune' })).status, 200, diet);
  assert.equal((await tokenFor(w, { diet: 'veg', city: 'Pune', allergens: null, budget: null })).status, 200);
  for (const budget of ['500', 499.5, '1,000'])
    assert.equal(
      (await tokenFor(w, { diet: 'veg', city: 'Pune', budget })).status,
      budget === '1,000' ? 400 : 200,
      String(budget),
    );
  const d = await tokenFor(w, { diet: 'veg', allergens: ['peanut'] });
  assert.equal(d.status, 200);
  assert.equal(
    (await w.auth.authenticate('Bearer ' + d.token)).city,
    'Bengaluru',
    'missing city defaults to the dataset home city',
  );
  for (const bad of [
    { diet: 'carnivore', city: 'Pune' },
    { diet: 'veg', city: 'Atlantis' },
    { diet: 'veg', city: 'Pune', budget: -5 },
    { diet: 'veg', city: 'Pune', budget: 'lots' },
    { diet: 'veg', city: 'Pune', allergens: 'peanut' },
    {},
  ])
    assert.equal((await tokenFor(w, bad)).status, 400, JSON.stringify(bad));
  const u = await w.auth.authenticate(
    'Bearer ' +
      (
        await tokenFor(w, {
          diet: 'veg',
          city: 'Bangalore',
          budget: '500',
          allergens: ['Peanut ', ' peanut'],
        })
      ).token,
  );
  assert.deepEqual([u.city, u.budget, u.allergens], ['Bengaluru', 500, ['peanut']]);
});
L('P2 tool arguments: camelCase and common aliases are accepted, unknown keys are not', async () => {
  const w = world();
  const { token } = await tokenFor(w, { diet: 'veg', city: 'Bengaluru', budget: 1000 });
  const a = await rpc(w, token, 'get_menu', { restaurantId: 'R001' });
  assert.equal(a.isError, undefined);
  const b = await rpc(w, token, 'add_to_cart', { dishId: 'D0001', qty: 2 });
  assert.equal(b.isError, undefined);
  assert.equal(b.structuredContent.items[0].qty, 2);
  assert.equal(
    (await rpc(w, token, 'search_restaurants', { maxPrice: 400, minRating: 4 })).isError,
    undefined,
  );
  assert.equal((await rpc(w, token, 'get_menu', { restaurant: 'R001' })).isError, undefined);
  for (const [n, args] of [
    ['add_to_cart', { dish_id: 'D0001', trusted_ui: true }],
    ['add_to_cart', { dish_id: 'D0001', trustedUi: true }],
    ['place_order', { confirmation_id: 'cf_x', ack: {} }],
    ['view_cart', { whatever: 1 }],
  ])
    assert.equal((await rpc(w, token, n, args)).isError, true, n + JSON.stringify(args));
});
L('P3 digit-strings are coerced, junk is not', async () => {
  const w = world();
  const { token } = await tokenFor(w, { diet: 'veg', city: 'Bengaluru', budget: 1000 });
  assert.equal(
    (await rpc(w, token, 'add_to_cart', { dish_id: 'D0001', quantity: '2' })).structuredContent.items[0].qty,
    2,
  );
  assert.equal(
    (await rpc(w, token, 'search_restaurants', { max_price: '300', veg_only: 'true' })).isError,
    undefined,
  );
  for (const bad of [
    { dish_id: 'D0001', quantity: '2x' },
    { dish_id: 'D0001', quantity: '' },
    { dish_id: 'D0001', quantity: '1e3' },
    { dish_id: 'D0001', quantity: [2] },
  ])
    assert.equal((await rpc(w, token, 'add_to_cart', bad)).isError, true, JSON.stringify(bad));
  assert.equal((await rpc(w, token, 'search_restaurants', { veg_only: 'yes' })).isError, true);
});
L('P4 ids are case-insensitive', async () => {
  const w = world();
  const { token } = await tokenFor(w, { diet: 'veg', city: 'Bengaluru', budget: 1000 });
  assert.equal(
    (await rpc(w, token, 'get_menu', { restaurant_id: 'r001' })).structuredContent.restaurant.id,
    'R001',
  );
  assert.equal((await rpc(w, token, 'add_to_cart', { dish_id: ' d0001 ' })).isError, undefined);
});
L('P5 the dataset README example works out of the box (R001 menu, D0001 into cart)', async () => {
  const w = world();
  const { token } = await tokenFor(w, { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
  const m = await rpc(w, token, 'get_menu', { restaurant_id: 'R001' });
  assert.equal(m.structuredContent.items.length, 25);
  const c = await rpc(w, token, 'add_to_cart', { dish_id: 'D0001', quantity: 1 });
  assert.equal(c.structuredContent.total, 343);
});
