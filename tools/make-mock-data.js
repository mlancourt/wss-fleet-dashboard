#!/usr/bin/env node
/**
 * make-mock-data.js — FAKE dashboard snapshot generator (schema_version 8 — D134 hours; 7 before).
 *
 * EVERYTHING in this file is invented. Fake customers, fake serials, fake money.
 * No real WSS data may ever be pasted in here — see CLAUDE.md rule 1.
 *
 * Emits three variants so every view can be exercised:
 *   mock-full.json    schema 5 — service queue, dispatch board, pick-ups, holds, leads
 *   mock-empty.json   schema 8 — service_queue: [], dispatch: [] and leads: [] (empty
 *                     states); ON-DEMO row = 0 on the status board
 *   mock-legacy.json  schema 2 — the pre-Dispatch snapshot, kept for one release
 *                     so the board still renders during the cutover
 *
 * Coverage guaranteed by construction:
 *   - all 9 categories, in display order
 *   - every unit_state: AVAILABLE RESERVED ON-RENT ON-DEMO LOANER-OUT IN-SHOP RETIRED
 *   - every readiness: READY NEEDS-PREP DOWN NEEDS-PICKUP
 *   - D56: readiness_since + readiness_age_days on every unit — a NEEDS-PREP at 2d
 *     and at 9d, a never-stamped on-hand unit (both null), a DOWN at 16d that
 *     carries a service_ticket, and an ON-RENT unit holding a DOWN readiness with
 *     an age, which the Shop List must NOT draw
 *   - an agreements row with "agreement": null  (unbilled-rental alert)
 *   - D45: NO acquisition_cost and NO book on any unit, fleet_totals is a count
 *     only, and meta.utilization carries percentages with no amounts. One
 *     rentable unit is left out of the generator's cost ledger (full variant
 *     only) so utilization.dollars.excluded is non-zero and the footnote shows
 *   - a split-cycle invoice ("R....-7.1") and a bare QBO invoice number
 *   - a LOANER-OUT unit with an agreement number and NO agreements row
 *   - category cards that land on each of the green / yellow / red lights
 *   - D32: ON-RENT units with readiness NEEDS-PICKUP and matching pickups[]
 *     entries (full variant); the empty variant has none
 *   - Reservations v2: a unit with zero holds · one CURRENT hold (state RESERVED) ·
 *     only-FUTURE holds while AVAILABLE (the trap) · ON-RENT with two future holds ·
 *     an EXPIRED hold still holding the unit · four holds on one unit ·
 *     one MALFORMED hold; top-level rollup to match
 *   - schema 3 service: a ticket in every one of the nine stages (D47's
 *     NEEDS-QUOTE twice, so the new column is never one deep, and CUSTOMER-owned
 *     both times — a WSS machine can never take it) · both
 *     machine_owners (a WSS ticket on a DOWN in-shop unit, and one on a unit
 *     that's out on rent) · a HIGH customer ticket with intake_move PICKUP and
 *     its SERVICE-IN row · a READY-TO-INVOICE ticket with a SERVICE-OUT DELIVER
 *     row · a CLOSED ticket · a ticket needing no truck at all
 *   - D46: an OPEN DELIVER row dated later than the OPEN pick-ups, so the board
 *     visibly leads with deliveries
 *   - schema 3 dispatch: all three statuses, all four sources, a RENTAL-RETURN
 *     row tied to a NEEDS-PICKUP unit that is also in pickups[], one pick-up NOT
 *     yet on the board, and a dispatch_warnings entry naming two SCHEDULED rows
 *     on the same rig the same day
 *   - NO `reservation` singular anywhere at schema 3 (the legacy file has it)
 *   - schema 5 leads: thirteen leads across every stage and status · two stale
 *     (one red, one yellow) · one `suggest_dead` · one WON inside this month ·
 *     two LOST with reasons and one DEAD · a SERVICE lead and a PARTS lead with
 *     `value: null` and therefore `potential_commission: null` · a lead whose
 *     `demo.hold_id` matches a real DEMO hold on a real unit (§4) · a lead
 *     pointing at a live service ticket · a `scoreboard` and `insights` DERIVED
 *     from those rows, so the tab's totals and the cards agree. The empty
 *     variant ships `leads: []` with zeroed money and every rate/median null —
 *     the real snapshot's shape on a quiet day, which is NOT the same as the
 *     legacy file's total absence of the keys.
 *   - D143: two BACKBURNER leads (soonest `until` first in the strip) and one OPEN
 *     lead with `returned` set (the ↩ chip); `leads_summary.backburner`,
 *     `scoreboard.backburner` and `scoreboard.money.backburner_value` derived from them.
 *
 * Usage: node tools/make-mock-data.js [outdir]     (default: docs/mock)
 * No dependencies. Node 18+.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- rng + dates

// mulberry32 — deterministic, so money/hours don't churn between runs.
function rng(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(20260901);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const money = (lo, hi, step = 25) => Math.round((lo + rand() * (hi - lo)) / step) * step;

const DAY = 86400000;
// Anchor on today's CENTRAL date — the page's "today" (todayCentral()). The UTC
// date was a day ahead every evening after 7 pm CT, so "yesterday" in the mock
// was today on the page and the date-relative render checks flaked by the clock.
// Generator-side date math only — the PAGE never parses date-only strings
// (CLAUDE.md rule 7).
const CENTRAL_TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());
const TODAY = Date.parse(CENTRAL_TODAY + 'T00:00:00Z');
const d = (offsetDays) => new Date(TODAY + offsetDays * DAY).toISOString().slice(0, 10);

// A log row's `ts` (v2.4) is a DISPLAY STRING the engine has already formatted
// for a Central reader — "2026-09-04 11:09 CT", or a bare date on an imported
// row that only knew the day. It is not an instant and not a business date, so
// the fixture builds both shapes as text and the site renders them verbatim.
const ts = (offsetDays, hhmm) => (hhmm ? `${d(offsetDays)} ${hhmm} CT` : d(offsetDays));
/** `{ts, who, text}` rows, oldest first — the order the engine publishes. */
const logOf = (rows) => rows.map(([t, who, text]) => ({ ts: t, who: who || null, text }));

/**
 * A FAKE document row (schema 6). The id has the right SHAPE — 16 lowercase hex
 * — but there are no bytes behind it: nothing in this repo may carry a real
 * document, and the doc store is the Worker's KV, not the snapshot's. Tapping
 * one of these in mock mode says "documents live on the Worker" and stops,
 * which is the honest answer.
 */
// D77: `crew` rides on ticket + lead docs — true for a phone upload (the only
// rows a phone may take off), false for what the vault pushed. Left off when
// not given, so the older shape (and the agreement docs) keep reading false.
const doc = (id, name, kind, bytes, addedDaysAgo, crew) => ({ id, name, kind, bytes, added: d(addedDaysAgo), ...(crew === undefined ? {} : { crew }) });

// D59: an agreement id is OPAQUE and either an int (legacy Integra, 4130) or a
// string on WSS's own paper ("R092526A"). An invoice hangs off it as
// "<agmt>-<cycle>" — and only the int form needs the leading "R" bolted on,
// because the WSS-paper id already carries one. Never string-prefix an
// agreement id without checking which of the two you are holding.
const WSS_PAPER_AGREEMENT = 'R092526A';
const invoiceNo = (agreement, cycle) =>
  `${typeof agreement === 'number' ? `R${agreement}` : String(agreement)}-${cycle}`;

// ---------------------------------------------------------------- fake corpus

// The real 9 rental-rate-matrix bands, in canonical display order (confirmed by
// the Architect, Sep 2026). The real snapshot emits exactly this order.
const CATEGORIES = [
  'Walk-Behind Sweeper',
  'Ride-On Sweeper',
  'Small Walk-Behind Scrubber',
  'Mid-Size Walk-Behind Scrubber',
  'Large Walk-Behind Scrubber',
  'Chariot (Stand-on) Scrubber',
  'Small Rider Scrubber',
  'Mid-Size Rider Scrubber',
  'Large Rider Scrubber',
];

const BRANDS = ['Nordvale', 'Ironline', 'Cascade Clean', 'Meridian', 'Halstead'];
const MODELS = ['SC-1700', 'SC-2400', 'T-320', 'T-500', 'R-660', 'R-880', 'SW-900', 'BX-27', 'BX-40'];
const CUSTOMERS = [
  'Acme Foods', 'Bluebird Logistics', 'Cedar Ridge Manufacturing', 'Dorsey Plastics',
  'Evergreen Distribution', 'Fairmont Dairy', 'Granite Peak Warehouse', 'Harborview Foods',
  'Ironwood Packaging', 'Juniper Metalworks', 'Kestrel Print', 'Lakeshore Beverage',
  'Maplewood Schools', 'Northgate Fulfillment', 'Oakhill Casting', 'Pinnacle Cold Storage',
  'Quarry Road Aggregates', 'Redtail Automotive', 'Summit Fabrication',
];
const SITES = [
  'Ixonia WI', 'Waukesha WI', 'Oconomowoc WI', 'Madison WI', 'Milwaukee WI',
  'Watertown WI', 'Jefferson WI', 'Sun Prairie WI', 'Beloit WI',
];

/* ------------------------------------------------------- geo (schema 7, D52)
 * A FAKE geocode cache, built the way the real one is: keyed on the ADDRESS
 * STRING. That is the whole reason two rows at the same plant stack on the map
 * — they do not "look close", they carry byte-identical `geo` because they went
 * through the same cache entry. Faking it any other way (a random jitter per
 * row) would produce a mock the stacking code can never be tested against.
 *
 * All of these are real Wisconsin town centroids to ~4dp. They are places, not
 * customers: nothing here is a WSS address (the shop's own is in meta.geo, and
 * it is a business address that is already on the company's website).
 */
const GEO = {
  'Ixonia WI':      { lat: 43.1751, lng: -88.6009, precision: 'city' },
  'Waukesha WI':    { lat: 43.0117, lng: -88.2315, precision: 'street' },
  'Oconomowoc WI':  { lat: 43.1097, lng: -88.4996, precision: 'street' },
  'Madison WI':     { lat: 43.0731, lng: -89.4012, precision: 'street' },
  'Milwaukee WI':   { lat: 43.0389, lng: -87.9065, precision: 'rooftop' },
  'Watertown WI':   { lat: 43.1947, lng: -88.7290, precision: 'rooftop' },
  'Jefferson WI':   { lat: 43.0053, lng: -88.8073, precision: 'street' },
  'Sun Prairie WI': { lat: 43.1836, lng: -89.2137, precision: 'street' },
  'Beloit WI':      { lat: 42.5083, lng: -89.0318, precision: 'rooftop' },
  'Franklin WI':    { lat: 42.8886, lng: -88.0126, precision: 'street' },
  'Kenosha WI':     { lat: 42.5847, lng: -87.8212, precision: 'rooftop' },
  'Janesville WI':  { lat: 42.6828, lng: -89.0187, precision: 'street' },
  'Racine WI':      { lat: 42.7261, lng: -87.7829, precision: 'rooftop' },
  'West Bend WI':   { lat: 43.4253, lng: -88.1834, precision: 'street' },
  // City precision only — no street address on file. Renders hollow (§3.3).
  'Fond du Lac WI': { lat: 43.7730, lng: -88.4470, precision: 'city' },
  // Out of state. A real lead; just not on a map of Wisconsin (§3.7).
  'Toledo OH':      { lat: 41.6528, lng: -83.5379, precision: 'street', in_wi: false },
};

// Fake street lines, so two customers in one town do not share a coordinate.
// Real addresses are street-level; a mock where every row in Watertown lands on
// the same pixel would collapse the whole map into nine pins and leave the
// stacking code (§3.4) untested against anything but an artefact.
const STREETS = [
  '1400 Industrial Dr', '820 Commerce Pkwy', 'W229 N1433 Westwood Dr', '3050 Enterprise Ct',
  '615 Distribution Way', '1201 Riverside Blvd', '4400 Innovation Dr', '77 Logistics Ln',
  '910 Foundry Rd', '2280 Corporate Cir',
];

