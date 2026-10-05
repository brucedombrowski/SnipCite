/**
 * The side panel.
 *
 * Reads and writes IndexedDB directly rather than asking the service worker for data — same
 * origin, same database — so Blobs never pass through message passing. The worker is messaged
 * only to start a capture or to refresh the toolbar badge, which are the two things only it can do.
 */

import {
  listCollections,
  getActiveCollection,
  setActiveCollection,
  createCollection,
  renameCollection,
  listSnips,
  listPending,
  updateSnipUser,
  undoLastSnip,
} from '../lib/db.js';
import { finalizeHashes } from '../lib/schema.js';
import { shortHash } from '../lib/hash.js';
import { isSupported, pickParentFolder } from '../lib/fsx.js';
import { describeTarget, reconnect, flushCollection, exportZip } from './sink.js';

const el = (id) => document.getElementById(id);

/** Object URLs for thumbnails, revoked on every re-render so a long session does not leak. */
let thumbnailUrls = [];

let collection = null;
let expandedKey = null;

/* ---------------------------------------------------------------- startup */

init().catch((err) => say(String(err.message || err), 'error'));

async function init() {
  applyColorScheme();
  await showShortcuts();
  wireEvents();

  collection = await getActiveCollection();
  await render();

  // Flushing on open is the point of the queue: snips taken while the panel was closed land on
  // disk the moment it can write them, without anyone having to remember to ask.
  await flush({ quiet: true });
}

/**
 * Follow the browser's light/dark setting.
 *
 * The HFE tokens are dark by default with a `[data-theme="light"]` override, so only the light
 * case needs setting — and it needs watching, because the panel often stays open across a
 * scheduled theme change.
 */
function applyColorScheme() {
  const light = matchMedia('(prefers-color-scheme: light)');
  const apply = () => {
    document.documentElement.dataset.theme = light.matches ? 'light' : 'dark';
  };
  apply();
  light.addEventListener('change', apply);
}

/** Show the user's actual shortcuts, which they may have rebound. */
async function showShortcuts() {
  const commands = await chrome.commands.getAll();
  const find = (name) => (commands.find((c) => c.name === name) || {}).shortcut || 'unassigned';
  el('kbd-region').textContent = find('snip-region');
  el('kbd-viewport').textContent = find('snip-viewport');
  el('kbd-quote').textContent = find('snip-quote');
}

function wireEvents() {
  el('collection').addEventListener('change', async (event) => {
    collection = await setActiveCollection(event.target.value);
    expandedKey = null;
    await render();
  });

  el('new-collection').addEventListener('click', async () => {
    const title = await askText({
      title: 'New collection',
      hint: 'This name becomes the folder name on disk.',
      value: suggestedTitle(),
      confirmLabel: 'Create',
    });
    if (title === null) return;
    collection = await createCollection(title);
    await setActiveCollection(collection.id);
    await render();
    say(`Started “${collection.title}”.`);
  });

  el('rename-collection').addEventListener('click', async () => {
    const title = await askText({
      title: 'Rename collection',
      hint: 'Files already written stay in the old folder.',
      value: collection.title,
      confirmLabel: 'Rename',
    });
    if (title === null || !title.trim()) return;
    collection = await renameCollection(collection.id, title);
    await render();
    // The folder name is derived from the title, so the old folder keeps whatever was already
    // written to it. Saying so beats letting someone discover it later.
    say('Renamed. Files already written stay in the old folder; write again to fill the new one.');
  });

  el('choose-folder').addEventListener('click', async () => {
    const handle = await pickParentFolder();
    if (!handle) return;
    await render();
    await flush();
  });

  el('reconnect').addEventListener('click', async () => {
    const granted = await reconnect();
    await render();
    if (granted) await flush();
    else say('Chrome did not grant access to that folder.', 'error');
  });

  for (const button of document.querySelectorAll('.capture button')) {
    button.addEventListener('click', () => capture(button.dataset.mode));
  }

  el('flush').addEventListener('click', () => flush());
  el('export').addEventListener('click', doExport);
  el('undo').addEventListener('click', doUndo);

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || typeof message.type !== 'string') return;
    if (message.type === 'snipcite:snip-added') {
      render().then(() => flush({ quiet: true }));
    } else if (message.type === 'snipcite:error') {
      say(message.message, 'error');
    }
  });
}

