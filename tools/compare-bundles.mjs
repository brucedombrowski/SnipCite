#!/usr/bin/env node
/**
 * Compare two bundles captured at different times, and say what the sources did in between.
 *
 * `verify-bundle.mjs` answers "is this bundle internally sound?" — a hash mismatch there means the
 * files were edited or corrupted, and is unambiguous. This answers the other question: "do my
 * sources still say what I said they said?" That one needs two captures, and the two differ in
 * what a mismatch means.
 *
 * Which digest moved tells you what happened:
 *
 *   imageSha256 only   You drew the box differently, or were on a different display. Expected,
 *                      and not reported — nobody drags the same box twice.
 *   textSha256         The words changed. This is the alarm. A citation attached to this source
 *                      may no longer be accurate.
 *   sourceHash only    The words are identical but the attribution moved — a retitled page, a
 *                      byline added, a publication date corrected. Worth seeing, rarely urgent.
 *
 * Records are paired across bundles by source URL, not by citation key: the two bundles have
 * independent key spaces, and S0004 in one has nothing to do with S0004 in the other.
 *
 * Exits 0 when no text has changed, 1 when any has, and 2 if either bundle could not be read.
 * With --strict, a removed source also fails.
 *
 * Usage:
 *   node tools/compare-bundles.mjs <before-dir> <after-dir> [--strict] [--json]
 */

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { MANIFEST_JSON } from '../src/lib/bundle.js';

/** Above this, a word-level diff costs more than it is worth; report the first divergence instead. */
const DIFF_WORD_LIMIT = 2500;

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const strict = args.includes('--strict');
  const [beforeDir, afterDir] = args.filter((a) => !a.startsWith('--'));

  if (!beforeDir || !afterDir) {
    process.stderr.write(
      'usage: node tools/compare-bundles.mjs <before-dir> <after-dir> [--strict] [--json]\n'
    );
    process.exit(2);
  }

  let before;
  let after;
  try {
    [before, after] = await Promise.all([load(beforeDir), load(afterDir)]);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(2);
  }

  const result = compare(before, after);

  if (asJson) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else report(beforeDir, afterDir, result, strict);

  const failed = result.changed.length > 0 || (strict && result.removed.length > 0);
  process.exit(failed ? 1 : 0);
}

async function load(dir) {
  const path = join(resolve(dir), MANIFEST_JSON);
  try {
    const doc = JSON.parse(await readFile(path, 'utf8'));
    return { dir, records: doc.records || [] };
  } catch (err) {
    throw new Error(`could not read ${path}: ${err.message}`);
  }
}

/**
 * @param {{records: object[]}} before
 * @param {{records: object[]}} after
 */
export function compare(before, after) {
  const unchanged = [];
  const changed = [];
  const reattributed = [];
  const reframed = [];

  // Anything with an identical sourceHash is settled: same words, same attribution. Pairing those
  // off first keeps a page captured twice from being mistaken for a change.
  const remainingBefore = [...before.records];
  const remainingAfter = [...after.records];

  for (const a of [...remainingAfter]) {
    const index = remainingBefore.findIndex((b) => b.sourceHash === a.sourceHash);
    if (index === -1) continue;
    const b = remainingBefore.splice(index, 1)[0];
    remainingAfter.splice(remainingAfter.indexOf(a), 1);

    // The one case worth naming among the unchanged: identical source, different image.
    if (b.contentHash !== a.contentHash) reframed.push(pair(b, a));
    else unchanged.push(pair(b, a));
  }

  // What is left is matched by where it came from.
  for (const a of [...remainingAfter]) {
    const index = remainingBefore.findIndex((b) => urlOf(b) === urlOf(a));
    if (index === -1) continue;
    const b = remainingBefore.splice(index, 1)[0];
    remainingAfter.splice(remainingAfter.indexOf(a), 1);

    if (b.content.textSha256 !== a.content.textSha256) {
      changed.push({ ...pair(b, a), diff: diffWords(b.content.extractedText, a.content.extractedText) });
    } else {
      reattributed.push({ ...pair(b, a), fields: changedFields(b, a) });
    }
  }

  return {
    unchanged,
    reframed,
    reattributed,
    changed,
    added: remainingAfter.map(describe),
    removed: remainingBefore.map(describe),
  };
}

function pair(b, a) {
  return { url: urlOf(a), before: describe(b), after: describe(a) };
}

function describe(record) {
  return {
    key: record.citationKey,
    title: record.content.pageTitle,
    url: urlOf(record),
    capturedAt: record.capture.capturedAt,
  };
}

/** The canonical URL when the page declared one; it is the address the publisher stands behind. */
function urlOf(record) {
  return record.content.canonicalUrl || record.content.sourceUrl;
}

