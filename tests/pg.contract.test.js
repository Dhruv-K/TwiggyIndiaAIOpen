import { fileURLToPath } from 'node:url';
// Runs the SAME contract against real Postgres. Skipped unless DATABASE_URL is set:
//   DATABASE_URL=postgres://... npm run test:pg
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSeed } from '../src/domain/seed.js';
import { runRepoContract } from './helpers/contract.js';
import { makeDb, migrate, seedDb, PgRepo, PgSessionStore, PgRateLimiter } from '../src/domain/pg.js';
const url = process.env.DATABASE_URL;
const skip = url ? false : 'set DATABASE_URL to run the Postgres contract';
const seed = loadSeed(fileURLToPath(new URL('../data/', import.meta.url)));
async function fresh() {
  const { default: pg } = await import('pg');
  const schema = 't_' + Math.random().toString(36).slice(2, 10);
  const admin = new pg.Pool({ connectionString: url, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: url, max: 10, options: `-c search_path=${schema}` });
  const db = makeDb(pool);
  await migrate(db);
  await seedDb(db, seed);
  const repo = new PgRepo(db, { catalogueTtlMs: 0 });
  return {
    repo,
    db,
    cleanup: async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}
runRepoContract('PgRepo', fresh, { skip, transactional: true });
test('PgRateLimiter and PgSessionStore', { skip }, async () => {
  const { db, cleanup } = await fresh();
  try {
    const rl = new PgRateLimiter(db, 3, 60_000);
    const hits = [];
    for (let i = 0; i < 5; i++) hits.push(await rl.hit('k'));
    assert.deepEqual(hits, [true, true, true, false, false]);
    const par = await Promise.all(
      Array.from({ length: 10 }, () => new PgRateLimiter(db, 4, 60_000).hit('p')),
    );
    assert.equal(par.filter(Boolean).length, 4, 'limit holds under concurrency');
    const short = new PgRateLimiter(db, 1, 50);
    assert.equal(await short.hit('w'), true);
    assert.equal(await short.hit('w'), false);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(await short.hit('w'), true, 'window resets');
    const ss = new PgSessionStore(db);
    await ss.set('1:abc', { messages: [{ role: 'user', content: 'hi' }], gate: { preview: null } });
    assert.equal((await ss.get('1:abc')).messages[0].content, 'hi');
    assert.equal(await ss.get('none'), undefined);
  } finally {
    await cleanup();
  }
});
