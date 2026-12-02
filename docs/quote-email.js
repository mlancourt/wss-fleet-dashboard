/* D83 — the quote email, ONE template for two callers.
 *
 * The Worker renders it to send (worker.js → Resend) and the composer renders
 * it to preview (composer.js). Same function, same inputs, so what Kevin sees
 * on his phone is what the customer gets — that is the whole reason this file
 * is shared rather than written twice.
 *
 * Pure: no DOM, no fetch, no Date parsing of business dates (CLAUDE.md rule 7 —
 * a date-only string is rendered by string surgery, never `new Date("YYYY-MM-DD")`).
 * Money is computed in integer cents and only formatted at the edge.
 */

export const QUOTE_LINE_KINDS = ['machine', 'rental', 'addon', 'text', 'freight'];   // D100 (2026-10-15): rental + addon
// D100 — the rental terms, in the Rental-Rate-Matrix's order. `lt6` / `lt12` are the signed-commitment tiers (per 28-day cycle).
export const RENTAL_TERMS = ['day', 'weekend', 'week', 'month', 'lt6', 'lt12'];
export const TERM_LABEL = { day: 'day', weekend: 'weekend', week: 'week', month: 'month (28 days)', lt6: '28-day cycle · 6-month commitment', lt12: '28-day cycle · 12-month commitment' };
export const TERM_SHORT = { day: 'day', weekend: 'weekend', week: 'week', month: 'month', lt6: '6-mo', lt12: '12-mo' };
export const SHORT_TERMS = new Set(['day', 'weekend']);    // the 20% delivery / pick-up surcharge (matrix rule 2)
/** The standing rental notes (Rental-Rate-Matrix.md "Additional Fees & Policies" + quoting rules 11–12), word for word. */
export const RENTAL_NOTES = [
  'Hands-on operator instructions are provided at delivery at no additional charge.',
  'Charger included with battery-powered equipment.',
  'A monthly rental covers 28 days (20 working days + 8 weekend days).',
  'Floor cleaning solution and pads are not included unless listed above — available from WSS.',
  'A $250 fee applies if equipment is returned with liquid in the tanks or in an excessively dirty condition.',
  'Self-pickup at our Ixonia shop waives delivery and pick-up fees (requires a dock-height truck, lift-gate, or approved trailer).',
];
export const RENTAL_NOTES_HEAD = 'Rental terms';
// D94 (2026-10-14): no tax rate on a quote. WI is 5% + the ship-to COUNTY (Waukesha 5.0 · Jefferson 5.5 ·
// Milwaukee Co. 5.9 · City of Milwaukee 7.9) and the invoice computes it automatically, so a quoted rate was
// a guess that the invoice then contradicted. The quote states the pre-tax total and says tax is added.
export const DEFAULT_VALID_DAYS = 30;      // Q3
export const NUMBER_PLACEHOLDER = 'Q----'; // the number is minted at send

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

export const esc = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Dollars (number) → integer cents. Non-numbers are 0 — the Worker refuses them before here. */
export const toCents = (n) => (typeof n === 'number' && isFinite(n) ? Math.round(n * 100) : 0);

/** 1299540 → "$12,995.40". Always to the cent: a quote is a number someone will check. */
export function fmtCents(c) {
  const neg = c < 0;
  const abs = Math.abs(Math.round(c));
  const dollars = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}$${dollars}.${String(abs % 100).padStart(2, '0')}`;
}
export const fmtUsd = (n) => fmtCents(toCents(n));

/** "2026-10-08" → "October 8, 2026". String surgery only. */
export function longDate(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  if (!m) return String(ymd || '');
  return `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
}

/**
 * Totals, server-side truth (spec v1.1 §3 step 1): a machine line's per-unit
 * price is `unit` + Σ option units — options are per machine, so they multiply
 * by qty too; subtotal = Σ qty·line_unit. D94: no tax is computed — `tax` is
 * always 0, `total` = subtotal, `tax_rate` null; `taxOn` only picks the wording
 * (taxable → "plus applicable WI sales tax", exempt → the certificate line).
 * The keys stay so the engine's Q file and the stored result keep their shape.
 */