/** Which bibliographic fields moved while the words stayed put. */
function changedFields(b, a) {
  const fields = ['pageTitle', 'siteName', 'publisher', 'publishedDate', 'modifiedDate'];
  const moved = fields
    .filter((f) => b.content[f] !== a.content[f])
    .map((f) => ({ field: f, before: b.content[f], after: a.content[f] }));

  const beforeAuthors = b.content.authors.map((n) => n.literal || n.family).join('; ');
  const afterAuthors = a.content.authors.map((n) => n.literal || n.family).join('; ');
  if (beforeAuthors !== afterAuthors) {
    moved.push({ field: 'authors', before: beforeAuthors, after: afterAuthors });
  }
  return moved;
}

/* ---------------------------------------------------------------- diffing */

/**
 * A word-level difference between two passages.
 *
 * Words rather than characters, because the question a reader has is "what does it say now",
 * and a character diff of changed prose is unreadable. Bounded: past a few thousand words the
 * quadratic table costs more than the answer is worth, so very long passages report where they
 * first diverge instead.
 *
 * @returns {{truncated: boolean, hunks: {removed: string, added: string, at: number}[]}}
 */
export function diffWords(beforeText, afterText) {
  const a = String(beforeText || '').split(/(\s+)/).filter((t) => t.trim());
  const b = String(afterText || '').split(/(\s+)/).filter((t) => t.trim());

  if (a.length > DIFF_WORD_LIMIT || b.length > DIFF_WORD_LIMIT) {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
    return {
      truncated: true,
      hunks: [{
        at: i,
        removed: a.slice(i, i + 12).join(' '),
        added: b.slice(i, i + 12).join(' '),
      }],
    };
  }

  // Longest common subsequence over words, walked back into hunks.
  const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i][j] = a[i] === b[j]
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }

  const hunks = [];
  let i = 0;
  let j = 0;
  let removed = [];
  let added = [];
  let at = 0;

  const flush = () => {
    if (removed.length || added.length) {
      hunks.push({ at, removed: removed.join(' '), added: added.join(' ') });
    }
    removed = [];
    added = [];
  };

  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      flush();
      i += 1;
      j += 1;
      at = i;
      continue;
    }
    if (!removed.length && !added.length) at = i;
    if (table[i + 1][j] >= table[i][j + 1]) removed.push(a[i++]);
    else added.push(b[j++]);
  }
  while (i < a.length) removed.push(a[i++]);
  while (j < b.length) added.push(b[j++]);
  flush();

  return { truncated: false, hunks };
}

/* ---------------------------------------------------------------- reporting */

function report(beforeDir, afterDir, result, strict) {
  const lines = [];
  const settled = result.unchanged.length + result.reframed.length;

  lines.push('Comparing bundles');
  lines.push(`  before: ${beforeDir}`);
  lines.push(`  after:  ${afterDir}`);
  lines.push('');
  lines.push(`  ${settled} source${settled === 1 ? '' : 's'} unchanged` +
    (result.reframed.length ? ` (${result.reframed.length} re-captured with a different image)` : ''));
  if (result.reattributed.length) lines.push(`  ${result.reattributed.length} with the same text but changed attribution`);
  if (result.added.length) lines.push(`  ${result.added.length} added`);
  if (result.removed.length) lines.push(`  ${result.removed.length} removed`);
  lines.push('');

  if (result.changed.length) {
    lines.push(`TEXT CHANGED — ${result.changed.length}:`);
    lines.push('');
    for (const change of result.changed) {
      lines.push(`  ${change.url}`);
      lines.push(`    was  ${change.before.key} captured ${change.before.capturedAt}`);
      lines.push(`    now  ${change.after.key} captured ${change.after.capturedAt}`);
      for (const hunk of change.diff.hunks.slice(0, 5)) {
        if (hunk.removed) lines.push(`    -  ${truncate(hunk.removed)}`);
        if (hunk.added) lines.push(`    +  ${truncate(hunk.added)}`);
      }
      if (change.diff.hunks.length > 5) {
        lines.push(`    … and ${change.diff.hunks.length - 5} more differences`);
      }
      if (change.diff.truncated) lines.push('    (passage too long for a full diff; showing where it first diverges)');
      lines.push('');
    }
    lines.push('  A source whose text has changed no longer says what your citation says it said.');
    lines.push('  Re-read it before publishing anything that depends on it.');
    lines.push('');
  } else {
    lines.push('  [ok  ] no source changed what it says');
  }

  if (result.reattributed.length) {
    lines.push('');
    lines.push('Same text, changed attribution:');
    for (const item of result.reattributed) {
      lines.push(`  ${item.url}`);
      for (const field of item.fields) {
        lines.push(`    ${field.field}: ${JSON.stringify(field.before)} → ${JSON.stringify(field.after)}`);
      }
    }
  }

  if (result.removed.length) {
    lines.push('');
    lines.push(`${strict ? 'REMOVED' : 'No longer captured'} — ${result.removed.length}:`);
    for (const item of result.removed) lines.push(`  ${item.key}  ${item.title || item.url}`);
  }

  process.stdout.write(`${lines.join('\n')}\n`);
}

function truncate(text, max = 96) {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

if (process.argv[1]?.endsWith('compare-bundles.mjs')) {
  main().catch((err) => {
    process.stderr.write(`${err.stack || err}\n`);
    process.exit(2);
  });
}
