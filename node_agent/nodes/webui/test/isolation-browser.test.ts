import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { WebuiNode } from '../src/index.ts';
import { chromePath, openPage, startChrome } from '../tests/browser.mjs';

async function until(check: () => Promise<any> | any, description: string) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timeout: ${description}`);
}
const chrome = chromePath();

async function fixture() {
  const calls: string[] = [];
  const webui = new WebuiNode({
    async subscribe() {},
    async call({ to, payload }: { to: string; payload: { cap: string } }) {
      const tool = `${to}.${payload.cap}`;
      calls.push(tool);
      if (payload.cap === 'asset') {
        const path = (payload as any).args.path;
        const content =
          path === 'a.js'
            ? `import {b} from './b.js'; export function a(){ return 42; } window.cycle = b();`
            : `import {a} from './a.js'; export function b(){ return a(); }`;
        return {
          payload: {
            ok: true,
            value:
              path === 'binary'
                ? { content: 'AP+A', encoding: 'base64' }
                : { content, type: 'text/javascript' },
          },
        };
      }
      return {
        payload: { ok: true, value: tool === 'introduce.status' ? { initialized: true } : 'pong' },
      };
    },
  } as never) as any;
  webui.tenantOf = (req: any) =>
    req.headers.cookie?.match(/(?:^|;\s*)session=(alice|bob)(?:;|$)/)?.[1] ?? null;
  webui.languageOf = async () => 'en';
  webui.panels = async () =>
    ['agent', 'notes', 'introduce'].map((node) => ({ node, desc: node, icon: '' }));
  webui.panel = async (_tenant: string, node: string) => `<!doctype html><html><head>
  <script src="/webui/events-client.js"></script>
  <script type="module" src="./a.js"></script>
  <script type="module" src="/sdk/i18n-client.js"></script></head><body>${node}
  <script type="module">
    import { subscribe, watchNodes } from '/sdk/browser.js';
    window.previous = localStorage.getItem('draft');
    localStorage.setItem('draft', '${node}-private');
    window.mine = localStorage.getItem('draft');
    window.stamp = Math.random();
    window.probes = {};
    const probe = (name, fn) => { try { window.probes[name] = fn(); } catch (e) { window.probes[name] = e.name; } };
    probe('origin', () => window.origin);
    probe('parentDoc', () => parent.document.body.textContent);
    probe('parentStorage', () => parent.localStorage.getItem('draft'));
    probe('topDoc', () => top.document.title);
    probe('siblingDoc', () => parent.frames[${node === 'agent' ? 1 : 0}].document.body.textContent);
    probe('cookie', () => document.cookie);
    probe('sessionStorage', () => sessionStorage.getItem('draft'));
    probe('indexedDB', () => indexedDB.open('draft'));
    probe('frameElement', () => window.frameElement);
    window.fetches = {};
    for (const path of ['/panels', '/api/account', '/panel/${node === 'agent' ? 'notes' : 'agent'}/ui.css', '/webui/panel-host.js', '/call']) {
      try {
        const r = await fetch(path, path === '/call' ? { method: 'POST', body: JSON.stringify({ tool: '${node}.ping', args: {} }) } : {});
        window.fetches[path] = r.status;
      } catch (e) { window.fetches[path] = e.name; }
    }
    window.binary = [...new Uint8Array(await (await fetch('./binary')).arrayBuffer())];
    window.foreignStatus = (await fetch('/call', {method:'POST',body:JSON.stringify({tool:'other.echo'})})).status;
    window.received = []; window.cross = []; window.denied = 0;
    try { watchNodes(() => {}); } catch { window.denied++; }
    subscribe('${node}', value => window.received.push(value), {onOpen:()=>window.ready=true});
    for (const feed of ['${node === 'agent' ? 'notes:notes' : 'agent:agent'}','system:language','bus:nodes']) {
      const handle=NodeAgentEvents.connect('/events?feed='+feed);
      handle.onmessage=e=>window.cross.push(e.data);
      handle.onerror=()=>window.denied++;
    }
  </script></body></html>`;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/login') {
      res.writeHead(302, {
        'set-cookie': 'session=alice; HttpOnly; SameSite=Lax; Path=/',
        location: '/',
      });
      res.end();
      return;
    }
    if (!webui.tenantOf(req)) {
      res.writeHead(401);
      res.end();
      return;
    }
    void webui.onRequest(req, res).catch((error: Error) => {
      res.writeHead(500);
      res.end(error.message);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    origin: `http://127.0.0.1:${port}`,
    webui,
    calls,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test(
  'sandboxed node panels cannot reach the shell, sibling DOM, browser storage or arbitrary APIs',
  { skip: !chrome, timeout: 40000 },
  async () => {
    const server = await fixture();
    let browser: any, cdp: any;
    try {
      const started = await startChrome(chrome);
      browser = started.chrome;
      cdp = await openPage(started.page.webSocketDebuggerUrl);
      await cdp.send('Page.navigate', { url: server.origin + '/login' });
      await until(
        () => cdp.inFrame('pinned-view', 'window.ready && window.denied === 4'),
        'agent sandbox mounted',
      );
      await cdp.send('Runtime.evaluate', {
        expression: "document.querySelector('.card[data-node=notes]').click()",
      });
      await until(
        () => cdp.inFrame('view', 'window.ready && window.denied === 4'),
        'notes sandbox mounted',
      );
      const agent = await cdp.inFrame(
        'pinned-view',
        '({probes, fetches, mine, foreignStatus, previous, cycle, binary})',
      );
      const notes = await cdp.inFrame(
        'view',
        '({probes, fetches, mine, foreignStatus, previous, cycle, binary})',
      );
      assert.equal(agent.mine, 'agent-private');
      assert.equal(notes.mine, 'notes-private');
      for (const frame of [agent, notes]) {
        assert.equal(frame.cycle, 42);
        assert.deepEqual(frame.binary, [0, 255, 128]);
        assert.equal(frame.foreignStatus, 403);
        assert.equal(frame.previous, null);
        assert.equal(frame.probes.origin, 'null');
        assert.equal(frame.probes.parentDoc, 'SecurityError');
        assert.equal(frame.probes.parentStorage, 'SecurityError');
        assert.equal(frame.probes.topDoc, 'SecurityError');
        assert.equal(frame.probes.siblingDoc, 'SecurityError');
        assert.equal(frame.probes.cookie, 'SecurityError');
        assert.equal(frame.probes.sessionStorage, 'SecurityError');
        assert.equal(frame.probes.indexedDB, 'SecurityError');
        assert.equal(frame.probes.frameElement, null);
        assert.equal(frame.fetches['/panels'], 'TypeError');
        assert.equal(frame.fetches['/api/account'], 'TypeError');
        assert.equal(
          frame.fetches['/panel/' + (frame === agent ? 'notes' : 'agent') + '/ui.css'],
          'TypeError',
        );
        assert.equal(frame.fetches['/webui/panel-host.js'], 'TypeError');
        assert.equal(frame.fetches['/call'], 200);
      }
      assert.deepEqual(
        server.calls.filter((tool) => tool.endsWith('.ping')),
        ['agent.ping', 'notes.ping'],
      );
      assert.ok(!server.calls.includes('other.echo'));
      const shell = await cdp.send('Runtime.evaluate', {
        expression: `
        (() => { const f = document.getElementById('view');
          let doc; try { doc = f.contentWindow.document; } catch (e) { doc = e.name; }
          return { doc, none: f.contentDocument === null, draft: localStorage.getItem('draft'),
                   keys: Object.keys(localStorage).filter(k => k.includes('node-agent.panel')).length };
        })()`,
        returnByValue: true,
      });
      assert.equal(shell.result.result.value.doc, 'SecurityError');
      assert.equal(shell.result.result.value.none, true);
      assert.equal(
        shell.result.result.value.draft,
        null,
        'panel drafts are not the shell origin storage',
      );
      assert.ok(shell.result.result.value.keys >= 2);
      server.webui.onEvent('alice', 'agent', 'agent', 'a', 'agent');
      server.webui.onEvent('alice', 'notes', 'notes', 'n', 'notes');
      await until(
        () =>
          cdp.inFrame('pinned-view', 'window.received.includes("a") && window.cross.length === 0'),
        'agent event isolation',
      );
      await until(
        () => cdp.inFrame('view', 'window.received.includes("n") && window.cross.length === 0'),
        'notes event isolation',
      );
      const before = await cdp.inFrame('view', 'window.stamp');
      await cdp.inFrame('view', 'setTimeout(() => location.reload(), 0); true');
      await until(async () => {
        const stamp = await cdp.inFrame('view', 'window.ready && window.stamp');
        return stamp && stamp !== before;
      }, 'reloaded panel ready');
      assert.equal(await cdp.inFrame('view', 'window.previous'), 'notes-private');
      server.webui.onEvent('alice', 'notes', 'notes', 'after-reload', 'notes');
      await until(
        () => cdp.inFrame('view', 'window.received.includes("after-reload")'),
        'event after reload',
      );
      const direct = await cdp.inFrame(
        'pinned-view',
        'fetch("/api/account").then(() => "allowed", e => e.name)',
      );
      assert.equal(direct, 'TypeError');
    } finally {
      cdp?.close();
      if (browser) {
        browser.kill('SIGTERM');
        await once(browser, 'exit');
      }
      await server.close();
    }
  },
);

