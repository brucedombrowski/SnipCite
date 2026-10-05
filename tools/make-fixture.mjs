#!/usr/bin/env node
/**
 * Regenerate fixtures/sample-bundle — the committed bundle that CI and tools/verify-bundle.mjs
 * check against.
 *
 * Everything here is synthetic and every timestamp is fixed, so running this twice produces
 * byte-identical output. That is the point: the fixture is the executable definition of the
 * on-disk format, and a hash in it changing is a signal that the format changed.
 *
 * The three snips are chosen to exercise what actually breaks:
 *   S0001  a region capture with full JSON-LD metadata and a multi-paragraph quote
 *   S0002  a viewport capture with no author and only a partial date, titled with a comma and a
 *          double quote so the CSV quoting is genuinely tested
 *   S0003  a text quotation with no image at all
 *
 * Usage: node tools/make-fixture.mjs [target-dir]
 */

import { mkdir, writeFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { buildRecord, buildDescriptor } from '../src/lib/schema.js';
import { allTextFiles } from '../src/lib/bundle.js';
import { solidPng } from './png.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = resolve(process.argv[2] || join(ROOT, 'fixtures', 'sample-bundle'));

const CAPTURE_BASE = {
  timezone: 'America/Chicago',
  devicePixelRatio: 2,
  viewportWidth: 1440,
  viewportHeight: 900,
  zoom: 1,
  extensionVersion: '0.1.0',
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
};

const SNIPS = [
  {
    kind: 'region',
    image: { width: 1440, height: 612, rgb: [24, 24, 27] },
    page: {
      sourceUrl: 'https://example-space-agency.test/ops/flight-planning?utm_source=newsletter',
      canonicalUrl: 'https://example-space-agency.test/ops/flight-planning',
      domain: 'example-space-agency.test',
      pageTitle: 'Flight Planning Integration Panel',
      siteName: 'Example Space Agency',
      publisher: '',
      authors: ['Rivera, Dana'],
      publishedDate: '2026-03-11',
      modifiedDate: '2026-04-02',
      language: 'en',
      provenance: {
        pageTitle: 'jsonld',
        siteName: 'jsonld',
        authors: 'jsonld',
        publishedDate: 'jsonld',
        modifiedDate: 'jsonld',
        canonicalUrl: 'dom',
      },
    },
    text: [
      'The Flight Planning Integration Panel reviews each increment timeline four weeks before',
      'execution. Payload developers submit constraint changes through the working agreement',
      'rather than directly to the timeline.',
      '',
      'Changes submitted after the freeze date are deferred to the following increment unless the',
      'payload is flagged as time-critical.',
    ].join('\n'),
    capture: {
      id: 'fixture-0001',
      capturedAt: '2026-10-04T14:22:09Z',
      capturedAtLocal: '2026-10-04T09:22:09-05:00',
      region: { x: 120, y: 240, width: 720, height: 306 },
      scrollX: 0,
      scrollY: 1180,
      cssSelector: 'main > article > section:nth-of-type(2)',
    },
    user: { note: 'Freeze-date rule is the part people get wrong.', tags: ['fpip', 'timeline'] },
  },
  {
    kind: 'viewport',
    image: { width: 2880, height: 1800, rgb: [250, 250, 250] },
    page: {
      // No author and only a month-level date: the common case for a vendor portal, and the one
      // where a tool that invents metadata does the most damage.
      sourceUrl: 'https://portal.example-vendor.test/docs/interface-control',
      canonicalUrl: '',
      domain: 'portal.example-vendor.test',
      pageTitle: 'Interface Control, Revision C — "As Flown"',
      siteName: 'Example Vendor Portal',
      publisher: 'Example Vendor Corporation',
      authors: [],
      publishedDate: '2026-08',
      modifiedDate: '',
      language: 'en',
      provenance: {
        pageTitle: 'dom',
        siteName: 'opengraph',
        publisher: 'dublincore',
        authors: 'none',
        publishedDate: 'dublincore',
      },
    },
    text: [
      'Revision C supersedes Revision B in its entirety. Signal definitions in Table 4 moved to',
      'Appendix D; no electrical values changed.',
    ].join('\n'),
    capture: {
      id: 'fixture-0002',
      capturedAt: '2026-10-04T14:31:47Z',
      capturedAtLocal: '2026-10-04T09:31:47-05:00',
      region: null,
      scrollX: 0,
      scrollY: 0,
      cssSelector: '',
    },
    user: { note: '', tags: ['icd'] },
  },
  {
    kind: 'quote',
    image: null,
    page: {
      sourceUrl: 'https://standards.example-agency.test/policy/open-source',
      canonicalUrl: 'https://standards.example-agency.test/policy/open-source',
      domain: 'standards.example-agency.test',
      pageTitle: 'Open Source Software Release Policy',
      siteName: 'Example Standards Office',
      publisher: '',
      authors: [{ literal: 'Example Standards Office' }],
      publishedDate: '2025-11-19',
      modifiedDate: '',
      language: 'en',
      provenance: {
        pageTitle: 'highwire',
        authors: 'highwire',
        publishedDate: 'highwire',
        siteName: 'opengraph',
      },
    },
    text:
      'Software developed under a funded agreement shall be released under an approved open source license unless an export control determination states otherwise.',
    capture: {
      id: 'fixture-0003',
      capturedAt: '2026-10-04T14:40:02Z',
      capturedAtLocal: '2026-10-04T09:40:02-05:00',
      region: null,
      scrollX: 0,
      scrollY: 2400,
      cssSelector: 'section#release > p:nth-of-type(3)',
    },
    user: { note: 'Verbatim — quote this one exactly.', tags: ['policy', 'export'] },
  },
];

async function main() {
  await rm(TARGET, { recursive: true, force: true });
  await mkdir(join(TARGET, 'snips'), { recursive: true });

  const records = [];
  const pngs = [];

  for (const [index, spec] of SNIPS.entries()) {
    const seq = index + 1;

    let image = null;
    if (spec.image) {
      const bytes = solidPng(spec.image.width, spec.image.height, spec.image.rgb);
      image = {
        sha256: createHash('sha256').update(bytes).digest('hex'),
        width: spec.image.width,
        height: spec.image.height,
      };
      pngs.push({ seq, bytes });
    }

    const record = await buildRecord({
      seq,
      kind: spec.kind,
      page: spec.page,
      extractedText: spec.text,
      image,
      capture: { ...CAPTURE_BASE, ...spec.capture },
      user: spec.user,
    });
    records.push(record);
  }

  // PNG paths come from the records, so a change to the filename scheme moves the images too.
  for (const { seq, bytes } of pngs) {
    const record = records.find((r) => r.seq === seq);
    await writeFile(join(TARGET, record.files.image), bytes);
  }

  const descriptor = await buildDescriptor(
    {
      id: 'fixture-collection-0001',
      title: 'SnipCite Fixture Bundle',
      createdAt: '2026-10-04T14:20:00Z',
      updatedAt: '2026-10-04T14:40:02Z',
    },
    records
  );

  for (const { path, text } of allTextFiles(descriptor, records)) {
    await writeFile(join(TARGET, path), text, 'utf8');
  }

  console.log(`wrote ${records.length} snips to ${TARGET}`);
  console.log(`bundleHash ${descriptor.bundleHash}`);
  for (const r of records) {
    console.log(`  ${r.citationKey}  ${r.content.kind.padEnd(8)} contentHash ${r.contentHash}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
