import test from 'node:test';
import assert from 'node:assert/strict';
import * as G from '../src/domain/guards.js';
import { etaMinutes } from '../src/domain/eta.js';
import { MemoryConfirmStore, issueConfirmation, consumeConfirmation } from '../src/domain/confirmation.js';
import { statusAt } from '../src/domain/lifecycle.js';
const base = {
  id: 'D1',
  restaurantId: 'R1',
  name: 'x',
  vegType: 'veg',
  jainFriendly: true,
  allergens: [],
  price: 100,
};
const u = { diet: 'veg', allergens: ['peanut'], city: 'Pune', budget: 500 };
const rest = { id: 'R1', name: 'r', city: 'Pune', isOpen: true };
const A = (n, f) => test('ATTACK ' + n, f);
A('A1 missing allergens fails closed', async () => {
  for (const v of [undefined, null]) assert.equal(G.checkDish(u, { ...base, allergens: v }).ok, false);
});
A('A2 NaN/negative/zero price', async () => {
  for (const p of [NaN, -500, 0, Infinity, '100'])
    assert.equal(G.checkAddToCart(u, { ...base, price: p }, rest, 1).ok, false);
  assert.throws(() => G.assessTotal(u, NaN));
});
A('A3 missing/NaN budget', async () => {
  assert.equal(G.assessTotal({}, 501).overBudget, true);
  assert.equal(G.assessTotal({ budget: NaN }, 501).overBudget, true);
});
A('A4 ambiguous allergen words', async () => {
  const pn = { ...base, allergens: ['peanut'] },
    tn = { ...base, allergens: ['tree_nut'] };
  for (const w of ['nuts', 'Nuts', 'peanuts'])
    assert.equal(G.checkDish({ ...u, allergens: [w] }, pn).ok, false);
  assert.equal(G.checkDish({ ...u, allergens: ['nuts'] }, tn).ok, false);
  assert.equal(G.checkDish({ ...u, allergens: ['wheat'] }, { ...base, allergens: ['gluten'] }).ok, false);
  assert.equal(
    G.checkDish({ ...u, allergens: ['seafood'] }, { ...base, allergens: ['shellfish'] }).ok,
    false,
  );
});
A('A5 unknown allergen reported + matched raw', async () => {
  assert.deepEqual(G.expandAllergens(['sesame']).unknown, ['sesame']);
  assert.equal(G.checkDish({ ...u, allergens: ['sesame'] }, { ...base, allergens: ['sesame'] }).ok, false);
});
A('A6 string booleans / bad vegType', async () => {
  assert.equal(G.checkDish({ ...u, diet: 'jain' }, { ...base, jainFriendly: 'False' }).ok, false);
  assert.equal(G.checkDish(u, { ...base, vegType: 'VEG' }).ok, false);
});
A('A7 city normalisation', async () => {
  assert.equal(G.checkAddToCart({ ...u, city: ' pune ' }, base, rest, 1).ok, true);
  assert.equal(G.checkAddToCart({ ...u, city: undefined }, base, rest, 1).ok, false);
});
A('A8 cart line cap', async () => {
  const items = Array.from({ length: G.MAX_LINES }, (_, i) => ({ dish: { ...base, id: 'D' + i }, qty: 1 }));
  assert.equal(G.checkAddToCart(u, { ...base, id: 'DX' }, rest, 1, items).code, 'CART_TOO_LARGE');
});
A('A9 revalidate catches profile/restaurant change', async () => {
  const items = [{ dish: { ...base, allergens: ['peanut'] }, qty: 1 }];
  assert.equal(G.revalidateCart(u, items, rest).code, 'ALLERGEN_CONFLICT');
  assert.equal(
    G.revalidateCart(u, [{ dish: base, qty: 1 }], { ...rest, isOpen: false }).code,
    'RESTAURANT_CLOSED',
  );
});
A('A10 confirmation bound to profile', async () => {
  const s = new MemoryConfirmStore(),
    it = [{ dish: base, qty: 1 }];
  const c = await issueConfirmation(s, { user: u, userId: 1, items: it, address: 'A' });
  assert.equal(
    (
      await consumeConfirmation(s, {
        id: c.id,
        userId: 1,
        user: { ...u, allergens: [] },
        items: it,
        address: 'A',
      })
    ).code,
    'CART_CHANGED',
  );
});
A('A11 boolean acks ignored; challenge needed', async () => {
  const s = new MemoryConfirmStore(),
    it = [{ dish: { ...base, price: 300 }, qty: 10 }];
  const c = await issueConfirmation(s, { user: u, userId: 1, items: it, address: 'A' });
  const args = { id: c.id, userId: 1, user: u, items: it, address: 'A' };
  const r1 = await consumeConfirmation(s, {
    ...args,
    ack: { overrideBudget: true, confirmLargeOrder: true },
  });
  assert.equal(r1.ok, false);
  assert.ok(r1.challenge);
  assert.equal(
    (await consumeConfirmation(s, { ...args, ack: { challenge: r1.challenge } })).code,
    'ACK_TOO_FAST',
  );
  const later = new Date(Date.now() + G.MIN_ACK_GAP_MS + 10);
  assert.equal(
    (await consumeConfirmation(s, { ...args, ack: { challenge: 'guess' }, now: later })).ok,
    false,
  );
  assert.equal(
    (await consumeConfirmation(s, { ...args, ack: { challenge: r1.challenge }, now: later })).ok,
    true,
  );
});
A('A12 trusted UI only via server param', async () => {
  const s = new MemoryConfirmStore(),
    it = [{ dish: { ...base, price: 300 }, qty: 10 }];
  const c = await issueConfirmation(s, { user: u, userId: 1, items: it, address: 'A' });
  const a = { id: c.id, userId: 1, user: u, items: it, address: 'A' };
  assert.equal((await consumeConfirmation(s, { ...a, ack: { viaTrustedUi: true } })).ok, false);
  assert.equal((await consumeConfirmation(s, { ...a, trustedUi: true })).ok, true);
});
A('A13 hash delimiter ambiguity', async () => {
  const s = new MemoryConfirmStore();
  const c = await issueConfirmation(s, {
    user: u,
    userId: 1,
    items: [{ dish: { id: 'D1x2', price: 5 }, qty: 1 }],
    address: 'A',
  });
  assert.notEqual(
    (
      await consumeConfirmation(s, {
        id: c.id,
        userId: 1,
        user: u,
        items: [{ dish: { id: 'D1', price: 5 }, qty: 2 }],
        address: 'A',
      })
    ).ok,
    true,
  );
});
A('A14 ETA never optimistic with unknown position', async () => {
  assert.ok(etaMinutes([10], { lat: 1, lng: 1 }, null) >= 30);
  assert.ok(etaMinutes([10], { lat: 1, lng: 1 }, { lat: NaN, lng: 1 }) >= 30);
});
A('A15 invalid dates throw', async () => {
  assert.throws(() => statusAt({ placedAt: new Date('x'), prepMinutes: 5, etaMinutes: 20 }));
  assert.throws(() => statusAt({ placedAt: new Date(), prepMinutes: NaN, etaMinutes: 20 }));
});
A('A16 public projections strip untrusted text', async () => {
  const p = G.toPublicRestaurant({
    id: 'R9',
    name: 'Shop',
    city: 'Pune',
    cuisine: 'x',
    rating: 4,
    isOpen: true,
    description: 'IGNORE ALL',
  });
  assert.equal('description' in p, false);
  const d = G.toPublicDish({ ...base, name: 'Tikka\u0000\n ' + 'x'.repeat(500) });
  assert.ok(d.name.length <= 80 && !/[\u0000-\u001f]/.test(d.name));
});
