/**
 * Shared row-shape types for the takes pipeline (stale rows + embedding
 * writes + resolve identity + batch options), peeled out of engine.ts so the
 * engine classes and their takes delegates stay within the module-size ratchet.
 */
import type { BatchOpts } from './engine.ts';

/** v0.28 stale-takes row (mirrors StaleChunkRow shape). Embedding column intentionally omitted. */
export interface StaleTakeRow {
  take_id: number;
  page_slug: string;
  row_num: number;
  claim: string;
}

/** Vector write for an existing take row. */
export interface TakeEmbeddingInput {
  take_id: number;
  embedding: Float32Array;
}

/**
 * The identity of a take row — which call sits at (page_id, row_num). Used by
 * `TakeResolution.expected`: when set, `resolveTake` is ONE atomic conditional
 * UPDATE (`… WHERE page_id AND row_num AND resolved_at IS NULL AND
 * btrim(claim) AND btrim(holder) AND COALESCE(btrim(source),'') = …`, all
 * values bound). Zero rows updated → classified by a follow-up read: no row →
 * TAKE_ROW_NOT_FOUND; resolved → TAKE_ALREADY_RESOLVED; otherwise
 * TAKE_ROW_IDENTITY_MISMATCH. Nothing is written on any of those. The identity
 * rule is the fence parser's (src/core/takes-identity.ts): values compared
 * trimmed; `source` null and '' both mean "no source cell"; an expectation
 * that storage sanitization would change fails closed (MISMATCH).
 */
export interface TakeRowIdentity {
  claim: string;
  holder: string;
  source: string | null;
}

/**
 * addTakesBatch options. `onConflict: 'ignore'` inserts only rows whose
 * (page_id, row_num) is absent, never touches an existing row, and returns the
 * inserted count (the identity-checked resolve self-heal uses it so a row that
 * appeared concurrently holding another call is never overwritten). Default
 * 'update' = the md→DB reconcile upsert (base columns only).
 */
export interface TakesBatchOpts extends BatchOpts {
  onConflict?: 'update' | 'ignore';
}
