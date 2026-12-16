#!/usr/bin/env node
/**
 * selftest-revise.mjs — D142, revise a sent quote. Drives the REAL worker/worker.js (GET /api/quote/<Qn>,
 * `revises` on quote_send) against an in-memory KV with Resend stubbed, the shared template's "replaces" line
 * (docs/quote-email.js + worker/quote-pdf.js), SUPERSEDED (docs/quotes.js) and the composer's revise draft
 * (docs/composer.js). The round trips are the contract (spec Build 4): a quote composed and SENT through the
 * Worker → its stored record → reviseDraft → draftPayload gives the stored lines back, less the keys the Worker
 * fills (condition, serial — and a rental's matrix) and with list / discount re-derived from today's catalog.
 * ALL DATA HERE IS FAKE — invented customers, machines, prices, example.com addresses.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import worker from '../worker/worker.js';
import { renderQuotePdf } from '../worker/quote-pdf.js';
import { renderQuoteEmail, revisesLine, defaultSubject, longDate } from '../docs/quote-email.js';
import { overlayQuote, overlayLeads, quoteState, quoteStateLong, quoteChipText, statusRank, QUOTE_STATUSES } from '../docs/quotes.js';
import {
  newDraft, addMachine, addRental, addAddon, addPmLine, addText, toggleOption, groupsFor, syncPrice, setTerm, setSelfPickup, removeLine,
  draftPayload, draftProblem, previewInput, subjectOf, composerView, pmChips, reviseDraft, reviseTarget, reviseNoteTemplate, SURCHARGE_NOTE,
  pickTaxRate, NOT_CALCULATED,
} from '../docs/composer.js';

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

function fakeKV() {
  const m = new Map();
  const meta = new Map();
  return {
    _m: m,
    async get(key, opt) {
      if (!m.has(key)) return null;
      const v = m.get(key);
      const type = typeof opt === 'string' ? opt : opt && opt.type;
      if (type === 'arrayBuffer') return v instanceof Uint8Array ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : new TextEncoder().encode(v).buffer;
      if (v instanceof Uint8Array) return v;
      return type === 'json' ? JSON.parse(v) : v;
    },
    async put(key, v, opts) {
      if (v instanceof ArrayBuffer) v = new Uint8Array(v);
      m.set(key, typeof v === 'string' || v instanceof Uint8Array ? v : String(v));
      if (opts && opts.metadata) meta.set(key, structuredClone(opts.metadata)); else meta.delete(key);
    },
    async delete(key) { m.delete(key); meta.delete(key); },
    async list({ prefix = '' } = {}) {
      return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => (meta.has(name) ? { name, metadata: meta.get(name) } : { name })), list_complete: true, cursor: null };
    },
  };
}

const TOK = { owner: 'rtestowner000000000000000000001', sales: 'rtestsales000000000000000000001', service: 'rtestservice0000000000000000001', intake: 'rtestintake00000000000000000001' };
const env = {
  FLEET_KV: fakeKV(), ADMIN_SECRET: 'rtest-admin-secret', RESEND_API_KEY: 're_fake_test_key',
  SENDERS: JSON.stringify({
    Kevin: { mailbox: 'kevin@example.com', name: 'Kevin Example', title: 'Territory Manager', phone: '(555) 010-0001' },
    Matt: { mailbox: 'matt@example.com', name: 'Matt Example', title: '', phone: '(555) 010-0002' },
  }),
};
await env.FLEET_KV.put('tokens', JSON.stringify({
  [TOK.owner]: { name: 'Matt', role: 'owner' }, [TOK.sales]: { name: 'Kevin', role: 'sales' },
  [TOK.service]: { name: 'Josh', role: 'service' }, [TOK.intake]: { name: 'Website-Chat', role: 'intake' },
}));
const call = async (method, path, { role, body, admin } = {}) => {
  const h = {};
  if (role) h.Authorization = `Bearer ${TOK[role]}`;
  if (admin) h['X-Admin-Secret'] = env.ADMIN_SECRET;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  return worker.fetch(new Request(`https://w.example${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env);
};
const asJson = async (res) => ({ status: res.status, body: await res.json() });
const send = (payload, role = 'sales') => call('POST', '/api/event', { role, body: { action: 'quote_send', payload } }).then(asJson);
const readQuote = (n, role = 'sales') => call('GET', `/api/quote/${n}`, { role }).then(asJson);

// ---- Resend stub -------------------------------------------------------------------------------------
const sent = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url) === 'https://api.resend.com/emails') {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: `fake-resend-${sent.length}` }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return realFetch(url, init);
};

// ---- fake catalog + snapshot -------------------------------------------------------------------------
const X20 = { key: 'acme-x20-scrubber', title: 'Acme X20 Walk-Behind Scrubber (20" Disk)', manufacturer: 'Acme', model: 'X20-PA', stock: 'X20-001', category: 'Floor Scrubbers',
  condition: 'new', list: 5433, series: 'X Series', deck_in: 20, deck_type: 'D', image: null };
const GONE = { key: 'acme-g30-scrubber', title: 'Acme G30 Rider Scrubber', manufacturer: 'Acme', model: 'G30', stock: 'G30-001', category: 'Floor Scrubbers',
  condition: 'new', list: 21000, series: null, deck_in: null, deck_type: null, image: null };
const USED = { key: 'used-2025-acme-z30-900001', title: '2025 Acme Z30 Rider Scrubber', manufacturer: 'Acme', model: 'Z30', stock: '900001', category: 'Floor Scrubbers',
  condition: 'used', serial: '900001', list: 14500, series: null, deck_in: null, deck_type: null, image: null };
const R20 = { key: 'rent-acme-r20', title: 'Acme R20 Rider Scrubber', manufacturer: 'Acme', model: 'R20', stock: 'R20-1', category: 'Floor Scrubbers', rate_class: 'Rider',
  rates: { day: 200, weekend: 300, week: 600, month: 1500, lt6: 1125, lt12: 750 }, image: null };
const SERIES = { 'X Series': { brand: 'Acme', groups: [
  { name: 'Batteries', deck_min: null, deck_max: null, deck_type: null, items: [{ part: 'X-035', description: '130ah WET (2x)', list: 54 }, { part: 'X-036', description: '155ah AGM (2x)', list: 410 }] },
  { name: 'Squeegees', deck_min: 20, deck_max: 20, deck_type: null, items: [{ part: 'X-020', description: '33" Squeegee', list: 0 }] },
] } };
const PM_WB = { stock: 'PM-WB', description: 'Planned maintenance for your <Brand> <Model> — four visits a year', list: 600, group: 'PM Plan' };
const SUP = { stock: 'SUP-1', description: 'Fast packs (case of 12)', list: 80, group: 'Cleaners' };
const CAT = {
  built: '2026-12-02T08:00:00-06:00',
  machines: [X20, GONE, USED], rentals: [R20], series: SERIES, addons: [PM_WB, SUP],
  delivery: { zones: [{ zone: 'Local', minutes: 30, delivery: 100, pickup: 100, short_delivery: 120, short_pickup: 120 }], cities: { ixonia: 'Local' }, surcharge: 0.2, max_minutes: 90 },
  business: { name: 'Wisconsin Scrub & Sweep', phone: '(555) 010-0000', email: 'info@example.com', street: '1 Fake St', city_line: 'Ixonia, WI 53036' },
};
const pushCatalog = async (cat) => assert.equal((await call('POST', '/api/admin/catalog', { admin: true, body: cat })).status, 200);
await pushCatalog(CAT);
const LEAD = { lead: 'L1034', status: 'OPEN', stage: 'QUOTED', customer: 'Acme Foods', contact: 'Pat Example', email: 'pat@example.com', site: 'Ixonia', interest: 'SALE-NEW', quote: null, quotes: [] };
const OTHER = { lead: 'L1040', status: 'OPEN', stage: 'CONTACTED', customer: 'Beta Co', contact: 'Sam Sample', email: 'sam@example.com', interest: 'SALE-NEW', quote: null, quotes: [] };
const SNAP = { meta: { schema_version: 8 }, leads: [LEAD, OTHER], leads_summary: { money_fields: ['value'] } };
await env.FLEET_KV.put('snapshot', JSON.stringify(SNAP));

/** The PDF's drawn text: inflate every content stream and decode pdf-lib's <hex> strings. */
function pdfText(bytes) {
  const raw = Buffer.from(bytes).toString('latin1');
  let out = '';
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\nendstream/g)) {
    let body;
    try { body = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch { body = m[1]; }
    for (const h of body.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) out += Buffer.from(h[1], 'hex').toString('latin1') + '\n';
  }
  return out;
}
const h256 = (s) => createHash('sha256').update(s).digest('hex');
/** The stored lines as the round trip must give them back: JSON-plain, less the keys the Worker fills from the catalog. */
const workerFilled = (lines) => JSON.parse(JSON.stringify(lines)).map((l) => { delete l.condition; delete l.serial; delete l.matrix; return l; });
const plain = (x) => JSON.parse(JSON.stringify(x));
/** Compose → send through the Worker → read the record back. → {number, rec, draft} */
async function sendDraft(d) {
  if (d.tax && d.taxRate == null) pickTaxRate(d, NOT_CALCULATED);   // D151: the fixture lead's site ("Ixonia") makes no offer — today's quote
  assert.equal(draftProblem(d), null, draftProblem(d));
  const r = await send(draftPayload(d));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const g = await readQuote(r.body.result.number);
  assert.equal(g.status, 200, JSON.stringify(g.body));
  return { number: r.body.result.number, token: r.body.result.token, rec: g.body, draft: d, event: r.body };
}
/** The contract: record → revise draft → payload lines = the stored lines (less what the Worker fills). */
function roundTrip(rec, cat = CAT) {
  const r = reviseDraft(rec, LEAD, cat);
  assert.ok(!r.error, r.error);
  assert.deepEqual(r.notCarried, [], `nothing left out: ${r.notCarried}`);
  const p = draftPayload(r.draft);
  assert.deepEqual(plain(p.lines), workerFilled(rec.lines));
  return { r, p };
}

