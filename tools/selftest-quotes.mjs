#!/usr/bin/env node
/**
 * selftest-quotes.mjs — D83, machine quotes from the lead card. Drives the
 * shared template (docs/quote-email.js), the status rules (docs/quotes.js) and
 * the REAL worker/worker.js quote paths against an in-memory KV, with Resend's
 * API stubbed at globalThis.fetch. ALL DATA HERE IS FAKE — fake customers, fake
 * machines, fake prices, example.com addresses.
 */
import assert from 'node:assert/strict';
import worker from '../worker/worker.js';
import {
  quoteTotals, fmtCents, fmtUsd, longDate, lineBlocks, signatureLines, renderQuoteEmail, defaultSubject, quoteTerms, NUMBER_PLACEHOLDER,
  quoteListings, leadParagraph,
} from '../docs/quote-email.js';
import { overlayQuote, overlayLeads, quoteState, quoteChipText, mdOf, tokenOf, statusRank, quoteStateLong, isTracked } from '../docs/quotes.js';
import {
  searchMachines, groupsFor, noteTemplate, parseMoney, newDraft, addMachine, addText, toggleOption, removeLine,
  draftPayload, draftProblem, draftTotals, previewInput, subjectOf, parseDiscount, syncPrice,
  searchAddons, zoneForCity, addRental, setTerm, addAddon, setSelfPickup, deliveryHtml, addonResultsHtml, resultsHtml,
  pmAddons, pmChips, addPmLine, pmWording, composerView, BRAND_CHIPS, USED_CHIP,
  pickTaxRate, NOT_CALCULATED, TAX_PICK_PROBLEM,
} from '../docs/composer.js';
import { RENTAL_NOTES, RENTAL_NOTES_HEAD, hasRental } from '../docs/quote-email.js';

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

const TOK = { owner: 'qtestowner000000000000000000001', sales: 'qtestsales000000000000000000001', service: 'qtestservice0000000000000000001', intake: 'qtestintake00000000000000000001', nosender: 'qtestnosender000000000000000001' };
const WEBHOOK_SECRET = 'whsec_' + Buffer.from('fake-webhook-signing-key-for-tests').toString('base64');
const env = {
  FLEET_KV: fakeKV(), ADMIN_SECRET: 'qtest-admin-secret', RESEND_API_KEY: 're_fake_test_key', RESEND_WEBHOOK_SECRET: WEBHOOK_SECRET,
  SENDERS: JSON.stringify({
    Kevin: { mailbox: 'kevin@example.com', name: 'Kevin Example', title: 'Territory Manager', phone: '(555) 010-0001' },
    Matt: { mailbox: 'matt@example.com', name: 'Matt Example', title: '', phone: '(555) 010-0002' },
  }),
};
await env.FLEET_KV.put('tokens', JSON.stringify({
  [TOK.owner]: { name: 'Matt', role: 'owner' }, [TOK.sales]: { name: 'Kevin', role: 'sales' },
  [TOK.service]: { name: 'Josh', role: 'service' }, [TOK.intake]: { name: 'Website-Chat', role: 'intake' },
  [TOK.nosender]: { name: 'Pat', role: 'sales' },
}));

const ORIGIN = 'https://w.example';
const call = async (method, path, { role, body, headers = {}, admin } = {}) => {
  const h = { ...headers };
  if (role) h.Authorization = `Bearer ${TOK[role]}`;
  if (admin) h['X-Admin-Secret'] = env.ADMIN_SECRET;
  if (body !== undefined && !h['Content-Type']) h['Content-Type'] = 'application/json';
  return worker.fetch(new Request(ORIGIN + path, { method, headers: h, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) }), env);
};
const asJson = async (res) => ({ status: res.status, body: await res.json() });

// ---- fake catalog + snapshot ------------------------------------------------
const CATALOG = {
  built: '2026-10-08T10:00:00-05:00',
  machines: [
    { key: 'acme-x20-walk-behind-scrubber-20-disk', title: 'Acme X20 Walk-Behind Scrubber (20" Disk)', manufacturer: 'Acme', model: 'X20-PA', stock: 'X20-001', category: 'Floor Scrubbers', condition: 'new', list: 5433, series: 'X Series', deck_in: 20, deck_type: 'D', image: null },
    { key: 'zeta-micro-20-disk', title: 'Zeta Micro (20" Disk)', manufacturer: 'Zeta Cat', model: 'ZM-20', stock: 'ZM-20', category: 'Floor Scrubbers', condition: 'new', list: 9139, series: null, deck_in: 20, deck_type: 'D', image: null },
    { key: 'nolist-machine', title: 'No-List Machine', manufacturer: 'Other', model: 'NL', stock: null, category: 'Sweepers', condition: 'new', list: null, series: null, deck_in: null, deck_type: null, image: null },
  ],
  series: { 'X Series': { brand: 'Acme', groups: [{ name: 'Batteries', deck_min: null, deck_max: null, deck_type: null, items: [{ part: 'X-035', description: '130ah WET (2x)', list: 54 }] }] } },
  business: { name: 'Wisconsin Scrub & Sweep', phone: '(555) 010-0000', email: 'info@example.com', street: '1 Fake St', city_line: 'Ixonia, WI 53036', city: 'Ixonia', region: 'WI' },
};
const SNAP = () => ({
  meta: { schema_version: 7 },
  leads: [
    { lead: 'L1034', status: 'OPEN', stage: 'CONTACTED', customer: 'Acme Foods', contact: 'Pat Example', email: 'pat@example.com', value: 5000, potential_commission: 100, quote: null, quotes: [] },
    { lead: 'L1035', status: 'WON', stage: 'INVOICED', customer: 'Beta Co', quote: null, quotes: [] },
    { lead: 'L1036', status: 'BACKBURNER', stage: 'QUOTED', customer: 'Parked Co', email: 'parked@example.com', quote: null, quotes: [], backburner: { until: '2027-03-01', since: '2026-12-01', by: 'Kevin', note: 'call back in March' } },   // D143
  ],
  leads_summary: { money_fields: ['value', 'potential_commission', 'quote.total', 'quotes[].total'], commission_rates: { x: 1 } },
});
await env.FLEET_KV.put('snapshot', JSON.stringify(SNAP()));

