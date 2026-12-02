/* Leads module — schema 5 logic.
 *
 * Pure on purpose: no DOM, no network, no Date parsing of date-only strings.
 * tools/selftest-leads.mjs asserts every rule below.
 *
 * Two things this file exists to keep straight:
 *
 *   1. MONEY IS ABSENT, NOT ZERO. The Worker deletes `potential_commission`
 *      from every lead, `leads_summary.commission_rates` and `scoreboard.money`
 *      before the response leaves the edge for a `service` token — commissions
 *      only (Matt 2026-11-30); the lead `value` reaches every role. So a missing
 *      money field means "you are not shown this", never "$0" — nothing here may
 *      invent a number, and nothing may render a placeholder where money would be.
 *   2. The engine owns the truth. Ages, staleness, medians and percentages all
 *      arrive computed; we sort and lay out. The only client-side arithmetic in
 *      this file is a comparison against a baseline the engine also sent.
 */

import { addDays } from './dates.js';

/* ------------------------------------------------------------------ enums --
 * Fixed lists from the Leads spec §2. `leads_summary` carries the same lists at
 * runtime — prefer those (optionsFrom below) so an engine that adds a source
 * doesn't need a site deploy; these are the fallback and the Worker's copy. */

export const LEAD_STAGES = ['RECEIVED', 'CONTACTED', 'QUOTED', 'DEMO-SCHEDULED', 'DEMO-DONE', 'PO-RECEIVED', 'INVOICED'];
export const LEAD_STATUSES = ['OPEN', 'BACKBURNER', 'WON', 'LOST', 'DEAD', 'SPAM'];   // SPAM (D84): the engine never ships one; tolerated, never drawn · BACKBURNER (D143): parked with a come-back date — not closed
export const LEAD_SOURCES = ['WEB-FORM', 'PAID-SEARCH', 'PHONE', 'EMAIL', 'WALK-IN', 'REFERRAL', 'OUTBOUND', 'SERVICE-UPSELL', 'MACHINIO', 'WEB-CHAT', 'VOICEMAIL'];   // WEB-CHAT: D82 · VOICEMAIL: D123
export const LEAD_INTERESTS = ['SALE-NEW', 'SALE-USED', 'RENTAL', 'SERVICE', 'PARTS'];
export const LOST_REASONS = ['PRICE', 'COMPETITOR', 'NO-BUDGET', 'TIMING', 'OTHER'];
export const LEAD_PRIORITIES = ['HIGH', 'MEDIUM', 'LOW'];
export const ASSIGNEES = ['Kevin', 'Matt'];

/** What the Worker strips for a `service` token when the snapshot doesn't say. */
export const LEAD_MONEY_FIELDS = ['value', 'potential_commission'];

/** The six stages an OPEN lead lives in on the board (DEMO-DONE added D51, 2026-09-09;
 *  PO-RECEIVED added D55, 2026-09-10). INVOICED is a stage a won deal passes through, not
 *  a column — a lead that reaches it is WON.
 *
 *  PO-RECEIVED means the PO is in hand and the order is with the factory: won, but not
 *  invoiceable until a serial lands. It is the last open column for that reason. */
export const BOARD_STAGES = ['RECEIVED', 'CONTACTED', 'QUOTED', 'DEMO-SCHEDULED', 'DEMO-DONE', 'PO-RECEIVED'];

/** The phrase for a null rate/median (§2). Never a dash, never a zero: a zero
 *  would read as "we convert nobody", which is a different and untrue claim. */
export const NO_DATA = 'not enough data';

/* D55: RECEIVED reads as "New Lead" on screen. The KEY stays RECEIVED — every
 * lead file's stage_history, the sweep copy, the streak and stale logic, the
 * Worker enum and the service ticket stage all share that word, so renaming it
 * would be a data migration to fix a caption. This map is the only place the
 * two diverge, which is exactly what it is for. */
export const STAGE_LABEL = {
  RECEIVED: 'New Lead', CONTACTED: 'Contacted', QUOTED: 'Quoted',
  'DEMO-SCHEDULED': 'Demo booked', 'DEMO-DONE': 'Demo done',
  'PO-RECEIVED': 'PO received', INVOICED: 'Invoiced',
};
export const STATUS_LABEL = { OPEN: 'Open', BACKBURNER: 'Backburner', WON: 'Won', LOST: 'Lost', DEAD: 'Dead' };
/** Card-sized source tags — lower case on purpose, they sit under the customer. */
export const SOURCE_LABEL = {
  'WEB-FORM': 'web form', 'PAID-SEARCH': 'paid search', PHONE: 'phone', EMAIL: 'email',
  'WALK-IN': 'walk-in', REFERRAL: 'referral', OUTBOUND: 'outbound',
  'SERVICE-UPSELL': 'service upsell', MACHINIO: 'Machinio', 'WEB-CHAT': 'web chat', VOICEMAIL: 'voicemail',
};
export const INTEREST_LABEL = {
  'SALE-NEW': 'New sale', 'SALE-USED': 'Used sale', RENTAL: 'Rental', SERVICE: 'Service', PARTS: 'Parts',
};
export const REASON_LABEL = {
  PRICE: 'Price', COMPETITOR: 'Competitor', 'NO-BUDGET': 'No budget',
  TIMING: 'Timing', OTHER: 'Other', SILENT: 'Went silent', WON: 'Won',
  'OUT-OF-AREA': 'Out of area',   // D137: the Lost sheet's chip and every caption; the engine ships the value in lost_reasons
};