console.log('revise self-test (D142)');

/* ====================================================================== the shared template (RQ8) */

const BIZ = { ...CAT.business, url: 'https://example.com' };
const SENDER = { name: 'Kevin Example', mailbox: 'kevin@example.com', phone: '(555) 010-0001', title: 'Territory Manager' };
const BASE = { number: 'Q2001', date: '2026-10-08', expires: '2026-11-07', valid_days: 30, customer: 'Acme Foods', contact: 'Pat Example', to: 'pat@example.com',
  tax: true, tax_rate: null, note: 'Hi Pat,\n\nHere it is.', sender: SENDER, business: BIZ, pdf_url: 'https://w.example/q/abc.pdf', pixel_url: 'https://w.example/q/abc/o.gif',
  banner_url: 'https://p.example/assets/wss-banner-1200.png', listings: null };
const PIN_Q = {
  machine: { ...BASE, lines: [{ kind: 'machine', key: 'acme-x20', description: 'Acme X20 Walk-Behind Scrubber (20" Disk)', model: 'X20-PA', qty: 2, unit: 4890, list: 5433, discount: 543,
    note: 'Delivery included.', listing: true, options: [{ part: 'X-035', description: '130ah WET (2x)', unit: 54 }, { part: 'X-020', description: '33" Squeegee', unit: 0 }] },
    { kind: 'text', description: 'Setup', qty: 1, unit: 150 }, { kind: 'freight', description: 'Freight', qty: 1, unit: 0 }] },
  rental: { ...BASE, tax: false, lines: [{ kind: 'rental', key: 'rent-r20', description: 'Acme R20 Rider Scrubber', model: 'R20', term: 'day', qty: 3, unit: 180, list: 200,
    matrix: { day: 200, weekend: 300, week: 600, month: 1500, lt6: 1125, lt12: 750 }, listing: true },
    { kind: 'text', description: 'Delivery (Local zone)', qty: 1, unit: 120, note: 'Includes the 20% short-term surcharge.' },
    { kind: 'text', description: 'Pick-up (Local zone)', qty: 1, unit: 120, note: 'Includes the 20% short-term surcharge.' }] },
};
// sha256 of the email html, the text part and the PDF's drawn text — computed from the pre-D142 build (HEAD eaa8dd8).
const PINS = {
  machine: { html: 'aecf1bb7164873a77197aa12de89be3e184e570f4b73dbf562c02b8a3e57bb76', text: 'bbd01b197472b0b702cd1ab710958a29a448977dfe455a259a4f27d6001a852b', pdf: '09eb3bdc3a34cd0973d32dcc08d0d15f18741457c51038081a0563e2cb897fa3' },
  rental: { html: '8a9f05ffb3086565580a301b06c6fab8e5cf76119bbea16fcd8cc130d49590b0', text: '9d1d5a43b9a6189f744dd1460c859621c35854e1b3f236c084d3fd43971f426c', pdf: '9f4f1d749a027cd47d17edba10f29b9df754715cc8d08b8d8f4f083657c23325' },
};

