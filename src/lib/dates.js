/**
 * Date parsing and style-specific date formatting.
 *
 * Dates arrive from the wild — `<meta property="article:published_time">` gives ISO 8601,
 * `citation_publication_date` gives `2026/03/11`, JSON-LD gives anything, and visible page text
 * gives "March 11, 2026". They all have to land in one representation.
 *
 * That representation is CSL's `date-parts`: `[year]`, `[year, month]`, or `[year, month, day]`,
 * with month and day 1-based. Partial dates are first-class, because a page that says only
 * "2026" genuinely only says 2026 and padding it to January 1st would be inventing precision.
 *
 * Anything unparseable returns null. This module never guesses — see CLAUDE.md rule 2.
 *
 * Pure. No Chrome APIs, no DOM.
 */

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/**
 * MLA 9 abbreviates every month whose name is longer than four letters.
 * May, June, and July stay whole; September is "Sept." and not "Sep."
 */
const MLA_MONTHS = [
  'Jan.', 'Feb.', 'Mar.', 'Apr.', 'May', 'June',
  'July', 'Aug.', 'Sept.', 'Oct.', 'Nov.', 'Dec.',
];

const MONTH_LOOKUP = new Map();
MONTH_NAMES.forEach((name, i) => {
  const n = i + 1;
  MONTH_LOOKUP.set(name.toLowerCase(), n);
  MONTH_LOOKUP.set(name.slice(0, 3).toLowerCase(), n);
});
MONTH_LOOKUP.set('sept', 9); // common four-letter abbreviation

// A plausible publication year. Rejects a "year" that is really a page number, a port, or a
// Unix timestamp that lost its formatting.
const MIN_YEAR = 1400;
const MAX_YEAR = 2200;

/**
 * Parse a date string into CSL date-parts.
 * @param {string|null|undefined} input
 * @returns {number[]|null} [y] | [y,m] | [y,m,d], or null if nothing reliable could be read
 */
export function parseDateParts(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (!s) return null;

  // ISO 8601 and its common relatives: 2026-03-11, 2026-03-11T14:22:09Z, 2026/03/11, 2026-03,
  // 2026. Anchored so "3 of 2026" doesn't match.
  const iso = /^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?(?:[T\s].*)?$/.exec(s);
  if (iso) {
    return build(Number(iso[1]), iso[2] && Number(iso[2]), iso[3] && Number(iso[3]));
  }

  // "March 11, 2026" / "Mar. 11 2026" / "March 2026"
  const monthFirst = /^([A-Za-z]{3,9})\.?\s+(?:(\d{1,2})(?:st|nd|rd|th)?,?\s+)?(\d{4})$/.exec(s);
  if (monthFirst) {
    const month = MONTH_LOOKUP.get(monthFirst[1].toLowerCase());
    if (month) return build(Number(monthFirst[3]), month, monthFirst[2] && Number(monthFirst[2]));
  }

  // "11 March 2026" / "11 Mar. 2026"
  const dayFirst = /^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$/.exec(s);
  if (dayFirst) {
    const month = MONTH_LOOKUP.get(dayFirst[2].toLowerCase());
    if (month) return build(Number(dayFirst[3]), month, Number(dayFirst[1]));
  }

  // US numeric: 3/11/2026. Ambiguous with D/M/Y by nature, so it is read as the US order that
  // dominates the sources this tool sees, and only when the first field cannot be a day-of-month
  // beyond 12 — if it can, the reading is unambiguous and taken as D/M/Y.
  const numeric = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(s);
  if (numeric) {
    const a = Number(numeric[1]);
    const b = Number(numeric[2]);
    const year = Number(numeric[3]);
    if (a > 12 && b <= 12) return build(year, b, a);
    if (a <= 12) return build(year, a, b);
    return null;
  }

  return null;
}

function build(year, month, day) {
  if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) return null;
  if (month == null || Number.isNaN(month)) return [year];
  if (!Number.isInteger(month) || month < 1 || month > 12) return [year];
  if (day == null || Number.isNaN(day)) return [year, month];
  if (!Number.isInteger(day) || day < 1 || day > daysInMonth(year, month)) return [year, month];
  return [year, month, day];
}

function daysInMonth(year, month) {
  return [31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

function isLeap(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

/**
 * Wrap date-parts in a CSL date object, or return null so the field can be omitted entirely.
 * @param {number[]|null} parts
 */
export function toCslDate(parts) {
  return parts && parts.length ? { 'date-parts': [parts] } : null;
}

/** Pull date-parts back out of a CSL date object, tolerating a missing or malformed one. */
export function fromCslDate(date) {
  const parts = date && date['date-parts'] && date['date-parts'][0];
  return Array.isArray(parts) && parts.length ? parts.map(Number) : null;
}

/** ISO 8601 date, as precise as the source was: `2026`, `2026-03`, `2026-03-11`. */
export function formatIso(parts) {
  if (!parts || !parts.length) return '';
  const [y, m, d] = parts;
  if (m == null) return String(y);
  if (d == null) return `${y}-${pad(m)}`;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** MLA 9: `11 Mar. 2026`, `Mar. 2026`, `2026`. */
export function formatMla(parts) {
  if (!parts || !parts.length) return '';
  const [y, m, d] = parts;
  if (m == null) return String(y);
  if (d == null) return `${MLA_MONTHS[m - 1]} ${y}`;
  return `${d} ${MLA_MONTHS[m - 1]} ${y}`;
}

/** APA 7: `2026, March 11`, `2026, March`, `2026` — the parenthesis is the caller's. */
export function formatApa(parts) {
  if (!parts || !parts.length) return '';
  const [y, m, d] = parts;
  if (m == null) return String(y);
  if (d == null) return `${y}, ${MONTH_NAMES[m - 1]}`;
  return `${y}, ${MONTH_NAMES[m - 1]} ${d}`;
}

/** Chicago: `March 11, 2026`, `March 2026`, `2026`. */
export function formatChicago(parts) {
  if (!parts || !parts.length) return '';
  const [y, m, d] = parts;
  if (m == null) return String(y);
  if (d == null) return `${MONTH_NAMES[m - 1]} ${y}`;
  return `${MONTH_NAMES[m - 1]} ${d}, ${y}`;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

export { MONTH_NAMES, MLA_MONTHS };