/** A stable 32-bit hash of a string — same address in, same number out, forever. */
function hash32(v) {
  let h = 2166136261;
  for (let i = 0; i < v.length; i++) { h ^= v.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/**
 * `geo` for an address, or null — exactly the engine's contract. A miss is a
 * miss: no jitter, no city fallback, no guess. The row lands on the off-map
 * list, which is how Matt finds the address to fix in the vault.
 */
function geoFor(address) {
  // The real cache is keyed on the raw address string. This one normalises a
  // trailing ZIP away first ("Oconomowoc WI 53066" -> "Oconomowoc WI") because
  // that is the MOCK's stand-in for a geocoder: two strings naming one town
  // resolve to one point. The CONTRACT being modelled is the important half —
  // the same place yields byte-identical `geo`, which is what makes §3.4
  // stacking testable.
  if (typeof address !== 'string' || !address.trim()) return null;
  const full = address.trim().replace(/\s+\d{5}(-\d{4})?$/, '');
  // The town is the tail of the string; anything before it is a street line.
  const town = /(?:^|,\s*)([A-Za-z. ]+\s(?:WI|OH))$/.exec(full);
  const hit = town ? GEO[town[1].trim()] : GEO[full];
  if (!hit) return null;

  // City precision means the geocoder gave us the town centroid and nothing
  // finer — so every city-precision row in a town legitimately shares a point,
  // and that is exactly what the hollow pin is telling the reader. Street and
  // rooftop hits get a stable offset derived from the WHOLE address string, so
  // two different addresses in one town are two places and the SAME address is
  // always the same place. That second half is the contract §3.4 relies on.
  let { lat, lng } = hit;
  if (hit.precision !== 'city') {
    const h = hash32(full);
    lat += (((h & 0xffff) / 0xffff) - 0.5) * 0.07;          // ~±3.9 km
    lng += ((((h >>> 16) & 0xffff) / 0xffff) - 0.5) * 0.09;  // ~±3.7 km
  }
  return {
    lat: Math.round(lat * 1e6) / 1e6,
    lng: Math.round(lng * 1e6) / 1e6,
    precision: hit.precision,
    in_wi: hit.in_wi !== false,
  };
}
const NOTES_PREP = [
  'squeegee blades ordered', 'needs deck wash + charge', 'brush worn, swap before ship',
  'battery watering due', 'seat switch intermittent',
];
const NOTES_DOWN = [
  'traction motor pulled', 'controller fault F14', 'awaiting pump assembly',
  'frame crack at caster - out of service',
];

// ------------------------------------------------------------------ unit plan
// [state, readiness] per unit, grouped by category index. Hand-built so the
// coverage promises above hold and the 9 cards show a mix of lights.
const PLAN = [
  // 0 Walk-Behind Sweeper -> 2 available+ready = GREEN
  [['AVAILABLE', 'READY'], ['AVAILABLE', 'READY'], ['ON-RENT', 'READY'], ['ON-RENT', 'READY']],
  // 1 Ride-On Sweeper -> 2 available+ready = GREEN
  [['AVAILABLE', 'READY'], ['AVAILABLE', 'READY'], ['ON-RENT', 'READY'], ['ON-RENT', 'READY'], ['RESERVED', 'READY']],
  // 2 Small Walk-Behind Scrubber -> 1 available+ready = YELLOW
  [['AVAILABLE', 'READY'], ['ON-RENT', 'READY'], ['ON-RENT', 'READY'], ['IN-SHOP', 'DOWN'], ['RESERVED', 'NEEDS-PREP']],
  // 3 Mid-Size Walk-Behind Scrubber -> 1 available but NEEDS-PREP = RED
  [['AVAILABLE', 'NEEDS-PREP'], ['ON-RENT', 'READY'], ['ON-RENT', 'READY'], ['ON-DEMO', 'READY'], ['IN-SHOP', 'NEEDS-PREP']],
  // 4 Large Walk-Behind Scrubber -> 0 available = RED
  [['ON-RENT', 'READY'], ['ON-RENT', 'READY'], ['ON-RENT', 'READY'], ['LOANER-OUT', 'READY']],
  // 5 Chariot (Stand-on) Scrubber -> 1 available+ready = YELLOW
  [['AVAILABLE', 'READY'], ['ON-RENT', 'READY'], ['ON-DEMO', 'READY'], ['RETIRED', 'DOWN']],
  // 6 Small Rider Scrubber -> 0 available = RED
  [['ON-RENT', 'READY'], ['ON-RENT', 'READY'], ['LOANER-OUT', 'READY'], ['IN-SHOP', 'DOWN']],
  // 7 Mid-Size Rider Scrubber -> 0 available = RED
  [['ON-RENT', 'READY'], ['ON-RENT', 'READY'], ['ON-RENT', 'READY'], ['RESERVED', 'READY']],
  // 8 Large Rider Scrubber -> 1 available, NEEDS-PREP = RED
  [['AVAILABLE', 'NEEDS-PREP'], ['ON-RENT', 'READY'], ['ON-RENT', 'READY'], ['RETIRED', 'NEEDS-PREP']],
];

const OUT_STATES = new Set(['ON-RENT', 'ON-DEMO', 'LOANER-OUT']);

// Per-category long-term rates (per 28-day cycle), as the matrix would publish them.
const r5 = (n) => Math.round(n / 5) * 5;
const LONG_TERM = CATEGORIES.map((_, i) => {
  const base = 700 + i * 275;
  return i === 5 ? { m6: null, m12: null } : { m6: r5(base * 0.75), m12: r5(base * 0.5) };
});

function build({ withServiceQueue }) {
  const units = [];
  const agreements = [];
  // serial -> { cost, book }. Returned BESIDE the snapshot, never inside it, so
  // there is no path by which these get serialised into a published file (D45).
  // The engine holds the equivalent in the vault.
  const ledger = new Map();
  let serialSeq = 900100;
  let agmtSeq = 4100;
  let loanerCount = 0;

  PLAN.forEach((plan, catIdx) => {
    const category = CATEGORIES[catIdx];
    plan.forEach(([state0, readiness]) => {
      // Empty variant: no demos out, so the board shows a zero row (D20).
      const unit_state = !withServiceQueue && state0 === 'ON-DEMO' ? 'AVAILABLE' : state0;
      const serial = String(serialSeq += 7);
      const brand = pick(BRANDS);
      const model = pick(MODELS) + (units.length % 4 === 0 ? ' 2026' : '');   // some models carry a year
      const isLoaner = unit_state === 'LOANER-OUT';
      const out = OUT_STATES.has(unit_state);

      // The first LOANER-OUT gets an agreement number but NO agreements row —
      // that is correct per the contract, not a bug. The second is a bare loan.
      const loanerPlacement = isLoaner && loanerCount++ === 0;

      let agreement = null;
      if (unit_state === 'ON-RENT') agreement = (agmtSeq += 3);
      else if (loanerPlacement) agreement = (agmtSeq += 3);

      // Cost and book are generated but NEVER emitted (schema 4, D45). Cost is
      // kept on the side purely so the generator can compute meta.utilization
      // the way the engine does — the same numbers, none of them published.
      const cost = money(4000, 26000, 100);
      const book = Math.round(cost * (0.45 + rand() * 0.4));
      const ask = Math.round(book * (1.25 + rand() * 0.3) / 50) * 50;
      ledger.set(serial, { cost, book });

      const note =
        readiness === 'NEEDS-PREP' ? pick(NOTES_PREP) :
        readiness === 'DOWN' ? pick(NOTES_DOWN) : null;

      const customer = out ? pick(CUSTOMERS) : null;
      const job_site = out ? `${pick(STREETS)}, ${pick(SITES)}` : null;

      const unit = {
        serial,
        asset_item: `A-${1000 + units.length + 1}`,
        brand,
        model,
        description: `${category} — ${brand} ${model}`,
        category,
        status: isLoaner ? 'LOANER' : 'RENTAL',
        unit_state,
        readiness,
        readiness_note: note,
        hours: unit_state === 'RETIRED' ? null : Math.round(200 + rand() * 3400),
        in_service: d(-Math.round(300 + rand() * 1500)),
        ask,   // schema 4 (D45): acquisition_cost and book do NOT ship. `ask` stays.
        rate_card: {                       // D17 — any of the four may be null
          full_day: money(150, 600, 5),
          weekend: units.length % 5 === 1 ? null : money(250, 900, 5),
          weekly: units.length % 7 === 3 ? null : money(400, 1600, 25),
          monthly: money(450, 2400, 25),
          // Long-term commitment rates: category-uniform, published verbatim from the
          // rate matrix (rounded to $5 there). One category carries nulls -> "—".
          long_term_6mo: LONG_TERM[catIdx].m6,
          long_term_12mo: LONG_TERM[catIdx].m12,
        },
        job_site,
        // schema 7 (D52): geocoded from job_site, so only an OUT unit has one.
        // A unit at home is not a place a truck goes.
        geo: geoFor(job_site),
        agreement,
        // D33: agreement customer for ON-RENT, placement customer for LOANER-OUT, else null (ON-DEMO too).
        customer: unit_state === 'ON-RENT' || isLoaner ? customer : null,
        reservations: [],                               // v2: the hold list is the truth (filled below)
        service_ticket: null,                           // schema 3: "S1001" when a ticket is open on this unit
        docs: [],                                       // D131: the unit's own photos (U-<serial>) — the website listing's set
        listing: null,                                  // D131: null | {state, price, url, photos}
      };

      units.push(unit);

      // One agreements row per ON-RENT unit. Loaner placements get none.
      if (unit_state === 'ON-RENT') {
        const cycles_billed = Math.round(1 + rand() * 14);
        const oneShot = rand() < 0.2;
        const periodEndOffset = -Math.round(rand() * 20);
        agreements.push({
          agreement: unit.agreement,
          customer,
          serial,
          cycle: oneShot ? 'ONE-SHOT' : '28D',
          cycle_rate: unit.rate_card.monthly,
          cycles_billed,
          cycles_max: oneShot ? 1 : (rand() < 0.3 ? cycles_billed + Math.round(1 + rand() * 5) : null),
          last_invoiced_period_start: d(periodEndOffset - 27),
          last_invoiced_period_end: d(periodEndOffset),
          last_invoice: invoiceNo(unit.agreement, cycles_billed),
          next_due: oneShot ? null : d(periodEndOffset + 28),
          job_site,
          customer_po: rand() < 0.4 ? `PO-${Math.round(10000 + rand() * 89999)}` : null,
          alerts: [],
          // schema 6. Agreements carry docs too, but there is no agreement
          // DETAIL sheet to render them on yet — the S1 site work is tickets
          // and leads only. The field is here so the contract is complete.
          docs: [],
        });
      }
    });
  });

  // --- shape the agreements array into the edge cases the UI must survive ----

  // A split cycle: invoice number with a ".1" suffix. Opaque string, never parsed.
  agreements[2].last_invoice = `${invoiceNo(agreements[2].agreement, agreements[2].cycles_billed)}.1`;
  agreements[2].alerts = ['split cycle — partial period billed'];

  // D108: who to call at the site. The engine picks site contact → bill-to
  // contact → ordered-by name, and says which (`source`). Most legacy Integra
  // agreements only ever carried an ordered-by name; some carry nothing.
  const CONTACTS = [['Dana Whitfield', 'site'], ['Marcus Bell', 'billing'], ['Priya Nair', 'ordered_by'], null];
  agreements.forEach((a, i) => {
    const pick = CONTACTS[i % CONTACTS.length];
    if (!pick) { a.contact = null; return; }
    const [name, source] = pick;
    a.contact = source === 'ordered_by'
      ? { name, phone: null, email: null, source }
      : { name, phone: `262-555-01${String(10 + i).slice(-2)}`, email: `${name.split(' ')[0].toLowerCase()}@example.com`, source };
  });

  // A bare QuickBooks invoice number instead of the R<agmt>-<cycle> form.
  agreements[5].last_invoice = '519665';

  // Past cycles_max — loud on the rentals view.
  agreements[7].cycles_max = agreements[7].cycles_billed - 1;
  agreements[7].alerts = ['past max cycles — confirm extension or pick up'];

  // A 28D row with no billing seed yet: next_due unknown, but the rate still
  // counts as recurring revenue (D21).
  agreements[3].cycle = '28D';
  agreements[3].next_due = null;
  agreements[3].alerts = ['no billing seed — next due unknown'];

  // D131: the website listing. One AVAILABLE unit LISTED with two crew photos (the first is the hero),
  // one UNLISTED with its price kept, and an ON-RENT unit LISTED — listed stays listed while it's out.
  {
    const home = units.filter((u) => u.unit_state === 'AVAILABLE');
    const slug = (x) => String(x).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const url = (u) => `/listings/used-${String(u.in_service).slice(0, 4)}-${slug(`${u.brand} ${u.model.replace(/ \d{4}$/, '')}`)}-${u.serial}`;
    const photo = (u, i, id) => ({ id, name: `Unit-${u.serial}-2026110${i}-0915.jpg`, kind: 'PHOTO', bytes: 182000 + i * 9100, added: d(-i), crew: true });
    const a = home[0], b = home[1], c = units.find((u) => u.unit_state === 'ON-RENT');
    a.docs = [photo(a, 1, 'a1b2c3d4e5f60718'), photo(a, 2, 'b2c3d4e5f6071829')];
    a.listing = { state: 'LISTED', price: Math.round(a.ask), url: url(a), photos: 2 };
    b.listing = { state: 'UNLISTED', price: Math.round(b.ask), url: url(b), photos: 0 };
    c.docs = [photo(c, 3, 'c3d4e5f60718293a')];
    c.listing = { state: 'LISTED', price: Math.round(c.ask), url: url(c), photos: 1 };
  }

  // The unbilled-rental alert: a unit out with no agreement number at all.
  const orphanUnit = units.find((u) => u.unit_state === 'ON-RENT' && u.agreement === agreements[10].agreement);
  orphanUnit.agreement = null;
  agreements[10] = {
    agreement: null,
    customer: orphanUnit.job_site ? pick(CUSTOMERS) : 'Unknown',
    serial: orphanUnit.serial,
    cycle: 'ONE-SHOT',
    cycle_rate: 0,
    cycles_billed: 0,
    cycles_max: null,
    last_invoiced_period_start: null,
    last_invoiced_period_end: null,
    last_invoice: null,
    next_due: null,
    job_site: orphanUnit.job_site,
    customer_po: null,
    alerts: ['UNBILLED RENTAL — unit is out with no agreement'],
    docs: [],
  };

  // D59: a rental written on WSS's own paper. Its `agreement` is a STRING —
  // "R092526A" — not an int, and the invoice off it is "R092526A-1" with no
  // second "R" bolted on the front. This row exists so every view that touches
  // an agreement id (the Rentals card, unit detail, the pick-up rows, the
  // billing block) is proven to render the id verbatim rather than parse it,
  // coerce it, or sort it against the legacy ints around it. Cycle 1 of an
  // open-ended 28D rental, so cycles_max stays null and the numbers stay honest.
  // It also carries the D59 CONTRACT doc — the signed rental agreement PDF,
  // vault-minted, which renders through the 📄 fallback like any unknown kind.
  const wssPaper = agreements[8];
  const wssPaperUnit = units.find((u) => u.agreement === wssPaper.agreement);
  wssPaper.agreement = WSS_PAPER_AGREEMENT;
  if (wssPaperUnit) wssPaperUnit.agreement = WSS_PAPER_AGREEMENT;
  wssPaper.cycle = '28D';
  wssPaper.cycles_billed = 1;
  wssPaper.cycles_max = null;
  wssPaper.last_invoice = invoiceNo(WSS_PAPER_AGREEMENT, 1);
  wssPaper.next_due = wssPaper.next_due || d(9);
  wssPaper.docs = [doc('5c1f7a2e08b4d963', '2026-09-25-RentalAgreement-R092526A.pdf', 'CONTRACT', 96410, -3)];

  // D44: one rentable unit with NO acquisition cost, in the full variant only.
  // The dollar-utilization bar must skip it on both sides and footnote it — the
  // empty variant keeps every cost so the no-footnote path is covered too.
  if (withServiceQueue) {
    const costless = units.find((u) => u.status === 'RENTAL' && u.unit_state === 'AVAILABLE');
    if (costless) ledger.delete(costless.serial);
  }

  // ------------------------------------------------------------- pick-ups (D32)
  // The customer released an out unit; it's still ON-RENT until a truck fetches it.
  const pickups = [];
  const pickupUnits = [];
  if (withServiceQueue) {
    const PU_NOTES = [
      'Customer called — released, unit at the dock',
      'Released Friday; site closes at 3',
      'Job wrapped early — call the plant before you roll',
    ];
    // D59: the WSS-paper unit leads this list on purpose. A pick-up row carries
    // an `agreement` of its own, so one of them has to be the string form or the
    // Dispatch path never proves it survives.
    const onRent = units.filter((u) => u.unit_state === 'ON-RENT' && u.agreement != null);
    const pu = [
      ...onRent.filter((u) => u.agreement === WSS_PAPER_AGREEMENT),
      ...onRent.filter((u) => u.agreement !== WSS_PAPER_AGREEMENT).slice(1, 3),
    ];
    pu.forEach((u, i) => {
      u.readiness = 'NEEDS-PICKUP';
      u.readiness_note = PU_NOTES[i];
      const ag = agreements.find((a) => a.agreement === u.agreement);
      pickupUnits.push(u);
      pickups.push({ serial: u.serial, model: `${u.brand} ${u.model}`, category: u.category, unit_state: u.unit_state,
        job_site: u.job_site, agreement: u.agreement, customer: ag ? ag.customer : null,
        billed_through: ag ? ag.last_invoiced_period_end : null, note: u.readiness_note });
    });
  }

  // ---------------------------------------------------------------- holds (v2)
  // Statuses are engine-computed in real life; here from today's date.
  const TODAY_STR = d(0);
  const status = (h) => (!h.start || !h.end || h.end < h.start) ? 'malformed'
    : h.end < TODAY_STR ? 'expired' : h.start > TODAY_STR ? 'future' : 'current';
  let holdSeq = 0;
  const hold = (u, startOff, endOff, extra = {}) => {
    const h = {
      id: `h${u.serial.slice(-4)}${String.fromCharCode(97 + holdSeq++ % 26)}`,
      held_by: pick(['Kevin', 'Matt']),
      customer: pick(CUSTOMERS),
      purpose: pick(['DEMO — Ixonia', 'quote hold', 'replacement for down unit', 'trade-show loaner']),
      start: d(startOff), end: d(endOff), created: d(Math.min(startOff, 0) - 2),
      ...extra,
    };
    h.status = status(h);
    u.reservations.push(h);
    return h;
  };
  const reservedUnits = units.filter((u) => u.unit_state === 'RESERVED');
  const availReady = units.filter((u) => u.unit_state === 'AVAILABLE' && u.readiness === 'READY');
  const onRent = units.filter((u) => u.unit_state === 'ON-RENT');
  const inShop = units.filter((u) => u.unit_state === 'IN-SHOP');

  hold(reservedUnits[0], -1, 3);                       // one CURRENT hold -> RESERVED
  hold(reservedUnits[1], -9, -3);                      // EXPIRED, still holding the unit (RESERVED)
  hold(reservedUnits[2], 0, 0);                        // four holds: current one-day + three future
  hold(reservedUnits[2], 4, 4);
  hold(reservedUnits[2], 7, 9);
  hold(reservedUnits[2], 14, 14);
  hold(availReady[0], 6, 6);                           // only FUTURE holds, unit stays AVAILABLE (the trap)
  hold(availReady[0], 8, 10);
  hold(onRent[0], 12, 12);                             // ON-RENT with two future holds (the 142812 case)
  hold(onRent[0], 20, 22);
  hold(inShop[0], 5, 3, { purpose: 'bad dates' });     // MALFORMED (end before start)
  // schema 5 §4: a DEMO hold a lead booked. The unit stays AVAILABLE (the hold
  // is future), and leads[].demo.hold_id points back at this id — which is the
  // ONLY thing that links the two.
  const demoHold = hold(availReady[1], 3, 3,
    { purpose: 'DEMO — customer site', customer: 'Cedar Ridge Foods', held_by: 'Kevin' });
  // everything else: zero holds

  // ------------------------------------------------ rental lifecycle (D64)
  // The agreement is the spine: PENDING -> ACTIVE -> OFF-RENT -> (ENDED, never
  // shipped). Every row carries the new keys; the legacy rows are ACTIVE with
  // the legacy moves (DELIVER out, PICKUP in). Ages are engine-computed in real
  // life — here they are written directly, never derived by the page.
  for (const a of agreements) {
    const days = a.agreement == null ? null : Math.round(10 + rand() * 300);
    Object.assign(a, {
      status: 'ACTIVE', lead: null,
      out_date: null, out_move: 'DELIVER', in_date: null, in_move: 'PICKUP',
      on_rent_since: days == null ? null : d(-days), days_on_rent: days,
      off_rent: null, delivery: null,
    });
  }
  const d64 = { deliver: null };
  if (withServiceQueue) {
    const released = new Set(pickups.map((p) => String(p.agreement)));
    const plain = agreements.filter((a) => a.agreement != null && !released.has(String(a.agreement)) && a.alerts.length === 0);
    // Three ACTIVE rows with a planned return: overdue, tomorrow, and none.
    if (plain[0]) plain[0].in_date = d(-1);
    if (plain[1]) { plain[1].in_date = d(1); plain[1].on_rent_since = d(0); plain[1].days_on_rent = 0; }
    // OFF-RENT / CUSTOMER-RETURN — the clock is stopped, the machine is still
    // at the customer's until they drive it back. D7: the cycle it was in bills
    // in full, so cycles_max is capped at what was billed.
    const custReturn = plain[3];
    if (custReturn) Object.assign(custReturn, { status: 'OFF-RENT', in_move: 'CUSTOMER-RETURN', off_rent: d(-2),
      cycles_max: custReturn.cycles_billed, next_due: null });
    // OFF-RENT / PICKUP — the released unit whose m-pu row is already claimed.
    const offPickup = pickups[1] && agreements.find((a) => a.agreement === pickups[1].agreement);
    if (offPickup) Object.assign(offPickup, { status: 'OFF-RENT', off_rent: d(-1),
      cycles_max: offPickup.cycles_billed, next_due: null });

    // Two PENDING rentals on units at home. No invoice, no clock, no next_due.
    const pending = (u, extra) => {
      const a = {
        agreement: extra.agreement, customer: extra.customer, serial: u.serial,
        cycle: extra.cycle, cycle_rate: extra.cycle_rate, cycles_billed: 0, cycles_max: extra.cycle === 'ONE-SHOT' ? 1 : null,
        last_invoiced_period_start: null, last_invoiced_period_end: null, last_invoice: null, next_due: null,
        job_site: extra.job_site, customer_po: extra.customer_po || null, alerts: [],
        docs: extra.docs || [],
        status: 'PENDING', lead: extra.lead || null,
        out_date: extra.out_date, out_move: extra.out_move, in_date: extra.in_date, in_move: extra.in_move,
        on_rent_since: null, days_on_rent: null, off_rent: null, delivery: extra.delivery || null,
      };
      agreements.push(a);
      u.pending_agreement = a.agreement;
      // The implied RENTAL hold. Not releasable — the engine refuses an agmt: id.
      hold(u, 0, 0, { id: `agmt:${a.agreement}`, held_by: 'agreement', customer: a.customer, purpose: 'RENTAL',
        start: a.out_date, end: a.in_date || a.out_date, created: null });
      const h = u.reservations[u.reservations.length - 1];
      h.status = status(h);
      if (h.status === 'current' && u.unit_state === 'AVAILABLE') u.unit_state = 'RESERVED';   // D28
      return a;
    };
    const dlUnit = availReady[4];
    const puUnit = availReady[5];
    if (dlUnit) {
      const id = 'R092826A';
      d64.deliver = pending(dlUnit, {
        agreement: id, customer: 'Ironwood Packaging', lead: 'L1008',
        cycle: '28D', cycle_rate: dlUnit.rate_card.monthly,
        job_site: '2200 S Kinnickinnic Ave, Milwaukee WI', customer_po: 'PO-77120',
        out_date: d(1), out_move: 'DELIVER', in_date: d(29), in_move: 'PICKUP',
        delivery: { id: `m-dl-${id}`, driver: 'Kevin', rig: 'TRAILER-6000', date: d(1), status: 'SCHEDULED' },
        docs: [doc('7a0d2c94e1b3f5a8', `2026-09-28-RentalAgreement-${id}.pdf`, 'CONTRACT', 88213, -1)],
      });
      d64.deliverUnit = dlUnit;
    }
    if (puUnit) {
      // Out date YESTERDAY and still PENDING: the tile has to say so, in red.
      pending(puUnit, {
        agreement: 'R092326B', customer: 'Harbor Line Logistics',
        cycle: 'ONE-SHOT', cycle_rate: puUnit.rate_card.weekly || puUnit.rate_card.monthly,
        job_site: 'Harbor Line DC, Kenosha WI',
        out_date: d(-1), out_move: 'CUSTOMER-PICKUP', in_date: d(6), in_move: 'CUSTOMER-RETURN',
      });
    }
  }
  for (const u of units) if (!('pending_agreement' in u)) u.pending_agreement = null;
  for (const a of agreements) if (!('contact' in a)) a.contact = null;   // D108: always present, may be null

  // Schema 3: the list is the ONLY source. No `reservation` singular is emitted.
  for (const u of units) u.reservations.sort((a, b) => a.start.localeCompare(b.start));
  const rollupRow = (u, h) => ({ serial: u.serial, model: `${u.brand} ${u.model}`, category: u.category,
    id: h.id, held_by: h.held_by, customer: h.customer, purpose: h.purpose, start: h.start, end: h.end });
  const reservations = { upcoming: [], expired: [] };
  for (const u of units) for (const h of u.reservations) {
    if (h.status === 'expired') reservations.expired.push(rollupRow(u, h));
    else reservations.upcoming.push({ ...rollupRow(u, h), status: h.status });
  }
  reservations.upcoming.sort((a, b) => a.start.localeCompare(b.start));
  reservations.expired.sort((a, b) => a.start.localeCompare(b.start));

  // -------------------------------------------------- service queue (schema 3)
  // Hand-built, not generated: §9 of the work order names the exact cases the
  // Service tab has to survive, and a random walk can't promise them.
  const service_queue = [];
  const dispatch = [];
  const dispatch_warnings = [];
  let damageTicket = null;   // D126 — set inside, read by buildWorkOrders

  if (withServiceQueue) {
    // The two fleet machines that carry tickets: one DOWN in the shop, one that
    // failed in the field while it's still out on rent.
    const shopDown = units.find((u) => u.unit_state === 'IN-SHOP' && u.readiness === 'DOWN');
    const outOnRent = units.find((u) => u.unit_state === 'ON-RENT' && u.readiness === 'READY' && u.agreement != null);

    let seq = 1000;
    const ticket = (t) => {
      const id = `S${++seq}`;
      const opened = t.opened != null ? t.opened : -Math.round(2 + rand() * 20);
      const stage_since = t.stage_since != null ? t.stage_since : Math.min(0, opened + Math.round(rand() * 4));
      const row = {
        ticket: id,
        status: 'OPEN',
        stage: 'RECEIVED',
        machine_owner: 'CUSTOMER',
        customer: pick(CUSTOMERS),
        serial: null,
        equipment: `${pick(BRANDS)} ${pick(MODELS)}`,
        issue: 'needs a look',
        priority: 'MEDIUM',
        site: pick(SITES),
        location: 'IN-SHOP',
        intake_move: 'CUSTOMER-DROP',
        return_move: 'CUSTOMER-PICKUP',
        assigned: null,
        scheduled: null,
        opened: d(opened),
        opened_by: pick(['Matt', 'Kevin', 'Josh', 'Zac']),
        stage_since: d(stage_since),
        age_days: -opened,
        quote: null,
        parts: null,
        machinio_ref: null,
        closed: null,
        // v2.4: the ticket body as {ts, who, text}, oldest first. Most tickets
        // have none — an empty log must render the empty state, not a gap.
        log: [],
        // schema 6: the ticket's paperwork. Most tickets have none — an empty
        // docs[] must render NOTHING at all, not an empty box.
        docs: [],
        // D79: the customer parts order — null on every ticket without one (the engine ships the key).
        order: null,
        // D81: the customer clock. waiting_days = calendar days in WAITING-ON-CUSTOMER (null elsewhere),
        // dormant = more than 14 of them, close_reason = "NO-RESPONSE" on an engine-closed dormant ticket.
        waiting_days: null, dormant: false, close_reason: null,
        // D126: the W-number a rental-damage ticket was opened from — null on every other ticket.
        damage_wo: null,
        ...t,
      };
      delete row.unit;
      // The day offsets above are NUMBERS for convenience at the call site; the
      // spread would leave them in the snapshot as "-1". Convert after merging.
      row.opened = d(opened);
      row.stage_since = d(stage_since);
      row.age_days = -opened;
      // D62: CLOSED rows carry closed_age_days (engine-computed calendar days);
      // OPEN rows carry null. Pass `closedDays` and both fields follow from it.
      if (t.closedDays != null) {
        row.status = 'CLOSED';
        row.stage = 'COMPLETE';
        row.closed = d(-t.closedDays);
      }
      delete row.closedDays;
      row.closed_age_days = row.status === 'CLOSED' ? (t.closedDays != null ? t.closedDays : 0) : null;
      // D81: derived the engine's way — from stage_since, calendar days, only while OPEN in WAITING-ON-CUSTOMER.
      if (row.status === 'OPEN' && row.stage === 'WAITING-ON-CUSTOMER') {
        row.waiting_days = t.waiting_days != null ? t.waiting_days : -stage_since;
        row.dormant = row.waiting_days > 14;
      }
      // schema 7 (D52): geocoded from `site`. A machine already on our bench
      // has nowhere to send a truck, so an IN-SHOP ticket carries geo: null
      // however good its address is — the engine ships it that way too.
      row.geo = row.location === 'IN-SHOP' ? null : geoFor(row.site);
      // A ticket on one of OUR machines points back at the unit, and the unit
      // points at the ticket (D35) — both directions, or the wrench chip lies.
      if (t.unit) {
        row.machine_owner = 'WSS';
        row.serial = t.unit.serial;
        row.equipment = `${t.unit.brand} ${t.unit.model}`;
        if (row.status === 'OPEN') t.unit.service_ticket = id;
      }
      service_queue.push(row);
      return row;
    };

    // 1 — RECEIVED, HIGH, customer machine still at their plant: we go get it. (SERVICE-IN below)
    const t1 = ticket({
      stage: 'RECEIVED', priority: 'HIGH', customer: 'Ironwood Packaging',
      equipment: 'Nordvale SC-2400 (customer owned)', issue: 'Scrubber dead — no power at key switch, whole line is mopping by hand',
      location: 'AT-CUSTOMER', site: 'Watertown WI', intake_move: 'PICKUP', return_move: 'DELIVER',
      opened: -1, assigned: 'Josh',
      log: logOf([
        [ts(-1, '07:42'), 'Kevin', 'opened by Kevin (RECEIVED, PHONE): Scrubber dead, no power at the key switch. Whole line is mopping by hand.'],
        // An imported row with no author and only a day — both shapes the site
        // has to render verbatim.
        [ts(-1), null, 'import note: called the shop line at 07:38, asked for Josh by name.'],
        [ts(0, '08:15'), 'Josh', 'Josh: Truck is booked for this afternoon. Bringing the spare key switch and a charger just in case.'],
      ]),
      // Two kinds and two icons on one ticket: the work order Josh drives with
      // and the photo the customer texted in.
      docs: [
        doc('4f2a91c07be3d518', '2026-09-07-Ironwood-Workorder.pdf', 'WORKORDER', 18442, -1, true),
        doc('a10c73be9d4f2205', 'key-switch-panel.jpg', 'PHOTO', 1874300, -1, false),
      ],
    });

    // 2 — CONTACTED on one of ours, DOWN in the shop.
    ticket({
      stage: 'CONTACTED', unit: shopDown, customer: 'WSS',
      issue: 'Traction motor pulled — checking the controller before we order',
      location: 'IN-SHOP', intake_move: 'NONE', return_move: 'NONE',
      priority: 'MEDIUM', assigned: 'Zac', opened: -9,
    });

    // 3 — WAITING-ON-CUSTOMER: customer machine, quote sent, waiting on their yes.
    ticket({
      stage: 'WAITING-ON-CUSTOMER', customer: 'Fairmont Dairy', equipment: 'Halstead R-660 (customer owned)',
      issue: 'Squeegee frame bent, deck actuator leaking', location: 'IN-SHOP',
      intake_move: 'CUSTOMER-DROP', return_move: 'CUSTOMER-PICKUP', assigned: 'Josh', opened: -12,
      quote: { number: 'Q-2211', amount: 2480, sent: d(-6), approved: null },
      machinio_ref: 'MCH-74210',
      docs: [doc('ab0b83a1b88c21ff', '2026-09-02-FairmontDairy-Quote.pdf', 'QUOTE', 25602, -6, false)],
    });

    // 4 — WAITING-ON-PARTS: the wait state that eats a shop.
    ticket({
      stage: 'WAITING-ON-PARTS', customer: 'Lakeshore Beverage', equipment: 'Meridian T-500 (customer owned)',
      issue: 'Pump assembly failed', location: 'IN-SHOP', intake_move: 'CUSTOMER-DROP',
      return_move: 'DELIVER', assigned: 'Zac', opened: -18, scheduled: d(4),
      quote: { number: 'Q-2198', amount: 1140, sent: d(-15), approved: d(-13) },
      parts: 'Pump assy 41-2207 — ETA Thursday, backordered once already',
      // D79: IN-TRANSIT — the AP sweep matched the vendor invoice (PO = the S-number) and stamped UPS.
      stage_since: -13, age_in_stage_days: 13,
      order: { state: 'IN-TRANSIT', vendor: 'RPS', vendor_ref: 'SO0001234', ordered: d(-13), tracking: '1Z999AA10198765430',
        carrier: 'UPS', delivered: null, note: 'Pump assy 41-2207, backordered once' },
      log: logOf([
        [ts(-13, '11:02'), 'Zac', 'Zac: Quote approved over the phone. Pump ordered.'],
        [ts(-4, '16:30'), null, 'supplier note: backordered a second time, new ETA Thursday.'],
      ]),
      docs: [
        doc('c93de4470a1b6688', 'pump-assy-41-2207-parts.pdf', 'PARTS-LIST', 7180, -15),
        doc('0d5e1fa2c7b39940', '2026-08-25-Lakeshore-PM.pdf', 'PM-REPORT', 44100, -15),
      ],
    });

    // 4b — READY-TO-SCHEDULE (D48): approval + parts in hand, we owe them a date. Our court.
    ticket({
      stage: 'READY-TO-SCHEDULE', customer: 'Northgate Foods', equipment: 'Halstead R-440 (customer owned)',
      issue: 'Vac motor replacement — parts on the shelf, needs a truck day', location: 'AT-CUSTOMER',
      intake_move: 'NONE', return_move: 'NONE', assigned: null, opened: -8,
      quote: { number: 'Q-2230', amount: 615, sent: d(-6), approved: d(-2) },
      parts: 'Vac motor 22-0410 — received',
      // D79: DELIVERED but the ticket is still OPEN — the move out of WAITING-ON-PARTS stamped it.
      stage_since: -2, age_in_stage_days: 2,
      order: { state: 'DELIVERED', vendor: 'NILFISK', vendor_ref: 'NF-448120', ordered: d(-6), tracking: null,
        carrier: null, delivered: d(-2), note: null },
      log: logOf([
        [ts(-2, '09:15'), 'Matt', 'Matt: approved by email. Motor came in this morning.'],
      ]),
    });
    // 5 — IN-PROGRESS on one of ours that is OUT ON RENT: a field call, no truck move.
    ticket({
      stage: 'IN-PROGRESS', unit: outOnRent, customer: outOnRent ? outOnRent.customer : 'WSS',
      issue: 'Brush motor cutting out under load — customer kept it, we go to it',
      location: 'AT-CUSTOMER', site: outOnRent ? outOnRent.job_site : null,
      intake_move: 'NONE', return_move: 'NONE', assigned: 'Josh', opened: -3, scheduled: d(1),
      priority: 'HIGH',
    });

    // 6 — READY-TO-INVOICE: done on the bench, we drive it back. (SERVICE-OUT below)
    const t6 = ticket({
      stage: 'READY-TO-INVOICE', customer: 'Cedar Ridge Manufacturing',
      equipment: 'Ironline BX-40 (customer owned)', issue: 'Annual service + new squeegees',
      location: 'IN-SHOP', site: 'Oconomowoc WI', intake_move: 'PICKUP', return_move: 'DELIVER',
      assigned: 'Zac', opened: -21,
      quote: { number: 'Q-2185', amount: 860, sent: d(-19), approved: d(-18) },
    });

    // 7 — COMPLETE + CLOSED this week: draws in the COMPLETE column AND the
    // Completed strip (D62 — the column is the week, the strip is the archive).
    ticket({
      customer: 'Dorsey Plastics',
      equipment: 'Cascade Clean SW-900 (customer owned)', issue: 'Charger fault, replaced onboard charger',
      location: 'IN-SHOP', intake_move: 'CUSTOMER-DROP', return_move: 'CUSTOMER-PICKUP',
      assigned: 'Josh', opened: -26, closedDays: 2, stage_since: -2,
      quote: { number: 'Q-2170', amount: 1320, sent: d(-24), approved: d(-23) },
      machinio_ref: 'MCH-73988',
    });

    // 8 — a second RECEIVED card, LOW, no truck involved at any point.
    ticket({
      stage: 'RECEIVED', priority: 'LOW', customer: 'Maplewood Schools',
      equipment: 'Nordvale BX-27 (customer owned)', issue: 'Dropping water on the right side',
      location: 'IN-SHOP', intake_move: 'CUSTOMER-DROP', return_move: 'CUSTOMER-PICKUP', opened: -4,
    });

    // 9 — a second IN-PROGRESS card so a column isn't always one deep.
    ticket({
      stage: 'IN-PROGRESS', customer: 'Granite Peak Warehouse', equipment: 'Meridian R-880 (customer owned)',
      issue: 'Wheel drive noise; teardown started', location: 'IN-SHOP',
      intake_move: 'CUSTOMER-DROP', return_move: 'CUSTOMER-PICKUP', assigned: 'Zac', opened: -7,
    });

    // 10 — SCHEDULED (D42): parts are in and the day is booked, but nobody has
    // picked up a wrench yet. Without this the SCHEDULED column is never drawn
    // with anything in it.
    ticket({
      stage: 'SCHEDULED', customer: 'Redtail Automotive', equipment: 'Cascade Clean T-500 (customer owned)',
      issue: 'Drive belt + idler pulley — parts in, on the bench Tuesday',
      location: 'IN-SHOP', intake_move: 'CUSTOMER-DROP', return_move: 'DELIVER',
      assigned: 'Josh', opened: -10, scheduled: d(3),
      quote: { number: 'Q-2205', amount: 640, sent: d(-8), approved: d(-6) },
    });

    // 11 + 12 — NEEDS-QUOTE (D47): diagnosed, and now the ball is in OUR court
    // because Matt owes them a number. Two of them, so the new column is never
    // one deep — and both CUSTOMER-owned, because a WSS machine can never take
    // this stage (nobody quotes us to us).
    ticket({
      stage: 'NEEDS-QUOTE', customer: 'Birchwood Cold Storage',
      equipment: 'Halstead SW-900 (customer owned)',
      issue: 'Both drive motors worn — priced the pair, waiting on Matt for the number',
      location: 'IN-SHOP', intake_move: 'CUSTOMER-DROP', return_move: 'CUSTOMER-PICKUP',
      assigned: 'Josh', opened: -6, stage_since: -2, priority: 'HIGH',
      log: logOf([
        [ts(-6, '13:20'), 'Matt', 'opened by Matt (RECEIVED): Dropped off. Customer says it crawls and pulls right.'],
        [ts(-5, '09:05'), 'Josh', 'Josh RECEIVED \u2192 CONTACTED: Called Dana, confirmed they want it looked at before any work.'],
        [ts(-4, '15:48'), 'Josh', 'Josh: Pulled both drive motors. Left one has scored brushes and the commutator is pitted; right one is worn but serviceable for now. Recommend replacing the pair \u2014 doing one and coming back costs them a second teardown.'],
        [ts(-2, '10:12'), 'Josh', 'Josh CONTACTED \u2192 NEEDS-QUOTE: Parts priced, labour is about six hours. Matt owes them a number.'],
      ]),
    });
    ticket({
      stage: 'NEEDS-QUOTE', customer: 'Stillman Foundry',
      equipment: 'Ironline R-660 (customer owned)',
      issue: 'Deck rebuild — teardown done, parts list handed over',
      // D52 §4: a real-looking site the geocoder MISSED -> geo: null -> it shows
      // in the off-map list with its raw address, which is how Matt finds the
      // ones to fix in the vault. Do not add Portage to GEO to "fix" this test.
      location: 'AT-CUSTOMER', site: 'Portage WI', intake_move: 'PICKUP', return_move: 'DELIVER',
      assigned: 'Zac', opened: -13, stage_since: -5, priority: 'LOW',
    });

    // D62 — the 90-day archive. Closed ages spread 5…80 days: one more inside
    // the week (so the column is two deep), the rest only in the Completed
    // strip. One is ours, so the Fleet chip has a row there too; a couple carry
    // paperwork, because the strip's whole point is getting the work order back.
    const closedOld = (closedDays, o) => ticket({
      location: 'IN-SHOP', intake_move: 'CUSTOMER-DROP', return_move: 'CUSTOMER-PICKUP',
      opened: -(closedDays + 6 + Math.round(rand() * 10)), stage_since: -closedDays, closedDays, ...o,
    });
    closedOld(5, { customer: 'Harbor Point Logistics', equipment: 'Meridian R-440 (customer owned)',
      issue: 'Brush deck lift actuator replaced', assigned: 'Zac' });
    closedOld(12, { customer: 'Silverline Cold Storage', equipment: 'Halstead T-500 (customer owned)',
      issue: 'Solution pump + filter screen', assigned: 'Zac',
      parts: 'Solution pump 18-3302 — installed',
      log: logOf([
        [ts(-15, '10:40'), 'Zac', 'Zac: Pump seized, filter screen packed solid. Swapped both, ran it 20 min, no leaks.'],
      ]),
      docs: [
        doc('5be17c02d94a3f60', 'solution-pump-18-3302-parts.pdf', 'PARTS-LIST', 6120, -16),
        doc('e8a4410c7f2b9d13', '2026-08-29-Silverline-Workorder.pdf', 'WORKORDER', 20988, -12),
      ] });
    closedOld(19, { unit: units.find((u) => u.unit_state === 'AVAILABLE' && u.readiness === 'READY' && !u.service_ticket),
      customer: 'WSS', issue: 'Pre-rental PM — squeegee blades, vac hose', assigned: 'Josh', return_move: 'NONE', intake_move: 'NONE' });
    closedOld(23, { customer: 'Maplewood Schools', equipment: 'Nordvale SC-1800 (customer owned)',
      issue: 'Won\'t hold charge — batteries load-tested, two cells replaced', assigned: 'Josh',
      docs: [doc('7c3f9a18e20d4b55', '2026-08-18-Maplewood-Quote.pdf', 'QUOTE', 24110, -30)] });
    closedOld(34, { customer: 'Juniper Metalworks', equipment: 'Ironline BX-27 (customer owned)',
      issue: 'Annual PM', assigned: null });
    closedOld(47, { customer: 'Quarry Road Aggregates', equipment: 'Cascade Clean R-880 (customer owned)',
      issue: 'Drive tire + hub bearing', assigned: 'Zac' });
    closedOld(61, { customer: 'Fairmont Dairy', equipment: 'Halstead SW-900 (customer owned)',
      issue: 'Recovery tank float switch', assigned: 'Josh' });
    closedOld(80, { customer: 'Lakeshore Beverage', equipment: 'Meridian T-500 (customer owned)',
      issue: 'Squeegee assembly rebuild', assigned: 'Zac' });
    // D70: a closed FLEET ticket on the first unit out on rent — the same machine
    // W1004 + W1005 land on, so its unit page has a Service history of three
    // (two work orders + this). Filed on the serial, the way the catch wants it.
    closedOld(26, { unit: units.find((u) => u.unit_state === 'ON-RENT'), customer: 'WSS',
      issue: 'Field call — drive wheel drags, brake adjusted on site', assigned: 'Josh',
      location: 'AT-CUSTOMER', intake_move: 'NONE', return_move: 'NONE' });

    // D79 — an ORDERED customer parts order, no tracking yet. Pushed by hand
    // (not through ticket()) so it draws nothing from the RNG: every mock
    // value after this point stays exactly what it was before D79.
    {
      const base = service_queue.find((t) => t.stage === 'WAITING-ON-PARTS');
      service_queue.push({
        ...base, ticket: `S${++seq}`, customer: 'Pinecrest Bottling', equipment: 'Halstead SC-2400 (customer owned)',
        issue: 'Brush deck motor burnt — new motor on order', site: 'Watertown WI', location: 'IN-SHOP',
        intake_move: 'CUSTOMER-DROP', return_move: 'CUSTOMER-PICKUP', assigned: 'Josh', scheduled: null,
        opened: d(-5), stage_since: d(-1), age_days: 5, age_in_stage_days: 1, priority: 'MEDIUM',
        quote: { number: 'Q-2236', amount: 905, sent: d(-4), approved: d(-2) },
        parts: 'Brush motor 33-1180', log: [], docs: [], geo: null,
        order: { state: 'ORDERED', vendor: 'TENNANT', vendor_ref: null, ordered: d(-1), tracking: null,
          carrier: null, delivered: null, note: 'Brush motor 33-1180 x1' },
      });
    }

    // D81 — one dormant ticket (quiet 23 days: off the board, in the 💤 Dormant
    // row) and one the engine closed NO-RESPONSE (in the Completed strip). Both
    // pushed by hand so nothing after this point moves on the RNG.
    {
      const base = service_queue.find((t) => t.stage === 'WAITING-ON-CUSTOMER' && t.status === 'OPEN');
      service_queue.push({
        ...base, ticket: `S${++seq}`, customer: 'Ridgeway Storage', equipment: 'Nordvale SC-1500 (customer owned)',
        issue: 'Vac motor + squeegee — quote sent, no answer', site: 'Hartland WI', location: 'AT-CUSTOMER',
        intake_move: 'NONE', return_move: 'NONE', assigned: null, scheduled: null,
        opened: d(-31), stage_since: d(-23), age_days: 31, age_in_stage_days: 17, priority: 'LOW',
        quote: { number: 'Q-2204', amount: 740, sent: d(-23), approved: null },
        parts: null, log: [], docs: [], geo: geoFor('Hartland WI'), order: null,
        waiting_days: 23, dormant: true, close_reason: null,
      });
      const done = service_queue.find((t) => t.status === 'CLOSED' && t.machine_owner === 'CUSTOMER');
      service_queue.push({
        ...done, ticket: `S${++seq}`, customer: 'Grafton Pallet Co', equipment: 'Ironline BX-20 (customer owned)',
        issue: 'Charger fault — quote sent, never heard back', site: 'Grafton WI', location: 'AT-CUSTOMER',
        intake_move: 'NONE', return_move: 'NONE', assigned: null, scheduled: null,
        opened: d(-78), stage_since: d(-9), age_days: 78, closed: d(-9), closed_age_days: 9,
        quote: { number: 'Q-2150', amount: 310, sent: d(-69), approved: null },
        parts: null, log: [], docs: [], geo: null, order: null,
        waiting_days: null, dormant: false, close_reason: 'NO-RESPONSE',
      });
    }

    // ------------------------------------------------------------- dispatch board
    const move = (m) => {
      dispatch.push({
        id: m.id, kind: m.kind, source: m.source,
        serial: m.serial != null ? m.serial : null,
        ticket: m.ticket != null ? m.ticket : null,
        what: m.what, customer: m.customer, address: m.address,
        date: m.date != null ? m.date : null,
        billed_through: m.billed_through != null ? m.billed_through : null,
        driver: m.driver != null ? m.driver : null,
        rig: m.rig != null ? m.rig : null,
        status: m.status, note: m.note != null ? m.note : null,
        done: m.done != null ? m.done : null,
        // D64: every row carries it — the R-number on RENTAL-DELIVER and
        // RENTAL-RETURN rows, null on the rest. Opaque (D59).
        agreement: m.agreement != null ? m.agreement : null,
        geo: geoFor(m.address),          // schema 7 (D52), from `address`
      });
    };

    // RENTAL-RETURN, OPEN — the first released unit, straight off pickups[].
    if (pickupUnits[0]) {
      const p = pickups[0];
      move({ id: `m-pu-${p.serial}`, kind: 'PICKUP', source: 'RENTAL-RETURN', serial: p.serial, agreement: p.agreement,
        what: `${p.model} #${p.serial} off-rent`, customer: p.customer, address: p.job_site,
        date: null, billed_through: p.billed_through, status: 'OPEN', note: p.note });
    }
    // RENTAL-RETURN, SCHEDULED — the second, already claimed.
    if (pickupUnits[1]) {
      const p = pickups[1];
      move({ id: `m-pu-${p.serial}`, kind: 'PICKUP', source: 'RENTAL-RETURN', serial: p.serial, agreement: p.agreement,
        what: `${p.model} #${p.serial} off-rent`, customer: p.customer, address: p.job_site,
        date: d(1), billed_through: p.billed_through, driver: 'Josh', rig: 'JOSH-LIFTGATE',
        status: 'SCHEDULED', note: p.note });
    }
    // RENTAL-DELIVER, SCHEDULED (D64) — derived from the PENDING agreement,
    // claimed by Kevin. No Cancel: it is not MANUAL. Done on it IS the OUT.
    if (d64.deliver) {
      const a = d64.deliver;
      const u = d64.deliverUnit;
      move({ id: a.delivery.id, kind: 'DELIVER', source: 'RENTAL-DELIVER', serial: a.serial, agreement: a.agreement,
        what: `${u.brand} ${u.model} #${u.serial}`, customer: a.customer, address: a.job_site,
        date: a.delivery.date, driver: a.delivery.driver, rig: a.delivery.rig, status: 'SCHEDULED',
        note: a.customer_po ? `PO ${a.customer_po}` : null });
    }
    // pickups[2] is deliberately NOT on the board: the engine hasn't spawned its
    // row yet. The Dispatch view has to say so rather than let it go quiet.

    // SERVICE-IN, OPEN — ticket 1 said "we pick it up".
    move({ id: 'm-si-2201', kind: 'PICKUP', source: 'SERVICE-IN', ticket: t1.ticket,
      what: `${t1.equipment} in for repair`, customer: t1.customer, address: t1.site,
      date: d(0), status: 'OPEN', note: 'Dock closes at 2, ask for Ray' });

    // SERVICE-OUT, SCHEDULED — ticket 6 goes home. Shares a rig+day with the manual run below.
    move({ id: 'm-so-2202', kind: 'DELIVER', source: 'SERVICE-OUT', ticket: t6.ticket,
      what: `${t6.equipment} back to customer`, customer: t6.customer, address: t6.site,
      date: d(2), driver: 'Kevin', rig: 'TRAILER-6000', status: 'SCHEDULED' });

    // MANUAL, SCHEDULED — same rig, same day. This is the dispatch_warnings pair.
    move({ id: 'm-a1b2c3', kind: 'DELIVER', source: 'MANUAL', serial: units.find((u) => u.unit_state === 'AVAILABLE').serial,
      what: 'Demo unit out to the Beloit plant', customer: 'Quarry Road Aggregates', address: 'Beloit WI',
      date: d(2), driver: 'Kevin', rig: 'TRAILER-6000', status: 'SCHEDULED', note: 'Kevin riding along for the walkthrough' });

    dispatch_warnings.push({ rig: 'TRAILER-6000', date: d(2), ids: ['m-so-2202', 'm-a1b2c3'] });

    // MANUAL, DELIVER, OPEN — unclaimed, and dated LATER than the open pick-ups
    // below it, so the board demonstrates D46: deliveries lead regardless of date.
    move({ id: 'm-de-2203', kind: 'DELIVER', source: 'MANUAL',
      what: 'Loaner out to the Jefferson plant', customer: 'Juniper Metalworks', address: 'Jefferson WI',
      date: d(4), status: 'OPEN', note: 'They open at 6; ask for the maintenance lead' });

    // MANUAL, DONE — a parts run, no unit and no ticket. Lingers 7 days.
    move({ id: 'm-d4e5f6', kind: 'PICKUP', source: 'MANUAL',
      what: 'Parts pickup — Milwaukee supplier', customer: 'Halstead Parts Depot', address: 'Milwaukee WI',
      date: d(-2), driver: 'Zac', rig: 'JOSH-LIFTGATE', status: 'DONE', done: d(-2),
      note: 'Picked up both pump assemblies' });

  // D126 — the rental-damage handoff. W1008 (built with the work orders below)
  // closed three days ago with damage marked and a renter on record, so the
  // engine opened this ticket: WSS-owned, the RENTER as customer, NEEDS-QUOTE,
  // the damage block in `parts`, no price anywhere. The LAST home-and-ready
  // unit with no ticket, so the fixtures that take the first one don't move.
  {
    const homeReady = units.filter((u) => u.unit_state === 'AVAILABLE' && u.readiness === 'READY' && !u.service_ticket && !(u.reservations || []).length);
    const dmgUnit = homeReady[homeReady.length - 1];
    if (dmgUnit) {
      const renter = { agreement: 'R102126A', customer: 'Lakeshore Beverage' };
      const block = ['Rental damage from W1008:', `- 1 × ${dmgUnit.brand === 'Kodiak' ? 'KODIAK' : 'FACTORY-CAT'} 290-1100 — Transaxle`,
        `- 2 × ${dmgUnit.brand === 'Kodiak' ? 'KODIAK' : 'FACTORY-CAT'} 21-422S — Squeegee blade rear`, 'Labor: 2.5 h (damage)',
        'Finding: Main power / key switch — PROBLEM (key snapped off in the switch)'].join('\n');
      const t = ticket({
        machine_owner: 'WSS', serial: dmgUnit.serial, customer: renter.customer,
        equipment: `${dmgUnit.brand} ${dmgUnit.model} s/n ${dmgUnit.serial}`,
        issue: `Rental damage — W1008 — ${renter.customer} (${renter.agreement}): 2 part lines, 2.5 h labor, 1 finding`,
        stage: 'NEEDS-QUOTE', opened: -3, stage_since: -3, priority: 'MEDIUM', location: 'IN-SHOP',
        intake_move: 'NONE', return_move: 'NONE', site: null, opened_by: 'Matt', parts: block, damage_wo: 'W1008',
        log: [{ ts: `${d(-3)} 16:10`, who: 'engine', text: `opened from W1008 close — rental damage, ${renter.customer}` }],
      });
      dmgUnit.service_ticket = t.ticket;
      damageTicket = { ticket: t.ticket, serial: dmgUnit.serial, renter };
    }
  }
  }

  // The nine-stage rollup the Service tab draws its column counts from.
  // COMPLETE is "closed in the last 7 days", not an open-work count (CLAUDE.md).
  const SERVICE_STAGES = ['RECEIVED', 'CONTACTED', 'NEEDS-QUOTE', 'WAITING-ON-CUSTOMER', 'WAITING-ON-PARTS', 'READY-TO-SCHEDULE', 'SCHEDULED', 'IN-PROGRESS', 'READY-TO-INVOICE', 'COMPLETE'];
  const service_summary = {
    // COMPLETE still means closed <= 7 days (D62), whatever the window carries.
    // D81: every count leaves dormant tickets out; `dormant` carries them on their own.
    open_by_stage: Object.fromEntries(SERVICE_STAGES.map((s) => [s, service_queue.filter(
      (t) => t.stage === s && (s === 'COMPLETE' ? t.status === 'CLOSED' && t.closed_age_days <= 7 : t.status === 'OPEN' && !t.dormant)).length])),
    open_customer: service_queue.filter((t) => t.status === 'OPEN' && !t.dormant && t.machine_owner === 'CUSTOMER').length,
    open_wss: service_queue.filter((t) => t.status === 'OPEN' && !t.dormant && t.machine_owner === 'WSS').length,
    closed_window_days: 90,                                                       // D62
    closed_in_window: service_queue.filter((t) => t.status === 'CLOSED').length,  // D62
    dormant: service_queue.filter((t) => t.status === 'OPEN' && t.dormant).length, // D81
    dormant_after_days: 14,                                                       // D81
    dormant_close_days: 60,                                                       // D81
  };

  // -------------------------------------------------------------------- billing
  const billable = agreements.filter((a) => a.next_due && a.agreement);
  const due_next_7_days = billable.slice(0, 5).map((a, i) => ({
    agreement: a.agreement,
    customer: a.customer,
    serial: a.serial,
    amount: a.cycle_rate,
    due: d(i + 1),
  }));
  const created_last_run = billable.slice(5, 8).map((a) => ({
    invoice: invoiceNo(a.agreement, a.cycles_billed + 1),
    agreement: a.agreement,
    customer: a.customer,
    amount: a.cycle_rate,
    period_start: a.last_invoiced_period_end,
    period_end: d(0),
  }));

  // ------------------------------------------- readiness aging (D56, schema 7)
  // Runs LAST, on purpose: everything above (holds, pick-ups, tickets) picks its
  // units by unit_state and readiness, so a readiness edit up there would quietly
  // re-cast the whole fixture. Here it can only add the two fields and the one
  // ON-RENT trap the Shop List has to ignore.
  //
  // The ages are hand-assigned, not random: the Shop List's three tone bands, its
  // null case and its exclusions each need a unit, and a random walk can't promise
  // that. `readiness_age_days` is the ENGINE's number in real life — the page never
  // computes it — so the generator writes it out rather than deriving it on read.
  const stamp = (u, age) => {
    u.readiness_since = age == null ? null : d(-age);
    u.readiness_age_days = age == null ? null : age;
  };
  const ON_HAND_MOCK = new Set(['AVAILABLE', 'RESERVED', 'IN-SHOP']);
  if (!withServiceQueue) {
    // The empty variant is where every empty state lives, and a green day is one
    // of them: nothing in prep, nothing down. The flip happens here, after the
    // holds and the board have already chosen their units off the original plan,
    // so it changes the Shop List and the D20 zero rows and nothing else.
    for (const u of units) {
      if (ON_HAND_MOCK.has(u.unit_state) && (u.readiness === 'NEEDS-PREP' || u.readiness === 'DOWN')) {
        u.readiness = 'READY';
        u.readiness_note = null;
      }
    }
  }
  if (withServiceQueue) {
    // One ON-RENT machine that broke in the field and carries a DOWN readiness
    // with a real age. It must NOT appear in the Shop List (D18: readiness is not
    // a concept for an out unit) and must draw no age chip. The trap is the test.
    const outDown = units.find((u) => u.unit_state === 'ON-RENT' && u.readiness === 'READY'
      && u.service_ticket == null && u.agreement != null);
    if (outDown) {
      outDown.readiness = 'DOWN';
      outDown.readiness_note = 'Pump failed on site — customer called it in';
    }
  }
  const shopUnits = units.filter((u) => ON_HAND_MOCK.has(u.unit_state)
    && (u.readiness === 'NEEDS-PREP' || u.readiness === 'DOWN'));
  //          neutral  amber   null (never stamped)  red
  const PREP_AGES = [2, 9, null, 21, 6, 13];
  //          red (the ticketed one)  neutral  amber
  const DOWN_AGES = [16, 5, 7];
  let ip = 0;
  let id = 0;
  for (const u of shopUnits) {
    const plan = u.readiness === 'DOWN' ? DOWN_AGES : PREP_AGES;
    const i = u.readiness === 'DOWN' ? id++ : ip++;
    stamp(u, i < plan.length ? plan[i] : 4);
  }
  // Every other unit gets a stamp too — the engine emits these keys for ALL units,
  // out states included, and the page is what decides nothing shows (D18).
  for (const u of units) {
    if (u.readiness_since === undefined) stamp(u, Math.round(3 + rand() * 90));
  }

  // ------------------------------------------------------- leads (schema 5)
  const { leads, leads_summary, scoreboard, insights } =
    buildLeads({ withLeads: withServiceQueue, demoHold, demoUnit: availReady[1], service_queue });

  // ------------------------------------------------- work orders (D65)
  const { work_orders, work_order_summary } = buildWorkOrders({ withWorkOrders: withServiceQueue, units, agreements, damageTicket });

  // ---------------------------------------------------- parts sales (D88)
  const { parts_orders, parts_summary } = buildParts({ withParts: withServiceQueue, service_queue, leads });

  // ------------------------------------------------- shop stock (D127)
  const { stock_orders, stock, stock_summary } = buildStock({ withStock: withServiceQueue });

  // ------------------------------------------- D134: hours on every job (schema 8)
  const hours_summary = buildHours({ withHours: withServiceQueue, service_queue, work_orders, dispatch });

  // ---------------------------------------------------- activity (D78)
  const activity = buildActivity({ withActivity: withServiceQueue, units, service_queue, leads, work_orders, dispatch, agreements });

  // schema 4: a count and nothing else. No cost, no book, no ask (D45).
  const totals = { units: units.length };

  // meta.utilization, computed the way the engine computes it — from costs the
  // snapshot never carries. Percentages and an exclusion count only: no amount
  // appears here, so no amount can be reconstructed from the published file.
  const rentable = units.filter((u) => u.status === 'RENTAL' && u.unit_state !== 'RETIRED');
  const rentedOut = rentable.filter((u) => u.unit_state === 'ON-RENT');
  const costOf = (u) => (ledger.get(u.serial) || {}).cost;
  const withCost = rentable.filter((u) => typeof costOf(u) === 'number');
  const sumCost = (list) => list.reduce((n, u) => n + costOf(u), 0);
  const dollarTotal = sumCost(withCost);
  const utilization = {
    units: { on_rent: rentedOut.length, total: rentable.length,
      pct: rentable.length ? Math.round((rentedOut.length / rentable.length) * 100) : null },
    dollars: {
      pct: dollarTotal ? Math.round((sumCost(withCost.filter((u) => u.unit_state === 'ON-RENT')) / dollarTotal) * 100) : null,
      excluded: rentable.length - withCost.length,
    },
  };

  const snapshot = {
    meta: {
      schema_version: 8,                            // D134
      hours_required_from: '2027-01-01',            // D134: the engine's gate date — the page reads it, never holds it
      generated_at: new Date().toISOString(),
      applied_through: new Date().toISOString(),   // A96
      run_id: `mock-${withServiceQueue ? 'full' : 'empty'}-${new Date().toISOString().slice(0, 10)}`,
      fleet_totals: totals,
      utilization,
      // schema 7 (D52). The shop is WSS's own business address, which is on the
      // company's website — not customer data. `bounds` is the SVG's projected
      // box (the whole state); `default_view` is the SE-Wisconsin window the map
      // opens on, because that is where every run actually goes.
      geo: {
        shop: { label: 'WSS — Ixonia', address: 'N8069 County Road F, Ste 106, Ixonia, WI 53036',
          lat: 43.137422, lng: -88.592609 },
        bounds:       { lat_min: 42.45, lat_max: 47.10, lng_min: -92.95, lng_max: -86.75 },
        default_view: { lat_min: 42.45, lat_max: 43.85, lng_min: -90.05, lng_max: -87.22 },   // D53 (engine value; -87.45 clipped Milwaukee)
        precision_legend: {
          rooftop: 'Exact street address',
          street: 'Street address',
          // D53: the sheet renders these as "<lead> — <rest>"; these are the
          // `rest` halves. The lead-in ("City center" / "Approximate") is the
          // site's, so a snapshot cannot accidentally drop the distinction.
          city: 'no street address on file',
          street: 'street, no number',
          none: 'No usable address — fix it in the vault',
        },
      },
      // Deliberate unknown field — the app must ignore it silently.
      mock: true,
    },
    categories: CATEGORIES,
    units,
    agreements,
    reservations,
    pickups,
    service_queue,
    service_summary,
    dispatch,
    dispatch_warnings,
    // D134 (schema 8, additive): totals by kind, by month — no name, no customer, no record id (H10).
    hours_summary,
    // Still emitted for the engine's own consumers; the app must NOT render it (D39).
    billing: { due_next_7_days, created_last_run },
    // schema 5 (Leads spec §2). Additive: everything above is byte-identical.
    leads,
    leads_summary,
    scoreboard,
    insights,
    // D65 (schema 7, additive): internal work orders. OPEN + CLOSED <= 30d.
    // D69: each carries its inspection sheet as an `inspection` object.
    work_orders,
    work_order_summary,
    // D67: the row library ships verbatim — the phone renders the sheet from
    // it. D69 retired `inspections[]` / `inspection_summary`: never emitted.
    inspection_checklist: CHECKLIST_FIXTURE,
    // D78 (schema 7, additive): the activity tape. Newest first, <= 40, money-free.
    activity,
    // A74 (schema 7, additive): rejected taps, last 24 h, newest first. The page shows each actor their own.
    rejections: [
      { id: 'rej-mock-1', ts: new Date().toISOString(), actor: 'Matt', role: 'owner', action: 'parts_update', record: 'P1001',
        reason: 'APPROVED → DELIVERED skips a stage — one step at a time (the sweeps do IN-TRANSIT / DELIVERED for you)' },
      { id: 'rej-mock-2', ts: new Date().toISOString(), actor: 'Zac', role: 'service', action: 'ticket_update', record: 'S1030',
        reason: 'COMPLETE on a customer ticket is the owner\'s call' },
    ],
    // D88 (schema 7, additive): parts sales. OPEN + closed <= 14 days.
    parts_orders,
    parts_summary,
    // D127 (schema 7, additive): stock restocks (K) + the shop-stock ledger. Money only behind value_shipped.
    stock_orders,
    stock,
    stock_summary,
  };

  return { snapshot, ledger };
}

/* ------------------------------------------------- shop stock (D127)
 * Stock-Replenishment-Site-Spec §7. Three K-orders: K1001 OPEN with a line at
 * each of REQUESTED · ORDERED · IN-TRANSIT (UPS); K1002 OPEN with one line
 * DELIVERED and one IN-TRANSIT; K1003 CLOSED five days ago (auto). Six ledger
 * rows: one pre-ledger negative, one on order (K1001), one never priced
 * (last_cost null), three priced. The full variant ships the money
 * (value_shipped: true — the Worker strips it for service); the empty variant
 * ships the keys with nothing in them (value_shipped: false). No cost on any
 * K line, ever — that is vault-only.
 */
function buildStock({ withStock }) {
  const summaryOf = (orders, rows, shipped) => {
    const open = orders.filter((k) => k.status === 'OPEN');
    const openLines = open.flatMap((k) => k.parts.filter((l) => ['REQUESTED', 'ORDERED', 'IN-TRANSIT'].includes(l.state)));
    const out = { orders_open: open.length, lines_open: openLines.length, parts_tracked: rows.length,
      negative_count: rows.filter((r) => r.on_hand < 0).length,
      on_order_lines: openLines.filter((l) => l.state === 'ORDERED' || l.state === 'IN-TRANSIT').length,
      money_fields: ['last_cost', 'value', 'value_total'], value_shipped: shipped };
    if (shipped) out.value_total = Number(rows.reduce((a, r) => a + (typeof r.value === 'number' ? r.value : 0), 0).toFixed(2));
    return out;
  };
  if (!withStock) return { stock_orders: [], stock: [], stock_summary: summaryOf([], [], false) };
  const line = (n, mfr, pn, desc, qty, state, x = {}) => ({ line: n, manufacturer: mfr, part_number: pn, description: desc, qty, state,
    ordered: x.ordered == null ? null : d(-x.ordered), vendor: x.vendor || null, vendor_ref: x.ref || null,
    tracking: x.tracking || null, carrier: x.tracking ? 'UPS' : null, delivered: x.delivered == null ? null : d(-x.delivered) });
  const log = (rows) => rows.map(([ago_, who, text]) => ({ ts: `${d(-ago_)} 09:1${ago_ % 10} CT`, who, text }));
  const orders = [
    { id: 'K1001', status: 'OPEN', opened: d(-3), opened_by: 'Zac', closed: null, age_days: 3, note: 'filter bin down to one',
      parts: [line(1, 'FACTORY-CAT', '264-4086', 'Solution filter', 6, 'IN-TRANSIT', { ordered: 2, vendor: 'RPS', ref: 'SO-449002', tracking: '1Z54054E0395003647' }),
        line(2, 'FACTORY-CAT', '21-422S', 'Squeegee blade rear', 4, 'ORDERED', { ordered: 2, vendor: 'RPS', ref: 'SO-449002' }),
        line(3, 'KODIAK', 'K-30-750', 'Brush drive belt', 2, 'REQUESTED')],
      log: log([[3, 'Zac', 'opened by Zac (3 lines): filter bin down to one'], [2, 'Matt', 'Matt ORDERED #1 FACTORY-CAT 264-4086 ×6 from RPS ref SO-449002 — PO K1001'],
        [1, 'engine', 'AP sweep — RPS invoice 651400: → IN-TRANSIT #1 264-4086; UPS 1Z54054E0395003647; cost backfilled on 1 line(s) (vault-only)']]) },
    { id: 'K1002', status: 'OPEN', opened: d(-9), opened_by: 'Josh', closed: null, age_days: 9, note: null,
      parts: [line(1, 'NILFISK', 'VR-12404', 'Vac motor gasket', 3, 'DELIVERED', { ordered: 8, vendor: 'NILFISK', delivered: 2 }),
        line(2, 'NILFISK', 'VR-16002', 'Squeegee blade front', 2, 'IN-TRANSIT', { ordered: 8, vendor: 'NILFISK', tracking: '1Z54054E0394891056' })],
      log: log([[9, 'Josh', 'opened by Josh (2 lines)'], [2, 'engine', 'UPS DELIVERED #1 NILFISK VR-12404 ×3 — on the shelf']]) },
    { id: 'K1003', status: 'CLOSED', opened: d(-12), opened_by: 'Matt', closed: d(-5), age_days: null, note: 'pads for the rental floor',
      parts: [line(1, 'OTHER', 'PAD-20-RED', 'Red buffing pad 20"', 10, 'DELIVERED', { ordered: 11, vendor: 'OTHER', delivered: 5 })],
      log: log([[12, 'Matt', 'opened by Matt (1 line)'], [5, 'engine', 'auto-closed — all lines delivered']]) },
  ].map((k) => ({ ...k, parts_open: k.parts.filter((l) => ['REQUESTED', 'ORDERED', 'IN-TRANSIT'].includes(l.state)).length }));
  const row = (pn, mfr, desc, on_hand, last_cost, recv, pulls, on_order) => ({ part_number: pn, manufacturer: mfr, description: desc, on_hand,
    last_received: recv == null ? null : d(-recv), pulls_90d: pulls, on_order, last_cost,
    value: last_cost != null && on_hand >= 0 ? Number((on_hand * last_cost).toFixed(2)) : null });
  const rows = [
    row('21-422S', 'FACTORY-CAT', 'Squeegee blade rear', -1, null, null, 1, 4),          // pre-ledger, on order on K1001
    row('VR-12404', 'NILFISK', 'Vac motor gasket', 2, null, 2, 1, 0),                    // received before the invoice — last_cost null
    row('PAD-20-RED', 'OTHER', 'Red buffing pad 20"', 4, 6.15, 5, 6, 0),
    row('264-4086', 'FACTORY-CAT', 'Solution filter', 5, 12.4, 20, 3, 6),                // priced and on order again
    row('150-4500', 'FACTORY-CAT', 'Solution valve 24V', 1, 48.9, 30, 2, 0),
    row('K-30-750', 'KODIAK', 'Brush drive belt', 7, 9.85, 40, 2, 2),
  ].sort((a, b) => a.on_hand - b.on_hand || a.part_number.localeCompare(b.part_number));
  return { stock_orders: orders, stock: rows, stock_summary: summaryOf(orders, rows, true) };
}

/* ------------------------------------------------- parts sales (D88)
 * Parts-Site-Spec §8. Every stage, both terms, both supplies, a stale-red
 * request, a QUOTED value, an ACCOUNT order with no PO yet (the gate's
 * missing half), CASH in transit on UPS with invoice 4310, an ACCOUNT order
 * DELIVERED with its engine-minted invoice (invoice_doc + an INVOICE doc), a
 * web-cart order that arrived APPROVED + paid from shop stock, one ORDERED on
 * RPS, and inside the 14-day window one COMPLETE and one LOST. The full
 * variant ships value (value_shipped: true); the empty one ships the keys with
 * nothing in them (value_shipped: false). Logs never carry a figure.
 */
function buildParts({ withParts, service_queue, leads }) {
  const STAGES = ['REQUESTED', 'QUOTED', 'APPROVED', 'ORDERED', 'IN-TRANSIT', 'DELIVERED'];
  const summaryOf = (rows, shipped) => {
    const open = rows.filter((o) => o.status === 'OPEN');
    const by = Object.fromEntries(STAGES.map((st) => [st, open.filter((o) => o.stage === st).length]));
    return {
      open_by_stage: by,
      requested_unquoted: by.REQUESTED,
      // D98: any OPEN order with a box moving counts, whatever its stage.
      in_flight: open.filter((o) => o.stage === 'ORDERED' || o.stage === 'IN-TRANSIT' || o.boxes_open > 0).length,
      stale_count: open.filter((o) => o.stale).length,
      closed_recent: { CLOSED: rows.filter((o) => o.status === 'CLOSED').length, LOST: rows.filter((o) => o.status === 'LOST').length, DEAD: rows.filter((o) => o.status === 'DEAD').length },
      money_fields: ['value'],
      value_shipped: shipped,
      // D103: the strip — the engine's whole-ledger read; `money` only when shipped (Worker strips it for service).
      stats: (() => {
        const w = (n) => ({ days: n, opened: rows.length, per_day: Number((rows.length / n).toFixed(2)),
          complete: rows.filter((o) => o.status === 'CLOSED').length, lost: rows.filter((o) => o.status === 'LOST').length, dead: rows.filter((o) => o.status === 'DEAD').length });
        const vals = rows.map((o) => o.value).filter((v) => typeof v === 'number');
        const won = rows.filter((o) => o.status === 'CLOSED').map((o) => o.value).filter((v) => typeof v === 'number');
        const m = { quoted: vals.length, avg_value: vals.length ? Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2)) : null, won_value: Number(won.reduce((a, b) => a + b, 0).toFixed(2)) };
        // D105: every dated window carries `prev` (the equal window before it); 90d's is null — the mock ledger is younger than 90 days.
        const pw = (n) => ({ days: n, opened: 5, per_day: Number((5 / n).toFixed(2)), complete: 2, lost: 0, dead: 0 });
        const pm = { quoted: 5, avg_value: 412.4, won_value: 905.1 };
        const out = { as_of: '2026-10-15', windows: { '7d': { ...w(7), prev: pw(7) }, '30d': { ...w(9), prev: pw(9) }, '90d': { ...w(9), prev: null }, all: w(9) }, money_shipped: shipped };
        if (shipped) out.money = { '7d': { ...m, prev: pm }, '30d': { ...m, prev: pm }, '90d': { ...m, prev: null }, all: m };
        return out;
      })(),
      stages: STAGES,
      sources: ['PHONE', 'EMAIL', 'WEB-CART', 'WEB-FORM', 'WALK-IN', 'SERVICE'],
      terms: ['CASH', 'ACCOUNT'],
      supply: ['VENDOR', 'SHOP-STOCK'],
      ship_to: ['CUSTOMER', 'SHOP'],
      vendors: ['RPS', 'IPC-EAGLE', 'NILFISK', 'MINUTEMAN', 'TENNANT', 'OTHER'],
      lost_reasons: ['PRICE', 'NO-RESPONSE', 'SOURCED-ELSEWHERE', 'OTHER'],
      assignees: ['Matt', 'Kevin'],
    };
  };
  if (!withParts) return { parts_orders: [], parts_summary: summaryOf([], false) };

  const ticket = (service_queue || []).find((t) => t.machine_owner === 'CUSTOMER' && t.status === 'OPEN');
  const partsLead = (leads || []).find((l) => l.interest === 'PARTS');
  // D98: one entry per box; the engine computes legs_pending + boxes_open.
  const box = (b) => ({ id: b.id, from: b.from, vendor: b.vendor || null, carrier: b.carrier || null, tracking: b.tracking || null,
    shipped: b.shipped == null ? null : d(-b.shipped), delivered: b.delivered == null ? null : d(-b.delivered),
    lines: b.lines || null, notified: !!b.notified });
  const mk = (o) => {
    const shipments = (o.shipments || []).map(box);
    const supply = o.supply || 'VENDOR';
    return {
    shipments,
    legs_pending: supply === 'VENDOR' && !shipments.some((b) => b.from === 'VENDOR'),
    boxes_open: shipments.filter((b) => b.tracking && !b.delivered).length,
    order: o.order, status: o.status || 'OPEN', stage: o.stage,
    customer: o.customer, contact: o.contact || null, phone: o.phone || null, email: o.email || null,
    ship_to: o.ship_to || 'CUSTOMER', ship_address: o.ship_address || null,
    source: o.source || 'PHONE', terms: o.terms || 'CASH', supply: o.supply || 'VENDOR',
    parts: o.parts, machine: o.machine || null, serial: null,
    vendor: o.vendor || null, vendor_ref: o.vendor_ref || null, ordered: o.ordered == null ? null : d(-o.ordered),
    tracking: o.tracking || null, carrier: o.carrier || null, delivered: o.delivered == null ? null : d(-o.delivered),
    quote: o.quote || null, value: o.value == null ? null : o.value,
    customer_po: o.customer_po || null, invoice: o.invoice || null, paid: o.paid == null ? null : d(-o.paid), web_order: o.web_order || null,
    invoice_doc: o.invoice_doc || null,
    assigned: o.assigned || 'Matt', opened: d(-o.totalDays), opened_by: o.opened_by || 'Matt',
    stage_since: dt(o.stageDays, 10), age_in_stage_days: o.stageDays, age_total_days: o.totalDays,
    stale: o.stale || null, stale_reason: o.stale_reason || null,
    closed: o.closedDays == null ? null : d(-o.closedDays), close_reason: o.close_reason || null, close_note: o.close_note || null,
    related_ticket: o.related_ticket || null, related_lead: o.related_lead || null,
    docs: o.docs || [],
    log: o.log || [],
  };
  };
  const rows = [
    mk({ order: 'P1001', stage: 'REQUESTED', customer: 'Harbor Lane Bakery', contact: 'Gina Ortiz', phone: '262-555-0111',
      parts: '2x squeegee blade rear\n1x recovery tank lid gasket', ship_address: '400 Example Ave, Hartland WI 53029',
      stale: 'red', stale_reason: 'Two shop days with no quote out', stageDays: 2.1, totalDays: 2.1,
      related_ticket: ticket ? ticket.ticket : null,
      log: logOf([[ts(-2, '09:12'), 'Matt', 'opened — Harbor Lane Bakery, 2 blades + gasket, CASH']]) }),
    mk({ order: 'P1002', stage: 'QUOTED', customer: 'Fieldstone Packaging', contact: 'Lee Park', email: 'lee@fieldstone.example',
      source: 'EMAIL', parts: '1x 28" pad driver', value: 312.5, quote: { number: '44040', sent: d(-1) }, assigned: 'Kevin', opened_by: 'Kevin',
      ship_address: '12 Mill Rd, Watertown WI 53094', stageDays: 1.0, totalDays: 3.4,
      related_lead: partsLead ? partsLead.lead : null,
      log: logOf([[ts(-3, '14:02'), 'Kevin', 'opened from email'], [ts(-1, '10:30'), 'Kevin', 'quote 44040 sent, value set']]) }),
    mk({ order: 'P1003', stage: 'APPROVED', customer: 'Oak Hollow Schools', contact: 'Facilities desk', terms: 'ACCOUNT', ship_to: 'SHOP',
      source: 'WALK-IN', parts: '4x brush 20" poly\n2x pad holder 20"', value: 880, quote: { number: '44041', sent: d(-4) },
      stale: 'yellow', stale_reason: 'Approved four shop days ago — still no PO', stageDays: 4.0, totalDays: 6.5,
      log: logOf([[ts(-6, '11:00'), 'Matt', 'opened at the counter'], [ts(-4, '15:20'), 'Matt', 'approved by phone — PO to follow']]) }),
    mk({ order: 'P1004', stage: 'IN-TRANSIT', customer: 'Redwing Fabrication', contact: 'Sam Holt', terms: 'CASH',
      parts: '1x vacuum motor 24V', value: 455, quote: { number: '44037', sent: d(-9) }, paid: 7, invoice: '4310',
      vendor: 'RPS', vendor_ref: 'SO-88812', ordered: 6, tracking: '1Z999AA10123456784', carrier: 'UPS',
      ship_address: '77 Forge St, Oconomowoc WI 53066', stageDays: 2.0, totalDays: 10.2,
      log: logOf([[ts(-6, '08:40'), 'Matt', 'ordered from RPS under P1004'], [ts(-2, '06:15'), null, 'IN-TRANSIT — UPS tracking from the RPS invoice']]) }),
    mk({ order: 'P1005', stage: 'DELIVERED', customer: 'Lakeview Cold Storage', contact: 'Ana Ruiz', terms: 'ACCOUNT',
      parts: '1x solution valve\n1x float switch', value: 214, quote: { number: '44035', sent: d(-12) }, customer_po: 'LCS-5521',
      vendor: 'IPC-EAGLE', ordered: 10, tracking: '784512345678', carrier: 'FEDEX', delivered: 1, invoice: 'P1005',
      ship_address: '5 Dock Rd, Johnson Creek WI 53038', stageDays: 1.0, totalDays: 13.0,
      invoice_doc: { status: 'CREATED', pdf: 'c3d4e5f6a7b8c9d0', draft: 'P1005-EMAIL-DRAFT.md' },
      docs: [doc('c3d4e5f6a7b8c9d0', 'P1005-Invoice.pdf', 'INVOICE', 48211, 1)],
      log: logOf([[ts(-12, '10:05'), 'Matt', 'opened'], [ts(-10, '09:00'), 'Matt', 'ordered from IPC Eagle under P1005'], [ts(-1, '17:30'), null, 'DELIVERED — FedEx'], [ts(-1, '18:00'), null, 'invoice P1005 drafted in QuickBooks — not sent']]) }),
    mk({ order: 'P1006', stage: 'APPROVED', customer: 'Pinecrest Dental', contact: 'Jo Lind', email: 'jo@pinecrest.example',
      source: 'WEB-CART', supply: 'SHOP-STOCK', terms: 'CASH', parts: '1x detergent fast packs (case)', value: 96, paid: 1,
      invoice: 'Order #1002', web_order: '1002', opened_by: 'web', ship_address: '9 Elm Ct, Ixonia WI 53036', stageDays: 0.4, totalDays: 0.4,
      log: logOf([[ts(-1, '19:44'), null, 'opened by the engine from website order #1002 (paid, APPROVED — ready to ship)']]) }),
    mk({ order: 'P1007', stage: 'ORDERED', customer: 'Fieldstone Packaging', contact: 'Lee Park', terms: 'ACCOUNT', customer_po: 'FP-2210',
      parts: '6x squeegee blade front', value: 270, quote: { number: '44039', sent: d(-5) }, vendor: 'RPS', ordered: 1,
      ship_address: '12 Mill Rd, Watertown WI 53094', assigned: 'Kevin', stageDays: 1.0, totalDays: 5.0,
      log: logOf([[ts(-1, '13:10'), 'Matt', 'ordered from RPS under P1007']]) }),
    // D98 — the web-cart template (#1002's shape): fast packs off the shelf (delivered, the customer was
    // mailed) + an RPS drop-ship still moving. Every leg shipped: legs_pending false, one box open.
    mk({ order: 'P1008', stage: 'IN-TRANSIT', customer: 'Birchwood Clinic', contact: 'Nia Cole', email: 'nia@birchwood.example',
      source: 'WEB-CART', terms: 'CASH', parts: '2x detergent fast packs\n1x squeegee blade rear', value: 188, paid: 3,
      invoice: 'Order #1003', web_order: '1003', opened_by: 'web', vendor: 'RPS', ordered: 2,
      tracking: '1Z999AA10123456791', carrier: 'UPS', ship_address: '3 Birch Ln, Ixonia WI 53036', stageDays: 1.0, totalDays: 3.0,
      shipments: [
        { id: 1, from: 'SHOP', carrier: 'UPS', tracking: '1Z999AA10123456785', shipped: 3, delivered: 1, lines: '2x detergent fast packs', notified: true },
        { id: 2, from: 'VENDOR', vendor: 'RPS', carrier: 'UPS', tracking: '1Z999AA10123456791', shipped: 1, notified: true },
      ],
      log: logOf([[ts(-3, '15:10'), 'Matt', 'box 1 shipped from the shop'], [ts(-1, '06:15'), null, 'IN-TRANSIT — UPS tracking from the RPS invoice']]) }),
    // D98 — a VENDOR order still at APPROVED with a shop box already moving: the RPS order is still
    // to place (legs_pending), but the box draws in the 📦 band.
    mk({ order: 'P1009', stage: 'APPROVED', customer: 'Quarry Ridge Dairy', contact: 'Tom Beck', phone: '920-555-0144',
      terms: 'CASH', parts: '1x case detergent fast packs\n1x vacuum motor 36V', value: 512, paid: 0, invoice: '4322',
      tracking: '1Z999AA10123456802', carrier: 'UPS', ship_address: '88 Quarry Rd, Lebanon WI 53047', stageDays: 0.5, totalDays: 1.5,
      shipments: [{ id: 1, from: 'SHOP', carrier: 'UPS', tracking: '1Z999AA10123456802', shipped: 0, lines: '1x case detergent fast packs' }],
      log: logOf([[ts(0, '10:20'), 'Matt', 'box 1 shipped from the shop — RPS order still to place']]) }),
    mk({ order: 'P0996', status: 'CLOSED', stage: 'DELIVERED', customer: 'Harbor Lane Bakery', parts: '1x charger cord', value: 48,
      paid: 9, invoice: '4301', vendor: 'RPS', ordered: 8, delivered: 4, tracking: '1Z999AA10123456700', carrier: 'UPS',
      close_reason: 'COMPLETE', closedDays: 4, stageDays: 4, totalDays: 9,
      log: logOf([[ts(-4, '16:00'), null, 'DELIVERED — UPS; closed COMPLETE']]) }),
    mk({ order: 'P0997', status: 'LOST', stage: 'QUOTED', customer: 'Juniper Metalworks', parts: '2x brush 32" cylindrical', value: 640,
      quote: { number: '44030', sent: d(-12) }, close_reason: 'SOURCED-ELSEWHERE', close_note: 'bought them online', closedDays: 6, stageDays: 6, totalDays: 14,
      log: logOf([[ts(-6, '09:30'), 'Kevin', 'closed LOST — sourced elsewhere']]) }),
  ];
  return { parts_orders: rows, parts_summary: summaryOf(rows, true) };
}

