/**
 * Comparing two bundles captured at different times.
 *
 * The distinction under test is the one that matters to a reader: a snip whose image differs is
 * noise, and a snip whose words differ is an alarm.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildRecord } from '../src/lib/schema.js';
import { compare, diffWords } from '../tools/compare-bundles.mjs';

const capture = {
  id: 'c', capturedAt: '2026-05-07T12:00:00Z', capturedAtLocal: '2026-05-07T07:00:00-05:00',
  timezone: 'America/Chicago', devicePixelRatio: 2, viewportWidth: 1440, viewportHeight: 900,
  extensionVersion: '0.1.0', userAgent: 'test',
};

const POLICY = 'Software shall be released under an approved open source license.';

async function snip(seq, overrides = {}) {
  const { page = {}, text = POLICY, image = { sha256: 'a'.repeat(64), width: 800, height: 400 }, when = capture.capturedAt } = overrides;
  return buildRecord({
    seq,
    kind: 'region',
    page: {
      sourceUrl: 'https://standards.test/policy',
      canonicalUrl: 'https://standards.test/policy',
      domain: 'standards.test',
      pageTitle: 'Release Policy',
      siteName: 'Standards Office',
      authors: ['Rivera, Dana'],
      publishedDate: '2025-11-19',
      provenance: { pageTitle: 'jsonld', authors: 'jsonld' },
      ...page,
    },
    extractedText: text,
    image,
    capture: { ...capture, capturedAt: when },
  });
}

const bundle = (records) => ({ records });

test('an identical recapture is unchanged', async () => {
  const result = compare(bundle([await snip(1)]), bundle([await snip(1)]));
  assert.equal(result.unchanged.length, 1);
  assert.equal(result.changed.length, 0);
  assert.equal(result.reframed.length, 0);
});

test('a differently framed recapture is not an alarm', async () => {
  // The question Bruce asked: two snips of the same text with a different box. The source hash
  // matches, so this is reported as re-captured rather than as a change.
  const before = bundle([await snip(1)]);
  const after = bundle([await snip(1, { image: { sha256: 'b'.repeat(64), width: 812, height: 406 } })]);

  const result = compare(before, after);
  assert.equal(result.changed.length, 0, 'a different image is not a changed source');
  assert.equal(result.reframed.length, 1);
  assert.equal(result.unchanged.length, 0);
});

test('changed words are the alarm, with a diff', async () => {
  const before = bundle([await snip(1)]);
  const after = bundle([await snip(1, {
    text: 'Software may be released under an approved open source license.',
    when: '2026-10-05T12:00:00Z',
  })]);

  const result = compare(before, after);
  assert.equal(result.changed.length, 1);

  const change = result.changed[0];
  assert.equal(change.url, 'https://standards.test/policy');
  assert.equal(change.before.capturedAt, '2026-05-07T12:00:00Z');
  assert.equal(change.after.capturedAt, '2026-10-05T12:00:00Z');
  assert.deepEqual(change.diff.hunks, [{ at: 1, removed: 'shall', added: 'may' }]);
});

test('changed attribution with identical words is reported separately', async () => {
  const before = bundle([await snip(1)]);
  const after = bundle([await snip(1, { page: { pageTitle: 'Software Release Policy', authors: [] } })]);

  const result = compare(before, after);
  assert.equal(result.changed.length, 0, 'the words did not change');
  assert.equal(result.reattributed.length, 1);

  const fields = result.reattributed[0].fields;
  assert.ok(fields.some((f) => f.field === 'pageTitle' && f.after === 'Software Release Policy'));
  assert.ok(fields.some((f) => f.field === 'authors' && f.after === ''));
});

test('sources are paired by URL, not by citation key', async () => {
  // The two bundles have independent key spaces; S0001 in one is unrelated to S0001 in the other.
  const before = bundle([
    await snip(1, { page: { sourceUrl: 'https://a.test/x', canonicalUrl: 'https://a.test/x' }, text: 'Alpha text.' }),
    await snip(2, { page: { sourceUrl: 'https://b.test/y', canonicalUrl: 'https://b.test/y' }, text: 'Bravo text.' }),
  ]);
  const after = bundle([
    await snip(1, { page: { sourceUrl: 'https://b.test/y', canonicalUrl: 'https://b.test/y' }, text: 'Bravo text, revised.' }),
    await snip(2, { page: { sourceUrl: 'https://a.test/x', canonicalUrl: 'https://a.test/x' }, text: 'Alpha text.' }),
  ]);

  const result = compare(before, after);
  assert.equal(result.unchanged.length, 1, 'alpha is unchanged despite moving key');
  assert.equal(result.changed.length, 1);
  assert.equal(result.changed[0].url, 'https://b.test/y');
});

test('added and removed sources are listed', async () => {
  const before = bundle([await snip(1, { page: { sourceUrl: 'https://gone.test/p', canonicalUrl: 'https://gone.test/p' } })]);
  const after = bundle([await snip(1, { page: { sourceUrl: 'https://new.test/p', canonicalUrl: 'https://new.test/p' } })]);

  const result = compare(before, after);
  assert.equal(result.added.length, 1);
  assert.equal(result.removed.length, 1);
  assert.equal(result.added[0].url, 'https://new.test/p');
  assert.equal(result.removed[0].url, 'https://gone.test/p');
  assert.equal(result.changed.length, 0, 'different sources are not a changed source');
});

test('the same page captured twice does not look like a change', async () => {
  // Two snips of different parts of one page. Neither matches the other, and neither is an alarm.
  const before = bundle([await snip(1), await snip(2, { text: 'A different paragraph entirely.' })]);
  const after = bundle([await snip(1), await snip(2, { text: 'A different paragraph entirely.' })]);

  const result = compare(before, after);
  assert.equal(result.changed.length, 0);
  assert.equal(result.unchanged.length, 2);
});

/* ---------------------------------------------------------------- the diff itself */

test('a word diff names what replaced what', () => {
  const { hunks, truncated } = diffWords(
    'The Congress shall have Power to lay and collect Taxes.',
    'The Congress shall have Power to levy and collect Taxes.'
  );
  assert.equal(truncated, false);
  assert.deepEqual(hunks, [{ at: 6, removed: 'lay', added: 'levy' }]);
});

test('insertions and deletions are distinguished', () => {
  assert.deepEqual(diffWords('alpha bravo', 'alpha charlie bravo').hunks,
    [{ at: 1, removed: '', added: 'charlie' }]);
  assert.deepEqual(diffWords('alpha charlie bravo', 'alpha bravo').hunks,
    [{ at: 1, removed: 'charlie', added: '' }]);
});

test('identical text produces no hunks', () => {
  assert.deepEqual(diffWords('same words here', 'same words here').hunks, []);
  assert.deepEqual(diffWords('', '').hunks, []);
});

test('whitespace and line breaks alone are not a difference', () => {
  // The words are what matter; the two tools that produced them may wrap differently.
  assert.deepEqual(diffWords('one two three', 'one\ntwo   three').hunks, []);
});

test('a very long passage falls back to first divergence rather than a quadratic diff', () => {
  const long = Array.from({ length: 3000 }, (_, i) => `word${i}`).join(' ');
  const changed = long.replace('word2900', 'WORD2900');

  const result = diffWords(long, changed);
  assert.equal(result.truncated, true);
  assert.equal(result.hunks.length, 1);
  assert.equal(result.hunks[0].at, 2900);
  assert.ok(result.hunks[0].added.startsWith('WORD2900'));
});