export const lineUnitCents = (l) => toCents(l && l.unit) + ((l && l.options) || []).reduce((n, o) => n + toCents(o && o.unit), 0);

export function quoteTotals(lines, taxOn) {   // eslint-disable-line no-unused-vars — taxOn is wording, not math (D94)
  let sub = 0;
  for (const l of lines || []) {
    const qty = Number.isInteger(l && l.qty) ? l.qty : 1;
    sub += qty * lineUnitCents(l);
  }
  return { subtotal: sub / 100, tax: 0, total: sub / 100, tax_rate: null };
}

/** "$5,433" when whole dollars, "$5,433.50" otherwise — the Machinio wording inside a line. */
export function fmtWhole(c) {
  return Math.round(c) % 100 === 0 ? fmtCents(c).replace(/\.00$/, '') : fmtCents(c);
}

/**
 * One block per line, worded the way WSS has quoted on Machinio for five years
 * (spec v1.1 §3 step 3, Machinio-Quote-Example-300160):
 *
 *   Kodiak K12 Walk-Behind Floor Scrubber (20" Disk)          (title, bold)
 *   #K12-20PA (NEW)                                           (D136: "(USED)" then "Serial N" on a used unit)
 *   ($5,433 MSRP)                                             (D136: "($X asking)" on a used unit)
 *   Discount applied: −$543                                   (only when > 0)
 *   Options:
 *   K12-010 115ah AGM (2x) / Onboard Charger (+$135)          ((included) at $0)
 *   Subtotal: $5,025                                          (per unit)
 *   Delivery included.                                        (the line note)
 *
 * → [{ kind, title, detail: [{text, tone}], qty, rate (cents, per unit), amount (cents) }]
 * The email, the PDF and the composer's preview all draw from this, so they cannot disagree.
 */
export function lineBlocks(lines) {
  return (lines || []).map((l) => {
    const qty = Number.isInteger(l && l.qty) ? l.qty : 1;
    const each = lineUnitCents(l);
    const detail = [];
    if (l.kind === 'rental') {
      // D100: "#XR-40D (RENTAL)" · "Rental rate: $490 per day" (+ "(list $X)" when Kevin changed it off the matrix) · the
      // other terms for the same unit (matrix rule 10, from `matrix`) · the note. qty = how many periods.
      if (l.model) detail.push({ text: `#${l.model} (RENTAL)`, tone: 'sub' });
      const term = TERM_LABEL[l.term] || l.term || 'period';
      const rate = typeof l.list === 'number' ? toCents(l.list) : null;
      detail.push({ text: `Rental rate: ${fmtWhole(toCents(l.unit))} per ${term}${rate != null && rate !== toCents(l.unit) ? ` (list ${fmtWhole(rate)})` : ''}`, tone: 'plain' });
      const others = RENTAL_TERMS.filter((t) => t !== l.term && l.matrix && typeof l.matrix[t] === 'number')
        .map((t) => `${fmtWhole(toCents(l.matrix[t]))}/${TERM_SHORT[t]}`);
      if (others.length) detail.push({ text: `Other terms available: ${others.join(' · ')}`, tone: 'plain' });
    }
    if (l.kind === 'addon' && l.stock) detail.push({ text: `#${l.stock}`, tone: 'sub' });
    if (l.kind === 'machine') {
      // D136 UQ6: a used unit (`condition: 'used'`, filled from the catalog — never the phone) reads
      // "#Z30 (USED)" · "Serial 900001" · "($14,500 asking)". Any other machine line is worded as it always was.
      const used = l.condition === 'used';
      if (l.model) detail.push({ text: `#${l.model} (${used ? 'USED' : 'NEW'})`, tone: 'sub' });
      if (used && l.serial) detail.push({ text: `Serial ${l.serial}`, tone: 'sub' });
      const list = typeof l.list === 'number' ? toCents(l.list) : null;
      const disc = typeof l.discount === 'number' ? toCents(l.discount) : 0;
      if (list != null) detail.push({ text: `(${fmtWhole(list)} ${used ? 'asking' : 'MSRP'})`, tone: 'plain' });
      if (disc > 0) detail.push({ text: `Discount applied: −${fmtWhole(disc)}`, tone: 'plain' });
      const opts = l.options || [];
      if (opts.length) {
        detail.push({ text: 'Options:', tone: 'plain' });
        for (const o of opts) {
          const c = toCents(o.unit);
          detail.push({ text: `${o.part ? `${o.part} ` : ''}${o.description || ''} (${c === 0 ? 'included' : `+${fmtWhole(c)}`})`, tone: 'opt' });
        }
      }
      detail.push({ text: `Subtotal: ${fmtWhole(each)}`, tone: 'strong' });
    }
    if (l.note) detail.push({ text: String(l.note), tone: 'note' });
    return { kind: l.kind, title: l.description || '', detail, qty, rate: each, amount: qty * each };
  });
}

