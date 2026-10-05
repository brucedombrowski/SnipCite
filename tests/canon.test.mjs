/**
 * Canonical JSON.
 *
 * These rules are part of the on-disk format — every hash in every bundle is computed over this
 * module's output. A change here silently invalidates every bundle ever written, so each rule
 * gets a test that states it outright.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { canonicalize, canonicalizePretty, canonString, canonBlockText } from '../src/lib/canon.js';

test('object key order does not affect the output', () => {
  const a = { b: 1, a: { z: 'x', y: [1, 2, null] }, d: null };
  const b = { d: null, a: { y: [1, 2, null], z: 'x' }, b: 1 };
  assert.equal(canonicalize(a), canonicalize(b));
  assert.equal(canonicalize(a), '{"a":{"y":[1,2,null],"z":"x"},"b":1,"d":null}');
});

test('keys sort by code unit, including non-ASCII', () => {
  assert.equal(canonicalize({ b: 1, A: 2, a: 3, '1': 4, é: 5 }), '{"1":4,"A":2,"a":3,"b":1,"é":5}');
});

test('undefined keys are dropped but null is preserved', () => {
  // "absent" and "explicitly empty" are different facts, and the schema distinguishes them.
  assert.equal(canonicalize({ a: undefined, b: null }), '{"b":null}');
});

test('array order is preserved and holes become null', () => {
  assert.equal(canonicalize([3, 1, 2]), '[3,1,2]');
  assert.equal(canonicalize([1, undefined, 3]), '[1,null,3]');
});

test('line endings are normalized so platforms agree', () => {
  assert.equal(canonicalize('a\r\nb'), canonicalize('a\nb'));
  assert.equal(canonicalize('a\rb'), canonicalize('a\nb'));
});

test('strings are NFC-normalized', () => {
  const composed = 'é';          // é as one code point
  const decomposed = 'é';       // e + combining acute
  assert.notEqual(composed, decomposed);
  assert.equal(canonicalize(composed), canonicalize(decomposed));
});

test('keys are normalized the same way values are', () => {
  assert.equal(canonicalize({ 'é': 1 }), canonicalize({ 'é': 1 }));
});

test('non-finite numbers throw rather than becoming null', () => {
  // JSON.stringify would silently emit null; hashing a corrupted value is worse than failing.
  assert.throws(() => canonicalize({ n: NaN }), /non-finite/);
  assert.throws(() => canonicalize({ n: Infinity }), /non-finite/);
});

test('negative zero and zero serialize identically', () => {
  assert.equal(canonicalize(-0), canonicalize(0));
});

test('circular references are refused', () => {
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalize(cyclic), /circular/);
});

test('values with no canonical JSON form are refused', () => {
  assert.throws(() => canonicalize(undefined), /undefined/);
  assert.throws(() => canonicalize(() => {}), /function/);
  assert.throws(() => canonicalize(Symbol('x')), /symbol/);
  assert.throws(() => canonicalize(1n), /bigint/);
  // A Date would serialize differently depending on how it was constructed.
  assert.throws(() => canonicalize({ at: new Date(0) }), /ISO 8601 strings/);
});

test('the pretty form has the same key order and content as the hashed form', () => {
  const value = { b: 1, a: { z: 'x' } };
  assert.deepEqual(JSON.parse(canonicalizePretty(value)), JSON.parse(canonicalize(value)));
  assert.equal(Object.keys(JSON.parse(canonicalizePretty(value))).join(), 'a,b');
  assert.ok(canonicalizePretty(value).endsWith('\n'), 'files end with a newline');
});

test('canonString normalizes without altering content', () => {
  assert.equal(canonString('one\r\ntwo'), 'one\ntwo');
  assert.equal(canonString('  keeps inner  spaces  '), '  keeps inner  spaces  ');
});

test('canonBlockText strips trailing whitespace so a text file matches its hash', () => {
  // The .txt on disk is this value plus one newline, and nothing else.
  assert.equal(canonBlockText('line one   \r\n\r\nline two\t\r\n\r\n\r\n   '), 'line one\n\nline two');
  assert.equal(canonBlockText(''), '');
  assert.equal(canonBlockText(null), '');
});