/* ------------------------------------------------- activity (D78)
 * The engine joins the Worker's stamp {ts, actor, role} to its own one-line
 * detail for every event it applies. ~12 rows across all four names and every
 * record shape (ticket · lead · work order · serial · dispatch id · agreement ·
 * null), one unknown actor ("Architect"), spread over today, yesterday and
 * three days back so the day labels all draw. One row carries evt-mock-6 —
 * Matt's pending dispatch_done in mock-pending.json — so the owner view proves
 * the filed line suppresses the ⏳ one. Text is money-free by contract.
 * The empty variant ships `activity: []` (the strip still draws, "nothing yet").
 */
function buildActivity({ withActivity, units, service_queue, leads, work_orders, dispatch, agreements }) {
  if (!withActivity) return [];
  const at = (mins) => new Date(Date.now() - mins * 60000).toISOString();
  const t1 = service_queue[0] && service_queue[0].ticket;
  const t2 = service_queue[1] && service_queue[1].ticket;
  const l1 = leads[0] && leads[0].lead;
  const l2 = leads[1] && leads[1].lead;
  const u = units.find((x) => x.unit_state === 'IN-SHOP') || units[0];
  const pickup = dispatch.find((r) => r.source === 'RENTAL-RETURN' && r.status === 'SCHEDULED') || dispatch[0];
  const agmt = (agreements.find((a) => a.agreement != null) || {}).agreement ?? null;
  let n = 0;
  const row = (mins, actor, role, action, verb, record, text, evt) =>
    ({ ts: at(mins), actor, role, action, verb, record, text, evt: evt || `mock-act-${++n}` });
  return [
    row(8, 'Josh', 'service', 'work_order', 'LABOR', 'W1003', 'W1003: 1.5 h by Josh (3 h total)'),
    row(25, 'Kevin', 'sales', 'lead_update', null, l1, `${l1}: moved to Quoted`),
    row(55, 'Matt', 'owner', 'dispatch_done', null, pickup.id, `${pickup.id}: picked up — back in the yard`, 'evt-mock-6'),
    row(95, 'Zac', 'service', 'readiness', null, u.serial, `#${u.serial}: readiness → Needs prep (squeegee blades)`),
    row(140, 'Josh', 'service', 'doc_attach', null, t1, `${t1}: photo attached`),
    row(200, 'Architect', null, 'ticket_update', null, null, 'vault note: checklist library bumped to 1.1'),
    row(60 * 20, 'Matt', 'owner', 'work_order', 'PART-STATE', 'W1001', 'W1001 line 2: ordered from RPS'),
    row(60 * 22, 'Zac', 'service', 'work_order', 'INSPECT DONE', 'W1002', 'W1002: inspection done by Zac — 2 flags'),
    row(60 * 26, 'Kevin', 'sales', 'rental_update', null, agmt, `${agmt}: went out`),
    row(60 * 30, 'Josh', 'service', 'ticket_update', null, t2, `${t2}: stage → Waiting on parts`),
    row(60 * 74, 'Matt', 'owner', 'lead_open', null, l2, `${l2}: new lead from the website`),
    row(60 * 76, 'Kevin', 'sales', 'reserve', null, null, 'hold placed for Acme Foods'),
  ];
}