await check('RQ8: a quote without `revises` renders byte for byte as before D142 — html, text and PDF text (pinned pre-change, machine + rental)', async () => {
  for (const [k, q] of Object.entries(PIN_Q)) {
    const m = renderQuoteEmail(q);
    assert.equal(h256(m.html), PINS[k].html, `${k}: html`);
    assert.equal(h256(m.text), PINS[k].text, `${k}: text`);
    assert.equal(h256(pdfText(await renderQuotePdf(q))), PINS[k].pdf, `${k}: PDF text`);
    for (const empty of [null, {}, { number: '' }]) {
      assert.equal(h256(renderQuoteEmail({ ...q, revises: empty }).html), PINS[k].html, `${k}: an empty revises is no revision`);
    }
  }
  assert.equal(defaultSubject('Q2001', 'Acme X20'), 'Wisconsin Scrub & Sweep — Quote Q2001 · Acme X20', 'the ordinary subject is unchanged');
});

await check('RQ8: with `revises` the email (above the line table), the text part and the PDF header all say what it replaces; RQ6 subject', async () => {
  const rev = { number: 'Q2051', date: '2026-12-01' };
  assert.equal(revisesLine(rev), 'Revised quote — replaces Q2051 of December 1, 2026.');
  assert.equal(revisesLine({ number: 'Q2051', date: null }), 'Revised quote — replaces Q2051.', 'no date → no "of"');
  assert.equal(revisesLine(null), '');
  const q = { ...PIN_Q.machine, number: 'Q2052', revises: rev };
  const m = renderQuoteEmail(q);
  const at = m.html.indexOf('Revised quote — replaces Q2051 of December 1, 2026.');
  assert.ok(at > 0 && at < m.html.indexOf('>Description</th>') && at > m.html.indexOf('Here it is.'), 'under the note, above the line table');
  assert.equal(m.html.split('replaces Q2051').length, 2, 'once');
  assert.ok(m.text.includes('Here it is.\n\nRevised quote — replaces Q2051 of December 1, 2026.\n\nAcme X20'), m.text.slice(0, 300));
  const t = pdfText(await renderQuotePdf(q));
  assert.ok(/VALID THROUGH\n11\/07\/2026\nREPLACES\nQ2051\n/.test(t), 'REPLACES · Q2051 under VALID THROUGH');
  assert.ok(!pdfText(await renderQuotePdf(PIN_Q.machine)).includes('REPLACES'));
  assert.equal(defaultSubject(null, 'Acme X20', true), 'Wisconsin Scrub & Sweep — Revised Quote Q---- · Acme X20');
});

