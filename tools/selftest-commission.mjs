#!/usr/bin/env node
/**
 * selftest-commission.mjs — the service money line (Matt 2026-11-09, D128;
 * confirmed for the Worker 2026-11-30): a service token sees every figure
 * EXCEPT commissions, earned or potential.
 *
 *   1. worker/commission.js against the engine's rule (E-05, Matt 2026-11-30:
 *      a sentence that says commission does not ship): the contract table,
 *      pinned identically in the engine's selftest_commission.py, plus
 *      tools/fixtures/commission-cases.json — the engine's own strip_commission
 *      answers for 300+ invented strings (tools/make-commission-fixture.py).
 *   2. GET /api/data for a service token: the commission data gone (T-23), the
 *      dollar figures kept (the 2026-11-30 contract).
 *   3. pending[] for a service token: a commission figure typed into a note is
 *      "[comm]" before the engine ever runs (T-01); sales and owner read it as typed.
 *
 * Drives the REAL worker/worker.js against an in-memory KV. ALL DATA IS FAKE.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../worker/worker.js';
import { hasCommissionFigure, saysCommission, stripCommission, sweepCommission, isCommissionKey } from '../worker/commission.js';

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

console.log('commission self-test (T-01 · T-23 · the service money line)');

/* ============================================== 1. the engine's rule, ported */

// The contract (Matt 2026-11-30, E-05) — invented data, pinned identically in the engine's selftest_commission.py.
const CONTRACT = [
  ['Deal $9,000 — commission 3% of it', '[comm]'],
  ['Price $9,000. Commission $270.', 'Price $9,000. [comm]'],
  ['Price $9,000. Commission is three percent. Call Tue.', 'Price $9,000. [comm] Call Tue.'],
  ['commission\n$270', '[comm]'],
  ['Comm. $120 to Kevin', '[comm]'],
  ['commission at 3 pct', '[comm]'],
  ['ask Kevin about commission', '[comm]'],
  ["Rider at 10% off list. Total includes 5.5% tax. Commission is Kevin's (SALE-NEW).", 'Rider at 10% off list. Total includes 5.5% tax. [comm]'],
  ['Commissioning visit $250', 'Commissioning visit $250'],
  ['Commercial rate $650/week', 'Commercial rate $650/week'],
  ['Week rental ($650/week). Picking up at the shop.', 'Week rental ($650/week). Picking up at the shop.'],
  ['commission on unit 2.0 is $40', '[comm]'],
];

await check(`the contract table: a sentence that says commission does not ship (${CONTRACT.length})`, () => {
  for (const [text, want] of CONTRACT) {
    assert.equal(stripCommission(text), want, `strip: ${JSON.stringify(text)}`);
    assert.equal(saysCommission(text), text !== want, `says: ${JSON.stringify(text)}`);
  }
});

await check('the edges the engine pins: two sentences stay two, "commission." ends its sentence, whitespace stays, no keyword = byte-identical', () => {
  assert.equal(stripCommission('Commission $270. Comm. $40 more.'), '[comm] [comm]');
  assert.equal(stripCommission('Ask about commission. Deliver Tue.'), '[comm] Deliver Tue.', 'the full word\'s dot ends a sentence (Matt 2026-11-30)');
  assert.equal(stripCommission('Ask about comm. Deliver Tue.'), '[comm]', 'the short form\'s dot is the keyword\'s');
  assert.equal(stripCommission('Price $9,000.\n  Commission $270. Call.'), 'Price $9,000.\n  [comm] Call.');
  for (const t of ['Committed $12,629.', 'Community day; $5 lunch.', 'commissioning\n$250.']) assert.equal(stripCommission(t), t);
  assert.equal(stripCommission(null), '');
  assert.ok(hasCommissionFigure('Comm. $120 to Kevin') && !hasCommissionFigure('ask Kevin about commission'), 'the warning\'s detector is unchanged');
});

const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/commission-cases.json', import.meta.url), 'utf8'));

