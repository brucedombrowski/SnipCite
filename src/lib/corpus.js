/**
 * The machine-readable face of a bundle: `corpus.md` and `corpus.jsonl`.
 *
 * `corpus.md` is what you hand to a model. Its header states the citation contract, and every
 * snip is one block headed by its key, so instructing a model to "cite only these keys" has
 * something concrete to point at and tools/check-citations.mjs has something to scan.
 *
 * Both files are derived entirely from the records in `manifest.json` — nothing new is
 * introduced here. That is what lets tools/verify-bundle.mjs regenerate them and compare byte
 * for byte, which is a stronger check than parsing the markdown back would be.
 *
 * Output is plain text with no trailing whitespace and LF line endings, so it stays stable
 * across platforms and diffs cleanly.
 *
 * Pure. No Chrome APIs, no DOM.
 */

import { canonicalize } from './canon.js';
import { displayName } from './names.js';
import { shortHash } from './hash.js';

/**
 * Render `corpus.md`.
 * @param {object} descriptor the collection's snipcite.json
 * @param {object[]} records
 * @returns {string}
 */
export function renderCorpusMarkdown(descriptor, records) {
  const ordered = [...records].sort((a, b) => a.seq - b.seq);
  const out = [];

  out.push(`# ${descriptor.title || descriptor.id || 'SnipCite corpus'}`);
  out.push('');
  out.push(
    `${ordered.length} source${ordered.length === 1 ? '' : 's'} captured with SnipCite. ` +
      `Bundle hash \`${descriptor.bundleHash || ''}\`.`
  );
  out.push('');
  out.push('## How to use this corpus');
  out.push('');
  out.push(
    'Every source below is headed by a stable key such as `[S0001]`. Cite those keys inline for ' +
      'every factual claim you draw from this material, and cite nothing else — a key that does ' +
      'not appear below does not exist, and a claim with no key is not grounded in these sources.'
  );
  out.push('');
  out.push(
    'A blank field means the page did not state it and nothing was inferred. Do not fill such a ' +
      'field in from background knowledge; leave the gap, or say that the source is silent.'
  );
  out.push('');
  out.push(
    'Quoted text under each heading is the verbatim text of the page as captured. It has not been ' +
      'summarized, corrected, or paraphrased.'
  );
  out.push('');
  out.push('---');
  out.push('');

  for (const record of ordered) {
    out.push(...renderBlock(record));
    out.push('');
  }

  return `${out.join('\n').replace(/\n+$/, '')}\n`;
}

/**
 * One source block.
 *
 * Metadata goes in a bullet list rather than a table so a long URL or a long citation does not
 * force horizontal scrolling, and so a field that is absent can simply be omitted instead of
 * leaving a cell that reads as empty-but-present.
 */
function renderBlock(record) {
  const c = record.content;
  const lines = [`## [${record.citationKey}] ${c.pageTitle || c.sourceUrl || '(untitled)'}`, ''];

  lines.push(`- **Source:** ${c.sourceUrl}`);
  if (c.canonicalUrl && c.canonicalUrl !== c.sourceUrl) {
    lines.push(`- **Canonical URL:** ${c.canonicalUrl}`);
  }

  const bib = [];
  if (c.authors.length) bib.push(`**Author:** ${c.authors.map(displayName).join('; ')}`);
  if (c.publishedDate) bib.push(`**Published:** ${c.publishedDate}`);
  if (c.modifiedDate) bib.push(`**Modified:** ${c.modifiedDate}`);
  if (c.siteName) bib.push(`**Site:** ${c.siteName}`);
  if (c.publisher && c.publisher !== c.siteName) bib.push(`**Publisher:** ${c.publisher}`);
  if (bib.length) lines.push(`- ${bib.join(' · ')}`);

  lines.push(`- **Accessed:** ${record.capture.capturedAt}`);
  lines.push(`- **MLA:** ${record.citations.mla9}`);
  lines.push(`- **APA:** ${record.citations.apa7}`);
  lines.push(`- **Chicago:** ${record.citations.chicagoNB}`);

  if (record.files.image) {
    lines.push(
      `- **Image:** ${record.files.image} (${c.imageWidth}×${c.imageHeight}px, ` +
        `sha256 ${shortHash(c.imageSha256)})`
    );
  }
  lines.push(`- **Capture:** ${c.kind} · content hash ${shortHash(record.contentHash)}`);

  if (record.user.tags.length) lines.push(`- **Tags:** ${record.user.tags.join(', ')}`);
  if (record.user.note) lines.push(`- **Note:** ${collapse(record.user.note)}`);

  if (c.kind !== 'quote' && !c.extractedText.trim()) {
    lines.push('');
    lines.push('> (No text was readable in this region — it is an image, a canvas, or a');
    lines.push('> cross-origin frame. The PNG is the only record of its content.)');
  } else if (c.extractedText.trim()) {
    lines.push('');
    lines.push(...blockquote(c.extractedText));
  }

  return lines;
}

/**
 * Turn captured text into a markdown blockquote.
 *
 * Blank lines inside the text become `>` so the quote stays one contiguous block — otherwise a
 * paragraph break would end the blockquote and the remaining text would read as the document's
 * own prose rather than as the source's.
 */
function blockquote(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => (line.trim() ? `> ${line.trimEnd()}` : '>'));
}

/**
 * Render `corpus.jsonl`: one self-contained JSON object per line.
 *
 * Flat and lean on purpose. This is the ingestion path for code, so it carries what a retrieval
 * or chunking step needs and leaves the exhaustive record to manifest.json.
 *
 * Lines go through `canonicalize` rather than `JSON.stringify` because the embedded `citations`
 * object would otherwise serialize in whatever order it was built in — and a record read back
 * from the key-sorted manifest.json is built in a different order than one fresh from a capture.
 * The verifier regenerates this file and compares bytes, so the output has to be a function of
 * the data alone and not of how the object happened to be assembled.
 *
 * @param {object[]} records
 * @returns {string}
 */
export function renderCorpusJsonl(records) {
  const ordered = [...records].sort((a, b) => a.seq - b.seq);
  return ordered
    .map((record) => {
      const c = record.content;
      return canonicalize({
        key: record.citationKey,
        kind: c.kind,
        title: c.pageTitle,
        site: c.siteName,
        authors: c.authors.map(displayName),
        published: c.publishedDate,
        url: c.sourceUrl,
        canonicalUrl: c.canonicalUrl,
        accessed: record.capture.capturedAt,
        text: c.extractedText,
        imageFile: record.files.image,
        imageSha256: c.imageSha256,
        contentHash: record.contentHash,
        sourceHash: record.sourceHash,
        citations: record.citations,
        tags: record.user.tags,
        note: record.user.note,
      });
    })
    .join('\n') + (ordered.length ? '\n' : '');
}

function collapse(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}
