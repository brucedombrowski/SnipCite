/**
 * SHA-256 helpers.
 *
 * Uses Web Crypto, which is available identically in an MV3 service worker, an extension page,
 * and Node 18+ — so the extension and tools/verify-bundle.mjs hash the same way with no
 * platform branch.
 *
 * Pure. No Chrome APIs, no DOM.
 */

import { canonicalize, canonString } from './canon.js';

const encoder = new TextEncoder();

/**
 * @param {ArrayBuffer|Uint8Array|string} input UTF-8 encoded if a string
 * @returns {Promise<string>} lowercase hex digest
 */
export async function sha256Hex(input) {
  const bytes =
    typeof input === 'string'
      ? encoder.encode(input)
      : input instanceof Uint8Array
        ? input
        : new Uint8Array(input);

  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return toHex(new Uint8Array(digest));
}

/**
 * Hash a value through canonical JSON. This is how every record hash is produced.
 * @param {unknown} value
 * @returns {Promise<string>} lowercase hex digest
 */
export async function sha256Canonical(value) {
  return sha256Hex(canonicalize(value));
}

/**
 * Hash a block of text the way extracted text is hashed: normalized line endings and NFC,
 * so the same content captured on different platforms agrees.
 * @param {string} text
 * @returns {Promise<string>}
 */
export async function sha256Text(text) {
  return sha256Hex(canonString(text));
}

/** @param {Uint8Array} bytes */
function toHex(bytes) {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

/**
 * First 12 hex characters, for display. Never for identity or comparison — the panel shows
 * short hashes because a 64-character string is unreadable in a narrow column, but every
 * stored and compared value is the full digest.
 * @param {string} hex
 */
export function shortHash(hex) {
  return typeof hex === 'string' ? hex.slice(0, 12) : '';
}
