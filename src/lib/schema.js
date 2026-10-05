/**
 * The record model: construction, hashing, filenames, and validation.
 *
 * A record has four blocks, and which block a field lives in is the most important decision in
 * this file:
 *
 *   content   Facts about the page, and the image that was taken of it.
 *
 *             Two digests cover this block, because two different questions get asked of it:
 *
 *               contentHash  the whole block, pixels included. Reproducible only by an identical
 *                            capture — which in practice means an automated one, since nobody
 *                            drags the same box twice. This is what makes a committed bundle a
 *                            fixed test fixture, and what detects a swapped image.
 *
 *               sourceHash   the same block without `kind`, `imageSha256`, `imageWidth`, and
 *                            `imageHeight` — what the source said and where it came from,
 *                            independent of how it was framed. Two snips of the same text share
 *                            it even if one box was a few pixels wider, if the display had a
 *                            different pixel ratio, or if one was a region and the other a
 *                            quotation. This is what answers "has this source changed since I
 *                            cited it?" and "have I already captured this?"
 *
 *   capture   Facts about the act of capturing: timestamps, device pixel ratio, user agent,
 *             scroll position. Expected to differ between two captures of the same content.
 *
 *   citations The rendered MLA / APA / Chicago strings. These are derived, and they are NOT in
 *             the content block, because MLA embeds the access date — a citation string changes
 *             every day you capture, so hashing it would mean nothing ever reproduced and the
 *             central claim of this tool would be untestable. The same reasoning keeps
 *             `accessed` out of `content.csl`.
 *
 *   user      Notes and tags, which a person edits after the fact.
 *
 * `recordHash` covers all four plus the identifiers — tamper-evidence for the whole record. It
 * is expected to change when a note is edited; `contentHash` is not.
 *
 * Pure. No Chrome APIs, no DOM.
 */

import { canonicalize, canonBlockText } from './canon.js';
import { normalizeNames as normalizeAuthors, displayName } from './names.js';
import { sha256Canonical, sha256Text } from './hash.js';
import { renderCitations } from './citation.js';
import { parseDateParts, toCslDate, formatIso } from './dates.js';

export const SCHEMA_VERSION = 2;

/** The capture modes this version knows how to produce. */
export const KINDS = ['region', 'viewport', 'quote'];

/**
 * Where a metadata field came from, best first. Recorded per field in `content.provenance` so a
 * weak guess is auditable instead of laundered into a citation. `none` means nothing was found,
 * which is a legitimate and informative outcome.
 */
export const PROVENANCE_TIERS = [
  'jsonld',
  'highwire',
  'dublincore',
  'opengraph',
  'twitter',
  'dom',
  'url',
  'user',
  'none',
];

/* ---------------------------------------------------------------- identifiers */

/**
 * `S0001`. Stable for the life of a collection, never reused and never renumbered — the whole
 * grounding check depends on a key meaning one specific snip forever.
 * @param {number} seq 1-based
 */
export function citationKey(seq) {
  if (!Number.isInteger(seq) || seq < 1) {
    throw new RangeError(`citationKey: seq must be a positive integer, got ${seq}`);
  }
  return `S${String(seq).padStart(4, '0')}`;
}

/** Parse a key back to its sequence number, or null if it isn't one. */
export function keySeq(key) {
  const m = /^S(\d{4,})$/.exec(String(key || ''));
  return m ? Number(m[1]) : null;
}

/** Every `[S0001]`-style key in a block of text, in order of appearance, deduplicated. */
export function extractKeys(text) {
  const found = new Set();
  const re = /\[(S\d{4,})\]/g;
  let m;
  while ((m = re.exec(String(text || '')))) found.add(m[1]);
  return [...found];
}

/* ---------------------------------------------------------------- filenames */

/**
 * Filesystem-safe slug: lowercase ASCII words joined by hyphens.
 *
 * Accented characters are decomposed and their marks dropped rather than deleted outright, so
 * "Météo" becomes "meteo" instead of "mto". Anything still outside [a-z0-9] goes. The result is
 * capped because macOS and Linux limit a single path component to 255 bytes and a long page
 * title plus a long domain will reach it.
 */