/* --------------------------------------------------------- runtime options --
 * The engine ships its own enum lists in `leads_summary`. Use them when they're
 * there so a new source or lost-reason needs no deploy; fall back to ours. */

const listOr = (v, fallback) => (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string') ? v.slice() : fallback.slice());

export function optionsFrom(summary) {
  const s = summary && typeof summary === 'object' ? summary : {};
  return {
    stages: listOr(s.stages, LEAD_STAGES),
    sources: listOr(s.sources, LEAD_SOURCES),
    interests: listOr(s.interests, LEAD_INTERESTS),
    lostReasons: listOr(s.lost_reasons, LOST_REASONS),
    assignees: listOr(s.assignees, ASSIGNEES),
  };
}

/** The keys the Worker strips for `service` (§6) — snapshot-declared, else ours. */
export const moneyFields = (summary) =>
  listOr(summary && summary.money_fields, LEAD_MONEY_FIELDS);

/* --------------------------------------------------------------- predicates */

export const isOpen = (l) => !!l && l.status === 'OPEN';
/** D143: parked — off the board, the map, the chips and every open figure; drawn only in the Backburner strip. */
export const isParked = (l) => !!l && l.status === 'BACKBURNER';
/** The engine ships a parked row with `stale: null` (BB10); the status check is the belt (BB12f: never under the Stale chip). */
export const isStale = (l) => !!l && !isParked(l) && (l.stale === 'red' || l.stale === 'yellow');

/**
 * Is this viewer shown money at all? Keyed on `scoreboard.money`, which the
 * Worker removes wholesale for a service token — one signal for the whole page,
 * so the scoreboard and the cards can never disagree about what's visible.
 */
export function hasMoney(snapshot) {
  const sb = snapshot && snapshot.scoreboard;
  return !!(sb && sb.money && typeof sb.money === 'object');
}

/** A number we may print. Absent (stripped, or never set) is NOT zero. */
export const amount = (v) => (typeof v === 'number' && isFinite(v) ? v : null);

/* ------------------------------------------------------------------ sorting */

const PRI_RANK = { HIGH: 0, MEDIUM: 1, LOW: 2 };
const STALE_RANK = { red: 0, yellow: 1 };

/**
 * Inside a column: the ones about to rot first (red, then yellow), then by
 * longest-in-stage first (D50), then rot, then priority. The engine already sorts `leads[]` globally;
 * this re-applies the same intent per column so a filtered board still reads
 * worst-first.
 */
export function sortLeads(list) {
  return (list || []).slice().sort((a, b) =>
    (Number(b.age_in_stage_days) || 0) - (Number(a.age_in_stage_days) || 0)
    || (STALE_RANK[a.stale] ?? 2) - (STALE_RANK[b.stale] ?? 2)
    || (PRI_RANK[a.priority] ?? 3) - (PRI_RANK[b.priority] ?? 3)
    || String(a.lead || '').localeCompare(String(b.lead || '')));
}

/* ----------------------------------------------------------------- filtering */

/**
 * The three chips (§3.4).
 *   all    everything the snapshot carries
 *   mine   assigned to the person holding the token — by name, since that is
 *          what `assigned` holds. An unassigned lead is nobody's, not mine.
 *   stale  red or yellow, whoever owns it — the chip the scoreboard's stale row
 *          taps through to.
 */
export function filterLeads(leads, filter, meName) {
  const list = (leads || []).filter(Boolean);
  if (filter === 'mine') return list.filter((l) => !!meName && l.assigned === meName);
  if (filter === 'stale') return list.filter(isStale);
  return list;
}

/** Chip counts, always over the WHOLE list — a chip that counted its own
 *  filtered view would always read the same number as the board below it. */
export function chipCounts(leads, meName) {
  const list = (leads || []).filter(Boolean);
  const open = list.filter(isOpen);
  return {
    all: open.length,
    mine: open.filter((l) => !!meName && l.assigned === meName).length,
    stale: list.filter(isStale).length,
  };
}

/* -------------------------------------------------------------------- board */

/**
 * The five columns (§3.4): the four OPEN stages, then WON.
 *
 * WON is a STATUS column, not a stage: a deal that closed is out of the
 * pipeline, and `leads[]` carries it for 14 days so the week's wins are visible
 * next to the work. LOST and DEAD are not columns — they live in the collapsed
 * strip under the board (closedLeads below).
 *
 * An OPEN lead whose stage isn't one of the four (INVOICED, or a stage the
 * engine invents later) still gets a column, inserted before WON. Hiding a
 * column is a display choice; dropping a lead is data loss.
 */
export function boardColumns(leads, { filter = 'all', me = null, summary = null } = {}) {
  const meName = (me && me.name) || null;
  const visible = filterLeads(leads, filter, meName);
  const open = visible.filter(isOpen);

  const extra = [...new Set(open.map((l) => l.stage).filter((s) => s && !BOARD_STAGES.includes(s)))];
  const byStage = BOARD_STAGES.concat(extra);
  const fromSummary = filter === 'all' && summary && summary.open_by_stage;

  const cols = byStage.map((stage) => {
    const rows = sortLeads(open.filter((l) => l.stage === stage));
    const counted = fromSummary && typeof fromSummary[stage] === 'number' ? fromSummary[stage] : rows.length;
    return { key: stage, stage, label: STAGE_LABEL[stage] || stage, leads: rows, count: counted };
  });

  const won = sortLeads(visible.filter((l) => l.status === 'WON'));
  cols.push({ key: 'WON', stage: null, label: 'Won', leads: won, count: won.length });
  return cols;
}

/** The collapsed strip under the board: LOST + DEAD, most recently closed first.
 *  SPAM never draws anywhere (D84) — the engine drops it before publish; this is the belt to that suspender. */
export function closedLeads(leads, filter = 'all', meName = null) {
  return filterLeads(leads, filter, meName)
    .filter((l) => l.status === 'LOST' || l.status === 'DEAD')
    .sort((a, b) => String(b.closed || '').localeCompare(String(a.closed || ''))
      || String(a.lead || '').localeCompare(String(b.lead || '')));
}

export const leadById = (leads, id) => (leads || []).find((l) => l && l.lead === id) || null;

/* -------------------------------------------------------- backburner (D143) --
 * A parked lead (status BACKBURNER) keeps its stage, value and quotes; it is on
 * no column, no pin and in no open count — the board's filters already read
 * status OPEN, so this file only adds the strip, the sheet's dates and the words. */

/** BB2: the stages a lead may be parked from. The engine refuses the others by name. */
export const PARK_STAGES = ['CONTACTED', 'QUOTED', 'DEMO-DONE'];
export const PARK_MAX_DAYS = 183;
export const PARK_NOTE_MAX = 500;

/** BB12a: the Backburner button — sales/owner, an OPEN lead in a BB2 stage. */
export const canPark = (lead, role) => canCloseLead(role) && isOpen(lead) && PARK_STAGES.includes(lead.stage);

/** The strip (BB12b): parked leads under the chip's filter, soonest `until` first (a missing date first —
 *  the sweep brings it back on the next run, BB6), then by lead number. Strings compare: YYYY-MM-DD sorts. */
export function backburnerLeads(leads, filter = 'all', meName = null) {
  const key = (l) => (l.backburner && typeof l.backburner.until === 'string' ? l.backburner.until : '');
  return filterLeads(leads, filter, meName).filter(isParked)
    .sort((a, b) => key(a).localeCompare(key(b)) || String(a.lead || '').localeCompare(String(b.lead || '')));
}

const PARK_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const pad2 = (n) => String(n).padStart(2, '0');
/** `n` months after a date-only string (numeric parts, never `new Date("YYYY-MM-DD")` — rule 7), the day clamped to the month's end (Jan 31 + 1 mo = Feb 28). */
export function plusMonths(day, n) {
  const m = PARK_DATE_RE.exec(String(day || ''));
  if (!m) return null;
  const idx = (+m[1]) * 12 + (+m[2] - 1) + n;
  const y = Math.floor(idx / 12);
  const mo = idx % 12;
  const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  return `${y}-${pad2(mo + 1)}-${pad2(Math.min(+m[3], last))}`;
}

/** BB2's window for the date picker: tomorrow through today + 183 days. */
export const parkWindow = (today) => ({ min: addDays(today, 1), max: addDays(today, PARK_MAX_DAYS) });

/** BB12a's chips: 1 · 2 · 3 · 6 months from today, each capped at the window's end
 *  (six calendar months can run 184 days — Jul 2 → Jan 2). */
export function parkChips(today) {
  const { max } = parkWindow(today);
  return [[1, '1 mo'], [2, '2 mo'], [3, '3 mo'], [6, '6 mo']].map(([n, label]) => {
    const d = plusMonths(today, n);
    return { label, date: d && max && d > max ? max : d };
  });
}

/** What's wrong with a typed date, or null — the picker's min/max say the same; this catches a typed one. */
export function parkDateProblem(until, today) {
  if (!PARK_DATE_RE.test(String(until || ''))) return 'Pick the day it comes back.';
  const { min, max } = parkWindow(today);
  if (until < min) return 'Pick a day after today.';
  if (until > max) return 'The date must be within six months.';
  return null;
}

/** BB12e's words: "6 leads · $84,200 · next back Feb 15" — the dollar part only when the caller
 *  passes a formatted figure (it has `scoreboard.money`). Null when nothing is parked: no row. */
export function backburnerLine(sb, money, fmtMoney, fmtDay) {
  const b = sb && sb.backburner && typeof sb.backburner === 'object' ? sb.backburner : null;
  const n = b && typeof b.count === 'number' ? b.count : 0;
  if (!n) return null;
  const v = money ? amount(money.backburner_value) : null;
  return [`${n} lead${n === 1 ? '' : 's'}`, v != null ? fmtMoney(v) : null, b.next_until ? `next back ${fmtDay(b.next_until)}` : null]
    .filter(Boolean).join(' · ');
}

/* ------------------------------------------------------------ stage picker --
 * Who may move a lead: `sales` and `owner` (§5 role gating — `service` may add
 * a note and nothing else). INVOICED is Matt's: it names a real invoice. */

export const canEditLead = (role) => role === 'sales' || role === 'owner';
export const canCloseLead = (role) => role === 'sales' || role === 'owner';

export function stageOptions(lead, role, summary = null) {
  const stages = optionsFrom(summary).stages;
  return stages
    .filter((s) => s !== 'INVOICED' || role === 'owner')
    .map((stage) => ({
      stage,
      label: STAGE_LABEL[stage] || stage,
      current: !!lead && lead.stage === stage,
      enabled: canEditLead(role),
    }));
}

/**
 * What moving to this stage has to ask for before it can be proposed (§3.5):
 *   DEMO-SCHEDULED  a date, and which unit is going
 *   INVOICED        the invoice number
 *   QUOTED          the deal value, but only if we don't have one yet
 *   PO-RECEIVED     the customer's PO number, unless the lead already has one
 * Anything else takes an optional note and nothing more.
 */
export function stageNeeds(lead, stage) {
  if (stage === 'DEMO-SCHEDULED') return 'demo';
  if (stage === 'INVOICED') return 'invoice';
  if (stage === 'QUOTED' && amount(lead && lead.value) == null) return 'value';
  // D55: the PO *is* the commitment, so the stage cannot exist without it. A lead
  // that already carries one needs nothing (a re-move, or Matt typed it in first)
  // — the engine accepts the stored value, so asking again would be theatre.
  if (stage === 'PO-RECEIVED' && !(lead && lead.po)) return 'po';
  return null;
}

/* --------------------------------------------------------------- scoreboard */

/**
 * This month against the last three (§3.1 row 2). Direction only — the size of
 * the gap is already on screen as two numbers, and a percentage-of-a-percentage
 * on a three-deal month is noise dressed as insight.
 *
 * -> { dir: 'up'|'down'|'flat'|'none', avg }  ('none' = no baseline, render nothing)
 */
export function delta(actual, avg, show = null) {
  const a = amount(actual);
  const b = amount(avg);
  if (a == null || b == null) return { dir: 'none', avg: b };
  // T-06: the arrow is about what the reader SEES — "$905 ↑ $905" is a lie.
  if (typeof show === 'function' && show(a) === show(b)) return { dir: 'flat', avg: b };
  if (a > b) return { dir: 'up', avg: b };
  if (a < b) return { dir: 'down', avg: b };
  return { dir: 'flat', avg: b };
}

/** A percentage the engine may have sent as null — "not enough data", never 0%. */
export const pctOr = (v) => (typeof v === 'number' && isFinite(v) ? `${Math.round(v)}%` : NO_DATA);

/** A median in hours/days, same rule. `unit` is appended only to a real number. */
export function statOr(v, unit = '') {
  if (typeof v !== 'number' || !isFinite(v)) return NO_DATA;
  const n = Math.round(v * 10) / 10;
  return unit ? `${n}${unit}` : String(n);
}

/* --------------------------------------------------------- unit page tie-in */

/**
 * §4: a DEMO hold on a unit points back at the lead that booked it, when the
 * engine has linked the two by hold id. Matched on `demo.hold_id` only — never
 * guessed from customer + date, which would put the wrong lead on a unit page.
 */
export function leadForHold(leads, holdId) {
  if (!holdId) return null;
  return (leads || []).find((l) => l && l.demo && l.demo.hold_id === holdId) || null;
}

/** Is this hold a demo? Purpose is free text from the engine; match loosely. */
export const isDemoHold = (h) => !!h && /^\s*demo\b/i.test(String(h.purpose || ''));
