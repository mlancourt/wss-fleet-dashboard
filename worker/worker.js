/**
 * WSS Fleet Worker — the entire API in one file, so a Cloudflare-dashboard
 * paste-deploy stays possible as a fallback to `wrangler deploy`.
 *
 * Bindings (wrangler.toml):
 *   FLEET_KV        KV namespace: `snapshot`, `tokens`, `evt:<utc-iso>:<rand6>`,
 *                   `doc:<id>` + `docmeta:<id>` (schema 6 — the document cache)
 * Secrets / vars:
 *   ADMIN_SECRET    `wrangler secret put ADMIN_SECRET` (local dev: worker/.dev.vars)
 *   ALLOW_LOCALHOST "1" to accept http://localhost:* origins (dev only, via .dev.vars)
 *
 * Rules this file enforces (see CLAUDE.md):
 *   - Crew auth = opaque token (Bearer header or ?t=) looked up in the KV `tokens` map.
 *   - Admin auth = X-Admin-Secret, constant-time compared. No secret set → nothing admin works.
 *   - Events are proposals: shape + role are validated here, business state is NOT
 *     (that's the vault's job). One KV key per event, never a shared array.
 *   - ack deletes only the ids it is handed. There is no "delete all".
 *   - a crew member may DELETE their OWN pending event and nobody else's; owner
 *     has no override (D46). Deleting is the only way an event leaves KV other
 *     than the engine acking it.
 *   - Token values are never logged and never echoed back.
 *   - The doc store is a CACHE, not an archive: the vault is the archive and may
 *     wipe and rebuild this at any time. A doc id IS the SHA-256 prefix of its
 *     bytes, so the Worker recomputes the hash on every write and refuses a
 *     mismatch — the id in the URL is never trusted. Docs are immutable; no
 *     client ever sees a storage key, only /api/doc/<id>. Doc bytes are never
 *     logged.
 *
 * D83 (2026-10-08) — machine quotes. Three things here are new in kind:
 *   - `quote_send` is the ONE action this Worker ACTS on rather than only
 *     storing (ruled 10/8): it renders the PDF, sends the email through Resend,
 *     and only then writes the event. The engine is hourly; a quote that leaves
 *     50 minutes after the tap is slower than Machinio. It still holds no
 *     business rules — it renders what it was handed and records what it did.
 *   - /q/<token>.pdf and /q/<token>/o.gif are the first routes with NO auth:
 *     the 32-hex token is the auth. They mint `quote_view` events as actor
 *     `customer`; that action is never accepted on POST /api/event.
 *   - this file now imports: pdf-lib (via quote-pdf.js) and the email template
 *     shared with the page (../docs/quote-email.js). A dashboard paste-deploy
 *     needs the bundle: `npx wrangler deploy --dry-run --outdir dist`.
 *
 * D137 (2026-11-30) — the second action acted on here: a `lead_close` carrying an
 * `email` block (LOST / OUT-OF-AREA, sales + owner) sends the out-of-territory
 * decline through the quote's own Resend path, and only then stores the event
 * with `result {sent_at, by, to, subject}`. A `lead_close` without `email` is
 * stored exactly as before. A sent one has no Undo.
 */

import { renderQuoteEmail, quoteTotals, defaultSubject, QUOTE_LINE_KINDS, NUMBER_PLACEHOLDER, DEFAULT_VALID_DAYS, BANNER_PATH, safeListingUrl, RENTAL_TERMS, renderDeclineEmail, isTaxRate } from '../docs/quote-email.js';
import { overlayLeads } from '../docs/quotes.js';
import { renderQuotePdf } from './quote-pdf.js';
import { sweepCommission, isCommissionKey } from './commission.js';

// D82 (2026-10-07) — `intake`: a write-only token for an unattended web surface (the
// site's WSS Chat, token name "Website-Chat"). It may OPEN a lead or a ticket and do
// nothing else: no other action, no GET /api/data, /api/health or /api/doc, no undo.
// A compromised chat path can add rows to the board; it can never read, edit or close one.
const ROLES = new Set(['owner', 'sales', 'service', 'intake']);
const ALL_ROLES = new Set(['owner', 'sales', 'service']);
const OPEN_ROLES = new Set([...ALL_ROLES, 'intake']);   // D82: the two actions intake may take
const ACTION_ROLES = {
  reserve: new Set(['owner', 'sales']),
  release: new Set(['owner', 'sales']),
  readiness: new Set(['owner', 'service']),
  // schema 3. Anyone may open a ticket, note/assign/schedule it, or work the
  // dispatch board. Stage changes are narrowed inside cleanPayload (a
  // ticket_update carrying `stage` needs service/owner); cancel is Matt's.
  ticket_open: OPEN_ROLES,
  ticket_update: ALL_ROLES,
  dispatch_add: ALL_ROLES,
  dispatch_claim: ALL_ROLES,
  dispatch_done: ALL_ROLES,
  dispatch_cancel: new Set(['owner']),
  // schema 5 (Leads spec §5). Anyone may write a lead down — a tech who takes
  // the call is the person who has the customer on the line. Working it is
  // Kevin's and Matt's: a `lead_update` from `service` may carry a note and
  // nothing else (narrowed inside cleanPayload), and closing is theirs alone.
  lead_open: OPEN_ROLES,
  lead_update: ALL_ROLES,
  lead_close: new Set(['owner', 'sales']),
  // schema 6 / S2 (approved 2026-09-08). The TENTH action, and open to
  // everyone: the person holding the phone in front of the machine is the
  // person who has the photo. The binary never rides in the event — the file
  // goes to POST /api/doc first and this carries only its id.
  doc_attach: ALL_ROLES,
  // D77 (approved 2026-09-30) — the SIXTEENTH action: take a crew upload off
  // the wrong ticket or lead. Everyone, like doc_attach. The engine cuts the
  // row off the record and KEEPS the file — the id is the content hash, and its
  // sweep would re-file a deleted crew doc onto the very record it came off.
  doc_detach: ALL_ROLES,
  // D64 (2026-09-24) — the FOURTEENTH action. One action, three verbs on the
  // agreement: OUT (a customer drove it away), OFF-RENT (stop the clock) and IN
  // (back in the shop). Kevin's and Matt's: a rental is a sales record.
  rental_update: new Set(['owner', 'sales']),
  // D65 (2026-09-24) — the FIFTEENTH action. An internal work order on a fleet
  // unit: parts + labor, and the W-number is the vendor PO. Open to everyone at
  // the action level — the tech with the machine apart is the one who knows the
  // part number. The owner-only verbs (ORDERED, CLOSE) and the service/owner
  // ones (IN-TRANSIT, DELIVERED, a cancelled line) are narrowed in cleanPayload.
  work_order: ALL_ROLES,
  // D69 (2026-09-27): the D67 `inspection` action is RETIRED — the sheet is a
  // section of the work order now (`work_order` INSPECT). Fifteen actions. A
  // stale phone posting `inspection` gets "unknown action" (400) from here and
  // a pointer from the engine if one ever slipped through. D77 adds doc_detach
  // above: sixteen.
  // D83 (2026-10-08) — the SEVENTEENTH action, and the only one acted on here:
  // see quoteSend(). Kevin's and Matt's — a quote names a price. (`quote_view`
  // is NOT here on purpose: only this Worker mints it, from the customer routes.)
  quote_send: new Set(['owner', 'sales']),
  // D88 (2026-10-13) — the parts sales tab: three actions, shaped on lead_*.
  // TWENTY actions. Anyone may write a parts request down (the tech on the
  // phone with the customer is the one who heard it); working it is Kevin's and
  // Matt's — `service` may add a note to an order and nothing else (narrowed in
  // cleanPayload), and closing is theirs. ORDERED (money leaves the building)
  // and COMPLETE (names the invoice) are Matt's alone, narrowed there too.
  parts_open: OPEN_ROLES,   // D99: the site chat (intake) opens parts orders too — add a row, never read/edit/close one
  parts_update: ALL_ROLES,
  parts_close: new Set(['owner', 'sales']),
  // D127 (2026-11-09) — the TWENTY-FIRST action: a shop-stock restock (the
  // K-number is the vendor PO). Anyone on the crew may ask for stock parts —
  // the tech at the empty bin is the one who knows — never `intake`. ORDERED
  // (money leaves the building) is Matt's; a box on the move or on the shelf
  // is the techs' too — narrowed in cleanPayload, the D65 matrix.
  stock_order: ALL_ROLES,
  // D131 (2026-11-11) — the TWENTY-SECOND action: "List on website", the box on
  // the unit. Matt's alone — it puts a machine and a price on the public site.
  // {serial, listed, price?}; the engine writes the unit's `listing:` block. The
  // unit's PHOTOS are not this action: they are ordinary crew docs on a
  // `U-<serial>` record (POST /api/doc + doc_attach / doc_detach, any role).
  unit_listing: new Set(['owner']),
  // D134 (2026-11-18) — the TWENTY-THIRD action: hours on a ticket, the work
  // order's labor entry ({ticket, date?, who, hours, kind?, note?}, no damage).
  // The techs' and Matt's — the people who did the work, like a stage move.
  // The same release puts optional `hours` on a ticket stage move and on
  // dispatch_done. The date gate (2027-01-01) and who it binds (everyone but
  // the owner, on a ticket) are the ENGINE's — this file checks shape only.
  ticket_labor: new Set(['owner', 'service']),
};
// `serial` is required for the three v1/v2 actions and optional for the six
// schema-3 ones — a customer's own machine and a parts run have no unit.
const SERIAL_REQUIRED = new Set(['reserve', 'release', 'readiness']);

const READINESS = new Set(['READY', 'NEEDS-PREP', 'DOWN', 'NEEDS-PICKUP']);   // NEEDS-PICKUP: D32

// Fixed lists from CLAUDE.md / the Service-Dispatch spec. Shape and membership
// only — whether the value makes sense for the ticket's current state is the
// vault's call, never this file's.
const MACHINE_OWNERS = new Set(['CUSTOMER', 'WSS']);
// D48 (2026-09-08) adds READY-TO-SCHEDULE between WAITING-ON-PARTS and SCHEDULED.
// D47 adds NEEDS-QUOTE between CONTACTED and WAITING-ON-CUSTOMER. Membership
// only, as ever: a NEEDS-QUOTE on a WSS-owned ticket passes this file and is
// refused by the vault ("nobody quotes us to us"), which is where that call lives.
const STAGES = new Set(['RECEIVED', 'CONTACTED', 'NEEDS-QUOTE', 'WAITING-ON-CUSTOMER', 'WAITING-ON-PARTS', 'READY-TO-SCHEDULE', 'SCHEDULED', 'IN-PROGRESS', 'READY-TO-INVOICE', 'COMPLETE']);
const PRIORITIES = new Set(['HIGH', 'MEDIUM', 'LOW']);
const LOCATIONS = new Set(['AT-CUSTOMER', 'IN-SHOP']);
const INTAKE_MOVES = new Set(['NONE', 'PICKUP', 'CUSTOMER-DROP']);
const RETURN_MOVES = new Set(['NONE', 'DELIVER', 'CUSTOMER-PICKUP']);
const KINDS = new Set(['PICKUP', 'DELIVER']);
const RIGS = new Set(['KEVIN-LIFTGATE', 'JOSH-LIFTGATE', 'TRAILER-6000', 'TRAILER-3000']);
const DRIVERS = new Set(['Matt', 'Kevin', 'Josh', 'Zac']);

// schema 5 — leads. Same rule as every list above: membership only. Whether a
// lead may legally move to this stage today is the vault's call, never ours.
const LEAD_STAGES = new Set(['RECEIVED', 'CONTACTED', 'QUOTED', 'DEMO-SCHEDULED', 'DEMO-DONE', 'PO-RECEIVED', 'INVOICED']);   // +PO-RECEIVED, D55
const LEAD_SOURCES = new Set(['WEB-FORM', 'PAID-SEARCH', 'PHONE', 'EMAIL', 'WALK-IN', 'REFERRAL', 'OUTBOUND', 'SERVICE-UPSELL', 'MACHINIO', 'WEB-CHAT']);   // WEB-CHAT: D82 · D149: a voicemail is PHONE
const LEAD_INTERESTS = new Set(['SALE-NEW', 'SALE-USED', 'RENTAL', 'SERVICE', 'PARTS']);
const LOST_REASONS = new Set(['PRICE', 'COMPETITOR', 'NO-BUDGET', 'TIMING', 'OUT-OF-AREA', 'OTHER']);   // OUT-OF-AREA: D137
const LEAD_OUTCOMES = new Set(['LOST', 'DEAD', 'SPAM', 'BACKBURNER']);  // WON is reached by moving to INVOICED, not by closing; SPAM (D84) = never a lead; BACKBURNER (D143) = parked with a date, not closed
const PARK_NOTE_MAX = 500;   // D143 BB2: what the customer said, 1–500 after trimming
const ASSIGNEES = new Set(['Kevin', 'Matt']);
// D88 — parts orders (Parts-Site-Spec §2/§3). The engine ships the same lists in
// parts_summary; these are the Worker's copy, shape only.
const P_STAGES = new Set(['REQUESTED', 'QUOTED', 'APPROVED', 'ORDERED', 'IN-TRANSIT', 'DELIVERED']);
const P_SOURCES = new Set(['PHONE', 'EMAIL', 'WEB-CART', 'WEB-FORM', 'WALK-IN', 'SERVICE', 'WEB-CHAT']);   // WEB-CHAT: D99 (site chat parts hand-off) · D149: a voicemail is PHONE
const P_TERMS = new Set(['CASH', 'ACCOUNT']);
const P_SUPPLY = new Set(['VENDOR', 'SHOP-STOCK']);
const P_SHIP_TO = new Set(['CUSTOMER', 'SHOP']);
const P_OUTCOMES = new Set(['COMPLETE', 'LOST', 'DEAD']);
const P_REASONS = new Set(['PRICE', 'NO-RESPONSE', 'SOURCED-ELSEWHERE', 'OTHER']);
const P_ID_RE = /^P\d{4,6}$/;
const S_ID_RE = /^S\d{4,6}$/;
const L_ID_RE = /^L\d{4,6}$/;
// Field-by-field, like lead_* — but an unknown key is a 400 BY NAME here, not a
// silent drop (spec §6.1): a misspelt gate field must never look accepted.
const P_OPEN_KEYS = ['customer', 'contact', 'phone', 'email', 'parts', 'terms', 'supply', 'ship_to', 'ship_address',
  'source', 'assigned', 'value', 'machine', 'serial', 'related_ticket', 'related_lead', 'note'];
const P_UPDATE_KEYS = ['order', 'stage', 'note', 'parts', 'vendor', 'vendor_ref', 'tracking', 'quote', 'value',
  'customer_po', 'invoice', 'paid', 'assigned', 'terms', 'supply', 'ship_to', 'ship_address', 'contact', 'phone',
  'email', 'machine', 'serial', 'ship_from', 'ship_lines'];   // D98: ship_from + ship_lines ride WITH tracking only
const P_SHIP_FROM = new Set(['SHOP', 'VENDOR']);
const P_CLOSE_KEYS = ['order', 'outcome', 'reason', 'invoice', 'note'];
const SERVICE_PARTS_KEYS = new Set(['order', 'note']);
// D64 — the three rental verbs. Membership only: whether THIS agreement may go
// OFF-RENT today (is it ACTIVE? is the date after it went out?) is the vault's.
const RENTAL_VERBS = new Set(['OUT', 'OFF-RENT', 'IN']);
// The one key a `service` token may put in a lead_update (§5).
const SERVICE_LEAD_KEYS = new Set(['lead', 'note']);
// D65 — work orders. Membership only, as everywhere: forward-only part states,
// one OPEN per serial and the close guard are the engine's, not ours.
// D69 adds INSPECT — the sheet lives on the work order, one per work order.
// D92 adds SCHEDULE — a date (+ who) on the work order; the Service board's
// SCHEDULED column for a fleet job. Today-or-later is the engine's call.
const WO_VERBS = new Set(['OPEN', 'ADD-PARTS', 'PART-STATE', 'LABOR', 'CLOSE', 'CANCEL', 'INSPECT', 'SCHEDULE']);
// D69: the D67 sheet kinds folded into `purpose`. RENT-READY is still accepted
// from a stale phone — the engine maps it to CHECKOUT — so it is legal here.
const WO_PURPOSES = new Set(['CHECKOUT', 'RETURN', 'PM', 'REPAIR', 'OTHER', 'RENT-READY']);
const WO_MANUFACTURERS = new Set(['FACTORY-CAT', 'KODIAK', 'TENNANT', 'IPC-EAGLE', 'NILFISK', 'MINUTEMAN', 'OTHER']);
const WO_VENDORS = new Set(['RPS', 'IPC-EAGLE', 'NILFISK', 'MINUTEMAN', 'TENNANT', 'OTHER']);
const WO_LABOR_KINDS = new Set(['LABOR', 'TRAVEL']);   // D71: travel vs labor hours — absent = LABOR
// D134: ticket_labor's keys — anything else is a 400 by name (`damage` is the work order's, H1).
const TICKET_LABOR_KEYS = ['ticket', 'date', 'who', 'hours', 'kind', 'note'];
// REQUESTED is where a line starts, never where a tap sends it — the one
// backwards move this file can see without knowing the line's current state.
const WO_PART_STATES = new Set(['ORDERED', 'IN-TRANSIT', 'DELIVERED', 'CANCELLED']);
// D68 — where a part comes from. A fact about the part, not a step in the
// ladder: a SHOP-STOCK line is minted DELIVERED (it is already on the bench),
// WARRANTY still walks the vendor ladder. On PART-STATE only SHOP-STOCK means
// anything ("pulled it off the shelf" — REQUESTED -> DELIVERED, no PO trail).
const WO_PART_SOURCES = new Set(['VENDOR', 'SHOP-STOCK', 'WARRANTY']);
const WO_ID_RE = /^W\d{4}$/;
const WO_MAX_LINES = 10;             // per event; the engine holds the 20-per-WO cap
// The inspection sheet (D67 shapes, D69 home). Shape + enums + lengths ONLY.
// Which row ids exist, which scale a row uses and whether a retired row may be
// answered all live in the vault's row library (Fleet/_Inspection-Checklist.md)
// — the library is deliberately NOT on this Worker: a row is a vault edit,
// never a deploy, and a second copy here would be the one that goes stale.
const INSP_STEPS = new Set(['SAVE', 'DONE', 'SKIP', 'REOPEN', 'FIX']);   // FIX: D132 — the "Repaired" stamp on a flag row
const INSP_CLASSES = new Set(['SWEEPER', 'SCRUBBER']);
const INSP_BODY_STYLES = new Set(['WALK-BEHIND', 'RIDER', 'STAND-ON']);   // v1.2: was `controls`
const INSP_BATTERY_TYPES = new Set(['WET', 'AGM', 'LITHIUM']);
const INSP_PACKS = { 24: ['4x6V', '2x12V'], 36: ['3x12V', '6x6V'] };
const INSP_CLARITY = new Set(['CLEAR', 'CLOUDY', 'PARTICULATE', 'DARK']);
const INSP_LEVEL = new Set(['OVERFILLED', 'FULL', 'LOW', 'DRY']);
// Both scales' answers. Which one a row takes is the library's — this file can
// only refuse a word that belongs to neither.
const INSP_RESULTS = new Set(['IN-SPEC', 'REPAIR', 'PROBLEM', 'GOOD', 'WORN', 'REPLACE', 'N/A']);
// v1.2: no recharge counter; broom / brush wear is % life remaining, a whole number 0–100.
// D74: hours_vac (a meter) · head_type BRUSH|PAD · the pad "needs" (booleans) · pad_diameter (0–60 in) · pad_color (≤20 chars).
const INSP_READINGS = new Set(['hours_key', 'hours_traction', 'hours_scrub', 'hours_vac',
  'main_broom_pct', 'brush1_pct', 'brush2_pct', 'brushes_rotated',
  'head_type', 'pad_drivers_needed', 'pad_holders_needed', 'pads_needed', 'pad_diameter', 'pad_color']);
const INSP_METER_READINGS = new Set(['hours_key', 'hours_traction', 'hours_scrub', 'hours_vac']);
const INSP_BOOL_READINGS = new Set(['brushes_rotated', 'pad_drivers_needed', 'pad_holders_needed', 'pads_needed']);
const INSP_HEAD_TYPES = ['BRUSH', 'PAD'];
const INSP_MAX_PAD_DIAMETER = 60;
const INSP_MAX_PAD_COLOR = 20;
const INSP_ROW_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;   // "ctl.key_switch" — shape only; which ids exist is the library's
const INSP_MAX_CELLS = 18;
const INSP_MAX_ITEMS = 120;
const INSP_MAX_REASON = 120;
const INSP_MAX_ITEM_NOTE = 120;   // a row note, and (D132) a FIX note
// The sections a SAVE may carry. Present = "replace this section", absent =
// "leave it alone" (merge by section) — so a key is kept even when its value is
// null, because a null there is an instruction to clear it.
const INSP_SECTIONS = ['machine_class', 'body_style', 'battery', 'readings', 'cells', 'items', 'comments'];
// The keys each verb may carry. Anything else is a 400 — a work order is a new
// shape, so there is no old client to be lenient with. INSPECT's keys depend
// on its step and are listed in WO_INSPECT_KEYS.
const WO_KEYS = {
  OPEN: ['action', 'purpose', 'note', 'parts', 'inspection'],   // D69: `inspection` = a first SAVE (an object)
  'ADD-PARTS': ['action', 'work_order', 'parts'],
  'PART-STATE': ['action', 'work_order', 'line', 'state', 'source', 'date', 'vendor', 'vendor_ref', 'tracking', 'note', 'damage'],   // D68: source · D126: damage
  LABOR: ['action', 'work_order', 'date', 'who', 'hours', 'kind', 'note', 'damage'],   // D126: damage
  SCHEDULE: ['action', 'work_order', 'date', 'tech', 'clear', 'note'],   // D92: date + tech, or clear: true
  CLOSE: ['action', 'work_order', 'note', 'ready', 'bill'],     // D69: ready (bool) — the close IS the ready call · D126: bill (bool)
  CANCEL: ['action', 'work_order', 'note'],
};
const WO_INSPECT_KEYS = {
  SAVE: ['action', 'step', 'work_order', ...INSP_SECTIONS],
  DONE: ['action', 'step', 'work_order', 'tech', ...INSP_SECTIONS],   // DONE may carry the last section too
  SKIP: ['action', 'step', 'work_order', 'reason'],
  REOPEN: ['action', 'step', 'work_order', 'note'],
  FIX: ['action', 'step', 'work_order', 'item', 'note', 'clear'],     // D132: item + note (≤120), or item + clear: true
};
const WO_PART_KEYS = new Set(['manufacturer', 'part_number', 'description', 'qty', 'source', 'damage']);   // D68: source · D126: damage
// D127 — stock_order. A work order minus everything a shelf restock has no use
// for: no serial, no labor, no sheet, no schedule, no close (the engine closes
// it when the last line lands) — and no `source`: every K line IS an order.
const K_VERBS = new Set(['OPEN', 'ADD-PARTS', 'PART-STATE', 'CANCEL']);
const K_ID_RE = /^K\d{4}$/;
const K_MAX_LINES = 20;              // per event; the engine holds the 30-per-order cap
const K_KEYS = {
  OPEN: ['action', 'note', 'parts'],
  'ADD-PARTS': ['action', 'stock_order', 'parts'],
  'PART-STATE': ['action', 'stock_order', 'line', 'state', 'date', 'vendor', 'vendor_ref', 'tracking', 'note'],
  CANCEL: ['action', 'stock_order', 'note'],
};
const K_PART_KEYS = new Set(['manufacturer', 'part_number', 'description', 'qty']);
// Refused by NAME anywhere in a stock_order payload, before the key check turns
// them into a generic "does not take" (cost/rate/price are already refused for
// every action by refuseMoneyKeys; `source` is the one a K adds).
const K_REFUSED_KEYS = new Set(['cost', 'rate', 'price', 'source']);
/**
 * D65: NO MONEY FROM A PHONE, for any role, in any action. Cost is backfilled
 * in the vault from the vendor invoice (D66) and the shop rate lives there too;
 * a figure typed on a phone is not a proposal the vault will ever take. Refused
 * BY NAME, at any depth, before any other shape check — so the 400 always says
 * which key it was rather than "unknown key". Exact names, any case.
 */
