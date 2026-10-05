/**
 * The on-disk layout of a collection, as data.
 *
 * Rather than writing files, this module returns a list of `{path, text}` entries. Three very
 * different callers then act on that same list:
 *
 *   - the side panel writes them through a FileSystemDirectoryHandle,
 *   - tools/make-fixture.mjs writes them through node:fs,
 *   - tools/verify-bundle.mjs regenerates them and compares against what is on disk.
 *
 * Because all three derive the layout from here, "the manifest disagrees with the corpus" is a
 * state the code cannot reach on its own — if it ever happens, something edited a file by hand,
 * which is exactly what the verifier exists to catch.
 *
 * PNGs are not produced here. Image bytes exist only at the moment of capture, and a snip's PNG
 * is written once and never rewritten; everything this module emits is regenerated on every
 * flush. That asymmetry is deliberate — see docs/DESIGN.md.
 *
 * Pure. No Chrome APIs, no DOM, no filesystem.
 */

import { canonicalizePretty } from './canon.js';
import { toCsv } from './csv.js';
import { CSV_COLUMNS } from './schema.js';
import { renderCorpusMarkdown, renderCorpusJsonl } from './corpus.js';

export const DESCRIPTOR_FILE = 'snipcite.json';
export const MANIFEST_JSON = 'manifest.json';
export const MANIFEST_CSV = 'manifest.csv';
export const CORPUS_MD = 'corpus.md';
export const CORPUS_JSONL = 'corpus.jsonl';
export const SNIPS_DIR = 'snips';

/**
 * The per-snip text files: the standalone sidecar record and the extracted text.
 *
 * The sidecar duplicates what manifest.json already holds, on purpose. A single PNG that gets
 * copied out of a bundle and emailed to someone takes its provenance with it if the `.json` and
 * `.txt` beside it travel too, and a lone image with no source is the exact failure this tool
 * exists to prevent.
 *
 * @param {object} record
 * @returns {{path: string, text: string}[]}
 */
export function snipTextFiles(record) {
  return [
    { path: record.files.sidecar, text: canonicalizePretty(record) },
    { path: record.files.text, text: textFileContents(record.content.extractedText) },
  ];
}

/**
 * The five collection-level files, regenerated in full on every flush.
 * @param {object} descriptor
 * @param {object[]} records
 * @returns {{path: string, text: string}[]}
 */
export function collectionFiles(descriptor, records) {
  const ordered = [...records].sort((a, b) => a.seq - b.seq);
  return [
    { path: DESCRIPTOR_FILE, text: canonicalizePretty(descriptor) },
    { path: MANIFEST_JSON, text: canonicalizePretty(manifest(descriptor, ordered)) },
    { path: MANIFEST_CSV, text: toCsv(ordered, CSV_COLUMNS) },
    { path: CORPUS_MD, text: renderCorpusMarkdown(descriptor, ordered) },
    { path: CORPUS_JSONL, text: renderCorpusJsonl(ordered) },
  ];
}

/**
 * Every text file in the bundle: the collection files plus each snip's sidecar and text.
 * @param {object} descriptor
 * @param {object[]} records
 * @returns {{path: string, text: string}[]}
 */
export function allTextFiles(descriptor, records) {
  const ordered = [...records].sort((a, b) => a.seq - b.seq);
  return [...collectionFiles(descriptor, ordered), ...ordered.flatMap(snipTextFiles)];
}

/**
 * The contents of `manifest.json`.
 *
 * The descriptor is embedded rather than only referenced, so manifest.json alone is enough to
 * identify the bundle it came from — including its bundleHash — without reading a second file.
 */
export function manifest(descriptor, records) {
  return {
    schemaVersion: descriptor.schemaVersion,
    tool: 'SnipCite',
    collection: descriptor,
    records: [...records].sort((a, b) => a.seq - b.seq),
  };
}

/**
 * The extracted-text file as written.
 *
 * `content.extractedText` was already normalized by buildRecord, so this only appends the final
 * newline that every text file should end with. The file is therefore the stored string plus one
 * `\n` and nothing else, which is what lets the verifier check the file against
 * `content.textSha256` directly.
 */
export function textFileContents(extractedText) {
  return extractedText ? `${extractedText}\n` : '';
}
