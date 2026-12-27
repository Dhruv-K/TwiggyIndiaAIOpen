import { parseSSE } from './sse.js';
import { canListen, listen, speak } from './voice.js';
// Every piece of dynamic text goes through textContent, so model, restaurant and dish text can never become HTML.
const $ = (id) => document.getElementById(id);
const el = (tag, text, cls) => {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = String(text);
  if (cls) n.className = cls;
  return n;
};
const button = (label, onClick, cls) => {
  const b = el('button', label, cls);
  b.type = 'button';
  b.onclick = onClick;
  return b;
};
const newId = () => crypto.randomUUID?.() ?? `s${Date.now()}${Math.random().toString(36).slice(2)}`;

let token = sessionStorage.getItem('token') ?? '';
let sid = sessionStorage.getItem('sid') ?? newId();
sessionStorage.setItem('sid', sid);
let busy = false;
let mode = 'demo';
let tracking; // AbortController of the open order stream
let stopListening = null;
let spokenTurn = false; // the user spoke, so the reply is read out

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// ---------- chat log ----------
const scroll = () => ($('log').scrollTop = $('log').scrollHeight);
function add(node) {
  $('log').appendChild(node);
  scroll();
  return node;
}
const addMsg = (role, text) => add(el('div', text, `msg ${role}`));

let live = null; // the reply being streamed
let pendingCard = null; // shown under the reply, once the reply is complete
let steps = null; // tool calls of the current turn
let openStep = null;

function toolCall(d) {
  steps ??= add(el('div', undefined, 'steps'));
  openStep = el('details');
  openStep.append(el('summary', `${d.name} …`), el('pre', JSON.stringify(d.args, null, 2)));
  steps.appendChild(openStep);
  scroll();
}
function toolResult(d) {
  if (!openStep) return;
  openStep.className = d.ok ? 'ok' : 'bad';
  openStep.firstChild.textContent = d.ok ? `${d.name} ✓` : `${d.name}: ${d.code}`;
  if (d.data) openStep.appendChild(el('pre', JSON.stringify(d.data, null, 2).slice(0, 4000)));
  openStep = null;
}

// ---------- cart ----------
function renderCart(c) {
  const box = $('cart');
  box.replaceChildren(el('h3', 'Your cart'));
  if (!c || c.empty) {
    box.appendChild(el('p', 'Nothing here yet. Ask for a dish to start.', 'muted'));
    return;
  }
  box.appendChild(el('p', c.restaurant?.name ?? '', 'muted'));
  for (const i of c.items) {
    const row = el('div', undefined, 'line');
    const qty = el('div', undefined, 'qty');
    qty.append(
      button('−', () => setQty(i.dish_id, i.qty - 1), 'quiet'),
      el('span', i.qty),
      button('+', () => setQty(i.dish_id, i.qty + 1), 'quiet'),
    );
    row.append(el('span', i.name), el('span', `₹${i.line_total}`), qty);
    box.appendChild(row);
  }
  const total = el('div', undefined, 'total');
  total.append(el('span', 'Total'), el('span', `₹${c.total}`));
  box.append(total, el('p', `About ${c.eta_minutes} min to ${c.delivery_address}`, 'muted'));
  if (c.needs_user_approval) box.appendChild(el('p', `Above your ₹${c.budget} budget or ₹2,000`, 'warn'));
}
async function setQty(dishId, quantity) {
  const r = await api('PATCH', `/api/cart/items/${encodeURIComponent(dishId)}`, { quantity });
  if (!r.ok) return addMsg('assistant', r.data.message ?? 'Could not change the cart.');
  renderCart(r.data);
  if (closeApproval()) addMsg('assistant', 'Cart changed. Say "review my order" when you are ready.');
}