await check(`the engine's own answers: tools/fixtures/commission-cases.json (${FIXTURE.cases.length} rows, from wss_service.strip_commission)`, () => {
  assert.ok(FIXTURE.cases.length >= 200, 'at least 200 rows');
  for (const [text, says, want] of FIXTURE.cases) {
    assert.equal(stripCommission(text), want, `strip: ${JSON.stringify(text)}`);
    assert.equal(saysCommission(text), says, `says: ${JSON.stringify(text)}`);
  }
});

await check('non-ASCII follows Python re (\\w, \\d, \\s are Unicode there; \\ufeff is not \\s)', () => {
  assert.equal(stripCommission('écomm $5'), 'écomm $5', 'é is a word character: no \\b before comm');
  assert.equal(stripCommission('Price $9.\u0085Commission $2.'), 'Price $9.\u0085[comm]', '\\x85 is Python whitespace');
  assert.equal(stripCommission('﻿Commission $5. Fine.'), '[comm] Fine.', '\\ufeff is JS whitespace, not Python\'s');
});

await check('sweepCommission: every string at any depth, commission keys dropped, free-text keys swept, docs skipped, a copy', () => {
  const v = { note: 'Call Tue. my comm on this is $225', n: 5, list: ['commission $10', { deep: 'Comm. $1' }], potential_commission: 90, comm: 1,
    comments: 'kept key', docs: [{ name: 'Commission 5% sheet.pdf' }],
    machines: { 'K12 comm $450': 2, 'Acme 20 comm. note': 3, 'XR-34': 1 }, reasons: { 'Comm. too high': 'x', 'comm. ask': 'y', PRICE: 4 } };
  const out = sweepCommission(v);
  assert.deepEqual(out, { note: 'Call Tue. [comm]', n: 5, list: ['[comm]', { deep: '[comm]' }], comments: 'kept key',
    docs: [{ name: 'Commission 5% sheet.pdf' }], machines: { '[comm]': 5, 'XR-34': 1 }, reasons: { '[comm]': 'x', PRICE: 4 } });
  assert.equal(v.note, 'Call Tue. my comm on this is $225', 'the input is untouched');
  for (const k of ['potential_commission', 'commission_rates', 'committed_commission', 'comm', 'COMMS', 'x_comm']) assert.ok(isCommissionKey(k), k);
  for (const k of ['comments', 'committed_value', 'commercial', 'value', 'total']) assert.ok(!isCommissionKey(k), k);
});

/* ============================================================ the Worker */

