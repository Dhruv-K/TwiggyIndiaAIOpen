# Architecture

**One rule shapes everything: the model proposes, the code decides.**

```
 Claude / Cursor / Inspector ─────────────┐
                                          ▼
 Genie web page ─► /api/chat ─► Agent ─► /mcp ─► Commerce ─► PostgreSQL
        │                        │ ▲               ▲  ▲
        │                        ▼ │               │  │
        │                      model API           │  │
        ├─ Approve button ─► /api/chat/approve ────┘  │
        └─ cart, live tracking ─► /api/* (REST, SSE) ─┘
```

Every arrow into `Commerce` passes the same checks. There is no second way to place an order.

## Files

| Path | Job |
| --- | --- |
| `api/index.js`, `scripts/server.js` | Entry points: Vercel, or a plain Node server |
| `src/http.js`, `src/app.js` | Router; builds everything and is the only file that reads the environment |
| `src/api/rest.js`, `orderStream.js` | Commerce API; live order status over Server-Sent Events |
| `src/mcp/` | JSON-RPC handler, tool list, argument validation |
| `src/domain/services.js` | `Commerce`: search, cart, preview, placement, tracking |
| `src/domain/guards.js` | Diet, allergen, city, quantity and budget rules; text cleaning |
| `src/domain/confirmation.js` | Confirmation ids |
| `src/domain/lifecycle.js`, `eta.js` | Order status from timestamps; delivery estimate from distance |
| `src/domain/pg.js`, `repo.js` | Storage on PostgreSQL, and in memory for tests |
| `src/domain/ideas.js` | Suggestions for the hour, and deals |
| `src/agent/router.js` | Requests with one correct action, handled without the model |
| `src/agent/agent.js` | The model loop |
| `src/agent/gate.js` | Decides whether a risky tool call may go through |
| `src/agent/clarify.js` | The fixed first question, in English, Hinglish or Hindi |
| `src/agent/session.js`, `chat.js` | Saved chat state, facts about the user, the Approve path, streaming |
| `public/` | The page: `genie.js`, `voice.js` (browser speech), `sse.js` (event parser) |

## How an order is placed

1. `preview_order` stores a confirmation: user, hash of cart, address and profile, total, expiry (10 minutes).
2. The cart card is shown. It is built from server data, not from model text.
3. The user clicks Approve, or types a pure "yes". "Yes but make it two" and "is it ok?" are not.
4. In chat, `gate.js` lets `place_order` through only if that cart was shown and that "yes" came after it. If Genie searched again in between, the cart must be shown again, because the "yes" may answer something else.
5. `placeOrder` checks every rule again and compares the hash. Any change to the cart, address, diet or price stops it.
6. `commitOrder` uses up the confirmation, writes the order and empties the cart in **one transaction**. A crash leaves all of it or none of it.
7. Repeating the request returns the same order.

**Why the id lives in the database and not in the prompt:** a prompt can be argued with. A row that says `used = false`, and a single `UPDATE ... WHERE used = false`, cannot.

## Asking or acting

- A first message with nothing to search for ("something nice", "make it two" with an empty cart) gets one fixed question, with no model call.
- Five kinds of message have exactly one correct action, so `router.js` handles them in code: "yes" or "no" to the cart shown in the turn just before, the second approval, "my usual" or "order #3 again", and "cancel all" (which lists the orders and waits for a "yes"). It uses the same tools and the same gate as the model.
- Every other message goes to the model, because a short reply only makes sense with the conversation. A "yes" that comes later, after other talk, also goes to the model, and the gate still decides.
- The restaurant being discussed is remembered, so "show chicken" searches inside it.
- If a search finds nothing, the server says why (not safe for this user, outside the limits, closed, or not sold here) and lists the cuisines in that city. The model can then give an honest reason and a real alternative.
- "My usual" works because the last three orders, with dish ids, are part of the facts the model gets. The order still goes through cart, preview and "yes".

## Decisions and their cost

| Decision | Why | Cost |
| --- | --- | --- |
| The agent uses our own MCP server | The chat and outside assistants get exactly the same behaviour | An extra JSON-RPC step, inside the same process |
| Plain JavaScript, one package (`pg`) | Small enough to explain fully; the handlers are standard `Request` to `Response` | We maintain a small schema validator and router |
| State in PostgreSQL | Serverless instances share nothing | A few queries per message |
| A lock per user, stored as a row that expires | Two tabs or a double click cannot interleave | A crashed turn blocks that user until the lock expires (at most 2 minutes) |
| Reply checked, then streamed | The user never sees a false "order placed" or an invented price | Text starts later |
| Status calculated from time | No background worker to keep alive | Timings are simulated |
| An answer within 40 s, with one deadline shared by lock, retries and model calls | Nobody waits for a slow provider | A very slow turn is cut off; the cart is kept |
| Deals are price comparisons, not coupons | They are true, and totals stay price times quantity | No discounts to advertise |
| MCP sessions are optional | Outside clients can use them; the bearer token alone still works on any instance | One database read per call when used |
| Tracking over SSE, read from the database every 5 s | Works on serverless, needs no message broker | Up to 5 s late; the page reconnects every 100 s |
| Voice in the browser | No extra key or cost, and no audio reaches our server | Depends on the browser |

## Threats and defences

| Threat | Defence |
| --- | --- |
| Instructions hidden in restaurant text | Descriptions are never returned; names are cleaned; the address comes only from the profile |
| Hidden text makes the model change the profile | It can only add an allergy, and only one the user's latest message names |
| Model approves its own order | Gate, database confirmation, and a second approval above the limit |
| Cart changed after preview | Hash comparison at placement |
| Double click, retry, parallel requests | One transaction, single-use id, same order returned |
| Using another user's MCP session id | The session is tied to its user: 403. It is never accepted as a login |
| Reading another user's order | Every query includes the user id; the answer is "not found" |
| Unknown or badly typed arguments | Strict schemas, unknown keys refused |
| Unsafe HTML from the model or data | The page writes text with `textContent` only |
| Long or runaway turns | Limits on steps, time, turns and requests per minute |