/* --------------------------------------------- work orders (D65 · D69)
 * Hand-built, like the leads: the specs name the exact cases.
 *   W1001  OPEN, RETURN, 3 days old, sheet PENDING (-> the strip's inspection
 *          amber), half filled — WET 24V 4x6V, some rows answered, NO hours yet
 *          (-> Done disabled). Four lines — REQUESTED · ORDERED · IN-TRANSIT
 *          with a UPS number · a SHOP-STOCK line (D68: born DELIVERED, no PO
 *          trail) — and 2.5 h of labor
 *   W1002  OPEN, PM, sheet DONE yesterday with 2 flags; one REQUESTED line whose
 *          description is a flagged row's label (the `+ part` round trip)
 *   W1003  OPEN, REPAIR, sheet SKIPPED with a reason; a REQUESTED line 8 days
 *          old (-> red) + an LTL freight line whose carrier the engine could not
 *          detect (tracking, no link); linked to the unit's open WSS ticket
 *   W1004  CLOSED CHECKOUT 5 days ago, sheet DONE — DELIVERED lines inside the
 *          30-day window + one CANCELLED line + a SHOP-STOCK line
 *   W1005  CLOSED 40 days ago on the same unit as W1004 (D70: CLOSED ships a
 *          year now) — its DELIVERED line is 40 days old, so the strip's
 *          Delivered (30d) must leave it out while the WO page keeps it
 * D70: every DELIVERED line carries `delivered_age_days` (null otherwise).
 * D71: every labor row carries `kind` (LABOR | TRAVEL); W1004 has a TRAVEL row.
 * D92: every row carries `scheduled` / `scheduled_tech` / `scheduled_in_days` and
 *      a derived `stage` (OPEN only — the engine's stage_of): parts open →
 *      WAITING-ON-PARTS · hours or sheet DONE → IN-PROGRESS · date → SCHEDULED ·
 *      else READY-TO-SCHEDULE. W1002 carries a date (2 days out, Zac) AND a DONE
 *      sheet, so it proves hands-on beats the calendar; W1001 and W1002 are
 *      un-ticketed and draw as outlined cards on the Service board, W1003 rides
 *      its ticket's card.
 * D69: every row carries `inspection` as an OBJECT (never null, never an
 * I-number). Every unit carries `work_order`, `wo_parts_open`, `wo_inspection`
 * and `last_inspection` (null when none) + `hours` / `hours_as_of` (written by a
 * DONE sheet, null fleet-wide otherwise), as the engine emits them.
 * NO money key anywhere: no cost, no cost_source_inv, no rate. The vault holds
 * those (D66) and the builder never emits them — nor does this file.
 */
