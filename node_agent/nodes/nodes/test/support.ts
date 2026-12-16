// One nodes node for a test, driven the way the bus drives it.
//
// The SDK host makes a node per invocation; the run registry lives in history (`state/runs`) and
// child processes are detached. A test kills any process it started explicitly, or its throwaway
// process group would outlive the test.
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NodeHost,
  WebSocketBusSession,
  nodeManifestOfPackage,
  type NodeContext,
  type ToolArgs,
} from '@node-agent/sdk';
import { Bus } from 'node-agent-bus';
import { RuntimeServer } from '@node-agent/runtime';
import { HistoryNode as HistoryNodeClass } from 'node-agent-history';
import { LocalRuntime } from '../../../node-agent/src/local.ts';
import NodesNode from '../src/index.ts';
import type { HistoryCall } from '../src/vfs.ts';

export { Bus, NodesNode };

export const repoRoot = fileURLToPath(new URL('..', import.meta.url));
export const token = 'nodes-test-token';
/** The runtime supervisor's credential: the only connection the bus lets change a user table. */
export const control = 'nodes-test-control';
/** The HTTP runtime credential nodes uses to ask the local runtime to start a project process. */
export const runtimeToken = 'nodes-runtime-test-token';

/** A tenant name no other test shares, so one test's processes cannot answer another's question. */
export function tenant(): string {
  return `test-${randomUUID()}`;
}

/** A NodeContext a test can hand the node: it never dials a bus itself, so `call` and `publish` are
 *  the two things a test that needs them has to replace (`{...context(tenant), call}`). */
export function context(id: string, over: Partial<NodeContext> = {}): NodeContext {
  return {
    nodeId: 'nodes',
    tenantId: id,
    from: 'test-caller',
    deadline: Date.now() + 60_000,
    signal: new AbortController().signal,
    call: async () => {
      throw new Error('this test has no bus to call through');
    },
    publish: () => {},
    fetch: globalThis.fetch,
    ...over,
  };
}

/** A node over a tenant of its own: the per-invocation instance the host makes. */
export function nodes(_t: unknown, over: Partial<NodeContext> = {}): NodesNode {
  return new NodesNode(context(tenant(), over));
}

/** Set environment variables for one test, and put them back afterwards: `run-node` reads the bus it
 *  hands a child node from the environment the host itself was started with. */
export function withEnv(
  t: { after: (fn: () => void) => void },
  values: Record<string, string>,
): void {
  const before = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(values)) {
    before.set(name, process.env[name]);
    process.env[name] = value;
  }
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

/** A local runtime that owns `bus` and serves the HTTP runtime API `run-node` calls. */
export async function withRuntime(
  t: { after: (fn: () => void | Promise<void>) => void },
  bus: Bus,
): Promise<{ runtime: LocalRuntime; url: string }> {
  const home = await mkdtemp(join(tmpdir(), 'nodes-runtime-test-'));
  const runtime = new LocalRuntime({ home, bus });
  const server = new RuntimeServer({ runtime, token: runtimeToken });
  const address = await server.start();
  withEnv(t, {
    NODE_AGENT_RUNTIME_URL: address.url,
    NODE_AGENT_RUNTIME_SERVICE_TOKEN: runtimeToken,
  });
  t.after(async () => {
    await server.stop();
    await runtime.stopAll();
    await rm(home, { recursive: true, force: true });
  });
  return { runtime, url: address.url };
}

/** The package mounted the way the store mounts it: package.json is the manifest, the SDK host makes
 *  one node per call, and a caller talks to it over a real bus. */
export async function hosted(
  t: { after: (fn: () => Promise<void>) => void },
  url: string,
  id = tenant(),
): Promise<{ host: NodeHost; id: string }> {
  const host = new NodeHost({
    definition: { manifest: nodeManifestOfPackage(repoRoot), Node: NodesNode },
    bus: new WebSocketBusSession(),
  });
  // The bus token makes this a shared registration (scope 'shared'), and a shared node is reachable
  // from a user space only after the runtime's control connection puts it in that user's table. That
  // is the identity a store-installed node has.
  await host.start(url, token);
  await connectUser(url, id, 'nodes');
  t.after(async () => {
    // A test that restarts a tenant stops its first host itself; stopping it twice is not an error.
    try {
      await host.stop();
    } catch {
      // already stopped
    }
  });
  return { host, id };
}

/** One call on a `user`'s table, as the runtime's control connection makes it: `connect {user,
 *  node}` is the only frame that lets a user space reach a shared node (`bus.ts`, onRegister and
 *  User.connect). A node cannot do it for itself, which is why a test needs it too. */
