#!/usr/bin/env node
// node-agent: the headless core as a process — one runtime, one shared bus, every node on it.
//
// The order is deliberate:
//
//   1. runtime starts and binds the bus
//   2. core and optional nodes start and register with that bus (global, not per user)
//   3. the deployment's user is created
//   4. that user is connected to the nodes this process started
//
// A node is a package with `dist/serve.js`; the runtime discovers its root by package name or node id,
// starts it as a worker and waits for its manifest to appear in the global registry. `NODE_AGENT_NODES`
// names extra nodes (comma separated); `NODE_AGENT_USER` names the deployment user. Core nodes are
// connected to a private runtime service user while they start, so system can call history before the
// deployment user exists.
//
//   NODE_AGENT_NODES=node-agent-webui node-agent
//
// The built-in proxy (src/proxy.ts) starts by default: one origin for the page, /events and /bus.
// NODE_AGENT_ACCESS_TOKEN adds the login page in front; unset on loopback leaves the door open.
//
// Stopping is SIGINT / SIGTERM, and nothing else.
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { privateNodeToken } from './bus/index.js';
import { RuntimeClient, RuntimeServer, UsageError, busArgsOrExit, busUsage } from './index.js';
import { LocalRuntime } from './local.js';
import { startMultiUserProxy, type ProxyMultiUserOptions } from './proxy_multi_user.js';
import { startProxy } from './proxy.js';
import type { ProxyHandle, ProxyOptions } from './proxy.js';

const RUNTIME_USAGE =
  '[--runtime-port <port>] [--runtime-token <token>] [--runtime-bind <host>] [--multi-user]';
const ARGS = busArgsOrExit('node-agent', {
  ownsBus: true,
  allowsRest: true,
  extra: RUNTIME_USAGE,
});
// --url names the proxy bind, the one public listener. The bus and the webui behind it are internal:
// both bind loopback on an OS-chosen port and are reached only through the proxy.
const PORT = 0;
const BIND = '127.0.0.1';

interface RuntimeApiConfig {
  readonly host: string;
  readonly port: number;
  readonly token: string;
}

/** The optional HTTP runtime API. The port is the switch; when it is set a service token is required. */
function runtimeApiConfig(
  rest: readonly string[],
  env: NodeJS.ProcessEnv,
): RuntimeApiConfig | null {
  let host = env.NODE_AGENT_RUNTIME_BIND?.trim() || '127.0.0.1';
  let portText = env.NODE_AGENT_RUNTIME_PORT?.trim() ?? '';
  let token = env.NODE_AGENT_RUNTIME_SERVICE_TOKEN?.trim() ?? '';
  let tokenFlag = false;

  for (let at = 0; at < rest.length; at += 1) {
    const arg = rest[at] ?? '';
    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = equals === -1 ? arg : arg.slice(0, equals);
    const inline = equals === -1 ? undefined : arg.slice(equals + 1);
    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = rest[at + 1];
      if (next === undefined) throw new UsageError(`${name} wants a value`);
      at += 1;
      return next;
    };
    if (name === '--runtime-port') portText = value();
    else if (name === '--runtime-token') {
      token = value();
      tokenFlag = true;
    } else if (name === '--runtime-bind') host = value();
    else throw new UsageError(`unknown option: ${arg}`);
  }

  if (portText === '') {
    if (tokenFlag) throw new UsageError('--runtime-token needs --runtime-port');
    return null;
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new UsageError(`--runtime-port wants a port, not "${portText}"`);
  if (token === '')
    throw new UsageError(
      'the runtime API needs --runtime-token or NODE_AGENT_RUNTIME_SERVICE_TOKEN',
    );
  if (host.trim() === '') throw new UsageError('--runtime-bind wants a host');
  return { host, port, token };
}

