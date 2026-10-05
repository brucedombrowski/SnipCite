/**
 * Canonical JSON serialization.
 *
 * Every hash in a SnipCite bundle is computed over the output of this module, so its rules are
 * part of the on-disk format. Changing any of them invalidates every existing bundle and
 * requires a schemaVersion bump. See docs/MANIFEST-SCHEMA.md.
 *
 * The rules, and why each one exists:
 *
 *   1. Object keys are sorted lexicographically by UTF-16 code unit. JavaScript preserves
 *      insertion order, so two records built by different code paths would otherwise serialize
 *      differently despite being identical.
 *   2. No insignificant whitespace. One unambiguous byte sequence per value.
 *   3. Keys whose value is `undefined` are dropped; `null` is preserved. "Absent" and
 *      "explicitly empty" are different facts, and the schema distinguishes them.
 *   4. Line endings inside strings are normalized to LF. The same page captured on Windows and
 *      macOS must hash identically.
 *   5. Strings are Unicode NFC-normalized. Composed and decomposed forms of the same character
 *      look identical on screen but are different bytes; one of them has to win.
 *   6. Non-finite numbers throw rather than becoming `null` the way JSON.stringify would.
 *      Silently hashing a corrupted value is worse than failing loudly.
 *
 * Pure. No Chrome APIs, no DOM — tools/verify-bundle.mjs imports this directly so the verifier
 * and the extension cannot disagree about what a record's bytes are.
 */

/** Normalize a string for hashing: LF line endings, NFC composition. */
export function canonString(s) {
  return s.replace(/\r\n?/g, '\n').normalize('NFC');
}

/**
 * Normalize a block of captured text to its stored form.
 *
 * Beyond LF and NFC this strips trailing whitespace, because trailing blank lines are an artifact
 * of how a page happened to be marked up rather than part of what it said — and because the
 * stored string must correspond exactly to the `.txt` file written beside the PNG. The file is
 * this value plus one final newline; nothing else differs. That correspondence is what lets the
 * verifier check a text file against `content.textSha256`.
 */
export function canonBlockText(s) {
  return canonString(String(s || '')).replace(/[ \t]+$/gm, '').replace(/\s+$/, '');
}

/**
 * Serialize a value to canonical JSON.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalize(value) {
  return serialize(value, new Set());
}

function serialize(value, seen) {
  if (value === null) return 'null';

  switch (typeof value) {
    case 'string':
      return JSON.stringify(canonString(value));

    case 'number':
      if (!Number.isFinite(value)) {
        throw new TypeError(`canonicalize: non-finite number (${value}) cannot be hashed`);
      }
      // -0 and 0 are the same quantity; JSON.stringify already renders both as "0".
      return JSON.stringify(value);

    case 'boolean':
      return value ? 'true' : 'false';

    case 'bigint':
      throw new TypeError('canonicalize: bigint has no canonical JSON form');

    case 'undefined':
      // Reached only for a top-level undefined; object keys are filtered before recursing.
      throw new TypeError('canonicalize: undefined has no canonical JSON form');

    case 'function':
    case 'symbol':
      throw new TypeError(`canonicalize: ${typeof value} cannot be serialized`);
  }

  // Objects and arrays. Cycles would recurse forever, so refuse them explicitly.
  if (seen.has(value)) {
    throw new TypeError('canonicalize: circular reference');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      // Array order is meaningful and is preserved. A hole or an undefined element becomes
      // null, matching JSON.stringify, because an array's length is part of its identity.
      const parts = value.map((v) => (v === undefined ? 'null' : serialize(v, seen)));
      return `[${parts.join(',')}]`;
    }

    if (value instanceof Date) {
      throw new TypeError('canonicalize: pass dates as ISO 8601 strings, not Date objects');
    }

    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();

    const parts = keys.map(
      (k) => `${JSON.stringify(canonString(k))}:${serialize(value[k], seen)}`
    );
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Canonical JSON with indentation, for files a human will read and diff.
 *
 * Keys are sorted exactly as `canonicalize` sorts them, so a pretty file and its hash agree
 * about field order — but the indented form is NEVER what gets hashed. Hash the output of
 * `canonicalize`.
 *
 * @param {unknown} value
 * @param {number} indent spaces per level
 * @returns {string} pretty JSON, newline-terminated
 */
export function canonicalizePretty(value, indent = 2) {
  // Re-parsing the canonical form is the cheapest way to guarantee the pretty output has the
  // same key order and the same normalized strings as the hashed form.
  return `${JSON.stringify(JSON.parse(canonicalize(value)), null, indent)}\n`;
}