/* ====================================================================== the status (RQ10) */

await check('RQ10: SUPERSEDED is the top rank — the overlay leaves it under delivered / opened / viewed / bounced stamps; chip + long text read "replaced by"', () => {
  assert.equal(QUOTE_STATUSES.at(-1), 'SUPERSEDED');
  assert.ok(statusRank('SUPERSEDED') > statusRank('EXPIRED') && statusRank('EXPIRED') > statusRank('VIEWED'));
  const q = { number: 'Q2051', sent: '2026-12-01', status: 'SUPERSEDED', superseded_by: 'Q2052', pdf: `/q/${'a'.repeat(32)}.pdf`, viewed_count: 1, viewed_at: '2026-12-01T15:00:00Z' };
  const st = { delivered_at: '2026-12-01T14:00:00Z', opened_at: '2026-12-02T14:00:00Z', viewed_at: '2026-12-02T14:05:00Z', viewed_count: 3, bounced_at: '2026-12-02T14:06:00Z' };
  const o = overlayQuote(q, st);
  assert.equal(o.status, 'SUPERSEDED', 'never pulled back down');
  assert.equal(o.viewed_count, 3, 'a later view still moves the count');
  assert.deepEqual(quoteState(o), { text: 'replaced by Q2052', tone: 'quiet' });
  assert.equal(quoteStateLong(o), 'replaced by Q2052');
  assert.equal(quoteChipText(o), 'Q2051 · sent 12/1 · replaced by Q2052');
  assert.equal(quoteStateLong({ ...o, superseded_by: undefined }), 'replaced');
  const leads = [{ lead: 'L1', quote: { ...q, number: 'Q2052', status: 'VIEWED', superseded_by: undefined, pdf: `/q/${'b'.repeat(32)}.pdf` }, quotes: [q] }];
  overlayLeads(leads, { ['a'.repeat(32)]: st });
  assert.equal(leads[0].quotes[0].status, 'SUPERSEDED');
});

await check('RQ10 on the Worker: GET /api/data lays a live view over a SUPERSEDED quote and the status stays', async () => {
  const tok = 'c'.repeat(32);
  const snap = structuredClone(SNAP);
  const old = { number: 'Q1999', sent: '2026-11-20', status: 'SUPERSEDED', superseded_by: 'Q2000', pdf: `/q/${tok}.pdf`, viewed_count: 0, total: 100 };
  snap.leads[0] = { ...snap.leads[0], quotes: [old] };
  await env.FLEET_KV.put('snapshot', JSON.stringify(snap));
  const stamp = { viewed_at: '2026-12-02T15:00:00Z', last_viewed_at: '2026-12-02T15:00:00Z', viewed_count: 2 };
  await env.FLEET_KV.put(`quoteview:${tok}`, JSON.stringify(stamp), { metadata: stamp });
  const r = await asJson(await call('GET', '/api/data', { role: 'sales' }));
  assert.equal(r.status, 200);
  const q = r.body.snapshot.leads[0].quotes[0];
  assert.equal(q.status, 'SUPERSEDED'); assert.equal(q.viewed_count, 2);
  await env.FLEET_KV.delete(`quoteview:${tok}`);
  await env.FLEET_KV.put('snapshot', JSON.stringify(SNAP));
});

/* ====================================================================== the Worker (RQ2, RQ7) */

const lead = LEAD;
const d1 = newDraft(lead);
const x1 = addMachine(d1, X20, lead);
toggleOption(d1, x1.id, groupsFor(CAT, x1)[0].items[0]);
toggleOption(d1, x1.id, groupsFor(CAT, x1)[1].items[0]);
x1.qty = '2'; x1.discount = '543'; syncPrice(x1, 'discount'); x1.note = 'Delivery included.';
const F1 = await sendDraft(d1);