function fakeKV() {
  const m = new Map();
  return {
    _m: m,
    async get(key, opt) {
      if (!m.has(key)) return null;
      const type = typeof opt === 'string' ? opt : opt && opt.type;
      return type === 'json' ? JSON.parse(m.get(key)) : m.get(key);
    },
    async put(key, v) { m.set(key, String(v)); },
    async delete(key) { m.delete(key); },
    async list({ prefix = '' } = {}) {
      return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name })), list_complete: true, cursor: null };
    },
  };
}
const TOK = { owner: 'ctestowner000000000000000000001', sales: 'ctestsales000000000000000000001', service: 'ctestservice0000000000000000001' };
const env = { FLEET_KV: fakeKV(), ADMIN_SECRET: 'ctest-admin-secret' };
await env.FLEET_KV.put('tokens', JSON.stringify({
  [TOK.owner]: { name: 'Matt', role: 'owner' }, [TOK.sales]: { name: 'Kevin', role: 'sales' }, [TOK.service]: { name: 'Josh', role: 'service' },
}));
const call = (method, path, { role, body, admin } = {}) => worker.fetch(new Request(`https://w.example${path}`, {
  method,
  headers: { ...(role ? { Authorization: `Bearer ${TOK[role]}` } : {}), ...(admin ? { 'X-Admin-Secret': env.ADMIN_SECRET } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined,
}), env);
const read = async (role) => { const r = await call('GET', '/api/data', { role }); const text = await r.text(); return { status: r.status, text, body: JSON.parse(text) }; };

const quote = { number: 'Q2001', status: 'SENT', total: 6052.54, sent: '2026-11-02' };
const SNAP = {
  meta: { schema_version: 8 },
  leads: [
    { lead: 'L1001', status: 'OPEN', customer: 'Acme Foods', value: 14250, potential_commission: 570, next_commission: 12, quote, quotes: [quote],
      log: [{ ts: '2026-11-02', who: 'Kevin', text: 'quoted at $14,250' }] },
    { lead: 'L1002', status: 'OPEN', customer: 'Beta Co', value: 900, potential_commission: 36, quote: null, quotes: [] },
  ],
  // `next_commission` is declared: a commission-named key still strips (closed); `value` / the quote paths no longer do (open).
  leads_summary: { money_fields: ['value', 'potential_commission', 'quote.total', 'quotes[].total', 'next_commission'], commission_rates: { 'SALE-NEW': 0.04 } },
  scoreboard: { money: { on_table_value: 15150, on_table_commission: 606, committed_value: 0, committed_commission: 0, committed_count: 0, this_month_commission: 0, baseline: { commission_avg: 410 } }, counts: { open: 2 } },
  insights: { won_value: 52000 },
  parts_orders: [{ order: 'P1001', status: 'OPEN', stage: 'QUOTED', value: 312.5, parts: '2x blade', log: [] }],
  parts_summary: { money_fields: ['value'], stats: { windows: { '30d': { opened: 8 } }, money: { '30d': { quoted: 4, avg_value: 530.9, won_value: 1808.65 } } } },
};

const keysOf = (v, out = []) => {
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (!Array.isArray(v)) out.push(k); keysOf(x, out); }
  return out;
};

await check('T-23 · service /api/data: no potential_commission, commission_rates, money_fields or scoreboard.money — no key says "commission" anywhere', async () => {
  assert.equal((await call('POST', '/api/admin/publish', { admin: true, body: SNAP })).status, 200);
  const svc = await read('service');
  assert.equal(svc.status, 200);
  const s = svc.body.snapshot;
  for (const l of s.leads) { assert.ok(!('potential_commission' in l)); assert.ok(!('next_commission' in l), 'a declared commission key strips'); }
  assert.ok(!('commission_rates' in s.leads_summary));
  assert.ok(!('money_fields' in s.leads_summary));
  assert.ok(!('money' in s.scoreboard), 'scoreboard.money whole — every *_commission and baseline.commission_avg with it');
  assert.equal(s.scoreboard.counts.open, 2, 'the rest of the scoreboard stays');
  assert.ok(!('money_fields' in s.parts_summary));
  assert.deepEqual(keysOf(s).filter((k) => /commission/i.test(k)), [], 'no key anywhere names a commission');
  assert.ok(!svc.text.includes('potential_commission') && !svc.text.includes('commission_rates') && !svc.text.includes('commission_avg'));
});

await check('the 2026-11-30 contract · service /api/data KEEPS lead value, quote.total, quotes[].total, parts value, parts_summary.stats.money', async () => {
  const s = (await read('service')).body.snapshot;
  assert.equal(s.leads[0].value, 14250);
  assert.equal(s.leads[0].quote.total, 6052.54);
  assert.equal(s.leads[0].quotes[0].total, 6052.54);
  assert.equal(s.parts_orders[0].value, 312.5);
  assert.deepEqual(s.parts_summary.stats.money, SNAP.parts_summary.stats.money);
  assert.equal(s.insights.won_value, 52000);
  for (const role of ['owner', 'sales']) {
    const o = (await read(role)).body.snapshot;
    assert.equal(o.leads[0].potential_commission, 570, `${role} keeps the commission`);
    assert.equal(o.scoreboard.money.baseline.commission_avg, 410);
    assert.deepEqual(o.leads_summary.commission_rates, { 'SALE-NEW': 0.04 });
  }
});

await check('a missing or malformed money_fields cannot open the commission gate', async () => {
  for (const mf of [undefined, 'potential_commission', [42, null]]) {
    const snap = structuredClone(SNAP);
    if (mf === undefined) delete snap.leads_summary.money_fields; else snap.leads_summary.money_fields = mf;
    await call('POST', '/api/admin/publish', { admin: true, body: snap });
    const s = (await read('service')).body.snapshot;
    assert.ok(s.leads.every((l) => !('potential_commission' in l)), `money_fields ${JSON.stringify(mf)}`);
    assert.equal(s.leads[0].value, 14250);
  }
  await call('POST', '/api/admin/publish', { admin: true, body: SNAP });
});

const COMM_NOTE = 'my comm on this is $225';
const COMM_SHOWN = '[comm]';

await check('T-01 · a commission figure typed into a pending lead/parts note reaches service as [comm]; sales and owner read it as typed', async () => {
  const post = async (role, body) => { const r = await call('POST', '/api/event', { role, body }); assert.equal(r.status, 201, JSON.stringify(await r.clone().json())); return r.json(); };
  const ids = [];
  ids.push((await post('sales', { action: 'lead_update', payload: { lead: 'L1001', note: COMM_NOTE } })).id);
  ids.push((await post('sales', { action: 'lead_update', payload: { lead: 'L1001', next_action: `call Friday. ${COMM_NOTE}` } })).id);
  ids.push((await post('sales', { action: 'lead_open', payload: { customer: 'Gamma Co', source: 'PHONE', interest: 'SALE-NEW', priority: 'MEDIUM', note: COMM_NOTE, value: 8000 } })).id);
  ids.push((await post('owner', { action: 'lead_close', payload: { lead: 'L1002', outcome: 'LOST', reason: 'PRICE', note: COMM_NOTE } })).id);
  ids.push((await post('service', { action: 'parts_update', payload: { order: 'P1001', note: COMM_NOTE } })).id);
  ids.push((await post('sales', { action: 'parts_update', payload: { order: 'P1001', note: 'quoted at $312.50, ships Friday', value: 312.5 } })).id);

  const svc = await read('service');
  const byId = new Map(svc.body.pending.map((e) => [e.id, e]));
  const p = (i) => byId.get(ids[i]).payload;
  assert.equal(p(0).note, COMM_SHOWN, 'lead_update note');
  assert.equal(p(1).next_action, 'call Friday. [comm]', 'next_action: the sentence before it ships');
  assert.equal(p(2).note, COMM_SHOWN, 'lead_open note');
  assert.equal(p(2).value, 8000, 'a pending lead value rides as sent');
  assert.equal(p(3).note, COMM_SHOWN, 'lead_close note');
  assert.equal(p(4).note, COMM_SHOWN, 'parts note');
  assert.equal(p(5).note, 'quoted at $312.50, ships Friday', 'a typed price with no commission figure is untouched');
  assert.equal(p(5).value, 312.5, 'a pending parts value rides as sent');
  assert.ok(!svc.text.includes('$225'), 'the figure is nowhere in the bytes');

  for (const role of ['sales', 'owner']) {
    const pend = new Map((await read(role)).body.pending.map((e) => [e.id, e]));
    assert.equal(pend.get(ids[0]).payload.note, COMM_NOTE, `${role} reads it as typed`);
    assert.equal(pend.get(ids[3]).payload.note, COMM_NOTE);
  }
  const ack = await call('POST', '/api/admin/events/ack', { admin: true, body: { ids } });
  assert.equal(ack.status, 200);
});

await check('T-01 · the pending copy is exactly what commission_sweep ships: the contract table, through a pending note', async () => {
  const ids = [];
  for (const [text] of CONTRACT) {
    const r = await call('POST', '/api/event', { role: 'sales', body: { action: 'lead_update', payload: { lead: 'L1001', note: text } } });
    ids.push((await r.json()).id);
  }
  const pend = new Map((await read('service')).body.pending.map((e) => [e.id, e]));
  CONTRACT.forEach(([, stripped], i) => assert.equal(pend.get(ids[i]).payload.note, stripped));
  await call('POST', '/api/admin/events/ack', { admin: true, body: { ids } });
});

console.log(`${passed} checks passed.`);