function suggestedTitle() {
  return `Snips ${new Date().toISOString().slice(0, 10)}`;
}

/* ---------------------------------------------------------------- actions */

async function capture(mode) {
  const result = await chrome.runtime.sendMessage({ type: 'snipcite:snip', mode });
  if (result && result.ok) return; // the snip-added broadcast re-renders
  if (result && result.cancelled) return;
  if (result && result.error) say(result.error, 'error');
}

async function flush({ quiet = false } = {}) {
  if (!collection) return;

  const pending = await listPending(collection.id);
  if (!pending.length) {
    if (!quiet) say('Everything is already on disk.');
    return;
  }

  el('flush').disabled = true;
  try {
    const result = await flushCollection(collection, {
      onProgress: (written, total) => say(`Writing ${written} of ${total}…`),
    });

    if (result.skipped) {
      say(result.skipped, 'error');
    } else {
      say(`Wrote ${result.written} file${result.written === 1 ? '' : 's'} to ${result.target.name}.`);
    }
  } catch (err) {
    say(`Could not write: ${String(err.message || err)}`, 'error');
  } finally {
    el('flush').disabled = false;
    await chrome.runtime.sendMessage({ type: 'snipcite:refresh-badge' }).catch(() => {});
    await render();
  }
}

async function doExport() {
  el('export').disabled = true;
  try {
    const { name, entries } = await exportZip(collection);
    say(`Exported ${name} — ${entries} files.`);
  } catch (err) {
    say(String(err.message || err), 'error');
  } finally {
    el('export').disabled = false;
  }
}

/**
 * Remove the most recent snip.
 *
 * Only the most recent, by design — citation keys are never reused, so removing one from the
 * middle would leave a hole that the verifier reads as a missing snip and a model reads as a
 * broken citation. lib/db.js explains it at more length.
 */
async function doUndo() {
  const snips = await listSnips(collection.id);
  const last = snips[snips.length - 1];
  if (!last) {
    say('Nothing to undo.');
    return;
  }

  const title = last.record.content.pageTitle || last.record.content.sourceUrl;
  const confirmed = await askConfirm({
    title: `Remove ${last.citationKey}?`,
    message: `${title}\n\nOnly the most recent snip can be removed, so citation keys stay stable. Files already written for it stay on disk.`,
    confirmLabel: 'Remove',
  });
  if (!confirmed) return;

  await undoLastSnip(collection.id);
  say(`Removed ${last.citationKey}. Any files already written for it are still on disk.`);
  await chrome.runtime.sendMessage({ type: 'snipcite:refresh-badge' }).catch(() => {});
  await render();
}

/* ---------------------------------------------------------------- rendering */

async function render() {
  await renderCollections();
  await renderTarget();
  await renderList();
}

async function renderCollections() {
  const collections = await listCollections();
  const select = el('collection');
  select.replaceChildren(
    ...collections.map((c) => {
      const option = document.createElement('option');
      option.value = c.id;
      option.textContent = c.title;
      option.selected = c.id === collection.id;
      return option;
    })
  );
}

async function renderTarget() {
  const target = await describeTarget();

  const label = el('target-label');
  label.replaceChildren(
    document.createTextNode('Snips go to '),
    strong(`${target.name}/${collection.title}`)
  );

  const note = el('target-note');
  note.textContent = target.note;
  note.hidden = !target.note;

  el('choose-folder').textContent = target.kind === 'folder' ? 'Change folder' : 'Choose folder';
  el('choose-folder').hidden = !isSupported();
  el('reconnect').hidden = !(target.kind === 'folder' && target.permission === 'prompt');
}

