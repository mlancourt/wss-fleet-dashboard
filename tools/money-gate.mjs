#!/usr/bin/env node
/**
 * money-gate.mjs — prove the §6 money gate against a REAL snapshot, end to end
 * through a running Worker, without ever putting one in this repo.
 *
 *   ADMIN_SECRET=… node tools/money-gate.mjs <snapshot.json> [worker-origin]
 *
 * Defaults to http://localhost:8788 (`npm run dev:worker`). It publishes the
 * snapshot you name, fetches `/api/data` as each of the three roles, asserts,
 * and then RESTORES the mock snapshot so no real data is left in the KV it
 * touched. Nothing is written to disk.
 *
 * Why this exists on its own rather than inside m1-loop.sh: m1-loop is the mock
 * loop, and its assertions are pinned to mock ids and counts. Publishing a real
 * snapshot as a side effect of it would put real data in the local KV every
 * time somebody ran the routine test.
 *
 * ---------------------------------------------------------------------------
 * THE ASSERTION THAT MATTERS (v2.5)
 *
 * A `service` token's payload must not carry a COMMISSION — not in a field, and
 * not in a sentence (Matt 2026-11-09, D128; confirmed for the Worker
 * 2026-11-30: service sees every figure except commissions, earned or
 * potential). The structured half: the Worker deletes `potential_commission`,
 * `leads_summary.commission_rates`, `leads_summary.money_fields` and
 * `scoreboard.money`, and NOTHING ELSE — lead `value`, `quote.total`,
 * `quotes[].total`, parts `value` and `parts_summary.stats.money` reach service
 * as published, and a pending event reaches it with every commission figure
 * redacted to [comm] (T-01).
 *
 * The FREE-TEXT half is newer and is why this file exists. At v2.4 the engine
 * was writing figures into `leads[].log[].text`, which handed the same token
 * the number the fields had just been stripped of. The Worker fixed it by
 * deleting the whole lead log — over-strip, and it cost a tech their own notes.
 * At v2.5 the engine fixed it properly: a lead log row reads "value set" /
 * "value updated", and the builder refuses to publish one carrying a figure.
 * The strip was reversed on the strength of that promise.
 *
 * This file is what holds the promise to account. If a figure ever comes back
 * into a lead log, the right fix is upstream in the engine — not a strip here,
 * and never a regex redaction over free text.
 *
 * D111 (2026-10-19, Matt) NARROWED the free-text half: "notes about rates or
 * prices is completely fine when it is entered by a user. I just don't want the
 * AI putting commission figures anywhere." A typed "$650/week" now ships as
 * typed. The free-text checks below (lead log · parts log · activity) assert
 * hasCommissionFigure — a money figure within 60 chars of commission/comm/comm.,
 * same sentence (or a bare number right after it) — the rule of the engine's
 * wss_service.has_commission_figure(), ported ONCE in worker/commission.js and
 * imported here, so the Worker's pending redaction and this check never drift.
 * E-05 (Matt 2026-11-30): the engine now ships no sentence that says commission
 * at all (`[comm]`, whole), so this figure check is the looser, older bar — it
 * still holds, and still names the row if the engine ever regresses.
 *
 * D65 extends the gate to `work_orders[]` for EVERY role: no money key, and no
 * figure anywhere in its text (part descriptions, labor notes, the log).
 * D67 checks the inspection sheet and the shipped row library by KEY only (no
 * cost / rate / price / amount at any depth). Not by text: a tech's note
 * saying "$40 blade" is honest data about the machine, not a money leak.
 * D69 moved the sheet onto the work order (`work_orders[].inspection`), so the
 * work-order TEXT scan runs over every key but that block, and the block gets
 * the key-only check — re-asserted, not relaxed.
 *
 * D127 adds shop stock: no money on `stock_orders[]` for anyone. D130 (2026-11-10)
 * reverses its service strip — `stock[]` / `stock_summary` money reaches service
 * exactly as owner sees it (commissions are the one figure kept from service).
 * D88 adds parts sales: cost keys never (any role), and no commission figure in
 * a parts-order LOG; `value` reaches service since 2026-11-30.
 *
 * D128 (2026-11-09) EXEMPTS the customer card (`GET /api/customers`,
 * `GET /api/customer/<id>`) — by Matt's 12:08 ruling: "the only figures a
 * service token never sees are commissions, earned or potential". A card is
 * what the CUSTOMER paid (invoice totals, balances) and carries no commission
 * key (the admin push refuses commission / net / disc / cost / margin by path),
 * so it ships whole to owner · sales · service. Nothing here fetches those
 * routes, and nothing should be added that strips them. Every gate below stays.
 *
 * TICKET logs are deliberately NOT checked: they carry quote amounts, those are
 * visible to every role by design, and `service_queue[].quote.amount` has
 * rendered for everyone since schema 3.
 */