/** The default subject. D142 RQ6: a revision reads "Revised Quote" — the only change; an ordinary quote's is as it was. */
export const defaultSubject = (number, title, revised = false) =>
  `Wisconsin Scrub & Sweep — ${revised ? 'Revised Quote' : 'Quote'} ${number || NUMBER_PLACEHOLDER}${title ? ` · ${title}` : ''}`;

/**
 * D142 RQ8: the one line a revised quote carries — "Revised quote — replaces Q2051 of December 1, 2026." —
 * above the email's line table, in the text part, and (as REPLACES · Q2051) in the PDF header. `revises` =
 * {number, date}; the date is the OLD quote's, read by the Worker from its own record (never the phone's).
 * → the sentence, or '' when there is nothing to replace (the quote then renders exactly as before D142).
 */
export function revisesLine(revises) {
  const n = revises && typeof revises.number === 'string' ? revises.number.trim() : '';
  if (!n) return '';
  const d = /^\d{4}-\d{2}-\d{2}$/.test(String(revises.date || '')) ? ` of ${longDate(revises.date)}` : '';
  return `Revised quote — replaces ${n}${d}.`;
}

/**
 * The terms block (spec v1.1 §6) — WSS's own footer text from the Machinio quotes, word for word,
 * plus one validity sentence. The sentences are constants here; the address / phone / email come from
 * the catalog's `business` block (the same _Site-Settings.md values the website renders — never hard-coded).
 * → paragraphs, in order.
 */
export function quoteTerms(business = null) {
  const b = business || {};
  const name = b.name || 'Wisconsin Scrub & Sweep';
  const where = [b.street, b.city_line].filter(Boolean).join(', ');
  return [
    'Thank you for your business! We accept credit cards and ACH payments for most transactions. '
      + `For account customers, checks can be mailed to ${name}${where ? `, ${where}` : ''}, within specified billing terms.`,
    'Thank you for the opportunity to provide you with a quote! If you approve of this estimate, please respond directly to this email, '
      + 'and we will process your order.'
      + (b.phone || b.email ? ` If you have any questions, please give us a call${b.phone ? ` at ${b.phone}` : ''}${b.email ? ` or email us: ${b.email}` : ''}` : ''),
    'Prices are valid through the date shown above and do not include sales tax unless shown. Photos may show optional equipment; the quote lines above list exactly what is included.',
    `The ${name} Team`,
  ];
}

/** The PDF + email footer line (spec v1.1 §3 step 3). */
export const FOOTER_LINE = 'A Local, Veteran-Owned Company';
/** Where the email banner lives (spec v1.1 §3 step 4): the Tracker's Pages origin. */
export const BANNER_PATH = 'assets/wss-banner-1200.png';

export const TAX_NOTE_LINE = 'Plus applicable WI sales tax — added at invoicing';   // D94: taxable quotes
export const TAX_EXEMPT_LINE = 'Tax not included — exempt certificate on file';

/** The signature block (spec v1.1 §6b): name · title (if any) · Wisconsin Scrub & Sweep · phone · email. */
export function signatureLines(sender, business = null) {
  const s = sender || {};
  return [s.name, s.title, (business && business.name) || 'Wisconsin Scrub & Sweep', s.phone, s.mailbox].filter((x) => typeof x === 'string' && x.trim());
}

