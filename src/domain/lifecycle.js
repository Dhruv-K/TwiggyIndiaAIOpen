export const STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const accept = 1,
  startPrep = 2;
export function statusAt(order, now = new Date(), speed = 1) {
  if (order.cancelledAt) return 'CANCELLED';
  const ok =
    order.placedAt instanceof Date &&
    Number.isFinite(order.placedAt.getTime()) &&
    Number.isFinite(order.prepMinutes) &&
    Number.isFinite(order.etaMinutes) &&
    Number.isFinite(now.getTime());
  if (!ok) throw new Error('INVALID_ORDER_TIMES');
  const t = ((now - order.placedAt) / 60000) * speed;
  const outAt = startPrep + order.prepMinutes;
  const doneAt = Math.max(order.etaMinutes, outAt + 1);
  if (t < accept) return 'PLACED';
  if (t < startPrep) return 'ACCEPTED';
  if (t < outAt) return 'PREPARING';
  if (t < doneAt) return 'OUT_FOR_DELIVERY';
  return 'DELIVERED';
}
export function canCancel(order, now = new Date(), speed = 1) {
  const s = statusAt(order, now, speed);
  return s === 'PLACED' || s === 'ACCEPTED';
}
