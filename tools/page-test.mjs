#!/usr/bin/env node
/**
 * Run the content script against real pages in a real browser.
 *
 * The metadata ladder and the text extractor are the two parts of SnipCite that cannot be checked
 * without a DOM — and checking them against a hand-rolled fake DOM would only confirm that the
 * fake agrees with the code. So this serves fixture pages over localhost, drives headless Chrome
 * over the DevTools Protocol, and evaluates `content/snip.js` in each page.
 *
 * The content script is loaded as source with a stubbed `chrome.runtime.onMessage` that captures
 * its listener; the listener is then called directly. No extension is installed, which keeps the
 * test about extraction rather than about Chrome's extension plumbing.
 *
 * Node only, no dependencies — Node 22+ supplies the WebSocket.
 *
 * Usage: node tools/page-test.mjs
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { launch, NO_CHROME } from './cdp.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PAGES = join(ROOT, 'fixtures', 'pages');

/**
 * Declared above `await main()` on purpose.
 *
 * Top-level await runs main() before the rest of this module's body is evaluated, so anything
 * declared below it is still in its temporal dead zone while the server is answering requests.
 * With this further down the file every page quietly 404'd and every assertion failed against an
 * empty document — which looked exactly like a broken extractor.
 */
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };

let failures = 0;
let checks = 0;

await main();

async function main() {
  const snipSource = await readFile(join(ROOT, 'src', 'content', 'snip.js'), 'utf8');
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
    await metadataTests(browser, origin, snipSource);
    await regionTests(browser, origin, snipSource);
    await inlineMarkupTests(browser, origin, snipSource);
    await stabilityTests(browser, origin, snipSource);
    await constitutionTests(browser, origin, snipSource);
  } finally {
    await browser.close();
    server.close();
  }

  console.log('');
  if (failures) {
    console.log(`${failures} of ${checks} page checks failed`);
    process.exit(1);
  }
  console.log(`all ${checks} page checks passed`);
}

/* ---------------------------------------------------------------- the tests */

async function metadataTests(browser, origin, snipSource) {
  console.log('metadata ladder');

  // JSON-LD outranks OpenGraph and the tab title, and reads through an @graph.
  let page = await capture(browser, `${origin}/jsonld.html`, snipSource, 'viewport');
  is('jsonld: title from JSON-LD, not og: or <title>', page.page.pageTitle, 'Flight Planning Integration Panel');
  is('jsonld: provenance records the tier', page.page.provenance.pageTitle, 'jsonld');
  is('jsonld: author from JSON-LD', page.page.authors.join('; '), 'Dana Rivera');
  is('jsonld: published date', page.page.publishedDate, '2026-03-11');
  is('jsonld: modified date', page.page.modifiedDate, '2026-04-02');
  is('jsonld: site name', page.page.siteName, 'Example Space Agency');
  is('jsonld: canonical resolved to absolute', page.page.canonicalUrl, `${origin}/ops/flight-planning`);
  ok('jsonld: text extracted', page.text.includes('four weeks before execution'));

  // Highwire tags, the academic case, including repeated citation_author.
  page = await capture(browser, `${origin}/highwire.html`, snipSource, 'viewport');
  is('highwire: title', page.page.pageTitle, 'Deterministic Capture for Grounded Generation');
  is('highwire: provenance', page.page.provenance.pageTitle, 'highwire');
  is('highwire: both authors', page.page.authors.join(' | '), 'Rivera, Dana | Okafor, Ngozi');
  // The content script hands back raw strings; lib/dates.js does the parsing in the worker, and
  // is tested there. What matters here is that the right tag was read, slashes and all.
  is('highwire: date read verbatim from citation_publication_date', page.page.publishedDate, '2025/11/19');
  is('highwire: journal becomes site name', page.page.siteName, 'Example Technical Reports Server');

  // Dublin Core, common on government sites, with a month-only date.
  page = await capture(browser, `${origin}/dublincore.html`, snipSource, 'viewport');
  is('dublincore: publisher', page.page.publisher, 'Example Vendor Corporation');
  is('dublincore: provenance', page.page.provenance.publisher, 'dublincore');
  is('dublincore: month-only date', page.page.publishedDate, '2026-08');
  is('dublincore: title falls back to <title>', page.page.pageTitle, 'Interface Control, Revision C');
  is('dublincore: title provenance is the weakest tier', page.page.provenance.pageTitle, 'dom');

  // The case that matters most: a page that states nothing must yield nothing.
  page = await capture(browser, `${origin}/bare.html`, snipSource, 'viewport');
  is('bare: title from <title>', page.page.pageTitle, 'A page with no metadata at all');
  is('bare: no author invented', page.page.authors.length, 0);
  is('bare: author provenance is none', page.page.provenance.authors, 'none');
  is('bare: no date invented', page.page.publishedDate, '');
  is('bare: date provenance is none', page.page.provenance.publishedDate, 'none');
  is('bare: no site name invented', page.page.siteName, '');
  is('bare: no canonical invented', page.page.canonicalUrl, '');
}

