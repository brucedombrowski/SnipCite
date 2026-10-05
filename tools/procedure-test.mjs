#!/usr/bin/env node
/**
 * Exercise the test procedure in a browser.
 *
 * The procedure is the controlled artifact a release is accepted against, and its whole job is to
 * turn automated results plus a tester's observations into a report mapped to requirements. If the
 * import path or the roll-up is wrong, the delivery is wrong in a way no other test would notice.
 *
 * Node only, no dependencies. Skips cleanly with exit 0 where no Chrome exists.
 *
 * Usage: node tools/procedure-test.mjs
 */

import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { launch, NO_CHROME } from './cdp.mjs';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.json': 'application/json' };

let failures = 0;
let checks = 0;

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'snipcite-procedure-test-'));

  try {
    // Build the procedure and a results file to feed it, exactly as a tester would have them.
    await execFileAsync(process.execPath, [join(ROOT, 'tools/build-test-procedure.mjs'), '--out', dir], { cwd: ROOT });
    // Three fast steps, not the whole campaign. The campaign contains the step that runs this
    // file, so invoking it unfiltered would recurse. These three are chosen so that at least one
    // requirement is covered entirely by them, which is what makes the roll-up assertions mean
    // something.
    await execFileAsync(
      process.execPath,
      [
        join(ROOT, 'tools/run-suite.mjs'),
        '--environment', 'development',
        '--only', 'TP-DEV-010,TP-DEV-020,TP-DEV-030',
        '--out', join(dir, 'results.json'),
      ],
      { cwd: ROOT }
    );

    const { server, origin } = await serve(dir);
    let browser;
    try {
      browser = await launch();
    } catch (err) {
      server.close();
      if (String(err.message).startsWith(NO_CHROME)) {
        console.log(`skipped: ${err.message.split('\n')[0]}`);
        process.exit(0);
      }
      console.log(`cannot run procedure checks: ${err.message}`);
      process.exit(1);
    }

    try {
      await run(browser, origin, JSON.parse(await readFile(join(dir, 'results.json'), 'utf8')));
    } finally {
      await browser.close();
      server.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  console.log('');
  if (failures) {
    console.log(`${failures} of ${checks} procedure checks failed`);
    process.exit(1);
  }
  console.log(`all ${checks} procedure checks passed`);
}

async function run(browser, origin, results) {
  console.log('test procedure');

  await browser.navigate(`${origin}/test-procedure.html`);
  await settle();

  await expect(browser, 'every step from the matrix is rendered',
    `document.querySelectorAll('.step').length === ${countSteps()}`);
  await expect(browser, 'every requirement appears in the cross-reference',
    `document.querySelectorAll('table tbody tr').length === ${countRequirements()}`);
  await expect(browser, 'nothing is passed before anything is run',
    `/0 pass, 0 fail, 0 not run, ${countSteps()} pending/.test(document.querySelector('.summary').textContent)`);
  await expect(browser, 'the page is styled by the design tokens',
    "getComputedStyle(document.body).backgroundColor !== 'rgba(0, 0, 0, 0)'");

  // Drive the real import path with the real results file.
  const passed = results.results.filter((r) => r.status === 'Pass').length;
  await browser.evaluate(`(async () => {
    const response = await fetch('results.json');
    const file = new File([await response.text()], 'results.json', { type: 'application/json' });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    const input = document.getElementById('import-results');
    input.files = transfer.files;
    input.dispatchEvent(new Event('change'));
    return true;
  })()`);
  await settle(400);

  await expect(browser, 'importing results marks the automated steps passed',
    `document.querySelectorAll('.step.pass').length === ${passed}`);
  await expect(browser, 'and records what each reported',
    "document.querySelector('.step.pass textarea').value.length > 0");
  await expect(browser, 'the machine details are filled in from the results',
    "document.querySelector('#import-results').previousSibling !== null && " +
    "[...document.querySelectorAll('input')].some(i => /Chrome/i.test(i.value))");

  // SC-INT-020 is covered only by TP-DEV-010, which is among the steps just run.
  await expect(browser, 'a requirement covered only by passed steps rolls up to Pass',
    "[...document.querySelectorAll('table tbody tr')].some(r => /SC-INT-020/.test(r.textContent) && /Pass/.test(r.textContent))");

  // SC-SEC-020 is covered by TP-DEV-020, which passed, and TP-PRD-100, which has not been run.
  // A requirement is only as verified as its weakest covering step.
  await expect(browser, 'one passed step does not carry a requirement its other steps have not',
    "[...document.querySelectorAll('table tbody tr')].some(r => /SC-SEC-020/.test(r.textContent) && /Pending/.test(r.textContent))");

  // Now act as the tester for one manual step.
  await browser.evaluate(`(() => {
    const radio = document.querySelector('input[name="status-TP-PRD-130"][value="Pass"]');
    radio.click();
    return true;
  })()`);
  await settle(300);

  await expect(browser, 'marking a manual step updates the summary',
    `/${passed + 1} pass,/.test(document.querySelector('.summary').textContent)`);

  // TP-PRD-130 is the only step covering SC-CAP-010, so passing it carries the requirement.
  await expect(browser, 'passing the only step covering a requirement carries it',
    "[...document.querySelectorAll('table tbody tr')].some(r => /SC-CAP-010/.test(r.textContent) && /Pass/.test(r.textContent))");

  // The report is the deliverable; confirm it is produced and carries the mapping.
  const report = await browser.evaluate(`(() => {
    let captured = null;
    const realCreate = URL.createObjectURL;
    URL.createObjectURL = (blob) => { captured = blob; return realCreate.call(URL, blob); };
    [...document.querySelectorAll('button')].find((b) => b.textContent === 'Export JSON').click();
    URL.createObjectURL = realCreate;
    return captured ? captured.text() : null;
  })()`);

  checks += 1;
  if (!report) {
    failures += 1;
    console.log('  FAIL  exporting a report produces a file');
  } else {
    console.log('  ok    exporting a report produces a file');
    const parsed = JSON.parse(report);
    await assert('the report names the article under test', parsed.article.product === 'SnipCite' && Boolean(parsed.article.commit));
    await assert('the report carries every requirement', parsed.requirements.length === countRequirements());
    await assert('each requirement names the steps that verify it',
      parsed.requirements.every((r) => Array.isArray(r.verifiedBy) && r.verifiedBy.length > 0));
    await assert('each requirement carries a status', parsed.requirements.every((r) => typeof r.status === 'string'));
    await assert('the report carries every step', parsed.steps.length === countSteps());
    await assert('the manual result the tester entered is in the report',
      parsed.steps.find((s) => s.id === 'TP-PRD-130').status === 'Pass');
  }
}

/* ---------------------------------------------------------------- helpers */

const matrix = JSON.parse(await readFile(join(ROOT, 'docs/verification-matrix.json'), 'utf8'));
const requirements = JSON.parse(await readFile(join(ROOT, 'docs/requirements.json'), 'utf8'));

function countSteps() { return matrix.steps.length; }
function countRequirements() { return requirements.requirements.length; }

function serve(dir) {
  return new Promise((ok) => {
    const server = createServer(async (req, res) => {
      const path = join(dir, req.url.split('?')[0]);
      let body = null;
      try { body = await readFile(path); } catch { /* 404 below */ }
      if (body) res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'text/plain' }).end(body);
      else res.writeHead(404).end('not found');
    });
    server.listen(0, '127.0.0.1', () => ok({ server, origin: `http://127.0.0.1:${server.address().port}` }));
  });
}

function settle(ms = 500) {
  return new Promise((r) => setTimeout(r, ms));
}

async function expect(browser, label, expression) {
  checks += 1;
  try {
    if (await browser.evaluate(expression) === true) {
      console.log(`  ok    ${label}`);
      return;
    }
    failures += 1;
    console.log(`  FAIL  ${label}`);
  } catch (err) {
    failures += 1;
    console.log(`  FAIL  ${label}`);
    console.log(`        ${String(err.message).split('\n')[0]}`);
  }
}

async function assert(label, condition) {
  checks += 1;
  if (condition) console.log(`  ok    ${label}`);
  else {
    failures += 1;
    console.log(`  FAIL  ${label}`);
  }
}

// Invoked last: top-level await runs this before the rest of the module body is evaluated.
await main();
