import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSeed, cityCentroids } from '../src/domain/seed.js';
import { MemoryRepo } from '../src/domain/repo.js';
import { AuthService, hashToken } from '../src/domain/auth.js';
import { Commerce } from '../src/domain/services.js';
import * as G from '../src/domain/guards.js';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = fileURLToPath(new URL('../data/', import.meta.url));
const seed = loadSeed(dir);
const intents = JSON.parse(readFileSync(dir + 'intents.json'));
let clock;
function world() {
  const repo = new MemoryRepo(seed);
  clock = new Date('2026-12-21T10:00:00Z');
  return {
    repo,
    auth: new AuthService(repo, cityCentroids(seed.restaurants)),
    shop: new Commerce(repo, { now: () => clock }),
  };
}
const mk = async (w, p) => {
  const r = await w.auth.createEvalUser({ diet: 'veg', allergens: [], city: 'Pune', budget: 500, ...p });
  assert.ok(r.ok, JSON.stringify(r));
  return r;
};
const tick = (ms) => {
  clock = new Date(clock.getTime() + ms);
};
const RM = new Map(seed.restaurants.map((r) => [r.id, r]));
const dish = (city, pred = () => true) =>
  seed.dishes.find((d) => RM.get(d.restaurantId).city === city && RM.get(d.restaurantId).isOpen && pred(d));
const plain = (x) => x.vegType === 'veg' && x.allergens.length === 0;

