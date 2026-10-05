/**
 * The ZIP writer.
 *
 * Tested against Node's own zlib for the compressed bytes and against the real `unzip` binary
 * where one is present — a hand-written archive format is exactly the kind of thing that passes
 * its own tests and then fails in the one tool a person actually opens it with.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

import { createZip } from '../src/lib/zip.js';

const execFileAsync = promisify(execFile);
const STAMP = new Date('2026-10-04T14:22:08Z');

const bytes = async (blob) => new Uint8Array(await blob.arrayBuffer());

test('an archive begins with a local file header and ends with the central directory record', async () => {
  const zip = await bytes(await createZip([{ path: 'a.txt', data: 'hello' }], STAMP));
  const view = new DataView(zip.buffer);

  assert.equal(view.getUint32(0, true), 0x04034b50, 'local file header signature');
  assert.equal(view.getUint32(zip.length - 22, true), 0x06054b50, 'end of central directory');
  assert.equal(view.getUint16(zip.length - 22 + 10, true), 1, 'one entry');
});

test('entry names are flagged UTF-8 and written verbatim', async () => {
  const zip = await bytes(await createZip([{ path: 'snips/Météo.txt', data: 'x' }], STAMP));
  const view = new DataView(zip.buffer);
  assert.equal(view.getUint16(6, true) & 0x0800, 0x0800, 'the UTF-8 name flag is set');
  assert.ok(Buffer.from(zip).includes(Buffer.from('snips/Météo.txt', 'utf8')));
});

test('text is deflated and decompresses back to the original', async () => {
  const text = 'The panel convenes weekly.\n'.repeat(60);
  const zip = await bytes(await createZip([{ path: 'corpus.md', data: text }], STAMP));
  const view = new DataView(zip.buffer);

  assert.equal(view.getUint16(8, true), 8, 'method 8 is deflate');
  const compressed = view.getUint32(18, true);
  const uncompressed = view.getUint32(22, true);
  assert.equal(uncompressed, Buffer.byteLength(text));
  assert.ok(compressed < uncompressed, 'repetitive text should compress');

  const nameLength = view.getUint16(26, true);
  const payload = zip.subarray(30 + nameLength, 30 + nameLength + compressed);
  assert.equal(inflateRawSync(Buffer.from(payload)).toString('utf8'), text);
});

test('already-compressed formats are stored rather than deflated again', async () => {
  const png = new Uint8Array(Array.from({ length: 400 }, (_, i) => (i * 37) % 251));
  const zip = await bytes(await createZip([{ path: 'snips/a.png', data: png }], STAMP));
  const view = new DataView(zip.buffer);

  assert.equal(view.getUint16(8, true), 0, 'method 0 is store');
  assert.equal(view.getUint32(18, true), view.getUint32(22, true), 'stored size equals raw size');
});

test('incompressible text falls back to store rather than growing', async () => {
  // Deflate enlarges random data; the writer compares and keeps the smaller.
  const noise = Array.from({ length: 2000 }, (_, i) => String.fromCharCode(32 + ((i * 97) % 94))).join('');
  const zip = await bytes(await createZip([{ path: 'noise.txt', data: noise }], STAMP));
  const view = new DataView(zip.buffer);
  assert.ok(view.getUint32(18, true) <= view.getUint32(22, true), 'never larger than the input');
});

test('string, Uint8Array, ArrayBuffer, and Blob are all accepted', async () => {
  const zip = await createZip([
    { path: 'a', data: 'text' },
    { path: 'b', data: new Uint8Array([1, 2, 3]) },
    { path: 'c', data: new Uint8Array([4, 5]).buffer },
    { path: 'd', data: new Blob(['blob']) },
  ], STAMP);
  assert.ok(zip.size > 0);
  assert.equal(zip.type, 'application/zip');
});

test('an unsupported data type is refused rather than silently empty', async () => {
  await assert.rejects(() => createZip([{ path: 'a', data: 42 }], STAMP), /must be a string, Blob/);
});

test('an empty archive is still a valid archive', async () => {
  const zip = await bytes(await createZip([], STAMP));
  assert.equal(zip.length, 22, 'just the end-of-central-directory record');
  assert.equal(new DataView(zip.buffer).getUint32(0, true), 0x06054b50);
});

test('real unzip accepts the archive and extracts it correctly', async (t) => {
  try {
    await execFileAsync('unzip', ['-v']);
  } catch {
    t.skip('no unzip binary available');
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), 'snipcite-zip-'));
  try {
    const text = 'The panel convenes weekly.\n'.repeat(40);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const zip = await createZip([
      { path: 'Bundle/manifest.json', data: '{"a":1}' },
      { path: 'Bundle/corpus.md', data: text },
      { path: 'Bundle/snips/S0001__a__b.png', data: png },
    ], STAMP);

    const archive = join(dir, 'out.zip');
    await writeFile(archive, Buffer.from(await zip.arrayBuffer()));

    // -t verifies every CRC; a wrong checksum or a mis-sized field fails here.
    await execFileAsync('unzip', ['-t', archive]);
    await execFileAsync('unzip', ['-q', archive, '-d', dir]);

    assert.equal(await readFile(join(dir, 'Bundle/corpus.md'), 'utf8'), text);
    assert.equal(await readFile(join(dir, 'Bundle/manifest.json'), 'utf8'), '{"a":1}');
    assert.deepEqual(new Uint8Array(await readFile(join(dir, 'Bundle/snips/S0001__a__b.png'))), png);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