// ---- Resend stub --------------------------------------------------------------
const sent = [];
let resendMode = 'ok';
const realFetch = globalThis.fetch;
const IMAGES = new Map();
const imageHits = [];
let resendHook = null;   // T-02 / T-03: look at KV the moment Resend is called, or hold the call open
globalThis.fetch = async (url, init) => {
  if (String(url) === 'https://api.resend.com/emails') {
    const body = JSON.parse(init.body);
    if (resendHook) await resendHook(body, init.headers);
    if (resendMode === 'conflict') return new Response(JSON.stringify({ name: 'invalid_idempotent_request', message: 'Same idempotency key used with a different request payload.' }), { status: 409, headers: { 'Content-Type': 'application/json' } });
    if (resendMode === 'fail') return new Response(JSON.stringify({ name: 'validation_error', message: 'API key is invalid' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    if (resendMode === 'throw') throw new Error('connect ECONNREFUSED');
    sent.push({ body, headers: init.headers });
    return new Response(JSON.stringify({ id: `fake-resend-${sent.length}` }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  // v1.3: the listing photos. A route here answers; `hang` waits for the Worker's abort.
  if (IMAGES.has(String(url))) {
    imageHits.push(String(url));
    const r = IMAGES.get(String(url));
    if (r === 'hang') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    if (r === 'throw') throw new Error('getaddrinfo ENOTFOUND');
    return new Response(r.body, { status: r.status, headers: { 'Content-Type': r.type } });
  }
  return realFetch(url, init);
};

const LINES = [
  { kind: 'machine', key: 'acme-x20-walk-behind-scrubber-20-disk', description: 'Acme X20 Walk-Behind Scrubber (20" Disk)', model: 'X20-PA', qty: 1, unit: 5433,
    options: [{ part: 'X-035', description: '130ah WET (2x)', unit: 54 }, { part: 'X-020', description: '33" Squeegee', unit: 0 }] },
  { kind: 'text', description: 'Delivery + setup, Mequon', qty: 1, unit: 250 },
  { kind: 'freight', description: 'Freight', qty: 1, unit: 0 },
];
const PAYLOAD = (extra = {}) => ({ lead: 'L1034', to: 'pat@example.com', cc: [], subject: `Wisconsin Scrub & Sweep — Quote ${NUMBER_PLACEHOLDER} · Acme X20`, lines: LINES, tax: true, note: 'Hi Pat,\n\nHere it is.', valid_days: 30, ...extra });
const send = (role, payload = PAYLOAD()) => call('POST', '/api/event', { role, body: { action: 'quote_send', payload } }).then(asJson);
const kvKeys = () => [...env.FLEET_KV._m.keys()].filter((k) => !k.startsWith('rl:')).sort();

console.log('quotes self-test (D83)');

/* ============================================================ shared modules */

await check('totals in cents: Σ qty·unit + Σ options; D94: no tax figure — tax 0, total = subtotal, tax_rate null, taxable or not', () => {
  const t = quoteTotals(LINES, true);
  assert.equal(t.subtotal, 5737);                 // 5433 + 54 + 0 + 250 + 0
  assert.equal(t.tax, 0);                         // D94: the invoice computes tax at the ship-to county's rate
  assert.equal(t.total, 5737);
  assert.equal(t.tax_rate, null);
  assert.deepEqual(quoteTotals(LINES, true, 0.055), t, 'a stray rate argument changes nothing');
  assert.deepEqual(quoteTotals([{ kind: 'machine', qty: 2, unit: 0.1, options: [{ unit: 0.2 }] }], false), { subtotal: 0.6, tax: 0, total: 0.6, tax_rate: null }, 'no float drift; v1.1: options multiply by qty');
  assert.equal(fmtCents(1299540), '$12,995.40');
  assert.equal(fmtUsd(0), '$0.00');
  assert.equal(longDate('2026-10-08'), 'October 8, 2026');
  const blocks = lineBlocks(LINES);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].rate, 548700, 'per-unit = unit + options');
  assert.ok(blocks[0].detail.some((d) => d.text === 'X-020 33" Squeegee (included)'), 'a $0 option reads (included)');
});

await check('the email: one template, escaped, PDF button, pixel only when given (a preview never fires Opened)', () => {
  const q = { number: 'Q2001', date: '2026-10-08', expires: '2026-11-07', valid_days: 30, lines: LINES, tax: true, tax_rate: 0.055,
    note: 'Hi <b>Pat</b>,\n\nline two', sender: { name: 'Kevin Example', mailbox: 'kevin@example.com', phone: '(555) 010-0001' },
    pdf_url: 'https://w.example/q/abc.pdf', pixel_url: 'https://w.example/q/abc/o.gif', business: CATALOG.business };
  const { html, text } = renderQuoteEmail(q);
  assert.ok(html.includes('Hi &lt;b&gt;Pat&lt;/b&gt;'), 'the note is escaped');
  assert.ok(html.includes('href="https://w.example/q/abc.pdf"') && html.includes('View / download quote (PDF)'));
  assert.ok(html.trim().endsWith('</body></html>') && html.lastIndexOf('o.gif') > html.lastIndexOf('View / download'), 'the pixel goes last');
  assert.ok(html.includes('$5,737.00') && html.includes('(included)') && html.includes('Plus applicable WI sales tax — added at invoicing'), 'D94: pre-tax total + the tax note');
  assert.ok(!html.includes('$6,052.54') && !/Sales tax \(/.test(html) && !/\d\.\d%/.test(html), 'D94: no tax figure, no rate, anywhere in the email');
  assert.ok(html.includes('Prices are valid through the date shown above and do not include sales tax unless shown. Photos may show optional equipment; the quote lines above list exactly what is included.'), 'the §6 terms');
  assert.ok(html.includes('(555) 010-0000'), 'terms phone from the catalog business block, never hard-coded');
  assert.ok(text.includes('https://w.example/q/abc.pdf') && text.includes('$5,737.00') && text.includes('Plus applicable WI sales tax'), 'plain-text alternative carries the link, the total and the tax note');
  const preview = renderQuoteEmail({ ...q, number: null, pixel_url: null, pdf_url: null });
  assert.ok(!preview.html.includes('o.gif') && !preview.html.includes('<img'), 'no pixel in a preview');
  assert.ok(preview.html.includes(NUMBER_PLACEHOLDER));
  const exempt = renderQuoteEmail({ ...q, tax: false });
  assert.ok(exempt.html.includes('Tax not included — exempt certificate on file') && exempt.html.includes('$5,737.00') && !exempt.html.includes('Plus applicable'));
  assert.equal(defaultSubject(null, 'Acme X20'), `Wisconsin Scrub & Sweep — Quote ${NUMBER_PLACEHOLDER} · Acme X20`);
  assert.ok(quoteTerms(null).join(' ').includes('Prices are valid through the date shown above'));
});

await check('status: VIEWED outranks DELIVERED, EXPIRED outranks both; the chip reads the spec’s words', () => {
  const base = { number: 'Q2001', sent: '2026-10-08', status: 'SENT', pdf: '/q/0123456789abcdef0123456789abcdef.pdf', viewed_count: 0 };
  assert.equal(tokenOf(base), '0123456789abcdef0123456789abcdef');
  assert.equal(quoteChipText(base), 'Q2001 · sent 10/8 · not viewed');
  assert.equal(overlayQuote(base, { delivered_at: '2026-10-08T16:00:00Z' }).status, 'DELIVERED');
  const v = overlayQuote(base, { delivered_at: '2026-10-08T16:00:00Z', viewed_at: '2026-10-09T14:00:00Z', viewed_count: 2 });
  assert.equal(v.status, 'VIEWED'); assert.equal(v.viewed_count, 2);
  assert.equal(quoteState(v).text, 'Viewed 10/9'); assert.equal(quoteState(v).tone, 'strong');
  assert.equal(overlayQuote({ ...base, status: 'EXPIRED' }, { viewed_at: '2026-10-09T14:00:00Z' }).status, 'EXPIRED', 'never moves a status down');
  assert.equal(quoteState(overlayQuote(base, { bounced_at: '2026-10-08T16:00:00Z' })).tone, 'bad');
  assert.equal(quoteState({ ...base, opened_at: '2026-10-09T03:30:00Z' }).text, 'Opened 10/8', 'an instant renders in Central (03:30Z = 10:30 pm the 8th)');
  assert.equal(mdOf('2026-10-09'), '10/9');
  assert.ok(statusRank('EXPIRED') > statusRank('VIEWED') && statusRank('VIEWED') > statusRank('DELIVERED'));
  const leads = [{ lead: 'L1', quote: { ...base }, quotes: [{ ...base }] }];
  assert.equal(overlayLeads(leads, { '0123456789abcdef0123456789abcdef': { viewed_count: 1, viewed_at: '2026-10-09T14:00:00Z' } }), 1);
  assert.equal(leads[0].quote.status, 'VIEWED'); assert.equal(leads[0].quotes[0].viewed_count, 1);
});

/* ================================================================ catalog */

await check('GET /api/catalog: 503 before a push; the push refuses net/disc by path; sales/owner only, token required', async () => {
  assert.equal((await call('GET', '/api/catalog', { role: 'sales' })).status, 503);
  const bad = await asJson(await call('POST', '/api/admin/catalog', { admin: true, body: { ...CATALOG, series: { S: { groups: [{ items: [{ part: 'p', list: 1, net: 0.6 }] }] } } } }));
  assert.equal(bad.status, 400); assert.ok(bad.body.error.includes('catalog.series.S.groups[0].items[0].net'), bad.body.error);
  const bad2 = await call('POST', '/api/admin/catalog', { admin: true, body: { ...CATALOG, machines: [{ key: 'x', DISC: 0.35 }] } });
  assert.equal(bad2.status, 400, 'any case');
  assert.equal((await call('POST', '/api/admin/catalog', { body: CATALOG })).status, 401, 'no secret, no push');
  const ok = await asJson(await call('POST', '/api/admin/catalog', { admin: true, body: CATALOG }));
  assert.equal(ok.status, 200); assert.equal(ok.body.machines, 3);
  const got = await asJson(await call('GET', '/api/catalog', { role: 'sales' }));
  assert.equal(got.status, 200); assert.equal(got.body.machines[1].list, 9139); assert.ok(!('tax_rate' in got.body), 'D94: the catalog carries no tax rate'); assert.equal(got.body.valid_days, 30);
  assert.deepEqual(got.body.sender, { mailbox: 'kevin@example.com', name: 'Kevin Example', title: 'Territory Manager', phone: '(555) 010-0001' }, 'the caller’s own From block, for an exact preview');
  assert.equal((await call('GET', '/api/catalog', { role: 'owner' })).status, 200);
  assert.equal((await call('GET', '/api/catalog', { role: 'service' })).status, 403, 'E: service 403');
  assert.equal((await call('GET', '/api/catalog', { role: 'intake' })).status, 403);
  assert.equal((await call('GET', '/api/catalog')).status, 401, 'G: not reachable without a token');
});

/* ============================================================= quote_send */

let first;
await check('quote_send: renders, sends via Resend from the sender (Bcc + Reply-To), stores PDF + record + event; totals are the Worker’s', async () => {
  const r = await send('sales');
  assert.equal(r.status, 201, JSON.stringify(r.body));
  first = r.body;
  const res = first.result;
  assert.equal(res.number, 'Q2001', 'the seq starts at 2001');
  assert.match(res.token, /^[0-9a-f]{32}$/);
  assert.equal(res.subtotal, 5737); assert.equal(res.tax, 0); assert.equal(res.total, 5737); assert.equal(res.tax_rate, null);   // D94
  assert.equal(res.by, 'Kevin'); assert.equal(res.pdf, `/q/${res.token}.pdf`);
  assert.match(res.expires, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(first.actor, 'Kevin'); assert.equal(first.action, 'quote_send');
  const mail = sent[0].body;
  assert.equal(mail.from, 'Kevin Example <kevin@example.com>');
  assert.deepEqual(mail.bcc, ['kevin@example.com'], 'Kevin keeps his own copy');
  assert.equal(mail.reply_to, 'kevin@example.com');
  assert.deepEqual(mail.to, ['pat@example.com']);
  assert.equal(mail.subject, 'Wisconsin Scrub & Sweep — Quote Q2001 · Acme X20', 'the Q---- placeholder becomes the number');
  assert.deepEqual(mail.tags, [{ name: 'quote', value: 'Q2001' }]); assert.equal(mail.headers['X-WSS-Quote'], 'Q2001');
  assert.ok(mail.html.includes(`${ORIGIN}/q/${res.token}.pdf`) && mail.html.includes(`${ORIGIN}/q/${res.token}/o.gif`));
  assert.ok(mail.text.includes(`${ORIGIN}/q/${res.token}.pdf`));
  // D139: the PDF is attached as well as linked — the link is still the view signal.
  assert.equal(mail.attachments.length, 1); assert.equal(mail.attachments[0].filename, 'WSS-Quote-Q2001.pdf');
  assert.equal(Buffer.from(mail.attachments[0].content, 'base64').subarray(0, 5).toString('latin1'), '%PDF-', 'the attachment is the PDF itself');
  assert.equal(sent[0].headers['Idempotency-Key'], `quote-${res.token}`);
  const pdf = await env.FLEET_KV.get(`quotepdf:${res.token}`, 'arrayBuffer');
  assert.equal(new TextDecoder().decode(new Uint8Array(pdf).slice(0, 5)), '%PDF-');
  const rec = await env.FLEET_KV.get(`quote:${res.token}`, 'json');
  assert.equal(rec.resend_id, 'fake-resend-1'); assert.equal(rec.lead, 'L1034'); assert.equal(rec.total, 5737);
  assert.equal(await env.FLEET_KV.get('quotenum:Q2001'), res.token);
  assert.ok(await env.FLEET_KV.get(`evt:${first.id}`), 'the event is stored for the engine');
});

await check('a catalog key alone fills title, model and list from the catalog; an unknown key needs its own description + price', async () => {
  const r = await send('owner', PAYLOAD({ lines: [{ kind: 'machine', key: 'zeta-micro-20-disk' }] }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.result.number, 'Q2002');
  assert.deepEqual(r.body.payload.lines[0], { kind: 'machine', key: 'zeta-micro-20-disk', description: 'Zeta Micro (20" Disk)', model: 'ZM-20', qty: 1, unit: 9139, list: 9139, discount: 0, listing: true, options: [] }, 'v1.1: the MSRP rides along; v1.3: listing on by default');
  assert.equal(sent.at(-1).body.from, 'Matt Example <matt@example.com>', "Matt's token sends as Matt");
  const unknown = await send('sales', PAYLOAD({ lines: [{ kind: 'machine', key: 'not-in-catalog' }] }));
  assert.equal(unknown.status, 400); assert.ok(unknown.body.error.includes('not in the catalog'));
  const freeText = await send('sales', PAYLOAD({ lines: [{ kind: 'machine', key: 'not-in-catalog', description: 'Special order', unit: 100 }] }));
  assert.equal(freeText.status, 201, 'free-text fallback');
  const noList = await send('sales', PAYLOAD({ lines: [{ kind: 'machine', key: 'nolist-machine' }] }));
  assert.equal(noList.status, 400); assert.ok(noList.body.error.includes('no list price'));
});

await check('F: Resend refuses → 500 with Resend’s message, no number consumed, nothing in KV, no event (both failure paths)', async () => {
  const before = kvKeys();
  const seq = await env.FLEET_KV.get('quote:seq');
  for (const mode of ['fail', 'throw']) {
    resendMode = mode;
    const r = await send('sales');
    assert.equal(r.status, 500);
    assert.ok(r.body.error.includes(mode === 'fail' ? 'API key is invalid' : 'ECONNREFUSED'), r.body.error);
    assert.equal(await env.FLEET_KV.get('quote:seq'), seq, 'the seq is released');
    assert.deepEqual(kvKeys(), before, 'nothing stored');
  }
  resendMode = 'ok';
  const next = await send('sales');
  assert.equal(next.body.result.number, `Q${Number(seq) + 1}`, 'the next send takes the number the failures released');
});

await check('refusals before anything is minted: roles, sender, config, lead, shape (spec §3 rejects)', async () => {
  const seq = await env.FLEET_KV.get('quote:seq');
  const sentN = sent.length;
  const r = async (role, payload, status, hint) => {
    const x = await send(role, payload);
    assert.equal(x.status, status, `${hint}: ${JSON.stringify(x.body)}`);
    if (hint) assert.ok(String(x.body.error).toLowerCase().includes(hint.toLowerCase()), `${hint} — got ${x.body.error}`);
  };
  await r('service', PAYLOAD(), 403, 'role service');
  await r('intake', PAYLOAD(), 403, 'role intake');
  await r('nosender', PAYLOAD(), 403, 'no sending mailbox');
  await r('sales', PAYLOAD({ lead: 'L9999' }), 400, 'not on the board');
  await r('sales', PAYLOAD({ lead: 'L1035' }), 400, 'WON');
  await r('sales', PAYLOAD({ lead: 'L1036' }), 400, 'BACKBURNER');   // D143: a parked lead is quoted only after it comes back
  await r('sales', PAYLOAD({ lines: [] }), 400, 'at least one line');
  await r('sales', PAYLOAD({ to: 'not-an-email' }), 400, 'not an email');
  await r('sales', PAYLOAD({ lines: Array.from({ length: 26 }, () => ({ kind: 'text', description: 'x', unit: 1 })) }), 400, 'limited to 25');
  await r('sales', PAYLOAD({ lines: [{ kind: 'text', description: 'x', unit: -1 }] }), 400, 'negative');
  await r('sales', PAYLOAD({ lines: [{ kind: 'text', description: 'x', unit: '12' }] }), 400, 'must be a number');
  await r('sales', PAYLOAD({ lines: [{ kind: 'text', description: 'x', unit: 1, options: [] }] }), 400, 'options ride only');
  await r('sales', PAYLOAD({ total: 1 }), 400, 'does not take total');
  await r('sales', PAYLOAD({ note: 'x'.repeat(4001) }), 400, 'too long');
  await r('sales', PAYLOAD({ subject: 'x'.repeat(201) }), 400, 'too long');
  await r('sales', PAYLOAD({ lines: [{ kind: 'machine', description: 'x', unit: 1, price: 5 }] }), 400, '"price"');
  await r('sales', PAYLOAD({ cc: ['a@example.com', 'bad'] }), 400, 'cc[1]');
  const noKey = { ...env.RESEND_API_KEY };
  delete env.RESEND_API_KEY;
  await r('sales', PAYLOAD(), 503, 'not configured');
  env.RESEND_API_KEY = 're_fake_test_key';
  void noKey;
  assert.equal(await env.FLEET_KV.get('quote:seq'), seq, 'no refusal consumes a number');
  assert.equal(sent.length, sentN, 'and none sends');
});

await check('quote_view is never accepted from a phone; a sent quote cannot be undone', async () => {
  const v = await asJson(await call('POST', '/api/event', { role: 'owner', body: { action: 'quote_view', payload: { token: first.result.token, kind: 'viewed' } } }));
  assert.equal(v.status, 400); assert.equal(v.body.error, 'unknown action');
  const u = await asJson(await call('DELETE', `/api/event/${encodeURIComponent(first.id)}`, { role: 'sales' }));
  assert.equal(u.status, 403); assert.ok(u.body.error.includes('cannot be undone'));
  assert.ok(await env.FLEET_KV.get(`evt:${first.id}`), 'still there');
});

/* ======================================================== customer routes */

const qEvents = async () => (await Promise.all((await env.FLEET_KV.list({ prefix: 'evt:' })).keys.map((k) => env.FLEET_KV.get(k.name, 'json')))).filter((e) => e.action === 'quote_view');

await check('GET /q/<token>.pdf: the PDF inline as WSS-Quote-Q2001.pdf, Viewed stamped + counted, a quote_view event as actor customer', async () => {
  const t = first.result.token;
  const res = await call('GET', `/q/${t}.pdf`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'application/pdf');
  assert.equal(res.headers.get('Content-Disposition'), 'inline; filename="WSS-Quote-Q2001.pdf"');
  assert.equal(res.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(new TextDecoder().decode(new Uint8Array(await res.arrayBuffer()).slice(0, 5)), '%PDF-');
  let st = await env.FLEET_KV.get(`quoteview:${t}`, 'json');
  assert.equal(st.viewed_count, 1); assert.ok(st.viewed_at);
  await call('GET', `/q/${t}.pdf`);
  st = await env.FLEET_KV.get(`quoteview:${t}`, 'json');
  assert.equal(st.viewed_count, 2);
  const ev = (await qEvents()).filter((e) => e.payload.kind === 'viewed');
  assert.equal(ev.length, 2);
  assert.equal(ev[0].actor, 'customer'); assert.equal(ev[0].role, 'customer');
  assert.ok(ev.some((e) => e.payload.at === st.viewed_at), 'C: the event carries the stamp’s own instant — the engine writes what the overlay showed');
  assert.deepEqual([ev[0].payload.lead, ev[0].payload.number, ev[0].payload.token], ['L1034', 'Q2001', t]);
  assert.deepEqual(ev.map((e) => e.payload.viewed_count).sort(), [1, 2], 'each view carries its running count (same-ms events may list in either order — the engine takes the max)');
  // HEAD (a link scanner) and a crew read (?t=) serve without stamping.
  assert.equal((await call('HEAD', `/q/${t}.pdf`)).status, 200);
  assert.equal((await call('GET', `/q/${t}.pdf?t=${TOK.sales}`)).status, 200);
  assert.equal((await env.FLEET_KV.get(`quoteview:${t}`, 'json')).viewed_count, 2, 'neither counts as the customer looking');
  assert.equal((await call('GET', `/q/${'0'.repeat(32)}.pdf`)).status, 404);
  assert.equal(await (await call('GET', '/q/nope.pdf')).text(), 'not found', 'plain text, not JSON');
});

await check('GET /q/<token>/o.gif: a 1×1 GIF, Opened stamped once, one event', async () => {
  const t = first.result.token;
  const res = await call('GET', `/q/${t}/o.gif`);
  assert.equal(res.status, 200); assert.equal(res.headers.get('Content-Type'), 'image/gif');
  const b = new Uint8Array(await res.arrayBuffer());
  assert.equal(new TextDecoder().decode(b.slice(0, 6)), 'GIF89a');
  await call('GET', `/q/${t}/o.gif`);
  assert.ok((await env.FLEET_KV.get(`quoteview:${t}`, 'json')).opened_at);
  assert.equal((await qEvents()).filter((e) => e.payload.kind === 'opened').length, 1, 'first open only');
});

await check('GET /api/data: the live overlay shows Viewed before the engine runs; service sees the quote figures (2026-11-30), never a commission', async () => {
  // The engine has applied Q2001: the snapshot carries it (SENT, no views yet).
  const snap = SNAP();
  const q = { number: 'Q2001', sent: '2026-10-08', by: 'Kevin', to: 'pat@example.com', total: 6052.54, status: 'SENT', viewed_count: 0, viewed_at: null, pdf: first.result.pdf, expires: first.result.expires };
  snap.leads[0].quote = q; snap.leads[0].quotes = [q];
  await env.FLEET_KV.put('snapshot', JSON.stringify(snap));
  const own = await asJson(await call('GET', '/api/data', { role: 'owner' }));
  const L = own.body.snapshot.leads[0];
  assert.equal(L.quote.status, 'VIEWED'); assert.equal(L.quote.viewed_count, 2); assert.ok(L.quote.opened_at);
  assert.equal(L.quotes[0].viewed_count, 2, 'history rows too');
  assert.equal(L.quote.total, 6052.54, 'owner keeps the money');
  assert.ok(!own.body.pending.some((e) => e.action === 'quote_view'), 'customer views never badge as pending');
  assert.ok(own.body.pending.some((e) => e.action === 'quote_send' && e.payload.lines), 'owner sees the pending send whole');
  const svc = await call('GET', '/api/data', { role: 'service' });
  const raw = await svc.text();
  const body = JSON.parse(raw);
  const S = body.snapshot.leads[0];
  assert.equal(S.quote.total, 6052.54, 'quote.total reaches service (Matt: every figure but commissions)');
  assert.equal(S.quotes[0].total, 6052.54, 'quotes[].total too');
  assert.equal(S.value, 5000, 'the lead value too');
  assert.ok(!('potential_commission' in S), 'the commission does not');
  assert.equal(S.quote.status, 'VIEWED', 'the chip still reads');
  const ps = body.pending.filter((e) => e.action === 'quote_send');
  assert.ok(ps.length && ps.every((e) => Array.isArray(e.payload.lines) && typeof e.result.total === 'number' && e.result.number), 'a pending quote_send rides whole');
  assert.ok(!raw.includes('commission'), 'no commission key, rate or list anywhere in the bytes');
});

await check('rate limit: 30/min/IP on the customer routes', async () => {
  const t = first.result.token;
  const hdr = { 'CF-Connecting-IP': '203.0.113.9' };
  let last;
  for (let i = 0; i < 31; i++) last = await call('GET', `/q/${t}/o.gif`, { headers: hdr });
  assert.equal(last.status, 429);
  assert.equal((await call('GET', `/q/${t}/o.gif`, { headers: { 'CF-Connecting-IP': '203.0.113.10' } })).status, 200, 'per IP');
});

/* ================================================================ webhook */

async function signed(body, { id = `msg_${Math.random().toString(36).slice(2)}`, ts = Math.floor(Date.now() / 1000), secret = WEBHOOK_SECRET } = {}) {
  const key = await crypto.subtle.importKey('raw', Buffer.from(secret.slice(6), 'base64'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${body}`))).toString('base64');
  return { 'svix-id': id, 'svix-timestamp': String(ts), 'svix-signature': `v1,${sig}`, 'Content-Type': 'application/json' };
}

await check('Resend webhook: Svix-verified; delivered / bounced stamp the quote and mint quote_view; unmatched or duplicate is a quiet 200', async () => {
  const t = first.result.token;
  const deliv = JSON.stringify({ type: 'email.delivered', created_at: '2026-10-08T15:43:00.000Z', data: { email_id: 'fake-resend-1', tags: { quote: 'Q2001' } } });
  assert.equal((await call('POST', '/api/resend/webhook', { body: deliv, headers: { 'Content-Type': 'application/json' } })).status, 401, 'unsigned');
  const forged = await signed(deliv, { secret: 'whsec_' + Buffer.from('wrong').toString('base64') });
  assert.equal((await call('POST', '/api/resend/webhook', { body: deliv, headers: forged })).status, 401, 'wrong key');
  const stale = await signed(deliv, { ts: Math.floor(Date.now() / 1000) - 3600 });
  assert.equal((await call('POST', '/api/resend/webhook', { body: deliv, headers: stale })).status, 401, 'replayed an hour later');
  const h = await signed(deliv, { id: 'msg_fixed_1' });
  const ok = await asJson(await call('POST', '/api/resend/webhook', { body: deliv, headers: h }));
  assert.equal(ok.status, 200); assert.equal(ok.body.kind, 'delivered');
  assert.equal((await env.FLEET_KV.get(`quoteview:${t}`, 'json')).delivered_at, '2026-10-08T15:43:00.000Z');
  const dup = await asJson(await call('POST', '/api/resend/webhook', { body: deliv, headers: h }));
  assert.equal(dup.body.duplicate, true, 'a Resend retry is not a second event');
  assert.equal((await qEvents()).filter((e) => e.payload.kind === 'delivered').length, 1);
  // Bounced — matched by the email id alone (array-form tags / no tags at all).
  const t2 = await env.FLEET_KV.get('quotenum:Q2002');
  const bounce = JSON.stringify({ type: 'email.bounced', created_at: '2026-10-08T15:44:00.000Z', data: { email_id: 'fake-resend-2', bounce: { message: 'mailbox does not exist' } } });
  const b = await asJson(await call('POST', '/api/resend/webhook', { body: bounce, headers: await signed(bounce) }));
  assert.equal(b.body.quote, 'Q2002');
  const bs = await env.FLEET_KV.get(`quoteview:${t2}`, 'json');
  assert.equal(bs.bounce_reason, 'mailbox does not exist');
  const be = (await qEvents()).find((e) => e.payload.kind === 'bounced');
  assert.equal(be.payload.reason, 'mailbox does not exist'); assert.equal(be.actor, 'customer');
  // D148 — one event per recipient: the sender's Bcc copy is not the customer's delivery.
  const r2 = await env.FLEET_KV.get(`quote:${t2}`, 'json');
  assert.notEqual(String(r2.mailbox).toLowerCase(), String(r2.to).toLowerCase());
  const bccDeliv = JSON.stringify({ type: 'email.delivered', created_at: '2026-10-08T15:45:00.000Z', data: { email_id: 'fake-resend-2', to: [r2.mailbox] } });
  const bc = await asJson(await call('POST', '/api/resend/webhook', { body: bccDeliv, headers: await signed(bccDeliv) }));
  assert.equal(bc.status, 200); assert.equal(bc.body.ignored, 'not the customer');
  assert.equal((await env.FLEET_KV.get(`quoteview:${t2}`, 'json')).delivered_at, undefined, 'the Bcc copy stamps nothing');
  assert.equal((await qEvents()).filter((e) => e.payload.kind === 'delivered').length, 1, 'and mints no event');
  const custDeliv = JSON.stringify({ type: 'email.delivered', created_at: '2026-10-08T15:46:00.000Z', data: { email_id: 'fake-resend-1', to: [String((await env.FLEET_KV.get(`quote:${t}`, 'json')).to).toUpperCase()] } });
  assert.equal((await asJson(await call('POST', '/api/resend/webhook', { body: custDeliv, headers: await signed(custDeliv) }))).body.kind, 'delivered', 'the customer, any letter case, counts');
  const other = JSON.stringify({ type: 'email.delivered', data: { email_id: 'someone-elses-mail', tags: [{ name: 'quote', value: 'Q9999' }] } });
  const o = await asJson(await call('POST', '/api/resend/webhook', { body: other, headers: await signed(other) }));
  assert.equal(o.status, 200); assert.equal(o.body.ignored, 'not a quote');
  const opened = JSON.stringify({ type: 'email.opened', data: {} });
  assert.equal((await asJson(await call('POST', '/api/resend/webhook', { body: opened, headers: await signed(opened) }))).body.ignored, 'email.opened', 'Resend tracking stays off — ignored');
  const saved = env.RESEND_WEBHOOK_SECRET; delete env.RESEND_WEBHOOK_SECRET;
  assert.equal((await call('POST', '/api/resend/webhook', { body: deliv, headers: h })).status, 503, 'fail closed without a secret');
  env.RESEND_WEBHOOK_SECRET = saved;
});

await check('admin: the engine fetches a sent quote’s PDF by token; nobody else can', async () => {
  const t = first.result.token;
  const res = await call('GET', `/api/admin/quotepdf/${t}`, { admin: true });
  assert.equal(res.status, 200); assert.equal(res.headers.get('Content-Type'), 'application/pdf');
  assert.equal((await call('GET', `/api/admin/quotepdf/${t}`, { role: 'owner' })).status, 401);
  assert.equal((await call('GET', `/api/admin/quotepdf/${'f'.repeat(32)}`, { admin: true })).status, 404);
});

/* ================================================================ composer */

await check('composer: search is every-word substring over title + model + stock, brand chips narrow, top 20', () => {
  assert.deepEqual(searchMachines(CATALOG, 'x20 disk').map((m) => m.key), ['acme-x20-walk-behind-scrubber-20-disk']);
  assert.deepEqual(searchMachines(CATALOG, 'ZM-20').map((m) => m.key), ['zeta-micro-20-disk'], 'model');
  assert.deepEqual(searchMachines(CATALOG, 'x20-001').map((m) => m.key), ['acme-x20-walk-behind-scrubber-20-disk'], 'stock #');
  assert.equal(searchMachines(CATALOG, '', 'other').length, 3, '"other" = not Factory Cat / Kodiak / Tomcat');
  assert.equal(searchMachines(CATALOG, '', 'Kodiak').length, 0);
  const many = { machines: Array.from({ length: 30 }, (_, i) => ({ key: `m${i}`, title: `Scrubber ${i}`, manufacturer: 'Kodiak' })) };
  assert.equal(searchMachines(many, 'scrubber').length, 20);
});

await check('composer: option groups filtered to the machine’s deck (range + type), same-named groups merged', () => {
  const cat = { series: { S: { groups: [
    { name: 'Batteries', deck_min: null, deck_max: null, deck_type: null, items: [{ part: 'B1', description: 'b', list: 1 }] },
    { name: 'Squeegee', deck_min: 17, deck_max: 17, deck_type: null, items: [{ part: 'Q17', description: '31"', list: 0 }] },
    { name: 'Squeegee', deck_min: 20, deck_max: 24, deck_type: null, items: [{ part: 'Q20', description: '33"', list: 0 }] },
    { name: 'Brushes', deck_min: 20, deck_max: 20, deck_type: 'D', items: [{ part: 'BD', description: 'disk', list: 9 }] },
    { name: 'Brushes', deck_min: 20, deck_max: 20, deck_type: 'R', items: [{ part: 'BR', description: 'orbital', list: 9 }] },
    { name: 'Drivers', deck_min: null, deck_max: null, deck_type: 'D', items: [{ part: 'PD', description: 'pad driver', list: 5 }] },
  ] } } };
  const parts = (m) => groupsFor(cat, { series: 'S', ...m }).map((g) => `${g.name}:${g.items.map((i) => i.part).join('+')}`);
  assert.deepEqual(parts({ deck_in: 20, deck_type: 'D' }), ['Batteries:B1', 'Squeegee:Q20', 'Brushes:BD', 'Drivers:PD']);
  assert.deepEqual(parts({ deck_in: 17, deck_type: 'D' }), ['Batteries:B1', 'Squeegee:Q17', 'Drivers:PD']);
  assert.deepEqual(parts({ deck_in: 22, deck_type: 'R' }), ['Batteries:B1', 'Squeegee:Q20']);
  assert.deepEqual(parts({ deck_in: null, deck_type: null }), ['Batteries:B1'], 'no deck on the machine = only the groups that name none');
  assert.deepEqual(groupsFor(cat, { series: null }), []);
});

await check('composer: `fits` per-deck groups (one per fit, same name) merge back into one group with the generic rows', () => {
  // The engine's shape for an rps-options row with fits "26D;25C" — one group per deck, deck_min = deck_max.
  const cat = { series: { S: { groups: [
    { name: 'HEAVY DUTY', deck_min: 26, deck_max: 26, deck_type: 'D', items: [{ part: 'SD26', description: 'Side doors 26', list: 9 }] },
    { name: 'HEAVY DUTY', deck_min: 25, deck_max: 25, deck_type: 'C', items: [{ part: 'SD26', description: 'Side doors 26', list: 9 }] },
    { name: 'HEAVY DUTY', deck_min: 30, deck_max: 30, deck_type: 'D', items: [{ part: 'SD30', description: 'Side doors 30', list: 9 }] },
    { name: 'HEAVY DUTY', deck_min: null, deck_max: null, deck_type: null, items: [{ part: 'HD1', description: 'Bumper', list: 5 }] },
    { name: 'SQUEEGEE', deck_min: 26, deck_max: 26, deck_type: 'D', items: [{ part: 'Q37', description: '37"', list: 0 }] },
    { name: 'SQUEEGEE', deck_min: 30, deck_max: 30, deck_type: 'D', items: [{ part: 'Q41', description: '41"', list: 0 }] },
  ] } } };
  const parts = (m) => groupsFor(cat, { series: 'S', ...m }).map((g) => `${g.name}:${g.items.map((i) => i.part).join('+')}`);
  assert.deepEqual(parts({ deck_in: 26, deck_type: 'D' }), ['HEAVY DUTY:SD26+HD1', 'SQUEEGEE:Q37']);
  assert.deepEqual(parts({ deck_in: 25, deck_type: 'C' }), ['HEAVY DUTY:SD26+HD1']);
  assert.deepEqual(parts({ deck_in: 30, deck_type: 'D' }), ['HEAVY DUTY:SD30+HD1', 'SQUEEGEE:Q41']);
  assert.deepEqual(parts({ deck_in: 26, deck_type: 'R' }), ['HEAVY DUTY:HD1'], 'the fit carries the deck letter');
});

await check('composer: the note template, the money parser, and what stops Send', () => {
  const lead = { lead: 'L1034', customer: 'Acme Foods', contact: 'Pat Example', email: 'pat@example.com', machine: null, note: 'Need a 20" for the dock\nsecond line' };
  const n = noteTemplate(lead, 'Acme X20');
  assert.ok(n.startsWith('Hi Pat,\n\nThanks for reaching out about Acme X20. Here\'s the quote for Acme X20 for Acme Foods.'));
  assert.ok(n.includes('You asked about: "Need a 20" for the dock".') && n.endsWith('Happy to set up a demo — just reply or call me.'));
  assert.ok(noteTemplate({ customer: 'B' }).startsWith('Hi there,'));
  assert.equal(parseMoney('$5,433.50'), 5433.5); assert.equal(parseMoney(''), null); assert.ok(Number.isNaN(parseMoney('12.345'))); assert.ok(Number.isNaN(parseMoney('-1')));
  const d = newDraft(lead);
  assert.equal(d.to, 'pat@example.com');
  assert.equal(draftProblem(d), 'Pick a machine or a rental (or add a line) first.');
  const line = addMachine(d, CATALOG.machines[2], lead);
  assert.equal(line.unit, '', 'no list price → empty, Kevin types one');
  assert.equal(draftProblem(d), 'Put a price on No-List Machine.');
  line.unit = '1200';
  assert.equal(draftProblem(d), TAX_PICK_PROBLEM, 'D151 QT6: taxable with no chip picked (a lead with no site gets no offer)');
  pickTaxRate(d, NOT_CALCULATED);
  assert.equal(draftProblem(d), null);
  d.to = 'nope'; assert.ok(draftProblem(d).includes('email'));
  d.to = 'pat@example.com'; d.cc = 'a@example.com, bad'; assert.ok(draftProblem(d).includes('"bad"'));
  d.cc = ''; line.qty = '0'; assert.ok(draftProblem(d).includes('1–99'));
  line.qty = '1'; d.freight = 'lots'; assert.ok(draftProblem(d).includes('Freight'));
  d.freight = ''; const t = addText(d); assert.ok(draftProblem(d).includes('extra line'));
  removeLine(d, t.id); assert.equal(draftProblem(d), null);
});

await check('composer: the payload — catalog key + list price, ticked options, freight only when typed, the Q---- subject', () => {
  const lead = { lead: 'L1034', customer: 'Acme Foods', contact: 'Pat Example', email: 'pat@example.com' };
  const d = newDraft(lead);
  const line = addMachine(d, CATALOG.machines[0], lead);
  assert.ok(d.note.includes('Acme X20 Walk-Behind Scrubber'), 'an untouched note re-templates with the pick');
  toggleOption(d, line.id, CATALOG.series['X Series'].groups[0].items[0]);
  let p = draftPayload(d);
  assert.deepEqual(p.lines, [{ kind: 'machine', key: CATALOG.machines[0].key, description: CATALOG.machines[0].title, model: 'X20-PA', qty: 1, unit: 5433,
    options: [{ part: 'X-035', description: '130ah WET (2x)', unit: 54 }], list: 5433, discount: 0, listing: true }]);
  assert.equal(p.subject, `Wisconsin Scrub & Sweep — Quote ${NUMBER_PLACEHOLDER} · ${CATALOG.machines[0].title}`);
  assert.deepEqual(p.cc, []); assert.equal(p.tax, true); assert.equal(p.valid_days, 30);
  d.freight = '250'; d.cc = 'a@example.com; b@example.com';
  p = draftPayload(d);
  assert.deepEqual(p.lines.at(-1), { kind: 'freight', description: 'Freight', qty: 1, unit: 250 });
  assert.deepEqual(p.cc, ['a@example.com', 'b@example.com']);
  d.subject = 'My own subject'; assert.equal(subjectOf(d), 'My own subject');
  toggleOption(d, line.id, CATALOG.series['X Series'].groups[0].items[0]);
  assert.equal(draftPayload(d).lines[0].options.length, 0, 'a second tick unticks');
  const pi = previewInput(d, lead, { ...CATALOG, sender: { name: 'Kevin Example' } }, { today: '2026-10-08', expires: '2026-11-07' });
  assert.equal(pi.number, null); assert.equal(pi.pixel_url, null); assert.equal(pi.pdf_url, null);
});

await check('A (preview matches Send): the composer’s payload through the real Worker totals exactly what the preview showed', async () => {
  const lead = { lead: 'L1034', customer: 'Acme Foods', contact: 'Pat Example', email: 'pat@example.com' };
  const d = newDraft(lead);
  const line = addMachine(d, CATALOG.machines[0], lead);
  for (const it of [{ part: 'X-035', description: '130ah WET (2x)', list: 54 }, { part: 'X-020', description: '33" Squeegee', list: 0 }]) toggleOption(d, line.id, it);
  line.unit = '5,199.99';
  d.freight = '185.50';
  const preview = draftTotals(d);
  const r = await send('sales', draftPayload(d));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([r.body.result.subtotal, r.body.result.tax, r.body.result.total], [preview.subtotal, preview.tax, preview.total]);
  const mail = sent.at(-1).body;
  const { html } = renderQuoteEmail(previewInput(d, lead, CATALOG, { today: '2026-10-08', expires: '2026-11-07' }));
  assert.equal(preview.tax, 0);
  for (const fig of [fmtUsd(preview.subtotal), fmtUsd(preview.total), '(included)', 'Plus applicable WI sales tax']) {
    assert.ok(html.includes(fig) && mail.html.includes(fig), `${fig} in both the preview and the sent email`);
  }
  assert.ok(!mail.html.includes(NUMBER_PLACEHOLDER) && mail.subject.includes(r.body.result.number));
  assert.ok(isTracked({ pdf: r.body.result.pdf }) && quoteStateLong({ status: 'SENT', pdf: r.body.result.pdf }) === 'not viewed');
});

/* ======================================================= v1.1 follow-up */

const MLINE = (extra = {}) => ({ kind: 'machine', key: 'acme-x20-walk-behind-scrubber-20-disk', description: 'Acme X20 Walk-Behind Scrubber (20" Disk)', model: 'X20-PA',
  qty: 2, list: 5433, discount: 543, unit: 4890, note: 'Delivery included. Approx. lead time 15 business days.',
  options: [{ part: 'X-010', description: '115ah AGM (2x)', unit: 135 }, { part: 'X-020', description: '33" Squeegee', unit: 0 }], ...extra });

await check('v1.1 #1: Discount takes "543" or "10%", stores the amount, keeps MSRP − discount = unit both ways; a line note rides', () => {
  assert.equal(parseDiscount('543', 5433), 543); assert.equal(parseDiscount('10%', 5433), 543.3); assert.equal(parseDiscount('', 5433), null);
  assert.ok(Number.isNaN(parseDiscount('10%', null)), 'a percent needs an MSRP'); assert.ok(Number.isNaN(parseDiscount('lots', 5433)));
  const lead = { lead: 'L1034', customer: 'Acme Foods', contact: 'Pat Example', email: 'pat@example.com' };
  const d = newDraft(lead);
  const l = addMachine(d, CATALOG.machines[0], lead);
  l.discount = '10%'; assert.deepEqual(syncPrice(l, 'discount'), { field: 'unit', value: '4889.70' });
  l.unit = '4890'; assert.deepEqual(syncPrice(l, 'unit'), { field: 'discount', value: '543' }, 'editing unit back-computes the discount');
  l.note = 'Delivery included.';
  const p = draftPayload(d).lines[0];
  assert.equal(p.list, 5433); assert.equal(p.discount, 543); assert.equal(p.unit, 4890); assert.equal(p.note, 'Delivery included.');
  l.discount = '6000'; assert.ok(draftProblem(d).includes('more than its MSRP'));
  l.discount = 'x'; assert.ok(draftProblem(d).includes('543 or 10%'));
});

await check('v1.1 #2: the Worker takes list/discount/note, refuses list − discount ≠ unit (±0.01), and options multiply by qty', async () => {
  const r = await send('sales', PAYLOAD({ lines: [MLINE()] }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.result.subtotal, 10050, '(4890 + 135 + 0) × 2');
  assert.deepEqual([r.body.payload.lines[0].list, r.body.payload.lines[0].discount, r.body.payload.lines[0].note], [5433, 543, 'Delivery included. Approx. lead time 15 business days.']);
  assert.equal((await send('sales', PAYLOAD({ lines: [MLINE({ unit: 4890.01 })] }))).status, 201, 'a cent of rounding is fine');
  const bad = await send('sales', PAYLOAD({ lines: [MLINE({ unit: 4900 })] }));
  assert.equal(bad.status, 400); assert.ok(bad.body.error.includes("doesn't match unit"), bad.body.error);
  assert.equal((await send('sales', PAYLOAD({ lines: [MLINE({ key: undefined, list: undefined })] }))).status, 400, 'a discount needs its MSRP');
  assert.equal((await send('sales', PAYLOAD({ lines: [{ kind: 'text', description: 'x', unit: 1, discount: 1 }] }))).status, 400, 'discount is a machine-line key');
  assert.equal((await send('sales', PAYLOAD({ lines: [MLINE({ note: 'x'.repeat(301) })] }))).status, 400);
  const keyOnly = await send('sales', PAYLOAD({ lines: [{ kind: 'machine', key: 'acme-x20-walk-behind-scrubber-20-disk', discount: 433 }] }));
  assert.equal(keyOnly.status, 201, JSON.stringify(keyOnly.body));
  assert.deepEqual([keyOnly.body.payload.lines[0].list, keyOnly.body.payload.lines[0].unit], [5433, 5000], 'a key + discount fills MSRP and unit');
});

await check('v1.1 #3: email + PDF word it the Machinio way — MSRP, discount (only > 0), options (+$)/(included), per-unit Subtotal, the line note', async () => {
  const q = { number: 'Q2001', date: '2026-10-08', expires: '2026-11-07', lines: [MLINE(), MLINE({ discount: 0, unit: 5433, note: undefined })], tax: true, tax_rate: 0.055,
    sender: { name: 'Kevin Example', title: 'Territory Manager', mailbox: 'kevin@example.com', phone: '(555) 010-0001' }, business: CATALOG.business };
  const { html, text } = renderQuoteEmail(q);
  for (const w of ['#X20-PA (NEW)', '($5,433 MSRP)', 'Discount applied: −$543', 'Options:', 'X-010 115ah AGM (2x) (+$135)', 'X-020 33&quot; Squeegee (included)', 'Subtotal: $5,025', 'Delivery included. Approx. lead time 15 business days.']) {
    assert.ok(html.includes(w), `email: ${w}`);
  }
  assert.equal((html.match(/Discount applied/g) || []).length, 1, 'no discount line at $0');
  assert.ok(text.includes('Discount applied: −$543') && text.includes('Subtotal: $5,025'), 'the plain-text alternative words it the same');
  const { renderQuotePdf, winAnsi } = await import('../worker/quote-pdf.js');
  assert.equal(winAnsi('Discount applied: −$543'), 'Discount applied: –$543', 'the PDF font has no U+2212 — it must not print "?"');
  const bytes = await renderQuotePdf(q);
  assert.equal(new TextDecoder().decode(bytes.slice(0, 5)), '%PDF-');
  const b = lineBlocks(q.lines);
  assert.deepEqual([b[0].rate, b[0].amount], [502500, 1005000], 'rate = per-unit subtotal, amount = qty × it');
});

await check('v1.1 #4: the signature carries the title when there is one (Kevin), and skips it when empty (Matt)', async () => {
  assert.deepEqual(signatureLines({ name: 'Kevin Example', title: 'Territory Manager', phone: '(555) 010-0001', mailbox: 'kevin@example.com' }, CATALOG.business),
    ['Kevin Example', 'Territory Manager', 'Wisconsin Scrub & Sweep', '(555) 010-0001', 'kevin@example.com']);
  assert.deepEqual(signatureLines({ name: 'Matt Example', title: '', phone: '(555) 010-0002', mailbox: 'matt@example.com' }), ['Matt Example', 'Wisconsin Scrub & Sweep', '(555) 010-0002', 'matt@example.com']);
  await send('sales', PAYLOAD());
  assert.ok(sent.at(-1).body.html.includes('Territory Manager') && sent.at(-1).body.text.includes('Territory Manager'));
  await send('owner', PAYLOAD());
  assert.ok(!sent.at(-1).body.html.includes('Territory Manager'));
});

await check('v1.1 #5a: the stored event carries the subject AS SENT — the number, never "Q----"', async () => {
  const r = await send('sales', PAYLOAD());
  assert.ok(!r.body.payload.subject.includes(NUMBER_PLACEHOLDER) && r.body.payload.subject.includes(r.body.result.number), r.body.payload.subject);
  assert.equal(r.body.result.subject, r.body.payload.subject);
  const stored = await env.FLEET_KV.get(`evt:${r.body.id}`, 'json');
  assert.equal(stored.payload.subject, sent.at(-1).body.subject, 'event == the email that went');
});

await check('v1.1 #5b: the note names the picked machine once there is one, the lead’s machine before; an edited note is never rewritten', () => {
  const lead = { lead: 'L1034', customer: 'Acme Foods', contact: 'Pat Example', machine: 'a rider for the warehouse' };
  const d = newDraft(lead);
  assert.ok(d.note.includes('about a rider for the warehouse'), 'before a pick');
  const l = addMachine(d, CATALOG.machines[1], lead);
  assert.ok(d.note.includes('about Zeta Micro (20" Disk)') && !d.note.includes('rider'), d.note);
  removeLine(d, l.id, lead);
  assert.ok(d.note.includes('about a rider for the warehouse'), 'back to the lead machine when the pick goes');
  d.note = 'My own words'; d.noteTouched = true;
  addMachine(d, CATALOG.machines[0], lead);
  assert.equal(d.note, 'My own words');
});

/* ================================================= v1.1 layout pass (§3.3, §3.4, §6) */

/** The PDF's drawn text: inflate every content stream and decode pdf-lib's <hex> strings. */
async function pdfText(bytes) {
  const zlib = await import('node:zlib');
  const raw = Buffer.from(bytes).toString('latin1');
  let out = '';
  for (const m of raw.matchAll(/stream\r?\n([\s\S]*?)\nendstream/g)) {
    let body;
    try { body = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1'); } catch { body = m[1]; }
    for (const h of body.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) out += Buffer.from(h[1], 'hex').toString('latin1') + '\n';
  }
  return out;
}

await check('v1.1 layout: the §6 terms verbatim — WSS’s own Machinio footer text, the contact parts from the business block', () => {
  const t = quoteTerms(CATALOG.business);
  assert.deepEqual(t, [
    'Thank you for your business! We accept credit cards and ACH payments for most transactions. For account customers, checks can be mailed to Wisconsin Scrub & Sweep, 1 Fake St, Ixonia, WI 53036, within specified billing terms.',
    'Thank you for the opportunity to provide you with a quote! If you approve of this estimate, please respond directly to this email, and we will process your order. If you have any questions, please give us a call at (555) 010-0000 or email us: info@example.com',
    'Prices are valid through the date shown above and do not include sales tax unless shown. Photos may show optional equipment; the quote lines above list exactly what is included.',
    'The Wisconsin Scrub & Sweep Team',
  ]);
  assert.ok(!quoteTerms(CATALOG.business).join(' ').includes('FOB'), 'the v1.0 sentence is gone');
});

await check('v1.1 layout: the email leads with the banner (Pages origin, 600 px, alt text) and ends on the veteran-owned line', async () => {
  const r = await send('sales', PAYLOAD());
  assert.equal(r.status, 201);
  const html = sent.at(-1).body.html;
  assert.ok(/<img src="https:\/\/fleet\.wisconsinscrubandsweep\.com\/assets\/wss-banner-1200\.png" width="600" alt="Wisconsin Scrub &amp; Sweep"/.test(html), 'banner from the Pages origin');
  assert.ok(html.indexOf('wss-banner-1200.png') < html.indexOf('QUOTE <strong'), 'at the top');
  assert.ok(html.includes('A Local, Veteran-Owned Company') && sent.at(-1).body.text.includes('A Local, Veteran-Owned Company'));
  assert.ok(html.includes('Thank you for your business! We accept credit cards'), 'terms in the email');
  const prev = renderQuoteEmail(previewInput(newDraft({ lead: 'L1034', customer: 'A' }), { customer: 'A' }, CATALOG, {}));
  assert.ok(prev.html.includes('src="assets/wss-banner-1200.png"'), 'the preview loads the same banner off the page');
});

await check('v1.1 layout: the PDF — company block, QUOTE # / DATE / VALID THROUGH, ADDRESS + QUOTED BY, the band, terms, Accepted By/Date, footer', async () => {
  const { renderQuotePdf } = await import('../worker/quote-pdf.js');
  const biz = { ...CATALOG.business, url: 'https://example.com' };
  const q = { number: 'Q2001', date: '2026-10-08', expires: '2026-11-07', customer: 'Acme Foods', contact: 'Pat Example', to: 'pat@example.com',
    lines: [MLINE()], tax: true, tax_rate: 0.055, business: biz,
    sender: { name: 'Kevin Example', title: 'Territory Manager', mailbox: 'kevin@example.com', phone: '(555) 010-0001' } };
  const t = await pdfText(await renderQuotePdf(q));
  for (const w of ['Wisconsin Scrub & Sweep', '1 Fake St', 'Ixonia, WI 53036', '(555) 010-0000', 'info@example.com', 'https://example.com',
    'Quote', 'QUOTE #', 'Q2001', 'DATE', '10/08/2026', 'VALID THROUGH', '11/07/2026', 'ADDRESS', 'Acme Foods', 'QUOTED BY', 'Territory Manager',
    'DESCRIPTION', 'QTY', 'RATE', 'AMOUNT', '($5,433 MSRP)', 'Subtotal: $5,025', 'SUBTOTAL', 'Plus applicable WI sales tax', 'TOTAL',
    'Accepted By', 'Accepted Date', 'A Local, Veteran-Owned Company', 'The Wisconsin Scrub & Sweep Team']) {
    assert.ok(t.includes(w), `PDF draws "${w}"`);
  }
  assert.ok(!t.includes('FOB'), 'no v1.0 terms in the PDF');
  assert.ok(!/\bTAX\b/.test(t) && !/\d\.\d%/.test(t), 'D94: no TAX row and no rate on the PDF');
  const ex = await pdfText(await renderQuotePdf({ ...q, tax: false }));
  assert.ok(ex.includes('exempt certificate on file') && !ex.includes('Plus applicable'), 'exempt wording on the PDF');
});

/* ========================================================== v1.3 (D91) listing */

const IMG = 'https://www.example.com/img/machines/acme-x20-walk-behind-scrubber-20-disk/00.jpg';
const LOGO_JPEG = (await import('node:fs')).readFileSync(new URL('../worker/assets/wss-logo.jpeg', import.meta.url));
const SPECS = [['CLEANING PATH', '20"'], ['TANK SIZES', '12 GAL SOLUTION / 15 GAL RECOVERY'], ['PAD PRESSURE', '60 LBS'], ['RUN TIME', '2.5 HOURS'],
  ['SQUEEGEE', '33"'], ['WEIGHT', '260 LBS'], ['WARRANTY SEVENTH', '2 YEARS']].map(([k, v]) => ({ k, v }));
const DESC = 'The X20 is the simplest 20" scrubber Acme builds: one switch, one valve.\nIt fits through any door.\n\n- 20" disk deck, pad driver at 180 rpm\n- 12 gallon solution tank\n\nBuilt for daily cleaning in shops and schools.';
const CATALOG3 = { ...CATALOG, machines: CATALOG.machines.map((m, i) => (i === 0
  ? { ...m, image: IMG, url: 'https://www.example.com/listings/1472968-acme-x20', specs: SPECS, description: DESC }
  : { ...m, url: `https://www.example.com/listings/${m.key}`, specs: [{ k: 'CLEANING PATH', v: '20"' }], description: 'A machine.' })) };
const XKEY = CATALOG.machines[0].key;
const pageCount = async (bytes) => (await (await import('pdf-lib')).PDFDocument.load(bytes)).getPageCount();
const imageCount = (bytes) => (Buffer.from(bytes).toString('latin1').match(/\/Subtype\s*\/Image/g) || []).length;

await check('K: GET /api/catalog drops specs + description (url + image stay); GET /api/catalog/<key> returns the one machine whole; 401 / 403 / 404', async () => {
  assert.equal((await call('POST', '/api/admin/catalog', { admin: true, body: CATALOG3 })).status, 200);
  const raw = await (await call('GET', '/api/catalog', { role: 'sales' })).text();
  const list = JSON.parse(raw);
  assert.ok(list.machines.every((m) => !('specs' in m) && !('description' in m)), 'no heavy keys on the list');
  assert.equal(list.machines[0].image, IMG); assert.ok(list.machines[0].url.startsWith('https://'));
  assert.ok(!raw.includes('"specs"') && !raw.includes('PAD PRESSURE'));
  const one = await asJson(await call('GET', `/api/catalog/${XKEY}`, { role: 'owner' }));
  assert.equal(one.status, 200); assert.equal(one.body.specs.length, 7); assert.equal(one.body.description, DESC); assert.equal(one.body.image, IMG);
  assert.equal((await call('GET', `/api/catalog/${XKEY}`, { role: 'sales' })).status, 200);
  assert.equal((await call('GET', `/api/catalog/${XKEY}`)).status, 401, 'no token');
  assert.equal((await call('GET', `/api/catalog/${XKEY}`, { role: 'service' })).status, 403);
  assert.equal((await call('GET', `/api/catalog/${XKEY}`, { role: 'intake' })).status, 403);
  assert.equal((await call('GET', '/api/catalog/not-a-machine', { role: 'sales' })).status, 404);
  assert.equal((await call('GET', '/api/catalog/BAD%20KEY', { role: 'sales' })).status, 400);
  assert.equal((await call('POST', `/api/catalog/${XKEY}`, { role: 'sales', body: {} })).status, 405);
});

await check('listing on the payload: boolean or 400; stored as sent on a catalog machine line (absent = on); ignored on text/freight', async () => {
  IMAGES.set(IMG, { status: 200, type: 'image/jpeg', body: LOGO_JPEG });
  const bad = await send('sales', PAYLOAD({ lines: [{ kind: 'machine', key: XKEY, listing: 'yes' }] }));
  assert.equal(bad.status, 400); assert.ok(bad.body.error.includes('listing must be true or false'), bad.body.error);
  assert.equal((await send('sales', PAYLOAD({ lines: [{ kind: 'text', description: 'x', unit: 1, listing: 1 }] }))).status, 400, 'checked on any line');
  const r = await send('sales', PAYLOAD({ lines: [{ kind: 'machine', key: XKEY }, { kind: 'machine', key: 'zeta-micro-20-disk', listing: false }, { kind: 'text', description: 'Setup', unit: 1, listing: true }, { kind: 'machine', description: 'Special', unit: 5 }] }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(r.body.payload.lines.map((l) => l.listing), [true, false, undefined, undefined], 'on · off · text drops it · keyless machine has none');
  const rec = await env.FLEET_KV.get(`quote:${r.body.result.token}`, 'json');
  assert.deepEqual(rec.lines.map((l) => l.listing), [true, false, undefined, undefined], 'the quote JSON carries it too');
  const stored = await env.FLEET_KV.get(`evt:${r.body.id}`, 'json');
  assert.equal(stored.payload.lines[0].listing, true);
});

await check('J (email): one card per listing line under the line table — photo 180 px, title + #model, six specs, the first paragraph, Full listing →; then the PDF line', async () => {
  const before = sent.length;
  const r = await send('sales', PAYLOAD({ lines: [{ kind: 'machine', key: XKEY }, { kind: 'machine', key: 'zeta-micro-20-disk', listing: false }, { kind: 'text', description: 'Setup', unit: 1 }] }));
  assert.equal(r.status, 201);
  const { html, text } = sent[before].body;
  assert.ok(html.includes(`<img src="${IMG}" width="180" alt="Acme X20 Walk-Behind Scrubber (20&quot; Disk)"`), 'photo, 180 px, alt = title');
  assert.ok(html.indexOf('Full listing →') > html.indexOf('>Total<') && html.indexOf('Full listing →') < html.indexOf('View / download quote (PDF)'), 'right under the line table, above the button');
  assert.ok(html.includes('#X20-PA') && html.includes('CLEANING PATH:</span> 20&quot;') && html.includes('WEIGHT:'), 'title, model, specs');
  assert.ok(!html.includes('WARRANTY SEVENTH'), 'only the first six specs');
  assert.ok(html.includes('The X20 is the simplest 20&quot; scrubber Acme builds: one switch, one valve. It fits through any door.'), 'first paragraph, lines joined');
  assert.ok(!html.includes('pad driver at 180 rpm') && !html.includes('Built for daily'), 'stops at the blank line / bullet');
  assert.ok(html.includes('href="https://www.example.com/listings/1472968-acme-x20"'));
  assert.equal((html.match(/Full listing →/g) || []).length, 1, 'the listing:false line draws no card');
  assert.ok(html.includes('Full specifications and description are on the quote PDF.'));
  for (const w of ['Acme X20 Walk-Behind Scrubber (20" Disk)', '#X20-PA', '  TANK SIZES: 12 GAL SOLUTION / 15 GAL RECOVERY', 'https://www.example.com/listings/1472968-acme-x20']) assert.ok(text.includes(w), `text: ${w}`);
  assert.ok(!text.includes('WARRANTY SEVENTH'));
  assert.ok(!/machineryhost/i.test(html + text));
});

await check('J: listing off (or none in the catalog) → the email HTML is byte-identical to today’s; the preview draws the same card the send does', async () => {
  const sender = { name: 'Kevin Example', title: 'Territory Manager', mailbox: 'kevin@example.com', phone: '(555) 010-0001' };
  const base = { number: 'Q2001', date: '2026-10-08', expires: '2026-11-07', tax: true, tax_rate: 0.055, note: 'Hi', sender, business: CATALOG.business,
    pdf_url: 'https://w.example/q/a.pdf', pixel_url: 'https://w.example/q/a/o.gif' };
  const lines = [{ kind: 'machine', key: XKEY, description: 'Acme X20', model: 'X20-PA', qty: 1, unit: 5433, options: [] }];
  const today = renderQuoteEmail({ ...base, lines });
  const off = renderQuoteEmail({ ...base, lines: [{ ...lines[0], listing: false }], listings: { [XKEY]: CATALOG3.machines[0] } });
  assert.equal(off.html, today.html, 'off = byte-identical');
  assert.equal(off.text, today.text);
  assert.equal(renderQuoteEmail({ ...base, lines, listings: { [XKEY]: CATALOG.machines[0] } }).html, today.html, 'a pre-v1.3 record (nothing to show) draws nothing');
  const on = renderQuoteEmail({ ...base, lines: [{ ...lines[0], listing: true }], listings: { [XKEY]: CATALOG3.machines[0] } });
  assert.notEqual(on.html, today.html);
  assert.equal(quoteListings([{ kind: 'machine', key: XKEY }], { [XKEY]: { ...CATALOG3.machines[0], image: 'https://img.machineryhost.com/x.jpg' } })[0].image, null, 'never the Machinio CDN');
  assert.equal(leadParagraph('x'.repeat(400)).length, 321, '≤ 320 + …');
  // The composer: the switch defaults on, the payload carries it, the preview with the fetched record = the send's card.
  const lead = { lead: 'L1034', customer: 'Acme Foods', contact: 'Pat Example', email: 'pat@example.com' };
  const d = newDraft(lead);
  const ml = addMachine(d, CATALOG.machines[0], lead);
  addText(d);
  assert.equal(ml.listing, true);
  const pl = draftPayload(d).lines;
  assert.equal(pl[0].listing, true); assert.ok(!('listing' in pl[1]), 'a free-text line carries no listing');
  const prevOn = renderQuoteEmail(previewInput(d, lead, CATALOG, { today: '2026-10-08', expires: '2026-11-07', listings: { [XKEY]: CATALOG3.machines[0] } }));
  assert.ok(prevOn.html.includes('Full listing →') && prevOn.html.includes(`src="${IMG}"`), 'preview card from the full record');
  ml.listing = false;
  const prevOff = renderQuoteEmail(previewInput(d, lead, CATALOG, { today: '2026-10-08', expires: '2026-11-07', listings: { [XKEY]: CATALOG3.machines[0] } }));
  assert.ok(!prevOff.html.includes('Full listing →'));
  assert.equal(draftPayload(d).lines[0].listing, false);
  const { composerView } = await import('../docs/composer.js');
  ml.listing = true;
  const view = composerView(d, lead, { state: 'ready', data: CATALOG });
  assert.equal((view.match(/data-qc="listing"/g) || []).length, 1, 'the switch on the catalog machine line only, not the free-text line');
  assert.ok(/data-qc="listing"[^>]*checked/.test(view), 'default on');
});

await check('J (PDF): page 1 unchanged + one Equipment Details page per the listing line — photo, the full spec table, description, Full listing:', async () => {
  const { renderQuotePdf } = await import('../worker/quote-pdf.js');
  const q = { number: 'Q2001', date: '2026-10-08', expires: '2026-11-07', customer: 'Acme Foods', to: 'pat@example.com', tax: true, tax_rate: 0.055,
    business: CATALOG.business, sender: { name: 'Kevin Example' }, lines: [{ kind: 'machine', key: XKEY, description: 'Acme X20', model: 'X20-PA', qty: 1, unit: 5433, options: [] }] };
  const today = await renderQuotePdf(q);
  const listings = { [XKEY]: CATALOG3.machines[0] };
  const withL = await renderQuotePdf({ ...q, listings, photos: { [XKEY]: new Uint8Array(LOGO_JPEG) } });
  assert.equal(await pageCount(withL), (await pageCount(today)) + 1, 'one listing line → +1 page');
  assert.equal(imageCount(withL), imageCount(today) + 1, 'the photo embeds (the header strip reuses the mark)');
  const off = await renderQuotePdf({ ...q, lines: [{ ...q.lines[0], listing: false }], listings, photos: { [XKEY]: new Uint8Array(LOGO_JPEG) } });
  assert.equal(await pageCount(off), await pageCount(today), 'off → no extra page');
  assert.equal(await pdfText(off), await pdfText(today), 'off → the same drawn text as today');
  const tToday = await pdfText(today);
  const t = await pdfText(withL);
  assert.ok(t.startsWith(tToday), 'page 1 draws exactly what it drew before; the listing comes after');
  for (const w of ['Equipment Details', 'QUOTE # Q2001', 'Acme X20 Walk-Behind Scrubber (20" Disk)', '#X20-PA', 'CLEANING PATH', 'WARRANTY SEVENTH', '2 YEARS',
    '12 gallon solution tank', 'Built for daily cleaning in shops and schools.', 'Full listing: https://www.example.com/listings/1472968-acme-x20', 'A Local, Veteran-Owned Company']) {
    assert.ok(t.includes(w), `PDF draws "${w}"`);
  }
  // Blocks flow: eight long listing lines run to more pages, and nothing throws.
  const many = Array.from({ length: 8 }, () => ({ ...q.lines[0] }));
  const big = await renderQuotePdf({ ...q, lines: many, listings, photos: { [XKEY]: new Uint8Array(LOGO_JPEG) } });
  assert.ok((await pageCount(big)) >= 3);
  const garbage = await renderQuotePdf({ ...q, listings, photos: { [XKEY]: new Uint8Array([0xff, 0xd8, 0xff, 0, 1, 2]) } });
  assert.equal(imageCount(garbage), imageCount(today), 'a JPEG that will not embed → no photo, still a PDF');
});

await check('K: the image fetch fails (404 · not a JPEG · DNS · > 2 s) → the quote still sends, with no photo; machineryhost nowhere', async () => {
  const cases = [['404', { status: 404, type: 'text/plain', body: 'nope' }], ['png', { status: 200, type: 'image/png', body: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }], ['dns', 'throw'], ['slow', 'hang']];
  for (const [name, resp] of cases) {
    IMAGES.set(IMG, resp);
    const t0 = Date.now();
    const r = await send('sales', PAYLOAD({ lines: [{ kind: 'machine', key: XKEY }] }));
    assert.equal(r.status, 201, `${name}: ${JSON.stringify(r.body)}`);
    if (name === 'slow') assert.ok(Date.now() - t0 < 4000, 'the 2 s cap holds');
    const pdf = new Uint8Array(await env.FLEET_KV.get(`quotepdf:${r.body.result.token}`, 'arrayBuffer'));
    assert.equal(imageCount(pdf), 1, `${name}: the mark only, no photo`);
    assert.ok((await pdfText(pdf)).includes('Equipment Details'), `${name}: the page still comes`);
  }
  IMAGES.set(IMG, { status: 200, type: 'image/jpeg', body: LOGO_JPEG });
  const ok = await send('sales', PAYLOAD({ lines: [{ kind: 'machine', key: XKEY }] }));
  const pdf = new Uint8Array(await env.FLEET_KV.get(`quotepdf:${ok.body.result.token}`, 'arrayBuffer'));
  assert.equal(imageCount(pdf), 2, 'a good JPEG embeds');
  const hits = imageHits.length;
  await send('sales', PAYLOAD({ lines: [{ kind: 'machine', key: XKEY, listing: false }] }));
  assert.equal(imageHits.length, hits, 'listing off → no fetch at all');
  // A Machinio CDN image in the catalog is never fetched or drawn.
  await call('POST', '/api/admin/catalog', { admin: true, body: { ...CATALOG3, machines: [{ ...CATALOG3.machines[0], image: 'https://img.machineryhost.com/x/00.jpg' }, ...CATALOG3.machines.slice(1)] } });
  const mh = await send('sales', PAYLOAD({ lines: [{ kind: 'machine', key: XKEY }] }));
  assert.equal(mh.status, 201);
  const mail = sent.at(-1).body;
  const mpdf = new Uint8Array(await env.FLEET_KV.get(`quotepdf:${mh.body.result.token}`, 'arrayBuffer'));
  assert.ok(!/machineryhost/i.test(mail.html + mail.text + (await pdfText(mpdf))), 'machineryhost nowhere');
  assert.equal(imageHits.length, hits, 'and never fetched');
  await call('POST', '/api/admin/catalog', { admin: true, body: CATALOG });
});

/* ============================================================ D100 — rental quotes */

const RCAT = {
  ...CATALOG,
  rentals: [
    { key: 'large-rider-rental', title: 'Large Rider Floor Scrubber Rental', manufacturer: 'Acme', model: 'XR-40D', stock: 'XR-40D', category: 'Floor Scrubber Rental', rate_class: 'Large Rider Scrubber',
      rates: { day: 490, weekend: 735, week: 1550, month: 3250, lt6: 2440, lt12: 1625 }, image: null, url: 'https://example.com/listings/3622552-large-rider-floor-scrubber-rental',
      specs: [{ k: 'CLEANING PATH', v: '40"' }, { k: 'TANK SIZES', v: '55 GAL' }], description: 'Our biggest rental — a 40" rider for big open floors.\n\n- 40" disk deck\n- 36V' },
    { key: 'mid-rider-rental', title: 'Mid-Size Rider Floor Scrubber Rental', manufacturer: 'Acme', model: 'GTR-34D', stock: 'GTR-34D', category: 'Floor Scrubber Rental', rate_class: 'Mid-Size Rider Scrubber',
      rates: { day: 400, weekend: 600, week: 1350, month: 2900, lt6: 2175, lt12: 1450 }, image: null, url: null, specs: [], description: null },
    { key: 'no-rate-rental', title: 'Mystery Rental', manufacturer: 'Acme', model: 'M', stock: null, category: 'Rental', rate_class: null,
      rates: { day: null, weekend: null, week: null, month: null, lt6: null, lt12: null }, image: null, url: null, specs: [], description: null },
  ],
  delivery: { zones: [
    { zone: 'Local', minutes: 20, delivery: 75, pickup: 75, short_delivery: 90, short_pickup: 90 },
    { zone: 'Mid-Range', minutes: 45, delivery: 125, pickup: 125, short_delivery: 150, short_pickup: 150 } ],
    cities: { oconomowoc: 'Local', ixonia: 'Local', waukesha: 'Mid-Range', milwaukee: 'Mid-Range' }, surcharge: 0.2, max_minutes: 90 },
  fees: [{ description: 'Tank Disposal / Excessive Cleaning Fee', amount: 250 }],
  addons: [
    { stock: 'ASFP0001', description: 'Auto-Scrub Detergent Fast Packs - For Floor Scrubbers', list: 58, group: 'Cleaning Solution' },
    { stock: 'FLRPDS020', description: 'Floor Pads, 20" Red - Case of 5 pads', list: 44.2, group: 'Floor Pads' },
  ],
};
const RLEAD = { lead: 'L1034', customer: 'Acme Foods', contact: 'Katherine Example', email: 'kat@example.com', site: 'Ocon', interest: 'RENTAL', machine: 'something for metal gunk' };

await check('D100 composer: rentals search with the machines (Rentals chip narrows), pick → a week line at the matrix rate, zone auto from the lead’s city', () => {
  const hits = searchMachines(RCAT, 'rider');
  assert.deepEqual(hits.map((h) => [h.key, !!h.rental]), [['large-rider-rental', true], ['mid-rider-rental', true]], 'rentals surface on a plain search');
  assert.ok(searchMachines(RCAT, 'x20').some((h) => h.key === 'acme-x20-walk-behind-scrubber-20-disk'), 'machines still do');
  assert.ok(searchMachines(RCAT, '', 'Rentals').every((h) => h.rental) && searchMachines(RCAT, '', 'Rentals').length === 3, 'the Rentals chip');
  assert.ok(searchMachines(RCAT, 'rider', 'Acme').every((h) => !h.rental), 'a brand chip is machines only');
  assert.equal(zoneForCity(RCAT, 'Ocon'), 'Local', 'prefix of a listed city'); assert.equal(zoneForCity(RCAT, 'Milwaukee, WI'), 'Mid-Range'); assert.equal(zoneForCity(RCAT, 'Mars'), null); assert.equal(zoneForCity(RCAT, 'Oc'), null, 'two letters is a guess, not a match');
  const d = newDraft(RLEAD);
  pickTaxRate(d, NOT_CALCULATED);   // D151: "Ocon" names no city on the tax lists and no state — no offer, so pick
  assert.ok(d.note.includes('renting something for metal gunk') && !d.note.includes('demo'), 'a RENTAL lead gets the rental note from the start');
  const r = RCAT.rentals[0];
  const line = addRental(d, r, RLEAD, RCAT);
  assert.equal(line.kind, 'rental'); assert.equal(line.term, 'week'); assert.equal(line.unit, '1550'); assert.equal(line.qty, '1'); assert.equal(line.listing, true);
  assert.equal(d.zone, 'Local'); assert.equal(d.delivery, '75'); assert.equal(d.pickup, '75', 'week → standard figures');
  assert.ok(d.note.includes('renting Large Rider Floor Scrubber Rental'), d.note);
  setTerm(d, line.id, 'day', RCAT);
  assert.equal(line.unit, '490'); assert.equal(d.delivery, '90'); assert.equal(d.pickup, '90', 'a day line → the short-term figures');
  d.delivery = '100'; d.deliveryTouched = true;
  setTerm(d, line.id, 'month', RCAT);
  assert.equal(line.unit, '3250'); assert.equal(d.delivery, '100', 'a typed-over figure stays'); assert.equal(d.pickup, '75', 'the untouched one follows the term');
  const nr = addRental(d, RCAT.rentals[2], RLEAD, RCAT);
  assert.equal(nr.unit, '', 'no matrix rate → Kevin types one');
  assert.ok(draftProblem(d).startsWith('Put a price on Mystery Rental'));
  removeLine(d, nr.id, RLEAD, RCAT);
  assert.equal(draftProblem(d), null);
  const html = resultsHtml({ ...d, query: 'rider', brand: null }, RCAT);
  assert.ok(html.includes('data-qc="pick-rental"') && html.includes('$1,550.00/week') && html.includes('>rental<'), 'the hit says rental and shows the week rate');
});

await check('D100 composer: add-ons search the supplies list; self-pickup zeroes delivery + pick-up; the payload — rental line (term, rate, listing), Delivery/Pick-up text lines with the zone + surcharge note, addon line with stock', () => {
  assert.deepEqual(searchAddons(RCAT, 'pads 20').map((a) => a.stock), ['FLRPDS020']);
  assert.deepEqual(searchAddons(RCAT, '').map((a) => a.stock), [], 'nothing typed, nothing listed');
  assert.ok(addonResultsHtml({ addonQuery: 'fast' }, RCAT).includes('data-qc="pick-addon"'));
  const d = newDraft(RLEAD);
  pickTaxRate(d, NOT_CALCULATED);   // D151: no offer from "Ocon"
  const xr = addRental(d, RCAT.rentals[0], RLEAD, RCAT);
  setTerm(d, xr.id, 'day', RCAT);
  const gtr = addRental(d, RCAT.rentals[1], RLEAD, RCAT);
  setTerm(d, gtr.id, 'day', RCAT);
  gtr.listing = false;
  const a = addAddon(d, RCAT.addons[0]);
  a.qty = '2';
  assert.ok(deliveryHtml(d, RCAT).includes('20% short-term surcharge'));
  let p = draftPayload(d);
  assert.deepEqual(p.lines, [
    { kind: 'rental', key: 'large-rider-rental', description: 'Large Rider Floor Scrubber Rental', model: 'XR-40D', term: 'day', qty: 1, unit: 490, list: 490, listing: true },
    { kind: 'rental', key: 'mid-rider-rental', description: 'Mid-Size Rider Floor Scrubber Rental', model: 'GTR-34D', term: 'day', qty: 1, unit: 400, list: 400, listing: false },
    { kind: 'addon', description: 'Auto-Scrub Detergent Fast Packs - For Floor Scrubbers', qty: 2, unit: 58, stock: 'ASFP0001' },
    { kind: 'text', description: 'Delivery (Local zone)', qty: 1, unit: 90, note: 'Includes the 20% short-term surcharge.' },
    { kind: 'text', description: 'Pick-up (Local zone)', qty: 1, unit: 90, note: 'Includes the 20% short-term surcharge.' },
  ]);
  assert.equal(draftTotals(d).subtotal, 490 + 400 + 116 + 90 + 90, 'Katherine’s two-day idea, priced properly');
  setSelfPickup(d, true, RCAT);
  assert.equal(d.delivery, ''); assert.equal(d.pickup, '');
  p = draftPayload(d);
  assert.ok(!p.lines.some((l) => /^(Delivery|Pick-up)/.test(l.description)), 'self-pickup: no delivery, no pick-up line');
  assert.ok(deliveryHtml(d, RCAT).includes('disabled'));
  setSelfPickup(d, false, RCAT);
  assert.equal(d.delivery, '90', 'off again → the zone refills');
  d.delivery = 'abc';
  assert.ok(draftProblem(d).startsWith('Delivery is a dollar amount'));
  d.delivery = '';
  assert.equal(draftProblem(d), null, 'an empty delivery is simply no line');
  assert.ok(!draftPayload(d).lines.some((l) => l.description.startsWith('Delivery')));
  // the preview carries the matrix rates so "Other terms available" draws the way the send will
  const pv = previewInput(d, RLEAD, RCAT, { today: '2026-10-15', expires: '2026-11-14', me: { name: 'Kevin' } });
  assert.deepEqual(pv.lines[0].matrix, RCAT.rentals[0].rates);
  assert.ok(hasRental(pv.lines));
  const { html, text } = renderQuoteEmail(pv);
  assert.ok(html.includes('Other terms available: $735/weekend · $1,550/week · $3,250/month · $2,440/6-mo · $1,625/12-mo'), 'matrix rule 10');
  assert.ok(html.includes(RENTAL_NOTES_HEAD) && RENTAL_NOTES.every((n) => html.includes(n.replace(/&/g, '&amp;').replace(/"/g, '&quot;'))), 'the standing notes');
  assert.ok(text.includes(`  - ${RENTAL_NOTES[0]}`));
  const mOnly = renderQuoteEmail({ ...pv, lines: [LINES[0]] });
  assert.ok(!mOnly.html.includes(RENTAL_NOTES_HEAD), 'a machine quote carries no rental notes — byte for byte the D94 email');
});

await check('D100 Worker: a rental line fills title / model / matrix rate by key, stores term + list + matrix + listing; a wrong rate, a bad term, stock off an addon, term on a machine → 400; the email + PDF carry the rental block', async () => {
  const okc = await asJson(await call('POST', '/api/admin/catalog', { admin: true, body: RCAT }));
  assert.equal(okc.status, 200); assert.equal(okc.body.rentals, 3); assert.equal(okc.body.addons, 2);
  const got = await asJson(await call('GET', '/api/catalog', { role: 'sales' }));
  assert.equal(got.body.rentals.length, 3);
  assert.ok(!('specs' in got.body.rentals[0]) && !('description' in got.body.rentals[0]) && got.body.rentals[0].rates.day === 490, 'K: light copy, rates kept');
  assert.deepEqual(got.body.delivery.zones.map((z) => z.zone), ['Local', 'Mid-Range']);
  const one = await asJson(await call('GET', '/api/catalog/large-rider-rental', { role: 'sales' }));
  assert.equal(one.status, 200); assert.equal(one.body.specs.length, 2, 'a rental by key, whole');
  const lines = [
    { kind: 'rental', key: 'large-rider-rental', term: 'day', listing: true },
    { kind: 'rental', key: 'mid-rider-rental', term: 'day', qty: 1, unit: 400, list: 400, listing: false, note: 'Day two' },
    { kind: 'addon', stock: 'ASFP0001', qty: 2 },
    { kind: 'addon', description: 'Pad kit', unit: 45 },
    { kind: 'text', description: 'Delivery (Local zone)', qty: 1, unit: 90, note: 'Includes the 20% short-term surcharge.' },
    { kind: 'text', description: 'Pick-up (Local zone)', qty: 1, unit: 90, note: 'Includes the 20% short-term surcharge.' },
  ];
  const r = await send('sales', PAYLOAD({ lines, subject: `Wisconsin Scrub & Sweep — Quote ${NUMBER_PLACEHOLDER} · Large Rider Floor Scrubber Rental` }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const ev = r.body;
  assert.deepEqual(ev.payload.lines[0], { kind: 'rental', key: 'large-rider-rental', description: 'Large Rider Floor Scrubber Rental', model: 'XR-40D', term: 'day', qty: 1, unit: 490, list: 490,
    matrix: { day: 490, weekend: 735, week: 1550, month: 3250, lt6: 2440, lt12: 1625 }, listing: true });
  assert.equal(ev.payload.lines[1].listing, false); assert.equal(ev.payload.lines[1].note, 'Day two');
  assert.deepEqual(ev.payload.lines[2], { kind: 'addon', stock: 'ASFP0001', description: 'Auto-Scrub Detergent Fast Packs - For Floor Scrubbers', qty: 2, unit: 58 });
  assert.deepEqual(ev.payload.lines[3], { kind: 'addon', description: 'Pad kit', qty: 1, unit: 45 });
  assert.equal(ev.result.subtotal, 490 + 400 + 116 + 45 + 90 + 90);
  const mail = sent.at(-1).body;
  assert.ok(mail.html.includes('#XR-40D (RENTAL)') && mail.html.includes('Rental rate: $490 per day') && mail.html.includes('Other terms available: $735/weekend'));
  assert.ok(mail.html.includes(RENTAL_NOTES_HEAD) && mail.html.includes('Full listing →'), 'notes + the XR listing card (GTR’s is off)');
  assert.equal((mail.html.match(/Full listing →/g) || []).length, 1);
  const pdf = new Uint8Array(await env.FLEET_KV.get(`quotepdf:${ev.result.token}`, 'arrayBuffer'));
  const t = await pdfText(pdf);
  assert.ok(t.includes('Rental terms') && t.includes('Equipment Details') && t.includes('Rental rate: $490 per day'), t.slice(0, 400));
  assert.ok(t.includes('28 days (20 working days + 8 weekend days)'), 'matrix rule 11 on paper');
  // a changed unit shows the matrix rate as "list"
  const r2 = await send('sales', PAYLOAD({ subject: null, lines: [{ kind: 'rental', key: 'large-rider-rental', term: 'week', unit: 1400 }] }));
  assert.equal(r2.status, 201); assert.equal(r2.body.payload.lines[0].list, 1550); assert.ok(sent.at(-1).body.html.includes('Rental rate: $1,400 per week (list $1,550)'));
  assert.ok(sent.at(-1).body.subject.includes('Large Rider Floor Scrubber Rental'), 'a rental titles the subject');
  // refusals
  const bad = async (ls, why) => { const x = await send('sales', PAYLOAD({ lines: ls })); assert.equal(x.status, 400, why); assert.ok(x.body.error, why); return x.body.error; };
  assert.ok((await bad([{ kind: 'rental', key: 'large-rider-rental', term: 'fortnight' }], 'term enum')).includes('term must be one of'));
  assert.ok((await bad([{ kind: 'rental', key: 'large-rider-rental', term: 'day', list: 450 }], 'list ≠ matrix')).includes("isn't the matrix day rate"));
  assert.ok((await bad([{ kind: 'rental', key: 'large-rider-rental', term: 'day', rate: 490 }], 'rate is a D65 money key')).includes('D65'));
  assert.ok((await bad([{ kind: 'rental', key: 'large-rider-rental', term: 'day', discount: 10 }], 'discount on a rental')).includes('rides only on a machine line'));
  assert.ok((await bad([{ kind: 'rental', key: 'no-rate-rental', term: 'day' }], 'no matrix rate, no unit')).includes('type one'));
  assert.ok((await bad([{ kind: 'rental', key: 'ghost-rental', term: 'day' }], 'unknown key')).includes('not in the rental catalog'));
  assert.ok((await bad([{ kind: 'machine', key: 'acme-x20-walk-behind-scrubber-20-disk', term: 'day' }], 'term on a machine')).includes('rides only on a rental line'));
  assert.ok((await bad([{ kind: 'text', description: 'x', unit: 1, stock: 'A' }], 'stock on text')).includes('rides only on an addon line'));
  assert.ok((await bad([{ kind: 'rental', key: 'large-rider-rental', term: 'day', options: [] }], 'options on a rental')).includes('options ride only on a machine line'));
  const ok3 = await send('sales', PAYLOAD({ lines: [{ kind: 'rental', key: 'no-rate-rental', term: 'day', unit: 300 }] }));
  assert.equal(ok3.status, 201, 'no matrix rate + a typed unit is fine'); assert.ok(!('list' in ok3.body.payload.lines[0]) && !('matrix' in ok3.body.payload.lines[0]));
  await call('POST', '/api/admin/catalog', { admin: true, body: CATALOG });
});

/* ============================================================ D135 — the PM-plan chips (PM5, Acceptance 12) */

// INVENTED prices — the engine builds these two rows from the vault's Service-Rate-Matrix; the page holds no price.
const PMW = 'Basic Preventive Maintenance Plan (Annual) - <Brand> <Model>. Includes 3 on-site PM inspections per year with minor adjustments. '
  + 'Non-warrantable parts and labor quoted separately; return site visits billed at 50% of the standard rate.';
const PMCAT = { ...RCAT, addons: [...RCAT.addons,
  { stock: 'PM-WB', description: PMW, list: 612, group: 'PM Plan' }, { stock: 'PM-RIDER', description: PMW, list: 1087.5, group: 'PM Plan' }] };
const PMLEAD = { lead: 'L1034', customer: 'Acme Foods', contact: 'Pat Example', email: 'pat@example.com', site: 'Ixonia', interest: 'SALE-NEW' };
const view = (d, cat) => composerView(d, PMLEAD, { state: 'ready', data: cat });

await check('D135 composer: PM chips only with a machine line AND a PM-* add-on; a tap adds one add-on line (the stock, the machine\'s qty, brand + model in the wording) right under it; that line\'s chip is gone, the line is ordinary after', () => {
  const d = newDraft(PMLEAD);
  assert.ok(!view(d, PMCAT).includes('data-qc="pm"'), 'no machine line → no chip');
  const r = addRental(d, PMCAT.rentals[0], PMLEAD, PMCAT);
  assert.deepEqual(pmChips(d, PMCAT, r), [], 'a rental line takes no PM chip');
  assert.ok(!view(d, PMCAT).includes('data-qc="pm"'));
  removeLine(d, r.id, PMLEAD, PMCAT);
  const m = addMachine(d, PMCAT.machines[0], PMLEAD);
  m.qty = '3';
  assert.deepEqual(pmChips(d, RCAT, m), [], 'no PM-* add-on in the catalog → no chip');
  assert.ok(!view(d, RCAT).includes('data-qc="pm"') && !view(d, CATALOG).includes('data-qc="pm"'), 'an older catalog draws none');
  assert.deepEqual(pmAddons(PMCAT).map((a) => a.stock), ['PM-WB', 'PM-RIDER']);
  const html = view(d, PMCAT);
  assert.ok(html.includes(`data-qc="pm" data-line="${m.id}" data-stock="PM-WB">+ PM plan · walk-behind $612.00</button>`), html);
  assert.ok(html.includes(`data-stock="PM-RIDER">+ PM plan · rider $1,087.50</button>`));
  const m2 = addMachine(d, PMCAT.machines[1], PMLEAD);
  const pl = addPmLine(d, m.id, PMCAT.addons.find((a) => a.stock === 'PM-WB'));
  assert.equal(pl.kind, 'addon'); assert.equal(pl.stock, 'PM-WB'); assert.equal(pl.qty, '3', 'qty = the machine line\'s'); assert.equal(pl.unit, '612');
  assert.equal(pl.description, PMW.replace('<Brand> <Model>', 'Acme X20-PA'));
  assert.deepEqual(d.lines.map((l) => l.id), [m.id, pl.id, m2.id], 'right under its machine');
  assert.deepEqual(pmChips(d, PMCAT, m), [], 'the chip for that line is gone');
  assert.equal(pmChips(d, PMCAT, m2).length, 2, 'the other machine keeps its chips');
  const after = view(d, PMCAT);
  assert.ok(!after.includes(`data-qc="pm" data-line="${m.id}"`) && after.includes(`data-qc="pm" data-line="${m2.id}"`));
  assert.equal(addPmLine(d, m.id, PMCAT.addons[3]), null, 'one PM line per machine line');
  const p = draftPayload(d);
  assert.deepEqual(p.lines[1], { kind: 'addon', description: PMW.replace('<Brand> <Model>', 'Acme X20-PA'), qty: 3, unit: 612, stock: 'PM-WB' }, 'pm_for never leaves the page');
  assert.ok(!JSON.stringify(p).includes('manufacturer'), 'the brand rides only in the wording');
  assert.equal(draftTotals(d).subtotal, quoteTotals(p.lines.map((l) => ({ ...l, unit: l.unit || 0 })), true).subtotal);
  assert.ok(draftTotals(d).subtotal >= 3 * 612, 'its amount is in the total');
  pl.unit = '500'; pl.qty = '2';
  assert.equal(draftPayload(d).lines[1].unit, 500, 'an ordinary add-on line: Kevin edits it');
  removeLine(d, pl.id, PMLEAD, PMCAT);
  assert.equal(pmChips(d, PMCAT, m).length, 2, 'removed → the chip is back');
  assert.equal(pmWording({ description: PMW }, { model: '', manufacturer: '', description: '' }), PMW, 'no machine known → the wording as written');
});

await check('D135 Worker: a PM add-on line keeps the description the page sent (the Worker fills one only when absent); the wording fits on an add-on line (≤ 400) but not a text line (≤ 200)', async () => {
  const okc = await asJson(await call('POST', '/api/admin/catalog', { admin: true, body: PMCAT }));
  assert.equal(okc.status, 200); assert.equal(okc.body.addons, 4);
  const filled = PMW.replace('<Brand> <Model>', 'Acme X20-PA');
  assert.ok(filled.length > 200, 'the reason for the add-on cap');
  const r = await send('sales', PAYLOAD({ lines: [LINES[0], { kind: 'addon', stock: 'PM-WB', description: filled, qty: 1, unit: 612 },
    { kind: 'addon', stock: 'PM-RIDER', qty: 2 }] }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(r.body.payload.lines[1], { kind: 'addon', stock: 'PM-WB', description: filled, qty: 1, unit: 612 }, 'kept, never overwritten');
  assert.deepEqual(r.body.payload.lines[2], { kind: 'addon', stock: 'PM-RIDER', description: PMW, qty: 2, unit: 1087.5 }, 'absent → the catalog fills the generic wording + price');
  const long = await send('sales', PAYLOAD({ lines: [{ kind: 'addon', stock: 'PM-WB', description: 'x'.repeat(401), unit: 1 }] }));
  assert.equal(long.status, 400); assert.ok(long.body.error.includes('too long (max 400)'), long.body.error);
  const txt = await send('sales', PAYLOAD({ lines: [{ kind: 'text', description: filled, unit: 1 }] }));
  assert.equal(txt.status, 400, 'a text line keeps the 200 cap'); assert.ok(txt.body.error.includes('max 200'));
  await call('POST', '/api/admin/catalog', { admin: true, body: CATALOG });
});

/* ===================================================== D136 — used units */
// Every serial, price and name below is invented (rule 1).
const UKEY = 'used-2025-acme-z30-900001';
const UROW = { key: UKEY, title: '2025 Acme Z30 Rider Scrubber (30" Disk)', manufacturer: 'Acme', model: 'Z30', stock: '900001', category: 'Floor Scrubbers',
  condition: 'used', serial: '900001', list: 14500, series: null, deck_in: null, deck_type: null, image: null, url: `https://www.example.com/listings/${UKEY}`,
  specs: [{ k: 'Serial', v: '900001' }, { k: 'Hours', v: '212.5' }], description: 'Fresh batteries.' };
const UCAT = { ...CATALOG, machines: [...CATALOG.machines, UROW] };
const XNEW = CATALOG.machines[0];
const UUSED_DETAIL = ['#Z30 (USED)', 'Serial 900001', '($14,500 asking)', 'Discount applied: −$500', 'Subtotal: $14,000', 'Runs well.'];

await check('D136 UQ6: a used line reads "#Z30 (USED)" · "Serial N" · "($X asking)"; discount, options and Subtotal rows unchanged; the PDF follows', async () => {
  const used = { kind: 'machine', key: UKEY, description: UROW.title, model: 'Z30', qty: 1, unit: 14000, list: 14500, discount: 500, note: 'Runs well.', condition: 'used', serial: '900001', listing: true, options: [] };
  assert.deepEqual(lineBlocks([used])[0].detail.map((d) => d.text), UUSED_DETAIL);
  assert.deepEqual(lineBlocks([{ ...used, serial: undefined }])[0].detail.map((d) => d.text).slice(0, 2), ['#Z30 (USED)', '($14,500 asking)'], 'no serial → no Serial row');
  assert.deepEqual(lineBlocks([{ ...used, condition: 'new' }])[0].detail.map((d) => d.text).slice(0, 2), ['#Z30 (NEW)', '($14,500 MSRP)'], 'only condition used changes the words');
  const { renderQuotePdf } = await import('../worker/quote-pdf.js');
  const q = { number: 'Q2001', date: '2026-11-19', expires: '2026-12-19', valid_days: 30, customer: 'Acme Foods', to: 'pat@example.com', lines: [used], tax: true, tax_rate: null,
    note: 'Hi', sender: { name: 'Kevin Example', mailbox: 'kevin@example.com' }, business: CATALOG.business };
  const t = await pdfText(await renderQuotePdf(q));
  assert.ok(t.includes('#Z30 (USED)') && t.includes('Serial 900001') && t.includes('($14,500 asking)') && !t.includes('MSRP') && !t.includes('(NEW)'), t);
});

await check('D136 UQ6: a NEW machine line renders byte for byte as before D136 (lineBlocks words + the whole email’s sha256, pinned pre-change)', async () => {
  const { createHash } = await import('node:crypto');
  const lines = [{ kind: 'machine', key: 'acme-x20-walk-behind-scrubber-20-disk', description: 'Acme X20 Walk-Behind Scrubber (20" Disk)', model: 'X20-PA', qty: 2, unit: 4890, list: 5433, discount: 543,
    note: 'Delivery included.', listing: true, options: [{ part: 'X-035', description: '130ah WET (2x)', unit: 54 }, { part: 'X-020', description: '33" Squeegee', unit: 0 }] }];
  assert.deepEqual(lineBlocks(lines)[0].detail.map((d) => d.text),
    ['#X20-PA (NEW)', '($5,433 MSRP)', 'Discount applied: −$543', 'Options:', 'X-035 130ah WET (2x) (+$54)', 'X-020 33" Squeegee (included)', 'Subtotal: $4,944', 'Delivery included.']);
  const q = { number: 'Q2001', date: '2026-10-08', expires: '2026-11-07', valid_days: 30, customer: 'Acme Foods', contact: 'Pat Example', to: 'pat@example.com', lines, tax: true, tax_rate: null,
    note: 'Hi Pat,\n\nHere it is.', sender: { name: 'Kevin Example', mailbox: 'kevin@example.com', phone: '(555) 010-0001', title: 'Territory Manager' },
    pdf_url: 'https://w.example/q/abc.pdf', pixel_url: 'https://w.example/q/abc/o.gif', banner_url: 'https://p.example/assets/wss-banner-1200.png',
    business: { name: 'Wisconsin Scrub & Sweep', phone: '(555) 010-0000', email: 'info@example.com', street: '1 Fake St', city_line: 'Ixonia, WI 53036' }, listings: null };
  const { html, text } = renderQuoteEmail(q);
  const h = (s) => createHash('sha256').update(s).digest('hex');
  assert.equal(h(html), '64169a9dd823f40d7be1ebf8429995b8c069c6473c17b3ab0ea29279c2df750e', 'email HTML byte-identical to the D135 build');
  assert.equal(h(text), '165a62e0010bec14bc00a15d5e87f66563f6a9cd15769dd9d6e479c0283d3c93', 'plain text byte-identical to the D135 build');
});

await check('D136 UQ4: used rows search with the machines; the Used chip narrows to them; brand chips keep their brand’s used units; a used hit carries the used chip', () => {
  assert.ok(BRAND_CHIPS.includes(USED_CHIP) && USED_CHIP === 'Used');
  assert.deepEqual(searchMachines(UCAT, '', 'Used').map((m) => m.key), [UKEY], 'the Used chip: used rows only');
  assert.deepEqual(searchMachines(UCAT, 'x20', 'Used'), [], '…and the words still apply');
  assert.deepEqual(searchMachines(UCAT, 'z30').map((m) => m.key), [UKEY], 'searches with the machines');
  assert.deepEqual(searchMachines(UCAT, '900001').map((m) => m.key), [UKEY], 'stock = the serial');
  assert.deepEqual(searchMachines(UCAT, '', 'Acme').map((m) => m.key), ['acme-x20-walk-behind-scrubber-20-disk', UKEY], 'a brand chip keeps its used units');
  assert.ok(searchMachines(UCAT, '', 'Rentals').every((m) => m.rental), 'Rentals unchanged');
  const many = { machines: Array.from({ length: 30 }, (_, i) => ({ ...UROW, key: `used-2025-acme-z30-9${String(i).padStart(5, '0')}` })) };
  assert.equal(searchMachines(many, 'z30', 'Used').length, 20, 'same limit');
  const d = newDraft({ lead: 'L1034', customer: 'Acme Foods' });
  d.query = 'acme';
  const html = resultsHtml(d, UCAT);
  const hits = html.split('<button').slice(1);
  assert.equal(hits.length, 2);
  assert.ok(hits[1].includes(`data-key="${UKEY}"`) && hits[1].includes('<span class="chip rent">used</span>'), hits[1]);
  assert.ok(!hits[0].includes('chip rent'), 'a new machine hit has no chip');
  assert.ok(composerView(d, { lead: 'L1034', customer: 'Acme Foods' }, { state: 'ready', data: UCAT }).includes('data-brand="Used">Used</button>'));
});

await check('D136 UQ5 + UQ7: the used line reads Model · Serial · Asking and "Discount off $Y asking"; the payload never sends condition/serial; the preview fills both from the catalog copy', () => {
  const lead = { lead: 'L1034', customer: 'Acme Foods', contact: 'Pat Example', email: 'pat@example.com' };
  const d = newDraft(lead);
  const ul = addMachine(d, UROW, lead);
  const view = composerView(d, lead, { state: 'ready', data: UCAT });
  assert.ok(view.includes('Model Z30 · Serial 900001 · Asking $14,500.00'), 'UQ5 sub-line');
  assert.ok(view.includes('Discount off $14,500.00 asking<input'), 'UQ5 discount label');
  assert.ok(!view.includes('MSRP'), 'no MSRP wording on a used line');
  assert.ok(view.includes('data-qc="listing"') && view.includes('checked'), 'Include listing, on');
  ul.discount = '500'; syncPrice(ul, 'discount');
  assert.equal(ul.unit, '14000', 'the discount sync is the machine line’s');
  const p = draftPayload(d);
  assert.deepEqual(p.lines[0], { kind: 'machine', key: UKEY, description: UROW.title, model: 'Z30', qty: 1, unit: 14000, options: [], list: 14500, discount: 500, listing: true });
  assert.ok(!/"condition"|"serial"/.test(JSON.stringify(p)), 'UQ7: the phone never sends them');
  const pi = previewInput(d, lead, UCAT, { today: '2026-11-19', expires: '2026-12-19' });
  assert.equal(pi.lines[0].condition, 'used'); assert.equal(pi.lines[0].serial, '900001');
  const { html } = renderQuoteEmail(pi);
  assert.ok(html.includes('#Z30 (USED)') && html.includes('Serial 900001') && html.includes('($14,500 asking)') && !html.includes('(NEW)'), 'the preview words it as the send will');
  // a new machine's preview line gains nothing; and a draft whose used key left the catalog copy previews as the send would (UQ8)
  const dn = newDraft(lead); addMachine(dn, XNEW, lead);
  const pn = previewInput(dn, lead, UCAT, {}).lines[0];
  assert.ok(!('condition' in pn) && !('serial' in pn));
  assert.ok(!('condition' in previewInput(d, lead, CATALOG, {}).lines[0]), 'sold (gone from the catalog copy) → filled from nothing, like the Worker');
  // the composer card for a new machine reads as it always did
  assert.ok(composerView(dn, lead, { state: 'ready', data: UCAT }).includes('Model X20-PA · Stock X20-001 · MSRP $5,433.00'));
});

await check('D136 UQ7 Worker: a used catalog key → the stored line carries condition + serial from the catalog; a new key → neither; either key from the phone → 400', async () => {
  assert.equal((await call('POST', '/api/admin/catalog', { admin: true, body: UCAT })).status, 200);
  const r = await send('sales', PAYLOAD({ lines: [{ kind: 'machine', key: UKEY, qty: 1, unit: 14000, list: 14500, discount: 500 }] }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual(r.body.payload.lines[0], { kind: 'machine', key: UKEY, condition: 'used', serial: '900001', description: UROW.title, model: 'Z30', qty: 1, unit: 14000, list: 14500, discount: 500, listing: true, options: [] });
  const mail = sent.at(-1).body;
  assert.ok(mail.html.includes('#Z30 (USED)') && mail.html.includes('Serial 900001') && mail.html.includes('($14,500 asking)') && !mail.html.includes('(NEW)'), 'the send words it as the preview did');
  const rec = await env.FLEET_KV.get(`quote:${r.body.result.token}`, 'json');
  assert.ok(JSON.stringify(rec).includes('"condition":"used"'), 'the stored record carries the line as sent');
  const n = await send('sales', PAYLOAD({ lines: [{ kind: 'machine', key: 'zeta-micro-20-disk' }] }));
  assert.equal(n.status, 201);
  assert.ok(!('condition' in n.body.payload.lines[0]) && !('serial' in n.body.payload.lines[0]), 'a new machine line carries neither');
  for (const [k, v] of [['condition', 'used'], ['serial', '900001'], ['condition', 'new']]) {
    const bad = await send('sales', PAYLOAD({ lines: [{ kind: 'machine', key: UKEY, [k]: v }] }));
    assert.equal(bad.status, 400, k); assert.ok(bad.body.error.includes(`does not take ${k}`), bad.body.error);
  }
  const free = await send('sales', PAYLOAD({ lines: [{ kind: 'text', description: 'x', unit: 1, serial: '1' }] }));
  assert.equal(free.status, 400, 'on any line kind');
});

await check('D136 UQ8: a used key gone from the catalog is refused, even with the composer’s description + price — a sold unit is never quoted', async () => {
  assert.equal((await call('POST', '/api/admin/catalog', { admin: true, body: CATALOG })).status, 200);   // the unit sold → off /used → off the catalog
  const lead = { lead: 'L1034', customer: 'Acme Foods', contact: 'Pat Example', email: 'pat@example.com' };
  const d = newDraft(lead); addMachine(d, UROW, lead);
  const before = sent.length;
  const r = await send('sales', draftPayload(d));
  assert.equal(r.status, 400, JSON.stringify(r.body)); assert.ok(r.body.error.includes('no longer listed'));
  assert.equal(sent.length, before, 'nothing sent');
  const bare = await send('sales', PAYLOAD({ lines: [{ kind: 'machine', key: UKEY }] }));
  assert.equal(bare.status, 400); assert.ok(bare.body.error.includes('no longer listed'));
});

/* ======================================= T-02 · T-03 · T-05 (quote_send) · T-04 (quoteua) */

await env.FLEET_KV.put('snapshot', JSON.stringify(SNAP()));   // L1034 OPEN, as the send path needs it
const sendD = (draft_id, extra = {}, role = 'sales') => send(role, PAYLOAD({ draft_id, ...extra }));
const tokenOfMail = (body) => /\/q\/([0-9a-f]{32})\.pdf/.exec(body.html)[1];
const evtCount = async () => (await env.FLEET_KV.list({ prefix: 'evt:' })).keys.length;

await check('T-02 composer: one opaque id per draft, kept with the draft and sent as draft_id; a new draft gets a new one', () => {
  const lead = { lead: 'L1034', customer: 'Acme Foods', contact: 'Pat Example', email: 'pat@example.com' };
  const a = newDraft(lead);
  const b = newDraft(lead);
  assert.match(a.draftId, /^[0-9a-f]{24}$/);
  assert.notEqual(a.draftId, b.draftId);
  addText(a);
  assert.equal(draftPayload(a).draft_id, a.draftId, 'the same id on every payload of this draft');
  assert.equal(draftPayload(a).draft_id, a.draftId);
  delete a.draftId;
  assert.ok(!('draft_id' in draftPayload(a)), 'no id, no key');
});

await check('T-02: the identical retry (same lead + draft id) → ONE Resend call, 200 with the first event (same number, same token); the key is quote-<lead>-<draft>', async () => {
  const n = sent.length;
  const e0 = await evtCount();
  const a = await sendD('draftAAAA0001');
  assert.equal(a.status, 201, JSON.stringify(a.body));
  assert.equal(sent.at(-1).headers['Idempotency-Key'], 'quote-L1034-draftAAAA0001');
  const b = await sendD('draftAAAA0001');
  assert.equal(b.status, 200);
  assert.deepEqual(b.body, a.body, 'the first attempt’s stored event, whole');
  assert.equal(sent.length, n + 1, 'one email');
  assert.equal(await evtCount(), e0 + 1, 'one event');
  assert.ok(!('draft_id' in a.body.payload), 'the draft id is never stored on the event');
  const c = await sendD('draftAAAA0002');
  assert.equal(c.status, 201);
  assert.notEqual(c.body.result.number, a.body.result.number, 'a new draft is a new quote');
  const old = await send('sales');
  assert.equal(old.status, 201, 'an older page (no draft id) behaves exactly as before');
  assert.equal(sent.at(-1).headers['Idempotency-Key'], `quote-${old.body.result.token}`);
  for (const bad of ['short', 'has space 12', 'x'.repeat(65), 42]) {
    const r = await sendD(bad);
    assert.equal(r.status, 400, `draft_id ${JSON.stringify(bad)}`); assert.ok(r.body.error.includes('draft_id'));
  }
});

await check('T-02: a retry while the first attempt is still in flight → 409 "may already have gone", never a second Resend call', async () => {
  const n = sent.length;
  let entered; const atResend = new Promise((r) => { entered = r; });
  let release; const gate = new Promise((r) => { release = r; });
  resendHook = async () => { entered(); await gate; };
  const first = sendD('draftCCCC0001');
  await atResend;
  resendHook = null;
  const second = await sendD('draftCCCC0001');
  assert.equal(second.status, 409);
  assert.equal(second.body.error, 'this quote may already have gone — check the lead before resending');
  release();
  const f = await first;
  assert.equal(f.status, 201);
  assert.equal(sent.length, n + 1, 'one email');
  assert.deepEqual((await sendD('draftCCCC0001')).body, f.body, 'once it finished, the retry gets the event');
});

await check('T-03: the PDF and the quote record exist BEFORE Resend is called — the link works the moment the email lands', async () => {
  let seen = null;
  resendHook = async (body) => {
    const t = tokenOfMail(body);
    seen = { t, pdf: await env.FLEET_KV.get(`quotepdf:${t}`, 'arrayBuffer'), rec: await env.FLEET_KV.get(`quote:${t}`, 'json'), num: await env.FLEET_KV.get(`quotenum:${body.tags[0].value}`) };
  };
  const r = await sendD('draftBBBB0001');
  resendHook = null;
  assert.equal(r.status, 201);
  assert.ok(seen.pdf && seen.pdf.byteLength > 1000, 'the PDF');
  assert.equal(seen.rec.number, r.body.result.number, 'the record');
  assert.equal(seen.num, seen.t, 'and the number → token map');
  assert.equal((await env.FLEET_KV.get(`quote:${seen.t}`, 'json')).resend_id, `fake-resend-${sent.length}`, 'the Resend id lands on the record after');
  assert.equal(await env.FLEET_KV.get(`quoteemail:fake-resend-${sent.length}`), seen.t);
});

await check('T-03: Resend accepts, then the record write fails twice → a distinct 502 naming the number ("WAS emailed … do not resend"); console.error the number + quote token only; the retry is a 409, no second email', async () => {
  const kv = env.FLEET_KV;
  const realPut = kv.put;
  let tries = 0;
  kv.put = async function (k, v, o) { if (k.startsWith('evt:')) { tries++; throw new Error('KV PUT failed: 429 Too Many Requests'); } return realPut.call(this, k, v, o); };
  const logged = [];
  const realErr = console.error;
  console.error = (...a) => logged.push(a.map(String).join(' '));
  const n = sent.length;
  let r;
  try { r = await sendD('draftDDDD0001'); } finally { kv.put = realPut; console.error = realErr; }
  assert.equal(r.status, 502, JSON.stringify(r.body));
  assert.match(r.body.error, /^quote Q\d+ WAS emailed but not recorded — tell Matt, do not resend$/);
  assert.ok(!/not sent/i.test(r.body.error));
  assert.equal(tries, 2, 'retried once');
  assert.equal(sent.length, n + 1);
  const t = tokenOfMail(sent.at(-1).body);
  const number = /Q\d+/.exec(r.body.error)[0];
  assert.ok(logged.some((l) => l.includes(number) && l.includes(t)), 'the log names the number and the quote token');
  assert.ok(logged.every((l) => !l.includes(TOK.sales) && !l.includes('Hi Pat')), 'never a crew token, never a body');
  const pdf = await call('GET', `/q/${t}.pdf?t=${TOK.sales}`);
  assert.equal(pdf.status, 200, 'the customer’s link works');
  const again = await sendD('draftDDDD0001');
  assert.equal(again.status, 409, 'did not finish recording → 409');
  assert.equal(sent.length, n + 1, 'never a second email');
});

await check('T-03: one failed record write is retried and the send answers 201', async () => {
  const kv = env.FLEET_KV;
  const realPut = kv.put;
  let fails = 1;
  kv.put = async function (k, v, o) { if (k.startsWith('evt:') && fails-- > 0) throw new Error('transient'); return realPut.call(this, k, v, o); };
  let r;
  try { r = await sendD('draftDDDD0002'); } finally { kv.put = realPut; }
  assert.equal(r.status, 201);
  assert.ok(await env.FLEET_KV.get(`evt:${r.body.id}`));
});

await check('a failed send with a draft id: no PDF, record, number map or claim left behind, the seq released — and the same draft sends after', async () => {
  const before = kvKeys();
  const seq = await env.FLEET_KV.get('quote:seq');
  for (const mode of ['fail', 'throw']) {
    resendMode = mode;
    const r = await sendD('draftEEEE0001');
    resendMode = 'ok';
    assert.equal(r.status, 500);
    assert.deepEqual(kvKeys(), before, `${mode}: nothing stored`);
    assert.equal(await env.FLEET_KV.get('quote:seq'), seq, `${mode}: seq released`);
  }
  const ok2 = await sendD('draftEEEE0001');
  assert.equal(ok2.status, 201);
  assert.equal(ok2.body.result.number, `Q${Number(seq) + 1}`, 'the released number');
});

await check('Resend’s own 409 on a draft key (an earlier attempt got there) → our 409 "may already have gone", nothing stored', async () => {
  const before = kvKeys();
  resendMode = 'conflict';
  const r = await sendD('draftGGGG0001');
  resendMode = 'ok';
  assert.equal(r.status, 409);
  assert.ok(r.body.error.includes('may already have gone'));
  assert.deepEqual(kvKeys(), before);
});

await check('T-05: two sends racing on one isolate get two different numbers, each number mapped to its own token; a claimed number is skipped', async () => {
  const [a, b] = await Promise.all([send('sales'), send('owner')]);
  assert.equal(a.status, 201); assert.equal(b.status, 201);
  assert.notEqual(a.body.result.number, b.body.result.number);
  assert.equal(await env.FLEET_KV.get(`quotenum:${a.body.result.number}`), a.body.result.token);
  assert.equal(await env.FLEET_KV.get(`quotenum:${b.body.result.number}`), b.body.result.token);
  const [c, d] = await Promise.all([sendD('draftHHHH0001'), sendD('draftHHHH0002', {}, 'owner')]);
  assert.notEqual(c.body.result.number, d.body.result.number, 'with draft ids too');
  // A stale seq read (another isolate claimed the next number a moment ago): skip it, never share it.
  const seq = Number(await env.FLEET_KV.get('quote:seq'));
  await env.FLEET_KV.put(`quotenum:Q${seq + 1}`, 'f'.repeat(32));
  const e = await send('sales');
  assert.equal(e.body.result.number, `Q${seq + 2}`);
  assert.equal(await env.FLEET_KV.get(`quotenum:Q${seq + 1}`), 'f'.repeat(32), 'the other claim is untouched');
});

let uaIp = 0;
const custGet = (method, path, ua) => call(method, path, { headers: { 'User-Agent': ua, 'CF-Connecting-IP': `198.51.100.${++uaIp % 250}` } });

await check('T-04: every customer GET appends {at, kind, ua, secs_after_delivered} to quoteua:<token> — no IP; HEAD and a crew ?t= append nothing; the last 20 kept', async () => {
  const r = await sendD('draftFFFF0001');
  const t = r.body.result.token;
  const ua = `Mozilla/5.0 (fake link scanner) ${'x'.repeat(300)}`;
  assert.equal((await custGet('GET', `/q/${t}.pdf`, ua)).status, 200);
  let rows = await env.FLEET_KV.get(`quoteua:${t}`, 'json');
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['at', 'kind', 'secs_after_delivered', 'ua']);
  assert.equal(rows[0].kind, 'pdf');
  assert.equal(rows[0].ua, ua.slice(0, 160));
  assert.equal(rows[0].secs_after_delivered, null, 'not delivered yet');
  assert.match(rows[0].at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.ok(!JSON.stringify(rows).includes('198.51.100'), 'no IP');
  assert.equal((await custGet('HEAD', `/q/${t}.pdf`, ua)).status, 200);
  assert.equal((await call('GET', `/q/${t}.pdf?t=${TOK.sales}`)).status, 200);
  assert.equal((await call('GET', `/q/${t}/o.gif?t=${TOK.sales}`)).status, 200);
  assert.equal((await env.FLEET_KV.get(`quoteua:${t}`, 'json')).length, 1, 'HEAD and crew reads append nothing');
  const delivered = new Date(Date.now() - 90000).toISOString();
  const st = { ...(await env.FLEET_KV.get(`quoteview:${t}`, 'json')), delivered_at: delivered };
  await env.FLEET_KV.put(`quoteview:${t}`, JSON.stringify(st), { metadata: st });
  assert.equal((await custGet('GET', `/q/${t}/o.gif`, 'Outlook-iOS/1.0')).status, 200);
  rows = await env.FLEET_KV.get(`quoteua:${t}`, 'json');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].kind, 'gif'); assert.equal(rows[1].ua, 'Outlook-iOS/1.0');
  assert.ok(rows[1].secs_after_delivered >= 89 && rows[1].secs_after_delivered <= 95, `~90 s after delivery (${rows[1].secs_after_delivered})`);
  assert.equal((await env.FLEET_KV.get(`quoteview:${t}`, 'json')).viewed_count, 1, 'the stamps are unchanged by it');
  for (let i = 0; i < 25; i++) await custGet('GET', `/q/${t}.pdf`, `ua-${i}`);
  rows = await env.FLEET_KV.get(`quoteua:${t}`, 'json');
  assert.equal(rows.length, 20, 'the last 20');
  assert.equal(rows.at(-1).ua, 'ua-24', 'newest last');
  assert.equal(rows[0].ua, 'ua-5');
});

await check('T-04: a quoteua write that fails never fails the customer — the PDF still serves and Viewed still stamps', async () => {
  const r = await sendD('draftFFFF0002');
  const t = r.body.result.token;
  const kv = env.FLEET_KV;
  const realPut = kv.put;
  kv.put = async function (k, v, o) { if (k.startsWith('quoteua:')) throw new Error('KV down'); return realPut.call(this, k, v, o); };
  const realErr = console.error; console.error = () => {};
  let res;
  try { res = await custGet('GET', `/q/${t}.pdf`, 'Mozilla/5.0'); } finally { kv.put = realPut; console.error = realErr; }
  assert.equal(res.status, 200);
  assert.equal(new TextDecoder().decode(new Uint8Array(await res.arrayBuffer()).slice(0, 5)), '%PDF-');
  assert.equal((await env.FLEET_KV.get(`quoteview:${t}`, 'json')).viewed_count, 1);
  assert.equal(await env.FLEET_KV.get(`quoteua:${t}`), null);
});

await check('T-04 filter: a pixel fetch inside 10 s of delivery or from a bare Mozilla/5.0 never stamps Opened; still recorded; a later real open stamps; the PDF is not filtered', async () => {
  const r = await sendD('draftFFFF0003');
  const t = r.body.result.token;
  const key = `quoteview:${t}`;
  const deliver = async (msAgo) => { const st = { ...(await env.FLEET_KV.get(key, 'json')), delivered_at: new Date(Date.now() - msAgo).toISOString() }; await env.FLEET_KV.put(key, JSON.stringify(st), { metadata: st }); };
  const opens = async () => (await qEvents()).filter((e) => e.payload.kind === 'opened' && e.payload.token === t).length;
  await deliver(2000);
  assert.equal((await custGet('GET', `/q/${t}/o.gif`, 'Mozilla/5.0 (Windows NT 10.0) Chrome/42.0.2311.135 Safari/537.36 Edge/12.246')).status, 200, 'the scanner still gets its GIF');
  assert.equal((await env.FLEET_KV.get(key, 'json')).opened_at, undefined, '2 s after delivery: not a person');
  await deliver(90000);
  await custGet('GET', `/q/${t}/o.gif`, 'Mozilla/5.0');
  assert.equal((await env.FLEET_KV.get(key, 'json')).opened_at, undefined, 'a bare Mozilla/5.0: the privacy preload');
  assert.equal(await opens(), 0, 'no opened event from either');
  assert.equal((await env.FLEET_KV.get(`quoteua:${t}`, 'json')).length, 2, 'both are still recorded');
  await custGet('GET', `/q/${t}/o.gif`, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148');
  assert.ok((await env.FLEET_KV.get(key, 'json')).opened_at, 'a real client 90 s later stamps Opened');
  assert.equal(await opens(), 1);
  await deliver(2000);
  await custGet('GET', `/q/${t}.pdf`, 'Mozilla/5.0');
  assert.equal((await env.FLEET_KV.get(key, 'json')).viewed_count, 1, 'the PDF route is untouched');
});

/* ======================================================= D151 — estimated sales tax on a quote (Quote-Tax-Site-Spec) */

const {
  TAX_RATES, isTaxRate, taxGuess, taxChoiceLabel, taxRowLabel, TAX_ESTIMATE_LINE, TAX_OUT_OF_STATE_LINE, TAX_NOTE_LINE, TAX_EXEMPT_LINE,
} = await import('../docs/quote-email.js');
const { totalsHtml, taxChipsHtml } = await import('../docs/composer.js');
const sha = async (s) => (await import('node:crypto')).createHash('sha256').update(s).digest('hex');

await check('D151 QT7: taxGuess — whole words, any case, longest name first; bare Milwaukee and a city with no state offer nothing; never Not calculated', () => {
  const g = (s) => { const r = taxGuess(s); return r ? r.rate : null; };
  assert.deepEqual(taxGuess('Pewaukee'), { rate: 5, from: 'Pewaukee' }, 'a 5.0 name');
  assert.equal(g('N12 W345 Main St, Pewaukee, WI 53072'), 5, 'inside a full address');
  assert.equal(g('OSHKOSH WI'), 5); assert.equal(g('fox crossing'), 5); assert.equal(g('New Berlin, Wisconsin'), 5);
  assert.deepEqual(taxGuess('Wauwatosa, WI'), { rate: 5.9, from: 'Wauwatosa' }, 'a 5.9 name');
  assert.deepEqual(taxGuess('2100 E Layton Ave, st. francis wi'), { rate: 5.9, from: 'St. Francis' }, 'St. Francis, the dot a word break');
  assert.equal(g('SAINT FRANCIS'), 5.9); assert.equal(g('south milwaukee'), 5.9);
  assert.deepEqual(taxGuess('West Milwaukee, WI'), { rate: 5.9, from: 'West Milwaukee' }, 'West Milwaukee is a 5.9 name, not bare Milwaukee');
  assert.equal(taxGuess('milwaukee, wi. 53218'), null, 'bare Milwaukee: city or suburb — nothing, even with WI after it');
  assert.equal(taxGuess('MILWAUKEE'), null);
  assert.deepEqual(taxGuess('Appleton, WI'), { rate: 5.5, from: 'WI' }, 'the WI rule');
  assert.deepEqual(taxGuess('appleton, wisconsin 54911'), { rate: 5.5, from: 'Wisconsin' });
  assert.equal(taxGuess('Appleton'), null, 'a city with no state');
  assert.equal(g('Berlin, WI'), 5.5, '"Berlin" is not "New Berlin"');
  assert.equal(g('Franklinville WI'), 5.5, '"Franklinville" is not "Franklin" (whole words)');
  assert.equal(g('Eagle, WI'), 5.5, 'Eagle is left off the list on purpose (QT8) — the WI rule');
  assert.equal(taxGuess('Toledo OH 43604'), null, 'out of state: no offer (Kevin taps 0%)');
  for (const empty of ['', '   ', null, undefined]) assert.equal(taxGuess(empty), null, String(empty));
  for (const x of TAX_RATES) for (const c of x.cities || []) assert.equal(g(c), x.rate, c);
});

await check('D151 QT1/QT3: five rates + Not calculated in one constant; tax = round half up (subtotal × rate) on the WHOLE subtotal, integer cents', () => {
  assert.deepEqual(TAX_RATES.map((x) => x.rate), [5.5, 5, 5.9, 7.9, 0, null]);
  assert.deepEqual(TAX_RATES.map(taxChoiceLabel), ['5.5% · most of Wisconsin', '5% · Waukesha or Winnebago County', '5.9% · Milwaukee County outside the city',
    '7.9% · City of Milwaukee', '0% · delivered out of state', 'Not calculated · added at invoicing']);
  for (const r of [5.5, 5, 5.9, 7.9, 0]) assert.ok(isTaxRate(r));
  for (const r of [null, undefined, 0.055, 6, '5.9', -1, true, 5.95, NaN]) assert.ok(!isTaxRate(r), String(r));
  const one = (unit, rate) => quoteTotals([{ kind: 'text', qty: 1, unit }], true, rate);
  assert.deepEqual(one(12345.67, 5.9), { subtotal: 12345.67, tax: 728.39, total: 13074.06, tax_rate: 5.9 }, 'the spec’s example');
  assert.deepEqual([5.5, 5, 5.9, 7.9, 0].map((r) => one(1000, r).tax), [55, 50, 59, 79, 0]);
  assert.deepEqual(one(1000, 0), { subtotal: 1000, tax: 0, total: 1000, tax_rate: 0 }, '0% is a rate (out of state), not Not calculated');
  assert.equal(one(5455, 5.5).tax, 300.03, '300.025 → half up');
  assert.equal(one(0.1, 5).tax, 0.01, '0.005 → half up');
  assert.equal(one(0.09, 5.5).tax, 0, '0.00495 → down');
  assert.equal(one(10.17, 5.9).tax, 0.6);
  // the whole base: machine + options × qty, rental, add-on, text (delivery / pick-up) and freight
  const base = [{ kind: 'machine', qty: 2, unit: 4890, options: [{ unit: 54 }] }, { kind: 'rental', qty: 3, unit: 490 }, { kind: 'addon', qty: 2, unit: 58 },
    { kind: 'text', qty: 1, unit: 95 }, { kind: 'freight', qty: 1, unit: 150.33 }];
  const t = quoteTotals(base, true, 7.9);
  assert.equal(t.subtotal, 9888 + 1470 + 116 + 95 + 150.33);
  assert.equal(t.tax, Math.floor((1171933 * 79 + 500) / 1000) / 100); assert.equal(t.total, Math.round((t.subtotal + t.tax) * 100) / 100);
  // exempt, Not calculated, or a number that is not one of the five → D94's totals exactly
  const d94 = { subtotal: 5737, tax: 0, total: 5737, tax_rate: null };
  for (const [on, r] of [[false, 5.9], [true, null], [true, undefined], [true, 0.055], [true, '5.9'], [false, null]]) assert.deepEqual(quoteTotals(LINES, on, r), d94, `${on} ${r}`);
});

const TAXQ = { number: 'Q2001', date: '2026-12-01', expires: '2026-12-31', valid_days: 30, customer: 'Acme Foods', contact: 'Pat Example', to: 'pat@example.com',
  lines: [
    { kind: 'machine', key: 'acme-x20', description: 'Acme X20 Walk-Behind Scrubber (20" Disk)', model: 'X20-PA', qty: 1, unit: 4890, list: 5433, discount: 543, listing: true,
      options: [{ part: 'X-035', description: '130ah WET (2x)', unit: 54 }] },
    { kind: 'rental', key: 'acme-r40', description: 'Acme R40 Rider Scrubber', model: 'R40', qty: 2, unit: 490, term: 'week', list: 490, listing: true,
      matrix: { day: 160, weekend: 240, week: 490, month: 1250 } },
    { kind: 'text', description: 'Delivery (Local zone)', qty: 1, unit: 95 },
    { kind: 'freight', description: 'Freight', qty: 1, unit: 150.33 },
  ],
  note: 'Hi Pat,\n\nHere it is.', sender: { name: 'Kevin Example', mailbox: 'kevin@example.com', phone: '(555) 010-0001', title: 'Territory Manager' },
  pdf_url: 'https://w.example/q/abc.pdf', pixel_url: 'https://w.example/q/abc/o.gif', banner_url: 'https://p.example/assets/wss-banner-1200.png',
  business: { name: 'Wisconsin Scrub & Sweep', phone: '(555) 010-0000', email: 'info@example.com', street: '1 Fake St', city_line: 'Ixonia, WI 53036' }, listings: null };
// sha256 of the email html, the text part and the PDF's drawn text — computed from the pre-D151 build (HEAD d2d373a), before any D151 edit.
const D151_PINS = {
  exempt: { html: 'c5ceedf27e6ab02c3708b21c9d104c03a467657b4d8bf5b4974564c450eca362', text: '184e23080a4afb5638ee7a825b6db04e6ae36cc8c58d64b1975c38e3e477c74e', pdf: 'c0543f83121a107171925ab7b1797889ff2a0e636db2a49fd602d2fcdcc823e3' },
  notcalc: { html: 'b039261c2d050c4f7da7b8ce96efc4607bfac4b98e204a74439e4c76494c0dad', text: '815ed6158804a2e0d6e73efb9e61847ecc3f25e7b4c359a56dafd51fa2289296', pdf: '415ac782423cde6049d7da884a21a493759fb153a617850c3d230169a300750f' },
};

await check('D151 QT5: an exempt quote and a Not calculated quote are byte for byte today’s — email html, text and PDF text (pinned pre-change)', async () => {
  const { renderQuotePdf } = await import('../worker/quote-pdf.js');
  const cases = {
    exempt: [{ ...TAXQ, tax: false, tax_rate: null }, { ...TAXQ, tax: false, tax_rate: 5.9 }, { ...TAXQ, tax: false }],   // exempt never reads a rate
    notcalc: [{ ...TAXQ, tax: true, tax_rate: null }, { ...TAXQ, tax: true }, { ...TAXQ, tax: true, tax_rate: 0.055 }],    // no rate, or not one of the five
  };
  for (const [k, qs] of Object.entries(cases)) {
    for (const q of qs) {
      const m = renderQuoteEmail(q);
      assert.equal(await sha(m.html), D151_PINS[k].html, `${k} html (tax_rate ${q.tax_rate})`);
      assert.equal(await sha(m.text), D151_PINS[k].text, `${k} text (tax_rate ${q.tax_rate})`);
      assert.equal(await sha(await pdfText(await renderQuotePdf(q))), D151_PINS[k].pdf, `${k} PDF text (tax_rate ${q.tax_rate})`);
    }
  }
});

await check('D151 QT4: the email — rate above 0: Subtotal · Estimated WI sales tax (r%) · Estimated total + the estimate sentence; 0%: Subtotal · Total + the out-of-state sentence; no county', () => {
  const at = (s, w) => { const i = s.indexOf(w); assert.ok(i >= 0, `"${w}" missing`); return i; };
  const m = renderQuoteEmail({ ...TAXQ, tax: true, tax_rate: 5.9 });
  const sub = quoteTotals(TAXQ.lines, true, 5.9);
  assert.deepEqual([sub.subtotal, sub.tax, sub.total], [6169.33, 363.99, 6533.32], '6169.33 × 5.9% = 363.990… → 363.99');
  const order = ['>Subtotal<', '>$6,169.33<', '>Estimated WI sales tax (5.9%)<', '>$363.99<', '>Estimated total<', '>$6,533.32<', `>${TAX_ESTIMATE_LINE}<`].map((w) => at(m.html, w));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'rows, then the sentence under them');
  assert.ok(!m.html.includes(TAX_NOTE_LINE) && !m.html.includes('>Total<') && !/County/.test(m.html), 'no D94 sentence, no bare Total row, no county');
  assert.ok(m.text.includes(`Subtotal:    $6,169.33\nEstimated WI sales tax (5.9%): $363.99\nEstimated total: $6,533.32\n${TAX_ESTIMATE_LINE}\n`), m.text);
  assert.ok(m.html.includes('do not include sales tax unless shown'), '§6 terms sentence unchanged');
  assert.equal(taxRowLabel(5), 'Estimated WI sales tax (5%)', 'the rate as QT1 writes it');
  assert.ok(renderQuoteEmail({ ...TAXQ, tax: true, tax_rate: 5 }).html.includes('>Estimated WI sales tax (5%)<'));
  assert.ok(renderQuoteEmail({ ...TAXQ, tax: true, tax_rate: 7.9 }).html.includes('>Estimated WI sales tax (7.9%)<'));
  const z = renderQuoteEmail({ ...TAXQ, tax: true, tax_rate: 0 });
  const zo = ['>Subtotal<', '>Total<', '>$6,169.33<', `>${TAX_OUT_OF_STATE_LINE}<`].map((w) => at(z.html, w));
  assert.ok(zo[1] < zo[3] && !z.html.includes('Estimated') && !z.html.includes(TAX_NOTE_LINE), '0%: Subtotal · Total, then the sentence');
  assert.ok(z.text.includes(`Subtotal:    $6,169.33\nTotal:       $6,169.33\n${TAX_OUT_OF_STATE_LINE}\n`), z.text);
  assert.equal(renderQuoteEmail({ ...TAXQ, tax: true, tax_rate: 5.9 }).totals.total, 6533.32, 'the render’s totals are the shared function’s');
});

await check('D151 QT4: the PDF — ESTIMATED WI SALES TAX (r%) + ESTIMATED TOTAL + the sentence (wrapped); 0%: TOTAL + the out-of-state sentence', async () => {
  const { renderQuotePdf } = await import('../worker/quote-pdf.js');
  const t = await pdfText(await renderQuotePdf({ ...TAXQ, tax: true, tax_rate: 5.9 }));
  assert.ok(/SUBTOTAL\n6,169\.33\nESTIMATED WI SALES TAX \(5\.9%\)\n363\.99\nESTIMATED TOTAL\n\$6,533\.32\n/.test(t), t.slice(-900));
  assert.ok(t.replace(/\n/g, ' ').includes(TAX_ESTIMATE_LINE), 'the sentence, across its wrapped lines');
  assert.ok(!t.includes('Plus applicable') && !t.includes('exempt certificate'));
  const z = await pdfText(await renderQuotePdf({ ...TAXQ, tax: true, tax_rate: 0 }));
  assert.ok(/SUBTOTAL\n6,169\.33\nTOTAL\n\$6,169\.33\nNo Wisconsin sales tax . delivered out of state\.\n/.test(z), z.slice(-600));   // the em dash is WinAnsi 0x97 — one byte in the drawn text
  assert.ok(!z.includes('ESTIMATED'));
});

await check('D151 QT2/QT3 on the Worker: each of the five rates sends, totals Worker-side, and rides result, the record, the payload, the email and the PDF', async () => {
  await env.FLEET_KV.put('snapshot', JSON.stringify(SNAP()));
  assert.equal((await call('POST', '/api/admin/catalog', { admin: true, body: CATALOG })).status, 200);
  resendMode = 'ok';
  const want = { 5.5: 315.54, 5: 286.85, 5.9: 338.48, 7.9: 453.22, 0: 0 };   // 5737 × rate; 5.5% = 315.535 → half up
  for (const rate of [5.5, 5, 5.9, 7.9, 0]) {
    const r = await send('sales', PAYLOAD({ tax_rate: rate }));
    assert.equal(r.status, 201, `${rate}: ${JSON.stringify(r.body)}`);
    const res = r.body.result;
    assert.deepEqual([res.subtotal, res.tax, res.total, res.tax_rate], [5737, want[rate], Math.round((5737 + want[rate]) * 100) / 100, rate], String(rate));
    assert.equal(r.body.payload.tax_rate, rate, 'the payload keeps the rate');
    const rec = await env.FLEET_KV.get(`quote:${res.token}`, 'json');
    assert.deepEqual([rec.tax_rate, rec.tax_amount, rec.total, rec.subtotal], [rate, want[rate], res.total, 5737], 'the stored record');
    const mail = sent.at(-1).body;
    const pdf = await pdfText(new Uint8Array(await env.FLEET_KV.get(`quotepdf:${res.token}`, 'arrayBuffer')));
    if (rate > 0) {
      assert.ok(mail.html.includes(`>Estimated WI sales tax (${rate}%)<`) && mail.html.includes(`>${fmtUsd(res.total)}<`) && mail.text.includes(TAX_ESTIMATE_LINE), `${rate}: the email`);
      assert.ok(pdf.includes(`ESTIMATED WI SALES TAX (${rate}%)\n${fmtUsd(res.tax).slice(1)}\nESTIMATED TOTAL\n${fmtUsd(res.total)}\n`), `${rate}: the PDF`);
    } else {
      assert.ok(mail.html.includes(`>${TAX_OUT_OF_STATE_LINE}<`) && pdf.includes('No Wisconsin sales tax'), '0%: email + PDF');
    }
  }
});

await check('D151 QT2: taxable with no rate or a null one is today’s quote (tax_rate null, no key stored); a rate not in the list is a 400 before anything is minted; exempt never reads it', async () => {
  for (const extra of [{}, { tax_rate: null }]) {
    const r = await send('sales', PAYLOAD(extra));
    assert.equal(r.status, 201);
    assert.deepEqual([r.body.result.tax, r.body.result.total, r.body.result.tax_rate], [0, 5737, null]);
    assert.ok(!('tax_rate' in r.body.payload), 'the payload is byte for byte an old page’s');
    assert.ok(sent.at(-1).body.html.includes(TAX_NOTE_LINE) && !sent.at(-1).body.html.includes('Estimated'));
  }
  const seq = await env.FLEET_KV.get('quote:seq'); const n = sent.length;
  for (const bad of [0.055, 6, '5.9', -1, true, 5.95, 'none', {}]) {
    const r = await send('sales', PAYLOAD({ tax_rate: bad }));
    assert.equal(r.status, 400, String(bad)); assert.equal(r.body.error, 'Pick a sales tax rate');
  }
  assert.equal(sent.length, n, 'nothing sent'); assert.equal(await env.FLEET_KV.get('quote:seq'), seq, 'no number used');
  for (const rate of [5.9, 'garbage']) {
    const r = await send('sales', PAYLOAD({ tax: false, tax_rate: rate }));
    assert.equal(r.status, 201, String(rate));
    assert.deepEqual([r.body.result.tax, r.body.result.total, r.body.result.tax_rate], [0, 5737, null], 'exempt: no tax, null rate');
    assert.ok(!('tax_rate' in r.body.payload));
    assert.equal((await env.FLEET_KV.get(`quote:${r.body.result.token}`, 'json')).tax_rate, null, 'the record stores null');
    assert.ok(sent.at(-1).body.html.includes(TAX_EXEMPT_LINE));
  }
});

await check('D151 QT6/QT7: the composer — six chips under Taxable, the offer preselected with where it came from, Send blocked with none picked, the summary, the payload', () => {
  const site = (s) => ({ lead: 'L1034', customer: 'Acme Foods', contact: 'Pat Example', email: 'pat@example.com', site: s });
  const lead = site('W204 N1100 Main St, Pewaukee, WI 53072');
  const d = newDraft(lead);
  assert.equal(d.taxRate, 5); assert.deepEqual(d.taxOffer, { rate: 5, from: 'Pewaukee' });
  const line = addMachine(d, CATALOG.machines[0], lead); void line;
  const view = composerView(d, lead, { state: 'ready', data: CATALOG });
  const labels = [...view.matchAll(/data-qc="tax-rate" data-rate="([^"]+)">([^<]+)</g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(labels, [['5.5', '5.5% · most of Wisconsin'], ['5', '5% · Waukesha or Winnebago County'], ['5.9', '5.9% · Milwaukee County outside the city'],
    ['7.9', '7.9% · City of Milwaukee'], ['0', '0% · delivered out of state'], ['none', 'Not calculated · added at invoicing']], 'QT1’s order, Not calculated last');
  assert.ok(/class="chipbtn on" aria-pressed="true" data-qc="tax-rate" data-rate="5"/.test(view) && (view.match(/aria-pressed="true" data-qc="tax-rate"/g) || []).length === 1, 'the offer is the one selected');
  assert.ok(view.includes('Offered from the site address: Pewaukee') && view.includes('<span>Taxable</span>') && !view.includes('the invoice adds'));
  assert.ok(view.includes(`The quote will read &quot;${TAX_ESTIMATE_LINE}&quot;.`) || view.includes(`The quote will read "${TAX_ESTIMATE_LINE}".`));
  assert.equal(draftPayload(d).tax_rate, 5);
  assert.ok(totalsHtml(d, CATALOG).includes('Est. WI sales tax (5%) $271.65') && totalsHtml(d, CATALOG).includes('$5,704.65'), '5433 × 5% → 271.65');
  assert.equal(previewInput(d, lead, CATALOG, {}).tax_rate, 5, 'the preview renders the rate the send will');
  assert.ok(renderQuoteEmail(previewInput(d, lead, CATALOG, {})).html.includes('>Estimated WI sales tax (5%)<'));
  // Kevin taps another chip; then Not calculated
  assert.equal(pickTaxRate(d, '5.9'), 5.9); assert.equal(draftPayload(d).tax_rate, 5.9);
  assert.ok(totalsHtml(d, CATALOG).includes('Est. WI sales tax (5.9%) $320.55'));
  assert.equal(pickTaxRate(d, 'bogus'), 5.9, 'a stray value picks nothing'); assert.equal(pickTaxRate(d, ''), 5.9);
  pickTaxRate(d, NOT_CALCULATED);
  assert.ok(!('tax_rate' in draftPayload(d)), 'Not calculated sends no key — the quote it sends today');
  assert.ok(totalsHtml(d, CATALOG).includes('+ WI sales tax at invoicing') && totalsHtml(d, CATALOG).includes('Total (before tax)'));
  assert.equal(pickTaxRate(d, '0'), 0); assert.ok(totalsHtml(d, CATALOG).includes('No WI sales tax'));
  // exempt: no chips, the certificate label, no key — whatever chip was lit
  pickTaxRate(d, '7.9'); d.tax = false;
  const ex = composerView(d, lead, { state: 'ready', data: CATALOG });
  assert.ok(!ex.includes('data-qc="tax-rate"') && ex.includes('<span>Tax exempt — certificate on file</span>') && !ex.includes('Offered from'));
  assert.ok(!('tax_rate' in draftPayload(d))); assert.equal(draftProblem(d), null);
  // no offer: a lead with no site, a bare Milwaukee, a city with no state → nothing preselected, Send blocked
  for (const s of [undefined, 'milwaukee, wi. 53218', 'Appleton']) {
    const n2 = newDraft(site(s));
    assert.equal(n2.taxRate, null, String(s)); assert.equal(n2.taxOffer, null);
    addMachine(n2, CATALOG.machines[0], site(s));
    assert.equal(draftProblem(n2), 'Pick a sales tax rate', String(s));
    const v = composerView(n2, site(s), { state: 'ready', data: CATALOG });
    assert.ok(/data-qc="send" disabled/.test(v) && /data-qc="preview" disabled/.test(v) && v.includes('Pick a sales tax rate') && !v.includes('Offered from') && !v.includes('aria-pressed="true"'));
    assert.equal(taxChipsHtml(n2).match(/data-qc="tax-rate"/g).length, 6);
  }
});

await check('D151 acceptance 1: a taxed composer draft through the real Worker — the Worker’s totals equal the preview’s, and the email carries the preview’s rows', async () => {
  const lead = { lead: 'L1034', customer: 'Acme Foods', contact: 'Pat Example', email: 'pat@example.com', site: 'Wauwatosa, WI' };
  const d = newDraft(lead);
  const line = addMachine(d, CATALOG.machines[0], lead);
  line.unit = '5,199.99'; d.freight = '185.50';
  assert.equal(d.taxRate, 5.9);
  const preview = draftTotals(d);
  const r = await send('sales', draftPayload(d));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([r.body.result.subtotal, r.body.result.tax, r.body.result.total, r.body.result.tax_rate], [preview.subtotal, preview.tax, preview.total, 5.9]);
  const pv = renderQuoteEmail(previewInput(d, lead, CATALOG, { today: '2026-12-16', expires: '2027-01-15' })).html;
  for (const w of ['>Estimated WI sales tax (5.9%)<', `>${fmtUsd(preview.tax)}<`, '>Estimated total<', `>${fmtUsd(preview.total)}<`, TAX_ESTIMATE_LINE]) {
    assert.ok(pv.includes(w) && sent.at(-1).body.html.includes(w), w);
  }
});

globalThis.fetch = realFetch;
console.log(`${passed} checks passed.`);