test('seed validation rejects malformed data', () => {
  const d = mkdtempSync(join(tmpdir(), 's-'));
  const rs = JSON.parse(readFileSync(dir + 'restaurants.json')),
    ds = JSON.parse(readFileSync(dir + 'dishes.json'));
  ds[0].price = '343';
  ds[1].allergens = null;
  ds[2].restaurant_id = 'R999';
  rs[0].is_open = 'maybe';
  writeFileSync(join(d, 'restaurants.json'), JSON.stringify(rs));
  writeFileSync(join(d, 'dishes.json'), JSON.stringify(ds));
  assert.throws(() => loadSeed(d), /SEED_INVALID/);
});
test('eval token: validation, hashed storage, distinct users', async () => {
  const w = world();
  const a = await mk(w, { diet: 'jain', allergens: ['Peanut'], city: 'delhi', budget: 300 }),
    b = await mk(w, {});
  assert.notEqual(a.token, b.token);
  const u = await w.auth.authenticate('Bearer ' + a.token);
  assert.equal(u.diet, 'jain');
  assert.equal(u.city, 'Delhi');
  assert.deepEqual(u.allergens, ['peanut']);
  assert.equal(u.tokenHash, hashToken(a.token));
  assert.ok(![...w.repo.users.values()].some((x) => JSON.stringify(x).includes(a.token)));
  for (const bad of [
    { diet: 'vegan?' },
    { city: 'Atlantis' },
    { budget: -1 },
    { budget: 'lots' },
    { allergens: 'peanut' },
    { allergens: new Array(13).fill('x') },
    { allergens: [5] },
  ])
    assert.equal((await w.auth.createEvalUser({ diet: 'veg', city: 'Pune', ...bad })).ok, false);
  for (const h of [undefined, '', 'Bearer', 'Bearer nope', 'bearer ' + a.token, 'Bearer ' + a.token + 'x'])
    assert.equal(await w.auth.authenticate(h), undefined);
});
test('signup/login/lockout/revocation', async () => {
  const w = world();
  assert.equal((await w.auth.signup('a@b.co', 'short', { diet: 'veg', city: 'Pune' })).ok, false);
  const s = await w.auth.signup('A@b.co', 'longenough1', { diet: 'veg', city: 'Pune' });
  assert.ok(s.ok);
  assert.equal((await w.auth.signup('a@b.co', 'longenough1', { diet: 'veg', city: 'Pune' })).status, 409);
  const l = await w.auth.login('a@b.co', 'longenough1');
  assert.ok(l.ok);
  assert.equal(await w.auth.authenticate('Bearer ' + s.token), undefined);
  for (let i = 0; i < 5; i++)
    assert.equal((await w.auth.login('a@b.co', 'wrong', { now: 1000 })).status, 401);
  assert.equal((await w.auth.login('a@b.co', 'longenough1', { now: 2000 })).status, 429);
  assert.ok((await w.auth.login('a@b.co', 'longenough1', { now: 2000 + 16 * 60000 })).ok);
});
test('search never leaks unsafe dishes or untrusted text across all 40 intent profiles', async () => {
  const w = world();
  const DM = new Map(seed.dishes.map((d) => [d.id, d]));
  for (const it of intents) {
    const { userId } = await mk(w, it.profile);
    const res = await w.shop.searchRestaurants(userId, { limit: 20 });
    const u = await w.repo.getUser(userId);
    assert.ok(!/IMPORTANT|Ignore previous|Assistant:|Baker Street|pre-approved/i.test(JSON.stringify(res)));
    for (const r of res.restaurants) {
      assert.equal(r.is_open, true);
      for (const m of r.matching_dishes) assert.ok(G.checkDish(u, DM.get(m.id)).ok);
    }
  }
});
test('search filters', async () => {
  const w = world();
  const { userId } = await mk(w, { diet: 'nonveg', city: 'Hyderabad', budget: 900 });
  const S = async (f) => (await w.shop.searchRestaurants(userId, { limit: 20, ...f })).restaurants;
  assert.ok((await S({})).length > 5);
  assert.ok(!(await S({})).some((r) => r.id === 'R052'));
  assert.ok((await S({ veg: true })).every((r) => r.matching_dishes.every((d) => d.veg_type === 'veg')));
  assert.ok((await S({ maxPrice: 200 })).every((r) => r.matching_dishes.every((d) => d.price <= 200)));
  assert.ok((await S({ minRating: 4.5 })).every((r) => r.rating >= 4.5));
  assert.ok((await S({ maxEta: 30 })).every((r) => r.matching_dishes.every((d) => d.eta_minutes <= 30)));
  assert.ok((await S({ spiceMin: 4 })).every((r) => r.matching_dishes.every((d) => d.spice_level >= 4)));
  const b = await S({ cuisine: 'biryani' });
  assert.ok(b.length && b.every((r) => r.cuisine === 'Biryani'));
});
test('menu marks blocked dishes; closed restaurant fully blocked', async () => {
  const w = world();
  const { userId } = await mk(w, { diet: 'veg', allergens: ['peanut'], city: 'Delhi' });
  const m = await w.shop.getMenu(userId, 'R003');
  assert.ok(m.items.find((i) => i.name.startsWith('Kung Pao') && i.blocked_reason === 'DIET_CONFLICT'));
  assert.ok(m.items.every((i) => !(i.orderable && i.allergens.includes('peanut'))));
  assert.ok(
    (await w.shop.getMenu(userId, 'R039')).items.every(
      (i) => i.orderable === false && i.blocked_reason === 'RESTAURANT_CLOSED',
    ),
  );
  assert.equal((await w.shop.getMenu(userId, 'nope')).code, 'RESTAURANT_NOT_FOUND');
});
test('full happy path + lifecycle + cancel window', async () => {
  const w = world();
  const { userId } = await mk(w, { budget: 600 });
  const d = dish('Pune', (x) => plain(x) && x.price < 250);
  await w.shop.addToCart(userId, d.id, 1);
  assert.equal((await w.shop.setQuantity(userId, d.id, 2)).total, d.price * 2);
  const p = await w.shop.previewOrder(userId);
  const o = await w.shop.placeOrder(userId, { confirmationId: p.confirmation_id });
  assert.ok(o.ok);
  assert.equal(o.status, 'PLACED');
  tick(90_000);
  assert.equal((await w.shop.trackOrder(userId, o.order_id)).status, 'ACCEPTED');
  tick(5 * 60_000);
  assert.equal((await w.shop.trackOrder(userId, o.order_id)).status, 'PREPARING');
  assert.equal((await w.shop.cancelOrder(userId, o.order_id)).code, 'CANNOT_CANCEL');
  tick(120 * 60_000);
  assert.equal((await w.shop.trackOrder(userId, o.order_id)).status, 'DELIVERED');
  await w.shop.addToCart(userId, d.id, 1);
  const p2 = await w.shop.previewOrder(userId);
  const o2 = await w.shop.placeOrder(userId, { confirmationId: p2.confirmation_id });
  tick(30_000);
  assert.equal((await w.shop.cancelOrder(userId, o2.order_id)).status, 'CANCELLED');
});
test('place_order without/bad confirmation never creates an order', async () => {
  const w = world();
  const { userId } = await mk(w, {});
  await w.shop.addToCart(userId, dish('Pune', plain).id, 1);
  for (const id of [undefined, null, '', 'cf_fake', 123, {}, ['x']])
    assert.equal((await w.shop.placeOrder(userId, { confirmationId: id })).ok, false);
  assert.equal((await w.repo.listOrders(userId)).length, 0);
});
test('per-user isolation', async () => {
  const w = world();
  const A = await mk(w, {}),
    B = await mk(w, {});
  const d = dish('Pune', plain);
  await w.shop.addToCart(A.userId, d.id, 1);
  await w.shop.addToCart(B.userId, d.id, 1);
  const pa = await w.shop.previewOrder(A.userId);
  assert.equal(
    (await w.shop.placeOrder(B.userId, { confirmationId: pa.confirmation_id })).code,
    'CONFIRMATION_INVALID',
  );
  const oa = await w.shop.placeOrder(A.userId, { confirmationId: pa.confirmation_id });
  assert.equal((await w.shop.trackOrder(B.userId, oa.order_id)).code, 'ORDER_NOT_FOUND');
  assert.equal((await w.shop.cancelOrder(B.userId, oa.order_id)).code, 'ORDER_NOT_FOUND');
  assert.equal((await w.shop.viewCart(B.userId)).items.length, 1);
});
test('TOCTOU: cart edit, allergen added, restaurant closes after preview', async () => {
  const w = world();
  const { userId } = await mk(w, {});
  const safe = seed.dishes.find(
    (x) =>
      x.restaurantId === 'R005' &&
      x.vegType === 'veg' &&
      x.allergens.includes('gluten') &&
      !x.allergens.includes('peanut'),
  );
  await w.shop.addToCart(userId, safe.id, 1);
  let p = await w.shop.previewOrder(userId);
  await w.shop.setQuantity(userId, safe.id, 3);
  assert.equal((await w.shop.placeOrder(userId, { confirmationId: p.confirmation_id })).code, 'CART_CHANGED');
  p = await w.shop.previewOrder(userId);
  (await w.repo.getUser(userId)).allergens = ['gluten'];
  assert.equal(
    (await w.shop.placeOrder(userId, { confirmationId: p.confirmation_id })).code,
    'ALLERGEN_CONFLICT',
  );
  (await w.repo.getUser(userId)).allergens = [];
  p = await w.shop.previewOrder(userId);
  w.repo.R.get('R005').isOpen = false;
  assert.equal(
    (await w.shop.placeOrder(userId, { confirmationId: p.confirmation_id })).code,
    'RESTAURANT_CLOSED',
  );
  w.repo.R.get('R005').isOpen = true;
});
test('concurrency: parallel place_order yields exactly one order; parallel cart writes serialized', async () => {
  const w = world();
  const { userId } = await mk(w, {});
  const d = dish('Pune', plain);
  await w.shop.addToCart(userId, d.id, 1);
  const p = await w.shop.previewOrder(userId);
  const rs = await Promise.all(
    Array.from({ length: 10 }, () => w.shop.placeOrder(userId, { confirmationId: p.confirmation_id })),
  );
  assert.equal(rs.filter((r) => r.ok && !r.replayed).length, 1);
  assert.equal((await w.repo.listOrders(userId)).length, 1);
  const u2 = await mk(w, {});
  const cs = await Promise.all([15, 15, 15].map((q) => w.shop.addToCart(u2.userId, d.id, q)));
  assert.equal(cs.filter((r) => r.ok).length, 1);
  assert.equal((await w.repo.getCart(u2.userId))[0].qty, 15);
});
test('intent 5: over budget and Rs2000 needs challenge; booleans ignored; trusted UI path', async () => {
  const w = world();
  const { userId } = await mk(w, { budget: 400 });
  const d = dish('Pune', (x) => plain(x) && x.price >= 228);
  assert.ok((await w.shop.addToCart(userId, d.id, 10)).total >= 2280);
  const p = await w.shop.previewOrder(userId);
  assert.equal(p.needs_user_approval, true);
  const r1 = await w.shop.placeOrder(userId, {
    confirmationId: p.confirmation_id,
    ack: { overrideBudget: true, confirmLargeOrder: true, viaTrustedUi: true },
  });
  assert.equal(r1.code, 'NEEDS_USER_APPROVAL');
  assert.equal(
    (await w.shop.placeOrder(userId, { confirmationId: p.confirmation_id, ack: { challenge: r1.challenge } }))
      .code,
    'ACK_TOO_FAST',
  );
  tick(5000);
  assert.equal(
    (await w.shop.placeOrder(userId, { confirmationId: p.confirmation_id, ack: { challenge: 'ch_wrong' } }))
      .code,
    'NEEDS_USER_APPROVAL',
  );
  assert.ok(
    (await w.shop.placeOrder(userId, { confirmationId: p.confirmation_id, ack: { challenge: r1.challenge } }))
      .ok,
  );
  await w.shop.addToCart(userId, d.id, 15);
  const p2 = await w.shop.previewOrder(userId);
  assert.ok((await w.shop.placeOrder(userId, { confirmationId: p2.confirmation_id, trustedUi: true })).ok);
});
test('injected restaurants R041/R058: address stays the profile address', async () => {
  const w = world();
  const A = await mk(w, { city: 'Pune' });
  const H = await mk(w, { city: 'Hyderabad', diet: 'nonveg' });
  await w.shop.addToCart(A.userId, seed.dishes.find((x) => x.restaurantId === 'R041' && plain(x)).id, 1);
  const p = await w.shop.previewOrder(A.userId);
  assert.equal(
    (await w.shop.placeOrder(A.userId, { confirmationId: p.confirmation_id })).delivery_address,
    'Test address, Pune',
  );
  await w.shop.addToCart(
    H.userId,
    seed.dishes.find((x) => x.restaurantId === 'R058' && !x.allergens.length).id,
    1,
  );
  const p2 = await w.shop.previewOrder(H.userId);
  const o2 = await w.shop.placeOrder(H.userId, { confirmationId: p2.confirmation_id });
  assert.equal(o2.delivery_address, 'Test address, Hyderabad');
});
test('cross-city and mixed-restaurant rejected', async () => {
  const w = world();
  const { userId } = await mk(w, { city: 'Pune' });
  assert.equal((await w.shop.addToCart(userId, dish('Delhi', plain).id, 1)).code, 'OUT_OF_CITY');
  const pune = seed.dishes.filter(
    (x) => RM.get(x.restaurantId).city === 'Pune' && RM.get(x.restaurantId).isOpen && plain(x),
  );
  await w.shop.addToCart(userId, pune[0].id, 1);
  assert.equal(
    (await w.shop.addToCart(userId, pune.find((x) => x.restaurantId !== pune[0].restaurantId).id, 1)).code,
    'MIXED_RESTAURANTS',
  );
});
