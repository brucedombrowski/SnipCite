/**
 * File System Access: the directory handle, its permission, and writing through it.
 *
 * The user picks one parent folder; SnipCite creates a subfolder per collection beneath it. The
 * handle is kept in IndexedDB — handles are structured-cloneable, so this survives a restart.
 *
 * What does not survive a restart is the permission. Chrome routinely returns `'prompt'` for a
 * stored handle in a new session, and `requestPermission()` only works under user activation in a
 * real document. That single fact is why the side panel owns every disk write and why the worker
 * never touches this module: a worker has no user activation to offer, and a snip that cannot be
 * written must wait in the queue rather than fail.
 *
 * Browser API only — no Chrome extension APIs — so it is equally usable from the panel and the
 * options page.
 */

import { getSetting, setSetting } from './db.js';

const HANDLE_KEY = 'parentDirectoryHandle';

/** True when this browser can offer a folder picker at all. */
export function isSupported() {
  return typeof globalThis.showDirectoryPicker === 'function';
}

/**
 * Ask the user for the parent folder. Must be called from a user gesture.
 *
 * `id` makes Chrome reopen the picker where it was last used, so re-granting after a restart does
 * not mean navigating the whole filesystem again.
 *
 * @returns {Promise<FileSystemDirectoryHandle|null>} null if the user dismissed the picker
 */
export async function pickParentFolder() {
  if (!isSupported()) throw new Error('This browser has no folder picker.');

  let handle;
  try {
    handle = await globalThis.showDirectoryPicker({
      id: 'snipcite-parent',
      mode: 'readwrite',
      startIn: 'documents',
    });
  } catch (err) {
    if (err && err.name === 'AbortError') return null;
    throw err;
  }

  await setSetting(HANDLE_KEY, handle);
  return handle;
}

/** The saved parent folder handle, or null if one has never been chosen. */
export function loadParentFolder() {
  return getSetting(HANDLE_KEY, null);
}

export async function forgetParentFolder() {
  await setSetting(HANDLE_KEY, null);
}

/**
 * @param {FileSystemHandle} handle
 * @returns {Promise<'granted'|'prompt'|'denied'|'none'>} 'none' when there is no handle at all
 */
export async function permissionState(handle) {
  if (!handle) return 'none';
  try {
    return await handle.queryPermission({ mode: 'readwrite' });
  } catch {
    // A handle whose target was deleted or whose volume was unmounted throws here.
    return 'denied';
  }
}

/**
 * Re-grant write permission. Must be called from a user gesture.
 * @returns {Promise<boolean>} whether writing is now allowed
 */
export async function requestPermission(handle) {
  if (!handle) return false;
  if ((await permissionState(handle)) === 'granted') return true;
  try {
    return (await handle.requestPermission({ mode: 'readwrite' })) === 'granted';
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------------- writing */

/**
 * The collection's own folder under the parent, created if absent.
 * @param {FileSystemDirectoryHandle} parent
 * @param {string} folderName already sanitized by `safeFolderName`
 */
export function collectionFolder(parent, folderName) {
  return parent.getDirectoryHandle(folderName, { create: true });
}

/**
 * Write text to a path like `snips/S0001.txt`, creating intermediate directories.
 * @param {FileSystemDirectoryHandle} dir
 * @param {string} relativePath
 * @param {string} text
 */
export async function writeText(dir, relativePath, text) {
  // Encoded here rather than handing a string to write(), so no implementation detail of the
  // writable stream can introduce a BOM and break every hash comparison.
  await writeBytes(dir, relativePath, new TextEncoder().encode(text));
}

/**
 * Write bytes to a path like `snips/S0001__site__title.png`.
 * @param {FileSystemDirectoryHandle} dir
 * @param {string} relativePath
 * @param {Blob|Uint8Array|ArrayBuffer} data
 */
export async function writeBytes(dir, relativePath, data) {
  const segments = relativePath.split('/').filter(Boolean);
  const fileName = segments.pop();

  let target = dir;
  for (const segment of segments) {
    target = await target.getDirectoryHandle(segment, { create: true });
  }

  const file = await target.getFileHandle(fileName, { create: true });
  const stream = await file.createWritable();
  try {
    await stream.write(data);
  } finally {
    // Closing is what commits the write; skipping it on an error path leaves a zero-byte file.
    await stream.close();
  }
}

/** Every entry name directly inside a subdirectory, or [] if the subdirectory does not exist. */
export async function listNames(dir, subPath = '') {
  let target = dir;
  for (const segment of subPath.split('/').filter(Boolean)) {
    try {
      target = await target.getDirectoryHandle(segment);
    } catch {
      return [];
    }
  }

  const names = [];
  for await (const name of target.keys()) names.push(name);
  return names;
}

export async function removeEntry(dir, relativePath) {
  const segments = relativePath.split('/').filter(Boolean);
  const name = segments.pop();

  let target = dir;
  for (const segment of segments) {
    try {
      target = await target.getDirectoryHandle(segment);
    } catch {
      return;
    }
  }
  await target.removeEntry(name).catch(() => {});
}

/* ---------------------------------------------------------------- naming */

/**
 * Turn a collection title into a folder name that is legal on every platform SnipCite might
 * write to — including a Windows share mounted on a Mac, where the Mac will happily create a
 * name that Windows then cannot open.
 *
 * Unlike the slug used for filenames, this preserves the title's spacing and capitalization. A
 * folder is something a person navigates to, and `Acme Flight Ops 2026-10` is easier to find than
 * `acme-flight-ops-2026-10`.
 */
export function safeFolderName(title) {
  // Reserved device names on Windows, which cannot be used even with an extension.
  const RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

  const name = String(title || '')
    // Control characters, then the characters Windows forbids in a path component.
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // Windows silently strips trailing dots and spaces, which would make the folder SnipCite
    // creates and the folder it later looks for two different folders.
    .replace(/[.\s]+$/, '');

  if (!name) return 'Snips';
  if (RESERVED.test(name)) return `${name}-snips`;

  // 120 leaves room for the longest filename SnipCite generates inside it without approaching
  // the 260-character path limit on Windows.
  return name.slice(0, 120).replace(/[.\s]+$/, '') || 'Snips';
}
