#!/usr/bin/env node
/**
 * Verify a SnipCite bundle.
 *
 * Checks, in order:
 *   1. the five collection files and the snips/ directory exist
 *   2. manifest.json parses and declares a schema version this tool understands
 *   3. every record is structurally valid (lib/schema.js validateRecord)
 *   4. every record's contentHash, recordHash, and textSha256 recompute to the stored values
 *   5. citation keys run 1..N with no gaps, duplicates, or renumbering
 *   6. the descriptor's bundleHash matches the records it describes
 *   7. every PNG exists, hashes to its imageSha256, and has the dimensions the manifest claims
 *   8. every text file in the bundle regenerates byte-for-byte from manifest.json
 *   9. nothing extra is sitting in snips/ unreferenced
 *
 * Check 8 is the strongest one. Rather than parsing the markdown and CSV back — which would only
 * test the parser — it regenerates every derived file through the same lib/bundle.js the
 * extension writes with and compares bytes. Any hand edit to any derived file shows up here,
 * with the line it happened on.
 *
 * Check 7 is the one that catches DPR crop bugs: a manifest claiming 1440x612 for an image whose
 * IHDR says 720x306 means the crop math forgot to scale by device pixel ratio.
 *
 * Exits 0 when clean, 1 on any problem, 2 if the bundle could not be read at all.
 *
 * Usage:
 *   node tools/verify-bundle.mjs <bundle-dir> [--json] [--quiet]
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';

import { SCHEMA_VERSION, validateRecord, verifyRecordHashes, computeBundleHash, keySeq } from '../src/lib/schema.js';
import { allTextFiles, SNIPS_DIR, DESCRIPTOR_FILE, MANIFEST_JSON, MANIFEST_CSV, CORPUS_MD, CORPUS_JSONL } from '../src/lib/bundle.js';
import { readPngSize } from './png.mjs';

const REQUIRED_FILES = [DESCRIPTOR_FILE, MANIFEST_JSON, MANIFEST_CSV, CORPUS_MD, CORPUS_JSONL];

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const quiet = args.includes('--quiet');
  const dir = args.find((a) => !a.startsWith('--'));

  if (!dir) {
    process.stderr.write('usage: node tools/verify-bundle.mjs <bundle-dir> [--json] [--quiet]\n');
    process.exit(2);
  }

  const bundle = resolve(dir);
  const result = await verify(bundle);

  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (!quiet || result.problems.length) {
    report(bundle, result);
  }

  process.exit(result.readable ? (result.problems.length ? 1 : 0) : 2);
}

/**
 * @param {string} bundle absolute path to a collection directory
 * @returns {Promise<{readable: boolean, problems: string[], checks: object, stats: object}>}
 */
