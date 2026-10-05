/**
 * The bundle layout and its corpus files.
 *
 * The property that matters here is round-trip stability: every derived file must regenerate
 * byte-for-byte from a manifest that has been through JSON, because that is the comparison
 * tools/verify-bundle.mjs makes. corpus.jsonl failed this once — JSON.stringify preserves
 * insertion order, and a record read back from a key-sorted manifest is assembled in a different
 * order than a fresh one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildRecord, buildDescriptor } from '../src/lib/schema.js';
import {
  allTextFiles, collectionFiles, snipTextFiles, manifest, textFileContents,
  DESCRIPTOR_FILE, MANIFEST_JSON, MANIFEST_CSV, CORPUS_MD, CORPUS_JSONL,
} from '../src/lib/bundle.js';
import { renderCorpusMarkdown, renderCorpusJsonl } from '../src/lib/corpus.js';
import { canonicalizePretty } from '../src/lib/canon.js';
import { sha256Text } from '../src/lib/hash.js';

const capture = {
  id: 'c1', capturedAt: '2026-10-04T14:22:09Z', capturedAtLocal: '2026-10-04T09:22:09-05:00',
  timezone: 'America/Chicago', devicePixelRatio: 2, viewportWidth: 1440, viewportHeight: 900,
  extensionVersion: '0.1.0', userAgent: 'test',
};

async function fixture() {
  const region = await buildRecord({
    seq: 1, kind: 'region',
    page: {
      sourceUrl: 'https://a.test/one', canonicalUrl: 'https://a.test/one', domain: 'a.test',
      pageTitle: 'First Snip', siteName: 'A Site', authors: ['Rivera, Dana'],
      publishedDate: '2026-03-11', provenance: { pageTitle: 'jsonld', authors: 'jsonld' },
    },
    extractedText: 'First paragraph.\n\nSecond paragraph.',
    image: { sha256: 'a'.repeat(64), width: 800, height: 400 },
    capture,
    user: { note: 'A note.', tags: ['one', 'two'] },
  });

  const quote = await buildRecord({
    seq: 2, kind: 'quote',
    page: {
      sourceUrl: 'https://b.test/two', domain: 'b.test', pageTitle: 'Second Snip',
      authors: [], publishedDate: '', provenance: { authors: 'none', publishedDate: 'none' },
    },
    extractedText: 'A quoted sentence.',
    image: null,
    capture: { ...capture, id: 'c2' },
  });

  const records = [region, quote];
  const descriptor = await buildDescriptor(
    { id: 'col', title: 'Test Bundle', createdAt: '2026-10-04T14:00:00Z', updatedAt: '2026-10-04T14:30:00Z' },
    records
  );
  return { records, descriptor };
}

test('a bundle has its five collection files plus two per snip', async () => {
  const { records, descriptor } = await fixture();
  const paths = allTextFiles(descriptor, records).map((f) => f.path);

  assert.deepEqual(paths.slice(0, 5), [DESCRIPTOR_FILE, MANIFEST_JSON, MANIFEST_CSV, CORPUS_MD, CORPUS_JSONL]);
  assert.ok(paths.includes('snips/S0001.json'));
  assert.ok(paths.includes('snips/S0001.txt'));
  assert.ok(paths.includes('snips/S0002.json'));
  assert.equal(paths.length, 9);
  assert.equal(new Set(paths).size, paths.length, 'no path is written twice');
});

test('every derived file regenerates identically from a round-tripped manifest', async () => {
  const { records, descriptor } = await fixture();

  const first = allTextFiles(descriptor, records);
  // Exactly what the verifier does: read manifest.json back and rebuild everything from it.
  const parsed = JSON.parse(canonicalizePretty(manifest(descriptor, records)));
  const second = allTextFiles(parsed.collection, parsed.records);

  assert.equal(second.length, first.length);
  for (const [i, file] of first.entries()) {
    assert.equal(second[i].path, file.path);
    assert.equal(second[i].text, file.text, `${file.path} did not survive the round trip`);
  }
});

test('the text file is the stored string plus exactly one newline', async () => {
  const { records } = await fixture();
  const record = records[0];
  const txt = snipTextFiles(record).find((f) => f.path.endsWith('.txt')).text;

  assert.equal(txt, `${record.content.extractedText}\n`);
  assert.equal(await sha256Text(txt.replace(/\n$/, '')), record.content.textSha256);
  assert.equal(textFileContents(''), '', 'no text means an empty file, not a lone newline');
});

test('manifest.json embeds the descriptor so it identifies itself alone', async () => {
  const { records, descriptor } = await fixture();
  const doc = manifest(descriptor, records);

  assert.equal(doc.tool, 'SnipCite');
  assert.equal(doc.collection.bundleHash, descriptor.bundleHash);
  assert.deepEqual(doc.records.map((r) => r.seq), [1, 2]);
});

test('records are written in sequence order whatever order they arrive in', async () => {
  const { records, descriptor } = await fixture();
  const shuffled = collectionFiles(descriptor, [records[1], records[0]]);
  const ordered = collectionFiles(descriptor, records);
  assert.deepEqual(shuffled.map((f) => f.text), ordered.map((f) => f.text));
});

test('corpus.md states the citation contract before any source', async () => {
  const { records, descriptor } = await fixture();
  const md = renderCorpusMarkdown(descriptor, records);

  assert.ok(md.includes('Cite those keys inline'), 'the instruction a model reads first');
  assert.ok(md.includes('nothing was inferred'));
  assert.ok(md.indexOf('## How to use this corpus') < md.indexOf('## [S0001]'));
  assert.ok(md.endsWith('\n') && !md.endsWith('\n\n'), 'one trailing newline');
});

test('each corpus block carries its key, citations, and verbatim text', async () => {
  const { records, descriptor } = await fixture();
  const md = renderCorpusMarkdown(descriptor, records);

  assert.ok(md.includes('## [S0001] First Snip'));
  assert.ok(md.includes('- **MLA:** Rivera, Dana.'));
  assert.ok(md.includes('- **APA:**'));
  assert.ok(md.includes('- **Chicago:**'));
  assert.ok(md.includes('- **Image:** snips/S0001__a-test__first-snip.png'));
  assert.ok(md.includes('- **Tags:** one, two'));
  assert.ok(md.includes('- **Note:** A note.'));
  // A paragraph break inside a quotation must not end the blockquote.
  assert.ok(md.includes('> First paragraph.\n>\n> Second paragraph.'));
});

test('a quotation block omits the image line', async () => {
  const { records, descriptor } = await fixture();
  const block = renderCorpusMarkdown(descriptor, records).split('## [S0002]')[1];
  assert.ok(!block.includes('**Image:**'));
  assert.ok(block.includes('**Capture:** quote'));
});

test('corpus.jsonl is one canonical object per line', async () => {
  const { records } = await fixture();
  const jsonl = renderCorpusJsonl(records);
  const lines = jsonl.trimEnd().split('\n');

  assert.equal(lines.length, 2);
  for (const line of lines) {
    const parsed = JSON.parse(line);
    assert.match(parsed.key, /^S\d{4}$/);
    assert.equal(typeof parsed.text, 'string');
    assert.match(parsed.contentHash, /^[0-9a-f]{64}$/);
    // Canonical means sorted keys, which is what makes the file stable across a round trip.
    assert.deepEqual(Object.keys(parsed), [...Object.keys(parsed)].sort());
  }
  assert.equal(JSON.parse(lines[1]).imageFile, null, 'a quotation has no image');
});

test('an empty collection produces empty corpus files rather than stray newlines', async () => {
  const descriptor = await buildDescriptor({ id: 'e', title: 'Empty', createdAt: '', updatedAt: '' }, []);
  assert.equal(renderCorpusJsonl([]), '');
  assert.ok(renderCorpusMarkdown(descriptor, []).includes('0 sources'));
});
