/**
 * Writing a collection to disk.
 *
 * Lives in the side panel because that is the only place a lapsed directory permission can be
 * re-granted — see lib/fsx.js for why. Two backends sit behind one interface:
 *
 *   folder      The real one. The user picked a parent directory; each collection gets a
 *               subfolder under it and files are written straight in.
 *   downloads   The fallback, used when no folder has been chosen or the picker is unavailable.
 *               Writes the same layout under Downloads/SnipCite/. Functional, but it adds a
 *               download entry per file, so it is a floor rather than a destination.
 *
 * Every flush rewrites all five collection files, because any change to any snip changes the
 * bundle hash and therefore every file that embeds it. Only pending snips get their own PNG,
 * sidecar, and text rewritten — those are write-once and do not change unless the snip does.
 */

import { buildDescriptor } from '../lib/schema.js';
import { allTextFiles, snipTextFiles, collectionFiles } from '../lib/bundle.js';
import { createZip } from '../lib/zip.js';
import {
  isSupported,
  loadParentFolder,
  permissionState,
  requestPermission,
  collectionFolder,
  writeText,
  writeBytes,
  safeFolderName,
} from '../lib/fsx.js';
import { listSnips, listPending, markFlushed } from '../lib/db.js';

const DOWNLOAD_ROOT = 'SnipCite';

/**
 * Where snips are currently going, and whether they can go there right now.
 *
 * @returns {Promise<{kind: 'folder'|'downloads'|'unsupported', name: string,
 *   permission: 'granted'|'prompt'|'denied'|'none', ready: boolean, note: string}>}
 */
export async function describeTarget() {
  if (!isSupported()) {
    return {
      kind: 'unsupported',
      name: `Downloads/${DOWNLOAD_ROOT}`,
      permission: 'none',
      ready: true,
      note: 'This browser has no folder picker, so snips are written to your Downloads folder.',
    };
  }

  const handle = await loadParentFolder();
  if (!handle) {
    return {
      kind: 'downloads',
      name: `Downloads/${DOWNLOAD_ROOT}`,
      permission: 'none',
      ready: true,
      note: 'No folder chosen yet. Snips go to Downloads, one browser download per file. Choose a folder for a cleaner result.',
    };
  }

  const permission = await permissionState(handle);
  return {
    kind: 'folder',
    name: handle.name,
    permission,
    ready: permission === 'granted',
    note:
      permission === 'granted'
        ? ''
        : permission === 'denied'
          ? 'That folder is no longer reachable. It may have been moved, deleted, or unmounted.'
          : 'Chrome needs you to confirm access to this folder again. It asks once per browser session.',
  };
}

/**
 * Re-grant folder access. Must be called directly from a click.
 * @returns {Promise<boolean>}
 */
export async function reconnect() {
  const handle = await loadParentFolder();
  return handle ? requestPermission(handle) : false;
}

/**
 * Write everything a collection owes to disk.
 *
 * @param {object} collection
 * @param {{onProgress?: (written: number, total: number) => void}} [options]
 * @returns {Promise<{written: number, pending: number, target: object, skipped?: string}>}
 */
