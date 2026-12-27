import { MemoryConfirmStore } from './confirmation.js';
/** Reference repository. Postgres version: withUserLock = BEGIN; SELECT .. FROM users WHERE id=$1 FOR UPDATE; ... COMMIT. */
export class MemoryRepo {
  constructor({ restaurants, dishes }) {
    this.R = new Map(restaurants.map((r) => [r.id, r]));
    this.D = new Map(dishes.map((d) => [d.id, d]));
    this.byRest = new Map();
    for (const d of dishes)
      (this.byRest.get(d.restaurantId) ?? this.byRest.set(d.restaurantId, []).get(d.restaurantId)).push(d);
    this.users = new Map();
    this.tokenIdx = new Map();
    this.emailIdx = new Map();
    this.carts = new Map();
    this.orders = new Map();
    this.confirmations = new MemoryConfirmStore();
    this.locks = new Map();
    this.seq = { user: 0, order: 0 };
  }
  async listRestaurants() {
    return [...this.R.values()];
  }
  async getRestaurant(id) {
    return this.R.get(id);
  }
  async getDish(id) {
    return this.D.get(id);
  }
  async dishesOf(rid) {
    return this.byRest.get(rid) ?? [];
  }
  async createUser(u) {
    if (u.email && this.emailIdx.has(u.email)) throw new Error('EMAIL_TAKEN');
    const user = { ...u, id: ++this.seq.user, createdAt: new Date() };
    this.users.set(user.id, user);
    this.tokenIdx.set(user.tokenHash, user.id);
    if (user.email) this.emailIdx.set(user.email, user.id);
    return user;
  }
  async getUser(id) {
    return this.users.get(id);
  }
  async getUserByTokenHash(h) {
    return this.users.get(this.tokenIdx.get(h));
  }
  async getUserByEmail(e) {
    return this.users.get(this.emailIdx.get(e));
  }
  async setToken(userId, oldHash, newHash) {
    this.tokenIdx.delete(oldHash);
    this.tokenIdx.set(newHash, userId);
    this.users.get(userId).tokenHash = newHash;
  }
  async updateUser(id, patch) {
    Object.assign(this.users.get(id), patch);
    return this.users.get(id);
  }
  async countEvalUsers() {
    return [...this.users.values()].filter((u) => !u.email).length;
  }
  async evictOldestEvalUsers(n) {
    const old = [...this.users.values()]
      .filter((u) => !u.email)
      .sort((a, b) => a.id - b.id)
      .slice(0, n);
    for (const u of old) {
      this.users.delete(u.id);
      this.tokenIdx.delete(u.tokenHash);
      this.carts.delete(u.id);
      for (const [k, o] of this.orders) if (o.userId === u.id) this.orders.delete(k);
      this.confirmations.deleteForUser(u.id);
    }
    return old.length;
  }
  async getCart(userId) {
    return (this.carts.get(userId) ?? []).map((l) => ({ ...l }));
  }
  async setCart(userId, lines) {
    this.carts.set(
      userId,
      lines.map((l) => ({ ...l })),
    );
  }
  async insertOrder(o) {
    const order = { ...o, id: ++this.seq.order };
    this.orders.set(order.id, order);
    return order;
  }
  /** All-or-nothing placement. Synchronous here, so nothing can interleave. null = confirmation already used. */
  async commitOrder(confirmationId, o) {
    if (!this.confirmations.markUsedIfUnused(confirmationId)) return null;
    const order = { ...o, id: ++this.seq.order };
    this.orders.set(order.id, order);
    this.confirmations.attachOrder(confirmationId, order.id);
    this.carts.set(o.userId, []);
    return order;
  }
  async getOrder(userId, id) {
    const o = this.orders.get(id);
    return o && o.userId === userId ? o : undefined;
  }
  async listOrders(userId) {
    return [...this.orders.values()].filter((o) => o.userId === userId);
  }
  async updateOrder(userId, id, patch) {
    const o = await this.getOrder(userId, id);
    if (o) {
      const { cancelledAt, ...rest } = patch;
      Object.assign(o, rest);
      if (cancelledAt && !o.cancelledAt) o.cancelledAt = cancelledAt;
    }
    return o;
  }
  async init() {}
  async withUserLock(userId, fn, _opts) {
    const prev = this.locks.get(userId) ?? Promise.resolve();
    let release;
    const next = new Promise((r) => (release = r));
    this.locks.set(
      userId,
      prev.then(() => next),
    );
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
