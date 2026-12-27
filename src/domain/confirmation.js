import { createHash, randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { assessTotal, profileFingerprint, MIN_ACK_GAP_MS } from './guards.js';
export const CONFIRMATION_TTL_MS = 10 * 60 * 1000;

export function cartHash(items, address, user) {
  const lines = items
    .map((c) => [c.dish.id, c.qty, c.dish.price])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash('sha256')
    .update(JSON.stringify([lines, address ?? '', profileFingerprint(user)]))
    .digest('hex')
    .slice(0, 32);
}
export class MemoryConfirmStore {
  constructor() {
    this.rows = new Map();
  }
  insert(row) {
    this.rows.set(row.id, {
      used: false,
      superseded: false,
      orderId: null,
      challenge: null,
      challengeAt: null,
      ...row,
    });
  }
  get(id) {
    return this.rows.get(id);
  }
  /** SQL: UPDATE ... SET used=true WHERE id=$1 AND used=false RETURNING id */
  markUsedIfUnused(id) {
    const r = this.rows.get(id);
    if (!r || r.used) return false;
    r.used = true;
    return true;
  }
  setChallenge(id, challenge, at) {
    const r = this.rows.get(id);
    r.challenge ??= challenge;
    r.challengeAt ??= at;
    return r.challenge;
  }
  attachOrder(id, orderId) {
    this.rows.get(id).orderId = orderId;
  }
  supersedeUnused(userId, now) {
    for (const [k, r] of this.rows) {
      if (r.userId === userId && !r.used) r.superseded = true;
      if (now - r.expiresAt > 3600_000) this.rows.delete(k);
    }
  }
  deleteForUser(userId) {
    for (const [k, r] of this.rows) if (r.userId === userId) this.rows.delete(k);
  }
}
export async function issueConfirmation(
  store,
  { user, userId, items, address, budgetLimit, now = new Date() },
) {
  const a = assessTotal(
    user,
    items.reduce((s, c) => s + c.dish.price * c.qty, 0),
    budgetLimit,
  );
  await store.supersedeUnused(userId, now);
  const row = {
    id: 'cf_' + randomUUID().replace(/-/g, '').slice(0, 24),
    userId,
    cartHash: cartHash(items, address, user),
    total: a.total,
    budget: a.budget,
    overBudget: a.overBudget,
    needsReconfirm: a.needsReconfirm,
    used: false,
    orderId: null,
    challenge: null,
    challengeAt: null,
    expiresAt: new Date(now.getTime() + CONFIRMATION_TTL_MS),
  };
  await store.insert(row);
  return row;
}
const eq = (a, b) => {
  const x = Buffer.from(String(a)),
    y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Every check except using it up. Boolean flags in tool args are deliberately ignored; only a server challenge
 *  echo or a trusted UI click approves. The caller uses the row up inside the order transaction (repo.commitOrder). */
export async function checkConfirmation(
  store,
  { id, userId, user, items, address, ack = {}, trustedUi = false, now = new Date() },
) {
  const row = typeof id === 'string' ? await store.get(id) : undefined;
  if (!row || row.userId !== userId)
    return { ok: false, code: 'CONFIRMATION_INVALID', hint: 'Call preview_order first.' };
  if (row.used) return { ok: false, code: 'CONFIRMATION_USED', hint: 'Already used. Preview again.' };
  if (row.superseded)
    return {
      ok: false,
      code: 'CONFIRMATION_SUPERSEDED',
      hint: 'A newer preview exists. Use the latest confirmation_id.',
    };
  if (now > row.expiresAt)
    return { ok: false, code: 'CONFIRMATION_EXPIRED', hint: 'Expired. Preview again.' };
  if (row.cartHash !== cartHash(items, address, user))
    return {
      ok: false,
      code: 'CART_CHANGED',
      hint: 'Cart, address or profile changed after preview. Preview again.',
    };
  const reasons = [
    row.overBudget && `total ₹${row.total} exceeds the budget ₹${row.budget}`,
    row.needsReconfirm && 'order above ₹2000',
  ].filter(Boolean);
  if (reasons.length && !trustedUi) {
    if (!row.challenge) {
      const ch = await store.setChallenge(id, 'ch_' + randomBytes(9).toString('base64url'), now);
      return {
        ok: false,
        code: 'NEEDS_USER_APPROVAL',
        challenge: ch,
        reasons,
        hint: `Ask the user to explicitly approve (${reasons.join('; ')}). Then call place_order again with approval_challenge.`,
      };
    }
    if (!ack.challenge || !eq(ack.challenge, row.challenge))
      return {
        ok: false,
        code: 'NEEDS_USER_APPROVAL',
        challenge: row.challenge,
        reasons,
        hint: 'Missing or wrong challenge. Ask the user, then echo the challenge.',
      };
    if (now - row.challengeAt < MIN_ACK_GAP_MS)
      return { ok: false, code: 'ACK_TOO_FAST', hint: 'Wait for the user to actually approve.' };
  }
  return { ok: true, total: row.total };
}
/** Check and use up in one go, for callers that write nothing else. */
export async function consumeConfirmation(store, input) {
  const c = await checkConfirmation(store, input);
  if (c.ok && !(await store.markUsedIfUnused(input.id)))
    return { ok: false, code: 'CONFIRMATION_USED', hint: 'Already used.' };
  return c;
}
