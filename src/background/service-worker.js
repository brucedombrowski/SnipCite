/**
 * The capture pipeline.
 *
 * A user gesture arrives here as a command, an action click, or a context-menu click — each of
 * which grants `activeTab` for the tab it happened on, which is the only permission this
 * extension has over any page. The worker injects the content script, asks it for the selection
 * and the page's metadata, screenshots the tab, crops, builds the record, and stores it.
 *
 * The side panel is not involved and need not be open. It talks to IndexedDB directly — same
 * origin, same database — so the only things it asks the worker for are the things only the
 * worker can do. That keeps Blobs out of message passing and keeps this file small.
 *
 * Captures run one at a time through `queue`. Sequence numbers are derived from the snips already
 * present, so serializing is what keeps two quick captures from claiming the same number.
 */

import { buildRecord } from '../lib/schema.js';
import {
  getActiveCollection,
  nextSeq,
  addSnip,
  countPendingAll,
  setSetting,
} from '../lib/db.js';
import { captureVisible, cropCapture } from './capture.js';

const MENU_PARENT = 'snipcite';
const MODES = {
  'snip-region': { label: 'Snip a region', contexts: ['page', 'image', 'link'] },
  'snip-viewport': { label: 'Snip the visible page', contexts: ['page', 'image', 'link'] },
  'snip-quote': { label: 'Capture selection as a quotation', contexts: ['selection'] },
};

/** Captures run one at a time; see the module comment. */
let queue = Promise.resolve();

/* ---------------------------------------------------------------- lifecycle */

chrome.runtime.onInstalled.addListener(async () => {
  // Clicking the toolbar icon opens the panel. Handled by Chrome rather than by an onClicked
  // listener, because opening a side panel requires user activation that a listener cannot
  // reliably carry.
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch {
    // Older Chrome without setPanelBehavior; the panel still opens from the extensions menu.
  }

  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({ id: MENU_PARENT, title: 'SnipCite', contexts: ['page', 'selection', 'image', 'link'] });
  for (const [id, { label, contexts }] of Object.entries(MODES)) {
    chrome.contextMenus.create({ id, parentId: MENU_PARENT, title: label, contexts });
  }

  await refreshBadge();
});

chrome.runtime.onStartup.addListener(refreshBadge);

/* ---------------------------------------------------------------- triggers */

chrome.commands.onCommand.addListener((command, tab) => {
  if (!MODES[command]) return;
  enqueue(() => snip(modeOf(command), tab));
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!MODES[info.menuItemId]) return;
  enqueue(() => snip(modeOf(info.menuItemId), tab));
});

/* ---------------------------------------------------------------- panel messages */

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return undefined;

  if (message.type === 'snipcite:refresh-badge') {
    refreshBadge().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === 'snipcite:snip') {
    // Lets the panel's own buttons start a capture on the active tab.
    chrome.tabs
      .query({ active: true, currentWindow: true })
      .then(([tab]) => enqueue(() => snip(message.mode, tab)))
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }

  return undefined;
});

/* ---------------------------------------------------------------- the capture itself */

function modeOf(commandId) {
  return commandId.replace(/^snip-/, '');
}

function enqueue(run) {
  queue = queue.then(run, run);
  return queue;
}

/**
 * Capture one snip, end to end.
 *
 * Returns a result object rather than throwing, because every caller is an event listener with
 * nowhere useful to put an exception. Failures are shown in the page as a toast and recorded for
 * the panel.
 */
