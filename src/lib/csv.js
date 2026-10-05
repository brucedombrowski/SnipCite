/**
 * RFC 4180 CSV writer and reader.
 *
 * A manifest row carries page titles and extracted text written by other people, which means it
 * routinely contains commas, double quotes, and newlines. Getting the quoting wrong shifts every
 * column after the offending cell, and the failure is silent — the file still opens, it is just
 * wrong. So this is a real implementation rather than a join on commas.
 *
 * Choices worth knowing about:
 *   - CRLF line terminators, as RFC 4180 specifies and as Excel expects.
 *   - A UTF-8 BOM by default, because without one Excel on Windows guesses the local code page
 *     and mangles every non-ASCII character. `parseCsv` strips it on the way back in.
 *   - Embedded newlines inside quoted fields are preserved, not flattened. The data is the data.
 *
 * Pure. No Chrome APIs, no DOM — tools/verify-bundle.mjs parses with the same code that wrote.
 */

const BOM = '﻿';

/**
 * @typedef {{key: string, header: string, get?: (row: any) => unknown}} Column
 */

/**
 * Serialize rows to CSV.
 * @param {object[]} rows
 * @param {Column[]} columns ordered; `get` overrides a plain `key` lookup
 * @param {{bom?: boolean}} [options]
 * @returns {string}
 */
export function toCsv(rows, columns, options = {}) {
  const { bom = true } = options;
  const lines = [columns.map((c) => quoteField(c.header)).join(',')];

  for (const row of rows) {
    const cells = columns.map((c) => {
      const value = c.get ? c.get(row) : row[c.key];
      return quoteField(stringify(value));
    });
    lines.push(cells.join(','));
  }

  return (bom ? BOM : '') + lines.join('\r\n') + '\r\n';
}

/**
 * Render one value as CSV text.
 *
 * Arrays become semicolon-joined, because a comma-joined list inside a CSV cell is technically
 * fine but miserable to read in a spreadsheet and impossible to eyeball for correctness.
 * `null` and `undefined` both become an empty cell: CSV has no way to tell them apart, which is
 * exactly why manifest.json and not manifest.csv is the authoritative record.
 */
function stringify(value) {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(stringify).filter(Boolean).join('; ');
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * Quote a field if it could otherwise be misread.
 *
 * Leading and trailing spaces are preserved by quoting them; RFC 4180 says whitespace is part of
 * the field, but plenty of readers trim unquoted fields, so quoting is the only way to be sure.
 * A field beginning with `=`, `+`, `-`, or `@` is also quoted — Excel treats those as formulas,
 * and a captured page title should never be executed.
 */
function quoteField(text) {
  const needsQuote =
    /[",\r\n]/.test(text) || /^\s|\s$/.test(text) || /^[=+\-@\t]/.test(text);
  return needsQuote ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Parse CSV text into rows of string arrays.
 *
 * Accepts CRLF, LF, or CR line endings and an optional BOM. Rejects nothing — a malformed file
 * is parsed as literally as possible so the verifier can report a concrete mismatch rather than
 * an exception.
 *
 * @param {string} text
 * @returns {string[][]}
 */
export function parseCsv(text) {
  let s = text.startsWith(BOM) ? text.slice(1) : text;
  s = s.replace(/\r\n?/g, '\n');

  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let i = 0;

  while (i < s.length) {
    const ch = s[i];

    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"' && field === '') {
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      i += 1;
      continue;
    }
    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }

  // A trailing newline leaves nothing pending; anything else is a final unterminated row.
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

/**
 * Parse CSV into objects keyed by its header row.
 * @param {string} text
 * @returns {Record<string, string>[]}
 */
export function parseCsvObjects(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const [headers, ...body] = rows;
  return body.map((cells) => {
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = cells[idx] ?? '';
    });
    return obj;
  });
}
