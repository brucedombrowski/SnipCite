/**
 * Citation rendering.
 *
 * The fixture bundle exercises three entries. This covers the cases it does not: author counts at
 * every boundary, missing fields, redundant names, and punctuation that would otherwise collide.
 *
 * Expected strings are written out in full rather than matched by pattern, so a change to any
 * style is visible in the diff as the sentence a reader would actually see.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { renderCitations, renderMla9, renderApa7, renderChicagoNB } from '../src/lib/citation.js';
import { toCslDate, parseDateParts } from '../src/lib/dates.js';

const d = (s) => toCslDate(parseDateParts(s)) || undefined;
const ACCESSED = d('2026-10-04');

/** A complete entry; individual tests override just the field under test. */
const base = {
  type: 'webpage',
  title: 'Flight Planning Integration Panel',
  'container-title': 'Example Space Agency',
  author: [{ family: 'Rivera', given: 'Dana' }],
  issued: d('2026-03-11'),
  accessed: ACCESSED,
  URL: 'https://example.test/ops/flight-planning',
};

const with_ = (overrides) => ({ ...base, ...overrides });

test('a complete entry renders correctly in all three styles', () => {
  const r = renderCitations(base);
  assert.equal(
    r.mla9,
    'Rivera, Dana. "Flight Planning Integration Panel." Example Space Agency, 11 Mar. 2026, example.test/ops/flight-planning. Accessed 4 Oct. 2026.'
  );
  assert.equal(
    r.apa7,
    'Rivera, D. (2026, March 11). Flight Planning Integration Panel. Example Space Agency. https://example.test/ops/flight-planning'
  );
  assert.equal(
    r.chicagoNB,
    'Rivera, Dana. "Flight Planning Integration Panel." Example Space Agency. March 11, 2026. https://example.test/ops/flight-planning.'
  );
});

test('MLA drops the URL scheme; APA and Chicago keep it', () => {
  const r = renderCitations(base);
  assert.ok(!r.mla9.includes('https://'), 'MLA 9 omits the scheme');
  assert.ok(r.apa7.includes('https://example.test'));
  assert.ok(r.chicagoNB.includes('https://example.test'));
});

test('two authors join with a conjunction, only the first inverted', () => {
  const two = with_({ author: [{ family: 'Rivera', given: 'Dana' }, { family: 'Okafor', given: 'Ngozi' }] });
  assert.ok(renderMla9(two).startsWith('Rivera, Dana, and Ngozi Okafor. '));
  assert.ok(renderApa7(two).startsWith('Rivera, D., & Okafor, N. '));
  assert.ok(renderChicagoNB(two).startsWith('Rivera, Dana, and Ngozi Okafor. '));
});

test('MLA switches to et al. at three authors', () => {
  const names = (n) => Array.from({ length: n }, (_, i) => ({ family: `F${i + 1}`, given: `G${i + 1}` }));
  assert.ok(renderMla9(with_({ author: names(2) })).startsWith('F1, G1, and G2 F2.'));
  assert.ok(renderMla9(with_({ author: names(3) })).startsWith('F1, G1, et al.'));
  assert.ok(renderMla9(with_({ author: names(30) })).startsWith('F1, G1, et al.'));
});

test('APA lists up to twenty authors, then elides to the last', () => {
  const names = (n) => Array.from({ length: n }, (_, i) => ({ family: `F${i + 1}`, given: `G${i + 1}` }));

  const twenty = renderApa7(with_({ author: names(20) }));
  assert.ok(twenty.includes('F19, G., & F20, G.'), 'twenty are all listed');
  assert.ok(!twenty.includes('...'));

  const twentyOne = renderApa7(with_({ author: names(21) }));
  assert.ok(twentyOne.includes('F19, G., ... F21, G.'), 'nineteen, ellipsis, then the last');
  assert.ok(!twentyOne.includes('F20, G.'), 'the twentieth is the one elided');
});

test('Chicago lists up to ten authors, then names seven and abbreviates', () => {
  const names = (n) => Array.from({ length: n }, (_, i) => ({ family: `F${i + 1}`, given: `G${i + 1}` }));

  const ten = renderChicagoNB(with_({ author: names(10) }));
  assert.ok(ten.includes('and G10 F10.'), 'all ten listed with a conjunction');

  const eleven = renderChicagoNB(with_({ author: names(11) }));
  assert.ok(eleven.includes('G7 F7, et al.'), 'seven then et al.');
  assert.ok(!eleven.includes('and G7'), 'et al. replaces the conjunction rather than following it');
  assert.ok(!eleven.includes('F8'));
});

test('with no author the title takes the lead position', () => {
  const anon = with_({ author: [] });
  assert.ok(renderMla9(anon).startsWith('"Flight Planning Integration Panel."'));
  assert.ok(renderChicagoNB(anon).startsWith('"Flight Planning Integration Panel."'));
  // APA moves the title ahead of the date rather than leaving a gap where an author would be.
  assert.ok(renderApa7(anon).startsWith('Flight Planning Integration Panel. (2026, March 11).'));
  for (const text of Object.values(renderCitations(anon))) {
    assert.ok(!/anon|n\.a\.|unknown/i.test(text), 'no placeholder author is invented');
  }
});