async function regionTests(browser, origin, snipSource) {
  console.log('');
  console.log('region text extraction');

  // Three 200px bands. A region over the middle band must take the middle band's text and nothing
  // else — this is the check that would catch an off-by-a-device-pixel-ratio in the geometry.
  const middle = await captureRect(browser, `${origin}/regions.html`, snipSource, {
    x: 0, y: 210, width: 600, height: 180,
  });
  ok('region: middle band included', middle.includes('MIDDLE BAND TEXT'));
  ok('region: second middle paragraph included', middle.includes('MIDDLE SECOND PARAGRAPH'));
  ok('region: top band excluded', !middle.includes('TOP BAND TEXT'));
  ok('region: bottom band excluded', !middle.includes('BOTTOM BAND TEXT'));
  ok('region: paragraphs separated by a blank line', /MIDDLE BAND TEXT\n\nMIDDLE SECOND/.test(middle));

  // A region over nothing yields nothing rather than falling back to the whole page.
  const empty = await captureRect(browser, `${origin}/regions.html`, snipSource, {
    x: 900, y: 10, width: 200, height: 60,
  });
  is('region: empty area yields no text', empty, '');

  // A band only grazed at its edge is left out: a line follows the majority of itself.
  const grazing = await captureRect(browser, `${origin}/regions.html`, snipSource, {
    x: 0, y: 198, width: 600, height: 20,
  });
  ok('region: a barely-clipped line is excluded', !grazing.includes('MIDDLE BAND TEXT'));
}

/**
 * What actually changes a capture, and what does not.
 *
 * The reproducibility of a snip is not uniform across the three modes, and the difference is
 * entirely about how much geometry each one depends on. These assertions pin that down, because
 * the documented claim is only worth making if it is true of the code.
 */
/**
 * Extraction checked against a transcription nobody wrote for its benefit.
 *
 * Every other fixture here is a page written to test one thing, so each is as clean as the thing
 * it tests. These are real government pages — Drupal markup, tag managers, anchors nested inside
 * paragraphs, eighteenth-century spelling — and `fixtures/reference/us-constitution.json` is an
 * independent transcription of exactly these bytes, produced by a different tool in a different
 * repository.
 *
 * So the question stops being "does the extractor agree with itself" and becomes "does it agree
 * with someone else's transcription, character for character". That is the only kind of agreement
 * worth much, and it is what the whole corpus claim rests on: text captured from a page has to be
 * what the page says, not approximately what it says.
 */
