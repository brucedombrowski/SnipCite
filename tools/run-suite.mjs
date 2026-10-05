#!/usr/bin/env node
/**
 * Execute the automated steps of the verification matrix and record what happened.
 *
 * `tools/test.sh` exists to tell a developer whether the code is sound. This exists to produce
 * evidence: every automated step in `docs/verification-matrix.json` is run for one environment,
 * and the result — pass, fail, or not run with a reason — is written as JSON keyed by step id, so
 * it can be mapped back to requirements in a test report.
 *
 * A step that cannot run is recorded Not Run, never Pass. The distinction matters: a browser check
 * skipped for want of a browser has verified nothing, and a report that cannot say so is not a
 * report.
 *
 * Exits 0 when no step failed, 1 when any did.
 *
 * Usage:
 *   node tools/run-suite.mjs [--environment development|production-like] [--out results.json]
 *                            [--only TP-DEV-020,TP-DEV-030]
 *
 *   --only  run just these steps. Intended for a quick loop, and required by
 *           tools/procedure-test.mjs, which needs a real results file but would otherwise
 *           re-enter this runner through the very step that invokes it.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Resolved above `await main()` deliberately. Top-level await runs main() before the rest of this
 * module's body, so anything declared below it is still in its temporal dead zone while main() is
 * using it. The same trap cost an afternoon in tools/page-test.mjs.
 */
const testFiles = (await readdir(join(ROOT, 'tests')))
  .filter((n) => n.endsWith('.test.mjs'))
  .sort()
  .map((n) => join(ROOT, 'tests', n));

await main();

async function main() {
  const args = process.argv.slice(2);
  const environment = valueOf(args, '--environment') || 'development';
  const outPath = valueOf(args, '--out');
  const only = (valueOf(args, '--only') || '').split(',').map((s) => s.trim()).filter(Boolean);

  const matrix = JSON.parse(await readFile(join(ROOT, 'docs/verification-matrix.json'), 'utf8'));
  const all = matrix.steps.filter((s) => s.environment === environment && s.method === 'Automated');
  const steps = only.length ? all.filter((s) => only.includes(s.id)) : all;

  if (!steps.length) {
    process.stderr.write(
      only.length
        ? `none of ${only.join(', ')} is an automated step of "${environment}"\n`
        : `no automated steps for environment "${environment}"\n`
    );
    process.exit(1);
  }

  console.log(`Automated verification — ${environment}`);
  console.log(
    `  ${steps.length}${only.length ? ` of ${all.length}` : ''} steps, from docs/verification-matrix.json`
  );
  console.log('');

  const started = new Date().toISOString();
  const results = [];

  for (const step of steps) {
    const result = await run(step);
    results.push(result);

    const mark = { Pass: 'ok  ', Fail: 'FAIL', 'Not Run': '--  ' }[result.status];
    console.log(`  [${mark}] ${step.id}  ${step.title}`);
    if (result.status !== 'Pass') {
      for (const line of result.detail.split('\n').slice(0, 6)) {
        if (line.trim()) console.log(`           ${line}`);
      }
    }
  }

  const failed = results.filter((r) => r.status === 'Fail');
  const notRun = results.filter((r) => r.status === 'Not Run');

  console.log('');
  console.log(
    `  ${results.length - failed.length - notRun.length} passed, ` +
    `${failed.length} failed, ${notRun.length} not run`
  );

  if (outPath) {
    const report = {
      schema: 'snipcite-test-results/1',
      environment,
      partial: steps.length !== all.length,
      startedAt: started,
      finishedAt: new Date().toISOString(),
      host: await describeHost(),
      matrix: { id: matrix.matrix_info.id, version: matrix.matrix_info.version },
      results,
    };
    const target = resolve(ROOT, outPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${JSON.stringify(report, null, 2)}\n`);
    console.log('');
    console.log(`  results written to ${target}`);
  }

  process.exit(failed.length ? 1 : 0);
}

/**
 * Run one step and classify the outcome.
 *
 * A non-zero exit is a failure. A step whose tool reports it could not run — no browser, no
 * manifest to check — is Not Run, with the reason kept.
 */
async function run(step) {
  const [command, ...args] = expand(step.command);
  const base = { id: step.id, title: step.title, method: step.method, requirements: step.requirements };

  let stdout = '';
  let stderr = '';
  let code = 0;

  try {
    const out = await execFileAsync(command, args, { cwd: ROOT, maxBuffer: 32 * 1024 * 1024 });
    stdout = out.stdout;
    stderr = out.stderr;
  } catch (err) {
    stdout = err.stdout || '';
    stderr = err.stderr || String(err.message || err);
    code = typeof err.code === 'number' ? err.code : 1;
  }

  const output = `${stdout}${stderr}`.trim();

  // Tools say so when they could not run, rather than passing vacuously.
  if (/^skipped:/m.test(output) || (code === 2 && /no MANIFEST\.txt/i.test(output))) {
    return { ...base, status: 'Not Run', exitCode: code, detail: firstMeaningfulLine(output), output: tail(output) };
  }

  if (code !== 0) {
    return { ...base, status: 'Fail', exitCode: code, detail: tail(output, 12), output: tail(output) };
  }

  // A few steps need a second command to settle the question — regenerating a fixture proves
  // nothing until it is compared against what was committed.
  if (step.post_command) {
    const [postCommand, ...postArgs] = expand(step.post_command);
    try {
      await execFileAsync(postCommand, postArgs, { cwd: ROOT, maxBuffer: 32 * 1024 * 1024 });
    } catch (err) {
      return {
        ...base,
        status: 'Fail',
        exitCode: typeof err.code === 'number' ? err.code : 1,
        detail: `${step.post_command.join(' ')} reported a difference`,
        output: tail(`${err.stdout || ''}${err.stderr || ''}`),
      };
    }
  }

  return { ...base, status: 'Pass', exitCode: 0, detail: summarize(output), output: tail(output) };
}

/** Fill in the placeholders the matrix uses so it need not name a Node binary or list test files. */
function expand(command) {
  const out = [];
  for (const part of command) {
    if (part === '{node}') out.push(process.execPath);
    else if (part === '{tests}') out.push(...testFiles);
    else out.push(part);
  }
  return out;
}

/** The one line of a tool's output that states its result. */
function summarize(output) {
  const lines = output.split('\n').map((l) => l.trim()).filter(Boolean);
  const telling = lines.filter((l) =>
    /^(all |# pass |ℹ pass |extension lint clean|Bundle verifies|\[ok)/.test(l) ||
    /checks passed|tests? passed|verifies clean|every file matches/.test(l)
  );
  return (telling.length ? telling : lines).slice(-3).join(' · ');
}

function firstMeaningfulLine(output) {
  return output.split('\n').map((l) => l.trim()).find(Boolean) || '';
}

function tail(output, lines = 40) {
  return output.split('\n').slice(-lines).join('\n');
}

async function describeHost() {
  const os = await import('node:os');
  return {
    platform: `${os.platform()} ${os.release()}`,
    arch: os.arch(),
    node: process.versions.node,
    chrome: await chromeVersion(),
  };
}

/** Recorded in the report because a browser check is only evidence about the browser that ran it. */
async function chromeVersion() {
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    process.env.CHROME_PATH,
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      const { stdout } = await execFileAsync(candidate, ['--version']);
      return stdout.trim();
    } catch {
      // try the next
    }
  }
  return 'not found';
}

function valueOf(args, flag) {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1];
}
