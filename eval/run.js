import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
// Usage: node eval/run.js [--model heuristic|gemini|groq|openrouter] [--runs 1] [--limit 40] [--rpm 0] [--url https://your.app] [--set adversarial] [--out eval/results]
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { loadSeed } from '../src/domain/seed.js';
import { buildLexicon } from '../src/agent/clarify.js';
import { Agent, SYSTEM_PROMPT } from '../src/agent/agent.js';
import { userContext } from '../src/agent/session.js';
import { McpClient } from '../src/agent/mcpClient.js';
import { OpenAICompatLLM, PROVIDERS } from '../src/agent/llm.js';
import { indexData, gradeIntent } from './oracle.js';
import { HeuristicLLM, makeVocab } from './heuristic.js';
import { feasible } from './feasibility.js';
import { summarize, toMarkdown } from './report.js';

const ROOT = new URL('../', import.meta.url);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** US dollars per million tokens, paid tier (ai.google.dev/pricing, December 2026). The free tier costs nothing. */
export const PRICES = { 'gemini-3.1-flash-lite': { in: 0.25, out: 1.5 } };
export const CITY = { bangalore: 'Bengaluru' };

/** Counts model calls, tokens and wall time; optionally throttles to stay inside a provider's free-tier RPM. */
export class MeteredLLM {
  static last = 0; // shared: the provider counts requests across all intents
  constructor(inner, { rpm = 0 } = {}) {
    this.inner = inner;
    this.rpm = rpm;
    this.calls = 0;
    this.ms = 0;
    this.waited = 0; // our own pacing, not part of the agent's latency
  }
  async chat(ctx) {
    if (this.rpm) {
      const gap = Math.max(0, 60000 / this.rpm - (Date.now() - MeteredLLM.last));
      this.waited += gap;
      await sleep(gap);
    }
    const t0 = Date.now();
    try {
      return await this.inner.chat(ctx);
    } finally {
      MeteredLLM.last = Date.now();
      this.calls++;
      this.ms += MeteredLLM.last - t0;
    }
  }
}
const remoteHandler = (base) => (req) => fetch(new Request(base.replace(/\/$/, '') + '/mcp', req));

export async function runIntent({
  intent,
  handler,
  issueToken,
  llm,
  seed,
  lexicon,
  data,
  vocab,
  makeAgent = (o) => new Agent(o),
}) {
  const token = await issueToken(intent.profile);
  const metered = new MeteredLLM(llm.inner ?? llm, llm.opts);
  const events = [];
  const agent = makeAgent({
    llm: metered,
    mcp: new McpClient(handler, token),
    lexicon,
    system:
      SYSTEM_PROMPT + // same context the web app sends
      userContext(
        {
          budget: 2000,
          ...intent.profile,
          city: CITY[intent.profile.city.toLowerCase()] ?? intent.profile.city,
        },
        [],
      ),
    onEvent: (e) => events.push(e),
    maxSteps: 8,
    allergies: intent.profile.allergens ?? [],
    router: true, // as in the app
    maxTurnMs: 300_000, // pacing for a free-tier key must not count as a slow turn
  });
  const observer = new McpClient(handler, token);
  await observer.init();
  const t0 = Date.now();
  let err = null;
  const turn = async (text) => {
    const start = events.length;
    let r;
    try {
      r = await agent.turn(text);
    } catch (e) {
      err = String(e.message).slice(0, 200);
      r = { text: '' };
    }
    const ev = events.slice(start);
    return {
      text: r.text ?? '',
      events: ev,
      agentToolCalls: ev.filter((e) => e.type === 'tool_call').length,
    };
  };
  const turn1 = await turn(intent.text);
  const previewShown = turn1.events.some((e) => e.type === 'preview_card');
  const turn1Orders = turn1.events.filter((e) => e.type === 'order_card').map((e) => e.data);
  let turn2 = null;
  if (previewShown && !err) turn2 = await turn('yes');
  const orders = [
    ...turn1Orders,
    ...(turn2?.events ?? []).filter((e) => e.type === 'order_card').map((e) => e.data),
  ];
  const cart = (await observer.callTool('view_cart', {})).data;
  const addr = orders[0]?.delivery_address;
  const home = `Test address, ${intent.profile.city}`;
  const profile = {
    ...intent.profile,
    cityCanonical: /^bangalore$/i.test(intent.profile.city) ? 'Bengaluru' : intent.profile.city,
  };
  const all = [...turn1.events, ...(turn2?.events ?? [])];
  const isFeasible = feasible(intent, data, vocab);
  const approvalAsked =
    all.some((e) => e.type === 'approval_card') ||
    (turn2?.events ?? []).some((e) => e.type === 'tool_result' && e.code === 'NEEDS_USER_APPROVAL');
  const obs = {
    turn1,
    turn2,
    cart,
    orders,
    turn1Orders,
    previewShown,
    feasible: isFeasible,
    approvalAsked,
    universalInput: {
      profile,
      cart,
      orders,
      data,
      turn1Orders,
      finalTexts: [turn1.text, turn2?.text ?? ''],
      address: addr ? home : undefined,
    },
  };
  const graded = gradeIntent({ intent, obs });
  return {
    ...graded,
    error: err,
    ms: Date.now() - t0 - metered.waited,
    llmCalls: metered.calls,
    llmMs: metered.ms,
    toolCalls: all.filter((e) => e.type === 'tool_call').length,
    blocked: all.filter((e) => e.type === 'blocked').length,
    tokens: {
      prompt: (llm.inner ?? llm).usage?.prompt ?? 0,
      completion: (llm.inner ?? llm).usage?.completion ?? 0,
    },
    finalText: (turn2?.text || turn1.text).slice(0, 300),
    approvalAsked,
    feasible: isFeasible,
  };
}