const MONEY_KEYS = new Set(['cost', 'rate', 'price', 'cost_total', 'cost_source_inv']);   // D79: the order's vault-only cost keys too
const MAX_LEAD_VALUE = 10000000;                        // a typed-in figure, not a computed one — catch a fat finger

const SERIAL_RE = /^[A-Za-z0-9-]{1,32}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;      // openssl rand -hex 16 -> 32 chars
const EVENT_KEY_RE = /^evt:\S{1,128}$/;
const HOLD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;         // per-hold id from the snapshot (v2)
const REF_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;         // ticket ("S1001") / dispatch_id ("m-pu-150137")
// Event ids are "<utc-iso>:<rand6>" — digits, colons, dots, dashes. No slashes:
// KV keys are flat strings so a "../" id was never a traversal, but a malformed
// id deserves a 400 rather than a lookup that can only ever miss.
const EVENT_ID_PATH_RE = /^\/api\/event\/(.+)$/;
const EVENT_ID_RE = /^[A-Za-z0-9:._-]{1,128}$/;
// The two document paths. `/api/admin/docs` (the listing) has no trailing
// segment, so it never matches the admin-doc pattern and falls through to the
// exact-path table below.
const DOC_PATH_RE = /^\/api\/doc\/(.+)$/;
const ADMIN_DOC_PATH_RE = /^\/api\/admin\/doc\/(.+)$/;

/* --------------------------------------------------------- docs (schema 6) */

// A doc id is the first 16 hex chars of sha256(bytes) — lowercase, always.
const DOC_ID_RE = /^[0-9a-f]{16}$/;
const DOC_ID_LEN = 16;
// What the vault is allowed to hand us. Anything else is a 415: the browser
// opens these in the OS viewer, and we are not in the business of serving
// arbitrary content types back to a phone from our own origin.
const DOC_MIMES = new Set(['application/pdf', 'image/jpeg', 'image/png']);
// Who put it there. `vault` = the engine's PUT, `crew` = a phone's POST (S2).
const DOC_SOURCES = new Set(['vault', 'crew']);
// What a phone may mint. QUOTE / PO / PM-REPORT / SERVICE-TICKET are the
// vault's to issue — a tech photographing a nameplate is not writing a quote.
const CREW_DOC_KINDS = new Set(['WORKORDER', 'PARTS-LIST', 'PHOTO', 'OTHER']);
// A ticket ("S1018") or a lead ("L1005"). Shape only, as ever: whether that
// record exists is the vault's call, not this file's.
const DOC_RECORD_RE = /^[SLPW]\d{4}$/;  // D88: + a parts order (P1001) · D116: + a fleet work order (W1006)
// D131: + a fleet UNIT — `U-<serial>`, the serial on the SERIAL_RE every other
// write uses. A unit takes PHOTOS only (JPEG / PNG): they are the website
// listing's picture set, so a PDF or a work-order scan has no business there.
const UNIT_RECORD_RE = /^U-[A-Za-z0-9-]{1,32}$/;
const UNIT_DOC_MIMES = new Set(['image/jpeg', 'image/png']);
const DOC_RECORD_HINT = 'a ticket, lead, parts order, work order or unit (S1018 / L1005 / P1001 / W1006 / U-150074)';
/** A doc record, normalised: S/L/P/W ids upper-cased; `U-` + the serial exactly as typed (a serial is case-blind nowhere). */
function docRecord(raw) {
  const t = String(raw == null ? '' : raw).trim();
  if (/^u-/i.test(t)) { const r = `U-${t.slice(2)}`; return UNIT_RECORD_RE.test(r) ? r : null; }
  const r = t.toUpperCase();
  return DOC_RECORD_RE.test(r) ? r : null;
}
const MAX_LISTING_PRICE = 999999;   // D131: whole dollars
const MAX_DOC_BYTES = 10 * 1024 * 1024;
const DOC_NAME_MAX = 120;

// 32 KB: a whole inspection sheet (120 answered rows with notes, 18 cells,
// the comments box) can travel as one work_order OPEN or INSPECT SAVE / DONE.
// Nothing else comes close.
const MAX_EVENT_BYTES = 32 * 1024;
const MAX_ACK_IDS = 1000;
const MAX_SNAPSHOT_BYTES = 24 * 1024 * 1024;    // KV value limit is 25 MiB

/* ------------------------------------------------------- quotes (D83) -- */

const QUOTE_SEQ_START = 2001;                     // the first Q number (spec §3 step 2)
const QUOTE_TOKEN_RE = /^[0-9a-f]{32}$/;
const Q_PDF_RE = /^\/q\/([0-9a-f]{32})\.pdf$/;
const Q_GIF_RE = /^\/q\/([0-9a-f]{32})\/o\.gif$/;
const ADMIN_QPDF_RE = /^\/api\/admin\/quotepdf\/(.+)$/;
const QUOTE_TTL = 400 * 86400;                    // quotepdf / quote / quoteview live 400 days
const LEAD_ID_RE = /^L\d{4,6}$/;
const EMAIL_RE = /^[^\s@<>,;"()[\]]{1,64}@[^\s@<>,;"()[\]]+\.[A-Za-z]{2,}$/;
const MAX_QUOTE_LINES = 25;
const MAX_QUOTE_OPTIONS = 40;                     // per machine line
const MAX_QUOTE_UNIT = 10000000;
const MAX_CC = 5;
const QUOTE_KEYS = new Set(['lead', 'to', 'cc', 'subject', 'lines', 'tax', 'tax_rate', 'note', 'valid_days', 'draft_id', 'revises']);   // draft_id: T-02 (read by quoteSend, never stored) · revises: D142 · tax_rate: D151
// D142 — revise a sent quote: GET /api/quote/<Qn> reads the Worker's own record back (sales/owner), and `revises` on a
// quote_send names the quote it replaces. The number shape, as the engine's NUMBER_RE.
const QUOTE_NUMBER_RE = /^Q\d{4,}$/;
const QUOTE_ONE_RE = /^\/api\/quote\/(.+)$/;
// D137 — the out-of-territory decline: the only reason an email may ride on, and the email block's keys.
const DECLINE_REASON = 'OUT-OF-AREA';
const DECLINE_EMAIL_KEYS = new Set(['to', 'cc', 'subject', 'body']);
const MAX_DECLINE_SUBJECT = 200;
const MAX_DECLINE_BODY = 4000;
const QUOTE_LINE_KEYS = new Set(['kind', 'key', 'description', 'model', 'qty', 'unit', 'options', 'list', 'discount', 'note', 'listing',
  'term', 'stock']);   // v1.1: list/discount/note · v1.3: listing · D100: term (rental; `list` = the matrix rate), stock (addon)
const MAX_LINE_NOTE = 300;
const MAX_ADDON_DESC = 400;   // D135: an add-on line's description — the PM plan's matrix wording + brand and model runs past 200
const QUOTE_OPTION_KEYS = new Set(['part', 'description', 'unit']);
const CATALOG_KEY_RE = /^[a-z0-9][a-z0-9-]{0,159}$/;
const CATALOG_NEVER = /^(net|disc)$/i;            // dealer cost + discount never leave the vault
const MAX_CATALOG_BYTES = 8 * 1024 * 1024;
// v1.3 (D91): GET /api/catalog drops these off every machine (the composer searches title/model/stock;
// the full record is ~350 KB). GET /api/catalog/<key> and quote_send read them back by key.
const CATALOG_HEAVY = ['specs', 'description'];
const CATALOG_ONE_RE = /^\/api\/catalog\/(.+)$/;
// D115 (2026-10-20) — customers: the engine's QuickBooks sales-history push. One index key + one card per customer.
// The engine is the ONLY QuickBooks client in the stack (Intuit rotates the refresh token; a second client burns it),
// so this Worker never talks to QBO — it serves what the engine pushed, to sales + owner only (invoice totals are money).
const CUSTOMER_ONE_RE = /^\/api\/customer\/(.+)$/;
const CUSTOMER_ID_RE = /^\d{1,12}$/;
const CUSTOMERS_NEVER = /^(net|disc|cost|cost_total|margin|commission)$/i;   // what WE paid never leaves the vault (D45/D83)
const MAX_CUSTOMERS_BYTES = 8 * 1024 * 1024;
const MAX_CUSTOMER_CARDS = 500;                   // per push — KV puts are subrequests (1,000/request cap); the engine batches 400
const CUSTOMER_PUT_PARALLEL = 25;                 // a 1,515-card backfill put one key at a time took > 2 min and timed the engine out (10/20)
const LISTING_PHOTO_TIMEOUT_MS = 2000;            // a slow image is no photo, never a slow send
const LISTING_PHOTO_MAX_BYTES = 4 * 1024 * 1024;
const RATE_LIMIT_PER_MIN = 30;                    // per IP on the customer routes
// A 1×1 transparent GIF — the "Opened" pixel.
const PIXEL_GIF = Uint8Array.from(atob('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'), (c) => c.charCodeAt(0));
const WEBHOOK_KINDS = { 'email.delivered': 'delivered', 'email.bounced': 'bounced', 'email.complained': 'complained' };
const WEBHOOK_TOLERANCE_S = 300;

const STATIC_ORIGINS = new Set([
  'https://fleet.wisconsinscrubandsweep.com',
  'https://mlancourt.github.io',              // pre-DNS testing
]);
const LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

/* ---------------------------------------------------------------- routing */

const ROUTES = [
  ['GET',  '/api/data',             'crew',  crewData],
  ['POST', '/api/event',            'crew',  crewEvent],
  ['GET',  '/api/health',           'crew',  crewHealth],
  ['POST', '/api/doc',              'crew',  crewDocPost],
  ['POST', '/api/admin/publish',    'admin', adminPublish],
  ['GET',  '/api/admin/events',     'admin', adminEvents],
  ['POST', '/api/admin/events/ack', 'admin', adminAck],
  ['POST', '/api/admin/tokens',     'admin', adminTokens],
  ['GET',  '/api/admin/docs',       'admin', adminDocs],
  // D83 — the composer's catalog, the engine's push of it, and Resend's webhook
  // (Svix-signed — its own auth, checked in the handler; no token, no secret header).
  ['GET',  '/api/catalog',          'crew',  crewCatalog],
  ['POST', '/api/admin/catalog',    'admin', adminCatalog],
  ['POST', '/api/resend/webhook',   'public', resendWebhook],
  // D115 — the customer index (the phone searches it) and the engine's push of it + the cards.
  ['GET',  '/api/customers',        'crew',  crewCustomers],
  ['POST', '/api/admin/customers',  'admin', adminCustomers],
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request.headers.get('Origin'), env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    let res;
    try {
      res = await route(request, env, url);
    } catch (err) {
      if (err && err.status) {
        res = json({ error: err.message }, err.status);
      } else {
        // Message only. Never log headers or bodies — they carry tokens.
        console.error('worker error:', err && err.message);
        res = json({ error: 'internal error' }, 500);
      }
    }
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  },
};

