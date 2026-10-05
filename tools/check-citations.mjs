#!/usr/bin/env node
/**
 * Check generated output against the bundle it was supposed to be grounded in.
 *
 * You hand a model `corpus.md` and tell it to cite only the `[S0001]`-style keys it finds there.
 * This closes that loop:
 *
 *   hallucinated citations  keys in the output that do not exist in the bundle. A model that
 *                           invents `[S0012]` for a bundle of eight snips has invented the
 *                           source along with the key, and that is a hard failure.
 *   unused sources          snips nothing cited. Not an error — you may have captured more than
 *                           you needed — but worth seeing, because it is also what a model
 *                           skipping inconvenient evidence looks like.
 *   uncited paragraphs      body paragraphs carrying no key at all. The tool cannot know which
 *                           of those make factual claims, so it lists them for a person to judge
 *                           rather than guessing.
 *
 * Exits 0 when no citation is hallucinated, 1 when any is, and 2 if the inputs could not be read.
 * With --require-all, an unused source also fails.
 *
 * Usage:
 *   node tools/check-citations.mjs <bundle-dir> <generated-file> [--require-all] [--json]
 */

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { MANIFEST_JSON } from '../src/lib/bundle.js';

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const requireAll = args.includes('--require-all');
  const positional = args.filter((a) => !a.startsWith('--'));

  if (positional.length < 2) {
    process.stderr.write(
      'usage: node tools/check-citations.mjs <bundle-dir> <generated-file> [--require-all] [--json]\n'
    );
    process.exit(2);
  }

  const [bundleDir, generatedPath] = positional;

  let records;
  try {
    const doc = JSON.parse(await readFile(join(resolve(bundleDir), MANIFEST_JSON), 'utf8'));
    records = doc.records || [];
  } catch (err) {
    process.stderr.write(`could not read the bundle manifest: ${err.message}\n`);
    process.exit(2);
  }

  let generated;
  try {
    generated = await readFile(resolve(generatedPath), 'utf8');
  } catch (err) {
    process.stderr.write(`could not read the generated file: ${err.message}\n`);
    process.exit(2);
  }

  const result = check(records, generated);

  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    report(bundleDir, generatedPath, result, requireAll);
  }

  const failed = result.hallucinated.length > 0 || (requireAll && result.unused.length > 0);
  process.exit(failed ? 1 : 0);
}

/**
 * @param {object[]} records the bundle's records
 * @param {string} generated the generated text
 */
export function check(records, generated) {
  const known = new Map(records.map((r) => [r.citationKey, r]));
  const citations = findCitations(generated);

  const cited = new Set(citations.map((c) => c.key));

  const hallucinated = [];
  for (const key of cited) {
    if (!known.has(key)) {
      hallucinated.push({
        key,
        occurrences: citations.filter((c) => c.key === key).map((c) => c.line),
      });
    }
  }

  const unused = [...known.values()]
    .filter((r) => !cited.has(r.citationKey))
    .map((r) => ({
      key: r.citationKey,
      title: r.content.pageTitle,
      url: r.content.sourceUrl,
    }));

  const paragraphs = findParagraphs(generated);
  const uncited = paragraphs.filter((p) => !/\[S\d{4,}\]/.test(p.text));
  const words = generated.split(/\s+/).filter(Boolean).length;

  return {
    bundleKeys: known.size,
    citationCount: citations.length,
    distinctKeysCited: cited.size,
    resolvedKeysCited: [...cited].filter((k) => known.has(k)).length,
    hallucinated: hallucinated.sort((a, b) => a.key.localeCompare(b.key)),
    unused,
    paragraphCount: paragraphs.length,
    uncitedParagraphs: uncited.map((p) => ({ line: p.line, preview: preview(p.text) })),
    words,
    citationsPerHundredWords: words ? Number(((citations.length / words) * 100).toFixed(2)) : 0,
  };
}

