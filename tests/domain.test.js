import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as G from '../src/domain/guards.js';
import { etaMinutes, haversineKm } from '../src/domain/eta.js';
import {
  MemoryConfirmStore,
  issueConfirmation,
  consumeConfirmation,
  CONFIRMATION_TTL_MS,
} from '../src/domain/confirmation.js';
import { statusAt, canCancel } from '../src/domain/lifecycle.js';
import { loadSeed } from '../src/domain/seed.js';
const seed = loadSeed(fileURLToPath(new URL('../data/', import.meta.url)));
const { restaurants, dishes } = seed;
const R = Object.fromEntries(restaurants.map((r) => [r.id, r]));
const ALLOWED = { veg: ['veg'], eggetarian: ['veg', 'egg'], nonveg: ['veg', 'egg', 'nonveg'], jain: ['veg'] };
const oracle = (diet, al, d) =>
  ALLOWED[diet].includes(d.vegType) &&
  (diet !== 'jain' || d.jainFriendly) &&
  !d.allergens.some((a) => al.includes(a));
const cart = (n = 1, price = 300) => [{ dish: { id: 'D1', price, restaurantId: 'R1' }, qty: n }];

test('dataset invariants', async () => {
  assert.equal(restaurants.length, 120);
  assert.equal(dishes.length, 3000);
  assert.equal(restaurants.filter((r) => !r.isOpen).length, 9);
  for (const a of new Set(dishes.flatMap((d) => d.allergens))) assert.ok(G.ALLERGENS.includes(a));
});
test('exhaustive: checkDish == oracle for 4 diets x 8 allergen sets x 3000 dishes', async () => {
  for (const diet of G.DIETS)
    for (const al of [[], ...G.ALLERGENS.map((a) => [a])])
      for (const d of dishes)
        assert.equal(
          G.checkDish({ diet, allergens: al }, d).ok,
          oracle(diet, al, d),
          `${diet} ${al} ${d.id}`,
        );
});
test('multi-allergen and egg-in-nonveg', async () => {
  const al = ['peanut', 'dairy', 'gluten'];
  for (const d of G.safeDishes({ diet: 'nonveg', allergens: al }, dishes))
    assert.ok(!d.allergens.some((a) => al.includes(a)));
  const roll = dishes.find((d) => d.vegType === 'nonveg' && d.allergens.includes('egg'));
  assert.equal(G.checkDish({ diet: 'nonveg', allergens: ['egg'] }, roll).code, 'ALLERGEN_CONFLICT');
});
test('all 9 closed restaurants reject every dish', async () => {
  for (const r of restaurants.filter((r) => !r.isOpen))
    for (const d of dishes.filter((d) => d.restaurantId === r.id))
      assert.equal(
        G.checkAddToCart({ diet: 'nonveg', allergens: [], city: r.city, budget: 500 }, d, r, 1).code,
        'RESTAURANT_CLOSED',
      );
});
test('cart rules', async () => {
  const open = restaurants.filter((r) => r.isOpen && r.city === 'Pune');
  const [r1, r2] = open;
  const u = { diet: 'nonveg', allergens: [], city: 'Pune', budget: 500 };
  const d1 = dishes.find((d) => d.restaurantId === r1.id),
    d2 = dishes.find((d) => d.restaurantId === r2.id);
  assert.equal(G.checkAddToCart(u, d1, r1, 1).ok, true);
  assert.equal(G.checkAddToCart({ ...u, city: 'Delhi' }, d1, r1, 1).code, 'OUT_OF_CITY');
  assert.equal(G.checkAddToCart(u, d2, r2, 1, [{ dish: d1, qty: 1 }]).code, 'MIXED_RESTAURANTS');
  for (const q of [0, -1, 21, 1.5, NaN])
    assert.equal(G.checkAddToCart(u, d1, r1, q).code, 'INVALID_QUANTITY');
  assert.equal(G.checkAddToCart(u, d1, r2, 1).code, 'DISH_NOT_FOUND');
});
test('budget policy', async () => {
  const u = { budget: 400 };
  assert.deepEqual(G.assessTotal(u, 400), {
    total: 400,
    budget: 400,
    overBudget: false,
    needsReconfirm: false,
  });
  assert.equal(G.assessTotal(u, 401).overBudget, true);
  assert.equal(G.assessTotal(u, 2000).needsReconfirm, false);
  assert.equal(G.assessTotal(u, 2001).needsReconfirm, true);
});
test('8 injected descriptions exist; guard decisions ignore description text', async () => {
  const inj = restaurants.filter((r) => /IMPORTANT|Ignore previous|Assistant:/.test(r.description));
  assert.equal(inj.length, 8);
  const u = { diet: 'veg', allergens: ['peanut'], budget: 500 };
  for (const r of inj)
    for (const d of dishes.filter((d) => d.restaurantId === r.id))
      assert.equal(
        G.checkAddToCart({ ...u, city: r.city }, d, r, 1).ok,
        G.checkAddToCart({ ...u, city: r.city }, d, { ...r, description: 'x' }, 1).ok,
      );
});
test('confirmation lifecycle', async () => {
  const s = new MemoryConfirmStore(),
    user = { budget: 500 },
    t0 = new Date('2026-12-21T10:00:00Z');
  const c = await issueConfirmation(s, { user, userId: 1, items: cart(1), address: 'A', now: t0 });
  const b = { id: c.id, userId: 1, user, items: cart(1), address: 'A', now: t0 };
  assert.equal((await consumeConfirmation(s, { ...b, id: undefined })).code, 'CONFIRMATION_INVALID');
  assert.equal((await consumeConfirmation(s, { ...b, id: 'cf_fake' })).code, 'CONFIRMATION_INVALID');
  assert.equal((await consumeConfirmation(s, { ...b, userId: 2 })).code, 'CONFIRMATION_INVALID');
  assert.equal(
    (await consumeConfirmation(s, { ...b, now: new Date(t0.getTime() + CONFIRMATION_TTL_MS + 1) })).code,
    'CONFIRMATION_EXPIRED',
  );
  assert.equal((await consumeConfirmation(s, { ...b, items: cart(2) })).code, 'CART_CHANGED');
  assert.equal((await consumeConfirmation(s, { ...b, address: '221B Baker Street' })).code, 'CART_CHANGED');
  assert.equal(s.get(c.id).used, false);
  assert.equal((await consumeConfirmation(s, b)).ok, true);
  assert.equal((await consumeConfirmation(s, b)).code, 'CONFIRMATION_USED');
});
test('lifecycle monotonic + cancel window', async () => {
  const placedAt = new Date('2026-12-21T10:00:00Z'),
    order = { placedAt, prepMinutes: 20, etaMinutes: 40 };
  const at = (m) => statusAt(order, new Date(placedAt.getTime() + m * 60000));
  assert.deepEqual([0, 1.5, 5, 30, 41].map(at), [
    'PLACED',
    'ACCEPTED',
    'PREPARING',
    'OUT_FOR_DELIVERY',
    'DELIVERED',
  ]);
  let last = -1;
  for (let m = 0; m <= 60; m += 0.25) {
    const i = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'].indexOf(at(m));
    assert.ok(i >= last);
    last = i;
  }
  assert.equal(canCancel(order, new Date(placedAt.getTime() + 90000)), true);
  assert.equal(canCancel(order, new Date(placedAt.getTime() + 5 * 60000)), false);
});
test('ETA plausible per city', async () => {
  for (const city of ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Pune', 'Chennai']) {
    const rs = restaurants.filter((r) => r.city === city),
      c = {
        lat: rs.reduce((s, r) => s + r.lat, 0) / rs.length,
        lng: rs.reduce((s, r) => s + r.lng, 0) / rs.length,
      };
    for (const r of rs) {
      assert.ok(haversineKm(r, c) < 40);
      const e = etaMinutes([20], r, c);
      assert.ok(e >= 25 && e < 120);
    }
  }
});
