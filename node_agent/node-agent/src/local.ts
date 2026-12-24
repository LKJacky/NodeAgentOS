// LocalRuntime: one shared bus, and one worker thread per node in this process by default.
//
// Nodes are global. A user is a table on the bus (which nodes it may use), not a second copy of the
// processes. `connect` ensures the shared node exists and adds it to that user's table; `disconnect`
// only removes the table entry and leaves the node and the runtime-owned bus running.
import { spawn, type ChildProcess } from 'node:child_process';
import {
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  symlinkSync,
  readdirSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { WebSocketBusSession, type NodeManifest } from '@node-agent/sdk';
import { Bus, SERVICE_TENANT } from './bus/index.js';
import { callNode } from './call_node.js';
import {
  RuntimeError,
  nodeName,
  userName,
  type BusHandle,
  type BusOptions,
  type Env,
  type NodeHandle,
  type NodeOptions,
  type Runtime,
  type RuntimeLogger,
  type RuntimeServerOptions,
  type RuntimeState,
  type UserHandle,
} from './runtime/index.js';

/** How the `nodes` node names a run-node child: the cloud runtime keys those apart from published
 *  nodes by this prefix (and puts the tenant under it). A local runtime keeps one node table, where
 *  a project child sits under its own name, so `private.reactview` means the node `reactview`. */
const PRIVATE_NODE = 'private.';

/** The node name behind a runtime name: drops the `private.` prefix the `nodes` node adds. */
function localNodeName(value: string): string {
  return value.startsWith(PRIVATE_NODE) ? value.slice(PRIVATE_NODE.length) : value;
}

/** Conventional source entries of a history project whose package points at a built dist/. */
const SOURCE_ENTRIES = [
  'src/index.ts',
  'src/index.mjs',
  'src/index.js',
  'src/index.cjs',
  'index.ts',
  'index.mjs',
  'index.js',
  'index.cjs',
] as const;

interface ProcessRecord {
  /** A child process, or a worker thread when the runtime is in one-process mode. */
  readonly child: ChildProcess | Worker;
  readonly worker?: Worker;
  /** Null for a sandboxed entry whose stdout/stderr go straight to its log file. */
  readonly log: ReturnType<typeof createWriteStream> | null;
  output: string;
  exitCode: number | null;
  exited: Promise<void>;
}

/** The manifest a super call registers under: it is not a node anyone calls, only the caller name a
 *  capability sees on the runtime's own requests. */
function runtimeSuperManifest(): NodeManifest {
  return {
    packageId: 'runtime',
    name: `runtime-super-${randomUUID().replace(/-/g, '').slice(0, 8)}`,
    caps: {},
    desc: 'the runtime supervisor',
    version: '0.0.0',
    publisher: 'node-agent',
    icon: '<svg xmlns="http://www.w3.org/2000/svg"/>',
  };
}

interface BusRecord {
  readonly bus: Bus;
  /** The runtime's own credential: the bus's super token skips node-to-node authorization, so the
   *  runtime reaches hooks its nodes keep `expose: false`. Minted here when the deployment did not
   *  bring one, and never handed out with the bus handle. */
  readonly superToken: string;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly token: string;
  state: RuntimeState;
  handle: BusHandle;
}

interface NodeRecord extends ProcessRecord {
  /** The live process record; `output` above is a snapshot and does not update. */
  readonly outputRef: ProcessRecord;
  readonly name: string;
  readonly version: string;
  readonly dir: string;
  state: RuntimeState;
  handle: NodeHandle;
  /** True once the runtime itself asked this process to stop (a stack shutdown or an explicit
   *  stop), so a reader can tell that exit from the node choosing to exit. */
  stopping?: boolean;
  /** True for a throwaway history project; only projects may be replaced by another launch. */
  project?: boolean;
}

function envStrings(env: Env | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {}))
    if (typeof value === 'string') out[key] = value;
  return out;
}

/** The message of an error, whatever it was thrown as. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function tail(text: string, limit = 1200): string {
  return text.length <= limit ? text : text.slice(-limit);
}

/** A port the bus can listen on: 0 asks the OS, otherwise scan from the base. */
async function allocatePort(host: string, base = 0, span = 100): Promise<number> {
  const { createServer } = await import('node:net');
  const listen = (port: number): Promise<number | null> =>
    new Promise((resolve) => {
      const server = createServer();
      server.once('error', () => resolve(null));
      server.listen(port, host, () => {
        const address = server.address();
        const picked = typeof address === 'object' && address !== null ? address.port : port;
        server.close(() => resolve(picked));
      });
    });
  if (base <= 0) {
    const picked = await listen(0);
    if (picked === null) throw new RuntimeError('bus_start_failed', 'could not allocate a port');
    return picked;
  }
  for (let port = base; port < base + Math.max(1, span); port += 1) {
    const picked = await listen(port);
    if (picked !== null) return picked;
  }
  throw new RuntimeError('bus_start_failed', `no free port in ${base}..${base + span - 1}`);
}

function nodeAgentRoot(): string {
  return resolve(process.env.NODE_AGENT_HOME?.trim() || join(homedir(), '.node_agent'));
}

/** Runtime-owned state (user homes, installed packages, bus logs) lives beside node data, under
 *  `<node-agent-home>/runtime`. An explicit option remains for tests and embedders. */
function runtimeRoot(explicit?: string): string {
  return explicit === undefined ? join(nodeAgentRoot(), 'runtime') : resolve(explicit);
}

