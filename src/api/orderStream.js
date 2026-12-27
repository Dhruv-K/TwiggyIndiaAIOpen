/** Live order tracking over Server-Sent Events: one `status` event now and one per change.
 *  The stream ends before Vercel's 120 s function limit with `reconnect`, and the browser opens a new one. */
const FINAL = ['DELIVERED', 'CANCELLED'];
const enc = new TextEncoder();
const sse = (type, data) => enc.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);

export async function streamOrder(shop, userId, orderId, { everyMs = 5000, maxMs = 100_000 } = {}) {
  const first = await shop.trackOrder(userId, orderId);
  if (!first.ok)
    return new Response(JSON.stringify({ error: first.code, message: first.hint }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  let timer;
  let open = true;
  const body = new ReadableStream({
    start(controller) {
      const endsAt = Date.now() + maxMs;
      let last;
      const push = ({ ok, ...order }) => {
        if (!open) return;
        if (order.status !== last) controller.enqueue(sse('status', order));
        last = order.status;
        if (FINAL.includes(last)) return controller.close();
        if (Date.now() < endsAt) return void (timer = setTimeout(tick, everyMs));
        controller.enqueue(sse('reconnect', {}));
        controller.close();
      };
      const tick = async () => {
        try {
          push(await shop.trackOrder(userId, orderId));
        } catch (e) {
          console.error('order stream stopped:', e?.message);
          controller.error(e);
        }
      };
      push(first);
    },
    cancel() {
      open = false; // the browser left
      clearTimeout(timer);
    },
  });
  return new Response(body, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    },
  });
}