import fs from 'node:fs';
import path from 'node:path';
import { hasCommissionFigure } from '../worker/commission.js';

/** The figure shape the D65/D79 cost checks forbid (work orders, ticket orders). */
const MONEY_RE = /\$\s?\d/;

/** D111: the only free-text money rule — a commission FIGURE. worker/commission.js (the engine's rule, ported once). */
const COMMISSION_RE = { test: (text) => hasCommissionFigure(text) };

/** D67: every money-named KEY (any case, any depth) — the paths, for the failure line. */
const MONEY_KEY_RE = /^(cost|cost_source_inv|rate|price|amount)$/i;
function moneyKeys(v, at = '', out = []) {
  if (!v || typeof v !== 'object') return out;
  for (const [k, x] of Object.entries(v)) {
    const here = Array.isArray(v) ? `${at}[${k}]` : `${at}.${k}`;
    if (!Array.isArray(v) && MONEY_KEY_RE.test(k)) out.push(here);
    moneyKeys(x, here, out);
  }
  return out;
}

const file = process.argv[2];
const WORKER = (process.argv[3] || process.env.WORKER || 'http://localhost:8788').replace(/\/+$/, '');
const SECRET = process.env.ADMIN_SECRET || 'dev-admin-secret-not-for-production';

if (!file) {
  console.error('usage: ADMIN_SECRET=… node tools/money-gate.mjs <snapshot.json> [worker-origin]');
  process.exit(2);
}

// Throwaway crew tokens, same shape and values as tools/m1-loop.sh so the two
// can be run back to back against one `wrangler dev`.
const T = {
  sales: 'm1testsales00000000000000000001',
  service: 'm1testservice000000000000000001',
  owner: 'm1testowner00000000000000000001',
};

let passed = 0;
let failed = 0;
const ok = (cond, msg) => {
  if (cond) { passed++; console.log(`  ok   ${msg}`); } else { failed++; console.log(`  FAIL ${msg}`); }
};

const admin = (p, body) => fetch(`${WORKER}${p}`, {
  method: 'POST',
  headers: { 'X-Admin-Secret': SECRET, 'Content-Type': 'application/json' },
  body,
});
const asRole = (role) => fetch(`${WORKER}/api/data`, { headers: { Authorization: `Bearer ${T[role]}` } });

const HERE = path.dirname(new URL(import.meta.url).pathname);
const MOCK = path.join(HERE, '..', 'docs', 'mock', 'mock-full.json');
const realText = fs.readFileSync(file, 'utf8');

console.log(`money gate — ${path.basename(file)} through ${WORKER}\n`);

let tokensRes = await admin('/api/admin/tokens', JSON.stringify({
  [T.sales]: { name: 'Test Kevin', role: 'sales' },
  [T.service]: { name: 'Test Josh', role: 'service' },
  [T.owner]: { name: 'Test Matt', role: 'owner' },
}));
if (!tokensRes.ok) {
  console.error(`  could not load test tokens (${tokensRes.status}). Is the Worker up, and is ADMIN_SECRET right?`);
  process.exit(1);
}

const pub = await admin('/api/admin/publish', realText);
if (!pub.ok) {
  console.error(`  could not publish the snapshot (${pub.status})`);
  process.exit(1);
}
ok(true, `published ${JSON.parse(realText).meta.run_id || 'the snapshot'}`);

