import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ToolArgs } from '@node-agent/sdk';
import { Bus, HistoryNode } from './support.ts';
import { caller, control, hosted, tenant, token, withEnv, withRuntime } from './support.ts';

/** Write one SDK node package into a history project; run-node starts it through the SDK. */
async function writeProject(
  call: (cap: string, args?: ToolArgs) => Promise<unknown>,
  name: string,
  body: string,
  entry = 'src/index.mjs',
): Promise<void> {
  await call('write', {
    path: `${name}/package.json`,
    content: JSON.stringify({
      name,
      version: '0.0.0',
      type: 'module',
      publisher: 'test',
      node: {
        id: name,
        desc: `${name} test project`,
        entry,
        caps: {},
        icon: '<svg/>',
      },
    }),
  });
  await call('write', {
    path: `${name}/${entry}`,
    content:
      body +
      '\n' +
      "import { Node } from '@node-agent/sdk';\n" +
      'export default class extends Node { handlers = {}; }\n',
  });
}

/** One bus, one history node, one hosted `nodes`, and a caller that speaks to it by capability. */
async function opened(t: { after: (fn: () => Promise<void>) => void }, name: string) {
  const root = await mkdtemp(join(tmpdir(), name));
  const bus = await new Bus(token, control).listen(0);
  const url = `ws://127.0.0.1:${bus.port}`;
  const { runtime } = await withRuntime(t, bus);
  const history = new HistoryNode(join(root, 'history.sqlite'), 'maker');
  const { id } = await hosted(t, url);
  await history.join(url, id);
  const node = await caller(url, id);
  t.after(async () => {
    await node.close();
    await history.close();
    await bus.close();
    await rm(root, { recursive: true, force: true });
  });
  // The runtime is attached to this bus, so the child it starts joins the same one.
  withEnv(t, { NODE_AGENT_BUS_URL: url, NODE_AGENT_TOKEN: token });

  /** One capability call, as a caller makes it: the value, or the refusal. */
  const call = async (cap: string, args: ToolArgs = {}): Promise<unknown> => {
    const reply = (await node.call(`nodes.${cap}`, args)) as { ok: boolean; value?: unknown };
    if (!reply.ok) throw new Error(String(reply.error));
    return reply.value;
  };
  return { root, bus, url, history, id, node, call, runtime };
}

