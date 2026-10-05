/**
 * Screenshotting and cropping.
 *
 * Both happen in the service worker. MV3 workers have `createImageBitmap` and `OffscreenCanvas`,
 * so there is no need for an offscreen document just to get a 2D context — one less moving part
 * and one less lifetime to manage.
 *
 * Two things here are easy to get wrong and expensive to get wrong quietly:
 *
 *   Scale. A screenshot comes back in device pixels; a selection rectangle is measured in CSS
 *   pixels. The ratio between them is derived from the image and the viewport it came from
 *   rather than taken from `devicePixelRatio`, because browser zoom, pinch zoom, and a window
 *   straddling two displays of different densities all make that number disagree with reality.
 *   Measuring is right in every one of those cases; trusting is right in most of them, and a
 *   crop that is right in most cases is a crop that silently captures the wrong thing.
 *
 *   Rate. Chrome throttles `captureVisibleTab` to about two calls a second and rejects the rest.
 *   Captures are spaced and retried rather than dropped, so snipping quickly costs time instead
 *   of losing a snip.
 */

/** Chrome's documented ceiling is 2/sec; a little margin avoids tripping it on a fast machine. */
const MIN_CAPTURE_INTERVAL_MS = 550;
const CAPTURE_RETRIES = 4;

let lastCaptureAt = 0;
let captureChain = Promise.resolve();

/**
 * Screenshot the visible area of a window's active tab.
 *
 * Calls are serialized and spaced so that the throttle is never the reason a snip fails.
 *
 * @param {number} windowId
 * @returns {Promise<string>} a PNG data URL
 */
export function captureVisible(windowId) {
  captureChain = captureChain.then(
    () => captureWithBackoff(windowId),
    () => captureWithBackoff(windowId)
  );
  return captureChain;
}

async function captureWithBackoff(windowId) {
  for (let attempt = 0; attempt <= CAPTURE_RETRIES; attempt += 1) {
    const sinceLast = Date.now() - lastCaptureAt;
    if (sinceLast < MIN_CAPTURE_INTERVAL_MS) await sleep(MIN_CAPTURE_INTERVAL_MS - sinceLast);

    try {
      const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'png' });
      lastCaptureAt = Date.now();
      if (!dataUrl) throw new Error('the tab produced no image');
      return dataUrl;
    } catch (err) {
      lastCaptureAt = Date.now();
      const message = String(err && err.message ? err.message : err);

      // Only the rate limit is worth retrying. A page the extension may not capture will never
      // become capturable by waiting, and retrying it just delays a clear error.
      if (!/quota|MAX_CAPTURE/i.test(message) || attempt === CAPTURE_RETRIES) {
        throw new Error(describeCaptureFailure(message));
      }
      await sleep(MIN_CAPTURE_INTERVAL_MS * (attempt + 1));
    }
  }

  throw new Error('the screenshot could not be taken');
}

/**
 * Chrome's capture errors are terse and alarming. Say what actually happened.
 */
function describeCaptureFailure(message) {
  if (/cannot be scripted|chrome:\/\/|extension gallery|Cannot access/i.test(message)) {
    return 'Chrome does not allow screenshots of this page.';
  }
  if (/activeTab|permission/i.test(message)) {
    return 'SnipCite needs a click or a keyboard shortcut on this tab before it can capture it.';
  }
  return `The screenshot failed: ${message}`;
}

/**
 * Decode a screenshot, optionally crop it, and return PNG bytes with their digest.
 *
 * @param {string} dataUrl a PNG data URL from captureVisible
 * @param {{x: number, y: number, width: number, height: number}|null} crop in CSS pixels,
 *   relative to the viewport; null keeps the whole image
 * @param {number} viewportCssWidth `window.innerWidth` at the moment of capture
 * @returns {Promise<{blob: Blob, bytes: Uint8Array, width: number, height: number, sha256: string, scale: number}>}
 */
export async function cropCapture(dataUrl, crop, viewportCssWidth) {
  const source = await createImageBitmap(await (await fetch(dataUrl)).blob());

  try {
    // Measured, not assumed. See the module comment.
    const scale = viewportCssWidth > 0 ? source.width / viewportCssWidth : 1;

    const box = crop
      ? clampToImage(
          {
            x: Math.round(crop.x * scale),
            y: Math.round(crop.y * scale),
            width: Math.round(crop.width * scale),
            height: Math.round(crop.height * scale),
          },
          source
        )
      : { x: 0, y: 0, width: source.width, height: source.height };

    if (box.width < 1 || box.height < 1) {
      throw new Error('the selected region fell outside the captured image');
    }

    const canvas = new OffscreenCanvas(box.width, box.height);
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.drawImage(source, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height);

    const blob = await canvas.convertToBlob({ type: 'image/png' });
    const bytes = new Uint8Array(await blob.arrayBuffer());

    return {
      blob,
      bytes,
      width: box.width,
      height: box.height,
      sha256: await sha256Hex(bytes),
      scale,
    };
  } finally {
    source.close();
  }
}

/**
 * Keep a crop inside the image.
 *
 * A selection can legitimately run past the edge — dragging to the far right of the window, or a
 * fractional device pixel ratio rounding a pixel wide. Clamping yields the part that exists
 * instead of a canvas with a transparent stripe down one side.
 */
function clampToImage(box, image) {
  const x = Math.max(0, Math.min(box.x, image.width));
  const y = Math.max(0, Math.min(box.y, image.height));
  return {
    x,
    y,
    width: Math.max(0, Math.min(box.width, image.width - x)),
    height: Math.max(0, Math.min(box.height, image.height - y)),
  };
}

async function sha256Hex(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let out = '';
  for (const b of digest) out += b.toString(16).padStart(2, '0');
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
