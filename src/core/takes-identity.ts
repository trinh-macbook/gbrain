/**
 * The ONE identity rule for an identity-checked takes resolve, shared by the
 * canonical fence compare (takes-write.ts) and both engines' mirror UPDATE so
 * they can never drift apart.
 *
 * A row's identity is its claim/holder/source as the takes-fence PARSER reads
 * them: each cell trimmed with JS `String.prototype.trim` (parseRowCells,
 * parseTakesFence), the strikethrough markup and `\|` escapes already decoded,
 * and an empty source cell meaning "no source". `takes_list` shows those
 * decoded values. An expectation is therefore normalized only by that same
 * trim; nothing that the parser itself does not treat as identical is folded
 * together.
 *
 * Mirror side: some writers store untrimmed text (e.g. takes_add stores the
 * caller's claim verbatim in the DB while the fence parses it trimmed), so
 * the mirror compares `btrim(column, IDENTITY_TRIM_CHARS)` — exactly the
 * character set JS trim removes — against the trimmed expectation.
 *
 * Storage sanitization (sanitizeForJsonb: NUL dropped, lone surrogates
 * replaced) is many-to-one, so a value it would change can never be compared
 * by its transformed form: `mirrorIdentityValues` returns null and the
 * resolve fails closed (TAKE_ROW_IDENTITY_MISMATCH, nothing written).
 */
import { sanitizeForJsonb } from './batch-rows.ts';
import { GBrainError } from './types.ts';
import type { TakeRowIdentity } from './takes-row-types.ts';

/**
 * Every BMP code unit JS `trim()` strips (WhiteSpace + LineTerminator; all of
 * them are BMP). Derived from the runtime instead of hand-listed so the SQL
 * `btrim` set is exactly the parser's trim set. Bound as a parameter, never
 * interpolated into SQL.
 */
export const IDENTITY_TRIM_CHARS: string = (() => {
  let out = '';
  for (let c = 1; c <= 0xffff; c++) {
    if (c >= 0xd800 && c <= 0xdfff) continue; // surrogate halves are never whitespace
    const ch = String.fromCharCode(c);
    if (ch.trim() === '') out += ch;
  }
  return out;
})();

/**
 * The mirror compare values for an expectation: trimmed like the parser,
 * source '' for "no source" (compared as COALESCE(btrim(source), '')).
 * Returns null when storage sanitization would change any field — such an
 * expectation cannot be matched without risking a different row, so the
 * caller fails closed.
 */
export function mirrorIdentityValues(expected: TakeRowIdentity): { claim: string; holder: string; source: string } | null {
  const claim = expected.claim.trim();
  const holder = expected.holder.trim();
  const source = expected.source == null ? '' : expected.source.trim();
  for (const v of [claim, holder, source]) {
    if (sanitizeForJsonb(v) !== v) return null;
  }
  return { claim, holder, source };
}

/** The engines' shared refusal for an identity-checked resolve (nothing written). */
export function identityMismatchError(pageId: number, rowNum: number): GBrainError {
  return new GBrainError(
    'TAKE_ROW_IDENTITY_MISMATCH',
    `take ${pageId}#${rowNum} does not hold the expected claim/holder/source; nothing was resolved`,
    're-read the row and retry with its current identity',
  );
}
