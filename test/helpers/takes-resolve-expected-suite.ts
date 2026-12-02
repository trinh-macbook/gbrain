/**
 * Shared behavioral suite for takes_resolve's expected row identity, run on
 * BOTH engines: test/takes-resolve-expected.test.ts (PGLite) and
 * test/e2e/takes-resolve-expected-postgres.test.ts (real Postgres).
 *
 * The defect it pins: a caller reads row N's identity, a native fence writer
 * changes row N in the window before the caller's resolve, and the resolve —
 * addressed by row number only — lands on whatever call now sits at row N,
 * irreversibly. With an expectation, the canonical compare (under the page
 * lock, before any write) refuses with row_identity_mismatch and the DB
 * mirror resolve is one atomic conditional UPDATE.
 *
 * Interleavings are forced with an explicit two-task Barrier — never sleeps.
 * All data is synthetic.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import type { BrainEngine, TakeBatchInput } from '../../src/core/engine.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { normalizeOptionalParams } from '../../src/mcp/validate-params.ts';
import { handleToolCall } from '../../src/mcp/server.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { IDENTITY_TRIM_CHARS } from '../../src/core/takes-identity.ts';
import { renderTakesFence, parseTakesFence, type ParsedTake } from '../../src/core/takes-fence.ts';
import { resolveTakeOnPage, TakesWriteError } from '../../src/core/takes-write.ts';

/** One-shot latch: `wait()` resolves after `open()`. */
class Barrier {
  private release!: () => void;
  private readonly p = new Promise<void>(r => { this.release = r; });
  open(): void { this.release(); }
  wait(): Promise<void> { return this.p; }
}

const LOCAL = { remote: false as const, sourceId: 'default' };
const STDIO_WORLD = { remote: true, transport: 'stdio' as const, sourceId: 'default', takesHoldersAllowList: ['world'] };

function parsed(res: { content: Array<{ text: string }> }) {
  return JSON.parse(res.content[0].text);
}

interface RowSeed {
  claim: string;
  holder?: string;
  source?: string;
  kind?: ParsedTake['kind'];
  active?: boolean;
}

