import { fileURLToPath } from 'node:url';
// Composition root: env -> repo -> services -> handlers. This is the only file that reads the environment.
import { loadSeed, cityCentroids } from './domain/seed.js';
import { MemoryRepo } from './domain/repo.js';
import { AuthService } from './domain/auth.js';
import { Commerce } from './domain/services.js';
import { createMcpHandler, createEvalTokenHandler, RateLimiter } from './mcp/server.js';
import { GenieService, MemorySessionStore } from './agent/session.js';
import { createChatHandler } from './agent/chat.js';
import { createRestHandler } from './api/rest.js';
import { buildLexicon } from './agent/clarify.js';
import { OpenAICompatLLM, PROVIDERS } from './agent/llm.js';
import { makeDb, PgRepo, PgSessionStore, PgRateLimiter } from './domain/pg.js';

export async function openPool(url) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url, max: 5, idleTimeoutMillis: 10_000 });
  // Neon closes idle connections. Without a listener, that event would crash the process.
  pool.on('error', (e) => console.error('idle database connection closed', e.message));
  return pool;
}
let appPromise;
/** Built once per process and reused by every request. A failed build is retried on the next request. */
export function getApp(env = process.env) {
  appPromise ??= build(env).catch((e) => {
    appPromise = undefined;
    throw e;
  });
  return appPromise;
}

async function build(env) {
  const seed = loadSeed(fileURLToPath(new URL('../data/', import.meta.url)));
  if (env.VERCEL && !env.DATABASE_URL) throw new Error('DATABASE_URL is required on Vercel');
  let repo, sessions, rate, db;
  if (env.DATABASE_URL) {
    db = makeDb(await openPool(env.DATABASE_URL));
    repo = new PgRepo(db);
    sessions = new PgSessionStore(db);
    rate = (max, ms) => new PgRateLimiter(db, max, ms); // shared across serverless instances
  } else {
    repo = new MemoryRepo(seed);
    sessions = new MemorySessionStore();
    rate = (max, ms) => new RateLimiter(max, ms);
  } // single-process dev only
  const auth = new AuthService(repo, cityCentroids(seed.restaurants));
  const shop = new Commerce(repo, { simSpeed: Number(env.SIM_SPEED || 1) });
  const allowedOrigins = env.ALLOWED_ORIGINS ? env.ALLOWED_ORIGINS.split(',') : undefined;
  const mcpRate = rate(60, 60_000);
  const mcp = createMcpHandler({
    auth,
    shop,
    allowedOrigins,
    rate: mcpRate,
    sessions,
    sessionTtlMs: Number(env.MCP_SESSION_TTL_SECONDS || 1800) * 1000,
  });
  const mcpInProcess = createMcpHandler({ auth, shop, rate: mcpRate }); // same tools and rules, no session to store
  const p = PROVIDERS[env.LLM_PROVIDER || 'gemini'];
  const llmFactory = () =>
    new OpenAICompatLLM({
      baseUrl: env.LLM_BASE_URL || p.baseUrl,
      apiKey: env.LLM_API_KEY,
      model: env.LLM_MODEL || p.model,
      timeoutMs: 20_000, // one hung call must leave time for a second try inside the 40 s answer limit
    });
  const genie = new GenieService({
    repo,
    shop,
    mcpHandler: mcpInProcess,
    llmFactory,
    lexicon: buildLexicon(seed),
    store: sessions,
  });
  return {
    repo,
    auth,
    shop,
    mcp,
    evalToken: createEvalTokenHandler({ auth, rate: rate(120, 60_000) }),
    rest: createRestHandler({ auth, shop, rate: rate(120, 60_000), authRate: rate(20, 60_000) }),
    /** Shows a wrong setup at a glance. Never returns a secret. */
    async health() {
      const restaurants = (await repo.listRestaurants()).length;
      const t0 = Date.now();
      await db?.query('SELECT 1');
      return {
        status: restaurants === 120 && env.LLM_API_KEY ? 'ok' : 'misconfigured',
        database: env.DATABASE_URL ? 'postgres' : 'memory',
        // One round trip. Above about 20 ms the app and the database are in different regions, and every step is slow.
        ...(db ? { database_ms: Date.now() - t0 } : {}),
        restaurants,
        llm_key_set: Boolean(env.LLM_API_KEY),
        model: env.LLM_MODEL || p.model,
      };
    },
    chat: createChatHandler({ auth, genie, allowedOrigins, rate: rate(20, 60_000) }),
  };
}