function buildWorkOrders({ withWorkOrders, units, agreements = [], damageTicket = null }) {
  for (const u of units) {
    u.work_order = null; u.wo_parts_open = 0; u.wo_inspection = null; u.last_inspection = null;
    u.hours = null; u.hours_as_of = null;
  }
  const empty = { open: 0, inspections_pending: 0, inspections_done_7d: 0, parts_requested: 0, parts_ordered: 0,
    parts_in_transit: 0, delivered_30d: 0, open_by_stage: { 'WAITING-ON-PARTS': 0, SCHEDULED: 0, 'IN-PROGRESS': 0, 'READY-TO-SCHEDULE': 0 }, closed_window_days: 365,
    damage_open: 0 };   // D126
  if (!withWorkOrders) return { work_orders: [], work_order_summary: empty };

  const used = new Set(damageTicket ? [damageTicket.serial] : []);   // D126: W1008's unit is spoken for
  const take = (fn) => {
    const u = units.find((x) => !used.has(x.serial) && fn(x));
    if (u) used.add(u.serial);
    return u;
  };
  const prepUnit = take((u) => u.unit_state === 'IN-SHOP' && u.readiness === 'NEEDS-PREP' && !u.service_ticket
    && String(u.category || '').includes('Scrubber'))
    || take((u) => u.unit_state === 'IN-SHOP' && u.readiness === 'NEEDS-PREP' && !u.service_ticket);
  const pmUnit = take((u) => u.unit_state === 'AVAILABLE' && u.readiness === 'READY' && !u.service_ticket);
  const ticketUnit = take((u) => u.service_ticket && u.unit_state === 'IN-SHOP');
  const closedUnit = take((u) => u.unit_state === 'ON-RENT');
  // D108: an un-ticketed PM on a machine out on rent, whose agreement carries a
  // phone — the case that sent a tech to an on-rent PM with no address on the card.
  const siteUnit = take((u) => u.unit_state === 'ON-RENT' && !u.service_ticket && u.agreement != null
    && agreements.some((a) => a.agreement === u.agreement && a.contact && a.contact.phone));
  // D126: a repair on a machine out on rent that the renter broke (renter on record), and
  // a return in the shop with damage marked but no renter the engine could resolve.
  const damageUnit = take((u) => u.unit_state === 'ON-RENT' && !u.service_ticket && u.agreement != null && u.customer);
  // (A home unit — the in-shop ones are spoken for by the pending-event fixtures.)
  const noRenterUnit = take((u) => u.unit_state === 'AVAILABLE' && !u.service_ticket && !(u.reservations || []).length)
    || take((u) => u.unit_state === 'AVAILABLE' && !u.service_ticket);

  const line = (n, o) => ({
    line: n, manufacturer: 'FACTORY-CAT', part_number: '', description: null, qty: 1,
    state: 'REQUESTED', ordered: null, vendor: null, vendor_ref: null, tracking: null, carrier: null,
    delivered: null, source: 'VENDOR', ...o,
  });
  const mfr = (u) => {
    const b = String(u.brand || '').toUpperCase().replace(/\s+/g, '-');
    return ['FACTORY-CAT', 'KODIAK', 'TENNANT', 'IPC-EAGLE', 'NILFISK', 'MINUTEMAN'].includes(b) ? b : 'OTHER';
  };
  const blankReadings = () => ({ hours_key: null, hours_traction: null, hours_scrub: null,
    hours_vac: null, main_broom_pct: null, brush1_pct: null, brush2_pct: null, brushes_rotated: null,
    head_type: null, pad_drivers_needed: null, pad_holders_needed: null, pads_needed: null, pad_diameter: null, pad_color: null });
  const cells = (n, per, sgs) => {
    const out = [];
    for (let b = 1; b <= n; b++) for (const c of 'ABCDEF'.slice(0, per)) {
      const sg = sgs.shift();
      if (sg === undefined) return out;
      out.push({ battery: b, cell: c, sg, clarity: sg < 1.2 ? 'CLOUDY' : 'CLEAR', level: sg < 1.2 ? 'LOW' : 'FULL' });
    }
    return out;
  };
  const FLAGS = ['REPAIR', 'PROBLEM', 'REPLACE'];
  /** The `inspection:` block — the engine's snapshot_block(), born PENDING from the unit's category. */
  const sheet = (u, o = {}) => {
    const b = {
      status: 'PENDING', skipped_reason: null, done: null, tech: null, ...deriveProfileMock(u.category),
      battery: { type: null, voltage: null, pack: null }, cells: [], items: [], comments: null, flags: 0, ...o,
    };
    b.readings = { ...blankReadings(), ...(o.readings || {}) };
    b.flags = b.items.filter((i) => FLAGS.includes(i.result)).length;
    b.fixed = b.items.filter((i) => FLAGS.includes(i.result) && i.fixed).length;   // D132: stamped flag rows
    return b;
  };
  const wo = (id, u, o) => {
    const row = {
      id, serial: u.serial, asset_item: u.asset_item, ticket: null, status: 'OPEN', purpose: 'REPAIR',
      opened: d(-o.age), opened_by: 'Josh', closed: null, age_days: o.age, note: null,
      parts: [], labor: [], inspection: sheet(u), parts_open: 0, hours_total: 0, log: [], ...o,
    };
    delete row.age;
    if (row.status === 'CLOSED') row.age_days = null;
    // D70: the engine's clock on a delivered box; null until DELIVERED.
    for (const p of row.parts) {
      p.delivered_age_days = p.state === 'DELIVERED' && p.delivered
        ? Math.round((TODAY - Date.parse(p.delivered + 'T00:00:00Z')) / DAY) : null;
    }
    // D71: a legacy row reads LABOR; the engine ships the key on every row.
    row.labor = row.labor.map((l) => ({ ...l, kind: l.kind || 'LABOR', damage: l.damage === true }));
    // D126: `damage` on every part and labor row (bool), `renter` on every work order, and the
    // engine's `damage` roll-up — counts only — null when nothing is marked.
    for (const p of row.parts) p.damage = p.damage === true;
    row.renter = row.renter || null;
    {
      const lines = row.parts.filter((p) => p.damage && p.state !== 'CANCELLED').length;
      const hours = row.labor.filter((l) => l.damage).reduce((n, l) => n + l.hours, 0);
      const flags = (row.inspection.items || []).filter((i) => i.damage === true && FLAGS.includes(i.result)).length;
      row.damage = lines || hours || flags
        ? { lines, hours, flags, renter: row.renter, billing_ticket: row.billing_ticket || null } : null;
      delete row.billing_ticket;
    }
    row.parts_open = row.parts.filter((p) => p.state !== 'DELIVERED' && p.state !== 'CANCELLED').length;
    row.hours_total = row.labor.reduce((n, l) => n + l.hours, 0);
    // D92: the schedule fields + the derived stage, as the engine emits them.
    row.scheduled = row.scheduled || null;
    row.scheduled_tech = row.scheduled ? row.scheduled_tech || null : null;
    row.scheduled_in_days = row.scheduled ? Math.round((Date.parse(row.scheduled + 'T00:00:00Z') - TODAY) / DAY) : null;
    row.stage = row.status !== 'OPEN' ? null
      : row.parts_open ? 'WAITING-ON-PARTS'
        : (row.hours_total > 0 || row.inspection.status === 'DONE') ? 'IN-PROGRESS'
          : row.scheduled ? 'SCHEDULED' : 'READY-TO-SCHEDULE';
    if (row.status === 'OPEN') {
      u.work_order = id; u.wo_parts_open = row.parts_open; u.wo_inspection = row.inspection.status;
    }
    const ins = row.inspection;
    if (ins.status === 'DONE') {
      if (!u.last_inspection || ins.done > u.last_inspection.done) {
        u.last_inspection = { work_order: id, purpose: row.purpose, done: ins.done, flags: ins.flags, tech: ins.tech, fixed: ins.fixed };   // D132
        const h = ins.readings.hours_key ?? ins.readings.hours_traction ?? ins.readings.hours_scrub;
        if (h != null) { u.hours = h; u.hours_as_of = ins.done; }
      }
    }
    return row;
  };

  const out = [];
  if (prepUnit) {
    const m = mfr(prepUnit);
    out.push(wo('W1001', prepUnit, {
      age: 3, purpose: 'RETURN', note: 'back from Acme Foods',
      inspection: sheet(prepUnit, {
        machine_class: 'SCRUBBER', battery: { type: 'WET', voltage: 24, pack: '4x6V' },
        cells: cells(4, 3, [1.265, 1.26, 1.27, 1.255]),
        items: [
          { id: 'bat.terminals', result: 'IN-SPEC', note: null }, { id: 'bat.cables', result: 'IN-SPEC', note: null },
          { id: 'bat.watering', result: 'N/A', note: null }, { id: 'ctl.key_switch', result: 'IN-SPEC', note: null },
          { id: 'ctl.estop', result: 'IN-SPEC', note: null }, { id: 'deck.curtains', result: 'WORN', note: 'ok one more rental' },
        ],
      }),
      parts: [
        line(1, { manufacturer: m, part_number: '150-4500', description: 'Solution valve 24V', qty: 1 }),
        line(2, { manufacturer: m, part_number: '21-422S', description: 'Squeegee blade rear', qty: 2,
          state: 'ORDERED', ordered: d(-1), vendor: 'RPS', vendor_ref: 'SO-448121' }),
        line(3, { manufacturer: m, part_number: '30-750', description: 'Vac hose 1.5in x 6ft', qty: 1,
          state: 'IN-TRANSIT', ordered: d(-1), vendor: 'RPS', vendor_ref: 'SO-448121',
          tracking: '1Z999AA10123456784', carrier: 'UPS' }),
        line(4, { manufacturer: m, part_number: '264-4086', description: 'Filter', qty: 1,
          state: 'DELIVERED', delivered: d(0), source: 'SHOP-STOCK' }),
      ],
      labor: [
        { date: d(-1), who: 'Josh', hours: 1.5, note: 'teardown, found the valve' },
        { date: d(0), who: 'Zac', hours: 1, note: 'squeegee assembly off' },
      ],
      log: logOf([
        [ts(-3, '09:12'), 'Josh', 'opened by Josh (RETURN) — 1 part line(s), inspection pending'],
        [ts(-3, '09:40'), 'Josh', 'Josh saved the inspection sheet — battery, cells×4, items×6; 0 flag(s)'],
        [ts(-1, '14:40'), 'Matt', 'Matt ORDERED #2 — RPS SO-448121 — PO W1001'],
        [ts(0, '08:05'), null, 'Line 3 in transit — UPS'],
        [ts(0, '09:40'), 'Zac', 'Zac pulled #4 264-4086 ×1 (Filter) from shop stock'],
      ]),
    }));
  }
  if (pmUnit) {
    const p = deriveProfileMock(pmUnit.category);
    out.push(wo('W1002', pmUnit, {
      age: 2, purpose: 'PM', opened_by: 'Zac', scheduled: d(2), scheduled_tech: 'Zac',   // D92
      inspection: sheet(pmUnit, {
        status: 'DONE', done: d(-1), tech: 'Zac', battery: { type: 'AGM', voltage: 24, pack: null },
        readings: p.machine_class === 'SWEEPER'
          ? { hours_key: 961.5, main_broom_pct: 45, brushes_rotated: true }
          : { hours_key: 961.5, brush1_pct: 55, brush2_pct: 50, brushes_rotated: true },
        items: [
          { id: 'bat.terminals', result: 'IN-SPEC', note: null }, { id: 'ctl.key_switch', result: 'IN-SPEC', note: null },
          { id: 'ctl.drive_forward', result: 'REPAIR', note: 'hesitates in forward' },
          { id: 'bat.charger', result: 'PROBLEM', note: "won't finish a cycle" },
          { id: 'bat.old_gauge', result: 'N/A', note: 'gauge removed' },
        ],
        comments: '250-hour PM',
      }),
      parts: [line(1, { manufacturer: 'OTHER', part_number: 'CHG-2436', description: 'Battery charger', qty: 1 })],
      labor: [{ date: d(-1), who: 'Zac', hours: 1, note: '250-hour PM + the sheet' }],
      log: logOf([
        [ts(-2, '10:30'), 'Zac', 'opened by Zac (PM) — 0 part line(s), inspection pending'],
        [ts(-1, '15:42'), 'Zac', 'inspection DONE by Zac — 961.5 h written to the unit; 5/9 rows answered; 2 flag(s): Battery charger; Drive — forward'],
        [ts(-1, '15:50'), 'Zac', 'Zac added #1 OTHER CHG-2436 ×1 (Battery charger)'],
      ]),
    }));
  }
  if (ticketUnit) {
    out.push(wo('W1003', ticketUnit, {
      age: 8, purpose: 'REPAIR', ticket: ticketUnit.service_ticket, opened_by: 'Josh',
      inspection: sheet(ticketUnit, { status: 'SKIPPED', skipped_reason: 'drive motor only — inspected on the return sheet last week',
        done: d(-8), tech: 'Josh' }),
      parts: [
        line(1, { manufacturer: 'OTHER', part_number: 'DRV-2210', description: 'Drive motor brushes (set)', qty: 1 }),
        line(2, { manufacturer: 'KODIAK', part_number: 'K-88-114', description: 'Battery 6V 415Ah', qty: 6,
          state: 'IN-TRANSIT', ordered: d(-6), vendor: 'OTHER', vendor_ref: null,
          tracking: 'LTL PRO 48213377', carrier: null }),
      ],
      labor: [],
      log: logOf([
        [ts(-8, '15:02'), 'Josh', `opened by Josh (REPAIR) — linked to ${ticketUnit.service_ticket}`],
        [ts(-8, '15:04'), 'Josh', 'inspection SKIPPED by Josh: drive motor only — inspected on the return sheet last week'],
      ]),
    }));
  }
  if (closedUnit) {
    out.push(wo('W1004', closedUnit, {
      age: 12, status: 'CLOSED', purpose: 'CHECKOUT', closed: d(-5), opened_by: 'Matt',
      inspection: sheet(closedUnit, {
        status: 'DONE', done: d(-6), tech: 'Josh', machine_class: 'SCRUBBER',
        battery: { type: 'WET', voltage: 36, pack: '3x12V' },
        readings: { hours_key: 412.5, brush1_pct: 60, brush2_pct: 60, brushes_rotated: false },
        cells: cells(3, 6, [1.265, 1.27, 1.26, 1.265, 1.255, 1.27, 1.26, 1.265, 1.19, 1.26, 1.265, 1.27, 1.265, 1.26, 1.27, 1.265, 1.26, 1.265]),
        items: [
          { id: 'bat.terminals', result: 'IN-SPEC', note: null }, { id: 'bat.cables', result: 'IN-SPEC', note: null },
          { id: 'bat.watering', result: 'IN-SPEC', note: null }, { id: 'ctl.key_switch', result: 'IN-SPEC', note: null },
          { id: 'ctl.estop', result: 'IN-SPEC', note: null },
          { id: 'deck.curtains', result: 'REPLACE', note: 'rear curtain torn', fixed: { date: d(-6), by: 'Josh', note: 'new rear curtain' } },   // D132
          { id: 'sqg.blades', result: 'REPAIR', note: 'rear blade rolled', fixed: { date: d(-6), by: 'Josh', note: null } },
        ],
        comments: 'pump swapped, curtain and blade done before it went out',
      }),
      parts: [
        line(1, { manufacturer: mfr(closedUnit), part_number: '18-3302', description: 'Solution pump', qty: 1,
          state: 'DELIVERED', ordered: d(-11), vendor: 'RPS', vendor_ref: 'SO-447702',
          tracking: '9400111899223856924218', carrier: 'USPS', delivered: d(-7) }),
        line(2, { manufacturer: mfr(closedUnit), part_number: '18-3310', description: 'Filter screen', qty: 1,
          state: 'CANCELLED', source: 'SHOP-STOCK' }),
        line(3, { manufacturer: mfr(closedUnit), part_number: '18-2204', description: 'Brush drive belt', qty: 2,
          state: 'DELIVERED', delivered: d(-7), source: 'SHOP-STOCK' }),
      ],
      labor: [
        { date: d(-7), who: 'Josh', hours: 0.75, kind: 'TRAVEL', note: 'out to the site and back' },
        { date: d(-7), who: 'Josh', hours: 2, kind: 'LABOR', note: 'pump swap + test run' },
      ],
      log: logOf([
        [ts(-12, '11:20'), 'Matt', 'opened by Matt (CHECKOUT) — 2 part line(s), inspection pending'],
        [ts(-11, '09:00'), 'Matt', 'Line 1 ordered — RPS SO-447702; line 2 cancelled, found in shop stock'],
        [ts(-6, '16:30'), 'Josh', 'inspection DONE by Josh — 412.5 h written to the unit; 7/11 rows answered; 2 flag(s)'],
        [ts(-5, '16:10'), 'Matt', 'CLOSED by Matt'],
      ]),
    }));
  }
  if (siteUnit) {
    out.push(wo('W1006', siteUnit, {
      age: 1, purpose: 'PM', opened_by: 'Matt', note: 'customer asked for the quarterly PM on site',
      log: logOf([[ts(-1, '09:17'), 'Matt', 'opened by Matt (PM) — 0 part line(s), inspection pending']]),
    }));
  }
  if (closedUnit) {
    out.push(wo('W1005', closedUnit, {
      age: 48, status: 'CLOSED', purpose: 'PM', closed: d(-40), opened_by: 'Zac',
      note: '500-hour PM between rentals',
      inspection: sheet(closedUnit, { status: 'DONE', done: d(-44), tech: 'Zac', readings: { hours_key: 388 } }),
      parts: [
        line(1, { manufacturer: mfr(closedUnit), part_number: '18-1150', description: 'Squeegee blade set', qty: 1,
          state: 'DELIVERED', ordered: d(-47), vendor: 'RPS', vendor_ref: 'SO-446010', delivered: d(-40) }),
      ],
      labor: [{ date: d(-44), who: 'Zac', hours: 1.5, note: 'PM + the sheet' }],
      log: logOf([
        [ts(-48, '08:30'), 'Zac', 'opened by Zac (PM) — 1 part line(s), inspection pending'],
        [ts(-40, '15:10'), 'Matt', 'CLOSED by Matt'],
      ]),
    }));
  }

  // D126 — rental damage. W1007: Josh found the renter's damage on a machine still out on rent
  // (two parts, hours, a flagged finding — renter on record). W1008: closed three days ago and
  // handed off → the NEEDS-QUOTE ticket built with the service queue. W1009: damage marked on a
  // return, but no renter the engine could resolve — the Close sheet shows the amber note.
  if (damageUnit) {
    const m = mfr(damageUnit);
    out.push(wo('W1007', damageUnit, {
      age: 2, purpose: 'REPAIR', opened_by: 'Josh', note: 'forklift hit it — drive will not engage',
      renter: { agreement: damageUnit.agreement, customer: damageUnit.customer },
      inspection: sheet(damageUnit, {
        status: 'DONE', done: d(-1), tech: 'Josh', readings: { hours_key: 702 },
        items: [
          { id: 'ctl.key_switch', result: 'PROBLEM', note: 'key snapped off in the switch', damage: true },
          { id: 'ctl.drive_forward', result: 'REPAIR', note: 'worn contactor — age, not the renter',
            fixed: { date: d(-1), by: 'Josh', note: 'cleaned the contactor' } },   // D132: one of two repaired
        ],
      }),
      parts: [
        line(1, { manufacturer: m, part_number: '290-1100', description: 'Transaxle', qty: 1, damage: true }),
        line(2, { manufacturer: m, part_number: '21-422S', description: 'Squeegee blade rear', qty: 2,
          state: 'DELIVERED', delivered: d(-1), source: 'SHOP-STOCK', damage: true }),
        line(3, { manufacturer: m, part_number: '150-2210', description: 'Drive contactor', qty: 1 }),
      ],
      labor: [
        { date: d(-1), who: 'Josh', hours: 0.75, kind: 'TRAVEL', note: 'out to the site' },
        { date: d(-1), who: 'Josh', hours: 3, kind: 'LABOR', note: 'pulled the transaxle', damage: true },
        { date: d(-1), who: 'Josh', hours: 0.5, kind: 'LABOR', note: 'contactor check' },
      ],
      log: logOf([
        [ts(-2, '08:20'), 'Josh', 'opened by Josh (REPAIR) — 3 part line(s), inspection pending'],
        [ts(-1, '15:30'), 'Josh', 'inspection DONE by Josh — 702 h written to the unit; 3/9 rows answered; 2 flag(s)'],
      ]),
    }));
  }
  if (damageTicket) {
    const u = units.find((x) => x.serial === damageTicket.serial);
    const m = mfr(u);
    out.push(wo('W1008', u, {
      age: 9, status: 'CLOSED', purpose: 'RETURN', closed: d(-3), opened_by: 'Zac',
      note: 'back from Lakeshore — forks went through the deck',
      renter: damageTicket.renter, billing_ticket: damageTicket.ticket,
      inspection: sheet(u, {
        status: 'DONE', done: d(-6), tech: 'Zac', readings: { hours_key: 1188 },
        items: [{ id: 'ctl.key_switch', result: 'PROBLEM', note: 'key snapped off in the switch', damage: true }],
      }),
      parts: [
        line(1, { manufacturer: m, part_number: '290-1100', description: 'Transaxle', qty: 1,
          state: 'DELIVERED', ordered: d(-8), vendor: 'RPS', vendor_ref: 'SO-449930', delivered: d(-5), damage: true }),
        line(2, { manufacturer: m, part_number: '21-422S', description: 'Squeegee blade rear', qty: 2,
          state: 'DELIVERED', delivered: d(-6), source: 'SHOP-STOCK', damage: true }),
      ],
      labor: [
        { date: d(-5), who: 'Zac', hours: 2.5, kind: 'LABOR', note: 'transaxle swap', damage: true },
        { date: d(-6), who: 'Zac', hours: 1, kind: 'LABOR', note: 'return check + the sheet' },
      ],
      log: logOf([
        [ts(-9, '10:05'), 'Zac', 'opened by Zac (RETURN) — 0 part line(s), inspection pending; renter Lakeshore Beverage'],
        [ts(-3, '16:10'), 'Matt', 'CLOSED by Matt'],
        [ts(-3, '16:10'), 'engine', `damage handed off → ${damageTicket.ticket} (NEEDS-QUOTE, Lakeshore Beverage)`],
      ]),
    }));
  }
  if (noRenterUnit) {
    out.push(wo('W1009', noRenterUnit, {
      age: 1, purpose: 'RETURN', opened_by: 'Zac', note: 'came back from a demo with a cracked cover',
      inspection: sheet(noRenterUnit, { status: 'SKIPPED', skipped_reason: 'cover only — looked it over at the dock', done: d(0), tech: 'Zac' }),
      labor: [{ date: d(0), who: 'Zac', hours: 1.5, kind: 'LABOR', note: 'cover swap', damage: true }],
      log: logOf([[ts(-1, '13:40'), 'Zac', 'opened by Zac (RETURN) — 0 part line(s), inspection pending']]),
    }));
  }

  const lines = out.flatMap((w) => w.parts.map((p) => ({ w, p })));
  const cnt = (st) => lines.filter(({ p }) => p.state === st).length;
  return {
    work_orders: out,
    work_order_summary: {
      open: out.filter((w) => w.status === 'OPEN').length,
      inspections_pending: out.filter((w) => w.status === 'OPEN' && w.inspection.status === 'PENDING').length,
      inspections_done_7d: out.filter((w) => w.inspection.status === 'DONE' && w.inspection.done >= d(-7)).length,
      parts_requested: cnt('REQUESTED'),
      parts_ordered: cnt('ORDERED'),
      parts_in_transit: cnt('IN-TRANSIT'),
      delivered_30d: lines.filter(({ p }) => p.state === 'DELIVERED' && p.delivered_age_days <= 30).length,   // D70
      open_by_stage: ['WAITING-ON-PARTS', 'SCHEDULED', 'IN-PROGRESS', 'READY-TO-SCHEDULE']                   // D92
        .reduce((o, st) => ({ ...o, [st]: out.filter((w) => w.stage === st).length }), {}),
      closed_window_days: 365,                                                                              // D70
      damage_open: out.filter((w) => w.status === 'OPEN' && w.damage && !w.damage.billing_ticket).length,  // D126
    },
  };
}

