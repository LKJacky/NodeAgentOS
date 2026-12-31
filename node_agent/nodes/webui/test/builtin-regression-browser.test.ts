// The real bundled nodes, on a real bus, in a real browser. The isolation suites prove what a page
// cannot do; this one proves what every shipped page still does: load its own HTML, modules, styles
// and assets through the sandbox host, talk to its own backend through /call, receive its own events,
// and keep its business operations working after the frame isolation change.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Bus } from '../../../bus/src/index.ts';
import {
  NodeHost,
  WebSocketBusSession,
  loadNodePackage,
  nodeManifestOfPackage,
  type NodeManifest,
} from '@node-agent/sdk';
import { HistoryNode } from 'node-agent-history';
import { WebuiNode, wireCalls } from '../src/index.ts';
import { chromePath, openPage, startChrome } from '../tests/browser.mjs';

const TOKEN = 'builtin-regression-token';
const CONTROL = 'builtin-regression-control';
const chrome = chromePath();

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(
  check: () => Promise<T | undefined | false> | T | undefined | false,
  what: string,
  ms = 8000,
): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value as T;
    } catch (error) {
      last = error;
    }
    await delay(100);
  }
  throw new Error(`timed out waiting for ${what}${last === undefined ? '' : `: ${String(last)}`}`);
}

function manifestOf(name: string): NodeManifest {
  return {
    packageId: name,
    name,
    caps: {},
    desc: 'test driver',
    version: '0.1.0',
    publisher: 'test',
    icon: '<svg/>',
  };
}

