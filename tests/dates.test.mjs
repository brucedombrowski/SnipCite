/**
 * Date parsing and style formatting.
 *
 * Dates arrive from the wild and the rule that matters most is the negative one: anything
 * unparseable must yield null rather than a guess, because a fabricated publication date is a
 * hallucination laundered into a citation.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  parseDateParts, toCslDate, fromCslDate,
  formatIso, formatMla, formatApa, formatChicago,
} from '../src/lib/dates.js';

test('ISO 8601 and its relatives parse to the precision the source gave', () => {
  assert.deepEqual(parseDateParts('2026-03-11'), [2026, 3, 11]);
  assert.deepEqual(parseDateParts('2026-03-11T14:22:09Z'), [2026, 3, 11]);
  assert.deepEqual(parseDateParts('2026-03-11T14:22:09.123+05:30'), [2026, 3, 11]);
  assert.deepEqual(parseDateParts('2026/03/11'), [2026, 3, 11]);
  assert.deepEqual(parseDateParts('2026-03'), [2026, 3]);
  assert.deepEqual(parseDateParts('2026'), [2026]);
});

test('prose dates parse in both orders', () => {
  assert.deepEqual(parseDateParts('March 11, 2026'), [2026, 3, 11]);
  assert.deepEqual(parseDateParts('Mar. 11 2026'), [2026, 3, 11]);
  assert.deepEqual(parseDateParts('11 March 2026'), [2026, 3, 11]);
  assert.deepEqual(parseDateParts('11 Mar. 2026'), [2026, 3, 11]);
  assert.deepEqual(parseDateParts('1st September 2026'), [2026, 9, 1]);
  assert.deepEqual(parseDateParts('Sept 2026'), [2026, 9]);
  assert.deepEqual(parseDateParts('March 2026'), [2026, 3]);
});

test('numeric dates are read US-first, and unambiguously when they can be', () => {
  assert.deepEqual(parseDateParts('3/11/2026'), [2026, 3, 11]);
  // 25 cannot be a month, so this reading is not a guess.
  assert.deepEqual(parseDateParts('25/03/2026'), [2026, 3, 25]);
  // Neither field can be a month: refuse rather than pick one.
  assert.equal(parseDateParts('25/30/2026'), null);
});

test('nothing unparseable is ever guessed at', () => {
  for (const input of ['n.d.', '', '   ', '3 hours ago', 'last Tuesday', 'undated', '20260311', 'Smarch 2026']) {
    assert.equal(parseDateParts(input), null, `${JSON.stringify(input)} should not parse`);
  }
  assert.equal(parseDateParts(null), null);
  assert.equal(parseDateParts(undefined), null);
  assert.equal(parseDateParts(20260311), null, 'a number is not a date string');
});

test('an impossible date degrades to the part that is possible', () => {
  // Better to keep the month than to throw the whole date away or to invent a valid day.
  assert.deepEqual(parseDateParts('2026-02-30'), [2026, 2]);
  assert.deepEqual(parseDateParts('2026-13-01'), [2026]);
  assert.deepEqual(parseDateParts('2026-00-01'), [2026]);
});

test('leap years are respected', () => {
  assert.deepEqual(parseDateParts('2024-02-29'), [2024, 2, 29]);
  assert.deepEqual(parseDateParts('2026-02-29'), [2026, 2], '2026 is not a leap year');
  assert.deepEqual(parseDateParts('2000-02-29'), [2000, 2, 29], '2000 is a leap year');
  assert.deepEqual(parseDateParts('1900-02-29'), [1900, 2], '1900 is not');
});

test('implausible years are refused', () => {
  // A "year" outside this range on a web page is a page number, a port, or a stray integer.
  assert.equal(parseDateParts('1066-10-14'), null);
  assert.equal(parseDateParts('9999-01-01'), null);
  assert.deepEqual(parseDateParts('1995-06-01'), [1995, 6, 1]);
});

test('CSL date objects round-trip', () => {
  assert.deepEqual(toCslDate([2026, 3, 11]), { 'date-parts': [[2026, 3, 11]] });
  assert.equal(toCslDate(null), null);
  assert.equal(toCslDate([]), null);
  assert.deepEqual(fromCslDate({ 'date-parts': [[2026, 3]] }), [2026, 3]);
  assert.equal(fromCslDate(null), null);
  assert.equal(fromCslDate({}), null);
  assert.equal(fromCslDate({ 'date-parts': [] }), null);
});

test('ISO formatting keeps partial dates partial', () => {
  assert.equal(formatIso([2026, 3, 11]), '2026-03-11');
  assert.equal(formatIso([2026, 3]), '2026-03');
  assert.equal(formatIso([2026]), '2026');
  assert.equal(formatIso(null), '');
});

test('MLA abbreviates months longer than four letters, and only those', () => {
  assert.equal(formatMla([2026, 1, 5]), '5 Jan. 2026');
  assert.equal(formatMla([2026, 5, 5]), '5 May 2026');
  assert.equal(formatMla([2026, 6, 5]), '5 June 2026');
  assert.equal(formatMla([2026, 7, 5]), '5 July 2026');
  assert.equal(formatMla([2026, 9, 5]), '5 Sept. 2026', 'Sept., not Sep.');
  assert.equal(formatMla([2026, 3]), 'Mar. 2026');
  assert.equal(formatMla([2026]), '2026');
});

test('APA and Chicago spell months in full', () => {
  assert.equal(formatApa([2026, 3, 11]), '2026, March 11');
  assert.equal(formatApa([2026, 3]), '2026, March');
  assert.equal(formatApa([2026]), '2026');
  assert.equal(formatChicago([2026, 3, 11]), 'March 11, 2026');
  assert.equal(formatChicago([2026, 3]), 'March 2026');
  assert.equal(formatChicago([2026]), '2026');
});

test('every month renders in every style', () => {
  for (let month = 1; month <= 12; month += 1) {
    for (const format of [formatMla, formatApa, formatChicago]) {
      const rendered = format([2026, month, 15]);
      assert.ok(rendered && !rendered.includes('undefined'), `month ${month}: ${rendered}`);
    }
  }
});
