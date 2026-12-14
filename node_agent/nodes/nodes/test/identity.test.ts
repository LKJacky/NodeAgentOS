// What a node this one starts joins as.
//
// The bus has two identities and they are not interchangeable:
//
//   shared   a registration made with the bus's own token (`link.token === bus.token`): it lives in
//            `bus.envelopeNodes` (`scope: 'shared'`), and a user space reaches it only after the
//            runtime's control connection `connect`s the name (`bus.users[id].nodes`). A published
//            package is started that way and connected to the user's table.
//   private  a registration made with `<tenant>.<HMAC-SHA256(busToken, 'private-node:' + tenant)>`
//            (`privateNodeToken`): it lives in `bus.privateNodes[tenant]` (`scope: 'private'`), that
//            tenant reaches it with no `connect`, nobody else sees it, and it goes when the space does.
//
// A name is one or the other, never both: a private node holding a name makes the shared
// registration of that name fail ('already taken by a private node'), and the other way round. So a
// node `run-node` starts must join as the calling user's own node: it must never inherit the
// credential this node was started with (either the bus token, which would be an unconnected shared
// registration nobody can reach, or the private credential of whoever started `nodes`), and it must
// never squat the shared name the published copy of the same project has to take.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { privateNodeToken } from 'node-agent-bus';
import {
  Bus,
  MemoryHistory,
  NodesNode,
  closeNodesService,
  context,
  tenant,
  token,
  withEnv,
} from './support.ts';
import type { ToolArgs } from '@node-agent/sdk';

/** A project that registers itself with the environment it was started with, then waits: what it
 *  joined as is then visible in the bus's own tables, not in what it prints. */
const PROBE = [
  'const url = process.env.NODE_AGENT_BUS_URL ?? "";',
  'const credential = process.env.NODE_AGENT_TOKEN ?? "";',
  'const name = process.env.NODE_AGENT_NODE_NAME ?? "probe";',
  'const socket = new WebSocket(`${url}?token=${encodeURIComponent(credential)}`);',
  'socket.addEventListener("open", () => {',
  '  socket.send(',
  '    JSON.stringify({',
  '      id: "reg",',
  '      type: "register",',
  '      from: "",',
  '      to: name,',
  '      tenantId: "*",',
  '      deadline: Date.now() + 5000,',
  '      payload: {',
  '        manifest: {',
  '          packageId: name,',
  '          name,',
  '          caps: { ping: { type: "object", properties: {} } },',
  '          desc: "identity probe",',
  '          version: "1.0.0",',
  '          publisher: "probe",',
  '          icon: "<svg/>",',
  '        },',
  '      },',
  '    }),',
  '  );',
  '  console.log("joined " + name);',
  '});',
  'socket.addEventListener("message", (event) => console.log("answer " + String(event.data)));',
  'socket.addEventListener("error", () => console.log("bus error"));',
  'setInterval(() => {}, 1000);',
  '',
].join('\n');

/** A caller's node over one `nodes`, with the bus it is told about in its environment. */
async function probe(
  t: { after: (fn: () => void | Promise<void>) => void },
  who: string,
  credential: string,
): Promise<{ bus: Bus; url: string; node: NodesNode }> {
  const bus = await new Bus(token).listen(0);
  const url = `ws://127.0.0.1:${bus.port}`;
  const history = new MemoryHistory();
  // `run-node` hands the child the bus the host itself was started with, read from the environment.
  withEnv(t, { NODE_AGENT_BUS_URL: url, NODE_AGENT_TOKEN: credential });
  t.after(() => closeNodesService(who));
  t.after(() => bus.close());
  // `ctx.call(node, cap, args)` is the only door to history; the double is a table in memory.
  const call = async (_node: string, cap: string, args: ToolArgs): Promise<unknown> =>
    await history.call(cap, args);
  const node = new NodesNode(context(who, { call }), { restore: false });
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

test('a created node joins as the calling user own node, not as a shared one', async (t) => {
  const who = tenant();
  // The stack's normal case: `nodes` itself holds the bus token, so it is a shared node.
  const { bus } = await probe(t, who, token);

  assert.equal(
    await settled(() => bus.privateNodes.get(who)?.has('probe') === true),
    true,
    'the node run-node started is in the calling user space, where that user reaches it',
  );
  assert.equal(
    bus.envelopeNodes.has('probe'),
    false,
    'a created node is not a shared registration: the bus token must not be handed on',
  );
});

test('a published copy joins with the shared identity while no created node holds the name', async (t) => {
  const who = tenant();
  const { bus, url, node } = await probe(t, who, token);
  await settled(() => bus.privateNodes.get(who)?.has('probe') === true);

  // A name is one identity or the other: the development process has to go before the runtime can
  // start the published package, which it starts with the bus token and connects to the user table.
  await node.handle('kill-node', { name: 'probe' });
  assert.equal(
    await settled(() => bus.privateNodes.get(who)?.has('probe') !== true),
    true,
    'the stopped development process leaves the name',
  );

  const published = await register(url, token, 'probe');
  assert.equal(published.ok, true, `the published copy could not join: ${published.error ?? ''}`);
  assert.notEqual(bus.envelopeNodes.get('probe'), undefined, 'and it joined the shared table');
});

test('a nodes node that joined as one user own node hands that same identity on', async (t) => {
  const who = tenant();
  // An outside `nodes` (the reader's own machine, joined with their private credential): the only
  // credential it can mint for its own user is the one it already has.
  const { bus } = await probe(t, who, privateNodeToken(token, who));
  assert.equal(
    await settled(() => bus.privateNodes.get(who)?.has('probe') === true),
    true,
    'the created node joins the same user space as the nodes node that started it',
  );
});

test('a created node never inherits another user private credential', async (t) => {
  const owner = tenant();
  const caller = tenant();
  // The `nodes` node joined as `owner`'s own node; a different user calls it.
  const { bus } = await probe(t, caller, privateNodeToken(token, owner));

  await sleep(1_500);
  assert.notEqual(
    bus.privateNodes.get(owner)?.has('probe'),
    true,
    'the node joined under the credential of whoever started nodes, not of the user who called it',
  );
  assert.equal(bus.envelopeNodes.has('probe'), false, 'and it is not a shared registration either');
});
