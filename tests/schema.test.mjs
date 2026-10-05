/**
 * Record construction, hashing, and validation.
 *
 * The determinism test here is the one that matters most: it is the claim the whole tool rests
 * on, and it is the one that would be quietly lost if a capture-circumstance value ever leaked
 * into the content block.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildRecord, finalizeHashes, validateRecord, verifyRecordHashes, computeBundleHash,
  buildDescriptor, citationKey, keySeq, extractKeys, slugify, domainSlug, fileNames,
  SCHEMA_VERSION, CSV_COLUMNS,
} from '../src/lib/schema.js';

const page = {
  sourceUrl: 'https://www.example.test/ops/x?utm_source=mail',
  canonicalUrl: 'https://www.example.test/ops/x',
  domain: 'www.example.test',
  pageTitle: 'Flight Planning Integration Panel',
  siteName: 'Example Space Agency',
  authors: ['Rivera, Dana'],
  publishedDate: '2026-03-11T00:00:00Z',
  language: 'en',
  provenance: { pageTitle: 'jsonld', authors: 'jsonld', publishedDate: 'jsonld' },
};

const capture = {
  id: 'capture-1',
  capturedAt: '2026-10-04T14:22:09Z',
  capturedAtLocal: '2026-10-04T09:22:09-05:00',
  timezone: 'America/Chicago',
  devicePixelRatio: 2,
  viewportWidth: 1440,
  viewportHeight: 900,
  extensionVersion: '0.1.0',
  userAgent: 'test-agent',
};

const image = { sha256: 'a'.repeat(64), width: 1440, height: 612 };
const TEXT = 'The panel reviews each increment timeline four weeks before execution.';

const build = (overrides = {}) =>
  buildRecord({ seq: 1, kind: 'region', page, extractedText: TEXT, image, capture, ...overrides });

/* ---------------------------------------------------------------- identifiers */

test('citation keys are zero-padded and reversible', () => {
  assert.equal(citationKey(1), 'S0001');
  assert.equal(citationKey(42), 'S0042');
  assert.equal(citationKey(12345), 'S12345');
  assert.equal(keySeq('S0042'), 42);
  assert.equal(keySeq('nonsense'), null);
  assert.throws(() => citationKey(0), /positive integer/);
  assert.throws(() => citationKey(1.5), /positive integer/);
});

test('keys are extracted from text in order, deduplicated', () => {
  assert.deepEqual(
    extractKeys('Per [S0001] and [S0007], but [S0001] again. Also [S9999].'),
    ['S0001', 'S0007', 'S9999']
  );
  assert.deepEqual(extractKeys(''), []);
  assert.deepEqual(extractKeys('S0001 without brackets'), [], 'bare text is not a citation');
});

/* ---------------------------------------------------------------- filenames */

test('slugs are filesystem-safe and bounded', () => {
  assert.equal(slugify('Flight Planning Integration Panel (FPIP) — Météo!'), 'flight-planning-integration-panel-fpip');
  assert.equal(slugify('Météo'), 'meteo', 'accents decompose rather than vanish');
  assert.equal(slugify(''), '');
  assert.equal(slugify('!!!'), '');
  assert.ok(slugify('x'.repeat(200)).length <= 40);
  assert.ok(!slugify('a-very-long-title-that-will-definitely-be-cut-off-here').endsWith('-'));
});

test('a domain slug drops www and flattens dots', () => {
  assert.equal(domainSlug('www.nasa.gov'), 'nasa-gov');
  assert.equal(domainSlug('ntrs.nasa.gov'), 'ntrs-nasa-gov');
  assert.equal(domainSlug(''), '');
});