/** Is `target` the same as `root` or inside it? Resolved paths only. */
function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Leave the exit outcome where the caller can read it: a sandboxed entry is a detached child, and
 *  its owner has only its pid and directory. */
function writeExitFile(
  file: string,
  exitCode: number | null,
  signal: NodeJS.Signals | null,
  stopped: boolean,
): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ exitCode, signal, stopped }));
  } catch {
    // The caller has already removed the throwaway directory, or the disk refused the write.
  }
}

export interface LocalRuntimeOptions extends RuntimeServerOptions {
  /** An already-listening bus to own instead of launching one (embedders and tests). */
  bus?: Bus;
}

/** Node's permission-model flags shared by every runtime launch: read the package and SDK, write
 *  only the node's own home, and open the bus socket. The built-ins that own worker threads get
 *  `--allow-worker`; only the shell gets `--allow-child-process`, because spawning is its job. */
function sandboxArgs(options: {
  read: readonly string[];
  write: readonly string[];
  allowWorker?: boolean;
  allowChildProcess?: boolean;
}): string[] {
  const args = ['--permission'];
  for (const path of new Set(options.read)) args.push(`--allow-fs-read=${resolve(path)}`);
  for (const path of new Set(options.write)) args.push(`--allow-fs-write=${resolve(path)}`);
  args.push('--allow-net');
  if (options.allowWorker === true) args.push('--allow-worker');
  if (options.allowChildProcess === true) args.push('--allow-child-process');
  args.push('--disable-warning=ExperimentalWarning');
  return args;
}

function sdkRoot(): string {
  return resolve(dirname(createRequire(import.meta.url).resolve('@node-agent/sdk')), '..');
}

/** The shell is the one node whose job is to spawn commands; its configured root is also the one
 *  path it may read and write outside its package. */
function shellSandboxPaths(env: Record<string, string>): { read: string[]; write: string[] } {
  const configured = (env.NODE_AGENT_SHELL_ROOT ?? env.NODE_AGENT_WORKSPACE ?? '').trim();
  return configured === '' ? { read: [], write: [] } : { read: [configured], write: [configured] };
}

function startProcess(
  command: string,
  args: readonly string[],
  env: Record<string, string>,
  logPath: string,
): ProcessRecord {
  mkdirSync(dirname(logPath), { recursive: true });
  const log = createWriteStream(logPath, { flags: 'a' });
  const child = spawn(command, [...args], {
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => (resolveExit = resolve));
  const record: ProcessRecord = { child, log, output: '', exitCode: null, exited };
  const keep = (chunk: Buffer): void => {
    const text = chunk.toString('utf8');
    record.output = tail(record.output + text, 16_000);
    log.write(chunk);
  };
  child.once('exit', (code) => {
    record.exitCode = code;
    resolveExit();
  });
  child.once('error', (error) => {
    record.output = tail(`${record.output}${error.message}\n`, 16_000);
    log.write(`${error.message}\n`);
    if (record.exitCode === null) record.exitCode = 1;
    resolveExit();
  });
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  return record;
}

/** Start one node as a worker thread: same OS process, its own module graph and event loop. */
function startWorker(
  entry: string,
  args: readonly string[],
  env: Record<string, string>,
  logPath: string,
  execArgv: readonly string[] = [],
): ProcessRecord {
  mkdirSync(dirname(logPath), { recursive: true });
  const log = createWriteStream(logPath, { flags: 'a' });
  const worker = new Worker(entry, {
    argv: [...args],
    env: {
      ...env,
      // A debugger attached to the parent must not also attach to every node worker.
      NODE_OPTIONS: '',
      VSCODE_INSPECTOR_OPTIONS: '',
    },
    execArgv: [...execArgv],
    stdin: false,
    stdout: true,
    stderr: true,
  });
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => (resolveExit = resolve));
  const record: ProcessRecord = { child: worker, worker, log, output: '', exitCode: null, exited };
  const keep = (chunk: Buffer): void => {
    const text = chunk.toString('utf8');
    record.output = tail(record.output + text, 16_000);
    log.write(chunk);
  };
  worker.stdout?.on('data', keep);
  worker.stderr?.on('data', keep);
  worker.once('exit', (code) => {
    record.exitCode = code;
    resolveExit();
  });
  worker.once('error', (error: unknown) => {
    const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
    record.output = tail(`${record.output}${text}\n`, 16_000);
    log.write(`${text}\n`);
    if (record.exitCode === null) record.exitCode = 1;
    resolveExit();
  });
  return record;
}