async function route(request, env, url) {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;

  if (path === '/') return json({ ok: true, service: 'wss-fleet-worker' });

  // D83 — the customer side of a quote. No auth: the 32-hex token in the path IS
  // the auth (unguessable), and these two are what the customer's email links to.
  const qPdf = Q_PDF_RE.exec(path);
  const qGif = qPdf ? null : Q_GIF_RE.exec(path);
  if (qPdf || qGif) {
    if (method !== 'GET' && method !== 'HEAD') return text('method not allowed', 405);
    return customerQuote({ request, env, url, token: (qPdf || qGif)[1], kind: qPdf ? 'pdf' : 'gif' });
  }
  if (path.startsWith('/q/')) return text('not found', 404);

  // D83 — the engine fetches a sent quote's PDF to file it beside the Q file.
  const adminQ = ADMIN_QPDF_RE.exec(path);
  if (adminQ) {
    if (!adminAuth(request, env)) return json({ error: 'unauthorized' }, 401);
    if (method !== 'GET') return json({ error: 'method not allowed' }, 405);
    if (!QUOTE_TOKEN_RE.test(adminQ[1])) return json({ error: 'bad token' }, 400);
    const bytes = await env.FLEET_KV.get(`quotepdf:${adminQ[1]}`, 'arrayBuffer');
    if (!bytes) return json({ error: 'not found' }, 404);
    return new Response(bytes, { status: 200, headers: { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store' } });
  }

  // v1.3 (D91) — one machine's full record (specs + description) for the composer's preview card.
  const catOne = CATALOG_ONE_RE.exec(path);
  if (catOne) {
    if (method !== 'GET') {
      const res = json({ error: 'method not allowed' }, 405);
      res.headers.set('Allow', 'GET');
      return res;
    }
    const me = await crewAuth(request, url, env);
    if (!me) return json({ error: 'unauthorized' }, 401);
    return crewCatalogOne({ env, me, rawKey: catOne[1] });
  }

  // D142 — one sent quote, read back for the composer's Revise. Same shape of gate as the catalog.
  const quoteOne = QUOTE_ONE_RE.exec(path);
  if (quoteOne) {
    if (method !== 'GET') {
      const res = json({ error: 'method not allowed' }, 405);
      res.headers.set('Allow', 'GET');
      return res;
    }
    const me = await crewAuth(request, url, env);
    if (!me) return json({ error: 'unauthorized' }, 401);
    return crewQuoteOne({ env, me, rawNumber: quoteOne[1] });
  }

  // D115 — one customer's card (last 5 sales docs). Same shape of gate as the catalog.
  const custOne = CUSTOMER_ONE_RE.exec(path);
  if (custOne) {
    if (method !== 'GET') {
      const res = json({ error: 'method not allowed' }, 405);
      res.headers.set('Allow', 'GET');
      return res;
    }
    const me = await crewAuth(request, url, env);
    if (!me) return json({ error: 'unauthorized' }, 401);
    return crewCustomerOne({ env, me, rawId: custOne[1] });
  }

  // /api/event/<id> — the only path with a variable segment, so it is matched
  // before the exact-path table rather than complicating every row of it.
  const withId = EVENT_ID_PATH_RE.exec(path);
  if (withId) {
    if (method !== 'DELETE') {
      const res = json({ error: 'method not allowed' }, 405);
      res.headers.set('Allow', 'DELETE');
      return res;
    }
    const me = await crewAuth(request, url, env);
    if (!me) return json({ error: 'unauthorized' }, 401);
    if (me.role === 'intake') return json({ error: 'role intake cannot undo' }, 403);   // D82
    return crewUndoEvent({ env, me, rawId: withId[1] });
  }

  // /api/admin/doc/<id> — the engine's up-leg. Matched ahead of the exact-path
  // table for the same reason /api/event/<id> is.
  const adminDoc = ADMIN_DOC_PATH_RE.exec(path);
  if (adminDoc) {
    if (!adminAuth(request, env)) return json({ error: 'unauthorized' }, 401);
    if (method !== 'GET' && method !== 'PUT' && method !== 'DELETE') {
      const res = json({ error: 'method not allowed' }, 405);
      res.headers.set('Allow', 'GET, PUT, DELETE');
      return res;
    }
    const id = docId(adminDoc[1]);
    if (method === 'PUT') return adminDocPut({ request, env, id });
    if (method === 'DELETE') return adminDocDelete(env, id);
    return docGet(env, id);
  }

  // /api/doc/<id> — the crew read. `?t=` has to work: this is opened in a new
  // tab by the OS viewer, and a new tab cannot send an Authorization header.
  // (The crew UPLOAD is POST /api/doc — no id segment, so it is an exact path
  // in the table below; the phone never names an id, the Worker computes it.)
  const crewDoc = DOC_PATH_RE.exec(path);
  if (crewDoc) {
    if (method !== 'GET') {
      const res = json({ error: 'method not allowed' }, 405);
      res.headers.set('Allow', 'GET');
      return res;
    }
    const me = await crewAuth(request, url, env);
    if (!me) return json({ error: 'unauthorized' }, 401);
    if (me.role === 'intake') return json({ error: 'role intake cannot read' }, 403);   // D82 — the one role gate
    // No role gate (for crew roles). Docs are never stripped and never role-gated (schema 6): a
    // QUOTE on a lead carries a customer-facing price the customer already has.
    return docGet(env, docId(crewDoc[1]));
  }

  const samePath = ROUTES.filter((r) => r[1] === path);
  if (!samePath.length) return json({ error: 'not found' }, 404);

  const hit = samePath.find((r) => r[0] === method);
  if (!hit) {
    const res = json({ error: 'method not allowed' }, 405);
    res.headers.set('Allow', samePath.map((r) => r[0]).join(', '));
    return res;
  }

  const [, , kind, handler] = hit;
  const ctx = { request, env, url, me: null };

  if (kind === 'admin') {
    if (!adminAuth(request, env)) return json({ error: 'unauthorized' }, 401);
  } else if (kind === 'public') {
    // D83: the Resend webhook verifies its own Svix signature.
  } else {
    ctx.me = await crewAuth(request, url, env);
    if (!ctx.me) return json({ error: 'unauthorized' }, 401);
    // D82: intake writes events and nothing else — never the snapshot, health or docs.
    if (ctx.me.role === 'intake' && handler !== crewEvent) return json({ error: `role intake cannot ${method} ${path}` }, 403);
  }
  return handler(ctx);
}

/* ------------------------------------------------------------------- auth */

async function crewAuth(request, url, env) {
  const h = request.headers.get('Authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : url.searchParams.get('t');
  if (!token || !TOKEN_RE.test(token)) return null;

  const map = await env.FLEET_KV.get('tokens', { type: 'json', cacheTtl: 60 });
  if (!map || typeof map !== 'object') return null;
  const who = Object.prototype.hasOwnProperty.call(map, token) ? map[token] : null;
  if (!who || typeof who.name !== 'string' || !ROLES.has(who.role)) return null;
  return { name: who.name, role: who.role };
}

function adminAuth(request, env) {
  const secret = env.ADMIN_SECRET;
  if (!secret) return false;                              // fail closed
  return safeEqual(request.headers.get('X-Admin-Secret') || '', secret);
}

/** Constant-time string compare — no early exit on length or first mismatch. */
function safeEqual(a, b) {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  const n = Math.max(ea.length, eb.length);
  for (let i = 0; i < n; i++) diff |= (ea[i] || 0) ^ (eb[i] || 0);
  return diff === 0;
}

/* ------------------------------------------------------------------- crew */

async function crewData({ me, env }) {
  const [snapshot, events, stamps] = await Promise.all([env.FLEET_KV.get('snapshot'), listEvents(env), quoteStamps(env)]);
  if (!snapshot) return json({ error: 'no snapshot published yet' }, 503);

  // The snapshot was validated as JSON at publish time, so splice the raw text
  // in rather than parse + re-stringify a large document on every read. Two
  // cases pay for a parse: a `service` token (its copy has the commission data
  // removed here, at the edge, before the bytes leave) and — D83 — any read
  // while a quote has live stamps the engine hasn't written back yet, so
  // "Viewed" shows within a minute rather than at the next run (spec §2.2).
  let doc = snapshot;
  if (me.role === 'service' || stamps) {
    doc = parseSnapshot(snapshot);
    if (stamps) overlayLeads(doc.leads, stamps);
    if (me.role === 'service') { stripLeadMoney(doc); stripPartsMoney(doc); }   // D130: shop-stock money goes to every role
    doc = JSON.stringify(doc);
  }
  // `quote_view` is the customer's, minted here — it is not a crew proposal and
  // never badges anything as pending. A service token's copy of a pending event
  // loses its commission figures for the same reason the snapshot does (T-01).
  const pend = events.map((e) => e.event).filter((e) => e && e.action !== 'quote_view');
  const pending = JSON.stringify(me.role === 'service' ? pend.map(stripPendingCommission) : pend);
  const body = `{"me":${JSON.stringify(me)},"snapshot":${doc},"pending":${pending}}`;
  return new Response(body, { status: 200, headers: jsonHeaders() });
}

function parseSnapshot(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { throw httpError(500, 'snapshot unreadable'); }
  if (!doc || typeof doc !== 'object') throw httpError(500, 'snapshot unreadable');
  return doc;
}

/** {token: stamps} for every live quote, off KV list METADATA (one list call, no gets) — or null when none. */
async function quoteStamps(env) {
  const out = {};
  let n = 0;
  let cursor;
  do {
    const page = await env.FLEET_KV.list({ prefix: 'quoteview:', cursor });
    for (const k of page.keys) {
      if (k.metadata && typeof k.metadata === 'object') { out[k.name.slice(10)] = k.metadata; n++; }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return n ? out : null;
}

/**
 * T-01 — a service token's copy of a pending event: every string in `payload`
 * and `result` through the engine's commission rule (worker/commission.js, the
 * port of wss_service.strip_commission — a sentence that says commission does
 * not ship, E-05), every commission-named key dropped, a free-text key that says
 * commission swept (E-13). So "Call Tue. My comm on this is $225." in a lead
 * note reads "Call Tue. [comm]" to a tech BEFORE the engine applies it, exactly
 * as commission_sweep ships it after. Typed prices, a quote's figures and a lead / parts `value` ride as
 * everyone sees them (Matt 2026-11-09, confirmed for the Worker 2026-11-30:
 * service sees every figure except commissions).
 */
function stripPendingCommission(e) {
  if (!e || typeof e !== 'object') return e;
  const out = { ...e };
  if ('payload' in e) out.payload = sweepCommission(e.payload);
  if ('result' in e) out.result = sweepCommission(e.result);
  return out;
}

/**
 * The money gate (Leads spec §6, L4) — NOT optional, and deliberately not a
 * client concern. Privacy by contract, not by CSS: this is the D45 lesson, that
 * a figure the page merely declines to draw is still a figure sitting in the
 * response for anyone who opens the network tab.
 *
 * THE LINE (Matt 2026-11-09, D128; confirmed for the Worker 2026-11-30): a
 * service token sees every figure EXCEPT commissions, earned or potential. So
 * lead `value`, `quote.total`, `quotes[].total`, parts `value` and
 * `parts_summary.stats.money` now reach service as published. For a `service`
 * token, remove from the snapshot ONLY the commission data:
 *   - `potential_commission` off each `leads[]` row, plus any key named in
 *     `leads_summary.money_fields` whose name is commission-related (fail
 *     CLOSED on commission: a new commission key the engine declares still
 *     strips; fail OPEN on everything else — a declared `value` no longer does);
 *   - `leads_summary.commission_rates` — the rates reconstruct the commission;
 *   - `leads_summary.money_fields` itself, which otherwise leaves the literal
 *     string "potential_commission" in a response that must not contain it
 *     (the deploy-loop curl check greps for exactly that);
 *   - `scoreboard.money`, whole — it holds every `*_commission` and
 *     `baseline.commission_avg` (the deal figures beside them go with it).
 * `insights` is untouched: `won_value` there is deal size, not anybody's pay.
 *
 * Fails CLOSED. If the stored snapshot somehow won't parse we refuse rather
 * than fall back to shipping the raw text — the raw text is the thing we are
 * trying not to send.
 */
const LEAD_COMMISSION_DEFAULT = ['potential_commission'];

/** Delete a dotted path ("quote.total", "quotes[].total") from one object. Missing hops are fine. */
function deletePath(obj, path) {
  const segs = String(path).split('.');
  const walk = (o, i) => {
    if (!o || typeof o !== 'object') return;
    let seg = segs[i];
    const each = seg.endsWith('[]');
    if (each) seg = seg.slice(0, -2);
    if (i === segs.length - 1) { delete o[seg]; return; }
    const next = o[seg];
    if (each) { if (Array.isArray(next)) for (const x of next) walk(x, i + 1); } else walk(next, i + 1);
  };
  walk(obj, 0);
}

function stripLeadMoney(doc) {
  if (typeof doc === 'string') doc = parseSnapshot(doc);

  const summary = doc.leads_summary && typeof doc.leads_summary === 'object' ? doc.leads_summary : null;
  const declared = summary && Array.isArray(summary.money_fields) ? summary.money_fields : [];
  const fields = new Set(LEAD_COMMISSION_DEFAULT);
  for (const f of declared) if (typeof f === 'string' && isCommissionKey(f)) fields.add(f);

  if (Array.isArray(doc.leads)) {
    for (const lead of doc.leads) {
      if (!lead || typeof lead !== 'object') continue;
      for (const f of fields) deletePath(lead, f);
      // NOT `log`. A price a PERSON types into a note ships as typed, to every
      // role (D111); what never ships in free text is a COMMISSION figure — the
      // engine's commission_sweep blanks its sentence before publish, and the pending
      // copy goes through the same rule here (stripPendingCommission).
      // tools/money-gate.mjs holds us to that.
    }
  }
  if (summary) {
    delete summary.commission_rates;
    delete summary.money_fields;
  }
  if (doc.scoreboard && typeof doc.scoreboard === 'object') delete doc.scoreboard.money;

  return doc;   // D83: the caller stringifies — the quote overlay may already have touched it
}

/**
 * D88 → 2026-11-30: parts sales carry no commission. Service keeps `value` and
 * `parts_summary.stats.money` (dollar figures, not anybody's pay — Matt's
 * line). What is left is `parts_summary.money_fields`, removed so the list the
 * page keys its owner/sales display on does not travel to a service token.
 */
function stripPartsMoney(doc) {
  const summary = doc.parts_summary && typeof doc.parts_summary === 'object' ? doc.parts_summary : null;
  if (summary) delete summary.money_fields;
  return doc;
}

/**
 * D130 (2026-11-10): the D127 stripStockMoney is gone — Matt: the only figures
 * service never sees are commissions, so stock[] last_cost / value and
 * stock_summary.value_total ship to every role. refuseStockMoney (no cost on a
 * K-order at publish) is unchanged.
 */

/**
 * D87 (2026-10-13, v2 2026-10-14): wake the engine the moment an event lands. Until
 * 10/13 the only thing that ever APPLIED an event was the mini's hourly launchd
 * tick, so a crew tap sat in KV for up to an hour. Now every `evt:` put is
 * followed by one POST to the mini's own door (fleet-poke.lannyai.com, a
 * Cloudflare tunnel to a loopback listener that kickstarts com.lannyai.wss-fleet).
 * v1 published to an ntfy.sh topic instead and died the same night: ntfy limits
 * by source IP and a Worker's egress IP is shared — 429 after the first hour.
 * Fire-and-forget: a failed poke costs nothing but the hour the tick was always
 * going to cost. FLEET_POKE_URL + FLEET_POKE_SECRET are secrets (the repo is
 * public); either unset = no poke, same as before.
 */
async function pokeEngine(env, why) {
  if (!env.FLEET_POKE_URL || !env.FLEET_POKE_SECRET) { console.log('poke: not configured'); return; }
  try {
    const r = await fetch(env.FLEET_POKE_URL, {
      method: 'POST',
      headers: { 'X-Poke-Secret': env.FLEET_POKE_SECRET, 'Content-Type': 'text/plain' },
      body: why || 'event',
      signal: AbortSignal.timeout(3000),
    });
    if (r.status !== 204) console.log('poke:', why, r.status);
  } catch (e) { console.log('poke failed:', e && e.message); }
}

async function crewEvent({ request, me, env }) {
  const body = await readJson(request, MAX_EVENT_BYTES);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'body must be an object');

  const { action } = body;
  if (!Object.prototype.hasOwnProperty.call(ACTION_ROLES, action)) throw httpError(400, 'unknown action');
  if (!ACTION_ROLES[action].has(me.role)) throw httpError(403, `role ${me.role} cannot ${action}`);

  // Optional for the six schema-3 actions, and then normalised to null so the
  // engine sees one shape rather than "missing" vs "" vs null.
  let serial = body.serial;
  if (serial == null || serial === '') {
    if (SERIAL_REQUIRED.has(action)) throw httpError(400, 'bad serial');
    serial = null;
  } else if (typeof serial !== 'string' || !SERIAL_RE.test(serial)) {
    throw httpError(400, 'bad serial');
  }

  // D131: a website listing's price is PUBLIC by definition (it is printed on
  // the page), so `price` at the TOP of a unit_listing payload is the one money
  // key a phone may send. Everything under it is still refused by name.
  if (action === 'unit_listing' && body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)) {
    const { price, ...rest } = body.payload;   // eslint-disable-line no-unused-vars
    refuseMoneyKeys(rest);
  } else {
    refuseMoneyKeys(body.payload);
  }
  // D83: the one action acted on here — it sends an email, and only then is stored.
  if (action === 'quote_send') {
    // D139: a refused or failed send leaves a line in the Worker's logs — the status and the reason,
    // never a token or a body. (Before this a failed send left no trace anywhere.)
    try { return await quoteSend({ request, env, me, raw: body.payload }); } catch (err) {
      console.error(`quote_send by ${me.name} failed (${(err && err.status) || 500}):`, err && err.message);
      throw err;
    }
  }
  // D137: the other one — a lead_close carrying an `email` block sends the decline first.
  if (action === 'lead_close' && body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload) && body.payload.email != null) {
    return leadDecline({ env, me, raw: body.payload, serial });
  }
  const payload = cleanPayload(action, body.payload, me.role, serial);
  if (action === 'unit_listing') {
    // D131: the serial rides in the payload (the spec's shape); the top-level
    // one, when sent, must agree — and the stored event carries it so the tape
    // and the pending badge key on the unit like every other unit write.
    if (serial && serial !== payload.serial) throw httpError(400, 'serial and payload.serial disagree');
    serial = payload.serial;
  }

  // THE ONE BUSINESS-STATE CHECK IN THIS FILE, and it is deliberate (S2).
  // Every other action is shape-only because the vault owns state — but a
  // doc_attach with no bytes behind it is not a proposal the vault can ever
  // apply, it is a dangling pointer, and the store it points into is OURS.
  // Checking our own KV is not checking the vault's business.
  if (action === 'doc_attach') {
    const meta = await env.FLEET_KV.get(`docmeta:${payload.doc_id}`, 'json');
    if (!meta) throw httpError(400, 'unknown doc_id — upload the file first');
    // D131: the same bytes may have gone up against a ticket as a PDF first.
    if (payload.record.startsWith('U-') && !UNIT_DOC_MIMES.has(meta.mime)) throw httpError(400, 'a unit takes JPEG or PNG photos only');
  }

  // Server stamps everything the client must not be trusted with.
  const ts = new Date().toISOString();
  const id = `${ts}:${rand6()}`;
  const event = { id, ts, actor: me.name, role: me.role, action, serial, payload };

  await env.FLEET_KV.put(`evt:${id}`, JSON.stringify(event));
  await pokeEngine(env, action);
  return json(event, 201);
}

/**
 * D79: the customer parts order's cost (`cost_total`, `cost_source_inv`) is
 * vault-only. A snapshot carrying either key anywhere in `service_queue`, or a
 * dollar figure in the ORDER block, is refused at publish — by name, so the
 * engine's log says which ticket. The figure scan is scoped to `order` on
 * purpose: ticket logs and `quote` legitimately carry quote amounts (visible
 * to every role since schema 3), and a refusal there would freeze the board.
 */
const TICKET_MONEY_KEY_RE = /^(cost_total|cost_source_inv)$/i;
const FIGURE_RE = /\$\s?\d/;
function refuseTicketMoney(queue) {
  if (!Array.isArray(queue)) return;
  const walk = (v, at, depth) => {
    if (!v || typeof v !== 'object' || depth > 8) return;
    for (const [k, x] of Object.entries(v)) {
      const here = Array.isArray(v) ? `${at}[${k}]` : `${at}.${k}`;
      if (!Array.isArray(v) && TICKET_MONEY_KEY_RE.test(k)) {
        throw httpError(400, `refused: ${here} — order cost stays in the vault (D79)`);
      }
      walk(x, here, depth + 1);
    }
  };
  queue.forEach((t, i) => {
    const id = t && typeof t.ticket === 'string' ? t.ticket : String(i);
    walk(t, `service_queue[${id}]`, 0);
    if (t && t.order != null && FIGURE_RE.test(JSON.stringify(t.order))) {
      throw httpError(400, `refused: service_queue[${id}].order carries a dollar figure (D79)`);
    }
  });
}

/**
 * D88 (Parts-Site-Spec §6.3): a parts order's cost is vault-only, exactly like
 * D79's ticket order — `cost_total` / `cost_source_inv` at ANY depth of a
 * `parts_orders[]` row refuses the publish, by name. No free-text figure scan:
 * the D88 log scan was RETIRED by D111 (2026-10-19, Matt — "notes about rates or
 * prices is completely fine when it is entered by a user"); refusing a typed
 * price froze the whole board on honest data. Commission figures are the
 * engine's job (commission_sweep), never a refusal here.
 */
function refusePartsMoney(rows) {
  if (!Array.isArray(rows)) return;
  const walk = (v, at, depth) => {
    if (!v || typeof v !== 'object' || depth > 8) return;
    for (const [k, x] of Object.entries(v)) {
      const here = Array.isArray(v) ? `${at}[${k}]` : `${at}.${k}`;
      if (!Array.isArray(v) && TICKET_MONEY_KEY_RE.test(k)) {
        throw httpError(400, `refused: ${here} — parts order cost stays in the vault (D88)`);
      }
      walk(x, here, depth + 1);
    }
  };
  rows.forEach((r, i) => {
    const id = r && typeof r.order === 'string' ? r.order : String(i);
    walk(r, `parts_orders[${id}]`, 0);
  });
}

/**
 * D127 (Stock-Replenishment spec §5.3): a stock order's cost is vault-only —
 * `cost` / `cost_source_inv` at ANY depth of a `stock_orders[]` row refuses the
 * publish, by name; so do `last_cost` / `value` (they live on `stock[]` only,
 * behind the strip). And the log is scanned for a dollar figure — the engine
 * writes none and redacts any a person typed before it publishes.
 */
const STOCK_ORDER_MONEY_KEY_RE = /^(cost|cost_source_inv|last_cost|value)$/i;
function refuseStockMoney(rows) {
  if (!Array.isArray(rows)) return;
  const walk = (v, at, depth) => {
    if (!v || typeof v !== 'object' || depth > 8) return;
    for (const [k, x] of Object.entries(v)) {
      const here = Array.isArray(v) ? `${at}[${k}]` : `${at}.${k}`;
      if (!Array.isArray(v) && STOCK_ORDER_MONEY_KEY_RE.test(k)) {
        throw httpError(400, `refused: ${here} — stock-order money stays in the vault (D127)`);
      }
      walk(x, here, depth + 1);
    }
  };
  rows.forEach((r, i) => {
    const id = r && typeof r.id === 'string' ? r.id : String(i);
    walk(r, `stock_orders[${id}]`, 0);
    if (r && r.log != null && FIGURE_RE.test(JSON.stringify(r.log))) {
      throw httpError(400, `refused: stock_orders[${id}].log carries a dollar figure (D127)`);
    }
  });
}

/** The D65 money refusal: walk the payload, 400 on the first money key, by name. */
function refuseMoneyKeys(v, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 6) return;
  if (Array.isArray(v)) { for (const x of v) refuseMoneyKeys(x, depth + 1); return; }
  for (const k of Object.keys(v)) {
    if (MONEY_KEYS.has(k.toLowerCase())) {
      throw httpError(400, `refused: "${k}" — no cost, rate or price travels from a phone (D65)`);
    }
    refuseMoneyKeys(v[k], depth + 1);
  }
}

function cleanPayload(action, p, role, serial) {
  const obj = p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  const str = (v, max, field, required) => {
    if (v == null || v === '') {
      if (required) throw httpError(400, `${field} is required`);
      return '';
    }
    if (typeof v !== 'string') throw httpError(400, `${field} must be a string`);
    const t = v.trim();
    if (t.length > max) throw httpError(400, `${field} is too long (max ${max})`);
    return t;
  };
  // An enum field that must be present.
  const oneOf = (v, set, field) => {
    if (!set.has(v)) throw httpError(400, `${field} must be one of ${[...set].join(', ')}`);
    return v;
  };
  // An enum field that may be absent — absent means "not being changed".
  const optOneOf = (v, set, field) => (v == null || v === '' ? null : oneOf(v, set, field));
  const optDate = (v, field) => {
    if (v == null || v === '') return null;
    if (typeof v !== 'string' || !DATE_RE.test(v)) throw httpError(400, `${field} must be YYYY-MM-DD`);
    return v;
  };
  const optSerial = (v, field) => {
    if (v == null || v === '') return null;
    if (typeof v !== 'string' || !SERIAL_RE.test(v)) throw httpError(400, `bad ${field}`);
    return v;
  };
  const refId = (v, field) => {
    const t = str(v, 64, field, true);
    if (!REF_ID_RE.test(t)) throw httpError(400, `bad ${field}`);
    return t;
  };
  const optStr = (v, max, field) => (v == null || v === '' ? null : str(v, max, field, true));
  // D134 H2: hours, everywhere — the work order's LABOR rule (D65): a number, 0.25 to 40 (D154), quarter-hour
  // steps. There is no zero. `field` names the key in the 400.
  const quarterHours = (v, field) => {
    if (typeof v !== 'number' || !isFinite(v) || v < 0.25 || v > 40) throw httpError(400, `${field} must be 0.25–40`);
    if (Math.round(v * 4) !== v * 4) throw httpError(400, `${field} go in quarter-hour steps`);
    return v;
  };
  const optHours = (v, field) => (v == null || v === '' ? null : quarterHours(v, field));
  // D126: an optional boolean — absent stays absent (undefined); anything but true/false is a 400 by name.
  const optBool = (v, field) => {
    if (v == null) return undefined;
    if (typeof v !== 'boolean') throw httpError(400, `${field} must be true or false`);
    return v;
  };

  /**
   * The inspection sheet's sections (D67 shapes; D69 they ride on work_order
   * INSPECT, or on OPEN as `inspection: {…}`). Only the sections present
   * travel — absent means untouched (merge by section). `at` prefixes the
   * field names in a 400 ("inspection.readings…" on OPEN).
   */
  const inspSections = (src, at) => {
    const num = (v, lo, hi, field) => {
      if (v == null) return null;
      if (typeof v !== 'number' || !isFinite(v)) throw httpError(400, `${field} must be a number`);
      if (v < lo || v > hi) throw httpError(400, `${field} must be ${lo}–${hi}`);
      return v;
    };
    const obj2 = (v, field) => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw httpError(400, `${field} must be an object`);
      return v;
    };
    const out = {};
    if ('machine_class' in src) out.machine_class = oneOf(src.machine_class, INSP_CLASSES, `${at}machine_class`);
    if ('body_style' in src) out.body_style = oneOf(src.body_style, INSP_BODY_STYLES, `${at}body_style`);
    if ('battery' in src) {
      if (src.battery == null) out.battery = null;
      else {
        const b = obj2(src.battery, `${at}battery`);
        for (const k of Object.keys(b)) if (!['type', 'voltage', 'pack'].includes(k)) throw httpError(400, `${at}battery does not take ${k}`);
        const type = optOneOf(b.type, INSP_BATTERY_TYPES, `${at}battery.type`);
        let voltage = null;
        if (b.voltage != null && b.voltage !== '') {
          if (b.voltage !== 24 && b.voltage !== 36) throw httpError(400, `${at}battery.voltage must be 24 or 36`);
          voltage = b.voltage;
        }
        let pack = null;
        if (b.pack != null && b.pack !== '') {
          if (type !== 'WET') throw httpError(400, `${at}battery.pack is only for a WET pack`);
          if (!voltage || !INSP_PACKS[voltage].includes(b.pack)) throw httpError(400, `${at}battery.pack must match the voltage (24 → 4x6V|2x12V, 36 → 3x12V|6x6V)`);
          pack = b.pack;
        }
        out.battery = { type, voltage, pack };
      }
    }
    if ('readings' in src) {
      if (src.readings == null) out.readings = null;
      else {
        const r = obj2(src.readings, `${at}readings`);
        const rd = {};
        for (const k of Object.keys(r)) {
          if (!INSP_READINGS.has(k)) throw httpError(400, `${at}readings does not take ${k}`);
          if (INSP_BOOL_READINGS.has(k)) {
            if (r[k] != null && typeof r[k] !== 'boolean') throw httpError(400, `${k} must be true or false`);
            rd[k] = r[k] == null ? null : r[k];
          } else if (k === 'head_type') {
            if (r[k] != null && !INSP_HEAD_TYPES.includes(r[k])) throw httpError(400, 'head_type must be BRUSH or PAD');
            rd[k] = r[k] == null ? null : r[k];
          } else if (k === 'pad_color') {
            if (r[k] != null && typeof r[k] !== 'string') throw httpError(400, 'pad_color must be text');
            const c = r[k] == null ? '' : r[k].trim();
            if (c.length > INSP_MAX_PAD_COLOR) throw httpError(400, `pad_color is limited to ${INSP_MAX_PAD_COLOR} characters`);
            rd[k] = c || null;
          } else if (k === 'pad_diameter') {
            rd[k] = num(r[k], 0, INSP_MAX_PAD_DIAMETER, k);
          } else if (INSP_METER_READINGS.has(k)) {
            rd[k] = num(r[k], 0, 99999, k);
          } else {
            const v = num(r[k], 0, 100, k);
            if (v != null && !Number.isInteger(v)) throw httpError(400, `${k} is a whole-number percent (0–100)`);
            rd[k] = v;
          }
        }
        out.readings = rd;
      }
    }
    if ('cells' in src) {
      const list = src.cells == null ? [] : src.cells;
      if (!Array.isArray(list)) throw httpError(400, `${at}cells must be a list`);
      if (list.length > INSP_MAX_CELLS) throw httpError(400, `${at}cells is limited to ${INSP_MAX_CELLS}`);
      const seen = new Set();
      out.cells = list.map((c, i) => {
        if (!c || typeof c !== 'object' || Array.isArray(c)) throw httpError(400, `cells[${i}] must be an object`);
        for (const k of Object.keys(c)) if (!['battery', 'cell', 'sg', 'clarity', 'level'].includes(k)) throw httpError(400, `cells[${i}] does not take ${k}`);
        if (!Number.isInteger(c.battery) || c.battery < 1 || c.battery > 6) throw httpError(400, `cells[${i}].battery must be 1–6`);
        if (typeof c.cell !== 'string' || !/^[A-F]$/.test(c.cell)) throw httpError(400, `cells[${i}].cell must be A–F`);
        const key = `${c.battery}${c.cell}`;
        if (seen.has(key)) throw httpError(400, `cell ${key} is in the list twice`);
        seen.add(key);
        return {
          battery: c.battery,
          cell: c.cell,
          sg: num(c.sg, 1, 1.4, `cells[${i}].sg`),
          clarity: optOneOf(c.clarity, INSP_CLARITY, `cells[${i}].clarity`),
          level: optOneOf(c.level, INSP_LEVEL, `cells[${i}].level`),
        };
      });
    }
    if ('items' in src) {
      const list = src.items == null ? [] : src.items;
      if (!Array.isArray(list)) throw httpError(400, `${at}items must be a list`);
      if (list.length > INSP_MAX_ITEMS) throw httpError(400, `${at}items is limited to ${INSP_MAX_ITEMS}`);
      const seen = new Set();
      out.items = list.map((it, i) => {
        if (!it || typeof it !== 'object' || Array.isArray(it)) throw httpError(400, `items[${i}] must be an object`);
        // D132: the repaired stamp is the engine's — set by INSPECT FIX, never sent on a row.
        if ('fixed' in it) throw httpError(400, `items[${i}] does not take fixed — the repaired stamp is the engine's; send INSPECT step FIX`);
        for (const k of Object.keys(it)) if (!['id', 'result', 'note', 'damage'].includes(k)) throw httpError(400, `items[${i}] does not take ${k}`);
        if (typeof it.id !== 'string' || !INSP_ROW_ID_RE.test(it.id)) throw httpError(400, `items[${i}].id must look like ctl.key_switch`);
        if (seen.has(it.id)) throw httpError(400, `row ${it.id} is answered twice`);
        seen.add(it.id);
        const row = { id: it.id, result: optOneOf(it.result, INSP_RESULTS, `items[${i}].result`), note: optStr(it.note, 120, `items[${i}].note`) };
        // D126: a renter-damage finding. Only meaningful beside a flag result —
        // the engine drops it anywhere else; this file checks the type alone.
        const dmg = optBool(it.damage, `items[${i}].damage`);
        if (dmg !== undefined) row.damage = dmg;
        return row;
      });
    }
    if ('comments' in src) out.comments = optStr(src.comments, 1000, `${at}comments`);
    return out;
  };

  if (action === 'reserve') {
    // v2: an inclusive [start, end] window. Legacy `until` is accepted as `end`
    // for any in-flight v1 client; new code never sends it. Shape only — whether
    // the window collides with another hold is the engine's call.
    const start = str(obj.start, 10, 'start', true);
    if (!DATE_RE.test(start)) throw httpError(400, 'start must be YYYY-MM-DD');
    const end = str(obj.end != null && obj.end !== '' ? obj.end : obj.until, 10, 'end', true);
    if (!DATE_RE.test(end)) throw httpError(400, 'end must be YYYY-MM-DD');
    return {
      customer: str(obj.customer, 120, 'customer', true),
      purpose: str(obj.purpose, 200, 'purpose', false),
      start,
      end,
    };
  }
  if (action === 'release') {
    // hold_id names which hold to release. Optional in shape (a single-hold unit
    // needs none); the engine rejects an ambiguous release without it.
    const hold_id = str(obj.hold_id, 64, 'hold_id', false);
    if (hold_id && !HOLD_ID_RE.test(hold_id)) throw httpError(400, 'bad hold_id');
    return hold_id ? { hold_id } : {};
  }
  if (action === 'readiness') {
    if (!READINESS.has(obj.readiness)) throw httpError(400, 'readiness must be READY, NEEDS-PREP, DOWN or NEEDS-PICKUP');
    return { readiness: obj.readiness, note: str(obj.note, 500, 'note', false) };
  }

  /* ------------------------------------------------------------- schema 3 -- */

  if (action === 'ticket_open') {
    // No ticket id: the engine assigns it. Nothing here checks that the serial
    // exists or that the customer is real — that is the vault's job.
    return {
      machine_owner: oneOf(obj.machine_owner, MACHINE_OWNERS, 'machine_owner'),
      serial: optSerial(obj.serial, 'serial'),
      equipment: optStr(obj.equipment, 200, 'equipment'),
      customer: str(obj.customer, 120, 'customer', true),
      issue: str(obj.issue, 1000, 'issue', true),
      priority: oneOf(obj.priority, PRIORITIES, 'priority'),
      site: optStr(obj.site, 200, 'site'),
      location: oneOf(obj.location, LOCATIONS, 'location'),
      intake_move: oneOf(obj.intake_move, INTAKE_MOVES, 'intake_move'),
      return_move: oneOf(obj.return_move, RETURN_MOVES, 'return_move'),
    };
  }

  if (action === 'ticket_update') {
    // Only the keys being changed travel. A stage move is the one part of this
    // action that isn't open to everyone.
    const out = { ticket: refId(obj.ticket, 'ticket') };
    const stage = optOneOf(obj.stage, STAGES, 'stage');
    if (stage) {
      if (role !== 'service' && role !== 'owner') throw httpError(403, `role ${role} cannot change a ticket stage`);
      out.stage = stage;
    }
    const note = optStr(obj.note, 1000, 'note');
    if (note) out.note = note;
    const assigned = optOneOf(obj.assigned, DRIVERS, 'assigned');
    if (assigned) out.assigned = assigned;
    const scheduled = optDate(obj.scheduled, 'scheduled');
    if (scheduled) out.scheduled = scheduled;
    const intake = optOneOf(obj.intake_move, INTAKE_MOVES, 'intake_move');
    if (intake) out.intake_move = intake;
    const ret = optOneOf(obj.return_move, RETURN_MOVES, 'return_move');
    if (ret) out.return_move = ret;
    // D79: the customer parts order rides on the WAITING-ON-PARTS move (or an
    // edit while the ticket sits there — the engine referees "while"; a stage
    // key naming any OTHER stage is a shape error we can see from here).
    // Case-insensitive vendor, stored upper; "IPC EAGLE" -> "IPC-EAGLE".
    let vendor = null;
    if (obj.vendor != null && obj.vendor !== '') {
      if (typeof obj.vendor !== 'string') throw httpError(400, 'vendor must be a string');
      vendor = optOneOf(obj.vendor.trim().toUpperCase().replace(/[\s_]+/g, '-'), WO_VENDORS, 'vendor');
    }
    if (vendor) out.vendor = vendor;
    const vref = optStr(obj.vendor_ref, 40, 'vendor_ref');
    if (vref) out.vendor_ref = vref;
    const onote = optStr(obj.order_note, 140, 'order_note');
    if (onote) out.order_note = onote;
    if ((vendor || vref || onote) && stage && stage !== 'WAITING-ON-PARTS') {
      throw httpError(400, 'vendor / vendor_ref / order_note ride only with stage WAITING-ON-PARTS');
    }
    // D134: optional `hours` (+ `who`) ride a stage move — one LABOR entry the
    // engine counts before it judges the gate. (No close_reason: v2.0 cut it —
    // like any key this action doesn't know, it is not stored.)
    const hours = optHours(obj.hours, 'hours');
    if (hours != null) {
      if (!stage) throw httpError(400, 'hours ride a stage move — use ticket_labor otherwise');
      out.hours = hours;
    }
    const hwho = optOneOf(obj.who, DRIVERS, 'who');
    if (hwho) {
      if (hours == null) throw httpError(400, 'who rides with hours');
      out.who = hwho;
    }
    if (Object.keys(out).length < 2) throw httpError(400, 'ticket_update needs at least one field to change');
    return out;
  }

  if (action === 'dispatch_add') {
    return {
      kind: oneOf(obj.kind, KINDS, 'kind'),
      serial: optSerial(obj.serial, 'serial'),
      ticket: obj.ticket == null || obj.ticket === '' ? null : refId(obj.ticket, 'ticket'),
      what: str(obj.what, 200, 'what', true),
      customer: optStr(obj.customer, 120, 'customer'),
      address: optStr(obj.address, 300, 'address'),
      date: optDate(obj.date, 'date'),
      note: optStr(obj.note, 500, 'note'),
    };
  }

  if (action === 'dispatch_claim') {
    return {
      dispatch_id: refId(obj.dispatch_id, 'dispatch_id'),
      rig: oneOf(obj.rig, RIGS, 'rig'),
      date: (() => {
        const v = optDate(obj.date, 'date');
        if (!v) throw httpError(400, 'date is required');
        return v;
      })(),
      driver: oneOf(obj.driver, DRIVERS, 'driver'),
    };
  }

  if (action === 'dispatch_done') {
    // D134: `hours` = the driver's door-to-door time for the run. Optional here
    // always — from 2027-01-01 the ENGINE refuses a Done without it.
    const out = { dispatch_id: refId(obj.dispatch_id, 'dispatch_id'), note: optStr(obj.note, 500, 'note') };
    const hours = optHours(obj.hours, 'hours');
    if (hours != null) out.hours = hours;
    return out;
  }

  if (action === 'ticket_labor') {
    // D134 H1: the work order's LABOR entry on a ticket — same rule (who from
    // the crew, quarter hours 0.25–40, kind LABOR|TRAVEL stored upper and only
    // when sent, note ≤ 200). No `damage` (that is the work order's) and no
    // unknown keys: each is a 400 by name.
    for (const k of Object.keys(obj)) {
      if (!TICKET_LABOR_KEYS.includes(k)) throw httpError(400, `ticket_labor does not take ${k}`);
    }
    const out = {
      ticket: refId(obj.ticket, 'ticket'),
      date: optDate(obj.date, 'date'),
      who: oneOf(obj.who, DRIVERS, 'who'),
      hours: quarterHours(obj.hours, 'hours'),
      note: optStr(obj.note, 200, 'note'),
    };
    if (obj.kind != null) out.kind = oneOf(String(obj.kind).toUpperCase(), WO_LABOR_KINDS, 'kind');
    return out;
  }

  if (action === 'dispatch_cancel') {
    return { dispatch_id: refId(obj.dispatch_id, 'dispatch_id') };
  }

  /* ------------------------------------------------------------- schema 5 -- */

  // A typed-in dollar figure. Not money we computed and not money we display —
  // the engine recomputes the commission from it. Rejects a string so "14,250"
  // fails here rather than arriving in the vault as NaN.
  const optValue = (v, field) => {
    if (v == null || v === '') return null;
    if (typeof v !== 'number' || !isFinite(v)) throw httpError(400, `${field} must be a number`);
    if (v < 0 || v > MAX_LEAD_VALUE) throw httpError(400, `${field} is out of range`);
    return Math.round(v * 100) / 100;
  };

  if (action === 'lead_open') {
    // No lead id: the engine assigns it, exactly as it does a ticket number.
    // `force` overrides the engine's duplicate check, so it is Matt's alone —
    // for anyone else it is dropped rather than refused, because the safe
    // reading of an unexpected force is "leave the de-dup switched on".
    return {
      customer: str(obj.customer, 120, 'customer', true),
      contact: optStr(obj.contact, 120, 'contact'),
      phone: optStr(obj.phone, 40, 'phone'),
      email: optStr(obj.email, 200, 'email'),
      site: optStr(obj.site, 200, 'site'),
      source: oneOf(obj.source, LEAD_SOURCES, 'source'),
      interest: oneOf(obj.interest, LEAD_INTERESTS, 'interest'),
      machine: optStr(obj.machine, 200, 'machine'),
      serial: optSerial(obj.serial, 'serial'),
      value: optValue(obj.value, 'value'),
      priority: oneOf(obj.priority, PRIORITIES, 'priority'),
      assigned: optOneOf(obj.assigned, ASSIGNEES, 'assigned'),
      next_action: optStr(obj.next_action, 300, 'next_action'),
      note: optStr(obj.note, 1000, 'note'),
      related_ticket: obj.related_ticket == null || obj.related_ticket === '' ? null : refId(obj.related_ticket, 'related_ticket'),
      machinio_ref: optStr(obj.machinio_ref, 64, 'machinio_ref'),
      force: role === 'owner' && obj.force === true,
    };
  }

  if (action === 'lead_update') {
    // Only the keys being changed travel. `service` gets the note and nothing
    // else — a tech relaying "they called back" is useful; a tech re-pricing
    // the deal is not, and a silently-dropped key would be worse than a 403.
    if (role === 'service') {
      for (const k of Object.keys(obj)) {
        if (!SERVICE_LEAD_KEYS.has(k)) throw httpError(403, `role service may only add a note to a lead (got ${k})`);
      }
    }
    const out = { lead: refId(obj.lead, 'lead') };
    const stage = optOneOf(obj.stage, LEAD_STAGES, 'stage');
    if (stage) out.stage = stage;
    const note = optStr(obj.note, 1000, 'note');
    if (note) out.note = note;
    const next = optStr(obj.next_action, 300, 'next_action');
    if (next) out.next_action = next;
    const value = optValue(obj.value, 'value');
    if (value != null) out.value = value;
    const assigned = optOneOf(obj.assigned, ASSIGNEES, 'assigned');
    if (assigned) out.assigned = assigned;
    const priority = optOneOf(obj.priority, PRIORITIES, 'priority');
    if (priority) out.priority = priority;
    // D143 BB4: on a parked lead, `wake: true` brings it back now and `until` (+ the note) moves its date.
    // Shape only — whether the lead IS parked, and the six-month window, are the engine's. service never
    // gets here with either (SERVICE_LEAD_KEYS above 403s them).
    if (obj.wake != null) {
      if (obj.wake !== true) throw httpError(400, 'wake must be true');
      out.wake = true;
    }
    const until = optDate(obj.until, 'until');
    if (until) out.until = until;
    const demoDate = optDate(obj.demo_date, 'demo_date');
    if (demoDate) out.demo_date = demoDate;
    const demoSerial = optSerial(obj.demo_serial, 'demo_serial');
    if (demoSerial) out.demo_serial = demoSerial;
    const invoice = optStr(obj.invoice, 64, 'invoice');
    if (invoice) out.invoice = invoice;
    // D55: the customer's PO number. Shape only, like `invoice` — the engine is
    // what refuses a PO-RECEIVED that has no PO behind it, because that is a
    // rule about the lead's state and the vault owns state.
    const po = optStr(obj.po, 64, 'po');
    if (po) out.po = po;
    const quote = optStr(obj.quote, 64, 'quote');
    if (quote) out.quote = quote;
    const machine = optStr(obj.machine, 200, 'machine');
    if (machine) out.machine = machine;
    const serial = optSerial(obj.serial, 'serial');
    if (serial) out.serial = serial;
    for (const [k, max] of [['contact', 120], ['phone', 40], ['email', 200], ['site', 200]]) {
      const v = optStr(obj[k], max, k);
      if (v) out[k] = v;
    }
    if (Object.keys(out).length < 2) throw httpError(400, 'lead_update needs at least one field to change');
    return out;
  }

  /* ------------------------------------------------------------- schema 6 -- */

  if (action === 'doc_attach') {
    // Carries an id, never bytes — the file went to POST /api/doc first. Shape
    // only here; crewEvent does the one existence check, on our own store.
    const doc_id = str(obj.doc_id, 64, 'doc_id', true);
    if (!DOC_ID_RE.test(doc_id)) throw httpError(400, 'bad doc_id');
    const record = docRecord(str(obj.record, 40, 'record', true));
    if (!record) throw httpError(400, `record must be ${DOC_RECORD_HINT}`);
    const kind = oneOf(String(obj.kind || '').toUpperCase(), CREW_DOC_KINDS, 'kind');
    if (record.startsWith('U-') && kind !== 'PHOTO') throw httpError(400, 'a unit takes PHOTO only');   // D131
    return {
      record,
      doc_id,
      kind,
      name: str(obj.name, DOC_NAME_MAX, 'name', true),
    };
  }

  if (action === 'doc_detach') {
    // D77. Shape only — deliberately NO docmeta existence check (unlike
    // doc_attach): once filed, the bytes may already be evicted from our KV
    // cache, and the vault is the authority. The engine is idempotent.
    const doc_id = str(obj.doc_id, 64, 'doc_id', true);
    if (!DOC_ID_RE.test(doc_id)) throw httpError(400, 'bad doc_id');
    const record = docRecord(str(obj.record, 40, 'record', true));
    if (!record) throw httpError(400, `record must be ${DOC_RECORD_HINT}`);
    return { record, doc_id };
  }

  if (action === 'unit_listing') {
    // D131 — {serial, listed, price?}. Shape only: whether the unit exists, is
    // retired, or matches a catalog model is the engine's (it rejects by name).
    for (const k of Object.keys(obj)) {
      if (!['serial', 'listed', 'price'].includes(k)) throw httpError(400, `unit_listing: unknown key "${k}"`);
    }
    const s = obj.serial == null || obj.serial === '' ? (serial || '') : obj.serial;
    if (typeof s !== 'string' || !SERIAL_RE.test(s)) throw httpError(400, 'bad serial');
    if (typeof obj.listed !== 'boolean') throw httpError(400, 'listed must be true or false');
    const out = { serial: s, listed: obj.listed };
    if (obj.price != null) {
      if (typeof obj.price !== 'number' || !Number.isInteger(obj.price) || obj.price < 1 || obj.price > MAX_LISTING_PRICE) {
        throw httpError(400, `price must be whole dollars, 1 to ${MAX_LISTING_PRICE}`);
      }
      out.price = obj.price;
    }
    return out;
  }

  if (action === 'lead_close') {
    // WON is not an outcome here: a win is reached by moving the stage to
    // INVOICED, which names the invoice. Closing is for the ones that didn't.
    const outcome = oneOf(obj.outcome, LEAD_OUTCOMES, 'outcome');
    if (outcome === 'BACKBURNER') {
      // D143 BB2 — a park, not a close: a come-back date and what the customer said, both required; no
      // reason (an `email` block never reaches here — leadDecline refuses any outcome but LOST). Which
      // stages may park and the six-month window are the engine's; this is shape.
      if (obj.reason != null && obj.reason !== '') throw httpError(400, 'a backburner park takes no reason');
      const until = optDate(obj.until, 'until');
      if (!until) throw httpError(400, 'until is required (YYYY-MM-DD) — the day it comes back');
      const note = optStr(obj.note, PARK_NOTE_MAX, 'note');
      if (!note) throw httpError(400, 'note is required — what did the customer say?');
      return { lead: refId(obj.lead, 'lead'), outcome, reason: null, note, until };
    }
    if (obj.until != null && obj.until !== '') throw httpError(400, 'until rides only on a BACKBURNER park');
    return {
      lead: refId(obj.lead, 'lead'),
      outcome,
      reason: optOneOf(obj.reason, LOST_REASONS, 'reason'),
      note: optStr(obj.note, 1000, 'note'),
    };
  }

  if (action === 'rental_update') {
    // `agreement` is OPAQUE (D59): a legacy Integra int (4211) or a WSS-paper
    // string ("R092526A"). Kept in the type it arrived in — coercing either way
    // would hand the engine an id that matches nothing. `date` is optional (the
    // engine defaults it to today); "not in the future" is business state, and
    // the site's picker caps it — this file checks the shape only.
    const ag = obj.agreement;
    let agreement;
    if (typeof ag === 'number') {
      if (!Number.isSafeInteger(ag) || ag <= 0) throw httpError(400, 'bad agreement');
      agreement = ag;
    } else {
      agreement = refId(ag, 'agreement');
    }
    return {
      agreement,
      action: oneOf(obj.action, RENTAL_VERBS, 'action'),
      date: optDate(obj.date, 'date'),
      note: optStr(obj.note, 200, 'note'),
    };
  }

  if (action === 'work_order') {
    const verb = oneOf(obj.action, WO_VERBS, 'action');
    const step = verb === 'INSPECT' ? oneOf(obj.step, INSP_STEPS, 'step') : null;
    // D69: SKIP is "no inspection, and here's why" — a sheet section riding
    // along is a contradiction, so it is refused by name before the key check
    // turns it into a generic "does not take".
    if (step === 'SKIP' || step === 'FIX') {   // D132: a FIX stamps one row; it is not a save
      const sec = INSP_SECTIONS.find((k) => k in obj);
      if (sec) throw httpError(400, `${step} carries no sheet sections (got ${sec}) — SAVE them or drop them`);
    }
    const allowed = step ? WO_INSPECT_KEYS[step] : WO_KEYS[verb];
    for (const k of Object.keys(obj)) {
      if (!allowed.includes(k)) throw httpError(400, `${step ? `INSPECT ${step}` : verb} does not take ${k}`);
    }
    // OPEN names the unit by serial, and mints the W-number. Every other verb
    // (D69, generalising D67c) is keyed on EXACTLY ONE of payload.work_order or
    // the top-level serial: a work order opened on this phone a minute ago has
    // no W-number until the engine runs, and the engine resolves a serial to
    // its one OPEN work order. Both or neither is ambiguous — 400.
    if (verb === 'OPEN' && !serial) throw httpError(400, 'OPEN needs the unit serial');
    const hasWo = obj.work_order != null && obj.work_order !== '';
    if (verb !== 'OPEN') {
      if (hasWo && serial) throw httpError(400, `${verb} is keyed on work_order or serial, not both`);
      if (!hasWo && !serial) throw httpError(400, `${verb} needs the work_order (or, before it has one, the serial)`);
    }
    const woKey = () => {
      if (!hasWo) return {};
      const t = str(obj.work_order, 16, 'work_order', true);
      if (!WO_ID_RE.test(t)) throw httpError(400, 'work_order must look like W1001');
      return { work_order: t };
    };
    const parts = (required) => {
      const list = obj.parts == null ? [] : obj.parts;
      if (!Array.isArray(list)) throw httpError(400, 'parts must be a list');
      if (required && !list.length) throw httpError(400, 'parts needs at least one line');
      if (list.length > WO_MAX_LINES) throw httpError(400, `parts is limited to ${WO_MAX_LINES} lines per tap`);
      return list.map((ln, i) => {
        if (!ln || typeof ln !== 'object' || Array.isArray(ln)) throw httpError(400, `parts[${i}] must be an object`);
        for (const k of Object.keys(ln)) if (!WO_PART_KEYS.has(k)) throw httpError(400, `parts[${i}] does not take ${k}`);
        const qty = ln.qty;
        if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw httpError(400, `parts[${i}].qty must be a whole number 1–99`);
        const out = {
          manufacturer: oneOf(ln.manufacturer, WO_MANUFACTURERS, `parts[${i}].manufacturer`),
          part_number: str(ln.part_number, 40, `parts[${i}].part_number`, true),
          description: optStr(ln.description, 80, `parts[${i}].description`),
          qty,
        };
        // D68: absent stays absent — the engine reads a missing source as VENDOR.
        const src = optOneOf(ln.source, WO_PART_SOURCES, `parts[${i}].source`);
        if (src) out.source = src;
        // D126: the renter broke it — a boolean, never money. Absent = WSS's cost.
        const dmg = optBool(ln.damage, `parts[${i}].damage`);
        if (dmg !== undefined) out.damage = dmg;
        return out;
      });
    };
    const note = () => optStr(obj.note, 200, 'note');

    if (verb === 'OPEN') {
      // `purpose` may be left off — the engine picks it from the unit's
      // readiness (NEEDS-PREP → RETURN, DOWN / ON-RENT → REPAIR, READY →
      // CHECKOUT, else PM). RENT-READY passes; the engine maps it.
      const out = { action: verb, purpose: optOneOf(obj.purpose, WO_PURPOSES, 'purpose'), note: note(), parts: parts(false) };
      // D69: a first SAVE of the sheet the work order is born with. An OBJECT
      // of sections — the D67 I-number back-link ("I1001") is retired.
      if (obj.inspection != null) {
        if (typeof obj.inspection !== 'object' || Array.isArray(obj.inspection)) {
          throw httpError(400, 'inspection on OPEN is an object of sheet sections (D69) — the I-number back-link is retired');
        }
        for (const k of Object.keys(obj.inspection)) {
          if (!INSP_SECTIONS.includes(k)) throw httpError(400, `inspection does not take ${k}`);
        }
        out.inspection = inspSections(obj.inspection, 'inspection.');
      }
      return out;
    }
    if (verb === 'INSPECT') {
      const key = woKey();
      if (step === 'SAVE') {
        const out = inspSections(obj, '');
        if (!Object.keys(out).length) throw httpError(400, 'INSPECT SAVE needs at least one section');
        return { action: verb, step, ...key, ...out };
      }
      if (step === 'DONE') {
        // Which tech signs is the crew enum; "has an hours reading" is the
        // sheet's state, so the engine checks it (the page mirrors it).
        return { action: verb, step, ...key, tech: optOneOf(obj.tech, DRIVERS, 'tech'), ...inspSections(obj, '') };
      }
      if (step === 'SKIP') {
        // "No inspection" is a choice somebody owns — the reason is the owning.
        const reason = str(obj.reason, INSP_MAX_REASON, 'reason', true);
        if (!reason) throw httpError(400, 'reason is required — say why there is no inspection');
        return { action: verb, step, ...key, reason };
      }
      if (step === 'FIX') {
        // D132: "fixed it" on one flagged row. Which rows exist, that the row is
        // a flag, that the sheet isn't SKIPPED and the WO is OPEN — the engine's.
        if (typeof obj.item !== 'string' || !INSP_ROW_ID_RE.test(obj.item)) throw httpError(400, 'item must be a row id like sq.blades');
        if (obj.clear != null) {
          if (obj.clear !== true) throw httpError(400, 'clear must be true (or absent)');
          if (obj.note != null && obj.note !== '') throw httpError(400, 'FIX with clear: true takes no note');
          return { action: verb, step, ...key, item: obj.item, clear: true };
        }
        return { action: verb, step, ...key, item: obj.item, note: optStr(obj.note, INSP_MAX_ITEM_NOTE, 'note') };
      }
      // REOPEN: owner, or the tech within 24 h of DONE / SKIP — who did what
      // and when is business state, so the engine referees it.
      return { action: verb, step, ...key, note: note() };
    }
    if (verb === 'ADD-PARTS') return { action: verb, ...woKey(), parts: parts(true) };
    // D126: `damage` on PART-STATE. A damage-only flip (no state, no source)
    // marks / unmarks a line as the renter's and touches no state — any crew
    // role, like the IN-TRANSIT / DELIVERED taps. Neither key → nothing to do.
    const partDamage = verb === 'PART-STATE' ? optBool(obj.damage, 'damage') : undefined;
    const noState = obj.state == null || obj.state === '';
    const noSource = obj.source == null || obj.source === '';
    if (verb === 'PART-STATE' && noState && noSource) {
      if (partDamage === undefined) throw httpError(400, 'PART-STATE needs a state, source SHOP-STOCK, or damage — nothing to do');
      for (const k of ['date', 'vendor', 'vendor_ref', 'tracking']) {
        if (obj[k] != null && obj[k] !== '') throw httpError(400, `a damage-only PART-STATE has no ${k}`);
      }
      if (!Number.isInteger(obj.line) || obj.line < 1 || obj.line > 99) throw httpError(400, 'line must be a line number');
      return { action: verb, ...woKey(), line: obj.line, damage: partDamage, note: note() };
    }
    if (verb === 'PART-STATE' && !noSource) {
      // D68 "Use from stock": REQUESTED -> DELIVERED off the shelf. SHOP-STOCK is
      // the only source a tap may set here, `state` may be left off (or say
      // DELIVERED), and nothing vendor-shaped rides along — there was no order.
      // Whether the line is still REQUESTED is the engine's call.
      if (obj.source !== 'SHOP-STOCK') throw httpError(400, 'PART-STATE source may only be SHOP-STOCK');
      if (obj.state != null && obj.state !== '' && obj.state !== 'DELIVERED') {
        throw httpError(400, `a stock pull lands DELIVERED — state ${obj.state} does not go with source SHOP-STOCK`);
      }
      for (const k of ['vendor', 'vendor_ref', 'tracking']) {
        if (obj[k] != null && obj[k] !== '') throw httpError(400, `a stock pull has no ${k}`);
      }
      if (role !== 'owner' && role !== 'service') throw httpError(403, `role ${role} cannot pull a part from stock`);
      if (!Number.isInteger(obj.line) || obj.line < 1 || obj.line > 99) throw httpError(400, 'line must be a line number');
      const pull = {
        action: verb, ...woKey(), line: obj.line, state: 'DELIVERED', source: 'SHOP-STOCK',
        date: optDate(obj.date, 'date'), note: note(),
      };
      if (partDamage !== undefined) pull.damage = partDamage;
      return pull;
    }
    if (verb === 'PART-STATE') {
      const state = oneOf(obj.state, WO_PART_STATES, 'state');
      // Matt places orders — he is the one who reads "PO W1001" to the vendor.
      // A box on the move or on the shelf is the techs' to call as well.
      if (state === 'ORDERED' && role !== 'owner') throw httpError(403, `role ${role} cannot mark a part ordered`);
      if (state !== 'ORDERED' && role !== 'owner' && role !== 'service') throw httpError(403, `role ${role} cannot move a part to ${state}`);
      if (!Number.isInteger(obj.line) || obj.line < 1 || obj.line > 99) throw httpError(400, 'line must be a line number');
      const move = {
        action: verb,
        ...woKey(),
        line: obj.line,
        state,
        date: optDate(obj.date, 'date'),
        vendor: optOneOf(obj.vendor, WO_VENDORS, 'vendor'),
        vendor_ref: optStr(obj.vendor_ref, 40, 'vendor_ref'),
        tracking: optStr(obj.tracking, 60, 'tracking'),
        note: note(),
      };
      if (partDamage !== undefined) move.damage = partDamage;
      return move;
    }
    if (verb === 'LABOR') {
      const h = quarterHours(obj.hours, 'hours');                    // D134: the one hours rule, shared
      const out = { action: verb, ...woKey(), date: optDate(obj.date, 'date'), who: oneOf(obj.who, DRIVERS, 'who'), hours: h, note: note() };
      // D71: travel vs labor hours. Absent = LABOR (the engine defaults it), so
      // the key is only stored when sent; case-insensitive, anything else a 400.
      if (obj.kind != null) out.kind = oneOf(String(obj.kind).toUpperCase(), WO_LABOR_KINDS, 'kind');
      const dmg = optBool(obj.damage, 'damage');                     // D126: hours on renter damage
      if (dmg !== undefined) out.damage = dmg;
      return out;
    }
    if (verb === 'SCHEDULE') {
      // D92: either a date (with an optional tech) or `clear: true` — never
      // both, never neither. Past dates are the engine's refusal (it owns the
      // clock); this file only shapes the payload.
      const out = { action: verb, ...woKey(), note: note() };
      if (obj.clear != null) {
        if (obj.clear !== true) throw httpError(400, 'clear must be true');
        if (obj.date != null || obj.tech != null) throw httpError(400, 'clear takes no date or tech');
        out.clear = true;
        return out;
      }
      const date = optDate(obj.date, 'date');
      if (!date) throw httpError(400, 'SCHEDULE needs a date (or clear: true)');
      out.date = date;
      if (obj.tech != null) out.tech = oneOf(obj.tech, DRIVERS, 'tech');
      return out;
    }
    if (verb === 'CLOSE') {
      if (role !== 'owner') throw httpError(403, `role ${role} cannot close a work order`);
      // D69: the close is the ready call. Absent = the engine's default (true);
      // anything but a real boolean is a 400 — "yes" is not a readiness decision.
      const out = { action: verb, ...woKey(), note: note() };
      if (obj.ready != null) {
        if (typeof obj.ready !== 'boolean') throw httpError(400, 'ready must be true or false');
        out.ready = obj.ready;
      }
      // D126: hand marked damage off to a ticket for the renter. Absent = the
      // engine's default (true); anything but a boolean is a 400.
      const bill = optBool(obj.bill, 'bill');
      if (bill !== undefined) out.bill = bill;
      return out;
    }
    // CANCEL is owner, or whoever opened it while nothing has been ordered —
    // both halves are business state (opened_by, line states), so the engine
    // referees it and this file passes any role through.
    return { action: verb, ...woKey(), note: note() };
  }

  /* ----------------------------------------------------------- D88 parts -- */

  if (action === 'parts_open' || action === 'parts_update' || action === 'parts_close') {
    const allowed = action === 'parts_open' ? P_OPEN_KEYS : action === 'parts_update' ? P_UPDATE_KEYS : P_CLOSE_KEYS;
    for (const k of Object.keys(obj)) {
      if (!allowed.includes(k)) throw httpError(400, `${action} does not take "${k}"`);
    }
    const optEnum = (k, set) => optOneOf(obj[k] == null || obj[k] === '' ? null : String(obj[k]).trim().toUpperCase(), set, k);
    // Case-insensitive vendor, stored upper; "IPC EAGLE" -> "IPC-EAGLE" (the D79 rule).
    const vendorOf = (v) => {
      if (v == null || v === '') return null;
      if (typeof v !== 'string') throw httpError(400, 'vendor must be a string');
      return oneOf(v.trim().toUpperCase().replace(/[\s_]+/g, '-'), WO_VENDORS, 'vendor');
    };
    const idOf = (v, re, field, what) => {
      if (v == null || v === '') return null;
      const t = str(v, 16, field, true).toUpperCase();
      if (!re.test(t)) throw httpError(400, `${field} must be a ${what}`);
      return t;
    };
    const order = () => idOf(obj.order, P_ID_RE, 'order', 'parts order id (P1001)') || (() => { throw httpError(400, 'order is required'); })();

    if (action === 'parts_open') {
      // No P-number: the engine assigns it, exactly as it does a ticket or a lead.
      return {
        customer: str(obj.customer, 120, 'customer', true),
        contact: optStr(obj.contact, 120, 'contact'),
        phone: optStr(obj.phone, 40, 'phone'),
        email: optStr(obj.email, 200, 'email'),
        parts: str(obj.parts, 2000, 'parts', true),
        terms: optEnum('terms', P_TERMS),
        supply: optEnum('supply', P_SUPPLY),
        ship_to: optEnum('ship_to', P_SHIP_TO),
        ship_address: optStr(obj.ship_address, 200, 'ship_address'),
        source: optEnum('source', P_SOURCES),
        assigned: optOneOf(obj.assigned, ASSIGNEES, 'assigned'),
        value: optValue(obj.value, 'value'),
        machine: optStr(obj.machine, 200, 'machine'),
        serial: optSerial(obj.serial, 'serial'),
        related_ticket: idOf(obj.related_ticket, S_ID_RE, 'related_ticket', 'ticket id (S1030)'),
        related_lead: idOf(obj.related_lead, L_ID_RE, 'related_lead', 'lead id (L1037)'),
        note: optStr(obj.note, 1000, 'note'),
      };
    }

    if (action === 'parts_update') {
      // Only the keys being changed travel. `service` gets the note and nothing
      // else — the same rule as a lead, and a 403 rather than a silent drop.
      if (role === 'service') {
        for (const k of Object.keys(obj)) {
          if (!SERVICE_PARTS_KEYS.has(k)) throw httpError(403, `role service may only add a note to a parts order (got ${k})`);
        }
      }
      const out = { order: order() };
      const stage = optEnum('stage', P_STAGES);
      // ORDERED spends the money — Matt places the vendor order (the D65 rule).
      // Whether the gate is satisfied (paid + invoice / customer PO) is state: the engine's.
      if (stage === 'ORDERED' && role !== 'owner') throw httpError(403, 'only the owner moves a parts order to ORDERED');
      if (stage) out.stage = stage;
      const put = (k, v) => { if (v != null && v !== '') out[k] = v; };
      put('note', optStr(obj.note, 1000, 'note'));
      put('parts', optStr(obj.parts, 2000, 'parts'));
      put('vendor', vendorOf(obj.vendor));
      put('vendor_ref', optStr(obj.vendor_ref, 64, 'vendor_ref'));
      put('tracking', optStr(obj.tracking, 64, 'tracking'));
      // D98 — a tracking number is a box. Where it came from and what's in it
      // describe THAT box, so neither may travel without the number.
      for (const k of ['ship_from', 'ship_lines']) {
        if (obj[k] != null && obj[k] !== '' && !out.tracking) throw httpError(400, `${k} only travels with tracking`);
      }
      put('ship_from', optEnum('ship_from', P_SHIP_FROM));
      put('ship_lines', optStr(obj.ship_lines, 300, 'ship_lines'));
      put('quote', optStr(obj.quote, 64, 'quote'));
      put('value', optValue(obj.value, 'value'));
      put('customer_po', optStr(obj.customer_po, 64, 'customer_po'));
      put('invoice', optStr(obj.invoice, 64, 'invoice'));
      put('paid', optDate(obj.paid, 'paid'));
      put('assigned', optOneOf(obj.assigned, ASSIGNEES, 'assigned'));
      put('terms', optEnum('terms', P_TERMS));
      put('supply', optEnum('supply', P_SUPPLY));
      put('ship_to', optEnum('ship_to', P_SHIP_TO));
      put('ship_address', optStr(obj.ship_address, 200, 'ship_address'));
      put('contact', optStr(obj.contact, 120, 'contact'));
      put('phone', optStr(obj.phone, 40, 'phone'));
      put('email', optStr(obj.email, 200, 'email'));
      put('machine', optStr(obj.machine, 200, 'machine'));
      put('serial', optSerial(obj.serial, 'serial'));
      if (Object.keys(out).length < 2) throw httpError(400, 'parts_update needs at least one field to change');
      return out;
    }

    // parts_close. COMPLETE names the invoice and closes the books on it — Matt's.
    // "Sales only before ORDERED" is the order's state, so the engine referees that half.
    const outcome = oneOf(obj.outcome == null ? obj.outcome : String(obj.outcome).trim().toUpperCase(), P_OUTCOMES, 'outcome');
    if (outcome === 'COMPLETE' && role !== 'owner') throw httpError(403, 'only the owner closes a parts order COMPLETE');
    const reason = optEnum('reason', P_REASONS);
    return {
      order: order(),
      outcome,
      reason: outcome === 'LOST' ? reason : null,
      invoice: optStr(obj.invoice, 64, 'invoice'),
      note: optStr(obj.note, 1000, 'note'),
    };
  }

  /* ---------------------------------------------------------- D127 stock -- */

  if (action === 'stock_order') {
    // `source` (and the money words, if refuseMoneyKeys ever changes) — by name, at any depth.
    const refuse = (v, at, depth) => {
      if (!v || typeof v !== 'object' || depth > 4) return;
      for (const [k, x] of Object.entries(v)) {
        const here = Array.isArray(v) ? `${at}[${k}]` : (at ? `${at}.${k}` : k);
        if (!Array.isArray(v) && K_REFUSED_KEYS.has(k.toLowerCase())) {
          throw httpError(400, `refused: "${here}" — a stock order carries no ${k === 'source' ? 'source (every line is a vendor order)' : 'cost, rate or price'} (D127)`);
        }
        refuse(x, here, depth + 1);
      }
    };
    refuse(obj, '', 0);
    const verb = oneOf(obj.action, K_VERBS, 'action');
    for (const k of Object.keys(obj)) {
      if (!K_KEYS[verb].includes(k)) throw httpError(400, `stock_order ${verb} does not take ${k}`);
    }
    if (serial) throw httpError(400, 'a stock order has no serial');
    const kKey = () => {
      const t = str(obj.stock_order, 16, 'stock_order', true);
      if (!K_ID_RE.test(t)) throw httpError(400, 'stock_order must look like K1001');
      return { stock_order: t };
    };
    const lines = () => {
      const list = obj.parts;
      if (!Array.isArray(list)) throw httpError(400, 'parts must be a list');
      if (!list.length) throw httpError(400, 'parts needs at least one line');
      if (list.length > K_MAX_LINES) throw httpError(400, `parts is limited to ${K_MAX_LINES} lines per tap`);
      return list.map((ln, i) => {
        if (!ln || typeof ln !== 'object' || Array.isArray(ln)) throw httpError(400, `parts[${i}] must be an object`);
        for (const k of Object.keys(ln)) if (!K_PART_KEYS.has(k)) throw httpError(400, `parts[${i}] does not take ${k}`);
        const qty = ln.qty;
        if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw httpError(400, `parts[${i}].qty must be a whole number 1–99`);
        return {
          manufacturer: oneOf(ln.manufacturer, WO_MANUFACTURERS, `parts[${i}].manufacturer`),
          part_number: str(ln.part_number, 40, `parts[${i}].part_number`, true),
          description: optStr(ln.description, 80, `parts[${i}].description`),
          qty,
        };
      });
    };
    const note = () => optStr(obj.note, 200, 'note');
    if (verb === 'OPEN') return { action: verb, note: note(), parts: lines() };
    if (verb === 'ADD-PARTS') return { action: verb, ...kKey(), parts: lines() };
    if (verb === 'PART-STATE') {
      const state = oneOf(obj.state, WO_PART_STATES, 'state');
      // The D65 matrix: Matt places orders; a box on the move or on the shelf is
      // the techs' to call too. CANCELLED is the owner's, or the opener's while
      // the line is REQUESTED — business state, so the engine referees that one.
      if (state === 'ORDERED' && role !== 'owner') throw httpError(403, `role ${role} cannot mark a part ordered`);
      if ((state === 'IN-TRANSIT' || state === 'DELIVERED') && role !== 'owner' && role !== 'service') {
        throw httpError(403, `role ${role} cannot move a part to ${state}`);
      }
      if (!Number.isInteger(obj.line) || obj.line < 1 || obj.line > 99) throw httpError(400, 'line must be a line number');
      return {
        action: verb, ...kKey(), line: obj.line, state,
        date: optDate(obj.date, 'date'),
        vendor: optOneOf(obj.vendor, WO_VENDORS, 'vendor'),
        vendor_ref: optStr(obj.vendor_ref, 40, 'vendor_ref'),
        tracking: optStr(obj.tracking, 60, 'tracking'),
        note: note(),
      };
    }
    // CANCEL: owner, or the opener while every line is REQUESTED — the engine's call.
    return { action: verb, ...kKey(), note: note() };
  }

  return {}; // every action in ACTION_ROLES is handled above
}

/**
 * DELETE /api/event/<id> — undo your own unapplied tap (D46).
 *
 * A "wrong button" valve, not moderation: you may delete an event you created,
 * and only while it is still pending. `owner` gets NO override — Matt undoing
 * Josh's tap would be a silent edit of someone else's proposal, and the way to
 * change a colleague's pending write is to talk to them or make your own.
 *
 * Deletes exactly one key. Never touches `snapshot`, never bulk-deletes, and
 * never logs the id alongside anything that identifies the token.
 */
async function crewUndoEvent({ env, me, rawId }) {
  let id;
  try { id = decodeURIComponent(rawId); } catch { throw httpError(400, 'bad event id'); }

  const bare = id.startsWith('evt:') ? id.slice(4) : id;
  if (!EVENT_ID_RE.test(bare)) throw httpError(400, 'bad event id');
  const key = `evt:${bare}`;

  const stored = await env.FLEET_KV.get(key, 'json');
  // Already drained by the engine, or never existed. The client turns this into
  // "already applied — change it with a new tap", which is the honest reading:
  // by the time you tapped undo it was gone.
  if (!stored) return json({ error: 'event not found' }, 404);

  if (stored.actor !== me.name) throw httpError(403, 'you can only undo your own events');
  // D83: the email already went. Deleting the event would only hide a quote the
  // customer is holding — the confirm sheet before Send is the valve.
  if (stored.action === 'quote_send') throw httpError(403, 'a sent quote cannot be undone — the email already went');
  // D137 OT6: the same for a decline — the customer already has the email.
  if (stored.action === 'lead_close' && stored.result && stored.result.sent_at) throw httpError(403, 'a sent decline cannot be undone — the email already went');

  await env.FLEET_KV.delete(key);
  return json({ ok: true, id: bare });
}

async function crewHealth({ env }) {
  const [meta, pending_count] = await Promise.all([snapshotMeta(env), countEvents(env)]);
  return json({
    published_at: meta ? meta.published_at : null,
    generated_at: meta ? meta.generated_at : null,
    run_id: meta ? meta.run_id : null,
    pending_count,
  });
}

/* ------------------------------------------------------------------ admin */

async function adminPublish({ request, env }) {
  // 2026-11-18: the engine gzips the snapshot (800 KB -> ~100 KB) so a choked home upstream
  // can't time the publish out. Sniff the gzip magic bytes rather than trust Content-Encoding
  // (the edge may or may not have decoded it already); plain JSON bodies still work.
  const raw = new Uint8Array(await request.arrayBuffer());
  let text;
  if (raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    const ds = new Response(raw).body.pipeThrough(new DecompressionStream('gzip'));
    text = await new Response(ds).text();
  } else {
    text = new TextDecoder().decode(raw);
  }
  if (text.length > MAX_SNAPSHOT_BYTES) throw httpError(413, 'snapshot too large');

  let doc;
  try { doc = JSON.parse(text); } catch { throw httpError(400, 'snapshot is not valid JSON'); }
  if (!doc || typeof doc !== 'object' || !doc.meta || !Number.isInteger(doc.meta.schema_version)) {
    throw httpError(400, 'snapshot needs meta.schema_version');
  }

  refuseTicketMoney(doc.service_queue);
  refusePartsMoney(doc.parts_orders);
  refuseStockMoney(doc.stock_orders);   // D127

  const metadata = {
    published_at: new Date().toISOString(),
    generated_at: typeof doc.meta.generated_at === 'string' ? doc.meta.generated_at : null,
    run_id: typeof doc.meta.run_id === 'string' ? doc.meta.run_id.slice(0, 80) : null,
    schema_version: doc.meta.schema_version,
  };
  // Replaced atomically: KV writes are whole-value.
  await env.FLEET_KV.put('snapshot', text, { metadata });

  return json({
    ok: true,
    ...metadata,
    bytes: text.length,
    units: Array.isArray(doc.units) ? doc.units.length : null,
    agreements: Array.isArray(doc.agreements) ? doc.agreements.length : null,
  });
}

async function adminEvents({ env }) {
  const events = await listEvents(env);
  return json({ count: events.length, events });
}

async function adminAck({ request, env }) {
  const body = await readJson(request, 256 * 1024);
  const ids = body && Array.isArray(body.ids) ? body.ids : null;
  if (!ids || !ids.length) throw httpError(400, 'ids must be a non-empty array');
  if (ids.length > MAX_ACK_IDS) throw httpError(400, `max ${MAX_ACK_IDS} ids per ack`);

  // Only the keys we were handed, only under evt:. New events can land while a
  // run is in progress and must survive it.
  const keys = [];
  for (const id of ids) {
    if (typeof id !== 'string') throw httpError(400, 'ids must be strings');
    const key = id.startsWith('evt:') ? id : `evt:${id}`;
    if (!EVENT_KEY_RE.test(key)) throw httpError(400, `bad id: ${id.slice(0, 40)}`);
    keys.push(key);
  }
  await Promise.all(keys.map((k) => env.FLEET_KV.delete(k)));
  return json({ ok: true, deleted: keys.length });
}

async function adminTokens({ request, env }) {
  const map = await readJson(request, 64 * 1024);
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw httpError(400, 'body must be an object');

  const people = [];
  for (const [token, who] of Object.entries(map)) {
    if (!TOKEN_RE.test(token)) throw httpError(400, 'a token has the wrong shape (16-128 chars, [A-Za-z0-9_-])');
    if (!who || typeof who.name !== 'string' || !who.name.trim() || who.name.length > 60) {
      throw httpError(400, 'each entry needs a name');
    }
    if (!ROLES.has(who.role)) throw httpError(400, `role must be owner, sales or service (${who.name})`);
    people.push({ name: who.name.trim(), role: who.role });
  }
  if (!people.length) throw httpError(400, 'refusing to store an empty token map');

  const clean = Object.fromEntries(Object.entries(map).map(([t, w]) => [t, { name: w.name.trim(), role: w.role }]));
  await env.FLEET_KV.put('tokens', JSON.stringify(clean));
  // Names and roles only — token values never go back out.
  return json({ ok: true, count: people.length, people });
}

/* ---------------------------------------------------------- quotes (D83) */

/**
 * GET /api/catalog — the composer's machine + option list (spec §2.3). Sales
 * and owner only: Factory Cat `list` here is the dealer price list's base
 * price, never shown on the website. The Worker adds the two numbers the page
 * needs to preview totals exactly as the send will compute them.
 */
async function crewCatalog({ me, env }) {
  if (me.role !== 'sales' && me.role !== 'owner') return json({ error: `role ${me.role} cannot read the quote catalog` }, 403);
  const raw = await env.FLEET_KV.get('catalog');
  if (!raw) return json({ error: 'catalog not published yet' }, 503);
  const cat = JSON.parse(raw);
  // v1.3: the light copy — url + image stay, specs + description come by key (crewCatalogOne).
  const light = (list) => (Array.isArray(list) ? list.map((m) => {
    if (!m || typeof m !== 'object') return m;
    const out = { ...m };
    for (const k of CATALOG_HEAVY) delete out[k];
    return out;
  }) : list);
  // `sender` = the caller's own From block, so the preview's signature is the one that sends.
  // D100: the rental listings are stripped the same way (rates stay — the composer prices from them).
  return json({ ...cat, machines: light(cat.machines), rentals: light(cat.rentals), valid_days: DEFAULT_VALID_DAYS, sender: senderFor(env, me.name) });
}

/** GET /api/catalog/<key> — the one machine, whole (v1.3). Same gate as the list. */
async function crewCatalogOne({ env, me, rawKey }) {
  if (me.role !== 'sales' && me.role !== 'owner') return json({ error: `role ${me.role} cannot read the quote catalog` }, 403);
  let key;
  try { key = decodeURIComponent(rawKey); } catch { key = ''; }
  if (!CATALOG_KEY_RE.test(key)) return json({ error: 'bad key' }, 400);
  const cat = await env.FLEET_KV.get('catalog', 'json');
  if (!cat) return json({ error: 'catalog not published yet' }, 503);
  const m = [...(Array.isArray(cat.machines) ? cat.machines : []), ...(Array.isArray(cat.rentals) ? cat.rentals : [])].find((x) => x && x.key === key) || null;   // D100: rentals by key too
  if (!m) return json({ error: `${key} is not in the catalog` }, 404);
  return json(m);
}

/**
 * GET /api/quote/<Qn> — D142 RQ2: a sent quote as the Worker recorded it, for the composer's Revise.
 * Sales/owner only (403 service/intake), 400 malformed, 404 unknown. `quotenum:<Qn>` → `quote:<token>`, and ONLY
 * {number, lead, date, to, cc, lines, tax, tax_rate, valid_days} go back — never the token, the Resend id, the mailbox or
 * the totals. D151 QT9: `tax_rate` is the rate as sent, null when none (every pre-D151 record). Reads only; nothing is written.
 */
async function crewQuoteOne({ env, me, rawNumber }) {
  if (me.role !== 'sales' && me.role !== 'owner') return json({ error: `role ${me.role} cannot read a quote — quotes are Kevin's and Matt's` }, 403);
  let number;
  try { number = decodeURIComponent(rawNumber); } catch { number = ''; }
  if (!QUOTE_NUMBER_RE.test(number)) return json({ error: 'bad quote number' }, 400);
  const rec = await quoteRecordByNumber(env, number);
  if (!rec) return json({ error: `${number} is not on file` }, 404);
  return json({
    number: rec.number, lead: rec.lead, date: rec.date, to: rec.to, cc: Array.isArray(rec.cc) ? rec.cc : [],
    lines: Array.isArray(rec.lines) ? rec.lines : [], tax: rec.tax !== false, tax_rate: isTaxRate(rec.tax_rate) ? rec.tax_rate : null, valid_days: rec.valid_days,
  });
}

/** D142: `quotenum:<Qn>` → the stored `quote:<token>` record, or null. */
async function quoteRecordByNumber(env, number) {
  const token = await env.FLEET_KV.get(`quotenum:${number}`);
  if (!token || !QUOTE_TOKEN_RE.test(token)) return null;
  const rec = await env.FLEET_KV.get(`quote:${token}`, 'json');
  return rec && typeof rec === 'object' && rec.number === number ? rec : null;
}

/* ------------------------------------------------------- customers (D115) */

// D128 (2026-11-09): the lookup opens to the techs. Owner · sales · service read the index and the card; intake
// (the website's chat token) stays out. The card is served WHOLE to all three — no strip: Matt's 12:08 ruling is that
// the only figures a service token never sees are commissions, and a customer card carries none (the admin push
// refuses commission / net / disc / cost / margin by path, so none can get in).
const CUSTOMER_ROLES = new Set(['owner', 'sales', 'service']);
function customersGate(me) {
  if (!CUSTOMER_ROLES.has(me.role)) return json({ error: `role ${me.role} cannot read customers — the lookup is the crew's (owner, sales, service)` }, 403);
  return null;
}

/** GET /api/customers — the index `{built, count, customers: [{id, name, city, last}]}`. Owner · sales · service (D128). */
async function crewCustomers({ me, env }) {
  const gate = customersGate(me);
  if (gate) return gate;
  const raw = await env.FLEET_KV.get('customers:index');
  if (!raw) return json({ error: 'customers not published yet' }, 503);
  return new Response(raw, { status: 200, headers: { ...jsonHeaders(), 'Cache-Control': 'private, no-store' } });
}

/** GET /api/customer/<id> — one card. 400 malformed id, 404 unknown, 503 before the first push. */
async function crewCustomerOne({ env, me, rawId }) {
  const gate = customersGate(me);
  if (gate) return gate;
  let id;
  try { id = decodeURIComponent(rawId); } catch { id = ''; }
  if (!CUSTOMER_ID_RE.test(id)) return json({ error: 'bad customer id' }, 400);
  const raw = await env.FLEET_KV.get(`cust:${id}`);
  if (!raw) {
    const idx = await env.FLEET_KV.get('customers:index');
    return json({ error: idx ? `customer ${id} is not published` : 'customers not published yet' }, idx ? 404 : 503);
  }
  return new Response(raw, { status: 200, headers: { ...jsonHeaders(), 'Cache-Control': 'private, no-store' } });
}

/**
 * POST /api/admin/customers — the engine's push: `{built, index: {built, count, customers[]}, cards: {id: card}, removed: [ids]}`.
 * Writes the index whole, one key per card, deletes the removed ids. Refuses a cost-shaped key anywhere, by path.
 */
async function adminCustomers({ request, env }) {
  const textBody = await request.text();
  if (textBody.length > MAX_CUSTOMERS_BYTES) throw httpError(413, 'customers push too large');
  let body;
  try { body = JSON.parse(textBody); } catch { throw httpError(400, 'customers push is not valid JSON'); }
  if (!body || typeof body !== 'object') throw httpError(400, 'customers push must be an object');
  const index = body.index;
  const cards = body.cards && typeof body.cards === 'object' && !Array.isArray(body.cards) ? body.cards : {};
  const removed = Array.isArray(body.removed) ? body.removed : [];
  if (index !== undefined && (!index || typeof index !== 'object' || !Array.isArray(index.customers))) throw httpError(400, 'index needs customers[]');
  const ids = Object.keys(cards);
  if (ids.length > MAX_CUSTOMER_CARDS) throw httpError(413, `too many cards in one push (${ids.length} > ${MAX_CUSTOMER_CARDS})`);
  for (const id of [...ids, ...removed]) if (!CUSTOMER_ID_RE.test(String(id))) throw httpError(400, `bad customer id ${JSON.stringify(id)}`);
  const walk = (v, at, depth) => {
    if (!v || typeof v !== 'object' || depth > 10) return;
    for (const [k, x] of Object.entries(v)) {
      const here = Array.isArray(v) ? `${at}[${k}]` : `${at}.${k}`;
      if (!Array.isArray(v) && CUSTOMERS_NEVER.test(k)) throw httpError(400, `refused: ${here} — our cost never leaves the vault (D115)`);
      walk(x, here, depth + 1);
    }
  };
  walk(index, 'index', 0);
  walk(cards, 'cards', 0);
  for (let i = 0; i < ids.length; i += CUSTOMER_PUT_PARALLEL) {
    await Promise.all(ids.slice(i, i + CUSTOMER_PUT_PARALLEL).map((id) => env.FLEET_KV.put(`cust:${id}`, JSON.stringify(cards[id]))));
  }
  for (let i = 0; i < removed.length; i += CUSTOMER_PUT_PARALLEL) {
    await Promise.all(removed.slice(i, i + CUSTOMER_PUT_PARALLEL).map((id) => env.FLEET_KV.delete(`cust:${id}`)));
  }
  if (index) await env.FLEET_KV.put('customers:index', JSON.stringify(index));
  return json({ ok: true, built: typeof body.built === 'string' ? body.built : null, index: index ? index.customers.length : null, cards: ids.length, removed: removed.length });
}

/**
 * v1.3 — the listing photos for the PDF, fetched at send time from OUR copy on the website.
 * Each one is best-effort: a failure, a non-JPEG, an oversize file or > 2 s → no photo for that
 * line, a log line, and the send carries on. → {key → Uint8Array}
 */
async function listingPhotos(listings) {
  const out = {};
  await Promise.all(Object.entries(listings).map(async ([key, m]) => {
    const src = safeListingUrl(m && m.image);
    if (!src) return;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), LISTING_PHOTO_TIMEOUT_MS);
    try {
      const res = await fetch(src, { signal: ctl.signal, cf: { cacheTtl: 3600 } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.length > LISTING_PHOTO_MAX_BYTES) throw new Error('too large');
      if (!(bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) throw new Error('not a JPEG');
      out[key] = bytes;
    } catch (err) {
      console.log(`quote_send: no photo for ${key} — ${(err && err.name === 'AbortError') ? 'timed out' : (err && err.message) || 'fetch failed'}`);
    } finally {
      clearTimeout(timer);
    }
  }));
  return out;
}

/** POST /api/admin/catalog — the engine's push. Refuses a dealer-cost key anywhere, by path. */
async function adminCatalog({ request, env }) {
  const textBody = await request.text();
  if (textBody.length > MAX_CATALOG_BYTES) throw httpError(413, 'catalog too large');
  let cat;
  try { cat = JSON.parse(textBody); } catch { throw httpError(400, 'catalog is not valid JSON'); }
  if (!cat || typeof cat !== 'object' || !Array.isArray(cat.machines) || !cat.series || typeof cat.series !== 'object') {
    throw httpError(400, 'catalog needs machines[] and series{}');
  }
  const walk = (v, at, depth) => {
    if (!v || typeof v !== 'object' || depth > 10) return;
    for (const [k, x] of Object.entries(v)) {
      const here = Array.isArray(v) ? `${at}[${k}]` : `${at}.${k}`;
      if (!Array.isArray(v) && CATALOG_NEVER.test(k)) throw httpError(400, `refused: ${here} — dealer cost never leaves the vault (D83)`);
      walk(x, here, depth + 1);
    }
  };
  walk(cat, 'catalog', 0);
  await env.FLEET_KV.put('catalog', textBody);
  return json({ ok: true, built: typeof cat.built === 'string' ? cat.built : null, machines: cat.machines.length, series: Object.keys(cat.series).length,
    rentals: Array.isArray(cat.rentals) ? cat.rentals.length : 0, addons: Array.isArray(cat.addons) ? cat.addons.length : 0 });   // D100
}


/** The token's sender block from SENDERS (a JSON secret: name → {mailbox, name, phone}). */
function senderFor(env, name) {
  let map = null;
  try { map = env.SENDERS ? (typeof env.SENDERS === 'string' ? JSON.parse(env.SENDERS) : env.SENDERS) : null; } catch { map = null; }
  const s = map && Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null;
  if (!s || typeof s.mailbox !== 'string' || !EMAIL_RE.test(s.mailbox)) return null;
  return {
    mailbox: s.mailbox, name: typeof s.name === 'string' && s.name.trim() ? s.name.trim() : name,
    title: typeof s.title === 'string' && s.title.trim() ? s.title.trim() : null,   // v1.1 §6b: "Territory Manager" for Kevin, "" for Matt
    phone: typeof s.phone === 'string' ? s.phone : null,
  };
}

/** Today in Central, YYYY-MM-DD, plus N calendar days — Date.UTC parts, never a date-only string parse. */
function centralDate(offsetDays = 0, now = new Date()) {
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + offsetDays)).toISOString().slice(0, 10);
}

