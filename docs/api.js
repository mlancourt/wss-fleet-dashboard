/* Data-source layer for WSS Fleet.
 *
 * Pure on purpose: takes the page URL, the token, and a fetch — touches no DOM,
 * so tools/selftest-api.mjs can drive it against a fake Worker.
 *
 * Three calls out: loadData (read), postEvent + deleteEvent (proposals), and
 * uploadDoc (bytes — the only one that does not send JSON).
 *
 * Two sources:
 *   api   the Worker. Identity (me.role) comes ONLY from the server's response.
 *   mock  docs/mock/*.json — fake data for development. Exists only where the
 *         API isn't wired or the page is on localhost. On a real host with a
 *         real API, ?mock= / ?role= / ?pending= / ?age= are inert.
 */

// Set at M2 to the deployed Worker origin, e.g.
//   'https://wss-fleet-worker.mlancourt.workers.dev'
// Empty string = not wired yet (mock mode only).
export const API_BASE = 'https://wss-fleet-worker.mlancourt.workers.dev';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '']);

export function isLocalHost(url) {
  return LOCAL_HOSTS.has(new URL(url).hostname);
}

/**
 * Which Worker to talk to. On localhost a stored override (set via ?api=…,
 * see app.js) lets the page hit `wrangler dev`; anywhere else it is API_BASE,
 * full stop — the URL cannot redirect a real user's traffic.
 */
export function resolveApiBase(url, override) {
  if (override && isLocalHost(url) && /^https?:\/\//.test(override)) return override.replace(/\/+$/, '');
  return API_BASE;
}

// The fake snapshots in docs/mock. `legacy` is the schema-2 file, kept for one
// release so the cutover can be rehearsed against the old shape.
const MOCK_VARIANTS = new Set(['full', 'empty', 'legacy']);

/**
 * 'full' | 'empty' | 'legacy' | null. The gate: with an API wired and a
 * non-local host this is always null, so nothing downstream can be steered
 * from the URL.
 */
export function mockVariant(url, apiBase = API_BASE) {
  if (apiBase && !isLocalHost(url)) return null;
  const v = new URL(url).searchParams.get('mock');
  return MOCK_VARIANTS.has(v) ? v : null;
}

function fail(code, message) {
  const e = new Error(message || code);
  e.code = code;
  return e;
}

const defaultFetch = (...args) => globalThis.fetch(...args);

/* ---- T-07: every fetch gives up ------------------------------------------
 * One bar of LTE in a warehouse is the design case, and a fetch with no
 * deadline can hang for minutes: ↻ spins, a stage tap waits on the read, the
 * composer sits on "Loading…". Every call here aborts after TIMEOUT_MS (the
 * document upload after UPLOAD_TIMEOUT_MS — a 10 MB PDF on a slow uplink needs
 * the time) and lands in the caller's ordinary error path. `timeoutMs` on the
 * ctx overrides both — the test seam. */
export const TIMEOUT_MS = 15000;
export const UPLOAD_TIMEOUT_MS = 120000;

export function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  if (typeof AbortController === 'undefined') return undefined;
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  if (t && typeof t.unref === 'function') t.unref();
  return c.signal;
}
const isAbort = (err) => !!err && (err.name === 'TimeoutError' || err.name === 'AbortError');
const timeoutText = (ms) => `No answer in ${Math.round(ms / 1000)} s — check your signal and try again.`;

/** fetch with a deadline. A timeout throws code 'timeout' with words a person can act on. */
async function timedFetch(fetch, url, init, ms) {
  try {
    return await fetch(url, { ...init, signal: timeoutSignal(ms) });
  } catch (err) {
    if (isAbort(err)) throw fail('timeout', timeoutText(ms));
    throw err;
  }
}
/** res.json() under the same deadline — the body can stall after the headers. */
async function timedJson(res, ms) {
  try { return await res.json(); } catch (err) {
    if (isAbort(err)) throw fail('timeout', timeoutText(ms));
    throw err;
  }
}

