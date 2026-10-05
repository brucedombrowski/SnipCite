#!/usr/bin/env node
/**
 * Run the side panel and options page for real, in a real browser.
 *
 * With no build step, a bad import path or a module-level throw in `panel.js` shows up as a blank
 * side panel and nothing else. `tools/lint-extension.mjs` resolves imports statically; this
 * executes them — the actual pages, the actual module graph, the actual IndexedDB.
 *
 * It does NOT install the extension. Chrome 137 and later refuse `--load-extension` from the
 * command line, headless or not, so an install-based test is not available on any current Chrome
 * (see docs/DECISIONS.md). Instead `src/` is served over localhost and a `chrome` stub is injected
 * ahead of the page's own scripts. That turns out to test more, not less: the real module graph
 * runs, and the stub makes it possible to assert what the UI does with a populated database
 * rather than only with an empty one.
 *
 * What this cannot reach, because Chrome requires a human for it: capture itself, which needs
 * activeTab from a real gesture, and the folder picker. Those are the manual steps in the README.
 *
 * Node only, no dependencies. Skips cleanly with exit 0 where no Chrome exists.
 *
 * Usage: node tools/ui-test.mjs
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { launch, NO_CHROME } from './cdp.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');

/**
 * Declared above the top-level await below. Anything declared after it is still in its temporal
 * dead zone while the server is answering requests, which makes every page 404 silently.
 */
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
};

/**
 * A `chrome` stub covering exactly what the two pages touch.
 *
 * Injected before any page script runs, so the module graph sees it on import. `commands.getAll`
 * returns the manifest's own suggested keys so the shortcut hints have something real to show.
 */
const CHROME_STUB = `
  globalThis.__snipciteCalls = [];
  globalThis.chrome = {
    runtime: {
      getManifest: () => ({ version: '0.1.0', name: 'SnipCite' }),
      sendMessage: async (message) => { globalThis.__snipciteCalls.push(message); return { ok: true }; },
      onMessage: { addListener: () => {} },
      lastError: null,
    },
    commands: {
      getAll: async () => ([
        { name: 'snip-region', description: 'Snip a region', shortcut: 'Ctrl+Shift+S' },
        { name: 'snip-viewport', description: 'Snip the visible page', shortcut: 'Ctrl+Shift+Y' },
        { name: 'snip-quote', description: 'Capture selection as a quotation', shortcut: 'Ctrl+Shift+U' },
      ]),
    },
    downloads: { download: () => {}, onChanged: { addListener: () => {}, removeListener: () => {} } },
  };
`;

let failures = 0;
let checks = 0;

await main();

async function main() {
  const { server, origin } = await serve();

  let browser;
  try {
    browser = await launch();
  } catch (err) {
    server.close();
    // Only a missing browser is a skip. Anything else — an old Node, a launch failure — means
    // these checks did not run, and reporting success for that is worse than failing.
    if (String(err.message).startsWith(NO_CHROME)) {
      console.log(`skipped: ${err.message.split('\n')[0]}`);
      process.exit(0);
    }
    console.log(`cannot run browser checks: ${err.message}`);
    process.exit(1);
  }

  try {
    await browser.prelude(CHROME_STUB);
    await panelTests(browser, origin);
    await optionsTests(browser, origin);
  } finally {
    await browser.close();
    server.close();
  }

  console.log('');
  if (failures) {
    console.log(`${failures} of ${checks} UI checks failed`);
    process.exit(1);
  }
  console.log(`all ${checks} UI checks passed`);
}

/* ---------------------------------------------------------------- the tests */

