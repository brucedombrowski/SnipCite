/**
 * Citation rendering: CSL-JSON in, formatted strings out.
 *
 * Hand-written rather than delegated to a CSL engine, because the whole extension is
 * dependency-free and must run airgapped (CLAUDE.md rule 1). The scope is deliberately narrow —
 * CSL type `webpage` — which is the only thing a browser extension ever captures.
 *
 * Output is PLAIN TEXT, with no markdown or HTML. Style guides italicize container titles, but
 * these strings land in CSV cells, JSON fields, and a corpus the citation checker scans, and
 * stray asterisks corrupt all three. Typography is the renderer's problem, not the data's.
 *
 * Fields that could not be extracted are simply absent from the output. Nothing is invented and
 * nothing is placeholdered — an MLA entry with no author legitimately begins with its title.
 * See docs/CITATION-RULES.md for the rules and the edge cases each style needs.
 *
 * Pure. No Chrome APIs, no DOM.
 */

import { fromCslDate, formatMla, formatApa, formatChicago } from './dates.js';

/**
 * @typedef {{family?: string, given?: string, literal?: string}} CslName
 * @typedef {{
 *   type?: string, title?: string, 'container-title'?: string, publisher?: string,
 *   author?: CslName[], issued?: object, accessed?: object, URL?: string
 * }} Csl
 */

/**
 * Render all three supported styles.
 * @param {Csl} csl
 * @returns {{mla9: string, apa7: string, chicagoNB: string}}
 */
export function renderCitations(csl) {
  const c = csl || {};
  return {
    mla9: renderMla9(c),
    apa7: renderApa7(c),
    chicagoNB: renderChicagoNB(c),
  };
}

/* ---------------------------------------------------------------- MLA 9 */

/**
 * MLA 9 web page:
 *   Author. "Page Title." Site Name, Publisher, Date, URL. Accessed 4 Oct. 2026.
 *
 * MLA 9 drops the URL scheme, and always welcomes an access date — which for a provenance tool
 * is the single most valuable element in the entry, so it is always included.
 */
export function renderMla9(csl) {
  const parts = [];

  const author = mlaAuthors(csl.author);
  if (author) parts.push(endSentence(author));

  const title = clean(csl.title);
  if (title) parts.push(quoted(title));

  // The middle of an MLA entry is one comma-joined run: container, publisher, date, location.
  const middle = [];
  const site = clean(csl['container-title']);
  // An organization is routinely both the author and the site name. MLA drops the element that
  // merely repeats, so "NASA. 'Open Source Policy.' NASA, 2026" loses the second NASA.
  if (site && site !== soleLiteral(csl.author)) middle.push(site);

  const publisher = clean(csl.publisher);
  // MLA omits a publisher that merely repeats the site name or the author.
  if (publisher && publisher !== site && publisher !== author) middle.push(publisher);

  const issued = formatMla(fromCslDate(csl.issued));
  if (issued) middle.push(issued);

  const url = stripScheme(csl.URL);
  if (url) middle.push(url);

  if (middle.length) parts.push(endSentence(middle.join(', ')));

  const accessed = formatMla(fromCslDate(csl.accessed));
  if (accessed) parts.push(`Accessed ${accessed}.`);

  return parts.join(' ').trim();
}

/**
 * MLA inverts the first author only.
 *   one   -> Dombrowski, Bruce.
 *   two   -> Dombrowski, Bruce, and Jane Smith.
 *   three+ -> Dombrowski, Bruce, et al.
 */
function mlaAuthors(authors) {
  const list = normalizeNames(authors);
  if (!list.length) return '';

  if (list.length === 1) return inverted(list[0]);
  if (list.length === 2) return `${inverted(list[0])}, and ${natural(list[1])}`;
  return `${inverted(list[0])}, et al`;
}

/* ---------------------------------------------------------------- APA 7 */

/**
 * APA 7 web page:
 *   Author, A. A. (2026, March 11). Page title. Site Name. URL
 *
 * Two deliberate departures from a naive reading of the manual:
 *
 *   - The title keeps the capitalization the page used. APA wants sentence case, but
 *     mechanically lowercasing a title mangles "NASA", "ISS", and every other acronym this tool
 *     is pointed at. Preserving the source is the lesser error, and it is consistent with never
 *     altering captured content.
 *   - A retrieval date appears only when there is no publication date, which is APA's actual
 *     rule. The capture timestamp is always available as `capturedAt` regardless.
 */
export function renderApa7(csl) {
  const parts = [];

  const author = apaAuthors(csl.author);
  const title = clean(csl.title);
  const issued = formatApa(fromCslDate(csl.issued));
  const date = issued ? `(${issued}).` : '(n.d.).';

  if (author) {
    parts.push(endSentence(author));
    parts.push(date);
    if (title) parts.push(endSentence(title));
  } else {
    // No author: the title moves into the author position, ahead of the date.
    if (title) parts.push(endSentence(title));
    parts.push(date);
  }

  const site = clean(csl['container-title']);
  // APA omits a site name that merely repeats the author.
  if (site && site !== author) parts.push(endSentence(site));

  const url = clean(csl.URL);
  if (url) {
    const accessed = formatChicago(fromCslDate(csl.accessed));
    parts.push(!issued && accessed ? `Retrieved ${accessed}, from ${url}` : url);
  }

  return parts.join(' ').trim();
}

/**
 * APA reduces given names to initials and inverts every author.
 *   one      -> Dombrowski, B.
 *   two      -> Dombrowski, B., & Smith, J.
 *   3 to 20  -> all listed, ampersand before the last
 *   21+      -> first 19, ellipsis, final author
 */
