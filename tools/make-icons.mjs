#!/usr/bin/env node
/**
 * Generate the toolbar icons.
 *
 * Four corner crop marks inside a rounded square: the universal snip symbol, and the only motif
 * that still reads as one specific thing at 16 pixels. The square uses the accent blue from the
 * Human-Factors-Engineering tokens rather than an arbitrary color.
 *
 * Supersampled 4x and box-filtered down, which is what keeps the rounded corners and the thin
 * marks from looking ragged at small sizes.
 *
 * Usage: node tools/make-icons.mjs
 */

import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { rgbaPng } from './png.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'src', 'icons');
const SIZES = [16, 32, 48, 128];

// --border-accent / blue-500 from design-tokens/colors.css, and zinc-50 for the marks.
const ACCENT = [59, 130, 246];
const MARK = [250, 250, 250];

const SS = 4; // supersampling factor

/**
 * The icon as a continuous function of position, in a 0..1 square. Sampling it at 4x and
 * averaging is what produces the antialiasing.
 *
 * @returns {[number, number, number, number]}
 */
function sample(u, v) {
  // Rounded square covering most of the canvas, leaving a little breathing room.
  const inset = 0.055;
  const radius = 0.22;
  if (!insideRoundedRect(u, v, inset, 1 - inset, inset, 1 - inset, radius)) {
    return [0, 0, 0, 0];
  }

  // Four L-shaped crop marks, inset from the square's edge.
  const pad = 0.235;
  const armLength = 0.2;
  const armWidth = 0.075;

  const nearLeft = u >= pad && u <= pad + armLength;
  const nearRight = u >= 1 - pad - armLength && u <= 1 - pad;
  const nearTop = v >= pad && v <= pad + armLength;
  const nearBottom = v >= 1 - pad - armLength && v <= 1 - pad;

  const onLeftEdge = u >= pad && u <= pad + armWidth;
  const onRightEdge = u >= 1 - pad - armWidth && u <= 1 - pad;
  const onTopEdge = v >= pad && v <= pad + armWidth;
  const onBottomEdge = v >= 1 - pad - armWidth && v <= 1 - pad;

  const corner =
    (nearTop && onLeftEdge) || (nearLeft && onTopEdge) ||       // top-left
    (nearTop && onRightEdge) || (nearRight && onTopEdge) ||     // top-right
    (nearBottom && onLeftEdge) || (nearLeft && onBottomEdge) || // bottom-left
    (nearBottom && onRightEdge) || (nearRight && onBottomEdge); // bottom-right

  return corner ? [...MARK, 255] : [...ACCENT, 255];
}

function insideRoundedRect(x, y, x0, x1, y0, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;

  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= r * r;
}

async function main() {
  await mkdir(OUT, { recursive: true });

  for (const size of SIZES) {
    const png = rgbaPng(size, size, (px, py) => {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const u = (px + (sx + 0.5) / SS) / size;
          const v = (py + (sy + 0.5) / SS) / size;
          const [sr, sg, sb, sa] = sample(u, v);
          // Premultiply so a transparent sample does not drag the color toward black.
          r += sr * sa;
          g += sg * sa;
          b += sb * sa;
          a += sa;
        }
      }

      if (a === 0) return [0, 0, 0, 0];
      return [Math.round(r / a), Math.round(g / a), Math.round(b / a), Math.round(a / (SS * SS))];
    });

    await writeFile(join(OUT, `icon-${size}.png`), png);
    console.log(`icons/icon-${size}.png  ${png.length} bytes`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
