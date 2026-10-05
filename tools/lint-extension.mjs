#!/usr/bin/env node
/**
 * Static checks that a project with no build step would otherwise only discover at runtime.
 *
 * Nothing resolves imports, validates the manifest, or notices that a file moved until Chrome
 * tries to load it — and by then the failure shows up as a blank panel or a silent listener. These
 * checks cost nothing and run in CI.
 *
 *   0a. No tool declares a const or let below a top-level `await main()`. Top-level await runs
 *       the call before the rest of the module body, so such a declaration is still in its
 *       temporal dead zone when the call needs it. This has cost real time three times.
 *   0. Every script parses. Cheap, and it catches the class of mistake a careless edit makes —
 *      a duplicated declaration, an unbalanced brace — which otherwise surfaces only when the
 *      one test that happens to import that module runs.
 *   1. Every path the manifest names exists.
 *   2. Every relative import resolves to a real file.
 *   3. The pure modules stay pure: no chrome.*, no DOM. They are imported by Node tools, where
 *      touching either would throw.
 *   4. The content script imports nothing — executeScript({files}) does not inject modules, so an
 *      import there is a silent no-op that leaves the page half-wired.
 *   5. Every chrome.* namespace the code uses is covered by a declared permission. An undeclared
 *      one fails at the call site, usually inside a listener where nobody sees the error.
 *   6. Every stylesheet and script an HTML page references exists.
 *
 * Usage: node tools/lint-extension.mjs
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');

/** Modules that must run unchanged under Node, because tools/ imports them. */
const PURE_MODULES = [
  'lib/canon.js',
  'lib/hash.js',
  'lib/dates.js',
  'lib/citation.js',
  'lib/csv.js',
  'lib/schema.js',
  'lib/names.js',
  'lib/corpus.js',
  'lib/bundle.js',
];

/**
 * chrome.* namespaces that need no permission entry.
 *
 * `tabs` is here because the methods SnipCite uses from it — query, sendMessage, and
 * captureVisibleTab — are gated by activeTab rather than by a "tabs" entry. Declaring "tabs"
 * would additionally hand over every tab's URL and title at all times, which is exactly the
 * over-request this check exists to prevent.
 */
const FREE_NAMESPACES = new Set(['runtime', 'i18n', 'extension', 'tabs']);

const problems = [];

await main();

async function main() {
  const manifest = JSON.parse(await readFile(join(SRC, 'manifest.json'), 'utf8'));
  const files = await walk(SRC);
  const scripts = files.filter((f) => f.endsWith('.js'));

  await checkSyntax(scripts);
  await checkEntryPointOrder();
  await checkManifestPaths(manifest);
  await checkImports(scripts);
  await checkPurity();
  await checkContentScript();
  await checkPermissions(manifest, scripts);
  await checkHtmlReferences(files.filter((f) => f.endsWith('.html')));

  if (problems.length) {
    console.log(`${problems.length} problem${problems.length === 1 ? '' : 's'}:`);
    for (const p of problems) console.log(`  - ${p}`);
    process.exit(1);
  }
  console.log(`extension lint clean (${scripts.length} scripts, ${files.length} files)`);
}

/* ---------------------------------------------------------------- checks */

async function checkSyntax(scripts) {
  // node --check parses ES modules directly, so this needs no parser of its own.
  const results = await Promise.all(
    scripts.map(async (file) => {
      try {
        await execFileAsync(process.execPath, ['--check', file]);
        return null;
      } catch (err) {
        const message = String(err.stderr || err.message)
          .split('\n')
          .find((line) => /Error/.test(line)) || 'failed to parse';
        return `${rel(file)} does not parse: ${message.trim()}`;
      }
    })
  );
  problems.push(...results.filter(Boolean));
}

/**
 * Catch an entry point called above the declarations it depends on.
 *
 * Function declarations hoist and are fine; `const` and `let` do not. The failure mode is nasty:
 * the module throws a ReferenceError naming a constant that is plainly right there in the file,
 * and only under top-level await.
 */
async function checkEntryPointOrder() {
  const tools = (await readdir(join(ROOT, 'tools')))
    .filter((name) => name.endsWith('.mjs'))
    .map((name) => join(ROOT, 'tools', name));

  for (const file of tools) {
    const lines = (await readFile(file, 'utf8')).split('\n');
    const callAt = lines.findIndex((line) => /^await\s+[A-Za-z_$][\w$]*\(\);/.test(line));
    if (callAt === -1) continue;

    for (let i = callAt + 1; i < lines.length; i += 1) {
      if (/^(const|let)\s/.test(lines[i])) {
        problems.push(
          `${rel(file)} declares on line ${i + 1} below the top-level call on line ${callAt + 1}; ` +
          'move the call to the bottom of the module'
        );
        break;
      }
    }
  }
}

