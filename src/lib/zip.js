/**
 * A ZIP writer, for exporting a whole collection as one file.
 *
 * Written rather than depended upon, because the project takes no runtime dependencies and a ZIP
 * is a short format: a local header per file, a central directory, and an end-of-central-directory
 * record. Entries are deflated through `CompressionStream`, which Chrome has had since 80, except
 * for PNGs — they are already compressed, and deflating them again costs time to make them very
 * slightly larger.
 *
 * Deliberately not Zip64. Four gigabytes of screenshots is far outside what this tool is for, and
 * a clear refusal is better than silently writing an archive whose size fields have wrapped.
 *
 * Browser APIs only, no Chrome extension APIs.
 */

const STORE = 0;
const DEFLATE = 8;
const ZIP64_LIMIT = 0xffffffff;

/**
 * @typedef {{path: string, data: Uint8Array|Blob|string, compress?: boolean}} ZipEntry
 */

/**
 * Build a ZIP archive.
 * @param {ZipEntry[]} entries
 * @param {Date} [modified] stamped on every entry
 * @returns {Promise<Blob>}
 */
export async function createZip(entries, modified = new Date()) {
  const { date, time } = dosDateTime(modified);
  const encoder = new TextEncoder();

  const chunks = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const name = encoder.encode(entry.path);
    const raw = await toBytes(entry.data);
    const crc = crc32(raw);

    // PNGs and anything already compressed are stored; text deflates well enough to be worth it.
    const shouldCompress = entry.compress ?? !/\.(png|jpe?g|gif|webp|zip|gz)$/i.test(entry.path);
    const body = shouldCompress ? await deflateRaw(raw) : raw;
    // Deflate can enlarge incompressible data. Falling back to STORE keeps that from happening.
    const useDeflate = shouldCompress && body.length < raw.length;
    const payload = useDeflate ? body : raw;
    const method = useDeflate ? DEFLATE : STORE;

    if (raw.length > ZIP64_LIMIT || payload.length > ZIP64_LIMIT) {
      throw new Error(`${entry.path} is too large for a non-Zip64 archive`);
    }

    const local = new Uint8Array(30 + name.length);
    const view = new DataView(local.buffer);
    view.setUint32(0, 0x04034b50, true); // local file header signature
    view.setUint16(4, 20, true); // version needed
    view.setUint16(6, 0x0800, true); // flags: UTF-8 names
    view.setUint16(8, method, true);
    view.setUint16(10, time, true);
    view.setUint16(12, date, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, payload.length, true);
    view.setUint32(22, raw.length, true);
    view.setUint16(26, name.length, true);
    view.setUint16(28, 0, true); // extra field length
    local.set(name, 30);

    chunks.push(local, payload);

    const entryHeader = new Uint8Array(46 + name.length);
    const entryView = new DataView(entryHeader.buffer);
    entryView.setUint32(0, 0x02014b50, true); // central directory signature
    entryView.setUint16(4, 20, true); // version made by
    entryView.setUint16(6, 20, true); // version needed
    entryView.setUint16(8, 0x0800, true);
    entryView.setUint16(10, method, true);
    entryView.setUint16(12, time, true);
    entryView.setUint16(14, date, true);
    entryView.setUint32(16, crc, true);
    entryView.setUint32(20, payload.length, true);
    entryView.setUint32(24, raw.length, true);
    entryView.setUint16(28, name.length, true);
    entryView.setUint32(42, offset, true); // offset of the local header
    entryHeader.set(name, 46);
    central.push(entryHeader);

    offset += local.length + payload.length;
  }

  const centralSize = central.reduce((sum, c) => sum + c.length, 0);

  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true); // end of central directory signature
  endView.setUint16(8, entries.length, true); // entries on this disk
  endView.setUint16(10, entries.length, true); // entries total
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, offset, true); // offset of the central directory

  return new Blob([...chunks, ...central, end], { type: 'application/zip' });
}

async function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new TypeError('createZip: entry data must be a string, Blob, Uint8Array, or ArrayBuffer');
}

/** Raw deflate — ZIP stores the deflate stream without a zlib wrapper. */
async function deflateRaw(bytes) {
  if (typeof CompressionStream !== 'function') return bytes;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** ZIP stores modification time in the MS-DOS format: two-second resolution, epoch 1980. */
function dosDateTime(d) {
  const year = Math.max(1980, d.getFullYear());
  return {
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
  };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