const MULTI_USER_ARG = ARGS.rest.includes('--multi-user');
let RUNTIME_API: RuntimeApiConfig | null;
try {
  RUNTIME_API = runtimeApiConfig(
    ARGS.rest.filter((arg) => arg !== '--multi-user'),
    process.env,
  );
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  console.error(`node-agent: ${error.message}`);
  console.error(busUsage('node-agent', RUNTIME_USAGE));
  process.exit(2);
}
// No store node here: this is the personal build, whose third-party nodes dial the local bus
// themselves (`npx @node-agent/sdk .`) instead of being published and connected through a store.
/** The package that runs the stack's setup once, after everything else is up. */
const INTRODUCE = 'node-agent-introduce';
const API_SERVER = 'node-agent-api-server';

const DEFAULT_NODES =
  '@node-agent/provider,node-agent-api-server,node-agent-notes,node-agent-files,node-agent-todo,node-agent-timer,node-agent-search,node-agent-introduce,node-agent-nodes';

interface NodeSpec {
  module: string;
}

function specsFrom(value: string): NodeSpec[] {
  const text = value.trim();
  if (text === '') return [];
  return text.split(',').map((item) => {
    const module = item.split(':')[0]?.trim() ?? '';
    if (module === '') throw new Error(`NODE_AGENT_NODES item "${item.trim()}" names no module`);
    return { module };
  });
}

function untilStopped(): Promise<void> {
  return new Promise((resolve) => {
    process.once('SIGINT', () => resolve());
    process.once('SIGTERM', () => resolve());
  });
}

/** Ask the OS for a page port when NODE_AGENT_WEBUI_PORT=0, so the proxy still has a fixed upstream. */
async function freePort(bind: string): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, bind, () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close((error) => (error === undefined ? resolve(port) : reject(error)));
    });
  });
}

/** NODE_AGENT_PROXY_*: loopback HTTP by default, because the browser is normally on this host. */
function proxyOptions(
  env: NodeJS.ProcessEnv,
  token: string,
  upstream: string,
  bus: string,
  bindFlag?: string,
  portFlag?: number,
): ProxyOptions {
  const bind = bindFlag?.trim() || env.NODE_AGENT_PROXY_BIND?.trim() || '127.0.0.1';
  const port = portFlag ?? Number(env.NODE_AGENT_PROXY_PORT ?? 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`NODE_AGENT_PROXY_PORT "${env.NODE_AGENT_PROXY_PORT}" is not a port`);
  }
  // Secure is opt-in: a login over plain loopback HTTP must still be able to set a cookie.
  const secure = env.NODE_AGENT_PROXY_SECURE === '1';
  return { token, upstream, bus, bind, port, secure };
}

