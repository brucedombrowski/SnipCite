/**
 * A minimal Chrome DevTools Protocol client.
 *
 * Node 22 and later expose a global WebSocket, so driving a real browser needs no dependency —
 * which matters here, because the project has sworn off them and the alternative was testing a
 * DOM-heavy content script against a hand-rolled fake DOM that would agree with whatever the code
 * happened to do.
 *
 * Just enough protocol for this: launch, one page target, evaluate, navigate, close.
 *
 * Node only. Never imported by src/.
 */

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The one condition a caller may legitimately treat as a skip. Everything else that stops a
 * browser test from running is a fault that should fail.
 */
export const NO_CHROME = 'No Chrome found';

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  process.env.CHROME_PATH,
].filter(Boolean);

/**
 * Launch headless Chrome and attach to a page target.
 *
 * @param {{args?: string[]}} [options] extra command-line flags, e.g. --load-extension
 * @returns {Promise<{evaluate, navigate, targets, attach, close}>}
 */
export async function launch(options = {}) {
  // Distinguished from a missing browser on purpose. "No Chrome" is a legitimate reason for a
  // caller to skip; an old Node is a misconfiguration, and silently skipping on it would let a
  // CI job report success for tests that never ran — which is how this check came to exist.
  if (typeof WebSocket !== 'function') {
    throw new Error(
      `This needs the global WebSocket, which arrived in Node 22. Running Node ${process.versions.node}.`
    );
  }

  const binary = await findChrome();
  if (!binary) {
    throw new Error(
      `${NO_CHROME}. Looked in:\n  ${CHROME_CANDIDATES.join('\n  ')}\nSet CHROME_PATH to override.`
    );
  }

  const profile = await mkdtemp(join(tmpdir(), 'snipcite-cdp-'));
  const child = spawn(
    binary,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-background-networking',
      '--disable-sync',
      '--window-size=1280,800',
      ...(options.args || []),
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );

  // Chrome prints the DevTools endpoint to stderr once it is listening. There is no other way to
  // learn the port when it was asked to pick one.
  const wsUrl = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('Chrome did not report a DevTools endpoint')), 20000);

    child.stderr.on('data', (chunk) => {
      buffer += chunk;
      const match = /ws:\/\/[^\s]+/.exec(buffer);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited with code ${code}\n${buffer}`));
    });
  });

  const browser = await connect(wsUrl);

  // One page target for the whole run; creating it through the browser connection and then
  // attaching flattened, which keeps every later message on a single socket.
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });

  const send = (method, params) => browser.send(method, params, sessionId);
  await send('Page.enable');
  await send('Runtime.enable');

  // Uncaught exceptions are collected rather than merely counted: "the panel is blank" is a
  // symptom whose cause is almost always one module-level throw that nothing else surfaces.
  const exceptions = [];
  browser.on('Runtime.exceptionThrown', sessionId, (params) => {
    const detail = params.exceptionDetails;
    exceptions.push(detail.exception?.description || detail.text || 'unknown exception');
  });

  return {
    exceptions,

    /**
     * Run a script in every document before any of its own scripts.
     *
     * The only way to install a stub that a page's module scripts will see — by the time
     * `evaluate` could run, the modules have already imported and executed.
     */
    async prelude(source) {
      await send('Page.addScriptToEvaluateOnNewDocument', { source });
    },

    /**
     * Every target Chrome knows about: tabs, extension pages, service workers.
     *
     * An MV3 service worker only appears here once something has woken it, which is why the
     * extension test opens a page that messages it first.
     */
    async targets() {
      const { targetInfos } = await browser.send('Target.getTargets');
      return targetInfos;
    },

    /**
     * Attach to another target and return an evaluator for it, along with anything it throws.
     *
     * Uncaught exceptions are collected rather than merely counted, because "the side panel is
     * blank" is a symptom whose cause is almost always one module-level throw that nothing
     * surfaces.
     */
    async attach(targetId) {
      const attached = await browser.send('Target.attachToTarget', { targetId, flatten: true });
      const session = attached.sessionId;
      const exceptions = [];

      browser.on('Runtime.exceptionThrown', session, (params) => {
        const detail = params.exceptionDetails;
        exceptions.push(detail.exception?.description || detail.text || 'unknown exception');
      });

      await browser.send('Runtime.enable', {}, session);

      return {
        exceptions,
        async evaluate(expression) {
          const result = await browser.send(
            'Runtime.evaluate',
            { expression, awaitPromise: true, returnByValue: true },
            session
          );
          if (result.exceptionDetails) {
            const detail = result.exceptionDetails;
            throw new Error(detail.exception?.description || detail.text || 'unknown error');
          }
          return result.result.value;
        },
      };
    },

    /**
     * Navigate and wait for the load event.
     */
    async navigate(url) {
      const loaded = browser.once('Page.loadEventFired', sessionId);
      await send('Page.navigate', { url });
      await loaded;
    },

    /**
     * Run an expression in the page and return its value.
     *
     * Errors and rejected promises are rethrown with the page's own message, because a silent
     * undefined from a thrown exception is the worst possible result in a test.
     */
    async evaluate(expression) {
      const result = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result.exceptionDetails) {
        const detail = result.exceptionDetails;
        throw new Error(
          `page threw: ${detail.exception?.description || detail.text || 'unknown error'}`
        );
      }
      return result.result.value;
    },

    /**
     * A PNG of the page, base64 encoded.
     *
     * The viewport is overridden first so a side panel can be photographed at the width it is
     * actually used at rather than at the window's.
     */
    async screenshot({ width = 1280, height = 800 } = {}) {
      await send('Emulation.setDeviceMetricsOverride', {
        width, height, deviceScaleFactor: 2, mobile: false,
      });
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      await send('Emulation.clearDeviceMetricsOverride');
      return data;
    },

    /**
     * Resize the viewport, which is also how browser zoom is simulated: zooming changes how many
     * CSS pixels fit on screen, which is what a different width expresses.
     */
    async setViewport({ width, height, deviceScaleFactor = 1 }) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
    },

    async clearViewport() {
      await send('Emulation.clearDeviceMetricsOverride');
    },

    async close() {
      browser.close();
      child.kill();
      await rm(profile, { recursive: true, force: true }).catch(() => {});
    },
  };
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    const waiters = new Map();
    const listeners = new Map();
    let nextId = 1;

    socket.addEventListener('open', () =>
      resolve({
        send(method, params = {}, sessionId) {
          const id = nextId++;
          return new Promise((ok, fail) => {
            pending.set(id, { ok, fail });
            socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
          });
        },
        once(event, sessionId) {
          return new Promise((ok) => {
            const key = `${event}:${sessionId || ''}`;
            waiters.set(key, ok);
          });
        },
        /** Subscribe for the life of the connection, unlike once(). */
        on(event, sessionId, handler) {
          const key = `${event}:${sessionId || ''}`;
          if (!listeners.has(key)) listeners.set(key, []);
          listeners.get(key).push(handler);
        },
        close() {
          socket.close();
        },
      })
    );

    socket.addEventListener('error', () => reject(new Error(`could not connect to ${url}`)));

    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);

      if (message.id && pending.has(message.id)) {
        const { ok, fail } = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) fail(new Error(`${message.error.message} (${message.method || ''})`));
        else ok(message.result);
        return;
      }

      const key = `${message.method}:${message.sessionId || ''}`;
      if (waiters.has(key)) {
        waiters.get(key)();
        waiters.delete(key);
      }
      for (const handler of listeners.get(key) || []) handler(message.params);
    });
  });
}

async function findChrome() {
  const { stat } = await import('node:fs/promises');
  for (const candidate of CHROME_CANDIDATES) {
    try {
      await stat(candidate);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}