/* T-15: Safari with "Block All Cookies" throws on the bare property access
 * `globalThis.localStorage`, so it can never sit in a default parameter. The
 * caches below work without storage — they just fetch. */
function defaultStorage() {
  try { return globalThis.localStorage || null; } catch (_) { return null; }
}

/**
 * -> { me, snapshot, pending, source }
 * Throws Error with .code: 'no-token' | 'no-api' | 'bad-token' | 'error'
 */
export async function loadData({ url, token, apiBase = API_BASE, fetch = defaultFetch, timeoutMs = TIMEOUT_MS }) {
  const variant = mockVariant(url, apiBase);
  if (variant) return loadMock(url, variant, fetch, timeoutMs);

  if (!token) throw fail('no-token');
  if (!apiBase) throw fail('no-api');

  // Token in the Authorization header, never the URL.
  const res = await timedFetch(fetch, `${apiBase}/api/data`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  }, timeoutMs);
  if (res.status === 401) throw fail('bad-token');
  if (res.status === 503) throw fail('no-snapshot');   // Worker is up, engine hasn't published yet
  if (!res.ok) throw fail('error', `API ${res.status}`);
  const body = await timedJson(res, timeoutMs);

  // `pending` rides along with /api/data, so the header count needs no second
  // round-trip to /api/health — same number, one less request on bad LTE.
  return { me: body.me, snapshot: body.snapshot, pending: body.pending || [], source: 'api' };
}

async function loadMock(url, variant, fetch, timeoutMs = TIMEOUT_MS) {
  const params = new URL(url).searchParams;
  const res = await timedFetch(fetch, `mock/mock-${variant}.json`, { cache: 'no-store' }, timeoutMs);
  if (!res.ok) throw fail('error', `mock file ${res.status} — run: npm run mock`);
  const snapshot = await res.json();

  // Mock-only knobs, so states the snapshot can't express are still reviewable:
  //   ?pending=1  load sample unapplied events -> pending badges
  //   ?age=48     backdate generated_at N hours -> the >36h stale warning
  //   ?role=sales pretend to be someone else   -> which write buttons appear
  let pending = [];
  if (params.get('pending')) {
    pending = await fetch('mock/mock-pending.json', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : []))
      .catch(() => []);
  }
  const age = Number(params.get('age'));
  if (age > 0 && snapshot.meta) {
    snapshot.meta.generated_at = new Date(Date.now() - age * 3600000).toISOString();
  }

  // A real name per role. "Mock User" used to stand in here, which made every
  // "is this mine?" question unanswerable in mock mode (D46) and quietly widened
  // the driver picker, since the name matched nobody in DRIVERS.
  const role = params.get('role') || 'owner';
  const MOCK_NAME = { owner: 'Matt', sales: 'Kevin', service: 'Josh' };
  return {
    me: { name: MOCK_NAME[role] || 'Matt', role },
    snapshot,
    pending,
    source: `mock:${variant}`,
  };
}

/**
 * DELETE /api/event/<id> — undo an unapplied event of your own (D46).
 * Throws with `.status` set so the caller can tell 403 from 404: they mean very
 * different things to the person who tapped.
 */