await check('RQ2: GET /api/quote/<Qn> — owner + sales get exactly {number, lead, date, to, cc, lines, tax, tax_rate, valid_days}; service / intake 403; no token 401; unknown 404; malformed 400; nothing written', async () => {
  const before = JSON.stringify([...env.FLEET_KV._m.entries()].filter(([k]) => !k.startsWith('rl:')).map(([k, v]) => [k, typeof v === 'string' ? v : v.length]));
  for (const role of ['owner', 'sales']) {
    const r = await readQuote(F1.number, role);
    assert.equal(r.status, 200, role);
    assert.deepEqual(Object.keys(r.body).sort(), ['cc', 'date', 'lead', 'lines', 'number', 'tax', 'tax_rate', 'to', 'valid_days'], 'D151 QT9: + tax_rate');
    assert.equal(r.body.tax_rate, null, 'a Not calculated quote reads back null');
    assert.equal(r.body.number, F1.number); assert.equal(r.body.lead, 'L1034'); assert.equal(r.body.to, 'pat@example.com');
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(r.body.date)); assert.equal(r.body.valid_days, 30); assert.equal(r.body.tax, true);
    const txt = JSON.stringify(r.body);
    assert.ok(!txt.includes(F1.token) && !txt.includes('fake-resend') && !txt.includes('kevin@example.com') && !/"(sub)?total"/.test(txt), 'no token, Resend id, mailbox or totals');
  }
  for (const role of ['service', 'intake']) assert.equal((await readQuote(F1.number, role)).status, 403, role);
  assert.equal((await call('GET', `/api/quote/${F1.number}`)).status, 401);
  assert.equal((await readQuote('Q9999')).status, 404);
  for (const bad of ['Q12', 'q2001', 'abc', '%E0%A4%A']) assert.equal((await readQuote(bad)).status, 400, bad);
  assert.equal((await call('POST', `/api/quote/${F1.number}`, { role: 'sales', body: {} })).status, 405);
  const after = JSON.stringify([...env.FLEET_KV._m.entries()].filter(([k]) => !k.startsWith('rl:')).map(([k, v]) => [k, typeof v === 'string' ? v : v.length]));
  assert.equal(after, before, 'a read writes nothing');
});

await check('RQ7: a send without `revises` stores none — on the record, the event, the email', async () => {
  const rec = await env.FLEET_KV.get(`quote:${F1.token}`, 'json');
  assert.ok(!('revises' in rec) && !('revises' in F1.event.payload));
  assert.ok(!sent.at(-1).html.includes('Revised quote') && !sent.at(-1).subject.includes('Revised'));
});

await check('RQ7: `revises` refused — malformed, an unknown number, another lead’s quote — before anything is minted or sent', async () => {
  const seq = await env.FLEET_KV.get('quote:seq');
  const n = sent.length;
  const base = draftPayload(d1);
  for (const [v, msg] of [['q2001', 'revises must be a quote number'], [2001, 'revises must be a quote number'], ['Q12', 'revises must be a quote number'], ['', 'revises must be a quote number'],
    ['Q9999', 'Q9999 is not a quote on this lead']]) {
    const r = await send({ ...base, draft_id: undefined, revises: v });
    assert.equal(r.status, 400, `${v}: ${JSON.stringify(r.body)}`); assert.ok(r.body.error.includes(msg), r.body.error);
  }
  const other = await send({ ...base, draft_id: undefined, lead: 'L1040', to: 'sam@example.com', revises: F1.number });
  assert.equal(other.status, 400); assert.equal(other.body.error, `${F1.number} is not a quote on this lead`);
  assert.equal(sent.length, n, 'nothing sent'); assert.equal(await env.FLEET_KV.get('quote:seq'), seq, 'no number used');
});

/* ====================================================================== the four round trips (Build 4) */

await check('Round trip 1 — a machine with options, qty 2 and a discount: record → revise draft → payload = the stored lines', () => {
  const { r } = roundTrip(F1.rec);
  const l = r.draft.lines[0];
  assert.equal(l.unit, '4890'); assert.equal(l.discount, '543'); assert.equal(l.list, 5433); assert.equal(l.qty, '2');
  assert.deepEqual(l.options.map((o) => [o.part, o.unit]), [['X-035', '54'], ['X-020', '0']]);
  assert.equal(r.draft.tax, true); assert.equal(r.draft.to, 'pat@example.com'); assert.equal(r.draft.freight, '');
});

await check('RQ4: prices carry as quoted — today’s MSRP comes from today’s catalog and the discount is re-derived from the two', async () => {
  const moved = { ...CAT, machines: CAT.machines.map((m) => (m.key === X20.key ? { ...m, list: 5600 } : m)) };
  const r = reviseDraft(F1.rec, LEAD, moved);
  const p = draftPayload(r.draft);
  const want = workerFilled(F1.rec.lines);
  want[0].list = 5600; want[0].discount = 710;           // 5600 − 4890: the unit is what the customer was quoted
  assert.deepEqual(plain(p.lines), want);
  assert.equal(r.draft.lines[0].unit, '4890');
});

await check('Round trip 2 — a used unit: condition + serial come back from the catalog (Worker-filled), the asking price is today’s, the price as quoted', async () => {
  const d = newDraft(lead);
  const u = addMachine(d, USED, lead);
  u.discount = '500'; syncPrice(u, 'discount');
  const F = await sendDraft(d);
  assert.equal(F.rec.lines[0].condition, 'used'); assert.equal(F.rec.lines[0].serial, '900001');
  const { r, p } = roundTrip(F.rec);
  assert.ok(!/"condition"|"serial"/.test(JSON.stringify(p)), 'the phone still never sends them (UQ7)');
  assert.equal(r.draft.lines[0].condition, 'used'); assert.equal(r.draft.lines[0].serial, '900001');
  assert.ok(composerView(r.draft, lead, { state: 'ready', data: CAT }).includes('Model Z30 · Serial 900001 · Asking $14,500.00'));
});

