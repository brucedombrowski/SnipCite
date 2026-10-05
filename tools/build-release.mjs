#!/usr/bin/env node
/**
 * Build the delivery artifact: one zip, for one scan.
 *
 * A delivery that arrives as a folder, or as several files, is a delivery that has to be scanned
 * several times and reassembled by hand. This produces a single archive containing the extension,
 * the verification tools, the tests, and the documentation — everything needed to install it, run
 * it, and prove it does what it says.
 *
 * Three properties the artifact is built to have:
 *
 *   Nothing unexpected.  The file list comes from `git ls-files`, so an untracked scratch file,
 *                        a stray key, or a local build cannot be swept into a delivery. What ships
 *                        is exactly what is committed.
 *   Reproducible.        Entries are sorted and stamped with the commit date rather than the
 *                        filesystem's, so building the same commit twice gives the same bytes on
 *                        the same Node version.
 *   Self-describing.     MANIFEST.txt inside lists every file with its SHA-256, so a receiver can
 *                        confirm after scanning that nothing was altered in transit.
 *
 * The archive is built with the project's own src/lib/zip.js — the same writer the extension uses
 * to export a collection. The test procedure is generated into it, since a development release has
 * to carry the procedure its acceptance will be judged against.
 *
 * Usage:
 *   node tools/build-release.mjs [--verify] [--out dist]
 *
 *   --verify  extract the archive to a temporary directory and run the full test suite from it,
 *             which proves the delivery is complete rather than merely well-formed
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { createZip } from '../src/lib/zip.js';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Repository plumbing, not product. Everything else that is committed ships. */
const EXCLUDED = [/^\.github\//, /^\.gitignore$/];

await main();

async function main() {
  const args = process.argv.slice(2);
  const verify = args.includes('--verify');
  const outDir = resolve(ROOT, valueOf(args, '--out') || 'dist');

  const version = JSON.parse(await readFile(join(ROOT, 'src/manifest.json'), 'utf8')).version;
  const commit = (await git('rev-parse', '--short', 'HEAD')).trim();
  const commitDate = (await git('log', '-1', '--format=%cI')).trim();
  const dirty = (await git('status', '--porcelain')).trim();

  if (dirty) {
    console.log('warning: the working tree has uncommitted changes.');
    console.log('         The archive ships committed files only, so those changes will not be in it:');
    for (const line of dirty.split('\n').slice(0, 10)) console.log(`           ${line}`);
    console.log('');
  }

  const name = `SnipCite-${version}`;
  const paths = (await git('ls-files'))
    .split('\n')
    .filter(Boolean)
    .filter((p) => !EXCLUDED.some((pattern) => pattern.test(p)))
    .sort();

  // Read everything first so the manifest and the archive describe the same bytes.
  const files = [];
  for (const path of paths) {
    const data = new Uint8Array(await readFile(join(ROOT, path)));
    files.push({ path, data, sha256: createHash('sha256').update(data).digest('hex') });
  }

  // The test procedure is generated rather than committed: it is a rendering of
  // docs/verification-matrix.json, and a stale copy in the repository would be worse than none.
  files.push(await buildTestProcedure());

  const manifest = renderManifest({ name, version, commit, commitDate, files });
  const install = renderInstall({ name, version, commit, commitDate });

  const entries = [
    { path: `${name}/INSTALL.txt`, data: install },
    { path: `${name}/MANIFEST.txt`, data: manifest },
    ...files.map((f) => ({ path: `${name}/${f.path}`, data: f.data })),
  ].sort((a, b) => a.path.localeCompare(b.path));

  await mkdir(outDir, { recursive: true });
  const archivePath = join(outDir, `${name}.zip`);
  const zip = await createZip(entries, new Date(commitDate));
  const bytes = new Uint8Array(await zip.arrayBuffer());
  await writeFile(archivePath, bytes);

  const digest = createHash('sha256').update(bytes).digest('hex');
  await writeFile(`${archivePath}.sha256`, `${digest}  ${name}.zip\n`);

  console.log(`${archivePath}`);
  console.log(`  ${entries.length} files, ${(bytes.length / 1024).toFixed(0)} KB`);
  console.log(`  commit ${commit} (${commitDate.slice(0, 10)})`);
  console.log(`  sha256 ${digest}`);

  if (verify) await verifyArchive(archivePath, name);
}

/**
 * Render the test procedure into the archive.
 *
 * Built here rather than committed, so the procedure in a delivery always matches the matrix at
 * the delivered commit. A tester opens it on the machine under test, loads the results produced
 * there, and exports a report mapping every result to a requirement.
 */
async function buildTestProcedure() {
  const dir = await mkdtemp(join(tmpdir(), 'snipcite-procedure-'));
  try {
    await execFileAsync(
      process.execPath,
      [join(ROOT, 'tools/build-test-procedure.mjs'), '--out', dir],
      { cwd: ROOT }
    );
    const data = new Uint8Array(await readFile(join(dir, 'test-procedure.html')));
    return {
      path: 'test-procedure.html',
      data,
      sha256: createHash('sha256').update(data).digest('hex'),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Extract the archive and run the full suite from it.
 *
 * Checking that an archive unzips proves it is well-formed. Running the tests out of it proves it
 * is complete — that nothing the product needs was left behind in the repository.
 */
async function verifyArchive(archivePath, name) {
  console.log('');
  console.log('verifying the archive by running the suite from inside it');

  try {
    await execFileAsync('unzip', ['-v']);
  } catch {
    console.log('  skipped: no unzip binary available');
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), 'snipcite-release-'));
  try {
    await execFileAsync('unzip', ['-q', archivePath, '-d', dir]);
    const extracted = join(dir, name);

    // The suite's last check compares the fixture against git, which an extracted copy has no
    // repository for. Everything before it is what matters here.
    for (const [label, command, cmdArgs] of [
      ['unit tests', process.execPath, ['--test', ...(await listTests(extracted))]],
      ['extension lint', process.execPath, [join(extracted, 'tools/lint-extension.mjs')]],
      ['fixture bundle', process.execPath, [join(extracted, 'tools/verify-bundle.mjs'), join(extracted, 'fixtures/sample-bundle'), '--quiet']],
      ['verifier self-tests', process.execPath, [join(extracted, 'tools/selftest.mjs')]],
      ['page checks', process.execPath, [join(extracted, 'tools/page-test.mjs')]],
      ['UI checks', process.execPath, [join(extracted, 'tools/ui-test.mjs')]],
    ]) {
      try {
        await execFileAsync(command, cmdArgs, { cwd: extracted });
        console.log(`  ok    ${label}`);
      } catch (err) {
        console.log(`  FAIL  ${label}`);
        const output = `${err.stdout || ''}${err.stderr || ''}`.trim().split('\n').slice(-6);
        for (const line of output) console.log(`        ${line}`);
        process.exitCode = 1;
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function listTests(dir) {
  const { readdir } = await import('node:fs/promises');
  const names = await readdir(join(dir, 'tests'));
  return names.filter((n) => n.endsWith('.test.mjs')).map((n) => join(dir, 'tests', n));
}

/* ---------------------------------------------------------------- the two text files */

function renderManifest({ name, version, commit, commitDate, files }) {
  const lines = [
    `${name}`,
    `version ${version}`,
    `commit  ${commit}`,
    `dated   ${commitDate}`,
    '',
    'SHA-256 of every file in this archive, excluding INSTALL.txt and this manifest.',
    'Verify after scanning, from the directory this archive unpacked into:',
    '',
    '  shasum -a 256 -c <(sed -n "/^[0-9a-f]\\{64\\} /p" MANIFEST.txt | sed "s/  /  /")',
    '',
    'or on Windows, for a single file:',
    '',
    '  certutil -hashfile src\\manifest.json SHA256',
    '',
    `${'-'.repeat(78)}`,
    '',
  ];

  const width = Math.max(...files.map((f) => String(f.data.length).length));
  for (const file of files) {
    lines.push(`${file.sha256}  ${String(file.data.length).padStart(width)}  ${file.path}`);
  }

  lines.push('');
  lines.push(`${files.length} files`);
  return `${lines.join('\n')}\n`;
}

function renderInstall({ name, version, commit, commitDate }) {
  return `${name}
=================================================

A Chrome extension that captures web content as verifiable, citable bundles.

version   ${version}   (development preview)
commit    ${commit}
dated     ${commitDate}


WHAT IS IN HERE
-------------------------------------------------

  src/          the extension itself. This is what Chrome loads.
  tools/        verification tools. Plain Node, no dependencies.
  tests/        the test suite.
  test-procedure.html
                the controlled test procedure. Open it in a browser.
  fixtures/     test data, including a sample bundle and three National
                Archives transcripts used to check text extraction.
  docs/         design, record schema, citation rules, the LLM workflow,
                and a manual test checklist.
  MANIFEST.txt  SHA-256 of every file above.


INSTALLING
-------------------------------------------------

  1. Open Chrome and go to:  chrome://extensions
  2. Turn on "Developer mode" (top right).
  3. Click "Load unpacked".
  4. Select the "src" folder inside this directory.
  5. Click the SnipCite icon to open the side panel, then "Choose folder"
     to pick where captures are written.

Nothing is compiled, downloaded, or installed. The extension runs exactly
as the files here are written.


CAPTURING
-------------------------------------------------

  Ctrl/Cmd + Shift + S    drag a box around a region
  Ctrl/Cmd + Shift + Y    capture the whole visible page
  Ctrl/Cmd + Shift + U    capture selected text as a quotation

The same three are on the page's right-click menu.


TEST PROCEDURE
-------------------------------------------------

  test-procedure.html

Open it in Chrome on the machine under test. It lists every requirement,
every test step, and which steps verify which requirements, for two
campaigns: a development computer and a production-like computer.

Run the automated steps first, on this machine:

  node tools/run-suite.mjs --environment production-like --out results.json

Load that file into the procedure with "Load automated results", work
through the manual steps, then "Export report". The exported file is the
test report, with every result mapped to the requirement it verifies.

The same steps in plain text are in docs/MANUAL-TESTS.md. Requirements are
in docs/requirements.json and the cross-reference matrix in
docs/verification-matrix.json.


VERIFYING A BUNDLE
-------------------------------------------------

Requires Node 22 or later. No packages to install.

  node tools/verify-bundle.mjs "<folder>/<collection>"

Recomputes every hash, confirms each image is the size its record claims,
and regenerates every derived file to compare byte for byte.

  node tools/check-citations.mjs "<folder>/<collection>" draft.md

Resolves every [S0001] citation in generated text against the bundle and
reports any that do not exist.

  node tools/compare-bundles.mjs <older-bundle> <newer-bundle>

Re-capture your sources later and see which ones changed what they say.


RUNNING THE TESTS
-------------------------------------------------

  tools/test.sh

Runs everything: unit tests, a static lint of the extension, bundle
verification, and browser checks against whatever Chrome is installed.
Browser checks are skipped cleanly if there is no Chrome.


WHAT NEEDS A PERSON
-------------------------------------------------

Chrome requires a human for loading an unpacked extension, for granting
page access, and for the folder picker. docs/MANUAL-TESTS.md is the
checklist for those, in order, with what to expect at each step.


NETWORK AND DATA
-------------------------------------------------

The extension makes no network requests. It reads the page already open
in the tab and writes to the folder chosen. It requests no permission
over any website; access to a page is granted per-tab by the person using
it, through a keyboard shortcut, the toolbar icon, or the context menu.

The verification tools have no dependencies and make no network requests.


LICENSE
-------------------------------------------------

MIT. See LICENSE.
`;
}

/* ---------------------------------------------------------------- helpers */

async function git(...args) {
  const { stdout } = await execFileAsync('git', args, { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

function valueOf(args, flag) {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1];
}