export async function flushCollection(collection, options = {}) {
  const { onProgress = () => {} } = options;

  const rows = await listSnips(collection.id);
  const target = await describeTarget();

  if (!rows.length) return { written: 0, pending: 0, target };
  if (target.kind === 'folder' && !target.ready) {
    return { written: 0, pending: (await listPending(collection.id)).length, target, skipped: target.note };
  }

  const records = rows.map((r) => r.record);
  const descriptor = await buildDescriptor(collection, records);
  const pendingRows = rows.filter((r) => r.pending === 1);

  // The collection files always; the per-snip files only for snips that have changed.
  const textFiles = [
    ...collectionFiles(descriptor, records),
    ...pendingRows.flatMap((r) => snipTextFiles(r.record)),
  ];
  const imageFiles = pendingRows
    .filter((r) => r.image && r.record.files.image)
    .map((r) => ({ path: r.record.files.image, blob: r.image }));

  const total = textFiles.length + imageFiles.length;
  let written = 0;
  const bump = () => onProgress((written += 1), total);

  const folderName = safeFolderName(collection.title);

  if (target.kind === 'folder') {
    const parent = await loadParentFolder();
    const dir = await collectionFolder(parent, folderName);

    for (const { path, blob } of imageFiles) {
      await writeBytes(dir, path, blob);
      bump();
    }
    for (const { path, text } of textFiles) {
      await writeText(dir, path, text);
      bump();
    }
  } else {
    for (const { path, blob } of imageFiles) {
      await download(`${DOWNLOAD_ROOT}/${folderName}/${path}`, blob);
      bump();
    }
    for (const { path, text } of textFiles) {
      await download(`${DOWNLOAD_ROOT}/${folderName}/${path}`, new Blob([text], { type: 'text/plain' }));
      bump();
    }
  }

  await markFlushed(pendingRows.map((r) => r.id));
  return { written, pending: 0, target };
}

/**
 * Export a whole collection as one ZIP, images included.
 *
 * Independent of the flush path: it builds the bundle from the records in IndexedDB rather than
 * from whatever happens to be on disk, so an export is correct even when nothing has been
 * flushed, or when the folder permission has lapsed.
 *
 * @param {object} collection
 * @returns {Promise<{name: string, entries: number, bytes: number}>}
 */
export async function exportZip(collection) {
  const rows = await listSnips(collection.id);
  if (!rows.length) throw new Error('There is nothing in this collection to export.');

  const records = rows.map((r) => r.record);
  const descriptor = await buildDescriptor(collection, records);
  const folderName = safeFolderName(collection.title);

  const entries = [
    ...allTextFiles(descriptor, records).map(({ path, text }) => ({
      path: `${folderName}/${path}`,
      data: text,
    })),
    ...rows
      .filter((r) => r.image && r.record.files.image)
      .map((r) => ({ path: `${folderName}/${r.record.files.image}`, data: r.image })),
  ];

  const zip = await createZip(entries);
  const name = `${folderName}.zip`;
  await download(name, zip, { saveAs: true });

  return { name, entries: entries.length, bytes: zip.size };
}

/**
 * How long to wait for one file to finish downloading before giving up on it.
 *
 * Generous — this is a local write, not a network fetch — but finite. A download that is paused,
 * or one whose terminal state notification never arrives, would otherwise leave the flush promise
 * pending forever, and with it the disabled "Write to disk" button and no way for the user to
 * retry. A stuck UI with no explanation is worse than a clear failure.
 */
const DOWNLOAD_TIMEOUT_MS = 60_000;

/**
 * Hand a Blob to Chrome's download manager.
 *
 * The object URL is revoked once the download settles rather than on a fixed timer, because a
 * large ZIP can still be writing when a timer would have pulled its source out from under it.
 */
function download(filename, blob, { saveAs = false } = {}) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    let timer = null;

    const cleanUp = (listener) => {
      clearTimeout(timer);
      if (listener) chrome.downloads.onChanged.removeListener(listener);
      URL.revokeObjectURL(url);
    };

    chrome.downloads.download(
      { url, filename, saveAs, conflictAction: 'overwrite' },
      (downloadId) => {
        if (chrome.runtime.lastError || downloadId == null) {
          cleanUp();
          reject(new Error(chrome.runtime.lastError?.message || 'the download was refused'));
          return;
        }

        const onChanged = (delta) => {
          if (delta.id !== downloadId || !delta.state) return;
          if (delta.state.current === 'in_progress') return;
          cleanUp(onChanged);
          if (delta.state.current === 'complete') resolve(downloadId);
          else reject(new Error(`the download of ${filename} was interrupted`));
        };

        chrome.downloads.onChanged.addListener(onChanged);

        timer = setTimeout(() => {
          cleanUp(onChanged);
          reject(
            new Error(
              `${filename} did not finish downloading. Check Chrome's download list — it may be paused or blocked.`
            )
          );
        }, DOWNLOAD_TIMEOUT_MS);
      }
    );
  });
}
