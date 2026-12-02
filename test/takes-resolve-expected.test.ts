/**
 * takes_resolve expected row identity — PGLite arm. The scenarios live in
 * test/helpers/takes-resolve-expected-suite.ts and run unchanged against real
 * Postgres in test/e2e/takes-resolve-expected-postgres.test.ts (engine parity).
 */
import { beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerResolveExpectedSuite } from './helpers/takes-resolve-expected-suite.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

registerResolveExpectedSuite('pglite', () => engine);
