/**
 * IndexedDB: the authoritative store, and the queue that makes a snip safe before it reaches a
 * disk the extension may not currently be allowed to write to.
 *
 * Why a queue at all: disk writes need the side panel, because Chrome's File System Access API
 * re-grants a lapsed directory permission only on user activation in a real document. A snip
 * taken with the panel closed therefore cannot be written at the moment it is taken. It lands
 * here instead, marked pending, and flushes when the panel next opens. Nothing is ever lost
 * waiting for a permission.
 *
 * Image bytes live here as Blobs rather than as data URLs. A data URL costs a third more in
 * storage and has to be re-parsed on every read; a Blob is stored once and handed straight to a
 * file writer.
 *
 * Stores:
 *   settings      key/value. Holds the active collection id and the saved directory handle.
 *   collections   {id, title, createdAt, updatedAt}
 *   snips         {id, collectionId, seq, citationKey, record, image, pending}
 *
 * `pending` is 0 or 1 rather than a boolean because IndexedDB cannot index booleans.
 *
 * Uses IndexedDB only — no Chrome APIs — so it works identically in the service worker and in
 * the side panel, which both read and write it.
 */

const DB_NAME = 'snipcite';
const DB_VERSION = 1;

const SETTINGS = 'settings';
const COLLECTIONS = 'collections';
const SNIPS = 'snips';

let dbPromise = null;