test('run-node asks the runtime to connect the caller to the child it started', async (t) => {
  const { id, call } = await opened(t, 'nodes-runtime-connect-test-');
  const upstream = process.env.NODE_AGENT_RUNTIME_URL ?? '';
  const serviceToken = process.env.NODE_AGENT_RUNTIME_SERVICE_TOKEN ?? '';
  const seen: Array<{ path?: string; authorization?: string; body: unknown }> = [];
  // A recording proxy in front of the real runtime: node launch/stop still reach the runtime that
  // owns the process, while the connect/disconnect hand-off stays visible to this test.
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      raw += chunk;
    });
    req.on('end', () => {
      seen.push({
        path: req.url,
        authorization: req.headers.authorization,
        body: raw === '' ? null : JSON.parse(raw),
      });
      void (async () => {
        const upstreamReply = await fetch(`${upstream}${req.url}`, {
          method: req.method,
          headers: {
            authorization: String(req.headers.authorization ?? ''),
            ...(req.headers['content-type']
              ? { 'content-type': String(req.headers['content-type']) }
              : {}),
          },
          ...(raw === '' ? {} : { body: raw }),
        });
        const text = await upstreamReply.text();
        res.writeHead(upstreamReply.status, {
          'content-type': upstreamReply.headers.get('content-type') ?? 'application/json',
        });
        res.end(text);
      })().catch((error) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(error), code: 'internal' }));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  withEnv(t, {
    NODE_AGENT_RUNTIME_URL: `http://127.0.0.1:${address.port}`,
    NODE_AGENT_RUNTIME_SERVICE_TOKEN: serviceToken,
  });

  await writeProject(call, 'demo', 'setInterval(() => {}, 1000);');
  const started = String(
    await call('run-node', { path: 'demo/src/index.mjs', name: 'demo', yield_ms: 200 }),
  );
  assert.match(started, /running: session n1/);
  const connects = seen.filter((entry) => entry.path === '/nodes/connect');
  assert.ok(connects.length >= 1, 'the runtime was asked to connect the caller to the child');
  assert.deepEqual(connects.at(-1), {
    path: '/nodes/connect',
    authorization: `Bearer ${serviceToken}`,
    body: { user: id, name: 'private.demo' },
  });
  // A runtime-owned project child is stopped through the same node lifecycle as a package node.
  const launches = seen.filter((entry) => entry.path === '/node/launch');
  assert.equal(launches.length, 1);
  const launch = launches[0]?.body as {
    node?: string;
    options?: { dir?: string; env?: unknown };
  };
  assert.equal(launch.node, 'demo');
  assert.equal(launch.options?.dir, `nodes://${id}/demo`);
  assert.equal(launch.options?.env, undefined);
  assert.match(String(await call('kill-node', { name: 'demo' })), /killed node demo/);
  const stops = seen.filter((entry) => entry.path === '/node/stop');
  assert.equal(stops.length, 1);
  assert.deepEqual(stops[0]?.body, { node: 'demo', user: id });
  const disconnects = seen.filter((entry) => entry.path === '/nodes/disconnect');
  assert.equal(disconnects.length, 1);
  assert.deepEqual(disconnects[0], {
    path: '/nodes/disconnect',
    authorization: `Bearer ${serviceToken}`,
    body: { user: id, name: 'private.demo' },
  });
});

test('run-node materialises a history project and kill-node takes it back', async (t) => {
  const { call } = await opened(t, 'nodes-run-test-');

  await writeProject(
    call,
    'demo',
    'console.log(`name=${process.env.NODE_AGENT_NODE_NAME}`);\nsetInterval(() => {}, 1000);',
  );
  assert.deepEqual(JSON.parse(String(await call('list-nodes'))), [
    { node_name: 'demo', status: 'stopped', entry: 'demo/src/index.mjs' },
  ]);

  const started = String(
    await call('run-node', { path: 'demo/src/index.mjs', name: 'demo', yield_ms: 300 }),
  );
  assert.match(started, /running: session n1/);
  assert.match(started, /name=demo/);

  const listed = JSON.parse(String(await call('list-nodes')));
  assert.deepEqual(listed, [{ node_name: 'demo', status: 'running', entry: 'demo/src/index.mjs' }]);

  assert.match(String(await call('kill-node', { name: 'demo' })), /killed node demo/);
  assert.deepEqual(JSON.parse(String(await call('list-nodes'))), [
    { node_name: 'demo', status: 'killed', entry: 'demo/src/index.mjs' },
  ]);

  await call('delete', { path: 'demo' });
  assert.deepEqual(JSON.parse(String(await call('list-nodes'))), []);

  await call('write', {
    path: 'demo/src/index.mjs',
    content: 'setInterval(() => {}, 1000);\n',
  });
  assert.deepEqual(JSON.parse(String(await call('list-nodes'))), [
    { node_name: 'demo', status: 'stopped', entry: 'demo/src/index.mjs' },
  ]);
});

test('run-node starts the path it was given even when package.json node.entry is a dist build', async (t) => {
  const { call } = await opened(t, 'nodes-entry-override-test-');
  await call('write', {
    path: 'custom/package.json',
    content: JSON.stringify({
      name: 'custom',
      version: '0.0.0',
      type: 'module',
      publisher: 'test',
      node: {
        id: 'custom',
        desc: 'custom test project',
        entry: 'dist/index.js',
        caps: {},
        icon: '<svg/>',
      },
    }),
  });
  await call('write', {
    path: 'custom/src/index.ts',
    content:
      'console.log("custom-started");\n' +
      "const sdk = await import('@node-agent/sdk');\n" +
      'export default class extends sdk.Node { handlers: Record<string, never> = {}; }\n' +
      'setInterval(() => {}, 1000);\n',
  });
  const started = String(
    await call('run-node', { path: 'custom/src/index.ts', name: 'custom', yield_ms: 300 }),
  );
  assert.match(started, /running: session n1/);
  assert.match(started, /custom-started/);
  await call('kill-node', { name: 'custom' });
});

