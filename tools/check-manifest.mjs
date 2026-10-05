#!/usr/bin/env node
/**
 * Confirm an unpacked delivery is the delivery that was built.
 *
 * A release archive carries MANIFEST.txt listing every file with its SHA-256. This recomputes
 * them. It answers a narrow question that scanning does not: a scanner says a file is not
 * malicious, this says it is the same file that left the build.
 *
 * Only meaningful inside an unpacked archive. In a working repository there is no manifest to
 * check against, and the tool says so rather than inventing a result.
 *
 * Exits 0 when every file matches, 1 on any mismatch or missing file, 2 when there is no manifest.
 *
 * Usage: node tools/check-manifest.mjs [directory]
 */

import { readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

await main();

async function main() {
  const root = resolve(process.argv[2] || DEFAULT_ROOT);
  const manifestPath = join(root, 'MANIFEST.txt');

  let manifest;
  try {
    manifest = await readFile(manifestPath, 'utf8');
  } catch {
    process.stdout.write(
      `No MANIFEST.txt in ${root}.\n` +
      'This check applies to an unpacked release archive; a working repository has no manifest to\n' +
      'check against. Build one with: node tools/build-release.mjs\n'
    );
    process.exit(2);
  }

  const entries = parse(manifest);
  if (!entries.length) {
    process.stdout.write(`${manifestPath} lists no files.\n`);
    process.exit(1);
  }

  const problems = [];
  let checked = 0;

  for (const entry of entries) {
    const path = join(root, entry.path);

    let bytes;
    try {
      bytes = await readFile(path);
    } catch {
      problems.push(`${entry.path} is listed in the manifest but missing`);
      continue;
    }

    checked += 1;
    if (bytes.length !== entry.size) {
      problems.push(`${entry.path} is ${bytes.length} bytes, manifest says ${entry.size}`);
      continue;
    }

    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== entry.sha256) {
      problems.push(`${entry.path} hashes to ${digest}, manifest says ${entry.sha256}`);
    }
  }

  const lines = [`Archive manifest: ${manifestPath}`, ''];
  lines.push(`  ${checked} of ${entries.length} listed files read`);

  if (problems.length) {
    lines.push('');
    lines.push(`${problems.length} problem${problems.length === 1 ? '' : 's'}:`);
    for (const problem of problems) lines.push(`  - ${problem}`);
    lines.push('');
    lines.push('  These files are not the ones that were delivered. Do not install from this copy.');
    process.stdout.write(`${lines.join('\n')}\n`);
    process.exit(1);
  }

  lines.push('');
  lines.push('  [ok  ] every file matches the digest recorded when the archive was built');
  process.stdout.write(`${lines.join('\n')}\n`);
}

/**
 * Pull the digest lines out of the manifest, ignoring its header prose.
 *
 * Format per line: a 64-character digest, the byte count, then the path. Paths may contain spaces,
 * so the split is bounded rather than greedy.
 */
function parse(text) {
  const entries = [];
  for (const line of text.split('\n')) {
    const match = /^([0-9a-f]{64})\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (match) entries.push({ sha256: match[1], size: Number(match[2]), path: match[3] });
  }
  return entries;
}
