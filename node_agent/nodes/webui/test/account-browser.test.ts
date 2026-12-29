// The cloud account card is a panel: it reaches the front door's account JSON routes through the
// sandbox host, not by touching the shell. This is the browser half of that allowance - the real
// fetch shim, the real MessagePort and the real cookie jar - without needing a cloud stack.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { WebuiNode } from '../src/index.ts';
import { chromePath, openPage, startChrome } from '../tests/browser.mjs';

const chrome = chromePath();

async function until<T>(
  check: () => Promise<T | undefined | false> | T | undefined | false,
  what: string,
): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await check();
    if (value) return value as T;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timeout: ${what}`);
}

test(
  'a cloud introduce panel can reach the account routes through the sandbox host',
  { skip: !chrome, timeout: 40_000 },
  async () => {
    const hits: { method: string; path: string; cookie: string; body: string }[] = [];
    const pageHtml = `<!doctype html><html><head><meta charset="utf-8">
<script src="/webui/events-client.js"></script></head><body>
<button id="logout" type="button">Sign out</button>
<button id="delete" type="button">Delete account</button>
<script type="module">
  const call = async (path, options) => {
    const answer = await fetch(path, { credentials: 'same-origin', ...options });
    return { status: answer.status, body: await answer.json() };
  };
  window.__account = {};
  fetch('/api/connect', { credentials: 'same-origin' }).then((r) => r.json()).then((data) => {
    window.__account.join = data.join_token;
    window.__account.ready = true;
  });
  document.getElementById('logout').addEventListener('click', async () => {
    const me = await call('/api/account', { headers: { accept: 'application/json' } });
    window.__account.logout = await call('/api/logout', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ csrf: me.body.csrf }),
    });
  });
  document.getElementById('delete').addEventListener('click', async () => {
    const me = await call('/api/account', { headers: { accept: 'application/json' } });
    window.__account.deleted = await call('/api/account/delete', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ csrf: me.body.csrf, password: 'pw', confirm: true }),
    });
  });
</script></body></html>`;

    const webui = new WebuiNode({
      async subscribe() {},
      async call({ to, payload }: { to: string; payload: { cap: string } }) {
        if (to === 'introduce' && payload.cap === 'status')
          return { payload: { ok: true, value: { initialized: true } } };
        throw new Error('this test serves the introduce page itself');
      },
    } as never) as any;
    webui.tenantOf = () => 'alice';
    webui.languageOf = async () => 'en';
    webui.panels = async () => [
      { node: 'agent', desc: 'Agent', icon: '' },
      { node: 'introduce', desc: 'Introduce', icon: '' },
    ];
    webui.panel = async (_tenant: string, node: string) =>
      node === 'introduce' ? pageHtml : '<!doctype html><html><body>agent</body></html>';

    const server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost');
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const record = () =>
          hits.push({
            method: req.method ?? '',
            path: url.pathname,
            cookie: req.headers.cookie ?? '',
            body,
          });
        if (url.pathname === '/api/connect' && req.method === 'GET') {
          record();
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({ join_token: 'join-token', bus_address: 'wss://cloud.test/bus' }),
          );
          return;
        }
        if (url.pathname === '/api/account' && req.method === 'GET') {
          record();
          res.writeHead(200, {
            'content-type': 'application/json',
            'set-cookie': 'session=account-cookie; HttpOnly; SameSite=Lax; Path=/',
          });
          res.end(JSON.stringify({ ok: true, email: 'a@b.com', csrf: 'csrf-token' }));
          return;
        }
        if (
          (url.pathname === '/api/logout' || url.pathname === '/api/account/delete') &&
          req.method === 'POST'
        ) {
          record();
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        void webui.onRequest(req, res).catch((error: Error) => {
          res.writeHead(500);
          res.end(error.message);
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    let browser: any;
    let cdp: any;
    try {
      const started = await startChrome(chrome);
      browser = started.chrome;
      cdp = await openPage(started.page.webSocketDebuggerUrl);
      const top = async (expression: string) =>
        (await cdp.send('Runtime.evaluate', { expression, returnByValue: true })).result?.result
          ?.value;
      await cdp.send('Page.navigate', { url: origin + '/' });
      await until(
        () => top('!!document.querySelector("#launcher-grid [data-node=introduce]")'),
        'the shell and its introduce card',
      );
      await top('document.querySelector("#launcher-grid [data-node=introduce]").click()');
      await until(
        () => cdp.inFrame('view', 'window.__account?.ready === true'),
        'the account panel',
      );
      await cdp.inFrame('view', 'document.getElementById("logout").click()');
      await until(() => cdp.inFrame('view', '!!window.__account.logout'), 'the logout answer');
      await cdp.inFrame('view', 'document.getElementById("delete").click()');
      await until(() => cdp.inFrame('view', '!!window.__account.deleted'), 'the delete answer');

      const account = await cdp.inFrame(
        'view',
        'JSON.stringify({ join: window.__account.join, logout: window.__account.logout, deleted: window.__account.deleted })',
      );
      const values = JSON.parse(account);
      assert.equal(values.join, 'join-token');
      assert.deepEqual(values.logout, { status: 200, body: { ok: true } });
      assert.deepEqual(values.deleted, { status: 200, body: { ok: true } });

      const logout = hits.find((hit) => hit.path === '/api/logout');
      const deleted = hits.find((hit) => hit.path === '/api/account/delete');
      assert.ok(logout && deleted, 'both POSTs reached the front door');
      assert.deepEqual(JSON.parse(logout.body), { csrf: 'csrf-token' });
      assert.deepEqual(JSON.parse(deleted.body), {
        csrf: 'csrf-token',
        password: 'pw',
        confirm: true,
      });
      assert.match(logout.cookie, /session=account-cookie/);
      assert.match(deleted.cookie, /session=account-cookie/);
    } finally {
      cdp?.close();
      if (browser) {
        browser.kill('SIGTERM');
        await once(browser, 'exit');
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