await check('Round trip 3 — a day rental with delivery + pick-up and the short-term note: the two amounts go back into their own fields, never doubled as text lines', async () => {
  const d = newDraft({ ...lead, interest: 'RENTAL' });
  const r20 = addRental(d, R20, lead, CAT);
  setTerm(d, r20.id, 'day', CAT); r20.qty = '3'; r20.unit = '180';
  d.delivery = '125'; d.deliveryTouched = true;           // Kevin typed over the zone figure
  const F = await sendDraft(d);
  assert.deepEqual(F.rec.lines.map((l) => [l.kind, l.description, l.note || null]),
    [['rental', R20.title, null], ['text', 'Delivery (Local zone)', SURCHARGE_NOTE], ['text', 'Pick-up (Local zone)', SURCHARGE_NOTE]]);
  const { r } = roundTrip(F.rec);
  assert.equal(r.draft.lines.length, 1, 'the rental only — no Delivery / Pick-up text lines in the draft');
  assert.deepEqual([r.draft.zone, r.draft.delivery, r.draft.pickup, r.draft.selfPickup], ['Local', '125', '120', false]);
  assert.deepEqual([r.draft.lines[0].term, r.draft.lines[0].qty, r.draft.lines[0].unit], ['day', '3', '180']);
  // a self-pickup rental quote (no delivery lines) comes back as self-pickup, and a week term carries no surcharge note
  const s = newDraft(lead); const sr = addRental(s, R20, lead, CAT); setSelfPickup(s, true, CAT); void sr;
  const S = await sendDraft(s);
  assert.equal(S.rec.lines.length, 1);
  const rs = roundTrip(S.rec).r;
  assert.equal(rs.draft.selfPickup, true); assert.equal(rs.draft.zone, 'Local', 'un-ticking self-pickup refills from the lead’s city');
});

await check('Round trip 4 — a PM plan under its machine, an add-on, free text and freight: the PM line goes back under its machine; freight into its field', async () => {
  const d = newDraft(lead);
  const m = addMachine(d, X20, lead);
  m.qty = '2';
  addPmLine(d, m.id, PM_WB);
  addAddon(d, SUP);
  const t = addText(d); t.description = 'Operator training, on site'; t.unit = '150'; t.note = 'Two hours.';
  d.freight = '95';
  const F = await sendDraft(d);
  assert.deepEqual(F.rec.lines.map((l) => l.kind), ['machine', 'addon', 'addon', 'text', 'freight']);
  assert.ok(F.rec.lines[1].description.includes('Acme X20-PA') && F.rec.lines[1].qty === 2, 'the PM wording as sent');
  const { r } = roundTrip(F.rec);
  const [mm, pm] = r.draft.lines;
  assert.equal(pm.pm_for, mm.id, 'the PM line is back under its machine');
  assert.deepEqual(pmChips(r.draft, CAT, mm), [], 'so the machine shows no PM chip');
  assert.equal(r.draft.lines.at(-1).kind, 'text'); assert.equal(r.draft.freight, '95');
  assert.ok(!r.draft.lines.some((l) => l.kind === 'freight'), 'freight is the field, not a line');
  // a $0 freight is still a line on the quote — and still comes back
  const z = newDraft(lead); addMachine(z, X20, lead); z.freight = '0';
  const Z = await sendDraft(z);
  assert.equal(roundTrip(Z.rec).r.draft.freight, '0');
});

/* ====================================================================== RQ5, RQ3, RQ6 */

await check('RQ5: a key the catalog lost and an option its machine no longer offers are left out of the draft and named in the one notice — never dropped quietly', async () => {
  const d = newDraft(lead);
  const x = addMachine(d, X20, lead);
  toggleOption(d, x.id, groupsFor(CAT, x)[0].items[1]);        // X-036, about to leave the series
  toggleOption(d, x.id, groupsFor(CAT, x)[0].items[0]);
  addMachine(d, GONE, lead);
  addMachine(d, USED, lead);
  const F = await sendDraft(d);
  const today = { ...CAT, machines: [X20],                        // the G30 is pulled, the used unit sold
    series: { 'X Series': { ...SERIES['X Series'], groups: SERIES['X Series'].groups.map((g) => ({ ...g, items: g.items.filter((i) => i.part !== 'X-036') })) } } };
  const r = reviseDraft(F.rec, LEAD, today);
  assert.deepEqual(r.notCarried, ['X-036 155ah AGM (2x) — option on Acme X20 Walk-Behind Scrubber (20" Disk)', GONE.title, USED.title]);
  assert.deepEqual(r.draft.lines.map((l) => l.key), [X20.key], 'only what still exists');
  assert.deepEqual(r.draft.lines[0].options.map((o) => o.part), ['X-035']);
  const view = composerView(r.draft, lead, { state: 'ready', data: today });
  for (const x2 of r.notCarried) assert.ok(view.includes(`Not carried over from ${F.number}: ${x2.replace(/"/g, '&quot;')}`), x2);
  assert.equal(view.split('qc-notcarried').length, 2, 'one notice');
  const p = draftPayload(r.draft);
  assert.ok(!JSON.stringify(p).includes('X-036') && !JSON.stringify(p).includes(GONE.key) && !JSON.stringify(p).includes(USED.key));
  // UQ8 stands: the Worker still refuses the sold unit if it is sent anyway
  await pushCatalog(today);
  const bad = await send({ ...draftPayload(d), draft_id: undefined });
  assert.equal(bad.status, 400); assert.ok(bad.body.error.includes('no longer listed'));
  await pushCatalog(CAT);
});