// ---------- approval ----------
let approval = null;
/** An old card must never stay clickable. Returns true if one was open. */
function closeApproval() {
  const had = Boolean(approval);
  approval?.remove();
  approval = null;
  return had;
}
function approvalCard(p) {
  closeApproval();
  if (!p) return;
  approval = el('div', undefined, 'approve');
  approval.appendChild(el('h3', 'Place this order?'));
  for (const i of p.items) approval.appendChild(el('div', `${i.qty} × ${i.name}: ₹${i.line_total}`));
  approval.append(
    el('strong', `Total ₹${p.total}`),
    el('span', `About ${p.eta_minutes} min to ${p.delivery_address}`, 'muted'),
  );
  if (p.needs_user_approval)
    approval.appendChild(el('span', `This is above your ₹${p.budget} budget or ₹2,000.`, 'warn'));
  const actions = el('div', undefined, 'actions');
  actions.append(
    button(p.needs_user_approval ? `Approve ₹${p.total}` : 'Place order', () => approve(p, actions)),
    button('Not now', () => decline(actions), 'quiet'),
  );
  approval.appendChild(actions);
  add(approval);
}
const lock = (actions) => actions.querySelectorAll('button').forEach((b) => (b.disabled = true));
async function approve(p, actions) {
  lock(actions);
  const r = await api('POST', '/api/chat/approve', {
    session_id: sid,
    confirmation_id: p.confirmation_id,
    acknowledged_total: p.total,
  });
  closeApproval();
  for (const e of r.data.events ?? []) if (e.type !== 'error') handle(e.type, e);
  if (!r.ok) addMsg('assistant', `Not placed: ${r.data.hint ?? 'please review the order again.'}`);
}
async function decline(actions) {
  lock(actions);
  await api('POST', '/api/chat/decline', { session_id: sid });
  closeApproval();
  addMsg('assistant', 'Okay, not placed. Your cart is still here.');
}

// ---------- order tracking ----------
const STAGES = [
  ['PLACED', 'Placed'],
  ['ACCEPTED', 'Accepted'],
  ['PREPARING', 'Preparing'],
  ['OUT_FOR_DELIVERY', 'Out for delivery'],
  ['DELIVERED', 'Delivered'],
];
const CANCELLABLE = ['PLACED', 'ACCEPTED'];
function renderOrder(o) {
  const box = $('order');
  box.hidden = false;
  box.replaceChildren(el('h3', `Order #${o.order_id}`), el('p', `${o.restaurant} · ₹${o.total}`, 'muted'));
  if (o.status === 'CANCELLED') {
    box.appendChild(el('p', 'Cancelled', 'warn'));
    return;
  }
  const at = STAGES.findIndex(([s]) => s === o.status);
  const list = el('ol', undefined, 'track');
  STAGES.forEach(([, label], i) => list.appendChild(el('li', label, i <= at ? 'done' : '')));
  box.appendChild(list);
  if (CANCELLABLE.includes(o.status))
    box.appendChild(
      button(
        'Cancel order',
        async () => {
          const r = await api('POST', `/api/orders/${o.order_id}/cancel`, {});
          if (r.ok) renderOrder(r.data);
          else addMsg('assistant', r.data.message ?? 'This order can no longer be cancelled.');
        },
        'quiet',
      ),
    );
}
/** Reads a Server-Sent Events response, whatever the request method. */
async function readEvents(res, onEvent) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const parsed = parseSSE(buf + decoder.decode(value, { stream: true }));
    buf = parsed.rest;
    for (const e of parsed.events) onEvent(e.type, e.data);
  }
}
/** The server pushes each status change. No model call is involved. Changes are also announced in the chat. */
async function track(orderId) {
  tracking?.abort();
  const mine = (tracking = new AbortController());
  let last;
  while (!mine.signal.aborted && !['DELIVERED', 'CANCELLED'].includes(last)) {
    let pause = 5000;
    try {
      const res = await fetch(`/api/orders/${orderId}/stream`, {
        headers: { authorization: `Bearer ${token}` },
        signal: mine.signal,
      });
      if (res.status === 401 || res.status === 404) return;
      if (res.ok)
        await readEvents(res, (type, d) => {
          if (type === 'reconnect') pause = 0;
          if (type !== 'status' || mine.signal.aborted) return;
          renderOrder(d);
          const label = STAGES.find(([s]) => s === d.status)?.[1];
          if (last && label) addMsg('assistant', `Order #${d.order_id}: ${label.toLowerCase()}.`);
          last = d.status;
        });
    } catch {
      /* offline or aborted: the loop decides */
    }
    if (!mine.signal.aborted && pause) await new Promise((r) => setTimeout(r, pause));
  }
}
/** One card per dish: what suits the hour, and dishes well below their usual price in this city. */
async function renderIdeas() {
  const r = await api('GET', '/api/suggestions');
  const box = $('ideas');
  const { meal, for_now = [], deals = [] } = r.data;
  box.hidden = !for_now.length && !deals.length;
  const list = (title, dishes, note) => {
    if (!dishes.length) return;
    box.appendChild(el('h3', title));
    for (const d of dishes) {
      const row = el('div', undefined, 'line');
      row.append(
        el('span', d.name),
        el('span', `₹${d.price}`),
        el('span', note(d), 'muted'),
        button('Add', () => addDish(d), 'quiet'),
      );
      box.appendChild(row);
    }
  };
  box.replaceChildren();
  list(`Good for ${meal}`, for_now, (d) => `${d.restaurant_name} · ★ ${d.rating} · ${d.eta_minutes} min`);
  list(
    'Deals today',
    deals,
    (d) => `${d.restaurant_name} · ${d.saving_percent}% below the usual ₹${d.usual_price}`,
  );
}
async function addDish(d) {
  const r = await api('POST', '/api/cart/items', { dish_id: d.id, quantity: 1 });
  if (!r.ok) return addMsg('assistant', r.data.message ?? 'Could not add this dish.');
  renderCart(r.data);
  closeApproval();
  addMsg('assistant', `Added ${d.name}. Say "review my order" when you are ready.`);
}
async function renderPast() {
  const r = await api('GET', '/api/orders');
  const orders = r.data.orders ?? [];
  const box = $('past');
  box.hidden = !orders.length;
  box.replaceChildren(el('h3', 'Past orders'));
  for (const o of orders.slice(0, 5)) {
    const row = el('div', undefined, 'line');
    row.append(
      el('span', `#${o.order_id} · ${o.restaurant}`),
      el('span', `₹${o.total}`),
      el('span', o.items.map((i) => `${i.qty} × ${i.name}`).join(', '), 'muted'),
      button('Again', () => send(`Order #${o.order_id} again`), 'quiet'),
    );
    box.appendChild(row);
  }
  return orders;
}