async function constitutionTests(browser, origin, snipSource) {
  console.log('');
  console.log('extraction against an independent transcription');

  const catalog = JSON.parse(
    await readFile(join(ROOT, 'fixtures/reference/us-constitution.json'), 'utf8')
  );
  const amendment = (n) => catalog.amendments.find((a) => a.number === n).text;
  const section = (article, number) =>
    catalog.articles.find((a) => a.number === article).sections.find((x) => x.number === number).text;

  /* --- what a real government page offers, and what it does not --- */

  const bor = await capture(browser, `${origin}/nara/bill-of-rights.html`, snipSource, 'viewport');
  is('nara: title from JSON-LD', bor.page.pageTitle, 'The Bill of Rights: A Transcription');
  is('nara: provenance names the tier', bor.page.provenance.pageTitle, 'jsonld');
  is('nara: site name from OpenGraph', bor.page.siteName, 'National Archives');
  is('nara: the canonical URL is the real one', bor.page.canonicalUrl,
    'https://www.archives.gov/founding-docs/bill-of-rights-transcript');

  // The page states no author, so none is reported. This is the rule that matters most, now
  // exercised against a page nobody wrote for this test.
  is('nara: no author is invented for a page that names none', bor.page.authors.length, 0);
  is('nara: and that absence is recorded', bor.page.provenance.authors, 'none');

  // It does state dates, so they are reported. Note what they mean: the transcript page was
  // published in 2015 and revised in 2025. The document it transcribes is from 1791. A citation
  // tool reports what the page says about itself and leaves that distinction to the person.
  is('nara: the page publication date is read, not the document date', bor.page.publishedDate,
    '2015-11-04T10:56:14-05:00');
  is('nara: and the revision date too', bor.page.modifiedDate, '2025-08-07T08:58:32-04:00');

  /* --- the text has to match the transcription exactly --- */

  const firstAmendment = await captureQuote(browser, `${origin}/nara/bill-of-rights.html`,
    snipSource, 'h3 + p');
  is('quote: Amendment I matches the transcription character for character',
    firstAmendment.trim(), amendment('I'));

  const secondAmendment = await captureAroundHeading(browser, `${origin}/nara/bill-of-rights.html`,
    snipSource, 'Amendment II');
  ok('region: a box around Amendment II captures it in full', secondAmendment.includes(amendment('II')));
  ok('region: and does not reach its neighbours', !secondAmendment.includes(amendment('III')));

  /* --- the Preamble is one sentence interrupted by inline markup --- */

  // `<p><span class="larger"><strong>We the People</strong> of the United States, …</span></p>`.
  // Before text nodes were concatenated rather than joined, this came back as three lines.
  const preamble = await captureQuote(browser, `${origin}/nara/articles.html`, snipSource,
    'p:has(> span.larger)');
  is('quote: the Preamble survives the <strong> that interrupts it', preamble.trim(), catalog.preamble);
  ok('quote: including its original spelling', preamble.includes('common defence'));

  const sectionOne = await captureAroundHeading(browser, `${origin}/nara/articles.html`,
    snipSource, 'Section. 1.');
  ok('region: Article I Section 1 matches the transcription', sectionOne.includes(section('I', '1')));

  const articles = await capture(browser, `${origin}/nara/articles.html`, snipSource, 'viewport');
  is('articles: title from JSON-LD', articles.page.pageTitle,
    'The Constitution of the United States: A Transcription');

  /* --- the third transcript, whose amendments are split into sections --- */

  const later = await capture(browser, `${origin}/nara/amendments-11-27.html`, snipSource, 'viewport');
  is('amendments 11-27: title from JSON-LD', later.page.pageTitle, 'The Constitution: Amendments 11-27');
  is('amendments 11-27: no author invented', later.page.authors.length, 0);

  // This transcript puts a ratification line in italics between a heading and its text, and the
  // transcription treats the explanatory "Note:" paragraph as part of the amendment. A region
  // drawn over both prose paragraphs — the way a person would — should reproduce it.
  //
  // One genuine difference shows up here, and it is worth stating rather than hiding: the two
  // tools disagree about paragraph joining. The transcription runs paragraphs together with a
  // space; SnipCite separates blocks with a blank line, because a corpus reader needs to see where
  // one paragraph ended. Both are defensible, so the comparison normalizes that and only that.
  const eleventh = await captureProseAfter(browser, `${origin}/nara/amendments-11-27.html`,
    snipSource, 'AMENDMENT XI');
  is('region: Amendment XI matches the transcription word for word',
    eleventh.replace(/\n+/g, ' ').trim(), amendment('XI'));
}