async function renderList() {
  const list = el('list');

  for (const url of thumbnailUrls) URL.revokeObjectURL(url);
  thumbnailUrls = [];

  const rows = (await listSnips(collection.id)).reverse(); // newest first
  if (!rows.length) {
    list.replaceChildren(emptyState());
    el('undo').disabled = true;
    el('export').disabled = true;
    return;
  }

  el('undo').disabled = false;
  el('export').disabled = false;

  list.replaceChildren(...rows.map((row) => renderSnip(row, duplicatesBySource(rows))));
}

/**
 * Which snips captured the same text as which others.
 *
 * `sourceHash` ignores the framing — the box size, its position, the display's pixel ratio, and
 * whether it was a region or a quotation — so two snips of the same paragraph share one even
 * though their images differ. Surfacing that catches the easy mistake of capturing the same
 * source twice while working through a long page.
 *
 * @returns {Map<string, string[]>} source hash to the citation keys sharing it, in sequence order
 */
function duplicatesBySource(rows) {
  const bySource = new Map();
  for (const row of [...rows].sort((a, b) => a.seq - b.seq)) {
    const key = row.record.sourceHash;
    if (!key) continue;
    if (!bySource.has(key)) bySource.set(key, []);
    bySource.get(key).push(row.citationKey);
  }
  return bySource;
}

function emptyState() {
  const p = document.createElement('p');
  p.className = 'empty';
  p.append(
    'Nothing captured yet. Drag a region, grab the visible page, or select text and capture it as a quotation.',
    document.createElement('br'),
    document.createElement('br'),
    'Each snip keeps its source URL, its citation, and a hash of its own content, so the folder you end up with can be checked rather than trusted.'
  );
  return p;
}

function renderSnip(row, duplicates) {
  const record = row.record;

  const article = document.createElement('article');
  article.className = `snip${row.pending === 1 ? ' pending' : ''}`;

  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'snip-head';
  head.setAttribute('aria-expanded', String(expandedKey === record.citationKey));

  head.append(thumbnail(row), summary(record, duplicates));
  head.addEventListener('click', () => {
    expandedKey = expandedKey === record.citationKey ? null : record.citationKey;
    renderList();
  });

  article.append(head);
  if (expandedKey === record.citationKey) article.append(details(row));
  return article;
}

function thumbnail(row) {
  if (row.image) {
    const url = URL.createObjectURL(row.image);
    thumbnailUrls.push(url);
    const img = document.createElement('img');
    img.className = 'thumb';
    img.src = url;
    img.alt = `Snip ${row.citationKey}`;
    return img;
  }

  const span = document.createElement('span');
  span.className = 'thumb quote';
  span.textContent = '“';
  span.setAttribute('aria-label', 'Text quotation, no image');
  return span;
}

function summary(record, duplicates) {
  const content = record.content;

  const wrap = document.createElement('span');
  wrap.className = 'snip-meta';

  const title = document.createElement('span');
  title.className = 'snip-title';
  const key = document.createElement('span');
  key.className = 'snip-key';
  key.textContent = record.citationKey;
  title.append(key, content.pageTitle || content.sourceUrl);

  const sub = document.createElement('span');
  sub.className = 'snip-sub';
  sub.textContent = `${content.domain} · ${timeOf(record.capture.capturedAtLocal || record.capture.capturedAt)}`;

  wrap.append(title, sub);

  const gaps = [...missingFields(record), ...duplicateNote(record, duplicates)];
  if (gaps.length) {
    const row = document.createElement('span');
    row.className = 'gaps';
    for (const gap of gaps) {
      const badge = document.createElement('span');
      badge.className = `gap${gap.kind ? ` ${gap.kind}` : ''}`;
      badge.textContent = gap.label;
      badge.title = gap.detail;
      row.append(badge);
    }
    wrap.append(row);
  }

  return wrap;
}

/**
 * A note when another snip captured the same text.
 *
 * Only shown on the later snip, so the first capture of a source reads as the original rather
 * than both of them looking like copies of each other.
 */
function duplicateNote(record, duplicates) {
  const sharing = (duplicates && duplicates.get(record.sourceHash)) || [];
  if (sharing.length < 2 || sharing[0] === record.citationKey) return [];
  return [{
    kind: 'duplicate',
    label: `same text as ${sharing[0]}`,
    detail:
      `This captured the same text from the same page as ${sharing[0]}, even though the images differ. ` +
      'Framing, display scale, and capture mode are all excluded from the comparison.',
  }];
}

