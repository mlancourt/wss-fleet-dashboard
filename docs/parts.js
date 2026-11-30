/* Parts sales — D88 logic (Parts-Site-Spec).
 *
 * Pure on purpose: no DOM, no network, no Date parsing of date-only strings.
 * tools/selftest-parts.mjs asserts every rule below.
 *
 * A parts order is a lead-shaped front (REQUESTED → QUOTED → APPROVED) bolted
 * to a ticket-order-shaped tail (ORDERED → IN-TRANSIT → DELIVERED), and the
 * P-number IS the vendor PO, the way W and S are. Three things to keep straight:
 *
 *   1. MONEY IS ABSENT, NOT ZERO. `value` reaches every role (Matt 2026-11-30:
 *      service sees every figure but commissions, and parts carry none); until
 *      the engine flips SHIP_VALUE it ships `value: null` for everyone. Nothing
 *      here invents a figure; a null draws nothing.
 *   2. THE GATE. Leaving APPROVED spends money, so ORDERED (and DELIVERED on a
 *      SHOP-STOCK order, which skips the vendor) needs, by `terms`:
 *        CASH     paid date + invoice #  (cash orders ship after payment)
 *        ACCOUNT  customer PO            (account orders need the PO)
 *      The engine refuses the move otherwise — and it refuses at the NEXT RUN,
 *      silently from where the phone stands. So the page asks for the gate
 *      fields in the same sheet and sends them in the same event.
 *   3. The engine owns the truth. Ages, stale flags, the closed window and the
 *      counts all arrive computed; we sort and lay out.
 */

export const P_STAGES = ['REQUESTED', 'QUOTED', 'APPROVED', 'ORDERED', 'IN-TRANSIT', 'DELIVERED'];
export const P_SOURCES = ['PHONE', 'EMAIL', 'WEB-CART', 'WEB-FORM', 'WALK-IN', 'SERVICE', 'WEB-CHAT', 'VOICEMAIL'];   // WEB-CHAT: D99 · VOICEMAIL: D123
export const P_TERMS = ['CASH', 'ACCOUNT'];
export const P_SUPPLY = ['VENDOR', 'SHOP-STOCK'];
export const P_SHIP_TO = ['CUSTOMER', 'SHOP'];
export const P_VENDORS = ['RPS', 'IPC-EAGLE', 'NILFISK', 'MINUTEMAN', 'TENNANT', 'OTHER'];
export const P_LOST_REASONS = ['PRICE', 'NO-RESPONSE', 'SOURCED-ELSEWHERE', 'OTHER'];
export const P_ASSIGNEES = ['Matt', 'Kevin'];
/** The closed statuses the Closed strip draws (an OPEN order lives on the board). */
export const P_CLOSED = ['CLOSED', 'LOST', 'DEAD'];

export const P_STAGE_LABEL = {
  REQUESTED: 'Requested', QUOTED: 'Quoted', APPROVED: 'Approved',
  ORDERED: 'Ordered', 'IN-TRANSIT': 'In transit', DELIVERED: 'Delivered',
};
export const P_SOURCE_LABEL = {
  PHONE: 'phone', EMAIL: 'email', 'WEB-CART': 'web cart', 'WEB-FORM': 'web form', 'WALK-IN': 'walk-in', SERVICE: 'service', 'WEB-CHAT': 'web chat', VOICEMAIL: 'voicemail',
};
export const P_REASON_LABEL = {
  PRICE: 'Price', 'NO-RESPONSE': 'No response', 'SOURCED-ELSEWHERE': 'Got it elsewhere', OTHER: 'Other',
  SILENT: 'Went silent', COMPLETE: 'Complete',
};
/** The outcome chip in the Closed strip: what `status` + `close_reason` add up to. */
export const P_OUTCOME_LABEL = { CLOSED: 'COMPLETE', LOST: 'LOST', DEAD: 'DEAD' };