async function inlineMarkupTests(browser, origin, snipSource) {
  console.log('');
  console.log('text extraction through inline markup');

  const whole = { x: 0, y: 0, width: 1200, height: 900 };
  const text = await captureRect(browser, `${origin}/inline.html`, snipSource, whole);
  const paragraphs = text.split('\n\n');

  // Almost all real prose carries a link or an emphasis somewhere. Joining text nodes rather than
  // concatenating them broke every sentence containing one, and no synthetic fixture had any.
  is('inline: emphasis does not break a sentence', paragraphs[0],
    'Congress shall make no law respecting an establishment of religion, or prohibiting the free exercise thereof.');
  is('inline: emphasis with no surrounding spaces does not gain any', paragraphs[1],
    'The word understood has no spaces around its emphasis.');
  is('inline: a link reads as part of its sentence', paragraphs[2],
    'See the linked clause for details.');

  is('inline: a <br> becomes a line break, not a missing space', paragraphs[3],
    'First line.\nSecond line.\nThird line.');

  ok('inline: aria-hidden content is excluded', !text.includes('Decorative text.'));
  ok('inline: but its siblings are kept', paragraphs[4] === 'Visible text. More visible text.');

  ok('inline: script contents are never captured', !text.includes('must not be captured'));
  is('inline: and the text around a script survives', paragraphs[5], 'Before script. After script.');

  is('inline: paragraphs are separated by a blank line', paragraphs[6], 'A plain final paragraph.');
  ok('inline: every paragraph accounted for', paragraphs.length === 7);
}

async function stabilityTests(browser, origin, snipSource) {
  console.log('');
  console.log('what changes a capture and what does not');

  // --- region: aimed at content, so framing jitter must not change the text ---
  const tight = await captureRect(browser, `${origin}/scroll.html`, snipSource, {
    x: 5, y: 310, width: 400, height: 80,
  });
  const loose = await captureRect(browser, `${origin}/scroll.html`, snipSource, {
    // Eleven pixels wider, seven taller, offset by three. A human re-drag, in other words.
    x: 2, y: 305, width: 411, height: 87,
  });
  is('region: a few pixels of drag jitter capture the same text', loose, tight);
  ok('region: and that text is the band aimed at', tight.includes('BRAVO BAND TEXT'));

  // --- viewport: depends on scroll, which is the point Bruce raised ---
  const atTop = await captureViewport(browser, `${origin}/scroll.html`, snipSource, { scrollY: 0 });
  const scrolled = await captureViewport(browser, `${origin}/scroll.html`, snipSource, { scrollY: 600 });
  ok('viewport: the top of the page captures the first bands', atTop.includes('ALPHA BAND TEXT'));
  ok('viewport: scrolling past them drops them', !scrolled.includes('ALPHA BAND TEXT'));
  ok('viewport: and picks up what is now on screen', scrolled.includes('CHARLIE BAND TEXT'));
  assert_not_equal('viewport: scrolling genuinely changes what was captured', atTop, scrolled);

  // --- viewport: depends on horizontal scroll too ---
  const left = await captureViewport(browser, `${origin}/scroll.html`, snipSource, { scrollX: 0 });
  const right = await captureViewport(browser, `${origin}/scroll.html`, snipSource, { scrollX: 1200 });
  ok('viewport: content off the right edge is not captured', !left.includes('ALPHA FAR RIGHT TEXT'));
  ok('viewport: scrolling right brings it in', right.includes('ALPHA FAR RIGHT TEXT'));

  // --- viewport: depends on zoom, because zoom changes how much fits on screen ---
  // Zooming in means fewer CSS pixels fit on screen, so less of the page is captured. The bands
  // are 300px tall, so a 250px viewport cannot reach the second one.
  const wide = await captureViewport(browser, `${origin}/scroll.html`, snipSource, { width: 1200, height: 900 });
  const zoomed = await captureViewport(browser, `${origin}/scroll.html`, snipSource, { width: 1200, height: 250 });
  ok('viewport: a tall window reaches the third band', wide.includes('CHARLIE BAND TEXT'));
  ok('viewport: zoomed in, less of the page fits', !zoomed.includes('BRAVO BAND TEXT'));
  ok('viewport: what remains is still captured', zoomed.includes('ALPHA BAND TEXT'));
  assert_not_equal('viewport: zoom genuinely changes what was captured', wide, zoomed);

  // --- quote: no geometry at all, so nothing above can move it ---
  const quoteA = await captureQuote(browser, `${origin}/scroll.html`, snipSource, '#c p', { scrollY: 0 });
  const quoteB = await captureQuote(browser, `${origin}/scroll.html`, snipSource, '#c p', { scrollY: 600, width: 500, height: 300 });
  is('quote: the same selection survives scroll and a resized window', quoteB, quoteA);
  ok('quote: and it is the text that was selected', quoteA.includes('CHARLIE BAND TEXT'));
}

