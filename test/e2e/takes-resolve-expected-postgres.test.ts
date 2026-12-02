/**
 * takes_resolve expected row identity — real-Postgres arm (the postgres.js
 * bind path differs from PGLite). Same scenarios as the PGLite arm:
 * test/helpers/takes-resolve-expected-suite.ts. Skipped without DATABASE_URL.
 */
import { describe, beforeAll, afterAll } from 'bun:test';
import { setupDB, teardownDB, hasDatabase, getEngine } from './helpers.ts';
import { registerResolveExpectedSuite } from '../helpers/takes-resolve-expected-suite.ts';

const RUN = hasDatabase();
const d = RUN ? describe : describe.skip;

if (RUN) {
  beforeAll(async () => {
    await setupDB();
  });
  afterAll(async () => {
    await teardownDB();
  });
}

registerResolveExpectedSuite('postgres', () => getEngine() as never, d);