export async function deleteEvent({ url, token, apiBase = API_BASE, fetch = defaultFetch, timeoutMs = TIMEOUT_MS }, id) {
  if (mockVariant(url, apiBase)) throw fail('mock', 'Mock mode — writes are disabled.');
  if (!token) throw fail('no-token', 'No token.');
  if (!id) throw fail('error', 'No event id.');
  const res = await timedFetch(fetch, `${apiBase}/api/event/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  }, timeoutMs);
  if (res.ok) return timedJson(res, timeoutMs);
  const e = fail('error', `Undo failed (${res.status})`);
  e.status = res.status;
  throw e;
}

/**
 * What each refusal MEANS to the person holding the phone. A tech who just
 * watched a photo fail needs "Too big (max 10 MB)", not "Upload failed (413)" —
 * the first tells him to shoot it again, the second tells him nothing.
 */
const UPLOAD_MSG = {
  400: 'That file was rejected — check the name and try again.',
  401: 'Your link has expired — ask Matt for a new one.',
  413: 'Too big (max 10 MB)',
  415: 'PDF or photo only',
};

/**
 * POST /api/doc — put a document UP (S2). The bytes go here and ONLY here; the
 * `doc_attach` event that follows carries just the id the Worker computed.
 *
 * The client never names an id: the Worker hashes the bytes and that is the id,
 * which is also why sending the same file twice is one document and not two.
 *
 * -> { id, bytes, existed } — `existed: true` means those exact bytes were
 *    already in the store (a double tap, or a retry that actually got through
 *    the first time and lost only the response).
 */
export async function uploadDoc({ url, token, apiBase = API_BASE, fetch = defaultFetch, timeoutMs = UPLOAD_TIMEOUT_MS }, doc) {
  if (mockVariant(url, apiBase)) throw fail('mock', 'Mock mode — documents live on the Worker.');
  if (!token) throw fail('no-token', 'No token.');
  if (!apiBase) throw fail('no-api', 'No Worker to upload to.');

  const res = await timedFetch(fetch, `${apiBase}/api/doc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': doc.mime,
      // Header values must be Latin-1: a filename with an em-dash or an accent
      // makes fetch() throw before the request leaves. The caller sanitises,
      // this is the backstop.
      'X-Doc-Name': asciiHeader(doc.name),
      'X-Doc-Record': doc.record,
      'X-Doc-Kind': doc.kind,
    },
    body: doc.blob,
  }, timeoutMs);
  if (res.ok) return timedJson(res, timeoutMs);
  const e = fail('error', UPLOAD_MSG[res.status] || `Upload failed (${res.status})`);
  e.status = res.status;
  throw e;
}

const asciiHeader = (v) => String(v == null ? '' : v).replace(/[^\u0020-\u007E]/g, '_').replace(/["\\]/g, '_').slice(0, 120);

/** POST /api/event. Returns the stored event as the Worker stamped it. */
export async function postEvent({ url, token, apiBase = API_BASE, fetch = defaultFetch, timeoutMs = TIMEOUT_MS }, action, serial, payload) {
  if (mockVariant(url, apiBase)) throw fail('mock', 'Mock mode — writes are disabled.');
  if (!token) throw fail('no-token', 'No token.');
  let res;
  try {
    res = await fetch(`${apiBase}/api/event`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, serial, payload }),
      signal: timeoutSignal(timeoutMs),
    });
  } catch (err) {
    // No answer at all — the Worker may or may not have it. Same words as before; the code says which kind.
    // T-07: a timeout is the same kind — the request may have landed.
    throw fail('network', isAbort(err) ? timeoutText(timeoutMs) : ((err && err.message) || 'Network error'));
  }
  if (!res.ok) {
    // D77: a 4xx carries the Worker's own reason — say it, don't just say "400".
    // D83: so does a 5xx from quote_send ("Resend refused the send: …").
    let why = '';
    if (res.status >= 400 && res.status < 600 && typeof res.json === 'function') {
      try { const b = await res.json(); why = b && typeof b.error === 'string' ? b.error : ''; } catch (_) { /* no body */ }
    }
    const e = fail('error', why ? `Event rejected (${res.status}): ${why}` : `Event rejected (${res.status})`);
    e.status = res.status;
    e.why = why;
    throw e;
  }
  // The Worker answered 2xx, so the event is stored; a body that never arrives is still "no answer".
  try { return await res.json(); } catch (err) {
    throw fail('network', isAbort(err) ? timeoutText(timeoutMs) : ((err && err.message) || 'Network error'));
  }
}

/* ---- D83: the quote composer's catalog ----------------------------------
 * GET /api/catalog (sales/owner). Cached in memory for the page, and for 24 h
 * in localStorage keyed by its `built` stamp — a phone on one bar should not
 * pull 180 KB every time Kevin opens a quote. Mock mode reads the FAKE file.
 */
export const CATALOG_KEY = 'wss.quote.catalog';
export const CATALOG_TTL_MS = 24 * 3600 * 1000;
let catalogMem = null;