test(
  'every built-in page still loads and its core business action works in the sandboxed shell',
  { skip: !chrome, timeout: 120_000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'node-agent-builtins-'));
    const previousHome = process.env.NODE_AGENT_HOME;
    process.env.NODE_AGENT_HOME = home;

    const bus = await new Bus(TOKEN, CONTROL).listen(0);
    const control = new WebSocketBusSession();
    await control.connect(bus.url, CONTROL);
    const user = randomUUID();
    const hosts: NodeHost[] = [];
    const sessions: WebSocketBusSession[] = [];
    let webui: WebuiNode | undefined;
    let browser: ReturnType<typeof startChrome> extends Promise<infer T>
      ? T extends { chrome: infer C }
        ? C
        : never
      : never;
    let cdp: Awaited<ReturnType<typeof openPage>> | undefined;

    try {
      // A real stack's introduce marker says the stack was set up already. Writing it straight into
      // the local history store keeps the fixture to the pages under test, not to onboarding's
      // provider-dependent moments.
      const seed = new HistoryNode({
        nodeId: 'introduce',
        tenantId: user,
        from: 'introduce',
        deadline: Date.now() + 60_000,
        nodeAgentHome: home,
        home,
      } as never);
      await seed.handlers.save!({
        unitId: 'setup',
        meta: { initialized: true, language: 'en', at: new Date().toISOString() },
        expectedRevision: 0,
      });

      const directories = [
        'history',
        'system',
        'notes',
        'todo',
        'files',
        'search',
        'api_server',
        'shell',
        'timer',
        'introduce',
        'provider',
        'agent',
      ];
      const nodesRoot = fileURLToPath(new URL('../..', import.meta.url));
      for (const name of directories) {
        const { manifest, Node } = await loadNodePackage(join(nodesRoot, name));
        const host = new NodeHost({
          definition: { manifest, Node },
          bus: new WebSocketBusSession(),
        });
        await host.start(bus.url, TOKEN);
        hosts.push(host);
      }
      for (const host of hosts) await control.connectNode(user, host.manifest.name);

      const webuiSession = new WebSocketBusSession();
      sessions.push(webuiSession);
      await webuiSession.connect(bus.url, TOKEN);
      await webuiSession.register(
        nodeManifestOfPackage(fileURLToPath(new URL('..', import.meta.url))),
      );
      // A browser's event stream subscribes from the webui node, and the bus only lets a node that
      // belongs to the user's directory subscribe. A real supervisor puts webui there too.
      await control.connectNode(user, 'webui');
      webui = new WebuiNode(webuiSession);
      wireCalls(webui, webuiSession);
      webui.tenantOf = () => user;
      webuiSession.onEvent((event) => {
        const payload = event.payload as { node?: unknown; topic?: unknown; value?: unknown };
        if (typeof payload.node === 'string' && typeof payload.topic === 'string')
          webui!.onEvent(event.tenantId, payload.node, payload.topic, payload.value, event.from);
      });
      const origin = (await webui.serve(0)).replace(/\/$/, '');

      // A second, real bus client, so a change it makes reaches an open page only through the
      // node's publish and the webui's SSE stream.
      const driver = new WebSocketBusSession();
      sessions.push(driver);
      await driver.connect(bus.url, TOKEN);
      await driver.register(manifestOf('driver'));
      await control.connectNode(user, 'driver');
      const driverCall = async (node: string, cap: string, args: Record<string, unknown>) => {
        const reply = await driver.call({
          id: randomUUID(),
          type: 'call',
          to: node,
          tenantId: user,
          deadline: Date.now() + 20_000,
          payload: { cap, args },
        });
        assert.equal(reply.payload.ok, true, `${node}.${cap}: ${reply.payload.error}`);
        return reply.payload.value;
      };

      const started = await startChrome(chrome!);
      browser = started.chrome;
      cdp = await openPage(started.page.webSocketDebuggerUrl);
      const page = cdp;

      const top = async (expression: string): Promise<any> => {
        const reply = await page.send('Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        if (reply.result?.exceptionDetails)
          throw new Error(JSON.stringify(reply.result.exceptionDetails));
        return reply.result?.result?.value;
      };
      const frame = async (id: string, expression: string): Promise<any> =>
        await page.inFrame(id, expression);

      const waitLauncher = async () => {
        await until(
          () => top('!!document.querySelector("#launcher-grid [data-node=\\"notes\\"]")'),
          'the shell and its panel directory',
        );
      };
      const openNode = async (node: string, marker: string) => {
        const clicked = await top(
          `(() => { const card = document.querySelector('#launcher-grid [data-node="${node}"]'); if (!card) return false; card.click(); return true; })()`,
        );
        assert.equal(clicked, true, `${node} is in the real panel directory`);
        await until(
          () =>
            frame(
              'view',
              `location.pathname === '/panel/${node}' && document.body.innerText.includes(${JSON.stringify(marker)})`,
            ),
          `${node} panel (${marker})`,
        );
      };

      await page.send('Page.navigate', { url: origin + '/' });
      await waitLauncher();

      // The resident Agent page ships JS and CSS as node assets. A populated React root and an
      // applied stylesheet are the proof that both crossed the sandbox host intact.
      await until(
        () =>
          frame(
            'pinned-view',
            `document.title.startsWith('Agent') && document.body.innerText.length > 20 && document.styleSheets.length > 0`,
          ),
        'the Agent page, its module bundle and its stylesheet',
      );
      const agent = await frame(
        'pinned-view',
        `JSON.stringify({ text: document.body.innerText.slice(0, 120), sheets: document.styleSheets.length })`,
      );
      const agentInfo = JSON.parse(agent) as { text: string; sheets: number };
      assert.match(agentInfo.text, /Loading providers|providers|agent/i);
      assert.ok(agentInfo.sheets > 0, 'the Agent stylesheet is loaded in its frame');

      // Every other shipped page renders through the same sandboxed frame, with its own script and
      // real backend behind /call.
      const pages: [string, string][] = [
        ['notes', 'All tags'],
        ['todo', 'Your list'],
        ['system', 'User settings'],
        ['shell', 'Console'],
        ['files', 'Files'],
        ['timer', 'Pending'],
        ['search', 'Web search'],
        ['api-server', 'API server'],
        ['introduce', "What's NodeAgent"],
        ['provider', 'LLM provider'],
        ['history', 'Storage'],
      ];
      for (const [node, marker] of pages) await openNode(node, marker);

      // Notes: live events, a real create through the page, and a real external change arriving over
      // the bus without a reload.
      await openNode('notes', 'All tags');
      await until(
        () => frame('view', `document.getElementById('sync')?.classList.contains('live')`),
        'Notes live event stream',
      );
      await frame('view', `document.getElementById('newMemo').click()`);
      await frame(
        'view',
        `(() => { const title = document.getElementById('title'); const text = document.getElementById('text');
          title.value = 'Built-in regression memo'; title.dispatchEvent(new Event('input', { bubbles: true }));
          text.value = 'saved through the real notes node'; text.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('save').click(); return true; })()`,
      );
      await until(
        () =>
          frame(
            'view',
            `document.getElementById('list')?.innerText.includes('Built-in regression memo')`,
          ),
        'the note saved by the Notes page',
      );
      await driverCall('notes', 'add', { title: 'Arrived from another client', text: 'live' });
      await until(
        () =>
          frame(
            'view',
            `document.getElementById('list')?.innerText.includes('Arrived from another client')`,
          ),
        'the live note update delivered over SSE',
      );

      // A full page reload reopens the same local history store: the note created in the browser is
      // still there, and a fresh frame still subscribes and becomes live.
      await page.send('Page.reload');
      await waitLauncher();
      await openNode('notes', 'All tags');
      await until(
        () =>
          frame(
            'view',
            `document.getElementById('list')?.innerText.includes('Built-in regression memo')`,
          ),
        'the saved note after a shell reload',
      );
      await until(
        () => frame('view', `document.getElementById('sync')?.classList.contains('live')`),
        'Notes live event stream after reload',
      );

      // Todo: add an item and check it off through the real todo node and local history.
      await openNode('todo', 'Your list');
      await until(
        () => frame('view', `document.getElementById('sync')?.classList.contains('live')`),
        'Todo live event stream',
      );
      await frame(
        'view',
        `(() => { const input = document.getElementById('newTitle'); input.value = 'Isolation regression todo';
          input.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('addForm').requestSubmit(); return true; })()`,
      );
      await until(
        () =>
          frame(
            'view',
            `document.querySelector('.row')?.innerText.includes('Isolation regression todo')`,
          ),
        'the todo saved by the Todo page',
      );
      await frame('view', `document.querySelector('.row input[type=checkbox]').click()`);
      await until(
        () => frame('view', `!!document.querySelector('.row.done')`),
        'the todo checked off in the Todo page',
      );

      // Shell executes a command through shell.exec, and the page renders its output.
      await openNode('shell', 'Console');
      await frame(
        'view',
        `(() => { const cmd = document.getElementById('cmd'); cmd.value = 'printf builtin-regression-ok';
          document.getElementById('exec').requestSubmit(); return true; })()`,
      );
      await until(
        () =>
          frame(
            'view',
            `document.getElementById('out')?.innerText.includes('builtin-regression-ok')`,
          ),
        'the shell command output',
      );

      // System: the language switch is saved and its event redraws the page in place.
      await openNode('system', 'User settings');
      await until(
        () => frame('view', `document.getElementById('language')?.value === 'en'`),
        'System settings',
      );
      // The notifications card asks the shell for this browser's push state: the sandboxed frame has
      // no service worker and no Notification permission of its own.
      await until(
        () =>
          frame(
            'view',
            `document.body.innerText.includes('Notifications are off for this browser.')`,
          ),
        'the notifications card asking the shell about this browser',
      );
      await frame(
        'view',
        `(() => { const select = document.getElementById('language'); select.value = 'zh-CN';
          select.dispatchEvent(new Event('change', { bubbles: true })); document.getElementById('save').click(); return true; })()`,
      );
      await until(
        () =>
          frame(
            'view',
            `document.documentElement.lang === 'zh-CN' && document.body.innerText.includes('语言')`,
          ),
        'the system language change redrawing its own panel',
      );
      const savedLanguage = await driverCall('system', 'language', {});
      assert.equal(savedLanguage, 'zh-CN');
    } finally {
      cdp?.close();
      if (browser) {
        browser.kill('SIGTERM');
        await once(browser, 'exit');
      }
      webui?.close();
      for (const session of sessions.reverse()) await session.close().catch(() => {});
      for (const host of hosts.reverse()) await host.stop().catch(() => {});
      await control.close().catch(() => {});
      bus.close();
      if (previousHome === undefined) delete process.env.NODE_AGENT_HOME;
      else process.env.NODE_AGENT_HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  },
);
