import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  Node,
  NodeHost,
  WebSocketBusSession,
  type NodeHandlers,
  type NodeManifest,
  type ToolArgs,
} from '@node-agent/sdk';
import { Bus, HistoryNode } from './support.ts';
import { caller, connectUser, control, hosted, token } from './support.ts';

/** What the store node was handed, in a list this test can read after the host made its instances:
 *  the SDK host makes one node per invocation, so the record cannot live on one of them. */
const published: ToolArgs[] = [];

/** The store, as far as this node is concerned: one capability that takes the packed bytes. */
class FakeStore extends Node {
  readonly handlers: NodeHandlers = {
    publish: async (args: ToolArgs) => {
      published.push(args);
      return { node: { name: 'demo', version: '1.2.3' } };
    },
  };
}

const STORE: NodeManifest = {
  packageId: 'store',
  name: 'store',
  caps: { publish: { type: 'object' } },
  desc: 'fake store',
  version: '1.0.0',
  publisher: 'node-agent',
  icon: '<svg xmlns="http://www.w3.org/2000/svg" />',
};

test('publish packs a history project and sends it through the store node', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'nodes-publish-test-'));
  const bus = await new Bus(token, control).listen(0);
  const url = `ws://127.0.0.1:${bus.port}`;
  const history = new HistoryNode(join(root, 'history.sqlite'), 'maker');
  const { id } = await hosted(t, url);
  await history.join(url, id);
  const storeHost = new NodeHost({
    definition: { manifest: STORE, Node: FakeStore },
    bus: new WebSocketBusSession(),
  });
  await storeHost.start(url, token);
  // The store is a shared node like any other: the calling user's table is what reaches it.
  await connectUser(url, id, 'store');
  const node = await caller(url, id);
  t.after(async () => {
    await node.close();
    await storeHost.stop();
    await history.close();
    await bus.close();
    await rm(root, { recursive: true, force: true });
  });
  const call = async (cap: string, args: ToolArgs = {}): Promise<unknown> => {
    const reply = (await node.call(`nodes.${cap}`, args)) as { ok: boolean; value?: unknown };
    if (!reply.ok) throw new Error(String(reply.error));
    return reply.value;
  };

  await call('write', {
    path: 'demo/package.json',
    content: JSON.stringify({
      name: 'demo-package',
      version: '1.2.3',
      type: 'module',
      publisher: 'node-agent',
      scripts: { build: 'node build.js' },
      node: {
        id: 'demo',
        desc: 'Demo node',
        entry: 'dist/index.js',
        icon: '<svg xmlns="http://www.w3.org/2000/svg" />',
        caps: { ui: { type: 'object' } },
      },
    }),
  });
  await call('write', {
    path: 'demo/build.js',
    content: [
      "import { mkdirSync, writeFileSync } from 'node:fs';",
      "mkdirSync('dist', { recursive: true });",
      "writeFileSync('dist/index.js', 'export default class Demo {}');",
      '',
    ].join('\n'),
  });

  const answer = JSON.parse(String(await call('publish', { node: 'demo' }))) as {
    node: { name: string };
    files: number;
    publisher?: string;
  };
  assert.equal(answer.node.name, 'demo');
  assert.equal(answer.files, 2);
  // The store files the node under the caller's publisher, not under this node's own identity.
  assert.equal(answer.publisher, id, 'the answer names who the store recorded as the publisher');
  assert.equal(published.length, 1);
  const sent = published[0] ?? {};
  assert.equal((sent.manifest as { entry?: string }).entry, 'dist/index.js');
  assert.equal(typeof sent.archive, 'string');
  assert.ok(String(sent.archive).length > 0);
});