// ---------- events from the server ----------
function handle(type, d) {
  if (type === 'tool_call') toolCall(d);
  else if (type === 'tool_result') {
    toolResult(d);
    if (d.ok && d.name === 'cancel_order') track(d.data.order_id);
  } else if (type === 'cart') renderCart(d.data);
  else if (type === 'delta') {
    live ??= addMsg('assistant', '');
    live.textContent += d.text;
    scroll();
  } else if (type === 'text') {
    live ??= addMsg('assistant', '');
    live.textContent = d.text;
    live = null;
    if (spokenTurn) speak(d.text);
  } else if (type === 'preview_card') pendingCard = d.data;
  else if (type === 'order_card') {
    closeApproval();
    // In a chat turn the reply says so. After the Approve button there is no reply.
    if (!busy)
      addMsg(
        'assistant',
        `Order #${d.data.order_id} placed. ₹${d.data.total}, about ${d.data.eta_minutes} min.`,
      );
    track(d.data.order_id);
    renderPast();
  } else if (type === 'profile_changed') {
    loadProfile();
    renderIdeas();
  } else if (type === 'error') addMsg('assistant', d.hint ?? 'Something went wrong. Please try again.');
}

async function send(text, bySpeech = false) {
  if (busy || !text.trim()) return;
  busy = true;
  spokenTurn = bySpeech;
  $('send').disabled = true;
  $('chips').hidden = true;
  live = steps = openStep = null;
  addMsg('user', text);
  const waiting = addMsg('assistant', 'Thinking…');
  // The server answers within 40 s. If even that fails, stop waiting at 45 s.
  const slow = setTimeout(() => (waiting.textContent = 'Still working…'), 8_000);
  const giveUp = AbortSignal.timeout(45_000);
  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ session_id: sid, message: text }),
      signal: giveUp,
    });
    if (!res.ok) {
      addMsg(
        'assistant',
        res.status === 429
          ? 'Too many messages. Wait a minute and try again.'
          : 'That did not go through. Please try again.',
      );
      return;
    }
    await readEvents(res, (type, d) => {
      waiting.remove();
      handle(type, d);
    });
  } catch {
    addMsg(
      'assistant',
      giveUp.aborted
        ? 'This took too long, so I stopped waiting. Check your past orders before you try again.'
        : 'Connection problem. Please try again.',
    );
    renderPast();
  } finally {
    clearTimeout(slow);
    waiting.remove();
    if (pendingCard) approvalCard(pendingCard);
    pendingCard = null;
    busy = false;
    $('send').disabled = false;
    $('input').focus();
  }
}

