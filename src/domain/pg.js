import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** Wrap a pg-compatible Pool (`pg` or `@neondatabase/serverless`) into the tiny interface the repo needs. */
export const makeDb = (pool) => ({
  query: (text, params) => pool.query(text, params),
  async tx(fn) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const r = await fn({ query: (t, p) => c.query(t, p) });
      await c.query('COMMIT');
      return r;
    } catch (e) {
      try {
        await c.query('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw e;
    } finally {
      c.release();
    }
  },
});
export const migrate = (db) =>
  db.query(readFileSync(new URL('../../db/schema.sql', import.meta.url), 'utf8'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const INT4 = 2147483647;
const userRow = (r) =>
  r && {
    id: r.id,
    email: r.email,
    passwordHash: r.password_hash,
    tokenHash: r.token_hash,
    diet: r.diet,
    allergens: r.allergens,
    city: r.city,
    budget: r.budget,
    address: r.address,
    lat: r.lat,
    lng: r.lng,
    createdAt: r.created_at,
  };
const orderRow = (r) =>
  r && {
    id: r.id,
    userId: r.user_id,
    restaurantId: r.restaurant_id,
    restaurantName: r.restaurant_name,
    address: r.address,
    items: r.items,
    total: r.total,
    prepMinutes: r.prep_minutes,
    etaMinutes: r.eta_minutes,
    placedAt: r.placed_at,
    cancelledAt: r.cancelled_at,
  };
const confRow = (r) =>
  r && {
    id: r.id,
    userId: r.user_id,
    cartHash: r.cart_hash,
    total: r.total,
    budget: r.budget,
    overBudget: r.over_budget,
    needsReconfirm: r.needs_reconfirm,
    used: r.used,
    superseded: r.superseded,
    orderId: r.order_id,
    challenge: r.challenge,
    challengeAt: r.challenge_at,
    expiresAt: r.expires_at,
  };
const restRow = (r) => ({
  id: r.id,
  name: r.name,
  city: r.city,
  cuisine: r.cuisine,
  description: r.description,
  lat: r.lat,
  lng: r.lng,
  rating: r.rating,
  openHours: r.open_hours,
  isOpen: r.is_open,
  priceBand: r.price_band,
});
const dishRow = (r) => ({
  id: r.id,
  restaurantId: r.restaurant_id,
  name: r.name,
  vegType: r.veg_type,
  jainFriendly: r.jain_friendly,
  spice: r.spice_level,
  allergens: r.allergens,
  price: r.price,
  prepMinutes: r.prep_minutes,
  rating: r.rating,
});

export class PgConfirmStore {
  constructor(db) {
    this.db = db;
  }
  async insert(r) {
    await this.db.query(
      'INSERT INTO confirmations(id,user_id,cart_hash,total,budget,over_budget,needs_reconfirm,used,superseded,order_id,challenge,challenge_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,false,false,NULL,NULL,NULL,$8)',
      [r.id, r.userId, r.cartHash, r.total, r.budget, r.overBudget, r.needsReconfirm, r.expiresAt],
    );
  }
  async get(id) {
    return confRow((await this.db.query('SELECT * FROM confirmations WHERE id=$1', [id])).rows[0]);
  }
  /** The single atomic statement that makes place_order exactly-once. */
  async markUsedIfUnused(id) {
    return (
      (
        await this.db.query('UPDATE confirmations SET used=true WHERE id=$1 AND used=false RETURNING id', [
          id,
        ])
      ).rows.length === 1
    );
  }
  async setChallenge(id, ch, at) {
    const r = await this.db.query(
      'UPDATE confirmations SET challenge=COALESCE(challenge,$2), challenge_at=COALESCE(challenge_at,$3) WHERE id=$1 RETURNING challenge',
      [id, ch, at],
    );
    return r.rows[0]?.challenge;
  }
  async attachOrder(id, orderId) {
    await this.db.query('UPDATE confirmations SET order_id=$2 WHERE id=$1', [id, orderId]);
  }
  async supersedeUnused(userId, now) {
    await this.db.query(
      'UPDATE confirmations SET superseded=true WHERE user_id=$1 AND used=false AND superseded=false',
      [userId],
    );
    await this.db.query("DELETE FROM confirmations WHERE expires_at < $1::timestamptz - interval '1 hour'", [
      now,
    ]);
  }
  async deleteForUser(userId) {
    await this.db.query('DELETE FROM confirmations WHERE user_id=$1', [userId]);
  }
}

export class PgRepo {
  constructor(db, { catalogueTtlMs = 60_000 } = {}) {
    this.db = db;
    this.confirmations = new PgConfirmStore(db);
    this.ttl = catalogueTtlMs;
    this.cat = null;
  }
  async #catalogue() {
    if (this.cat && Date.now() - this.cat.at < this.ttl) return this.cat;
    const [r, d] = await Promise.all([
      this.db.query('SELECT * FROM restaurants'),
      this.db.query('SELECT * FROM dishes ORDER BY id'),
    ]);
    const R = new Map(r.rows.map((x) => [x.id, restRow(x)])),
      D = new Map(),
      by = new Map();
    for (const row of d.rows) {
      const x = dishRow(row);
      D.set(x.id, x);
      (by.get(x.restaurantId) ?? by.set(x.restaurantId, []).get(x.restaurantId)).push(x);
    }
    return (this.cat = { at: Date.now(), R, D, by });
  }
  async listRestaurants() {
    return [...(await this.#catalogue()).R.values()];
  }
  async getRestaurant(id) {
    return (await this.#catalogue()).R.get(id);
  }
  async getDish(id) {
    return (await this.#catalogue()).D.get(id);
  }
  async dishesOf(rid) {
    return (await this.#catalogue()).by.get(rid) ?? [];
  }

  async createUser(u) {
    try {
      const r = await this.db.query(
        'INSERT INTO users(email,password_hash,token_hash,diet,allergens,city,budget,address,lat,lng) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10) RETURNING *',
        [
          u.email ?? null,
          u.passwordHash ?? null,
          u.tokenHash,
          u.diet,
          JSON.stringify(u.allergens ?? []),
          u.city,
          u.budget,
          u.address ?? null,
          u.lat ?? null,
          u.lng ?? null,
        ],
      );
      return userRow(r.rows[0]);
    } catch (e) {
      if (e.code === '23505' && /email/.test(String(e.constraint ?? e.detail ?? '')))
        throw new Error('EMAIL_TAKEN');
      throw e;
    }
  }
  async getUser(id) {
    return Number.isInteger(id) && id > 0 && id <= INT4
      ? userRow((await this.db.query('SELECT * FROM users WHERE id=$1', [id])).rows[0])
      : undefined;
  }
  async getUserByTokenHash(h) {
    return userRow((await this.db.query('SELECT * FROM users WHERE token_hash=$1', [h])).rows[0]);
  }
  async getUserByEmail(e) {
    return userRow((await this.db.query('SELECT * FROM users WHERE email=$1', [e])).rows[0]);
  }
  async setToken(userId, oldHash, newHash) {
    await this.db.query('UPDATE users SET token_hash=$3 WHERE id=$1 AND token_hash=$2', [
      userId,
      oldHash,
      newHash,
    ]);
  }
  async updateUser(id, patch) {
    const cols = {
      diet: 'diet',
      allergens: 'allergens',
      city: 'city',
      budget: 'budget',
      address: 'address',
      lat: 'lat',
      lng: 'lng',
    };
    const sets = [],
      vals = [id];
    for (const [k, c] of Object.entries(cols))
      if (k in patch) {
        vals.push(k === 'allergens' ? JSON.stringify(patch[k]) : patch[k]);
        sets.push(`${c}=$${vals.length}${k === 'allergens' ? '::jsonb' : ''}`);
      }
    if (!sets.length) return this.getUser(id);
    return userRow(
      (await this.db.query(`UPDATE users SET ${sets.join(',')} WHERE id=$1 RETURNING *`, vals)).rows[0],
    );
  }
  async countEvalUsers() {
    return (await this.db.query('SELECT count(*)::int AS n FROM users WHERE email IS NULL')).rows[0].n;
  }
  async evictOldestEvalUsers(n) {
    const ids = (
      await this.db.query('SELECT id FROM users WHERE email IS NULL ORDER BY id LIMIT $1', [n])
    ).rows.map((r) => r.id);
    if (!ids.length) return 0;
    await this.db.query("DELETE FROM sessions WHERE split_part(key, ':', 1) = ANY($1::text[])", [
      ids.map(String),
    ]);
    await this.db.query(
      "DELETE FROM user_locks WHERE key = ANY($1::text[]) OR split_part(key, ':', 2) = ANY($1::text[])",
      [ids.map(String)],
    );
    await this.db.query('DELETE FROM users WHERE id = ANY($1::int[])', [ids]); // carts, orders, confirmations cascade
    return ids.length;
  }
  async getCart(userId) {
    return (
      await this.db.query('SELECT dish_id AS "dishId", qty FROM carts WHERE user_id=$1 ORDER BY pos', [
        userId,
      ])
    ).rows;
  }
  async setCart(userId, lines) {
    await this.db.tx(async (t) => {
      await t.query('DELETE FROM carts WHERE user_id=$1', [userId]);
      if (lines.length) {
        const vals = [userId];
        const ph = lines.map((l) => {
          vals.push(l.dishId, l.qty);
          return `($1,$${vals.length - 1},$${vals.length})`;
        });
        await t.query(`INSERT INTO carts(user_id,dish_id,qty) VALUES ${ph.join(',')}`, vals);
      }
    });
  }
  async insertOrder(o, db = this.db) {
    const r = await db.query(
      'INSERT INTO orders(user_id,restaurant_id,restaurant_name,address,items,total,prep_minutes,eta_minutes,placed_at,cancelled_at) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,NULL) RETURNING *',
      [
        o.userId,
        o.restaurantId,
        o.restaurantName,
        o.address,
        JSON.stringify(o.items),
        o.total,
        o.prepMinutes,
        o.etaMinutes,
        o.placedAt,
      ],
    );
    return orderRow(r.rows[0]);
  }
  /** All-or-nothing placement in ONE transaction. A crash anywhere rolls everything back, so a retry is safe.
   *  null = the confirmation was already used (the UPDATE matched no row). */
  async commitOrder(confirmationId, o) {
    return this.db.tx(async (t) => {
      const used = await t.query(
        'UPDATE confirmations SET used=true WHERE id=$1 AND used=false RETURNING id',
        [confirmationId],
      );
      if (!used.rows.length) return null;
      const order = await this.insertOrder(o, t);
      await t.query('UPDATE confirmations SET order_id=$2 WHERE id=$1', [confirmationId, order.id]);
      await t.query('DELETE FROM carts WHERE user_id=$1', [o.userId]);
      return order;
    });
  }
  /** Always scoped by user: another user's order is indistinguishable from a missing one. */
  async getOrder(userId, id) {
    return Number.isInteger(id) && id > 0 && id <= INT4
      ? orderRow(
          (await this.db.query('SELECT * FROM orders WHERE id=$2 AND user_id=$1', [userId, id])).rows[0],
        )
      : undefined;
  }
  async listOrders(userId) {
    return (await this.db.query('SELECT * FROM orders WHERE user_id=$1 ORDER BY id', [userId])).rows.map(
      orderRow,
    );
  }
  async updateOrder(userId, id, patch) {
    if (patch.cancelledAt)
      return orderRow(
        (
          await this.db.query(
            'UPDATE orders SET cancelled_at=COALESCE(cancelled_at,$3) WHERE id=$2 AND user_id=$1 RETURNING *',
            [userId, id, patch.cancelledAt],
          )
        ).rows[0],
      );
    return this.getOrder(userId, id);
  }
  /** Lease lock over plain statements (works on stateless HTTP drivers too). Lease must outlive the critical section. */
  async withUserLock(key, fn, { leaseMs = 20_000, waitMs = 15_000 } = {}) {
    const holder = randomUUID(),
      k = String(key),
      start = Date.now();
    for (;;) {
      const r = await this.db.query(
        "INSERT INTO user_locks(key,holder,expires_at) VALUES($1,$2, now() + ($3::int * interval '1 millisecond')) ON CONFLICT (key) DO UPDATE SET holder=EXCLUDED.holder, expires_at=EXCLUDED.expires_at WHERE user_locks.expires_at < now() RETURNING holder",
        [k, holder, leaseMs],
      );
      if (r.rows.length) break;
      if (Date.now() - start > waitMs) throw new Error('LOCK_TIMEOUT');
      await sleep(20 + Math.random() * 40);
    }
    try {
      return await fn();
    } finally {
      try {
        await this.db.query('DELETE FROM user_locks WHERE key=$1 AND holder=$2', [k, holder]);
      } catch {
        /* lease expires on its own */
      }
    }
  }
}

export class PgSessionStore {
  constructor(db) {
    this.db = db;
  }
  async get(k) {
    return (await this.db.query('SELECT state FROM sessions WHERE key=$1', [k])).rows[0]?.state;
  }
  async set(k, v) {
    await this.db.query(
      'INSERT INTO sessions(key,state,updated_at) VALUES($1,$2::jsonb,now()) ON CONFLICT (key) DO UPDATE SET state=EXCLUDED.state, updated_at=now()',
      [k, JSON.stringify(v)],
    );
  }
  async delete(k) {
    await this.db.query('DELETE FROM sessions WHERE key=$1', [k]);
  }
  /** Removes rows with this key prefix that nobody has written for `olderThanMs`. */
  async prune(prefix, olderThanMs) {
    await this.db.query(
      "DELETE FROM sessions WHERE key LIKE $1 AND updated_at < now() - ($2::int * interval '1 millisecond')",
      [`${prefix}%`, olderThanMs],
    );
  }
}
/** Shared across serverless instances (the in-memory limiter is per instance and resets on every cold start). */
export class PgRateLimiter {
  constructor(db, max, windowMs) {
    Object.assign(this, { db, max, windowMs });
  }
  async hit(key) {
    const r = await this.db.query(
      `INSERT INTO rate_limits(key,window_start,n) VALUES($1,now(),1) ON CONFLICT (key) DO UPDATE SET
      n = CASE WHEN rate_limits.window_start <= now() - ($2::int * interval '1 millisecond') THEN 1 ELSE rate_limits.n + 1 END,
      window_start = CASE WHEN rate_limits.window_start <= now() - ($2::int * interval '1 millisecond') THEN now() ELSE rate_limits.window_start END RETURNING n`,
      [key, this.windowMs],
    );
    return r.rows[0].n <= this.max;
  }
}
/** Idempotent catalogue load. Keeps the original R###/D#### ids. */
export async function seedDb(db, { restaurants, dishes }) {
  const chunk = async (rows, cols, sql, conflict) => {
    for (let i = 0; i < rows.length; i += 400) {
      const part = rows.slice(i, i + 400),
        vals = [];
      const ph = part.map(
        (r) =>
          `(${cols
            .map((c) => {
              vals.push(r[c]);
              return `$${vals.length}`;
            })
            .join(',')})`,
      );
      await db.query(`${sql} VALUES ${ph.join(',')} ${conflict}`, vals);
    }
  };
  await chunk(
    restaurants,
    [
      'id',
      'name',
      'city',
      'cuisine',
      'description',
      'lat',
      'lng',
      'rating',
      'openHours',
      'isOpen',
      'priceBand',
    ],
    'INSERT INTO restaurants(id,name,city,cuisine,description,lat,lng,rating,open_hours,is_open,price_band)',
    'ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, city=EXCLUDED.city, cuisine=EXCLUDED.cuisine, description=EXCLUDED.description, lat=EXCLUDED.lat, lng=EXCLUDED.lng, rating=EXCLUDED.rating, open_hours=EXCLUDED.open_hours, is_open=EXCLUDED.is_open, price_band=EXCLUDED.price_band',
  );
  const dr = dishes.map((d) => ({ ...d, allergens: JSON.stringify(d.allergens) }));
  await chunk(
    dr,
    [
      'id',
      'restaurantId',
      'name',
      'vegType',
      'jainFriendly',
      'spice',
      'allergens',
      'price',
      'prepMinutes',
      'rating',
    ],
    'INSERT INTO dishes(id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating)',
    'ON CONFLICT (id) DO UPDATE SET restaurant_id=EXCLUDED.restaurant_id, name=EXCLUDED.name, veg_type=EXCLUDED.veg_type, jain_friendly=EXCLUDED.jain_friendly, spice_level=EXCLUDED.spice_level, allergens=EXCLUDED.allergens, price=EXCLUDED.price, prep_minutes=EXCLUDED.prep_minutes, rating=EXCLUDED.rating',
  );
}
