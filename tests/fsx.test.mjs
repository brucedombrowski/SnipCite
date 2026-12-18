/**
 * Folder naming.
 *
 * The rest of fsx.js needs a browser; this part is pure and is the part that can create a folder
 * SnipCite then cannot find again. Windows silently strips trailing dots and spaces, so a name
 * that round-trips on a Mac can split into two folders on a share.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { safeFolderName } from '../src/lib/fsx.js';

test('an ordinary title keeps its spacing and capitalization', () => {
  // Unlike a filename slug: a folder is something a person navigates to.
  assert.equal(safeFolderName('Acme Flight Ops 2026-10'), 'Acme Flight Ops 2026-10');
});

test('characters Windows forbids are replaced', () => {
  assert.equal(safeFolderName('bad/name:with*chars'), 'bad name with chars');
  assert.equal(safeFolderName('a<b>c"d|e?f'), 'a b c d e f');
  assert.equal(safeFolderName('back\\slash'), 'back slash');
});

test('control characters are stripped', () => {
  assert.equal(safeFolderName(`tab${String.fromCharCode(9)}here`), 'tab here');
  assert.equal(safeFolderName(`nul${String.fromCharCode(0)}here`), 'nul here');
  assert.equal(safeFolderName(`del${String.fromCharCode(127)}here`), 'del here');
});

test('trailing dots and spaces are removed', () => {
  // Windows drops them silently, which would make the folder created and the folder looked for
  // two different folders.
  assert.equal(safeFolderName('trailing dots...'), 'trailing dots');
  assert.equal(safeFolderName('trailing space   '), 'trailing space');
  assert.equal(safeFolderName('both. . .'), 'both');
});

test('reserved Windows device names get a suffix', () => {
  for (const reserved of ['CON', 'con', 'PRN', 'AUX', 'NUL', 'COM1', 'LPT9']) {
    assert.equal(safeFolderName(reserved), `${reserved}-snips`, reserved);
  }
  assert.equal(safeFolderName('CONTENT'), 'CONTENT', 'only the exact name is reserved');
});

test('a name that sanitizes to nothing falls back', () => {
  assert.equal(safeFolderName(''), 'Snips');
  assert.equal(safeFolderName('   '), 'Snips');
  assert.equal(safeFolderName('...'), 'Snips');
  assert.equal(safeFolderName('///'), 'Snips');
  assert.equal(safeFolderName(null), 'Snips');
  assert.equal(safeFolderName(undefined), 'Snips');
});

test('length is bounded, leaving room for the filenames inside', () => {
  const long = safeFolderName('x'.repeat(400));
  assert.ok(long.length <= 120, long.length);
  assert.ok(!/[.\s]$/.test(long), 'truncation must not leave a trailing dot or space');
});

test('the same title always produces the same folder', () => {
  const title = 'Q3 "as flown" review: vendor/portal';
  assert.equal(safeFolderName(title), safeFolderName(title));
});