// ---------- voice ----------
function toggleMic() {
  if (stopListening) return stopListening();
  if (busy) return;
  $('mic').setAttribute('aria-pressed', 'true');
  $('mic').textContent = 'Listening';
  stopListening = listen({
    lang: $('lang').value,
    onText: (text) => send(text, true),
    onEnd: (problem) => {
      stopListening = null;
      $('mic').setAttribute('aria-pressed', 'false');
      $('mic').textContent = 'Speak';
      if (problem) addMsg('assistant', problem);
    },
  });
}

// ---------- profile ----------
let profile = {};
const splitList = (text) =>
  text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
async function loadProfile() {
  const r = await api('GET', '/api/profile');
  if (!r.ok) return r;
  profile = r.data;
  $('who').textContent =
    `${profile.diet} · ${profile.city} · allergies: ${profile.allergens.join(', ') || 'none'} · budget ₹${profile.budget}`;
  return r;
}
/** Reuses the sign-up fields, so both forms offer the same choices. */
function showProfile() {
  const panel = $('profilePanel');
  panel.hidden = !panel.hidden;
  if (panel.hidden) return;
  const form = el('form');
  const inputs = {};
  for (const [id, label] of [
    ['diet', 'Diet'],
    ['city', 'City'],
    ['allergens', 'Allergies, separated by commas'],
    ['budget', 'Budget per order (₹)'],
    ['address', 'Delivery address'],
  ]) {
    const input = $(id).cloneNode(true);
    input.removeAttribute('id');
    input.value = Array.isArray(profile[id]) ? profile[id].join(', ') : (profile[id] ?? '');
    inputs[id] = input;
    const row = el('label', label);
    row.appendChild(input);
    form.appendChild(row);
  }
  const problem = el('p', '', 'warn');
  const save = el('button', 'Save');
  form.append(save, problem);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const moved = inputs.city.value !== profile.city;
    const sameAddress = inputs.address.value === profile.address;
    const r = await api('PATCH', '/api/profile', {
      diet: inputs.diet.value,
      city: inputs.city.value,
      allergens: splitList(inputs.allergens.value),
      budget: Number(inputs.budget.value) || undefined,
      ...(moved && sameAddress ? {} : { address: inputs.address.value }), // an old address must not follow a new city
    });
    if (!r.ok) return void (problem.textContent = r.data.details?.join('. ') ?? 'Could not save.');
    panel.hidden = true;
    await loadProfile();
    renderIdeas(); // the diet, allergies, city or budget may have changed
    if (closeApproval()) addMsg('assistant', 'Profile saved. Say "review my order" to check the cart again.');
    else addMsg('assistant', 'Profile saved.');
  };
  panel.replaceChildren(el('h3', 'Your profile'), form);
  panel.scrollIntoView({ block: 'nearest' });
}