test('a short-lived run reports its exit and leaves an exited badge', async (t) => {
  const { call } = await opened(t, 'nodes-exit-test-');
  await writeProject(call, 'short', 'console.log("done"); process.exit(0);');

  const started = String(
    await call('run-node', { path: 'short/src/index.mjs', name: 'short', yield_ms: 2_000 }),
  );
  assert.match(started, /exit 0/);
  assert.match(started, /done/);
  assert.deepEqual(JSON.parse(String(await call('list-nodes'))), [
    { node_name: 'short', status: 'exited', entry: 'short/src/index.mjs' },
  ]);
});

test('run-node sandboxes a Node child to its throwaway directory', async (t) => {
  const { root, call } = await opened(t, 'nodes-sandbox-test-');
  const secret = join(root, 'secret.txt');
  const escaped = join(root, 'escaped.txt');
  await writeFile(secret, 'host secret');
  await writeProject(
    call,
    'box',
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "import { spawnSync } from 'node:child_process';",
      "import { Worker } from 'node:worker_threads';",
      'const probe = (name, fn) => {',
      '  try { fn(); console.log(`${name}:ok`); }',
      '  catch (error) { console.log(`${name}:${error.code ?? error.message}`); }',
      '};',
      `probe('read-outside', () => readFileSync(${JSON.stringify(secret)}, 'utf8'));`,
      `probe('write-outside', () => writeFileSync(${JSON.stringify(escaped)}, 'x'));`,
      "probe('spawn', () => spawnSync('id'));",
      "probe('worker', () => new Worker('setInterval(() => {}, 1000)', { eval: true }));",
      "probe('read-inside', () => readFileSync(new URL('./index.mjs', import.meta.url), 'utf8'));",
      "probe('write-inside', () => writeFileSync('ok.txt', 'x'));",
      'process.exit(0);',
    ].join('\n'),
  );
  const started = String(
    await call('run-node', { path: 'box/src/index.mjs', name: 'box', yield_ms: 2_000 }),
  );
  assert.match(started, /exit 0/);
  assert.match(started, /read-outside:ERR_ACCESS_DENIED/);
  assert.match(started, /write-outside:ERR_ACCESS_DENIED/);
  assert.match(started, /spawn:ERR_ACCESS_DENIED/);
  assert.match(started, /worker:ERR_ACCESS_DENIED/);
  assert.match(started, /read-inside:ok/);
  assert.match(started, /write-inside:ok/);
  assert.equal(existsSync(escaped), false);
});

test('run-node refuses Python entries because they cannot enter the Node sandbox', async (t) => {
  const { call } = await opened(t, 'nodes-sandbox-py-test-');
  await call('write', { path: 'script/src/index.py', content: 'print(1)\n' });
  await assert.rejects(
    call('run-node', { path: 'script/src/index.py', yield_ms: 100 }),
    /Python projects cannot be sandboxed/,
  );
});

test('run-node refuses non-Node entries before spawning', async (t) => {
  const { call } = await opened(t, 'nodes-sandbox-entry-test-');
  await call('write', { path: 'script/src/run.sh', content: 'echo 1\n' });
  await assert.rejects(
    call('run-node', { path: 'script/src/run.sh', yield_ms: 100 }),
    /only supports Node entries/,
  );
});

