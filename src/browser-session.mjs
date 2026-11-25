import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pipeline } from 'node:stream/promises';

const receivers = new WeakMap();

// The external Chrome runs on this host. Let Chrome read the actual file
// instead of sending a second copy through Playwright's remote upload channel.
export async function selectWalkerLocalFile(page, selector, file) {
  if (!receivers.has(page)) return page.locator(selector).setInputFiles(file);
  const session = await page.context().newCDPSession(page);
  try {
    const { root } = await session.send('DOM.getDocument');
    const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    await session.send('DOM.setFileInputFiles', { nodeId, files: [resolve(file)] });
  } finally {
    await session.detach();
  }
}

export function waitForWalkerDownload(page, { timeout = 120000 } = {}) {
  const receive = receivers.get(page);
  return receive ? receive(timeout) : page.waitForEvent('download', { timeout });
}

// An externally owned Chrome window retains its user's Downloads preference.
// Capture only this test tab's Blob links and stream their original bytes to
// the worktree. The normal launched-browser path uses Playwright downloads.
async function attachReceiver(page, folder) {
  const token = '/' + randomUUID();
  const tempFiles = [];
  let pending;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== token || !pending || req.method !== 'POST' || req.headers.origin !== new URL(page.url()).origin) {
      res.writeHead(403).end();
      return;
    }
    const download = pending;
    pending = undefined;
    const file = resolve(folder, randomUUID());
    tempFiles.push(file);
    try {
      await pipeline(req, createWriteStream(file, { flags: 'wx' }));
      res.writeHead(200, { 'Access-Control-Allow-Origin': req.headers.origin }).end();
      download.resolve({
        path: async () => file,
        suggestedFilename: () => url.searchParams.get('name'),
        saveAs: target => copyFile(file, target),
      });
    } catch (error) {
      download.reject(error);
      res.destroy();
    } finally {
      clearTimeout(download.timer);
    }
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  await page.addInitScript(endpoint => {
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (...args) {
      if (!this.download || this.protocol !== 'blob:') return click.apply(this, args);
      const url = endpoint + '?name=' + encodeURIComponent(this.download);
      // A safelisted content type allows this loopback POST without preflight.
      fetch(this.href).then(r => r.blob()).then(body => fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'text/plain' }, body,
      })).then(response => {
        if (!response.ok) throw new Error('Export receiver returned ' + response.status);
      }).catch(error => console.error(error.message));
    };
  }, 'http://127.0.0.1:' + server.address().port + token);
  receivers.set(page, timeout => new Promise((resolve, reject) => {
    if (pending) throw new Error('This tab is already waiting for a download');
    const timer = setTimeout(() => {
      pending = undefined;
      reject(new Error('Timed out receiving the tab export'));
    }, timeout);
    pending = { resolve, reject, timer };
  }));
  return async () => {
    receivers.delete(page);
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Download tab closed'));
    }
    server.closeAllConnections();
    await new Promise(ok => server.close(ok));
    await Promise.all(tempFiles.map(file => rm(file, { force: true })));
  };
}

// The local SDK verifies the new tab belongs to the shared test window.
export function sharedTestTabModule() {
  const configured = process.env.SPLATFORGE_TEST_TAB_MODULE || process.env.WORLD_WALKER_TEST_TAB_MODULE;
  if (configured) return configured;
  const local = resolve(homedir(), 'Projects/ciw-sdk/scripts/test-browser.mjs');
  return existsSync(local) ? local : null;
}

export async function openWalkerTestPage(chromium, launchOptions, contextOptions, module = sharedTestTabModule()) {
  if (!module) {
    const browser = await chromium.launch(launchOptions);
    try {
      const context = await browser.newContext(contextOptions);
      const page = await context.newPage();
      return { browser, page, download: options => waitForWalkerDownload(page, options), close: () => browser.close() };
    } catch (error) {
      await browser.close();
      throw error;
    }
  }
  const { openTestTab } = await import(pathToFileURL(resolve(module)).href);
  const tab = await openTestTab({ keepRendering: true });
  const { page } = tab;
  let releaseReceiver;
  async function close() {
    try { await releaseReceiver?.(); }
    finally { await tab.close(); }
  }
  try {
    const folder = resolve(process.env.SPLATFORGE_TEST_ARTIFACTS ?? process.env.WORLD_WALKER_TEST_ARTIFACTS ?? 'artifacts/browser');
    await mkdir(folder, { recursive: true });
    releaseReceiver = await attachReceiver(page, folder);
    await page.setViewportSize(contextOptions.viewport);
    const session = await page.context().newCDPSession(page);
    await session.send('Emulation.setDeviceMetricsOverride', {
      ...contextOptions.viewport, deviceScaleFactor: contextOptions.deviceScaleFactor ?? 1, mobile: false,
    });
    return { page, browser: page.context().browser(), download: options => waitForWalkerDownload(page, options), close };
  } catch (error) {
    await close();
    throw error;
  }
}