await check('RQ3: a record whose lead is not this lead draws an error, not a draft; the draft is new (new draft_id) and keeps To, Cc and the tax toggle', async () => {
  const wrong = reviseDraft(F1.rec, OTHER, CAT);
  assert.ok(wrong.error && !wrong.draft); assert.equal(wrong.error, `${F1.number} is not a quote on L1040.`);
  assert.ok(reviseDraft(null, LEAD, CAT).error);
  const d = newDraft(lead); addMachine(d, X20, lead); d.cc = 'ops@example.com, buyer@example.com'; d.tax = false; d.to = 'pat.alt@example.com';
  const F = await sendDraft(d);
  const r = reviseDraft(F.rec, LEAD, CAT).draft;
  assert.equal(r.cc, 'ops@example.com, buyer@example.com'); assert.equal(r.tax, false); assert.equal(r.to, 'pat.alt@example.com');
  assert.ok(/^[A-Za-z0-9_-]{8,64}$/.test(r.draftId) && r.draftId !== d.draftId, 'a new draft_id');
  assert.equal(draftPayload(r).draft_id, r.draftId);
});

await check('RQ6: the note starts from the short revision template and re-templates on pick / remove only while untouched; the subject is the revised default', () => {
  const r = reviseDraft(F1.rec, LEAD, CAT).draft;
  assert.equal(r.note, `Hi Pat,\n\nHere's the revised quote for ${X20.title}, updated as we discussed. It replaces ${F1.number}.\n\nLet me know if you have any questions.`);
  assert.equal(r.note, reviseNoteTemplate(LEAD, X20.title, F1.number));
  assert.equal(subjectOf(r), `Wisconsin Scrub & Sweep — Revised Quote Q---- · ${X20.title}`);
  const u = addMachine(r, USED, LEAD); void u;
  removeLine(r, r.lines[0].id, LEAD, CAT);
  assert.ok(r.note.includes(`revised quote for ${USED.title}`) && r.note.includes(`replaces ${F1.number}`), 'follows the first machine');
  r.note = 'My own words'; r.noteTouched = true;
  addMachine(r, X20, LEAD);
  assert.equal(r.note, 'My own words', 'untouched only');
  assert.equal(reviseNoteTemplate({ contact: '' }, null, 'Q2051').split('\n')[0], 'Hi there,');
});

await check('RQ7 + RQ8 end to end: the revise draft sends as a NEW number naming the old one; record + event carry `revises`; preview = send; the PDF says REPLACES', async () => {
  const r = reviseDraft(F1.rec, LEAD, CAT).draft;
  r.lines[0].unit = '4700'; syncPrice(r.lines[0], 'unit');          // the customer asked for a sharper price
  const pv = renderQuoteEmail(previewInput(r, LEAD, { ...CAT, sender: SENDER }, { today: '2026-12-02', expires: '2027-01-01' }));
  const want = `Revised quote — replaces ${F1.number} of ${longDate(F1.rec.date)}.`;
  assert.ok(pv.html.includes(want), 'the preview carries the line');
  const res = await send(draftPayload(r));
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const n2 = res.body.result.number;
  assert.notEqual(n2, F1.number); assert.notEqual(res.body.result.token, F1.token);
  assert.equal(res.body.payload.revises, F1.number);
  assert.equal(res.body.result.subject, `Wisconsin Scrub & Sweep — Revised Quote ${n2} · ${X20.title}`);
  const rec = await env.FLEET_KV.get(`quote:${res.body.result.token}`, 'json');
  assert.equal(rec.revises, F1.number);
  assert.equal((await readQuote(n2)).body.lines[0].discount, 733);
  const mail = sent.at(-1);
  assert.ok(mail.html.includes(want) && mail.text.includes(want), 'the send carries it, html and text');
  assert.equal(mail.attachments[0].filename, `WSS-Quote-${n2}.pdf`, 'the PDF still rides along (D139)');
  const pdf = new Uint8Array(await env.FLEET_KV.get(`quotepdf:${res.body.result.token}`, 'arrayBuffer'));
  assert.ok(pdfText(pdf).includes(`REPLACES\n${F1.number}\n`));
  // the Worker's own default subject on a revision when the phone sends none
  const bare = await send({ ...draftPayload(reviseDraft(F1.rec, LEAD, CAT).draft), subject: undefined });
  assert.equal(bare.status, 201); assert.ok(bare.body.result.subject.startsWith(`Wisconsin Scrub & Sweep — Revised Quote ${bare.body.result.number}`));
  // no Undo on it, as on any quote_send
  const del = await call('DELETE', `/api/event/${encodeURIComponent(res.body.id)}`, { role: 'sales' });
  assert.equal(del.status, 403);
});

