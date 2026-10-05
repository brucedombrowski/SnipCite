/**
 * Author names: one normalizer, shared.
 *
 * This existed twice. `schema.js` split a bare string into family and given names before building
 * the CSL object, while `citation.js` treated the same string as a corporate literal — so
 * `"Dana Rivera"` rendered as `Rivera, Dana.` through the pipeline and `Dana Rivera.` if the
 * renderer was called directly. The pipeline's reading is the correct one, and having two is the
 * kind of drift this project already refuses between the writer and the verifier.
 *
 * Pure. No Chrome APIs, no DOM.
 */

/**
 * @typedef {{family?: string, given?: string, literal?: string}} CslName
 */

/**
 * Coerce whatever an extractor produced into CSL names, discarding empties.
 *
 * A string containing a comma reads as "Family, Given". Anything else splits on the last space,
 * which is right far more often than it is wrong for the names this tool meets and is the
 * convention every citation tool uses. A single word becomes a literal, because `NASA` is an
 * organization and not a surname.
 *
 * @param {unknown} authors a name, an array of names, strings or CSL objects
 * @returns {CslName[]}
 */
export function normalizeNames(authors) {
  if (!authors) return [];
  const list = Array.isArray(authors) ? authors : [authors];
  const out = [];

  for (const raw of list) {
    if (!raw) continue;

    if (typeof raw === 'object') {
      const literal = clean(raw.literal);
      if (literal) {
        out.push({ literal });
        continue;
      }
      const family = clean(raw.family);
      const given = clean(raw.given);
      if (family) out.push(given ? { family, given } : { family });
      else if (given) out.push({ literal: given });
      continue;
    }

    const name = clean(raw);
    if (!name) continue;

    if (name.includes(',')) {
      const [family, ...rest] = name.split(',');
      const fam = clean(family);
      const given = clean(rest.join(','));
      if (fam) out.push(given ? { family: fam, given } : { family: fam });
      continue;
    }

    const words = name.split(' ').filter(Boolean);
    if (words.length < 2) {
      out.push({ literal: name });
      continue;
    }
    out.push({ family: words[words.length - 1], given: words.slice(0, -1).join(' ') });
  }

  return out;
}

/** `Dombrowski, Bruce` — or the literal unchanged, since an organization has no given name. */
export function invertedName(name) {
  if (!name) return '';
  if (name.literal) return name.literal;
  return name.given ? `${name.family}, ${name.given}` : name.family || '';
}

/** `Bruce Dombrowski` */
export function naturalName(name) {
  if (!name) return '';
  if (name.literal) return name.literal;
  return name.given ? `${name.given} ${name.family}` : name.family || '';
}

/**
 * The human-readable form used in manifests and corpus blocks.
 *
 * The same shape as `invertedName`, named separately because callers displaying a list of authors
 * should not have to know that the inverted form is the one that sorts and scans best.
 */
export const displayName = invertedName;

/** Collapse internal whitespace and trim. '' for anything absent or blank. */
function clean(value) {
  if (typeof value !== 'string') return value == null ? '' : String(value).trim();
  return value.replace(/\s+/g, ' ').trim();
}