async function snip(mode, tab) {
  if (!tab || typeof tab.id !== 'number') {
    return fail('There is no active tab to capture.');
  }
  if (isRestricted(tab.url)) {
    return fail('Chrome does not allow extensions to read or capture this page.', tab.id);
  }

  let page;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/snip.js'] });
    page = await chrome.tabs.sendMessage(tab.id, { type: 'snipcite:begin', mode });
  } catch (err) {
    const detail = String(err.message || err);
    // activeTab is granted by a keyboard shortcut, the toolbar icon, or the context menu — never
    // by a button inside the side panel. Saying so is more useful than relaying Chrome's wording.
    const noAccess = /Cannot access|not allowed|activeTab|permission/i.test(detail);
    return fail(
      noAccess
        ? 'SnipCite has no access to this tab yet. Use a keyboard shortcut or right-click the page — Chrome only grants access that way, not from the side panel.'
        : `SnipCite could not reach this page. ${detail}`,
      tab.id
    );
  }

  if (!page || !page.ok) {
    if (page && page.reason === 'cancelled') return { ok: false, cancelled: true };
    if (page && page.reason === 'no-selection') {
      return fail('Select some text first, then capture it as a quotation.', tab.id);
    }
    if (page && page.reason === 'empty-region') {
      return fail('That region was too small to capture.', tab.id);
    }
    return fail(`The page could not be read. ${(page && page.detail) || ''}`.trim(), tab.id);
  }

  // Screenshot after the overlay is gone — the content script already waited for two frames.
  let image = null;
  let imageBlob = null;
  if (mode !== 'quote') {
    try {
      const dataUrl = await captureVisible(tab.windowId);
      const cropped = await cropCapture(dataUrl, page.crop, page.viewport.width);
      image = { sha256: cropped.sha256, width: cropped.width, height: cropped.height };
      imageBlob = cropped.blob;
    } catch (err) {
      return fail(String(err.message || err), tab.id);
    }
  }

  const collection = await getActiveCollection();
  const seq = await nextSeq(collection.id);
  const now = new Date();

  const record = await buildRecord({
    seq,
    kind: mode,
    page: page.page,
    extractedText: page.text,
    image,
    capture: {
      id: crypto.randomUUID(),
      capturedAt: now.toISOString(),
      capturedAtLocal: localIsoString(now),
      timezone: page.viewport.timezone,
      devicePixelRatio: page.viewport.devicePixelRatio,
      viewportWidth: page.viewport.width,
      viewportHeight: page.viewport.height,
      zoom: page.viewport.zoom,
      region: page.region,
      scrollX: page.viewport.scrollX,
      scrollY: page.viewport.scrollY,
      cssSelector: page.cssSelector,
      iframeOverlap: page.iframeOverlap,
      extensionVersion: chrome.runtime.getManifest().version,
      userAgent: page.viewport.userAgent,
    },
  });

  await addSnip({ collectionId: collection.id, record, image: imageBlob });
  await refreshBadge();

  toast(
    tab.id,
    `${record.citationKey} captured${page.iframeOverlap ? ' — part of this region is a cross-origin frame, so its text could not be read' : ''}`,
    page.iframeOverlap ? 'warn' : 'ok'
  );

  broadcast({ type: 'snipcite:snip-added', citationKey: record.citationKey, collectionId: collection.id });

  return { ok: true, citationKey: record.citationKey };
}

/* ---------------------------------------------------------------- feedback */

/**
 * `2026-10-05T09:22:09-05:00` — local wall-clock time with its offset.
 *
 * Alongside the UTC timestamp, not instead of it. "Which afternoon was I looking at this?" is a
 * question people actually ask of a capture log, and converting from UTC in their head is how
 * they get it wrong.
 */
function localIsoString(date) {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(offset / 60)}:${pad(offset % 60)}`
  );
}

async function fail(message, tabId) {
  await setSetting('lastError', { message, at: new Date().toISOString() });
  if (tabId != null) toast(tabId, message, 'error');
  broadcast({ type: 'snipcite:error', message });
  return { ok: false, error: message };
}

/** Show a short message in the page. Best-effort — a page that cannot be scripted just misses it. */
function toast(tabId, message, level) {
  chrome.tabs.sendMessage(tabId, { type: 'snipcite:toast', message, level }).catch(() => {});
}

/** Tell the side panel something happened. No-op when it is closed. */
function broadcast(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

/**
 * The badge counts snips not yet written to disk.
 *
 * Amber rather than red: pending is the normal state while the panel is closed, not a fault.
 */
async function refreshBadge() {
  const pending = await countPendingAll();
  await chrome.action.setBadgeText({ text: pending ? String(pending) : '' });
  await chrome.action.setBadgeBackgroundColor({ color: '#b45309' });
  await chrome.action.setTitle({
    title: pending
      ? `SnipCite — ${pending} snip${pending === 1 ? '' : 's'} waiting to be written. Open the panel to flush.`
      : 'SnipCite',
  });
}

/**
 * Pages Chrome will not let an extension script or screenshot.
 *
 * Checked up front so the user gets one clear sentence instead of an injection error, and so no
 * time is spent on a capture that cannot succeed.
 *
 * An unknown URL is NOT treated as restricted. Without the `tabs` permission a tab's URL is only
 * visible once activeTab has been granted for it, so "no URL" usually means "not yet granted" —
 * a different problem with a different fix, handled where the injection fails.
 */
function isRestricted(url) {
  if (!url) return false;
  return /^(chrome|edge|about|devtools|view-source|chrome-extension|chrome-search|chrome-untrusted):/i.test(url) ||
    /^https:\/\/chromewebstore\.google\.com/i.test(url) ||
    /^https:\/\/chrome\.google\.com\/webstore/i.test(url);
}