test('a quotation has no image filename', () => {
  const quote = fileNames({ citationKey: 'S0003', domain: 'a.test', pageTitle: 'T', kind: 'quote' });
  assert.equal(quote.image, null);
  assert.equal(quote.text, 'snips/S0003.txt');
  assert.equal(quote.sidecar, 'snips/S0003.json');

  const region = fileNames({ citationKey: 'S0001', domain: 'a.test', pageTitle: 'T', kind: 'region' });
  assert.equal(region.image, 'snips/S0001__a-test__t.png');
});

/* ---------------------------------------------------------------- the central claim */

test('the same content captured twice gives one contentHash and two recordHashes', async () => {
  const first = await build();
  const second = await build({
    // A different day, a different display, a different browser, tags entered in another order.
    capture: { ...capture, id: 'capture-2', capturedAt: '2026-11-20T08:00:00Z', devicePixelRatio: 1, userAgent: 'other' },
    user: { tags: ['b', 'a'] },
  });

  assert.equal(first.contentHash, second.contentHash, 'content reproduces');
  assert.notEqual(first.recordHash, second.recordHash, 'circumstances do not');
});

test('the same text framed differently keeps one sourceHash', async () => {
  // The question this field exists to answer. Nobody drags the same box twice, so a digest that
  // includes the pixels can never be reproduced by hand — and "has this source changed since I
  // cited it?" has to be answerable without re-creating a drag to the pixel.
  const first = await build();
  const widerBox = await build({
    image: { sha256: 'b'.repeat(64), width: 1452, height: 620 },
    capture: { ...capture, region: { x: 118, y: 236, width: 726, height: 310 } },
  });

  assert.equal(first.sourceHash, widerBox.sourceHash, 'the source said the same thing');
  assert.notEqual(first.contentHash, widerBox.contentHash, 'but they are not the same image');
});

test('a different display scale keeps one sourceHash', async () => {
  // Retina versus a scaled external monitor: the same drag produces a different-sized PNG.
  const retina = await build();
  const standard = await build({
    image: { sha256: 'c'.repeat(64), width: 720, height: 306 },
    capture: { ...capture, devicePixelRatio: 1 },
  });
  assert.equal(retina.sourceHash, standard.sourceHash);
  assert.notEqual(retina.contentHash, standard.contentHash);
});

test('a region and a quotation of the same text share a sourceHash', async () => {
  // Same words, same page. How it was grabbed is not a property of the source, so `kind` is
  // excluded along with the image fields.
  const region = await build();
  const quote = await build({ kind: 'quote', image: null });
  assert.equal(region.sourceHash, quote.sourceHash);
  assert.notEqual(region.contentHash, quote.contentHash);
});

test('changed text or metadata changes the sourceHash', async () => {
  const original = await build();
  for (const change of [
    { extractedText: `${TEXT} And one more sentence.` },
    { page: { ...page, pageTitle: 'A Different Title' } },
    { page: { ...page, authors: ['Okafor, Ngozi'] } },
    { page: { ...page, publishedDate: '2020-01-01' } },
    { page: { ...page, sourceUrl: 'https://elsewhere.test/x' } },
  ]) {
    const changed = await build(change);
    assert.notEqual(changed.sourceHash, original.sourceHash, JSON.stringify(Object.keys(change)));
  }
});

test('a swapped image moves contentHash but not sourceHash', async () => {
  // Tamper detection still works: verify-bundle compares each PNG's own digest to the manifest,
  // and contentHash covers the field it compares against.
  const original = await build();
  const swapped = await build({ image: { ...image, sha256: 'd'.repeat(64) } });
  assert.notEqual(swapped.contentHash, original.contentHash);
  assert.equal(swapped.sourceHash, original.sourceHash);
});

test('changed page content changes the content hash', async () => {
  const original = await build();
  for (const change of [
    { extractedText: `${TEXT} And one more sentence.` },
    { page: { ...page, pageTitle: 'A Different Title' } },
    { page: { ...page, authors: ['Okafor, Ngozi'] } },
    { page: { ...page, publishedDate: '2020-01-01' } },
    { image: { ...image, sha256: 'b'.repeat(64) } },
    { page: { ...page, provenance: { ...page.provenance, pageTitle: 'opengraph' } } },
  ]) {
    const changed = await build(change);
    assert.notEqual(changed.contentHash, original.contentHash, `unchanged hash for ${JSON.stringify(Object.keys(change))}`);
  }
});

