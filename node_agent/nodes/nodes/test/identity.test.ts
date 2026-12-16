// What a node this one starts joins as.
//
// run-node hands the child the bus credential this `nodes` process holds instead of minting a new
// private token. In the normal stack that credential is the shared bus token
// (`link.token === bus.token`): the child registers in `bus.envelopeNodes` (`scope: 'shared'`), which
// is what lets it use shared services such as `history` through the SDK's Unit persistence. The
// caller's tenant still travels in `NODE_AGENT_TENANT`, so the child's outbound calls land in that
// user's space.
//
// A name is either shared or private, never both: a shared registration holding a name makes a
// private registration of that name fail, and the other way round.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  Bus,
  MemoryHistory,
  NodesNode,
  context,
  tenant,
  token,
  withEnv,
  withRuntime,
} from './support.ts';
import { Node, NodeHost, WebSocketBusSession, type ToolArgs } from '@node-agent/sdk';

/** A minimal SDK node package: what it joined as is visible in the bus's own tables, not in what it
 *  prints. */
const PROBE = [
  "import { Node } from '@node-agent/sdk';",
  'export default class extends Node {',
  '  handlers = {};',
  '}',
  'setInterval(() => {}, 1000);',
].join('\n');

/** A caller's node over one `nodes`, with the bus it is told about in its environment. */
async function probe(
  t: { after: (fn: () => void | Promise<void>) => void },
  who: string,
  credential: string,
): Promise<{ bus: Bus; url: string; node: NodesNode }> {
  const bus = await new Bus(token).listen(0);
  const url = `ws://127.0.0.1:${bus.port}`;
  await withRuntime(t, bus);
  const history = new MemoryHistory();
  // `run-node` hands the child the bus the host itself was started with, read from the environment.
  withEnv(t, { NODE_AGENT_BUS_URL: url, NODE_AGENT_TOKEN: credential });
  t.after(() => bus.close());
  // `ctx.call(node, cap, args)` is the only door to history; the double is a table in memory.
  const call = async (_node: string, cap: string, args: ToolArgs): Promise<unknown> =>
    await history.call(cap, args);
  // `nodes://` makes the runtime ask the nodes node for the project files over the bus. In this
  // in-memory test there is no hosted nodes package, so a small provider answers from the same
  // MemoryHistory the direct node uses.
  class PackageProvider extends Node {
    readonly handlers = {
      glob: async (args: ToolArgs) => {
        const base = String(args.path ?? '').replace(/^\/+|\/+$/g, '');
        const prefix = `files/${base}/`;
        const listed = (await history.call('list', {})) as {
          units?: Array<{ unitId?: unknown }>;
        };
        return (listed.units ?? [])
          .map((entry) => entry.unitId)
          .filter((id): id is string => typeof id === 'string' && id.startsWith(prefix))
          .map((id) => id.slice('files/'.length))
          .join('\n');
      },
      read: async (args: ToolArgs) => {
        const path = String(args.path ?? '');
        const loaded = (await history.call('load', { unitId: `files/${path}` })) as {
          unit?: { meta?: { content?: unknown } };
        };
        const content = loaded.unit?.meta?.content;
        if (typeof content !== 'string') throw new Error(`no text for ${path}`);
        return content;
      },
    };
  }
  const provider = new NodeHost({
    definition: {
      manifest: {
        packageId: 'nodes',
        name: 'nodes',
        caps: {
          glob: { type: 'object', properties: {} },
          read: { type: 'object', properties: {} },
        },
        desc: 'package provider',
        version: '1.0.0',
        publisher: 'test',
        icon: '<svg/>',
      },
      Node: PackageProvider,
    },
    bus: new WebSocketBusSession(),
  });
  await provider.start(url, token);
  bus.user(who, true)?.connect('nodes');
  t.after(async () => {
    await provider.stop();
  });
  const node = new NodesNode(context(who, { call }));
  await node.handle('write', {
    path: 'probe/package.json',
    content: JSON.stringify({
      name: 'probe',
      version: '0.0.0',
      type: 'module',
      publisher: 'test',
      node: {
        id: 'probe',
        desc: 'identity probe',
        entry: 'src/probe.mjs',
        caps: { ping: { type: 'object', properties: {} } },
        icon: '<svg/>',
      },
    }),
  });
  await node.handle('write', { path: 'probe/src/probe.mjs', content: PROBE });
  await node.handle('run-node', { path: 'probe/src/probe.mjs', name: 'probe', yield_ms: 300 });
  return { bus, url, node };
}

/** Wait until the bus holds what the child was expected to do, or give up. */
async function settled(check: () => boolean, ms = 5_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await sleep(50);
  }
  return check();
}

/** Register one name from a connection of its own, with the credential that decides its identity.
 *  Used to ask the bus whether a name is still free for another identity. */
async function register(
  url: string,
  credential: string,
  name: string,
): Promise<{ ok: boolean; error?: string }> {
  const socket = new WebSocket(`${url}?token=${encodeURIComponent(credential)}`);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no answer from the bus')), 5_000);
      socket.addEventListener('open', () => {
        socket.send(
          JSON.stringify({
            id: 'shared',
            type: 'register',
            from: '',
            to: name,
            tenantId: '*',
            deadline: Date.now() + 5_000,
            payload: {
              manifest: {
                packageId: name,
                name,
                caps: { ping: { type: 'object', properties: {} } },
                desc: 'shared copy',
                version: '1.0.0',
                publisher: 'probe',
                icon: '<svg/>',
              },
            },
          }),
        );
      });
      socket.addEventListener('message', (event) => {
        clearTimeout(timer);
        const frame = JSON.parse(String(event.data)) as {
          payload: { ok: boolean; error?: string };
        };
        resolve(frame.payload);
      });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('the bus refused the connection'));
      });
    });
  } finally {
    socket.close();
  }
}

test('run-node starts a shared node with the bus credential', async (t) => {
  const who = tenant();
  // The stack's normal case: `nodes` itself holds the bus token, so it is a shared node.
  const { bus, node } = await probe(t, who, token);

  assert.equal(
    await settled(() => bus.envelopeNodes.has('probe')),
    true,
    'the node run-node started joins the shared table with the bus credential',
  );
  assert.notEqual(
    bus.privateNodes.get(who)?.has('probe'),
    true,
    'a created node is not a private registration of the calling user',
  );

  await node.handle('kill-node', { name: 'probe' });
  assert.equal(
    await settled(() => !bus.envelopeNodes.has('probe')),
    true,
    'the stopped process releases its shared name',
  );
});

test('a published copy joins with the shared identity after the created node stops', async (t) => {
  const who = tenant();
  const { bus, url, node } = await probe(t, who, token);
  await settled(() => bus.envelopeNodes.has('probe'));

  // The run-node child and the published package both use the shared bus token, so the name must
  // be released before the runtime can start the published copy.
  await node.handle('kill-node', { name: 'probe' });
  assert.equal(
    await settled(() => !bus.envelopeNodes.has('probe')),
    true,
    'the stopped development process leaves the name',
  );

  const published = await register(url, token, 'probe');
  assert.equal(published.ok, true, `the published copy could not join: ${published.error ?? ''}`);
  assert.notEqual(bus.envelopeNodes.get('probe'), undefined, 'and it joined the shared table');
});