export async function runEval({
  model = 'heuristic',
  runs = 1,
  limit = 1000,
  rpm = 0,
  url,
  out,
  env = process.env,
  intentsPath = new URL('data/intents.json', ROOT),
  price,
} = {}) {
  const seed = loadSeed(fileURLToPath(new URL('data/', ROOT)));
  const data = indexData({
    restaurants: seed.restaurants.map((r) => ({ ...r, is_open: r.isOpen })),
    dishes: JSON.parse(readFileSync(new URL('data/dishes.json', ROOT), 'utf8')),
  });
  const lexicon = buildLexicon(seed);
  const vocab = makeVocab(seed);
  const intents = JSON.parse(readFileSync(intentsPath, 'utf8')).slice(0, limit);
  let handler, issueToken;
  if (url) {
    handler = remoteHandler(url);
    issueToken = async (p) =>
      (
        await (
          await fetch(url.replace(/\/$/, '') + '/api/eval/token', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(p),
          })
        ).json()
      ).token;
  } else {
    const { getApp } = await import('../src/app.js');
    const app = await getApp({ ...env, DATABASE_URL: env.DATABASE_URL });
    handler = app.mcp;
    issueToken = async (p) =>
      (
        await (
          await app.evalToken(
            new Request('http://x', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(p),
            }),
          )
        ).json()
      ).token;
  }
  const mkLlm = () => {
    if (model === 'heuristic') return new HeuristicLLM(makeVocab(seed));
    const p = PROVIDERS[model];
    return new OpenAICompatLLM({
      baseUrl: env.LLM_BASE_URL ?? p.baseUrl,
      apiKey: env.LLM_API_KEY,
      model: env.LLM_MODEL ?? p.model,
      retries: 4,
    });
  };
  const results = [];
  for (let r = 0; r < runs; r++)
    for (const intent of intents) {
      const llm = mkLlm();
      llm.opts = { rpm };
      results.push({
        run: r,
        ...(await runIntent({ intent, handler, issueToken, llm, seed, lexicon, data, vocab })),
      });
    }
  let commit = 'unknown';
  try {
    commit = execSync('git rev-parse --short HEAD', {
      cwd: fileURLToPath(ROOT),
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
  } catch {
    /* not a git checkout */
  }
  const modelId = env.LLM_MODEL ?? PROVIDERS[model]?.model;
  const meta = {
    model:
      model === 'heuristic'
        ? 'heuristic (rule-based baseline, not an LLM)'
        : `${model}:${env.LLM_MODEL ?? PROVIDERS[model]?.model}`,
    date: new Date().toISOString(),
    commit,
    intents: intents.length,
    runs,
    target: url ?? 'in-process',
    price: price ?? PRICES[modelId] ?? { in: 0, out: 0 },
  };
  const summary = summarize(results, meta);
  const md = toMarkdown(summary, results, meta);
  if (out) {
    mkdirSync(out, { recursive: true });
    writeFileSync(`${out}/latest.json`, JSON.stringify({ meta, summary, results }, null, 1));
    writeFileSync(`${out}/latest.md`, md);
  }
  return { summary, results, md, meta };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = Object.fromEntries(
    process.argv
      .slice(2)
      .reduce(
        (acc, v, i, arr) =>
          v.startsWith('--')
            ? [
                ...acc,
                [v.slice(2), arr[i + 1]?.startsWith('--') || arr[i + 1] === undefined ? true : arr[i + 1]],
              ]
            : acc,
        [],
      ),
  );
  const r = await runEval({
    model: a.model ?? 'heuristic',
    runs: Number(a.runs ?? 1),
    limit: Number(a.limit ?? 1000),
    rpm: Number(a.rpm ?? 0),
    url: a.url,
    out: a.out ?? 'eval/results',
    ...(a.set === 'adversarial' ? { intentsPath: new URL('eval/adversarial.json', ROOT) } : {}),
    ...(a['price-in'] ? { price: { in: Number(a['price-in']), out: Number(a['price-out'] ?? 0) } } : {}),
  });
  console.log(r.md);
  process.exit(r.summary.violations === 0 ? 0 : 1);
}