test('the access date stays out of the content block', async () => {
  // MLA ends with "Accessed 4 Oct. 2026." If that were hashed, nothing would ever reproduce.
  const record = await build();
  assert.ok(!('accessed' in record.content.csl));
  assert.ok(record.citations.mla9.includes('Accessed 4 Oct. 2026.'));
  assert.equal(record.citations.accessed, '2026-10-04');
  assert.ok(!JSON.stringify(record.content).includes('Accessed'));
});

test('editing a note moves the record hash and nothing else', async () => {
  const record = await build();
  const { contentHash, sourceHash, recordHash } = record;

  record.user.note = 'Checked against the working agreement.';
  await finalizeHashes(record);

  assert.equal(record.contentHash, contentHash, 'the page did not change');
  assert.equal(record.sourceHash, sourceHash, 'nor did what it said');
  assert.notEqual(record.recordHash, recordHash, 'the record did');
});

test('tags are sorted and deduplicated, so equivalent sets hash alike', async () => {
  const messy = await build({ user: { tags: ['beta', 'alpha', '  beta  ', '', 'alpha'] } });
  const tidy = await build({ user: { tags: ['alpha', 'beta'] } });

  assert.deepEqual(messy.user.tags, ['alpha', 'beta']);
  assert.equal(messy.recordHash, tidy.recordHash, 'the order they were typed in cannot matter');
});

/* ---------------------------------------------------------------- content rules */

test('nothing absent is invented', async () => {
  const bare = await build({
    page: {
      sourceUrl: 'https://bare.test/p', domain: 'bare.test', pageTitle: 'Bare',
      authors: [], publishedDate: '', siteName: '',
      provenance: { authors: 'none', publishedDate: 'none', siteName: 'none' },
    },
  });
  assert.deepEqual(bare.content.authors, []);
  assert.equal(bare.content.publishedDate, '');
  assert.equal(bare.content.siteName, '');
  assert.equal(bare.content.canonicalUrl, '');
  assert.deepEqual(validateRecord(bare), [], 'a record with gaps is still valid');
});

test('extracted text is normalized once, so the file and the hash agree', async () => {
  const record = await build({ extractedText: 'one   \r\n\r\ntwo\t\r\n\r\n\r\n   ' });
  assert.equal(record.content.extractedText, 'one\n\ntwo');
});

test('a partial date keeps its precision', async () => {
  assert.equal((await build({ page: { ...page, publishedDate: '2026-08' } })).content.publishedDate, '2026-08');
  assert.equal((await build({ page: { ...page, publishedDate: '2026' } })).content.publishedDate, '2026');
  assert.equal((await build({ page: { ...page, publishedDate: 'last Tuesday' } })).content.publishedDate, '');
});

test('the citation points at the canonical URL when the page declares one', async () => {
  const record = await build();
  assert.equal(record.content.csl.URL, 'https://www.example.test/ops/x');
  assert.ok(record.content.sourceUrl.includes('utm_source'), 'the visited URL is kept too');

  const noCanonical = await build({ page: { ...page, canonicalUrl: '' } });
  assert.ok(noCanonical.content.csl.URL.includes('utm_source'));
});

test('an unknown capture mode is refused', async () => {
  await assert.rejects(() => build({ kind: 'telepathy' }), /unknown kind/);
});

/* ---------------------------------------------------------------- validation */

test('a well-formed record validates and its hashes check out', async () => {
  const record = await build();
  assert.deepEqual(validateRecord(record), []);
  assert.deepEqual(await verifyRecordHashes(record), []);
  assert.equal(record.schemaVersion, SCHEMA_VERSION);
  assert.match(record.sourceHash, /^[0-9a-f]{64}$/);
});