async function checkManifestPaths(manifest) {
  const paths = [
    manifest.background?.service_worker,
    manifest.side_panel?.default_path,
    manifest.options_ui?.page,
    ...Object.values(manifest.icons || {}),
    ...Object.values(manifest.action?.default_icon || {}),
  ].filter(Boolean);

  for (const path of new Set(paths)) {
    if (!(await exists(join(SRC, path)))) problems.push(`manifest.json names ${path}, which does not exist`);
  }

  if (manifest.background && manifest.background.type !== 'module') {
    problems.push('the service worker imports modules, so background.type must be "module"');
  }
}

async function checkImports(scripts) {
  for (const file of scripts) {
    const source = await readFile(file, 'utf8');
    for (const spec of importSpecifiers(source)) {
      if (!spec.startsWith('.')) {
        problems.push(`${rel(file)} imports "${spec}" — only relative imports work without a bundler`);
        continue;
      }
      const target = resolve(dirname(file), spec);
      if (!(await exists(target))) {
        problems.push(`${rel(file)} imports "${spec}", which does not resolve to a file`);
      }
    }
  }
}

async function checkPurity() {
  for (const name of PURE_MODULES) {
    const file = join(SRC, name);
    if (!(await exists(file))) {
      problems.push(`${name} is listed as a pure module but does not exist`);
      continue;
    }

    const source = stripCommentsAndStrings(await readFile(file, 'utf8'));
    for (const forbidden of ['chrome.', 'document.', 'window.', 'indexedDB', 'localStorage']) {
      if (source.includes(forbidden)) {
        problems.push(
          `${name} references ${forbidden} — pure modules are imported by tools/ under Node, where that throws`
        );
      }
    }
  }
}

async function checkContentScript() {
  const file = join(SRC, 'content', 'snip.js');
  const source = await readFile(file, 'utf8');
  if (importSpecifiers(source).length) {
    problems.push(
      'content/snip.js has an import — executeScript({files}) does not inject modules, so it must be self-contained'
    );
  }
}

async function checkPermissions(manifest, scripts) {
  const declared = new Set(manifest.permissions || []);
  // A few namespaces are implied by a manifest key rather than by a permission entry.
  if (manifest.commands) declared.add('commands');
  if (manifest.action) declared.add('action');
  if (manifest.side_panel) declared.add('sidePanel');

  const used = new Map();
  for (const file of scripts) {
    const source = stripCommentsAndStrings(await readFile(file, 'utf8'));
    for (const match of source.matchAll(/\bchrome\.([a-zA-Z]+)\b/g)) {
      if (!used.has(match[1])) used.set(match[1], new Set());
      used.get(match[1]).add(rel(file));
    }
  }

  for (const [namespace, files] of used) {
    if (FREE_NAMESPACES.has(namespace) || declared.has(namespace)) continue;
    problems.push(
      `chrome.${namespace} is used in ${[...files].join(', ')} but no matching permission is declared`
    );
  }

  // The reverse direction catches permissions asked for and then never used, which is the kind of
  // over-request that a reviewer rightly objects to.
  for (const permission of manifest.permissions || []) {
    const namespace = permission === 'unlimitedStorage' ? 'storage' : permission;
    if (['activeTab', 'scripting', 'unlimitedStorage'].includes(permission)) continue;
    if (!used.has(namespace)) {
      problems.push(`the manifest requests "${permission}" but no code uses chrome.${namespace}`);
    }
  }
}

async function checkHtmlReferences(htmlFiles) {
  for (const file of htmlFiles) {
    const source = await readFile(file, 'utf8');
    const refs = [
      ...[...source.matchAll(/<link[^>]+href="([^"]+)"/g)].map((m) => m[1]),
      ...[...source.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]),
    ];
    for (const ref of refs) {
      if (/^https?:/i.test(ref)) {
        problems.push(`${rel(file)} references ${ref} — Manifest V3 blocks remote resources`);
        continue;
      }
      if (!(await exists(resolve(dirname(file), ref)))) {
        problems.push(`${rel(file)} references ${ref}, which does not exist`);
      }
    }
  }
}

/* ---------------------------------------------------------------- helpers */

function importSpecifiers(source) {
  const out = [];
  for (const m of source.matchAll(/^\s*import\s+(?:[^'"]*?\bfrom\s*)?['"]([^'"]+)['"]/gm)) out.push(m[1]);
  for (const m of source.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push(m[1]);
  return out;
}

/**
 * Blank out comments and string literals before scanning for API use.
 *
 * Without this, a comment explaining why a module must not touch `chrome.` would itself fail the
 * purity check — which is both wrong and a strong disincentive to writing the explanation.
 */
function stripCommentsAndStrings(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
    .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/`(?:[^`\\]|\\.)*`/g, '``');
}

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else out.push(path);
  }
  return out;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function rel(path) {
  return relative(ROOT, path);
}