try {
  /* ------------------------------------------------------- service token -- */

  const svcRes = await asRole('service');
  const svcText = await svcRes.text();          // the RAW bytes, before any parse
  const svc = JSON.parse(svcText);

  ok(svcRes.status === 200, 'service token reads /api/data');
  ok(!svcText.includes('potential_commission'), "the raw bytes do not contain 'potential_commission'");
  ok(!svcText.includes('commission_rates'), "the raw bytes do not contain 'commission_rates'");

  const leads = svc.snapshot.leads || [];
  ok(leads.every((l) => !('potential_commission' in l)), `no potential_commission on any of the ${leads.length} leads`);
  // 2026-11-30: the dollar figures are not commission — service gets them exactly as owner does.
  const ownerFirst = await asRole('owner').then((r) => r.json());
  const byLead = new Map((ownerFirst.snapshot.leads || []).map((l) => [l.lead, l]));
  ok(leads.every((l) => { const o = byLead.get(l.lead) || {}; return l.value === o.value
    && JSON.stringify((l.quote && l.quote.total) ?? null) === JSON.stringify((o.quote && o.quote.total) ?? null)
    && JSON.stringify((l.quotes || []).map((q) => q && q.total)) === JSON.stringify((o.quotes || []).map((q) => q && q.total)); }),
    'lead value, quote.total and quotes[].total match owner\'s on every lead (2026-11-30)');
  const keysOf = (v, out = []) => { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (!Array.isArray(v)) out.push(k); keysOf(x, out); } return out; };
  ok(!keysOf(svc.snapshot).some((k) => /commission/i.test(k)), 'no key anywhere in the service snapshot names a commission');
  const pendStrings = [];
  (function walk(v) { if (typeof v === 'string') pendStrings.push(v); else if (v && typeof v === 'object') Object.values(v).forEach(walk); })(svc.pending || []);
  ok(pendStrings.every((t) => !COMMISSION_RE.test(t)), `no commission figure in any pending event string (T-01) (${(svc.pending || []).length} events)`);
  ok(!('money' in (svc.snapshot.scoreboard || {})), 'scoreboard.money is gone');
  ok(!('commission_rates' in (svc.snapshot.leads_summary || {})), 'leads_summary.commission_rates is gone');
  ok(!('money_fields' in (svc.snapshot.leads_summary || {})), 'leads_summary.money_fields is gone');

  /* ------ v2.5 → D111: no COMMISSION figure in the lead-log TEXT -------- */

  ok(leads.some((l) => Array.isArray(l.log)), 'the lead log survives the gate (v2.5 reversal)');

  const leadRows = leads.flatMap((l) => (l.log || []).map((r) => ({ lead: l.lead, ...r })));
  const withFigure = leadRows.filter((r) => COMMISSION_RE.test(String(r.text || '')));
  ok(withFigure.length === 0,
    `no lead-log row carries a commission figure (D111) (${leadRows.length} rows checked)`);
  for (const r of withFigure) console.log(`         ${r.lead}: ${r.text}`);
  if (withFigure.length) {
    console.log('         ^ a commission figure reached a lead log — commission_sweep should have redacted it.');
    console.log('           Fix it upstream — do NOT re-add a strip or a redaction here.');
  }

  // Deliberately NOT asserted: "no figure anywhere under leads[]". `machine`
  // and `close_note` are free text a person types, and they legitimately carry
  // figures — a customer's stated budget ("under $18k"), a competitor's price
  // ("came in $2,400 under us"). Neither is our deal value or anybody's
  // commission. The gate covers the structured money and the log rows the
  // ENGINE writes; a sentence somebody typed is theirs, and an assertion that
  // claimed otherwise would fail on honest data and get muted.

  ok(!!svc.snapshot.insights, 'insights still ships — deal size is not commission');
  const tRows = (svc.snapshot.service_queue || []).flatMap((t) => t.log || []);
  ok(tRows.length > 0, `ticket logs untouched (${tRows.length} rows) — a tech keeps their work`);

  /* ------------------------------------------------- sales + owner keep -- */

  const sales = await asRole('sales').then((r) => r.json());
  ok(sales.snapshot.leads.some((l) => typeof l.value === 'number'), 'sales keeps lead values');
  ok(!!sales.snapshot.scoreboard.money, 'sales keeps scoreboard.money');
  ok(sales.snapshot.leads.some((l) => Array.isArray(l.log)), 'sales keeps the lead log');

  const owner = await asRole('owner').then((r) => r.json());
  ok(!!owner.snapshot.scoreboard.money, 'owner keeps scoreboard.money');

  /* ------ D65: work orders carry no money for ANY role --------------------
   * Not a strip — there is nothing to strip. The engine's builder never emits
   * cost, cost_source_inv or a rate on a work order (cost lives in the vault,
   * backfilled from the vendor invoice by D66), and the Worker refuses a money
   * key on any incoming payload by name. This holds the builder to it on the
   * real file, for every role, key AND text. A pre-D65 snapshot has no
   * work_orders at all, which passes vacuously and says so. */
  for (const [role, doc] of [['owner', owner], ['sales', sales], ['service', svc]]) {
    const wos = Array.isArray(doc.snapshot.work_orders) ? doc.snapshot.work_orders : [];
    const n = Array.isArray(doc.snapshot.work_orders) ? wos.length : 'no key';
    const all = JSON.stringify(wos);
    ok(!/"(cost|cost_source_inv|rate|price)"\s*:/.test(all), `${role}: no money key on any work order (${n})`);
    const text = JSON.stringify(wos.map(({ inspection, ...rest }) => rest));
    ok(!MONEY_RE.test(text), `${role}: no work_orders text (sheet aside) matches /\\$\\s?\\d/`);
    // D67 / D69: nothing on an inspection sheet (the `inspection` block on each
    // work order) or the shipped row library is money-SHAPED — checked by KEY,
    // at any depth. Deliberately not a text scan: a tech writing "$40 blade" in
    // a row note or the comments is honest data about the machine, not a leak
    // of our money (red-pen #1, 9/25).
    const found = moneyKeys([wos.map((w) => w.inspection), doc.snapshot.inspection_checklist || null]);
    ok(found.length === 0, `${role}: no cost / rate / price / amount key on any sheet or library row (${n})`);
    for (const f of found) console.log(`         ${f}`);
    // D132: the "Repaired" stamp is a crew note, never money — key-only, like the
    // rest of the sheet. A row's `fixed` is exactly {date, by, note}; the block's
    // `fixed` (and units[].last_inspection.fixed) is a whole count ≤ flags. A
    // snapshot from before D132 carries neither and passes.
    const FIX_KEYS = new Set(['date', 'by', 'note']);
    const isCount = (v, flags) => Number.isInteger(v) && v >= 0 && (flags == null || v <= flags);
    const badFix = [];
    for (const w of wos) {
      const b = w.inspection && typeof w.inspection === 'object' ? w.inspection : {};
      if ('fixed' in b && !isCount(b.fixed, b.flags)) badFix.push(`${w.id}.inspection.fixed = ${JSON.stringify(b.fixed)}`);
      for (const [i, it] of (Array.isArray(b.items) ? b.items : []).entries()) {
        if (it == null || !('fixed' in it)) continue;
        const f = it.fixed;
        if (!f || typeof f !== 'object' || Array.isArray(f) || Object.keys(f).some((k) => !FIX_KEYS.has(k))) {
          badFix.push(`${w.id}.inspection.items[${i}].fixed keys ${JSON.stringify(f && typeof f === 'object' ? Object.keys(f) : f)}`);
        }
      }
    }
    for (const u of Array.isArray(doc.snapshot.units) ? doc.snapshot.units : []) {
      const li = u.last_inspection;
      if (li && 'fixed' in li && !isCount(li.fixed, li.flags)) badFix.push(`unit ${u.serial}.last_inspection.fixed = ${JSON.stringify(li.fixed)}`);
    }
    ok(badFix.length === 0, `${role}: every repaired stamp is {date, by, note} and every \`fixed\` count a whole number ≤ flags (D132)`);
    for (const f of badFix) console.log(`         ${f}`);
  }

  /* ------ D79: the customer parts order carries no cost, every role -------
   * `cost_total` / `cost_source_inv` are vault-only (the Worker refuses them
   * at publish, by name); no figure in the order block either. Ticket logs and
   * `quote` stay unscanned — see the header. No order anywhere passes
   * vacuously and says so. */
  for (const [role, doc] of [['owner', owner], ['sales', sales], ['service', svc]]) {
    const sq = Array.isArray(doc.snapshot.service_queue) ? doc.snapshot.service_queue : [];
    const n = sq.filter((t) => t && t.order).length;
    ok(!/"(cost_total|cost_source_inv)"\s*:/.test(JSON.stringify(sq)), `${role}: no cost_total / cost_source_inv on any ticket (${n} orders)`);
    const bad = sq.filter((t) => t && t.order && MONEY_RE.test(JSON.stringify(t.order)));
    ok(bad.length === 0, `${role}: no service_queue[].order text matches /\\$\\s?\\d/ (${n} orders)`);
    for (const t of bad) console.log(`         ${t.ticket}`);
  }

  /* ------ D88 → 2026-11-30: parts sales — `value` reaches service, cost never ------
   * Service keeps `value` and `parts_summary.stats.money` (dollar figures, not
   * commission); the Worker drops only `parts_summary.money_fields`.
   * `cost_total` / `cost_source_inv` are vault-only for EVERY role (the
   * publish refuses them by name); the log is commission-free (D111 — typed prices ride as typed). The
   * free-text `parts` is deliberately not scanned — Matt may type a price into
   * it, and that is honest data. No key at all passes vacuously and says so. */
  {
    const po = Array.isArray(svc.snapshot.parts_orders) ? svc.snapshot.parts_orders : [];
    const n = Array.isArray(svc.snapshot.parts_orders) ? po.length : 'no key';
    const ownerPo = new Map((ownerFirst.snapshot.parts_orders || []).map((r) => [r.order, r]));
    ok(po.every((r) => r.value === (ownerPo.get(r.order) || {}).value), `service: parts value matches owner's on every order (${n})`);
    ok(JSON.stringify(((svc.snapshot.parts_summary || {}).stats || {}).money ?? null) === JSON.stringify(((ownerFirst.snapshot.parts_summary || {}).stats || {}).money ?? null),
      'service: parts_summary.stats.money matches owner\'s');
    ok(!('money_fields' in (svc.snapshot.parts_summary || {})), 'service: parts_summary.money_fields is gone');
  }
  for (const [role, doc] of [['owner', owner], ['sales', sales], ['service', svc]]) {
    const po = Array.isArray(doc.snapshot.parts_orders) ? doc.snapshot.parts_orders : [];
    const n = Array.isArray(doc.snapshot.parts_orders) ? po.length : 'no key';
    ok(!/"(cost_total|cost_source_inv)"\s*:/.test(JSON.stringify(po)), `${role}: no cost_total / cost_source_inv on any parts order (${n})`);
    const bad = po.filter((r) => (r.log || []).some((x) => COMMISSION_RE.test(String((x && x.text) || ''))));
    ok(bad.length === 0, `${role}: no parts_orders[].log row carries a commission figure (D111) (${n})`);
    for (const r of bad) console.log(`         ${r.order}`);
  }

  /* ------ D127 → D130: shop stock — service sees the same money owner does, K cost never ----
   * D130: the Worker no longer strips `stock[]` / `stock_summary` for service —
   * its copy must equal the owner's, money keys included.
   * `stock_orders[]` carries no money for ANY role: no cost / cost_source_inv /
   * last_cost / value key (publish refuses them by name), and no dollar figure
   * in its log (the engine redacts a typed one). No key passes vacuously. */
  {
    const st = Array.isArray(svc.snapshot.stock) ? svc.snapshot.stock : [];
    const n = Array.isArray(svc.snapshot.stock) ? st.length : 'no key';
    ok(JSON.stringify(st) === JSON.stringify(owner.snapshot.stock || []), `service: stock[] matches owner's, last_cost / value included (D130) (${n})`);
    ok(JSON.stringify(svc.snapshot.stock_summary || {}) === JSON.stringify(owner.snapshot.stock_summary || {}), 'service: stock_summary matches owner\'s, value_total included (D130)');
  }
  for (const [role, doc] of [['owner', owner], ['sales', sales], ['service', svc]]) {
    const so = Array.isArray(doc.snapshot.stock_orders) ? doc.snapshot.stock_orders : [];
    const n = Array.isArray(doc.snapshot.stock_orders) ? so.length : 'no key';
    ok(!/"(cost|cost_source_inv|last_cost|value)"\s*:/.test(JSON.stringify(so)), `${role}: no money key on any stock order (${n})`);
    ok(!so.some((r) => MONEY_RE.test(JSON.stringify(r.log || []))), `${role}: no stock_orders[].log text matches /\\$\\s?\\d/ (${n})`);
  }

  /* ------ D78 → D111: the activity tape carries no COMMISSION figure -----
   * Typed prices ride as typed since D111; a commission figure never does
   * (apply_events strips it, commission_sweep backs it up). Never role-gated,
   * never stripped here. A pre-D78 snapshot has no key — passes vacuously. */
  for (const [role, doc] of [['owner', owner], ['sales', sales], ['service', svc]]) {
    const act = Array.isArray(doc.snapshot.activity) ? doc.snapshot.activity : [];
    const n = Array.isArray(doc.snapshot.activity) ? act.length : 'no key';
    const bad = act.filter((r) => COMMISSION_RE.test(String((r && r.text) || '')));
    ok(bad.length === 0, `${role}: no activity[] text carries a commission figure (D111) (${n})`);
    for (const r of bad) console.log(`         ${r.record}: ${r.text}`);
  }
} finally {
  // Put the mock back, whatever happened above. Real data does not linger in a
  // KV this script touched.
  const restore = await admin('/api/admin/publish', fs.readFileSync(MOCK, 'utf8'));
  console.log(restore.ok ? '\n  (mock snapshot restored)' : '\n  WARNING: could not restore the mock snapshot');
}

console.log(`\n${passed} passed, ${failed} failed.`);
process.exit(failed ? 1 : 0);
