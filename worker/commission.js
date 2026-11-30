/**
 * commission.js — the engine's commission rule, ported (Matt, 2026-11-30 — E-05 /
 * E-13; it replaces the 2026-10-19 "redact the figure nearest the keyword" rule).
 * SHARED: worker/worker.js imports it for a service token's pending events (T-01),
 * and tools/money-gate.mjs imports it to hold a real snapshot to the same rule.
 * One copy here, so the two cannot drift.
 *
 * THE SOURCE OF TRUTH is the engine — wss_service.py `_COMM`, `_BRK`,
 * `says_commission`, `strip_commission` (and dashboard_builder.py
 * `commission_sweep`, which walks every shipped string and free-text key through
 * them). When the engine's rule changes, change this file in the same pass;
 * tools/selftest-commission.mjs pins the contract table and a fixture of the
 * engine's own answers (tools/fixtures/commission-cases.json).
 *
 * The rule: A SENTENCE THAT SAYS COMMISSION DOES NOT SHIP. In any free-text
 * string, every sentence holding the keyword (commission, commissions, comm,
 * comms, comm.) becomes "[comm]", whole; no figure is parsed and nothing else in
 * the string changes. A sentence ends at . ; ! ? followed by whitespace or the
 * end — never at a line break, a decimal ("2.0"), or the dot of the short form
 * ("comm.", "comms." — Matt 2026-11-30; "commission." does end one). Leading
 * whitespace before the sentence stays. No keyword → the string, byte-identical.
 *
 * hasCommissionFigure (the 2026-10-19 detector — a money figure near the word)
 * is kept unchanged: the engine uses it only to decide whether to WARN, and
 * tools/money-gate.mjs asserts no shipped string carries one.
 *
 * Porting notes (Python `re` → JS), so this matches the engine character for
 * character, not just on ASCII:
 *   - Python's `\b` / `\w` are Unicode in a str pattern; JS's are ASCII. Every
 *     `\b` here sits next to a known word character, so it becomes a lookaround
 *     on W = [\p{L}\p{N}_] (Python's \w: letters, numerics, underscore).
 *   - Python's `\d` is Unicode Nd → `\p{Nd}` (the `u` flag).
 *   - Python's `\s` is not JS's (Python adds \x1c-\x1f and \x85, JS adds
 *     ﻿) → PYS, the exact Python set, in the sentence rule.
 *   - Python's `.` (no DOTALL) refuses only "\n"; JS's also refuses \r, U+2028,
 *     U+2029 → `[^\n]` (the figure detector's gap).
 */

const W = String.raw`[\p{L}\p{N}_]`;
const D = String.raw`\p{Nd}`;
const NB = `(?<!${W})`;   // `\b` before a word character
const NA = `(?!${W})`;    // `\b` after a word character
/** Python's `\s` for a str pattern, exactly (checked against every code point). */
const PYS = String.raw`[\t\n\v\f\r \x1c-\x1f\x85\xa0  -     　]`;

/** _COMM = r"\bcomm(?:ission|issions|s)?\b\.?" */
export const COMM = `${NB}comm(?:ission|issions|s)?${NA}\\.?`;
/** _FIG = r"(?:\$|\bUSD\s?)\s?\d[\d,]*(?:\.\d+)?(?:\s?[kK]\b)?|\b\d+(?:\.\d+)?\s?(?:%|percent\b)" */
export const FIG = `(?:\\$|${NB}USD\\s?)\\s?${D}[${D},]*(?:\\.${D}+)?(?:\\s?[kK]${NA})?|${NB}${D}+(?:\\.${D}+)?\\s?(?:%|percent${NA})`;
/** _BRK = r"[.;!?](?=\s|$)" — as the figure detector has always read it. */
export const BRK = String.raw`[.;!?](?=\s|$)`;
/** _GAP = rf"(?:(?!{_FIG})(?!{_BRK}).){{0,60}}?" */
export const GAP = `(?:(?!${FIG})(?!${BRK})[^\\n]){0,60}?`;
/** _NEAR_RX — f1: figure then keyword · f2: keyword then figure · f3: keyword then a bare number. */
const NEAR = `(${FIG})${GAP}${COMM}|${COMM}${GAP}(${FIG})|${COMM}\\s*(?:of|is|=|≈|~|:)?\\s*(${D}[${D},]*(?:\\.${D}+)?(?:\\s?[kK]${NA})?)`;
const NEAR_TEST = new RegExp(NEAR, 'iu');