async function main(): Promise<void> {
  let specs: NodeSpec[];
  try {
    specs = specsFrom(process.env.NODE_AGENT_NODES ?? DEFAULT_NODES);
  } catch (e: unknown) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }

  const localRuntime = new LocalRuntime({
    host: BIND,
    basePort: PORT,
    token: ARGS.token,
    logger: console,
  });

  // The server is the boundary: everything below starts nodes and creates users through the same
  // HTTP client a store or another process would use. It always binds loopback; a configured port
  // only makes it reachable to callers outside this process.
  const runtimeToken = RUNTIME_API?.token ?? randomBytes(24).toString('hex');
  const runtimeApi = new RuntimeServer({
    runtime: localRuntime,
    token: runtimeToken,
    host: RUNTIME_API?.host ?? '127.0.0.1',
    port: RUNTIME_API?.port ?? 0,
    logger: console,
  });
  let address;
  try {
    address = await runtimeApi.start();
    console.log(`runtime: ${address.url}`);
  } catch (error) {
    console.error(
      `runtime api failed to start: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
  const runtime = new RuntimeClient({ url: address.url, token: runtimeToken, logger: console });

  // 1. Runtime: bind the one bus every node and every user shares.
  let bus;
  try {
    bus = await runtime.launchBus({
      host: BIND,
      port: PORT,
      token: ARGS.token,
      superToken: process.env.NODE_AGENT_SUPER_TOKEN,
    });
  } catch (e: unknown) {
    await runtimeApi.stop();
    console.error(
      `runtime failed to start (port ${PORT}): ${e instanceof Error ? e.message : String(e)}`,
    );
    process.exit(1);
  }

  const names: string[] = [];
  const userId = process.env.NODE_AGENT_USER?.trim() || 'default';
  const userTenant = await runtime.tenant(userId);
  // The page advertises this, never the shared bus token: a node that presents it registers
  // privately in this user's space and therefore appears in this user's UI.
  const joinToken = privateNodeToken(bus.token, userTenant);

  // The door starts first: one origin for the page and `/bus`, and a fixed upstream the nodes and
  // the introduce page can be told before they launch. A page port of 0 is resolved here rather
  // than left to the webui, so there is no second source of truth to poll for.
  const accessToken = (process.env.NODE_AGENT_ACCESS_TOKEN ?? '').trim();
  let proxy: ProxyHandle | undefined;
  let proxyBusUrl: string | undefined;
  const pageHost = '127.0.0.1';
  const pagePort = await freePort(pageHost);
  const host = pageHost;
  // The webui trusts a signed tenant header from the door, not an identity in its own environment.
  const webuiSecret = randomBytes(32).toString('hex');

  // Resolve every requested name before starting any node, so a typo fails the whole start rather
  // than leaving half a stack behind. The client still launches by name; this is only a preflight.
  const core = ['history', 'agent', 'system', 'node-agent-webui'];
  const refs = [...new Set([...core, ...specs.map((spec) => spec.module)])];
  // The API listener is internal too; pick its port before the door so the door can route /v1 to it.
  const apiPort = refs.includes(API_SERVER) ? await freePort('127.0.0.1') : undefined;

  // Only the page node needs the deployment user's identity before its first call. Keep the switch
  // by node name so adding a special case stays local to the launch loop.
  const nodeEnv = (name: string): Record<string, string> => {
    if (name === INTRODUCE) {
      return {
        NODE_AGENT_USER_TENANT: userTenant,
        NODE_AGENT_JOIN_TOKEN: joinToken,
        ...(proxyBusUrl === undefined ? {} : { NODE_AGENT_PROXY_BUS_URL: proxyBusUrl }),
      };
    } else if (name === 'node-agent-webui') {
      return {
        // No identity in the process: the door signs one onto every request instead.
        NODE_AGENT_USER_TENANT: '',
        NODE_AGENT_WEBUI_SECRET: webuiSecret,
        // The page is always private behind the door. Pin the bind here rather than inheriting a
        // NODE_AGENT_WEBUI_BIND from the host shell, which must never expose the page directly.
        NODE_AGENT_WEBUI_BIND: '127.0.0.1',
        NODE_AGENT_WEBUI_PORT: String(pagePort),
      };
    } else if (name === API_SERVER) {
      return {
        NODE_AGENT_BUS_URL: bus.url,
        NODE_AGENT_TOKEN: bus.token,
        NODE_AGENT_API_BIND: '127.0.0.1',
        NODE_AGENT_API_PORT: String(apiPort ?? 0),
        ...(proxy === undefined ? {} : { NODE_AGENT_API_URL: proxy.url }),
      };
    } else if (name === 'node-agent-nodes' || name === 'nodes') {
      // `nodes` starts history projects and must ask the runtime to connect the caller's user
      // table to each child it starts. The service token stays inside this process's children.
      return {
        NODE_AGENT_RUNTIME_URL: address.url,
        NODE_AGENT_RUNTIME_SERVICE_TOKEN: runtimeToken,
      };
    } else {
      return {};
    }
  };

  try {
    // Resolve every requested name before starting any node, so a typo fails the whole start.
    for (const ref of refs) {
      if (!(await runtime.hasNode(ref))) throw new Error(`not a node package: ${ref}`);
    }

    try {
      const doorOptions: ProxyOptions = {
        ...proxyOptions(
          process.env,
          accessToken,
          `http://${host}:${pagePort}/`,
          bus.url,
          ARGS.bind?.host,
          ARGS.bind?.port,
        ),
        user: userTenant,
        userSecret: webuiSecret,
        api: apiPort === undefined ? undefined : `http://127.0.0.1:${apiPort}/`,
      };
      // Multi-user selection is opt-in: the base door has one fixed identity. With it on, `/user`
      // lists the runtime's users and `/user/<id>` selects one (an unknown name is a 404).
      const multiUser = MULTI_USER_ARG;
      const multiUserOptions: ProxyMultiUserOptions = {
        ...doorOptions,
        tenant: async (user) => {
          // Selecting a user never creates one: an unknown name is a 404, not a new space.
          const view = (await runtime.sessions()) as { users?: unknown };
          const known =
            Array.isArray(view.users) &&
            view.users.some(
              (row) =>
                typeof row === 'object' &&
                row !== null &&
                (row as { user?: unknown }).user === user,
            );
          if (!known) throw new Error(`no such user: ${user}`);
          return await runtime.tenant(user);
        },
        users: async () => {
          const view = (await runtime.sessions()) as { users?: unknown };
          if (!Array.isArray(view.users)) return [];
          return view.users
            .map((row) =>
              typeof row === 'object' && row !== null && 'user' in row
                ? String((row as { user?: unknown }).user ?? '')
                : '',
            )
            .filter((user) => user !== '');
        },
      };
      proxy = multiUser
        ? await startMultiUserProxy(multiUserOptions)
        : await startProxy(doorOptions);
      proxyBusUrl = `${proxy.url.replace(/^http/, 'ws')}/bus`;
      console.log(`proxy: ${proxy.url}`);
      console.log(`proxy bus: ${proxyBusUrl}`);
    } catch (e: unknown) {
      // Every external path goes through the door; a stack without it is not a running stack.
      throw new Error(`proxy failed to start: ${e instanceof Error ? e.message : String(e)}`);
    }

    // 2. Nodes: names only. LocalRuntime discovers the package root, whether it is bundled,
    // a workspace sibling, or a version the runtime installed for a user.
    let nodesName: string | undefined;
    for (const ref of refs) {
      const handle = await runtime.launchNode(ref, { env: nodeEnv(ref) });
      names.push(handle.name);
      if (ref === 'node-agent-nodes' || handle.name === 'nodes') nodesName = handle.name;
    }

    // 3. The deployment user exists only after the shared nodes do.
    await runtime.createUser(userId);

    // 4. Then grant that user every node this process started. The page node's setup is the page's
    // to run; a stack that is never visited stays uninitialized and says so on its page.
    for (const name of names) await runtime.connect(userId, name);

    // 5. Let `nodes` restore the project nodes it left marked running before the restart. This is
    // a request over the bus, not a runtime protocol change: the node reconciles its run registry
    // with runtime sessions and relaunches what is gone. `restore` stays `expose: false` for every
    // node; the runtime reaches it on its own super connection, which the bus does not authorize.
    if (nodesName !== undefined) {
      try {
        await localRuntime.serviceCall(userTenant, nodesName, 'restore', {}, 30_000);
      } catch (error) {
        console.warn(
          `nodes: startup recovery failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } catch (e: unknown) {
    await runtime.stopBus().catch(() => undefined);
    await runtimeApi.stop();
    console.error(`node-agent failed to come up: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }

  console.log(`bus: ${BIND}:${bus.port}`);
  console.log(`nodes: ${names.join(', ')}`);
  const session = (await runtime.sessions(userId)) as {
    nodes?: Array<{ name?: unknown }>;
  };
  const connected = (session.nodes ?? [])
    .map((node) => (typeof node.name === 'string' ? node.name : ''))
    .filter((name) => name !== '');
  console.log(`user: ${userId} -> ${connected.join(', ')}`);

  // The door is the only advertised origin. NODE_AGENT_ACCESS_TOKEN still controls whether a login
  // is required; it is deliberately not NODE_AGENT_TOKEN: that one is the bus credential and never
  // leaves this host.
  const connectUrl = proxy?.url;
  console.log('Ready to connect');
  if (connectUrl === undefined) {
    console.log('connect: no web UI enabled');
  } else {
    console.log(`connect: ${connectUrl}`);
  }

  await untilStopped();
  await proxy?.close();
  try {
    await runtime.stopBus();
  } finally {
    await runtimeApi.stop();
  }
}

await main();
process.exit(process.exitCode ?? 0);
