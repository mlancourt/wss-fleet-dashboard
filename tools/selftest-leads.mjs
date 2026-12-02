#!/usr/bin/env node
/**
 * selftest-leads.mjs — the schema-5 leads logic, asserted.
 *
 * The rule this file exists to defend: MONEY IS ABSENT, NOT ZERO. The Worker
 * strips `value`, `potential_commission`, `leads_summary.commission_rates` and
 * `scoreboard.money` for a `service` token (spec §6). Everything downstream has
 * to read that as "not shown", never as $0 — and never draw a hole where the
 * number would have been, which would say just as much.
 *
 * Run: npm test
 */
import assert from 'node:assert/strict';
import {
  BOARD_STAGES, LEAD_STAGES, NO_DATA, STAGE_LABEL,
  optionsFrom, moneyFields, hasMoney, amount, isStale,
  sortLeads, filterLeads, chipCounts, boardColumns, closedLeads, leadById,
  canEditLead, canCloseLead, stageOptions, stageNeeds,
  delta, pctOr, statOr, leadForHold, isDemoHold,
  isParked, canPark, PARK_STAGES, backburnerLeads, plusMonths, parkWindow, parkChips, parkDateProblem, backburnerLine,
  LEAD_STATUSES, STATUS_LABEL,
} from '../docs/leads.js';
import { collect as mapCollect } from '../docs/map.js';
import { reviseTarget, canDecline } from '../docs/composer.js';
import { onTracker } from '../docs/customers.js';

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok  ${name}`); };

console.log('leads self-test');

/* ------------------------------------------------------------- fixtures -- */

const lead = (o) => ({
  lead: o.lead, status: o.status || 'OPEN', stage: o.stage || 'RECEIVED',
  customer: o.customer || 'Someone', assigned: o.assigned || 'Kevin',
  priority: o.priority || 'MEDIUM', stale: o.stale || null,
  age_in_stage_days: o.age == null ? 1 : o.age,
  closed: o.closed || null, ...o,
});

const FIXTURE = [
  lead({ lead: 'L1', stage: 'RECEIVED', value: 1000, potential_commission: 70 }),
  lead({ lead: 'L2', stage: 'CONTACTED', assigned: 'Matt', stale: 'yellow', age: 4 }),
  lead({ lead: 'L3', stage: 'QUOTED', stale: 'red', age: 9, priority: 'LOW' }),
  lead({ lead: 'L4', stage: 'DEMO-SCHEDULED', priority: 'HIGH' }),
  lead({ lead: 'L5', stage: 'INVOICED', status: 'WON', closed: '2026-09-01' }),
  lead({ lead: 'L6', stage: 'QUOTED', status: 'LOST', closed: '2026-08-30', close_reason: 'PRICE' }),
  lead({ lead: 'L7', stage: 'RECEIVED', status: 'DEAD', closed: '2026-09-02' }),
  // An OPEN lead parked at a stage the board has no column for. It must still
  // land somewhere: hiding a column is a choice, dropping a lead is data loss.
  lead({ lead: 'L8', stage: 'INVOICED', status: 'OPEN' }),
];

/* --------------------------------------------------------------- options -- */

check('enum lists come from the snapshot when it sends them, ours otherwise', () => {
  const fromUs = optionsFrom(null);
  assert.deepEqual(fromUs.stages, LEAD_STAGES);
  assert.ok(fromUs.sources.includes('MACHINIO'));

  const fromEngine = optionsFrom({ stages: ['A', 'B'], sources: ['X'], lost_reasons: ['NOPE'], assignees: ['Kevin'] });
  assert.deepEqual(fromEngine.stages, ['A', 'B'], 'a new stage must not need a site deploy');
  assert.deepEqual(fromEngine.sources, ['X']);
  assert.deepEqual(fromEngine.interests, optionsFrom(null).interests, 'an absent list falls back');

  // Junk must not become the option list — a chip row of `undefined` is worse
  // than the stale-but-correct constant.
  assert.deepEqual(optionsFrom({ stages: [] }).stages, LEAD_STAGES);
  assert.deepEqual(optionsFrom({ stages: [1, 2] }).stages, LEAD_STAGES);
});

check('moneyFields defaults to the two the Worker strips today', () => {
  assert.deepEqual(moneyFields(null), ['value', 'potential_commission']);
  assert.deepEqual(moneyFields({ money_fields: ['value', 'potential_commission', 'margin'] }),
    ['value', 'potential_commission', 'margin']);
});

/* ----------------------------------------------------------------- money -- */

check('hasMoney reads scoreboard.money — the one signal for the whole page', () => {
  assert.equal(hasMoney({ scoreboard: { money: { on_table_value: 0 } } }), true);
  assert.equal(hasMoney({ scoreboard: { speed: {} } }), false, 'a stripped payload has no money block');
  assert.equal(hasMoney({ scoreboard: null }), false);
  assert.equal(hasMoney(null), false);
  // Zero is a real amount and must stay visible — the gate is presence, not truthiness.
  assert.equal(hasMoney({ scoreboard: { money: {} } }), true);
});

check('amount() treats absent as null and zero as zero', () => {
  assert.equal(amount(0), 0, '$0 on the table is a fact, not a missing field');
  assert.equal(amount(14250.5), 14250.5);
  assert.equal(amount(undefined), null, 'a stripped key is not zero');
  assert.equal(amount(null), null);
  assert.equal(amount('14250'), null, 'a string is not money');
  assert.equal(amount(NaN), null);
  assert.equal(amount(Infinity), null);
});

check('a stripped lead exposes no money at all', () => {
  // Exactly what a service token receives: the keys are gone, not zeroed.
  const stripped = { lead: 'L1', status: 'OPEN', stage: 'QUOTED', customer: 'X' };
  assert.equal(amount(stripped.value), null);
  assert.equal(amount(stripped.potential_commission), null);
  assert.equal('value' in stripped, false, 'the key itself must be absent');
});

/* --------------------------------------------------------------- sorting -- */

check('inside a column: longest in stage first, then red/yellow, then priority (D50)', () => {
  const order = sortLeads([
    lead({ lead: 'a', priority: 'HIGH', age: 1 }),
    lead({ lead: 'b', stale: 'yellow', priority: 'LOW', age: 2 }),
    lead({ lead: 'c', stale: 'red', priority: 'LOW', age: 1 }),
    lead({ lead: 'd', priority: 'HIGH', age: 8 }),
  ]).map((l) => l.lead);
  assert.deepEqual(order, ['d', 'b', 'c', 'a'], 'longest in stage first; rot then priority break the a/c tie');
});

check('sortLeads does not mutate its input', () => {
  const src = [lead({ lead: 'a' }), lead({ lead: 'b', stale: 'red' })];
  const before = src.map((l) => l.lead);
  sortLeads(src);
  assert.deepEqual(src.map((l) => l.lead), before);
});

/* ------------------------------------------------------------- filtering -- */

check('the three chips filter the way they read', () => {
  assert.equal(filterLeads(FIXTURE, 'all', 'Kevin').length, FIXTURE.length);
  assert.deepEqual(filterLeads(FIXTURE, 'mine', 'Matt').map((l) => l.lead), ['L2']);
  assert.deepEqual(filterLeads(FIXTURE, 'stale', 'Kevin').map((l) => l.lead), ['L2', 'L3']);
  // No name = nobody's. "Mine" must never silently mean "everything".
  assert.deepEqual(filterLeads(FIXTURE, 'mine', null), []);
});

check('chip counts are over the whole list, not the filtered view', () => {
  const c = chipCounts(FIXTURE, 'Matt');
  assert.equal(c.all, 5, 'five OPEN leads');
  assert.equal(c.mine, 1);
  assert.equal(c.stale, 2);
  // The counts must not move when the chip does.
  assert.deepEqual(chipCounts(filterLeads(FIXTURE, 'all', 'Matt'), 'Matt'), c);
});

check('isStale is red or yellow, and nothing else', () => {
  assert.equal(isStale({ stale: 'red' }), true);
  assert.equal(isStale({ stale: 'yellow' }), true);
  assert.equal(isStale({ stale: null }), false);
  assert.equal(isStale({}), false);
  assert.equal(isStale(null), false);
});

/* ----------------------------------------------------------------- board -- */

check('seven columns: the six open stages, then WON', () => {
  const cols = boardColumns(FIXTURE, { me: { name: 'Kevin' } });
  const keys = cols.map((c) => c.key);
  // Six open stages since D55 added PO-RECEIVED as the last of them, then WON.
  assert.equal(BOARD_STAGES.length, 6);
  assert.deepEqual(keys.slice(0, BOARD_STAGES.length), BOARD_STAGES);
  assert.equal(BOARD_STAGES[BOARD_STAGES.length - 1], 'PO-RECEIVED', 'PO received is the last open column');
  // The fixture also holds an OPEN lead in INVOICED, which boardColumns puts in
  // a trailing "extra" column on purpose — that is the forward-compat path for a
  // stage the site has not been taught yet, and it must keep working.
  assert.equal(keys[keys.length - 1], 'WON');
  assert.deepEqual(keys.slice(BOARD_STAGES.length, -1), ['INVOICED'], 'the unknown-stage column');
  assert.equal(keys[keys.length - 1], 'WON', 'WON is always the last column');
  assert.deepEqual(cols.find((c) => c.key === 'WON').leads.map((l) => l.lead), ['L5']);
});

check('WON is a STATUS column — a won lead never sits in a stage column', () => {
  const cols = boardColumns(FIXTURE, { me: { name: 'Kevin' } });
  for (const c of cols) {
    if (c.key === 'WON') continue;
    assert.ok(!c.leads.some((l) => l.status !== 'OPEN'), `${c.key} holds only OPEN leads`);
  }
});

check('LOST and DEAD are never on the board — they are the closed strip', () => {
  const onBoard = boardColumns(FIXTURE, { me: null }).flatMap((c) => c.leads.map((l) => l.lead));
  assert.ok(!onBoard.includes('L6') && !onBoard.includes('L7'));
  assert.deepEqual(closedLeads(FIXTURE).map((l) => l.lead), ['L7', 'L6'], 'most recently closed first');
});

check('D84: a SPAM lead draws nowhere — not the board, not the closed strip', () => {
  const spam = lead({ lead: 'L99', stage: 'RECEIVED', status: 'SPAM', closed: '2026-09-09', close_reason: 'SPAM' });
  const all = FIXTURE.concat([spam]);
  const onBoard = boardColumns(all, { me: null }).flatMap((c) => c.leads.map((l) => l.lead));
  assert.ok(!onBoard.includes('L99'));
  assert.ok(!closedLeads(all).some((l) => l.lead === 'L99'));
});

check('an OPEN lead at an off-board stage gets its own column, before WON', () => {
  const cols = boardColumns(FIXTURE, { me: null });
  const keys = cols.map((c) => c.key);
  assert.ok(keys.includes('INVOICED'), 'L8 must not vanish');
  assert.ok(keys.indexOf('INVOICED') < keys.indexOf('WON'));
  assert.deepEqual(cols.find((c) => c.key === 'INVOICED').leads.map((l) => l.lead), ['L8']);
});

check('column counts come from the summary only when nothing is filtered', () => {
  const summary = { open_by_stage: { RECEIVED: 99, CONTACTED: 1, QUOTED: 1, 'DEMO-SCHEDULED': 1 } };
  const all = boardColumns(FIXTURE, { filter: 'all', me: null, summary });
  assert.equal(all[0].count, 99, 'the engine is the authority on an unfiltered board');

  const mine = boardColumns(FIXTURE, { filter: 'mine', me: { name: 'Matt' }, summary });
  assert.equal(mine[0].count, 0, 'a filtered column counts what it actually draws');
  assert.equal(mine[1].count, 1);
});

check('the closed strip honours the chip too', () => {
  assert.deepEqual(closedLeads(FIXTURE, 'mine', 'Matt'), []);
  assert.equal(closedLeads(FIXTURE, 'all', null).length, 2);
});

check('leadById finds it, or honestly returns null', () => {
  assert.equal(leadById(FIXTURE, 'L3').stage, 'QUOTED');
  assert.equal(leadById(FIXTURE, 'nope'), null);
  assert.equal(leadById(null, 'L1'), null);
});

/* --------------------------------------------------------- stage picker -- */

check('only sales and owner work the pipeline', () => {
  assert.equal(canEditLead('sales'), true);
  assert.equal(canEditLead('owner'), true);
  assert.equal(canEditLead('service'), false, 'a tech may add a note and nothing else');
  assert.equal(canCloseLead('service'), false);
});

check('INVOICED is hidden unless you are Matt', () => {
  const forKevin = stageOptions(FIXTURE[0], 'sales').map((o) => o.stage);
  assert.ok(!forKevin.includes('INVOICED'), 'it names a real invoice');
  assert.deepEqual(forKevin, BOARD_STAGES);

  const forMatt = stageOptions(FIXTURE[0], 'owner').map((o) => o.stage);
  assert.deepEqual(forMatt, LEAD_STAGES);

  // Josh sees the buttons drawn but disabled — the picker is not his.
  assert.ok(stageOptions(FIXTURE[0], 'service').every((o) => !o.enabled));
});

check('the current stage is marked, so the picker shows where you are', () => {
  const opts = stageOptions(lead({ lead: 'x', stage: 'QUOTED' }), 'sales');
  assert.deepEqual(opts.filter((o) => o.current).map((o) => o.stage), ['QUOTED']);
});

check('three stages ask for something before they can be proposed', () => {
  const l = lead({ lead: 'x', stage: 'CONTACTED', value: null });
  assert.equal(stageNeeds(l, 'DEMO-SCHEDULED'), 'demo');
  assert.equal(stageNeeds(l, 'INVOICED'), 'invoice');
  assert.equal(stageNeeds(l, 'QUOTED'), 'value', 'a quote with no number is not a quote');
  assert.equal(stageNeeds(l, 'CONTACTED'), null);
  // D55: the PO is the commitment, so the stage cannot be proposed without one.
  assert.equal(stageNeeds(l, 'PO-RECEIVED'), 'po');

  // A value we already have is not asked for twice.
  assert.equal(stageNeeds(lead({ lead: 'y', value: 5000 }), 'QUOTED'), null);
  // Zero IS a value. Asking again would overwrite a deliberate zero.
  assert.equal(stageNeeds(lead({ lead: 'z', value: 0 }), 'QUOTED'), null);
  // A service token's stripped lead: the picker is disabled for them anyway,
  // but the guard must not read "absent" as "we have one".
  assert.equal(stageNeeds({ lead: 'q' }, 'QUOTED'), 'value');
});

check('a lead that already has a PO is not asked for it again (D55)', () => {
  // The engine accepts a stored `po` on a re-move, so asking again is theatre.
  assert.equal(stageNeeds({ lead: 'p', po: 'PO-48812' }, 'PO-RECEIVED'), null);
  assert.equal(stageNeeds({ lead: 'p', po: '' }, 'PO-RECEIVED'), 'po', 'an empty string is not a PO');
  assert.equal(stageNeeds({ lead: 'p', po: null }, 'PO-RECEIVED'), 'po');
  assert.equal(stageNeeds(null, 'PO-RECEIVED'), 'po', 'no lead at all still needs one');
});

check('the stage labels read the way the shop says them (D55)', () => {
  // RECEIVED is relabelled, NOT renamed: the key is shared with stage_history,
  // the sweep, the Worker enum and the service ticket stage.
  assert.equal(STAGE_LABEL.RECEIVED, 'New Lead');
  assert.equal(STAGE_LABEL['PO-RECEIVED'], 'PO received');
  assert.equal(LEAD_STAGES[0], 'RECEIVED', 'the KEY must not change');
  assert.ok(LEAD_STAGES.includes('PO-RECEIVED'));
  assert.equal(LEAD_STAGES.indexOf('PO-RECEIVED'), LEAD_STAGES.indexOf('INVOICED') - 1,
    'PO received sits between Demo done and Invoiced');
  // Every board column has a label, and none of them is a raw enum value.
  for (const st of BOARD_STAGES) {
    assert.ok(STAGE_LABEL[st], `${st} has no label`);
    assert.notEqual(STAGE_LABEL[st], st, `${st} is rendering its raw key`);
  }
});

/* ------------------------------------------------------------ scoreboard -- */

check('delta gives a direction, and nothing at all without a baseline', () => {
  assert.equal(delta(5, 3).dir, 'up');
  assert.equal(delta(1, 3).dir, 'down');
  assert.equal(delta(3, 3).dir, 'flat');
  assert.equal(delta(5, null).dir, 'none', 'no baseline, no arrow');
  assert.equal(delta(null, 3).dir, 'none');
  assert.equal(delta(0, 0).dir, 'flat');
  assert.equal(delta(delta(2, 1).avg, 1).dir, 'flat');
});

check('T-06: delta is flat when the two figures display the same — "$905 up $905" never draws', () => {
  const money = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
  assert.equal(delta(905.1, 904.6).dir, 'up', 'raw numbers differ');
  assert.equal(delta(905.1, 904.6, money).dir, 'flat', 'but they read the same');
  assert.equal(delta(905.1, 904.6, money).avg, 904.6, 'the average still rides along');
  const plain = (n) => String(Math.round(n * 10) / 10);
  assert.equal(delta(3, 2.97, plain).dir, 'flat', '3 wins vs a 2.97 average both read 3');
  assert.equal(delta(4, 2.97, plain).dir, 'up');
  assert.equal(delta(null, 3, plain).dir, 'none', 'no figure, no arrow');
});

check('a null rate reads "not enough data" — never a dash, never a zero', () => {
  assert.equal(pctOr(null), NO_DATA);
  assert.equal(pctOr(undefined), NO_DATA);
  assert.equal(pctOr(0), '0%', 'a real zero percent is a finding, and stays');
  assert.equal(pctOr(62.4), '62%');
  assert.equal(statOr(null, 'h'), NO_DATA);
  assert.equal(statOr(2.55, 'h'), '2.6h');
  assert.equal(statOr(0, 'h'), '0h');
  assert.equal(statOr(21, 'd'), '21d');
  assert.notEqual(pctOr(null), '—');
  assert.notEqual(pctOr(null), '0%');
});

/* ---------------------------------------------------- unit page tie-in -- */

check('a demo hold links to its lead by hold id and by nothing else', () => {
  const leads = [
    lead({ lead: 'L20', demo: { date: '2026-09-07', serial: '900114', hold_id: 'h0114l' } }),
    lead({ lead: 'L21', demo: null }),
  ];
  assert.equal(leadForHold(leads, 'h0114l').lead, 'L20');
  assert.equal(leadForHold(leads, 'h9999z'), null, 'a near miss must not guess');
  assert.equal(leadForHold(leads, null), null);
  assert.equal(leadForHold(leads, undefined), null, 'a hold with no id matches nothing');
});

check('isDemoHold reads the purpose, and is not fooled by the word in passing', () => {
  assert.equal(isDemoHold({ purpose: 'DEMO — Ixonia' }), true);
  assert.equal(isDemoHold({ purpose: 'demo at the plant' }), true);
  assert.equal(isDemoHold({ purpose: 'quote hold' }), false);
  assert.equal(isDemoHold({ purpose: 'replacement, not a demo' }), false, 'a demo hold starts as one');
  assert.equal(isDemoHold({ purpose: null }), false);
  assert.equal(isDemoHold(null), false);
});

/* ---- D143 — backburner ------------------------------------------------------------------------------- */

const BB = (o) => lead({ status: 'BACKBURNER', stale: null, ...o });
const PARKED = [
  BB({ lead: 'L20', stage: 'QUOTED', value: 5000, assigned: 'Kevin', backburner: { until: '2027-03-01', since: '2026-12-01', by: 'Kevin', note: 'March' } }),
  BB({ lead: 'L21', stage: 'CONTACTED', value: 900, assigned: 'Matt', backburner: { until: '2027-01-15', since: '2026-12-01', by: 'Matt', note: 'Jan' } }),
  // the belt: a parked row that (wrongly) still carries a stale flag stays off the Stale chip
  BB({ lead: 'L22', stage: 'DEMO-DONE', assigned: 'Kevin', stale: 'red', backburner: { until: '2027-02-01', since: '2026-12-01', by: 'Kevin', note: 'Feb' } }),
];
const WITH_PARKED = FIXTURE.concat(PARKED);

check('D143: BACKBURNER is a status with a caption; isParked reads it and nothing else', () => {
  assert.ok(LEAD_STATUSES.includes('BACKBURNER'));
  assert.equal(STATUS_LABEL.BACKBURNER, 'Backburner');
  assert.equal(isParked(PARKED[0]), true);
  for (const st of ['OPEN', 'WON', 'LOST', 'DEAD', 'SPAM']) assert.equal(isParked(lead({ lead: 'x', status: st })), false, st);
  assert.equal(isParked(null), false);
});

check('D143 BB12f: a parked lead is on no column (WON included) — the board reads status OPEN, untouched', () => {
  for (const filter of ['all', 'mine', 'stale']) {
    const cols = boardColumns(WITH_PARKED, { filter, me: { name: 'Kevin' } });
    const ids = cols.flatMap((c) => c.leads.map((l) => l.lead));
    for (const p of PARKED) assert.ok(!ids.includes(p.lead), `${p.lead} off the ${filter} board`);
    const without = boardColumns(FIXTURE, { filter, me: { name: 'Kevin' } }).flatMap((c) => c.leads.map((l) => l.lead));
    assert.deepEqual(ids.sort(), without.sort(), `${filter}: the board is the board without them`);
  }
});

check('D143 BB12f: chip counts (All / Mine / Stale) and the Closed strip do not count a parked lead', () => {
  assert.deepEqual(chipCounts(WITH_PARKED, 'Kevin'), chipCounts(FIXTURE, 'Kevin'));
  assert.deepEqual(chipCounts(WITH_PARKED, 'Matt'), chipCounts(FIXTURE, 'Matt'));
  assert.equal(isStale(PARKED[2]), false, 'a parked row is never stale, whatever it carries');
  assert.ok(!filterLeads(WITH_PARKED, 'stale').some(isParked), 'not under the Stale chip');
  assert.deepEqual(closedLeads(WITH_PARKED).map((l) => l.lead), closedLeads(FIXTURE).map((l) => l.lead));
});

check('D143 BB12b: the strip — parked only, soonest `until` first, All / Mine apply, Stale shows none', () => {
  assert.deepEqual(backburnerLeads(WITH_PARKED).map((l) => l.lead), ['L21', 'L22', 'L20']);
  assert.deepEqual(backburnerLeads(WITH_PARKED, 'mine', 'Kevin').map((l) => l.lead), ['L22', 'L20']);
  assert.deepEqual(backburnerLeads(WITH_PARKED, 'mine', 'Matt').map((l) => l.lead), ['L21']);
  assert.deepEqual(backburnerLeads(WITH_PARKED, 'stale'), []);
  assert.deepEqual(backburnerLeads(FIXTURE), []);
  // BB6: a row with no date sorts first — the sweep brings it back on the next run
  const noDate = BB({ lead: 'L23', backburner: { until: null } });
  assert.equal(backburnerLeads(WITH_PARKED.concat(noDate))[0].lead, 'L23');
});

check('D143 BB12a: Backburner only for sales/owner on an OPEN lead in CONTACTED · QUOTED · DEMO-DONE', () => {
  assert.deepEqual(PARK_STAGES, ['CONTACTED', 'QUOTED', 'DEMO-DONE']);
  for (const stage of ['RECEIVED', 'CONTACTED', 'QUOTED', 'DEMO-SCHEDULED', 'DEMO-DONE', 'PO-RECEIVED']) {
    const l = lead({ lead: 'L9', stage });
    for (const role of ['owner', 'sales']) assert.equal(canPark(l, role), PARK_STAGES.includes(stage), `${role} ${stage}`);
    for (const role of ['service', 'intake']) assert.equal(canPark(l, role), false, `${role} ${stage}`);
  }
  assert.equal(canPark(PARKED[0], 'owner'), false, 'already parked');
  assert.equal(canPark(lead({ lead: 'L9', stage: 'QUOTED', status: 'LOST' }), 'owner'), false, 'closed');
});

check('D143 BB12a: the dates — tomorrow through +183; chips 1/2/3/6 mo, capped; months clamp to the month end', () => {
  assert.deepEqual(parkWindow('2026-12-02'), { min: '2026-12-03', max: '2027-06-03' });
  assert.deepEqual(parkWindow('2027-12-31'), { min: '2028-01-01', max: '2028-07-01' });   // leap day counted
  assert.deepEqual(parkChips('2026-12-02').map((c) => [c.label, c.date]),
    [['1 mo', '2027-01-02'], ['2 mo', '2027-02-02'], ['3 mo', '2027-03-02'], ['6 mo', '2027-06-02']]);
  assert.equal(parkChips('2026-07-02')[3].date, '2027-01-01', 'Jul 2 + 6 mo = 184 days, capped at +183');
  assert.equal(plusMonths('2027-01-31', 1), '2027-02-28');
  assert.equal(plusMonths('2028-01-31', 1), '2028-02-29');
  assert.equal(plusMonths('2026-11-30', 3), '2027-02-28');
  assert.equal(plusMonths('nope', 1), null);
  assert.equal(parkDateProblem('2026-12-02', '2026-12-02'), 'Pick a day after today.');
  assert.equal(parkDateProblem('2026-12-03', '2026-12-02'), null);
  assert.equal(parkDateProblem('2027-06-03', '2026-12-02'), null);
  assert.equal(parkDateProblem('2027-06-04', '2026-12-02'), 'The date must be within six months.');
  assert.equal(parkDateProblem('', '2026-12-02'), 'Pick the day it comes back.');
  assert.equal(parkDateProblem('3/1/2027', '2026-12-02'), 'Pick the day it comes back.');
});

check('D143 BB12e: the scoreboard words — the dollar part only with money; nothing parked means no row', () => {
  const fmt$ = (n) => `$${n.toLocaleString('en-US')}`;
  const fmtD = (d) => `D(${d})`;
  const sb = { backburner: { count: 6, next_until: '2027-02-15' } };
  assert.equal(backburnerLine(sb, { backburner_value: 84200 }, fmt$, fmtD), '6 leads · $84,200 · next back D(2027-02-15)');
  assert.equal(backburnerLine(sb, null, fmt$, fmtD), '6 leads · next back D(2027-02-15)', 'service: no money block, no dollar');
  assert.equal(backburnerLine(sb, {}, fmt$, fmtD), '6 leads · next back D(2027-02-15)', 'absent value is not $0');
  assert.equal(backburnerLine({ backburner: { count: 1, next_until: null } }, { backburner_value: 0 }, fmt$, fmtD), '1 lead · $0');
  assert.equal(backburnerLine({ backburner: { count: 0, next_until: null } }, { backburner_value: 0 }, fmt$, fmtD), null);
  assert.equal(backburnerLine({}, null, fmt$, fmtD), null, 'a pre-D143 scoreboard draws no row');
});

check('D143 BB12f: no map pin for a parked lead (map.js reads status OPEN, untouched)', () => {
  const geo = { lat: 43.1, lng: -88.5, precision: 'street', in_wi: true };
  const snap = { leads: [lead({ lead: 'L1', geo }), BB({ lead: 'L20', geo, backburner: { until: '2027-03-01' } })] };
  const { pins, off } = mapCollect(snap);
  assert.deepEqual(pins.filter((p) => p.kind === 'lead').map((p) => p.id), ['L1']);
  assert.ok(!off.some((p) => p.id === 'L20'), 'not on the off-map list either');
});

check('D143 BB12c: no Revise and no Out of territory on a parked lead (composer.js reads status OPEN, untouched)', () => {
  const tracked = { number: 'Q2001', status: 'SENT', pdf: '/q/' + 'a'.repeat(32) + '.pdf' };
  const l = BB({ lead: 'L20', interest: 'RENTAL', quote: tracked, backburner: { until: '2027-03-01' } });
  assert.equal(reviseTarget(l, [], 'sales'), null);
  assert.equal(reviseTarget({ ...l, status: 'OPEN' }, [], 'sales'), 'Q2001', 'the same lead, open, would revise');
  const summary = { lost_reasons: ['OUT-OF-AREA'] };
  assert.equal(canDecline(l, 'sales', summary), false);
  assert.equal(canDecline({ ...l, status: 'OPEN' }, 'sales', summary), true);
});

check('D143: the customer card lists OPEN leads only — a parked lead is not drawn there (customers.js untouched)', () => {
  const snap = { leads: [lead({ lead: 'L1', customer: 'Acme Foods' }), BB({ lead: 'L20', customer: 'Acme Foods', backburner: { until: '2027-03-01' } })] };
  assert.deepEqual(onTracker(snap, { name: 'Acme Foods' }).leads.map((l) => l.lead), ['L1']);
});

console.log(`\n${passed} checks passed.`);