export function slugify(text, maxLength = 40) {
  const s = String(text || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (s.length <= maxLength) return s;
  // Cut at a hyphen when one is near the limit, so the slug ends on a whole word.
  const cut = s.slice(0, maxLength);
  const lastHyphen = cut.lastIndexOf('-');
  return (lastHyphen > maxLength * 0.6 ? cut.slice(0, lastHyphen) : cut).replace(/-+$/, '');
}

/** `www.nasa.gov` -> `nasa-gov`. The `www.` carries no information worth putting in a filename. */
export function domainSlug(domain) {
  return slugify(String(domain || '').replace(/^www\./i, '').replace(/\./g, '-'), 30);
}

/**
 * The three filenames for one snip, relative to the collection folder.
 *
 * A double underscore separates the parts so a slug containing a single underscore — which
 * `slugify` cannot produce today, but a future one might — stays unambiguous.
 *
 * Quote captures have no image, so `image` is null. Nothing downstream should assume otherwise.
 */
export function fileNames({ citationKey: key, domain, pageTitle, kind }) {
  const stem = [key, domainSlug(domain), slugify(pageTitle)].filter(Boolean).join('__');
  return {
    image: kind === 'quote' ? null : `snips/${stem}.png`,
    text: `snips/${key}.txt`,
    sidecar: `snips/${key}.json`,
  };
}

/* ---------------------------------------------------------------- construction */

/**
 * Build a complete record, hashes included.
 *
 * Accepts the raw output of extraction and capture and does all the normalizing itself, so the
 * content block is built one way regardless of which capture mode produced it.
 *
 * @param {object} input
 * @param {number} input.seq 1-based position in the collection
 * @param {'region'|'viewport'|'quote'} input.kind
 * @param {object} input.page extracted page metadata (see content/extract-metadata.js)
 * @param {string} input.extractedText DOM text for this capture
 * @param {object|null} input.image `{sha256, width, height}`, or null for a quote
 * @param {object} input.capture capture-circumstance values
 * @param {object} [input.user] `{note, tags, planStepId}`
 * @returns {Promise<object>} the record
 */
export async function buildRecord(input) {
  const { seq, kind, page = {}, extractedText = '', image = null, capture = {}, user = {} } = input;

  if (!KINDS.includes(kind)) {
    throw new RangeError(`buildRecord: unknown kind "${kind}"`);
  }

  const key = citationKey(seq);
  // Normalized here, once, so every capture mode stores text the same way and the stored string
  // corresponds exactly to the .txt file written beside the snip.
  const text = canonBlockText(extractedText);
  const publishedParts = parseDateParts(page.publishedDate);
  const modifiedParts = parseDateParts(page.modifiedDate);
  const authors = normalizeAuthors(page.authors);

  // The citation points at the canonical URL when the page declares one, because that is the
  // address the publisher considers authoritative. Both URLs are kept in the record regardless.
  const citeUrl = page.canonicalUrl || page.sourceUrl || '';

  const csl = compact({
    type: 'webpage',
    title: str(page.pageTitle),
    'container-title': str(page.siteName),
    publisher: str(page.publisher),
    author: authors.length ? authors : undefined,
    issued: toCslDate(publishedParts) || undefined,
    URL: citeUrl || undefined,
  });

  const content = {
    kind,
    sourceUrl: str(page.sourceUrl),
    canonicalUrl: str(page.canonicalUrl),
    domain: str(page.domain),
    pageTitle: str(page.pageTitle),
    siteName: str(page.siteName),
    publisher: str(page.publisher),
    authors,
    publishedDate: formatIso(publishedParts),
    modifiedDate: formatIso(modifiedParts),
    language: str(page.language),
    extractedText: text,
    textSha256: await sha256Text(text),
    imageSha256: image ? str(image.sha256) : '',
    imageWidth: image ? num(image.width) : 0,
    imageHeight: image ? num(image.height) : 0,
    csl,
    provenance: normalizeProvenance(page.provenance),
  };

  // The access date is a capture circumstance, so it enters the citation here rather than in the
  // content block. See the module comment.
  const accessedParts = parseDateParts(capture.capturedAt);
  const citations = {
    ...renderCitations({ ...csl, accessed: toCslDate(accessedParts) || undefined }),
    accessed: formatIso(accessedParts),
  };

  const normalizedUser = {
    note: str(user.note),
    // Sorted and deduplicated, so two equivalent sets of tags cannot produce two record hashes.
    tags: Array.isArray(user.tags) ? [...new Set(user.tags.map(str).filter(Boolean))].sort() : [],
    planStepId: user.planStepId == null ? null : str(user.planStepId),
  };

  const files = fileNames({ citationKey: key, domain: content.domain, pageTitle: content.pageTitle, kind });

  const record = {
    schemaVersion: SCHEMA_VERSION,
    citationKey: key,
    seq,
    content,
    capture: normalizeCapture(capture),
    citations,
    user: normalizedUser,
    files,
    contentHash: '',
    sourceHash: '',
    recordHash: '',
  };

  return finalizeHashes(record);
}

/**
 * Recompute every hash in place and return the record.
 *
 * Called on construction and again whenever a note or tag is edited — `recordHash` is expected to
 * move then; `contentHash` and `sourceHash` are not.
 */
export async function finalizeHashes(record) {
  record.contentHash = await sha256Canonical(record.content);
  record.sourceHash = await sha256Canonical(sourceSubset(record.content));

  // The record hash excludes the digest fields themselves, which would otherwise be
  // self-referential, then folds the settled values back in.
  const { contentHash, sourceHash, recordHash, ...rest } = record;
  record.recordHash = await sha256Canonical({
    ...rest,
    contentHash: record.contentHash,
    sourceHash: record.sourceHash,
  });
  return record;
}

/**
 * The content block with everything about the framing removed.
 *
 * `kind` goes too: a region snip and a quotation of the same paragraph captured the same text
 * from the same page, and treating those as different sources would defeat the point.
 */
function sourceSubset(content) {
  const { kind, imageSha256, imageWidth, imageHeight, ...source } = content;
  return source;
}

/**
 * One identity for a whole bundle: the hash of its records' hashes, in sequence order.
 * Reordering the collection or editing any record changes it.
 * @param {object[]} records
 */
export async function computeBundleHash(records) {
  const ordered = [...records].sort((a, b) => a.seq - b.seq).map((r) => r.recordHash);
  return sha256Canonical(ordered);
}

/* ---------------------------------------------------------------- collection descriptor */

/**
 * Build `snipcite.json`, the descriptor that makes a folder self-identifying.
 * @param {object} collection `{id, title, createdAt}`
 * @param {object[]} records
 */
export async function buildDescriptor(collection, records) {
  const ordered = [...records].sort((a, b) => a.seq - b.seq);
  return {
    schemaVersion: SCHEMA_VERSION,
    tool: 'SnipCite',
    id: str(collection.id),
    title: str(collection.title),
    createdAt: str(collection.createdAt),
    updatedAt: str(collection.updatedAt),
    snipCount: ordered.length,
    kinds: countBy(ordered, (r) => r.content.kind),
    domains: countBy(ordered, (r) => r.content.domain),
    firstKey: ordered.length ? ordered[0].citationKey : '',
    lastKey: ordered.length ? ordered[ordered.length - 1].citationKey : '',
    bundleHash: await computeBundleHash(ordered),
  };
}

/* ---------------------------------------------------------------- CSV shape */

/**
 * The columns of `manifest.csv`, shared by the writer and the verifier so the two cannot
 * disagree about the file's shape. Order is the on-disk column order; appending is safe,
 * reordering is not.
 */
export const CSV_COLUMNS = [
  { key: 'citationKey', header: 'citation_key', get: (r) => r.citationKey },
  { key: 'seq', header: 'seq', get: (r) => r.seq },
  { key: 'kind', header: 'kind', get: (r) => r.content.kind },
  { key: 'pageTitle', header: 'page_title', get: (r) => r.content.pageTitle },
  { key: 'siteName', header: 'site_name', get: (r) => r.content.siteName },
  { key: 'authors', header: 'authors', get: (r) => r.content.authors.map(displayName) },
  { key: 'publishedDate', header: 'published_date', get: (r) => r.content.publishedDate },
  { key: 'sourceUrl', header: 'source_url', get: (r) => r.content.sourceUrl },
  { key: 'canonicalUrl', header: 'canonical_url', get: (r) => r.content.canonicalUrl },
  { key: 'domain', header: 'domain', get: (r) => r.content.domain },
  { key: 'capturedAt', header: 'captured_at_utc', get: (r) => r.capture.capturedAt },
  { key: 'capturedAtLocal', header: 'captured_at_local', get: (r) => r.capture.capturedAtLocal },
  { key: 'timezone', header: 'timezone', get: (r) => r.capture.timezone },
  { key: 'imageFile', header: 'image_file', get: (r) => r.files.image || '' },
  { key: 'imageWidth', header: 'image_width', get: (r) => r.content.imageWidth || '' },
  { key: 'imageHeight', header: 'image_height', get: (r) => r.content.imageHeight || '' },
  { key: 'dpr', header: 'device_pixel_ratio', get: (r) => r.capture.devicePixelRatio },
  { key: 'textFile', header: 'text_file', get: (r) => r.files.text },
  { key: 'textChars', header: 'text_chars', get: (r) => r.content.extractedText.length },
  { key: 'imageSha256', header: 'image_sha256', get: (r) => r.content.imageSha256 },
  { key: 'textSha256', header: 'text_sha256', get: (r) => r.content.textSha256 },
  { key: 'contentHash', header: 'content_hash', get: (r) => r.contentHash },
  { key: 'sourceHash', header: 'source_hash', get: (r) => r.sourceHash },
  { key: 'recordHash', header: 'record_hash', get: (r) => r.recordHash },
  { key: 'mla9', header: 'citation_mla9', get: (r) => r.citations.mla9 },
  { key: 'apa7', header: 'citation_apa7', get: (r) => r.citations.apa7 },
  { key: 'chicagoNB', header: 'citation_chicago_nb', get: (r) => r.citations.chicagoNB },
  { key: 'tags', header: 'tags', get: (r) => r.user.tags },
  { key: 'note', header: 'note', get: (r) => r.user.note },
];

// Name handling lives in names.js so corpus.js and citation.js can use it without importing
// record construction. Re-exported because CSV_COLUMNS above needs it.
export { displayName } from './names.js';

/* ---------------------------------------------------------------- validation */

/**
 * Check a record against the schema.
 *
 * Returns a list of human-readable problems rather than throwing, because the verifier's job is
 * to report everything wrong with a bundle in one pass, not to stop at the first fault.
 *
 * This checks *shape and internal consistency only*. It cannot check hashes, because that needs
 * the files on disk — that is tools/verify-bundle.mjs.
 *
 * @param {object} record
 * @returns {string[]} empty when valid
 */
export function validateRecord(record) {
  const problems = [];
  const at = (msg) => problems.push(`${record && record.citationKey ? record.citationKey : '<no key>'}: ${msg}`);

  if (!record || typeof record !== 'object') return ['record is not an object'];

  if (record.schemaVersion !== SCHEMA_VERSION) {
    at(`schemaVersion is ${record.schemaVersion}, expected ${SCHEMA_VERSION}`);
  }

  const seq = keySeq(record.citationKey);
  if (seq === null) at(`citationKey "${record.citationKey}" is not of the form S0001`);
  else if (seq !== record.seq) at(`citationKey disagrees with seq ${record.seq}`);

  const c = record.content;
  if (!c || typeof c !== 'object') {
    at('content block is missing');
  } else {
    if (!KINDS.includes(c.kind)) at(`unknown kind "${c.kind}"`);
    if (!c.sourceUrl) at('sourceUrl is empty — a record with no source cannot be cited');
    if (typeof c.extractedText !== 'string') at('extractedText is not a string');
    if (!/^[0-9a-f]{64}$/.test(c.textSha256 || '')) at('textSha256 is not a sha-256 digest');

    const hasImage = c.kind !== 'quote';
    if (hasImage) {
      if (!/^[0-9a-f]{64}$/.test(c.imageSha256 || '')) at('imageSha256 is not a sha-256 digest');
      if (!(c.imageWidth > 0) || !(c.imageHeight > 0)) at('image dimensions are missing or zero');
      if (!record.files || !record.files.image) at('an image capture has no image filename');
    } else {
      if (c.imageSha256) at('a quote capture should not have an imageSha256');
      if (record.files && record.files.image) at('a quote capture should not have an image filename');
      if (!c.extractedText.trim()) at('a quote capture with no text captures nothing');
    }

    for (const [field, tier] of Object.entries(c.provenance || {})) {
      if (!PROVENANCE_TIERS.includes(tier)) at(`provenance.${field} has unknown tier "${tier}"`);
    }

    for (const [field, value] of [['publishedDate', c.publishedDate], ['modifiedDate', c.modifiedDate]]) {
      if (value && !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(value)) {
        at(`${field} "${value}" is not an ISO 8601 date or partial date`);
      }
    }
  }

  const cap = record.capture;
  if (!cap || typeof cap !== 'object') {
    at('capture block is missing');
  } else {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(cap.capturedAt || '')) {
      at(`capturedAt "${cap.capturedAt}" is not an ISO 8601 UTC timestamp`);
    }
    if (!(cap.devicePixelRatio > 0)) at('devicePixelRatio is missing or zero');
  }

  if (!record.citations || typeof record.citations.mla9 !== 'string') {
    at('citations block is missing');
  }

  if (!/^[0-9a-f]{64}$/.test(record.contentHash || '')) at('contentHash is not a sha-256 digest');
  if (!/^[0-9a-f]{64}$/.test(record.sourceHash || '')) at('sourceHash is not a sha-256 digest');
  if (!/^[0-9a-f]{64}$/.test(record.recordHash || '')) at('recordHash is not a sha-256 digest');

  return problems;
}