export async function connectUser(url: string, user: string, node: string): Promise<void> {
  const socket = new WebSocket(`${url}?token=${encodeURIComponent(control)}`);
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no answer from the bus control')), 5_000);
      socket.addEventListener('open', () => {
        socket.send(
          JSON.stringify({
            id: `connect-${node}`,
            type: 'connect',
            from: 'runtime-control',
            to: 'bus',
            tenantId: '*',
            deadline: Date.now() + 5_000,
            payload: { user, node },
          }),
        );
      });
      socket.addEventListener('message', (event) => {
        clearTimeout(timer);
        const frame = JSON.parse(String(event.data)) as {
          payload: { ok: boolean; error?: string };
        };
        if (frame.payload.ok) resolve();
        else reject(new Error(String(frame.payload.error)));
      });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('the bus refused the control connection'));
      });
    });
  } finally {
    socket.close();
  }
}

/** The manifest the real history node is hosted under in a test. */
const HISTORY_MANIFEST = {
  packageId: 'history',
  name: 'history',
  caps: {
    load: { type: 'object', properties: {} },
    save: { type: 'object', properties: {} },
    delete: { type: 'object', properties: {} },
    list: { type: 'object', properties: {} },
  },
  desc: 'History units: one per file',
  version: '1.0.0',
  publisher: 'test',
  icon: '<svg/>',
} as const;

/** One `HistoryNode` class over a SQLite file and one user, as the host builds it per call. */
function historyClass(db: string, user: string): typeof HistoryNodeClass {
  return class extends HistoryNodeClass {
    constructor(ctx: NodeContext) {
      super(ctx, db, user);
    }
  };
}

/** The history node the way the runtime hosts one: a shared node on the bus (`history` refuses
 *  private callers - it is shared infrastructure), put into `who`'s table by the control connection.
 *  `join(url, who)` and `close()` are all a test needs. */
export class HistoryNode {
  readonly db: string;
  readonly user: string;
  #host: NodeHost | null = null;

  constructor(db: string, user = 'maker') {
    this.db = db;
    this.user = user;
  }

  async join(url: string, who: string): Promise<void> {
    const host = new NodeHost({
      definition: { manifest: HISTORY_MANIFEST, Node: historyClass(this.db, this.user) },
      bus: new WebSocketBusSession(),
    });
    await host.start(url, token);
    await connectUser(url, who, 'history');
    this.#host = host;
  }

  async close(): Promise<void> {
    const host = this.#host;
    this.#host = null;
    await host?.stop();
  }
}

/** A caller on the bus, so a test speaks to the node as any other node does: one shared node of its
 *  own, calling on `who`'s table. */
export async function caller(
  url: string,
  who: string,
  name = 'caller',
): Promise<{
  name: string;
  call(address: string, args?: ToolArgs): Promise<{ ok: boolean; error?: string; value?: unknown }>;
  close(): Promise<void>;
}> {
  const session = new WebSocketBusSession();
  await session.connect(url, token);
  await session.register({
    packageId: name,
    name,
    caps: {},
    desc: 'test caller',
    version: '1.0.0',
    publisher: 'test',
    icon: '<svg/>',
  });
  return {
    name,
    call: async (address: string, args: ToolArgs = {}) => {
      const at = address.lastIndexOf('.');
      const result = await session.call({
        id: randomUUID(),
        type: 'call',
        to: address.slice(0, at),
        tenantId: who,
        deadline: Date.now() + 60_000,
        payload: { cap: address.slice(at + 1), args },
      });
      return result.payload;
    },
    close: async () => await session.close(),
  };
}

type Unit = { revision: number; meta: unknown; createdAt: string; updatedAt: string };

/** The history node as a table in memory: one unit per file, revisions included. */
export class MemoryHistory {
  readonly units = new Map<string, Unit>();

  call: HistoryCall = async (cap, args) => {
    const id = String(args.unitId ?? '');
    if (cap === 'list') {
      return { units: [...this.units.keys()].map((unitId) => ({ unitId, revision: 1 })) };
    }
    if (cap === 'load') return { unit: this.units.get(id) ?? null };
    if (cap === 'delete') {
      const current = this.units.get(id);
      if (current?.revision !== args.expectedRevision) throw new Error('revision conflict');
      this.units.delete(id);
      return 'persistent unit deleted';
    }
    if (cap === 'save') {
      const current = this.units.get(id);
      const expected = args.expectedRevision;
      if (expected !== undefined && (current?.revision ?? 0) !== expected)
        throw new Error('revision conflict');
      const revision = (current?.revision ?? 0) + 1;
      const now = new Date(Date.now() + revision).toISOString();
      const unit = {
        revision,
        meta: args.meta,
        createdAt: current?.createdAt ?? now,
        updatedAt: now,
      };
      this.units.set(id, unit);
      return { unit };
    }
    throw new Error(`unexpected ${cap}`);
  };
}