/* ====================================================================== D151 QT9 — the rate comes back */

await check('D151 QT9: a taxed quote reads back its rate, and its revise draft opens on the same chip and sends the same rate (5.9% and 0%)', async () => {
  for (const rate of [5.9, 0]) {
    const d = newDraft(lead); addMachine(d, X20, lead); d.freight = '95';
    pickTaxRate(d, String(rate));
    const F = await sendDraft(d);
    assert.equal(F.event.result.tax_rate, rate);
    assert.equal(F.rec.tax_rate, rate, 'GET /api/quote/<Qn> carries it');
    assert.deepEqual(Object.keys(F.rec).sort(), ['cc', 'date', 'lead', 'lines', 'number', 'tax', 'tax_rate', 'to', 'valid_days'], 'still no totals on the read');
    const { r, p } = roundTrip(F.rec);
    assert.equal(r.draft.taxRate, rate, 'the chip it was sent on');
    assert.equal(p.tax_rate, rate); assert.equal(p.tax, true);
    const v = composerView(r.draft, LEAD, { state: 'ready', data: CAT });
    assert.ok(new RegExp(`class="chipbtn on" aria-pressed="true" data-qc="tax-rate" data-rate="${rate}"`).test(v), String(rate));
    const again = await send(p);
    assert.equal(again.status, 201); assert.deepEqual([again.body.result.tax_rate, again.body.result.tax], [rate, F.event.result.tax], 'the revision taxes the same');
  }
});

await check('D151 QT9: a pre-D151 record (taxable, no tax_rate) opens on Not calculated and sends no key; an exempt one opens exempt', async () => {
  // as the Worker stored it before D151: no tax_rate key at all on the KV record
  const d = newDraft(lead); addMachine(d, X20, lead);
  const F = await sendDraft(d);                      // Not calculated (the fixture lead's site makes no offer)
  const tok = F.token;
  const stored = await env.FLEET_KV.get(`quote:${tok}`, 'json');
  delete stored.tax_rate;
  await env.FLEET_KV.put(`quote:${tok}`, JSON.stringify(stored));
  const g = await readQuote(F.number);
  assert.equal(g.body.tax_rate, null, 'the read says null');
  const r = reviseDraft(g.body, LEAD, CAT).draft;
  assert.equal(r.tax, true); assert.equal(r.taxRate, NOT_CALCULATED);
  assert.equal(draftProblem(r), null, 'sendable as it stands');
  assert.ok(!('tax_rate' in draftPayload(r)), 'Not calculated: no key — the quote it was');
  for (const rec of [{ ...g.body, tax_rate: undefined }, (({ tax_rate, ...x }) => x)(g.body)]) assert.equal(reviseDraft(rec, LEAD, CAT).draft.taxRate, NOT_CALCULATED);
  assert.equal(reviseDraft({ ...g.body, tax: false, tax_rate: null }, LEAD, CAT).draft.tax, false, 'exempt stays exempt');
  assert.equal(reviseDraft({ ...g.body, tax_rate: 6 }, LEAD, CAT).draft.taxRate, null, 'a number not in the list selects nothing — Kevin picks');
});

/* ====================================================================== the button (RQ1) */

await check('RQ1: Revise names the NEWEST quote — the last pending send, else a tracked lead.quote; sales/owner, OPEN leads; never a pre-D83 quote', () => {
  const tracked = { number: 'Q2051', status: 'VIEWED', pdf: `/q/${'d'.repeat(32)}.pdf` };
  const l = { lead: 'L1034', status: 'OPEN', quote: tracked };
  assert.equal(reviseTarget(l, [], 'sales'), 'Q2051');
  assert.equal(reviseTarget(l, [], 'owner'), 'Q2051');
  for (const role of ['service', 'intake']) assert.equal(reviseTarget(l, [], role), null, role);
  assert.equal(reviseTarget({ ...l, status: 'WON' }, [], 'sales'), null, 'a closed lead');
  assert.equal(reviseTarget({ ...l, quote: { number: '990142', file: 'x', sent: '2026-09-01' } }, [], 'sales'), null, 'a pre-D83 linked quote is not a Tracker quote');
  assert.equal(reviseTarget({ ...l, quote: null }, [], 'sales'), null);
  const pend = (lead, number) => ({ action: 'quote_send', payload: { lead }, result: { number } });
  assert.equal(reviseTarget(l, [pend('L1034', 'Q2052'), pend('L1034', 'Q2053'), pend('L1040', 'Q2054')], 'sales'), 'Q2053', 'the quote sent two minutes ago');
  assert.equal(reviseTarget({ ...l, quote: null }, [pend('L1034', 'Q2052')], 'sales'), 'Q2052', 'even before the engine has filed the first');
  assert.equal(reviseTarget(l, [{ action: 'quote_send', payload: { lead: 'L1034' } }], 'sales'), 'Q2051', 'a pending send with no result is not a sent quote');
});

globalThis.fetch = realFetch;
console.log(`${passed} checks passed.`);