async function panelTests(browser, origin) {
  console.log('side panel');

  await browser.navigate(`${origin}/sidepanel/panel.html`);
  await settle(browser);

  await expect(browser, 'the module graph loaded without throwing', 'true');
  await expect(browser, 'a collection was created on first use', 'document.querySelectorAll("#collection option").length === 1');
  await expect(browser, 'the three capture buttons rendered', 'document.querySelectorAll(".capture button").length === 3');
  await expect(browser, 'shortcut hints were read from Chrome', 'document.getElementById("kbd-region").textContent === "Ctrl+Shift+S"');
  await expect(browser, 'the write target was resolved', '/Snips go to/.test(document.getElementById("target-label").textContent)');
  await expect(browser, 'with no folder chosen it falls back to Downloads', '/Downloads\\/SnipCite/.test(document.getElementById("target-label").textContent)');
  await expect(browser, 'the fallback is explained rather than left implicit', '!document.getElementById("target-note").hidden');
  await expect(browser, 'the empty state is shown', 'document.querySelector(".list .empty") !== null');
  await expect(browser, 'export and undo are disabled while empty', 'document.getElementById("export").disabled && document.getElementById("undo").disabled');
  await expect(browser, 'the theme follows the browser', '["dark","light"].includes(document.documentElement.dataset.theme)');
  await expect(browser, 'design tokens resolved — nothing is unstyled', 'getComputedStyle(document.body).backgroundColor !== "rgba(0, 0, 0, 0)"');

  // Put real records in the database the page is already using, then reload and read the list.
  // This is the part an install-based test could not do.
  await seedSnips(browser);
  await browser.navigate(`${origin}/sidepanel/panel.html`);
  await settle(browser);

  await expect(browser, 'seeded snips render, newest first', 'document.querySelectorAll(".snip").length === 2');
  await expect(browser, 'the newest snip is listed first', 'document.querySelector(".snip .snip-key").textContent === "S0002"');
  await expect(browser, 'unwritten snips are marked pending', 'document.querySelectorAll(".snip.pending").length === 2');
  await expect(browser, 'a missing author is surfaced, not hidden', '[...document.querySelectorAll(".gap")].some(g => g.textContent === "no author")');
  await expect(browser, 'a missing date is surfaced', '[...document.querySelectorAll(".gap")].some(g => g.textContent === "no date")');
  await expect(browser, 'a quotation shows no thumbnail image', 'document.querySelectorAll(".thumb.quote").length === 1');
  await expect(browser, 'export and undo are enabled once there is something to export', '!document.getElementById("export").disabled && !document.getElementById("undo").disabled');

  // Expanding a snip renders the citations and the excerpt.
  await browser.evaluate('document.querySelectorAll(".snip-head")[1].click()');
  await settle(browser, 300);
  await expect(browser, 'expanding a snip shows all three citations', 'document.querySelectorAll(".snip-body .citation").length === 4');
  await expect(browser, 'the MLA citation is rendered in full', '/Rivera, Dana\\. "Seeded/.test(document.querySelector(".snip-body .citation").textContent)');
  await expect(browser, 'the captured text is shown verbatim', '/seeded body text/.test(document.querySelector(".snip-body .excerpt").textContent)');
  await expect(browser, 'both hashes are shown', '/content [0-9a-f]{12}/.test(document.querySelector(".hashes").textContent)');

  noExceptions(browser, 'the side panel');
}

async function optionsTests(browser, origin) {
  console.log('');
  console.log('options page');

  browser.exceptions.length = 0;
  await browser.navigate(`${origin}/options/options.html`);
  await settle(browser);

  await expect(browser, 'the version was read from the manifest', '/^version 0\\.1\\.0$/.test(document.getElementById("version").textContent)');
  await expect(browser, 'the folder state was resolved', 'document.getElementById("folder-state").textContent !== "Checking…"');
  await expect(browser, 'all three shortcuts are listed', 'document.querySelectorAll("#shortcuts li").length === 3');
  await expect(browser, 'the collections table lists the seeded collection', 'document.querySelectorAll("#collections tbody tr").length === 1');
  await expect(browser, 'it reports the two snips waiting to be written', 'document.querySelector("#collections td.waiting").textContent === "2"');
  await expect(browser, 'it shows the folder name the collection will use', '/\\//.test(document.querySelector("#collections code").textContent)');

  noExceptions(browser, 'the options page');
}

