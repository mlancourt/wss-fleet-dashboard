#!/usr/bin/env node
/**
 * selftest-decline.mjs — D137, the out-of-territory decline. Drives the shared
 * template (docs/quote-email.js declinePrefill / renderDeclineEmail) and the
 * REAL worker/worker.js `lead_close` + `email` path against an in-memory KV,
 * with Resend's API stubbed at globalThis.fetch. ALL DATA HERE IS FAKE —
 * invented customers, example.com addresses, 555 phones.
 */
import assert from 'node:assert/strict';
import worker from '../worker/worker.js';
import { declinePrefill, renderDeclineEmail, signatureLines, DECLINE_SUBJECT } from '../docs/quote-email.js';

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ok  ${name}`); };

function fakeKV() {
  const m = new Map();
  return {
    _m: m,
    async get(key, opt) {
      if (!m.has(key)) return null;
      const v = m.get(key);
      const type = typeof opt === 'string' ? opt : opt && opt.type;
      return type === 'json' ? JSON.parse(v) : v;
    },
    async put(key, v) { m.set(key, typeof v === 'string' ? v : String(v)); },
    async delete(key) { m.delete(key); },
    async list({ prefix = '' } = {}) {
      return { keys: [...m.keys()].filter((k) => k.startsWith(prefix)).sort().map((name) => ({ name })), list_complete: true, cursor: null };
    },
  };
}

const TOK = { owner: 'dtestowner000000000000000000001', sales: 'dtestsales000000000000000000001', service: 'dtestservice0000000000000000001', intake: 'dtestintake00000000000000000001', nosender: 'dtestnosender000000000000000001' };
const env = {
  FLEET_KV: fakeKV(), ADMIN_SECRET: 'dtest-admin-secret', RESEND_API_KEY: 're_fake_test_key',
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
const SNAP = () => ({
  meta: { schema_version: 8 },
  leads: [
    { lead: 'L2001', status: 'OPEN', stage: 'RECEIVED', interest: 'RENTAL', customer: 'Faraway Freight', contact: 'Robin Example', email: 'robin@example.com', site: 'Duluth MN' },
    { lead: 'L2002', status: 'OPEN', stage: 'RECEIVED', interest: 'RENTAL', customer: 'Second Co', contact: null, email: 'ops@example.com', site: null },
    { lead: 'L2003', status: 'LOST', stage: 'RECEIVED', interest: 'RENTAL', customer: 'Gone Co', email: 'gone@example.com' },
    { lead: 'L2004', status: 'OPEN', stage: 'RECEIVED', interest: 'RENTAL', customer: 'Plain Close Co', email: 'plain@example.com' },
    { lead: 'L2005', status: 'BACKBURNER', stage: 'QUOTED', interest: 'RENTAL', customer: 'Parked Co', email: 'parked@example.com', backburner: { until: '2027-03-01', since: '2026-12-01', by: 'Kevin', note: 'call back in March' } },   // D143
  ],
  leads_summary: { lost_reasons: ['PRICE', 'COMPETITOR', 'NO-BUDGET', 'TIMING', 'OUT-OF-AREA', 'OTHER'] },
});
await env.FLEET_KV.put('snapshot', JSON.stringify(SNAP()));

const ORIGIN = 'https://w.example';
const call = async (method, path, { role, body } = {}) => {
  const h = {};
  if (role) h.Authorization = `Bearer ${TOK[role]}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  return worker.fetch(new Request(ORIGIN + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }), env);
};
const asJson = async (res) => ({ status: res.status, body: await res.json() });