const COMM_TEST = new RegExp(COMM, 'iu');
const COMM_ALL = () => new RegExp(COMM, 'giu');
const BRK_ALL = () => new RegExp(`[.;!?](?=${PYS}|$)`, 'gu');    // _BRK_RX
const LEAD_WS = new RegExp(`^${PYS}*`, 'u');                      // _LEAD_WS
const SHORT = /^comms?\.$/iu;                                     // _SHORT_RX — the abbreviation's dot is the keyword's

const str = (text) => String(text == null ? '' : text);

/** has_commission_figure(text) — the warning's test; unchanged. */
export function hasCommissionFigure(text) {
  return NEAR_TEST.test(str(text));
}

/** says_commission(text) — the keyword is there; the sentence it sits in will not ship. */
export function saysCommission(text) {
  return COMM_TEST.test(str(text));
}

/** strip_commission(text): every sentence that says commission becomes "[comm]", whole; everything else passes untouched. */
export function stripCommission(text) {
  const s = str(text);
  const kws = [...s.matchAll(COMM_ALL())].map((m) => [m.index, m.index + m[0].length]);
  if (!kws.length) return s;
  const short = kws.filter(([a, b]) => SHORT.test(s.slice(a, b)));
  const ends = [...s.matchAll(BRK_ALL())]
    .filter((m) => !short.some(([a, b]) => a <= m.index && m.index < b))
    .map((m) => m.index + 1);
  let out = '';
  let start = 0;
  for (const end of [...ends, s.length]) {
    if (kws.some(([a]) => start <= a && a < end)) {
      out += s.slice(start, start + LEAD_WS.exec(s.slice(start, end))[0].length) + '[comm]';
    } else {
      out += s.slice(start, end);
    }
    start = end;
  }
  return out;
}

/** A key that names commission data: potential_commission, commission_rates, committed_commission, comm, comms … */
const COMMISSION_KEY_RE = /commission|(?:^|_)comms?(?:_|$)/i;
export const isCommissionKey = (k) => COMMISSION_KEY_RE.test(String(k));
/** commission_sweep's identifier exemption: a key like this is never rewritten. */
const IDENT_KEY = /^[a-z0-9_]+$/;

/**
 * commission_sweep, on a COPY: every string at any depth through stripCommission;
 * a commission-named key dropped (the Worker's role gate — fails closed, as
 * before); then, as the engine does (E-13), a free-text key that says commission
 * becomes "[comm]" — an identifier key (^[a-z0-9_]+$) is never rewritten, and two
 * keys that land on "[comm]" add when both are numbers, else the first is kept.
 * A dict's `docs` key is skipped, as the engine skips it — doc names are file
 * keys and ship as filed.
 */
export function sweepCommission(v) {
  if (typeof v === 'string') return stripCommission(v);
  if (Array.isArray(v)) return v.map(sweepCommission);
  if (!v || typeof v !== 'object') return v;
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    if (isCommissionKey(k)) continue;
    const val = k === 'docs' ? x : sweepCommission(x);
    const key = !IDENT_KEY.test(k) && saysCommission(k) ? stripCommission(k) : k;
    if (!Object.hasOwn(out, key)) out[key] = val;
    else if (typeof out[key] === 'number' && typeof val === 'number') out[key] += val;
  }
  return out;
}
