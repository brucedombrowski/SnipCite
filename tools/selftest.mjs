#!/usr/bin/env node
/**
 * Prove the verifier catches what it claims to catch.
 *
 * A verifier that passes a clean bundle proves nothing on its own — it would also pass if every
 * check were `return true`. So each case here copies the fixture, damages it in one specific way,
 * and asserts that the expected check fails. The last case damages nothing, to confirm the
 * copies themselves are clean.
 *
 * Usage: node tools/selftest.mjs
 */

import { cp, mkdtemp, readFile, writeFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { verify } from './verify-bundle.mjs';
import { solidPng } from './png.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = join(ROOT, 'fixtures', 'sample-bundle');

const CASES = [
  {
    name: 'clean copy verifies',
    expect: null,
    async damage() {},
  },
  {
    name: 'edited extracted text file is caught',
    // The .txt is derived from the manifest's extractedText, so editing it in place is a
    // derived-file mismatch rather than an internal inconsistency in the record.
    expect: 'derivedFiles',
    async damage(dir) {
      await writeFile(join(dir, 'snips/S0001.txt'), 'Something else entirely.\n');
    },
  },
  {
    name: 'rewritten source text with regenerated files is still caught',
    // The scenario that matters most: someone changes what a source says, then regenerates every
    // derived file so the bundle looks internally consistent. textSha256 and contentHash are
    // computed from the text itself, so the edit has nowhere to hide.
    expect: 'records',
    async damage(dir) {
      await patchManifest(dir, (m) => {
        m.records[0].content.extractedText =
          m.records[0].content.extractedText.replace('four weeks', 'two weeks');
      });
      const { allTextFiles } = await import('../src/lib/bundle.js');
      const doc = await readManifest(dir);
      for (const { path, text } of allTextFiles(doc.collection, doc.records)) {
        await writeFile(join(dir, path), text, 'utf8');
      }
    },
  },
  {
    name: 'edited citation in manifest.json is caught',
    expect: 'records',
    // The unrelated checks must stay green. Each check takes its own baseline for exactly this
    // reason: a cascade would make the report say which part of the bundle is wrong incorrectly.
    alsoOk: ['sequence', 'bundleHash', 'images', 'noOrphans'],
    async damage(dir) {
      await patchManifest(dir, (m) => {
        m.records[0].citations.mla9 = 'Fabricated, A. "Invented Source." Nowhere, 2026.';
      });
    },
  },
  {
    name: 'silently changed publication date is caught',
    expect: 'records',
    async damage(dir) {
      await patchManifest(dir, (m) => {
        m.records[0].content.publishedDate = '2020-01-01';
      });
    },
  },
  {
    name: 'replaced image is caught',
    expect: 'images',
    async damage(dir) {
      const m = await readManifest(dir);
      await writeFile(join(dir, m.records[0].files.image), solidPng(1440, 612, [255, 0, 0]));
    },
  },
  {
    name: 'image at the wrong scale is caught (the DPR bug)',
    expect: 'images',
    async damage(dir) {
      // Half size in each dimension: exactly what a crop that forgot to multiply by a device
      // pixel ratio of 2 would produce.
      const m = await readManifest(dir);
      const png = solidPng(720, 306, [24, 24, 27]);
      await writeFile(join(dir, m.records[0].files.image), png);
      await patchManifest(dir, async (doc) => {
        const { createHash } = await import('node:crypto');
        doc.records[0].content.imageSha256 = createHash('sha256').update(png).digest('hex');
      });
      // Re-stamp the hashes so only the dimension mismatch remains to be found.
      await restamp(dir);
    },
  },
  {
    name: 'missing image is caught',
    expect: 'images',
    async damage(dir) {
      const m = await readManifest(dir);
      await unlink(join(dir, m.records[0].files.image));
    },
  },
  {
    name: 'hand-edited corpus.md is caught',
    expect: 'derivedFiles',
    async damage(dir) {
      const path = join(dir, 'corpus.md');
      const text = await readFile(path, 'utf8');
      await writeFile(path, text.replace('four weeks', 'two weeks'));
    },
  },
  {
    name: 'hand-edited manifest.csv is caught',
    expect: 'derivedFiles',
    async damage(dir) {
      const path = join(dir, 'manifest.csv');
      const text = await readFile(path, 'utf8');
      await writeFile(path, text.replace('2026-03-11', '2026-03-12'));
    },
  },
  {
    name: 'a deleted snip that leaves its files behind is caught',
    expect: 'sequence',
    async damage(dir) {
      await patchManifest(dir, (m) => {
        m.records = m.records.filter((r) => r.seq !== 2);
      });
      await restamp(dir);
    },
  },
  {
    name: 'a stale file in snips/ is caught',
    expect: 'noOrphans',
    async damage(dir) {
      await writeFile(join(dir, 'snips/S0099__leftover.png'), solidPng(4, 4, [0, 0, 0]));
    },
  },
  {
    name: 'a missing collection file is caught',
    expect: 'layout',
    async damage(dir) {
      await unlink(join(dir, 'corpus.jsonl'));
    },
  },
];

async function main() {
  let failures = 0;

  for (const testCase of CASES) {
    const dir = await mkdtemp(join(tmpdir(), 'snipcite-selftest-'));
    const bundle = join(dir, 'bundle');
    try {
      await cp(FIXTURE, bundle, { recursive: true });
      await testCase.damage(bundle);

      const result = await verify(bundle);
      const failed = Object.entries(result.checks)
        .filter(([, ok]) => !ok)
        .map(([k]) => k);

      let verdict;
      if (testCase.expect === null) {
        verdict = result.problems.length === 0;
      } else {
        verdict = failed.includes(testCase.expect);
      }

      // Checks the case says should stay green must actually be green.
      const wronglyFailed = (testCase.alsoOk || []).filter((name) => failed.includes(name));
      if (wronglyFailed.length) verdict = false;

      if (verdict) {
        const detail = testCase.expect === null ? 'clean' : `${testCase.expect} failed as expected`;
        console.log(`  ok    ${testCase.name} (${detail})`);
      } else {
        failures += 1;
        console.log(`  FAIL  ${testCase.name}`);
        console.log(
          `        expected check "${testCase.expect}" to fail; failing checks were [${failed.join(', ') || 'none'}]`
        );
        if (wronglyFailed.length) {
          console.log(`        these should have stayed green: ${wronglyFailed.join(', ')}`);
        }
        for (const p of result.problems.slice(0, 3)) console.log(`        - ${p}`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  console.log('');
  if (failures) {
    console.log(`${failures} of ${CASES.length} verifier self-tests failed`);
    process.exit(1);
  }
  console.log(`all ${CASES.length} verifier self-tests passed`);
}

/* ---------------------------------------------------------------- helpers */

async function readManifest(dir) {
  return JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
}

async function patchManifest(dir, mutate) {
  const doc = await readManifest(dir);
  await mutate(doc);
  const { canonicalizePretty } = await import('../src/lib/canon.js');
  await writeFile(join(dir, 'manifest.json'), canonicalizePretty(doc), 'utf8');
}

/**
 * Recompute every hash and regenerate every derived file, so a deliberate change to a bundle
 * leaves only the one fault the case is testing for rather than a cascade of hash mismatches.
 */
async function restamp(dir) {
  const { finalizeHashes, buildDescriptor } = await import('../src/lib/schema.js');
  const { allTextFiles } = await import('../src/lib/bundle.js');

  const doc = await readManifest(dir);
  for (const record of doc.records) await finalizeHashes(record);
  const descriptor = await buildDescriptor(doc.collection, doc.records);

  for (const { path, text } of allTextFiles(descriptor, doc.records)) {
    await writeFile(join(dir, path), text, 'utf8');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