/* --------------------------------------------------------- leads (schema 5)
 * Hand-built, not generated: §8 of the work order names the exact cases the
 * Leads tab has to survive, and a random walk can't promise them.
 *
 * The engine derives ages, staleness, medians and percentages from a lead's
 * stage history. There is no history here — the derived fields are written
 * directly, chosen so the scoreboard and the insights tables agree with the
 * leads[] rows a reader can count for themselves.
 *
 * `withLeads: false` produces the shape the REAL snapshot has on a quiet day:
 * no leads at all, money rows that are zero, and every rate/median null with
 * `insufficient: true`. That is the empty state the tab must render — not an
 * absent key, which is what a schema-4 snapshot looks like instead.
 */

// Commission is engine-computed from the deal value. Reproduced here only so
// the mock's numbers add up; the site never does this arithmetic.
const COMMISSION_RATES = { 'SALE-NEW': 0.045, 'SALE-USED': 0.045, RENTAL: 0.07 };
const LEAD_STAGE_LIST = ['RECEIVED', 'CONTACTED', 'QUOTED', 'DEMO-SCHEDULED', 'DEMO-DONE', 'PO-RECEIVED', 'INVOICED'];   // +PO-RECEIVED, D55
const LEAD_SOURCE_LIST = ['WEB-FORM', 'PAID-SEARCH', 'PHONE', 'EMAIL', 'WALK-IN', 'REFERRAL', 'OUTBOUND', 'SERVICE-UPSELL', 'MACHINIO'];
const LEAD_INTEREST_LIST = ['SALE-NEW', 'SALE-USED', 'RENTAL', 'SERVICE', 'PARTS'];
const LEAD_LOST_REASONS = ['PRICE', 'COMPETITOR', 'NO-BUDGET', 'TIMING', 'OUT-OF-AREA', 'OTHER'];   // OUT-OF-AREA: D137 (the engine's list)
const LEAD_ASSIGNEES = ['Kevin', 'Matt'];

/** An instant, N days back and at a plausible hour — `stage_since` is a datetime. */
const dt = (daysBack, hour = 14) => new Date(TODAY - daysBack * DAY + hour * 3600000).toISOString();
/** "2026-09" for N months back. Built from parts; never string-sliced arithmetic. */
function monthBack(n) {
  const now = new Date(TODAY);
  const m = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, 1));
  return m.toISOString().slice(0, 7);
}
const median = (nums) => {
  const a = nums.filter((n) => typeof n === 'number').sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : Math.round(((a[mid - 1] + a[mid]) / 2) * 10) / 10;
};

function buildLeads({ withLeads, demoHold, demoUnit, service_queue }) {
  const commissionOf = (interest, value) => {
    const rate = COMMISSION_RATES[interest];
    // null when unset OR when the interest earns no commission (SERVICE/PARTS).
    return rate == null || value == null ? null : Math.round(value * rate * 100) / 100;
  };

  const mk = (o) => {
    const value = o.value == null ? null : o.value;
    return {
      lead: o.lead,
      status: o.status || 'OPEN',
      stage: o.stage,
      customer: o.customer,
      contact: o.contact || null,
      phone: o.phone || null,
      email: o.email || null,
      site: o.site || null,
      geo: geoFor(o.site),               // schema 7 (D52), from `site`
      source: o.source,
      interest: o.interest,
      machine: o.machine || null,
      serial: o.serial || null,
      value,
      potential_commission: commissionOf(o.interest, value),
      quote: o.quote || null,
      demo: o.demo || null,
      assigned: o.assigned || 'Kevin',
      priority: o.priority || 'MEDIUM',
      next_action: o.next_action || null,
      opened: d(-o.totalDays),
      opened_by: o.opened_by || 'Kevin',
      stage_since: dt(o.stageDays, 10),
      first_contact: o.contactHours == null ? null : dt(o.totalDays - (o.contactHours / 24), 9),
      hours_to_contact: o.contactHours == null ? null : o.contactHours,
      age_in_stage_days: o.stageDays,
      age_total_days: o.totalDays,
      stale: o.stale || null,
      stale_reason: o.stale_reason || null,
      suggest_dead: !!o.suggest_dead,
      closed: o.closedDays == null ? null : d(-o.closedDays),
      close_reason: o.close_reason || null,
      close_note: o.close_note || null,
      invoice: o.invoice || null,
      po: o.po || null,                  // D55 — customer PO #, set on PO-RECEIVED
      machinio_ref: o.machinio_ref || null,
      related_ticket: o.related_ticket || null,
      // v2.4: the lead body, same {ts, who, text} shape as a ticket's.
      log: o.log || [],
      // schema 6. A QUOTE on a lead carries a customer-facing price, which is
      // fine — the customer already has it. Docs are never stripped and never
      // role-gated, so this survives the service money gate untouched.
      docs: o.docs || [],
      // D143 (additive, schema stays 8): {until, since, by, note} on a BACKBURNER row, else null;
      // the times it has been parked; the day it came back (cleared by the next applied event).
      backburner: o.backburner || null,
      backburner_times: o.backburner_times || 0,
      returned: o.returned || null,
    };
  };

  const ticket = (service_queue || []).find((t) => t.machine_owner === 'CUSTOMER');

  const leads = !withLeads ? [] : [
    // -- RECEIVED: two nobody has called yet, which is the nav badge's number.
    mk({ lead: 'L1001', stage: 'RECEIVED', customer: 'Cedar Ridge Foods', contact: 'Dana Whitlock',
      phone: '262-555-0148', email: 'dana@cedarridge.example', site: 'Oconomowoc WI 53066',
      source: 'WEB-FORM', interest: 'RENTAL', machine: '28" rider, 3 months', value: 9800,
      priority: 'HIGH', next_action: 'Call this morning', stageDays: 1, totalDays: 1 }),
    // D52 §4: out of state. A real, open, working lead — it just has no place on
    // a map of Wisconsin. in_wi: false, so it is NEVER pinned at the edge; it
    // goes to the off-map list with its address intact.
    mk({ lead: 'L1002', stage: 'RECEIVED', customer: 'Bellmont Distribution', contact: 'Ray Ackerman',
      phone: '419-555-0192', site: 'Toledo OH 43604', source: 'PAID-SEARCH', interest: 'SALE-NEW',
      machine: 'Walk-behind, 20" disk', value: 12400, assigned: 'Matt', opened_by: 'Matt',
      stale: 'yellow', stale_reason: 'Four business days in Received with no call logged',
      next_action: 'Nobody has called — do it today', stageDays: 4, totalDays: 4 }),

    // -- CONTACTED: one healthy, one rotting hard enough that the engine says so.
    mk({ lead: 'L1003', stage: 'CONTACTED', customer: 'Northgate Fulfillment', contact: 'Priya Raman',
      phone: '608-555-0117', email: 'praman@northgate.example', site: 'Sun Prairie WI 53590',
      source: 'PHONE', interest: 'RENTAL', machine: 'Rider scrubber, 6 weeks', value: 7350,
      contactHours: 1.5, next_action: 'Send the weekly rate sheet', stageDays: 2, totalDays: 3 }),
    mk({ lead: 'L1004', stage: 'CONTACTED', customer: 'Juniper Metalworks', contact: 'Tom Beier',
      phone: '920-555-0163', site: 'Jefferson WI 53549', source: 'MACHINIO', interest: 'SALE-USED',
      machine: 'Used 32" rider under $18k', value: 16500, assigned: 'Matt', opened_by: 'Matt',
      contactHours: 26, stale: 'red', stale_reason: 'Eleven business days since the last contact',
      suggest_dead: true, machinio_ref: 'MCH-88421', next_action: null, stageDays: 11, totalDays: 14,
      log: logOf([
        [ts(-14), null, 'imported from Machinio MCH-88421: enquiry on a used 32" rider.'],
        [ts(-13, '09:10'), 'Matt', 'Matt RECEIVED \u2192 CONTACTED: Left a voicemail.'],
        [ts(-8, '09:15'), 'Matt', 'Matt: Second voicemail. No callback.'],
      ]) }),

    // -- QUOTED: one with the quote object filled in, one big one.
    mk({ lead: 'L1005', stage: 'QUOTED', customer: 'Harbor Line Logistics', contact: 'Marcus Idle',
      phone: '262-555-0175', email: 'm.idle@harborline.example', site: 'Kenosha WI 53142',
      source: 'REFERRAL', interest: 'SALE-NEW', machine: 'Nordvale SC-2400', value: 28900,
      quote: { number: '990142', file: null, sent: d(-5) }, contactHours: 3,
      next_action: 'Follow up Thursday', stageDays: 5, totalDays: 9,
      docs: [
        doc('7e6b02fd419ac83b', '2026-09-03-HarborLine-Quote-990142.pdf', 'QUOTE', 132880, -5, false),
        // D77: Kevin's walk-through photo — a crew upload, so it carries a ✕.
        doc('3b9e5d20c4a17f86', 'WO-L1005-20260904-1015.jpg', 'PHOTO', 412880, -4, true),
      ],
      log: logOf([
        [ts(-9, '08:50'), 'Kevin', 'opened by Kevin (RECEIVED, REFERRAL): Sent over by Harbor Line\u2019s maintenance lead.'],
        [ts(-9, '11:55'), 'Kevin', 'Kevin RECEIVED \u2192 CONTACTED: Talked to Marcus. Two shifts, tile and sealed concrete, wants a rider.'],
        // v2.5: the ENGINE's own lead-log rows never carry a figure ("value set" /
        // "value updated"). D111 (2026-10-19): a price a person types into a note
        // is fine and ships as typed; only a COMMISSION figure is forbidden in
        // free text (the engine's commission_sweep redacts it). This fixture stays
        // figure-free so selftest-render's "no structured money on a tech's page"
        // check keeps meaning what it says.
        [ts(-5, '14:03'), 'Kevin', 'Kevin value set'],
        [ts(-5, '14:06'), 'Kevin', 'Kevin CONTACTED \u2192 QUOTED: Quote 990142 sent. He is taking it to their CFO Thursday.'],
      ]) }),
    mk({ lead: 'L1006', stage: 'QUOTED', customer: 'Quarry Road Aggregates', contact: 'Lena Faust',
      phone: '608-555-0134', site: 'Beloit WI 53511', source: 'OUTBOUND', interest: 'RENTAL',
      machine: 'Two riders, 6 months', value: 41200, priority: 'HIGH',
      quote: { number: '990139', file: null, sent: d(-2) }, contactHours: 0.5,
      next_action: 'They want a long-term number', stageDays: 2, totalDays: 12 }),

    // -- DEMO-SCHEDULED: one wired to a real hold (§4), one wired to a ticket.
    mk({ lead: 'L1007', stage: 'DEMO-SCHEDULED', customer: 'Cedar Ridge Foods', contact: 'Dana Whitlock',
      phone: '262-555-0148', site: 'Oconomowoc WI 53066', source: 'WALK-IN', interest: 'SALE-NEW',
      machine: demoUnit ? `${demoUnit.brand} ${demoUnit.model}` : 'Rider scrubber',
      serial: demoUnit ? demoUnit.serial : null, value: 24600, priority: 'HIGH',
      demo: demoHold ? { date: demoHold.start, serial: demoUnit.serial, hold_id: demoHold.id } : null,
      contactHours: 2, next_action: 'Confirm the dock time', stageDays: 1, totalDays: 6 }),
    mk({ lead: 'L1008', stage: 'DEMO-SCHEDULED', customer: 'Ironwood Packaging', contact: 'Sal Kittredge',
      phone: '414-555-0128', email: 'sal@ironwoodpack.example', site: 'Milwaukee WI 53207',
      source: 'SERVICE-UPSELL', interest: 'RENTAL', machine: 'Compact walk-behind', value: 5400,
      assigned: 'Matt', contactHours: 4.5, related_ticket: ticket ? ticket.ticket : null,
      next_action: 'Demo Tuesday, bring the small pad driver', stageDays: 3, totalDays: 11,
      // D59: CONTRACT — the signed rental agreement PDF, vault-minted. Nothing
      // in the site knows the word; it falls back to 📄 and a "Contract" label,
      // which is the whole point of the fallback. Lives here and not only on the
      // agreements row because agreements still have no detail sheet to draw it on.
      docs: [doc('5c1f7a2e08b4d963', '2026-09-25-RentalAgreement-R092526A.pdf', 'CONTRACT', 96410, -3)] }),

    // -- PO-RECEIVED (D55): the PO is in hand, the new build is with the factory,
    // and WSS is waiting on a serial before it can invoice. Nobody's fault, so
    // the sweep leaves it alone until stale_po_bdays (20) — three days in, it is
    // quiet. Its dollars show under Committed AND inside On the table.
    mk({ lead: 'L1015', stage: 'PO-RECEIVED', customer: 'Northgate Fulfillment', contact: 'Priya Raman',
      phone: '608-555-0117', email: 'praman@northgate.example', site: 'Sun Prairie WI 53590',
      source: 'REFERRAL', interest: 'SALE-NEW', machine: 'Nordvale SC-2400 (new build)',
      value: 31750, priority: 'HIGH', po: 'PO-48812', contactHours: 1.5,
      next_action: 'Chase the factory for a serial', stageDays: 3, totalDays: 34,
      log: logOf([
        [ts(-34, '08:12'), 'Kevin', 'opened by Kevin (RECEIVED, REFERRAL): Wants a new rider for the second shift.'],
        [ts(-20, '10:40'), 'Kevin', 'Kevin QUOTED \u2192 PO-RECEIVED: PO 48812; order submitted to the factory.'],
      ]) }),

    // -- a SERVICE lead: no value, and therefore no commission, by contract.
    // D52 §4: city precision only — the geocoder found the town and no street.
    // Draws as a HOLLOW pin and says so in the sheet. Must stay on an OPEN lead:
    // a closed one never reaches the map and would prove nothing.
    mk({ lead: 'L1009', stage: 'CONTACTED', customer: 'Meadowbrook Care', contact: 'Gail Ostrander',
      email: 'gostrander@meadowbrook.example', site: 'Fond du Lac WI 54935', source: 'EMAIL',
      interest: 'SERVICE', machine: 'Their own Halstead T-320', value: null,
      contactHours: 6, next_action: 'Quote the annual PM', stageDays: 3, totalDays: 3 }),

    // -- D143: one that came back off the backburner yesterday (the ↩ chip), fresh clock at its old stage.
    mk({ lead: 'L1018', stage: 'QUOTED', customer: 'Stonegate Cold Storage', contact: 'Bea Lindqvist',
      email: 'bea@stonegate.example', site: 'Waukesha WI 53186', source: 'PHONE', interest: 'SALE-NEW',
      machine: 'Nordvale SC-1700', value: 21400, contactHours: 2, stageDays: 1, totalDays: 64,
      returned: d(-1), backburner_times: 1, next_action: 'Call Bea — budget was due this month' }),

    // -- D143: two parked leads. Off the board, the map and every open figure; the strip lists
    //    them soonest first. The engine ships them after the OPEN rows, by `until`.
    mk({ lead: 'L1016', stage: 'QUOTED', status: 'BACKBURNER', customer: 'Kettle Moraine Plastics', contact: 'Jo Paavola',
      email: 'jo@kmplastics.example', site: 'West Bend WI 53095', source: 'WEB-FORM', interest: 'SALE-NEW',
      machine: 'Nordvale SC-2400', value: 27600, contactHours: 4, stageDays: 9, totalDays: 30,
      backburner: { until: d(18), since: d(-9), by: 'Kevin', note: 'New fiscal year starts next month — call then, they still want the 2400.' },
      backburner_times: 1 }),
    mk({ lead: 'L1017', stage: 'CONTACTED', status: 'BACKBURNER', customer: 'Pine Hollow Schools', contact: 'Arlo Dempsey',
      phone: '715-555-0122', site: 'Wausau WI 54401', source: 'EMAIL', interest: 'RENTAL', machine: 'Walk-behind for summer cleaning',
      value: 3900, assigned: 'Matt', contactHours: 30, stageDays: 20, totalDays: 41,
      backburner: { until: d(75), since: d(-20), by: 'Matt', note: 'Summer project — they will know the dates after the board meets.' },
      backburner_times: 2 }),

    // -- the win: stage INVOICED, status WON, closed inside this month.
    mk({ lead: 'L1010', stage: 'INVOICED', status: 'WON', customer: 'Lakeshore Bottling', contact: 'Erik Nyholm',
      phone: '920-555-0181', site: 'Sheboygan WI 53081', source: 'REFERRAL', interest: 'SALE-NEW',
      machine: 'Ironline T-500', value: 31500, invoice: '990665', quote: { number: '990131', file: null, sent: d(-19) },
      contactHours: 0.75, closedDays: 4, close_reason: 'WON', close_note: 'Took the demo unit',
      stageDays: 4, totalDays: 23 }),

    // -- two losses with reasons, and one that simply went quiet.
    mk({ lead: 'L1011', stage: 'QUOTED', status: 'LOST', customer: 'Prairie State Millwork', contact: 'Hank Obuya',
      site: 'Janesville WI 53545', source: 'PAID-SEARCH', interest: 'SALE-USED', machine: 'Used 26" rider',
      value: 14750, contactHours: 5, closedDays: 3, close_reason: 'PRICE',
      close_note: 'Came in $2,400 under us on a private sale', stageDays: 3, totalDays: 17 }),
    mk({ lead: 'L1012', stage: 'QUOTED', status: 'LOST', customer: 'Blue Fox Brewing', contact: 'Marta Reyes',
      site: 'Madison WI 53713', source: 'WEB-FORM', interest: 'RENTAL', machine: 'Walk-behind, 2 months',
      value: 4300, assigned: 'Matt', contactHours: 22, closedDays: 9, close_reason: 'COMPETITOR',
      close_note: 'Went with the Madison dealer for the shorter drive', stageDays: 9, totalDays: 26 }),
    // The fifth closed lead in the window, which is what tips `insufficient`
    // false and makes the conversion row and the insights tables render with
    // real numbers. Below five they must all read "not enough data" instead —
    // that path is the empty variant's job.
    mk({ lead: 'L1014', stage: 'CONTACTED', status: 'LOST', customer: 'Halcyon Print Works', contact: 'Owen Brisk',
      site: 'Racine WI 53403', source: 'PHONE', interest: 'SALE-NEW', machine: 'Nordvale SC-1700',
      value: 19800, contactHours: 8, closedDays: 12, close_reason: 'NO-BUDGET',
      close_note: 'Capital freeze until the new fiscal year', stageDays: 12, totalDays: 30 }),
    mk({ lead: 'L1013', stage: 'RECEIVED', status: 'DEAD', customer: 'Fenwick Auto Group',
      site: 'Brookfield WI 53045', source: 'MACHINIO', interest: 'PARTS', machine: 'Squeegee blades, unknown model',
      value: null, machinio_ref: 'MCH-88109', closedDays: 6, close_reason: 'SILENT',
      close_note: 'Three calls, no answer', stageDays: 6, totalDays: 21 }),
  ];

  /* ---- everything below is DERIVED from the rows above, so the tab's numbers
     and the cards a reader can count always agree. ---- */

  const open = leads.filter((l) => l.status === 'OPEN');
  const won = leads.filter((l) => l.status === 'WON');
  const lost = leads.filter((l) => l.status === 'LOST');
  const dead = leads.filter((l) => l.status === 'DEAD');
  const stale = leads.filter((l) => l.stale === 'red' || l.stale === 'yellow');
  const parked = leads.filter((l) => l.status === 'BACKBURNER')   // D143, soonest first
    .sort((a, b) => a.backburner.until.localeCompare(b.backburner.until));
  const parkedBlock = { count: parked.length, next_until: parked.length ? parked[0].backburner.until : null };
  const sum = (list, key) => Math.round(list.reduce((n, l) => n + (l[key] || 0), 0) * 100) / 100;
  // Every stage an OPEN lead can sit in — i.e. all but INVOICED, which is a
  // stage a won deal passes through rather than a column. Derived, not sliced:
  // the old `.slice(0, 5)` silently dropped PO-RECEIVED when D55 added it.
  const OPEN_STAGES = LEAD_STAGE_LIST.filter((s) => s !== 'INVOICED');
  const openByStage = Object.fromEntries(OPEN_STAGES.map((s) => [s, open.filter((l) => l.stage === s).length]));

  const leads_summary = {
    open_by_stage: openByStage,
    received_uncontacted: open.filter((l) => l.stage === 'RECEIVED' && !l.first_contact).length,
    stale_count: stale.length,
    closed_recent: { WON: won.length, LOST: lost.length, DEAD: dead.length },
    money_fields: ['value', 'potential_commission'],
    stages: LEAD_STAGE_LIST,
    sources: LEAD_SOURCE_LIST,
    interests: LEAD_INTEREST_LIST,
    lost_reasons: LEAD_LOST_REASONS,
    assignees: LEAD_ASSIGNEES,
    commission_rates: COMMISSION_RATES,
    backburner: parkedBlock,   // D143 BB9
  };

  const contacted = leads.filter((l) => typeof l.hours_to_contact === 'number');
  const closedForRates = won.length + lost.length + dead.length;
  const enoughToRate = closedForRates >= 5;

  // D55: PO in hand, order with the factory. A subset of "on the table", not a
  // sibling — the engine sums it the same way (wss_leads.scoreboard).
  const committed = open.filter((l) => l.stage === 'PO-RECEIVED');

  const scoreboard = {
    money: {
      on_table_value: sum(open, 'value'),
      on_table_commission: sum(open, 'potential_commission'),
      committed_value: sum(committed, 'value'),
      committed_commission: sum(committed, 'potential_commission'),
      committed_count: committed.length,
      backburner_value: sum(parked, 'value'),   // D143 BB9 — inside money, so service loses it with the rest
      this_month_won_value: sum(won, 'value'),
      this_month_commission: sum(won, 'potential_commission'),
      baseline: {
        months: [monthBack(1), monthBack(2), monthBack(3)],
        won_count_avg: withLeads ? 1.7 : 0,
        won_value_avg: withLeads ? 24300 : 0,
        commission_avg: withLeads ? 1150.5 : 0,
      },
    },
    this_month: { month: monthBack(0), won_count: won.length, baseline_won_count_avg: withLeads ? 1.7 : 0 },
    speed: {
      median_hours_to_contact: median(contacted.map((l) => l.hours_to_contact)),
      n: contacted.length,
      window_days: 30,
      same_day_streak: withLeads ? 4 : 0,          // >= 3 lights the 🔥
    },
    conversion: {
      window_days: 90,
      n: closedForRates,
      received_to_quoted_pct: enoughToRate ? 62 : null,
      quoted_to_won_pct: enoughToRate ? 33 : null,
      median_days_to_win: enoughToRate ? 21 : null,
      insufficient: !enoughToRate,
    },
    stale: {
      count: stale.length,
      red: stale.filter((l) => l.stale === 'red').length,
      yellow: stale.filter((l) => l.stale === 'yellow').length,
      leads: stale.map((l) => l.lead),
    },
    open: { count: open.length, by_stage: openByStage },
    backburner: parkedBlock,   // D143 BB9 — counts, every role
  };

  // A group-by that mirrors what the engine publishes: counts, a win rate that
  // is null until there is something to divide, and won_value as DEAL SIZE —
  // which is why insights survives the §6 money strip untouched.
  const groupBy = (key) => {
    const out = {};
    for (const l of leads) {
      const k = l[key];
      if (!k) continue;
      const g = out[k] || (out[k] = { leads: 0, won: 0, lost: 0, won_value: 0, win_rate_pct: null });
      g.leads++;
      if (l.status === 'WON') { g.won++; g.won_value += l.value || 0; }
      if (l.status === 'LOST' || l.status === 'DEAD') g.lost++;
    }
    for (const g of Object.values(out)) {
      const decided = g.won + g.lost;
      g.win_rate_pct = decided ? Math.round((g.won / decided) * 100) : null;
    }
    return out;
  };

  const byInterest = groupBy('interest');
  const wonTotal = won.length;
  byInterest._rental_share_of_wins_pct = wonTotal
    ? Math.round((won.filter((l) => l.interest === 'RENTAL').length / wonTotal) * 100) : null;

  const machines = {};
  for (const l of leads) {
    if (!l.machine) continue;
    const g = machines[l.machine] || (machines[l.machine] = { leads: 0, won: 0 });
    g.leads++;
    if (l.status === 'WON') g.won++;
  }

  const ZIP_RE = /\b(\d{5})\b/;
  const by_zip = {};
  for (const l of leads) {
    const m = l.site && ZIP_RE.exec(l.site);
    if (!m) continue;
    const g = by_zip[m[1]] || (by_zip[m[1]] = { leads: 0, won: 0 });
    g.leads++;
    if (l.status === 'WON') g.won++;
  }

  const lostReasons = {};
  for (const l of lost.concat(dead)) {
    if (!l.close_reason) continue;
    lostReasons[l.close_reason] = (lostReasons[l.close_reason] || 0) + 1;
  }

  const insights = {
    window_days: 90,
    n: leads.length,
    min_n: 5,
    insufficient: !enoughToRate,
    by_source: groupBy('source'),
    by_interest: byInterest,
    machines,
    lost: {
      n: lost.length + dead.length,
      reasons: lostReasons,
      median_value_won: median(won.map((l) => l.value)),
      median_value_lost: median(lost.map((l) => l.value)),
    },
    funnel: {
      median_bdays_in_stage: Object.fromEntries(LEAD_STAGE_LIST.filter((s) => s !== 'INVOICED').map((s) => {
        const rows = leads.filter((l) => l.stage === s);
        return [s, rows.length ? median(rows.map((l) => l.age_in_stage_days)) : null];
      })),
      median_quote_to_decision_bdays: enoughToRate ? 6 : null,
    },
    by_zip,
  };

  return { leads, leads_summary, scoreboard, insights };
}