/** Every `[S0001]` in the text, with the line it appears on. Repeats are kept — density needs them. */
function findCitations(text) {
  const out = [];
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    const re = /\[(S\d{4,})\]/g;
    let m;
    while ((m = re.exec(line))) out.push({ key: m[1], line: index + 1 });
  });
  return out;
}

/**
 * Body paragraphs: blank-line-separated blocks, skipping structure that cannot carry a claim.
 *
 * Headings, rules, and fenced code are excluded because an uncited heading is not a problem and
 * flagging every one of them would bury the paragraphs that matter.
 */
function findParagraphs(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const paragraphs = [];

  let buffer = [];
  let startLine = 1;
  let inFence = false;

  const flush = () => {
    const joined = buffer.join('\n').trim();
    if (joined && !/^(#{1,6}\s|-{3,}$|\*{3,}$|_{3,}$|>\s)/.test(joined)) {
      paragraphs.push({ line: startLine, text: joined });
    }
    buffer = [];
  };

  lines.forEach((line, index) => {
    if (/^\s*```/.test(line)) {
      if (!inFence) flush();
      inFence = !inFence;
      return;
    }
    if (inFence) return;

    if (!line.trim()) {
      flush();
      return;
    }
    if (!buffer.length) startLine = index + 1;
    buffer.push(line);
  });
  flush();

  return paragraphs;
}

function preview(text, max = 90) {
  const s = text.replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function report(bundleDir, generatedPath, r, requireAll) {
  const lines = [];
  lines.push(`Grounding check`);
  lines.push(`  bundle:    ${bundleDir} (${r.bundleKeys} sources)`);
  lines.push(`  generated: ${generatedPath} (${r.words} words)`);
  lines.push('');
  lines.push(
    `  ${r.citationCount} citation${r.citationCount === 1 ? '' : 's'} across ` +
      `${r.distinctKeysCited} distinct key${r.distinctKeysCited === 1 ? '' : 's'}, ` +
      `${r.citationsPerHundredWords} per 100 words`
  );
  lines.push('');

  if (r.hallucinated.length) {
    lines.push(`HALLUCINATED CITATIONS — ${r.hallucinated.length}:`);
    for (const h of r.hallucinated) {
      lines.push(`  ${h.key} does not exist in this bundle (line${h.occurrences.length === 1 ? '' : 's'} ${h.occurrences.join(', ')})`);
    }
    lines.push('');
    lines.push('  A key that is not in the bundle cites a source that was never captured.');
    lines.push('  Treat every claim attached to one as unsupported.');
    lines.push('');
  } else {
    lines.push('  [ok  ] every citation resolves to a real source');
  }

  if (r.unused.length) {
    lines.push(`  [${requireAll ? 'FAIL' : 'note'}] ${r.unused.length} source${r.unused.length === 1 ? '' : 's'} never cited:`);
    for (const u of r.unused) lines.push(`         ${u.key}  ${u.title || u.url}`);
  } else {
    lines.push('  [ok  ] every source was cited at least once');
  }

  if (r.uncitedParagraphs.length) {
    lines.push('');
    lines.push(
      `  ${r.uncitedParagraphs.length} of ${r.paragraphCount} body paragraphs carry no citation. ` +
        `Whether that is a problem depends on whether they make claims:`
    );
    for (const p of r.uncitedParagraphs.slice(0, 15)) {
      lines.push(`         line ${String(p.line).padStart(4)}  ${p.preview}`);
    }
    if (r.uncitedParagraphs.length > 15) {
      lines.push(`         ... and ${r.uncitedParagraphs.length - 15} more`);
    }
  }

  process.stdout.write(`${lines.join('\n')}\n`);
}

if (process.argv[1]?.endsWith('check-citations.mjs')) {
  main().catch((err) => {
    process.stderr.write(`${err.stack || err}\n`);
    process.exit(2);
  });
}