/**
 * Recompute a record's hashes from its own blocks and report any disagreement.
 * @param {object} record
 * @returns {Promise<string[]>}
 */
export async function verifyRecordHashes(record) {
  const problems = [];
  const expectedContent = await sha256Canonical(record.content);
  if (expectedContent !== record.contentHash) {
    problems.push(
      `${record.citationKey}: contentHash is ${record.contentHash} but its content block hashes to ${expectedContent}`
    );
  }

  const expectedSource = await sha256Canonical(sourceSubset(record.content));
  if (expectedSource !== record.sourceHash) {
    problems.push(
      `${record.citationKey}: sourceHash is ${record.sourceHash} but its source fields hash to ${expectedSource}`
    );
  }

  const { contentHash, sourceHash, recordHash, ...rest } = record;
  const expectedRecord = await sha256Canonical({
    ...rest,
    contentHash: record.contentHash,
    sourceHash: record.sourceHash,
  });
  if (expectedRecord !== record.recordHash) {
    problems.push(
      `${record.citationKey}: recordHash is ${record.recordHash} but the record hashes to ${expectedRecord}`
    );
  }

  const expectedText = await sha256Text(record.content.extractedText);
  if (expectedText !== record.content.textSha256) {
    problems.push(
      `${record.citationKey}: textSha256 does not match extractedText (expected ${expectedText})`
    );
  }

  return problems;
}

