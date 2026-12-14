// nodes: project files in history, and the processes started from them.
//
// This node does not inherit the shell: it has no host filesystem abilities, no raw `exec`, no
// publish of its own and no shell sessions. `read` / `write` / `edit` / `list` / `glob` / `grep` and
// the page's `files-*` all go through `VirtualFiles` (one history unit per file). `run-node`
// materialises one project to a throwaway directory, starts its entry, and keeps only that process
// in its own table; `list-nodes` / `kill-node` are the only process controls.
//
// The SDK host makes one node per invocation and disposes it in a `finally`, so the processes a
// `run-node` call started -- and the registry of them in history -- live on the tenant's
// `NodesService`, made once for the process. There is no `dispose()` override: nothing here is
// invocation-local, and clearing the runs there would kill a node between two calls.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  Node,
  loadResource,
  paintPage,
  packLocalPackage,
  type NodeContext,
  type NodeHandlers,
  type Resource,
  type ToolArgs,
} from '@node-agent/sdk';
import { VirtualFiles, pathParts } from './vfs.ts';

const NODE_ID = 'nodes';
const PANEL = 'ui';

/** Every capability the manifest in package.json describes, and the page. Capability names are the
 *  SDK's: lower case with hyphens, because a bus name is `<node>.<cap>` and a dot in the cap would
 *  read as one more level. */
const CAPABILITIES = [
  'read',
  'write',
  'edit',
  'delete',
  'list',
  'glob',
  'grep',
  'files-tree',
  'files-read',
  'files-write',
  'run-node',
  'list-nodes',
  'publish',
  'kill-node',
  'read-dev-doc',
  PANEL,
] as const;

const PAGE = readFileSync(new URL('./ui.html', import.meta.url), 'utf8');

/** The page's words in both languages: `src/i18n/*.json`, copied beside the build by copy-assets, the
 *  folder `node.i18n` names. The page is written in English, so English is also its first paint. */
const RESOURCE: Resource = loadResource(new URL('./i18n/', import.meta.url));
// The guide sits at the package root, which is the same directory from src (tests) and dist
// (a deployment): one copy, no build step, and edits are visible on the next call.
const DEV_DOC = new URL('../dev_doc.md', import.meta.url);

const DEFAULT_YIELD_MS = 10_000;
const MAX_YIELD_MS = 30_000;
const MAX_OUTPUT = 4_000;
const MAX_BUFFER = 1_000_000;
const MAX_BUILD_OUTPUT = 200_000;
const INSTALL_TIMEOUT_MS = 300_000;
const BUILD_TIMEOUT_MS = 180_000;
const RUNS_UNIT = 'state/runs';
/** What a started process is, in one clause: it is the calling user's own node, not a shared one. */
const IDENTITY = "as this user's own node";

type PersistedRun = { node_name: string; path: string; args: string[] };

/** One node process this `nodes` instance started. */
type Run = {
  session: string;
  name: string;
  path: string;
  args: string[];
  child: ChildProcess;
  pid: number;
  root: string;
  cwd: string;
  startedAt: number;
  running: boolean;
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  timer: NodeJS.Timeout | null;
  out: string;
  err: string;
};

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nowSeconds(from: number): string {
  return `${((Date.now() - from) / 1000).toFixed(1)}s`;
}

/** Who a store files a publish under: the name in front of the dot of the bus tenant, which is the
 *  publisher a `<name>.<signature>` credential names (store/src/client.ts `publisher`). */
function publisherOf(tenant: string): string {
  const split = tenant.lastIndexOf('.');
  return (split > 0 ? tenant.slice(0, split) : tenant).trim();
}

/** The credential a node joins one user's space with: `<tenant>.<HMAC-SHA256(busCredential,
 *  "private-node:" + tenant)>`, base64url - the bus's own `privateNodeToken` (bus/src/bus.ts, and
 *  `serve/runtime/join.py` on the python side). A connection that presents it registers in
 *  `privateNodes[tenant]`: that user reaches the node with no control-plane `connect`, no other user
 *  sees it, and it goes when the user space does. The shared table (and the bus credential that owns
 *  it) is deliberately not what a node this one starts joins with.
 *
 *  A credential that already names this tenant is that credential: minting one from it would sign
 *  with the wrong secret (the bus signs with its own token, not with one of its users' tokens). */
