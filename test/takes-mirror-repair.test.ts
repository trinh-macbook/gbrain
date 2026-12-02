/**
 * repairTakeMirrorOnPage (identity-guarded mirror repair) — PGLite arm. The scenarios live in
 * test/helpers/takes-mirror-repair-suite.ts and run unchanged against real
 * Postgres in test/e2e/takes-mirror-repair-postgres.test.ts (engine parity).
 */
import { beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerMirrorRepairSuite } from './helpers/takes-mirror-repair-suite.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

registerMirrorRepairSuite('pglite', () => engine);