/**
 * D134 v2.0 — hours on every job. Every ticket gets `labor[]` (its own
 * entries, the work order's shape minus damage) and `hours_total` (the H3
 * pool: own + every tied work order's — tied by `ticket`, the damage block's
 * billing ticket, or the ticket's `damage_wo`); every work order gets
 * `hours_pool` (its tied ticket's pool, else its own hours); every dispatch row
 * gets `hours` (null until Done; a couple of DONE rows carry a door-to-door
 * figure); the snapshot gets `hours_summary` {from, by_month} for this year and
 * last. All invented. The empty variant: no rows, an empty summary.
 */
function buildHours({ withHours, service_queue, work_orders, dispatch }) {
  const L = (date, who, hours, kind = 'LABOR', note = null) => ({ date, who, kind, hours, note });
  const open = service_queue.filter((t) => t.status === 'OPEN' && t.machine_owner === 'CUSTOMER');
  for (const t of service_queue) t.labor = [];
  if (withHours && open[0]) open[0].labor = [L(d(-2), 'Josh', 0.75, 'TRAVEL', 'drive out'), L(d(-2), 'Josh', 1.5, 'LABOR', 'diagnosed the key switch')];
  if (withHours && open[1]) open[1].labor = [L(d(-1), 'Zac', 2)];
  // a ticket worked on its work order only: link one OPEN WO to a fleet ticket that has none
  const fleetT = service_queue.find((t) => t.status === 'OPEN' && t.machine_owner === 'WSS');
  const woWithHours = (work_orders || []).find((w) => w.status === 'OPEN' && w.hours_total > 0 && !w.ticket);
  if (withHours && fleetT && woWithHours && !(work_orders || []).some((w) => w.ticket === fleetT.ticket)) woWithHours.ticket = fleetT.ticket;
  const tied = (t, w) => w.ticket === t.ticket || (w.damage && w.damage.billing_ticket === t.ticket) || t.damage_wo === w.id;
  for (const t of service_queue) {
    const own = t.labor.reduce((n, l) => n + l.hours, 0);
    const linked = (work_orders || []).filter((w) => tied(t, w)).reduce((n, w) => n + (w.hours_total || 0), 0);
    t.hours_total = Math.round((own + linked) * 100) / 100;
  }
  for (const w of work_orders || []) {
    const t = service_queue.find((x) => tied(x, w));
    w.hours_pool = t ? t.hours_total : (w.hours_total || 0);
  }
  let k = 0;
  for (const r of dispatch) r.hours = r.status === 'DONE' && (k++ % 2 === 0) ? 1.25 : null;
  if (!withHours) return { from: `${new Date().getFullYear() - 1}-01-01`, by_month: {} };
  const y = new Date().getFullYear();
  return {
    from: `${y - 1}-01-01`,
    by_month: { [`${y - 1}-11`]: { service: 31.5, fleet: 44, delivery: 12.25 }, [`${y}-10`]: { service: 40.25, fleet: 58.5, delivery: 16 } },
  };
}

/**
 * The pre-Dispatch snapshot, rebuilt from a schema-3 one. Kept for one release
 * so a board pointed at a stale KV value still renders during the cutover:
 * the old six-stage service queue with `ticket_id` / `unit_desc`, the singular
 * `units[].reservation` mirror, and none of the schema-3 arrays.
 */
function downgradeToSchema2(s3, ledger) {
  // The PRE-schema-3 vocabulary, verbatim. These are not our stage names any
  // more and must not be renamed with them — the whole point of this file is to
  // be an authentic old snapshot. 'INTAKE' here is correct; leave it alone.
  const OLD_STAGES = ['INTAKE', 'DIAGNOSED', 'AWAITING-PARTS', 'IN-PROGRESS', 'READY-TO-INVOICE', 'DONE'];
  const snap = JSON.parse(JSON.stringify(s3));

  snap.meta.schema_version = 2;
  snap.meta.run_id = `mock-legacy-${new Date().toISOString().slice(0, 10)}`;
  delete snap.meta.hours_required_from;            // D134: an old snapshot has none of the hours keys
  delete snap.hours_summary;
  for (const r of snap.dispatch || []) delete r.hours;

  // Schema 2 carried acquisition_cost and book on every unit and a four-part
  // fleet_totals. Put them back from the ledger: this file's only job is to be
  // an authentic OLD snapshot, and it doubles as proof that the page ignores
  // those fields now rather than merely not being sent them. It also has no
  // meta.utilization, so rendering it exercises the client-side fallback.
  delete snap.meta.utilization;
  const totals = { units: 0, cost: 0, book: 0, ask: 0 };
  for (const u of snap.units) {
    const money = (ledger && ledger.get(u.serial)) || {};
    u.acquisition_cost = typeof money.cost === 'number' ? money.cost : null;
    u.book = typeof money.book === 'number' ? money.book : null;
    totals.units += 1;
    totals.cost += u.acquisition_cost || 0;
    totals.book += u.book || 0;
    totals.ask += u.ask || 0;
  }
  snap.meta.fleet_totals = totals;

  // D64 postdates schema 2 by five versions: no lifecycle keys, no PENDING rows
  // (they never shipped), no implied agmt: holds, no pending_agreement. Every
  // row that remains is read as ACTIVE, which is exactly what the page must do.
  const D64_KEYS = ['status', 'lead', 'out_date', 'out_move', 'in_date', 'in_move', 'on_rent_since', 'days_on_rent', 'off_rent', 'delivery'];
  snap.agreements = snap.agreements.filter((a) => a.status !== 'PENDING');
  for (const a of snap.agreements) for (const k of D64_KEYS) delete a[k];
  const isAgmt = (h) => String(h.id || '').startsWith('agmt:');
  for (const u of snap.units) {
    delete u.pending_agreement;
    const had = u.reservations.length;
    u.reservations = u.reservations.filter((h) => !isAgmt(h));
    if (had !== u.reservations.length && u.unit_state === 'RESERVED' && !u.reservations.some((h) => h.status === 'current')) {
      u.unit_state = 'AVAILABLE';
    }
  }
  if (snap.reservations) {
    snap.reservations.upcoming = snap.reservations.upcoming.filter((h) => !isAgmt(h));
    snap.reservations.expired = snap.reservations.expired.filter((h) => !isAgmt(h));
  }

  for (const u of snap.units) {
    const cur = u.reservations.find((h) => h.status === 'current') || u.reservations.find((h) => h.status === 'future');
    u.reservation = cur
      ? { held_by: cur.held_by, purpose: cur.purpose, customer: cur.customer, until: cur.end }
      : { held_by: null, purpose: null, customer: null, until: null };
  }

  snap.service_queue = s3.service_queue.map((t, i) => ({
    ticket_id: `SVC-${1200 + i}`,
    customer: t.customer,
    serial: t.serial,
    unit_desc: t.equipment,
    stage: OLD_STAGES[i % OLD_STAGES.length],
    assigned: t.assigned || 'Josh',
    opened: t.opened,
    quote: t.quote ? t.quote.amount : null,
    machinio_ref: t.machinio_ref,
  }));
  // The old snapshot pointed units at the old ticket ids.
  const bySerial = new Map(snap.service_queue.filter((t) => t.serial).map((t) => [String(t.serial), t.ticket_id]));
  for (const u of snap.units) u.service_ticket = bySerial.get(String(u.serial)) || null;

  // D56 postdates schema 2 by five versions. Their ABSENCE is what an old
  // snapshot looks like, and the Shop List has to draw its rows with no age
  // rather than an "undefinedd" chip.
  for (const u of snap.units) { delete u.readiness_since; delete u.readiness_age_days; }

  delete snap.service_summary;
  delete snap.dispatch;
  delete snap.dispatch_warnings;
  // Schema 2 predates leads by three schema versions. Their ABSENCE (not an
  // empty array) is what a stale KV value looks like, and the Leads tab has to
  // say so rather than draw an empty board.
  delete snap.leads;
  delete snap.leads_summary;
  delete snap.scoreboard;
  delete snap.insights;
  // D65 postdates it too: no work orders, no summary, no unit keys. The Parts
  // strip must simply not draw and the unit page must offer the button anyway.
  delete snap.work_orders;
  delete snap.work_order_summary;
  for (const u of snap.units) { delete u.work_order; delete u.wo_parts_open; }
  // D67 / D69 postdate it too: no library, no unit keys. The work-order page
  // draws the sheet's readings / battery / comments without the rows.
  delete snap.inspection_checklist;
  // D78 postdates it too: no tape. The strip still draws — "nothing yet".
  delete snap.activity;
  // D88 postdates it too: no parts orders. The tab says so; the tracker draws without the band.
  delete snap.parts_orders;
  delete snap.parts_summary;
  // D127 postdates it too: no stock orders, no ledger. The tab's fold says "no shelf history yet".
  delete snap.stock_orders;
  delete snap.stock;
  delete snap.stock_summary;
  for (const u of snap.units) { delete u.wo_inspection; delete u.last_inspection; delete u.hours_as_of; }
  return snap;
}

/**
 * D67 — the row library, TRIMMED from the vault's real one to three sections
 * that still exercise every axis the page filters on: both scales, `shows_for`
 * on a section (class) and on rows (class · body_style · battery), and a retired
 * row that an old sheet still carries. Labels are generic shop wording.
 */
const CHECKLIST_FIXTURE = {
  version: 'mock-1.0',
  sections: [
    { id: 'bat', title: 'Batteries', instruction: 'WET packs: the cell grid above takes hydrometer, clarity and level per cell.',
      rows: [
        { id: 'bat.terminals', label: 'Battery terminals — clean tops, terminal condition', scale: 'FUNCTION' },
        { id: 'bat.cables', label: 'Battery cables', scale: 'FUNCTION' },
        { id: 'bat.watering', label: 'Single-point watering system', scale: 'FUNCTION', shows_for: { battery: ['WET'] } },
        { id: 'bat.charger', label: 'Battery charger', scale: 'FUNCTION' },
        { id: 'bat.old_gauge', label: 'Analog charge gauge', scale: 'FUNCTION', retired: '2026-09-20' },
      ] },
    { id: 'ctl', title: 'Check operation & condition of', instruction: 'Turn ON and test functionality.',
      rows: [
        { id: 'ctl.key_switch', label: 'Main power / key switch', scale: 'FUNCTION' },
        { id: 'ctl.estop', label: 'E-stop', scale: 'FUNCTION', shows_for: { class: ['SCRUBBER'] } },
        { id: 'ctl.drive_forward', label: 'Drive — forward', scale: 'FUNCTION' },
        { id: 'ctl.horn', label: 'Horn', scale: 'FUNCTION', shows_for: { body_style: ['RIDER', 'STAND-ON'] } },
        { id: 'ctl.seat_switch', label: 'Seat switch', scale: 'FUNCTION', shows_for: { body_style: ['RIDER'] } },
        { id: 'ctl.main_broom_ctl', label: 'Main broom lever / switch', scale: 'FUNCTION', shows_for: { class: ['SWEEPER'] } },
        { id: 'ctl.side_broom_lift', label: 'Side broom lift mechanism', scale: 'FUNCTION', shows_for: { class: ['SWEEPER'], body_style: ['RIDER', 'STAND-ON'] } },
        { id: 'ctl.side_broom', label: 'Side broom condition', scale: 'WEAR', shows_for: { class: ['SWEEPER'] } },
      ] },
    { id: 'deck', title: 'Scrub deck & squeegee', shows_for: { class: ['SCRUBBER'] },
      rows: [
        { id: 'deck.curtains', label: 'Deck curtains / wipers', scale: 'WEAR' },
        { id: 'deck.drivers', label: 'Deck brush drivers', scale: 'WEAR' },
        { id: 'sqg.blades', label: 'Check and rotate blades as needed', scale: 'FUNCTION' },
        { id: 'sqg.vac_hose', label: 'Squeegee vac hose', scale: 'FUNCTION' },
      ] },
  ],
};

/** The engine's category → class / body_style derivation, for the fixtures. */
function deriveProfileMock(category) {
  const c = String(category || '').toLowerCase();
  return {
    machine_class: c.includes('sweeper') ? 'SWEEPER' : 'SCRUBBER',
    body_style: c.includes('stand-on') || c.includes('chariot') ? 'STAND-ON' : c.includes('rider') || c.includes('ride-on') ? 'RIDER' : 'WALK-BEHIND',
  };
}

// ------------------------------------------------------------------------ main
const outdir = process.argv[2] || path.join(HERE, '..', 'docs', 'mock');
fs.mkdirSync(outdir, { recursive: true });

const full = build({ withServiceQueue: true });
const empty = build({ withServiceQueue: false });

/* D83 — machine quotes. Applied AFTER build() so nothing moves on the RNG.
 * Every lead carries `quotes: []` (always present, the engine's shape); L1006
 * gets an expired Q2001 + a viewed Q2002 (re-quote history), L1007 a bounced
 * Q2003. L1005 keeps its pre-D83 linked quote (untracked — no chip state).
 * Tokens are fake hex; totals are fake. The money_fields gain the dotted paths. */