function credentialFor(credential: string, tenant: string): string {
  const split = credential.lastIndexOf('.');
  if (split > 0 && credential.slice(0, split) === tenant) return credential;
  const signature = createHmac('sha256', credential)
    .update(`private-node:${tenant}`)
    .digest('base64url');
  return `${tenant}.${signature}`;
}

/** Run one npm command in a package directory, with a hard timeout and a bounded transcript. */
async function runNpm(
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ code: number | null; signal: string | null; timedOut: boolean; out: string }> {
  const cli = process.env.npm_execpath;
  const command = cli === undefined || cli === '' ? 'npm' : process.execPath;
  const argv = cli === undefined || cli === '' ? args : [cli, ...args];
  const child = spawn(command, argv, {
    cwd,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  const append = (chunk: Buffer): void => {
    out = (out + chunk.toString('utf8')).slice(-MAX_BUILD_OUTPUT);
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);
  let timedOut = false;
  const killGroup = (signal: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // Already gone.
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup('SIGTERM');
    setTimeout(() => killGroup('SIGKILL'), 2_000).unref();
  }, timeoutMs);
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, timedOut, out });
      });
    });
  } finally {
    clearTimeout(timer);
  }
}

/** One tenant's nodes in this process: the project files it is serving and the processes it started.
 *
 *  The history-backed filesystem is bound to the context of the invocation being served, because
 *  `ctx.call` is the only door to the history node. The runs table is not: a process outlives the
 *  call that started it, so it lives here, once per tenant. */
export class NodesService {
  readonly tenant: string;

  /** The virtual filesystem: one history unit per file, bound to the current invocation. */
  private current: VirtualFiles | null = null;

  /** Run-node processes, in this process only. */
  private readonly runs = new Map<string, Run>();
  private nextRun = 1;
  private restoreEnabled = true;
  private started = false;
  private hydrating = false;
  private closing = false;
  private saveChain: Promise<void> = Promise.resolve();

  constructor(tenant: string) {
    this.tenant = tenant;
  }

  /** The filesystem of the invocation being served; the one the history node answers through. */
  get files(): VirtualFiles {
    if (this.current === null) throw new Error('nodes is not serving a bus yet');
    return this.current;
  }

  /** Bind the filesystem to this invocation, and bring back the projects that were running when
   *  this process last stopped. Only the first activation of a tenant restores. */
  activate(ctx: NodeContext, options: { restore?: boolean } = {}): void {
    this.current = new VirtualFiles(async (cap, args) => await ctx.call('history', cap, args));
    if (options.restore === false) this.restoreEnabled = false;
    if (!this.restoreEnabled || this.started) return;
    this.started = true;
    void this.restoreRuns();
  }

  /** One capability, as the bus calls it. */
  async handle(cap: string, ctx: NodeContext, args: ToolArgs): Promise<unknown> {
    switch (cap) {
      case 'read':
      case 'write':
      case 'edit':
      case 'list':
      case 'glob':
      case 'grep':
        return this.files[cap](args);
      case 'delete': {
        const value = await this.files.delete(args);
        // Deleting the project itself drops its finished process records at once; a running one
        // stays visible until it is stopped.
        const path = text(args.path).trim();
        if (!path.includes('/')) {
          for (const run of [...this.runs.values()]) {
            if (!run.running && run.path.split('/')[0] === path) this.runs.delete(run.session);
          }
        }
        return value;
      }
      case 'files-tree':
        return this.files.tree(args);
      case 'files-read':
        return this.files.preview(args);
      case 'files-write':
        return this.files.saveFromPage(args);
      case 'run-node':
        return this.runNode(ctx.tenantId, args);
      case 'list-nodes':
        return this.listRuns();
      case 'publish':
        return this.publishNode(ctx, args);
      case 'kill-node':
        return this.killNode(args);
      case 'read-dev-doc':
        return readFileSync(DEV_DOC, 'utf8');
      case PANEL:
        return this.page(args);
      default:
        throw new Error(
          `${NODE_ID} only provides project files / read-dev-doc / run-node / kill-node / ui (got "${cap}")`,
        );
    }
  }