/* ---- v1.3 (D91) — the listing block -------------------------------------
 * A catalog machine line with `listing !== false` carries the machine's photo,
 * specs and description — the way Machinio's quotes carried the listing. The
 * full record (`specs[]`, `description`) is read by `key` from the catalog: the
 * Worker passes it at send, the composer passes the one GET /api/catalog/<key>
 * returned, so the preview card is the card that sends.
 */
export const LISTING_SPECS_IN_EMAIL = 6;
export const LISTING_LEAD_MAX = 320;
export const LISTING_PDF_NOTE = 'Full specifications and description are on the quote PDF.';
// The image/link must be ours. Machinio's CDN dies the day Machinio stops serving it (spec §2.3 v1.3).
const FOREIGN_HOST = /machineryhost/i;
export const safeListingUrl = (u) => (typeof u === 'string' && /^https?:\/\//i.test(u) && !FOREIGN_HOST.test(u) ? u : null);

/**
 * lines + {key → full catalog machine} → one listing per line that gets one, in line order:
 * { key, title, model, image, url, specs: [{k, v}], description }. A record with nothing to show
 * (no url, no specs, no description — a pre-v1.3 catalog) draws nothing, so the output stays the v1.2 one.
 */
export function quoteListings(lines, listings) {
  if (!listings) return [];
  const out = [];
  for (const l of lines || []) {
    if (!l || (l.kind !== 'machine' && l.kind !== 'rental') || !l.key || l.listing === false) continue;   // D100: rentals carry their listing too
    const m = Object.prototype.hasOwnProperty.call(listings, l.key) ? listings[l.key] : null;
    if (!m || typeof m !== 'object') continue;
    const specs = (Array.isArray(m.specs) ? m.specs : [])
      .filter((x) => x && typeof x.k === 'string' && x.k.trim() && x.v != null && String(x.v).trim())
      .map((x) => ({ k: x.k.trim(), v: String(x.v).trim() }));
    const description = typeof m.description === 'string' ? m.description.trim() : '';
    const url = safeListingUrl(m.url);
    if (!url && !specs.length && !description) continue;
    out.push({ key: l.key, title: m.title || l.description || '', model: l.model || m.model || '', image: safeListingUrl(m.image), url, specs, description });
  }
  return out;
}

/** The description's first paragraph: cut at the first blank line or bullet, ≤ 320 chars + "…". */
export function leadParagraph(description, max = LISTING_LEAD_MAX) {
  const lines = [];
  for (const ln of String(description || '').split(/\r?\n/)) {
    if (!ln.trim()) { if (lines.length) break; continue; }
    if (/^\s*[-•*]\s/.test(ln)) break;
    lines.push(ln.trim());
  }
  const p = lines.join(' ').replace(/\s+/g, ' ').trim();
  if (p.length <= max) return p;
  const cut = p.slice(0, max);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.–—-]+$/, '')}…`;
}

function listingCardHtml(c, red) {
  const specs = c.specs.slice(0, LISTING_SPECS_IN_EMAIL);
  const lead = leadParagraph(c.description);
  const photo = c.image
    ? `<td width="180" valign="top" style="padding:0 14px 0 0;width:180px"><img src="${esc(c.image)}" width="180" alt="${esc(c.title)}" style="display:block;width:180px;max-width:180px;height:auto;border:0"></td>`
    : '';
  return `
  <tr><td style="padding:14px 18px 0 18px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e6e6e6;border-radius:6px"><tr><td style="padding:12px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${photo}
        <td valign="top" style="font-size:13px;line-height:1.45;color:#333">
          <div style="font-size:15px;font-weight:bold;color:#1a1a1a">${esc(c.title)}</div>${c.model ? `
          <div style="color:#666;font-size:12px;margin-top:2px">#${esc(c.model)}</div>` : ''}${specs.length ? `
          <div style="margin-top:8px">${specs.map((s) => `<div><span style="color:#666">${esc(s.k)}:</span> ${esc(s.v)}</div>`).join('')}</div>` : ''}${lead ? `
          <p style="margin:8px 0 0 0">${esc(lead)}</p>` : ''}${c.url ? `
          <div style="margin-top:8px"><a href="${esc(c.url)}" style="color:${red};font-weight:bold;text-decoration:none">Full listing →</a></div>` : ''}
        </td>
      </tr></table>
    </td></tr></table>
  </td></tr>`;
}

/** D100: any rental line on the quote → the standing rental notes ride under the line table (email + PDF + preview). */
export const hasRental = (lines) => (lines || []).some((l) => l && l.kind === 'rental');

/** Plain-text note → paragraphs. Blank lines split; single newlines become <br>. */
function noteHtml(note) {
  return String(note || '').trim().split(/\n\s*\n/).filter(Boolean)
    .map((p) => `<p style="margin:0 0 14px 0;line-height:1.5">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
}