test('tampering is detected', async () => {
  const record = await build();
  record.content.extractedText = 'something else entirely';
  const problems = await verifyRecordHashes(record);
  assert.ok(problems.length >= 2, 'both the text hash and the content hash disagree');
  assert.ok(problems.some((p) => p.includes('textSha256')));
  assert.ok(problems.some((p) => p.includes('contentHash')));
});

test('validation reports every problem rather than stopping at the first', async () => {
  const record = await build();
  record.content.kind = 'nonsense';
  record.content.sourceUrl = '';
  record.capture.capturedAt = 'not a timestamp';
  const problems = validateRecord(record);
  assert.ok(problems.length >= 3, problems.join('; '));
  assert.ok(problems.every((p) => p.startsWith('S0001:')), 'each names the snip it belongs to');
});

test('a quotation must have text and must not have an image', async () => {
  const quote = await build({ kind: 'quote', image: null, extractedText: 'A quoted sentence.' });
  assert.deepEqual(validateRecord(quote), []);
  assert.equal(quote.files.image, null);
  assert.equal(quote.content.imageSha256, '');

  const emptyQuote = await build({ kind: 'quote', image: null, extractedText: '   ' });
  assert.ok(validateRecord(emptyQuote).some((p) => /captures nothing/.test(p)));
});

test('an image capture must carry image dimensions', async () => {
  const record = await build({ image: { sha256: 'a'.repeat(64), width: 0, height: 0 } });
  assert.ok(validateRecord(record).some((p) => /dimensions/.test(p)));
});

test('an unknown provenance tier is normalized to none and flagged if forced', async () => {
  const record = await build({ page: { ...page, provenance: { pageTitle: 'astrology' } } });
  assert.equal(record.content.provenance.pageTitle, 'none', 'an unknown tier is not stored');
  record.content.provenance.pageTitle = 'astrology';
  assert.ok(validateRecord(record).some((p) => /unknown tier/.test(p)));
});

/* ---------------------------------------------------------------- bundle level */

test('the bundle hash covers the records in sequence order', async () => {
  const one = await build();
  const two = await build({ seq: 2, extractedText: 'A second snip.' });

  const forwards = await computeBundleHash([one, two]);
  const backwards = await computeBundleHash([two, one]);
  assert.equal(forwards, backwards, 'input order does not matter; sequence order does');

  two.user.note = 'edited';
  await finalizeHashes(two);
  assert.notEqual(await computeBundleHash([one, two]), forwards, 'any record change moves it');
});

test('the descriptor summarizes what the bundle holds', async () => {
  const records = [await build(), await build({ seq: 2, kind: 'quote', image: null, extractedText: 'Quoted.' })];
  const descriptor = await buildDescriptor(
    { id: 'c1', title: 'Test Collection', createdAt: '2026-10-04T14:00:00Z', updatedAt: '2026-10-04T14:40:00Z' },
    records
  );

  assert.equal(descriptor.snipCount, 2);
  assert.equal(descriptor.firstKey, 'S0001');
  assert.equal(descriptor.lastKey, 'S0002');
  assert.deepEqual(descriptor.kinds, { region: 1, quote: 1 });
  assert.equal(descriptor.tool, 'SnipCite');
  assert.match(descriptor.bundleHash, /^[0-9a-f]{64}$/);
});

test('every CSV column reads cleanly from a record', async () => {
  const record = await build();
  for (const column of CSV_COLUMNS) {
    const value = column.get(record);
    assert.notEqual(value, undefined, `${column.header} is undefined`);
    assert.ok(!String(value).includes('[object Object]'), `${column.header} stringifies badly`);
  }
  assert.equal(new Set(CSV_COLUMNS.map((c) => c.header)).size, CSV_COLUMNS.length, 'headers are unique');
});
