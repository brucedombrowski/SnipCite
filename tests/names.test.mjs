/**
 * Author-name normalization.
 *
 * One implementation, used by both the record builder and the citation renderer. It used to be
 * two, and they disagreed about whether "Dana Rivera" was a person or an organization.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeNames, invertedName, naturalName, displayName } from '../src/lib/names.js';

test('"Family, Given" is read as written', () => {
  assert.deepEqual(normalizeNames(['Rivera, Dana']), [{ family: 'Rivera', given: 'Dana' }]);
  assert.deepEqual(normalizeNames(['Rivera, Dana M.']), [{ family: 'Rivera', given: 'Dana M.' }]);
});

test('a bare name splits on the last space', () => {
  assert.deepEqual(normalizeNames(['Dana Rivera']), [{ family: 'Rivera', given: 'Dana' }]);
  assert.deepEqual(normalizeNames(['Dana M. Rivera']), [{ family: 'Rivera', given: 'Dana M.' }]);
});

test('a single word is an organization, not a surname', () => {
  assert.deepEqual(normalizeNames(['NASA']), [{ literal: 'NASA' }]);
});

test('a CSL object passes through, literals included', () => {
  assert.deepEqual(normalizeNames([{ literal: 'Boeing Defense, Space & Security' }]),
    [{ literal: 'Boeing Defense, Space & Security' }]);
  assert.deepEqual(normalizeNames([{ family: 'Okafor', given: 'Ngozi' }]),
    [{ family: 'Okafor', given: 'Ngozi' }]);
  assert.deepEqual(normalizeNames([{ family: 'Okafor' }]), [{ family: 'Okafor' }]);
  // A given name with no family is not a surname; keep it whole rather than guess.
  assert.deepEqual(normalizeNames([{ given: 'Prince' }]), [{ literal: 'Prince' }]);
});

test('empties are discarded rather than becoming blank authors', () => {
  assert.deepEqual(normalizeNames(['', '   ', null, undefined, {}, { family: '' }]), []);
  assert.deepEqual(normalizeNames(null), []);
  assert.deepEqual(normalizeNames(undefined), []);
  assert.deepEqual(normalizeNames([]), []);
});

test('a bare value is accepted as well as an array', () => {
  assert.deepEqual(normalizeNames('Dana Rivera'), [{ family: 'Rivera', given: 'Dana' }]);
});

test('whitespace is collapsed', () => {
  assert.deepEqual(normalizeNames(['  Dana   Rivera  ']), [{ family: 'Rivera', given: 'Dana' }]);
});

test('display forms', () => {
  const person = { family: 'Rivera', given: 'Dana' };
  assert.equal(invertedName(person), 'Rivera, Dana');
  assert.equal(naturalName(person), 'Dana Rivera');
  assert.equal(displayName(person), 'Rivera, Dana');

  const org = { literal: 'NASA' };
  assert.equal(invertedName(org), 'NASA', 'an organization is never inverted');
  assert.equal(naturalName(org), 'NASA');

  assert.equal(invertedName({ family: 'Okafor' }), 'Okafor');
  assert.equal(invertedName(null), '');
  assert.equal(naturalName(null), '');
});