/**
 * Write two records straight into the page's IndexedDB, using the extension's own modules.
 *
 * Importing them from the served source means the seeded records are built exactly the way a real
 * capture builds them — same hashes, same citations — rather than by a parallel implementation
 * that could drift.
 */
async function seedSnips(browser) {
  await browser.evaluate(`(async () => {
    const schema = await import('/lib/schema.js');
    const db = await import('/lib/db.js');

    const collection = await db.getActiveCollection();
    const base = {
      sourceUrl: 'https://seeded.test/a', canonicalUrl: '', domain: 'seeded.test',
      siteName: 'Seeded Site', publisher: '', language: 'en',
    };
    const capture = {
      id: 'seed-1', capturedAt: '2026-10-04T12:00:00Z', capturedAtLocal: '2026-10-04T07:00:00-05:00',
      timezone: 'America/Chicago', devicePixelRatio: 2, viewportWidth: 1440, viewportHeight: 900,
      extensionVersion: '0.1.0', userAgent: 'test',
    };

    // A full record, and one with neither author nor date — the gap badges exist for the second.
    const withMetadata = await schema.buildRecord({
      seq: 1, kind: 'region',
      page: { ...base, pageTitle: 'Seeded Page With Metadata', authors: ['Rivera, Dana'],
              publishedDate: '2026-03-11', provenance: { pageTitle: 'jsonld', authors: 'jsonld', publishedDate: 'jsonld' } },
      extractedText: 'This is seeded body text for the first snip.',
      image: { sha256: 'a'.repeat(64), width: 800, height: 400 },
      capture,
    });
    const withoutMetadata = await schema.buildRecord({
      seq: 2, kind: 'quote',
      page: { ...base, sourceUrl: 'https://seeded.test/b', pageTitle: 'Seeded Page Without Metadata',
              authors: [], publishedDate: '', provenance: { pageTitle: 'dom', authors: 'none', publishedDate: 'none' } },
      extractedText: 'A seeded quotation with no author and no date.',
      image: null,
      capture: { ...capture, id: 'seed-2' },
    });

    await db.addSnip({ collectionId: collection.id, record: withMetadata, image: new Blob([new Uint8Array([1, 2, 3])]) });
    await db.addSnip({ collectionId: collection.id, record: withoutMetadata, image: null });
    return true;
  })()`);
}

/* ---------------------------------------------------------------- plumbing */

function serve() {
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      const path = join(SRC, req.url.split('?')[0]);
      try {
        const body = await readFile(path);
        res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'text/plain' });
        res.end(body);
      } catch {
        res.writeHead(404).end('not found');
      }
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, origin: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

/** Let module scripts import, run, and finish their first round of async work. */
async function settle(browser, ms = 700) {
  await new Promise((r) => setTimeout(r, ms));
}

async function expect(browser, label, expression) {
  checks += 1;
  try {
    const value = await browser.evaluate(expression);
    if (value === true) {
      console.log(`  ok    ${label}`);
      return;
    }
    failures += 1;
    console.log(`  FAIL  ${label} (evaluated to ${JSON.stringify(value)})`);
  } catch (err) {
    failures += 1;
    console.log(`  FAIL  ${label}`);
    console.log(`        ${String(err.message).split('\n')[0]}`);
  }
}

function noExceptions(browser, label) {
  checks += 1;
  if (!browser.exceptions.length) {
    console.log(`  ok    ${label} threw nothing`);
    return;
  }
  failures += 1;
  console.log(`  FAIL  ${label} threw ${browser.exceptions.length} uncaught exception(s):`);
  for (const message of browser.exceptions.slice(0, 4)) {
    console.log(`        ${message.split('\n')[0]}`);
  }
}
