/**
 * Shared behavioral suite for repairTakeMirrorOnPage (identity-guarded DB
 * mirror repair of an EXISTING canonical fence row), run on BOTH engines:
 * test/takes-mirror-repair.test.ts (PGLite) and
 * test/e2e/takes-mirror-repair-postgres.test.ts (real Postgres).
 *
 * The defect it pins: a caller that must (re)write the DB mirror row for a
 * row markdown already holds could only read the fence (no lock), then upsert
 * the mirror — a native takes_update between the two re-points the row and
 * the upsert writes a stale identity. The repair holds the native page lock
 * over the fence read, the conditional mirror writes and the read-back.
 *
 * Interleavings are forced with explicit Barriers and the page lock itself.
 * The lock's first acquisition attempt runs synchronously when the writer is
 * called, so "the second writer is waiting on the lock" is deterministic.
 * All data is synthetic.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import type { BrainEngine, TakeBatchInput } from '../../src/core/engine.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { renderTakesFence, parseTakesFence, type ParsedTake } from '../../src/core/takes-fence.ts';
import {
  repairTakeMirrorOnPage,
  updateTakeOnPage,
  TakesWriteError,
  type ExpectedTakeIdentity,
  type TakesWriteTarget,
} from '../../src/core/takes-write.ts';

/** One-shot latch: `wait()` resolves after `open()`. */
class Barrier {
  private release!: () => void;
  private readonly p = new Promise<void>(r => { this.release = r; });
  open(): void { this.release(); }
  wait(): Promise<void> { return this.p; }
}

const LOCAL = { remote: false as const, sourceId: 'default' };
const MARKER_A = 'review-marker:aaaa-example';
const MARKER_B = 'review-marker:bbbb-example';

function parsed(res: { content: Array<{ text: string }> }) {
  return JSON.parse(res.content[0].text);
}

/**
 * An engine view that runs `gate()` before the named method and appends every
 * method call to `log`. Methods are bound to the real engine.
 */