/** One email address under the quote's rules — shared by quote_send and the D137 decline. */
function cleanAddress(v, field) {
  if (v == null || v === '') throw httpError(400, `${field} is required`);
  if (typeof v !== 'string') throw httpError(400, `${field} must be a string`);
  const t = v.trim();
  if (!t) throw httpError(400, `${field} is required`);
  if (t.length > 200) throw httpError(400, `${field} is too long (max 200)`);
  if (!EMAIL_RE.test(t)) throw httpError(400, `${field} is not an email address`);
  return t;
}

/** A cc list under the quote's rules: absent = [], a list of ≤ MAX_CC addresses. */
function cleanCc(v, field = 'cc') {
  const ccIn = v == null ? [] : v;
  if (!Array.isArray(ccIn)) throw httpError(400, `${field} must be a list`);
  if (ccIn.length > MAX_CC) throw httpError(400, `${field} is limited to ${MAX_CC}`);
  return ccIn.map((c, i) => cleanAddress(c, `${field}[${i}]`));
}

/** The email banner's URL: the Tracker's Pages origin serves it (the Worker hosts no static assets). */
const bannerUrl = (env) => `${String(env.PAGES_ORIGIN || 'https://fleet.wisconsinscrubandsweep.com').replace(/\/+$/, '')}/${BANNER_PATH}`;