export async function verify(bundle) {
  const problems = [];
  const checks = {};
  const stats = {};

  // --- 1. the bundle is a directory with the files a bundle has -------------------------------
  if (!(await isDirectory(bundle))) {
    return { readable: false, problems: [`${bundle} is not a directory`], checks, stats };
  }

  for (const name of REQUIRED_FILES) {
    if (!(await exists(join(bundle, name)))) problems.push(`missing ${name}`);
  }
  if (!(await isDirectory(join(bundle, SNIPS_DIR)))) problems.push(`missing ${SNIPS_DIR}/ directory`);
  checks.layout = problems.length === 0;

  // --- 2. manifest.json parses ---------------------------------------------------------------
  let manifestDoc;
  try {
    manifestDoc = JSON.parse(await readFile(join(bundle, MANIFEST_JSON), 'utf8'));
  } catch (err) {
    problems.push(`${MANIFEST_JSON} could not be read or parsed: ${err.message}`);
    return { readable: false, problems, checks, stats };
  }

  if (manifestDoc.schemaVersion !== SCHEMA_VERSION) {
    problems.push(
      `${MANIFEST_JSON} declares schemaVersion ${manifestDoc.schemaVersion}; this tool understands ${SCHEMA_VERSION}`
    );
    // A version mismatch makes every check below meaningless, so stop rather than emit noise.
    return { readable: true, problems, checks, stats };
  }

  const descriptor = manifestDoc.collection;
  const records = Array.isArray(manifestDoc.records) ? manifestDoc.records : [];
  stats.snipCount = records.length;
  stats.bundleHash = descriptor && descriptor.bundleHash;

  if (!descriptor) problems.push(`${MANIFEST_JSON} has no collection descriptor`);
  if (!records.length) problems.push(`${MANIFEST_JSON} contains no records`);

  // --- 3 & 4. each record is valid and hashes to what it claims ------------------------------
  // Each check takes its own baseline, so one failing group does not drag the next down with it
  // and hide which part of the bundle is actually wrong.
  let before = problems.length;
  for (const record of records) {
    problems.push(...validateRecord(record));
    problems.push(...(await verifyRecordHashes(record)));
  }
  checks.records = problems.length === before;

  // --- 5. keys run 1..N, no gaps, no duplicates ----------------------------------------------
  before = problems.length;
  const seqs = records.map((r) => r.seq).sort((a, b) => a - b);
  const seen = new Set();
  for (const [i, seq] of seqs.entries()) {
    if (seen.has(seq)) problems.push(`seq ${seq} appears more than once`);
    seen.add(seq);
    if (seq !== i + 1) {
      problems.push(`seq runs ${seqs.join(', ')} — expected 1..${seqs.length} with no gaps`);
      break;
    }
  }
  for (const record of records) {
    if (keySeq(record.citationKey) !== record.seq) {
      problems.push(`${record.citationKey} does not correspond to seq ${record.seq}`);
    }
  }
  checks.sequence = problems.length === before;

  // --- 6. the bundle hash describes these records --------------------------------------------
  if (descriptor && records.length) {
    const expected = await computeBundleHash(records);
    if (expected !== descriptor.bundleHash) {
      problems.push(
        `bundleHash is ${descriptor.bundleHash} but these ${records.length} records hash to ${expected}`
      );
    }
    checks.bundleHash = expected === descriptor.bundleHash;
  }

  // --- 7. images exist, hash correctly, and are the size the manifest claims ------------------
  let imageProblems = 0;
  for (const record of records) {
    const rel = record.files && record.files.image;
    if (!rel) continue;

    const path = join(bundle, rel);
    let bytes;
    try {
      bytes = await readFile(path);
    } catch {
      problems.push(`${record.citationKey}: image ${rel} is missing`);
      imageProblems += 1;
      continue;
    }

    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== record.content.imageSha256) {
      problems.push(
        `${record.citationKey}: ${rel} hashes to ${digest} but the manifest says ${record.content.imageSha256}`
      );
      imageProblems += 1;
    }

    const size = readPngSize(bytes);
    if (!size) {
      problems.push(`${record.citationKey}: ${rel} is not a valid PNG`);
      imageProblems += 1;
    } else if (size.width !== record.content.imageWidth || size.height !== record.content.imageHeight) {
      problems.push(
        `${record.citationKey}: ${rel} is ${size.width}x${size.height} but the manifest claims ` +
          `${record.content.imageWidth}x${record.content.imageHeight} — if the ratio is the device ` +
          `pixel ratio, the crop forgot to scale`
      );
      imageProblems += 1;
    }
  }
  checks.images = imageProblems === 0;
  stats.imageCount = records.filter((r) => r.files && r.files.image).length;

  // --- 8. every derived text file regenerates byte-for-byte ----------------------------------
  let textProblems = 0;
  const expectedFiles = descriptor ? allTextFiles(descriptor, records) : [];
  for (const { path: rel, text: expected } of expectedFiles) {
    let actual;
    try {
      actual = await readFile(join(bundle, rel), 'utf8');
    } catch {
      problems.push(`${rel} is missing`);
      textProblems += 1;
      continue;
    }
    if (actual !== expected) {
      problems.push(`${rel} differs from what manifest.json regenerates — ${describeDiff(expected, actual)}`);
      textProblems += 1;
    }
  }
  checks.derivedFiles = textProblems === 0;
  stats.textFileCount = expectedFiles.length;

  // --- 9. nothing unreferenced is sitting in snips/ -------------------------------------------
  const referenced = new Set();
  for (const record of records) {
    for (const rel of Object.values(record.files || {})) {
      if (rel) referenced.add(rel);
    }
  }
  try {
    for (const name of await readdir(join(bundle, SNIPS_DIR))) {
      const rel = `${SNIPS_DIR}/${name}`;
      if (!referenced.has(rel)) {
        problems.push(`${rel} is not referenced by any record — an orphan from a deleted snip?`);
      }
    }
  } catch {
    // The missing-directory case was already reported in check 1.
  }
  checks.noOrphans = !problems.some((p) => p.includes('is not referenced'));

  return { readable: true, problems, checks, stats };
}