export function registerResolveExpectedSuite(label: string, getEngine: () => BrainEngine, d: typeof describe = describe): void {
  const TAG = `${label}-${Date.now().toString(36)}`;
  let repo: string;
  let seq = 0;

  const engine = () => getEngine();
  const pageFile = (slug: string) => join(repo, `${slug}.md`);
  const readMd = (slug: string) => readFileSync(pageFile(slug), 'utf-8');

  async function pageIdOf(slug: string): Promise<number> {
    const rows = await engine().executeRaw<{ id: number }>(
      `SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'`, [slug],
    );
    return Number(rows[0].id);
  }

  async function dbRow(slug: string, rowNum: number) {
    const pid = await pageIdOf(slug);
    const rows = await engine().executeRaw<{
      claim: string; holder: string; source: string | null; active: boolean;
      resolved_at: unknown; resolved_quality: string | null; resolved_by: string | null;
    }>(
      `SELECT claim, holder, source, active, resolved_at, resolved_quality, resolved_by
         FROM takes WHERE page_id = $1 AND row_num = $2`,
      [pid, rowNum],
    );
    return rows[0];
  }

  /** A page whose markdown fence AND DB mirror hold `rows` as rows 1..n. */
  async function seedPage(rows: RowSeed[]): Promise<string> {
    const slug = `takes/example-page-${TAG}-${++seq}`;
    await engine().putPage(slug, { type: 'note', title: slug, compiled_truth: `about ${slug}` });
    const takes: ParsedTake[] = rows.map((r, i) => ({
      rowNum: i + 1, claim: r.claim, kind: r.kind ?? 'bet', holder: r.holder ?? 'world',
      weight: 0.6, source: r.source, active: r.active ?? true,
    }));
    mkdirSync(dirname(pageFile(slug)), { recursive: true });
    writeFileSync(pageFile(slug), `# ${slug}\n\n${renderTakesFence(takes)}\n`, 'utf-8');
    const pid = await pageIdOf(slug);
    await engine().addTakesBatch(takes.map((t): TakeBatchInput => ({
      page_id: pid, row_num: t.rowNum, claim: t.claim, kind: t.kind, holder: t.holder,
      weight: t.weight, source: t.source, active: t.active, superseded_by: null,
    })));
    return slug;
  }

  /** Native fence rewrite (an out-of-band edit, e.g. a pulled commit) + reconcile-primitive mirror. */
  async function rewriteRowClaim(slug: string, rowNum: number, claim: string): Promise<void> {
    const body = readMd(slug);
    const p = parseTakesFence(body);
    const takes = p.takes.map(t => (t.rowNum === rowNum ? { ...t, claim } : t));
    writeFileSync(pageFile(slug), `# ${slug}\n\n${renderTakesFence(takes)}\n`, 'utf-8');
    const pid = await pageIdOf(slug);
    const t = takes.find(x => x.rowNum === rowNum)!;
    await engine().addTakesBatch([{
      page_id: pid, row_num: t.rowNum, claim: t.claim, kind: t.kind, holder: t.holder,
      weight: t.weight, source: t.source, active: t.active, superseded_by: null,
    }]);
  }

  d(`takes_resolve expected identity [${label}]`, () => {
    beforeAll(async () => {
      repo = mkdtempSync(join(tmpdir(), 'gbrain-takes-expected-'));
      await engine().setConfig('sync.repo_path', repo);
    });
    afterAll(() => {
      rmSync(repo, { recursive: true, force: true });
    });

    // ---------------------------------------------------------------- race
    describe('race: caller reads row N, a native writer changes it, caller resolves', () => {
      /**
       * Two concurrent tasks. CALLER: takes_list → reads row 1 → barrier →
       * resolve. WRITER: waits for the read → real takes_update changes row
       * 1's source → releases the caller.
       */
      async function raceWithTakesUpdate(slug: string, resolveParams: Record<string, unknown>) {
        const readDone = new Barrier();
        const writeDone = new Barrier();
        let seen: { claim: string; holder: string; source: string | null } | undefined;
        const caller = (async () => {
          const list = parsed(await dispatchToolCall(engine(), 'takes_list', { page_slug: slug, active: true }, LOCAL));
          const row = (list as Array<{ row_num: number; claim: string; holder: string; source: string | null }>).find(r => r.row_num === 1)!;
          seen = { claim: row.claim, holder: row.holder, source: row.source };
          readDone.open();
          await writeDone.wait();
          return dispatchToolCall(engine(), 'takes_resolve', {
            slug, row_num: 1, quality: 'correct',
            ...(resolveParams.withExpectation
              ? { expected_claim: seen.claim, expected_holder: seen.holder, expected_source: seen.source ?? '' }
              : {}),
          }, LOCAL);
        })();
        const writer = (async () => {
          await readDone.wait();
          const upd = parsed(await dispatchToolCall(engine(), 'takes_update', {
            slug, row_num: 1, source: 'restated by a later note',
          }, LOCAL));
          expect(upd.updated).toBe(true);
          writeDone.open();
        })();
        const [res] = await Promise.all([caller, writer]);
        return { res, seen: seen! };
      }

      test('(a) WITHOUT expectation the resolve lands on the changed row (documents the defect)', async () => {
        const slug = await seedPage([{ claim: 'Acme-example ships v2 by Q3', source: 'kickoff notes' }]);
        const { res, seen } = await raceWithTakesUpdate(slug, { withExpectation: false });
        expect(seen.source).toBe('kickoff notes');
        expect(res.isError ?? false).toBe(false);
        const row = parseTakesFence(readMd(slug)).takes[0];
        // The call that got resolved is NOT the one the caller read.
        expect(row.source).toBe('restated by a later note');
        expect(row.resolvedQuality).toBe('correct');
        const db = await dbRow(slug, 1);
        expect(db.source).toBe('restated by a later note');
        expect(db.resolved_quality).toBe('correct');
      });

      test('(b) WITH the read identity → row_identity_mismatch; markdown bytes and mirror row unchanged', async () => {
        const slug = await seedPage([{ claim: 'Acme-example ships v2 by Q3', source: 'kickoff notes' }]);
        const before: { md?: string; db?: unknown } = {};
        // Snapshot after the writer, right before the resolve, by racing the
        // same interleaving and capturing state inside the barrier window.
        const readDone = new Barrier();
        const writeDone = new Barrier();
        const caller = (async () => {
          const list = parsed(await dispatchToolCall(engine(), 'takes_list', { page_slug: slug, active: true }, LOCAL));
          const row = list.find((r: { row_num: number }) => r.row_num === 1);
          readDone.open();
          await writeDone.wait();
          before.md = readMd(slug);
          before.db = await dbRow(slug, 1);
          return dispatchToolCall(engine(), 'takes_resolve', {
            slug, row_num: 1, quality: 'correct',
            expected_claim: row.claim, expected_holder: row.holder, expected_source: row.source ?? '',
          }, LOCAL);
        })();
        const writer = (async () => {
          await readDone.wait();
          await dispatchToolCall(engine(), 'takes_update', { slug, row_num: 1, source: 'restated by a later note' }, LOCAL);
          writeDone.open();
        })();
        const [res] = await Promise.all([caller, writer]);
        expect(res.isError).toBe(true);
        const body = parsed(res);
        expect(body.error).toBe('row_identity_mismatch');
        expect(body.detail).toBe('row_identity_mismatch');
        expect(body.message).toContain('source differ');
        expect(body.message).not.toContain('restated'); // field names only, never values
        expect(readMd(slug)).toBe(before.md!);
        expect(await dbRow(slug, 1)).toEqual(before.db as never);
        expect((await dbRow(slug, 1)).resolved_at).toBeNull();
      });

      test('a native fence rewrite that puts a DIFFERENT claim at row N: unguarded resolves the wrong call, guarded refuses', async () => {
        const guarded = await seedPage([{ claim: 'Widget-co closes a seed round', source: 'call notes' }]);
        const unguarded = await seedPage([{ claim: 'Widget-co closes a seed round', source: 'call notes' }]);
        for (const [slug, withExp] of [[unguarded, false], [guarded, true]] as const) {
          const readDone = new Barrier();
          const writeDone = new Barrier();
          const caller = (async () => {
            const list = parsed(await dispatchToolCall(engine(), 'takes_list', { page_slug: slug }, LOCAL));
            const row = list.find((r: { row_num: number }) => r.row_num === 1);
            readDone.open();
            await writeDone.wait();
            return dispatchToolCall(engine(), 'takes_resolve', {
              slug, row_num: 1, quality: 'incorrect',
              ...(withExp ? { expected_claim: row.claim, expected_holder: row.holder, expected_source: row.source ?? '' } : {}),
            }, LOCAL);
          })();
          const writer = (async () => {
            await readDone.wait();
            await rewriteRowClaim(slug, 1, 'Alice-example joins acme-example');
            writeDone.open();
          })();
          const mdAfterWriter = await (async () => { await writeDone.wait(); return readMd(slug); })();
          const [res] = await Promise.all([caller, writer]);
          const row = parseTakesFence(readMd(slug)).takes[0];
          expect(row.claim).toBe('Alice-example joins acme-example');
          if (!withExp) {
            expect(res.isError ?? false).toBe(false);
            expect(row.resolvedQuality).toBe('incorrect'); // wrong call resolved, irreversibly
          } else {
            expect(parsed(res).error).toBe('row_identity_mismatch');
            expect(parsed(res).message).toContain('claim differ');
            expect(readMd(slug)).toBe(mdAfterWriter);
            const db = await dbRow(slug, 1);
            expect(db.claim).toBe('Alice-example joins acme-example');
            expect(db.resolved_at).toBeNull();
          }
        }
      });
    });

    // -------------------------------------------------------- canonical flow
    describe('canonical compare + normal flow', () => {
      test('matching expectation → md + mirror resolved; second call → already_resolved', async () => {
        const slug = await seedPage([{ claim: 'Fund-a backs widget-co', holder: 'world', source: 'memo' }]);
        const params = { slug, row_num: 1, quality: 'correct', expected_claim: 'Fund-a backs widget-co', expected_holder: 'world', expected_source: 'memo' };
        const res = await dispatchToolCall(engine(), 'takes_resolve', params, LOCAL);
        expect(res.isError ?? false).toBe(false);
        expect(parsed(res).mirror_warning).toBeUndefined();
        expect(parseTakesFence(readMd(slug)).takes[0].resolvedQuality).toBe('correct');
        expect((await dbRow(slug, 1)).resolved_quality).toBe('correct');
        const again = parsed(await dispatchToolCall(engine(), 'takes_resolve', params, LOCAL));
        expect(again.error).toBe('invalid_params');
        expect(again.message).toContain('already resolved');
      });

      test('expected_source "" matches a row with no source cell (and a null-source mirror row)', async () => {
        const slug = await seedPage([{ claim: 'No-source claim holds' }]);
        const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'partial', expected_claim: 'No-source claim holds', expected_holder: 'world', expected_source: '',
        }, LOCAL));
        expect(res.error).toBeUndefined();
        expect(res.mirror_warning).toBeUndefined();
        expect((await dbRow(slug, 1)).resolved_quality).toBe('partial');
      });

      test('a non-empty expected_source does NOT match a row with no source', async () => {
        const slug = await seedPage([{ claim: 'No-source claim holds' }]);
        const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'partial', expected_claim: 'No-source claim holds', expected_holder: 'world', expected_source: 'memo',
        }, LOCAL));
        expect(res.error).toBe('row_identity_mismatch');
      });

      test('holder mismatch is reported', async () => {
        const slug = await seedPage([{ claim: 'Shared view', holder: 'brain' }]);
        const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'correct', expected_claim: 'Shared view', expected_holder: 'world', expected_source: '',
        }, LOCAL));
        expect(res.error).toBe('row_identity_mismatch');
        expect(res.message).toContain('holder differ');
      });

      test('identity compare runs BEFORE already_resolved: a different, resolved call at the row reports mismatch', async () => {
        const slug = await seedPage([{ claim: 'Call B (already graded)' }]);
        await dispatchToolCall(engine(), 'takes_resolve', { slug, row_num: 1, quality: 'incorrect' }, LOCAL);
        const md = readMd(slug);
        const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'correct', expected_claim: 'Call A', expected_holder: 'world', expected_source: '',
        }, LOCAL));
        expect(res.error).toBe('row_identity_mismatch');
        expect(readMd(slug)).toBe(md);
      });

      test('identity compare runs BEFORE row_inactive; a matching expectation on a superseded row → row_inactive', async () => {
        const slug = await seedPage([{ claim: 'Original call' }]);
        await dispatchToolCall(engine(), 'takes_supersede', { slug, row_num: 1, claim: 'Revised call' }, LOCAL);
        const mismatch = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'correct', expected_claim: 'Some other call', expected_holder: 'world', expected_source: '',
        }, LOCAL));
        expect(mismatch.error).toBe('row_identity_mismatch');
        const row = parseTakesFence(readMd(slug)).takes.find(t => t.rowNum === 1)!;
        const inactive = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'correct', expected_claim: row.claim, expected_holder: row.holder, expected_source: row.source ?? '',
        }, LOCAL));
        expect(inactive.error).toBe('invalid_params');
        expect(inactive.message).toContain('superseded');
      });

      test('no expectation keeps the historical address-only behavior', async () => {
        const slug = await seedPage([{ claim: 'Plain resolve' }]);
        const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', { slug, row_num: 1, quality: 'correct' }, LOCAL));
        expect(res.quality).toBe('correct');
        expect((await dbRow(slug, 1)).resolved_quality).toBe('correct');
      });
    });

    // --------------------------------------------------------------- mirror
    describe('DB mirror: atomic identity-checked resolve', () => {
      test('engine.resolveTake: mismatch → TAKE_ROW_IDENTITY_MISMATCH and the row is untouched', async () => {
        const slug = await seedPage([{ claim: 'Engine-level call', source: 'memo' }]);
        const pid = await pageIdOf(slug);
        const before = await dbRow(slug, 1);
        await expect(engine().resolveTake(pid, 1, {
          quality: 'correct', resolvedBy: 'world',
          expected: { claim: 'A different call', holder: 'world', source: 'memo' },
        })).rejects.toThrow('TAKE_ROW_IDENTITY_MISMATCH');
        await expect(engine().resolveTake(pid, 1, {
          quality: 'correct', resolvedBy: 'world',
          expected: { claim: 'Engine-level call', holder: 'world', source: null },
        })).rejects.toThrow('TAKE_ROW_IDENTITY_MISMATCH');
        expect(await dbRow(slug, 1)).toEqual(before);
      });

      test('engine.resolveTake: match → resolved; again → TAKE_ALREADY_RESOLVED; missing row → TAKE_ROW_NOT_FOUND', async () => {
        const slug = await seedPage([{ claim: 'Engine-level call' }]);
        const pid = await pageIdOf(slug);
        const exp = { claim: 'Engine-level call', holder: 'world', source: '' };
        await engine().resolveTake(pid, 1, { quality: 'incorrect', resolvedBy: 'world', expected: exp });
        const row = await dbRow(slug, 1);
        expect(row.resolved_quality).toBe('incorrect');
        expect(row.resolved_by).toBe('world');
        await expect(engine().resolveTake(pid, 1, { quality: 'correct', resolvedBy: 'world', expected: exp }))
          .rejects.toThrow('TAKE_ALREADY_RESOLVED');
        await expect(engine().resolveTake(pid, 99, { quality: 'correct', resolvedBy: 'world', expected: exp }))
          .rejects.toThrow('TAKE_ROW_NOT_FOUND');
      });

      test('engine: stored source "" and expected null are equivalent ("no source")', async () => {
        const slug = await seedPage([{ claim: 'Empty-string source row' }]);
        const pid = await pageIdOf(slug);
        await engine().executeRaw(`UPDATE takes SET source = '' WHERE page_id = $1 AND row_num = 1`, [pid]);
        await engine().resolveTake(pid, 1, {
          quality: 'correct', resolvedBy: 'world',
          expected: { claim: 'Empty-string source row', holder: 'world', source: null },
        });
        expect((await dbRow(slug, 1)).resolved_quality).toBe('correct');
      });

      test('mirror row holds another call → md resolved, mirror untouched, mirror_warning surfaced', async () => {
        const slug = await seedPage([{ claim: 'Canonical call', source: 'memo' }]);
        const pid = await pageIdOf(slug);
        // DB drifted: the mirror row at this address holds a different call.
        await engine().executeRaw(`UPDATE takes SET claim = 'Drifted other call' WHERE page_id = $1 AND row_num = 1`, [pid]);
        const before = await dbRow(slug, 1);
        const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'correct', expected_claim: 'Canonical call', expected_holder: 'world', expected_source: 'memo',
        }, LOCAL));
        expect(res.error).toBeUndefined();
        expect(res.mirror_warning).toContain('TAKE_ROW_IDENTITY_MISMATCH');
        expect(parseTakesFence(readMd(slug)).takes[0].resolvedQuality).toBe('correct');
        expect(await dbRow(slug, 1)).toEqual(before);
      });

      test('missing mirror row → self-heal inserts the md row and resolves it', async () => {
        const slug = await seedPage([{ claim: 'Heal me', source: 'memo' }]);
        const pid = await pageIdOf(slug);
        await engine().executeRaw(`DELETE FROM takes WHERE page_id = $1 AND row_num = 1`, [pid]);
        const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'correct', expected_claim: 'Heal me', expected_holder: 'world', expected_source: 'memo',
        }, LOCAL));
        expect(res.mirror_warning).toBeUndefined();
        const db = await dbRow(slug, 1);
        expect(db.claim).toBe('Heal me');
        expect(db.resolved_quality).toBe('correct');
      });

      test('self-heal never overwrites or resolves a row that appears concurrently holding another call', async () => {
        const slug = await seedPage([{ claim: 'Heal me', source: 'memo' }]);
        const pid = await pageIdOf(slug);
        await engine().executeRaw(`DELETE FROM takes WHERE page_id = $1 AND row_num = 1`, [pid]);
        // Engine seam: a concurrent writer lands a DIFFERENT call at the
        // address between the NOT_FOUND and the self-heal insert.
        const real = engine();
        let interleaved = false;
        const racing = new Proxy(real, {
          get(t, prop, recv) {
            if (prop === 'addTakesBatch') {
              return async (rows: TakeBatchInput[], opts?: { onConflict?: 'update' | 'ignore' }) => {
                if (!interleaved) {
                  interleaved = true;
                  await t.addTakesBatch([{ ...rows[0], claim: 'Concurrent other call' }]);
                }
                return t.addTakesBatch(rows, opts);
              };
            }
            const v = Reflect.get(t, prop, recv);
            return typeof v === 'function' ? v.bind(t) : v;
          },
        }) as BrainEngine;
        const out = await resolveTakeOnPage(
          { engine: racing, slug, brainDir: repo, sourceId: 'default', allowList: null, lockTimeoutMs: 2000 },
          1,
          { quality: 'correct', resolvedBy: 'world', expected: { claim: 'Heal me', holder: 'world', source: 'memo' } },
        );
        expect(interleaved).toBe(true);
        expect(out.mirror.mirror_warning).toContain('TAKE_ROW_IDENTITY_MISMATCH');
        const db = await dbRow(slug, 1);
        expect(db.claim).toBe('Concurrent other call');
        expect(db.resolved_at).toBeNull();
        expect(parseTakesFence(readMd(slug)).takes[0].resolvedQuality).toBe('correct');
      });

      test('addTakesBatch onConflict ignore: inserts absent rows only, leaves existing rows untouched', async () => {
        const slug = await seedPage([{ claim: 'Existing row' }]);
        const pid = await pageIdOf(slug);
        const base = { page_id: pid, kind: 'bet' as const, holder: 'world', weight: 0.5, active: true, superseded_by: null };
        const n = await engine().addTakesBatch(
          [{ ...base, row_num: 1, claim: 'Overwrite attempt' }, { ...base, row_num: 2, claim: 'New row' }],
          { onConflict: 'ignore' },
        );
        expect(n).toBe(1);
        expect((await dbRow(slug, 1)).claim).toBe('Existing row');
        expect((await dbRow(slug, 2)).claim).toBe('New row');
      });
    });

    // ------------------------------------------------------------- op layer
    describe('op layer', () => {
      test('claim/holder must come together; source alone is refused; empty claim refused; nothing written', async () => {
        const slug = await seedPage([{ claim: 'Op call' }]);
        const md = readMd(slug);
        for (const partial of [
          { expected_claim: 'Op call' },
          { expected_holder: 'world' },
          { expected_claim: 'Op call', expected_source: 'memo' },
          { expected_source: 'memo' },
        ]) {
          const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', { slug, row_num: 1, quality: 'correct', ...partial }, LOCAL));
          expect(res.error).toBe('invalid_params');
          expect(res.message).toContain('missing');
        }
        // expected_* are presenceSignificant: dispatch keeps the '' so the op
        // sees an explicitly empty claim and refuses it.
        const empty = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'correct', expected_claim: '', expected_holder: 'world',
        }, LOCAL));
        expect(empty.error).toBe('invalid_params');
        expect(readMd(slug)).toBe(md);
      });

      test('omitted expected_source = "no source": matches a source-less row, mismatches a row that has one', async () => {
        const bare = await seedPage([{ claim: 'Bare call' }]);
        const ok = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug: bare, row_num: 1, quality: 'correct', expected_claim: 'Bare call', expected_holder: 'world',
        }, LOCAL));
        expect(ok.error).toBeUndefined();
        expect((await dbRow(bare, 1)).resolved_quality).toBe('correct');
        const sourced = await seedPage([{ claim: 'Sourced call', source: 'memo' }]);
        const md = readMd(sourced);
        const miss = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug: sourced, row_num: 1, quality: 'correct', expected_claim: 'Sourced call', expected_holder: 'world',
        }, LOCAL));
        expect(miss.error).toBe('row_identity_mismatch');
        expect(readMd(sourced)).toBe(md);
      });

      test('non-string expectation values are refused', async () => {
        const slug = await seedPage([{ claim: 'Op call' }]);
        const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'correct', expected_claim: 42, expected_holder: 'world',
        }, LOCAL));
        expect(res.error).toBe('invalid_params');
      });

      test('dry_run echoes the expectation and writes nothing', async () => {
        const slug = await seedPage([{ claim: 'Op call' }]);
        const md = readMd(slug);
        const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'correct', dry_run: true,
          expected_claim: 'Op call', expected_holder: 'world', expected_source: '',
        }, LOCAL));
        expect(res.dry_run).toBe(true);
        expect(res.expected).toEqual({ claim: 'Op call', holder: 'world', source: '' });
        expect(readMd(slug)).toBe(md);
      });

      test('remote: resolved_by stays server-stamped with an expectation', async () => {
        const slug = await seedPage([{ claim: 'Remote call', holder: 'world' }]);
        const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'correct', resolved_by: 'people/spoofed-example',
          expected_claim: 'Remote call', expected_holder: 'world', expected_source: '',
        }, STDIO_WORLD));
        expect(res.resolved_by).toBe('mcp:stdio');
        expect((await dbRow(slug, 1)).resolved_by).toBe('mcp:stdio');
      });

      test('remote: a holder-fenced row presents as not_found even with a correct expectation (no leak)', async () => {
        const slug = await seedPage([{ claim: 'Private call', holder: 'people/alice-example' }]);
        const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'correct',
          expected_claim: 'Private call', expected_holder: 'people/alice-example', expected_source: '',
        }, STDIO_WORLD));
        expect(res.error).toBe('not_found');
      });

      test('core: TakesWriteError row_identity_mismatch carries no row content', async () => {
        const slug = await seedPage([{ claim: 'Secret-ish wording', source: 'memo' }]);
        try {
          await resolveTakeOnPage(
            { engine: engine(), slug, brainDir: repo, sourceId: 'default', allowList: null },
            1,
            { quality: 'correct', resolvedBy: 'world', expected: { claim: 'Other', holder: 'world', source: 'memo' } },
          );
          throw new Error('expected a refusal');
        } catch (err) {
          expect(err).toBeInstanceOf(TakesWriteError);
          expect((err as TakesWriteError).code).toBe('row_identity_mismatch');
          expect((err as Error).message).not.toContain('Secret-ish');
        }
      });
    });

    // ------------------------------------------------- review round 1 (F1–F3)
    describe('F1: an empty expectation never disables the guard', () => {
      test('dispatch normalization keeps "" / null on expected_* (and still drops them elsewhere)', () => {
        const op = operationsByName.takes_resolve;
        const out = normalizeOptionalParams(op, {
          slug: 's', row_num: 1, quality: 'correct', evidence: '', unit: null,
          expected_claim: '', expected_holder: null, expected_source: '',
        });
        expect('evidence' in out).toBe(false);
        expect('unit' in out).toBe(false);
        expect(out.expected_claim).toBe('');
        expect(out.expected_holder).toBeNull();
        expect(out.expected_source).toBe('');
      });

      test('through MCP dispatch: every empty/blank/null expectation shape → invalid_params; md + mirror untouched', async () => {
        const slug = await seedPage([{ claim: 'Guarded call', source: 'memo' }]);
        const md = readMd(slug);
        const db = await dbRow(slug, 1);
        for (const shape of [
          { expected_claim: '', expected_holder: '', expected_source: '' },
          { expected_claim: '', expected_holder: '' },
          { expected_claim: null, expected_holder: null },
          { expected_claim: null, expected_holder: null, expected_source: null },
          { expected_source: '' },
          { expected_source: null },
          { expected_claim: '   ', expected_holder: 'world' },
          { expected_claim: 'Guarded call', expected_holder: ' \t ' },
          { expected_claim: 'Guarded call', expected_holder: '' },
        ]) {
          const res = await dispatchToolCall(engine(), 'takes_resolve', { slug, row_num: 1, quality: 'correct', ...shape }, LOCAL);
          expect(res.isError).toBe(true);
          expect(parsed(res).error).toBe('invalid_params');
        }
        expect(readMd(slug)).toBe(md);
        expect(await dbRow(slug, 1)).toEqual(db);
        expect(parseTakesFence(readMd(slug)).takes[0].resolvedAt).toBeUndefined();
      });

      test('direct in-process handler call (no dispatch normalization) refuses the same empty expectation', async () => {
        const slug = await seedPage([{ claim: 'Guarded call' }]);
        const md = readMd(slug);
        await expect(handleToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'correct', expected_claim: '', expected_holder: '', expected_source: '',
        }, { sourceId: 'default' })).rejects.toThrow(/non-empty/);
        expect(readMd(slug)).toBe(md);
        expect((await dbRow(slug, 1)).resolved_at).toBeNull();
      });

      test('expected_source null / "" with a valid claim + holder still means "no source cell"', async () => {
        for (const src of [null, '', '  ']) {
          const slug = await seedPage([{ claim: 'Bare call' }]);
          const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
            slug, row_num: 1, quality: 'correct', expected_claim: 'Bare call', expected_holder: 'world', expected_source: src,
          }, LOCAL));
          expect(res.error).toBeUndefined();
          expect(res.mirror_warning).toBeUndefined();
          expect((await dbRow(slug, 1)).resolved_quality).toBe('correct');
        }
      });

      test('core: a blank expectation is refused before any lock or write', async () => {
        const slug = await seedPage([{ claim: 'Guarded call' }]);
        const md = readMd(slug);
        await expect(resolveTakeOnPage(
          { engine: engine(), slug, brainDir: repo, sourceId: 'default', allowList: null },
          1,
          { quality: 'correct', resolvedBy: 'world', expected: { claim: '  ', holder: 'world', source: null } },
        )).rejects.toThrow(TakesWriteError);
        expect(readMd(slug)).toBe(md);
      });
    });

    describe('F2: storage sanitization never makes a different mirror identity match', () => {
      const collisions = [
        { what: 'claim NUL', stored: { claim: 'AB', source: 'memo' }, expected: { claim: 'A\u0000B', source: 'memo' } },
        { what: 'claim lone surrogate', stored: { claim: 'Grade \uD800', source: 'memo' }, expected: { claim: 'Grade \uD800', source: 'memo' } },
        { what: 'source NUL', stored: { claim: 'Same call', source: 'memo' }, expected: { claim: 'Same call', source: 'me\u0000mo' } },
        { what: 'source lone surrogate', stored: { claim: 'Same call', source: 'memo \uDC00' }, expected: { claim: 'Same call', source: 'memo \uDC00' } },
      ];

      for (const c of collisions) {
        test(`engine.resolveTake (${c.what}) → TAKE_ROW_IDENTITY_MISMATCH, row untouched`, async () => {
          // addTakesBatch sanitizes on insert, so the stored row is the
          // many-to-one image of the expectation.
          const slug = await seedPage([c.stored]);
          const pid = await pageIdOf(slug);
          const before = await dbRow(slug, 1);
          await expect(engine().resolveTake(pid, 1, {
            quality: 'correct', resolvedBy: 'world',
            expected: { claim: c.expected.claim, holder: 'world', source: c.expected.source },
          })).rejects.toThrow('TAKE_ROW_IDENTITY_MISMATCH');
          expect(await dbRow(slug, 1)).toEqual(before);
        });
      }

      test('engine: holder carrying NUL → TAKE_ROW_IDENTITY_MISMATCH, no query error', async () => {
        const slug = await seedPage([{ claim: 'Holder call' }]);
        const pid = await pageIdOf(slug);
        await expect(engine().resolveTake(pid, 1, {
          quality: 'correct', resolvedBy: 'world', expected: { claim: 'Holder call', holder: 'wor\u0000ld', source: null },
        })).rejects.toThrow('TAKE_ROW_IDENTITY_MISMATCH');
        expect((await dbRow(slug, 1)).resolved_at).toBeNull();
      });

      for (const field of ['claim', 'source'] as const) {
        test(`md path: fence ${field} carries NUL, mirror holds the sanitized image → md resolved, mirror untouched, mirror_warning`, async () => {
          const raw = field === 'claim'
            ? { claim: 'Fund-b \u0000backs acme-example', source: 'memo' }
            : { claim: 'Fund-b backs acme-example', source: 'me\u0000mo' };
          const slug = await seedPage([raw]); // md keeps the NUL; addTakesBatch stores it stripped
          const fenceRow = parseTakesFence(readMd(slug)).takes[0];
          expect(fenceRow[field]).toBe(raw[field]);
          const before = await dbRow(slug, 1);
          expect(before[field]).toBe(raw[field].replace('\u0000', ''));
          const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
            slug, row_num: 1, quality: 'correct',
            expected_claim: raw.claim, expected_holder: 'world', expected_source: raw.source,
          }, LOCAL));
          expect(res.error).toBeUndefined();
          expect(res.mirror_warning).toContain('TAKE_ROW_IDENTITY_MISMATCH');
          expect(parseTakesFence(readMd(slug)).takes[0].resolvedQuality).toBe('correct');
          expect(await dbRow(slug, 1)).toEqual(before);
        });
      }
    });

    describe('F3: one identity rule — the parsed fence row, compared trimmed', () => {
      test('takes_add (padded claim) → takes_list → guarded takes_resolve: md + mirror resolved, no warning', async () => {
        const slug = await seedPage([{ claim: 'Seed row' }]);
        const added = parsed(await dispatchToolCall(engine(), 'takes_add', {
          slug, claim: '  Padded claim  ', kind: 'bet', holder: 'world', source: '  padded memo ',
        }, LOCAL));
        expect(added.error).toBeUndefined();
        const rowNum = Number(added.row_num);
        const list = parsed(await dispatchToolCall(engine(), 'takes_list', { page_slug: slug }, LOCAL));
        const row = (list as Array<{ row_num: number; claim: string; holder: string; source: string | null }>)
          .find(r => r.row_num === rowNum)!;
        // The canonical fence row is trimmed, whatever the mirror shows.
        const fenceRow = parseTakesFence(readMd(slug)).takes.find(t => t.rowNum === rowNum)!;
        expect(fenceRow.claim).toBe('Padded claim');
        expect(row.claim.trim()).toBe('Padded claim');
        const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: rowNum, quality: 'correct',
          expected_claim: row.claim, expected_holder: row.holder, expected_source: row.source ?? '',
        }, LOCAL));
        expect(res.error).toBeUndefined();
        expect(res.mirror_warning).toBeUndefined();
        expect(parseTakesFence(readMd(slug)).takes.find(t => t.rowNum === rowNum)!.resolvedQuality).toBe('correct');
        expect((await dbRow(slug, rowNum)).resolved_quality).toBe('correct');
      });

      test('the trimmed expectation passes the md compare AND the padded mirror row (no warning)', async () => {
        const slug = await seedPage([{ claim: 'Canonical call', source: 'memo' }]);
        const pid = await pageIdOf(slug);
        // Existing mirror row padded with every whitespace class JS trim strips.
        await engine().executeRaw(
          `UPDATE takes SET claim = $2, holder = $3, source = $4 WHERE page_id = $1 AND row_num = 1`,
          [pid, '  Canonical call　', ' world ', '\tmemo﻿ '],
        );
        const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'partial', expected_claim: 'Canonical call', expected_holder: 'world', expected_source: 'memo',
        }, LOCAL));
        expect(res.error).toBeUndefined();
        expect(res.mirror_warning).toBeUndefined();
        expect((await dbRow(slug, 1)).resolved_quality).toBe('partial');
      });

      test('a padded expectation matches its unpadded fence row', async () => {
        const slug = await seedPage([{ claim: 'Fund-c backs widget-co', source: 'memo' }]);
        const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
          slug, row_num: 1, quality: 'correct',
          expected_claim: '  Fund-c backs widget-co ', expected_holder: ' world', expected_source: 'memo  ',
        }, LOCAL));
        expect(res.error).toBeUndefined();
        expect(res.mirror_warning).toBeUndefined();
        expect((await dbRow(slug, 1)).resolved_quality).toBe('correct');
      });

      test('equality is not broadened beyond trim: inner whitespace and case still mismatch (md and mirror)', async () => {
        const slug = await seedPage([{ claim: 'Canonical call', source: 'memo' }]);
        const md = readMd(slug);
        for (const claim of ['Canonical  call', 'canonical call']) {
          const res = parsed(await dispatchToolCall(engine(), 'takes_resolve', {
            slug, row_num: 1, quality: 'correct', expected_claim: claim, expected_holder: 'world', expected_source: 'memo',
          }, LOCAL));
          expect(res.error).toBe('row_identity_mismatch');
        }
        expect(readMd(slug)).toBe(md);
        const pid = await pageIdOf(slug);
        for (const claim of ['Canonical  call', 'canonical call']) {
          await expect(engine().resolveTake(pid, 1, {
            quality: 'correct', resolvedBy: 'world', expected: { claim, holder: 'world', source: 'memo' },
          })).rejects.toThrow('TAKE_ROW_IDENTITY_MISMATCH');
        }
        expect((await dbRow(slug, 1)).resolved_at).toBeNull();
      });

      test('SQL btrim with IDENTITY_TRIM_CHARS strips exactly what JS trim strips', async () => {
        // Every char JS trim strips, plus near-misses it keeps (U+180E, U+200B, NUL-free).
        const probes = [...IDENTITY_TRIM_CHARS, '᠎', '​', 'x', '~', '|'];
        for (const ch of probes) {
          const v = `${ch}a${ch}`;
          const rows = await engine().executeRaw<{ t: string }>(`SELECT btrim($1::text, $2::text) AS t`, [v, IDENTITY_TRIM_CHARS]);
          expect(rows[0].t).toBe(v.trim());
        }
      });
    });
  });
}
