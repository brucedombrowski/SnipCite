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
 * @returns {Promise<{evaluate: Function, navigate: Function, close: Function}>}
 */
export async function launch() {
  const binary = await findChrome();
  if (!binary) {
    throw new Error(
      `No Chrome found. Looked in:\n  ${CHROME_CANDIDATES.join('\n  ')}\nSet CHROME_PATH to override.`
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

  return {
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
