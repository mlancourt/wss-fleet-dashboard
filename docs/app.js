/* WSS Fleet — app shell.
 *
 * Reads a dashboard-data snapshot (schema_version 3) and renders it.
 * ZERO data lives in this repo: the snapshot comes from the Worker at runtime,
 * or from docs/mock/*.json in mock mode (fake data only).
 *
 * Two rules this file exists to not break:
 *   1. Business dates are date-only Central strings. NEVER new Date("YYYY-MM-DD")
 *      — JS reads that as UTC midnight and Central users see yesterday.
 *      All date-only handling below is string surgery. See fmtDate/addBusinessDays.
 *   2. Writes are proposals. A submitted event renders as "pending", never as
 *      if the vault had already accepted it.
 *
 * v1.6 (schema 3): the Billing view is gone — its recurring-revenue block moved
 * to the top of Rentals (D21/D39) and its nav slot became the Dispatch board.
 * `snapshot.billing` still arrives for the engine's other consumers; we ignore it.
 */

import {
  fmtDate, fmtDateFull, fmtRange, todayCentral, addBusinessDays,
  fmtInstantCentral, hoursSince, fmtMoney, isDateStr, fmtDateDow, fmtMD, addDays,
} from './dates.js';
import { holdsOf, holdStatus, currentHold, futureHolds, findOverlaps, validateWindow, groupByDate } from './holds.js';
import { loadData, postEvent as apiPostEvent, deleteEvent, uploadDoc, mockVariant, resolveApiBase, loadCatalog, loadMachine, loadQuote, loadCustomers, loadCustomer, timeoutSignal, TIMEOUT_MS } from './api.js';
import { searchCustomers, pushRecent, docStatus, docTitle, salesCaption, onTracker, fmtCents, RECENT_KEY, RECHECK_MS as CUST_RECHECK_MS, searchUnits, recentKind, ticketCustomerLink } from './customers.js';   // D115 · D128

/* ---- D87: the board settles by itself ---------------------------------------
 * Since 2026-10-13 the engine runs the moment the Worker takes an event (ntfy
 * poke → mini), so a tap is on the published board ~12 s later. The page used to
 * re-read /api/data only at boot, so the ⏳ pending row sat there until a reload.
 * Now every successful postEvent() schedules one quiet re-read 15 s out (reset by
 * each further tap, so a burst settles once), and coming back to the foreground
 * re-reads too. A re-read never fires over an open sheet (ui.form) — render()
 * rewrites the view and would eat what the tech is typing — it waits and retries
 * while anything is still pending. Nothing here changes what a tap means. */
let settleTimer = null;
let settleTries = 0;   // bounded: a tap buys at most ~6 looks, then the next tap or reload takes over
let settleAfter = null;   // D120: the Worker's `ts` of the newest tap — the board is settled only once it is newer than this
/* D120 (2026-10-28): settled = the board CONTAINS the tap, not merely 'the queue is empty'.
 * /api/data is two KV reads (snapshot + evt: list) that go consistent at different moments;
 * on W1008 the ack cleared the pending list a few seconds before the new snapshot was
 * visible at the edge, the loop read pending [] and quit, and the page kept the old board
 * (TR 156970 still NEEDS-PREP four minutes after its close had published). Now a tap also
 * records when the Worker took it, and the loop keeps looking until the board's own stamp
 * passes it — meta.applied_through (A96, 2026-10-30: the newest Worker event the engine
 * applied or rejected — event to event), or meta.generated_at on an older snapshot (the
 * original D120 clock-to-clock rule). Same 6-try bound. A snapshot with neither falls back
 * to the pending-only rule so an odd payload can never poll forever. */
function unsettled() {
  if (state.pending && state.pending.length) return true;
  if (!settleAfter) return false;
  const meta = (state.snapshot && state.snapshot.meta) || {};
  const gen = meta.applied_through || meta.generated_at;         // A96: event-to-event when the engine ships it; clock-to-clock on an older snapshot
  const t = gen ? Date.parse(gen) : NaN;
  if (Number.isNaN(t)) return false;                              // unknowable — do not spin on it
  if (t >= settleAfter) { settleAfter = null; return false; }     // the board has caught up with the tap
  return true;
}
function scheduleSettle(ms = 15000) {
  clearTimeout(settleTimer);
  settleTimer = setTimeout(async () => {
    settleTimer = null;
    if (!unsettled()) return;                                      // nothing left to settle
    if (settleTries++ >= 6) return;                                // the engine is down or slow — stop polling
    if (ui.form || state.loading || document.visibilityState === 'hidden') { scheduleSettle(5000); return; }
    await refresh({ background: true });
    if (unsettled()) scheduleSettle(10000);                        // engine still chewing — look again
  }, ms);
  if (settleTimer && typeof settleTimer.unref === 'function') settleTimer.unref(); // Node (the test seam): never hold the process open
}
async function postEvent(...args) {
  const stored = await apiPostEvent(...args);
  settleTries = 0;
  const ts = stored && stored.ts ? Date.parse(stored.ts) : NaN;    // D120: the Worker's clock, never the phone's
  if (!Number.isNaN(ts)) settleAfter = Math.max(settleAfter || 0, ts);
  scheduleSettle();
  return stored;
}
/* ---- D119 (2026-10-26): a stage sheet reads the board before it opens -----
 * The sheets pre-fill from the record (stageFields: "never invented"), so they
 * are only as fresh as the snapshot. P1016: the web order adopted the record at
 * 10:30 — an engine-side pull, nobody tapped — and Matt's page, open since
 * before, offered the ORDERED gate with paid + invoice blank, asking him for
 * what the engine had already written. A tap settles (D87), a return to the
 * foreground re-reads, but a board that just sits there ages in silence. So:
 * a stage tap on a snapshot older than FRESH_MS re-reads first, then opens.
 * A failed read keeps the copy we have (T-08: refresh() leaves state.snapshot
 * and only notes the failure in state.refreshFailed — the board keeps drawing
 * under a "Couldn't refresh" line) and the sheet still opens — the engine
 * refuses a bad gate either way. Only a dead token swaps the board for the gate.
 */
const FRESH_MS = 60 * 1000;
let loadPromise = null;   // the read in flight, so a stage tap during a settle/visibility refresh waits for it instead of opening stale (fresh-eyes 10/26)
async function openStageSheet(form) {
  const at = window.location.hash;
  if (loadPromise) await loadPromise;
  else if (Date.now() - (state.loadedAt || 0) > FRESH_MS) await refresh();
  if (window.location.hash !== at) return;   // the tech navigated away during the read — never open a sheet on a record they left
  ui.form = form; ui.msg = null; render();
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !ui.form && !state.loading) refresh({ background: true }).catch(() => {});
});
import {
  composerView, newDraft, addMachine, addText, removeLine, toggleOption, groupsFor, draftPayload, draftProblem,
  resultsHtml, totalsHtml, syncPrice,
  addRental, addAddon, setTerm, setSelfPickup, applyZone, addonResultsHtml,   // D100
  addPmLine,                                                                 // D135
  reviseTarget, reviseDraft,                                                 // D142
  pickTaxRate,                                                               // D151
  canDecline, newDeclineDraft, declineProblem, declinePayload, declinePreviewHtml, declineSheetHtml,   // D137
} from './composer.js';
import { quoteState, quoteChipText, quoteStateLong, monDayOf, tokenOf, isTracked } from './quotes.js';
import { utilizationFrom, statusBoard, recurringRevenue } from './metrics.js';
import {
  KINDS, RIGS, DRIVERS, STAGE_LABEL, MOVE_LABEL, SOURCE_GLYPH,
  stageOptions, columnize, pipeline, sortTickets, completedTickets, closedWindowDays, isDormant, dormantTickets, dormantCloseDays, closesInDays, missingMoves, openCount, dispatchFor, dispatchById,
  boardWorkOrders,
  sections as dispatchSections, rigClash, driverChoices, defaultDriver, canCancel, unbookedPickups, fleetSerialIn,
} from './service.js';
import { logRows, pendingNotes } from './notes.js';
import {
  hoursLive, hoursRequired, hoursRequiredOnMove, ticketLabor, ticketHours, linkedWoHours, pendingTicketHours, askHoursOnMove,
  hoursFieldProblem, woNeedsLabor, ticketLaborPayloads, NEED_LABOR_LINE,
} from './hours.js';   // D134 v2.0 — hours on every job
import {
  PURPOSES, PURPOSE_LABEL, MANUFACTURERS, MANUFACTURER_LABEL, VENDORS, VENDOR_LABEL, PART_STATE_LABEL, PART_VERB_LABEL,
  MAX_LINES, HOURS_MAX, HOURS_STEP,
  workOrdersOf, woById, laborOf, requestedTone, lineTone, listFinal, trackingUrl,
  fmtHours, woChipText, defaultPurpose, manufacturerFor, vendorFor, partActions,
  closeShown, closeBlocker, readyOffered, cancelShown, pendingOpens, pendingOpenFor, pendingForWo,
  pendingBySerial as woPendingBySerial, byTs, describeWoEvent, stripCounts as woStripCounts,
  openWorkOrders, isStockLine, sourceOf, pendingLineLabel,
  unitHistory, historyCaption, HISTORY_FIRST, woSite, telTarget, laborWho, laborKindOf, LABOR_KIND_LABEL, travelHours,
  laborPayloads, laborProblem, trackerGroups, trackerCounts, inspectTone,
  ORDER_VENDORS, orderOf, customerOrders, orderCounts, pipelineOrderChip,
  isDamage, damageOf, damageLine, closeDamage, isDamageFlip,   // D126
} from './workorders.js';
import {
  CLASSES, CLASS_LABEL, BODY_STYLES, BODY_STYLE_LABEL,
  BATTERY_TYPES, BATTERY_LABEL, VOLTAGES, PACKS_BY_VOLTAGE, PACK_LABEL, CLARITY, CLARITY_LABEL, LEVEL, LEVEL_LABEL,
  SCALES, RESULT_LABEL, READINGS, SECTION_KEYS, HEAD_TYPES, HEAD_LABEL, PAD_NEEDS, MAX_PAD_DIAMETER, MAX_PAD_COLOR, MAX_COMMENTS, MAX_ITEM_NOTE, MAX_NOTE, MAX_REASON,
  checklistOf, blockOf, deriveProfile, visibleSections, profileOf,
  cellLayout, cellKey, parseSg, sheetFrom, overlay, firstHours, doneReady, isFlag, flagCount, answeredIn,
  sectionValue, reopenShown, fmtReading, chipText as sheetChipText, chipTone as sheetChipTone,
  rowIndex, fixedOf, fixedCount, flagsText, flagsTone, fixedLine,   // D132
} from './inspections.js';
import {
  statusOf, outMove, inMove, rentalGroups, rentalActions, dueBackTone, outDatePassed, clampToToday,
  deliveryRow, returnRow, agreementForRow, pendingForAgreement, agreementHref, agreementByRoute,
  STATUS_LABEL as RENTAL_STATUS_LABEL,
} from './rentals.js';
import {
  projector, boxToViewBox, viewBoxStr, clampViewBox, zoomAt,
  collect, stack, stackKind, groupOff, geoMeta, precisionNote, pinTip,
  navUrl, routeUrl, MAX_STOPS, KINDS as MAP_KINDS, KIND_LABEL as MAP_KIND_LABEL,
  EDGE_LABEL_ALLOWANCE,
  STAGE_OPTIONS as MAP_STAGE_OPTIONS, stageLabel as mapStageLabel, normalizeStages, stagesToStore,
  stageNarrowed, filterPins, toggleStage,
} from './map.js';
import {
  docRows, docUrl, pendingDocRows, pendingDetachIds, resolveKind, sanitizeName, retypeName, cameraName,
  isImageMime, humanBytes, kindLabel, docIcon, KIND_CHOICES, DOC_RECORD_RE, isUnitRecord,
} from './attachments.js';
import {
  NO_DATA, LEAD_PRIORITIES,
  STAGE_LABEL as LEAD_STAGE_LABEL, STATUS_LABEL as LEAD_STATUS_LABEL,
  SOURCE_LABEL, INTEREST_LABEL, REASON_LABEL,
  optionsFrom, amount, boardColumns, closedLeads, chipCounts, leadById,
  canEditLead, canCloseLead, stageOptions as leadStageOptions, stageNeeds,
  delta, pctOr, statOr, leadForHold, isDemoHold,
  isParked, canPark, backburnerLeads, parkChips, parkWindow, parkDateProblem, backburnerLine, PARK_NOTE_MAX,   // D143
} from './leads.js';
import { activityGroups, pendingActivityRows, activityRoute, activityTime, actorHue, actorLabel } from './activity.js';
import {
  P_STAGE_LABEL, P_SOURCE_LABEL, P_REASON_LABEL, P_OUTCOME_LABEL,
  partsOptions, isOpenOrder, isStock, partsValue, orderById, firstLine, partsColumns, closedOrders, partsBadge,
  canEditOrder, canCloseOrder, canComplete, partsStageOptions, isGated, stageFields, gateText,
  partsInFlight, inFlightCounts, shipmentsOf, boxesOpen, latestShipment, canShipBox, P_SHIP_FROM,
  partsScoreTiles, P_STAT_LABEL, P_STAT_WINDOWS,
} from './parts.js';
import {
  K_DEFAULT_MFR, K_MAX_LINES, stockHref, newStockHref, kParts, kById, stockMoney, isPreLedger,
  stockFoldCounts, stockFoldText, newestOpenKFor, shelfValue, kTrackerCounts, kTrackerRows, kOrderedOn, kTrackingLine, kVendors,
  kPartActions, kCancelShown, kCanAdd, kStatusText, pendingStockOpens, pendingForStock, landedK, describeStockEvent,
  stockLines, stockFormProblem, fmtUnitCost,
} from './stock.js';   // D127

/* ============================================================ 1. config ==== */

// The Worker origin (API_BASE) lives in docs/api.js.
const BUILD = '2026-12-29-d154';   // shown on gate screens so a phone report pins the build
// The header badge shows the BUILD's short tag (`d67d`), so a phone screenshot
// pins the build without the gate screen. Audit 2026-09-25: it was a hand-typed
// 'v2.1' that nobody bumped since D46.
{ const bv = typeof document !== 'undefined' && typeof document.getElementById === 'function' && document.getElementById('brand-ver');
  if (bv) { bv.textContent = BUILD.replace(/^\d{4}-\d{2}-\d{2}-/, ''); bv.hidden = false; } }
globalThis.__wssBuild = BUILD;   // T-11: index.html's last-ditch error line names the build too
const TOKEN_KEY = 'wss_fleet_token';
const STALE_HOURS = 36;

/* ==================================================== 2. tiny html helper == */

const RAW = Symbol('raw');
const raw = (s) => ({ [RAW]: String(s) });

function esc(v) {
  return String(v).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function interp(v) {
  if (v == null || v === false) return '';
  if (Array.isArray(v)) return v.map(interp).join('');
  if (typeof v === 'object' && RAW in v) return v[RAW];
  return esc(v);
}

// Tagged template: interpolations are escaped unless wrapped in raw().
function html(strings, ...vals) {
  let out = strings[0];
  for (let i = 0; i < vals.length; i++) out += interp(vals[i]) + strings[i + 1];
  return out;
}

const $ = (sel) => document.querySelector(sel);

/* ================================== 3. date + money (see docs/dates.js) ==== */

// Date handling lives in its own pure module so tools/selftest-dates.mjs can
// assert it. Do not re-implement any of this inline.
/* ============================================================== 4. state == */

const state = {
  me: null,          // {name, role}
  snapshot: null,
  pending: [],       // unapplied events from the Worker
  error: null,
  refreshFailed: null,   // T-08: a re-read failed while a board was already in hand — keep drawing it, say so
  source: null,      // 'mock:full' | 'mock:empty' | 'mock:legacy' | 'api'
  loading: false,
  loadedAt: 0,       // D119: Date.now() of the last successful read
  explainedPending: false,
};

/**
 * Transient view state. Lives outside `state` because none of it comes from the
 * snapshot — it is which sheet is open and which filter is on. Kept at module
 * scope so it survives render(), which rewrites the whole view on every change
 * (including after a write lands in `pending`).
 */
// The Service chip is remembered per device (D43) so a tech who lives in Fleet
// lands there. Storage can be blocked or purged — any failure just means All.
const FILTER_KEY = 'wss_fleet_service_filter';
function storedFilter() {
  try {
    const v = localStorage.getItem(FILTER_KEY);
    return v === 'CUSTOMER' || v === 'WSS' || v === 'all' ? v : 'all';
  } catch (_) { return 'all'; }
}

// The Leads chip is remembered the same way. 'mine' is the one a salesperson
// lives in, so it has to survive a reload or it isn't worth having.
// D52. The segmented control and the pin filters are remembered per device, for
// the same reason every other chip in this app is: a dispatcher who works off
// the map should land on the map, and a tech who only ever wants pick-ups
// should not re-tap four chips every morning. Storage can be blocked or purged
// — every failure falls back to the useful default, never to an error.
const DISPATCH_VIEW_KEY = 'wss.dispatch.view';
function storedDispatchView() {
  try { return localStorage.getItem(DISPATCH_VIEW_KEY) === 'map' ? 'map' : 'list'; } catch (_) { return 'list'; }
}
const MAP_KINDS_KEY = 'wss.dispatch.mapkinds';
function storedMapKinds() {
  try {
    const raw = localStorage.getItem(MAP_KINDS_KEY);
    if (!raw) return new Set(MAP_KINDS);
    const on = String(raw).split(',').filter((k) => MAP_KINDS.includes(k));
    // An empty set is a blank map, which reads as a broken map. If somebody
    // switched everything off and left, give them everything back.
    return on.length ? new Set(on) : new Set(MAP_KINDS);
  } catch (_) { return new Set(MAP_KINDS); }
}
const rememberMapKinds = () => {
  try { localStorage.setItem(MAP_KINDS_KEY, [...ui.mapKinds].join(',')); } catch (_) { /* ignore */ }
};
// D107: the stage filter under each kind — `{kind: [stages]}`, only the narrowed
// kinds stored. Same device-scoped memory as the kind chips, same fallback: a
// kind whose stored set is unreadable or empty is simply "all".
const MAP_STAGES_KEY = 'wss.dispatch.mapstages';
function storedMapStages() {
  try { return normalizeStages(JSON.parse(localStorage.getItem(MAP_STAGES_KEY) || '{}')); } catch (_) { return normalizeStages(null); }
}
const rememberMapStages = () => {
  try { localStorage.setItem(MAP_STAGES_KEY, JSON.stringify(stagesToStore(ui.mapStages))); } catch (_) { /* ignore */ }
};

// D65: the Parts strip's open/closed state lives for the SESSION, not the
// device — it opens for a job and should be folded again tomorrow morning.
// D103: which window the Parts strip shows — a standing choice per device, like the folded columns.
const PARTS_STAT_KEY = 'wss.parts.statwin';
function loadPartsStatWin() {
  try { const v = localStorage.getItem(PARTS_STAT_KEY); return P_STAT_WINDOWS.includes(v) ? v : '30d'; } catch (_) { return '30d'; }
}
const PARTS_OPEN_KEY = 'wss.parts.open';
function storedPartsOpen() {
  try { return sessionStorage.getItem(PARTS_OPEN_KEY) === '1'; } catch (_) { return false; }
}
// D75: the Parts tracker folds the same way, on its own key.
const TRACKER_OPEN_KEY = 'wss.tracker.open';
function storedTrackerOpen() {
  try { return sessionStorage.getItem(TRACKER_OPEN_KEY) === '1'; } catch (_) { return false; }
}
// D127: the Parts tab's Shop stock fold, on its own key.
const STOCK_OPEN_KEY = 'wss.stock.open';
function storedStockOpen() {
  try { return sessionStorage.getItem(STOCK_OPEN_KEY) === '1'; } catch (_) { return false; }
}
// D78: the Activity tape folds the same way, on its own key.
const ACTIVITY_OPEN_KEY = 'wss.activity.open';
function storedActivityOpen() {
  try { return sessionStorage.getItem(ACTIVITY_OPEN_KEY) === '1'; } catch (_) { return false; }
}
// D102: folded kanban columns — "board:stage" keys, remembered per DEVICE
// (localStorage, not session): which columns are noise is a standing choice,
// not a job-of-the-day one. Nothing folds by default.
const KAN_FOLD_KEY = 'wss.kan.folded';
function storedKanFolds() {
  try {
    const raw = localStorage.getItem(KAN_FOLD_KEY);
    return new Set(raw ? String(raw).split(',').filter(Boolean) : []);
  } catch (_) { return new Set(); }
}
const rememberKanFolds = () => {
  try { localStorage.setItem(KAN_FOLD_KEY, [...ui.kanFolded].join(',')); } catch (_) { /* ignore */ }
};
const LEAD_FILTER_KEY = 'wss_fleet_lead_filter';
function storedLeadFilter() {
  try {
    const v = localStorage.getItem(LEAD_FILTER_KEY);
    return v === 'mine' || v === 'stale' || v === 'all' ? v : 'all';
  } catch (_) { return 'all'; }
}

const ui = {
  dispatchView: storedDispatchView(),  // 'list' | 'map' (D52)
  mapKinds: storedMapKinds(),          // Set of the five pin kinds currently on
  mapStages: storedMapStages(),        // D107: { kind: Set | null } — null = every stage
  mapStageOpen: null,                  // D107: the kind whose stage row is unfolded (session only)
  mapSheet: null,                      // the stack key whose detail sheet is open
  mapPlan: false,                      // "Plan a run" select mode
  mapStops: [],                        // stack keys, in tap order
  mapBackToShop: true,
  ticketFilter: storedFilter(),   // 'all' | 'CUSTOMER' | 'WSS'
  leadFilter: storedLeadFilter(), // 'all' | 'mine' | 'stale'
  form: null,            // { kind, id } — the one open sheet, if any
  msg: null,             // { tone: 'ok'|'bad', text } — shown once at the top of the view
  reviseLoading: null,   // D142: the Q number a Revise tap is reading back (its button reads "Opening Q2051…")
  showDone: false,       // Dispatch: "Done this week" is collapsed by default
  // null = "nobody has tapped it yet", so the role default applies (§3.1: the
  // scoreboard is open for Kevin and folded away for everyone else). Once it is
  // tapped the choice is theirs for the session, whatever their role.
  showScore: null,
  showInsights: false,   // §3.2 — collapsed by default
  showClosedLeads: false,
  showBackburner: false,   // D143: the Leads tab's Backburner strip — collapsed by default, per session
  showClosedParts: false, // D88: the Parts tab's Closed (14d) strip — collapsed by default
  partsStatWin: loadPartsStatWin(), // D103: the Parts strip's window (30d · 90d · all) — tap cycles
  showCompleted: false,  // D62: the Service tab's Completed strip — collapsed by default, per session
  showDormant: false,    // D81: the pipeline's 💤 Dormant row — collapsed by default, per session
  completedQuery: '',    // D62: its search box
  customerQuery: '',     // D115: the Customers search box
  showParts: storedPartsOpen(),   // D65: the landing Parts strip — collapsed by default, remembered per session
  showPartsDelivered: false,      // D65: Delivered (30d) — in the Parts tracker since D75; always starts folded
  showTracker: storedTrackerOpen(),   // D75: the Parts tracker strip — collapsed by default, remembered per session
  trackerOpen: new Set(),         // D75: the W-numbers whose tracker group is unfolded — this page load only
  showActivity: storedActivityOpen(), // D78: the Activity tape — collapsed by default, remembered per session
  showStock: storedStockOpen(),       // D127: the Parts tab's Shop stock fold — collapsed by default, remembered per session
  // D69: the 📋 sheet card on a work order — expanded while PENDING, folded once
  // DONE / SKIPPED. A tap flips it for this page view; key → true (open) / false.
  sheetCard: new Map(),
  historyExpanded: false,         // D70: the unit page's Service history — first 5, "Show all N" for the session
  kanFolded: storedKanFolds(),    // D102: "board:stage" keys of the columns folded to a deck — per device
};

/**
 * D102 — one kanban column, shared by Service, Leads and Parts. The head is a
 * button: tap it and the column folds to a DECK — the top card stays face-up
 * (the columns sort oldest-first, so that is the one to act on), the rest hide
 * behind two or three fanned edges and a "+N" so a 3-deep deck reads smaller
 * than a 12-deep one. The count pill in the head never changes. Tap the head
 * or the deck to open it again. `key` = "board:stage"; `id` is the column's
 * DOM id (the pipeline widget and the lead chips scroll to it).
 */
const KAN_DECK_MAX = 3;
function kanColumn({ key, id, cls, label, count, cards, empty }) {
  const folded = ui.kanFolded.has(key);
  const under = Math.max(0, cards.length - 1);
  const deck = folded && under > 0
    ? html`<div class="kan-deck" data-kan-fold="${key}" aria-hidden="true">${raw('<i></i>'.repeat(Math.min(under, KAN_DECK_MAX)))}<span class="kan-more">+${under}</span></div>`
    : '';
  // T-19: `id` carries a snapshot stage (service.js adds a column for any stage it sees) — escaped like every snapshot string.
  return html`<section class="kan-col${cls ? ' ' + cls : ''}${folded ? ' folded' : ''}" id="${id}">
    <button type="button" class="kan-head" data-kan-fold="${key}" aria-expanded="${folded ? 'false' : 'true'}" title="${folded ? 'Show every card' : 'Fold the column to a deck'}"><span>${label}</span><span class="c">${count}</span></button>
    <div class="kan-body">${cards.length ? raw(cards.join('')) : raw(`<div class="kan-empty">${empty || 'nothing here'}</div>`)}</div>${raw(deck)}
  </section>`;
}

/* ---- uploads in flight (S2) --------------------------------------------
 * A file a tech picked, resized, and is trying to send. Module scope so it
 * survives render(), which rewrites the whole view on every state change.
 *
 * DELIBERATELY NOT PERSISTED. No localStorage of blobs, no IndexedDB queue, no
 * service-worker background sync — the work order rules all three out and it is
 * the right call: a queue that survives the page is a promise to deliver, and
 * this app cannot keep that promise from a warehouse with one bar. So the copy
 * says exactly what is true — "leaving this page discards it" — and a failed
 * send stays one tap from a retry for as long as the tech is looking at it.
 *
 *   uploads  localId -> { localId, record, kind, name, mime, blob, thumb, state, error }
 *            state: 'sending' | 'failed'   (a success deletes the entry — the
 *            stored doc_attach event becomes the row from then on)
 *   thumbs   docId -> data: URL, for images sent THIS session. The snapshot
 *            carries no thumbnails and never will; this is only so the row a
 *            tech just created shows the photo he just took.
 */
const uploads = new Map();
const thumbs = new Map();

/* ---- the map (D52) -------------------------------------------------------
 * Module scope, because render() rewrites the view's innerHTML on every change
 * and none of this comes from the snapshot:
 *
 *   mapSvg      the vendored asset's source text, fetched ONCE. It is ~145 KB
 *               and identical every time; re-fetching it on every render would
 *               be the single most expensive thing this app does.
 *   mapProject  the projection built from the SVG root's data-lat0/lng0/kx/ky.
 *               Read off the file, never hardcoded — the vault regenerates the
 *               asset and the constants travel with it.
 *   mapView     the live viewBox. Pan and zoom mutate the SVG attribute
 *               directly (no re-render — a 145 KB innerHTML per pointermove is
 *               not a gesture, it is a slideshow) and park the result here so
 *               the next real render picks up where the finger left off.
 */
let mapSvg = null;
let mapSvgState = 'idle';        // 'idle' | 'loading' | 'ready' | 'error'
let mapProject = null;
let mapOuter = null;             // the whole-state viewBox — the pan/zoom clamp
let mapHome = null;              // meta.geo.default_view, projected
let mapStacks = new Map();       // D101: stack key -> stack, for the hover tip (set by each map render)
let mapView = null;
let uploadSeq = 0;
// D83: the quote composer. Drafts live in this page's memory only (no server
// draft state in v1) — keyed by lead, gone on Send or Discard. The catalog is
// fetched once per page (api.js caches it for a day by its `built` stamp).
const quoteDrafts = new Map();
let quoteCat = { state: 'idle', data: null, error: null };
const declineDrafts = new Map();   // D137: the Out of territory sheet's draft, per lead — page memory, like a quote's
// D115: the customer index + the cards this page has opened. Same lifecycle as quoteCat.
let custIdx = { state: 'idle', data: null, error: null };
let custIdxCheckedAt = 0;
const custCards = new Map();   // id → { state, data, error }
// The file chosen but not yet given a kind. Held here rather than in `ui` so a
// File object never lands in something we might one day serialise.
let pendingPick = null;

const closeSheet = () => { ui.form = null; render(); };
const sheetOpen = (kind, id = null) => !!ui.form && ui.form.kind === kind && ui.form.id === id;

/* ======================================================== 5. token + auth == */

/**
 * Token plumbing (D24): the URL is the durable carrier, localStorage the backup.
 *   ?t= present  -> save it, leave it in the address bar (bookmarks keep working)
 *   ?t= missing  -> if storage has one, put it back into the URL via replaceState
 *   neither      -> null; the caller shows the "ask Matt for your link" gate
 * Stripping it (the old behaviour) broke bookmarks of the stripped URL, and iOS
 * purges a regular site's storage, so storage-only recovery was never durable.
 */
function bootToken() {
  const url = new URL(window.location.href);
  const fromUrl = url.searchParams.get('t');
  let stored = null;
  try { stored = localStorage.getItem(TOKEN_KEY); } catch (_) { /* storage blocked */ }

  if (fromUrl) {
    if (fromUrl !== stored) { try { localStorage.setItem(TOKEN_KEY, fromUrl); } catch (_) { /* ignore */ } }
    return fromUrl;
  }
  if (stored) {
    url.searchParams.set('t', stored);
    history.replaceState(null, '', url.pathname + url.search + url.hash);
    return stored;
  }
  return null;
}

/* ================================================ 6. api (see docs/api.js) == */

// loadData / postEvent / mockVariant are imported from docs/api.js — pure, so
// tools/selftest-api.mjs can prove the mock knobs are inert in production.
const ctx = () => ({ url: window.location.href, token: bootToken(), apiBase: resolveApiBase(window.location.href, devApiOverride()) });

// Dev only: `?api=http://localhost:8788` on localhost points the page at
// `wrangler dev`. Stored like the token; resolveApiBase() ignores it off-localhost.
const API_KEY = 'wss_fleet_api';
function devApiOverride() {
  const url = new URL(window.location.href);
  const a = url.searchParams.get('api');
  try {
    if (a === '') localStorage.removeItem(API_KEY);
    else if (a) localStorage.setItem(API_KEY, a);
    return localStorage.getItem(API_KEY);
  } catch (_) { return a || null; }
}

/* ========================================================== 7. selectors == */

const units = () => (state.snapshot && state.snapshot.units) || [];
const agreements = () => (state.snapshot && state.snapshot.agreements) || [];
const serviceQueue = () => (state.snapshot && state.snapshot.service_queue) || [];
const serviceSummary = () => (state.snapshot && state.snapshot.service_summary) || null;
const dispatchRows = () => (state.snapshot && state.snapshot.dispatch) || [];
const dispatchWarnings = () => (state.snapshot && state.snapshot.dispatch_warnings) || [];
const categories = () => (state.snapshot && state.snapshot.categories) || [];
// schema 5. All four may be missing entirely (a schema-4 snapshot still on KV),
// which is what hides the Leads tab's contents rather than throwing.
const leads = () => (state.snapshot && state.snapshot.leads) || [];
const leadsSummary = () => (state.snapshot && state.snapshot.leads_summary) || null;
const scoreboard = () => (state.snapshot && state.snapshot.scoreboard) || null;
const insights = () => (state.snapshot && state.snapshot.insights) || null;
// D88: parts sales. Absent on a pre-D88 snapshot — the tab says so rather than drawing an empty board.
const partsOrders = () => (state.snapshot && Array.isArray(state.snapshot.parts_orders) ? state.snapshot.parts_orders : []);
const partsSummary = () => (state.snapshot && state.snapshot.parts_summary) || null;
const hasParts = () => !!(state.snapshot && (Array.isArray(state.snapshot.parts_orders) || state.snapshot.parts_summary));
// D127: shop stock. Absent on a pre-D127 snapshot — the button still works, the fold says "no shelf history yet".
const stockOrders = () => (state.snapshot && Array.isArray(state.snapshot.stock_orders) ? state.snapshot.stock_orders : []);
const stockRows = () => (state.snapshot && Array.isArray(state.snapshot.stock) ? state.snapshot.stock : []);
const stockSummary = () => (state.snapshot && state.snapshot.stock_summary) || null;
// D65. Absent on a pre-D65 snapshot, which reads as "no work orders" — the
// strip draws empty and the unit page still offers the button.
const workOrders = () => workOrdersOf(state.snapshot);
const woSummary = () => (state.snapshot && state.snapshot.work_order_summary) || null;
// D67 — the sheet's row library. Absent (a pre-D67 snapshot) reads as none.
// D69: the sheets themselves live on work_orders[].inspection.
const checklist = () => checklistOf(state.snapshot);
const meName = () => (state.me && state.me.name) || '';
const hasLeads = () => !!(state.snapshot && (Array.isArray(state.snapshot.leads) || state.snapshot.leads_summary));
// `snapshot.billing` is deliberately NOT read: the Billing view was retired at
// v1.6 (D39). The field stays in the contract for the engine's own consumers.

const role = () => (state.me && state.me.role) || '';
const ticketById = (id) => serviceQueue().find((t) => t.ticket === id) || null;

/** Display name: brand + model ("Factory Cat Model 34"). asset_item is an identifier, shown on the sub-line.
 *  A trailing model year ("MODEL 34 2026") is dropped from the name only — the full
 *  model string still shows in the detail card. Display rule, not a data change. */
const stripYear = (m) => String(m || '').replace(/\s+(19|20)\d{2}\s*$/, '').trim();
const unitName = (u) => [u.brand, stripYear(u.model)].filter(Boolean).join(' ') || u.asset_item || 'Unit';
/** Sub-line identifiers: "#serial · A-1042" (asset # only when present). */
const unitIds = (u) => [`#${u.serial}`, u.asset_item].filter(Boolean).join(' · ');

const unitBySerial = (s) => units().find((u) => String(u.serial) === String(s)) || null;
const pendingFor = (serial) => (serial == null ? [] : state.pending.filter((e) => e.serial != null && String(e.serial) === String(serial)));
const pendingReleases = (serial, holdId) => pendingFor(serial).filter((e) => e.action === 'release' && e.payload && e.payload.hold_id === holdId);

/* Pending writes keyed the schema-3 way (§8). Keys: `ticket` for ticket_update,
 * `dispatch_id` for the dispatch_* actions, `serial` for the older three. A
 * pending ticket_open has NO id of its own — the engine assigns the number —
 * so it is drawn as a synthetic RECEIVED card and never invents "S????". */
const pl = (e) => (e && e.payload) || {};
// D77: a pending doc_detach rides in the ticket's (and the lead's) own pending
// list, so it gets the ordinary badge + Undo — no special case.
const isDetachOn = (e, id) => e.action === 'doc_detach' && pl(e).record === id;
const pendingForTicket = (id) => (id ? state.pending.filter((e) => ((e.action === 'ticket_update' || e.action === 'ticket_labor') && pl(e).ticket === id) || isDetachOn(e, id)) : []);   // D134: + ticket_labor
const pendingForDispatch = (id) => (id ? state.pending.filter((e) => String(e.action).startsWith('dispatch_') && pl(e).dispatch_id === id) : []);
const pendingTicketOpens = () => state.pending.filter((e) => e.action === 'ticket_open');
const pendingDispatchAdds = () => state.pending.filter((e) => e.action === 'dispatch_add');
// schema 5: keyed on `lead`, and — like ticket_open — a pending lead_open has no
// number of its own until the engine assigns one.
const pendingForLead = (id) => (id ? state.pending.filter((e) =>
  ((e.action === 'lead_update' || e.action === 'lead_close' || e.action === 'quote_send') && pl(e).lead === id) || isDetachOn(e, id)) : []);
// D83: a quote the Worker already SENT, waiting for the engine to write it to the lead.
const pendingQuoteSends = (id) => state.pending.filter((e) => e.action === 'quote_send' && pl(e).lead === id && e.result && e.result.number);
const pendingLeadOpens = () => state.pending.filter((e) => e.action === 'lead_open');
// D88: keyed on `order`; a pending parts_open has no P-number until the engine runs.
const pendingForParts = (id) => (id ? state.pending.filter((e) =>
  ((e.action === 'parts_update' || e.action === 'parts_close') && pl(e).order === id) || isDetachOn(e, id)) : []);
const pendingPartsOpens = () => state.pending.filter((e) => e.action === 'parts_open');
// schema 6 / S2: keyed on `record`, which is a ticket id OR a lead id — the one
// action whose key spans both boards. Deliberately NOT folded into
// pendingForTicket: a doc_attach is not a change to the ticket, it is a
// document arriving, and it renders in the Documents group rather than in the
// "pending changes" list at the top of the record.
const pendingDocsFor = (recordId) => (recordId ? pendingDocRows(state.pending, recordId) : []);
const pendingDetachFor = (recordId) => pendingDetachIds(state.pending, recordId);
/** "removing Workorder — wo.pdf" for the pending list; the name off the filed row when we have it. */
function describeDetach(e) {
  const p = pl(e);
  const rec = /^S/.test(String(p.record || '')) ? ticketById(p.record) : leadById(leads(), p.record);
  const d = rec ? docRows(rec).find((r) => r.id === p.doc_id) : null;
  return `removing ${d ? `${d.label} — ${d.name}` : 'a document'}`;
}

/** Top-level holds rollup (v2). Derived from units when a snapshot lacks it. */
function holdsRollup() {
  const r = state.snapshot && state.snapshot.reservations;
  if (r && (Array.isArray(r.upcoming) || Array.isArray(r.expired))) {
    return { upcoming: r.upcoming || [], expired: r.expired || [] };
  }
  const out = { upcoming: [], expired: [] };
  for (const u of units()) for (const h of holdsOf(u)) {
    const row = { serial: u.serial, model: unitName(u), category: u.category, ...h };
    (holdStatus(h, todayCentral()) === 'expired' ? out.expired : out.upcoming).push(row);
  }
  return out;
}

// Readiness is an on-hand concept (D18). For units that are out — ON-RENT,
// ON-DEMO, LOANER-OUT — "[ON-RENT] [READY]" reads as a contradiction, so the
// readiness chip is not rendered and readiness is not counted. The data keeps it.
const ON_HAND = new Set(['AVAILABLE', 'RESERVED', 'IN-SHOP']);
const showsReadiness = (u) => ON_HAND.has(u.unit_state);

/**
 * D56 — the readiness clock's tone bands, in CALENDAR days.
 *
 * Same two numbers for NEEDS-PREP and DOWN on purpose: a machine in prep for a
 * fortnight and a machine down for a fortnight are the same size problem, which
 * is an unrentable asset. Matt retunes these two and nothing else.
 *
 * The AGE ITSELF is never computed here — `readiness_age_days` arrives from the
 * engine, on the engine's Central clock, like every other age in the snapshot.
 */
const AGE_AMBER = 7;
const AGE_RED = 14;
/**
 * D65 — the Parts strip's tone, in CALENDAR days on the work order's own
 * `age_days` (engine-computed). Amber once a REQUESTED line has sat 3 days
 * unordered, red at a week. Matt retunes these two, beside the two above.
 */
const PARTS_AMBER = 3;
const PARTS_RED = 7;
// D67 / D69: the Work orders strip goes amber when an OPEN work order's sheet
// has sat PENDING this many days (engine `age_days`), so a half-done sheet is
// never lost. Matt retunes it here, beside the parts numbers.
const INSPECT_AMBER = 2;
// The readiness values the Shop List is about. NEEDS-PICKUP is deliberately not
// one: it's an out-unit state and Dispatch owns its clock (D32/D38).
const SHOP_READINESS = ['NEEDS-PREP', 'DOWN'];
const showsAge = (u) => showsReadiness(u) && SHOP_READINESS.includes(u.readiness)
  && typeof u.readiness_age_days === 'number';
// "3d" · "today". Bare days — the readiness chip beside it already says what for.
const ageText = (n) => (n === 0 ? 'today' : `${n}d`);
const ageTone = (n) => (n >= AGE_RED ? ' red' : n >= AGE_AMBER ? ' amber' : '');

/**
 * Category counts — on-hand math only (D18).
 *   ready    AVAILABLE and READY   — the only thing that can go out today
 *   in prep  NEEDS-PREP, on-hand states
 *   down     DOWN, on-hand states
 *   reserved unit_state RESERVED   — its own chip, never counted available
 *   onRent   unit_state ON-RENT    — D25, shown last in the sub-line, chip blue
 *   pickup   readiness NEEDS-PICKUP — D32, appended only when > 0; still out, still on rent
 */
function countCategory(cat) {
  const us = units().filter((u) => u.category === cat);
  const onHand = us.filter(showsReadiness);
  return {
    total: us.length,
    ready: us.filter((u) => u.unit_state === 'AVAILABLE' && u.readiness === 'READY').length,
    prep: onHand.filter((u) => u.readiness === 'NEEDS-PREP').length,
    down: onHand.filter((u) => u.readiness === 'DOWN').length,
    reserved: us.filter((u) => u.unit_state === 'RESERVED').length,
    onRent: us.filter((u) => u.unit_state === 'ON-RENT').length,
    pickup: us.filter((u) => u.unit_state !== 'RETIRED' && u.readiness === 'NEEDS-PICKUP').length,
  };
}

// 🟢 ≥2 ready · 🟡 exactly 1 · 🔴 none — rendered as a CSS dot; the label carries the meaning.
function light(readyCount) {
  const k = readyCount >= 2 ? 'g' : readyCount === 1 ? 'y' : 'r';
  const label = readyCount >= 2 ? 'good availability' : readyCount === 1 ? 'one ready' : 'none ready';
  return raw(html`<span class="dot dot-${k}" role="img" aria-label="${label}"></span>`);
}
const CHEV = raw('<span class="chev" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg></span>');

/* =========================================================== 8. fragments == */

const STATE_CLASS = {
  AVAILABLE: 'ok', RESERVED: 'hold', 'ON-RENT': 'rent', 'ON-DEMO': 'out',
  'LOANER-OUT': 'out', 'IN-SHOP': 'warn', RETIRED: '',
};
const READY_CLASS = { READY: 'ok', 'NEEDS-PREP': 'warn', DOWN: 'bad', 'NEEDS-PICKUP': 'pickup' };
// D32: the customer released an out unit and it's waiting for a truck. Orange — nothing's broken.
const READY_LABEL = { 'NEEDS-PICKUP': 'Needs pick-up' };
const readyLabel = (r) => READY_LABEL[r] || r;

const chip = (text, cls) => html`<span class="chip ${cls || ''}">${text}</span>`;

function unitChips(u, opts = {}) {
  const p = pendingFor(u.serial);
  return html`<div class="chips">
    ${raw(chip(u.unit_state, STATE_CLASS[u.unit_state]))}
    ${opts.rental && u.pending_agreement != null ? raw(html`<a class="chip hold" href="${agreementHref(u.pending_agreement)}">Reserved for rental ${u.pending_agreement}</a>`) : ''}
    ${showsReadiness(u) || u.readiness === 'NEEDS-PICKUP' ? raw(chip(readyLabel(u.readiness), READY_CLASS[u.readiness])) : ''}
    ${showsAge(u) ? raw(chip(ageText(u.readiness_age_days), `age${ageTone(u.readiness_age_days)}`)) : ''}
    ${u.service_ticket ? raw(chip(`🔧 ${u.service_ticket}`, 'wrench')) : ''}
    ${p.length ? raw(chip(`⏳ ${p.length} pending`, 'pending')) : ''}
  </div>`;
}

/** D131: "Listed" — the unit is on the public website. Category list rows only. */
const isListed = (u) => !!(u && u.listing && u.listing.state === 'LISTED');
function listedChip(u) {
  return isListed(u) ? html`<span class="chip listed" title="On the website${typeof u.listing.price === 'number' ? ` at ${fmtMoney(u.listing.price)}` : ''}">Listed</span>` : '';
}

/** "📅 2" — future holds on a unit that may well be AVAILABLE today. List rows only. */
function calChip(u) {
  const n = futureHolds(u, todayCentral()).length;
  return n ? html`<span class="chip cal" title="${n} upcoming hold${n > 1 ? 's' : ''}">📅 ${n}</span>` : '';
}

const PILL = {
  current: ['now', 'HELD NOW'],
  future: ['future', null],            // label = start date
  expired: ['expired', 'EXPIRED — release or extend'],
  malformed: ['bad', '⚠ bad dates, tell Matt'],
};
function holdPill(h) {
  const st = holdStatus(h, todayCentral());
  const [cls, label] = PILL[st] || PILL.malformed;
  return html`<span class="pill pill-${cls}">${label || fmtDate(h.start)}</span>`;
}

function emptyState(title, sub) {
  return html`<div class="empty"><strong>${title}</strong>${sub || ''}</div>`;
}

/* =============================================================== 9. views == */

function viewCategories() {
  const cats = categories();
  if (!cats.length) return emptyState('No categories in this snapshot.', 'The run engine publishes them.');

  const cards = cats.map((cat) => {
    const c = countCategory(cat);
    // Each segment is one flex item ("2 on rent" never splits); the line wraps between
    // segments and the separators are drawn by CSS, so nothing can run out of the card.
    const n = (v, label, cls = '') => html`<span class="seg ${cls}"><span class="${v ? 'n' : 'zero'}">${v}</span>&nbsp;${raw(label.replace(/ /g, '&nbsp;'))}</span>`;
    return html`
      <a class="card cat-card" href="#/cat/${raw(encodeURIComponent(cat))}">
        ${light(c.ready)}
        <span class="cat-body">
          <span class="cat-name">${cat}</span>
          <span class="cat-sub">
            ${raw(n(c.ready, 'ready'))}${raw(n(c.prep, 'in prep'))}${raw(n(c.down, 'down'))}${raw(n(c.reserved, 'reserved'))}${raw(n(c.onRent, 'on rent', 'rent'))}${c.pickup ? raw(n(c.pickup, 'to pick up', 'pickup')) : ''}
          </span>
        </span>
        ${CHEV}
      </a>`;
  });

  // Landing = utilization bar (D19) + category cards (D15) + the Shop List (D56).
  // D15 is amended, not repealed: the cards still own the top of the page, and
  // the work list sits UNDER them so Kevin's read (the lights) is unchanged.
  // D65: the Parts strip sits directly under the utilization card, above the
  // cards — but folded, so the lights still read first (D15 intact; a work
  // list, not a totals block, like the D56 Shop List).
  // D69: the D67 Inspections strip retired into it — one Work orders strip.
  // D75: split in two — the work orders, then their parts grouped under them.
  // D78: the Activity tape under them (under Work orders when the tracker has
  // no card) — folded, so it never pushes the lights down more than one row.
  return html`<h1>Fleet</h1>${raw(utilBar())}${raw(partsStrip())}${raw(partsTracker())}${raw(activityStrip())}${raw(cards.join(''))}${raw(shopList())}`;
}

/**
 * The Work orders strip (D65 §3, D69 §5, trimmed by D75) — which jobs are open
 * and which sheet is still waiting.
 *
 * Collapsed it is one row: 🔧 Work orders ▸ N open · M inspection pending (the
 * engine's summary), amber when a sheet has sat PENDING INSPECT_AMBER days.
 * Expanded: the ⏳ NEW cards, then the OPEN work orders, each with its 📋 chip.
 * D75: the part lines left for the Parts tracker below — they drew the
 * W-number twice and scattered one job's boxes across four state groups.
 * No money anywhere — the snapshot carries none to draw.
 */
function partsStrip() {
  const list = workOrders();
  const opens = pendingOpens(state.pending);
  const c = woStripCounts(woSummary(), list);
  const tone = inspectTone(woSummary(), list, INSPECT_AMBER);
  const open = ui.showParts;
  const wos = openWorkOrders(list);

  const body = open ? html`
    <div class="parts-body" id="parts-body">
      ${raw(opens.map(pendingWoCard).join(''))}
      ${wos.length ? raw(html`
        <div class="parts-g">Open <span class="count">${wos.length}</span></div>
        ${raw(wos.map(woStripRow).join(''))}`) : ''}
      ${!wos.length && !opens.length ? raw('<div class="hold-empty">No open work orders. Open one from a unit page.</div>') : ''}
    </div>` : '';

  const pill = `${c.open} open${c.pending ? ` · ${c.pending} inspection${c.pending === 1 ? '' : 's'} pending` : ''}`;
  return html`
    <section class="parts card" aria-label="Work orders">
      <button type="button" class="parts-head" data-parts-toggle="1" aria-expanded="${open ? 'true' : 'false'}" aria-controls="parts-body">
        <span class="parts-t">🔧 Work orders ${open ? '▾' : '▸'}</span>
        <span class="parts-n${tone ? ' ' + tone : ''}${c.open ? '' : ' zero'}">${pill}</span>
        ${opens.length ? raw(html`<span class="parts-new">⏳ ${opens.length} new</span>`) : ''}
      </button>
      ${raw(body)}
    </section>`;
}

/**
 * The Parts tracker (D75) — every part line in the window, folded under its
 * work order. "There may be multiple parts orders for the same work order": one
 * fold per W-number keeps them together while the AP sweep moves boxes between
 * states, and keeps the list short on a phone.
 *
 * Collapsed: 📦 Parts tracker ▸ A ordered · B in transit · C requested, toned by
 * the D65 rule (a REQUESTED line on an old work order). Expanded: the Active
 * groups (≥ 1 open line, oldest work order first), then Delivered (30d) folded —
 * work orders whose boxes have all arrived. Every group starts folded; its
 * header carries the counts, so the lines only drop down when someone asks.
 * Nothing at all when there is no line in the window — the strip above says
 * enough. No money anywhere.
 */
function partsTracker() {
  const list = workOrders();
  const g = trackerGroups(list, PARTS_AMBER, PARTS_RED);
  // D79: customer parts orders on OPEN tickets ride the same strip.
  const co = customerOrders(serviceQueue());
  // D88: parts sales in flight (OPEN, ORDERED / IN-TRANSIT) ride the same strip.
  const ps = partsInFlight(partsOrders());
  // D127: shop-stock restocks (K-orders) — the band between Parts sales and Delivered (30d).
  const kr = kTrackerRows(stockOrders());
  const kc = kTrackerCounts(stockOrders());
  if (!g.active.length && !g.delivered.length && !co.active.length && !co.delivered.length && !ps.length && !kr.active.length && !kr.delivered.length) return '';
  const c = trackerCounts(list);
  const oc = orderCounts(co.active);
  const pc = inFlightCounts(ps);
  // D125: a final list with REQUESTED lines is Matt's to order now (red); lines on a sheet still open are a hold (amber).
  // D127: a REQUESTED K line is always "to order" — a restock has no sheet to wait on.
  const tone = (c.toOrder || kc.toOrder) ? 'red' : c.inspecting ? 'amber' : requestedTone(list, PARTS_AMBER, PARTS_RED);
  const open = ui.showTracker;
  const segs = [[c.ordered + oc.ordered + pc.ordered + kc.ordered, 'ordered'], [c.inTransit + oc.inTransit + pc.inTransit + kc.inTransit, 'in transit'], [c.toOrder + kc.toOrder, 'to order'], [c.inspecting, 'still inspecting']]
    .filter(([n]) => n).map(([n, w]) => `${n} ${w}`);
  const pill = segs.length ? segs.join(' · ') : 'nothing open';
  const nDelivered = g.delivered.length + co.delivered.length + kr.delivered.length;

  const body = open ? html`
    <div class="parts-body" id="tracker-body">
      ${raw(g.active.map((x) => trackerGroup(x, false)).join(''))}${co.active.length ? raw(html`
        <div class="parts-g">Customer orders</div>
        ${raw(co.active.map((r) => orderStripRow(r, false)).join(''))}`) : ''}${ps.length ? raw(html`
        <div class="parts-g">Parts sales</div>
        ${raw(ps.map(partsSaleRow).join(''))}`) : ''}${kr.active.length ? raw(html`
        <div class="parts-g">Stock orders</div>
        ${raw(kr.active.map(kBandRow).join(''))}`) : ''}
      ${nDelivered ? raw(html`
        <button type="button" class="parts-sub" data-parts-delivered-toggle="1" aria-expanded="${ui.showPartsDelivered ? 'true' : 'false'}">
          Delivered (30d) <span class="count">${nDelivered}</span> ${ui.showPartsDelivered ? '▾' : '▸'}</button>
        ${ui.showPartsDelivered ? raw(g.delivered.map((x) => trackerGroup(x, true)).join('') + co.delivered.map((r) => orderStripRow(r, true)).join('') + kr.delivered.map(kDeliveredRow).join('')) : ''}`) : ''}
    </div>` : '';

  return html`
    <section class="parts card" aria-label="Parts tracker">
      <button type="button" class="parts-head" data-tracker-toggle="1" aria-expanded="${open ? 'true' : 'false'}" aria-controls="tracker-body">
        <span class="parts-t">📦 Parts tracker ${open ? '▾' : '▸'}</span>
        <span class="parts-n${tone ? ' ' + tone : ''}${segs.length ? '' : ' zero'}">${pill}</span>
      </button>
      ${raw(body)}
    </section>`;
}

/**
 * The Activity tape (D78) — "what's happened on the tracker lately, and who
 * did it", one line each, the person as a coloured pill. The engine joins the
 * Worker's stamp {ts, actor} to its own one-line detail and ships `activity[]`;
 * we draw it verbatim. Your own unapplied taps ride on top of Today as ⏳ rows,
 * from the same `pending` that drives every other ⏳ badge — until the engine
 * applies one and its real line (same evt) replaces it.
 *
 * Collapsed, the head IS the newest line, so the folded strip is useful on its
 * own. Always drawn, even empty ("nothing yet") and even on a pre-D78 snapshot
 * with no key — it is the door, and an empty tape is a fact.
 *
 * D54: NO COUNTS. Not in the head, not per person, not per day. A name is a
 * pill beside what they did, never a number beside a name.
 */
function activityStrip() {
  const snap = state.snapshot || {};
  const filed = Array.isArray(snap.activity) ? snap.activity : [];
  const mine = pendingActivityRows(state.pending, state.me, filed);
  const groups = activityGroups(filed, new Date(), mine);
  const newest = groups.length ? groups[0].rows[0] : null;
  const units = snap.units || [];
  const open = ui.showActivity;

  const body = open ? html`
    <div class="parts-body" id="activity-body">
      ${groups.length ? raw(groups.map((g) => html`
        <div class="parts-g act-day">${g.label}</div>
        ${raw(g.rows.map((r) => activityRow(r, units)).join(''))}`).join(''))
        : raw('<div class="hold-empty">Nothing on the tape yet.</div>')}
    </div>` : '';

  return html`
    <section class="activity card" aria-label="Activity">
      <button type="button" class="parts-head act-head" data-activity-toggle="1" aria-expanded="${open ? 'true' : 'false'}" aria-controls="activity-body">
        <span class="parts-t act-t">📣 Activity ${open ? '▾' : '▸'}</span>
        ${newest ? raw(html`<span class="act-last">${raw(actorPill(newest.actor))}<span class="act-time">${activityTime(newest.ts)}</span><span class="act-text">· ${newest.pending ? '⏳ ' : ''}${newest.text || ''}</span></span>`)
          : raw('<span class="parts-n zero">nothing yet</span>')}
      </button>
      ${raw(body)}
    </section>`;
}

const actorPill = (name) => html`<span class="pill-actor h-${actorHue(name)}">${actorLabel(name)}</span>`;

/** One tape line: pill · h:mm · text. The whole row is the link when the record routes. */
function activityRow(r, units) {
  const href = activityRoute(r.record, units);
  const inner = html`${raw(actorPill(r.actor))}<span class="act-time">${activityTime(r.ts)}</span><span class="act-text">${r.pending ? '⏳ ' : ''}${r.text || ''}</span>`;
  const cls = `act-row${r.pending ? ' pending' : ''}`;
  return href ? html`<a class="${cls}" href="${raw(href)}">${raw(inner)}</a>` : html`<div class="${cls}">${raw(inner)}</div>`;
}

/**
 * One work order's fold in the tracker. The header toggles (role=button — a
 * real <button> can't legally hold the PO link); the PO number itself is a link
 * to the work order, and the click handler lets a tap on it through untouched.
 */
function trackerGroup({ wo, lines, counts, worstTone, newestDelivered }, deliveredBand) {
  const u = unitBySerial(wo.serial);
  const asset = wo.asset_item || (u && u.asset_item) || `#${wo.serial}`;
  const open = ui.trackerOpen.has(wo.id);
  const tally = [[counts.requested, 'requested'], [counts.ordered, 'ordered'], [counts.inTransit, 'in transit'], [counts.delivered, 'delivered']]
    .filter(([n]) => n).map(([n, w]) => `${n} ${w}`).join(' · ');
  // D125: the hold/order answer on the fold head — Matt reads it without opening the lines.
  const listChip = (!deliveredBand && counts.requested) ? (listFinal(wo) ? chip('to order', 'bad') : chip('still inspecting', 'warn')) : '';
  const right = listChip + (deliveredBand
    ? (newestDelivered ? chip(`delivered ${fmtDate(newestDelivered)}`, 'ok') : '')
    : (wo.status !== 'CLOSED' && typeof wo.age_days === 'number' ? chip(ageText(wo.age_days), `age${worstTone ? ' ' + worstTone : ''}`) : ''));
  return html`
    <div class="ptrk">
      <div class="ptrk-head" role="button" tabindex="0" data-tracker-wo="${wo.id}" aria-expanded="${open ? 'true' : 'false'}">
        <span class="ptrk-chev">${open ? '▾' : '▸'}</span>
        <a class="prow-po" href="#/wo/${raw(enc(wo.id))}">PO <strong>${wo.id}</strong></a>
        <span class="ptrk-asset">${asset}</span>
        <span class="ptrk-counts">${tally}</span>
        ${raw(right)}
      </div>
      ${open ? raw(html`<div class="ptrk-lines">${raw(lines.map((part) => trackerLine({ wo, part })).join(''))}</div>`) : ''}
    </div>`;
}

/**
 * One part line inside a tracker group — partStripRow without the W-number and
 * asset chips (the group header said both) and without the per-line age (the
 * header carries it). The state chip comes back per line, since the state
 * groups are gone; the D66 carrier + tracking chip is unchanged.
 */
const TRACKER_STATE_CLS = { REQUESTED: 'warn', ORDERED: 'hold', 'IN-TRANSIT': 'rent' };
function trackerLine({ wo, part }) {
  return html`
    <div class="prow">
      <a class="prow-main" href="#/wo/${raw(enc(wo.id))}">
        <span class="prow-part">🔩 <span class="unit-serial">${part.part_number || '—'}</span> × ${part.qty ?? 1}</span>
        ${part.description ? raw(html`<span class="prow-desc">${part.description}</span>`) : ''}
      </a>
      <div class="chips">
        ${part.state !== 'DELIVERED' ? raw(chip((PART_STATE_LABEL[part.state] || part.state).toLowerCase(), TRACKER_STATE_CLS[part.state] || '')) : ''}
        ${isDamage(part) ? raw(chip('💥', 'dmg')) : ''}
        ${raw(partTrailChips(part))}
        ${part.delivered ? raw(chip(`delivered ${fmtDate(part.delivered)}`, 'ok')) : ''}
        ${wo.ticket ? raw(html`<a class="chip wrench" href="#/ticket/${raw(enc(wo.ticket))}">🔧 ${wo.ticket}</a>`) : ''}
      </div>
    </div>`;
}

/**
 * D79 — one customer parts order in the tracker: PO S1030 · customer · vendor ·
 * ref · tracking ↗ · state · age (the engine's `age_in_stage_days`). In the
 * Delivered (30d) fold the age gives way to "delivered <date>". The S-number
 * IS the PO the vendor sees, as the W-number is for a fleet job. No money.
 */
const ORDER_STATE_CLS = { ORDERED: 'hold', 'IN-TRANSIT': 'rent', DELIVERED: 'ok' };
const orderStateChip = (o) => chip((PART_STATE_LABEL[o.state] || o.state || '—').toLowerCase(), ORDER_STATE_CLS[o.state] || '');
function orderStripRow({ ticket: t, order: o }, deliveredBand) {
  const href = `#/ticket/${enc(t.ticket)}`;
  return html`
    <div class="prow">
      <a class="prow-main" href="${raw(href)}">
        <span class="prow-po">PO <strong>${t.ticket}</strong></span>
        ${t.equipment ? raw(html`<span class="prow-desc">${t.equipment}</span>`) : ''}
      </a>
      <div class="chips">
        <a class="chip asset" href="${raw(href)}">${t.customer || '—'}</a>
        ${o.vendor ? raw(chip(VENDOR_LABEL[o.vendor] || o.vendor, 'rig')) : ''}
        ${o.vendor_ref ? raw(chip(o.vendor_ref, 'cal')) : ''}
        ${raw(trackingChip(o))}
        ${deliveredBand ? '' : raw(orderStateChip(o))}
        ${deliveredBand
          ? (o.delivered ? raw(chip(`delivered ${fmtDate(o.delivered)}`, 'ok')) : '')
          : (typeof t.age_in_stage_days === 'number' ? raw(chip(ageText(t.age_in_stage_days), 'age')) : '')}
      </div>
    </div>`;
}

/**
 * D88 — one parts sale in the tracker: PO P1001 · customer · ordered <date> ·
 * vendor · carrier tracking. The P-number is the vendor PO. Tap → the order.
 * No money, ever — the tracker is a list of boxes, not of sales.
 */
function partsSaleRow(o) {
  const href = partsHref(o.order);
  return html`
    <div class="prow">
      <a class="prow-main" href="${raw(href)}">
        <span class="prow-po">PO <strong>${o.order}</strong></span>
        <span class="prow-desc">${o.customer || '—'}</span>
      </a>
      <div class="chips">
        ${o.ordered ? raw(chip(`ordered ${fmtDate(o.ordered)}`, 'cal')) : ''}
        ${o.vendor ? raw(chip(VENDOR_LABEL[o.vendor] || o.vendor, 'rig')) : ''}
        ${raw(trackingChip(latestShipment(o) || o))}
        ${raw(boxesChip(o))}
        ${raw(chip((P_STAGE_LABEL[o.stage] || o.stage).toLowerCase(), o.stage === 'IN-TRANSIT' ? 'rent' : 'hold'))}
      </div>
    </div>`;
}

/**
 * D127 — one shop-stock restock in the tracker: PO K1001 · shop stock · 2 lines ·
 * to order / ordered <date> · vendor · carrier tracking. The K-number is the
 * vendor PO. Tap → the order. No money, ever.
 */
function kBandRow(k) {
  const href = stockHref(k.id);
  const ls = kParts(k).filter((l) => l.state !== 'CANCELLED');
  const toOrder = ls.filter((l) => l.state === 'REQUESTED').length;
  const on = kOrderedOn(k);
  const trk = kTrackingLine(k);
  return html`
    <div class="prow">
      <a class="prow-main" href="${raw(href)}">
        <span class="prow-po">PO <strong>${k.id}</strong></span>
        <span class="prow-desc">shop stock · ${ls.length} line${ls.length === 1 ? '' : 's'}</span>
      </a>
      <div class="chips">
        ${toOrder ? raw(chip(`${toOrder} to order`, 'bad')) : ''}
        ${on ? raw(chip(`ordered ${fmtDate(on)}`, 'cal')) : ''}
        ${raw(kVendors(k).map((v) => chip(VENDOR_LABEL[v] || v, 'rig')).join(''))}
        ${trk ? raw(trackingChip(trk)) : ''}
        ${typeof k.age_days === 'number' ? raw(chip(ageText(k.age_days), 'age')) : ''}
      </div>
    </div>`;
}
/** D127 — a restock whose boxes landed, in Delivered (30d): PO K1001 · N on the shelf · delivered <date>. */
function kDeliveredRow({ k, newest }) {
  const n = kParts(k).filter((l) => l.state === 'DELIVERED').length;
  return html`
    <div class="prow">
      <a class="prow-main" href="${raw(stockHref(k.id))}">
        <span class="prow-po">PO <strong>${k.id}</strong></span>
        <span class="prow-desc">shop stock · ${n} line${n === 1 ? '' : 's'} on the shelf</span>
      </a>
      <div class="chips">${newest ? raw(chip(`delivered ${fmtDate(newest)}`, 'ok')) : ''}${k.status === 'CLOSED' ? raw(chip('closed', 'ok')) : ''}</div>
    </div>`;
}

/**
 * D79 — the order block on ticket detail, directly under the stage chip row,
 * only when `order` is non-null: state, vendor · ref · ordered, the carrier
 * link (only when the engine named a carrier), the note. Never a cost. While
 * the ticket sits in WAITING-ON-PARTS, "Edit order" opens the same three
 * fields and posts them without a stage.
 */
function orderBlock(t) {
  const o = orderOf(t);
  if (!o) return '';
  const line2 = [o.vendor ? (VENDOR_LABEL[o.vendor] || o.vendor) : null, o.vendor_ref ? `ref ${o.vendor_ref}` : null,
    o.ordered ? `ordered ${fmtDate(o.ordered)}` : null].filter(Boolean).join(' · ');
  const editable = t.status === 'OPEN' && t.stage === 'WAITING-ON-PARTS';
  const editing = editable && ui.form && ui.form.kind === 'order' && ui.form.id === t.ticket;
  const trail = trackingChip(o) + (o.state === 'DELIVERED' && o.delivered ? chip(`delivered ${fmtDate(o.delivered)}`, 'ok') : '');
  return html`
    <section class="card order-block" aria-label="Parts order">
      <div class="order-h">
        <span class="order-t">🔩 Parts order · PO <strong class="unit-serial">${t.ticket}</strong></span>
        ${raw(orderStateChip(o))}
      </div>
      ${line2 ? raw(html`<div class="order-l">${line2}</div>`) : ''}
      ${trail ? raw(html`<div class="chips">${raw(trail)}</div>`) : ''}
      ${o.note ? raw(html`<div class="order-note">${o.note}</div>`) : ''}
      ${editable && !editing ? raw(html`<button type="button" class="linkish" data-sheet="order" data-id="${t.ticket}">Edit order</button>`) : ''}
      ${editing ? raw(html`
        <form class="write sheet" data-action="ticket_update" data-id="${t.ticket}" data-mode="order">
          ${raw(orderFields(o))}
          ${raw(sheetButtons('Save the order'))}
        </form>`) : ''}
    </section>`;
}

/** Vendor · Vendor ref · Note — the WAITING-ON-PARTS sheet and Edit order share them. The note posts as `order_note`. */
function orderFields(o) {
  const cur = o && o.vendor ? o.vendor : '';
  const vopt = (v) => html`<option value="${v}"${v === cur ? raw(' selected') : ''}>${VENDOR_LABEL[v] || v}</option>`;
  return html`
    <label for="of-vendor">Vendor</label>
    <select id="of-vendor" name="vendor"><option value=""${cur ? '' : raw(' selected')}>— optional —</option>${raw(ORDER_VENDORS.map(vopt).join(''))}</select>
    <label for="of-ref">Vendor ref</label>
    <input id="of-ref" name="vendor_ref" maxlength="40" autocomplete="off" placeholder="order / confirmation #" value="${o && o.vendor_ref ? o.vendor_ref : ''}">
    <label for="of-note">Note (optional)</label>
    <textarea id="of-note" name="order_note" maxlength="140" placeholder="what's on order">${o && o.note ? o.note : ''}</textarea>`;
}

/** One OPEN work order in the strip (D69): PO · purpose · the 📋 chip · parts open · age. */
function woStripRow(wo) {
  const u = unitBySerial(wo.serial);
  const asset = wo.asset_item || (u && u.asset_item) || `#${wo.serial}`;
  const b = blockOf(wo);
  const stale = b.status === 'PENDING' && typeof wo.age_days === 'number' && wo.age_days >= INSPECT_AMBER;
  return html`
    <div class="prow">
      <a class="prow-main" href="#/wo/${raw(enc(wo.id))}">
        <span class="prow-po">PO <strong>${wo.id}</strong></span>
        <span class="prow-part">${PURPOSE_LABEL[wo.purpose] || wo.purpose || '—'}</span>
        <span class="prow-desc">opened by ${wo.opened_by || '—'}${wo.opened ? ` · ${fmtDate(wo.opened)}` : ''}${typeof wo.parts_open === 'number' ? ` · ${wo.parts_open} part${wo.parts_open === 1 ? '' : 's'} open` : ''}</span>
      </a>
      <div class="chips">
        <a class="chip asset" href="#/unit/${raw(enc(wo.serial))}">${asset}</a>
        ${raw(chip(`📋 ${sheetChipText(b)}`, `insp ${stale ? 'amber' : sheetChipTone(b)}`))}
        ${damageOf(wo) ? raw(chip('💥', 'dmg')) : ''}
        ${typeof wo.age_days === 'number' ? raw(chip(ageText(wo.age_days), `age${stale ? ' amber' : ''}`)) : ''}
        ${wo.ticket ? raw(html`<a class="chip wrench" href="#/ticket/${raw(enc(wo.ticket))}">🔧 ${wo.ticket}</a>`) : ''}
      </div>
    </div>`;
}

/**
 * The order trail — ordered · vendor · tracking. D68: a stock line never had
 * one, so it draws the "stock" chip and a dash for the trail, and never a
 * carrier link, whatever the row happens to carry.
 */
function partTrailChips(part, withRef = false) {
  if (isStockLine(part)) return chip('stock', 'stock') + chip('ordered — · vendor — · tracking —', 'cal nopo');
  return [
    part.ordered ? chip(`ordered ${fmtDate(part.ordered)}`, 'cal') : '',
    part.vendor ? chip(VENDOR_LABEL[part.vendor] || part.vendor, 'rig') : '',
    withRef && part.vendor_ref ? chip(part.vendor_ref, 'cal') : '',
    trackingChip(part),
  ].join('');
}

/** Tracking: a carrier link only when the engine named the carrier; else plain text. */
function trackingChip(part) {
  if (!part.tracking) return '';
  const url = trackingUrl(part.carrier, part.tracking);
  return url
    ? html`<a class="chip track" href="${url}" target="_blank" rel="noopener noreferrer">${part.carrier} ${part.tracking} ↗</a>`
    : html`<span class="chip track">${part.tracking}</span>`;
}

/** A pending OPEN: no W-number yet, so none is shown (§2). Keyed on the serial — and its page is too (D69). */
function pendingWoCard(e) {
  const p = pl(e);
  const u = unitBySerial(e.serial);
  const n = Array.isArray(p.parts) ? p.parts.length : 0;
  return html`
    <div class="prow pending-card">
      <a class="prow-main" href="#/wo/new/${raw(enc(e.serial))}">⏳ NEW — ${(u && u.asset_item) || `#${e.serial}`} — ${PURPOSE_LABEL[p.purpose] || 'work order'}${n ? ` — ${n} part${n === 1 ? '' : 's'}` : ''} — 📋 sheet waiting · numbered at the next run</a>
      <div class="kan-foot"><span class="kan-pend">by ${e.actor || 'someone'}</span></div>
      ${raw(undoControl(e))}
    </div>`;
}

/**
 * "In the shop" (D56) — every on-hand machine that isn't rentable, and how long
 * it hasn't been.
 *
 * The mechanism: readiness was a flag with no clock. A unit flipped to
 * NEEDS-PREP the day it came home and the board looked identical on day 1 and
 * day 19 — the only way to notice a stalled prep was to open nine categories
 * and remember last week. The category sub-line says "3 in prep"; it never says
 * which three or since when, and D20's percentage is not something anyone can
 * act on. This is the list.
 *
 * Scope is on-hand only (D18): an out unit's readiness isn't a concept, and
 * NEEDS-PICKUP belongs to Dispatch. Prep before down — Matt's ruling, and the
 * shorter path back to a rentable machine. Oldest first inside each group (D50).
 * No group headers: the readiness chip on the row is the group marker, and a
 * group with nothing in it is simply absent.
 *
 * D54 holds: this surfaces machines, never people. There is no "who let it sit".
 */
function shopList() {
  const rank = { 'NEEDS-PREP': 0, DOWN: 1 };
  const rows = units()
    .filter((u) => showsReadiness(u) && SHOP_READINESS.includes(u.readiness))
    // Oldest first, nulls last (an unstamped unit has no claim on the top of the
    // list), serial as the tiebreak so the order never shuffles between runs.
    .sort((a, b) => rank[a.readiness] - rank[b.readiness]
      || (b.readiness_age_days ?? -1) - (a.readiness_age_days ?? -1)
      || String(a.serial).localeCompare(String(b.serial)))
    .map((u) => html`
      <a class="card unit-row" href="#/unit/${raw(encodeURIComponent(u.serial))}">
        <span class="unit-main">
          <span class="unit-title">${unitName(u)}</span>
          <span class="unit-loc"><span class="unit-serial">${unitIds(u)}</span> · ${u.category || '—'}</span>
          ${raw(unitChips(u))}
          ${u.readiness_note ? raw(html`<span class="unit-note">${u.readiness_note}</span>`) : ''}
        </span>
        ${CHEV}
      </a>`);

  return html`<section class="shop-list"><h2>In the shop</h2>
    ${rows.length ? raw(rows.join('')) : raw(html`<div class="quiet">Nothing in prep, nothing down.</div>`)}
  </section>`;
}

/** Fleet-utilization bar (D19). The word label is mandatory: two bands are red. */
/**
 * Fleet utilization: one card, two bars (D19 units + D44 dollars).
 *
 * The same fleet measured two ways, because they answer different questions —
 * how many machines are out, and how much of the money in the yard is earning.
 * A few expensive riders out on rent can put the dollar bar a band above the
 * unit bar, which is the point of showing both.
 *
 * The band colour lives on each bar, not the card: the two can legitimately
 * disagree.
 */
function utilBar() {
  // Schema 4 hands us the percentages already computed and ships no costs at
  // all; schema 3 gets computed here. utilizationFrom() picks (D45).
  const u = utilizationFrom(state.snapshot);
  if (u.units.pct == null && u.dollars.pct == null) return '';

  const bar = (caption, m, subline) => (m.pct == null ? '' : html`
    <div class="util-bar util-${m.color}" aria-label="${caption} — ${m.pct}% ${m.label}">
      <div class="util-row">
        <span class="util-cap">${caption}</span>
        <span class="util-v"><strong>${m.pct}%</strong><span class="util-l">${m.label}</span></span>
      </div>
      <div class="util-track"><div class="util-fill" style="width:${m.pct}%"></div></div>
      ${subline ? raw(html`<div class="util-s">${raw(subline)}</div>`) : ''}
    </div>`);

  // The dollar bar's sub-line names what the percentage is OF, and carries no
  // number of its own (D46) — schema 4 ships no amounts and on schema 3 we
  // decline to show the ones we could still add up (D45). A percentage is all
  // the money anybody reads on this site.
  const n = u.dollars.excluded;
  const unitsSub = u.units.onRent != null && u.units.total != null
    ? html`${u.units.onRent} of ${u.units.total} rental units on rent` : '';
  return html`
    <section class="util" aria-label="Fleet utilization">
      <div class="util-t">Fleet utilization</div>
      ${raw(bar('Units', u.units, unitsSub))}
      ${raw(bar('Dollars', u.dollars, 'Fleet value on rent'))}
      ${n ? raw(html`<div class="util-fn">${n} unit${n === 1 ? '' : 's'} without a cost excluded</div>`) : ''}
    </section>`;
}

function viewCategory(cat) {
  const us = units().filter((u) => u.category === cat);
  const c = countCategory(cat);

  // Sort so what's rentable today floats to the top.
  const rank = { AVAILABLE: 0, RESERVED: 1, 'IN-SHOP': 2, 'ON-DEMO': 3, 'ON-RENT': 4, 'LOANER-OUT': 5, RETIRED: 6 };
  us.sort((a, b) => (rank[a.unit_state] ?? 9) - (rank[b.unit_state] ?? 9)
    || String(a.serial).localeCompare(String(b.serial)));

  const rows = us.map((u) => {
    // No job_site means it hasn't left the yard. A current hold names who it's held for.
    // D33: an out unit's customer (agreement / loaner placement) leads the location.
    const cur = currentHold(u, todayCentral());
    const loc = u.job_site || (cur && cur.customer ? `held for ${cur.customer}` : 'shop');
    const where = u.customer
      ? html`<span class="cust">${u.customer}</span>${u.job_site ? raw(html` · ${u.job_site}`) : ''}`
      : html`${loc}`;
    return html`
      <a class="card unit-row" href="#/unit/${raw(encodeURIComponent(u.serial))}">
        <span class="unit-main">
          <span class="unit-title">${unitName(u)}</span>
          <span class="unit-loc"><span class="unit-serial">${unitIds(u)}</span> · ${raw(where)}</span>
          ${raw(unitChips(u).replace('</div>', calChip(u) + listedChip(u) + '</div>'))}
        </span>
        ${CHEV}
      </a>`;
  });

  return html`
    <a class="crumb" href="#/">‹ Fleet</a>
    <h1>${light(c.ready)}${cat}</h1>
    <div class="sub">${c.ready} ready · ${c.prep} in prep · ${c.down} down · ${c.reserved} reserved · <span class="rent">${c.onRent} on rent</span>${c.pickup ? raw(html` · <span class="pickup">${c.pickup} to pick up</span>`) : ''}</div>
    ${us.length ? raw(rows.join('')) : raw(emptyState('No units in this category.'))}`;
}

function kvRow(label, value, cls) {
  const empty = value === '' || value == null;
  return html`<div class="kv-row"><dt>${label}</dt>
    <dd class="${cls || ''}${empty ? ' muted' : ''}">${empty ? '—' : value}</dd></div>`;
}

/** rate_card rows (D17): null/missing renders as a muted "—", never blank. */
const rateRow = (label, v, suffix = '') => kvRow(label, typeof v === 'number' ? fmtMoney(v) + suffix : '', 'num');

function viewUnit(serial) {
  const u = unitBySerial(serial);
  if (!u) return html`<a class="crumb" href="#/">‹ Fleet</a>${raw(emptyState('Unit not found.', 'It may have left the snapshot.'))}`;

  const ag = u.agreement != null ? agreements().find((a) => a.agreement === u.agreement) : null;
  const rc = u.rate_card || {};
  const p = pendingFor(u.serial);

  const pendingLine = (e) => html`<div class="pend-row">
    ${e.action === 'reserve'
      ? raw(html`<span>⏳ hold pending — ${e.payload && e.payload.customer ? e.payload.customer + ', ' : ''}${fmtRange(e.payload && e.payload.start, e.payload && (e.payload.end || e.payload.until))} by ${e.actor || 'someone'}</span>`)
      : e.action === 'work_order'
        ? raw(html`<span>${describeWoEvent(e, rowLabel)} by ${e.actor || 'someone'}</span>`)
        : e.action === 'unit_listing'
          ? raw(html`<span>⏳ ${listingPendingText(e)} by ${e.actor || 'someone'}</span>`)
          : raw(html`<span>${e.action} by ${e.actor || 'someone'}</span>`)}
    ${raw(undoControl(e))}
  </div>`;
  const pendingBlock = p.length ? html`
    <div class="note">
      <strong>⏳ ${p.length} pending change${p.length > 1 ? 's' : ''}</strong>
      ${raw(p.map(pendingLine).join(''))}
      ${state.explainedPending ? '' : raw('<div style="margin-top:6px">Applies at the next run — the board still shows the current truth.</div>')}
    </div>` : '';
  if (p.length) state.explainedPending = true;

  const loanerPlacement = u.unit_state === 'LOANER-OUT' && u.agreement != null && !ag;

  return html`
    <a class="crumb" href="#/cat/${raw(encodeURIComponent(u.category || ''))}">‹ ${u.category || 'Fleet'}</a>
    ${raw(msgBlock())}
    <div class="detail-head">
      <div class="h">${unitName(u)}</div>
      <div class="s"><span class="unit-serial">${unitIds(u)}</span> · ${u.category || '—'}</div>
      ${/* D67: the meter, now that a DONE sheet writes it back (D69: the sheet on the work order). */
        typeof u.hours === 'number' ? raw(html`<div class="s hours-line">${fmtReading(u.hours)} h${u.hours_as_of ? ` · as of ${fmtMD(u.hours_as_of)}` : ''}</div>`) : ''}
      ${raw(unitChips(u, { rental: true }))}
    </div>
    ${raw(pendingBlock)}
    ${u.readiness_note ? raw(html`<div class="note"><strong>Readiness note</strong>${u.readiness_note}</div>`) : ''}

    <h2>Unit</h2>
    <div class="card"><dl class="kv">
      ${raw(kvRow('Brand / model', [u.brand, u.model].filter(Boolean).join(' ')))}
      ${raw(kvRow('Asset #', u.asset_item))}
      ${raw(kvRow('Serial', u.serial))}
      ${raw(kvRow('Description', u.description))}
      ${raw(kvRow('Status', u.status))}
      ${/* D56: the clock, for the two readiness values it means something for.
            A READY age is a brag, not a task, and an out unit has no readiness
            to age — both omit the row entirely rather than print a dash. */
        showsReadiness(u) && SHOP_READINESS.includes(u.readiness)
        ? raw(kvRow('Readiness since', u.readiness_since
          ? fmtDateFull(u.readiness_since)
            + (typeof u.readiness_age_days === 'number' ? ` · ${ageText(u.readiness_age_days)}` : '')
          : ''))
        : ''}
      ${raw(kvRow('Hours', typeof u.hours === 'number'
        ? `${u.hours.toLocaleString('en-US')}${u.hours_as_of ? ` · as of ${fmtDateFull(u.hours_as_of)}` : ''}` : '', 'num'))}
      ${raw(kvRow('In service', fmtDateFull(u.in_service)))}
      ${u.customer ? raw(kvRow('Customer', u.customer)) : ''}
      ${raw(kvRow('Location', u.job_site))}
      ${raw(kvRow('Service ticket', u.service_ticket
        ? raw(html`<a href="#/ticket/${raw(encodeURIComponent(u.service_ticket))}">🔧 ${u.service_ticket}</a>`) : ''))}
    </dl></div>

    ${raw(websiteGroup(u))}

    ${raw(unitMoves(u))}

    ${raw(serviceHistory(u))}

    <h2>Money</h2>
    <div class="card"><dl class="kv">
      ${raw(kvRow('Ask', fmtMoney(u.ask), 'num'))}
      ${raw(rateRow('Rate — full day', rc.full_day))}
      ${raw(rateRow('Rate — weekend', rc.weekend))}
      ${raw(rateRow('Rate — weekly', rc.weekly))}
      ${raw(rateRow('Rate — monthly', rc.monthly))}
      <div class="kv-sub">Long-term (signed commitment)</div>
      ${raw(rateRow('6-month', rc.long_term_6mo, ' /cycle'))}
      ${raw(rateRow('12-month', rc.long_term_12mo, ' /cycle'))}
    </dl></div>

    ${raw(holdsSection(u))}

    ${ag ? raw(html`
      <h2>Agreement</h2>
      <div class="card"><dl class="kv">
        ${raw(kvRow('Agreement', raw(html`<a href="${agreementHref(ag.agreement)}">${ag.agreement}</a>`)))}
        ${raw(kvRow('Customer', ag.customer))}
        ${raw(kvRow('Cycle', ag.cycle))}
        ${raw(kvRow('Cycle rate', fmtMoney(ag.cycle_rate), 'num'))}
        ${raw(kvRow('Cycles billed', ag.cycles_max != null ? `${ag.cycles_billed} of ${ag.cycles_max}` : ag.cycles_billed, 'num'))}
        ${raw(kvRow('Last invoiced', ag.last_invoiced_period_start
          ? `${fmtDate(ag.last_invoiced_period_start)} – ${fmtDateFull(ag.last_invoiced_period_end)}` : ''))}
        ${raw(kvRow('Last invoice', ag.last_invoice))}
        ${raw(kvRow('Next due', fmtDateFull(ag.next_due)))}
        ${raw(kvRow('Customer PO', ag.customer_po))}
      </dl></div>
      ${raw(rowAlerts(ag))}`) : ''}

    ${loanerPlacement ? raw(html`<h2>Placement</h2>
      <div class="info">Loaner out${u.customer ? raw(html` to <strong>${u.customer}</strong>`) : ''} on agreement ${u.agreement}. Loaners carry no billing row — that's expected, not a missing record.</div>`) : ''}

    ${u.unit_state === 'ON-DEMO' ? raw(html`
      <h2>Placement</h2><div class="info">Out on demo. No agreement.</div>`) : ''}

    ${raw(actionsFor(u))}`;
}

/* ---- D131: the Website group (Used-Listing-Site-Spec §4) ----------------
 * The box: Matt checks "List on website", sets the price (prefilled from the
 * listing's own price, else the unit's ask — rule 2), Save → one
 * `unit_listing`. Everyone else reads `On the website · $19,200 · View
 * listing ›` or nothing. The photos are the unit's own docs on `U-<serial>`,
 * any role, the usual rows + 📷 / 📎. A submitted box is a proposal like every
 * other write: the pending row says what it asked for until the engine runs.
 */
const WWW = 'https://www.wisconsinscrubandsweep.com';
const listingPendings = (serial) => pendingFor(serial).filter((e) => e.action === 'unit_listing');
function listingPendingText(e) {
  const p = pl(e);
  if (!p.listed) return 'take it off the website';
  return typeof p.price === 'number' ? `list on the website at ${fmtMoney(p.price)}` : 'list on the website';
}
/** Whole dollars for the price box: the listing's price, else the ask (rule 2). Never a fraction. */
function listingPrefill(u) {
  const l = u.listing || {};
  if (typeof l.price === 'number' && l.price > 0) return Math.round(l.price);
  return typeof u.ask === 'number' && u.ask > 0 ? Math.round(u.ask) : '';
}
function websiteGroup(u) {
  const l = u.listing || null;
  const listed = isListed(u);
  const pend = listingPendings(u.serial);
  const last = pend.length ? pl(pend[pend.length - 1]) : null;
  const viewLink = listed && l.url ? html` · <a class="web-go" href="${WWW}${l.url}" target="_blank" rel="noopener">View listing ›</a>` : '';
  const live = listed ? html`On the website${typeof l.price === 'number' ? ` · ${fmtMoney(l.price)}` : ''}${raw(viewLink)}` : '';
  const rid = `U-${u.serial}`;

  let box = '';
  if (role() === 'owner' && u.unit_state !== 'RETIRED') {
    const checked = last ? !!last.listed : listed;
    const price = last && typeof last.price === 'number' ? last.price : listingPrefill(u);
    box = html`
      <form class="write web-form" data-action="unit_listing" data-serial="${u.serial}">
        <label class="web-check"><input type="checkbox" name="listed" value="1"${checked ? ' checked' : ''}> List on website</label>
        <label class="web-price"><span class="sr">Price</span><span class="web-dollar" aria-hidden="true">$</span><input name="price" inputmode="numeric" pattern="[0-9]*" autocomplete="off" aria-label="Website price, whole dollars" value="${price}"></label>
        <button class="btn sm" type="submit">Save</button>
      </form>
      ${pend.length ? raw(html`<div class="web-line web-pend">⏳ ${listingPendingText(pend[pend.length - 1])} — applies at the next run</div>`) : ''}
      ${live ? raw(html`<div class="web-line">${raw(live)}</div>`) : raw(html`<div class="web-line muted">Not on the website.</div>`)}`;
  } else if (live || pend.length) {
    box = html`
      ${live ? raw(html`<div class="web-line">${raw(live)}</div>`) : ''}
      ${pend.length ? raw(html`<div class="web-line web-pend">⏳ ${listingPendingText(pend[pend.length - 1])} — applies at the next run</div>`) : ''}`;
  }
  return html`
    <h2>Website</h2>
    ${box ? raw(html`<div class="card web-card">${raw(box)}</div>`) : ''}
    ${raw(docsSection(u, rid, { head: false, note: 'These photos go on the website listing. First one is the main photo.' }))}`;
}

/**
 * D69 §3 — "Last inspection": the newest DONE sheet on any of this unit's work
 * orders (the engine scans every W-file, not just the 30-day window).
 * "RETURN · 9/25 · Zac · 41 h · 2 ⚑ · W1002" — tap → the work order. The
 * hours ride along only when they are that sheet's (hours_as_of == its done).
 */
function lastInspectionLine(u) {
  const li = u.last_inspection;
  if (!li || typeof li !== 'object' || !li.work_order) return '';
  const bits = [PURPOSE_LABEL[li.purpose] || li.purpose || '—', fmtMD(li.done) || '—', li.tech || '—'];
  if (typeof u.hours === 'number' && u.hours_as_of && u.hours_as_of === li.done) bits.push(`${fmtReading(u.hours)} h`);
  if (li.flags) bits.push(flagsText(li.flags, fixedCount(li)));   // D132: "2 ⚑ · 1 fixed" / "2 fixed"
  bits.push(li.work_order);
  return html`<a class="irow-link last-insp" href="#/wo/${raw(enc(li.work_order))}">
    <span><span class="li-t">Last inspection</span> ${bits.join(' · ')}</span>${CHEV}</a>`;
}

/**
 * The unit's truck moves (§5). A NEEDS-PICKUP unit says where its run lives so
 * a released machine is never a dead end — and says so even when the engine
 * hasn't spawned the row yet.
 */
function unitMoves(u) {
  const rows = dispatchRows().filter((r) => r.serial != null && String(r.serial) === String(u.serial));
  const live = rows.filter((r) => r.status !== 'DONE');
  const pickupLine = u.readiness === 'NEEDS-PICKUP'
    ? (live.length
      ? html`<div class="info">Waiting for a truck — <a href="#/dispatch/${raw(encodeURIComponent(live[0].id))}">on the Dispatch board</a>.</div>`
      : html`<div class="info">Released by the customer. No run on the Dispatch board yet — the next engine run adds one, or add it yourself below.</div>`)
    : '';
  if (!rows.length) return pickupLine;
  return html`
    ${raw(pickupLine)}
    <h2>Moves</h2>
    <div class="card dlist">${raw(rows.map((r) => dispatchRow(r, { compact: true })).join(''))}</div>`;
}

/**
 * D70 §3 — Service history: this machine's CLOSED work orders and CLOSED fleet
 * tickets, newest first. The OPEN ones already sit in the facts card and the
 * Actions chip. Nothing on a new machine → nothing drawn, not even a heading.
 * Hours are `hours_total` (no travel split here); no money, ever.
 */
function serviceHistory(u) {
  const rows = unitHistory(u.serial, workOrders(), serviceQueue());
  if (!rows.length) return '';
  const shown = ui.historyExpanded ? rows : rows.slice(0, HISTORY_FIRST);
  return html`
    <h2>Service history <span class="count">${rows.length}</span></h2>
    <div class="card dlist history">
      ${raw(shown.map((r) => (r.kind === 'wo' ? historyWoRow(r.wo) : historyTicketRow(r.ticket))).join(''))}
    </div>
    ${rows.length > HISTORY_FIRST && !ui.historyExpanded
      ? raw(html`<button class="linkish" type="button" data-history-all="1">Show all ${rows.length}</button>`) : ''}
    <div class="form-note">${historyCaption(woSummary(), serviceSummary())}</div>`;
}
function historyWoRow(wo) {
  const hours = typeof wo.hours_total === 'number' ? wo.hours_total : 0;
  const who = laborWho(wo);
  const nParts = Array.isArray(wo.parts) ? wo.parts.filter(Boolean).length : 0;
  const b = blockOf(wo);
  const meta = [hours ? `${fmtHours(hours)} h${who.length ? ` · ${who.join(', ')}` : ''}` : '', nParts ? `${nParts} part${nParts === 1 ? '' : 's'}` : '']
    .filter(Boolean).join(' · ');
  return html`
    <a class="drow hist-row" href="#/wo/${raw(enc(wo.id))}">
      <div class="drow-top">
        <span class="drow-what">🔧 ${wo.id}</span>
        <span class="hist-p">${PURPOSE_LABEL[wo.purpose] || wo.purpose || '—'}</span>
        <span class="hist-d">${wo.closed ? `Closed ${fmtMD(wo.closed)}` : 'Closed'}</span>
      </div>
      <div class="drow-meta">${meta}${wo.ticket ? raw(html` ${raw(chip(wo.ticket, 'asset'))}`) : ''}${b.status !== 'PENDING' ? raw(html` ${raw(chip(`📋 ${sheetChipText(b)}`, `insp ${sheetChipTone(b)}`))}`) : ''}</div>
      ${wo.note ? raw(html`<div class="drow-meta hist-note">${wo.note}</div>`) : ''}
    </a>`;
}
function historyTicketRow(t) {
  const docs = Array.isArray(t.docs) ? t.docs.length : 0;
  return html`
    <a class="drow hist-row" href="#/ticket/${raw(enc(t.ticket))}">
      <div class="drow-top">
        <span class="drow-what">🎫 ${t.ticket}</span>
        <span class="hist-d">${t.closed ? `Closed ${fmtMD(t.closed)}` : 'Closed'}</span>
      </div>
      <div class="drow-meta"><span class="hist-note">${t.issue || '—'}</span>${t.assigned ? raw(html` <span class="who" title="${t.assigned}">${String(t.assigned).slice(0, 1)}</span>`) : ''}${docs ? raw(html` <span class="doc-n" title="${docs} document${docs > 1 ? 's' : ''}">📎${docs}</span>`) : ''}</div>
    </a>`;
}

/* ---- holds (v2): the list is the calendar; the chip is the state ---- */

const canReserveRole = () => ['sales', 'owner'].includes((state.me && state.me.role) || '');

function holdsSection(u) {
  const holds = holdsOf(u);
  const canRelease = canReserveRole();
  const rows = holds.map((h) => {
    const rel = pendingReleases(u.serial, h.id);
    // §4: a DEMO hold is a lead with a truck booked. Linked by hold id only —
    // the engine sets `demo.hold_id`, and matching on customer + date instead
    // would eventually put the wrong lead on somebody's unit page.
    const lead = isDemoHold(h) ? leadForHold(leads(), h.id) : null;
    if (isAgmtHold(h)) return agmtHoldRow(h);
    return html`
      <div class="hrow hold-${holdStatus(h, todayCentral())}">
        <div class="hold-top">
          <span class="hold-win">${fmtRange(h.start, h.end)}</span>
          ${raw(holdPill(h))}
          ${isDemoHold(h) ? raw(chip('demo', 'out')) : ''}
        </div>
        <div class="hold-who">${h.customer || '—'}${h.purpose ? raw(html` · ${h.purpose}`) : ''}${lead ? raw(html` · <a href="#/lead/${raw(enc(lead.lead))}">${lead.lead}</a>`) : ''}</div>
        <div class="hold-meta">held by ${h.held_by || '—'}${h.created ? raw(html` · placed ${fmtDate(h.created)}`) : ''}</div>
        ${rel.length ? raw(html`<div class="hold-pending">⏳ release pending — applies at the next run
          ${raw(rel.map(undoControl).join(''))}</div>`) : ''}
        ${canRelease && !rel.length && h.id ? raw(html`<button class="btn sm ghost" type="button" data-release="${h.id}">Release</button>`) : ''}
      </div>`;
  });
  return html`
    <h2>Holds</h2>
    <div class="card holds">
      ${holds.length ? raw(rows.join('')) : raw('<div class="hold-empty">No holds.</div>')}
    </div>`;
}

/**
 * D64: the implied RENTAL hold a PENDING agreement puts on its unit. It is not
 * a hold anybody placed, so nobody releases it — the engine refuses an agmt:
 * id — and it goes away on its own when the machine goes out.
 */
const isAgmtHold = (h) => !!h && String(h.id || '').startsWith('agmt:');
const agmtIdOf = (h) => String(h.id).slice('agmt:'.length);
function agmtHoldRow(h) {
  const a = agreementByRoute(agreements(), agmtIdOf(h));
  const id = a ? a.agreement : agmtIdOf(h);
  return html`
    <div class="hrow hold-${holdStatus(h, todayCentral())}">
      <div class="hold-top">
        <span class="hold-win">${fmtRange(h.start, h.end)}</span>
        ${raw(holdPill(h))}
        ${raw(chip('rental', 'rent'))}
      </div>
      <div class="hold-who">${h.customer || '—'} · RENTAL · <a href="${agreementHref(id)}">${id}</a></div>
      <div class="hold-meta">${a && outMove(a) === 'CUSTOMER-PICKUP' ? 'clears itself when it goes out' : 'clears itself on delivery'}</div>
    </div>`;
}

/* ---- writes (proposals only) ---- */

function actionsFor(u) {
  // v2: holds are legal on any non-retired unit in any state (future holds on an out unit).
  const canReserve = canReserveRole() && u.unit_state !== 'RETIRED';
  const canReadiness = role() === 'service' || role() === 'owner';
  // Booking a truck is everyone's job (§4) — a run is a proposal like any other.
  const canMove = u.unit_state !== 'RETIRED';
  // D65: a work order is anyone's to open — the tech with it apart knows the part #.
  const canWo = u.unit_state !== 'RETIRED';
  if (!canReserve && !canReadiness && !canMove && !canWo) return '';

  // In mock mode the forms still open — the UI is reviewable — but submitting
  // is refused in postEvent(). Nothing fake ever enters the pending list.
  const mock = !!mockVariant(window.location.href);
  return html`
    <h2>Actions</h2>
    ${mock ? raw('<div class="info">Mock mode — the forms open, but submitting is refused until the Worker is live (M1).</div>') : ''}
    <div class="actions">
      ${canReserve ? raw(html`<button class="btn" type="button" data-form="reserve">${u.unit_state === 'AVAILABLE' ? 'Reserve this unit' : 'Reserve for later'}</button>`) : ''}
      ${canReadiness ? raw('<button class="btn ghost" type="button" data-form="readiness">Set readiness</button>') : ''}
      ${canWo ? raw(woControl(u)) : ''}
      ${canMove && u.pending_agreement == null ? raw('<button class="btn ghost" type="button" data-form="dispatch">Schedule delivery</button>') : ''}
    </div>
    ${u.pending_agreement != null ? raw(rentalDeliveryLink(u)) : ''}
    ${raw(lastInspectionLine(u))}
    <div id="write-form"></div>
    <div id="write-msg"></div>`;
}

/**
 * D65 / D69 — the unit page's Work order control, beside Set readiness (§3):
 *   an OPEN work order    "W1003 · RETURN · 📋 pending · 2 parts open · 1.5 h" -> #/wo/W1003
 *   a pending OPEN        "⏳ New work order — sheet waiting" -> #/wo/new/<serial> (no id yet)
 *   neither               "Work order" -> the OPEN sheet with its purpose picker
 * One OPEN per serial is the engine's rule; the page just doesn't offer a second.
 * The D67 Inspect button retired: the sheet is ON the work order now.
 */
function woControl(u) {
  if (u.work_order) {
    const wo = woById(workOrders(), u.work_order);
    return html`<a class="btn ghost wo-chip" href="#/wo/${raw(enc(u.work_order))}">🔧 ${woChipText(wo, u)}</a>`;
  }
  if (pendingOpenFor(state.pending, u.serial).length) {
    return html`<a class="btn ghost wo-chip" href="#/wo/new/${raw(enc(u.serial))}">⏳ New work order — sheet waiting</a>`;
  }
  return html`<button class="btn ghost" type="button" data-form="wo-open">Work order</button>`;
}

/** One part line's inputs: make · part # · description · qty. The OPEN and + Add parts sheets share it. */
function partLineRow(mfr, desc = '') {
  const opt = (m) => html`<option value="${m}"${m === mfr ? raw(' selected') : ''}>${MANUFACTURER_LABEL[m]}</option>`;
  return html`
    <div class="wo-line">
      <select name="p_mfr" aria-label="Make">${raw(MANUFACTURERS.map(opt).join(''))}</select>
      <input name="p_num" maxlength="40" placeholder="Part #" autocomplete="off" aria-label="Part number">
      <input name="p_desc" maxlength="80" placeholder="Description" autocomplete="off" aria-label="Description" value="${desc}">
      <input name="p_qty" type="number" inputmode="numeric" min="1" max="99" step="1" value="1" aria-label="Quantity">
      <div class="wo-src" role="group" aria-label="Order or from stock">
        <button type="button" class="tg on" data-wo-src="VENDOR">Order</button>
        <button type="button" class="tg" data-wo-src="SHOP-STOCK">Stock</button>
        ${raw(damageToggle('p_dmg', 'Damage'))}
      </div>
      <input type="hidden" name="p_src" value="VENDOR">
    </div>`;
}
/**
 * D126 — the 💥 Damage toggle: off by default, a tap flips it in place (typed
 * fields survive). The hidden input right after it is what the form reads —
 * '1' when on. Used on part lines (p_dmg) and + Log hours (damage); a flagged
 * inspection row has its own (data-idmg — it saves through the sheet).
 */
function damageToggle(name, label, on = false) {
  return html`<button type="button" class="tg dmg-tg${on ? ' on' : ''}" data-dmg-toggle aria-pressed="${on ? 'true' : 'false'}">💥 ${label}</button><input type="hidden" name="${name}" value="${on ? '1' : ''}">`;
}
function partLinesEditor(mfr, required, desc = '') {
  return html`
    <label>Parts${required ? '' : ' (optional — a labor-only work order is fine)'}</label>
    <div class="wo-lines" data-mfr="${mfr}">${raw(partLineRow(mfr, desc))}</div>
    <button class="btn sm ghost" type="button" data-wo-addline="1">+ line</button>
    <div class="form-note stock-note" data-stock-note hidden>Stock lines are delivered now — nothing to order.</div>
    <div class="form-note">Up to ${MAX_LINES} lines. Part # and quantity — no prices here; cost comes off the vendor invoice.</div>`;
}

/**
 * The OPEN sheet (D69 §3), mounted into the unit page's #write-form. Purpose
 * first — Check-out · Return · PM · Repair · Other, defaulted the engine's way
 * from the unit's readiness — then optional parts and a note. Submit goes
 * straight to the new work order's page, where the inspection sheet is already
 * waiting (it is born with the work order).
 */
function woOpenForm(u) {
  const mfr = manufacturerFor(u.brand);
  return html`
    <form class="write" data-action="work_order" data-verb="OPEN" data-serial="${u.serial}">
      <label>Purpose</label>
      ${raw(toggle('purpose', PURPOSES.map((p) => [p, PURPOSE_LABEL[p]]), defaultPurpose(u)))}
      ${u.unit_state === 'ON-RENT' ? raw(html`<div class="hint">⚠️ ${unitName(u)} is out on rent${u.customer ? raw(html` with <strong>${u.customer}</strong>`) : ''} — right unit? A twin in the shop is the usual miss.</div>`) : ''}
      ${raw(partLinesEditor(mfr, false))}
      <label for="wo-note">Note (optional)</label>
      <textarea id="wo-note" name="note" maxlength="200" placeholder="what it's for — back from Acme Foods …"></textarea>
      ${u.service_ticket ? raw(html`<div class="info">Links to ${u.service_ticket}.</div>`) : ''}
      <div class="actions"><button class="btn" type="submit">Submit</button></div>
      <div class="form-note">Opens with the inspection sheet — fill it in now. The engine assigns the W-number (the PO you give the vendor) at the next run.</div>
    </form>`;
}

/** D64: a unit promised to a PENDING rental gets its delivery from the engine,
 *  not from a hand-added run — so the page points at that run instead. */
function rentalDeliveryLink(u) {
  const a = agreementByRoute(agreements(), String(u.pending_agreement));
  const row = a ? deliveryRow(a, dispatchRows()) : null;
  if (row) return html`<div class="info">Delivery for ${u.pending_agreement} is <a href="#/dispatch/${raw(enc(row.id))}">on the Dispatch board</a>.</div>`;
  if (a && outMove(a) === 'CUSTOMER-PICKUP') return html`<div class="info">The customer picks this one up — <a href="${agreementHref(a.agreement)}">rental ${a.agreement}</a>.</div>`;
  return html`<div class="info">Delivery for <a href="${agreementHref(u.pending_agreement)}">${u.pending_agreement}</a> lands on the Dispatch board at the next run.</div>`;
}

function reserveForm(u) {
  const start = todayCentral();
  const end = addBusinessDays(start, 5);   // +5 business days from START, Sat/Sun skipped
  return html`
    <form class="write" data-action="reserve" data-serial="${u.serial}">
      <label for="f-cust">Customer</label>
      <input id="f-cust" name="customer" required autocomplete="off">
      <label for="f-purp">Purpose</label>
      <input id="f-purp" name="purpose" placeholder="DEMO — Ixonia, quote hold…" autocomplete="off">
      <div class="dates">
        <div><label for="f-start">Start</label><input id="f-start" name="start" type="date" value="${start}" required></div>
        <div><label for="f-end">End</label><input id="f-end" name="end" type="date" value="${end}" required></div>
      </div>
      <div class="quick">
        <button class="btn sm ghost" type="button" data-quick="1">1 day</button>
        <button class="btn sm ghost" type="button" data-quick="5">5 business days</button>
      </div>
      <div id="win-hint" class="hint" hidden></div>
      <div class="actions"><button class="btn" type="submit">Submit reservation</button></div>
      <div class="form-note">A proposal — it shows as pending until the next run applies it. Overlaps are refused by the engine, not here.</div>
    </form>`;
}

/** Inline window feedback: a validation message, or a non-blocking overlap warning. */
function updateWindowHint(form) {
  const u = unitBySerial(form.dataset.serial);
  const hint = form.querySelector('#win-hint');
  if (!u || !hint) return null;
  const start = form.querySelector('[name=start]').value;
  const end = form.querySelector('[name=end]').value;
  const err = validateWindow(start, end, todayCentral());
  if (err) { hint.hidden = false; hint.className = 'hint bad'; hint.textContent = err; return err; }
  const clash = findOverlaps(holdsOf(u), start, end);
  if (clash.length) {
    hint.hidden = false; hint.className = 'hint';
    hint.textContent = `Overlaps ${clash.map((h) => `${h.customer || 'a hold'}, ${fmtRange(h.start, h.end)}`).join('; ')} — the snapshot may be a day stale; you can still submit and the engine will decide.`;
  } else { hint.hidden = true; hint.textContent = ''; }
  return null;
}

function readinessForm(u) {
  const opt = (v) => html`<option value="${v}"${v === u.readiness ? raw(' selected') : ''}>${readyLabel(v)}</option>`;
  return html`
    <form class="write" data-action="readiness" data-serial="${u.serial}">
      <label for="f-ready">Readiness</label>
      <select id="f-ready" name="readiness">
        ${raw(['READY', 'NEEDS-PREP', 'DOWN', 'NEEDS-PICKUP'].map(opt).join(''))}
      </select>
      <label for="f-note">Note</label>
      <textarea id="f-note" name="note" placeholder="what's wrong / what it needs — for a pick-up: who called, when"></textarea>
      <div class="actions"><button class="btn" type="submit">Submit readiness</button></div>
      <div class="form-note">This is a proposal. It shows as pending until the next run applies it.</div>
    </form>`;
}

/* ---- rentals / billing / service ---- */

/**
 * The Rentals tab (D64). The agreement is the spine: every tile is one
 * agreement, grouped by its lifecycle status — Pending, On rent, Off-rent —
 * and ENDED rows never ship, so a finished rental simply leaves the tab.
 * D21's revenue block still leads (it sums ACTIVE + OFF-RENT only).
 *
 * A pre-D64 snapshot has no `status`: every row reads as ACTIVE and lands
 * under On rent, and the only button it can offer is Off-rent.
 */
function viewRentals() {
  const rows = agreements();
  // D88: Holds lost its tab to Parts. The view lives on at #/holds; Rentals is its
  // door, and the one thing the tab was FOR — expired holds, loud — is a red line here.
  const expired = holdsRollup().expired.length;
  const head = html`<div class="h1-row"><h1>Rentals</h1><a class="h1-link" href="#/holds">Holds ›</a></div>${raw(msgBlock())}
    ${expired ? raw(html`<a class="alert expired-holds" href="#/holds">⚠️ ${expired} expired hold${expired === 1 ? '' : 's'} ›</a>`) : ''}
    ${raw(revenueCard())}`;
  if (!rows.length) return head + emptyState('No agreements in this snapshot.');

  const g = rentalGroups(rows);
  const count = (n) => (n ? html` <span class="count">${n}</span>` : '');
  const group = (title, list, tile, always, emptyText) => (list.length || always ? html`
    <h2>${title}${raw(count(list.length))}</h2>
    ${list.length ? raw(list.map(tile).join('')) : raw(html`<div class="card"><div class="hold-empty">${emptyText}</div></div>`)}` : '');

  return head
    + group('Pending', g.pending, pendingTile, false, '')
    + group('On rent', g.active, activeTile, true, 'Nothing out on rent.')
    + group('Off-rent', g.offRent, offRentTile, false, '');
}

/* ---- rental tiles: shared parts ---- */

/** The R-number chip, linking to the agreement. Rendered VERBATIM (D59). */
function agmtChip(a) {
  if (a.agreement == null) return html`<span class="chip bad">no agreement</span>`;
  return html`<a class="chip agmt" href="${agreementHref(a.agreement)}">${a.agreement}</a>`;
}
const leadChip = (id) => (id ? html`<a class="chip leadref" href="#/lead/${raw(enc(id))}">${id}</a>` : '');

/** Customer · unit line — the head every tile shares. */
function rentalHead(a, chipsExtra) {
  const u = unitBySerial(a.serial);
  return html`
    <div class="unit-row">
      <span class="unit-main">
        <span class="unit-title">${a.customer || 'Unknown customer'}</span>
        <span class="unit-loc">
          ${a.serial != null ? raw(html`<a href="#/unit/${raw(enc(a.serial))}">#${a.serial}</a>`) : '—'}
          ${u ? raw(html` · ${unitName(u)}`) : ''}${a.job_site ? raw(html` · ${a.job_site}`) : ''}
        </span>
      </span>
    </div>
    <div class="chips">${raw(agmtChip(a))}${raw(chipsExtra || '')}${raw(leadChip(a.lead))}</div>`;
}

const cyclesText = (a) => (a.cycles_max != null ? `${a.cycles_billed} of ${a.cycles_max}` : `${a.cycles_billed == null ? '—' : a.cycles_billed}`);
const rateText = (a) => `${a.cycle || '—'} · ${fmtMoney(a.cycle_rate)}`;
const daysChip = (a) => (typeof a.days_on_rent === 'number' ? html`<span class="chip age">${a.days_on_rent}d on rent</span>` : '');

/** Filed docs on a tile (the CONTRACT lives here) — the same rows and the same
 *  tap-to-open as a ticket's Documents group, without the add buttons. */
function tileDocs(a) {
  const rows = docRows(a);
  if (!rows.length) return '';
  return html`<div class="tile-docs">${raw(rows.map((d) => html`
    <button class="docrow" type="button" data-doc="${d.id}">
      <span class="doc-ico" aria-hidden="true">${d.icon}</span>
      <span class="doc-name">${d.label} — ${d.name}</span>
      ${d.size ? raw(html`<span class="doc-size">${d.size}</span>`) : ''}
      <span class="doc-go" aria-hidden="true">›</span>
    </button>`).join(''))}</div>`;
}

/** "Due back Sat Sep 26" — loud: bold always, amber the day before, red once passed. */
function dueBack(a) {
  if (!a.in_date) return '';
  const tone = dueBackTone(a.in_date, todayCentral());
  return html`<div class="due${tone ? ' ' + tone : ''}">Due back ${fmtDateDow(a.in_date)}${tone === 'red' ? ' — overdue' : ''}</div>`;
}

/** A dispatch row as a one-line link: "m-dl-R… · SCHEDULED Kevin / TRAILER-6000". */
function runLink(id, st, driver, rig) {
  const who = [driver, rig].filter(Boolean).join(' / ');
  return html`<a href="#/dispatch/${raw(enc(id))}">${id}</a> · ${st || 'OPEN'}${who ? ` ${who}` : ''}`;
}

/** How and when a PENDING rental leaves the yard. */
function outLine(a) {
  if (outMove(a) === 'CUSTOMER-PICKUP') {
    return html`<div class="rline">Customer picks up ${a.out_date ? fmtDateDow(a.out_date) : '— no date'}</div>`;
  }
  const row = deliveryRow(a, dispatchRows());
  const dl = a.delivery || {};
  const id = dl.id || (row && row.id) || null;
  const date = dl.date || (row && row.date) || a.out_date;
  const link = id && row
    ? raw(runLink(id, dl.status || row.status, dl.driver || row.driver, dl.rig || row.rig))
    : raw(html`<span class="muted">not on the board yet — the next run adds it</span>`);
  return html`<div class="rline">Delivery ${date ? fmtDateDow(date) : '— no date'} · ${link}</div>`;
}

/** Pending writes on a tile + the undo valve, keyed on payload.agreement. */
function rentalPending(a) {
  const p = pendingForAgreement(state.pending, a.agreement);
  if (!p.length) return { html: '', busy: false };
  return {
    busy: true,
    html: html`${raw(pendingLine(p.length))}${raw(p.map((e) => html`<div class="pend-row"><span>${RENTAL_VERB_LABEL[pl(e).action] || 'Change'}${pl(e).date ? ` ${fmtDate(pl(e).date)}` : ''} — ${e.actor || 'someone'}</span>${raw(undoControl(e))}</div>`).join(''))}`,
  };
}
const RENTAL_VERB_LABEL = { OUT: 'Went out', 'OFF-RENT': 'Off-rent', IN: 'Back in shop' };

/**
 * One verb's button + its sheet. The sheet asks for the date (default today,
 * capped at today — the engine refuses a future one too) and an optional note.
 */
function rentalControl(a, verb, opts = {}) {
  const key = `${verb}|${String(a.agreement)}`;
  const open = sheetOpen('rental', key);
  const pend = opts.busy;
  const today = todayCentral();
  const sheet = open ? html`
    <form class="write sheet" data-action="rental_update" data-verb="${verb}" data-id="${String(a.agreement)}">
      <label for="rf-date">${verb === 'OUT' ? 'Went out on' : verb === 'IN' ? 'Back in the shop on' : 'Off-rent as of'}</label>
      <input id="rf-date" name="date" type="date" value="${today}" max="${today}" required>
      <label for="rf-note">Note (optional)</label>
      <textarea id="rf-note" name="note" maxlength="200" placeholder="${verb === 'OFF-RENT' ? 'who called, where it is on site' : 'hours on the meter, who signed'}"></textarea>
      ${raw(sheetButtons(verb === 'OUT' ? 'Mark it out' : verb === 'IN' ? 'Mark it back in' : 'Take it off-rent'))}
      <div class="form-note">A proposal — the tile moves at the next run.</div>
    </form>` : '';
  return html`
    <div class="drow-btns">
      <button class="btn${opts.ghost ? ' ghost' : ''}" type="button" data-sheet="rental" data-id="${key}"${pend ? raw(' disabled') : ''}>${opts.label}</button>
    </div>
    ${opts.caption ? raw(html`<div class="form-note">${raw(opts.caption)}</div>`) : ''}
    ${raw(sheet)}`;
}

/* ---- the three tiles ---- */

function pendingTile(a) {
  const today = todayCentral();
  const late = outDatePassed(a, today);
  const acts = rentalActions(a, role());
  const pend = rentalPending(a);
  return html`
    <div class="card rtile" data-agreement="${String(a.agreement)}">
      ${raw(rentalHead(a, late ? html`<span class="chip bad">${outMove(a) === 'DELIVER' ? 'not delivered' : 'not picked up'} — out date passed</span>` : ''))}
      ${raw(outLine(a))}
      <div class="rline">${rateText(a)}</div>
      ${raw(tileDocs(a))}
      ${raw(rowAlerts(a))}
      ${raw(pend.html)}
      ${acts.wentOut ? raw(rentalControl(a, 'OUT', { label: 'Went out', busy: pend.busy })) : ''}
    </div>`;
}

function activeTile(a) {
  const acts = rentalActions(a, role());
  const pend = rentalPending(a);
  const caption = inMove(a) === 'CUSTOMER-RETURN'
    ? 'Stops the clock. Tap <strong>Back in shop</strong> when it lands.'
    : 'Stops the clock and puts a pickup on Dispatch.';
  return html`
    <div class="card rtile" data-agreement="${String(a.agreement)}">
      ${raw(rentalHead(a, daysChip(a)))}
      ${raw(dueBack(a))}
      <dl class="kv" style="margin-top:10px">
        ${a.on_rent_since ? raw(kvRow('On rent since', fmtDateFull(a.on_rent_since))) : ''}
        ${raw(kvRow('Cycle', rateText(a)))}
        ${raw(kvRow('Cycles billed', cyclesText(a), 'num'))}
        ${raw(kvRow('Last invoice', a.last_invoice))}
        ${raw(kvRow('Next due', a.next_due ? fmtDateFull(a.next_due) : ''))}
      </dl>
      ${raw(tileDocs(a))}
      ${raw(rowAlerts(a))}
      ${raw(pend.html)}
      ${acts.offRent ? raw(rentalControl(a, 'OFF-RENT', { label: 'Off-rent', busy: pend.busy, caption })) : ''}
    </div>`;
}

function offRentTile(a) {
  const acts = rentalActions(a, role());
  const pend = rentalPending(a);
  const pickup = inMove(a) === 'PICKUP';
  const row = pickup ? returnRow(a, dispatchRows()) : null;
  const pickupLine = pickup
    ? html`<div class="rline">Pickup · ${row
      ? raw(html`${raw(runLink(row.id, row.status, row.driver, row.rig))}${row.date && isDateStr(row.date) ? ` · ${fmtDateDow(row.date)}` : ''}`)
      : raw(html`<span class="muted">not on the board yet — the next run adds it</span>`)}</div>`
    : html`<div class="rline">Customer brings it back</div>`;
  return html`
    <div class="card rtile" data-agreement="${String(a.agreement)}">
      ${raw(rentalHead(a, daysChip(a)))}
      <dl class="kv" style="margin-top:10px">
        ${raw(kvRow('Off-rent', a.off_rent ? fmtDateFull(a.off_rent) : ''))}
        ${raw(kvRow('Billed through', a.last_invoiced_period_end ? fmtDateFull(a.last_invoiced_period_end) : ''))}
        ${raw(kvRow('Cycles billed', cyclesText(a), 'num'))}
        ${raw(kvRow('Last invoice', a.last_invoice))}
      </dl>
      ${raw(pickupLine)}
      ${raw(tileDocs(a))}
      ${raw(rowAlerts(a))}
      ${raw(pend.html)}
      ${acts.backInShop ? raw(rentalControl(a, 'IN', {
        label: 'Back in shop', busy: pend.busy, ghost: pickup,
        caption: pickup ? 'Owner override — only for a pickup that happened off the board.' : '',
      })) : ''}
    </div>`;
}

/**
 * Agreement detail (`#/agreement/<id>`). Same anatomy as ticket detail: the
 * tile's fields in full, its truck moves, its documents. Agreements carry no
 * `log[]` in schema 7, so there is no Notes timeline here — not an empty one.
 */
function viewAgreement(seg) {
  const a = agreementByRoute(agreements(), seg);
  if (!a) return html`<a class="crumb" href="#/rentals">‹ Rentals</a>${raw(emptyState('Agreement not found.', 'An ended rental leaves the snapshot.'))}`;
  const st = statusOf(a);
  const acts = rentalActions(a, role());
  const pend = rentalPending(a);
  const u = unitBySerial(a.serial);
  const moves = [deliveryRow(a, dispatchRows()), returnRow(a, dispatchRows())].filter(Boolean);
  const outText = a.out_date || outMove(a)
    ? `${outMove(a) === 'CUSTOMER-PICKUP' ? 'Customer picks up' : 'We deliver'}${a.out_date ? ` · ${fmtDateFull(a.out_date)}` : ''}` : '';
  const inText = `${inMove(a) === 'CUSTOMER-RETURN' ? 'Customer brings it back' : 'We pick it up'}${a.in_date ? ` · ${fmtDateFull(a.in_date)}` : ''}`;

  return html`
    <a class="crumb" href="#/rentals">‹ Rentals</a>
    ${raw(msgBlock())}
    <div class="detail-head">
      <div class="h">${a.customer || 'Unknown customer'}</div>
      <div class="s">${a.agreement == null ? 'no agreement' : a.agreement} · ${RENTAL_STATUS_LABEL[st]}</div>
      <div class="chips">
        ${raw(chip(RENTAL_STATUS_LABEL[st], st === 'ACTIVE' ? 'rent' : st === 'PENDING' ? 'hold' : 'pickup'))}
        ${raw(daysChip(a))}${raw(leadChip(a.lead))}
        ${st === 'PENDING' && outDatePassed(a, todayCentral()) ? raw(html`<span class="chip bad">out date passed</span>`) : ''}
      </div>
    </div>
    ${st === 'ACTIVE' ? raw(dueBack(a)) : ''}
    ${raw(rowAlerts(a))}

    <h2>Agreement</h2>
    <div class="card"><dl class="kv">
      ${raw(kvRow('Agreement', a.agreement == null ? raw('<span class="none">none</span>') : a.agreement))}
      ${raw(kvRow('Customer', a.customer))}
      ${raw(kvRow('Unit', a.serial != null ? raw(html`<a href="#/unit/${raw(enc(a.serial))}">#${a.serial}</a>${u ? ` · ${unitName(u)}` : ''}`) : ''))}
      ${raw(kvRow('Job site', a.job_site))}
      ${a.contact && typeof a.contact === 'object' ? raw(kvRow(a.contact.source === 'site' ? 'Site contact' : 'Contact', a.contact.name)) : ''}
      ${a.contact && typeof a.contact === 'object' && reachLinks(a.contact) ? raw(kvRow('Reach them', raw(reachLinks(a.contact)))) : ''}
      ${raw(kvRow('Customer PO', a.customer_po))}
      ${raw(kvRow('Lead', a.lead ? raw(html`<a href="#/lead/${raw(enc(a.lead))}">${a.lead}</a>`) : ''))}
      ${raw(kvRow('Cycle', rateText(a)))}
      ${raw(kvRow('Cycles billed', cyclesText(a), 'num'))}
      ${raw(kvRow('Last invoiced', a.last_invoiced_period_start
        ? `${fmtDate(a.last_invoiced_period_start)} – ${fmtDateFull(a.last_invoiced_period_end)}` : ''))}
      ${raw(kvRow('Last invoice', a.last_invoice))}
      ${raw(kvRow('Next due', a.next_due ? fmtDateFull(a.next_due) : ''))}
    </dl></div>

    <h2>On rent</h2>
    <div class="card"><dl class="kv">
      ${raw(kvRow('Goes out', outText))}
      ${raw(kvRow('On rent since', a.on_rent_since ? fmtDateFull(a.on_rent_since) : ''))}
      ${raw(kvRow('Days on rent', typeof a.days_on_rent === 'number' ? `${a.days_on_rent}` : '', 'num'))}
      ${raw(kvRow('Comes home', inText))}
      ${raw(kvRow('Off-rent', a.off_rent ? fmtDateFull(a.off_rent) : ''))}
    </dl></div>

    ${pend.html ? raw(html`<div class="note"><strong>⏳ Pending</strong>${raw(pend.html)}</div>`) : ''}
    ${acts.wentOut ? raw(rentalControl(a, 'OUT', { label: 'Went out', busy: pend.busy })) : ''}
    ${acts.offRent ? raw(rentalControl(a, 'OFF-RENT', { label: 'Off-rent', busy: pend.busy,
      caption: inMove(a) === 'CUSTOMER-RETURN' ? 'Stops the clock. Tap <strong>Back in shop</strong> when it lands.' : 'Stops the clock and puts a pickup on Dispatch.' })) : ''}
    ${acts.backInShop ? raw(rentalControl(a, 'IN', { label: 'Back in shop', busy: pend.busy, ghost: inMove(a) === 'PICKUP',
      caption: inMove(a) === 'PICKUP' ? 'Owner override — only for a pickup that happened off the board.' : '' })) : ''}

    ${moves.length ? raw(html`<h2>Moves</h2>
      <div class="card dlist">${raw(moves.map((r) => dispatchRow(r, { compact: true })).join(''))}</div>`) : ''}

    ${raw(docsSection(a, String(a.agreement)))}`;
}

/**
 * Alerts for an agreements row. `agreement: null` is the unbilled-rental case and
 * must be loud, but the engine usually says so in `alerts` too — don't say it twice.
 */
function rowAlerts(a) {
  const alerts = (a.alerts || []).slice();
  if (a.agreement == null && !alerts.some((x) => /unbilled/i.test(x))) {
    alerts.unshift('UNBILLED RENTAL — unit is out with no agreement');
  }
  return alerts.map((x) => html`<div class="alert">⚠️ ${x}</div>`).join('');
}

/** Recurring revenue card (D21). Never says "monthly" in the headline — 13.04 cycles a year. */
function revenueCard() {
  const r = recurringRevenue(agreements());
  return html`
    <section class="rev" aria-label="Recurring revenue per 28-day cycle">
      <div class="rev-h">Recurring revenue — per 28-day cycle</div>
      <div class="rev-v">${fmtMoney(r.total)}</div>
      <div class="rev-s">across ${r.count} agreement${r.count === 1 ? '' : 's'}</div>
      <div class="rev-m">≈ ${fmtMoney(r.perMonth)} / month</div>
    </section>`;
}

/** The fetch list (D32): engine-computed pickups[], derived from units if a snapshot lacks it. */
function pickupsList() {
  const p = state.snapshot && state.snapshot.pickups;
  if (Array.isArray(p)) return p;
  return units().filter((u) => u.readiness === 'NEEDS-PICKUP' && u.unit_state !== 'RETIRED').map((u) => {
    const ag = u.agreement != null ? agreements().find((a) => a.agreement === u.agreement) : null;
    return { serial: u.serial, model: unitName(u), category: u.category, unit_state: u.unit_state, job_site: u.job_site,
      agreement: u.agreement, customer: ag ? ag.customer : null, billed_through: ag ? ag.last_invoiced_period_end : null, note: u.readiness_note };
  });
}

/** Fleet status board (D20): six exclusive buckets of the non-retired fleet. Zero rows stay, greyed. */
function boardView() {
  const b = statusBoard(units());
  const rows = b.rows.map((r) => html`
    <div class="brow brow-${r.color}${r.count ? '' : ' zero'}">
      <span class="brow-l">${r.label}</span>
      <span class="brow-n">${r.count}</span>
      <span class="brow-track"><span class="brow-fill" style="width:${r.pct}%"></span></span>
      <span class="brow-p">${r.pct}%</span>
    </div>`);
  return html`
    <section class="board" aria-label="Fleet status board">
      <div class="board-h"><span>Fleet status</span><span class="c">${b.total} units</span></div>
      ${raw(rows.join(''))}
    </section>`;
}

/* ====================================== service: kanban + ticket detail ==== */

const enc = (s) => encodeURIComponent(String(s == null ? '' : s));

/* ---- A74: rejected taps get told -----------------------------------------
 * Until 2026-10-14 a tap the engine REJECTED was acked and gone: the ⏳ row
 * vanished, the card did not change, and nothing said why (Matt tapped
 * DELIVERED on a vendor-ladder parts order at 04:43 and stared at it). The
 * engine now ships `rejections[]` (last 24 h, reasons money-scrubbed) and this
 * shows each actor THEIR OWN, on every view, until they tap OK. Dismissals live
 * in localStorage — per phone, which is right: the reason is for the person who
 * tapped. Nobody else's rejections ever draw. */
const REJ_SEEN_KEY = 'wss-fleet-rej-seen';
function rejSeen() {
  try { const v = JSON.parse(localStorage.getItem(REJ_SEEN_KEY) || '[]'); return new Set(Array.isArray(v) ? v : []); }
  catch (_) { return new Set(); }
}
function rejDismiss(id) {
  try { const v = [...rejSeen(), id].slice(-100); localStorage.setItem(REJ_SEEN_KEY, JSON.stringify(v)); } catch (_) { /* private mode: it just comes back */ }
}
function myRejections() {
  const me = meName();
  const rows = (state.snapshot && Array.isArray(state.snapshot.rejections)) ? state.snapshot.rejections : [];
  if (!me || !rows.length) return [];
  const seen = rejSeen();
  return rows.filter((r) => r && r.id && r.actor === me && !seen.has(r.id));
}
function rejectBlock() {
  const mine = myRejections();
  if (!mine.length) return '';
  return mine.map((r) => html`<div class="alert rej" data-rej="${r.id}"><strong>✕ Not applied</strong>${r.action || 'tap'}${r.record ? ` on ${r.record}` : ''} — ${r.reason || 'the engine refused it'} <button class="btn sm ghost" type="button" data-rej-dismiss="${r.id}">OK</button></div>`).join('');
}

/** The one-shot confirmation line after a write. Cleared on the next navigation. */
function msgBlock() {
  if (!ui.msg) return '';
  const m = ui.msg;
  if (m.tone === 'bad') return html`<div class="alert">⚠️ ${m.text}</div>`;
  // A document says "Attached", not "Submitted": the bytes really did land, and
  // it is only the filing that waits for the run.
  if (m.tone === 'doc') return html`<div class="note"><strong>Attached ✓</strong>${m.text}</div>`;
  // D83: a quote is not a proposal waiting on the run — the email really went.
  if (m.tone === 'sent') return html`<div class="note"><strong>Sent ✓</strong>${m.text}</div>`;
  return html`<div class="note"><strong>Submitted</strong>${m.text}</div>`;
}

/** "⏳ pending" line for a row that has unapplied writes against it. */
function pendingLine(n) {
  return n ? html`<div class="row-pending">⏳ ${n} pending — applies at the next run</div>` : '';
}

/* ---- Documents (schema 6) -----------------------------------------------
 * `service_queue[].docs[]` and `leads[].docs[]` — the quote, the work order,
 * the photo of the cracked squeegee. One flat list, no viewer: a tap opens the
 * file in a NEW TAB straight from the Worker and the phone's own viewer takes
 * it from there (see the [data-doc] handler).
 *
 * THREE TIERS, in this order, and the order is the whole point:
 *
 *   1. FILED     rows from the snapshot. The engine has them; they are real.
 *                Engine order, never re-sorted (same rule as the notes log).
 *   2. PENDING   a `doc_attach` that has been accepted by the Worker but not
 *                yet applied by the engine. The BYTES are safe — they went up
 *                first, and the record binding is in `docmeta` — but the row is
 *                not in `docs[]` yet, so it must never render as if it were.
 *   3. UNSENT    a file that failed on the way out, or is still going. Not an
 *                event at all yet. Newest last, at the end, where the tech's
 *                eye already is after tapping.
 *
 * S1 said an empty `docs[]` renders nothing at all. S2 supersedes that HERE and
 * only here: the two add buttons live in this group, so on a detail view the
 * group always draws — an empty one is not a placeholder, it is the way to put
 * a document on the ticket. Everywhere else the S1 rule stands.
 */
function docsSection(entity, recordId, opts = {}) {
  const filed = docRows(entity);
  const pendingRows = pendingDocsFor(recordId);
  const detaching = pendingDetachFor(recordId);
  const unsent = uploadsFor(recordId);
  // Uploading needs a record the Worker will accept. A detail view always has
  // one; the guard is so a future caller can't quietly ship a broken button.
  const canAdd = DOC_RECORD_RE.test(String(recordId || ''));
  const total = filed.length + pendingRows.length + unsent.length;
  if (!total && !canAdd) return '';

  const row = (inner, cls, attrs) => html`<button class="docrow${cls ? ' ' + cls : ''}" type="button" ${raw(attrs || '')}>${raw(inner)}</button>`;
  const face = (d, thumb) => html`
    ${thumb ? raw(html`<img class="doc-thumb" src="${thumb}" alt="">`) : raw(html`<span class="doc-ico" aria-hidden="true">${d.icon}</span>`)}
    <span class="doc-name">${d.label} — ${d.name}</span>`;

  // D131: the unit's Website group draws its own heading and adds one line under the buttons.
  return html`
    ${opts.head === false ? '' : raw(html`<h2>Documents${total ? raw(html` <span class="count">${total}</span>`) : ''}</h2>`)}
    <div class="card docs">
      ${raw(filed.map((d) => filedRow(d, recordId, detaching, row, face)).join(''))}

      ${raw(pendingRows.map((d) => row(html`
        ${raw(face(d, thumbs.get(d.docId)))}
        <span class="doc-pend">⏳ filing</span>`, 'is-pending', 'data-doc-pending="1"')).join(''))}

      ${raw(unsent.map((u) => row(u.state === 'sending'
        ? html`${raw(face(u, u.thumb))}<span class="doc-pend">Sending…</span>`
        : html`${raw(face(u, u.thumb))}<span class="doc-fail">${u.error || "Didn't send"} — tap to retry</span>`,
        u.state === 'sending' ? 'is-sending' : 'is-failed',
        u.state === 'sending' ? 'disabled' : `data-doc-retry="${esc(u.localId)}"`)).join(''))}

      ${canAdd ? raw(docAddRow(recordId)) : ''}
      ${opts.note ? raw(html`<div class="form-note docs-note">${opts.note}</div>`) : ''}
    </div>
    ${canAdd && sheetOpen('doc-kind', recordId) ? raw(kindSheet(recordId)) : ''}`;
}

/**
 * One filed row. D77: a crew upload (`crew: true`, the engine's word — no kind
 * logic here) grows a ✕ BESIDE the row, never inside it: the row is a button
 * and a button may not hold another. A row with a pending doc_detach is struck
 * through with "⏳ removing" and loses its ✕ — still openable, because the file
 * is still there (and stays in the archive after, too).
 */
function filedRow(d, recordId, detaching, row, face) {
  const faceOf = face(d, thumbs.get(d.id));
  if (detaching.has(d.id)) {
    return row(html`${raw(faceOf)}<span class="doc-pend">⏳ removing</span>`, 'is-detaching', `data-doc="${esc(d.id)}"`);
  }
  const plain = row(html`
    ${raw(faceOf)}
    ${d.size ? raw(html`<span class="doc-size">${d.size}</span>`) : ''}
    <span class="doc-go" aria-hidden="true">›</span>`, '', `data-doc="${esc(d.id)}"`);
  if (!d.crew || !DOC_RECORD_RE.test(String(recordId || ''))) return plain;
  const key = `${recordId}:${d.id}`;
  return html`
    <div class="docline">
      ${raw(plain)}
      <button class="docx" type="button" data-doc-detach="${d.id}" data-record="${recordId}"
        aria-label="Remove ${d.name} from ${recordLabel(recordId)}">✕</button>
    </div>
    ${sheetOpen('doc-detach', key) ? raw(html`
      <div class="undo-confirm doc-detach">
        <div class="undo-q"><strong>Remove this ${isUnitRecord(recordId) ? 'photo' : 'document'} from ${recordLabel(recordId)}?</strong><br>
          It comes off this ${isUnitRecord(recordId) ? 'unit — and its website listing —' : recordId.startsWith('L') ? 'lead' : recordId.startsWith('P') ? 'order' : 'ticket'} at the next update. The file stays in the office archive — nothing is deleted.</div>
        <div class="actions row">
          <button class="btn sm" type="button" data-doc-detach-go="${d.id}" data-record="${recordId}">Remove</button>
          <button class="btn sm ghost" type="button" data-sheet-close="1">Cancel</button>
        </div>
      </div>`) : ''}`;
}

/** D131: "#157229" for a unit record; every other record reads as its own id. */
const recordLabel = (rid) => (isUnitRecord(rid) ? `#${String(rid).slice(2)}` : rid);

/** The unsent files for one record, oldest first — insertion order of the Map. */
const uploadsFor = (recordId) => [...uploads.values()].filter((u) => u.record === recordId);

/**
 * The two doors, side by side, for any role.
 *
 * 📷 goes straight to the camera (`capture="environment"` — the back lens, not
 * a selfie); 📎 goes to the Files picker, which is where a scan-to-PDF lands.
 * Neither takes `multiple`: a two-page work order is two taps, and a
 * multi-select would need a queue this app has deliberately not got.
 *
 * The inputs are real but hidden; the buttons click them. `capture` on the
 * camera input is what makes iOS skip the "Photo Library / Take Photo" sheet.
 */
function docAddRow(recordId) {
  return html`
    <div class="doc-add">
      <button class="btn sm ghost" type="button" data-doc-pick="camera">📷 Photo</button>
      <button class="btn sm ghost" type="button" data-doc-pick="file">📎 File</button>
      <input type="file" accept="image/*" capture="environment" data-doc-input="camera" data-record="${recordId}" hidden>
      <input type="file" accept="${isUnitRecord(recordId) ? 'image/*' : 'image/*,application/pdf'}" data-doc-input="file" data-record="${recordId}" hidden>
    </div>`;
}

/**
 * One tap to say what it is. Three big buttons, Work order highlighted because
 * it is what a tech is holding nine times out of ten.
 *
 * PHOTO is not on it — resolveKind() works that out from the file (see
 * docs/attachments.js), so nobody has to tell the app that the photo they just
 * took is a photo.
 */
function kindSheet(recordId) {
  const pick = pendingPick;
  if (!pick || pick.record !== recordId) return '';
  return html`
    <div class="sheet doc-sheet">
      <div class="sheet-h">What is it?</div>
      <div class="doc-preview">
        ${pick.thumb ? raw(html`<img class="doc-thumb lg" src="${pick.thumb}" alt="">`) : raw('<span class="doc-ico lg" aria-hidden="true">📄</span>')}
        <div>
          <div class="doc-preview-name">${pick.name}</div>
          <div class="doc-preview-size">${pick.sizeText}</div>
        </div>
      </div>
      <div class="kinds">
        ${raw(KIND_CHOICES.map((c, i) => html`
          <button class="btn${i ? ' ghost' : ''}" type="button" data-doc-kind="${c.kind}">${c.label}</button>`).join(''))}
      </div>
      <div class="actions row"><button class="btn ghost" type="button" data-sheet-close="1">Cancel</button></div>
      <div class="form-note">It uploads now and files at the next run. Leaving this page before it sends discards it.</div>
    </div>`;
}

/* ---- Notes timeline (v2.4) ---------------------------------------------
 * `service_queue[].log[]` and `leads[].log[]` render the same way, so tickets
 * and leads share this. Matt reads a tech's diagnosis here to price the job,
 * which is the whole reason the field exists — so the TEXT is the primary
 * line, and `who` is a chip only when the engine managed to parse one.
 *
 * `ts` is rendered VERBATIM. The engine already formatted it for a Central
 * reader ("2026-09-04 11:09 CT", or a bare "2026-09-03" on an import), so it
 * is neither an instant to format nor a business date to reformat — see
 * docs/notes.js. Nothing here goes near `new Date()`.
 *
 * This session's unapplied notes sit BELOW the record, newest last (v2.5).
 * They ARE the newest thing on the timeline — a note you just typed belongs
 * where your eye already is, at the end, not above thirty older ones. The tint
 * and the badge are what say "not applied yet"; the position says "most
 * recent", which is true.
 */
function notesSection(entity, pending, newestFirst = false) {
  // D88: the parts order reads its log newest first (spec §4) — your own ⏳ note on top.
  const rows = newestFirst ? logRows(entity).reverse() : logRows(entity);
  const mine = newestFirst ? pendingNotes(pending).reverse() : pendingNotes(pending);
  if (!rows.length && !mine.length) {
    return html`<h2>Notes</h2>
      <div class="card notes"><div class="hold-empty">No notes yet.</div></div>`;
  }

  const meta = (who, ts, extra) => html`<div class="nmeta">
    ${who ? raw(html`<span class="nwho">${who}</span>`) : ''}
    ${ts ? raw(html`<span class="nts">${ts}</span>`) : ''}
    ${extra ? raw(extra) : ''}
  </div>`;

  const filedNote = (n) => html`
        <div class="nrow">
          <div class="ntext">${n.text}</div>
          ${raw(meta(n.who, n.ts, null))}
        </div>`;

  return html`
    <h2>Notes${rows.length ? raw(html` <span class="count">${rows.length}</span>`) : ''}</h2>
    <div class="card notes">
      ${raw((newestFirst ? [] : rows).map(filedNote).join(''))}
      ${raw(mine.map((n) => html`
        <div class="nrow is-pending">
          <div class="ntext">${n.text}</div>
          ${raw(meta(n.who, null, html`<span class="npend">⏳ applies at the next run</span>`))}
        </div>`).join(''))}
      ${raw((newestFirst ? rows : []).map(filedNote).join(''))}
    </div>`;
}

/* ---- undo a pending event (D46) ----------------------------------------
 * You may take back your OWN tap, and only while it is still pending. This is
 * a "wrong button" valve, not moderation: somebody else's pending write renders
 * exactly as it did before, with no control at all. The Worker enforces the
 * same rule — this is only about which buttons get drawn. */

// D83: never a quote_send — the email already went; the confirm sheet before Send is the valve.
// D137 OT6: nor a lead_close that sent the decline email (it carries result.sent_at); a plain close keeps its Undo.
const sentDecline = (e) => !!e && e.action === 'lead_close' && !!(e.result && e.result.sent_at);
const canUndo = (e) => !!e && !!e.id && !!state.me && e.actor === state.me.name && e.action !== 'quote_send' && !sentDecline(e);

/** The Undo button, or the confirm sheet when it is armed. '' for others' events. */
function undoControl(e) {
  if (!canUndo(e)) return '';
  if (!sheetOpen('undo', e.id)) {
    return html`<button class="btn sm ghost undo" type="button" data-sheet="undo" data-id="${e.id}">Undo</button>`;
  }
  return html`
    <div class="undo-confirm">
      <div class="undo-q">Undo this tap? It hasn't been applied yet.</div>
      <div class="actions row">
        <button class="btn sm" type="button" data-undo="${e.id}">Yes, undo it</button>
        <button class="btn sm ghost" type="button" data-sheet-close="1">Keep it</button>
      </div>
    </div>`;
}

const PRI_LABEL = { HIGH: 'High', MEDIUM: 'Medium', LOW: 'Low' };

/**
 * Service tab (D43). Top to bottom: + New ticket · filter chips · the widget
 * zone the chip selects · the kanban.
 *
 * Which widgets a chip shows:
 *   All       Fleet Status, then the Service Pipeline — the whole shop
 *   Fleet     Fleet Status only    (our machines' condition)
 *   Customer  Service Pipeline only (their repairs' progress)
 */
function viewService() {
  const q = serviceQueue();
  const opens = pendingTicketOpens();
  const filter = ui.ticketFilter;
  const s = serviceSummary();

  // All / Fleet / Customer, by machine_owner — whose MACHINE it is, not the
  // `owner` role. Fleet sits left of Customer (D43). Counts from the summary
  // when the engine sent one.
  // D81: the engine's counts already leave dormant tickets out; the client fallback must too.
  const live = (t) => t.status === 'OPEN' && !isDormant(t);
  // D92: un-ticketed fleet work orders count as open jobs under All and Fleet.
  const nWo = boardWorkOrders(workOrders(), 'WSS').length;
  const counts = { all: (s ? s.open_customer + s.open_wss : q.filter(live).length) + nWo,
    CUSTOMER: s ? s.open_customer : q.filter((t) => live(t) && t.machine_owner === 'CUSTOMER').length,
    WSS: (s ? s.open_wss : q.filter((t) => live(t) && t.machine_owner === 'WSS').length) + nWo };
  const chips = [['all', 'All'], ['WSS', 'Fleet'], ['CUSTOMER', 'Customer']].map(([v, label]) =>
    html`<button type="button" class="fchip${filter === v ? ' on' : ''}" data-filter="${v}">${label}<span class="c">${counts[v]}</span></button>`);

  const widgets = filter === 'WSS' ? boardView()
    : filter === 'CUSTOMER' ? pipelineView(false)
    : boardView() + pipelineView(true);

  const head = html`<h1>Service</h1>${raw(msgBlock())}
    <div class="actions"><button class="btn" type="button" data-sheet="new-ticket">+ New ticket</button></div>
    ${sheetOpen('new-ticket') ? raw(newTicketForm()) : ''}
    <div class="fchips" role="group" aria-label="Filter tickets">${raw(chips.join(''))}</div>
    ${raw(widgets)}`;

  // The widgets stand on their own — an empty queue still shows the shop's
  // shape, so only the kanban is replaced by the empty state.
  if (!q.length && !opens.length && !nWo) {
    return head + emptyState('Nothing in the shop.',
      'Open a ticket above — it shows here as pending until the next run picks it up.');
  }

  const cols = columnize(q, { summary: s, filter, workOrders: workOrders() }).map((c) => {
    // A pending ticket_open has no number yet (§3.1) — it sits at the head of
    // RECEIVED as a synthetic card and never invents an id.
    const synth = c.stage === 'RECEIVED'
      ? opens.filter((e) => filter === 'all' || pl(e).machine_owner === filter).map(pendingTicketCard)
      : [];
    // D92: tickets and fleet work orders share the column, oldest first — one
    // queue, two record types. A card's age is the only thing that orders it.
    const queue = sortTickets(c.tickets).map((t) => ({ age: Number(t.age_days) || 0, h: ticketCard(t) }))
      .concat((c.workOrders || []).map((w) => ({ age: Number(w.age_days) || 0, h: woCard(w) })))
      .sort((a, b) => b.age - a.age);
    const cards = synth.concat(queue.map((x) => x.h));
    return kanColumn({ key: `service:${c.stage}`, id: `kan-${c.stage}`, label: c.label, count: c.count, cards });
  });

  return html`${raw(head)}
    <div class="kan-wrap"><div class="kanban">${raw(cols.join(''))}</div></div>
    <div class="form-note">Swipe the columns sideways. Tap a card for the whole ticket.</div>`;
}

/**
 * D81 — the pipeline widget's 💤 Dormant row, directly above Completed: the
 * shelf for customer tickets nobody has answered in more than 14 days. The
 * engine sets the flag; this is the only place a dormant ticket is listed
 * (no card, no count, no nudge). The row pill is the engine's `dormant` under
 * All, else what's drawn. Tap a row → the ordinary ticket page; the stage
 * picker there is "re-activate" — a customer who resurfaces either approved
 * (→ Ready to schedule / Waiting on parts) or declined (→ Complete), and
 * nothing is owed to a ticket that stays quiet: the engine closes it at 60.
 */
function dormantRow(q, filter, summary) {
  const all = dormantTickets(q, { filter });
  const n = filter === 'all' && summary && typeof summary.dormant === 'number' ? summary.dormant : all.length;
  return html`
    <div class="brow pipe-done pipe-dormant">
      <button type="button" class="done-btn" data-dormant-toggle="1" aria-expanded="${ui.showDormant ? 'true' : 'false'}"
        aria-controls="dormant-panel">💤 Dormant ${ui.showDormant ? '▾' : '▸'}</button>
      <span class="done-n">${n}</span>
    </div>
    ${ui.showDormant ? raw(html`<div class="done-panel" id="dormant-panel">
      <div class="form-note">Waiting on the customer more than 14 days. Off the board, no follow-up owed — closes itself at ${dormantCloseDays(summary)} days. Tap one to move it if they get back to us.</div>
      <div id="dormant-list">${raw(dormantRows(all, summary))}</div>
    </div>`) : ''}`;
}

function dormantRows(rows, summary) {
  if (!rows.length) return '<div class="hold-empty">Nothing dormant.</div>';
  return rows.map((t) => {
    const what = t.machine_owner === 'WSS'
      ? html`<span class="unit-serial">#${t.serial}</span> ${t.equipment || ''}`
      : html`${t.equipment || '—'}`;
    const left = closesInDays(t, summary);
    return html`
      <a class="drow lead-closed done-ticket dormant-ticket" href="#/ticket/${raw(enc(t.ticket))}">
        <div class="drow-top">
          <span class="drow-what">${t.customer || '—'}</span>
          ${typeof t.waiting_days === 'number' ? raw(chip(`quiet ${t.waiting_days}d`, 'age')) : ''}
          ${raw(chip(t.ticket, 'out'))}
        </div>
        <div class="drow-meta">${raw(what)}${t.issue ? raw(html` · ${t.issue}`) : ''}${left != null ? raw(html` · closes in ${left}d`) : ''}${t.assigned ? raw(html` <span class="who" title="${t.assigned}">${String(t.assigned).slice(0, 1)}</span>`) : ''}</div>
      </a>`;
  }).join('');
}

/**
 * D62b — the pipeline widget's tenth row: the door to every CLOSED ticket the
 * snapshot carries (90 days from the engine; 7 on a pre-D62 publish), newest
 * first, searchable. Not a stage: no bar, no percent, and it never scrolls the
 * kanban. The label is a maroon button so it reads as tappable next to the nine
 * plain stage labels. The pill is the engine's closed_in_window under All (like
 * the column counts); otherwise what's drawn, so it always matches the list.
 */
function completedRow(q, filter, summary) {
  const all = completedTickets(q, { filter });
  const n = filter === 'all' && summary && typeof summary.closed_in_window === 'number'
    ? summary.closed_in_window : all.length;
  return html`
    <div class="brow pipe-done">
      <button type="button" class="done-btn" data-completed-toggle="1" aria-expanded="${ui.showCompleted ? 'true' : 'false'}"
        aria-controls="completed-panel">Completed ${ui.showCompleted ? '▾' : '▸'}</button>
      <span class="done-n">${n}</span>
    </div>
    ${ui.showCompleted ? raw(html`<div class="done-panel" id="completed-panel">
      ${all.length ? raw(html`<input type="search" class="completed-q" id="completed-q" value="${ui.completedQuery}"
        placeholder="customer, machine, or S-number" autocomplete="off" aria-label="Search completed tickets">`) : ''}
      <div id="completed-list">${raw(completedRows(q, filter, summary))}</div>
    </div>`) : ''}`;
}

/** Just the rows — the search box re-renders this and nothing else, so it keeps focus. */
function completedRows(q, filter, summary) {
  const rows = completedTickets(q, { filter, query: ui.completedQuery });
  if (!rows.length) {
    return completedTickets(q, { filter }).length
      ? '<div class="hold-empty">No completed tickets match.</div>'
      : html`<div class="hold-empty">Nothing completed in the last ${closedWindowDays(summary)} days.</div>`;
  }
  return rows.map((t) => {
    const what = t.machine_owner === 'WSS'
      ? html`<span class="unit-serial">#${t.serial}</span> ${t.equipment || ''}`
      : html`${t.equipment || '—'}`;
    const docs = Array.isArray(t.docs) ? t.docs.length : 0;
    return html`
      <a class="drow lead-closed done-ticket" href="#/ticket/${raw(enc(t.ticket))}">
        <div class="drow-top">
          <span class="drow-what">${t.customer || '—'}</span>
          ${raw(chip(t.ticket, 'out'))}
        </div>
        <div class="drow-meta">${raw(what)}${t.closed ? raw(html` · Closed ${fmtDateFull(t.closed)}`) : ''}${t.close_reason === 'NO-RESPONSE' ? raw(html` · <span class="muted">no response</span>`) : ''}${t.assigned ? raw(html` <span class="who" title="${t.assigned}">${String(t.assigned).slice(0, 1)}</span>`) : ''}${docs ? raw(html` <span class="doc-n" title="${docs} document${docs > 1 ? 's' : ''}">📎${docs}</span>`) : ''}</div>
      </a>`;
  }).join('');
}

/**
 * Service Pipeline widget (D43) — a sibling of the Fleet Status board, same
 * card and row anatomy. Customer machines only; fleet repairs are what the
 * board is for, which the caption says out loud when both are on screen.
 * Rows are buttons: tapping one scrolls the kanban to that column.
 */
function pipelineView(withCaption) {
  const p = pipeline(serviceQueue());
  // D79: "2 ordered · 1 in transit" under Waiting on parts — its own button
  // (never nested in the row's), a door to the 📦 Parts tracker.
  const orders = pipelineOrderChip(serviceQueue());
  const rows = p.rows.map((r) => html`
    <button type="button" class="brow pipe-${r.color}${r.count ? '' : ' zero'}" data-pipe="${r.stage}">
      <span class="brow-l">${r.label}</span>
      <span class="brow-n">${r.count}</span>
      <span class="brow-track"><span class="brow-fill" style="width:${r.pct}%"></span></span>
      <span class="brow-p">${r.pct}%</span>
    </button>${r.stage === 'WAITING-ON-PARTS' && orders
      ? raw(html`<button type="button" class="pipe-orders" data-orders-jump="1" aria-label="Customer parts orders: ${orders} — open the Parts tracker">🔩 ${orders}</button>`) : ''}`);
  return html`
    <section class="board pipe" aria-label="Service pipeline — customer machines">
      <div class="board-h">
        <span>Service pipeline</span>
        <span class="pills">
          <span class="c">${p.open} open</span>
          ${p.closedThisWeek ? raw(html`<span class="c muted">${p.closedThisWeek} closed this week</span>`) : ''}
        </span>
      </div>
      ${withCaption ? raw('<div class="board-cap">Customer machines · fleet repairs are on the board above</div>') : ''}
      ${raw(rows.join(''))}
      ${raw(dormantRow(serviceQueue(), ui.ticketFilter, serviceSummary()))}
      ${raw(completedRow(serviceQueue(), ui.ticketFilter, serviceSummary()))}
    </section>`;
}

/** City from a free-text site line ("3939 W McKinley Ave, Milwaukee, WI 53208" -> "Milwaukee").
 *  We only service Wisconsin, so the state is noise on a tile; drop it. Null when we can't tell. */
function siteCity(site) {
  if (!site) return null;
  let s = String(site).replace(/\(.*?\)/g, ' ').replace(/[—–].*$/, ' ');
  const m = s.match(/^(.*)[,\s]+(WI|Wisconsin)\b/i); // greedy: the LAST WI, not 'E Wisconsin Ave'
  if (!m) return /^[A-Za-z][A-Za-z .'-]{1,30}$/.test(s.trim()) ? s.trim() : null; // a bare city typed into the form
  const parts = m[1].split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  let city = parts[parts.length - 1];
  // "815 Park Avenue Columbus" — no comma before the city; keep the last word.
  if (/^\d/.test(city) || /\b(ave|avenue|st|street|dr|drive|rd|road|blvd|pkwy|parkway|ln|lane|way|ct|hwy)\.?$/i.test(city)) {
    const w = city.split(/\s+/); city = w[w.length - 1];
    if (/^\d/.test(city) || /^(ave|avenue|st|street|dr|drive|rd|road|blvd|pkwy|parkway|ln|lane|way|ct|hwy)\.?$/i.test(city)) return null;
  }
  return city.replace(/\.$/, '') || null;
}

function ticketCard(t) {
  const moves = dispatchFor(dispatchRows(), t.ticket);
  const hasMove = moves.some((r) => r.status !== 'DONE');
  const pend = pendingForTicket(t.ticket);
  const closed = t.status === 'CLOSED';
  // A fleet machine is identified by its serial; a customer's by whatever they told us.
  const what = t.machine_owner === 'WSS'
    ? html`<span class="unit-serial">#${t.serial}</span> ${t.equipment || ''}`
    : html`${t.equipment || '—'}`;
  // D92: a fleet ticket with a work order on its serial carries the W-number —
  // the work order never gets a card of its own while it has a ticket.
  const fu = t.machine_owner === 'WSS' && t.serial ? unitBySerial(t.serial) : null;
  const woId = fu && fu.work_order ? fu.work_order : null;
  return html`
    <a class="kan-card pri-${t.priority || 'MEDIUM'}${closed ? ' closed' : ''}" href="#/ticket/${raw(enc(t.ticket))}">
      <div class="kan-row">
        <span class="kan-t">${t.customer || '—'}</span>
        <span class="kan-age">${t.age_days != null ? `${t.age_days}d` : ''}</span>
      </div>
      <div class="kan-eq">${raw(what)}</div>
      <div class="kan-issue">${t.issue || ''}</div>
      <div class="kan-foot">
        <span class="kan-id">${t.ticket}</span>
        ${t.assigned ? raw(html`<span class="who" title="${t.assigned}">${String(t.assigned).slice(0, 1)}</span>`) : ''}
        ${hasMove ? raw('<span class="truck" title="has a truck move">🚚</span>') : ''}
        ${woId ? raw(html`<span class="kan-wo" title="work order ${woId}">🔧 ${woId}</span>`) : ''}
        ${t.damage_wo ? raw(html`<span class="kan-dmg" title="rental damage from ${t.damage_wo}">💥 Rental damage · from ${t.damage_wo}</span>`) : ''}
        ${siteCity(t.site) ? raw(html`<span class="kan-city" title="${t.site}">${siteCity(t.site)}</span>`) : ''}
        ${pend.length ? raw('<span class="kan-pend">⏳</span>') : ''}
      </div>
    </a>`;
}

/**
 * D92 — a fleet work order with no ticket, drawn as an OUTLINED card so it
 * reads as "ours, nobody gets billed" beside the solid ticket cards. The
 * column it sits in is derived (service.js woStage); there is no stage picker
 * because there is no stage to pick — order a part, log hours, set a date, or
 * close it, and it moves by itself. Tap → the work order.
 */
function woCard(w) {
  const u = unitBySerial(w.serial);
  const pend = pendingForWo(state.pending, w.id);
  const onRent = u && u.unit_state === 'ON-RENT' && u.customer;
  const ins = w.inspection && w.inspection.status;
  const late = typeof w.scheduled_in_days === 'number' && w.scheduled_in_days < 0;
  const site = woSite(u, agreements());                                   // D108: where it is when it's out
  const city = site && siteCity(site.address);
  return html`
    <a class="kan-card wo-card" href="#/wo/${raw(enc(w.id))}">
      <div class="kan-row">
        <span class="kan-t">${onRent ? u.customer : 'WSS shop'}</span>
        <span class="kan-age">${typeof w.age_days === 'number' ? ageText(w.age_days) : ''}</span>
      </div>
      <div class="kan-eq"><span class="unit-serial">#${w.serial}</span> ${u ? unitName(u) : w.asset_item || ''}</div>
      <div class="kan-issue">${PURPOSE_LABEL[w.purpose] || w.purpose || 'Work order'}${onRent ? ' · on rent' : ''}${w.note ? ` — ${w.note}` : ''}</div>
      <div class="kan-foot">
        <span class="kan-id">🔧 ${w.id}</span>
        ${w.scheduled ? raw(html`<span class="kan-sched${late ? ' late' : ''}" title="scheduled">📅 ${fmtMD(w.scheduled)}${w.scheduled_tech ? ` · ${w.scheduled_tech}` : ''}</span>`) : ''}
        ${(Number(w.parts_open) || 0) > 0 ? raw(html`<span class="kan-parts">🔩 ${w.parts_open}</span>`) : ''}
        ${ins === 'PENDING' ? raw('<span class="kan-insp" title="inspection pending">📋</span>') : ''}
        ${raw(woCardDamage(w))}
        ${city ? raw(html`<span class="kan-city" title="${site.address}">${city}</span>`) : ''}
        ${pend.length ? raw('<span class="kan-pend">⏳</span>') : ''}
      </div>
    </a>`;
}

/** D126 — the WO card's foot: `💥 damage · 2 parts · 6 h → Acme` (amber with no renter), or `💥 billed → S1063`. */
function woCardDamage(w) {
  const d = damageLine(w);
  if (!d) return '';
  const text = d.billed ? d.text : d.renter ? `${d.text} → ${d.renter}` : `${d.text} · no renter on record`;
  return html`<span class="kan-dmg${d.billed || d.renter ? '' : ' warn'}">${text}</span>`;
}

/** D108 — a contact's phone (tap to call) · email (tap to mail); '' when neither. */
function reachLinks(c) {
  if (!c) return '';
  const tel = telTarget(c.phone);
  return [
    c.phone ? (tel ? html`<a href="tel:${raw(encodeURIComponent(tel))}">${c.phone}</a>` : html`${c.phone}`) : '',
    c.email ? html`<a href="mailto:${raw(encodeURIComponent(c.email))}">${c.email}</a>` : '',
  ].filter(Boolean).join(' · ');
}

/**
 * D108 — the "On site" card on a work order whose machine is out: customer,
 * the job-site address (+ Navigate by the engine's coordinate), and the
 * agreement's contact with tap-to-call / tap-to-mail. Null → nothing drawn:
 * a machine in the shop has no site.
 */
function woSiteCard(s) {
  if (!s) return '';
  const nav = s.geo ? navUrl(s.geo.lat, s.geo.lng) : null;
  const c = s.contact;
  const reach = reachLinks(c);
  const who = s.hasAgreement
    ? raw(html`<a href="#/agreement/${raw(enc(String(s.agreement)))}">${s.customer || '—'}</a> · ${String(s.agreement)}`)
    : (s.customer || '');
  const stateWord = { 'ON-RENT': 'on rent', 'ON-DEMO': 'on demo', 'LOANER-OUT': 'on loan' }[s.state] || '';
  return html`
    <h2>On site${stateWord ? raw(html` <span class="count">${stateWord}</span>`) : ''}</h2>
    <div class="card wo-site"><dl class="kv">
      ${raw(kvRow('Customer', who))}
      ${raw(kvRow('Site', s.address))}
      ${raw(kvRow(c && c.source === 'site' ? 'Site contact' : 'Contact', c && c.name))}
      ${raw(kvRow('Reach them', reach ? raw(reach) : ''))}
    </dl>
    ${nav ? raw(html`<div class="actions row"><a class="btn ghost" href="${nav}" target="_blank" rel="noopener noreferrer">📍 Navigate</a></div>`) : ''}
    </div>`;
}

/** The one write with no id of its own (§8). Badged, never counted as truth. */
function pendingTicketCard(e) {
  const p = pl(e);
  return html`
    <div class="kan-card pending-card">
      <div class="kan-row"><span class="kan-t">⏳ NEW — ${p.customer || '—'}</span></div>
      <div class="kan-eq">${p.equipment || (p.serial ? `#${p.serial}` : '')}</div>
      <div class="kan-issue">${p.issue || ''}</div>
      <div class="kan-foot"><span class="kan-pend">applies at the next run</span></div>
      ${raw(undoControl(e))}
    </div>`;
}

/* ---- + New ticket (any role) ---- */

function unitOptions(selected) {
  return units().filter((u) => u.unit_state !== 'RETIRED')
    .sort((a, b) => String(a.serial).localeCompare(String(b.serial)))
    .map((u) => html`<option value="${u.serial}"${String(u.serial) === String(selected || '') ? raw(' selected') : ''}>#${u.serial} — ${unitName(u)}${u.customer ? raw(html` (${u.customer})`) : ''}</option>`)
    .join('');
}

/** A segmented control backed by a hidden input, so the value survives no JS state. */
function toggle(field, options, value) {
  const btns = options.map(([v, label]) =>
    html`<button type="button" class="tg${v === value ? ' on' : ''}" data-val="${v}">${label}</button>`).join('');
  return html`<div class="toggle" data-toggle="${field}">${raw(btns)}</div>
    <input type="hidden" name="${field}" value="${value}">`;
}

function newTicketForm() {
  return html`
    <form class="write sheet" data-action="ticket_open">
      <label>Whose machine?</label>
      ${raw(toggle('machine_owner', [['CUSTOMER', "Customer's"], ['WSS', 'Ours (fleet)']], 'CUSTOMER'))}

      <div data-when="machine_owner=CUSTOMER">
        <label for="nt-cust">Customer</label>
        <input id="nt-cust" name="customer" autocomplete="off">
        <label for="nt-eq">Equipment</label>
        <input id="nt-eq" name="equipment" placeholder="brand / model / serial if you have it" autocomplete="off">
        <div class="hint" data-hint="fleet" hidden></div>
      </div>
      <div data-when="machine_owner=WSS" hidden>
        <label for="nt-unit">Which unit</label>
        <select id="nt-unit" name="serial">${raw(unitOptions())}</select>
        <div class="form-note">A unit out on rent can need a ticket too — the list holds everything but retired.</div>
      </div>

      <label for="nt-issue">What's wrong</label>
      <textarea id="nt-issue" name="issue" required placeholder="what it's doing, what the customer said"></textarea>

      <label>Where is it?</label>
      ${raw(toggle('location', [['AT-CUSTOMER', 'At the customer'], ['IN-SHOP', 'In our shop']], 'IN-SHOP'))}

      <div data-when="location=AT-CUSTOMER" hidden>
        <label>Getting it here</label>
        ${raw(toggle('intake_move', [['NONE', "We'll go to it"], ['PICKUP', 'We pick it up'], ['CUSTOMER-DROP', "They're dropping it off"]], 'NONE'))}
      </div>

      <label>Getting it back</label>
      ${raw(toggle('return_move', [['NONE', 'Done on site / n.a.'], ['DELIVER', 'We deliver it back'], ['CUSTOMER-PICKUP', "They'll pick it up"]], 'NONE'))}

      <label>Priority</label>
      ${raw(toggle('priority', [['HIGH', 'High'], ['MEDIUM', 'Medium'], ['LOW', 'Low']], 'MEDIUM'))}

      <label for="nt-site">Site address</label>
      <input id="nt-site" name="site" placeholder="optional — needed if a truck is going" autocomplete="off">
      <div class="hint" data-hint="site" hidden>A truck is going — put the address in so the driver isn't calling around.</div>

      ${raw(sheetButtons('Open the ticket'))}
      <div class="form-note">A proposal. The engine assigns the ticket number at the next run.</div>
    </form>`;
}

const sheetButtons = (label, disabled = false) => html`
  <div class="actions row">
    <button class="btn" type="submit"${disabled ? raw(' disabled') : ''}>${label}</button>
    <button class="btn ghost" type="button" data-sheet-close="1">Cancel</button>
  </div>`;

/* ---- ticket detail ---- */

/** D128: "📇 Customer history" on a customer's ticket — an exact name/company match in the D115 index (cached). */
function ticketCustomerRow(t) {
  if (!t || t.machine_owner !== 'CUSTOMER' || !(state.me && state.me.role && state.me.role !== 'intake')) return '';
  if (custIdx.state === 'idle') startCustomers();   // the D115 load: the 24 h localStorage copy first, the Worker only when it has none
  const link = ticketCustomerLink(t, custIdx.state === 'ready' ? custIdx.data : null);
  return link ? html`<div class="cu-hist"><a href="${raw(link.href)}">${link.label}</a></div>` : '';
}

function viewTicket(id) {
  const t = ticketById(id);
  if (!t) {
    return html`<a class="crumb" href="#/service">‹ Service</a>
      ${raw(emptyState('Ticket not found.', 'It may have closed and left the snapshot.'))}`;
  }
  const u = t.serial ? unitBySerial(t.serial) : null;
  const moves = dispatchFor(dispatchRows(), t.ticket);
  const pend = pendingForTicket(t.ticket);
  const gaps = missingMoves(t, moves);
  const canWork = role() === 'service' || role() === 'owner';

  const q = t.quote && typeof t.quote === 'object' ? t.quote : null;

  return html`
    <a class="crumb" href="#/service">‹ Service</a>
    ${raw(msgBlock())}
    <div class="detail-head">
      <div class="h">${t.customer || '—'}</div>
      <div class="s"><span class="unit-serial">${t.ticket}</span> · ${t.equipment || '—'}</div>
      <div class="chips">
        ${raw(chip(STAGE_LABEL[t.stage] || t.stage, 'stage'))}
        ${raw(chip(PRI_LABEL[t.priority] || t.priority || '—', `pri-chip pri-${t.priority || 'MEDIUM'}`))}
        ${raw(chip(t.machine_owner === 'WSS' ? 'Our machine' : "Customer's machine", t.machine_owner === 'WSS' ? 'rent' : 'out'))}
        ${t.status === 'CLOSED' ? raw(chip(t.close_reason === 'NO-RESPONSE' ? 'CLOSED · no response' : 'CLOSED', 'ok')) : ''}
        ${isDormant(t) ? raw(chip('💤 Dormant', 'warn')) : ''}
        ${/* D69: read-only — the work orders on this ticket (or its unit's open one), each with its sheet. */
          raw(ticketWoChips(t, u))}
        ${t.damage_wo ? raw(html`<a class="chip dmg" href="#/wo/${raw(enc(t.damage_wo))}">💥 Rental damage · from ${t.damage_wo}</a>`) : ''}
        ${pend.length ? raw(chip(`⏳ ${pend.length} pending`, 'pending')) : ''}
      </div>
      ${raw(ticketCustomerRow(t))}
    </div>${raw(orderBlock(t))}

    ${pend.length ? raw(html`<div class="note"><strong>⏳ ${pend.length} pending change${pend.length > 1 ? 's' : ''}</strong>
      ${raw(pend.map((e) => html`<div class="pend-row"><span>${describeUpdate(e)} — by ${e.actor || 'someone'}</span>${raw(undoControl(e))}</div>`).join(''))}
      <div style="margin-top:6px">Applies at the next run — the board still shows the current truth.</div></div>`) : ''}

    <h2>Ticket</h2>
    <div class="card"><dl class="kv">
      ${raw(kvRow('Issue', t.issue))}
      ${raw(kvRow('Machine', u
        ? raw(html`<a href="#/unit/${raw(enc(u.serial))}">#${u.serial} ${unitName(u)}</a>`)
        : (t.equipment || '')))}
      ${raw(kvRow('Where', t.location === 'AT-CUSTOMER' ? 'At the customer' : 'In our shop'))}
      ${raw(kvRow('Site', t.site))}
      ${raw(kvRow('Assigned', t.assigned))}
      ${raw(kvRow('Scheduled', fmtDateFull(t.scheduled)))}
      ${raw(kvRow('Opened', `${fmtDateFull(t.opened)}${t.opened_by ? ` by ${t.opened_by}` : ''}`))}
      ${raw(kvRow('In this stage since', `${fmtDateFull(t.stage_since)}${t.age_in_stage_days != null ? ` · ${t.age_in_stage_days}d in stage` : ''}${t.age_days != null ? ` · ${t.age_days}d old` : ''}`))}
      ${typeof t.waiting_days === 'number' ? raw(kvRow('Customer quiet', `${t.waiting_days} day${t.waiting_days === 1 ? '' : 's'}${isDormant(t) ? ' · dormant, off the board' : ''} · closes itself in ${closesInDays(t, serviceSummary())}d without a reply`)) : ''}
      ${raw(kvRow('Getting it here', MOVE_LABEL[t.intake_move] || t.intake_move))}
      ${raw(kvRow('Getting it back', MOVE_LABEL[t.return_move] || t.return_move))}
      ${q ? raw(kvRow('Quote', `${q.number ? q.number + ' · ' : ''}${fmtMoney(q.amount)}${q.approved ? ' · approved ' + fmtDate(q.approved) : q.sent ? ' · sent ' + fmtDate(q.sent) : ''}`)) : ''}
      ${!q && t.quote != null ? raw(kvRow('Quote', fmtMoney(t.quote), 'num')) : ''}
      ${raw(kvRow('Parts', t.parts))}
      ${raw(kvRow('Machinio', t.machinio_ref))}
      ${t.closed ? raw(kvRow('Closed', fmtDateFull(t.closed))) : ''}
    </dl></div>

    ${raw(ticketLaborCard(t, canWork))}
    ${raw(docsSection(t, t.ticket))}
    ${raw(notesSection(t, pend))}
    ${raw(stagePicker(t, canWork))}
    ${raw(ticketActions(t))}
    ${raw(ticketMoves(t, moves, gaps))}`;
}

/** A one-line English rendering of a pending ticket_update, whatever it carried. */
function describeUpdate(e) {
  if (e.action === 'doc_detach') return describeDetach(e);
  const p = pl(e);
  if (e.action === 'ticket_labor') return `${fmtHours(p.hours)} h${laborKindOf(p) === 'TRAVEL' ? ' travel' : ''} logged for ${p.who || 'someone'}`;   // D134
  const bits = [];
  if (p.stage) bits.push(`stage → ${STAGE_LABEL[p.stage] || p.stage}`);
  if (typeof p.hours === 'number') bits.push(`${fmtHours(p.hours)} h labor${p.who ? ` for ${p.who}` : ''}`);   // D134
  if (p.assigned) bits.push(`assigned to ${p.assigned}`);
  if (p.scheduled) bits.push(`scheduled ${fmtDate(p.scheduled)}`);
  if (p.intake_move) bits.push(`intake → ${MOVE_LABEL[p.intake_move] || p.intake_move}`);
  if (p.return_move) bits.push(`return → ${MOVE_LABEL[p.return_move] || p.return_move}`);
  if (p.vendor || p.vendor_ref) bits.push(`order: ${[p.vendor ? (VENDOR_LABEL[p.vendor] || p.vendor) : null, p.vendor_ref].filter(Boolean).join(' · ')}`);
  if (p.order_note) bits.push('order note');
  if (p.note) bits.push('note added');
  return bits.length ? bits.join(', ') : e.action;
}

function stagePicker(t, canWork) {
  const opts = stageOptions(t, role());
  if (!canWork) {
    return html`<h2>Stage</h2>
      <div class="info">${STAGE_LABEL[t.stage] || t.stage}. Techs and Matt move the stage.</div>`;
  }
  const btns = opts.map((o) => html`
    <button type="button" class="stg${o.current ? ' on' : ''}" data-stage="${o.stage}"
      ${o.enabled && !o.current ? '' : raw('disabled')} title="${o.caption || ''}">${o.label}</button>`);
  const caption = opts.find((o) => o.caption && !o.enabled);
  return html`
    <h2>Stage</h2>
    <div class="stages">${raw(btns.join(''))}</div>
    ${caption ? raw(html`<div class="form-note">${caption.caption}</div>`) : ''}
    ${ui.form && ui.form.kind === 'stage' && ui.form.id === t.ticket ? raw(stageForm(t, ui.form.arg)) : ''}`;
}

function stageForm(t, stage) {
  // D79: the WAITING-ON-PARTS move carries the customer parts order — vendor,
  // ref, and THIS sheet's note goes out as `order_note`, not `note`.
  const parts = stage === 'WAITING-ON-PARTS';
  // D134: a move into READY-TO-INVOICE / COMPLETE on a ticket whose pool is
  // empty asks for hours — required (the button off until they're in) only from
  // the engine's date and never of the owner (H5), optional otherwise.
  const snap = state.snapshot;
  const ask = askHoursOnMove(snap, t, stage, pendingTicketHours(state.pending, t.ticket).length);
  const required = ask && hoursRequiredOnMove(snap, todayCentral(), role());
  return html`
    <form class="write sheet" data-action="ticket_update" data-id="${t.ticket}" data-mode="stage"${required ? raw(' data-hours-gate="1"') : ''}>
      <input type="hidden" name="stage" value="${stage}">
      ${parts ? raw(orderFields(orderOf(t))) : raw(html`
      <label for="sf-note">Move to ${STAGE_LABEL[stage] || stage} — note (optional)</label>
      <textarea id="sf-note" name="note" placeholder="what you found, what you did"></textarea>`)}
      ${ask ? raw(html`<div class="hours-field">${raw(hoursStepper('hours', `Hours on this job${required ? '' : ' (optional)'}`, 0))}
        <div class="form-note">Quarter hours — logged as labor for you, today.</div></div>`) : ''}
      ${raw(sheetButtons(`Move to ${STAGE_LABEL[stage] || stage}`, required))}
    </form>`;
}

/**
 * D134 — the work order's Labor card, on a ticket: the ticket's own entries,
 * one read-only line per tied work order (`from W1003 · 2 h`), the total (the
 * H3 pool, the engine's), and + Hours (techs + Matt, OPEN tickets). Drawn only
 * off a D134 snapshot — an older one shows the page as it was (H10).
 */
function ticketLaborCard(t, canWork) {
  const snap = state.snapshot;
  if (!hoursLive(snap)) return '';
  const own = ticketLabor(t);
  const fromWo = linkedWoHours(t, workOrders());
  const pend = state.pending.filter((e) => e.action === 'ticket_labor' && pl(e).ticket === t.ticket);
  const rows = own.map(laborRow).concat(fromWo.map((w) => html`
    <div class="lrow from-wo"><a class="lrow-w" href="#/wo/${raw(enc(w.id))}">${w.text}</a></div>`))
    .concat(pend.map((e) => html`<div class="lrow pending"><span class="row-pending">⏳ ${describeUpdate(e)} — lands at the next run</span></div>`));
  const canLog = canWork && (t.status === 'OPEN' || (t.status === 'CLOSED' && role() === 'owner'));   // D154: the owner adds hours after the close
  return html`
    <h2>Labor · ${fmtHours(ticketHours(t))} h</h2>
    <div class="card dlist">
      ${rows.length ? raw(rows.join('')) : raw('<div class="hold-empty">No hours logged yet.</div>')}
    </div>
    ${canLog ? raw(html`<div class="actions row"><button class="btn ghost" type="button" data-sheet="t-labor" data-id="${t.ticket}">+ Hours</button></div>`) : ''}
    ${canLog && sheetOpen('t-labor', t.ticket) ? raw(ticketLaborForm(t)) : ''}`;
}

/** D134 H1 — + Hours on a ticket: the work order's + Log hours sheet, no damage toggle. */
function ticketLaborForm(t) {
  const today = todayCentral();
  const me = state.me && DRIVERS.includes(state.me.name) ? state.me.name : DRIVERS[0];
  return html`
    <form class="write sheet" data-action="ticket_labor" data-id="${t.ticket}">
      <div class="form-note">Drive time and time on the machine go in separately — quarter hours.</div>
      <label for="wl-date">Day</label>
      <input id="wl-date" name="date" type="date" value="${today}" max="${today}" required>
      <div class="form-note">The day the work happened.</div>
      ${raw(hoursStepper('travel', 'Travel (drive time)', 0))}
      ${raw(hoursStepper('labor', 'Labor (on the machine)', 1))}
      <label>Who</label>
      ${raw(toggle('who', DRIVERS.map((n) => [n, n]), me))}
      <label for="wl-note">Note (optional)</label>
      <textarea id="wl-note" name="note" maxlength="200" placeholder="what got done"></textarea>
      ${raw(sheetButtons('Log the hours'))}
      <div class="form-note">Hours only — the shop rate lives in the vault, not on the phone.</div>
    </form>`;
}

/** Note / Assign / Schedule — any role (§3.3). */
function ticketActions(t) {
  const open = ui.form && ui.form.id === t.ticket ? ui.form.kind : null;
  return html`
    <h2>Update</h2>
    <div class="actions row">
      <button class="btn ghost" type="button" data-sheet="note" data-id="${t.ticket}">Add a note</button>
      <button class="btn ghost" type="button" data-sheet="assign" data-id="${t.ticket}">Assign</button>
      <button class="btn ghost" type="button" data-sheet="schedule" data-id="${t.ticket}">Schedule</button>
    </div>
    ${open === 'note' ? raw(html`
      <form class="write sheet" data-action="ticket_update" data-id="${t.ticket}" data-mode="note">
        <label for="tn-note">Note</label>
        <textarea id="tn-note" name="note" required placeholder="what happened"></textarea>
        ${raw(sheetButtons('Add the note'))}
      </form>`) : ''}
    ${open === 'assign' ? raw(html`
      <form class="write sheet" data-action="ticket_update" data-id="${t.ticket}" data-mode="assign">
        <label>Who's on it</label>
        ${raw(toggle('assigned', DRIVERS.map((n) => [n, n]), t.assigned && DRIVERS.includes(t.assigned) ? t.assigned : DRIVERS[0]))}
        ${raw(sheetButtons('Assign'))}
      </form>`) : ''}
    ${open === 'schedule' ? raw(html`
      <form class="write sheet" data-action="ticket_update" data-id="${t.ticket}" data-mode="schedule">
        <label for="ts-date">Day</label>
        <input id="ts-date" name="scheduled" type="date" value="${t.scheduled && isDateStr(t.scheduled) ? t.scheduled : todayCentral()}" required>
        ${raw(sheetButtons('Schedule it'))}
      </form>`) : ''}`;
}

/** The ticket's truck moves, plus the offer to book one the ticket says it lacks. */
function ticketMoves(t, moves, gaps) {
  const rows = moves.map((r) => dispatchRow(r, { compact: true }));
  const offers = [];
  if (gaps.intake) offers.push(html`<button class="btn ghost" type="button" data-move="intake" data-id="${t.ticket}">Add a pick-up</button>`);
  if (gaps.ret) offers.push(html`<button class="btn ghost" type="button" data-move="return" data-id="${t.ticket}">Add a return delivery</button>`);
  return html`
    <h2>Moves</h2>
    <div class="card dlist">
      ${rows.length ? raw(rows.join('')) : raw('<div class="hold-empty">No truck runs on this ticket.</div>')}
    </div>
    ${offers.length ? raw(html`<div class="actions row">${raw(offers.join(''))}</div>`) : ''}
    ${ui.form && ui.form.kind === 'move' && ui.form.id === t.ticket ? raw(moveForm(t, ui.form.arg)) : ''}`;
}

/** Booking a missing move is a ticket_update — the engine spawns the row (§3.3). */
function moveForm(t, which) {
  const intake = which === 'intake';
  const field = intake ? 'intake_move' : 'return_move';
  const opts = intake ? [['PICKUP', 'We pick it up'], ['CUSTOMER-DROP', "They're dropping it off"]]
    : [['DELIVER', 'We deliver it back'], ['CUSTOMER-PICKUP', "They'll pick it up"]];
  return html`
    <form class="write sheet" data-action="ticket_update" data-id="${t.ticket}" data-mode="move">
      <label>${intake ? 'Getting it here' : 'Getting it back'}</label>
      ${raw(toggle(field, opts, opts[0][0]))}
      ${raw(sheetButtons('Book it'))}
      <div class="form-note">The engine puts the run on the Dispatch board at the next run.</div>
    </form>`;
}

/**
 * D69 §6 — the ticket's work-order chips: `🔧 W1003 · 📋 2 ⚑` (a DONE sheet),
 * `· 📋 skipped`, `· 📋 pending`. The work orders the engine linked to this
 * ticket, plus the unit's open one if it isn't among them.
 */
function ticketWoChips(t, u) {
  const list = workOrders().filter((w) => w.ticket === t.ticket);
  if (u && u.work_order && !list.some((w) => w.id === u.work_order)) {
    list.push(woById(workOrders(), u.work_order) || { id: u.work_order, inspection: u.wo_inspection ? { status: u.wo_inspection } : null });
  }
  return list.map((w) => {
    const b = blockOf(w);
    const sh = b.status === 'DONE' ? (b.flags ? flagsText(b.flags, fixedCount(b)) : '✓') : b.status === 'SKIPPED' ? 'skipped' : 'pending';   // D132
    return html`<a class="chip wo" href="#/wo/${raw(enc(w.id))}">🔧 ${w.id} · 📋 ${sh}</a>`;
  }).join('');
}

/* ========================================================= work order == */

/**
 * `#/wo/W1001` (D65 §5, D69 §4) — one record per touch. Top to bottom: the
 * header ("PO W1001", big — the number Matt reads to the vendor and the tech
 * looks for on the box), the 📋 inspection sheet, parts, labor, close, log.
 *
 * `#/wo/new/<serial>` is the same page for a work order opened on this phone
 * that the engine hasn't numbered yet: the sheet is born with the work order,
 * so the tech starts typing at once (D69 §2 serial fallback — every verb but
 * OPEN may go out keyed on the serial). When the number lands the page moves
 * to `#/wo/W…` and carries anything unsaved across.
 *
 * NO RATE, NO DOLLARS, NO COST COLUMN — the snapshot carries none, and when
 * pricing reaches a phone it comes through the owner-only gate (D66+), not here.
 */
const woArg = () => {
  const m = /^#\/wo\/(.+)$/.exec(window.location.hash || '');
  return m ? m[1] : null;
};
const argForKey = (key) => (key.startsWith('new:') ? `new/${enc(key.slice(4))}` : enc(key));
const mineOnly = (list) => list.filter((e) => e.actor === meName());
const isInspect = (e, ...steps) => !!e && e.action === 'work_order' && pl(e).action === 'INSPECT' && (!steps.length || steps.includes(pl(e).step));

/**
 * What a sheet the engine hasn't written anything into yet starts as — the
 * engine's own derivation (class / body style from the category) and, for the
 * battery, the unit's last DONE sheet (the engine prefills from the unit's
 * battery memo, which that sheet wrote). A default the tech may flip.
 */
function sheetDefaults(u) {
  if (!u) return {};
  const prior = workOrders().filter((w) => String(w.serial) === String(u.serial))
    .map((w) => ({ w, b: blockOf(w) }))
    .filter(({ b }) => b.status === 'DONE' && b.battery && b.battery.type)
    .sort((x, y) => String(y.b.done || '').localeCompare(String(x.b.done || '')))[0];
  return { ...deriveProfile(u.category), battery: prior ? prior.b.battery : null };
}

/**
 * Everything the page and the sheet's save path need, from the route's
 * argument. WHAT IS ON SCREEN, in layers, bottom to top:
 *   1. the work order's `inspection` block (the vault's truth) — or, for a NEW
 *      work order, the defaults the engine will derive;
 *   2. the still-pending INSPECT SAVEs, in the order they were made — badged
 *      pending, never drawn as applied;
 *   3. what's been typed on this page and not saved yet (`sheetLocal`).
 * A pending Done / No inspection LOCKS the sheet: a later save would land
 * after it, and the engine refuses a save on a settled sheet.
 */
function woCtx(arg) {
  const lib = checklist();
  if (arg.startsWith('new/')) {
    const serial = decodeURIComponent(arg.slice(4));
    const key = `new:${serial}`;
    const u = unitBySerial(serial);
    if (u && u.work_order) return { key, serial, u, redirect: u.work_order };
    const opens = pendingOpenFor(state.pending, serial).sort(byTs);
    const mine = mineOnly(opens);
    const openEvt = (mine.length ? mine : opens).slice(-1)[0] || null;
    if (!openEvt) return { key, serial, u, isNew: true, missing: true };
    const bySerial = woPendingBySerial(state.pending, serial).sort(byTs);
    let sheet = sheetFrom(null, sheetDefaults(u));
    for (const e of bySerial) if (isInspect(e, 'SAVE', 'DONE')) sheet = overlay(sheet, pl(e));
    const locked = bySerial.find((e) => isInspect(e, 'DONE', 'SKIP')) || null;
    const editable = mine.length > 0 && !locked;
    return { key, serial, u, isNew: true, isOpen: true, openEvt, purpose: pl(openEvt).purpose || null,
      pend: opens.concat(bySerial).sort(byTs), locked, lib, editable, log: [], applied: new Map(),
      sheet: withEdits(key, sheet, editable) };
  }
  const id = decodeURIComponent(arg);
  const wo = woById(workOrders(), id);
  if (!wo) return { key: id, id, missing: true };
  const u = unitBySerial(wo.serial);
  const isOpen = wo.status !== 'CLOSED';
  // An OPEN work order also owns anything still pending against its serial from before it was numbered.
  const pend = pendingForWo(state.pending, id).concat(isOpen ? woPendingBySerial(state.pending, wo.serial) : []).sort(byTs);
  const block = blockOf(wo);
  // A pre-D69 row (a string I-number or null) is a blank PENDING sheet — derive like a new one.
  let sheet = sheetFrom(block, 'legacy' in block ? sheetDefaults(u) : {});
  if (sheet.status === 'PENDING') for (const e of pend) if (isInspect(e, 'SAVE', 'DONE')) sheet = overlay(sheet, pl(e));
  const locked = sheet.status === 'PENDING' ? pend.find((e) => isInspect(e, 'DONE', 'SKIP')) || null : null;
  const editable = isOpen && sheet.status === 'PENDING' && !locked;
  // D132: the rows as the VAULT holds them — a repaired stamp is drawn only off these, never off a local edit.
  const applied = new Map((Array.isArray(block.items) ? block.items : []).filter((i) => i && i.id).map((i) => [i.id, i]));
  return { key: id, id, wo, u, serial: wo.serial, isOpen, purpose: wo.purpose, pend, locked, lib, editable, applied,
    log: Array.isArray(wo.log) ? wo.log.filter(Boolean) : [], sheet: withEdits(id, sheet, editable) };
}

/** The NEW work order got its number: carry anything unsaved across to it. */
function migrateNew(key, id) {
  const l = sheetLocal.get(key);
  if (!l) return;
  sheetLocal.delete(key);
  const into = localFor(id);
  into.edits = { ...l.edits, ...into.edits };
  for (const k of l.dirty) if (SECTION_KEYS.includes(k)) into.dirty.add(k);
  for (const n of l.notes) into.notes.add(n);
  if (into.dirty.size) into.status = 'dirty';
}

function viewWorkOrder(arg) {
  const c = woCtx(arg);
  if (c.redirect) {
    migrateNew(c.key, c.redirect);
    window.location.replace(`#/wo/${enc(c.redirect)}`);
    return html`<div class="loading">Opening ${c.redirect}…</div>`;
  }
  const u = c.u || (c.serial ? unitBySerial(c.serial) : null);
  const crumb = html`<a class="crumb" href="${u ? raw(`#/unit/${enc(u.serial)}`) : '#/'}">‹ ${u ? unitName(u) : 'Fleet'}</a>`;
  if (c.missing) {
    return html`${raw(crumb)}${raw(emptyState('Work order not found.', c.isNew
      ? 'Nothing is open on this unit — open one from the unit page (Work order).'
      : 'A closed one leaves after 30 days; a new one gets its W-number at the next run.'))}`;
  }
  return c.isNew ? viewNewWorkOrder(c, crumb) : viewNumberedWorkOrder(c, crumb);
}

/** D132: a row id → its library label, for the pending FIX copy. */
const rowLabel = (id) => { const r = rowIndex(checklist() || []).get(id); return (r && r.label) || id; };
const pendRow = (e) => html`<div class="pend-row"><span>${describeWoEvent(e, rowLabel)} — by ${e.actor || 'someone'}</span>${raw(undoControl(e))}</div>`;

function viewNumberedWorkOrder(c, crumb) {
  const { wo, u, pend } = c;
  const isOpen = c.isOpen;
  const parts = Array.isArray(wo.parts) ? wo.parts.filter(Boolean) : [];
  const labor = laborOf(wo);
  const me = meName();
  const statusText = isOpen
    ? `OPEN${typeof wo.age_days === 'number' ? ` ${ageText(wo.age_days)}` : ''}`
    : `CLOSED${wo.closed ? ` ${fmtDate(wo.closed)}` : ''}`;

  const partRows = parts.map((part) => woPartRow(wo, part, pend, me)).join('');
  const log = c.log.slice().reverse();
  const sheetPend = pend.filter((e) => isInspect(e));
  const otherPend = pend.filter((e) => !isInspect(e));

  return html`
    ${raw(crumb)}
    ${raw(msgBlock())}
    <div class="detail-head">
      <div class="po-big">PO <span>${wo.id}</span></div>
      <div class="s">${wo.id} · ${wo.asset_item || `#${wo.serial}`} · ${PURPOSE_LABEL[wo.purpose] || wo.purpose || '—'} · ${statusText}</div>
      <div class="s">opened by ${wo.opened_by || '—'}${wo.opened ? ` ${fmtMD(wo.opened)}` : ''}</div>
      ${wo.scheduled ? raw(html`<div class="s sched-line${typeof wo.scheduled_in_days === 'number' && wo.scheduled_in_days < 0 ? ' late' : ''}">📅 Scheduled ${fmtDateDow(wo.scheduled)}${wo.scheduled_tech ? ` · ${wo.scheduled_tech}` : ''}</div>`) : ''}
      <div class="chips">
        <a class="chip asset" href="#/unit/${raw(enc(wo.serial))}">#${wo.serial}${u ? ` ${unitName(u)}` : ''}</a>
        ${wo.ticket ? raw(html`<a class="chip wrench" href="#/ticket/${raw(enc(wo.ticket))}">🔧 ${wo.ticket}</a>`) : ''}
        ${raw(damageChip(wo))}
        ${isOpen ? '' : raw(chip('CLOSED', 'ok'))}
        ${pend.length ? raw(chip(`⏳ ${pend.length} pending`, 'pending')) : ''}
      </div>
    </div>

    ${otherPend.length ? raw(html`<div class="note"><strong>⏳ ${otherPend.length} pending change${otherPend.length > 1 ? 's' : ''}</strong>
      ${raw(otherPend.map(pendRow).join(''))}
      <div style="margin-top:6px">Applies at the next run — the page still shows the current truth.</div></div>`) : ''}
    ${wo.note ? raw(html`<div class="note"><strong>Note</strong>${wo.note}</div>`) : ''}
    ${isOpen ? raw(woSiteCard(woSite(u, agreements()))) : ''}

    ${raw(sheetCardHtml(c, sheetPend))}

    <h2>Parts${parts.length ? raw(html` <span class="count">${parts.length}</span>`) : ''}</h2>
    ${raw(woListBanner(wo, parts, isOpen))}
    <div class="card dlist">
      ${parts.length ? raw(partRows) : raw('<div class="hold-empty">No parts on this work order — labor only.</div>')}
    </div>
    ${isOpen ? raw(html`<div class="actions row"><button class="btn ghost" type="button" data-sheet="wo-add" data-id="${c.key}">+ Add parts</button></div>`) : ''}
    ${sheetOpen('wo-add', c.key) ? raw(woAddPartsForm(c)) : ''}

    <h2>Labor · ${fmtHours(wo.hours_total)} h${travelHours(wo) > 0 ? ` · ${fmtHours(travelHours(wo))} travel` : ''}</h2>
    <div class="card dlist">
      ${labor.length ? raw(labor.map(laborRow).join('')) : raw('<div class="hold-empty">No hours logged yet.</div>')}
    </div>
    ${isOpen || role() === 'owner' ? raw(laborButton(c)) : ''}
    ${sheetOpen('wo-labor', c.key) ? raw(woLaborForm(c)) : ''}

    <h2>Schedule</h2>
    <div class="card"><dl class="kv">
      ${raw(kvRow('Date', wo.scheduled ? `${fmtDateDow(wo.scheduled)}${wo.scheduled_tech ? ` · ${wo.scheduled_tech}` : ''}` : 'not set'))}
    </dl></div>
    ${isOpen ? raw(html`<div class="actions row">
      <button class="btn ghost" type="button" data-sheet="wo-sched" data-id="${c.key}">${wo.scheduled ? 'Reschedule' : 'Schedule'}</button>
      ${wo.scheduled ? raw(html`<form class="write inline" data-action="work_order" data-verb="SCHEDULE" data-clear="1" ${raw(woKeyAttr(c))}><button class="btn ghost" type="submit">Clear the date</button></form>`) : ''}
    </div>`) : ''}
    ${sheetOpen('wo-sched', c.key) ? raw(woScheduleForm(c)) : ''}

    <h2>Work order</h2>
    <div class="card"><dl class="kv">
      ${raw(kvRow('PO / work order', wo.id))}
      ${raw(kvRow('Purpose', PURPOSE_LABEL[wo.purpose] || wo.purpose))}
      ${raw(kvRow('Opened', `${fmtDateFull(wo.opened)}${wo.opened_by ? ` by ${wo.opened_by}` : ''}`))}
      ${wo.scheduled ? raw(kvRow('Scheduled', `${fmtDateFull(wo.scheduled)}${wo.scheduled_tech ? ` · ${wo.scheduled_tech}` : ''}`)) : ''}
      ${raw(kvRow('Ticket', wo.ticket ? raw(html`<a href="#/ticket/${raw(enc(wo.ticket))}">🔧 ${wo.ticket}</a>`) : ''))}
      ${wo.closed ? raw(kvRow('Closed', fmtDateFull(wo.closed))) : ''}
    </dl></div>

    ${raw(woFooter(c, me))}
    ${raw(docsSection(wo, wo.id))}

    <h2>Log${log.length ? raw(html` <span class="count">${log.length}</span>`) : ''}</h2>
    <div class="card notes">
      ${log.length ? raw(log.map((n) => html`
        <div class="nrow">
          <div class="ntext">${n.text}</div>
          <div class="nmeta">${n.who ? raw(html`<span class="nwho">${n.who}</span>`) : ''}${n.ts ? raw(html`<span class="nts">${n.ts}</span>`) : ''}</div>
        </div>`).join('')) : raw('<div class="hold-empty">Nothing logged yet.</div>')}
    </div>`;
}

/**
 * A work order opened on this phone, not numbered yet. The sheet is live —
 * saves, Done and No inspection go out keyed on the serial — and so are
 * + Add parts and + Log hours. Close waits for the number (there is nothing
 * to close until the engine has filed it); taking back the OPEN is the cancel.
 */
function viewNewWorkOrder(c, crumb) {
  const u = c.u;
  const p = pl(c.openEvt);
  const lines = Array.isArray(p.parts) ? p.parts : [];
  const mineOpen = c.openEvt.actor === meName();
  const others = c.pend.filter((e) => e.id !== c.openEvt.id && !isInspect(e));
  return html`
    ${raw(crumb)}
    ${raw(msgBlock())}
    <div class="detail-head">
      <div class="po-big">PO <span>⏳ NEW</span></div>
      <div class="s">${(u && u.asset_item) || `#${c.serial}`} · ${PURPOSE_LABEL[p.purpose] || p.purpose || '—'} · opened by ${c.openEvt.actor || 'someone'}</div>
      <div class="chips">
        ${u ? raw(html`<a class="chip asset" href="#/unit/${raw(enc(u.serial))}">#${u.serial} ${unitName(u)}</a>`) : ''}
        ${raw(chip(`⏳ ${c.pend.length} pending`, 'pending'))}
      </div>
    </div>
    <div class="note"><strong>⏳ New work order — not numbered yet</strong>
      The engine gives it a W-number (the PO) at the next run. ${mineOpen
        ? 'Fill the sheet in now — every save rides along keyed on the unit, and Done works now.'
        : `It's ${c.openEvt.actor || 'someone'}'s to fill in until then.`}
      ${raw(html`<div class="pend-row"><span>${describeWoEvent(c.openEvt)} — by ${c.openEvt.actor || 'someone'}</span>${raw(undoControl(c.openEvt))}</div>`)}
      ${raw(others.map(pendRow).join(''))}
    </div>
    ${p.note ? raw(html`<div class="note"><strong>Note</strong>${p.note}</div>`) : ''}
    ${raw(woSiteCard(woSite(u, agreements())))}

    ${raw(sheetCardHtml(c, c.pend.filter((e) => isInspect(e))))}

    <h2>Parts${lines.length ? raw(html` <span class="count">${lines.length}</span>`) : ''}</h2>
    <div class="card dlist">
      ${lines.length ? raw(lines.map((l, i) => html`
        <div class="drow wo-part">
          <div class="drow-top">
            <span class="drow-what"><span class="wo-ln">${i + 1}</span> <span class="unit-serial">${l.part_number || '—'}</span> × ${l.qty ?? 1}</span>
            ${raw(chip(l.source === 'SHOP-STOCK' ? 'stock' : 'requested', 'pending'))}
          </div>
          <div class="drow-meta">${l.description || ''}${l.manufacturer ? raw(html` · ${MANUFACTURER_LABEL[l.manufacturer] || l.manufacturer}`) : ''}</div>
        </div>`).join('')) : raw('<div class="hold-empty">No parts yet.</div>')}
    </div>
    ${c.editable ? raw(html`<div class="actions row"><button class="btn ghost" type="button" data-sheet="wo-add" data-id="${c.key}">+ Add parts</button></div>`) : ''}
    ${sheetOpen('wo-add', c.key) ? raw(woAddPartsForm(c)) : ''}

    <h2>Labor</h2>
    ${mineOpen ? raw(laborButton(c)) : ''}
    ${sheetOpen('wo-labor', c.key) ? raw(woLaborForm(c)) : ''}`;
}

const laborRow = (l) => html`
    <div class="lrow">
      <span class="lrow-d">${fmtDate(l.date) || '—'}</span>
      <span class="lrow-w">${l.who || '—'}</span>
      ${raw(chip(LABOR_KIND_LABEL[laborKindOf(l)], `lkind ${laborKindOf(l) === 'TRAVEL' ? 'travel' : 'labor'}`))}
      <span class="lrow-h">${fmtHours(l.hours)} h</span>
      ${isDamage(l) ? raw(chip('💥 damage', 'dmg')) : ''}
      ${l.note ? raw(html`<span class="lrow-n">${l.note}</span>`) : ''}
    </div>`;
/** "+ Log hours" — on a RETURN / CHECKOUT / PM the sheet is most of the job, so it says so (D69 §4.4). */
function laborButton(c) {
  const nudge = ['RETURN', 'CHECKOUT', 'PM'].includes(c.purpose);
  return html`<div class="actions row"><button class="btn ghost" type="button" data-sheet="wo-labor" data-id="${c.key}">+ Log hours</button></div>
    ${nudge ? raw('<div class="form-note">Inspection time counts — log it here.</div>') : ''}`;
}
/** A work-order form's key: the W-number, or — not numbered yet — the serial (D69: exactly one). */
const woKeyAttr = (c) => (c.isNew ? html`data-serial="${c.serial}"` : html`data-wo="${c.id}"`);

/**
 * D126 — the work order's damage line: `💥 damage · 2 parts · 6 h → Acme`
 * (amber `no renter on record` when nobody can be billed); CLOSED and handed
 * off → `💥 billed → S1063`, a link to that ticket. '' when nothing is marked.
 */
function damageChip(wo) {
  const d = damageLine(wo);
  if (!d) return '';
  if (d.billed) return html`<a class="chip dmg" href="#/ticket/${raw(enc(d.billed))}">${d.text}</a>`;
  return d.renter ? chip(`${d.text} → ${d.renter}`, 'dmg') : chip(`${d.text} · no renter on record`, 'dmg warn');
}

/** One part line on the work-order page, with the buttons its state + your role get. */
function woPartRow(wo, part, pend, me) {
  const lineEvts = pend.filter((e) => pl(e).action === 'PART-STATE' && pl(e).line === part.line);
  const mine = lineEvts.filter((e) => !isDamageFlip(pl(e)));
  const flip = lineEvts.find((e) => isDamageFlip(pl(e))) || null;    // D126
  const acts = mine.length ? [] : partActions(wo, part, role(), me);
  // D126: mark / unmark as the renter's — any crew role, on an open work order, never on a cancelled line.
  const canFlip = !flip && wo.status === 'OPEN' && part.state !== 'CANCELLED' && !!role();
  const dmgNow = flip ? pl(flip).damage === true : isDamage(part);
  const cls = { REQUESTED: 'warn', ORDERED: 'hold', 'IN-TRANSIT': 'rent', DELIVERED: 'ok', CANCELLED: '' }[part.state] || '';
  const tone = lineTone(wo, part, PARTS_AMBER, PARTS_RED);
  const open = ui.form && ui.form.kind === 'wo-part' ? String(ui.form.id).split('|') : null;
  const sheetState = open && open[0] === wo.id && Number(open[1]) === part.line ? open[2] : null;
  return html`
    <div class="drow wo-part${part.state === 'CANCELLED' ? ' cancelled' : ''}">
      <div class="drow-top">
        <span class="drow-what"><span class="wo-ln">${part.line}</span> <span class="unit-serial">${part.part_number || '—'}</span> × ${part.qty ?? 1}</span>
        ${raw(isStockLine(part) ? chip('stock', 'stock') : chip(PART_STATE_LABEL[part.state] || part.state, cls))}
      </div>
      <div class="drow-meta">${part.description || ''}${dmgNow ? raw(' <span class="dmg">💥</span>') : ''}${part.manufacturer ? raw(html` · ${MANUFACTURER_LABEL[part.manufacturer] || part.manufacturer}`) : ''}${sourceOf(part) === 'WARRANTY' ? ' · warranty' : ''}</div>
      <div class="chips">
        ${raw(isStockLine(part) ? chip('ordered — · vendor — · tracking —', 'cal nopo') : partTrailChips(part, true))}
        ${part.delivered ? raw(chip(`delivered ${fmtDate(part.delivered)}`, 'ok')) : ''}
        ${tone && typeof wo.age_days === 'number' ? raw(chip(`${ageText(wo.age_days)} unordered`, `age ${tone}`)) : ''}
      </div>
      ${mine.length ? raw(html`<div class="row-pending">⏳ → ${pendingLineLabel(pl(mine[0]))} — applies at the next run</div>`) : ''}
      ${flip ? raw(html`<div class="row-pending">⏳ ${pendingLineLabel(pl(flip))} — applies at the next run</div>`) : ''}
      ${canFlip ? raw(html`<form class="write inline dmg-flip" data-action="work_order" data-verb="PART-STATE" data-wo="${wo.id}" data-line="${part.line}" data-damage="${isDamage(part) ? '0' : '1'}">
        <button class="btn sm ghost" type="submit">${isDamage(part) ? 'Not damage' : '💥 Mark as damage'}</button></form>`) : ''}
      ${acts.length ? raw(html`<div class="drow-btns">${raw(acts.map((st) => html`
        <button class="btn sm${st === 'CANCELLED' ? ' ghost' : ''}" type="button" data-sheet="wo-part" data-id="${wo.id}|${part.line}|${st}">${PART_VERB_LABEL[st]}</button>`).join(''))}</div>`) : ''}
      ${sheetState ? raw(woPartStateForm(wo, part, sheetState)) : ''}
    </div>`;
}

/** The sheet behind one line button. Each state asks only for what it stamps. */
function woPartStateForm(wo, part, st) {
  // D68: one confirm line and an optional note. No date, no vendor — it came off the shelf today.
  if (st === 'SHOP-STOCK') {
    return html`
    <form class="write sheet" data-action="work_order" data-verb="PART-STATE" data-wo="${wo.id}" data-line="${part.line}" data-state="SHOP-STOCK">
      <div class="confirm-line">Pulled <strong>${part.part_number || `line ${part.line}`}</strong> ×${part.qty ?? 1} from the shelf?</div>
      <label for="wp-note">Note (optional)</label>
      <textarea id="wp-note" name="note" maxlength="200" placeholder="which bin, last one…"></textarea>
      ${raw(sheetButtons(`Use from stock — line ${part.line}`))}
      <div class="form-note">Nothing gets ordered — the line reads <strong>stock</strong> at the next run.</div>
    </form>`;
  }
  const today = todayCentral();
  const vendor = part.vendor || vendorFor(part.manufacturer);
  const vopt = (v) => html`<option value="${v}"${v === vendor ? raw(' selected') : ''}>${VENDOR_LABEL[v]}</option>`;
  const fields = st === 'ORDERED' ? html`
      <label for="wp-date">Ordered on</label>
      <input id="wp-date" name="date" type="date" value="${today}" max="${today}" required>
      <label for="wp-vendor">Vendor</label>
      <select id="wp-vendor" name="vendor">${raw(VENDORS.map(vopt).join(''))}</select>
      <label for="wp-ref">Vendor order # (optional)</label>
      <input id="wp-ref" name="vendor_ref" maxlength="40" autocomplete="off" placeholder="SO-…">
      <div class="form-note">Give them <strong>PO ${wo.id}</strong> — it prints on the packing slip.</div>`
    : st === 'IN-TRANSIT' ? html`
      <label for="wp-track">Tracking # (optional)</label>
      <input id="wp-track" name="tracking" maxlength="60" autocomplete="off" placeholder="UPS 1Z… · FedEx · USPS">`
    : st === 'DELIVERED' ? html`
      <label for="wp-date">Delivered on</label>
      <input id="wp-date" name="date" type="date" value="${today}" max="${today}" required>
      <div class="form-note">Shelve it under #${wo.serial}.</div>`
    : '';
  return html`
    <form class="write sheet" data-action="work_order" data-verb="PART-STATE" data-wo="${wo.id}" data-line="${part.line}" data-state="${st}">
      ${raw(fields)}
      <label for="wp-note">Note (optional)</label>
      <textarea id="wp-note" name="note" maxlength="200" placeholder="${st === 'CANCELLED' ? 'found in shop stock, wrong part…' : 'backorder, ETA…'}"></textarea>
      ${raw(sheetButtons(`${PART_VERB_LABEL[st]} — line ${part.line}`))}
    </form>`;
}


/**
 * D125 — the one line Matt needs above the parts list: order now, or hold.
 * Derived from the sheet (listFinal); shown only while REQUESTED lines exist.
 */
function woListBanner(wo, parts, isOpen) {
  const n = isOpen ? parts.filter((p) => p && p.state === 'REQUESTED').length : 0;
  if (!n) return '';
  const who = wo.opened_by || 'the tech';
  return listFinal(wo)
    ? html`<div class="note wo-list final"><strong>🔩 ${n} to order — list is final.</strong> The inspection is done; nothing more is coming. Mark each line ordered and read the vendor PO ${wo.id}.</div>`
    : html`<div class="note wo-list hold"><strong>🔩 ${n} requested — hold, ${who} is still inspecting.</strong> The list may grow until the sheet is marked Done (or skipped).</div>`;
}

function woAddPartsForm(c) {
  const u = c.u;
  const wo = c.wo;
  const first = wo && Array.isArray(wo.parts) && wo.parts[0] ? wo.parts[0].manufacturer : null;
  const desc = ui.form && ui.form.arg && ui.form.arg.desc ? ui.form.arg.desc : '';
  return html`
    <form class="write sheet" data-action="work_order" data-verb="ADD-PARTS" ${raw(woKeyAttr(c))}>
      ${desc ? raw(html`<div class="confirm-line">For the flagged row: <strong>${desc}</strong></div>`) : ''}
      ${raw(partLinesEditor(first || manufacturerFor(u && u.brand), true, desc))}
      ${raw(sheetButtons('Add the parts'))}
      <div class="form-note">A proposal — the lines appear at the next run: Order lines REQUESTED, Stock lines already delivered.</div>
    </form>`;
}

function woLaborForm(c) {
  const today = todayCentral();
  const me = state.me && DRIVERS.includes(state.me.name) ? state.me.name : DRIVERS[0];
  return html`
    <form class="write sheet" data-action="work_order" data-verb="LABOR" ${raw(woKeyAttr(c))}>
      <div class="form-note">Drive time and time on the machine go in separately — quarter hours.</div>
      <label for="wl-date">Day</label>
      <input id="wl-date" name="date" type="date" value="${today}" max="${today}" required>
      <div class="form-note">The day the work happened.</div>
      ${raw(hoursStepper('travel', 'Travel (drive time)', 0))}
      ${raw(hoursStepper('labor', 'Labor (on the machine)', 1))}
      <div class="dmg-wrap">${raw(damageToggle('damage', 'Damage — the renter broke it'))}</div>
      <div class="form-note">Damage marks the labor hours as the renter's — billed at the close. Travel never is.</div>
      <label>Who</label>
      ${raw(toggle('who', DRIVERS.map((n) => [n, n]), me))}
      <label for="wl-note">Note (optional)</label>
      <textarea id="wl-note" name="note" maxlength="200" placeholder="what got done"></textarea>
      ${raw(sheetButtons('Log the hours'))}
      <div class="form-note">Hours only — the shop rate lives in the vault, not on the phone.</div>
    </form>`;
}

/**
 * D92: a date on the work order — the Service board's SCHEDULED column for a
 * fleet job. Today or later (a schedule is a promise; work already done is
 * hours). Who is optional — the engine keeps the date without it.
 */
function woScheduleForm(c) {
  const today = todayCentral();
  const wo = c.wo || {};
  const cur = wo.scheduled && wo.scheduled >= today ? wo.scheduled : today;
  return html`
    <form class="write sheet" data-action="work_order" data-verb="SCHEDULE" ${raw(woKeyAttr(c))}>
      <label for="ws-date">Day</label>
      <input id="ws-date" name="date" type="date" value="${cur}" min="${today}" required>
      <div class="form-note">The day the work is planned — the card moves to Scheduled.</div>
      <label>Who (optional)</label>
      ${raw(toggle('tech', [['', '—']].concat(DRIVERS.map((n) => [n, n])), wo.scheduled_tech || ''))}
      <label for="ws-note">Note (optional)</label>
      <textarea id="ws-note" name="note" maxlength="200" placeholder="on site, morning"></textarea>
      ${raw(sheetButtons(wo.scheduled ? 'Move the date' : 'Set the date'))}
    </form>`;
}

/** D71: one quarter-hour stepper; 0 means "none of this kind". */
const hoursStepper = (name, label, value) => html`
      <label for="wl-${name}">${label}</label>
      <div class="stepper">
        <button class="btn sm ghost" type="button" data-hours-step="-1" data-for="${name}" aria-label="Quarter hour less ${name}">−</button>
        <input id="wl-${name}" name="${name}" type="number" inputmode="decimal" min="0" max="${HOURS_MAX}" step="${HOURS_STEP}" value="${value}">
        <button class="btn sm ghost" type="button" data-hours-step="1" data-for="${name}" aria-label="Quarter hour more ${name}">+</button>
      </div>`;

/**
 * Close (owner) and Cancel (owner, or the opener before anything is ordered).
 * D69: Close needs every line settled AND the sheet DONE or SKIPPED — the
 * disabled state says which is holding it — and the close IS the ready call:
 * ☑ Mark READY, on by default, offered only on a unit at home.
 */
function woFooter(c, me) {
  const wo = c.wo;
  const r = role();
  const showClose = closeShown(wo, r);
  const showCancel = cancelShown(wo, r, me);
  if (!showClose && !showCancel) return '';
  const blocker = closeBlocker(wo);
  // D134: from the engine's date a work order with an empty pool can't close (labor pending on this phone counts).
  const needLabor = woNeedsLabor(wo, hoursRequired(state.snapshot, todayCentral()), (c.pend || []).filter((e) => pl(e).action === 'LABOR').length);
  const canClose = !blocker && !needLabor;
  const offerReady = readyOffered(c.u);
  const readiness = c.u && c.u.readiness;
  return html`
    <div class="actions row">
      ${showClose ? raw(html`<button class="btn" type="button" data-sheet="wo-close" data-id="${wo.id}"${canClose ? '' : raw(' disabled')}>Close work order</button>`) : ''}
      ${showCancel ? raw(html`<button class="btn ghost" type="button" data-sheet="wo-cancel" data-id="${wo.id}">Cancel work order</button>`) : ''}
    </div>
    ${showClose && blocker ? raw(html`<div class="form-note close-why">Can't close yet — ${blocker}.</div>`) : ''}
    ${showClose && needLabor ? raw(html`<div class="form-note close-why need-labor">${NEED_LABOR_LINE}</div>`) : ''}
    ${sheetOpen('wo-close', wo.id) && canClose ? raw(html`
      <form class="write sheet" data-action="work_order" data-verb="CLOSE" data-wo="${wo.id}">
        <div class="confirm-line">Close <strong>${wo.id}</strong>${c.u ? ` on ${unitName(c.u)}` : ''}?</div>
        ${raw(unfixedNote(wo))}
        ${offerReady ? raw(html`<label class="check"><input type="checkbox" name="ready" value="1" checked>
          Mark READY${readiness && readiness !== 'READY' ? ` (now ${READY_LABEL[readiness] || readiness})` : ''}</label>`) : ''}
        ${raw(closeDamageHtml(wo))}
        <label for="wc-note">Note (optional)</label>
        <textarea id="wc-note" name="note" maxlength="200"></textarea>
        ${raw(sheetButtons(`Close ${wo.id}`))}
        ${offerReady ? '' : raw('<div class="form-note">The unit is out — its readiness is left alone.</div>')}
      </form>`) : ''}
    ${sheetOpen('wo-cancel', wo.id) ? raw(html`
      <form class="write sheet" data-action="work_order" data-verb="CANCEL" data-wo="${wo.id}">
        <label for="wx-note">Why (optional)</label>
        <textarea id="wx-note" name="note" maxlength="200" placeholder="found it in shop stock…"></textarea>
        ${raw(sheetButtons(`Cancel ${wo.id}`))}
        <div class="form-note">An un-done inspection sheet goes with it.</div>
      </form>`) : ''}`;
}

/** D132 — "2 findings not marked repaired." above the Close boxes. A plain line; it gates nothing. */
function unfixedNote(wo) {
  const b = blockOf(wo);
  const n = Math.max(0, (Number.isFinite(b.flags) ? b.flags : 0) - fixedCount(b));
  return n ? html`<div class="form-note unfixed">${n} finding${n === 1 ? '' : 's'} not marked repaired.</div>` : '';
}

/** D126 — the Close sheet's damage part: the box (renter on record), the amber note (none), or nothing. */
function closeDamageHtml(wo) {
  const cd = closeDamage(wo);
  if (!cd) return '';
  if (!cd.renter) return html`<div class="note dmg-note"><strong>💥 Damage marked, no renter on record — bill by hand.</strong></div>`;
  return html`<label class="check dmg-bill"><input type="checkbox" name="bill" value="1" checked> ${cd.label}</label>
        <div class="form-note">It opens in Needs quote for Mission Control — part numbers and hours, no prices.</div>`;
}

/* ================================== the inspection sheet, on the WO (D69) == */

/**
 * The 📋 Inspection card — the D67 sheet verbatim, now a section of the work
 * order (one per work order, born PENDING). Expanded while PENDING, folded
 * once DONE / SKIPPED (a tap flips it). Footer: Done (asks the tech; disabled
 * until an hours field has a value; saves what's unsaved first) · No
 * inspection (a one-line reason, required). DONE / SKIPPED → read-only +
 * Reopen (owner, or the tech within 24 h).
 *
 * SAVING (D67 §2, merge by section). Every change marks its section dirty and
 * a save follows a moment later, or at once when a field loses focus — one
 * INSPECT SAVE per section, carrying ONLY that section, keyed on the W-number
 * or (not numbered yet) the serial. A newer save of the same section takes
 * the older unapplied one back (D46), so the inbox holds one per section.
 *
 * NOT PERSISTED. `sheetLocal` is module state; a save that fails stays one tap
 * from a retry for as long as the page is open, and the copy says so.
 */
const sheetLocal = new Map();
const FLUSH_MS = 2500;

function localFor(key) {
  let l = sheetLocal.get(key);
  if (!l) {
    l = { edits: {}, dirty: new Set(), status: 'idle', error: null, timer: null, notes: new Set(), chain: Promise.resolve() };
    sheetLocal.set(key, l);
  }
  return l;
}
const withEdits = (key, sheet, editable) => {
  const l = sheetLocal.get(key);
  return l && editable ? { ...sheet, ...l.edits } : sheet;
};
const sheetExpanded = (c) => (ui.sheetCard.has(c.key) ? ui.sheetCard.get(c.key) : c.sheet.status === 'PENDING');

function sheetPillHtml(c, flags, fixed) {
  const sh = c.sheet;
  if (sh.status === 'DONE') {   // D132: "· 2 ⚑ · 1 fixed" / "· 2 fixed" (green)
    return chip(`DONE · ${sh.tech || '—'}${sh.done ? ` · ${fmtMD(sh.done)}` : ''}${flags ? ` · ${flagsText(flags, fixed)}` : ''}`, flagsTone(flags, fixed));
  }
  if (sh.status === 'SKIPPED') return chip(`SKIPPED · ${sh.tech || '—'}: ${sh.skipped_reason || '—'}`, 'skip');
  if (c.locked) return chip(isInspect(c.locked, 'DONE') ? '⏳ DONE — at the next run' : '⏳ NO INSPECTION — at the next run', 'pending');
  return chip('PENDING', 'amber');
}

function sheetCardHtml(c, sheetPend) {
  const { sheet, lib, editable } = c;
  const settled = sheet.status === 'DONE' || sheet.status === 'SKIPPED';
  const open = sheetExpanded(c);
  const dis = editable ? '' : raw(' disabled');
  const l = sheetLocal.get(c.key) || { status: 'idle', notes: new Set() };   // reading never creates one
  const carried = new Set(sheet.items.keys());
  const visible = lib ? visibleSections(lib, profileOf(sheet), carried) : [];
  const flags = settled && sheet.flags != null ? sheet.flags : flagCount(sheet, visible);
  // D132: repaired findings — the engine's count on a settled sheet, the stamps still standing on a PENDING one.
  const fixed = settled ? fixedCount(c.wo ? blockOf(c.wo) : null)
    : visible.reduce((n, { rows }) => n + rows.filter((r) => stampFor(c, r.id, (sheet.items.get(r.id) || {}).result)).length, 0);
  const pend = sheetPend.length ? html`<div class="note"><strong>⏳ ${sheetPend.length} sheet change${sheetPend.length > 1 ? 's' : ''} pending</strong>
      ${raw(sheetPend.map(pendRow).join(''))}<div style="margin-top:6px">Applies at the next run — the sheet shows them now, badged.</div></div>` : '';

  const body = !open ? '' : sheet.status === 'SKIPPED' ? html`
      <div class="note"><strong>No inspection</strong>${sheet.skipped_reason || '—'} — ${sheet.tech || '—'}${sheet.done ? `, ${fmtMD(sheet.done)}` : ''}</div>` : html`
    ${editable ? raw(html`<div class="insp-status${l.status === 'failed' ? ' is-bad' : ''}" id="insp-status" data-key="${c.key}">${raw(inspStatusHtml(c.key))}</div>`) : ''}
    <div class="insp" data-insp-key="${c.key}">
      <h3>Machine</h3>
      <div class="card insp-card">
        <div class="insp-2">
          ${raw(selectField('machine_class', 'Class', CLASSES, CLASS_LABEL, sheet.machine_class, dis, false))}
          ${raw(selectField('body_style', 'Body style', BODY_STYLES, BODY_STYLE_LABEL, sheet.body_style, dis, false))}
        </div>
        ${editable ? raw('<div class="form-note">Pre-set from the unit — change it if it\'s wrong. The rows below follow; nothing you answered is lost.</div>') : ''}
      </div>

      <h3>Readings</h3>
      ${raw(readingsCard(sheet, dis, editable))}

      <h3>Battery</h3>
      ${raw(batteryCard(sheet, dis))}

      ${lib ? raw(visible.map(({ section, rows }) => sectionCard(section, rows, sheet, l, dis, editable, c)).join(''))
        : raw('<div class="alert">⚠️ The row library didn\'t come with this snapshot. Readings, battery and comments still save; the rows come back at the next run.</div>')}

      <h3>Comments</h3>
      <div class="card insp-card">
        <textarea data-ifield="comments" maxlength="${MAX_COMMENTS}" placeholder="anything else — for the next tech, or for Matt"${dis}>${sheet.comments || ''}</textarea>
      </div>
    </div>`;

  return html`
    <section class="sheet-card${open ? ' open' : ''}${sheet.status === 'PENDING' && !c.locked ? ' pending' : ''}" aria-label="Inspection">
      <button type="button" class="sheet-head" data-sheet-card="${c.key}" aria-expanded="${open ? 'true' : 'false'}">
        <span class="sheet-t">📋 Inspection ${open ? '▾' : '▸'}</span>
        ${raw(sheetPillHtml(c, flags, fixed))}
        ${settled || c.locked ? '' : raw(chip(flags ? flagsText(flags, fixed) : '0 ⚑', flagsTone(flags, fixed)))}
      </button>
      ${raw(pend)}
      ${raw(body)}
      ${raw(sheetFooter(c, flags))}
    </section>`;
}

/**
 * D132 — the "Repaired" stamp on a flagged row. The finding (`result`, its
 * note, its amber) is never touched: a repair is a line UNDER it.
 *   no stamp      "✓ Repaired" → a one-field sheet ("What did you do?") → INSPECT FIX
 *   stamped       green `✓ Repaired Nov 14 · Josh · new rear blade` + a quiet
 *                 "Not repaired" (→ FIX clear) while the work order is OPEN
 *   pending FIX   `⏳ Repaired — lands at the next run`; a pending clear strikes
 *                 the stamp through. Undo is the sheet's pending list.
 * Offered on an OPEN, numbered work order only, never on a SKIPPED sheet or
 * one a pending No inspection is about to skip. The stamp is drawn off the
 * VAULT's row, and only while the row still shows the result it was stamped
 * on — the engine drops a stamp whose result changes, so the page does too.
 */
function stampFor(c, rid, shown) {
  const ap = c && c.applied && c.applied.get(rid);
  const f = fixedOf(ap);
  return f && ap.result === shown ? f : null;
}
function fixHtml(c, r, a) {
  const none = { btn: '', line: '' };
  if (!c) return none;
  const canFix = !!c.isOpen && !c.isNew && c.sheet.status !== 'SKIPPED' && !(c.locked && isInspect(c.locked, 'SKIP'));
  const label = String(r.label || r.id);
  const pend = (c.pend || []).filter((e) => isInspect(e, 'FIX') && pl(e).item === r.id);
  const last = pend[pend.length - 1] || null;
  const stamp = stampFor(c, r.id, a.result);
  const formAttrs = html`class="write sheet ifix-form" data-action="work_order" data-verb="INSPECT" data-step="FIX" data-key="${c.key}" data-item="${r.id}" data-label="${label}" ${raw(woKeyAttr(c))}`;
  if (last && !pl(last).clear) {
    const n = pl(last).note;
    return { btn: '', line: html`<div class="ifix pending">⏳ Repaired${n ? ` · ${n}` : ''} — lands at the next run</div>` };
  }
  if (stamp) {
    if (last && pl(last).clear) {
      return { btn: '', line: html`<div class="ifix is-clearing"><s>${fixedLine(stamp)}</s> <span class="ifix-p">⏳ comes off at the next run</span></div>` };
    }
    const undo = canFix ? html`<form ${raw(formAttrs)} data-clear="1"><button type="submit" class="ifix-undo" aria-label="${label} is not repaired">Not repaired</button></form>` : '';
    return { btn: '', line: html`<div class="ifix">${fixedLine(stamp)}${raw(undo)}</div>` };
  }
  // The button needs the finding on the VAULT's row (a flag typed a moment ago lands with its SAVE first).
  const ap = c.applied && c.applied.get(r.id);
  if (!canFix || !ap || !isFlag(ap.result) || ap.result !== a.result) return none;
  const id = `${c.key}:${r.id}`;
  const btn = html`<button type="button" class="tg ifix-btn" data-sheet="insp-fix" data-id="${id}">✓ Repaired</button>`;
  const line = sheetOpen('insp-fix', id) ? html`
      <form ${raw(formAttrs)}>
        <label for="if-${r.id}">What did you do? <span class="opt">(optional)</span></label>
        <input id="if-${r.id}" name="note" maxlength="${MAX_ITEM_NOTE}" autocomplete="off" placeholder="new rear blade">
        ${raw(sheetButtons('Submit'))}
        <div class="form-note">The finding stays on the sheet as found — this adds "repaired" under it.</div>
      </form>` : '';
  return { btn, line };
}

function sectionCard(section, rows, sheet, l, dis, editable, c) {
  const n = answeredIn(sheet, rows);
  const canPart = !!c && (c.isOpen || c.isNew) && (!c.isNew || c.editable);
  const row = (r) => {
    const a = sheet.items.get(r.id) || {};
    const scale = SCALES[r.scale] || SCALES.FUNCTION;
    const flag = isFlag(a.result);
    const noteOpen = !!(flag || a.note || l.notes.has(r.id));
    const seg = scale.map((v) => html`<button type="button" class="seg-b${a.result === v ? ' on' : ''}${isFlag(v) ? ' f' : ''}" data-iseg="${r.id}" data-val="${v}" aria-pressed="${a.result === v ? 'true' : 'false'}"${dis}>${RESULT_LABEL[v] || v}</button>`).join('');
    const note = noteOpen
      ? (editable
        ? html`<input class="inote" type="text" maxlength="${MAX_ITEM_NOTE}" data-ifield="note:${r.id}" placeholder="${flag ? "what's wrong — Matt reads it to quote" : 'note'}" value="${a.note || ''}">`
        : (a.note ? html`<div class="inote-ro">${a.note}</div>` : ''))
      : (editable ? html`<button type="button" class="inote-add" data-inote="${r.id}">+ note</button>` : '');
    // D126: a flagged row may be the renter's doing — a Damage? toggle under the note (never on a non-flag row).
    const dmgOn = flag && a.damage === true;
    const dmgBtn = flag
      ? (editable
        ? html`<button type="button" class="tg dmg-tg${dmgOn ? ' on' : ''}" data-idmg="${r.id}" aria-pressed="${dmgOn ? 'true' : 'false'}"${dis}>💥 Damage?</button>`
        : (dmgOn ? chip('💥 damage', 'dmg') : ''))
      : '';
    // D132: "✓ Repaired" beside it — on a PENDING or a DONE (read-only) sheet, while the work order is OPEN.
    const fx = flag ? fixHtml(c, r, a) : { btn: '', line: '' };
    const dmgCtl = dmgBtn || fx.btn ? html`<div class="idmg">${raw(dmgBtn)}${raw(fx.btn)}</div>` : '';
    // D69: a flagged row grows "+ part" — the part goes on THIS work order.
    const part = flag && canPart
      ? html`<button type="button" class="inote-add ipart" data-sheet="wo-add" data-id="${c.key}" data-desc="${String(r.label || r.id).slice(0, 80)}">+ part</button>` : '';
    // "+ note" rides on the label line: a row per button would double the scroll.
    return html`<div class="irow${flag ? ' flag' : ''}">
      <div class="irow-top"><span class="irow-l">${r.label || r.id}${r.retired ? ' (retired)' : ''}</span>${noteOpen ? '' : raw(note)}${raw(part)}</div>
      <div class="iseg" role="group" aria-label="${r.label || r.id}">${raw(seg)}</div>
      ${noteOpen ? raw(note) : ''}
      ${raw(dmgCtl)}
      ${raw(fx.line)}
    </div>`;
  };
  return html`
    <h3>${section.title || section.id} <span class="count">${n}/${rows.length} answered</span></h3>
    ${section.instruction ? raw(html`<div class="form-note insp-instr">${section.instruction}</div>`) : ''}
    <div class="card insp-rows">${raw(rows.map(row).join(''))}</div>`;
}

/**
 * The card's footer. PENDING: Done (disabled until an hours reading exists) ·
 * No inspection — any role, on an OPEN work order (a NEW one: the opener's).
 * DONE / SKIPPED: Reopen (owner, or the tech within 24 h). A pending Done / No
 * inspection shows nothing — undo it from the pending list.
 */
function sheetFooter(c, flags) {
  const sh = c.sheet;
  if (sh.status === 'PENDING') {
    if (!c.editable) return '';
    const ready = doneReady(sh);
    return html`
      <div class="actions row insp-foot">
        <button class="btn" type="button" data-sheet="insp-done" data-id="${c.key}"${ready ? '' : raw(' disabled')}>Done</button>
        <button class="btn ghost" type="button" data-sheet="insp-skip" data-id="${c.key}">No inspection</button>
      </div>
      ${ready ? '' : raw('<div class="form-note" id="insp-done-hint">Done needs an hours reading — the meter is the one thing this sheet never leaves blank.</div>')}
      ${sheetOpen('insp-done', c.key) && ready ? raw(inspDoneForm(c, flags)) : ''}
      ${sheetOpen('insp-skip', c.key) ? raw(inspSkipForm(c)) : ''}`;
  }
  if (!c.isOpen || c.isNew) return '';
  const verbPending = c.pend.some((e) => isInspect(e, 'REOPEN'));
  if (verbPending) return '';
  const canReopen = reopenShown(sh, c.log, role(), meName());
  if (!canReopen) return '';
  return html`
    <div class="actions row insp-foot">
      <button class="btn ghost" type="button" data-sheet="insp-reopen" data-id="${c.key}">Reopen</button>
    </div>
    ${sheetOpen('insp-reopen', c.key) ? raw(html`
      <form class="write sheet" data-action="work_order" data-verb="INSPECT" data-step="REOPEN" data-key="${c.key}" ${raw(woKeyAttr(c))}>
        <label for="ir-note">Why (optional)</label>
        <textarea id="ir-note" name="note" maxlength="${MAX_NOTE}" placeholder="missed the recovery tank…"></textarea>
        ${raw(sheetButtons('Reopen the sheet'))}
        <div class="form-note">It goes back to PENDING — and the work order can't close until it's settled again. Hours already on the unit stay.</div>
      </form>`) : ''}`;
}
/** Done asks for the tech. It goes out keyed on the W-number, or (not numbered yet) the serial. */
function inspDoneForm(c, flags) {
  const me = meName();
  return html`
    <form class="write sheet" data-action="work_order" data-verb="INSPECT" data-step="DONE" data-key="${c.key}" ${raw(woKeyAttr(c))}>
      <label>Tech</label>
      ${raw(toggle('tech', DRIVERS.map((n) => [n, n]), DRIVERS.includes(me) ? me : DRIVERS[0]))}
      <div class="form-note">${fmtReading(firstHours(c.sheet.readings))} h goes on the unit · ${flags} flag${flags === 1 ? '' : 's'}. The sheet locks at the next run${c.isNew ? ', and the work order gets its number in the same run' : ''}.</div>
      ${raw(sheetButtons('Mark the sheet done'))}
    </form>`;
}
/** No inspection — a reason somebody owns (D69). Required, one line. */
function inspSkipForm(c) {
  return html`
    <form class="write sheet" data-action="work_order" data-verb="INSPECT" data-step="SKIP" data-key="${c.key}" ${raw(woKeyAttr(c))}>
      <label for="is-reason">Why no inspection?</label>
      <input id="is-reason" name="reason" maxlength="${MAX_REASON}" required autocomplete="off" placeholder="gasket only — inspected on last week's return sheet">
      ${raw(sheetButtons('No inspection'))}
      <div class="form-note">Anything typed on the sheet stays on the page, not in the vault. Reopen brings the sheet back.</div>
    </form>`;
}

function selectField(field, label, values, labels, cur, dis, blank) {
  const opts = values.map((v) => html`<option value="${v}"${String(v) === String(cur) ? raw(' selected') : ''}>${labels[v] || v}</option>`).join('');
  return html`<label class="ifl"><span>${label}</span>
    <select data-ifield="${field}"${dis}>${blank || cur == null ? raw('<option value="">—</option>') : ''}${raw(opts)}</select></label>`;
}

function readingsCard(sheet, dis, editable) {
  const r = sheet.readings;
  // v1.2: broom / brush wear is "% life remaining" — whole numbers, the number pad, a % on the field.
  const numField = (d) => (d.pct
    ? html`<label class="ifl"><span>${d.label}</span>
      <span class="pct-wrap"><input type="number" inputmode="numeric" pattern="[0-9]*" step="1" min="0" max="100" data-ifield="readings.${d.key}" value="${r[d.key] == null ? '' : r[d.key]}"${dis}><span class="pct-suf" aria-hidden="true">%</span></span></label>`
    : html`<label class="ifl${d.hours ? ' big' : ''}"><span>${d.label}</span>
      <input type="number" inputmode="decimal" step="any" min="0" max="${d.max}" data-ifield="readings.${d.key}" value="${r[d.key] == null ? '' : r[d.key]}"${dis}></label>`);
  const shown = READINGS.filter((d) => !d.class || d.class === sheet.machine_class);
  const rot = r.brushes_rotated;
  const rb = (v, label) => html`<button type="button" class="seg-b${rot === v ? ' on' : ''}" data-irot="${String(v)}" aria-pressed="${rot === v ? 'true' : 'false'}"${dis}>${label}</button>`;
  // D74: a scrubber's head is brushes (life left) or pad drivers (what it needs). The toggle only
  // shows on a SCRUBBER; an unset head keeps the brush rows so old sheets read exactly as before.
  const scrub = sheet.machine_class === 'SCRUBBER';
  const head = scrub ? r.head_type : null;
  const hb = (v) => html`<button type="button" class="seg-b${head === v ? ' on' : ''}" data-ihead="${v}" aria-pressed="${head === v ? 'true' : 'false'}"${dis}>${HEAD_LABEL[v]}</button>`;
  const pb = (p) => html`<button type="button" class="seg-b f${r[p.key] === true ? ' on' : ''}" data-ipad="${p.key}" aria-pressed="${r[p.key] === true ? 'true' : 'false'}"${dis}>${p.label}</button>`;
  const headRow = scrub ? html`<div class="ifl"><span>Scrub head</span><div class="iseg">${raw(HEAD_TYPES.map(hb).join(''))}</div></div>` : '';
  const padBlock = head === 'PAD' ? html`
      <div class="ifl"><span>Needs new</span><div class="iseg">${raw(PAD_NEEDS.map(pb).join(''))}</div></div>
      ${r.pads_needed === true ? raw(html`<div class="insp-2">
        <label class="ifl"><span>Pad diameter</span>
          <span class="pct-wrap"><input type="number" inputmode="decimal" step="any" min="0" max="${MAX_PAD_DIAMETER}" data-ifield="readings.pad_diameter" value="${r.pad_diameter == null ? '' : r.pad_diameter}"${dis}><span class="pct-suf" aria-hidden="true">in</span></span></label>
        <label class="ifl"><span>Pad color</span>
          <input type="text" maxlength="${MAX_PAD_COLOR}" autocomplete="off" placeholder="red" data-ifield="readings.pad_color" value="${r.pad_color == null ? '' : r.pad_color}"${dis}></label>
      </div>`) : ''}` : '';
  const brushBlock = head === 'PAD' ? '' : html`
      <div class="insp-2">${raw(shown.filter((d) => !d.hours).map(numField).join(''))}</div>
      <div class="ifl"><span>Brushes rotated</span><div class="iseg">${raw(rb(true, 'Yes'))}${raw(rb(false, 'No'))}</div></div>`;
  return html`
    <div class="card insp-card">
      <div class="insp-hours">${raw(shown.filter((d) => d.hours).map(numField).join(''))}</div>
      ${raw(headRow)}${raw(brushBlock)}${raw(padBlock)}
      ${editable && !doneReady(sheet) ? raw('<div class="form-note" id="insp-hours-hint">Done needs at least one hours reading — the meter is the one thing this sheet never leaves blank.</div>') : ''}
    </div>`;
}

function batteryCard(sheet, dis) {
  const b = sheet.battery || {};
  const layout = cellLayout(b);
  const packs = PACKS_BY_VOLTAGE[b.voltage] || [];
  const clar = (v) => html`<option value="">—</option>${raw(CLARITY.map((x) => html`<option value="${x}"${x === v ? raw(' selected') : ''}>${CLARITY_LABEL[x]}</option>`).join(''))}`;
  const lev = (v) => html`<option value="">—</option>${raw(LEVEL.map((x) => html`<option value="${x}"${x === v ? raw(' selected') : ''}>${LEVEL_LABEL[x]}</option>`).join(''))}`;
  const grid = layout ? layout.map((g) => html`
    <div class="cell-g">
      <div class="cell-gh">Battery ${g.battery}</div>
      ${raw(g.cells.map((cl) => {
        const k = cellKey(g.battery, cl);
        const v = sheet.cells.get(k) || {};
        return html`<div class="cell-r">
          <span class="cell-l">${k}</span>
          <input type="text" inputmode="decimal" placeholder="1.___" aria-label="Cell ${k} specific gravity" data-ifield="cell:${k}:sg" value="${v.sg == null ? '' : v.sg.toFixed(3)}"${dis}>
          <select aria-label="Cell ${k} clarity" data-ifield="cell:${k}:clarity"${dis}>${raw(clar(v.clarity))}</select>
          <select aria-label="Cell ${k} level" data-ifield="cell:${k}:level"${dis}>${raw(lev(v.level))}</select>
        </div>`;
      }).join(''))}
    </div>`).join('') : '';
  const hint = b.type === 'WET' && !layout ? 'Pick the voltage and the pack to draw the cell grid.'
    : b.type && b.type !== 'WET' ? 'Sealed pack — no cell readings.'
      : !b.type ? 'Pick the battery type. Most of the fleet is wet cell.' : '';
  return html`
    <div class="card insp-card">
      <div class="insp-3">
        ${raw(selectField('battery.type', 'Type', BATTERY_TYPES, BATTERY_LABEL, b.type, dis, true))}
        ${raw(selectField('battery.voltage', 'Voltage', VOLTAGES, { 24: '24V', 36: '36V' }, b.voltage, dis, true))}
        ${b.type === 'WET' ? raw(selectField('battery.pack', 'Pack', packs, PACK_LABEL, b.pack, dis, true)) : ''}
      </div>
      ${hint ? raw(html`<div class="form-note">${hint}</div>`) : ''}
      ${layout ? raw(html`<div class="cell-head"><span></span><span>Hydrometer</span><span>Clarity</span><span>Level</span></div>${raw(grid)}`) : ''}
    </div>`;
}


function inspStatusHtml(key) {
  const l = sheetLocal.get(key);
  const st = l ? l.status : 'idle';
  if (st === 'saving') return '<span class="ist">Saving…</span>';
  if (st === 'dirty') return '<span class="ist">Saving in a moment…</span>';
  if (st === 'saved') return '<span class="ist ok">Saved ✓ — applies at the next run</span>';
  if (st === 'failed') {
    return html`<span class="ist bad">⚠️ Didn't save — ${l.error || 'no connection'}. Leaving this page discards it.</span>
      <button class="btn sm" type="button" data-insp-retry="${key}">Tap to retry</button>`;
  }
  return '<span class="ist">Saves as you go — each change is a proposal until the next run.</span>';
}
/** Repaint the save line and the Done button in place — a render would take the keyboard away. */
function paintStatus(key) {
  const el = $('#insp-status');
  if (el && el.dataset && el.dataset.key === key) {
    el.innerHTML = inspStatusHtml(key);
    const l = sheetLocal.get(key);
    el.className = `insp-status${l && l.status === 'failed' ? ' is-bad' : ''}`;
  }
  const arg = woArg();
  if (!arg) return;
  const c = woCtx(arg);
  if (c.key !== key || !c.sheet) return;
  const btn = document.querySelector('[data-sheet="insp-done"]');
  if (btn) btn.disabled = !doneReady(c.sheet);
  const hint = $('#insp-done-hint');
  if (hint) hint.hidden = doneReady(c.sheet);
}

/**
 * One change to the sheet on screen. `fn(local, sheet)` writes the new section
 * value into local.edits (whole sections — a SAVE replaces the section); the
 * named sections go dirty and a save follows.
 */
function editSheet(fn, sections, { now = false, redraw = true } = {}) {
  const arg = woArg();
  if (arg == null) return;
  const c = woCtx(arg);
  if (!c.editable || !c.sheet) return;
  const l = localFor(c.key);
  fn(l, c.sheet);
  for (const k of sections) l.dirty.add(k);
  l.status = 'dirty';
  if (redraw) render(); else paintStatus(c.key);
  if (now) flushSheet(c.key); else scheduleFlush(c.key);
}
function scheduleFlush(key) {
  const l = localFor(key);
  clearTimeout(l.timer);
  l.timer = setTimeout(() => { flushSheet(key); }, FLUSH_MS);
  if (l.timer && typeof l.timer === 'object' && l.timer.unref) l.timer.unref();
}
/** Saves run one at a time per sheet, so two quick blurs can't race the take-back. */
function flushSheet(key) {
  const l = localFor(key);
  l.chain = l.chain.then(() => doFlush(key)).catch(() => {});
  return l.chain;
}
function flushAllSheets() {
  for (const [key, l] of sheetLocal) if (l.dirty.size) flushSheet(key);
}

async function doFlush(key) {
  const l = sheetLocal.get(key);
  if (!l || !l.dirty.size) return;
  clearTimeout(l.timer);
  l.timer = null;
  const c = woCtx(argForKey(key));
  if (c.redirect) { migrateNew(key, c.redirect); await doFlush(c.redirect); return; }
  if (!c.editable || !c.sheet) {
    l.status = 'failed';
    l.error = c.locked ? 'the sheet is marked done — undo that first' : 'this sheet is no longer open here — reload';
    paintStatus(key);
    return;
  }
  const secs = [...l.dirty];
  l.dirty.clear();
  l.status = 'saving';
  l.error = null;
  paintStatus(key);
  try {
    await saveSections(c, secs);
    l.status = l.dirty.size ? 'dirty' : 'saved';
  } catch (err) {
    for (const k of secs) l.dirty.add(k);
    l.status = 'failed';
    l.error = err && err.message ? err.message : 'no connection';
  }
  paintStatus(key);
  renderHeader();
}

const sectionsIn = (e) => SECTION_KEYS.filter((k) => k in pl(e));
/** Is this pending tap a save of THIS work order's sheet — by W-number, or by its serial before it had one? */
const savesThis = (c, e) => isInspect(e, 'SAVE') && (c.isNew || pl(e).work_order === c.id || (!pl(e).work_order
  && e.serial != null && String(e.serial) === String(c.serial)));

/** One INSPECT SAVE per dirty section, then take back my older unapplied save of that same section. */
async function saveSections(c, secs) {
  // Library order, not tap order: the battery lands before the cells it legalises.
  for (const k of SECTION_KEYS.filter((x) => secs.includes(x))) {
    if (k === 'items' && !c.lib) continue;          // no library, no way to know which answers are on the sheet
    const key = c.isNew ? {} : { work_order: c.id };
    const stored = await postEvent(ctx(), 'work_order', c.isNew ? c.serial : null,
      { action: 'INSPECT', step: 'SAVE', ...key, [k]: sectionValue(c.sheet, k, c.lib) });
    state.pending.push(stored);
    const older = state.pending.filter((e) => e.id !== stored.id && e.actor === meName() && savesThis(c, e)
      && (!c.isNew || (e.serial != null && String(e.serial) === String(c.serial) && !pl(e).work_order))
      && sectionsIn(e).length === 1 && sectionsIn(e)[0] === k);
    for (const e of older) {
      try {
        await deleteEvent(ctx(), e.id);
        state.pending = state.pending.filter((x) => x.id !== e.id);
      } catch (err) {
        // Drained already, or no signal: the newer save lands after it either way.
        if (err && err.status === 404) state.pending = state.pending.filter((x) => x.id !== e.id);
      }
    }
  }
}

/** A typed field on the sheet. `committed` = the change event (blur / pick) — save now. */
function onInspField(el, committed) {
  const f = el.dataset.ifield;
  const v = String(el.value == null ? '' : el.value);
  const isSelect = String(el.tagName || '').toUpperCase() === 'SELECT';
  if (isSelect && !committed) return;              // a select acts on change
  const bad = (on) => { if (el.classList) el.classList[on ? 'add' : 'remove']('bad'); };
  const soon = { redraw: false, now: committed };

  if (f === 'machine_class' || f === 'body_style') {
    // "Answers already given are kept" (§4.2): the page holds every answer, so
    // flipping back brings them back. The vault gets the rows this machine sees.
    editSheet((l, sh) => { l.edits[f] = v || null; if (!l.edits.items) l.edits.items = new Map(sh.items); }, [f, 'items'], { now: true });
    return;
  }
  if (f.startsWith('battery.')) {
    const part = f.slice(8);
    editSheet((l, sh) => {
      const b = { ...sh.battery };
      if (part === 'type') { b.type = v || null; if (b.type !== 'WET') b.pack = null; }
      if (part === 'voltage') { b.voltage = v ? Number(v) : null; if (!(PACKS_BY_VOLTAGE[b.voltage] || []).includes(b.pack)) b.pack = null; }
      if (part === 'pack') b.pack = v || null;
      l.edits.battery = b;
      // Off a WET pack the engine drops the cells; the page keeps them, so a
      // mis-tap on the type dropdown doesn't cost twelve hydrometer readings.
      if (!l.edits.items) l.edits.items = new Map(sh.items);
      if (!l.edits.cells) l.edits.cells = new Map(sh.cells);
    }, ['battery', 'items', 'cells'], { now: true });
    return;
  }
  if (f.startsWith('readings.')) {
    const k = f.slice(9);
    if (k === 'pad_color') {                                              // D74: the one free-text reading
      const c = v.trim().slice(0, MAX_PAD_COLOR);
      editSheet((l, sh) => { l.edits.readings = { ...sh.readings, pad_color: c || null }; }, ['readings'], soon);
      return;
    }
    const d = READINGS.find((x) => x.key === k) || (k === 'pad_diameter' ? { key: k, max: MAX_PAD_DIAMETER } : null);
    let n = v.trim() === '' ? null : Number(v);
    if (n != null && d && d.pct && isFinite(n)) n = Math.round(n);     // a percent is a whole number
    if (n != null && (!isFinite(n) || n < 0 || (d && n > d.max))) { bad(true); return; }
    bad(false);
    editSheet((l, sh) => { l.edits.readings = { ...sh.readings, [k]: n }; }, ['readings'], soon);
    return;
  }
  if (f.startsWith('cell:')) {
    const [, k, which] = f.split(':');
    let val = v || null;
    if (which === 'sg') {
      val = parseSg(v);
      if (Number.isNaN(val)) { bad(true); return; }
      bad(false);
    }
    editSheet((l, sh) => {
      const cells = new Map(sh.cells);
      cells.set(k, { sg: null, clarity: null, level: null, ...(cells.get(k) || {}), [which]: val });
      l.edits.cells = cells;
    }, ['cells'], { redraw: false, now: committed });
    return;
  }
  if (f.startsWith('note:')) {
    const id = f.slice(5);
    editSheet((l, sh) => {
      const items = new Map(sh.items);
      items.set(id, { result: null, ...(items.get(id) || {}), note: v.slice(0, MAX_ITEM_NOTE) || null });
      l.edits.items = items;
    }, ['items'], soon);
    return;
  }
  if (f === 'comments') editSheet((l) => { l.edits.comments = v.slice(0, MAX_COMMENTS) || null; }, ['comments'], soon);
}


/* ============================================================== dispatch == */

function viewDispatch(highlight) {
  // D52: `#/dispatch/map` selects the map so a run report can link straight to
  // it. Dispatch ids all look like "m-…", so "map" can never be one — but the
  // check is explicit rather than relying on that.
  if (highlight === 'map' || (highlight == null && ui.dispatchView === 'map')) {
    // A deep link sets the tab's view for THIS session but is not written to
    // storage: following somebody's map link should not silently re-default a
    // dispatcher who works off the list. Tapping the control does persist.
    ui.dispatchView = 'map';
    return viewDispatchMap();
  }

  const all = dispatchRows();
  const s = dispatchSections(all);
  const adds = pendingDispatchAdds();
  const unbooked = unbookedPickups(pickupsList(), all);

  const head = html`<h1>Dispatch</h1>${raw(msgBlock())}${raw(dispatchSwitch('list'))}
    <div class="actions"><button class="btn" type="button" data-sheet="add-run">+ Add a run</button></div>
    ${sheetOpen('add-run') ? raw(addRunForm((ui.form && ui.form.arg) || {})) : ''}
    ${adds.length ? raw(html`<div class="note"><strong>⏳ ${adds.length} new run${adds.length > 1 ? 's' : ''} pending</strong>
      ${raw(adds.map((e) => html`<div class="pend-row"><span>${pl(e).kind === 'DELIVER' ? 'Deliver' : 'Pick up'} — ${pl(e).what || ''}${pl(e).customer ? ` · ${pl(e).customer}` : ''}</span>${raw(undoControl(e))}</div>`).join(''))}
      <div style="margin-top:6px">On the board after the next run.</div></div>`) : ''}`;

  if (!all.length && !adds.length && !unbooked.length) {
    return head + emptyState('Nothing to move.', 'Pick-ups, service runs and deliveries land here.');
  }

  const openSec = html`
    <h2>Open${s.open.length ? raw(html` <span class="count">${s.open.length}</span>`) : ''}</h2>
    <div class="card dlist">
      ${s.open.length ? raw(s.open.map((r) => dispatchRow(r, { highlight })).join('')) : raw('<div class="hold-empty">Nothing unclaimed.</div>')}
    </div>`;

  // Only ever non-empty when a released unit has no run yet. Loud, because the
  // alternative is a machine sitting on a customer's dock with nobody assigned.
  const gapSec = unbooked.length ? html`
    <h2 class="danger">Released, not on the board${raw(html` <span class="count">${unbooked.length}</span>`)}</h2>
    <div class="card dlist danger">
      ${raw(unbooked.map((p) => html`
        <div class="drow">
          <div class="drow-top"><span class="chip pickup">PICKUP</span>
            <span class="drow-what"><a href="#/unit/${raw(enc(p.serial))}">#${p.serial} ${p.model || ''}</a></span></div>
          <div class="drow-who">${p.customer || '—'}${p.job_site ? raw(html` · ${p.job_site}`) : ''}</div>
          <div class="drow-meta">${p.billed_through ? raw(html`billed through ${fmtDateFull(p.billed_through)}`) : ''}${p.note ? raw(html`${p.billed_through ? ' · ' : ''}${p.note}`) : ''}</div>
          <div class="drow-btns"><button class="btn sm ghost" type="button" data-sheet="add-run" data-serial="${p.serial}">Add the run</button></div>
        </div>`).join(''))}
    </div>` : '';

  const schedSec = html`
    <h2>Scheduled${s.scheduledCount ? raw(html` <span class="count">${s.scheduledCount}</span>`) : ''}</h2>
    ${s.scheduledCount ? raw(s.scheduled.map((g) => html`
      <div class="daygroup"><div class="dayhead">${g.date ? fmtDateFull(g.date) : 'No date'}</div>
      <div class="card dlist">${raw(g.rows.map((r) => dispatchRow(r, { highlight })).join(''))}</div></div>`).join(''))
      : raw('<div class="card dlist"><div class="hold-empty">Nothing on a truck yet.</div></div>')}`;

  const doneSec = html`
    <h2><button type="button" class="disclose" data-done-toggle="1" aria-expanded="${ui.showDone ? 'true' : 'false'}">
      ${ui.showDone ? '▾' : '▸'} Done this week${s.done.length ? raw(html` <span class="count">${s.done.length}</span>`) : ''}</button></h2>
    ${ui.showDone ? raw(html`<div class="card dlist">
      ${s.done.length ? raw(s.done.map((r) => dispatchRow(r, { highlight })).join('')) : raw('<div class="hold-empty">Nothing finished this week.</div>')}
    </div>`) : ''}`;

  return head + openSec + gapSec + schedSec + doneSec;
}

/* ================================================ the map (D52) =========== */

/**
 * Fetch the vendored map ONCE and read its projection contract off the root.
 *
 * The four constants (`data-lat0/lng0/kx/ky`) live on the asset because the
 * vault generates the asset — a different projection ships as a different file,
 * and a hardcoded constant here would put every pin in the wrong place with no
 * error to notice. So: parse the root tag, build the projector, and if any of
 * it is missing refuse to draw rather than draw a lie.
 */
async function loadMap() {
  if (mapSvgState === 'loading' || mapSvgState === 'ready') return;
  mapSvgState = 'loading';
  try {
    const res = await fetch('wi-map.svg', { cache: 'force-cache', signal: timeoutSignal(TIMEOUT_MS) });   // T-07
    if (!res.ok) throw new Error(`map ${res.status}`);
    const text = await res.text();
    const root = /<svg\b[^>]*>/i.exec(text);
    if (!root) throw new Error('no <svg> root');

    const attrs = new Map();
    for (const m of root[0].matchAll(/([a-zA-Z0-9-]+)\s*=\s*"([^"]*)"/g)) attrs.set(m[1], m[2]);
    const project = projector(attrs);
    if (!project) throw new Error('the map is missing its projection constants');

    const vb = String(attrs.get('viewBox') || '').trim().split(/\s+/).map(Number);
    if (vb.length !== 4 || vb.some((n) => !isFinite(n))) throw new Error('no viewBox');

    mapSvg = text.slice(root.index + root[0].length).replace(/<\/svg>\s*$/i, '');
    mapProject = project;
    mapOuter = { x: vb[0], y: vb[1], w: vb[2], h: vb[3] };
    mapSvgState = 'ready';
  } catch (err) {
    mapSvgState = 'error';
    console.warn('[wss-fleet] map:', err.message);
  }
  render();
}

/** The opening window: meta.geo.default_view, or the whole state if it is absent. */
function mapDefaultView(g) {
  const wanted = g && g.default_view ? boxToViewBox(g.default_view, mapProject) : null;
  return clampViewBox(wanted || mapOuter, mapOuter);
}

/**
 * Pin sizes are in SVG user units, so they grow as you zoom in — which would
 * turn a 7-unit dot into a dinner plate. Counter-scaling by the viewBox width
 * keeps every pin and label the same size ON SCREEN at any zoom, which is the
 * only size that matters to the person holding the phone.
 */
const MAP_ZOOM_MIN_SPAN = 40;              // ~25 km across: tight enough for one industrial park

/**
 * Chips disappear above 1.6x the opening view — i.e. only when you have zoomed
 * out past the region and are looking at the whole state, where the pills would
 * overlap into a grey smear. Anywhere at or tighter than the default view, every
 * pin shows its ID; that is the point of D53.
 */
const CHIP_HIDE_FACTOR = 1.6;
const chipHideSpan = () => (mapHome ? mapHome.w : (mapOuter ? mapOuter.w : 370)) * CHIP_HIDE_FACTOR;

/**
 * The map box is sized to the OPENING VIEW's shape, not the whole state's —
 * D52 sized it square-ish and left a band of empty map under Wisconsin on every
 * phone.
 *
 * The ratio is deliberately a little WIDER than the view itself — see
 * EDGE_LABEL_ALLOWANCE in docs/map.js for why (the asset's eastern city labels
 * run past `default_view`'s east edge, and a box matched exactly to the view
 * slices the tail off "Milwaukee").
 *
 * The allowance itself lives in docs/map.js so tools/selftest-map.mjs can hold
 * it to account against the asset's real label geometry.
 */
const mapBoxRatio = () => {
  const v = mapHome || mapOuter;
  if (!v || !(v.h > 0)) return '4 / 3';
  return `${(v.w * EDGE_LABEL_ALLOWANCE).toFixed(2)} / ${v.h.toFixed(2)}`;
};

/**
 * Markers are drawn in SVG user units, so they grow as you zoom in — a 22 px
 * teardrop would become a dinner plate. Counter-scaling by the viewBox width
 * holds every pin, chip and badge at one size ON SCREEN, which is the only size
 * the person holding the phone experiences.
 */
const pinScale = () => {
  const base = mapHome ? mapHome.w : (mapOuter ? mapOuter.w : 350);
  return Math.max(0.35, Math.min(2.6, (mapView ? mapView.w : base) / base));
};

/**
 * A teardrop whose TIP sits on the coordinate (0,0) and whose head is above it,
 * so the marker points at the place rather than covering it. ~22 units tall,
 * which is ~22 px at the opening zoom after counter-scaling.
 *
 * A demo lead keeps its own glyph — a triangle inside the head instead of the
 * usual dot — because a demo is the one lead with a truck and a date already
 * attached to it, and that is worth seeing without tapping.
 */
const TEARDROP = 'M0,0 C-3.4,-6.2 -8,-8.6 -8,-13.6 A8,8 0 1 1 8,-13.6 C8,-8.6 3.4,-6.2 0,0 Z';
const PIN_HEAD_Y = -13.6;

function pinShape(kind, demo) {
  const eye = demo
    ? `<path class="eye" d="M0,${PIN_HEAD_Y - 3.4} L3,${PIN_HEAD_Y + 2.2} L-3,${PIN_HEAD_Y + 2.2} Z"/>`
    : `<circle class="eye" cy="${PIN_HEAD_Y}" r="3"/>`;
  return `<path class="pg" d="${TEARDROP}"/>${eye}`;
}

/**
 * The ID chip: a white pill just right of the pin head carrying the ticket
 * number, lead id or serial in the kind's colour.
 *
 * Width is estimated from the character count rather than measured — measuring
 * needs a laid-out DOM and this markup is built as a string like every other
 * view in this app. 5.4 units per character at 9px is a shade generous for a
 * bold sans, which is the right way to be wrong: a pill slightly too wide looks
 * deliberate, one too narrow clips the text it exists to show.
 */
function pinChip(text) {
  const t = String(text == null ? '' : text);
  if (!t) return '';
  const w = Math.max(18, t.length * 5.4 + 8);
  const h = 13;
  const x = 9;
  const y = PIN_HEAD_Y - h / 2;
  return `<g class="chip"><rect class="chip-bg" x="${x}" y="${y}" width="${w.toFixed(1)}" height="${h}" rx="${h / 2}"/>` +
    `<text class="chip-tx" x="${(x + w / 2).toFixed(1)}" y="${PIN_HEAD_Y + 0.4}" text-anchor="middle">${esc(t)}</text></g>`;
}

/** The Dispatch map. Chips, the surface, the stop strip, the off-map list. */
function viewDispatchMap() {
  const g = geoMeta(state.snapshot);
  const head = html`<h1>Dispatch</h1>${raw(msgBlock())}${raw(dispatchSwitch('map'))}`;

  if (!g) {
    return head + emptyState('No map in this snapshot.',
      'The engine has not sent geo data yet — the List view has everything.');
  }
  if (mapSvgState === 'error') {
    return head + emptyState('The map did not load.', 'Pull to refresh, or use the List view.');
  }
  if (mapSvgState !== 'ready') return head + '<div class="loading">Loading the map…</div>';

  const { pins, off } = collect(state.snapshot);
  const on = ui.mapKinds;
  const shown = filterPins(pins, on, ui.mapStages);
  const stacks = stack(shown);
  const offShown = filterPins(off, on, ui.mapStages);
  mapStacks = new Map(stacks.map((st) => [st.key, st]));

  if (!mapHome) mapHome = mapDefaultView(g);
  if (!mapView) mapView = mapHome;

  // D107: a narrowed kind reads `3/9` — what its stage row lets through, of
  // what the kind has. The whole figure stays visible so a filter never looks
  // like a quiet day.
  const counts = {};
  const passing = {};
  for (const k of MAP_KINDS) {
    counts[k] = pins.filter((p) => p.kind === k).length;
    passing[k] = filterPins(pins.filter((p) => p.kind === k), new Set([k]), ui.mapStages).length;
  }

  const chips = MAP_KINDS.map((k) => {
    const narrowed = stageNarrowed(ui.mapStages, k);
    const open = ui.mapStageOpen === k;
    return html`
    <span class="fgrp mk-${k}${narrowed ? ' narrowed' : ''}${open ? ' open' : ''}">
      <button type="button" class="fchip${on.has(k) ? ' on' : ''} mk-${k}" data-mapkind="${k}"
        aria-pressed="${on.has(k) ? 'true' : 'false'}">${MAP_KIND_LABEL[k]}<span class="c">${narrowed ? `${passing[k]}/${counts[k]}` : counts[k]}</span></button>
      <button type="button" class="fcaret" data-mapstage-open="${k}" aria-expanded="${open ? 'true' : 'false'}"
        aria-label="${open ? 'Hide' : 'Show'} ${MAP_KIND_LABEL[k]} stages" title="Filter by stage">▾</button>
    </span>`;
  }).join('');

  const stops = ui.mapStops.map((key) => stacks.find((st) => st.key === key)).filter(Boolean);

  return html`
    ${raw(head)}
    <div class="mapchips">${raw(chips)}</div>
    ${raw(stageRow(pins))}
    <div class="mapwrap">
      ${raw(mapSurface(g, stacks))}
      <div class="mapbtns">
        <button class="mapbtn" type="button" data-map="home" title="Back to the usual view" aria-label="Default view">⌂</button>
        <button class="mapbtn" type="button" data-map="fit" title="Fit the whole state" aria-label="Whole state">⤢</button>
      </div>
    </div>
    ${raw(mapLegend())}
    ${raw(planStrip(stops, g))}
    ${ui.mapSheet ? raw(stackSheet(stacks.find((st) => st.key === ui.mapSheet), g)) : ''}
    ${raw(offMapList(offShown))}`;
}

/**
 * D107: the stage row for the one unfolded kind — nothing when none is.
 *
 * `All` is a real chip, lit when the kind is not narrowed; every stage the
 * kind can hold draws with its count, a 0 included — an empty stage you can
 * see is information, a missing one is a question. Counts are of the KIND's
 * pins, before the stage filter: what the chip would let through if tapped.
 */
function stageRow(pins) {
  const k = ui.mapStageOpen;
  if (!k || !MAP_STAGE_OPTIONS[k]) return '';
  const mine = pins.filter((p) => p.kind === k);
  const set = ui.mapStages[k];
  const narrowed = stageNarrowed(ui.mapStages, k);
  const all = html`<button type="button" class="schip${narrowed ? '' : ' on'}" data-mapstage-all="${k}"
    aria-pressed="${narrowed ? 'false' : 'true'}">All</button>`;
  const chips = MAP_STAGE_OPTIONS[k].map((st) => {
    const lit = narrowed && set.has(st);
    const n = mine.filter((p) => p.stage === st).length;
    return html`<button type="button" class="schip${lit ? ' on' : ''}" data-mapstage="${k}:${st}"
      aria-pressed="${lit ? 'true' : 'false'}">${mapStageLabel(k, st)}<span class="c">${n}</span></button>`;
  }).join('');
  return html`<div class="mapstages mk-${k}" role="group" aria-label="${MAP_KIND_LABEL[k]} stages">${raw(all)}${raw(chips)}</div>`;
}

/**
 * The SVG, inline.
 *
 * Inline and not an <img>, because pins have to be real children of the same
 * document: an <img> would isolate them, and the CSS variables that repaint the
 * counties to match the app palette would never reach it.
 *
 * The whole thing is a string, like every other view here — the map's own
 * markup with our root tag and our pins spliced in. Pan and zoom then mutate
 * the live viewBox attribute in place, so a gesture never costs a re-render.
 */
function mapSurface(g, stacks) {
  const scale = pinScale();
  const far = mapView.w > chipHideSpan();
  const stopIndex = new Map(ui.mapStops.map((k, i) => [k, i + 1]));

  // The shop is always drawn, never filterable, and keeps the brand red — it is
  // the one marker on this map that is not a job.
  const shop = g.shop ? (() => {
    const p = mapProject(g.shop.lat, g.shop.lng);
    return html`<g class="pin shop" data-x="${p.x}" data-y="${p.y}" transform="translate(${p.x},${p.y}) scale(${scale})">
      <path class="pg" d="M0,0 C-3.4,-6.2 -8,-8.6 -8,-13.6 A8,8 0 1 1 8,-13.6 C8,-8.6 3.4,-6.2 0,0 Z"/>
      <path class="house" d="M0,-18.6 L5.6,-13.6 L3.8,-13.6 L3.8,-8.6 L-3.8,-8.6 L-3.8,-13.6 L-5.6,-13.6 Z"/>
      ${raw(pinChip('WSS'))}
    </g>`;
  })() : '';

  const pins = stacks.map((st) => {
    const p = mapProject(st.lat, st.lng);
    const kind = stackKind(st);
    const first = st.rows[0];
    const n = st.rows.length;
    const stop = stopIndex.get(st.key);
    // A stack draws ONE marker with a count on its head, and its chip names the
    // first row plus how many more — never five pills fighting over one point.
    return html`<g class="pin k-${kind}${ui.mapSheet === st.key ? ' on' : ''}${stop ? ' stop' : ''}"
        data-stack="${st.key}" data-x="${p.x}" data-y="${p.y}" transform="translate(${p.x},${p.y}) scale(${scale})"
        role="button" tabindex="0" aria-label="${n > 1 ? `${n} at this address` : `${first.label} ${first.customer || ''}`}">
      ${raw(pinShape(kind, !!first.demo))}
      ${n > 1 ? raw(html`<g class="badge"><circle cx="0" cy="${raw(String(PIN_HEAD_Y))}" r="5.4"/><text x="0" y="${raw(String(PIN_HEAD_Y + 2.6))}">${n}</text></g>`) : ''}
      ${stop ? raw(html`<g class="stopbadge"><circle cx="-8.5" cy="-20" r="6.5"/><text x="-8.5" y="-17.4">${stop}</text></g>`) : ''}
      ${raw(pinChip(n > 1 ? `${first.label} +${n - 1}` : first.label))}
    </g>`;
  }).join('');

  return html`<svg id="wimap" class="wimap${far ? ' far' : ''}${ui.mapPlan ? ' planning' : ''}"
      style="aspect-ratio: ${raw(mapBoxRatio())}"
      viewBox="${raw(viewBoxStr(mapView))}" role="img" aria-label="Wisconsin — dispatch map" data-scale="${scale}">
    ${raw(mapSvg)}
    <g id="pins">${raw(pins)}${raw(shop)}</g>
  </svg>`;
}

function mapLegend() {
  // Kind swatches and the shop, and nothing else. The solid/hollow sentence went
  // with the hollow marker (D53) — precision is a line in the tap sheet now.
  const sw = MAP_KINDS.map((k) => html`<span class="lg mk-${k}"><i class="sw k-${k}"></i>${MAP_KIND_LABEL[k]}</span>`).join('');
  return html`<div class="maplegend">
    ${raw(sw)}<span class="lg"><i class="sw shop"></i>WSS</span>
  </div>`;
}

/**
 * "Plan a run" — a stop list that exists only in a URL.
 *
 * Nothing here is written anywhere: no event, no snapshot field, no storage.
 * The route is handed to the driver's phone as a Google Maps link and that is
 * the end of it. (Assigning a planned run to a rig WOULD be a dispatch event,
 * and is deliberately not in D52.)
 */
function planStrip(stops, g) {
  const toggle = html`<button class="btn sm${ui.mapPlan ? '' : ' ghost'}" type="button" data-map="plan">
    ${ui.mapPlan ? '✓ Planning a run' : 'Plan a run'}</button>`;
  if (!ui.mapPlan) return html`<div class="planbar">${raw(toggle)}</div>`;

  const url = g.shop ? routeUrl(g.shop, stops.map((st) => ({ lat: st.lat, lng: st.lng })), ui.mapBackToShop) : null;
  const full = stops.length >= MAX_STOPS;

  return html`
    <div class="planbar">
      ${raw(toggle)}
      ${stops.length ? raw(html`<button class="btn sm ghost" type="button" data-map="clear">Clear</button>`) : ''}
    </div>
    <div class="card planlist">
      ${stops.length ? raw(stops.map((st, i) => html`
        <div class="prow">
          <span class="pnum">${i + 1}</span>
          <span class="pwhat">${st.rows[0].customer || st.rows[0].label}${st.rows.length > 1 ? raw(html` <span class="muted">+${st.rows.length - 1}</span>`) : ''}</span>
          <span class="paddr">${st.rows[0].address || ''}</span>
          <button class="btn sm ghost" type="button" data-map="drop" data-key="${st.key}">Remove</button>
        </div>`).join('')) : raw('<div class="hold-empty">Tap pins to add stops. They go in the order you tap them.</div>')}
      ${full ? raw('<div class="form-note">Nine stops is the most a directions link can carry.</div>') : ''}
      <label class="chk"><input type="checkbox" data-map="back"${ui.mapBackToShop ? ' checked' : ''}> Back to the shop at the end</label>
      <div class="actions row">
        ${url ? raw(html`<a class="btn" href="${url}" target="_blank" rel="noopener noreferrer">Open route (${stops.length})</a>`)
              : raw('<button class="btn" type="button" disabled>Open route</button>')}
      </div>
      <div class="form-note">Opens Google Maps. Nothing is saved — the run lives in the link.</div>
    </div>`;
}

/** Tap a pin: everything at that address, and the two ways out of it. */
function stackSheet(st, g) {
  if (!st) return '';
  const first = st.rows[0];
  const nav = navUrl(st.lat, st.lng);
  const planned = ui.mapStops.includes(st.key);
  // D53: precision is said in words, here, instead of being drawn as a shape.
  // Rooftop says nothing — it is the normal case and needs no apology.
  const prec = precisionNote(st.precision, g.precision_legend);
  return html`
    <div class="sheet mapsheet">
      <div class="sheet-h">${first.customer || first.label}${st.rows.length > 1 ? raw(html` <span class="count">${st.rows.length}</span>`) : ''}</div>
      <div class="sheet-addr">${first.address || 'No address on file'}</div>
      ${prec ? raw(html`<div class="sheet-prec"><strong>${prec.lead}</strong> — ${prec.rest}</div>`) : ''}
      <div class="card dlist">
        ${raw(st.rows.map((r) => html`
          <div class="srow">
            <span class="chip mk-${r.kind}">${MAP_KIND_LABEL[r.kind]}</span>
            <span class="sid">${r.label}</span>
            <span class="sline">${r.line}</span>
            <a class="btn sm ghost" href="${r.href}">Open</a>
          </div>`).join(''))}
      </div>
      <div class="actions row">
        ${nav ? raw(html`<a class="btn" href="${nav}" target="_blank" rel="noopener noreferrer">Navigate</a>`) : ''}
        ${ui.mapPlan ? raw(html`<button class="btn ghost" type="button" data-map="${planned ? 'drop' : 'add'}" data-key="${st.key}">
          ${planned ? 'Remove from run' : 'Add to run'}</button>`) : ''}
        <button class="btn ghost" type="button" data-map="close">Close</button>
      </div>
    </div>`;
}

/**
 * Off the map — the rows that wanted a pin and could not have one.
 *
 * This is not an error list, it is a WORK list: every line is an address the
 * vault needs fixed, or a customer who is genuinely out of state. Hiding them
 * would make the map quietly lie about how much work it is showing.
 */
function offMapList(rows) {
  if (!rows.length) return '';
  const groups = groupOff(rows);
  return html`
    <h2>Off the map <span class="count">${rows.length}</span></h2>
    <div class="card dlist offmap">
      <div class="form-note">No usable address — fix these in the vault and they appear next run.</div>
      ${raw(groups.map((grp) => html`
        <div class="offgrp"><div class="offhead">${grp.label}</div>
          ${raw(grp.rows.map((r) => html`
            <div class="srow">
              <span class="sid">${r.label}</span>
              <span class="sline">${r.customer || r.line}</span>
              <span class="paddr">${r.address || '(no address)'}</span>
              <a class="btn sm ghost" href="${r.href}">Open</a>
            </div>`).join(''))}
        </div>`).join(''))}
    </div>`;
}

/** List | Map. The List view below it is untouched by D52. */
function dispatchSwitch(nowShowing) {
  const tab = (v, label) => html`<button type="button" class="seg${nowShowing === v ? ' on' : ''}"
    data-dview="${v}" aria-pressed="${nowShowing === v ? 'true' : 'false'}">${label}</button>`;
  return html`<div class="segbar">${raw(tab('list', 'List'))}${raw(tab('map', 'Map'))}</div>`;
}

const KIND_LABEL = { PICKUP: 'PICKUP', DELIVER: 'DELIVER' };

/**
 * One run. `compact` (unit page, ticket detail) drops the buttons and links out
 * to the board instead — one place owns the actions.
 * Addresses are tap-to-copy on purpose: no map links (this supersedes the
 * earlier pick-ups order's tap-to-map line).
 */
function dispatchRow(r, opts = {}) {
  const pend = pendingForDispatch(r.id);
  const compact = !!opts.compact;
  const mine = opts.highlight && opts.highlight === r.id;
  const claim = sheetOpen('claim', r.id);
  const done = sheetOpen('done', r.id);

  const btns = [];
  if (!compact && r.status === 'OPEN') btns.push(html`<button class="btn sm" type="button" data-sheet="claim" data-id="${r.id}">Claim</button>`);
  if (!compact && r.status === 'SCHEDULED') {
    btns.push(html`<button class="btn sm" type="button" data-sheet="done" data-id="${r.id}">Done</button>`);
    btns.push(html`<button class="btn sm ghost" type="button" data-sheet="claim" data-id="${r.id}">Reassign</button>`);
  }
  if (!compact && r.status !== 'DONE' && canCancel(r, role())) {
    btns.push(html`<button class="btn sm ghost danger-btn" type="button" data-cancel="${r.id}">Cancel</button>`);
  }

  return html`
    <div class="drow${r.status === 'DONE' ? ' is-done' : ''}${mine ? ' hot' : ''}" id="d-${r.id}">
      <div class="drow-top">
        ${raw(chip(KIND_LABEL[r.kind] || r.kind, r.kind === 'PICKUP' ? 'pickup' : 'rent'))}
        ${r.source === 'RENTAL-DELIVER' ? raw(chip('Rental delivery', 'rent')) : ''}
        <span class="drow-what">${r.what || '—'}</span>
        <span class="drow-src" title="${r.source}">${SOURCE_GLYPH[r.source] || ''}</span>
      </div>
      ${r.customer ? raw(html`<div class="drow-who">${r.customer}</div>`) : ''}
      ${r.address ? raw(html`<button type="button" class="addr" data-copy="${r.address}" title="Tap to copy">${r.address}</button>`) : ''}
      <div class="drow-meta">
        <span class="when">${r.date && isDateStr(r.date) ? fmtDateFull(r.date) : 'any time'}</span>
        ${r.billed_through ? raw(html` · billed through ${fmtDateFull(r.billed_through)}`) : ''}
        ${r.serial ? raw(html` · <a href="#/unit/${raw(enc(r.serial))}">#${r.serial}</a>`) : ''}
        ${r.ticket ? raw(html` · <a href="#/ticket/${raw(enc(r.ticket))}">${r.ticket}</a>`) : ''}
        ${r.agreement != null ? raw(html` · <a class="chip agmt" href="${agreementHref(r.agreement)}">${r.agreement}</a>`) : ''}
      </div>
      ${r.rig || r.driver ? raw(html`<div class="chips">
        ${r.driver ? raw(chip(r.driver, 'driver')) : ''}${r.rig ? raw(chip(r.rig, 'rig')) : ''}
        ${r.status === 'DONE' && r.done ? raw(chip(`done ${fmtDate(r.done)}`, 'ok')) : ''}</div>`) : ''}
      ${r.note ? raw(html`<div class="drow-note">${r.note}</div>`) : ''}
      ${raw(pendingLine(pend.length))}
      ${raw(pend.map(undoControl).join(''))}
      ${compact ? raw(html`<div class="drow-btns"><a class="btn sm ghost" href="#/dispatch/${raw(enc(r.id))}">On the board</a></div>`)
        : (btns.length ? raw(html`<div class="drow-btns">${raw(btns.join(''))}</div>`) : '')}
      ${claim ? raw(claimForm(r)) : ''}
      ${done ? raw(doneForm(r)) : ''}
    </div>`;
}

function claimForm(r) {
  const drivers = driverChoices(state.me);
  const date = r.date && isDateStr(r.date) ? r.date : todayCentral();
  return html`
    <form class="write sheet" data-action="dispatch_claim" data-id="${r.id}">
      <label>Who's driving</label>
      ${raw(toggle('driver', drivers.map((n) => [n, n]), r.driver && drivers.includes(r.driver) ? r.driver : defaultDriver(state.me)))}
      <label for="cf-rig">Rig</label>
      <select id="cf-rig" name="rig" required>
        ${raw(RIGS.map((x) => html`<option value="${x}"${x === r.rig ? raw(' selected') : ''}>${x}</option>`).join(''))}
      </select>
      <label for="cf-date">Day</label>
      <input id="cf-date" name="date" type="date" value="${date}" required>
      <div class="hint" data-hint="rig" hidden></div>
      ${raw(sheetButtons(r.status === 'SCHEDULED' ? 'Reassign' : 'Claim it'))}
      <div class="form-note">A proposal — the row stays where it is until the next run moves it.</div>
    </form>`;
}

function doneForm(r) {
  // D134: the driver's door-to-door time — optional before the engine's date, required from it (every role).
  const live = hoursLive(state.snapshot);
  const required = live && hoursRequired(state.snapshot, todayCentral());
  return html`
    <form class="write sheet" data-action="dispatch_done" data-id="${r.id}"${required ? raw(' data-hours-gate="1"') : ''}>
      ${r.source === 'RENTAL-RETURN' ? raw(html`<div class="note"><strong>Bringing it home</strong>This brings ${r.serial ? `#${r.serial}` : 'the unit'} home and ends the agreement at the next run.</div>`) : ''}
      ${r.source === 'RENTAL-DELIVER' ? raw(deliverDoneNote(r)) : ''}
      ${live ? raw(html`<div class="hours-field">${raw(hoursStepper('hours', `Hours on this run${required ? '' : ' (optional)'}`, 0))}
        <div class="form-note">Door to door, quarter hours.</div></div>`) : ''}
      <label for="df-note">Note (optional)</label>
      <textarea id="df-note" name="note" placeholder="hours on the meter, damage, who signed"></textarea>
      ${raw(sheetButtons('Mark it done', required))}
    </form>`;
}

/** D64: Done on a rental delivery IS the out. Say what the tap sets off. */
function deliverDoneNote(r) {
  const a = agreementForRow(r, agreements());
  const id = r.agreement != null ? r.agreement : (a ? a.agreement : null);
  const lead = a && a.lead ? a.lead : null;
  return html`<div class="note"><strong>Delivering it</strong>Marks ${id != null ? id : 'the rental'} on rent from today${lead ? ` and closes lead ${lead} as won` : ''}.</div>`;
}

/** + Add a run. Reached from Dispatch, a unit page, or a hold row (§4). */
function addRunForm(prefill = {}) {
  const p = { kind: 'DELIVER', serial: '', what: '', customer: '', address: '', ticket: null, ...prefill };
  return html`
    <form class="write sheet" data-action="dispatch_add"${p.ticket ? raw(html` data-ticket="${p.ticket}"`) : ''}>
      <label>What kind of run</label>
      ${raw(toggle('kind', KINDS.map((k) => [k, k === 'PICKUP' ? 'Pick something up' : 'Deliver something']), p.kind))}
      <label for="ar-what">What's moving</label>
      <input id="ar-what" name="what" required value="${p.what}" placeholder="unit, parts, whatever it is" autocomplete="off">
      <label for="ar-cust">Customer</label>
      <input id="ar-cust" name="customer" value="${p.customer}" autocomplete="off">
      <label for="ar-addr">Address</label>
      <input id="ar-addr" name="address" value="${p.address}" autocomplete="off">
      <label for="ar-date">Day (optional)</label>
      <input id="ar-date" name="date" type="date">
      <label for="ar-serial">Unit (optional)</label>
      <select id="ar-serial" name="serial"><option value="">— none —</option>${raw(unitOptions(p.serial))}</select>
      <label for="ar-note">Note</label>
      <textarea id="ar-note" name="note" placeholder="gate code, who to ask for"></textarea>
      ${raw(sheetButtons('Add the run'))}
      <div class="form-note">A proposal — it appears on the board after the next run.</div>
    </form>`;
}

/** Pre-fill for "Schedule delivery" from a unit page or a hold row. */
function runPrefillForUnit(u, hold) {
  const ag = u.agreement != null ? agreements().find((a) => a.agreement === u.agreement) : null;
  return {
    kind: u.readiness === 'NEEDS-PICKUP' ? 'PICKUP' : 'DELIVER',
    serial: u.serial,
    what: `${unitName(u)} #${u.serial}`,
    customer: (hold && hold.customer) || u.customer || (ag && ag.customer) || '',
    address: u.job_site || (ag && ag.job_site) || '',
  };
}

/* ---- holds view (v2): expired first and loud, then upcoming by date ---- */

/* ======================================================= 9c. customers (D115) == */

/* The customer index: cached copy draws at once; the server is asked again when the last check is older
 * than CUST_RECHECK_MS (the D109 rule — a PWA stays open for days). A failed recheck keeps the copy. */
function startCustomers(force = false) {
  const had = custIdx.state === 'ready' ? custIdx.data : null;
  if (!had) custIdx = { state: 'loading', data: null, error: null };
  if (force) custIdxCheckedAt = Date.now();
  loadCustomers(ctx(), { force })
    .then((data) => {
      const changed = !had || had.built !== data.built;
      custIdx = { state: 'ready', data, error: null };
      if (changed) render();
    })
    .catch((err) => {
      if (had) return;
      custIdx = { state: 'error', data: null, error: err.message, code: err.code }; render();
    });
}

function startCustomer(id) {
  custCards.set(id, { state: 'loading', data: null, error: null });
  loadCustomer(ctx(), id)
    .then((data) => { custCards.set(id, { state: 'ready', data, error: null }); render(); })
    .catch((err) => { custCards.set(id, { state: 'error', data: null, error: err.message, code: err.code }); render(); });
}

function recentCustomers() {
  try { return pushRecent(JSON.parse(localStorage.getItem(RECENT_KEY) || '[]'), null); } catch (_) { return []; }
}
function rememberCustomer(card) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(pushRecent(recentCustomers(), card))); } catch (_) { /* blocked */ }
}
/** D128: a unit picked from the lookup joins the same recent list. */
function rememberUnit(serial) {
  const u = unitBySerial(serial);
  if (!u) return;
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(pushRecent(recentCustomers(), { kind: 'unit', serial: u.serial, label: `${unitName(u)}` }))); } catch (_) { /* blocked */ }
}

const customerHref = (id) => `#/customer/${enc(id)}`;

function customerRow(c, sub) {
  return html`<a class="drow cu-row" href="${raw(customerHref(c.id))}">
    <div class="cu-name">${c.name || '—'}${c.company && c.company !== c.name ? raw(html` <span class="muted">· ${c.company}</span>`) : ''}</div>
    <div class="cu-sub muted">${sub}</div></a>`;
}

/** D128: one of our machines — "#150074 · Factory Cat XR-34 · asset TR-7" + the Fleet row's chips. */
function lookupUnitRow(u) {
  const bits = [`#${u.serial}`, unitName(u), u.asset_item ? `asset ${u.asset_item}` : null].filter(Boolean).join(' · ');
  return html`<a class="drow cu-row cu-unit" href="#/unit/${raw(enc(u.serial))}" data-cu-unit="${u.serial}">
    <div class="cu-name">${bits}</div>${raw(unitChips(u))}</a>`;
}
/** A recent unit row: the live unit when the snapshot still has it, else the label we stored. */
function recentUnitRow(r) {
  const u = unitBySerial(r.serial);
  if (u) return lookupUnitRow(u);
  return html`<a class="drow cu-row cu-unit" href="#/unit/${raw(enc(r.serial))}"><div class="cu-name">#${r.serial}${r.label ? ` · ${r.label}` : ''}</div></a>`;
}

/** The customer half's state line when the index can't answer (D128: drawn UNDER unit hits, never instead of them). */
function customerIndexNote(st) {
  if (st.state === 'loading' || st.state === 'idle') return '<div class="sub muted">Loading customers…</div>';
  return customersGate(st) || '';
}

/** The hits under the search box — patched in place on every keystroke (never a render()). */
function customerResults() {
  const idx = custIdx.data;
  const q = ui.customerQuery.trim();
  if (!q) {
    const recent = recentCustomers();
    if (!recent.length) return custIdx.state === 'ready' ? '' : customerIndexNote(custIdx);
    return html`<div class="sub">Recent</div>${raw(recent.map((r) => (recentKind(r) === 'unit' ? recentUnitRow(r) : customerRow(r, r.city || ''))).join(''))}`;
  }
  // D128: our machines first — the snapshot is already in hand, so this never waits on the customer index.
  const unitHits = searchUnits(q, units());
  const hits = custIdx.state === 'ready' ? searchCustomers(idx, q) : [];
  const cap = idx && idx.customers && hits.length >= 25 ? html`<div class="sub muted">First 25 — keep typing.</div>` : '';
  const custRows = hits.map((c) => customerRow(c, [c.city, c.last ? `last sale ${c.last}` : null].filter(Boolean).join(' · '))).join('') + cap;
  const unitRows = unitHits.map(lookupUnitRow).join('');
  const note = custIdx.state === 'ready' ? '' : customerIndexNote(custIdx);
  if (!unitHits.length && !hits.length) {
    if (note) return note;
    return q.length >= 3
      ? html`<div class="empty"><strong>No machine or customer matches “${q}”.</strong>Try fewer words — serial, asset #, name, company or city.</div>`
      : html`<div class="empty"><strong>No customer matches “${q}”.</strong>Try fewer words — it searches name, company and city.</div>`;
  }
  // A single group draws without a head; both → Our machines above Customers.
  if (unitHits.length && hits.length) return html`<div class="sub">Our machines</div>${raw(unitRows)}<div class="sub">Customers</div>${raw(custRows)}`;
  if (unitHits.length) return unitRows + note;
  return custRows;
}

function customersGate(st) {
  if (st.state === 'error' && st.code === 'forbidden') return emptyState('Customer history isn’t open to this link.', 'The lookup is the crew’s — owner, sales and service.');
  if (st.state === 'error' && st.code === 'no-customers') return emptyState('Customers aren’t published yet.', 'The engine pushes them from QuickBooks on its next run.');
  if (st.state === 'error') return html`${raw(emptyState('Couldn’t load customers.', st.error || ''))}<button class="btn sm ghost" type="button" data-cu-reload>Try again</button>`;
  return null;
}

/** D128: `#/customers?q=…` pre-fills the box (the ticket's "N matches" row). */
function lookupQueryFromHash(hash) {
  const m = /^#\/customers\?(.*)$/.exec(hash || '');
  if (!m) return null;
  try { return new URLSearchParams(m[1]).get('q'); } catch (_) { return null; }
}

function viewCustomers() {
  if (custIdx.state === 'idle') startCustomers();
  else if (custIdx.state === 'ready' && Date.now() - custIdxCheckedAt > CUST_RECHECK_MS) startCustomers(true);
  const head = html`<h1>Look up</h1><div class="sub">Our machines · QuickBooks sales history${custIdx.data ? raw(html` · ${custIdx.data.count || (custIdx.data.customers || []).length} customers · as of ${fmtInstantCentral(custIdx.data.built || '')}`) : ''}</div>`;
  // D128: the box always draws — unit search reads the snapshot; the customer half says its own state under it.
  return html`${raw(head)}
    <input type="search" class="completed-q cu-q" id="cu-q" value="${ui.customerQuery}" placeholder="Serial, asset #, customer, company or city" autocomplete="off" autocapitalize="off" spellcheck="false">
    <div id="cu-results" class="card cu-results">${raw(customerResults())}</div>`;
}

function customerDocRow(d) {
  const st = docStatus(d);
  const lines = Array.isArray(d.lines) ? d.lines : [];
  const meta = [d.po ? `PO ${d.po}` : null, d.ordered_by ? `ordered by ${d.ordered_by}` : null].filter(Boolean).join(' · ');
  return html`<div class="cu-doc">
    <div class="cu-doc-top"><span class="prow-po">${docTitle(d)}</span> · ${d.date || '—'} · <span class="num">${fmtCents(d.total)}</span>
      ${st.label ? raw(html` <span class="chip cu-${st.tone}">${st.label}</span>`) : ''}
      ${st.tone === 'open' && typeof d.balance === 'number' && d.balance > 0 && d.balance !== d.total ? raw(html` <span class="muted">${fmtCents(d.balance)} due</span>`) : ''}</div>
    ${meta ? raw(html`<div class="cu-sub muted">${meta}</div>`) : ''}
    ${lines.length ? raw(html`<div class="cu-lines">${raw(lines.map((l) => html`<div class="cu-line"><span class="cu-qty">${typeof l.qty === 'number' ? l.qty + ' ×' : ''}</span><span class="cu-desc">${l.desc || '—'}</span><span class="num muted">${fmtCents(l.amount)}</span></div>`).join(''))}</div>`) : ''}
  </div>`;
}

function viewCustomer(id) {
  const crumb = '<a class="crumb" href="#/customers">‹ Customers</a>';
  if (!id) return crumb + emptyState('No customer picked.');
  if (!custCards.has(id)) startCustomer(id);
  const st = custCards.get(id);
  if (st.state === 'error' && st.code === 'not-found') return crumb + emptyState(`Customer ${id} isn’t published.`, 'It may be brand new — the engine pushes new customers on its next run.');
  const gate = customersGate(st);
  if (gate) return crumb + gate;
  if (st.state !== 'ready') return crumb + '<div class="loading">Loading…</div>';
  const c = st.data;
  rememberCustomer(c);
  const tel = telTarget(c.phone);
  const where = [c.city, c.state].filter(Boolean).join(', ');
  const docs = Array.isArray(c.docs) ? c.docs : [];
  const tr = onTracker(state.snapshot, c);
  const trRows = [
    ...tr.tickets.map((t) => html`<a class="drow cu-row" href="#/ticket/${raw(enc(t.ticket))}"><span class="prow-po">${t.ticket}</span> · ${t.equipment || ''} · <span class="muted">${(t.stage || '').toLowerCase()}</span></a>`),
    ...tr.agreements.map((a) => (a.agreement == null
      ? html`<div class="drow cu-row"><span class="prow-po">⚠️ unbilled rental</span> · ${a.serial ? '#' + a.serial : ''}</div>`
      : html`<a class="drow cu-row" href="${raw(agreementHref(a.agreement))}"><span class="prow-po">${a.agreement}</span> · ${a.serial ? '#' + a.serial : ''} · <span class="muted">${(a.status || 'ACTIVE').toLowerCase()}</span></a>`)),
    ...tr.parts.map((p) => html`<a class="drow cu-row" href="${raw(partsHref(p.order))}"><span class="prow-po">${p.order}</span> · ${(p.parts || '').split('\n')[0]} · <span class="muted">${(p.stage || '').toLowerCase()}</span></a>`),
    ...tr.leads.map((l) => html`<a class="drow cu-row" href="#/lead/${raw(enc(l.lead))}"><span class="prow-po">${l.lead}</span> · ${l.machine || l.interest || ''} · <span class="muted">${(l.stage || '').toLowerCase()}</span></a>`),
  ];
  return html`${raw(crumb)}
    <h1>${c.name || '—'}${c.active === false ? raw(' <span class="chip">inactive</span>') : ''}</h1>
    ${c.company && c.company !== c.name ? raw(html`<div class="sub">${c.company}</div>`) : ''}
    <h2>Reach them</h2>
    <div class="card"><dl class="kv">
      ${raw(kvRow('Contact', c.contact || ''))}
      ${raw(kvRow('Phone', c.phone ? raw(tel ? html`<a href="tel:${raw(encodeURIComponent(tel))}">${c.phone}</a>` : html`${c.phone}`) : ''))}
      ${raw(kvRow('Email', c.email ? raw(html`<a href="mailto:${raw(encodeURIComponent(c.email))}">${c.email}</a>`) : ''))}
      ${raw(kvRow('Where', where))}
    </dl></div>
    <h2>Sales</h2>
    <div class="card cu-sales">
      <div class="sub">${salesCaption(c)}${typeof c.balance === 'number' && c.balance > 0 ? raw(html` · <span class="cu-open">${fmtCents(c.balance)} open</span>`) : ''}</div>
      ${docs.length ? raw(docs.map(customerDocRow).join('')) : raw('<div class="empty muted">No invoices in QuickBooks yet.</div>')}
      ${c.sales_count > docs.length ? raw(html`<div class="sub muted">Last ${docs.length} of ${c.sales_count} — the rest are in QuickBooks.</div>`) : ''}
    </div>
    ${trRows.length ? raw(html`<h2>On the Tracker</h2><div class="card">${raw(trRows.join(''))}</div>`) : ''}`;
}

function viewHolds() {
  const r = holdsRollup();
  const unitLink = (h) => html`<a href="#/unit/${raw(encodeURIComponent(h.serial))}"><span class="unit-serial">#${h.serial}</span>${h.model ? raw(html` ${h.model}`) : ''}</a>`;
  // A hold is a promise to put a machine somewhere on a day — so the row books
  // the truck for it (§4), pre-filled from the unit and the hold's customer.
  const row = (h, withPill) => html`
    <div class="hrow">
      <div class="hold-top"><span class="hold-win">${fmtRange(h.start, h.end)}</span>${withPill ? raw(holdPill(h)) : ''}</div>
      <div class="hold-who">${raw(unitLink(h))}</div>
      <div class="hold-meta">${h.customer || '—'}${h.purpose ? raw(html` · ${h.purpose}`) : ''} · held by ${h.held_by || '—'}</div>
      ${isAgmtHold(h)
        ? raw(html`<div class="hold-meta">Rental <a href="${agreementHref(agmtIdOf(h))}">${agmtIdOf(h)}</a> — clears itself on delivery</div>`)
        : raw(html`<button class="btn sm ghost" type="button" data-sheet="add-run" data-serial="${h.serial}" data-hold="${h.id || ''}">Schedule delivery</button>`)}
    </div>`;

  // D88: un-tabbed, not deleted — reached from Rentals, so it walks back there.
  const crumb = '<a class="crumb" href="#/rentals">‹ Rentals</a>';
  if (!r.expired.length && !r.upcoming.length) return html`${raw(crumb)}<h1>Holds</h1>${raw(emptyState('Nothing on hold.'))}`;

  const expired = r.expired.length ? html`
    <h2 class="danger">Expired holds — release or extend</h2>
    <div class="card holds danger">${raw(r.expired.map((h) => row({ ...h, status: 'expired' }, true)).join(''))}</div>` : '';

  const groups = groupByDate(r.upcoming).map((g) => html`
    <h2>${g.date ? fmtDateFull(g.date) : 'Unknown date'}</h2>
    <div class="card holds">${raw(g.items.map((h) => row(h, true)).join(''))}</div>`);

  return html`${raw(crumb)}<h1>Holds</h1>${raw(msgBlock())}
    <div class="sub">${r.upcoming.length} upcoming${r.expired.length ? raw(html` · <span class="none">${r.expired.length} expired</span>`) : ''}</div>
    ${sheetOpen('add-run') ? raw(addRunForm((ui.form && ui.form.arg) || {})) : ''}
    ${raw(expired)}${raw(groups.join(''))}`;
}

/* ============================================== leads (schema 5) ========== */

/**
 * The Leads tab. Top to bottom: scoreboard · insights · + New lead · chips ·
 * the five-column board · the closed strip.
 *
 * ONE RULE ABOVE THE REST: money here is ABSENT, not zero. Service sees every
 * figure but commissions (Matt 2026-11-30): the Worker deletes
 * `potential_commission`, `leads_summary.commission_rates`, `money_fields` and
 * `scoreboard.money` (every commission figure lives there) for a `service`
 * token, and the page draws what arrives. So every money render below is
 * guarded by amount(), and a guard that fails draws NOTHING — no "—",
 * no "$0", no greyed placeholder. A placeholder would tell Josh exactly where
 * the number he can't see lives.
 */

const leadOpts = () => optionsFrom(leadsSummary());

/**
 * `quote.file` is a URL the engine put in the snapshot, and it becomes an
 * href. Escaping stops it breaking the attribute but not a `javascript:` or
 * `data:` scheme, so the scheme is checked here and a link is drawn only for
 * one we would follow ourselves. Anything else renders as no link at all.
 */
const httpUrl = (v) => (typeof v === 'string' && /^https?:\/\//i.test(v.trim()) ? v.trim() : null);
const scoreOpen = () => (ui.showScore == null ? role() === 'sales' : ui.showScore);

function viewLeads() {
  if (!hasLeads()) {
    return html`<h1>Leads</h1>${raw(emptyState('No leads in this snapshot.',
      'This board is running on an older snapshot — leads arrive with the next run.'))}`;
  }
  const all = leads();
  const opens = pendingLeadOpens();
  const filter = ui.leadFilter;
  const meName = (state.me && state.me.name) || null;
  const counts = chipCounts(all, meName);

  const chips = [['all', 'All'], ['mine', 'Mine'], ['stale', 'Stale']].map(([v, label]) =>
    html`<button type="button" class="fchip${filter === v ? ' on' : ''}" data-lead-filter="${v}">${label}<span class="c">${counts[v]}</span></button>`);

  const head = html`<h1>Leads</h1>${raw(msgBlock())}
    ${raw(scoreCard())}
    ${raw(insightsCard())}
    <div class="actions"><button class="btn" type="button" data-sheet="new-lead">+ New lead</button></div>
    ${sheetOpen('new-lead') ? raw(newLeadForm()) : ''}
    ${opens.length ? raw(html`<div class="note"><strong>⏳ ${opens.length} new lead${opens.length > 1 ? 's' : ''} pending</strong>
      ${raw(opens.map((e) => html`<div class="pend-row"><span>${pl(e).customer || '—'}${pl(e).machine ? ` · ${pl(e).machine}` : ''}</span>${raw(undoControl(e))}</div>`).join(''))}
      <div style="margin-top:6px">The engine assigns the lead number at the next run.</div></div>`) : ''}
    <div class="fchips" role="group" aria-label="Filter leads">${raw(chips.join(''))}</div>`;

  if (!all.length && !opens.length) {
    return head + emptyState('No leads yet.', 'Write one down above — it shows here as pending until the next run picks it up.');
  }

  const cols = boardColumns(all, { filter, me: state.me, summary: leadsSummary() }).map((c) => kanColumn({
    key: `leads:${c.key}`, id: `lead-col-${enc(c.key)}`, cls: `col-${enc(c.key)}`,
    label: c.label, count: c.count, cards: c.leads.map(leadCard),
  }));

  return html`${raw(head)}
    <div class="kan-wrap"><div class="kanban">${raw(cols.join(''))}</div></div>
    <div class="form-note">Swipe the columns sideways. Tap a card for the whole lead.</div>
    ${raw(backburnerStrip(filter, meName))}
    ${raw(closedStrip(filter, meName))}`;
}

/**
 * D143 BB12b — parked leads, folded away under the board, soonest `until` first.
 * All / Mine apply (the Stale chip shows none: a parked lead is never stale).
 * The value draws only as a number — absent is not zero, as everywhere on this tab.
 */
function backburnerStrip(filter, meName) {
  const rows = backburnerLeads(leads(), filter, meName);
  if (!rows.length && !leads().some(isParked)) return '';
  return html`
    <h2 id="bb-strip"><button type="button" class="disclose" data-bb-toggle="1" aria-expanded="${ui.showBackburner ? 'true' : 'false'}">
      ${ui.showBackburner ? '▾' : '▸'} Backburner${rows.length ? raw(html` <span class="count">${rows.length}</span>`) : ''}</button></h2>
    ${ui.showBackburner ? raw(html`<div class="card dlist">
      ${rows.length ? raw(rows.map((l) => {
        const b = l.backburner || {};
        const v = amount(l.value);
        return html`
        <a class="drow lead-parked" href="#/lead/${raw(enc(l.lead))}">
          <div class="drow-top">
            ${raw(chip(b.until ? `back ${fmtDate(b.until)}` : 'back next run', 'hold'))}
            <span class="drow-what">${l.customer || '—'}</span>
            ${pendingForLead(l.lead).length ? raw('<span class="kan-pend">⏳</span>') : ''}
          </div>
          <div class="drow-meta">${l.machine || INTEREST_LABEL[l.interest] || '—'}${v != null ? ` · ${fmtMoney(v)}` : ''}</div>
          ${b.note ? raw(html`<div class="drow-note bb-note">${b.note}</div>`) : ''}
        </a>`;
      }).join('')) : raw('<div class="hold-empty">Nothing parked under this filter.</div>')}
    </div>`) : ''}`;
}

/** LOST + DEAD, folded away. They linger 14 days so a post-mortem is possible. */
function closedStrip(filter, meName) {
  const rows = closedLeads(leads(), filter, meName);
  return html`
    <h2><button type="button" class="disclose" data-closed-toggle="1" aria-expanded="${ui.showClosedLeads ? 'true' : 'false'}">
      ${ui.showClosedLeads ? '▾' : '▸'} Closed${rows.length ? raw(html` <span class="count">${rows.length}</span>`) : ''}</button></h2>
    ${ui.showClosedLeads ? raw(html`<div class="card dlist">
      ${rows.length ? raw(rows.map((l) => html`
        <a class="drow lead-closed" href="#/lead/${raw(enc(l.lead))}">
          <div class="drow-top">
            ${raw(chip(LEAD_STATUS_LABEL[l.status] || l.status, l.status === 'LOST' ? 'bad' : 'out'))}
            <span class="drow-what">${l.customer || '—'}</span>
          </div>
          <div class="drow-meta">${l.machine || INTEREST_LABEL[l.interest] || '—'}${l.close_reason ? raw(html` · ${REASON_LABEL[l.close_reason] || l.close_reason}`) : ''}${l.closed ? raw(html` · ${fmtDateFull(l.closed)}`) : ''}</div>
          ${l.close_note ? raw(html`<div class="drow-note">${l.close_note}</div>`) : ''}
        </a>`).join('')) : raw('<div class="hold-empty">Nothing closed in the last 14 days.</div>')}
    </div>`) : ''}`;
}

/**
 * One card (§3.4). The money line is omitted wholesale when there is no money
 * to show — see the rule at the top of this section.
 */
function leadCard(l) {
  const pend = pendingForLead(l.lead);
  const v = amount(l.value);
  const c = amount(l.potential_commission);
  const stale = l.stale === 'red' ? '🔴' : l.stale === 'yellow' ? '🟡' : '';
  const money = v == null && c == null ? '' : html`<div class="lead-money">
    ${v != null ? fmtMoney(v) : ''}${v != null && c != null ? ' · ' : ''}${c != null ? raw(html`<span class="lead-comm">${fmtMoney(c)} potential</span>`) : ''}</div>`;
  return html`
    <a class="kan-card lead-card pri-${l.priority || 'MEDIUM'}${l.status !== 'OPEN' ? ' closed' : ''}" href="#/lead/${raw(enc(l.lead))}">
      <div class="kan-row">
        <span class="kan-t">${l.customer || '—'}</span>
        <span class="kan-age${l.stale ? ` stale-${l.stale}` : ''}">${raw(quoteHalfHtml(l))}${stale}${l.age_in_stage_days != null ? `${l.age_in_stage_days}d` : ''}</span>
      </div>
      <div class="kan-eq">${l.machine || INTEREST_LABEL[l.interest] || '—'}</div>
      ${l.returned ? raw(html`<div class="chips">${raw(chip('↩ back from backburner', 'warn'))}</div>`) : ''}
      ${raw(money)}
      ${l.next_action ? raw(html`<div class="kan-issue">${l.next_action}</div>`) : ''}
      <div class="kan-foot">
        <span class="lead-src">${SOURCE_LABEL[l.source] || l.source || ''}</span>
        ${l.assigned ? raw(html`<span class="who" title="${l.assigned}">${String(l.assigned).slice(0, 1)}</span>`) : ''}
        ${l.suggest_dead ? raw('<span class="skull" title="nothing has moved — consider marking it dead">💀</span>') : ''}
        ${pend.length ? raw('<span class="kan-pend">⏳</span>') : ''}
      </div>
    </a>`;
}

/* ---- scoreboard (§3.1) ---- */

/**
 * Five rows, in the spec's order. Rows 1–2 are money and simply do not exist
 * for a `service` token — no placeholder, no explanation, because explaining
 * would itself be the disclosure.
 */
function scoreCard() {
  const sb = scoreboard();
  if (!sb) return '';
  const open = scoreOpen();
  const money = sb.money && typeof sb.money === 'object' ? sb.money : null;
  const base = (money && money.baseline) || {};

  const body = open ? html`
    ${money ? raw(sbOnTable(money)) : ''}
    ${money ? raw(sbCommitted(money)) : ''}
    ${raw(sbBackburner(sb, money))}
    ${money ? raw(sbThisMonth(sb, money, base)) : ''}
    ${raw(sbSpeed(sb.speed || {}))}
    ${raw(sbConversion(sb.conversion || {}))}
    ${raw(sbStale(sb.stale || {}))}` : '';

  return html`
    <section class="score" aria-label="Sales scoreboard">
      <button type="button" class="score-h" data-score-toggle="1" aria-expanded="${open ? 'true' : 'false'}">
        <span>${open ? '▾' : '▸'} Scoreboard</span>
        ${!open && sb.open && sb.open.count != null ? raw(html`<span class="c">${sb.open.count} open</span>`) : ''}
      </button>
      ${raw(body)}
    </section>`;
}

/** Never "commission" alone: it is paid on cash received, not on a handshake. */
function sbOnTable(money) {
  const v = amount(money.on_table_value);
  const c = amount(money.on_table_commission);
  return html`
    <div class="sb-row">
      <div class="sb-l">On the table</div>
      <div class="sb-v">
        <strong>${v == null ? NO_DATA : fmtMoney(v)}</strong>
        ${c != null ? raw(html`<span class="sb-sub">${fmtMoney(c)} potential commission</span>`) : ''}
      </div>
    </div>`;
}

/**
 * "Committed" (D55) — PO in hand, order with the factory, waiting on a serial.
 *
 * It sits directly under "On the table" and is a SUBSET of it, not a sibling:
 * a dollar on an open card is on the table (Matt, 9/4), and a PO does not stop
 * that being true. What it adds is which part of that number is already won
 * and only waiting on the factory — the thing the board could not say before,
 * when a decided deal sat in QUOTED looking undecided.
 *
 * Hidden at zero. "Committed $0" is a row that says nothing on most days, and a
 * scoreboard people scroll past is a scoreboard nobody reads.
 *
 * Money-gated by construction: the whole block only renders when `money` is
 * present, and the Worker deletes `scoreboard.money` outright for a `service`
 * token — so a tech gets no row rather than a row of blanks.
 */
function sbCommitted(money) {
  const n = amount(money.committed_count);
  if (!n) return '';
  const v = amount(money.committed_value);
  const c = amount(money.committed_commission);
  const sub = [`${n} PO${n === 1 ? '' : 's'} in hand`, c != null ? `${fmtMoney(c)} potential commission` : null]
    .filter(Boolean).join(' · ');
  return html`
    <div class="sb-row sb-committed">
      <div class="sb-l">Committed</div>
      <div class="sb-v">
        <strong>${v == null ? NO_DATA : fmtMoney(v)}</strong>
        <span class="sb-sub">${sub}</span>
      </div>
    </div>`;
}

/**
 * D143 BB12e — "6 leads · $84,200 · next back Feb 15". Every role gets the row; the dollar
 * figure rides only when `scoreboard.money` is there (the Worker strips it whole for service,
 * and `backburner_value` lives inside it). Nothing parked → no row. Tapping opens the strip.
 */
function sbBackburner(sb, money) {
  const line = backburnerLine(sb, money, fmtMoney, fmtDate);
  if (!line) return '';
  return html`
    <button type="button" class="sb-row sb-tap" data-bb-open="1">
      <div class="sb-l">Backburner</div>
      <div class="sb-v"><strong>${line}</strong></div>
    </button>`;
}

const ARROW = { up: '↑', down: '↓', flat: '—' };

/**
 * Three figures, each against the same three-month baseline the engine sent.
 * The delta is a direction and the average it is measured against — not a
 * percentage change, which on a two-deal month is noise wearing a suit.
 * The caption names the comparison once so three arrows don't have to.
 */
function sbThisMonth(sb, money, base) {
  const tm = sb.this_month || {};
  const stat = (label, value, shown, avg, fmt) => {
    const d = delta(value, avg, fmt);   // T-06: flat when the two read the same
    return html`<div class="sb-stat">
      <b>${shown == null ? NO_DATA : shown}</b>
      <span>${label}</span>
      ${d.dir === 'none' ? '' : raw(html`<em class="d-${d.dir}">${ARROW[d.dir]} ${fmt(d.avg)}</em>`)}
    </div>`;
  };
  const plain = (n) => (n == null ? '' : String(Math.round(n * 10) / 10));
  const wonValue = amount(money.this_month_won_value);
  const comm = amount(money.this_month_commission);
  const wins = amount(tm.won_count);
  const winsAvg = amount(tm.baseline_won_count_avg != null ? tm.baseline_won_count_avg : base.won_count_avg);
  const months = Array.isArray(base.months) && base.months.length ? base.months.length : 3;

  return html`
    <div class="sb-row">
      <div class="sb-l">This month${tm.month ? raw(html` <span class="sb-m">${tm.month}</span>`) : ''}</div>
      <div class="sb-stats">
        ${raw(stat('wins', wins, wins, winsAvg, plain))}
        ${raw(stat('won', wonValue, wonValue == null ? null : fmtMoney(wonValue), amount(base.won_value_avg), fmtMoney))}
        ${raw(stat('potential commission', comm, comm == null ? null : fmtMoney(comm), amount(base.commission_avg), fmtMoney))}
      </div>
      <div class="sb-cap">vs. your last ${months} mo avg</div>
    </div>`;
}

function sbSpeed(sp) {
  const streak = Number(sp.same_day_streak) || 0;
  return html`
    <div class="sb-row">
      <div class="sb-l">Speed</div>
      <div class="sb-v">
        <strong>${statOr(sp.median_hours_to_contact, 'h')}</strong>
        <span class="sb-sub">median to first contact${sp.n != null ? ` · n=${sp.n}` : ''}${sp.window_days ? ` · last ${sp.window_days}d` : ''}</span>
      </div>
      <div class="sb-cap">${streak >= 3 ? '🔥 ' : ''}${streak} same-day streak</div>
    </div>`;
}

function sbConversion(cv) {
  // `insufficient` is the engine saying "don't read anything into this yet".
  // Honour it for the whole row — three individually-hedged numbers still read
  // as a rate to somebody scanning the page.
  if (cv.insufficient) {
    const min = (insights() && insights().min_n) || 5;
    return html`
      <div class="sb-row">
        <div class="sb-l">Conversion</div>
        <div class="sb-v"><span class="sb-none">not enough data yet (n=${cv.n == null ? 0 : cv.n}/${min})</span></div>
      </div>`;
  }
  return html`
    <div class="sb-row">
      <div class="sb-l">Conversion${cv.window_days ? raw(html` <span class="sb-m">last ${cv.window_days}d</span>`) : ''}</div>
      <div class="sb-stats">
        <div class="sb-stat"><b>${pctOr(cv.received_to_quoted_pct)}</b><span>received → quoted</span></div>
        <div class="sb-stat"><b>${pctOr(cv.quoted_to_won_pct)}</b><span>quoted → won</span></div>
        <div class="sb-stat"><b>${statOr(cv.median_days_to_win, 'd')}</b><span>median to win</span></div>
      </div>
    </div>`;
}

/** Tapping the row applies the Stale chip below — the row IS the filter. */
function sbStale(st) {
  const n = Number(st.count) || 0;
  return html`
    <button type="button" class="sb-row sb-tap" data-lead-filter="stale">
      <div class="sb-l">Stale</div>
      <div class="sb-v">
        <strong>${n}</strong>
        <span class="sb-chips">
          ${st.red ? raw(chip(`🔴 ${st.red}`, 'bad')) : ''}
          ${st.yellow ? raw(chip(`🟡 ${st.yellow}`, 'warn')) : ''}
          ${!n ? raw('<span class="sb-sub">nothing rotting</span>') : ''}
        </span>
      </div>
      ${n ? raw('<div class="sb-cap">tap to show just these</div>') : ''}
    </button>`;
}

/* ---- insights (§3.2) ---- */

/** A small table. `rows` is [[cell, cell, …], …]; empty renders the null phrase. */
function insightTable(title, headers, rows, caption) {
  return html`
    <div class="ins-t">
      <div class="ins-h">${title}</div>
      ${rows.length ? raw(html`<table class="ins">
        <thead><tr>${raw(headers.map((h, i) => html`<th${i ? raw(' class="n"') : ''}>${h}</th>`).join(''))}</tr></thead>
        <tbody>${raw(rows.map((r) => html`<tr>${raw(r.map((c, i) => html`<td${i ? raw(' class="n"') : ''}>${c}</td>`).join(''))}</tr>`).join(''))}</tbody>
      </table>`) : raw(html`<div class="ins-none">${NO_DATA}</div>`)}
      ${caption ? raw(html`<div class="ins-cap">${caption}</div>`) : ''}
    </div>`;
}

/** Sorted entries of an insights sub-object, skipping the `_`-prefixed extras. */
function insEntries(obj, sortKey = 'leads') {
  if (!obj || typeof obj !== 'object') return [];
  return Object.entries(obj)
    .filter(([k, v]) => !k.startsWith('_') && v && typeof v === 'object')
    .sort((a, b) => (Number(b[1][sortKey]) || 0) - (Number(a[1][sortKey]) || 0) || a[0].localeCompare(b[0]));
}

function insightsCard() {
  const ins = insights();
  if (!ins) return '';
  const open = ui.showInsights;
  const win = ins.window_days || 90;

  const body = open ? html`
    ${ins.insufficient ? raw(html`<div class="ins-warn">${NO_DATA} yet — ${ins.n == null ? 0 : ins.n} of ${ins.min_n == null ? 5 : ins.min_n} closed leads in the window. The tables fill in as deals close.</div>`) : ''}
    ${raw(insightTable('By source', ['Source', 'Leads', 'Won', 'Win rate'],
      insEntries(ins.by_source).map(([k, v]) => [SOURCE_LABEL[k] || k, v.leads ?? 0, v.won ?? 0, pctOr(v.win_rate_pct)])))}
    ${raw(insightTable('By interest', ['Interest', 'Leads', 'Won', 'Win rate'],
      insEntries(ins.by_interest).map(([k, v]) => [INTEREST_LABEL[k] || k, v.leads ?? 0, v.won ?? 0, pctOr(v.win_rate_pct)]),
      ins.by_interest && ins.by_interest._rental_share_of_wins_pct != null
        ? `Rental is ${pctOr(ins.by_interest._rental_share_of_wins_pct)} of wins` : null))}
    ${raw(insightTable('Machines asked for', ['Machine', 'Leads', 'Won'],
      insEntries(ins.machines).map(([k, v]) => [k, v.leads ?? 0, v.won ?? 0])))}
    ${raw(insightTable('Why we lose', ['Reason', 'Count'],
      Object.entries((ins.lost && ins.lost.reasons) || {}).sort((a, b) => b[1] - a[1])
        .map(([k, n]) => [REASON_LABEL[k] || k, n]),
      lostCaption(ins.lost)))}
    ${raw(insightTable('Funnel — median business days', ['Stage', 'Days'],
      Object.entries((ins.funnel && ins.funnel.median_bdays_in_stage) || {})
        .map(([k, v]) => [LEAD_STAGE_LABEL[k] || k, statOr(v)]),
      ins.funnel ? `Quote to decision: ${statOr(ins.funnel.median_quote_to_decision_bdays, ' business days')}` : null))}
    ${raw(insightTable('By ZIP', ['ZIP', 'Leads', 'Won'],
      insEntries(ins.by_zip).map(([k, v]) => [k, v.leads ?? 0, v.won ?? 0])))}` : '';

  return html`
    <section class="ins-card" aria-label="Pipeline insights">
      <button type="button" class="score-h" data-insights-toggle="1" aria-expanded="${open ? 'true' : 'false'}">
        <span>${open ? '▾' : '▸'} Pipeline insights — last ${win} days</span>
      </button>
      ${raw(body)}
    </section>`;
}

function lostCaption(lost) {
  if (!lost) return null;
  const w = amount(lost.median_value_won);
  const l = amount(lost.median_value_lost);
  if (w == null && l == null) return null;
  return `Median deal — won ${w == null ? NO_DATA : fmtMoney(w)} · lost ${l == null ? NO_DATA : fmtMoney(l)}`;
}

/* ---- + New lead (§3.3, any role) ---- */

function newLeadForm() {
  const o = leadOpts();
  const meName = (state.me && state.me.name) || '';
  const mine = o.assignees.includes(meName) ? meName : o.assignees[0];
  const short = (list, labels) => list.map((v) => [v, labels[v] || v]);
  return html`
    <form class="write sheet" data-action="lead_open">
      <label for="nl-cust">Customer</label>
      <input id="nl-cust" name="customer" required autocomplete="off">

      <label for="nl-contact">Who you talked to</label>
      <input id="nl-contact" name="contact" autocomplete="off">
      <div class="dates">
        <div><label for="nl-phone">Phone</label><input id="nl-phone" name="phone" type="tel" autocomplete="off"></div>
        <div><label for="nl-email">Email</label><input id="nl-email" name="email" type="email" autocomplete="off"></div>
      </div>

      <label>How they found us</label>
      ${raw(toggle('source', short(o.sources, SOURCE_LABEL), o.sources.includes('PHONE') ? 'PHONE' : o.sources[0]))}

      <label>What they want</label>
      ${raw(toggle('interest', short(o.interests, INTEREST_LABEL), o.interests.includes('RENTAL') ? 'RENTAL' : o.interests[0]))}

      <label>Which machine</label>
      ${raw(toggle('machine_mode', [['TEXT', 'Type it'], ['UNIT', 'Pick one of ours']], 'TEXT'))}
      <div data-when="machine_mode=TEXT">
        <input id="nl-machine" name="machine" placeholder="what they asked for — brand, size, anything" autocomplete="off">
      </div>
      <div data-when="machine_mode=UNIT" hidden>
        <select id="nl-serial" name="serial"><option value="">— none —</option>${raw(unitOptions())}</select>
      </div>

      <label for="nl-site">Site</label>
      <input id="nl-site" name="site" placeholder="city, or the address if you have it" autocomplete="off">

      <label>Priority</label>
      ${raw(toggle('priority', LEAD_PRIORITIES.map((p) => [p, PRI_LABEL[p] || p]), 'MEDIUM'))}

      <label>Whose lead</label>
      ${raw(toggle('assigned', o.assignees.map((n) => [n, n]), mine))}

      <label for="nl-next">Next action</label>
      <input id="nl-next" name="next_action" placeholder="call back Thursday, send the quote…" autocomplete="off">

      <label for="nl-note">Note</label>
      <textarea id="nl-note" name="note" placeholder="what they said"></textarea>

      ${raw(sheetButtons('Open the lead'))}
      <div class="form-note">A proposal. The engine assigns the lead number at the next run, and flags a duplicate in the run report rather than here.</div>
    </form>`;
}

/* ---- lead detail (§3.5) ---- */

/* ---- D83: machine quotes on the lead ---------------------------------- */

const QUOTE_TONE = { quiet: 'qs-quiet', muted: 'qs-muted', strong: 'qs-strong', bad: 'qs-bad', expired: 'qs-expired' };

/** The lead-head chip: "Q2001 · sent 10/8 · Viewed 10/9", or "Q2003 · sending…" while the engine catches up. */
function quoteChipHtml(l) {
  const sending = pendingQuoteSends(l.lead);
  if (sending.length) return html`<span class="chip qchip qs-quiet">${sending[sending.length - 1].result.number} · sending…</span>`;
  const q = l.quote && typeof l.quote === 'object' ? l.quote : null;
  if (!isTracked(q)) return '';
  return html`<span class="chip qchip ${QUOTE_TONE[quoteState(q).tone]}">${quoteChipText(q)}</span>`;
}

/** The kanban card's half-chip, QUOTED column only: "not viewed" / "Viewed 10/9" / "Expired". */
function quoteHalfHtml(l) {
  if (l.stage !== 'QUOTED') return '';
  if (pendingQuoteSends(l.lead).length) return html`<span class="qhalf qs-quiet">sending…</span>`;
  const q = l.quote && typeof l.quote === 'object' ? l.quote : null;
  if (!isTracked(q)) return '';
  const st = quoteState(q);
  return html`<span class="qhalf ${QUOTE_TONE[st.tone]}">${st.text}</span>`;
}

/** The PDF link Kevin sees — the customer's URL plus his token, so his own look never counts as Viewed. */
function quotePdfHref(q) {
  const t = tokenOf(q);
  if (!t) return null;
  const c = ctx();
  return `${c.apiBase}/q/${t}.pdf${c.token ? `?t=${encodeURIComponent(c.token)}` : ''}`;
}

/** Quotes: every quote sent on the lead, newest first; "sending…" rows on top. Every role sees the totals (Matt 2026-11-30). */
function quotesSection(l) {
  const sending = pendingQuoteSends(l.lead).slice().reverse();
  const qs = (Array.isArray(l.quotes) ? l.quotes : []).filter((q) => q && q.number).slice().reverse();
  if (!sending.length && !qs.length) return '';
  const row = (q) => {
    const href = quotePdfHref(q);
    const total = typeof q.total === 'number' ? fmtMoney(q.total) : '';
    const st = quoteStateLong(q);
    const tone = isTracked(q) ? QUOTE_TONE[quoteState(q).tone] : '';
    return html`<div class="qrow">
      <div class="qrow-t"><strong>${q.number}</strong>${total ? ` · ${total}` : ''}${q.sent ? ` · sent ${monDayOf(q.sent)}` : ''}${q.by ? ` by ${q.by}` : ''}${st ? raw(html` · <span class="${tone}">${st}</span>`) : ''}</div>
      ${q.to ? raw(html`<div class="qrow-s">to ${q.to}${q.expires ? ` · valid through ${fmtDate(q.expires)}` : ''}</div>`) : ''}
      ${href ? raw(html`<a class="qrow-pdf" href="${href}" target="_blank" rel="noopener noreferrer">📄 PDF</a>`) : ''}
    </div>`;
  };
  const sendingRow = (e) => {
    const r = e.result;
    const total = typeof r.total === 'number' ? fmtMoney(r.total) : '';
    return html`<div class="qrow"><div class="qrow-t"><strong>${r.number}</strong>${total ? ` · ${total}` : ''} · sent by ${e.actor || 'someone'} · <span class="qs-quiet">sending…</span></div>
      <div class="qrow-s">to ${r.to || ''} — the email went; it lands on the lead at the next run</div></div>`;
  };
  return html`<h2>Quotes</h2><div class="card qlist">${raw(sending.map(sendingRow).join(''))}${raw(qs.map(row).join(''))}</div>`;
}

/** Quote — sales + owner, next to the stage picker; disabled once the lead is closed.
 *  D142 RQ1: beside it, Revise <the newest quote> — opens the composer filled from the Worker's record of it. */
function quoteButton(l) {
  if (!canEditLead(role()) || isParked(l)) return '';   // D143 BB12c: no Quote / Quote again / Revise while parked
  const open = l.status === 'OPEN';
  const rev = reviseTarget(l, state.pending, role());
  const loading = rev && ui.reviseLoading === rev;
  return html`<div class="actions qbtn-row">
    ${open
      ? raw(html`<a class="btn" data-quote-fresh="${l.lead}" href="#/lead/${raw(enc(l.lead))}/quote">${l.quote && isTracked(l.quote) ? 'Quote again' : 'Quote'}</a>`)
      : raw(html`<button class="btn" type="button" disabled>Quote</button>`)}
    ${rev ? raw(html`<button class="btn ghost" type="button" data-quote-revise="${rev}" data-lead="${l.lead}"${loading ? ' disabled' : ''}>${loading ? `Opening ${rev}…` : `Revise ${rev}`}</button>`) : ''}
  </div>${open ? '' : raw('<div class="form-note">A closed lead takes no quotes.</div>')}`;
}

/** D142: Revise — read the quote as sent (GET /api/quote/<Qn>) and today's catalog, build the draft, open the composer.
 *  A draft already revising this number (Kevin left and came back) is reopened as it stands. */
async function startRevise(id, number) {
  const l = leadById(leads(), id);
  if (!l || ui.reviseLoading) return;
  const have = quoteDrafts.get(id);
  if (have && have.revises && have.revises.number === number) { window.location.hash = `#/lead/${enc(id)}/quote`; return; }
  ui.reviseLoading = number; ui.msg = null;
  render();
  try {
    const catP = loadCatalog(ctx(), { force: true }).then((data) => {
      quoteCatCheckedAt = Date.now(); quoteCat = { state: 'ready', data, error: null }; return data;
    }, (err) => { if (quoteCat.state === 'ready') return quoteCat.data; throw err; });   // a failed recheck keeps the copy
    const [cat, rec] = await Promise.all([catP, loadQuote(ctx(), number)]);
    const r = reviseDraft(rec, l, cat);
    if (r.error) throw new Error(r.error);
    quoteDrafts.set(id, r.draft);
    for (const ln of r.draft.lines) if ((ln.kind === 'machine' || ln.kind === 'rental') && ln.key && ln.listing !== false) fetchListing(ln.key);
    ui.reviseLoading = null;
    window.location.hash = `#/lead/${enc(id)}/quote`;
  } catch (err) {
    ui.reviseLoading = null;
    ui.msg = { tone: 'bad', text: `Couldn't open ${number} to revise — ${err.message}` };
    render();
  }
}

// v1.3 (D91): full machine records (specs + description) by key, for the preview's listing card.
// api.js caches them for the session; this map is what the preview reads synchronously.
const quoteListings = {};
function fetchListing(key) {
  if (!key || quoteListings[key]) return;
  loadMachine(ctx(), key)
    .then((m) => { quoteListings[key] = m; if (composerLead()) render(); })
    .catch(() => { /* no card in the preview; the send still reads the catalog itself */ });
}

// D109 (2026-10-16): the catalog is checked against the server, not trusted for a day. Two layers kept Kevin on a
// stale list — localStorage's 24 h TTL (its `built` check compared the cache with itself) and `quoteCat`, which
// never left 'ready' for the life of the page (a PWA stays open for days). Two Karcher units added at 06:21/07:43
// were in KV by 08:05 and still not in his search at 11:00. Now: the cached copy draws at once, and opening the
// composer re-fetches it (force) whenever the last server check is older than QUOTE_CAT_RECHECK_MS; a
// changed `built` redraws. A failed recheck keeps the copy on screen.
const QUOTE_CAT_RECHECK_MS = 5 * 60 * 1000;
let quoteCatCheckedAt = 0;   // last FORCED (server) load; 0 = only ever served from cache
function startQuoteCatalog(force = false) {
  const had = quoteCat.state === 'ready' ? quoteCat.data : null;
  if (!had) quoteCat = { state: 'loading', data: null, error: null };
  if (force) quoteCatCheckedAt = Date.now();
  loadCatalog(ctx(), { force })
    .then((data) => {
      const changed = !had || had.built !== data.built;
      quoteCat = { state: 'ready', data, error: null };
      if (changed) render();
    })
    .catch((err) => {
      if (had) return;   // keep the copy we have; the next composer open retries
      quoteCat = { state: 'error', data: null, error: err.message }; render();
    });
}

function viewComposer(id) {
  const l = leadById(leads(), id);
  if (!l) {
    return html`<a class="crumb" href="#/leads">‹ Leads</a>${raw(emptyState('Lead not found.', 'It may have closed and left the snapshot.'))}`;
  }
  if (!canEditLead(role())) {
    return html`<a class="crumb" href="#/lead/${raw(enc(l.lead))}">‹ ${l.lead}</a><div class="info">Quotes are Kevin's and Matt's.</div>`;
  }
  if (isParked(l)) {   // D143: the Worker refuses a quote on a parked lead; say why before the round trip
    return html`<a class="crumb" href="#/lead/${raw(enc(l.lead))}">‹ ${l.lead}</a><div class="info">This lead is on the backburner — bring it back first, then quote it.</div>`;
  }
  if (l.status !== 'OPEN') {
    return html`<a class="crumb" href="#/lead/${raw(enc(l.lead))}">‹ ${l.lead}</a><div class="info">This lead is ${LEAD_STATUS_LABEL[l.status] || l.status} — a closed lead takes no quotes.</div>`;
  }
  if (quoteCat.state === 'idle') startQuoteCatalog();
  else if (quoteCat.state === 'ready' && Date.now() - quoteCatCheckedAt > QUOTE_CAT_RECHECK_MS) startQuoteCatalog(true);
  if (!quoteDrafts.has(id)) quoteDrafts.set(id, newDraft(l));
  const today = todayCentral();
  return msgBlock() + composerView(quoteDrafts.get(id), l, quoteCat, { today, expires: addDays(today, 30), me: state.me, listings: quoteListings });
}

/** The composer's id from the hash ("#/lead/L1034/quote" → "L1034"). */
const composerLead = () => {
  const m = /^#\/lead\/([^/]+)\/quote$/.exec(window.location.hash || '');
  return m ? decodeURIComponent(m[1]) : null;
};

/** The parts of the bar a keystroke can move — totals, the why-not line, the two buttons. Never the fields. */
function refreshComposerBar(d) {
  const sum = $('#qc-sum');
  if (sum && quoteCat.data) sum.innerHTML = totalsHtml(d, quoteCat.data);
  const problem = draftProblem(d);
  const why = $('#qc-why');
  if (why) { why.textContent = problem || ''; why.hidden = !problem; }
  for (const sel of ['[data-qc="preview"]', '[data-qc="send"]']) {
    const b = $(sel);
    if (b) b.disabled = !!problem;
  }
}

async function sendQuote(id) {
  const d = quoteDrafts.get(id);
  if (!d || d.sending) return;
  d.sending = true; d.error = null;
  render();
  try {
    const ev = await postEvent(ctx(), 'quote_send', null, draftPayload(d));
    state.pending.push(ev);
    quoteDrafts.delete(id);
    const r = ev.result || {};
    ui.nextMsg = { tone: 'sent', text: `${r.number} sent to ${r.to}. It lands on the lead at the next run.` };
    window.location.hash = `#/lead/${enc(id)}`;
  } catch (err) {
    d.sending = false; d.confirm = false;
    // T-02 / T-03: only a refusal is "Not sent". No answer, a 409 (this draft already went or is
    // going) or a 502 (emailed, not recorded) means the customer may have it — check, don't resend.
    if (err.code === 'network') d.error = 'No answer from the server — the quote may have gone through. Check the lead before sending again.';
    else if (err.status === 409 || err.status === 502) d.error = `${err.why || err.message}.`;
    else d.error = `Not sent — ${err.message}`;
    render();
  }
}

/** A tap inside the composer. → true when handled. */
function onComposerClick(el) {
  const act = el.dataset.qc;
  if (act === 'reload') { startQuoteCatalog(true); render(); return true; }
  const id = composerLead();
  const d = id ? quoteDrafts.get(id) : null;
  const l = id ? leadById(leads(), id) : null;
  if (!d || !l) return false;
  const lineId = el.dataset.line ? Number(el.dataset.line) : null;
  const line = lineId != null ? d.lines.find((x) => x.id === lineId) : null;
  const cat = quoteCat.data;
  if (act === 'pick') {
    const m = cat && cat.machines.find((x) => x.key === el.dataset.key);
    if (m) { addMachine(d, m, l); fetchListing(m.key); }
  } else if (act === 'pick-rental') {                                          // D100
    const r = cat && (cat.rentals || []).find((x) => x.key === el.dataset.key);
    if (r) { addRental(d, r, l, cat); fetchListing(r.key); }
  } else if (act === 'pick-addon') {                                           // D100
    const a = cat && (cat.addons || []).find((x) => (x.stock || '') === (el.dataset.stock || '') && x.description === el.dataset.desc);
    if (a) addAddon(d, a);
  } else if (act === 'pm' && line) {                                          // D135 PM5: + PM plan under a machine line
    const a = cat && (cat.addons || []).find((x) => x.stock === el.dataset.stock);
    if (a) addPmLine(d, line.id, a);
  } else if (act === 'self-pickup') setSelfPickup(d, !d.selfPickup, cat);        // D100
  else if (act === 'listing' && line) line.listing = line.listing === false; else if (act === 'brand') d.brand = d.brand === el.dataset.brand ? null : el.dataset.brand;
  else if (act === 'add-text') addText(d);
  else if (act === 'remove' && line) removeLine(d, line.id, l, cat);
  else if (act === 'group' && line) {
    const k = `${line.id}|${el.dataset.group}`;
    if (d.open.has(k)) d.open.delete(k); else d.open.add(k);
  } else if (act === 'opt' && line) {
    const item = groupsFor(cat, line).flatMap((g) => g.items).find((i) => i.part === el.dataset.part);
    toggleOption(d, line.id, item);
  } else if (act === 'tax') d.tax = !d.tax;
  else if (act === 'tax-rate') pickTaxRate(d, el.dataset.rate);             // D151 QT6
  else if (act === 'preview') { if (!draftProblem(d)) d.view = 'preview'; }
  else if (act === 'edit') d.view = 'edit';
  else if (act === 'send') { if (!draftProblem(d)) d.confirm = true; }
  else if (act === 'confirm-no') d.confirm = false;
  else if (act === 'send-go') { sendQuote(id); return true; }
  else if (act === 'discard') { quoteDrafts.delete(id); window.location.hash = `#/lead/${enc(id)}`; return true; }
  else return false;
  d.error = act === 'send' || act === 'preview' ? d.error : null;
  render();
  return true;
}

/** A keystroke in a composer field: update the draft, redraw only what it moves. → true when handled. */
function onComposerInput(t) {
  const id = composerLead();
  const d = id ? quoteDrafts.get(id) : null;
  if (!d) return false;
  const v = t.value;
  if (t.dataset.qcField) {
    const f = t.dataset.qcField;
    if (f === 'query') {
      d.query = v;
      const box = $('#qc-results');
      if (box && quoteCat.data) box.innerHTML = resultsHtml(d, quoteCat.data);
      return true;
    }
    if (f === 'addonQuery') {                                                  // D100
      d.addonQuery = v;
      const box = $('#qc-addons');
      if (box && quoteCat.data) box.innerHTML = addonResultsHtml(d, quoteCat.data);
      return true;
    }
    if (f === 'subject') d.subject = v;
    else if (f === 'note') { d.note = v; d.noteTouched = true; }
    else if (f === 'zone') {                                                   // D100: a new zone refills the two amounts
      d.zone = v || null; d.deliveryTouched = false; d.pickupTouched = false;
      if (quoteCat.data) applyZone(quoteCat.data, d);
      for (const k of ['delivery', 'pickup']) { const inp = document.querySelector(`[data-qc-field="${k}"]`); if (inp) inp.value = d[k]; }
    } else if (f === 'delivery') { d.delivery = v; d.deliveryTouched = true; }
    else if (f === 'pickup') { d.pickup = v; d.pickupTouched = true; }
    else if (['to', 'cc', 'freight'].includes(f)) d[f] = v;
  } else if (t.dataset.qcLine) {
    const l = d.lines.find((x) => x.id === Number(t.dataset.line));
    const f = t.dataset.qcLine;
    if (l && f === 'term') {                                                    // D100: the term moves the rate + the delivery figures
      setTerm(d, l.id, v, quoteCat.data);
      render();
      return true;
    }
    if (l && ['qty', 'unit', 'description', 'discount', 'note'].includes(f)) {
      l[f] = v;
      // v1.1: MSRP − discount = unit. Write the OTHER field's new value straight into its input.
      const moved = syncPrice(l, f);
      if (moved) {
        const other = document.querySelector(`[data-qc-line="${moved.field}"][data-line="${l.id}"]`);
        if (other) other.value = moved.value;
      }
    }
  } else if (t.dataset.qcOpt) {
    const l = d.lines.find((x) => x.id === Number(t.dataset.line));
    const o = l && l.options.find((x) => x.part === t.dataset.part);
    if (o) o.unit = v;
  } else return false;
  refreshComposerBar(d);
  return true;
}

function viewLead(id) {
  const l = leadById(leads(), id);
  if (!l) {
    return html`<a class="crumb" href="#/leads">‹ Leads</a>
      ${raw(emptyState('Lead not found.', 'It may have closed and left the snapshot.'))}`;
  }
  const pend = pendingForLead(l.lead);
  const u = l.serial ? unitBySerial(l.serial) : null;
  const v = amount(l.value);
  const c = amount(l.potential_commission);
  const q = l.quote && typeof l.quote === 'object' ? l.quote : null;
  const dm = l.demo && typeof l.demo === 'object' ? l.demo : null;
  const demoUnit = dm && dm.serial ? unitBySerial(dm.serial) : null;

  const contact = [
    l.phone ? html`<a href="tel:${raw(encodeURIComponent(String(l.phone).replace(/[^\d+]/g, '')))}">${l.phone}</a>` : '',
    l.email ? html`<a href="mailto:${raw(encodeURIComponent(l.email))}">${l.email}</a>` : '',
  ].filter(Boolean).join(' · ');

  return html`
    <a class="crumb" href="#/leads">‹ Leads</a>
    ${raw(msgBlock())}
    <div class="detail-head">
      <div class="h">${l.customer || '—'}</div>
      <div class="s"><span class="unit-serial">${l.lead}</span> · ${l.machine || INTEREST_LABEL[l.interest] || '—'}</div>
      <div class="chips">
        ${raw(chip(LEAD_STAGE_LABEL[l.stage] || l.stage, 'stage'))}
        ${raw(chip(PRI_LABEL[l.priority] || l.priority || '—', `pri-chip pri-${l.priority || 'MEDIUM'}`))}
        ${raw(chip(SOURCE_LABEL[l.source] || l.source || '—', 'out'))}
        ${l.status !== 'OPEN' ? raw(chip(LEAD_STATUS_LABEL[l.status] || l.status, l.status === 'WON' ? 'ok' : isParked(l) ? 'hold' : 'bad')) : ''}
        ${l.returned ? raw(chip('↩ back from backburner', 'warn')) : ''}
        ${l.stale ? raw(chip(l.stale === 'red' ? '🔴 stale' : '🟡 going stale', l.stale === 'red' ? 'bad' : 'warn')) : ''}
        ${raw(quoteChipHtml(l))}
        ${pend.length ? raw(chip(`⏳ ${pend.length} pending`, 'pending')) : ''}
      </div>
    </div>

    ${pend.length ? raw(html`<div class="note"><strong>⏳ ${pend.length} pending change${pend.length > 1 ? 's' : ''}</strong>
      ${raw(pend.map((e) => html`<div class="pend-row"><span>${describeLead(e)} — by ${e.actor || 'someone'}</span>${raw(undoControl(e))}</div>`).join(''))}
      <div style="margin-top:6px">Applies at the next run — the board still shows the current truth.</div></div>`) : ''}

    ${raw(parkedBanner(l))}
    ${l.stale_reason ? raw(html`<div class="note"><strong>Going stale</strong>${l.stale_reason}</div>`) : ''}
    ${l.suggest_dead ? raw('<div class="info">💀 Nothing has moved on this in a long time. Close it out or give it a next action.</div>') : ''}
    ${l.next_action ? raw(html`<div class="info"><strong>Next:</strong> ${l.next_action}</div>`) : ''}

    <h2>Who</h2>
    <div class="card"><dl class="kv">
      ${raw(kvRow('Customer', l.customer))}
      ${raw(kvRow('Contact', l.contact))}
      ${raw(kvRow('Reach them', contact ? raw(contact) : ''))}
      ${raw(kvRow('Site', l.site))}
      ${raw(kvRow('Source', SOURCE_LABEL[l.source] || l.source))}
      ${raw(kvRow('Assigned', l.assigned))}
    </dl></div>

    <h2>The deal</h2>
    <div class="card"><dl class="kv">
      ${raw(kvRow('Wants', INTEREST_LABEL[l.interest] || l.interest))}
      ${raw(kvRow('Machine', u
        ? raw(html`<a href="#/unit/${raw(enc(u.serial))}">#${u.serial} ${unitName(u)}</a>`)
        : (l.machine || '')))}
      ${v != null ? raw(kvRow('Value', fmtMoney(v), 'num')) : ''}
      ${c != null ? raw(kvRow('Potential commission', fmtMoney(c), 'num')) : ''}
      ${raw(kvRow('Quote', q
        ? raw(html`${q.number || '—'}${q.sent ? raw(html` · sent ${fmtDate(q.sent)}`) : ''}${httpUrl(q.file) ? raw(html` · <a href="${q.file}" rel="noopener noreferrer" target="_blank">open</a>`) : ''}`)
        : ''))}
      ${raw(kvRow('Demo', dm
        ? raw(html`${fmtDateFull(dm.date)}${demoUnit ? raw(html` · <a href="#/unit/${raw(enc(demoUnit.serial))}">#${demoUnit.serial} ${unitName(demoUnit)}</a>`) : (dm.serial ? raw(html` · #${dm.serial}`) : '')}`)
        : ''))}
      ${raw(kvRow('PO', l.po))}
      ${raw(kvRow('Invoice', l.invoice))}
      ${raw(kvRow('Machinio', l.machinio_ref))}
      ${raw(kvRow('Service ticket', l.related_ticket
        ? raw(html`<a href="#/ticket/${raw(enc(l.related_ticket))}">🔧 ${l.related_ticket}</a>`) : ''))}
    </dl></div>

    <h2>Timing</h2>
    <div class="card"><dl class="kv">
      ${raw(kvRow('Opened', `${fmtDateFull(l.opened)}${l.opened_by ? ` by ${l.opened_by}` : ''}`))}
      ${raw(kvRow('First contact', l.first_contact
        ? `${fmtInstantCentral(l.first_contact)}${l.hours_to_contact != null ? ` · ${statOr(l.hours_to_contact, 'h')} after it landed` : ''}`
        : raw('<span class="none">none yet</span>')))}
      ${raw(kvRow('In this stage since', l.stage_since ? fmtInstantCentral(l.stage_since) : ''))}
      ${raw(kvRow('Age', `${l.age_in_stage_days != null ? `${l.age_in_stage_days}d in stage` : ''}${l.age_in_stage_days != null && l.age_total_days != null ? ' · ' : ''}${l.age_total_days != null ? `${l.age_total_days}d total` : ''}`))}
      ${l.closed ? raw(kvRow('Closed', `${fmtDateFull(l.closed)}${l.close_reason ? ` · ${REASON_LABEL[l.close_reason] || l.close_reason}` : ''}`)) : ''}
      ${l.close_note ? raw(kvRow('Close note', l.close_note)) : ''}
    </dl></div>

    ${raw(quotesSection(l))}
    ${raw(docsSection(l, l.lead))}
    ${raw(notesSection(l, pend))}
    ${raw(quoteButton(l))}
    ${raw(leadStagePicker(l))}
    ${raw(leadActions(l))}`;
}

/** One-line English for a pending lead write, whatever it carried. */
function describeLead(e) {
  if (e.action === 'doc_detach') return describeDetach(e);
  if (e.action === 'quote_send') {
    const r = e.result || {};
    return `quote ${r.number || ''} sent to ${r.to || pl(e).to || 'the customer'} — on the lead at the next run`;
  }
  const p = pl(e);
  if (e.action === 'lead_close') {
    if (p.outcome === 'SPAM') return 'marked as spam — off the board at the next run';
    if (p.outcome === 'BACKBURNER') return `on the backburner until ${fmtDate(p.until)} — off the board at the next run`;   // D143 BB12a
    if (sentDecline(e) || p.email) return 'declined by email — closes at the next run';   // D137 OT6
    return `closing as ${p.outcome}${p.reason ? ` — ${REASON_LABEL[p.reason] || p.reason}` : ''}`;
  }
  const bits = [];
  if (p.wake) bits.push('bring back now — on the board at the next run');   // D143 BB4b
  if (p.until) bits.push(`backburner until ${fmtDate(p.until)}`);            // D143 BB4c
  if (p.stage) bits.push(`stage → ${LEAD_STAGE_LABEL[p.stage] || p.stage}`);
  if (p.value != null) bits.push(`value ${fmtMoney(p.value)}`);
  if (p.assigned) bits.push(`assigned to ${p.assigned}`);
  if (p.priority) bits.push(`priority ${PRI_LABEL[p.priority] || p.priority}`);
  if (p.demo_date) bits.push(`demo ${fmtDate(p.demo_date)}${p.demo_serial ? ` on #${p.demo_serial}` : ''}`);
  if (p.invoice) bits.push(`invoice ${p.invoice}`);
  if (p.next_action) bits.push('next action set');
  if (p.note) bits.push('note added');
  return bits.length ? bits.join(', ') : e.action;
}

function leadStagePicker(l) {
  if (isParked(l)) return '';   // D143 BB12c: a parked lead keeps its stage; it moves only once it is back
  const canEdit = canEditLead(role());
  if (!canEdit) {
    return html`<h2>Stage</h2>
      <div class="info">${LEAD_STAGE_LABEL[l.stage] || l.stage}. Kevin and Matt work the pipeline; you can still add a note below.</div>`;
  }
  if (l.status !== 'OPEN') {
    return html`<h2>Stage</h2>
      <div class="info">This lead is ${LEAD_STATUS_LABEL[l.status] || l.status}. Reopening one is the vault's job — tell Matt.</div>`;
  }
  const opts = leadStageOptions(l, role(), leadsSummary());
  const btns = opts.map((o) => html`
    <button type="button" class="stg${o.current ? ' on' : ''}" data-lead-stage="${o.stage}"
      ${o.enabled && !o.current ? '' : raw('disabled')}>${o.label}</button>`);
  return html`
    <h2>Stage</h2>
    <div class="stages">${raw(btns.join(''))}</div>
    ${role() !== 'owner' ? raw('<div class="form-note">Matt marks a deal invoiced — it names a real invoice.</div>') : ''}
    ${ui.form && ui.form.kind === 'lead-stage' && ui.form.id === l.lead ? raw(leadStageForm(l, ui.form.arg)) : ''}`;
}

/**
 * The stage sheet. Four stages ask for something before they can be proposed
 * (stageNeeds): a demo needs a day and a machine, an invoice needs its number,
 * a quote needs a value if we never wrote one down, and PO received needs the
 * customer's PO number unless the lead already carries one (D55).
 */
function leadStageForm(l, stage) {
  const need = stageNeeds(l, stage);
  const label = LEAD_STAGE_LABEL[stage] || stage;
  const body = need === 'demo' ? html`
      <label for="ls-date">Demo day</label>
      <input id="ls-date" name="demo_date" type="date" value="${todayCentral()}" required>
      <label for="ls-unit">Which unit is going</label>
      <select id="ls-unit" name="demo_serial" required>${raw(unitOptions(l.serial || (l.demo && l.demo.serial)))}</select>
      <div class="form-note">The engine puts the hold on that unit and books the truck at the next run.</div>`
    : need === 'invoice' ? html`
      <label for="ls-inv">Invoice number</label>
      <input id="ls-inv" name="invoice" required autocomplete="off" placeholder="as it reads in QuickBooks">`
    : need === 'value' ? html`
      <label for="ls-val">Deal value</label>
      <input id="ls-val" name="value" type="number" min="0" step="1" required inputmode="decimal" placeholder="what you quoted">
      <div class="form-note">The engine works the commission out from this — don't put one in yourself.</div>`
    : need === 'po' ? html`
      <label for="ls-po">Customer PO #</label>
      <input id="ls-po" name="po" required autocomplete="off" maxlength="64" placeholder="as it reads on their PO">
      <div class="form-note">The engine refuses the move without it — the PO is the commitment.</div>`
    : '';
  return html`
    <form class="write sheet" data-action="lead_update" data-id="${l.lead}" data-mode="stage">
      <input type="hidden" name="stage" value="${stage}">
      ${raw(body)}
      <label for="ls-note">Move to ${label} — note (optional)</label>
      <textarea id="ls-note" name="note" placeholder="what was said"></textarea>
      ${raw(sheetButtons(`Move to ${label}`))}
    </form>`;
}

/** Note (any role) · value / assign / priority / next action / close (sales + owner). */
function leadActions(l) {
  const open = ui.form && ui.form.id === l.lead ? ui.form.kind : null;
  const canEdit = canEditLead(role());
  const o = leadOpts();
  const v = amount(l.value);
  if (isParked(l)) return parkedActions(l, open, o);

  return html`
    <h2>Update</h2>
    <div class="actions row">
      <button class="btn ghost" type="button" data-sheet="lead-note" data-id="${l.lead}">Add a note</button>
      ${canEdit ? raw(html`<button class="btn ghost" type="button" data-sheet="lead-value" data-id="${l.lead}">Value</button>`) : ''}
      ${canEdit ? raw(html`<button class="btn ghost" type="button" data-sheet="lead-next" data-id="${l.lead}">Next action</button>`) : ''}
      ${canEdit ? raw(html`<button class="btn ghost" type="button" data-sheet="lead-assign" data-id="${l.lead}">Assign</button>`) : ''}
      ${canEdit ? raw(html`<button class="btn ghost" type="button" data-sheet="lead-priority" data-id="${l.lead}">Priority</button>`) : ''}
    </div>
    ${open === 'lead-note' ? raw(html`
      <form class="write sheet" data-action="lead_update" data-id="${l.lead}" data-mode="note">
        <label for="ln-note">Note</label>
        <textarea id="ln-note" name="note" required placeholder="what happened"></textarea>
        ${raw(sheetButtons('Add the note'))}
        <div class="form-note">Notes land in the lead's file at the next run; yours shows as pending until then.</div>
      </form>`) : ''}
    ${open === 'lead-value' ? raw(html`
      <form class="write sheet" data-action="lead_update" data-id="${l.lead}" data-mode="value">
        <label for="lv-val">Deal value</label>
        <input id="lv-val" name="value" type="number" min="0" step="1" required inputmode="decimal" value="${v == null ? '' : v}">
        ${raw(sheetButtons('Set the value'))}
      </form>`) : ''}
    ${open === 'lead-next' ? raw(html`
      <form class="write sheet" data-action="lead_update" data-id="${l.lead}" data-mode="next">
        <label for="lx-next">Next action</label>
        <input id="lx-next" name="next_action" required value="${l.next_action || ''}" autocomplete="off">
        ${raw(sheetButtons('Set it'))}
      </form>`) : ''}
    ${open === 'lead-assign' ? raw(html`
      <form class="write sheet" data-action="lead_update" data-id="${l.lead}" data-mode="assign">
        <label>Whose lead</label>
        ${raw(toggle('assigned', o.assignees.map((n) => [n, n]), o.assignees.includes(l.assigned) ? l.assigned : o.assignees[0]))}
        ${raw(sheetButtons('Assign'))}
      </form>`) : ''}
    ${open === 'lead-priority' ? raw(html`
      <form class="write sheet" data-action="lead_update" data-id="${l.lead}" data-mode="priority">
        <label>Priority</label>
        ${raw(toggle('priority', LEAD_PRIORITIES.map((p) => [p, PRI_LABEL[p] || p]), l.priority || 'MEDIUM'))}
        ${raw(sheetButtons('Set priority'))}
      </form>`) : ''}

    ${canCloseLead(role()) && l.status === 'OPEN' ? raw(html`
      <h2>Close it out</h2>
      <div class="actions">
        <button class="btn ghost danger-btn" type="button" data-sheet="lead-close" data-id="${l.lead}">Lost or dead</button>
        ${canPark(l, role()) ? raw(html`<button class="btn ghost" type="button" data-sheet="lead-park" data-id="${l.lead}">Backburner</button>`) : ''}
        ${canDecline(l, role(), leadsSummary()) ? raw(html`<button class="btn ghost" type="button" data-sheet="lead-decline" data-id="${l.lead}">Out of territory</button>`) : ''}
        <button class="btn ghost" type="button" data-sheet="lead-spam" data-id="${l.lead}">🚫 Spam</button>
      </div>
      ${open === 'lead-close' ? raw(closeLeadForm(l, o)) : ''}
      ${open === 'lead-park' && canPark(l, role()) ? raw(parkForm(l, 'park')) : ''}
      ${open === 'lead-decline' && canDecline(l, role(), leadsSummary()) ? raw(declineSheet(l)) : ''}
      ${open === 'lead-spam' ? raw(spamLeadForm(l)) : ''}
      <div class="form-note">A win is not closed here — move the stage to Invoiced and the engine marks it won.</div>`) : ''}`;
}

/* ---- D143 — the backburner ----
 * A park is a lead_close with outcome BACKBURNER + `until` + `note` (BB2); while parked the lead
 * takes a note (anyone), Bring back now (`wake: true`) and Change date (`until` + `note`) — BB4 —
 * and the ordinary Lost or dead. Everything else on the page is not drawn (BB12c). */

/** BB12c: `On the backburner until Feb 15: "<note>" (Kevin, Dec 2)`. */
function parkedBanner(l) {
  if (!isParked(l)) return '';
  const b = l.backburner && typeof l.backburner === 'object' ? l.backburner : {};
  const who = [b.by, b.since ? fmtDate(b.since) : null].filter(Boolean).join(', ');
  return html`<div class="note bb-banner"><strong>${b.until ? `On the backburner until ${fmtDate(b.until)}` : 'On the backburner — back at the next run'}</strong>${b.note ? `“${b.note}”` : ''}${who ? ` (${who})` : ''}</div>`;
}

/** The park sheet (mode "park") and Change date (mode "redate") share the date + "What did they say?". */
function parkForm(l, mode) {
  const today = todayCentral();
  const w = parkWindow(today);
  const cur = mode === 'redate' && l.backburner && l.backburner.until ? l.backburner.until : '';
  const chips = parkChips(today).map((c) => html`<button type="button" class="fchip" data-bb-chip="${c.date}">${c.label}</button>`).join('');
  const action = mode === 'park' ? 'lead_close' : 'lead_update';
  return html`
    <form class="write sheet" data-action="${action}" data-id="${l.lead}" data-mode="${mode}">
      ${mode === 'park' ? raw('<input type="hidden" name="outcome" value="BACKBURNER">') : ''}
      <label for="bb-until">${mode === 'park' ? 'Back on the board' : 'New date'}</label>
      <div class="fchips" role="group" aria-label="Quick dates">${raw(chips)}</div>
      <input id="bb-until" name="until" type="date" required min="${w.min}" max="${w.max}" value="${cur}">
      <label for="bb-note">What did they say?</label>
      <textarea id="bb-note" name="note" required maxlength="${PARK_NOTE_MAX}" placeholder="budget opens in March, call then"></textarea>
      ${raw(sheetButtons(mode === 'park' ? 'Park it' : 'Change the date'))}
      <div class="form-note">${mode === 'park'
        ? 'It leaves the board and the scoreboard at the next run, and comes back on its own that morning at the stage it left.'
        : 'Up to six months from today. The new date lands at the next run.'}</div>
    </form>`;
}

function parkedActions(l, open, o) {
  const canEdit = canEditLead(role());
  return html`
    <h2>Update</h2>
    <div class="actions row">
      ${canEdit ? raw(html`<button class="btn" type="button" data-sheet="lead-wake" data-id="${l.lead}">Bring back now</button>`) : ''}
      ${canEdit ? raw(html`<button class="btn ghost" type="button" data-sheet="lead-redate" data-id="${l.lead}">Change date</button>`) : ''}
      ${canCloseLead(role()) ? raw(html`<button class="btn ghost danger-btn" type="button" data-sheet="lead-close" data-id="${l.lead}">Lost or dead</button>`) : ''}
      <button class="btn ghost" type="button" data-sheet="lead-note" data-id="${l.lead}">Add a note</button>
    </div>
    ${open === 'lead-wake' && canEdit ? raw(html`
      <form class="write sheet" data-action="lead_update" data-id="${l.lead}" data-mode="wake">
        <input type="hidden" name="wake" value="true">
        <label for="bw-note">Note (optional)</label>
        <textarea id="bw-note" name="note" placeholder="they called back"></textarea>
        ${raw(sheetButtons('Bring it back'))}
        <div class="form-note">Back on the board at the next run, at ${LEAD_STAGE_LABEL[l.stage] || l.stage}, with a fresh clock.</div>
      </form>`) : ''}
    ${open === 'lead-redate' && canEdit ? raw(parkForm(l, 'redate')) : ''}
    ${open === 'lead-close' && canCloseLead(role()) ? raw(closeLeadForm(l, o)) : ''}
    ${open === 'lead-note' ? raw(html`
      <form class="write sheet" data-action="lead_update" data-id="${l.lead}" data-mode="note">
        <label for="ln-note">Note</label>
        <textarea id="ln-note" name="note" required placeholder="what happened"></textarea>
        ${raw(sheetButtons('Add the note'))}
        <div class="form-note">Notes land in the lead's file at the next run; yours shows as pending until then.</div>
      </form>`) : ''}`;
}

/** D84 — a bot in the web form is not a lead that went nowhere; it was never a lead.
 *  One confirm, no reason: the engine drops it from the board, the scoreboard and
 *  every conversion number. The file stays in the vault (ids never reuse). */
function spamLeadForm(l) {
  return html`
    <form class="write sheet" data-action="lead_close" data-id="${l.lead}" data-mode="spam">
      <input type="hidden" name="outcome" value="SPAM">
      <p>Mark <strong>${l.customer || l.lead}</strong> as spam? It comes off the board and never counts against conversion.</p>
      ${raw(sheetButtons('Mark as spam'))}
      <div class="form-note">A proposal — it stays on the board until the next run.</div>
    </form>`;
}

/* ---- D137 — Out of territory: decline the rental by email and close the lead, one act ----
 * The sheet lives in composer.js (pure + view); this is the glue. The preview's signature is the
 * caller's own sender block from GET /api/catalog (the composer's catalog load) — the one the
 * Worker signs with — else just the name, as the composer's preview does. */
const declineSender = () => (quoteCat.data && quoteCat.data.sender) || { name: (state.me && state.me.name) || '' };

function declineSheet(l) {
  if (quoteCat.state === 'idle') startQuoteCatalog();
  if (!declineDrafts.has(l.lead)) declineDrafts.set(l.lead, newDeclineDraft(l));
  return declineSheetHtml(declineDrafts.get(l.lead), declineSender());
}

/** The id of the lead whose decline sheet is open, or null. */
const declineLead = () => (ui.form && ui.form.kind === 'lead-decline' ? ui.form.id : null);

/** A keystroke in the sheet: keep it, redraw the preview, the why-not line and the button — never the field. */
function onDeclineInput(t) {
  const id = declineLead();
  const d = id ? declineDrafts.get(id) : null;
  if (!d) return false;
  d[t.dataset.otField] = t.value;
  const prev = $('#ot-preview');
  if (prev) prev.innerHTML = declinePreviewHtml(d, declineSender());
  const problem = declineProblem(d);
  const why = $('#ot-why');
  if (why) { why.textContent = problem || ''; why.hidden = !problem; }
  const btn = $('[data-ot="send"]');
  if (btn) btn.disabled = !!problem || d.sending;
  return true;
}

/** Send and close (OT5): the Worker sends, then stores the lead_close with `result`. A refusal keeps the sheet open with the message. */
async function sendDecline() {
  const id = declineLead();
  const d = id ? declineDrafts.get(id) : null;
  const l = id ? leadById(leads(), id) : null;
  if (!d || !l || d.sending || declineProblem(d)) return;
  d.sending = true; d.error = null;
  render();
  try {
    const ev = await postEvent(ctx(), 'lead_close', null, declinePayload(d, l));
    state.pending.push(ev);
    declineDrafts.delete(id);
    ui.form = null;
    ui.msg = { tone: 'ok', text: `Sent to ${(ev.result && ev.result.to) || d.to}. The lead closes as Lost · Out of area at the next run.` };
  } catch (err) {
    d.sending = false;
    d.error = `Not sent — ${err.message}. The lead is still open.`;
  }
  render();
}

function closeLeadForm(l, o) {
  return html`
    <form class="write sheet" data-action="lead_close" data-id="${l.lead}">
      <label>What happened</label>
      ${raw(toggle('outcome', [['LOST', 'Lost it'], ['DEAD', 'Went nowhere']], 'LOST'))}
      <div data-when="outcome=LOST">
        <label>Why</label>
        ${raw(toggle('reason', o.lostReasons.map((r) => [r, REASON_LABEL[r] || r]), o.lostReasons[0]))}
      </div>
      <label for="lc-note">Note</label>
      <textarea id="lc-note" name="note" placeholder="who they went with, what the number was"></textarea>
      ${raw(sheetButtons('Close the lead'))}
      <div class="form-note">A proposal — it stays on the board until the next run.</div>
    </form>`;
}

/* ============================================================ Parts (D88) ==
 * Parts-Site-Spec §4. Shaped on the Leads tab, minus the scoreboard and the
 * insights: "it doesn't have to be too complex" (Matt). The P-number is the
 * vendor PO, so it leads every card in the same red mono as W and S.
 *
 * MONEY: `value` reaches every role (Matt 2026-11-30: service sees every figure
 * but commissions) once the engine ships it — until then it is null for
 * everyone. A null draws nothing — never "$0".
 */

const partsOpts = () => partsOptions(partsSummary());
const ageDays = (n) => (typeof n === 'number' && isFinite(n) ? `${Math.round(n * 10) / 10}d` : '');
const TERMS_LABEL = { CASH: 'CASH', ACCOUNT: 'ACCOUNT' };
const SHIP_LABEL = { CUSTOMER: 'Ship to customer', SHOP: 'To the shop' };
const SUPPLY_LABEL = { VENDOR: 'From the vendor', 'SHOP-STOCK': 'From shop stock' };
const partsHref = (id) => `#/parts/${enc(id)}`;
const staleChip = (o) => (o && o.stale
  ? html`<span class="chip ${o.stale === 'red' ? 'bad' : 'warn'}"${o.stale_reason ? raw(html` title="${o.stale_reason}"`) : ''}>${o.stale === 'red' ? '🔴 stale' : '🟡 going stale'}</span>`
  : '');
/** The vendor trail once money has moved — the WO line's partTrailChips, unchanged. */
// D98: the tracking chip is the NEWEST box's; a box that left before the vendor
// order (APPROVED) or off the shelf (stock) draws its tracking alone.
const orderTrail = (o) => {
  const box = latestShipment(o);
  const t = box ? { tracking: box.tracking, carrier: box.carrier } : { tracking: o.tracking, carrier: o.carrier };
  if (['ORDERED', 'IN-TRANSIT', 'DELIVERED'].includes(o.stage) && !isStock(o)) return partTrailChips({ ordered: o.ordered, vendor: o.vendor, ...t });
  return box ? trackingChip(t) : '';
};
/** D98: more than one box moving — say so; one box is just its tracking chip. */
const boxesChip = (o) => (boxesOpen(o) > 1 ? chip(`📦 ${boxesOpen(o)} boxes`, 'rent') : '');
const relatedChips = (o) => [
  o.related_ticket ? html`<a class="chip wrench" href="#/ticket/${raw(enc(o.related_ticket))}">🔧 ${o.related_ticket}</a>` : '',
  o.related_lead ? leadChip(o.related_lead) : '',
].join('');

function viewParts() {
  if (!hasParts()) {
    return html`<h1>Parts</h1>${raw(emptyState('No parts orders in this snapshot.',
      'This board is running on an older snapshot — parts orders arrive with the next run.'))}`;
  }
  const all = partsOrders();
  const opens = pendingPartsOpens();
  const head = html`<h1>Parts</h1>${raw(msgBlock())}
    ${raw(partsScoreboard())}
    <div class="actions row parts-btns">
      <button class="btn" type="button" data-sheet="new-parts">+ New parts order</button>
      <button class="btn ghost" type="button" data-sheet="new-stock">🧰 Request stock parts</button>
    </div>
    ${sheetOpen('new-parts') ? raw(newPartsForm()) : ''}
    ${sheetOpen('new-stock') ? raw(stockOrderForm(null)) : ''}
    ${opens.length ? raw(html`<div class="note"><strong>⏳ ${opens.length} new parts order${opens.length > 1 ? 's' : ''} pending</strong>
      ${raw(opens.map((e) => html`<div class="pend-row"><span>${pl(e).customer || '—'}${pl(e).parts ? ` · ${firstLine(pl(e).parts)}` : ''}</span>${raw(undoControl(e))}</div>`).join(''))}
      <div style="margin-top:6px">The engine assigns the P-number at the next run.</div></div>`) : ''}`;

  if (!all.length && !opens.length) return head + emptyState('No parts orders yet. Open one from a call or an email.') + shopStockFold();

  const cols = partsColumns(all, partsSummary()).map((c) => kanColumn({
    key: `parts:${c.stage}`, id: `parts-col-${enc(c.stage)}`, cls: `pcol-${enc(c.stage)}`,
    label: c.label, count: c.count, cards: c.orders.map(partsCard),
  }));

  return html`${raw(head)}
    <div class="kan-wrap"><div class="kanban">${raw(cols.join(''))}</div></div>
    <div class="form-note">Swipe the columns sideways. Tap a card for the whole order.</div>
    ${raw(shopStockFold())}
    ${raw(partsClosedStrip(all))}`;
}

/**
 * D105 — the Parts scoreboard, above + New parts order (Matt, 10/15 17:21: the
 * strip was "small and hard to read … make it like a KPI dashboard / score board …
 * compare it to previous periods"). One card: a window picker (7d · 30d · 90d · All,
 * remembered per device) and a row of tiles — orders · per day · avg quote · complete ·
 * won · lost — each against the same-length period before it, the leads scoreboard's
 * arrow-and-figure grammar (direction + the prior number, never a percentage; on a
 * two-order week a percentage is noise in a suit). Money tiles exist only when the
 * engine shipped `money` — every role's since 2026-11-30 (no hole, no hint when absent).
 * A pre-D103 snapshot has no stats → no card.
 */
function partsScoreboard() {
  const win = ui.partsStatWin;
  const sc = partsScoreTiles(partsSummary(), win, fmtMoney);
  if (!sc) return '';
  const chips = P_STAT_WINDOWS.map((w) => html`<button type="button" class="pwin${w === win ? ' on' : ''}" data-parts-stat-win="${w}" aria-pressed="${w === win ? 'true' : 'false'}">${P_STAT_LABEL[w] || w}</button>`).join('');
  const tiles = sc.tiles.map((t) => html`<div class="sb-stat ps-${t.kind}">
      <b>${t.shown == null ? '—' : t.shown}</b>
      <span>${t.label}</span>
      ${t.dir === 'none' ? raw(win === 'all' ? '' : '<em class="d-none"></em>') : raw(html`<em class="d-${t.tone}" title="${P_STAT_LABEL[win]} before: ${t.prevShown}">${ARROW[t.dir]} ${t.prevShown}</em>`)}
    </div>`).join('');
  return html`<section class="score pscore" aria-label="Parts scoreboard">
    <div class="score-h pscore-h"><span>Scoreboard</span><span class="pwins" role="group" aria-label="Window">${raw(chips)}</span></div>
    <div class="sb-row"><div class="sb-stats ps-stats">${raw(tiles)}</div><div class="sb-cap">${sc.caption}</div></div>
  </section>`;
}

/**
 * One card. A div, not a link: it carries links of its own (the 🔧 ticket, the
 * lead, the carrier) and an <a> may not hold another. The top half is the link.
 */
function partsCard(o) {
  const pend = pendingForParts(o.order);
  const v = partsValue(o);
  const age = ageDays(o.age_in_stage_days);
  return html`
    <div class="kan-card parts-card${o.stale ? ` stale-${o.stale}` : ''}">
      <a class="pc-main" href="${raw(partsHref(o.order))}">
        <div class="kan-row">
          <span class="prow-po">PO <strong>${o.order}</strong></span>
          <span class="kan-age${o.stale ? ` stale-${o.stale}` : ''}">${age}${pend.length ? ' ⏳' : ''}</span>
        </div>
        <div class="kan-t">${o.customer || '—'}</div>
        <div class="kan-eq">${firstLine(o.parts) || '—'}</div>
      </a>
      <div class="chips">
        ${o.terms ? raw(chip(TERMS_LABEL[o.terms] || o.terms, o.terms === 'CASH' ? 'cal' : 'rig')) : ''}
        ${isStock(o) ? raw(chip('STOCK', 'stock')) : ''}
        ${o.source === 'WEB-CART' ? raw('<span class="chip cart" title="website order">🛒</span>') : ''}
        ${raw(staleChip(o))}
        ${v != null ? raw(chip(fmtMoney(v), 'money')) : ''}
        ${raw(orderTrail(o))}
        ${raw(boxesChip(o))}
        ${raw(relatedChips(o))}
      </div>
    </div>`;
}

/** CLOSED (complete) · LOST · DEAD, folded away — the engine keeps them 14 days. */
function partsClosedStrip(all) {
  const rows = closedOrders(all);
  const open = ui.showClosedParts;
  const tone = { CLOSED: 'ok', LOST: 'bad', DEAD: 'out' };
  return html`
    <h2><button type="button" class="disclose" data-parts-closed-toggle="1" aria-expanded="${open ? 'true' : 'false'}">
      ${open ? '▾' : '▸'} Closed (14d) <span class="count">${rows.length}</span></button></h2>
    ${open ? raw(html`<div class="card dlist">
      ${rows.length ? raw(rows.map((o) => html`
        <a class="drow lead-closed" href="${raw(partsHref(o.order))}">
          <div class="drow-top">
            ${raw(chip(P_OUTCOME_LABEL[o.status] || o.status, tone[o.status] || 'out'))}
            <span class="drow-what">${o.customer || '—'}</span>
          </div>
          <div class="drow-meta">${o.order}${firstLine(o.parts) ? ` · ${firstLine(o.parts)}` : ''}${o.close_reason && o.close_reason !== 'COMPLETE' ? raw(html` · ${P_REASON_LABEL[o.close_reason] || o.close_reason}`) : ''}${o.closed ? raw(html` · ${fmtDateFull(o.closed)}`) : ''}</div>
          ${o.close_note ? raw(html`<div class="drow-note">${o.close_note}</div>`) : ''}
        </a>`).join('')) : raw('<div class="hold-empty">Nothing closed in the last 14 days.</div>')}
    </div>`) : ''}`;
}

function newPartsForm() {
  const o = partsOpts();
  const me = meName();
  const who = o.assignees.includes(me) ? me : (o.assignees.includes('Matt') ? 'Matt' : o.assignees[0]);
  const pick = (list, want) => (list.includes(want) ? want : list[0]);
  const pairs = (list, labels) => list.map((v) => [v, (labels && labels[v]) || v]);
  return html`
    <form class="write sheet" data-action="parts_open">
      <label for="np-cust">Customer</label>
      <input id="np-cust" name="customer" required maxlength="120" autocomplete="off">

      <label for="np-contact">Who you talked to</label>
      <input id="np-contact" name="contact" maxlength="120" autocomplete="off">
      <div class="dates">
        <div><label for="np-phone">Phone</label><input id="np-phone" name="phone" type="tel" maxlength="40" autocomplete="off"></div>
        <div><label for="np-email">Email</label><input id="np-email" name="email" type="email" maxlength="200" autocomplete="off"></div>
      </div>

      <label for="np-parts">Parts</label>
      <textarea id="np-parts" name="parts" required maxlength="2000" placeholder="2× 21-422S squeegee blade rear, 1× VS10301 lid"></textarea>

      <label>Terms</label>
      ${raw(toggle('terms', pairs(o.terms, { CASH: 'Cash', ACCOUNT: 'Account' }), pick(o.terms, 'CASH')))}
      <div class="form-note">New customers are cash — paid before we order.</div>

      <label>Ship to</label>
      ${raw(toggle('ship_to', pairs(o.shipTo, { CUSTOMER: 'Customer', SHOP: 'Our shop' }), pick(o.shipTo, 'CUSTOMER')))}
      <div data-when="ship_to=CUSTOMER">
        <label for="np-addr">Ship address</label>
        <input id="np-addr" name="ship_address" maxlength="200" autocomplete="off" placeholder="street, city, zip">
      </div>

      <label>Supply</label>
      ${raw(toggle('supply', pairs(o.supply, { VENDOR: 'Order it', 'SHOP-STOCK': 'From stock' }), pick(o.supply, 'VENDOR')))}

      <label>How it came in</label>
      ${raw(toggle('source', pairs(o.sources, P_SOURCE_LABEL), pick(o.sources, 'PHONE')))}

      <label>Whose order</label>
      ${raw(toggle('assigned', o.assignees.map((n) => [n, n]), who))}

      <label for="np-note">Note</label>
      <textarea id="np-note" name="note" maxlength="1000" placeholder="anything else they said"></textarea>

      ${raw(sheetButtons('Open the order'))}
      <div class="form-note">A proposal. The engine assigns the P-number — the vendor PO — at the next run.</div>
    </form>`;
}

/* ---- D127: shop stock — the Request sheet, the fold, the K page ---- */

/** One line of the Request stock parts sheet: part # · qty · description. No make (the sheet has one), no Order/Stock toggle. */
const stockLineRow = () => html`
    <div class="wo-line k-line">
      <input name="p_num" maxlength="40" placeholder="Part #" autocomplete="off" aria-label="Part number">
      <input name="p_desc" maxlength="80" placeholder="Description" autocomplete="off" aria-label="Description">
      <input name="p_qty" type="number" inputmode="numeric" min="1" max="99" step="1" value="1" aria-label="Quantity">
    </div>`;

/**
 * 🧰 Request stock parts (OPEN, k = null) — and + Add parts on a K page (k set).
 * One make for the sheet (FACTORY-CAT unless the order already says otherwise),
 * 1–20 lines, an optional note. These are always orders: the shelf is what's
 * being filled. No prices — cost comes off the vendor invoice.
 */
function stockOrderForm(k) {
  const first = k && kParts(k)[0] ? kParts(k)[0].manufacturer : null;
  const mfr = MANUFACTURERS.includes(first) ? first : K_DEFAULT_MFR;
  return html`
    <form class="write sheet" data-action="stock_order" data-verb="${k ? 'ADD-PARTS' : 'OPEN'}"${k ? raw(html` data-k="${k.id}"`) : ''}>
      <label>Make</label>
      ${raw(toggle('manufacturer', MANUFACTURERS.map((m) => [m, MANUFACTURER_LABEL[m] || m]), mfr))}
      <label>Parts</label>
      <div class="wo-lines k-lines">${raw(stockLineRow())}</div>
      <button class="btn sm ghost" type="button" data-stock-addline="1">+ line</button>
      <div class="form-note">Up to ${K_MAX_LINES} lines. Part # and quantity — no prices; cost comes off the vendor invoice.</div>
      ${k ? '' : raw(html`
      <label for="ks-note">Note (optional)</label>
      <textarea id="ks-note" name="note" maxlength="200" placeholder="filter bin down to one"></textarea>`)}
      ${raw(sheetButtons(k ? 'Add the parts' : 'Request the parts'))}
      <div class="form-note">This is a restock for the shelf — Matt places the order; the box tracks under 📦 Parts.</div>
    </form>`;
}

/**
 * 🧰 Shop stock (D127 §6a) — the shelf, counted off the events the engine already
 * sees. Folded by default, remembered per session. The pill is informational:
 * a pre-ledger negative is expected (no opening count), so it is muted grey,
 * never red. Money (last cost · value · the shelf value) for every role (D130 —
 * service sees shop-stock cost; commissions are the one figure kept from it),
 * and only when the engine shipped a number.
 */
function shopStockFold() {
  const rows = stockRows();
  const orders = stockOrders();
  const c = stockFoldCounts(rows, stockSummary(), orders);
  const opens = pendingStockOpens(state.pending);
  const open = ui.showStock;
  const total = shelfValue(stockSummary());

  const row = (r) => {
    const k = r.on_order > 0 ? newestOpenKFor(orders, r.part_number) : null;
    const pre = isPreLedger(r);
    const lc = stockMoney(r.last_cost);
    const val = stockMoney(r.value);
    return html`
      <div class="srow">
        <div class="srow-top">
          <span class="unit-serial srow-pn">${r.part_number || '—'}</span>
          ${r.manufacturer ? raw(chip(MANUFACTURER_LABEL[r.manufacturer] || r.manufacturer, 'rig')) : ''}
          <span class="srow-desc">${r.description || ''}</span>
        </div>
        <div class="chips">
          <span class="chip srow-oh${pre ? ' pre' : ''}"${pre ? raw(html` title="${r.on_hand} · pre-ledger — the first restock corrects it"`) : ''}>${pre ? `${r.on_hand} · pre-ledger` : `${r.on_hand ?? 0} on hand`}</span>
          ${r.on_order > 0 ? (k ? raw(html`<a class="chip rent" href="${raw(stockHref(k.id))}">${r.on_order} on order · ${k.id}</a>`) : raw(chip(`${r.on_order} on order`, 'rent'))) : ''}
          ${r.last_received ? raw(chip(`received ${fmtDate(r.last_received)}`, 'cal')) : ''}
          ${r.pulls_90d ? raw(chip(`${r.pulls_90d} used · 90d`, 'age')) : ''}
          ${raw(chip(lc == null ? 'last —' : `last ${fmtUnitCost(lc)}`, 'money'))}
          ${val != null ? raw(chip(`value ${fmtMoney(val)}`, 'money')) : ''}
        </div>
      </div>`;
  };
  const body = open ? html`
    <div class="card dlist stock-fold" id="stock-body">
      ${raw(opens.map((e) => html`<div class="pend-row"><span><a href="${raw(newStockHref(e.id))}">${describeStockEvent(e)}</a> — by ${e.actor || 'someone'}</span>${raw(undoControl(e))}</div>`).join(''))}
      ${rows.length ? raw(rows.map(row).join('')) : raw('<div class="hold-empty">No shelf history yet — the ledger starts with your first stock order.</div>')}
      ${total != null ? raw(html`<div class="srow-foot">Shelf value ${fmtMoney(total)} · last-purchase basis</div>`) : ''}
    </div>` : '';
  return html`
    <h2><button type="button" class="disclose" data-stock-toggle="1" aria-expanded="${open ? 'true' : 'false'}" aria-controls="stock-body">
      ${open ? '▾' : '▸'} 🧰 Shop stock <span class="count stock-pill">${stockFoldText(c)}</span>${opens.length ? raw(html` <span class="chip pending">⏳ ${opens.length} new</span>`) : ''}</button></h2>
    ${raw(body)}`;
}

/**
 * `#/stock/K1001` (D127 §6) — the work-order page's anatomy minus the serial,
 * the sheet and labor: "PO K1001" big (the number Matt reads to RPS), the part
 * lines with their buttons by role + state, + Add parts, Cancel order, the log.
 * No Use from stock (it IS the stock order) and no Close — the engine closes it.
 * `#/stock/new/<event id>` is a request sent from this phone, before the K lands.
 */
function viewStockOrder(arg) {
  const crumb = html`<a class="crumb" href="#/parts">‹ Parts</a>`;
  if (arg.startsWith('new/')) return viewNewStockOrder(decodeURIComponent(arg.slice(4)), crumb);
  const id = decodeURIComponent(arg);
  const k = kById(stockOrders(), id);
  if (!k) return html`${raw(crumb)}${raw(emptyState('Stock order not found.', 'A closed one leaves after 30 days; a new one gets its K-number at the next run.'))}`;
  const pend = pendingForStock(state.pending, k.id);
  const me = meName();
  const parts = kParts(k);
  const log = (Array.isArray(k.log) ? k.log.filter(Boolean) : []).slice().reverse();
  return html`
    ${raw(crumb)}
    ${raw(msgBlock())}
    <div class="detail-head">
      <div class="po-big">PO <span>${k.id}</span></div>
      <div class="s">${k.id} · Shop stock · ${kStatusText(k, fmtDate, ageText)}</div>
      <div class="s">opened by ${k.opened_by || '—'}${k.opened ? ` ${fmtMD(k.opened)}` : ''}</div>
      <div class="chips">
        ${k.status === 'OPEN' ? '' : raw(chip(k.status, k.status === 'CLOSED' ? 'ok' : 'out'))}
        ${pend.length ? raw(chip(`⏳ ${pend.length} pending`, 'pending')) : ''}
      </div>
    </div>
    ${pend.length ? raw(html`<div class="note"><strong>⏳ ${pend.length} pending change${pend.length > 1 ? 's' : ''}</strong>
      ${raw(pend.map((e) => html`<div class="pend-row"><span>${describeStockEvent(e)} — by ${e.actor || 'someone'}</span>${raw(undoControl(e))}</div>`).join(''))}
      <div style="margin-top:6px">Applies at the next run — the page still shows the current truth.</div></div>`) : ''}
    ${k.note ? raw(html`<div class="note"><strong>Note</strong>${k.note}</div>`) : ''}

    <h2>Parts${parts.length ? raw(html` <span class="count">${parts.length}</span>`) : ''}</h2>
    <div class="card dlist">
      ${parts.length ? raw(parts.map((part) => kPartRow(k, part, pend, me)).join('')) : raw('<div class="hold-empty">No lines.</div>')}
    </div>
    <div class="actions row">
      ${kCanAdd(k, role()) ? raw(html`<button class="btn ghost" type="button" data-sheet="k-add" data-id="${k.id}">+ Add parts</button>`) : ''}
      ${kCancelShown(k, role(), me) ? raw(html`<button class="btn ghost" type="button" data-sheet="k-cancel" data-id="${k.id}">Cancel order</button>`) : ''}
    </div>
    ${sheetOpen('k-add', k.id) ? raw(stockOrderForm(k)) : ''}
    ${sheetOpen('k-cancel', k.id) ? raw(html`
      <form class="write sheet" data-action="stock_order" data-verb="CANCEL" data-k="${k.id}">
        <div class="confirm-line">Cancel <strong>${k.id}</strong>? Nothing on it has been ordered.</div>
        <label for="kc-note">Why (optional)</label>
        <textarea id="kc-note" name="note" maxlength="200" placeholder="found a case in the back"></textarea>
        ${raw(sheetButtons('Cancel the order'))}
      </form>`) : ''}
    ${k.status === 'OPEN' ? raw('<div class="form-note">It closes itself when the last line is delivered or cancelled — and every delivered line goes onto the shelf count.</div>') : ''}

    <h2>Log${log.length ? raw(html` <span class="count">${log.length}</span>`) : ''}</h2>
    <div class="card notes">
      ${log.length ? raw(log.map((n) => html`
        <div class="nrow">
          <div class="ntext">${n.text}</div>
          <div class="nmeta">${n.who ? raw(html`<span class="nwho">${n.who}</span>`) : ''}${n.ts ? raw(html`<span class="nts">${n.ts}</span>`) : ''}</div>
        </div>`).join('')) : raw('<div class="hold-empty">Nothing logged yet.</div>')}
    </div>`;
}

/** A request sent from this phone, not numbered yet — or, once the engine has run, a hop to the K it became. */
function viewNewStockOrder(evtId, crumb) {
  const e = pendingStockOpens(state.pending).find((x) => x.id === evtId) || null;
  if (!e) {
    const kid = landedK(state.snapshot && state.snapshot.activity, evtId);
    if (kid && kById(stockOrders(), kid)) {
      window.location.replace(`#/stock/${enc(kid)}`);
      return html`<div class="loading">Opening ${kid}…</div>`;
    }
    return html`${raw(crumb)}${raw(emptyState('That stock order has been numbered.', 'Find it under 📦 Parts tracker on the Fleet tab, or in Shop stock on the Parts tab.'))}`;
  }
  const p = pl(e);
  const lines = Array.isArray(p.parts) ? p.parts : [];
  return html`
    ${raw(crumb)}
    ${raw(msgBlock())}
    <div class="detail-head">
      <div class="po-big">PO <span>⏳ NEW</span></div>
      <div class="s">Shop stock · requested by ${e.actor || 'someone'}</div>
    </div>
    <div class="note"><strong>⏳ Stock order — not numbered yet</strong>
      The engine gives it a K-number (the PO) at the next run.
      <div class="pend-row"><span>${describeStockEvent(e)}</span>${raw(undoControl(e))}</div>
    </div>
    ${p.note ? raw(html`<div class="note"><strong>Note</strong>${p.note}</div>`) : ''}
    <h2>Parts <span class="count">${lines.length}</span></h2>
    <div class="card dlist">
      ${raw(lines.map((l, i) => html`
        <div class="drow wo-part">
          <div class="drow-top">
            <span class="drow-what"><span class="wo-ln">${i + 1}</span> <span class="unit-serial">${l.part_number || '—'}</span> × ${l.qty ?? 1}</span>
            ${raw(chip('requested', 'pending'))}
          </div>
          <div class="drow-meta">${l.description || ''}${l.manufacturer ? raw(html` · ${MANUFACTURER_LABEL[l.manufacturer] || l.manufacturer}`) : ''}</div>
        </div>`).join(''))}
    </div>`;
}

/** One K line, with the buttons its state + your role get (kPartActions). */
function kPartRow(k, part, pend, me) {
  const mine = pend.filter((e) => pl(e).action === 'PART-STATE' && pl(e).line === part.line);
  const acts = mine.length ? [] : kPartActions(k, part, role(), me);
  const cls = { REQUESTED: 'warn', ORDERED: 'hold', 'IN-TRANSIT': 'rent', DELIVERED: 'ok', CANCELLED: '' }[part.state] || '';
  const open = ui.form && ui.form.kind === 'k-part' ? String(ui.form.id).split('|') : null;
  const sheetState = open && open[0] === k.id && Number(open[1]) === part.line ? open[2] : null;
  return html`
    <div class="drow wo-part${part.state === 'CANCELLED' ? ' cancelled' : ''}">
      <div class="drow-top">
        <span class="drow-what"><span class="wo-ln">${part.line}</span> <span class="unit-serial">${part.part_number || '—'}</span> × ${part.qty ?? 1}</span>
        ${raw(chip(PART_STATE_LABEL[part.state] || part.state, cls))}
      </div>
      <div class="drow-meta">${part.description || ''}${part.manufacturer ? raw(html` · ${MANUFACTURER_LABEL[part.manufacturer] || part.manufacturer}`) : ''}</div>
      <div class="chips">
        ${raw(partTrailChips(part, true))}
        ${part.delivered ? raw(chip(`on the shelf ${fmtDate(part.delivered)}`, 'ok')) : ''}
      </div>
      ${mine.length ? raw(html`<div class="row-pending">${describeStockEvent(mine[0])} — applies at the next run</div>`) : ''}
      ${acts.length ? raw(html`<div class="drow-btns">${raw(acts.map((st) => html`
        <button class="btn sm${st === 'CANCELLED' ? ' ghost' : ''}" type="button" data-sheet="k-part" data-id="${k.id}|${part.line}|${st}">${PART_VERB_LABEL[st]}</button>`).join(''))}</div>`) : ''}
      ${sheetState ? raw(kPartStateForm(k, part, sheetState)) : ''}
    </div>`;
}

/** The sheet behind one K line button — each state asks only for what it stamps. */
function kPartStateForm(k, part, st) {
  const today = todayCentral();
  const vendor = part.vendor || vendorFor(part.manufacturer);
  const vopt = (v) => html`<option value="${v}"${v === vendor ? raw(' selected') : ''}>${VENDOR_LABEL[v]}</option>`;
  const fields = st === 'ORDERED' ? html`
      <label for="kp-date">Ordered on</label>
      <input id="kp-date" name="date" type="date" value="${today}" max="${today}" required>
      <label for="kp-vendor">Vendor</label>
      <select id="kp-vendor" name="vendor">${raw(VENDORS.map(vopt).join(''))}</select>
      <label for="kp-ref">Vendor order # (optional)</label>
      <input id="kp-ref" name="vendor_ref" maxlength="40" autocomplete="off" placeholder="SO-…">
      <div class="form-note">Give them <strong>PO ${k.id}</strong> — the invoice comes back with it and the box tracks itself.</div>`
    : st === 'IN-TRANSIT' ? html`
      <label for="kp-track">Tracking # (optional)</label>
      <input id="kp-track" name="tracking" maxlength="60" autocomplete="off" placeholder="UPS 1Z… · FedEx · USPS">`
    : st === 'DELIVERED' ? html`
      <label for="kp-date">Delivered on</label>
      <input id="kp-date" name="date" type="date" value="${today}" max="${today}" required>
      <div class="form-note">On the shelf — the count goes up at the next run.</div>`
    : '';
  return html`
    <form class="write sheet" data-action="stock_order" data-verb="PART-STATE" data-k="${k.id}" data-line="${part.line}" data-state="${st}">
      ${raw(fields)}
      <label for="kp-note">Note (optional)</label>
      <textarea id="kp-note" name="note" maxlength="200" placeholder="${st === 'CANCELLED' ? 'wrong number, found a case…' : 'backorder, ETA…'}"></textarea>
      ${raw(sheetButtons(`${PART_VERB_LABEL[st]} — line ${part.line}`))}
    </form>`;
}

/** The stock_order payloads, from a sheet. `serial` never rides — a stock order has none. */
function stockEventBody(form, fd, s, orNull) {
  const verb = form.dataset.verb;
  const key = form.dataset.k ? { stock_order: form.dataset.k } : {};
  if (verb === 'OPEN' || verb === 'ADD-PARTS') {
    const parts = stockLines({ mfr: s('manufacturer'), nums: fd.getAll('p_num'), descs: fd.getAll('p_desc'), qtys: fd.getAll('p_qty') });
    return { serial: null, payload: verb === 'OPEN' ? { action: verb, note: orNull('note'), parts } : { action: verb, ...key, parts } };
  }
  if (verb === 'PART-STATE') {
    const payload = { action: verb, ...key, line: Number(form.dataset.line), state: form.dataset.state };
    for (const k of ['date', 'vendor', 'vendor_ref', 'tracking']) { const v = orNull(k); if (v) payload[k] = v; }
    payload.note = orNull('note');
    return { serial: null, payload };
  }
  return { serial: null, payload: { action: verb, ...key, note: orNull('note') } };
}

/* ---- parts order detail (§4.4) ---- */

function viewPartsOrder(id) {
  const o = orderById(partsOrders(), id);
  if (!o) {
    return html`<a class="crumb" href="#/parts">‹ Parts</a>
      ${raw(emptyState('Parts order not found.', 'It may have closed and left the snapshot.'))}`;
  }
  const pend = pendingForParts(o.order);
  const u = o.serial ? unitBySerial(o.serial) : null;
  const v = partsValue(o);
  const q = o.quote && typeof o.quote === 'object' ? o.quote : null;
  const reach = [
    o.phone ? html`<a href="tel:${raw(encodeURIComponent(String(o.phone).replace(/[^\d+]/g, '')))}">${o.phone}</a>` : '',
    o.email ? html`<a href="mailto:${raw(encodeURIComponent(o.email))}">${o.email}</a>` : '',
  ].filter(Boolean).join(' · ');
  const closedTone = { CLOSED: 'ok', LOST: 'bad', DEAD: 'out' };

  return html`
    <a class="crumb" href="#/parts">‹ Parts</a>
    ${raw(msgBlock())}
    <div class="detail-head">
      <div class="h">${o.customer || '—'}</div>
      <div class="s"><span class="prow-po">PO <strong>${o.order}</strong></span> · ${firstLine(o.parts) || '—'}</div>
      <div class="chips">
        ${raw(chip(P_STAGE_LABEL[o.stage] || o.stage || '—', 'stage'))}
        ${o.status !== 'OPEN' ? raw(chip(P_OUTCOME_LABEL[o.status] || o.status, closedTone[o.status] || 'out')) : ''}
        ${o.terms ? raw(chip(TERMS_LABEL[o.terms] || o.terms, o.terms === 'CASH' ? 'cal' : 'rig')) : ''}
        ${isStock(o) ? raw(chip('STOCK', 'stock')) : ''}
        ${o.source ? raw(chip(o.source === 'WEB-CART' ? '🛒 web cart' : (P_SOURCE_LABEL[o.source] || o.source), 'out')) : ''}
        ${raw(staleChip(o))}
        ${pend.length ? raw(chip(`⏳ ${pend.length} pending`, 'pending')) : ''}
      </div>
    </div>

    ${pend.length ? raw(html`<div class="note"><strong>⏳ ${pend.length} pending change${pend.length > 1 ? 's' : ''}</strong>
      ${raw(pend.map((e) => html`<div class="pend-row"><span>${describeParts(e)} — by ${e.actor || 'someone'}</span>${raw(undoControl(e))}</div>`).join(''))}
      <div style="margin-top:6px">Applies at the next run — the board still shows the current truth.</div></div>`) : ''}
    ${o.stale_reason ? raw(html`<div class="note"><strong>Going stale</strong>${o.stale_reason}</div>`) : ''}

    <h2>Who</h2>
    <div class="card"><dl class="kv">
      ${raw(kvRow('Customer', o.customer))}
      ${raw(kvRow('Contact', o.contact))}
      ${raw(kvRow('Reach them', reach ? raw(reach) : ''))}
      ${raw(kvRow('Ship', `${SHIP_LABEL[o.ship_to] || o.ship_to || ''}${o.ship_address ? ` — ${o.ship_address}` : ''}`))}
      ${raw(kvRow('Source', o.source === 'WEB-CART' && o.web_order ? `web cart · order #${o.web_order}` : (P_SOURCE_LABEL[o.source] || o.source)))}
      ${raw(kvRow('Assigned', o.assigned))}
    </dl></div>

    <h2>The parts</h2>
    <div class="card"><div class="parts-text">${o.parts || '—'}</div>
      ${o.machine || u ? raw(html`<dl class="kv">${raw(kvRow('Machine', u
        ? raw(html`<a href="#/unit/${raw(enc(u.serial))}">#${u.serial} ${unitName(u)}</a>`) : (o.machine || '')))}</dl>`) : ''}
    </div>

    <h2>The order</h2>
    <div class="card"><dl class="kv">
      ${raw(kvRow('Terms', o.terms === 'ACCOUNT' ? 'Account — ships on the customer’s PO' : o.terms === 'CASH' ? 'Cash — ships after payment' : ''))}
      ${raw(kvRow('Supply', SUPPLY_LABEL[o.supply] || o.supply))}
      ${raw(kvRow('Quote', q ? `${q.number || '—'}${q.sent ? ` · sent ${fmtDate(q.sent)}` : ''}` : ''))}
      ${v != null ? raw(kvRow('Value', fmtMoney(v), 'num')) : ''}
      ${raw(kvRow('Customer PO', o.customer_po))}
      ${raw(kvRow('Invoice', o.invoice))}
      ${raw(kvRow('Paid', o.paid ? fmtDateFull(o.paid) : ''))}
      ${raw(kvRow('Vendor', o.vendor ? (VENDOR_LABEL[o.vendor] || o.vendor) : ''))}
      ${raw(kvRow('Vendor ref', o.vendor_ref))}
      ${raw(kvRow('Ordered', o.ordered ? fmtDateFull(o.ordered) : ''))}
      ${raw(kvRow('Tracking', o.tracking ? raw(trackingChip(o)) : ''))}
      ${raw(kvRow('Delivered', o.delivered ? fmtDateFull(o.delivered) : ''))}
      ${raw(kvRow('Related', relatedChips(o) ? raw(relatedChips(o)) : ''))}
    </dl>
    ${raw(invoiceDocLine(o))}
    </div>

    <h2>Timing</h2>
    <div class="card"><dl class="kv">
      ${raw(kvRow('Opened', `${fmtDateFull(o.opened)}${o.opened_by ? ` by ${o.opened_by}` : ''}`))}
      ${raw(kvRow('In this stage since', o.stage_since ? fmtInstantCentral(o.stage_since) : ''))}
      ${raw(kvRow('Age', [ageDays(o.age_in_stage_days) && `${ageDays(o.age_in_stage_days)} in stage`, ageDays(o.age_total_days) && `${ageDays(o.age_total_days)} total`].filter(Boolean).join(' · ')))}
      ${o.closed ? raw(kvRow('Closed', `${fmtDateFull(o.closed)}${o.close_reason ? ` · ${P_REASON_LABEL[o.close_reason] || o.close_reason}` : ''}`)) : ''}
      ${o.close_note ? raw(kvRow('Close note', o.close_note)) : ''}
    </dl></div>

    ${raw(docsSection(o, o.order))}
    ${raw(notesSection(o, pend, true))}
    ${raw(partsStagePicker(o))}
    ${raw(partsShipments(o))}
    ${raw(partsActions(o))}`;
}

/**
 * D98 — the Shipments block: one row per box. 📦 id · SHOP | VENDOR (+vendor) ·
 * the tracking chip · shipped · delivered or in transit · ✉️ notified (the
 * website mailed the customer — web cart only) · what's in the box, muted.
 * No boxes, no block. Never a figure.
 */
function partsShipments(o) {
  const boxes = shipmentsOf(o);
  const canShip = canShipBox(role(), o);
  if (!boxes.length && !canShip) return '';
  const rows = boxes.map((b) => html`
    <div class="prow ship-row">
      <div class="chips">
        <span class="prow-po">📦 <strong>${b.id == null ? '—' : String(b.id)}</strong></span>
        ${raw(chip(b.from === 'VENDOR' ? `VENDOR${b.vendor ? ` · ${VENDOR_LABEL[b.vendor] || b.vendor}` : ''}` : (b.from || '—'), b.from === 'VENDOR' ? 'rig' : 'stock'))}
        ${raw(trackingChip(b))}
        ${b.shipped ? raw(chip(`shipped ${fmtDate(b.shipped)}`, 'cal')) : ''}
        ${raw(b.delivered ? chip(`✅ delivered ${fmtDate(b.delivered)}`, 'ok') : chip('🚚 in transit', 'rent'))}
        ${b.notified === true ? raw(chip('✉️ notified', 'out')) : ''}
      </div>
      ${b.lines ? raw(html`<div class="prow-desc ship-lines">${b.lines}</div>`) : ''}
    </div>`);
  return html`
    ${boxes.length ? raw(html`<h2>Shipments <span class="count">${boxes.length}</span></h2>
    <div class="card">${raw(rows.join(''))}
      ${o.legs_pending === true ? raw('<div class="form-note">The vendor leg hasn’t shipped yet.</div>') : ''}
    </div>`) : ''}
    ${canShip ? raw(html`<div class="actions"><button class="btn ghost" type="button" data-sheet="pf-ship" data-id="${o.order}">📦 Ship from shop</button></div>`) : ''}
    ${canShip && ui.form && ui.form.id === o.order && ui.form.kind === 'pf-ship' ? raw(shipBoxForm(o)) : ''}`;
}

/** The Ship-from-shop sheet: tracking (required) · what's in the box · from. One parts_update. */
function shipBoxForm(o) {
  return html`
    <form class="write sheet" data-action="parts_update" data-id="${o.order}" data-mode="ship">
      <label for="sb-tracking">Tracking #</label>
      <input id="sb-tracking" name="tracking" required maxlength="64" autocomplete="off" placeholder="paste from ShipStation">
      <label for="sb-lines">What’s in the box (optional)</label>
      <textarea id="sb-lines" name="ship_lines" maxlength="300" placeholder="2× fast packs"></textarea>
      <label>From</label>
      ${raw(toggle('ship_from', P_SHIP_FROM.map((v) => [v, v === 'SHOP' ? 'Our shop' : 'The vendor']), 'SHOP'))}
      ${raw(sheetButtons('Add the box'))}
      <div class="form-note">A tracking number is a box. Web-cart customers get the shipped email from the website at the next run.</div>
    </form>`;
}

/**
 * The engine-minted QBO invoice (ACCOUNT orders, §4b). Its PDF also rides in
 * docs[] as kind INVOICE — so the link opens that row, matched by id when the
 * engine gave one, else the first INVOICE doc. FLAGGED = the engine could not
 * match the customer; Matt pins it in the vault.
 */
function invoiceDocLine(o) {
  const inv = o.invoice_doc && typeof o.invoice_doc === 'object' ? o.invoice_doc : null;
  if (!inv) return '';
  const rows = docRows(o);
  const hit = rows.find((d) => d.id === inv.pdf) || rows.find((d) => d.kind === 'INVOICE') || null;
  const flagged = inv.status === 'FLAGGED';
  return html`<div class="pinv">
    ${hit ? raw(html`<button class="btn sm ghost" type="button" data-doc="${hit.id}">📄 Invoice${o.invoice ? ` ${o.invoice}` : ''}</button>`) : raw(html`<span>📄 Invoice${o.invoice ? ` ${o.invoice}` : ''}</span>`)}
    ${raw(chip(flagged ? 'flagged — see the run report' : 'drafted in QuickBooks · not sent', flagged ? 'warn' : 'out'))}
  </div>`;
}

/** One-line English for a pending parts write. Money only for those who see it. */
function describeParts(e) {
  if (e.action === 'doc_detach') return describeDetach(e);
  const p = pl(e);
  if (e.action === 'parts_close') {
    if (p.outcome === 'COMPLETE') return `closing — complete${p.invoice ? `, invoice ${p.invoice}` : ''}`;
    return `closing as ${p.outcome}${p.reason ? ` — ${P_REASON_LABEL[p.reason] || p.reason}` : ''}`;
  }
  const bits = [];
  if (p.stage) bits.push(`stage → ${P_STAGE_LABEL[p.stage] || p.stage}`);
  if (p.quote) bits.push(`quote ${p.quote}`);
  if (p.value != null) bits.push(`value ${fmtMoney(p.value)}`);
  if (p.vendor) bits.push(`vendor ${VENDOR_LABEL[p.vendor] || p.vendor}`);
  if (p.vendor_ref) bits.push(`vendor ref ${p.vendor_ref}`);
  if (p.tracking) bits.push(`${p.ship_from === 'SHOP' ? 'box from the shop' : p.ship_from === 'VENDOR' ? 'vendor box' : 'tracking'} ${p.tracking}`);
  if (p.customer_po) bits.push(`PO ${p.customer_po}`);
  if (p.invoice) bits.push(`invoice ${p.invoice}`);
  if (p.paid) bits.push(`paid ${fmtDate(p.paid)}`);
  if (p.assigned) bits.push(`assigned to ${p.assigned}`);
  if (p.note) bits.push('note added');
  return bits.length ? bits.join(', ') : 'details updated';
}

function partsStagePicker(o) {
  if (!canEditOrder(role())) {
    return html`<h2>Stage</h2>
      <div class="info">${P_STAGE_LABEL[o.stage] || o.stage}. Kevin and Matt work parts orders; you can still add a note below.</div>`;
  }
  if (!isOpenOrder(o)) {
    return html`<h2>Stage</h2>
      <div class="info">This order is ${(P_OUTCOME_LABEL[o.status] || o.status || '').toLowerCase()}. Reopening one is the vault's job — tell Matt.</div>`;
  }
  const btns = partsStageOptions(o, role(), partsSummary()).map((x) => html`
    <button type="button" class="stg${x.current ? ' on' : ''}" data-parts-stage="${x.stage}"
      ${x.enabled ? '' : raw('disabled')}>${x.label}</button>`);
  return html`
    <h2>Stage</h2>
    <div class="stages">${raw(btns.join(''))}</div>
    ${isStock(o) ? raw('<div class="form-note">From shop stock — no vendor order: Approved goes straight to Delivered.</div>') : ''}
    ${role() !== 'owner' ? raw('<div class="form-note">Matt marks it Ordered — he places the vendor order under this PO.</div>') : ''}
    ${ui.form && ui.form.kind === 'parts-stage' && ui.form.id === o.order ? raw(partsStageForm(o, ui.form.arg)) : ''}`;
}

/** One input for a stageFields() entry — pre-filled from the record, never invented. */
function partsField(f, idp) {
  const id = `${idp}-${f.key}`;
  const req = f.required ? raw(' required') : '';
  const label = html`<label for="${id}">${f.label}${f.required ? '' : ' (optional)'}</label>`;
  if (f.type === 'vendor') {
    const opts = partsOpts().vendors.map((v) => html`<option value="${v}"${v === f.value ? raw(' selected') : ''}>${VENDOR_LABEL[v] || v}</option>`);
    return label + html`<select id="${id}" name="${f.key}"${req}><option value=""${f.value ? '' : raw(' selected')}>— pick —</option>${raw(opts.join(''))}</select>`;
  }
  if (f.type === 'date') return label + html`<input id="${id}" name="${f.key}" type="date" value="${f.value || ''}" max="${todayCentral()}"${req}>`;
  if (f.type === 'money') return label + html`<input id="${id}" name="${f.key}" type="number" min="0" step="0.01" inputmode="decimal" value="${f.value === '' ? '' : String(f.value)}"${req}>`;
  return label + html`<input id="${id}" name="${f.key}" maxlength="64" autocomplete="off" value="${f.value || ''}"${req}>`;
}

/**
 * The stage sheet, with the gate INLINE (§4.4): one sheet, one parts_update.
 * The engine refuses a gated move without its fields at the next run — out of
 * the phone's sight — so they are asked for here and ride in the same event.
 */
function partsStageForm(o, stage) {
  const label = P_STAGE_LABEL[stage] || stage;
  const fields = stageFields(o, stage);
  return html`
    <form class="write sheet" data-action="parts_update" data-id="${o.order}" data-mode="stage">
      <input type="hidden" name="stage" value="${stage}">
      ${stage === 'IN-TRANSIT' ? raw('<input type="hidden" name="ship_from" value="VENDOR">') : ''}
      ${isGated(o, stage) ? raw(html`<div class="info gate">🔒 ${gateText(o)}</div>`) : ''}
      ${raw(fields.map((f) => partsField(f, 'ps')).join(''))}
      ${stage === 'ORDERED' ? raw(html`<div class="form-note">Order it under PO <strong>${o.order}</strong> — that is how the box finds this order.</div>`) : ''}
      <label for="ps-note">Move to ${label} — note (optional)</label>
      <textarea id="ps-note" name="note" maxlength="1000" placeholder="what was said"></textarea>
      ${raw(sheetButtons(`Move to ${label}`))}
    </form>`;
}

/** The single-field edit sheets: kind → [fields]. Each posts parts_update with only what it holds. */
const PF_SHEETS = {
  'pf-quote': { title: 'Quote', fields: (o) => stageFields(o, 'QUOTED').map((f) => ({ ...f, required: f.key === 'quote' })) },
  'pf-po': { title: 'Customer PO', fields: (o) => [{ key: 'customer_po', label: 'Customer PO #', type: 'text', required: true, value: o.customer_po || '' }] },
  'pf-invoice': { title: 'Invoice', fields: (o) => [{ key: 'invoice', label: 'Invoice #', type: 'text', required: true, value: o.invoice || '' }] },
  'pf-paid': { title: 'Paid', fields: (o) => [{ key: 'paid', label: 'Paid on', type: 'date', required: true, value: o.paid || todayCentral() }] },
  'pf-tracking': { title: 'Tracking', fields: (o) => [{ key: 'tracking', label: 'Tracking #', type: 'text', required: true, value: o.tracking || '' }] },
  'pf-vref': { title: 'Vendor ref', fields: (o) => [{ key: 'vendor_ref', label: 'Vendor ref', type: 'text', required: true, value: o.vendor_ref || '' }] },
};

/** Note (any role) · the record's fields (owner/sales) · Done (owner, DELIVERED) · Lost / Dead. */
function partsActions(o) {
  const open = ui.form && ui.form.id === o.order ? ui.form.kind : null;
  const canEdit = canEditOrder(role()) && isOpenOrder(o);
  const opts = partsOpts();
  const btn = (kind, label) => html`<button class="btn ghost" type="button" data-sheet="${kind}" data-id="${o.order}">${label}</button>`;
  const fieldSheet = PF_SHEETS[open] ? html`
      <form class="write sheet" data-action="parts_update" data-id="${o.order}" data-mode="${open}">
        ${raw(PF_SHEETS[open].fields(o).map((f) => partsField(f, 'pf')).join(''))}
        ${open === 'pf-tracking' ? raw('<input type="hidden" name="ship_from" value="SHOP">') : ''}
        ${raw(sheetButtons(`Save ${PF_SHEETS[open].title.toLowerCase()}`))}
      </form>` : '';

  return html`
    <h2>Update</h2>
    <div class="actions row">
      ${raw(btn('pf-note', 'Add a note'))}
      ${canEdit ? raw([btn('pf-quote', 'Quote'), btn('pf-po', 'Customer PO'), btn('pf-invoice', 'Invoice #'),
        btn('pf-paid', 'Paid'), btn('pf-tracking', 'Tracking'), btn('pf-vref', 'Vendor ref'), btn('pf-assign', 'Assign')].join('')) : ''}
    </div>
    ${open === 'pf-note' ? raw(html`
      <form class="write sheet" data-action="parts_update" data-id="${o.order}" data-mode="note">
        <label for="pn-note">Note</label>
        <textarea id="pn-note" name="note" required maxlength="1000" placeholder="what happened"></textarea>
        ${raw(sheetButtons('Add the note'))}
        <div class="form-note">Notes land in the order's file at the next run; yours shows as pending until then.</div>
      </form>`) : ''}
    ${canEdit ? raw(fieldSheet) : ''}
    ${canEdit && open === 'pf-assign' ? raw(html`
      <form class="write sheet" data-action="parts_update" data-id="${o.order}" data-mode="assign">
        <label>Whose order</label>
        ${raw(toggle('assigned', opts.assignees.map((n) => [n, n]), opts.assignees.includes(o.assigned) ? o.assigned : opts.assignees[0]))}
        ${raw(sheetButtons('Assign'))}
      </form>`) : ''}

    ${canComplete(role(), o) ? raw(html`
      <h2>Done</h2>
      <div class="actions"><button class="btn" type="button" data-sheet="parts-done" data-id="${o.order}">✓ Done — delivered and invoiced</button></div>
      ${open === 'parts-done' ? raw(html`
        <form class="write sheet" data-action="parts_close" data-id="${o.order}" data-mode="done">
          <input type="hidden" name="outcome" value="COMPLETE">
          ${o.invoice ? raw(html`<input type="hidden" name="invoice" value="${o.invoice}"><p>Close <strong>${o.order}</strong> as complete on invoice <strong>${o.invoice}</strong>?</p>`)
            : raw(html`<label for="pd-inv">Invoice #</label>
          <input id="pd-inv" name="invoice" required maxlength="64" autocomplete="off" placeholder="as it reads in QuickBooks">
          <div class="form-note">No invoice on this order yet — that is the "did we invoice it?" answer.</div>`)}
          ${raw(sheetButtons('Close it'))}
        </form>`) : ''}`) : ''}

    ${isOpenOrder(o) && canCloseOrder(role(), o) ? raw(html`
      <h2>Close it out</h2>
      <div class="actions"><button class="btn ghost danger-btn" type="button" data-sheet="parts-close" data-id="${o.order}">Lost or dead</button></div>
      ${open === 'parts-close' ? raw(html`
        <form class="write sheet" data-action="parts_close" data-id="${o.order}">
          <label>What happened</label>
          ${raw(toggle('outcome', [['LOST', 'Lost it'], ['DEAD', 'Went nowhere']], 'LOST'))}
          <div data-when="outcome=LOST">
            <label>Why</label>
            ${raw(toggle('reason', opts.lostReasons.map((r) => [r, P_REASON_LABEL[r] || r]), opts.lostReasons[0]))}
          </div>
          <label for="pc-note">Note</label>
          <textarea id="pc-note" name="note" maxlength="1000" placeholder="who they bought it from, what the number was"></textarea>
          ${raw(sheetButtons('Close the order'))}
          <div class="form-note">A proposal — it stays on the board until the next run.${['ORDERED', 'IN-TRANSIT', 'DELIVERED'].includes(o.stage) ? ' Cancel the vendor order by hand first.' : ''}</div>
        </form>`) : ''}`) : ''}`;
}

/* ---- gate / error screens ---- */

function viewGate(code) {
  return gateBody(code) + diag(code);
}

/** Small diagnostic line under every gate screen: reason · build · where the token came from. */
function diag(code) {
  const hasT = new URL(window.location.href).searchParams.has('t');
  let stored = 'n/a';
  try { stored = localStorage.getItem(TOKEN_KEY) ? 'yes' : 'no'; } catch (_) { stored = 'blocked'; }
  const detail = state.error && state.error.message && code === 'error' ? ` · ${state.error.message}` : '';
  return html`<div class="form-note">reason: ${code} · token in url: ${hasT ? 'yes' : 'no'} · in storage: ${stored} · build ${BUILD}${detail}</div>`;
}

function gateBody(code) {
  if (code === 'no-token') {
    return html`<h1>WSS Fleet Tracker</h1>
      <div class="card">
        <p>This board opens from your personal link.</p>
        <p><strong>Ask Matt for your link</strong> — then bookmark it or add it to your home screen.</p>
      </div>`;
  }
  if (code === 'bad-token') {
    return html`<h1>Link not recognized</h1>
      <div class="card"><p>That link isn't active any more. Ask Matt for a new one.</p></div>`;
  }
  if (code === 'no-snapshot') {
    return html`<h1>Nothing published yet</h1>
      <div class="card">
        <p>Your link works. The fleet snapshot hasn't been published to the board yet.</p>
        <p>It arrives with the next run — pull down or tap ↻ later.</p>
        <div class="actions"><button class="btn" type="button" id="retry">Check again</button></div>
      </div>`;
  }
  if (code === 'no-api') {
    return html`<h1>Not wired up yet</h1>
      <div class="card">
        <p>The Worker endpoint isn't configured in this build.</p>
        <p>Open <code>?mock=full</code> or <code>?mock=empty</code> to preview with fake data,
        or on localhost <code>?api=http://localhost:8788</code> to use <code>wrangler dev</code>.</p>
      </div>`;
  }
  return html`<h1>Can't load the board</h1>
    <div class="card"><p>${state.error || 'Unknown error.'}</p>
    <div class="actions"><button class="btn" type="button" id="retry">Try again</button></div></div>`;
}

/* ============================================================= 10. header == */

function renderHeader() {
  const asof = $('#asof');
  const badge = $('#pending-badge');

  if (!state.snapshot) {
    asof.textContent = state.loading ? 'loading…' : '';
    asof.classList.remove('stale');
    badge.hidden = true;
    return;
  }

  const gen = (state.snapshot.meta && state.snapshot.meta.generated_at) || '';
  // T-18: an unparseable (or missing) stamp is not "fresh" — hoursSince() reads it as 0, so check first.
  const stale = Number.isNaN(Date.parse(gen)) || hoursSince(gen) > STALE_HOURS;
  asof.textContent = `${stale ? '⚠️ ' : ''}data as of ${fmtInstantCentral(gen)}` +
    (state.source && state.source.startsWith('mock') ? ` · ${state.source}` : '');
  asof.classList.toggle('stale', !!stale);

  const n = state.pending.length;
  badge.hidden = n === 0;
  badge.textContent = `⏳ ${n} pending`;
  // D128: the lookup (our machines + customers) is every crew role's — only intake (the website's token) has no door.
  const cu = $('#cust-btn');
  if (cu) cu.hidden = !(state.me && state.me.role && state.me.role !== 'intake');
}

function renderTabs(route) {
  // D88: Holds lost its tab to Parts; it is reached from Rentals, so it lights Rentals.
  const tab = route.startsWith('#/rentals') || route.startsWith('#/agreement/') || route.startsWith('#/holds') ? 'rentals'
    : route.startsWith('#/parts') || route.startsWith('#/stock') ? 'parts'   // D127: a K-order lives under Parts
    : route.startsWith('#/dispatch') ? 'dispatch'
    : route.startsWith('#/leads') || route.startsWith('#/lead/') ? 'leads'
    : route.startsWith('#/service') || route.startsWith('#/ticket') ? 'service' : 'fleet';
  // D115: the customer lookup lives off the header 🔍, not a tab — it lights none.
  const customers = route.startsWith('#/customers') || route.startsWith('#/customer/');
  document.querySelectorAll('.tab').forEach((el) => el.classList.toggle('on', !customers && el.dataset.tab === tab));
  // The count badge moved from Service to Dispatch at v1.6 (§1): everything
  // still needing a truck, OPEN + SCHEDULED. DONE rows linger and don't count.
  const badge = $('#tab-dispatch-badge');
  if (badge) {
    const n = state.snapshot ? openCount(dispatchRows()) : 0;
    badge.hidden = n === 0;
    badge.textContent = n;
  }
  // Leads badge = leads nobody has called yet (§1). Visible pressure, by design:
  // it is the one number on this board that only goes down by picking up a phone.
  const lb = $('#tab-leads-badge');
  if (lb) {
    const s = leadsSummary();
    const n = s && typeof s.received_uncontacted === 'number' ? s.received_uncontacted : 0;
    lb.hidden = n === 0;
    lb.textContent = n;
  }
  // D88: Parts badge = requests nobody has quoted — the same visible pressure.
  const pb = $('#tab-parts-badge');
  if (pb) {
    const n = partsBadge(partsSummary());
    pb.hidden = n === 0;
    pb.textContent = n;
  }
}

/* ============================================================= 11. router == */

/* D63: the hash the last full render drew. A render at the SAME hash is an
 * in-place redraw (a write landed, a sheet opened, a chip flipped) and keeps
 * the reader where they were; a new hash is a navigation and starts at the top.
 * null until the first real render, so boot always starts at the top. */
let lastRenderedHash = null;

/* T-11: one view that throws must not leave the static "Loading…" up for
 * every user with no word of why. The view says what broke and which build,
 * with a Reload; the header and the tabs still draw. */
function crashView(err) {
  const msg = (err && err.message) || String(err || 'unknown error');
  return html`<h1>Something broke</h1>
    <div class="card crash"><p>Can't draw this view — ${msg} · build ${BUILD}</p>
    <div class="actions"><button class="btn" type="button" data-reload="1">Reload</button></div></div>`;
}

/* T-08: the line over a board we could not re-read. */
function refreshNotice() {
  if (!state.refreshFailed) return '';
  const gen = state.snapshot && state.snapshot.meta && state.snapshot.meta.generated_at;
  return html`<div class="alert refresh-fail">⚠️ Couldn't refresh — showing the board as of ${gen ? fmtInstantCentral(gen) : 'the last read'}. <button class="btn sm ghost" type="button" id="retry">Retry</button></div>`;
}

/* T-12: a background re-read (visibility, settle) must not rewrite the view
 * under Kevin's thumb while he types in the composer or the lookup — those are
 * routes, not sheets, so ui.form does not guard them. The data lands, the
 * header updates, and the view redraws once focus leaves the field. */
let renderDeferred = false;
function typingInPlace() {
  const h = window.location.hash || '';
  if (!/^#\/lead\/.+\/quote(?:$|[/?])/.test(h) && !/^#\/customers(?:$|[/?])/.test(h)) return false;
  const a = typeof document !== 'undefined' ? document.activeElement : null;
  if (!a || !/^(INPUT|TEXTAREA|SELECT)$/.test(String(a.tagName || '').toUpperCase())) return false;
  const v = $('#view');
  return !v || typeof v.contains !== 'function' || v.contains(a);
}
document.addEventListener('focusout', () => {
  if (!renderDeferred) return;
  setTimeout(() => { if (renderDeferred && !typingInPlace()) render(); }, 0);
});

function render() {
  renderDeferred = false;
  const view = $('#view');
  const hash = window.location.hash || '#/';
  try { renderTabs(hash); } catch (err) { console.error('[wss-fleet] tabs:', err); }   // T-11: a bad row costs a badge, not the page

  if (state.error) { view.innerHTML = viewGate(state.error.code); renderHeader(); globalThis.__wssRendered = true; return; }
  if (!state.snapshot) { view.innerHTML = '<div class="loading">Loading…</div>'; renderHeader(); return; }

  const parts = hash.replace(/^#\/?/, '').replace(/\?.*$/, '').split('/');   // D128: #/customers?q=…
  const section = parts[0] || '';
  const arg = parts.slice(1).join('/');

  // The Billing view is gone (D39). Old bookmarks and home-screen icons still
  // point at it, so send them to the tab that took its slot rather than a blank.
  if (section === 'billing') { window.location.replace('#/dispatch'); return; }

  let out;
  try {
    out = viewFor(section, arg, hash);
    if (out == null) return;   // the view redirected
    out = rejectBlock() + out;   // A74: my rejected taps ride on top of every view until dismissed
  } catch (err) {
    console.error('[wss-fleet] view failed:', err);
    out = crashView(err);
  }

  // D63: capture before the swap — a shorter view can clamp the scroll.
  const sameView = hash === lastRenderedHash;
  const keepY = sameView ? window.scrollY : 0;
  const keepTop = sameView ? view.scrollTop : 0;

  view.innerHTML = refreshNotice() + out;
  globalThis.__wssRendered = true;
  ui.msg = null;                 // the confirmation line shows once, then clears
  try { renderHeader(); } catch (err) { console.error('[wss-fleet] header:', err); }
  lastRenderedHash = hash;
  try { afterRender(section, arg, view, sameView, keepTop, keepY); } catch (err) { console.error('[wss-fleet] after render:', err); }
}

/** The route table. Returns the view's markup, or null when it redirected instead. */
function viewFor(section, arg, hash) {
  let out;
  if (section === 'rentals') out = viewRentals();
  else if (section === 'agreement') out = viewAgreement(decodeURIComponent(arg || ''));
  else if (section === 'holds') out = viewHolds();
  else if (section === 'dispatch') out = viewDispatch(arg ? decodeURIComponent(arg) : null);
  else if (section === 'service') out = viewService();
  else if (section === 'ticket') out = viewTicket(decodeURIComponent(arg || ''));
  else if (section === 'leads') out = viewLeads();
  else if (section === 'parts') out = arg ? viewPartsOrder(decodeURIComponent(arg)) : viewParts();
  else if (section === 'stock') out = viewStockOrder(arg || '');                             // D127
  else if (section === 'lead') {
    // D83: #/lead/<L>/quote is the composer.
    const [lid, sub] = decodeURIComponent(arg || '').split('/');
    out = sub === 'quote' ? viewComposer(lid) : viewLead(lid);
  }
  else if (section === 'customers') {                                                         // D115 · D128
    const q = hash !== lastRenderedHash ? lookupQueryFromHash(hash) : null;
    if (q != null) ui.customerQuery = q;
    out = viewCustomers();
  }
  else if (section === 'customer') out = viewCustomer(decodeURIComponent(arg || ''));        // D115
  else if (section === 'cat') out = viewCategory(decodeURIComponent(arg || ''));
  else if (section === 'unit') out = viewUnit(decodeURIComponent(arg || ''));
  else if (section === 'wo') out = viewWorkOrder(arg || '');
  // D69: the D67 sheet route retired with the I-numbers. Old links land on the board.
  else if (section === 'inspection') { window.location.replace('#/'); return null; }
  else out = viewCategories();
  return out;
}

function afterRender(section, arg, view, sameView, keepTop, keepY) {
  // D52: the map asset is fetched once, lazily — nobody who never opens the map
  // pays for 145 KB. loadMap() re-renders when it lands.
  if (section === 'dispatch' && (arg === 'map' || (!arg && ui.dispatchView === 'map'))) {
    if (mapSvgState === 'idle') loadMap();
    else if (mapSvgState === 'ready') bindMap();
  }

  // Deep link from a ticket or a unit page: put the named run on screen rather
  // than dumping the reader at the top of a long board.
  const hot = arg && section === 'dispatch' && arg !== 'map'
    ? $(`#d-${CSS.escape(decodeURIComponent(arg))}`) : null;
  if (hot) { hot.scrollIntoView({ block: 'center' }); return; }

  // D63: an in-place re-render (stage change, claim, readiness, note…) must not
  // throw the reader to the top. Put back only what drifted — never add a
  // scroll of our own, and never chase the confirmation line.
  if (sameView) {
    if (view.scrollTop !== keepTop) view.scrollTop = keepTop;
    if (window.scrollY !== keepY) window.scrollTo(0, keepY);
    return;
  }
  view.scrollTop = 0;
  window.scrollTo(0, 0);
}

/* =============================================================== 12. boot == */

async function refresh(opts) {
  if (loadPromise) return loadPromise;   // one read at a time; callers share it
  loadPromise = refreshInner(opts).finally(() => { loadPromise = null; });
  return loadPromise;
}
async function refreshInner({ background = false } = {}) {
  state.loading = true;
  renderHeader();
  try {
    const d = await loadData(ctx());
    state.me = d.me;
    state.snapshot = d.snapshot;
    state.loadedAt = Date.now();   // D119: how old the board is, for the stage sheets' fresh-read
    state.pending = d.pending;
    state.source = d.source;
    state.error = null;
    state.refreshFailed = null;
  } catch (err) {
    err.code = err.code || 'error';
    // T-08: with a board already in hand, a failed re-read (a dead spot, a
    // timeout, a 5xx) keeps drawing it under a one-line notice. A dead link
    // is the one failure that must take the board away — that's the gate.
    if (state.snapshot && err.code !== 'bad-token' && err.code !== 'no-token') state.refreshFailed = err;
    else state.error = err;
    console.warn('[wss-fleet] load failed:', err.message);
  } finally {
    state.loading = false;
    if (background && typingInPlace()) { renderDeferred = true; renderHeader(); }   // T-12
    else render();
  }
}

/* ---- map gestures (D52) --------------------------------------------------
 * Pinch-zoom and drag-pan, on pointer events, with no library.
 *
 * The viewBox attribute is mutated IN PLACE and the pins are re-scaled by hand.
 * A re-render per pointermove would rebuild 145 KB of innerHTML forty times a
 * second, which is not a gesture — it is a slideshow. render() picks the live
 * viewBox back up out of `mapView` the next time something real changes.
 *
 * THE SCROLL RULE (exit criterion): at minimum zoom the map is showing the
 * whole state and cannot pan anywhere, so a drag there must belong to the PAGE
 * — the off-map list is underneath and a tech has to be able to reach it. So
 * `touch-action` is set from the zoom level: `pan-y` when we are at the bottom
 * stop, `none` once there is somewhere to pan to. Two fingers always zoom.
 */
function bindMap() {
  const svg = document.getElementById('wimap');
  if (!svg || svg.dataset.bound === '1') return;
  svg.dataset.bound = '1';

  const pts = new Map();               // live pointers, for the pinch
  let start = null;                    // the gesture's anchor
  let moved = false;

  const atMinZoom = () => !!mapOuter && !!mapView && mapView.w >= mapOuter.w - 0.5;
  const syncTouchAction = () => { svg.style.touchAction = atMinZoom() ? 'pan-y' : 'none'; };

  /**
   * Client px -> SVG user units, through a GIVEN viewBox.
   *
   * The view is an argument and not `mapView` on purpose. A gesture anchors on
   * the viewBox it STARTED in; re-deriving the anchor from the live one every
   * frame makes each move re-measure against the position the previous move
   * just set, so a drag tracks only the last few pixels and the map crawls
   * behind the finger. That reads as lag and is actually arithmetic.
   *
   * preserveAspectRatio is the default (meet), so the drawing is letterboxed:
   * one scale for both axes, centred. Ignoring the letterbox puts every gesture
   * a few pixels out, which feels like drift.
   */
  const unitsPerPx = (view, r) => Math.max(view.w / r.width, view.h / r.height);
  const toSvg = (cx, cy, view) => {
    const r = svg.getBoundingClientRect();
    const k = unitsPerPx(view, r);
    return {
      x: view.x + (cx - r.left - (r.width - view.w / k) / 2) * k,
      y: view.y + (cy - r.top - (r.height - view.h / k) / 2) * k,
    };
  };

  const apply = (next) => {
    mapView = clampViewBox(next, mapOuter, MAP_ZOOM_MIN_SPAN);
    svg.setAttribute('viewBox', viewBoxStr(mapView));
    const scale = pinScale();
    svg.classList.toggle('far', mapView.w > chipHideSpan());
    for (const pin of svg.querySelectorAll('#pins .pin')) {
      pin.setAttribute('transform', `translate(${pin.dataset.x},${pin.dataset.y}) scale(${scale})`);
    }
    syncTouchAction();
  };
  mapApply = apply;
  syncTouchAction();

  const spread = () => {
    const [a, b] = [...pts.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };
  const mid = () => {
    const [a, b] = [...pts.values()];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  };

  svg.addEventListener('pointerdown', (ev) => {
    pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    moved = false;
    if (pts.size === 1) {
      if (atMinZoom()) { start = null; return; }   // let the page scroll
      svg.setPointerCapture(ev.pointerId);
      start = { mode: 'pan', client: { x: ev.clientX, y: ev.clientY }, view: { ...mapView } };
    } else if (pts.size === 2) {
      const m = mid();
      start = { mode: 'pinch', dist: spread(), at: toSvg(m.x, m.y, mapView), view: { ...mapView } };
    }
  });

  svg.addEventListener('pointermove', (ev) => {
    if (!pts.has(ev.pointerId)) return;
    pts.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (!start) return;

    if (start.mode === 'pan' && pts.size === 1) {
      // Both the anchor and the scale come from start.view, so the map stays
      // welded to the finger for the whole drag however far it travels.
      const k = unitsPerPx(start.view, svg.getBoundingClientRect());
      const dx = (start.client.x - ev.clientX) * k;
      const dy = (start.client.y - ev.clientY) * k;
      if (Math.abs(dx) + Math.abs(dy) > 1.5) moved = true;
      apply({ ...start.view, x: start.view.x + dx, y: start.view.y + dy });
    } else if (start.mode === 'pinch' && pts.size === 2) {
      moved = true;
      const d = spread();
      if (!start.dist || !d) return;
      apply(zoomAt(start.view, d / start.dist, start.at.x, start.at.y));
    }
  });

  const release = (ev) => {
    pts.delete(ev.pointerId);
    // Lifting one finger out of a pinch re-anchors the survivor as a pan,
    // rather than leaving a dead gesture that ignores the finger still down.
    const left = [...pts.values()][0];
    start = pts.size === 1 && left && !atMinZoom()
      ? { mode: 'pan', client: { x: left.x, y: left.y }, view: { ...mapView } }
      : pts.size >= 2 ? start : null;
    if (svg.hasPointerCapture && svg.hasPointerCapture(ev.pointerId)) svg.releasePointerCapture(ev.pointerId);
  };
  svg.addEventListener('pointerup', release);
  svg.addEventListener('pointercancel', release);

  // Desktop: the wheel zooms about the cursor. Only with a real map under it,
  // and only when it is actually zoomable, so the page keeps its scroll.
  svg.addEventListener('wheel', (ev) => {
    if (atMinZoom() && ev.deltaY > 0) return;
    ev.preventDefault();
    const at = toSvg(ev.clientX, ev.clientY, mapView);
    apply(zoomAt(mapView, ev.deltaY < 0 ? 1.18 : 1 / 1.18, at.x, at.y));
  }, { passive: false });

  /**
   * D101 — the hover tip. An HTML box floated over the map, NOT an SVG child:
   * anything drawn inside the SVG is cropped by the viewBox the moment it
   * crosses the frame, and a real customer name is wider than the mock's.
   * HTML gets real text wrapping and ellipsis, a font that does not scale with
   * the zoom, and a position we can clamp inside the map box.
   *
   * Built on pointerover, thrown away on pointerout and on any pointerdown —
   * never kept in the view string, so a re-render cannot leave a stale tip and
   * a gesture never has to reposition it. Mouse (and pen) only: a finger has
   * no hover, and the tap sheet already answers the phone.
   */
  const wrap = svg.closest('.mapwrap') || svg.parentElement;
  const tipClear = () => { const t = wrap && wrap.querySelector('.maptip'); if (t) t.remove(); };
  const tipShow = (pin) => {
    tipClear();
    const st = mapStacks.get(pin.dataset.stack);
    const tip = st ? pinTip(st) : null;
    if (!tip || !tip.rows.length || !wrap) return;
    const el = document.createElement('div');
    el.className = 'maptip';
    el.innerHTML = tip.rows.map((r) => html`<div class="tr"><div class="tc">${r.customer}</div>${r.equip ? raw(html`<div class="te">${r.equip}</div>`) : ''}</div>`).join('')
      + (tip.more ? html`<div class="tm">+${tip.more} more</div>` : '');
    wrap.appendChild(el);
    // Centre on the pin head, above it; clamp inside the box, flip below when
    // there is no room above. Measured after insertion so the clamp uses the
    // real rendered size, not an estimate.
    const head = pin.querySelector('.pg') || pin;
    const pr = head.getBoundingClientRect();
    const wr = wrap.getBoundingClientRect();
    const tw = el.offsetWidth;
    const th = el.offsetHeight;
    const cx = pr.left + pr.width / 2 - wr.left;
    const left = Math.max(4, Math.min(wr.width - tw - 4, cx - tw / 2));
    let top = pr.top - wr.top - th - 6;
    if (top < 4) top = pr.bottom - wr.top + 6;
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  };
  svg.addEventListener('pointerover', (ev) => {
    if (ev.pointerType === 'touch') return;
    const pin = ev.target.closest('[data-stack]');
    if (pin) tipShow(pin);
  });
  svg.addEventListener('pointerout', (ev) => {
    const pin = ev.target.closest('[data-stack]');
    if (pin && !(ev.relatedTarget && pin.contains(ev.relatedTarget))) tipClear();
  });
  svg.addEventListener('pointerdown', tipClear);

  // A pin tap that was really the end of a drag must not open a sheet.
  svg.addEventListener('click', (ev) => {
    if (!moved) return;
    ev.stopPropagation();
    ev.preventDefault();
    moved = false;
  }, true);
}

// Set by bindMap so the ⌂ / ⤢ buttons can move the map without a full re-render.
let mapApply = null;

/* ---- schema-3 interaction: sheets, segmented toggles, tap-to-copy ---- */

/**
 * Show or hide the parts of a form that depend on a segmented control, and
 * keep the dependent values honest:
 *   location IN-SHOP  -> intake_move NONE (it's already here; no truck to book)
 *   a truck is going  -> nudge for the site address
 */
function applyConditionals(form) {
  const val = (name) => {
    const el = form.querySelector(`[name="${name}"]`);
    return el ? el.value : null;
  };
  form.querySelectorAll('[data-when]').forEach((el) => {
    const [field, want] = String(el.dataset.when).split('=');
    el.hidden = val(field) !== want;
  });

  if (form.dataset.action === 'ticket_open') {
    if (val('location') === 'IN-SHOP') setToggle(form, 'intake_move', 'NONE');
    const hint = form.querySelector('[data-hint="site"]');
    if (hint) {
      const truck = val('intake_move') === 'PICKUP' || val('return_move') === 'DELIVER';
      const site = form.querySelector('[name="site"]');
      hint.hidden = !(truck && site && !site.value.trim());
    }
    fleetHint(form, val);
  }
}

/**
 * D70 §4 — the fleet-serial catch: a customer ticket whose text names one of
 * our machines gets a nudge to file it on the unit instead. Never blocks.
 */
function fleetHint(form, val) {
  const hint = form.querySelector('[data-hint="fleet"]');
  if (!hint) return;
  const text = ['customer', 'equipment', 'issue'].map((n) => val(n) || '').join(' ');
  const u = val('machine_owner') === 'CUSTOMER' ? fleetSerialIn(text, units()) : null;
  if (!u) { hint.hidden = true; hint.dataset.serial = ''; return; }
  hint.hidden = false;
  if (hint.dataset.serial === String(u.serial)) return;   // same match — leave the button alone mid-tap
  hint.dataset.serial = String(u.serial);
  const out = ['ON-RENT', 'ON-DEMO', 'LOANER-OUT'].includes(u.unit_state);
  hint.innerHTML = html`<strong>⚠️ #${u.serial} is ours</strong> — ${unitName(u)}${out && u.customer ? `, on rent to ${u.customer}` : ''}
    <div class="actions row"><button class="btn sm" type="button" data-fleet-switch="${u.serial}">Open it as a fleet ticket</button></div>
    <div class="form-note">Fleet tickets keep the machine's history and costs on the machine.</div>`;
}

/** Set a segmented control's value from code (the buttons and the hidden input). */
function setToggle(form, field, value) {
  const group = form.querySelector(`.toggle[data-toggle="${field}"]`);
  const input = form.querySelector(`input[name="${field}"]`);
  if (input) input.value = value;
  if (group) group.querySelectorAll('.tg').forEach((b) => b.classList.toggle('on', b.dataset.val === value));
}

/** The same-rig-same-day warning, live as the driver picks (§4). Warns, never blocks. */
function updateRigHint(form) {
  const hint = form.querySelector('[data-hint="rig"]');
  if (!hint) return;
  const clash = rigClash({
    dispatch: dispatchRows(), warnings: dispatchWarnings(),
    rig: form.querySelector('[name=rig]').value,
    date: form.querySelector('[name=date]').value,
    excludeId: form.dataset.id,
  });
  hint.hidden = !clash;
  hint.textContent = clash
    ? `${clash.rig} already has a run on ${fmtDateFull(clash.date)}. That may be the plan — you can still claim it.`
    : '';
}

async function copyText(text, el) {
  try {
    if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
    else throw new Error('no clipboard');
    if (el) { el.classList.add('copied'); setTimeout(() => el.classList.remove('copied'), 1200); }
  } catch (_) {
    // No clipboard (http, old browser): select it so a long-press can copy.
    if (el && window.getSelection) {
      const r = document.createRange();
      r.selectNodeContents(el);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
    }
  }
}

// Delegated events — the view is re-rendered wholesale, so nothing binds directly.
/* ====================================== documents: upload (S2) ============ */

/**
 * Longest edge a photo is allowed to keep, and the JPEG quality it keeps it at.
 *
 * A phone camera hands over 8-12 MB; 1600px at q0.7 lands around 200-400 KB.
 * That is the difference between a tech attaching the photo and a tech giving
 * up on one bar of LTE — and 1600px is still more than enough to read a serial
 * plate or see a cracked squeegee.
 */
const MAX_EDGE = 1600;
const JPEG_QUALITY = 0.7;
const THUMB_EDGE = 160;

/**
 * Decode a picked image with its EXIF rotation already applied.
 *
 * A phone shoots portrait by writing landscape pixels plus an orientation tag.
 * Draw those pixels to a canvas naively and the photo comes out on its side —
 * which is exactly what would happen to every single photo a tech takes. So:
 * `createImageBitmap(file, {imageOrientation:'from-image'})` where it exists,
 * then a plain createImageBitmap, then an <img> (modern Safari applies EXIF to
 * an <img> by default). Three doors because this one bug would be invisible in
 * every desktop test and wrong on every phone.
 */
async function decodeImage(file) {
  if (typeof createImageBitmap === 'function') {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (_) { /* older engines reject the options bag */ }
    try { return await createImageBitmap(file); } catch (_) { /* fall through to <img> */ }
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Couldn't read that image.")); };
    img.src = url;
  });
}

/** Draw `src` into a fresh canvas scaled to fit `edge`. -> canvas */
function fitToCanvas(src, edge) {
  const w0 = src.width || src.naturalWidth;
  const h0 = src.height || src.naturalHeight;
  const scale = Math.min(1, edge / Math.max(w0, h0));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(w0 * scale));
  canvas.height = Math.max(1, Math.round(h0 * scale));
  canvas.getContext('2d').drawImage(src, 0, 0, canvas.width, canvas.height);
  return canvas;
}

const toBlob = (canvas, type, q) => new Promise((res) => canvas.toBlob(res, type, q));

/**
 * Turn a picked file into the bytes we will actually send.
 *
 * PDFs pass through UNTOUCHED — no canvas, no re-encode, no "conversion". A
 * scan-to-PDF from the Files app is already the document; anything we did to it
 * could only lose text. Images are resized and re-encoded as JPEG (a PNG
 * screenshot of a parts diagram is several MB for no gain), and get a
 * thumbnail so the row shows the photo the tech just took.
 *
 * -> { blob, mime, name, thumb, sizeText }
 */
async function prepareFile(file, source, record) {
  const type = String(file.type || '').split(';')[0].trim().toLowerCase();

  if (type === 'application/pdf') {
    return {
      blob: file, mime: 'application/pdf', thumb: null,
      name: sanitizeName(file.name, 'document.pdf'),
      sizeText: humanSize(file.size),
    };
  }
  if (!isImageMime(type) && !/^image\//.test(type)) {
    throw new Error('PDF or photo only');
  }

  const src = await decodeImage(file);
  const blob = await toBlob(fitToCanvas(src, MAX_EDGE), 'image/jpeg', JPEG_QUALITY);
  if (!blob) throw new Error("Couldn't read that image.");
  const thumb = fitToCanvas(src, THUMB_EDGE).toDataURL('image/jpeg', 0.6);
  if (src.close) src.close();

  // The camera gives every photo the same useless name; a picked file keeps its
  // own, retyped because a PNG that came out as JPEG is no longer a .png.
  const name = source === 'camera'
    ? cameraName(record, 'image/jpeg')
    : sanitizeName(retypeName(file.name || 'photo.jpg', 'image/jpeg'), 'photo.jpg');

  return { blob, mime: 'image/jpeg', name, thumb, sizeText: humanSize(blob.size) };
}

const humanSize = (n) => (typeof n === 'number' && isFinite(n) ? humanBytes(n) : '');

/**
 * Send one upload: bytes first, then the event that points at them.
 *
 * The two calls are deliberately in this order and deliberately not atomic. If
 * the event fails after the bytes landed, the document is still in the store
 * WITH its record binding in `docmeta`, and the engine sweeps unfiled crew docs
 * on its next run — so the worst case is a delay, never a lost photo. That is
 * why the binding is a header on the upload and not only a field on the event.
 */
function startUpload(p, kind) {
  const up = {
    localId: `u${++uploadSeq}`,
    record: p.record,
    kind,
    name: p.name, mime: p.mime, blob: p.blob, thumb: p.thumb,
    label: '', icon: '', state: 'sending', error: null,
  };
  // The row has to draw before the first byte moves, so decorate it now.
  Object.assign(up, { label: kindLabel(up.kind), icon: docIcon(up.kind) });
  uploads.set(up.localId, up);
  sendUpload(up);
}

async function sendUpload(up) {
  up.state = 'sending';
  up.error = null;
  render();
  try {
    const stored = await uploadDoc(ctx(), {
      blob: up.blob, mime: up.mime, name: up.name, record: up.record, kind: up.kind,
    });
    const event = await postEvent(ctx(), 'doc_attach', null, {
      record: up.record, doc_id: stored.id, kind: up.kind, name: up.name,
    });
    if (up.thumb) thumbs.set(stored.id, up.thumb);
    state.pending.push(event);
    uploads.delete(up.localId);
    ui.msg = { tone: 'doc', text: 'Filing at the next run.' };
  } catch (err) {
    // The blob stays in memory, so the retry costs the tech one tap and no
    // second trip to the machine.
    up.state = 'failed';
    up.error = err && err.message ? err.message : "Didn't send";
  }
  render();
}

/** D75: fold / unfold one work order in the Parts tracker (this page load only). */
function toggleTrackerGroup(id) {
  if (!id) return;
  if (ui.trackerOpen.has(id)) ui.trackerOpen.delete(id); else ui.trackerOpen.add(id);
  render();
}
// The tracker's fold headers are role=button divs (they hold the PO link), so
// they take Enter / Space the way a real button would.
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Enter' && ev.key !== ' ') return;
  const trk = ev.target && ev.target.closest && ev.target.closest('[data-tracker-wo]');
  if (!trk || ev.target.closest('a')) return;
  ev.preventDefault();
  toggleTrackerGroup(trk.dataset.trackerWo);
});

document.addEventListener('click', async (ev) => {
  // A74: dismiss one of my rejected-tap notices.
  const rejBtn = ev.target.closest('[data-rej-dismiss]');
  if (rejBtn) { rejDismiss(rejBtn.dataset.rejDismiss); render(); return; }
  // D115: "Try again" on the Customers views.
  if (ev.target.closest('[data-cu-reload]')) { startCustomers(true); custCards.clear(); render(); return; }
  // D128: a machine picked from the lookup joins the recent list; the link itself navigates.
  const cuUnit = ev.target.closest('[data-cu-unit]');
  if (cuUnit) rememberUnit(cuUnit.dataset.cuUnit);
  // D83: the quote composer handles its own taps (data-qc); nothing else uses the attribute.
  const qcEl = ev.target.closest('[data-qc]');
  if (qcEl && onComposerClick(qcEl)) return;
  // D137: Send and close on the Out of territory sheet.
  const otEl = ev.target.closest('[data-ot]');
  if (otEl) { if (!otEl.disabled && otEl.dataset.ot === 'send') sendDecline(); return; }
  // D142: Revise <Qn> on the lead; Quote again opens an empty composer, never a revision left in memory.
  const revEl = ev.target.closest('[data-quote-revise]');
  if (revEl) { if (!revEl.disabled) startRevise(revEl.dataset.lead, revEl.dataset.quoteRevise); return; }
  const freshEl = ev.target.closest('[data-quote-fresh]');
  if (freshEl) { const dq = quoteDrafts.get(freshEl.dataset.quoteFresh); if (dq && dq.revises) quoteDrafts.delete(freshEl.dataset.quoteFresh); }
  // Segmented control: set the hidden input, then re-evaluate the form's
  // conditional blocks. No re-render — the typed-in fields must survive.
  const tg = ev.target.closest('.toggle .tg');
  if (tg) {
    const form = tg.closest('form');
    setToggle(form, tg.closest('.toggle').dataset.toggle, tg.dataset.val);
    applyConditionals(form);
    if (form.dataset.action === 'dispatch_claim') updateRigHint(form);
    return;
  }

  /* ---- the inspection sheet, on the work order (D67 · D69) ---- */
  // The 📋 card folds and unfolds; a PENDING sheet starts open, a settled one folded.
  const scard = ev.target.closest('[data-sheet-card]');
  if (scard) {
    const arg = woArg();
    if (arg == null) return;
    const c = woCtx(arg);
    if (c.sheet) ui.sheetCard.set(c.key, !sheetExpanded(c));
    render();
    return;
  }
  // A row's segmented control. Tapping the lit answer again clears it. A flag
  // opens the row's note — that note is what goes on the work order.
  const iseg = ev.target.closest('[data-iseg]');
  if (iseg) {
    if (iseg.disabled) return;
    const id = iseg.dataset.iseg;
    const val = iseg.dataset.val;
    editSheet((l, sh) => {
      const items = new Map(sh.items);
      const cur = items.get(id) || { result: null, note: null };
      const result = cur.result === val ? null : val;
      items.set(id, { ...cur, result });
      l.edits.items = items;
      if (isFlag(result)) l.notes.add(id);
    }, ['items']);
    return;
  }
  // D126: a flagged row's Damage? — saves with the row (the items section).
  const idmg = ev.target.closest('[data-idmg]');
  if (idmg) {
    if (idmg.disabled) return;
    const id = idmg.dataset.idmg;
    editSheet((l, sh) => {
      const items = new Map(sh.items);
      const cur = items.get(id) || { result: null, note: null };
      items.set(id, { ...cur, damage: !(cur.damage === true) });
      l.edits.items = items;
    }, ['items']);
    return;
  }
  const inote = ev.target.closest('[data-inote]');
  if (inote) {
    const arg = woArg();
    if (arg == null) return;
    localFor(woCtx(arg).key).notes.add(inote.dataset.inote);
    render();
    const input = document.querySelector(`[data-ifield="note:${CSS.escape(inote.dataset.inote)}"]`);
    if (input && input.focus) input.focus();
    return;
  }
  const irot = ev.target.closest('[data-irot]');
  if (irot) {
    if (irot.disabled) return;
    const want = irot.dataset.irot === 'true';
    editSheet((l, sh) => {
      l.edits.readings = { ...sh.readings, brushes_rotated: sh.readings.brushes_rotated === want ? null : want };
    }, ['readings']);
    return;
  }
  // D74: scrub head — tap the lit one again to unset; the pad "needs" are independent on/off taps.
  const ihead = ev.target.closest('[data-ihead]');
  if (ihead) {
    if (ihead.disabled) return;
    const want = ihead.dataset.ihead;
    editSheet((l, sh) => {
      l.edits.readings = { ...sh.readings, head_type: sh.readings.head_type === want ? null : want };
    }, ['readings']);
    return;
  }
  const ipad = ev.target.closest('[data-ipad]');
  if (ipad) {
    if (ipad.disabled) return;
    const k = ipad.dataset.ipad;
    editSheet((l, sh) => {
      l.edits.readings = { ...sh.readings, [k]: sh.readings[k] === true ? null : true };
    }, ['readings']);
    return;
  }
  const iretry = ev.target.closest('[data-insp-retry]');
  if (iretry) { flushSheet(iretry.dataset.inspRetry); return; }
  // Open one of the schema-3 sheets. `data-serial` pre-fills a run from a
  // released unit; `data-id` names the ticket or dispatch row it belongs to.
  const sheet = ev.target.closest('[data-sheet]');
  if (sheet) {
    const kind = sheet.dataset.sheet;
    const id = sheet.dataset.id || null;
    // D69: "+ part" on a flagged row opens + Add parts with the row's label as
    // the description. The same button again closes it; another row's reopens it.
    const desc = sheet.dataset.desc || null;
    const curDesc = ui.form && ui.form.arg && ui.form.arg.desc ? ui.form.arg.desc : null;
    if (sheetOpen(kind, id) && desc === curDesc) { closeSheet(); return; }
    ui.form = { kind, id, arg: desc ? { desc } : null };
    if (kind === 'add-run' && sheet.dataset.serial) {
      const u = unitBySerial(sheet.dataset.serial);
      const hold = u && sheet.dataset.hold
        ? holdsOf(u).find((h) => h.id === sheet.dataset.hold) || null : null;
      if (u) ui.form.arg = runPrefillForUnit(u, hold);
    }
    ui.msg = null;
    render();
    // Opened from the sheet, the parts form draws down in Parts — take the thumb there.
    if (desc) {
      const f = document.querySelector('form[data-verb="ADD-PARTS"]');
      if (f && f.scrollIntoView) f.scrollIntoView({ block: 'center' });
    }
    return;
  }
  if (ev.target.closest('[data-sheet-close]')) { pendingPick = null; closeSheet(); return; }

  // A stage tap asks for an optional note before it proposes anything (§3.3).
  const stg = ev.target.closest('[data-stage]');
  if (stg && !stg.disabled) {
    const ticket = decodeURIComponent(window.location.hash.split('/').pop());
    openStageSheet({ kind: 'stage', id: ticket, arg: stg.dataset.stage });   // D119: fresh board first
    return;
  }

  // "Add a pick-up" / "Add a return delivery" from a ticket.
  const mv = ev.target.closest('[data-move]');
  if (mv) {
    ui.form = { kind: 'move', id: mv.dataset.id, arg: mv.dataset.move };
    ui.msg = null;
    render();
    return;
  }

  // A lead stage tap: same shape as a ticket's, but the sheet it opens depends
  // on the stage (a demo needs a day and a machine — see stageNeeds).
  const lstg = ev.target.closest('[data-lead-stage]');
  if (lstg && !lstg.disabled) {
    const lead = decodeURIComponent(window.location.hash.split('/').pop());
    openStageSheet({ kind: 'lead-stage', id: lead, arg: lstg.dataset.leadStage });   // D119: fresh board first
    return;
  }

  // D88: a parts stage tap opens the stage sheet — with the money gate inline when it applies.
  const pstg = ev.target.closest('[data-parts-stage]');
  if (pstg && !pstg.disabled) {
    const order = decodeURIComponent(window.location.hash.split('/').pop());
    openStageSheet({ kind: 'parts-stage', id: order, arg: pstg.dataset.partsStage });   // D119: fresh board first
    return;
  }
  if (ev.target.closest('[data-parts-closed-toggle]')) { ui.showClosedParts = !ui.showClosedParts; render(); return; }
  { const pw = ev.target.closest('[data-parts-stat-win]'); if (pw) { const w = pw.getAttribute('data-parts-stat-win'); if (P_STAT_WINDOWS.includes(w)) { ui.partsStatWin = w; try { localStorage.setItem(PARTS_STAT_KEY, w); } catch (_) { /* storage blocked */ } render(); } return; } }

  // D102: fold / unfold a kanban column. render() rewrites the board, which
  // would snap a phone's sideways scroll back to the first column — keep it.
  const fold = ev.target.closest('[data-kan-fold]');
  if (fold) {
    const key = fold.dataset.kanFold;
    if (ui.kanFolded.has(key)) ui.kanFolded.delete(key); else ui.kanFolded.add(key);
    rememberKanFolds();
    const strip = fold.closest('.kanban');
    const left = strip ? strip.scrollLeft : 0;
    render();
    const again = $('.kanban');
    if (again && left) again.scrollLeft = left;
    return;
  }
  if (ev.target.closest('[data-done-toggle]')) { ui.showDone = !ui.showDone; render(); return; }
  // D65: the Parts strip. Remembered for the session, not the device.
  if (ev.target.closest('[data-parts-toggle]')) {
    ui.showParts = !ui.showParts;
    try { sessionStorage.setItem(PARTS_OPEN_KEY, ui.showParts ? '1' : '0'); } catch (_) { /* storage blocked */ }
    render();
    return;
  }
  if (ev.target.closest('[data-parts-delivered-toggle]')) { ui.showPartsDelivered = !ui.showPartsDelivered; render(); return; }
  // D75: the Parts tracker, and each work order's fold inside it. A tap on the
  // PO link in a fold header is the link's — let it navigate, don't toggle.
  if (ev.target.closest('[data-tracker-toggle]')) {
    ui.showTracker = !ui.showTracker;
    try { sessionStorage.setItem(TRACKER_OPEN_KEY, ui.showTracker ? '1' : '0'); } catch (_) { /* storage blocked */ }
    render();
    return;
  }
  const trk = ev.target.closest('[data-tracker-wo]');
  if (trk && !ev.target.closest('a')) { toggleTrackerGroup(trk.dataset.trackerWo); return; }
  // D78: the Activity tape. Remembered for the session, like the two above.
  if (ev.target.closest('[data-activity-toggle]')) {
    ui.showActivity = !ui.showActivity;
    try { sessionStorage.setItem(ACTIVITY_OPEN_KEY, ui.showActivity ? '1' : '0'); } catch (_) { /* storage blocked */ }
    render();
    return;
  }

  // D126 💥 Damage on a form (part line, + Log hours): in place — typed fields survive.
  const dtg = ev.target.closest('[data-dmg-toggle]');
  if (dtg) {
    const on = !dtg.classList.contains('on');
    dtg.classList.toggle('on', on);
    dtg.setAttribute('aria-pressed', on ? 'true' : 'false');
    const input = dtg.nextElementSibling;
    if (input && input.tagName === 'INPUT') input.value = on ? '1' : '';
    return;
  }
  // D68 Order · Stock, per line. In place, like "+ line" — typed fields survive.
  const src = ev.target.closest('[data-wo-src]');
  if (src) {
    const row = src.closest('.wo-line');
    const form = src.closest('form');
    const input = row && row.querySelector('[name=p_src]');
    if (input) input.value = src.dataset.woSrc;
    if (row) row.querySelectorAll('[data-wo-src]').forEach((b) => b.classList.toggle('on', b === src));
    const note = form && form.querySelector('[data-stock-note]');
    if (note) note.hidden = ![...form.querySelectorAll('[name=p_src]')].some((i) => i.value === 'SHOP-STOCK');
    return;
  }
  // D127: the Shop stock fold — remembered per session, like the tracker.
  if (ev.target.closest('[data-stock-toggle]')) {
    ui.showStock = !ui.showStock;
    try { sessionStorage.setItem(STOCK_OPEN_KEY, ui.showStock ? '1' : '0'); } catch (_) { /* storage blocked */ }
    render();
    return;
  }
  // D127 "+ line" on a stock-order sheet: in place, never a render().
  const addStock = ev.target.closest('[data-stock-addline]');
  if (addStock) {
    const wrap = addStock.closest('form') && addStock.closest('form').querySelector('.k-lines');
    if (!wrap) return;
    if (wrap.querySelectorAll('.k-line').length >= K_MAX_LINES) {
      addStock.disabled = true;
      addStock.textContent = `${K_MAX_LINES} lines max — add more after the next run`;
      return;
    }
    wrap.insertAdjacentHTML('beforeend', stockLineRow());
    const added = wrap.querySelectorAll('.k-line');
    const input = added[added.length - 1] && added[added.length - 1].querySelector('[name=p_num]');
    if (input) input.focus();
    return;
  }
  // D65 "+ line": appended in place — a render() would wipe what's been typed.
  const addLine = ev.target.closest('[data-wo-addline]');
  if (addLine) {
    const form = addLine.closest('form');
    const wrap = form && form.querySelector('.wo-lines');
    if (!wrap) return;
    const rows = wrap.querySelectorAll('.wo-line');
    if (rows.length >= MAX_LINES) {
      addLine.disabled = true;
      addLine.textContent = `${MAX_LINES} lines max — add more after the next run`;
      return;
    }
    // A new line takes the make of the line above it: one machine, one make, usually.
    const last = rows[rows.length - 1];
    const mfr = (last && last.querySelector('[name=p_mfr]') && last.querySelector('[name=p_mfr]').value) || wrap.dataset.mfr;
    wrap.insertAdjacentHTML('beforeend', partLineRow(mfr));
    const added = wrap.querySelectorAll('.wo-line');
    const input = added[added.length - 1] && added[added.length - 1].querySelector('[name=p_num]');
    if (input) input.focus();
    return;
  }
  // D65 hours stepper: quarter hours, clamped to 0–40 (D71, D154). In place, no render.
  const step = ev.target.closest('[data-hours-step]');
  if (step) {
    const input = step.closest('form') && step.closest('form').querySelector(`[name="${step.dataset.for || 'hours'}"]`);
    if (!input) return;
    const cur = Number(input.value) || 0;
    // D71: each of the two steppers can sit at 0 ("none of this kind").
    const next = Math.min(HOURS_MAX, Math.max(0, Math.round((cur + Number(step.dataset.hoursStep) * HOURS_STEP) * 4) / 4));
    input.value = String(next);
    updateHoursGate(step.closest('form'));   // D134: a stage / Done sheet's button follows its hours
    return;
  }
  if (ev.target.closest('[data-completed-toggle]')) { ui.showCompleted = !ui.showCompleted; render(); return; }
  if (ev.target.closest('[data-dormant-toggle]')) { ui.showDormant = !ui.showDormant; render(); return; }
  if (ev.target.closest('[data-history-all]')) { ui.historyExpanded = true; render(); return; }
  const fleetSwitch = ev.target.closest('[data-fleet-switch]');
  if (fleetSwitch) {
    // D70: flip the form to Ours (fleet) on that unit; issue, priority, location and moves stay.
    const form = fleetSwitch.closest('form');
    setToggle(form, 'machine_owner', 'WSS');
    const sel = form.querySelector('select[name=serial]');
    if (sel) sel.value = fleetSwitch.dataset.fleetSwitch;
    applyConditionals(form);
    return;
  }
  if (ev.target.closest('[data-closed-toggle]')) { ui.showClosedLeads = !ui.showClosedLeads; render(); return; }
  if (ev.target.closest('[data-bb-toggle]')) { ui.showBackburner = !ui.showBackburner; render(); return; }   // D143
  if (ev.target.closest('[data-bb-open]')) {   // D143 BB12e: the scoreboard row opens the strip
    ui.showBackburner = true;
    render();
    const h = $('#bb-strip');
    if (h && h.scrollIntoView) h.scrollIntoView({ block: 'start' });
    return;
  }
  const bbChip = ev.target.closest('[data-bb-chip]');
  if (bbChip) {   // D143 BB12a: a quick date fills the picker; nothing is sent
    const input = bbChip.closest('form') && bbChip.closest('form').querySelector('[name=until]');
    if (input) input.value = bbChip.dataset.bbChip;
    return;
  }
  if (ev.target.closest('[data-score-toggle]')) { ui.showScore = !scoreOpen(); render(); return; }
  if (ev.target.closest('[data-insights-toggle]')) { ui.showInsights = !ui.showInsights; render(); return; }

  // The Leads chips, and the scoreboard's stale row, which is one of them.
  const lchip = ev.target.closest('[data-lead-filter]');
  if (lchip) {
    ui.leadFilter = lchip.dataset.leadFilter;
    try { localStorage.setItem(LEAD_FILTER_KEY, ui.leadFilter); } catch (_) { /* storage blocked */ }
    if (!window.location.hash.startsWith('#/leads')) { window.location.hash = '#/leads'; return; }
    render();
    return;
  }

  const fchip = ev.target.closest('[data-filter]');
  if (fchip) {
    ui.ticketFilter = fchip.dataset.filter;
    try { localStorage.setItem(FILTER_KEY, ui.ticketFilter); } catch (_) { /* storage blocked */ }
    render();
    return;
  }

  // D79: the pipeline's orders chip — to the landing, 📦 Parts tracker open.
  if (ev.target.closest('[data-orders-jump]')) {
    ui.showTracker = true;
    try { sessionStorage.setItem(TRACKER_OPEN_KEY, '1'); } catch (_) { /* storage blocked */ }
    const go = () => {
      const el = document.querySelector('section[aria-label="Parts tracker"]');
      if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    if ((window.location.hash || '#/') === '#/') { render(); go(); }
    else {
      window.addEventListener('hashchange', () => setTimeout(go, 0), { once: true });
      window.location.hash = '#/';
    }
    return;
  }
  // A pipeline row scrolls the kanban to its column. It never changes the chip
  // — the widget is a way to read the board, not a way to re-filter it.
  const pipe = ev.target.closest('[data-pipe]');
  if (pipe) {
    const col = document.getElementById(`kan-${pipe.dataset.pipe}`);
    if (col && col.scrollIntoView) col.scrollIntoView({ behavior: 'smooth', inline: 'start', block: 'nearest' });
    return;
  }

  // A document opens in a NEW TAB, straight from the Worker (schema 6).
  //
  // Not an iframe: iOS renders a PDF badly in one. Not fetch-then-blob: the
  // window.open would land after an await and be popup-blocked, and the whole
  // file would come through this page's memory to no purpose. The token rides
  // in `?t=` because a new tab cannot send an Authorization header. The OS
  // viewer is the viewer — we do not have one and are not building one.
  /* ---- map (D52) ---- */

  // List | Map. The route carries it so a run report can link to the map, and
  // localStorage carries it so the choice survives the next visit.
  const dv = ev.target.closest('[data-dview]');
  if (dv) {
    const v = dv.dataset.dview === 'map' ? 'map' : 'list';
    ui.dispatchView = v;
    try { localStorage.setItem(DISPATCH_VIEW_KEY, v); } catch (_) { /* ignore */ }
    ui.mapSheet = null;
    // replace(), not assign(): flipping the segmented control is not a place in
    // history a Back tap should have to walk through.
    window.location.replace(v === 'map' ? '#/dispatch/map' : '#/dispatch');
    render();
    return;
  }

  const mk = ev.target.closest('[data-mapkind]');
  if (mk) {
    const k = mk.dataset.mapkind;
    if (ui.mapKinds.has(k)) ui.mapKinds.delete(k); else ui.mapKinds.add(k);
    if (!ui.mapKinds.size) ui.mapKinds = new Set(MAP_KINDS);   // a blank map reads as a broken one
    // A kind switched off has no stages to show.
    if (!ui.mapKinds.has(k) && ui.mapStageOpen === k) ui.mapStageOpen = null;
    rememberMapKinds();
    afterMapFilter();
    return;
  }

  // D107: the ▾ unfolds one kind's stage row (and switches the kind on — a
  // stage filter on an invisible kind is a question with no answer).
  const so = ev.target.closest('[data-mapstage-open]');
  if (so) {
    const k = so.dataset.mapstageOpen;
    ui.mapStageOpen = ui.mapStageOpen === k ? null : k;
    if (ui.mapStageOpen && !ui.mapKinds.has(k)) { ui.mapKinds.add(k); rememberMapKinds(); }
    render();
    return;
  }
  const sa = ev.target.closest('[data-mapstage-all]');
  if (sa) {
    ui.mapStages[sa.dataset.mapstageAll] = null;
    rememberMapStages();
    afterMapFilter();
    return;
  }
  const ms = ev.target.closest('[data-mapstage]');
  if (ms) {
    const [k, st] = String(ms.dataset.mapstage).split(':');
    ui.mapStages[k] = toggleStage(ui.mapStages[k], k, st);
    rememberMapStages();
    afterMapFilter();
    return;
  }

  const pin = ev.target.closest('[data-stack]');
  if (pin) {
    const key = pin.dataset.stack;
    if (ui.mapPlan) { toggleStop(key); return; }
    ui.mapSheet = ui.mapSheet === key ? null : key;
    render();
    return;
  }

  const mb = ev.target.closest('[data-map]');
  if (mb) {
    const what = mb.dataset.map;
    if (what === 'home' || what === 'fit') {
      // Move the live viewBox rather than re-rendering: same reason the
      // gestures do, and it keeps the reset instant on a phone.
      const next = what === 'home' ? mapHome : mapOuter;
      if (next && mapApply) mapApply(next);
      else if (next) { mapView = next; render(); }
      return;
    }
    if (what === 'plan') {
      ui.mapPlan = !ui.mapPlan;
      ui.mapSheet = null;
      if (!ui.mapPlan) ui.mapStops = [];
      render();
      return;
    }
    if (what === 'clear') { ui.mapStops = []; render(); return; }
    if (what === 'add' || what === 'drop') { toggleStop(mb.dataset.key); return; }
    if (what === 'close') { ui.mapSheet = null; render(); return; }
    return;
  }

  // 📷 / 📎 — the buttons click the hidden inputs. Nothing else happens here;
  // the work starts when the OS hands a file back (the 'change' listener).
  const pick = ev.target.closest('[data-doc-pick]');
  if (pick) {
    const input = pick.parentNode.querySelector(`[data-doc-input="${pick.dataset.docPick}"]`);
    if (input) input.click();
    return;
  }

  // The kind sheet's three buttons: one tap, then it goes.
  const kindBtn = ev.target.closest('[data-doc-kind]');
  if (kindBtn && pendingPick) {
    const p = pendingPick;
    pendingPick = null;
    ui.form = null;
    startUpload(p, resolveKind(kindBtn.dataset.docKind, p.mime));
    return;
  }

  // "Didn't send — tap to retry". Same blob, no second trip to the machine.
  const retry = ev.target.closest('[data-doc-retry]');
  if (retry) {
    const up = uploads.get(retry.dataset.docRetry);
    if (up && up.state !== 'sending') sendUpload(up);
    return;
  }

  // A pending row is not a document yet — there is nothing to open.
  if (ev.target.closest('[data-doc-pending]')) {
    ui.msg = { tone: 'bad', text: 'Filing on the next run — it opens once the engine has it.' };
    render();
    return;
  }

  // D77: ✕ on a crew upload — arm the confirm (the same ✕ again folds it).
  const dx = ev.target.closest('[data-doc-detach]');
  if (dx) {
    const key = `${dx.dataset.record}:${dx.dataset.docDetach}`;
    if (sheetOpen('doc-detach', key)) { closeSheet(); return; }
    ui.form = { kind: 'doc-detach', id: key, arg: null };
    ui.msg = null;
    render();
    return;
  }
  // Remove: a proposal like every other write. The row goes ⏳ removing, and
  // the pending list above gets the ordinary Undo.
  const dgo = ev.target.closest('[data-doc-detach-go]');
  if (dgo) {
    dgo.disabled = true;
    try {
      const stored = await postEvent(ctx(), 'doc_detach', null, { record: dgo.dataset.record, doc_id: dgo.dataset.docDetachGo });
      state.pending.push(stored);
      ui.form = null;
      ui.msg = { tone: 'ok', text: 'Comes off at the next run. The file stays in the office archive.' };
    } catch (err) {
      ui.form = null;
      ui.msg = { tone: 'bad', text: err.message };
    }
    render();
    return;
  }

  const docBtn = ev.target.closest('[data-doc]');
  if (docBtn) {
    const c = ctx();
    if (mockVariant(c.url, c.apiBase)) {
      ui.msg = { tone: 'bad', text: 'Mock mode — documents live on the Worker.' };
      render();
      return;
    }
    const href = docUrl(c.apiBase, docBtn.dataset.doc, c.token);
    if (!href) {
      ui.msg = { tone: 'bad', text: 'No link for that document — check your token.' };
      render();
      return;
    }
    window.open(href, '_blank', 'noopener');
    return;
  }

  // Addresses copy, they do not navigate. No map links (§4).
  const addr = ev.target.closest('[data-copy]');
  if (addr) { copyText(addr.dataset.copy, addr); return; }

  // Undo: take back your own still-pending tap (D46). Unlike every other button
  // here this is NOT a proposal — the event never reaches the engine at all.
  const undo = ev.target.closest('[data-undo]');
  if (undo) {
    undo.disabled = true;
    const id = undo.dataset.undo;
    const undone = state.pending.find((e) => e.id === id);
    try {
      await deleteEvent(ctx(), id);
      // D67c / D69: taking back a NEW work order's OPEN takes back the whole
      // work order. Nothing typed into its sheet may linger, and the saves /
      // parts / hours / Done sent against its serial would now find no OPEN
      // work order — take mine back with it rather than leave them to be
      // refused by the engine (or, worse, land on a later one).
      if (undone && undone.action === 'work_order' && pl(undone).action === 'OPEN'
        && !mineOnly(pendingOpenFor(state.pending, undone.serial)).some((e) => e.id !== id)
        && !(unitBySerial(undone.serial) || {}).work_order) {
        sheetLocal.delete(`new:${undone.serial}`);
        for (const e of mineOnly(woPendingBySerial(state.pending, undone.serial))) {
          try {
            await deleteEvent(ctx(), e.id);
            state.pending = state.pending.filter((x) => x.id !== e.id);
          } catch (_) { /* drained or offline — the engine refuses it harmlessly */ }
        }
      }
      // Drop it locally so the badge goes at once, then re-read /api/data so
      // what is on screen is the server's list and not our guess at it.
      state.pending = state.pending.filter((e) => e.id !== id);
      ui.form = null;
      ui.msg = { tone: 'ok', text: 'Taken back. It never reaches the engine.' };
      render();
      await refresh();
    } catch (err) {
      ui.form = null;
      if (err.status === 404) {
        // It drained between the tap and the confirm. Saying "already applied"
        // is the honest reading, and a new tap is the only way to change it.
        state.pending = state.pending.filter((e) => e.id !== id);
        ui.msg = { tone: 'bad', text: 'Already applied — change it with a new tap.' };
        render();
        await refresh();
      } else {
        ui.msg = { tone: 'bad', text: err.status === 403 ? 'Not yours to undo.' : err.message };
        render();
      }
    }
    return;
  }

  // Cancel a manual run: two taps, then a proposal like any other write.
  const cancel = ev.target.closest('[data-cancel]');
  if (cancel) {
    if (!cancel.dataset.armed) {
      cancel.dataset.armed = '1';
      cancel.textContent = 'Confirm cancel';
      return;
    }
    cancel.disabled = true;
    try {
      const stored = await postEvent(ctx(), 'dispatch_cancel', null, { dispatch_id: cancel.dataset.cancel });
      state.pending.push(stored);
      ui.form = null;
      ui.msg = { tone: 'ok', text: 'The run comes off the board at the next run.' };
    } catch (err) {
      ui.msg = { tone: 'bad', text: err.message };
    }
    render();
    return;
  }

  // Reserve form quick-set: "1 day" = end == start; "5 business days" = start + 5bd.
  const quick = ev.target.closest('[data-quick]');
  if (quick) {
    const form = quick.closest('form.write');
    const start = form.querySelector('[name=start]').value || todayCentral();
    form.querySelector('[name=end]').value = quick.dataset.quick === '1' ? start : addBusinessDays(start, 5);
    updateWindowHint(form);
    return;
  }
  // Per-hold release: two taps (gloves), then a proposal like any other write.
  const rel = ev.target.closest('[data-release]');
  if (rel) {
    if (!rel.dataset.armed) { rel.dataset.armed = '1'; rel.textContent = 'Confirm release'; rel.classList.remove('ghost'); return; }
    rel.disabled = true;
    const serial = decodeURIComponent(window.location.hash.split('/').pop());
    try {
      const stored = await postEvent(ctx(), 'release', serial, { hold_id: rel.dataset.release });
      state.pending.push(stored);
      render();
    } catch (err) {
      rel.disabled = false; rel.dataset.armed = ''; rel.textContent = 'Release'; rel.classList.add('ghost');
      const msg = $('#write-msg'); if (msg) msg.innerHTML = html`<div class="alert">⚠️ ${err.message}</div>`;
    }
    return;
  }
  const openForm = ev.target.closest('[data-form]');
  if (openForm) {
    const serial = window.location.hash.split('/').pop();
    const u = unitBySerial(decodeURIComponent(serial));
    if (!u) return;
    const kind = openForm.dataset.form;
    // "Schedule delivery" is the same add-a-run sheet the Dispatch board uses,
    // pre-filled from the unit's placement (§4).
    const form = kind === 'reserve' ? reserveForm(u)
      : kind === 'dispatch' ? addRunForm(runPrefillForUnit(u, currentHold(u, todayCentral())))
      : kind === 'wo-open' ? woOpenForm(u)
      : readinessForm(u);
    $('#write-form').innerHTML = form;
    const el = $('#write-form form');
    if (el) applyConditionals(el);
    return;
  }
  if (ev.target.id === 'retry') refresh();
  if (ev.target.closest('[data-reload]')) window.location.reload();   // T-11
  if (ev.target.closest('#refresh')) {
    $('#refresh').classList.add('spin');
    refresh().finally(() => $('#refresh').classList.remove('spin'));
  }
});

document.addEventListener('input', (ev) => {
  // D83: a keystroke in the quote composer — kept in the draft, the field never redrawn.
  const qcIn = ev.target.closest && ev.target.closest('[data-qc-field],[data-qc-line],[data-qc-opt]');
  if (qcIn && onComposerInput(qcIn)) return;
  // D137: a keystroke on the Out of territory sheet — same rule.
  const otIn = ev.target.closest && ev.target.closest('[data-ot-field]');
  if (otIn && onDeclineInput(otIn)) return;
  // D67: a typed field on the inspection sheet — kept, and saved a moment later.
  const ifield = ev.target.closest && ev.target.closest('[data-ifield]');
  if (ifield) { onInspField(ifield, false); return; }
  // D62: typing in the Completed search redraws the list only — a full render()
  // would rebuild the input under the thumb and drop the keyboard.
  // D115: the Customers search — same rule, redraw the hits only.
  if (ev.target.id === 'cu-q') {
    ui.customerQuery = ev.target.value;
    const box = $('#cu-results');
    if (box) box.innerHTML = customerResults();
    return;
  }
  if (ev.target.id === 'completed-q') {
    ui.completedQuery = ev.target.value;
    const list = $('#completed-list');
    if (list) list.innerHTML = completedRows(serviceQueue(), ui.ticketFilter, serviceSummary());
    return;
  }
  const form = ev.target.closest('form.write');
  if (!form) return;
  if (ev.target.name === 'hours') updateHoursGate(form);   // D134
  if (form.dataset.action === 'reserve' && ['start', 'end'].includes(ev.target.name)) updateWindowHint(form);
  if (form.dataset.action === 'ticket_open') applyConditionals(form);
  if (form.dataset.action === 'dispatch_claim' && ['rig', 'date'].includes(ev.target.name)) updateRigHint(form);
});
/**
 * D134 — in place, no render: a gated sheet's button stays off until the hours
 * are a real reading. An ungated sheet is never disabled here.
 */
function updateHoursGate(form) {
  if (!form || !form.dataset.hoursGate) return;
  const btn = form.querySelector('button[type=submit]');
  const input = form.querySelector('[name=hours]');
  if (btn) btn.disabled = !!hoursFieldProblem(input ? input.value : '', true);
}
/** The stack keys currently drawable — used to drop stops a filter just hid. */
function stackKeysOnScreen() {
  const { pins } = collect(state.snapshot);
  return new Set(stack(filterPins(pins, ui.mapKinds, ui.mapStages)).map((st) => st.key));
}

/** After any map filter change: a filtered-out stop is not on the map any more, so it is not in the run. */
function afterMapFilter() {
  const keys = stackKeysOnScreen();
  ui.mapStops = ui.mapStops.filter((key) => keys.has(key));
  if (ui.mapSheet && !keys.has(ui.mapSheet)) ui.mapSheet = null;
  render();
}

/** Add or remove a stop, in tap order. Nine is Google's ceiling, not ours. */
function toggleStop(key) {
  if (!key) return;
  const at = ui.mapStops.indexOf(key);
  if (at >= 0) ui.mapStops.splice(at, 1);
  else if (ui.mapStops.length >= MAX_STOPS) {
    ui.msg = { tone: 'bad', text: `Nine stops is the most a directions link can carry.` };
  } else {
    ui.mapStops.push(key);
  }
  render();
}

/**
 * A file came back from the camera or the Files picker.
 *
 * The File is captured into module state IMMEDIATELY, before any render: the
 * next render() rewrites the view's innerHTML, which destroys the <input> and
 * its `.files` list with it. Read it late and it is gone.
 */
document.addEventListener('change', async (ev) => {
  // D67: a field on the inspection sheet was left (or a dropdown picked) — save now.
  const ifield = ev.target.closest && ev.target.closest('[data-ifield]');
  if (ifield) { onInspField(ifield, true); return; }
  // D52: "Back to the shop" reshapes the directions URL — the shop becomes the
  // destination and every stop moves into the waypoints.
  const back = ev.target.closest('input[data-map="back"]');
  if (back) { ui.mapBackToShop = !!back.checked; render(); return; }

  const input = ev.target.closest('[data-doc-input]');
  if (input) {
    const file = input.files && input.files[0];
    input.value = '';                        // so picking the same file twice fires again
    if (!file) return;
    const record = input.dataset.record;
    const source = input.dataset.docInput;
    try {
      const prepared = await prepareFile(file, source, record);
      if (isUnitRecord(record)) {
        // D131: a unit takes photos and nothing else — no "What is it?" sheet to ask.
        if (!isImageMime(prepared.mime)) throw new Error('Photos only on a unit — the website listing takes JPEG or PNG.');
        pendingPick = null;
        ui.form = null;
        ui.msg = null;
        startUpload({ record, source, ...prepared }, 'PHOTO');
        return;
      }
      pendingPick = { record, source, ...prepared };
      ui.form = { kind: 'doc-kind', id: record, arg: null };
      ui.msg = null;
    } catch (err) {
      pendingPick = null;
      ui.form = null;
      ui.msg = { tone: 'bad', text: err && err.message ? err.message : "Couldn't read that file." };
    }
    render();
    return;
  }
  const form = ev.target.closest('form.write');
  if (form && form.dataset.action === 'dispatch_claim' && ['rig', 'date'].includes(ev.target.name)) updateRigHint(form);
});

/**
 * Build the event body for a form. Returns { serial, payload } — `serial` rides
 * at the top level whenever the write concerns a unit, so the existing
 * pending-badge-by-serial logic keeps working (§6).
 */
function eventBody(action, form, fd) {
  const s = (k) => {
    const v = fd.get(k);
    return v == null ? '' : String(v).trim();
  };
  const orNull = (k) => s(k) || null;

  if (action === 'reserve') {
    return { serial: form.dataset.serial,
      payload: { customer: s('customer'), purpose: s('purpose'), start: s('start'), end: s('end') } };
  }
  if (action === 'readiness') {
    return { serial: form.dataset.serial, payload: { readiness: s('readiness'), note: s('note') } };
  }
  if (action === 'unit_listing') {
    // D131: {serial, listed, price?}. The price rides only when listing — unchecking keeps the vault's.
    const listed = !!fd.get('listed');
    const price = parseInt(s('price').replace(/[$,\s]/g, ''), 10);
    return { serial: form.dataset.serial,
      payload: { serial: form.dataset.serial, listed, ...(listed && Number.isInteger(price) ? { price } : {}) } };
  }
  if (action === 'ticket_open') {
    const wss = s('machine_owner') === 'WSS';
    const serial = wss ? orNull('serial') : null;
    const u = serial ? unitBySerial(serial) : null;
    return {
      serial,
      payload: {
        machine_owner: s('machine_owner'),
        serial,
        // Ours: name the machine from the snapshot so two techs describe it the
        // same way. Theirs: whatever they typed.
        equipment: wss ? (u ? `${u.brand || ''} ${u.model || ''}`.trim() : null) : (orNull('equipment')),
        // Pre-fill the customer from the unit when it's out; otherwise it's ours.
        customer: wss ? ((u && u.customer) || 'WSS') : s('customer'),
        issue: s('issue'),
        priority: s('priority'),
        site: orNull('site'),
        location: s('location'),
        intake_move: s('intake_move'),
        return_move: s('return_move'),
      },
    };
  }
  if (action === 'ticket_update') {
    // Only the keys being changed travel (§6). `data-mode` says which sheet it was.
    const payload = { ticket: form.dataset.id };
    for (const k of ['stage', 'note', 'assigned', 'scheduled', 'intake_move', 'return_move', 'vendor', 'vendor_ref', 'order_note']) {
      const v = s(k);
      if (v) payload[k] = v;
    }
    if (Number(s('hours') || 0) > 0) payload.hours = Number(s('hours'));   // D134: hours ride the move when filled in
    const t = ticketById(form.dataset.id);
    return { serial: t && t.serial ? t.serial : null, payload };
  }
  if (action === 'ticket_labor') {
    // D134 H1: one event per non-zero stepper, TRAVEL first — the work order's + Log hours.
    const t = ticketById(form.dataset.id);
    const payloads = ticketLaborPayloads({
      ticket: form.dataset.id, date: orNull('date'), who: s('who'), note: orNull('note'),
      travel: Number(s('travel') || 0), labor: Number(s('labor') || 0),
    });
    return { serial: t && t.serial ? t.serial : null, payload: payloads[0], payloads };
  }
  if (action === 'dispatch_add') {
    const serial = orNull('serial');
    return {
      serial,
      payload: {
        kind: s('kind'), serial, ticket: form.dataset.ticket || null,
        what: s('what'), customer: orNull('customer'), address: orNull('address'),
        date: orNull('date'), note: orNull('note'),
      },
    };
  }
  if (action === 'dispatch_claim') {
    const r = dispatchById(dispatchRows(), form.dataset.id);
    return { serial: r && r.serial ? r.serial : null,
      payload: { dispatch_id: form.dataset.id, rig: s('rig'), date: s('date'), driver: s('driver') } };
  }
  if (action === 'dispatch_done') {
    const r = dispatchById(dispatchRows(), form.dataset.id);
    const payload = { dispatch_id: form.dataset.id, note: orNull('note') };
    if (Number(s('hours') || 0) > 0) payload.hours = Number(s('hours'));   // D134
    return { serial: r && r.serial ? r.serial : null, payload };
  }

  /* --------------------------------------------------------- schema 5 ---- */

  if (action === 'lead_open') {
    // The machine is EITHER free text OR one of ours (§3.3). `machine_mode` is
    // a form-only control and never travels; whichever side it hides sends null,
    // so a serial typed and then switched away from can't ride along.
    const unit = s('machine_mode') === 'UNIT';
    const serial = unit ? orNull('serial') : null;
    const u = serial ? unitBySerial(serial) : null;
    return {
      serial,
      payload: {
        customer: s('customer'),
        contact: orNull('contact'),
        phone: orNull('phone'),
        email: orNull('email'),
        site: orNull('site'),
        source: s('source'),
        interest: s('interest'),
        // Name one of ours from the snapshot so two people describe it the same
        // way; anything else is whatever they typed.
        machine: unit ? (u ? unitName(u) : null) : orNull('machine'),
        serial,
        value: null,
        priority: s('priority'),
        assigned: orNull('assigned'),
        next_action: orNull('next_action'),
        note: orNull('note'),
        related_ticket: null,
        machinio_ref: null,
      },
    };
  }
  if (action === 'lead_update') {
    // Only the keys being changed travel (§5). `data-mode` says which sheet.
    const payload = { lead: form.dataset.id };
    for (const k of ['stage', 'note', 'next_action', 'assigned', 'priority', 'demo_date', 'demo_serial', 'invoice', 'po', 'until']) {
      const v = s(k);
      if (v) payload[k] = v;
    }
    if (s('wake') === 'true') payload.wake = true;   // D143 BB4b: the literal true
    const val = s('value');
    if (val !== '') payload.value = Number(val);
    const l = leadById(leads(), form.dataset.id);
    return { serial: l && l.serial ? l.serial : null, payload };
  }
  if (action === 'lead_close') {
    const outcome = s('outcome');
    const l = leadById(leads(), form.dataset.id);
    if (outcome === 'BACKBURNER') {   // D143 BB2: a park — the come-back day and what they said, no reason
      return { serial: l && l.serial ? l.serial : null, payload: { lead: form.dataset.id, outcome, reason: null, note: s('note'), until: s('until') } };
    }
    return {
      serial: l && l.serial ? l.serial : null,
      // A DEAD lead has no reason to give — that IS the reason. Sending the
      // hidden LOST chip's value with it would put a why on a lead nobody chose.
      payload: { lead: form.dataset.id, outcome, reason: outcome === 'LOST' ? s('reason') : null, note: orNull('note') },
    };
  }
  if (action === 'work_order') return woEventBody(form, fd, s, orNull);
  if (action === 'stock_order') return stockEventBody(form, fd, s, orNull);   // D127

  /* ----------------------------------------------------------- D88 parts -- */
  // `serial` never rides at the top: a parts order is keyed on its P-number.
  if (action === 'parts_open') {
    const shipTo = s('ship_to');
    return {
      serial: null,
      payload: {
        customer: s('customer'), contact: orNull('contact'), phone: orNull('phone'), email: orNull('email'),
        parts: s('parts'), terms: orNull('terms'), supply: orNull('supply'), ship_to: orNull('ship_to'),
        // The address hides when it ships to our shop — and so it doesn't travel.
        ship_address: shipTo === 'CUSTOMER' ? orNull('ship_address') : null,
        source: orNull('source'), assigned: orNull('assigned'), note: orNull('note'),
      },
    };
  }
  if (action === 'parts_update') {
    // Only the keys being changed travel; `data-mode` says which sheet it was.
    // A stage sheet carries its gate fields IN THE SAME EVENT (spec §3).
    const payload = { order: form.dataset.id };
    for (const k of ['stage', 'note', 'quote', 'vendor', 'vendor_ref', 'tracking', 'customer_po', 'invoice', 'paid', 'assigned']) {
      const v = s(k);
      if (v) payload[k] = v;
    }
    // D98: where the box came from + what's in it — only beside a tracking number (the Worker 400s otherwise).
    if (payload.tracking) {
      for (const k of ['ship_from', 'ship_lines']) { const v = s(k); if (v) payload[k] = v; }
    }
    const val = s('value');
    if (val !== '') payload.value = Number(val);
    return { serial: null, payload };
  }
  if (action === 'parts_close') {
    const outcome = s('outcome');
    return {
      serial: null,
      payload: { order: form.dataset.id, outcome, reason: outcome === 'LOST' ? orNull('reason') : null,
        invoice: outcome === 'COMPLETE' ? orNull('invoice') : null, note: orNull('note') },
    };
  }
  if (action === 'rental_update') {
    // The id travels in the TYPE the snapshot gave it — an int stays an int, a
    // WSS-paper string stays a string (D59). The form only carries it as text,
    // so it is looked up again rather than parsed back out of the attribute.
    // No top-level serial: the contract keys this action on payload.agreement.
    const a = agreementByRoute(agreements(), form.dataset.id);
    return {
      serial: null,
      payload: {
        agreement: a ? a.agreement : form.dataset.id,
        action: form.dataset.verb,
        date: clampToToday(s('date'), todayCentral()),
        note: orNull('note'),
      },
    };
  }
  return { serial: null, payload: {} };
}

/**
 * D65 / D69: one action, seven verbs. OPEN names its unit by the top-level
 * serial. Every other verb is keyed on EXACTLY ONE of payload.work_order or —
 * a work order opened on this phone that the engine hasn't numbered yet — the
 * top-level serial, which the engine resolves to that serial's one OPEN work
 * order. No cost / rate / price key is ever built here; the Worker would
 * refuse it by name if one were.
 */
function woEventBody(form, fd, s, orNull) {
  const verb = form.dataset.verb;
  const wo = form.dataset.wo || null;
  if (verb === 'OPEN') {
    return { serial: form.dataset.serial, payload: { action: 'OPEN', purpose: s('purpose'), note: orNull('note'), parts: woLines(fd) } };
  }
  const serial = wo ? null : form.dataset.serial || null;
  const key = wo ? { work_order: wo } : {};
  if (verb === 'ADD-PARTS') return { serial, payload: { action: verb, ...key, parts: woLines(fd) } };
  if (verb === 'PART-STATE' && form.dataset.damage != null) {
    // D126: a damage-only flip — no state, no source; the line stays where it is.
    return { serial, payload: { action: verb, ...key, line: Number(form.dataset.line), damage: form.dataset.damage === '1' } };
  }
  if (verb === 'PART-STATE' && form.dataset.state === 'SHOP-STOCK') {
    // D68: a source, not a state — no `state` key; the engine lands it DELIVERED.
    return { serial, payload: { action: verb, ...key, line: Number(form.dataset.line), source: 'SHOP-STOCK', note: orNull('note') } };
  }
  if (verb === 'PART-STATE') {
    const payload = { action: verb, ...key, line: Number(form.dataset.line), state: form.dataset.state };
    for (const k of ['date', 'vendor', 'vendor_ref', 'tracking']) { const v = orNull(k); if (v) payload[k] = v; }
    payload.note = orNull('note');
    return { serial, payload };
  }
  if (verb === 'LABOR') {
    // D71: one event per non-zero stepper, TRAVEL first. `payloads` rides
    // alongside so the submit loop posts each; `payload` is the first.
    const payloads = laborPayloads({
      key, date: orNull('date'), who: s('who'), note: orNull('note'),
      travel: Number(s('travel') || 0), labor: Number(s('labor') || 0),
      damage: s('damage') === '1',                                   // D126: marks the LABOR hours only
    });
    return { serial, payload: payloads[0], payloads };
  }
  if (verb === 'INSPECT') {
    const step = form.dataset.step;
    const payload = { action: verb, step, ...key };
    if (step === 'DONE') payload.tech = orNull('tech');
    else if (step === 'FIX') {   // D132: item + note, or item + clear: true
      payload.item = form.dataset.item;
      if (form.dataset.clear) payload.clear = true;
      else payload.note = orNull('note') ? orNull('note').slice(0, MAX_ITEM_NOTE) : null;
    } else if (step === 'SKIP') payload.reason = String(fd.get('reason') || '').trim().slice(0, MAX_REASON);
    else payload.note = orNull('note');
    return { serial, payload };
  }
  if (verb === 'SCHEDULE') {
    // D92: clear rides as `clear: true` and nothing else; otherwise date (+ tech when picked).
    if (form.dataset.clear) return { serial, payload: { action: verb, ...key, clear: true } };
    const payload = { action: verb, ...key, date: s('date'), note: orNull('note') };
    const tech = orNull('tech');
    if (tech) payload.tech = tech;
    return { serial, payload };
  }
  if (verb === 'CLOSE') {
    const payload = { action: verb, ...key, note: orNull('note') };
    // D69: the close IS the ready call. The box is only drawn on a unit at home;
    // when it isn't drawn, no key rides and the engine leaves readiness alone.
    const box = form.querySelector('[name=ready]');
    if (box) payload.ready = !!box.checked;
    // D126: the damage handoff. The box is drawn only when damage is marked and
    // a renter is on record; no box → no key, and the engine's default stands.
    const bill = form.querySelector('[name=bill]');
    if (bill) payload.bill = !!bill.checked;
    return { serial, payload };
  }
  return { serial, payload: { action: verb, ...key, note: orNull('note') } };
}
/** The typed lines, in order. A row with nothing typed is not a line. */
function woLines(fd) {
  const nums = fd.getAll('p_num');
  const mfrs = fd.getAll('p_mfr');
  const descs = fd.getAll('p_desc');
  const qtys = fd.getAll('p_qty');
  const srcs = fd.getAll('p_src');
  const dmgs = fd.getAll('p_dmg');
  return nums.map((n, i) => {
    const line = {
      manufacturer: String(mfrs[i] || 'OTHER'),
      part_number: String(n || '').trim(),
      description: String(descs[i] || '').trim() || null,
      qty: Number(qtys[i]),
    };
    // D68: Order is the default and rides as no key at all (the engine reads VENDOR).
    if (srcs[i] === 'SHOP-STOCK') line.source = 'SHOP-STOCK';
    // D126: Damage off rides as no key (absent = WSS's cost).
    if (dmgs[i] === '1') line.damage = true;
    return line;
  }).filter((l) => l.part_number || l.description);
}
/** What's wrong with a work-order form before it goes, or null. */
function woFormProblem(form, fd) {
  const verb = form.dataset.verb;
  const today = todayCentral();
  const date = String(fd.get('date') || '').trim();
  if (verb === 'SCHEDULE') {
    // D92: the one verb whose date points forward.
    if (form.dataset.clear) return null;
    if (!isDateStr(date)) return 'Pick the day.';
    if (date < today) return 'That day has passed — schedule today or later (work already done is hours).';
    return null;
  }
  if (date && (!isDateStr(date) || date > today)) return 'That date is in the future — pick today or earlier.';
  if (verb === 'OPEN' || verb === 'ADD-PARTS') {
    const lines = woLines(fd);
    if (verb === 'ADD-PARTS' && !lines.length) return 'Put at least one part number in.';
    if (lines.some((l) => !l.part_number)) return 'Every line needs a part number.';
    if (lines.some((l) => !Number.isInteger(l.qty) || l.qty < 1 || l.qty > 99)) return 'Quantity is a whole number, 1 to 99.';
    if (lines.length > MAX_LINES) return `${MAX_LINES} lines per tap — add the rest after the next run.`;
  }
  if (verb === 'LABOR') {
    const problem = laborProblem(Number(fd.get('travel') || 0), Number(fd.get('labor') || 0));
    if (problem) return problem;
  }
  if (verb === 'INSPECT' && form.dataset.step === 'SKIP' && !String(fd.get('reason') || '').trim()) {
    return 'Say why there is no inspection — one line.';
  }
  return null;
}
const WO_MSG = {
  OPEN: 'The engine assigns the W-number at the next run.',
  'ADD-PARTS': 'The lines appear at the next run.',
  'PART-STATE': 'The line moves at the next run.',
  LABOR: 'The hours land at the next run.',
  SCHEDULE: 'The date lands at the next run.',
  CLOSE: 'It closes at the next run.',
  CANCEL: 'It comes off the board at the next run.',
};
/** D126: the confirm line for a work-order tap — the damage taps say what they did. */
function woMsg(form, payload) {
  const p = payload || {};
  if (form.dataset.verb === 'PART-STATE' && isDamageFlip(p)) {
    return p.damage ? 'Marked as damage — applies at the next run.' : 'Unmarked — applies at the next run.';
  }
  if (form.dataset.verb === 'CLOSE' && p.bill === true) return 'It closes at the next run; the damage ticket opens at the next run.';
  if (form.dataset.verb === 'CLOSE' && p.bill === false) return 'It closes at the next run; the damage is not billed.';
  return WO_MSG[form.dataset.verb];
}
const INSPECT_MSG = {
  DONE: 'Sheet done. The hours reach the unit at the next run.',
  SKIP: 'No inspection — recorded at the next run.',
  REOPEN: 'The sheet goes back to PENDING at the next run.',
};

// D127: what each stock_order tap will do.
const K_MSG = {
  OPEN: 'The engine assigns the K-number — the PO — at the next run. Matt places the order.',
  'ADD-PARTS': 'The lines appear at the next run.',
  'PART-STATE': 'Applies at the next run.',
  CANCEL: 'It cancels at the next run.',
};

const SUBMIT_MSG = {
  ticket_open: 'The engine assigns the ticket number at the next run.',
  ticket_update: 'Applies at the next run.',
  dispatch_add: 'The run appears on the board at the next run.',
  dispatch_claim: 'The row moves to Scheduled at the next run.',
  dispatch_done: 'It clears at the next run.',
  ticket_labor: 'The hours land at the next run.',   // D134
  lead_open: 'The engine assigns the lead number at the next run.',
  lead_update: 'Applies at the next run.',
  lead_close: 'It moves to Closed at the next run.',
  parts_open: 'The engine assigns the P-number at the next run.',
  parts_update: 'Applies at the next run.',
  parts_close: 'It moves to Closed at the next run.',
  stock_order: 'Applies at the next run.',
};
// D64: one action, three verbs — say what each one will actually do.
const RENTAL_MSG = {
  OUT: 'It moves to On rent at the next run.',
  'OFF-RENT': 'The clock stops at the next run.',
  IN: 'It leaves the tab at the next run.',
};

// Writes opened from the unit page report into that page's #write-msg; the ones
// living inside a re-rendered Service/Dispatch view report through ui.msg.
const INLINE_MSG = new Set(['reserve', 'readiness']);
const isInline = (action, form) => INLINE_MSG.has(action) || !!form.closest('#write-form');

document.addEventListener('submit', async (ev) => {
  const form = ev.target.closest('form.write');
  if (!form) return;
  ev.preventDefault();
  const btn = form.querySelector('button[type=submit]');
  const fd = new FormData(form);
  const action = form.dataset.action;
  if (action === 'reserve' && updateWindowHint(form)) return;   // only end<start / past windows block; overlaps never do

  // A customer ticket needs a customer; a fleet one takes it from the unit.
  if (action === 'ticket_open' && fd.get('machine_owner') === 'CUSTOMER' && !String(fd.get('customer') || '').trim()) {
    const el = form.querySelector('[name=customer]');
    if (el) el.focus();
    ui.msg = { tone: 'bad', text: 'Who is it for? Put a customer on it.' };
    render();
    return;
  }
  // D143: the picker holds BB2's window, but a typed date can get past it — the engine refuses it too.
  if ((action === 'lead_close' && form.dataset.mode === 'park') || (action === 'lead_update' && form.dataset.mode === 'redate')) {
    const problem = parkDateProblem(String(fd.get('until') || '').trim(), todayCentral())
      || (String(fd.get('note') || '').trim() ? null : 'Say what they told you — it is what Kevin reads when it comes back.');
    if (problem) { ui.msg = { tone: 'bad', text: problem }; render(); return; }
  }
  // D64: the picker caps at today, but a typed date can still get past it. The
  // engine refuses a future date too — this just says so before the round trip.
  if (action === 'rental_update') {
    const date = String(fd.get('date') || '').trim();
    if (date && (!isDateStr(date) || date > todayCentral())) {
      ui.msg = { tone: 'bad', text: 'That date is in the future — pick today or earlier.' };
      render();
      return;
    }
  }
  // D65: say what's wrong before the round trip — the Worker refuses it anyway.
  if (action === 'work_order') {
    const problem = woFormProblem(form, fd);
    if (problem) {
      if (isInline(action, form)) {
        const msg = $('#write-msg');
        if (msg) msg.innerHTML = html`<div class="alert">⚠️ ${problem}</div>`;
      } else {
        ui.msg = { tone: 'bad', text: problem };
        render();
      }
      return;
    }
  }
  // D134: ticket hours — the two steppers' rule; a stage / Done sheet's one hours field.
  if (action === 'ticket_labor') {
    const problem = laborProblem(Number(fd.get('travel') || 0), Number(fd.get('labor') || 0));
    if (problem) { ui.msg = { tone: 'bad', text: problem }; render(); return; }
  }
  if ((action === 'ticket_update' || action === 'dispatch_done') && form.querySelector('[name=hours]')) {
    const problem = hoursFieldProblem(fd.get('hours'), !!form.dataset.hoursGate);
    if (problem) { ui.msg = { tone: 'bad', text: problem }; render(); return; }
  }
  // D79: Edit order with every field blank changes nothing — say so here, not as a Worker 400.
  if (action === 'ticket_update' && form.dataset.mode === 'order'
    && !['vendor', 'vendor_ref', 'order_note'].some((k) => String(fd.get(k) || '').trim())) {
    ui.msg = { tone: 'bad', text: 'Pick a vendor or put in a ref or a note.' };
    render();
    return;
  }
  // D127: a stock order needs at least one part number — say so before the round trip.
  if (action === 'stock_order' && ['OPEN', 'ADD-PARTS'].includes(form.dataset.verb)) {
    const problem = stockFormProblem(stockLines({ mfr: fd.get('manufacturer'), nums: fd.getAll('p_num'), descs: fd.getAll('p_desc'), qtys: fd.getAll('p_qty') }));
    if (problem) {
      ui.msg = { tone: 'bad', text: problem };
      render();
      return;
    }
  }
  // D88: a parts order needs who and what — the Worker refuses either missing.
  if (action === 'parts_open') {
    const miss = ['customer', 'parts'].find((k) => !String(fd.get(k) || '').trim());
    if (miss) {
      const el = form.querySelector(`[name=${miss}]`);
      if (el) el.focus();
      ui.msg = { tone: 'bad', text: miss === 'customer' ? 'Who is it for? Put a customer on it.' : 'What parts? Write them down.' };
      render();
      return;
    }
  }
  // D131: listing needs a price — whole dollars. The Worker and the engine refuse it too.
  if (action === 'unit_listing' && fd.get('listed') && !/^[1-9]\d{0,5}$/.test(String(fd.get('price') || '').replace(/[$,\s]/g, ''))) {
    const el = form.querySelector('[name=price]');
    if (el) el.focus();
    ui.msg = { tone: 'bad', text: 'Put a price on it — whole dollars, no cents.' };
    render();
    return;
  }

  // A lead with no customer is a note to nobody.
  if (action === 'lead_open' && !String(fd.get('customer') || '').trim()) {
    const el = form.querySelector('[name=customer]');
    if (el) el.focus();
    ui.msg = { tone: 'bad', text: 'Who called? Put a customer on it.' };
    render();
    return;
  }

  btn.disabled = true;
  const inline = isInline(action, form);
  const { serial, payload, payloads } = eventBody(action, form, fd);
  const verb = action === 'work_order' ? form.dataset.verb : null;

  try {
    // D69: Done saves whatever is still unsaved FIRST — the engine applies in
    // order, so the last section lands before the lock — and refuses to go if
    // that save failed.
    if (verb === 'INSPECT' && form.dataset.step === 'DONE') {
      const key = form.dataset.key;
      await flushSheet(key);
      const l = sheetLocal.get(key);
      if (l && (l.dirty.size || l.status === 'failed')) throw new Error("The last change didn't save — retry it, then Done.");
    }
    // D71: + Log hours can be two events (TRAVEL then LABOR). Each is an
    // ordinary pending; if the second is refused the first still stands.
    for (const p of payloads || [payload]) {
      state.pending.push(await postEvent(ctx(), action, serial, p));
    }
    if (verb === 'OPEN') {
      // Straight to the new work order — its inspection sheet is waiting.
      sheetLocal.delete(`new:${serial}`);
      ui.sheetCard.delete(`new:${serial}`);
      window.location.hash = `#/wo/new/${enc(serial)}`;
      return;
    }
    if (verb === 'INSPECT' && ['DONE', 'SKIP'].includes(form.dataset.step)) ui.sheetCard.delete(form.dataset.key);
    if (inline) {
      render();
      const msg = $('#write-msg');
      const text = action === 'work_order' ? woMsg(form, payload) : 'Applies at the next run.';
      if (msg) msg.innerHTML = html`<div class="note"><strong>Submitted</strong>${text}</div>`;
    } else {
      ui.form = null;
      ui.msg = { tone: 'ok', text: (action === 'rental_update' && RENTAL_MSG[form.dataset.verb])
        || (verb === 'INSPECT' && form.dataset.step === 'FIX' && (form.dataset.clear
          ? `"${form.dataset.label}" — the repaired mark comes off at the next run.`
          : `"${form.dataset.label}" marked repaired — lands at the next run.`))   // D132
        || (verb === 'INSPECT' && INSPECT_MSG[form.dataset.step])
        || (action === 'work_order' && woMsg(form, payload)) || (action === 'stock_order' && K_MSG[form.dataset.verb]) || (action === 'lead_close' && form.dataset.mode === 'spam' && 'Marked as spam — it comes off the board at the next run.')
        || (action === 'lead_close' && form.dataset.mode === 'park' && `On the backburner until ${fmtDate(payload.until)} — off the board at the next run.`)   // D143
        || (action === 'lead_update' && form.dataset.mode === 'wake' && 'Back on the board at the next run.')
        || (action === 'lead_update' && form.dataset.mode === 'redate' && `The new date (${fmtDate(payload.until)}) lands at the next run.`)
        || (action === 'unit_listing' && (payload.listed ? 'Goes on the website after the next run — the site takes a few minutes to rebuild.' : 'Comes off the website after the next run.')) || SUBMIT_MSG[action] || 'Applies at the next run.' };
      render();
    }
  } catch (err) {
    // T-09: a create that got NO answer may well be stored — a second tap would
    // open a second ticket / lead / run. Say so, and re-read so its ⏳ shows if it landed.
    if (err.code === 'network' && isCreate(action, form.dataset.verb)) { maybeSent(inline); return; }
    if (inline) {
      const msg = $('#write-msg');
      if (msg) msg.innerHTML = html`<div class="alert">⚠️ ${err.message}</div>`;
      btn.disabled = false;
    } else {
      ui.msg = { tone: 'bad', text: err.message };
      render();
    }
  }
});

/* T-09: the creates — the taps whose double is a second record, not a repeat of the same proposal. */
const CREATE_ACTIONS = new Set(['ticket_open', 'lead_open', 'parts_open', 'dispatch_add']);
const isCreate = (action, verb) => CREATE_ACTIONS.has(action) || ((action === 'stock_order' || action === 'work_order') && verb === 'OPEN');
// Job 1's quote words (T-02), for any create.
const MAYBE_SENT = 'No answer from the server — it may have gone through. Check ⏳ before trying again.';
function maybeSent(inline) {
  const at = window.location.hash;
  const show = () => {
    if (window.location.hash !== at) return;   // they moved on — the line belongs to the page they left
    if (inline) {
      const msg = $('#write-msg');
      if (msg) msg.innerHTML = html`<div class="alert">⚠️ ${MAYBE_SENT}</div>`;
    } else {
      ui.msg = { tone: 'bad', text: MAYBE_SENT };
      render();
    }
  };
  ui.form = null;   // the sheet closes: the re-read below shows the ⏳ row if the Worker has it
  show();
  return refresh().then(show, show);
}

// D67: a sheet with unsaved changes saves on the way out — a new route, the
// app going to the background, the tab closing. Best effort; the save line
// says so when it could not.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushAllSheets(); });
window.addEventListener('pagehide', flushAllSheets);

window.addEventListener('hashchange', () => {
  flushAllSheets();
  ui.form = null; ui.msg = ui.nextMsg || null; ui.nextMsg = null; pendingPick = null;   // D83: a message may ride a navigation
  // The sheet is about one pin and does not survive a navigation. The VIEWPORT
  // does: coming back to the map should land where you left it, not re-home.
  ui.mapSheet = null;
  render();
});

// Service worker on real hosts only. On localhost a cached shell just makes you
// debug yesterday's CSS; iOS requires HTTPS for install anyway, so dev loses nothing.
const IS_LOCAL = ['localhost', '127.0.0.1', '::1', ''].includes(location.hostname);
if ('serviceWorker' in navigator && location.protocol === 'https:' && !IS_LOCAL) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('[wss-fleet] sw:', e.message));
  });
} else if ('serviceWorker' in navigator && IS_LOCAL) {
  // Clean up a worker left behind by an earlier build on this port.
  navigator.serviceWorker.getRegistrations()
    .then((rs) => rs.forEach((r) => r.unregister()))
    .catch(() => {});
  if (window.caches) caches.keys().then((ks) => ks.forEach((k) => caches.delete(k))).catch(() => {});
}

refresh();

/* ------------------------------------------------------------ test seam --
 * tools/selftest-render.mjs imports this module and drives the REAL views in a
 * stub DOM, so a view that throws or renders "undefined" fails `npm test`
 * instead of a phone in a warehouse. Nothing in the page reads these. */
export { render as __render, refresh as __refresh };
export const __state = () => state;
export const __settle = { unsettled, set: (ts) => { settleAfter = ts; } };   // A96: the test seam for the settle predicate
export const __ui = () => ui;
export const __flushSheets = async () => { flushAllSheets(); for (const l of sheetLocal.values()) await l.chain; };
export const __sheetLocal = () => sheetLocal;
export const __rejDismiss = (id) => rejDismiss(id);   // A74: the stub DOM has no click()
export const __quoteDrafts = () => quoteDrafts;
export const __declineDrafts = () => declineDrafts;   // D137
