/**
 * The options page.
 *
 * Shares the folder picker with the side panel — both are real documents, so both can offer the
 * user activation that `requestPermission` needs. Everything else here is read-only reporting,
 * plus one recovery action: marking a collection's files as needing to be written again.
 */

import { listCollections, listSnips, listPending, markAllPending } from '../lib/db.js';
import {
  isSupported,
  pickParentFolder,
  loadParentFolder,
  permissionState,
  requestPermission,
  forgetParentFolder,
  safeFolderName,
} from '../lib/fsx.js';

const el = (id) => document.getElementById(id);

init().catch((err) => {
  el('folder-state').textContent = String(err.message || err);
});

async function init() {
  applyColorScheme();

  const manifest = chrome.runtime.getManifest();
  el('version').textContent = `version ${manifest.version}`;

  el('choose').addEventListener('click', async () => {
    const handle = await pickParentFolder();
    if (handle) await renderFolder();
  });

  el('reconnect').addEventListener('click', async () => {
    const handle = await loadParentFolder();
    await requestPermission(handle);
    await renderFolder();
  });

  el('forget').addEventListener('click', async () => {
    await forgetParentFolder();
    await renderFolder();
  });

  await renderFolder();
  await renderShortcuts();
  await renderCollections();
}

function applyColorScheme() {
  const light = matchMedia('(prefers-color-scheme: light)');
  const apply = () => {
    document.documentElement.dataset.theme = light.matches ? 'light' : 'dark';
  };
  apply();
  light.addEventListener('change', apply);
}

async function renderFolder() {
  const state = el('folder-state');
  const note = el('folder-note');

  if (!isSupported()) {
    state.textContent = 'This browser has no folder picker, so snips are written to your Downloads folder.';
    el('choose').hidden = true;
    note.hidden = true;
    return;
  }

  const handle = await loadParentFolder();
  if (!handle) {
    state.textContent = 'No folder chosen. Snips are written to Downloads/SnipCite/, one browser download per file.';
    el('choose').textContent = 'Choose folder';
    el('reconnect').hidden = true;
    el('forget').hidden = true;
    note.hidden = true;
    return;
  }

  const permission = await permissionState(handle);
  state.replaceChildren(document.createTextNode('Writing into '), strong(handle.name));

  el('choose').textContent = 'Change folder';
  el('forget').hidden = false;
  el('reconnect').hidden = permission === 'granted';

  note.hidden = permission === 'granted';
  note.textContent =
    permission === 'denied'
      ? 'That folder is no longer reachable. It may have been moved, deleted, or unmounted.'
      : 'Chrome needs you to confirm access again before the next write.';
}

async function renderShortcuts() {
  const commands = await chrome.commands.getAll();
  const list = el('shortcuts');

  list.replaceChildren(
    ...commands
      .filter((c) => c.name && c.description)
      .map((command) => {
        const item = document.createElement('li');
        const label = document.createElement('span');
        label.textContent = command.description;
        const key = document.createElement('kbd');
        key.textContent = command.shortcut || 'unassigned';
        item.append(label, key);
        return item;
      })
  );
}

async function renderCollections() {
  const body = el('collections').querySelector('tbody');
  const collections = await listCollections();

  if (!collections.length) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 4;
    cell.textContent = 'No collections yet.';
    row.append(cell);
    body.replaceChildren(row);
    return;
  }

  const rows = await Promise.all(
    collections.map(async (collection) => {
      const [snips, pending] = await Promise.all([
        listSnips(collection.id),
        listPending(collection.id),
      ]);

      const row = document.createElement('tr');

      const name = document.createElement('td');
      name.append(collection.title);
      const folder = document.createElement('code');
      folder.textContent = ` ${safeFolderName(collection.title)}/`;
      name.append(document.createElement('br'), folder);

      const count = document.createElement('td');
      count.textContent = String(snips.length);

      const waiting = document.createElement('td');
      waiting.textContent = pending.length ? String(pending.length) : '—';
      if (pending.length) waiting.className = 'waiting';

      const action = document.createElement('td');
      const rewrite = document.createElement('button');
      rewrite.type = 'button';
      rewrite.textContent = 'Write all again';
      rewrite.title =
        'Mark every snip as needing to be written. Use this after pointing SnipCite at a new folder, so the new folder gets a complete bundle rather than only what is captured from now on.';
      rewrite.disabled = snips.length === 0;
      rewrite.addEventListener('click', async () => {
        await markAllPending(collection.id);
        await chrome.runtime.sendMessage({ type: 'snipcite:refresh-badge' }).catch(() => {});
        await renderCollections();
      });
      action.append(rewrite);

      row.append(name, count, waiting, action);
      return row;
    })
  );

  body.replaceChildren(...rows);
}

function strong(text) {
  const node = document.createElement('strong');
  node.textContent = text;
  return node;
}
