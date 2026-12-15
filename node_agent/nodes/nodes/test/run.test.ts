import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ToolArgs } from '@node-agent/sdk';
import { Bus, HistoryNode } from './support.ts';
import { caller, control, hosted, tenant, token, withEnv } from './support.ts';

/** One bus, one history node, one hosted `nodes`, and a caller that speaks to it by capability. */
async function opened(t: { after: (fn: () => Promise<void>) => void }, name: string) {
  const root = await mkdtemp(join(tmpdir(), name));
  const bus = await new Bus(token, control).listen(0);
  const url = `ws://127.0.0.1:${bus.port}`;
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
  // `run-node` hands a child the bus the host itself was started with, read from the environment.
  withEnv(t, { NODE_AGENT_BUS_URL: url, NODE_AGENT_TOKEN: token });

  /** One capability call, as a caller makes it: the value, or the refusal. */
  const call = async (cap: string, args: ToolArgs = {}): Promise<unknown> => {
    const reply = (await node.call(`nodes.${cap}`, args)) as { ok: boolean; value?: unknown };
    if (!reply.ok) throw new Error(String(reply.error));
    return reply.value;
  };
  return { root, bus, url, history, id, node, call };
}

test('run-node asks the runtime to connect the caller to the child it started', async (t) => {
  const { id, call } = await opened(t, 'nodes-runtime-connect-test-');
  const seen: Array<{ path?: string; authorization?: string; body: unknown }> = [];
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
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'demo', running: true }));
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
    NODE_AGENT_RUNTIME_SERVICE_TOKEN: 'runtime-secret',
  });

  await call('write', {
    path: 'demo/src/index.mjs',
    content: 'setInterval(() => {}, 1000);\n',
  });
  const started = String(
    await call('run-node', { path: 'demo/src/index.mjs', name: 'demo', yield_ms: 200 }),
  );
  assert.match(started, /running: session n1/);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], {
    path: '/nodes/connect',
    authorization: 'Bearer runtime-secret',
    body: { user: id, name: 'demo' },
  });
  assert.match(String(await call('kill-node', { name: 'demo' })), /killed node demo/);
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1], {
    path: '/nodes/disconnect',
    authorization: 'Bearer runtime-secret',
    body: { user: id, name: 'demo' },
  });
});

test('run-node materialises a history project and kill-node takes it back', async (t) => {
  const { call } = await opened(t, 'nodes-run-test-');

  await call('write', {
    path: 'demo/src/index.mjs',
    content:
      'console.log(`name=${process.env.NODE_AGENT_NODE_NAME}`);\nsetInterval(() => {}, 1000);\n',
  });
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

test('a short-lived run reports its exit and leaves an exited badge', async (t) => {
  const { call } = await opened(t, 'nodes-exit-test-');
  await call('write', {
    path: 'short/src/index.mjs',
    content: 'console.log("done");\n',
  });

  const started = String(
    await call('run-node', { path: 'short/src/index.mjs', name: 'short', yield_ms: 2_000 }),
  );
  assert.match(started, /exit 0/);
  assert.match(started, /done/);
  assert.deepEqual(JSON.parse(String(await call('list-nodes'))), [
    { node_name: 'short', status: 'exited', entry: 'short/src/index.mjs' },
  ]);
});

test('timeout_ms stops a long-lived run and records timeout', async (t) => {
  const { call } = await opened(t, 'nodes-timeout-test-');
  await call('write', {
    path: 'slow/src/index.mjs',
    content: 'setInterval(() => {}, 1000);\n',
  });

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

test('run-node without a bus in the environment says so', async (t) => {
  const { call } = await opened(t, 'nodes-run-nobus-');
  const before = process.env.NODE_AGENT_BUS_URL;
  delete process.env.NODE_AGENT_BUS_URL;
  await call('write', { path: 'demo/src/index.mjs', content: 'console.log(1);\n' });
  await assert.rejects(
    call('run-node', { path: 'demo/src/index.mjs', yield_ms: 100 }),
    /joined to a bus/,
  );
  process.env.NODE_AGENT_BUS_URL = before;
});

test('a running project survives a nodes host restart and is still listed by pid', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'nodes-restart-test-'));
  const bus = await new Bus(token, control).listen(0);
  const url = `ws://127.0.0.1:${bus.port}`;
  const history = new HistoryNode(join(root, 'history.sqlite'), 'maker');
  withEnv(t, { NODE_AGENT_BUS_URL: url, NODE_AGENT_TOKEN: token });

  // The same tenant twice: a restart is a new host reading the same history; the detached process
  // and its persisted pid in `state/runs` are all the second host needs.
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

  await call1('write', { path: 'boot/src/index.mjs', content: 'setInterval(() => {}, 1000);\n' });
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