/* ---- the email's frame, shared by the quote (D83) and the out-of-territory decline (D137) ----
 * Lifted out of renderQuoteEmail unchanged (its output is byte for byte what it was) so the decline
 * reuses the banner, the signature block and the shell rather than copying them. */
const BRAND_RED = '#B71C1C';

/** The outer tables around the rows; `after` sits under them (the quote's open pixel, or nothing). */
function emailShell(rows, after = '') {
  return `<!doctype html>
<html><body style="margin:0;padding:0;background:#f4f4f4">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4"><tr><td align="center" style="padding:16px 8px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;background:#ffffff;font-family:Helvetica,Arial,sans-serif;color:#1a1a1a">
${rows}
</table>
</td></tr></table>
${after}
</body></html>`;
}

/** The WSS banner row (spec v1.1 §3 step 4): the image when there is a URL, the name in white otherwise. */
function bannerRowHtml(bannerUrl, business) {
  const name = (business && business.name) || 'Wisconsin Scrub & Sweep';
  return `  <tr><td style="padding:0;background:${BRAND_RED}">${bannerUrl
    ? `<img src="${esc(bannerUrl)}" width="600" alt="${esc(name)}" style="display:block;width:100%;max-width:600px;height:auto;border:0;color:#ffffff;font-size:18px;font-weight:bold">`
    : `<div style="color:#ffffff;padding:14px 18px;font-size:18px;font-weight:bold">${esc(name)}</div>`}</td></tr>`;
}

/** The signature row: signatureLines(), the name bold and the mailbox a mailto link. */
function signatureRowHtml(sender, business) {
  const s = sender || {};
  return `  <tr><td style="padding:0 18px 16px 18px;font-size:15px;line-height:1.5">
    ${signatureLines(s, business).map((x, i) => (i === 0 ? `<strong>${esc(x)}</strong>` : x === s.mailbox ? `<a href="mailto:${esc(x)}" style="color:${BRAND_RED}">${esc(x)}</a>` : esc(x))).join('<br>')}
  </td></tr>`;
}

/**
 * q = { number, date, expires, valid_days, customer, contact, to, subject,
 *       sender: {name, mailbox, phone}, lines, tax, tax_rate, note,
 *       pdf_url, pixel_url, business, listings? }   (listings: v1.3 — {catalog key → full machine})
 * → { html, text }. Table-based, inline styles only, no external CSS or
 * images except the open pixel — which goes LAST and only when given (the
 * preview passes none, so a preview can never fire an "Opened").
 */