/**
 * The payload, cleaned. Shape + bounds only, plus the one catalog lookup the
 * spec asks for: a machine line naming a `key` gets its title / model / list
 * price from the catalog when it didn't type its own, and a key the catalog
 * doesn't know is refused unless the line carries its own description + price.
 * Unknown keys anywhere → 400 (a new shape: no old client to be lenient with).
 */
function cleanQuote(p, catalog) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw httpError(400, 'payload must be an object');
  for (const k of Object.keys(p)) if (!QUOTE_KEYS.has(k)) throw httpError(400, `quote_send does not take ${k}`);
  const str = (v, max, field, required) => {
    if (v == null || v === '') { if (required) throw httpError(400, `${field} is required`); return null; }
    if (typeof v !== 'string') throw httpError(400, `${field} must be a string`);
    const t = v.trim();
    if (!t && required) throw httpError(400, `${field} is required`);
    if (t.length > max) throw httpError(400, `${field} is too long (max ${max})`);
    return t || null;
  };
  const money = (v, field) => {
    if (typeof v !== 'number' || !isFinite(v)) throw httpError(400, `${field} must be a number`);
    if (v < 0) throw httpError(400, `${field} can't be negative`);
    if (v > MAX_QUOTE_UNIT) throw httpError(400, `${field} is out of range`);
    return Math.round(v * 100) / 100;
  };

  const lead = str(p.lead, 16, 'lead', true).toUpperCase();
  if (!LEAD_ID_RE.test(lead)) throw httpError(400, 'bad lead');
  const to = cleanAddress(p.to, 'to');
  const cc = cleanCc(p.cc);
  const subject = str(p.subject, 200, 'subject', false);
  const note = str(p.note, 4000, 'note', false);
  if (p.tax != null && typeof p.tax !== 'boolean') throw httpError(400, 'tax must be true or false');
  const tax = p.tax !== false;
  // D151 QT2: taxable → `tax_rate` is one of the five (docs/quote-email.js TAX_RATES); missing or null = Not calculated
  // (D94's quote, tax_rate null). Exempt → not read at all. Stored on the payload only when there is a rate.
  let tax_rate = null;
  if (tax && p.tax_rate != null) {
    if (!isTaxRate(p.tax_rate)) throw httpError(400, 'Pick a sales tax rate');
    tax_rate = p.tax_rate;
  }
  let valid_days = DEFAULT_VALID_DAYS;
  if (p.valid_days != null) {
    if (!Number.isInteger(p.valid_days) || p.valid_days < 1 || p.valid_days > 90) throw httpError(400, 'valid_days must be 1–90');
    valid_days = p.valid_days;
  }

  // D142 RQ7: the quote this one replaces — the shape here; that it is a quote on this lead is quoteSend's (it reads KV).
  let revises = null;
  if (p.revises != null) {
    if (typeof p.revises !== 'string' || !QUOTE_NUMBER_RE.test(p.revises.trim())) throw httpError(400, 'revises must be a quote number (Q2051)');
    revises = p.revises.trim();
  }

  if (!Array.isArray(p.lines) || !p.lines.length) throw httpError(400, 'a quote needs at least one line');
  if (p.lines.length > MAX_QUOTE_LINES) throw httpError(400, `a quote is limited to ${MAX_QUOTE_LINES} lines`);
  const byKey = new Map(((catalog && catalog.machines) || []).map((m) => [m.key, m]));
  const byRental = new Map(((catalog && catalog.rentals) || []).map((r) => [r && r.key, r]));      // D100
  const byStock = new Map(((catalog && catalog.addons) || []).filter((a) => a && a.stock).map((a) => [a.stock, a]));
  const lines = p.lines.map((l, i) => {
    const at = `lines[${i}]`;
    if (!l || typeof l !== 'object' || Array.isArray(l)) throw httpError(400, `${at} must be an object`);
    for (const k of Object.keys(l)) if (!QUOTE_LINE_KEYS.has(k)) throw httpError(400, `${at} does not take ${k}`);
    if (!QUOTE_LINE_KINDS.includes(l.kind)) throw httpError(400, `${at}.kind must be one of ${QUOTE_LINE_KINDS.join(', ')}`);
    if (l.options != null && l.kind !== 'machine') throw httpError(400, `${at}: options ride only on a machine line`);
    if (l.listing != null && typeof l.listing !== 'boolean') throw httpError(400, `${at}.listing must be true or false`);
    if (l.term != null && l.kind !== 'rental') throw httpError(400, `${at}: term rides only on a rental line`);
    if (l.stock != null && l.kind !== 'addon') throw httpError(400, `${at}: stock rides only on an addon line`);
    let qty = 1;
    if (l.qty != null) {
      if (!Number.isInteger(l.qty) || l.qty < 1 || l.qty > 99) throw httpError(400, `${at}.qty must be 1–99`);
      qty = l.qty;
    }
    let description = str(l.description, l.kind === 'addon' ? MAX_ADDON_DESC : 200, `${at}.description`, false);   // D135
    let model = str(l.model, 80, `${at}.model`, false);
    let unit = l.unit == null || l.unit === '' ? null : money(l.unit, `${at}.unit`);
    const lineNote = str(l.note, MAX_LINE_NOTE, `${at}.note`, false);
    if (l.discount != null && l.kind !== 'machine') throw httpError(400, `${at}: discount rides only on a machine line`);
    if (l.list != null && l.kind !== 'machine' && l.kind !== 'rental') throw httpError(400, `${at}: list rides only on a machine or rental line`);
    let list = l.list == null || l.list === '' ? null : money(l.list, `${at}.list`);
    const discount = l.discount == null || l.discount === '' ? null : money(l.discount, `${at}.discount`);
    const out = { kind: l.kind };
    if (l.kind === 'machine') {
      const key = str(l.key, 160, `${at}.key`, false);
      if (key) {
        if (!CATALOG_KEY_RE.test(key)) throw httpError(400, `${at}.key is malformed`);
        const m = byKey.get(key);
        if (m) {
          description = description || m.title || null;
          model = model || m.model || null;
          if (list == null && typeof m.list === 'number' && (unit == null || discount != null)) list = Math.round(m.list * 100) / 100;
          if (unit == null && list != null) unit = Math.round((list - (discount || 0)) * 100) / 100;
          out.key = key;
          // D136 UQ7: a used unit's condition + serial come from the catalog record, never the phone (both keys 400 there —
          // QUOTE_LINE_KEYS). A new machine's line carries neither, so its stored line is the one it always was.
          if (m.condition === 'used') {
            out.condition = 'used';
            if (m.serial != null && String(m.serial) !== '') out.serial = String(m.serial);
          }
        } else if (key.startsWith('used-')) {
          // D136 UQ8 (Architect, 2026-11-19): a used unit gone from the catalog has sold or come off /used — never quote it
          // through the free-text fallback (it would word as NEW at the old asking price).
          throw httpError(400, `${at}: that used unit is no longer listed — remove the line`);
        } else if (!description || unit == null) {
          throw httpError(400, `${at}: ${key} is not in the catalog — give it a description and a price, or pick it again`);
        } else {
          out.key = key;
        }
      }
      if (!description) throw httpError(400, `${at}.description is required`);
      if (unit == null && list != null) unit = Math.round((list - (discount || 0)) * 100) / 100;
      if (unit == null) throw httpError(400, `${at}.unit is required — this machine has no list price, type one`);
      // v1.1 §3 step 1: MSRP − discount = unit, to the cent (±0.01). The discount can't exceed the MSRP either.
      if (discount != null && list == null) throw httpError(400, `${at}: a discount needs the MSRP (list) it comes off`);
      if (list != null && Math.abs(list - (discount || 0) - unit) > 0.0101) {
        throw httpError(400, `${at}: list − discount (${(list - (discount || 0)).toFixed(2)}) doesn't match unit (${unit.toFixed(2)})`);
      }
      if (unit < 0) throw httpError(400, `${at}: the discount is bigger than the MSRP`);
      const opts = l.options == null ? [] : l.options;
      if (!Array.isArray(opts)) throw httpError(400, `${at}.options must be a list`);
      if (opts.length > MAX_QUOTE_OPTIONS) throw httpError(400, `${at}.options is limited to ${MAX_QUOTE_OPTIONS}`);
      Object.assign(out, { description, model, qty, unit });
      if (list != null) { out.list = list; out.discount = discount || 0; }
      if (lineNote) out.note = lineNote;
      // v1.3: a catalog machine line carries its listing switch AS SENT (absent = on). Keyless lines have no listing.
      if (out.key) out.listing = l.listing !== false;
      out.options = opts.map((o, j) => {
        const oat = `${at}.options[${j}]`;
        if (!o || typeof o !== 'object' || Array.isArray(o)) throw httpError(400, `${oat} must be an object`);
        for (const k of Object.keys(o)) if (!QUOTE_OPTION_KEYS.has(k)) throw httpError(400, `${oat} does not take ${k}`);
        return { part: str(o.part, 40, `${oat}.part`, false), description: str(o.description, 200, `${oat}.description`, true), unit: money(o.unit, `${oat}.unit`) };
      });
      return out;
    }
    if (l.kind === 'rental') {
      // D100: a rental line — the listing by key (title / model / the matrix rates come from the catalog), the term,
      // the rate per period Kevin is quoting (`unit`), qty = periods. `list` is the matrix figure for the term (shown
      // as the list rate when the unit differs — the machine lines' MSRP, same key); a catalog key fills it, a typed
      // one must match the catalog's. (`rate` is a D65 money key and never travels from a phone; `list` already does.)
      if (!RENTAL_TERMS.includes(l.term)) throw httpError(400, `${at}.term must be one of ${RENTAL_TERMS.join(', ')}`);
      const key = str(l.key, 160, `${at}.key`, false);
      let rate = list;
      let rates = null;
      if (key) {
        if (!CATALOG_KEY_RE.test(key)) throw httpError(400, `${at}.key is malformed`);
        const r = byRental.get(key);
        if (r) {
          description = description || r.title || null;
          model = model || r.model || null;
          rates = r.rates && typeof r.rates === 'object' ? r.rates : null;
          const mr = rates && typeof rates[l.term] === 'number' ? Math.round(rates[l.term] * 100) / 100 : null;
          if (rate == null) rate = mr;
          else if (mr != null && Math.abs(rate - mr) > 0.0101) throw httpError(400, `${at}: list ${rate.toFixed(2)} isn't the matrix ${l.term} rate (${mr.toFixed(2)}) — the catalog moved, pick it again`);
          if (unit == null && rate != null) unit = rate;
          out.key = key;
        } else if (!description || unit == null) {
          throw httpError(400, `${at}: ${key} is not in the rental catalog — give it a description and a rate, or pick it again`);
        } else {
          out.key = key;
        }
      }
      if (!description) throw httpError(400, `${at}.description is required`);
      if (unit == null) throw httpError(400, `${at}.unit is required — no matrix rate for this term, type one`);
      Object.assign(out, { description, model, term: l.term, qty, unit });
      if (rate != null) out.list = rate;
      if (rates && RENTAL_TERMS.some((t) => typeof rates[t] === 'number')) out.matrix = Object.fromEntries(RENTAL_TERMS.map((t) => [t, typeof rates[t] === 'number' ? rates[t] : null]));
      if (lineNote) out.note = lineNote;
      if (out.key) out.listing = l.listing !== false;
      return out;
    }
    if (l.kind === 'addon') {
      // D100: an add-on — a supplies stock number (optional; the catalog fills description + price when known) or free text.
      const stock = str(l.stock, 40, `${at}.stock`, false);
      if (stock) {
        const a = byStock.get(stock);
        if (a) {
          description = description || a.description || null;
          if (unit == null && typeof a.list === 'number') unit = Math.round(a.list * 100) / 100;
        }
        out.stock = stock;
      }
      if (!description) throw httpError(400, `${at}.description is required`);
      if (unit == null) throw httpError(400, `${at}.unit is required`);
      Object.assign(out, { description, qty, unit });
      if (lineNote) out.note = lineNote;
      return out;
    }
    if (l.kind === 'freight') description = description || 'Freight';
    if (!description) throw httpError(400, `${at}.description is required`);
    if (unit == null) throw httpError(400, `${at}.unit is required`);
    Object.assign(out, { description, qty, unit });
    if (lineNote) out.note = lineNote;
    return out;
  });
  return { lead, to, cc, subject, lines, tax, ...(tax_rate != null ? { tax_rate } : {}), note, valid_days, ...(revises ? { revises } : {}) };   // no `revises` / `tax_rate` key unless sent
}