/* ---------------------------------------------------------------- driving the page */

/**
 * Load the content script into the page with a stubbed chrome.runtime, then call its listener.
 */
async function capture(browser, url, snipSource, mode) {
  // A null url means "the page is already set up" — navigating again would discard the scroll
  // position or the text selection the caller just arranged.
  if (url) await browser.navigate(url);
  return browser.evaluate(`(async () => {
    let listener = null;
    window.chrome = { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } };
    delete window.__snipciteInstalled;
    ${snipSource}
    return await new Promise((resolve) => listener({ type: 'snipcite:begin', mode: ${JSON.stringify(mode)} }, null, resolve));
  })()`);
}

/**
 * A region capture of the box around a heading and the paragraph following it, measured from the
 * page itself. Drawing it by coordinates would be guessing where the text happens to land.
 */
async function captureAroundHeading(browser, url, snipSource, headingText) {
  // Tall enough that the whole section is on screen; a region only sees what is rendered.
  await browser.setViewport({ width: 1200, height: 4000 });
  await browser.navigate(url);

  // Measured from the page rather than guessed at in coordinates, so the test stays about
  // extraction rather than about where text happens to land.
  const rect = await browser.evaluate(`(() => {
    const heading = [...document.querySelectorAll('h2, h3, h4')]
      .find((h) => h.textContent.trim().replace(/\\s+/g, ' ') === ${JSON.stringify(headingText)});
    if (!heading) return null;
    const paragraph = heading.nextElementSibling;
    if (!paragraph) return null;
    const a = heading.getBoundingClientRect();
    const b = paragraph.getBoundingClientRect();
    return {
      x: Math.min(a.left, b.left),
      y: a.top,
      width: Math.max(a.width, b.width),
      height: b.bottom - a.top,
    };
  })()`);

  const text = rect ? await extractRect(browser, snipSource, rect) : '';
  await browser.clearViewport();
  if (!rect) throw new Error(`no heading "${headingText}" with a following element in ${url}`);
  return text;
}

/**
 * A viewport capture under a given scroll position and window size.
 */
async function captureViewport(browser, url, snipSource, { scrollX = 0, scrollY = 0, width = 1200, height = 900 } = {}) {
  await browser.setViewport({ width, height });
  await browser.navigate(url);
  await browser.evaluate(`window.scrollTo(${scrollX}, ${scrollY})`);
  const result = await capture(browser, null, snipSource, 'viewport');
  await browser.clearViewport();
  return result.text;
}

/**
 * A quotation capture of whatever a selector matches, under a given scroll position and size.
 */
async function captureQuote(browser, url, snipSource, selector, { scrollY = 0, width = 1200, height = 900 } = {}) {
  await browser.setViewport({ width, height });
  await browser.navigate(url);
  await browser.evaluate(`
    window.scrollTo(0, ${scrollY});
    const range = document.createRange();
    range.selectNodeContents(document.querySelector(${JSON.stringify(selector)}));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    true;
  `);
  const result = await capture(browser, null, snipSource, 'quote');
  await browser.clearViewport();
  return result.text;
}

/**
 * Region mode normally waits for a drag. The overlay is UI, not extraction, so the test calls the
 * internal text extractor with an explicit rectangle instead — which is also the only way to test
 * specific geometry deterministically.
 */