export function renderQuoteEmail(q) {
  const t = quoteTotals(q.lines, !!q.tax);
  const blocks = lineBlocks(q.lines);
  const number = q.number || NUMBER_PLACEHOLDER;
  const sender = q.sender || {};
  const pdf = q.pdf_url || '#';
  const red = '#B71C1C';
  const cell = 'padding:8px 6px;border-bottom:1px solid #e6e6e6;font-size:14px;vertical-align:top';
  const num = `${cell};text-align:right;white-space:nowrap`;

  const toneCss = { sub: 'color:#666;font-size:12px', plain: 'color:#333;font-size:13px', opt: 'color:#333;font-size:13px;padding-left:10px',
    strong: 'color:#1a1a1a;font-size:13px;font-weight:bold', note: 'color:#555;font-size:13px;font-style:italic' };
  const lineHtml = blocks.map((r) => `
      <tr>
        <td style="${cell}"><strong>${esc(r.title)}</strong>${r.detail.map((d) => `<div style="${toneCss[d.tone]};margin-top:2px">${esc(d.text)}</div>`).join('')}</td>
        <td style="${num}">${r.qty}</td>
        <td style="${num}">${fmtCents(r.rate)}</td>
        <td style="${num}">${fmtCents(r.amount)}</td>
      </tr>`).join('');

  // v1.3: listing cards under the line table — only when there are any, so a quote without them is the v1.2 email byte for byte.
  const cards = quoteListings(q.lines, q.listings);
  const cardsHtml = cards.length
    ? `${cards.map((c) => listingCardHtml(c, red)).join('')}
  <tr><td style="padding:10px 18px 0 18px;font-size:12px;color:#666">${esc(LISTING_PDF_NOTE)}</td></tr>`
    : '';

  // D100: the rental notes, once, under the totals — only when a rental line is on the quote.
  const notesHtml = hasRental(q.lines)
    ? `
  <tr><td style="padding:12px 18px 0 18px;font-size:12px;line-height:1.5;color:#555">
    <div style="font-weight:bold;color:#1a1a1a;margin-bottom:4px">${esc(RENTAL_NOTES_HEAD)}</div>
    ${RENTAL_NOTES.map((n) => `<div>• ${esc(n)}</div>`).join('')}
  </td></tr>`
    : '';

  const totRow = (label, value, strong) => `
      <tr>
        <td colspan="3" style="padding:6px;text-align:right;font-size:14px${strong ? ';font-weight:bold' : ''}">${esc(label)}</td>
        <td style="padding:6px;text-align:right;white-space:nowrap;font-size:14px${strong ? ';font-weight:bold' : ''}">${esc(value)}</td>
      </tr>`;

  // D142 RQ8: one line above the line table on a revision — absent otherwise, so the email is byte for byte as before.
  const rev = revisesLine(q.revises);
  const revHtml = rev ? `
  <tr><td style="padding:0 18px 8px 18px;font-size:14px;font-weight:bold;color:#1a1a1a">${esc(rev)}</td></tr>` : '';

  const html = emailShell(`${bannerRowHtml(q.banner_url, q.business)}
  <tr><td style="padding:18px 18px 4px 18px;font-size:13px;color:#555">
    QUOTE <strong style="color:#1a1a1a">${esc(number)}</strong> · ${esc(longDate(q.date))} · valid through ${esc(longDate(q.expires))}
  </td></tr>
  <tr><td style="padding:12px 18px 0 18px;font-size:15px">${noteHtml(q.note)}</td></tr>${revHtml}
  <tr><td style="padding:4px 12px 0 12px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
      <tr>
        <th align="left" style="padding:6px;font-size:12px;color:#666;border-bottom:2px solid ${red}">Description</th>
        <th align="right" style="padding:6px;font-size:12px;color:#666;border-bottom:2px solid ${red}">Qty</th>
        <th align="right" style="padding:6px;font-size:12px;color:#666;border-bottom:2px solid ${red}">Rate</th>
        <th align="right" style="padding:6px;font-size:12px;color:#666;border-bottom:2px solid ${red}">Amount</th>
      </tr>${lineHtml}
      ${totRow('Subtotal', fmtUsd(t.subtotal))}
      ${totRow(q.tax ? TAX_NOTE_LINE : TAX_EXEMPT_LINE, '—')}
      ${totRow('Total', fmtUsd(t.total), true)}
    </table>
  </td></tr>${notesHtml}${cardsHtml}
  <tr><td align="center" style="padding:22px 18px">
    <a href="${esc(pdf)}" style="display:inline-block;background:${red};color:#ffffff;text-decoration:none;font-weight:bold;font-size:16px;padding:14px 22px;border-radius:6px">View / download quote (PDF)</a>
  </td></tr>
${signatureRowHtml(sender, q.business)}
  <tr><td style="padding:12px 18px 6px 18px;font-size:11px;line-height:1.5;color:#777;border-top:1px solid #e6e6e6">${quoteTerms(q.business).map((p) => `<p style="margin:0 0 8px 0">${esc(p)}</p>`).join('')}</td></tr>
  <tr><td align="center" style="padding:4px 18px 18px 18px;font-size:12px;color:#555">${esc(FOOTER_LINE)}</td></tr>`,
  q.pixel_url ? `<img src="${esc(q.pixel_url)}" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px">` : '');

  const pad = (s, n) => (s.length >= n ? s : s + ' '.repeat(n - s.length));
  const textLines = blocks.map((r) => [r.title, ...r.detail.map((d) => `  ${d.text}`), `  ${r.qty} x ${fmtCents(r.rate)} = ${fmtCents(r.amount)}`].join('\n'));
  const text = [
    `QUOTE ${number} · ${longDate(q.date)} · valid through ${longDate(q.expires)}`,
    '',
    String(q.note || '').trim(),
    '',
    ...(rev ? [rev, ''] : []),
    ...textLines,
    '',
    `${pad('Subtotal:', 12)} ${fmtUsd(t.subtotal)}`,
    q.tax ? TAX_NOTE_LINE : TAX_EXEMPT_LINE,
    `${pad('Total:', 12)} ${fmtUsd(t.total)}`,
    '',
    ...(hasRental(q.lines) ? [RENTAL_NOTES_HEAD, ...RENTAL_NOTES.map((n) => `  - ${n}`), ''] : []),
    ...cards.flatMap((c) => [c.title, ...(c.model ? [`#${c.model}`] : []), ...c.specs.slice(0, LISTING_SPECS_IN_EMAIL).map((x) => `  ${x.k}: ${x.v}`), ...(c.url ? [c.url] : []), '']),
    ...(cards.length ? [LISTING_PDF_NOTE, ''] : []),
    `View / download the quote (PDF): ${pdf}`,
    '',
    signatureLines(sender, q.business).join('\n'),
    '',
    ...quoteTerms(q.business).flatMap((p) => [p, '']),
    FOOTER_LINE,
  ].join('\n');

  return { html, text, totals: t };
}