// ---------- start, sign up, log in ----------
function setMode(next) {
  mode = next;
  for (const b of document.querySelectorAll('[data-mode]'))
    b.setAttribute('aria-pressed', b.dataset.mode === mode);
  for (const n of document.querySelectorAll('.account')) n.hidden = mode === 'demo';
  for (const n of document.querySelectorAll('.profile')) n.hidden = mode === 'login';
  $('authSubmit').textContent = { demo: 'Start ordering', signup: 'Create account', login: 'Log in' }[mode];
  $('authError').hidden = true;
}
async function submitAuth() {
  const details = {
    diet: $('diet').value,
    city: $('city').value,
    budget: Number($('budget').value) || undefined,
    allergens: splitList($('allergens').value),
    ...($('address').value.trim() ? { address: $('address').value.trim() } : {}),
  };
  const account = { email: $('email').value, password: $('password').value };
  const [path, body] = {
    demo: ['/api/eval/token', details],
    signup: ['/api/auth/signup', { ...account, ...details }],
    login: ['/api/auth/login', account],
  }[mode];
  const r = await api('POST', path, body);
  if (!r.data.token) {
    $('authError').hidden = false;
    $('authError').textContent = r.data.details?.join('. ') ?? 'Could not start. Please try again.';
    return;
  }
  token = r.data.token;
  sid = newId();
  sessionStorage.setItem('token', token);
  sessionStorage.setItem('sid', sid);
  await start();
  for (const w of r.data.warnings ?? []) addMsg('assistant', w);
}
function showConnect() {
  const panel = $('connectPanel');
  panel.hidden = !panel.hidden;
  panel.replaceChildren(
    el('h3', 'Use Twiggy in another assistant'),
    el('p', 'Add a remote MCP server (Streamable HTTP) with these values.', 'muted'),
    el('span', 'URL', 'muted'),
    el('code', `${location.origin}/mcp`, 'block'),
    el('span', 'Header. Keep it private: it can place orders for you.', 'muted'),
    el('code', `Authorization: Bearer ${token}`, 'block'),
    button('Copy header', () => navigator.clipboard?.writeText(`Authorization: Bearer ${token}`), 'quiet'),
  );
  panel.scrollIntoView({ block: 'nearest' });
}
/** Ideas for the hour in India, where every restaurant is. */
function ideas(pastOrders) {
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(),
  );
  const forNow =
    hour >= 5 && hour < 11
      ? ['Good morning', 'Idli or dosa for breakfast']
      : hour >= 11 && hour < 16
        ? ['Good afternoon', 'A light lunch under ₹250']
        : hour >= 16 && hour < 19
          ? ['Good evening', 'Evening snack: street food under ₹150']
          : hour >= 19 && hour < 23
            ? ['Good evening', 'Biryani for dinner']
            : ['Late night hunger?', 'A quick dessert under ₹150'];
  return {
    greeting: `${forNow[0]}! I am Genie. What do you feel like eating?`,
    chips: [
      ...(pastOrders ? ['My usual, please'] : []),
      forNow[1],
      'Something spicy under ₹300 in 30 minutes',
      'Kuch teekha khilao, ₹250 ke andar',
    ],
  };
}
async function start() {
  const [me, state, orders] = await Promise.all([
    loadProfile(),
    api('GET', `/api/chat/state?session_id=${encodeURIComponent(sid)}`),
    renderPast(),
  ]);
  if (me.status === 401) return logout();
  renderIdeas();
  $('login').hidden = true;
  $('app').hidden = $('logout').hidden = $('connect').hidden = $('edit').hidden = false;
  $('mic').hidden = $('lang').hidden = !canListen;
  $('log').replaceChildren();
  for (const m of state.data.history ?? []) addMsg(m.role, m.text);
  renderCart(state.data.cart);
  approvalCard(state.data.pending);
  if (orders.length) track(orders[0].order_id);
  const fresh = !state.data.history?.length;
  $('chips').hidden = !fresh;
  if (fresh) {
    const { greeting, chips } = ideas(orders.length > 0);
    addMsg('assistant', greeting);
    $('chips').replaceChildren(...chips.map((c) => button(c, () => send(c), 'quiet')));
  }
}
function logout() {
  tracking?.abort();
  sessionStorage.clear();
  location.reload();
}

for (const b of document.querySelectorAll('[data-mode]')) b.onclick = () => setMode(b.dataset.mode);
$('authForm').onsubmit = (e) => {
  e.preventDefault();
  submitAuth();
};
$('form').onsubmit = (e) => {
  e.preventDefault();
  if (busy) return;
  const text = $('input').value;
  $('input').value = '';
  send(text);
};
$('connect').onclick = showConnect;
$('edit').onclick = showProfile;
$('mic').onclick = toggleMic;
$('logout').onclick = logout;
if (token) start();