export async function loadCatalog({ url, token, apiBase = API_BASE, fetch = defaultFetch, storage = defaultStorage(), now = Date.now(), timeoutMs = TIMEOUT_MS }, { force = false } = {}) {
  if (catalogMem && !force) return catalogMem;
  if (mockVariant(url, apiBase)) {
    const res = await timedFetch(fetch, 'mock/mock-catalog.json', { cache: 'no-store' }, timeoutMs);
    if (!res.ok) throw fail('error', `mock catalog ${res.status} — run: npm run mock`);
    catalogMem = await res.json();
    return catalogMem;
  }
  if (!force) {
    try {
      const hit = JSON.parse(storage.getItem(CATALOG_KEY) || 'null');
      if (hit && hit.data && hit.built === hit.data.built && now - hit.at < CATALOG_TTL_MS) { catalogMem = hit.data; return catalogMem; }
    } catch (_) { /* storage blocked or junk — fetch */ }
  }
  if (!token) throw fail('no-token', 'No token.');
  const res = await timedFetch(fetch, `${apiBase}/api/catalog`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' }, timeoutMs);
  if (res.status === 403) throw fail('forbidden', 'Quotes are Kevin\'s and Matt\'s.');
  if (res.status === 503) throw fail('no-catalog', 'the catalog has not been published yet');
  if (!res.ok) throw fail('error', `catalog ${res.status}`);
  catalogMem = await timedJson(res, timeoutMs);
  try { storage.setItem(CATALOG_KEY, JSON.stringify({ at: now, built: catalogMem.built, data: catalogMem })); } catch (_) { /* full or blocked */ }
  return catalogMem;
}

/* ---- D115: customers ------------------------------------------------------
 * GET /api/customers (owner/sales/service since D128) → the index `{built, count, customers[]}`;
 * GET /api/customer/<id> → one card. Same shape as the catalog pair: the index
 * is cached in page memory + localStorage keyed by `built` (24 h, the D109
 * recheck is the caller's), cards in page memory for the session. Mock mode
 * reads docs/mock/mock-customers.json (FAKE names — hard rule 1).
 */
export const CUSTOMERS_KEY = 'wss.customers.index';
export const CUSTOMERS_TTL_MS = 24 * 3600 * 1000;
let customersMem = null;
const customerMem = new Map();

async function mockCustomers(fetch, timeoutMs = TIMEOUT_MS) {
  const res = await timedFetch(fetch, 'mock/mock-customers.json', { cache: 'no-store' }, timeoutMs);
  if (!res.ok) throw fail('error', `mock customers ${res.status} — run: npm run mock`);
  return res.json();
}

export async function loadCustomers({ url, token, apiBase = API_BASE, fetch = defaultFetch, storage = defaultStorage(), now = Date.now(), timeoutMs = TIMEOUT_MS }, { force = false } = {}) {
  if (customersMem && !force) return customersMem;
  if (mockVariant(url, apiBase)) {
    const m = await mockCustomers(fetch, timeoutMs);
    customersMem = m.index;
    return customersMem;
  }
  if (!force) {
    try {
      const hit = JSON.parse(storage.getItem(CUSTOMERS_KEY) || 'null');
      if (hit && hit.data && hit.built === hit.data.built && now - hit.at < CUSTOMERS_TTL_MS) { customersMem = hit.data; return customersMem; }
    } catch (_) { /* storage blocked or junk — fetch */ }
  }
  if (!token) throw fail('no-token', 'No token.');
  const res = await timedFetch(fetch, `${apiBase}/api/customers`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' }, timeoutMs);
  if (res.status === 403) throw fail('forbidden', 'Customer history isn\'t open to this link.');
  if (res.status === 503) throw fail('no-customers', 'Customers aren\'t published yet.');
  if (res.status === 404) throw fail('no-customers', 'Customers aren\'t published yet.');   // a pre-D115 Worker
  if (!res.ok) throw fail('error', `customers ${res.status}`);
  customersMem = await timedJson(res, timeoutMs);
  try { storage.setItem(CUSTOMERS_KEY, JSON.stringify({ at: now, built: customersMem.built, data: customersMem })); } catch (_) { /* full or blocked */ }
  return customersMem;
}

export async function loadCustomer({ url, token, apiBase = API_BASE, fetch = defaultFetch, timeoutMs = TIMEOUT_MS }, id, { force = false } = {}) {
  const key = String(id);
  if (customerMem.has(key) && !force) return customerMem.get(key);
  let c;
  if (mockVariant(url, apiBase)) {
    const m = await mockCustomers(fetch, timeoutMs);
    c = (m.cards && m.cards[key]) || null;
    if (!c) throw fail('not-found', `customer ${key} is not in the mock`);
  } else {
    if (!token) throw fail('no-token', 'No token.');
    const res = await timedFetch(fetch, `${apiBase}/api/customer/${encodeURIComponent(key)}`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' }, timeoutMs);
    if (res.status === 403) throw fail('forbidden', 'Customer history isn\'t open to this link.');
    if (res.status === 404) throw fail('not-found', `Customer ${key} isn't published.`);
    if (res.status === 503) throw fail('no-customers', 'Customers aren\'t published yet.');
    if (!res.ok) throw fail('error', `customer/${key} ${res.status}`);
    c = await timedJson(res, timeoutMs);
  }
  customerMem.set(key, c);
  return c;
}

/* ---- D142: one sent quote, read back for Revise ----------------------------
 * GET /api/quote/<Qn> → {number, lead, date, to, cc, lines, tax, valid_days} — the Worker's own record of
 * what was sent. Never cached: a Revise always reads the record fresh.
 */
export async function loadQuote({ url, token, apiBase = API_BASE, fetch = defaultFetch, timeoutMs = TIMEOUT_MS }, number) {
  if (mockVariant(url, apiBase)) throw fail('error', 'The mock board has no sent quotes to revise.');
  if (!token) throw fail('no-token', 'No token.');
  const res = await timedFetch(fetch, `${apiBase}/api/quote/${encodeURIComponent(number)}`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' }, timeoutMs);
  if (res.status === 403) throw fail('forbidden', 'Quotes are Kevin\'s and Matt\'s.');
  if (res.status === 404) throw fail('not-found', `${number} isn't on file with the Worker.`);
  if (!res.ok) throw fail('error', `quote/${number} ${res.status}`);
  return timedJson(res, timeoutMs);
}

/* ---- v1.3 (D91): one machine's full record ---------------------------------
 * GET /api/catalog/<key> → the machine with `specs` + `description`, which the
 * list leaves off. Fetched when Kevin picks a machine so the preview's listing
 * card is the one that sends; cached in page memory for the session.
 */
const machineMem = new Map();
export async function loadMachine({ url, token, apiBase = API_BASE, fetch = defaultFetch, timeoutMs = TIMEOUT_MS }, key) {
  if (machineMem.has(key)) return machineMem.get(key);
  let m;
  if (mockVariant(url, apiBase)) {
    const res = await timedFetch(fetch, 'mock/mock-catalog.json', { cache: 'no-store' }, timeoutMs);
    if (!res.ok) throw fail('error', `mock catalog ${res.status}`);
    const cat = await res.json();
    m = [...(cat.machines || []), ...(cat.rentals || [])].find((x) => x && x.key === key) || null;   // D100: rentals by key too
    if (!m) throw fail('error', `${key} is not in the mock catalog`);
  } else {
    if (!token) throw fail('no-token', 'No token.');
    const res = await timedFetch(fetch, `${apiBase}/api/catalog/${encodeURIComponent(key)}`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' }, timeoutMs);
    if (res.status === 403) throw fail('forbidden', 'Quotes are Kevin\'s and Matt\'s.');
    if (!res.ok) throw fail('error', `catalog/${key} ${res.status}`);
    m = await timedJson(res, timeoutMs);
  }
  machineMem.set(key, m);
  return m;
}