function instrumented(
  real: BrainEngine,
  opts: { method?: string; gate?: (args: unknown[]) => Promise<void>; log?: string[] } = {},
): BrainEngine {
  return new Proxy(real, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== 'function') return v;
      return async (...args: unknown[]) => {
        opts.log?.push(String(prop));
        if (prop === opts.method && opts.gate) await opts.gate(args);
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as BrainEngine;
}

interface RowSeed extends Partial<ParsedTake> { claim: string }

export function registerMirrorRepairSuite(label: string, getEngine: () => BrainEngine, d: typeof describe = describe): void {
  const TAG = `${label}-${Date.now().toString(36)}`;
  let repo: string;
  let seq = 0;

  const engine = () => getEngine();
  const pageFile = (slug: string) => join(repo, `${slug}.md`);
  const readMd = (slug: string) => readFileSync(pageFile(slug), 'utf-8');
  const target = (slug: string, extra: Partial<TakesWriteTarget> = {}): TakesWriteTarget => ({
    engine: engine(), slug, brainDir: repo, sourceId: 'default', allowList: null, lockTimeoutMs: 10_000, ...extra,
  });

  async function pageIdOf(slug: string): Promise<number> {
    const rows = await engine().executeRaw<{ id: number }>(
      `SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'`, [slug],
    );
    return Number(rows[0].id);
  }

  async function dbRow(slug: string, rowNum: number) {
    const pid = await pageIdOf(slug);
    const rows = await engine().executeRaw<Record<string, unknown>>(
      `SELECT claim, kind, holder, weight, since_date, until_date, source, active, superseded_by,
              resolved_at, resolved_quality, resolved_outcome, resolved_source, resolved_by, updated_at
         FROM takes WHERE page_id = $1 AND row_num = $2`,
      [pid, rowNum],
    );
    return rows[0];
  }

  const toInput = (pid: number, t: ParsedTake): TakeBatchInput => ({
    page_id: pid, row_num: t.rowNum, claim: t.claim, kind: t.kind, holder: t.holder,
    weight: t.weight, since_date: t.sinceDate, until_date: t.untilDate, source: t.source, active: t.active, superseded_by: null,
  });

  /**
   * A page whose markdown fence holds `rows` as rows 1..n. `mirror` picks the
   * DB rows: 'same' mirrors every row (unresolved), 'none' leaves the DB empty.
   */
  async function seedPage(rows: RowSeed[], mirror: 'same' | 'none' = 'same'): Promise<string> {
    const slug = `takes/example-page-${TAG}-${++seq}`;
    await engine().putPage(slug, { type: 'note', title: slug, compiled_truth: `about ${slug}` });
    const takes: ParsedTake[] = rows.map((r, i) => ({
      kind: 'bet', holder: 'world', weight: 0.6, active: true, ...r, rowNum: i + 1,
    }));
    mkdirSync(dirname(pageFile(slug)), { recursive: true });
    writeFileSync(pageFile(slug), `# ${slug}\n\n${renderTakesFence(takes)}\n`, 'utf-8');
    if (mirror === 'same') {
      const pid = await pageIdOf(slug);
      await engine().addTakesBatch(takes.map(t => toInput(pid, t)));
    }
    return slug;
  }

  const expectA = (claim: string, source: string | null = MARKER_A): ExpectedTakeIdentity => ({ claim, holder: 'world', source });

  async function refusal(p: Promise<unknown>): Promise<TakesWriteError> {
    try {
      await p;
    } catch (err) {
      expect(err).toBeInstanceOf(TakesWriteError);
      return err as TakesWriteError;
    }
    throw new Error('expected a refusal');
  }

  d(`repairTakeMirrorOnPage [${label}]`, () => {
    beforeAll(async () => {
      repo = mkdtempSync(join(tmpdir(), 'gbrain-takes-repair-'));
      await engine().setConfig('sync.repo_path', repo);
    });
    afterAll(() => {
      rmSync(repo, { recursive: true, force: true });
    });

    // ------------------------------------------------------------ races
    describe('race with a real native takes_update, ordered by the page lock', () => {
      test('takes_update holds the lock and re-points the row; the waiting repair refuses and leaves the other identity untouched', async () => {
        const claim = 'Acme-example ships v2 by Q3';
        const slug = await seedPage([{ claim, source: MARKER_A }], 'none'); // apply drain: mirror absent
        const insideLock = new Barrier();
        const release = new Barrier();
        // takes_update's mirror upsert runs inside its page lock: park it there.
        const updEngine = instrumented(engine(), {
          method: 'addTakesBatch',
          gate: async () => { insideLock.open(); await release.wait(); },
        });
        const update = dispatchToolCall(updEngine, 'takes_update', { slug, row_num: 1, source: MARKER_B }, LOCAL);
        await insideLock.wait();
        expect(parseTakesFence(readMd(slug)).takes[0].source).toBe(MARKER_B); // md already re-pointed, lock still held

        const repairLog: string[] = [];
        const repair = repairTakeMirrorOnPage(
          target(slug, { engine: instrumented(engine(), { log: repairLog }) }), 1, expectA(claim),
        ).then(r => ({ ok: r }), (e: unknown) => ({ err: e }));
        // The repair's first lock attempt already failed; it made no engine call.
        expect(repairLog).toEqual([]);

        release.open();
        const upd = parsed(await update);
        expect(upd.updated).toBe(true);
        expect(upd.mirror_warning).toBeUndefined();
        const out = await repair;
        expect('err' in out).toBe(true);
        const err = (out as { err: TakesWriteError }).err;
        expect(err).toBeInstanceOf(TakesWriteError);
        expect(err.code).toBe('row_identity_mismatch');
        expect(err.message).not.toContain(MARKER_B); // field names only, never values
        expect(repairLog).not.toContain('addTakesBatch');
        expect(repairLog).not.toContain('resolveTake');
        const db = await dbRow(slug, 1);
        expect(db.source).toBe(MARKER_B);
        expect(db.claim).toBe(claim);
      });

      test('the repair holds the lock; takes_update waits, the repair completes for the expected identity first', async () => {
        const claim = 'Widget-co hires a CFO by year end';
        const slug = await seedPage([{ claim, source: MARKER_A }], 'none');
        const insideLock = new Barrier();
        const release = new Barrier();
        const order: string[] = [];
        const repEngine = instrumented(engine(), {
          method: 'addTakesBatch',
          gate: async () => { insideLock.open(); await release.wait(); },
        });
        const repair = repairTakeMirrorOnPage(target(slug, { engine: repEngine }), 1, expectA(claim))
          .then(r => { order.push('repair'); return r; });
        await insideLock.wait();

        const updLog: string[] = [];
        const update = updateTakeOnPage(
          target(slug, { engine: instrumented(engine(), { log: updLog }) }), 1, { source: MARKER_B },
        ).then(r => { order.push('update'); return r; });
        expect(updLog).toEqual([]); // waiting on the page lock

        release.open();
        const rep = await repair;
        expect(rep).toEqual({ rowNum: 1, path: pageFile(slug), mirror: 'written', base: 'written', resolution: 'none' });
        const upd = await update;
        expect(upd.mirror.mirror_warning).toBeUndefined();
        expect(order).toEqual(['repair', 'update']);
        // The update ran after the repair released the lock and re-pointed both.
        expect(parseTakesFence(readMd(slug)).takes[0].source).toBe(MARKER_B);
        expect((await dbRow(slug, 1)).source).toBe(MARKER_B);
      });
    });

    // ------------------------------------------------------------ mirror states
    describe('mirror states', () => {
      test('mirror absent → inserted from the canonical row', async () => {
        const claim = 'Acme-example opens a second office';
        const slug = await seedPage([{ claim, source: MARKER_A, weight: 0.7, sinceDate: '2026-11-01' }], 'none');
        const md = readMd(slug);
        const out = await repairTakeMirrorOnPage(target(slug), 1, expectA(claim));
        expect(out).toMatchObject({ rowNum: 1, mirror: 'written', base: 'written', resolution: 'none' });
        const db = await dbRow(slug, 1);
        expect(db).toMatchObject({ claim, holder: 'world', kind: 'bet', source: MARKER_A, since_date: '2026-11-01', active: true, resolved_at: null });
        expect(Number(db.weight)).toBeCloseTo(0.7, 5);
        expect(readMd(slug)).toBe(md); // never writes markdown
      });

      test('mirror holds another identity → mirror_conflict (mirror_holds_other_row), row untouched', async () => {
        const claim = 'Widget-co ships the beta';
        const slug = await seedPage([{ claim, source: MARKER_A }], 'none');
        const pid = await pageIdOf(slug);
        await engine().addTakesBatch([{ page_id: pid, row_num: 1, claim: 'A different call', kind: 'bet', holder: 'world', weight: 0.4, source: MARKER_B, active: true, superseded_by: null }]);
        const before = await dbRow(slug, 1);
        const err = await refusal(repairTakeMirrorOnPage(target(slug), 1, expectA(claim)));
        expect(err.code).toBe('mirror_conflict');
        expect(err.hint).toBe('mirror_holds_other_row');
        expect(await dbRow(slug, 1)).toEqual(before);
      });

      test('mirror holds the same identity and columns → idempotent (already / unchanged), no write', async () => {
        const claim = 'Acme-example renews the contract';
        const slug = await seedPage([{ claim, source: MARKER_A }]);
        const before = await dbRow(slug, 1);
        for (let i = 0; i < 2; i++) {
          const out = await repairTakeMirrorOnPage(target(slug), 1, expectA(claim));
          expect(out).toMatchObject({ mirror: 'already', base: 'unchanged', resolution: 'none' });
        }
        expect(await dbRow(slug, 1)).toEqual(before); // updated_at included
      });

      test('same identity (padded in the DB), stale base columns → updated to the canonical row', async () => {
        const claim = 'Widget-co reaches profitability';
        const slug = await seedPage([{ claim, source: MARKER_A, weight: 0.8 }], 'none');
        const pid = await pageIdOf(slug);
        await engine().addTakesBatch([{ page_id: pid, row_num: 1, claim: `  ${claim} `, kind: 'bet', holder: 'world', weight: 0.3, source: ` ${MARKER_A}`, active: true, superseded_by: null }]);
        const out = await repairTakeMirrorOnPage(target(slug), 1, expectA(claim));
        expect(out).toMatchObject({ mirror: 'written', base: 'written', resolution: 'none' });
        const db = await dbRow(slug, 1);
        expect(db.claim).toBe(claim);
        expect(db.source).toBe(MARKER_A);
        expect(Number(db.weight)).toBeCloseTo(0.8, 5);
      });

      test('canonical resolved + mirror unresolved → resolved with the canonical answer', async () => {
        const claim = 'Acme-example closes the round';
        const slug = await seedPage([{
          claim, source: MARKER_A, resolvedAt: '2026-11-20', resolvedQuality: 'incorrect', resolvedOutcome: false,
          resolvedEvidence: 'round slipped', resolvedBy: 'alice-example',
        }]);
        expect((await dbRow(slug, 1)).resolved_at).toBeNull();
        const out = await repairTakeMirrorOnPage(target(slug), 1, expectA(claim));
        expect(out).toMatchObject({ mirror: 'written', base: 'unchanged', resolution: 'written' });
        const db = await dbRow(slug, 1);
        expect(db.resolved_at).not.toBeNull();
        expect(db).toMatchObject({ resolved_quality: 'incorrect', resolved_outcome: false, resolved_source: 'round slipped', resolved_by: 'alice-example' });
        // Second call: already.
        expect(await repairTakeMirrorOnPage(target(slug), 1, expectA(claim))).toMatchObject({ mirror: 'already', resolution: 'already' });
      });

      test('canonical resolved + mirror absent → inserted and resolved', async () => {
        const claim = 'Widget-co wins the tender';
        const slug = await seedPage([{ claim, source: MARKER_A, resolvedAt: '2026-11-21', resolvedQuality: 'correct', resolvedOutcome: true, resolvedBy: 'alice-example' }], 'none');
        const out = await repairTakeMirrorOnPage(target(slug), 1, expectA(claim));
        expect(out).toMatchObject({ mirror: 'written', base: 'written', resolution: 'written' });
        expect(await dbRow(slug, 1)).toMatchObject({ claim, resolved_quality: 'correct', resolved_by: 'alice-example' });
      });

      test('mirror resolved with a different answer → mirror_conflict (mirror_resolution_differs), untouched', async () => {
        const claim = 'Acme-example hits the revenue target';
        const slug = await seedPage([{ claim, source: MARKER_A, resolvedAt: '2026-11-22', resolvedQuality: 'correct', resolvedOutcome: true, resolvedBy: 'alice-example' }]);
        const pid = await pageIdOf(slug);
        await engine().resolveTake(pid, 1, { quality: 'incorrect', resolvedBy: 'charlie-example' });
        const before = await dbRow(slug, 1);
        const err = await refusal(repairTakeMirrorOnPage(target(slug), 1, expectA(claim)));
        expect(err.code).toBe('mirror_conflict');
        expect(err.hint).toBe('mirror_resolution_differs');
        expect(await dbRow(slug, 1)).toEqual(before);
      });

      test('canonical unresolved + mirror resolved (DB-only resolve) → reported as mirror_only, resolution kept', async () => {
        const claim = 'Widget-co expands to a new market';
        const slug = await seedPage([{ claim, source: MARKER_A }]);
        const pid = await pageIdOf(slug);
        await engine().resolveTake(pid, 1, { quality: 'partial', resolvedBy: 'charlie-example' });
        const out = await repairTakeMirrorOnPage(target(slug), 1, expectA(claim));
        expect(out).toMatchObject({ mirror: 'already', base: 'unchanged', resolution: 'mirror_only' });
        expect((await dbRow(slug, 1)).resolved_quality).toBe('partial');
      });
    });

    // ------------------------------------------------------------ canonical refusals
    describe('canonical refusals write nothing', () => {
      test('fence identity ≠ expected → row_identity_mismatch, mirror absent stays absent', async () => {
        const slug = await seedPage([{ claim: 'The call at row 1', source: MARKER_B }], 'none');
        const err = await refusal(repairTakeMirrorOnPage(target(slug), 1, expectA('The call at row 1')));
        expect(err.code).toBe('row_identity_mismatch');
        expect(await dbRow(slug, 1)).toBeUndefined();
      });

      test('missing row → row_not_found; holder-fenced row → row_not_found; blank expectation → invalid_input', async () => {
        const claim = 'Fenced call';
        const slug = await seedPage([{ claim, source: MARKER_A }], 'none');
        expect((await refusal(repairTakeMirrorOnPage(target(slug), 9, expectA(claim)))).code).toBe('row_not_found');
        expect((await refusal(repairTakeMirrorOnPage(target(slug, { allowList: ['people/alice-example'] }), 1, expectA(claim)))).code).toBe('row_not_found');
        expect((await refusal(repairTakeMirrorOnPage(target(slug), 1, { claim: ' ', holder: 'world', source: null }))).code).toBe('invalid_input');
        expect(await dbRow(slug, 1)).toBeUndefined();
      });

      test('engine: addTakesBatch with expected refuses a multi-row batch', async () => {
        const slug = await seedPage([{ claim: 'one' }, { claim: 'two' }], 'none');
        const pid = await pageIdOf(slug);
        const rows = [1, 2].map(n => ({ page_id: pid, row_num: n, claim: `c${n}`, kind: 'bet', holder: 'world', weight: 0.5, active: true, superseded_by: null }));
        await expect(engine().addTakesBatch(rows, { expected: { claim: 'c1', holder: 'world', source: null } })).rejects.toThrow('TAKES_BATCH_EXPECTED_INVALID');
        expect(await dbRow(slug, 1)).toBeUndefined();
      });
    });

    // ------------------------------------------------------------ empty-message errors
    describe('an empty-message mirror exception is never a silent success', () => {
      const FN = `takes_empty_msg_probe_${label}`;
      const TRG = `takes_empty_msg_probe_trg_${label}`;
      beforeAll(async () => {
        await engine().executeRaw(
          `CREATE OR REPLACE FUNCTION ${FN}() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN
             IF NEW.claim LIKE 'empty-message-probe%' THEN
               RAISE EXCEPTION USING MESSAGE = '';
             END IF;
             RETURN NEW;
           END $$`,
        );
        await engine().executeRaw(`DROP TRIGGER IF EXISTS ${TRG} ON takes`);
        await engine().executeRaw(`CREATE TRIGGER ${TRG} BEFORE INSERT OR UPDATE ON takes FOR EACH ROW EXECUTE FUNCTION ${FN}()`);
      });
      afterAll(async () => {
        await engine().executeRaw(`DROP TRIGGER IF EXISTS ${TRG} ON takes`);
        await engine().executeRaw(`DROP FUNCTION IF EXISTS ${FN}()`);
      });

      test('the trigger really raises an empty message', async () => {
        const slug = await seedPage([{ claim: 'empty-message-probe raw' }], 'none');
        const pid = await pageIdOf(slug);
        let caught: unknown;
        try {
          await engine().addTakesBatch([{ page_id: pid, row_num: 1, claim: 'empty-message-probe raw', kind: 'bet', holder: 'world', weight: 0.5, active: true, superseded_by: null }]);
        } catch (err) { caught = err; }
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message.trim()).toBe('');
      });

      test('repair → mirror_failed with a non-empty message; nothing written', async () => {
        const claim = 'empty-message-probe repair';
        const slug = await seedPage([{ claim, source: MARKER_A }], 'none');
        const err = await refusal(repairTakeMirrorOnPage(target(slug), 1, expectA(claim)));
        expect(err.code).toBe('mirror_failed');
        expect(err.message).toContain('empty error message');
        expect(await dbRow(slug, 1)).toBeUndefined();
      });

      test('takes_update with the same failure → a non-empty mirror_warning (md written)', async () => {
        const slug = await seedPage([{ claim: 'empty-message-probe update', source: MARKER_A }], 'none');
        const out = await updateTakeOnPage(target(slug), 1, { source: MARKER_B });
        expect(out.mirror.mirror_warning).toBeTruthy();
        expect(out.mirror.mirror_warning).toContain('empty error message');
        expect(parseTakesFence(readMd(slug)).takes[0].source).toBe(MARKER_B);
      });
    });
  });
}
