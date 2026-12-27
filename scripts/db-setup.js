import { fileURLToPath } from 'node:url';
// node scripts/db-setup.js  — creates tables and loads the 120 restaurants / 3000 dishes (idempotent).
import { loadSeed } from '../src/domain/seed.js';
import { openPool } from '../src/app.js';
import { makeDb, migrate, seedDb } from '../src/domain/pg.js';
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('Set DATABASE_URL');
  process.exit(1);
}
const pool = await openPool(url); // the same connection settings as the app
const db = makeDb(pool);
await migrate(db);
await seedDb(db, loadSeed(fileURLToPath(new URL('../data/', import.meta.url))));
const c = await db.query(
  'SELECT (SELECT count(*) FROM restaurants) AS r, (SELECT count(*) FROM dishes) AS d',
);
console.log('seeded', c.rows[0]);
await pool.end();