/**
 * What this snip could not find out about its source.
 *
 * Surfaced rather than hidden, because an empty author field is the honest outcome of a page that
 * names no author — and because the moment to notice is now, while the page is still open, not
 * when a citation is being written three months later.
 */
function missingFields(record) {
  const gaps = [];
  const provenance = record.content.provenance || {};

  if (!record.content.authors.length) {
    gaps.push({ label: 'no author', detail: 'No author could be found on the page. The citation starts with the title.' });
  }
  if (!record.content.publishedDate) {
    gaps.push({ label: 'no date', detail: 'No publication date could be found. APA will show n.d.' });
  }
  if (!record.content.siteName) {
    gaps.push({ label: 'no site name', detail: 'The page did not name its site.' });
  }
  if (record.capture.iframeOverlap) {
    gaps.push({
      kind: 'frame',
      label: 'frame in region',
      detail: 'Part of this region is a cross-origin frame. Its pixels were captured, but its text could not be read.',
    });
  }
  if (record.content.kind !== 'quote' && !record.content.extractedText) {
    gaps.push({
      kind: 'frame',
      label: 'no text',
      detail: 'No readable text in this region — it may be an image, a canvas, or a frame.',
    });
  }

  // Which tier supplied the title is worth knowing when it came from the weakest one.
  if (provenance.pageTitle === 'dom' && !record.content.siteName) {
    gaps.push({ label: 'title from <title>', detail: 'The page published no structured metadata; the title is the browser tab title.' });
  }

  return gaps;
}

function details(row) {
  const record = row.record;
  const body = document.createElement('div');
  body.className = 'snip-body';

  body.append(
    field('Note', textarea(record.user.note, (value) => saveUser(row, { note: value }))),
    field('Tags, comma separated', textInput(record.user.tags.join(', '), (value) =>
      saveUser(row, { tags: value.split(',') })
    ))
  );

  const citations = document.createElement('div');
  citations.className = 'field';
  citations.append(labelFor('Citations — click to copy'));
  for (const [style, text] of [
    ['MLA', record.citations.mla9],
    ['APA', record.citations.apa7],
    ['Chicago', record.citations.chicagoNB],
  ]) {
    citations.append(citationButton(style, text));
  }
  body.append(citations);

  if (record.content.extractedText) {
    const excerpt = document.createElement('p');
    excerpt.className = 'excerpt';
    excerpt.textContent = record.content.extractedText;
    body.append(excerpt);
  }

  const hashes = document.createElement('p');
  hashes.className = 'hashes';
  hashes.append(
    `source  ${shortHash(record.sourceHash)}`,
    document.createElement('br'),
    `content ${shortHash(record.contentHash)}`,
    document.createElement('br'),
    `record  ${shortHash(record.recordHash)}`,
    document.createElement('br'),
    record.files.image ? record.files.image : 'no image (quotation)'
  );
  hashes.title =
    'source: what the page said, independent of how it was framed.\n' +
    'content: this exact capture, pixels included.\n' +
    'record: everything, including notes and the time it was taken.';
  body.append(hashes);

  const link = document.createElement('a');
  link.href = record.content.sourceUrl;
  link.target = '_blank';
  link.rel = 'noreferrer';
  link.className = 'citation';
  link.textContent = record.content.sourceUrl;
  body.append(link);

  return body;
}

function citationButton(style, text) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'citation';
  const tag = document.createElement('span');
  tag.className = 'style';
  tag.textContent = style;
  button.append(tag, text);
  button.addEventListener('click', async () => {
    await navigator.clipboard.writeText(text);
    say(`${style} citation copied.`);
  });
  return button;
}

async function saveUser(row, patch) {
  await updateSnipUser(row.id, patch, finalizeHashes);
  await chrome.runtime.sendMessage({ type: 'snipcite:refresh-badge' }).catch(() => {});
  // Editing a note changes the record hash, so the files on disk are stale until the next write.
  say('Saved. Write to disk to update the files.');
}