function apaAuthors(authors) {
  const list = normalizeNames(authors);
  if (!list.length) return '';

  const rendered = list.map(apaName);
  if (rendered.length === 1) return rendered[0];
  if (rendered.length <= 20) {
    return `${rendered.slice(0, -1).join(', ')}, & ${rendered[rendered.length - 1]}`;
  }
  return `${rendered.slice(0, 19).join(', ')}, ... ${rendered[rendered.length - 1]}`;
}

function apaName(name) {
  if (name.literal) return name.literal;
  const initials = (name.given || '')
    .split(/[\s.-]+/)
    .filter(Boolean)
    .map((w) => `${w[0].toUpperCase()}.`)
    .join(' ');
  return initials ? `${name.family}, ${initials}` : name.family;
}

/* ------------------------------------------------------- Chicago (notes-bibliography) */

/**
 * Chicago 17th, notes-bibliography style, bibliography entry for a web page:
 *   Author. "Page Title." Site Name. March 11, 2026. URL.
 *
 * Chicago asks for an access date when the source carries no publication or revision date, and
 * not otherwise — so that is exactly when it appears.
 */
export function renderChicagoNB(csl) {
  const parts = [];

  const author = chicagoAuthors(csl.author);
  if (author) parts.push(endSentence(author));

  const title = clean(csl.title);
  if (title) parts.push(quoted(title));

  const site = clean(csl['container-title']);
  if (site && site !== soleLiteral(csl.author)) parts.push(endSentence(site));

  const publisher = clean(csl.publisher);
  if (publisher && publisher !== site && publisher !== author) parts.push(endSentence(publisher));

  const issued = formatChicago(fromCslDate(csl.issued));
  if (issued) {
    parts.push(`${issued}.`);
  } else {
    const accessed = formatChicago(fromCslDate(csl.accessed));
    if (accessed) parts.push(`Accessed ${accessed}.`);
  }

  const url = clean(csl.URL);
  if (url) parts.push(endSentence(url));

  return parts.join(' ').trim();
}

/**
 * Chicago inverts the first author and lists the rest naturally.
 *   one to three -> all listed
 *   four to ten  -> all listed
 *   eleven+      -> first seven, then et al.
 */
function chicagoAuthors(authors) {
  const list = normalizeNames(authors);
  if (!list.length) return '';
  if (list.length === 1) return inverted(list[0]);

  // Past ten authors Chicago lists the first seven and abbreviates. "et al." stands in for the
  // remaining names, so it replaces the conjunction instead of trailing after it.
  if (list.length > 10) {
    const shown = list.slice(0, 7);
    return `${[inverted(shown[0]), ...shown.slice(1).map(natural)].join(', ')}, et al`;
  }

  const rendered = [inverted(list[0]), ...list.slice(1).map(natural)];
  return `${rendered.slice(0, -1).join(', ')}, and ${rendered[rendered.length - 1]}`;
}

/* ---------------------------------------------------------------- shared helpers */

/**
 * Coerce whatever the extractor produced into usable CSL names, discarding empties.
 * A name with no family part but some text becomes a literal (corporate) name, which is how
 * "NASA" and "Boeing Defense, Space & Security" survive intact.
 */
function normalizeNames(authors) {
  if (!Array.isArray(authors)) return [];
  const out = [];
  for (const a of authors) {
    if (!a) continue;
    if (typeof a === 'string') {
      const s = clean(a);
      if (s) out.push({ literal: s });
      continue;
    }
    const literal = clean(a.literal);
    if (literal) {
      out.push({ literal });
      continue;
    }
    const family = clean(a.family);
    const given = clean(a.given);
    if (family) out.push(given ? { family, given } : { family });
    else if (given) out.push({ literal: given });
  }
  return out;
}

/**
 * The author's name when the work has exactly one author and that author is a corporate
 * (literal) name — the case where a site name is likely to be an exact duplicate of it.
 * Returns '' for personal names and for multiple authors, since neither can collide this way.
 */
function soleLiteral(authors) {
  const list = normalizeNames(authors);
  return list.length === 1 && list[0].literal ? list[0].literal : '';
}

/** `Dombrowski, Bruce` — or the literal name unchanged, since a corporation has no given name. */
function inverted(name) {
  if (name.literal) return name.literal;
  return name.given ? `${name.family}, ${name.given}` : name.family;
}

/** `Bruce Dombrowski` */
function natural(name) {
  if (name.literal) return name.literal;
  return name.given ? `${name.given} ${name.family}` : name.family;
}

/**
 * Wrap a title in quotation marks with the terminal period inside them, which is what MLA and
 * Chicago both want. A title that already ends in `?` or `!` keeps its own punctuation and does
 * not also get a period.
 *
 * Double quotes inside the title become single quotes. Page titles like
 * `Interface Control, Revision C — "As Flown"` are common, and nesting double quotes inside
 * double quotes leaves the reader unable to tell where the title ends. Both style guides call
 * for the inner pair to drop to single quotes. The captured `pageTitle` keeps its original
 * punctuation — only the rendered citation is adjusted.
 */
function quoted(title) {
  const t = title.replace(/"/g, "'").replace(/[.\s]+$/, '');
  return /[?!]$/.test(t) ? `"${t}"` : `"${t}."`;
}

/** Append a period unless the text already closes itself. Avoids `Smith, J.. (2026)`. */
function endSentence(text) {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** MLA 9 omits the URL scheme. */
function stripScheme(url) {
  const u = clean(url);
  return u ? u.replace(/^https?:\/\//i, '') : '';
}

/** Collapse internal whitespace and trim. Returns '' for anything absent or blank. */
function clean(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}