test(
  'a direct panel visit is still isolated from its trusted host frame',
  { skip: !chrome, timeout: 30000 },
  async () => {
    const server = await fixture();
    let browser: any, cdp: any;
    try {
      const started = await startChrome(chrome);
      browser = started.chrome;
      cdp = await openPage(started.page.webSocketDebuggerUrl);
      await cdp.send('Page.navigate', { url: server.origin + '/login' });
      await until(() => cdp.inFrame('pinned-view', '!!window.probes'), 'shell ready');
      await cdp.send('Page.navigate', { url: server.origin + '/panel/notes' });
      await until(
        () => cdp.inFrame('panel-view', '!!window.probes'),
        'direct panel inside isolated frame',
      );
      const probes = await cdp.inFrame('panel-view', 'window.probes');
      assert.equal(probes.origin, 'null');
      assert.equal(probes.parentDoc, 'SecurityError');
      assert.equal(probes.parentStorage, 'SecurityError');
      const shell = await cdp.send('Runtime.evaluate', {
        expression: `
        (() => { const f = document.getElementById('panel-view');
          let doc; try { doc = f.contentWindow.document; } catch (e) { doc = e.name; }
          return { doc, none: f.contentDocument === null };
        })()`,
        returnByValue: true,
      });
      assert.equal(shell.result.result.value.doc, 'SecurityError');
      assert.equal(shell.result.result.value.none, true);
    } finally {
      cdp?.close();
      if (browser) {
        browser.kill('SIGTERM');
        await once(browser, 'exit');
      }
      await server.close();
    }
  },
);
