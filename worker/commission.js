/**
 * commission.js — the engine's commission rule, ported (Matt, 2026-10-19 / D111;
 * the service line, D128 2026-11-09). SHARED: worker/worker.js imports it for a
 * service token's pending events (T-01), and tools/money-gate.mjs imports it to
 * hold a real snapshot to the same rule. One copy here, so the two cannot drift.
 *
 * THE SOURCE OF TRUTH is the engine — wss_service.py `_COMM`, `_FIG`, `_BRK`,
 * `_GAP`, `_NEAR_RX`, `_redact`, `has_commission_figure`, `strip_commission`
 * (and dashboard_builder.py `commission_sweep`, which walks every shipped
 * string through them). When the engine's regex changes, change this file in
 * the same pass; tools/selftest-commission.mjs pins the engine's own cases.
 *
 * The rule: a typed price ships as typed, to every role. What never reaches a
 * service token in free text is a COMMISSION figure — a money figure ($ / USD,
 * k suffix ok; or N% / N percent) within 60 characters of commission / comm /
 * comm. in the same sentence, or a bare number right after the word
 * ("commission ≈ 1,150"). A sentence break is . ; ! ? followed by whitespace
 * or the end ("2.0" and "Comm." don't break one). Only the figure nearest the
 * keyword becomes "[comm]" — "Committed $11,240 / $437 comm." keeps the deal.
 *
 * Porting notes (Python `re` → JS), so this matches the engine character for
 * character, not just on ASCII:
 *   - Python's `\b` / `\w` are Unicode in a str pattern; JS's are ASCII. Every
 *     `\b` here sits next to a known word character, so it becomes a lookaround
 *     on W = [\p{L}\p{N}_] (Python's \w: letters, numerics, underscore).
 *   - Python's `\d` is Unicode Nd → `\p{Nd}` (the `u` flag).
 *   - Python's `.` (no DOTALL) refuses only "\n"; JS's also refuses \r, U+2028,
 *     U+2029 → `[^\n]`.
 *   - `_redact` reads the named group's span; here f1 always opens a match and
 *     f2 / f3 always close one, so the cut is made from the group's length.
 */

const W = String.raw`[\p{L}\p{N}_]`;
const D = String.raw`\p{Nd}`;
const NB = `(?<!${W})`;   // `\b` before a word character
const NA = `(?!${W})`;    // `\b` after a word character

/** _COMM = r"\bcomm(?:ission|issions|s)?\b\.?" */
export const COMM = `${NB}comm(?:ission|issions|s)?${NA}\\.?`;
/** _FIG = r"(?:\$|\bUSD\s?)\s?\d[\d,]*(?:\.\d+)?(?:\s?[kK]\b)?|\b\d+(?:\.\d+)?\s?(?:%|percent\b)" */
export const FIG = `(?:\\$|${NB}USD\\s?)\\s?${D}[${D},]*(?:\\.${D}+)?(?:\\s?[kK]${NA})?|${NB}${D}+(?:\\.${D}+)?\\s?(?:%|percent${NA})`;
/** _BRK = r"[.;!?](?=\s|$)" */
export const BRK = String.raw`[.;!?](?=\s|$)`;
/** _GAP = rf"(?:(?!{_FIG})(?!{_BRK}).){{0,60}}?" */
export const GAP = `(?:(?!${FIG})(?!${BRK})[^\\n]){0,60}?`;
/** _NEAR_RX — f1: figure then keyword · f2: keyword then figure · f3: keyword then a bare number. */
const NEAR = `(${FIG})${GAP}${COMM}|${COMM}${GAP}(${FIG})|${COMM}\\s*(?:of|is|=|≈|~|:)?\\s*(${D}[${D},]*(?:\\.${D}+)?(?:\\s?[kK]${NA})?)`;

const NEAR_TEST = new RegExp(NEAR, 'iu');
const NEAR_ALL = () => new RegExp(NEAR, 'giu');

/** has_commission_figure(text) */
export function hasCommissionFigure(text) {
  return NEAR_TEST.test(String(text == null ? '' : text));
}

/** strip_commission(text): the figure nearest the keyword becomes "[comm]"; everything else passes untouched. */
export function stripCommission(text) {
  return String(text == null ? '' : text).replace(NEAR_ALL(), (s, f1, f2, f3) => {
    if (f1 !== undefined) return `[comm]${s.slice(f1.length)}`;
    const f = f2 !== undefined ? f2 : f3;
    return f !== undefined ? `${s.slice(0, s.length - f.length)}[comm]` : s;
  });
}

/** A key that names commission data: potential_commission, commission_rates, committed_commission, comm, comms … */
const COMMISSION_KEY_RE = /commission|(?:^|_)comms?(?:_|$)/i;
export const isCommissionKey = (k) => COMMISSION_KEY_RE.test(String(k));

/**
 * commission_sweep, on a COPY: every string at any depth through stripCommission,
 * every commission-named key dropped. A dict's `docs` key is skipped, as the
 * engine skips it — doc names are file keys and ship as filed.
 */
export function sweepCommission(v) {
  if (typeof v === 'string') return stripCommission(v);
  if (Array.isArray(v)) return v.map(sweepCommission);
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (isCommissionKey(k)) continue;
    out[k] = k === 'docs' ? x : sweepCommission(x);
  }
  return out;
}