async function captureRect(browser, url, snipSource, rect) {
  await browser.navigate(url);
  return extractRect(browser, snipSource, rect);
}

/**
 * A region over the prose paragraphs that follow a heading, up to the next heading.
 *
 * Italic ratification lines are left out, which is what someone dragging a box around "the
 * amendment" would do — they are page furniture rather than the text of the law.
 */
async function captureProseAfter(browser, url, snipSource, headingText) {
  await browser.setViewport({ width: 1200, height: 4000 });
  await browser.navigate(url);

  const rect = await browser.evaluate(`(() => {
    const heading = [...document.querySelectorAll('h2, h3, h4')]
      .find((h) => h.textContent.trim().replace(/\\s+/g, ' ') === ${JSON.stringify(headingText)});
    if (!heading) return null;

    const paragraphs = [];
    for (let node = heading.nextElementSibling; node; node = node.nextElementSibling) {
      if (/^H[1-6]$/.test(node.tagName)) break;
      if (node.tagName !== 'P') continue;
      if (node.classList.contains('smaller')) continue; // the italic ratification line
      paragraphs.push(node);
    }
    if (!paragraphs.length) return null;

    const boxes = paragraphs.map((p) => p.getBoundingClientRect());
    const left = Math.min(...boxes.map((b) => b.left));
    const top = Math.min(...boxes.map((b) => b.top));
    return {
      x: left,
      y: top,
      width: Math.max(...boxes.map((b) => b.right)) - left,
      height: Math.max(...boxes.map((b) => b.bottom)) - top,
    };
  })()`);

  const text = rect ? await extractRect(browser, snipSource, rect) : '';
  await browser.clearViewport();
  if (!rect) throw new Error(`no prose paragraphs after "${headingText}" in ${url}`);
  return text;
}

/** Run the content script's text extractor over a rect on whatever page is already loaded. */
function extractRect(browser, snipSource, rect) {
  return browser.evaluate(`(async () => {
    let listener = null;
    window.chrome = { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } };
    delete window.__snipciteInstalled;
    window.__snipciteTestHook = null;
    ${exposeTextInRect(snipSource)}
    return window.__snipciteTestHook.textInRect(${JSON.stringify(rect)});
  })()`);
}

/**
 * Expose the content script's internal text extractor for testing.
 *
 * Appends to the IIFE that closes the file. Asserted rather than assumed, because a silent
 * no-match here would leave the hook undefined and the failure would look like a bug in
 * extraction rather than in the test.
 */
function exposeTextInRect(source) {
  const anchor = '})();';
  const at = source.lastIndexOf(anchor);
  if (at === -1) throw new Error('content/snip.js no longer ends in an IIFE; the test hook needs updating');
  return `${source.slice(0, at)}  window.__snipciteTestHook = { textInRect };\n${source.slice(at)}`;
}

/* ---------------------------------------------------------------- a local server */

function serve() {
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      const path = join(PAGES, req.url.split('?')[0]);
      try {
        const body = await readFile(path);
        res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'text/plain' });
        res.end(body);
      } catch {
        // Chrome asks for /favicon.ico on every page; a 404 is the correct answer.
        res.writeHead(404).end('not found');
      }
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, origin: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

/* ---------------------------------------------------------------- assertions */

function is(label, actual, expected) {
  checks += 1;
  if (actual === expected) {
    console.log(`  ok    ${label}`);
    return;
  }
  failures += 1;
  console.log(`  FAIL  ${label}`);
  console.log(`        expected ${JSON.stringify(expected)}`);
  console.log(`        actual   ${JSON.stringify(actual)}`);
}

function assert_not_equal(label, a, b) {
  checks += 1;
  if (a !== b) {
    console.log(`  ok    ${label}`);
    return;
  }
  failures += 1;
  console.log(`  FAIL  ${label} (both were ${JSON.stringify(String(a).slice(0, 60))})`);
}

function ok(label, condition) {
  checks += 1;
  if (condition) {
    console.log(`  ok    ${label}`);
    return;
  }
  failures += 1;
  console.log(`  FAIL  ${label}`);
}
