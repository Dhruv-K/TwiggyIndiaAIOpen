import { fileURLToPath } from 'node:url';
import { loadSeed } from '../src/domain/seed.js';
import { MemoryRepo } from '../src/domain/repo.js';
import { runRepoContract } from './helpers/contract.js';
const seed = loadSeed(fileURLToPath(new URL('../data/', import.meta.url)));
runRepoContract('MemoryRepo', async () => ({ repo: new MemoryRepo(structuredClone(seed)) }));
