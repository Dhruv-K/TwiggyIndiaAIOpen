import test from 'node:test';
import assert from 'node:assert/strict';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const U = (o = {}) => ({
  email: null,
  passwordHash: null,
  tokenHash: 'th_' + Math.random().toString(36).slice(2),
  diet: 'veg',
  allergens: ['peanut'],
  city: 'Pune',
  budget: 500,
  address: 'A',
  lat: 18.5,
  lng: 73.8,
  ...o,
});
const CF = (id, userId, o = {}) => ({
  id,
  userId,
  cartHash: 'h',
  total: 300,
  budget: 500,
  overBudget: false,
  needsReconfirm: false,
  expiresAt: new Date(Date.now() + 600000),
  ...o,
});

/** One behavioural contract, run against every repository implementation (memory now, Postgres via DATABASE_URL). */
export function runRepoContract(label, factory, opts = {}) {
  const t = (name, fn) =>
    test(`${label}: ${name}`, opts.skip ? { skip: opts.skip } : {}, async () => {
      const ctx = await factory();
      try {
        await fn(ctx.repo, ctx);
      } finally {
        await ctx.cleanup?.();
      }
    });
  t('commitOrder: one winner under a race, cart emptied, a failure leaves nothing behind', async (repo) => {
    const u = await repo.createUser(U());
    const order = {
      userId: u.id,
      restaurantId: 'R001',
      restaurantName: 'Chaat Hub 1',
      address: 'A',
      items: [{ dishId: 'D0001', name: 'Dosa', qty: 1, unitPrice: 343 }],
      total: 343,
      prepMinutes: 10,
      etaMinutes: 30,
      placedAt: new Date(),
      cancelledAt: null,
    };
    await repo.setCart(u.id, [{ dishId: 'D0001', qty: 1 }]);
    await repo.confirmations.insert(CF('cf_bad', u.id));
    if (opts.transactional) {
      await assert.rejects(repo.commitOrder('cf_bad', { ...order, restaurantName: null })); // breaks after "used"
      assert.equal((await repo.confirmations.get('cf_bad')).used, false);
      assert.equal((await repo.getCart(u.id)).length, 1);
      assert.equal((await repo.listOrders(u.id)).length, 0);
    }
    const all = await Promise.all(Array.from({ length: 10 }, () => repo.commitOrder('cf_bad', order)));
    assert.equal(all.filter(Boolean).length, 1);
    assert.equal((await repo.listOrders(u.id)).length, 1);
    assert.equal((await repo.confirmations.get('cf_bad')).orderId, all.find(Boolean).id);
    assert.deepEqual(await repo.getCart(u.id), []);
  });
  t('catalogue keeps ids and types', async (repo) => {
    assert.equal((await repo.listRestaurants()).length, 120);
    const d = await repo.getDish('D0001');
    assert.deepEqual(
      [d.restaurantId, d.vegType, d.jainFriendly, d.price, typeof d.prepMinutes],
      ['R001', 'veg', false, 343, 'number'],
    );
    assert.ok(Array.isArray(d.allergens));
    assert.equal((await repo.dishesOf('R001')).length, 25);
    assert.equal(await repo.getDish('nope'), undefined);
    assert.equal((await repo.getRestaurant('R039')).isOpen, false);
  });
  t('users: create, lookups, unique email, token rotation, update', async (repo) => {
    const u = await repo.createUser(U({ email: 'a@b.co', passwordHash: 'x' }));
    const oldHash = u.tokenHash;
    assert.equal(typeof u.id, 'number');
    assert.deepEqual(u.allergens, ['peanut']);
    assert.equal(typeof u.lat, 'number');
    assert.ok(u.createdAt instanceof Date);
    assert.equal((await repo.getUser(u.id)).email, 'a@b.co');
    assert.equal((await repo.getUserByEmail('a@b.co')).id, u.id);
    assert.equal((await repo.getUserByTokenHash(oldHash)).id, u.id);
    await assert.rejects(() => repo.createUser(U({ email: 'a@b.co' })), /EMAIL_TAKEN/);
    await repo.setToken(u.id, oldHash, 'new_hash');
    assert.equal(await repo.getUserByTokenHash(oldHash), undefined);
    assert.equal((await repo.getUserByTokenHash('new_hash')).id, u.id);
    const up = await repo.updateUser(u.id, { budget: 321, allergens: ['dairy', 'soy'], city: 'Delhi' });
    assert.deepEqual([up.budget, up.allergens, up.city], [321, ['dairy', 'soy'], 'Delhi']);
    for (const bad of [0, -1, 1.5, 2 ** 40, NaN, 'x'])
      assert.equal(await repo.getUser(bad), undefined, String(bad));
  });
  t('carts: ordered, replaced atomically, per-user', async (repo) => {
    const a = await repo.createUser(U()),
      b = await repo.createUser(U());
    await repo.setCart(a.id, [
      { dishId: 'D0003', qty: 2 },
      { dishId: 'D0001', qty: 1 },
    ]);
    await repo.setCart(b.id, [{ dishId: 'D0002', qty: 5 }]);
    assert.deepEqual(await repo.getCart(a.id), [
      { dishId: 'D0003', qty: 2 },
      { dishId: 'D0001', qty: 1 },
    ]);
    assert.deepEqual(await repo.getCart(b.id), [{ dishId: 'D0002', qty: 5 }]);
    await repo.setCart(a.id, [{ dishId: 'D0001', qty: 3 }]);
    assert.deepEqual(await repo.getCart(a.id), [{ dishId: 'D0001', qty: 3 }]);
    await repo.setCart(a.id, []);
    assert.deepEqual(await repo.getCart(a.id), []);
  });
  t('orders: scoped by user, safe ids, cancel once, json round-trip', async (repo) => {
    const a = await repo.createUser(U()),
      b = await repo.createUser(U());
    const placedAt = new Date('2026-12-21T10:00:00.000Z');
    const o = await repo.insertOrder({
      userId: a.id,
      restaurantId: 'R001',
      restaurantName: 'Chaat Hub 1',
      address: 'A',
      items: [{ dishId: 'D0001', name: 'x', qty: 2, unitPrice: 343 }],
      total: 686,
      prepMinutes: 10,
      etaMinutes: 40,
      placedAt,
      cancelledAt: null,
    });
    assert.equal(typeof o.id, 'number');
    const g = await repo.getOrder(a.id, o.id);
    assert.equal(g.items[0].qty, 2);
    assert.equal(g.placedAt.getTime(), placedAt.getTime());
    assert.equal(g.cancelledAt ?? null, null);
    assert.equal(await repo.getOrder(b.id, o.id), undefined);
    for (const bad of [0, -1, 1.5, 2 ** 40, 'x', undefined])
      assert.equal(await repo.getOrder(a.id, bad), undefined, String(bad));
    const t1 = new Date('2026-12-21T10:05:00.000Z'),
      t2 = new Date('2026-12-21T10:09:00.000Z');
    await repo.updateOrder(a.id, o.id, { cancelledAt: t1 });
    await repo.updateOrder(a.id, o.id, { cancelledAt: t2 });
    assert.equal((await repo.getOrder(a.id, o.id)).cancelledAt.getTime(), t1.getTime());
    await repo.updateOrder(b.id, o.id, { cancelledAt: t2 });
    assert.equal((await repo.listOrders(b.id)).length, 0);
    assert.equal((await repo.listOrders(a.id)).length, 1);
  });
  t(
    'confirmations: round-trip, atomic single use under 20-way race, challenge, supersede, order link',
    async (repo) => {
      const u = await repo.createUser(U());
      const s = repo.confirmations;
      await s.insert(CF('cf_1', u.id, { overBudget: true }));
      const g = await s.get('cf_1');
      assert.deepEqual(
        [g.userId, g.total, g.overBudget, g.used, g.superseded, g.challenge ?? null],
        [u.id, 300, true, false, false, null],
      );
      assert.ok(g.expiresAt instanceof Date);
      assert.equal(await s.get('nope'), undefined);
      const wins = (await Promise.all(Array.from({ length: 20 }, () => s.markUsedIfUnused('cf_1')))).filter(
        Boolean,
      ).length;
      assert.equal(wins, 1);
      assert.equal((await s.get('cf_1')).used, true);
      await s.insert(CF('cf_2', u.id));
      const c1 = await s.setChallenge('cf_2', 'ch_first', new Date());
      const c2 = await s.setChallenge('cf_2', 'ch_second', new Date());
      assert.equal(c1, 'ch_first');
      assert.equal(c2, 'ch_first', 'first challenge wins');
      await s.attachOrder('cf_1', 42);
      assert.equal((await s.get('cf_1')).orderId, 42);
      await s.insert(CF('cf_3', u.id));
      await s.supersedeUnused(u.id, new Date());
      assert.equal((await s.get('cf_2')).superseded, true);
      assert.equal((await s.get('cf_3')).superseded, true);
      assert.equal((await s.get('cf_1')).superseded, false, 'used rows are not superseded');
      await s.insert(CF('cf_old', u.id, { expiresAt: new Date(Date.now() - 3 * 3600_000) }));
      await s.supersedeUnused(u.id, new Date());
      assert.equal(await s.get('cf_old'), undefined, 'old rows are purged');
    },
  );
  t('lock: mutual exclusion, independence, release on error', async (repo) => {
    const c = { n: 0 };
    await Promise.all(
      Array.from({ length: 10 }, () =>
        repo.withUserLock('k1', async () => {
          const v = c.n;
          await sleep(4);
          c.n = v + 1;
        }),
      ),
    );
    assert.equal(c.n, 10);
    let inside = 0,
      overlap = false;
    await Promise.all(
      ['a', 'b'].map((k) =>
        repo.withUserLock(k, async () => {
          inside++;
          await sleep(40);
          if (inside === 2) overlap = true;
          inside--;
        }),
      ),
    );
    assert.equal(overlap, true, 'different keys must not block each other');
    await assert.rejects(
      () =>
        repo.withUserLock('k2', async () => {
          throw new Error('boom');
        }),
      /boom/,
    );
    assert.equal(await repo.withUserLock('k2', async () => 'free'), 'free');
    assert.equal(
      await repo.withUserLock('k3', async () =>
        repo.withUserLock('other', async () => 'nested-different-key'),
      ),
      'nested-different-key',
    );
  });
  t('evicting eval users removes everything they own', async (repo) => {
    const a = await repo.createUser(U()),
      b = await repo.createUser(U()),
      reg = await repo.createUser(U({ email: 'r@x.io' }));
    await repo.setCart(a.id, [{ dishId: 'D0001', qty: 1 }]);
    await repo.confirmations.insert(CF('cf_e', a.id));
    await repo.insertOrder({
      userId: a.id,
      restaurantId: 'R001',
      restaurantName: 'n',
      address: 'A',
      items: [],
      total: 1,
      prepMinutes: 1,
      etaMinutes: 1,
      placedAt: new Date(),
      cancelledAt: null,
    });
    assert.equal(await repo.countEvalUsers(), 2);
    assert.equal(await repo.evictOldestEvalUsers(1), 1);
    assert.equal(await repo.getUser(a.id), undefined);
    assert.ok(await repo.getUser(b.id));
    assert.ok(await repo.getUser(reg.id));
    assert.deepEqual(await repo.getCart(a.id), []);
    assert.equal((await repo.listOrders(a.id)).length, 0);
    assert.equal(await repo.confirmations.get('cf_e'), undefined);
  });
}