/** Open (and if needed create) the database. Cached — repeated calls share one connection. */
export function openDb() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;

      if (!db.objectStoreNames.contains(SETTINGS)) {
        db.createObjectStore(SETTINGS, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(COLLECTIONS)) {
        db.createObjectStore(COLLECTIONS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(SNIPS)) {
        const snips = db.createObjectStore(SNIPS, { keyPath: 'id' });
        // Ordered by position within a collection: the order everything reads them in.
        snips.createIndex('byCollectionSeq', ['collectionId', 'seq']);
        // The flush queue.
        snips.createIndex('byPending', ['collectionId', 'pending', 'seq']);
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      // A second tab upgrading the schema would otherwise be blocked forever by this connection.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  });

  return dbPromise;
}

/* ---------------------------------------------------------------- settings */

export async function getSetting(key, fallback = null) {
  const row = await get(SETTINGS, key);
  return row ? row.value : fallback;
}

export async function setSetting(key, value) {
  await put(SETTINGS, { key, value });
  return value;
}

/* ---------------------------------------------------------------- collections */

/**
 * @param {string} title shown in the panel and used as the folder name
 * @returns {Promise<object>}
 */
export async function createCollection(title) {
  const now = new Date().toISOString();
  const collection = {
    id: crypto.randomUUID(),
    title: String(title || '').trim() || defaultCollectionTitle(),
    createdAt: now,
    updatedAt: now,
  };
  await put(COLLECTIONS, collection);
  return collection;
}

export async function listCollections() {
  const all = await getAll(COLLECTIONS);
  return all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function getCollection(id) {
  return get(COLLECTIONS, id);
}

export async function touchCollection(id) {
  const collection = await getCollection(id);
  if (!collection) return null;
  collection.updatedAt = new Date().toISOString();
  await put(COLLECTIONS, collection);
  return collection;
}

export async function renameCollection(id, title) {
  const collection = await getCollection(id);
  if (!collection) return null;
  collection.title = String(title || '').trim() || collection.title;
  collection.updatedAt = new Date().toISOString();
  await put(COLLECTIONS, collection);
  return collection;
}

/**
 * The collection new snips go into, creating one on first use so that capturing never stops to
 * ask a question the user has not been given a reason to care about yet.
 */
export async function getActiveCollection() {
  const id = await getSetting('activeCollectionId');
  if (id) {
    const existing = await getCollection(id);
    if (existing) return existing;
  }

  const collections = await listCollections();
  const collection = collections[0] || (await createCollection(defaultCollectionTitle()));
  await setSetting('activeCollectionId', collection.id);
  return collection;
}

export async function setActiveCollection(id) {
  const collection = await getCollection(id);
  if (!collection) throw new Error(`no collection ${id}`);
  await setSetting('activeCollectionId', id);
  return collection;
}

/** `Snips 2026-10-05` — dated, so a week of captures does not pile into one nameless folder. */
function defaultCollectionTitle(now = new Date()) {
  return `Snips ${now.toISOString().slice(0, 10)}`;
}

/* ---------------------------------------------------------------- snips */

/**
 * The sequence number a new snip should take.
 *
 * Derived from the snips actually present rather than from a stored counter, so a capture that
 * fails partway through leaves no gap behind. Gaps matter: the verifier requires keys to run
 * 1..N, and a hole in the numbering is indistinguishable from a snip someone removed.
 *
 * Callers must serialize their captures. The service worker does this with a single promise
 * chain, which is what keeps two simultaneous captures from claiming the same number.
 */
export async function nextSeq(collectionId) {
  const snips = await listSnips(collectionId);
  return snips.reduce((max, s) => Math.max(max, s.seq), 0) + 1;
}

/**
 * @param {object} args
 * @param {string} args.collectionId
 * @param {object} args.record a complete record from lib/schema.js
 * @param {Blob|null} args.image PNG bytes, or null for a quote
 */
export async function addSnip({ collectionId, record, image }) {
  const row = {
    id: record.capture.id || crypto.randomUUID(),
    collectionId,
    seq: record.seq,
    citationKey: record.citationKey,
    record,
    image: image || null,
    pending: 1,
  };
  await put(SNIPS, row);
  await touchCollection(collectionId);
  return row;
}

export async function listSnips(collectionId) {
  const rows = await getAllByIndex(SNIPS, 'byCollectionSeq', IDBKeyRange.bound(
    [collectionId, -Infinity],
    [collectionId, Infinity]
  ));
  return rows.sort((a, b) => a.seq - b.seq);
}

export async function listPending(collectionId) {
  const rows = await getAllByIndex(SNIPS, 'byPending', IDBKeyRange.bound(
    [collectionId, 1, -Infinity],
    [collectionId, 1, Infinity]
  ));
  return rows.sort((a, b) => a.seq - b.seq);
}

/** Pending snips across every collection — what the toolbar badge counts. */
export async function countPendingAll() {
  const rows = await getAll(SNIPS);
  return rows.filter((r) => r.pending === 1).length;
}

export async function getSnip(id) {
  return get(SNIPS, id);
}

export async function markFlushed(ids) {
  const db = await openDb();
  await transaction(db, SNIPS, 'readwrite', (store) => {
    for (const id of ids) {
      const request = store.get(id);
      request.onsuccess = () => {
        const row = request.result;
        if (!row) return;
        row.pending = 0;
        store.put(row);
      };
    }
  });
}

/**
 * Mark every snip in a collection as needing to be written again.
 *
 * Used when a collection is pointed at a new folder: the records exist, but the files do not.
 */
export async function markAllPending(collectionId) {
  const rows = await listSnips(collectionId);
  const db = await openDb();
  await transaction(db, SNIPS, 'readwrite', (store) => {
    for (const row of rows) {
      row.pending = 1;
      store.put(row);
    }
  });
  return rows.length;
}

/**
 * Replace a snip's note and tags, rehashing the record.
 *
 * `recordHash` is expected to move here — it covers the record as it stands. `contentHash` does
 * not, because nothing about the captured page changed.
 */
export async function updateSnipUser(id, { note, tags }, finalizeHashes) {
  const row = await getSnip(id);
  if (!row) return null;

  row.record.user = {
    ...row.record.user,
    note: typeof note === 'string' ? note : row.record.user.note,
    tags: Array.isArray(tags) ? [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))].sort() : row.record.user.tags,
  };
  await finalizeHashes(row.record);

  row.pending = 1; // the files on disk no longer match
  await put(SNIPS, row);
  await touchCollection(row.collectionId);
  return row;
}

/**
 * Remove the most recent snip in a collection.
 *
 * Only the most recent, deliberately. Citation keys are never reused or renumbered — a model may
 * already have cited `[S0003]`, and a different snip appearing under that key later would make
 * the citation silently wrong. Removing the last one is the one deletion that cannot create a gap
 * or orphan a key, and it covers the case that actually comes up: catching a bad snip immediately
 * and taking it again.
 *
 * @returns {Promise<object|null>} the removed row, or null if the collection is empty
 */
export async function undoLastSnip(collectionId) {
  const snips = await listSnips(collectionId);
  const last = snips[snips.length - 1];
  if (!last) return null;

  await remove(SNIPS, last.id);
  await touchCollection(collectionId);
  return last;
}

/* ---------------------------------------------------------------- IndexedDB plumbing */

function transaction(db, storeName, mode, run) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    let result;
    try {
      result = run(store);
    } catch (err) {
      tx.abort();
      reject(err);
      return;
    }
    // A store call hands back an IDBRequest whose `result` is only populated once the
    // transaction completes. Unwrap it here — and test for the request itself rather than for a
    // defined `result`, because "key not found" legitimately resolves to undefined.
    tx.oncomplete = () => resolve(result instanceof IDBRequest ? result.result : result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction aborted'));
  });
}

async function get(storeName, key) {
  const db = await openDb();
  return transaction(db, storeName, 'readonly', (store) => store.get(key));
}

async function put(storeName, value) {
  const db = await openDb();
  return transaction(db, storeName, 'readwrite', (store) => store.put(value));
}

async function remove(storeName, key) {
  const db = await openDb();
  return transaction(db, storeName, 'readwrite', (store) => store.delete(key));
}

async function getAll(storeName) {
  const db = await openDb();
  return transaction(db, storeName, 'readonly', (store) => store.getAll());
}

async function getAllByIndex(storeName, indexName, range) {
  const db = await openDb();
  return transaction(db, storeName, 'readonly', (store) => store.index(indexName).getAll(range));
}