/* ---------------------------------------------------------------- dialogs */

/**
 * Ask for a line of text.
 *
 * A native `<dialog>` rather than `window.prompt`, which renders as a browser-level dialog
 * detached from the panel it was triggered from and cannot be styled to match anything. This also
 * keeps the design tokens in force and the focus ring where it belongs.
 *
 * @returns {Promise<string|null>} null if dismissed
 */
function askText({ title, hint, value, confirmLabel }) {
  return new Promise((resolve) => {
    const { dialog, body, actions } = dialogShell(title, hint);

    const input = document.createElement('input');
    input.type = 'text';
    input.value = value || '';
    body.append(input);

    const cancel = dialogButton('Cancel', () => close(null));
    const confirm = dialogButton(confirmLabel || 'OK', () => close(input.value), true);
    actions.append(cancel, confirm);

    // Enter commits, which is what anyone typing into a single field expects.
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        close(input.value);
      }
    });

    const close = (result) => {
      dialog.close();
      dialog.remove();
      resolve(result);
    };
    // The Escape key closes a <dialog> natively; catch that path too.
    dialog.addEventListener('cancel', () => close(null));

    document.body.append(dialog);
    dialog.showModal();
    input.select();
  });
}

/** @returns {Promise<boolean>} */
function askConfirm({ title, message, confirmLabel }) {
  return new Promise((resolve) => {
    const { dialog, body, actions } = dialogShell(title);

    const text = document.createElement('p');
    text.className = 'dialog-message';
    text.textContent = message;
    body.append(text);

    const close = (result) => {
      dialog.close();
      dialog.remove();
      resolve(result);
    };
    actions.append(
      dialogButton('Cancel', () => close(false)),
      dialogButton(confirmLabel || 'OK', () => close(true), true)
    );
    dialog.addEventListener('cancel', () => close(false));

    document.body.append(dialog);
    dialog.showModal();
  });
}

function dialogShell(titleText, hintText) {
  const dialog = document.createElement('dialog');
  dialog.className = 'dialog';

  const heading = document.createElement('h2');
  heading.textContent = titleText;

  const body = document.createElement('div');
  body.className = 'dialog-body';

  if (hintText) {
    const hint = document.createElement('p');
    hint.className = 'dialog-hint';
    hint.textContent = hintText;
    body.append(hint);
  }

  const actions = document.createElement('div');
  actions.className = 'dialog-actions';

  dialog.append(heading, body, actions);
  return { dialog, body, actions };
}

function dialogButton(label, onClick, primary = false) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  if (primary) button.className = 'primary';
  button.addEventListener('click', onClick);
  return button;
}

/* ---------------------------------------------------------------- small builders */

function field(labelText, control) {
  const wrap = document.createElement('div');
  wrap.className = 'field';
  wrap.append(labelFor(labelText, control), control);
  return wrap;
}

function labelFor(text, control) {
  const label = document.createElement('label');
  label.textContent = text;
  if (control) {
    control.id = control.id || `f${Math.random().toString(36).slice(2, 9)}`;
    label.htmlFor = control.id;
  }
  return label;
}

function textarea(value, onCommit) {
  const node = document.createElement('textarea');
  node.rows = 2;
  node.value = value;
  node.addEventListener('change', () => onCommit(node.value));
  return node;
}

function textInput(value, onCommit) {
  const node = document.createElement('input');
  node.type = 'text';
  node.value = value;
  node.addEventListener('change', () => onCommit(node.value));
  return node;
}

function strong(text) {
  const node = document.createElement('strong');
  node.textContent = text;
  return node;
}

function timeOf(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

let statusTimer = null;

function say(message, level = '') {
  const node = el('status');
  node.textContent = message;
  node.className = `status shown ${level}`.trim();

  clearTimeout(statusTimer);
  // Errors stay until something replaces them; a confirmation does not need to linger.
  if (level !== 'error') {
    statusTimer = setTimeout(() => {
      node.className = 'status';
    }, 4000);
  }
}