test('with no date APA says n.d. and adds a retrieval date; Chicago adds an access date', () => {
  const undated = with_({ issued: undefined });
  assert.ok(renderApa7(undated).includes('(n.d.).'));
  assert.ok(renderApa7(undated).includes('Retrieved October 4, 2026, from https://'));
  assert.ok(renderChicagoNB(undated).includes('Accessed October 4, 2026.'));
  assert.ok(renderMla9(undated).includes('Accessed 4 Oct. 2026.'));
});

test('APA includes a retrieval date only when there is no publication date', () => {
  assert.ok(!renderApa7(base).includes('Retrieved'), 'APA omits it when a publication date exists');
});

test('Chicago includes an access date only when there is no publication date', () => {
  assert.ok(!renderChicagoNB(base).includes('Accessed'), 'Chicago omits it when a date exists');
});

test('MLA always carries an access date, since that is the point of the record', () => {
  assert.ok(renderMla9(base).includes('Accessed 4 Oct. 2026.'));
});

test('a corporate name is never inverted and never split', () => {
  const corp = with_({ author: [{ literal: 'Boeing Defense, Space & Security' }], 'container-title': 'Example Portal' });
  for (const text of Object.values(renderCitations(corp))) {
    assert.ok(text.includes('Boeing Defense, Space & Security'), text);
  }
});

test('a site name that merely repeats a corporate author is dropped', () => {
  const same = with_({ author: [{ literal: 'NASA' }], 'container-title': 'NASA', publisher: '' });
  assert.equal(
    renderMla9(same),
    'NASA. "Flight Planning Integration Panel." 11 Mar. 2026, example.test/ops/flight-planning. Accessed 4 Oct. 2026.'
  );
  assert.equal((renderMla9(same).match(/NASA/g) || []).length, 1, 'NASA appears once, not twice');
  assert.equal((renderChicagoNB(same).match(/NASA/g) || []).length, 1);
  assert.equal((renderApa7(same).match(/NASA/g) || []).length, 1);
});

test('a site name that differs from the author is kept', () => {
  const differs = with_({ author: [{ literal: 'NASA' }], 'container-title': 'NASA Software Catalog' });
  assert.ok(renderMla9(differs).includes('NASA Software Catalog'));
});

test('a publisher repeating the site name or the author is dropped', () => {
  assert.ok(!renderMla9(with_({ publisher: 'Example Space Agency' })).includes('Example Space Agency, Example'));
  assert.ok(renderMla9(with_({ publisher: 'A Different Press' })).includes('A Different Press'));
});

test('double quotes inside a title drop to single quotes so the title stays legible', () => {
  const quoted = with_({ title: 'Interface Control, Revision C — "As Flown"' });
  assert.ok(renderMla9(quoted).startsWith('Rivera, Dana. "Interface Control, Revision C — \'As Flown\'."'));
  assert.ok(renderChicagoNB(quoted).includes('\'As Flown\'."'));
  // APA does not quote titles, so it has no collision to resolve and keeps the original.
  assert.ok(renderApa7(quoted).includes('"As Flown"'));
});

test('terminal punctuation is never doubled', () => {
  const question = with_({ title: 'What Is a PIRN?' });
  assert.ok(renderMla9(question).includes('"What Is a PIRN?" Example'), 'no period after the question mark');
  assert.ok(!renderMla9(question).includes('?."'));

  const abbreviated = with_({ author: [{ literal: 'Example Standards Office, Inc.' }] });
  assert.ok(!renderMla9(abbreviated).includes('Inc..'), 'an author ending in a period gets no second one');
});

test('a title case preserves the page\'s own capitalization', () => {
  // Sentence-casing would mangle NASA, ISS, and every other acronym this tool is pointed at.
  const acronyms = with_({ title: 'NASA and ISS Payload PIRN Handling' });
  assert.ok(renderApa7(acronyms).includes('NASA and ISS Payload PIRN Handling'));
});

test('an empty object renders empty rather than throwing', () => {
  const r = renderCitations({});
  for (const text of Object.values(r)) assert.equal(typeof text, 'string');
  assert.equal(renderCitations(null).mla9, '');
  assert.equal(renderCitations(undefined).apa7, '');
});

test('whitespace in extracted fields is collapsed, not carried through', () => {
  const messy = with_({ title: '  Spaced   Out   Title  ', 'container-title': ' Site ' });
  assert.ok(renderMla9(messy).includes('"Spaced Out Title." Site,'));
});

test('a string author is read as Family, Given or split on the last space', () => {
  assert.ok(renderMla9(with_({ author: ['Rivera, Dana'] })).startsWith('Rivera, Dana.'));
  assert.ok(renderMla9(with_({ author: ['Dana Rivera'] })).startsWith('Rivera, Dana.'));
  // A single word is an organization, not a surname.
  assert.ok(renderMla9(with_({ author: ['NASA'], 'container-title': 'Elsewhere' })).startsWith('NASA.'));
});