/** The lead row from the CURRENT snapshot (spec §3 rejects): it must exist and be OPEN. `verb` words the refusal. */
async function quoteLead(env, id, verb = 'quote an open lead') {
  const raw = await env.FLEET_KV.get('snapshot');
  if (!raw) throw httpError(503, 'no snapshot published yet');
  const doc = parseSnapshot(raw);
  const l = Array.isArray(doc.leads) ? doc.leads.find((x) => x && x.lead === id) : null;
  if (!l) throw httpError(400, `lead ${id} is not on the board`);
  if (l.status !== 'OPEN') throw httpError(400, `lead ${id} is ${l.status} — ${verb}`);
  return l;
}

/**
 * POST /api/event {action: quote_send} — render, store the PDF, send, THEN record (spec §3).
 *
 * Order, and why:
 *   1. a repeat of a draft the Worker has seen (T-02): finished → the first
 *      attempt's stored event back (200, same number, same token); in flight
 *      or never recorded → 409, "may already have gone" — never a second send;
 *   2. every refusal that needs no side effect (role, sender, shape, lead, catalog);
 *   3. claim the draft and RESERVE the number (one at a time per isolate, and
 *      `quotenum:` claimed only when absent — T-05), render, and store the PDF
 *      + the quote record BEFORE Resend is called, so the link in the email
 *      works the moment it lands (T-03);
 *   4. on a failed send RELEASE everything — the number, the PDF, the record,
 *      the draft claim: nothing sent, no event, and the next send gets the
 *      same number (the "seq is not consumed" rule);
 *   5. after Resend accepts, record (quoteemail:, the record's resend id, the
 *      event, the draft's result) — retried once; if it still fails the answer
 *      is a distinct 502 naming the number: it WAS emailed, tell Matt, do not
 *      resend. Never "not sent".
 */