/* ---- D137 — the out-of-territory decline ---------------------------------
 * A rental request from outside the delivery area: a short, kind no and an
 * offer to quote a purchase, sent from the rep's mailbox as the lead closes
 * LOST / OUT-OF-AREA. ONE template for two callers, like the quote: the lead
 * page's sheet previews it and the Worker sends it (preview = send). No PDF,
 * no link, no pixel, no number. The rep's signature is NOT in the message box —
 * the render appends the quote's signature row, under the quote's banner.
 */
export const DECLINE_SUBJECT = 'Your rental request — Wisconsin Scrub & Sweep';
export const DECLINE_PLACE_MAX = 40;
export const DECLINE_PLACE_FALLBACK = 'your location';

/** The place the email names: the lead's `site` when it is set, has no digit and is ≤ 40 characters; else "your location". */
export function declinePlace(site) {
  const s = typeof site === 'string' ? site.trim() : '';
  return s && !/\d/.test(s) && s.length <= DECLINE_PLACE_MAX ? s : DECLINE_PLACE_FALLBACK;
}

/** lead → {subject, body}: the sheet's pre-fill, editable before it sends. */
export function declinePrefill(lead) {
  const l = lead || {};
  const first = String(l.contact == null ? '' : l.contact).trim().split(/\s+/)[0] || '';
  const body = [
    first ? `Hi ${first},` : 'Hello,',
    '',
    `Thanks for reaching out about a rental. Unfortunately ${declinePlace(l.site)} is outside our local rental delivery area, so we're not able to help with this one. Sorry about that.`,
    '',
    "If you're ever looking to purchase a machine, we'd be glad to put a quote together. We sell and ship new and used Factory Cat and Kodiak scrubbers and sweepers. Just reply to this email.",
  ].join('\n');
  return { subject: DECLINE_SUBJECT, body };
}

/**
 * {body, sender, banner_url?, business?} → {html, text}. The body is plain text: escaped, blank
 * lines → paragraphs (the quote note's rule). The banner on top and the signature under the
 * message are the quote email's own rows.
 */
export function renderDeclineEmail({ body, sender, banner_url = null, business = null } = {}) {
  const s = sender || {};
  const html = emailShell(`${bannerRowHtml(banner_url, business)}
  <tr><td style="padding:18px 18px 0 18px;font-size:15px">${noteHtml(body)}</td></tr>
${signatureRowHtml(s, business)}`);
  const text = [String(body || '').trim(), '', signatureLines(s, business).join('\n')].join('\n');
  return { html, text };
}
