/**
 * The page-side half of a capture: the selection overlay, the metadata ladder, and text
 * extraction.
 *
 * Injected on demand by the service worker, never declared in the manifest — a user gesture
 * grants activeTab, the worker injects this, and it tears nothing of the page's own state.
 *
 * It is a plain script, not a module. `chrome.scripting.executeScript({files})` does not inject
 * modules, so this file imports nothing and shares nothing with src/lib/. It gathers raw strings
 * and hands them to the worker; all parsing, normalizing, and hashing happens there, with the
 * shared pure modules. That split is deliberate — the extraction rules live where the page is,
 * and the format rules live where the format is.
 *
 * Re-injection is harmless: the guard below makes a second injection a no-op, and the message
 * listener installed the first time keeps serving.
 */

(() => {
  if (window.__snipciteInstalled) return;
  window.__snipciteInstalled = true;

  const OVERLAY_HOST_ID = 'snipcite-overlay-host';
  const TOAST_HOST_ID = 'snipcite-toast-host';

  /** A region smaller than this in either axis is almost certainly a stray click, not a drag. */
  const MIN_REGION_PX = 8;

  /** A line of text counts as inside the region when at least this much of it is inside. */
  const LINE_INSIDE_RATIO = 0.5;

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return undefined;

    if (message.type === 'snipcite:toast') {
      showToast(message.message, message.level);
      sendResponse({ ok: true });
      return false;
    }

    if (message.type !== 'snipcite:begin') return undefined;

    begin(message.mode)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, reason: 'error', detail: String(err && err.message || err) }));

    return true; // response is asynchronous
  });

  async function begin(mode) {
    if (mode === 'quote') return captureQuote();
    if (mode === 'viewport') return captureViewport();
    if (mode === 'region') return captureRegion();
    return { ok: false, reason: 'error', detail: `unknown mode "${mode}"` };
  }

  /* ============================================================ capture modes */

  function captureViewport() {
    const rect = { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
    return {
      ok: true,
      mode: 'viewport',
      page: extractPageMetadata(),
      text: textInRect(rect),
      viewport: viewportInfo(),
      crop: null, // the whole captured image is the snip; nothing to crop
      region: null,
      cssSelector: '',
      iframeOverlap: iframesIntersecting(rect).length > 0,
    };
  }

  function captureQuote() {
    const selection = window.getSelection();
    const text = selection ? selection.toString() : '';
    if (!text.trim()) return { ok: false, reason: 'no-selection' };

    const anchor = selection.rangeCount ? commonElement(selection.getRangeAt(0)) : null;

    return {
      ok: true,
      mode: 'quote',
      page: extractPageMetadata(),
      text,
      viewport: viewportInfo(),
      crop: null,
      region: null,
      cssSelector: anchor ? cssPath(anchor) : '',
      iframeOverlap: false,
    };
  }

  async function captureRegion() {
    const rect = await dragRegion();
    if (!rect) return { ok: false, reason: 'cancelled' };
    if (rect.width < MIN_REGION_PX || rect.height < MIN_REGION_PX) {
      return { ok: false, reason: 'empty-region' };
    }

    // The overlay is already gone by now, but the compositor may not have caught up. The worker
    // screenshots the live tab, so painting one dimmed frame would put the dim layer in the
    // capture. Two frames is the reliable minimum.
    await nextPaint();
    await nextPaint();

    const centre = document.elementFromPoint(
      Math.min(window.innerWidth - 1, rect.x + rect.width / 2),
      Math.min(window.innerHeight - 1, rect.y + rect.height / 2)
    );

    return {
      ok: true,
      mode: 'region',
      page: extractPageMetadata(),
      text: textInRect(rect),
      viewport: viewportInfo(),
      crop: rect,
      // The record keeps page coordinates, which stay meaningful after the page is scrolled or
      // reloaded; the crop above is in viewport coordinates, which is what the screenshot needs.
      region: {
        x: Math.round(rect.x + window.scrollX),
        y: Math.round(rect.y + window.scrollY),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      cssSelector: centre ? cssPath(centre) : '',
      iframeOverlap: iframesIntersecting(rect).length > 0,
    };
  }

  /* ============================================================ the selection overlay */

  /**
   * Dim the page and let the user drag a box.
   *
   * Lives in a shadow root so no page stylesheet can restyle it and nothing it does leaks back
   * into the page. Resolves with a viewport-coordinate rect, or null if cancelled.
   */
  function dragRegion() {
    return new Promise((resolve) => {
      const host = document.createElement('div');
      host.id = OVERLAY_HOST_ID;
      // The host is positioned and stacked here rather than in the shadow stylesheet, because a
      // page's own `div { position: static !important }` would otherwise win.
      host.style.cssText = [
        'all: initial',
        'position: fixed',
        'inset: 0',
        'z-index: 2147483647',
        'cursor: crosshair',
      ].join(';');

      const root = host.attachShadow({ mode: 'closed' });
      root.appendChild(styleElement());

      const scrim = document.createElement('div');
      scrim.className = 'scrim';

      const box = document.createElement('div');
      box.className = 'box';
      box.hidden = true;

      const readout = document.createElement('div');
      readout.className = 'readout';
      readout.hidden = true;

      const hint = document.createElement('div');
      hint.className = 'hint';
      hint.textContent = 'Drag to snip a region · Esc to cancel';

      root.append(scrim, box, readout, hint);
      document.documentElement.appendChild(host);

      let startX = 0;
      let startY = 0;
      let dragging = false;
      let current = null;

      // The page keeps its own scroll handlers; suppressing wheel events during a drag stops the
      // content moving out from under a selection that is already half-drawn.
      const blockScroll = (event) => {
        if (dragging) event.preventDefault();
      };

      const finish = (rect) => {
        window.removeEventListener('mousedown', onMouseDown, true);
        window.removeEventListener('mousemove', onMouseMove, true);
        window.removeEventListener('mouseup', onMouseUp, true);
        window.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('contextmenu', onContextMenu, true);
        window.removeEventListener('blur', onBlur, true);
        window.removeEventListener('wheel', blockScroll, { capture: true });
        host.remove();
        resolve(rect);
      };

      const onMouseDown = (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        dragging = true;
        startX = event.clientX;
        startY = event.clientY;
        hint.hidden = true;
        box.hidden = false;
        readout.hidden = false;
        draw(event.clientX, event.clientY);
      };

      const onMouseMove = (event) => {
        if (!dragging) return;
        event.preventDefault();
        event.stopPropagation();
        draw(event.clientX, event.clientY);
      };

      const onMouseUp = (event) => {
        if (!dragging) return;
        event.preventDefault();
        event.stopPropagation();
        dragging = false;
        draw(event.clientX, event.clientY);
        finish(current);
      };

      const onKeyDown = (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        finish(null);
      };

      const onContextMenu = (event) => {
        event.preventDefault();
        finish(null);
      };

      // Losing focus mid-drag — a notification, a tab switch — would leave the page dimmed with
      // no way back, so treat it as a cancel.
      const onBlur = () => finish(null);

      function draw(x, y) {
        const left = Math.min(startX, x);
        const top = Math.min(startY, y);
        const width = Math.abs(x - startX);
        const height = Math.abs(y - startY);
        current = { x: left, y: top, width, height };

        box.style.left = `${left}px`;
        box.style.top = `${top}px`;
        box.style.width = `${width}px`;
        box.style.height = `${height}px`;

        readout.textContent = `${Math.round(width)} × ${Math.round(height)}`;
        // Keep the readout on screen when the selection runs off the bottom or right edge.
        const below = top + height + 8;
        readout.style.top = `${below + 24 > window.innerHeight ? Math.max(0, top - 28) : below}px`;
        readout.style.left = `${Math.min(left, window.innerWidth - 90)}px`;
      }

      window.addEventListener('mousedown', onMouseDown, true);
      window.addEventListener('mousemove', onMouseMove, true);
      window.addEventListener('mouseup', onMouseUp, true);
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('contextmenu', onContextMenu, true);
      window.addEventListener('blur', onBlur, true);
      window.addEventListener('wheel', blockScroll, { capture: true, passive: false });
    });
  }

  /**
   * Overlay styling.
   *
   * The selection border is white over a dark outline rather than a single accent color, so it
   * meets the 3:1 non-text contrast requirement against any page it is drawn over — a blue border
   * on a blue page would vanish. The dimming, the border, and the size readout each signal the
   * selection independently, so none of the state is carried by color alone.
   */
  function styleElement() {
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      .scrim {
        position: fixed;
        inset: 0;
        background: rgba(10, 10, 10, 0.45);
      }
      .box {
        position: fixed;
        box-sizing: border-box;
        border: 2px solid #ffffff;
        outline: 1px solid rgba(0, 0, 0, 0.85);
        outline-offset: -3px;
        background: transparent;
        /* Punches the selection out of the scrim: everything outside the box stays dimmed. */
        box-shadow: 0 0 0 100vmax rgba(10, 10, 10, 0.45);
        pointer-events: none;
      }
      .readout, .hint {
        position: fixed;
        font: 600 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        color: #fafafa;
        background: rgba(10, 10, 10, 0.92);
        border: 1px solid rgba(250, 250, 250, 0.35);
        border-radius: 4px;
        padding: 4px 8px;
        white-space: nowrap;
        pointer-events: none;
      }
      .hint {
        top: 16px;
        left: 50%;
        transform: translateX(-50%);
      }
    `;
    return style;
  }

  function nextPaint() {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }

  /* ============================================================ in-page feedback */

  /**
   * A short message in the corner of the page.
   *
   * Confirmation belongs where the user is looking, which is the page they just snipped — not the
   * toolbar badge and not a side panel that may be closed. An error especially: "Chrome does not
   * allow screenshots of this page" is useless if it arrives somewhere the user is not.
   *
   * Level is carried by an icon and by wording as well as by color, so the three states are
   * distinguishable without relying on hue.
   */
  function showToast(message, level = 'ok') {
    const existing = document.getElementById(TOAST_HOST_ID);
    if (existing) existing.remove();

    const host = document.createElement('div');
    host.id = TOAST_HOST_ID;
    host.style.cssText = [
      'all: initial',
      'position: fixed',
      'top: 16px',
      'right: 16px',
      'z-index: 2147483647',
      'pointer-events: none',
    ].join(';');

    const root = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = `
      .toast {
        display: flex;
        gap: 8px;
        align-items: flex-start;
        max-width: 360px;
        font: 500 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        color: #fafafa;
        background: #18181b;
        border: 1px solid #3f3f46;
        border-left-width: 4px;
        border-radius: 6px;
        padding: 10px 12px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
      }
      .toast.ok    { border-left-color: #4ade80; }
      .toast.warn  { border-left-color: #fbbf24; }
      .toast.error { border-left-color: #f87171; }
      .mark { font-weight: 700; flex: none; }
      .toast.ok .mark    { color: #4ade80; }
      .toast.warn .mark  { color: #fbbf24; }
      .toast.error .mark { color: #f87171; }
    `;

    const toast = document.createElement('div');
    toast.className = `toast ${['ok', 'warn', 'error'].includes(level) ? level : 'ok'}`;

    const mark = document.createElement('span');
    mark.className = 'mark';
    mark.textContent = level === 'error' ? '!' : level === 'warn' ? '!' : '\u2713';

    const body = document.createElement('span');
    body.textContent = String(message || '');

    toast.append(mark, body);
    root.append(style, toast);
    document.documentElement.appendChild(host);

    // Errors stay longer, because they are the ones worth reading twice.
    setTimeout(() => host.remove(), level === 'error' ? 6000 : 2600);
  }

  /* ============================================================ metadata ladder */

  /**
   * Extract bibliographic metadata, best source first.
   *
   * Every field records which tier produced it, so a weak guess is auditable rather than
   * laundered into a citation. A field no tier could supply stays empty and is marked `none` —
   * never filled in from the URL, the heading, or anything else that merely looks plausible.
   */
  function extractPageMetadata() {
    const provenance = {};
    const jsonld = readJsonLd();

    const pick = (field, candidates) => {
      for (const [tier, value] of candidates) {
        const cleaned = typeof value === 'string' ? value.trim() : value;
        if (cleaned && (!Array.isArray(cleaned) || cleaned.length)) {
          provenance[field] = tier;
          return cleaned;
        }
      }
      provenance[field] = 'none';
      return Array.isArray(candidates[0] && candidates[0][1]) ? [] : '';
    };

    const pageTitle = pick('pageTitle', [
      ['jsonld', jsonld.title],
      ['highwire', meta('name', 'citation_title')],
      ['dublincore', metaAny(['DC.title', 'DCTERMS.title'])],
      ['opengraph', meta('property', 'og:title')],
      ['twitter', meta('name', 'twitter:title')],
      ['dom', document.title],
      ['dom', textOf(document.querySelector('h1'))],
    ]);

    const siteName = pick('siteName', [
      ['jsonld', jsonld.siteName],
      ['highwire', meta('name', 'citation_journal_title')],
      ['opengraph', meta('property', 'og:site_name')],
      ['dublincore', metaAny(['DC.publisher', 'DCTERMS.publisher'])],
      ['dom', meta('name', 'application-name')],
    ]);

    const authors = pick('authors', [
      ['jsonld', jsonld.authors],
      ['highwire', metaAll('name', 'citation_author')],
      ['dublincore', metaAllAny(['DC.creator', 'DCTERMS.creator'])],
      ['opengraph', metaAll('property', 'article:author').filter((a) => !/^https?:/i.test(a))],
      ['dom', [meta('name', 'author')].filter(Boolean)],
      ['dom', [textOf(document.querySelector('[rel="author"]'))].filter(Boolean)],
    ]);

    const publishedDate = pick('publishedDate', [
      ['jsonld', jsonld.published],
      ['highwire', metaAny(['citation_publication_date', 'citation_date'], 'name')],
      ['dublincore', metaAny(['DC.date', 'DCTERMS.issued', 'DC.date.issued'])],
      ['opengraph', meta('property', 'article:published_time')],
      ['dom', attrOf(document.querySelector('time[datetime]'), 'datetime')],
    ]);

    const modifiedDate = pick('modifiedDate', [
      ['jsonld', jsonld.modified],
      ['opengraph', meta('property', 'article:modified_time')],
      ['dublincore', metaAny(['DCTERMS.modified', 'DC.date.modified'])],
      ['dom', meta('name', 'last-modified')],
    ]);

    const publisher = pick('publisher', [
      ['jsonld', jsonld.publisher],
      ['highwire', meta('name', 'citation_publisher')],
      ['dublincore', metaAny(['DC.publisher', 'DCTERMS.publisher'])],
    ]);

    const canonicalUrl = pick('canonicalUrl', [
      ['dom', attrOf(document.querySelector('link[rel="canonical"]'), 'href')],
      ['opengraph', meta('property', 'og:url')],
    ]);

    const language = pick('language', [
      ['dom', document.documentElement.getAttribute('lang')],
      ['opengraph', meta('property', 'og:locale')],
      ['dublincore', metaAny(['DC.language', 'DCTERMS.language'])],
    ]);

    return {
      sourceUrl: location.href,
      canonicalUrl: absoluteUrl(canonicalUrl),
      domain: location.hostname,
      pageTitle,
      siteName,
      publisher,
      authors,
      publishedDate,
      modifiedDate,
      language,
      provenance,
    };
  }

  /**
   * Read schema.org metadata out of every ld+json block on the page.
   *
   * Real pages nest this inconsistently: a bare object, an array, or an `@graph`. All three are
   * flattened, and the first node of a type that describes a document wins. A malformed block is
   * skipped rather than thrown on — one bad script tag should not cost the page its metadata.
   */
  function readJsonLd() {
    const DOCUMENT_TYPES = new Set([
      'Article', 'NewsArticle', 'BlogPosting', 'ScholarlyArticle', 'TechArticle',
      'Report', 'WebPage', 'AboutPage', 'CollectionPage', 'CreativeWork', 'Dataset',
    ]);

    const nodes = [];
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      let parsed;
      try {
        parsed = JSON.parse(script.textContent);
      } catch {
        continue;
      }
      for (const node of [].concat(parsed)) {
        if (!node || typeof node !== 'object') continue;
        nodes.push(...(Array.isArray(node['@graph']) ? node['@graph'] : [node]));
      }
    }

    const doc =
      nodes.find((n) => [].concat(n['@type'] || []).some((t) => DOCUMENT_TYPES.has(t))) || {};

    return {
      title: str(doc.headline || doc.name),
      authors: namesOf(doc.author),
      published: str(doc.datePublished || doc.dateCreated),
      modified: str(doc.dateModified),
      publisher: str(doc.publisher && (doc.publisher.name || doc.publisher)),
      siteName: str(
        (doc.isPartOf && doc.isPartOf.name) ||
        (doc.publisher && doc.publisher.name) ||
        nodes.find((n) => [].concat(n['@type'] || []).includes('WebSite'))?.name
      ),
    };
  }

  /** schema.org authors arrive as a string, an object with a name, or an array of either. */
  function namesOf(author) {
    return []
      .concat(author || [])
      .map((a) => (typeof a === 'string' ? a : str(a && a.name)))
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function meta(attr, value) {
    return attrOf(document.querySelector(`meta[${attr}="${cssEscape(value)}" i]`), 'content');
  }

  function metaAll(attr, value) {
    return [...document.querySelectorAll(`meta[${attr}="${cssEscape(value)}" i]`)]
      .map((el) => (el.getAttribute('content') || '').trim())
      .filter(Boolean);
  }

  /** Try several meta names in order — Dublin Core in particular is spelled many ways. */
  function metaAny(names, attr = 'name') {
    for (const name of names) {
      const value = meta(attr, name);
      if (value) return value;
    }
    return '';
  }

  function metaAllAny(names, attr = 'name') {
    for (const name of names) {
      const values = metaAll(attr, name);
      if (values.length) return values;
    }
    return [];
  }

  /** Resolve a possibly-relative canonical href against the current page. */
  function absoluteUrl(href) {
    if (!href) return '';
    try {
      return new URL(href, location.href).href;
    } catch {
      return '';
    }
  }

  function cssEscape(value) {
    return String(value).replace(/["\\]/g, '\\$&');
  }

  function attrOf(element, attribute) {
    return element ? (element.getAttribute(attribute) || '').trim() : '';
  }

  function textOf(element) {
    return element ? (element.textContent || '').trim() : '';
  }

  function str(value) {
    return typeof value === 'string' ? value.trim() : '';
  }

  /* ============================================================ text extraction */

  /**
   * The text of every line that falls inside a viewport-coordinate rect.
   *
   * Works from line boxes rather than elements, because an element's bounding box says nothing
   * about which of its lines the user actually drew a box around. A text node is included when
   * any one of its line boxes is at least half inside the region — "half" because a line clipped
   * at the boundary should follow the majority of itself.
   *
   * A node that qualifies contributes all of its text, not just the lines that matched. Snipping
   * the first line of a paragraph and receiving half a sentence would be worse than receiving one
   * sentence more than was asked for, and a corpus of truncated sentences is a corpus of
   * misquotations.
   *
   * Text is accumulated per block element and concatenated, never joined. Almost all real prose
   * carries inline markup — a link, an emphasis, an anchor — and each of those splits a sentence
   * into several text nodes. Joining them with a separator turns "an <em>establishment</em> of
   * religion" into three lines; concatenating the nodes with their own whitespace intact leaves
   * the sentence as the page wrote it, and handles "un<em>der</em>stood" at the same time.
   */
  function textInRect(rect) {
    const root = document.body || document.documentElement;

    // Elements are visited as well as text, for two reasons: a <br> is a line break with no text
    // node to carry it, and rejecting an unwanted element skips its whole subtree rather than
    // testing every descendant one at a time.
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          if (IGNORED_TAGS.has(node.tagName)) return NodeFilter.FILTER_REJECT;
          if (node.getAttribute('aria-hidden') === 'true') return NodeFilter.FILTER_REJECT;
          return node.tagName === 'BR' ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
        }
        return node.nodeValue && node.nodeValue.trim()
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_REJECT;
      },
    });

    const blocks = [];
    let currentBlock = null;
    let buffer = '';

    const flush = () => {
      // Collapse horizontal whitespace but keep the newlines a <br> introduced.
      const text = buffer.replace(/[^\S\n]+/g, ' ').replace(/ *\n */g, '\n').trim();
      if (text) blocks.push(text);
      buffer = '';
    };

    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        if (buffer) buffer += '\n'; // a <br> between text already gathered
        continue;
      }
      if (!intersectsRect(node, rect)) continue;

      const block = blockAncestor(node.parentElement);
      if (block !== currentBlock) {
        flush();
        currentBlock = block;
      }
      buffer += node.nodeValue.replace(/\s+/g, ' ');
    }
    flush();

    // A blank line between blocks, which is what a paragraph break means in plain text.
    return blocks.join('\n\n');
  }

  const IGNORED_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'HEAD', 'TITLE', 'META', 'LINK',
  ]);

  const BLOCK_TAGS = new Set([
    'P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'ASIDE', 'MAIN', 'NAV', 'LI', 'TR',
    'TD', 'TH', 'BLOCKQUOTE', 'PRE', 'FIGCAPTION', 'DD', 'DT', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  ]);

  function blockAncestor(element) {
    for (let el = element; el && el !== document.body; el = el.parentElement) {
      if (BLOCK_TAGS.has(el.tagName)) return el;
    }
    return document.body;
  }

  function intersectsRect(textNode, rect) {
    const range = document.createRange();
    range.selectNodeContents(textNode);

    for (const line of range.getClientRects()) {
      if (line.width <= 0 || line.height <= 0) continue;

      const overlapWidth = Math.min(line.right, rect.x + rect.width) - Math.max(line.left, rect.x);
      const overlapHeight = Math.min(line.bottom, rect.y + rect.height) - Math.max(line.top, rect.y);
      if (overlapWidth <= 0 || overlapHeight <= 0) continue;

      if ((overlapWidth * overlapHeight) / (line.width * line.height) >= LINE_INSIDE_RATIO) {
        return true;
      }
    }
    return false;
  }

  /**
   * Frames overlapping the region.
   *
   * A cross-origin frame's text and metadata are unreadable, but its pixels are captured all the
   * same. The record notes the overlap so a snip whose text looks thin has an explanation
   * attached rather than looking like an extraction bug.
   */
  function iframesIntersecting(rect) {
    const hits = [];
    for (const frame of document.querySelectorAll('iframe, frame')) {
      const box = frame.getBoundingClientRect();
      const overlaps =
        box.right > rect.x &&
        box.left < rect.x + rect.width &&
        box.bottom > rect.y &&
        box.top < rect.y + rect.height;
      if (!overlaps || box.width <= 0 || box.height <= 0) continue;

      let sameOrigin = false;
      try {
        sameOrigin = Boolean(frame.contentDocument);
      } catch {
        sameOrigin = false;
      }
      if (!sameOrigin) hits.push(frame);
    }
    return hits;
  }

  /* ============================================================ anchoring */

  function commonElement(range) {
    const node = range.commonAncestorContainer;
    return node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  }

  /**
   * A CSS selector that is likely to still find this element on a later visit.
   *
   * Stops at the first id, since an id makes the rest of the path redundant. Otherwise builds a
   * `tag:nth-of-type` chain and gives up after a few levels — a selector forty levels deep is
   * both unreadable and so tied to the current markup that it will not survive a redesign, and an
   * approximate anchor is more honest than a precise-looking one that will not match.
   */
  function cssPath(element, maxDepth = 6) {
    const parts = [];
    for (let el = element; el && el.nodeType === Node.ELEMENT_NODE && parts.length < maxDepth; el = el.parentElement) {
      if (el.id) {
        parts.unshift(`#${CSS.escape(el.id)}`);
        break;
      }
      if (el === document.body) {
        parts.unshift('body');
        break;
      }

      const tag = el.tagName.toLowerCase();
      const siblings = el.parentElement
        ? [...el.parentElement.children].filter((c) => c.tagName === el.tagName)
        : [];
      parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(el) + 1})` : tag);
    }
    return parts.join(' > ');
  }

  function viewportInfo() {
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
      devicePixelRatio: window.devicePixelRatio || 1,
      zoom: (window.visualViewport && window.visualViewport.scale) || 1,
      userAgent: navigator.userAgent,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || '',
    };
  }
})();