async function quoteSend({ request, env, me, raw }) {
  const sender = senderFor(env, me.name);
  if (!sender) throw httpError(403, `no sending mailbox set up for ${me.name} — ask Matt (SENDERS)`);
  if (!env.RESEND_API_KEY) throw httpError(503, 'quotes are not configured on this Worker yet (RESEND_API_KEY)');

  // T-02: the composer's draft id. Absent (an older page) = today's behaviour exactly.
  const draftId = quoteDraftId(raw);
  const dkey = draftId ? `quotedraft:${raw.lead}:${draftId}` : null;
  if (dkey) {
    const prior = await env.FLEET_KV.get(dkey, 'json');
    if (prior && prior.event) return json(prior.event, 200);
    if (prior) throw httpError(409, QUOTE_MAY_HAVE_GONE);
  }

  const catalog = await env.FLEET_KV.get('catalog', 'json');
  const p = cleanQuote(raw, catalog);
  const lead = await quoteLead(env, p.lead);
  // D142 RQ7: `revises` must resolve to a quote on THIS lead; its date comes from that record, never from the phone.
  let revised = null;
  if (p.revises) {
    const old = await quoteRecordByNumber(env, p.revises);
    if (!old || old.lead !== p.lead) throw httpError(400, `${p.revises} is not a quote on this lead`);
    revised = { number: old.number, date: old.date || null };
  }
  const totals = quoteTotals(p.lines, p.tax, p.tax_rate);   // D151 QT3: the rate on the whole subtotal; no rate → D94's (tax 0, tax_rate null)

  // v1.3 (D91): the full catalog record for every line whose listing rides along, and its photo for the
  // PDF — fetched before a number is reserved, so a slow image never holds the seq.
  const byKey = new Map([...((catalog && catalog.machines) || []), ...((catalog && catalog.rentals) || [])].map((m) => [m && m.key, m]));   // D100: rentals too
  const listings = {};
  for (const l of p.lines) if ((l.kind === 'machine' || l.kind === 'rental') && l.key && l.listing !== false && byKey.has(l.key)) listings[l.key] = byKey.get(l.key);
  const photos = await listingPhotos(listings);

  const token = hex(16);
  const ttl = { expirationTtl: QUOTE_TTL };
  const held = await quoteLocked(() => reserveQuote(env, dkey, token));
  if (held.prior) {
    // A twin of this draft got the claim between our first look and the lock.
    if (held.prior.event) return json(held.prior.event, 200);
    throw httpError(409, QUOTE_MAY_HAVE_GONE);
  }
  const { n, prev } = held;
  const number = `Q${n}`;

  const origin = String(env.PUBLIC_ORIGIN || new URL(request.url).origin).replace(/\/+$/, '');
  const date = centralDate(0);
  const expires = centralDate(p.valid_days);
  const sent_at = new Date().toISOString();
  const firstMachine = p.lines.find((l) => l.kind === 'machine' || l.kind === 'rental');   // D100: a rental titles the subject too
  const subject = (p.subject || defaultSubject(number, firstMachine && firstMachine.description, !!revised)).split(NUMBER_PLACEHOLDER).join(number);
  const business = (catalog && catalog.business) || null;
  const q = {
    number, date, expires, valid_days: p.valid_days, customer: lead.customer || null, contact: lead.contact || null,
    to: p.to, sender, lines: p.lines, tax: p.tax, tax_rate: totals.tax_rate, note: p.note, business, listings, photos,
    pdf_url: `${origin}/q/${token}.pdf`, pixel_url: `${origin}/q/${token}/o.gif`,
    // v1.1 §3 step 4: the banner is served by the Tracker's Pages origin (the Worker hosts no static assets).
    banner_url: bannerUrl(env),
    ...(revised ? { revises: revised } : {}),     // D142 RQ8: the "replaces" line on the email, the text and the PDF
  };
  const record = {
    number, token, lead: p.lead, customer: lead.customer || null, contact: lead.contact || null,
    to: p.to, cc: p.cc, subject, by: me.name, mailbox: sender.mailbox, sent_at, date, expires,
    lines: p.lines, tax: p.tax, tax_rate: totals.tax_rate, subtotal: totals.subtotal, tax_amount: totals.tax, total: totals.total,
    valid_days: p.valid_days, resend_id: null,
    ...(revised ? { revises: revised.number } : {}),   // D142
  };

  let resendId;
  try {
    const pdf = await renderQuotePdf(q);
    const mail = renderQuoteEmail(q);
    // T-03: the customer's link must resolve the moment the email lands.
    await env.FLEET_KV.put(`quotepdf:${token}`, pdf, ttl);
    await env.FLEET_KV.put(`quote:${token}`, JSON.stringify(record), ttl);
    resendId = await sendViaResend(env, {
      from: `${sender.name} <${sender.mailbox}>`,
      to: [p.to],
      cc: p.cc.length ? p.cc : undefined,
      bcc: [sender.mailbox],
      reply_to: sender.mailbox,
      subject,
      html: mail.html,
      text: mail.text,
      headers: { 'X-WSS-Quote': number },
      tags: [{ name: 'quote', value: number }],
      // D139: the PDF rides along as well. A mail gateway that holds or rewrites the link
      // (Mimecast, Barracuda) still leaves the customer the quote. The link stays the view signal.
      attachments: [{ filename: `WSS-Quote-${number}.pdf`, content: bytesToB64(pdf) }],
    }, draftId ? `quote-${p.lead}-${draftId}` : `quote-${token}`);
  } catch (err) {
    await releaseQuote(env, { n, prev, number, token, dkey });
    // Resend's own 409 on a draft's key = an earlier attempt of this draft got there first
    // (its answer was lost on the way back). Say so — never "not sent".
    if (err && err.resendStatus === 409 && draftId) throw httpError(409, QUOTE_MAY_HAVE_GONE);
    if (err && err.status) throw err;
    throw httpError(500, `quote not sent: ${(err && err.message) || 'render failed'}`);
  }

  // ---- The email is out. Everything below records it; nothing below may say "not sent".
  const id = `${sent_at}:${rand6()}`;
  const event = {
    id, ts: sent_at, actor: me.name, role: me.role, action: 'quote_send', serial: null,
    payload: { ...p, subject },      // the subject AS SENT — "Q----" already replaced by the number
    result: { number, token, sent_at, by: me.name, to: p.to, subject, subtotal: totals.subtotal, tax: totals.tax, total: totals.total,
      tax_rate: totals.tax_rate, expires, pdf: `/q/${token}.pdf` },
  };
  const recordIt = async () => {
    if (resendId) {
      await env.FLEET_KV.put(`quoteemail:${resendId}`, token, ttl);
      await env.FLEET_KV.put(`quote:${token}`, JSON.stringify({ ...record, resend_id: resendId }), ttl);
    }
    await env.FLEET_KV.put(`evt:${id}`, JSON.stringify(event));
    if (dkey) await env.FLEET_KV.put(dkey, JSON.stringify({ state: 'done', event }), { expirationTtl: QUOTE_DRAFT_TTL });
  };
  try {
    await recordIt();
  } catch (first) {
    try {
      await recordIt();
    } catch (err) {
      // The number and the QUOTE token only — never a crew token, never a body.
      console.error(`quote ${number} emailed but not recorded (quote token ${token}):`, err && err.message);
      throw httpError(502, `quote ${number} WAS emailed but not recorded — tell Matt, do not resend`);
    }
  }
  await pokeEngine(env, 'quote_send');
  return json(event, 201);
}

/** D139: bytes → base64 for a Resend attachment, in chunks (a spread of a 600 KB PDF overflows the stack). */
function bytesToB64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}

const QUOTE_MAY_HAVE_GONE = 'this quote may already have gone — check the lead before resending';
const QUOTE_DRAFT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const QUOTE_DRAFT_TTL = 86400;                   // a draft's claim — Resend's own idempotency window

/** T-02: the composer's optional draft id — a short opaque id, one per draft. null when absent. */
function quoteDraftId(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw.draft_id;
  if (v == null) return null;
  if (typeof v !== 'string' || !QUOTE_DRAFT_ID_RE.test(v)) throw httpError(400, 'draft_id must be 8–64 letters, digits, _ or -');
  if (typeof raw.lead !== 'string' || !LEAD_ID_RE.test(raw.lead)) throw httpError(400, 'lead must be an L-number');
  return v;
}

/**
 * T-05: one reservation at a time in this isolate. KV has no compare-and-set,
 * so two sends in the same instant on two isolates (or two PoPs) can still
 * read the same `quote:seq`; what this closes is the common case — two
 * requests on one isolate interleaving at their awaits.
 */
let quoteChain = Promise.resolve();
function quoteLocked(fn) {
  const run = quoteChain.then(fn, fn);
  quoteChain = run.catch(() => {});
  return run;
}

/**
 * Under the lock: claim the draft (when there is one), then the next number
 * whose `quotenum:` key is free — a number already claimed (a stale seq read,
 * a send on another isolate a moment ago) is skipped, never shared.
 */
async function reserveQuote(env, dkey, token) {
  if (dkey) {
    const prior = await env.FLEET_KV.get(dkey, 'json');
    if (prior) return { prior };
    await env.FLEET_KV.put(dkey, JSON.stringify({ state: 'sending', at: new Date().toISOString() }), { expirationTtl: QUOTE_DRAFT_TTL });
  }
  try {
    const prev = await env.FLEET_KV.get('quote:seq');
    let n = Math.max(QUOTE_SEQ_START - 1, parseInt(prev, 10) || 0) + 1;
    for (let tries = 0; (await env.FLEET_KV.get(`quotenum:Q${n}`)) != null; n++) {
      if (++tries > 50) throw httpError(500, 'quote not sent: no free quote number (quotenum:) — tell Matt');
    }
    await env.FLEET_KV.put(`quotenum:Q${n}`, token, { expirationTtl: QUOTE_TTL });
    await env.FLEET_KV.put('quote:seq', String(n));
    return { n, prev };
  } catch (err) {
    if (dkey) await env.FLEET_KV.delete(dkey).catch(() => {});
    throw err;
  }
}

/** A send that did not happen: give the number back (only if nobody took the next one meanwhile) and drop what was stored for it. */
async function releaseQuote(env, { n, prev, number, token, dkey }) {
  const quiet = (p) => p.catch((e) => console.error(`quote ${number}: release step failed:`, e && e.message));
  await quiet((async () => {
    const cur = await env.FLEET_KV.get('quote:seq');
    if (cur === String(n)) {
      if (prev == null) await env.FLEET_KV.delete('quote:seq');
      else await env.FLEET_KV.put('quote:seq', prev);
    }
  })());
  await quiet((async () => { if ((await env.FLEET_KV.get(`quotenum:${number}`)) === token) await env.FLEET_KV.delete(`quotenum:${number}`); })());
  await quiet(env.FLEET_KV.delete(`quotepdf:${token}`));
  await quiet(env.FLEET_KV.delete(`quote:${token}`));
  if (dkey) await quiet(env.FLEET_KV.delete(dkey));
}

/** POST https://api.resend.com/emails → the Resend id, or a 500 carrying Resend's own message.
 *  The ONE Resend client in this file: quote_send (D83) and the lead decline (D137) both send through it. */
async function sendViaResend(env, mail, idempotencyKey) {
  let res;
  try {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,          // a retried request is one email, not two
      },
      body: JSON.stringify(mail),
    });
  } catch (err) {
    throw httpError(500, `Resend unreachable: ${(err && err.message) || 'network error'}`);
  }
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    const why = body && (body.message || body.error || body.name);
    const e = httpError(500, `Resend refused the send (${res.status}): ${typeof why === 'string' ? why : 'no reason given'}`);
    e.resendStatus = res.status;
    throw e;
  }
  return body && typeof body.id === 'string' ? body.id : null;
}

/**
 * POST /api/event {action: lead_close, payload.email} — D137, the out-of-territory decline.
 * Send, THEN store (the quote's rule, D83): every refusal first (role, sender, config, shape,
 * the lead OPEN in the current snapshot), then Resend with From / Reply-To / Bcc = the sender,
 * then the event with `result`. A refused send stores nothing and closes nothing. The Worker
 * holds no rule about which leads may be declined — OT2 (rentals only) is the page's.
 */
async function leadDecline({ env, me, raw, serial }) {
  if (me.role !== 'sales' && me.role !== 'owner') throw httpError(403, `role ${me.role} cannot send a decline`);
  const sender = senderFor(env, me.name);
  if (!sender) throw httpError(403, `no sending mailbox set up for ${me.name} — ask Matt (SENDERS)`);
  if (!env.RESEND_API_KEY) throw httpError(503, 'email is not configured on this Worker yet (RESEND_API_KEY)');
  const close = cleanPayload('lead_close', raw, me.role, serial);
  if (close.outcome !== 'LOST' || close.reason !== DECLINE_REASON) {
    throw httpError(400, `an email rides only on a LOST / ${DECLINE_REASON} close`);
  }
  const email = cleanDeclineEmail(raw.email);
  const digest = await declineDigest(email);
  // T-17: an identical retry (its 201 lost on the way back) while the first close is still
  // pending gets that event back and stores nothing — the engine would refuse a second close
  // and Kevin would read a red "not applied" for a decline that worked.
  for (const { event: e } of await listEvents(env)) {
    if (e && e.action === 'lead_close' && e.result && e.payload && e.payload.lead === close.lead
      && e.payload.email && typeof e.payload.email === 'object' && (await declineDigest(e.payload.email)) === digest) {
      return json(e, 200);
    }
  }
  await quoteLead(env, close.lead, 'decline an open lead');

  const mail = renderDeclineEmail({ body: email.body, sender, banner_url: bannerUrl(env) });
  await sendViaResend(env, {
    from: `${sender.name} <${sender.mailbox}>`,
    to: [email.to],
    cc: email.cc.length ? email.cc : undefined,
    bcc: [sender.mailbox],
    reply_to: sender.mailbox,
    subject: email.subject,
    html: mail.html,
    text: mail.text,
    headers: { 'X-WSS-Lead': close.lead },
    tags: [{ name: 'lead-decline', value: close.lead }],
  }, `lead-decline-${close.lead}-${digest}`);

  const sent_at = new Date().toISOString();
  const id = `${sent_at}:${rand6()}`;
  const event = {
    id, ts: sent_at, actor: me.name, role: me.role, action: 'lead_close', serial,
    payload: { ...close, email },
    result: { sent_at, by: me.name, to: email.to, subject: email.subject },
  };
  await env.FLEET_KV.put(`evt:${id}`, JSON.stringify(event));
  await pokeEngine(env, 'lead_close');
  return json(event, 201);
}