/* ---------------------------------------------------------------- normalizing helpers */

/** Collapse whitespace; '' for anything absent. The content block never holds undefined. */
function str(value) {
  if (typeof value !== 'string') return value == null ? '' : String(value).trim();
  return value.replace(/\s+/g, ' ').trim();
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Drop undefined keys so canonicalize never sees one. */
function compact(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== '' && v !== null) out[k] = v;
  }
  return out;
}

/** Keep only known tiers, so a typo in an extractor shows up as a validation failure. */
function normalizeProvenance(provenance) {
  const out = {};
  for (const [field, tier] of Object.entries(provenance || {})) {
    out[str(field)] = PROVENANCE_TIERS.includes(tier) ? tier : 'none';
  }
  return out;
}

/**
 * Fill in the capture block with explicit zeros and empties rather than leaving holes, so every
 * record has the same shape and canonicalize never meets an undefined.
 */
function normalizeCapture(capture) {
  const c = capture || {};
  return {
    id: str(c.id),
    capturedAt: str(c.capturedAt),
    capturedAtLocal: str(c.capturedAtLocal),
    timezone: str(c.timezone),
    devicePixelRatio: num(c.devicePixelRatio) || 1,
    viewportWidth: num(c.viewportWidth),
    viewportHeight: num(c.viewportHeight),
    zoom: num(c.zoom) || 1,
    region: c.region
      ? {
          x: num(c.region.x),
          y: num(c.region.y),
          width: num(c.region.width),
          height: num(c.region.height),
        }
      : null,
    scrollX: num(c.scrollX),
    scrollY: num(c.scrollY),
    cssSelector: str(c.cssSelector),
    iframeOverlap: Boolean(c.iframeOverlap),
    extensionVersion: str(c.extensionVersion),
    userAgent: str(c.userAgent),
  };
}

function countBy(items, pick) {
  const out = {};
  for (const item of items) {
    const k = pick(item) || '(none)';
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

export { canonicalize };