const FAKE_TOKEN = { Q2001: '1'.repeat(32), Q2002: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', Q2003: '3'.repeat(32), Q2004: '4'.repeat(32) };
function addQuotes(snapshot) {
  if (!Array.isArray(snapshot.leads)) return;
  const q = (number, o) => ({
    number, file: `01-WSS/Quotes/2026-10/${number}-Mock.md`, sent: o.sent, sent_at: `${o.sent}T15:42:11.000Z`, by: o.by || 'Kevin',
    to: o.to, total: o.total, status: o.status, delivered_at: o.delivered_at || null, bounced_at: o.bounced_at || null,
    bounce_reason: o.bounce_reason || null, opened_at: o.opened_at || null, viewed_at: o.viewed_at || null,
    viewed_count: o.viewed_count || 0, expires: o.expires, pdf: `/q/${FAKE_TOKEN[number]}.pdf`,
  });
  for (const l of snapshot.leads) l.quotes = [];
  const l6 = snapshot.leads.find((l) => l.lead === 'L1006');
  if (l6) {
    const old = q('Q2001', { sent: d(-40), to: 'lena.faust@quarryroad.example', total: 39870.25, status: 'EXPIRED', delivered_at: `${d(-40)}T15:43:00.000Z`, expires: d(-10) });
    const now = q('Q2002', { sent: d(-2), to: 'lena.faust@quarryroad.example', total: 43466, status: 'VIEWED', delivered_at: `${d(-2)}T15:43:00.000Z`,
      opened_at: `${d(-1)}T13:05:00.000Z`, viewed_at: `${d(-1)}T13:06:00.000Z`, viewed_count: 2, expires: d(28) });
    l6.quotes = [old, now];
    l6.quote = { ...now };
  }
  const l7 = snapshot.leads.find((l) => l.lead === 'L1007');
  if (l7) {
    const b = q('Q2003', { sent: d(-3), to: 'dana@cedarridge.example', total: 12118.4, status: 'BOUNCED', bounced_at: `${d(-3)}T15:44:00.000Z`, bounce_reason: 'mailbox does not exist', expires: d(27) });
    l7.quotes = [b];
    l7.quote = { ...b };
  }
  if (snapshot.leads_summary) snapshot.leads_summary.money_fields = ['value', 'potential_commission', 'quote.total', 'quotes[].total'];
}
addQuotes(full.snapshot);
addQuotes(empty.snapshot);

/* D83 — the composer's FAKE catalog (GET /api/catalog in mock mode reads this file).
 * Invented models and prices; brand names only so the brand chips have something to narrow. */
const mockCatalog = {
  built: `${d(0)}T10:00:00-05:00`,
  machines: [
    { key: 'kodiak-kx20-walk-behind-scrubber-20-disk', title: 'Kodiak KX20 Walk-Behind Scrubber (20" Disk)', manufacturer: 'Kodiak', model: 'KX20-PA', stock: 'KX20-001', category: 'Floor Scrubbers', condition: 'new', list: 5400, series: 'KX Series', deck_in: 20, deck_type: 'D', image: null,
      // v1.3 (D91): the listing block — invented specs + copy; url on example.com, no photo in mock (no external assets).
      url: 'https://example.com/listings/kodiak-kx20-walk-behind-scrubber-20-disk',
      specs: [{ k: 'CLEANING PATH', v: '20"' }, { k: 'TANK SIZES', v: '12 GAL SOLUTION / 15 GAL RECOVERY' }, { k: 'PAD PRESSURE', v: '60 LBS' },
        { k: 'RUN TIME', v: 'UP TO 2.5 HOURS' }, { k: 'SQUEEGEE', v: '33"' }, { k: 'WEIGHT', v: '260 LBS (DRY)' }, { k: 'WARRANTY', v: '2 YEARS PARTS' }],
      description: 'The KX20 is a simple 20" disk scrubber for small floors: one switch, one valve, and a squeegee that lifts itself when you back up.\n\n- 20" disk deck, pad driver included\n- 12 gallon solution tank\n- Onboard charger\n\nMade for daily cleaning in shops, schools and stores.' },
    { key: 'kodiak-kx20-walk-behind-scrubber-17-disk', title: 'Kodiak KX20 Walk-Behind Scrubber (17" Disk)', manufacturer: 'Kodiak', model: 'KX17-PA', stock: 'KX17-001', category: 'Floor Scrubbers', condition: 'new', list: 5250, series: 'KX Series', deck_in: 17, deck_type: 'D', image: null },
    { key: 'factory-cat-mx-20-disk', title: 'Factory Cat MX Scrubber (20" Disk)', manufacturer: 'Factory Cat', model: 'MX-20D', stock: 'MX20D', category: 'Floor Scrubbers', condition: 'new', list: 9100, series: null, deck_in: 20, deck_type: 'D', image: null },
    { key: 'tomcat-rx-rider-28', title: 'Tomcat RX Rider Scrubber (28" Cylindrical)', manufacturer: 'Tomcat', model: 'RX-28C', stock: 'RX28', category: 'Floor Scrubbers', condition: 'new', list: 21500, series: null, deck_in: 28, deck_type: 'C', image: null },
    { key: 'nordvale-sw-36-sweeper', title: 'Nordvale SW-36 Walk-Behind Sweeper', manufacturer: 'Nordvale', model: 'SW-36', stock: null, category: 'Sweepers', condition: 'new', list: null, series: null, deck_in: null, deck_type: null, image: null },
  ],
  series: {
    'KX Series': { brand: 'Kodiak', groups: [
      { name: 'Battery & Charger Options', deck_min: null, deck_max: null, deck_type: null, items: [
        { part: 'KX-054', description: '85ah WET (2x) / Onboard Charger', list: 0 },
        { part: 'KX-035', description: '130ah WET (2x) / Onboard Charger', list: 55 },
        { part: 'KX-010', description: '115ah AGM (2x) / Onboard Charger', list: 150 } ] },
      { name: 'Squeegees - 17 Inch Deck', deck_min: 17, deck_max: 17, deck_type: null, items: [{ part: 'KX-019', description: '31" Squeegee', list: 0 }] },
      { name: 'Squeegees - 20 Inch Deck', deck_min: 20, deck_max: 20, deck_type: null, items: [{ part: 'KX-020', description: '33" Squeegee', list: 0 }] },
      { name: 'Brushes - 20 Inch Disk', deck_min: 20, deck_max: 20, deck_type: 'D', items: [{ part: 'KX-B20', description: 'Pad driver 20"', list: 95 }] },
    ] },
  },
  // D100 (2026-10-15): rental listings (invented rates), the delivery zones + a few cities, the fees, two add-ons.
  rentals: [
    { key: 'large-rider-floor-scrubber-rental', title: 'Large Rider Floor Scrubber Rental', manufacturer: 'Kodiak', model: 'KR-40D', stock: 'KR-40D', category: 'Floor Scrubber Rental', rate_class: 'Large Rider Scrubber',
      rates: { day: 500, weekend: 750, week: 1600, month: 3300, lt6: 2475, lt12: 1650 }, image: null, url: 'https://example.com/listings/large-rider-floor-scrubber-rental',
      specs: [{ k: 'CLEANING PATH', v: '40"' }, { k: 'TANK SIZES', v: '55 GAL SOLUTION / 60 GAL RECOVERY' }, { k: 'RUN TIME', v: 'UP TO 4 HOURS' }],
      description: 'Our biggest rental: a 40" rider for warehouses and big open floors.\n\n- 40" disk deck\n- 36V battery, charger included' },
    { key: 'small-walk-behind-floor-scrubber-rental', title: 'Small Walk-Behind Floor Scrubber Rental', manufacturer: 'Kodiak', model: 'KX20-R', stock: 'KX20-R', category: 'Floor Scrubber Rental', rate_class: 'Small Walk-Behind Scrubber',
      rates: { day: 250, weekend: 375, week: 650, month: 1225, lt6: 920, lt12: 615 }, image: null, url: 'https://example.com/listings/small-walk-behind-floor-scrubber-rental',
      specs: [{ k: 'CLEANING PATH', v: '20"' }], description: 'The easy one: fits through a standard door, charges overnight.' },
    { key: 'walk-behind-floor-sweeper-rental', title: 'Walk-Behind Floor Sweeper Rental', manufacturer: 'Nordvale', model: 'SW-34', stock: null, category: 'Floor Sweeper Rental', rate_class: 'Walk-Behind Sweeper',
      rates: { day: 250, weekend: 375, week: 725, month: 1450, lt6: 1090, lt12: 725 }, image: null, url: null, specs: [], description: null },
  ],
  delivery: { zones: [
    { zone: 'Local', minutes: 20, delivery: 75, pickup: 75, short_delivery: 90, short_pickup: 90 },
    { zone: 'Mid-Range', minutes: 45, delivery: 125, pickup: 125, short_delivery: 150, short_pickup: 150 },
    { zone: 'Extended', minutes: 75, delivery: 175, pickup: 175, short_delivery: 210, short_pickup: 210 },
    { zone: 'Max Range', minutes: 90, delivery: 250, pickup: 250, short_delivery: 300, short_pickup: 300 } ],
    cities: { oconomowoc: 'Local', ixonia: 'Local', watertown: 'Local', waukesha: 'Mid-Range', brookfield: 'Mid-Range', milwaukee: 'Extended', madison: 'Extended', racine: 'Max Range' },
    surcharge: 0.2, max_minutes: 90 },
  fees: [{ description: 'Tank Disposal / Excessive Cleaning Fee', amount: 250 }],
  addons: [
    { stock: 'ASFP0001', description: 'Auto-Scrub Detergent Fast Packs - For Floor Scrubbers', list: 58, group: 'Cleaning Solution' },
    { stock: 'DLQ4X1', description: 'Liquid Cleaner - Neutral pH - Light Duty - For Floor Scrubbers', list: 109, group: 'Cleaning Solution' },
    { stock: 'FLRPDS020', description: 'Floor Pads, 20" Red - Case of 5 pads', list: 44.2, group: 'Floor Pads' },
    // D135: the two PM-plan rows the engine builds from the service rate matrix — INVENTED prices (rule 1), the wording's shape only
    { stock: 'PM-WB', description: 'Basic Preventive Maintenance Plan (Annual) - <Brand> <Model>. Includes 3 on-site PM inspections per year (mock wording).', list: 612, group: 'PM Plan' },
    { stock: 'PM-RIDER', description: 'Basic Preventive Maintenance Plan (Annual) - <Brand> <Model>. Includes 3 on-site PM inspections per year (mock wording).', list: 1087.5, group: 'PM Plan' },
  ],
  business: { name: 'Wisconsin Scrub & Sweep', phone: '(555) 010-0000', email: 'info@example.com', url: 'https://example.com', street: '1 Example Way', city_line: 'Ixonia, WI 53036', city: 'Ixonia', region: 'WI' },
  valid_days: 30,
  sender: { mailbox: 'kevin@example.com', name: 'Kevin Example', title: 'Territory Manager', phone: '(555) 010-0001' },
};
fs.writeFileSync(path.join(outdir, 'mock-catalog.json'), JSON.stringify(mockCatalog, null, 2) + '\n');
// ---------------------------------------------------------------- D115: customers (FAKE — hard rule 1)
// The index + one card per customer, the shape the engine pushes and the Worker serves. The names are the
// snapshot's own fake CUSTOMERS so the card's "On the Tracker" block has rows to draw in mock mode.
const CU_CONTACTS = ['Dana Whitfield', 'Marcus Bell', 'Priya Nair', 'Theo Lindqvist'];
const CU_CITIES = ['Oconomowoc', 'Watertown', 'Waukesha', 'Milwaukee', 'Madison', 'Ixonia', null];
const CU_ITEMS = [
  ['Equipment Rental — 26" walk-behind scrubber · 2026-09-01 to 2026-09-05 (1 week)', 1, 1550],
  ['Factory Cat Mini-HD 26C · 24V wet · s/n 1-FAKE-0001', 1, 12995],
  ['Pads, 20" red — case of 5', 2, 88.4],
  ['Part Number: 260-3112D\nDescription: Motor, 0.75HP, 270RPM, 36V, w/connectors', 1, 272.1],
  ['Service labor — squeegee rebuild', 2.5, 287.5],
  ['Delivery', 1, 125], ['Pick-up', 1, 125],
];
const cuDocs = (n, seedDay) => Array.from({ length: Math.min(n, 5) }, (_, i) => {
  const lines = Array.from({ length: 1 + ((i + seedDay) % 3) }, (_, j) => CU_ITEMS[(i * 3 + j + seedDay) % CU_ITEMS.length])
    .map(([desc, qty, amount]) => ({ desc, qty, amount }));
  const total = Math.round(lines.reduce((a, l) => a + l.amount, 0) * 1.055 * 100) / 100;
  const status = i === 0 && seedDay % 3 === 0 ? 'OPEN' : (i === 2 && seedDay % 4 === 0 ? 'VOID' : 'PAID');
  const day = 20 - i * 23 - seedDay;
  const date = new Date(Date.UTC(2026, 9, 20)); date.setUTCDate(date.getUTCDate() + day - 20);
  return { type: i === 1 && seedDay % 5 === 0 ? 'SALES-RECEIPT' : 'INVOICE', num: String(44000 - i * 37 - seedDay), date: date.toISOString().slice(0, 10),
    total: status === 'VOID' ? 0 : total, balance: status === 'OPEN' ? total : 0, status,
    po: seedDay % 2 ? `PO-${1000 + seedDay}` : `Verbal-${CU_CONTACTS[seedDay % CU_CONTACTS.length].split(' ')[0]}`,
    ordered_by: CU_CONTACTS[seedDay % CU_CONTACTS.length], lines };
});
const cuCards = {};
const cuIndex = CUSTOMERS.map((name, i) => {
  const id = String(100 + i);
  const n = i % 7 === 6 ? 0 : 1 + (i * 5) % 11;
  const docs = cuDocs(n, i);
  const card = { id, name, company: i % 4 === 0 ? `${name} LLC` : null, contact: CU_CONTACTS[i % CU_CONTACTS.length],
    email: `ap@${name.toLowerCase().replace(/[^a-z]+/g, '')}.example.com`, phone: `(555) 01${String(i).padStart(2, '0')}-${String(1000 + i * 37).slice(-4)}`,
    city: CU_CITIES[i % CU_CITIES.length], state: 'WI', active: i % 9 !== 8, balance: docs.filter((d) => d.status === 'OPEN').reduce((a, d) => a + d.balance, 0),
    first_sale: n ? '2024-03-11' : null, last_sale: n ? docs[0].date : null, sales_count: n, docs };
  cuCards[id] = card;
  return { id, name, company: card.company, city: card.city, last: card.last_sale };
});
// D128: a second QuickBooks customer whose COMPANY is an existing name — so a ticket for that customer matches
// two index rows exactly (the ticket's 📇 row then opens the lookup pre-filled, "(2 matches)").
{
  const twin = CUSTOMERS.find((n) => n === 'Fairmont Dairy');
  const id = String(100 + CUSTOMERS.length);
  const docs = cuDocs(2, CUSTOMERS.length);
  cuCards[id] = { id, name: `${twin} — Jefferson plant`, company: twin, contact: CU_CONTACTS[1], email: 'plant2@fairmontdairy.example.com',
    phone: '(555) 0199-0042', city: 'Jefferson', state: 'WI', active: true, balance: 0, first_sale: '2025-04-02', last_sale: docs[0].date, sales_count: 2, docs };
  cuIndex.push({ id, name: cuCards[id].name, company: twin, city: 'Jefferson', last: docs[0].date });
}
cuIndex.sort((a, b) => a.name.localeCompare(b.name));
const mockCustomers = { index: { built: '2026-10-20T17:00:00Z', count: cuIndex.length, customers: cuIndex }, cards: cuCards };
fs.writeFileSync(path.join(outdir, 'mock-customers.json'), JSON.stringify(mockCustomers, null, 2) + '\n');
console.log(`mock-customers.json: ${cuIndex.length} fake customers`);

console.log(`mock-catalog.json: ${mockCatalog.machines.length} fake machines, ${Object.keys(mockCatalog.series).length} series, ${mockCatalog.rentals.length} rentals, ${mockCatalog.addons.length} add-ons`);

for (const [name, snapshot] of [
  ['mock-full.json', full.snapshot],
  ['mock-empty.json', empty.snapshot],
  ['mock-legacy.json', downgradeToSchema2(full.snapshot, full.ledger)],
]) {
  const file = path.join(outdir, name);
  fs.writeFileSync(file, JSON.stringify(snapshot, null, 2) + '\n');
  console.log(
    `${name}: schema ${snapshot.meta.schema_version} · ${snapshot.units.length} units, ` +
    `${snapshot.agreements.length} agreements, ${snapshot.service_queue.length} tickets, ` +
    `${(snapshot.dispatch || []).length} dispatch rows -> ${path.relative(process.cwd(), file)}`
  );
}

// Sample UNAPPLIED events, shaped exactly as the Worker stores them. This is not
// part of the snapshot contract — the Worker returns pending separately — so it
// gets its own file, loaded only by ?mock=full&pending=1.
const avail = full.snapshot.units.filter((u) => u.unit_state === 'AVAILABLE');
// Derived, never pinned: the pick-up rows are numbered off whichever units the
// generator releases, so a hard-coded `m-pu-<serial>` here rots the day that set
// changes (it did, at D59).
const claimedPickup = full.snapshot.dispatch.find((r) => r.source === 'RENTAL-RETURN' && r.status === 'SCHEDULED');
// A unit with no open work order, for the pending OPEN (D65).
const woOpenUnit = full.snapshot.units.find((u) => u.work_order == null && u.unit_state === 'IN-SHOP' && u !== avail[1]);
const ago = (mins) => new Date(Date.now() - mins * 60000).toISOString();
const pending = [
  {
    id: 'evt-mock-1',
    ts: ago(180),
    actor: 'Kevin', role: 'sales',
    action: 'reserve', serial: avail[0].serial,
    payload: { customer: 'Ironwood Packaging', purpose: 'quote hold', start: d(3), end: d(6) },
  },
  {
    id: 'evt-mock-2',
    ts: ago(40),
    actor: 'Josh', role: 'service',
    action: 'readiness', serial: avail[1].serial,
    payload: { readiness: 'NEEDS-PREP', note: 'squeegee blades ordered' },
  },
  // The one write with no id of its own: the engine assigns the ticket number.
  // The Service tab has to badge it as a synthetic RECEIVED card (§3.1, §8).
  {
    id: 'evt-mock-3',
    ts: ago(12),
    actor: 'Josh', role: 'service',
    action: 'ticket_open', serial: null,
    payload: {
      machine_owner: 'CUSTOMER', serial: null, equipment: 'Halstead T-320 (customer owned)',
      customer: 'Northgate Fulfillment', issue: 'Batteries not holding a charge overnight',
      priority: 'HIGH', site: 'Sun Prairie WI', location: 'AT-CUSTOMER',
      intake_move: 'PICKUP', return_move: 'DELIVER',
    },
  },
  // A claim on an existing row -> the row badges pending and stays in Open.
  {
    id: 'evt-mock-4',
    ts: ago(6),
    actor: 'Kevin', role: 'sales',
    action: 'dispatch_claim', serial: null,
    payload: { dispatch_id: 'm-si-2201', rig: 'TRAILER-6000', date: d(1), driver: 'Kevin' },
  },
  // A stage move on a ticket -> the ticket badges pending, the card does not move.
  // Zac is deliberately NOT one of the three mock identities (owner=Matt,
  // sales=Kevin, service=Josh), so this event is undoable by nobody on the
  // board — which is how the render test proves the Undo control is per-actor
  // and not merely per-role (D46).
  {
    id: 'evt-mock-5',
    ts: ago(3),
    actor: 'Zac', role: 'service',
    action: 'ticket_update', serial: null,
    payload: { ticket: 'S1004', stage: 'IN-PROGRESS', note: 'Pump landed early' },
  },
  // Matt's own tap, so the owner has something to undo — and something to be
  // refused on (evt-mock-5 above).
  {
    id: 'evt-mock-6',
    ts: ago(2),
    actor: 'Matt', role: 'owner',
    action: 'dispatch_done', serial: null,
    payload: { dispatch_id: claimedPickup.id, note: 'Back in the yard' },
  },
  // schema 5. Like ticket_open, a pending lead_open has no number of its own —
  // the Leads tab has to badge it without inventing "L????".
  {
    id: 'evt-mock-7',
    ts: ago(25),
    actor: 'Josh', role: 'service',
    action: 'lead_open', serial: null,
    payload: {
      customer: 'Stonebridge Cold Storage', contact: 'Nadia Kohl', phone: '262-555-0199',
      email: null, site: 'Pewaukee WI 53072', source: 'PHONE', interest: 'RENTAL',
      machine: 'Rider for a freezer floor', serial: null, value: null, priority: 'HIGH',
      assigned: 'Kevin', next_action: 'Kevin to call back', note: 'Called the shop line',
      related_ticket: null, machinio_ref: null, force: false,
    },
  },
  // A stage move on a lead -> the lead badges pending, the card does not move.
  {
    id: 'evt-mock-8',
    ts: ago(9),
    actor: 'Kevin', role: 'sales',
    action: 'lead_update', serial: null,
    payload: { lead: 'L1005', stage: 'DEMO-SCHEDULED', demo_date: d(2), demo_serial: '900107', note: 'They asked to see it run' },
  },
  // D64: an Off-rent tap on a rental still ACTIVE on the board — keyed on
  // payload.agreement, no top-level serial. Kevin's, so the sales mock can undo it.
  {
    id: 'evt-mock-10',
    ts: ago(7),
    actor: 'Kevin', role: 'sales',
    action: 'rental_update', serial: null,
    payload: { agreement: WSS_PAPER_AGREEMENT, action: 'OFF-RENT', date: d(0), note: 'Plant called — done with it' },
  },
  // D65: a work-order OPEN has no W-number until the engine runs — the strip
  // and the unit page draw a synthetic ⏳ NEW card keyed on the serial.
  {
    id: 'evt-mock-11',
    ts: ago(5),
    actor: 'Josh', role: 'service',
    action: 'work_order', serial: woOpenUnit.serial,
    payload: { action: 'OPEN', purpose: 'REPAIR', note: 'brush motor noisy',
      parts: [{ manufacturer: 'OTHER', part_number: 'BM-1180', description: 'Brush motor', qty: 1 }] },
  },
  // D65: the other verbs badge on payload.work_order. Josh's, so he can undo it.
  {
    id: 'evt-mock-12',
    ts: ago(3),
    actor: 'Josh', role: 'service',
    action: 'work_order', serial: null,
    payload: { action: 'LABOR', work_order: 'W1001', date: d(0), who: 'Josh', hours: 0.75, note: 'valve seat cleaned' },
  },
  // D69: the sheet on that NEW work order, typed before the W-number exists —
  // keyed on the serial (no W-number is ever invented); the engine resolves it
  // to the serial's one OPEN work order, which the OPEN above creates first.
  // And an unapplied SAVE on W1001's PENDING sheet, by W-number.
  {
    id: 'evt-mock-13',
    ts: ago(4),
    actor: 'Josh', role: 'service',
    action: 'work_order', serial: woOpenUnit.serial,
    payload: { action: 'INSPECT', step: 'SAVE', readings: { hours_key: 1204, hours_traction: null, hours_scrub: null,
      hours_vac: null, main_broom_pct: null, brush1_pct: null, brush2_pct: null, brushes_rotated: null,
    head_type: null, pad_drivers_needed: null, pad_holders_needed: null, pads_needed: null, pad_diameter: null, pad_color: null } },
  },
  {
    id: 'evt-mock-14',
    ts: ago(2),
    actor: 'Josh', role: 'service',
    action: 'work_order', serial: null,
    payload: { action: 'INSPECT', step: 'SAVE', work_order: 'W1001', comments: 'needs the rear curtain before it goes out' },
  },
  // D77: Kevin takes his walk-through photo back off L1005 — the row draws
  // struck through "⏳ removing" and the lead's pending list gives him Undo.
  {
    id: 'evt-mock-15',
    ts: ago(1),
    actor: 'Kevin', role: 'sales',
    action: 'doc_detach', serial: null,
    payload: { record: 'L1005', doc_id: '3b9e5d20c4a17f86' },
  },
  // D83: a quote the Worker already SENT, not yet on the lead — "Q2004 · sending…", and no Undo.
  {
    id: 'evt-mock-16',
    ts: ago(3),
    actor: 'Kevin', role: 'sales',
    action: 'quote_send', serial: null,
    payload: { lead: 'L1005', to: 'm.idle@harborline.example', cc: [], subject: 'Wisconsin Scrub & Sweep — Quote Q---- · Kodiak KX20', tax: true, valid_days: 30,
      note: 'Hi Marcus,\n\nHere it is.',
      lines: [{ kind: 'machine', key: 'kodiak-kx20-walk-behind-scrubber-20-disk', description: 'Kodiak KX20 Walk-Behind Scrubber (20" Disk)', model: 'KX20-PA', qty: 1, unit: 5400,
        options: [{ part: 'KX-035', description: '130ah WET (2x) / Onboard Charger', unit: 55 }] }] },
    result: { number: 'Q2004', token: FAKE_TOKEN.Q2004, sent_at: ago(3), by: 'Kevin', to: 'm.idle@harborline.example',
      subtotal: 5455, tax: 0, total: 5455, tax_rate: null, expires: d(30), pdf: `/q/${FAKE_TOKEN.Q2004}.pdf` },
  },
  // A close proposal on a lead that is still OPEN on the board.
  {
    id: 'evt-mock-9',
    ts: ago(4),
    actor: 'Kevin', role: 'sales',
    action: 'lead_close', serial: null,
    payload: { lead: 'L1004', outcome: 'DEAD', reason: null, note: 'Four calls, nothing back' },
  },
  // D88: a parts order opened from a phone (no P-number yet) and Kevin's note on
  // P1003 (Matt stays at exactly one pending — the activity tape test relies on it).
  {
    id: 'evt-mock-p1',
    ts: ago(12),
    actor: 'Josh', role: 'service',
    action: 'parts_open', serial: null,
    payload: { customer: 'Birchwood Creamery', contact: null, phone: null, email: null, parts: '1x drive belt', terms: 'CASH', supply: 'VENDOR',
      ship_to: 'SHOP', ship_address: null, source: 'SERVICE', assigned: 'Matt', value: null, machine: null, serial: null, related_ticket: null, related_lead: null, note: null },
  },
  {
    id: 'evt-mock-p2',
    ts: ago(6),
    actor: 'Kevin', role: 'sales',
    action: 'parts_update', serial: null,
    payload: { order: 'P1003', note: 'PO promised by Friday' },
  },
  // D127: a stock restock requested from a phone (no K-number yet — the nonce is
  // this event id) and Josh's DELIVERED tap on K1002's box still in transit.
  {
    id: 'evt-mock-k1',
    ts: ago(9),
    actor: 'Zac', role: 'service',
    action: 'stock_order', serial: null,
    payload: { action: 'OPEN', note: 'squeegee bin low', parts: [{ manufacturer: 'FACTORY-CAT', part_number: '21-422S', description: 'Squeegee blade rear', qty: 6 }] },
  },
  {
    id: 'evt-mock-k2',
    ts: ago(7),
    actor: 'Josh', role: 'service',
    action: 'stock_order', serial: null,
    payload: { action: 'PART-STATE', stock_order: 'K1002', line: 2, state: 'DELIVERED', date: d(0), note: null },
  },
];
const pfile = path.join(outdir, 'mock-pending.json');
fs.writeFileSync(pfile, JSON.stringify(pending, null, 2) + '\n');
console.log(`mock-pending.json: ${pending.length} unapplied events -> ${path.relative(process.cwd(), pfile)}`);