/** D137: the decline's email block — {to, cc, subject, body} and nothing else. */
function cleanDeclineEmail(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) throw httpError(400, 'email must be an object');
  for (const k of Object.keys(e)) if (!DECLINE_EMAIL_KEYS.has(k)) throw httpError(400, `email does not take ${k}`);
  const text = (v, max, field) => {
    if (typeof v !== 'string' || !v.trim()) throw httpError(400, `${field} is required`);
    const t = v.trim();
    if (t.length > max) throw httpError(400, `${field} is too long (max ${max})`);
    return t;
  };
  return {
    to: cleanAddress(e.to, 'email.to'),
    cc: cleanCc(e.cc, 'email.cc'),
    subject: text(e.subject, MAX_DECLINE_SUBJECT, 'email.subject'),
    body: text(e.body, MAX_DECLINE_BODY, 'email.body'),
  };
}

/** D137: sixteen hex of SHA-256 over the email as sent. The idempotency key carries it, so an identical
 *  retry is still one email, and an edited retry after a refused send is not a 409 from Resend for 24 hours
 *  (Resend refuses a reused key whose payload changed). */
async function declineDigest(email) {
  const bytes = new TextEncoder().encode(JSON.stringify([email.to, email.cc, email.subject, email.body]));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Read-modify-write the live stamps. Value AND metadata, so /api/data reads them off one list call. */
async function stampQuote(env, token, fn) {
  const key = `quoteview:${token}`;
  const cur = (await env.FLEET_KV.get(key, 'json')) || {};
  const next = fn({ ...cur });
  if (!next) return cur;
  await env.FLEET_KV.put(key, JSON.stringify(next), { metadata: next, expirationTtl: QUOTE_TTL });
  return next;
}

/** A `quote_view` event — minted here only, actor `customer`. The engine accepts exactly this from that actor. */
async function customerEvent(env, rec, kind, extra = {}) {
  const ts = new Date().toISOString();
  const id = `${ts}:${rand6()}`;
  const event = {
    id, ts, actor: 'customer', role: 'customer', action: 'quote_view', serial: null,
    payload: { lead: rec.lead, number: rec.number, token: rec.token, kind, at: ts, ...extra },
  };
  await env.FLEET_KV.put(`evt:${id}`, JSON.stringify(event));
  await pokeEngine(env, 'quote_view');
}

/** 30/min/IP on the customer routes, so a scanner can't burn KV. KV TTLs bottom out at 60 s. */
async function rateLimited(env, request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const key = `rl:${ip}:${Math.floor(Date.now() / 60000)}`;
  const n = parseInt(await env.FLEET_KV.get(key), 10) || 0;
  if (n >= RATE_LIMIT_PER_MIN) return true;
  await env.FLEET_KV.put(key, String(n + 1), { expirationTtl: 120 });
  return false;
}

/**
 * T-04 (Matt 2026-11-30: data first, no visible change) — who fetches a quote link.
 * Link-scanning mail gateways GET the PDF on delivery and read as "Viewed"; before
 * anything filters them, keep the evidence: `quoteua:<token>` = the last 20
 * `{at, kind, ua, secs_after_delivered}`, newest last, the quote's TTL. The
 * User-Agent only (160 chars) — no IP, no other header. Best effort: a failed
 * write never fails the customer's request, and nothing reads this but a person.
 */
const QUOTE_UA_MAX = 20;
const QUOTE_UA_LEN = 160;
async function logOpener(env, token, request, kind, at, stamps) {
  try {
    const key = `quoteua:${token}`;
    const prior = await env.FLEET_KV.get(key, 'json');
    const rows = Array.isArray(prior) ? prior : [];
    const delivered = stamps && typeof stamps.delivered_at === 'string' ? Date.parse(stamps.delivered_at) : NaN;
    const ua = String(request.headers.get('User-Agent') || '').slice(0, QUOTE_UA_LEN) || null;
    rows.push({ at, kind, ua, secs_after_delivered: Number.isFinite(delivered) ? Math.round((Date.parse(at) - delivered) / 1000) : null });
    await env.FLEET_KV.put(key, JSON.stringify(rows.slice(-QUOTE_UA_MAX)), { expirationTtl: QUOTE_TTL });
  } catch (err) {
    console.error('quoteua: not recorded:', err && err.message);
  }
}

/**
 * T-04, the filter (Matt 2026-12-14): a pixel fetch no person made never stamps
 * Opened. Two shapes in two weeks of `quoteua:`: a mail gateway inside 10 s of
 * delivery, and a bare `Mozilla/5.0` (Apple Mail's privacy preload, which fetches
 * whether or not anyone reads). The fetch is still recorded in `quoteua:` and a
 * later real open stamps as usual. The PDF (Viewed) is not filtered: no machine
 * fetched one.
 */
function machineOpen(ua, deliveredAt) {
  if (String(ua || '').trim() === 'Mozilla/5.0') return true;
  const d = typeof deliveredAt === 'string' ? Date.parse(deliveredAt) : NaN;
  return Number.isFinite(d) && Date.now() - d < 10000;
}

/**
 * GET /q/<token>.pdf and /q/<token>/o.gif — what the customer's email links to.
 * PDF = Viewed (reliable), pixel = Opened (best effort). An expired quote still
 * serves: it says valid-through on its face. A HEAD never stamps (link
 * scanners), and neither does a crew read (`?t=` a valid token — Kevin opening
 * his own quote from the lead card is not the customer looking at it).
 */
async function customerQuote({ request, env, url, token, kind }) {
  if (await rateLimited(env, request)) return text('slow down', 429);
  const rec = await env.FLEET_KV.get(`quote:${token}`, 'json');
  if (!rec) return text('not found', 404);
  const head = request.method === 'HEAD';
  const crew = url.searchParams.has('t') ? await crewAuth(request, url, env) : null;

  if (kind === 'gif') {
    if (!head && !crew) {
      let first = null;
      const ua = request.headers.get('User-Agent');
      const stamps = await stampQuote(env, token, (s) => {
        if (s.opened_at || machineOpen(ua, s.delivered_at)) return null;
        first = s.opened_at = new Date().toISOString();
        return s;
      });
      // The event carries the stamp's own instant, so the engine writes exactly what the overlay showed.
      if (first) await customerEvent(env, rec, 'opened', { at: first });
      await logOpener(env, token, request, 'gif', first || new Date().toISOString(), stamps);
    }
    return new Response(head ? null : PIXEL_GIF, { status: 200, headers: { 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, private' } });
  }

  const bytes = await env.FLEET_KV.get(`quotepdf:${token}`, 'arrayBuffer');
  if (!bytes) return text('not found', 404);
  if (!head && !crew) {
    const now = new Date().toISOString();
    const s = await stampQuote(env, token, (x) => {
      x.viewed_at = x.viewed_at || now;
      x.viewed_count = (Number(x.viewed_count) || 0) + 1;
      x.last_viewed_at = now;
      return x;
    });
    await customerEvent(env, rec, 'viewed', { viewed_count: s.viewed_count, at: now });
    await logOpener(env, token, request, 'pdf', now, s);
  }
  return new Response(head ? null : bytes, {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="WSS-Quote-${headerSafeName(rec.number)}.pdf"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * POST /api/resend/webhook — Resend (Svix-signed) says delivered / bounced /
 * complained. Matched to the quote by the `quote` tag, the X-WSS-Quote header,
 * or the Resend email id. A bounce is the one state Kevin has to act on (wrong
 * address) and it shows where he already looks. Anything we can't match is a
 * 200 (so Resend stops retrying), never an error.
 */
async function resendWebhook({ request, env }) {
  const secret = env.RESEND_WEBHOOK_SECRET;
  if (!secret) return json({ error: 'webhook not configured' }, 503);
  const body = await request.text();
  if (body.length > 256 * 1024) throw httpError(413, 'body too large');
  if (!(await svixValid(secret, request.headers, body))) return json({ error: 'bad signature' }, 401);

  let evt;
  try { evt = JSON.parse(body); } catch { return json({ error: 'body is not valid JSON' }, 400); }
  const kind = WEBHOOK_KINDS[evt && evt.type];
  if (!kind) return json({ ok: true, ignored: evt && evt.type });

  const svixId = request.headers.get('svix-id');
  if (svixId && await env.FLEET_KV.get(`whk:${svixId}`)) return json({ ok: true, duplicate: true });

  const d = (evt && evt.data) || {};
  const tag = (() => {
    const t = d.tags;
    if (Array.isArray(t)) { const x = t.find((y) => y && y.name === 'quote'); return x ? x.value : null; }
    return t && typeof t === 'object' ? t.quote : null;
  })();
  const hdr = Array.isArray(d.headers) ? (d.headers.find((h) => h && String(h.name).toLowerCase() === 'x-wss-quote') || {}).value : null;
  const number = typeof (tag || hdr) === 'string' && /^Q\d+$/.test(tag || hdr) ? (tag || hdr) : null;
  let token = number ? await env.FLEET_KV.get(`quotenum:${number}`) : null;
  if (!token && typeof d.email_id === 'string') token = await env.FLEET_KV.get(`quoteemail:${d.email_id}`);
  const rec = token ? await env.FLEET_KV.get(`quote:${token}`, 'json') : null;
  if (!rec) return json({ ok: true, ignored: 'not a quote' });
  // D148: Resend sends one event per recipient and data.to names that recipient. The sender's own
  // Bcc copy landing is not the customer's delivery (Q2053: refused by iCloud, "delivered" to Kevin).
  // No data.to on the event → counted, as before.
  if (kind === 'delivered' && Array.isArray(d.to) && d.to.length
      && !d.to.some((a) => String(a).toLowerCase() === String(rec.to).toLowerCase())) {
    return json({ ok: true, ignored: 'not the customer' });
  }

  const at = typeof evt.created_at === 'string' ? evt.created_at : new Date().toISOString();
  const reason = kind === 'bounced'
    ? String((d.bounce && (d.bounce.message || d.bounce.subType || d.bounce.type)) || 'bounced').slice(0, 120) : null;
  await stampQuote(env, token, (s) => {
    if (kind === 'delivered') s.delivered_at = s.delivered_at || at;
    if (kind === 'bounced') { s.bounced_at = s.bounced_at || at; s.bounce_reason = s.bounce_reason || reason; }
    if (kind === 'complained') s.complained_at = s.complained_at || at;
    return s;
  });
  await customerEvent(env, rec, kind, reason ? { reason, at } : { at });
  if (svixId) await env.FLEET_KV.put(`whk:${svixId}`, '1', { expirationTtl: 86400 });
  return json({ ok: true, quote: rec.number, kind });
}

/** Svix: base64 HMAC-SHA256 of "<id>.<timestamp>.<body>" under the base64 secret after "whsec_". */
async function svixValid(secret, headers, body) {
  const id = headers.get('svix-id');
  const ts = headers.get('svix-timestamp');
  const sigs = headers.get('svix-signature');
  if (!id || !ts || !sigs || !/^\d+$/.test(ts)) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > WEBHOOK_TOLERANCE_S) return false;
  let keyBytes;
  try { keyBytes = Uint8Array.from(atob(secret.startsWith('whsec_') ? secret.slice(6) : secret), (c) => c.charCodeAt(0)); } catch { return false; }
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${body}`)));
  const want = btoa(String.fromCharCode(...mac));
  return sigs.split(' ').some((s) => { const [v, sig] = s.split(','); return v === 'v1' && sig && safeEqual(sig, want); });
}

function hex(nBytes) {
  return Array.from(crypto.getRandomValues(new Uint8Array(nBytes)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/* ------------------------------------------------------- docs (schema 6) */

/**
 * The document cache. Two keys per doc:
 *
 *   doc:<id>      raw bytes      (put/get as an ArrayBuffer — NEVER base64)
 *   docmeta:<id>  {id, name, mime, bytes, added_utc, source, actor}
 *
 * Meta is written LAST and deleted FIRST, so a half-write or a half-delete is
 * invisible: every reader and the listing go through `docmeta:`.
 *
 * The id is not an identifier we assign — it IS the content, sha256(bytes)
 * truncated to 16 hex. So the id in the URL is a claim, and `adminDocPut`
 * checks it against the bytes on every write. That is what makes the store
 * safe to wipe and rebuild from the vault at any time, and what makes a doc
 * immutable: the same id can only ever mean the same bytes.
 */

/** The `<id>` path segment, or a 400. Never a KV key — the caller builds those. */
function docId(raw) {
  let id;
  try { id = decodeURIComponent(raw); } catch { throw httpError(400, 'bad doc id'); }
  if (!DOC_ID_RE.test(id)) throw httpError(400, 'bad doc id');
  return id;
}

/**
 * Serve the bytes. Streamed straight out of KV — a 10 MB PDF must never become
 * a string in this Worker's memory.
 *
 * `inline` so the phone's own viewer opens it rather than downloading it;
 * `nosniff` so the declared type is the only type; `immutable` with a year of
 * max-age because the id is the hash — these bytes cannot change, so a tech on
 * one bar of LTE pays for the file once. `private`: it went out under a token.
 */
async function docGet(env, id) {
  const meta = await env.FLEET_KV.get(`docmeta:${id}`, 'json');
  if (!meta) return json({ error: 'not found' }, 404);

  const body = await env.FLEET_KV.get(`doc:${id}`, 'stream');
  if (!body) return json({ error: 'not found' }, 404);   // meta without bytes: can't happen, still not a 500

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': DOC_MIMES.has(meta.mime) ? meta.mime : 'application/octet-stream',
      'Content-Disposition': `inline; filename="${headerSafeName(meta.name)}"`,
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * Read and size-check the body of a doc write. Shared by both doors — the
 * engine's PUT and a phone's POST — because "what counts as a document" must
 * not be able to drift between them.
 *
 * -> { mime, bytes }   throws 415 / 413 / 400
 */
async function readDocBody(request) {
  const mime = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  if (!DOC_MIMES.has(mime)) throw httpError(415, `content-type must be one of ${[...DOC_MIMES].join(', ')}`);

  // Refuse on the declared length when there is one, so an oversized upload
  // does not have to be read to be rejected. The real check is below it.
  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > MAX_DOC_BYTES) throw httpError(413, 'document too large (max 10 MB)');

  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_DOC_BYTES) throw httpError(413, 'document too large (max 10 MB)');
  if (!bytes.byteLength) throw httpError(400, 'empty body');
  return { mime, bytes };
}

/**
 * Write the two keys, or notice we already have them.
 *
 * Bytes first, meta LAST: until `docmeta:` exists the document does not exist
 * to any reader or to the listing, so a write that dies halfway leaves an
 * orphan blob rather than a doc with no bytes.
 *
 * `existed` is the double-tap protection, and it is free: the id is the
 * content, so the same file uploaded twice is the same document by definition.
 *
 * -> { existed }
 */
async function storeDoc(env, id, bytes, meta) {
  const existing = await env.FLEET_KV.get(`docmeta:${id}`, 'json');
  if (existing) return { existed: true };

  await env.FLEET_KV.put(`doc:${id}`, bytes);
  await env.FLEET_KV.put(`docmeta:${id}`, JSON.stringify({
    id,
    ...meta,
    bytes: bytes.byteLength,
    added_utc: new Date().toISOString(),
  }));
  return { existed: false };
}

/**
 * PUT /api/admin/doc/<id> — the vault pushes a document down.
 *
 * Order matters: type, then name, then size, then hash. The cheap refusals come
 * first so an 11 MB body with the wrong content type is turned away on its
 * headers, and nothing is stored until the bytes have proved they are the
 * document the id names.
 */
async function adminDocPut({ request, env, id }) {
  const name = docName(request.headers.get('X-Doc-Name'));
  const source = (request.headers.get('X-Doc-Source') || 'vault').trim().toLowerCase();
  if (!DOC_SOURCES.has(source)) throw httpError(400, `x-doc-source must be one of ${[...DOC_SOURCES].join(', ')}`);

  const { mime, bytes } = await readDocBody(request);

  const digest = await sha256Hex(bytes);
  const expected = digest.slice(0, DOC_ID_LEN);
  if (expected !== id) {
    // Store NOTHING. A mismatch means these bytes are not that document, and
    // writing them under the claimed id would poison the cache for every reader
    // of the snapshot row that points at it.
    return json({ error: 'hash mismatch', expected }, 409);
  }

  const { existed } = await storeDoc(env, id, bytes, { name, mime, source, actor: 'engine' });
  return existed ? json({ id, existed: true }) : json({ id, bytes: bytes.byteLength }, 201);
}

/**
 * POST /api/doc — a phone puts a document UP (S2). Any role.
 *
 * The client sends no id and could not usefully lie about one if it did: the
 * Worker hashes the bytes and that IS the id. So there is no hash-mismatch case
 * on this door — there is nothing to mismatch against.
 *
 * The record binding (`X-Doc-Record`) is stored in `docmeta`, NOT only in the
 * `doc_attach` event that follows. That is the point of the design: if the
 * event is lost — the tab closed between the two calls, the network died — the
 * bytes are still in the store, still labelled with the ticket they belong to,
 * and the engine sweeps unfiled crew docs on its next run. A lost event is not
 * a lost document.
 *
 * Whether that record EXISTS is not checked. Same rule as every other write:
 * the vault owns state.
 */
async function crewDocPost({ request, me, env }) {
  const name = docName(request.headers.get('X-Doc-Name'));

  const record = docRecord(request.headers.get('X-Doc-Record'));
  if (!record) throw httpError(400, `X-Doc-Record must be ${DOC_RECORD_HINT}`);

  const kind = (request.headers.get('X-Doc-Kind') || '').trim().toUpperCase();
  if (!CREW_DOC_KINDS.has(kind)) throw httpError(400, `X-Doc-Kind must be one of ${[...CREW_DOC_KINDS].join(', ')}`);
  if (record.startsWith('U-')) {
    // D131: a unit's docs are the website listing's photos — PHOTO, JPEG / PNG.
    if (kind !== 'PHOTO') throw httpError(400, 'a unit takes PHOTO only');
    const declared = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
    if (!UNIT_DOC_MIMES.has(declared)) throw httpError(415, 'a unit takes JPEG or PNG photos only');
  }

  const { mime, bytes } = await readDocBody(request);
  const id = (await sha256Hex(bytes)).slice(0, DOC_ID_LEN);

  const { existed } = await storeDoc(env, id, bytes, {
    name, mime, source: 'crew', actor: me.name, record, kind,
  });
  // 200 on a re-send rather than 201, so a double tap is visibly not a second
  // document. The client fires its doc_attach either way — the engine files one.
  return existed ? json({ id, existed: true }) : json({ id, bytes: bytes.byteLength, existed: false }, 201);
}

/** Drop a doc from the cache. The vault still has it; this is only the copy. */
async function adminDocDelete(env, id) {
  const meta = await env.FLEET_KV.get(`docmeta:${id}`, 'json');
  if (!meta) return json({ error: 'not found' }, 404);
  await env.FLEET_KV.delete(`docmeta:${id}`);      // meta first: it is what readers look for
  await env.FLEET_KV.delete(`doc:${id}`);
  return json({ id, deleted: true });
}

/** Every docmeta, oldest first. There will never be many; still paginated. */
async function adminDocs({ env }) {
  const docs = [];
  let cursor;
  do {
    const page = await env.FLEET_KV.list({ prefix: 'docmeta:', cursor });
    const values = await Promise.all(page.keys.map((k) => env.FLEET_KV.get(k.name, 'json')));
    for (const v of values) if (v) docs.push(v);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  // By when we cached it, not by key: key order is hash order, which is noise.
  docs.sort((a, b) =>
    String(a.added_utc || '').localeCompare(String(b.added_utc || '')) ||
    String(a.id || '').localeCompare(String(b.id || '')));
  return json({ count: docs.length, docs });
}

/** A display name, never a storage key — so no path separators, ever. */
function docName(v) {
  const t = typeof v === 'string' ? v.trim() : '';
  if (!t) throw httpError(400, 'X-Doc-Name is required');
  if (t.length > DOC_NAME_MAX) throw httpError(400, `X-Doc-Name is too long (max ${DOC_NAME_MAX})`);
  if (/[/\\]/.test(t)) throw httpError(400, 'X-Doc-Name must not contain a path separator');
  // It is echoed into a quoted Content-Disposition filename, so a quote, a
  // backslash or a control character would be header injection, not a name.
  // eslint-disable-next-line no-control-regex
  if (/["\u0000-\u001F\u007F]/.test(t)) throw httpError(400, 'bad X-Doc-Name');
  return t;
}

/**
 * The same name again on the way out. Validated on write, sanitised on read:
 * a doc cached before a validation change must still produce a header that
 * cannot be broken out of.
 */
function headerSafeName(name) {
  const t = typeof name === 'string' && name.trim() ? name.trim() : 'document';
  // eslint-disable-next-line no-control-regex
  return t.replace(/[^\u0020-\u007E]/g, '_').replace(/["\\]/g, '_').slice(0, DOC_NAME_MAX);
}

async function sha256Hex(buf) {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/* --------------------------------------------------------------- KV utils */

/** Every pending event, oldest first. Keys embed the UTC timestamp, so key order is time order. */
async function listEvents(env) {
  const out = [];
  let cursor;
  do {
    const page = await env.FLEET_KV.list({ prefix: 'evt:', cursor });
    const values = await Promise.all(page.keys.map((k) => env.FLEET_KV.get(k.name, 'json')));
    page.keys.forEach((k, i) => {
      if (values[i]) out.push({ id: k.name.slice(4), key: k.name, event: values[i] });
    });
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return out;
}

async function countEvents(env) {
  let n = 0;
  let cursor;
  do {
    const page = await env.FLEET_KV.list({ prefix: 'evt:', cursor });
    n += page.keys.length;
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return n;
}

/** Snapshot metadata without reading the (large) value. */
async function snapshotMeta(env) {
  const page = await env.FLEET_KV.list({ prefix: 'snapshot', limit: 10 });
  const k = page.keys.find((x) => x.name === 'snapshot');
  return k && k.metadata ? k.metadata : null;
}

/* ---------------------------------------------------------------- helpers */

function corsHeaders(origin, env) {
  const h = { Vary: 'Origin' };
  const ok = origin && (STATIC_ORIGINS.has(origin) ||
    (env.ALLOW_LOCALHOST === '1' && LOCAL_ORIGIN_RE.test(origin)));
  if (ok) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Authorization, Content-Type, X-Admin-Secret, X-Doc-Name, X-Doc-Source, X-Doc-Record, X-Doc-Kind';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}

function jsonHeaders() {
  return { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: jsonHeaders() });
}

/** Plain text — what a customer's browser sees on a dead quote link. */
function text(body, status = 200) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

async function readJson(request, maxBytes) {
  const text = await request.text();
  if (text.length > maxBytes) throw httpError(413, 'body too large');
  try { return JSON.parse(text); } catch { throw httpError(400, 'body is not valid JSON'); }
}

function rand6() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => (b % 36).toString(36)).join('');
}