test('timeout_ms stops a long-lived run and records timeout', async (t) => {
  const { call } = await opened(t, 'nodes-timeout-test-');
  await writeProject(call, 'slow', 'setInterval(() => {}, 1000);');

  const started = String(
    await call('run-node', {
      path: 'slow/src/index.mjs',
      name: 'slow',
      yield_ms: 5_000,
      timeout_ms: 100,
    }),
  );
  assert.match(started, /exit 124/);
  assert.deepEqual(JSON.parse(String(await call('list-nodes'))), [
    { node_name: 'slow', status: 'timeout', entry: 'slow/src/index.mjs' },
  ]);
});

test('run-node without a runtime says so', async (t) => {
  const { call } = await opened(t, 'nodes-run-noruntime-');
  const before = process.env.NODE_AGENT_RUNTIME_URL;
  delete process.env.NODE_AGENT_RUNTIME_URL;
  await call('write', { path: 'demo/src/index.mjs', content: 'console.log(1);\n' });
  await assert.rejects(
    call('run-node', { path: 'demo/src/index.mjs', yield_ms: 100 }),
    /needs the runtime/,
  );
  process.env.NODE_AGENT_RUNTIME_URL = before;
});

test('the restore capability starts a runtime-stopped run after a restart', async (t) => {
  const { runtime, call } = await opened(t, 'nodes-restore-test-');
  await writeProject(call, 'keep', 'setInterval(() => {}, 1000);\n');
  await call('run-node', { path: 'keep/src/index.mjs', name: 'keep', yield_ms: 200 });
  // This is what a stack shutdown does to the runtime-owned process; the run record is still
  // marked running, so the runtime's startup restore must start it again.
  await runtime.stopNode('keep');
  await call('restore', {});
  const rows = JSON.parse(String(await call('list-nodes'))) as {
    node_name: string;
    status: string;
  }[];
  assert.equal(rows.find((row) => row.node_name === 'keep')?.status, 'running');
  await call('kill-node', { name: 'keep' });
});

test('a running project survives a nodes host restart and is still listed as running', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'nodes-restart-test-'));
  const bus = await new Bus(token, control).listen(0);
  const url = `ws://127.0.0.1:${bus.port}`;
  await withRuntime(t, bus);
  const history = new HistoryNode(join(root, 'history.sqlite'), 'maker');
  withEnv(t, { NODE_AGENT_BUS_URL: url, NODE_AGENT_TOKEN: token });

  // The same tenant twice: a restart is a new host reading the same history; the detached process
  // and its persisted run record in `state/runs` are all the second host needs.
  const id = tenant();
  const first = await hosted(t, url, id);
  await history.join(url, id);
  const node1 = await caller(url, id);
  t.after(async () => {
    await node1.close();
    await history.close();
    await bus.close();
    await rm(root, { recursive: true, force: true });
  });
  const call1 = async (cap: string, args: ToolArgs = {}): Promise<unknown> => {
    const reply = (await node1.call(`nodes.${cap}`, args)) as { ok: boolean; value?: unknown };
    if (!reply.ok) throw new Error(String(reply.error));
    return reply.value;
  };

  await writeProject(call1, 'boot', 'setInterval(() => {}, 1000);');
  await call1('run-node', { path: 'boot/src/index.mjs', name: 'boot', yield_ms: 300 });

  await node1.close();
  await first.host.stop();

  await hosted(t, url, id);
  const node2 = await caller(url, id);
  t.after(async () => await node2.close());
  const call2 = async (cap: string, args: ToolArgs = {}): Promise<unknown> => {
    const reply = (await node2.call(`nodes.${cap}`, args)) as { ok: boolean; value?: unknown };
    if (!reply.ok) throw new Error(String(reply.error));
    return reply.value;
  };

  let status = '';
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const rows = JSON.parse(String(await call2('list-nodes'))) as {
      node_name: string;
      status: string;
    }[];
    status = rows.find((row) => row.node_name === 'boot')?.status ?? '';
    if (status === 'running') break;
    await sleep(100);
  }
  assert.equal(status, 'running');
  await call2('kill-node', { name: 'boot' });
});