async function stopProcess(record: ProcessRecord): Promise<void> {
  if (record.exitCode !== null) {
    record.log?.end();
    return;
  }
  const exited = record.exited;
  if (record.worker !== undefined) {
    await record.worker.terminate();
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 3_000))]);
    record.log?.end();
    return;
  }
  const child = record.child as ChildProcess;
  const pid = child.pid;
  try {
    if (pid !== undefined) process.kill(-pid, 'SIGTERM');
    else child.kill('SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
  const timeout = new Promise<void>((resolve) => setTimeout(resolve, 3_000));
  await Promise.race([exited, timeout]);
  if (record.exitCode === null) {
    try {
      if (pid !== undefined) process.kill(-pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch {
      // already gone
    }
    await exited;
  }
  record.log?.end();
}

/** Resolve a package name or a package root to the directory holding package.json. */
function packageRoot(ref: string): string {
  const direct = resolve(ref);
  if (existsSync(join(direct, 'package.json'))) return direct;
  try {
    const require = createRequire(import.meta.url);
    let root = dirname(require.resolve(ref));
    while (!existsSync(join(root, 'package.json'))) {
      const parent = dirname(root);
      if (parent === root) break;
      root = parent;
    }
    if (existsSync(join(root, 'package.json'))) return root;
  } catch {
    // fall through to the workspace sibling
  }
  const sibling = fileURLToPath(new URL(`../../${ref}`, import.meta.url));
  if (existsSync(join(sibling, 'package.json'))) return sibling;
  if (!ref.includes('/') && !ref.startsWith('.')) {
    try {
      return packageRoot(`node-agent-${ref}`);
    } catch {
      // fall through
    }
  }
  throw new RuntimeError('node_start_failed', `not a node package: ${ref}`);
}

function packageEntry(root: string): string {
  const built = join(root, 'dist', 'serve.js');
  if (existsSync(built)) return built;
  try {
    const json = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { main?: unknown };
    if (typeof json.main === 'string' && json.main !== '') return join(root, json.main);
  } catch {
    // fall through to the error below
  }
  throw new RuntimeError('node_start_failed', `node entry does not exist under ${root}`);
}

function manifestVersion(root: string): string {
  try {
    const json = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      version?: unknown;
    };
    return typeof json.version === 'string' ? json.version : '';
  } catch {
    return '';
  }
}

function manifestName(root: string): string {
  try {
    const json = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      name?: unknown;
      node?: { id?: unknown };
    };
    const id = json.node?.id;
    if (typeof id === 'string' && id !== '') return nodeName(id);
    if (typeof json.name === 'string' && json.name !== '') return nodeName(json.name);
  } catch {
    // fall through
  }
  throw new RuntimeError('invalid_node', `package has no node.id: ${root}`);
}

async function waitForNode(
  bus: Bus,
  name: string,
  record: ProcessRecord,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (bus.envelopeNodes.has(name)) return;
    if (record.exitCode !== null)
      throw new RuntimeError('node_start_failed', `${name} exited with ${record.exitCode}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new RuntimeError('node_start_failed', `${name} did not register within ${timeoutMs}ms`);
}

export interface LocalNode {
  /** Bus/node id from package.json's `node.id`. */
  readonly name: string;
  /** Package name, so both `history` and `node-agent-history` resolve. */
  readonly package: string;
  readonly version: string;
  readonly dir: string;
}

export class LocalRuntime implements Runtime {
  /** One node launch at a time: two users asking at startup must not spawn the same shared node twice. */
  private launchQueue: Promise<void> = Promise.resolve();
  private readonly options: LocalRuntimeOptions;
  private readonly logger?: RuntimeLogger;
  private busRecord: BusRecord | undefined;
  private readonly nodes = new Map<string, NodeRecord>();
  private readonly knownUsers = new Set<string>();

  constructor(options: LocalRuntimeOptions = {}) {
    this.options = options;
    this.logger = options.logger;
    if (options.bus !== undefined) this.busRecord = this.adoptBus(options.bus);
  }

  private adoptBus(bus: Bus): BusRecord {
    const record: BusRecord = {
      bus,
      host: new URL(bus.url).hostname,
      port: bus.port,
      url: bus.url,
      token: bus.token,
      superToken: bus.superToken,
      state: 'running',
      handle: undefined as unknown as BusHandle,
    };
    record.handle = {
      kind: 'bus',
      host: record.host,
      port: record.port,
      url: record.url,
      token: record.token,
      pid: process.pid,
      get state() {
        return record.state;
      },
      stop: async () => await this.stopBus(),
    };
    return record;
  }

  /** The shared bus, once it is listening. Used by the process entry to print its user table. */
  get bus(): Bus | undefined {
    return this.busRecord?.bus;
  }

  private home(user: string): string {
    const root = runtimeRoot(this.options.home);
    const users = join(root, 'users');
    const dir = join(users, userName(user));
    if (!dir.startsWith(users + '/'))
      throw new RuntimeError('invalid_user', `user home escapes the runtime root: ${user}`);
    mkdirSync(join(dir, 'logs'), { recursive: true });
    return dir;
  }

  private nodeHome(name: string): string {
    // Node-owned durable files live under the node-agent home, not the runtime's own user/package
    // home: `<node-agent-home>/<node-name>/`. The runtime only creates the log directory here; a node
    // owns everything else below it.
    const root = nodeAgentRoot();
    const dir = join(root, nodeName(name));
    if (!dir.startsWith(root + '/'))
      throw new RuntimeError('invalid_node', `node home escapes the node-agent home: ${name}`);
    mkdirSync(join(dir, 'logs'), { recursive: true });
    return dir;
  }

  /** The bus never sees a display name: it sees a stable digest of the name. */
  private busId(user: string): string {
    return user === SERVICE_TENANT ? SERVICE_TENANT : this.busUser(user);
  }

  /** A caller may name a reader by bus tenant (the opaque history token) or by its user name.
   *  Children started by `nodes` only know the tenant passed in their call envelope. */
  private resolveUser(user: string): string {
    const text = user.trim();
    if (text === '' || this.knownUsers.has(text)) return text;
    if (this.busRecord === undefined) return text;
    for (const known of this.knownUsers) {
      if (this.busId(known) === text) return known;
    }
    return text;
  }

  /** A user's table id on the bus. Tests sometimes hand the bus a raw user id; accept that already
   *  existing space before deriving the runtime's hashed tenant. */
  private busSpaceFor(user: string): string {
    const who = this.resolveUser(user);
    const bus = this.busRecord?.bus;
    if (bus !== undefined && bus.users.has(who)) return who;
    return this.busId(who);
  }

  async tenant(user: string): Promise<string> {
    return this.busUser(user);
  }

  async hasNode(node: string): Promise<boolean> {
    try {
      this.resolveNode(node);
      return true;
    } catch {
      return false;
    }
  }

  async output(node: string): Promise<string | undefined> {
    return this.nodeOutput(node);
  }

  busUser(user: string): string {
    userName(user);
    if (this.busRecord === undefined)
      throw new RuntimeError('bus_not_running', 'the bus is not running');
    return createHash('sha256').update(`node-agent\0${user}`).digest('hex');
  }

  private tokenFor(): string {
    const token = this.options.token;
    if (typeof token === 'string' && token !== '') return token;

    // Keep a generated token under the runtime home (0600) so credentials derived from it - private
    // node join tokens and the remote history bearer - stay stable across a restart. An explicit
    // NODE_AGENT_TOKEN still wins and is never written here.
    const directory = runtimeRoot(this.options.home);
    const file = join(directory, 'bus-token');
    try {
      const kept = readFileSync(file, 'utf8').trim();
      if (kept !== '') return kept;
    } catch {
      // first start, or an unreadable file: generate one below
    }

    const generated = `runtime-${randomUUID()}`;
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(file, `${generated}\n`, { mode: 0o600 });
    } catch (error) {
      throw new RuntimeError(
        'bus_start_failed',
        `cannot persist the runtime bus token at ${file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return generated;
  }

  /** Every node package this machine has: the bundled core, workspace siblings, and packages the
   *  runtime has installed for any user. A launch by `history` or `node-agent-history` finds it. */
  async discoverNodes(): Promise<LocalNode[]> {
    const found = new Map<string, LocalNode>();
    for (const root of this.candidateRoots()) this.scanNodes(root, found, 0);
    return [...new Map([...found.values()].map((node) => [node.dir, node])).values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }

  private candidateRoots(): string[] {
    const here = dirname(fileURLToPath(import.meta.url));
    return [
      join(here, 'nodes'),
      fileURLToPath(new URL('../../nodes', import.meta.url)),
      join(runtimeRoot(this.options.home), 'packages'),
    ];
  }

  private scanNodes(root: string, found: Map<string, LocalNode>, depth: number): void {
    if (depth > 4) return;
    let entries: Dirent<string>[];
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((entry) => entry.isFile() && entry.name === 'package.json')) {
      this.addNode(root, found);
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        this.scanNodes(join(root, entry.name), found, depth + 1);
      }
    }
  }

  private addNode(root: string, found: Map<string, LocalNode>): void {
    try {
      const json = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
        name?: unknown;
        version?: unknown;
        node?: { id?: unknown };
      };
      const id = json.node?.id;
      if (typeof id !== 'string' || id === '') return;
      const pkg = typeof json.name === 'string' ? json.name : id;
      const node: LocalNode = {
        name: nodeName(id),
        package: pkg,
        version: typeof json.version === 'string' ? json.version : '',
        dir: root,
      };
      found.set(node.dir, node);
      found.set(node.name, node);
      found.set(node.package, node);
      if (node.package.startsWith('node-agent-'))
        found.set(node.package.slice('node-agent-'.length), node);
    } catch {
      // not a readable node package
    }
  }

  /** Resolve a package name, node id or package root to the directory holding package.json. */
  resolveNode(ref: string): string {
    const direct = resolve(ref);
    if (existsSync(join(direct, 'package.json'))) return direct;
    const cache = new Map<string, LocalNode>();
    for (const root of this.candidateRoots()) this.scanNodes(root, cache, 0);
    const found = cache.get(ref) ?? cache.get(`node-agent-${ref}`);
    if (found !== undefined) return found.dir;
    return packageRoot(ref);
  }

  async launchBus(options: BusOptions = {}): Promise<BusHandle> {
    const current = this.busRecord;
    if (current !== undefined && current.state === 'running') return current.handle;

    const host = options.host ?? this.options.host ?? '127.0.0.1';
    const port =
      options.port ?? (await allocatePort(host, this.options.basePort, this.options.portSpan));
    const token = options.token ?? this.tokenFor();
    // The runtime's own credential. A super connection skips the node-to-node permission table, which
    // is how the runtime calls the hooks its nodes keep `expose: false`; it stays inside this
    // process (the handle carries the shared token only).
    const superToken = options.superToken?.trim() || randomUUID().replace(/-/g, '');
    const bus = new Bus(token, '', {}, superToken);
    try {
      await bus.listen(port, host);
    } catch (error) {
      throw new RuntimeError(
        'bus_start_failed',
        `could not start the bus on ${host}:${port}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const record: BusRecord = {
      bus,
      host,
      port: bus.port,
      url: bus.url,
      token,
      superToken,
      state: 'running',
      handle: undefined as unknown as BusHandle,
    };
    record.handle = {
      kind: 'bus',
      host: record.host,
      port: record.port,
      url: record.url,
      token: record.token,
      pid: process.pid,
      get state() {
        return record.state;
      },
      stop: async () => await this.stopBus(),
    };
    this.busRecord = record;
    this.logger?.info(`bus: ${record.url}`);
    return record.handle;
  }

  async stopBus(): Promise<void> {
    for (const node of [...this.nodes.values()]) await this.stopNode(node.name);
    const record = this.busRecord;
    if (record === undefined) return;
    record.state = 'stopped';
    record.bus.close();
    this.busRecord = undefined;
  }

  async launchNode(node: string, options: NodeOptions = {}): Promise<NodeHandle> {
    const run = this.launchQueue.then(() => this.launchNodeNow(node, options));
    this.launchQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async launchNodeNow(node: string, options: NodeOptions = {}): Promise<NodeHandle> {
    if (options.dir?.startsWith('nodes://') === true)
      return await this.launchNodesUrlNow(options.dir, options);
    const root = this.resolveNode(options.dir ?? node);
    const name = nodeName(options.name ?? manifestName(root));
    const version = manifestVersion(root);
    const existing = this.nodes.get(name);
    if (existing !== undefined && existing.state === 'running' && existing.exitCode === null)
      return existing.handle;

    const bus = await this.launchBus();
    const entry = packageEntry(root);

    const dir = this.nodeHome(name);
    const env: Record<string, string> = {
      ...process.env,
      ...envStrings(this.options.env),
      ...envStrings(options.env),
      NODE_AGENT_BUS_URL: bus.url,
      NODE_AGENT_TOKEN: bus.token,
      // The history node files units under its bearer, so that credential must survive a runtime
      // restart even though the bus token is deliberately random per start.
      NODE_AGENT_HISTORY_TOKEN:
        process.env.NODE_AGENT_HISTORY_TOKEN?.trim() ||
        process.env.NODE_AGENT_TOKEN?.trim() ||
        bus.token,
      // The bus has one envelope protocol; packages built against the older SDK default must
      // still use its WebSocket session, not the removed legacy handshake.
      NODE_AGENT_TRANSPORT: 'websocket',
      NODE_AGENT_TENANT: SERVICE_TENANT,
      NODE_AGENT_NODE_NAME: name,
    };
    const shellPaths = name === 'shell' ? shellSandboxPaths(env) : { read: [], write: [] };
    // A package can live in the workspace while its dependencies are hoisted to any parent
    // node_modules. Allow the SDK's parent chain as read-only roots, not just the package.
    const dependencyRoots = [
      resolve(sdkRoot(), '../..'),
      resolve(sdkRoot(), '../../..'),
      resolve(sdkRoot(), '../../../..'),
    ];
    const sandbox = sandboxArgs({
      read: [root, sdkRoot(), ...dependencyRoots, dir, ...shellPaths.read],
      write: [dir, ...shellPaths.write],
      // Only the two built-ins that own worker threads get this; a third-party package that
      // needs one should ask for it explicitly rather than every node weakening the model.
      allowWorker: name === 'history' || name === 'agent',
      allowChildProcess: name === 'shell',
    });
    let record: ProcessRecord;
    try {
      record =
        (this.options.isolation ?? 'worker') === 'worker'
          ? startWorker(entry, options.args ?? [], env, join(dir, 'logs', `${name}.log`), sandbox)
          : startProcess(
              this.options.nodeBinary ?? process.execPath,
              [...sandbox, entry, ...(options.args ?? [])],
              env,
              join(dir, 'logs', `${name}.log`),
            );
    } catch (error) {
      throw new RuntimeError(
        'spawn_failed',
        `could not spawn ${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const nodeRecord: NodeRecord = {
      ...record,
      outputRef: record,
      name,
      version,
      dir: root,
      state: 'starting',
      handle: undefined as unknown as NodeHandle,
    };
    nodeRecord.handle = {
      kind: 'node',
      name,
      version,
      dir: root,
      pid: nodeRecord.worker === undefined ? (nodeRecord.child as ChildProcess).pid : process.pid,
      get state() {
        return nodeRecord.state;
      },
      stop: async () => await this.stopNode(name),
    };
    this.nodes.set(name, nodeRecord);

    try {
      await waitForNode(this.busRecord!.bus, name, nodeRecord);
      this.busRecord!.bus.user(SERVICE_TENANT, true)!.connect(name);
    } catch (error) {
      nodeRecord.state = 'failed';
      this.nodes.delete(name);
      await stopProcess(nodeRecord);
      throw new RuntimeError(
        'node_start_failed',
        `${error instanceof Error ? error.message : String(error)}\n${tail(nodeRecord.output)}`,
      );
    }
    nodeRecord.state = 'running';
    this.logger?.info(`node ${name}: ${nodeRecord.worker === undefined ? 'pid' : 'worker'}`);
    return nodeRecord.handle;
  }

  /** Resolve `nodes://<tenant>/<project>` by asking the nodes node for the project files, then
   *  materialise the downloaded package on the runtime's own disk and run it through the same
   *  sandbox path as a local development project. */
  private async launchNodesUrlNow(dir: string, options: NodeOptions): Promise<NodeHandle> {
    const match = /^nodes:\/\/([^/]+)\/([^/?#]+)$/.exec(dir);
    if (match === null)
      throw new RuntimeError('invalid_node', `dir must be nodes://<tenant>/<project>, got ${dir}`);
    const tenant = decodeURIComponent(match[1] ?? '');
    const project = decodeURIComponent(match[2] ?? '');
    if (tenant === '') throw new RuntimeError('invalid_node', 'nodes:// URL needs a tenant');
    nodeName(project);
    const name = nodeName(options.name?.trim() || project);
    const files = await this.fetchNodesProject(tenant, project);
    // A history project is a development copy, even when its package.json was written for a
    // published build (node.entry = dist/...). If that build is absent, point the temporary
    // manifest at the conventional source entry so the SDK can start it.
    if (files['package.json'] !== undefined) {
      let manifest: Record<string, unknown>;
      try {
        const parsed = JSON.parse(files['package.json']) as unknown;
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
          throw new Error('package.json must be an object');
        manifest = parsed as Record<string, unknown>;
      } catch (error) {
        throw new RuntimeError(
          'invalid_node',
          `project package.json is not valid: ${errorText(error)}`,
        );
      }
      const block =
        typeof manifest.node === 'object' && manifest.node !== null && !Array.isArray(manifest.node)
          ? (manifest.node as Record<string, unknown>)
          : {};
      const declared = typeof block.entry === 'string' ? block.entry : '';
      if (declared === '' || files[declared] === undefined) {
        const source = SOURCE_ENTRIES.find((entry) => files[entry] !== undefined);
        if (source !== undefined) {
          delete manifest.bin;
          files['package.json'] = JSON.stringify({
            ...manifest,
            node: { ...block, entry: source },
          });
        }
      }
    }
    const root = await mkdtemp(join(tmpdir(), 'node-agent-project-'));
    try {
      for (const [relative, content] of Object.entries(files)) {
        if (typeof content !== 'string')
          throw new RuntimeError('invalid_node', `file ${relative} must be text`);
        const target = resolve(root, relative);
        if (!isInside(root, target))
          throw new RuntimeError('invalid_node', `project path escapes its root: ${relative}`);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content, 'utf8');
      }
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      if (error instanceof RuntimeError) throw error;
      throw new RuntimeError('invalid_node', `could not materialise project: ${errorText(error)}`);
    }
    try {
      return await this.launchProjectNow(root, name, options);
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      throw error;
    }
  }

  /** Call one capability as the runtime itself. The call goes out on a super connection, which
   *  the bus does not put through node-to-node authorization: this is how the runtime reaches its
   *  own hooks (capabilities its nodes keep `expose: false`, such as `nodes.restore`), and why no
   *  sibling can reach them. */
  async serviceCall<T = unknown>(
    tenant: string,
    node: string,
    cap: string,
    args: Record<string, unknown> = {},
    deadlineMs = 30_000,
  ): Promise<T> {
    const record = this.busRecord;
    if (record === undefined || record.superToken === '')
      throw new RuntimeError('bus_not_running', 'no bus is running with a super credential');
    const session = new WebSocketBusSession();
    try {
      await session.connect(record.url, record.superToken);
      await session.register(runtimeSuperManifest());
      const result = await session.call({
        id: randomUUID(),
        type: 'call',
        to: node,
        tenantId: tenant,
        deadline: Date.now() + deadlineMs,
        payload: { cap, args },
      });
      if (!result.payload.ok) throw new Error(result.payload.error);
      return result.payload.value as T;
    } finally {
      await session.close().catch(() => undefined);
    }
  }

  /** Fetch the files of one project from the nodes node on the bus, as the caller's tenant. */
  private async fetchNodesProject(
    tenant: string,
    project: string,
  ): Promise<Record<string, string>> {
    const listed = await this.callNodes<string>(tenant, 'glob', { path: project, pattern: '**' });
    const relative = listed
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && line !== '(no matches)');
    if (relative.length === 0)
      throw new RuntimeError('node_start_failed', `nodes://${tenant}/${project} has no files`);
    const files: Record<string, string> = {};
    for (const listedPath of relative) {
      const full = listedPath.startsWith(`${project}/`) ? listedPath : `${project}/${listedPath}`;
      const rel = full.slice(project.length + 1);
      if (rel === '' || rel.startsWith('/') || rel.includes('\\') || rel.split('/').includes('..'))
        throw new RuntimeError('invalid_node', `nodes returned an unsafe path: ${listedPath}`);
      const value = await this.callNodes<unknown>(tenant, 'read', { path: full });
      if (typeof value !== 'string')
        throw new RuntimeError('node_start_failed', `nodes.read did not return text for ${rel}`);
      files[rel] = value;
    }
    return files;
  }

  /** One capability call to a node on this runtime's bus, from a temporary service node. */
  private async callNodes<T>(
    tenant: string,
    cap: string,
    args: Record<string, unknown>,
  ): Promise<T> {
    const bus = await this.launchBus();
    // The caller's tenant space exists once it is connected; launch can run first, so make sure
    // the bus has the space before asking it to route a call there.
    this.busRecord?.bus.user(tenant, true);
    try {
      return await callNode<T>(bus, tenant, 'nodes', cap, args);
    } catch (error) {
      throw new RuntimeError(
        'node_start_failed',
        `nodes ${cap} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Launch one throwaway project under Node's permission sandbox. It uses the same node table
   *  and NodeHandle as a package launch, but has no installed manifest and does not wait for bus
   *  registration: `connect` follows once the child is on the bus, and the exit outcome is written
   *  beside the log for the caller to read after the process is gone. */
  private async launchProjectNow(
    root: string,
    name: string,
    options: NodeOptions,
  ): Promise<NodeHandle> {
    const existing = this.nodes.get(name);
    if (existing !== undefined) {
      if (existing.project !== true)
        throw new RuntimeError('invalid_node', `node ${name} is already a shared node`);
      await this.stopNode(name);
    }

    const bus = await this.launchBus();
    const home = join(root, '.home');
    const tmp = join(root, '.tmp');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    const env: Record<string, string> = {
      ...envStrings(options.env),
      PATH: process.env.PATH ?? '',
      HOME: home,
      TMPDIR: tmp,
      NODE_AGENT_BUS_URL: bus.url,
      NODE_AGENT_TOKEN: bus.token,
      // Like every shared node, the project registers under the service tenant; the caller's
      // access is granted afterwards by `connect`, not baked into the child's environment.
      NODE_AGENT_TENANT: SERVICE_TENANT,
      NODE_AGENT_NODE_NAME: name,
    };
    const logPath = join(root, 'output.log');
    const exitFile = join(root, '.exit.json');
    // Start the project through the SDK's package runner, exactly like a shared node. The project
    // owns its package.json and Node class; the runtime does not pick an entry file for it.
    const sdkEntry = createRequire(import.meta.url).resolve('@node-agent/sdk');
    const sdkRoot = resolve(dirname(sdkEntry), '..');
    const sdkLink = join(root, 'node_modules', '@node-agent', 'sdk');
    mkdirSync(dirname(sdkLink), { recursive: true });
    try {
      symlinkSync(sdkRoot, sdkLink, 'dir');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const bootstrap = [
      `import { servePackage } from ${JSON.stringify(pathToFileURL(sdkEntry).href)};`,
      'try {',
      `  const host = await servePackage(${JSON.stringify(root)}, { id: ${JSON.stringify(name)} });`,
      '  const stop = () => { void host.stop().finally(() => process.exit(0)); };',
      "  process.once('SIGTERM', stop);",
      "  process.once('SIGINT', stop);",
      '} catch (error) {',
      '  console.error(error instanceof Error ? error.message : String(error));',
      '  process.exit(1);',
      '}',
    ].join('\n');
    const nodeArgs = [
      ...sandboxArgs({ read: [root, sdkRoot], write: [root] }),
      '--input-type=module',
      '--eval',
      bootstrap,
      ...(options.args ?? []).map((arg) => String(arg)),
    ];

    let logFd: number;
    try {
      logFd = openSync(logPath, 'a');
    } catch (error) {
      throw new RuntimeError('spawn_failed', `could not open ${logPath}: ${errorText(error)}`);
    }
    let child: ChildProcess;
    try {
      child = spawn(this.options.nodeBinary ?? process.execPath, nodeArgs, {
        cwd: root,
        env,
        detached: true,
        stdio: ['ignore', logFd, logFd],
      });
    } catch (error) {
      closeSync(logFd);
      throw new RuntimeError('spawn_failed', `could not spawn ${name}: ${errorText(error)}`);
    }
    closeSync(logFd);
    const pid = child.pid;
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0)
      throw new RuntimeError('spawn_failed', `could not spawn ${name}: no pid`);
    child.unref();

    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => (resolveExit = resolve));
    const base: ProcessRecord = { child, log: null, output: '', exitCode: null, exited };
    const nodeRecord: NodeRecord = {
      ...base,
      outputRef: base,
      name,
      version: '',
      dir: root,
      state: 'running',
      project: true,
      handle: undefined as unknown as NodeHandle,
    };
    nodeRecord.handle = {
      kind: 'node',
      name,
      version: '',
      dir: root,
      pid,
      get state() {
        return nodeRecord.state;
      },
      stop: async () => await this.stopNode(name),
    };
    child.once('exit', (code, why) => {
      nodeRecord.exitCode = code;
      nodeRecord.state = 'stopped';
      writeExitFile(exitFile, code, why, nodeRecord.stopping === true);
      resolveExit();
    });
    child.once('error', (error) => {
      nodeRecord.exitCode = 1;
      nodeRecord.state = 'failed';
      writeExitFile(exitFile, 1, null, nodeRecord.stopping === true);
      this.logger?.warn(`project ${name}: ${error.message}`);
      resolveExit();
    });
    this.nodes.set(name, nodeRecord);
    this.logger?.info(`node ${name}: pid ${pid}`);
    return nodeRecord.handle;
  }

  async stopNode(node: string): Promise<void> {
    const name = nodeName(node);
    const record = this.nodes.get(name);
    if (record === undefined) return;
    record.stopping = true;
    record.state = 'stopped';
    await stopProcess(record);
    this.nodes.delete(name);
    for (const space of this.busRecord?.bus.users.values() ?? []) space.disconnect(name);
  }

  async createUser(user: string): Promise<UserHandle> {
    const dir = this.home(user);
    this.knownUsers.add(user);
    if (this.busRecord !== undefined) this.busRecord.bus.user(this.busId(user), true);
    return { user, home: dir, state: 'ready' };
  }

  async destroyUser(user: string): Promise<void> {
    userName(user);
    const dir = this.home(user);
    // The bus owns this teardown: `Bus.destroyUser` settles what the space was still waiting for
    // with "the user was destroyed" and closes its nodes' links in order. Dropping only the table
    // entry here left that to the sockets, whose close path reports every pending call as a node
    // that "left before answering" -- which reads like a crash and is not one.
    // A throwing teardown must not skip the home removal below: the space is unusable now, and
    // leaving the directory behind is how the runtime silently fills with dead users.
    if (this.busRecord !== undefined) {
      try {
        this.busRecord.bus.destroyUser(this.busId(user));
      } catch (error) {
        console.warn(`node-agent: bus could not destroy user ${user}: ${errorText(error)}`);
      }
    }
    // `sessions()` and the multi-user proxy's /user page read this set, not the bus table: a user
    // left here would keep appearing after its space and home were gone.
    this.knownUsers.delete(user);
    // One attempt, no retry: a home that outlives its user is a leak, so a failure is worth
    // saying out loud rather than swallowing -- a leak nobody can see is how the runtime once
    // reached 1,526 user directories.
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (error) {
      console.warn(`node-agent: could not remove ${dir} for ${user}: ${errorText(error)}`);
    }
  }

  async connect(user: string, node: string): Promise<NodeHandle> {
    const who = this.resolveUser(user);
    this.knownUsers.add(who);
    // A connect by node name must reuse the already-running shared node; only a launch by package
    // root needs package resolution.
    const name = nodeName(localNodeName(node));
    const existing = this.nodes.get(name);
    // A bus node another process owns (the Python runtime node, for example) is already running.
    // Connect it to this user's table instead of trying to launch a package with its name.
    if (existing === undefined) {
      const external = this.busRecord?.bus.envelopeNodes.get(name);
      if (external !== undefined) {
        this.busRecord!.bus.user(this.busSpaceFor(who), true)!.connect(name);
        return {
          kind: 'node',
          name,
          version: external.manifest.version,
          dir: '',
          pid: undefined,
          state: 'running',
          stop: async () => undefined,
        };
      }
    }
    let resolved: NodeOptions | undefined;
    if (existing === undefined || existing.state !== 'running' || existing.exitCode !== null) {
      const installed = this.installedPackage(who, name);
      if (installed !== undefined) resolved = { dir: installed };
    }
    const handle =
      existing !== undefined && existing.state === 'running' && existing.exitCode === null
        ? existing.handle
        : await this.launchNode(name, resolved);
    this.busRecord!.bus.user(this.busSpaceFor(who), true)!.connect(handle.name);
    return handle;
  }

  async disconnect(user: string, node: string): Promise<void> {
    const who = this.resolveUser(user);
    userName(who);
    const name = nodeName(localNodeName(node));
    if (this.busRecord !== undefined)
      this.busRecord.bus.user(this.busSpaceFor(who))?.disconnect(name);
  }

  /** Every user this runtime has connected, and the shared nodes each one may reach. */
  async sessions(user?: string): Promise<Record<string, unknown>> {
    const wanted =
      user === undefined ? [...this.knownUsers] : this.knownUsers.has(user) ? [user] : [];
    const bus = this.busRecord?.bus;
    const table = wanted.map((one) => {
      const connected = bus === undefined ? undefined : bus.user(this.busId(one));
      const names = connected === undefined ? [] : [...connected.nodes];
      const webui = this.webuiTarget();
      return {
        user: one,
        agents: names.includes('agent')
          ? [{ name: one, running: this.nodeRunning('agent'), rss_bytes: null, webui }]
          : [],
        nodes: names.map((name) => ({
          name,
          version: this.nodes.get(name)?.version ?? '',
          running: this.nodeRunning(name),
          dir: this.nodes.get(name)?.dir ?? '',
          pid:
            this.nodes.get(name)?.worker === undefined
              ? ((this.nodes.get(name)?.child as ChildProcess | undefined)?.pid ?? null)
              : process.pid,
        })),
        userpage: names.includes('userpage'),
      };
    });
    return user === undefined
      ? { users: table }
      : (table[0] ?? { user, agents: [], nodes: [], userpage: false });
  }

  /** The newest package the installer materialized for this user, if there is one. */
  private installedPackage(user: string, name: string): string | undefined {
    const root = join(runtimeRoot(this.options.home), 'packages', user, name);
    try {
      const versions = readdirSync(root, { withFileTypes: true })
        .filter(
          (entry) => entry.isDirectory() && existsSync(join(root, entry.name, 'package.json')),
        )
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      const version = versions.at(-1);
      return version === undefined ? undefined : join(root, version);
    } catch {
      return undefined;
    }
  }

  private nodeRunning(name: string): boolean {
    const record = this.nodes.get(name);
    return record !== undefined && record.state === 'running' && record.exitCode === null;
  }

  /** Where the shared page node printed its address, if it has started yet. */
  private webuiTarget(): { host: string; port: number } | undefined {
    const output = this.nodeOutput('webui') ?? '';
    const found = /webui:\s*http:\/\/([^:\s/]+):(\d+)/.exec(output);
    if (found === null) return undefined;
    const port = Number(found[2]);
    return port > 0 && port <= 65535 ? { host: found[1]!, port } : undefined;
  }

  /** The shared bus, for a trusted caller that has to proxy an outside node. */
  busTarget(): { url: string; token: string } | undefined {
    const record = this.busRecord;
    return record === undefined ? undefined : { url: record.url, token: record.token };
  }

  /** Recent stdout/stderr of one running node, for the entry process to surface its address. */
  nodeOutput(node: string): string | undefined {
    return this.nodes.get(nodeName(node))?.outputRef.output;
  }

  async stopAll(): Promise<void> {
    await this.stopBus();
  }
}