/* ---------------------------------------------------------------- reporting */

function report(bundle, { readable, problems, checks, stats }) {
  const lines = [];
  lines.push(`SnipCite bundle: ${bundle}`);

  if (readable && stats.snipCount != null) {
    lines.push(
      `  ${stats.snipCount} snips, ${stats.imageCount || 0} images, ${stats.textFileCount || 0} text files`
    );
    if (stats.bundleHash) lines.push(`  bundleHash ${stats.bundleHash}`);
  }
  lines.push('');

  const labels = {
    layout: 'bundle layout',
    records: 'record validity and hashes',
    sequence: 'citation key sequence',
    bundleHash: 'bundle hash',
    images: 'image files and dimensions',
    derivedFiles: 'derived files regenerate exactly',
    noOrphans: 'no unreferenced files',
  };
  for (const [key, label] of Object.entries(labels)) {
    if (!(key in checks)) continue;
    lines.push(`  [${checks[key] ? 'ok  ' : 'FAIL'}] ${label}`);
  }

  if (problems.length) {
    lines.push('');
    lines.push(`${problems.length} problem${problems.length === 1 ? '' : 's'}:`);
    for (const p of problems) lines.push(`  - ${p}`);
    lines.push('');
    lines.push('A bundle that does not verify should not be fed to a model: the citations in it');
    lines.push('may no longer describe the content beside them.');
  } else {
    lines.push('');
    lines.push('Bundle verifies clean.');
  }

  process.stdout.write(`${lines.join('\n')}\n`);
}

/**
 * Say where two files first differ, in terms a person can act on.
 *
 * Reports the line and column of the first differing character and quotes a window around it,
 * rather than quoting the head of a long line — on a single-line JSONL record or a 400-character
 * CSV row, the head is identical and tells you nothing.
 */
function describeDiff(expected, actual) {
  if (expected === actual) return 'no difference';

  if (expected.trim() === actual.trim()) {
    return 'the content matches but the surrounding whitespace does not';
  }

  let i = 0;
  while (i < expected.length && i < actual.length && expected[i] === actual[i]) i += 1;

  const before = expected.slice(0, i);
  const line = before.split('\n').length;
  const column = i - (before.lastIndexOf('\n') + 1) + 1;

  if (i === actual.length) {
    return `line ${line} column ${column}: the file ends here, where more was expected`;
  }
  if (i === expected.length) {
    return `line ${line} column ${column}: the file continues past where it should end`;
  }

  return (
    `line ${line} column ${column}: expected ${window(expected, i)} ` +
    `but found ${window(actual, i)}`
  );
}

/** A quoted window of text starting at the first difference, so the difference is visible. */
function window(text, at, width = 48) {
  const slice = text.slice(at, at + width);
  const quoted = JSON.stringify(slice);
  return at + width < text.length ? `${quoted.slice(0, -1)}..."` : quoted;
}

/* ---------------------------------------------------------------- fs helpers */

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

// Only run as a CLI; `verify` is importable for tests.
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('verify-bundle.mjs')) {
  main().catch((err) => {
    process.stderr.write(`${err.stack || err}\n`);
    process.exit(2);
  });
}
