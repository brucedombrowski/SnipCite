/**
 * RFC 4180 CSV.
 *
 * Manifest rows carry page titles written by other people, so commas, quotes, and newlines are
 * routine rather than exotic. Quoting them wrong shifts every column after the offending cell and
 * the file still opens — the failure is silent, which is why it gets its own tests.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { toCsv, parseCsv, parseCsvObjects } from '../src/lib/csv.js';

const columns = [
  { key: 'k', header: 'key' },
  { key: 't', header: 'title' },
  { key: 'tags', header: 'tags' },
  { key: 'n', header: 'note' },
];

test('plain values are written unquoted', () => {
  const csv = toCsv([{ k: 'S0001', t: 'Plain', tags: [], n: '' }], columns, { bom: false });
  assert.equal(csv, 'key,title,tags,note\r\nS0001,Plain,,\r\n');
});

test('CRLF line endings and a BOM, for Excel', () => {
  const csv = toCsv([], columns);
  assert.ok(csv.startsWith('﻿'), 'without a BOM Excel guesses the local code page');
  assert.ok(csv.includes('\r\n'));
});

test('commas, quotes, and newlines survive a round trip', () => {
  const rows = [
    { k: 'S0001', t: 'Comma, inside', tags: ['a', 'b'], n: null },
    { k: 'S0002', t: 'He said "quoted"', tags: ['x'], n: 'line1\nline2' },
    { k: 'S0003', t: '  padded  ', tags: [], n: 'tab\there' },
  ];
  const back = parseCsvObjects(toCsv(rows, columns));

  assert.equal(back.length, 3);
  assert.equal(back[0].title, 'Comma, inside');
  assert.equal(back[1].title, 'He said "quoted"');
  assert.equal(back[1].note, 'line1\nline2');
  assert.equal(back[2].title, '  padded  ', 'leading and trailing spaces are preserved');
  assert.equal(back[0].tags, 'a; b', 'arrays join with semicolons, readable in a spreadsheet');
  assert.equal(back[0].note, '', 'null becomes an empty cell');
});

test('a cell that looks like a formula is quoted', () => {
  // Excel would otherwise execute =cmd. A captured page title must never be run.
  for (const dangerous of ['=SUM(A1)', '+1', '-1', '@foo']) {
    const csv = toCsv([{ k: 'x', t: dangerous, tags: [], n: '' }], columns, { bom: false });
    assert.ok(csv.includes(`"${dangerous}"`), `${dangerous} should be quoted`);
    assert.equal(parseCsvObjects(csv)[0].title, dangerous, 'the value itself is unchanged');
  }
});

test('a doubled quote inside a quoted field decodes to one', () => {
  assert.deepEqual(parseCsv('a,"b""c"\r\n'), [['a', 'b"c']]);
});

test('the parser accepts CRLF, LF, and CR alike', () => {
  const expected = [['a', 'b'], ['c', 'd']];
  assert.deepEqual(parseCsv('a,b\r\nc,d'), expected);
  assert.deepEqual(parseCsv('a,b\nc,d'), expected);
  assert.deepEqual(parseCsv('a,b\rc,d'), expected);
});

test('a BOM is stripped on the way back in', () => {
  assert.deepEqual(parseCsv('﻿a,b\r\n'), [['a', 'b']]);
});

test('an unterminated final row is still read', () => {
  // A truncated file should give up what it has rather than nothing.
  assert.deepEqual(parseCsv('a,b\r\nc,d'), [['a', 'b'], ['c', 'd']]);
});

test('empty input yields no rows', () => {
  assert.deepEqual(parseCsv(''), []);
  assert.deepEqual(parseCsvObjects(''), []);
});

test('a column may compute its value', () => {
  const csv = toCsv([{ a: 1, b: 2 }], [{ key: 'sum', header: 'sum', get: (r) => r.a + r.b }], { bom: false });
  assert.equal(csv, 'sum\r\n3\r\n');
});

test('an object cell falls back to JSON rather than [object Object]', () => {
  const csv = toCsv([{ k: { nested: true } }], [{ key: 'k', header: 'k' }], { bom: false });
  assert.ok(csv.includes('nested'));
});

test('a short row pads rather than throwing', () => {
  assert.deepEqual(parseCsvObjects('a,b,c\r\n1,2\r\n'), [{ a: '1', b: '2', c: '' }]);
});
