/**
 * The vendored transcripts still match the transcription made from them.
 *
 * `fixtures/reference/us-constitution.json` is an oracle only for as long as it describes the
 * exact bytes under `fixtures/pages/nara/`. The catalog records a SHA-256 per file, so that is
 * checkable rather than assumed — and if it ever stops matching, the extraction tests in
 * tools/page-test.mjs are comparing against a transcription of something else.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const catalog = JSON.parse(
  await readFile(join(ROOT, 'fixtures/reference/us-constitution.json'), 'utf8')
);

test('each vendored transcript matches the digest the catalog recorded', async () => {
  assert.equal(catalog.source.extracted_from.length, 3);

  for (const source of catalog.source.extracted_from) {
    const name = source.path.split('/').pop();
    const bytes = await readFile(join(ROOT, 'fixtures/pages/nara', name));
    const digest = createHash('sha256').update(bytes).digest('hex');
    assert.equal(
      digest,
      source.sha256,
      `${name} is not the file this transcription was made from — re-sync, or investigate what changed at ${source.url}`
    );
  }
});

test('the oracle has the shape the extraction tests rely on', () => {
  assert.equal(catalog.articles.length, 7);
  assert.equal(catalog.amendments.length, 27);
  assert.ok(catalog.preamble.startsWith('We the People of the United States'));

  for (const amendment of catalog.amendments) {
    assert.match(amendment.number, /^[IVXL]+$/, 'amendments are numbered in Roman numerals');
    assert.ok(amendment.text || amendment.sections, `amendment ${amendment.number} has no text`);
  }
});

test('the transcription preserves eighteenth-century spelling', () => {
  // If a later transcription silently modernized the text, these would be the first to go — and
  // a citation tool that quietly corrects its sources is worse than useless.
  const everything = JSON.stringify(catalog);
  // "defence" in the Preamble, "chuse" in Article I, "encreased" in Article III. The signature
  // block, which carries "Pensylvania", is not part of the transcript these files cover.
  for (const archaic of ['defence', 'chuse', 'encreased']) {
    assert.ok(everything.includes(archaic), `expected the original spelling "${archaic}"`);
  }
});