  /** The page, painted in the language the caller asked for; English is what it is written in, so a
   *  page with no language is the English one. The words travel inside it (`paintPage` embeds the
   *  resource), so a language change needs no second round trip. */
  page(args?: ToolArgs): string {
    return paintPage(PAGE, RESOURCE, args ?? {}).replace('__NODE__', () =>
      JSON.stringify(NODE_ID).slice(1, -1),
    );
  }

  /** The bus address and the credential a node started for `tenant` joins with. The SDK host owns
   *  this node's own connection, so the address and the credential it was started with come from the
   *  environment - but the credential is *this node's*, not the caller's: handing it on would make the
   *  child a second registration of this node's identity (a shared node nobody connected, or another
   *  user's private node), so the child's own credential is minted for the tenant being served. */
  private busOf(tenant: string): { url: string; token: string } {
    const url = (process.env.NODE_AGENT_BUS_URL ?? '').trim();
    const credential = (process.env.NODE_AGENT_TOKEN ?? '').trim();
    if (url === '' || credential === '') {
      throw new Error('run-node needs this nodes node to be joined to a bus');
    }
    return { url, token: credentialFor(credential, tenant) };
  }

  /** Materialise the project and start its entry. No build step: run-node runs what history holds.
   *
   *  The child joins `tenant` - the user whose call started it - as that user's own node. */
  private async runNode(tenant: string, args: ToolArgs): Promise<string> {
    const path = pathParts(text(args.path)).join('/');
    const parts = pathParts(path);
    if (parts.length < 2)
      throw new Error('run-node path wants a file inside a project, e.g. hello/src/index.ts');
    const project = parts[0] ?? '';
    const entryRel = parts.slice(1).join('/');
    const name = text(args.name).trim() || project;
    const extra = Array.isArray(args.args) ? args.args.map((arg) => String(arg)) : [];
    const yieldMs = Math.min(count(args.yield_ms) ?? DEFAULT_YIELD_MS, MAX_YIELD_MS);
    const maxOutput = count(args.max_output) ?? MAX_OUTPUT;
    const timeoutMs = count(args.timeout_ms) ?? 0;
    const bus = this.busOf(tenant);

    const root = await mkdtemp(join(tmpdir(), 'nodes-run-'));
    const cwd = join(root, project);
    try {
      await this.files.materialize(project, cwd);
    } catch (error) {
      rmSync(root, { recursive: true, force: true });
      throw error;
    }
    const entry = join(cwd, entryRel);
    const python = extname(entry).toLowerCase() === '.py';
    const command = python ? process.env.NODE_AGENT_PYTHON?.trim() || 'python3' : process.execPath;
    const child = spawn(command, [entry, ...extra], {
      cwd,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        NODE_AGENT_BUS_URL: bus.url,
        NODE_AGENT_TOKEN: bus.token,
        // The tenant the node answers in: without it the SDK's runner falls back to `default`, and the
        // node's own outbound calls would land outside the space that started it.
        NODE_AGENT_TENANT: tenant,
        NODE_AGENT_NODE_NAME: name,
        PYTHONUNBUFFERED: '1',
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const session = `n${this.nextRun++}`;
    const run: Run = {
      session,
      name,
      path,
      args: extra,
      child,
      pid: child.pid ?? 0,
      root,
      cwd,
      startedAt: Date.now(),
      running: true,
      code: null,
      signal: null,
      timedOut: false,
      timer: null,
      out: '',
      err: '',
    };
    this.runs.set(session, run);
    await this.saveRuns();
    const append = (field: 'out' | 'err', chunk: Buffer): void => {
      run[field] = (run[field] + chunk.toString('utf8')).slice(-MAX_BUFFER);
    };
    child.stdout?.on('data', (chunk: Buffer) => append('out', chunk));
    child.stderr?.on('data', (chunk: Buffer) => append('err', chunk));

    const finish = (): void => {
      if (!run.running) return;
      run.running = false;
      run.code = child.exitCode;
      run.signal = child.signalCode;
      if (run.timer !== null) clearTimeout(run.timer);
      rmSync(run.root, { recursive: true, force: true });
      if (!this.closing) void this.saveRuns();
    };
    child.once('close', finish);
    child.once('error', (error) => {
      run.err += `\n${reasonOf(error)}`;
      finish();
    });

    if (timeoutMs > 0) {
      run.timer = setTimeout(() => {
        run.timedOut = true;
        this.signal(run, 'SIGTERM');
        setTimeout(() => {
          if (run.running) this.signal(run, 'SIGKILL');
        }, 2_000);
      }, timeoutMs);
    }

    await Promise.race([
      new Promise<void>((resolve) => child.once('close', () => resolve())),
      sleep(yieldMs),
    ]);
    if (run.running)
      return `running: session ${session} (pid ${run.pid}, ${nowSeconds(run.startedAt)}, ${IDENTITY})\n${this.output(run, maxOutput)}`;
    return this.exitLine(run, maxOutput);
  }

  /** Install what the package needs, then run its own build script in the temporary copy. */
  private async buildProject(directory: string): Promise<void> {
    let manifest: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
        throw new Error('package.json is not a JSON object');
      manifest = parsed as Record<string, unknown>;
    } catch (error) {
      throw new Error(
        `publish needs a readable package.json: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const scripts =
      typeof manifest.scripts === 'object' && manifest.scripts !== null
        ? (manifest.scripts as Record<string, unknown>)
        : {};
    if (typeof scripts.build !== 'string' || scripts.build.trim() === '')
      throw new Error('publish needs a build script in package.json ("scripts": {"build": ...})');

    let dependencies = 0;
    for (const key of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const block = manifest[key];
      if (typeof block === 'object' && block !== null && !Array.isArray(block))
        dependencies += Object.keys(block).length;
    }
    if (dependencies > 0) {
      const installed = await runNpm(
        ['install', '--no-audit', '--no-fund'],
        directory,
        INSTALL_TIMEOUT_MS,
      );
      if (installed.code !== 0)
        throw new Error(
          `npm install failed${installed.timedOut ? ' (timeout)' : ''}:\n${installed.out.trim().slice(-4000)}`,
        );
    }

    const built = await runNpm(['run', 'build'], directory, BUILD_TIMEOUT_MS);
    if (built.code !== 0)
      throw new Error(
        `npm run build failed${built.timedOut ? ' (timeout)' : ''}:\n${built.out.trim().slice(-4000)}`,
      );
  }

  /** Build one history project in a temporary copy, pack it and hand the bytes to the store node. */
  private async publishNode(ctx: NodeContext, args: ToolArgs): Promise<string> {
    const project = text(args.node).trim();
    const parts = pathParts(project);
    if (parts.length !== 1) throw new Error('publish wants a project name, e.g. hello');
    const name = parts[0] ?? '';
    if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean')
      throw new Error('overwrite must be true or false');
    const root = await mkdtemp(join(tmpdir(), 'nodes-publish-'));
    const directory = join(root, name);
    try {
      await this.files.materialize(name, directory);
      await this.buildProject(directory);
      const packed = packLocalPackage({
        directory,
        ...(text(args.version).trim() === '' ? {} : { version: text(args.version).trim() }),
      });
      // `ctx.call` resolves the store's answer and throws on failure: a publish the store refused is
      // this call's error. The store answers `{ node: {...} }`; `files` is this node's own count.
      //
      // The store files a published node under the publisher of the *caller's* credential - the name
      // before the dot of `ctx.tenantId`, which is the caller, not this node (`store/src/index.ts`
      // writes through `clientForTenant()`); the answer says which one, so the page can show it and a
      // publish is never mistaken for a local run.
      const reply = await ctx.call<Record<string, unknown>>('store', 'publish', {
        manifest: packed.manifest,
        archive: Buffer.from(packed.archive).toString('base64'),
        overwrite: args.overwrite === true,
      });
      const publisher = publisherOf(ctx.tenantId);
      return JSON.stringify({
        ...reply,
        files: packed.files,
        ...(publisher === '' ? {} : { publisher }),
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  private output(run: Run, max: number): string {
    const all = [run.out, run.err].filter((part) => part !== '').join('');
    return all.length > max ? `${all.slice(0, max)}\n… (${all.length - max} more characters)` : all;
  }

  private exitLine(run: Run, max: number): string {
    const status = run.timedOut
      ? `exit 124 (killed on timeout, ${IDENTITY})`
      : run.signal !== null
        ? `exit ${run.code ?? '?'} (killed by ${run.signal}, ${IDENTITY})`
        : `exit ${run.code ?? '?'} (${IDENTITY})`;
    const body = this.output(run, max).trimEnd();
    return body === '' ? status : `${status}\n${body}`;
  }

  /** The registry is one history unit: every process that should come back after a restart. */
  private saveRuns(): Promise<void> {
    // Saves are serialised: two run-node calls finishing together must not let an older table
    // overwrite a newer one.
    this.saveChain = this.saveChain
      .then(async () => {
        if (this.hydrating || this.current === null) return;
        const rows: PersistedRun[] = [...this.runs.values()]
          .filter((run) => run.running)
          .map((run) => ({ node_name: run.name, path: run.path, args: run.args }));
        try {
          await this.files.writeUnit(RUNS_UNIT, JSON.stringify(rows));
        } catch {
          // A missing history node must not stop a process that is already running.
        }
      })
      .catch(() => {});
    return this.saveChain;
  }

  private async restoreRuns(): Promise<void> {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (this.closing) return;
      let text: string | null;
      try {
        text = await this.files.readUnit(RUNS_UNIT);
      } catch {
        await sleep(250);
        continue;
      }
      if (text === null) return;
      let rows: unknown;
      try {
        rows = JSON.parse(text);
      } catch {
        return;
      }
      if (!Array.isArray(rows)) return;
      this.hydrating = true;
      try {
        for (const row of rows) {
          if (this.closing) break;
          if (row === null || typeof row !== 'object') continue;
          const value = row as Partial<PersistedRun>;
          if (typeof value.node_name !== 'string' || typeof value.path !== 'string') continue;
          try {
            await this.runNode(this.tenant, {
              path: value.path,
              name: value.node_name,
              args: Array.isArray(value.args) ? value.args : [],
              yield_ms: 0,
            });
          } catch {
            // A project deleted between restarts is skipped.
          }
        }
      } finally {
        this.hydrating = false;
        await this.saveRuns();
      }
      return;
    }
  }

  private async listRuns(): Promise<string> {
    // Every project in history is a node under development, even before it has been started; a
    // process this nodes instance started for the same name overrides its status.
    const projects = await this.files.projects();
    const present = new Set(projects);
    // A finished record whose project was deleted is gone too; otherwise recreating a project
    // would resurrect an old killed/exited badge.
    for (const run of [...this.runs.values()]) {
      if (!run.running && !present.has(run.path.split('/')[0] ?? '')) this.runs.delete(run.session);
    }
    const latest = new Map<string, Run>();
    for (const run of this.runs.values()) {
      const previous = latest.get(run.name);
      if (previous === undefined || run.startedAt > previous.startedAt) latest.set(run.name, run);
    }
    const names = new Set<string>(projects);
    for (const run of latest.values()) {
      // A finished process whose project was deleted is not a project any more. A running one
      // still is: show it until it is stopped.
      if (run.running || present.has(run.path.split('/')[0] ?? '')) names.add(run.name);
    }
    const rows = await Promise.all(
      [...names].map(async (node_name) => {
        const run = latest.get(node_name);
        const entry = run?.path ?? (await this.files.entry(node_name));
        return { node_name, status: run === undefined ? 'stopped' : this.statusOf(run), entry };
      }),
    );
    rows.sort(
      (a, b) =>
        Number(b.status === 'running') - Number(a.status === 'running') ||
        a.node_name.localeCompare(b.node_name),
    );
    return JSON.stringify(rows);
  }

  private statusOf(run: Run): string {
    if (run.running) return 'running';
    if (run.timedOut) return 'timeout';
    if (run.signal !== null) return 'killed';
    return run.code === 0 ? 'exited' : 'failed';
  }

  private async killNode(args: ToolArgs): Promise<string> {
    const name = text(args.name).trim();
    const session = text(args.session_id).trim();
    if (name === '' && session === '')
      throw new Error('kill-node wants name=<run-node name> or session_id=<session>');
    const matches = [...this.runs.values()].filter(
      (run) => (session !== '' && run.session === session) || (session === '' && run.name === name),
    );
    if (matches.length === 0)
      throw new Error(`no node started by run-node matches ${session || name}`);
    const running = matches.filter((candidate) => candidate.running);
    const run = running.at(-1) ?? matches.at(-1);
    if (run === undefined) throw new Error('no matching run-node process');
    if (!run.running) return `node ${run.name} (session ${run.session}) has already finished`;
    const signal = (text(args.signal) || 'SIGTERM') as NodeJS.Signals;
    this.signal(run, signal);
    if (!(await this.waitFor(() => !run.running, 2_500))) {
      this.signal(run, 'SIGKILL');
      await this.waitFor(() => !run.running, 1_000);
    }
    if (run.running) throw new Error(`node ${run.name} is still running (pid ${run.pid})`);
    await this.saveRuns();
    return `killed node ${run.name} (session ${run.session}, pid ${run.pid})`;
  }

  private signal(run: Run, signal: NodeJS.Signals): void {
    try {
      process.kill(-run.pid, signal);
    } catch {
      try {
        run.child.kill(signal);
      } catch {
        // already gone
      }
    }
  }

  private async waitFor(test: () => boolean, ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (test()) return true;
      await sleep(50);
    }
    return test();
  }

  /** Kill every process this tenant started and forget them. For a process that unloads a tenant,
   *  and for tests; nothing on the bus calls it. */
  destroy(): void {
    this.closing = true;
    for (const run of this.runs.values()) {
      if (run.running) this.signal(run, 'SIGKILL');
      if (run.timer !== null) clearTimeout(run.timer);
      rmSync(run.root, { recursive: true, force: true });
    }
    this.runs.clear();
  }
}

/** The nodes services this process is serving, one per tenant. Created on first use: a service
 *  holds child processes, and those must not be made per call. Keyed by tenant because one host can
 *  serve more than one, and two tenants' nodes must never be each other's. */
const services = new Map<string, NodesService>();

/** The tenant's nodes, made on first use. */
export function nodesService(tenant: string): NodesService {
  const found = services.get(tenant);
  if (found !== undefined) return found;
  const service = new NodesService(tenant);
  services.set(tenant, service);
  return service;
}

/** Kill a tenant's processes and forget the service. For a process that unloads a tenant, and for a
 *  test; `dispose()` must not: it runs after *every* invocation, and the runs have to be there for
 *  the next one. */
export function closeNodesService(tenant: string): void {
  const service = services.get(tenant);
  if (service === undefined) return;
  services.delete(tenant);
  service.destroy();
}

/** nodes: project files in history, and the node processes started from them. */
export class NodesNode extends Node {
  readonly handlers: NodeHandlers;

  private readonly service: NodesService;

  constructor(ctx: NodeContext, options: { restore?: boolean } = {}) {
    super(ctx);
    this.service = nodesService(ctx.tenantId);
    this.service.activate(ctx, options);

    // The same cap names the manifest in package.json carries; the host dispatches by name and
    // refuses any it does not know, so this map and that block have to agree on every entry.
    this.handlers = Object.fromEntries(
      CAPABILITIES.map((cap) => [cap, (args: ToolArgs) => this.service.handle(cap, ctx, args)]),
    );
  }

  /** The node's entry for one capability. The host goes through `handlers`, which is this method;
   *  it stays public so a test can drive one capability without a bus. */
  async handle(cap: string, args: ToolArgs = {}): Promise<unknown> {
    this.service.activate(this.ctx);
    return await this.service.handle(cap, this.ctx, args);
  }

  /** The history-backed filesystem of the invocation being served. */
  get files(): VirtualFiles {
    return this.service.files;
  }
}

export default NodesNode;
