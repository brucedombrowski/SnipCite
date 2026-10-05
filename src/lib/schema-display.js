/**
 * Display helpers shared by the corpus renderers.
 *
 * Separate from schema.js only to keep the import graph acyclic: schema.js builds records and
 * corpus.js renders them, so corpus.js must not reach back into schema.js for formatting.
 *
 * Pure. No Chrome APIs, no DOM.
 */

/** `Dombrowski, Bruce` or `NASA` — the human-readable form of one CSL name. */
export function displayName(name) {
  if (!name) return '';
  if (name.literal) return name.literal;
  return name.given ? `${name.family}, ${name.given}` : name.family || '';
}

/**
 * First 12 hex characters, for reading. Never for comparison — identity is always the full
 * digest, and the short form exists because 64 characters is unreadable in a bullet list.
 */
export function shortHashSafe(hex) {
  return typeof hex === 'string' && hex ? hex.slice(0, 12) : '';
}