const listOr = (v, fallback) => (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string') ? v.slice() : fallback.slice());

/** The engine's own lists from `parts_summary`, else ours — a new source needs no deploy. */
export function partsOptions(summary) {
  const s = summary && typeof summary === 'object' ? summary : {};
  return {
    stages: listOr(s.stages, P_STAGES),
    sources: listOr(s.sources, P_SOURCES),
    terms: listOr(s.terms, P_TERMS),
    supply: listOr(s.supply, P_SUPPLY),
    shipTo: listOr(s.ship_to, P_SHIP_TO),
    vendors: listOr(s.vendors, P_VENDORS),
    lostReasons: listOr(s.lost_reasons, P_LOST_REASONS),
    assignees: listOr(s.assignees, P_ASSIGNEES),
  };
}

export const isOpenOrder = (o) => !!o && o.status === 'OPEN';
export const isStock = (o) => !!o && o.supply === 'SHOP-STOCK';
/** A number we may print. Absent (stripped) or null (not shipped yet) is NOT zero. */
export const partsValue = (o) => (o && typeof o.value === 'number' && isFinite(o.value) ? o.value : null);
export const orderById = (list, id) => (list || []).find((o) => o && o.order === id) || null;

/** The first line of the free-text `parts`, for a card. Multi-line safe. */
export function firstLine(text) {
  const lines = String(text == null ? '' : text).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return lines[0] || '';
}

/* ------------------------------------------------------------------ board -- */

const STALE_RANK = { red: 0, yellow: 1 };

/** Inside a column: red, then yellow, then longest in stage, then P-number. */
export function sortOrders(list) {
  return (list || []).slice().sort((a, b) =>
    (STALE_RANK[a.stale] ?? 2) - (STALE_RANK[b.stale] ?? 2)
    || (Number(b.age_in_stage_days) || 0) - (Number(a.age_in_stage_days) || 0)
    || String(a.order || '').localeCompare(String(b.order || '')));
}

/**
 * Six columns by stage. Counts from `parts_summary.open_by_stage` (the engine's
 * number) when it has one for that stage, else the rows we drew. An OPEN order
 * in a stage we don't know still gets a column — hiding one is a display
 * choice, dropping an order is data loss.
 */
export function partsColumns(orders, summary = null) {
  const open = (orders || []).filter(isOpenOrder);
  const base = partsOptions(summary).stages;
  const extra = [...new Set(open.map((o) => o.stage).filter((s) => s && !base.includes(s)))];
  const counts = summary && summary.open_by_stage && typeof summary.open_by_stage === 'object' ? summary.open_by_stage : {};
  return base.concat(extra).map((stage) => {
    const rows = sortOrders(open.filter((o) => o.stage === stage));
    return { stage, label: P_STAGE_LABEL[stage] || stage, orders: rows,
      count: typeof counts[stage] === 'number' ? counts[stage] : rows.length };
  });
}

/** The Closed (14d) strip: CLOSED · LOST · DEAD, most recently closed first. */
export function closedOrders(orders) {
  return (orders || []).filter((o) => o && P_CLOSED.includes(o.status))
    .sort((a, b) => String(b.closed || '').localeCompare(String(a.closed || ''))
      || String(a.order || '').localeCompare(String(b.order || '')));
}

/** The nav badge: requests nobody has quoted — the engine's count. */
export function partsBadge(summary) {
  const n = summary && summary.requested_unquoted;
  return typeof n === 'number' && n > 0 ? n : 0;
}

/* ----------------------------------------------------------- stage picker -- */

export const canEditOrder = (role) => role === 'sales' || role === 'owner';
/** LOST / DEAD: owner any time; sales only before money moved (spec §3). The engine referees too. */
export const canCloseOrder = (role, o) => role === 'owner'
  || (role === 'sales' && !!o && ['REQUESTED', 'QUOTED', 'APPROVED'].includes(o.stage));
/** Done (COMPLETE) is Matt's, and only once the box has landed. */
export const canComplete = (role, o) => role === 'owner' && isOpenOrder(o) && o.stage === 'DELIVERED';

/**
 * The stages this order can be offered. SHOP-STOCK never goes ORDERED or
 * IN-TRANSIT — it was already on the shelf: APPROVED → DELIVERED on the gate.
 * Forward-only, except the owner may step back ONE inside REQUESTED…ORDERED
 * (a mis-tap). ORDERED itself is the owner's tap. Everything else the engine
 * referees — this only keeps the obviously-refused buttons from being offered.
 */
export function partsStageOptions(o, role, summary = null) {
  const all = partsOptions(summary).stages.filter((s) => !(isStock(o) && (s === 'ORDERED' || s === 'IN-TRANSIT')));
  const order = P_STAGES;
  const cur = order.indexOf(o && o.stage);
  return all.map((stage) => {
    const i = order.indexOf(stage);
    const current = !!o && o.stage === stage;
    const back = cur >= 0 && i >= 0 && i < cur;
    const stepBack = role === 'owner' && back && i === cur - 1 && cur <= order.indexOf('ORDERED');
    const ownerOnly = stage === 'ORDERED';
    const enabled = canEditOrder(role) && !current && (!back || stepBack) && (!ownerOnly || role === 'owner');
    return { stage, label: P_STAGE_LABEL[stage] || stage, current, enabled, ownerOnly };
  });
}

/** Does moving into this stage pass through the money gate? */
export const isGated = (o, stage) => stage === 'ORDERED' || (stage === 'DELIVERED' && isStock(o));

/**
 * What the stage sheet must ask for, so the event the engine sees is one it
 * can apply. Each entry: { key, label, type, required, value } — `value` is the
 * record's current one (the pre-fill), never invented.
 *   QUOTED      quote # + value
 *   ORDERED     vendor (+ vendor ref), then the gate by terms
 *   IN-TRANSIT  tracking
 *   DELIVERED   on SHOP-STOCK only: the gate (it skipped ORDERED)
 */
export function stageFields(o, stage) {
  const r = o || {};
  const q = r.quote && typeof r.quote === 'object' ? r.quote : null;
  const f = (key, label, type, required, value) => ({ key, label, type, required, value: value == null ? '' : value });
  const gate = () => ((r.terms || 'CASH') === 'ACCOUNT'
    ? [f('customer_po', 'Customer PO #', 'text', true, r.customer_po)]
    : [f('paid', 'Paid on', 'date', true, r.paid), f('invoice', 'Invoice #', 'text', true, r.invoice)]);
  if (stage === 'QUOTED') return [f('quote', 'Quote #', 'text', true, q && q.number), f('value', 'Quoted value (pre-tax)', 'money', true, partsValue(r))];
  if (stage === 'ORDERED') return [f('vendor', 'Vendor', 'vendor', true, r.vendor), f('vendor_ref', 'Vendor ref', 'text', false, r.vendor_ref), ...gate()];
  if (stage === 'IN-TRANSIT') return [f('tracking', 'Tracking #', 'text', true, r.tracking)];
  if (stage === 'DELIVERED' && isStock(r)) return gate();
  return [];
}

/** The gate's sentence, for the sheet — the engine's own words. */
export const gateText = (o) => ((o && o.terms) === 'ACCOUNT'
  ? 'Account order — needs the customer’s PO before it ships.'
  : 'Cash order — ships after payment: paid date and invoice # first.');

/* -------------------------------------------------------- shipments (D98) --
 * One entry per box (Web-Order-Fulfillment-Site-Spec §1). A web cart is
 * typically a shelf item shipped from Ixonia plus an RPS drop-ship: two boxes,
 * two carriers, two delivery dates. The record's own tracking/carrier/delivered
 * mirror the LATEST box; `boxes_open` (tracking, not delivered) and
 * `legs_pending` (VENDOR supply, no vendor box yet) are the engine's counts.
 */

export const P_SHIP_FROM = ['SHOP', 'VENDOR'];

/** The boxes, as the engine sent them. A pre-D98 row has none. */
export const shipmentsOf = (o) => (o && Array.isArray(o.shipments) ? o.shipments.filter((b) => b && typeof b === 'object') : []);

/** The engine's open-box count; absent on a pre-D98 row → 0. */
export const boxesOpen = (o) => (o && typeof o.boxes_open === 'number' && isFinite(o.boxes_open) ? o.boxes_open : 0);

/** The newest box with a tracking number: latest `shipped`, then highest id. */
export function latestShipment(o) {
  const list = shipmentsOf(o).filter((b) => b.tracking);
  if (!list.length) return null;
  return list.slice().sort((a, b) => String(b.shipped || '').localeCompare(String(a.shipped || ''))
    || (Number(b.id) || 0) - (Number(a.id) || 0))[0];
}

/** Ship from shop: owner/sales, an OPEN order from APPROVED on. */
export const canShipBox = (role, o) => canEditOrder(role) && isOpenOrder(o)
  && P_STAGES.indexOf(o.stage) >= P_STAGES.indexOf('APPROVED');

/* ---------------------------------------------------- landing tracker band -- */

/**
 * The 📦 tracker's Parts sales band: OPEN orders at ORDERED or IN-TRANSIT —
 * and (D98) any OPEN order with a box moving, whatever its stage (a shop box
 * that left before the vendor order was placed). Oldest order first.
 */
export function partsInFlight(orders) {
  return (orders || []).filter((o) => isOpenOrder(o) && (o.stage === 'ORDERED' || o.stage === 'IN-TRANSIT' || boxesOpen(o) > 0))
    .sort((a, b) => flightDate(a).localeCompare(flightDate(b)) || String(a.order).localeCompare(String(b.order)));
}

/** When it went in flight: the vendor order, else the first box out (a shop box before the vendor order). */
function flightDate(o) {
  if (o.ordered) return String(o.ordered);
  const shipped = shipmentsOf(o).map((b) => b.shipped).filter(Boolean).map(String).sort();
  return shipped[0] || '';
}

/** {ordered, inTransit} over the in-flight rows. A box moving counts as in transit, whatever the stage. */
export function inFlightCounts(rows) {
  const list = rows || [];
  return {
    ordered: list.filter((o) => o.stage === 'ORDERED' && !boxesOpen(o)).length,
    inTransit: list.filter((o) => o.stage === 'IN-TRANSIT' || boxesOpen(o) > 0).length,
  };
}

/**
 * D103 → D105 — the Parts scoreboard. `parts_summary.stats` is the engine's read of
 * the WHOLE ledger (not this page's 14-day window): `windows[w]` = counts for orders
 * opened in the last 7 / 30 / 90 days or ever, `money[w]` the two dollar figures,
 * and (D105) `prev` on every dated window — the same figures for the equal-length
 * window before it, or null when the ledger did not exist yet. `stats.money` reaches
 * every role since 2026-11-30 (prev money rides inside it); absent money — an engine
 * that has not shipped it — draws nothing, it is not zero. A scoreboard, by
 * Matt's ruling (10/15 17:21): "make it more robust and like a KPI dashboard /
 * score board … I want to compare it to previous periods."
 */

export const P_STAT_WINDOWS = ['7d', '30d', '90d', 'all'];
export const P_STAT_LABEL = { '7d': '7d', '30d': '30d', '90d': '90d', all: 'All' };
export const P_STAT_PREV = { '7d': 'the 7 days before', '30d': 'the 30 days before', '90d': 'the 90 days before' };

const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);
const dir = (a, b) => (a == null || b == null ? 'none' : a > b ? 'up' : a < b ? 'down' : 'flat');
/** Which way is good: more lost / dead is worse, so those tiles colour the other way. `tone` is what the page paints. */
const BAD_UP = new Set(['lost', 'dead']);
const tone = (key, d) => (d === 'none' || d === 'flat' ? d : BAD_UP.has(key) ? (d === 'up' ? 'down' : 'up') : d);