// ---- Resend stub --------------------------------------------------------------
const sent = [];
let resendMode = 'ok';
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url) === 'https://api.resend.com/emails') {
    if (resendMode === 'fail') return new Response(JSON.stringify({ name: 'validation_error', message: 'The to address is invalid' }), { status: 422, headers: { 'Content-Type': 'application/json' } });
    if (resendMode === 'throw') throw new Error('connect ECONNREFUSED');
    sent.push({ body: JSON.parse(init.body), headers: init.headers });
    return new Response(JSON.stringify({ id: `fake-resend-${sent.length}` }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return realFetch(url, init);
};

const EMAIL = (extra = {}) => ({ to: 'robin@example.com', cc: [], subject: DECLINE_SUBJECT, body: 'Hi Robin,\n\nOutside our area. Sorry about that.', ...extra });
const PAYLOAD = (extra = {}) => ({ lead: 'L2001', outcome: 'LOST', reason: 'OUT-OF-AREA', note: null, email: EMAIL(), ...extra });
const post = (role, payload) => call('POST', '/api/event', { role, body: { action: 'lead_close', payload } }).then(asJson);
const evtKeys = () => [...env.FLEET_KV._m.keys()].filter((k) => k.startsWith('evt:')).sort();

console.log('decline self-test (D137)');

/* ================================================================ template (OT4) */

const P1 = "Thanks for reaching out about a rental. Unfortunately ";
const P1_TAIL = " is outside our local rental delivery area, so we're not able to help with this one. Sorry about that.";
const P2 = "If you're ever looking to purchase a machine, we'd be glad to put a quote together. We sell and ship new and used Factory Cat and Kodiak scrubbers and sweepers. Just reply to this email.";

await check('OT4 pre-fill: contact + a short site → "Hi <first>," and the site by name', () => {
  assert.deepEqual(declinePrefill({ contact: 'Robin Q Example', site: 'Duluth MN' }), {
    subject: 'Your rental request — Wisconsin Scrub & Sweep',
    body: `Hi Robin,\n\n${P1}Duluth MN${P1_TAIL}\n\n${P2}`,
  });
});

await check('OT4 pre-fill: no contact → "Hello,"', () => {
  for (const contact of [null, undefined, '', '   ']) {
    assert.equal(declinePrefill({ contact, site: 'Duluth MN' }).body, `Hello,\n\n${P1}Duluth MN${P1_TAIL}\n\n${P2}`, String(contact));
  }
});

await check('OT4 pre-fill: a site with a street number → "your location"', () => {
  assert.equal(declinePrefill({ contact: 'Robin Example', site: '1200 Harbor Way, Duluth MN' }).body,
    `Hi Robin,\n\n${P1}your location${P1_TAIL}\n\n${P2}`);
  assert.equal(declinePrefill({ contact: 'Robin Example', site: 'Duluth MN 55802' }).body,
    `Hi Robin,\n\n${P1}your location${P1_TAIL}\n\n${P2}`, 'any digit — a ZIP too');
});

await check('OT4 pre-fill: a site over 40 characters → "your location"; exactly 40 keeps it; no site → "your location"', () => {
  const long = 'The Far North Industrial Park of Someplace';   // 42
  assert.ok(long.length > 40);
  assert.equal(declinePrefill({ contact: 'Robin', site: long }).body, `Hi Robin,\n\n${P1}your location${P1_TAIL}\n\n${P2}`);
  const forty = 'A'.repeat(40);
  assert.ok(declinePrefill({ contact: 'Robin', site: forty }).body.includes(`Unfortunately ${forty} is outside`));
  assert.ok(declinePrefill({ contact: 'Robin', site: null }).body.includes('Unfortunately your location is outside'));
  assert.ok(declinePrefill(null).body.startsWith('Hello,\n\n'), 'no lead at all still pre-fills');
});

await check('OT4 render: HTML in the body is escaped; blank lines → paragraphs; banner on top, the quote signature under it; no PDF, link or pixel', () => {
  const sender = { name: 'Kevin Example', title: 'Territory Manager', mailbox: 'kevin@example.com', phone: '(555) 010-0001' };
  const { html, text } = renderDeclineEmail({ body: 'Hi <b>Robin</b> & co,\n\n<script>alert(1)</script>', sender, banner_url: 'https://pages.example/assets/wss-banner-1200.png' });
  assert.ok(html.includes('Hi &lt;b&gt;Robin&lt;/b&gt; &amp; co,'), 'tags and ampersands escaped');
  assert.ok(!html.includes('<script>') && html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.equal((html.match(/<p style="margin:0 0 14px 0;line-height:1.5">/g) || []).length, 2, 'two paragraphs');
  assert.ok(html.indexOf('wss-banner-1200.png') < html.indexOf('Hi &lt;b&gt;') && html.indexOf('Hi &lt;b&gt;') < html.indexOf('<strong>Kevin Example</strong>'), 'banner → message → signature');
  assert.ok(html.includes('Territory Manager') && html.includes('href="mailto:kevin@example.com"'), 'the quote signature row');
  assert.ok(!/\.pdf|o\.gif|Q\d{4}|QUOTE|width="1" height="1"/.test(html), 'no PDF, pixel or quote number');
  assert.equal((html.match(/<a /g) || []).length, 1, 'the only link is the sender’s mailto');
  assert.equal(text, `Hi <b>Robin</b> & co,\n\n<script>alert(1)</script>\n\n${signatureLines(sender).join('\n')}`, 'the plain part is the text as typed + the signature');
  const noBanner = renderDeclineEmail({ body: 'x', sender });
  assert.ok(!noBanner.html.includes('<img') && noBanner.html.includes('Wisconsin Scrub &amp; Sweep'), 'no banner URL → the name in the red bar');
});

/* ================================================================ Worker (OT5, OT6) */

await check('OT5 happy path: Resend from the sender (Reply-To + Bcc), X-WSS-Lead + lead-decline tag + idempotency key, THEN the event with result', async () => {
  const before = evtKeys().length;
  const r = await post('sales', PAYLOAD({ email: EMAIL({ cc: ['boss@example.com'] }) }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(sent.length, 1);
  const { body: mail, headers } = sent[0];
  assert.equal(mail.from, 'Kevin Example <kevin@example.com>');
  assert.deepEqual(mail.to, ['robin@example.com']);
  assert.deepEqual(mail.cc, ['boss@example.com']);
  assert.deepEqual(mail.bcc, ['kevin@example.com']);
  assert.equal(mail.reply_to, 'kevin@example.com');
  assert.equal(mail.subject, DECLINE_SUBJECT);
  assert.deepEqual(mail.headers, { 'X-WSS-Lead': 'L2001' });
  assert.deepEqual(mail.tags, [{ name: 'lead-decline', value: 'L2001' }]);
  assert.match(headers['Idempotency-Key'], /^lead-decline-L2001-[0-9a-f]{16}$/);
  assert.ok(!('attachments' in mail));
  const sender = JSON.parse(env.SENDERS).Kevin;
  const want = renderDeclineEmail({ body: EMAIL().body, sender: { mailbox: sender.mailbox, name: sender.name, title: sender.title, phone: sender.phone }, banner_url: 'https://fleet.wisconsinscrubandsweep.com/assets/wss-banner-1200.png' });
  assert.equal(mail.html, want.html, 'preview = send: the shared render, byte for byte');
  assert.equal(mail.text, want.text);
  // the stored event
  const e = r.body;
  assert.equal(e.action, 'lead_close'); assert.equal(e.actor, 'Kevin'); assert.equal(e.role, 'sales'); assert.equal(e.serial, null);
  assert.deepEqual(e.payload, { lead: 'L2001', outcome: 'LOST', reason: 'OUT-OF-AREA', note: null,
    email: { to: 'robin@example.com', cc: ['boss@example.com'], subject: DECLINE_SUBJECT, body: EMAIL().body } });
  assert.deepEqual(Object.keys(e.result).sort(), ['by', 'sent_at', 'subject', 'to']);
  assert.equal(e.result.by, 'Kevin'); assert.equal(e.result.to, 'robin@example.com'); assert.equal(e.result.subject, DECLINE_SUBJECT);
  assert.ok(/^\d{4}-\d{2}-\d{2}T.*Z$/.test(e.result.sent_at), 'UTC ISO');
  assert.equal(evtKeys().length, before + 1);
  assert.deepEqual(await env.FLEET_KV.get(`evt:${e.id}`, 'json'), e, 'stored as returned');
  const data = await asJson(await call('GET', '/api/data', { role: 'sales' }));
  assert.ok(data.body.pending.some((p) => p.id === e.id && p.result && p.result.sent_at), 'it rides pending[] like any other tap');
});

await check('OT5: a Resend refusal (or an unreachable Resend) is a 500 with the message — nothing stored, nothing closed', async () => {
  const before = evtKeys();
  for (const mode of ['fail', 'throw']) {
    resendMode = mode;
    const n = sent.length;
    const r = await post('owner', PAYLOAD({ lead: 'L2002', email: EMAIL({ to: 'ops@example.com' }) }));
    assert.equal(r.status, 500);
    assert.ok(r.body.error.includes(mode === 'fail' ? 'The to address is invalid' : 'ECONNREFUSED'), r.body.error);
    assert.deepEqual(evtKeys(), before, 'no event');
    assert.equal(sent.length, n);
  }
  resendMode = 'ok';
});

await check('OT5 refusals: service / intake 403, no sender 403, no RESEND_API_KEY 503 — nothing sent, nothing stored', async () => {
  const before = evtKeys();
  const n = sent.length;
  for (const [role, status] of [['service', 403], ['intake', 403], ['nosender', 403]]) {
    const r = await post(role, PAYLOAD({ lead: 'L2002' }));
    assert.equal(r.status, status, `${role}: ${JSON.stringify(r.body)}`);
  }
  const key = env.RESEND_API_KEY;
  delete env.RESEND_API_KEY;
  try {
    assert.equal((await post('sales', PAYLOAD({ lead: 'L2002' }))).status, 503);
  } finally { env.RESEND_API_KEY = key; }
  assert.deepEqual(evtKeys(), before);
  assert.equal(sent.length, n);
});

await check('OT5 refusals: email on DEAD / SPAM or another reason → 400; unknown key in email → 400; bad to / cc / subject / body → 400', async () => {
  const before = evtKeys();
  const n = sent.length;
  const r400 = async (payload, hint) => {
    const r = await post('sales', payload);
    assert.equal(r.status, 400, `${hint}: ${JSON.stringify(r.body)}`);
    assert.ok(String(r.body.error).includes(hint), `${hint} — got ${r.body.error}`);
  };
  await r400(PAYLOAD({ outcome: 'DEAD', reason: null }), 'LOST / OUT-OF-AREA');
  await r400(PAYLOAD({ outcome: 'SPAM', reason: null }), 'LOST / OUT-OF-AREA');
  await r400(PAYLOAD({ reason: 'PRICE' }), 'LOST / OUT-OF-AREA');
  await r400(PAYLOAD({ reason: 'OTHER' }), 'LOST / OUT-OF-AREA');
  await r400(PAYLOAD({ reason: null }), 'LOST / OUT-OF-AREA');
  await r400(PAYLOAD({ outcome: 'WON' }), 'outcome must be one of');
  await r400(PAYLOAD({ email: EMAIL({ attachments: [] }) }), 'email does not take attachments');
  await r400(PAYLOAD({ email: EMAIL({ html: '<b>x</b>' }) }), 'email does not take html');
  await r400(PAYLOAD({ email: 'robin@example.com' }), 'email must be an object');
  await r400(PAYLOAD({ email: EMAIL({ to: 'not-an-email' }) }), 'email.to is not an email address');
  await r400(PAYLOAD({ email: EMAIL({ to: '' }) }), 'email.to is required');
  await r400(PAYLOAD({ email: EMAIL({ cc: ['a@example.com', 'bad'] }) }), 'email.cc[1]');
  await r400(PAYLOAD({ email: EMAIL({ cc: 'a@example.com' }) }), 'email.cc must be a list');
  await r400(PAYLOAD({ email: EMAIL({ cc: Array.from({ length: 6 }, (_, i) => `c${i}@example.com`) }) }), 'limited to 5');
  await r400(PAYLOAD({ email: EMAIL({ subject: '' }) }), 'email.subject is required');
  await r400(PAYLOAD({ email: EMAIL({ subject: 'x'.repeat(201) }) }), 'email.subject is too long');
  await r400(PAYLOAD({ email: EMAIL({ body: '   ' }) }), 'email.body is required');
  await r400(PAYLOAD({ email: EMAIL({ body: 'x'.repeat(4001) }) }), 'email.body is too long');
  assert.equal((await post('sales', PAYLOAD({ email: EMAIL({ subject: 'x'.repeat(200), body: 'y'.repeat(4000) }), lead: 'L2002' }))).status, 201, 'the bounds are inclusive');
  assert.equal(evtKeys().length, before.length + 1, 'only the in-bounds one stored');
  assert.equal(sent.length, n + 1);
});

await check('OT5: the lead must be OPEN in the current snapshot — refused the way quote_send refuses it', async () => {
  const n = sent.length;
  const gone = await post('sales', PAYLOAD({ lead: 'L2003' }));
  assert.equal(gone.status, 400); assert.ok(gone.body.error.includes('lead L2003 is LOST'), gone.body.error);
  const nope = await post('sales', PAYLOAD({ lead: 'L9999' }));
  assert.equal(nope.status, 400); assert.ok(nope.body.error.includes('not on the board'), nope.body.error);
  assert.equal(sent.length, n, 'nothing sent');
});

await check('a plain lead_close (no email) is unchanged: stored as before, no result, no send — and still undoable; OUT-OF-AREA is a legal reason on it (the chip path)', async () => {
  const n = sent.length;
  const plain = await post('sales', { lead: 'L2004', outcome: 'LOST', reason: 'OUT-OF-AREA', note: 'declined by phone' });
  assert.equal(plain.status, 201, JSON.stringify(plain.body));
  assert.deepEqual(plain.body.payload, { lead: 'L2004', outcome: 'LOST', reason: 'OUT-OF-AREA', note: 'declined by phone' });
  assert.ok(!('result' in plain.body));
  const price = await post('sales', { lead: 'L2004', outcome: 'LOST', reason: 'PRICE', note: null });
  assert.equal(price.status, 201);
  assert.deepEqual(price.body.payload, { lead: 'L2004', outcome: 'LOST', reason: 'PRICE', note: null });
  const nulled = await post('sales', { lead: 'L2004', outcome: 'DEAD', reason: null, note: null, email: null });
  assert.equal(nulled.status, 201, '`email: null` is no email');
  assert.equal(sent.length, n, 'no email for any of them');
  assert.equal((await post('sales', { lead: 'L2004', outcome: 'LOST', reason: 'FARAWAY' })).status, 400, 'reasons stay an enum');
  const undo = await call('DELETE', `/api/event/${encodeURIComponent(plain.body.id)}`, { role: 'sales' });
  assert.equal(undo.status, 200);
  assert.equal(await env.FLEET_KV.get(`evt:${plain.body.id}`), null);
});

await check('OT6: DELETE on a sent decline → 403 and the event stays (even for the sender)', async () => {
  const r = await post('owner', PAYLOAD({ lead: 'L2004', email: EMAIL({ to: 'plain@example.com' }) }));
  assert.equal(r.status, 201);
  const del = await asJson(await call('DELETE', `/api/event/${encodeURIComponent(r.body.id)}`, { role: 'owner' }));
  assert.equal(del.status, 403); assert.ok(del.body.error.includes('cannot be undone'), del.body.error);
  assert.ok(await env.FLEET_KV.get(`evt:${r.body.id}`), 'still there for the engine');
});

await check('T-17: an identical retry while the first close is pending → 200 with THAT event; nothing new stored, no second send', async () => {
  const p = PAYLOAD({ lead: 'L2002', email: EMAIL({ to: 'ops@example.com' }) });
  const n = sent.length;
  const first = await post('sales', p);
  assert.equal(first.status, 201);
  const keys = evtKeys();
  const again = await post('sales', p);
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, first.body, 'the stored event, whole');
  assert.deepEqual(evtKeys(), keys, 'nothing new stored');
  assert.equal(sent.length, n + 1, 'one email');
  const other = await post('sales', PAYLOAD({ lead: 'L2001', email: EMAIL({ to: 'ops@example.com' }) }));
  assert.equal(other.status, 201, 'the same email on another lead is its own decline');
});

await check('D143: a decline against a BACKBURNER lead → 400 naming the status, nothing sent, nothing stored; an email on a park → 400', async () => {
  const before = evtKeys();
  const n = sent.length;
  const r = await post('sales', PAYLOAD({ lead: 'L2005', email: EMAIL({ to: 'parked@example.com' }) }));
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.ok(r.body.error.includes('BACKBURNER'), r.body.error);
  const park = await post('sales', { lead: 'L2001', outcome: 'BACKBURNER', reason: null, note: 'call in March', until: '2027-03-01', email: EMAIL() });
  assert.equal(park.status, 400, JSON.stringify(park.body));
  assert.ok(park.body.error.includes('LOST / OUT-OF-AREA'), park.body.error);
  assert.deepEqual(evtKeys(), before);
  assert.equal(sent.length, n);
});

globalThis.fetch = realFetch;
console.log(`${passed} checks passed.`);