/**
 * The tiles for one window, in draw order — or null when the snapshot has no stats
 * (pre-D103) or the window is missing. Each tile: { key, label, value, shown, prev,
 * prevShown, dir, tone, kind } where `dir` compares value to prev ('none' = no arrow),
 * `tone` is the colour to paint it (more lost is 'down' however the arrow points) and
 * `kind` is 'count' | 'ok' | 'bad' | 'money'. Money tiles exist only when the engine
 * shipped `money`. An arrow only when the two figures READ differently (T-06). Lost / dead tiles appear only when either side
 * is non-zero — a row of zeros is a scoreboard nobody reads. `fmt` is the page's
 * money formatter; the scoreboard never formats a dollar itself.
 *   caption  "vs. the 30 days before" · "no earlier period yet" · "all time · 41 days"
 */
export function partsScoreTiles(summary, win, fmt = (n) => `$${Math.round(n).toLocaleString('en-US')}`) {
  const st = summary && summary.stats && typeof summary.stats === 'object' ? summary.stats : null;
  const w = st && st.windows && typeof st.windows === 'object' ? st.windows[win] : null;
  if (!w || typeof w.opened !== 'number') return null;
  const pw = w.prev && typeof w.prev === 'object' ? w.prev : null;
  const m = st.money && typeof st.money === 'object' && st.money[win] && typeof st.money[win] === 'object' ? st.money[win] : null;
  const pm = m && m.prev && typeof m.prev === 'object' ? m.prev : null;
  const plain = (n) => (n == null ? null : String(Math.round(n * 10) / 10));
  const rate = (n) => (n == null ? null : `${n.toFixed(n >= 10 ? 0 : 1)}/day`);
  const tiles = [];
  // T-06: two figures that read the same on screen are flat — never "$905 ↑ $905".
  const tile = (key, label, kind, v, p, show) => { const d = v != null && p != null && show(v) === show(p) ? 'flat' : dir(v, p); tiles.push({ key, label, kind, value: v, prev: p, shown: show(v), prevShown: show(p), dir: d, tone: tone(key, d) }); };
  tile('opened', 'orders', 'count', num(w.opened), pw ? num(pw.opened) : null, plain);
  tile('per_day', 'per day', 'count', num(w.per_day), pw ? num(pw.per_day) : null, rate);
  if (m) tile('avg', 'avg quote', 'money', num(m.avg_value), pm ? num(pm.avg_value) : null, (n) => (n == null ? null : fmt(n)));
  tile('complete', 'complete', 'ok', num(w.complete), pw ? num(pw.complete) : null, plain);
  if (m) tile('won', 'won', 'money', num(m.won_value), pm ? num(pm.won_value) : null, (n) => (n == null ? null : fmt(n)));
  if ((w.lost || 0) > 0 || (pw && pw.lost > 0)) tile('lost', 'lost', 'bad', num(w.lost), pw ? num(pw.lost) : null, plain);
  if ((w.dead || 0) > 0 || (pw && pw.dead > 0)) tile('dead', 'dead', 'out', num(w.dead), pw ? num(pw.dead) : null, plain);
  const caption = win === 'all' ? `all time · ${w.days} day${w.days === 1 ? '' : 's'}`
    : pw ? `vs. ${P_STAT_PREV[win] || 'the period before'}${pw.days && pw.days < (w.days || 0) ? ` (${pw.days}d of history)` : ''}`
    : 'no earlier period yet';
  return { tiles, caption, hasMoney: !!m, days: w.days };
}
